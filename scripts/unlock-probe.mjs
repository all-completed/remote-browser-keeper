// Does the packaged app seal a headless unlock with X-Wing? (issue #42)
//
//   node scripts/unlock-probe.mjs <path to the packaged app's executable>
//
// Runs this file again inside the app's own runtime (Electron as plain Node, no window) and
// there loads src/headless.js and its libraries out of the app's app.asar, the copy that
// ships. It must reproduce the shared v2 vector byte for byte, and open what it seals with
// fresh randomness. Exits 1 otherwise. CI runs it on every installer (build.yml, `unlock`).
//
// Every key is a public test fixture; nothing is dialled.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const INSIDE = "--inside";

async function inside(asar) {
  assert.ok(process.versions.electron, "not running in the app's Electron");
  const { sealUnlock, openUnlock, unb64 } = await import(pathToFileURL(path.join(asar, "src", "headless.js")).href);
  const vectors = JSON.parse(fs.readFileSync(new URL("../test/vectors/rbkeeper-unlock-v2-vectors.json", import.meta.url), "utf8"));
  const h = vectors.hpke_v2;
  const [frame] = vectors.unlock_request_v2.relayed_frames;
  const ctx = { v: 2, headlessId: frame.headless_id, bootId: frame.boot_id, requestId: frame.request_id };
  const payload = JSON.parse(h.plaintext_utf8);
  const ephPub = unb64(frame.eph_pub, 1216);
  const { enc, ciphertext } = await sealUnlock({ ...ctx, ephPub, payload, ekm: Buffer.from(h.encap_randomness_hex, "hex") });
  assert.equal(enc, h.unlock_response.enc);
  assert.equal(ciphertext, h.unlock_response.ciphertext);
  const fresh = await sealUnlock({ ...ctx, ephPub, payload });
  assert.notEqual(fresh.enc, enc);
  assert.deepEqual(await openUnlock({ ...ctx, ephPriv: Buffer.from(h.recipient_sk_hex, "hex"), ...fresh }), payload);
  console.log(`X-Wing seal ${process.platform}-${process.arch}, Electron ${process.versions.electron}: ok`);
}

function outside(exe) {
  const dir = path.dirname(path.resolve(exe));
  const asar = process.platform === "darwin" ? path.join(dir, "..", "Resources", "app.asar") : path.join(dir, "resources", "app.asar");
  const r = spawnSync(exe, [fileURLToPath(import.meta.url), INSIDE, asar], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8", timeout: 120_000,
  });
  process.stdout.write(r.stdout || "");
  process.stderr.write(r.stderr || "");
  if (r.error) console.error(r.error.message);
  // The line itself, not only the status: an app that ignored the script could exit 0 too.
  const ok = r.status === 0 && (r.stdout || "").includes(`X-Wing seal ${process.platform}-${process.arch}, `);
  if (!ok) console.error(`X-Wing seal ${process.platform}-${process.arch}: FAIL (exit ${r.signal || r.status})`);
  return ok ? 0 : 1;
}

const [arg, asar] = process.argv.slice(2);
if (!arg) { console.error("usage: node scripts/unlock-probe.mjs <app executable>"); process.exit(2); }
if (arg === INSIDE) await inside(asar); else process.exit(outside(arg));
