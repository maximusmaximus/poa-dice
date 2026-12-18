/**
 * POAScan (https://poascan.io) read client: an index of poa-mainnet-1 that is run separately from minepoa.
 *
 * Used by the admin re-pay checks as a second, independent answer to "does this txid exist?". minepoa's
 * read node can say "not in segments" or "origin busy" for a tx it simply has not indexed, and its address
 * pages can omit a transfer that is final and checkpointed (seen live on 2026-10-26 for payout 269433a2),
 * so a minepoa "not found" alone never proves a payout was dropped.
 *
 * Every answer is one of: found (with the record), definitely not found, or an error (throw). Only an
 * explicit 404 with found:false / node:"not_found" for the same txid counts as not found; a 429, 5xx,
 * timeout, malformed body or any other shape throws, so callers refuse.
 */

export class PoaScanError extends Error {
  constructor(message, { status = 0, busy = false, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'PoaScanError';
    this.status = status;
    this.busy = Boolean(busy);
    this.retryAfterMs = Math.max(0, Number(retryAfterMs) || 0);
  }
}

export class PoaScanClient {
  constructor({ baseUrl = 'https://poascan.io', fetchImpl = globalThis.fetch, timeoutMs = 15000, retries = 3, retryBaseMs = 1500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.retries = Math.max(1, retries);
    this.retryBaseMs = retryBaseMs;
    this.sleep = sleep;
    this.name = 'POAScan';
  }

  /** {status, body} for a GET, retrying 429/5xx/network errors; a 404 is returned (it can be an answer). */
  async _get(path, { retries = this.retries, timeoutMs = this.timeoutMs, acceptStatuses = null } = {}) {
    const maxAttempts = Math.max(1, Number(retries) || this.retries);
    const effectiveTimeout = Math.max(1, Number(timeoutMs) || this.timeoutMs);
    const acceptSet = Array.isArray(acceptStatuses) && acceptStatuses.length ? new Set(acceptStatuses) : null;
    let last = null;
    for (let i = 0; i < maxAttempts; i++) {
      if (i) await this.sleep(this.retryBaseMs * i);
      let resp;
      try {
        resp = await this.fetch(`${this.baseUrl}${path}`, { headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-settlement/1.0' }, signal: AbortSignal.timeout(effectiveTimeout) });
      } catch (err) {
        const timedOut = Boolean(err && (err.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(String(err.message))));
        last = new PoaScanError(`POAScan ${path} network error: ${String(err?.message || err).slice(0, 100)}`, { busy: timedOut });
        continue;
      }
      const body = await resp.json().catch(() => null);
      if (acceptSet && acceptSet.has(resp.status)) {
        return { status: resp.status, body };
      }
      if (resp.status === 429 || resp.status >= 500) {
        const raSec = Number(body?.retry_after_s ?? body?.retry_after_seconds ?? resp.headers?.get?.('retry-after') ?? 0);
        const retryAfterMs = Number.isFinite(raSec) && raSec > 0 ? Math.round(raSec * 1000) : 0;
        const busy = resp.status === 429 || resp.status === 503 || String(body?.code || '').toLowerCase() === 'busy';
        last = new PoaScanError(
          `POAScan ${path} -> HTTP ${resp.status}${body?.error ? ` ${String(body.error).slice(0, 80)}` : ''}`,
          { status: resp.status, busy, retryAfterMs }
        );
        continue;
      }
      return { status: resp.status, body };
    }
    throw last || new PoaScanError(`POAScan ${path} failed`);
  }

  /** {found:true, tx} | {found:false}; throws when POAScan cannot give a definite answer. */
  async lookupTx(txid, opts = {}) {
    const id = String(txid || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(id)) throw new PoaScanError(`not a txid: ${String(txid).slice(0, 20)}`);
    const { status, body } = await this._get(`/api/v1/tx/${id}`, opts);
    if (status === 200 && body && String(body.id || '').toLowerCase() === id && body.found !== false) {
      return {
        found: true,
        tx: {
          id,
          from: body.from_addr || body.body?.from || null,
          to: body.to_addr || body.body?.to || null,
          amount: body.amount || body.body?.amount || null,
          memo: body.memo ?? body.body?.memo ?? null,
          nonce: body.body?.nonce ?? null,
          final: body.final === 1 || body.final === true,
          atts: Number(body.atts || 0),
          checkpointHeight: body.checkpointed?.height ?? null,
          source: body.source || null
        }
      };
    }
    if (status === 404 && body && body.found === false && body.node === 'not_found' && String(body.tx || '').toLowerCase() === id) return { found: false };
    throw new PoaScanError(`POAScan gave no definite answer for ${id.slice(0, 16)} (HTTP ${status}${body?.error ? ` ${String(body.error).slice(0, 80)}` : ''})`, { status });
  }

  /**
   * Archived transfers for an address. Supports incremental `stopWhen(pageRows)` so callers with an
   * existing verified history can stop as soon as a page overlaps known transfers instead of re-reading
   * to genesis, and defaults `maxPages` to 500 (100,000 transfers) for cold bootstrap.
   */
  async addressTxs(address, { maxPages = 500, stopWhen = null, retries = this.retries, timeoutMs = this.timeoutMs } = {}) {
    const out = [];
    let cursor = null;
    let coverage = null;
    let partial = false;
    for (let page = 0; page < maxPages; page++) {
      const q = `limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const { status, body } = await this._get(`/api/v1/address/${encodeURIComponent(address)}/txs?${q}`, { retries, timeoutMs });
      if (status !== 200 || !body || !Array.isArray(body.txs)) throw new PoaScanError(`POAScan history for ${address} unreadable (HTTP ${status})`, { status });
      const pageRows = [];
      for (const t of body.txs) {
        if (t && t.id) {
          const row = {
            id: String(t.id).toLowerCase(),
            type: t.type || 'transfer',
            from: t.from_addr || null,
            to: t.to_addr || null,
            amount: t.amount || null,
            memo: t.memo ?? null,
            memoKnown: t.memo !== undefined,
            atts: Number(t.atts || 0),
            final: t.final === 1 || t.final === true,
            ts: t.ts ?? null
          };
          out.push(row);
          pageRows.push(row);
        }
      }
      if (body.coverage && !coverage) coverage = body.coverage;
      cursor = body.next_cursor || null;
      if (!cursor) {
        Object.defineProperty(out, 'coverage', { value: coverage, enumerable: false });
        Object.defineProperty(out, 'partial', { value: false, enumerable: false });
        return out;
      }
      if (typeof stopWhen === 'function' && pageRows.length > 0 && stopWhen(pageRows, out)) {
        partial = true;
        Object.defineProperty(out, 'coverage', { value: coverage, enumerable: false });
        Object.defineProperty(out, 'partial', { value: partial, enumerable: false });
        return out;
      }
    }
    throw new PoaScanError(`POAScan history for ${address} has more than ${maxPages} pages`);
  }

  /**
   * Recent transactions from POAScan's fast index (/api/v1/txs).
   * Used as a resilient fallback when minepoa's /api/txs is paused or /api/explorer/txs times out.
   */
  async recentTxs(limit = 20, { type = null, timeoutMs = 6000, retries = 1 } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 20));
    const q = type ? `?type=${encodeURIComponent(type)}&limit=${cap}` : `?limit=${cap}`;
    const { status, body } = await this._get(`/api/v1/txs${q}`, { retries, timeoutMs });
    const list = Array.isArray(body) ? body : Array.isArray(body?.txs) ? body.txs : null;
    if (status !== 200 || !list) {
      throw new PoaScanError(`POAScan /api/v1/txs unreadable (HTTP ${status})`, { status });
    }
    const out = [];
    for (const t of list) {
      if (!t || typeof t.id !== 'string' || !t.id) continue;
      if (t.invalid === true || /^(invalid|rejected)$/i.test(String(t.status || ''))) continue;
      if (type && t.type && t.type !== type) continue;
      out.push({
        id: String(t.id).toLowerCase(),
        type: t.type || '',
        from: t.from_addr || t.from || '',
        to: t.to_addr || t.to || '',
        amount: t.amount || '0',
        memo: t.memo ?? '',
        memoKnown: t.memo !== undefined,
        atts: Number(t.atts || 0),
        final: t.final === 1 || t.final === true,
        ts: t.ts ?? null,
        height: t.height == null ? null : Number(t.height),
        source: 'poascan'
      });
    }
    return out;
  }

  /** Two newest valid txids from POAScan's fast index, oldest first. */
  async recentTips(limit = 20, opts = {}) {
    const rows = await this.recentTxs(limit, opts);
    rows.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0) || Number(a.height ?? 0) - Number(b.height ?? 0));
    return rows.slice(-2).map((r) => r.id);
  }

  /** Non-throwing read-only health snapshot from POAScan /api/health. */
  async health({ timeoutMs = 4500 } = {}) {
    const t0 = Date.now();
    try {
      const { status, body } = await this._get('/api/health', { retries: 1, timeoutMs, acceptStatuses: [503] });
      if ((status === 200 || status === 503) && body && typeof body === 'object' && typeof body.chain === 'string') {
        const chainLive = /^live|ok$/i.test(String(body.chain || ''));
        return {
          ok: Boolean(body.ok || chainLive),
          httpStatus: status,
          state: String(body.state || (body.ok ? 'OK' : 'Degraded')),
          chain: String(body.chain),
          degraded: Array.isArray(body.degraded) ? body.degraded.slice(0, 12) : [],
          ms: Date.now() - t0
        };
      }
      return { ok: false, httpStatus: status, state: 'Down', chain: 'Unknown', degraded: [], ms: Date.now() - t0 };
    } catch (err) {
      return { ok: false, httpStatus: 0, state: 'Unreachable', chain: 'Unknown', degraded: [], ms: Date.now() - t0, error: String(err?.message || err).slice(0, 100) };
    }
  }
}
