// @ts-nocheck
/**
 * actions.mjs — Server-side validation for every player action the browser can turn
 * into a copy-paste agent prompt (stake, unstake, claim yield, auto-bet).
 * Rolls/batches live in batch-roll.mjs. Each quote returns { valid, code, reason, ... }
 * and is shared by GET /api/quote/actions, the MCP tools and the HTTP action paths.
 */

import { fromMicros, isValidPoaAddress, toMicros } from './crypto-poa.mjs';
import { CLIENT_SEED_RE } from './batch-roll.mjs';
import {
  CONVICTION_MAX_BPS,
  earlyUnlockSlashBps,
  lockMultiplierBps,
  MAX_LOCK_EPOCHS,
  passiveTenureBonusBps
} from './bankroll-engine.mjs';

export { MAX_LOCK_EPOCHS };
export const AUTO_STRATEGIES = Object.freeze(['flat', 'quarter_kelly', 'martingale_capped', 'paroli']);
export const WITHDRAW_TRIGGER_POA = '0.000001';
export const LOCK_TRIGGER_POA = '0.000001';

function bad(code, reason, extra = {}) {
  return { valid: false, code, reason, error: reason, ...extra };
}

function chainGate(chain, needMicros) {
  if (!chain?.required) return null;
  if (!chain.ok) return bad('chain_down', 'minepoa.com chain is unavailable (CHAIN DOWN), so signed actions are paused');
  if (needMicros !== null && chain.playerSpendableMicros !== undefined && chain.playerSpendableMicros !== null && needMicros > BigInt(chain.playerSpendableMicros)) {
    return bad('player_insufficient', `Player spendable balance ${fromMicros(chain.playerSpendableMicros)} POA cannot cover ${fromMicros(needMicros)} POA`);
  }
  return null;
}

/** Stake (deposit) into the shared bankroll, with optional conviction lock + referrer. */
export function quoteStake(engine, { address = '', amountPoa, lockEpochs = 0, referrer = '', chain = null } = {}) {
  let amountMicros;
  try {
    amountMicros = toMicros(String(amountPoa ?? '').trim());
  } catch {
    return bad('bad_amount', 'Deposit must be a positive number with up to 6 decimals');
  }
  const lock = Number(lockEpochs);
  if (!Number.isInteger(lock) || lock < 0 || lock > MAX_LOCK_EPOCHS) {
    return bad('bad_lock', `Lock must be a whole number of epochs from 0 to ${MAX_LOCK_EPOCHS}`);
  }
  const ref = String(referrer || '').trim();
  if (ref) {
    if (!isValidPoaAddress(ref)) return bad('bad_referrer', 'Referrer must be a valid poa1… address');
    if (address && ref === address) return bad('self_referral', 'You cannot refer yourself');
  }
  const q = engine.quoteDeposit({ address, amountPoa: fromMicros(amountMicros), lockEpochs: lock });
  if (!q.valid) return bad('deposit_rejected', q.error || 'Deposit rejected', { quote: q });
  const gate = chainGate(chain, amountMicros);
  if (gate) return { ...gate, quote: q };
  return {
    valid: true,
    code: 'ok',
    reason: null,
    error: null,
    amountPoa: fromMicros(amountMicros),
    lockEpochs: lock,
    referrer: ref || null,
    memo: ['DICE1:LP_ADD', ...(lock > 0 ? [`epochs=${lock}`] : []), ...(ref ? [`ref=${ref}`] : [])].join(':'),
    maxTotalSpendPoa: fromMicros(amountMicros),
    quote: q
  };
}

