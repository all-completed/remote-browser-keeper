// Which failed `build` runs are re-run by themselves (issue #46). The first three cases are
// real runs of this repository, as the GitHub API reported them.
import test from "node:test";
import assert from "node:assert/strict";
import { decide, retry, MAX_ATTEMPTS } from "../scripts/retry-lost-runners.mjs";

const run = (over = {}) => ({ event: "push", status: "completed", conclusion: "failure", run_attempt: 1, ...over });
const job = (name, conclusion, steps, annotations) =>
  ({ id: name, name, conclusion, steps: Array.from({ length: steps }, () => ({})), annotations });
const passed = (...names) => names.map((name) => job(name, "success", 9));
const skipped = (...names) => names.map((name) => job(name, "skipped", 0));
const failed = (...names) => names.map((name) => job(name, "failure", 9));
const lost = (...names) => names.map((name) => job(name, "cancelled", 0, [
  { annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" },
  { annotation_level: "notice", message: "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times." },
]));
const others = ["mac-x64", "linux-x64", "linux-arm64", "win-x64", "win-arm64"];

const run51539208518 = {
  1: [...passed("linux", "win"), ...lost("mac"), ...skipped("tls", "unlock", "release")],
  3: [...passed("mac", "linux", "win", ...others.flatMap((o) => [`tls ${o}`, `unlock ${o}`])),
    ...lost("tls mac-arm64", "unlock mac-arm64"), ...skipped("release")],
};
const run51498063280 = [...passed("mac", "linux", "win"), ...failed("tls mac-arm64", ...others.map((o) => `tls ${o}`)), ...skipped("release")];

test("run 51539208518, attempt 1: the mac build got no runner and the rest was skipped", () => {
  assert.deepEqual(decide(run(), run51539208518[1]), { rerun: true, reason: "no runner for mac" });
});

test("run 51539208518, attempt 3: two jobs got no runner", () => {
  assert.deepEqual(decide(run({ run_attempt: 3 }), run51539208518[3]),
    { rerun: true, reason: "no runner for tls mac-arm64, unlock mac-arm64" });
});

test("run 51498063280: six jobs really failed", () => {
  assert.equal(decide(run(), run51498063280).rerun, false);
});

test("a real failure next to a lost job is left alone, and named", () => {
  assert.deepEqual(decide(run(), [...lost("mac"), ...failed("linux"), ...passed("win")]),
    { rerun: false, reason: "not a lost runner: linux (failure)" });
});

test("the attempts are limited", () => {
  assert.equal(decide(run({ run_attempt: MAX_ATTEMPTS - 1 }), lost("mac")).rerun, true);
  assert.equal(decide(run({ run_attempt: MAX_ATTEMPTS }), lost("mac")).rerun, false);
});

test("a run a person cancelled is left alone, even with a lost job in it", () => {
  assert.equal(decide(run({ conclusion: "cancelled" }), lost("mac")).rerun, false);
});

test("a cancelled job counts as lost only without steps and with GitHub's own note", () => {
  const [{ annotations }] = lost("mac");
  assert.equal(decide(run(), [job("mac", "cancelled", 3, annotations)]).rerun, false);
  assert.equal(decide(run(), [job("mac", "cancelled", 0, [{ message: "The operation was canceled." }])]).rerun, false);
  assert.equal(decide(run(), [job("mac", "cancelled", 0, [])]).rerun, false);
});

test("only a failed push run counts", () => {
  assert.equal(decide(run({ event: "workflow_dispatch" }), lost("mac")).rerun, false);
  assert.equal(decide(run({ conclusion: "success" }), passed("mac")).rerun, false);
  assert.equal(decide(run({ conclusion: null, status: "in_progress" }), lost("mac")).rerun, false);
});

// GitHub's side of retry(): answers the reads, records every call.
function fakeGithub(theRun, jobs) {
  const calls = [];
  const api = async (path, method = "GET") => {
    calls.push(`${method} ${path}`);
    if (path.includes("/annotations")) return jobs.find((j) => path === `/check-runs/${j.id}/annotations`).annotations;
    if (path.includes("/jobs?")) return { total_count: jobs.length, jobs: jobs.map(({ annotations, ...j }) => j) };
    return method === "GET" ? theRun : null;
  };
  return { api, calls };
}

test("a lost run is re-run once, judged on its current attempt", async () => {
  const { api, calls } = fakeGithub(run({ run_attempt: 2 }), [...passed("linux"), ...lost("mac")]);
  assert.match(await retry(7, api), /attempt 2: re-running - no runner for mac/);
  assert.deepEqual(calls, [
    "GET /actions/runs/7",
    "GET /actions/runs/7/attempts/2/jobs?per_page=100",
    "GET /check-runs/mac/annotations",
    "POST /actions/runs/7/rerun-failed-jobs",
  ]);
});

test("a really failed run gets no write", async () => {
  const { api, calls } = fakeGithub(run(), run51498063280);
  assert.match(await retry(7, api), /nothing to do/);
  assert.ok(calls.every((call) => call.startsWith("GET ")));
});
