/**
 * chain.js: read-only minepoa lookups the signer uses as an independent check.
 * Same endpoints poa-dice uses (poa-engine/src/minepoa-client.mjs):
 *   GET /api/explorer/tx/<txid>  {id, from_addr, to_addr, amount, memo, final, atts, body, invalid?}
 *   GET /api/receipt/<txid>      {status, next_nonce}
 */
import { PolicyError } from './policy.js';
import { toMicros } from './poa.js';

const TIMEOUT_MS = 8000;

async function getJson(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { accept: 'application/json' }, signal: ctl.signal });
    if (r.status === 404) return { notFound: true };
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/**
 * Check the on-chain transaction a payout answers. Throws PolicyError on mismatch (403) or
 * when minepoa cannot answer (503 SOURCE_UNVERIFIED; the site retries with backoff).
 */
export async function verifySource(n, { cfg, bankAddress }) {
  if (n.kind === 'DEV_RESERVE_SWEEP' || cfg.sourceCheck === 'off') return { checked: false };
  let j;
  try {
    j = await getJson(`${cfg.minepoaUrl}/api/explorer/tx/${n.sourceTxid}`);
  } catch (err) {
    throw new PolicyError(503, 'SOURCE_UNVERIFIED', `minepoa could not answer for the source tx (${String(err.message || err).slice(0, 80)})`);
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
  if (j.id !== n.sourceTxid) fail('minepoa returned a different txid');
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
    if (!/^DICE1:BET:/i.test(memo.trim())) fail('source tx is not a DICE1:BET');
    if (n.amountMicros > srcMicros * cfg.maxWinMultiple) fail('win payout exceeds the wager times the max multiple');
  }
  if (n.kind === 'LP_WITHDRAW_PAYOUT' && !/^DICE1:/i.test(memo.trim())) fail('source tx is not a DICE1 request');
  return { checked: true, sourceFinal: j.final === true || j.final === 1 || j.final === '1' };
}

/** 'rejected' | 'landed' | 'pending' | 'unknown' for a txid the signer signed earlier. */
export async function receiptStatus(txid, { cfg }) {
  let j;
  try {
    j = await getJson(`${cfg.minepoaUrl}/api/receipt/${txid}`);
  } catch {
    return 'unknown';
  }
  if (!j || j.notFound) return 'unknown';
  const s = String(j.status || '');
  if (/^(rejected|invalid|failed)$/i.test(s)) return 'rejected';
  if (/^(included|final|confirmed)$/i.test(s)) return 'landed';
  return s ? 'pending' : 'unknown';
}
