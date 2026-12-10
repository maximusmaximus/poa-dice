// @ts-nocheck
/**
 * Regression tests for resilience, latency, collateral-unlocking, drift backfill,
 * multi-node failover, and admin maintenance tools.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiceServer } from '../src/server.mjs';
import { genKeypair, buildSignedTransfer, formatDiceMemo } from '../src/crypto-poa.mjs';
import { createMemoryStore } from '../src/settlement-store.mjs';
import { BusyError, MinepoaClient, SubmitError, parseFallbackUrls } from '../src/minepoa-client.mjs';
import { LedgerProbe } from '../src/ledger-probe.mjs';
import { startMockMinepoa } from './helpers/mock-minepoa.mjs';

const tmp = (t) => fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-res-${t}-`));
const ts = () => Math.floor(Date.now() / 1000);
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const ADMIN = 'res-admin-secret';
const makeBet = (mock, wallet, to, amount, { nonce, targetBps = 5000, clientSeed = 'r' } = {}) =>
  buildSignedTransfer({
    wallet,
    to,
    amount,
    memo: formatDiceMemo({ action: 'BET', direction: 'under', targetBps, clientSeed }),
    nonce: nonce ?? mock.nextNonce(wallet.address),
    parents: mock.parents(),
    ts: ts()
  });

async function setup(tag, extraOpts = {}) {
  const mock = await startMockMinepoa({ realistic: true, autoFinal: true });
  const bank = genKeypair();
  const lp = genKeypair();
  const player = genKeypair();
  mock.setBalance(lp.address, '2000.000000');
  mock.setBalance(player.address, '500.000000');
  const store = createMemoryStore(null);
  const app = createDiceServer({
    dataDir: tmp(tag),
    watcherMode: 'live',
    nodeUrl: mock.url,
    bankEnv: { POA_DICE_BANK_PRIVKEY: bank.privkey, POA_DICE_BANK_SIGNER: '1', POA_DICE_BIND_STORE: bank.address },
    storeEnv: {},
    settlementStore: store,
    chainCacheMs: 0,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    adminToken: ADMIN,
    cronSecret: 'res-cron',
    passMode: true,
    passEveryMs: 100,
    readPassBudgetMs: 3000,
    ledgerProbeIntervalMs: 0,
    ledgerProbeMinHoldMs: 0,
    sentGraceMs: 0,
    rejectCheckIntervalMs: 0,
    ...extraOpts
  });
  const info = await app.listen(0, '127.0.0.1');
  const s = app.settlement;
  s.client.retryBaseMs = 5;
  await s.ready();
  const pass = async (n = 1) => {
    for (let i = 0; i < n; i++) await s.tick();
    await s.idle();
  };
  mock.directSubmit(
    buildSignedTransfer({
      wallet: lp,
      to: bank.address,
      amount: '1000.000000',
      memo: formatDiceMemo({ action: 'LP_ADD', lockEpochs: 0 }),
      nonce: mock.nextNonce(lp.address),
      parents: mock.parents(),
      ts: ts()
    }).body
  );
  mock.finalizeAll();
  await pass(3);
  const req = async (p, { method = 'GET', body, token = null } = {}) => {
    const r = await fetch(`${info.url}${p}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return {
    mock,
    bank,
    lp,
    player,
    s,
    store,
    pass,
    req,
    close: async () => {
      await app.close().catch(() => {});
      await mock.close();
    }
  };
}

test('fast /api/txs timeout fallback + txs busy cooldown in MinepoaClient and LedgerProbe', async () => {
  let txsCalls = 0;
  let explorerCalls = 0;
  const fetchImpl = (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/api/txs') {
      txsCalls += 1;
      return new Promise((_res, rej) => {
        // Node 22's AbortSignal.timeout() timer is unref'd; hold a ref'd timer cleared on abort.
        const keepAlive = setTimeout(() => rej(new Error('mock timeout guard')), 5000);
        init.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(keepAlive);
            rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
          },
          { once: true }
        );
      });
    }
    if (u.pathname === '/api/explorer/txs') {
      explorerCalls += 1;
      return Promise.resolve(new Response(JSON.stringify({ txs: [{ id: 'tip1', ts: 10 }, { id: 'tip2', ts: 20 }] }), { status: 200 }));
    }
    if (u.pathname === '/api/submit') {
      return Promise.resolve(new Response(JSON.stringify({ error: 'bad tx' }), { status: 400 }));
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  };

  const client = new MinepoaClient({
    nodeUrl: 'https://primary.invalid',
    fetchImpl,
    timeoutMs: 10_000,
    txsTimeoutMs: 55,
    txsTimeoutBusyMs: 30_000,
    retries: 3
  });
  const t0 = Date.now();
  const tips1 = await client.getTipParents();
  assert.deepEqual(tips1, ['tip1', 'tip2']);
  assert.ok(Date.now() - t0 < 1500, 'fell back promptly instead of hanging 3x10s');
  assert.equal(txsCalls, 1, 'getTipParents does only 1 fast attempt on /api/txs');
  assert.ok(client.busy('txs'), 'timeout opened txs busy window');

  // Second call fast-fails /api/txs with 0 additional /api/txs fetches.
  const tips2 = await client.getTipParents();
  assert.deepEqual(tips2, ['tip1', 'tip2']);
  assert.equal(txsCalls, 1, 'second call reused txs busy cooldown');
  assert.equal(explorerCalls, 2);

  // LedgerProbe also honors txsTimeoutMs and resolves healthy via explorer fallback.
  const probe = new LedgerProbe({ nodeUrl: 'https://primary.invalid', fetchImpl, timeoutMs: 10_000, txsTimeoutMs: 55 });
  const p0 = Date.now();
  await probe.probe();
  assert.ok(Date.now() - p0 < 1500);
  assert.equal(probe.status, 'OK');
  assert.equal(probe.lastChecks.txs.name, '/api/explorer/txs');
});

test('non-blocking read passes return immediately when shared status is fresh, while ?sync=1 awaits', async () => {
  const c = await setup('nb-read', { passEveryMs: 1 });
  try {
    let passStarted = false;
    let passDone = false;
    c.s.maybePass = async () => {
      passStarted = true;
      await new Promise((r) => setTimeout(r, 220));
      passDone = true;
      return { ran: true, finished: true };
    };
    const t0 = Date.now();
    const r1 = await c.req('/api/health');
    const elapsed1 = Date.now() - t0;
    assert.equal(r1.status, 200);
    assert.equal(passStarted, true, 'background pass kicked');
    assert.equal(passDone, false, 'fresh health read returned before slow pass finished');
    assert.ok(elapsed1 < 180, `expected fast health read, took ${elapsed1}ms`);

    passDone = false;
    const t1 = Date.now();
    const r2 = await c.req('/api/health?sync=1');
    assert.equal(r2.status, 200);
    assert.equal(passDone, true, '?sync=1 awaited pass completion');
    assert.ok(Date.now() - t1 >= 180);
  } finally {
    await c.close();
  }
});

test('nonce-based expiry proves stale BROADCAST absent on same-nonce collision or uncapped higher nonce, failing closed when capped', async () => {
  const c = await setup('nonce-exp', { addressListCap: 5, rotateStaleOnBoot: false, maxStaleBroadcastChecksPerTick: 10 });
  try {
    // 1. submitInbound saves body.nonce on inbound record.
    const liveBet = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 1, clientSeed: 'save-n' });
    await c.s.writer.refresh();
    c.s._leaderToken = c.s.writer.lease.token;
    await c.s.submitInbound(liveBet);
    assert.equal(c.s.state.inbound[liveBet.id].nonce, 1);

    // 2. Plant 3 stale BROADCAST bets that all hit 503 + receipt timeout on minepoa.
    const sameNonceGhost = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 5, clientSeed: 'sn' });
    const higherNonceCapped = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 2, clientSeed: 'hnc' });
    const otherPlayer = genKeypair();
    const higherNonceUncapped = makeBet(c.mock, otherPlayer, c.bank.address, '1.000000', { nonce: 3, clientSeed: 'hnu' });

    for (const [b, seq, nonce] of [
      [sameNonceGhost, 10, 5],
      [higherNonceCapped, 11, 2],
      [higherNonceUncapped, 12, 3]
    ]) {
      c.s.state.inbound[b.id] = {
        txid: b.id, seq, from: b.body.from, nonce, amountPoa: '1.000000', memo: b.body.memo,
        action: 'BET', status: 'BROADCAST', submittedAt: Date.now() - 2 * HOUR,
        reserve: null, coverage: null, groupId: null, attempts: 1, error: null, result: null, ledger: null
      };
    }

    const replacingId = '9'.repeat(64);
    const otherHigherId = '8'.repeat(64);
    const ghostIds = new Set([sameNonceGhost.id, higherNonceCapped.id, higherNonceUncapped.id]);
    const realGetTx = c.s.client.getTx.bind(c.s.client);
    c.s.client.getTx = async (id, opts) => {
      if (ghostIds.has(id)) throw new BusyError('503 origin busy', { retryAfterMs: 60000, scope: `tx:${id}` });
      if (id === replacingId) return { id, from: c.player.address, final: true, atts: 8, body: { nonce: 5 } };
      if (id === otherHigherId) return { id, from: otherPlayer.address, final: true, atts: 8, body: { nonce: 7 } };
      return realGetTx(id, opts);
    };
    c.s.client.receiptLookup = async () => ({ state: 'unavailable', error: 'HTTP 503 busy' });
    c.s.client.getAddress = async (addr) => {
      if (addr === c.player.address) {
        // Capped (rawCount=5 >= cap=5) with finalized tx at nonce 5 (exact match for sameNonceGhost, NOT nonce 2).
        return { address: addr, balance: '10.000000', balanceMicros: '10000000', rawCount: 5, txs: [{ id: replacingId, from: addr, to: c.bank.address, final: true, ts: 200 }] };
      }
      // Uncapped (rawCount=1 < cap=5) with finalized tx at nonce 7 (> 3).
      return { address: addr, balance: '10.000000', balanceMicros: '10000000', rawCount: 1, txs: [{ id: otherHigherId, from: addr, to: c.bank.address, final: true, ts: 200 }] };
    };

    c.s.kick = () => {};
    await c.s._confirmInbound();
    assert.equal(c.s.state.inbound[sameNonceGhost.id].status, 'EXPIRED');
    assert.equal(c.s.state.inbound[sameNonceGhost.id].expiredVia, 'same_nonce_finalized');
    assert.equal(c.s.state.inbound[higherNonceCapped.id].status, 'BROADCAST', 'fail-closed: higher nonce on capped history must NOT expire');
    assert.equal(c.s.state.inbound[higherNonceUncapped.id].status, 'EXPIRED');
    assert.equal(c.s.state.inbound[higherNonceUncapped.id].expiredVia, 'higher_nonce_uncapped');
  } finally {
    await c.close();
  }
});

test('cold-start lease-token rotation scans disjoint stale BROADCAST slices across fresh instances', async () => {
  const c = await setup('cold-rot', { maxStaleBroadcastChecksPerTick: 2, rotateStaleOnBoot: true });
  try {
    const ids = [];
    for (let i = 0; i < 6; i++) {
      const b = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 50 + i, clientSeed: `cr${i}` });
      c.s.state.inbound[b.id] = {
        txid: b.id, seq: i + 1, from: c.player.address, amountPoa: '1.000000', memo: b.body.memo,
        action: 'BET', status: 'BROADCAST', submittedAt: Date.now() - 2 * HOUR
      };
      ids.push(b.id);
    }
    const batches = [];
    let current = [];
    c.s.client.getTx = async (id) => {
      current.push(id);
      throw new BusyError('503', { retryAfterMs: 60000, scope: `tx:${id}` });
    };
    c.s.client.receiptLookup = async () => ({ state: 'unavailable', error: '503' });
    for (const token of [1, 2, 3]) {
      c.s._inboundRetry.clear(); // simulate fresh cold-started serverless container
      c.s.writer.lease = { held: true, token, expiresAt: Date.now() + 30_000, holder: c.s.writer.holderId };
      current = [];
      await c.s._confirmInbound();
      batches.push(current);
    }
    assert.deepEqual(batches, [
      [ids[2], ids[3]],
      [ids[4], ids[5]],
      [ids[0], ids[1]]
    ]);
  } finally {
    await c.close();
  }
});

test('POST /api/admin/inbound/cleanup enforces auth, dry-run default, 24h floor on allowUnproven, and promotes on-ledger txs', async () => {
  const c = await setup('admin-clean', { passEveryMs: 60_000 });
  try {
    c.s.stop();
    await c.s.idle();
    if (c.s._observePromise) await c.s._observePromise.catch(() => {});
    assert.equal((await c.req('/api/admin/inbound/cleanup', { method: 'POST', body: {} })).status, 401);
    assert.equal((await c.req('/api/admin/inbound/cleanup', { method: 'POST', token: ADMIN, body: { bogus: 1 } })).status, 400);

    const dead = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 20, clientSeed: 'dead' });
    const busyYoung = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 21, clientSeed: 'by' });
    const busyOld = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 22, clientSeed: 'bo' });
    const real = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 1, clientSeed: 'real' });
    c.mock.directSubmit(real.body);
    c.mock.finalizeAll();

    const doc = structuredClone(c.store.load());
    const nowMs = Date.now();
    doc.inbound[dead.id] = { txid: dead.id, seq: 10, from: c.player.address, amountPoa: '1.000000', memo: dead.body.memo, action: 'BET', status: 'BROADCAST', submittedAt: nowMs - 2 * HOUR, coverage: { key: dead.id, micros: '2000000' } };
    doc.inbound[busyYoung.id] = { txid: busyYoung.id, seq: 11, from: c.player.address, amountPoa: '1.000000', memo: busyYoung.body.memo, action: 'BET', status: 'BROADCAST', submittedAt: nowMs - 3 * HOUR, coverage: { key: busyYoung.id, micros: '2000000' } };
    doc.inbound[busyOld.id] = { txid: busyOld.id, seq: 12, from: c.player.address, amountPoa: '1.000000', memo: busyOld.body.memo, action: 'BET', status: 'BROADCAST', submittedAt: nowMs - 30 * HOUR, coverage: { key: busyOld.id, micros: '4000000' } };
    doc.inbound[real.id] = { txid: real.id, seq: 13, from: c.player.address, amountPoa: '1.000000', memo: real.body.memo, action: 'BET', status: 'BROADCAST', submittedAt: nowMs - 30 * HOUR };
    c.store.save(doc);
    c.s._applyDoc(doc);
    c.s._lastPass = null;

    const realGetTx = c.s.client.getTx.bind(c.s.client);
    c.s.client.getTx = async (id, opts) => {
      if (id === busyYoung.id || id === busyOld.id) throw new BusyError('503', { retryAfterMs: 60000, scope: `tx:${id}` });
      return realGetTx(id, opts);
    };
    c.s.client.receiptLookup = async (id) => (id === dead.id ? { state: 'unknown' } : { state: 'unavailable', error: '503' });

    // Dry-run preview (default confirm=false)
    const prev = await c.req('/api/admin/inbound/cleanup', { method: 'POST', token: ADMIN, body: { minAgeMinutes: 60 } });
    assert.equal(prev.status, 200);
    assert.equal(prev.body.mode, 'preview');
    assert.equal(prev.body.counts.provenAbsent, 1, JSON.stringify(prev.body));
    assert.equal(prev.body.counts.unprovenBusy, 2);
    assert.equal(prev.body.counts.onLedger, 1);
    assert.equal(prev.body.counts.eligibleToExpire, 1);
    assert.equal(prev.body.wouldFreeCoveragePoa, '2.000000');
    assert.equal(c.s.state.inbound[dead.id].status, 'BROADCAST', 'preview does not mutate');

    // Confirm with allowUnproven=true -> expires dead + busyOld (>=24h), skips busyYoung (<24h), promotes real -> SEEN.
    const conf = await c.req('/api/admin/inbound/cleanup', {
      method: 'POST',
      token: ADMIN,
      body: { minAgeMinutes: 60, allowUnproven: true, confirm: true, note: 'november cleanup' }
    });
    assert.equal(conf.status, 200);
    assert.equal(conf.body.mode, 'confirm', JSON.stringify(conf.body));
    assert.equal(conf.body.expired, 2, JSON.stringify(conf.body));
    assert.equal(conf.body.promotedToSeen, 1, JSON.stringify(conf.body));
    assert.equal(conf.body.freedCoveragePoa, '6.000000');
    const saved = c.store.load();
    assert.equal(saved.inbound[dead.id].status, 'EXPIRED');
    assert.equal(saved.inbound[busyOld.id].status, 'EXPIRED');
    assert.equal(saved.inbound[busyOld.id].expiredNote, 'november cleanup');
    assert.equal(saved.inbound[busyYoung.id].status, 'BROADCAST', '24h floor protected 3h-old unproven entry');
    assert.equal(saved.inbound[real.id].status, 'SEEN', 'on-ledger tx promoted instead of expired');
  } finally {
    await c.close();
  }
});

test('null ledgerTs does not trigger RECONCILING hold, and checkpoint drift triggers best-effort POAScan backfill + admin endpoint', async () => {
  const c = await setup('drift-lts', { addressListCap: 2, historyBackfillEveryMs: 0, passEveryMs: 60_000 });
  try {
    c.s.stop();
    await c.s.idle();
    if (c.s._observePromise) await c.s._observePromise.catch(() => {});
    // 1. Open SEEN ledger-scan record with ledgerTs: null must NOT hold trading in RECONCILING.
    const fakeId = '7'.repeat(64);
    c.s.state.inbound[fakeId] = {
      txid: fakeId, seq: 99, from: c.player.address, amountPoa: '1.000000', memo: 'DICE1:BET:under:5000:x',
      action: 'BET', status: 'SEEN', submittedAt: Date.now(), ledgerTs: null, discoveredBy: 'ledger-scan'
    };
    await c.s._reconcile(c.s._balanceRow);
    assert.equal(c.s.reconcile.status, 'OK', 'missing ledgerTs must not trigger pre-state replay hold');
    delete c.s.state.inbound[fakeId];

    // 2. Simulate +54 POA checkpoint surplus while minepoa listing is capped (cap=1) yet still overlaps bankHistory.
    c.s.addressListCap = 1;
    const existingId = Object.keys(c.s.state.bankHistory.txs)[0];
    const missedId = '6'.repeat(64);
    const origGetAddr = c.s.client.getAddress.bind(c.s.client);
    c.s.client.getAddress = async (addr) => {
      const r = await origGetAddr(addr);
      return { ...r, balance: '1054.000000', balanceMicros: '1054000000', rawCount: 1 };
    };

    // If POAScan returns an unusable history (e.g. a non-busy 1-nonce archive gap) during the
    // best-effort surplus drift check, history.complete MUST stay true and lastGoodTick MUST still
    // advance (never trapping quotes in NO_ACTIVE_LEADER).
    let psCalls = 0;
    c.s.indexer = {
      name: 'POAScan',
      addressTxs: async () => {
        psCalls += 1;
        return Object.assign(
          [{ id: existingId, type: 'transfer', from: c.lp.address, to: c.bank.address, amount: '1000.000000', memo: '', final: true, ts: ts() - 60 }],
          { coverage: { nonce_gap: 1 } }
        );
      }
    };
    c.s.lastGoodTick = null;
    await c.s.tick();
    assert.equal(psCalls, 1, 'drift triggered POAScan backfill');
    assert.equal(c.s.state.bankHistory.complete, true, 'surplus drift backfill failure never breaks historyComplete');
    assert.equal(c.s.lastBankBalance.checkpointDriftPoa, '54.000000');
    assert.match(c.s._historyBackfill.reason || '', /nonce gap/i, 'diagnostic reason is still retained');
    assert.equal(c.s._tickErrors.length, 0, 'best-effort drift backfill failure must not pollute _tickErrors');
    assert.ok(Number.isFinite(c.s.lastGoodTick) && c.s.lastGoodTick > 0, 'lastGoodTick still advances on best-effort drift failure');

    // Contrast: a required backfill (history not yet complete / non-overlapping) with the same
    // POAScan nonce gap MUST still push into _tickErrors and stay fail-closed.
    const savedHist = structuredClone(c.s.state.bankHistory);
    c.s.state.bankHistory.complete = false;
    c.s._tickErrors = [];
    const reqFail = await c.s._backfillBankHistory(c.s.state.bankHistory, [{ id: existingId, final: true }]);
    assert.equal(reqFail.ok, false);
    assert.ok(c.s._tickErrors.some((e) => /bank history:.*nonce gap/i.test(e)), 'required backfill failure still records a hard tick error');
    c.s.state.bankHistory = savedHist;

    // Now POAScan returns the missing 54 POA transfer -> healed via POST /api/admin/history/backfill (and drift becomes 0).
    await c.s.writer.release();
    c.s.indexer = {
      name: 'POAScan',
      addressTxs: async () => [
        { id: existingId, type: 'transfer', from: c.lp.address, to: c.bank.address, amount: '1000.000000', memo: '', final: true, ts: ts() - 60 },
        { id: missedId, type: 'transfer', from: c.player.address, to: c.bank.address, amount: '54.000000', memo: 'donation', final: true, ts: ts() - 50 }
      ]
    };
    const bf = await c.req('/api/admin/history/backfill', { method: 'POST', token: ADMIN, body: { full: true } });
    assert.equal(bf.status, 200);
    assert.equal(bf.body.added, 1);
    assert.equal(bf.body.checkpointDriftPoa, '0.000000');
  } finally {
    await c.close();
  }
});

test('fallback node URLs validate cleanly, fail over on availability errors only, and keep LedgerProbe healthy', async () => {
  assert.deepEqual(
    parseFallbackUrls('https://b.example/, http://c.example , javascript:alert(1), file:///etc/passwd, https://a.example, https://b.example', 'https://a.example/'),
    ['https://b.example', 'http://c.example']
  );

  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${url}`);
    const u = new URL(url);
    if (u.hostname === 'primary.invalid') {
      if (u.pathname === '/api/submit' && init.body && init.body.includes('"bad_nonce"')) {
        return new Response(JSON.stringify({ error: 'bad nonce 1 (expected 2)' }), { status: 400 });
      }
      if (u.pathname.includes('/api/receipt/unknown')) {
        return new Response(JSON.stringify({ error: 'unknown txid' }), { status: 404 });
      }
      return new Response(JSON.stringify({ error: 'origin busy', retry_after_seconds: 30 }), { status: 503 });
    }
    if (u.pathname === '/api/explorer/txs') {
      return new Response(JSON.stringify({ txs: [{ id: 'f1', ts: 1 }, { id: 'f2', ts: 2 }] }), { status: 200 });
    }
    if (u.pathname.startsWith('/api/receipt/')) {
      return new Response(JSON.stringify({ status: 'included', height: 10 }), { status: 200 });
    }
    if (u.pathname === '/api/submit') {
      if (u.searchParams.get('dry') === '1') return new Response(JSON.stringify({ error: 'bad tx type' }), { status: 400 });
      return new Response(JSON.stringify({ ok: true, next_nonce: 3 }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  };

  const client = new MinepoaClient({
    nodeUrl: 'https://primary.invalid',
    fallbackUrls: ['https://backup.invalid'],
    fetchImpl,
    retries: 1
  });

  // Read failover
  const tips = await client.getExplorerTips();
  assert.deepEqual(tips, ['f1', 'f2']);
  assert.equal(client.activeNodeUrl, 'https://backup.invalid');
  assert.equal(client.stats.failovers, 1);

  // Receipt failover on 503, NO failover on definite 404 unknown txid
  const rOk = await client.receiptLookup('a'.repeat(64));
  assert.equal(rOk.state, 'known');
  calls.length = 0;
  const rUnk = await client.receiptLookup('unknown');
  assert.equal(rUnk.state, 'unknown');
  assert.equal(calls.length, 1, 'definite 404 unknown txid must not query fallback');

  // Submit failover on 503 busy, NO failover on definitive 400 bad nonce
  const sub = await client.submitTx({ type: 'transfer', memo: 'ok' });
  assert.equal(sub.ok, true);
  assert.equal(client.busy('submit'), null, 'healthy fallback prevents global submit busy window');
  calls.length = 0;
  await assert.rejects(
    client.submitTx({ type: 'transfer', memo: 'bad_nonce' }),
    (e) => e instanceof SubmitError && e.definitive === true
  );
  assert.equal(calls.length, 1, 'definitive 400 bad nonce must NOT fail over');

  // LedgerProbe uses fallback node when primary is 503
  const probe = new LedgerProbe({
    nodeUrl: 'https://primary.invalid',
    fallbackUrls: ['https://backup.invalid'],
    fetchImpl
  });
  await probe.probe();
  assert.equal(probe.status, 'OK');
  assert.equal(probe.lastChecks.submit.via, 'https://backup.invalid');
});
