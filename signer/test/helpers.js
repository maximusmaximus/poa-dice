import { env, exports } from 'cloudflare:workers';
import { canonicalAuthString, hmacHex } from '../src/auth.js';
import { b58dec, b58enc, canonical, fromMicros, toMicros } from '../src/poa.js';
import { DEV_RESERVE_ADDRESS, orderIdFor } from '../src/policy.js';

export const BANK = env.BANK_ADDRESS;
export const DEV = DEV_RESERVE_ADDRESS;
let seq = 0;

export function hex64() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function randAddress() {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return 'poa1' + b58enc(raw);
}

export async function signedFetch(path, { method = 'POST', body = '', secret = env.SITE_HMAC_SECRET, ts, reqId, tamper } = {}) {
  const t = ts ?? Math.floor(Date.now() / 1000);
  const id = reqId ?? `req_${Date.now()}_${++seq}_abcdef`;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const sig = await hmacHex(secret, await canonicalAuthString({ ts: t, reqId: id, method, path, body: text }));
  return exports.default.fetch(`https://signer.test${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-signer-ts': String(t), 'x-signer-req': id, 'x-signer-sig': sig },
    body: method === 'GET' ? undefined : tamper ? text + ' ' : text
  });
}

/** In-memory minepoa + POAScan: source txs and receipts. */
export const chain = { txs: new Map(), receipts: new Map(), chainReceipts: new Map(), poascanTxs: new Map(), down: false, poascanDown: false };
const realFetch = globalThis.fetch;
export function installChain() {
  chain.txs.clear();
  chain.receipts.clear();
  chain.chainReceipts.clear();
  chain.poascanTxs.clear();
  chain.down = false;
  chain.poascanDown = false;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://poascan.test/')) {
      if (chain.poascanDown) return Response.json({ error: 'server busy, retry shortly', code: 'busy' }, { status: 503 });
      const u = new URL(url);
      const m = /^\/api\/v1\/tx\/([0-9a-f]{64})$/.exec(u.pathname);
      if (m) {
        const tx = chain.poascanTxs.get(m[1]);
        return tx ? Response.json(tx) : Response.json({ found: false, tx: m[1], node: 'not_found' }, { status: 404 });
      }
      return new Response('not found', { status: 404 });
    }
    if (!url.startsWith('https://minepoa.test/')) return realFetch(input, init);
    if (chain.down) return new Response('busy', { status: 503 });
    const u = new URL(url);
    let m = /^\/api\/explorer\/tx\/([0-9a-f]{64})$/.exec(u.pathname);
    if (m) {
      const tx = chain.txs.get(m[1]);
      return tx ? Response.json(tx) : Response.json({ error: 'unknown txid' }, { status: 404 });
    }
    m = /^\/chain\/[^/]+\/api\/receipt\/([0-9a-f]{64})$/.exec(u.pathname);
    if (m) {
      const r = chain.chainReceipts.get(m[1]) || chain.receipts.get(m[1]);
      return r ? Response.json(r) : Response.json({ error: 'unknown' }, { status: 404 });
    }
    m = /^\/api\/receipt\/([0-9a-f]{64})$/.exec(u.pathname);
    if (m) {
      const r = chain.receipts.get(m[1]);
      return r ? Response.json(r) : Response.json({ error: 'unknown' }, { status: 404 });
    }
    return new Response('not found', { status: 404 });
  };
}

export function addSource({ id, from, amount, memo = 'DICE1:BET:under:4950:seed', to = BANK, final = 1 }) {
  chain.txs.set(id, {
    id,
    type: 'transfer',
    from_addr: from,
    to_addr: to,
    amount,
    memo,
    atts: final ? 8 : 0,
    final,
    body: { type: 'transfer', from, to, amount, memo, nonce: 1, parents: [], ts: 1, cid: 'poa-mainnet-1' }
  });
}

/** Build a request exactly as poa-dice would for a given payout. */
export async function payout({ kind = 'BET_WIN_PAYOUT', sourceTxid, to, amount, nonce, gen = 0, repay = false, ts, parents, memoOverride, reason = 'uncovered bet', appId = 'neonarcade' }) {
  const micros = toMicros(amount);
  const amt = fromMicros(micros);
  const orderId = await orderIdFor(sourceTxid, kind, to, micros);
  const src16 = sourceTxid.slice(0, 16);
  const base = {
    BET_WIN_PAYOUT: `DICE1:WIN:${src16}:roll=12.34:payout=${amt}`,
    SAFE_REFUND: `DICE1:REFUND:${src16}:${reason}`,
    LP_WITHDRAW_PAYOUT: `DICE1:PAYOUT:LP_WITHDRAW:${src16}:net=${amt}`,
    DEV_RESERVE_SWEEP: `DICE1:DEV_RESERVE_0.1PCT:${src16}`,
    BUILDER_FEE_PAYOUT: `GAME1:APP_PAYOUT:${appId}:${src16}`
  }[kind];
  const memo = memoOverride ?? `${base}:ord=${orderId.slice(0, 12)}${repay ? ':repay=1' : ''}`;
  return {
    orderId,
    gen,
    kind,
    sourceTxid,
    to,
    amount: amt,
    memo,
    nonce,
    parents: parents ?? [hex64(), hex64()],
    ts: ts ?? Math.floor(Date.now() / 1000),
    cid: 'poa-mainnet-1'
  };
}

export async function verifySig(body, address) {
  const { sig, ...rest } = body;
  const pub = await crypto.subtle.importKey('raw', b58dec(address.slice(4)), { name: 'Ed25519' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'Ed25519' }, pub, b58dec(sig), new TextEncoder().encode(canonical(rest)));
}
