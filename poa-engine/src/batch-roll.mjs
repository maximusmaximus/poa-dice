// @ts-nocheck
/**
 * batch-roll.mjs — Multi-roll batches (1, 5, 100 or 1000 rolls) for POA Dice.
 *
 * One validation function (quoteBatch) is shared by the browser prompt builder
 * (GET /api/quote/batch), the HTTP batch path (POST /api/action/batch-roll) and the
 * MCP tools (dice_quote_batch / dice_batch_roll), so the client never decides alone.
 *
 * Bank safety rule: a batch of N flat rolls is accepted only when the bank can pay
 * N consecutive wins. Exposure per roll = profit on win + 0.1% dev fee + 0.05% pool fee
 * (exactly what lockBetCollateral locks). The whole N × exposure is reserved before the
 * first roll and released roll by roll, so a concurrent batch can never be quoted against
 * POA this batch may still owe. The per-roll 1% Kelly cap is checked against the worst
 * bankroll the batch can see (available − (N−1) × exposure), so no roll fails mid-batch.
 */

import crypto from 'node:crypto';
import { buildSignedTransfer, formatDiceMemo, fromMicros, genKeypair, isValidPoaAddress, toMicros, walletFromPrivkey } from './crypto-poa.mjs';

export const BATCH_COUNTS = Object.freeze([1, 5, 100, 1000]);
export const CLIENT_SEED_RE = /^[A-Za-z0-9._-]{1,48}$/;
export const VIP_NOTE = 'Quoted without a player address at the standard house edge. If the signing address is a VIP staker the final edge is lower (payout slightly higher); pass address to see the exact numbers.';
const FULL_ROLL_LIST_LIMIT = 100;

function invalid(code, reason, extra = {}) {
  return { valid: false, code, reason, error: reason, ...extra };
}

/**
 * Validate a batch against the engine (and, when supplied, live chain balances).
 * chain: { required, ok, bankMicros?, playerSpendableMicros?, error? }
 */
