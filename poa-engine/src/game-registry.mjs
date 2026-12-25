// @ts-nocheck
/**
 * game-registry.mjs — Pluggable Multi-Game Engine & Registry for POA Arcade / POA Dice.
 *
 * Every game plugs into the shared ERC-4626 POA LP bankroll vault with:
 *   - Pure BigInt micro-POA math (1 POA = 1,000,000 micros; zero float rounding drift)
 *   - Deterministic HMAC-SHA256 commit-reveal proofs (verifiable offline)
 *   - Per-game Kelly max-profit caps & emergency pause circuit breakers
 *   - Unified GAME1:<gameId>:... on-chain memos (with DICE1:BET:... kept 100% compatible)
 *
 * Built-in games:
 *   1. dice     — 0.00–99.99 slider (Roll Under / Roll Over, 1%–98% win chance)
 *   2. coinflip — 50/50 Heads or Tails (1.9800x at 1.00% base edge, up to 1.9860x VIP)
 *   3. limbo    — Target multiplier 1.01x–100.00x (exact integer edge curve, 0.50% per-game Kelly cap)
 */

import { MICROS_PER_POA, fromMicros, sanitizeUntrustedText, toMicros } from './crypto-poa.mjs';
import {
  ROLL_MODULO,
  computeRoll,
  computeUniformRange,
  evaluateRoll,
  formatRollDisplay,
  hashServerSeed,
  validateTarget
} from './provably-fair.mjs';

export const DEFAULT_MIN_WAGER_MICROS = 1_000_000n; // 1.000000 POA
export const LIMBO_MIN_MULT_BPS = 101; // 1.01x
export const LIMBO_MAX_MULT_BPS = 9900; // 99.00x (matches MAX_WIN_MULTIPLE=99 on bank signer)
const LIMBO_SPACE = 1_000_000n;
const LIMBO_DISPLAY_CAP_BPS = 100_000_000n; // 1,000,000.00x display ceiling

export function formatMultiplierBps(bps) {
  const n = BigInt(bps);
  const whole = n / 100n;
  const frac = (n % 100n).toString().padStart(2, '0');
  return `${whole}.${frac}x`;
}

export function parseLimboMultiplierBps(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/x$/, '');
  if (!s) return null;
  if (/^\d+\.\d{1,2}$/.test(s)) {
    const [w, f] = s.split('.');
    return Number(w) * 100 + Number(f.padEnd(2, '0'));
  }
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    // Support both raw bps (101..10000) and plain integer multiplier (2..100 -> 200..10000)
    if (n >= LIMBO_MIN_MULT_BPS && n <= LIMBO_MAX_MULT_BPS) return n;
    if (n >= 2 && n <= 100) return n * 100;
  }
  return null;
}

function cleanSeedForMemo(seed) {
  return sanitizeUntrustedText(String(seed || 'default').replace(/[:\r\n]/g, '_'), 64) || 'default';
}

function suffixApp(memo, appId) {
  const clean = String(appId || '').trim().toLowerCase();
  return clean && /^[a-z0-9][a-z0-9_-]{1,31}$/.test(clean) ? `${memo}:app=${clean}` : memo;
}

function computeKellyCap({ availMicros, vaultKellyBps, gameMaxProfitBps, multiplierMicros }) {
  const effKellyBps = gameMaxProfitBps != null && gameMaxProfitBps < vaultKellyBps ? gameMaxProfitBps : vaultKellyBps;
  const maxProfitMicros = (availMicros * effKellyBps) / 10000n;
  const netMultMicros = multiplierMicros > MICROS_PER_POA ? multiplierMicros - MICROS_PER_POA : 1n;
  const maxWagerMicros = (maxProfitMicros * MICROS_PER_POA) / netMultMicros;
  return { effKellyBps, maxProfitMicros, maxWagerMicros };
}

