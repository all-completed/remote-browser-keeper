// rbkeeper-unlock-v2 (issue #42): the X-Wing (ML-KEM-768 + X25519) half of src/headless.js
// against test/vectors/rbkeeper-unlock-v2-vectors.json — a byte-identical copy of
// docs/rbkeeper-unlock-v2-vectors.json in vasyaod/remote-browser-service@315b8e7d. Every
// key in it is a public fixture, none is a credential. v1 is test/headless.test.mjs; what
// main does with the two frames is test/unlock.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  signedBytes, comparisonCode, unlockInfo, unb64, verifyUnlockRequest, sealUnlock, openUnlock,
  createReplayGuard, SUITE_V2,
} from "../src/headless.js";

const load = (n) => JSON.parse(fs.readFileSync(new URL(`./vectors/rbkeeper-unlock-${n}-vectors.json`, import.meta.url), "utf8"));
const V = load("v2");
const hex = (s) => Buffer.from(s, "hex");
const AT = "2026-10-01T00:00:00.000Z";
const pins = { [V.identity.headless_id]: { name: "nas", ed25519_pub: V.identity.ed25519_pub, added_at: AT, updated_at: AT } };
const { unlock_request_v2: u, hpke_v2: h, hpke_v1_answer: h1 } = V;
const [v2Frame, v1Frame] = u.relayed_frames;
const now = v2Frame.ts * 1000;
const ctx = { headlessId: v2Frame.headless_id, bootId: v2Frame.boot_id, requestId: v2Frame.request_id };

test("v2 vectors: the seven signed fields, the comparison code, and an approvable request", () => {
  assert.equal(signedBytes(v2Frame).toString("utf8"), u.signing_bytes_utf8);
  assert.equal(signedBytes(v1Frame).toString("utf8"), u.v1_offer_signing_bytes_utf8);
  assert.equal(comparisonCode(unb64(v1Frame.eph_pub, 32), v1Frame.boot_id), u.v1_offer_comparison_code);
  const v = verifyUnlockRequest(v2Frame, pins, { now });
  assert.equal(v.ok, true);
  assert.equal(v.v, 2);
  assert.equal(v.name, "nas");
  assert.equal(v.code, u.comparison_code);
  assert.equal(v.ephPub.length, 1216);
  assert.equal(SUITE_V2, v2Frame.suite);
});

test("v2 vectors: every keeper_must_refuse frame is refused with the stated reason", () => {
  assert.ok(V.keeper_must_refuse.length >= 5);
  for (const { case: name, reason, frame } of V.keeper_must_refuse) {
    const v = verifyUnlockRequest(frame, pins, { now });
    assert.equal(v.ok, false, name);
    assert.equal(v.reason, reason, name);
    assert.equal(v.ephPub, undefined, `${name}: no key to seal to`);
  }
});

test("v2: frame shape, pin and clock are checked as in v1", () => {
  const reason = (patch, opts = {}) => verifyUnlockRequest({ ...v2Frame, ...patch }, opts.pins || pins, { now: opts.now || now }).reason;
  // the daemon's own `v1` member is never relayed; a v1 frame has no `suite`
  assert.equal(reason({ v1: "x" }), "malformed");
  assert.equal(verifyUnlockRequest({ ...v1Frame, suite: SUITE_V2 }, pins, { now }).reason, "malformed");
  assert.equal(reason({ type: "unlock_request_v3" }), "malformed");
  assert.equal(reason({ type: "constructor" }), "malformed");
  assert.equal(reason({ eph_pub: v1Frame.eph_pub }), "malformed", "a 32-byte key is not an X-Wing key");
  const noSuite = { ...v2Frame }; delete noSuite.suite;
  assert.equal(verifyUnlockRequest(noSuite, pins, { now }).reason, "malformed");
  assert.equal(reason({}, { pins: {} }), "unknown");
  assert.equal(reason({ ts: v2Frame.ts + 1 }), "bad-signature");
  assert.equal(reason({}, { now: now + 721_000 }), "stale");
  // an unpinned or replayed-late marked v1 frame is not worth a warning either
  assert.equal(verifyUnlockRequest(v1Frame, {}, { now }).reason, "unknown");
  assert.equal(verifyUnlockRequest(v1Frame, pins, { now: now + 721_000 }).reason, "stale");
});

test("a request from a daemon that only speaks v1 is still approvable", () => {
  const V1 = load("v1");
  const id = V1.identity;
  const frame = V1.unlock_request.relayed_frame;
  const v = verifyUnlockRequest(frame, { [id.headless_id]: { name: "old", ed25519_pub: id.ed25519_pub, added_at: AT, updated_at: AT } }, { now: frame.ts * 1000 });
  assert.equal(v.ok, true);
  assert.equal(v.v, 1);
});

test("v2 vectors: enc + ciphertext reproduced byte for byte from encap_randomness_hex, and opened", async () => {
  assert.equal(unlockInfo(ctx.headlessId, ctx.bootId, 2).toString("utf8"), h.info_utf8);
  assert.equal(h.recipient_pk, v2Frame.eph_pub);
  const payload = JSON.parse(h.plaintext_utf8);
  const sealed = await sealUnlock({ ...ctx, v: 2, ephPub: unb64(h.recipient_pk, 1216), payload, ekm: hex(h.encap_randomness_hex) });
  assert.deepEqual({ type: "unlock_response", v: 2, request_id: ctx.requestId, ...sealed }, h.unlock_response);
  assert.deepEqual(await openUnlock({ ...ctx, v: 2, ephPriv: hex(h.recipient_sk_hex), ...sealed }), payload);
});

test("v2: a fresh seal differs every time, opens only with its own key and context", async () => {
  const payload = JSON.parse(h.plaintext_utf8);
  const ephPub = unb64(h.recipient_pk, 1216);
  const ephPriv = hex(h.recipient_sk_hex);
  const a = await sealUnlock({ ...ctx, v: 2, ephPub, payload });
  const b = await sealUnlock({ ...ctx, v: 2, ephPub, payload });
  assert.notEqual(a.enc, b.enc);
  assert.equal(unb64(a.enc).length, 1120);
  assert.deepEqual(await openUnlock({ ...ctx, v: 2, ephPriv, ...a }), payload);
  await assert.rejects(openUnlock({ ...ctx, v: 2, ephPriv, ...a, enc: b.enc }));
  await assert.rejects(openUnlock({ ...ctx, v: 2, ephPriv, ...a, requestId: "req-other" }));
  await assert.rejects(openUnlock({ ...ctx, v: 2, ephPriv: Buffer.alloc(32, 1), ...a }));
});

test("the v1 answer to the same daemon still opens, and is no v2 answer", async () => {
  const { enc, ciphertext } = h1.unlock_response;
  assert.deepEqual(await openUnlock({ ...ctx, ephPriv: hex(h1.recipient_sk_hex), enc, ciphertext }), JSON.parse(h1.plaintext_utf8));
  await assert.rejects(openUnlock({ ...ctx, v: 2, ephPriv: hex(h.recipient_sk_hex), enc, ciphertext }));
});

test("replay guard: has() is true only when every key was accepted", () => {
  const g = createReplayGuard();
  g.first("n:a", "r:1");
  assert.equal(g.has("n:a", "r:1"), true);
  assert.equal(g.has("n:a", "r:2"), false);
  assert.equal(g.has("n:b"), false);
});
