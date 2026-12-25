import { env, exports } from 'cloudflare:workers';
import { reset } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { txidOf } from '../src/poa.js';
import { LIVE_BANK_ADDRESS } from '../src/policy.js';
import { BANK, DEV, addSource, chain, hex64, installChain, payout, randAddress, signedFetch, verifySig } from './helpers.js';

let nonce = 100;
const nextNonce = () => ++nonce;

async function sign(req, opts) {
  const res = await signedFetch('/v1/sign-transfer', { body: req, ...opts });
  return { status: res.status, json: await res.json() };
}

async function winSetup({ amount = '19.600000', wager = '10.000000' } = {}) {
  const player = await randAddress();
  const src = hex64();
  addSource({ id: src, from: player, amount: wager });
  return { player, src, req: await payout({ sourceTxid: src, to: player, amount, nonce: nextNonce() }) };
}

beforeEach(async () => {
  await reset();
  installChain();
});

describe('auth', () => {
  it('public root needs no auth and shows no secrets', async () => {
    const r = await exports.default.fetch('https://signer.test/');
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(Object.keys(j).sort()).toEqual(['ok', 'service', 'version']);
  });

  it('rejects unsigned, wrong-secret, stale, tampered and replayed requests', async () => {
    const { req } = await winSetup();
    const unsigned = await exports.default.fetch('https://signer.test/v1/sign-transfer', { method: 'POST', body: JSON.stringify(req) });
    expect(unsigned.status).toBe(401);
    expect((await sign(req, { secret: 'x'.repeat(64) })).status).toBe(401);
    expect((await sign(req, { ts: Math.floor(Date.now() / 1000) - 120 })).status).toBe(401);
    expect((await sign(req, { tamper: true })).status).toBe(401);
    const reqId = 'fixed_request_id_0001';
    expect((await sign(req, { reqId })).status).toBe(200);
    const again = await sign(req, { reqId });
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('REPLAY');
  });

  it('accepts the rotation secret SITE_HMAC_SECRET_NEXT', async () => {
    const { req } = await winSetup();
    expect((await sign(req, { secret: env.SITE_HMAC_SECRET_NEXT })).status).toBe(200);
  });

  it('site secret cannot reach admin routes', async () => {
    const r = await signedFetch('/v1/admin/pause', { body: { reason: 'x' } });
    expect(r.status).toBe(401);
  });

  it('unknown routes are 404 (no raw-message signing)', async () => {
    const r = await signedFetch('/v1/sign-raw', { body: { msg: 'hi' } });
    expect(r.status).toBe(404);
  });
});

