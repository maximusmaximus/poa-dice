// @ts-nocheck
/**
 * remote-signer.mjs: optional remote bank signer (the poa-dice-signer Cloudflare Worker).
 *
 * Mode is chosen from the environment at boot:
 *   remote  POA_DICE_SIGNER_URL and POA_DICE_SIGNER_HMAC are both set. The site holds no bank key:
 *           every bank payout is sent to the Worker, which checks it and signs it. The local key
 *           (POA_DICE_BANK_PRIVKEY / key file) is not loaded in this mode.
 *   local   otherwise. Today's behaviour: the bank key from bank-key.mjs signs in-process.
 *
 * Health reports only the mode and SET/MISSING for the two variables; never their values.
 *
 * Request contract (POST <url>/v1/sign-transfer, JSON):
 *   { orderId, gen, kind, sourceTxid, to, amount, memo, nonce, parents, ts, cid }
 * Auth headers: X-Signer-Ts, X-Signer-Req, X-Signer-Sig =
 *   hex HMAC-SHA256(secret, "POA-SIGNER-V1\n" + ts + "\n" + reqId + "\n" + "POST" + "\n" + path + "\n" + sha256hex(body))
 * Response 200: { ok: true, id, kind: "tx", body, repeat, policy }; errors: { ok: false, error, reason }.
 * Every signed body is verified here before use: same fields as requested, from = bank, txid and
 * Ed25519 signature valid for the bank address.
 */
import crypto from 'node:crypto';
import { buildSignedTransfer, fromMicros, isValidPoaAddress, toMicros, txidOf, verifyBody } from './crypto-poa.mjs';
import { BANK_ADDRESS_ENV, loadBankWallet } from './bank-key.mjs';

export const SIGNER_URL_ENV = 'POA_DICE_SIGNER_URL';
export const SIGNER_HMAC_ENV = 'POA_DICE_SIGNER_HMAC';
/** The live house bank. The Worker is pinned to it as well. */
export const LIVE_BANK_ADDRESS = 'poa1Cb7xuTy5QhCXvg65noJSxTebgkWwyVDTN9eqgM9h2xnd';
export const AUTH_VERSION = 'POA-SIGNER-V1';
const SIGN_PATH = '/v1/sign-transfer';

const isSet = (v) => typeof v === 'string' && v.trim().length > 0;

export function signerMode(env = process.env) {
  return isSet(env[SIGNER_URL_ENV]) && isSet(env[SIGNER_HMAC_ENV]) ? 'remote' : 'local';
}

/** Health block: mode plus SET/MISSING only. */
export function signerHealth(env = process.env) {
  return {
    mode: signerMode(env),
    [SIGNER_URL_ENV]: isSet(env[SIGNER_URL_ENV]) ? 'SET' : 'MISSING',
    [SIGNER_HMAC_ENV]: isSet(env[SIGNER_HMAC_ENV]) ? 'SET' : 'MISSING'
  };
}

export class RemoteSignerError extends Error {
  constructor(message, { code = 'REMOTE_SIGNER', status = 0, retryable = true } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

function validateUrl(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    return null;
  }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return null;
  return u.origin;
}

const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

export class RemoteSigner {
  #secret;
  constructor({ url, secret, bankAddress, fetchImpl = globalThis.fetch, timeoutMs = 15000, now = () => Date.now() }) {
    const origin = validateUrl(url);
    if (!origin) throw new RemoteSignerError(`${SIGNER_URL_ENV} must be an https URL`, { code: 'SIGNER_URL_INVALID', retryable: false });
    if (!isSet(secret) || String(secret).trim().length < 32) {
      throw new RemoteSignerError(`${SIGNER_HMAC_ENV} must be at least 32 characters`, { code: 'SIGNER_HMAC_INVALID', retryable: false });
    }
    this.origin = origin;
    this.#secret = String(secret).trim();
    this.bankAddress = bankAddress;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.stats = { calls: 0, ok: 0, failed: 0, lastError: null, lastOkAt: null };
  }

  toJSON() {
    return { mode: 'remote' };
  }

