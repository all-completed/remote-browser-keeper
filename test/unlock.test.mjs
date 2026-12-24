// Headless unlock through the real src/main.js (issue #42), with `electron` and `ws` faked as
// in mainwindow.test.mjs and a stand-in for the service's HTTP API. The frames are the ones
// the service relays in the shared v1 and v2 vectors; every key is a public fixture.
//   - v2 frame, then its v1 frame: one prompt, no warning, and an X-Wing answer with "v": 2;
//   - only the marked v1 frame: no Approve, nothing sent, and the owner is told — once;
//   - a daemon that only speaks v1 is approved exactly as before.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { encryptVault, FORMAT_SHA256_V2 } from "../src/vault.js";
import { openUnlock, signedBytes } from "../src/headless.js";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-unlock-"));
const DATA = path.join(HOME, ".remote-browser-keeper", "keeper.test");
fs.mkdirSync(path.join(HOME, "userData"));
fs.mkdirSync(DATA, { recursive: true });
process.env.HOME = HOME;
process.env.RBS_URL = "http://keeper.test";
process.env.AC_API_KEY = "dummy-key-for-tests"; // not a credential: nothing is ever dialled
for (const k of ["RBS_API_KEY", "AC_API_KEY_FILE", "KEEPER_TEST", "KEEPER_DEV"]) delete process.env[k];

const load = (n) => JSON.parse(fs.readFileSync(new URL(`./vectors/rbkeeper-unlock-${n}-vectors.json`, import.meta.url), "utf8"));
const V1 = load("v1");
const V2 = load("v2");
const [v2Frame, v1Offer] = V2.unlock_request_v2.relayed_frames;
const v1Frame = V1.unlock_request.relayed_frame;

// The account's vault: both fixture daemons are pinned in it.
const AT = "2026-10-01T00:00:00.000Z";
const pin = (id, name) => ({ [id.headless_id]: { name, ed25519_pub: id.ed25519_pub, added_at: AT, updated_at: AT } });
const VAULT_KEY = { password: "fixture-vault-password-not-a-secret", format: FORMAT_SHA256_V2 };
fs.writeFileSync(path.join(DATA, "vault-key.json"), JSON.stringify(VAULT_KEY));
const stored = encryptVault(VAULT_KEY, { headless_keepers: { ...pin(V2.identity, "new-box"), ...pin(V1.identity, "old-box") } });

const api = []; // "METHOD /path" of every call the Keeper made
let vaultGate = Promise.resolve();
globalThis.fetch = async (url, { method = "GET", body } = {}) => {
  const p = new URL(url).pathname;
  api.push(`${method} ${p}`);
  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
  if (p === "/api/vault" && method === "GET") { await vaultGate; return reply(200, { version: 1, ...stored }); }
  if (p === "/api/vault") return reply(200, { metadata: { version: 2 } });
  if (p === "/api/keeper/devices") return reply(200, { devices: [] });
  // The boot token only: the Keeper asking for a token of its own gets "not supported".
  if (p === "/api/keeper/devices/enroll" && JSON.parse(body).platform === "headless") return reply(200, { token: "fixture-token", secret_bound: false, device: { device_id: "d1" } });
  return reply(404, {});
};
const realSetTimeout = globalThis.setTimeout;
for (const name of ["setTimeout", "setInterval"]) {
  const real = globalThis[name];
  globalThis[name] = (...args) => { const t = real(...args); t?.unref?.(); return t; };
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => realSetTimeout(r, 2)); };
// The vectors carry fixed timestamps.
Date.now = () => v2Frame.ts * 1000;
const logs = [];
for (const k of ["log", "warn", "error"]) console[k] = (...a) => { logs.push(a.join(" ")); };

register("./fake-electron/hooks.mjs", import.meta.url);
const { fake, ipcEvent } = await import("./fake-electron/electron.mjs");
fake.home = HOME;
fake.userData = path.join(HOME, "userData");
const { sockets } = await import("./fake-electron/ws.mjs");
await import("../src/main.js");
await settle();

const sock = () => sockets.at(-1);
const approvalWindow = () => fake.windows.filter((w) => /approval\.html$/.test(w.loadedUrl || "") && !w.isDestroyed()).at(-1);
const invoke = (ch, win, ...args) => fake.handlers[ch](ipcEvent(win), ...args);
const answers = () => sock().sent.filter((f) => f.type === "unlock_response");
const tray = (re) => fake.trays[0].menu.find((i) => re.test(i.label || ""));
const refusedLogs = () => logs.filter((l) => /unlock refused/.test(l));
const deliver = async (...frames) => { for (const f of frames) sock().deliver(f); await settle(); };

