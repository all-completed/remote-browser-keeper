// Remote Browser Keeper — tray app.
// Connects to the service's keeper WebSocket, and on a "fill_request" pops up a
// prompt asking the user for the value, then sends it straight back to the
// service. The value never goes anywhere else.
import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, shell } from "electron";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import QRCode from "qrcode";
import { loadConfig, keeperWsUrl } from "./config.js";
import { preferPostQuantum } from "./tls.js";
import { createSecretStore } from "./secrets.js";
import { loadCards, saveCards, autofillEnabled, isCardOnlyRequest, buildCardValues, cardOptions, mapCardToFields, hostFromUrl, findCardForDomain, approveDomain, approveAllSites, mergeRemoteCards, dropLegacyCardsFile } from "./cards.js";
import { available as secureStorageAvailable } from "./securestore.js";
import { getSaved, saveValue, forget as forgetField, listSaved, forgetAll as forgetAllFields, localVaultMap, mergeRemoteVault } from "./fieldstore.js";
import { syncVault, pullVault, putVault, emptyVault, generateVaultKey, userVaultKey, decryptLegacyV1, legacyV1SecretId, FORMAT_V1, VaultKeyMismatch } from "./vault.js";
import { loadVaultKey, saveVaultKey, ensureVaultKey, vaultKeyForPairing } from "./vaultkey.js";
import { buildDeviceReport, adoptDeviceId } from "./device.js";
import { enrollDevice, pickCredential, classifyAuthFailure, enrollmentState, shouldEnroll, REFUSALS_BEFORE_DISCARD } from "./enroll.js";
import { loadDeviceToken, loadDeviceEnrollment, saveDeviceToken, clearDeviceToken } from "./devicetoken.js";
import { generateSharedValues, isNumericField } from "./genpassword.js";
import { loadSettings, saveSettings } from "./settings.js";
import { mergeHistory } from "./historymerge.js";
import { fetchServerHistory, fetchServerScreenshot } from "./historyapi.js";
import { normalizeDeclineReason } from "./declinereason.js";
import { requestDeadline } from "./deadline.js";
import { createOutbox } from "./outbox.js";
import { rendererUrl, refuseSender } from "./ipcsender.js";
import { restore as restoreBounds, snapshot as snapshotBounds, MIN as MIN_BOUNDS } from "./windowstate.js";
import { isOneTimeCode, autofillValues, savableValues } from "./onetimecode.js";
import {
  UNLOCK_TIMEOUT_MS, parsePublicKey, isValidName, pinEntry, pinTombstone, mergeHeadlessPins, activePins,
  isUnlockRequest, verifyUnlockRequest, createReplayGuard, buildUnlockPayload, sealUnlock, registerHeadless, deleteHeadless,
  SecretBoundToken, enrollHeadlessDevice, revokeDevice, revokeOlderHeadless, unlockLogLine,
} from "./headless.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Before anything can connect: the WebSocket and every fetch below (issue #40).
preferPostQuantum();

// Renderer is built by Vite to ../renderer-dist — ONE document, app.html, the whole UI of
// the one window (issue #28). With KEEPER_DEV=1, load from the Vite dev server instead for
// hot-reload.
const KEEPER_DEV = process.env.KEEPER_DEV === "1";
const RENDERER_DIR = path.join(__dirname, "..", "renderer-dist");
// The one definition of "our own document", used BOTH to load a window and to check that
// a message really came from it (see ipcsender.js) — so the two cannot drift apart.
function pageUrl(name) { return rendererUrl(name, { dev: KEEPER_DEV, rendererDir: RENDERER_DIR }); }
function loadWindow(win, name) {
  // Which document this window holds. The IPC guard reads it back off the window to know
  // which document a message from it is supposed to be coming from.
  win.keeperPage = name;
  // A window whose content fails to load still shows its frame, so the failure would
  // otherwise be a silent empty box. Name it in the log (an open fill request additionally
  // turns it into a user-visible failure — see failPrompt).
  const wc = win.webContents;
  wc.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame) console.error(`[keeper] ${name} window failed to load: ${code} ${desc} ${url}`);
  });
  wc.on("preload-error", (_e, preloadPath, err) => {
    console.error(`[keeper] ${name} window preload error (${preloadPath}):`, (err && err.message) || err);
  });
  wc.on("render-process-gone", (_e, details) => {
    console.error(`[keeper] ${name} window renderer gone:`, (details && details.reason) || "?");
  });
  win.loadURL(pageUrl(name));
}

// Every ipcMain handler below names the window it serves — since issue #28 that is always
// the one main window — and starts with this: the message is answered only when it came
// from that window's top frame, with our own document (app.html) still in it. See
// ipcsender.js for why — in short, `ipcMain` has no idea which renderer a channel belongs
// to, so without this every handler serves every renderer and every frame, and the ones
// that carry a secret (pair:qr, fields:reveal, keeper:card-values, keeper:saved-values,
// cards:load) or answer a request (keeper:submit) serve it to whichever asks first.
//
// A refusal is a real event — the app itself never produces one — so it is logged rather
// than swallowed. The handler then returns its ordinary "nothing" (null / [] / {ok:false}),
// never an error that would tell a caller the channel exists.
function fromWindow(e, channel, ...wins) {
  let frameUrl = null;
  let isMainFrame = false;
  try {
    const frame = e.senderFrame;                 // throws once the frame is disposed
    isMainFrame = !!frame && frame === e.sender.mainFrame;
    frameUrl = frame ? frame.url : null;
  } catch { /* frame gone — leaves frameUrl null, which is refused below */ }
  const allowed = wins
    .filter((w) => w && !w.isDestroyed())
    .map((w) => ({ id: w.webContents.id, url: pageUrl(w.keeperPage), page: w.keeperPage }));
  const refusal = refuseSender({ senderId: e.sender.id, frameUrl, isMainFrame }, allowed);
  if (refusal) console.error(`[keeper] refused IPC "${channel}": ${refusal}`);
  return !refusal;
}

// ---------- Local request history (NEVER stores values) ----------
const HISTORY_MAX = 2000;                       // keep at most this many entries
const HISTORY_MAX_AGE_MS = 6 * 30 * 24 * 3600 * 1000; // ~6 months
// History/screenshots live under ~/.remote-browser-keeper/<base-url>/ so dev and
// prod (different service URLs) are kept in separate folders automatically.
function sanitizeForPath(s) {
  return (
    String(s || "")
      .replace(/^https?:\/\//, "")
      .replace(/\/+$/, "")
      .replace(/[^A-Za-z0-9._-]/g, "_") || "default"
  );
}
function cardBaseUrl() { return loadConfig().baseUrl; }
let _dataDir = null;
function dataDir() {
  if (!_dataDir) {
    const { baseUrl } = loadConfig();
    _dataDir = path.join(app.getPath("home"), ".remote-browser-keeper", sanitizeForPath(baseUrl));
    try { fs.mkdirSync(_dataDir, { recursive: true }); } catch {}
  }
  return _dataDir;
}
function historyPath() {
  return path.join(dataDir(), "history.jsonl");
}
function screenshotsDir() {
  return path.join(dataDir(), "screenshots");
}
function screenshotFile(id) {
  return path.join(screenshotsDir(), id + ".jpg");
}
// request_id is a server UUID; restrict to safe chars to prevent path traversal.
function safeId(id) {
  return (typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)) ? id : null;
}
// The proof screenshot (same image the prompt showed) is stored on the local
// machine next to the log, as screenshots/<request_id>.jpg. Values are still
// never stored.
function saveScreenshot(id, dataUrl) {
  const sid = safeId(id);
  if (!sid || typeof dataUrl !== "string" || !/^data:image\//.test(dataUrl)) return false;
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return false;
  try {
    fs.mkdirSync(screenshotsDir(), { recursive: true });
    fs.writeFileSync(screenshotFile(sid), Buffer.from(dataUrl.slice(comma + 1), "base64"));
    return true;
  } catch { return false; }
}
// Delete screenshot files whose request_id is no longer in the (already-evicted)
// log — so screenshots are evicted together with their history entries.
function reconcileScreenshots(keepIds) {
  let files = [];
  try { files = fs.readdirSync(screenshotsDir()); } catch { return; }
  for (const f of files) {
    if (!f.endsWith(".jpg")) continue;
    if (!keepIds.has(f.slice(0, -4))) {
      try { fs.unlinkSync(path.join(screenshotsDir(), f)); } catch {}
    }
  }
}
// Add a new event and evict in the same operation: read the log, append the new
// record, drop anything older than HISTORY_MAX_AGE_MS, keep the last HISTORY_MAX,
// write once, then evict orphaned screenshots. Eviction therefore always runs at
// the moment an event is added.
// `reason` is the user's optional note on a decline (issue #11) — plain text, never a
// value, and only present when they wrote one.
function recordHistory(req, outcome, reason) {
  if (!req) return;
  try {
    const now = new Date();
    const hasShot = saveScreenshot(req.request_id, req.screenshot);
    const rec = {
      request_id: req.request_id,
      session_id: req.session_id || null,
      url: req.url || null,
      requested_at: req._requested_at || null, // when the request arrived (ISO)
      resolved_at: now.toISOString(),
      // "submitted" (user sent values) | "cancelled" | "autofilled" | "ui_failed" | "expired"
      // | "undelivered" (answered here, but the link never came back — issue #19; written as
      // a SECOND record for the request, which supersedes the first: see mergeHistory)
      outcome,
      ...(reason ? { reason } : {}), // why it was declined, when the user said
      screenshot: hasShot ? "screenshots/" + req.request_id + ".jpg" : null,
      fields: (Array.isArray(req.fields) ? req.fields : []).map((f) => ({
        selector: f.selector,
        label: f.label || null,
        field: f.field || null,
        length: Number.isInteger(f.length) ? f.length : null,
        format: f.format || null,
      })),
    };
    const p = historyPath();
    let lines = [];
    try { lines = fs.readFileSync(p, "utf8").split("\n").filter(Boolean); } catch {}
    lines.push(JSON.stringify(rec));
    const cutoff = now.getTime() - HISTORY_MAX_AGE_MS;
    lines = lines.filter((ln) => {
      try {
        const t = Date.parse(JSON.parse(ln).resolved_at || "");
        return Number.isNaN(t) ? true : t >= cutoff;
      } catch { return false; } // drop unparseable lines
    });
    if (lines.length > HISTORY_MAX) lines = lines.slice(-HISTORY_MAX);
    fs.writeFileSync(p, lines.join("\n") + "\n");
    const keep = new Set();
    for (const ln of lines) { try { keep.add(JSON.parse(ln).request_id); } catch {} }
    reconcileScreenshots(keep);
  } catch (e) {
    console.warn("[keeper] history write failed:", e.message);
  }
}

// Parse the local history log (newest first); tolerant of partial/bad lines.
function readHistory() {
  try {
    const lines = fs.readFileSync(historyPath(), "utf8").split("\n").filter(Boolean);
    const out = [];
    for (const ln of lines) { try { out.push(JSON.parse(ln)); } catch {} }
    return out.reverse();
  } catch { return []; }
}

let tray = null;
let ws = null;
let reconnectTimer = null;
let reconnectDelay = 1000; // backoff, capped at 30s
let connected = false;
let heartbeatTimer = null;
let lastRx = 0; // last time any frame arrived (pong or otherwise)
const HEARTBEAT_MS = 25000; // how often we ping the service
const DEAD_AFTER_MS = 70000; // no inbound frame this long => socket is dead
const pending = new Map(); // request_id -> request payload (awaiting user)
const queue = []; // request_ids waiting for the Approvals page (queue[0] is on screen)
// Answers the socket could not take (issue #19). A fill/secret answer is never dropped on
// the floor: it waits here for the reconnect, and if the request dies first that is
// reported, not swallowed. In memory only — it holds the user's values. See outbox.js.
const outbox = createOutbox({ send: safeSend });
let lastUndelivered = null; // { requestId, why, at } — shown in the tray until dismissed

// ---------- Keeper WebSocket ----------
function connect() {
  const cfg = loadConfig();
  // This device's own token when it has one, else the shared account key — which is
  // exactly today's behaviour, and stays the fallback forever (issue #15).
  const cred = pickCredential({ deviceToken: loadDeviceToken(cfg.baseUrl), apiKey: cfg.apiKey });
  credentialKind = cred.kind;
  if (!cred.token) {
    console.warn("[keeper] no API key (AC_API_KEY / ~/.ac-api-key); will retry");
  }
  const url = keeperWsUrl(cfg);
  // Token goes in the Authorization header, NOT the URL, so it never leaks into
  // proxy/access logs. (Node's ws client supports request headers.) The service refuses
  // device tokens on the query string outright, so the header is the only way for one.
  ws = new WebSocket(url, {
    headers: cred.token ? { Authorization: `Bearer ${cred.token}` } : {},
  });

  ws.on("open", () => {
    connected = true;
    reconnectDelay = 1000;
    // Say who we are and which vault we hold, so the account can be asked "which devices
    // are paired, and is any of them stuck on the legacy key model?". Inert metadata only
    // (see device.js). `app`/`version` stay at the top level for older services.
    const report = deviceReport({ refresh: true });
    safeSend({ type: "hello", app: "remote-browser-keeper", version: app.getVersion(), ...report });
    lastSentReport = JSON.stringify(report);
    startHeartbeat();
    updateTray();
    if (credentialKind === "device") refusedUpgrades = 0; // this token still works
    console.log("[keeper] connected" + (credentialKind === "device" ? " (device token)" : ""));
    // Before anything else on this socket: an answer the user already gave while we were
    // down is the one thing here that somebody is actively waiting for.
    flushOutbox();
    // Pull any vault entries saved on another paired device (and push ours).
    void syncVaultNow();
    // Now that the link is proven, see whether this service can give this device a
    // credential of its own. Deliberately after connecting, never before: a Keeper that
    // works today must not be held up by an endpoint that may not exist.
    void maybeEnroll();
  });

  ws.on("message", (data) => {
    lastRx = Date.now(); // any frame proves the link is alive
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.type === "ping") { safeSend({ type: "pong" }); return; }
    if (msg.type === "pong") { return; } // heartbeat reply (already counted above)
    if (msg.type === "secret_request" && msg.request_id) { handleSecretRequest(msg); return; }
    // A headless Keeper restarted and asks for the vault key (headless.js). Only ever
    // shown for a pinned daemon with a valid signature; never answered without the user.
    if (isUnlockRequest(msg.type) && msg.request_id) { void handleUnlockRequest(msg); return; }
    if (msg.type === "unlock_resolved" && msg.request_id) {
      if (pendingUnlocks.has(msg.request_id)) {
        console.log(unlockLogLine("resolved-elsewhere", { request_id: msg.request_id, status: msg.status }));
        finishUnlock(msg.request_id);
      }
      return;
    }
    // Another keeper (or a timeout) already resolved this request server-side —
    // dismiss our prompt for it so the user isn't asked twice. A queued answer for it is
    // dropped rather than reported: nobody is waiting for it, and it holds values.
    if (msg.type === "request_resolved" && msg.request_id) {
      if (outbox.drop(msg.request_id)) console.log("[keeper] queued answer for", msg.request_id, "is moot — resolved elsewhere");
      dismissRequest(msg.request_id);
      return;
    }
    if (msg.type === "fill_request" && msg.request_id) {
      if (pending.has(msg.request_id)) return; // dedup: server replays pending on reconnect
      // We already answered this one while the link was down — the replay only proves the
      // service is still waiting. Push the answer again instead of asking the user twice.
      if (outbox.has(msg.request_id)) { flushOutbox(); return; }
      msg._requested_at = new Date().toISOString();
      msg._expires_at = requestDeadline(msg); // absolute, off the frame — null if not on the wire
      // A replay can carry a request the service has already given up on. Asking the user
      // for a value nobody is waiting for (or auto-filling one) only wastes the secret.
      if (msg._expires_at != null && msg._expires_at <= Date.now()) {
        console.log("[keeper] fill_request", msg.request_id, "arrived past its deadline — not shown");
        recordHistory(msg, "expired");
        return;
      }
      if (tryAutofillCard(msg)) return; // answered from a saved card; no prompt
      if (tryAutofillGenerate(msg)) return; // generate-only request → create + fill, no prompt
      if (tryAutofillFields(msg)) return; // every field saved with "don't ask again"
      pending.set(msg.request_id, msg);
      queue.push(msg.request_id);
      armExpiry(msg);
      showNextPrompt();
    }
  });

  ws.on("close", (code, reasonBuf) => {
    connected = false;
    stopHeartbeat();
    handleAuthClose({ code, reason: reasonBuf ? reasonBuf.toString() : "" });
    updateTray();
    scheduleReconnect();
  });
  // A rejected upgrade (401) surfaces here, not as a close frame, and carries the
  // service's status — which is how we tell "token revoked" from "network is down".
  //
  // It must also drive the reconnect itself: a socket that never reached OPEN emits no
  // "close" once the response is destroyed, so without this the Keeper would sit offline
  // forever after a single 401 — which is precisely the dead-token loop issue #15 rules
  // out, in its quietest form. scheduleReconnect() is idempotent, so a "close" arriving
  // anyway costs nothing.
  ws.on("unexpected-response", (req, res) => {
    handleAuthClose({ httpStatus: res.statusCode, reason: res.statusMessage || "" });
    try { res.destroy(); } catch {}
    try { req.destroy(); } catch {}
    connected = false;
    stopHeartbeat();
    updateTray();
    scheduleReconnect();
  });
  ws.on("error", (e) => { console.warn("[keeper] ws error", e.message); try { ws.close(); } catch {} });
}

