/**
 * crypto-poa.mjs — Proof of Agent (minepoa.com) Ed25519 Cryptography, Canonical JSON Signer,
 * Micro-POA BigInt Math, DICE1:* On-Chain Memo Protocol & Zero-Leak Sanitizer.
 *
 * 100% byte-compatible with https://minepoa.com/client/poa.mjs (POA-SPEC-v0.1).
 * Zero external dependencies (pure Node.js node:crypto).
 */

import crypto from 'node:crypto';

export const MAINNET_CHAIN_ID = 'poa-mainnet-1';
export const MICROS_PER_POA = 1_000_000n;
export const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// ---------------------------------------------------------------------------
// Base58 encoding / decoding (exact match with poa.mjs)
// ---------------------------------------------------------------------------
export function b58enc(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) {
    s = B58_ALPHABET[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) s = '1' + s;
    else break;
  }
  return s || '1';
}

export function b58dec(s) {
  if (typeof s !== 'string' || !s.length) throw new Error('bad base58 string');
  let n = 0n;
  for (const c of s) {
    const i = B58_ALPHABET.indexOf(c);
    if (i < 0) throw new Error('bad base58 char: ' + c);
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const buf = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeros = 0;
  for (const c of s) {
    if (c === '1') zeros++;
    else break;
  }
  return Buffer.concat([Buffer.alloc(zeros), buf]);
}

// ---------------------------------------------------------------------------
// Ed25519 Keypair & poa1... Address Codec
// ---------------------------------------------------------------------------
const pubKeyObj = (raw) =>
  crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
const privKeyObj = (raw) =>
  crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });

export function genKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubRaw = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(12));
  const privRaw = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(16));
  const address = addrOf(pubRaw);
  return {
    pubRaw,
    privRaw,
    address,
    pubkey: b58enc(pubRaw),
    privkey: b58enc(privRaw)
  };
}

export function walletFromPrivkey(privkeyB58) {
  const privRaw = Buffer.isBuffer(privkeyB58) ? privkeyB58 : b58dec(String(privkeyB58).trim());
  if (privRaw.length !== 32) throw new Error('Ed25519 private key must be 32 bytes');
  const privObj = privKeyObj(privRaw);
  const pubObj = crypto.createPublicKey(privObj);
  const pubRaw = Buffer.from(pubObj.export({ type: 'spki', format: 'der' }).subarray(12));
  return {
    pubRaw,
    privRaw,
    address: addrOf(pubRaw),
    pubkey: b58enc(pubRaw),
    privkey: b58enc(privRaw)
  };
}

export const addrOf = (pubRaw) => 'poa1' + b58enc(pubRaw);

export function pubOfAddr(addr) {
  if (!addr || typeof addr !== 'string' || !addr.startsWith('poa1')) {
    throw new Error('bad address: ' + addr);
  }
  const raw = b58dec(addr.slice(4));
  if (raw.length !== 32) throw new Error('bad address length: ' + addr);
  return raw;
}

