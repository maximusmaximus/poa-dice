# Remote bank signer

poa-dice can sign bank payouts in one of two ways. The mode is chosen at boot and shown in
`GET /api/health` as `signer`:

```json
"signer": { "mode": "remote", "POA_DICE_SIGNER_URL": "SET", "POA_DICE_SIGNER_HMAC": "SET" }
```

| Mode | When | Who holds the bank key |
|---|---|---|
| `local` | `POA_DICE_SIGNER_URL` or `POA_DICE_SIGNER_HMAC` is not set | The site (`POA_DICE_BANK_PRIVKEY` or `POA_DICE_BANK_KEY_FILE`, see `src/bank-key.mjs`) |
| `remote` | both are set | The poa-dice-signer Cloudflare Worker; the site loads no key |

Remote mode:

- `POA_DICE_SIGNER_URL`: the Worker origin, https only (for example `https://signer.poadomains.link`).
- `POA_DICE_SIGNER_HMAC`: the shared secret, at least 32 characters; the same value is the Worker's `SITE_HMAC_SECRET`.
- `POA_DICE_BANK_ADDRESS`: optional; defaults to the live bank `poa1Cb7xuTy5QhCXvg65noJSxTebgkWwyVDTN9eqgM9h2xnd`.
- A local key, if also present, is ignored.

Only the payout step changes (`settlement/outbound-dispatcher.mjs`, `signBankPayout` in
`src/remote-signer.mjs`). Nonce choice, the Postgres writer lease, nonce claims, write-ahead and
broadcast stay in the site. Each body the Worker returns is checked before use: same fields as
requested, `from` is the bank, txid and Ed25519 signature valid. If the Worker is unreachable or
refuses, the payout keeps its claimed nonce and is retried with backoff; nothing is sent.

Request contract: `POST /v1/sign-transfer` with
`{ orderId, gen, kind, sourceTxid, to, amount, memo, nonce, parents, ts, cid }` and headers
`X-Signer-Ts`, `X-Signer-Req`, `X-Signer-Sig` = hex HMAC-SHA256(secret,
`"POA-SIGNER-V1\n" + ts + "\n" + req + "\nPOST\n/v1/sign-transfer\n" + sha256hex(body)`).