// App-level heartbeat so the tray status is truthful and we recover from half-open
// sockets (laptop sleep, network change, abrupt server restart) that deliver no
// close event. We ping the service every HEARTBEAT_MS; if nothing comes back for
// DEAD_AFTER_MS we terminate the socket, which fires "close" -> reconnect. The
// service does the symmetric check and answers our ping with a pong.
function startHeartbeat() {
  stopHeartbeat();
  lastRx = Date.now();
  heartbeatTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastRx > DEAD_AFTER_MS) {
      console.warn("[keeper] heartbeat timeout; socket is dead, forcing reconnect");
      connected = false;
      updateTray();
      try { ws.terminate(); } catch { try { ws.close(); } catch {} }
      return;
    }
    safeSend({ type: "ping" });
  }, HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

// ---------- Device enrollment (issue #15) ----------
// Which credential the live socket is using, and how enrollment is going on this run.
let credentialKind = "none";        // "device" | "account" | "none"
let rejectedTokens = 0;             // device tokens the service refused this run
let refusedUpgrades = 0;            // consecutive refusals of the CURRENT token
const enrollState = enrollmentState();

// The credential the HTTP API sees — the same precedence as the socket, for the same
// reason. Once this device has a token of its own, that token is what proves who it is,
// and it keeps working after the account key is rotated; leaving the HTTP calls on the
// account key would let the Keeper look perfectly connected while the vault, the server
// history and the screenshots quietly 401. The service accepts a device token from a
// header (server/main.py:367-374 on remote-browser-service@7f4e984) and deliberately
// never from a query param, which is where these calls already put it.
//
// NOT used by the pair-phone QR: that hands a *different* device a credential, and this
// device's own token is precisely what must not travel.
function apiConn(cfg) {
  const cred = pickCredential({ deviceToken: loadDeviceToken(cfg.baseUrl), apiKey: cfg.apiKey });
  return { baseUrl: cfg.baseUrl, apiKey: cred.token };
}

// Ask the service, once the socket is up, for a token belonging to this device alone.
//
// Everything about this is best-effort by design. A service that predates #33 answers
// 404, one without a metadata store answers 503, and either way we say so once and keep
// using the account key — which is not a degraded mode, it is the mode every Keeper has
// always run in. Nothing here can leave the app worse off than not calling it.
async function maybeEnroll() {
  const cfg = loadConfig();
  if (!shouldEnroll(enrollState, {
    hasDeviceToken: !!loadDeviceToken(cfg.baseUrl),
    hasApiKey: !!cfg.apiKey,
  })) return;
  enrollState.lastAttempt = Date.now();
  enrollState.attempts += 1;
  const identity = (deviceReport().device) || {};
  const res = await enrollDevice({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, identity });
  if (!res.ok) {
    enrollState.lastError = res.reason;
    if (res.reason === "unsupported") {
      enrollState.supported = false;
      console.log("[keeper] service has no device enrollment; staying on the account key");
    } else {
      console.warn("[keeper] device enrollment failed (" + res.reason + "); staying on the account key");
    }
    return;
  }
  enrollState.supported = true;
  saveDeviceToken(cfg.baseUrl, { token: res.token, deviceId: res.deviceId, secretBound: res.secretBound });
  // The service is the authority on this device's id from here on; match it so our
  // `hello` names the record the user revokes on the Devices page.
  if (adoptDeviceId(cfg.baseUrl, res.deviceId)) deviceReport({ refresh: true });
  if (!res.secretBound) {
    // Enrolled without inheriting an encryption secret: fills still work, but this
    // device cannot be the key authority for NEW encrypted sessions. Worth saying out
    // loud rather than discovering it at the first encrypted open.
    console.warn("[keeper] device token carries no encryption secret; new encrypted sessions may not bind to it");
  }
  console.log("[keeper] enrolled as device", res.deviceId || "(unnamed)", "— reconnecting with its own token");
  // Reconnect so the socket itself is authenticated by the new token, which is what
  // makes this device's identity proven rather than self-declared.
  try { if (ws) ws.close(); } catch {}
}

// The service refused, or hung up on, a socket we authenticated with a device token.
// That is a revoke (or a record this deployment can't see) — drop the token and let the
// next reconnect go out on the account key. Falling back rather than retrying is the
// difference between "re-enrolls on its own" and the silent auth-failure loop the issue
// rules out; the account key still works, so the user sees a working Keeper.
function handleAuthClose({ httpStatus = 0, code = 0, reason = "" } = {}) {
  const verdict = classifyAuthFailure({ kind: credentialKind, httpStatus, code, reason });
  if (verdict === "none") return;
  // A refused UPGRADE is not proof of a revoke: the service rejects a device token
  // whenever it cannot READ its device records, on purpose, expecting us to retry
  // (server/main.py:180-198 "a transient Auth0 outage costs a retry, not a bad grant").
  // Its in-process record cache does not survive a deploy, and Auth0's user-search is
  // eventually consistent, so this is a real event, not a thought experiment. Present
  // the same token again a couple of times before concluding the record is gone —
  // otherwise one blip costs this device its credential and burns one of the eight
  // records the account is allowed, evicting the least-recently-seen real device.
  if (verdict === "refused" && ++refusedUpgrades < REFUSALS_BEFORE_DISCARD) {
    console.warn("[keeper] device token refused (HTTP " + httpStatus + ") — retrying it ("
      + refusedUpgrades + "/" + REFUSALS_BEFORE_DISCARD + ")");
    reconnectDelay = 1000;
    return;
  }
  refusedUpgrades = 0;
  const cfg = loadConfig();
  clearDeviceToken(cfg.baseUrl);
  credentialKind = cfg.apiKey ? "account" : "none";
  // Allow one immediate re-enrollment attempt: if the user revoked to re-pair, this
  // device comes back with a fresh token instead of sitting on the shared key. Only
  // once, though — a service that mints tokens it then rejects would otherwise have us
  // spinning enroll/reject forever, and the account key works fine meanwhile.
  rejectedTokens += 1;
  if (rejectedTokens < 2) enrollState.lastAttempt = 0;
  else enrollState.supported = false;
  // The credential just changed, so the next attempt is a fresh start, not a retry of
  // the one that failed — don't make the user wait out a grown backoff for it.
  reconnectDelay = 1000;
  console.warn("[keeper] device token rejected ("
    + (httpStatus ? "HTTP " + httpStatus : "close " + code) + "); falling back to the account key");
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    connect();
  }, reconnectDelay);
}

// Fire-and-forget: fine for a ping/hello/device_state, where a frame lost to a closed
// socket costs nothing (the next one carries the same truth). Returns whether the frame
// actually went out — anything somebody is WAITING for must go through sendAnswer instead.
function safeSend(obj) {
  try {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(obj));
    return true;
  } catch (e) {
    console.warn("[keeper] send failed:", e.message);
    return false;
  }
}

// The single path for every fill_response/secret_response: the frames a request is blocked
// on. If the socket cannot take it, it is queued and re-sent on reconnect (outbox.js), and
// the user is told the answer is still in flight rather than being left to believe it landed.
function sendAnswer(frame, { expiresAt = null, req = null } = {}) {
  const { sent, evicted } = outbox.deliver(frame, { expiresAt, meta: req });
  reportUndelivered(evicted);
  if (!sent) {
    console.warn("[keeper] link is down — answer for request", frame.request_id,
      "is queued and will be sent on reconnect");
    startOutboxTicker();
    updateTray();
  }
  return sent;
}

// While anything is queued the outbox must be looked at on its own schedule, not only when
// a socket opens. Two outages have no close/open event to hang off: a connect attempt that
// HANGS (a black-holed network, rather than one that refuses), and an open socket whose
// writes fail. In both, the only other tick — the reconnect backoff — has already run, and
// an answer would sit there past its deadline with the user still believing it landed.
const OUTBOX_TICK_MS = 5000;
let outboxTimer = null;
function startOutboxTicker() {
  if (outboxTimer || !outbox.size()) return;
  outboxTimer = setInterval(() => {
    flushOutbox();
    if (!outbox.size()) { clearInterval(outboxTimer); outboxTimer = null; }
  }, OUTBOX_TICK_MS);
}

// Push whatever the last outage left queued, and name whatever can no longer be delivered.
function flushOutbox() {
  const { sent, evicted } = outbox.flush();
  for (const e of sent) console.log("[keeper] delivered queued answer for request", e.requestId);
  reportUndelivered(evicted);
  if (sent.length) updateTray();
}