test("the v2 frame and its v1 offer, both waiting for the first vault sync: one prompt, no warning, an X-Wing answer", async () => {
  let release;
  vaultGate = new Promise((r) => { release = r; });
  sock().open();
  await deliver(v2Frame, v1Offer);
  assert.equal(approvalWindow(), undefined, "no prompt before the pins are known");
  release();
  await settle();
  const win = approvalWindow();
  assert.ok(win && win.isVisible());
  const req = await invoke("unlock:get", win);
  assert.equal(req.name, "new-box");
  assert.equal(req.code, V2.unlock_request_v2.comparison_code, "the code of the X-Wing key");
  assert.equal(req.waiting, 1, "one prompt for the two frames");
  assert.equal(tray(/refused/), undefined);
  assert.deepEqual(refusedLogs(), []);

  assert.deepEqual(await invoke("unlock:approve", win, { requestId: req.request_id }), { ok: true });
  assert.equal(answers().length, 1);
  const a = answers()[0];
  assert.deepEqual(Object.keys(a).sort(), ["ciphertext", "enc", "request_id", "type", "v"]);
  assert.equal(a.v, 2);
  const opened = await openUnlock({
    v: 2, ephPriv: Buffer.from(V2.hpke_v2.recipient_sk_hex, "hex"), headlessId: v2Frame.headless_id,
    bootId: v2Frame.boot_id, requestId: v2Frame.request_id, enc: a.enc, ciphertext: a.ciphertext,
  });
  assert.equal(opened.device_token, "fixture-token");
  assert.equal(opened.vault.password, VAULT_KEY.password);
  assert.equal(win.isDestroyed(), true);
});

test("the service replays both frames after the answer: no prompt and no warning", async () => {
  await deliver(v2Frame, v1Offer);
  assert.equal(approvalWindow(), undefined);
  assert.equal(tray(/refused/), undefined);
  assert.ok(refusedLogs().every((l) => /reason=replay/.test(l)), refusedLogs().join("\n"));
});

test("the marked v1 frame without its v2 frame: nothing to approve, and the owner is told until they dismiss it", async () => {
  const calls = api.length;
  const sent = answers().length;
  const lone = { ...v1Offer, request_id: "req_downgrade" }; // request_id is the service's, unsigned
  await deliver(lone);
  const win = approvalWindow();
  assert.ok(win && win.isVisible(), "the owner is told where the prompt would have been");
  assert.deepEqual(await invoke("unlock:get", win), { downgraded: ["new-box"] });
  assert.equal((await invoke("unlock:approve", win, { requestId: "req_downgrade" })).ok, false);
  assert.equal(answers().length, sent, "nothing is sealed or sent");
  assert.deepEqual(api.slice(calls), [], "and no device token is minted");
  assert.ok(tray(/^⚠︎ Headless Keeper refused/));
  assert.equal(tray(/waiting for approval/), undefined);
  assert.ok(refusedLogs().some((l) => /name=new-box reason=downgrade/.test(l)));

  // Closing the window is not reading it: the tray brings it back.
  win.close();
  tray(/^⚠︎ Headless Keeper refused/).click();
  await settle();
  const again = approvalWindow();
  assert.ok(again.isVisible());
  assert.deepEqual(await invoke("unlock:dismiss-downgrades", again), { ok: true });
  assert.equal(again.isDestroyed(), true);
  assert.equal(tray(/refused/), undefined);
  assert.equal(answers().length, sent, "dismissing answers nothing");

  await deliver(lone); // the service replays it on reconnect
  assert.equal(approvalWindow(), undefined, "told once per request");
});

test("the v2 request arriving after all takes the warning's place, and one daemon has one warning", async () => {
  const seed = Buffer.from(V2.identity.ed25519_seed_hex, "hex");
  const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const fresh = (frame, n, request_id) => {
    const f = { ...frame, nonce: Buffer.concat([Buffer.alloc(8, n), Buffer.from("RBKPQ-v2")]).toString("base64"), request_id };
    return { ...f, sig: crypto.sign(null, signedBytes(f), key).toString("base64") };
  };
  await deliver(fresh(v1Offer, 1, "req_a"), fresh(v1Offer, 2, "req_b"));
  const win = approvalWindow();
  assert.deepEqual(await invoke("unlock:get", win), { downgraded: ["new-box"] });
  await deliver(fresh(v2Frame, 2, "req_b")); // the refused v1 frame did not use up its nonce
  assert.equal((await invoke("unlock:get", win)).request_id, "req_b");
  assert.equal(tray(/refused/), undefined);
  assert.deepEqual(await invoke("unlock:deny", win, { requestId: "req_b" }), { ok: true });
  assert.deepEqual(answers().at(-1), { type: "unlock_response", request_id: "req_b", denied: true });
  assert.equal(win.isDestroyed(), true);
});

test("a daemon that only speaks v1 is approved with a v1 answer", async () => {
  Date.now = () => v1Frame.ts * 1000;
  await deliver(v1Frame);
  const win = approvalWindow();
  const req = await invoke("unlock:get", win);
  assert.equal(req.name, "old-box");
  assert.equal(req.code, V1.unlock_request.comparison_code);
  const sent = answers().length;
  assert.deepEqual(await invoke("unlock:approve", win, { requestId: req.request_id }), { ok: true });
  assert.equal(answers().length, sent + 1);
  const a = answers().at(-1);
  assert.deepEqual(Object.keys(a).sort(), ["ciphertext", "enc", "request_id", "type"], "the v1 frame, unchanged");
  const opened = await openUnlock({
    ephPriv: Buffer.from(V1.hpke.recipient_sk_hex, "hex"), headlessId: v1Frame.headless_id,
    bootId: v1Frame.boot_id, requestId: v1Frame.request_id, enc: a.enc, ciphertext: a.ciphertext,
  });
  assert.equal(opened.device_token, "fixture-token");
});

test("nothing secret in the log", () => {
  const all = logs.join("\n");
  for (const s of [VAULT_KEY.password, "fixture-token", answers()[0].ciphertext, answers()[0].enc]) assert.ok(!all.includes(s));
});
