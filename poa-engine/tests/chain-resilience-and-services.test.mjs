// @ts-nocheck
/**
 * Unit & integration coverage for PoA v0.160+ chain resilience:
 *  - LedgerProbe stays OK when /api/txs is 503 paused and /api/explorer/txs times out,
 *    as long as canonical /chain/poa-mainnet-1/api/status (or /api/status) or POAScan
 *    fast index + /api/submit (or /chain/poa-mainnet-1/api/submit) are healthy
 *  - LedgerProbe still fails closed (UNAVAILABLE) on hard 401/403 maintenance or broken /api/submit
 *  - MinepoaClient prefers canonical /chain/poa-mainnet-1/api/account for nextNonce, falls back
 *    to live /api/account + POAScan /api/v1/address/:addr/txs when /api/explorer/address is 503 busy,
 *    falls back to POAScan for getTx / getRecentTransfers / getTipParents, prefers rich
 *    /chain/poa-mainnet-1/api/receipt, and fails over submitTx to /chain/poa-mainnet-1/api/submit
 *  - fetchExplorerAddress & walletBalance use fast live /api/account on mainnet when explorer is 503 busy
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { LedgerProbe } from '../src/ledger-probe.mjs';
import { MinepoaClient } from '../src/minepoa-client.mjs';
import { PoaScanClient } from '../src/poascan-client.mjs';
import { fetchExplorerAddress, playerSpendableMicros } from '../src/chain-feed.mjs';
import { makeChecker } from '../src/wallet-balance.mjs';
import { buildSignedTransfer, genKeypair } from '../src/crypto-poa.mjs';
import { ChainSettlement } from '../src/chain-settlement.mjs';
import { isCheckpointFinalReceipt } from '../src/settlement/outbound-dispatcher.mjs';
import { BankrollEngine } from '../src/bankroll-engine.mjs';
import { createMemoryStore } from '../src/settlement-store.mjs';
import { BankWriter } from '../src/bank-writer.mjs';

const jsonRes = (status, body) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });

const BANK = 'poa1Cb7xuTy5QhCXvg65noJSxTebgkWwyVDTN9eqgM9h2xnd';
const TX1 = 'a'.repeat(64);
const TX2 = 'b'.repeat(64);

test('LedgerProbe stays OK when /api/txs is 503 paused and /api/explorer/txs times out, matching poadomains.link and poascan.io', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    const u = new URL(url);
    if (u.hostname === 'minepoa.com') {
      if (u.pathname === '/api/txs') return jsonRes(503, { error: 'This endpoint is temporarily paused.' });
      if (u.pathname === '/api/explorer/txs') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      if (u.pathname === '/chain/poa-mainnet-1/api/status') {
        return jsonRes(200, {
          chain_id: 'poa-mainnet-1',
          K: 5,
          checkpoint: { height: 3483224, cutoff_ts: 1797547381 },
          epochs_closed: 215
        });
      }
      if (u.pathname === '/api/submit') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      if (u.pathname === '/chain/poa-mainnet-1/api/submit') return jsonRes(400, { error: 'bad tx type' });
    }
    if (u.hostname === 'poascan.io' && u.pathname === '/api/health') {
      return jsonRes(200, { ok: true, state: 'OK', chain: 'Live' });
    }
    if (u.hostname === 'poadomains.link' && u.pathname === '/v1/network-status') {
      return jsonRes(200, { level: 'online', label: 'Online', hold: false });
    }
    return jsonRes(404, { error: 'not found' });
  };

  const probe = new LedgerProbe({
    nodeUrl: 'https://minepoa.com',
    poascanUrl: 'https://poascan.io',
    poadomainsUrl: 'https://poadomains.link',
    fetchImpl,
    timeoutMs: 3000,
    txsTimeoutMs: 1000
  });
  const hold = await probe.probe();
  assert.equal(hold, null, 'chain must NOT be marked down when /chain/poa-mainnet-1/api/status and /chain/poa-mainnet-1/api/submit are live');
  assert.equal(probe.status, 'OK');
  assert.equal(probe.lastChecks.txs.ok, true);
  assert.equal(probe.lastChecks.txs.name, '/chain/poa-mainnet-1/api/status');
  assert.equal(probe.lastChecks.txs.checkpointHeight, 3483224);
  assert.equal(probe.lastChecks.submit.ok, true);
  assert.equal(probe.lastChecks.submit.name, '/chain/poa-mainnet-1/api/submit');

  // Second probe remembers the chain-scoped submit route and skips stalled root /api/submit
  seen.length = 0;
  await probe.probe();
  assert.equal(probe.status, 'OK');
  assert.ok(seen.includes('https://minepoa.com/chain/poa-mainnet-1/api/submit?dry=1'));
  assert.ok(!seen.includes('https://minepoa.com/api/submit?dry=1'), 'cooled-down root /api/submit skipped while chain route healthy');

  // External services snapshot populates asynchronously without blocking probe
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(probe.view().services?.minepoa?.ok, true);
  assert.equal(probe.view().services?.poascan?.ok, true);
  assert.equal(probe.view().services?.poadomains?.ok, true);
});

test('LedgerProbe falls back to POAScan /api/v1/txs when minepoa status and explorer are transiently slow but submit works', async () => {
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.hostname === 'minepoa.com') {
      if (u.pathname === '/api/txs') return jsonRes(503, { error: 'temporarily paused' });
      if (u.pathname === '/api/explorer/txs') return jsonRes(503, { error: 'origin busy' });
      if (u.pathname.endsWith('/api/status')) return jsonRes(503, { error: 'warming' });
      if (u.pathname.endsWith('/api/submit')) return jsonRes(400, { error: 'bad tx type' });
    }
    if (u.hostname === 'poascan.io' && u.pathname === '/api/v1/txs') {
      return jsonRes(200, [{ id: TX1, ts: 100 }, { id: TX2, ts: 101 }]);
    }
    return jsonRes(404, {});
  };
  const probe = new LedgerProbe({
    nodeUrl: 'https://minepoa.com',
    poascanUrl: 'https://poascan.io',
    poadomainsUrl: '',
    fetchImpl
  });
  await probe.probe();
  assert.equal(probe.status, 'OK');
  assert.equal(probe.lastChecks.txs.name, 'poascan /api/v1/txs');
  assert.equal(probe.lastChecks.txs.ok, true);
});

test('MinepoaClient uses fast /chain/.../api/account, POAScan fallbacks, rich chain receipts, and chain submit failover', async () => {
  const player = genKeypair().address;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${url}`);
    const u = new URL(url);
    if (u.hostname === 'minepoa.com') {
      if (u.pathname === `/chain/poa-mainnet-1/api/account/${BANK}`) {
        return jsonRes(200, {
          addr: BANK,
          balance: '33657.143429',
          spendable: '33657.143429',
          locked: '0.000000',
          next_nonce: 335,
          epoch: 215,
          as_of: 'live'
        });
      }
      if (u.pathname === `/api/explorer/address/${BANK}`) {
        return jsonRes(503, { error: 'origin busy — capacity reserved for mining/grading', retry_after_seconds: 60 });
      }
      if (u.pathname === `/api/explorer/tx/${TX1}`) {
        return jsonRes(503, { error: 'origin busy', retry_after_seconds: 60 });
      }
      if (u.pathname === '/api/txs') return jsonRes(503, { error: 'This endpoint is temporarily paused.' });
      if (u.pathname === '/api/explorer/txs') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      if (u.pathname === `/chain/poa-mainnet-1/api/receipt/${TX1}`) {
        return jsonRes(200, {
          txid: TX1,
          status: 'included',
          from: player,
          type: 'transfer',
          valid_in_open_window: true,
          checkpoint_covered: false,
          next_nonce: 717
        });
      }
      if (u.pathname === '/api/submit') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      if (u.pathname === '/chain/poa-mainnet-1/api/submit') return jsonRes(202, { ok: true, id: TX1, queued: true });
    }
    if (u.hostname === 'poascan.io') {
      if (u.pathname === `/api/v1/address/${BANK}/txs`) {
        return jsonRes(200, {
          address: BANK,
          txs: [
            { id: TX1, type: 'transfer', from_addr: player, to_addr: BANK, amount: '5000.000000', memo: 'DICE1:LP_ADD', final: 1, atts: 8, ts: 1797553415 }
          ],
          next_cursor: null
        });
      }
      if (u.pathname === `/api/v1/tx/${TX1}`) {
        return jsonRes(200, {
          id: TX1,
          found: true,
          from_addr: player,
          to_addr: BANK,
          amount: '5000.000000',
          memo: 'DICE1:LP_ADD',
          final: 1,
          atts: 8,
          body: { nonce: 716 }
        });
      }
      if (u.pathname === '/api/v1/txs') {
        return jsonRes(200, [
          { id: TX2, type: 'transfer', from_addr: player, to_addr: BANK, amount: '1.000000', memo: 'DICE1:BET:under:4950:s', final: 1, atts: 8, ts: 200 },
          { id: TX1, type: 'transfer', from_addr: player, to_addr: BANK, amount: '5000.000000', memo: 'DICE1:LP_ADD', final: 1, atts: 8, ts: 100 }
        ]);
      }
    }
    return jsonRes(404, { error: 'not found' });
  };

  const poascan = new PoaScanClient({ baseUrl: 'https://poascan.io', fetchImpl, retries: 1, retryBaseMs: 1 });
  const client = new MinepoaClient({
    nodeUrl: 'https://minepoa.com',
    fetchImpl,
    poascanClient: poascan,
    retries: 1,
    retryBaseMs: 1
  });

  // 1. nextNonce uses fast live /chain/.../api/account
  assert.equal(await client.nextNonce(BANK), 335);

  // 2. getAddress falls back cleanly to live /api/account + POAScan transfers WITH memos
  const row = await client.getAddress(BANK);
  assert.equal(row.balance, '33657.143429');
  assert.equal(row.nextNonce, 335);
  assert.equal(row.source, 'account+poascan');
  assert.equal(row.txs.length, 1);
  assert.equal(row.txs[0].memo, 'DICE1:LP_ADD');
  assert.equal(row.txs[0].memoKnown, true);

  // 3. getTx falls back cleanly to POAScan on 503 origin busy
  const tx = await client.getTx(TX1, { isolateBusy: true });
  assert.equal(tx.id, TX1);
  assert.equal(tx.memo, 'DICE1:LP_ADD');
  assert.equal(tx.final, true);
  assert.equal(tx.source, 'poascan');

  // 4. getTipParents and getRecentTransfers fall back to POAScan fast index
  const tips = await client.getTipParents();
  assert.deepEqual(tips, [TX1, TX2]);
  const recent = await client.getRecentTransfers(20);
  assert.equal(recent.get(TX1)?.memo, 'DICE1:LP_ADD');

  // 5. receiptLookup gets rich chain-scoped receipt
  const rl = await client.receiptLookup(TX1);
  assert.equal(rl.state, 'known');
  assert.equal(rl.receipt.next_nonce, 717);
  assert.equal(rl.receipt.valid_in_open_window, true);

  // 6. submitTx fails over to /chain/poa-mainnet-1/api/submit when root /api/submit times out
  const sub = await client.submitTx({ type: 'transfer', from: BANK, to: player, amount: '1.000000', nonce: 335 });
  assert.equal(sub.ok, true);
  assert.equal(sub.id, TX1);
});

test('fetchExplorerAddress and walletBalance use fast live /api/account when minepoa explorer is 503 busy', async () => {
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.pathname === `/chain/poa-mainnet-1/api/account/${BANK}`) {
      return jsonRes(200, {
        addr: BANK,
        balance: '33657.143429',
        spendable: '33650.000000',
        locked: '7.143429',
        next_nonce: 335,
        epoch: 215,
        as_of: 'live'
      });
    }
    return jsonRes(503, { error: 'origin busy', retry_after_seconds: 60 });
  };

  const row = await fetchExplorerAddress('https://minepoa.com', BANK, fetchImpl);
  assert.equal(row.liveAccount, true);
  assert.equal(row.balance, '33650.000000');
  assert.equal(row.spendable, '33650.000000');
  assert.equal(row.nextNonce, 335);

  const spend = playerSpendableMicros({ address: BANK, row, pendingMicros: 5_000_000n });
  assert.equal(spend.spendableMicros, 33_645_000_000n);

  const checker = makeChecker({ fetch: fetchImpl, node: 'https://minepoa.com', timeoutMs: 3000 });
  const bal = await checker.check(BANK);
  assert.equal(bal.current, '33657.143429');
  assert.equal(bal.spendable, '33650.000000');
  assert.equal(bal.balanceReliable, true);
  assert.equal(bal.nextNonce, 335);
});

test('PoaScanClient.health parses 503 Partial+Live cleanly and MinepoaClient.getAddress never double-calls busy POAScan', async () => {
  let poascanAddrHits = 0;
  let explorerAddrHits = 0;
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.hostname === 'poascan.io') {
      if (u.pathname === '/api/health') {
        return jsonRes(503, { ok: false, state: 'Partial', chain: 'Live', degraded: ['tx_lookup'] });
      }
      if (u.pathname.includes('/api/v1/address/')) {
        poascanAddrHits += 1;
        return jsonRes(503, { error: 'server busy, retry shortly', code: 'busy', retry_after_s: 15 });
      }
    }
    if (u.hostname === 'minepoa.com') {
      if (u.pathname.startsWith('/api/explorer/address/')) {
        explorerAddrHits += 1;
        return jsonRes(503, { error: 'origin busy', retry_after_seconds: 60 });
      }
      if (u.pathname.includes('/api/account/')) {
        return jsonRes(200, { addr: BANK, balance: '33657.143429', spendable: '33657.143429', next_nonce: 335, as_of: 'live' });
      }
    }
    return jsonRes(404, { error: 'not found' });
  };

  const poascan = new PoaScanClient({ baseUrl: 'https://poascan.io', fetchImpl, retries: 3, retryBaseMs: 500 });
  const h = await poascan.health({ timeoutMs: 2000 });
  assert.equal(h.ok, true);
  assert.equal(h.httpStatus, 503);
  assert.equal(h.state, 'Partial');
  assert.equal(h.chain, 'Live');

  const client = new MinepoaClient({
    nodeUrl: 'https://minepoa.com',
    fetchImpl,
    poascanClient: poascan,
    retries: 1,
    retryBaseMs: 1
  });

  // First call: tries explorer once (503) + POAScan once (503, retries:1), never retries POAScan 3x or calls it twice.
  await assert.rejects(() => client.getAddress(BANK), (err) => Boolean(err?.busy));
  assert.equal(explorerAddrHits, 1);
  assert.equal(poascanAddrHits, 1);

  // Second call while both explorer and POAScan are in busy cooldown: 0 network calls, instant BusyError.
  const t0 = Date.now();
  await assert.rejects(() => client.getAddress(BANK), (err) => Boolean(err?.busy));
  assert.ok(Date.now() - t0 < 200, 'second call must fail fast while both are in busy cooldown');
  assert.equal(explorerAddrHits, 1);
  assert.equal(poascanAddrHits, 1);
  assert.ok(client.stats.busyFastFails >= 1);
});

test('outbound-dispatcher confirms SENT payout ONLY on signed-checkpoint receipt, never on plain included ghost receipt', async () => {
  assert.equal(isCheckpointFinalReceipt({ status: 'included', height: 1893 }), false);
  assert.equal(isCheckpointFinalReceipt({ status: 'included', checkpoint_covered: true, valid_in_open_window: true, source: 'ledger' }), false);
  assert.equal(isCheckpointFinalReceipt({ status: 'included', checkpoint_covered: true, valid_in_open_window: false, source: 'edge' }), false);
  assert.equal(isCheckpointFinalReceipt({ status: 'included', checkpoint_covered: true, valid_in_open_window: false, source: 'ledger' }), true);

  const bank = genKeypair();
  const player = genKeypair();
  const signedGhost = buildSignedTransfer({ wallet: bank, to: player.address, amount: '2.000000', memo: 'DICE1:WIN:test:ord=111111111111', nonce: 1, parents: [] });
  const signedCheckpointed = buildSignedTransfer({ wallet: bank, to: player.address, amount: '2.000000', memo: 'DICE1:WIN:test:ord=222222222222', nonce: 2, parents: [] });

  const receipts = new Map([
    [signedGhost.id, { txid: signedGhost.id, ts: 1794687323, status: 'included', height: 1893 }],
    [
      signedCheckpointed.id,
      {
        txid: signedCheckpointed.id,
        status: 'included',
        from: bank.address,
        type: 'transfer',
        valid_in_open_window: false,
        checkpoint_covered: true,
        source: 'ledger',
        next_nonce: 3
      }
    ]
  ]);

  const store = createMemoryStore();
  const engine = new BankrollEngine({ bankAddress: bank.address });
  const client = {
    chainId: 'poa-mainnet-1',
    explorerTxUrl: (id) => `https://minepoa.com/explorer/tx/${id}`,
    getTx: async () => {
      throw Object.assign(new Error('503 origin busy'), { busy: true, status: 503 });
    },
    getReceipt: async (id) => receipts.get(id) || null
  };
  const s = new ChainSettlement({ engine, client, bankWallet: bank, store });
  s.state.outbound['111111111111111111111111'] = {
    orderId: '111111111111111111111111',
    seq: 1,
    kind: 'BET_WIN_PAYOUT',
    to: player.address,
    amountPoa: '2.000000',
    memo: signedGhost.body.memo,
    status: 'SENT',
    txid: signedGhost.id,
    body: signedGhost.body,
    nonce: 1,
    sentAt: Date.now() - 600_000,
    attempts: 1,
    superseded: []
  };
  s.state.outbound['222222222222222222222222'] = {
    orderId: '222222222222222222222222',
    seq: 2,
    kind: 'BET_WIN_PAYOUT',
    to: player.address,
    amountPoa: '2.000000',
    memo: signedCheckpointed.body.memo,
    status: 'SENT',
    txid: signedCheckpointed.id,
    body: signedCheckpointed.body,
    nonce: 2,
    sentAt: Date.now() - 600_000,
    attempts: 1,
    superseded: []
  };
  // Prevent _reconcilePayouts from rebroadcasting
  s._reconcilePayouts = async () => {};

  await s._processOutbound(null);

  const ghost = s.state.outbound['111111111111111111111111'];
  assert.equal(ghost.status, 'SENT', 'plain included receipt without checkpoint_covered must remain SENT');
  assert.equal(ghost.receipt.height, 1893);

  const confirmed = s.state.outbound['222222222222222222222222'];
  assert.equal(confirmed.status, 'CONFIRMED', 'signed-checkpoint receipt confirms SENT payout even when explorer is 503');
  assert.equal(confirmed.confirmedVia, 'receipt-checkpoint');
  assert.equal(confirmed.receipt.checkpoint_covered, true);
  // Confirmed via receipt-checkpoint is never eligible for accidental double-repay
  assert.match(s._repayCandidate(confirmed), /receipt-checkpoint/);
});

test('nonce-anchored live /api/account unblocks _scanBank when explorer+POAScan are busy and fails closed on nonce drift or balance drop', async () => {
  const bank = genKeypair();
  let liveAcct = { address: bank.address, balance: '100.000000', spendable: '100.000000', nextNonce: 10, asOf: { height: 5000 } };
  const store = createMemoryStore();
  const engine = new BankrollEngine({ bankAddress: bank.address });
  const client = {
    chainId: 'poa-mainnet-1',
    useAccountApi: true,
    explorerTxUrl: (id) => `https://minepoa.com/explorer/tx/${id}`,
    getAddress: async () => {
      throw Object.assign(new Error('HTTP 503 busy'), { busy: true, status: 503 });
    },
    getAccount: async () => liveAcct
  };
  const s = new ChainSettlement({
    engine,
    client,
    bankWallet: bank,
    store,
    trustedBalanceMaxAgeMs: 1000,
    trustedNonceMaxAgeMs: 3600_000
  });
  s.state.bankHistory = { complete: true, completeVia: 'poascan', txs: {}, checkpoint: { finalInMicros: '0', outAllMicros: '0', count: 0 }, recentCompactedIds: [] };
  // Trusted snapshot older than trustedBalanceMaxAgeMs (30s ago) so normal _trustedRow() returns null,
  // forcing verification through live /api/account nonce anchor.
  s.state.trustedBank = {
    effectiveMicros: '100000000',
    listedOutIds: [],
    checkpointBalance: '100.000000',
    checkpoint: 4900,
    verifiedNextNonce: 10,
    at: Date.now() - 30_000
  };

  // 1. Matching next_nonce (10) & spendable >= 100 POA -> unblocked cleanly
  const rowOk = await s._scanBank();
  assert.ok(rowOk);
  assert.equal(rowOk.nonceAnchored, true);
  assert.equal(rowOk.effectiveMicros, 100_000_000n);
  assert.equal(s.lastBankBalance.source, 'live-account-nonce-anchored');

  // 2. Fail closed if bank next_nonce advanced by +1 (an outflow occurred on-chain!)
  liveAcct = { address: bank.address, balance: '100.000000', spendable: '100.000000', nextNonce: 11, asOf: { height: 5001 } };
  const rowNonceDrift = await s._scanBank();
  assert.equal(rowNonceDrift, null, 'must fail closed when live next_nonce advances');

  // 3. Fail closed if spendable balance dropped by even 1 micro below verified effectiveMicros
  liveAcct = { address: bank.address, balance: '99.999999', spendable: '99.999999', nextNonce: 10, asOf: { height: 5002 } };
  const rowBalDrop = await s._scanBank();
  assert.equal(rowBalDrop, null, 'must fail closed when live spendable balance drops');

  // 4. Fail closed if minepoa returned an edge-stale account snapshot
  liveAcct = { address: bank.address, balance: '100.000000', spendable: '100.000000', nextNonce: 10, source: 'edge-stale', asOf: { height: 5002 } };
  const rowStale = await s._scanBank();
  assert.equal(rowStale, null, 'must fail closed on edge-stale account responses');

  // 5. Fail closed if bankHistory is incomplete
  liveAcct = { address: bank.address, balance: '100.000000', spendable: '100.000000', nextNonce: 10, source: 'chain-live-account', asOf: { height: 5003 } };
  s.state.bankHistory.complete = false;
  const rowIncomplete = await s._scanBank();
  assert.equal(rowIncomplete, null, 'must fail closed when bankHistory.complete is false');
});

test('tick() resets a stalled serverless _tickPromise past tickStallResetMs without letting the zombie clear the new pass', async () => {
  const bank = genKeypair();
  const store = createMemoryStore();
  const engine = new BankrollEngine({ bankAddress: bank.address });
  const writer = new BankWriter({ store, bankAddress: bank.address, enabled: false });
  let releaseZombie;
  const zombie = new Promise((r) => {
    releaseZombie = r;
  });
  const s = new ChainSettlement({
    engine,
    client: { chainId: 'poa-mainnet-1', explorerTxUrl: () => '' },
    bankWallet: bank,
    store,
    writer,
    passMode: true,
    tickStallResetMs: 1000
  });
  s._loaded = true;
  // Simulate a frozen pass from 5 seconds ago
  s._tickSeq = 1;
  s._tickStartedAt = Date.now() - 5000;
  s._tickPromise = zombie;
  let ranFresh = false;
  s.ready = async () => {};
  s._readOnlyTick = async () => {
    ranFresh = true;
    return null;
  };

  await s.tick();
  assert.equal(ranFresh, true, 'fresh tick ran after detaching stalled _tickPromise');
  assert.equal(s._tickPromise, null);
  assert.equal(s._tickSeq, 2);
  releaseZombie();
  await zombie;
});

test('settlement summary exposes headOutbound (oldest 5 active orders in seq order) even behind 25+ newer queued orders', () => {
  const bank = genKeypair();
  const player = genKeypair();
  const store = createMemoryStore();
  const engine = new BankrollEngine({ bankAddress: bank.address });
  const s = new ChainSettlement({
    engine,
    client: { chainId: 'poa-mainnet-1', explorerTxUrl: () => '' },
    bankWallet: bank,
    store
  });
  const t = Date.now();
  // Confirmed and rejected/held orders must not appear in headOutbound
  s.state.outbound['000000000000000000000001'] = { orderId: '000000000000000000000001', seq: 1, kind: 'BET_WIN_PAYOUT', to: player.address, amountPoa: '1.000000', status: 'CONFIRMED', attempts: 1, superseded: [] };
  s.state.outbound['000000000000000000000002'] = { orderId: '000000000000000000000002', seq: 2, kind: 'BET_WIN_PAYOUT', to: player.address, amountPoa: '2.000000', status: 'REJECTED', repayment: { status: 'HELD' }, attempts: 2, superseded: [] };
  // Oldest active head-of-line order holding a claimedNonce with a remote signer error
  s.state.outbound['000000000000000000000003'] = {
    orderId: '000000000000000000000003',
    seq: 3,
    kind: 'BET_WIN_PAYOUT',
    to: player.address,
    amountPoa: '3.000000',
    status: 'QUEUED',
    claimedNonce: 335,
    attempts: 4,
    nextAttemptAt: t + 30_000,
    lastError: 'remote signer: 503 SOURCE_UNVERIFIED',
    createdAt: t - 600_000,
    superseded: []
  };
  for (let i = 4; i <= 30; i++) {
    const id = String(i).padStart(24, '0');
    s.state.outbound[id] = { orderId: id, seq: i, kind: 'BET_WIN_PAYOUT', to: player.address, amountPoa: '1.000000', status: 'QUEUED', attempts: 0, superseded: [] };
  }
  const sum = s.summary();
  assert.equal(sum.recentOutbound.length, 20);
  assert.equal(sum.recentOutbound[0].orderId, '000000000000000000000030', 'recentOutbound stays newest-first');
  assert.equal(sum.headOutbound.length, 5);
  assert.equal(sum.headOutbound[0].orderId, '000000000000000000000003', 'headOutbound surfaces oldest active order first');
  assert.equal(sum.headOutbound[0].seq, 3);
  assert.equal(sum.headOutbound[0].claimedNonce, 335);
  assert.equal(sum.headOutbound[0].attempts, 4);
  assert.equal(sum.headOutbound[0].lastError, 'remote signer: 503 SOURCE_UNVERIFIED');
  assert.ok(sum.headOutbound[0].nextAttemptAt);
  assert.equal(sum.headOutbound[4].seq, 7);
});
