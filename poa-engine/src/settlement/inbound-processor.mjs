// @ts-nocheck
/**
 * settlement/inbound-processor.mjs — Inbound validation, spendability pre-check, standby claim
 * adoption, ledger confirmation, ticket claiming, and deterministic roll booking.
 */
import { buildSignedTransfer, fromMicros, isValidPoaAddress, parseDiceMemo, toMicros, txidOf, verifyBody } from '../crypto-poa.mjs';
import { isLedgerBusy, LEDGER_HOLD } from '../ledger-probe.mjs';
import {
  HOLD_ACTIONS,
  NO_ACTIVE_LEADER,
  OPEN_IN,
  STANDBY_STATUS_REFRESH_MS,
  bad,
  now,
  pruneExpiredMap,
  setBoundedMap
} from './constants.mjs';

const DEFAULT_TX_LOOKUP_COOLDOWN_MS = 60 * 1000;
const MAX_TX_LOOKUP_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Distinguish an IP-wide explorer tx-lookup rate limit (HTTP 429, e.g. 30/min per IP) from a
 * per-txid 503 "origin busy" miss so callers can pause further /api/explorer/tx/<id> calls without
 * weakening per-txid isolation on 503s.
 */
export function isTxLookupRateLimited(err) {
  if (!err) return false;
  if (Number(err.status) === 429) return true;
  return /\bHTTP\s+429\b|rate[- ]?limit|per\s+ip/i.test(String(err.message || err));
}

