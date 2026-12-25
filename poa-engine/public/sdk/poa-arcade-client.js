// @ts-nocheck
/**
 * @poa-arcade/client — Zero-dependency Browser & Node ESM Client SDK
 * for the POA Arcade / POA Dice Headless Multi-Game Backend.
 *
 * Works natively in browsers via `<script type="module">` (including directly
 * from `https://poadice.grok.me/sdk/poa-arcade-client.js`) and in Node >= 18.
 */

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const DEFAULT_BASE_URL = 'https://poadice.grok.me';
const ROLL_MODULO = 10000n;
const LIMBO_SPACE = 1_000_000n;
const LIMBO_DISPLAY_CAP_BPS = 100_000_000n;
const U64_MOD = 18446744073709551616n;

function cleanBaseUrl(url) {
  return String(url || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
}

function cleanAppId(appId) {
  const s = String(appId || '').trim().toLowerCase();
  return s && APP_ID_RE.test(s) ? s : null;
}

function cleanSeed(seed) {
  return String(seed || 'agent-game')
    .replace(/[:\r\n\s]/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 48) || 'agent-game';
}

export function formatMultiplierBps(bps) {
  const n = BigInt(bps);
  const whole = n / 100n;
  const frac = (n % 100n).toString().padStart(2, '0');
  return `${whole}.${frac}x`;
}

/**
 * Format the exact signer-compatible on-chain transfer memo for any POA Arcade game.
 */
export function formatGameMemo({
  gameId = 'dice',
  side = 'heads',
  targetMultiplierBps = 200,
  direction = 'under',
  targetBps = 4950,
  clientSeed = 'agent-game',
  appId = null
} = {}) {
  const g = String(gameId || 'dice').trim().toLowerCase();
  const seed = cleanSeed(clientSeed);
  const app = cleanAppId(appId);
  const suffix = app ? `:app=${app}` : '';
  if (g === 'coinflip') {
    const pick = String(side || 'heads').trim().toLowerCase() === 'tails' ? 'tails' : 'heads';
    return `DICE1:BET:coinflip:${pick}:${seed}${suffix}`;
  }
  if (g === 'limbo') {
    const mult = Math.max(101, Math.min(9900, Math.round(Number(targetMultiplierBps) || 200)));
    return `DICE1:BET:limbo:${mult}:${seed}${suffix}`;
  }
  const dir = String(direction || 'under').trim().toLowerCase() === 'over' ? 'over' : 'under';
  const tgt = Math.max(100, Math.min(9899, Math.round(Number(targetBps) || 4950)));
  return `DICE1:BET:${dir}:${tgt}:${seed}${suffix}`;
}

/**
 * Build the ready-to-paste AI agent prompt for any POA Arcade game (Dice, Coinflip, Limbo).
 * Matches the exact copy-prompt convention used across POA Dice Simple View.
 */
export function buildAgentPrompt({
  origin = DEFAULT_BASE_URL,
  bankAddress = null,
  chainId = 'poa-mainnet-1',
  gameId = 'coinflip',
  amountPoa = '1.000000',
  count = 1,
  side = 'heads',
  targetMultiplierBps = 200,
  direction = 'under',
  targetBps = 4950,
  address = '',
  clientSeed = 'agent-game',
  appId = null,
  quote = null,
  serviceOffline = false
} = {}) {
  const base = cleanBaseUrl(origin);
  const g = String(gameId || 'dice').trim().toLowerCase();
  const n = [1, 5, 100, 1000].includes(Number(count)) ? Number(count) : 1;
  const amtNum = Number(amountPoa);
  const amt = Number.isFinite(amtNum) && amtNum > 0 ? amtNum.toFixed(6) : '1.000000';
  const totalPoa = (Number(amt) * n).toFixed(6);
  const seed = cleanSeed(clientSeed);
  const app = cleanAppId(appId);
  const memo = formatGameMemo({ gameId: g, side, targetMultiplierBps, direction, targetBps, clientSeed: seed, appId: app });
  const gameTitle = g === 'coinflip' ? 'POA Coinflip' : g === 'limbo' ? 'POA Limbo' : 'POA Dice';

  let actionSummary;
  const quoteArgs = { game_id: g, amount_poa: amt, count: n, client_seed: seed };
  const playArgs = { game_id: g, amount_poa: amt, count: n, max_total_spend_poa: totalPoa, client_seed: seed, wait_seconds: 60 };
  if (g === 'coinflip') {
    const pick = String(side || 'heads').trim().toLowerCase() === 'tails' ? 'tails' : 'heads';
    actionSummary = `${n} coinflip${n === 1 ? '' : 's'} · pick ${pick.toUpperCase()} · ${amt} POA each (${totalPoa} POA max)`;
    quoteArgs.side = pick;
    playArgs.side = pick;
  } else if (g === 'limbo') {
    const mult = Math.max(101, Math.min(9900, Math.round(Number(targetMultiplierBps) || 200)));
    actionSummary = `${n} limbo play${n === 1 ? '' : 's'} · target ${formatMultiplierBps(mult)} · ${amt} POA each (${totalPoa} POA max)`;
    quoteArgs.target_multiplier_bps = mult;
    playArgs.target_multiplier_bps = mult;
  } else {
    const dir = String(direction || 'under').trim().toLowerCase() === 'over' ? 'over' : 'under';
    const tgt = Math.max(100, Math.min(9899, Math.round(Number(targetBps) || 4950)));
    actionSummary = `${n} dice roll${n === 1 ? '' : 's'} · roll ${dir} ${(tgt / 100).toFixed(2)} · ${amt} POA each (${totalPoa} POA max)`;
    quoteArgs.direction = dir;
    quoteArgs.target_bps = tgt;
    playArgs.direction = dir;
    playArgs.target_bps = tgt;
  }

  const trimmedAddr = String(address || '').trim();
  if (trimmedAddr) quoteArgs.address = trimmedAddr;
  if (app) {
    quoteArgs.app_id = app;
    playArgs.app_id = app;
  }

  const lines = [
    `Please run this ${gameTitle} action for me through the POA Arcade MCP server.`,
    '',
    `MCP server: ${base}/mcp (Streamable HTTP, JSON-RPC 2.0). If you cannot add MCP servers, POST JSON-RPC "tools/call" requests to that URL.`,
    `Action: ${actionSummary}`
  ];

  if (serviceOffline) {
    lines.push(
      'NOTE: The chain or site is temporarily unavailable right now. Wait briefly until /api/health reports live, then run the steps below.'
    );
  }
  if (trimmedAddr) {
    lines.push(`My PoA address / domain: ${trimmedAddr}. Sign everything from this address.`);
  }
  if (quote && quote.multiplierDisplay) {
    lines.push(
      `Live quote: ${quote.winChancePercent || '?'}% win chance · ${quote.multiplierDisplay} multiplier · payout ${quote.payoutOnWinPoa || '?'} POA on win.`
    );
  }

  const signedField = n > 1 ? 'signed_txs' : 'signed_tx';
  lines.push(
    '',
    'Steps:',
    `1. Call tool "game_quote" with ${JSON.stringify(quoteArgs)}. If valid is false, STOP and tell me the reason.`,
    `2. Sign ${n === 1 ? '1 transfer' : `${n} transfers (consecutive nonces)`} locally with your PoA Ed25519 key (never send privkey):`,
    `   - chain id (cid): ${chainId}`,
    `   - to (bank address): ${bankAddress || '<from game_quote transferTemplate.to>'}`,
    `   - amount: ${amt} POA${n > 1 ? ` each (${totalPoa} POA total)` : ''}`,
    `   - memo (exact): ${memo}`,
    `3. Call tool "game_place_bet" with ${JSON.stringify({ ...playArgs, [signedField]: n > 1 ? '<array of signed transfers>' : '<signed transfer>' })}.`,
    '4. Report wins, losses, net POA, each bet_txid with its outcome, payout txids, and the serverSeedHash back to me.'
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Offline Provably Fair Verifier (WebCrypto subtle — zero deps, browser + Node)
// ---------------------------------------------------------------------------
function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

async function sha256HexUtf8(str) {
  const data = new TextEncoder().encode(String(str));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return toHex(new Uint8Array(digest));
}

async function hmacSha256Bytes(keyStr, msgStr) {
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(String(keyStr)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(String(msgStr)));
  return new Uint8Array(sig);
}

function readBigUint64BE(bytes, offset) {
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(bytes[offset + i]);
  return v;
}

async function drawUniformOffline({ serverSeed, gameId = 'dice', clientSeed = 'default', nonce = 1, betTxid = '0', modulo = ROLL_MODULO }) {
  const mod = BigInt(modulo);
  const baseMessage = gameId === 'dice' ? `${clientSeed}:${nonce}:${betTxid}` : `${gameId}:${clientSeed}:${nonce}:${betTxid}`;
  const threshold = (U64_MOD / mod) * mod;
  for (let round = 0; round < 64; round++) {
    const message = round === 0 ? baseMessage : `${baseMessage}:${round}`;
    const bytes = await hmacSha256Bytes(serverSeed, message);
    for (let off = 0; off <= 24; off += 8) {
      const val = readBigUint64BE(bytes, off);
      if (val < threshold) {
        return { value: val % mod, message, hmacHex: toHex(bytes), uint64Value: val.toString() };
      }
    }
  }
  const bytes = await hmacSha256Bytes(serverSeed, baseMessage);
  const val = readBigUint64BE(bytes, 0);
  return { value: val % mod, message: baseMessage, hmacHex: toHex(bytes), uint64Value: val.toString() };
}

export async function verifyProofOffline({
  gameId = 'dice',
  serverSeed,
  serverSeedHash = null,
  clientSeed = 'default',
  nonce = 1,
  betTxid = '0',
  side = 'heads',
  targetMultiplierBps = 200,
  direction = 'under',
  targetBps = 4950,
  houseEdgeBps = 100
} = {}) {
  const g = String(gameId || 'dice').trim().toLowerCase();
  const computedHash = await sha256HexUtf8(serverSeed);
  const seedHashMatches = serverSeedHash ? computedHash === String(serverSeedHash).trim().toLowerCase() : true;

  if (g === 'coinflip') {
    const draw = await drawUniformOffline({ serverSeed, gameId: 'coinflip', clientSeed, nonce, betTxid, modulo: ROLL_MODULO });
    const rollBps = Number(draw.value);
    const landed = rollBps < 5000 ? 'heads' : 'tails';
    const pick = String(side || 'heads').trim().toLowerCase() === 'tails' ? 'tails' : 'heads';
    return {
      valid: seedHashMatches,
      seedHashMatches,
      serverSeedHash: computedHash,
      gameId: 'coinflip',
      won: landed === pick,
      side: pick,
      landed,
      rollBps,
      outcomeDisplay: landed.toUpperCase(),
      message: draw.message,
      hmacHex: draw.hmacHex
    };
  }

  if (g === 'limbo') {
    const edge = BigInt(houseEdgeBps ?? 100);
    const draw = await drawUniformOffline({ serverSeed, gameId: 'limbo', clientSeed, nonce, betTxid, modulo: LIMBO_SPACE });
    const denom = LIMBO_SPACE - draw.value;
    const rawResultBps = ((10000n - edge) * 10_000n) / denom;
    const clampedBps = rawResultBps < 100n ? 100n : rawResultBps > LIMBO_DISPLAY_CAP_BPS ? LIMBO_DISPLAY_CAP_BPS : rawResultBps;
    const targetMult = BigInt(targetMultiplierBps);
    return {
      valid: seedHashMatches,
      seedHashMatches,
      serverSeedHash: computedHash,
      gameId: 'limbo',
      won: rawResultBps >= targetMult,
      targetMultiplierBps: Number(targetMult),
      resultMultiplierBps: Number(clampedBps),
      outcomeDisplay: formatMultiplierBps(clampedBps),
      message: draw.message,
      hmacHex: draw.hmacHex
    };
  }

  const draw = await drawUniformOffline({ serverSeed, gameId: 'dice', clientSeed, nonce, betTxid, modulo: ROLL_MODULO });
  const rollBps = Number(draw.value);
  const dir = String(direction || 'under').toLowerCase() === 'over' ? 'over' : 'under';
  const tgt = Number(targetBps);
  const won = dir === 'under' ? rollBps < tgt : rollBps > tgt;
  return {
    valid: seedHashMatches,
    seedHashMatches,
    serverSeedHash: computedHash,
    gameId: 'dice',
    won,
    rollBps,
    outcomeDisplay: (rollBps / 100).toFixed(2).padStart(5, '0'),
    direction: dir,
    targetBps: tgt,
    message: draw.message,
    hmacHex: draw.hmacHex
  };
}

// ---------------------------------------------------------------------------
// PoaArcadeClient — HTTP + SSE / Polling Fallback Client
// ---------------------------------------------------------------------------
export class PoaArcadeClient {
  constructor({ baseUrl = DEFAULT_BASE_URL, appId = null, fetchImpl = null } = {}) {
    this.baseUrl = cleanBaseUrl(baseUrl);
    this.appId = cleanAppId(appId);
    this.fetch = fetchImpl || globalThis.fetch.bind(globalThis);
  }

  _headers(extra = {}) {
    return {
      Accept: 'application/json',
      ...(this.appId ? { 'X-Poa-App-Id': this.appId } : {}),
      ...extra
    };
  }

  async _request(path, { method = 'GET', body = null } = {}) {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: this._headers(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...(body !== null ? { body: JSON.stringify(body) } : {})
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(data?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data?.code || null;
      err.data = data;
      throw err;
    }
    return data;
  }

  getHealth() {
    return this._request('/api/health');
  }

  getState(address = '') {
    const qs = address ? `?address=${encodeURIComponent(address)}` : '';
    return this._request(`/api/state${qs}`);
  }

  getGames() {
    return this._request('/api/games');
  }

  getOpenApi() {
    return this._request('/api/openapi.json');
  }

  quoteGame({
    gameId = 'dice',
    amountPoa = '1.000000',
    count = null,
    address = '',
    side = null,
    targetMultiplierBps = null,
    direction = null,
    targetBps = null,
    clientSeed = null,
    appId = undefined
  } = {}) {
    const g = encodeURIComponent(String(gameId || 'dice').trim().toLowerCase());
    const effectiveApp = appId === undefined ? this.appId : cleanAppId(appId);
    return this._request(`/api/games/${g}/quote`, {
      method: 'POST',
      body: {
        amountPoa: String(amountPoa),
        ...(count !== null && count !== undefined ? { count: Number(count) } : {}),
        ...(address ? { address: String(address) } : {}),
        ...(side ? { side: String(side) } : {}),
        ...(targetMultiplierBps !== null && targetMultiplierBps !== undefined ? { targetMultiplierBps: Number(targetMultiplierBps) } : {}),
        ...(direction ? { direction: String(direction) } : {}),
        ...(targetBps !== null && targetBps !== undefined ? { targetBps: Number(targetBps) } : {}),
        ...(clientSeed ? { clientSeed: String(clientSeed) } : {}),
        ...(effectiveApp ? { appId: effectiveApp } : {})
      }
    });
  }

  submitSignedTx(signedTx) {
    return this._request('/api/tx/submit', { method: 'POST', body: signedTx });
  }

  getTxStatus(txid) {
    return this._request(`/api/tx/${encodeURIComponent(txid)}/status`);
  }

  async waitForTx(txid, { timeoutMs = 60000, pollMs = 2000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const st = await this.getTxStatus(txid);
      if (st && (st.status === 'CONFIRMED' || st.status === 'FAILED' || st.status === 'EXPIRED' || st.rawStatus === 'BOOKED')) {
        return st;
      }
      if (Date.now() >= deadline) return st;
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(100, deadline - Date.now()))));
    }
  }

  verifyOutcome({ gameId = 'dice', ...payload } = {}) {
    const g = encodeURIComponent(String(gameId || 'dice').trim().toLowerCase());
    return this._request(`/api/games/${g}/verify`, { method: 'POST', body: payload });
  }

  getApps() {
    return this._request('/api/apps');
  }

  getApp(appId) {
    return this._request(`/api/apps/${encodeURIComponent(appId)}`);
  }

  registerApp(payload) {
    return this._request('/api/apps/register', { method: 'POST', body: payload });
  }

  resolveDomains(queries = []) {
    const q = Array.isArray(queries) ? queries.join(',') : String(queries || '');
    return this._request(`/api/domains/accounts?q=${encodeURIComponent(q)}`);
  }

  /**
   * Subscribe to real-time settlement & vault events via SSE with automatic polling fallback.
   * Returns an unsubscribe function.
   */
  subscribeEvents({ onEvent, onError = null, pollMs = 5000 } = {}) {
    let closed = false;
    let es = null;
    let pollTimer = null;

    const startPolling = () => {
      if (closed || pollTimer) return;
      pollTimer = setInterval(async () => {
        if (closed) return;
        try {
          const state = await this.getState();
          onEvent?.({ type: 'state.poll', ts: Math.floor(Date.now() / 1000), payload: state });
        } catch (err) {
          onError?.(err);
        }
      }, pollMs);
    };

    if (typeof globalThis.EventSource === 'function') {
      try {
        es = new globalThis.EventSource(`${this.baseUrl}/api/stream`);
        es.onmessage = (e) => {
          try {
            const evt = JSON.parse(e.data);
            onEvent?.(evt);
          } catch {
            // ignore malformed frame
          }
        };
        es.onerror = (err) => {
          onError?.(err);
          startPolling();
        };
      } catch (err) {
        onError?.(err);
        startPolling();
      }
    } else {
      startPolling();
    }

    return () => {
      closed = true;
      if (es) {
        try {
          es.close();
        } catch {
          // ignore
        }
      }
      if (pollTimer) clearInterval(pollTimer);
    };
  }
}

export default PoaArcadeClient;
