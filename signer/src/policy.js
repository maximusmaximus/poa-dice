/**
 * policy.js: stateless checks on a sign request. The signer only ever signs the four bank
 * payout shapes poa-dice makes (poa-engine/src/bankroll-engine.mjs _enqueueOutboundTransfer and
 * settlement/outbound-dispatcher.mjs _adoptOutbound):
 *
 *   BET_WIN_PAYOUT      DICE1:WIN:<src16>:roll=<r>:payout=<amount>:ord=<ord12>[:repay=1]
 *   SAFE_REFUND         DICE1:REFUND:<src16>:<reason <=80>:ord=<ord12>[:repay=1]
 *   LP_WITHDRAW_PAYOUT  DICE1:PAYOUT:LP_WITHDRAW:<src16>:net=<net>:ord=<ord12>[:repay=1]
 *   DEV_RESERVE_SWEEP   DICE1:DEV_RESERVE_0.1PCT:<src16>:ord=<ord12>[:repay=1]   (to = dev reserve only)
 *
 * orderId must equal sha256(`${sourceTxid}:${kind}:${to}:${amountMicros}`).slice(0, 24), exactly
 * as the engine derives it, so kind, source, recipient and amount are bound together.
 */
import { MAINNET_CHAIN_ID, fromMicros, isValidPoaAddress, sha256hex, toMicros } from './poa.js';

export const LIVE_BANK_ADDRESS = 'poa1Cb7xuTy5QhCXvg65noJSxTebgkWwyVDTN9eqgM9h2xnd';
/** 0.1% (10 bps) dev reserve. Pinned: DEV_RESERVE_SWEEP may pay this address and nothing else. */
export const DEV_RESERVE_ADDRESS = 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U';
export const KINDS = Object.freeze(['BET_WIN_PAYOUT', 'SAFE_REFUND', 'LP_WITHDRAW_PAYOUT', 'DEV_RESERVE_SWEEP', 'BUILDER_FEE_PAYOUT']);

const REQUEST_KEYS = new Set(['orderId', 'gen', 'kind', 'sourceTxid', 'to', 'amount', 'memo', 'nonce', 'parents', 'ts', 'cid']);
const HEX64 = /^[0-9a-f]{64}$/;
const AMT = '(\\d{1,15}\\.\\d{6})';
const TAIL = ':ord=([0-9a-f]{12})(:repay=1)?$';
const MEMO_RULES = {
  BET_WIN_PAYOUT: new RegExp(`^DICE1:WIN:([0-9a-f]{16}):roll=([0-9.]{1,12}):payout=${AMT}${TAIL}`),
  SAFE_REFUND: new RegExp(`^DICE1:REFUND:([0-9a-f]{16}):([^\\u0000-\\u001f\\u007f]{0,80}?)${TAIL}`),
  LP_WITHDRAW_PAYOUT: new RegExp(`^DICE1:PAYOUT:LP_WITHDRAW:([0-9a-f]{16}):net=${AMT}${TAIL}`),
  DEV_RESERVE_SWEEP: new RegExp(`^DICE1:DEV_RESERVE_0\\.1PCT:([0-9a-z_]{1,16})${TAIL}`),
  BUILDER_FEE_PAYOUT: new RegExp(`^GAME1:APP_PAYOUT:([a-z0-9][a-z0-9_-]{1,31}):([0-9a-z_]{1,16})${TAIL}`)
};
// Regex group holding the :ord= tag, per kind.
const ORD_GROUP = { BET_WIN_PAYOUT: 4, SAFE_REFUND: 3, LP_WITHDRAW_PAYOUT: 3, DEV_RESERVE_SWEEP: 2, BUILDER_FEE_PAYOUT: 3 };
const SRC_GROUP = { BET_WIN_PAYOUT: 1, SAFE_REFUND: 1, LP_WITHDRAW_PAYOUT: 1, DEV_RESERVE_SWEEP: 1, BUILDER_FEE_PAYOUT: 2 };

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