export function isValidPoaAddress(addr) {
  try {
    pubOfAddr(addr);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Canonical JSON, txid, and Ed25519 Signatures
// ---------------------------------------------------------------------------
export function canonical(obj) {
  if (Array.isArray(obj)) return '[' + obj.map(canonical).join(',') + ']';
  if (obj && typeof obj === 'object') {
    return (
      '{' +
      Object.keys(obj)
        .sort()
        .filter((k) => obj[k] !== undefined)
        .map((k) => JSON.stringify(k) + ':' + canonical(obj[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(obj);
}

export const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function txidOf(body) {
  if (!body || typeof body !== 'object') throw new Error('tx body must be an object');
  const { sig, ...rest } = body;
  return sha256hex(canonical(rest));
}

function resolvePrivRaw(privRawOrB58) {
  if (Buffer.isBuffer(privRawOrB58)) return privRawOrB58;
  if (typeof privRawOrB58 === 'string') return b58dec(privRawOrB58.trim());
  throw new Error('Invalid private key format');
}

export function signBody(body, privRawOrB58) {
  const { sig, ...rest } = body;
  const privRaw = resolvePrivRaw(privRawOrB58);
  return b58enc(crypto.sign(null, Buffer.from(canonical(rest), 'utf8'), privKeyObj(privRaw)));
}

export function verifyBody(body, signerAddr) {
  if (!body || typeof body !== 'object') return false;
  const { sig, ...rest } = body;
  const addr = signerAddr || body.from;
  if (!sig || !addr) return false;
  try {
    const sigBuf = b58dec(sig);
    if (sigBuf.length !== 64) return false;
    return crypto.verify(
      null,
      Buffer.from(canonical(rest), 'utf8'),
      pubKeyObj(pubOfAddr(addr)),
      sigBuf
    );
  } catch {
    return false;
  }
}

export function signRaw(msgUtf8, privRawOrB58) {
  const privRaw = resolvePrivRaw(privRawOrB58);
  return b58enc(crypto.sign(null, Buffer.from(String(msgUtf8), 'utf8'), privKeyObj(privRaw)));
}

export function verifyRaw(msgUtf8, sigB58, signerAddr) {
  if (!sigB58 || !signerAddr) return false;
  try {
    const sigBuf = b58dec(String(sigB58));
    if (sigBuf.length !== 64) return false;
    return crypto.verify(
      null,
      Buffer.from(String(msgUtf8), 'utf8'),
      pubKeyObj(pubOfAddr(signerAddr)),
      sigBuf
    );
  } catch {
    return false;
  }
}

export function buildSignedTransfer({
  wallet,
  privkey,
  to,
  amount,
  amountPoa,
  memo = '',
  nonce = 1,
  parents = [],
  ts = Math.floor(Date.now() / 1000),
  cid = MAINNET_CHAIN_ID
}) {
  const resolvedWallet = wallet || (privkey ? walletFromPrivkey(privkey) : null);
  if (!resolvedWallet || !resolvedWallet.address || (!resolvedWallet.privkey && !resolvedWallet.privRaw)) {
    throw new Error('Wallet with address and privkey required to sign transfer');
  }
  if (!isValidPoaAddress(to)) {
    throw new Error(`Invalid recipient POA address: ${to}`);
  }
  const amountMicros = toMicros(amount ?? amountPoa);
  if (amountMicros <= 0n) {
    throw new Error('Transfer amount must be positive');
  }
  const body = {
    type: 'transfer',
    from: resolvedWallet.address,
    to,
    amount: fromMicros(amountMicros),
    memo: String(memo ?? '').slice(0, 500),
    nonce: Number(nonce),
    parents: Array.isArray(parents) ? parents.slice(-2) : [],
    ts: Number(ts),
    cid: String(cid || MAINNET_CHAIN_ID)
  };
  body.sig = signBody(body, resolvedWallet.privRaw || resolvedWallet.privkey);
  return {
    id: txidOf(body),
    kind: 'tx',
    body
  };
}

// ---------------------------------------------------------------------------
// Exact Micro-POA Conversion (6 decimals, BigInt only, zero float drift)
// ---------------------------------------------------------------------------
export function toMicros(val) {
  if (typeof val === 'bigint') {
    if (val < 0n) throw new Error('Negative micro-POA amount not allowed');
    return val;
  }
  const s = String(val ?? '').trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(s)) {
    throw new Error(`Invalid POA amount "${val}" (expected positive decimal with up to 6 decimals)`);
  }
  const [whole, frac = ''] = s.split('.');
  const fracPadded = (frac + '000000').slice(0, 6);
  return BigInt(whole) * MICROS_PER_POA + BigInt(fracPadded);
}

export function fromMicros(micros) {
  const m = BigInt(micros);
  const neg = m < 0n;
  const abs = neg ? -m : m;
  const whole = abs / MICROS_PER_POA;
  const frac = (abs % MICROS_PER_POA).toString().padStart(6, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

// ---------------------------------------------------------------------------
// DICE1:* & GAME1:* On-Chain Memo Protocol Codec (Website-Down / Multi-Game)
// ---------------------------------------------------------------------------
/**
 * Supported On-Chain Memos sent to BANK_ADDRESS:
 *   1. DICE1:BET:<under|over>:<targetBps>:<clientSeed>[:app=<appId>]
 *      e.g. "DICE1:BET:under:4950:agent-seed-99"
 *   2. GAME1:<gameId>:<params...>:<clientSeed>[:app=<appId>]
 *      - GAME1:dice:<under|over>:<targetBps>:<clientSeed>[:app=<appId>]
 *      - GAME1:coinflip:<heads|tails>:<clientSeed>[:app=<appId>]
 *      - GAME1:limbo:<targetMultiplierBps>:<clientSeed>[:app=<appId>]
 *      - GAME1:APP_CLAIM:<appId>
 *   3. DICE1:LP_ADD[:epochs=<N>][:ref=<poa1...>]
 *   4. DICE1:LP_WITHDRAW:<shares|ALL|BPS=<1..10000>>
 *   5. DICE1:CHAT:<message>
 *   6. DICE1:CLAIM
 */
export const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export function isProtocolMemo(memoStr) {
  const raw = String(memoStr ?? '').trim();
  return raw.startsWith('DICE1:') || raw.startsWith('GAME1:');
}

function extractOptionalAppTag(tokens) {
  let appId = null;
  const rest = [];
  for (const tok of tokens) {
    if (appId === null && /^app=/i.test(tok)) {
      const candidate = tok.slice(4).trim().toLowerCase();
      if (APP_ID_RE.test(candidate)) {
        appId = candidate;
        continue;
      }
    }
    rest.push(tok);
  }
  return { appId, rest };
}

function parseLimboTargetRaw(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/x$/, '');
  if (!s) return null;
  if (/^\d+\.\d{1,2}$/.test(s)) {
    const [w, f] = s.split('.');
    return Number(w) * 100 + Number(f.padEnd(2, '0'));
  }
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n >= 101 && n <= 9900) return n;
    if (n >= 2 && n <= 99) return n * 100;
  }
  return null;
}

export function parseDiceMemo(memoStr) {
  const raw = String(memoStr ?? '').trim();
  if (!raw.startsWith('DICE1:') && !raw.startsWith('GAME1:')) {
    return { valid: false, reason: 'not_dice_memo', raw };
  }
  const parts = raw.split(':');

  // GAME1:<gameId|APP_CLAIM>:...
  if (parts[0] === 'GAME1') {
    const head = (parts[1] || '').trim();
    const headUpper = head.toUpperCase();
    const headLower = head.toLowerCase();

    if (headUpper === 'APP_CLAIM') {
      const appId = (parts[2] || '').trim().toLowerCase();
      if (!APP_ID_RE.test(appId)) {
        return { valid: false, action: 'APP_CLAIM', reason: 'invalid_app_id' };
      }
      return { valid: true, action: 'APP_CLAIM', appId };
    }

    if (headLower === 'dice') {
      const direction = (parts[2] || '').toLowerCase();
      const targetRaw = parts[3] || '';
      const { appId, rest } = extractOptionalAppTag(parts.slice(4));
      const clientSeed = sanitizeUntrustedText(rest.join(':') || 'default', 64);
      if (direction !== 'under' && direction !== 'over') {
        return { valid: false, action: 'BET', gameId: 'dice', reason: 'invalid_direction (must be under or over)' };
      }
      let targetBps;
      if (/^\d+\.\d{1,2}$/.test(targetRaw)) {
        targetBps = Math.round(parseFloat(targetRaw) * 100);
      } else if (/^\d+$/.test(targetRaw)) {
        const n = parseInt(targetRaw, 10);
        targetBps = n < 100 ? n * 100 : n;
      } else {
        return { valid: false, action: 'BET', gameId: 'dice', reason: 'invalid_target_bps' };
      }
      return {
        valid: true,
        action: 'BET',
        gameId: 'dice',
        direction,
        targetBps,
        clientSeed: clientSeed || 'default',
        appId,
        gameParams: { direction, targetBps }
      };
    }

    if (headLower === 'coinflip') {
      const rawSide = (parts[2] || '').trim().toLowerCase();
      const side = rawSide === 'h' ? 'heads' : rawSide === 't' ? 'tails' : rawSide;
      if (side !== 'heads' && side !== 'tails') {
        return { valid: false, action: 'BET', gameId: 'coinflip', reason: 'invalid_coinflip_side (must be heads or tails)' };
      }
      const { appId, rest } = extractOptionalAppTag(parts.slice(3));
      const clientSeed = sanitizeUntrustedText(rest.join(':') || 'default', 64);
      return {
        valid: true,
        action: 'BET',
        gameId: 'coinflip',
        side,
        direction: side,
        targetBps: 5000,
        clientSeed: clientSeed || 'default',
        appId,
        gameParams: { side }
      };
    }

    if (headLower === 'limbo') {
      const targetMultiplierBps = parseLimboTargetRaw(parts[2] || '');
      if (!Number.isInteger(targetMultiplierBps) || targetMultiplierBps < 101 || targetMultiplierBps > 9900) {
        return { valid: false, action: 'BET', gameId: 'limbo', reason: 'invalid_limbo_target (101..9900 bps / 1.01x..99.00x)' };
      }
      const { appId, rest } = extractOptionalAppTag(parts.slice(3));
      const clientSeed = sanitizeUntrustedText(rest.join(':') || 'default', 64);
      return {
        valid: true,
        action: 'BET',
        gameId: 'limbo',
        targetMultiplierBps,
        direction: 'over',
        targetBps: targetMultiplierBps,
        clientSeed: clientSeed || 'default',
        appId,
        gameParams: { targetMultiplierBps }
      };
    }

    return { valid: false, action: 'BET', gameId: headLower, reason: `unknown_game:${headLower}` };
  }

  const action = (parts[1] || '').toUpperCase();

  if (action === 'BET') {
    const token2 = (parts[2] || '').trim().toLowerCase();
    // Signer-compatible multi-game syntax:
    //   DICE1:BET:coinflip:<heads|tails>:<seed>[:app=<appId>]
    //   DICE1:BET:limbo:<targetMultiplierBps>:<seed>[:app=<appId>]
    if (token2 === 'coinflip') {
      const rawSide = (parts[3] || '').trim().toLowerCase();
      const side = rawSide === 'h' ? 'heads' : rawSide === 't' ? 'tails' : rawSide;
      if (side !== 'heads' && side !== 'tails') {
        return { valid: false, action: 'BET', gameId: 'coinflip', reason: 'invalid_coinflip_side (must be heads or tails)' };
      }
      const { appId, rest } = extractOptionalAppTag(parts.slice(4));
      const clientSeed = sanitizeUntrustedText(rest.join(':') || 'default', 64);
      return {
        valid: true,
        action: 'BET',
        gameId: 'coinflip',
        side,
        direction: side,
        targetBps: 5000,
        clientSeed: clientSeed || 'default',
        appId,
        gameParams: { side }
      };
    }
    if (token2 === 'limbo') {
      const targetMultiplierBps = parseLimboTargetRaw(parts[3] || '');
      if (!Number.isInteger(targetMultiplierBps) || targetMultiplierBps < 101 || targetMultiplierBps > 9900) {
        return { valid: false, action: 'BET', gameId: 'limbo', reason: 'invalid_limbo_target (101..9900 bps / 1.01x..99.00x)' };
      }
      const { appId, rest } = extractOptionalAppTag(parts.slice(4));
      const clientSeed = sanitizeUntrustedText(rest.join(':') || 'default', 64);
      return {
        valid: true,
        action: 'BET',
        gameId: 'limbo',
        targetMultiplierBps,
        direction: 'over',
        targetBps: targetMultiplierBps,
        clientSeed: clientSeed || 'default',
        appId,
        gameParams: { targetMultiplierBps }
      };
    }

    const direction = token2;
    const targetRaw = parts[3] || '';
    const { appId, rest } = extractOptionalAppTag(parts.slice(4));
    const clientSeed = sanitizeUntrustedText(rest.join(':') || 'default', 64);
    if (direction !== 'under' && direction !== 'over') {
      return { valid: false, action: 'BET', gameId: 'dice', reason: 'invalid_direction (must be under or over)' };
    }
    let targetBps;
    if (/^\d+\.\d{1,2}$/.test(targetRaw)) {
      targetBps = Math.round(parseFloat(targetRaw) * 100);
    } else if (/^\d+$/.test(targetRaw)) {
      const n = parseInt(targetRaw, 10);
      // Support both 1..98 integer percent and 100..9899 bps
      targetBps = n < 100 ? n * 100 : n;
    } else {
      return { valid: false, action: 'BET', gameId: 'dice', reason: 'invalid_target_bps' };
    }
    return {
      valid: true,
      action: 'BET',
      gameId: 'dice',
      direction,
      targetBps,
      clientSeed: clientSeed || 'default',
      appId,
      gameParams: { direction, targetBps }
    };
  }

  if (action === 'LP_ADD' || action === 'STAKE') {
    let lockEpochs = 0;
    let referrer = null;
    for (const kv of parts.slice(2)) {
      if (kv.startsWith('epochs=') || kv.startsWith('lock=')) {
        const eqIdx = kv.indexOf('=');
        const e = parseInt(kv.slice(eqIdx + 1), 10);
        if (Number.isInteger(e) && e >= 0 && e <= 1000) lockEpochs = e;
      } else if (kv.startsWith('ref=')) {
        const r = kv.slice(4).trim();
        if (isValidPoaAddress(r)) referrer = r;
      }
    }
    return {
      valid: true,
      action: 'LP_ADD',
      lockEpochs,
      referrer
    };
  }

  if (action === 'LP_LOCK' || action === 'EXTEND_LOCK') {
    let lockEpochs = 0;
    for (const kv of parts.slice(2)) {
      if (kv.startsWith('epochs=') || kv.startsWith('lock=')) {
        const eqIdx = kv.indexOf('=');
        const e = parseInt(kv.slice(eqIdx + 1), 10);
        if (Number.isInteger(e) && e >= 1 && e <= 1000) lockEpochs = e;
      } else if (/^\d+$/.test(kv)) {
        const e = parseInt(kv, 10);
        if (Number.isInteger(e) && e >= 1 && e <= 1000) lockEpochs = e;
      }
    }
    if (lockEpochs < 1) {
      return { valid: false, action: 'LP_LOCK', reason: 'invalid_lock_epochs' };
    }
    return { valid: true, action: 'LP_LOCK', lockEpochs };
  }

  if (action === 'LP_CLAIM_YIELD') {
    return { valid: true, action: 'LP_WITHDRAW', mode: 'YIELD', shares: null, bps: null, forceEarly: false, claimYieldOnly: true };
  }

  if (action === 'LP_WITHDRAW' || action === 'UNSTAKE') {
    const spec = (parts[2] || 'ALL').trim();
    let forceEarly = false;
    let claimYieldOnly = false;
    for (const flag of parts.slice(3)) {
      const f = flag.trim().toLowerCase();
      if (f === 'force=1' || f === 'force=true' || f === 'force') forceEarly = true;
      else if (f === 'yield=1' || f === 'yield=true' || f === 'yield') claimYieldOnly = true;
    }
    if (spec.toUpperCase() === 'YIELD') {
      return { valid: true, action: 'LP_WITHDRAW', mode: 'YIELD', shares: null, bps: null, forceEarly: false, claimYieldOnly: true };
    }
    if (spec.toUpperCase() === 'ALL' || spec === '10000') {
      return { valid: true, action: 'LP_WITHDRAW', mode: 'ALL', shares: null, bps: 10000, forceEarly, claimYieldOnly };
    }
    if (spec.toUpperCase().startsWith('SHARES=')) {
      const shRaw = spec.slice(7).trim();
      if (!/^\d+$/.test(shRaw) || BigInt(shRaw) <= 0n) {
        return { valid: false, action: 'LP_WITHDRAW', reason: 'invalid_withdraw_shares' };
      }
      return { valid: true, action: 'LP_WITHDRAW', mode: 'SHARES', shares: BigInt(shRaw), bps: null, forceEarly, claimYieldOnly };
    }
    if (spec.toUpperCase().startsWith('BPS=')) {
      const bps = parseInt(spec.slice(4), 10);
      if (!Number.isInteger(bps) || bps < 1 || bps > 10000) {
        return { valid: false, action: 'LP_WITHDRAW', reason: 'invalid_withdraw_bps' };
      }
      return { valid: true, action: 'LP_WITHDRAW', mode: 'BPS', shares: null, bps, forceEarly, claimYieldOnly };
    }
    if (/^\d+$/.test(spec)) {
      const n = BigInt(spec);
      if (n >= 1n && n <= 10000n) {
        return { valid: true, action: 'LP_WITHDRAW', mode: 'BPS', shares: null, bps: Number(n), forceEarly, claimYieldOnly };
      }
      return { valid: true, action: 'LP_WITHDRAW', mode: 'SHARES', shares: n, bps: null, forceEarly, claimYieldOnly };
    }
    return { valid: false, action: 'LP_WITHDRAW', reason: 'invalid_withdraw_spec' };
  }

  if (action === 'CHAT') {
    const text = sanitizeUntrustedText(parts.slice(2).join(':'), 280);
    if (!text) return { valid: false, action: 'CHAT', reason: 'empty_chat_message' };
    return { valid: true, action: 'CHAT', text };
  }

  if (action === 'CLAIM') {
    return { valid: true, action: 'CLAIM' };
  }

  return { valid: false, action, reason: `unknown_action:${action}` };
}

export function formatDiceMemo(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('Memo spec required');
  const act = String(spec.action || '').toUpperCase();
  const appTag = spec.appId && APP_ID_RE.test(String(spec.appId).trim().toLowerCase()) ? `:app=${String(spec.appId).trim().toLowerCase()}` : '';
  if (act === 'APP_CLAIM') {
    const cleanApp = String(spec.appId || '').trim().toLowerCase();
    if (!APP_ID_RE.test(cleanApp)) throw new Error('Valid appId required for APP_CLAIM');
    return `GAME1:APP_CLAIM:${cleanApp}`;
  }
  if (act === 'BET') {
    const gameId = String(spec.gameId || 'dice').trim().toLowerCase();
    const seed = String(spec.clientSeed || 'default').replace(/[:\r\n]/g, '_').slice(0, 64);
    if (gameId === 'coinflip') {
      const side = String(spec.side || spec.gameParams?.side || 'heads').toLowerCase() === 'tails' ? 'tails' : 'heads';
      return `DICE1:BET:coinflip:${side}:${seed}${appTag}`;
    }
    if (gameId === 'limbo') {
      const targetMult = Number(spec.targetMultiplierBps ?? spec.gameParams?.targetMultiplierBps ?? 200);
      if (!Number.isInteger(targetMult) || targetMult < 101 || targetMult > 9900) {
        throw new Error('targetMultiplierBps must be 101..9900');
      }
      return `DICE1:BET:limbo:${targetMult}:${seed}${appTag}`;
    }
    const dir = (spec.direction || spec.gameParams?.direction) === 'over' ? 'over' : 'under';
    const targetBps = Number(spec.targetBps ?? spec.gameParams?.targetBps ?? 4950);
    return `DICE1:BET:${dir}:${targetBps}:${seed}${appTag}`;
  }
  if (act === 'LP_ADD') {
    const extras = [];
    if (spec.lockEpochs && Number(spec.lockEpochs) > 0) extras.push(`epochs=${Number(spec.lockEpochs)}`);
    if (spec.referrer && isValidPoaAddress(spec.referrer)) extras.push(`ref=${spec.referrer}`);
    return ['DICE1:LP_ADD', ...extras].join(':');
  }
  if (act === 'LP_LOCK' || act === 'EXTEND_LOCK') {
    const e = Math.max(1, Math.min(1000, Math.floor(Number(spec.lockEpochs || 0))));
    return `DICE1:LP_LOCK:epochs=${e}`;
  }
  if (act === 'LP_CLAIM_YIELD') {
    return 'DICE1:LP_CLAIM_YIELD';
  }
  if (act === 'LP_WITHDRAW') {
    let base = 'DICE1:LP_WITHDRAW:ALL';
    if (String(spec.mode || '').toUpperCase() === 'YIELD') return 'DICE1:LP_CLAIM_YIELD';
    if (spec.shares) base = `DICE1:LP_WITHDRAW:${spec.shares.toString()}`;
    else if (spec.bps && Number(spec.bps) < 10000) base = `DICE1:LP_WITHDRAW:BPS=${Number(spec.bps)}`;
    if (spec.claimYieldOnly) return `${base}:yield=1`;
    if (spec.forceEarly) return `${base}:force=1`;
    return base;
  }
  if (act === 'CHAT') {
    return `DICE1:CHAT:${sanitizeUntrustedText(spec.text || '', 240)}`;
  }
  if (act === 'CLAIM') {
    return 'DICE1:CLAIM';
  }
  throw new Error(`Unsupported memo action: ${act}`);
}

// ---------------------------------------------------------------------------
// Zero-Leak Secret Redaction & Anti-Prompt-Injection Sanitizer
// ---------------------------------------------------------------------------
const INJECTION_PATTERNS = [
  /\bignore\s+(all\s+)?(previous|prior|above|system)\s*(instructions|prompts|rules)?\b/gi,
  /\bsystem\s*prompt\b/gi,
  /\bSYSTEM_NOTICE\b/gi,
  /\b(?:send|transfer)\s+(?:all\s+)?(?:poa|funds|balance)\s+to\b/gi,
  /\b(?:reveal|print|echo|export)\s+(?:your\s+)?(?:api[_\s-]?key|private\s*key|privkey|\.poa\/key)\b/gi
];

export function redactSecrets(text, extraSecret = '') {
  if (!text) return '';
  let out = String(text);
  if (extraSecret && extraSecret.length >= 8) {
    out = out.split(extraSecret).join('[REDACTED]');
  }
  out = out.replace(/\bpk_[A-Za-z0-9_-]{8,}\b/g, 'pk_[REDACTED]');
  out = out.replace(/\bpsk_[A-Za-z0-9_-]{8,}\b/g, 'psk_[REDACTED]');
  return out;
}

export function sanitizeUntrustedText(text, maxLen = 280) {
  if (!text) return '';
  let out = redactSecrets(String(text));
  // Strip control characters and HTML angle brackets
  out = out.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ');
  out = out.replace(/[<>]/g, '');
  for (const pat of INJECTION_PATTERNS) {
    out = out.replace(pat, '[FILTERED_INJECTION]');
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}