export function quoteBatch(engine, {
  gameId = 'dice',
  address = '',
  amountPoa,
  targetBps,
  direction,
  side = null,
  targetMultiplierBps = null,
  gameParams = null,
  appId = null,
  count,
  clientSeed = null,
  maxTotalSpendPoa = null,
  chain = null
} = {}) {
  const n = Number(count);
  if (!BATCH_COUNTS.includes(n)) {
    return invalid('bad_count', `count must be one of ${BATCH_COUNTS.join(', ')}`, { count: n });
  }
  if (clientSeed !== null && clientSeed !== undefined && !CLIENT_SEED_RE.test(String(clientSeed))) {
    return invalid('bad_seed', 'Client seed must be 1–48 characters: letters, digits, dot, dash or underscore', { count: n });
  }
  let wagerMicros;
  try {
    wagerMicros = toMicros(String(amountPoa ?? '').trim());
  } catch {
    return invalid('bad_wager', 'Wager must be a positive number with up to 6 decimals', { count: n });
  }
  const cleanGameId = String(gameId || 'dice').trim().toLowerCase();
  let params = gameParams;
  if (!params) {
    if (cleanGameId === 'coinflip') {
      params = { side: side || direction || 'heads' };
    } else if (cleanGameId === 'limbo') {
      params = { targetMultiplierBps: targetMultiplierBps ?? targetBps ?? 200 };
    } else {
      const t = Number(targetBps);
      if (!Number.isInteger(t)) {
        return invalid('bad_target', 'Target must be a whole number of basis points (e.g. 4950 = 49.50)', { count: n });
      }
      params = { targetBps: t, direction };
    }
  }
  const q = engine.quoteGameBet({ gameId: cleanGameId, address, amountPoa: fromMicros(wagerMicros), params, appId });
  if (q.paused) {
    return invalid('game_paused', q.error || `Game "${cleanGameId}" is paused`, { count: n, gameId: cleanGameId });
  }
  if (q.multiplierMicros === undefined) {
    return invalid('bad_target', q.error || 'Invalid game parameters', { count: n, gameId: cleanGameId });
  }
  const minBet = toMicros(q.minAllowedWagerPoa);
  if (wagerMicros < minBet) {
    return invalid('below_min', `Minimum wager is ${q.minAllowedWagerPoa} POA per roll`, { count: n, gameId: cleanGameId });
  }

  const profit = BigInt(q.profitOnWinMicros);
  const lockPerRoll =
    profit +
    toMicros(q.devFeeOnWinPoa ?? q.devReserveFeePoa ?? '0') +
    toMicros(q.incentivePoolFeePoa) +
    toMicros(q.builderFeePoa || '0');
  const nBig = BigInt(n);
  const exposure = lockPerRoll * nBig;
  const totalWager = wagerMicros * nBig;
  const avail = engine.availableBankrollMicros;
  const kellyBps = BigInt(q.kellyMaxProfitBps ?? engine.kellyMaxProfitBps);
  const worstAvail = avail - lockPerRoll * (nBig - 1n);
  const worstKellyCap = worstAvail > 0n ? (worstAvail * kellyBps) / 10000n : 0n;

  // Largest flat wager this count could carry (display hint only).
  const mult = Number(q.multiplierMicros) / 1e6;
  const p = Math.max(mult - 1, 1e-6);
  const l = p + 0.0015;
  const k = Number(kellyBps) / 10000;
  const A = Number(avail) / 1e6;
  const maxWagerHint = Math.max(0, Math.min(A / (n * l), (k * A) / (p + k * (n - 1) * l)));

  const base = {
    gameId: q.gameId,
    gameName: q.gameName,
    params: q.params,
    summary: q.summary,
    count: n,
    direction: q.direction,
    targetBps: q.targetBps,
    targetDisplay: q.targetDisplay,
    ...(q.side ? { side: q.side } : {}),
    ...(q.targetMultiplierBps ? { targetMultiplierBps: q.targetMultiplierBps } : {}),
    winChancePercent: q.winChancePercent,
    multiplierDisplay: q.multiplierDisplay,
    houseEdgePercent: q.houseEdgePercent,
    kellyMaxProfitBps: Number(kellyBps),
    builderAppId: q.builderAppId || null,
    builderFeePoa: q.builderFeePoa || '0.000000',
    wagerPoa: fromMicros(wagerMicros),
    payoutOnWinPoa: q.payoutOnWinPoa,
    profitOnWinPoa: q.profitOnWinPoa,
    totalWagerPoa: fromMicros(totalWager),
    maxTotalSpendPoa: maxTotalSpendPoa ? String(maxTotalSpendPoa) : fromMicros(totalWager),
    exposurePerRollPoa: fromMicros(lockPerRoll),
    maxBankExposurePoa: fromMicros(exposure),
    maxPotentialPayoutPoa: fromMicros(BigInt(q.payoutOnWinMicros) * nBig),
    availableBankrollPoa: fromMicros(avail),
    worstCaseKellyCapPoa: fromMicros(worstKellyCap),
    maxWagerForCountPoa: maxWagerHint.toFixed(6),
    expectedValuePoa: `-${fromMicros((wagerMicros * BigInt(q.houseEdgeBps) * nBig) / 10000n)}`,
    chainRequired: Boolean(chain?.required),
    vipTierName: q.vipTierName,
    addressUsed: address || null,
    vipNote: address ? null : VIP_NOTE
  };

  if (avail <= 0n) return invalid('bank_empty', 'Bankroll has 0 available POA, so no rolls can be covered', base);
  if (exposure > avail) {
    return invalid(
      'bank_insufficient',
      `${n} roll${n === 1 ? '' : 's'} could owe up to ${fromMicros(exposure)} POA, but the bank only has ${fromMicros(avail)} POA available`,
      base
    );
  }
  if (profit > worstKellyCap) {
    const capMsg =
      n === 1
        ? `Profit per roll ${q.profitOnWinPoa} POA exceeds the 1% Kelly cap (${fromMicros(worstKellyCap)} POA). Max wager for 1 roll ≈ ${maxWagerHint.toFixed(2)} POA`
        : `Profit per roll ${q.profitOnWinPoa} POA exceeds the 1% Kelly cap (${fromMicros(worstKellyCap)} POA) left after reserving the rest of the batch. Max wager for ${n} rolls ≈ ${maxWagerHint.toFixed(2)} POA`;
    return invalid('kelly_cap', capMsg, base);
  }
  if (maxTotalSpendPoa !== null && maxTotalSpendPoa !== undefined && maxTotalSpendPoa !== '') {
    let cap;
    try {
      cap = toMicros(String(maxTotalSpendPoa));
    } catch {
      return invalid('bad_cap', 'max_total_spend_poa must be a positive number with up to 6 decimals', base);
    }
    if (totalWager > cap) {
      return invalid('over_cap', `Total wager ${fromMicros(totalWager)} POA exceeds max_total_spend_poa ${fromMicros(cap)} POA`, base);
    }
  }
  if (chain?.required) {
    if (!chain.ok) return invalid('chain_down', 'minepoa.com chain is unavailable (CHAIN DOWN), so rolls are paused', base);
    if (chain.bankMicros !== undefined && chain.bankMicros !== null && exposure > BigInt(chain.bankMicros)) {
      return invalid(
        'chain_bank_insufficient',
        `On-chain bank balance ${fromMicros(chain.bankMicros)} POA cannot cover the ${fromMicros(exposure)} POA worst case`,
        base
      );
    }
    if (chain.playerSpendableMicros !== undefined && chain.playerSpendableMicros !== null && totalWager > BigInt(chain.playerSpendableMicros)) {
      return invalid(
        'player_insufficient',
        `Player spendable balance ${fromMicros(chain.playerSpendableMicros)} POA cannot cover ${fromMicros(totalWager)} POA of wagers`,
        base
      );
    }
  }
  return { valid: true, code: 'ok', reason: null, error: null, ...base };
}

