// @ts-nocheck
/**
 * Live minepoa.com balances. The dice vault never invents POA.
 * Player spendable = checkpoint balance + final incoming the checkpoint does not cover yet
 * - uncovered outgoing - local debits not listed yet - in-flight reservations (playerSpendableMicros).
 */
import fs from 'node:fs';
import path from 'node:path';
import { toMicros, fromMicros } from './crypto-poa.mjs';

const DEBITS = 'chain-debits.json';

export function loadDebits(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, DEBITS), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function saveDebits(dataDir, debits) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, DEBITS);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(debits, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    // Read-only hosts keep the debit list in memory only.
  }
}

let _edgeAccountPreferredUntil = 0;

export async function fetchLiveAccount(nodeUrl, address, fetchImpl = globalThis.fetch, { chainId = 'poa-mainnet-1', timeoutMs = 3000 } = {}) {
  const root = String(nodeUrl || 'https://minepoa.com').replace(/\/+$/, '');
  const enc = encodeURIComponent(address);
  const isMainnet = /^https:\/\/(www\.)?minepoa\.com\/?$/i.test(root);
  const preferEdge = isMainnet && Date.now() < _edgeAccountPreferredUntil;
  const paths = isMainnet
    ? preferEdge
      ? [`/api/account/${enc}`, `/chain/${encodeURIComponent(chainId)}/api/account/${enc}`]
      : [`/chain/${encodeURIComponent(chainId)}/api/account/${enc}`, `/api/account/${enc}`]
    : [`/api/account/${enc}`];
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i];
    let resp;
    try {
      resp = await fetchImpl(`${root}${p}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'poa-dice/1.0' },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      continue;
    }
    if (!resp.ok) continue;
    const data = await resp.json().catch(() => null);
    if (!data || typeof data !== 'object' || data.error || typeof data.balance !== 'string') continue;
    if (isMainnet && i > 0 && p.startsWith('/api/account/')) _edgeAccountPreferredUntil = Date.now() + 120_000;
    else if (isMainnet && i > 0 && p.startsWith('/chain/')) _edgeAccountPreferredUntil = 0;
    const spendable = typeof data.spendable === 'string' ? data.spendable : data.balance;
    const locked = typeof data.locked === 'string' ? data.locked : '0.000000';
    return {
      address,
      balance: spendable,
      totalBalance: data.balance,
      spendable,
      locked,
      balanceMicros: toMicros(spendable || '0').toString(),
      nextNonce: Number.isInteger(Number(data.next_nonce)) && Number(data.next_nonce) > 0 ? Number(data.next_nonce) : null,
      epoch: data.epoch == null ? null : Number(data.epoch),
      checkpoint: data.as_of && typeof data.as_of === 'object' && data.as_of.height != null ? Number(data.as_of.height) : null,
      asOf: data.as_of ?? null,
      liveAccount: true,
      source: data.source || (p.startsWith('/chain/') ? 'chain-live-account' : 'edge-account'),
      rawCount: 0,
      duplicatesDropped: 0,
      txs: []
    };
  }
  return null;
}

export async function fetchExplorerAddress(nodeUrl, address, fetchImpl = globalThis.fetch, { chainId = 'poa-mainnet-1', preferExplorer = false } = {}) {
  const root = String(nodeUrl || 'https://minepoa.com').replace(/\/+$/, '');
  const isMainnet = /^https:\/\/(www\.)?minepoa\.com\/?$/i.test(root);
  if (isMainnet && !preferExplorer) {
    const live = await fetchLiveAccount(root, address, fetchImpl, { chainId, timeoutMs: 4500 });
    if (live) return live;
  }
  const url = `${root}/api/explorer/address/${encodeURIComponent(address)}?sort=new`;
  const resp = await fetchImpl(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'poa-dice/1.0' },
    signal: AbortSignal.timeout(12000)
  });
  if (!resp.ok) {
    if (preferExplorer && isMainnet) {
      const live = await fetchLiveAccount(root, address, fetchImpl, { chainId, timeoutMs: 4500 });
      if (live) return live;
    }
    throw new Error(`Explorer ${resp.status} for ${address}`);
  }
  const data = await resp.json();
  // Fail closed: a 200 that carries an error ("not in segments", "origin busy") or no balance is not a balance.
  if (!data || typeof data !== 'object' || data.error || typeof data.balance !== 'string') {
    throw new Error(`Explorer has no balance for ${address}${data?.error ? `: ${String(data.error).slice(0, 120)}` : ''}`);
  }
  const balance = data.balance;
  const rawList = Array.isArray(data.txs) ? data.txs : [];
  const mapped = rawList.map((t) => ({
    ...normalizeExplorerTx(t),
    atts: Number(t?.atts || 0),
    final: t?.final === true || t?.final === 1 || t?.final === '1'
  }));
  const txs = dedupeExplorerTxs(mapped);
  return {
    address,
    balance,
    balanceMicros: toMicros(balance || '0').toString(),
    checkpoint: data.checkpoint_height ?? data.balance_as_of?.checkpoint_height ?? null,
    asOf: data.as_of || null,
    rawCount: rawList.length,
    duplicatesDropped: Math.max(0, rawList.length - txs.length),
    txs
  };
}

/** GET /api/explorer/tx/<id>. Never throws: an unreachable or erroring read node gives {error}. */
export async function fetchExplorerTx(nodeUrl, txid, fetchImpl = globalThis.fetch) {
  const root = String(nodeUrl || 'https://minepoa.com').replace(/\/+$/, '');
  try {
    const resp = await fetchImpl(`${root}/api/explorer/tx/${encodeURIComponent(txid)}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'poa-dice/1.0' },
      signal: AbortSignal.timeout(10000)
    });
    const body = await resp.json().catch(() => null);
    if (!resp.ok || !body || body.error) return { error: (body && body.error) || `HTTP ${resp.status}` };
    return body;
  } catch (err) {
    return { error: String(err?.message || err) };
  }
}