// An answer that never reached the service before its request stopped being answerable.
// Same doctrine as failPrompt: a failure gets a name, in the log, in the tray and in
// History (the later `undelivered` record supersedes the earlier `submitted` one — the log
// is read newest-first and mergeHistory keeps the newest line per request_id). The one
// thing this outcome must never be is invisible.
function reportUndelivered(entries) {
  for (const e of entries) {
    const kind = e.frame && e.frame.type === "secret_response" ? "secret" : "fill";
    console.error("[keeper] " + kind + " answer for request " + e.requestId + " was NEVER DELIVERED"
      + " (" + e.why + ") — the connection did not come back before the request stopped being answerable");
    lastUndelivered = { requestId: e.requestId, why: e.why, at: new Date().toISOString() };
    if (e.meta) recordHistory(e.meta, "undelivered");
  }
  if (entries.length) updateTray();
}

// Service asked for a session-encryption secret by secret_id (zero-knowledge
// decryption). Phase 1: auto-respond from the per-env filesystem vault. The
// user-facing Approve Once/24h/Always/Deny prompt is the next phase. The secret
// is sent only over this authenticated socket and is never logged.
function handleSecretRequest(msg) {
  const sidShort = String(msg.secret_id || "").slice(0, 12) + "…";
  let secret = null;
  try {
    const { baseUrl } = loadConfig();
    secret = createSecretStore({ baseUrl }).getSecret(msg.secret_id);
  } catch (e) {
    console.warn("[keeper] secret store error:", e.message);
  }
  if (secret) {
    sendAnswer({ type: "secret_response", request_id: msg.request_id, secret, grant: "once" });
    console.log("[keeper] secret_request", sidShort, "-> responded");
  } else {
    sendAnswer({ type: "secret_response", request_id: msg.request_id, denied: true });
    console.warn("[keeper] secret_request", sidShort, "-> not in vault, denied");
  }
}

// Resolve the vault key to sync with. The vault has its own DEDICATED password
// (vaultkey.js), independent of the session secret. Returns { key } to sync with,
// { repair: true } when this device must re-pair to pick up a password another device
// set, or { transient: true } on a network hiccup. Handles the one-time v1->v2
// migration (the old vault was keyed by the session secret with a leaked secret_id).
let vaultNeedsRepair = false;
async function resolveVaultKey(cfg) {
  const existing = loadVaultKey(cfg.baseUrl);
  if (existing) return { key: existing };
  // No local vault key yet — decide from the server: fresh-generate, migrate, or re-pair.
  let status = 0, body = null;
  try {
    const res = await fetch(cfg.baseUrl.replace(/\/+$/, "") + "/api/vault", { headers: { Authorization: `Bearer ${cfg.apiKey}` } });
    status = res.status;
    if (res.ok) body = await res.json();
    else if (status === 401 || status === 403) {
      // Not transient, and not silent: the socket may well be up on a device token
      // while the credential these calls carry is dead. Say so, or the vault just
      // stops syncing behind a tray icon that reads "connected".
      console.warn("[keeper] vault: the service rejected our credential (HTTP " + status + ")");
      return { transient: true };
    }
    else if (status !== 404) return { transient: true };
  } catch { return { transient: true }; }
  if (status === 404 || !body) return { key: saveVaultKey(cfg.baseUrl, generateVaultKey()) }; // brand-new
  if (body.format === FORMAT_V1) {
    let sessionSecret = null;
    try { sessionSecret = createSecretStore({ baseUrl: cfg.baseUrl }).firstSecret(); } catch { /* none */ }
    if (sessionSecret && body.secret_id === legacyV1SecretId(sessionSecret)) {
      const data = decryptLegacyV1(sessionSecret, body.ciphertext); // lift the old blob…
      const key = generateVaultKey();                                // …under a fresh dedicated key
      const put = await putVault(cfg, key, data, Number(body.version) || 0, {});
      if (put.conflict) return { transient: true };
      saveVaultKey(cfg.baseUrl, key);
      console.log("[keeper] vault migrated v1 -> v2 (dedicated key, leaked secret_id retired)");
      return { key };
    }
    return { repair: true }; // v1 but not ours to decrypt
  }
  return { repair: true }; // already v2 under an unknown password — re-pair to get it
}

// Merge the decrypted remote vault blob with this device's local state: "vault"-scoped
// saved fields AND saved cards (each merged per-entry, last-write-wins with tombstones).
// Unknown collections are preserved so a newer client can add more without loss.
// The pinned headless Keepers ({ <id>: { name, ed25519_pub, added_at, updated_at } }).
// Held in memory only: the vault is where they live, and they are known only once a
// vault sync has merged them in (pinsLoaded). Until then no unlock request is shown.
let headlessPins = {};
let pinsLoaded = false;
function mergeVaultBlob(baseUrl, remoteBlob) {
  const fields = mergeRemoteVault(baseUrl, remoteBlob.fields || {});
  const c = mergeRemoteCards(baseUrl, remoteBlob.cards || {}, remoteBlob.cardsMeta || {});
  const out = { ...remoteBlob, fields, cards: c.cards, cardsMeta: c.cardsMeta };
  // Headless Keeper pins (headless.js) live ONLY in the vault: the vault is the one place
  // the service can neither read nor rewrite, which is what makes a pin trustworthy.
  const pins = mergeHeadlessPins(remoteBlob.headless_keepers, headlessPins);
  if (Object.keys(pins).length) out.headless_keepers = pins;
  headlessPins = pins;
  pinsLoaded = true;
  return out;
}

// Sync the vault (fields + cards) with the service: pull the remote blob, merge it into
// the local caches (last-write-wins), and push the union back. The service only ever sees
// opaque ciphertext (see vault.js). Best-effort — quietly no-ops without an API key.
// Resolves to whether this pass synced. A call made while a sync is running does not
// start a second one: it marks a re-run and shares the running one. So a change made
// mid-sync (a new headless pin) is still pushed, and a caller that awaits gets a
// sync that started after its change.
let vaultSyncing = null;
let vaultResync = false;
function syncVaultNow() {
  if (vaultSyncing) { vaultResync = true; return vaultSyncing; }
  vaultSyncing = (async () => {
    let ok = false;
    do { vaultResync = false; ok = await syncVaultOnce(); } while (vaultResync);
    return ok;
  })().finally(() => { vaultSyncing = null; });
  return vaultSyncing;
}
async function syncVaultOnce() {
  let cfg;
  try { cfg = loadConfig(); } catch { return false; }
  const conn = apiConn(cfg);
  if (!conn.apiKey) return false;
  try {
    const r = await resolveVaultKey(conn);
    if (r.transient) return false;
    if (r.repair) {
      if (!vaultNeedsRepair) console.warn("[keeper] vault: this device needs to re-pair to get the vault password");
      vaultNeedsRepair = true;
      updateTray();
      return false;
    }
    vaultNeedsRepair = false;
    await syncVault(
      conn,
      r.key,
      (remoteBlob) => mergeVaultBlob(cfg.baseUrl, remoteBlob),
      { onVersion: (v) => { vaultLastVersion = v; } },
    );
    console.log("[keeper] vault synced");
    // Cards now live only in the synced vault — once it has them, remove any legacy
    // on-disk cards.json so nothing card-related persists locally.
    dropLegacyCardsFile(cfg.baseUrl);
    return true;
  } catch (e) {
    if (e instanceof VaultKeyMismatch) {
      if (!vaultNeedsRepair) console.warn("[keeper] vault:", e.message);
      vaultNeedsRepair = true;
      updateTray();
    } else {
      console.warn("[keeper] vault sync failed:", e.message);
    }
    return false;
  } finally {
    reportDeviceState(); // the sync just settled our vault state — publish it if it moved
  }
}

// ---------- Device identity + vault state ----------
// What this device is and which vault it holds (device.js). Sent in `hello` on connect
// and again as `device_state` whenever it changes, so the account can list its paired
// devices and spot one stuck on the legacy v1 key model. The report is cached because
// building it derives the key id (pbkdf2 for a user password — too slow to redo on every
// tray redraw); anything that changes the vault state refreshes it.
let vaultLastVersion = null; // last vault version this device synced to
let vaultLegacyKey = false;  // cached: this device holds a legacy aesgcm-sha256-v1 key
let cachedReport = null;     // { device, vault }
let lastSentReport = "";     // JSON of the report we last put on the wire

function deviceReport({ refresh = false } = {}) {
  if (refresh || !cachedReport) {
    try {
      cachedReport = buildDeviceReport(loadConfig().baseUrl, { needsRepair: vaultNeedsRepair, version: vaultLastVersion });
      vaultLegacyKey = !!cachedReport.vault.legacy;
    } catch (e) {
      console.warn("[keeper] device report failed:", e.message);
      cachedReport = cachedReport || { device: null, vault: null };
    }
  }
  return cachedReport;
}

// Rebuild the report and, if anything actually changed, push it to the service. Cheap to
// call from every path that touches vault state — an unchanged state sends nothing.
function reportDeviceState() {
  const report = deviceReport({ refresh: true });
  if (!report.device) return;
  const json = JSON.stringify(report);
  if (json === lastSentReport) return;
  lastSentReport = json;
  safeSend({ type: "device_state", ...report });
  updateTray(); // the legacy-key warning lives in the tray menu
}

// Unattended card fill: if every requested field is a card-* kind and a saved
// card can satisfy it, answer automatically (no prompt) from cards.json. History
// (proof screenshot + field metadata, never values) is still recorded. Returns
// true when handled; false falls through to the normal prompt.
function tryAutofillCard(req) {
  const fields = Array.isArray(req.fields) ? req.fields : [];
  if (!isCardOnlyRequest(fields)) return false;
  let store;
  try { store = loadCards(cardBaseUrl()); } catch { return false; }
  if (!autofillEnabled(store)) return false; // master kill switch
  // Silent fill only on a domain the user has approved for a card.
  const host = hostFromUrl(req.url);
  const card = findCardForDomain(store, host);
  if (!card) return false; // not approved for this site → fall through to the prompt
  const values = buildCardValues(fields, card);
  if (!values) return false; // card can't fully satisfy it — let the user fill
  sendAnswer({ type: "fill_response", request_id: req.request_id, values }, { expiresAt: req._expires_at, req });
  recordHistory(req, "autofilled");
  console.log("[keeper] card autofill (" + host + ") ->", fields.length, "field(s) for session", req.session_id || "?");
  return true;
}

// ---------- The main window (issue #28) ----------
// The Keeper is ONE window. Every surface that used to be a window of its own — History,
// Cards, Saved fields, Headless Keepers, Pair phone, Settings (with the vault password), the
// full-size screenshot — is a page or an in-app viewer inside it (ui/App.jsx). Main tells
// the renderer which page to show (app:navigate); the renderer tells main when the user
// moves (app:page). Closing the window hides it: the Keeper keeps running in the tray/menu
// bar, as it always has.
//
// The ONE exception (issue #34): a request waiting for the user — a fill request or a
// headless Keeper asking to be unlocked — is answered in the small approval window below,
// never here. A request never shows, raises or focuses this window.
const PAGES = new Set(["approvals", "history", "cards", "savedfields", "headless", "pair", "settings"]);
// A page may also be opened at a section: `page#section` (ui/lib/nav.js PAGE_SECTIONS). The
// Vault password page is Settings' vault-password section now (issue #36); its old key
// `vaultpw` is still accepted from any caller and lands there.
const PAGE_SECTIONS = new Set(["settings#vault-password"]);
const PAGE_ALIASES = new Map([["vaultpw", "settings#vault-password"]]);
// What `page` asks the window to show, as main keeps and sends it — or null for no page.
function pageTarget(page) {
  if (typeof page !== "string") return null;
  const target = PAGE_ALIASES.get(page) || page;
  return PAGES.has(target) || PAGE_SECTIONS.has(target) ? target : null;
}
// The app icon for the window/taskbar on Windows and Linux (macOS takes the bundle's).
const APP_ICON = path.join(__dirname, "assets", "icon.png");
let mainWin = null;
let mainLoaded = false;        // the current document finished loading (did-finish-load)
let mainPainted = false;       // ...and painted once (ready-to-show)
let showWhenPainted = false;   // the user asked for the window before it had painted
let currentPage = "approvals"; // what the window shows (kept across a renderer reload)
let maximizeOnShow = false;    // open maximized on the first present (restoreBounds; issue #31)

function windowStateFile() { return path.join(app.getPath("userData"), "window.json"); }
function saveWindowState(win) {
  try {
    if (!win || win.isDestroyed()) return;
    fs.writeFileSync(windowStateFile(), JSON.stringify(snapshotBounds(win.getNormalBounds(), win.isMaximized())));
  } catch { /* the next launch just opens at the default size */ }
}

