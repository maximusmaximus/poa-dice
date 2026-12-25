# `@poa-arcade/client`

Zero-dependency browser & Node ESM/TypeScript SDK for building custom non-custodial web apps and AI-agent frontends on top of the **POA Arcade / POA Dice** shared bankroll backend (`https://poadice.grok.me`).

## Install or Direct Browser Import

**Browser (zero build step, CORS-enabled):**
```html
<script type="module">
  import { PoaArcadeClient, buildAgentPrompt } from 'https://poadice.grok.me/sdk/poa-arcade-client.js';

  const client = new PoaArcadeClient({
    baseUrl: 'https://poadice.grok.me',
    appId: 'my-arcade-app' // optional registered builder appId for 0.15% fee-share
  });

  const { games } = await client.getGames();
  const quote = await client.quoteGame({
    gameId: 'coinflip',
    side: 'heads',
    amountPoa: '1.000000',
    count: 1
  });
  console.log(quote.multiplierDisplay, quote.transferTemplate.memo);
</script>
```

**Node / TypeScript:**
```js
import { PoaArcadeClient, verifyProofOffline } from '@poa-arcade/client';

const client = new PoaArcadeClient({ baseUrl: 'https://poadice.grok.me' });
const quote = await client.quoteGame({ gameId: 'limbo', targetMultiplierBps: 250, amountPoa: '2.000000', count: 1 });
// Sign quote.transferTemplate locally with the player's PoA Ed25519 key, then:
// const res = await client.submitSignedTx(signedTransfer);
```

## Supported Games & Memos

All live games share the same ERC-4626 POA LP bankroll, VIP conviction rebates (`1.00% → 0.70%`), provably fair HMAC-SHA256 commit-reveal seed chain, and website-down on-chain memo settlement:

| Game | `gameId` | On-Chain Memo Format | Kelly Profit Cap |
|---|---|---|---|
| **POA Dice** | `dice` | `DICE1:BET:<under\|over>:<targetBps>:<seed>[:app=<appId>]` | `1.00%` of available bankroll |
| **POA Coinflip** | `coinflip` | `DICE1:BET:coinflip:<heads\|tails>:<seed>[:app=<appId>]` | `1.00%` of available bankroll |
| **POA Limbo** | `limbo` | `DICE1:BET:limbo:<targetMultiplierBps>:<seed>[:app=<appId>]` | `0.50%` of available bankroll |

## Frontend Builder Attribution & Fee-Share (`:app=<appId>`)

1. Sign `POA_ARCADE_APP_V1\n<appId>\n<payoutAddress>\n<origin>\n<webhookUrl>\n<timestamp>\n<nonce>` with your Ed25519 key and POST to `/api/apps/register`.
2. Pass `appId` to `new PoaArcadeClient({ appId })` so memos automatically append `:app=<appId>` and requests send `X-Poa-App-Id` (unlocking a dedicated 2× rate-limit bucket).
3. Every settled bet from another player's address automatically accrues **0.15%** (`15 bps`) of volume into your segregated builder reserve (self-referrals are automatically excluded).
4. Inspect the live OpenAPI 3.1 schema anytime at [`https://poadice.grok.me/api/openapi.json`](https://poadice.grok.me/api/openapi.json).
