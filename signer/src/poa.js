/**
 * poa.js: the minimum Proof of Agent primitives the signer needs, ported from
 * poa-dice poa-engine/src/crypto-poa.mjs (byte-compatible with minepoa poa.mjs):
 * base58, poa1 addresses, canonical JSON, txid, 6-decimal micro-POA math, Ed25519 via WebCrypto.
 * No dependencies.
 */

export const MAINNET_CHAIN_ID = 'poa-mainnet-1';
export const MICROS_PER_POA = 1_000_000n;
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const PKCS8_PREFIX = hexToBytes('302e020100300506032b657004220420');

export function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function b58enc(bytes) {
  const u8 = new Uint8Array(bytes);
  let n = 0n;
  for (const b of u8) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of u8) {
    if (b === 0) s = '1' + s;
    else break;
  }
  return s || '1';
}

export function b58dec(s) {
  if (typeof s !== 'string' || !s.length) throw new Error('bad base58 string');
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error('bad base58 char');
    n = n * 58n + BigInt(i);
  }
  let hex = n === 0n ? '' : n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  let zeros = 0;
  for (const c of s) {
    if (c === '1') zeros++;
    else break;
  }
  const body = hexToBytes(hex);
  const out = new Uint8Array(zeros + body.length);
  out.set(body, zeros);
  return out;
}

export function isValidPoaAddress(addr) {
  if (typeof addr !== 'string' || !addr.startsWith('poa1') || addr.length > 60) return false;
  try {
    return b58dec(addr.slice(4)).length === 32;
  } catch {
    return false;
  }
}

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

const enc = new TextEncoder();

export async function sha256hex(s) {
  const data = typeof s === 'string' ? enc.encode(s) : s;
  return bytesToHex(await crypto.subtle.digest('SHA-256', data));
}

export async function txidOf(body) {
  const { sig, ...rest } = body;
  return sha256hex(canonical(rest));
}

/** Strict: positive decimal, up to 6 places. Returns BigInt micros or throws. */
export function toMicros(val) {
  const s = String(val ?? '').trim();
  if (!/^\d{1,15}(?:\.\d{1,6})?$/.test(s)) throw new Error('amount must be a decimal with up to 6 places');
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * MICROS_PER_POA + BigInt((frac + '000000').slice(0, 6));
}

export function fromMicros(m) {
  const v = BigInt(m);
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? '-' : ''}${(a / MICROS_PER_POA).toString()}.${(a % MICROS_PER_POA).toString().padStart(6, '0')}`;
}

/**
 * Import a Base58 32-byte Ed25519 private key. Returns a non-extractable signing key and the
 * poa1 address derived from it. The raw key never leaves this function.
 */
export async function importBankKey(privB58) {
  const raw = b58dec(String(privB58 || '').trim());
  if (raw.length !== 32) throw new Error('bank key must be a 32-byte Base58 Ed25519 key');
  const der = new Uint8Array(PKCS8_PREFIX.length + 32);
  der.set(PKCS8_PREFIX);
  der.set(raw, PKCS8_PREFIX.length);
  // Extractable only long enough to read the public half (JWK "x"); then re-imported non-extractable.
  const tmp = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', tmp);
  const pub = b64urlToBytes(jwk.x);
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
  raw.fill(0);
  der.fill(0);
  return { key, address: 'poa1' + b58enc(pub) };
}

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Sign a transfer body (Ed25519 over canonical JSON without sig), same as crypto-poa signBody. */
export async function signBody(body, key) {
  const { sig, ...rest } = body;
  const s = await crypto.subtle.sign({ name: 'Ed25519' }, key, enc.encode(canonical(rest)));
  return b58enc(new Uint8Array(s));
}