/** True when the explorer says a checkpoint covers this tx (it is already in the checkpoint balance). */
export function isCheckpointCovered(detail) {
  return Boolean(detail && !detail.error && (detail.checkpointed || detail.finality?.via === 'checkpoint'));
}

/**
 * Tx details for an address row, newest first, so we know which txs the checkpoint balance
 * does not cover yet. Coverage is permanent, so covered details are cached across calls.
 * Stops after `coveredStreak` covered txs in a row: everything older is covered too.
 * Rows it did not look at stay without a detail (treated conservatively by playerSpendableMicros).
 */
export async function loadTxDetails(row, fetchTx, { maxDetails = 40, coveredStreak = 3, cache = null } = {}) {
  const details = {};
  const rows = dedupeExplorerTxs((row?.txs || []).filter((t) => t && t.id)).sort((a, b) => (b.ts || 0) - (a.ts || 0));
  let streak = 0;
  let looked = 0;
  for (const t of rows) {
    if (streak >= coveredStreak) {
      details[t.id] = { assumedCovered: true };
      continue;
    }
    if (looked >= maxDetails) break;
    let d = cache?.get(t.id);
    if (!d) {
      looked += 1;
      d = await fetchTx(t.id);
      if (cache && isCheckpointCovered(d)) {
        if (cache.size >= 2000) cache.delete(cache.keys().next().value);
        cache.set(t.id, d);
      }
    }
    details[t.id] = d;
    streak = isCheckpointCovered(d) ? streak + 1 : 0;
  }
  return details;
}

/**
 * Player spendable balance, conservative (the bank's view in chain-settlement is similar):
 *   checkpoint balance
 *   + incoming transfers the checkpoint does not cover yet, only when the explorer says FINAL
 *   - every outgoing transfer the checkpoint does not cover (pending, final or unknown)
 *   - signed actions the server booked that the explorer does not list yet (debits)
 *   - in-flight reservations (pendingMicros)
 * Pending incoming, and incoming whose detail could not be read ("not in segments", busy), are
 * never counted. Outgoing is subtracted unless a checkpoint provably covers it.
 */
