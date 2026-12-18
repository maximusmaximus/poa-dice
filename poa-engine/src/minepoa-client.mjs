// @ts-nocheck
/**
 * minepoa-client.mjs: the small slice of the public minepoa.com node API the vault needs.
 *
 *   POST /api/submit                 {kind:"tx", body}   broadcast a signed tx (same as poa.mjs submitToNode)
 *   GET  /api/explorer/tx/<txid>     {id, atts, final, body, ...}   inclusion + finality (K=5 attestations
 *                                    or checkpoint coverage)
 *   GET  /api/receipt/<txid>         {status, next_nonce, checkpoint_covered}
 *   GET  /api/explorer/address/<a>   {balance, txs[]}
 *   GET  /api/txs                    {valid: [...]}    recent valid txs (parents for new txs)
 *   GET  /api/explorer/txs?type=transfer&limit=200   recent transfers WITH memo + height
 *
 * Real-node quirks this client handles (seen on minepoa.com read-node v0.2, 2026-10-25):
 *   - /api/explorer/address/<a> lists txs WITHOUT the memo field, so a memo filter on that list
 *     silently drops every DICE1 transfer. Memos come from /api/explorer/tx/<id> (cached here).
 *   - The address `balance` is the balance as of the last signed checkpoint
 *     (`balance_as_of.checkpoint_height`). Final txs above that height are NOT in it yet.
 *   - The read node sometimes answers 503 "origin busy" with retry_after_seconds. A short retry_after
 *     (up to 5 s) is retried inside the call; a longer one opens a busy window (reads and submits are
 *     tracked separately): calls in that window fail fast with BusyError instead of waiting, so a
 *     bounded settlement pass is not spent sleeping. Callers treat it as "unknown", never as a verdict.
 *
 * Tx bodies follow poa.mjs buildTx: {type, from, to, amount, memo, nonce, parents[2], ts, cid, sig},
 * txid = sha256(canonical(body without sig)).
 */
import { dedupeExplorerTxs, normalizeExplorerTx } from './chain-feed.mjs';
import { toMicros } from './crypto-poa.mjs';
import { PoaScanClient } from './poascan-client.mjs';

export const DEFAULT_CHAIN_ID = 'poa-mainnet-1';
const CHAIN_ROUTE_COOLDOWN_MS = 5 * 60 * 1000;
const EXPLORER_ADDRESS_COOLDOWN_MS = 2 * 60 * 1000;

export function isMainnetMinepoa(url) {
  return /^https:\/\/(www\.)?minepoa\.com\/?$/i.test(String(url || '').trim());
}

/**
 * Parse and validate optional fallback node URLs (array or comma/whitespace-separated env string).
 * Allows only http/https origins, strips trailing slashes, deduplicates, and omits primaryUrl.
 */
export function parseFallbackUrls(raw, primaryUrl = '') {
  const primary = String(primaryUrl || '').trim().replace(/\/+$/, '');
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,]+/)
      : [];
  const out = [];
  const seen = new Set(primary ? [primary] : []);
  for (const item of parts) {
    const s = String(item || '').trim().replace(/\/+$/, '');
    if (!s) continue;
    try {
      const u = new URL(s);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      const clean = u.toString().replace(/\/+$/, '');
      if (seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    } catch {
      // ignore malformed fallback entry
    }
  }
  return out;
}

export class SubmitError extends Error {
  constructor(message, { status = 0, definitive = false, body = null } = {}) {
    super(message);
    this.name = 'SubmitError';
    this.status = status;
    // definitive: the node looked at the tx and refused it, so it can never land as submitted.
    this.definitive = definitive;
    this.body = body;
  }
}

/** minepoa asked us to come back later (retry_after) or is inside such a window. Never a verdict on a tx. */
export class BusyError extends Error {
  constructor(message, { retryAfterMs = 0, scope = 'read' } = {}) {
    super(message);
    this.name = 'BusyError';
    this.busy = true;
    this.status = 503;
    this.definitive = false;
    this.retryAfterMs = retryAfterMs;
    this.scope = scope;
  }
}

const IN_CALL_RETRY_AFTER_MS = 5000;

