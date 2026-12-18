// @ts-nocheck
/**
 * minepoa writability probe → LEDGER_UNAVAILABLE trading hold.
 *
 * Payouts need two things from minepoa: GET /api/txs (tip parents for every new tx) and
 * POST /api/submit (broadcast). The probe checks exactly those, with no key:
 *   - GET  /api/txs                         must answer 200 with a JSON {valid:[...]} (or array)
 *   - POST /api/submit?dry=1  {kind:"tx", body:{}}
 *       an empty, unsigned, typeless body: minepoa rejects it as malformed even without dry=1,
 *       so the probe can never move funds. A JSON validation answer (400/422, or 200) means the
 *       submit path is up; 401/403/408/429/5xx, non-JSON pages, timeouts and network errors mean
 *       it cannot accept transactions.
 * Real failures seen by the settlement (payout broadcast, parents fetch, player broadcast with an
 * auth/server/network error) are reported too and pause trading at once.
 *
 * Slow is not down. Every answer that means "overloaded or slow" is DEGRADED, never a hold by itself:
 * timeouts (including a body that stops mid-download), network errors, 408/429/5xx, retry_after, and an
 * HTTP 200 whose body is not the expected JSON. DEGRADED is shown in health, payouts back off and keep
 * their signed bodies, and bets stay open (a player's broadcast that fails is refused with nothing
 * booked, so accepting bets while degraded cannot book anything that is not on the ledger).
 *
 * UNAVAILABLE (the trading hold) needs either
 *   - a sustained outage: no healthy probe for `outageHoldMs` (default 10 minutes). The last healthy
 *     probe time is shared through the writer status (noteRemoteOk), so a fresh serverless instance
 *     measures the outage from when ANY instance last saw minepoa healthy, not from its own start; or
 *   - a wrong answer: 401/403/404/405 from the probe (`failThreshold` in a row), or such an answer to a
 *     real payout / player broadcast (at once).
 * UNAVAILABLE → OK only after `recoverThreshold` consecutive healthy probes AND `minHoldMs` in the hold.
 */

import { DEFAULT_CHAIN_ID, isMainnetMinepoa, parseFallbackUrls } from './minepoa-client.mjs';

export const LEDGER_HOLD = 'LEDGER_UNAVAILABLE';
export const LEDGER_HOLD_REASON = "Betting is paused: the PoA ledger isn't accepting transactions right now. It resumes automatically.";
const CHAIN_SUBMIT_COOLDOWN_MS = 5 * 60 * 1000;
const SERVICE_CHECK_CACHE_MS = 45 * 1000;

const UNHEALTHY_STATUS = (s) => s === 401 || s === 403 || s === 404 || s === 405 || s === 408 || s === 429 || s >= 500 || s === 0;

/** Is this broadcast / fetch error a ledger-availability problem (not a verdict on the tx)? */
export function isLedgerOutage(err) {
  if (!err) return false;
  const status = Number(err.status ?? NaN);
  if (Number.isFinite(status)) return UNHEALTHY_STATUS(status);
  return /HTTP (401|403|408|429|5\d\d)|network|timeout|timed out|ECONN|ENOTFOUND|fetch failed|aborted/i.test(String(err.message || err));
}

/** A wrong answer (the node refuses us / the route is gone): the only failures that pause trading at once. */
const HARD_STATUS = (s) => s === 401 || s === 403 || s === 404 || s === 405;

/** Overload or slowness, not a refusal: retry later, timeouts, network errors, 408/429/5xx. */
export function isLedgerBusy(err) {
  if (!err) return false;
  if (err.busy || err.timeout || err.name === 'BusyError' || err.name === 'TimeoutError') return true;
  const status = Number(err.status ?? NaN);
  if (status === 408 || status === 429 || status >= 500 || status === 0) return true;
  if (err.body && Number(err.body.retry_after_seconds) > 0) return true;
  if (Number.isFinite(status) && HARD_STATUS(status)) return false;
  return /busy|retry after|timeout|timed out|aborted|HTTP (408|429|5\d\d)|network|ECONN|ENOTFOUND|EAI_AGAIN|socket|fetch failed/i.test(String(err.message || err));
}

