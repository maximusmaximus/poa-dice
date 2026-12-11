// @ts-nocheck
/**
 * settlement/constants.mjs — Shared constants and pure helpers for ChainSettlement.
 */
import { LEDGER_HOLD } from '../ledger-probe.mjs';
import { toMicros } from '../crypto-poa.mjs';

export const TERMINAL_OUT = new Set(['CONFIRMED', 'FAILED', 'REFUSED_DUPLICATE', 'DISMISSED']);
export const OPEN_IN = new Set(['SUBMITTING', 'BROADCAST', 'SEEN']);
export const HOLD_ACTIONS = new Set(['BET', 'LP_WITHDRAW', 'WITHDRAW', 'CLAIM']);
const RESOLVED_REPAYMENT_STATUSES = new Set(['CONFIRMED', 'PAID', 'COMPLETED']);
const ACTIVE_REPLACEMENT_STATUSES = new Set(['SENT', 'SIGNED', 'QUEUED', 'WAITING_FUNDS']);

function samePayoutTarget(a, b) {
  if (!a || !b) return false;
  if (a.to && b.to && a.to !== b.to) return false;
  try {
    return toMicros(a.amountPoa || '0') === toMicros(b.amountPoa || '0');
  } catch {
    return false;
  }
}

/**
 * Identify REJECTED outbound records that are provably resolved or superseded by a replacement
 * payout (e.g. legacy batch-released repayments left with status REJECTED alongside confirmed/sent
 * replacement orders). Strictly fail-closed: unlinked REJECTED records remain counted.
 * Returns Map<orderId, { state: 'confirmed'|'in_flight'|'dismissed', via, replacementOrderId, replacementTxid }>.
 */
export function classifySupersededRejected(outbound = {}, ledgerOut = {}) {
  const out = new Map();
  const list = Object.values(outbound || {}).filter(Boolean);
  if (!list.length) return out;

  const byId = new Map();
  const byReplacedId = new Map();
  const bySourceKey = new Map();
  const rank = (st) => (st === 'CONFIRMED' ? 3 : st === 'SENT' || st === 'SIGNED' ? 2 : ACTIVE_REPLACEMENT_STATUSES.has(st) ? 1 : 0);

  for (const s of list) {
    if (s.orderId) byId.set(s.orderId, s);
    const r = rank(s.status);
    if (r === 0) continue;
    for (const ref of [s.repaymentOf, s.originalOrderId, s.replacesOrderId]) {
      if (!ref || ref === s.orderId) continue;
      const prev = byReplacedId.get(ref);
      if (!prev || r > rank(prev.status)) byReplacedId.set(ref, s);
    }
    if (s.sourceTxid && s.kind) {
      const k = `${s.kind}:${s.sourceTxid}`;
      const arr = bySourceKey.get(k);
      if (arr) arr.push(s);
      else bySourceKey.set(k, [s]);
    }
  }

  for (const o of list) {
    if (o.status !== 'REJECTED' || !o.orderId) continue;
    const rep = o.repayment || null;
    const repStatus = String(rep?.status || '').toUpperCase();
    if (RESOLVED_REPAYMENT_STATUSES.has(repStatus)) {
      out.set(o.orderId, {
        state: 'confirmed',
        via: 'repayment-status',
        replacementOrderId: rep?.replacementOrderId || rep?.newOrderId || null,
        replacementTxid: rep?.txid && rep.txid !== o.txid ? rep.txid : null
      });
      continue;
    }
    if (repStatus === 'DISMISSED') {
      out.set(o.orderId, {
        state: 'dismissed',
        via: 'repayment-dismissed',
        replacementOrderId: null,
        replacementTxid: null
      });
      continue;
    }

    let match = null;
    for (const ref of [rep?.replacementOrderId, rep?.newOrderId, rep?.orderId !== o.orderId ? rep?.orderId : null]) {
      if (!ref) continue;
      const cand = byId.get(ref);
      if (cand && cand.orderId !== o.orderId && rank(cand.status) > 0 && samePayoutTarget(o, cand)) {
        if (!match || rank(cand.status) > rank(match.status)) match = cand;
      }
    }
    if (!match) {
      const rev = byReplacedId.get(o.orderId);
      if (rev && rev.orderId !== o.orderId && samePayoutTarget(o, rev)) match = rev;
    }
    if (!match && o.sourceTxid && o.kind) {
      const sibs = bySourceKey.get(`${o.kind}:${o.sourceTxid}`) || [];
      for (const s of sibs) {
        if (s.orderId === o.orderId || !samePayoutTarget(o, s)) continue;
        if (!match || rank(s.status) > rank(match.status)) match = s;
      }
    }
    if (match) {
      out.set(o.orderId, {
        state: match.status === 'CONFIRMED' ? 'confirmed' : 'in_flight',
        via: 'replacement-order',
        replacementOrderId: match.orderId,
        replacementTxid: match.txid || null
      });
      continue;
    }

    if (repStatus === 'RELEASED') {
      if (rep?.confirmed === true || Number(rep?.confirmedAt) > 0) {
        out.set(o.orderId, {
          state: 'confirmed',
          via: 'repayment-confirmed',
          replacementOrderId: null,
          replacementTxid: rep?.txid && rep.txid !== o.txid ? rep.txid : null
        });
        continue;
      }
      if (rep?.txid && rep.txid !== o.txid && ledgerOut && ledgerOut[rep.txid] && samePayoutTarget(o, ledgerOut[rep.txid])) {
        out.set(o.orderId, {
          state: ledgerOut[rep.txid].final ? 'confirmed' : 'in_flight',
          via: 'ledger-out',
          replacementOrderId: null,
          replacementTxid: rep.txid
        });
      }
    }
  }
  return out;
}

