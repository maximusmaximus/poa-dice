// @ts-nocheck
/**
 * bankroll-engine.mjs — Bulletproof BigInt Micro-POA Bankroll Vault & Dice Settlement Engine.
 *
 * Key Guarantees:
 *   1. Pure BigInt micro-POA math (1 POA = 1,000,000 micros). Zero floating-point arithmetic in accounting.
 *   2. 0.1% (10 bps) Dev Earnings Reserve strictly segregated under:
 *      poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U
 *   3. ERC-4626 style share accounting with virtual offset (B_offset = 1 POA, S_offset = 10^12 units)
 *      to make first-depositor / share-inflation donation attacks mathematically impossible.
 *   4. Kelly Criterion max-profit cap (default 1.00% of available unencumbered bankroll B_avail) +
 *      strict in-flight collateral locking (B_locked) so concurrent bets can never over-commit the bank.
 *   5. Safe automatic refund queue (REFUND_QUEUED) for out-of-bounds or malformed on-chain memo bets.
 *   6. 4-Pillar Agent Staking Incentives:
 *      - Time-weighted Conviction Multiplier (1.00x -> 1.50x over 10 epochs)
 *      - Stake-to-Play VIP House Edge Rebate (1.00% -> 0.90% / 0.80% / 0.70%)
 *      - PoA Active Miner / Attester Bonus (+10% incentive weight)
 *      - Agent Syndicate Referral Staking Bonus (+10% referral slice from incentive pool)
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  APP_ID_RE,
  MICROS_PER_POA,
  canonical,
  fromMicros,
  isValidPoaAddress,
  sanitizeUntrustedText,
  sha256hex,
  toMicros
} from './crypto-poa.mjs';
import { SeedCommitManager, computeRoll, evaluateRoll, validateTarget, hashServerSeed } from './provably-fair.mjs';
import { createDefaultGameRegistry } from './game-registry.mjs';

export const DEV_RESERVE_ADDRESS = 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U';
export const DEFAULT_BANK_ADDRESS = 'poa1BankVaultTessellateArmyDicePool1111111111111';

export const VIRTUAL_BANK_OFFSET_MICROS = 1_000_000n; // 1.000000 POA virtual offset
export const VIRTUAL_SHARE_OFFSET = 1_000_000_000_000n; // 10^12 share units per 1 POA initial price

export const MIN_DEPOSIT_MICROS = 10_000_000n; // 10.000000 POA minimum LP stake
export const DEFAULT_MAX_BANKROLL_MICROS = 500_000_000_000_000n; // 500,000,000.000000 POA cap
export const MIN_BET_MICROS = 1_000_000n; // 1.000000 POA minimum wager

export const BASE_HOUSE_EDGE_BPS = 100n; // 1.00% base house edge
export const DEV_FEE_BPS = 10n; // 0.10% (10 bps) reserved for poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U
export const INCENTIVE_POOL_BPS = 30n; // 0.30% (30 bps) allocated to Agent Staking Incentive Pool
export const DEFAULT_BUILDER_FEE_BPS = 15n; // 0.15% (15 bps) default third-party frontend builder fee-share (10+30+15 = 55 < 70 bps min VIP edge)
export const MAX_BUILDER_FEE_BPS = 25n; // Hard ceiling on builder fee-share so LP bankroll stays EV-positive on every VIP tier
export const FIRST_PARTY_APPS = Object.freeze(new Set(['poadice', 'poacoinflip', 'poalimbo']));
const ALLOWED_PRIMARY_GAMES = Object.freeze(new Set(['dice', 'coinflip', 'limbo', 'multi']));
const PRIVATE_ORIGIN_HOST_RES = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^127\./,
  /^10\./,
  /^0\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^\[?::1\]?$/,
  /^\[?fe80:/i,
  /^\[?fc[0-9a-f]{2}:/i,
  /^\[?fd[0-9a-f]{2}:/i
];

export function normalizePublicHttpsOrigin(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' || u.username || u.password) return '';
  const host = u.hostname.toLowerCase();
  if (!host || !host.includes('.') || PRIVATE_ORIGIN_HOST_RES.some((re) => re.test(host))) return '';
  const normalized = u.pathname === '/' && !u.search && !u.hash ? u.origin : u.toString();
  return normalized.slice(0, 160);
}

function createEmptyGameStat() {
  return {
    bets: 0,
    wins: 0,
    losses: 0,
    volumeMicros: 0n,
    payoutsMicros: 0n,
    netHouseProfitMicros: 0n,
    devFeesMicros: 0n,
    incentiveFeesMicros: 0n,
    builderFeesMicros: 0n,
    players: new Set(),
    lastPlayedAt: null
  };
}
export const KELLY_MAX_PROFIT_BPS = 100n; // Max profit per bet = 1.00% (100 bps) of B_avail
export const EARLY_EXIT_FEE_BPS = 10n; // 0.10% exit fee if withdrawn in < 1 epoch (retained by pool)

export const MAX_LOCK_EPOCHS = 1000; // Up to 1,000 epochs (~41.7 days at 1h/epoch)
export const DEFAULT_EPOCH_LENGTH_SECONDS = 3600; // 1 hour per staking epoch
export const CONVICTION_BASE_BPS = 10000n; // 1.00x
export const CONVICTION_MAX_BPS = 40000n; // 4.00x hard cap
export const PASSIVE_MAX_BONUS_BPS = 5000n; // +0.50x max passive tenure bonus (also post-unlock loyalty floor = 1.50x)
export const PASSIVE_EPOCHS_PER_STEP = 10; // +0.01x (+100 bps) per 10 epochs held -> +0.50x at 500 epochs (~20.8 days)
export const PASSIVE_STEP_BPS = 100n;
export const MINER_BONUS_BPS = 11000n; // 1.10x multiplicative bonus for active PoA miners (up to 4.40x)
export const REFERRAL_BASE_BPS = 1000n; // 10% of recruit boosted weight
export const REFERRAL_LONG_LOCK_BPS = 1500n; // 15% of recruit boosted weight when locked >= 250 epochs
export const REFERRAL_LONG_LOCK_MIN_EPOCHS = 250;
export const EARLY_UNLOCK_SLASH_MIN_BPS = 100n; // 1.00% base floor for decaying early-unlock slash
export const EARLY_UNLOCK_SLASH_RANGE_BPS = 900n; // +0%..9% linear over remaining/MAX_LOCK_EPOCHS -> 10.00% max
export const MAX_LOCK_TRIGGER_DUST_MICROS = 10_000n; // <= 0.01 POA trigger on DICE1:LP_LOCK goes to incentivePool

// Piecewise-linear anchor milestones (pure BigInt interpolation, zero cliff jumps)
export const CONVICTION_LOCK_CURVE = Object.freeze([
  Object.freeze({ epochs: 0, multiplierBps: 10000n }),
  Object.freeze({ epochs: 10, multiplierBps: 11000n }),
  Object.freeze({ epochs: 50, multiplierBps: 13500n }),
  Object.freeze({ epochs: 100, multiplierBps: 16000n }),
  Object.freeze({ epochs: 250, multiplierBps: 21500n }),
  Object.freeze({ epochs: 500, multiplierBps: 29000n }),
  Object.freeze({ epochs: 1000, multiplierBps: 40000n })
]);

export function lockMultiplierBps(remainingEpochs) {
  const e = Math.max(0, Math.min(MAX_LOCK_EPOCHS, Math.floor(Number(remainingEpochs || 0))));
  for (let i = 0; i < CONVICTION_LOCK_CURVE.length - 1; i++) {
    const lo = CONVICTION_LOCK_CURVE[i];
    const hi = CONVICTION_LOCK_CURVE[i + 1];
    if (e <= hi.epochs) {
      return lo.multiplierBps + ((hi.multiplierBps - lo.multiplierBps) * BigInt(e - lo.epochs)) / BigInt(hi.epochs - lo.epochs);
    }
  }
  return CONVICTION_MAX_BPS;
}

export function passiveTenureBonusBps(epochsHeld) {
  const held = Math.max(0, Math.floor(Number(epochsHeld || 0)));
  const bonus = BigInt(Math.floor(held / PASSIVE_EPOCHS_PER_STEP)) * PASSIVE_STEP_BPS;
  return bonus > PASSIVE_MAX_BONUS_BPS ? PASSIVE_MAX_BONUS_BPS : bonus;
}

export function earlyUnlockSlashBps(remainingEpochs) {
  const rem = Math.max(0, Math.min(MAX_LOCK_EPOCHS, Math.floor(Number(remainingEpochs || 0))));
  if (rem <= 0) return 0n;
  const maxE = BigInt(MAX_LOCK_EPOCHS);
  return EARLY_UNLOCK_SLASH_MIN_BPS + (EARLY_UNLOCK_SLASH_RANGE_BPS * BigInt(rem) + maxE - 1n) / maxE;
}

// Stake-to-Play VIP Rebate Tiers (based on conviction-weighted stake = stakeValue * convictionMultiplier)
export const VIP_TIERS = [
  { name: 'Tessellate Gold', minStakeMicros: 100_000n * MICROS_PER_POA, houseEdgeBps: 70n, rebateBps: 30n },
  { name: 'Silver Agent', minStakeMicros: 10_000n * MICROS_PER_POA, houseEdgeBps: 80n, rebateBps: 20n },
  { name: 'Bronze Staker', minStakeMicros: 1_000n * MICROS_PER_POA, houseEdgeBps: 90n, rebateBps: 10n },
  { name: 'Standard', minStakeMicros: 0n, houseEdgeBps: 100n, rebateBps: 0n }
];

export class BankrollEngine {
  constructor(options = {}) {
    this.dataDir = options.dataDir || null;
    this.externalPersistence = Boolean(options.externalPersistence);
    this.bankAddress = options.bankAddress || DEFAULT_BANK_ADDRESS;
    this.devReserveAddress = DEV_RESERVE_ADDRESS; // Locked to Max's PoA address
    this.devFeeMode = options.devFeeMode || process.env.POA_DICE_DEV_FEE_MODE || 'gross_and_earnings'; // 'gross_and_earnings' | 'net_profit_only'
    this.incentivePoolBps = BigInt(options.incentivePoolBps ?? INCENTIVE_POOL_BPS);
    this.maxBankrollCapMicros = toMicros(options.maxBankrollCapPoa ?? '500000000.000000');
    this.kellyMaxProfitBps = BigInt(options.kellyMaxProfitBps ?? KELLY_MAX_PROFIT_BPS);
    this.currentEpoch = Number(options.currentEpoch ?? 1);
    // Epoch length in seconds (default 1h). In chain mode the active leader auto-advances due epochs
    // (hybrid schedule), while operators may still call advanceEpoch (POST /api/epoch/advance) manually.
    this.epochLengthSeconds = Math.max(1, Number(options.epochLengthSeconds ?? process.env.POA_DICE_EPOCH_SECONDS ?? DEFAULT_EPOCH_LENGTH_SECONDS));
    this.epochStartedAt = Math.floor(Date.now() / 1000); // unix seconds; null when unknown (restored legacy state)

    // Core accounting buckets (all in BigInt micro-POA or share units)
    this.bankNavMicros = 0n; // Net LP equity (excluding devReserve, incentivePool, and pending payouts)
    this.lockedCollateralMicros = 0n; // Locked max profit + fees for in-flight unsettled bets
    this.totalShares = 0n; // Total active LP shares issued

    // Segregated 0.1% Dev Reserve under poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U
    this.devReserveMicros = 0n;
    this.totalDevEarnedMicros = 0n;
    this.totalDevSweptMicros = 0n;

    // Agent Staking Incentive Pool
    this.incentivePoolMicros = 0n;
    this.totalIncentivesDistributedMicros = 0n;

    // Multi-Game Registry & Per-Game Telemetry
    this.gameRegistry = options.gameRegistry || createDefaultGameRegistry();
    this.gameStats = new Map(); // gameId -> { bets, wins, volumeMicros }

    // Third-Party Frontend Builder Attribution & Segregated Fee-Share Reserve
    this.defaultBuilderFeeBps = BigInt(options.defaultBuilderFeeBps ?? DEFAULT_BUILDER_FEE_BPS);
    this.maxBuilderFeeBps = BigInt(options.maxBuilderFeeBps ?? MAX_BUILDER_FEE_BPS);
    this.builderApps = new Map(); // appId -> builder app record
    this.builderReserveMicros = 0n;
    this.totalBuilderEarnedMicros = 0n;
    this.totalBuilderSweptMicros = 0n;

    // Lifetime telemetry
    this.totalBetsCount = 0;
    this.totalVolumeMicros = 0n;
    this.totalPlayerWinsCount = 0;
    this.totalPlayerLossesCount = 0;
    this.netHouseProfitMicros = 0n; // Cumulative net profit added to LP bankroll

    // State maps
    this.lpPositions = new Map(); // address -> LP position object
    this.inFlightBets = new Map(); // betTxid -> locked bet object
    this.processedTxids = new Map(); // txid -> receipt summary (idempotency guard)
    this.playerNonces = new Map(); // address -> provably fair bet count
    this.playedKeys = new Set(); // uncapped set of distinct player poa1 addresses that have settled a bet
    this.playerClientSeeds = new Map(); // address -> clientSeed string
    this.withdrawalQueue = []; // FIFO queue when withdrawal > B_avail during in-flight bets
    this.outboundQueue = []; // Serialized outbound POA payout/refund/withdraw/dev-sweep txs
    this.betHistory = []; // Recent settled bets
    this.bankHistory = []; // Recent LP deposits/withdrawals/incentives
    this.chatMessages = []; // Verified human + agent chat messages
    this.batchReservations = new Map(); // batchId -> reserved bank exposure (micros), transient
    // betTxid -> settlement ticket claimed in the shared store (transient). When present, settleBet
    // uses the ticket's nonce / seed / roll instead of computing its own, so every instance agrees.
    this.settlementTickets = new Map();
    // Ledger-first reconciliation: bank outflows found on chain that this state did not create
    // (txid -> record). Each is booked exactly once (see applyRecoveredBetWin / applyRecoveredOutflow).
    this.recoveredOutflows = new Map();
    this._deferSave = false; // batch execution writes state once at the end

    this.seedManager = new SeedCommitManager(options.seedState || null);
    this.eventListeners = new Set();

    if (this.dataDir) {
      this._loadFromDisk();
    }
    if (options.initialBootstrapPoa && this.bankNavMicros === 0n && this.totalShares === 0n) {
      const bootstrapAddr = options.bootstrapAddress || DEV_RESERVE_ADDRESS;
      this.applyDeposit({
        txid: 'genesis_bootstrap_deposit_tx',
        address: bootstrapAddr,
        amountPoa: String(options.initialBootstrapPoa),
        lockEpochs: 0,
        isPoaMiner: true,
        ts: Math.floor(Date.now() / 1000)
      });
    }
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  _emit(type, payload) {
    const evt = {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      type,
      ts: Math.floor(Date.now() / 1000),
      payload
    };
    for (const fn of this.eventListeners) {
      try {
        fn(evt);
      } catch {
        // ignore listener errors
      }
    }
    return evt;
  }

  // -------------------------------------------------------------------------
  // Accounting Invariants & Share Math
  // -------------------------------------------------------------------------
  /**
   * Locked collateral is DERIVED, never accumulated: the lock of every bet being settled in this
   * process (inFlightBets) plus every exposure reservation held here (batchReservations). Nothing else
   * can be locked, so it can never drift (e.g. across a reload of the shared vault) or go negative.
   */
  derivedLockedMicros() {
    let sum = 0n;
    for (const b of this.inFlightBets.values()) sum += BigInt(b.lockAmountMicros || 0n);
    return sum + this.reservedExposureMicros;
  }

  _syncLocked() {
    this.lockedCollateralMicros = this.derivedLockedMicros();
    return this.lockedCollateralMicros;
  }

  get availableBankrollMicros() {
    const avail = this.bankNavMicros - this.lockedCollateralMicros;
    return avail > 0n ? avail : 0n;
  }

  get effectiveBankMicros() {
    return this.bankNavMicros + VIRTUAL_BANK_OFFSET_MICROS;
  }

  get effectiveTotalShares() {
    return this.totalShares + VIRTUAL_SHARE_OFFSET;
  }

  assertAccountingInvariant() {
    if (this.bankNavMicros < 0n) {
      throw new Error(`Accounting invariant failed: bankNavMicros (${this.bankNavMicros}) < 0`);
    }
    if (this.lockedCollateralMicros < 0n) {
      throw new Error(`Accounting invariant failed: lockedCollateralMicros (${this.lockedCollateralMicros}) < 0`);
    }
    if (this.lockedCollateralMicros > this.bankNavMicros) {
      throw new Error(
        `Accounting invariant failed: lockedCollateralMicros (${this.lockedCollateralMicros}) > bankNavMicros (${this.bankNavMicros})`
      );
    }
    if (this.devReserveMicros < 0n) {
      throw new Error(`Accounting invariant failed: devReserveMicros (${this.devReserveMicros}) < 0`);
    }
    if (this.incentivePoolMicros < 0n) {
      throw new Error(`Accounting invariant failed: incentivePoolMicros (${this.incentivePoolMicros}) < 0`);
    }
    if (this.builderReserveMicros < 0n) {
      throw new Error(`Accounting invariant failed: builderReserveMicros (${this.builderReserveMicros}) < 0`);
    }
    let sumBuilderAccrued = 0n;
    for (const app of this.builderApps.values()) {
      if (app.accruedMicros < 0n) throw new Error(`Negative builder reserve for app ${app.appId}`);
      sumBuilderAccrued += app.accruedMicros;
    }
    if (sumBuilderAccrued !== this.builderReserveMicros) {
      throw new Error(
        `Builder reserve invariant failed: sum(builderApps.accruedMicros)=${sumBuilderAccrued} !== builderReserveMicros=${this.builderReserveMicros}`
      );
    }
    let sumShares = 0n;
    for (const pos of this.lpPositions.values()) {
      if (pos.shares < 0n) throw new Error(`Negative LP shares for ${pos.address}`);
      sumShares += pos.shares;
    }
    if (sumShares !== this.totalShares) {
      throw new Error(`Share invariant failed: sum(lpPositions.shares)=${sumShares} !== totalShares=${this.totalShares}`);
    }
    return true;
  }

  /**
   * Shares minted for a deposit. While real shares and real NAV exist, mint at the real price
   * (totalShares / NAV, rounded down, so existing LPs are never diluted). The virtual offset is used
   * only to price the first deposit (or a fully drained bank), which is what it is for.
   */
  sharesForDepositMicros(depositMicros) {
    const d = BigInt(depositMicros);
    if (d <= 0n) return 0n;
    if (this.totalShares > 0n && this.bankNavMicros > 0n) return (d * this.totalShares) / this.bankNavMicros;
    return (d * this.effectiveTotalShares) / this.effectiveBankMicros;
  }

  /**
   * POA value of LP shares: exactly NAV * shares / totalShares, rounded down. The sum over all LPs can
   * never exceed NAV (the old virtual-offset formula overstated value whenever the share price fell
   * below its initial 1.0, e.g. 9.960359 for a 9.956395 NAV after one player win).
   */
  microsForShares(shares) {
    const s = BigInt(shares);
    if (s <= 0n) return 0n;
    if (this.totalShares > 0n) return (s * this.bankNavMicros) / this.totalShares;
    return (s * this.effectiveBankMicros) / this.effectiveTotalShares;
  }

  convictionBreakdown(pos) {
    if (!pos || pos.shares <= 0n) {
      return {
        epochsHeld: 0,
        lockRemainingEpochs: 0,
        lockBonusBps: 0n,
        passiveBonusBps: 0n,
        totalBps: CONVICTION_BASE_BPS
      };
    }
    const epochsHeld = Math.max(0, this.currentEpoch - (pos.stakedAtEpoch || this.currentEpoch));
    const lockRemainingEpochs = Math.max(0, (pos.lockUntilEpoch || 0) - this.currentEpoch);
    const lockBonusBps = lockMultiplierBps(lockRemainingEpochs) - CONVICTION_BASE_BPS;
    const passiveBonusBps = passiveTenureBonusBps(epochsHeld);
    const rawTotal = CONVICTION_BASE_BPS + lockBonusBps + passiveBonusBps;
    const totalBps = rawTotal > CONVICTION_MAX_BPS ? CONVICTION_MAX_BPS : rawTotal;
    return { epochsHeld, lockRemainingEpochs, lockBonusBps, passiveBonusBps, totalBps };
  }

  convictionMultiplierBps(pos) {
    return this.convictionBreakdown(pos).totalBps;
  }

  _vipTierForWeightedStake(stakeValueMicros, convBps = CONVICTION_BASE_BPS) {
    const weightedMicros = (BigInt(stakeValueMicros) * BigInt(convBps)) / CONVICTION_BASE_BPS;
    for (const tier of VIP_TIERS) {
      if (weightedMicros >= tier.minStakeMicros) {
        return {
          tierName: tier.name,
          stakeValueMicros: BigInt(stakeValueMicros).toString(),
          stakeValuePoa: fromMicros(stakeValueMicros),
          effectiveStakeMicros: weightedMicros.toString(),
          effectiveStakePoa: fromMicros(weightedMicros),
          convictionMultiplier: `${(Number(convBps) / 10000).toFixed(2)}x`,
          houseEdgeBps: Number(tier.houseEdgeBps),
          houseEdgePercent: (Number(tier.houseEdgeBps) / 100).toFixed(2),
          rebateBps: Number(tier.rebateBps)
        };
      }
    }
    return {
      tierName: 'Standard',
      stakeValueMicros: '0',
      stakeValuePoa: '0.000000',
      effectiveStakeMicros: '0',
      effectiveStakePoa: '0.000000',
      convictionMultiplier: '1.00x',
      houseEdgeBps: 100,
      houseEdgePercent: '1.00',
      rebateBps: 0
    };
  }

  getVipTierForAddress(address) {
    const pos = this.lpPositions.get(address);
    const stakeValueMicros = pos ? this.microsForShares(pos.shares) : 0n;
    const convBps = pos ? this.convictionMultiplierBps(pos) : CONVICTION_BASE_BPS;
    return this._vipTierForWeightedStake(stakeValueMicros, convBps);
  }

  // -------------------------------------------------------------------------
  // LP Bankroll Deposits & Withdrawals
  // -------------------------------------------------------------------------
  quoteDeposit({ address = '', amountPoa, lockEpochs = 0 }) {
    const amountMicros = toMicros(amountPoa);
    if (amountMicros < MIN_DEPOSIT_MICROS) {
      return {
        valid: false,
        error: `Minimum bank deposit is ${fromMicros(MIN_DEPOSIT_MICROS)} POA`,
        minDepositPoa: fromMicros(MIN_DEPOSIT_MICROS)
      };
    }
    if (this.bankNavMicros + amountMicros > this.maxBankrollCapMicros) {
      return {
        valid: false,
        error: `Deposit exceeds bankroll cap (${fromMicros(this.maxBankrollCapMicros)} POA)`,
        maxRemainingDepositPoa: fromMicros(
          this.maxBankrollCapMicros > this.bankNavMicros ? this.maxBankrollCapMicros - this.bankNavMicros : 0n
        )
      };
    }

    const mintedShares = this.sharesForDepositMicros(amountMicros);
    if (mintedShares <= 0n) {
      return {
        valid: false,
        error: 'Deposit amount too small to mint positive bank shares'
      };
    }

    const existingPos = address ? this.lpPositions.get(address) : null;
    const prevShares = existingPos ? existingPos.shares : 0n;
    const newAddressShares = prevShares + mintedShares;
    const newTotalShares = this.totalShares + mintedShares;
    const newEffectiveTotalShares = newTotalShares + VIRTUAL_SHARE_OFFSET;
    const newBankNavMicros = this.bankNavMicros + amountMicros;
    const newEffectiveBankMicros = newBankNavMicros + VIRTUAL_BANK_OFFSET_MICROS;

    // Ownership % of LP shares and of total pool (with virtual offset)
    const ownershipOfLpPct = newTotalShares > 0n ? Number((newAddressShares * 1000000n) / newTotalShares) / 10000 : 0;
    const ownershipEffectivePct = Number((newAddressShares * 1000000n) / newEffectiveTotalShares) / 10000;

    // Immediate redemption value if redeemed right after deposit (before exit fee): NAV * shares / total
    const immediateRedeemableMicros = (newAddressShares * newBankNavMicros) / newTotalShares;

    // Projected redemption value at various bankroll growth levels (+0%, +10%, +25%, +50%, +100%)
    const projections = [0, 10, 25, 50, 100].map((growthPct) => {
      const projectedBank = newBankNavMicros + (newBankNavMicros * BigInt(growthPct)) / 100n;
      const projectedValueMicros = (newAddressShares * projectedBank) / newTotalShares;
      const netGainMicros =
        projectedValueMicros > (existingPos ? existingPos.netInvestedMicros : 0n) + amountMicros
          ? projectedValueMicros - ((existingPos ? existingPos.netInvestedMicros : 0n) + amountMicros)
          : 0n;
      return {
        bankrollGrowthPercent: growthPct,
        projectedBankNavPoa: fromMicros(newBankNavMicros + (newBankNavMicros * BigInt(growthPct)) / 100n),
        projectedPositionValuePoa: fromMicros(projectedValueMicros),
        projectedNetProfitPoa: fromMicros(netGainMicros)
      };
    });

    const lockE = Math.max(0, Math.min(MAX_LOCK_EPOCHS, Math.floor(Number(lockEpochs || 0))));
    const prevLockUntil = existingPos && prevShares > 0n ? Number(existingPos.lockUntilEpoch || 0) : 0;
    const projectedLockUntil = Math.max(prevLockUntil, this.currentEpoch + lockE);
    const projectedLockRem = Math.max(0, projectedLockUntil - this.currentEpoch);
    const projectedStakedAt =
      existingPos && prevShares > 0n
        ? Number((prevShares * BigInt(existingPos.stakedAtEpoch || this.currentEpoch) + mintedShares * BigInt(this.currentEpoch)) / newAddressShares)
        : this.currentEpoch;
    const projectedHeld = Math.max(0, this.currentEpoch - projectedStakedAt);
    const rawProjectedBps = lockMultiplierBps(projectedLockRem) + passiveTenureBonusBps(projectedHeld);
    const projectedConvBps = rawProjectedBps > CONVICTION_MAX_BPS ? CONVICTION_MAX_BPS : rawProjectedBps;
    const initialLockBps = lockMultiplierBps(lockE);
    const initialConvictionMultiplier = (Number(initialLockBps) / 10000).toFixed(2);
    const projectedConvictionMultiplier = (Number(projectedConvBps) / 10000).toFixed(2);
    const unlockedVip = this._vipTierForWeightedStake(immediateRedeemableMicros, projectedConvBps);
    const slashIfForcedNowBps = earlyUnlockSlashBps(projectedLockRem);
    const referralBonusBps = projectedLockRem >= REFERRAL_LONG_LOCK_MIN_EPOCHS ? REFERRAL_LONG_LOCK_BPS : REFERRAL_BASE_BPS;

    return {
      valid: true,
      depositPoa: fromMicros(amountMicros),
      depositMicros: amountMicros.toString(),
      sharesMinted: mintedShares.toString(),
      newAddressShares: newAddressShares.toString(),
      newTotalShares: newTotalShares.toString(),
      shareOfLpPoolPercent: ownershipOfLpPct.toFixed(4),
      shareOfEffectiveBankPercent: ownershipEffectivePct.toFixed(4),
      immediateRedeemablePoa: fromMicros(immediateRedeemableMicros),
      effectiveVipStakePoa: unlockedVip.effectiveStakePoa,
      earlyExitFeePercent: '0.10',
      afterOneEpochExitFeePercent: '0.00',
      earlyUnlockSlashBps: Number(slashIfForcedNowBps),
      earlyUnlockSlashPercent: (Number(slashIfForcedNowBps) / 100).toFixed(2),
      lockEpochs: lockE,
      projectedLockUntilEpoch: projectedLockUntil,
      projectedLockRemainingEpochs: projectedLockRem,
      extendsExistingLock: Boolean(prevShares > 0n && projectedLockUntil > Math.max(this.currentEpoch, prevLockUntil)),
      initialConvictionMultiplier: `${initialConvictionMultiplier}x`,
      projectedConvictionMultiplier: `${projectedConvictionMultiplier}x`,
      referralBonusPercent: (Number(referralBonusBps) / 100).toFixed(0),
      unlockedVipTier: {
        name: unlockedVip.tierName,
        houseEdgePercent: unlockedVip.houseEdgePercent,
        rebateBps: unlockedVip.rebateBps,
        effectiveStakePoa: unlockedVip.effectiveStakePoa
      },
      projections
    };
  }

  applyDeposit({
    txid,
    address,
    amountPoa,
    lockEpochs = 0,
    referrer = null,
    isPoaMiner = false,
    ts = Math.floor(Date.now() / 1000)
  }) {
    if (!txid) throw new Error('txid is required for deposit idempotency');
    if (this.processedTxids.has(txid)) {
      return { idempotent: true, ...this.processedTxids.get(txid) };
    }
    if (!isValidPoaAddress(address)) {
      throw new Error(`Invalid depositor POA address: ${address}`);
    }
    const quote = this.quoteDeposit({ address, amountPoa, lockEpochs });
    if (!quote.valid) {
      throw new Error(quote.error);
    }

    const amountMicros = toMicros(amountPoa);
    const mintedShares = BigInt(quote.sharesMinted);
    const lockE = Math.max(0, Math.min(1000, Number(lockEpochs || 0)));

    let pos = this.lpPositions.get(address);
    if (!pos) {
      pos = {
        address,
        shares: 0n,
        principalDepositedMicros: 0n,
        principalWithdrawnMicros: 0n,
        yieldWithdrawnMicros: 0n,
        netInvestedMicros: 0n,
        incentivesEarnedMicros: 0n,
        referralEarnedMicros: 0n,
        stakedAtEpoch: this.currentEpoch,
        lastDepositEpoch: this.currentEpoch,
        lockUntilEpoch: this.currentEpoch + lockE,
        referrer: referrer && isValidPoaAddress(referrer) && referrer !== address ? referrer : null,
        isPoaMiner: Boolean(isPoaMiner),
        updatedAt: ts
      };
      this.lpPositions.set(address, pos);
    } else {
      // Share-weighted conviction epoch blending + strict anti-JIT lastDepositEpoch stamp
      if (pos.shares === 0n) {
        pos.stakedAtEpoch = this.currentEpoch;
      } else {
        const weightedEpoch =
          (pos.shares * BigInt(pos.stakedAtEpoch || this.currentEpoch) +
            mintedShares * BigInt(this.currentEpoch)) /
          (pos.shares + mintedShares);
        pos.stakedAtEpoch = Number(weightedEpoch);
      }
      pos.lastDepositEpoch = this.currentEpoch;
      if (this.currentEpoch + lockE > pos.lockUntilEpoch) {
        pos.lockUntilEpoch = this.currentEpoch + lockE;
      }
      if (!pos.referrer && referrer && isValidPoaAddress(referrer) && referrer !== address) {
        pos.referrer = referrer;
      }
      if (isPoaMiner) pos.isPoaMiner = true;
      pos.updatedAt = ts;
    }

    pos.shares += mintedShares;
    pos.principalDepositedMicros += amountMicros;
    pos.netInvestedMicros += amountMicros;

    this.bankNavMicros += amountMicros;
    this.totalShares += mintedShares;

    this.assertAccountingInvariant();
    this._processWithdrawalQueue();

    const receipt = {
      action: 'LP_DEPOSIT',
      txid,
      address,
      depositPoa: fromMicros(amountMicros),
      sharesMinted: mintedShares.toString(),
      totalAddressShares: pos.shares.toString(),
      shareOfLpPoolPercent: quote.shareOfLpPoolPercent,
      bankNavPoa: fromMicros(this.bankNavMicros),
      availableBankrollPoa: fromMicros(this.availableBankrollMicros),
      lockUntilEpoch: pos.lockUntilEpoch,
      ts
    };
    this.processedTxids.set(txid, receipt);
    this.bankHistory.unshift(receipt);
    if (this.bankHistory.length > 200) this.bankHistory.pop();

    this._saveToDisk();
    this._emit('bank.deposit', receipt);
    return receipt;
  }

  _maxClaimableYield(pos) {
    const posValue = this.microsForShares(pos.shares);
    const costBasis =
      pos.principalDepositedMicros > pos.principalWithdrawnMicros
        ? pos.principalDepositedMicros - pos.principalWithdrawnMicros
        : 0n;
    const unrealizedGain = posValue > costBasis ? posValue - costBasis : 0n;
    if (unrealizedGain <= 0n || pos.shares <= 0n) return { unrealizedGain: 0n, maxYieldShares: 0n, costBasis, posValue };
    let shares =
      this.totalShares > 0n && this.bankNavMicros > 0n
        ? (unrealizedGain * this.totalShares) / this.bankNavMicros
        : (unrealizedGain * this.effectiveTotalShares) / this.effectiveBankMicros;
    if (shares > pos.shares) shares = pos.shares;
    while (shares > 0n && this.microsForShares(shares) > unrealizedGain) shares -= 1n;
    return { unrealizedGain, maxYieldShares: shares, costBasis, posValue };
  }

  applyExtendLock({ txid, address, lockEpochs, triggerMicros = 0n, ts = Math.floor(Date.now() / 1000) }) {
    if (!txid) throw new Error('txid is required for extend-lock idempotency');
    if (this.processedTxids.has(txid)) {
      return { idempotent: true, ...this.processedTxids.get(txid) };
    }
    if (!isValidPoaAddress(address)) {
      throw new Error(`Invalid staker POA address: ${address}`);
    }
    const lockE = Number(lockEpochs);
    if (!Number.isInteger(lockE) || lockE < 1 || lockE > MAX_LOCK_EPOCHS) {
      throw new Error(`Lock extension must be a whole number of epochs from 1 to ${MAX_LOCK_EPOCHS}`);
    }
    const trig = BigInt(triggerMicros || 0n);
    if (trig < 0n) throw new Error('triggerMicros cannot be negative');
    // Guard against accidentally sending a full deposit with an LP_LOCK memo: mint LP shares instead of donating it.
    if (trig >= MIN_DEPOSIT_MICROS) {
      return this.applyDeposit({ txid, address, amountPoa: fromMicros(trig), lockEpochs: lockE, ts });
    }
    if (trig > MAX_LOCK_TRIGGER_DUST_MICROS) {
      throw new Error(
        `LP_LOCK expects a 0.000001 POA trigger transfer (got ${fromMicros(trig)} POA); use LP_ADD to deposit additional principal`
      );
    }
    const pos = this.lpPositions.get(address);
    if (!pos || pos.shares <= 0n) {
      throw new Error('Address holds no active LP shares in the bank to lock');
    }
    const prevLockUntil = Number(pos.lockUntilEpoch || 0);
    const baseline = Math.max(this.currentEpoch, prevLockUntil);
    const targetLockUntil = this.currentEpoch + lockE;
    if (targetLockUntil <= baseline) {
      throw new Error(
        `New lock (epoch ${targetLockUntil}) must extend beyond current lock expiry (epoch ${baseline}; active locks cannot be shortened)`
      );
    }
    const prevMultBps = this.convictionMultiplierBps(pos);
    pos.lockUntilEpoch = targetLockUntil;
    pos.updatedAt = ts;
    if (trig > 0n) {
      // Credit the tiny 0.000001 POA trigger straight into the incentive pool so ledger totals stay exact with zero outbound tx.
      this.incentivePoolMicros += trig;
    }
    const newMultBps = this.convictionMultiplierBps(pos);
    this.assertAccountingInvariant();
    const receipt = {
      action: 'LP_LOCK_EXTENDED',
      txid,
      address,
      lockEpochs: lockE,
      previousLockUntilEpoch: prevLockUntil,
      lockUntilEpoch: targetLockUntil,
      previousConvictionMultiplier: `${(Number(prevMultBps) / 10000).toFixed(2)}x`,
      convictionMultiplier: `${(Number(newMultBps) / 10000).toFixed(2)}x`,
      triggerCreditedToPoolPoa: fromMicros(trig),
      vipTier: this.getVipTierForAddress(address),
      ts
    };
    this.processedTxids.set(txid, receipt);
    this.bankHistory.unshift(receipt);
    if (this.bankHistory.length > 200) this.bankHistory.pop();
    this._saveToDisk();
    this._emit('bank.lock_extended', receipt);
    return receipt;
  }

  quoteWithdraw({ address, sharesToRedeem = null, bpsToRedeem = null, mode = 'ALL', forceEarly = false, claimYieldOnly = false }) {
    const pos = this.lpPositions.get(address);
    if (!pos || pos.shares <= 0n) {
      return { valid: false, error: 'Address holds no active LP shares in the bank' };
    }
    const upperMode = String(mode || 'ALL').toUpperCase();
    const isYieldMode = Boolean(claimYieldOnly || upperMode === 'YIELD');
    const lockRemaining = Math.max(0, (pos.lockUntilEpoch || 0) - this.currentEpoch);
    const isLocked = lockRemaining > 0;
    const lastDepEpoch = pos.lastDepositEpoch ?? pos.stakedAtEpoch ?? this.currentEpoch;
    const sameEpochExit = this.currentEpoch <= lastDepEpoch;
    const slashBpsIfForced = earlyUnlockSlashBps(lockRemaining);

    if (isLocked && isYieldMode && sameEpochExit) {
      return {
        valid: false,
        code: 'yield_claim_cooldown',
        error: 'Wait at least 1 epoch after depositing before claiming yield from a locked position'
      };
    }

    if (isLocked && !isYieldMode && !forceEarly) {
      const pct = (Number(slashBpsIfForced) / 100).toFixed(2);
      return {
        valid: false,
        code: 'position_locked',
        isLocked: true,
        lockUntilEpoch: pos.lockUntilEpoch,
        lockRemainingEpochs: lockRemaining,
        earlyUnlockSlashBps: Number(slashBpsIfForced),
        earlyUnlockSlashPercent: pct,
        error: `Position is conviction-locked until epoch ${pos.lockUntilEpoch} (current epoch: ${this.currentEpoch}; ${lockRemaining} epoch${lockRemaining === 1 ? '' : 's'} remaining). Claim yield above principal with no slash, or opt in with force_early=true (:force=1) to exit early with a ${pct}% slash routed to the Incentive Pool.`
      };
    }

    const { unrealizedGain, maxYieldShares } = this._maxClaimableYield(pos);
    let redeemShares = pos.shares;
    if (sharesToRedeem !== null && sharesToRedeem !== undefined && String(sharesToRedeem) !== '') {
      redeemShares = BigInt(sharesToRedeem);
    } else if (upperMode === 'YIELD') {
      redeemShares = maxYieldShares;
    } else if (bpsToRedeem !== null && bpsToRedeem !== undefined) {
      const bps = BigInt(Math.max(1, Math.min(10000, Number(bpsToRedeem))));
      redeemShares = (pos.shares * bps) / 10000n;
    } else if (upperMode !== 'ALL') {
      return { valid: false, error: 'Specify mode="ALL", mode="YIELD", sharesToRedeem, or bpsToRedeem (1..10000)' };
    }

    if (redeemShares <= 0n || redeemShares > pos.shares) {
      return {
        valid: false,
        error: isYieldMode ? 'No yield to claim yet (position value is at or below principal)' : `Invalid sharesToRedeem (${redeemShares}); you hold ${pos.shares} shares`
      };
    }

    const grossMicros = this.microsForShares(redeemShares);
    if (grossMicros <= 0n) {
      return { valid: false, error: 'Redeemable value rounds to 0 micro-POA' };
    }

    if (isLocked && isYieldMode && grossMicros > unrealizedGain) {
      return {
        valid: false,
        code: 'exceeds_claimable_yield',
        claimableYieldPoa: fromMicros(unrealizedGain),
        maxYieldShares: maxYieldShares.toString(),
        error: `Requested claim (${fromMicros(grossMicros)} POA) exceeds claimable yield (${fromMicros(unrealizedGain)} POA) above locked principal`
      };
    }

    const applySlash = Boolean(isLocked && !isYieldMode && forceEarly);
    const earlyUnlockSlashBpsApplied = applySlash ? slashBpsIfForced : 0n;
    const earlyUnlockSlashMicros = applySlash ? (grossMicros * earlyUnlockSlashBpsApplied + 9999n) / 10000n : 0n;
    const exitFeeBps = !applySlash && sameEpochExit ? EARLY_EXIT_FEE_BPS : 0n;
    const exitFeeMicros = (grossMicros * exitFeeBps) / 10000n;
    const totalDeductionMicros = earlyUnlockSlashMicros + exitFeeMicros;
    if (totalDeductionMicros >= grossMicros) {
      return { valid: false, error: 'Withdrawal amount is too small after exit fee / early-unlock slash' };
    }
    const netPayoutMicros = grossMicros - totalDeductionMicros;
    const instant = grossMicros <= this.availableBankrollMicros;

    const remainingShares = pos.shares - redeemShares;
    const remainingTotalShares = this.totalShares - redeemShares;
    const newShareOfLpPercent =
      remainingTotalShares > 0n ? Number((remainingShares * 1000000n) / remainingTotalShares) / 10000 : 0;

    return {
      valid: true,
      address,
      isLocked,
      lockRemainingEpochs: lockRemaining,
      forcedEarlyExit: applySlash,
      claimYieldOnly: isYieldMode,
      sharesRedeemed: redeemShares.toString(),
      remainingShares: remainingShares.toString(),
      grossValuePoa: fromMicros(grossMicros),
      grossValueMicros: grossMicros.toString(),
      earlyExitFeeBps: Number(exitFeeBps),
      earlyExitFeePoa: fromMicros(exitFeeMicros),
      earlyUnlockSlashBps: Number(earlyUnlockSlashBpsApplied),
      earlyUnlockSlashPercent: (Number(earlyUnlockSlashBpsApplied) / 100).toFixed(2),
      earlyUnlockSlashPoa: fromMicros(earlyUnlockSlashMicros),
      netPayoutPoa: fromMicros(netPayoutMicros),
      netPayoutMicros: netPayoutMicros.toString(),
      instant,
      willQueueForInFlightBets: !instant,
      newShareOfLpPercent: newShareOfLpPercent.toFixed(4)
    };
  }

  applyWithdraw({
    txid,
    address,
    sharesToRedeem = null,
    bpsToRedeem = null,
    mode = 'ALL',
    forceEarly = false,
    claimYieldOnly = false,
    triggerRefundMicros = 0n,
    ts = Math.floor(Date.now() / 1000)
  }) {
    if (!txid) throw new Error('txid is required for withdrawal idempotency');
    if (this.processedTxids.has(txid)) {
      return { idempotent: true, ...this.processedTxids.get(txid) };
    }
    if (!isValidPoaAddress(address)) {
      throw new Error(`Invalid withdrawer POA address: ${address}`);
    }

    const quote = this.quoteWithdraw({ address, sharesToRedeem, bpsToRedeem, mode, forceEarly, claimYieldOnly });
    if (!quote.valid) {
      throw new Error(quote.error);
    }

    const redeemShares = BigInt(quote.sharesRedeemed);
    if (!quote.instant) {
      // Queue FIFO until in-flight bets release lockedCollateralMicros
      const queuedItem = {
        action: 'LP_WITHDRAW_QUEUED',
        txid,
        address,
        sharesToRedeem: redeemShares.toString(),
        forceEarly: Boolean(forceEarly),
        claimYieldOnly: Boolean(claimYieldOnly || String(mode || '').toUpperCase() === 'YIELD'),
        triggerRefundMicros: BigInt(triggerRefundMicros).toString(),
        estimatedNetPayoutPoa: quote.netPayoutPoa,
        queuedAt: ts,
        status: 'QUEUED'
      };
      this.withdrawalQueue.push(queuedItem);
      this.processedTxids.set(txid, queuedItem);
      this._saveToDisk();
      this._emit('bank.withdraw_queued', queuedItem);
      return queuedItem;
    }

    return this._executeImmediateWithdraw({
      txid,
      address,
      redeemShares,
      forceEarly: Boolean(forceEarly),
      claimYieldOnly: Boolean(claimYieldOnly || String(mode || '').toUpperCase() === 'YIELD'),
      triggerRefundMicros: BigInt(triggerRefundMicros),
      ts
    });
  }

  _executeImmediateWithdraw({ txid, address, redeemShares, forceEarly = false, claimYieldOnly = false, triggerRefundMicros = 0n, ts }) {
    const pos = this.lpPositions.get(address);
    const { unrealizedGain: unrealizedGainBefore } = this._maxClaimableYield(pos);

    const grossMicros = this.microsForShares(redeemShares);
    const lockRemaining = Math.max(0, (pos.lockUntilEpoch || 0) - this.currentEpoch);
    const isLocked = lockRemaining > 0;
    const lastDepEpoch = pos.lastDepositEpoch ?? pos.stakedAtEpoch ?? this.currentEpoch;
    const sameEpochExit = this.currentEpoch <= lastDepEpoch;
    const applySlash = Boolean(isLocked && !claimYieldOnly && forceEarly);
    const slashBps = applySlash ? earlyUnlockSlashBps(lockRemaining) : 0n;
    const slashMicros = applySlash ? (grossMicros * slashBps + 9999n) / 10000n : 0n;
    const exitFeeBps = !applySlash && sameEpochExit ? EARLY_EXIT_FEE_BPS : 0n;
    const exitFeeMicros = (grossMicros * exitFeeBps) / 10000n;
    const netPayoutMicros = grossMicros - slashMicros - exitFeeMicros;
    if (netPayoutMicros <= 0n) {
      throw new Error('Withdrawal amount is too small after exit fee / early-unlock slash');
    }

    // Deduct realized yield above cost basis first so pure yield claims never erode staked principal.
    const burnedBeforeFees = claimYieldOnly ? netPayoutMicros : grossMicros;
    const yieldPortion = burnedBeforeFees <= unrealizedGainBefore ? burnedBeforeFees : unrealizedGainBefore;
    const principalPortion = burnedBeforeFees - yieldPortion;

    pos.shares -= redeemShares;
    if (pos.shares === 0n) {
      pos.lockUntilEpoch = 0;
    }
    pos.yieldWithdrawnMicros = (pos.yieldWithdrawnMicros || 0n) + (claimYieldOnly ? netPayoutMicros : yieldPortion);
    pos.principalWithdrawnMicros += principalPortion;
    pos.netInvestedMicros = pos.netInvestedMicros > principalPortion ? pos.netInvestedMicros - principalPortion : 0n;
    pos.updatedAt = ts;

    this.totalShares -= redeemShares;
    if (slashMicros > 0n) {
      // Early-unlock slash flows directly out of redeemed NAV equity into the Incentive Pool for stayers.
      this.bankNavMicros -= grossMicros;
      this.incentivePoolMicros += slashMicros;
    } else {
      // Notice: exitFeeMicros stays inside bankNavMicros, increasing share value for remaining LPs!
      this.bankNavMicros -= netPayoutMicros;
    }

    const totalOutboundMicros = netPayoutMicros + triggerRefundMicros;
    const outboundTx = this._enqueueOutboundTransfer({
      sourceTxid: txid,
      kind: 'LP_WITHDRAW_PAYOUT',
      to: address, // Strictly pinned to LP's own poa1... address
      amountMicros: totalOutboundMicros,
      memo: `DICE1:PAYOUT:LP_WITHDRAW:${txid.slice(0, 16)}:net=${fromMicros(netPayoutMicros)}`
    });

    this.assertAccountingInvariant();

    const receipt = {
      action: 'LP_WITHDRAW',
      status: 'COMPLETED',
      txid,
      address,
      forcedEarlyExit: applySlash,
      claimYieldOnly: Boolean(claimYieldOnly),
      sharesRedeemed: redeemShares.toString(),
      remainingShares: pos.shares.toString(),
      grossValuePoa: fromMicros(grossMicros),
      exitFeeRetainedByPoolPoa: fromMicros(exitFeeMicros),
      earlyUnlockSlashBps: Number(slashBps),
      earlyUnlockSlashToIncentivePoolPoa: fromMicros(slashMicros),
      netPayoutPoa: fromMicros(netPayoutMicros),
      triggerRefundPoa: fromMicros(triggerRefundMicros),
      totalSentPoa: fromMicros(totalOutboundMicros),
      payoutOrderId: outboundTx.orderId,
      bankNavPoa: fromMicros(this.bankNavMicros),
      incentivePoolPoa: fromMicros(this.incentivePoolMicros),
      ts
    };

    this.processedTxids.set(txid, receipt);
    this.bankHistory.unshift(receipt);
    if (this.bankHistory.length > 200) this.bankHistory.pop();

    this._saveToDisk();
    this._emit('bank.withdraw', receipt);
    return receipt;
  }

  _processWithdrawalQueue() {
    if (!this.withdrawalQueue.length) return [];
    const executed = [];
    const remaining = [];
    for (const item of this.withdrawalQueue) {
      const pos = this.lpPositions.get(item.address);
      if (!pos || pos.shares <= 0n) continue;
      const reqShares = BigInt(item.sharesToRedeem);
      let redeemShares = reqShares > pos.shares ? pos.shares : reqShares;
      const isLocked = this.currentEpoch < (pos.lockUntilEpoch || 0);
      if (isLocked && item.claimYieldOnly) {
        const { maxYieldShares } = this._maxClaimableYield(pos);
        if (maxYieldShares <= 0n) {
          remaining.push(item);
          continue;
        }
        if (redeemShares > maxYieldShares) redeemShares = maxYieldShares;
      } else if (isLocked && !item.forceEarly) {
        remaining.push(item);
        continue;
      }
      const grossMicros = this.microsForShares(redeemShares);
      if (grossMicros <= this.availableBankrollMicros) {
        const res = this._executeImmediateWithdraw({
          txid: item.txid,
          address: item.address,
          redeemShares,
          forceEarly: Boolean(item.forceEarly),
          claimYieldOnly: Boolean(item.claimYieldOnly),
          triggerRefundMicros: BigInt(item.triggerRefundMicros || 0),
          ts: Math.floor(Date.now() / 1000)
        });
        executed.push(res);
      } else {
        remaining.push(item);
      }
    }
    this.withdrawalQueue = remaining;
    return executed;
  }

  getLpPosition(address) {
    const pos = this.lpPositions.get(address);
    if (!pos || pos.shares <= 0n) {
      return {
        address,
        hasPosition: false,
        shares: '0',
        shareOfLpPoolPercent: '0.0000',
        currentValuePoa: '0.000000',
        principalDepositedPoa: pos ? fromMicros(pos.principalDepositedMicros) : '0.000000',
        principalWithdrawnPoa: pos ? fromMicros(pos.principalWithdrawnMicros) : '0.000000',
        netPrincipalPoa: '0.000000',
        yieldWithdrawnPoa: pos ? fromMicros(pos.yieldWithdrawnMicros || 0n) : '0.000000',
        claimableYieldPoa: '0.000000',
        unrealizedPnlPoa: '0.000000',
        convictionMultiplier: '1.00x',
        vipTier: this.getVipTierForAddress(address)
      };
    }
    const currentValueMicros = this.microsForShares(pos.shares);
    const shareOfLpPct = this.totalShares > 0n ? Number((pos.shares * 1000000n) / this.totalShares) / 10000 : 0;
    const yieldWithdrawn = pos.yieldWithdrawnMicros || 0n;
    const totalRealizedAndCurrent = currentValueMicros + pos.principalWithdrawnMicros + yieldWithdrawn;
    const netPnlMicros = totalRealizedAndCurrent - pos.principalDepositedMicros;
    const costBasisMicros =
      pos.principalDepositedMicros > pos.principalWithdrawnMicros
        ? pos.principalDepositedMicros - pos.principalWithdrawnMicros
        : 0n;
    const claimableYieldMicros = currentValueMicros > costBasisMicros ? currentValueMicros - costBasisMicros : 0n;
    const breakdown = this.convictionBreakdown(pos);
    const convBps = breakdown.totalBps;
    const isLocked = breakdown.lockRemainingEpochs > 0;
    const slashBps = earlyUnlockSlashBps(breakdown.lockRemainingEpochs);
    const refRateBps = breakdown.lockRemainingEpochs >= REFERRAL_LONG_LOCK_MIN_EPOCHS ? REFERRAL_LONG_LOCK_BPS : REFERRAL_BASE_BPS;

    return {
      address,
      hasPosition: true,
      shares: pos.shares.toString(),
      shareOfLpPoolPercent: shareOfLpPct.toFixed(4),
      currentValuePoa: fromMicros(currentValueMicros),
      currentValueMicros: currentValueMicros.toString(),
      principalDepositedPoa: fromMicros(pos.principalDepositedMicros),
      principalWithdrawnPoa: fromMicros(pos.principalWithdrawnMicros),
      netPrincipalPoa: fromMicros(costBasisMicros),
      yieldWithdrawnPoa: fromMicros(yieldWithdrawn),
      claimableYieldPoa: fromMicros(claimableYieldMicros),
      netPnlPoa: fromMicros(netPnlMicros),
      incentivesEarnedPoa: fromMicros(pos.incentivesEarnedMicros),
      referralEarnedPoa: fromMicros(pos.referralEarnedMicros),
      stakedAtEpoch: pos.stakedAtEpoch,
      lockUntilEpoch: pos.lockUntilEpoch,
      isLocked,
      lockRemainingEpochs: breakdown.lockRemainingEpochs,
      epochsHeld: breakdown.epochsHeld,
      earlyUnlockSlashBps: Number(slashBps),
      earlyUnlockSlashPercent: (Number(slashBps) / 100).toFixed(2),
      referralRatePercent: (Number(refRateBps) / 100).toFixed(0),
      convictionMultiplier: `${(Number(convBps) / 10000).toFixed(2)}x`,
      convictionLockBonus: `+${(Number(breakdown.lockBonusBps) / 10000).toFixed(2)}x`,
      convictionPassiveBonus: `+${(Number(breakdown.passiveBonusBps) / 10000).toFixed(2)}x`,
      isPoaMiner: pos.isPoaMiner,
      referrer: pos.referrer,
      vipTier: this.getVipTierForAddress(address)
    };
  }

  // -------------------------------------------------------------------------
  // Multi-Game Registry, Builder Attribution & Fee-Share Management
  // -------------------------------------------------------------------------
  listGames() {
    const statsByGame = {};
    let trackedBets = 0;
    let trackedWins = 0;
    let trackedLosses = 0;
    let trackedVolumeMicros = 0n;
    let trackedNetHouseProfitMicros = 0n;
    let trackedDevFeesMicros = 0n;
    const nonDicePlayers = new Set();

    for (const [id, st] of this.gameStats.entries()) {
      const bets = Number(st.bets || 0);
      const wins = Number(st.wins || 0);
      const losses = st.losses !== undefined ? Number(st.losses) : Math.max(0, bets - wins);
      const volumeMicros = BigInt(st.volumeMicros || 0n);
      const netHouseProfitMicros = BigInt(st.netHouseProfitMicros || 0n);
      const devFeesMicros = BigInt(st.devFeesMicros || 0n);
      trackedBets += bets;
      trackedWins += wins;
      trackedLosses += losses;
      trackedVolumeMicros += volumeMicros;
      trackedNetHouseProfitMicros += netHouseProfitMicros;
      trackedDevFeesMicros += devFeesMicros;
      if (id !== 'dice' && st.players instanceof Set) {
        for (const p of st.players) nonDicePlayers.add(p);
      }
      statsByGame[id] = {
        bets,
        wins,
        losses,
        volumeMicros: volumeMicros.toString(),
        payoutsMicros: (st.payoutsMicros || 0n).toString(),
        netHouseProfitMicros: netHouseProfitMicros.toString(),
        devFeesMicros: devFeesMicros.toString(),
        incentiveFeesMicros: (st.incentiveFeesMicros || 0n).toString(),
        builderFeesMicros: (st.builderFeesMicros || 0n).toString(),
        uniquePlayersCount: st.players instanceof Set ? st.players.size : Number(st.uniquePlayersCount || 0),
        lastPlayedAt: st.lastPlayedAt ?? null
      };
    }

    // Attribute historical pre-multi-game bets (settled before gameStats existed) accurately to POA Dice
    if (this.totalBetsCount > trackedBets) {
      const curDice = statsByGame.dice || {
        bets: 0,
        wins: 0,
        losses: 0,
        volumeMicros: '0',
        payoutsMicros: '0',
        netHouseProfitMicros: '0',
        devFeesMicros: '0',
        incentiveFeesMicros: '0',
        builderFeesMicros: '0',
        uniquePlayersCount: 0,
        lastPlayedAt: null
      };
      const legacyBets = this.totalBetsCount - trackedBets;
      const legacyWins = Math.max(0, this.totalPlayerWinsCount - trackedWins);
      const legacyLosses = Math.max(0, this.totalPlayerLossesCount - trackedLosses);
      const legacyVol = this.totalVolumeMicros > trackedVolumeMicros ? this.totalVolumeMicros - trackedVolumeMicros : 0n;
      const legacyHouse = this.netHouseProfitMicros - trackedNetHouseProfitMicros;
      const legacyDev = this.totalDevEarnedMicros > trackedDevFeesMicros ? this.totalDevEarnedMicros - trackedDevFeesMicros : 0n;
      const rawDiceSet = this.gameStats.get('dice')?.players;
      const dicePlayers = new Set(rawDiceSet instanceof Set ? rawDiceSet : []);
      for (const k of this.getPlayedKeysSet()) {
        if (!nonDicePlayers.has(k)) dicePlayers.add(k);
      }
      statsByGame.dice = {
        ...curDice,
        bets: curDice.bets + legacyBets,
        wins: curDice.wins + legacyWins,
        losses: curDice.losses + legacyLosses,
        volumeMicros: (BigInt(curDice.volumeMicros) + legacyVol).toString(),
        netHouseProfitMicros: (BigInt(curDice.netHouseProfitMicros) + legacyHouse).toString(),
        devFeesMicros: (BigInt(curDice.devFeesMicros) + legacyDev).toString(),
        uniquePlayersCount: Math.max(curDice.uniquePlayersCount, dicePlayers.size),
        lastPlayedAt: curDice.lastPlayedAt ?? this.betHistory.find((b) => (b?.gameId || 'dice') === 'dice')?.ts ?? null
      };
    }

    return this.gameRegistry.describeAll({
      availableBankrollMicros: this.availableBankrollMicros,
      vaultKellyBps: this.kellyMaxProfitBps,
      baseEdgeBps: BASE_HOUSE_EDGE_BPS,
      statsByGame
    });
  }

  getTreasurySummary() {
    const games = this.listGames();
    const communityApps = this.listCommunityApps();
    return {
      sharedTreasury: true,
      model: 'single-erc4626-lp-vault',
      bankAddress: this.bankAddress,
      bankNavPoa: fromMicros(this.bankNavMicros),
      availableBankrollPoa: fromMicros(this.availableBankrollMicros),
      lockedCollateralPoa: fromMicros(this.lockedCollateralMicros),
      kellyMaxProfitBps: Number(this.kellyMaxProfitBps),
      devReserveAddress: this.devReserveAddress,
      devFeeBps: Number(DEV_FEE_BPS),
      incentivePoolBps: Number(this.incentivePoolBps),
      totalBetsCount: this.totalBetsCount,
      totalVolumePoa: fromMicros(this.totalVolumeMicros),
      netHouseProfitPoa: fromMicros(this.netHouseProfitMicros),
      activeGamesCount: games.filter((g) => g.enabled).length,
      registeredAppsCount: this.builderApps.size,
      listedCommunityAppsCount: communityApps.length,
      gamesBreakdown: games.map((g) => ({
        id: g.id,
        name: g.name,
        route: g.route,
        enabled: g.enabled,
        kellyMaxProfitBps: g.kellyMaxProfitBps,
        maxProfitPoa: g.maxProfitPoa,
        stats: g.stats
      })),
      howToFundBank: {
        summary:
          'All games and community apps share one POA bankroll vault. Stake POA to raise max bet limits and earn house-edge yield plus staking incentives.',
        minDepositPoa: fromMicros(MIN_DEPOSIT_MICROS),
        bankerUrl: '/banker',
        buildersUrl: '/builders',
        mcpTool: 'bank_stake',
        offlineMemo: `DICE1:LP_ADD:epochs=<0..${MAX_LOCK_EPOCHS}>`
      }
    };
  }

  setGameConfig(gameId, { enabled = undefined, maxProfitBpsOfBank = undefined } = {}) {
    const g = this.gameRegistry.get(gameId);
    if (!g) throw new Error(`Unknown game: ${gameId}`);
    if (enabled !== undefined) this.gameRegistry.setEnabled(g.id, Boolean(enabled));
    if (maxProfitBpsOfBank !== undefined && maxProfitBpsOfBank !== null) {
      this.gameRegistry.setMaxProfitBps(g.id, BigInt(maxProfitBpsOfBank));
    }
    this._saveToDisk();
    this._emit('game.updated', {
      gameId: g.id,
      enabled: g.enabled,
      maxProfitBpsOfBank: Number(g.maxProfitBpsOfBank)
    });
    return this.listGames().find((x) => x.id === g.id);
  }

  _normalizeAppId(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    return clean && APP_ID_RE.test(clean) ? clean : null;
  }

  registerBuilderApp({
    appId,
    name = '',
    payoutAddress,
    origin = '',
    tagline = '',
    primaryGame = '',
    icon = '',
    listed = undefined,
    webhookUrl = '',
    webhookSecret = '',
    feeBps = null,
    ts = Math.floor(Date.now() / 1000)
  }) {
    const cleanId = this._normalizeAppId(appId);
    if (!cleanId) throw new Error('appId must be 2–32 lowercase alphanumeric, underscore, or hyphen characters');
    if (FIRST_PARTY_APPS.has(cleanId)) {
      throw new Error(`appId "${cleanId}" is reserved for first-party POA Arcade apps`);
    }
    if (!isValidPoaAddress(payoutAddress)) {
      throw new Error(`Invalid payoutAddress: ${payoutAddress}`);
    }
    const existing = this.builderApps.get(cleanId);
    if (existing && existing.payoutAddress !== payoutAddress) {
      throw new Error(`appId "${cleanId}" is already registered to a different payout address`);
    }
    const requestedFee = feeBps === null || feeBps === undefined ? this.defaultBuilderFeeBps : BigInt(feeBps);
    if (requestedFee < 0n || requestedFee > this.maxBuilderFeeBps) {
      throw new Error(`feeBps must be between 0 and ${this.maxBuilderFeeBps.toString()}`);
    }
    const cleanName = sanitizeUntrustedText(name || existing?.name || cleanId, 60) || cleanId;
    const rawOrigin = origin !== undefined && origin !== '' ? origin : existing?.origin || '';
    const cleanOrigin = sanitizeUntrustedText(rawOrigin, 160);
    const safeHttpsOrigin = normalizePublicHttpsOrigin(cleanOrigin);
    const cleanTagline = sanitizeUntrustedText(tagline || existing?.tagline || '', 120);
    const pgCandidate = String(primaryGame || existing?.primaryGame || 'multi').trim().toLowerCase();
    const cleanPrimaryGame = ALLOWED_PRIMARY_GAMES.has(pgCandidate) ? pgCandidate : 'multi';
    const cleanIcon = sanitizeUntrustedText(icon || existing?.icon || '🕹️', 8) || '🕹️';
    const adminHidden = Boolean(existing?.adminHidden);
    const wantListed = listed === undefined ? (existing ? existing.listed !== false : true) : Boolean(listed);
    const effectiveListed = Boolean(wantListed && !adminHidden && safeHttpsOrigin);
    const cleanWebhookUrl = String(webhookUrl || '').trim().slice(0, 300);
    const cleanWebhookSecret = String(webhookSecret || existing?.webhookSecret || '').trim().slice(0, 128);
    const record = existing
      ? {
          ...existing,
          name: cleanName,
          origin: safeHttpsOrigin || cleanOrigin,
          tagline: cleanTagline,
          primaryGame: cleanPrimaryGame,
          icon: cleanIcon,
          listed: effectiveListed,
          adminHidden,
          webhookUrl: cleanWebhookUrl || existing.webhookUrl || '',
          webhookSecret: cleanWebhookSecret || existing.webhookSecret || '',
          gamesUsed: existing.gamesUsed || {},
          players: existing.players instanceof Set ? existing.players : new Set(),
          winsCount: Number(existing.winsCount || 0),
          lastBetAt: existing.lastBetAt ?? null,
          updatedAt: ts
        }
      : {
          appId: cleanId,
          name: cleanName,
          payoutAddress,
          origin: safeHttpsOrigin || cleanOrigin,
          tagline: cleanTagline,
          primaryGame: cleanPrimaryGame,
          icon: cleanIcon,
          listed: effectiveListed,
          adminHidden: false,
          webhookUrl: cleanWebhookUrl,
          webhookSecret: cleanWebhookSecret,
          feeBps: requestedFee,
          betsCount: 0,
          winsCount: 0,
          volumeMicros: 0n,
          accruedMicros: 0n,
          totalEarnedMicros: 0n,
          totalSweptMicros: 0n,
          gamesUsed: {},
          players: new Set(),
          lastBetAt: null,
          createdAt: ts,
          updatedAt: ts
        };
    this.builderApps.set(cleanId, record);
    this._saveToDisk();
    const pub = this._publicBuilderApp(record);
    this._emit('app.registered', pub);
    return pub;
  }

  setBuilderAppAdmin(appId, { listed = undefined, feeBps = undefined } = {}) {
    const cleanId = this._normalizeAppId(appId);
    if (!cleanId) throw new Error('Valid appId required');
    const rec = this.builderApps.get(cleanId);
    if (!rec) throw new Error(`Unknown builder app: ${cleanId}`);
    if (listed !== undefined) {
      if (listed === false) {
        rec.adminHidden = true;
        rec.listed = false;
      } else {
        rec.adminHidden = false;
        rec.listed = Boolean(normalizePublicHttpsOrigin(rec.origin));
      }
    }
    if (feeBps !== undefined && feeBps !== null) {
      const f = BigInt(feeBps);
      if (f < 0n || f > this.maxBuilderFeeBps) {
        throw new Error(`feeBps must be between 0 and ${this.maxBuilderFeeBps.toString()}`);
      }
      rec.feeBps = f;
    }
    rec.updatedAt = Math.floor(Date.now() / 1000);
    this._saveToDisk();
    const pub = this._publicBuilderApp(rec);
    this._emit('app.updated', pub);
    return pub;
  }

  _publicBuilderApp(rec, { includeSecret = false } = {}) {
    if (!rec) return null;
    const safeOrigin = normalizePublicHttpsOrigin(rec.origin || '');
    const gamesUsed = {};
    for (const [gid, gs] of Object.entries(rec.gamesUsed || {})) {
      gamesUsed[gid] = {
        bets: Number(gs?.bets || 0),
        wins: Number(gs?.wins || 0),
        volumePoa: fromMicros(BigInt(gs?.volumeMicros || 0))
      };
    }
    return {
      appId: rec.appId,
      name: rec.name,
      payoutAddress: rec.payoutAddress,
      origin: rec.origin || '',
      launchUrl: safeOrigin || null,
      tagline: rec.tagline || '',
      primaryGame: rec.primaryGame || 'multi',
      icon: rec.icon || '🕹️',
      listed: Boolean(rec.listed && !rec.adminHidden && safeOrigin),
      adminHidden: Boolean(rec.adminHidden),
      webhookUrl: rec.webhookUrl || '',
      webhookConfigured: Boolean(rec.webhookUrl),
      ...(includeSecret ? { webhookSecret: rec.webhookSecret || '' } : {}),
      feeBps: Number(rec.feeBps),
      feePercent: `${(Number(rec.feeBps) / 100).toFixed(2)}%`,
      betsCount: Number(rec.betsCount || 0),
      winsCount: Number(rec.winsCount || 0),
      uniquePlayersCount: rec.players instanceof Set ? rec.players.size : Number(rec.uniquePlayersCount || 0),
      volumePoa: fromMicros(rec.volumeMicros || 0n),
      accruedPoa: fromMicros(rec.accruedMicros || 0n),
      totalEarnedPoa: fromMicros(rec.totalEarnedMicros || 0n),
      totalSweptPoa: fromMicros(rec.totalSweptMicros || 0n),
      gamesUsed,
      lastBetAt: rec.lastBetAt ?? null,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt
    };
  }

  getBuilderApp(appId, opts = {}) {
    const clean = this._normalizeAppId(appId);
    if (!clean) return null;
    const rec = this.builderApps.get(clean);
    return rec ? this._publicBuilderApp(rec, opts) : null;
  }

  listBuilderApps() {
    return [...this.builderApps.values()]
      .sort((a, b) => (b.volumeMicros > a.volumeMicros ? 1 : b.volumeMicros < a.volumeMicros ? -1 : b.betsCount - a.betsCount || (b.createdAt || 0) - (a.createdAt || 0)))
      .map((rec) => this._publicBuilderApp(rec));
  }

  listCommunityApps() {
    return this.listBuilderApps().filter((a) => a.listed && Boolean(a.launchUrl));
  }

  claimBuilderFees({ appId, requesterAddress = null, triggerTxid = null, ts = Math.floor(Date.now() / 1000) } = {}) {
    const clean = this._normalizeAppId(appId);
    if (!clean) throw new Error('Valid appId required');
    const rec = this.builderApps.get(clean);
    if (!rec) throw new Error(`Unknown builder app: ${clean}`);
    if (requesterAddress && requesterAddress !== rec.payoutAddress) {
      throw new Error(`Only the registered payoutAddress (${rec.payoutAddress}) may claim builder fees for ${clean}`);
    }
    const claimTxid = triggerTxid || `app_claim_${clean}_${ts}_${rec.totalSweptMicros}`;
    if (this.processedTxids.has(claimTxid)) {
      return { idempotent: true, ...this.processedTxids.get(claimTxid) };
    }
    if (rec.accruedMicros <= 0n) {
      return {
        claimed: false,
        appId: clean,
        payoutAddress: rec.payoutAddress,
        reason: 'accruedMicros is currently 0.000000 POA'
      };
    }
    const claimMicros = rec.accruedMicros;
    rec.accruedMicros = 0n;
    rec.totalSweptMicros += claimMicros;
    this.builderReserveMicros -= claimMicros;
    this.totalBuilderSweptMicros += claimMicros;

    const outbound = this._enqueueOutboundTransfer({
      sourceTxid: claimTxid,
      kind: 'BUILDER_FEE_PAYOUT',
      to: rec.payoutAddress,
      amountMicros: claimMicros,
      memo: `GAME1:APP_PAYOUT:${clean}:${claimTxid.slice(0, 16)}`
    });

    this.assertAccountingInvariant();
    const receipt = {
      action: 'BUILDER_FEE_CLAIMED',
      claimed: true,
      txid: claimTxid,
      appId: clean,
      payoutAddress: rec.payoutAddress,
      claimedPoa: fromMicros(claimMicros),
      totalEarnedPoa: fromMicros(rec.totalEarnedMicros),
      totalSweptPoa: fromMicros(rec.totalSweptMicros),
      payoutOrderId: outbound.orderId,
      ts
    };
    this.processedTxids.set(claimTxid, receipt);
    this.bankHistory.unshift(receipt);
    if (this.bankHistory.length > 200) this.bankHistory.pop();
    this._saveToDisk();
    this._emit('builder.claimed', receipt);
    return receipt;
  }

  _builderFeeQuote(appId, playerAddress, amountMicros) {
    const clean = this._normalizeAppId(appId);
    if (!clean || FIRST_PARTY_APPS.has(clean)) {
      return { appId: clean, registered: false, feeBps: 0n, feeMicros: 0n, selfReferralBlocked: false };
    }
    const app = this.builderApps.get(clean);
    if (!app) {
      return { appId: clean, registered: false, feeBps: 0n, feeMicros: 0n, selfReferralBlocked: false };
    }
    if (playerAddress && app.payoutAddress === playerAddress) {
      return { appId: clean, registered: true, feeBps: 0n, feeMicros: 0n, selfReferralBlocked: true };
    }
    const feeMicros = amountMicros > 0n && app.feeBps > 0n ? (amountMicros * app.feeBps) / 10000n : 0n;
    return { appId: clean, registered: true, feeBps: app.feeBps, feeMicros, selfReferralBlocked: false };
  }

  // -------------------------------------------------------------------------
  // Multi-Game Bet Quoting, Collateral Locking, Settlement & Safe Refunds
  // -------------------------------------------------------------------------
  quoteGameBet({ gameId = 'dice', address = '', amountPoa = '10.000000', params = {}, appId = null } = {}) {
    const game = this.gameRegistry.get(gameId);
    if (!game) {
      return { valid: false, error: `Unknown game "${gameId}"` };
    }
    if (!game.enabled) {
      return { valid: false, gameId: game.id, paused: true, error: `${game.name} is temporarily paused by operator risk controls` };
    }

    let amountMicros;
    try {
      amountMicros = toMicros(amountPoa);
    } catch (e) {
      return { valid: false, gameId: game.id, error: e.message };
    }

    const vip = address ? this.getVipTierForAddress(address) : this.getVipTierForAddress('');
    const houseEdgeBps = BigInt(vip.houseEdgeBps);
    const availMicros = this.availableBankrollMicros;

    const gq = game.quote({
      amountMicros,
      houseEdgeBps,
      availableBankrollMicros: availMicros,
      vaultKellyBps: this.kellyMaxProfitBps,
      params
    });
    if (!gq.valid) {
      return { valid: false, gameId: game.id, error: gq.error };
    }

    const { multiplierMicros, multiplierDisplay, payoutMicros, profitMicros, maxProfitMicros, maxWagerMicros, effKellyBps } = gq;

    // 0.1% (10 bps) Dev Reserve for poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U
    const devFeeMicros = amountMicros > 0n ? (amountMicros * DEV_FEE_BPS >= 10000n ? (amountMicros * DEV_FEE_BPS) / 10000n : 1n) : 0n;
    const winCaseDevFeeMicros = this.devFeeMode === 'net_profit_only' ? 0n : devFeeMicros;
    // Agent Staking Incentive Pool (default 0.30% / 30 bps of wager)
    const incentiveFeeMicros = (amountMicros * this.incentivePoolBps) / 10000n;
    // Optional Third-Party Frontend Builder Fee-Share (0n for first-party, untagged, or self-referred bets)
    const builder = this._builderFeeQuote(appId, address, amountMicros);
    const builderFeeMicros = builder.feeMicros;
    const requiredBankLockMicros = profitMicros + winCaseDevFeeMicros + incentiveFeeMicros + builderFeeMicros;

    const minBetMicros = game.minWagerMicros || MIN_BET_MICROS;
    const minBetOk = amountMicros >= minBetMicros;
    const maxProfitOk = profitMicros <= maxProfitMicros && requiredBankLockMicros <= availMicros && availMicros > 0n;
    const withinLimits = minBetOk && maxProfitOk;

    let limitReason = null;
    if (!minBetOk) {
      limitReason = `Minimum bet is ${fromMicros(minBetMicros)} POA`;
    } else if (availMicros <= 0n) {
      limitReason = 'Bankroll has 0 available unencumbered POA';
    } else if (!maxProfitOk) {
      limitReason = `Bet profit (${fromMicros(profitMicros)} POA) exceeds Kelly max profit cap (${fromMicros(maxProfitMicros)} POA; max wager ${fromMicros(maxWagerMicros)} POA at ${multiplierDisplay})`;
    }

    const expectedLossMicros = (amountMicros * houseEdgeBps) / 10000n;
    const quarterKellyMicros = maxWagerMicros / 4n >= minBetMicros ? maxWagerMicros / 4n : minBetMicros;
    const halfKellyMicros = maxWagerMicros / 2n >= minBetMicros ? maxWagerMicros / 2n : minBetMicros;

    return {
      valid: withinLimits,
      withinLimits,
      error: limitReason,
      gameId: game.id,
      gameName: game.name,
      params: gq.params,
      summary: gq.summary,
      direction: gq.direction,
      targetBps: gq.targetBps,
      targetDisplay: gq.targetDisplay,
      ...(gq.side ? { side: gq.side } : {}),
      ...(gq.targetMultiplierBps ? { targetMultiplierBps: gq.targetMultiplierBps } : {}),
      winChanceBps: gq.winChanceBps,
      winChancePercent: gq.winChancePercent,
      houseEdgeBps: Number(houseEdgeBps),
      houseEdgePercent: vip.houseEdgePercent,
      vipTierName: vip.tierName,
      kellyMaxProfitBps: Number(effKellyBps),
      multiplierMicros: multiplierMicros.toString(),
      multiplierDisplay,
      wagerPoa: fromMicros(amountMicros),
      wagerMicros: amountMicros.toString(),
      payoutOnWinPoa: fromMicros(payoutMicros),
      payoutOnWinMicros: payoutMicros.toString(),
      profitOnWinPoa: fromMicros(profitMicros),
      profitOnWinMicros: profitMicros.toString(),
      expectedValuePoa: `-${fromMicros(expectedLossMicros)}`,
      devFeeMode: this.devFeeMode,
      devReserveFeePoa: fromMicros(devFeeMicros),
      devFeeOnWinPoa: fromMicros(winCaseDevFeeMicros),
      devReserveAddress: this.devReserveAddress,
      incentivePoolFeePoa: fromMicros(incentiveFeeMicros),
      builderAppId: builder.appId,
      builderFeeBps: Number(builder.feeBps),
      builderFeePoa: fromMicros(builderFeeMicros),
      builderSelfReferralBlocked: builder.selfReferralBlocked,
      maxAllowedWagerPoa: fromMicros(maxWagerMicros),
      maxAllowedProfitPoa: fromMicros(maxProfitMicros),
      minAllowedWagerPoa: fromMicros(minBetMicros),
      kellySizing: {
        quarterKellyPoa: fromMicros(quarterKellyMicros),
        halfKellyPoa: fromMicros(halfKellyMicros),
        fullKellyCapPoa: fromMicros(maxWagerMicros)
      },
      availableBankrollPoa: fromMicros(availMicros)
    };
  }

  quoteBet({ address = '', amountPoa = '10.000000', targetBps = 4950, direction = 'under', gameId = 'dice', params = null, appId = null } = {}) {
    const resolvedParams = params || (gameId === 'dice' ? { targetBps, direction } : {});
    return this.quoteGameBet({ gameId, address, amountPoa, params: resolvedParams, appId });
  }

  lockBetCollateral({
    betTxid,
    address,
    amountPoa,
    targetBps,
    direction,
    gameId = 'dice',
    gameParams = null,
    appId = null,
    clientSeed = 'default',
    fromOnChainMemo = false,
    playerSig = null,
    ts = Math.floor(Date.now() / 1000)
  }) {
    if (!betTxid) throw new Error('betTxid required');
    if (this.processedTxids.has(betTxid)) {
      return { idempotent: true, ...this.processedTxids.get(betTxid) };
    }
    if (this.inFlightBets.has(betTxid)) {
      return { inFlight: true, ...this.inFlightBets.get(betTxid) };
    }
    if (!isValidPoaAddress(address)) {
      throw new Error(`Invalid player POA address: ${address}`);
    }

    const cleanGameId = String(gameId || 'dice').trim().toLowerCase();
    const resolvedParams = gameParams || (cleanGameId === 'dice' ? { targetBps, direction } : { targetBps, direction });
    const quote = this.quoteGameBet({ gameId: cleanGameId, address, amountPoa, params: resolvedParams, appId });
    if (!quote.valid) {
      if (fromOnChainMemo) {
        return this.queueRefund({
          sourceTxid: betTxid,
          to: address,
          amountPoa,
          reason: quote.error || 'out_of_bounds_bet',
          ts
        });
      }
      throw new Error(quote.error || 'Bet outside allowed limits');
    }

    const wagerMicros = BigInt(quote.wagerMicros);
    const payoutMicros = BigInt(quote.payoutOnWinMicros);
    const profitMicros = BigInt(quote.profitOnWinMicros);
    const devFeeMicros = toMicros(quote.devReserveFeePoa);
    const incentiveFeeMicros = toMicros(quote.incentivePoolFeePoa);
    const builderFeeMicros = toMicros(quote.builderFeePoa || '0.000000');
    const lockAmountMicros = profitMicros + devFeeMicros + incentiveFeeMicros + builderFeeMicros;

    const cleanSeed = sanitizeUntrustedText(
      clientSeed || this.playerClientSeeds.get(address) || 'default',
      64
    );
    this.playerClientSeeds.set(address, cleanSeed);

    const lockedBet = {
      betTxid,
      address,
      gameId: quote.gameId,
      gameParams: quote.params,
      appId: quote.builderAppId || null,
      wagerMicros,
      payoutMicros,
      profitMicros,
      devFeeMicros,
      incentiveFeeMicros,
      builderFeeMicros,
      builderFeeBps: quote.builderFeeBps || 0,
      lockAmountMicros,
      targetBps: quote.targetBps,
      targetDisplay: quote.targetDisplay,
      direction: quote.direction,
      winChanceBps: quote.winChanceBps,
      winChancePercent: quote.winChancePercent,
      multiplierDisplay: quote.multiplierDisplay,
      houseEdgeBps: quote.houseEdgeBps,
      houseEdgePercent: quote.houseEdgePercent,
      vipTierName: quote.vipTierName,
      clientSeed: cleanSeed,
      playerSig: typeof playerSig === 'string' && playerSig.length > 0 ? playerSig.slice(0, 128) : null,
      lockedAt: ts
    };

    this.inFlightBets.set(betTxid, lockedBet);
    this._syncLocked();
    this._emit('bet.locked', {
      betTxid,
      address,
      gameId: lockedBet.gameId,
      appId: lockedBet.appId,
      wagerPoa: fromMicros(wagerMicros),
      targetDisplay: quote.targetDisplay,
      direction: quote.direction,
      lockedCollateralPoa: fromMicros(this.lockedCollateralMicros)
    });
    return { status: 'LOCKED', ...lockedBet };
  }

  /**
   * Deterministic settlement ticket for a bet: the nonce, seed epoch and outcome are fixed here, from the
   * active committed seed. In chain mode the ticket is claimed atomically in the shared store before
   * settling, so a second instance settling the same bet adopts the first ticket instead of re-rolling.
   */
  prepareBetTicket({ betTxid, address, clientSeed = 'default', targetBps, direction, gameId = 'dice', gameParams = null, houseEdgeBps = null }) {
    const cleanSeed = sanitizeUntrustedText(clientSeed || this.playerClientSeeds.get(address) || 'default', 64);
    const nonce = (this.playerNonces.get(address) || 0) + 1;
    const cleanGameId = String(gameId || 'dice').trim().toLowerCase();
    const game = this.gameRegistry.get(cleanGameId);
    if (!game) throw new Error(`Unknown game: ${cleanGameId}`);
    const resolvedParams = gameParams || (cleanGameId === 'dice' ? { targetBps: Number(targetBps), direction } : { targetBps, direction });
    const effEdgeBps =
      houseEdgeBps !== null && houseEdgeBps !== undefined
        ? BigInt(houseEdgeBps)
        : BigInt((address ? this.getVipTierForAddress(address) : this.getVipTierForAddress('')).houseEdgeBps);
    const resolved = game.resolve({
      serverSeed: this.seedManager.currentSeed,
      clientSeed: cleanSeed,
      nonce,
      betTxid,
      houseEdgeBps: effEdgeBps,
      params: resolvedParams
    });
    return {
      v: 1,
      gameId: game.id,
      gameParams: resolvedParams,
      houseEdgeBps: Number(effEdgeBps),
      betTxid,
      address,
      clientSeed: cleanSeed,
      nonce,
      seedEpochId: this.seedManager.epochId,
      serverSeedHash: this.seedManager.currentSeedHash,
      targetBps: resolved.targetBps,
      direction: resolved.direction,
      rollBps: resolved.rollBps,
      rollDisplay: resolved.rollDisplay,
      memoRollDisplay: resolved.memoRollDisplay || resolved.rollDisplay,
      outcomeValue: resolved.outcomeValue,
      outcomeDisplay: resolved.outcomeDisplay,
      won: resolved.won,
      message: resolved.message,
      hmacHex: resolved.hmacHex
    };
  }

  /** Seed record shared across instances (claimed per epoch in the store). */
  seedRecord() {
    return {
      epochId: this.seedManager.epochId,
      currentSeed: this.seedManager.currentSeed,
      nextSeed: this.seedManager.nextSeed,
      createdAt: this.seedManager.createdAt
    };
  }

  /** Adopt the seed pair another instance committed first for this epoch. Returns true if it changed. */
  adoptSeedRecord(rec) {
    if (!rec || !rec.currentSeed || Number(rec.epochId) !== Number(this.seedManager.epochId)) return false;
    if (rec.currentSeed === this.seedManager.currentSeed && rec.nextSeed === this.seedManager.nextSeed) return false;
    const sm = this.seedManager;
    sm.currentSeed = rec.currentSeed;
    sm.currentSeedHash = hashServerSeed(rec.currentSeed);
    sm.nextSeed = rec.nextSeed || sm.nextSeed;
    sm.nextSeedHash = hashServerSeed(sm.nextSeed);
    if (rec.createdAt) sm.createdAt = rec.createdAt;
    return true;
  }

  settleBet(betTxid, ts = Math.floor(Date.now() / 1000)) {
    if (this.processedTxids.has(betTxid)) {
      return { idempotent: true, ...this.processedTxids.get(betTxid) };
    }
    const locked = this.inFlightBets.get(betTxid);
    if (!locked) {
      throw new Error(`No locked in-flight bet found for txid: ${betTxid}`);
    }
    // All-or-nothing up to the invariant check: if anything below throws, every change made here is
    // undone, so a bet that is refused (and refunded by the caller) never also moves the books.
    const snap = this._betSnapshot(betTxid, locked.address, locked.gameId || 'dice', locked.appId || null);
    let outcome;
    let roll;
    let ticket;
    let nextNonce;
    let serverSeedHash;
    let actualDevFeeMicros;
    let actualBuilderFeeMicros = 0n;
    let payoutOrderId = null;
    let netPlayerDeltaMicros = -locked.wagerMicros;
    const gameId = locked.gameId || 'dice';
    try {

    // 1. Release locked collateral
    this.inFlightBets.delete(betTxid);
    this._syncLocked();

    // 2. Fix the provably-fair inputs. If a settlement ticket was claimed for this bet in the shared
    //    store (chain mode), it is authoritative: its nonce, seed epoch and roll were fixed when the bet
    //    was first booked, by whichever instance got there first. Otherwise compute the ticket here.
    const claimed = this.settlementTickets.get(betTxid) || null;
    this.settlementTickets.delete(betTxid);
    ticket = claimed;
    if (
      ticket &&
      (ticket.address !== locked.address ||
        (ticket.gameId || 'dice') !== gameId ||
        Number(ticket.targetBps) !== Number(locked.targetBps) ||
        ticket.direction !== locked.direction)
    ) {
      throw new Error(`Settlement ticket for ${betTxid} does not match the locked bet; refusing to settle`);
    }
    if (!ticket) {
      ticket = this.prepareBetTicket({
        betTxid,
        address: locked.address,
        clientSeed: locked.clientSeed,
        targetBps: locked.targetBps,
        direction: locked.direction,
        gameId,
        gameParams: locked.gameParams || null,
        houseEdgeBps: locked.houseEdgeBps
      });
    }
    nextNonce = Number(ticket.nonce);
    this.playerNonces.set(locked.address, Math.max(this.playerNonces.get(locked.address) || 0, nextNonce));
    this.seedManager.betsCount += 1;

    serverSeedHash = ticket.serverSeedHash;
    roll = {
      rollBps: Number(ticket.rollBps),
      rollDisplay: ticket.rollDisplay,
      memoRollDisplay: ticket.memoRollDisplay || ticket.rollDisplay,
      outcomeValue: ticket.outcomeValue ?? Number(ticket.rollBps),
      outcomeDisplay: ticket.outcomeDisplay || ticket.rollDisplay,
      message: ticket.message,
      hmacHex: ticket.hmacHex
    };
    if (gameId === 'dice') {
      outcome = evaluateRoll({
        rollBps: roll.rollBps,
        targetBps: locked.targetBps,
        direction: locked.direction
      });
    } else {
      outcome = {
        won: Boolean(ticket.won),
        targetBps: locked.targetBps,
        direction: locked.direction
      };
    }

    // 3. Allocate 0.1% Dev Reserve to poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U
    actualDevFeeMicros = locked.devFeeMicros;
    if (this.devFeeMode === 'net_profit_only' && outcome.won) {
      actualDevFeeMicros = 0n;
    }
    this.devReserveMicros += actualDevFeeMicros;
    this.totalDevEarnedMicros += actualDevFeeMicros;

    // 4. Allocate Agent Staking Incentive Pool fee
    this.incentivePoolMicros += locked.incentiveFeeMicros;

    // 4b. Allocate optional third-party Frontend Builder fee-share (0n for first-party, untagged, or self-referred bets)
    const builderApp = locked.appId ? this.builderApps.get(locked.appId) : null;
    if (builderApp) {
      builderApp.betsCount += 1;
      if (outcome.won) builderApp.winsCount = Number(builderApp.winsCount || 0) + 1;
      builderApp.volumeMicros += locked.wagerMicros;
      builderApp.lastBetAt = ts;
      if (!(builderApp.players instanceof Set)) builderApp.players = new Set();
      if (locked.address && builderApp.players.size < 5000) builderApp.players.add(locked.address);
      if (!builderApp.gamesUsed || typeof builderApp.gamesUsed !== 'object') builderApp.gamesUsed = {};
      const appGame = builderApp.gamesUsed[gameId] || { bets: 0, wins: 0, volumeMicros: 0n };
      appGame.bets = Number(appGame.bets || 0) + 1;
      if (outcome.won) appGame.wins = Number(appGame.wins || 0) + 1;
      appGame.volumeMicros = BigInt(appGame.volumeMicros || 0n) + locked.wagerMicros;
      builderApp.gamesUsed[gameId] = appGame;
      if (locked.builderFeeMicros > 0n && builderApp.payoutAddress !== locked.address) {
        actualBuilderFeeMicros = locked.builderFeeMicros;
        builderApp.accruedMicros += actualBuilderFeeMicros;
        builderApp.totalEarnedMicros += actualBuilderFeeMicros;
        this.builderReserveMicros += actualBuilderFeeMicros;
        this.totalBuilderEarnedMicros += actualBuilderFeeMicros;
      }
    }

    // 5. Update LP Bankroll Equity (bankNavMicros) and enqueue player payout if won
    let houseProfitDeltaMicros = 0n;
    if (outcome.won) {
      this.totalPlayerWinsCount += 1;
      // Bankroll pays net profit + devFee + incentiveFee + builderFee
      const bankDeduction = locked.profitMicros + actualDevFeeMicros + locked.incentiveFeeMicros + actualBuilderFeeMicros;
      this.bankNavMicros -= bankDeduction;
      this.netHouseProfitMicros -= bankDeduction;
      houseProfitDeltaMicros = -bankDeduction;
      netPlayerDeltaMicros = locked.profitMicros;

      const memoRoll = /^[0-9.]{1,12}$/.test(String(roll.memoRollDisplay || ''))
        ? String(roll.memoRollDisplay)
        : '0.00';
      const outbound = this._enqueueOutboundTransfer({
        sourceTxid: betTxid,
        kind: 'BET_WIN_PAYOUT',
        to: locked.address, // Strictly pinned to player's poa1... address
        amountMicros: locked.payoutMicros,
        memo: `DICE1:WIN:${betTxid.slice(0, 16)}:roll=${memoRoll}:payout=${fromMicros(locked.payoutMicros)}`
      });
      payoutOrderId = outbound.orderId;
    } else {
      this.totalPlayerLossesCount += 1;
      const netBankAddition = locked.wagerMicros - actualDevFeeMicros - locked.incentiveFeeMicros - actualBuilderFeeMicros;
      this.bankNavMicros += netBankAddition;
      this.netHouseProfitMicros += netBankAddition;
      houseProfitDeltaMicros = netBankAddition;
    }

    this.totalBetsCount += 1;
    this.totalVolumeMicros += locked.wagerMicros;
    const gs = this.gameStats.get(gameId) || createEmptyGameStat();
    gs.bets += 1;
    if (outcome.won) {
      gs.wins += 1;
      gs.payoutsMicros = BigInt(gs.payoutsMicros || 0n) + locked.payoutMicros;
    } else {
      gs.losses = Number(gs.losses || 0) + 1;
    }
    gs.volumeMicros = BigInt(gs.volumeMicros || 0n) + locked.wagerMicros;
    gs.netHouseProfitMicros = BigInt(gs.netHouseProfitMicros || 0n) + houseProfitDeltaMicros;
    gs.devFeesMicros = BigInt(gs.devFeesMicros || 0n) + actualDevFeeMicros;
    gs.incentiveFeesMicros = BigInt(gs.incentiveFeesMicros || 0n) + locked.incentiveFeeMicros;
    gs.builderFeesMicros = BigInt(gs.builderFeesMicros || 0n) + actualBuilderFeeMicros;
    if (!(gs.players instanceof Set)) gs.players = new Set();
    if (locked.address && gs.players.size < 5000) gs.players.add(locked.address);
    gs.lastPlayedAt = ts;
    this.gameStats.set(gameId, gs);

    this.assertAccountingInvariant();
    } catch (err) {
      this._restoreBetSnapshot(snap);
      throw err;
    }
    this._processWithdrawalQueue();

    const receipt = {
      action: 'BET_SETTLED',
      gameId,
      gameParams: locked.gameParams || { direction: locked.direction, targetBps: locked.targetBps },
      appId: locked.appId || null,
      betTxid,
      address: locked.address,
      won: outcome.won,
      rollBps: roll.rollBps,
      rollDisplay: roll.rollDisplay,
      outcomeValue: roll.outcomeValue,
      outcomeDisplay: roll.outcomeDisplay,
      direction: locked.direction,
      targetBps: locked.targetBps,
      targetDisplay: locked.targetDisplay,
      winChancePercent: locked.winChancePercent,
      multiplierDisplay: locked.multiplierDisplay,
      houseEdgePercent: locked.houseEdgePercent,
      vipTierName: locked.vipTierName,
      wagerPoa: fromMicros(locked.wagerMicros),
      payoutPoa: outcome.won ? fromMicros(locked.payoutMicros) : '0.000000',
      netPlayerDeltaPoa: fromMicros(netPlayerDeltaMicros),
      devFeeReservedPoa: fromMicros(actualDevFeeMicros),
      devReserveAddress: this.devReserveAddress,
      devReserveTotalPoa: fromMicros(this.devReserveMicros),
      incentiveFeePoa: fromMicros(locked.incentiveFeeMicros),
      builderFeeReservedPoa: fromMicros(actualBuilderFeeMicros),
      bankNavPoa: fromMicros(this.bankNavMicros),
      availableBankrollPoa: fromMicros(this.availableBankrollMicros),
      payoutOrderId,
      provablyFair: {
        gameId,
        seedEpochId: ticket.seedEpochId,
        serverSeedHash,
        clientSeed: ticket.clientSeed,
        nonce: nextNonce,
        betTxid,
        message: roll.message,
        hmacHex: roll.hmacHex
      },
      playerSig: locked.playerSig || null,
      ts
    };

    if (locked.address) this.playedKeys.add(locked.address);
    this.processedTxids.set(betTxid, receipt);
    this.betHistory.unshift(receipt);
    if (this.betHistory.length > 200) this.betHistory.pop();

    this._saveToDisk();
    this._emit('bet.settled', receipt);
    return receipt;
  }

  /**
   * Undo the books effects of a LOST bet whose settlement threw at the invariant check AFTER changing the
   * books (before 2026-10-26 settleBet was not all-or-nothing) and which was then refunded: the wager
   * was booked into NAV and fees AND is owed back as a refund. Only the loss branch is undone here
   * (a half-applied WIN would have queued a payout; the caller refuses to repair that case).
   */
  revertHalfAppliedLoss({ betTxid, wagerMicros }) {
    const w = BigInt(wagerMicros);
    const { devFeeMicros, incentiveFeeMicros } = this.feesForWager(w, false);
    const net = w - devFeeMicros - incentiveFeeMicros;
    this.bankNavMicros -= net;
    this.netHouseProfitMicros -= net;
    this.devReserveMicros -= devFeeMicros;
    this.totalDevEarnedMicros -= devFeeMicros;
    this.incentivePoolMicros -= incentiveFeeMicros;
    if (this.totalPlayerLossesCount > 0) this.totalPlayerLossesCount -= 1;
    if (this.totalBetsCount > 0) this.totalBetsCount -= 1;
    this.totalVolumeMicros -= w;
    this._syncLocked();
    this.assertAccountingInvariant();
    this._saveToDisk();
    const rec = { betTxid, wagerPoa: fromMicros(w), navPoa: fromMicros(net), devFeePoa: fromMicros(devFeeMicros), incentiveFeePoa: fromMicros(incentiveFeeMicros) };
    this._emit('bank.half_applied_bet_reverted', rec);
    return rec;
  }

  /** Fees the normal settle path charges on a wager (same formulas as quoteBet / settleBet). */
  feesForWager(wagerMicros, won) {
    const w = BigInt(wagerMicros);
    let devFeeMicros = w > 0n ? (w * DEV_FEE_BPS >= 10000n ? (w * DEV_FEE_BPS) / 10000n : 1n) : 0n;
    if (this.devFeeMode === 'net_profit_only' && won) devFeeMicros = 0n;
    const incentiveFeeMicros = (w * this.incentivePoolBps) / 10000n;
    return { devFeeMicros, incentiveFeeMicros };
  }

  /**
   * Book a WON bet whose payout is already final on chain but whose settlement record was lost
   * (vault state lost; the bet was marked NEEDS_REVIEW). Same bankroll effects as settleBet's win
   * branch, using the ON-CHAIN payout amount; nothing is enqueued, so it is never paid again.
   * The roll comes from the payout memo and is recorded as an unverified claim (its seed is gone).
   */
  applyRecoveredBetWin({ betTxid, address, wagerMicros, payoutMicros, payoutTxid, targetBps = null, direction = null, memoRollDisplay = null, ts = Math.floor(Date.now() / 1000) }) {
    if (this.processedTxids.has(betTxid)) return { idempotent: true, ...this.processedTxids.get(betTxid) };
    const wager = BigInt(wagerMicros);
    const payout = BigInt(payoutMicros);
    const { devFeeMicros, incentiveFeeMicros } = this.feesForWager(wager, true);
    const profitMicros = payout - wager;
    const bankDeduction = profitMicros + devFeeMicros + incentiveFeeMicros;
    this.bankNavMicros -= bankDeduction;
    this.netHouseProfitMicros -= bankDeduction;
    this.devReserveMicros += devFeeMicros;
    this.totalDevEarnedMicros += devFeeMicros;
    this.incentivePoolMicros += incentiveFeeMicros;
    this.totalPlayerWinsCount += 1;
    this.totalBetsCount += 1;
    this.totalVolumeMicros += wager;
    const rollBps = memoRollDisplay && /^\d{1,2}\.\d{2}$/.test(memoRollDisplay) ? Math.round(parseFloat(memoRollDisplay) * 100) : null;
    const receipt = {
      action: 'BET_SETTLED',
      recovered: true,
      betTxid,
      address,
      won: true,
      rollBps,
      rollDisplay: memoRollDisplay,
      rollSource: 'payout-memo',
      rollVerified: false,
      rollNote: 'Recovered from the on-chain payout after the vault state was lost. The roll is the payout memo\'s claim; its server seed was not preserved, so it cannot be recomputed.',
      direction,
      targetBps,
      wagerPoa: fromMicros(wager),
      payoutPoa: fromMicros(payout),
      netPlayerDeltaPoa: fromMicros(profitMicros),
      devFeeReservedPoa: fromMicros(devFeeMicros),
      devReserveAddress: this.devReserveAddress,
      devReserveTotalPoa: fromMicros(this.devReserveMicros),
      incentiveFeePoa: fromMicros(incentiveFeeMicros),
      bankNavPoa: fromMicros(this.bankNavMicros),
      availableBankrollPoa: fromMicros(this.availableBankrollMicros),
      payoutOrderId: null,
      payoutTxid,
      provablyFair: null,
      ts
    };
    if (address) this.playedKeys.add(address);
    this.recoveredOutflows.set(payoutTxid, { kind: 'BET_WIN', betTxid, to: address, amountPoa: fromMicros(payout), bankDeductionPoa: fromMicros(bankDeduction), at: ts });
    this.processedTxids.set(betTxid, receipt);
    this.betHistory.unshift(receipt);
    if (this.betHistory.length > 200) this.betHistory.pop();
    this.assertAccountingInvariant();
    this._saveToDisk();
    this._emit('bet.settled', receipt);
    return receipt;
  }

  /** A bet whose on-chain refund was found: no bankroll effect (wager in, refund out). */
  applyRecoveredBetRefund({ betTxid, address, refundMicros, refundTxid, ts = Math.floor(Date.now() / 1000) }) {
    if (this.processedTxids.has(betTxid)) return { idempotent: true, ...this.processedTxids.get(betTxid) };
    const receipt = { action: 'REFUND_QUEUED', recovered: true, betTxid, address, refundedPoa: fromMicros(refundMicros), payoutTxid: refundTxid, reason: 'Recovered from the on-chain refund', ts };
    this.recoveredOutflows.set(refundTxid, { kind: 'BET_REFUND', betTxid, to: address, amountPoa: fromMicros(refundMicros), bankDeductionPoa: '0.000000', at: ts });
    this.processedTxids.set(betTxid, receipt);
    this._saveToDisk();
    this._emit('bet.refunded', receipt);
    return receipt;
  }

  /**
   * A final bank outflow that matches nothing this state knows (e.g. a payout made before the state
   * was lost). Booked once, against the dev reserve first when it went to the dev reserve address
   * with a sweep memo, otherwise against the LP bankroll, so the books match the chain again.
   */
  applyRecoveredOutflow({ txid, to, amountMicros, memo = '', ts = Math.floor(Date.now() / 1000) }) {
    if (this.recoveredOutflows.has(txid)) return { idempotent: true, ...this.recoveredOutflows.get(txid) };
    let remaining = BigInt(amountMicros);
    let fromDev = 0n;
    if (to === this.devReserveAddress && String(memo).startsWith('DICE1:DEV_RESERVE')) {
      fromDev = remaining > this.devReserveMicros ? this.devReserveMicros : remaining;
      this.devReserveMicros -= fromDev;
      this.totalDevSweptMicros += fromDev;
      remaining -= fromDev;
    }
    const minNavFloor = this.lockedCollateralMicros > 0n && this.bankNavMicros >= this.lockedCollateralMicros ? this.lockedCollateralMicros : 0n;
    const freeNav = this.bankNavMicros > minNavFloor ? this.bankNavMicros - minNavFloor : 0n;
    let fromNav = remaining > freeNav ? freeNav : remaining;
    this.bankNavMicros -= fromNav;
    this.netHouseProfitMicros -= fromNav;
    remaining -= fromNav;
    let fromIncentive = 0n;
    if (remaining > 0n && this.incentivePoolMicros > 0n) {
      fromIncentive = remaining > this.incentivePoolMicros ? this.incentivePoolMicros : remaining;
      this.incentivePoolMicros -= fromIncentive;
      remaining -= fromIncentive;
    }
    const uncovered = remaining;
    const rec = {
      kind: 'UNMATCHED_OUTFLOW',
      to,
      memo: sanitizeUntrustedText(String(memo), 160),
      amountPoa: fromMicros(BigInt(amountMicros)),
      fromDevReservePoa: fromMicros(fromDev),
      bankDeductionPoa: fromMicros(fromNav),
      incentiveDeductionPoa: fromMicros(fromIncentive),
      uncoveredPoa: fromMicros(uncovered),
      at: ts
    };
    this.recoveredOutflows.set(txid, rec);
    this._syncLocked();
    this.assertAccountingInvariant();
    this._saveToDisk();
    this._emit('bank.reconciled', { txid, ...rec });
    return rec;
  }

  placeAndSettleBet(params) {
    const lockRes = this.lockBetCollateral(params);
    if (lockRes.idempotent || lockRes.action === 'REFUND_QUEUED') {
      return lockRes;
    }
    try {
      return this.settleBet(params.betTxid, params.ts);
    } catch (err) {
      // Refused at settlement (the caller refunds it): the books are exactly as before the bet.
      this.inFlightBets.delete(params.betTxid);
      this._syncLocked();
      throw err;
    }
  }

  /** Everything settleBet changes before its invariant check (restored if that check fails). */
  _betSnapshot(betTxid, address, gameId = 'dice', appId = null) {
    const gs = this.gameStats.get(gameId);
    const app = appId ? this.builderApps.get(appId) : null;
    return {
      betTxid,
      address,
      gameId,
      appId,
      hadGameStats: Boolean(gs),
      gameStatsCopy: gs ? { ...gs, players: new Set(gs.players instanceof Set ? gs.players : []) } : null,
      builderAppCopy: app
        ? {
            betsCount: app.betsCount,
            winsCount: Number(app.winsCount || 0),
            volumeMicros: app.volumeMicros,
            accruedMicros: app.accruedMicros,
            totalEarnedMicros: app.totalEarnedMicros,
            lastBetAt: app.lastBetAt ?? null,
            players: new Set(app.players instanceof Set ? app.players : []),
            gamesUsed: Object.fromEntries(
              Object.entries(app.gamesUsed || {}).map(([k, v]) => [k, { ...v }])
            )
          }
        : null,
      locked: this.inFlightBets.get(betTxid),
      ticket: this.settlementTickets.get(betTxid),
      hadNonce: this.playerNonces.has(address),
      nonce: this.playerNonces.get(address),
      betsCount: this.seedManager.betsCount,
      outboundLen: this.outboundQueue.length,
      n: {
        bankNavMicros: this.bankNavMicros,
        devReserveMicros: this.devReserveMicros,
        totalDevEarnedMicros: this.totalDevEarnedMicros,
        incentivePoolMicros: this.incentivePoolMicros,
        builderReserveMicros: this.builderReserveMicros,
        totalBuilderEarnedMicros: this.totalBuilderEarnedMicros,
        netHouseProfitMicros: this.netHouseProfitMicros,
        totalPlayerWinsCount: this.totalPlayerWinsCount,
        totalPlayerLossesCount: this.totalPlayerLossesCount,
        totalBetsCount: this.totalBetsCount,
        totalVolumeMicros: this.totalVolumeMicros
      }
    };
  }

  _restoreBetSnapshot(snap) {
    Object.assign(this, snap.n);
    if (snap.hadGameStats && snap.gameStatsCopy) this.gameStats.set(snap.gameId, snap.gameStatsCopy);
    else this.gameStats.delete(snap.gameId);
    if (snap.appId && snap.builderAppCopy && this.builderApps.has(snap.appId)) {
      Object.assign(this.builderApps.get(snap.appId), snap.builderAppCopy);
    }
    if (snap.locked) this.inFlightBets.set(snap.betTxid, snap.locked);
    if (snap.ticket) this.settlementTickets.set(snap.betTxid, snap.ticket);
    if (snap.hadNonce) this.playerNonces.set(snap.address, snap.nonce);
    else this.playerNonces.delete(snap.address);
    this.seedManager.betsCount = snap.betsCount;
    this.outboundQueue.length = snap.outboundLen;
    this._syncLocked();
  }

  queueRefund({ sourceTxid, to, amountPoa, reason, full = false, ts = Math.floor(Date.now() / 1000) }) {
    if (!sourceTxid) throw new Error('sourceTxid required');
    if (this.processedTxids.has(sourceTxid)) {
      return { idempotent: true, ...this.processedTxids.get(sourceTxid) };
    }
    const grossMicros = toMicros(amountPoa);
    // Deduct 1 micro-POA anti-spam dust floor if > 1 micro-POA
    // (full=true: uncovered bets are refunded in full, nothing deducted)
    const refundMicros = !full && grossMicros > 1n ? grossMicros - 1n : grossMicros;
    let outboundOrderId = null;
    if (refundMicros > 0n && isValidPoaAddress(to)) {
      const outbound = this._enqueueOutboundTransfer({
        sourceTxid,
        kind: 'SAFE_REFUND',
        to,
        amountMicros: refundMicros,
        memo: `DICE1:REFUND:${sourceTxid.slice(0, 16)}:${sanitizeUntrustedText(reason, 80)}`
      });
      outboundOrderId = outbound.orderId;
    }
    const receipt = {
      action: 'REFUND_QUEUED',
      betTxid: sourceTxid,
      address: to,
      refundedPoa: fromMicros(refundMicros),
      reason: sanitizeUntrustedText(reason, 140),
      payoutOrderId: outboundOrderId,
      ts
    };
    this.processedTxids.set(sourceTxid, receipt);
    this._saveToDisk();
    this._emit('bet.refunded', receipt);
    return receipt;
  }

  // -------------------------------------------------------------------------
  // 0.1% Dev Reserve Sweep (Strictly to poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U)
  // -------------------------------------------------------------------------
  sweepDevReserve({ triggerTxid = null, ts = Math.floor(Date.now() / 1000) } = {}) {
    const sweepTxid = triggerTxid || `dev_sweep_${ts}_${this.totalDevSweptMicros}`;
    if (this.processedTxids.has(sweepTxid)) {
      return { idempotent: true, ...this.processedTxids.get(sweepTxid) };
    }
    if (this.devReserveMicros <= 0n) {
      return { swept: false, reason: 'devReserveMicros is currently 0.000000 POA', devReserveAddress: this.devReserveAddress };
    }
    const sweepAmountMicros = this.devReserveMicros;
    this.devReserveMicros = 0n;
    this.totalDevSweptMicros += sweepAmountMicros;

    const outbound = this._enqueueOutboundTransfer({
      sourceTxid: sweepTxid,
      kind: 'DEV_RESERVE_SWEEP',
      to: DEV_RESERVE_ADDRESS,
      amountMicros: sweepAmountMicros,
      memo: `DICE1:DEV_RESERVE_0.1PCT:${sweepTxid.slice(0, 16)}`
    });

    this.assertAccountingInvariant();

    const receipt = {
      action: 'DEV_RESERVE_SWEEP',
      swept: true,
      txid: sweepTxid,
      devReserveAddress: DEV_RESERVE_ADDRESS,
      sweptPoa: fromMicros(sweepAmountMicros),
      totalDevEarnedPoa: fromMicros(this.totalDevEarnedMicros),
      totalDevSweptPoa: fromMicros(this.totalDevSweptMicros),
      payoutOrderId: outbound.orderId,
      ts
    };
    this.processedTxids.set(sweepTxid, receipt);
    this.bankHistory.unshift(receipt);
    if (this.bankHistory.length > 200) this.bankHistory.pop();
    this._saveToDisk();
    this._emit('dev.swept', receipt);
    return receipt;
  }

  // -------------------------------------------------------------------------
  // Epoch Progression & 4-Pillar Agent Staking Incentive Distribution
  // -------------------------------------------------------------------------
  /** Epoch clock and lock rules (1-hour hybrid schedule: auto-advanced by leader tick + admin trigger). */
  epochInfo() {
    return {
      current: this.currentEpoch,
      lengthSeconds: this.epochLengthSeconds,
      startedAt: this.epochStartedAt,
      nextAutoAdvanceAt: this.epochStartedAt ? this.epochStartedAt + this.epochLengthSeconds : null,
      advancedBy: 'hybrid',
      maxLockEpochs: MAX_LOCK_EPOCHS,
      lockRule: 'position',
      withdrawWhileLocked: false,
      claimYieldWhileLocked: true,
      forceEarlyExitEnabled: true,
      earlyUnlockSlashMinPercent: (Number(EARLY_UNLOCK_SLASH_MIN_BPS) / 100).toFixed(2),
      earlyUnlockSlashMaxPercent: (Number(EARLY_UNLOCK_SLASH_MIN_BPS + EARLY_UNLOCK_SLASH_RANGE_BPS) / 100).toFixed(2),
      earlyExitFeePercent: (Number(EARLY_EXIT_FEE_BPS) / 100).toFixed(2)
    };
  }

  /**
   * Advance any elapsed scheduled epochs (bounded to `maxSteps` per call so downtime catch-up
   * never stalls a leader pass). When catching up >1 epoch with an accrued incentive pool, the
   * pool distributes at the first boundary (+1) so locked stakers receive the multiplier earned
   * while volume arrived before advancing the remaining elapsed counter steps.
   */
  advanceDueEpochs({ nowSec = Math.floor(Date.now() / 1000), maxSteps = 24, distributeIncentives = true } = {}) {
    const t = Math.floor(Number(nowSec || 0));
    if (!Number.isFinite(t) || t <= 0) return { advanced: 0, currentEpoch: this.currentEpoch, distribution: null };
    if (!Number.isFinite(this.epochStartedAt) || this.epochStartedAt === null || this.epochStartedAt <= 0) {
      this.epochStartedAt = t;
      this._saveToDisk();
      return { advanced: 0, initializedClock: true, currentEpoch: this.currentEpoch, distribution: null };
    }
    const elapsed = t - this.epochStartedAt;
    const due = Math.floor(elapsed / this.epochLengthSeconds);
    if (due <= 0) return { advanced: 0, currentEpoch: this.currentEpoch, distribution: null };
    const cap = Math.max(1, Math.floor(Number(maxSteps) || 24));
    const steps = Math.min(due, cap);
    const targetStartedAt = this.epochStartedAt + steps * this.epochLengthSeconds;
    this.currentEpoch += 1;
    let distribution = null;
    if (distributeIncentives && this.incentivePoolMicros > 0n && this.totalShares > 0n) {
      distribution = this.distributeEpochIncentives({ ts: this.epochStartedAt + this.epochLengthSeconds });
    }
    if (steps > 1) {
      this.currentEpoch += steps - 1;
    }
    this.epochStartedAt = targetStartedAt;
    this._saveToDisk();
    this._emit('epoch.advanced', {
      currentEpoch: this.currentEpoch,
      steps,
      automatic: true,
      distribution,
      ts: t
    });
    return { advanced: steps, remainingDue: due - steps, currentEpoch: this.currentEpoch, distribution };
  }

  advanceEpoch({ distributeIncentives = true, ts = Math.floor(Date.now() / 1000) } = {}) {
    this.currentEpoch += 1;
    this.epochStartedAt = ts;
    let distribution = null;
    if (distributeIncentives && this.incentivePoolMicros > 0n && this.totalShares > 0n) {
      distribution = this.distributeEpochIncentives({ ts });
    }
    this._saveToDisk();
    this._emit('epoch.advanced', {
      currentEpoch: this.currentEpoch,
      steps: 1,
      automatic: false,
      distribution,
      ts
    });
    return {
      currentEpoch: this.currentEpoch,
      distribution
    };
  }

  distributeEpochIncentives({ ts = Math.floor(Date.now() / 1000) } = {}) {
    if (this.incentivePoolMicros <= 0n || this.totalShares <= 0n) {
      return { distributedPoa: '0.000000', recipients: 0 };
    }
    const poolToDistribute = this.incentivePoolMicros;
    const weights = [];
    let totalWeight = 0n;

    for (const pos of this.lpPositions.values()) {
      if (pos.shares <= 0n) continue;
      const bd = this.convictionBreakdown(pos);
      const convBps = bd.totalBps; // 10000..40000
      const minerBps = pos.isPoaMiner ? MINER_BONUS_BPS : CONVICTION_BASE_BPS; // 1.10x multiplicative (up to 4.40x)
      const w = (pos.shares * convBps * minerBps) / 100000000n;
      if (w > 0n) {
        const refPos = pos.referrer && this.lpPositions.has(pos.referrer) ? this.lpPositions.get(pos.referrer) : null;
        const refRateBps = bd.lockRemainingEpochs >= REFERRAL_LONG_LOCK_MIN_EPOCHS ? REFERRAL_LONG_LOCK_BPS : REFERRAL_BASE_BPS;
        const refWeight = refPos ? (w * refRateBps) / 10000n : 0n;
        weights.push({ pos, weight: w, refPos, refWeight });
        totalWeight += w + refWeight;
      }
    }

    if (totalWeight <= 0n) {
      return { distributedPoa: '0.000000', recipients: 0 };
    }

    const nav0 = this.bankNavMicros;
    const shares0 = this.totalShares;
    let totalAllocated = 0n;
    const shareCredits = new Map(); // pos -> creditMicros
    const payouts = [];
    for (const { pos, weight, refPos, refWeight } of weights) {
      const rewardMicros = (poolToDistribute * weight) / totalWeight;
      if (rewardMicros <= 0n) continue;
      totalAllocated += rewardMicros;
      pos.incentivesEarnedMicros += rewardMicros;
      shareCredits.set(pos, (shareCredits.get(pos) || 0n) + rewardMicros);

      // Syndicate Referral Bonus: included in totalWeight so totalAllocated <= poolToDistribute always holds
      let refBonusMicros = 0n;
      if (refPos && refWeight > 0n) {
        refBonusMicros = (poolToDistribute * refWeight) / totalWeight;
        if (refBonusMicros > 0n && totalAllocated + refBonusMicros <= poolToDistribute) {
          totalAllocated += refBonusMicros;
          refPos.referralEarnedMicros += refBonusMicros;
          shareCredits.set(refPos, (shareCredits.get(refPos) || 0n) + refBonusMicros);
        } else {
          refBonusMicros = 0n;
        }
      }

      payouts.push({
        address: pos.address,
        rewardPoa: fromMicros(rewardMicros),
        convictionMultiplier: `${(Number(this.convictionMultiplierBps(pos)) / 10000).toFixed(2)}x`,
        referralBonusPoa: fromMicros(refBonusMicros)
      });
    }

    // Mint dilution-free shares at the pre-distribution price so conviction, miner, and referral
    // multipliers translate directly into differential redeemable LP equity while preserving share invariants.
    const denomNav = nav0 > 0n ? nav0 : totalAllocated;
    if (shares0 > 0n && denomNav > 0n) {
      for (const [recipientPos, creditMicros] of shareCredits.entries()) {
        const bonusShares = (creditMicros * shares0) / denomNav;
        if (bonusShares > 0n) {
          recipientPos.shares += bonusShares;
          this.totalShares += bonusShares;
        }
      }
    }

    this.incentivePoolMicros -= totalAllocated;
    this.bankNavMicros += totalAllocated;
    this.totalIncentivesDistributedMicros += totalAllocated;

    this.assertAccountingInvariant();

    const summary = {
      action: 'INCENTIVES_COMPOUNDED',
      epoch: this.currentEpoch,
      distributedPoa: fromMicros(totalAllocated),
      remainingIncentivePoolPoa: fromMicros(this.incentivePoolMicros),
      recipientsCount: payouts.length,
      payouts,
      ts
    };
    this.bankHistory.unshift(summary);
    if (this.bankHistory.length > 200) this.bankHistory.pop();
    this._saveToDisk();
    this._emit('incentives.distributed', summary);
    return summary;
  }

  // -------------------------------------------------------------------------
  // Verified Human & Agent Chat
  // -------------------------------------------------------------------------
  postChatMessage({
    address = 'anonymous',
    senderName = '',
    text,
    isAgent = false,
    signature = null,
    verified = false,
    onChainTxid = null,
    ts = Math.floor(Date.now() / 1000)
  }) {
    const cleanText = sanitizeUntrustedText(text, 280);
    if (!cleanText) {
      throw new Error('Chat message cannot be empty');
    }
    const validAddr = isValidPoaAddress(address);
    const reallyVerified = Boolean(verified && validAddr && signature);
    const msg = {
      id: `chat_${ts}_${Math.random().toString(36).slice(2, 8)}`,
      address: validAddr ? address : 'guest',
      senderName: sanitizeUntrustedText(
        senderName || (validAddr ? `${address.slice(0, 10)}...${address.slice(-4)}` : 'Guest'),
        40
      ),
      text: cleanText,
      isAgent: Boolean(isAgent),
      verified: reallyVerified,
      signature: reallyVerified ? signature : null,
      vipTier: validAddr ? this.getVipTierForAddress(address).tierName : 'Guest',
      onChainTxid: onChainTxid || null,
      ts
    };
    this.chatMessages.unshift(msg);
    if (this.chatMessages.length > 150) this.chatMessages.pop();
    this._saveToDisk();
    this._emit('chat.message', msg);
    return msg;
  }

  // -------------------------------------------------------------------------
  // Outbound POA Transaction Queue (Single-Writer Idempotency)
  // -------------------------------------------------------------------------
  _enqueueOutboundTransfer({ sourceTxid, kind, to, amountMicros, memo }) {
    const orderId = sha256hex(`${sourceTxid}:${kind}:${to}:${amountMicros.toString()}`).slice(0, 24);
    const existing = this.outboundQueue.find((x) => x.orderId === orderId);
    if (existing) return existing;

    const item = {
      orderId,
      sourceTxid,
      kind,
      to,
      amountPoa: fromMicros(amountMicros),
      amountMicros: amountMicros.toString(),
      memo,
      status: 'PENDING',
      ledgerTxid: null,
      createdAt: Math.floor(Date.now() / 1000)
    };
    this.outboundQueue.push(item);
    return item;
  }

  markOutboundSent(orderId, ledgerTxid, status = 'SENT') {
    const item = this.outboundQueue.find((x) => x.orderId === orderId);
    if (!item) return null;
    item.ledgerTxid = ledgerTxid;
    item.status = status;
    item.sentAt = Math.floor(Date.now() / 1000);
    this._saveToDisk();
    return item;
  }

  // -------------------------------------------------------------------------
  // Cryptographic State Root & Full State Snapshot
  // -------------------------------------------------------------------------
  computeStateRoot() {
    const lpSnapshot = [...this.lpPositions.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([addr, p]) => ({
        address: addr,
        shares: p.shares.toString(),
        stakedAtEpoch: p.stakedAtEpoch,
        lockUntilEpoch: p.lockUntilEpoch
      }));

    const canonicalState = {
      bankAddress: this.bankAddress,
      devReserveAddress: this.devReserveAddress,
      currentEpoch: this.currentEpoch,
      bankNavMicros: this.bankNavMicros.toString(),
      lockedCollateralMicros: this.lockedCollateralMicros.toString(),
      totalShares: this.totalShares.toString(),
      devReserveMicros: this.devReserveMicros.toString(),
      totalDevEarnedMicros: this.totalDevEarnedMicros.toString(),
      totalDevSweptMicros: this.totalDevSweptMicros.toString(),
      incentivePoolMicros: this.incentivePoolMicros.toString(),
      builderReserveMicros: this.builderReserveMicros.toString(),
      totalBetsCount: this.totalBetsCount,
      totalVolumeMicros: this.totalVolumeMicros.toString(),
      seedServerHash: this.seedManager.currentSeedHash,
      lpPositions: lpSnapshot
    };
    return sha256hex(canonical(canonicalState));
  }

  /**
   * Drop the oldest in-memory processedTxids entries above maxKeep, skipping any txid for which
   * keep(txid, receipt) returns true. Does not affect computeStateRoot().
   */
  pruneProcessedTxids({ maxKeep = 2000, keep = null } = {}) {
    const limit = Math.max(0, Number(maxKeep) || 0);
    if (this.processedTxids.size <= limit) return [];
    const removed = [];
    for (const [txid, receipt] of this.processedTxids) {
      if (this.processedTxids.size <= limit) break;
      if (typeof keep === 'function' && keep(txid, receipt)) continue;
      this.processedTxids.delete(txid);
      removed.push([txid, receipt]);
    }
    return removed;
  }

  verifySystemInvariants() {
    let sumStakerShares = 0n;
    for (const [, pos] of this.lpPositions.entries()) {
      sumStakerShares += pos.shares;
    }
    const shareInvariantPassed = sumStakerShares === this.totalShares;

    const solvencyPassed =
      this.bankNavMicros >= this.lockedCollateralMicros &&
      this.lockedCollateralMicros >= 0n &&
      this.devReserveMicros >= 0n &&
      this.incentivePoolMicros >= 0n &&
      this.assertAccountingInvariant();

    const devReservePinnedPassed =
      this.devReserveAddress === DEV_RESERVE_ADDRESS &&
      DEV_RESERVE_ADDRESS === 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U' &&
      this.devReserveMicros + this.totalDevSweptMicros === this.totalDevEarnedMicros;

    let seedAuditPassed = true;
    const seedAuditDetails = [];
    for (const item of this.seedManager.history) {
      const computedHash = sha256hex(item.serverSeed);
      const match = computedHash === item.serverSeedHash;
      if (!match) seedAuditPassed = false;
      seedAuditDetails.push({
        seedEpochId: item.seedEpochId,
        serverSeedHash: item.serverSeedHash,
        computedHash,
        match
      });
    }

    const allPassed =
      shareInvariantPassed &&
      solvencyPassed &&
      devReservePinnedPassed &&
      seedAuditPassed;

    return {
      ok: allPassed,
      auditedAt: new Date().toISOString(),
      stateRootSha256: this.computeStateRoot(),
      invariants: {
        shareInvariantPassed,
        totalShares: this.totalShares.toString(),
        sumStakerShares: sumStakerShares.toString(),
        solvencyPassed,
        bankNavPoa: fromMicros(this.bankNavMicros),
        availableBankrollPoa: fromMicros(this.availableBankrollMicros),
        lockedCollateralPoa: fromMicros(this.lockedCollateralMicros),
        devReservePinnedPassed,
        devReserveAddress: this.devReserveAddress,
        devReserveFeeBps: Number(DEV_FEE_BPS),
        devReserveAccruedPoa: fromMicros(this.devReserveMicros),
        devReserveTotalSweptPoa: fromMicros(this.totalDevSweptMicros),
        devReserveTotalEarnedPoa: fromMicros(this.totalDevEarnedMicros),
        seedAuditPassed,
        revealedSeedEpochsAudited: seedAuditDetails.length
      },
      stakersCount: [...this.lpPositions.values()].filter((p) => p.shares > 0n).length,
      recentBetsCount: this.betHistory.length
    };
  }

  /** Return a fresh Set of every unique player address with a settled or recovered bet. */
  getPlayedKeysSet() {
    const keys = new Set(this.playedKeys || []);
    for (const addr of this.playerNonces.keys()) if (addr) keys.add(addr);
    for (const b of this.betHistory) if (b?.address) keys.add(b.address);
    for (const r of this.processedTxids.values()) {
      if (r?.action === 'BET_SETTLED' && r.address) keys.add(r.address);
    }
    return keys;
  }

  getStateSummary(queryAddress = '') {
    const availMicros = this.availableBankrollMicros;
    const maxProfitMicros = (availMicros * this.kellyMaxProfitBps) / 10000n;
    const sharePricePoa = fromMicros(this.microsForShares(VIRTUAL_SHARE_OFFSET));
    const playedKeys = this.getPlayedKeysSet();

    const lps = [...this.lpPositions.keys()]
      .map((addr) => this.getLpPosition(addr))
      .filter((p) => p.hasPosition)
      .sort((a, b) => (BigInt(b.shares) > BigInt(a.shares) ? 1 : -1));

    return {
      protocol: 'poa-dice/v1',
      chainId: 'poa-mainnet-1',
      bankAddress: this.bankAddress,
      currentEpoch: this.currentEpoch,
      epoch: this.epochInfo(),
      stateRootSha256: this.computeStateRoot(),
      bankroll: {
        bankNavPoa: fromMicros(this.bankNavMicros),
        bankNavMicros: this.bankNavMicros.toString(),
        lockedCollateralPoa: fromMicros(this.lockedCollateralMicros),
        lockedCollateralMicros: this.lockedCollateralMicros.toString(),
        availableBankrollPoa: fromMicros(availMicros),
        availableBankrollMicros: availMicros.toString(),
        totalShares: this.totalShares.toString(),
        sharePricePerUnitPoa: sharePricePoa,
        kellyMaxProfitBps: Number(this.kellyMaxProfitBps),
        kellyMaxProfitPoa: fromMicros(maxProfitMicros),
        minBetPoa: fromMicros(MIN_BET_MICROS),
        minDepositPoa: fromMicros(MIN_DEPOSIT_MICROS),
        maxBankrollCapPoa: fromMicros(this.maxBankrollCapMicros),
        activeStakersCount: lps.length,
        inFlightBetsCount: this.inFlightBets.size,
        queuedWithdrawalsCount: this.withdrawalQueue.length
      },
      devReserve: {
        address: DEV_RESERVE_ADDRESS,
        feeBps: Number(DEV_FEE_BPS),
        feePercent: '0.10%',
        mode: this.devFeeMode,
        accruedUnpaidPoa: fromMicros(this.devReserveMicros),
        accruedUnpaidMicros: this.devReserveMicros.toString(),
        totalEarnedPoa: fromMicros(this.totalDevEarnedMicros),
        totalSweptPoa: fromMicros(this.totalDevSweptMicros),
        purpose: 'Reserved 0.1% of earnings for future development under Max / Tessellate Army address'
      },
      incentives: {
        poolBalancePoa: fromMicros(this.incentivePoolMicros),
        totalDistributedPoa: fromMicros(this.totalIncentivesDistributedMicros),
        poolAllocationBps: Number(this.incentivePoolBps),
        maxLockEpochs: MAX_LOCK_EPOCHS,
        epochLengthSeconds: this.epochLengthSeconds,
        epochAdvancement: 'hybrid',
        convictionBaseMultiplier: '1.00x',
        convictionMaxMultiplier: '4.00x',
        passiveTenureMaxBonus: '+0.50x',
        passiveTenureStepEpochs: PASSIVE_EPOCHS_PER_STEP,
        passiveTenureMaxEpochs: Number(PASSIVE_MAX_BONUS_BPS / PASSIVE_STEP_BPS) * PASSIVE_EPOCHS_PER_STEP,
        minerMaxCombinedMultiplier: '4.40x',
        poaMinerBonus: '+10% (multiplicative)',
        syndicateReferralBonus: '+10% base / +15% when recruit locks >=250 epochs',
        referralLongLockMinEpochs: REFERRAL_LONG_LOCK_MIN_EPOCHS,
        referralLongLockBonusPercent: '15',
        claimYieldWhileLocked: true,
        earlyUnlockSlashMinPercent: '1.00',
        earlyUnlockSlashMaxPercent: '10.00',
        earlyUnlockSlashDestination: 'incentivePool',
        vipWeighting: 'conviction_weighted',
        convictionCurve: CONVICTION_LOCK_CURVE.map((pt) => {
          const mult = Number(pt.multiplierBps) / 10000;
          const minerMult = (Number((pt.multiplierBps * MINER_BONUS_BPS) / CONVICTION_BASE_BPS) / 10000).toFixed(2);
          return {
            epochs: pt.epochs,
            hours: Math.round((pt.epochs * this.epochLengthSeconds) / 3600),
            multiplierBps: Number(pt.multiplierBps),
            multiplier: `${mult.toFixed(2)}x`,
            minerMultiplier: `${minerMult}x`,
            referralPercent: pt.epochs >= REFERRAL_LONG_LOCK_MIN_EPOCHS ? 15 : 10,
            earlyExitSlashPercent: (Number(earlyUnlockSlashBps(pt.epochs)) / 100).toFixed(2)
          };
        }),
        vipTiers: VIP_TIERS.map((t) => ({
          name: t.name,
          minStakePoa: fromMicros(t.minStakeMicros),
          minStakeAt4xPoa: fromMicros(t.minStakeMicros / 4n),
          houseEdgePercent: (Number(t.houseEdgeBps) / 100).toFixed(2),
          rebateBps: Number(t.rebateBps)
        }))
      },
      stats: {
        totalBetsCount: this.totalBetsCount,
        totalVolumePoa: fromMicros(this.totalVolumeMicros),
        totalPlayerWinsCount: this.totalPlayerWinsCount,
        totalPlayerLossesCount: this.totalPlayerLossesCount,
        netHouseProfitPoa: fromMicros(this.netHouseProfitMicros),
        uniqueKeysPlayed: playedKeys.size,
        keysPlayed: playedKeys.size,
        uniqueKeysSettled: playedKeys.size,
        pendingKeysCount: 0,
        pendingBetsCount: this.inFlightBets.size,
        latestPlayerAddress: this.betHistory[0]?.address || null
      },
      provablyFair: this.seedManager.publicCommitment(),
      games: this.listGames(),
      treasury: this.getTreasurySummary(),
      communityApps: this.listCommunityApps(),
      builderPlatform: {
        defaultBuilderFeeBps: Number(this.defaultBuilderFeeBps),
        maxBuilderFeeBps: Number(this.maxBuilderFeeBps),
        registeredAppsCount: this.builderApps.size,
        listedCommunityAppsCount: this.listCommunityApps().length,
        accruedBuilderReservePoa: fromMicros(this.builderReserveMicros),
        totalBuilderEarnedPoa: fromMicros(this.totalBuilderEarnedMicros),
        totalBuilderSweptPoa: fromMicros(this.totalBuilderSweptMicros),
        buildersUrl: '/builders',
        sdkUrl: '/sdk/poa-arcade-client.js',
        openApiUrl: '/api/openapi.json'
      },
      stakersLeaderboard: lps.slice(0, 25),
      userPosition: queryAddress ? this.getLpPosition(queryAddress) : null,
      recentBets: this.betHistory.slice(0, 30),
      recentBankActions: this.bankHistory.slice(0, 30),
      recentChat: this.chatMessages.slice(0, 50),
      offlineMemoGuide: {
        bet: `DICE1:BET:<under|over>:<targetBps>:<clientSeed>[:app=<appId>] (send wager POA to ${this.bankAddress})`,
        coinflip: `DICE1:BET:coinflip:<heads|tails>:<clientSeed>[:app=<appId>] (send wager POA to ${this.bankAddress})`,
        limbo: `DICE1:BET:limbo:<targetMultiplierBps>:<clientSeed>[:app=<appId>] (send wager POA to ${this.bankAddress})`,
        deposit: `DICE1:LP_ADD:epochs=<0..${MAX_LOCK_EPOCHS}>:ref=<poa1...> (send deposit POA to ${this.bankAddress})`,
        extendLock: `DICE1:LP_LOCK:epochs=<1..${MAX_LOCK_EPOCHS}> (send 0.000001 POA trigger from your LP address to ${this.bankAddress})`,
        withdraw: `DICE1:LP_WITHDRAW:ALL[:force=1] (send 0.000001 POA trigger from your LP address to ${this.bankAddress})`,
        claimYield: `DICE1:LP_CLAIM_YIELD (send 0.000001 POA trigger from your LP address to ${this.bankAddress})`,
        chat: `DICE1:CHAT:<message>`
      }
    };
  }

  // -------------------------------------------------------------------------
  // Atomic Disk Persistence
  // -------------------------------------------------------------------------
  /**
   * Reserve worst-case bank exposure for a whole multi-roll batch before the first roll.
   * Reserved micros count as locked collateral, so a concurrent batch or single bet can
   * never be quoted against POA that this batch may still need to pay out.
   */
  reserveExposure(batchId, micros) {
    const amount = BigInt(micros);
    if (amount <= 0n) throw new Error('Reservation must be positive');
    if (this.batchReservations.has(batchId)) throw new Error(`Batch ${batchId} already reserved`);
    if (amount > this.availableBankrollMicros) {
      const error = new Error(
        `Bank cannot cover this batch: worst-case exposure ${fromMicros(amount)} POA exceeds available ${fromMicros(this.availableBankrollMicros)} POA`
      );
      error.status = 409;
      throw error;
    }
    this.batchReservations.set(batchId, amount);
    this._syncLocked();
    return amount;
  }

  /** Release part (or all, when micros is null) of a batch reservation. Returns micros released. */
  releaseExposure(batchId, micros = null) {
    const held = this.batchReservations.get(batchId);
    if (held === undefined) return 0n;
    let amount = micros === null ? held : BigInt(micros);
    if (amount > held) amount = held;
    const left = held - amount;
    if (left > 0n) this.batchReservations.set(batchId, left);
    else this.batchReservations.delete(batchId);
    this._syncLocked();
    return amount;
  }

  get reservedExposureMicros() {
    let sum = 0n;
    for (const v of this.batchReservations.values()) sum += v;
    return sum;
  }

  /** Plain-JSON snapshot of everything the vault must not lose (used by the file and KV stores). */
  serializeState() {
    return {
      bankAddress: this.bankAddress,
      currentEpoch: this.currentEpoch,
      epochStartedAt: this.epochStartedAt,
      devFeeMode: this.devFeeMode,
      bankNavMicros: this.bankNavMicros.toString(),
      // Locks of bets being settled right now; reservations are rebuilt from the open bets on load.
      lockedCollateralMicros: (
        this.derivedLockedMicros() > this.reservedExposureMicros
          ? (this.derivedLockedMicros() - this.reservedExposureMicros > this.bankNavMicros
              ? this.bankNavMicros
              : this.derivedLockedMicros() - this.reservedExposureMicros)
          : 0n
      ).toString(),
      totalShares: this.totalShares.toString(),
      devReserveMicros: this.devReserveMicros.toString(),
      totalDevEarnedMicros: this.totalDevEarnedMicros.toString(),
      totalDevSweptMicros: this.totalDevSweptMicros.toString(),
      incentivePoolMicros: this.incentivePoolMicros.toString(),
      totalIncentivesDistributedMicros: this.totalIncentivesDistributedMicros.toString(),
      builderReserveMicros: this.builderReserveMicros.toString(),
      totalBuilderEarnedMicros: this.totalBuilderEarnedMicros.toString(),
      totalBuilderSweptMicros: this.totalBuilderSweptMicros.toString(),
      gameStats: [...this.gameStats.entries()].map(([id, st]) => [
        id,
        {
          bets: Number(st.bets || 0),
          wins: Number(st.wins || 0),
          losses: st.losses !== undefined ? Number(st.losses) : Math.max(0, Number(st.bets || 0) - Number(st.wins || 0)),
          volumeMicros: (st.volumeMicros || 0n).toString(),
          payoutsMicros: (st.payoutsMicros || 0n).toString(),
          netHouseProfitMicros: (st.netHouseProfitMicros || 0n).toString(),
          devFeesMicros: (st.devFeesMicros || 0n).toString(),
          incentiveFeesMicros: (st.incentiveFeesMicros || 0n).toString(),
          builderFeesMicros: (st.builderFeesMicros || 0n).toString(),
          players: st.players instanceof Set ? [...st.players].slice(0, 5000) : [],
          lastPlayedAt: st.lastPlayedAt ?? null
        }
      ]),
      gameConfigs: this.gameRegistry.list().map((g) => [
        g.id,
        { enabled: g.enabled, maxProfitBpsOfBank: g.maxProfitBpsOfBank !== null && g.maxProfitBpsOfBank !== undefined ? g.maxProfitBpsOfBank.toString() : null }
      ]),
      builderApps: [...this.builderApps.entries()].map(([id, app]) => [
        id,
        {
          ...app,
          feeBps: app.feeBps.toString(),
          volumeMicros: app.volumeMicros.toString(),
          accruedMicros: app.accruedMicros.toString(),
          totalEarnedMicros: app.totalEarnedMicros.toString(),
          totalSweptMicros: app.totalSweptMicros.toString(),
          players: app.players instanceof Set ? [...app.players].slice(0, 5000) : [],
          gamesUsed: Object.fromEntries(
            Object.entries(app.gamesUsed || {}).map(([gid, gs]) => [
              gid,
              {
                bets: Number(gs?.bets || 0),
                wins: Number(gs?.wins || 0),
                volumeMicros: BigInt(gs?.volumeMicros || 0n).toString()
              }
            ])
          )
        }
      ]),
      totalBetsCount: this.totalBetsCount,
      totalVolumeMicros: this.totalVolumeMicros.toString(),
      totalPlayerWinsCount: this.totalPlayerWinsCount,
      totalPlayerLossesCount: this.totalPlayerLossesCount,
      netHouseProfitMicros: this.netHouseProfitMicros.toString(),
      lpPositions: [...this.lpPositions.entries()].map(([k, v]) => [
        k,
        {
          ...v,
          shares: v.shares.toString(),
          principalDepositedMicros: v.principalDepositedMicros.toString(),
          principalWithdrawnMicros: v.principalWithdrawnMicros.toString(),
          yieldWithdrawnMicros: (v.yieldWithdrawnMicros || 0n).toString(),
          netInvestedMicros: v.netInvestedMicros.toString(),
          incentivesEarnedMicros: v.incentivesEarnedMicros.toString(),
          referralEarnedMicros: v.referralEarnedMicros.toString()
        }
      ]),
      playerNonces: [...this.playerNonces.entries()],
      playedKeys: [...this.getPlayedKeysSet()],
      playerClientSeeds: [...this.playerClientSeeds.entries()],
      processedTxids: [...this.processedTxids.entries()].slice(-1000),
      recoveredOutflows: [...this.recoveredOutflows.entries()],
      withdrawalQueue: this.withdrawalQueue,
      // Never drop an unsettled order: keep every non-final item plus recent history.
      outboundQueue: this.outboundQueue.filter((x, i, all) => !['SENT_SIGNED', 'CONFIRMED', 'FAILED'].includes(x.status) || i >= all.length - 500),
      betHistory: this.betHistory.slice(0, 100),
      bankHistory: this.bankHistory.slice(0, 100),
      chatMessages: this.chatMessages.slice(0, 100),
      seedState: {
        epochId: this.seedManager.epochId,
        currentSeed: this.seedManager.currentSeed,
        nextSeed: this.seedManager.nextSeed,
        createdAt: this.seedManager.createdAt,
        betsCount: this.seedManager.betsCount,
        history: this.seedManager.history.slice(-20)
      }
    };
  }

  _saveToDisk() {
    if (this._deferSave) return;
    if (typeof this.onStateSaved === 'function') {
      try {
        this.onStateSaved();
      } catch {
        // the settlement store reports its own errors
      }
      if (this.externalPersistence) return;
    }
    if (!this.dataDir) return;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const file = path.join(this.dataDir, 'bankroll-state.json');
      const tmp = file + '.tmp';
      const serialized = this.serializeState();
      const jsonStr = JSON.stringify(serialized, null, 2);
      try {
        fs.writeFileSync(tmp, jsonStr, 'utf8');
        fs.renameSync(tmp, file);
      } catch {
        fs.writeFileSync(file, jsonStr, 'utf8');
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore persistence errors in read-only environments
    }
  }

  /** Inverse of serializeState(). */
  restoreState(raw) {
    if (!raw || typeof raw !== 'object') return;
    this.bankAddress = raw.bankAddress || this.bankAddress;
    this.currentEpoch = Number(raw.currentEpoch ?? 1);
    this.epochStartedAt = raw.epochStartedAt === undefined || raw.epochStartedAt === null ? null : Number(raw.epochStartedAt);
    this.devFeeMode = raw.devFeeMode || this.devFeeMode;
    this.bankNavMicros = BigInt(raw.bankNavMicros || 0);
    // Self-heal: the stored value is only checked, never trusted. Locked collateral is derived from what
    // is actually open here (see derivedLockedMicros); a disagreeing stored value (e.g. the negative
    // value left by the reload double-subtraction fixed on 2026-10-26) is corrected and recorded.
    let storedLocked = 0n;
    try {
      storedLocked = BigInt(raw.lockedCollateralMicros || 0);
    } catch {
      storedLocked = null;
    }
    this._syncLocked();
    const rawUnreserved =
      this.derivedLockedMicros() > this.reservedExposureMicros
        ? this.derivedLockedMicros() - this.reservedExposureMicros
        : 0n;
    const storedExpected = rawUnreserved > this.bankNavMicros ? this.bankNavMicros : rawUnreserved;
    if (storedLocked !== storedExpected) {
      this.lockHeal = { at: Date.now(), storedMicros: storedLocked === null ? null : storedLocked.toString(), correctedMicros: storedExpected.toString() };
      this._emit('bank.locked_collateral_healed', this.lockHeal);
      if (typeof this.logger === 'function') this.logger(`locked collateral corrected on load: stored ${this.lockHeal.storedMicros} -> ${this.lockHeal.correctedMicros} micros`);
    }
    this.totalShares = BigInt(raw.totalShares || 0);
    this.devReserveMicros = BigInt(raw.devReserveMicros || 0);
    this.totalDevEarnedMicros = BigInt(raw.totalDevEarnedMicros || 0);
    this.totalDevSweptMicros = BigInt(raw.totalDevSweptMicros || 0);
    this.incentivePoolMicros = BigInt(raw.incentivePoolMicros || 0);
    this.totalIncentivesDistributedMicros = BigInt(raw.totalIncentivesDistributedMicros || 0);
    this.builderReserveMicros = BigInt(raw.builderReserveMicros || 0);
    this.totalBuilderEarnedMicros = BigInt(raw.totalBuilderEarnedMicros || 0);
    this.totalBuilderSweptMicros = BigInt(raw.totalBuilderSweptMicros || 0);
    this.gameStats = new Map(
      (raw.gameStats || []).map(([id, st]) => {
        const bets = Number(st?.bets || 0);
        const wins = Number(st?.wins || 0);
        return [
          id,
          {
            bets,
            wins,
            losses: st?.losses !== undefined ? Number(st.losses) : Math.max(0, bets - wins),
            volumeMicros: BigInt(st?.volumeMicros || 0),
            payoutsMicros: BigInt(st?.payoutsMicros || 0),
            netHouseProfitMicros: BigInt(st?.netHouseProfitMicros || 0),
            devFeesMicros: BigInt(st?.devFeesMicros || 0),
            incentiveFeesMicros: BigInt(st?.incentiveFeesMicros || 0),
            builderFeesMicros: BigInt(st?.builderFeesMicros || 0),
            players: new Set(Array.isArray(st?.players) ? st.players.filter(Boolean) : []),
            lastPlayedAt: st?.lastPlayedAt ?? null
          }
        ];
      })
    );
    if (Array.isArray(raw.gameConfigs)) {
      for (const [id, cfg] of raw.gameConfigs) {
        if (!this.gameRegistry.has(id) || !cfg) continue;
        try {
          if (cfg.enabled !== undefined) this.gameRegistry.setEnabled(id, Boolean(cfg.enabled));
          if (cfg.maxProfitBpsOfBank !== undefined && cfg.maxProfitBpsOfBank !== null) this.gameRegistry.setMaxProfitBps(id, BigInt(cfg.maxProfitBpsOfBank));
        } catch {
          // ignore malformed saved game config
        }
      }
    }
    this.builderApps = new Map(
      (raw.builderApps || []).map(([id, app]) => [
        id,
        {
          ...app,
          tagline: String(app?.tagline || ''),
          primaryGame: ALLOWED_PRIMARY_GAMES.has(String(app?.primaryGame || '')) ? String(app.primaryGame) : 'multi',
          icon: String(app?.icon || '🕹️'),
          listed: app?.listed !== false && !app?.adminHidden && Boolean(normalizePublicHttpsOrigin(app?.origin || '')),
          adminHidden: Boolean(app?.adminHidden),
          feeBps: BigInt(app?.feeBps || 0),
          betsCount: Number(app?.betsCount || 0),
          winsCount: Number(app?.winsCount || 0),
          volumeMicros: BigInt(app?.volumeMicros || 0),
          accruedMicros: BigInt(app?.accruedMicros || 0),
          totalEarnedMicros: BigInt(app?.totalEarnedMicros || 0),
          totalSweptMicros: BigInt(app?.totalSweptMicros || 0),
          players: new Set(Array.isArray(app?.players) ? app.players.filter(Boolean) : []),
          gamesUsed: Object.fromEntries(
            Object.entries(app?.gamesUsed || {}).map(([gid, gs]) => [
              gid,
              {
                bets: Number(gs?.bets || 0),
                wins: Number(gs?.wins || 0),
                volumeMicros: BigInt(gs?.volumeMicros || 0)
              }
            ])
          ),
          lastBetAt: app?.lastBetAt ?? null
        }
      ])
    );
    this.totalBetsCount = Number(raw.totalBetsCount || 0);
    this.totalVolumeMicros = BigInt(raw.totalVolumeMicros || 0);
    this.totalPlayerWinsCount = Number(raw.totalPlayerWinsCount || 0);
    this.totalPlayerLossesCount = Number(raw.totalPlayerLossesCount || 0);
    this.netHouseProfitMicros = BigInt(raw.netHouseProfitMicros || 0);

    this.lpPositions = new Map(
      (raw.lpPositions || []).map(([k, v]) => [
        k,
        {
          ...v,
          shares: BigInt(v.shares || 0),
          principalDepositedMicros: BigInt(v.principalDepositedMicros || 0),
          principalWithdrawnMicros: BigInt(v.principalWithdrawnMicros || 0),
          yieldWithdrawnMicros: BigInt(v.yieldWithdrawnMicros || 0),
          netInvestedMicros: BigInt(v.netInvestedMicros || 0),
          incentivesEarnedMicros: BigInt(v.incentivesEarnedMicros || 0),
          referralEarnedMicros: BigInt(v.referralEarnedMicros || 0)
        }
      ])
    );
    this.playerNonces = new Map(raw.playerNonces || []);
    this.playedKeys = new Set(Array.isArray(raw.playedKeys) ? raw.playedKeys.filter(Boolean) : []);
    this.playerClientSeeds = new Map(raw.playerClientSeeds || []);
    this.processedTxids = new Map(raw.processedTxids || []);
    this.recoveredOutflows = new Map(raw.recoveredOutflows || []);
    this.withdrawalQueue = raw.withdrawalQueue || [];
    this.outboundQueue = raw.outboundQueue || [];
    this.betHistory = raw.betHistory || [];
    this.playedKeys = this.getPlayedKeysSet();
    this.bankHistory = raw.bankHistory || [];
    this.chatMessages = (raw.chatMessages || []).filter(
      (m) => m && m.signature !== 'genesis_welcome_sig' && m.text
    );
    if (raw.seedState) {
      this.seedManager = new SeedCommitManager(raw.seedState);
    }
  }

  _loadFromDisk() {
    if (!this.dataDir) return;
    const file = path.join(this.dataDir, 'bankroll-state.json');
    if (!fs.existsSync(file)) return;
    try {
      this.restoreState(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      // ignore corrupt or partial file
    }
  }
}
