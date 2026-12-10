/**
 * Average play time, from the vault's own server-side timestamps (milliseconds, server clock).
 *
 * A play is one dice bet, timed from when this server accepted the signed bet for broadcast
 * (inbound record `submittedAt`) until it is fully settled:
 *   - a loss: when the bet was booked and settled (inbound `bookedAt`);
 *   - a win:  when the bank's payout for that bet was confirmed on the ledger (outbound `confirmedAt`).
 * A win whose payout is not confirmed yet is still in play and is not counted.
 *
 * Left out, because their timestamps do not describe a real play:
 *   - bets this server never accepted itself (found only by a ledger scan, no acceptance record):
 *     their `submittedAt` is the time they were discovered, not submitted;
 *   - bets booked by recovery from an on-chain payout (`recovered`), and wins whose payout was
 *     matched or recovered from the ledger after the fact, or re-paid: their confirmation time is
 *     when the books were repaired, not when the payout landed.
 *
 * The headline figures (avgPlaySeconds, plays, avgWinSeconds, avgLossSeconds) cover the `windowSize`
 * (default 20) most recently completed plays lasting at most `maxPlayMs` (default 24 hours), ordered
 * by completion time (loss: bookedAt; win: payout confirmedAt), so multi-day backlog catch-up plays
 * settling after a long outage stop distorting the live figure. The same figures over every eligible
 * play (including backlog catch-ups) remain under `allTime`, with `backlogExcluded` reporting how
 * many exceeded `maxPlayMs`.
 */
export const PLAY_TIME_WINDOW = 20;
export const MAX_PLAY_TIME_MS = 24 * 60 * 60 * 1000;

const RESOLVED_REP_STATUS = new Set(['CONFIRMED', 'PAID', 'COMPLETED', 'DISMISSED']);

export function computePlayTimes(
  inbound = {},
  outbound = {},
  { windowSize = PLAY_TIME_WINDOW, maxPlayMs = MAX_PLAY_TIME_MS } = {}
) {
  const outList = Object.values(outbound || {}).filter(Boolean);
  const byId = new Map();
  const byReplacedId = new Map();
  for (const o of outList) {
    if (o.orderId) byId.set(o.orderId, o);
    for (const ref of [o.repaymentOf, o.originalOrderId, o.replacesOrderId]) {
      if (!ref || ref === o.orderId) continue;
      const prev = byReplacedId.get(ref);
      if (!prev || (o.status === 'CONFIRMED' && prev.status !== 'CONFIRMED')) byReplacedId.set(ref, o);
    }
  }
  const payoutBySource = new Map();
  for (const o of outList) {
    if (o.kind !== 'BET_WIN_PAYOUT' || !o.sourceTxid) continue;
    // One win has one payout order; keep the confirmed one if there were ever two.
    const prev = payoutBySource.get(o.sourceTxid);
    if (!prev || (o.status === 'CONFIRMED' && prev.status !== 'CONFIRMED')) payoutBySource.set(o.sourceTxid, o);
  }
  const resolveReplacement = (p) => {
    if (!p || p.status === 'CONFIRMED') return p;
    const rep = p.repayment;
    for (const ref of [rep?.replacementOrderId, rep?.newOrderId, rep?.orderId !== p.orderId ? rep?.orderId : null]) {
      if (!ref) continue;
      const cand = byId.get(ref);
      if (cand && cand.status === 'CONFIRMED') return cand;
    }
    const rev = p.orderId ? byReplacedId.get(p.orderId) : null;
    if (rev && rev.status === 'CONFIRMED') return rev;
    return p;
  };
  const capMs = maxPlayMs === null ? 0 : Number.isFinite(Number(maxPlayMs)) && Number(maxPlayMs) > 0 ? Number(maxPlayMs) : MAX_PLAY_TIME_MS;
  const allDone = []; // { ms, end, won, seq }
  const done = []; // eligible plays within capMs for the live rolling window
  let pendingWins = 0;
  let excluded = 0;
  let backlogExcluded = 0;
  let lastAt = 0;
  let lastMs = null;
  for (const r of Object.values(inbound || {})) {
    if (!r || r.action !== 'BET' || r.status !== 'BOOKED') continue;
    const res = r.result;
    if (!res || res.action !== 'BET_SETTLED') continue; // refunded / not a played roll
    const start = Number(r.submittedAt);
    if (!Number.isFinite(start) || start <= 0) {
      excluded += 1;
      continue;
    }
    if (r.recovered || (r.discoveredBy === 'ledger-scan' && !r.acceptedBy)) {
      excluded += 1;
      continue;
    }
    let end;
    if (res.won) {
      const rawP = payoutBySource.get(r.txid);
      const p = resolveReplacement(rawP);
      if (p && (p.status === 'DISMISSED' || (p.status === 'REJECTED' && RESOLVED_REP_STATUS.has(String(p.repayment?.status || '').toUpperCase())))) {
        excluded += 1;
        continue;
      }
      if (!p || p.status !== 'CONFIRMED') {
        pendingWins += 1;
        continue;
      }
      if (p !== rawP || p.matchedFromLedger || p.recoveredFromLedger || p.repay) {
        excluded += 1;
        continue;
      }
      end = Number(p.confirmedAt);
    } else {
      end = Number(r.bookedAt);
    }
    if (!Number.isFinite(end) || end < start) {
      excluded += 1;
      continue;
    }
    const ms = end - start;
    const entry = { ms, end, won: Boolean(res.won), seq: Number(r.seq) || 0 };
    allDone.push(entry);
    if (capMs > 0 && ms > capMs) {
      backlogExcluded += 1;
      continue;
    }
    done.push(entry);
    if (end > lastAt || (end === lastAt && lastMs === null)) {
      lastAt = end;
      lastMs = ms;
    }
  }
  // Most recently completed first (ties: later bet first).
  done.sort((a, b) => b.end - a.end || b.seq - a.seq);
  const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  const secs = (ms) => (ms === null ? null : Math.round(ms / 100) / 10);
  const figures = (list) => {
    const win = list.filter((p) => p.won).map((p) => p.ms);
    const loss = list.filter((p) => !p.won).map((p) => p.ms);
    return {
      avgPlaySeconds: secs(avg(list.map((p) => p.ms))),
      plays: list.length,
      wins: win.length,
      losses: loss.length,
      avgWinSeconds: secs(avg(win)),
      avgLossSeconds: secs(avg(loss))
    };
  };
  const size = Number.isInteger(windowSize) && windowSize > 0 ? windowSize : PLAY_TIME_WINDOW;
  return {
    window: `last-${size}`,
    windowSize: size,
    maxPlaySeconds: capMs > 0 ? secs(capMs) : null,
    ...figures(done.slice(0, size)),
    allTime: { window: 'all-time', ...figures(allDone) },
    lastPlaySeconds: secs(lastMs),
    lastPlayAt: lastAt ? new Date(lastAt).toISOString() : null,
    winsAwaitingPayout: pendingWins,
    excluded,
    backlogExcluded,
    measuredFrom: 'bet accepted by this server (submittedAt)',
    measuredTo: 'loss: bet settled (bookedAt); win: payout confirmed on the ledger (confirmedAt)'
  };
}
