// @ts-nocheck
/**
 * Regression tests for the 4.56-hour POA Dice stress-test fixes & Watch Live / keys-played UI:
 *  1. wallet-balance.mjs: stale (429/503) and unchecked final rows older than a confirmed checkpointed
 *     tx are inferred covered (no bidirectional double-count / double-deduct); HTTP 429 aborts detail
 *     bursts without inflating or depressing checkpoint balance.
 *  2. inbound-processor.mjs: locally validated SEEN bets finalized in bankHistory fast-book with zero
 *     /api/explorer/tx/<id> calls (even inside active 429 cooldown); repeatedly 503-stuck SEEN txids
 *     persist exponential backoff and stop head-of-line blocking newer bets after threshold misses;
 *     senders interleave round-robin; rotating /api/receipt sweep retires too_old / edge_drained_stale /
 *     bad_nonce BROADCAST rows even outside active 429 cooldown; cleanupStaleInbound handles rejected.
 *  3. ledger-scanner.mjs & outbound-dispatcher.mjs & minepoa-client.mjs: failed inbound memo lookups do
 *     not set ledgerIndexComplete=false or stall outbound payouts; finalized payouts confirm via local
 *     _listedFinal() without spending getTx() quota; paused /api/txs latches extended cooldown (10 min).
 *  4. Atomic BOOKED + result guard (_book / _inboundView), startup dice_audit_solvency status
 *     ('PENDING_CHAIN_CHECK' + invariantsOk), and singular 1-roll kelly_cap wording.
 *  5. uniqueKeysPlayed tracks distinct player keys across settled (beyond betHistory cap) and open
 *     inbound bets, and is exposed on /api/state and MCP feed_recent.
 *  6. Watch Live banner, clean full-viewport overlay (#watchLiveView), top-right close X button, and
 *     Keys played readout exist in public/index.html.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiceServer } from '../src/server.mjs';
import { createMemoryStore } from '../src/settlement-store.mjs';
import { BusyError, MinepoaClient } from '../src/minepoa-client.mjs';
import { BankrollEngine } from '../src/bankroll-engine.mjs';
import { McpHandler } from '../src/mcp-server.mjs';
import { quoteBatch } from '../src/batch-roll.mjs';
import { buildSignedTransfer, formatDiceMemo, genKeypair, toMicros } from '../src/crypto-poa.mjs';
import { derive as deriveWalletBalance, makeChecker as makeWalletChecker } from '../src/wallet-balance.mjs';
import { startMockMinepoa } from './helpers/mock-minepoa.mjs';

const ts = () => Math.floor(Date.now() / 1000);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-s5-${tag}-`));

function makeBet(mock, wallet, bankAddr, amount, nonce, seed) {
  return buildSignedTransfer({
    wallet,
    to: bankAddr,
    amount,
    memo: formatDiceMemo({ action: 'BET', direction: 'under', targetBps: 4950, clientSeed: seed }),
    nonce,
    parents: mock.parents(),
    ts: ts()
  });
}

async function setup(tag, extraOpts = {}) {
  const mock = await startMockMinepoa();
  const bank = genKeypair();
  const lp = genKeypair();
  const player = genKeypair();
  const player2 = genKeypair();
  mock.setBalance(lp.address, '5000.000000');
  mock.setBalance(player.address, '500.000000');
  mock.setBalance(player2.address, '500.000000');
  const app = createDiceServer({
    dataDir: tmp(tag),
    watcherMode: 'live',
    nodeUrl: mock.url,
    bankEnv: { POA_DICE_BANK_PRIVKEY: bank.privkey, POA_DICE_BANK_SIGNER: '1', POA_DICE_BIND_STORE: bank.address },
    storeEnv: {},
    settlementStore: createMemoryStore(),
    chainCacheMs: 0,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    passMode: true,
    passEveryMs: 60_000,
    ledgerProbeIntervalMs: 0,
    ledgerProbeMinHoldMs: 0,
    ...extraOpts
  });
  const info = await app.listen(0, '127.0.0.1');
  const s = app.settlement;
  await s.ready();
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
  for (let i = 0; i < 3; i++) await s.tick();
  await s.idle();
  return {
    app,
    url: info.url,
    s,
    mock,
    bank,
    lp,
    player,
    player2,
    close: async () => {
      await app.close();
      await mock.close();
    }
  };
}

async function runConfirmDirect(s) {
  await s.writer.refresh();
  s._leaderToken = s.writer.lease.token;
  s._tickErrors = [];
  await s._confirmInbound();
}

test('wallet-balance infers checkpoint coverage older than a covered tx, early-stops fetches, and avoids 429 phantom drift', async () => {
  const me = genKeypair().address;
  const peer = genKeypair().address;
  const idNew = '1'.repeat(64);
  const idCov = '2'.repeat(64);
  const idOldDep = '3'.repeat(64);
  const idOldBet = '4'.repeat(64);
  const addrPayload = {
    address: me,
    balance: '1000.000000',
    checkpoint_height: 2997730,
    txs: [
      { id: idNew, type: 'transfer', from_addr: me, to_addr: peer, amount: '25.000000', ts: 2000, atts: 8, final: 1 },
      { id: idCov, type: 'transfer', from_addr: me, to_addr: peer, amount: '10.000000', ts: 1990, atts: 12, final: 1 },
      { id: idOldDep, type: 'transfer', from_addr: peer, to_addr: me, amount: '8662.000000', ts: 1900, atts: 50, final: 1 },
      { id: idOldBet, type: 'transfer', from_addr: me, to_addr: peer, amount: '482.000000', ts: 1800, atts: 50, final: 1 }
    ]
  };

  // derive(): stale 429 and unchecked rows older than idCov (ts 1990) must NOT alter current balance.
  const derived = deriveWalletBalance(me, addrPayload, {
    [idNew]: { id: idNew, final: 1, atts: 8 },
    [idCov]: { id: idCov, final: 1, atts: 12, checkpointed: { height: 2997730 } },
    [idOldDep]: { error: 'HTTP 429', status: 429 }
    // idOldBet intentionally omitted (unchecked)
  });
  assert.equal(derived.current, '975.000000');
  assert.equal(derived.inferredCoveredCount, 2);
  assert.equal(derived.unverifiedCoverage, 0);
  assert.equal(derived.balanceReliable, true);

  // makeChecker(): stops right after confirming idCov (2 detail calls, not 4) and truncated=false.
  const fetched = [];
  const checker = makeWalletChecker({
    node: 'http://node.invalid',
    concurrency: 1,
    fetch: async (url) => {
      if (url.includes('/address/')) return { ok: true, status: 200, json: async () => addrPayload };
      const id = url.split('/').pop();
      fetched.push(id);
      if (id === idCov) return { ok: true, status: 200, json: async () => ({ id, final: 1, checkpointed: { height: 2997730 } }) };
      return { ok: true, status: 200, json: async () => ({ id, final: 1, atts: 8 }) };
    }
  });
  const checked = await checker.check(me);
  assert.deepEqual(fetched, [idNew, idCov]);
  assert.equal(checked.current, '975.000000');
  assert.equal(checked.truncated, false);

  // makeChecker(): immediate HTTP 429 aborts after 1 detail lookup without double-counting 8,662 POA.
  const rlFetched = [];
  const rlChecker = makeWalletChecker({
    node: 'http://node.invalid',
    concurrency: 1,
    fetch: async (url) => {
      if (url.includes('/address/')) return { ok: true, status: 200, json: async () => addrPayload };
      rlFetched.push(url.split('/').pop());
      return { ok: false, status: 429, json: async () => ({ error: 'tx-lookup rate limit: 30/min per IP', retry_after_seconds: 30 }) };
    }
  });
  const rlRes = await rlChecker.check(me);
  assert.equal(rlFetched.length, 1);
  assert.equal(rlRes.current, '1000.000000');
  assert.equal(rlRes.rateLimited, true);
  assert.equal(rlRes.balanceReliable, false);
  assert.equal(rlRes.unverifiedCoverage, 4);
  assert.equal(rlRes.unverifiedSinceCheckpoint.finalIn, '8662.000000');
});

test('inbound fast-books verified finalized SEEN bets during 429 cooldown, isolates persistently 503-stuck SEEN txid, and sweeps rejected receipts outside cooldown', async () => {
  const c = await setup('inbound-fast');
  try {
    c.s.stop();
    await c.s.idle();

    // 1. Server-verified SEEN bet finalized in bankHistory books with ZERO getTx() calls even during 429 cooldown.
    const fastBet = makeBet(c.mock, c.player, c.bank.address, '2.000000', 1, 'fast1');
    c.s.state.inbound[fastBet.id] = {
      txid: fastBet.id,
      seq: 1,
      action: 'BET',
      from: c.player.address,
      nonce: 1,
      amountPoa: '2.000000',
      memo: fastBet.body.memo,
      bodyVerified: true,
      seedCommit: c.s._seedCommit(),
      status: 'SEEN',
      submittedAt: Date.now()
    };
    c.s.state.bankHistory.txs[fastBet.id.toLowerCase()] = { d: 'in', a: String(toMicros('2.000000')), f: 1, ts: ts() };
    c.s._txLookupCooldownUntil = Date.now() + 60_000;
    let getTxCalls = 0;
    c.s.client.getTx = async () => {
      getTxCalls += 1;
      throw new Error('getTx must not fire for fast-booked bet');
    };
    await runConfirmDirect(c.s);
    assert.equal(getTxCalls, 0);
    assert.equal(c.s.state.inbound[fastBet.id].status, 'BOOKED');
    assert.ok(c.s.state.inbound[fastBet.id].result, 'BOOKED bet always includes result');
    assert.equal(c.s._lastConfirmStats.fastBookedFromHistory, 1);

    // 2. Persistently 503-stuck ledger-scan SEEN txid (fails >= 3) persists backoff and unblocks same sender's newer SEEN bet.
    c.s._txLookupCooldownUntil = 0;
    const stuck = makeBet(c.mock, c.player2, c.bank.address, '1.000000', 1, 'stuck503');
    const newer = makeBet(c.mock, c.player2, c.bank.address, '1.000000', c.mock.nextNonce(c.player2.address), 'newerok');
    c.mock.directSubmit(newer.body);
    c.mock.finalizeAll();
    const realGetTx = MinepoaClient.prototype.getTx.bind(c.s.client);
    c.s.state.inbound[stuck.id] = {
      txid: stuck.id,
      seq: 2,
      action: 'BET',
      from: c.player2.address,
      amountPoa: '1.000000',
      memo: stuck.body.memo,
      discoveredBy: 'ledger-scan',
      status: 'SEEN',
      submittedAt: Date.now(),
      seenLookupFails: 3,
      seenLastCheckAt: Date.now(),
      seenNextCheckAt: Date.now() + 300_000
    };
    c.s.state.inbound[newer.id] = {
      txid: newer.id,
      seq: 3,
      action: 'BET',
      from: c.player2.address,
      amountPoa: '1.000000',
      memo: newer.body.memo,
      discoveredBy: 'ledger-scan',
      status: 'SEEN',
      submittedAt: Date.now()
    };
    c.s.client.getTx = async (id, opts) => {
      if (id === stuck.id) throw new BusyError('minepoa /api/explorer/tx -> HTTP 503 busy: origin busy', { retryAfterMs: 60_000, scope: `tx:${id}` });
      return realGetTx(id, opts);
    };
    c.s.client.receiptLookup = async () => ({ state: 'known', receipt: { status: 'pending' } });
    // Clear in-memory retryMap to verify persisted seenLookupFails / seenNextCheckAt survive cold starts.
    c.s._inboundRetry.clear();
    await runConfirmDirect(c.s);
    assert.equal(c.s.state.inbound[newer.id].status, 'BOOKED', 'newer SEEN bet unblocks behind persistently stuck 503 txid');
    assert.equal(c.s.state.inbound[stuck.id].status, 'SEEN');
    assert.ok(c.s.state.inbound[stuck.id].seenLookupFails >= 4, 'exponential backoff fail counter persisted on record');

    // 3. Outside 429 cooldown, rotating receipt sweep retires backed-off too_old / edge_drained_stale / bad_nonce BROADCAST rows.
    const codes = ['too_old', 'edge_drained_stale', 'bad_nonce'];
    const rejBets = codes.map((code, i) => {
      const b = makeBet(c.mock, c.player, c.bank.address, '1.000000', 50 + i, `sweep-${code}`);
      c.s.state.inbound[b.id] = {
        txid: b.id,
        seq: 10 + i,
        action: 'BET',
        from: c.player.address,
        amountPoa: '1.000000',
        status: 'BROADCAST',
        submittedAt: Date.now() - 2 * 60 * 60 * 1000 // stale & placed into getTx retry backoff
      };
      c.s._inboundRetry.set(b.id, { lastCheckAt: Date.now(), nextCheckAt: Date.now() + 600_000, fails: 2 });
      return { b, code };
    });
    const codeById = new Map(rejBets.map(({ b, code }) => [b.id, code]));
    delete c.s.state.inbound[stuck.id];
    c.s._txLookupCooldownUntil = 0;
    c.s.client.getTx = async () => {
      throw new Error('getTx should not be called for backed-off stale rows');
    };
    c.s.client.receiptLookup = async (id) => ({
      state: 'rejected',
      receipt: { txid: id, status: 'rejected', code: codeById.get(id), error: codeById.get(id) }
    });
    await runConfirmDirect(c.s);
    for (const { b, code } of rejBets) {
      assert.equal(c.s.state.inbound[b.id].status, 'FAILED', `${code} BROADCAST retired via non-cooldown receipt sweep`);
      assert.equal(c.s.state.inbound[b.id].rejectedCode, code);
    }
    assert.equal(c.s._lastConfirmStats.receiptRejectedPruned, 3);
  } finally {
    await c.close();
  }
});

test('failed inbound memo lookup keeps ledgerIndexComplete true, outbound _listedFinal skips getTx, and paused /api/txs latches 10 min', async () => {
  const c = await setup('out-freeze');
  try {
    c.s.stop();
    await c.s.idle();

    // Inject an unknown inbound transfer whose getMemo throws 503 — outbound ledgerIndexComplete must remain true.
    const unknownIn = makeBet(c.mock, c.player, c.bank.address, '1.000000', c.mock.nextNonce(c.player.address), 'mystery');
    c.mock.directSubmit(unknownIn.body);
    c.mock.finalizeAll();
    const realGetAddress = c.s.client.getAddress.bind(c.s.client);
    c.s.client.getAddress = async (addr) => {
      const row = await realGetAddress(addr);
      row.txs = row.txs.map((t) => (t.id === unknownIn.id ? { ...t, memoKnown: false, memo: undefined } : t));
      return row;
    };
    c.s.client.getMemo = async (id) => {
      if (id === unknownIn.id) throw new BusyError('origin busy', { retryAfterMs: 30_000, scope: `tx:${id}` });
      return '';
    };
    await c.s.writer.refresh();
    c.s._leaderToken = c.s.writer.lease.token;
    c.s._tickErrors = [];
    const scanRow = await c.s._scanBank();
    assert.ok(scanRow);
    assert.equal(c.s.ledgerIndexComplete, true, 'inbound memo 503 must not freeze outbound payout indexing');
    assert.equal(c.s.inboundIndexComplete, false);

    // Finalized outbound tx present in state.ledgerOut confirms via ledger-history without calling getTx().
    const outTxid = 'f'.repeat(64);
    c.s.state.ledgerOut[outTxid] = { ord: 'aabbccddeeff', to: c.player.address, amountPoa: '1.500000', memo: 'DICE1:WIN:test', final: true, ts: ts() };
    c.s.state.outbound['aabbccddeeff001122334455'] = {
      orderId: 'aabbccddeeff001122334455',
      seq: 1,
      kind: 'BET_WIN_PAYOUT',
      to: c.player.address,
      amountPoa: '1.500000',
      status: 'SENT',
      txid: outTxid,
      nonce: 1,
      sentAt: Date.now()
    };
    let outGetTx = 0;
    c.s.client.getTx = async () => {
      outGetTx += 1;
      throw new Error('should confirm via _listedFinal before calling getTx');
    };
    await c.s._processOutbound(scanRow);
    assert.equal(outGetTx, 0);
    assert.equal(c.s.state.outbound['aabbccddeeff001122334455'].status, 'CONFIRMED');
    assert.equal(c.s.state.outbound['aabbccddeeff001122334455'].confirmedVia, 'ledger-history');

    // Paused /api/txs latches txs cooldown beyond the default 60s busyMaxMs (default 10 min).
    const cl = new MinepoaClient({
      nodeUrl: 'http://node.invalid',
      retries: 1,
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname === '/api/txs') return new Response(JSON.stringify({ error: 'This endpoint is temporarily paused.' }), { status: 503 });
        return new Response(JSON.stringify({ txs: [{ id: 'a'.repeat(64), ts: 1 }, { id: 'b'.repeat(64), ts: 2 }] }), { status: 200 });
      }
    });
    await cl.getTipParents();
    const busy = cl.busy('txs');
    assert.ok(busy && busy.retryAfterMs > 5 * 60 * 1000, `expected extended paused /api/txs cooldown, got ${busy?.retryAfterMs}`);
  } finally {
    await c.close();
  }
});

test('atomic BOOKED+result guard, startup dice_audit_solvency PENDING_CHAIN_CHECK status, and singular kelly_cap text', async () => {
  const c = await setup('atomic-audit');
  try {
    c.s.stop();
    await c.s.idle();
    // _inboundView never reports CONFIRMED for an uncompacted BOOKED BET with missing result.
    const orphanId = '9'.repeat(64);
    const view = c.s._inboundView({
      txid: orphanId,
      action: 'BET',
      from: c.player.address,
      amountPoa: '1.000000',
      status: 'BOOKED',
      result: null,
      error: null
    });
    assert.equal(view.status, 'SETTLING');

    // Startup dice_audit_solvency surfaces invariantsOk=true and status='PENDING_CHAIN_CHECK' when reconcile is PENDING.
    const mcp = new McpHandler({
      engine: c.app.engine,
      watcher: {
        settlement: {
          reconcile: { status: 'PENDING' },
          auditAgainstChain: async () => {
            throw new Error('Could not read a trustworthy bank balance from minepoa right now');
          }
        }
      }
    });
    const audit = await mcp._callTool('dice_audit_solvency', {});
    assert.equal(audit.ok, false);
    assert.equal(audit.invariantsOk, true);
    assert.equal(audit.status, 'PENDING_CHAIN_CHECK');
    assert.equal(audit.chain.status, 'PENDING');

    // Singular 1-roll kelly_cap wording omits plural "the rest of the batch".
    const q1 = quoteBatch(c.app.engine, { count: 1, amountPoa: '50.000000', targetBps: 4950, direction: 'under' });
    assert.equal(q1.valid, false);
    assert.equal(q1.code, 'kelly_cap');
    assert.match(q1.reason, /Max wager for 1 roll\b/);
    assert.doesNotMatch(q1.reason, /rest of the batch/);
  } finally {
    await c.close();
  }
});

test('uniqueKeysPlayed persists beyond betHistory retention, includes pending inbound keys on /api/state, and Watch Live markup is present', async () => {
  const engine = new BankrollEngine({ initialBootstrapPoa: '1000.000000' });
  const a1 = genKeypair().address;
  const a2 = genKeypair().address;
  const play = (addr, i) => {
    const id = i.toString(16).padStart(64, '0');
    engine.lockBetCollateral({ betTxid: id, address: addr, amountPoa: '1.000000', targetBps: 4950, direction: 'under', clientSeed: `k${i}` });
    engine.settleBet(id);
  };
  play(a1, 1);
  play(a1, 2);
  play(a2, 3);
  assert.equal(engine.getStateSummary().stats.uniqueKeysPlayed, 2);

  // Survives serialize/restore even when betHistory is truncated.
  const snap = engine.serializeState();
  snap.betHistory = [];
  snap.processedTxids = [];
  const restored = new BankrollEngine();
  restored.restoreState(snap);
  assert.equal(restored.getStateSummary().stats.uniqueKeysPlayed, 2);

  // /api/state includes active inbound BET sender in uniqueKeysPlayed and liveActivity.
  const c = await setup('keys-ui');
  try {
    c.s.stop();
    await c.s.idle();
    const pendingWallet = genKeypair();
    const pendingBet = makeBet(c.mock, pendingWallet, c.bank.address, '3.000000', 1, 'live1');
    c.s.state.inbound[pendingBet.id] = {
      txid: pendingBet.id,
      seq: 99,
      action: 'BET',
      from: pendingWallet.address,
      amountPoa: '3.000000',
      memo: pendingBet.body.memo,
      status: 'SEEN',
      submittedAt: Date.now()
    };
    const st = await fetch(`${c.url}/api/state`).then((r) => r.json());
    assert.equal(st.stats.uniqueKeysPlayed, 1);
    assert.equal(st.stats.keysPlayed, 1);
    assert.equal(st.stats.pendingKeysCount, 1);
    assert.equal(st.liveActivity.latestInbound.txid, pendingBet.id);
    assert.equal(st.liveActivity.latestInbound.direction, 'under');
    assert.equal(st.liveActivity.latestInbound.targetBps, 4950);
  } finally {
    await c.close();
  }

  // Watch Live banner, clean overlay, top-right close X button, spinning dice cube, and keys played element are present.
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const id of ['statKeysPlayed', 'watchLiveBanner', 'bannerKeysPlayed', 'btnWatchLive', 'watchLiveView', 'btnCloseWatchLive', 'liveDiceCube', 'liveTxLink']) {
    assert.ok(html.includes(`id="${id}"`), `expected id="${id}" in public/index.html`);
  }
});
