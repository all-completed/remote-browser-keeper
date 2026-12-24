// Which TLS key exchange group does the Keeper really negotiate? (issue #40)
//
//   node scripts/tls-probe.mjs <path to the packaged app's executable> [extra app args…]
//
// Starts the real app against a stand-in service on 127.0.0.1 and reads the group off the
// wire, so the answer does not depend on what the app (or its TLS library) says about
// itself. Two launches:
//   hybrid    — the service supports X25519MLKEM768 and X25519: the app's WebSocket and
//               its HTTPS calls must both negotiate X25519MLKEM768;
//   classical — the service supports X25519 only: both must still connect.
// Exits 1 if either does not hold. CI runs it on every installer (build.yml, job `tls`).
//
// Needs `openssl` (a throwaway certificate) and Node 24+ (a server that speaks the hybrid
// group). No secret is involved: the API key is a dummy and only loopback is dialled.
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const HYBRID = "X25519MLKEM768";
const GROUPS = { 0x11ec: HYBRID, 0x001d: "X25519", 0x0017: "P-256", 0x0018: "P-384", 0x0019: "P-521" };
const HELLO_RETRY = "cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c";

// The group in a server's first flight: the key_share extension of its ServerHello
// (RFC 8446 §4.1.3, sent in the clear). null while incomplete; "none" for a TLS 1.2 answer,
// which has no such extension.
export function serverHelloGroup(buf) {
  let hs = Buffer.alloc(0); // the handshake stream, out of its records
  for (let at = 0; at + 5 <= buf.length;) {
    const end = at + 5 + buf.readUInt16BE(at + 3);
    if (end > buf.length) break;
    if (buf[at] === 22) hs = Buffer.concat([hs, buf.subarray(at + 5, end)]);
    at = end;
  }
  for (let at = 0; at + 4 <= hs.length;) {
    const end = at + 4 + hs.readUIntBE(at + 1, 3);
    if (hs[at] !== 2 || end > hs.length) return null;
    const retry = hs.subarray(at + 6, at + 38).toString("hex") === HELLO_RETRY;
    if (retry) { at = end; continue; } // the real ServerHello follows
    let p = at + 38;
    p += 1 + hs[p] + 2 + 1; // session id, cipher suite, compression
    for (p += 2; p + 4 <= end; p += 4 + hs.readUInt16BE(p + 2)) {
      if (hs.readUInt16BE(p) !== 51) continue;
      const id = hs.readUInt16BE(p + 4);
      return GROUPS[id] || "0x" + id.toString(16).padStart(4, "0");
    }
    return "none";
  }
  return null;
}

// A key and self-signed certificate for 127.0.0.1, made for this run and never kept.
export function throwawayCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-tls-cert-"));
  const f = (n) => path.join(dir, n);
  try {
    fs.writeFileSync(f("c.cnf"), "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n"
      + "[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\n");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
      "-config", f("c.cnf"), "-keyout", f("k.pem"), "-out", f("c.pem")], { stdio: "pipe" });
    return { key: fs.readFileSync(f("k.pem")), cert: fs.readFileSync(f("c.pem")) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The stand-in service, supporting only `groups`. A TCP relay in front of it reads each
// connection's ServerHello. `onRequest({ kind: "websocket" | "https", path, group })` is
// called per request that got through, i.e. on a completed handshake.
export async function startService({ groups, key, cert, onRequest }) {
  const groupOf = new Map(); // relay's local port towards the service -> negotiated group
  const seen = (kind, req) => onRequest({ kind, path: req.url, group: groupOf.get(req.socket.remotePort) });
  const service = https.createServer({ key, cert, ecdhCurve: groups }, (req, res) => {
    seen("https", req);
    res.writeHead(503).end(); // "try later": the app stores nothing
  });
  service.on("upgrade", (req, socket) => {
    const accept = crypto.createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.on("error", () => {});
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    seen("websocket", req);
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));

  const open = new Set();
  const relay = net.createServer((client) => {
    const up = net.connect(service.address().port, "127.0.0.1");
    let head = Buffer.alloc(0);
    up.on("data", (d) => {
      if (!groupOf.has(up.localPort)) {
        head = Buffer.concat([head, d]);
        const group = serverHelloGroup(head);
        if (group) groupOf.set(up.localPort, group);
      }
      client.write(d);
    });
    client.pipe(up);
    for (const [a, b] of [[client, up], [up, client]]) {
      open.add(a);
      a.on("error", () => {});
      a.on("close", () => { open.delete(a); b.destroy(); });
    }
  });
  await new Promise((r) => relay.listen(0, "127.0.0.1", r));
  return {
    port: relay.address().port,
    close() {
      for (const s of open) s.destroy();
      relay.close();
      service.close();
    },
  };
}

// One launch of the app: the group of its first WebSocket and first HTTPS request.
async function launch(exe, args, groups, pair, timeoutMs = 90000) {
  const got = {};
  let done;
  const both = new Promise((r) => { done = r; });
  const service = await startService({
    groups, ...pair,
    onRequest({ kind, path: p, group }) {
      got[kind] ??= { group, path: p };
      if (got.websocket && got.https) done();
    },
  });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-tls-app-"));
  const env = {
    ...process.env,
    RBS_URL: `https://127.0.0.1:${service.port}`,
    AC_API_KEY: "dummy-key-for-the-tls-probe", // not a credential
    NODE_TLS_REJECT_UNAUTHORIZED: "0",         // the throwaway certificate, this child only
  };
  const child = spawn(exe, [...args, `--user-data-dir=${userData}`], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  let timer;
  const why = await Promise.race([
    both.then(() => null),
    new Promise((r) => { timer = setTimeout(() => r(`nothing more within ${timeoutMs / 1000}s`), timeoutMs); }),
    new Promise((r) => child.on("error", (e) => r("could not start the app: " + e.message))),
    new Promise((r) => child.on("exit", (code, sig) => r(`the app exited (${sig || code})`))),
  ]);
  clearTimeout(timer);
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    const gone = new Promise((r) => child.on("exit", r));
    child.kill("SIGKILL");
    await gone;
  }
  service.close();
  const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* temp */ } };
  rm(userData);
  // What the app keeps per service URL — this run's own port, so never a real one's.
  rm(path.join(os.homedir(), ".remote-browser-keeper", `127.0.0.1_${service.port}`));
  if (why) console.error(`--- ${why}; the app's output:\n${log.slice(-4000)}\n---`);
  return got;
}

async function main([exe, ...args]) {
  if (!exe) { console.error("usage: node scripts/tls-probe.mjs <app executable> [app args…]"); return 2; }
  const pair = throwawayCert();
  let ok = true;
  for (const [name, groups, want] of [["hybrid", `${HYBRID}:X25519`, HYBRID], ["classical", "X25519", "X25519"]]) {
    const got = await launch(exe, args, groups, pair);
    for (const kind of ["websocket", "https"]) {
      const g = got[kind]?.group || "NO CONNECTION";
      const pass = g === want;
      ok &&= pass;
      console.log(`TLS ${process.platform}-${process.arch} service=${name} ${kind}: ${g}`
        + `${got[kind] ? " (" + got[kind].path + ")" : ""} — ${pass ? "ok" : "FAIL, want " + want}`);
    }
  }
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2)));