// ---------------------------------------------------------------------------
// 1. DICE — Classic 0.00–99.99 Slider (100% identical to legacy POA Dice math)
// ---------------------------------------------------------------------------
export const DICE_GAME = {
  id: 'dice',
  name: 'POA Dice',
  shortName: 'Dice',
  route: '/',
  icon: '🎲',
  tagline: 'Provably fair 0.00–99.99 slider with Roll Under or Roll Over.',
  previewLabel: '0.00 – 99.99 Slider',
  previewMeta: '1%–98% Win · 1.01x–99x',
  enabled: true,
  maxProfitBpsOfBank: null, // inherits vault kellyMaxProfitBps (default 1.00%) unless overridden by admin
  minWagerMicros: DEFAULT_MIN_WAGER_MICROS,
  maxMultiplierBps: 9900,
  memoPrefix: 'DICE1:BET',
  memoExample: 'DICE1:BET:under:4950:agent-seed',
  paramSchema: {
    direction: { type: 'string', enum: ['under', 'over'], default: 'under' },
    targetBps: { type: 'integer', minimum: 100, maximum: 9899, default: 4950 }
  },

  validateParams(params = {}) {
    const targetBps = params.targetBps ?? params.target_bps ?? 4950;
    const direction = params.direction ?? 'under';
    const v = validateTarget({ targetBps, direction });
    if (!v.valid) return { valid: false, error: v.error };
    return {
      valid: true,
      normalized: { direction: v.direction, targetBps: v.targetBps },
      direction: v.direction,
      targetBps: v.targetBps,
      targetDisplay: v.targetDisplay,
      winChanceBps: v.winChanceBps,
      winChancePercent: v.winChancePercent,
      summary: `roll ${v.direction} ${v.targetDisplay}`
    };
  },

  quote({ amountMicros, houseEdgeBps, availableBankrollMicros, vaultKellyBps, params }) {
    const v = this.validateParams(params);
    if (!v.valid) return { valid: false, error: v.error };
    const winChanceBps = BigInt(v.winChanceBps);
    const multiplierMicros = ((10000n - houseEdgeBps) * MICROS_PER_POA) / winChanceBps;
    const multiplierDisplay = `${(Number(multiplierMicros) / 1_000_000).toFixed(4)}x`;
    const payoutMicros = (amountMicros * multiplierMicros) / MICROS_PER_POA;
    const profitMicros = payoutMicros > amountMicros ? payoutMicros - amountMicros : 0n;
    const { maxProfitMicros, maxWagerMicros, effKellyBps } = computeKellyCap({
      availMicros: availableBankrollMicros,
      vaultKellyBps,
      gameMaxProfitBps: this.maxProfitBpsOfBank,
      multiplierMicros
    });
    return {
      valid: true,
      gameId: this.id,
      params: v.normalized,
      direction: v.direction,
      targetBps: v.targetBps,
      targetDisplay: v.targetDisplay,
      winChanceBps: v.winChanceBps,
      winChancePercent: v.winChancePercent,
      multiplierMicros,
      multiplierDisplay,
      payoutMicros,
      profitMicros,
      maxProfitMicros,
      maxWagerMicros,
      effKellyBps,
      summary: v.summary
    };
  },

  formatMemo({ params = {}, clientSeed = 'default', appId = null }) {
    const v = this.validateParams(params);
    if (!v.valid) throw new Error(v.error);
    const seed = cleanSeedForMemo(clientSeed);
    return suffixApp(`DICE1:BET:${v.direction}:${v.targetBps}:${seed}`, appId);
  },

  resolve({ serverSeed, clientSeed = 'default', nonce = 1, betTxid = '0', params }) {
    const v = this.validateParams(params);
    if (!v.valid) throw new Error(v.error);
    const roll = computeRoll({ serverSeed, clientSeed, nonce, betTxid });
    const outcome = evaluateRoll({ rollBps: roll.rollBps, targetBps: v.targetBps, direction: v.direction });
    return {
      gameId: this.id,
      won: outcome.won,
      rollBps: roll.rollBps,
      rollDisplay: roll.rollDisplay,
      memoRollDisplay: roll.rollDisplay,
      outcomeValue: roll.rollBps,
      outcomeDisplay: roll.rollDisplay,
      direction: v.direction,
      targetBps: v.targetBps,
      targetDisplay: v.targetDisplay,
      winChanceBps: v.winChanceBps,
      winChancePercent: v.winChancePercent,
      message: roll.message,
      hmacHex: roll.hmacHex,
      uint64Value: roll.uint64Value
    };
  },

  verify({ serverSeed, serverSeedHash, clientSeed = 'default', nonce = 1, betTxid = '0', params }) {
    const computedHash = hashServerSeed(serverSeed);
    const seedHashMatches = serverSeedHash ? computedHash === String(serverSeedHash).trim().toLowerCase() : true;
    const res = this.resolve({ serverSeed, clientSeed, nonce, betTxid, params });
    return {
      valid: seedHashMatches,
      seedHashMatches,
      serverSeedHash: computedHash,
      expectedServerSeedHash: serverSeedHash || computedHash,
      clientSeed,
      nonce: Number(nonce),
      betTxid,
      ...res
    };
  }
};

