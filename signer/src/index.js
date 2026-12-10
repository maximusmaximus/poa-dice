/**
 * poa-dice-signer: Cloudflare Worker that signs poa-dice bank payouts.
 *
 * Routes
 *   GET  /                      public liveness: {ok, service, version}
 *   GET  /v1/health             site HMAC: signer status, SET/MISSING for secrets, caps, usage
 *   POST /v1/sign-transfer      site HMAC: sign one payout transfer (see README for the contract)
 *   GET  /v1/audit?since=<id>   admin HMAC: audit rows
 *   POST /v1/admin/pause        admin HMAC: {reason}
 *   POST /v1/admin/resume       admin HMAC
 *   POST /v1/admin/allow-resign admin HMAC: {orderId, gen}
 *
 * Secrets (wrangler secret, never in wrangler.toml): BANK_PRIVKEY, SITE_HMAC_SECRET,
 * optional SITE_HMAC_SECRET_NEXT (rotation) and ADMIN_HMAC_SECRET (admin routes; off when unset).
 */
import { verifyRequest } from './auth.js';
import { verifySource } from './chain.js';
import { SIGNER_VERSION, SignerLedger, expectedBankAddress } from './ledger.js';
import { DEV_RESERVE_ADDRESS, KINDS, PolicyError, policyConfig, validateSignRequest } from './policy.js';
import { fromMicros } from './poa.js';

export { SignerLedger };

const MAX_BODY = 8192;
const json = (status, obj) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
  });
const fail = (status, code, reason) => json(status, { ok: false, error: code, reason });
const set = (v) => (v ? 'SET' : 'MISSING');

function ledger(env) {
  return env.LEDGER.get(env.LEDGER.idFromName('bank'));
}

async function readBody(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY) return null;
  const text = await request.text();
  return text.length > MAX_BODY ? null : text;
}

async function authenticate(request, bodyText, env, secrets) {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowSec = Math.min(300, Math.max(10, Number(env.HMAC_WINDOW_SEC) || 60));
  const a = await verifyRequest(request, bodyText, secrets, { nowSec, windowSec });
  if (!a.ok) return { res: a.misconfigured ? fail(503, 'MISCONFIGURED', a.reason) : fail(401, 'AUTH', a.reason) };
  if (!(await ledger(env).claimRequest(a.reqId))) return { res: fail(409, 'REPLAY', 'request id was already used') };
  return { reqId: a.reqId };
}

async function handleSign(request, env, bodyText, reqId) {
  const cfg = policyConfig(env);
  const bankAddress = expectedBankAddress(env);
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return fail(400, 'SHAPE', 'body is not JSON');
  }
  let n;
  try {
    n = await validateSignRequest(parsed, { cfg, bankAddress, nowSec: Math.floor(Date.now() / 1000) });
    await verifySource(n, { cfg, bankAddress });
  } catch (e) {
    if (!(e instanceof PolicyError)) return fail(500, 'INTERNAL', 'unexpected error');
    await ledger(env).recordDenial({
      reqId,
      orderId: typeof parsed?.orderId === 'string' ? parsed.orderId.slice(0, 24) : null,
      kind: KINDS.includes(parsed?.kind) ? parsed.kind : null,
      to: typeof parsed?.to === 'string' ? parsed.to.slice(0, 60) : null,
      amount: typeof parsed?.amount === 'string' ? parsed.amount.slice(0, 24) : null,
      nonce: Number.isSafeInteger(parsed?.nonce) ? parsed.nonce : null,
      code: e.code,
      reason: e.message
    });
    return fail(e.status, e.code, e.message);
  }
  const r = await ledger(env).signTransfer(n, reqId);
  if (!r.ok) return fail(r.status, r.code, r.reason);
  return json(200, { ok: true, id: r.id, kind: 'tx', body: r.body, repeat: r.repeat, policy: r.policy });
}