describe('signing the four payout shapes', () => {
  it('BET_WIN_PAYOUT: signs exactly the poa-dice transfer body from the pinned bank', async () => {
    const { player, req } = await winSetup();
    const { status, json } = await sign(req);
    expect(status).toBe(200);
    const b = json.body;
    expect(Object.keys(b).sort()).toEqual(['amount', 'cid', 'from', 'memo', 'nonce', 'parents', 'sig', 'to', 'ts', 'type']);
    expect(b).toMatchObject({ type: 'transfer', from: BANK, to: player, amount: '19.600000', memo: req.memo, nonce: req.nonce, ts: req.ts, cid: 'poa-mainnet-1' });
    expect(json.id).toBe(await txidOf(b));
    expect(await verifySig(b, BANK)).toBe(true);
  });

  it('SAFE_REFUND: pays the source sender, never more than the source amount', async () => {
    const player = await randAddress();
    const src = hex64();
    addSource({ id: src, from: player, amount: '5.000000', memo: 'hello' });
    const ok = await sign(await payout({ kind: 'SAFE_REFUND', sourceTxid: src, to: player, amount: '4.999999', nonce: nextNonce() }));
    expect(ok.status).toBe(200);
    const src2 = hex64();
    addSource({ id: src2, from: player, amount: '5.000000', memo: 'hello' });
    const over = await sign(await payout({ kind: 'SAFE_REFUND', sourceTxid: src2, to: player, amount: '5.000001', nonce: nextNonce() }));
    expect(over.status).toBe(403);
    expect(over.json.error).toBe('SOURCE_MISMATCH');
  });

  it('LP_WITHDRAW_PAYOUT: pays the LP who sent the DICE1 request', async () => {
    const lp = await randAddress();
    const src = hex64();
    addSource({ id: src, from: lp, amount: '0.000001', memo: 'DICE1:LP_WITHDRAW:ALL' });
    const r = await sign(await payout({ kind: 'LP_WITHDRAW_PAYOUT', sourceTxid: src, to: lp, amount: '2500.000000', nonce: nextNonce() }));
    expect(r.status).toBe(200);
  });

  it('DEV_RESERVE_SWEEP: only to the pinned 0.1% dev reserve address, no source lookup', async () => {
    const sweep = `dev_sweep_${Math.floor(Date.now() / 1000)}_123`;
    const ok = await sign(await payout({ kind: 'DEV_RESERVE_SWEEP', sourceTxid: sweep, to: DEV, amount: '1.234567', nonce: nextNonce() }));
    expect(ok.status).toBe(200);
    expect(ok.json.body.to).toBe('poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U');
    const elsewhere = await sign(await payout({ kind: 'DEV_RESERVE_SWEEP', sourceTxid: `dev_sweep_1_9`, to: await randAddress(), amount: '1.000000', nonce: nextNonce() }));
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.json.error).toBe('DESTINATION');
  });

  it('repayment memo (:repay=1, gen 1) is accepted after the first signature was rejected on chain', async () => {
    const { req } = await winSetup();
    const first = await sign(req);
    expect(first.status).toBe(200);
    chain.receipts.set(first.json.id, { status: 'rejected' });
    const memo = `${req.memo}:repay=1`;
    const again = await sign({ ...req, gen: 1, memo, nonce: nextNonce() });
    expect(again.status).toBe(200);
    expect(again.json.policy.resign).toBe(true);
  });
});

