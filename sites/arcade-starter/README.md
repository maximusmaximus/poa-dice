# POA Arcade Frontend Starter

A minimal (<100 lines) starter template for third-party builders launching custom web apps backed by the **POA Arcade / POA Dice** shared bankroll (`https://poadice.grok.me`).

## What You Get Out of the Box

- Live multi-game quoting (`dice`, `coinflip`, `limbo`) over public CORS via `@poa-arcade/client`
- Exact unsigned transfer templates (`DICE1:BET:...[:app=<your-app>]`) so your app never holds private keys
- Built-in **0.15%** frontend builder fee-share (`:app=<appId>`) + dedicated `2x` rate-limit bucket (`X-Poa-App-Id`)
- Real-time Server-Sent Events (`/api/stream`) with automatic polling fallback

## Run Locally

```bash
cd sites/arcade-starter
npm run dev
```

Open `http://localhost:4176` and inspect [`app.js`](./app.js). Replace `YOUR_APP_ID` after registering your app via `POST /api/apps/register`.