/** Quote all four counts at once (what the browser renders as enabled/disabled buttons). */
export function quoteAllCounts(engine, params) {
  return BATCH_COUNTS.map((count) => quoteBatch(engine, { ...params, count }));
}

function compactRoll(i, r) {
  return {
    i,
    betTxid: r.betTxid,
    rollDisplay: r.rollDisplay,
    won: r.won,
    wagerPoa: r.wagerPoa,
    payoutPoa: r.payoutPoa,
    verify: {
      serverSeedHash: r.provablyFair?.serverSeedHash,
      clientSeed: r.provablyFair?.clientSeed,
      nonce: r.provablyFair?.nonce,
      betTxid: r.betTxid,
      targetBps: r.targetBps,
      direction: r.direction
    }
  };
}

/** Validate pre-signed BET transfers supplied by a self-custody agent. */
function checkSignedTxs(signedTxs, { count, wagerPoa, memo, bankAddress }) {
  if (!Array.isArray(signedTxs) || signedTxs.length !== count) {
    throw Object.assign(new Error(`signed_txs must contain exactly ${count} pre-signed BET transfers`), { status: 400 });
  }
  let from = null;
  for (const tx of signedTxs) {
    const body = tx?.body || tx;
    if (!body || body.to !== bankAddress) throw Object.assign(new Error('Every signed tx must pay the bank address'), { status: 400 });
    if (toMicros(body.amount) !== toMicros(wagerPoa)) throw Object.assign(new Error('Every signed tx amount must equal amount_poa'), { status: 400 });
    if (body.memo !== memo) throw Object.assign(new Error(`Every signed tx memo must be exactly ${memo}`), { status: 400 });
    if (from && body.from !== from) throw Object.assign(new Error('All signed txs must come from one address'), { status: 400 });
    from = body.from;
  }
  if (!isValidPoaAddress(from)) throw Object.assign(new Error('Invalid signer address in signed_txs'), { status: 400 });
  return from;
}

