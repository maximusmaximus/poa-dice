// @ts-nocheck
/**
 * Average play time: computePlayTimes (unit), /api/health + /api/state playTime (chain e2e against the
 * mock minepoa on 127.0.0.1), and the header text. Throwaway keys only; nothing touches minepoa.com.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computePlayTimes } from '../src/play-time.mjs';
import { createDiceServer } from '../src/server.mjs';
import { genKeypair } from '../src/crypto-poa.mjs';
import { startMockMinepoa } from './helpers/mock-minepoa.mjs';

const bet = (txid, submittedAt, bookedAt, won, extra = {}) => ({ txid, action: 'BET', status: 'BOOKED', submittedAt, bookedAt, result: { action: 'BET_SETTLED', won }, ...extra });
const payout = (sourceTxid, confirmedAt, extra = {}) => ({ orderId: `o-${sourceTxid}`, sourceTxid, kind: 'BET_WIN_PAYOUT', status: 'CONFIRMED', confirmedAt, ...extra });

test('computePlayTimes: loss = submitted -> booked, win = submitted -> payout confirmed', () => {
  const inbound = {
    a: bet('a', 1_000, 31_000, false), // 30 s loss
    b: bet('b', 2_000, 12_000, true), //   win, payout confirmed at 92 s -> 90 s
    c: bet('c', 5_000, 9_000, true) //     win, payout still SENT -> not counted yet
  };
  const outbound = {
    pb: payout('b', 92_000),
    pc: payout('c', null, { status: 'SENT' })
  };
  const r = computePlayTimes(inbound, outbound);
  assert.equal(r.window, 'last-20');
  assert.equal(r.plays, 2);
  assert.equal(r.allTime.plays, 2);
  assert.equal(r.allTime.avgPlaySeconds, 60);
  assert.equal(r.losses, 1);
  assert.equal(r.wins, 1);
  assert.equal(r.avgPlaySeconds, 60);
  assert.equal(r.avgLossSeconds, 30);
  assert.equal(r.avgWinSeconds, 90);
  assert.equal(r.winsAwaitingPayout, 1);
  assert.equal(r.lastPlaySeconds, 90);
  assert.equal(r.lastPlayAt, new Date(92_000).toISOString());
});

test('computePlayTimes: leaves out non-plays and repaired timestamps', () => {
  const inbound = {
    ok: bet('ok', 1_000, 11_000, false),
    scan: bet('scan', 1_000, 5_000, false, { discoveredBy: 'ledger-scan' }), // never accepted here
    standby: bet('standby', 1_000, 21_000, false, { discoveredBy: 'ledger-scan', acceptedBy: 'standby' }), // accepted by a standby: counted
    recovered: bet('recovered', 1_000, 999_000, false, { recovered: true }),
    matched: bet('matched', 1_000, 2_000, true),
    refund: { txid: 'refund', action: 'BET', status: 'BOOKED', submittedAt: 1_000, bookedAt: 1, result: { action: 'BET_REFUNDED' } },
    open: { txid: 'open', action: 'BET', status: 'BROADCAST', submittedAt: 1_000 },
    stake: { txid: 'stake', action: 'LP_ADD', status: 'BOOKED', submittedAt: 1_000, bookedAt: 1, result: { action: 'LP_ADD' } },
    skew: bet('skew', 50_000, 40_000, false)
  };
  const outbound = { pm: payout('matched', 9_000_000, { matchedFromLedger: { via: 'ord-memo' } }) };
  const r = computePlayTimes(inbound, outbound);
  assert.equal(r.plays, 2);
  assert.equal(r.avgPlaySeconds, 15);
  assert.equal(r.excluded, 4); // scan, recovered, matched, skew
});

test('computePlayTimes: last 20 by completion time; old slow plays fall out of the window', () => {
  const inbound = {};
  const outbound = {};
  // 5 old slow wins whose payouts were held for ~10 min (completed first).
  for (let i = 0; i < 5; i++) {
    const t = `slow${i}`;
    inbound[t] = bet(t, 1_000 + i, 2_000 + i, true, { seq: i + 1 });
    outbound[`p${t}`] = payout(t, 601_000 + i); // 600 s
  }
  // 20 newer plays: 10 losses of 30 s and 10 wins of 60 s, all completed after the slow ones.
  for (let i = 0; i < 20; i++) {
    const t = `new${i}`;
    const start = 1_000_000 + i * 100_000;
    if (i % 2) {
      inbound[t] = bet(t, start, start + 5_000, true, { seq: 10 + i });
      outbound[`p${t}`] = payout(t, start + 60_000);
    } else {
      inbound[t] = bet(t, start, start + 30_000, false, { seq: 10 + i });
    }
  }
  // A bet submitted early but whose payout confirmed last is the most recent completion.
  inbound.late = bet('late', 500, 900, true, { seq: 99 });
  outbound.plate = payout('late', 5_000_000); // ~5000 s
  const r = computePlayTimes(inbound, outbound);
  assert.equal(r.window, 'last-20');
  assert.equal(r.windowSize, 20);
  assert.equal(r.plays, 20);
  // window = 'late' + the 19 newest of the 20 new plays (oldest new loss "new0" drops out); no slow wins.
  const lateMs = 5_000_000 - 500;
  const expected = (lateMs + 9 * 30_000 + 10 * 60_000) / 20;
  assert.equal(r.avgPlaySeconds, Math.round(expected / 100) / 10);
  assert.equal(r.wins, 11);
  assert.equal(r.losses, 9);
  assert.equal(r.avgLossSeconds, 30);
  assert.equal(r.avgWinSeconds, Math.round(((lateMs + 10 * 60_000) / 11) / 100) / 10);
  assert.equal(r.allTime.plays, 26);
  assert.equal(r.allTime.wins, 16);
  // Without the late outlier, the slow wins still sit outside the window.
  delete inbound.late;
  const r2 = computePlayTimes(inbound, outbound);
  assert.equal(r2.plays, 20);
  assert.equal(r2.avgPlaySeconds, 45);
  assert.equal(r2.avgWinSeconds, 60);
  assert.ok(r2.allTime.avgPlaySeconds > 100, 'all-time still includes the slow wins');
  // Fewer than 20: every play is used.
  const r3 = computePlayTimes({ a: bet('a', 1_000, 11_000, false) }, {});
  assert.equal(r3.plays, 1);
  assert.equal(r3.window, 'last-20');
  // Custom window size.
  assert.equal(computePlayTimes(inbound, outbound, { windowSize: 5 }).plays, 5);
});

test('computePlayTimes: excludes >24h backlog catch-up plays from rolling window while preserving allTime', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const base = 1_700_000_000_000;
  const inbound = {
    recentLoss: bet('recentLoss', base + 40 * DAY, base + 40 * DAY + 20_000, false, { seq: 1 }),
    recentWin: bet('recentWin', base + 40 * DAY + 10_000, base + 40 * DAY + 15_000, true, { seq: 2 }),
    backlog40d: bet('backlog40d', base, base + 39 * DAY, false, { seq: 3 }),
    backlogWin: bet('backlogWin', base + 1_000, base + 2_000, true, { seq: 4 })
  };
  const outbound = {
    pRecent: payout('recentWin', base + 40 * DAY + 50_000), // 40 s
    pBacklog: payout('backlogWin', base + 41 * DAY) // ~41 days
  };
  const r = computePlayTimes(inbound, outbound);
  assert.equal(r.maxPlaySeconds, 86400);
  assert.equal(r.plays, 2);
  assert.equal(r.avgPlaySeconds, 30);
  assert.equal(r.lastPlaySeconds, 40);
  assert.equal(r.lastPlayAt, new Date(base + 40 * DAY + 50_000).toISOString());
  assert.equal(r.excluded, 0);
  assert.equal(r.backlogExcluded, 2);
  assert.equal(r.allTime.plays, 4);
  assert.ok(r.allTime.avgPlaySeconds > 86400, 'allTime retains backlog catch-up completions');

  // If every completed play is a multi-day backlog catch-up, headline average stays null instead of millions of seconds.
  const onlyBacklog = computePlayTimes({ backlog40d: inbound.backlog40d }, {});
  assert.equal(onlyBacklog.plays, 0);
  assert.equal(onlyBacklog.avgPlaySeconds, null);
  assert.equal(onlyBacklog.lastPlaySeconds, null);
  assert.equal(onlyBacklog.backlogExcluded, 1);
  assert.equal(onlyBacklog.allTime.plays, 1);

  // Explicit maxPlayMs: null disables outlier capping.
  const uncapped = computePlayTimes(inbound, outbound, { maxPlayMs: null });
  assert.equal(uncapped.maxPlaySeconds, null);
  assert.equal(uncapped.plays, 4);
  assert.equal(uncapped.backlogExcluded, 0);
});

test('computePlayTimes: empty state => null average, zero plays', () => {
  const r = computePlayTimes({}, {});
  assert.equal(r.avgPlaySeconds, null);
  assert.equal(r.plays, 0);
});

test('header text: "Average play: N s (last M plays)"', async () => {
  globalThis.document ??= undefined;
  const { avgPlayText } = await import('../public/app.js');
  assert.equal(avgPlayText({ avgPlaySeconds: 52.4, plays: 20 }), 'Average play: 52 s (last 20 plays)');
  assert.equal(avgPlayText({ avgPlaySeconds: 52.4, plays: 7 }), 'Average play: 52 s (last 7 plays)');
  assert.equal(avgPlayText({ avgPlaySeconds: 4.26, plays: 1 }), 'Average play: 4.3 s (last play)');
  assert.equal(avgPlayText({ avgPlaySeconds: null, plays: 0 }), 'Average play: — (no timed plays yet)');
  assert.equal(avgPlayText(null), 'Average play: — (no timed plays yet)');
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(header, /id="avgPlayTime"/, 'shown at the top of the page');
  assert.doesNotMatch(html, /coming soon/i);
});

test('chain e2e: /api/health and /api/state report avgPlaySeconds after each settled play', async () => {
  const mock = await startMockMinepoa();
  const bank = genKeypair();
  const lp = genKeypair();
  const player = genKeypair();
  mock.setBalance(lp.address, '20000.000000');
  mock.setBalance(player.address, '100.000000');
  const app = createDiceServer({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'poa-dice-playtime-')),
    watcherMode: 'live',
    nodeUrl: mock.url,
    bankEnv: { POA_DICE_BANK_PRIVKEY: bank.privkey, POA_DICE_BANK_SIGNER: '1', POA_DICE_BIND_STORE: bank.address },
    chainCacheMs: 0,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    adminToken: 'playtime-test-admin'
  });
  const info = await app.listen(0, '127.0.0.1');
  let id = 0;
  const mcp = async (name, args = {}) => {
    const j = await fetch(`${info.url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) }).then((r) => r.json());
    return { isError: j.result?.isError, data: JSON.parse(j.result.content[0].text) };
  };
  const settle = async (rounds = 4) => {
    for (let i = 0; i < rounds; i++) {
      await app.settlement.tick();
      await new Promise((r) => setTimeout(r, 25));
    }
    await app.settlement.idle();
  };
  try {
    await mcp('bank_stake', { amount_poa: '10000.000000', max_total_spend_poa: '10000.000000', privkey: lp.privkey });
    mock.finalizeAll();
    await settle();
    let h = await fetch(`${info.url}/api/health`).then((r) => r.json());
    assert.equal(h.playTime.plays, 0, 'a stake is not a play');
    assert.equal(h.playTime.avgPlaySeconds, null);

    const batch = await mcp('dice_batch_roll', { count: 5, amount_poa: '1.000000', target_bps: 4950, direction: 'under', client_seed: 'pt', max_total_spend_poa: '5.000000', privkey: player.privkey, wait_seconds: 0 });
    assert.equal(batch.isError, false, JSON.stringify(batch.data));
    await new Promise((r) => setTimeout(r, 60)); // measurable time in flight
    mock.finalizeAll();
    await settle();
    const statuses = batch.data.txids.map((t) => app.settlement.getTxStatus(t));
    const wins = statuses.filter((s) => s.result?.won).length;
    const losses = statuses.length - wins;
    h = await fetch(`${info.url}/api/health`).then((r) => r.json());
    assert.equal(h.playTime.losses, losses, 'losses count once booked');
    assert.equal(h.playTime.wins + h.playTime.winsAwaitingPayout, wins);

    mock.finalizeAll(); // payouts final on the ledger
    await settle();
    h = await fetch(`${info.url}/api/health`).then((r) => r.json());
    assert.equal(h.playTime.window, 'last-20');
    assert.equal(h.playTime.plays, 5);
    assert.equal(h.playTime.allTime.plays, 5);
    assert.equal(h.playTime.wins, wins);
    assert.equal(h.playTime.winsAwaitingPayout, 0);
    assert.ok(h.playTime.avgPlaySeconds >= 0.05, `avg ${h.playTime.avgPlaySeconds}`);
    const s = await fetch(`${info.url}/api/state`).then((r) => r.json());
    assert.deepEqual(s.playTime, h.playTime, '/api/state carries the same figure the page polls');
  } finally {
    await app.close();
    await mock.close();
  }
});
