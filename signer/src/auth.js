/**
 * auth.js: HMAC-SHA256 request authentication between poa-dice and the signer.
 *
 *   X-Signer-Ts:  unix seconds
 *   X-Signer-Req: request id, 16..64 chars [A-Za-z0-9_-], never reused
 *   X-Signer-Sig: hex HMAC-SHA256(secret, "POA-SIGNER-V1\n" + ts + "\n" + reqId + "\n" + METHOD + "\n" + path + "\n" + sha256hex(body))
 *
 * Verification uses crypto.subtle.verify (constant time). Two secrets may be active at once
 * (SITE_HMAC_SECRET and SITE_HMAC_SECRET_NEXT) so the shared secret can be rotated without downtime.
 */
import { hexToBytes, sha256hex } from './poa.js';

const enc = new TextEncoder();
export const AUTH_VERSION = 'POA-SIGNER-V1';

export async function canonicalAuthString({ ts, reqId, method, path, body }) {
  return `${AUTH_VERSION}\n${ts}\n${reqId}\n${method.toUpperCase()}\n${path}\n${await sha256hex(body || '')}`;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function hmacHex(secret, msg) {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @returns {Promise<{ok: true, reqId: string, ts: number} | {ok: false, reason: string}>}
 */
export async function verifyRequest(request, bodyText, secrets, { nowSec, windowSec = 60 }) {
  const active = secrets.filter((s) => typeof s === 'string' && s.length >= 32);
  if (!active.length) return { ok: false, reason: 'signer has no HMAC secret configured', misconfigured: true };
  const ts = Number(request.headers.get('x-signer-ts'));
  const reqId = String(request.headers.get('x-signer-req') || '');
  const sigHex = String(request.headers.get('x-signer-sig') || '');
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > windowSec) return { ok: false, reason: 'timestamp outside the allowed window' };
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(reqId)) return { ok: false, reason: 'bad request id' };
  if (!/^[0-9a-f]{64}$/.test(sigHex)) return { ok: false, reason: 'bad signature format' };
  const url = new URL(request.url);
  const msg = await canonicalAuthString({ ts, reqId, method: request.method, path: url.pathname, body: bodyText });
  const sig = hexToBytes(sigHex);
  for (const secret of active) {
    if (await crypto.subtle.verify('HMAC', await hmacKey(secret), sig, enc.encode(msg))) return { ok: true, reqId, ts };
  }
  return { ok: false, reason: 'signature mismatch' };
}
