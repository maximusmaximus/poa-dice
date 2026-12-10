// @ts-nocheck
/**
 * Regression tests for live incident root causes (2026-12-08):
 *  1. Stale uncached BROADCAST bets returning 503 "origin busy" + /api/receipt timeout starving
 *     already-finalized SEEN bets (including from the exact same sender address via blockedFrom).
 *  2. Stale BROADCAST round-robin cap, exponential per-txid backoff, receipt-timeout early break,
 *     per-tick POAScan outage latch, and per-tx BusyError handling during /api/submit-only hold.
 *  3. Duplicate rows from minepoa /api/explorer/address/<addr>?sort=new across MinepoaClient,
 *     _syncBankHistory (preserving raw addressListCap truncation detection), _assertSenderCanCoverBet,
 *     chain-feed (fetchExplorerAddress, loadTxDetails, playerSpendableMicros), and wallet-balance.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiceServer } from '../src/server.mjs';
import { genKeypair, buildSignedTransfer, formatDiceMemo } from '../src/crypto-poa.mjs';
import { createMemoryStore } from '../src/settlement-store.mjs';
import { BusyError, MinepoaClient } from '../src/minepoa-client.mjs';
import { PoaScanClient } from '../src/poascan-client.mjs';
import { dedupeExplorerTxs, fetchExplorerAddress, loadTxDetails, playerSpendableMicros } from '../src/chain-feed.mjs';
import { derive as deriveWalletBalance, makeChecker as makeWalletChecker } from '../src/wallet-balance.mjs';
import { ledgerUiState } from '../src/ledger-ui.mjs';
import { computePlayTimes } from '../src/play-time.mjs';
import { isTxLookupRateLimited } from '../src/settlement/inbound-processor.mjs';
import { classifySupersededRejected } from '../src/settlement/constants.mjs';
import { startMockMinepoa } from './helpers/mock-minepoa.mjs';

const tmp = (t) => fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-bld-${t}-`));
const ts = () => Math.floor(Date.now() / 1000);
const MIN = 60 * 1000;
const makeBet = (mock, wallet, to, amount, { nonce, targetBps = 5000, clientSeed = 's' } = {}) =>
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
  const player2 = genKeypair();
  mock.setBalance(lp.address, '2000.000000');
  mock.setBalance(player.address, '500.000000');
  mock.setBalance(player2.address, '500.000000');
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
    adminToken: 'bld-admin',
    cronSecret: 'bld-cron',
    passMode: true,
    passEveryMs: 100,
    readPassBudgetMs: 3000,
    ledgerProbeIntervalMs: 0,
    ledgerProbeMinHoldMs: 0,
    sentGraceMs: 0,
    rejectCheckIntervalMs: 0,
    ...extraOpts
  });
  await app.listen(0, '127.0.0.1');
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
  return {
    mock,
    bank,
    lp,
    player,
    player2,
    s,
    store,
    pass,
    close: async () => {
      await app.close().catch(() => {});
      await mock.close();
    }
  };
}

async function runConfirmDirect(s) {
  const prevKick = s.kick;
  s.kick = () => {};
  if (s._kickTimer) {
    clearTimeout(s._kickTimer);
    s._kickTimer = null;
  }
  try {
    await s.idle();
    if (!s.writer.canWrite()) await s.writer.refresh();
    if (s.writer.lease?.token != null) s._leaderToken = s.writer.lease.token;
    await s._confirmInbound();
  } finally {
    s.kick = prevKick;
  }
}

function plantInbound(s, signed, { status = 'BROADCAST', seq, ageMs = 0, discoveredBy = undefined } = {}) {
  s.state.inbound[signed.id] = {
    txid: signed.id,
    seq,
    from: signed.body.from,
    amountPoa: signed.body.amount,
    memo: signed.body.memo,
    action: 'BET',
    seedCommit: null,
    status,
    submittedAt: Date.now() - ageMs,
    ...(status === 'SEEN' && signed.body?.ts ? { ledgerTs: signed.body.ts } : {}),
    ...(discoveredBy ? { discoveredBy } : {}),
    reserve: null,
    coverage: null,
    groupId: null,
    attempts: 1,
    error: null,
    result: null,
    ledger: null
  };
}

test('SEEN and fresh BROADCAST bets drain ahead of stale 503+timeout BROADCAST bets from the SAME sender', async () => {
  const c = await setup('tier-priority', { maxStaleBroadcastChecksPerTick: 5, staleBroadcastBackoffBaseMs: 60_000 });
  try {
    // Plant 6 ancient never-broadcast bets (lowest seq) for the same player.
    const ghosts = [];
    for (let i = 0; i < 6; i++) {
      const g = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 100 + i, clientSeed: `g${i}` });
      plantInbound(c.s, g, { status: 'BROADCAST', seq: i + 1, ageMs: 120 * MIN });
      ghosts.push(g);
    }
    // Same player has 2 finalized bets on-chain: 1 SEEN (higher seq) and 1 fresh BROADCAST (highest seq).
    const seenBet = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 1, clientSeed: 'seen1' });
    const freshBet = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 2, clientSeed: 'fresh1' });
    c.mock.directSubmit(seenBet.body);
    c.mock.directSubmit(freshBet.body);
    c.mock.finalizeAll();
    plantInbound(c.s, seenBet, { status: 'SEEN', seq: 50, ageMs: 90 * MIN, discoveredBy: 'ledger-scan' });
    plantInbound(c.s, freshBet, { status: 'BROADCAST', seq: 60, ageMs: 1 * MIN });

    const order = [];
    const ghostSet = new Set(ghosts.map((g) => g.id));
    const realGetTx = c.s.client.getTx.bind(c.s.client);
    c.s.client.getTx = async (id, opts) => {
      order.push(id);
      if (ghostSet.has(id)) {
        throw new BusyError('minepoa /api/explorer/tx -> HTTP 503 busy: origin busy', { retryAfterMs: 60000, scope: `tx:${id}` });
      }
      return realGetTx(id, opts);
    };
    c.s.client.receiptLookup = async () => ({
      state: 'unavailable',
      error: 'minepoa /api/receipt -> The operation was aborted due to timeout',
      timeout: true
    });

    await runConfirmDirect(c.s);

    assert.equal(c.s.state.inbound[seenBet.id].status, 'BOOKED', 'SEEN bet from same sender is booked first');
    assert.equal(c.s.state.inbound[freshBet.id].status, 'BOOKED', 'fresh BROADCAST bet from same sender is booked second');
    assert.equal(order[0], seenBet.id, 'Tier 1 SEEN checked first');
    assert.equal(order[1], freshBet.id, 'Tier 2 fresh BROADCAST checked second');
    // Receipt timeout on the 1st stale BROADCAST stops Tier 3 immediately instead of stalling the pass.
    assert.equal(order.length, 3, `expected early break after 1st stale receipt timeout, got ${order.length}`);
    assert.equal(c.s._lastConfirmStats.staleReceiptTimedOut, true);
    assert.equal(c.s._lastConfirmStats.staleDeferred, 5);
    for (const g of ghosts) {
      assert.equal(c.s.state.inbound[g.id].status, 'BROADCAST', 'unknown 503/timeout ghost is never falsely expired');
    }
  } finally {
    await c.close();
  }
});

test('stale BROADCAST uses bounded round-robin + backoff with no cross-tx blockedFrom, reaching buried final bet', async () => {
  const c = await setup('stale-rr', { maxStaleBroadcastChecksPerTick: 2, staleBroadcastBackoffBaseMs: 60_000, rotateStaleOnBoot: false });
  try {
    const stale = [];
    for (let i = 0; i < 5; i++) {
      const b = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: i === 3 ? 1 : 100 + i, clientSeed: `rr${i}` });
      plantInbound(c.s, b, { status: 'BROADCAST', seq: i + 1, ageMs: 90 * MIN });
      stale.push(b);
    }
    // The 4th stale bet (index 3, same player!) actually landed on-chain.
    c.mock.directSubmit(stale[3].body);
    c.mock.finalizeAll();

    const realGetTx = c.s.client.getTx.bind(c.s.client);
    const seenCalls = [];
    c.s.client.getTx = async (id, opts) => {
      seenCalls.push(id);
      if (id !== stale[3].id) {
        throw new BusyError('minepoa /api/explorer/tx -> HTTP 503 busy: origin busy', { retryAfterMs: 60000, scope: `tx:${id}` });
      }
      return realGetTx(id, opts);
    };
    c.s.client.receiptLookup = async () => ({
      state: 'unavailable',
      error: 'minepoa /api/receipt -> HTTP 503: origin busy'
    });

    // Pass 1 checks indices 0, 1 (same sender, NOT blocked by index 0).
    await runConfirmDirect(c.s);
    assert.deepEqual(seenCalls, [stale[0].id, stale[1].id]);
    assert.equal(c.s._lastConfirmStats.staleDeferred, 3);

    // Pass 2 skips 0, 1 (in backoff) and checks 2, 3 — booking buried final bet #3!
    seenCalls.length = 0;
    await runConfirmDirect(c.s);
    assert.deepEqual(seenCalls, [stale[2].id, stale[3].id]);
    assert.equal(c.s.state.inbound[stale[3].id].status, 'BOOKED', 'buried final stale bet booked despite earlier dead bets');

    // Pass 3 checks index 4.
    seenCalls.length = 0;
    await runConfirmDirect(c.s);
    assert.deepEqual(seenCalls, [stale[4].id]);

    // Pass 4 skips all 4 remaining (all in backoff).
    seenCalls.length = 0;
    await runConfirmDirect(c.s);
    assert.deepEqual(seenCalls, []);
    assert.equal(c.s._lastConfirmStats.staleDeferred, 4);
  } finally {
    await c.close();
  }
});

test('per-tx BusyError does not abort expiry during /api/submit-only LEDGER_UNAVAILABLE hold, and POAScan outage latches per tick', async () => {
  const c = await setup('hold-expiry', { maxStaleBroadcastChecksPerTick: 10, staleBroadcastBackoffBaseMs: 60_000 });
  try {
    // Simulate sustained /api/submit timeout while explorer/txs probe is healthy.
    c.s.ledgerProbe.status = 'UNAVAILABLE';
    c.s.ledgerProbe.since = Date.now() - 60_000;
    c.s.ledgerProbe.lastError = 'probe: /api/submit timeout';
    c.s.ledgerProbe.lastChecks = {
      txs: { name: '/api/explorer/txs', ok: true, status: 200, ms: 120, detail: 'ok' },
      submit: { name: '/api/submit', ok: false, status: 0, ms: 8000, detail: 'timeout' }
    };

    const busyGhost = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 10, clientSeed: 'bg' });
    const dead1 = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 11, clientSeed: 'd1' });
    const dead2 = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 12, clientSeed: 'd2' });
    plantInbound(c.s, busyGhost, { status: 'BROADCAST', seq: 1, ageMs: 90 * MIN });
    plantInbound(c.s, dead1, { status: 'BROADCAST', seq: 2, ageMs: 90 * MIN });
    plantInbound(c.s, dead2, { status: 'BROADCAST', seq: 3, ageMs: 90 * MIN });

    c.s.client.getTx = async (id) => {
      throw new BusyError('minepoa /api/explorer/tx -> HTTP 503 busy', { retryAfterMs: 60000, scope: `tx:${id}` });
    };
    c.s.client.receiptLookup = async (id) => {
      if (id === busyGhost.id) return { state: 'unavailable', error: 'HTTP 503 busy' };
      return { state: 'unknown' }; // definite 404 unknown txid
    };

    let poascanCalls = 0;
    let lastOpts = null;
    c.s.indexer = {
      name: 'POAScan',
      lookupTx: async (_id, opts) => {
        poascanCalls += 1;
        lastOpts = opts;
        throw Object.assign(new Error('POAScan network timeout'), { status: 503 });
      }
    };

    await c.s._confirmInbound();
    assert.equal(c.s.state.inbound[busyGhost.id].status, 'BROADCAST', '503+503 stays open');
    assert.equal(c.s.state.inbound[dead1.id].status, 'EXPIRED', 'dead1 expired even while /api/submit is down');
    assert.equal(c.s.state.inbound[dead2.id].status, 'EXPIRED', 'dead2 expired in same tick');
    assert.equal(poascanCalls, 1, 'POAScan queried only once inside the tick after 503/timeout');
    assert.equal(lastOpts?.retries, 1, 'expiry lookup uses single-attempt fast timeout');

    // On a subsequent tick, the per-tick latch resets and POAScan is consulted again.
    const dead3 = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 13, clientSeed: 'd3' });
    plantInbound(c.s, dead3, { status: 'BROADCAST', seq: 4, ageMs: 90 * MIN });
    let nextTickCalls = 0;
    c.s.indexer = {
      name: 'POAScan',
      lookupTx: async () => {
        nextTickCalls += 1;
        return { found: true, tx: { id: dead3.id, final: true } };
      }
    };
    await c.s._confirmInbound();
    assert.equal(nextTickCalls, 1, 'POAScan latch resets on next tick');
    assert.equal(c.s.state.inbound[dead3.id].status, 'BROADCAST', 'protected when POAScan finds tx');

    // When explorer read probe is ALSO down, per-tx BusyError stops the pass immediately.
    c.s.ledgerProbe.lastChecks.txs.ok = false;
    const dead4 = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 14, clientSeed: 'd4' });
    const dead5 = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: 15, clientSeed: 'd5' });
    plantInbound(c.s, dead4, { status: 'BROADCAST', seq: 5, ageMs: 90 * MIN });
    plantInbound(c.s, dead5, { status: 'BROADCAST', seq: 6, ageMs: 90 * MIN });
    const probed = [];
    c.s.client.getTx = async (id) => {
      probed.push(id);
      throw new BusyError('minepoa /api/explorer/tx -> HTTP 503 busy', { retryAfterMs: 60000, scope: `tx:${id}` });
    };
    await c.s._confirmInbound();
    assert.deepEqual(probed, [dead4.id], 'aborts at first unchecked lookup (oldest-checked-first) when explorer probe is also down');
  } finally {
    await c.close();
  }
});

test('_scanBank promotes landed BROADCAST bets to SEEN without overwriting discoveredBy, and receiptLookup tracks timeouts', async () => {
  const c = await setup('promote-seen');
  try {
    const b = makeBet(c.mock, c.player, c.bank.address, '2.000000', { nonce: 1, clientSeed: 'promo' });
    plantInbound(c.s, b, { status: 'BROADCAST', seq: 1, ageMs: 5 * MIN });
    c.mock.directSubmit(b.body);
    c.mock.finalizeAll();
    await c.s._scanBank();
    assert.equal(c.s.state.inbound[b.id].status, 'SEEN');
    assert.equal(c.s.state.inbound[b.id].discoveredBy, undefined, 'server-submitted bet keeps discoveredBy undefined');
    assert.equal(c.s.state.inbound[b.id].ledger?.final, true);

    // MinepoaClient.receiptLookup honors per-call timeoutMs and increments stats.timeouts.
    const slowClient = new MinepoaClient({
      nodeUrl: 'https://example.invalid',
      timeoutMs: 25_000,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
        })
    });
    const res = await slowClient.receiptLookup('a'.repeat(64), { timeoutMs: 25 });
    assert.equal(res.state, 'unavailable');
    assert.equal(res.timeout, true);
    assert.equal(slowClient.stats.timeouts, 1);

    // PoaScanClient.lookupTx respects single-retry override.
    let psAttempts = 0;
    const ps = new PoaScanClient({
      baseUrl: 'https://poascan.invalid',
      retries: 3,
      retryBaseMs: 1,
      fetchImpl: async () => {
        psAttempts += 1;
        return { status: 503, json: async () => ({ error: 'busy' }) };
      }
    });
    await assert.rejects(ps.lookupTx('b'.repeat(64), { retries: 1, timeoutMs: 500 }), /HTTP 503/);
    assert.equal(psAttempts, 1);

    // inboundConfirmBudgetMs bounds Tier 1 SEEN work cleanly per pass so progress is flushed incrementally.
    c.s.inboundConfirmBudgetMs = 20;
    const seenBatch = [];
    for (let i = 0; i < 4; i++) {
      const sb = makeBet(c.mock, c.player2, c.bank.address, '1.000000', { nonce: i + 1, clientSeed: `bud${i}` });
      c.mock.directSubmit(sb.body);
      plantInbound(c.s, sb, { status: 'SEEN', seq: 200 + i, ageMs: 10 * MIN, discoveredBy: 'ledger-scan' });
      seenBatch.push(sb);
    }
    c.mock.finalizeAll();
    const realGetTx = c.s.client.getTx.bind(c.s.client);
    c.s.client.getTx = async (id, opts) => {
      await new Promise((r) => setTimeout(r, 25));
      return realGetTx(id, opts);
    };
    await runConfirmDirect(c.s);
    assert.equal(c.s._lastConfirmStats.budgetHit, true, 'pass stops once inboundConfirmBudgetMs elapses');
    assert.ok(c.s._lastConfirmStats.booked >= 1 && c.s._lastConfirmStats.booked < 5, `booked partial batch (${c.s._lastConfirmStats.booked})`);
    c.s.inboundConfirmBudgetMs = 0;
    c.s.client.getTx = realGetTx;
    await runConfirmDirect(c.s);
    for (const sb of seenBatch) {
      assert.equal(c.s.state.inbound[sb.id].status, 'BOOKED', `remaining SEEN bet drained: ${JSON.stringify(c.s.state.inbound[sb.id])}`);
    }
  } finally {
    await c.close();
  }
});

test('explorer address dedupe merges finality, preserves raw addressListCap truncation, and fixes nextNonce / pre-check / balance', async () => {
  const bank = genKeypair().address;
  const alice = genKeypair().address;
  const id1 = '1'.repeat(64);
  const id2 = '2'.repeat(64);
  const id3 = '3'.repeat(64);

  // 6 raw rows containing only 3 unique txids (simulating live minepoa 100 rows / 43 unique txids).
  const dupPayload = {
    balance: '10.000000',
    checkpoint_height: 500,
    txs: [
      { id: id1, type: 'transfer', from_addr: alice, to_addr: bank, amount: '2.000000', ts: 1000, atts: 2, final: 0 },
      { id: id1, type: 'transfer', from_addr: alice, to_addr: bank, amount: '2.000000', ts: 1000, atts: 8, final: 1 },
      { id: id1, type: 'transfer', from_addr: alice, to_addr: bank, amount: '2.000000', ts: 1000, atts: 6, final: 1 },
      { id: id2, type: 'transfer', from_addr: alice, to_addr: bank, amount: '3.000000', ts: 1000, atts: 8, final: 1 },
      { id: id2, type: 'transfer', from_addr: alice, to_addr: bank, amount: '3.000000', ts: 1000, atts: 8, final: 1 },
      { id: id3, type: 'transfer', from_addr: alice, to_addr: bank, amount: '1.000000', ts: 900, atts: 8, final: 1 }
    ]
  };

  // 1. MinepoaClient.getAddress + nextNonce (checks distinct same-second txids instead of duplicate copies)
  const receiptAsked = [];
  const client = new MinepoaClient({
    nodeUrl: 'https://node.invalid',
    fetchImpl: async (url) => {
      if (url.includes('/api/explorer/address/')) {
        return { ok: true, status: 200, json: async () => dupPayload };
      }
      const m = /\/api\/receipt\/([0-9a-f]{64})/.exec(url);
      if (m) {
        receiptAsked.push(m[1]);
        return { ok: true, status: 200, json: async () => ({ next_nonce: m[1] === id2 ? 9 : 8 }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }
  });
  const addrRow = await client.getAddress(alice);
  assert.equal(addrRow.rawCount, 6);
  assert.equal(addrRow.duplicatesDropped, 3);
  assert.equal(addrRow.txs.length, 3);
  assert.equal(addrRow.txs[0].final, true, 'monotonically keeps final=true across duplicate rows');
  assert.equal(addrRow.txs[0].atts, 8, 'keeps max atts across duplicate rows');
  assert.equal(await client.nextNonce(alice), 9, 'reaches second unique same-second tx');
  assert.deepEqual(receiptAsked, [id1, id2], 'no duplicate receipt lookups');

  // 2. dedupeExplorerTxs does not treat string "0" as truthy final
  const zeroFinal = dedupeExplorerTxs([
    { id: id1, final: '0', atts: 1 },
    { id: id1, final: '0', atts: 2 }
  ]);
  assert.equal(zeroFinal[0].final, false);
  assert.equal(zeroFinal[0].atts, 2);

  // 3. chain-feed: fetchExplorerAddress, loadTxDetails (no premature coveredStreak!), playerSpendableMicros
  const fed = await fetchExplorerAddress('https://node.invalid', bank, async () => ({
    ok: true,
    status: 200,
    json: async () => dupPayload
  }));
  assert.equal(fed.rawCount, 6);
  assert.equal(fed.duplicatesDropped, 3);
  assert.equal(fed.txs.length, 3);

  const detailCalls = [];
  const rawDupRow = {
    balance: '10.000000',
    txs: dupPayload.txs.map((t) => ({ id: t.id, from: t.from_addr, to: t.to_addr, amount: t.amount, ts: t.ts, final: t.final === 1 }))
  };
  const details = await loadTxDetails(
    rawDupRow,
    async (id) => {
      detailCalls.push(id);
      return id === id1 ? { id, checkpointed: { height: 500 }, final: 1 } : { id, final: 1 };
    },
    { coveredStreak: 3 }
  );
  assert.deepEqual(detailCalls, [id1, id2, id3], '1 covered tx repeated 3x must NOT trip coveredStreak=3');
  assert.equal(details[id2].assumedCovered, undefined);
  const spend = playerSpendableMicros({ address: bank, row: rawDupRow, details });
  // checkpoint 10 + id2 (3) + id3 (1) = 14 POA (id1 covered; id2 NOT double-counted as 6!)
  assert.equal(spend.spendableMicros, 14_000_000n);

  // 4. wallet-balance: derive() and makeChecker().check() do not triple-count or re-fetch duplicate rows
  const wbDerived = deriveWalletBalance(bank, dupPayload, {
    [id1]: { id: id1, final: 1 },
    [id2]: { id: id2, final: 1 },
    [id3]: { id: id3, final: 1 }
  });
  assert.equal(wbDerived.txs.length, 3);
  assert.equal(wbDerived.current, '16.000000', '10 + 2 + 3 + 1 = 16 POA (not 23 POA)');
  const wbFetches = [];
  const checker = makeWalletChecker({
    node: 'https://node.invalid',
    maxDetails: 3,
    concurrency: 1,
    fetch: async (url) => {
      if (url.includes('/api/explorer/address/')) return { ok: true, status: 200, json: async () => dupPayload };
      const id = url.split('/').pop();
      wbFetches.push(id);
      return { ok: true, status: 200, json: async () => ({ id, final: 1 }) };
    }
  });
  const checked = await checker.check(bank);
  assert.deepEqual(wbFetches, [id1, id2, id3], 'maxDetails spent on 3 unique txids');
  assert.equal(checked.truncated, false);
  assert.equal(checked.current, '16.000000');

  // 5. _syncBankHistory keeps capped=true when rawCount (6) >= addressListCap (5) even though unique=3 < 5!
  const c = await setup('cap-raw', { addressListCap: 5, historyBackfillEveryMs: 0 });
  try {
    let backfillCalled = 0;
    c.s.state.bankHistory.complete = false;
    c.s.state.bankHistory.txs = {};
    c.s.indexer = {
      name: 'POAScan',
      addressTxs: async () => {
        backfillCalled += 1;
        return [
          { id: id1, type: 'transfer', from: alice, to: c.bank.address, amount: '2.000000', memo: 'hi', final: true, ts: 1000 }
        ];
      }
    };
    const listing = [
      { id: id1, type: 'transfer', from: alice, to: c.bank.address, amount: '2.000000', final: true, ts: 1000 },
      { id: id2, type: 'transfer', from: alice, to: c.bank.address, amount: '3.000000', final: true, ts: 1000 },
      { id: id3, type: 'transfer', from: alice, to: c.bank.address, amount: '1.000000', final: true, ts: 900 }
    ];
    const r = await c.s._syncBankHistory(listing, listing, { rawListed: 6 });
    assert.equal(backfillCalled, 1, 'rawCount 6 >= cap 5 must trigger POAScan backfill despite only 3 unique txids');
    assert.equal(r.complete, true);
    const hv = c.s.bankHistoryView();
    assert.equal(hv.minepoaListed, 6);
    assert.equal(hv.minepoaUniqueListed, 3);
    assert.equal(hv.minepoaDuplicatesDropped, 3);

    // 6. _assertSenderCanCoverBet: does NOT triple-count duplicate incoming rows below cap,
    //    AND fails open when rawCount >= cap even if deduplicated txs.length < cap.
    const sender = genKeypair().address;
    c.s.client.getAddress = async () => ({
      balanceMicros: '0',
      rawCount: 3,
      txs: [
        { id: id1, type: 'transfer', from: alice, to: sender, amount: '2.000000' },
        { id: id1, type: 'transfer', from: alice, to: sender, amount: '2.000000' },
        { id: id1, type: 'transfer', from: alice, to: sender, amount: '2.000000' }
      ]
    });
    await assert.rejects(
      c.s._assertSenderCanCoverBet({ from: sender, amount: '5.000000', nonce: 1 }),
      (err) => err.code === 'INSUFFICIENT_FUNDS'
    );
    // Now rawCount === cap (5), unique txs length === 1: must fail open (truncated window).
    c.s.client.getAddress = async () => ({
      balanceMicros: '0',
      rawCount: 5,
      txs: [{ id: id1, type: 'transfer', from: alice, to: sender, amount: '2.000000' }]
    });
    await c.s._assertSenderCanCoverBet({ from: sender, amount: '5.000000', nonce: 1 });
  } finally {
    await c.close();
  }
});

test('ledgerUiState distinguishes DEGRADED (CHAIN SLOW) and read-ok / write-down partial outages', () => {
  const nav = '5907.624602';
  const slowWrites = ledgerUiState({
    probeStatus: 'DEGRADED',
    trading: 'OPEN',
    navPoa: nav,
    checks: { txs: { ok: true }, submit: { ok: false } }
  });
  assert.equal(slowWrites.header, 'CHAIN SLOW');
  assert.equal(slowWrites.up, true);
  assert.equal(slowWrites.chainDown, false);
  assert.equal(slowWrites.bettingPaused, false);
  assert.equal(slowWrites.degraded, true);
  assert.equal(slowWrites.readsOk, true);
  assert.equal(slowWrites.writesOk, false);
  assert.equal(slowWrites.writesOnlyDown, true);
  assert.match(slowWrites.message, /explorer reads are live/i);

  const downWrites = ledgerUiState({
    probeStatus: 'UNAVAILABLE',
    trading: 'PAUSED_LEDGER_UNAVAILABLE',
    navPoa: nav,
    checks: { txs: { ok: true }, submit: { ok: false } }
  });
  assert.equal(downWrites.header, 'CHAIN DOWN');
  assert.equal(downWrites.up, false);
  assert.equal(downWrites.bettingPaused, true);
  assert.equal(downWrites.degraded, false);
  assert.equal(downWrites.writesOnlyDown, true);
  assert.match(downWrites.message, /\/api\/submit/);

  const fullDown = ledgerUiState({
    probeStatus: 'UNAVAILABLE',
    trading: 'PAUSED_LEDGER_UNAVAILABLE',
    navPoa: nav,
    checks: { txs: { ok: false }, submit: { ok: false } }
  });
  assert.equal(fullDown.writesOnlyDown, false);
  assert.match(fullDown.message, /PoA ledger isn't accepting transactions/);
});

test('superseded legacy REJECTED payouts are excluded from pendingOut/stuckPayouts/winsAwaitingPayout, while unlinked ones stay counted (fail-closed)', async () => {
  const c = await setup('legacy-repay', { stuckAfterMs: 1000 });
  try {
    const winner = genKeypair().address;
    const s = c.s;
    const betA = 'a'.repeat(64);
    const betB = 'b'.repeat(64);
    const betC = 'c'.repeat(64);
    const betD = 'd'.repeat(64);
    const repTxC = 'e'.repeat(64);

    // 1. REJECTED order superseded by a CONFIRMED sibling (same sourceTxid/kind/to/amount)
    s.state.outbound['rej-a'] = {
      orderId: 'rej-a', kind: 'BET_WIN_PAYOUT', sourceTxid: betA, to: winner, amountPoa: '2.000000',
      status: 'REJECTED', txid: '1'.repeat(64), nonce: 130, repayment: { status: 'RELEASED' }
    };
    s.state.outbound['rep-a'] = {
      orderId: 'rep-a', kind: 'BET_WIN_PAYOUT', sourceTxid: betA, to: winner, amountPoa: '2.000000',
      status: 'CONFIRMED', txid: '2'.repeat(64), nonce: 200, confirmedAt: Date.now(), recoveredFromLedger: true
    };
    // 2. REJECTED order superseded by an in-flight stale SENT replacement linked via repaymentOf (no sourceTxid on replacement)
    s.state.outbound['rej-b'] = {
      orderId: 'rej-b', kind: 'BET_WIN_PAYOUT', sourceTxid: betB, to: winner, amountPoa: '2.000000',
      status: 'REJECTED', txid: '3'.repeat(64), nonce: 131, repayment: { status: 'RELEASED' }
    };
    s.state.outbound['rep-b'] = {
      orderId: 'rep-b', kind: 'BET_WIN_PAYOUT', repaymentOf: 'rej-b', to: winner, amountPoa: '2.000000',
      status: 'SENT', txid: '4'.repeat(64), nonce: 228, sentAt: Date.now() - 60_000
    };
    // 3. REJECTED RELEASED order with finalized replacement tx in ledgerOut
    s.state.outbound['rej-c'] = {
      orderId: 'rej-c', kind: 'BET_WIN_PAYOUT', sourceTxid: betC, to: winner, amountPoa: '3.000000',
      status: 'REJECTED', txid: '5'.repeat(64), nonce: 132, repayment: { status: 'RELEASED', txid: repTxC }
    };
    s.state.ledgerOut[repTxC] = { to: winner, amountPoa: '3.000000', final: true, memo: 'DICE1:WIN:repay=1' };
    // 4. FAIL-CLOSED: REJECTED RELEASED order with NO replacement order and NO ledgerOut/confirmed proof MUST stay counted!
    s.state.outbound['rej-unproven'] = {
      orderId: 'rej-unproven', kind: 'BET_WIN_PAYOUT', sourceTxid: betD, to: winner, amountPoa: '1.500000',
      status: 'REJECTED', txid: '6'.repeat(64), nonce: 133, repayment: { status: 'RELEASED' }
    };

    const sup = classifySupersededRejected(s.state.outbound, s.state.ledgerOut);
    assert.equal(sup.get('rej-a')?.state, 'confirmed');
    assert.equal(sup.get('rej-b')?.state, 'in_flight');
    assert.equal(sup.get('rej-c')?.state, 'confirmed');
    assert.equal(sup.has('rej-unproven'), false, 'unproven RELEASED order must remain counted (fail-closed)');

    const stuck = s.stuckPayouts();
    assert.deepEqual(stuck.map((x) => x.orderId).sort(), ['rej-unproven', 'rep-b']);

    const rq = s.repaymentQueueView();
    assert.equal(rq.supersededCount, 3);
    assert.equal(rq.releasedConfirmed, 2);
    assert.equal(rq.releasedInFlight, 1);
    assert.equal(rq.releasedConfirmedPoa, '5.000000');

    const audit = await s.auditAgainstChain();
    assert.equal(audit.internal.outboundNotYetSentPoa, '1.500000', 'only unproven REJECTED order counted');
    assert.equal(audit.internal.outboundRejectedPoa, '1.500000');
    assert.equal(audit.internal.supersededRejectedCount, 3);
    assert.equal(audit.internal.supersededRejectedPoa, '7.000000');

    // Play-time accounting: confirmed replacement via repaymentOf is excluded (not pending); unproven/in-flight stay awaiting.
    const inbound = {
      [betA]: { txid: betA, seq: 1, action: 'BET', status: 'BOOKED', submittedAt: 1000, bookedAt: 2000, result: { action: 'BET_SETTLED', won: true } },
      [betB]: { txid: betB, seq: 2, action: 'BET', status: 'BOOKED', submittedAt: 1000, bookedAt: 2000, result: { action: 'BET_SETTLED', won: true } },
      [betD]: { txid: betD, seq: 3, action: 'BET', status: 'BOOKED', submittedAt: 1000, bookedAt: 2000, result: { action: 'BET_SETTLED', won: true } }
    };
    const pt = computePlayTimes(inbound, {
      ...s.state.outbound,
      'rep-b': { ...s.state.outbound['rep-b'], status: 'CONFIRMED', confirmedAt: 5000 }
    });
    assert.equal(pt.winsAwaitingPayout, 1, 'only unproven betD awaits payout; betA & betB confirmed replacements excluded');
    assert.equal(pt.excluded, 2);
  } finally {
    await c.close();
  }
});

test('passMode releases writer lease and steps down to STANDBY even when pass finishes inside final lease grace margin', async () => {
  const c = await setup('lease-grace', { writerLeaseMs: 400 });
  try {
    const origReconcile = c.s._reconcile.bind(c.s);
    c.s._reconcile = async (row) => {
      // Push lease into the final < leaseMs/3 margin so canWrite() is false at pass completion.
      if (c.s.writer.lease) c.s.writer.lease.expiresAt = Date.now() + 50;
      return origReconcile(row);
    };
    await c.s.tick();
    assert.equal(c.s.writer.status, 'STANDBY', 'writer must release lease and step down to STANDBY');
    assert.equal(c.s._lastPass, null, 'fast continuation cleared when lease margin expired');
  } finally {
    await c.close();
  }
});

test('HTTP 429 per-IP tx-lookup rate limit trips shared cooldown without blocking bankHistory SEEN promotion or 503 isolation', async () => {
  assert.equal(
    isTxLookupRateLimited(
      new BusyError('minepoa /api/explorer/tx/abc -> HTTP 429 busy: tx-lookup rate limit: 30/min per IP', {
        retryAfterMs: 60_000,
        scope: 'tx:abc'
      })
    ),
    true
  );
  assert.equal(isTxLookupRateLimited(Object.assign(new Error('too many'), { status: 429 })), true);
  assert.equal(
    isTxLookupRateLimited(
      new BusyError('minepoa /api/explorer/tx/abc -> HTTP 503 busy: origin busy', {
        retryAfterMs: 30_000,
        scope: 'tx:abc'
      })
    ),
    false
  );

  const c = await setup('tx-429-cooldown', { txLookupCooldownMs: 120, staleBroadcastBackoffBaseMs: 500 });
  try {
    c.s.stop();
    await c.s.idle();
    const staleBets = [];
    for (let i = 0; i < 4; i++) {
      const b = makeBet(c.mock, c.player, c.bank.address, '1.000000', { nonce: i + 1, clientSeed: `rl${i}` });
      plantInbound(c.s, b, { status: 'BROADCAST', seq: 10 + i, ageMs: 90 * MIN });
      staleBets.push(b);
    }
    const realGetTx = c.s.client.getTx.bind(c.s.client);
    let getTxCalls = [];
    let receiptCalls = 0;
    let mode = '429';
    c.s.client.getTx = async (id, opts) => {
      getTxCalls.push(id);
      if (mode === '429') {
        throw new BusyError(`minepoa /api/explorer/tx/${id} -> HTTP 429 busy: tx-lookup rate limit: 30/min per IP`, {
          retryAfterMs: 120,
          scope: `tx:${id}`
        });
      }
      if (mode === '503') {
        throw new BusyError(`minepoa /api/explorer/tx/${id} -> HTTP 503 busy: origin busy`, {
          retryAfterMs: 30_000,
          scope: `tx:${id}`
        });
      }
      return realGetTx(id, opts);
    };
    c.s.client.receiptLookup = async () => {
      receiptCalls += 1;
      return { state: 'unavailable', error: 'timeout', timeout: true };
    };

    // 1. First 429 stops immediately after 1 lookup, skips stale receipt fallback, backs off the hit tx, expires nothing.
    await runConfirmDirect(c.s);
    assert.equal(getTxCalls.length, 1, 'remaining tx lookups abort immediately on first HTTP 429');
    assert.equal(receiptCalls, 0, 'stale /api/receipt fallback is skipped after IP-wide 429');
    assert.equal(c.s._lastConfirmStats.txLookupRateLimited, true);
    assert.equal(c.s._lastConfirmStats.staleDeferred, 3);
    assert.ok(c.s._txLookupCooldownUntil > Date.now(), 'shared cooldown timestamp set');
    assert.ok((c.s._inboundRetry.get(staleBets[0].id)?.fails || 0) === 1, 'hit stale tx advances retry backoff');
    for (const b of staleBets) {
      assert.equal(c.s.state.inbound[b.id].status, 'BROADCAST', '429 must never expire inbound tx');
    }

    // 2. While cooldown is active, zero getTx() calls fire yet finalized bankHistory still promotes BROADCAST -> SEEN.
    const seenBet = makeBet(c.mock, c.player2, c.bank.address, '1.000000', { nonce: 1, clientSeed: 'rl-seen' });
    c.mock.directSubmit(seenBet.body);
    c.mock.finalizeAll();
    plantInbound(c.s, seenBet, { status: 'BROADCAST', seq: 20, ageMs: 2 * MIN });
    c.s.state.bankHistory.txs[seenBet.id.toLowerCase()] = { d: 'in', a: '1000000', f: 1, ts: Math.floor(Date.now() / 1000) };
    getTxCalls = [];
    await runConfirmDirect(c.s);
    assert.equal(getTxCalls.length, 0, 'no getTx calls fire while shared 429 cooldown is active');
    assert.equal(c.s._lastConfirmStats.txLookupRateLimited, true);
    assert.equal(c.s.state.inbound[seenBet.id].status, 'SEEN', 'bankHistory promotion still runs during 429 cooldown');
    assert.equal(c.s.state.inbound[seenBet.id].ledger?.final, true);

    // 3. After cooldown elapses, lookup resumes and books the promoted SEEN bet while 503 remains isolated per txid.
    c.s._txLookupCooldownUntil = Date.now() - 1;
    c.s._inboundRetry.clear();
    getTxCalls = [];
    mode = '503';
    c.s.client.getTx = async (id, opts) => {
      getTxCalls.push(id);
      if (id === seenBet.id) return realGetTx(id, opts);
      throw new BusyError(`minepoa /api/explorer/tx/${id} -> HTTP 503 busy: origin busy`, {
        retryAfterMs: 30_000,
        scope: `tx:${id}`
      });
    };
    c.s.client.receiptLookup = async () => ({ state: 'known' });
    await runConfirmDirect(c.s);
    assert.equal(c.s.state.inbound[seenBet.id].status, 'BOOKED', 'promoted SEEN bet books once cooldown expires');
    assert.equal(getTxCalls.length, 5, 'SEEN bet plus all 4 stale 503 entries are checked when 503 stays isolated');
    assert.equal(c.s._lastConfirmStats.txLookupRateLimited, false);
  } finally {
    await c.close();
  }
});