/** Shared status row the bank writer publishes every tick (see _publishStatus). */
export const LEADER_STATUS_KEY = 'leader-status';
/** Trading hold when no bank writer has published a fresh status. */
export const NO_ACTIVE_LEADER = 'NO_ACTIVE_LEADER';
export const STANDBY_STATUS_REFRESH_MS = 2000;
export const REPLICA_RELOAD_MS = 30000;
/** Hold `writer` tag while the lease holder waits on minepoa to finish taking over (trading RECONCILING). */
export const LEADER_WAITING = 'LEADER_WAITING_ON_MINEPOA';
export const WRITER_LEASE_RENEWING_REASON =
  'The bank writer lease is being renewed or handed over between server instances. Try again in a few seconds.';

export function tradingLabel(hold) {
  if (!hold) return 'OPEN';
  if (hold.status === 'SIGNER_READ_ONLY') return 'READ_ONLY';
  if (hold.status === NO_ACTIVE_LEADER) return NO_ACTIVE_LEADER;
  return hold.status === LEDGER_HOLD ? 'PAUSED_LEDGER_UNAVAILABLE' : 'HOLD';
}

/** "bad nonce 5 (expected 6)" / "bad nonce: expected 6, got 5" -> 6; null when not a nonce error. */
export function parseExpectedNonce(error) {
  const m = /nonce[^0-9]*?(?:\d+\s*)?\(?\s*expected\s*:?\s*(\d+)/i.exec(String(error || ''));
  return m ? Number(m[1]) : null;
}

export function isRejectedReceipt(receipt) {
  return !!receipt && typeof receipt === 'object' && /^(rejected|invalid|failed|expired|dropped|drained)$/i.test(String(receipt.status || ''));
}

export function now() {
  return Date.now();
}

export function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/** Insert or refresh a Map entry in LRU order and evict the oldest entries above max. */
export function setBoundedMap(map, key, value, max = 2000) {
  const limit = Math.max(1, Number(max) || 2000);
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  return map;
}

/** Drop timestamped `{ at }` entries older than ttlMs from a Map. */
export function pruneExpiredMap(map, ttlMs, nowMs = now()) {
  for (const [k, v] of map) {
    if (!v || nowMs - Number(v.at || 0) >= ttlMs) map.delete(k);
  }
  return map;
}
