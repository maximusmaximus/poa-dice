// @ts-nocheck
/**
 * settlement/ledger-scanner.mjs — Bank explorer scanning, incremental POAScan backfill
 * (including missed inbound DICE1: discovery), and trusted balance fallback.
 */
import { fromMicros, isProtocolMemo, parseDiceMemo, toMicros } from '../crypto-poa.mjs';
import { isLedgerBusy } from '../ledger-probe.mjs';
import { bankHistoryOf, bankHistoryTotals, mergeBankTxs, poascanHistoryProblem } from '../bank-history.mjs';
import { bad, now } from './constants.mjs';

export const ledgerScannerMethods = {
  async _scanBank() {
    let row;
    try {
      row = await this.client.getAddress(this.bankAddress);
    } catch (err) {
      this._tickErrors.push(err.message);
      let trusted = isLedgerBusy(err) ? this._trustedRow() : null;
      if (!trusted && isLedgerBusy(err)) {
        trusted = await this._trustedRowViaLiveAccount();
      }
      if (trusted) {
        this._lastRow = trusted;
        this._lastRowAt = now();
        this._balanceRow = trusted;
        this.ledgerIndexComplete = true;
        return trusted;
      }
      this._lastRow = null;
      return null;
    }
    let recent = null;
    try {
      recent = await this.client.getRecentTransfers(200);
    } catch {
      recent = null;
    }

    const byId = new Map();
    for (const t of row.txs || []) {
      if (!t || !t.id || t.type !== 'transfer') continue;
      const prev = byId.get(t.id);
      if (!prev) {
        byId.set(t.id, { ...t });
      } else {
        byId.set(t.id, {
          ...prev,
          final: Boolean(prev.final || t.final),
          atts: Math.max(Number(prev.atts || 0), Number(t.atts || 0)),
          memo: prev.memoKnown ? prev.memo : t.memoKnown ? t.memo : prev.memo || t.memo,
          memoKnown: Boolean(prev.memoKnown || t.memoKnown)
        });
      }
    }
    if (recent) {
      for (const r of recent.values()) {
        if (r.to !== this.bankAddress && r.from !== this.bankAddress) continue;
        const prev = byId.get(r.id) || {};
        byId.set(r.id, { ...r, ...prev, memo: r.memo, memoKnown: true, final: prev.final || r.final });
      }
    }
    const txs = [...byId.values()].sort((x, y) => (x.height ?? 0) - (y.height ?? 0) || (x.ts || 0) - (y.ts || 0));

    let outIndexComplete = true;
    let inIndexComplete = true;
    for (const t of txs) {
      if (t.to === this.bankAddress && t.from !== this.bankAddress) {
        const existingIn = this.state.inbound[t.id];
        if (existingIn) {
          const needsSeq = !(Number(existingIn.seq) > 0);
          if (needsSeq || existingIn.status === 'BROADCAST' || (existingIn.status === 'SEEN' && t.final && !existingIn.ledger?.final)) {
            // Observed on the bank's ledger feed: lift into the fast SEEN confirmation tier
            // while keeping submitted from/amount/memo/discoveredBy untouched for _book() verification.
            if (needsSeq) existingIn.seq = ++this.state.seq;
            if (existingIn.status === 'BROADCAST' || existingIn.status === 'SUBMITTING') existingIn.status = 'SEEN';
            if (!existingIn.ledgerTs && t.ts) existingIn.ledgerTs = t.ts;
            existingIn.ledger = {
              atts: Math.max(Number(existingIn.ledger?.atts || 0), Number(t.atts || 0)),
              final: Boolean(existingIn.ledger?.final || t.final)
            };
            this._save();
          }
          continue;
        }
        if (this.engine.processedTxids.has(t.id)) continue;
        if (this._isCompactedInbound(t.id, t.ts)) continue;
        let memo = t.memoKnown ? String(t.memo || '') : undefined;
        if (memo === undefined) {
          try {
            memo = await this.client.getMemo(t.id);
          } catch (err) {
            this._tickErrors.push(`memo ${t.id.slice(0, 12)}: ${err.message}`);
            // Missing an inbound transfer memo must NOT mark the outgoing payout index incomplete
            // (which would freeze every queued outbound win payout behind one busy inbound txid).
            inIndexComplete = false;
            continue;
          }
        }
        if (memo === null || !isProtocolMemo(memo)) continue;
        let accepted = null;
        try {
          accepted = await this._acceptedClaim(t, memo);
        } catch (err) {
          this._tickErrors.push(`acceptance ${t.id.slice(0, 12)}: ${err.message}`);
          continue;
        }
        this.state.inbound[t.id] = {
          txid: t.id,
          seq: ++this.state.seq,
          from: t.from,
          amountPoa: t.amount,
          memo,
          action: parseDiceMemo(memo).action || null,
          seedCommit: parseDiceMemo(memo).action === 'BET' ? this._seedCommit() : null,
          status: 'SEEN',
          submittedAt: now(),
          ledgerTs: t.ts || null,
          discoveredBy: 'ledger-scan',
          reserve: null,
          groupId: null,
          attempts: 0,
          error: null,
          result: null,
          ledger: null
        };
        if (accepted) Object.assign(this.state.inbound[t.id], accepted);
        this._save();
      } else if (t.from === this.bankAddress) {
        if (this.state.ledgerOut[t.id]) {
          if (t.final && !this.state.ledgerOut[t.id].final) {
            this.state.ledgerOut[t.id].final = true;
            this._save();
          }
          continue;
        }
        let memo = t.memoKnown ? String(t.memo || '') : undefined;
        if (memo === undefined) {
          try {
            memo = await this.client.getMemo(t.id);
          } catch (err) {
            this._tickErrors.push(`memo ${t.id.slice(0, 12)}: ${err.message}`);
            outIndexComplete = false;
            continue;
          }
        }
        if (memo === null) {
          outIndexComplete = false;
          continue;
        }
        const m = /:ord=([0-9a-f]{12})/.exec(String(memo));
        this.state.ledgerOut[t.id] = {
          ord: m ? m[1] : null,
          to: t.to,
          amountPoa: t.amount,
          memo: String(memo).slice(0, 200),
          final: Boolean(t.final),
          ts: t.ts || null
        };
        this._save();
      }
    }

    const rawListed = Number.isInteger(row.rawCount) ? row.rawCount : (row.txs || []).length;
    const history = await this._syncBankHistory(row.txs || [], txs, { rawListed });
    const uniqueListed = history.uniqueCount;
    const duplicatesDropped = Math.max(0, rawListed - uniqueListed);
    if (!history.complete) outIndexComplete = false;
    this.inboundIndexComplete = inIndexComplete && history.complete;
    this.ledgerIndexComplete = outIndexComplete;

    let checkpointMicros = null;
    try {
      checkpointMicros = toMicros(row.balance || '0');
    } catch {
      checkpointMicros = null;
    }
    const hist = bankHistoryOf(this.state);
    let totals = bankHistoryTotals(hist);
    const recentOutCutoffSec = Math.floor(now() / 1000) - 300;
    const hasRecentOutbound = Object.values(hist.txs || {}).some(
      (e) => e && e.d === 'out' && (!e.f || Number(e.ts || 0) >= recentOutCutoffSec)
    );
    const preDrift = checkpointMicros === null ? 0n : checkpointMicros - (totals.finalIn - totals.outAll);
    // Best-effort surplus drift reconciliation: if checkpointBalance exceeds recorded finalIn-outAll
    // (e.g. an inbound transfer scrolled past minepoa's 100-row cap during a duplicate burst while
    // newer rows still overlapped), run a full POAScan backfill respecting historyBackfillEveryMs.
    // Never drops hist.complete on POAScan error because a surplus cannot cause a solvency shortfall.
    if (
      history.complete &&
      rawListed >= this.addressListCap &&
      preDrift > 0n &&
      !hasRecentOutbound &&
      this.writer?.canWrite?.() &&
      this.indexer &&
      typeof this.indexer.addressTxs === 'function'
    ) {
      const driftRes = await this._backfillBankHistory(hist, row.txs || [], {
        wasComplete: false,
        hotBefore: new Set(),
        bestEffort: true,
        reasonTag: 'checkpoint-drift'
      });
      if (driftRes.ok) {
        if (this._backfillDirtied || driftRes.added > 0) {
          this._backfillDirtied = false;
          this._save();
        }
        totals = bankHistoryTotals(hist);
      }
    }
    const listed = totals.ids;
    const finalIn = totals.finalIn;
    const outAll = totals.outAll;
    const est1 = finalIn - outAll;
    const est2 = checkpointMicros === null ? null : checkpointMicros - outAll;
    const effective = est2 === null ? est1 : est1 > est2 ? est1 : est2;
    const driftMicros = checkpointMicros === null ? null : checkpointMicros - est1;
    const driftPoa =
      driftMicros === null
        ? null
        : (driftMicros < 0n ? '-' : '') + fromMicros(driftMicros < 0n ? -driftMicros : driftMicros);
    if (this._historyStatus) this._historyStatus.checkpointDriftPoa = driftPoa;
    row.effectiveMicros = effective;
    row.listedIds = listed;
    row.historyComplete = history.complete;
    row.historyReason = history.reason;
    this.lastBankBalance = {
      balance: fromMicros(effective < 0n ? 0n : effective),
      checkpointBalance: row.balance,
      checkpointHeight: row.checkpoint == null ? null : Number(row.checkpoint),
      ledgerFinalInPoa: fromMicros(finalIn),
      ledgerOutPoa: fromMicros(outAll),
      checkpointDriftPoa: driftPoa,
      source: est2 !== null && est2 >= est1 ? 'checkpoint-minus-outbound' : 'ledger-history-final',
      historyTxs: totals.count,
      minepoaListed: rawListed,
      minepoaUniqueListed: uniqueListed,
      minepoaDuplicatesDropped: duplicatesDropped,
      historyComplete: history.complete,
      ...(history.complete ? {} : { historyProblem: history.reason }),
      at: now()
    };
    this._lastRow = outIndexComplete ? row : null;
    this._lastRowAt = now();
    this._balanceRow = row;
    if (outIndexComplete) {
      if (
        (!Number.isInteger(row.nextNonce) || row.nextNonce <= 0) &&
        this.client?.useAccountApi &&
        typeof this.client.getAccount === 'function'
      ) {
        const acct = await this.client.getAccount(this.bankAddress, { timeoutMs: 2500 }).catch(() => null);
        if (acct && Number.isInteger(acct.nextNonce) && acct.nextNonce > 0) row.nextNonce = acct.nextNonce;
      }
      this._noteTrustedRow(row, txs);
    }
    return row;
  },

  async _syncBankHistory(listing, txs, { rawListed = null } = {}) {
    const hist = bankHistoryOf(this.state);
    const before = new Set(Object.keys(hist.txs));
    for (const id of hist.recentCompactedIds || []) before.add(id);
    const hotBefore = new Set(Object.keys(hist.txs));
    const rawCount = Number.isInteger(rawListed) ? rawListed : listing.length;
    const uniqueIds = new Set();
    for (const t of listing || []) if (t && t.id) uniqueIds.add(String(t.id).toLowerCase());
    const uniqueCount = uniqueIds.size || (listing || []).length;
    // Cap detection MUST use the raw row count returned by minepoa (not deduplicated count),
    // because 100 rows containing 43 unique txids is still truncated at minepoa's 100-row cap.
    const capped = rawCount >= this.addressListCap;
    const overlap = listing.some((t) => t && t.id && before.has(String(t.id).toLowerCase()));
    const wasComplete = hist.complete;
    const merged = mergeBankTxs(hist, txs, this.bankAddress, 'minepoa');
    let complete = false;
    let reason = null;
    let via = null;
    if (merged.conflicts.length) {
      reason = `minepoa lists transfer(s) ${merged.conflicts.map((id) => id.slice(0, 16)).join(', ')} with a different amount or direction than the recorded bank history`;
    } else if (!capped) {
      complete = true;
      via = 'minepoa-full-list';
    } else if (hist.complete && overlap) {
      complete = true;
      via = hist.completeVia;
    } else {
      const r = await this._backfillBankHistory(hist, listing, { wasComplete, hotBefore });
      complete = r.ok;
      reason = r.reason;
      via = 'poascan';
    }
    let dirty = merged.added > 0 || merged.changed > 0 || Boolean(this._backfillDirtied);
    this._backfillDirtied = false;
    if (complete && (!hist.complete || hist.completeVia !== via)) {
      hist.complete = true;
      hist.completeAt = now();
      hist.completeVia = via;
      dirty = true;
    } else if (!complete && hist.complete) {
      hist.complete = false;
      dirty = true;
    }
    if (dirty) this._save();
    if (wasComplete !== complete && this.logger) {
      this.logger(
        `bank history: ${complete ? `complete (${via}, ${bankHistoryTotals(hist).count} txs)` : `NOT complete: ${reason}`}`
      );
    }
    this._historyStatus = {
      complete,
      reason,
      via: complete ? via : null,
      minepoaListed: rawCount,
      minepoaUniqueListed: uniqueCount,
      minepoaDuplicatesDropped: Math.max(0, rawCount - uniqueCount),
      capped,
      at: now()
    };
    return { complete, reason, rawCount, uniqueCount };
  },

  _isCompactedInbound(txid, ts, priorCompactedIds = null) {
    if (!txid) return false;
    const recentIn = this.state.compacted?.recentInboundIds;
    if (Array.isArray(recentIn) && recentIn.includes(txid)) return true;
    const histCompacted = this.state.bankHistory?.recentCompactedIds;
    if (Array.isArray(histCompacted) && histCompacted.includes(txid)) return true;
    if (priorCompactedIds && priorCompactedIds.has(txid)) return true;
    const throughTs = Number(this.state.compacted?.inboundThroughTs || 0);
    if (throughTs > 0 && Number(ts || 0) > 0 && Number(ts) < throughTs) return true;
    return false;
  },

  async _backfillBankHistory(
    hist = bankHistoryOf(this.state),
    listing = [],
    { wasComplete = false, hotBefore = new Set(), bestEffort = false, reasonTag = null } = {}
  ) {
    const isBestEffort = Boolean(bestEffort || reasonTag === 'checkpoint-drift');
    const ix = this.indexer;
    const st = this._historyBackfill;
    const recordFailure = (msg) => {
      st.reason = msg;
      if (!isBestEffort) {
        this._tickErrors.push(`bank history: ${msg}`);
      } else if (this.logger) {
        this.logger(`bank history (best-effort${reasonTag ? `, ${reasonTag}` : ''}): ${msg}`);
      }
      return { ok: false, reason: msg };
    };
    if (!ix || typeof ix.addressTxs !== 'function') {
      st.reason = `minepoa lists only the bank's newest ${this.addressListCap} transfers and no independent index (POAScan) is configured to read the older ones`;
      return { ok: false, reason: st.reason };
    }
    if (st.at && now() - st.at < this.historyBackfillEveryMs) {
      return { ok: false, reason: st.reason || 'waiting to read the bank history from POAScan again' };
    }
    st.at = now();
    const src = ix.name || 'POAScan';
    let rows;
    try {
      const canStopIncrementally = Boolean(wasComplete && hotBefore.size > 0);
      rows = await ix.addressTxs(this.bankAddress, {
        stopWhen: canStopIncrementally
          ? (pageRows) => pageRows.some((r) => r && r.id && hotBefore.has(String(r.id).toLowerCase()))
          : null
      });
    } catch (err) {
      return recordFailure(
        `${src} could not supply the bank's full history (${String(err?.message || err).slice(0, 120)}); transfers older than minepoa's newest ${this.addressListCap} cannot be verified`
      );
    }
    const problem = poascanHistoryProblem(rows, listing, this.bankAddress);
    if (problem) {
      return recordFailure(`${src} bank history not usable: ${problem}`);
    }
    const finalRows = rows.filter((t) => t && t.final);
    const ownMismatch = [];
    const ownOut = new Map();
    for (const o of Object.values(this.state.outbound)) {
      if (o.txid) ownOut.set(o.txid, o.amountPoa);
      for (const x of o.superseded || []) if (x.txid && x.amountPoa) ownOut.set(x.txid, o.amountPoa);
    }
    for (const [id, o] of Object.entries(this.state.ledgerOut || {})) if (!ownOut.has(id)) ownOut.set(id, o.amountPoa);
    for (const t of finalRows) {
      let mine = null;
      let dir = null;
      if (ownOut.has(t.id)) [mine, dir] = [ownOut.get(t.id), 'out'];
      else if (this.state.inbound[t.id]) [mine, dir] = [this.state.inbound[t.id].amountPoa, 'in'];
      if (mine === null || mine === undefined) continue;
      const theirs = t.to === this.bankAddress ? 'in' : t.from === this.bankAddress ? 'out' : null;
      let same = theirs === dir;
      try {
        same = same && toMicros(mine) === toMicros(t.amount || '0');
      } catch {
        same = false;
      }
      if (!same) ownMismatch.push(t.id);
    }
    if (ownMismatch.length) {
      return recordFailure(
        `${src} and this vault's own records disagree on transfer(s) ${ownMismatch.map((id) => id.slice(0, 16)).join(', ')} (amount or direction)`
      );
    }

    // Snapshot compaction guardsets BEFORE resetting hist.checkpoint on a full genesis-to-tip read,
    // so historical LP_ADD / BET txs already processed & compacted are NEVER re-booked as new inbound.
    const priorCompactedIds = new Set(hist.recentCompactedIds || []);

    // If a full genesis-to-tip read ran while older txs were compacted into hist.checkpoint,
    // reset checkpoint first so full finalRows are never double-counted against folded totals.
    if (!rows.partial && Number(hist.checkpoint?.count || 0) > 0) {
      const unfinalizedOnly = {};
      for (const [id, e] of Object.entries(hist.txs || {})) {
        if (!e.f) unfinalizedOnly[id] = e;
      }
      hist.txs = unfinalizedOnly;
      hist.checkpoint = { finalInMicros: '0', outAllMicros: '0', count: 0 };
      hist.recentCompactedIds = [];
    }

    const merged = mergeBankTxs(hist, finalRows, this.bankAddress, 'poascan');
    if (merged.conflicts.length) {
      return recordFailure(
        `${src} and minepoa disagree on transfer(s) ${merged.conflicts.map((id) => id.slice(0, 16)).join(', ')} (amount or direction)`
      );
    }

    // Index both missed bank outflows (ledgerOut) AND missed finalized inbound DICE1: transfers (oldest-first)
    const chronological = [...finalRows].sort(
      (a, b) => (a.checkpointHeight ?? 0) - (b.checkpointHeight ?? 0) || (a.ts || 0) - (b.ts || 0)
    );
    for (const t of chronological) {
      if (t.from === this.bankAddress && t.to !== this.bankAddress) {
        if (this.state.ledgerOut[t.id] || t.memo === null || t.memo === undefined) continue;
        const m = /:ord=([0-9a-f]{12})/.exec(String(t.memo));
        this.state.ledgerOut[t.id] = {
          ord: m ? m[1] : null,
          to: t.to,
          amountPoa: t.amount,
          memo: String(t.memo).slice(0, 200),
          final: true,
          ts: t.ts || null,
          via: 'poascan'
        };
        this._backfillDirtied = true;
      } else if (t.to === this.bankAddress && t.from !== this.bankAddress) {
        const existingIn = this.state.inbound[t.id];
        if (existingIn) {
          if (existingIn.status === 'BROADCAST') {
            existingIn.status = 'SEEN';
            if (!existingIn.ledgerTs && t.ts) existingIn.ledgerTs = t.ts;
            existingIn.ledger = {
              atts: Math.max(Number(existingIn.ledger?.atts || 0), Number(t.atts || 5)),
              final: true
            };
            this._backfillDirtied = true;
          }
          continue;
        }
        if (this.engine.processedTxids.has(t.id)) continue;
        if (this._isCompactedInbound(t.id, t.ts, priorCompactedIds)) continue;
        let memo = t.memo !== undefined && t.memo !== null ? String(t.memo) : undefined;
        if (memo === undefined) {
          try {
            memo = await this.client.getMemo(t.id);
          } catch {
            memo = undefined;
          }
        }
        if (!memo || !isProtocolMemo(memo)) continue;
        const accepted = await this._acceptedClaim(t, memo).catch(() => null);
        this.state.inbound[t.id] = {
          txid: t.id,
          seq: ++this.state.seq,
          from: t.from,
          amountPoa: t.amount,
          memo,
          action: parseDiceMemo(memo).action || null,
          seedCommit: parseDiceMemo(memo).action === 'BET' ? this._seedCommit() : null,
          status: 'SEEN',
          submittedAt: now(),
          ledgerTs: t.ts || null,
          discoveredBy: 'ledger-scan',
          via: 'poascan',
          reserve: null,
          groupId: null,
          attempts: 0,
          error: null,
          result: null,
          ledger: { atts: Number(t.atts || 5), final: true }
        };
        if (accepted) Object.assign(this.state.inbound[t.id], accepted);
        this._backfillDirtied = true;
      }
    }

    st.reason = null;
    st.okAt = now();
    st.added = merged.added;
    if (this.logger) {
      this.logger(`bank history: backfilled ${merged.added} older transfer(s) from ${src} (${rows.length} listed there)`);
    }
    return { ok: true, reason: null, added: merged.added, changed: merged.changed, listed: rows.length };
  },

  /**
   * Operator-triggered POAScan history backfill (bypasses historyBackfillEveryMs cooldown).
   * Pass `full: true` to force a genesis-to-tip scan (e.g. to close a checkpoint surplus drift).
   */
  async forceBackfillBankHistory({ full = false } = {}) {
    if (!this.indexer || typeof this.indexer.addressTxs !== 'function') {
      throw bad('No independent indexer (POAScan) is configured on this server.', 503);
    }
    if (!this.writer.canWrite()) {
      throw bad('This instance is not the active bank writer; run history backfill on the leader.', 503);
    }
    await this.writer.assertLeader();
    const row = await this.client.getAddress(this.bankAddress);
    const hist = bankHistoryOf(this.state);
    const before = bankHistoryTotals(hist);
    const hotBefore = new Set(Object.keys(hist.txs));
    const prevAt = this._historyBackfill.at;
    this._historyBackfill.at = 0; // bypass cooldown for explicit admin invocation
    const res = await this._backfillBankHistory(hist, row.txs || [], {
      wasComplete: !full && Boolean(hist.complete),
      hotBefore: full ? new Set() : hotBefore
    });
    if (!res.ok) {
      if (!this._historyBackfill.at) this._historyBackfill.at = prevAt;
      throw bad(res.reason || 'POAScan backfill failed', 502);
    }
    if (!hist.complete) {
      hist.complete = true;
      hist.completeAt = now();
      hist.completeVia = 'poascan';
    }
    this._backfillDirtied = false;
    this._save();
    await this.flush();
    const after = bankHistoryTotals(hist);
    let driftPoa = null;
    try {
      const cp = toMicros(row.balance || '0');
      const d = cp - (after.finalIn - after.outAll);
      driftPoa = (d < 0n ? '-' : '') + fromMicros(d < 0n ? -d : d);
    } catch {
      driftPoa = null;
    }
    return {
      full: Boolean(full),
      added: Number(res.added || 0),
      changed: Number(res.changed || 0),
      indexedRows: Number(res.listed || 0),
      beforeCount: before.count,
      afterCount: after.count,
      checkpointBalancePoa: row.balance,
      ledgerBalancePoa: fromMicros(after.finalIn - after.outAll),
      checkpointDriftPoa: driftPoa,
      complete: Boolean(hist.complete)
    };
  },

  bankHistoryView() {
    const hist = bankHistoryOf(this.state);
    const totals = bankHistoryTotals(hist);
    const st = this._historyStatus;
    return {
      complete: Boolean(st ? st.complete : hist.complete),
      txs: totals.count,
      hotTxs: Object.keys(hist.txs).length,
      checkpointedTxs: Number(hist.checkpoint?.count || 0),
      via: hist.completeVia || null,
      completeAt: hist.completeAt ? new Date(hist.completeAt).toISOString() : null,
      minepoaListed: st?.minepoaListed ?? null,
      minepoaUniqueListed: st?.minepoaUniqueListed ?? null,
      minepoaDuplicatesDropped: st?.minepoaDuplicatesDropped ?? 0,
      minepoaCap: this.addressListCap,
      checkpointDriftPoa: st?.checkpointDriftPoa ?? null,
      problem: st && !st.complete ? st.reason : null,
      lastPoascanBackfillAt: this._historyBackfill.okAt ? new Date(this._historyBackfill.okAt).toISOString() : null
    };
  },

  _noteTrustedRow(row, txs) {
    const outIds = txs.filter((t) => t.from === this.bankAddress && t.to !== this.bankAddress).map((t) => t.id);
    const prev = this.state.trustedBank;
    const eff = String(row.effectiveMicros);
    const verifiedNextNonce =
      Number.isInteger(row.nextNonce) && row.nextNonce > 0
        ? row.nextNonce
        : prev && Number.isInteger(prev.verifiedNextNonce) && (prev.listedOutIds || []).length === outIds.length
          ? prev.verifiedNextNonce
          : null;
    const changed =
      !prev ||
      prev.effectiveMicros !== eff ||
      (prev.listedOutIds || []).length !== outIds.length ||
      (verifiedNextNonce !== null && prev.verifiedNextNonce !== verifiedNextNonce);
    if (!changed && now() - Number(prev.at || 0) < 60000) return;
    this.state.trustedBank = {
      effectiveMicros: eff,
      listedOutIds: outIds,
      checkpointBalance: row.balance ?? null,
      checkpoint: row.checkpoint ?? null,
      ...(verifiedNextNonce !== null ? { verifiedNextNonce } : {}),
      at: now()
    };
    this._save();
  },

  _expectedAnchoredNonce(src = this.state) {
    const tb = src?.trustedBank;
    if (Number.isInteger(tb?.verifiedNextNonce) && tb.verifiedNextNonce > 0) return tb.verifiedNextNonce;
    // Bootstrap bridge for an existing durable state saved before verifiedNextNonce was persisted:
    // require a complete verified bank history and derive expected next_nonce strictly from
    // ledger-confirmed (non-receipt-only) outbound payouts with no higher in-flight nonce.
    const hist = bankHistoryOf(src || this.state);
    if (!hist?.complete || !tb?.effectiveMicros) return null;
    let maxConfirmed = 0;
    let maxInFlight = 0;
    for (const o of Object.values(src?.outbound || {})) {
      if (!o || !Number.isInteger(o.nonce) || o.nonce <= 0) continue;
      if (o.status === 'CONFIRMED' && o.confirmedVia !== 'receipt') {
        if (o.nonce > maxConfirmed) maxConfirmed = o.nonce;
      } else if (o.status === 'SENT' || o.status === 'SIGNED') {
        if (o.nonce > maxInFlight) maxInFlight = o.nonce;
      }
    }
    if (maxConfirmed <= 0 || maxInFlight > maxConfirmed) return null;
    return maxConfirmed + 1;
  },

  /**
   * Cryptographically fail-closed verification against live minepoa /api/account when both
   * /api/explorer/address and POAScan are 503 busy: succeeds ONLY when live `next_nonce`
   * exactly equals our last verified bank next_nonce (proving zero new bank outflows on-chain)
   * AND live spendable balance is >= our last verified effective balance.
   */
  async _verifyNonceAnchoredAccount(src = null) {
    if (!this.client?.useAccountApi || typeof this.client.getAccount !== 'function') return null;
    const stateObj = src || this.state;
    const tb = stateObj?.trustedBank;
    if (!tb || !tb.effectiveMicros) return null;
    const hist = bankHistoryOf(stateObj);
    if (!hist?.complete) return null;
    const rawAge = now() - Number(tb.at || 0);
    const maxAge = Number(this.trustedNonceMaxAgeMs) || 6 * 60 * 60 * 1000;
    if (!(rawAge >= -5000 && rawAge <= maxAge)) return null;
    const expectedNonce = this._expectedAnchoredNonce(stateObj);
    if (!Number.isInteger(expectedNonce) || expectedNonce <= 0) return null;
    let eff;
    try {
      eff = BigInt(tb.effectiveMicros);
    } catch {
      return null;
    }
    const acct = await this.client.getAccount(this.bankAddress, { timeoutMs: 3500 }).catch(() => null);
    if (!acct || /stale/i.test(String(acct.source || '')) || !Number.isInteger(acct.nextNonce) || acct.nextNonce !== expectedNonce) return null;
    let liveSpendableMicros;
    try {
      liveSpendableMicros = toMicros(acct.spendable || acct.balance || '0');
    } catch {
      return null;
    }
    if (liveSpendableMicros < eff) return null;
    return { acct, tb, effectiveMicros: eff, liveSpendableMicros, ageMs: Math.max(0, rawAge) };
  },

  async _trustedRowViaLiveAccount() {
    const anchored = await this._verifyNonceAnchoredAccount(this.state);
    if (!anchored) return null;
    const { acct, tb, effectiveMicros, ageMs } = anchored;
    const listedIds = new Set(tb.listedOutIds || []);
    const hist = bankHistoryOf(this.state);
    for (const id of Object.keys(hist.txs)) listedIds.add(id);
    for (const id of hist.recentCompactedIds || []) listedIds.add(id);
    const cpHeight = acct.asOf && typeof acct.asOf === 'object' && acct.asOf.height != null ? Number(acct.asOf.height) : tb.checkpoint;
    const row = {
      address: this.bankAddress,
      balance: acct.spendable || acct.balance || tb.checkpointBalance,
      liveBalance: acct.balance,
      liveSpendable: acct.spendable,
      nextNonce: acct.nextNonce,
      checkpoint: cpHeight,
      txs: [],
      effectiveMicros,
      listedIds,
      fromTrusted: true,
      nonceAnchored: true,
      trustedAt: Number(tb.at),
      historyComplete: true
    };
    this.lastBankBalance = {
      ...(this.lastBankBalance || {}),
      balance: fromMicros(effectiveMicros < 0n ? 0n : effectiveMicros),
      checkpointBalance: row.balance,
      checkpointHeight: cpHeight == null ? null : Number(cpHeight),
      source: 'live-account-nonce-anchored',
      trustedAt: new Date(Number(tb.at)).toISOString(),
      trustedAgeMs: ageMs,
      at: now()
    };
    return row;
  },

  _trustedRow() {
    const tb = this.state.trustedBank;
    if (!tb || !tb.effectiveMicros) return null;
    const rawAge = now() - Number(tb.at || 0);
    if (!(rawAge >= -5000 && rawAge <= this.trustedBalanceMaxAgeMs)) return null;
    const age = Math.max(0, rawAge);
    let eff;
    try {
      eff = BigInt(tb.effectiveMicros);
    } catch {
      return null;
    }
    const listedIds = new Set(tb.listedOutIds || []);
    const hist = bankHistoryOf(this.state);
    for (const id of Object.keys(hist.txs)) listedIds.add(id);
    for (const id of hist.recentCompactedIds || []) listedIds.add(id);
    const row = {
      address: this.bankAddress,
      balance: tb.checkpointBalance,
      checkpoint: tb.checkpoint,
      txs: [],
      effectiveMicros: eff,
      listedIds,
      fromTrusted: true,
      trustedAt: Number(tb.at),
      historyComplete: true
    };
    this.lastBankBalance = {
      ...(this.lastBankBalance || {}),
      balance: fromMicros(eff < 0n ? 0n : eff),
      source: 'last-trusted-read',
      trustedAt: new Date(Number(tb.at)).toISOString(),
      trustedAgeMs: age,
      at: now()
    };
    return row;
  },

  _scanBankReadOnly() {
    return this._scanBank();
  },

  async lookupLedger(txid) {
    if (!/^[0-9a-f]{64}$/.test(String(txid))) return null;
    const tx = await this.client.getTx(txid).catch(() => undefined);
    if (tx === undefined) return { txid, status: 'UNKNOWN', rawStatus: 'LEDGER_UNREACHABLE', note: 'minepoa did not answer; try again' };
    if (!tx || tx.to !== this.bankAddress) return null;
    const memo = String(tx.memo || '');
    this.kick();
    return {
      direction: 'inbound',
      txid,
      status: isProtocolMemo(memo) ? (tx.final ? 'CONFIRMED_ON_LEDGER_BOOKING' : 'PENDING_CONFIRMATION') : 'NOT_A_DICE_ACTION',
      rawStatus: 'LEDGER_ONLY',
      from: tx.from,
      amountPoa: tx.amount,
      memo,
      ledger: { atts: tx.atts, final: tx.final },
      explorer: this.client.explorerTxUrl(txid),
      note: isProtocolMemo(memo)
        ? 'Found on the minepoa ledger. The vault books it on its next scan (idempotent by txid).'
        : 'Transfer to the bank without a DICE1/GAME1 memo; not a game action.'
    };
  }
};