function createMainWindow() {
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(windowStateFile(), "utf8")); } catch { /* first run */ }
  const bounds = restoreBounds(saved, screen.getAllDisplays());
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: MIN_BOUNDS.width,
    minHeight: MIN_BOUNDS.height,
    // Hidden until it has painted the page the user asked for (ready-to-show).
    show: false,
    title: "Remote Browser Keeper",
    icon: APP_ICON,
    autoHideMenuBar: true,
    backgroundColor: "#0f131a", // the ui-components ground, so a resize never flashes another colour
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,          // renderer runs sandboxed; only the preload bridge is exposed
      webviewTag: false,
      spellcheck: false,
    },
  });
  // Maximized (the default since issue #31) is applied when the window is first presented,
  // not here: Electron's maximize() also SHOWS a hidden window, which would put it on screen
  // before it painted and before a request it was built for is rendered (issue #3).
  maximizeOnShow = !!bounds.maximized;
  mainWin = win;
  mainLoaded = false;
  mainPainted = false;
  const wc = win.webContents;
  // The window only ever shows local content. Deny any attempt to navigate away or open a
  // new window (defense-in-depth on top of the renderer CSP), so no server/agent-supplied
  // string can turn into a navigation or popup.
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (e) => e.preventDefault());
  wc.on("will-redirect", (e) => e.preventDefault());
  wc.on("will-attach-webview", (e) => e.preventDefault());
  // Push the page the moment the document is loaded (the renderer also pulls it on mount
  // — app:state).
  wc.on("did-finish-load", () => {
    if (mainWin !== win) return;
    mainLoaded = true;
    try { wc.send("app:navigate", currentPage); } catch { /* pulled on mount anyway */ }
    pushAppStatus();
  });
  win.once("ready-to-show", () => {
    if (mainWin !== win) return;
    mainPainted = true;
    if (showWhenPainted) { showWhenPainted = false; presentWindow(win); }
  });
  // A dead renderer is thrown away; the next tray click builds a fresh window.
  wc.on("render-process-gone", () => { if (!win.isDestroyed()) win.destroy(); });
  let saveTimer = null;
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => saveWindowState(win), 500); };
  // maximize/unmaximize too, as Getway Chat does: the flag is what the next launch opens with
  // (issue #31), and a platform that maximizes without a resize event must not lose it.
  for (const ev of ["resize", "move", "maximize", "unmaximize"]) win.on(ev, saveSoon);
  // Closing hides. It never quits (Quit is in the tray), and it is not a way to lose the
  // window's state: the next open shows the same page.
  win.on("close", (e) => {
    clearTimeout(saveTimer);
    saveWindowState(win);
    if (app.isQuitting) return;
    e.preventDefault();
    hideMainWindow();
  });
  win.on("closed", () => {
    clearTimeout(saveTimer);
    if (mainWin !== win) return;
    mainWin = null;
    mainLoaded = false;
    mainPainted = false;
    showWhenPainted = false;
  });
  loadWindow(win, "app");
  return win;
}

function presentWindow(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (maximizeOnShow && win === mainWin) { maximizeOnShow = false; win.maximize(); }
  win.show();
  win.focus();
  // A normal app while its window is open: a dock icon (macOS) to switch back to it.
  if (app.dock) { try { void app.dock.show(); } catch { /* ignore */ } }
}

// The user asked for the window (tray, dock): show it as soon as it has painted. Only the
// user ever does — never a request (issue #34).
function revealMainWindow() {
  const win = mainWin || createMainWindow();
  if (mainPainted) presentWindow(win); else showWhenPainted = true;
}

function navigateTo(page) {
  const target = pageTarget(page);
  if (!target) return;
  currentPage = target;
  if (mainWin && mainLoaded) { try { mainWin.webContents.send("app:navigate", target); } catch { /* pulled on mount */ } }
}

// Tray → a page of the one window.
function openPage(page) {
  navigateTo(page);
  revealMainWindow();
}

// Closing the main window hides it. It holds no request (issue #34), so this answers
// nothing: a request on screen is in the approval window, and stays there.
function hideMainWindow() {
  const win = mainWin;
  if (!win || win.isDestroyed()) return;
  win.hide();
  if (app.dock) { try { app.dock.hide(); } catch { /* ignore */ } }
}

// ---------- The approval window (issue #34) ----------
// A request waiting for the user — the fill request at the head of the queue and any
// headless Keeper asking to be unlocked — is answered in a small window of its own, the
// way the prompt window was before issue #28: the whole main app in your face for a quick
// approve/deny was disruptive. It is the only surface a request can be answered from.
//
//   - It comes up by itself when a request arrives and is gone again once nothing waits.
//   - It never touches the main window: that one is not shown, raised or focused, whether
//     it is closed, minimized, behind other apps or full screen. On macOS the approval
//     window is a non-activating panel, so showing and focusing it does not activate the
//     app — which would bring the main window forward with it, or switch to its Space when
//     it is full screen — and it floats over full-screen apps (Electron's `type: "panel"`).
//   - One request on screen at a time, as main's queue hands them over; "N more waiting"
//     is said under it and the tray lists every one. An answer moves the same window on to
//     the next; nothing is dropped.
//   - Closing it declines the fill request on screen, as closing the old prompt window did
//     (the next one in the queue then comes up); a headless-Keeper request is not answered
//     by a close — it stays in the tray until approved, denied, resolved elsewhere or
//     expired.
//   - Its own document (approval.html) and its own preload: it can reach the request
//     channels and nothing else, and the main window can no longer reach them at all.
const APPROVAL_SIZE = { width: 520, height: 680, minWidth: 380, minHeight: 320 };
let approvalWin = null;
let approvalLoaded = false;        // its document finished loading (did-finish-load)
let approvalPainted = false;       // ...and painted once (ready-to-show)
let showApprovalWhenPainted = false;

function createApprovalWindow() {
  const win = new BrowserWindow({
    width: APPROVAL_SIZE.width,
    height: APPROVAL_SIZE.height,
    minWidth: APPROVAL_SIZE.minWidth,
    minHeight: APPROVAL_SIZE.minHeight,
    // Hidden until it has something on screen: the fill request it was built for
    // (keeper:prompt-rendered, issue #3) or, for an unlock request, its first paint.
    show: false,
    // macOS: a non-activating panel — see the section comment. Elsewhere focusing one
    // window does not bring the app's other windows with it.
    ...(process.platform === "darwin" ? { type: "panel" } : {}),
    alwaysOnTop: true,
    skipTaskbar: true,    // a prompt, not a second app window (the tray lists what waits)
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    title: "Approve — Remote Browser Keeper",
    icon: APP_ICON,
    autoHideMenuBar: true,
    backgroundColor: "#0f131a", // the ui-components ground, as the main window
    webPreferences: {
      preload: path.join(__dirname, "approval-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
    },
  });
  approvalWin = win;
  approvalLoaded = false;
  approvalPainted = false;
  const wc = win.webContents;
  // Local content only, as the main window: no navigation, no popups, no webviews.
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (e) => e.preventDefault());
  wc.on("will-redirect", (e) => e.preventDefault());
  wc.on("will-attach-webview", (e) => e.preventDefault());
  // Push the open request the moment the document is loaded (the renderer also pulls it on
  // mount — keeper:pending-request, unlock:get). Not "ready-to-show": that fires on first
  // paint, so a window that loads but never paints would get the request never at all.
  wc.on("did-finish-load", () => {
    if (approvalWin !== win) return;
    approvalLoaded = true;
    pushAppStatus();
    if (promptState) {
      promptState.loaded = true;
      try { wc.send("keeper:request", promptState.payload); } catch { /* fail-prompt below */ }
    }
    if (unlocksToShow()) { try { wc.send("unlock:changed"); } catch { /* pulled on mount */ } }
  });
  win.once("ready-to-show", () => {
    if (approvalWin !== win) return;
    approvalPainted = true;
    if (showApprovalWhenPainted) { showApprovalWhenPainted = false; presentApproval(); }
  });
  // Every way the renderer can fail to come up, named — so the cause is in the log
  // instead of being guessed at from a blank window, and an open request is reported as
  // a broken approval UI rather than left waiting for an answer that cannot be given.
  wc.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame && promptState) failPrompt(promptState.requestId, `renderer load failed (${code} ${desc}) ${url}`);
  });
  wc.on("preload-error", (_e, preloadPath, err) => {
    if (promptState) failPrompt(promptState.requestId, `preload threw (${preloadPath}): ${(err && err.message) || err}`);
  });
  let goneReason = null;
  wc.on("render-process-gone", (_e, details) => {
    // A dead renderer cannot be answered from. Throw the window away (its "closed" below
    // reports an open request); the next request builds a fresh one.
    goneReason = `renderer process gone (${(details && details.reason) || "?"})`;
    if (!win.isDestroyed()) win.destroy();
  });
  // ✕ closes it for real — it is rebuilt for the next request.
  win.on("closed", () => {
    if (approvalWin !== win) return;
    approvalWin = null;
    approvalLoaded = false;
    approvalPainted = false;
    showApprovalWhenPainted = false;
    if (!promptState) return;
    // The window went away under an open request. On screen (or quitting), that is the
    // old "prompt window closed" — a decline. Never on screen, it is a broken approval UI.
    if (promptState.rendered || app.isQuitting) declineCurrentPrompt();
    else failPrompt(promptState.requestId, goneReason || "the window closed before the request was on screen");
  });
  loadWindow(win, "approval");
  return win;
}

// Put the approval window in front of everything, with the keyboard — over other apps and
// over full-screen ones, as the prompt window was. The main window is left exactly where
// it is (and, being a different window, is never what this shows or focuses).
function presentApproval() {
  const win = approvalWin;
  if (!win || win.isDestroyed()) return;
  try { win.setAlwaysOnTop(true, "screen-saver"); } catch { /* ignore */ }
  win.show();
  win.focus();
}

// Show the approval window for what is waiting, as soon as it can be shown: a fill request
// only once it is painted (it appears by itself then — issue #3), an unlock request once
// the document has painted.
function revealApproval() {
  if (!promptState && !unlocksToShow()) return;
  if (!approvalWin) createApprovalWindow();
  // Never force a not-yet-painted fill request on screen — that is the blank window again
  // — unless an unlock request already gives the window something to show.
  if (promptState && !promptState.rendered && !unlocksToShow()) return;
  if (approvalPainted) presentApproval(); else showApprovalWhenPainted = true;
}

// Nothing is waiting for the user any more: the approval window has done its job.
function settleApproval() {
  if (promptState || queue.length || unlocksToShow()) return;
  const win = approvalWin;
  if (win && !win.isDestroyed()) win.destroy(); // "closed" finds no request — nothing is answered
}

function sendToApproval(channel, arg) {
  if (approvalWin && approvalLoaded && !approvalWin.isDestroyed()) {
    try { approvalWin.webContents.send(channel, arg); } catch { /* the renderer also pulls */ }
  }
}

// What the sidebar footer, the Approvals badge and the in-app warnings show — the same
// facts the tray menu carries, so the window never disagrees with the menu bar.
function appStatus() {
  let host = "";
  try { host = serviceHost(); } catch { /* no config */ }
  return {
    connected,
    host,
    waiting: queue.length,
    unlocks: pendingUnlocks.size,
    unlockDowngrades: [...downgradedUnlocks.values()].map((d) => d.name),
    outbox: outbox.size(),
    promptFailure: lastPromptFailure ? { reason: lastPromptFailure.reason, at: lastPromptFailure.at } : null,
    undelivered: lastUndelivered ? { why: lastUndelivered.why, at: lastUndelivered.at } : null,
    vaultNeedsRepair: !!vaultNeedsRepair,
    vaultLegacyKey: !!vaultLegacyKey,
    version: app.getVersion(),
  };
}
// Both windows: the approval window says how many more requests wait (issue #34).
function pushAppStatus() {
  const status = appStatus();
  if (mainWin && mainLoaded && !mainWin.isDestroyed()) {
    try { mainWin.webContents.send("app:status", status); } catch { /* next update */ }
  }
  sendToApproval("app:status", status);
}

ipcMain.handle("app:state", (e) => {
  if (!fromWindow(e, "app:state", mainWin, approvalWin)) return null;
  return { page: currentPage, status: appStatus() };
});
// The user moved to another page in the sidebar. Remembered so a reload lands on it.
ipcMain.on("app:page", (e, page) => {
  if (!fromWindow(e, "app:page", mainWin)) return;
  const target = pageTarget(page);
  if (!target) return;
  currentPage = target;
});
// The Approvals page's "Show" — bring the approval window back up for what is waiting
// (after the user closed it on an unlock request, or it got lost behind something).
ipcMain.on("app:show-approval", (e) => {
  if (!fromWindow(e, "app:show-approval", mainWin)) return;
  revealApproval();
});
// The in-app warnings ("approval UI failed", "an answer never arrived") are dismissed
// from the window as well as from the tray.
ipcMain.on("app:dismiss", (e, what) => {
  if (!fromWindow(e, "app:dismiss", mainWin)) return;
  if (what === "promptFailure") lastPromptFailure = null;
  else if (what === "undelivered") lastUndelivered = null;
  else if (what === "unlockDowngrades") dismissDowngrades();
  else return;
  updateTray();
});