async function handleHealth(env) {
  const cfg = policyConfig(env);
  const h = await ledger(env).health();
  return json(200, {
    ok: h.keyMatchesPinnedBank && !h.paused,
    service: 'poa-dice-signer',
    version: SIGNER_VERSION,
    mode: env.TEST_MODE === '1' ? 'test' : 'live',
    address: h.address,
    devReserveAddress: DEV_RESERVE_ADDRESS,
    keyMatchesPinnedBank: h.keyMatchesPinnedBank,
    keyError: h.keyError,
    paused: h.paused,
    lastSignAt: h.lastSignAt,
    highestNonce: h.highestNonce,
    secrets: {
      BANK_PRIVKEY: set(env.BANK_PRIVKEY),
      SITE_HMAC_SECRET: set(env.SITE_HMAC_SECRET),
      SITE_HMAC_SECRET_NEXT: set(env.SITE_HMAC_SECRET_NEXT),
      ADMIN_HMAC_SECRET: set(env.ADMIN_HMAC_SECRET)
    },
    caps: {
      maxTxPoa: fromMicros(cfg.maxTxMicros),
      maxWithdrawPoa: fromMicros(cfg.maxWithdrawMicros),
      maxDevSweepPoa: fromMicros(cfg.maxDevSweepMicros),
      maxHourPoa: fromMicros(cfg.maxHourMicros),
      maxDayPoa: fromMicros(cfg.maxDayMicros),
      maxWinMultiple: Number(cfg.maxWinMultiple)
    },
    usage: h.usage,
    sourceCheck: cfg.sourceCheck
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;
    if (method === 'GET' && pathname === '/') return json(200, { ok: true, service: 'poa-dice-signer', version: SIGNER_VERSION });

    const siteRoutes = { 'GET /v1/health': true, 'POST /v1/sign-transfer': true };
    const adminRoutes = { 'GET /v1/audit': true, 'POST /v1/admin/pause': true, 'POST /v1/admin/resume': true, 'POST /v1/admin/allow-resign': true };
    const key = `${method} ${pathname}`;
    if (!siteRoutes[key] && !adminRoutes[key]) return fail(404, 'NOT_FOUND', 'no such route');

    const bodyText = await readBody(request);
    if (bodyText === null) return fail(413, 'TOO_LARGE', `body over ${MAX_BODY} bytes`);

    if (siteRoutes[key]) {
      const a = await authenticate(request, bodyText, env, [env.SITE_HMAC_SECRET, env.SITE_HMAC_SECRET_NEXT]);
      if (a.res) return a.res;
      if (key === 'GET /v1/health') return handleHealth(env);
      return handleSign(request, env, bodyText, a.reqId);
    }

    if (!env.ADMIN_HMAC_SECRET) return fail(404, 'NOT_FOUND', 'admin routes are off');
    const a = await authenticate(request, bodyText, env, [env.ADMIN_HMAC_SECRET]);
    if (a.res) return a.res;
    const stub = ledger(env);
    let p = {};
    if (method === 'POST' && bodyText) {
      try {
        p = JSON.parse(bodyText);
      } catch {
        return fail(400, 'SHAPE', 'body is not JSON');
      }
    }
    if (key === 'GET /v1/audit') return json(200, { ok: true, rows: await stub.auditSince(url.searchParams.get('since'), url.searchParams.get('limit')) });
    if (key === 'POST /v1/admin/pause') return json(200, { ok: true, ...(await stub.pause(p.reason)) });
    if (key === 'POST /v1/admin/resume') return json(200, { ok: true, ...(await stub.resume()) });
    if (!/^[0-9a-f]{24}$/.test(String(p.orderId || '')) || !Number.isInteger(p.gen) || p.gen < 0) {
      return fail(400, 'SHAPE', 'allow-resign needs {orderId: 24 hex, gen: integer}');
    }
    return json(200, { ok: true, ...(await stub.allowResign(p.orderId, p.gen)) });
  }
};