export class LedgerProbe {
  constructor({
    nodeUrl = 'https://minepoa.com',
    fallbackUrls = [],
    chainId = DEFAULT_CHAIN_ID,
    poascanUrl = undefined,
    poadomainsUrl = undefined,
    enableChainRoutes = undefined,
    fetchImpl = globalThis.fetch,
    intervalMs = 20000,
    failThreshold = 2,
    recoverThreshold = 2,
    minHoldMs = 30000,
    timeoutMs = 8000,
    txsTimeoutMs = 3500,
    outageHoldMs = 10 * 60 * 1000,
    now = () => Date.now(),
    onChange = null
  } = {}) {
    this.nodeUrl = String(nodeUrl).replace(/\/+$/, '');
    this.fallbackUrls = parseFallbackUrls(fallbackUrls, this.nodeUrl);
    this.nodeUrls = [this.nodeUrl, ...this.fallbackUrls];
    this.chainId = String(chainId || DEFAULT_CHAIN_ID);
    const isMainnet = isMainnetMinepoa(this.nodeUrl);
    this.enableChainRoutes = enableChainRoutes !== undefined ? Boolean(enableChainRoutes) : isMainnet;
    const rawPs = poascanUrl !== undefined ? poascanUrl : isMainnet && fetchImpl === globalThis.fetch ? 'https://poascan.io' : '';
    const rawPd = poadomainsUrl !== undefined ? poadomainsUrl : isMainnet && fetchImpl === globalThis.fetch ? 'https://poadomains.link' : '';
    this.poascanUrl = rawPs && rawPs !== 'off' ? String(rawPs).replace(/\/+$/, '') : '';
    this.poadomainsUrl = rawPd && rawPd !== 'off' ? String(rawPd).replace(/\/+$/, '') : '';
    this.fetch = fetchImpl;
    this.intervalMs = intervalMs;
    this.failThreshold = Math.max(1, failThreshold);
    this.recoverThreshold = Math.max(1, recoverThreshold);
    this.minHoldMs = minHoldMs;
    this.timeoutMs = timeoutMs;
    this.txsTimeoutMs = Math.max(50, Number(txsTimeoutMs) || 3500);
    this.outageHoldMs = Math.max(0, Number(outageHoldMs) || 0);
    this.now = now;
    this.bootAt = now();
    this.onChange = onChange;
    this.status = 'OK';
    this.since = null;
    this.degradedSince = null;
    this.lastError = null;
    this.lastErrorAt = null;
    this.lastProbeAt = null;
    this.lastOkAt = null;
    this.consecutiveFails = 0;
    this.consecutiveOks = 0;
    this.lastChecks = null;
    this.lastServices = null;
    this._servicesCheckedAt = 0;
    this._preferChainSubmitUntil = 0;
    this._txsFallbackPreferredUntil = 0;
    this._inflight = null;
  }

  /** null when the ledger accepts transactions; otherwise the hold. */
  hold() {
    return this.status === 'UNAVAILABLE' ? { status: LEDGER_HOLD, reason: LEDGER_HOLD_REASON, since: this.since, lastError: this.lastError } : null;
  }

  nextProbeAt() {
    return this.lastProbeAt === null ? this.now() : this.lastProbeAt + this.intervalMs;
  }

  view() {
    const iso = (t) => (t ? new Date(t).toISOString() : null);
    return {
      status: this.status,
      since: iso(this.since),
      degradedSince: iso(this.degradedSince),
      lastError: this.lastError,
      lastErrorAt: iso(this.lastErrorAt),
      lastProbeAt: iso(this.lastProbeAt),
      lastOkAt: iso(this.lastOkAt),
      outageHoldMs: this.outageHoldMs,
      unhealthyForMs: this.status === 'OK' ? 0 : Math.max(0, this.now() - (this.lastOkAt ?? this.bootAt)),
      nextProbeAt: iso(this.nextProbeAt()),
      consecutiveFails: this.consecutiveFails,
      consecutiveOks: this.consecutiveOks,
      checks: this.lastChecks,
      services: this.lastServices
    };
  }

