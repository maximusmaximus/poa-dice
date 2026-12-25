// @ts-nocheck
/**
 * tx-templates.mjs — Exact UNSIGNED transfer templates for every signed POA Dice action.
 *
 * A self-custody agent signs locally and passes signed_tx / signed_txs. To build them
 * without guessing it needs: chain id, recipient (bank) address, amount, the exact DICE1
 * memo and how many transfers. These templates are what the server itself checks
 * (batch-roll.mjs checkSignedTxs, the memo parser in the settlement) so a transfer built
 * from one is accepted byte-for-byte. Read-only: nothing here signs or sends anything.
 */

import { formatDiceMemo, fromMicros, MAINNET_CHAIN_ID, toMicros } from './crypto-poa.mjs';
import { BATCH_COUNTS, CLIENT_SEED_RE } from './batch-roll.mjs';
import { LOCK_TRIGGER_POA, MAX_LOCK_EPOCHS, WITHDRAW_TRIGGER_POA } from './actions.mjs';

export const DEFAULT_WAIT_SECONDS = 60;
export const MAX_WAIT_SECONDS = 120;

/** Default client seeds used by the action tools when client_seed is omitted. */
export const DEFAULT_SEEDS = Object.freeze({ dice_place_bet: 'mcp-agent', dice_batch_roll: 'agent-batch', game_place_bet: 'agent-game' });

export const TRANSFER_FORMAT =
  'A normal minepoa transfer from your own wallet: {type:"transfer", from:<your poa1 address>, to, amount (string, 6 decimals), memo (exact, byte for byte), nonce (your next account nonce; consecutive when signing several), parents (current minepoa tips), ts, cid (chain id), sig (Ed25519)}. Pass the signed envelope {id, body} exactly as your PoA wallet/CLI builds it. There is no fee field and no other transfer.';

export const TEMPLATE_TOOLS = Object.freeze(['dice_place_bet', 'dice_batch_roll', 'game_place_bet', 'bank_stake', 'bank_extend_lock', 'bank_withdraw', 'bank_claim_yield', 'dice_auto_strategy', 'chat_send']);

function fail(reason, extra = {}) {
  return { ok: false, reason, error: reason, ...extra };
}

function amount6(v) {
  return fromMicros(toMicros(String(v ?? '').trim()));
}

/** Clamp a requested wait to [0, MAX_WAIT_SECONDS]; undefined -> default. */
export function clampWaitSeconds(v, def = DEFAULT_WAIT_SECONDS) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_WAIT_SECONDS, Math.floor(n));
}

/**
 * Build the exact unsigned transfer template(s) for one action tool call.
 * args use the MCP argument names (count, amount_poa, target_bps, direction, client_seed,
 * lock_epochs, referrer, mode, bps, shares, address, text).
 * opts.claimShares: share units for bank_claim_yield when the server could compute them.
 */
