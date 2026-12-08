// @ts-nocheck
/**
 * One ledger decision for the header, the CHAIN DOWN banner, the betting-paused banner, vault holds, and NAV.
 * A live probe (anything but UNAVAILABLE) wins over a failed explorer read, so those four cannot disagree.
 */
const HOLD_STATUSES = new Set([
  'HOLD',
  'READ_ONLY',
  'NO_ACTIVE_LEADER',
  'RECONCILING',
  'SOLVENCY_HOLD',
  'FOREIGN_OUTFLOW_HOLD',
  'LEADER_WAITING',
  'LEADER_WAITING_ON_MINEPOA'
]);

export function ledgerUiState({
  probeStatus = null,
  trading = null,
  chainOk = null,
  navPoa = null,
  hasChain = true,
  readOnly = false,
  reconcileStatus = null,
  checks = null
} = {}) {
  const probeDown = probeStatus === 'UNAVAILABLE' || trading === 'PAUSED_LEDGER_UNAVAILABLE';
  const probeLive = probeStatus != null && !probeDown;
  const explorerDown = !probeLive && probeStatus == null && chainOk === false;
  const down = Boolean(probeDown || explorerDown);
  const holdCode =
    !down && (readOnly || (trading && HOLD_STATUSES.has(trading)) || (reconcileStatus && HOLD_STATUSES.has(reconcileStatus)))
      ? readOnly
        ? 'READ_ONLY'
        : trading && HOLD_STATUSES.has(trading)
          ? trading
          : reconcileStatus
      : null;
  const vaultHold = Boolean(holdCode);
  const degraded = Boolean(!down && !vaultHold && probeStatus === 'DEGRADED');
  const readsOk = checks?.txs && typeof checks.txs.ok === 'boolean' ? checks.txs.ok : null;
  const writesOk = checks?.submit && typeof checks.submit.ok === 'boolean' ? checks.submit.ok : null;
  const writesOnlyDown = Boolean(readsOk === true && writesOk === false);
  let header;
  if (down) header = 'CHAIN DOWN';
  else if (vaultHold) header = holdCode === 'READ_ONLY' ? 'READ-ONLY' : 'VAULT HOLD';
  else if (degraded) header = 'CHAIN SLOW';
  else if (hasChain === false) header = 'LIVE';
  else header = 'CHAIN LIVE';
  let message = null;
  if (down && writesOnlyDown) {
    message = "Betting is paused: explorer reads are live, but minepoa.com isn't accepting new transactions (/api/submit) right now. It resumes automatically.";
  } else if (down && probeDown) {
    message = "Betting is paused: the PoA ledger isn't accepting transactions right now. It resumes automatically.";
  } else if (down) {
    message = 'minepoa.com chain is unavailable (CHAIN DOWN), so rolls are paused';
  } else if (degraded && writesOnlyDown) {
    message = 'PoA ledger writes are slow right now (/api/submit busy); explorer reads are live. New bets and payouts may take longer.';
  } else if (degraded) {
    message = 'PoA ledger is responding slowly right now; confirmations and new bets may take longer.';
  }
  return {
    up: !down,
    header,
    chainDown: down,
    degraded,
    bettingPaused: down,
    ledgerPaused: Boolean(probeDown),
    probeLive,
    vaultHold,
    holdCode,
    readsOk,
    writesOk,
    writesOnlyDown,
    message,
    navPoa
  };
}