export class MinepoaClient {
  constructor({
    nodeUrl = 'https://minepoa.com',
    fallbackUrls = [],
    fetchImpl = globalThis.fetch,
    chainId = DEFAULT_CHAIN_ID,
    timeoutMs = Number(process.env.POA_MINEPOA_TIMEOUT_MS || 25000),
    txsTimeoutMs = Number(process.env.POA_MINEPOA_TXS_TIMEOUT_MS || 3500),
    txsTimeoutBusyMs = 30000,
    txsPausedBusyMs = Number(process.env.POA_MINEPOA_TXS_PAUSED_BUSY_MS || 10 * 60 * 1000),
    retries = Number(process.env.POA_MINEPOA_RETRIES || 3),
    retryBaseMs = 400,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    busyMaxMs = 60000,
    poascanClient = undefined,
    poascanUrl = undefined,
    enableChainRoutes = undefined,
    useAccountApi = undefined
  } = {}) {
    this.nodeUrl = String(nodeUrl).replace(/\/+$/, '');
    this.fallbackUrls = parseFallbackUrls(fallbackUrls, this.nodeUrl);
    this.nodeUrls = [this.nodeUrl, ...this.fallbackUrls];
    this.activeNodeUrl = this.nodeUrl;
    this.fetch = fetchImpl;
    this.chainId = chainId;
    const isMainnet = isMainnetMinepoa(this.nodeUrl);
    this.enableChainRoutes = enableChainRoutes !== undefined ? Boolean(enableChainRoutes) : isMainnet;
    this.useAccountApi = useAccountApi !== undefined ? Boolean(useAccountApi) : isMainnet;
    if (poascanClient !== undefined) {
      this.poascanClient = poascanClient || null;
    } else if (typeof poascanUrl === 'string' && poascanUrl && poascanUrl !== 'off') {
      this.poascanClient = new PoaScanClient({ baseUrl: poascanUrl, fetchImpl });
    } else if (isMainnet && fetchImpl === globalThis.fetch) {
      this.poascanClient = new PoaScanClient({ baseUrl: 'https://poascan.io', fetchImpl });
    } else {
      this.poascanClient = null;
    }
    this.timeoutMs = timeoutMs;
    this.txsTimeoutMs = Math.max(50, Number(txsTimeoutMs) || 3500);
    this.txsTimeoutBusyMs = Math.max(0, Number.isFinite(Number(txsTimeoutBusyMs)) ? Number(txsTimeoutBusyMs) : 30000);
    this.txsPausedBusyMs = Math.max(this.txsTimeoutBusyMs, Number.isFinite(Number(txsPausedBusyMs)) ? Number(txsPausedBusyMs) : 10 * 60 * 1000);
    this.retries = Math.max(1, retries);
    this.retryBaseMs = retryBaseMs;
    this.sleep = sleep;
    this._memoCache = new Map(); // txid -> memo (memos are immutable once on the ledger)
    this.stats = {
      calls: 0,
      retries: 0,
      timeouts: 0,
      failovers: 0,
      lastLatencyMs: null,
      busy: 0,
      busyFastFails: 0,
      poascanFallbacks: 0,
      accountReads: 0,
      chainRouteFallbacks: 0
    };
    this.busyMaxMs = busyMaxMs;
    this._preferChainSubmitUntil = 0;
    this._preferRootReceiptUntil = 0;
    this._preferEdgeAccountUntil = 0;
    this._explorerAddressBusyUntil = 0;
    this._poascanAddressBusyUntil = 0;
    this._poascanTxBusyUntil = 0;
    // Busy windows per minepoa surface: the explorer ('read'), receipts, /api/txs, and submits. The
    // explorer can be "origin busy" while receipts still answer (seen live 2026-10-26).
    this._busyUntil = { read: 0, 'explorer-txs': 0, receipt: 0, txs: 0, submit: 0 };
  }

  /** {until, scope} while minepoa's retry_after window for this scope is open; else null. */
  busy(scope = 'read') {
    const until = this._busyUntil[scope] || 0;
    return until > Date.now() ? { scope, until, retryAfterMs: until - Date.now() } : null;
  }

  busyView() {
    const iso = (t) => (t > Date.now() ? new Date(t).toISOString() : null);
    return { readBusyUntil: iso(this._busyUntil.read), receiptBusyUntil: iso(this._busyUntil.receipt), txsBusyUntil: iso(this._busyUntil.txs), submitBusyUntil: iso(this._busyUntil.submit) };
  }

  _noteBusy(scope, retryAfterMs, { maxMs = this.busyMaxMs } = {}) {
    const cap = Math.max(1000, Number(maxMs) || this.busyMaxMs);
    const ms = Math.min(cap, Math.max(1000, retryAfterMs));
    for (const k of Object.keys(this._busyUntil)) if (k.startsWith('tx:') && this._busyUntil[k] <= Date.now()) delete this._busyUntil[k];
    this._busyUntil[scope] = Math.max(this._busyUntil[scope] || 0, Date.now() + ms);
    this.stats.busy += 1;
    return ms;
  }

  _failFast(scope, what) {
    const b = this.busy(scope);
    if (!b) return;
    this.stats.busyFastFails += 1;
    throw new BusyError(`minepoa ${what} -> busy (retry after ${Math.ceil(b.retryAfterMs / 1000)} s)`, { retryAfterMs: b.retryAfterMs, scope });
  }

  explorerTxUrl(txid) {
    return `${this.nodeUrl}/api/explorer/tx/${txid}`;
  }

  /**
   * GET with a per-attempt timeout and retries (network error, timeout, 429, 5xx).
   * Each attempt gets a FRESH timeout signal, so a process that was frozen between requests
   * (serverless) does not fail on a signal whose clock ran while it was asleep.
   */
  static busyScope(path) {
    if (path.startsWith('/api/receipt/')) return 'receipt';
    if (path.startsWith('/api/txs')) return 'txs';
    if (path.startsWith('/api/explorer/txs')) return 'explorer-txs';
    return 'read';
  }

