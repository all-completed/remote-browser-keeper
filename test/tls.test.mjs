// Post-quantum key exchange (issue #40): the two clients src/main.js uses — `ws` and
// `fetch` — against a real local TLS service, with the negotiated group read off the wire.
// This is plain Node; scripts/tls-probe.mjs asks the same of the packaged app in CI.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import tls from "node:tls";
import { WebSocket } from "ws";
import { KEY_EXCHANGE_GROUPS, preferPostQuantum } from "../src/tls.js";
import { HYBRID, serverHelloGroup, startService, throwawayCert } from "../scripts/tls-probe.mjs";

const libraryDefault = tls.DEFAULT_ECDH_CURVE;
const hybridHere = (() => {
  try { tls.createSecureContext({ ecdhCurve: HYBRID }); return true; } catch { return false; }
})();
const needsHybrid = { skip: hybridHere ? false : "this Node's OpenSSL has no X25519MLKEM768 (Node 24+ does)" };
const pair = throwawayCert();

// { websocket, https }: what each client negotiated with a service supporting `groups`.
async function negotiate(groups) {
  const got = {};
  const service = await startService({ groups, ...pair, onRequest: ({ kind, group }) => { got[kind] = group; } });
  const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // the throwaway certificate
  try {
    const ws = new WebSocket(`wss://127.0.0.1:${service.port}/api/keeper/ws`);
    await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
    ws.terminate();
    await (await fetch(`https://127.0.0.1:${service.port}/api/vault`)).arrayBuffer();
  } finally {
    if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
    service.close();
  }
  return got;
}

test.afterEach(() => { tls.DEFAULT_ECDH_CURVE = libraryDefault; });

test("the WebSocket and fetch both move from classical to the hybrid group", needsHybrid, async () => {
  // Electron's BoringSSL default. Newer OpenSSL prefers the hybrid by itself, so start
  // from the classical list — otherwise this would pass without the setting.
  tls.DEFAULT_ECDH_CURVE = "X25519:P-256:P-384";
  assert.deepEqual(await negotiate(`${HYBRID}:X25519`), { websocket: "X25519", https: "X25519" });
  assert.equal(preferPostQuantum(), true);
  assert.deepEqual(await negotiate(`${HYBRID}:X25519`), { websocket: HYBRID, https: HYBRID });
});

test("a classical-only service is still reached", needsHybrid, async () => {
  assert.equal(preferPostQuantum(), true);
  assert.deepEqual(await negotiate("X25519"), { websocket: "X25519", https: "X25519" });
  assert.deepEqual(await negotiate("P-256"), { websocket: "P-256", https: "P-256" }); // via HelloRetryRequest
});

test("a TLS library without the hybrid group keeps its own defaults", (t) => {
  t.mock.method(console, "warn", () => {});
  const lib = {
    DEFAULT_ECDH_CURVE: "auto",
    createSecureContext() { throw new Error("Failed to set ECDH curve"); },
  };
  assert.equal(preferPostQuantum(lib), false);
  assert.equal(lib.DEFAULT_ECDH_CURVE, "auto");
  assert.equal(console.warn.mock.callCount(), 1);
});

test("main.js turns it on before it can connect", () => {
  const src = fs.readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const on = src.indexOf("\npreferPostQuantum();");
  assert.ok(on > 0 && on < src.indexOf("app.whenReady()"));
  assert.equal(KEY_EXCHANGE_GROUPS.split(":")[0], HYBRID);
});

test("serverHelloGroup: an incomplete flight is not an answer; TLS 1.2 has no group", () => {
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0, 0xc0, 0x2f, 0, 0, 0])]);
  const hello = Buffer.concat([Buffer.from([2, 0, 0, body.length]), body]);
  const record = Buffer.concat([Buffer.from([22, 3, 3, 0, hello.length]), hello]);
  assert.equal(serverHelloGroup(record), "none");
  assert.equal(serverHelloGroup(record.subarray(0, 20)), null);
});