// ---------------------------------------------------------------------------
// 2. COINFLIP — 50/50 Heads or Tails (1.9800x at 1.00% base edge)
// ---------------------------------------------------------------------------
export const COINFLIP_GAME = {
  id: 'coinflip',
  name: 'POA Coinflip',
  shortName: 'Coinflip',
  route: '/coinflip',
  icon: '🪙',
  tagline: 'Instant 50/50 Heads or Tails backed by the shared POA bankroll.',
  previewLabel: 'Heads / Tails · 50/50',
  previewMeta: '50.00% Win · 1.9800x',
  enabled: true,
  maxProfitBpsOfBank: null, // inherits vault kellyMaxProfitBps (default 1.00%) unless overridden by admin
  minWagerMicros: DEFAULT_MIN_WAGER_MICROS,
  maxMultiplierBps: 199,
  memoPrefix: 'DICE1:BET:coinflip',
  memoExample: 'DICE1:BET:coinflip:heads:agent-seed',
  paramSchema: {
    side: { type: 'string', enum: ['heads', 'tails'], default: 'heads' }
  },

  validateParams(params = {}) {
    const raw = String(params.side ?? params.pick ?? params.choice ?? '').trim().toLowerCase();
    const side = raw === 'h' ? 'heads' : raw === 't' ? 'tails' : raw;
    if (side !== 'heads' && side !== 'tails') {
      return { valid: false, error: 'side must be "heads" or "tails"' };
    }
    const label = side === 'heads' ? 'Heads' : 'Tails';
    return {
      valid: true,
      normalized: { side },
      side,
      direction: side,
      targetBps: 5000,
      targetDisplay: label,
      winChanceBps: 5000,
      winChancePercent: '50.00',
      summary: `flip ${label}`
    };
  },

  quote({ amountMicros, houseEdgeBps, availableBankrollMicros, vaultKellyBps, params }) {
    const v = this.validateParams(params);
    if (!v.valid) return { valid: false, error: v.error };
    const winChanceBps = 5000n;
    const multiplierMicros = ((10000n - houseEdgeBps) * MICROS_PER_POA) / winChanceBps;
    const multiplierDisplay = `${(Number(multiplierMicros) / 1_000_000).toFixed(4)}x`;
    const payoutMicros = (amountMicros * multiplierMicros) / MICROS_PER_POA;
    const profitMicros = payoutMicros > amountMicros ? payoutMicros - amountMicros : 0n;
    const { maxProfitMicros, maxWagerMicros, effKellyBps } = computeKellyCap({
      availMicros: availableBankrollMicros,
      vaultKellyBps,
      gameMaxProfitBps: this.maxProfitBpsOfBank,
      multiplierMicros
    });
    return {
      valid: true,
      gameId: this.id,
      params: v.normalized,
      side: v.side,
      direction: v.side,
      targetBps: 5000,
      targetDisplay: v.targetDisplay,
      winChanceBps: 5000,
      winChancePercent: '50.00',
      multiplierMicros,
      multiplierDisplay,
      payoutMicros,
      profitMicros,
      maxProfitMicros,
      maxWagerMicros,
      effKellyBps,
      summary: v.summary
    };
  },

  formatMemo({ params = {}, clientSeed = 'default', appId = null }) {
    const v = this.validateParams(params);
    if (!v.valid) throw new Error(v.error);
    const seed = cleanSeedForMemo(clientSeed);
    return suffixApp(`DICE1:BET:coinflip:${v.side}:${seed}`, appId);
  },

  resolve({ serverSeed, clientSeed = 'default', nonce = 1, betTxid = '0', params }) {
    const v = this.validateParams(params);
    if (!v.valid) throw new Error(v.error);
    const draw = computeUniformRange({
      serverSeed,
      gameId: this.id,
      clientSeed,
      nonce,
      betTxid,
      modulo: ROLL_MODULO
    });
    const rollBps = draw.valueNumber;
    const landed = rollBps < 5000 ? 'heads' : 'tails';
    const landedDisplay = landed === 'heads' ? 'HEADS' : 'TAILS';
    const won = landed === v.side;
    return {
      gameId: this.id,
      won,
      rollBps,
      rollDisplay: landedDisplay,
      memoRollDisplay: formatRollDisplay(rollBps),
      outcomeValue: landed,
      outcomeDisplay: landedDisplay,
      side: v.side,
      landed,
      direction: v.side,
      targetBps: 5000,
      targetDisplay: v.targetDisplay,
      winChanceBps: 5000,
      winChancePercent: '50.00',
      message: draw.message,
      hmacHex: draw.hmacHex,
      uint64Value: draw.uint64Value
    };
  },

  verify({ serverSeed, serverSeedHash, clientSeed = 'default', nonce = 1, betTxid = '0', params }) {
    const computedHash = hashServerSeed(serverSeed);
    const seedHashMatches = serverSeedHash ? computedHash === String(serverSeedHash).trim().toLowerCase() : true;
    const res = this.resolve({ serverSeed, clientSeed, nonce, betTxid, params });
    return {
      valid: seedHashMatches,
      seedHashMatches,
      serverSeedHash: computedHash,
      expectedServerSeedHash: serverSeedHash || computedHash,
      clientSeed,
      nonce: Number(nonce),
      betTxid,
      ...res
    };
  }
};