  async _getFromBase(baseUrl, path, { scope, maxRetries, effectiveTimeout, deferBusy = false }) {
    let lastErr = null;
    let timedOut = false;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const t0 = Date.now();
      this.stats.calls += 1;
      let resp;
      try {
        resp = await this.fetch(`${baseUrl}${path}`, {
          headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-settlement/1.1' },
          signal: AbortSignal.timeout(effectiveTimeout)
        });
      } catch (err) {
        const isTo = Boolean(err && (err.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(String(err.message))));
        if (isTo) {
          this.stats.timeouts += 1;
          timedOut = true;
        }
        lastErr = Object.assign(new Error(`minepoa ${path.split('?')[0]} -> ${err?.message || err}`), { timeout: isTo, availability: true });
        if (attempt < maxRetries) {
          this.stats.retries += 1;
          await this.sleep(this._retryDelay(attempt));
        }
        continue;
      }
      this.stats.lastLatencyMs = Date.now() - t0;
      if (resp.status === 404) return null;
      if (resp.ok) {
        const body = await resp.json();
        const ra = Number(body?.retry_after_seconds || 0) * 1000;
        if (body && !body.id && body.error && ra > IN_CALL_RETRY_AFTER_MS) {
          const ms = deferBusy ? Math.min(this.busyMaxMs, Math.max(1000, ra)) : this._noteBusy(scope, ra);
          throw Object.assign(new BusyError(`minepoa ${path.split('?')[0]} -> busy: ${String(body.error).slice(0, 80)}`, { retryAfterMs: ms, scope }), { availability: true });
        }
        return body;
      }
      let retryAfterMs = 0;
      if (resp.status === 429 || resp.status >= 500) {
        const j = await resp.json().catch(() => null);
        const ra = Number(j?.retry_after_seconds || resp.headers?.get?.('retry-after') || 0) * 1000 || 0;
        if (ra > IN_CALL_RETRY_AFTER_MS) {
          const ms = deferBusy ? Math.min(this.busyMaxMs, Math.max(1000, ra)) : this._noteBusy(scope, ra);
          throw Object.assign(new BusyError(`minepoa ${path.split('?')[0]} -> HTTP ${resp.status} busy${j?.error ? `: ${String(j.error).slice(0, 80)}` : ''}`, { retryAfterMs: ms, scope }), { availability: true });
        }
        if (resp.status === 503 && scope === 'txs' && /temporarily paused/i.test(String(j?.error || ''))) {
          const pauseMs = Math.max(this.txsPausedBusyMs, this.txsTimeoutBusyMs, 60_000);
          const cap = Math.max(this.busyMaxMs, pauseMs);
          const ms = deferBusy ? Math.min(cap, pauseMs) : this._noteBusy(scope, pauseMs, { maxMs: cap });
          throw Object.assign(new BusyError(`minepoa ${path.split('?')[0]} -> HTTP 503 busy: ${String(j.error).slice(0, 80)}`, { retryAfterMs: ms, scope }), { availability: true, pausedEndpoint: true });
        }
        retryAfterMs = Math.min(IN_CALL_RETRY_AFTER_MS, ra);
        lastErr = Object.assign(new Error(`minepoa ${path.split('?')[0]} -> HTTP ${resp.status}`), { status: resp.status, availability: true });
        if (attempt < maxRetries) {
          this.stats.retries += 1;
          await this.sleep(Math.max(retryAfterMs, this._retryDelay(attempt)));
        }
        continue;
      }
      const isAvail = resp.status === 401 || resp.status === 403 || resp.status === 405 || resp.status === 408;
      throw Object.assign(new Error(`minepoa ${path.split('?')[0]} -> HTTP ${resp.status}`), { status: resp.status, availability: isAvail });
    }
    if (lastErr) lastErr.timeout = timedOut;
    throw lastErr || Object.assign(new Error(`minepoa ${path} failed`), { availability: true });
  }

  async _get(path, { scope: scopeOverride = null, timeoutMs = null, retries = null } = {}) {
    const scope = scopeOverride || MinepoaClient.busyScope(path);
    this._failFast(scope, path.split('?')[0]);
    const maxRetries = Math.max(1, Number.isFinite(Number(retries)) && Number(retries) > 0 ? Number(retries) : this.retries);
    const effectiveTimeout = Math.max(1, Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : this.timeoutMs);
    const bases = this.nodeUrls || [this.nodeUrl];
    let lastErr = null;
    for (let i = 0; i < bases.length; i++) {
      const hasMore = i < bases.length - 1;
      try {
        const res = await this._getFromBase(bases[i], path, { scope, maxRetries: i === 0 ? maxRetries : 1, effectiveTimeout, deferBusy: hasMore });
        if (i > 0) this.stats.failovers += 1;
        this.activeNodeUrl = bases[i];
        return res;
      } catch (err) {
        lastErr = err;
        if (hasMore && err?.availability) continue;
        if (err instanceof BusyError && hasMore) continue;
        break;
      }
    }
    if (bases.length > 1 && lastErr instanceof BusyError) {
      const cap = lastErr.pausedEndpoint ? Math.max(this.busyMaxMs, this.txsPausedBusyMs) : this.busyMaxMs;
      this._noteBusy(scope, lastErr.retryAfterMs || this.busyMaxMs, { maxMs: cap });
    } else if (scope === 'txs' && lastErr?.timeout && this.txsTimeoutBusyMs > 0) {
      this._noteBusy('txs', this.txsTimeoutBusyMs);
    }
    throw lastErr || new Error(`minepoa ${path} failed`);
  }

  _retryDelay(attempt) {
    return Math.round(this.retryBaseMs * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4));
  }

  /**
   * Canonical live account view (GET /chain/<cid>/api/account/<a> -> GET /api/account/<a>).
   * Returns { address, balance, spendable, locked, nextNonce, epoch, asOf, source } or null when unsupported.
   */
  async getAccount(address, { timeoutMs = 4000 } = {}) {
    const enc = encodeURIComponent(address);
    const chainPath = `/chain/${encodeURIComponent(this.chainId)}/api/account/${enc}`;
    const edgePath = `/api/account/${enc}`;
    const paths = this.enableChainRoutes
      ? Date.now() < this._preferEdgeAccountUntil
        ? [edgePath, chainPath]
        : [chainPath, edgePath]
      : [edgePath];
    const bases = this.nodeUrls || [this.nodeUrl];
    const cap = Math.max(100, Math.min(this.timeoutMs, Number(timeoutMs) || 4000));
    for (let bi = 0; bi < bases.length; bi++) {
      const base = bases[bi];
      const basePaths = this.enableChainRoutes && (bi === 0 || isMainnetMinepoa(base)) ? paths : [edgePath];
      for (let pi = 0; pi < basePaths.length; pi++) {
        const p = basePaths[pi];
        this.stats.calls += 1;
        let resp;
        try {
          const perCap = pi === 0 && basePaths.length > 1 ? Math.min(cap, 2500) : cap;
          resp = await this.fetch(`${base}${p}`, {
            headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-settlement/1.1' },
            signal: AbortSignal.timeout(perCap)
          });
        } catch (err) {
          if (err?.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(String(err?.message))) this.stats.timeouts += 1;
          continue;
        }
        if (!resp.ok) continue;
        const j = await resp.json().catch(() => null);
        if (!j || typeof j !== 'object' || j.error || typeof j.balance !== 'string') continue;
        this.stats.accountReads += 1;
        if (bi > 0) this.stats.failovers += 1;
        if (pi > 0 && basePaths[0] === chainPath && p === edgePath) {
          this._preferEdgeAccountUntil = Date.now() + EXPLORER_ADDRESS_COOLDOWN_MS;
        }
        const nextNonce = Number.isInteger(Number(j.next_nonce)) && Number(j.next_nonce) > 0 ? Number(j.next_nonce) : null;
        return {
          address,
          balance: j.balance,
          spendable: typeof j.spendable === 'string' ? j.spendable : j.balance,
          locked: typeof j.locked === 'string' ? j.locked : '0.000000',
          nextNonce,
          epoch: j.epoch == null ? null : Number(j.epoch),
          asOf: j.as_of ?? null,
          source: j.source || (p.startsWith('/chain/') ? 'chain-live-account' : 'edge-account')
        };
      }
    }
    return null;
  }

  _notePoascanBusy(kind, err) {
    if (!err) return;
    const isBusy = Boolean(
      err.busy ||
        err.status === 429 ||
        err.status === 503 ||
        /timeout|timed out|aborted|busy/i.test(String(err.message || ''))
    );
    if (!isBusy) return;
    const ra = Math.min(this.busyMaxMs, Math.max(10_000, Number(err.retryAfterMs) || 20_000));
    const until = Date.now() + ra;
    if (kind === 'address') this._poascanAddressBusyUntil = Math.max(this._poascanAddressBusyUntil, until);
    else this._poascanTxBusyUntil = Math.max(this._poascanTxBusyUntil, until);
  }

  async _getAddressViaAccountAndPoascan(address) {
    if (!this.poascanClient || typeof this.poascanClient.addressTxs !== 'function') return null;
    if (Date.now() < this._poascanAddressBusyUntil) return null;
    const poascanCap = Math.min(this.timeoutMs, 4500);
    const [acct, rows] = await Promise.all([
      this.getAccount(address, { timeoutMs: Math.min(this.timeoutMs, 4000) }),
      this.poascanClient
        .addressTxs(address, { maxPages: 1, retries: 1, timeoutMs: poascanCap })
        .catch((err) => {
          this._notePoascanBusy('address', err);
          return null;
        })
    ]);
    if (!acct || !Array.isArray(rows)) return null;
    this._poascanAddressBusyUntil = 0;
    const mapped = rows.map((t) => ({
      ...normalizeExplorerTx(t),
      memoKnown: t.memoKnown !== undefined ? Boolean(t.memoKnown) : t.memo !== undefined,
      atts: Number(t?.atts || 0),
      final: t?.final === true || t?.final === 1 || t?.final === '1'
    }));
    const txs = dedupeExplorerTxs(mapped);
    for (const t of txs) {
      if (t.id && t.memoKnown && typeof t.memo === 'string') this._cacheMemo(t.id, t.memo);
    }
    const effectiveBalance = acct.spendable || acct.balance || '0.000000';
    this.stats.poascanFallbacks += 1;
    return {
      address,
      balance: effectiveBalance,
      liveBalance: acct.balance,
      liveSpendable: acct.spendable,
      nextNonce: acct.nextNonce,
      balanceMicros: toMicros(effectiveBalance).toString(),
      checkpoint: acct.asOf && typeof acct.asOf === 'object' && acct.asOf.height != null ? Number(acct.asOf.height) : null,
      asOf: acct.asOf ?? null,
      rawCount: rows.length,
      duplicatesDropped: Math.max(0, rows.length - txs.length),
      txs,
      source: 'account+poascan'
    };
  }

  /**
   * Address page. `balance` is the CHECKPOINT balance (see header); `checkpoint` is its height.
   * When minepoa's legacy /api/explorer/address route is busy/timed out and POAScan is configured,
   * falls back cleanly to minepoa's live /api/account + POAScan's fast index (/api/v1/address/<a>/txs).
   */
  async getAddress(address) {
    const canFallback = Boolean(this.poascanClient);
    const t = Date.now();
    let triedPoascan = false;
    if (canFallback && t < this._explorerAddressBusyUntil) {
      if (t < this._poascanAddressBusyUntil) {
        const retryAfterMs = Math.max(1000, Math.min(this._explorerAddressBusyUntil - t, this._poascanAddressBusyUntil - t));
        this.stats.busyFastFails += 1;
        throw Object.assign(
          new BusyError(`minepoa /api/explorer/address and POAScan busy (retry in ${Math.ceil(retryAfterMs / 1000)} s)`, {
            retryAfterMs,
            scope: 'read'
          }),
          { availability: true }
        );
      }
      triedPoascan = true;
      const fb = await this._getAddressViaAccountAndPoascan(address);
      if (fb) return fb;
    }
    let data;
    try {
      data = await this._get(
        `/api/explorer/address/${encodeURIComponent(address)}?sort=new`,
        canFallback ? { timeoutMs: Math.min(this.timeoutMs, 4500), retries: 1 } : {}
      );
    } catch (err) {
      if (canFallback && (err instanceof BusyError || err?.availability || err?.timeout || Number(err?.status || 0) >= 500 || Number(err?.status || 0) === 429)) {
        this._explorerAddressBusyUntil = Date.now() + EXPLORER_ADDRESS_COOLDOWN_MS;
        if (!triedPoascan) {
          const fb = await this._getAddressViaAccountAndPoascan(address);
          if (fb) return fb;
        }
      }
      throw err;
    }
    if (!data) {
      if (canFallback && !triedPoascan) {
        const fb = await this._getAddressViaAccountAndPoascan(address);
        if (fb) return fb;
      }
      throw new Error(`Explorer has no page for ${address}`);
    }
    const balance = typeof data.balance === 'string' ? data.balance : '0.000000';
    const rawList = Array.isArray(data.txs) ? data.txs : [];
    const mapped = rawList.map((t) => ({
      ...normalizeExplorerTx(t),
      memoKnown: t && t.memo !== undefined,
      atts: Number(t?.atts || 0),
      final: t?.final === true || t?.final === 1 || t?.final === '1'
    }));
    const txs = dedupeExplorerTxs(mapped);
    return {
      address,
      balance,
      balanceMicros: toMicros(balance || '0').toString(),
      checkpoint: data.balance_as_of?.checkpoint_height ?? data.checkpoint_height ?? null,
      asOf: data.as_of || null,
      rawCount: rawList.length,
      duplicatesDropped: Math.max(0, rawList.length - txs.length),
      txs
    };
  }

  _cacheMemo(txid, memo) {
    if (!txid || typeof memo !== 'string') return;
    if (this._memoCache.has(txid)) this._memoCache.delete(txid);
    this._memoCache.set(txid, memo);
    while (this._memoCache.size > 2000) {
      const oldest = this._memoCache.keys().next().value;
      if (oldest === undefined) break;
      this._memoCache.delete(oldest);
    }
  }

  /** Recent transfers with memo and height ({id -> row}); falls back to POAScan when explorer is busy/paused. */
  async getRecentTransfers(limit = 200) {
    const canFallback = Boolean(this.poascanClient && typeof this.poascanClient.recentTxs === 'function');
    let j = null;
    let firstErr = null;
    try {
      j = await this._get(
        `/api/explorer/txs?type=transfer&limit=${limit}`,
        canFallback ? { timeoutMs: Math.min(this.timeoutMs, 4500), retries: 1 } : {}
      );
    } catch (err) {
      firstErr = err;
    }
    if (j) {
      const list = Array.isArray(j) ? j : Array.isArray(j?.txs) ? j.txs : [];
      const out = new Map();
      for (const t of list) {
        if (!t || !t.id || (t.type && t.type !== 'transfer')) continue;
        const row = { ...normalizeExplorerTx(t), height: t.height == null ? null : Number(t.height), atts: Number(t.atts || 0), final: t.final === true || t.final === 1 || t.final === '1' };
        if (typeof t.memo === 'string') this._cacheMemo(t.id, t.memo);
        out.set(t.id, row);
      }
      return out;
    }
    if (canFallback) {
      try {
        const rows = await this.poascanClient.recentTxs(limit, { type: 'transfer', timeoutMs: 6000, retries: 1 });
        this.stats.poascanFallbacks += 1;
        const out = new Map();
        for (const r of rows) {
          if (typeof r.memo === 'string') this._cacheMemo(r.id, r.memo);
          out.set(r.id, r);
        }
        return out;
      } catch {
        // fall through to original error
      }
    }
    if (firstErr) throw firstErr;
    return new Map();
  }

  /** Memo of a ledger tx (cached). undefined when the node could not be asked. */
  async getMemo(txid) {
    if (this._memoCache.has(txid)) {
      const hit = this._memoCache.get(txid);
      this._memoCache.delete(txid);
      this._memoCache.set(txid, hit);
      return hit;
    }
    const tx = await this.getTx(txid, { isolateBusy: true });
    if (!tx) return null;
    return String(tx.memo || '');
  }

  async _getTxViaPoascan(txid) {
    if (!this.poascanClient || typeof this.poascanClient.lookupTx !== 'function') return null;
    if (Date.now() < this._poascanTxBusyUntil) return null;
    const res = await this.poascanClient
      .lookupTx(txid, { retries: 1, timeoutMs: Math.min(this.timeoutMs, 4000) })
      .catch((err) => {
        this._notePoascanBusy('tx', err);
        return null;
      });
    if (!res || !res.found || !res.tx) return null;
    this._poascanTxBusyUntil = 0;
    const t = res.tx;
    const out = {
      id: t.id,
      atts: Number(t.atts || 0),
      final: Boolean(t.final),
      invalid: false,
      body: {
        from: t.from,
        to: t.to,
        amount: t.amount,
        memo: t.memo ?? '',
        ...(t.nonce != null ? { nonce: t.nonce } : {})
      },
      from: t.from,
      to: t.to,
      amount: t.amount,
      memo: t.memo ?? '',
      ts: t.ts ?? null,
      height: t.checkpointHeight ?? null,
      ...(t.checkpointHeight != null ? { checkpointed: { height: t.checkpointHeight } } : {}),
      source: 'poascan'
    };
    if (typeof out.memo === 'string') this._cacheMemo(out.id, out.memo);
    this.stats.poascanFallbacks += 1;
    return out;
  }

  /**
   * null when the node has never seen the tx.
   * Falls back to POAScan fast index ONLY for positive hits when minepoa explorer is busy/timed out;
   * a POAScan miss never turns a minepoa busy/timeout error into "not found".
   */
  async getTx(txid, { isolateBusy = false } = {}) {
    const path = `/api/explorer/tx/${encodeURIComponent(txid)}`;
    const canFallback = Boolean(this.poascanClient && typeof this.poascanClient.lookupTx === 'function');
    let j = null;
    let mineErr = null;
    try {
      j = await this._get(path, {
        ...(isolateBusy ? { scope: `tx:${txid}` } : {}),
        ...(canFallback ? { timeoutMs: Math.min(this.timeoutMs, 5000), retries: 1 } : {})
      });
    } catch (err) {
      mineErr = err;
    }
    if (mineErr) {
      if (canFallback) {
        const fb = await this._getTxViaPoascan(txid);
        if (fb) return fb;
      }
      throw mineErr;
    }
    if (!j) return null;
    if (!j.id) {
      // Only an explicit "unknown / not found" means never seen. A read node that is re-deriving
      // ("not in segments", busy) does not know: try POAScan for a positive hit, else throw.
      if (j.error && !/unknown txid|not found|no such|not seen/i.test(String(j.error))) {
        if (canFallback) {
          const fb = await this._getTxViaPoascan(txid);
          if (fb) return fb;
        }
        throw new Error(`minepoa explorer cannot answer for ${txid}: ${String(j.error).slice(0, 120)}`);
      }
      return null;
    }
    const body = j.body || {};
    const out = {
      id: j.id,
      atts: Number(j.atts || 0),
      final: j.final === true || j.final === 1 || j.final === '1',
      invalid: j.invalid === true || j.status === 'invalid',
      body,
      from: body.from || j.from_addr || j.from,
      to: body.to || j.to_addr || j.to,
      amount: body.amount || j.amount,
      memo: body.memo ?? j.memo ?? '',
      ts: body.ts || j.ts,
      height: j.height == null ? null : Number(j.height)
    };
    if (typeof out.memo === 'string') this._cacheMemo(out.id, out.memo);
    return out;
  }

  _receiptPathsFor(base, txid) {
    const enc = encodeURIComponent(txid);
    const root = `/api/receipt/${enc}`;
    if (!this.enableChainRoutes || (!isMainnetMinepoa(base) && base !== this.nodeUrl)) return [root];
    const chainPath = `/chain/${encodeURIComponent(this.chainId)}/api/receipt/${enc}`;
    return Date.now() < this._preferRootReceiptUntil ? [root, chainPath] : [chainPath, root];
  }

  async getReceipt(txid) {
    if (!this.enableChainRoutes) return this._get(`/api/receipt/${encodeURIComponent(txid)}`);
    const enc = encodeURIComponent(txid);
    const paths = Date.now() < this._preferRootReceiptUntil
      ? [`/api/receipt/${enc}`, `/chain/${encodeURIComponent(this.chainId)}/api/receipt/${enc}`]
      : [`/chain/${encodeURIComponent(this.chainId)}/api/receipt/${enc}`, `/api/receipt/${enc}`];
    let lastErr = null;
    for (let i = 0; i < paths.length; i++) {
      try {
        const res = await this._get(paths[i], { scope: 'receipt', retries: 1, timeoutMs: Math.min(this.timeoutMs, 6000) });
        if (res) {
          if (i === 1 && paths[0].startsWith('/chain/')) {
            this._preferRootReceiptUntil = Date.now() + CHAIN_ROUTE_COOLDOWN_MS;
            this.stats.chainRouteFallbacks += 1;
          }
          return res;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
    return null;
  }

  /**
   * What minepoa's receipt endpoint says about a txid, keeping the 404 body (getReceipt maps every 404
   * to null). Prefers /chain/<cid>/api/receipt/<txid> on mainnet (carries from, type, next_nonce,
   * checkpoint_covered) and falls back to /api/receipt/<txid>.
   */
  async receiptLookup(txid, { timeoutMs = this.timeoutMs } = {}) {
    try {
      this._failFast('receipt', '/api/receipt');
    } catch (err) {
      return { state: 'unavailable', error: err.message, busy: true };
    }
    const effectiveTimeout = Math.max(1, Number(timeoutMs) || this.timeoutMs);
    const bases = this.nodeUrls || [this.nodeUrl];
    let lastUnavailable = null;
    let lastBusyRa = 0;
    for (let i = 0; i < bases.length; i++) {
      const base = bases[i];
      const paths = this._receiptPathsFor(base, txid);
      for (let pi = 0; pi < paths.length; pi++) {
        const path = paths[pi];
        const hasNextPath = pi < paths.length - 1;
        let resp;
        this.stats.calls += 1;
        try {
          const perAttemptTimeout = hasNextPath ? Math.min(effectiveTimeout, 4500) : effectiveTimeout;
          resp = await this.fetch(`${base}${path}`, {
            headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-settlement/1.1' },
            signal: AbortSignal.timeout(perAttemptTimeout)
          });
        } catch (err) {
          const timedOut = Boolean(err && (err.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(String(err.message))));
          if (timedOut) this.stats.timeouts += 1;
          lastUnavailable = { state: 'unavailable', error: `minepoa ${path.split('/').slice(0, -1).join('/')} -> ${err?.message || err}`, timeout: timedOut };
          continue;
        }
        const j = await resp.json().catch(() => null);
        const errText = String(j?.error || '');
        if (resp.status === 404) {
          if (j && /unknown txid|not seen by|^not found$/i.test(errText)) {
            if (i > 0) this.stats.failovers += 1;
            return { state: 'unknown' };
          }
          lastUnavailable = { state: 'unavailable', error: `minepoa /api/receipt -> HTTP 404${errText ? `: ${errText.slice(0, 80)}` : ''}` };
          continue;
        }
        if (resp.ok && j && !j.error && (!j.txid || j.txid === txid) && j.status) {
          if (i > 0) this.stats.failovers += 1;
          if (pi > 0 && paths[0].startsWith('/chain/')) {
            this._preferRootReceiptUntil = Date.now() + CHAIN_ROUTE_COOLDOWN_MS;
            this.stats.chainRouteFallbacks += 1;
          }
          return /^(rejected|invalid|failed|expired|dropped|drained)$/i.test(String(j.status)) ? { state: 'rejected', receipt: j } : { state: 'known', receipt: j };
        }
        if ((resp.ok && j && j.error && /^(rejected|invalid|failed|expired|dropped|drained)$/i.test(String(j.status || '').trim())) || (resp.ok && j && j.error && /rejected|invalid/i.test(String(j.status || '')))) {
          if (i > 0) this.stats.failovers += 1;
          return { state: 'rejected', receipt: j };
        }
        const ra = Number(j?.retry_after_seconds || resp.headers?.get?.('retry-after') || 0) * 1000 || 0;
        if ((resp.status === 429 || resp.status >= 500 || (resp.ok && j?.error)) && ra > IN_CALL_RETRY_AFTER_MS) {
          lastBusyRa = Math.max(lastBusyRa, ra);
        }
        lastUnavailable = { state: 'unavailable', error: `minepoa /api/receipt -> HTTP ${resp.status}${errText ? `: ${errText.slice(0, 80)}` : ''}` };
      }
    }
    if (lastBusyRa > IN_CALL_RETRY_AFTER_MS) this._noteBusy('receipt', lastBusyRa);
    return lastUnavailable || { state: 'unavailable', error: 'minepoa /api/receipt unavailable' };
  }

  async getTipParents() {
    let firstErr = null;
    try {
      const txsTimeout = Math.min(this.timeoutMs, this.txsTimeoutMs);
      const j = await this._get('/api/txs', { timeoutMs: txsTimeout, retries: 1 });
      const list = Array.isArray(j?.valid) ? j.valid : Array.isArray(j) ? j : [];
      const sorted = list.filter((t) => t && t.id).sort((a, b) => (a.ts || 0) - (b.ts || 0));
      if (sorted.length >= 2) return sorted.slice(-2).map((t) => t.id);
    } catch (err) {
      firstErr = err;
    }
    try {
      const tips = await this.getExplorerTips();
      if (tips.length >= 2) return tips;
      if (!firstErr) firstErr = new Error('minepoa: no tip parents (/api/txs and /api/explorer/txs both empty)');
    } catch (err) {
      if (!firstErr) firstErr = err;
      else firstErr.message = `${firstErr.message}; fallback ${err?.message || err}`;
    }
    if (this.poascanClient && typeof this.poascanClient.recentTips === 'function') {
      try {
        const psTips = await this.poascanClient.recentTips(20, { timeoutMs: 5000, retries: 1 });
        if (psTips.length >= 2) {
          this.stats.poascanFallbacks += 1;
          return psTips;
        }
      } catch (err) {
        if (firstErr) firstErr.message = `${firstErr.message}; poascan ${err?.message || err}`;
        else firstErr = err;
      }
    }
    throw firstErr;
  }

  /** Two newest valid txids from the explorer feed, oldest first. */
  async getExplorerTips(limit = 20) {
    const cap = this.poascanClient ? { timeoutMs: Math.min(this.timeoutMs, 4000), retries: 1 } : {};
    const j = await this._get(`/api/explorer/txs?limit=${limit}`, cap);
    const list = Array.isArray(j) ? j : Array.isArray(j?.txs) ? j.txs : [];
    const rows = list
      .filter((t) => t && typeof t.id === 'string' && t.id && t.invalid !== true && !/^(invalid|rejected)$/i.test(String(t.status || '')))
      .sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0) || Number(a.height ?? 0) - Number(b.height ?? 0));
    return rows.slice(-2).map((t) => t.id);
  }

  /**
   * Next nonce for an address: prefers canonical live GET /chain/<cid>/api/account/<a> (`next_nonce`)
   * when enabled, falling back to max receipt.next_nonce / (tx.body.nonce + 1) across newest sent txs.
   */
  async nextNonce(address) {
    if (this.useAccountApi) {
      const acct = await this.getAccount(address).catch(() => null);
      if (acct && Number.isInteger(acct.nextNonce) && acct.nextNonce > 0) return acct.nextNonce;
    }
    const row = await this.getAddress(address);
    if (Number.isInteger(row.nextNonce) && row.nextNonce > 0) return row.nextNonce;
    const sent = (row.txs || [])
      .filter((t) => t && t.from === address && t.id)
      .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0) || Number(b.height ?? 0) - Number(a.height ?? 0));
    if (sent.length === 0) return 1;
    // Check up to 5 top same-second txs (minepoa timestamps have 1-second granularity) so burst sends never pick an older nonce.
    const topTs = Number(sent[0].ts || 0);
    const candidates = [sent[0]];
    for (let i = 1; i < sent.length && candidates.length < 5; i++) {
      if (Number(sent[i].ts || 0) === topTs) candidates.push(sent[i]);
      else break;
    }
    let best = 0;
    for (const c of candidates) {
      const receipt = await this.getReceipt(c.id).catch(() => null);
      if (receipt && Number.isInteger(Number(receipt.next_nonce)) && Number(receipt.next_nonce) > best) {
        best = Number(receipt.next_nonce);
        continue;
      }
      const tx = await this.getTx(c.id).catch(() => null);
      if (tx && Number.isInteger(Number(tx.body?.nonce)) && Number(tx.body.nonce) + 1 > best) {
        best = Number(tx.body.nonce) + 1;
      }
    }
    if (best > 0) return best;
    throw new Error(`Could not determine next nonce for ${address}`);
  }

  _submitPathsFor(base) {
    const root = '/api/submit';
    if (!this.enableChainRoutes || (!isMainnetMinepoa(base) && base !== this.nodeUrl)) return [root];
    const chainPath = `/chain/${encodeURIComponent(this.chainId)}/api/submit`;
    return Date.now() < this._preferChainSubmitUntil ? [chainPath, root] : [root, chainPath];
  }

  /** Broadcast. Throws SubmitError; .definitive=true for a 4xx rejection (except 408/409 dup/429). */
  async submitTx(body) {
    this._failFast('submit', '/api/submit');
    const bases = this.nodeUrls || [this.nodeUrl];
    let lastErr = null;
    let lastBusyRa = 0;
    for (let i = 0; i < bases.length; i++) {
      const base = bases[i];
      const paths = this._submitPathsFor(base);
      for (let pi = 0; pi < paths.length; pi++) {
        const submitPath = paths[pi];
        const hasMore = pi < paths.length - 1 || i < bases.length - 1;
        const attemptTimeout = hasMore && pi === 0 && paths.length > 1 ? Math.min(this.timeoutMs, 6500) : this.timeoutMs;
        let resp;
        try {
          resp = await this.fetch(`${base}${submitPath}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'poa-dice-settlement/1.0' },
            body: JSON.stringify({ kind: 'tx', body }),
            signal: AbortSignal.timeout(attemptTimeout)
          });
        } catch (err) {
          const isTo = Boolean(err?.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(String(err?.message)));
          if (isTo) this.stats.timeouts += 1;
          const e = new SubmitError(`minepoa submit network error: ${err.message}`, { status: 0, definitive: false });
          e.timeout = isTo;
          lastErr = e;
          continue;
        }
        const j = await resp.json().catch(() => ({}));
        if (resp.ok) {
          if (i > 0) this.stats.failovers += 1;
          if (submitPath.startsWith('/chain/') && pi > 0) {
            this._preferChainSubmitUntil = Date.now() + CHAIN_ROUTE_COOLDOWN_MS;
            this.stats.chainRouteFallbacks += 1;
          } else if (!submitPath.startsWith('/chain/') && pi > 0) {
            this._preferChainSubmitUntil = 0;
          }
          this.activeNodeUrl = base;
          return j || {};
        }
        const ra = Number(j?.retry_after_seconds || resp.headers?.get?.('retry-after') || 0) * 1000 || 0;
        if ((resp.status === 429 || resp.status === 503) && ra > 0) {
          lastBusyRa = Math.max(lastBusyRa, ra);
          const ms = Math.min(this.busyMaxMs, Math.max(1000, ra));
          const e = new SubmitError(`minepoa submit busy: ${String(j?.error || `HTTP ${resp.status}`).slice(0, 120)}`, { status: resp.status, definitive: false, body: j });
          e.busy = true;
          e.retryAfterMs = ms;
          lastErr = e;
          continue;
        }
        const msg = String(j?.error || `HTTP ${resp.status}`);
        // 401/403 (auth / gateway) and 404/405 (route gone) say nothing about the tx itself: not definitive.
        const definitive = resp.status >= 400 && resp.status < 500 && ![401, 403, 404, 405, 408, 409, 425, 429].includes(resp.status);
        const err = new SubmitError(`minepoa submit rejected: ${msg}`, { status: resp.status, definitive, body: j });
        if (definitive || resp.status === 409) throw err;
        lastErr = err;
      }
    }
    if (lastBusyRa > 0) {
      const ms = this._noteBusy('submit', lastBusyRa);
      if (lastErr) lastErr.retryAfterMs = ms;
    }
    throw lastErr || new SubmitError('minepoa submit failed', { status: 0, definitive: false });
  }
}