export function playerSpendableMicros({ address, row, details = {}, debits = [], pendingMicros = 0n }) {
  if (row?.liveAccount === true && typeof row.spendable === 'string') {
    const live = toMicros(row.spendable);
    const unlisted = (debits || [])
      .filter((x) => x && x.address === address)
      .reduce((sum, x) => sum + BigInt(x.amountMicros || '0'), 0n);
    const pending = BigInt(pendingMicros || 0n);
    const have = live - unlisted - pending;
    return {
      spendableMicros: have > 0n ? have : 0n,
      checkpointMicros: live,
      uncoveredFinalInMicros: 0n,
      uncoveredOutMicros: 0n,
      unlistedDebitMicros: unlisted,
      pendingMicros: pending
    };
  }
  let checkpointMicros;
  try {
    checkpointMicros = toMicros(row?.balance ?? '');
  } catch {
    throw new Error(`Explorer has no balance for ${address}`);
  }
  let finalIn = 0n;
  let out = 0n;
  const listed = new Set();
  for (const t of row?.txs || []) {
    if (!t || !t.id) continue;
    const key = String(t.id).toLowerCase();
    if (listed.has(key)) continue;
    listed.add(key);
    if (t.to === address && t.from === address) continue;
    let amt = 0n;
    try {
      amt = toMicros(t.amount || '0');
    } catch {
      amt = 0n;
    }
    if (amt <= 0n) continue;
    const d = details[t.id];
    if (isCheckpointCovered(d) || d?.assumedCovered) continue; // already in the checkpoint balance
    if (t.to === address) {
      const ok = d && !d.error && (d.final === true || Number(d.final) === 1);
      if (ok) finalIn += amt;
    } else if (t.from === address) {
      out += amt;
    }
  }
  const unlisted = (debits || [])
    .filter((x) => x && x.address === address && !listed.has(String(x.txid || '').toLowerCase()))
    .reduce((sum, x) => sum + BigInt(x.amountMicros || '0'), 0n);
  const pending = BigInt(pendingMicros || 0n);
  const have = checkpointMicros + finalIn - out - unlisted - pending;
  return {
    spendableMicros: have > 0n ? have : 0n,
    checkpointMicros,
    uncoveredFinalInMicros: finalIn,
    uncoveredOutMicros: out,
    unlistedDebitMicros: unlisted,
    pendingMicros: pending
  };
}

/**
 * Deduplicate explorer tx rows by case-insensitive txid while preserving first-seen order.
 * Merges finality/attestations/memo/height monotonically so duplicate rows from minepoa's
 * /api/explorer/address endpoint cannot drop finality or double-count amounts.
 */
export function dedupeExplorerTxs(txs) {
  if (!Array.isArray(txs) || txs.length <= 1) return Array.isArray(txs) ? txs.filter(Boolean).slice() : [];
  const out = [];
  const indexById = new Map();
  for (const t of txs) {
    if (!t || typeof t !== 'object') continue;
    const rawId = t.id || t.txid || null;
    if (!rawId) {
      out.push(t);
      continue;
    }
    const key = String(rawId).toLowerCase();
    const pos = indexById.get(key);
    if (pos === undefined) {
      indexById.set(key, out.length);
      out.push({ ...t });
      continue;
    }
    const prev = out[pos];
    const prevFinal = prev.final === true || prev.final === 1 || prev.final === '1';
    const nextFinal = t.final === true || t.final === 1 || t.final === '1';
    prev.final = prevFinal || nextFinal;
    prev.atts = Math.max(Number(prev.atts || 0), Number(t.atts || 0));
    if (prev.ts == null && t.ts != null) prev.ts = t.ts;
    if (prev.height == null && t.height != null) prev.height = t.height;
    if (!prev.memoKnown && t.memoKnown) {
      prev.memo = t.memo;
      prev.memoKnown = true;
    } else if (!prev.memo && t.memo) {
      prev.memo = t.memo;
    }
  }
  return out;
}

export function normalizeExplorerTx(tx) {
  if (!tx || typeof tx !== 'object') return null;
  return {
    id: tx.id || tx.txid || null,
    type: tx.type || '',
    from: tx.from || tx.from_addr || '',
    to: tx.to || tx.to_addr || '',
    amount: tx.amount || '0',
    memo: tx.memo || '',
    ts: tx.ts || null
  };
}

export function rememberDebit(debits, entry, maxEntries = 1000) {
  const next = Array.isArray(debits) ? debits.slice() : [];
  if (!next.some((d) => d.txid === entry.txid)) next.push(entry);
  if (next.length > maxEntries) next.splice(0, next.length - maxEntries);
  return next;
}

export function formatMicros(micros) {
  return fromMicros(typeof micros === 'bigint' ? micros : BigInt(micros || '0'));
}