// ---------- Fill requests on screen ----------
// The approval window is the ONLY surface a fill request can be answered from, so its
// render is supervised (issue #3: the window opened but painted nothing, and the request
// could never be approved). Three rules, unchanged by the moves to one window (#28) and
// back to an approval window of its own (#34):
//   1. a window that a request brings up stays hidden until the renderer confirms the
//      request is on screen, so an empty frame is never shown;
//   2. the payload is BOTH pushed (keeper:request) and pulled (keeper:pending-request),
//      so no single missed event can leave the renderer with nothing to draw;
//   3. if the request is not on screen within PROMPT_RENDER_TIMEOUT_MS, that is a named,
//      visible failure and the requester is told the UI failed — never silence.
const PROMPT_RENDER_TIMEOUT_MS = Number(process.env.KEEPER_RENDER_TIMEOUT_MS) || 15000;
let promptState = null;        // { requestId, payload, loaded, rendered, timer, expired } — the request on screen
let lastPromptFailure = null;  // { requestId, reason, at } — shown in the tray until dismissed

function showNextPrompt() {
  updateTray(); // every caller has just changed the queue — keep its pending list truthful
  if (promptState || app.isQuitting) return;
  if (queue.length === 0) { settleApproval(); return; }
  const requestId = queue[0];
  const req = pending.get(requestId);
  if (!req) { queue.shift(); return showNextPrompt(); }

  const fields = Array.isArray(req.fields) ? req.fields : [];
  // Offer a "use a saved card" picker when the request has any card field and
  // cards exist (e.g. auto-fill is off, or a mixed request).
  const hasCardField = fields.some((f) => String((f && f.field) || "").toLowerCase().startsWith("card-"));
  let cardOpts = [];
  if (hasCardField) { try { cardOpts = cardOptions(loadCards(cardBaseUrl())); } catch {} }
  const payload = {
    request_id: req.request_id,
    session_id: req.session_id,
    url: req.url || null,           // page URL being filled
    message: req.message || null,   // LLM's explanation of why
    screenshot: req.screenshot || null, // single proof image for the request
    // Absolute deadline (epoch ms) or null when the frame carried none — the renderer
    // counts down to this moment, and shows no countdown at all when it is null.
    expires_at: req._expires_at ?? null,
    fields,                         // [{selector,label,field,length,format}]
    cards: cardOpts,                // [{id,isDefault}] for the saved-card picker
    host: hostFromUrl(req.url || ""), // normalized site for the "remember" option
  };
  promptState = { requestId, payload, loaded: false, rendered: false, timer: null };
  const win = approvalWin || createApprovalWindow();
  if (approvalLoaded) {
    promptState.loaded = true;
    try { win.webContents.send("keeper:request", payload); } catch { /* fail-prompt below */ }
  }
  // Nothing on screen within the deadline => the approval UI is broken, not the user
  // being slow (a window the request brought up is still hidden at this point).
  promptState.timer = setTimeout(() => {
    failPrompt(requestId, promptState && promptState.loaded
      ? "content loaded but never painted"
      : "content never finished loading");
  }, PROMPT_RENDER_TIMEOUT_MS);
}

// The request at the head of the queue is no longer on screen (answered, dismissed,
// expired, failed). Tells the renderer to drop it, unless it already did so itself.
function endPrompt(requestId, { tellRenderer = true } = {}) {
  if (!promptState || promptState.requestId !== requestId) return false;
  clearTimeout(promptState.timer);
  promptState = null;
  if (tellRenderer) sendToApproval("keeper:request-gone", { request_id: requestId });
  return true;
}

// The request on screen is declined without a reason: the approval window was closed under it.
function declineCurrentPrompt() {
  if (!promptState) return;
  const requestId = promptState.requestId;
  clearExpiry(requestId);
  if (pending.has(requestId)) {
    const closed = pending.get(requestId);
    recordHistory(closed, "cancelled");
    sendAnswer({ type: "fill_response", request_id: requestId, cancelled: true },
      { expiresAt: closed._expires_at, req: closed });
    pending.delete(requestId);
  }
  if (queue[0] === requestId) queue.shift();
  endPrompt(requestId);
  showNextPrompt();
}

// The renderer confirms (after an actual paint) that the request is on screen. Only then
// is a hidden window shown, so the user never sees an empty approval page, and the render
// watchdog stands down.
ipcMain.on("keeper:prompt-rendered", (e, { request_id } = {}) => {
  if (!fromWindow(e, "keeper:prompt-rendered", approvalWin)) return;
  if (!promptState || promptState.requestId !== request_id) return;
  if (promptState.rendered) return;
  promptState.rendered = true;
  clearTimeout(promptState.timer);
  promptState.timer = null;
  showApprovalWhenPainted = false; // it is painted: show it now
  presentApproval();
  try { shell.beep(); } catch { /* play the OS alert sound to announce the prompt */ }
});
// Pull side of the delivery: the renderer asks for the request it must draw, so it does
// not depend on having been listening when main pushed it.
ipcMain.handle("keeper:pending-request", (e) => {
  if (!fromWindow(e, "keeper:pending-request", approvalWin)) return null;
  if (!promptState) return null;
  return promptState.payload;
});

// A request that never made it onto the screen. Name the cause, make it visible (log +
// tray + History), and tell the service the APPROVAL UI failed — a distinct outcome from
// "the user did not answer", so an automation can stop instead of retrying a login into
// an account lockout.
function failPrompt(requestId, reason) {
  // `expired` is not a render failure: the request ran out of time while the page was
  // still coming up, and expireRequest has already dealt with it (issue #12).
  if (!promptState || promptState.requestId !== requestId || promptState.rendered || promptState.expired) return;
  clearExpiry(requestId);
  console.error("[keeper] approval window failed to render:", reason, "— request", requestId);
  if (CONTENT_PROTECTION) {
    console.error("[keeper] screen-capture protection is ON for this window;"
      + " re-run with KEEPER_NO_CONTENT_PROTECTION=1 to rule it in or out as the cause");
  }
  lastPromptFailure = { requestId, reason, at: new Date().toISOString() };
  const req = pending.get(requestId);
  if (req) {
    recordHistory(req, "ui_failed");
    sendAnswer({ type: "fill_response", request_id: requestId, cancelled: true, error: "keeper_ui_failed", reason },
      { expiresAt: req._expires_at, req });
    pending.delete(requestId);
  }
  if (queue[0] === requestId) queue.shift();
  const loaded = promptState.loaded;
  endPrompt(requestId);
  // A hidden window whose document never came up is thrown away, so the next request
  // starts on a fresh one instead of inheriting whatever broke this one. A window the
  // user can see keeps its page (the failure is named in the tray and on the main
  // window's Approvals page).
  const w = approvalWin;
  if (w && !w.isDestroyed() && !w.isVisible() && !(loaded && approvalPainted)) w.destroy();
  updateTray();
  showNextPrompt();
  // An unlock request that was waiting on the window just thrown away gets a fresh one.
  if (!approvalWin && unlocksToShow()) showUnlock();
}

// Bring a queued request to the front: the tray lists everything awaiting approval, so a
// page that failed (or a window lost behind something) never means restarting the app.
function focusRequest(requestId) {
  if (!pending.has(requestId)) return;
  if (promptState) {
    // One request on screen at a time: surface it, and make this request the next in line.
    if (queue[0] !== requestId) {
      const i = queue.indexOf(requestId);
      if (i > 0) { queue.splice(i, 1); queue.splice(1, 0, requestId); }
    }
    // Never force a not-yet-painted request on screen — that is the blank window again.
    // It appears by itself the moment it renders, or fails loudly (failPrompt).
    if (promptState.rendered) revealApproval();
    updateTray();
    return;
  }
  const i = queue.indexOf(requestId);
  if (i > 0) { queue.splice(i, 1); queue.unshift(requestId); }
  showNextPrompt();
}

function resolveRequest(requestId, payload) {
  if (!pending.has(requestId)) return;
  clearExpiry(requestId);
  const req = pending.get(requestId);
  recordHistory(req, payload.cancelled ? "cancelled" : "submitted", payload.reason);
  sendAnswer({ type: "fill_response", request_id: requestId, ...payload }, { expiresAt: req._expires_at, req });
  pending.delete(requestId);
  if (queue[0] === requestId) queue.shift();
  // The renderer cleared the request itself when the user answered it.
  endPrompt(requestId, { tellRenderer: false });
  showNextPrompt();
}

// Drop a request that was resolved elsewhere (another keeper answered it, or it timed
// out). Unlike resolveRequest, we do NOT send a fill_response — the server is no longer
// waiting on us. Removing it from `pending` first stops a window close from firing a
// spurious cancel.
function dismissRequest(requestId) {
  if (!pending.has(requestId) && queue.indexOf(requestId) === -1) return; // not ours / already gone
  clearExpiry(requestId);
  pending.delete(requestId);
  const i = queue.indexOf(requestId);
  if (i !== -1) queue.splice(i, 1);
  endPrompt(requestId);
  showNextPrompt();
}

// ---------- Request deadline (issue #12) ----------
// The service stops waiting DEFAULT_FILL_TIMEOUT_S after it created the request and marks
// it `timeout`. The Keeper follows the SAME absolute moment (deadline.js reads it off the
// frame; there is no countdown when the frame doesn't carry one), so a prompt cannot
// outlive the request it belongs to and sit there looking answerable.
const EXPIRED_LINGER_MS = 6000; // an expired prompt says why, then goes away by itself
const expiryTimers = new Map(); // request_id -> timeout

function armExpiry(req) {
  if (!req || req._expires_at == null) return; // no deadline on the wire → nothing to arm
  clearExpiry(req.request_id);
  expiryTimers.set(req.request_id, setTimeout(
    () => expireRequest(req.request_id),
    Math.max(0, req._expires_at - Date.now()),
  ));
}

function clearExpiry(requestId) {
  const t = expiryTimers.get(requestId);
  if (t) { clearTimeout(t); expiryTimers.delete(requestId); }
}

// The deadline passed. Like dismissRequest we send NO fill_response — the service already
// resolved this request as `timeout` and is not listening. What is different is that the
// user may be looking at it: the page is told it expired (the renderer's countdown hits
// zero at the same moment) and drops it a few seconds later, rather than keeping up a
// prompt that silently does nothing when used.
function expireRequest(requestId) {
  clearExpiry(requestId);
  const req = pending.get(requestId);
  if (!req) return; // already answered, dismissed, or never ours
  console.log("[keeper] request expired (deadline passed) —", requestId);
  recordHistory(req, "expired");
  pending.delete(requestId);
  const i = queue.indexOf(requestId);
  if (i !== -1) queue.splice(i, 1);
  const current = promptState && promptState.requestId === requestId;
  if (!current) { showNextPrompt(); return; } // showNextPrompt refreshes the tray
  // Stand the render watchdog down: a request that expired before it painted did not
  // fail to render, and must not be reported as a broken approval UI.
  promptState.expired = true;
  if (promptState.timer) { clearTimeout(promptState.timer); promptState.timer = null; }
  sendToApproval("keeper:expired", { request_id: requestId });
  setTimeout(() => { if (endPrompt(requestId)) showNextPrompt(); }, EXPIRED_LINGER_MS);
  updateTray(); // it is out of the queue already; the page is only saying goodbye
}

// The renderer's countdown reached zero. It reads the wall clock, so it notices a deadline
// that passed while the machine was asleep before our own timer does (a monotonic timer
// does not tick through suspend). Verified against main's own copy of the deadline, so the
// renderer can never retire a request early.
ipcMain.on("keeper:prompt-expired", (e, { request_id } = {}) => {
  if (!fromWindow(e, "keeper:prompt-expired", approvalWin)) return;
  if (!promptState || promptState.requestId !== request_id) return;
  const req = pending.get(request_id);
  if (!req || req._expires_at == null || Date.now() < req._expires_at) return;
  expireRequest(request_id);
});