describe('refuses anything else', () => {
  it('refuses extra fields (type, from, sig), other kinds and arbitrary messages', async () => {
    const { req } = await winSetup();
    for (const extra of [{ type: 'stake' }, { from: await randAddress() }, { sig: 'x' }, { message: 'sign me' }]) {
      const r = await sign({ ...req, ...extra });
      expect(r.status).toBe(400);
      expect(r.json.error).toBe('SHAPE');
    }
    expect((await sign({ ...req, kind: 'TRANSFER' })).json.error).toBe('KIND');
  });

  it('refuses a recipient or amount that does not match the orderId binding', async () => {
    const { req } = await winSetup();
    const r1 = await sign({ ...req, to: await randAddress() });
    expect(r1.json.error).toBe('ORDER_BINDING');
    const r2 = await sign({ ...req, amount: '19.600001' });
    expect(r2.json.error).toBe('ORDER_BINDING');
  });

  it('refuses memos that do not match the kind, the source tag, the ord tag or the amount', async () => {
    const { req } = await winSetup();
    const bad = [
      req.memo.replace('DICE1:WIN:', 'DICE1:REFUND:'),
      req.memo.replace(/:ord=[0-9a-f]{12}/, ':ord=000000000000'),
      req.memo.replace(/payout=[0-9.]+/, 'payout=99.000000'),
      req.memo.replace(req.sourceTxid.slice(0, 16), '0000000000000000'),
      req.memo + ':extra'
    ];
    for (const memo of bad) expect((await sign({ ...req, memo })).json.error).toBe('MEMO');
  });

  it('refuses when the recipient is not the sender of the source tx, or the source did not go to the bank', async () => {
    const player = await randAddress();
    const src = hex64();
    addSource({ id: src, from: await randAddress(), amount: '10.000000' });
    const r = await sign(await payout({ sourceTxid: src, to: player, amount: '19.600000', nonce: nextNonce() }));
    expect(r.status).toBe(403);
    expect(r.json.error).toBe('SOURCE_MISMATCH');
    const src2 = hex64();
    addSource({ id: src2, from: player, amount: '10.000000', to: await randAddress() });
    expect((await sign(await payout({ sourceTxid: src2, to: player, amount: '19.600000', nonce: nextNonce() }))).json.error).toBe('SOURCE_MISMATCH');
  });

  it('refuses a win whose source is not a DICE1:BET, and a win above wager x MAX_WIN_MULTIPLE', async () => {
    const player = await randAddress();
    const src = hex64();
    addSource({ id: src, from: player, amount: '10.000000', memo: 'DICE1:LP_ADD' });
    expect((await sign(await payout({ sourceTxid: src, to: player, amount: '19.600000', nonce: nextNonce() }))).json.error).toBe('SOURCE_MISMATCH');
    const src2 = hex64();
    addSource({ id: src2, from: player, amount: '1.000000' });
    expect((await sign(await payout({ sourceTxid: src2, to: player, amount: '99.000001', nonce: nextNonce() }))).json.error).toBe('SOURCE_MISMATCH');
  });

  it('returns 503 SOURCE_UNVERIFIED when minepoa is down or the source is unknown or not included', async () => {
    const { req } = await winSetup();
    chain.down = true;
    const r = await sign(req);
    expect(r.status).toBe(503);
    expect(r.json.error).toBe('SOURCE_UNVERIFIED');
    chain.down = false;
    const player = await randAddress();
    expect((await sign(await payout({ sourceTxid: hex64(), to: player, amount: '1.000000', nonce: nextNonce() }))).json.error).toBe('SOURCE_UNVERIFIED');
    const src = hex64();
    addSource({ id: src, from: player, amount: '10.000000', final: 0 });
    expect((await sign(await payout({ sourceTxid: src, to: player, amount: '1.000000', nonce: nextNonce() }))).json.error).toBe('SOURCE_UNVERIFIED');
  });

  it('refuses a wrong chain id, stale ts, bad parents', async () => {
    const { req } = await winSetup();
    expect((await sign({ ...req, cid: 'poa-testnet' })).json.error).toBe('CHAIN');
    expect((await sign({ ...req, ts: req.ts - 3600 })).json.error).toBe('TS');
    expect((await sign({ ...req, parents: [hex64(), hex64(), hex64()] })).json.error).toBe('SHAPE');
  });
});

describe('caps', () => {
  it('per-transfer caps by kind', async () => {
    const { req } = await winSetup({ amount: '1000.000001', wager: '100.000000' });
    const r = await sign(req);
    expect(r.status).toBe(429);
    expect(r.json.error).toBe('CAP_TX');
    const lp = await randAddress();
    const src = hex64();
    addSource({ id: src, from: lp, amount: '1.000000', memo: 'DICE1:LP_WITHDRAW:ALL' });
    const w = await sign(await payout({ kind: 'LP_WITHDRAW_PAYOUT', sourceTxid: src, to: lp, amount: '8000.000001', nonce: nextNonce() }));
    expect(w.json.error).toBe('CAP_TX');
    const d = await sign(await payout({ kind: 'DEV_RESERVE_SWEEP', sourceTxid: 'dev_sweep_5_5', to: DEV, amount: '500.000001', nonce: nextNonce() }));
    expect(d.json.error).toBe('CAP_TX');
  });

  it('rolling hourly cap counts each order once (re-signing the same order does not double count)', async () => {
    // Three 2500 POA withdrawals fit under 8000/hour; the fourth does not.
    const lp = await randAddress();
    const reqs = [];
    for (let i = 0; i < 4; i++) {
      const src = hex64();
      addSource({ id: src, from: lp, amount: '1.000000', memo: 'DICE1:LP_WITHDRAW:ALL' });
      reqs.push(await payout({ kind: 'LP_WITHDRAW_PAYOUT', sourceTxid: src, to: lp, amount: '2500.000000', nonce: nextNonce() }));
    }
    for (let i = 0; i < 3; i++) expect((await sign(reqs[i])).status).toBe(200);
    // same order, same nonce, new ts: allowed and not counted again
    expect((await sign({ ...reqs[0], ts: reqs[0].ts + 1 })).status).toBe(200);
    const fourth = await sign(reqs[3]);
    expect(fourth.status).toBe(429);
    expect(fourth.json.error).toBe('CAP_HOUR');
  });
});

