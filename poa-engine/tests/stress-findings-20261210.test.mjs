// @ts-nocheck
/**
 * Regression tests for live findings from the 1-hour all-odds stress test (2026-12-10):
 *  1. Async receipt rejections (status="rejected", e.g. code="bad_nonce") immediately mark
 *     BROADCAST bets FAILED and release locked bankroll coverage, fail closed for SEEN /
 *     bankHistory / POAScan-found txs, and are pruned via /api/receipt during active 429 cooldowns.
 *  2. Tier 1 SEEN senders backed off on 503 "origin busy" defer behind ready SEEN senders (and
 *     rotate across cold-started leases when > 8 senders are waiting) while keeping per-sender FIFO.
 *  3. chainContext() uses shared.onChainBankBalancePoa when local lastBankBalance is empty and
 *     returns chain_down (never fabricated bankMicros: 0n / chain_bank_insufficient) when neither exists.
 *  4. MinepoaClient keeps /api/explorer/txs in its own busy scope independent of /api/explorer/address
 *     and latches busy when /api/txs returns HTTP 503 "temporarily paused" without retry_after_seconds.
 *  5. MCP tools/call error JSON preserves structured err.code and boolean err.retryable.
 *  6. wallet-balance watchTx() reports status="rejected" receipts with an error payload as failed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiceServer } from '../src/server.mjs';
import { createMemoryStore } from '../src/settlement-store.mjs';
import { BusyError, MinepoaClient } from '../src/minepoa-client.mjs';
import { McpHandler } from '../src/mcp-server.mjs';
import { BankrollEngine } from '../src/bankroll-engine.mjs';
import { buildSignedTransfer, formatDiceMemo, genKeypair, toMicros } from '../src/crypto-poa.mjs';
import { makeChecker as makeWalletChecker } from '../src/wallet-balance.mjs';
import { startMockMinepoa } from './helpers/mock-minepoa.mjs';

const ts = () => Math.floor(Date.now() / 1000);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-${tag}-`));

async function setup(tag, extraOpts = {}) {
  const mock = await startMockMinepoa();
  const bank = genKeypair();
  const lp = genKeypair();
  const player = genKeypair();
  const player2 = genKeypair();
  mock.setBalance(lp.address, '5000.000000');
  mock.setBalance(player.address, '500.000000');
  mock.setBalance(player2.address, '500.000000');
  const store = createMemoryStore();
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

async function runConfirmDirect(s) {
  await s.writer.refresh();
  s._leaderToken = s.writer.lease.token;
  s._tickErrors = [];
  await s._confirmInbound();
}

test('receipt status="rejected" (bad_nonce) immediately fails fresh BROADCAST and frees coverage, while failing closed for SEEN / bankHistory / POAScan', async () => {
  const c = await setup('rcpt-rej');
  try {
    c.s.stop();
    await c.s.idle();
    await c.s.writer.refresh();
    c.s._leaderToken = c.s.writer.lease.token;
    await c.s._scanBank();

    const covBefore = await c.s.betCoverage(toMicros('1.000000'));
    assert.equal(covBefore.ok, true);

    const b1 = makeBet(c.mock, c.player, c.bank.address, '5.000000', 10, 'rej1');
    const b2 = makeBet(c.mock, c.player, c.bank.address, '5.000000', 11, 'rej2');
    const locked = toMicros('10.000000');
    await c.s.reserveBetCoverage(b1.id, locked);
    await c.s.reserveBetCoverage(b2.id, locked);
    c.s.state.inbound[b1.id] = {
      txid: b1.id,
      seq: 10,
      action: 'BET',
      from: c.player.address,
      amountPoa: '5.000000',
      nonce: 10,
      status: 'BROADCAST',
      submittedAt: Date.now(), // brand new, far inside 30-min inboundExpireMs
      coverage: { key: b1.id, micros: String(locked) }
    };
    c.s.state.inbound[b2.id] = {
      txid: b2.id,
      seq: 11,
      action: 'BET',
      from: c.player.address,
      amountPoa: '5.000000',
      nonce: 11,
      status: 'BROADCAST',
      submittedAt: Date.now(),
      coverage: { key: b2.id, micros: String(locked) }
    };

    const covLocked = await c.s.betCoverage(toMicros('1.000000'));
    assert.equal(covBefore.freeMicros - covLocked.freeMicros, locked * 2n, 'both bets reserve coverage');

    c.s.client.getTx = async (id) => {
      throw new BusyError(`minepoa /api/explorer/tx/${id} -> HTTP 503 busy: origin busy`, { retryAfterMs: 60_000, scope: `tx:${id}` });
    };
    c.s.client.receiptLookup = async (id) => ({
      state: 'rejected',
      receipt: {
        txid: id,
        status: 'rejected',
        code: 'bad_nonce',
        error: 'bad nonce 10 (expected 1)',
        next_nonce: 1
      }
    });

    await runConfirmDirect(c.s);
    for (const b of [b1, b2]) {
      const rec = c.s.state.inbound[b.id];
      assert.equal(rec.status, 'FAILED', 'fresh receipt-rejected bet fails immediately without 30-min wait');
      assert.equal(rec.rejectedCode, 'bad_nonce');
      assert.equal(rec.nextNonce, 1);
      assert.match(rec.error, /bad nonce 10/i);
    }
    assert.equal(c.s._lastConfirmStats.failed, 2);
    const covAfter = await c.s.betCoverage(toMicros('1.000000'));
    assert.equal(covAfter.freeMicros, covBefore.freeMicros, 'locked bankroll coverage released immediately');

    // Fail-closed: SEEN bet, bankHistory-present BROADCAST, and POAScan-found BROADCAST must NOT fail on rejected receipt.
    const seenBet = makeBet(c.mock, c.player2, c.bank.address, '1.000000', 1, 'keep-seen');
    const histBet = makeBet(c.mock, c.player2, c.bank.address, '1.000000', 2, 'keep-hist');
    const ixBet = makeBet(c.mock, c.player2, c.bank.address, '1.000000', 3, 'keep-ix');
    c.s.state.inbound[seenBet.id] = { txid: seenBet.id, seq: 20, action: 'BET', from: c.player2.address, amountPoa: '1.000000', status: 'SEEN', submittedAt: Date.now() };
    c.s.state.inbound[histBet.id] = { txid: histBet.id, seq: 21, action: 'BET', from: c.player2.address, amountPoa: '1.000000', status: 'BROADCAST', submittedAt: Date.now() };
    c.s.state.bankHistory.txs[histBet.id.toLowerCase()] = { d: 'in', a: '1000000', f: 1, ts: ts() };
    c.s.state.inbound[ixBet.id] = { txid: ixBet.id, seq: 22, action: 'BET', from: c.player.address, amountPoa: '1.000000', status: 'BROADCAST', submittedAt: Date.now() };
    c.s.indexer = { name: 'POAScan', lookupTx: async (id) => ({ found: id === ixBet.id }) };

    await runConfirmDirect(c.s);
    assert.equal(c.s.state.inbound[seenBet.id].status, 'SEEN');
    assert.equal(c.s.state.inbound[histBet.id].status, 'SEEN');
    assert.equal(c.s.state.inbound[ixBet.id].status, 'BROADCAST');

    // Cooldown sweep: a pass starting inside an active 429 cooldown makes 0 getTx() calls yet prunes rejected BROADCAST rows.
    c.s.indexer = null;
    const coolRej = makeBet(c.mock, c.player, c.bank.address, '2.000000', 12, 'cool-rej');
    const coolPend = makeBet(c.mock, c.player, c.bank.address, '2.000000', 13, 'cool-pend');
    c.s.state.inbound[coolRej.id] = { txid: coolRej.id, seq: 30, action: 'BET', from: c.player.address, amountPoa: '2.000000', status: 'BROADCAST', submittedAt: Date.now() };
    c.s.state.inbound[coolPend.id] = { txid: coolPend.id, seq: 31, action: 'BET', from: c.player.address, amountPoa: '2.000000', status: 'BROADCAST', submittedAt: Date.now() };
    delete c.s.state.inbound[ixBet.id];
    let getTxCount = 0;
    c.s.client.getTx = async () => {
      getTxCount += 1;
      throw new Error('should not call getTx during active cooldown');
    };
    c.s.client.receiptLookup = async (id) =>
      id === coolRej.id
        ? { state: 'rejected', receipt: { txid: id, status: 'rejected', code: 'bad_nonce', error: 'bad nonce 12 (expected 1)', next_nonce: 1 } }
        : { state: 'known', receipt: { txid: id, status: 'pending' } };
    c.s._txLookupCooldownUntil = Date.now() + 60_000;
    await runConfirmDirect(c.s);
    assert.equal(getTxCount, 0, 'zero getTx calls fire while starting inside 429 cooldown');
    assert.equal(c.s.state.inbound[coolRej.id].status, 'FAILED', 'rejected BROADCAST cleared via receipt sweep during 429 cooldown');
    assert.equal(c.s.state.inbound[coolPend.id].status, 'BROADCAST', 'pending BROADCAST stays open');
    assert.equal(c.s._lastConfirmStats.receiptRejectedPruned, 1);
  } finally {
    await c.close();
  }
});

test('Tier 1 SEEN defers 503-backed-off senders behind ready senders while preserving per-sender seq order, and rotates cold-start >8 senders', async () => {
  const c = await setup('seen-rotate');
  try {
    c.s.stop();
    await c.s.idle();
    const a1 = makeBet(c.mock, c.player, c.bank.address, '1.000000', 1, 'a1');
    const a2 = makeBet(c.mock, c.player, c.bank.address, '1.000000', 2, 'a2');
    const b1 = makeBet(c.mock, c.player2, c.bank.address, '1.000000', 1, 'b1');
    c.s.state.inbound[a1.id] = { txid: a1.id, seq: 1, action: 'BET', from: c.player.address, amountPoa: '1.000000', status: 'SEEN', submittedAt: Date.now() };
    c.s.state.inbound[a2.id] = { txid: a2.id, seq: 2, action: 'BET', from: c.player.address, amountPoa: '1.000000', status: 'SEEN', submittedAt: Date.now() };
    c.s.state.inbound[b1.id] = { txid: b1.id, seq: 3, action: 'BET', from: c.player2.address, amountPoa: '1.000000', status: 'SEEN', submittedAt: Date.now() };

    const order1 = [];
    c.s.client.getTx = async (id) => {
      order1.push(id);
      if (id === a1.id) throw new BusyError('minepoa /api/explorer/tx -> HTTP 503 busy: origin busy', { retryAfterMs: 60_000, scope: `tx:${id}` });
      throw new BusyError('minepoa /api/explorer/tx -> HTTP 429 busy: tx-lookup rate limit: 30/min per IP', { retryAfterMs: 60_000, scope: `tx:${id}` });
    };
    c.s.client.receiptLookup = async () => ({ state: 'unavailable', error: 'busy', busy: true });

    await runConfirmDirect(c.s);
    assert.deepEqual(order1, [a1.id, b1.id], 'a2 is skipped behind blocked a1 while b1 is attempted');

    // Clear 429 cooldown (a1 stays inside its 60s per-tx SEEN retry window): pass 2 must put ready b1 BEFORE deferred a1.
    c.s._txLookupCooldownUntil = 0;
    const order2 = [];
    c.s.client.getTx = async (id) => {
      order2.push(id);
      if (id === b1.id) return { id, invalid: false, atts: 0, final: false }; // still unfinalized, no throw
      throw new BusyError('minepoa /api/explorer/tx -> HTTP 503 busy: origin busy', { retryAfterMs: 60_000, scope: `tx:${id}` });
    };
    await runConfirmDirect(c.s);
    assert.deepEqual(order2, [b1.id, a1.id], 'ready sender b1 is checked ahead of 503-backed-off sender a1; a2 remains gated behind a1');

    // Cold-start rotation when > 8 distinct unchecked SEEN senders exist.
    c.s.state.inbound = {};
    c.s._inboundRetry.clear();
    c.s.rotateStaleOnBoot = true;
    const ids = [];
    for (let i = 0; i < 10; i++) {
      const w = genKeypair();
      const tx = makeBet(c.mock, w, c.bank.address, '1.000000', 1, `rot${i}`);
      c.s.state.inbound[tx.id] = { txid: tx.id, seq: i + 1, action: 'BET', from: w.address, amountPoa: '1.000000', status: 'SEEN', submittedAt: Date.now() };
      ids.push(tx.id);
    }
    const firstSeenForToken = async (tok) => {
      c.s._inboundRetry.clear();
      c.s._txLookupCooldownUntil = 0;
      await c.s.writer.refresh();
      c.s.writer.lease.token = tok;
      c.s._tickErrors = [];
      let first = null;
      c.s.client.getTx = async (id) => {
        first = id;
        throw new BusyError('minepoa /api/explorer/tx -> HTTP 429 busy: tx-lookup rate limit: 30/min per IP', { retryAfterMs: 1000, scope: `tx:${id}` });
      };
      await c.s._confirmInbound();
      return first;
    };
    const f1 = await firstSeenForToken(1);
    const f2 = await firstSeenForToken(2);
    assert.notEqual(f1, f2, `distinct cold-start lease tokens rotate >8 SEEN senders (${f1} vs ${f2})`);
  } finally {
    await c.close();
  }
});

test('chainContext never fabricates bankMicros=0n on cold explorer failure and falls back to shared.onChainBankBalancePoa when available', async () => {
  let failExplorer = false;
  let c;
  c = await setup('ctx-bal', {
    chainFetch: async (address) => {
      if (failExplorer) throw new Error('origin busy');
      return c.s.client.getAddress(address);
    }
  });
  try {
    c.s.stop();
    await c.s.idle();
    failExplorer = true;
    c.s.lastBankBalance = null;
    c.s.shared = {
      holder: 'other',
      at: Date.now(),
      goodAt: Date.now(),
      lastGoodTick: Date.now(),
      trading: 'OPEN',
      reconcile: { status: 'OK' },
      onChainBankBalancePoa: null,
      coverage: { known: true, limitMicros: String(toMicros('1000.000000')) }
    };
    c.s._sharedReadAt = Date.now();
    const rCold = await fetch(`${c.url}/api/quote/batch?count=1&amount_poa=1&target_bps=4950&direction=under`).then((r) => r.json());
    assert.equal(rCold.valid, false);
    assert.notEqual(rCold.code, 'chain_bank_insufficient', `must not fabricate 0.000000 POA: ${JSON.stringify(rCold)}`);
    assert.equal(rCold.code, 'chain_down');

    // Populating shared.onChainBankBalancePoa allows degraded quote validation without fabricating 0n.
    c.s.shared.onChainBankBalancePoa = '1000.000000';
    c.s._sharedReadAt = Date.now();
    const rShared = await fetch(`${c.url}/api/quote/batch?count=1&amount_poa=1&target_bps=4950&direction=under`).then((r) => r.json());
    assert.equal(rShared.valid, true, `expected valid degraded quote using shared balance: ${JSON.stringify(rShared)}`);
  } finally {
    await c.close();
  }
});

test('MinepoaClient isolates /api/explorer/txs busy scope from /api/explorer/address and latches paused /api/txs 503', async () => {
  assert.equal(MinepoaClient.busyScope('/api/explorer/txs?limit=20'), 'explorer-txs');
  assert.equal(MinepoaClient.busyScope('/api/explorer/address/poa1abc'), 'read');
  let txsCalls = 0;
  let explorerTxsCalls = 0;
  const cl = new MinepoaClient({
    nodeUrl: 'http://node.invalid',
    retryBaseMs: 1,
    retries: 2,
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname.startsWith('/api/explorer/address/')) {
        return new Response(JSON.stringify({ error: 'origin busy', retry_after_seconds: 60 }), { status: 503 });
      }
      if (u.pathname === '/api/txs') {
        txsCalls += 1;
        return new Response(JSON.stringify({ error: 'This endpoint is temporarily paused.' }), { status: 503 });
      }
      if (u.pathname === '/api/explorer/txs') {
        explorerTxsCalls += 1;
        return new Response(JSON.stringify({ txs: [{ id: 'a'.repeat(64), ts: 1 }, { id: 'b'.repeat(64), ts: 2 }] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }
  });
  await assert.rejects(cl.getAddress('poa1abc'), (e) => e instanceof BusyError);
  assert.ok(cl.busy('read'), 'address 503 marks read scope busy');
  assert.equal(cl.busy('explorer-txs'), null, 'explorer-txs scope remains unaffected');

  const tips1 = await cl.getTipParents();
  assert.deepEqual(tips1, ['a'.repeat(64), 'b'.repeat(64)]);
  assert.equal(txsCalls, 1, 'paused /api/txs stops immediately without retrying');
  assert.ok(cl.busy('txs'), 'paused /api/txs latches txs busy cooldown');

  const tips2 = await cl.getTipParents();
  assert.deepEqual(tips2, ['a'.repeat(64), 'b'.repeat(64)]);
  assert.equal(txsCalls, 1, 'subsequent getTipParents skips paused /api/txs inside cooldown');
  assert.equal(explorerTxsCalls, 2);
});

test('MCP tools/call error JSON preserves err.code and boolean err.retryable', async () => {
  const engine = new BankrollEngine();
  const mcp = new McpHandler({ engine });
  mcp.callTool = async () => {
    throw Object.assign(new Error('The bank free funds cannot cover this payout.'), { code: 'BANK_INSUFFICIENT', retryable: true });
  };
  const resp = await mcp.handleRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dice_quote_bet', arguments: { amount_poa: '5.000000', target_bps: 4950, direction: 'under' } }
  });
  assert.equal(resp.result.isError, true);
  const payload = JSON.parse(resp.result.content[0].text);
  assert.equal(payload.code, 'BANK_INSUFFICIENT');
  assert.equal(payload.retryable, true);
  assert.match(payload.error, /free funds/i);
});

test('wallet-balance watchTx surfaces rejected receipt payloads that include an error string as failed', async () => {
  const id = 'c'.repeat(64);
  const checker = makeWalletChecker({
    node: 'http://node.invalid',
    fetch: async (url) => {
      if (url.includes('/api/receipt/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ txid: id, status: 'rejected', code: 'bad_nonce', error: 'bad nonce 378 (expected 374)' })
        };
      }
      return { ok: false, status: 503, json: async () => ({ error: 'origin busy' }) };
    }
  });
  const res = await checker.watchTx(id);
  assert.equal(res.state, 'failed');
  assert.equal(res.receiptStatus, 'rejected');
  assert.equal(res.reason, 'bad nonce 378 (expected 374)');
});
