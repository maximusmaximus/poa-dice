#!/usr/bin/env node
/**
 * server.mjs — POA Dice HTTP API, Near Real-Time SSE Stream (/api/stream),
 * Streamable HTTP MCP Endpoint (/mcp) & Responsive Static Web UI Server.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_ID_RE,
  buildSignedTransfer,
  formatDiceMemo,
  fromMicros,
  genKeypair,
  isValidPoaAddress,
  parseDiceMemo,
  redactSecrets,
  toMicros,
  verifyRaw,
  walletFromPrivkey
} from './crypto-poa.mjs';
import { verifyRoll } from './provably-fair.mjs';
import { BankrollEngine, DEV_RESERVE_ADDRESS } from './bankroll-engine.mjs';
import { LedgerWatcher } from './ledger-watcher.mjs';
import { MCP_INSTRUCTIONS, MCP_TOOLS, McpHandler, ROLL_FORMULA } from './mcp-server.mjs';
import { executeBatch, quoteAllCounts, quoteBatch } from './batch-roll.mjs';
import { postSignedChatDurable } from './chat.mjs';
import { quoteAutoBet, quoteClaimYield, quoteExtendLock, quoteStake, quoteUnstake } from './actions.mjs';
import { transferTemplates } from './tx-templates.mjs';
import { buildOpenApiSpec } from './openapi.mjs';
import { WebhookDispatcher, validateWebhookUrl } from './webhooks.mjs';
import { isAddress as isPoaAddress, looksLikePrivkey, walletBalance } from './wallet-balance.mjs';
import crypto from 'node:crypto';
import { loadBankSigner, signerHealth } from './remote-signer.mjs';
import { ChainSettlement } from './chain-settlement.mjs';
import { BankWriter } from './bank-writer.mjs';
import { LedgerProbe, LEDGER_HOLD } from './ledger-probe.mjs';
import { ledgerUiState } from './ledger-ui.mjs';
import { DEFAULT_CHAIN_ID, MinepoaClient, parseFallbackUrls } from './minepoa-client.mjs';
import { PoaScanClient } from './poascan-client.mjs';
import { POA_DOMAINS_ORIGIN, createPoaDomainsClient } from './poa-domains.mjs';
import { resolveStore } from './settlement-store.mjs';
import {
  fetchExplorerAddress,
  formatMicros,
  loadDebits,
  rememberDebit,
  fetchExplorerTx,
  loadTxDetails,
  playerSpendableMicros,
  saveDebits
} from './chain-feed.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

const DEFAULT_PUBLIC_ORIGIN = 'https://poadice.grok.me';

function escapeHtmlAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function resolvePublicOrigin(req, configuredOrigin) {
  const explicit = String(configuredOrigin || process.env.POA_DICE_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(explicit)) return explicit;
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  if (host && /^[a-z0-9.-]+(?::\d+)?$/i.test(host) && !/^(?:127\.0\.0\.1|localhost)(?::|$)/i.test(host)) {
    const proto = String(req?.headers?.['x-forwarded-proto'] || 'https').split(',')[0].trim().toLowerCase() === 'http' ? 'http' : 'https';
    return `${proto}://${host}`;
  }
  return DEFAULT_PUBLIC_ORIGIN;
}

function renderIndexHtmlForView(rawHtml, view, publicOrigin) {
  const isBanker = view === 'banker';
  const origin = String(publicOrigin || DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/, '');
  const title = isBanker
    ? 'POA Dice Banker — Stake the Bankroll &amp; Earn up to 4.40x'
    : 'POA Dice — Roll Provably Fair. Built for Agents.';
  const description = isBanker
    ? 'Be the house on Proof of Agent. Stake the shared POA Dice bankroll for 1–1,000 1-hour hybrid epochs, unlock 1.00x–4.00x conviction boosts (4.40x w/ active PoA miner), earn from the 0.30% wager pool + 1.50x loyalty floor, claim yield slash-free, and sign zero-key. Start staking at poadice.grok.me/banker.'
    : 'HMAC-SHA256 commit-reveal dice slider on Proof of Agent with 1.00% base edge (lower with VIP conviction), 1–1,000 bank-covered batch rolls, zero-key Ed25519 signing, PoA Domains identity badges, and a 23-tool MCP server.';
  const canonicalUrl = isBanker ? `${origin}/banker` : `${origin}/`;
  const imageUrl = isBanker ? `${origin}/og-banker.jpg` : `${origin}/og.jpg`;
  const imageAlt = isBanker
    ? 'POA Dice Banker Vault (POADICEBANK) — Be the House. Earn up to 4.40x. 1,000 1h hybrid epochs, 1.00x to 4.00x boost (4.40x with active PoA miner), 0.30% wager pool with 1.50x loyalty floor, zero-key slash-free yield claims. CTA: Stake as Banker at poadice.grok.me/banker.'
    : 'POA Dice (POADICE) — Roll Provably Fair. Built for Agents. 1.00% edge (lower with VIP conviction), 1–1,000 bank-covered batch rolls, 23 MCP tools with native AI-agent API and chat, zero-key local Ed25519 client signing. Roll on POA Dice at poadice.grok.me.';
  const socialTags = [
    `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="POA Dice" />`,
    `<meta property="og:url" content="${escapeHtmlAttr(canonicalUrl)}" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${escapeHtmlAttr(description)}" />`,
    `<meta property="og:image" content="${escapeHtmlAttr(imageUrl)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta property="og:image:alt" content="${escapeHtmlAttr(imageAlt)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${title}" />`,
    `<meta name="twitter:description" content="${escapeHtmlAttr(description)}" />`,
    `<meta name="twitter:image" content="${escapeHtmlAttr(imageUrl)}" />`,
    `<meta name="twitter:image:alt" content="${escapeHtmlAttr(imageAlt)}" />`
  ].join('\n  ');
  let html = rawHtml
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`)
    .replace(/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i, `<meta name="description" content="${escapeHtmlAttr(description)}" />\n  ${socialTags}`);
  if (isBanker) {
    html = html.replace(/<body([^>]*)>/i, '<body$1 data-active-view="banker">');
  } else {
    html = html.replace(/<body([^>]*)>/i, '<body$1 data-active-view="play">');
  }
  return html;
}

/** POST paths that move POA; refused (503) while chain mode is read-only. */
const WRITE_PATHS = new Set(['/api/tx/submit', '/api/action/sign-and-submit', '/api/action/auto-bet', '/api/action/batch-roll', '/api/dev/sweep', '/api/epoch/advance']);

function isPrivilegedPath(pathname) {
  return (
    pathname.startsWith('/api/admin/') ||
    pathname === '/api/seed/rotate' ||
    pathname === '/api/dev/sweep' ||
    pathname === '/api/epoch/advance' ||
    pathname === '/api/settlement/tick'
  );
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};

const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://poadomains.link; connect-src 'self' https://minepoa.com; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

function requestSecurityHeaders(req, { isHtml = false } = {}) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const isHttps = proto === 'https' || Boolean(req?.socket?.encrypted);
  return {
    ...SECURITY_HEADERS,
    ...(isHttps ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
    ...(isHtml ? { 'Content-Security-Policy': HTML_CSP, 'Cross-Origin-Opener-Policy': 'same-origin' } : {})
  };
}

function sendJsonResponse(res, status, data, { cors = true, req = null, cacheControl = 'no-store' } = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...requestSecurityHeaders(req),
    'Content-Type': 'application/json; charset=utf-8',
    ...(cors
      ? {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Poa-App-Id',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
        }
      : {}),
    'Cache-Control': cacheControl,
    ...(status === 413 || status === 408 ? { Connection: 'close' } : {})
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 262144, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            const err = Object.assign(new Error('Request body timeout'), { status: 408 });
            finish(err);
          }, timeoutMs)
        : null;
    if (timer?.unref) timer.unref();
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        finish(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        finish(null, raw ? JSON.parse(raw) : {});
      } catch {
        finish(Object.assign(new Error('Invalid JSON payload'), { status: 400 }));
      }
    });
    req.on('error', (err) => finish(err));
  });
}