export function transferTemplates({ tool, args = {}, bankAddress, chainId = MAINNET_CHAIN_ID, claimShares = null, claimLocked = false } = {}) {
  if (!TEMPLATE_TOOLS.includes(tool)) return fail(`tool must be one of ${TEMPLATE_TOOLS.join(', ')}`);
  const from = args.address || '<your poa1 address>';
  const base = { ok: true, tool, chainId, from, transferFormat: TRANSFER_FORMAT };
  if (tool === 'chat_send') {
    const text = String(args.text ?? '').trim();
    return {
      ...base,
      kind: 'signature',
      signedField: 'signature',
      transfers: [],
      totalPoa: '0.000000',
      message: text,
      v2EnvelopeFormat: 'POA_DICE_CHAT_V2\\n<address>\\n<sender_name>\\n<timestamp_unix_sec>\\n<nonce>\\n<text>',
      instructions:
        'No transfer and no POA. Sign either the replay-safe POA_DICE_CHAT_V2 canonical envelope (passing timestamp + nonce + signature) or the exact UTF-8 chat text locally with your Ed25519 key (Base58). Never pass privkey.'
    };
  }
  if (!bankAddress) return fail('The bank address is not available right now (bank offline), so no transfer can be built');
  let count = 1;
  let amount;
  let memo;
  let signedField = 'signed_tx';
  let note = null;
  try {
    if (tool === 'dice_place_bet' || tool === 'dice_batch_roll' || tool === 'dice_auto_strategy') {
      const seed = String(args.client_seed ?? DEFAULT_SEEDS[tool] ?? 'mcp-auto-strategy');
      if (!CLIENT_SEED_RE.test(seed)) return fail('client_seed must be 1–48 characters: letters, digits, dot, dash or underscore');
      const t = Number(args.target_bps);
      if (!Number.isInteger(t)) return fail('target_bps must be a whole number of basis points');
      if (args.direction !== 'under' && args.direction !== 'over') return fail('direction must be "under" or "over"');
      amount = amount6(tool === 'dice_auto_strategy' ? args.base_wager_poa ?? args.amount_poa : args.amount_poa);
      memo = formatDiceMemo({ action: 'BET', direction: args.direction, targetBps: t, clientSeed: seed });
      if (tool === 'dice_batch_roll') {
        count = Number(args.count);
        if (!BATCH_COUNTS.includes(count)) return fail(`count must be one of ${BATCH_COUNTS.join(', ')}`);
        signedField = 'signed_txs';
        note = `Exactly ${count} separate transfer${count === 1 ? '' : 's'}, all identical except the nonce (consecutive), all from one address.`;
      }
      if (tool === 'dice_auto_strategy') {
        signedField = 'privkey';
        note =
          'Server-side dice_auto_strategy sizes every roll in memory (simulated mode only). On a chain-settled server, keep your key local and run a sequential confirm-per-roll loop (dice_quote_bet -> local sign -> dice_place_bet with signed_tx + wait_seconds) or `node bin/poa-dice-cli.mjs auto-bet`.';
      }
    } else if (tool === 'game_place_bet') {
      const gameId = String(args.game_id ?? args.gameId ?? 'dice').trim().toLowerCase();
      const seed = String(args.client_seed ?? DEFAULT_SEEDS.game_place_bet);
      if (!CLIENT_SEED_RE.test(seed)) return fail('client_seed must be 1–48 characters: letters, digits, dot, dash or underscore');
      amount = amount6(args.amount_poa);
      count = args.count !== undefined ? Number(args.count) : 1;
      if (!BATCH_COUNTS.includes(count)) return fail(`count must be one of ${BATCH_COUNTS.join(', ')}`);
      const appId = args.app_id ?? args.appId ?? null;
      if (gameId === 'coinflip') {
        const rawSide = String(args.side ?? args.params?.side ?? 'heads').trim().toLowerCase();
        if (rawSide !== 'heads' && rawSide !== 'tails') return fail('side must be "heads" or "tails"');
        memo = formatDiceMemo({ action: 'BET', gameId: 'coinflip', side: rawSide, clientSeed: seed, appId });
      } else if (gameId === 'limbo') {
        const multBps = Number(args.target_multiplier_bps ?? args.params?.targetMultiplierBps ?? 200);
        if (!Number.isInteger(multBps) || multBps < 101 || multBps > 9900) return fail('target_multiplier_bps must be 101..9900 (1.01x..99.00x)');
        memo = formatDiceMemo({ action: 'BET', gameId: 'limbo', targetMultiplierBps: multBps, clientSeed: seed, appId });
      } else if (gameId === 'dice') {
        const t = Number(args.target_bps ?? args.params?.targetBps ?? 4950);
        const dir = args.direction ?? args.params?.direction ?? 'under';
        if (!Number.isInteger(t)) return fail('target_bps must be a whole number of basis points');
        if (dir !== 'under' && dir !== 'over') return fail('direction must be "under" or "over"');
        memo = formatDiceMemo({ action: 'BET', gameId: 'dice', direction: dir, targetBps: t, clientSeed: seed, appId });
      } else {
        return fail(`Unknown game_id "${gameId}" (expected dice, coinflip, or limbo)`);
      }
      signedField = count > 1 ? 'signed_txs' : 'signed_tx';
      note =
        count > 1
          ? `Exactly ${count} separate transfer${count === 1 ? '' : 's'}, all identical except consecutive nonces, all from one address.`
          : `One signed transfer to the bank address with exact memo ${memo}.`;
    } else if (tool === 'bank_stake') {
      amount = amount6(args.amount_poa);
      memo = formatDiceMemo({ action: 'LP_ADD', lockEpochs: Number(args.lock_epochs || 0), referrer: args.referrer || null });
    } else if (tool === 'bank_extend_lock') {
      const e = Number(args.lock_epochs);
      if (!Number.isInteger(e) || e < 1 || e > MAX_LOCK_EPOCHS) return fail(`lock_epochs must be a whole number from 1 to ${MAX_LOCK_EPOCHS}`);
      amount = LOCK_TRIGGER_POA;
      memo = formatDiceMemo({ action: 'LP_LOCK', lockEpochs: e });
      note = 'A 0.000001 POA trigger credited straight into the Staking Incentive Pool (no outbound tx needed). Extends your active lock without depositing new principal.';
    } else if (tool === 'bank_withdraw') {
      amount = WITHDRAW_TRIGGER_POA;
      const forceEarly = Boolean(args.force_early);
      const mode = String(args.mode || 'ALL').toUpperCase();
      if (mode === 'SHARES') {
        if (!/^\d+$/.test(String(args.shares || ''))) return fail('shares must be a whole number of share units for mode=SHARES');
        memo = formatDiceMemo({ action: 'LP_WITHDRAW', shares: String(args.shares), forceEarly });
      } else if (mode === 'BPS') {
        const b = Number(args.bps);
        if (!Number.isInteger(b) || b < 1 || b > 10000) return fail('bps must be 1–10000 for mode=BPS');
        memo = formatDiceMemo({ action: 'LP_WITHDRAW', bps: b, forceEarly });
      } else {
        memo = formatDiceMemo({ action: 'LP_WITHDRAW', bps: 10000, forceEarly });
      }
      note = forceEarly
        ? 'A 0.000001 POA emergency early-exit trigger (:force=1). If locked, a decaying 10%->1% slash is routed into the Incentive Pool; net payout goes to the signing address.'
        : 'A 0.000001 POA trigger; the payout goes back to the signing address.';
    } else if (tool === 'bank_claim_yield') {
      amount = WITHDRAW_TRIGGER_POA;
      if (!claimShares) {
        return {
          ...base,
          ok: false,
          to: bankAddress,
          amount,
          memo: null,
          reason: 'The claim memo carries the exact share units of your yield. Call bank_claim_yield with {"dry_run": true, "address": <your address>} and use its transferTemplate.',
          error: null
        };
      }
      memo = formatDiceMemo({ action: 'LP_WITHDRAW', shares: String(claimShares), claimYieldOnly: Boolean(claimLocked) });
      note = 'Redeems only the shares worth your yield; principal stays staked (works even while conviction-locked after 1 epoch). The shares change as the bank moves, so build it right after the dry run.';
    }
  } catch (err) {
    return fail(String(err.message || err));
  }
  const total = fromMicros(toMicros(amount) * BigInt(count));
  return {
    ...base,
    kind: 'transfer',
    signedField,
    to: bankAddress,
    amount,
    memo,
    count,
    totalPoa: total,
    transfers: [{ to: bankAddress, amount, memo, count }],
    note
  };
}

/** Human-readable lines (used by prompts and docs). */
export function templateLines(tpl) {
  if (!tpl || tpl.kind !== 'transfer') return [];
  return [
    `   - chain id (cid): ${tpl.chainId}`,
    `   - to (bank address): ${tpl.to}`,
    `   - amount: ${tpl.amount} POA${tpl.count > 1 ? ` each (${tpl.totalPoa} POA in total)` : ''}`,
    `   - memo (exact): ${tpl.memo}`,
    `   - count: ${tpl.count} transfer${tpl.count === 1 ? '' : 's'}${tpl.count > 1 ? ' (consecutive nonces)' : ''}`
  ];
}