  headersFor(method, path, bodyText) {
    const ts = Math.floor(this.now() / 1000);
    const reqId = `pd_${crypto.randomBytes(16).toString('hex')}`;
    const msg = `${AUTH_VERSION}\n${ts}\n${reqId}\n${method}\n${path}\n${sha256hex(bodyText)}`;
    const sig = crypto.createHmac('sha256', this.#secret).update(msg).digest('hex');
    return { 'content-type': 'application/json', 'x-signer-ts': String(ts), 'x-signer-req': reqId, 'x-signer-sig': sig };
  }

  /**
   * Ask the Worker to sign one bank payout. Returns { id, kind: 'tx', body } exactly like
   * buildSignedTransfer, after verifying it. Throws RemoteSignerError otherwise.
   */
  async signTransfer({ orderId, gen = 0, kind, sourceTxid, to, amount, memo, nonce, parents = [], ts, cid }) {
    const req = {
      orderId,
      gen: Number(gen) || 0,
      kind,
      sourceTxid,
      to,
      amount: fromMicros(toMicros(amount)),
      memo: String(memo ?? '').slice(0, 500),
      nonce: Number(nonce),
      parents: Array.isArray(parents) ? parents.slice(-2) : [],
      ts: Number.isInteger(ts) ? ts : Math.floor(this.now() / 1000),
      cid
    };
    const bodyText = JSON.stringify(req);
    this.stats.calls += 1;
    let res;
    let j;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      res = await this.fetch(`${this.origin}${SIGN_PATH}`, { method: 'POST', headers: this.headersFor('POST', SIGN_PATH, bodyText), body: bodyText, signal: ctl.signal });
      j = await res.json().catch(() => null);
    } catch (err) {
      throw this.#fail(new RemoteSignerError(`remote signer unreachable (${String(err?.name === 'AbortError' ? 'timeout' : err?.message || err).slice(0, 80)})`, { code: 'UNREACHABLE' }));
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok || !j || j.ok !== true) {
      const code = String(j?.error || `HTTP_${res.status}`).slice(0, 40);
      const reason = String(j?.reason || '').slice(0, 160);
      // 4xx policy refusals are not fixed by retrying the same request; 409/423/429/5xx may clear later.
      const retryable = res.status >= 500 || [409, 423, 429].includes(res.status);
      throw this.#fail(new RemoteSignerError(`remote signer refused: ${code}${reason ? ` (${reason})` : ''}`, { code, status: res.status, retryable }));
    }
    const body = j.body;
    const want = { type: 'transfer', from: this.bankAddress, to: req.to, amount: req.amount, memo: req.memo, nonce: req.nonce, ts: req.ts, cid: req.cid };
    const mismatch =
      !body ||
      typeof body !== 'object' ||
      Object.keys(body).sort().join(',') !== 'amount,cid,from,memo,nonce,parents,sig,to,ts,type' ||
      Object.entries(want).some(([k, v]) => body[k] !== v) ||
      JSON.stringify(body.parents) !== JSON.stringify(req.parents);
    if (mismatch) throw this.#fail(new RemoteSignerError('remote signer returned a body that does not match the request', { code: 'BAD_RESPONSE', retryable: false }));
    if (txidOf(body) !== j.id || !verifyBody(body, this.bankAddress)) {
      throw this.#fail(new RemoteSignerError('remote signer returned an invalid signature or txid', { code: 'BAD_SIGNATURE', retryable: false }));
    }
    this.stats.ok += 1;
    this.stats.lastOkAt = this.now();
    this.stats.lastError = null;
    return { id: j.id, kind: 'tx', body };
  }

  #fail(err) {
    this.stats.failed += 1;
    this.stats.lastError = err.code;
    return err;
  }
}

function addressOnlyWallet(address, remoteSigner) {
  const w = { address };
  Object.defineProperty(w, 'remoteSigner', { value: remoteSigner, enumerable: false });
  Object.defineProperty(w, 'toJSON', { value: () => ({ address }), enumerable: false });
  return Object.freeze(w);
}

/**
 * Same result shape as loadBankWallet. In remote mode the wallet has the bank address and a
 * non-enumerable remoteSigner, and no private key; in local mode this is loadBankWallet.
 */
export function loadBankSigner({ env = process.env, allowEphemeral = false, fetchImpl } = {}) {
  if (signerMode(env) !== 'remote') return { ...loadBankWallet({ env, allowEphemeral }), mode: 'local' };
  const address = String(env[BANK_ADDRESS_ENV] || '').trim() || LIVE_BANK_ADDRESS;
  if (!isValidPoaAddress(address)) {
    return { wallet: null, status: 'BANK_ADDRESS_MISMATCH', source: 'remote', mode: 'remote', error: `${BANK_ADDRESS_ENV} is not a valid poa1 address` };
  }
  let signer;
  try {
    signer = new RemoteSigner({ url: env[SIGNER_URL_ENV], secret: env[SIGNER_HMAC_ENV], bankAddress: address, fetchImpl });
  } catch (err) {
    return { wallet: null, status: 'SIGNER_CONFIG_INVALID', source: 'remote', mode: 'remote', error: err.message };
  }
  return { wallet: addressOnlyWallet(address, signer), status: 'OK', source: 'remote', mode: 'remote', error: null };
}

/**
 * Sign one bank payout record: the remote signer when the wallet carries one, otherwise the local
 * key through buildSignedTransfer (unchanged behaviour).
 */
export async function signBankPayout({ wallet, rec, nonce, parents, cid }) {
  if (wallet && wallet.remoteSigner) {
    return wallet.remoteSigner.signTransfer({
      orderId: rec.orderId,
      gen: rec.resigns || 0,
      kind: rec.kind,
      sourceTxid: rec.sourceTxid,
      to: rec.to,
      amount: rec.amountPoa,
      memo: rec.memo,
      nonce,
      parents,
      cid
    });
  }
  return buildSignedTransfer({ wallet, to: rec.to, amount: rec.amountPoa, memo: rec.memo, nonce, parents, cid });
}