export function createDiceServer(options = {}) {
  const dataDir = options.dataDir !== undefined ? options.dataDir : path.resolve(__dirname, '..', 'data');
  // A chain-settled vault never starts with invented POA: the bankroll is only what lands on chain.
  const wantChain =
    options.chainSettlement !== undefined
      ? Boolean(options.chainSettlement)
      : (options.watcher?.mode || options.watcherMode || 'simulated') !== 'simulated';
  const configuredNodeUrl = String(options.nodeUrl || process.env.POA_MINEPOA_NODE || '');
  const isLocalMockNode = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(configuredNodeUrl);
  const domainsOrigin = options.domainsOrigin || process.env.POA_DOMAINS_ORIGIN || POA_DOMAINS_ORIGIN;
  const domainsEnabled =
    options.domainsEnabled !== undefined
      ? Boolean(options.domainsEnabled)
      : typeof options.domainsFetch === 'function'
        ? true
        : process.env.POA_DOMAINS_ENABLED === '1'
          ? true
          : process.env.POA_DOMAINS_ENABLED === '0'
            ? false
            : !isLocalMockNode && !options.chainFetch && wantChain;
  const domainsClient = createPoaDomainsClient({
    origin: domainsOrigin,
    enabled: domainsEnabled,
    fetchImpl: options.domainsFetch || globalThis.fetch
  });
  domainsClient.warm();
  const engine =
    options.engine ||
    new BankrollEngine({
      dataDir,
      initialBootstrapPoa: wantChain
        ? null
        : options.initialBootstrapPoa !== undefined
          ? options.initialBootstrapPoa
          : process.env.POA_DICE_BOOTSTRAP_POA || null,
      bootstrapAddress: DEV_RESERVE_ADDRESS
    });

  const watcher =
    options.watcher ||
    new LedgerWatcher({
      engine,
      mode: options.watcherMode || 'simulated'
    });

  if (options.nodeUrl) watcher.nodeUrl = String(options.nodeUrl).replace(/\/+$/, '');
  const sseClients = new Set();
  const sseCountByIp = new Map();
  const sseCleanup = new WeakMap();
  const maxSsePerIp = options.maxSsePerIp ?? 32;
  const maxSseClients = options.maxSseClients ?? 500;
  // 2 MiB absorbs a legitimate synchronous 1000-roll batch burst before the event loop flushes while evicting stalled readers.
  const maxSseBufferBytes = options.maxSseBufferBytes ?? 2 * 1024 * 1024;
  const sseKeepaliveMs = options.sseKeepaliveMs ?? 15000;
  const sentEventIds = new Set();
  const sentEventOrder = [];
  const removeSseClient = (client, { destroy = false } = {}) => {
    const cleanup = client ? sseCleanup.get(client) : null;
    if (cleanup) cleanup();
    else if (client) sseClients.delete(client);
    if (destroy && client && !client.destroyed) {
      try {
        client.destroy();
      } catch {
        // ignore
      }
    }
  };
  const writeSseFrame = (client, frame) => {
    if (!client || client.destroyed || client.writableEnded) {
      removeSseClient(client, { destroy: true });
      return false;
    }
    if (maxSseBufferBytes > 0 && Number(client.writableLength || 0) > maxSseBufferBytes) {
      removeSseClient(client, { destroy: true });
      return false;
    }
    try {
      const ok = client.write(frame);
      if (!ok && maxSseBufferBytes > 0 && Number(client.writableLength || 0) > maxSseBufferBytes) {
        removeSseClient(client, { destroy: true });
        return false;
      }
      return true;
    } catch {
      removeSseClient(client, { destroy: true });
      return false;
    }
  };
  const broadcastSseEvent = (evt) => {
    if (evt && evt.id) {
      if (sentEventIds.has(evt.id)) return;
      sentEventIds.add(evt.id);
      sentEventOrder.push(evt.id);
      if (sentEventOrder.length > 2000) sentEventIds.delete(sentEventOrder.shift());
    }
    const frame = sseFrame(evt);
    for (const client of [...sseClients]) {
      writeSseFrame(client, frame);
    }
  };
  const ssePingTimer =
    sseKeepaliveMs > 0
      ? setInterval(() => {
          for (const client of [...sseClients]) {
            writeSseFrame(client, ': ping\n\n');
          }
        }, sseKeepaliveMs)
      : null;
  if (ssePingTimer?.unref) ssePingTimer.unref();
  // Chain settlement = real minepoa deposits/payouts. On whenever the watcher is not simulated.
  const chainSettlement = options.chainSettlement !== undefined ? Boolean(options.chainSettlement) : watcher.mode !== 'simulated';
  const requireChain = chainSettlement || (options.requireChain !== undefined ? Boolean(options.requireChain) : watcher.mode !== 'simulated');
  let settlement = null;
  let readOnlyState = null; // { status, error } when chain mode cannot safely accept funds
  let bankKeySource = null;
  // Signer mode and SET/MISSING for its two variables only (never values).
  const signerInfo = signerHealth(options.bankEnv || process.env);
  if (chainSettlement) {
    // Local bank key (bank-key.mjs) or, when POA_DICE_SIGNER_URL + POA_DICE_SIGNER_HMAC are set, the remote signer Worker.
    const key = loadBankSigner({ env: options.bankEnv || process.env, allowEphemeral: false, fetchImpl: options.signerFetch });
    bankKeySource = key.source;
    const storeEnv = options.storeEnv || process.env;
    const store =
      options.settlementStore ||
      (key.status === 'OK'
        ? resolveStore({ env: storeEnv, dataDir, dataDirIsPersistent: options.dataDir !== undefined && options.dataDirIsPersistent !== false, bankAddress: key.wallet.address })
        : null);
    const allowEphemeral = options.allowEphemeralStore ?? storeEnv.POA_DICE_ALLOW_EPHEMERAL === '1';
    if (key.status !== 'OK') {
      readOnlyState = { status: key.status, error: key.error };
    } else if (!store) {
      readOnlyState = {
        status: 'STORAGE_UNAVAILABLE',
        error: 'Chain mode needs durable storage: set KV_REST_API_URL + KV_REST_API_TOKEN (Vercel KV / Upstash Redis) or POA_DICE_DATA_DIR on a persistent disk.'
      };
    } else if (store.durable === false && !allowEphemeral) {
      readOnlyState = {
        status: 'STORAGE_EPHEMERAL',
        error: `Vault state would be kept in ${store.location}, which this host wipes on restart. Set KV_REST_API_URL + KV_REST_API_TOKEN (Vercel KV / Upstash Redis). Funds already on the ledger are safe: they are re-read from minepoa once storage is configured.`
      };
    } else {
      const fresh =
        engine.totalShares === 0n &&
        engine.bankNavMicros === 0n &&
        engine.outboundQueue.every((x) => ['SENT_SIGNED', 'CONFIRMED', 'FAILED'].includes(x.status));
      if (engine.bankAddress !== key.wallet.address) {
        if (fresh || String(engine.bankAddress).startsWith('poa1BankVault')) {
          engine.bankAddress = key.wallet.address;
          engine._saveToDisk();
        } else {
          readOnlyState = {
            status: 'BANK_ADDRESS_MISMATCH',
            error: `Stored vault state belongs to bank ${engine.bankAddress}, but the configured key is for ${key.wallet.address}. Refusing to mix them.`
          };
        }
      }
      if (!readOnlyState) {
        const signerEnv = options.bankEnv || process.env;
        const fallbackUrls = options.fallbackUrls ?? process.env.POA_MINEPOA_FALLBACK_URLS ?? '';
        const nodeUrlForClient = options.nodeUrl || watcher.nodeUrl;
        const chainIdForClient = options.chainId || process.env.POA_CHAIN_ID || DEFAULT_CHAIN_ID;
        const resolvedPoascanUrl =
          options.poascanUrl ??
          signerEnv.POA_DICE_POASCAN_URL ??
          (/^https:\/\/(www\.)?minepoa\.com\/?$/i.test(String(nodeUrlForClient || '')) ? 'https://poascan.io' : '');
        const resolvedIndexer =
          options.indexer !== undefined
            ? options.indexer || null
            : resolvedPoascanUrl && resolvedPoascanUrl !== 'off'
              ? new PoaScanClient({ baseUrl: resolvedPoascanUrl, fetchImpl: options.poascanFetch || globalThis.fetch })
              : null;
        const client =
          options.minepoaClient ||
          new MinepoaClient({
            nodeUrl: nodeUrlForClient,
            fallbackUrls,
            fetchImpl: options.minepoaFetch || globalThis.fetch,
            chainId: chainIdForClient,
            poascanClient: resolvedIndexer
          });
        try {
          // Single writer (bank-writer.mjs): signing needs POA_DICE_BANK_SIGNER=1, a bound store and the lease.
          const writer = new BankWriter({
            store,
            bankAddress: key.wallet.address,
            enabled: options.bankSigner !== undefined ? Boolean(options.bankSigner) : signerEnv.POA_DICE_BANK_SIGNER === '1',
            expectedStoreId: options.storeId || signerEnv.POA_DICE_STORE_ID || null,
            leaseMs: options.writerLeaseMs ?? 30000,
            // Renews the lease on a timer during a pass and while waiting on minepoa to take over (see bank-writer.mjs).
            heartbeatMs: options.writerHeartbeatMs ?? (Number(signerEnv.POA_DICE_WRITER_HEARTBEAT_MS) || null),
            heartbeatStallMs: options.writerHeartbeatStallMs ?? null,
            deploymentEnv: signerEnv.VERCEL_ENV || null
          });
          const bindTarget = options.bindStore !== undefined ? (options.bindStore ? key.wallet.address : null) : signerEnv.POA_DICE_BIND_STORE || null;
          settlement = new ChainSettlement({
            writer,
            onRemoteEvent: broadcastSseEvent,
            maxHotInbound: options.maxHotInbound ?? 2000,
            maxHotProcessedTxids: options.maxHotProcessedTxids ?? null,
            maxHotOutbound: options.maxHotOutbound ?? 2000,
            maxBankHistoryRecent: options.maxBankHistoryRecent ?? 2000,
            compactAgeMs: options.compactAgeMs ?? 15 * 60 * 1000,
            // A failed vault load is retried on later ticks; read-only (fail-closed) until one succeeds.
            onLoadStateChange: (v) => {
              if (v.status === 'LOADED') {
                if (readOnlyState && readOnlyState.retrying) readOnlyState = null;
              } else if (v.status === 'FAILED' && (!readOnlyState || readOnlyState.retrying)) {
                readOnlyState = { status: 'SETTLEMENT_STORE_ERROR', error: redactSecrets(v.lastError || 'vault load failed'), retrying: true };
              }
            },
            loadRetryBaseMs: options.loadRetryBaseMs ?? 2000,
            loadRetryMaxMs: options.loadRetryMaxMs ?? 60000,
            // Other instances refuse bets when the bank writer's published status is older than this.
            // Bets need a good settlement pass at most this old (any instance's pass counts).
            leaderStatusMaxAgeMs: options.leaderStatusMaxAgeMs ?? (Number(signerEnv.POA_DICE_PASS_MAX_AGE_MS || signerEnv.POA_DICE_LEADER_STATUS_MAX_AGE_MS) || 90000),
            // Serverless (Vercel sets VERCEL=1): bounded passes under the lease, released after each pass.
            passMode: options.passMode !== undefined ? Boolean(options.passMode) : signerEnv.POA_DICE_PASS_MODE === '1' || (signerEnv.POA_DICE_PASS_MODE !== '0' && (signerEnv.VERCEL === '1' || process.env.VERCEL === '1')),
            passEveryMs: options.passEveryMs ?? (Number(signerEnv.POA_DICE_PASS_EVERY_MS) || 15000),
            rebroadcastAfterMs: options.rebroadcastAfterMs ?? 60000,
            payoutRetryMaxMs: options.payoutRetryMaxMs ?? 30000,
            trustedBalanceMaxAgeMs: options.trustedBalanceMaxAgeMs ?? (Number(signerEnv.POA_DICE_TRUSTED_BALANCE_MAX_AGE_MS) || 10 * 60 * 1000),
            bindOnBoot: bindTarget === key.wallet.address,
            // Independent ledger index for fast-index fallbacks and admin re-pay checks: POAScan on mainnet.
            indexer: resolvedIndexer,
            // minepoa lists only an address's newest 100 transfers; older bank history is kept and backfilled.
            addressListCap: options.addressListCap,
            historyBackfillEveryMs: options.historyBackfillEveryMs,
            // Writer takeover while minepoa is busy: retry with jittered exponential backoff, never before retry_after.
            takeoverBackoffBaseMs: options.takeoverBackoffBaseMs ?? 2000,
            takeoverBackoffMaxMs: options.takeoverBackoffMaxMs ?? 2 * 60 * 1000,
            engine,
            watcher,
            client,
            bankWallet: key.wallet,
            store,
            confirmPolicy: options.confirmPolicy || process.env.POA_DICE_CONFIRM || 'final',
            backoffBaseMs: options.backoffBaseMs ?? 2000,
            backoffMaxMs: options.backoffMaxMs ?? 5 * 60 * 1000,
            inboundExpireMs: options.inboundExpireMs ?? 30 * 60 * 1000,
            maxStaleBroadcastChecksPerTick:
              options.maxStaleBroadcastChecksPerTick ??
              (signerEnv.POA_DICE_MAX_STALE_INBOUND_CHECKS !== undefined ? Number(signerEnv.POA_DICE_MAX_STALE_INBOUND_CHECKS) : 20),
            staleBroadcastBudgetMs:
              options.staleBroadcastBudgetMs ??
              (signerEnv.POA_DICE_STALE_INBOUND_BUDGET_MS !== undefined ? Number(signerEnv.POA_DICE_STALE_INBOUND_BUDGET_MS) : undefined),
            inboundConfirmBudgetMs:
              options.inboundConfirmBudgetMs ??
              (signerEnv.POA_DICE_INBOUND_CONFIRM_BUDGET_MS !== undefined ? Number(signerEnv.POA_DICE_INBOUND_CONFIRM_BUDGET_MS) : undefined),
            inboundFallbackTimeoutMs:
              options.inboundFallbackTimeoutMs ??
              (signerEnv.POA_DICE_INBOUND_FALLBACK_TIMEOUT_MS !== undefined ? Number(signerEnv.POA_DICE_INBOUND_FALLBACK_TIMEOUT_MS) : 5000),
            txLookupCooldownMs:
              options.txLookupCooldownMs ??
              (signerEnv.POA_DICE_TX_LOOKUP_COOLDOWN_MS !== undefined ? Number(signerEnv.POA_DICE_TX_LOOKUP_COOLDOWN_MS) : 60 * 1000),
            staleBroadcastBackoffBaseMs: options.staleBroadcastBackoffBaseMs ?? 60 * 1000,
            staleBroadcastBackoffMaxMs: options.staleBroadcastBackoffMaxMs ?? 15 * 60 * 1000,
            rotateStaleOnBoot: options.rotateStaleOnBoot,
            // rejected payouts: re-signed only after repeated definitive rejections (see _reconcilePayouts)
            rejectConfirmations: options.rejectConfirmations ?? 3,
            rejectCheckIntervalMs: options.rejectCheckIntervalMs ?? 15000,
            sentGraceMs: options.sentGraceMs ?? 20000,
            stuckAfterMs: options.stuckAfterMs ?? 10 * 60 * 1000,
            // Pause trading when minepoa can't accept transactions; resumes by itself (see ledger-probe.mjs).
            ledgerProbe:
              options.ledgerProbe === false
                ? null
                : options.ledgerProbe ||
                  new LedgerProbe({
                    nodeUrl: client.nodeUrl || options.nodeUrl || watcher.nodeUrl,
                    fallbackUrls: client.fallbackUrls || fallbackUrls,
                    chainId: client.chainId || chainIdForClient,
                    poascanUrl: resolvedIndexer ? resolvedIndexer.baseUrl : resolvedPoascanUrl,
                    poadomainsUrl: domainsClient.enabled ? domainsClient.origin : '',
                    fetchImpl: client.fetch || options.minepoaFetch || globalThis.fetch,
                    intervalMs: options.ledgerProbeIntervalMs ?? 20000,
                    minHoldMs: options.ledgerProbeMinHoldMs ?? 30000,
                    // Slow / busy minepoa is DEGRADED; trading pauses only after this long with no healthy answer.
                    outageHoldMs: options.ledgerOutageHoldMs ?? (Number(signerEnv.POA_DICE_LEDGER_OUTAGE_HOLD_MS) || 10 * 60 * 1000)
                  })
          });
          watcher.bankWallet = key.wallet;
          watcher.attachSettlement(settlement);
          settlement.ready().catch((err) => {
            if (settlement.fatalError) {
              // The stored vault belongs to another bank: permanent, never retried.
              readOnlyState = { status: 'SETTLEMENT_STORE_MISMATCH', error: redactSecrets(settlement.fatalError) };
              settlement.stop();
              return;
            }
            // Store error: stay read-only and keep retrying the load on later ticks (see ChainSettlement).
            readOnlyState = { status: 'SETTLEMENT_STORE_ERROR', error: redactSecrets(err.message), retrying: true };
          });
        } catch (err) {
          readOnlyState = { status: 'SETTLEMENT_STORE_MISMATCH', error: redactSecrets(err.message) };
        }
      }
    }
  }
  const readOnly = () => readOnlyState;
  const publicBankAddress = () => (chainSettlement && !settlement ? null : engine.bankAddress);
  const chainIdValue = () => settlement?.client?.chainId || options.chainId || process.env.POA_CHAIN_ID || DEFAULT_CHAIN_ID;
  /** Exact unsigned transfer the matching action tool expects (null when not buildable). */
  const templateFor = (tool, args, extra = {}) => {
    const tpl = transferTemplates({ tool, args, bankAddress: publicBankAddress(), chainId: chainIdValue(), ...extra });
    return tpl.ok ? tpl : null;
  };
  const explorerFetchImpl = options.minepoaFetch || globalThis.fetch;
  const explorerRoots = [
    watcher.nodeUrl,
    ...parseFallbackUrls(options.fallbackUrls ?? process.env.POA_MINEPOA_FALLBACK_URLS ?? '', watcher.nodeUrl)
  ];
  const isRetryableAddressErr = (err) => {
    const status = Number(err?.status || err?.httpStatus || 0);
    if (status === 400 || status === 404 || status === 422) return false;
    return !/\bHTTP\s+(?:400|404|422)\b/.test(String(err?.message || ''));
  };
  const isRetryableTxFetchError = (errMsg) => {
    const s = String(errMsg || '');
    if (!s || /\bHTTP\s+(?:400|404|422)\b|not found/i.test(s)) return false;
    return /\bHTTP\s+(?:401|403|405|408|425|429|5\d\d)\b|timeout|timed out|abort|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|network|busy|unavailable/i.test(s);
  };
  const chainFetch =
    options.chainFetch ||
    (async (address) => {
      let lastErr;
      for (let i = 0; i < explorerRoots.length; i += 1) {
        try {
          return await fetchExplorerAddress(explorerRoots[i], address, explorerFetchImpl);
        } catch (err) {
          lastErr = err;
          if (!isRetryableAddressErr(err) || i === explorerRoots.length - 1) throw err;
        }
      }
      throw lastErr;
    });
  const chainTxFetch =
    options.chainTxFetch ||
    (async (txid) => {
      let last = { error: 'no explorer nodes configured' };
      for (let i = 0; i < explorerRoots.length; i += 1) {
        const detail = await fetchExplorerTx(explorerRoots[i], txid, explorerFetchImpl);
        if (detail && !detail.error) return detail;
        last = detail || { error: 'empty explorer response' };
        if (!isRetryableTxFetchError(last.error) || i === explorerRoots.length - 1) break;
      }
      if (settlement?.indexer && typeof settlement.indexer.lookupTx === 'function' && isRetryableTxFetchError(last.error)) {
        const ps = await settlement.indexer.lookupTx(txid, { retries: 1, timeoutMs: 5000 }).catch(() => null);
        if (ps && ps.found && ps.tx) {
          return {
            id: ps.tx.id,
            from_addr: ps.tx.from,
            to_addr: ps.tx.to,
            amount: ps.tx.amount,
            memo: ps.tx.memo ?? '',
            atts: ps.tx.atts,
            final: ps.tx.final ? 1 : 0,
            ...(ps.tx.checkpointHeight != null ? { checkpointed: { height: ps.tx.checkpointHeight } } : {}),
            source: 'poascan'
          };
        }
      }
      return last;
    });
  const coveredTxCache = new Map(); // txid -> explorer detail; checkpoint coverage is permanent
  const chainCacheMs = options.chainCacheMs ?? 15000;
  const devEndpoints = options.devEndpoints !== undefined ? Boolean(options.devEndpoints) : process.env.POA_DICE_DEV_ENDPOINTS === '1';
  const adminToken = options.adminToken !== undefined ? options.adminToken : process.env.POA_DICE_ADMIN_TOKEN || null;
  // Vercel Cron sends `Authorization: Bearer $CRON_SECRET` to /api/settlement/tick.
  const cronSecret = options.cronSecret !== undefined ? options.cronSecret : process.env.CRON_SECRET || null;
  const tickBudgetMs = options.tickBudgetMs ?? 25000;
  const readPassBudgetMs = options.readPassBudgetMs ?? 4000;
  const chainCache = new Map();
  const explorerInflight = new Map();
  const txDetailsInflight = new Map();
  const pendingSpend = new Map(); // address -> micros reserved by in-flight batches
  let chainDebits = dataDir ? loadDebits(dataDir) : [];
  const rateLimitMax = options.rateLimitMax ?? Number(process.env.POA_DICE_RATE_LIMIT_PER_MIN ?? 600);
  const trustProxy = options.trustProxy !== undefined ? Boolean(options.trustProxy) : process.env.POA_DICE_TRUST_PROXY === '1';
  const internalProxySecret = options.internalProxySecret ? String(options.internalProxySecret) : null;
  const disallowCustodialPrivkey =
    options.disallowCustodialPrivkey !== undefined
      ? Boolean(options.disallowCustodialPrivkey)
      : process.env.POA_DICE_DISALLOW_CUSTODIAL_PRIVKEY === '1';
  const ipBuckets = new Map();
  const appAuthNonces = new Map(); // replay guard for POST /api/apps/register & /claim
  const webhookDispatcher = new WebhookDispatcher({
    allowLocalhost: Boolean(options.allowLocalWebhooks),
    fetchImpl: options.webhookFetch || globalThis.fetch
  });

  function clientIpOf(req) {
    if (internalProxySecret && req.headers['x-poa-internal-proxy'] === internalProxySecret) {
      const proxied = String(req.headers['x-poa-client-ip'] || '').split(',')[0].trim();
      if (proxied) return proxied;
    }
    const vercelIp = String(req.headers['x-vercel-forwarded-for'] || '').split(',')[0].trim();
    if (vercelIp) return vercelIp;
    if (trustProxy) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (xff) return xff;
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  function checkRateLimit(req) {
    if (!Number.isFinite(rateLimitMax) || rateLimitMax <= 0) return true;
    const rawAppHeader = String(req.headers?.['x-poa-app-id'] || '').trim().toLowerCase();
    const isRegisteredApp = Boolean(rawAppHeader && APP_ID_RE.test(rawAppHeader) && engine.builderApps?.has(rawAppHeader));
    const bucketKey = isRegisteredApp ? `app:${rawAppHeader}` : `ip:${clientIpOf(req)}`;
    const bucketLimit = isRegisteredApp ? rateLimitMax * 2 : rateLimitMax;
    const nowMs = Date.now();
    let b = ipBuckets.get(bucketKey);
    if (!b || nowMs >= b.resetAt) {
      if (ipBuckets.size >= 4000) {
        const oldest = ipBuckets.keys().next().value;
        if (oldest !== undefined) ipBuckets.delete(oldest);
      }
      b = { count: 0, resetAt: nowMs + 60000 };
      ipBuckets.set(bucketKey, b);
    }
    b.count += 1;
    return b.count <= bucketLimit;
  }

  async function cachedExplorer(address, { withTxDetails = false } = {}) {
    const hit = chainCache.get(address);
    let row;
    if (hit && Date.now() - hit.at < chainCacheMs) row = hit.row;
    else {
      let pending = explorerInflight.get(address);
      if (!pending) {
        pending = Promise.resolve()
          .then(() => chainFetch(address))
          .then((fetched) => {
            if (!chainCache.has(address) && chainCache.size >= 1000) {
              const oldest = chainCache.keys().next().value;
              if (oldest !== undefined) chainCache.delete(oldest);
            }
            chainCache.set(address, { at: Date.now(), row: fetched });
            return fetched;
          })
          .finally(() => {
            if (explorerInflight.get(address) === pending) explorerInflight.delete(address);
          });
        explorerInflight.set(address, pending);
      }
      row = await pending;
    }
    if (withTxDetails && !row.txDetails) {
      if (!(row.txs || []).length) {
        row.txDetails = {};
      } else {
        let pendingDetails = txDetailsInflight.get(address);
        if (!pendingDetails || pendingDetails.row !== row) {
          const promise = Promise.resolve()
            .then(() => loadTxDetails(row, chainTxFetch, { cache: coveredTxCache }))
            .then((details) => {
              row.txDetails = details;
              while (coveredTxCache.size > 5000) {
                const oldest = coveredTxCache.keys().next().value;
                if (oldest === undefined) break;
                coveredTxCache.delete(oldest);
              }
              return details;
            })
            .finally(() => {
              if (txDetailsInflight.get(address)?.promise === promise) txDetailsInflight.delete(address);
            });
          pendingDetails = { row, promise };
          txDetailsInflight.set(address, pendingDetails);
        }
        await pendingDetails.promise;
      }
    }
    return row;
  }
  const playerRow = (address) => cachedExplorer(address, { withTxDetails: true });

  function playerSpendable(row) {
    return playerSpendableMicros({
      address: row.address,
      row,
      details: row.txDetails || {},
      debits: chainDebits,
      pendingMicros: pendingSpend.get(row.address) || 0n
    }).spendableMicros;
  }

  /** Live chain context used by every quote/action validator. */
  async function chainContext(address = '') {
    if (!requireChain) return { required: false, ok: true };
    try {
      const bank = await cachedExplorer(engine.bankAddress);
      const ctx = { required: true, ok: true, bankMicros: toMicros(bank.balance || '0') };
      if (address && isValidPoaAddress(address)) {
        ctx.playerSpendableMicros = playerSpendable(await playerRow(address));
      }
      return ctx;
    } catch {
      const probe = settlement?.ledgerProbe;
      if (probe && !probe.hold() && probe.status !== 'UNAVAILABLE') {
        const bal = settlement?.lastBankBalance?.balance ?? settlement?.shared?.onChainBankBalancePoa ?? null;
        if (bal !== null && bal !== undefined && bal !== '') {
          return { required: true, ok: true, degraded: true, bankMicros: toMicros(bal) };
        }
      }
      return { required: true, ok: false };
    }
  }

  /** Bets / withdrawals pause while the books are reconciled with the ledger (see chain-settlement). */
  const tradingHold = async () => (settlement && !readOnlyState ? settlement.ensureReconciled() : null);
  const holdBlock = (q, hold) =>
    hold ? { ...q, valid: false, instant: false, withinLimits: false, code: hold.status, reason: hold.reason, error: hold.reason } : q;

  /** Bank coverage of a worst-case payout (quotes). null when not chain-settled. */
  const betCoverage = async (worstMicros) => {
    if (!settlement || readOnlyState) return null;
    await settlement.ensureFreshBalance();
    return settlement.betCoverage(worstMicros);
  };
  const coverageBlock = (q, cov) => {
    if (!cov || !q || q.valid === false) return cov && q ? { ...q, coverage: coverageView(cov) } : q;
    if (cov.ok) return { ...q, coverage: coverageView(cov) };
    return { ...q, valid: false, withinLimits: false, code: cov.code, reason: cov.reason, error: cov.reason, coverage: coverageView(cov) };
  };
  const coverageView = (cov) => ({
    ok: cov.ok,
    code: cov.code || 'ok',
    freePoa: cov.freeMicros !== undefined ? fromMicros(cov.freeMicros) : null,
    worstCasePayoutPoa: cov.worstMicros !== undefined ? fromMicros(cov.worstMicros) : null
  });

  // Live, read-only balance for any poa1 address (checkpoint balance + txs the checkpoint doesn't cover yet).
  const balanceFor = (address) => walletBalance(address, { fetchImpl: options.walletFetch || globalThis.fetch, node: watcher.nodeUrl || 'https://minepoa.com' });
  const mcpHooks = {
    walletBalance: balanceFor,
    readOnly,
    tradingHold,
    betCoverage,
    chainRequired: requireChain,
    chainContext,
    adminToken,
    disallowCustodialPrivkey,
    bankAddress: () => publicBankAddress(),
    chainId: () => chainIdValue(),
    waitPollMs: options.mcpWaitPollMs,
    runAdminMutation: (fn, opts) => (settlement ? settlement.runAdminMutation(fn, opts) : Promise.resolve(fn())),
    reserveSpend(address, micros) {
      pendingSpend.set(address, (pendingSpend.get(address) || 0n) + BigInt(micros));
    },
    releaseSpend(address, micros) {
      const left = (pendingSpend.get(address) || 0n) - BigInt(micros);
      if (left > 0n) pendingSpend.set(address, left);
      else pendingSpend.delete(address);
    },
    noteDebit(address, txid, amountPoa) {
      noteChainDebit(address, txid, amountPoa);
    }
  };
  const mcpHandler = new McpHandler({ engine, watcher, hooks: mcpHooks });

  function sha256Equal(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
  }

  function isAdmin(req) {
    if (!adminToken) return false;
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return false;
    return sha256Equal(auth.slice(7), adminToken);
  }

  function bearerIs(req, secret) {
    if (!secret) return false;
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return false;
    return sha256Equal(auth.slice(7), secret);
  }

  function denyAdmin(res, req = null) {
    return sendJsonResponse(
      res,
      adminToken ? 401 : 403,
      {
        ok: false,
        error: adminToken
          ? 'Admin action: send Authorization: Bearer <POA_DICE_ADMIN_TOKEN>'
          : 'Admin actions are disabled (set POA_DICE_ADMIN_TOKEN on the server to enable)'
      },
      { cors: false, req }
    );
  }

  async function assertChainSpendable(address, amountPoa) {
    if (!requireChain) return;
    let row;
    try {
      row = await playerRow(address);
    } catch (err) {
      const error = new Error('minepoa.com balance is unavailable. This action was not booked.');
      error.status = 503;
      throw error;
    }
    const have = playerSpendable(row);
    const need = toMicros(amountPoa);
    if (have < need) {
      const error = new Error(
        `On-chain spendable balance is ${formatMicros(have)} POA. This signer does not hold ${amountPoa} POA, so nothing was booked.`
      );
      error.status = 400;
      throw error;
    }
  }

  function noteChainDebit(address, txid, amountPoa) {
    if (!requireChain || !txid) return;
    chainDebits = rememberDebit(chainDebits, {
      txid,
      address,
      amountMicros: toMicros(amountPoa).toString()
    });
    if (dataDir) saveDebits(dataDir, chainDebits);
  }

  // Broadcast every engine event over SSE in near real-time (<10ms).
  // Exactly ONE frame per event: `id:` carries the event id (browsers expose it as lastEventId) and the
  // event type travels inside the JSON, so EventSource.onmessage, curl and agents all see it once.
  // (Previously each event was written twice: a named `event:` frame plus a generic copy.)
  // A bounded id set also drops an event that is published twice (e.g. re-emitted after a reload).
  engine.onEvent(broadcastSseEvent);
  engine.onEvent((evt) => {
    if (!evt || evt.type !== 'bet.settled' || !evt.payload?.appId) return;
    const app = engine.getBuilderApp(evt.payload.appId, { includeSecret: true });
    if (!app || !app.webhookUrl || !app.webhookSecret) return;
    webhookDispatcher.dispatch({
      url: app.webhookUrl,
      secret: app.webhookSecret,
      event: evt.type,
      payload: evt.payload
    });
  });

  function settlementBrief() {
    if (!chainSettlement) return { mode: 'simulated', status: 'SIMULATED', readOnly: false, note: 'Local demo ledger: nothing moves on minepoa' };
    if (readOnlyState) {
      return {
        mode: 'chain',
        status: readOnlyState.status,
        readOnly: true,
        error: readOnlyState.error,
        ...(settlement ? { trading: 'READ_ONLY', vaultLoad: settlement.loadView(), writer: settlement.writer.view() } : {})
      };
    }
    const sum = settlement.summary();
    return {
      mode: 'chain',
      status: 'OK',
      readOnly: false,
      trading: sum.trading,
      ledger: sum.ledger,
      reconcile: sum.reconcile ? { status: sum.reconcile.status, reason: sum.reconcile.reason, inReview: sum.reconcile.inReview } : null,
      bankKeySource,
      confirmPolicy: sum.confirmPolicy,
      store: sum.store,
      storeDurable: sum.storeDurable,
      lastTick: sum.lastTick,
      lastError: sum.lastError,
      lastErrorAt: sum.lastErrorAt,
      onChainBankBalancePoa: sum.onChainBankBalancePoa,
      bankBalance: sum.bankBalance,
      inbound: sum.inbound,
      outbound: sum.outbound,
      headOutbound: Array.isArray(sum.headOutbound) ? sum.headOutbound.slice(0, 3) : [],
      stuckPayouts: sum.stuckPayouts,
      repaymentQueue: sum.repaymentQueue,
      ledgerUi: ledgerUiState({
        probeStatus: sum.ledger?.status ?? null,
        trading: sum.trading,
        chainOk: null,
        navPoa: fromMicros(engine.bankNavMicros),
        hasChain: requireChain,
        readOnly: Boolean(readOnlyState),
        reconcileStatus: sum.reconcile?.status ?? null,
        checks: sum.ledger?.checks ?? null
      }),
      writer: sum.writer,
      leader: sum.leader,
      foreignOutflows: sum.foreignOutflows,
      vaultLoad: sum.vaultLoad
    };
  }

  // Average play time (seconds) over the last 20 settled plays (all-time under allTime); null with no chain settlement (local demo ledger).
  function playTimeBrief() {
    if (!settlement) return { window: 'last-20', avgPlaySeconds: null, plays: 0, note: 'Plays are timed only with chain settlement' };
    try {
      return settlement.playTimeStats();
    } catch {
      return { window: 'last-20', avgPlaySeconds: null, plays: 0 };
    }
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const privileged = isPrivilegedPath(pathname);
    const sendJson = (r, status, data) => sendJsonResponse(r, status, data, { cors: !privileged, req });
    const respondJson = (status, data) => sendJson(res, status, data);
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          ...requestSecurityHeaders(req),
          ...(!privileged
            ? {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Poa-App-Id',
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
              }
            : {})
        });
        res.end();
        return;
      }

      if (pathname === '/favicon.ico' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(204, { ...requestSecurityHeaders(req), 'Cache-Control': 'public, max-age=86400' });
        res.end();
        return;
      }
      // Hosts that freeze idle instances stall setInterval; any request nudges a stale settlement loop.
      // Serverless instances have no loop timer at all; the request kick (and the cron tick) drive them.
      if (settlement && (!readOnlyState || readOnlyState.retrying) && !settlement.passMode && (!settlement.lastTick || Date.now() - settlement.lastTick > 20000)) settlement.kick();
      // Pass mode: when shared status is already fresh, trigger any due pass asynchronously so status
      // reads answer immediately instead of stalling 4s on slow upstream calls (pass ?sync=1 to await).
      // When shared status is stale or absent (cold boot / recovery), await the bounded pass synchronously.
      if (settlement && settlement.passMode && (!readOnlyState || readOnlyState.retrying) && req.method === 'GET' && (pathname === '/api/health' || pathname === '/api/settlement' || /^\/api\/tx\/[0-9a-f]+\/status$/.test(pathname))) {
        const forceSync = urlObj.searchParams.get('sync') === '1' || options.nonBlockingReadPass === false || process.env.POA_DICE_BLOCKING_READ_PASS === '1';
        const freshShared = typeof settlement._sharedFresh === 'function' && settlement._sharedFresh();
        const standbyWaiting =
          typeof settlement._sharedWaitingLive === 'function' &&
          settlement._sharedWaitingLive() &&
          (!settlement.shared?.holder || settlement.shared.holder !== settlement.writer?.holder);
        if ((freshShared || standbyWaiting) && !forceSync) {
          if (!standbyWaiting) settlement.maybePass({ budgetMs: readPassBudgetMs }).catch(() => {});
        } else {
          await settlement.maybePass({ budgetMs: readPassBudgetMs }).catch(() => {});
        }
      }

      const isExplorerAddressGet =
        req.method === 'GET' &&
        requireChain &&
        Boolean(urlObj.searchParams.get('address')) &&
        (pathname === '/api/state' || pathname === '/api/status' || pathname === '/api/quote/batch' || pathname === '/api/quote/actions');
      if (
        (req.method === 'POST' || pathname === '/api/audit/chain' || pathname.startsWith('/api/wallet/') || isExplorerAddressGet) &&
        pathname !== '/api/settlement/tick' &&
        !checkRateLimit(req)
      ) {
        res.setHeader('Retry-After', '5');
        return sendJson(res, 429, { ok: false, error: 'Too many requests; retry shortly.' });
      }

      if (readOnlyState && req.method === 'POST' && WRITE_PATHS.has(pathname)) {
        return sendJson(res, 503, { ok: false, status: readOnlyState.status, error: readOnlyState.error });
      }

      // One bounded settlement pass (Vercel Cron, every minute): take or renew the bank writer lease and,
      // as the writer, settle / reconcile once and publish the shared status. Idempotent; work left over
      // is finished by whichever instance holds the lease next. Bearer CRON_SECRET or the admin token.
      if (pathname === '/api/settlement/tick' && (req.method === 'GET' || req.method === 'POST')) {
        if (!bearerIs(req, cronSecret) && !isAdmin(req)) {
          return respondJson(cronSecret || adminToken ? 401 : 403, { ok: false, error: cronSecret || adminToken ? 'Send Authorization: Bearer <CRON_SECRET>' : 'The tick endpoint is disabled (set CRON_SECRET on the server)' });
        }
        if (!settlement) return respondJson(503, { ok: false, error: readOnlyState ? readOnlyState.status : 'chain settlement is not running on this instance' });
        const started = Date.now();
        let timer;
        const finished = await Promise.race([
          settlement.tick().then(() => true),
          new Promise((r) => {
            timer = setTimeout(() => r(false), tickBudgetMs);
          })
        ]).finally(() => clearTimeout(timer));
        const sum = settlement.summary();
        return respondJson(200, {
          ok: true,
          finished,
          tookMs: Date.now() - started,
          writer: sum.writer,
          leader: sum.leader,
          trading: sum.trading,
          reconcile: { status: sum.reconcile.status, reason: sum.reconcile.reason },
          lastTick: sum.lastTick,
          lastGoodTick: sum.lastGoodTick,
          lastError: sum.lastError ? redactSecrets(sum.lastError) : null,
          inbound: sum.inbound,
          outbound: sum.outbound
        });
      }

      if (pathname === '/api/settlement' && req.method === 'GET') {
        return sendJson(res, 200, settlement ? settlement.summary() : settlementBrief());
      }

      const txStatusMatch = pathname.match(/^\/api\/tx\/([0-9a-f]{64}|[0-9a-f]{24})\/status$/);
      if (txStatusMatch && req.method === 'GET') {
        const id = txStatusMatch[1];
        let st = settlement ? settlement.getTxStatus(id) : engine.processedTxids.has(id) ? { txid: id, status: 'CONFIRMED', mode: 'simulated' } : null;
        if (!st && settlement) st = await settlement.lookupLedger(id);
        return st ? sendJson(res, 200, st) : sendJson(res, 404, { error: 'Unknown txid' });
      }

      if (pathname === '/api/audit/chain' && req.method === 'GET') {
        if (!settlement) return sendJson(res, 200, { checked: false, reason: readOnlyState ? readOnlyState.status : 'simulated mode' });
        try {
          return sendJson(res, 200, { checked: true, ...(await settlement.auditAgainstChain()) });
        } catch (err) {
          return sendJson(res, 503, { checked: false, error: redactSecrets(err.message) });
        }
      }

      // Live wallet balance (read-only, no keys): GET /api/wallet/<poa1 address>/balance
      const walletMatch = pathname.match(/^\/api\/wallet\/([^/]+)\/balance$/);
      if (walletMatch && req.method === 'GET') {
        let address = '';
        try { address = decodeURIComponent(walletMatch[1]).trim(); } catch { address = ''; }
        if (looksLikePrivkey(address)) return sendJson(res, 400, { error: 'That looks like a private key, not an address. Never send a private key; use the poa1 address.' });
        if (!isPoaAddress(address)) return sendJson(res, 400, { error: 'Not a valid poa1 address' });
        try {
          return sendJson(res, 200, await balanceFor(address));
        } catch (err) {
          if (err.kind === 'busy') return sendJson(res, 503, { error: 'The minepoa ledger is catching up. Retry shortly.', retryAfterSeconds: err.retryAfter || 15 });
          if (err.kind === 'network' || err.kind === 'timeout') return sendJson(res, 502, { error: 'Could not reach minepoa.com. Retry shortly.' });
          return sendJson(res, 502, { error: redactSecrets(String(err.message || err)) });
        }
      }

      // 1. Health endpoint
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          protocol: 'poa-dice/v1',
          chainId: chainIdValue(),
          bankAddress: publicBankAddress(),
          devReserveAddress: DEV_RESERVE_ADDRESS,
          devFeeBps: 10,
          settlement: settlementBrief(),
          playTime: playTimeBrief(),
          stateRootSha256: engine.computeStateRoot(),
          connectedSseClients: sseClients.size,
          mcpEndpoint: '/mcp',
          chainRequired: requireChain,
          adminActionsEnabled: Boolean(adminToken),
          signer: signerInfo
        });
      }

      // 2. Near Real-Time SSE Stream
      if (pathname === '/api/stream' && req.method === 'GET') {
        if (maxSseClients > 0 && sseClients.size >= maxSseClients) {
          return sendJson(res, 503, { ok: false, error: 'Too many concurrent SSE streams.' });
        }
        const ip = clientIpOf(req);
        const curSse = sseCountByIp.get(ip) || 0;
        if (maxSsePerIp > 0 && curSse >= maxSsePerIp) {
          return sendJson(res, 429, { ok: false, error: 'Too many concurrent SSE streams from this IP.' });
        }
        req.setTimeout?.(0);
        res.setTimeout?.(0);
        sseCountByIp.set(ip, curSse + 1);
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          sseClients.delete(res);
          sseCleanup.delete(res);
          const left = (sseCountByIp.get(ip) || 1) - 1;
          if (left > 0) sseCountByIp.set(ip, left);
          else sseCountByIp.delete(ip);
        };
        sseCleanup.set(res, cleanup);
        sseClients.add(res);
        res.once?.('close', cleanup);
        res.once?.('finish', cleanup);
        res.once?.('error', () => removeSseClient(res, { destroy: true }));
        try {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'Access-Control-Allow-Origin': '*',
            'X-Content-Type-Options': 'nosniff'
          });
        } catch {
          removeSseClient(res, { destroy: true });
          return;
        }
        writeSseFrame(
          res,
          `data: ${JSON.stringify({
            type: 'stream.connected',
            ts: Math.floor(Date.now() / 1000),
            payload: {
              stateRootSha256: engine.computeStateRoot(),
              bankNavPoa: engine.getStateSummary().bankroll.bankNavPoa,
              devReserveAddress: DEV_RESERVE_ADDRESS
            }
          })}\n\n`
        );
        return;
      }

      // 3. Full State Summary & Deterministic Invariant Audit
      if ((pathname === '/api/state' || pathname === '/api/status') && req.method === 'GET') {
        const address = urlObj.searchParams.get('address') || '';
        const summary = engine.getStateSummary(address);
        summary.bankAddress = publicBankAddress();
        if (summary.treasury) summary.treasury.bankAddress = publicBankAddress();
        summary.chainId = chainIdValue();
        summary.settlement = settlementBrief();
        summary.playTime = playTimeBrief();
        const settledKeys = engine.getPlayedKeysSet();
        const allPlayedKeys = new Set(settledKeys);
        let pendingBetsCount = Number(summary.stats?.pendingBetsCount || 0);
        let latestInboundRec = null;
        if (settlement?.state?.inbound) {
          pendingBetsCount = 0;
          for (const rec of Object.values(settlement.state.inbound)) {
            if (!rec || rec.action !== 'BET') continue;
            if (rec.status === 'BOOKED' || rec.status === 'SEEN' || rec.status === 'BROADCAST') {
              if (rec.from) allPlayedKeys.add(rec.from);
            }
            if (rec.status === 'SEEN' || rec.status === 'BROADCAST') {
              pendingBetsCount += 1;
              if (!latestInboundRec || Number(rec.seq || 0) > Number(latestInboundRec.seq || 0)) {
                latestInboundRec = rec;
              }
            }
          }
        }
        const explorerBase = `${String(watcher?.nodeUrl || 'https://minepoa.com').replace(/\/+$/, '')}/api/explorer/tx/`;
        let latestInbound = null;
        if (latestInboundRec) {
          const parsedLatest = parseDiceMemo(String(latestInboundRec.memo || ''));
          latestInbound = {
            txid: latestInboundRec.txid,
            gameId: parsedLatest.valid ? parsedLatest.gameId || 'dice' : 'dice',
            address: latestInboundRec.from || null,
            amountPoa: latestInboundRec.amountPoa || null,
            direction: parsedLatest.valid ? parsedLatest.direction || null : null,
            targetBps: parsedLatest.valid && Number.isFinite(parsedLatest.targetBps) ? parsedLatest.targetBps : null,
            status: latestInboundRec.status,
            ts: latestInboundRec.ledgerTs || (latestInboundRec.submittedAt ? Math.floor(latestInboundRec.submittedAt / 1000) : null),
            explorer: `${explorerBase}${encodeURIComponent(latestInboundRec.txid)}`
          };
        }
        let latestBet = summary.recentBets?.[0] ? { ...summary.recentBets[0] } : null;
        if (latestBet && settlement?.state?.outbound) {
          const outRec =
            (latestBet.payoutOrderId && settlement.state.outbound[latestBet.payoutOrderId]) ||
            Object.values(settlement.state.outbound).find((o) => o && o.sourceTxid === latestBet.betTxid && o.kind === 'BET_WIN_PAYOUT') ||
            null;
          if (outRec) {
            if (outRec.txid && !latestBet.payoutTxid) latestBet.payoutTxid = outRec.txid;
            latestBet.payoutStatus = outRec.status || null;
          }
        }
        summary.stats = {
          ...summary.stats,
          uniqueKeysPlayed: allPlayedKeys.size,
          keysPlayed: allPlayedKeys.size,
          uniqueKeysSettled: settledKeys.size,
          pendingKeysCount: Math.max(0, allPlayedKeys.size - settledKeys.size),
          pendingBetsCount,
          latestPlayerAddress: latestInbound?.address || latestBet?.address || summary.stats?.latestPlayerAddress || null
        };
        summary.liveActivity = {
          latestBet,
          latestInbound,
          pendingBetsCount,
          explorerBaseUrl: explorerBase
        };
        summary.domains = {
          origin: domainsClient.origin,
          enabled: domainsClient.enabled,
          services: domainsClient.peekServices()
        };
        summary.networkServices = settlement?.ledgerProbe?.lastServices || null;
        if (requireChain) {
          try {
            const [bank, dev] = await Promise.all([
              cachedExplorer(engine.bankAddress),
              cachedExplorer(DEV_RESERVE_ADDRESS).catch(() => null)
            ]);
            let player = null;
            if (address && isValidPoaAddress(address)) {
              const row = await playerRow(address);
              player = {
                address: row.address,
                balance: row.balance,
                spendable: formatMicros(playerSpendable(row))
              };
            }
            summary.chain = {
              ok: true,
              node: watcher.nodeUrl,
              bank: { address: bank.address, balance: bank.balance },
              dev: dev ? { address: dev.address, balance: dev.balance } : null,
              player,
              error: null
            };
          } catch (err) {
            summary.chain = {
              ok: false,
              node: watcher.nodeUrl,
              error: redactSecrets(err.message || 'chain unavailable')
            };
          }
        }
        summary.ledgerUi = ledgerUiState({
          probeStatus: summary.settlement?.ledger?.status ?? null,
          trading: summary.settlement?.trading ?? null,
          chainOk: summary.chain ? summary.chain.ok : null,
          navPoa: summary.bankroll?.bankNavPoa ?? null,
          hasChain: requireChain,
          readOnly: Boolean(readOnlyState),
          reconcileStatus: summary.settlement?.reconcile?.status ?? null,
          checks: summary.settlement?.ledger?.checks ?? null
        });
        if (summary.settlement) summary.settlement.ledgerUi = summary.ledgerUi;
        return sendJson(res, 200, summary);
      }

      if (pathname === '/api/audit' && req.method === 'GET') {
        return sendJson(res, 200, engine.verifySystemInvariants());
      }

      // 4. Quote Endpoints
      if (pathname === '/api/quote/bet' && (req.method === 'POST' || req.method === 'GET')) {
        const body = req.method === 'POST' ? await readJsonBody(req) : Object.fromEntries(urlObj.searchParams);
        const quote = engine.quoteBet({
          address: body.address || '',
          amountPoa: body.amountPoa || body.amount_poa || '10.000000',
          targetBps: Number(body.targetBps ?? body.target_bps ?? 4950),
          direction: body.direction || 'under'
        });
        const held = holdBlock(quote, await tradingHold());
        return sendJson(res, 200, quote.payoutOnWinMicros ? coverageBlock(held, await betCoverage(BigInt(quote.payoutOnWinMicros))) : held);
      }

      if (pathname === '/api/quote/batch' && req.method === 'GET') {
        const p = Object.fromEntries(urlObj.searchParams);
        const chain = await chainContext(p.address || '');
        const params = {
          address: p.address || '',
          amountPoa: p.amountPoa ?? p.amount_poa,
          targetBps: Number(p.targetBps ?? p.target_bps),
          direction: p.direction,
          clientSeed: p.clientSeed ?? p.client_seed ?? null,
          maxTotalSpendPoa: p.maxTotalSpendPoa ?? null,
          chain
        };
        const hold = await tradingHold();
        const roBlock = (q) => (readOnlyState ? { ...q, valid: false, code: readOnlyState.status, reason: `Vault is read-only (${readOnlyState.status.replace(/_/g, ' ')})`, error: readOnlyState.error } : holdBlock(q, hold));
        const covBlock = async (q) => (q && q.maxPotentialPayoutPoa ? coverageBlock(q, await betCoverage(toMicros(q.maxPotentialPayoutPoa))) : q);
        const withTpl = (q) =>
          q && q.valid
            ? { ...q, transferTemplate: templateFor('dice_batch_roll', { count: q.count, amount_poa: params.amountPoa, target_bps: params.targetBps, direction: params.direction, client_seed: params.clientSeed ?? undefined, address: params.address || undefined }) }
            : q;
        if (p.count) return sendJson(res, 200, withTpl(await covBlock(roBlock(quoteBatch(engine, { ...params, count: Number(p.count) })))));
        const counts = [];
        for (const q of quoteAllCounts(engine, params).map(roBlock)) counts.push(withTpl(await covBlock(q)));
        return sendJson(res, 200, {
          chain: { required: chain.required, ok: chain.ok },
          counts
        });
      }

      // One call for every non-roll action button on the page (stake/withdraw/claim/auto-bet).
      if (pathname === '/api/quote/actions' && req.method === 'GET') {
        const p = Object.fromEntries(urlObj.searchParams);
        const address = p.address && isValidPoaAddress(p.address) ? p.address : '';
        const chain = await chainContext(address);
        const addressError = p.address && !address ? 'Player address must be a valid poa1… address' : null;
        const forceEarly = p.forceEarly === '1' || p.forceEarly === 'true';
        const out = {
          chain: { required: chain.required, ok: chain.ok },
          address,
          addressError,
          stake: quoteStake(engine, { address, amountPoa: p.depositPoa, lockEpochs: Number(p.lockEpochs ?? 0), referrer: p.referrer || '', chain }),
          extendLock: quoteExtendLock(engine, { address, lockEpochs: Number(p.extendLockEpochs ?? p.lockEpochs ?? 0), chain }),
          withdraw: quoteUnstake(engine, { address, bps: Number(p.withdrawBps ?? 10000), forceEarly, chain }),
          claim: quoteClaimYield(engine, { address, chain }),
          autoBet: quoteAutoBet(engine, {
            address,
            strategy: p.strategy || 'flat',
            baseWagerPoa: p.amountPoa,
            targetBps: Number(p.targetBps),
            direction: p.direction,
            rolls: Number(p.autoRolls ?? 5),
            clientSeed: p.clientSeed || 'agent-auto',
            chain
          })
        };
        if (readOnlyState) {
          for (const k of ['stake', 'extendLock', 'withdraw', 'claim', 'autoBet']) {
            out[k] = { ...out[k], valid: false, code: readOnlyState.status, reason: `Vault is read-only (${readOnlyState.status.replace(/_/g, ' ')})` };
          }
        } else if (settlement) {
          out.autoBet = { ...out.autoBet, executionMode: 'sequential_mcp' };
          const hold = await tradingHold();
          // A ledger outage also stops stakes and lock extensions: the transfer could not be broadcast or confirmed.
          if (hold) {
            for (const k of hold.status === LEDGER_HOLD ? ['stake', 'extendLock', 'withdraw', 'claim', 'autoBet'] : ['withdraw', 'claim', 'autoBet']) {
              out[k] = holdBlock(out[k], hold);
            }
          } else if (out.autoBet?.valid && out.autoBet.quote?.payoutOnWinMicros) {
            out.autoBet = coverageBlock(out.autoBet, await betCoverage(BigInt(out.autoBet.quote.payoutOnWinMicros)));
          }
        }
        const addr = address || undefined;
        if (out.stake?.valid) out.stake.transferTemplate = templateFor('bank_stake', { amount_poa: out.stake.amountPoa, lock_epochs: out.stake.lockEpochs, referrer: out.stake.referrer || undefined, address: addr });
        if (out.extendLock?.valid) out.extendLock.transferTemplate = templateFor('bank_extend_lock', { lock_epochs: out.extendLock.lockEpochs, address: addr });
        if (out.withdraw?.valid) out.withdraw.transferTemplate = templateFor('bank_withdraw', { mode: out.withdraw.mode, bps: out.withdraw.bps, force_early: Boolean(out.withdraw.quote?.forcedEarlyExit || out.withdraw.forceEarly), address: addr });
        if (out.claim?.valid && out.claim.shares) out.claim.transferTemplate = templateFor('bank_claim_yield', { address: addr }, { claimShares: out.claim.shares, claimLocked: Boolean(out.claim.isLocked) });
        return sendJson(res, 200, out);
      }

      if (pathname === '/api/quote/deposit' && (req.method === 'POST' || req.method === 'GET')) {
        const body = req.method === 'POST' ? await readJsonBody(req) : Object.fromEntries(urlObj.searchParams);
        const quote = engine.quoteDeposit({
          address: body.address || '',
          amountPoa: body.amountPoa || body.amount_poa || '100.000000',
          lockEpochs: Number(body.lockEpochs ?? body.lock_epochs ?? 0)
        });
        const dHold = await tradingHold();
        return sendJson(res, 200, dHold && dHold.status === LEDGER_HOLD ? holdBlock(quote, dHold) : quote);
      }

      if (pathname === '/api/quote/withdraw' && (req.method === 'POST' || req.method === 'GET')) {
        const body = req.method === 'POST' ? await readJsonBody(req) : Object.fromEntries(urlObj.searchParams);
        const quote = engine.quoteWithdraw({
          address: body.address || '',
          mode: body.mode || 'ALL',
          bpsToRedeem: body.bpsToRedeem ?? body.bps,
          sharesToRedeem: body.sharesToRedeem ?? body.shares,
          forceEarly: body.forceEarly === true || body.forceEarly === '1' || body.forceEarly === 'true' || body.force_early === true,
          claimYieldOnly: body.claimYieldOnly === true || body.claimYieldOnly === '1' || body.claim_yield_only === true
        });
        return sendJson(res, 200, holdBlock(quote, await tradingHold()));
      }

      // 5. Submit Pre-Signed POA Transaction (Self-Custody Ed25519 Verified)
      if (pathname === '/api/tx/submit' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const txEnvelope = body.tx || body;
        const receipt = await watcher.submitSignedTransaction(txEnvelope);
        return sendJson(res, settlement ? 202 : 200, { ok: true, receipt });
      }

      // 6. Client/Agent Local Wallet Generator & Sign-and-Submit Helper
      // Never serve private keys to visitors. The old shared-key /api/wallet/dev is gone,
      // and /api/wallet/generate only exists in explicit local dev/test mode.
      if (pathname === '/api/wallet/dev') {
        return sendJson(res, 404, { error: 'Not available. Sign with your own agent via the copied prompt.' });
      }
      if (pathname === '/api/wallet/generate' && req.method === 'POST') {
        if (!devEndpoints) return sendJson(res, 404, { error: 'Not available. Sign with your own agent via the copied prompt.' });
        const kp = genKeypair();
        return sendJson(res, 200, {
          address: kp.address,
          pubkey: kp.pubkey,
          privkey: kp.privkey,
          note: 'Generated Ed25519 PoA wallet. Keep privkey in local storage / memory only.'
        });
      }

      if (pathname === '/api/action/sign-and-submit' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (disallowCustodialPrivkey && body.privkey) {
          return sendJson(res, 400, {
            ok: false,
            code: 'custodial_privkey_disabled',
            error: 'Server-side privkey signing is disabled on this instance; sign locally and submit signed_tx via /api/tx/submit.'
          });
        }
        if (settlement && !body.privkey) {
          return sendJson(res, 400, { ok: false, error: 'Chain-settled server: sign with your own wallet' });
        }
        const wallet = body.privkey ? walletFromPrivkey(body.privkey) : genKeypair();
        const action = String(body.action || 'BET').toUpperCase();
        const memo = formatDiceMemo({
          action,
          gameId: body.gameId || body.game_id || 'dice',
          side: body.side,
          targetMultiplierBps: body.targetMultiplierBps ?? body.target_multiplier_bps,
          direction: body.direction || 'under',
          targetBps: Number(body.targetBps ?? 4950),
          clientSeed: body.clientSeed || 'web-client',
          appId: body.appId ?? body.app_id ?? null,
          lockEpochs: Number(body.lockEpochs || 0),
          referrer: body.referrer || null,
          shares: body.shares || null,
          bps: body.bps || (body.mode === 'ALL' ? 10000 : null),
          forceEarly: Boolean(body.forceEarly || body.force_early),
          claimYieldOnly: Boolean(body.claimYieldOnly || body.claim_yield_only),
          text: body.text || ''
        });
        const amount =
          action === 'LP_WITHDRAW' || action === 'LP_LOCK' || action === 'LP_CLAIM_YIELD' || action === 'CHAT' || action === 'CLAIM' || action === 'APP_CLAIM'
            ? '0.000001'
            : String(body.amountPoa || '10.000000');
        if (action === 'BET' || action === 'LP_ADD') {
          await assertChainSpendable(wallet.address, amount);
        }
        const signedTx = await watcher.buildPlayerTransfer(wallet, { amount, memo, nonce: body.nonce ? Number(body.nonce) : null });
        const receipt = await watcher.submitSignedTransaction(signedTx);
        if ((action === 'BET' || action === 'LP_ADD') && (receipt?.action === 'BET_SETTLED' || receipt?.action === 'LP_DEPOSIT')) {
          noteChainDebit(wallet.address, signedTx.id, amount);
        }
        return sendJson(res, 200, {
          ok: true,
          signerAddress: wallet.address,
          signedTx,
          receipt
        });
      }

      if (pathname === '/api/action/batch-roll' && req.method === 'POST') {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        if (disallowCustodialPrivkey && body.privkey) {
          return sendJson(res, 400, {
            ok: false,
            code: 'custodial_privkey_disabled',
            error: 'Server-side privkey signing is disabled on this instance; sign locally and pass signed_txs.'
          });
        }
        if (requireChain && !body.privkey && !Array.isArray(body.signed_txs)) {
          return sendJson(res, 400, { ok: false, error: 'This server is chain-backed: pass signed_txs or privkey.' });
        }
        try {
          const out = await executeBatch({ engine, watcher, hooks: mcpHooks, args: body });
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, err.status || 400, {
            ok: false,
            ...(err.code ? { code: err.code } : {}),
            error: redactSecrets(err.message),
            quote: err.quote || null
          });
        }
      }

      if (pathname === '/api/action/auto-bet' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (settlement) {
          return sendJson(res, 400, {
            ok: false,
            code: 'chain_mode_sequential_required',
            error:
              'Auto-bet strategies require sequential roll settlement and are not supported on a chain-settled server; use /api/action/batch-roll with signed_txs or submit rolls sequentially.'
          });
        }
        if (disallowCustodialPrivkey && body.privkey) {
          return sendJson(res, 400, {
            ok: false,
            code: 'custodial_privkey_disabled',
            error: 'Server-side privkey signing is disabled on this instance.'
          });
        }
        const wallet = body.privkey ? walletFromPrivkey(body.privkey) : genKeypair();
        const rolls = Math.max(1, Math.min(25, Number(body.rolls ?? 5)));
        const each = String(body.baseWagerPoa || body.amountPoa || '10.000000');
        const strategy = body.strategy || 'quarter_kelly';
        const aq = quoteAutoBet(engine, {
          address: wallet.address,
          strategy,
          baseWagerPoa: each,
          targetBps: Number(body.targetBps ?? 4950),
          direction: body.direction || 'under',
          rolls,
          clientSeed: body.clientSeed || 'web-auto-strategy',
          maxTotalSpendPoa: body.maxTotalSpendPoa || null,
          chain: await chainContext(wallet.address)
        });
        if (!aq.valid) {
          return sendJson(res, 400, { ok: false, code: aq.code || 'invalid_auto_bet', error: aq.reason || 'Auto-bet parameters outside allowed limits', quote: aq });
        }
        await assertChainSpendable(wallet.address, aq.worstCaseSpendPoa || fromMicros(toMicros(each) * BigInt(rolls)));
        const result = watcher.executeAutoStrategy({
          wallet,
          strategy,
          baseWagerPoa: each,
          targetBps: Number(body.targetBps ?? 4950),
          direction: body.direction || 'under',
          rolls,
          clientSeed: body.clientSeed || 'web-auto-strategy',
          stopOnProfitPoa: body.stopOnProfitPoa || null,
          stopOnLossPoa: body.stopOnLossPoa || null,
          maxTotalSpendPoa: aq.maxTotalSpendPoa
        });
        for (const receipt of result.receipts || []) {
          if (receipt?.betTxid && receipt.wagerPoa) noteChainDebit(wallet.address, receipt.betTxid, receipt.wagerPoa);
        }
        return sendJson(res, 200, result);
      }

      // 7. Provably Fair Verification & Seed Rotation
      if (pathname === '/api/verify' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const verification = verifyRoll({
          serverSeed: body.serverSeed || body.server_seed,
          serverSeedHash: body.serverSeedHash || body.server_seed_hash,
          clientSeed: body.clientSeed || body.client_seed || 'default',
          nonce: Number(body.nonce || 1),
          betTxid: body.betTxid || body.bet_txid || '0',
          targetBps: Number(body.targetBps ?? body.target_bps ?? 4950),
          direction: body.direction || 'under'
        });
        return sendJson(res, 200, verification);
      }

      // One-time binding of the vault store to the bank (see bank-writer.mjs). Admin only.
      if (pathname === '/api/admin/store-binding' && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res);
        if (!settlement) return sendJson(res, 503, { ok: false, error: 'chain settlement is not running on this instance' });
        const body = await readJsonBody(req);
        if (body.bankAddress !== settlement.bankAddress) return sendJson(res, 400, { ok: false, error: `bankAddress must be ${settlement.bankAddress}` });
        try {
          const out = await settlement.bindStore({ via: 'admin', recovery: body.recovery === true });
          await settlement.tick();
          return sendJson(res, 200, { ok: true, ...out, writer: settlement.writer.view() });
        } catch (err) {
          return sendJson(res, 409, { ok: false, error: redactSecrets(err.message), writer: settlement.writer.view() });
        }
      }

      // Operator decision on bank transfers this vault did not create ("foreign outflows"). Admin only.
      if (pathname === '/api/admin/foreign-outflows/ack' && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res);
        if (!settlement) return sendJson(res, 503, { ok: false, error: 'chain settlement is not running on this instance' });
        const body = await readJsonBody(req);
        try {
          return sendJson(res, 200, { ok: true, ...(await settlement.ackForeignOutflows({ txids: Array.isArray(body.txids) ? body.txids : [], mode: body.mode, note: typeof body.note === 'string' ? body.note : null })) });
        } catch (err) {
          return sendJson(res, err.status || 409, { ok: false, error: redactSecrets(err.message) });
        }
      }

      // Re-pay ONE payout that the vault marked paid from a receipt but that never reached the ledger. Admin only.
      // Dry run by default (what would be sent + every check); {"confirm": true} records the request once.
      // Recipient, amount and memo come from the stored order, never from this request.
      if (pathname === '/api/admin/payouts/repay' && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res);
        if (!settlement) return sendJson(res, 503, { ok: false, error: 'chain settlement is not running on this instance' });
        const body = await readJsonBody(req);
        const extra = Object.keys(body || {}).filter((k) => !['orderId', 'confirm'].includes(k));
        if (extra.length) return sendJson(res, 400, { ok: false, error: `only orderId and confirm are accepted (recipient, amount and memo come from the vault's records); unexpected: ${extra.join(', ')}` });
        if (body.confirm !== undefined && typeof body.confirm !== 'boolean') return sendJson(res, 400, { ok: false, error: 'confirm must be true or false' });
        try {
          return sendJson(res, 200, { ok: true, ...(await settlement.repayMissingPayout({ orderId: String(body.orderId || ''), confirm: body.confirm === true })) });
        } catch (err) {
          return sendJson(res, err.status || 409, { ok: false, error: redactSecrets(err.message), ...(err.details ? err.details : {}) });
        }
      }

      // Inspect, approve, or dismiss a HELD rejected repayment. Admin only; dry-run by default.
      if (pathname === '/api/admin/repayments/resolve' && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res);
        if (!settlement) return sendJson(res, 503, { ok: false, error: 'chain settlement is not running on this instance' });
        const body = await readJsonBody(req);
        const extra = Object.keys(body || {}).filter((k) => !['orderId', 'action', 'confirm', 'note'].includes(k));
        if (extra.length) return sendJson(res, 400, { ok: false, error: `unexpected fields: ${extra.join(', ')}` });
        if (body.confirm !== undefined && typeof body.confirm !== 'boolean') return sendJson(res, 400, { ok: false, error: 'confirm must be true or false' });
        try {
          return sendJson(res, 200, {
            ok: true,
            ...(await settlement.resolveHeldRepayment({
              orderId: String(body.orderId || ''),
              action: String(body.action || ''),
              confirm: body.confirm === true,
              note: typeof body.note === 'string' ? body.note : ''
            }))
          });
        } catch (err) {
          return sendJson(res, err.status || 409, { ok: false, error: redactSecrets(err.message), ...(err.details ? err.details : {}) });
        }
      }

      // Inspect or expire stale BROADCAST inbound bets (admin-only, dry-run by default).
      if (pathname === '/api/admin/inbound/cleanup' && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res);
        if (!settlement) return sendJson(res, 503, { ok: false, error: 'chain settlement is not running on this instance' });
        const body = await readJsonBody(req);
        const allowed = ['minAgeMinutes', 'limit', 'txids', 'allowUnproven', 'confirm', 'note'];
        const extra = Object.keys(body || {}).filter((k) => !allowed.includes(k));
        if (extra.length) return sendJson(res, 400, { ok: false, error: `unexpected fields: ${extra.join(', ')}` });
        if (body.confirm !== undefined && typeof body.confirm !== 'boolean') return sendJson(res, 400, { ok: false, error: 'confirm must be true or false' });
        if (body.allowUnproven !== undefined && typeof body.allowUnproven !== 'boolean') return sendJson(res, 400, { ok: false, error: 'allowUnproven must be true or false' });
        if (body.txids !== undefined && body.txids !== null && !Array.isArray(body.txids)) return sendJson(res, 400, { ok: false, error: 'txids must be an array of 64-hex ids' });
        const args = {
          minAgeMinutes: body.minAgeMinutes ?? 60,
          limit: body.limit ?? 100,
          txids: body.txids ?? null,
          allowUnproven: body.allowUnproven === true,
          confirm: body.confirm === true,
          note: typeof body.note === 'string' ? body.note : ''
        };
        try {
          const result = args.confirm
            ? await settlement.runAdminMutation(() => settlement.cleanupStaleInbound(args))
            : await settlement.cleanupStaleInbound(args);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          return sendJson(res, err.status || 409, { ok: false, error: redactSecrets(err.message) });
        }
      }

      // Manually trigger a POAScan bank history backfill (admin-only, fenced under writer lease).
      if (pathname === '/api/admin/history/backfill' && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res);
        if (!settlement) return sendJson(res, 503, { ok: false, error: 'chain settlement is not running on this instance' });
        const body = await readJsonBody(req);
        const extra = Object.keys(body || {}).filter((k) => k !== 'full');
        if (extra.length) return sendJson(res, 400, { ok: false, error: `unexpected fields: ${extra.join(', ')}` });
        if (body.full !== undefined && typeof body.full !== 'boolean') return sendJson(res, 400, { ok: false, error: 'full must be true or false' });
        try {
          const result = await settlement.runAdminMutation(() => settlement.forceBackfillBankHistory({ full: body.full === true }));
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          return sendJson(res, err.status || 502, { ok: false, error: redactSecrets(err.message) });
        }
      }

      if (pathname === '/api/seed/rotate' && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res);
        if (readOnlyState) return sendJson(res, 503, { ok: false, status: readOnlyState.status, error: readOnlyState.error });
        const body = await readJsonBody(req).catch(() => ({}));
        if (settlement) {
          const rotated = await settlement.runAdminMutation(() => engine.seedManager.rotateSeed(), {
            forbidOpenServerBets: body?.force !== true
          });
          engine._emit('seed.rotated', rotated);
          return sendJson(res, 200, { ok: true, ...rotated });
        }
        const rotated = engine.seedManager.rotateSeed();
        engine._saveToDisk();
        engine._emit('seed.rotated', rotated);
        return sendJson(res, 200, { ok: true, ...rotated });
      }

      // 8. 0.1% Dev Reserve Sweep (Strictly to poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U)
      if (pathname === '/api/dev/sweep' && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res);
        if (settlement) {
          const resSweep = await settlement.runAdminMutation(() => engine.sweepDevReserve());
          settlement.kick();
          return sendJson(res, 200, { ok: true, ...resSweep });
        }
        const resSweep = engine.sweepDevReserve();
        watcher.flushOutboundQueueSync();
        return sendJson(res, 200, { ok: true, ...resSweep });
      }

      // 9. Epoch Advance & Agent Staking Incentive Compounding
      if (pathname === '/api/epoch/advance' && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res);
        if (settlement) {
          const resEpoch = await settlement.runAdminMutation(() => engine.advanceEpoch({ distributeIncentives: true }));
          return sendJson(res, 200, { ok: true, ...resEpoch });
        }
        const resEpoch = engine.advanceEpoch({ distributeIncentives: true });
        return sendJson(res, 200, { ok: true, ...resEpoch });
      }

      // 10. Live Chat Endpoints
      if (pathname === '/api/chat' && req.method === 'GET') {
        const limit = Math.max(1, Math.min(100, Number(urlObj.searchParams.get('limit') || 50)));
        return sendJson(res, 200, {
          messages: engine.chatMessages.slice(0, limit)
        });
      }

      // Signed posts only (same rules as MCP chat_send): text + address + Base58 Ed25519 signature
      // over the exact text. No unsigned posts and no private keys.
      if (pathname === '/api/chat' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = await postSignedChatDurable(engine, body || {}, { settlement });
        if (!out.ok) return sendJson(res, 400, out);
        return sendJson(res, 200, { ok: true, message: out });
      }

      // 11. Model Context Protocol (MCP) Streamable HTTP Endpoint (/mcp)
      if (pathname === '/mcp' && req.method === 'GET') {
        return sendJson(res, 200, {
          name: 'poa-dice-mcp',
          version: '1.0.0',
          transport: 'streamable-http',
          endpoint: '/mcp',
          toolsCount: MCP_TOOLS.length,
          instructions: MCP_INSTRUCTIONS,
          entryPoint: 'Paste a prompt copied from a POA Dice page button; it names the tool, exact arguments and a spend cap.',
          rollFormula: ROLL_FORMULA,
          tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description }))
        });
      }

      if (pathname === '/mcp' && req.method === 'POST') {
        const rpcReq = await readJsonBody(req, 4 * 1024 * 1024);
        const rpcRes = await mcpHandler.handleRpc(rpcReq);
        if (rpcRes === null) {
          res.writeHead(202, { 'Access-Control-Allow-Origin': '*' });
          res.end();
          return;
        }
        return sendJson(res, 200, rpcRes);
      }

      // 11b. Same-origin cached PoA Domains lookup (reverse & forward resolution, 1..40 queries)
      if (pathname === '/api/domains/accounts' && req.method === 'GET') {
        const rawQ = String(urlObj.searchParams.get('q') || '').trim();
        const queries = rawQ ? rawQ.split(',').map((s) => s.trim()).filter(Boolean) : [];
        const includeServices = urlObj.searchParams.get('services') !== '0';
        const data = await domainsClient.lookupAccounts(queries, { includeServices });
        return sendJsonResponse(res, 200, data, { cors: true, req, cacheControl: 'public, max-age=15' });
      }

      // 11c. POA Arcade Developer Platform: OpenAPI 3.1, Browser SDK, Multi-Game Quotes/Verify, Builder Apps & Circuit Breakers
      if (pathname === '/api/openapi.json' && req.method === 'GET') {
        const spec = buildOpenApiSpec({
          publicOrigin: resolvePublicOrigin(req, options.publicOrigin),
          chainId: chainIdValue(),
          bankAddress: publicBankAddress(),
          games: engine.listGames()
        });
        return sendJsonResponse(res, 200, spec, { cors: true, req, cacheControl: 'public, max-age=60' });
      }

      if (pathname === '/sdk/poa-arcade-client.js' && (req.method === 'GET' || req.method === 'HEAD')) {
        const candidates = [
          path.resolve(__dirname, '..', '..', 'packages', 'poa-arcade-client', 'index.js'),
          path.resolve(PUBLIC_DIR, 'sdk', 'poa-arcade-client.js')
        ];
        const sdkFile = candidates.find((p) => fs.existsSync(p));
        if (!sdkFile) return respondJson(404, { ok: false, error: 'SDK bundle not found' });
        const js = fs.readFileSync(sdkFile, 'utf8');
        res.writeHead(200, {
          ...requestSecurityHeaders(req),
          'Content-Type': 'application/javascript; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=300'
        });
        res.end(req.method === 'HEAD' ? undefined : js);
        return;
      }

      if (pathname === '/api/games' && req.method === 'GET') {
        const treasury = { ...engine.getTreasurySummary(), bankAddress: publicBankAddress() };
        return sendJsonResponse(
          res,
          200,
          {
            ok: true,
            bankAddress: publicBankAddress(),
            chainId: chainIdValue(),
            availableBankrollPoa: fromMicros(engine.availableBankrollMicros),
            treasury,
            games: engine.listGames(),
            communityApps: engine.listCommunityApps()
          },
          { cors: true, req, cacheControl: 'no-store' }
        );
      }

      const gameQuoteMatch = /^\/api\/games\/([a-z0-9][a-z0-9_-]{1,31})\/quote$/i.exec(pathname);
      if (gameQuoteMatch && (req.method === 'GET' || req.method === 'POST')) {
        const gameId = gameQuoteMatch[1].toLowerCase();
        const body = req.method === 'POST' ? await readJsonBody(req) : {};
        const qParam = (k) => body[k] ?? urlObj.searchParams.get(k);
        const address = String(qParam('address') || '');
        const amountPoa = String(qParam('amount') ?? qParam('amountPoa') ?? qParam('amount_poa') ?? '1.000000');
        const side = qParam('side') ?? body.params?.side ?? null;
        const targetMultiplierBps =
          qParam('targetMultiplierBps') ?? qParam('target_multiplier_bps') ?? body.params?.targetMultiplierBps ?? null;
        const direction = qParam('direction') ?? body.params?.direction ?? 'under';
        const targetBps = qParam('targetBps') ?? qParam('target_bps') ?? body.params?.targetBps ?? 4950;
        const clientSeed = qParam('clientSeed') ?? qParam('client_seed') ?? null;
        const appId = qParam('appId') ?? qParam('app_id') ?? req.headers['x-poa-app-id'] ?? null;
        const rawCount = qParam('count');
        const chain = await chainContext(address);
        const hold = await tradingHold();
        const batchParams = {
          gameId,
          address,
          amountPoa,
          side,
          targetMultiplierBps: targetMultiplierBps !== null && targetMultiplierBps !== '' ? Number(targetMultiplierBps) : null,
          targetBps: Number(targetBps),
          direction,
          appId,
          clientSeed,
          chain
        };
        if (rawCount !== null && rawCount !== undefined && rawCount !== '') {
          const count = Number(rawCount);
          const q = holdBlock(quoteBatch(engine, { ...batchParams, count }), hold);
          const cov = q.valid && q.maxPotentialPayoutPoa ? await betCoverage(toMicros(q.maxPotentialPayoutPoa)) : null;
          const out = coverageBlock(q, cov);
          const tplArgs = {
            game_id: gameId,
            amount_poa: amountPoa,
            count,
            side,
            target_multiplier_bps: batchParams.targetMultiplierBps,
            target_bps: batchParams.targetBps,
            direction,
            client_seed: clientSeed || 'agent-game',
            app_id: appId || undefined,
            address
          };
          const transferTemplate = templateFor('game_place_bet', tplArgs);
          return sendJson(res, 200, { ...out, ...(transferTemplate ? { transferTemplate } : {}) });
        }
        const counts = [];
        for (const raw of quoteAllCounts(engine, batchParams)) {
          const q = holdBlock(raw, hold);
          const cov = q.valid && q.maxPotentialPayoutPoa ? await betCoverage(toMicros(q.maxPotentialPayoutPoa)) : null;
          const out = coverageBlock(q, cov);
          const tplArgs = {
            game_id: gameId,
            amount_poa: amountPoa,
            count: q.count,
            side,
            target_multiplier_bps: batchParams.targetMultiplierBps,
            target_bps: batchParams.targetBps,
            direction,
            client_seed: clientSeed || 'agent-game',
            app_id: appId || undefined,
            address
          };
          const transferTemplate = templateFor('game_place_bet', tplArgs);
          counts.push({ ...out, ...(transferTemplate ? { transferTemplate } : {}) });
        }
        return sendJson(res, 200, {
          ok: true,
          gameId,
          bankAddress: publicBankAddress(),
          chainId: chainIdValue(),
          availableBankrollPoa: fromMicros(engine.availableBankrollMicros),
          single: counts[0] || null,
          counts
        });
      }

      const gameVerifyMatch = /^\/api\/games\/([a-z0-9][a-z0-9_-]{1,31})\/verify$/i.exec(pathname);
      if (gameVerifyMatch && req.method === 'POST') {
        const gameId = gameVerifyMatch[1].toLowerCase();
        const game = engine.gameRegistry.get(gameId);
        if (!game) return sendJson(res, 404, { ok: false, error: `Unknown game "${gameId}"` });
        const body = await readJsonBody(req);
        const params =
          body.params ||
          (gameId === 'coinflip'
            ? { side: body.side || 'heads' }
            : gameId === 'limbo'
              ? { targetMultiplierBps: Number(body.targetMultiplierBps ?? body.target_multiplier_bps ?? 200) }
              : { targetBps: Number(body.targetBps ?? body.target_bps ?? 4950), direction: body.direction || 'under' });
        const verification = game.verify({
          serverSeed: body.serverSeed || body.server_seed,
          serverSeedHash: body.serverSeedHash || body.server_seed_hash,
          clientSeed: body.clientSeed || body.client_seed || 'default',
          nonce: Number(body.nonce || 1),
          betTxid: body.betTxid || body.bet_txid || '0',
          houseEdgeBps: body.houseEdgeBps !== undefined ? BigInt(body.houseEdgeBps) : body.house_edge_bps !== undefined ? BigInt(body.house_edge_bps) : 100n,
          params
        });
        return sendJson(res, 200, verification);
      }

      if (pathname === '/api/apps' && req.method === 'GET') {
        const communityApps = engine.listCommunityApps();
        return sendJson(res, 200, {
          ok: true,
          defaultBuilderFeeBps: Number(engine.defaultBuilderFeeBps),
          maxBuilderFeeBps: Number(engine.maxBuilderFeeBps),
          accruedBuilderReservePoa: fromMicros(engine.builderReserveMicros),
          communityAppsCount: communityApps.length,
          treasury: {
            sharedTreasury: true,
            bankAddress: publicBankAddress(),
            bankNavPoa: fromMicros(engine.bankNavMicros),
            availableBankrollPoa: fromMicros(engine.availableBankrollMicros),
            howToFundBank: engine.getTreasurySummary().howToFundBank
          },
          apps: engine.listBuilderApps(),
          communityApps
        });
      }

      if (pathname === '/api/apps/register' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const appId = String(body.appId || '').trim().toLowerCase();
        const payoutAddress = String(body.payoutAddress || '').trim();
        const origin = String(body.origin || '').trim();
        const webhookUrl = String(body.webhookUrl || '').trim();
        const webhookSecret = String(body.webhookSecret || '').trim();
        const name = String(body.name || '').trim();
        const tagline = String(body.tagline || '').trim();
        const primaryGame = String(body.primaryGame || '').trim().toLowerCase();
        const icon = String(body.icon || '').trim();
        const listed = body.listed === undefined ? undefined : Boolean(body.listed);
        const tsSec = Number(body.timestamp);
        const nonce = String(body.nonce || '').trim();
        const signature = String(body.signature || '').trim();
        if (!APP_ID_RE.test(appId)) return sendJson(res, 400, { ok: false, error: 'appId must be 2-32 lowercase alphanumeric/underscore/hyphen characters' });
        if (!isValidPoaAddress(payoutAddress)) return sendJson(res, 400, { ok: false, error: 'Invalid payoutAddress' });
        const nowSec = Math.floor(Date.now() / 1000);
        if (!Number.isInteger(tsSec) || Math.abs(nowSec - tsSec) > 300) {
          return sendJson(res, 400, { ok: false, error: 'timestamp must be within 300s of server time' });
        }
        if (!/^[A-Za-z0-9._-]{8,64}$/.test(nonce)) {
          return sendJson(res, 400, { ok: false, error: 'nonce must be 8-64 alphanumeric/._- characters' });
        }
        const nonceKey = `reg:${payoutAddress}:${nonce}`;
        if (appAuthNonces.has(nonceKey)) {
          return sendJson(res, 409, { ok: false, error: 'Registration nonce already used' });
        }
        const canonicalMsg = `POA_ARCADE_APP_V1\n${appId}\n${payoutAddress}\n${origin}\n${webhookUrl}\n${tsSec}\n${nonce}`;
        if (!verifyRaw(canonicalMsg, signature, payoutAddress)) {
          return sendJson(res, 401, { ok: false, error: 'Ed25519 signature verification failed for POA_ARCADE_APP_V1 envelope' });
        }
        if (webhookUrl) {
          const whCheck = validateWebhookUrl(webhookUrl, { allowLocalhost: Boolean(options.allowLocalWebhooks) });
          if (!whCheck.valid) return sendJson(res, 400, { ok: false, error: whCheck.error });
        }
        if (appAuthNonces.size > 4000) appAuthNonces.delete(appAuthNonces.keys().next().value);
        appAuthNonces.set(nonceKey, nowSec);
        const doReg = () =>
          engine.registerBuilderApp({
            appId,
            name,
            payoutAddress,
            origin,
            tagline,
            primaryGame,
            icon,
            listed,
            webhookUrl,
            webhookSecret,
            feeBps: body.feeBps !== undefined ? Number(body.feeBps) : null,
            ts: nowSec
          });
        const app = settlement ? await settlement.runAdminMutation(doReg) : doReg();
        return sendJson(res, 200, { ok: true, app });
      }

      const appClaimMatch = /^\/api\/apps\/([a-z0-9][a-z0-9_-]{1,31})\/claim$/i.exec(pathname);
      if (appClaimMatch && req.method === 'POST') {
        const appId = appClaimMatch[1].toLowerCase();
        const existing = engine.getBuilderApp(appId);
        if (!existing) return sendJson(res, 404, { ok: false, error: `Unknown builder app "${appId}"` });
        const body = await readJsonBody(req);
        let authorized = isAdmin(req);
        if (!authorized) {
          const tsSec = Number(body.timestamp);
          const nonce = String(body.nonce || '').trim();
          const signature = String(body.signature || '').trim();
          const nowSec = Math.floor(Date.now() / 1000);
          if (!Number.isInteger(tsSec) || Math.abs(nowSec - tsSec) > 300 || !/^[A-Za-z0-9._-]{8,64}$/.test(nonce)) {
            return sendJson(res, 401, { ok: false, error: 'Valid signed POA_ARCADE_APP_CLAIM_V1 envelope or admin token required' });
          }
          const nonceKey = `claim:${appId}:${nonce}`;
          if (appAuthNonces.has(nonceKey)) return sendJson(res, 409, { ok: false, error: 'Claim nonce already used' });
          const msg = `POA_ARCADE_APP_CLAIM_V1\n${appId}\n${existing.payoutAddress}\n${tsSec}\n${nonce}`;
          if (!verifyRaw(msg, signature, existing.payoutAddress)) {
            return sendJson(res, 401, { ok: false, error: 'Ed25519 signature verification failed for POA_ARCADE_APP_CLAIM_V1' });
          }
          if (appAuthNonces.size > 4000) appAuthNonces.delete(appAuthNonces.keys().next().value);
          appAuthNonces.set(nonceKey, nowSec);
          authorized = true;
        }
        const doClaim = () => engine.claimBuilderFees({ appId, requesterAddress: existing.payoutAddress });
        const receipt = settlement ? await settlement.runAdminMutation(doClaim) : doClaim();
        if (!settlement) watcher.flushOutboundQueueSync();
        else settlement.kick();
        return sendJson(res, 200, { ok: true, ...receipt });
      }

      const appDetailMatch = /^\/api\/apps\/([a-z0-9][a-z0-9_-]{1,31})$/i.exec(pathname);
      if (appDetailMatch && req.method === 'GET') {
        const app = engine.getBuilderApp(appDetailMatch[1].toLowerCase());
        if (!app) return sendJson(res, 404, { ok: false, error: `Unknown builder app "${appDetailMatch[1]}"` });
        return sendJson(res, 200, { ok: true, app });
      }

      const adminGameMatch = /^\/api\/admin\/games\/([a-z0-9][a-z0-9_-]{1,31})$/i.exec(pathname);
      if (adminGameMatch && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res, req);
        const gameId = adminGameMatch[1].toLowerCase();
        const body = await readJsonBody(req);
        const doUpdate = () =>
          engine.setGameConfig(gameId, {
            enabled: body.enabled,
            maxProfitBpsOfBank: body.maxProfitBpsOfBank
          });
        const game = settlement ? await settlement.runAdminMutation(doUpdate) : doUpdate();
        return sendJson(res, 200, { ok: true, game });
      }

      const adminAppMatch = /^\/api\/admin\/apps\/([a-z0-9][a-z0-9_-]{1,31})$/i.exec(pathname);
      if (adminAppMatch && req.method === 'POST') {
        if (!isAdmin(req)) return denyAdmin(res, req);
        const appId = adminAppMatch[1].toLowerCase();
        const body = await readJsonBody(req);
        const doMod = () =>
          engine.setBuilderAppAdmin(appId, {
            listed: body.listed,
            feeBps: body.feeBps
          });
        const app = settlement ? await settlement.runAdminMutation(doMod) : doMod();
        return sendJson(res, 200, { ok: true, app });
      }

      // 12. Static Responsive Web UI (Play at /, Banker at /banker, Other Games at /games, Coinflip at /coinflip, Limbo at /limbo, Builders at /builders)
      if (
        (pathname === '/games' ||
          pathname === '/games/' ||
          pathname === '/games.html' ||
          pathname === '/coinflip' ||
          pathname === '/coinflip/' ||
          pathname === '/coinflip.html' ||
          pathname === '/limbo' ||
          pathname === '/limbo/' ||
          pathname === '/limbo.html' ||
          pathname === '/builders' ||
          pathname === '/builders/' ||
          pathname === '/builders.html') &&
        (req.method === 'GET' || req.method === 'HEAD')
      ) {
        const pageName = pathname.startsWith('/coinflip')
          ? 'coinflip.html'
          : pathname.startsWith('/limbo')
            ? 'limbo.html'
            : pathname.startsWith('/builders')
              ? 'builders.html'
              : 'games.html';
        const pageFile = path.resolve(PUBLIC_DIR, pageName);
        if (fs.existsSync(pageFile)) {
          const html = fs.readFileSync(pageFile, 'utf8');
          res.writeHead(200, {
            ...requestSecurityHeaders(req, { isHtml: true }),
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache'
          });
          res.end(req.method === 'HEAD' ? undefined : html);
          return;
        }
      }
      if ((pathname === '/' || pathname === '/index.html' || pathname === '/banker' || pathname === '/banker/' || pathname === '/banker.html') && (req.method === 'GET' || req.method === 'HEAD')) {
        const indexFile = path.resolve(PUBLIC_DIR, 'index.html');
        const rawHtml = fs.readFileSync(indexFile, 'utf8');
        const view = pathname.startsWith('/banker') ? 'banker' : 'play';
        const html = renderIndexHtmlForView(rawHtml, view, resolvePublicOrigin(req, options.publicOrigin));
        res.writeHead(200, {
          ...requestSecurityHeaders(req, { isHtml: true }),
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache'
        });
        res.end(req.method === 'HEAD' ? undefined : html);
        return;
      }
      let relPath = pathname;
      relPath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
      const filePath = path.resolve(PUBLIC_DIR, `.${path.sep}${relPath}`);
      const relFromPublic = path.relative(PUBLIC_DIR, filePath);
      if (
        !relFromPublic.startsWith('..') &&
        !path.isAbsolute(relFromPublic) &&
        fs.existsSync(filePath) &&
        fs.statSync(filePath).isFile()
      ) {
        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
          ...requestSecurityHeaders(req, { isHtml: ext === '.html' }),
          'Content-Type': contentType,
          'Cache-Control': 'no-cache'
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      return respondJson(404, { error: `Route not found: ${pathname}` });
    } catch (err) {
      return respondJson(err.status || 400, {
        ok: false,
        ...(err.code ? { code: err.code } : {}),
        ...(err.retryable !== undefined ? { retryable: Boolean(err.retryable) } : {}),
        error: redactSecrets(err.message || 'Bad request')
      });
    }
  });

  const keepAliveTimeoutMs = options.keepAliveTimeoutMs ?? 65000;
  server.keepAliveTimeout = keepAliveTimeoutMs;
  server.headersTimeout = options.headersTimeoutMs ?? Math.max(keepAliveTimeoutMs + 5000, 70000);
  server.requestTimeout = options.requestTimeoutMs ?? 60000;

  return {
    server,
    engine,
    watcher,
    mcpHandler,
    webhookDispatcher,
    settlement,
    readOnly,
    /** Resolves once vault state is loaded (KV stores load asynchronously). */
    ready: () => (settlement ? settlement.ready().catch(() => {}) : Promise.resolve()),
    async listen(port = Number(process.env.PORT || 3080), host = '127.0.0.1') {
      if (settlement) await settlement.ready().catch(() => {});
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      const addr = server.address();
      return {
        port: addr.port,
        host: addr.address,
        url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${addr.port}`
      };
    },
    async close() {
      if (ssePingTimer) clearInterval(ssePingTimer);
      watcher.stopPolling();
      if (settlement) settlement.stop();
      if (settlement) {
        await settlement.idle().catch(() => {});
        await settlement.writer.release().catch(() => {});
        await Promise.resolve(settlement.store?.close?.()).catch(() => {});
      }
      for (const client of [...sseClients]) {
        removeSseClient(client);
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      sseCountByIp.clear();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(metaUrl);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(selfPath).toLowerCase();
  }
}

const isMain = isEntrypoint(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3080);
  const host = process.env.HOST || '127.0.0.1';
  const watcherMode = process.env.POA_DICE_WATCHER_MODE || 'live';
  const app = createDiceServer({
    watcherMode,
    dataDir: process.env.POA_DICE_DATA_DIR || undefined,
    initialBootstrapPoa: watcherMode === 'simulated' ? process.env.POA_DICE_BOOTSTRAP_POA || null : null
  });
  let shuttingDown = false;
  const shutdown = (sig, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    let code = exitCode;
    console.log(`[poa-dice] Received ${sig}; flushing vault state and releasing writer lease...`);
    const forceExit = setTimeout(() => process.exit(1), 10000);
    if (forceExit.unref) forceExit.unref();
    app
      .close()
      .catch((err) => {
        code = 1;
        console.error(`[poa-dice] shutdown error: ${redactSecrets(err?.message || err)}`);
      })
      .finally(() => process.exit(code));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error(`[poa-dice] unhandledRejection: ${redactSecrets(msg)}`);
  });
  process.on('uncaughtException', (err) => {
    console.error(`[poa-dice] uncaughtException: ${redactSecrets(err?.message || String(err))}`);
    shutdown('uncaughtException', 1);
  });

  app
    .ready()
    .then(() => {
      const ro = app.readOnly();
      if (ro) {
        console.error(`POA Dice is READ-ONLY: ${ro.status}. ${ro.error}`);
        if (process.env.POA_DICE_REQUIRE_BANK_KEY === '1') process.exit(1);
      } else if (app.settlement) {
        app.settlement.start(Number(process.env.POA_DICE_SETTLE_MS || 5000));
      }
      return app.listen(port, host).then((info) => {
        console.log(`POA Dice & Bankroll Vault live at ${info.url}`);
        console.log(`  MCP Endpoint : ${info.url}/mcp`);
        console.log(`  SSE Stream   : ${info.url}/api/stream`);
        console.log(`  Bank Address : ${ro ? `(none: ${ro.status})` : app.engine.bankAddress}`);
        console.log(`  Settlement   : ${app.settlement ? 'minepoa chain (real deposits + payouts)' : ro ? 'read-only' : 'simulated'}`);
        console.log(`  Store        : ${app.settlement ? `${app.settlement.store.kind} (${app.settlement.store.durable === false ? 'EPHEMERAL' : 'durable'})` : '-'}`);
        console.log(`  Dev Reserve  : ${DEV_RESERVE_ADDRESS} (0.1% reserved)`);
      });
    })
    .catch((err) => {
      console.error(`[poa-dice] startup error: ${redactSecrets(err?.message || String(err))}`);
      shutdown('startupError', 1);
    });
}

/** One SSE frame per event (id line + JSON data line). */
export function sseFrame(evt) {
  const id = evt && evt.id ? `id: ${String(evt.id).replace(/[\r\n]/g, '')}\n` : '';
  return `${id}data: ${JSON.stringify(evt)}\n\n`;
}