describe('nonce and replay guard (Durable Object)', () => {
  it('identical request (new request id) returns the same signed tx', async () => {
    const { req } = await winSetup();
    const a = await sign(req);
    const b = await sign(req);
    expect(b.status).toBe(200);
    expect(b.json.id).toBe(a.json.id);
    expect(b.json.repeat).toBe(true);
  });

  it('never signs one nonce for two different orders unless the first was rejected', async () => {
    const one = await winSetup();
    const two = await winSetup();
    const n = nextNonce();
    const a = await sign({ ...one.req, nonce: n });
    expect(a.status).toBe(200);
    const b = await sign({ ...two.req, nonce: n });
    expect(b.status).toBe(409);
    expect(b.json.error).toBe('NONCE_TAKEN');
    chain.receipts.set(a.json.id, { status: 'rejected', error: 'bad parents' });
    expect((await sign({ ...two.req, nonce: n })).status).toBe(200);
  });

  it('never signs one order at two nonces while the first could still land', async () => {
    const { req } = await winSetup();
    const a = await sign(req);
    expect(a.status).toBe(200);
    const pending = await sign({ ...req, nonce: nextNonce() });
    expect(pending.status).toBe(409);
    expect(pending.json.error).toBe('ORDER_ALREADY_SIGNED');
    chain.receipts.set(a.json.id, { status: 'final' });
    const landed = await sign({ ...req, nonce: nextNonce(), gen: 1 });
    expect(landed.json.error).toBe('ORDER_ALREADY_PAID');
  });

  it('same order may be re-signed at the SAME nonce (only one can land), e.g. a fixed-nonce re-sign', async () => {
    const { req } = await winSetup();
    expect((await sign(req)).status).toBe(200);
    const again = await sign({ ...req, gen: 1, ts: req.ts + 2 });
    expect(again.status).toBe(200);
    expect(again.json.repeat).toBe(false);
    expect((await sign({ ...req, gen: 0, ts: req.ts + 3 })).json.error).toBe('STALE_GEN');
  });

  it('one payout order per source tx (a win and a refund for the same bet cannot both be signed)', async () => {
    const { player, src, req } = await winSetup();
    expect((await sign(req)).status).toBe(200);
    const refund = await payout({ kind: 'SAFE_REFUND', sourceTxid: src, to: player, amount: '9.999999', nonce: nextNonce() });
    const r = await sign(refund);
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('DUPLICATE_SOURCE');
  });

  it('refuses a nonce far past the highest signed nonce', async () => {
    const { req } = await winSetup();
    expect((await sign(req)).status).toBe(200);
    const far = await winSetup();
    const r = await sign({ ...far.req, nonce: req.nonce + 21 });
    expect(r.json.error).toBe('NONCE_GAP');
  });
});