// ---------------------------------------------------------------------------
// 3. LIMBO — Target Multiplier 1.01x–100.00x (Exact Integer House-Edge Curve)
// ---------------------------------------------------------------------------
export const LIMBO_GAME = {
  id: 'limbo',
  name: 'POA Limbo',
  shortName: 'Limbo',
  route: '/limbo',
  icon: '🚀',
  tagline: 'Pick any target multiplier from 1.01x to 99.00x. Hit it or higher to win.',
  previewLabel: '1.01x – 99.00x Target',
  previewMeta: '1.00%–98% Win · Up to 99x',
  enabled: true,
  maxProfitBpsOfBank: 50n, // 0.50% conservative Kelly cap for high-multiplier swings
  minWagerMicros: DEFAULT_MIN_WAGER_MICROS,
  maxMultiplierBps: LIMBO_MAX_MULT_BPS,
  memoPrefix: 'DICE1:BET:limbo',
  memoExample: 'DICE1:BET:limbo:200:agent-seed',
  paramSchema: {
    targetMultiplierBps: { type: 'integer', minimum: LIMBO_MIN_MULT_BPS, maximum: LIMBO_MAX_MULT_BPS, default: 200 }
  },

  validateParams(params = {}) {
    const raw = params.targetMultiplierBps ?? params.target_multiplier_bps ?? params.multiplier ?? params.target;
    const parsed = parseLimboMultiplierBps(raw ?? 200);
    if (!Number.isInteger(parsed) || parsed < LIMBO_MIN_MULT_BPS || parsed > LIMBO_MAX_MULT_BPS) {
      return {
        valid: false,
        error: `targetMultiplierBps must be between ${LIMBO_MIN_MULT_BPS} (1.01x) and ${LIMBO_MAX_MULT_BPS} (100.00x)`
      };
    }
    const targetDisplay = formatMultiplierBps(parsed);
    return {
      valid: true,
      normalized: { targetMultiplierBps: parsed },
      targetMultiplierBps: parsed,
      direction: 'over',
      targetBps: parsed,
      targetDisplay,
      summary: `limbo target ${targetDisplay}`
    };
  },

  quote({ amountMicros, houseEdgeBps, availableBankrollMicros, vaultKellyBps, params }) {
    const v = this.validateParams(params);
    if (!v.valid) return { valid: false, error: v.error };
    const targetMultBps = BigInt(v.targetMultiplierBps);
    // Exact win probability for target M = targetMultBps / 100:
    // P(win) = floor(((10000 - edge) * 10000) / targetMultBps) / 1,000,000
    const winThresholdDenom = ((10000n - houseEdgeBps) * 10_000n) / targetMultBps;
    const winChanceBps = Number(winThresholdDenom / 100n);
    const winChancePercent = (Number(winThresholdDenom) / 10_000).toFixed(2);
    const multiplierMicros = targetMultBps * 10_000n; // 200 -> 2,000,000 (2.0000x)
    const multiplierDisplay = formatMultiplierBps(targetMultBps);
    const payoutMicros = (amountMicros * targetMultBps) / 100n;
    const profitMicros = payoutMicros > amountMicros ? payoutMicros - amountMicros : 0n;
    const { maxProfitMicros, maxWagerMicros, effKellyBps } = computeKellyCap({
      availMicros: availableBankrollMicros,
      vaultKellyBps,
      gameMaxProfitBps: this.maxProfitBpsOfBank,
      multiplierMicros
    });
    return {
      valid: true,
      gameId: this.id,
      params: v.normalized,
      targetMultiplierBps: v.targetMultiplierBps,
      direction: 'over',
      targetBps: v.targetMultiplierBps,
      targetDisplay: v.targetDisplay,
      winChanceBps,
      winChancePercent,
      multiplierMicros,
      multiplierDisplay,
      payoutMicros,
      profitMicros,
      maxProfitMicros,
      maxWagerMicros,
      effKellyBps,
      summary: v.summary
    };
  },

  formatMemo({ params = {}, clientSeed = 'default', appId = null }) {
    const v = this.validateParams(params);
    if (!v.valid) throw new Error(v.error);
    const seed = cleanSeedForMemo(clientSeed);
    return suffixApp(`DICE1:BET:limbo:${v.targetMultiplierBps}:${seed}`, appId);
  },

  resolve({ serverSeed, clientSeed = 'default', nonce = 1, betTxid = '0', houseEdgeBps = 100n, params }) {
    const v = this.validateParams(params);
    if (!v.valid) throw new Error(v.error);
    const edge = BigInt(houseEdgeBps ?? 100n);
    const draw = computeUniformRange({
      serverSeed,
      gameId: this.id,
      clientSeed,
      nonce,
      betTxid,
      modulo: LIMBO_SPACE
    });
    const denom = LIMBO_SPACE - draw.value; // uniform in [1, 1,000,000]
    const rawResultBps = ((10000n - edge) * 10_000n) / denom;
    const clampedBps = rawResultBps < 100n ? 100n : rawResultBps > LIMBO_DISPLAY_CAP_BPS ? LIMBO_DISPLAY_CAP_BPS : rawResultBps;
    const targetMultBps = BigInt(v.targetMultiplierBps);
    const won = rawResultBps >= targetMultBps;
    const resultDisplay = formatMultiplierBps(clampedBps);
    const memoRollNumeric = resultDisplay.replace(/x$/, '');
    const winThresholdDenom = ((10000n - edge) * 10_000n) / targetMultBps;
    return {
      gameId: this.id,
      won,
      rollBps: Number(clampedBps > 99999999n ? 99999999n : clampedBps),
      rollDisplay: resultDisplay,
      memoRollDisplay: memoRollNumeric.slice(0, 12),
      resultMultiplierBps: Number(clampedBps),
      outcomeValue: Number(clampedBps),
      outcomeDisplay: resultDisplay,
      targetMultiplierBps: v.targetMultiplierBps,
      direction: 'over',
      targetBps: v.targetMultiplierBps,
      targetDisplay: v.targetDisplay,
      winChanceBps: Number(winThresholdDenom / 100n),
      winChancePercent: (Number(winThresholdDenom) / 10_000).toFixed(2),
      houseEdgeBps: Number(edge),
      message: draw.message,
      hmacHex: draw.hmacHex,
      uint64Value: draw.uint64Value
    };
  },

  verify({ serverSeed, serverSeedHash, clientSeed = 'default', nonce = 1, betTxid = '0', houseEdgeBps = 100n, params }) {
    const computedHash = hashServerSeed(serverSeed);
    const seedHashMatches = serverSeedHash ? computedHash === String(serverSeedHash).trim().toLowerCase() : true;
    const res = this.resolve({ serverSeed, clientSeed, nonce, betTxid, houseEdgeBps, params });
    return {
      valid: seedHashMatches,
      seedHashMatches,
      serverSeedHash: computedHash,
      expectedServerSeedHash: serverSeedHash || computedHash,
      clientSeed,
      nonce: Number(nonce),
      betTxid,
      ...res
    };
  }
};