  /** Probe if the cached result is older than intervalMs (concurrent callers share one probe). */
  async maybeProbe() {
    if (this.lastProbeAt !== null && this.now() - this.lastProbeAt < this.intervalMs) return this.hold();
    return this.probe();
  }

  async probe() {
    if (this._inflight) return this._inflight;
    this._inflight = (async () => {
      const [txs, submit] = await Promise.all([this._checkTxs(), this._checkSubmit()]);
      this.lastProbeAt = this.now();
      this.lastChecks = { txs, submit };
      const bad = [txs, submit].filter((c) => !c.ok);
      const msg = `probe: ${bad.map((c) => `${c.name} ${c.detail}`).join('; ')}`;
      if (!bad.length) this._ok();
      else if (bad.some((c) => c.hard)) this._fail(msg, false);
      else this._degrade(msg);
      this._refreshServicesSnapshot(txs, submit).catch(() => {});
      return this.hold();
    })().finally(() => {
      this._inflight = null;
    });
    return this._inflight;
  }

  /** A real attempt failed for an availability reason: slow → DEGRADED; a wrong answer → pause at once. */
  reportFailure(where, err) {
    if (isLedgerBusy(err)) {
      this._degrade(`${where}: ${String(err?.message || err).slice(0, 200)}`);
      return true;
    }
    if (!isLedgerOutage(err)) return false;
    this._fail(`${where}: ${String(err?.message || err).slice(0, 200)}`, true);
    return true;
  }

  /** Another instance saw minepoa healthy at `ts` (shared through the writer status). */
  noteRemoteOk(ts) {
    const t = Number(ts);
    const nowMs = this.now();
    // Allow up to 5s clock skew between containers; clamp to local nowMs.
    if (!Number.isFinite(t) || t <= 0 || t > nowMs + 5000) return;
    const clamped = t > nowMs ? nowMs : t;
    if (this.lastOkAt === null || clamped > this.lastOkAt) this.lastOkAt = clamped;
  }

  /**
   * Slow / busy: reported, not a hold, until minepoa has had no healthy probe for outageHoldMs
   * (a sustained outage). Cleared by the next healthy probe.
   */
  _degrade(message) {
    this.lastError = message;
    this.lastErrorAt = this.now();
    if (this.status === 'OK') {
      this.status = 'DEGRADED';
      this.degradedSince = this.now();
      this._changed({});
    }
    this.consecutiveOks = 0;
    if (this.status === 'DEGRADED' && this.now() - (this.lastOkAt ?? this.bootAt) >= this.outageHoldMs) {
      this.status = 'UNAVAILABLE';
      this.since = this.now();
      this.degradedSince = null;
      this.lastError = `${message} (no healthy answer from minepoa for ${Math.round((this.now() - (this.lastOkAt ?? this.bootAt)) / 1000)} s)`;
      this._changed({ sustained: true });
    }
  }

  _ok() {
    this.lastOkAt = this.now();
    if (this.status === 'DEGRADED') {
      this.status = 'OK';
      this.degradedSince = null;
      this._changed({ recoveredAt: new Date(this.now()).toISOString() });
    }
    this.consecutiveFails = 0;
    this.consecutiveOks += 1;
    if (this.status === 'UNAVAILABLE' && this.consecutiveOks >= this.recoverThreshold && this.now() - this.since >= this.minHoldMs) {
      this.status = 'OK';
      const was = this.since;
      this.since = null;
      this._changed({ resumedAt: new Date(this.now()).toISOString(), pausedSince: new Date(was).toISOString() });
    }
  }

  _fail(message, immediate) {
    this.lastError = message;
    this.lastErrorAt = this.now();
    this.consecutiveOks = 0;
    this.consecutiveFails += 1;
    if (
      (this.status === 'OK' || this.status === 'DEGRADED') &&
      (immediate || this.consecutiveFails >= this.failThreshold || this.now() - (this.lastOkAt ?? this.bootAt) >= this.outageHoldMs)
    ) {
      this.status = 'UNAVAILABLE';
      this.since = this.now();
      this.degradedSince = null;
      this._changed({});
    }
  }