export const inboundProcessorMethods = {
  _txLookupCooldownActive(t = now()) {
    return t < Number(this._txLookupCooldownUntil || 0);
  },

  _noteTxLookupRateLimit(err, t = now()) {
    const baseMs = Number.isFinite(Number(this.txLookupCooldownMs))
      ? Math.max(0, Number(this.txLookupCooldownMs))
      : DEFAULT_TX_LOOKUP_COOLDOWN_MS;
    const retryAfterMs = Number.isFinite(Number(err?.retryAfterMs)) ? Math.max(0, Number(err.retryAfterMs)) : 0;
    const cooldownMs = Math.min(MAX_TX_LOOKUP_COOLDOWN_MS, Math.max(baseMs, retryAfterMs));
    if (cooldownMs > 0) {
      this._txLookupCooldownUntil = Math.max(Number(this._txLookupCooldownUntil || 0), t + cooldownMs);
    }
    return Number(this._txLookupCooldownUntil || 0) || null;
  },

  _bumpStaleRetry(retryMap, txid, checkedAt = now()) {
    const fails = (retryMap.get(txid)?.fails || 0) + 1;
    const base = Math.max(0, Number(this.staleBroadcastBackoffBaseMs) || 0);
    const cap = Math.max(base, Number(this.staleBroadcastBackoffMaxMs) || base);
    const delay = base > 0 ? Math.min(cap, base * 2 ** Math.min(10, fails - 1)) : 0;
    retryMap.set(txid, { lastCheckAt: checkedAt, nextCheckAt: checkedAt + delay, fails });
  },

  async _failReceiptRejected(rec, receipt, retryMap, tickState) {
    if (!rec || rec.status !== 'BROADCAST') return false;
    const idLower = String(rec.txid || '').toLowerCase();
    if (
      this.state.bankHistory?.txs?.[idLower] ||
      this.engine.processedTxids.has(rec.txid) ||
      this._isCompactedInbound(rec.txid, 0)
    ) {
      return false;
    }
    if (!(await this._safeToExpire(rec, tickState))) return false;
    const code = receipt?.code ? String(receipt.code).slice(0, 64) : null;
    const detail = String(receipt?.error || code || receipt?.status || 'rejected').slice(0, 160);
    const nextNonce = Number(receipt?.next_nonce);
    rec.status = 'FAILED';
    if (code) rec.rejectedCode = code;
    if (Number.isInteger(nextNonce) && nextNonce > 0) rec.nextNonce = nextNonce;
    rec.error = `minepoa rejected the tx (${detail}); nothing was booked`;
    this._releaseReserve(rec);
    this._releaseCoverage(rec);
    this._resolveGroup(rec);
    retryMap.delete(rec.txid);
    this._save();
    this._emit('settlement.updated', this._inboundView(rec));
    return true;
  },

  _seenRetryState(retryMap, rec) {
    const mem = retryMap.get(rec.txid);
    const diskFails = Number(rec?.seenLookupFails || 0);
    const diskNext = Number(rec?.seenNextCheckAt || 0);
    const diskLast = Number(rec?.seenLastCheckAt || 0);
    return {
      fails: Math.max(Number(mem?.fails || 0), diskFails),
      nextCheckAt: Math.max(Number(mem?.nextCheckAt || 0), diskNext),
      lastCheckAt: Math.max(Number(mem?.lastCheckAt || 0), diskLast)
    };
  },

  _bumpSeenRetry(retryMap, txid, err, checkedAt = now(), rec = null) {
    const fails = Math.max(Number(retryMap.get(txid)?.fails || 0), Number(rec?.seenLookupFails || 0)) + 1;
    const retryAfterMs = Number.isFinite(Number(err?.retryAfterMs)) ? Math.max(0, Number(err.retryAfterMs)) : 0;
    const baseMs = Math.max(15 * 1000, retryAfterMs);
    const delay = Math.min(15 * 60 * 1000, baseMs * 2 ** Math.min(6, fails - 1));
    const nextCheckAt = checkedAt + delay;
    retryMap.set(txid, { lastCheckAt: checkedAt, nextCheckAt, fails });
    if (rec && rec.status === 'SEEN') {
      rec.seenLookupFails = fails;
      rec.seenLastCheckAt = checkedAt;
      rec.seenNextCheckAt = nextCheckAt;
      this._save();
    }
  },

  _clearSeenRetry(retryMap, rec) {
    if (!rec) return;
    retryMap.delete(rec.txid);
    if (rec.seenLookupFails !== undefined || rec.seenNextCheckAt !== undefined || rec.seenLastCheckAt !== undefined) {
      delete rec.seenLookupFails;
      delete rec.seenLastCheckAt;
      delete rec.seenNextCheckAt;
    }
  },

  _fastFinalTxFromHistory(rec) {
    if (!rec || rec.status !== 'SEEN' || rec.discoveredBy === 'ledger-scan') return null;
    // Content-addressed txid was validated locally on intake (Ed25519 signature + canonical body).
    // Once minepoa bankHistory confirms that exact txid is inbound, final, and matching amountMicros,
    // re-fetching /api/explorer/tx/<id> burns the 30/min per-IP cap redundantly.
    const locallyVerified =
      rec.bodyVerified === true ||
      (rec.action === 'BET' && Boolean(rec.seedCommit?.hash) && Number.isInteger(rec.nonce) && rec.nonce >= 1);
    if (!locallyVerified) return null;
    if (!rec.from || !rec.amountPoa || typeof rec.memo !== 'string' || !rec.memo.length) return null;
    const hist = this.state.bankHistory?.txs;
    const h = hist ? hist[String(rec.txid || '').toLowerCase()] : null;
    if (!h || h.d !== 'in' || !h.f) return null;
    let expectedMicros;
    let histMicros;
    try {
      expectedMicros = toMicros(rec.amountPoa);
      histMicros = BigInt(h.a);
    } catch {
      return null;
    }
    if (expectedMicros !== histMicros) return null;
    const txTs = Number(h.ts || rec.ledgerTs || Math.floor(now() / 1000));
    const tx = {
      id: rec.txid,
      invalid: false,
      final: true,
      atts: Math.max(Number(rec.ledger?.atts || 0), 5),
      ts: txTs,
      from: rec.from,
      to: this.bankAddress,
      amount: rec.amountPoa,
      memo: rec.memo,
      body: {
        type: 'transfer',
        from: rec.from,
        to: this.bankAddress,
        amount: rec.amountPoa,
        memo: rec.memo,
        ...(rec.nonce != null ? { nonce: rec.nonce } : {}),
        ts: txTs
      },
      confirmedViaHistory: true
    };
    return this._confirmed(tx) ? tx : null;
  },

  _summarizeResult(result) {
    if (!result) return null;
    const pf = result.provablyFair;
    return {
      action: result.action,
      ...(result.gameId ? { gameId: result.gameId } : {}),
      ...(result.appId ? { appId: result.appId } : {}),
      won: result.won,
      rollDisplay: result.rollDisplay,
      ...(result.outcomeDisplay ? { outcomeDisplay: result.outcomeDisplay } : {}),
      wagerPoa: result.wagerPoa,
      payoutPoa: result.payoutPoa,
      sharesMinted: result.sharesMinted,
      netPayoutPoa: result.netPayoutPoa,
      reason: result.reason,
      ...(pf
        ? {
            provablyFair: {
              ...(pf.gameId ? { gameId: pf.gameId } : {}),
              seedEpochId: pf.seedEpochId,
              serverSeedHash: pf.serverSeedHash,
              clientSeed: pf.clientSeed,
              nonce: pf.nonce
            }
          }
        : {})
    };
  },

  _cacheNonce(address, next) {
    if (!address) return;
    const t = now();
    if (this._nonceCache.size >= 2000) pruneExpiredMap(this._nonceCache, 60000, t);
    setBoundedMap(this._nonceCache, address, { next, at: t }, 2000);
  },

  async buildSignedFor(wallet, { amount, memo }) {
    const cached = this._nonceCache.get(wallet.address);
    let nonce;
    if (cached && now() - cached.at < 60000) nonce = cached.next;
    else nonce = await this.client.nextNonce(wallet.address);
    const parents = await this._parents();
    const tx = buildSignedTransfer({ wallet, to: this.bankAddress, amount, memo, nonce, parents, cid: this.client.chainId });
    this._cacheNonce(wallet.address, nonce + 1);
    return tx;
  },

  async _parents() {
    const age = this._tip ? now() - this._tip.at : Infinity;
    if (age < 30_000) return this._tip.ids;
    try {
      const ids = await this.client.getTipParents();
      this._tip = { ids, at: now() };
      return ids;
    } catch (err) {
      if (this._tip && age < 120_000 && (err?.busy || err?.name === 'BusyError' || err?.timeout)) {
        return this._tip.ids;
      }
      // PoA v0.160+ (poa-cli.mjs) does not validate parents (parents: [] is canonical). When legacy
      // /api/txs is paused or busy while writes (/api/submit) are live, proceed cleanly with cached tips or [].
      const status = Number(err?.status || 0);
      const isHardAuth = status === 401 || status === 403;
      if (!isHardAuth && this.ledgerProbe?.lastChecks?.submit?.ok && (err?.busy || err?.name === 'BusyError' || err?.timeout || status >= 500 || status === 429)) {
        return this._tip?.ids || [];
      }
      throw err;
    }
  },

  _validateInbound(txEnvelope) {
    const body = txEnvelope?.body || txEnvelope;
    if (!body || typeof body !== 'object') throw bad('Transaction body must be an object');
    if (body.type !== 'transfer') throw bad(`Unsupported transaction type "${body.type}" (expected "transfer")`);
    if (!isValidPoaAddress(body.from)) throw bad('Invalid sender address');
    if (body.to !== this.bankAddress) throw bad(`Transaction recipient (${body.to}) is not the bank (${this.bankAddress})`);
    const txid = txidOf(body);
    if (txEnvelope?.id && txEnvelope.id !== txid) throw bad('Transaction ID mismatch');
    if (!verifyBody(body, body.from)) throw bad('Ed25519 signature verification failed');
    const parsed = parseDiceMemo(body.memo || '');
    if (!parsed.valid) throw bad(`Memo is not a valid DICE1 action (${parsed.reason || 'invalid'}); not broadcast`);
    try {
      if (toMicros(body.amount) <= 0n) throw new Error('x');
    } catch {
      throw bad('Amount must be positive');
    }
    return { body, txid, parsed };
  },

  /**
   * Strictly read-only pre-check (`GET /api/explorer/address/<from>`) to reject 0-POA / unfunded
   * spam keypairs BEFORE reserving `poa_dice_reservations` house coverage or writing to the vault.
   * Never posts the signed transaction to `POST /api/submit` (not even with `?dry=1`), and fails
   * open on transient explorer errors, truncated windows (>=100 txs), or non-transfer credit types
   * (e.g. mining/reward claims) so real players are never falsely rejected.
   */
  async _assertSenderCanCoverBet(body) {
    if (!body || !isValidPoaAddress(body.from) || typeof this.client?.getAddress !== 'function') return;
    let need;
    try {
      need = toMicros(body.amount);
    } catch {
      return;
    }
    if (need <= 0n) return;
    const row = await this.client.getAddress(body.from).catch(() => null);
    if (!row) return;
    const cp = BigInt(row.balanceMicros || '0');
    const txs = Array.isArray(row.txs) ? row.txs : [];
    const cap = Number(this.addressListCap || 100);
    if (cp >= need) {
      if (txs.length === 0 && Number.isInteger(Number(body.nonce)) && Number(body.nonce) !== 1) {
        throw Object.assign(
          new Error(`Invalid fresh-account nonce ${body.nonce} (expected 1); nothing was reserved or broadcast.`),
          { status: 400, code: 'INVALID_NONCE' }
        );
      }
      return;
    }
    const rawLen = Number.isInteger(row.rawCount) ? row.rawCount : txs.length;
    if (rawLen >= cap) return;
    if (txs.some((t) => t && t.type && t.type !== 'transfer')) return;
    let upperBound = cp;
    const seenIds = new Set();
    for (const t of txs) {
      if (!t || t.to !== body.from) continue;
      if (t.id) {
        const key = String(t.id).toLowerCase();
        if (seenIds.has(key)) continue;
        seenIds.add(key);
      }
      try {
        const amt = toMicros(t.amount);
        if (amt > 0n) upperBound += amt;
      } catch {
        return;
      }
    }
    if (upperBound < need) {
      throw Object.assign(
        new Error(
          `On-chain insufficient balance (${fromMicros(upperBound)} POA upper bound) for ${body.amount} POA bet; nothing was reserved or broadcast.`
        ),
        { status: 400, code: 'INSUFFICIENT_FUNDS' }
      );
    }
    if (txs.length === 0 && Number.isInteger(Number(body.nonce)) && Number(body.nonce) !== 1) {
      throw Object.assign(
        new Error(`Invalid fresh-account nonce ${body.nonce} (expected 1); nothing was reserved or broadcast.`),
        { status: 400, code: 'INVALID_NONCE' }
      );
    }
  },

  /**
   * Writer pass: directly adopt any `accepted:<txid>` claims written by standby instances so even a
   * 1,000-roll batch that scrolls past minepoa's 100-tx address window is tracked and settled in full.
   */
  async _drainStandbyAcceptedClaims() {
    if (!this.writer.canWrite()) return 0;
    let claims = [];
    try {
      claims = await this._persist.listClaims('accepted:');
    } catch (err) {
      this._tickErrors.push(`standby claims: ${err.message}`);
      return 0;
    }
    let adopted = 0;
    const sorted = [...claims].sort(
      (a, b) =>
        (a.value?.instance && a.value.instance === b.value?.instance && a.value?.submittedSeq != null && b.value?.submittedSeq != null
          ? Number(a.value.submittedSeq) - Number(b.value.submittedSeq)
          : 0) ||
        Number(a.value?.submittedAt || 0) - Number(b.value?.submittedAt || 0) ||
        (a.value?.from && a.value.from === b.value?.from && a.value?.nonce != null && b.value?.nonce != null
          ? Number(a.value.nonce) - Number(b.value.nonce)
          : 0)
    );
    for (const entry of sorted) {
      const a = entry?.value;
      if (!a || !a.txid || this.engine.processedTxids.has(a.txid) || this._isCompactedInbound(a.txid, 0)) continue;
      const existing = this.state.inbound[a.txid];
      if (existing && Number(existing.seq) > 0) continue;
      let groupId = null;
      if (a.groupId) {
        if (!this.state.groups[a.groupId] && typeof this.store.peek === 'function') {
          const g = await Promise.resolve(this.store.peek(`group:${a.groupId}`)).catch(() => null);
          if (g) {
            this.state.groups[a.groupId] = {
              count: g.count,
              address: g.address,
              resolved: 0,
              done: 0,
              wins: 0,
              losses: 0,
              netMicros: '0',
              completed: false,
              createdAt: g.createdAt || now()
            };
          }
        }
        if (this.state.groups[a.groupId]) groupId = a.groupId;
      }
      if (existing) {
        // Local standby placeholder (seq: 0) created by this same instance before acquiring the writer lease:
        // promote it in-place with an authoritative monotonic seq instead of skipping it.
        existing.seq = ++this.state.seq;
        if (existing.status === 'SUBMITTING') existing.status = 'BROADCAST';
        if (!existing.groupId && groupId) existing.groupId = groupId;
        adopted += 1;
        continue;
      }
      const action = a.action || parseDiceMemo(a.memo || '').action || null;
      this.state.inbound[a.txid] = {
        txid: a.txid,
        seq: ++this.state.seq,
        from: a.from,
        nonce: Number.isInteger(Number(a.nonce)) && Number(a.nonce) >= 1 ? Number(a.nonce) : null,
        amountPoa: a.amountPoa,
        memo: a.memo,
        action,
        seedCommit:
          action === 'BET' && a.seedCommit?.hash
            ? { epoch: a.seedCommit.epoch, hash: a.seedCommit.hash, at: a.seedCommit.at }
            : null,
        status: 'BROADCAST',
        submittedAt: Number(a.submittedAt) || now(),
        acceptedBy: 'standby',
        reserve: null,
        coverage: a.coverage?.key && a.coverage?.micros ? { key: String(a.coverage.key), micros: String(a.coverage.micros) } : null,
        groupId,
        attempts: 1,
        error: null,
        result: null,
        ledger: null
      };
      adopted += 1;
    }
    if (adopted > 0) this._save();
    return adopted;
  },

  async submitInbound(txEnvelope, { reserve = null, groupId = null, coverage = null } = {}) {
    if (!this._loaded) await this.tick().catch(() => {});
    if (!this._loaded) {
      throw Object.assign(new Error(`${this.tradingHold().reason} Not broadcast; nothing was booked.`), {
        status: 503,
        code: 'SIGNER_READ_ONLY'
      });
    }
    await this.ready();
    const { body, txid, parsed } = this._validateInbound(txEnvelope);
    const isKnownInbound = () =>
      Boolean(this.state.inbound[txid]) || this.engine.processedTxids.has(txid) || this._isCompactedInbound(txid, 0);
    if (!this.writer.canWrite()) {
      const known = isKnownInbound();
      if (this.passMode && this.writer.status === 'STANDBY') await this._observe(STANDBY_STATUS_REFRESH_MS).catch(() => {});
      else if (!known || this.writer.status === 'STANDBY') await this.tick().catch(() => {});
      if (!this.writer.canWrite()) {
        if (this.writer.status === 'STANDBY') return this._submitAsStandby({ body, txid, parsed, reserve, groupId, coverage });
        if (!known) {
          const h = this._writerRefusal();
          throw Object.assign(new Error(`${h.reason} Not broadcast; nothing was booked.`), {
            status: 503,
            code: 'SIGNER_READ_ONLY',
            retryable: true,
            txid
          });
        }
      }
    }
    if (this._waitingOnTakeover() && !isKnownInbound()) {
      await this.tick().catch(() => {});
      if (this._waitingOnTakeover()) {
        const h = this._waitingHold();
        throw Object.assign(new Error(`${h.reason} Not broadcast; nothing was booked.`), {
          status: 503,
          code: h.status,
          retryable: true,
          txid
        });
      }
    }
    if (this.ledgerProbe && !isKnownInbound()) {
      await this.ledgerProbe.maybeProbe().catch(() => {});
      const lh = this.ledgerProbe.hold();
      if (lh) throw Object.assign(new Error(`${lh.reason} Not broadcast; nothing was booked.`), { status: 503, code: LEDGER_HOLD, txid });
    }
    const hold = HOLD_ACTIONS.has(parsed.action) && !isKnownInbound() ? await this.ensureReconciled() : null;
    if (hold) {
      throw Object.assign(new Error(`${hold.reason} Not broadcast; try again shortly.`), { status: 503, code: hold.status, txid });
    }
    const existing = this.state.inbound[txid];
    if (existing && existing.status !== 'FAILED' && existing.status !== 'EXPIRED') {
      return this._inboundView(existing, { duplicate: true });
    }
    if (this.engine.processedTxids.has(txid)) {
      return { txid, status: 'BOOKED', duplicate: true, result: this.engine.processedTxids.get(txid) };
    }
    if (this._isCompactedInbound(txid, 0)) {
      const histHit = this.engine.betHistory?.find?.((b) => b.betTxid === txid) || null;
      return { txid, status: 'BOOKED', duplicate: true, compacted: true, ...(histHit ? { result: this._summarizeResult(histHit) } : {}) };
    }

    if (parsed.action === 'BET' && !coverage) {
      await this._assertSenderCanCoverBet(body);
    }

    let cov = coverage;
    if (parsed.action === 'BET' && !cov) {
      const q = this.engine.quoteGameBet({
        gameId: parsed.gameId || 'dice',
        address: body.from,
        amountPoa: body.amount,
        params: parsed.gameParams || { targetBps: parsed.targetBps, direction: parsed.direction },
        appId: parsed.appId || null
      });
      if (!q.payoutOnWinMicros) {
        throw Object.assign(new Error(q.error || 'Bet outside allowed limits'), { status: 400, code: 'BET_LIMITS', quote: q });
      }
      await this.reserveBetCoverage(txid, BigInt(q.payoutOnWinMicros));
      cov = { key: txid, micros: String(q.payoutOnWinMicros) };
    }
    if (parsed.action === 'BET' && !(await this._syncSeed())) {
      if (cov) this.releaseBetCoverage(cov.key, cov.key === txid ? null : cov.micros);
      throw Object.assign(new Error('Vault store unavailable (seed commitment); not broadcast'), {
        status: 503,
        txid,
        coverageReleased: Boolean(cov)
      });
    }
    const rec = {
      txid,
      seq: ++this.state.seq,
      from: body.from,
      nonce: Number.isInteger(Number(body.nonce)) && Number(body.nonce) >= 1 ? Number(body.nonce) : null,
      amountPoa: body.amount,
      memo: body.memo,
      bodyVerified: true,
      action: parsed.action,
      seedCommit: parsed.action === 'BET' ? this._seedCommit() : null,
      status: 'SUBMITTING',
      submittedAt: now(),
      reserve,
      coverage: cov ? { key: cov.key, micros: String(cov.micros) } : null,
      groupId,
      attempts: 0,
      error: null,
      result: null,
      ledger: null
    };
    this.state.inbound[txid] = rec;
    this._save();
    try {
      await this.flush();
    } catch (err) {
      delete this.state.inbound[txid];
      const released = this._releaseCoverage(rec);
      await this._forgetUnsent(txid);
      throw Object.assign(new Error(`Vault store unavailable; not broadcast: ${err.message}`), {
        status: 503,
        txid,
        coverageReleased: released
      });
    }

    try {
      rec.attempts += 1;
      const resp = await this.client.submitTx(body);
      if (resp && Number.isInteger(Number(resp.next_nonce))) {
        this._cacheNonce(body.from, Number(resp.next_nonce));
      }
      rec.status = 'BROADCAST';
    } catch (err) {
      this.ledgerProbe?.reportFailure('player broadcast', err);
      const seen = await this.client.getTx(txid).catch(() => undefined);
      if (seen || (seen === undefined && !err.definitive)) {
        rec.status = 'BROADCAST';
      } else {
        const errMsg = String(err.message || err);
        this._nonceCache.delete(body.from);
        this._releaseReserve(rec);
        const released = this._releaseCoverage(rec);
        this._resolveGroup(rec);
        delete this.state.inbound[txid];
        await this._forgetUnsent(txid);
        this._emit('settlement.updated', {
          direction: 'inbound',
          txid,
          status: 'FAILED',
          rawStatus: 'FAILED',
          action: rec.action,
          from: rec.from,
          amountPoa: rec.amountPoa,
          explorer: this.client.explorerTxUrl(txid),
          result: null,
          error: errMsg,
          payouts: []
        });
        throw Object.assign(new Error(`Broadcast to minepoa failed; nothing was booked: ${errMsg}`), {
          status: 502,
          txid,
          coverageReleased: released
        });
      }
    }
    this._save();
    this._emit('settlement.updated', this._inboundView(rec));
    this.kick();
    return this._inboundView(rec);
  },

  async _forgetUnsent(txid) {
    let saved = false;
    try {
      saved = this._save();
      if (saved) await this.flush();
    } catch (err) {
      if (this.logger) this.logger(`refused submit ${String(txid).slice(0, 16)}: re-save without it failed: ${err.message}`);
    }
    if (!saved) this._persist.dropPending?.();
  },

  _releaseReserve(rec) {
    if (!rec.reserve) return;
    this.engine.releaseExposure(rec.reserve.key, BigInt(rec.reserve.micros));
    rec.reserve = null;
  },

  _resolveGroup(rec) {
    if (!rec.groupId || rec.groupResolved) return;
    rec.groupResolved = true;
    const g = this.state.groups[rec.groupId];
    if (!g) return;
    g.resolved += 1;
    const r = rec.result;
    if (r && r.action === 'BET_SETTLED') {
      g.done += 1;
      if (r.won) g.wins += 1;
      else g.losses += 1;
      g.netMicros = (BigInt(g.netMicros) + (r.won ? toMicros(r.payoutPoa) : 0n) - toMicros(r.wagerPoa)).toString();
    }
    if (g.resolved >= g.count && !g.completed) {
      g.completed = true;
      this._emit('batch.completed', {
        batchId: rec.groupId,
        address: g.address,
        count: g.count,
        done: g.done,
        wins: g.wins,
        losses: g.losses,
        netPoa:
          (BigInt(g.netMicros) < 0n ? '-' : '') +
          fromMicros(BigInt(g.netMicros) < 0n ? -BigInt(g.netMicros) : BigInt(g.netMicros)),
        stoppedReason: g.done === g.count ? 'completed_all_rolls' : 'some_rolls_not_settled',
        settlement: 'chain'
      });
    } else if (r && r.action === 'BET_SETTLED') {
      this._emit('batch.progress', {
        batchId: rec.groupId,
        address: g.address,
        count: g.count,
        done: g.done,
        wins: g.wins,
        losses: g.losses
      });
    }
  },

  openGroup(groupId, { count, address }) {
    this.state.groups[groupId] = {
      count,
      address,
      resolved: 0,
      done: 0,
      wins: 0,
      losses: 0,
      netMicros: '0',
      completed: false,
      createdAt: now()
    };
    if (!this.writer.canWrite() && this.writer.status === 'STANDBY') {
      const p = Promise.resolve(this.store.claim(`group:${groupId}`, { count, address, createdAt: now() }));
      p.catch(() => {});
      this._groupClaims.set(groupId, p);
      return;
    }
    this._save();
  },

  async _submitAsStandby({ body, txid, parsed, reserve, groupId, coverage }) {
    const refuse = (msg, status, code, extra = {}) => Object.assign(new Error(msg), { status, code, txid, ...extra });
    const existing = this.state.inbound[txid];
    if (existing && existing.status !== 'FAILED' && existing.status !== 'EXPIRED') {
      return this._inboundView(existing, { duplicate: true });
    }
    if (this.engine.processedTxids.has(txid)) {
      return { txid, status: 'BOOKED', duplicate: true, result: this.engine.processedTxids.get(txid) };
    }
    if (this._isCompactedInbound(txid, 0)) {
      const histHit = this.engine.betHistory?.find?.((b) => b.betTxid === txid) || null;
      return { txid, status: 'BOOKED', duplicate: true, compacted: true, ...(histHit ? { result: this._summarizeResult(histHit) } : {}) };
    }
    if (now() - this._sharedReadAt > STANDBY_STATUS_REFRESH_MS) await this._readShared();
    if (!this._sharedFresh()) {
      const h = this._standbyHold();
      throw refuse(`${h.reason} Not broadcast; nothing was booked.`, 503, h?.status || NO_ACTIVE_LEADER);
    }
    if (this.ledgerProbe) {
      await this.ledgerProbe.maybeProbe().catch(() => {});
      const lh = this.ledgerProbe.hold();
      if (lh) throw refuse(`${lh.reason} Not broadcast; nothing was booked.`, 503, LEDGER_HOLD);
    }
    if (HOLD_ACTIONS.has(parsed.action)) {
      const hold = this.tradingHold();
      if (hold) throw refuse(`${hold.reason} Not broadcast; try again shortly.`, 503, hold.status);
    }
    let prior;
    try {
      prior = await this.store.peek(`accepted:${txid}`);
    } catch (err) {
      throw refuse(`Vault store unavailable; not broadcast: ${err.message}`, 503, 'SETTLEMENT_STORE_ERROR');
    }
    if (prior) {
      const seen = await this.client.getTx(txid).catch(() => null);
      if (seen) {
        return {
          direction: 'inbound',
          txid,
          status: 'PENDING_CONFIRMATION',
          rawStatus: 'BROADCAST',
          action: parsed.action,
          from: body.from,
          amountPoa: body.amount,
          explorer: this.client.explorerTxUrl(txid),
          duplicate: true
        };
      }
      throw refuse(
        'This signed transaction was already submitted once and is not on the ledger; it is not broadcast again. Sign a new one.',
        409,
        'ALREADY_SUBMITTED'
      );
    }
    const seed = this.shared.seed;
    if (parsed.action === 'BET' && (!seed || !seed.hash)) {
      throw refuse('The bank writer has not published its seed commitment yet; not broadcast.', 503, NO_ACTIVE_LEADER);
    }
    if (parsed.action === 'BET' && !coverage) {
      await this._assertSenderCanCoverBet(body);
    }
    let cov = coverage;
    if (parsed.action === 'BET' && !cov) {
      const q = this.engine.quoteGameBet({
        gameId: parsed.gameId || 'dice',
        address: body.from,
        amountPoa: body.amount,
        params: parsed.gameParams || { targetBps: parsed.targetBps, direction: parsed.direction },
        appId: parsed.appId || null
      });
      if (!q.payoutOnWinMicros) {
        throw Object.assign(new Error(q.error || 'Bet outside allowed limits'), { status: 400, code: 'BET_LIMITS', quote: q });
      }
      await this.reserveBetCoverage(txid, BigInt(q.payoutOnWinMicros));
      cov = { key: txid, micros: String(q.payoutOnWinMicros) };
    }
    const rec = {
      txid,
      seq: 0,
      from: body.from,
      nonce: Number.isInteger(Number(body.nonce)) && Number(body.nonce) >= 1 ? Number(body.nonce) : null,
      amountPoa: body.amount,
      memo: body.memo,
      action: parsed.action,
      bodyVerified: true,
      seedCommit: parsed.action === 'BET' ? { epoch: seed.epoch, hash: seed.hash, at: now() } : null,
      status: 'SUBMITTING',
      submittedAt: now(),
      reserve,
      coverage: cov ? { key: cov.key, micros: String(cov.micros) } : null,
      groupId,
      attempts: 0,
      error: null,
      result: null,
      ledger: null,
      acceptedBy: 'standby'
    };
    try {
      if (groupId && this._groupClaims.has(groupId)) await this._groupClaims.get(groupId);
      const res = await this.store.claim(`accepted:${txid}`, {
        v: 1,
        txid,
        from: rec.from,
        nonce: rec.nonce,
        amountPoa: rec.amountPoa,
        memo: rec.memo,
        bodyVerified: true,
        action: rec.action,
        seedCommit: rec.seedCommit,
        coverage: rec.coverage,
        groupId,
        submittedAt: rec.submittedAt,
        submittedSeq: (this._standbySubmitSeq = (this._standbySubmitSeq || 0) + 1),
        via: 'standby',
        instance: this.writer.holderId,
        writerToken: this.shared.token ?? null
      });
      if (!res.claimed) throw new Error('accepted concurrently by another request');
    } catch (err) {
      const released = cov && !String(err.message).includes('concurrently') ? this._releaseCoverage(rec) : false;
      throw refuse(`Vault store unavailable; not broadcast: ${err.message}`, 503, 'SETTLEMENT_STORE_ERROR', {
        coverageReleased: released
      });
    }
    this.state.inbound[txid] = rec;
    setBoundedMap(this._standbyLocal, txid, rec, Math.max(2000, this.maxHotInbound || 2000));
    try {
      rec.attempts += 1;
      const resp = await this.client.submitTx(body);
      if (resp && Number.isInteger(Number(resp.next_nonce))) {
        this._cacheNonce(body.from, Number(resp.next_nonce));
      }
      rec.status = 'BROADCAST';
    } catch (err) {
      this.ledgerProbe?.reportFailure('player broadcast', err);
      const seen = await this.client.getTx(txid).catch(() => undefined);
      if (seen || (seen === undefined && !err.definitive)) {
        rec.status = 'BROADCAST';
      } else {
        const errMsg = String(err.message || err);
        this._nonceCache.delete(body.from);
        this._releaseReserve(rec);
        const released = this._releaseCoverage(rec);
        delete this.state.inbound[txid];
        this._standbyLocal.delete(txid);
        await this._persist.deleteClaim(`accepted:${txid}`).catch(() => {});
        this._emit('settlement.updated', {
          direction: 'inbound',
          txid,
          status: 'FAILED',
          rawStatus: 'FAILED',
          action: rec.action,
          from: rec.from,
          amountPoa: rec.amountPoa,
          explorer: this.client.explorerTxUrl(txid),
          result: null,
          error: errMsg,
          payouts: []
        });
        throw refuse(`Broadcast to minepoa failed; nothing was booked: ${errMsg}`, 502, 'BROADCAST_FAILED', {
          coverageReleased: released
        });
      }
    }
    this._emit('settlement.updated', this._inboundView(rec));
    if (this.passMode) {
      const deadline = now() + 8000;
      const joinedInFlight = Boolean(this._tickPromise);
      await this.maybePass({ force: true, budgetMs: Math.max(250, deadline - now()) }).catch(() => {});
      // If maybePass joined an already-running pass that had already passed _drainStandbyAcceptedClaims,
      // run one immediate follow-up pass so this bet is adopted into the vault with an authoritative seq.
      const cur = this.state.inbound[txid];
      const adopted = Boolean((cur && Number(cur.seq) > 0) || this.engine.processedTxids.has(txid) || this._isCompactedInbound(txid, 0));
      if (!adopted && (joinedInFlight || !this._tickPromise)) {
        const rem = deadline - now();
        if (rem >= 250) {
          await this.maybePass({ force: true, budgetMs: rem }).catch(() => {});
        }
      }
    }
    return this._inboundView(this.state.inbound[txid] || rec, { acceptedBy: 'standby' });
  },

  _inboundView(rec, extra = {}) {
    const payouts = this._outboundForSource(rec.txid).map((o) => this._outboundView(o));
    let resolvedResult = rec.result;
    if (rec.status === 'BOOKED' && !resolvedResult) {
      const recovered = this.engine.processedTxids.get(rec.txid) || this.engine.betHistory?.find?.((b) => b.betTxid === rec.txid) || null;
      if (recovered) resolvedResult = this._summarizeResult(recovered);
    }
    const status =
      rec.status === 'BOOKED'
        ? rec.action === 'BET' && !resolvedResult && !rec.compacted
          ? 'SETTLING'
          : 'CONFIRMED'
        : rec.status === 'BROADCAST' || rec.status === 'SEEN'
          ? 'PENDING_CONFIRMATION'
          : rec.status;
    return {
      direction: 'inbound',
      txid: rec.txid,
      status,
      rawStatus: rec.status,
      action: rec.action,
      from: rec.from,
      amountPoa: rec.amountPoa,
      explorer: this.client.explorerTxUrl(rec.txid),
      result: resolvedResult,
      error: rec.error,
      payouts,
      ...extra
    };
  },

  async _confirmInbound() {
    const startMs = now();
    const retryMap = this._inboundRetry || (this._inboundRetry = new Map());
    const histTxs = this.state.bankHistory?.txs || null;
    const open = [];
    const openIds = new Set();
    let promoted = false;
    for (const rec of Object.values(this.state.inbound)) {
      if (!rec || !OPEN_IN.has(rec.status) || rec.status === 'SUBMITTING') continue;
      if (rec.status === 'BROADCAST' && histTxs) {
        const h = histTxs[String(rec.txid || '').toLowerCase()];
        if (h && h.d === 'in') {
          rec.status = 'SEEN';
          if (!rec.ledgerTs && h.ts) rec.ledgerTs = h.ts;
          if (h.f && !rec.ledger?.final) rec.ledger = { atts: Number(rec.ledger?.atts || 0), final: true };
          promoted = true;
        }
      }
      openIds.add(rec.txid);
      open.push(rec);
    }
    if (promoted) this._save();
    for (const id of retryMap.keys()) {
      if (!openIds.has(id)) retryMap.delete(id);
    }

    const seen = [];
    const freshBroadcast = [];
    const staleBroadcast = [];
    const backedOffBroadcast = [];
    let staleBackoffCount = 0;
    for (const rec of open) {
      if (rec.status === 'SEEN') {
        seen.push(rec);
      } else if (startMs - Number(rec.submittedAt || 0) > this.inboundExpireMs) {
        const rt = retryMap.get(rec.txid);
        if (rt && rt.nextCheckAt > startMs) {
          staleBackoffCount += 1;
          backedOffBroadcast.push(rec);
        } else {
          staleBroadcast.push(rec);
        }
      } else {
        freshBroadcast.push(rec);
      }
    }
    seen.sort((a, b) => a.seq - b.seq);
    freshBroadcast.sort((a, b) => a.seq - b.seq);
    staleBroadcast.sort((a, b) => (retryMap.get(a.txid)?.lastCheckAt || 0) - (retryMap.get(b.txid)?.lastCheckAt || 0) || a.seq - b.seq);
    backedOffBroadcast.sort((a, b) => (retryMap.get(a.txid)?.lastCheckAt || 0) - (retryMap.get(b.txid)?.lastCheckAt || 0) || a.seq - b.seq);

    const totalBudget = Number(this.inboundConfirmBudgetMs) > 0 ? Number(this.inboundConfirmBudgetMs) : 0;
    const staleCap = Math.max(
      0,
      Number.isFinite(Number(this.maxStaleBroadcastChecksPerTick)) ? Number(this.maxStaleBroadcastChecksPerTick) : 20
    );
    const staleBudget = Number(this.staleBroadcastBudgetMs) > 0 ? Number(this.staleBroadcastBudgetMs) : 0;
    const startedInCooldown = this._txLookupCooldownActive(startMs);
    const stats = {
      seenTotal: seen.length,
      freshBroadcastTotal: freshBroadcast.length,
      staleBroadcastTotal: staleBroadcast.length + staleBackoffCount,
      seenChecked: 0,
      fastBookedFromHistory: 0,
      freshBroadcastChecked: 0,
      staleBroadcastChecked: 0,
      staleDeferred: staleBackoffCount,
      booked: 0,
      expired: 0,
      failed: 0,
      receiptRejectedPruned: 0,
      budgetHit: false,
      staleReceiptTimedOut: false,
      txLookupRateLimited: startedInCooldown,
      txLookupCooldownUntil: startedInCooldown ? Number(this._txLookupCooldownUntil) : null,
      at: startMs
    };
    const tickState = { poascanDown: false, txLookupRateLimited: stats.txLookupRateLimited, receiptChecked: new Set() };
    const withinTotalBudget = (checkedSoFar) => !totalBudget || checkedSoFar === 0 || now() - startMs < totalBudget;
    let priorityChecked = 0;

    // Tier 0: Fast-book locally validated SEEN entries already marked final in bankHistory with
    // matching direction and exact amountMicros. Zero /api/explorer/tx/<id> calls, so finalized
    // server-submitted bets keep draining even during an active 429 cooldown or 503 head-of-line stall.
    const lookupSeen = [];
    for (const rec of seen) {
      const fastTx = this._fastFinalTxFromHistory(rec);
      if (!fastTx) {
        lookupSeen.push(rec);
        continue;
      }
      if (!withinTotalBudget(priorityChecked)) {
        stats.budgetHit = true;
        lookupSeen.push(rec);
        continue;
      }
      priorityChecked += 1;
      stats.seenChecked += 1;
      const booked = await this._book(rec, fastTx);
      if (booked === false) {
        this._lastConfirmStats = stats;
        return;
      }
      if (!OPEN_IN.has(rec.status)) this._clearSeenRetry(retryMap, rec);
      if (rec.status === 'BOOKED') {
        stats.booked += 1;
        stats.fastBookedFromHistory += 1;
      }
    }

    // Group remaining Tier 1 SEEN by sender (strict ascending seq within each sender) and
    // interleave senders round-robin so one active or busy sender cannot starve others. After
    // repeated consecutive 503 misses (default 3, persisted across cold starts), isolate a single
    // stuck txid into deferredSeenGroups so it stops head-of-line blocking newer bets by that sender.
    const headSkipThreshold = Math.max(2, Number(this.seenHeadSkipThreshold) || 3);
    const seenBySender = new Map();
    const isolatedStuckSeen = [];
    for (const rec of lookupSeen) {
      const rt = this._seenRetryState(retryMap, rec);
      if (rt.fails >= headSkipThreshold && rt.nextCheckAt > startMs) {
        isolatedStuckSeen.push([rec]);
        continue;
      }
      const k = rec.from || rec.txid;
      let list = seenBySender.get(k);
      if (!list) {
        list = [];
        seenBySender.set(k, list);
      }
      list.push(rec);
    }
    const readySeenGroups = [];
    const deferredSeenGroups = [];
    for (const group of seenBySender.values()) {
      const rt = this._seenRetryState(retryMap, group[0]);
      if (rt.nextCheckAt > startMs) deferredSeenGroups.push(group);
      else readySeenGroups.push(group);
    }
    deferredSeenGroups.push(...isolatedStuckSeen);
    if (
      this.rotateStaleOnBoot &&
      readySeenGroups.length > 8 &&
      readySeenGroups.every((g) => !(this._seenRetryState(retryMap, g[0]).lastCheckAt > 0))
    ) {
      const tok = Number(this.writer?.lease?.token || 0);
      const offset = tok > 0 ? (tok * 8) % readySeenGroups.length : 0;
      if (offset > 0) readySeenGroups.push(...readySeenGroups.splice(0, offset));
    }
    deferredSeenGroups.sort(
      (a, b) => (this._seenRetryState(retryMap, a[0]).lastCheckAt || 0) - (this._seenRetryState(retryMap, b[0]).lastCheckAt || 0) || a[0].seq - b[0].seq
    );
    const interleaveGroups = (groups) => {
      const out = [];
      let depth = 0;
      let added = true;
      while (added) {
        added = false;
        for (const g of groups) {
          if (depth < g.length) {
            out.push(g[depth]);
            added = true;
          }
        }
        depth += 1;
      }
      return out;
    };
    const readySeen = interleaveGroups(readySeenGroups);
    const deferredSeen = interleaveGroups(deferredSeenGroups);

    // Tier 1a: Ready SEEN (already observed on the ledger, not currently inside a per-tx 503 retry
    // window) — processed first so dead uncached BROADCAST bets can never starve finalized bets.
    // Note: BROADCAST -> SEEN promotion from finalized bankHistory above has already run regardless
    // of any active per-IP /api/explorer/tx/<id> rate-limit cooldown.
    const seenBlockedFrom = new Set();
    const runSeenList = async (list) => {
      for (const rec of list) {
        if (this._txLookupCooldownActive()) {
          stats.txLookupRateLimited = true;
          stats.txLookupCooldownUntil = Number(this._txLookupCooldownUntil) || null;
          return false;
        }
        if (!withinTotalBudget(priorityChecked)) {
          stats.budgetHit = true;
          return false;
        }
        if (seenBlockedFrom.has(rec.from)) continue;
        priorityChecked += 1;
        stats.seenChecked += 1;
        const outcome = await this._confirmOneInbound(rec, { stale: false, retryMap, tickState });
        if (outcome.abort) {
          this._lastConfirmStats = stats;
          return true;
        }
        if (outcome.booked) stats.booked += 1;
        if (outcome.expired) stats.expired += 1;
        if (outcome.failed) stats.failed += 1;
        if (outcome.unknown) {
          const rt = this._seenRetryState(retryMap, rec);
          if (outcome.rateLimited || rt.fails < headSkipThreshold) seenBlockedFrom.add(rec.from);
        }
        if (outcome.rateLimited) {
          stats.txLookupRateLimited = true;
          stats.txLookupCooldownUntil = Number(this._txLookupCooldownUntil) || null;
          return false;
        }
      }
      return false;
    };
    if (!stats.budgetHit && !stats.txLookupRateLimited) {
      if (await runSeenList(readySeen)) return;
    }

    // Tier 2: Fresh BROADCAST (within inboundExpireMs) — checked in seq order every pass without
    // stale backoff; inherits seenBlockedFrom only if an already-on-chain bet for that sender failed.
    const freshBlockedFrom = new Set(seenBlockedFrom);
    if (!stats.budgetHit && !stats.txLookupRateLimited) {
      for (const rec of freshBroadcast) {
        if (this._txLookupCooldownActive()) {
          stats.txLookupRateLimited = true;
          stats.txLookupCooldownUntil = Number(this._txLookupCooldownUntil) || null;
          break;
        }
        if (!withinTotalBudget(priorityChecked)) {
          stats.budgetHit = true;
          break;
        }
        if (freshBlockedFrom.has(rec.from)) continue;
        priorityChecked += 1;
        stats.freshBroadcastChecked += 1;
        const outcome = await this._confirmOneInbound(rec, { stale: false, retryMap, tickState });
        if (outcome.abort) {
          this._lastConfirmStats = stats;
          return;
        }
        if (outcome.booked) stats.booked += 1;
        if (outcome.expired) stats.expired += 1;
        if (outcome.failed) stats.failed += 1;
        if (outcome.unknown) freshBlockedFrom.add(rec.from);
        if (outcome.rateLimited) {
          stats.txLookupRateLimited = true;
          stats.txLookupCooldownUntil = Number(this._txLookupCooldownUntil) || null;
          break;
        }
      }
    }

    // Tier 1b: Deferred SEEN (previous 503 busy window still open) — retried oldest-checked-first
    // only after ready SEEN and fresh BROADCAST have had their turn within the pass budget.
    if (!stats.budgetHit && !stats.txLookupRateLimited && deferredSeen.length > 0) {
      if (await runSeenList(deferredSeen)) return;
    }

    // Tier 3: Stale BROADCAST (past inboundExpireMs) — bounded oldest-checked-first round-robin
    // with per-txid exponential backoff on unavailable lookups and no cross-tx blockedFrom.
    // On cold-started serverless instances where every stale entry is still unchecked, rotate the
    // starting offset by writer lease token so consecutive containers cover disjoint slices.
    if (!stats.budgetHit && !stats.txLookupRateLimited && staleCap > 0 && staleBroadcast.length > 0) {
      if (this.rotateStaleOnBoot && staleBroadcast.length > staleCap) {
        const allUnchecked = staleBroadcast.every((r) => !(retryMap.get(r.txid)?.lastCheckAt > 0));
        if (allUnchecked) {
          const tok = Number(this.writer?.lease?.token || 0);
          const offset = tok > 0 ? (tok * staleCap) % staleBroadcast.length : 0;
          if (offset > 0) staleBroadcast.push(...staleBroadcast.splice(0, offset));
        }
      }
      const staleStart = now();
      let checked = 0;
      for (const rec of staleBroadcast) {
        if (checked >= staleCap) break;
        if (this._txLookupCooldownActive()) {
          stats.txLookupRateLimited = true;
          stats.txLookupCooldownUntil = Number(this._txLookupCooldownUntil) || null;
          break;
        }
        if (checked > 0 && staleBudget && now() - staleStart >= staleBudget) {
          stats.budgetHit = true;
          break;
        }
        if (totalBudget && priorityChecked + checked > 0 && now() - startMs >= totalBudget) {
          stats.budgetHit = true;
          break;
        }
        checked += 1;
        stats.staleBroadcastChecked += 1;
        const outcome = await this._confirmOneInbound(rec, { stale: true, retryMap, tickState });
        if (outcome.abort) {
          this._lastConfirmStats = stats;
          return;
        }
        if (outcome.booked) stats.booked += 1;
        if (outcome.expired) stats.expired += 1;
        if (outcome.failed) stats.failed += 1;
        if (outcome.rateLimited) {
          stats.txLookupRateLimited = true;
          stats.txLookupCooldownUntil = Number(this._txLookupCooldownUntil) || null;
          break;
        }
        if (outcome.timedOut) {
          stats.staleReceiptTimedOut = true;
          break;
        }
      }
      stats.staleDeferred += staleBroadcast.length - checked;
    } else {
      stats.staleDeferred += staleBroadcast.length;
    }

    // Rotating bounded /api/receipt/<txid> sweep on open BROADCAST rows (fresh, stale, and backed-off
    // entries not already queried this pass) to retire definitively rejected bets immediately (e.g.
    // bad_nonce, too_old, edge_drained_stale) and free locked vault collateral — runs both inside an
    // active 429 cooldown and on normal passes that did not just trip an IP-wide 429 mid-pass.
    if (
      (startedInCooldown || !stats.txLookupRateLimited) &&
      !stats.budgetHit &&
      !stats.staleReceiptTimedOut &&
      typeof this.client.receiptLookup === 'function'
    ) {
      const candidates = [...freshBroadcast, ...staleBroadcast, ...backedOffBroadcast].filter(
        (r) => r.status === 'BROADCAST' && !tickState.receiptChecked.has(r.txid)
      );
      const sweepCap = staleCap > 0 ? staleCap : 20;
      if (candidates.length > sweepCap) {
        if (!Number.isInteger(this._receiptSweepCursor)) {
          const tok = this.rotateStaleOnBoot ? Number(this.writer?.lease?.token || 0) : 0;
          this._receiptSweepCursor = tok > 0 ? (tok * sweepCap) % candidates.length : 0;
        }
        const offset = this._receiptSweepCursor % candidates.length;
        if (offset > 0) candidates.push(...candidates.splice(0, offset));
        this._receiptSweepCursor = (offset + sweepCap) % candidates.length;
      }
      const sweepStart = now();
      let consecutiveUnavailable = 0;
      for (let i = 0; i < candidates.length && i < sweepCap; i++) {
        if (i > 0 && staleBudget && now() - sweepStart >= staleBudget) break;
        if (i > 0 && totalBudget && now() - startMs >= totalBudget) break;
        const rec = candidates[i];
        const meta = {};
        const verdict = await this._inboundFallback(rec, meta, tickState);
        if (verdict === 'rejected') {
          consecutiveUnavailable = 0;
          if (await this._failReceiptRejected(rec, meta.receipt, retryMap, tickState)) {
            stats.failed += 1;
            stats.receiptRejectedPruned += 1;
          }
          continue;
        }
        if (meta.timeout || meta.busy) break;
        if (verdict === 'unknown') {
          consecutiveUnavailable += 1;
          if (consecutiveUnavailable >= 3) break;
        } else {
          consecutiveUnavailable = 0;
        }
      }
    }
    this._lastConfirmStats = stats;
  },

  async _confirmOneInbound(rec, { stale, retryMap, tickState }) {
    if (this._txLookupCooldownActive()) {
      if (tickState) tickState.txLookupRateLimited = true;
      return { unknown: true, rateLimited: true };
    }
    let tx;
    try {
      tx = await this.client.getTx(rec.txid, { isolateBusy: true });
    } catch (err) {
      this._tickErrors.push(err.message);
      if (this._ledgerDown(err)) return { abort: true };
      const rateLimited = isTxLookupRateLimited(err);
      if (rateLimited) {
        this._noteTxLookupRateLimit(err);
        if (tickState) tickState.txLookupRateLimited = true;
        // Skip /api/receipt fallback on already-SEEN or stale backlog rows once the IP tx-lookup
        // quota is hit so a pass cannot stack slow receipt timeouts behind a 429 burst.
        if (rec.status === 'SEEN') return { unknown: true, rateLimited: true };
        if (stale) {
          this._bumpStaleRetry(retryMap, rec.txid);
          return { unknown: true, rateLimited: true };
        }
      }
      const meta = {};
      const verdict = await this._inboundFallback(rec, meta, tickState);
      if (verdict === 'rejected') {
        const failed = await this._failReceiptRejected(rec, meta.receipt, retryMap, tickState);
        if (failed) return { failed: true };
        if (rec.status === 'SEEN' && !rateLimited) this._bumpSeenRetry(retryMap, rec.txid, err, now(), rec);
        return { unknown: true, rateLimited };
      }
      if (verdict === 'not_found') {
        tx = null;
      } else {
        // If minepoa cannot answer for an uncached stale BROADCAST (503/timeout), check whether
        // the sender's finalized on-chain nonces mathematically prove this tx can never confirm.
        if (stale && verdict === 'unknown' && now() - rec.submittedAt > this.inboundExpireMs) {
          const proof = await this._provenSupersededByNonce(rec, tickState).catch(() => null);
          if (proof?.found) {
            rec.status = 'SEEN';
            this._save();
            return { unknown: true, timedOut: Boolean(meta.timeout) };
          }
          if (proof?.absent) {
            if (await this._safeToExpire(rec, tickState)) {
              rec.status = 'EXPIRED';
              rec.expiredVia = proof.reason;
              rec.error =
                proof.reason === 'same_nonce_finalized'
                  ? `Superseded by finalized tx ${String(proof.replacingTxid || '').slice(0, 16)} at nonce ${proof.nonce}; nothing was booked`
                  : `Sender finalized nonce exceeded ${proof.nonce} with tx absent from complete history; nothing was booked`;
              this._releaseReserve(rec);
              this._releaseCoverage(rec);
              this._resolveGroup(rec);
              retryMap.delete(rec.txid);
              this._save();
              this._emit('settlement.updated', this._inboundView(rec));
              return { expired: true };
            }
          }
        }
        const checkedAt = now();
        if (stale) {
          if (verdict === 'known') {
            retryMap.set(rec.txid, { lastCheckAt: checkedAt, nextCheckAt: 0, fails: 0 });
          } else {
            this._bumpStaleRetry(retryMap, rec.txid, checkedAt);
          }
        } else if (rec.status === 'SEEN' && !rateLimited) {
          this._bumpSeenRetry(retryMap, rec.txid, err, checkedAt, rec);
        }
        return { unknown: true, timedOut: Boolean(meta.timeout), rateLimited };
      }
    }
    if (!tx) {
      this._clearSeenRetry(retryMap, rec);
      retryMap.set(rec.txid, { lastCheckAt: now(), nextCheckAt: 0, fails: 0 });
      if (now() - rec.submittedAt > this.inboundExpireMs) {
        if (!(await this._safeToExpire(rec, tickState))) return {};
        rec.status = 'EXPIRED';
        rec.error = 'Not seen on the minepoa ledger in time; nothing was booked';
        this._releaseReserve(rec);
        this._releaseCoverage(rec);
        this._resolveGroup(rec);
        retryMap.delete(rec.txid);
        this._save();
        this._emit('settlement.updated', this._inboundView(rec));
        return { expired: true };
      }
      return {};
    }
    if (tx.invalid) {
      rec.status = 'FAILED';
      rec.error = 'minepoa marked the tx invalid; nothing was booked';
      this._releaseReserve(rec);
      this._releaseCoverage(rec);
      this._resolveGroup(rec);
      retryMap.delete(rec.txid);
      this._save();
      this._emit('settlement.updated', this._inboundView(rec));
      return {};
    }
    if (!this._confirmed(tx)) {
      const hadRetry = rec.seenLookupFails !== undefined || rec.seenNextCheckAt !== undefined;
      this._clearSeenRetry(retryMap, rec);
      rec.ledger = { atts: tx.atts, final: tx.final };
      if (hadRetry) this._save();
      if (stale) retryMap.set(rec.txid, { lastCheckAt: now(), nextCheckAt: 0, fails: 0 });
      return {};
    }
    const booked = await this._book(rec, tx);
    if (booked === false) return { abort: true };
    if (!OPEN_IN.has(rec.status)) this._clearSeenRetry(retryMap, rec);
    return { booked: rec.status === 'BOOKED' };
  },

  _ledgerDown(err) {
    // A per-tx BusyError (503 "origin busy" for an uncached txid) must not abort the entire pass
    // when the explorer read probe is healthy — even if /api/submit timeout holds trading.
    const isPerTxBusy = Boolean(err && (err.busy || err.name === 'BusyError') && String(err.scope || '').startsWith('tx:'));
    if (isPerTxBusy && this.ledgerProbe?.lastChecks?.txs?.ok) return false;
    if (this.ledgerProbe?.hold?.()) return true;
    if (err && (err.busy || err.name === 'BusyError')) return false;
    const msg = String(err?.message || err || '');
    if (/cannot answer for|-> HTTP \d{3}/.test(msg)) return false;
    return true;
  },

  async _inboundFallback(rec, meta = null, tickState = null) {
    if (typeof this.client.receiptLookup !== 'function') return 'unknown';
    if (tickState?.receiptChecked && rec?.txid) tickState.receiptChecked.add(rec.txid);
    const clientTimeout = Number(this.client.timeoutMs) || 0;
    const capTimeout = Math.max(100, Number(this.inboundFallbackTimeoutMs) || 5000);
    const timeoutMs = clientTimeout > 0 ? Math.min(clientTimeout, capTimeout) : capTimeout;
    const r = await this.client
      .receiptLookup(rec.txid, { timeoutMs })
      .catch((err) => ({ state: 'unavailable', error: err.message, timeout: Boolean(err?.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(String(err?.message))) }));
    if (meta && r) {
      meta.timeout = Boolean(r.timeout) || Boolean(r.error && /timeout|timed out|aborted/i.test(String(r.error)));
      meta.busy = Boolean(r.busy);
      meta.receipt = r.receipt || null;
    }
    if (r.state === 'rejected') return 'rejected';
    if (r.state === 'unknown') return 'not_found';
    if (r.state === 'known') return 'known';
    if (r.error && isLedgerBusy(r.error)) this._tickErrors.push(r.error);
    else if (r.error && this.logger) this.logger(`inbound ${String(rec.txid).slice(0, 16)}: receipt gave no verdict: ${r.error}`);
    return 'unknown';
  },

  async _safeToExpire(rec, tickState = null) {
    const ix = this.indexer;
    if (!ix || typeof ix.lookupTx !== 'function') return true;
    if (tickState && tickState.poascanDown) return true;
    try {
      const timeoutMs = Math.max(100, Number(this.inboundFallbackTimeoutMs) || 5000);
      const look = await ix.lookupTx(rec.txid, { retries: 1, timeoutMs });
      if (look && look.found) {
        if (this.logger) {
          this.logger(`inbound ${String(rec.txid).slice(0, 16)}: minepoa does not know it but ${ix.name || 'POAScan'} does; not expired`);
        }
        return false;
      }
    } catch (err) {
      // no definite answer from the index: minepoa's definite not-found stands; avoid hammering a downed index within the same tick
      if (tickState && (err?.status === 429 || Number(err?.status) >= 500 || isLedgerBusy(err))) {
        tickState.poascanDown = true;
      }
    }
    return true;
  },

  /**
   * Mathematically prove a stale BROADCAST tx with a known signed sender `nonce` can never land
   * without relying on uncached 503 `/api/explorer/tx/<missing>` lookups:
   *   1. Exact same-nonce finalized replacement (safe even when sender history is capped).
   *   2. Higher finalized nonce (`next_nonce > rec.nonce`) when sender's address page is uncapped
   *      (`rawCount < addressListCap`) and `rec.txid` is absent.
   * Returns `{ found: true }` if `rec.txid` actually appears on the sender's address page,
   * `{ absent: true, reason, ... }` if provably superseded, or `null` when inconclusive.
   */
  async _provenSupersededByNonce(rec, tickState = null) {
    const recNonce = Number(rec?.nonce);
    if (!rec || rec.status !== 'BROADCAST' || !Number.isInteger(recNonce) || recNonce < 1) return null;
    if (!rec.from || typeof this.client?.getAddress !== 'function') return null;
    const idLower = String(rec.txid || '').toLowerCase();
    if (this.state.bankHistory?.txs?.[idLower] || this.engine.processedTxids.has(rec.txid)) {
      return { found: true };
    }
    const st = tickState || {};
    if (!st.senderRows) st.senderRows = new Map();
    if (!st.txNonces) st.txNonces = new Map();
    let row;
    if (st.senderRows.has(rec.from)) {
      row = st.senderRows.get(rec.from);
    } else {
      if (st.senderRows.size >= 3) return null; // bound per-tick explorer address lookups
      row = await this.client.getAddress(rec.from).catch(() => null);
      st.senderRows.set(rec.from, row);
    }
    if (!row || !Array.isArray(row.txs)) return null;
    if (row.txs.some((t) => t && t.id && String(t.id).toLowerCase() === idLower)) {
      return { found: true };
    }
    const rawCount = Number.isInteger(row.rawCount) ? row.rawCount : row.txs.length;
    const uncapped = rawCount < Number(this.addressListCap || 100);
    const sentFinal = row.txs
      .filter((t) => t && t.id && t.from === rec.from && t.final)
      .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0) || Number(b.height ?? 0) - Number(a.height ?? 0));
    if (!sentFinal.length) return null;

    let lookups = 0;
    let maxFinalNonce = 0;
    let maxNextNonce = 0;
    for (const s of sentFinal) {
      let info = st.txNonces.get(s.id);
      if (info === undefined) {
        if (lookups >= 8) break;
        lookups += 1;
        let txNonce = null;
        let nextNonce = null;
        const full = typeof this.client.getTx === 'function' ? await this.client.getTx(s.id, { isolateBusy: true }).catch(() => null) : null;
        if (full && Number.isInteger(Number(full.body?.nonce))) txNonce = Number(full.body.nonce);
        if (txNonce === null && typeof this.client.receiptLookup === 'function') {
          const capTimeout = Math.max(100, Number(this.inboundFallbackTimeoutMs) || 5000);
          const rl = await this.client.receiptLookup(s.id, { timeoutMs: capTimeout }).catch(() => null);
          if (rl?.state === 'known' && Number.isInteger(Number(rl.receipt?.next_nonce))) {
            nextNonce = Number(rl.receipt.next_nonce);
          }
        }
        info = { txNonce, nextNonce };
        st.txNonces.set(s.id, info);
      }
      if (info.txNonce !== null) {
        if (info.txNonce === recNonce && String(s.id).toLowerCase() !== idLower) {
          return { absent: true, reason: 'same_nonce_finalized', replacingTxid: s.id, nonce: recNonce };
        }
        if (info.txNonce > maxFinalNonce) maxFinalNonce = info.txNonce;
      }
      if (info.nextNonce !== null && info.nextNonce > maxNextNonce) {
        maxNextNonce = info.nextNonce;
      }
      if (uncapped && (maxFinalNonce > recNonce || maxNextNonce > recNonce)) {
        return {
          absent: true,
          reason: 'higher_nonce_uncapped',
          nonce: recNonce,
          nextNonce: Math.max(maxNextNonce, maxFinalNonce + 1)
        };
      }
    }
    return null;
  },

  /**
   * Operator stale-BROADCAST inspection & cleanup (dry-run by default: confirm=false).
   * Always checks bankHistory, processedTxids, live explorer, receipt, sender nonce proof,
   * and POAScan. Never expires any tx found on-chain (promotes those to SEEN instead).
   * Unproven 503/timeout entries are skipped unless allowUnproven=true AND age >= 24 hours.
   */
  async cleanupStaleInbound({
    minAgeMinutes = 60,
    limit = 100,
    txids = null,
    allowUnproven = false,
    confirm = false,
    note = ''
  } = {}) {
    const minMin = Number(minAgeMinutes);
    if (!Number.isFinite(minMin) || minMin < 1) throw bad('minAgeMinutes must be a positive number');
    const maxItems = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    const filterSet = Array.isArray(txids)
      ? new Set(
          txids
            .map((x) => String(x || '').trim().toLowerCase())
            .filter((x) => {
              if (!/^[0-9a-f]{64}$/.test(x)) throw bad(`invalid txid in filter: ${x.slice(0, 20)}`);
              return true;
            })
        )
      : null;
    await this.ready();
    if (!this.writer.canWrite()) await this._observe().catch(() => {});

    const nowMs = now();
    const minAgeMs = minMin * 60 * 1000;
    const unprovenFloorMs = Math.max(minAgeMs, 24 * 60 * 60 * 1000);
    const cleanNote = String(note || '').trim().slice(0, 200) || null;
    const histTxs = this.state.bankHistory?.txs || {};
    const candidates = Object.values(this.state.inbound)
      .filter((r) => {
        if (!r || r.status !== 'BROADCAST') return false;
        if (filterSet && !filterSet.has(String(r.txid || '').toLowerCase())) return false;
        return nowMs - Number(r.submittedAt || 0) >= minAgeMs;
      })
      .sort((a, b) => Number(a.submittedAt || 0) - Number(b.submittedAt || 0) || a.seq - b.seq)
      .slice(0, maxItems);

    const tickState = { poascanDown: false, senderRows: new Map(), txNonces: new Map() };
    const classified = [];
    for (const rec of candidates) {
      const idLower = String(rec.txid).toLowerCase();
      const ageMs = Math.max(0, nowMs - Number(rec.submittedAt || 0));
      let verdict = 'unproven_busy';
      let reason = 'minepoa did not give a definite answer';
      if (histTxs[idLower] || this.engine.processedTxids.has(rec.txid)) {
        verdict = 'on_ledger';
        reason = 'present in bank history or processedTxids';
      } else {
        let tx;
        let lookupFailed = false;
        try {
          tx = await this.client.getTx(rec.txid, { isolateBusy: true });
        } catch {
          lookupFailed = true;
        }
        if (!lookupFailed) {
          if (tx && !tx.invalid) {
            verdict = 'on_ledger';
            reason = 'found on minepoa explorer';
          } else if (tx && tx.invalid) {
            verdict = 'proven_absent';
            reason = 'marked invalid by minepoa explorer';
          } else if (!(await this._safeToExpire(rec, tickState))) {
            verdict = 'on_ledger';
            reason = 'listed by independent index (POAScan)';
          } else {
            verdict = 'proven_absent';
            reason = 'explorer_not_found';
          }
        } else {
          const fbMeta = {};
          const fb = await this._inboundFallback(rec, fbMeta, tickState);
          if (fb === 'known') {
            verdict = 'on_ledger';
            reason = 'known to minepoa receipt endpoint';
          } else if (fb === 'rejected') {
            if (rec.status === 'SEEN' || !(await this._safeToExpire(rec, tickState))) {
              verdict = 'on_ledger';
              reason = rec.status === 'SEEN' ? 'already observed on bank ledger' : 'listed by independent index (POAScan)';
            } else {
              const code = fbMeta.receipt?.code ? `:${String(fbMeta.receipt.code).slice(0, 48)}` : '';
              verdict = 'proven_absent';
              reason = `receipt_rejected${code}`;
            }
          } else if (fb === 'not_found') {
            if (!(await this._safeToExpire(rec, tickState))) {
              verdict = 'on_ledger';
              reason = 'listed by independent index (POAScan)';
            } else {
              verdict = 'proven_absent';
              reason = 'receipt_not_found';
            }
          } else {
            const proof = await this._provenSupersededByNonce(rec, tickState).catch(() => null);
            if (proof?.found) {
              verdict = 'on_ledger';
              reason = 'listed on sender address page';
            } else if (proof?.absent) {
              if (!(await this._safeToExpire(rec, tickState))) {
                verdict = 'on_ledger';
                reason = 'listed by independent index (POAScan)';
              } else {
                verdict = 'proven_absent';
                reason = proof.reason;
              }
            } else if (!(await this._safeToExpire(rec, tickState))) {
              verdict = 'on_ledger';
              reason = 'listed by independent index (POAScan)';
            }
          }
        }
      }
      const eligibleToExpire =
        verdict === 'proven_absent' || (verdict === 'unproven_busy' && allowUnproven === true && ageMs >= unprovenFloorMs);
      classified.push({
        txid: rec.txid,
        from: rec.from,
        amountPoa: rec.amountPoa,
        nonce: rec.nonce ?? null,
        ageMinutes: Math.round(ageMs / 60000),
        coverageMicros: rec.coverage?.micros ? String(rec.coverage.micros) : '0',
        verdict,
        reason,
        eligibleToExpire
      });
    }

    const counts = {
      scanned: classified.length,
      provenAbsent: classified.filter((x) => x.verdict === 'proven_absent').length,
      unprovenBusy: classified.filter((x) => x.verdict === 'unproven_busy').length,
      onLedger: classified.filter((x) => x.verdict === 'on_ledger').length,
      eligibleToExpire: classified.filter((x) => x.eligibleToExpire).length
    };
    const potentialCoverageMicros = classified
      .filter((x) => x.eligibleToExpire)
      .reduce((sum, x) => sum + BigInt(x.coverageMicros || '0'), 0n);

    if (!confirm) {
      return {
        mode: 'preview',
        minAgeMinutes: minMin,
        allowUnproven: Boolean(allowUnproven),
        unprovenMinAgeHours: Math.round(unprovenFloorMs / (60 * 60 * 1000)),
        counts,
        wouldFreeCoveragePoa: fromMicros(potentialCoverageMicros),
        items: classified
      };
    }

    if (!this.writer.canWrite()) {
      throw bad('This instance is not the active bank writer; run inbound cleanup on the leader.', 503);
    }
    await this.writer.assertLeader();
    let expired = 0;
    let promoted = 0;
    let freedCoverageMicros = 0n;
    const retryMap = this._inboundRetry || (this._inboundRetry = new Map());
    for (const item of classified) {
      const rec = this.state.inbound[item.txid];
      if (!rec || rec.status !== 'BROADCAST') continue;
      if (item.verdict === 'on_ledger') {
        rec.status = 'SEEN';
        promoted += 1;
        continue;
      }
      if (!item.eligibleToExpire) continue;
      freedCoverageMicros += BigInt(item.coverageMicros || '0');
      rec.status = 'EXPIRED';
      rec.expiredBy = 'admin-cleanup';
      rec.expiredVia = item.verdict === 'proven_absent' ? item.reason : 'admin_unproven_override';
      rec.expiredAt = now();
      if (cleanNote) rec.expiredNote = cleanNote;
      rec.error =
        item.verdict === 'proven_absent'
          ? `Expired by operator cleanup (${item.reason}); nothing was booked`
          : `Expired by operator cleanup (unproven busy after >=${Math.round(unprovenFloorMs / 3600000)}h${cleanNote ? `: ${cleanNote}` : ''}); nothing was booked`;
      this._releaseReserve(rec);
      this._releaseCoverage(rec);
      this._resolveGroup(rec);
      retryMap.delete(rec.txid);
      this._emit('settlement.updated', this._inboundView(rec));
      expired += 1;
    }
    if (expired > 0 || promoted > 0) {
      this._save();
      await this.flush();
    }
    return {
      mode: 'confirm',
      minAgeMinutes: minMin,
      allowUnproven: Boolean(allowUnproven),
      note: cleanNote,
      counts,
      expired,
      promotedToSeen: promoted,
      freedCoveragePoa: fromMicros(freedCoverageMicros),
      items: classified
    };
  },

  async _syncSeed() {
    const epoch = this.engine.seedManager.epochId;
    if (this._seedSyncedEpoch === epoch && this._seedSyncedSeed === this.engine.seedManager.currentSeed) return true;
    let res;
    try {
      res = await this._persist.claim(`seed:${epoch}`, this.engine.seedRecord());
    } catch (err) {
      this._tickErrors.push(`store claim (seed): ${err.message}`);
      return false;
    }
    if (!res.claimed && this.engine.adoptSeedRecord(res.value)) {
      if (this.logger) this.logger(`adopted committed seed for epoch ${epoch} from the shared store`);
      this._save();
    }
    this._seedSyncedEpoch = epoch;
    this._seedSyncedSeed = this.engine.seedManager.currentSeed;
    return true;
  },

  async _claimBetTicket(rec, b) {
    const parsed = parseDiceMemo(b.memo || '');
    if (!parsed.valid || parsed.action !== 'BET') return undefined;
    if (!(await this._syncSeed())) return null;
    const mine = this.engine.prepareBetTicket({
      betTxid: rec.txid,
      address: b.from,
      clientSeed: parsed.clientSeed,
      targetBps: parsed.targetBps,
      direction: parsed.direction,
      gameId: parsed.gameId || 'dice',
      gameParams: parsed.gameParams || null
    });
    try {
      const res = await this._persist.claim(`bet:${rec.txid}`, mine);
      if (!res.claimed && res.value && res.value.rollBps !== mine.rollBps && this.logger) {
        this.logger(`bet ${rec.txid.slice(0, 16)} already settled by another instance; adopting its roll ${res.value.rollDisplay}`);
      }
      return res.value;
    } catch (err) {
      this._tickErrors.push(`store claim (bet): ${err.message}`);
      return null;
    }
  },

  _markNeedsReview(rec, tx, { reviewReason = null, error }) {
    rec.status = 'NEEDS_REVIEW';
    if (tx) rec.ledger = { atts: tx.atts, final: tx.final };
    if (reviewReason) rec.reviewReason = reviewReason;
    rec.error = error;
    this._releaseReserve(rec);
    this._releaseCoverage(rec);
    this._resolveGroup(rec);
    this._save();
    this._emit('settlement.updated', this._inboundView(rec));
  },

  async _book(rec, tx) {
    const b = tx.body && tx.body.from ? tx.body : { from: tx.from, to: tx.to, amount: tx.amount, memo: tx.memo, ts: tx.ts, type: 'transfer' };
    const mismatch =
      (b.type && b.type !== 'transfer') ||
      b.to !== this.bankAddress ||
      (rec.from && b.from !== rec.from) ||
      (rec.amountPoa && toMicros(b.amount) !== toMicros(rec.amountPoa)) ||
      (rec.memo !== undefined && rec.memo !== null && String(b.memo || '') !== String(rec.memo));
    if (mismatch) {
      rec.status = 'FAILED';
      rec.error = 'Ledger copy of the tx does not match what was submitted; not booked';
      this._releaseReserve(rec);
      this._releaseCoverage(rec);
      this._resolveGroup(rec);
      this._save();
      return;
    }

    const predates = Boolean(this.state.createdAt && Number(b.ts || 0) < this.state.createdAt);
    const replay = rec.discoveredBy === 'ledger-scan' && (predates || this._outflowRefs().has(rec.txid.slice(0, 16)));
    if (replay && rec.action === 'BET' && !this.engine.processedTxids.has(rec.txid)) {
      this._markNeedsReview(rec, tx, {
        error:
          'Bet predates this vault state (state was lost); not re-rolled. It is settled from its on-chain payout if one exists, otherwise it stays in review.'
      });
      return;
    }
    if (rec.action === 'BET' && rec.discoveredBy === 'ledger-scan' && !this.engine.processedTxids.has(rec.txid)) {
      if (this._preBinding(rec.txid, b.ts)) {
        this._markNeedsReview(rec, tx, {
          reviewReason: 'LEDGER_ONLY_BET',
          error:
            "Bet found only on the ledger and older than this vault store's binding: not rolled and not paid. Listed in the audit for operator review."
        });
        return;
      }
    }
    if (
      rec.action === 'BET' &&
      rec.seedCommit &&
      !this.engine.processedTxids.has(rec.txid) &&
      rec.seedCommit.hash !== this.engine.seedManager.currentSeedHash
    ) {
      this._markNeedsReview(rec, tx, {
        reviewReason: 'SEED_COMMITMENT_CHANGED',
        error: 'The server seed changed since this bet was accepted; it is not re-rolled with a different seed. Operator review.'
      });
      return;
    }
    // Non-terminal hold: keep rec.reserve intact while open!
    if (this.tradingHold() && !replay && HOLD_ACTIONS.has(rec.action) && !this.engine.processedTxids.has(rec.txid)) {
      rec.ledger = { atts: tx.atts, final: tx.final };
      rec.heldBy = this.tradingHold()?.status || this.reconcile.status;
      return true;
    }
    let result;
    if (!this.engine.processedTxids.has(rec.txid) && rec.action === 'BET' && !rec.coverage) {
      const parsedBet = parseDiceMemo(b.memo || '');
      const q = parsedBet.valid
        ? this.engine.quoteGameBet({
            gameId: parsedBet.gameId || 'dice',
            address: b.from,
            amountPoa: b.amount,
            params: parsedBet.gameParams || { targetBps: parsedBet.targetBps, direction: parsedBet.direction },
            appId: parsedBet.appId || null
          })
        : null;
      if (q && q.valid) {
        const cov = await this.betCoverage(BigInt(q.payoutOnWinMicros), { reserveKey: rec.txid });
        if (cov.unknown) {
          rec.ledger = { atts: tx.atts, final: tx.final };
          rec.heldBy = cov.code;
          rec.error = `Held: ${cov.reason}`;
          return true;
        }
        if (!cov.ok) {
          result = this.engine.queueRefund({
            sourceTxid: rec.txid,
            to: b.from,
            amountPoa: b.amount,
            reason: `bank cannot cover worst-case payout ${q.payoutOnWinPoa} POA`,
            full: true,
            ts: b.ts || Math.floor(now() / 1000)
          });
          this.watcher.flushOutboundQueueSync?.();
        } else {
          rec.coverage = { key: rec.txid, micros: String(q.payoutOnWinMicros) };
        }
      }
    }
    if (result) {
      // refunded above
    } else if (this.engine.processedTxids.has(rec.txid)) {
      result = this.engine.processedTxids.get(rec.txid);
    } else {
      const ticket = await this._claimBetTicket(rec, b);
      if (ticket === null) return false; // non-terminal: keep rec.reserve intact!
      if (
        ticket &&
        rec.seedCommit &&
        ticket.serverSeedHash &&
        ticket.serverSeedHash !== rec.seedCommit.hash &&
        !this.engine.processedTxids.has(rec.txid)
      ) {
        this._markNeedsReview(rec, tx, {
          reviewReason: 'SEED_COMMITMENT_CHANGED',
          error: 'The stored settlement ticket uses a different server seed than the one committed for this bet; not rolled. Operator review.'
        });
        return;
      }
      this._releaseReserve(rec);
      if (this.engine.processedTxids.has(rec.txid)) {
        result = this.engine.processedTxids.get(rec.txid);
      } else {
        if (ticket) this.engine.settlementTickets.set(rec.txid, ticket);
        try {
          result = this.watcher.executeMemoAction({
            txid: rec.txid,
            from: b.from,
            to: b.to,
            amountPoa: b.amount,
            memo: b.memo || '',
            ts: b.ts || Math.floor(now() / 1000),
            playerSig: b.sig || null
          });
        } finally {
          this.engine.settlementTickets.delete(rec.txid);
        }
      }
    }
    if (!result) {
      result = this.engine.processedTxids.get(rec.txid) || this.engine.betHistory?.find?.((x) => x.betTxid === rec.txid) || null;
    }
    if (!result && rec.action === 'BET') {
      this._tickErrors.push(`book ${rec.txid.slice(0, 12)}: settlement produced no result; leaving open for retry`);
      return false;
    }
    const summarizedResult = this._summarizeResult(result);
    this._releaseReserve(rec);
    delete rec.seenLookupFails;
    delete rec.seenLastCheckAt;
    delete rec.seenNextCheckAt;
    rec.result = summarizedResult;
    rec.status = 'BOOKED';
    rec.bookedAt = now();
    if (!rec.ledgerTs && Number(b.ts || tx?.ts || 0) > 0) rec.ledgerTs = Number(b.ts || tx.ts);
    rec.ledger = { atts: tx.atts, final: tx.final };
    if (rec.action === 'BET') this._invalidatePlayTime();
    this._resolveGroup(rec);
    this._save();
    this._releaseCoverage(rec);
    this._emit('settlement.updated', this._inboundView(rec));
  },

  _seedCommit() {
    return { epoch: this.engine.seedManager.epochId, hash: this.engine.seedManager.currentSeedHash, at: now() };
  },

  async _acceptedClaim(t, memo) {
    if (typeof this.store.peek !== 'function') return null;
    const a = await this.store.peek(`accepted:${t.id}`);
    if (!a || a.txid !== t.id || a.from !== t.from || String(a.memo) !== String(memo) || toMicros(a.amountPoa) !== toMicros(t.amount)) {
      return null;
    }
    const fields = { acceptedBy: 'standby', submittedAt: Number(a.submittedAt) || now(), ...(a.bodyVerified ? { bodyVerified: true } : {}) };
    if (a.action === 'BET' && a.seedCommit && a.seedCommit.hash) {
      fields.seedCommit = { epoch: a.seedCommit.epoch, hash: a.seedCommit.hash, at: a.seedCommit.at };
    }
    if (a.coverage && a.coverage.key && a.coverage.micros) {
      fields.coverage = { key: String(a.coverage.key), micros: String(a.coverage.micros) };
    }
    if (a.groupId) {
      if (!this.state.groups[a.groupId]) {
        const g = await this.store.peek(`group:${a.groupId}`);
        if (g) {
          this.state.groups[a.groupId] = {
            count: g.count,
            address: g.address,
            resolved: 0,
            done: 0,
            wins: 0,
            losses: 0,
            netMicros: '0',
            completed: false,
            createdAt: g.createdAt || now()
          };
        }
      }
      if (this.state.groups[a.groupId]) fields.groupId = a.groupId;
    }
    return fields;
  }
};