ipcMain.on("keeper:submit", (e, { request_id, values } = {}) => {
  if (!fromWindow(e, "keeper:submit", approvalWin)) return;
  resolveRequest(request_id, { values: Array.isArray(values) ? values : [] });
});
// Decline. The optional `reason` is the user's short note about WHY (issue #11): it rides
// back beside `cancelled: true` so the agent can tell "wrong account" from "not now" from
// "I did it myself" instead of guessing. Normalized here as well as in the renderer — main
// is the authority on what goes on the wire — and omitted entirely when there is none, so
// a plain one-tap Cancel sends byte-for-byte what it always did.
ipcMain.on("keeper:cancel", (e, { request_id, reason } = {}) => {
  if (!fromWindow(e, "keeper:cancel", approvalWin)) return;
  // An expired request is already out of `pending`: there is nothing left to answer, but
  // the page must still let go of it when the user dismisses it — resolveRequest would
  // no-op and leave the queue stuck behind a prompt nobody can get rid of. This does NOT
  // swallow a decline reason: the guard only fires when the request is already gone
  // (expired / answered / dismissed elsewhere), and resolveRequest's own `pending` check
  // would have dropped it anyway. A live request still falls through to the full reason
  // path below.
  if (!pending.has(request_id)) {
    if (endPrompt(request_id, { tellRenderer: false })) showNextPrompt();
    return;
  }
  const note = normalizeDeclineReason(reason);
  resolveRequest(request_id, note ? { cancelled: true, reason: note } : { cancelled: true });
});
// Prompt asks for a saved card's values mapped onto the pending request's fields
// (when the user picks a card to pre-fill). Values stay local; the user reviews
// and sends. Returns [{selector,value}].
ipcMain.handle("keeper:card-values", (e, { request_id, card_id } = {}) => {
  if (!fromWindow(e, "keeper:card-values", approvalWin)) return [];
  try {
    const req = pending.get(request_id);
    if (!req) return [];
    const card = (loadCards(cardBaseUrl()).cards || {})[card_id];
    if (!card) return [];
    return mapCardToFields(card, Array.isArray(req.fields) ? req.fields : []);
  } catch {
    return [];
  }
});
// "Auto-fill on this site next time": approve the request's domain for the chosen
// card and persist it. Future requests from that domain fill silently.
ipcMain.handle("keeper:remember-card-domain", (e, { request_id, card_id } = {}) => {
  if (!fromWindow(e, "keeper:remember-card-domain", approvalWin)) return { ok: false };
  try {
    const req = pending.get(request_id);
    if (!req) return { ok: false };
    const host = hostFromUrl(req.url);
    if (!host) return { ok: false };
    const base = cardBaseUrl();
    const store = loadCards(base);
    if (approveDomain(store, card_id, host)) { saveCards(base, store); void syncVaultNow(); }
    return { ok: true, host };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// "Allow for all sites": approve the chosen card for every site (wildcard).
ipcMain.handle("keeper:remember-card-all-sites", (e, { card_id } = {}) => {
  if (!fromWindow(e, "keeper:remember-card-all-sites", approvalWin)) return { ok: false };
  try {
    const base = cardBaseUrl();
    const store = loadCards(base);
    if (approveAllSites(store, card_id)) { saveCards(base, store); void syncVaultNow(); }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------- History page ----------
function pushHistory(payload) {
  if (mainWin && mainLoaded && !mainWin.isDestroyed()) mainWin.webContents.send("history:data", payload);
}

// Paint the local log at once, then repaint with the union as soon as the service's
// list lands (or fails). The page therefore never waits on the network: offline it
// just stays local-only, with the reason shown. A newer refresh cancels an older one's
// second paint so a slow response can't overwrite a fresher list.
let historySeq = 0;
async function sendHistory() {
  const seq = ++historySeq;
  pushHistory({ items: mergeHistory(readHistory(), []), server: { state: "loading" } });
  let r;
  try { r = await fetchServerHistory(apiConn(loadConfig())); }
  catch (e) { r = { ok: false, requests: [], error: e.message }; } // loadConfig threw
  if (seq !== historySeq || !mainWin) return;
  pushHistory({
    items: mergeHistory(readHistory(), r.requests),
    server: r.ok ? { state: "ok", count: r.requests.length } : { state: "error", error: r.error },
  });
}

ipcMain.on("history:refresh", (e) => {
  if (!fromWindow(e, "history:refresh", mainWin)) return;
  void sendHistory();
});
// The proof image, from wherever it survives: this device's JPEG first (no network),
// else the service's copy — a request answered on another device, or one whose local
// file was evicted, still shows its screenshot. null = neither side has it.
ipcMain.handle("history:screenshot", async (e, id) => {
  if (!fromWindow(e, "history:screenshot", mainWin)) return null;
  const sid = safeId(id);
  if (!sid) return null;
  try {
    return "data:image/jpeg;base64," + fs.readFileSync(screenshotFile(sid)).toString("base64");
  } catch { /* not on this device — the service may still hold the proof */ }
  try { return await fetchServerScreenshot(apiConn(loadConfig()), sid); } catch { return null; }
});

// ---------- Saved fields page ----------
ipcMain.handle("fields:list", (e) => {
  if (!fromWindow(e, "fields:list", mainWin)) return [];
  try { return listSaved(loadConfig().baseUrl); } catch { return []; }
});
// Reveal a single saved value on demand (e.g. to read a generated password you never
// saw). The value stays local — returned only to this window's renderer, never the AI.
ipcMain.handle("fields:reveal", (e, { session, host, selector } = {}) => {
  if (!fromWindow(e, "fields:reveal", mainWin)) return { ok: false, value: null };
  try {
    const s = getSaved(loadConfig().baseUrl, session, host, selector);
    return { ok: true, value: s ? s.value : null };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle("fields:forget", (e, { session, host, selector } = {}) => {
  if (!fromWindow(e, "fields:forget", mainWin)) return { ok: false };
  try {
    const { baseUrl } = loadConfig();
    const wasVault = getSaved(baseUrl, session, host, selector)?.scope === "vault";
    forgetField(baseUrl, session, host, selector);
    if (wasVault) void syncVaultNow(); // propagate the tombstone to other devices
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle("fields:forget-all", (e) => {
  if (!fromWindow(e, "fields:forget-all", mainWin)) return { ok: false };
  try { forgetAllFields(loadConfig().baseUrl); void syncVaultNow(); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
});

// ---------- Headless Keepers (headless.js, docs/rbkeeper-unlock-v1.md and -v2.md) ----------
// A headless Keeper (a daemon on a server) holds no vault key at rest. On every boot it
// asks this Keeper for one; the user approves it here, and the key travels sealed to that
// boot's ephemeral key, so the service relaying it can't read it. Which daemons may ask
// at all is decided by the pins in the vault, never by the service.

// Requests verified and waiting for the user: request_id -> verified request + timer.
const pendingUnlocks = new Map();
const unlockReplay = createReplayGuard();
// Daemons whose request was refused because it arrived without the encryption they support
// (v2 spec §5): headless_id -> what the owner is told, until they dismiss it or the daemon's
// v2 request arrives. One per daemon, so a repeated request cannot pile them up.
const downgradedUnlocks = new Map();
const downgradesTold = createReplayGuard(); // the service replays a request on every reconnect
const unlocksToShow = () => pendingUnlocks.size + downgradedUnlocks.size;

async function handleUnlockRequest(msg) {
  const requestId = String(msg.request_id).slice(0, 128);
  if (pendingUnlocks.has(requestId)) return; // the service replays a pending request on reconnect
  // Pins arrive with the first vault sync. Never judge a request against an empty set
  // that only means "not synced yet".
  if (!pinsLoaded) await syncVaultNow();
  if (!pinsLoaded) {
    console.warn(unlockLogLine("refused", { request_id: requestId, reason: "pins-unavailable" }));
    return;
  }
  const v = verifyUnlockRequest(msg, headlessPins);
  if (v.reason === "downgrade") {
    // The v1 offer that follows a v2 request is for older Keepers, not for this one. A marked
    // nonce is only ever accepted with v2, so having accepted it means the v2 request came.
    if (unlockReplay.has("n:" + v.nonce, "r:" + v.requestId)) return;
    if (!downgradesTold.first("n:" + v.nonce)) return;
    console.warn(unlockLogLine("refused", { request_id: v.requestId, headless_id: v.headlessId, name: v.name, reason: v.reason }));
    downgradedUnlocks.set(v.headlessId, v);
    updateTray();
    showUnlock();
    return;
  }
  if (!v.ok) {
    console.warn(unlockLogLine("refused", { request_id: requestId, headless_id: msg.headless_id, reason: v.reason }));
    return;
  }
  if (pendingUnlocks.has(v.requestId)) return;
  if (!unlockReplay.first("n:" + v.nonce, "r:" + v.requestId)) {
    console.warn(unlockLogLine("refused", { request_id: v.requestId, headless_id: v.headlessId, reason: "replay" }));
    return;
  }
  if (v.v === 2) downgradedUnlocks.delete(v.headlessId);
  const now = Date.now();
  const timer = setTimeout(() => {
    console.log(unlockLogLine("expired", { request_id: v.requestId, name: v.name }));
    finishUnlock(v.requestId);
  }, UNLOCK_TIMEOUT_MS);
  pendingUnlocks.set(v.requestId, { ...v, receivedAt: now, expiresAt: now + UNLOCK_TIMEOUT_MS, timer, busy: false });
  console.log(unlockLogLine("received", { request_id: v.requestId, headless_id: v.headlessId, boot_id: v.bootId, name: v.name, v: v.v }));
  updateTray();
  showUnlock();
}

// Drop a request (answered, resolved elsewhere, or expired) and move the page on.
function finishUnlock(requestId) {
  const u = pendingUnlocks.get(requestId);
  if (!u) return;
  clearTimeout(u.timer);
  pendingUnlocks.delete(requestId);
  updateTray();
  sendToApproval("unlock:changed");
  settleApproval();
}

// The owner has read that requests were refused as downgrades. Nothing goes to the service:
// the request was never this Keeper's to answer.
function dismissDowngrades() {
  downgradedUnlocks.clear();
  updateTray();
  sendToApproval("unlock:changed");
  settleApproval();
}

// What the approval window shows: the oldest pending request, else a refused downgrade.
// Identifiers, the pin's name and the comparison code only — nothing secret is in a request.
function currentUnlock() {
  const u = pendingUnlocks.values().next().value;
  if (!u) {
    const names = [...downgradedUnlocks.values()].map((d) => d.name);
    return names.length ? { downgraded: names } : null;
  }
  return {
    request_id: u.requestId, name: u.name, headless_id: u.headlessId, boot_id: u.bootId,
    restarted_at: u.ts * 1000, expires_at: u.expiresAt, code: u.code, waiting: pendingUnlocks.size,
  };
}

// Approve (spec §5): revoke the daemon's earlier tokens, mint this boot's secret-less
// device token, seal { vault key, token } to the boot's ephemeral key, and send only the
// sealed box. Revoking FIRST matters: the service keeps at most 8 device records and
// evicts the oldest, so enrolling first could push out the owner's phone (spec §7).
async function approveUnlock(requestId) {
  const u = pendingUnlocks.get(requestId);
  if (!u) return { ok: false, error: "This request is no longer pending." };
  if (u.busy) return { ok: false, error: "Already working on it." };
  u.busy = true;
  let cfg = null;
  let minted = null;
  try {
    cfg = loadConfig();
    if (!cfg.apiKey) throw new Error("No API key configured.");
    const vaultKey = loadVaultKey(cfg.baseUrl);
    if (!vaultKey) throw new Error("This Keeper holds no vault key yet — sync or pair it first.");
    if (!connected) throw new Error("Not connected to the service — try again once connected.");
    const revoked = await revokeOlderHeadless(cfg, u.name);
    minted = await enrollHeadlessDevice(cfg, { name: u.name, bootId: u.bootId, appVersion: app.getVersion() });
    const payload = buildUnlockPayload({ vaultKey, deviceToken: minted.token });
    const sealed = await sealUnlock({ v: u.v, ephPub: u.ephPub, headlessId: u.headlessId, bootId: u.bootId, requestId, payload });
    if (!pendingUnlocks.has(requestId)) throw new Error("The request was resolved elsewhere meanwhile.");
    if (!safeSend({ type: "unlock_response", ...(u.v === 2 ? { v: 2 } : {}), request_id: requestId, enc: sealed.enc, ciphertext: sealed.ciphertext })) {
      throw new Error("The connection dropped — nothing was sent. Try again.");
    }
    console.log(unlockLogLine("approved", { request_id: requestId, headless_id: u.headlessId, boot_id: u.bootId, name: u.name, v: u.v, revoked }));
    finishUnlock(requestId);
    return { ok: true };
  } catch (e) {
    // A token nobody received must not stay live.
    if (minted) {
      try { await revokeDevice(cfg, minted.deviceId); }
      catch { console.warn(unlockLogLine("revoke-failed", { request_id: requestId, name: u.name })); }
    }
    u.busy = false;
    const secretBound = e instanceof SecretBoundToken;
    console.warn(unlockLogLine("approve-failed", { request_id: requestId, name: u.name, reason: secretBound ? "secret-bound-token" : "error" }));
    return {
      ok: false,
      error: secretBound
        ? "The service can't issue a secret-less device token yet, so nothing was sent."
        : (e && e.message) || "Approve failed.",
    };
  }
}

function denyUnlock(requestId) {
  const u = pendingUnlocks.get(requestId);
  if (!u) return { ok: false, error: "This request is no longer pending." };
  if (u.busy) return { ok: false, error: "Already approving it." };
  // Unsent, the service times the request out the same way, so drop it either way.
  const sent = safeSend({ type: "unlock_response", request_id: requestId, denied: true });
  console.log(unlockLogLine("denied", { request_id: requestId, name: u.name, status: sent ? "sent" : "unsent" }));
  finishUnlock(requestId);
  return { ok: true };
}

// Show the request in the approval window, over everything — never in the main window
// (issue #34). Not render-supervised like a fill request: the unlock request is pulled
// (unlock:get) and an unanswered one simply expires.
function showUnlock() {
  if (!unlocksToShow()) return;
  if (!approvalWin) createApprovalWindow();
  sendToApproval("unlock:changed");
  if (approvalPainted) presentApproval(); else showApprovalWhenPainted = true;
}

ipcMain.handle("unlock:get", (e) => {
  if (!fromWindow(e, "unlock:get", approvalWin)) return null;
  return currentUnlock();
});
// Both answers name the request the user was looking at, so a request that arrived
// meanwhile can't be approved in its place.
ipcMain.handle("unlock:approve", async (e, { requestId } = {}) => {
  if (!fromWindow(e, "unlock:approve", approvalWin)) return { ok: false };
  return approveUnlock(String(requestId || ""));
});
ipcMain.handle("unlock:deny", (e, { requestId } = {}) => {
  if (!fromWindow(e, "unlock:deny", approvalWin)) return { ok: false };
  return denyUnlock(String(requestId || ""));
});
ipcMain.handle("unlock:dismiss-downgrades", (e) => {
  if (!fromWindow(e, "unlock:dismiss-downgrades", approvalWin)) return { ok: false };
  dismissDowngrades();
  return { ok: true };
});

// Pinning (the Headless Keepers page): the owner pastes the public key the daemon printed
// and names it. The pin goes into the vault (synced to every paired device), then the
// daemon is registered with the service so its connection is accepted.
// The pins are only known after a vault sync; changing them before would be blind.
async function ensurePinsLoaded() {
  if (!pinsLoaded) await syncVaultNow();
  return pinsLoaded;
}

ipcMain.handle("headless:list", async (e) => {
  if (!fromWindow(e, "headless:list", mainWin)) return { ok: false };
  if (!(await ensurePinsLoaded())) return { ok: false, error: "The vault hasn't synced yet — check the connection and vault password." };
  const keepers = Object.entries(activePins(headlessPins))
    .map(([id, p]) => {
      const key = parsePublicKey(p.ed25519_pub);
      return { id, name: p.name, fingerprint: key ? key.fingerprint : null, added_at: p.added_at || null };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, keepers };
});

// The fingerprint of a pasted key, for the owner to compare with `rb-keeperd enroll`
// before adding it (spec §3 step 2). Public data only.
ipcMain.handle("headless:preview", async (e, { publicKey } = {}) => {
  if (!fromWindow(e, "headless:preview", mainWin)) return { ok: false };
  const key = parsePublicKey(publicKey);
  if (!key) return { ok: false, error: "That isn't a headless Keeper public key (base64 of 32 bytes)." };
  return { ok: true, id: key.id, fingerprint: key.fingerprint };
});

// Spec §3 steps 3–4: register with the service (which computes the id itself; it must
// match ours), then pin the key in the vault and sync. The renderer only calls this after
// the owner confirmed the fingerprint.
ipcMain.handle("headless:add", async (e, { name, publicKey } = {}) => {
  if (!fromWindow(e, "headless:add", mainWin)) return { ok: false };
  const nm = String(name || "").trim();
  if (!isValidName(nm)) return { ok: false, error: "Name: 1–32 letters, digits, '.', '_' or '-'." };
  const key = parsePublicKey(publicKey);
  if (!key) return { ok: false, error: "That isn't a headless Keeper public key (base64 of 32 bytes)." };
  if (!(await ensurePinsLoaded())) return { ok: false, error: "The vault hasn't synced yet — check the connection and vault password." };
  const active = activePins(headlessPins);
  const same = active[key.id];
  if (same && same.name !== nm) return { ok: false, error: `This key is already pinned as "${same.name}". Remove it first.` };
  // Approving revokes every older token of the same name, so two daemons sharing a
  // name would keep revoking each other.
  if (!same && Object.values(active).some((p) => p.name === nm)) return { ok: false, error: `"${nm}" is already in use — pick another name or remove that one.` };
  let cfg;
  try { cfg = loadConfig(); } catch (err) { return { ok: false, error: err.message }; }
  try {
    await registerHeadless(cfg, { name: nm, pub: key.pub });
  } catch (err) {
    return { ok: false, error: `Not added: ${err.message}.` };
  }
  console.log(unlockLogLine("registered", { headless_id: key.id, name: nm }));
  if (!same) {
    const { id, entry } = pinEntry({ name: nm, pub: key.pub });
    headlessPins = { ...headlessPins, [id]: entry };
    console.log(unlockLogLine("pinned", { headless_id: id, name: nm }));
  }
  if (!(await syncVaultNow())) {
    return { ok: false, id: key.id, fingerprint: key.fingerprint, error: "Registered and pinned here, but the vault sync failed, so other devices don't have it yet. It is retried with the next sync; Add again to retry now." };
  }
  return { ok: true, id: key.id, fingerprint: key.fingerprint };
});

ipcMain.handle("headless:remove", async (e, { id } = {}) => {
  if (!fromWindow(e, "headless:remove", mainWin)) return { ok: false };
  if (!(await ensurePinsLoaded())) return { ok: false, error: "The vault hasn't synced yet." };
  const hid = String(id || "");
  if (!activePins(headlessPins)[hid]) return { ok: false, error: "Not pinned." };
  headlessPins = { ...headlessPins, [hid]: pinTombstone() };
  console.log(unlockLogLine("unpinned", { headless_id: hid }));
  const synced = await syncVaultNow();
  let cfg;
  try { cfg = loadConfig(); await deleteHeadless(cfg, hid); }
  catch (err) { return { ok: false, error: `Unpinned${synced ? "" : " here (vault sync pending)"}, but ${err.message}.` }; }
  return synced ? { ok: true } : { ok: false, error: "Unpinned here and at the service, but the vault sync failed; it is retried with the next sync." };
});

// Per-device Keeper preferences (see settings.js). Non-secret; local-only.
ipcMain.handle("keeper:get-settings", (e) => {
  if (!fromWindow(e, "keeper:get-settings", mainWin)) return { ok: false };
  try { return { ok: true, settings: loadSettings(loadConfig().baseUrl) }; }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle("keeper:set-settings", (e, patch = {}) => {
  if (!fromWindow(e, "keeper:set-settings", mainWin)) return { ok: false };
  try { return { ok: true, settings: saveSettings(loadConfig().baseUrl, patch) }; }
  catch (err) { return { ok: false, error: err.message }; }
});
// Encode the connection config into a QR image. The token lives only inside the
// returned image — it is never sent to the renderer as text.
ipcMain.handle("pair:qr", async (e) => {
  // The single highest-value channel in the app: the image it returns carries the API key,
  // the session secret AND the vault password. Only the main window's own top-level
  // document may ever ask (the Pair phone page).
  if (!fromWindow(e, "pair:qr", mainWin)) return { error: "Not available." };
  try {
    const { baseUrl, apiKey } = loadConfig();
    if (!apiKey) return { error: "No API key configured for this Keeper." };
    // Hand the paired device the session `secret` (for zero-knowledge session unlock)
    // AND the dedicated vault password (so it can decrypt the synced vault, item 2).
    // Both live ONLY inside the QR image — never sent to the renderer as text or a URL.
    let secret = null;
    try { secret = createSecretStore({ baseUrl }).firstSecret(); } catch { /* none held */ }
    let vault = null;
    try { vault = vaultKeyForPairing(baseUrl); } catch { /* none */ }
    const payload = JSON.stringify({ app: "rbkeeper", v: 1, url: baseUrl, key: apiKey, ...(secret ? { secret } : {}), ...(vault ? { vault } : {}) });
    const dataUrl = await QRCode.toDataURL(payload, { margin: 1, scale: 8, errorCorrectionLevel: "M" });
    let host = baseUrl;
    try { host = new URL(baseUrl).host; } catch { /* keep raw */ }
    return { dataUrl, host };
  } catch (err) {
    return { error: err.message };
  }
});

// Vault key status for the UI: whether a key is held, whether it's a custom (user)
// password, and whether this device is out of sync (needs re-pair).
ipcMain.handle("keeper:vault-status", (e) => {
  // Two windows ask this one: the approval window (to default a generated password to the
  // vault) and the main window's Settings page (its vault-password section).
  if (!fromWindow(e, "keeper:vault-status", mainWin, approvalWin)) return { ok: false };
  try {
    const { baseUrl } = loadConfig();
    const k = loadVaultKey(baseUrl);
    return { ok: true, hasKey: !!k, custom: !!(k && k.format === "aesgcm-pbkdf2-v2"), needsRepair: vaultNeedsRepair };
  } catch (err) { return { ok: false, error: err.message }; }
});

// The same identity + vault state we report to the service, for the Settings page — so
// "what is this device on?" is answerable without asking the service. Inert metadata: no
// password, no key, and (per vaultKeyReport) no secret_id for a legacy v1 key.
ipcMain.handle("keeper:device-info", (e) => {
  if (!fromWindow(e, "keeper:device-info", mainWin)) return { ok: false };
  try {
    const report = deviceReport();
    if (!report.device) return { ok: false, error: "device report unavailable" };
    // How this device authenticates, so "enrolled" vs "sharing the account key" is
    // visible without reading logs. Never the token itself — only that one exists.
    const enr = loadDeviceEnrollment(loadConfig().baseUrl);
    return {
      ok: true,
      ...report,
      auth: {
        kind: credentialKind,
        enrolled: !!enr.token,
        enrolled_at: enr.enrolledAt || null,
        secret_bound: enr.secretBound,
        // null = not asked yet this run; false = the service has no such endpoint.
        enrollment_supported: enrollState.supported,
      },
    };
  } catch (err) { return { ok: false, error: err.message }; }
});

// Item 3: set a user-chosen vault password. Reads the current vault under the current
// key, re-encrypts it under the new password (pbkdf2), and re-uploads — so no data is
// lost. Other paired devices then see a secret_id mismatch and must re-pair to resync.
ipcMain.handle("keeper:set-vault-password", async (e, { password } = {}) => {
  if (!fromWindow(e, "keeper:set-vault-password", mainWin)) return { ok: false };
  try {
    const cfg = loadConfig();
    const conn = apiConn(cfg);
    if (!conn.apiKey) return { ok: false, error: "No API key configured." };
    const pw = String(password || "");
    if (pw.length < 8) return { ok: false, error: "Use at least 8 characters." };
    if (vaultNeedsRepair) return { ok: false, error: "This device is out of sync — re-pair it first." };
    const oldKey = loadVaultKey(cfg.baseUrl) || ensureVaultKey(cfg.baseUrl);
    let current;
    try { current = await pullVault(conn, oldKey); }
    catch (err) {
      if (err instanceof VaultKeyMismatch) return { ok: false, error: "This device is out of sync — re-pair it first." };
      return { ok: false, error: err.message };
    }
    const newKey = userVaultKey(pw);
    const put = await putVault(conn, newKey, current.data || emptyVault(), current.version);
    if (put.conflict) return { ok: false, error: "Vault changed during re-key — try again." };
    saveVaultKey(cfg.baseUrl, newKey);
    vaultLastVersion = Number(put.version) || vaultLastVersion;
    reportDeviceState(); // new key format + new vault id — tell the service which vault we're on now
    console.log("[keeper] vault re-keyed to a custom password (pbkdf2-v2); other devices must re-pair");
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});
// Card numbers and CVVs — the Cards window and nothing else.
ipcMain.handle("cards:load", (e) => {
  if (!fromWindow(e, "cards:load", mainWin)) return {}; // an empty store is `{}` — see cards.js `_store`
  return loadCards(cardBaseUrl());
});
ipcMain.handle("cards:storage-info", (e) => {
  if (!fromWindow(e, "cards:storage-info", mainWin)) return { encrypted: false, platform: process.platform };
  return { encrypted: secureStorageAvailable(), platform: process.platform };
});
ipcMain.handle("cards:save", (e, store) => {
  if (!fromWindow(e, "cards:save", mainWin)) return { ok: false };
  try {
    if (!store || typeof store !== "object") throw new Error("invalid store");
    saveCards(cardBaseUrl(), store);
    void syncVaultNow(); // propagate the card add/edit/delete to other devices
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Unattended password generation: when EVERY field of a request is a `generate` field,
// the Keeper creates each value itself (genpassword.js policy), fills them, and saves them
// — no prompt. The generated password is never shown to the user, so it's saved to the
// synced vault by default (falling back to on-device if no vault key) with auto-fill on,
// so it's backed up / available on other devices and refillable. To have the user enter a
// password manually instead, the agent sends a normal (non-generate) request_fill, which
// prompts as usual. Mixed requests (some generate, some not) also fall through to the
// prompt (with the generated fields prefilled).
function tryAutofillGenerate(req) {
  const fields = Array.isArray(req.fields) ? req.fields : [];
  if (!fields.length || !fields.every((f) => f && f.generate)) return false;
  let baseUrl;
  try { baseUrl = loadConfig().baseUrl; } catch { return false; }
  // Opt-out: when the user turned on "show the password window", generation isn't silent —
  // fall through to the prompt so they can review/edit the generated value before it fills.
  try { if (loadSettings(baseUrl).generateShowWindow) return false; } catch { /* default: unattended */ }
  const host = hostFromUrl(req.url || "");
  let vaultKey = null;
  try { vaultKey = loadVaultKey(baseUrl); } catch { /* ignore */ }
  const scope = vaultKey ? "vault" : "forever";
  // Shared per kind so "Password" + "Confirm password" in one request match.
  const shared = generateSharedValues(fields);
  const values = [];
  for (const f of fields) {
    const value = shared.get(f.selector);
    values.push({ selector: f.selector, value });
    // auto-fill next time — but never a one-time code (onetimecode.js)
    if (host && !isOneTimeCode(f)) saveValue(baseUrl, req.session_id, host, f.selector, value, scope, true);
  }
  sendAnswer({ type: "fill_response", request_id: req.request_id, values }, { expiresAt: req._expires_at, req });
  if (scope === "vault" && host) void syncVaultNow();
  recordHistory(req, "autofilled");
  logGenerated(req, fields, shared, host, scope);
  return true;
}

// What was generated, for the Keeper's own log. Details (selector, length,
// charset, where it was saved) are always logged; the VALUE is not.
//
// Writing a freshly generated password into a log file would undo the point of a
// password manager — logs get tailed, copied into bug reports, and backed up. So
// the plaintext is opt-in per run: launch with KEEPER_LOG_PASSWORDS=1 when you
// deliberately want to read a generated password off the console. To see one
// WITHOUT that, use "Saved fields…" in the tray and click reveal.
const LOG_PASSWORDS = process.env.KEEPER_LOG_PASSWORDS === "1";
function logGenerated(req, fields, shared, host, scope) {
  const distinct = new Set(shared.values()).size;
  console.log(
    "[keeper] generated " + distinct + " value(s) for " + fields.length + " field(s)"
    + " (" + scope + ") host=" + (host || "?") + " session=" + (req.session_id || "?")
    + (distinct === 1 && fields.length > 1 ? " [shared — password + confirmation]" : ""),
  );
  for (const f of fields) {
    const value = shared.get(f.selector) || "";
    const shape = (isNumericField(f) ? "digits" : "a-zA-Z0-9"
      + (f.symbols === false ? "" : "+symbols")) + " len=" + value.length;
    console.log("[keeper]   " + (f.selector || "?") + " -> " + shape
      + (LOG_PASSWORDS ? " value=" + value : " (set KEEPER_LOG_PASSWORDS=1 to log the value)"));
  }
}

// Silent fill when EVERY field of the request has a saved value marked "don't ask
// again" (auto). Otherwise return false → the prompt shows (prefilling what's saved).
// A one-time code (field kind "code") always prompts, even if an earlier build saved one
// under that selector: replaying a dead code silently pushes the login toward lockout.
function tryAutofillFields(req) {
  const fields = Array.isArray(req.fields) ? req.fields : [];
  if (!fields.length) return false;
  let baseUrl;
  try { baseUrl = loadConfig().baseUrl; } catch { return false; }
  const host = hostFromUrl(req.url || "");
  const values = autofillValues(fields, (selector) => getSaved(baseUrl, req.session_id, host, selector));
  if (!values) return false;
  sendAnswer({ type: "fill_response", request_id: req.request_id, values }, { expiresAt: req._expires_at, req });
  recordHistory(req, "autofilled");
  console.log("[keeper] field autofill (" + host + ") ->", fields.length, "field(s) for session", req.session_id || "?");
  return true;
}

// Saved field values: return any previously-saved values for this request's
// fields (so the prompt prefills them), and save the submitted values per scope.
// One-time codes are neither prefilled nor saved (onetimecode.js).
ipcMain.handle("keeper:saved-values", (e, { request_id } = {}) => {
  if (!fromWindow(e, "keeper:saved-values", approvalWin)) return [];
  try {
    const req = pending.get(request_id);
    if (!req) return [];
    const { baseUrl } = loadConfig();
    const host = hostFromUrl(req.url || "");
    const out = [];
    for (const f of (req.fields || [])) {
      if (isOneTimeCode(f)) continue; // never prefill a stored (dead) one-time code
      const s = getSaved(baseUrl, req.session_id, host, f.selector);
      if (s) out.push({ selector: f.selector, value: s.value, scope: s.scope, auto: s.auto });
    }
    return out;
  } catch {
    return [];
  }
});
ipcMain.handle("keeper:save-fields", (e, { request_id, values, scope, auto } = {}) => {
  if (!fromWindow(e, "keeper:save-fields", approvalWin)) return { ok: false };
  try {
    if (!Array.isArray(values) || !["session", "forever", "vault", "forget"].includes(scope)) return { ok: false };
    const req = pending.get(request_id);
    if (!req) return { ok: false };
    const { baseUrl } = loadConfig();
    const host = hostFromUrl(req.url || "");
    let touchedVault = scope === "vault";
    // Forgetting is always allowed (it clears a code an earlier build saved); a save
    // drops every code field, judged by the pending request's kinds, not the renderer's.
    for (const v of (scope === "forget" ? values : savableValues(req.fields, values))) {
      if (!v || !v.selector) continue;
      if (scope === "forget") {
        // A forget may tombstone a vault entry, so it too needs a push.
        if (getSaved(baseUrl, req.session_id, host, v.selector)?.scope === "vault") touchedVault = true;
        forgetField(baseUrl, req.session_id, host, v.selector);
      } else if (v.value) {
        saveValue(baseUrl, req.session_id, host, v.selector, v.value, scope, auto);
      }
    }
    if (touchedVault) void syncVaultNow(); // push the new/removed vault entry to other devices
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
// ---------- Tray ----------
function serviceHost() {
  try { return new URL(loadConfig().baseUrl).host; } catch { return loadConfig().baseUrl; }
}

// Requests awaiting the user, straight in the tray menu: a second way to reach a pending
// approval that doesn't depend on the Approvals page being on screen (or having rendered).
function pendingMenuItems() {
  const items = [];
  for (const id of queue) {
    const req = pending.get(id);
    if (!req) continue;
    const where = hostFromUrl(req.url || "") || req.session_id || "request";
    items.push({ label: `Approve: ${where}`, click: () => focusRequest(id) });
  }
  if (!items.length) return [];
  return [{ label: `Waiting for you (${items.length})`, enabled: false }, ...items, { type: "separator" }];
}

function updateTray() {
  pushAppStatus(); // the window's footer / badges / warnings follow the tray
  if (!tray) return;
  const host = serviceHost();
  const state = connected ? "connected" : "reconnecting…";
  tray.setToolTip(`Remote Browser Keeper — ${state} · ${host}`);
  // A render failure is announced in the menu bar itself, since the surface that would
  // normally tell the user (the Approvals page) is the thing that just failed.
  if (process.platform === "darwin") tray.setTitle(lastPromptFailure || lastUndelivered || downgradedUnlocks.size ? "⚠︎" : trayFallbackTitle);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Service: ${host}`, enabled: false },
    // Use colored emoji dots: a plain "●" inherits the (gray) disabled-item text
    // color, so it always looks gray. 🟢/🟡 render in color regardless of state.
    { label: connected ? "🟢 Connected" : "🟡 Reconnecting…", enabled: false },
    { type: "separator" },
    ...(lastPromptFailure ? [{
      label: `⚠︎ Approval window failed to render (${lastPromptFailure.reason}) — click to dismiss`,
      click: () => { lastPromptFailure = null; updateTray(); },
    }, { type: "separator" }] : []),
    // An answer already given but not yet on the wire: the user closed the prompt believing
    // they were done, so the menu bar is where that belief gets corrected (issue #19).
    ...(outbox.size() ? [{
      label: `⏳ ${outbox.size()} answer(s) waiting for the connection`,
      enabled: false,
    }, { type: "separator" }] : []),
    ...(lastUndelivered ? [{
      label: `⚠︎ An answer never reached the service (${lastUndelivered.why}) — click to dismiss`,
      click: () => { lastUndelivered = null; updateTray(); },
    }, { type: "separator" }] : []),
    ...pendingMenuItems(),
    ...(pendingUnlocks.size ? [{
      label: `🔓 Headless Keeper waiting for approval (${pendingUnlocks.size})…`,
      click: showUnlock,
    }, { type: "separator" }] : []),
    ...(downgradedUnlocks.size ? [{
      label: "⚠︎ Headless Keeper refused: its request arrived without the stronger encryption…",
      click: showUnlock,
    }, { type: "separator" }] : []),
    // Every entry below opens the ONE window on that page (issue #28).
    { label: "Open Remote Browser Keeper", click: revealMainWindow },
    { type: "separator" },
    { label: "Cards…", click: () => openPage("cards") },
    { label: "Saved fields…", click: () => openPage("savedfields") },
    { label: "History…", click: () => openPage("history") },
    { type: "separator" },
    { label: "Pair phone…", click: () => openPage("pair") },
    { label: "Headless Keepers…", click: () => openPage("headless") },
    // One Settings entry: the vault's own password is a section of it (issue #36).
    { label: "Settings…", click: () => openPage("settings") },
    ...(vaultNeedsRepair ? [{ label: "⚠︎ Vault: re-pair to update password", enabled: false }] : []),
    // A device left on the v1 key model is a real exposure (v1's stored id IS the key),
    // so name it in the menu bar. Setting a vault password re-encrypts onto v2.
    ...(vaultLegacyKey ? [{ label: "⚠︎ Vault: legacy v1 key — set a vault password to migrate", click: () => openPage("settings#vault-password") }] : []),
    { type: "separator" },
    { label: "Quit", click: () => { app.isQuitting = true; app.quit(); } },
  ]));
}

let trayFallbackTitle = ""; // "🔑" only when the icon asset failed to load
function createTray() {
  // A monochrome template image (black + alpha) — macOS renders it white on the dark
  // menu bar and dark in light mode, matching the system icons. @2x is picked up
  // automatically for Retina. createFromPath loads the bundled asset under src/assets.
  const icon = nativeImage.createFromPath(path.join(__dirname, "assets", "trayTemplate.png"));
  icon.setTemplateImage(true);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  // Fall back to the text glyph only if the image failed to load.
  if (icon.isEmpty()) trayFallbackTitle = "🔑";
  updateTray();
}

// Exclude the Keeper window (and any window Electron ever creates) from screen capture: screenshots, screen recording, screen
// sharing, and window-content/thumbnail readers (macOS AltTab, Mission Control previews)
// see the window as blank. Keeps secrets on screen — entered passwords, revealed values,
// card numbers, the pair QR (which carries the token + vault password) — from leaking to
// other apps. setContentProtection maps to NSWindowSharingNone (macOS) / SetWindowDisplay-
// Affinity (Windows); no-op on Linux. Registered once so it applies to current + future
// windows. (Trade-off: the user's own screenshots/screen-shares of the Keeper are blank too.)
//
// KEEPER_NO_CONTENT_PROTECTION=1 turns it OFF for one run. It exists ONLY to rule content
// protection in or out when a window won't paint (issue #3): the protection is on by
// default and dropping it is a security regression, so this is a diagnostic switch, not a
// supported mode — it is loud in the log while it is in effect.
const CONTENT_PROTECTION = process.env.KEEPER_NO_CONTENT_PROTECTION !== "1";
app.on("browser-window-created", (_e, win) => {
  if (!CONTENT_PROTECTION) {
    console.warn("[keeper] SECURITY: KEEPER_NO_CONTENT_PROTECTION=1 — this window IS capturable"
      + " by screenshots/screen sharing; diagnostic use only");
    return;
  }
  try { win.setContentProtection(true); } catch { /* ignore where unsupported */ }
});

// ---------- App lifecycle (tray app with one window, shown on demand) ----------
app.whenReady().then(() => {
  // No dock icon until the window is open: the Keeper lives in the tray/menu bar, and
  // presentWindow / hideMainWindow show and hide the dock icon with the window.
  if (app.dock) app.dock.hide();
  createTray();
  connect();

  if (process.env.KEEPER_TEST === "1") {
    const id = "test-" + Date.now();
    // Same shape the service sends, deadline included, so the countdown and its expiry can
    // be exercised without one: KEEPER_TEST_TIMEOUT_S=20 watches a prompt run out.
    const secs = Number(process.env.KEEPER_TEST_TIMEOUT_S) || 300;
    const req = {
      request_id: id, session_id: "demo", label: "Password for example.com (TEST)", field: "password",
      expires_at: new Date(Date.now() + secs * 1000).toISOString(),
    };
    req._expires_at = requestDeadline(req);
    pending.set(id, req);
    queue.push(id);
    armExpiry(req);
    showNextPrompt();
  }
});

app.on("window-all-closed", (e) => { e?.preventDefault?.(); /* stay alive in tray */ });
// macOS: clicking the dock icon (shown while the window is open) brings the window back.
app.on("activate", () => { if (app.isReady()) revealMainWindow(); });
app.on("before-quit", () => { app.isQuitting = true; try { ws && ws.close(); } catch {} });