/** Extend an existing LP position's conviction lock without depositing new principal (0.000001 POA trigger credited to Incentive Pool). */
export function quoteExtendLock(engine, { address = '', lockEpochs = 0, chain = null } = {}) {
  const lock = Number(lockEpochs);
  if (!Number.isInteger(lock) || lock < 1 || lock > MAX_LOCK_EPOCHS) {
    return bad('bad_lock', `Lock extension must be a whole number of epochs from 1 to ${MAX_LOCK_EPOCHS}`);
  }
  const base = {
    lockEpochs: lock,
    memo: `DICE1:LP_LOCK:epochs=${lock}`,
    maxTotalSpendPoa: LOCK_TRIGGER_POA,
    triggerDestination: 'incentivePool',
    targetLockUntilEpoch: engine.currentEpoch + lock,
    earlyUnlockSlashBps: Number(earlyUnlockSlashBps(lock)),
    earlyUnlockSlashPercent: (Number(earlyUnlockSlashBps(lock)) / 100).toFixed(2)
  };
  if (!address) {
    return {
      valid: true,
      code: 'unknown_position',
      reason: null,
      error: null,
      needsPositionCheck: true,
      projectedConvictionMultiplier: `${(Number(lockMultiplierBps(lock)) / 10000).toFixed(2)}x`,
      ...base
    };
  }
  if (!isValidPoaAddress(address)) return bad('bad_address', 'Player address must be a valid poa1… address', base);
  const pos = engine.lpPositions.get(address);
  if (!pos || pos.shares <= 0n) return bad('no_position', 'Address holds no active LP shares in the bank to lock', base);
  const prevLockUntil = Number(pos.lockUntilEpoch || 0);
  const baseline = Math.max(engine.currentEpoch, prevLockUntil);
  const target = engine.currentEpoch + lock;
  if (target <= baseline) {
    return bad(
      'lock_not_extended',
      `Choose more than ${baseline - engine.currentEpoch} epochs to extend past epoch ${baseline} (active locks cannot be shortened)`,
      { ...base, currentLockUntilEpoch: prevLockUntil, currentLockRemainingEpochs: Math.max(0, prevLockUntil - engine.currentEpoch) }
    );
  }
  const prevBps = engine.convictionMultiplierBps(pos);
  const held = Math.max(0, engine.currentEpoch - (pos.stakedAtEpoch || engine.currentEpoch));
  const rawNext = lockMultiplierBps(lock) + passiveTenureBonusBps(held);
  const nextBps = rawNext > CONVICTION_MAX_BPS ? CONVICTION_MAX_BPS : rawNext;
  const stakeMicros = engine.microsForShares(pos.shares);
  const nextVip = engine._vipTierForWeightedStake(stakeMicros, nextBps);
  const gate = chainGate(chain, toMicros(LOCK_TRIGGER_POA));
  const details = {
    ...base,
    currentLockUntilEpoch: prevLockUntil,
    currentLockRemainingEpochs: Math.max(0, prevLockUntil - engine.currentEpoch),
    previousConvictionMultiplier: `${(Number(prevBps) / 10000).toFixed(2)}x`,
    projectedConvictionMultiplier: `${(Number(nextBps) / 10000).toFixed(2)}x`,
    unlockedVipTier: {
      name: nextVip.tierName,
      houseEdgePercent: nextVip.houseEdgePercent,
      effectiveStakePoa: nextVip.effectiveStakePoa
    }
  };
  if (gate) return { ...gate, ...details };
  return { valid: true, code: 'ok', reason: null, error: null, ...details };
}

/** Unstake (withdraw) a % of LP shares. Set forceEarly=true to opt in to the decaying 10%->1% slash on locked positions. */
export function quoteUnstake(engine, { address = '', bps = 10000, forceEarly = false, chain = null } = {}) {
  const b = Number(bps);
  if (!Number.isInteger(b) || b < 1 || b > 10000) return bad('bad_bps', 'Withdraw share must be 1–10000 basis points (0.01%–100%)');
  const force = Boolean(forceEarly);
  const rawMemo = b === 10000 ? 'DICE1:LP_WITHDRAW:ALL' : `DICE1:LP_WITHDRAW:BPS=${b}`;
  const base = { bps: b, mode: b === 10000 ? 'ALL' : 'BPS', forceEarly: force, memo: force ? `${rawMemo}:force=1` : rawMemo, maxTotalSpendPoa: WITHDRAW_TRIGGER_POA };
  if (!address) {
    return { valid: true, code: 'unknown_position', reason: null, error: null, needsPositionCheck: true, ...base };
  }
  if (!isValidPoaAddress(address)) return bad('bad_address', 'Player address must be a valid poa1… address', base);
  const q = engine.quoteWithdraw({ address, mode: base.mode, bpsToRedeem: b === 10000 ? null : b, forceEarly: force });
  if (!q.valid) return bad(q.code || 'no_position', q.error, { ...base, quote: q });
  const gate = chainGate(chain, toMicros(WITHDRAW_TRIGGER_POA));
  const memo = q.forcedEarlyExit ? `${rawMemo}:force=1` : rawMemo;
  if (gate) return { ...gate, ...base, memo, quote: q };
  return { valid: true, code: 'ok', reason: null, error: null, ...base, memo, quote: q };
}

/**
 * Claim yield: redeem only the shares worth the position's net gain (house-edge profit +
 * incentives above principal). Principal stays staked — allowed even while conviction-locked
 * (after waiting at least 1 epoch since deposit).
 */
