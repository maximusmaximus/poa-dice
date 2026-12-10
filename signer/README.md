# poa-dice-signer

Cloudflare Worker that holds the poa-dice house bank key and signs bank payouts for poadice.grok.me,
under strict policy. It signs only the four payout shapes poa-dice makes, only from the live bank
`poa1Cb7xuTy5QhCXvg65noJSxTebgkWwyVDTN9eqgM9h2xnd`, and only for requests authenticated with the
shared HMAC secret. Not deployed.

## Layout

| File | Role |
|---|---|
| `src/index.js` | Router, body limit, HMAC auth, replay claim, stateless checks, health |
| `src/auth.js` | HMAC-SHA256 request auth (constant-time verify, two active secrets for rotation) |
| `src/policy.js` | Request shape allowlist, memo formats, orderId binding, per-transfer caps, pinned addresses |
| `src/chain.js` | Read-only minepoa lookups: source tx check, receipts of earlier signatures |
| `src/ledger.js` | `SignerLedger` Durable Object (SQLite): key loading + pin check, nonce/order/source guards, hour/day caps, audit, pause |
| `src/poa.js` | base58, canonical JSON, txid, micro-POA math, Ed25519 via WebCrypto (byte-compatible with poa-dice `crypto-poa.mjs`) |
| `test/signer.test.js` | Worker tests in workerd/miniflare (`@cloudflare/vitest-plugin`) |
| `test/pinning.test.js` | Key/pin refusal tests |
| `test/parity.node.mjs` | Byte parity with poa-dice `buildSignedTransfer`; site `RemoteSigner` -> Worker contract; real engine payouts |
| `test/fixtures.js` | Fresh throwaway test key + HMAC secrets per run (never written to disk) |

## Contract

`POST /v1/sign-transfer` with headers

```
X-Signer-Ts:  <unix seconds>                    (within HMAC_WINDOW_SEC, default 60 s)
X-Signer-Req: <16..64 chars [A-Za-z0-9_-]>      (single use)
X-Signer-Sig: hex HMAC-SHA256(secret, "POA-SIGNER-V1\n" + ts + "\n" + req + "\n" + "POST" + "\n" + "/v1/sign-transfer" + "\n" + sha256hex(rawBody))
```

Body (exactly these keys; anything else is refused):

```json
{ "orderId": "<24 hex>", "gen": 0, "kind": "BET_WIN_PAYOUT|SAFE_REFUND|LP_WITHDRAW_PAYOUT|DEV_RESERVE_SWEEP",
  "sourceTxid": "<64 hex | dev_sweep_<ts>_<n>>", "to": "poa1...", "amount": "19.600000",
  "memo": "DICE1:WIN:<src16>:roll=12.34:payout=19.600000:ord=<ord12>", "nonce": 101,
  "parents": ["<64 hex>", "<64 hex>"], "ts": 1795859838, "cid": "poa-mainnet-1" }
```

200 response:

```json
{ "ok": true, "id": "<txid>", "kind": "tx",
  "body": { "type": "transfer", "from": "<bank>", "to": "...", "amount": "...", "memo": "...", "nonce": 101,
            "parents": [...], "ts": 1795859838, "cid": "poa-mainnet-1", "sig": "<base58>" },
  "repeat": false, "policy": { "newOrder": true, "resign": false, "adminAllowed": false, "earlierRejected": 0 } }
```

Errors: `{ "ok": false, "error": "<CODE>", "reason": "<text>" }`

| Status | Codes |
|---|---|
| 400 | SHAPE, KIND, AMOUNT, ORDER_BINDING, MEMO, NONCE, TS, CHAIN |
| 401 | AUTH |
| 403 | DESTINATION, SOURCE_MISMATCH |
| 404 | NOT_FOUND |
| 409 | REPLAY, NONCE_TAKEN, NONCE_GAP, ORDER_ALREADY_SIGNED, ORDER_ALREADY_PAID, DUPLICATE_SOURCE, STALE_GEN |
| 413 | TOO_LARGE |
| 423 | PAUSED |
| 429 | CAP_TX, CAP_HOUR, CAP_DAY |
| 503 | SOURCE_UNVERIFIED, CHAIN_BUSY, MISCONFIGURED |

`GET /v1/health` (site HMAC, empty body) returns mode, pinned address, whether the key matches it,
SET/MISSING for each secret, caps, usage and pause state. Never key material.

Admin (ADMIN_HMAC_SECRET, same header scheme; the routes are off when it is unset):
`POST /v1/admin/pause {reason}`, `POST /v1/admin/resume`, `POST /v1/admin/allow-resign {orderId, gen}`, `GET /v1/audit?since=<id>`.

## Policy

1. Shape: only the keys above. The Worker builds `type: "transfer"` and `from` itself; there is no raw-message signing.
2. `orderId == sha256(sourceTxid:kind:to:amountMicros)[0:24]`, the engine's own derivation.
3. Memo must match the kind's exact format, with the source tag, `payout=`/`net=` and `:ord=` tag consistent (`:repay=1` allowed).
4. DEV_RESERVE_SWEEP pays only `poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U` (the 0.1% / 10 bps dev reserve).
5. Other kinds: the source tx is read from minepoa and must be included, sent to the bank, and sent by the payout recipient.
   Refund <= source amount. Win source must be a `DICE1:BET` and win <= wager x MAX_WIN_MULTIPLE.
6. Caps (vars, POA): MAX_TX_POA 1000 (wins, refunds), MAX_WITHDRAW_POA 8000, MAX_DEV_SWEEP_POA 500, MAX_HOUR_POA 8000, MAX_DAY_POA 15000.
   Hour/day sums count each order once.
7. Durable Object guards: single-use request ids; one nonce per order and one order per nonce unless minepoa
   says the earlier tx was rejected; one order per source tx; gen never goes back; nonce at most NONCE_AHEAD past the highest signed.
8. Auto-pause after 5 suspicious denials in 10 minutes; admin resume.

## Local tests

```
npm install --legacy-peer-deps
npm test            # workerd tests + parity tests (POA_DICE_REPO defaults to the repo root)
npm run check       # wrangler deploy --dry-run (bundles only; uploads nothing)
```
