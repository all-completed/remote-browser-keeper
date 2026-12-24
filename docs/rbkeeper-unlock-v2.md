# rbkeeper-unlock-v2 — the desktop half

v2 seals the vault password and the device token to an **X-Wing** key (ML-KEM-768 + X25519)
instead of X25519 alone, so an answer recorded today cannot be opened by whoever breaks
X25519 later. Everything not said here is as in [`rbkeeper-unlock-v1.md`](rbkeeper-unlock-v1.md).

The contract is `docs/rbkeeper-unlock-v2.md` in vasyaod/remote-browser-service, and it decides
wherever this file is shorter. Umbrella: vasyaod/remote-browser-service#195. This part:
all-completed/remote-browser-keeper#42. Shared vectors:
`test/vectors/rbkeeper-unlock-v2-vectors.json`, a byte-for-byte copy of
`docs/rbkeeper-unlock-v2-vectors.json` in vasyaod/remote-browser-service@315b8e7d (public
fixture keys only).

## The request

`unlock_request_v2` has a seventh signed field, `suite`, which must be
`xwing-hkdf-sha256-chacha20poly1305`, and its `eph_pub` is 1216 bytes. It is checked and shown
like a v1 request; the comparison code is computed over the X-Wing key.

## The downgrade check

A daemon that speaks v2 ends **every** nonce it signs in the 8 ASCII bytes `RBKPQ-v2`, v1
requests included. The marker is under its signature, so nobody on the way can remove it.

The service sends the v2 request first and then, for older Keepers, the v1 request with the
same `request_id`. For a v1 request that passes every v1 check and carries the marker:

- its v2 request was already accepted → dropped silently;
- otherwise → **refused** (`downgrade`). There is no Approve button, nothing is sealed or
  sent, and no device token is minted. The approval window, the tray and the Approvals page
  say that the daemon supports the stronger encryption but the request arrived without it,
  until the owner dismisses it or the daemon's v2 request arrives. A replay of the same
  request is not announced again.

Neither one enters the replay guard, so it cannot block the v2 request. A v1 request without
the marker comes from an older daemon and is approved as v1.

## The answer

Step 4 of v1's *Approve* uses the X-Wing KEM and
`info` = utf8(`"rbkeeper-unlock-v2|" + headless_id + "|" + boot_id`), and the answer is
`{ type: "unlock_response", v: 2, request_id, enc, ciphertext }`. A Deny is the same as in v1.

Library: `@hpke/hybridkem-x-wing`. Its `deriveKeyPair(ikm)` does not match the Rust `hpke`
crate's, so nothing here uses it; the tests load the vector's raw private key.
