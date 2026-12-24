// Post-quantum key exchange for every connection this process makes (issue #40).
//
// The Keeper dials the service from Electron's main process — the WebSocket (`ws`) and
// `fetch` — so its TLS is Node's on top of Electron's BoringSSL, not Chromium's network
// stack. That BoringSSL supports the hybrid X25519MLKEM768, but unless told otherwise
// offers only the classical groups, and traffic recorded today could then be decrypted
// once X25519 is broken.
//
// Both clients leave `ecdhCurve` alone, so both take Node's process-wide default, read
// anew for each connection: setting it once covers them all.
//
// CI checks what the packaged app really negotiates: scripts/tls-probe.mjs.
import tls from "node:tls";

// Most preferred first. The classical ones are BoringSSL's own defaults, so a service
// without the hybrid group negotiates exactly what it did before.
export const KEY_EXCHANGE_GROUPS = "X25519MLKEM768:X25519:P-256:P-384";

// Returns whether the hybrid group is on. A TLS library that doesn't know the name would
// refuse the whole list and with it every connection, so it is tried first: such a Keeper
// stays online on the library's defaults, and says so.
export function preferPostQuantum(lib = tls) {
  try {
    lib.createSecureContext({ ecdhCurve: KEY_EXCHANGE_GROUPS });
  } catch (e) {
    console.warn("[keeper] TLS: post-quantum key exchange unavailable, using the library's defaults:", e.message);
    return false;
  }
  lib.DEFAULT_ECDH_CURVE = KEY_EXCHANGE_GROUPS;
  return true;
}
