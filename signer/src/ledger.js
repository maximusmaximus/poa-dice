/**
 * ledger.js: SignerLedger, a single SQLite-backed Durable Object instance (id "bank").
 * It holds the only signing path. Cloudflare runs at most one live instance per id and the
 * decide-sign-record step runs inside blockConcurrencyWhile, so two requests can never both get
 * a signature for conflicting payouts.
 *
 * Rules (in addition to the stateless checks in policy.js and chain.js):
 *  - request ids are single-use (replay guard)
 *  - one order never gets live signatures at two different nonces: re-signing an order at a new
 *    nonce needs proof from minepoa that every earlier signature for it was rejected, or a one-time
 *    admin allowance (allow-resign)
 *  - a nonce signed for one order is never signed for another order unless the earlier tx was rejected
 *  - one payout order per source tx (wins and refunds share a group)
 *  - gen never goes backwards; nonce never jumps more than NONCE_AHEAD past the highest signed nonce
 *  - rolling hour/day caps over the first signature of each order
 *  - pause / resume (admin), and auto-pause after repeated suspicious denials
 * Never stores the key, the HMAC secret or request headers.
 */
import { DurableObject } from 'cloudflare:workers';
import { canonical, fromMicros, importBankKey, signBody, txidOf } from './poa.js';
import { LIVE_BANK_ADDRESS, policyConfig, transferBody } from './policy.js';
import { receiptStatus } from './chain.js';

export const SIGNER_VERSION = '1.2.0';
const SUSPICIOUS = new Set(['KIND', 'DESTINATION', 'ORDER_BINDING', 'MEMO', 'SOURCE_MISMATCH', 'NONCE_TAKEN', 'ORDER_ALREADY_PAID', 'DUPLICATE_SOURCE', 'SHAPE']);
const AUTO_PAUSE_COUNT = 5;
const AUTO_PAUSE_WINDOW_SEC = 600;

const group = (kind) =>
  kind === 'BET_WIN_PAYOUT' || kind === 'SAFE_REFUND'
    ? 'BET'
    : kind === 'LP_WITHDRAW_PAYOUT'
      ? 'LP'
      : kind === 'BUILDER_FEE_PAYOUT'
        ? 'BUILDER'
        : 'DEV';
const err = (status, code, reason) => ({ ok: false, status, code, reason });

/** The address this deployment must sign for. Production is pinned to the live bank. */
export function expectedBankAddress(env) {
  if (env.TEST_MODE === '1') return String(env.BANK_ADDRESS || '');
  return LIVE_BANK_ADDRESS;
}