describe('admin and health', () => {
  it('health reports SET/MISSING only and never key material', async () => {
    const r = await signedFetch('/v1/health', { method: 'GET' });
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain(env.BANK_PRIVKEY);
    expect(text).not.toContain(env.SITE_HMAC_SECRET);
    const j = JSON.parse(text);
    expect(j.secrets).toEqual({ BANK_PRIVKEY: 'SET', SITE_HMAC_SECRET: 'SET', SITE_HMAC_SECRET_NEXT: 'SET', ADMIN_HMAC_SECRET: 'SET' });
    expect(j.mode).toBe('test');
    expect(j.address).toBe(BANK);
    expect(j.keyMatchesPinnedBank).toBe(true);
    expect(j.devReserveAddress).toBe('poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U');
  });

  it('pause blocks signing; resume restores it; allow-resign is one-time', async () => {
    const admin = env.ADMIN_HMAC_SECRET;
    expect((await signedFetch('/v1/admin/pause', { body: { reason: 'drill' }, secret: admin })).status).toBe(200);
    const { req } = await winSetup();
    const p = await sign(req);
    expect(p.status).toBe(423);
    expect((await signedFetch('/v1/admin/resume', { body: {}, secret: admin })).status).toBe(200);
    const a = await sign(req);
    expect(a.status).toBe(200);
    // original stays "pending" on chain; admin allows exactly one re-sign at gen 1
    expect((await signedFetch('/v1/admin/allow-resign', { body: { orderId: req.orderId, gen: 1 }, secret: admin })).status).toBe(200);
    expect((await sign({ ...req, gen: 1, nonce: nextNonce() })).status).toBe(200);
    expect((await sign({ ...req, gen: 1, nonce: nextNonce() })).json.error).toBe('ORDER_ALREADY_SIGNED');
    const audit = await (await signedFetch('/v1/audit', { method: 'GET', secret: admin })).json();
    expect(audit.rows.some((r) => r.code === 'ADMIN_ALLOWED_RESIGN')).toBe(true);
  });

  it('auto-pauses after repeated suspicious denials', async () => {
    const { req } = await winSetup();
    for (let i = 0; i < 5; i++) await sign({ ...req, to: await randAddress() });
    const r = await sign(req);
    expect(r.status).toBe(423);
    expect(r.json.reason).toMatch(/auto/);
  });
});

describe('pinning', () => {
  it('production pin is the live bank address', () => {
    expect(LIVE_BANK_ADDRESS).toBe('poa1Cb7xuTy5QhCXvg65noJSxTebgkWwyVDTN9eqgM9h2xnd');
  });
});