export const BUILT_IN_GAMES = Object.freeze([DICE_GAME, COINFLIP_GAME, LIMBO_GAME]);

export class GameRegistry {
  constructor(games = BUILT_IN_GAMES) {
    this._games = new Map();
    for (const g of games) {
      this.register(g);
    }
  }

  register(adapter) {
    if (!adapter || typeof adapter.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,31}$/.test(adapter.id)) {
      throw new Error('Game adapter requires a lowercase alphanumeric id (2-32 chars)');
    }
    for (const fn of ['validateParams', 'quote', 'resolve', 'verify', 'formatMemo']) {
      if (typeof adapter[fn] !== 'function') {
        throw new Error(`Game adapter "${adapter.id}" missing required method ${fn}()`);
      }
    }
    this._games.set(adapter.id, {
      ...adapter,
      enabled: adapter.enabled !== false,
      maxProfitBpsOfBank:
        adapter.maxProfitBpsOfBank === null || adapter.maxProfitBpsOfBank === undefined
          ? null
          : BigInt(adapter.maxProfitBpsOfBank),
      minWagerMicros: BigInt(adapter.minWagerMicros ?? DEFAULT_MIN_WAGER_MICROS)
    });
    return this._games.get(adapter.id);
  }

  get(gameId) {
    const id = String(gameId || 'dice').trim().toLowerCase();
    return this._games.get(id) || null;
  }

  has(gameId) {
    return Boolean(this.get(gameId));
  }

  list() {
    return [...this._games.values()];
  }

  setEnabled(gameId, enabled) {
    const g = this.get(gameId);
    if (!g) throw new Error(`Unknown game: ${gameId}`);
    g.enabled = Boolean(enabled);
    return g;
  }

  setMaxProfitBps(gameId, bps) {
    const g = this.get(gameId);
    if (!g) throw new Error(`Unknown game: ${gameId}`);
    const v = BigInt(bps);
    if (v < 1n || v > 500n) throw new Error('maxProfitBpsOfBank must be 1..500 bps');
    g.maxProfitBpsOfBank = v;
    return g;
  }

  describeAll({ availableBankrollMicros = 0n, vaultKellyBps = 100n, baseEdgeBps = 100n, statsByGame = {} } = {}) {
    return this.list().map((g) => {
      const effKellyBps =
        g.maxProfitBpsOfBank !== null && g.maxProfitBpsOfBank !== undefined && g.maxProfitBpsOfBank < vaultKellyBps
          ? g.maxProfitBpsOfBank
          : vaultKellyBps;
      const maxProfitMicros = (availableBankrollMicros * effKellyBps) / 10000n;
      const st = statsByGame[g.id] || {};
      const bets = Number(st.bets || 0);
      const wins = Number(st.wins || 0);
      const losses = st.losses !== undefined ? Number(st.losses) : Math.max(0, bets - wins);
      return {
        id: g.id,
        name: g.name,
        shortName: g.shortName || g.name,
        route: g.route || `/${g.id}`,
        icon: g.icon || '🎮',
        tagline: g.tagline || '',
        previewLabel: g.previewLabel || '',
        previewMeta: g.previewMeta || '',
        enabled: g.enabled,
        baseEdgePercent: `${(Number(baseEdgeBps) / 100).toFixed(2)}%`,
        kellyMaxProfitBps: Number(effKellyBps),
        maxProfitPoa: fromMicros(maxProfitMicros),
        minWagerPoa: fromMicros(g.minWagerMicros),
        memoPrefix: g.memoPrefix,
        memoExample: g.memoExample,
        paramSchema: g.paramSchema || {},
        stats: {
          bets,
          wins,
          losses,
          winRatePercent: bets > 0 ? ((wins / bets) * 100).toFixed(2) : '0.00',
          volumePoa: fromMicros(BigInt(st.volumeMicros || 0)),
          payoutsPoa: fromMicros(BigInt(st.payoutsMicros || 0)),
          netHouseProfitPoa: fromMicros(BigInt(st.netHouseProfitMicros || 0)),
          devFeesPoa: fromMicros(BigInt(st.devFeesMicros || 0)),
          incentiveFeesPoa: fromMicros(BigInt(st.incentiveFeesMicros || 0)),
          builderFeesPoa: fromMicros(BigInt(st.builderFeesMicros || 0)),
          uniquePlayersCount: Number(st.uniquePlayersCount || 0),
          lastPlayedAt: st.lastPlayedAt ?? null
        }
      };
    });
  }
}

export function createDefaultGameRegistry() {
  return new GameRegistry(BUILT_IN_GAMES);
}
