# `@poa-arcade/client`

Zero-dependency browser & Node ESM/TypeScript SDK for building custom non-custodial web apps and AI-agent frontends on the **POA Arcade / POA Dice** shared bankroll backend (`https://poadice.grok.me`).

## Quick Start (Browser or Node)

**Browser (zero build step, CORS-enabled):**
```html
<script type="module">
  import { PoaArcadeClient, buildAgentPrompt, buildBankFundPrompt } from 'https://poadice.grok.me/sdk/poa-arcade-client.js';

  const client = new PoaArcadeClient({
    baseUrl: 'https://poadice.grok.me',
    appId: 'my-arcade-app' // optional registered builder appId for 0.15% fee-share
  });

  const { games, treasury, communityApps } = await client.getGames();
  const quote = await client.quoteGame({ gameId: 'coinflip', side: 'heads', amountPoa: '1.000000', count: 1 });
  console.log(treasury.bankNavPoa, quote.multiplierDisplay, quote.transferTemplate.memo);
</script>
```

**Node / TypeScript:**
```js
import { PoaArcadeClient, formatBankMemo, verifyProofOffline } from '@poa-arcade/client';

const client = new PoaArcadeClient({ baseUrl: 'https://poadice.grok.me' });
const quote = await client.quoteGame({ gameId: 'limbo', targetMultiplierBps: 250, amountPoa: '2.000000', count: 1 });
// Sign quote.transferTemplate locally with the player's PoA Ed25519 key, then submit:
// const res = await client.submitSignedTx(signedTransfer);
```

## Funding the Shared Bankroll (How Max Bet Limits Scale)

**Every game (`dice`, `coinflip`, `limbo`) and every third-party app shares ONE ERC-4626 POA LP bankroll vault.** Max profit per bet scales directly with available bankroll (`1.00%` for Dice & Coinflip, `0.50%` for Limbo). If your app needs higher bet limits—or you want house-edge yield + staking incentives + VIP edge rebates—fund the shared bankroll (minimum `10.000000 POA`):

1. **Web UI**: Stake directly at [`https://poadice.grok.me/banker`](https://poadice.grok.me/banker).
2. **SDK (in your own app)**: Quote with `client.quoteBankDeposit({ amountPoa: '100.000000', lockEpochs: 100 })`, format memo with `formatBankMemo({ action: 'LP_ADD', lockEpochs: 100 })`, sign locally, and call `client.submitSignedTx(signedTx)` — or drop in `buildBankFundPrompt(...)` for one-click AI-agent funding.
3. **MCP**: Call `bank_quote_deposit` followed by `bank_stake` on `/mcp`.
4. **Offline / Website-Down**: Send POA straight to `bankAddress` on `minepoa.com` with memo `DICE1:LP_ADD:epochs=<0..1000>`.

## Supported Games & Full Tooling Parity

All games share the same bankroll vault, VIP conviction rebates (`1.00% → 0.70%`), provably fair HMAC-SHA256 commit-reveal seed chain, live SSE feed, signed chat, solvency audit, MCP tools, CLI, and offline memos:

| Game | `gameId` | On-Chain Memo Format | Kelly Profit Cap |
|---|---|---|---|
| **POA Dice** | `dice` | `DICE1:BET:<under\|over>:<targetBps>:<seed>[:app=<appId>]` | `1.00%` of available bankroll |
| **POA Coinflip** | `coinflip` | `DICE1:BET:coinflip:<heads\|tails>:<seed>[:app=<appId>]` | `1.00%` of available bankroll |
| **POA Limbo** | `limbo` | `DICE1:BET:limbo:<targetMultiplierBps>:<seed>[:app=<appId>]` | `0.50%` of available bankroll |

| Shared Tooling | SDK Method / Helper | Backend Endpoint / MCP Tool |
|---|---|---|
| Quote & batch play | `client.quoteGame()`, `client.submitSignedTx()`, `client.submitBatch()` | `/api/games/:id/quote`, `/api/tx/submit`, `game_quote`, `game_place_bet` |
| Fund / withdraw bank | `client.quoteBankDeposit()`, `client.quoteBankWithdraw()`, `formatBankMemo()`, `buildBankFundPrompt()` | `/api/quote/deposit`, `/api/quote/withdraw`, `bank_stake`, `bank_withdraw` |
| Provably fair proof | `verifyProofOffline()`, `client.verifyOutcome()` | `/api/games/:id/verify`, `game_verify_outcome` |
| Live feed & chat | `client.subscribeEvents()`, `client.getChat()`, `client.postSignedChat()` | `/api/stream`, `/api/chat`, `feed_recent`, `chat_send` |
| Solvency & balances | `client.getAudit()`, `client.getWalletBalance()`, `client.resolveDomains()` | `/api/audit`, `/api/wallet/:addr/balance`, `dice_audit_solvency`, `wallet_balance` |

## Register, Auto-List on `/games`, and Earn Builder Fees (`:app=<appId>`)

1. Open [`https://poadice.grok.me/builders`](https://poadice.grok.me/builders) or use `buildAppRegisterPrompt(...)` to sign `POA_ARCADE_APP_V1` with your Ed25519 key and `POST /api/apps/register`.
2. **Automatic Directory Listing**: Include your public `https://` `origin` (plus optional `tagline`, `primaryGame`, `icon`) and your app automatically appears under **Community Apps** on `/games` and `/builders` with live plays, volume, and a direct launch link (set `listed: false` to opt out).
3. **0.15% Builder Fee-Share**: Pass `appId` to `new PoaArcadeClient({ appId })` so memos append `:app=<appId>` and requests send `X-Poa-App-Id` (2× rate limit). Claim accrued fees anytime via `client.claimAppFees(appId, ...)` or on-chain `GAME1:APP_CLAIM:<appId>`.
4. Full OpenAPI 3.1 schema: [`https://poadice.grok.me/api/openapi.json`](https://poadice.grok.me/api/openapi.json).