/** Caps and limits from plain Worker vars (wrangler.toml [vars]); defaults are the shipped caps. */
export function policyConfig(env = {}) {
  const poa = (v, d) => toMicros(String(num(v, d)));
  const minepoaUrl = String(env.MINEPOA_URL || 'https://minepoa.com').replace(/\/+$/, '');
  const isMainnetMinepoa = /^https?:\/\/(?:www\.)?minepoa\.com(?:\/|$)/i.test(minepoaUrl);
  const rawPoascan = env.POASCAN_URL;
  const poascanUrl =
    rawPoascan === 'off' || rawPoascan === ''
      ? ''
      : String(rawPoascan || (isMainnetMinepoa ? 'https://poascan.io' : '')).replace(/\/+$/, '');
  return {
    chainId: env.CHAIN_ID || MAINNET_CHAIN_ID,
    maxTxMicros: poa(env.MAX_TX_POA, 1000),
    maxWithdrawMicros: poa(env.MAX_WITHDRAW_POA, 8000),
    maxDevSweepMicros: poa(env.MAX_DEV_SWEEP_POA, 500),
    maxBuilderPayoutMicros: poa(env.MAX_BUILDER_PAYOUT_POA, 500),
    maxHourMicros: poa(env.MAX_HOUR_POA, 8000),
    maxDayMicros: poa(env.MAX_DAY_POA, 15000),
    maxWinMultiple: BigInt(Math.floor(num(env.MAX_WIN_MULTIPLE, 99))),
    nonceAhead: Math.floor(num(env.NONCE_AHEAD, 20)),
    maxGen: Math.floor(num(env.MAX_GEN, 5)),
    tsSkewSec: Math.floor(num(env.TS_SKEW_SEC, 300)),
    sourceCheck: env.SOURCE_CHECK === 'off' ? 'off' : 'enforce',
    minepoaUrl,
    poascanUrl
  };
}

export class PolicyError extends Error {
  constructor(status, code, reason) {
    super(reason);
    this.status = status;
    this.code = code;
  }
}

const deny = (code, reason, status = 400) => {
  throw new PolicyError(status, code, reason);
};

export async function orderIdFor(sourceTxid, kind, to, amountMicros) {
  return (await sha256hex(`${sourceTxid}:${kind}:${to}:${amountMicros.toString()}`)).slice(0, 24);
}

/**
 * Validate a parsed request body. Returns the normalized request or throws PolicyError.
 * bankAddress is the signer's own (pinned) address.
 */
