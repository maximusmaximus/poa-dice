// @ts-nocheck
/**
 * webhooks.mjs — HMAC-SHA256 Signed Partner Webhook Dispatcher for POA Arcade / POA Dice.
 *
 * Security invariants:
 *   - Strict SSRF guard: requires HTTPS and blocks localhost, private IPv4/IPv6, link-local,
 *     and cloud metadata addresses unless `allowLocalhost: true` is explicitly passed in tests.
 *   - Constant-time HMAC-SHA256 signature verification helper (`verifyWebhookSignature`).
 *   - Non-blocking bounded delivery queue with short timeout so slow partner servers can never
 *     stall settlement or API responses.
 */

import crypto from 'node:crypto';

const PRIVATE_HOST_RES = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^127\./,
  /^10\./,
  /^0\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^\[?::1\]?$/,
  /^\[?fe80:/i,
  /^\[?fc[0-9a-f]{2}:/i,
  /^\[?fd[0-9a-f]{2}:/i
];

export function validateWebhookUrl(rawUrl, { allowLocalhost = false } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return { valid: false, error: 'webhookUrl must be a string' };
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return { valid: false, error: 'webhookUrl must be a valid URL' };
  }
  const host = u.hostname.toLowerCase();
  const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (u.protocol !== 'https:' && !(allowLocalhost && isLocal && u.protocol === 'http:')) {
    return { valid: false, error: 'webhookUrl must use https://' };
  }
  if (!allowLocalhost && PRIVATE_HOST_RES.some((re) => re.test(host))) {
    return { valid: false, error: 'webhookUrl cannot target private, loopback, or link-local hosts' };
  }
  if (u.username || u.password) {
    return { valid: false, error: 'webhookUrl must not include embedded credentials' };
  }
  return { valid: true, url: u.toString() };
}

export function signWebhookPayload(secret, timestampSec, bodyText) {
  const mac = crypto.createHmac('sha256', String(secret)).update(`${timestampSec}.${bodyText}`, 'utf8').digest('hex');
  return `sha256=${mac}`;
}

export function verifyWebhookSignature(secret, timestampSec, bodyText, signatureHeader) {
  if (!secret || !signatureHeader) return false;
  const expected = signWebhookPayload(secret, timestampSec, bodyText);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signatureHeader).trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class WebhookDispatcher {
  constructor({ fetchImpl = globalThis.fetch, timeoutMs = 4000, maxPending = 100, allowLocalhost = false } = {}) {
    this.fetch = fetchImpl;
    this.timeoutMs = Math.max(500, Number(timeoutMs) || 4000);
    this.maxPending = Math.max(10, Number(maxPending) || 100);
    this.allowLocalhost = Boolean(allowLocalhost);
    this.pending = 0;
    this.stats = { attempted: 0, delivered: 0, failed: 0, dropped: 0 };
  }

  dispatch({ url, secret, event, payload }) {
    if (!url || !secret) return Promise.resolve({ delivered: false, reason: 'unconfigured' });
    const check = validateWebhookUrl(url, { allowLocalhost: this.allowLocalhost });
    if (!check.valid) return Promise.resolve({ delivered: false, reason: check.error });
    if (this.pending >= this.maxPending) {
      this.stats.dropped += 1;
      return Promise.resolve({ delivered: false, reason: 'queue_full' });
    }
    this.pending += 1;
    this.stats.attempted += 1;
    const ts = Math.floor(Date.now() / 1000);
    const deliveryId = `wh_${crypto.randomBytes(12).toString('hex')}`;
    const body = JSON.stringify({ id: deliveryId, event, timestamp: ts, data: payload });
    const sig = signWebhookPayload(secret, ts, body);

    return (async () => {
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), this.timeoutMs) : null;
      if (timer?.unref) timer.unref();
      try {
        const res = await this.fetch(check.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'poa-arcade-webhooks/1.0',
            'X-Poa-Arcade-Event': String(event),
            'X-Poa-Arcade-Timestamp': String(ts),
            'X-Poa-Arcade-Delivery': deliveryId,
            'X-Poa-Arcade-Signature': sig
          },
          body,
          ...(ctl ? { signal: ctl.signal } : {})
        });
        if (res.ok) {
          this.stats.delivered += 1;
          return { delivered: true, status: res.status, deliveryId };
        }
        this.stats.failed += 1;
        return { delivered: false, status: res.status, deliveryId };
      } catch (err) {
        this.stats.failed += 1;
        return { delivered: false, error: String(err?.message || err), deliveryId };
      } finally {
        if (timer) clearTimeout(timer);
        this.pending = Math.max(0, this.pending - 1);
      }
    })();
  }
}
