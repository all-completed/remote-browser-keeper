// Re-runs a `build` run that failed only because GitHub had no runner for it (issue #46).
//
//   RUN_ID=<id> GITHUB_REPOSITORY=<owner/repo> GITHUB_TOKEN=... node scripts/retry-lost-runners.mjs
//
// GitHub cancels a job that waited 15 minutes for a machine, and the whole run then fails
// with nothing wrong in the code. .github/workflows/retry-lost-runners.yml calls this after
// every `build` run. A run in which any job really failed is left alone.
import { fileURLToPath } from "node:url";

// The last attempt, counting the ones a person started: about 2.5 hours of trying.
export const MAX_ATTEMPTS = 10;
export const NO_RUNNER = "The job was not acquired by Runner of type hosted";

const neverStarted = (job) => job.conclusion === "cancelled" && job.steps.length === 0;
const lost = (job) => neverStarted(job) && job.annotations.some((a) => a.message.startsWith(NO_RUNNER));

// `run` and `jobs` as the GitHub API returns them; a job that never started also carries its
// check run's `annotations`.
export function decide(run, jobs) {
  const no = (reason) => ({ rerun: false, reason });
  if (run.event !== "push") return no(`a ${run.event} run, not a push`);
  // A run a person cancelled ends as `cancelled`; one already re-running has no conclusion.
  if (run.conclusion !== "failure") return no(`the run is ${run.conclusion ?? run.status}, not failure`);
  const bad = jobs.filter((job) => !["success", "skipped"].includes(job.conclusion));
  if (!bad.length) return no("no job failed");
  const real = bad.filter((job) => !lost(job));
  if (real.length) return no(`not a lost runner: ${real.map((job) => `${job.name} (${job.conclusion})`).join(", ")}`);
  const names = bad.map((job) => job.name).join(", ");
  if (run.run_attempt >= MAX_ATTEMPTS) return no(`no runner for ${names}, but attempt ${run.run_attempt} was the last`);
  return { rerun: true, reason: `no runner for ${names}` };
}

// `api(path, method)` resolves to the parsed answer.
export async function retry(runId, api) {
  const run = await api(`/actions/runs/${runId}`);
  const { jobs, total_count: total } = await api(`/actions/runs/${runId}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (jobs.length < total) throw new Error(`read only ${jobs.length} of ${total} jobs`);
  for (const job of jobs.filter(neverStarted)) job.annotations = await api(`/check-runs/${job.id}/annotations`);
  const decision = decide(run, jobs);
  if (decision.rerun) await api(`/actions/runs/${runId}/rerun-failed-jobs`, "POST");
  return `run ${runId}, attempt ${run.run_attempt}: ${decision.rerun ? "re-running" : "nothing to do"} - ${decision.reason}`;
}

async function github(path, method = "GET") {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    method,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
  });
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
  return method === "GET" ? response.json() : null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(await retry(process.env.RUN_ID, github));