export function quoteClaimYield(engine, { address = '', chain = null } = {}) {
  const base = { memo: 'DICE1:LP_WITHDRAW:<shares>', claimYieldOnly: true, maxTotalSpendPoa: WITHDRAW_TRIGGER_POA };
  if (!address) return { valid: true, code: 'unknown_position', reason: null, error: null, needsPositionCheck: true, ...base };
  if (!isValidPoaAddress(address)) return bad('bad_address', 'Player address must be a valid poa1… address', base);
  const pos = engine.lpPositions.get(address);
  if (!pos || pos.shares <= 0n) return bad('no_position', 'Address holds no active LP shares in the bank', base);
  const isLocked = engine.currentEpoch < (pos.lockUntilEpoch || 0);
  const value = engine.microsForShares(pos.shares);
  const principalLeft = pos.principalDepositedMicros > pos.principalWithdrawnMicros
    ? pos.principalDepositedMicros - pos.principalWithdrawnMicros
    : 0n;
  const gain = value - principalLeft;
  if (gain <= 0n) return bad('no_yield', 'No yield to claim yet (position value is at or below principal)', base);
  let shares = engine.totalShares > 0n && engine.bankNavMicros > 0n
    ? (gain * engine.totalShares) / engine.bankNavMicros
    : (gain * engine.effectiveTotalShares) / engine.effectiveBankMicros;
  if (shares > pos.shares) shares = pos.shares;
  while (shares > 0n && engine.microsForShares(shares) > gain) shares -= 1n;
  if (shares <= 0n || engine.microsForShares(shares) <= 0n) return bad('no_yield', 'Yield rounds to 0 shares', base);
  const q = engine.quoteWithdraw({ address, sharesToRedeem: shares.toString(), claimYieldOnly: true });
  if (!q.valid) return bad(q.code || 'withdraw_rejected', q.error, { ...base, isLocked, quote: q });
  const memo = isLocked ? `DICE1:LP_WITHDRAW:${shares}:yield=1` : `DICE1:LP_WITHDRAW:${shares}`;
  const gate = chainGate(chain, toMicros(WITHDRAW_TRIGGER_POA));
  if (gate) return { ...gate, ...base, isLocked, memo, quote: q };
  return { valid: true, code: 'ok', reason: null, error: null, isLocked, claimYieldOnly: true, shares: shares.toString(), yieldPoa: fromMicros(gain), memo, maxTotalSpendPoa: WITHDRAW_TRIGGER_POA, quote: q };
}

/** Auto-bet strategy: bounded 1..25 rolls with a hard total-spend cap. */
export function quoteAutoBet(engine, { address = '', strategy = 'flat', baseWagerPoa, targetBps, direction, rolls = 5, clientSeed = 'agent-auto', maxTotalSpendPoa = null, chain = null } = {}) {
  const strat = String(strategy || '').toLowerCase();
  if (!AUTO_STRATEGIES.includes(strat)) return bad('bad_strategy', `Strategy must be one of ${AUTO_STRATEGIES.join(', ')}`);
  const n = Number(rolls);
  if (!Number.isInteger(n) || n < 1 || n > 25) return bad('bad_rolls', 'Auto-bet rolls must be 1–25');
  if (!CLIENT_SEED_RE.test(String(clientSeed))) return bad('bad_seed', 'Client seed must be 1–48 characters: letters, digits, dot, dash or underscore');
  let base;
  try {
    base = toMicros(String(baseWagerPoa ?? '').trim());
  } catch {
    return bad('bad_wager', 'Wager must be a positive number with up to 6 decimals');
  }
  const q = engine.quoteBet({ address, amountPoa: fromMicros(base), targetBps: Number(targetBps), direction });
  if (q.multiplierMicros === undefined) return bad('bad_target', q.error || 'Invalid target or direction');
  if (!q.valid) return bad(engine.availableBankrollMicros <= 0n ? 'bank_empty' : 'bank_insufficient', q.error, { quote: q });
  // Worst-case spend: martingale doubles after each loss, so cap it explicitly.
  let worst = 0n;
  let cur = base;
  for (let i = 0; i < n; i++) {
    worst += cur;
    if (strat === 'martingale_capped') cur *= 2n;
    if (strat === 'paroli' && i < 2) cur *= 2n;
  }
  if (strat === 'quarter_kelly') {
    // quarter-Kelly resizes every roll; the full Kelly cap bounds it from above.
    const full = toMicros(q.kellySizing.fullKellyCapPoa);
    worst = (full > base ? full : base) * BigInt(n);
  }
  const cap = maxTotalSpendPoa ? toMicros(String(maxTotalSpendPoa)) : worst;
  const gate = chainGate(chain, cap);
  if (gate) return { ...gate, quote: q };
  return {
    valid: true,
    code: 'ok',
    reason: null,
    error: null,
    strategy: strat,
    rolls: n,
    baseWagerPoa: fromMicros(base),
    worstCaseSpendPoa: fromMicros(worst),
    maxTotalSpendPoa: fromMicros(cap),
    quote: q
  };
}
