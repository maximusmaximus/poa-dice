# POA Limbo (Standalone Site)

Minimal, non-custodial **POA Limbo** frontend (`1.01x – 99.00x` target multiplier) powered by the shared POA Arcade backend (`https://poadice.grok.me`) via `@poa-arcade/client` over public CORS.

## Deploy on Your Own Domain

Deploy this folder directly to Vercel, Cloudflare Pages, Netlify, or any static host (for example `https://limbo.grok.me`):

```bash
cd sites/limbo
npx vercel --prod
```

## Local Preview

```bash
cd sites/limbo
npm run dev
```

Pass `?api=http://127.0.0.1:3080` in the URL to point at a local `poa-engine` backend, or `?app=your-app-id` to attach a registered frontend builder attribution tag.
