// @ts-nocheck
/**
 * Comprehensive tests for the 1,000-epoch staking & long-lock incentive overhaul:
 *  - Piecewise-linear BigInt conviction curve (0..1,000 -> 1.00x..4.00x) + browser preview parity
 *  - Split passive unlocked tenure ramp (+0.01x / 10 epochs, max +0.50x at 500 epochs; 1.50x post-unlock floor)
 *  - 30 bps Incentive Pool slice (pinned 10 bps dev reserve untouched)
 *  - Conviction-weighted VIP house-edge tiers (stakeValue * convictionMultiplier)
 *  - Multiplicative active PoA miner bonus (x1.10 -> 4.40x) + referral boost (+10% base, +15% at >=250 epochs)
 *  - Hybrid bounded advanceDueEpochs()
 *  - Slash-free locked yield claims above principal (with 1-epoch deposit cooldown)
 *  - Opt-in emergency early exit (:force=1 / force_early) with ceiling-rounded 10%->1% slash routed to incentivePool
 *  - Zero-nonce extend-lock (DICE1:LP_LOCK:epochs=<n> / bank_extend_lock), including dust and deposit safeguards
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BankrollEngine,
  CONVICTION_LOCK_CURVE,
  DEFAULT_EPOCH_LENGTH_SECONDS,
  DEV_FEE_BPS,
  DEV_RESERVE_ADDRESS,
  earlyUnlockSlashBps,
  INCENTIVE_POOL_BPS,
  lockMultiplierBps,
  MAX_LOCK_EPOCHS,
  passiveTenureBonusBps
} from '../src/bankroll-engine.mjs';
import { quoteClaimYield, quoteExtendLock, quoteStake, quoteUnstake } from '../src/actions.mjs';
import { formatDiceMemo, fromMicros, genKeypair, parseDiceMemo, toMicros } from '../src/crypto-poa.mjs';
import { computeRoll, evaluateRoll } from '../src/provably-fair.mjs';
import { createDiceServer } from '../src/server.mjs';
import { previewEarlySlashPercent, previewLockMultiplier } from '../public/app.js';

function forceHouseProfit(engine, bettor, targetProfitMicros) {
  let i = 0;
  const startNav = engine.bankNavMicros;
  while (engine.bankNavMicros < startNav + targetProfitMicros && i < 200) {
    i += 1;
    const betTxid = `f${String(i).padStart(63, '0')}`;
    const nonce = (engine.playerNonces.get(bettor) || 0) + 1;
    const seed = engine.seedManager.currentSeed;
    const roll = computeRoll({ serverSeed: seed, clientSeed: `loss-${i}`, nonce, betTxid });
    const ev = evaluateRoll({ rollBps: roll.rollBps, targetBps: 1000, direction: 'under' });
    if (ev.won) {
      // Flip direction so this roll deterministically loses to grow house NAV quickly.
      const evOver = evaluateRoll({ rollBps: roll.rollBps, targetBps: 9000, direction: 'over' });
      if (evOver.won) continue;
      engine.placeAndSettleBet({ betTxid, address: bettor, amountPoa: '20.000000', targetBps: 9000, direction: 'over', clientSeed: `loss-${i}` });
      continue;
    }
    engine.placeAndSettleBet({ betTxid, address: bettor, amountPoa: '20.000000', targetBps: 1000, direction: 'under', clientSeed: `loss-${i}` });
  }
  assert.ok(engine.bankNavMicros >= startNav + targetProfitMicros, 'generated deterministic house profit');
}

test('conviction curve milestones, strict monotonicity across 0..1000, passive ramp, and UI preview parity', () => {
  assert.equal(MAX_LOCK_EPOCHS, 1000);
  assert.equal(DEFAULT_EPOCH_LENGTH_SECONDS, 3600);
  assert.equal(INCENTIVE_POOL_BPS, 30n);
  assert.equal(DEV_FEE_BPS, 10n);
  assert.equal(DEV_RESERVE_ADDRESS, 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U');

  const expected = [
    [0, 10000n],
    [10, 11000n],
    [50, 13500n],
    [100, 16000n],
    [250, 21500n],
    [500, 29000n],
    [1000, 40000n]
  ];
  assert.equal(CONVICTION_LOCK_CURVE.length, expected.length);
  for (const [epochs, bps] of expected) {
    assert.equal(lockMultiplierBps(epochs), bps, `milestone ${epochs}`);
  }
  let prev = 0n;
  for (let e = 0; e <= 1000; e++) {
    const bps = lockMultiplierBps(e);
    assert.ok(bps >= prev, `monotonic at ${e}: ${bps} < ${prev}`);
    assert.equal(previewLockMultiplier(e), (Number(bps) / 10000).toFixed(2), `UI multiplier parity at ${e}`);
    assert.equal(previewEarlySlashPercent(e), (Number(earlyUnlockSlashBps(e)) / 100).toFixed(2), `UI slash parity at ${e}`);
    prev = bps;
  }
  assert.equal(lockMultiplierBps(1500), 40000n);

  // Passive unlocked tenure ramp: +0.01x (+100 bps) per 10 epochs held, capped at +0.50x (5000 bps) at 500 epochs.
  assert.equal(passiveTenureBonusBps(0), 0n);
  assert.equal(passiveTenureBonusBps(9), 0n);
  assert.equal(passiveTenureBonusBps(10), 100n);
  assert.equal(passiveTenureBonusBps(250), 2500n);
  assert.equal(passiveTenureBonusBps(500), 5000n);
  assert.equal(passiveTenureBonusBps(2000), 5000n);

  // Slash schedule: 0 unlocked, 101 bps at 1 remaining, 550 bps at 500, 1000 bps at 1000.
  assert.equal(earlyUnlockSlashBps(0), 0n);
  assert.equal(earlyUnlockSlashBps(1), 101n);
  assert.equal(earlyUnlockSlashBps(500), 550n);
  assert.equal(earlyUnlockSlashBps(1000), 1000n);
});

test('split passive tenure floor, conviction-weighted VIP tiers, multiplicative miner x1.10, and 15% referral kick at >=250 epochs', () => {
  const engine = new BankrollEngine({ dataDir: null });
  const unlocked = genKeypair().address;
  const lockedMax = genKeypair().address;
  const refShort = genKeypair().address;
  const refLong = genKeypair().address;
  const recruitShort = genKeypair().address;
  const recruitLong = genKeypair().address;

  // 250 POA unlocked -> Standard (1.00% edge); 250 POA locked 1,000 epochs (4.00x) -> 1,000 POA effective -> Bronze (0.90% edge).
  engine.applyDeposit({ txid: 'a'.repeat(64), address: unlocked, amountPoa: '250.000000', lockEpochs: 0 });
  engine.applyDeposit({ txid: 'b'.repeat(64), address: lockedMax, amountPoa: '250.000000', lockEpochs: 1000, isPoaMiner: true });
  assert.equal(engine.getVipTierForAddress(unlocked).tierName, 'Standard');
  assert.equal(engine.getVipTierForAddress(unlocked).houseEdgeBps, 100);
  const lockedVip = engine.getVipTierForAddress(lockedMax);
  assert.equal(lockedVip.tierName, 'Bronze Staker');
  assert.equal(lockedVip.houseEdgeBps, 90);
  assert.equal(lockedVip.effectiveStakePoa, '1000.000000');

  //quoteStake accepts 1,000 and refuses 1,001
  assert.equal(quoteStake(engine, { address: unlocked, amountPoa: '10.000000', lockEpochs: 1000 }).valid, true);
  assert.equal(quoteStake(engine, { address: unlocked, amountPoa: '10.000000', lockEpochs: 1001 }).code, 'bad_lock');

  // Referrer reward jumps from 10% (<250 remaining) to 15% (>=250 remaining) of recruit boosted weight.
  const e2 = new BankrollEngine({ dataDir: null });
  e2.applyDeposit({ txid: '1'.repeat(64), address: refShort, amountPoa: '10.000000', lockEpochs: 0 });
  e2.applyDeposit({ txid: '2'.repeat(64), address: refLong, amountPoa: '10.000000', lockEpochs: 0 });
  e2.applyDeposit({ txid: '3'.repeat(64), address: recruitShort, amountPoa: '1000.000000', lockEpochs: 249, referrer: refShort });
  e2.applyDeposit({ txid: '4'.repeat(64), address: recruitLong, amountPoa: '1000.000000', lockEpochs: 251, referrer: refLong });
  e2.incentivePoolMicros = toMicros('1000.000000');
  // advanceEpoch steps currentEpoch 1 -> 2, so recruitShort has 248 left (<250 -> 10%) and recruitLong has 250 left (>=250 -> 15%).
  e2.advanceEpoch({ distributeIncentives: true });
  const rShortEarned = e2.lpPositions.get(refShort).referralEarnedMicros;
  const rLongEarned = e2.lpPositions.get(refLong).referralEarnedMicros;
  // recruitLong ratio vs recruitShort should be ~1.5x (plus tiny 248 vs 250 curve step)
  const ratio = Number(rLongEarned) / Number(rShortEarned);
  assert.ok(ratio > 1.49 && ratio < 1.52, `expected ~1.50x referral ratio across 250-epoch threshold, got ${ratio}`);
  e2.assertAccountingInvariant();

  // After 1,000 epochs pass, lockedMax drops smoothly onto the 1.50x passive loyalty floor.
  engine.currentEpoch = 1001;
  const afterPos = engine.getLpPosition(lockedMax);
  assert.equal(afterPos.isLocked, false);
  assert.equal(afterPos.convictionMultiplier, '1.50x');
  assert.equal(afterPos.convictionPassiveBonus, '+0.50x');
});

test('locked yield claim allows slash-free profit harvest after 1 epoch while protecting principal, and forceEarly slashes 10%->1% into incentivePool', () => {
  const engine = new BankrollEngine({ dataDir: null });
  const alice = genKeypair().address;
  const bob = genKeypair().address;
  const bettor = genKeypair().address;

  engine.applyDeposit({ txid: 'a1'.repeat(32), address: alice, amountPoa: '10000.000000', lockEpochs: 1000 });
  engine.applyDeposit({ txid: 'b1'.repeat(32), address: bob, amountPoa: '10000.000000', lockEpochs: 0 });
  forceHouseProfit(engine, bettor, toMicros('200.000000'));

  // Same-epoch locked yield claim refused (anti-JIT cooldown).
  const sameEp = quoteClaimYield(engine, { address: alice });
  assert.equal(sameEp.valid, false);
  assert.equal(sameEp.code, 'yield_claim_cooldown');

  // After 1 epoch (999 remaining), locked yield claim succeeds slash-free and leaves principal & lock intact.
  engine.advanceEpoch({ distributeIncentives: true });
  const cy = quoteClaimYield(engine, { address: alice });
  assert.equal(cy.valid, true);
  assert.equal(cy.isLocked, true);
  assert.match(cy.memo, /:yield=1$/);
  const parsedYield = parseDiceMemo(cy.memo);
  assert.equal(parsedYield.valid, true);
  assert.equal(parsedYield.claimYieldOnly, true);

  const claimRes = engine.applyWithdraw({
    txid: 'c1'.repeat(32),
    address: alice,
    sharesToRedeem: cy.shares,
    claimYieldOnly: true
  });
  assert.equal(claimRes.earlyUnlockSlashBps, 0);
  assert.equal(engine.getLpPosition(alice).netPrincipalPoa, '10000.000000');
  assert.equal(engine.getLpPosition(alice).lockUntilEpoch, 1001);

  // Attempting to claim more than unrealized gain while locked is rejected.
  const overClaim = engine.quoteWithdraw({ address: alice, sharesToRedeem: engine.lpPositions.get(alice).shares.toString(), claimYieldOnly: true });
  assert.equal(overClaim.valid, false);
  assert.equal(overClaim.code, 'exceeds_claimable_yield');

  // Normal locked principal withdrawal is rejected by default with slash preview.
  const normalBlocked = quoteUnstake(engine, { address: alice, bps: 10000 });
  assert.equal(normalBlocked.valid, false);
  assert.equal(normalBlocked.code, 'position_locked');
  assert.equal(normalBlocked.quote.earlyUnlockSlashBps, Number(earlyUnlockSlashBps(999)));

  // Opt-in emergency early exit routes exact ceiling-rounded slash directly into incentivePoolMicros.
  const poolBefore = engine.incentivePoolMicros;
  const forceQuote = quoteUnstake(engine, { address: alice, bps: 10000, forceEarly: true });
  assert.equal(forceQuote.valid, true);
  assert.equal(forceQuote.memo, 'DICE1:LP_WITHDRAW:ALL:force=1');
  assert.equal(parseDiceMemo(forceQuote.memo).forceEarly, true);
  const exitRes = engine.applyWithdraw({ txid: 'e1'.repeat(32), address: alice, mode: 'ALL', forceEarly: true });
  assert.equal(exitRes.forcedEarlyExit, true);
  const slashMicros = toMicros(exitRes.earlyUnlockSlashToIncentivePoolPoa);
  assert.ok(slashMicros >= toMicros('999.000000'), `expected ~10% slash on 10,000 POA, got ${exitRes.earlyUnlockSlashToIncentivePoolPoa}`);
  assert.equal(engine.incentivePoolMicros - poolBefore, slashMicros);
  assert.equal(engine.lpPositions.get(alice).lockUntilEpoch, 0, 'full exit clears lockUntilEpoch');
  engine.assertAccountingInvariant();
});

test('hybrid advanceDueEpochs initializes null clock safely, caps catch-up, and distributes at the +1 boundary', () => {
  const engine = new BankrollEngine({ dataDir: null, epochLengthSeconds: 3600 });
  const a = genKeypair().address;
  const b = genKeypair().address;
  engine.epochStartedAt = null;
  const init = engine.advanceDueEpochs({ nowSec: 1_700_000_000 });
  assert.equal(init.advanced, 0);
  assert.equal(init.initializedClock, true);
  assert.equal(engine.currentEpoch, 1);

  engine.applyDeposit({ txid: 'd1'.repeat(32), address: a, amountPoa: '1000.000000', lockEpochs: 2 });
  engine.applyDeposit({ txid: 'd2'.repeat(32), address: b, amountPoa: '1000.000000', lockEpochs: 0 });
  engine.incentivePoolMicros = toMicros('100.000000');

  // 30 hours elapsed with maxSteps=24 caps cleanly and distributes while `a` still has remaining lock (epoch 2 < 3).
  const res = engine.advanceDueEpochs({ nowSec: 1_700_000_000 + 30 * 3600, maxSteps: 24 });
  assert.equal(res.advanced, 24);
  assert.equal(res.remainingDue, 6);
  assert.equal(engine.currentEpoch, 25);
  assert.ok(engine.lpPositions.get(a).incentivesEarnedMicros > engine.lpPositions.get(b).incentivesEarnedMicros);
  engine.assertAccountingInvariant();
});

test('DICE1:LP_LOCK / bank_extend_lock extends lock with zero outbound tx, guards fat-finger amounts, and MCP exposes 23 tools', async () => {
  assert.deepEqual(parseDiceMemo(formatDiceMemo({ action: 'LP_LOCK', lockEpochs: 500 })), { valid: true, action: 'LP_LOCK', lockEpochs: 500 });
  assert.deepEqual(parseDiceMemo(formatDiceMemo({ action: 'LP_CLAIM_YIELD' })), {
    valid: true,
    action: 'LP_WITHDRAW',
    mode: 'YIELD',
    shares: null,
    bps: null,
    forceEarly: false,
    claimYieldOnly: true
  });

  const app = createDiceServer({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'poa-dice-lock1000-')), initialBootstrapPoa: '1000.000000' });
  const info = await app.listen(0, '127.0.0.1');
  const lp = genKeypair();
  let rpcId = 0;
  const mcp = async (name, args = {}) => {
    const j = await fetch(`${info.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } })
    }).then((r) => r.json());
    return JSON.parse(j.result.content[0].text);
  };
  try {
    const list = await fetch(`${info.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list', params: {} })
    }).then((r) => r.json());
    assert.equal(list.result.tools.length, 23);
    assert.ok(list.result.tools.some((t) => t.name === 'bank_extend_lock'));

    await mcp('bank_stake', { amount_poa: '250.000000', lock_epochs: 100, privkey: lp.privkey });
    assert.equal(app.engine.getLpPosition(lp.address).convictionMultiplier, '1.60x');

    // Shortening lock is refused.
    const shorter = quoteExtendLock(app.engine, { address: lp.address, lockEpochs: 50 });
    assert.equal(shorter.valid, false);
    assert.equal(shorter.code, 'lock_not_extended');

    // Dry run returns transferTemplate with DICE1:LP_LOCK:epochs=1000.
    const dry = await mcp('bank_extend_lock', { lock_epochs: 1000, dry_run: true, address: lp.address });
    assert.equal(dry.valid, true);
    assert.equal(dry.projectedConvictionMultiplier, '4.00x');
    assert.equal(dry.transferTemplate.memo, 'DICE1:LP_LOCK:epochs=1000');

    // Execute extend-lock: credits 0.000001 POA straight to incentivePoolMicros with ZERO outbound tx.
    const outBefore = app.engine.outboundQueue.length;
    const poolBefore = app.engine.incentivePoolMicros;
    const ext = await mcp('bank_extend_lock', { lock_epochs: 1000, privkey: lp.privkey });
    assert.equal(ext.action, 'LP_LOCK_EXTENDED');
    assert.equal(ext.convictionMultiplier, '4.00x');
    assert.equal(ext.vipTier.tierName, 'Bronze Staker');
    assert.equal(app.engine.outboundQueue.length, outBefore, 'no outbound tx needed for LP_LOCK');
    assert.equal(app.engine.incentivePoolMicros, poolBefore + 1n);

    // Fat-finger guard: sending >=10 POA with LP_LOCK memo deposits shares instead of donating to pool.
    const sharesBefore = app.engine.lpPositions.get(lp.address).shares;
    const big = app.engine.applyExtendLock({ txid: '9'.repeat(64), address: lp.address, lockEpochs: 1000, triggerMicros: toMicros('20.000000') });
    assert.equal(big.action, 'LP_DEPOSIT');
    assert.ok(app.engine.lpPositions.get(lp.address).shares > sharesBefore);

    // Mid-size accidental dust (0.05 POA) throws so the watcher refunds cleanly.
    assert.throws(
      () => app.engine.applyExtendLock({ txid: '8'.repeat(64), address: lp.address, lockEpochs: 1000, triggerMicros: toMicros('0.050000') }),
      /expects a 0\.000001 POA trigger/i
    );

    // /api/quote/actions exposes extendLock and forceEarly withdraw template.
    const aq = await fetch(`${info.url}/api/quote/actions?address=${lp.address}&depositPoa=100&lockEpochs=500&extendLockEpochs=1000&withdrawBps=10000&forceEarly=1&amountPoa=5&targetBps=4950&direction=under`).then((r) => r.json());
    assert.equal(aq.stake.valid, true);
    assert.equal(aq.stake.memo, 'DICE1:LP_ADD:epochs=500');
    assert.equal(aq.extendLock.code, 'lock_not_extended');
    assert.equal(aq.withdraw.valid, true);
    assert.equal(aq.withdraw.memo, 'DICE1:LP_WITHDRAW:ALL:force=1');
    assert.equal(fromMicros(app.engine.devReserveMicros), '0.000000');
    app.engine.assertAccountingInvariant();
  } finally {
    await app.close();
  }
});