export async function validateSignRequest(req, { cfg, bankAddress, nowSec }) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) deny('SHAPE', 'body must be a JSON object');
  for (const k of Object.keys(req)) if (!REQUEST_KEYS.has(k)) deny('SHAPE', `field "${k}" is not allowed (the signer builds type/from/sig itself)`);
  const { orderId, gen, kind, sourceTxid, to, amount, memo, nonce, parents, ts, cid } = req;

  if (!KINDS.includes(kind)) deny('KIND', `kind must be one of ${KINDS.join(', ')}`);
  if (typeof orderId !== 'string' || !/^[0-9a-f]{24}$/.test(orderId)) deny('SHAPE', 'orderId must be 24 lowercase hex');
  if (!Number.isInteger(gen) || gen < 0 || gen > cfg.maxGen) deny('SHAPE', `gen must be an integer 0..${cfg.maxGen}`);
  if (typeof sourceTxid !== 'string') deny('SHAPE', 'sourceTxid required');
  if (kind === 'DEV_RESERVE_SWEEP') {
    if (!HEX64.test(sourceTxid) && !/^dev_sweep_\d{1,12}_\d{1,20}$/.test(sourceTxid)) deny('SHAPE', 'sourceTxid is not a dev sweep id');
  } else if (kind === 'BUILDER_FEE_PAYOUT') {
    if (!HEX64.test(sourceTxid) && !/^app_claim_[a-z0-9][a-z0-9_-]{1,31}_\d{1,12}_\d{1,20}$/.test(sourceTxid)) {
      deny('SHAPE', 'sourceTxid is not a valid builder claim id or txid');
    }
  } else if (!HEX64.test(sourceTxid)) deny('SHAPE', 'sourceTxid must be a 64-hex txid');

  if (!isValidPoaAddress(to)) deny('DESTINATION', 'to is not a valid poa1 address');
  if (to === bankAddress) deny('DESTINATION', 'the bank cannot pay itself');
  if (kind === 'DEV_RESERVE_SWEEP' && to !== DEV_RESERVE_ADDRESS) deny('DESTINATION', 'dev reserve sweeps pay only the pinned dev reserve address', 403);

  if (typeof amount !== 'string') deny('AMOUNT', 'amount must be a decimal string');
  let amountMicros;
  try {
    amountMicros = toMicros(amount);
  } catch (err) {
    deny('AMOUNT', err.message);
  }
  if (amountMicros <= 0n) deny('AMOUNT', 'amount must be positive');

  const expectOrder = await orderIdFor(sourceTxid, kind, to, amountMicros);
  if (expectOrder !== orderId) deny('ORDER_BINDING', 'orderId does not match sha256(sourceTxid:kind:to:amountMicros)');

  if (typeof memo !== 'string' || memo.length > 500) deny('MEMO', 'memo must be a string of at most 500 chars');
  const m = MEMO_RULES[kind].exec(memo);
  if (!m) deny('MEMO', `memo does not match the ${kind} format`);
  if (m[SRC_GROUP[kind]] !== sourceTxid.slice(0, 16)) deny('MEMO', 'memo source tag does not match sourceTxid');
  if (m[ORD_GROUP[kind]] !== orderId.slice(0, 12)) deny('MEMO', 'memo :ord= tag does not match orderId');
  if (kind === 'BET_WIN_PAYOUT' && toMicros(m[3]) !== amountMicros) deny('MEMO', 'memo payout= does not equal amount');
  if (kind === 'LP_WITHDRAW_PAYOUT' && toMicros(m[2]) > amountMicros) deny('MEMO', 'memo net= exceeds amount');

  if (!Number.isSafeInteger(nonce) || nonce < 1) deny('NONCE', 'nonce must be a positive integer');
  if (!Array.isArray(parents) || parents.length > 2 || !parents.every((p) => typeof p === 'string' && HEX64.test(p))) {
    deny('SHAPE', 'parents must be at most 2 hex txids');
  }
  if (!Number.isSafeInteger(ts) || Math.abs(ts - nowSec) > cfg.tsSkewSec) deny('TS', `ts must be unix seconds within ${cfg.tsSkewSec}s of now`);
  if (cid !== cfg.chainId) deny('CHAIN', `cid must be ${cfg.chainId}`);

  const cap =
    kind === 'LP_WITHDRAW_PAYOUT'
      ? cfg.maxWithdrawMicros
      : kind === 'DEV_RESERVE_SWEEP'
        ? cfg.maxDevSweepMicros
        : kind === 'BUILDER_FEE_PAYOUT'
          ? cfg.maxBuilderPayoutMicros
          : cfg.maxTxMicros;
  if (amountMicros > cap) deny('CAP_TX', `amount ${fromMicros(amountMicros)} exceeds the ${kind} per-transfer cap ${fromMicros(cap)}`, 429);

  return { orderId, gen, kind, sourceTxid, to, amountMicros, amount: fromMicros(amountMicros), memo, nonce, parents, ts, cid };
}

/** The exact transfer body crypto-poa buildSignedTransfer produces (before sig). */
export function transferBody(n, bankAddress) {
  return {
    type: 'transfer',
    from: bankAddress,
    to: n.to,
    amount: n.amount,
    memo: n.memo,
    nonce: n.nonce,
    parents: n.parents.slice(),
    ts: n.ts,
    cid: n.cid
  };
}
