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
import { genKeypair } from '../src/crypto-poa.mjs';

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