  _changed(extra) {
    if (typeof this.onChange === 'function') {
      try {
        this.onChange({ ...this.view(), ...extra });
      } catch {
        // ignore listener errors
      }
    }
  }

  async _req(path, init, { timeoutMs = this.timeoutMs, baseUrl = this.nodeUrl } = {}) {
    const t0 = this.now();
    try {
      const resp = await this.fetch(`${baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(Math.max(1, Number(timeoutMs) || this.timeoutMs)) });
      let text;
      try {
        text = await resp.text();
      } catch (err) {
        // Headers arrived but the body did not finish in time (/api/txs is ~800 KB): slow, not a bad answer.
        return { status: resp.status, json: null, ms: this.now() - t0, error: err?.name === 'TimeoutError' || /abort|timeout/i.test(String(err?.message)) ? 'timeout' : `body: ${String(err?.message || err).slice(0, 80)}` };
      }
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: resp.status, json, ms: this.now() - t0 };
    } catch (err) {
      return { status: 0, json: null, ms: this.now() - t0, error: String(err?.name === 'TimeoutError' ? 'timeout' : err?.message || err) };
    }
  }

  _validStatusBody(j) {
    if (!j || typeof j !== 'object') return false;
    if (j.stale === true) return false;
    if (typeof j.stale_age_s === 'number' && j.stale_age_s > 180) return false;
    if (j.chain_id && String(j.chain_id) !== this.chainId) return false;
    if (typeof j.as_of === 'string') {
      const parsed = Date.parse(j.as_of);
      if (Number.isFinite(parsed) && this.now() - parsed > 180_000) return false;
    }
    const height = j.checkpoint?.height ?? j.checkpoint_height;
    return Number(j.K) === 5 || (height != null && Number.isFinite(Number(height)));
  }

  async _checkChainStatus(baseUrl) {
    const cap = Math.min(this.timeoutMs, 3500);
    const paths = this.enableChainRoutes
      ? [`/chain/${encodeURIComponent(this.chainId)}/api/status`, '/api/status']
      : ['/api/status'];
    const results = await Promise.all(
      paths.map((p) =>
        this._req(p, { headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-probe/1.0' } }, { timeoutMs: cap, baseUrl }).then((r) => ({ p, r }))
      )
    );
    for (const { p, r } of results) {
      if (r.status === 200 && this._validStatusBody(r.json)) {
        const height = r.json.checkpoint?.height ?? r.json.checkpoint_height ?? null;
        return {
          ok: true,
          name: p,
          status: 200,
          ms: r.ms,
          checkpointHeight: height == null ? null : Number(height),
          epochsClosed: r.json.epochs_closed == null ? null : Number(r.json.epochs_closed)
        };
      }
    }
    return null;
  }

  async _refreshServicesSnapshot(txs, submit) {
    const t = this.now();
    const prev = this.lastServices || {};
    const minepoa = {
      url: this.nodeUrl,
      ok: Boolean(txs?.ok && submit?.ok),
      readsVia: txs?.name || null,
      writesVia: submit?.name || null,
      writesOk: Boolean(submit?.ok),
      checkpointHeight: txs?.checkpointHeight ?? prev.minepoa?.checkpointHeight ?? null,
      epochsClosed: txs?.epochsClosed ?? prev.minepoa?.epochsClosed ?? null,
      ms: submit?.ms ?? txs?.ms ?? null
    };
    const needExternal = (this.poascanUrl || this.poadomainsUrl) && (!this._servicesCheckedAt || t - this._servicesCheckedAt >= SERVICE_CHECK_CACHE_MS);
    if (!needExternal) {
      this.lastServices = { ...prev, minepoa, checkedAt: new Date(t).toISOString() };
      return;
    }
    this._servicesCheckedAt = t;
    const next = { ...prev, minepoa, checkedAt: new Date(t).toISOString() };
    const tasks = [];
    if (this.poascanUrl) {
      tasks.push(
        this._req('/api/health', { headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-probe/1.0' } }, { timeoutMs: 3500, baseUrl: this.poascanUrl }).then((r) => {
          const j = r.json;
          const chainLive = Boolean(j && (j.ok || /^live|ok$/i.test(String(j.chain || ''))));
          next.poascan = {
            url: this.poascanUrl,
            ok: chainLive,
            state: String(j?.state || (chainLive ? 'OK' : 'Degraded')),
            chain: String(j?.chain || (chainLive ? 'Live' : 'Unknown')),
            ms: r.ms
          };
        })
      );
    }
    if (this.poadomainsUrl) {
      tasks.push(
        this._req('/v1/network-status', { headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-probe/1.0' } }, { timeoutMs: 3500, baseUrl: this.poadomainsUrl }).then((r) => {
          const j = r.json;
          const ok = r.status === 200 && Boolean(j && (j.level === 'online' || j.level === 'degraded'));
          next.poadomains = {
            url: this.poadomainsUrl,
            ok,
            level: String(j?.level || (ok ? 'online' : 'unknown')),
            label: String(j?.label || (ok ? 'Online' : 'Unknown')),
            ms: r.ms
          };
        })
      );
    }
    await Promise.allSettled(tasks);
    this.lastServices = next;
  }

  async _checkTxs() {
    const txsTimeout = Math.min(this.timeoutMs, this.txsTimeoutMs);
    const explorerTimeout = Math.min(this.timeoutMs, 3500);
    // When legacy /api/txs was recently 503 paused / timed out on mainnet, check canonical status directly first (~300ms).
    if (this.enableChainRoutes && this.now() < this._txsFallbackPreferredUntil) {
      const fastStatus = await this._checkChainStatus(this.nodeUrl);
      if (fastStatus && fastStatus.ok) {
        return {
          name: fastStatus.name,
          ok: true,
          busy: false,
          hard: false,
          status: fastStatus.status,
          ms: fastStatus.ms,
          checkpointHeight: fastStatus.checkpointHeight,
          epochsClosed: fastStatus.epochsClosed,
          detail: `ok via ${fastStatus.name} (cached /api/txs cooldown)`
        };
      }
      this._txsFallbackPreferredUntil = 0;
    }
    let primaryResult = null;
    for (let i = 0; i < this.nodeUrls.length; i++) {
      const baseUrl = this.nodeUrls[i];
      const r = await this._req('/api/txs', { headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-probe/1.0' } }, { timeoutMs: txsTimeout, baseUrl });
      const list = Array.isArray(r.json) ? r.json : Array.isArray(r.json?.valid) ? r.json.valid : null;
      const ok = r.status === 200 && list !== null;
      const primary = {
        name: '/api/txs',
        ok,
        busy: !ok && !HARD_STATUS(r.status),
        hard: !ok && HARD_STATUS(r.status),
        status: r.status,
        ms: r.ms,
        ...(i > 0 ? { via: baseUrl } : {}),
        detail: ok ? (i > 0 ? `ok (fallback ${baseUrl})` : 'ok') : r.error || `HTTP ${r.status}${r.json?.error ? ` ${String(r.json.error).slice(0, 80)}` : r.status === 200 ? ' (unexpected body)' : ''}`
      };
      if (ok) {
        this._txsFallbackPreferredUntil = 0;
        return primary;
      }
      // Run explorer/txs, canonical chain status (same routes poadomains.link uses), and POAScan fast-index
      // fallbacks in parallel inside one bounded window instead of waiting sequentially.
      const psPromise =
        i === 0 && this.poascanUrl && !primary.hard
          ? this._req('/api/v1/txs?limit=2', { headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-probe/1.0' } }, { timeoutMs: 3500, baseUrl: this.poascanUrl })
          : Promise.resolve(null);
      const [f, statusCheck, ps] = await Promise.all([
        this._req('/api/explorer/txs?limit=2', { headers: { Accept: 'application/json', 'User-Agent': 'poa-dice-probe/1.0' } }, { timeoutMs: explorerTimeout, baseUrl }),
        this._checkChainStatus(baseUrl),
        psPromise
      ]);
      const flist = Array.isArray(f.json) ? f.json : Array.isArray(f.json?.txs) ? f.json.txs : null;
      const fok = f.status === 200 && flist !== null && flist.some((t) => t && t.id);
      if (fok) {
        return {
          name: '/api/explorer/txs',
          ok: true,
          busy: false,
          hard: false,
          status: f.status,
          ms: f.ms,
          ...(i > 0 ? { via: baseUrl } : {}),
          detail: i > 0 ? `ok (fallback ${baseUrl}; /api/txs ${primary.detail})` : `ok (/api/txs ${primary.detail})`
        };
      }
      if (statusCheck && statusCheck.ok) {
        if (this.enableChainRoutes) this._txsFallbackPreferredUntil = this.now() + CHAIN_SUBMIT_COOLDOWN_MS;
        return {
          name: statusCheck.name,
          ok: true,
          busy: false,
          hard: false,
          status: statusCheck.status,
          ms: statusCheck.ms,
          checkpointHeight: statusCheck.checkpointHeight,
          epochsClosed: statusCheck.epochsClosed,
          ...(i > 0 ? { via: baseUrl } : {}),
          detail: `ok via ${statusCheck.name} (/api/txs ${primary.detail})`
        };
      }
      if (ps) {
        const psList = Array.isArray(ps.json) ? ps.json : Array.isArray(ps.json?.txs) ? ps.json.txs : null;
        if (ps.status === 200 && psList && psList.some((t) => t && t.id)) {
          return {
            name: 'poascan /api/v1/txs',
            ok: true,
            busy: false,
            hard: false,
            status: ps.status,
            ms: ps.ms,
            via: this.poascanUrl,
            detail: `ok via POAScan fast index (/api/txs ${primary.detail})`
          };
        }
      }
      if (!primaryResult) {
        const fdetail = f.error || `HTTP ${f.status}${f.json?.error ? ` ${String(f.json.error).slice(0, 80)}` : f.status === 200 ? ' (unexpected body)' : ''}`;
        const hard = primary.hard;
        primaryResult = { name: '/api/txs', ok: false, busy: !hard, hard, status: r.status, ms: r.ms, detail: `${primary.detail} (explorer/txs ${fdetail})` };
      }
    }
    return primaryResult;
  }

  async _checkSubmit() {
    let firstBad = null;
    for (let i = 0; i < this.nodeUrls.length; i++) {
      const baseUrl = this.nodeUrls[i];
      const useChain = this.enableChainRoutes && (i === 0 || isMainnetMinepoa(baseUrl));
      const rootPath = '/api/submit?dry=1';
      const chainPath = `/chain/${encodeURIComponent(this.chainId)}/api/submit?dry=1`;
      const paths = useChain
        ? this.now() < this._preferChainSubmitUntil
          ? [chainPath, rootPath]
          : [rootPath, chainPath]
        : [rootPath];
      for (let pi = 0; pi < paths.length; pi++) {
        const p = paths[pi];
        const perTimeout = pi === 0 && paths.length > 1 ? Math.min(this.timeoutMs, 4500) : this.timeoutMs;
        const r = await this._req(
          p,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'poa-dice-probe/1.0' },
            body: JSON.stringify({ kind: 'tx', body: {} })
          },
          { timeoutMs: perTimeout, baseUrl }
        );
        const ok = r.json !== null && !UNHEALTHY_STATUS(r.status) && (r.status === 200 || (r.status >= 400 && r.status < 500));
        const res = {
          name: p.startsWith('/chain/') ? `/chain/${this.chainId}/api/submit` : '/api/submit',
          ok,
          busy: !ok && !HARD_STATUS(r.status),
          hard: !ok && HARD_STATUS(r.status),
          status: r.status,
          ms: r.ms,
          ...(i > 0 ? { via: baseUrl } : {}),
          detail: ok ? (i > 0 ? `ok (fallback ${baseUrl})` : 'ok') : r.error || `HTTP ${r.status}${r.json?.error ? ` ${String(r.json.error).slice(0, 80)}` : ''}`
        };
        if (ok) {
          if (p.startsWith('/chain/') && pi > 0) this._preferChainSubmitUntil = this.now() + CHAIN_SUBMIT_COOLDOWN_MS;
          else if (!p.startsWith('/chain/') && pi > 0) this._preferChainSubmitUntil = 0;
          return res;
        }
        if (!firstBad) firstBad = res;
      }
    }
    return firstBad;
  }
}