describe('v0.160 chain resilience & POAScan fallback', () => {
  it('verifies source tx via POAScan when minepoa explorer returns 503 busy, and still enforces policy fail-closed', async () => {
    const player = await randAddress();
    const src = hex64();
    chain.down = true;
    chain.poascanTxs.set(src, {
      id: src,
      found: true,
      from_addr: player,
      to_addr: BANK,
      amount: '10.000000',
      memo: 'DICE1:BET:under:4950:seed',
      final: 1,
      atts: 8
    });
    const ok = await sign(await payout({ sourceTxid: src, to: player, amount: '19.600000', nonce: nextNonce() }));
    expect(ok.status).toBe(200);

    // Mismatched recipient via POAScan still fails closed with 403 SOURCE_MISMATCH
    const srcBad = hex64();
    chain.poascanTxs.set(srcBad, {
      id: srcBad,
      found: true,
      from_addr: await randAddress(),
      to_addr: BANK,
      amount: '10.000000',
      memo: 'DICE1:BET:under:4950:seed',
      final: 1,
      atts: 8
    });
    const bad = await sign(await payout({ sourceTxid: srcBad, to: player, amount: '19.600000', nonce: nextNonce() }));
    expect(bad.status).toBe(403);
    expect(bad.json.error).toBe('SOURCE_MISMATCH');

    // When both minepoa and POAScan are 503 busy -> 503 SOURCE_UNVERIFIED
    chain.poascanDown = true;
    const srcBusy = hex64();
    const busy = await sign(await payout({ sourceTxid: srcBusy, to: player, amount: '19.600000', nonce: nextNonce() }));
    expect(busy.status).toBe(503);
    expect(busy.json.error).toBe('SOURCE_UNVERIFIED');
  });

  it('uses /chain/<cid>/api/receipt (including drained status) and blocks double-signing when POAScan shows tx landed', async () => {
    const { req } = await winSetup();
    const first = await sign(req);
    expect(first.status).toBe(200);
    // Rich chain-scoped receipt marks drained (edge_drained_stale) -> allows resign at new nonce
    chain.chainReceipts.set(first.json.id, { status: 'drained', code: 'edge_drained_stale' });
    const resigned = await sign({ ...req, gen: 1, nonce: nextNonce() });
    expect(resigned.status).toBe(200);

    // If minepoa is down for receipts, POAScan showing the signed tx landed blocks double-signing with 409 ORDER_ALREADY_PAID
    const second = await winSetup();
    const paid = await sign(second.req);
    expect(paid.status).toBe(200);
    chain.down = true;
    chain.poascanTxs.set(second.req.sourceTxid, {
      id: second.req.sourceTxid,
      found: true,
      from_addr: second.req.to,
      to_addr: BANK,
      amount: '10.000000',
      memo: 'DICE1:BET:under:4950:seed',
      final: 1,
      atts: 8
    });
    chain.poascanTxs.set(paid.json.id, {
      id: paid.json.id,
      found: true,
      from_addr: BANK,
      to_addr: second.req.to,
      amount: second.req.amount,
      memo: second.req.memo,
      final: 1,
      atts: 8
    });
    const dup = await sign({ ...second.req, gen: 1, nonce: nextNonce() });
    expect(dup.status).toBe(409);
    expect(dup.json.error).toBe('ORDER_ALREADY_PAID');
  });

  it('v1.2.0: accepts GAME1:* multi-game bets and BUILDER_FEE_PAYOUT claims (sweep & on-chain)', async () => {
    const player = await randAddress();
    const srcCf = hex64();
    addSource({ id: srcCf, from: player, amount: '5.000000', memo: 'GAME1:coinflip:heads:seed-1:app=neonarcade' });
    const cfRes = await sign(await payout({ sourceTxid: srcCf, to: player, amount: '9.900000', nonce: nextNonce() }));
    expect(cfRes.status).toBe(200);

    const srcLm = hex64();
    addSource({ id: srcLm, from: player, amount: '2.000000', memo: 'GAME1:limbo:500:seed-2' });
    const lmRes = await sign(await payout({ sourceTxid: srcLm, to: player, amount: '10.000000', nonce: nextNonce() }));
    expect(lmRes.status).toBe(200);

    // Signed HTTP builder sweep (app_claim_<appId>_<ts>_<swept>)
    const builder = await randAddress();
    const claimId = `app_claim_neonarcade_${Math.floor(Date.now() / 1000)}_0`;
    const sweepRes = await sign(
      await payout({ kind: 'BUILDER_FEE_PAYOUT', sourceTxid: claimId, to: builder, amount: '12.500000', appId: 'neonarcade', nonce: nextNonce() })
    );
    expect(sweepRes.status).toBe(200);
    expect(sweepRes.json.body.to).toBe(builder);

    // On-chain GAME1:APP_CLAIM:<appId> trigger verified on ledger
    const onChainClaim = hex64();
    addSource({ id: onChainClaim, from: builder, amount: '0.000001', memo: 'GAME1:APP_CLAIM:neonarcade' });
    const chainClaimRes = await sign(
      await payout({ kind: 'BUILDER_FEE_PAYOUT', sourceTxid: onChainClaim, to: builder, amount: '5.000000', appId: 'neonarcade', nonce: nextNonce() })
    );
    expect(chainClaimRes.status).toBe(200);

    // Rejects on-chain BUILDER_FEE_PAYOUT whose source tx isn't a GAME1:APP_CLAIM
    const fakeClaim = hex64();
    addSource({ id: fakeClaim, from: builder, amount: '0.000001', memo: 'DICE1:CHAT:hi' });
    const badClaim = await sign(
      await payout({ kind: 'BUILDER_FEE_PAYOUT', sourceTxid: fakeClaim, to: builder, amount: '5.000000', appId: 'neonarcade', nonce: nextNonce() })
    );
    expect(badClaim.status).toBe(403);
    expect(badClaim.json.error).toBe('SOURCE_MISMATCH');
  });
});
