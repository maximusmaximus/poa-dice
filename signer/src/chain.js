/**
 * chain.js: read-only chain lookups the signer uses as an independent check.
 * Mirrors poa-engine/src/minepoa-client.mjs (PoA v0.160+ & POAScan fallback):
 *   GET /api/explorer/tx/<txid>                {id, from_addr, to_addr, amount, memo, final, atts, body, invalid?}
 *   GET <poascan>/api/v1/tx/<txid>             positive-hit fallback when minepoa explorer is 503 busy/timeout
 *   GET /chain/<cid>/api/receipt/<txid>        rich receipt (falls back to /api/receipt/<txid>)
 */
import { PolicyError } from './policy.js';
import { toMicros } from './poa.js';

const TIMEOUT_MS = 8000;
const FALLBACK_TIMEOUT_MS = 5000;
const REJECTED_RECEIPT_RE = /^(rejected|invalid|failed|expired|dropped|drained)$/i;
const LANDED_RECEIPT_RE = /^(included|final|confirmed)$/i;

async function getJson(url, timeoutMs = TIMEOUT_MS) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'poa-dice-signer/1.1' },
      signal: ctl.signal
    });
    if (r.status === 404) return { notFound: true };
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function fetchTxFromPoascan(txid, cfg) {
  if (!cfg?.poascanUrl) return null;
  let ps;
  try {
    ps = await getJson(`${cfg.poascanUrl}/api/v1/tx/${txid}`, FALLBACK_TIMEOUT_MS);
  } catch {
    return null;
  }
  if (!ps || ps.notFound || ps.found === false) return null;
  const id = String(ps.id || '').toLowerCase();
  if (id !== String(txid).toLowerCase()) return null;
  return {
    id,
    from_addr: ps.from_addr || ps.body?.from || null,
    to_addr: ps.to_addr || ps.body?.to || null,
    amount: ps.amount ?? ps.body?.amount ?? null,
    memo: ps.memo ?? ps.body?.memo ?? '',
    final: ps.final === true || ps.final === 1 || ps.final === '1',
    atts: Number(ps.atts || 0),
    checkpointed: ps.checkpointed ?? null,
    height: ps.height ?? ps.checkpointed?.height ?? null,
    invalid: ps.invalid === true || ps.status === 'invalid',
    body: ps.body || {},
    source: 'poascan'
  };
}

/**
 * Check the on-chain transaction a payout answers. Throws PolicyError on mismatch (403) or
 * when neither minepoa nor POAScan can confirm it (503 SOURCE_UNVERIFIED; the site retries with backoff).
 */
export async function verifySource(n, { cfg, bankAddress }) {
  if (n.kind === 'DEV_RESERVE_SWEEP' || (n.kind === 'BUILDER_FEE_PAYOUT' && String(n.sourceTxid || '').startsWith('app_claim_')) || cfg.sourceCheck === 'off') {
    return { checked: false };
  }
  const hasPoascan = Boolean(cfg.poascanUrl);
  let j = null;
  let mineErr = null;
  try {
    j = await getJson(`${cfg.minepoaUrl}/api/explorer/tx/${n.sourceTxid}`, hasPoascan ? FALLBACK_TIMEOUT_MS : TIMEOUT_MS);
  } catch (err) {
    mineErr = err;
  }
  const unusableMinepoa =
    Boolean(mineErr) ||
    !j ||
    j.notFound ||
    (!j.id && Boolean(j.error));
  if (unusableMinepoa && hasPoascan) {
    const ps = await fetchTxFromPoascan(n.sourceTxid, cfg);
    if (ps) {
      j = ps;
      mineErr = null;
    }
  }
  if (mineErr) {
    throw new PolicyError(503, 'SOURCE_UNVERIFIED', `minepoa could not answer for the source tx (${String(mineErr.message || mineErr).slice(0, 80)})`);
  }
  if (!j || j.notFound || !j.id) {
    const e = String(j?.error || '');
    throw new PolicyError(503, 'SOURCE_UNVERIFIED', e ? `source tx not readable: ${e.slice(0, 80)}` : 'source tx not found on minepoa yet');
  }
  const body = j.body || {};
  const from = body.from || j.from_addr || j.from;
  const to = body.to || j.to_addr || j.to;
  const memo = String(body.memo ?? j.memo ?? '');
  const invalid = j.invalid === true || j.status === 'invalid';
  const included = j.final === true || j.final === 1 || j.final === '1' || Number(j.atts || 0) > 0 || j.checkpointed != null || j.height != null;
  const fail = (reason) => {
    throw new PolicyError(403, 'SOURCE_MISMATCH', reason);
  };
  if (String(j.id).toLowerCase() !== n.sourceTxid) fail('minepoa returned a different txid');
  if (invalid) fail('source tx is invalid on chain');
  if (!included) throw new PolicyError(503, 'SOURCE_UNVERIFIED', 'source tx is not included yet');
  if (to !== bankAddress) fail('source tx was not sent to the bank');
  if (from !== n.to) fail('payout recipient is not the sender of the source tx');
  let srcMicros;
  try {
    srcMicros = toMicros(body.amount ?? j.amount);
  } catch {
    fail('source amount unreadable');
  }
  if (n.kind === 'SAFE_REFUND' && n.amountMicros > srcMicros) fail('refund exceeds the source amount');
  if (n.kind === 'BET_WIN_PAYOUT') {
    if (!/^(?:DICE1:BET:|GAME1:(?:dice|coinflip|limbo):)/i.test(memo.trim())) fail('source tx is not a DICE1:BET or GAME1 bet');
    if (n.amountMicros > srcMicros * cfg.maxWinMultiple) fail('win payout exceeds the wager times the max multiple');
  }
  if (n.kind === 'LP_WITHDRAW_PAYOUT' && !/^DICE1:/i.test(memo.trim())) fail('source tx is not a DICE1 request');
  if (n.kind === 'BUILDER_FEE_PAYOUT' && !/^GAME1:APP_CLAIM:[a-z0-9][a-z0-9_-]{1,31}$/i.test(memo.trim())) {
    fail('source tx is not a GAME1:APP_CLAIM request');
  }
  return { checked: true, sourceFinal: j.final === true || j.final === 1 || j.final === '1', source: j.source || 'minepoa' };
}

/** 'rejected' | 'landed' | 'pending' | 'unknown' for a txid the signer signed earlier. */
export async function receiptStatus(txid, { cfg }) {
  const chainPath = `${cfg.minepoaUrl}/chain/${encodeURIComponent(cfg.chainId || 'poa-mainnet-1')}/api/receipt/${txid}`;
  const rootPath = `${cfg.minepoaUrl}/api/receipt/${txid}`;
  let j = null;
  for (const url of [chainPath, rootPath]) {
    try {
      const r = await getJson(url, FALLBACK_TIMEOUT_MS);
      if (r && !r.notFound && (r.status || r.error)) {
        j = r;
        break;
      }
    } catch {
      // try next path
    }
  }
  if (j && !j.notFound) {
    const s = String(j.status || '').trim();
    if (REJECTED_RECEIPT_RE.test(s)) return 'rejected';
    if (LANDED_RECEIPT_RE.test(s)) return 'landed';
    if (s) return 'pending';
  }
  // Fail-closed positive-landed check via POAScan: only blocks double-signing ('landed'),
  // never turns a POAScan miss into 'rejected'.
  const ps = await fetchTxFromPoascan(txid, cfg);
  if (ps && !ps.invalid && (ps.final || ps.atts > 0 || ps.checkpointed != null)) {
    return 'landed';
  }
  return 'unknown';
}