export class SignerLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.cfg = policyConfig(env);
    this._signer = null;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS requests (req_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sigs (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, gen INTEGER NOT NULL,
          kind TEXT NOT NULL, source_txid TEXT NOT NULL, to_addr TEXT NOT NULL, amount_micros TEXT NOT NULL,
          nonce INTEGER NOT NULL, txid TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS sigs_order ON sigs(order_id);
        CREATE TABLE IF NOT EXISTS nonces (nonce INTEGER PRIMARY KEY, order_id TEXT NOT NULL, txid TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS spend (order_id TEXT PRIMARY KEY, amount_micros TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sources (grp TEXT NOT NULL, source_txid TEXT NOT NULL, order_id TEXT NOT NULL, PRIMARY KEY (grp, source_txid));
        CREATE TABLE IF NOT EXISTS allow_resign (order_id TEXT NOT NULL, gen INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (order_id, gen));
        CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, req_id TEXT, order_id TEXT, kind TEXT,
          to_addr TEXT, amount TEXT, nonce INTEGER, txid TEXT, decision TEXT NOT NULL, code TEXT, reason TEXT);
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      `);
    });
  }

  _now() {
    return Math.floor(Date.now() / 1000);
  }

  _meta(k) {
    const r = this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0];
    return r ? r.v : null;
  }

  _setMeta(k, v) {
    if (v === null) this.sql.exec('DELETE FROM meta WHERE k = ?', k);
    else this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v));
  }

  _audit(row) {
    this.sql.exec(
      'INSERT INTO audit (at, req_id, order_id, kind, to_addr, amount, nonce, txid, decision, code, reason) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      this._now(),
      row.reqId ?? null,
      row.orderId ?? null,
      row.kind ?? null,
      row.to ?? null,
      row.amount ?? null,
      row.nonce ?? null,
      row.txid ?? null,
      row.decision,
      row.code ?? null,
      row.reason ? String(row.reason).slice(0, 300) : null
    );
  }

  /** Load the key once per instance; refuse to run if it is not the pinned bank. */
  async _getSigner() {
    if (this._signer) return this._signer;
    const expected = expectedBankAddress(this.env);
    if (!this.env.BANK_PRIVKEY) return err(503, 'MISCONFIGURED', 'BANK_PRIVKEY is MISSING');
    if (!expected) return err(503, 'MISCONFIGURED', 'no pinned bank address');
    if (this.env.BANK_ADDRESS && this.env.BANK_ADDRESS !== expected) return err(503, 'MISCONFIGURED', 'BANK_ADDRESS var does not match the pinned bank');
    let imported;
    try {
      imported = await importBankKey(this.env.BANK_PRIVKEY);
    } catch {
      return err(503, 'MISCONFIGURED', 'BANK_PRIVKEY is not a valid Base58 Ed25519 key');
    }
    if (imported.address !== expected) return err(503, 'MISCONFIGURED', 'BANK_PRIVKEY is not the key for the pinned bank address');
    this._signer = imported;
    return imported;
  }

  /** Single-use request ids. Returns false on replay. */
  async claimRequest(reqId) {
    const now = this._now();
    this.sql.exec('DELETE FROM requests WHERE at < ?', now - 86400);
    const seen = this.sql.exec('SELECT 1 FROM requests WHERE req_id = ?', reqId).toArray().length > 0;
    if (seen) return false;
    this.sql.exec('INSERT INTO requests (req_id, at) VALUES (?, ?)', reqId, now);
    return true;
  }

  /** Record a denial decided outside the object (stateless checks); may auto-pause. */
  async recordDenial(row) {
    this._audit({ ...row, decision: 'deny' });
    if (!SUSPICIOUS.has(row.code)) return { paused: Boolean(this._meta('paused')) };
    const since = this._now() - AUTO_PAUSE_WINDOW_SEC;
    const codes = [...SUSPICIOUS].map(() => '?').join(',');
    const n = this.sql.exec(`SELECT COUNT(*) AS n FROM audit WHERE decision = 'deny' AND at >= ? AND code IN (${codes})`, since, ...SUSPICIOUS).one().n;
    if (n >= AUTO_PAUSE_COUNT && !this._meta('paused')) {
      this._setMeta('paused', `auto: ${n} suspicious denials in ${AUTO_PAUSE_WINDOW_SEC / 60} min`);
      this._audit({ decision: 'pause', code: 'AUTO_PAUSE', reason: this._meta('paused') });
    }
    return { paused: Boolean(this._meta('paused')) };
  }

  _spent(sinceSec) {
    let s = 0n;
    for (const r of this.sql.exec('SELECT amount_micros FROM spend WHERE at >= ?', sinceSec)) s += BigInt(r.amount_micros);
    return s;
  }

  /**
   * Decide, sign and record one normalized request (see policy.validateSignRequest).
   * Earlier-signature checks that need minepoa receipts are fetched outside the critical section,
   * then the decision is re-made with those answers.
   */
  async signTransfer(n, reqId) {
    const signer = await this._getSigner();
    if (signer.ok === false) {
      this._audit({ reqId, orderId: n.orderId, kind: n.kind, decision: 'deny', code: signer.code, reason: signer.reason });
      return signer;
    }
    const proofs = {};
    for (let round = 0; round < 4; round++) {
      let r;
      await this.ctx.blockConcurrencyWhile(async () => {
        try {
          r = await this._attempt(n, reqId, signer, proofs);
        } catch (e) {
          r = err(500, 'INTERNAL', String(e?.message || e).slice(0, 120));
        }
      });
      if (r.need) {
        for (const t of r.need) proofs[t] = await receiptStatus(t, { cfg: this.cfg });
        continue;
      }
      if (!r.ok) {
        await this.recordDenial({ reqId, orderId: n.orderId, kind: n.kind, to: n.to, amount: n.amount, nonce: n.nonce, code: r.code, reason: r.reason });
      }
      return r;
    }
    return err(503, 'CHAIN_BUSY', 'could not confirm earlier signatures on minepoa; retry later');
  }

  async _attempt(n, reqId, signer, proofs) {
    const paused = this._meta('paused');
    if (paused) return err(423, 'PAUSED', `signer is paused (${paused})`);
    const now = this._now();
    const rows = this.sql.exec('SELECT gen, nonce, txid, body FROM sigs WHERE order_id = ? ORDER BY id', n.orderId).toArray();
    const maxGen = rows.reduce((m, r) => Math.max(m, r.gen), -1);
    if (n.gen < maxGen) return err(409, 'STALE_GEN', `order already signed at gen ${maxGen}`);
    const allowed = this.sql.exec('SELECT 1 FROM allow_resign WHERE order_id = ? AND gen = ?', n.orderId, n.gen).toArray().length > 0;
    const need = [];

    // One order, one live nonce.
    const earlier = [...new Set(rows.filter((r) => r.nonce !== n.nonce).map((r) => r.txid))];
    if (!allowed) {
      for (const t of earlier) {
        const p = proofs[t];
        if (p === undefined) need.push(t);
        else if (p === 'landed') return err(409, 'ORDER_ALREADY_PAID', `order was already paid by ${t.slice(0, 16)}`);
        else if (p !== 'rejected') return err(409, 'ORDER_ALREADY_SIGNED', `order has a signed payout ${t.slice(0, 16)} at another nonce that could still land`);
      }
    }
    // One nonce, one order.
    const held = this.sql.exec('SELECT order_id, txid FROM nonces WHERE nonce = ?', n.nonce).toArray()[0];
    if (held && held.order_id !== n.orderId) {
      const p = proofs[held.txid];
      if (p === undefined) need.push(held.txid);
      else if (p !== 'rejected') return err(409, 'NONCE_TAKEN', `nonce ${n.nonce} is already signed for another order`);
    }
    if (need.length) return { need: [...new Set(need)] };

    const src = this.sql.exec('SELECT order_id FROM sources WHERE grp = ? AND source_txid = ?', group(n.kind), n.sourceTxid).toArray()[0];
    if (src && src.order_id !== n.orderId) return err(409, 'DUPLICATE_SOURCE', 'another payout order already answers this source tx');

    const maxNonce = this.sql.exec('SELECT MAX(nonce) AS m FROM nonces').one().m;
    if (maxNonce != null && n.nonce > maxNonce + this.cfg.nonceAhead) {
      return err(409, 'NONCE_GAP', `nonce ${n.nonce} is more than ${this.cfg.nonceAhead} past the highest signed nonce ${maxNonce}`);
    }

    const newOrder = rows.length === 0;
    if (newOrder) {
      const hour = this._spent(now - 3600) + n.amountMicros;
      if (hour > this.cfg.maxHourMicros) return err(429, 'CAP_HOUR', `hourly cap ${fromMicros(this.cfg.maxHourMicros)} POA would be exceeded`);
      const day = this._spent(now - 86400) + n.amountMicros;
      if (day > this.cfg.maxDayMicros) return err(429, 'CAP_DAY', `daily cap ${fromMicros(this.cfg.maxDayMicros)} POA would be exceeded`);
    }

    const body = transferBody(n, signer.address);
    body.sig = await signBody(body, signer.key);
    const id = await txidOf(body);

    const same = rows.find((r) => r.nonce === n.nonce && r.txid === id);
    if (!same) {
      this.sql.exec(
        'INSERT INTO sigs (order_id, gen, kind, source_txid, to_addr, amount_micros, nonce, txid, body, at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        n.orderId, n.gen, n.kind, n.sourceTxid, n.to, n.amountMicros.toString(), n.nonce, id, canonical(body), now
      );
      this.sql.exec(
        'INSERT INTO nonces (nonce, order_id, txid, at) VALUES (?,?,?,?) ON CONFLICT(nonce) DO UPDATE SET order_id = excluded.order_id, txid = excluded.txid, at = excluded.at',
        n.nonce, n.orderId, id, now
      );
      if (newOrder) this.sql.exec('INSERT INTO spend (order_id, amount_micros, at) VALUES (?,?,?)', n.orderId, n.amountMicros.toString(), now);
      if (!src) this.sql.exec('INSERT INTO sources (grp, source_txid, order_id) VALUES (?,?,?)', group(n.kind), n.sourceTxid, n.orderId);
      if (allowed) this.sql.exec('DELETE FROM allow_resign WHERE order_id = ? AND gen = ?', n.orderId, n.gen);
      this._setMeta('lastSignAt', now);
    }
    this._audit({ reqId, orderId: n.orderId, kind: n.kind, to: n.to, amount: n.amount, nonce: n.nonce, txid: id, decision: same ? 'repeat' : 'sign', code: allowed ? 'ADMIN_ALLOWED_RESIGN' : null });
    return {
      ok: true,
      status: 200,
      id,
      kind: 'tx',
      body,
      repeat: Boolean(same),
      policy: { newOrder, resign: !newOrder && !same, adminAllowed: allowed, earlierRejected: earlier.length }
    };
  }

  async health() {
    const now = this._now();
    const signer = await this._getSigner();
    return {
      address: expectedBankAddress(this.env),
      keyMatchesPinnedBank: signer.ok !== false,
      keyError: signer.ok === false ? signer.code : null,
      paused: this._meta('paused'),
      lastSignAt: this._meta('lastSignAt') ? Number(this._meta('lastSignAt')) : null,
      usage: { hourPoa: fromMicros(this._spent(now - 3600)), dayPoa: fromMicros(this._spent(now - 86400)) },
      highestNonce: this.sql.exec('SELECT MAX(nonce) AS m FROM nonces').one().m ?? null
    };
  }

  async pause(reason) {
    this._setMeta('paused', `admin: ${String(reason || 'paused').slice(0, 120)}`);
    this._audit({ decision: 'pause', code: 'ADMIN_PAUSE', reason });
    return { paused: this._meta('paused') };
  }

  async resume() {
    this._setMeta('paused', null);
    this._audit({ decision: 'resume', code: 'ADMIN_RESUME' });
    return { paused: null };
  }

  async allowResign(orderId, gen) {
    this.sql.exec('INSERT OR REPLACE INTO allow_resign (order_id, gen, at) VALUES (?,?,?)', orderId, gen, this._now());
    this._audit({ orderId, decision: 'allow-resign', code: 'ADMIN_ALLOW_RESIGN', reason: `gen ${gen}` });
    return { allowed: { orderId, gen } };
  }

  async auditSince(sinceId = 0, limit = 200) {
    return this.sql
      .exec('SELECT * FROM audit WHERE id > ? ORDER BY id LIMIT ?', Number(sinceId) || 0, Math.min(1000, Number(limit) || 200))
      .toArray();
  }
}