/**
 * Execute a validated batch. Throws (status 409/400) when the batch cannot be covered.
 * Wallet resolution: signed_txs (preferred, no key leaves the agent) > privkey > fresh throwaway key.
 */
export async function executeBatch({ engine, watcher, hooks = {}, args = {} }) {
  const gameId = String(args.game_id ?? args.gameId ?? 'dice').trim().toLowerCase();
  const count = Number(args.count);
  const amountPoa = String(args.amount_poa ?? args.amountPoa ?? '');
  const targetBps = args.target_bps !== undefined ? Number(args.target_bps) : args.targetBps !== undefined ? Number(args.targetBps) : undefined;
  const direction = args.direction;
  const side = args.side ?? args.params?.side ?? null;
  const targetMultiplierBps =
    args.target_multiplier_bps ?? args.targetMultiplierBps ?? args.params?.targetMultiplierBps ?? null;
  const appId = args.app_id ?? args.appId ?? null;
  const clientSeed = String(args.client_seed ?? args.clientSeed ?? 'agent-batch');
  const maxTotalSpendPoa = args.max_total_spend_poa ?? args.maxTotalSpendPoa;
  const stopOnLoss = args.stop_on_loss_poa ?? args.stopOnLossPoa ?? null;
  const stopOnProfit = args.stop_on_profit_poa ?? args.stopOnProfitPoa ?? null;
  const includeAll = Boolean(args.include_all_rolls ?? args.includeAllRolls);

  if (maxTotalSpendPoa === undefined || maxTotalSpendPoa === null || maxTotalSpendPoa === '') {
    throw Object.assign(new Error('max_total_spend_poa is required for a batch'), { status: 400 });
  }
  if (!CLIENT_SEED_RE.test(clientSeed)) {
    throw Object.assign(new Error('Client seed must be 1–48 characters: letters, digits, dot, dash or underscore'), { status: 400 });
  }
  const memo = formatDiceMemo({
    action: 'BET',
    gameId,
    direction,
    targetBps,
    side,
    targetMultiplierBps,
    clientSeed,
    appId
  });

  let wallet = null;
  let address;
  if (Array.isArray(args.signed_txs)) {
    address = checkSignedTxs(args.signed_txs, { count, wagerPoa: amountPoa, memo, bankAddress: engine.bankAddress });
  } else {
    if (args.privkey && hooks.disallowCustodialPrivkey) {
      throw Object.assign(
        new Error('Server-side privkey signing is disabled on this instance; sign transactions locally and pass signed_txs.'),
        { status: 400, code: 'custodial_privkey_disabled' }
      );
    }
    wallet = args.privkey ? walletFromPrivkey(args.privkey) : genKeypair();
    address = wallet.address;
  }

  const chain = hooks.chainContext ? await hooks.chainContext(address) : null;
  const quote = quoteBatch(engine, {
    gameId,
    address,
    amountPoa,
    targetBps,
    direction,
    side,
    targetMultiplierBps,
    appId,
    count,
    clientSeed,
    maxTotalSpendPoa,
    chain
  });
  if (!quote.valid) {
    throw Object.assign(new Error(quote.reason), { status: 409, quote });
  }

  const batchId = `batch_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const wagerMicros = toMicros(quote.wagerPoa);
  const lockPerRoll = toMicros(quote.exposurePerRollPoa);
  const totalWager = toMicros(quote.totalWagerPoa);
  if (watcher.settlement) {
    return executeChainBatch({ engine, watcher, args, quote, wallet, address, memo, count, batchId, lockPerRoll, stopOnLoss, stopOnProfit });
  }
  // Synchronous from here on: reservation + every roll happen in one tick, so no other
  // request can interleave. Player spend is reserved too for the async chain check.
  if (hooks.reserveSpend) hooks.reserveSpend(address, totalWager);
  engine.reserveExposure(batchId, lockPerRoll * BigInt(count));
  engine._emit('batch.started', { batchId, address, count, wagerPoa: quote.wagerPoa, targetBps: quote.targetBps, direction: quote.direction, maxBankExposurePoa: quote.maxBankExposurePoa });

  const receipts = [];
  let wins = 0;
  let losses = 0;
  let net = 0n;
  let wagered = 0n;
  let stoppedReason = 'completed_all_rolls';
  const capMicros = toMicros(String(maxTotalSpendPoa));
  const stopLossMicros = stopOnLoss ? toMicros(String(stopOnLoss)) : null;
  const stopProfitMicros = stopOnProfit ? toMicros(String(stopOnProfit)) : null;
  const progressEvery = Math.max(1, Math.floor(count / 20));
  const baseNonce = Math.floor(Date.now() / 1000) * 1000 + Math.floor(Math.random() * 500);
  engine._deferSave = true;
  try {
    for (let i = 0; i < count; i++) {
      if (wagered + wagerMicros > capMicros) {
        stoppedReason = 'max_total_spend_reached';
        break;
      }
      engine.releaseExposure(batchId, lockPerRoll);
      const tx = wallet
        ? buildSignedTransfer({ wallet, to: engine.bankAddress, amount: quote.wagerPoa, memo, nonce: baseNonce + i })
        : args.signed_txs[i];
      const receipt = watcher.processSignedTransaction(tx);
      if (receipt?.action !== 'BET_SETTLED') {
        stoppedReason = receipt?.reason || receipt?.action || 'bet_not_settled';
        break;
      }
      receipts.push(receipt);
      wagered += wagerMicros;
      if (receipt.won) {
        wins += 1;
        net += toMicros(receipt.payoutPoa) - wagerMicros;
      } else {
        losses += 1;
        net -= wagerMicros;
      }
      if (hooks.noteDebit) hooks.noteDebit(address, receipt.betTxid, receipt.wagerPoa);
      if ((i + 1) % progressEvery === 0 && i + 1 < count) {
        engine._emit('batch.progress', { batchId, address, count, done: i + 1, wins, losses, netPoa: fromMicros(net) });
      }
      if (stopLossMicros !== null && net <= -stopLossMicros) {
        stoppedReason = 'stop_loss_reached';
        break;
      }
      if (stopProfitMicros !== null && net >= stopProfitMicros) {
        stoppedReason = 'take_profit_reached';
        break;
      }
    }
  } finally {
    engine.releaseExposure(batchId, null);
    engine._deferSave = false;
    engine._saveToDisk();
    if (hooks.releaseSpend) hooks.releaseSpend(address, totalWager);
  }

  const summary = {
    batchId,
    address,
    count,
    done: receipts.length,
    wins,
    losses,
    totalWageredPoa: fromMicros(wagered),
    netPoa: fromMicros(net),
    stoppedReason,
    bankNavPoa: fromMicros(engine.bankNavMicros),
    availableBankrollPoa: fromMicros(engine.availableBankrollMicros)
  };
  engine._emit('batch.completed', summary);

  const all = receipts.map((r, i) => compactRoll(i + 1, r));
  const rolls = includeAll || all.length <= FULL_ROLL_LIST_LIMIT ? all : [...all.slice(0, 25), ...all.slice(-25)];
  return {
    ok: true,
    action: 'BATCH_COMPLETED',
    ...summary,
    signer: wallet ? (args.privkey ? 'privkey' : 'throwaway_key') : 'signed_txs',
    quote,
    serverSeedHash: engine.seedManager.currentSeedHash,
    rollsOmitted: all.length - rolls.length,
    rolls,
    verifyHow:
      'Roll = first 8-byte big-endian window w (offsets 0,8,16,24) of HMAC_SHA256(key=server_seed, msg="client_seed:nonce:bet_txid") with w < 18446744073709550000 (falls back to offset 0), then w % 10000 / 100. Call dice_verify_roll after the server seed is revealed.'
  };
}

/**
 * Chain-settled batch: every roll is a real minepoa transfer. All N are broadcast now; each roll
 * settles when the ledger confirms its transfer (bet.settled), batch.completed fires once all
 * N resolve. The full worst-case exposure stays reserved until each roll settles or fails.
 */
async function executeChainBatch({ engine, watcher, args, quote, wallet, address, memo, count, batchId, lockPerRoll, stopOnLoss, stopOnProfit }) {
  if (stopOnLoss || stopOnProfit) {
    throw Object.assign(new Error('stop_on_loss_poa / stop_on_profit_poa need each roll settled first; they are not supported on a chain-settled server (all rolls are broadcast up front)'), { status: 400 });
  }
  const settlement = watcher.settlement;
  if (Array.isArray(args.signed_txs) && args.signed_txs[0]) {
    await settlement._assertSenderCanCoverBet?.(args.signed_txs[0]?.body || args.signed_txs[0]);
  }
  // Combined worst case of the whole batch must fit the bank's real free funds (atomic, cross-instance).
  const worstPerRoll = toMicros(quote.payoutOnWinPoa);
  await settlement.reserveBetCoverage(batchId, worstPerRoll * BigInt(count));
  engine.reserveExposure(batchId, lockPerRoll * BigInt(count));
  settlement.openGroup(batchId, { count, address });
  engine._emit('batch.started', { batchId, address, count, wagerPoa: quote.wagerPoa, targetBps: quote.targetBps, direction: quote.direction, maxBankExposurePoa: quote.maxBankExposurePoa, settlement: 'chain' });
  const submitted = [];
  let releasedOnThrow = 0;
  let error = null;
  for (let i = 0; i < count; i++) {
    try {
      const tx = wallet ? await watcher.buildPlayerTransfer(wallet, { amount: quote.wagerPoa, memo }) : args.signed_txs[i];
      const view = await settlement.submitInbound(tx, { reserve: { key: batchId, micros: lockPerRoll.toString() }, groupId: batchId, coverage: { key: batchId, micros: worstPerRoll.toString() } });
      submitted.push(view.txid);
    } catch (err) {
      if (err && err.coverageReleased) releasedOnThrow += 1;
      error = String(err.message || err);
      break;
    }
  }
  if (submitted.length < count) {
    const unsubmittedSlices = count - submitted.length - releasedOnThrow;
    if (unsubmittedSlices > 0) {
      await settlement.releaseBetCoverage(batchId, worstPerRoll * BigInt(unsubmittedSlices));
    }
    // Keep exactly one slice per roll still waiting for the ledger; release the rest.
    const recs = Object.values(settlement.state.inbound).filter((r) => r.groupId === batchId);
    const stillHeld = BigInt(recs.filter((r) => r.reserve).length) * lockPerRoll;
    const held = engine.batchReservations.get(batchId) || 0n;
    if (held > stillHeld) engine.releaseExposure(batchId, held - stillHeld);
    const g = settlement.state.groups[batchId];
    if (g) {
      g.count = recs.length;
      settlement._save();
    }
  }
  if (submitted.length === 0) {
    throw Object.assign(new Error(`No roll was broadcast: ${error}`), { status: 502 });
  }
  return {
    ok: true,
    action: 'BATCH_BROADCAST',
    status: 'PENDING_CONFIRMATION',
    batchId,
    address,
    count,
    submitted: submitted.length,
    txids: submitted,
    error,
    signer: wallet ? 'privkey' : 'signed_txs',
    quote,
    serverSeedHash: engine.seedManager.currentSeedHash,
    note: 'Each roll is a real minepoa transfer and settles once the ledger confirms it. Poll tx_status per txid or watch /api/stream for bet.settled and batch.completed.'
  };
}
