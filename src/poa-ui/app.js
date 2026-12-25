// @ts-nocheck
import { ledgerUiState } from '../../poa-engine/src/ledger-ui.mjs';
/**
 * POA Dice — browser controller (public/app.js)
 *
 * The browser never signs and never holds a private key. Every action button builds a
 * ready-to-paste prompt for the user's own AI agent, which calls this site's MCP server
 * (/mcp) with exact arguments and a spend cap. Availability comes from the server
 * (/api/quote/batch, /api/quote/actions); buttons are disabled only when an action is
 * genuinely unavailable, with the reason shown inline. Results arrive live over SSE
 * (/api/stream) with reconnect + polling fallback.
 */

import { createChatFeed } from './chat/chat-feed.js';
import { buildChatJoinPrompt } from './chat/chat-join-prompt.js';
import { initDismissibleNotice } from './notice-dismiss.js';

const BATCH_COUNTS = [1, 5, 100, 1000];
const SEED_RE = /^[A-Za-z0-9._-]{1,48}$/;
const AMOUNT_RE = /^\d+(?:\.\d{1,6})?$/;
const ADDR_RE = /^poa1[1-9A-HJ-NP-Za-km-z]{30,60}$/;
const POLL_MS = 4000;
export const LEDGER_PAUSED_TEXT = 'Chain/site temporarily down — back shortly. Prompts can still be copied.';
export const LEDGER_PAUSED_INLINE_TEXT = 'Chain/site temporarily down — back shortly. You can still copy your prompt.';
export const CHAIN_DOWN_INLINE_TEXT = 'Chain/site temporarily down (CHAIN DOWN) — back shortly. You can still copy your prompt.';
export const SITE_HOLD_INLINE_TEXT = 'Chain/site temporarily unavailable — back shortly. You can still copy your prompt.';
export const VAULT_HOLD_NOTICE_TEXT = 'Site syncing with chain — back shortly. Prompts can still be copied.';
export const DOWNTIME_PROMPT_RETRY_NOTE = 'Downtime note: chain/site was temporarily syncing when copied; if the quote returns a temporary hold or chain_down, wait ~30 s and retry once before stopping.';
const AVAILABILITY_HOLD_CODES = new Set([
  'chain_down',
  'LEDGER_UNAVAILABLE',
  'PAUSED_LEDGER_UNAVAILABLE',
  'HOLD',
  'RECONCILING',
  'NO_ACTIVE_LEADER',
  'LEADER_WAITING',
  'LEADER_WAITING_ON_MINEPOA',
  'SIGNER_READ_ONLY',
  'READ_ONLY',
  'BANK_KEY_MISSING',
  'BANK_KEY_MISMATCH',
  'BANK_KEY_INVALID',
  'SOLVENCY_HOLD',
  'FOREIGN_OUTFLOW_HOLD',
  'SERVER_UNREACHABLE',
]);
const AVAILABILITY_HOLD_RE = /waiting on minepoa|reconciling|temporarily paused|chain is unavailable|server unreachable|read-only|not accepting transactions|site is temporarily/i;

export function isAvailabilityHoldReason(code, reason = '') {
  if (code && AVAILABILITY_HOLD_CODES.has(String(code))) return true;
  if (reason && AVAILABILITY_HOLD_RE.test(String(reason))) return true;
  return false;
}

export function downtimeInlineText(code, reason = '') {
  const c = String(code || '');
  if (c === 'chain_down') return CHAIN_DOWN_INLINE_TEXT;
  if (c === 'LEDGER_UNAVAILABLE' || c === 'PAUSED_LEDGER_UNAVAILABLE' || c === 'SERVER_UNREACHABLE') return LEDGER_PAUSED_INLINE_TEXT;
  if (reason && /CHAIN DOWN/i.test(String(reason))) return CHAIN_DOWN_INLINE_TEXT;
  return SITE_HOLD_INLINE_TEXT;
}
const POLL_MS_DISCONNECTED = 2000;

export const PLAY_MODE_STORAGE_KEY = 'poaDice.playMode';
export const ADVANCED_INTRO_SEEN_KEY = 'poaDice.advancedIntroSeen';
const FULL_VIEW_HASHES = new Set(['#mcpPanel', '#feedPanel', '#rollsPanel', '#bankPanel', 'mcpPanel', 'feedPanel', 'rollsPanel', 'bankPanel']);

const state = {
  activeView: 'play',
  playMode: 'simple',
  direction: 'under',
  targetBps: 4950,
  rollCount: 1,
  withdrawBps: 10000,
  playerAddress: '',
  referrerAddress: '',
  playerHandlePending: false,
  playerHandleError: '',
  referrerHandlePending: false,
  referrerHandleError: '',
  domainsOrigin: 'https://poadomains.link',
  domainsEnabled: false,
  domainServices: { brand: null, bank: null, dev: null },
  domainCache: new Map(),
  domainPending: new Set(),
  domainAttempted: new Set(),
  summary: null,
  ledgerUi: null,
  ledgerPaused: false,
  chainDownRolls: null, // reason text from a batch quote with code chain_down, or null
  chainDownActions: null, // same, from the action quotes (stake / withdraw / claim / auto-bet)
  lastBetQuote: null,
  batchQuotes: null,
  actionQuotes: null,
  recentBets: [],
  stakers: [],
  sseConnected: false,
  sseEverOpened: false,
  batch: null,
  watchLiveOpen: false,
  watchLiveSelectedTxid: null,
  latestInboundBet: null,
  lastAnimatedBetTxid: null,
  liveKeysSeen: new Set(),
};

const POA_DOMAINS_DEFAULT_ORIGIN = 'https://poadomains.link';
const MAX_DOMAIN_CACHE = 500;
const PLAY_PAGE_TITLE = 'POA Dice — Governance-token utility';
const BANKER_PAGE_TITLE = 'POA Dice Banker — Stake the Bankroll & Earn up to 4.40x';
let domainFlushTimer = null;
let playerResolveSeq = 0;
let referrerResolveSeq = 0;
let onNavigateViewCallback = null;

const $ = (id) => document.getElementById(id) || document.createElement('div');

function api(path) {
  if (typeof window === 'undefined') return path;
  const host = window.location.hostname.toLowerCase();
  const previewHosts = new Set(['preview.grok.genai.mil', 'preview.grok.mil', 'preview.grokgsac.com']);
  if (!previewHosts.has(host)) return path;
  const match = window.location.pathname.match(/^\/hds-[a-z0-9]+-\d+-[a-z0-9]+/i);
  return match ? match[0] + path : path;
}

function mcpUrl() {
  return `${window.location.origin}${api('/mcp')}`;
}

function shortAddr(addr) {
  const s = String(addr || '').trim();
  if (!s) return 'poa1...';
  if (s.startsWith('ed25519:') && s.length > 21) return `${s.slice(0, 14)}...${s.slice(-4)}`;
  if (s.length <= 12) return s;
  return `${s.slice(0, 5)}...${s.slice(-4)}`;
}

function canonicalDomain(raw) {
  return String(raw || '').trim().replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function looksLikeDomainHandle(raw) {
  const q = String(raw || '').trim();
  if (!q || q.length > 128 || ADDR_RE.test(q)) return false;
  if (/\s|[/?#\\@:]/.test(q)) return false;
  if (/^poa1[1-9A-HJ-NP-Za-km-z]{12,}$/.test(q)) return false;
  return true;
}

function domainsOrigin() {
  return state.domainsOrigin || POA_DOMAINS_DEFAULT_ORIGIN;
}

function safeDomainHref(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const base = domainsOrigin();
  try {
    const u = new URL(rawUrl.trim(), base);
    if (u.origin !== new URL(base).origin) return null;
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function poaAccountFor(addr) {
  const a = String(addr || '').trim();
  if (!ADDR_RE.test(a)) return null;
  for (const slot of ['bank', 'dev']) {
    const svc = state.domainServices?.[slot];
    if (svc && svc.resolvedAddress === a && svc.primaryName) return svc;
  }
  const hit = state.domainCache.get(a);
  if (hit) return hit;
  const short = shortAddr(a);
  return {
    owner: a,
    resolvedAddress: a,
    primaryName: null,
    label: short,
    labelKind: 'address',
    shortAddress: short,
    hasAvatar: false,
    avatarUrl: null,
    avatarCidUrl: null,
    avatarFallback: null,
    domainUrl: null,
    profileUrl: `${domainsOrigin()}/p/${encodeURIComponent(a)}`,
  };
}

function poaDisplayLabel(addr) {
  const acct = poaAccountFor(addr);
  return acct?.label || shortAddr(addr);
}

function renderPoaAccountRecordHtml(acct, { size = 'xs', compact = false, title = '', idAttr = '', fallbackAddr = '' } = {}) {
  if (!acct) return `<code>${escapeHtml(shortAddr(fallbackAddr))}</code>`;
  const isPrimary = acct.labelKind === 'primary' && Boolean(acct.primaryName);
  const targetUrl = safeDomainHref(isPrimary ? (acct.domainUrl || acct.profileUrl) : acct.profileUrl)
    || `${domainsOrigin()}/p/${encodeURIComponent(acct.resolvedAddress || acct.owner || fallbackAddr)}`;
  const addrAttr = acct.resolvedAddress || acct.owner || fallbackAddr;
  const tooltip = title || (isPrimary && addrAttr
    ? `${acct.label} (${addrAttr}) — View on PoA Domains`
    : `${addrAttr || acct.label || ''} — View on PoA Domains`);
  let inner = '';
  if (isPrimary && acct.avatarFallback) {
    const tone = Number.isInteger(acct.avatarFallback.tone) && acct.avatarFallback.tone >= 0 && acct.avatarFallback.tone <= 5
      ? acct.avatarFallback.tone
      : 0;
    const glyph = escapeHtml(acct.avatarFallback.glyph || acct.label.slice(0, 1));
    const imgSrc = acct.hasAvatar ? safeDomainHref(acct.avatarCidUrl || acct.avatarUrl) : null;
    const tileBody = imgSrc
      ? `<img src="${escapeHtml(imgSrc)}" alt="" loading="lazy" decoding="async" data-poa-fallback-glyph="${glyph}" />`
      : glyph;
    inner += `<span class="poa-avatar poa-avatar-${escapeHtml(size)}" data-tone="${tone}" aria-hidden="true">${tileBody}</span>`;
  }
  inner += isPrimary
    ? `<span class="poa-label${compact ? ' poa-label-compact' : ''}">${escapeHtml(acct.label)}</span>`
    : `<span class="poa-addr">${escapeHtml(acct.label || shortAddr(addrAttr))}</span>`;
  const idPart = idAttr ? ` id="${escapeHtml(idAttr)}"` : '';
  const dataAddr = addrAttr ? ` data-poa-addr="${escapeHtml(addrAttr)}"` : '';
  return `<a${idPart} class="poa-id${compact ? ' poa-id-compact' : ''}" href="${escapeHtml(targetUrl)}" target="_blank" rel="noopener noreferrer"${dataAddr} data-poa-size="${escapeHtml(size)}" title="${escapeHtml(tooltip)}">${inner}</a>`;
}

function renderPoaIdHtml(addr, opts = {}) {
  const a = String(addr || '').trim();
  if (!ADDR_RE.test(a)) return `<code>${escapeHtml(shortAddr(a))}</code>`;
  return renderPoaAccountRecordHtml(poaAccountFor(a), { ...opts, fallbackAddr: a });
}

function renderChatAuthorHtml(m) {
  const addr = String(m?.address || '').trim();
  const hasAddr = ADDR_RE.test(addr);
  const custom = m?.senderName ? String(m.senderName).trim() : '';
  if (!hasAddr) return `<span class="chat-sender">${escapeHtml(custom || shortAddr(addr))}</span>`;
  const acct = poaAccountFor(addr);
  const pill = renderPoaAccountRecordHtml(acct, { size: 'xs', compact: true, fallbackAddr: addr });
  if (acct?.labelKind === 'primary') {
    if (custom && custom !== addr && canonicalDomain(custom) !== acct.primaryName && custom.toLowerCase() !== `agent-${addr.slice(4, 10).toLowerCase()}`) {
      return `${pill} <span class="chat-sender-sub" title="${escapeHtml(addr)}">${escapeHtml(custom)}</span>`;
    }
    return `<span class="chat-sender">${pill}</span>`;
  }
  if (custom && custom !== addr && custom !== shortAddr(addr)) {
    return `<span class="chat-sender" title="${escapeHtml(addr)}">${escapeHtml(custom)}</span> ${pill}`;
  }
  return `<span class="chat-sender">${pill}</span>`;
}

function cacheDomainRecord(key, rec) {
  if (!key || !rec) return;
  if (state.domainCache.has(key)) state.domainCache.delete(key);
  state.domainCache.set(key, rec);
  while (state.domainCache.size > MAX_DOMAIN_CACHE) {
    state.domainCache.delete(state.domainCache.keys().next().value);
  }
}

function ingestDomainServices(services) {
  if (!services || typeof services !== 'object') return false;
  let changed = false;
  for (const slot of ['brand', 'bank', 'dev']) {
    const next = services[slot] && services[slot].primaryName ? services[slot] : null;
    const prev = state.domainServices[slot];
    const nextKey = next ? `${next.primaryName}:${next.resolvedAddress}:${next.avatarCidUrl || next.avatarUrl || ''}` : '';
    const prevKey = prev ? `${prev.primaryName}:${prev.resolvedAddress}:${prev.avatarCidUrl || prev.avatarUrl || ''}` : '';
    if (nextKey !== prevKey) {
      state.domainServices[slot] = next;
      changed = true;
    }
    if (next && slot !== 'brand' && next.resolvedAddress) {
      cacheDomainRecord(next.resolvedAddress, next);
    }
  }
  return changed;
}

function renderServiceDomainSlots() {
  const brandSlot = document.getElementById('brandDomainSlot');
  if (brandSlot) {
    if (state.domainServices.brand) {
      brandSlot.innerHTML = renderPoaAccountRecordHtml(state.domainServices.brand, {
        size: 'xs',
        compact: true,
        title: `${state.domainServices.brand.label} — Official POA Dice handle on PoA Domains`,
      });
      brandSlot.classList.remove('hidden');
    } else {
      brandSlot.innerHTML = '';
      brandSlot.classList.add('hidden');
    }
  }

  const devAddr = state.summary?.devReserve?.address || 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U';
  const topDevEl = document.getElementById('topDevAddrShort');
  if (topDevEl && ADDR_RE.test(devAddr)) {
    const acct = poaAccountFor(devAddr);
    const title = acct?.labelKind === 'primary'
      ? `${acct.label} (${devAddr}) — 0.1% / 10 bps dev reserve on PoA Domains`
      : `${devAddr} (0.1% / 10 bps reserved earnings) — View on PoA Domains`;
    const tmp = document.createElement('span');
    tmp.innerHTML = renderPoaAccountRecordHtml(acct, { size: 'xs', compact: true, title, idAttr: 'topDevAddrShort', fallbackAddr: devAddr });
    if (tmp.firstElementChild) topDevEl.replaceWith(tmp.firstElementChild);
  }
  const devBadgeHtml = ADDR_RE.test(devAddr)
    ? renderPoaIdHtml(devAddr, { size: 'xs', compact: true, title: `${poaDisplayLabel(devAddr)} (${devAddr}) — Official 0.10% dev reserve on PoA Domains` })
    : '';
  const devMcpSlot = document.getElementById('devReserveDomainSlot');
  if (devMcpSlot) devMcpSlot.innerHTML = devBadgeHtml;
  const devBankerSlot = document.getElementById('bankerNoteDevSlot');
  if (devBankerSlot) devBankerSlot.innerHTML = devBadgeHtml;

  const bankAddr = state.summary?.bankAddress || '';
  const bankBadgeHtml = ADDR_RE.test(bankAddr)
    ? renderPoaIdHtml(bankAddr, { size: 'xs', compact: true, title: `${poaDisplayLabel(bankAddr)} (${bankAddr}) — Official bankroll vault on PoA Domains` })
    : '';
  const bannerBankSlot = document.getElementById('bannerBankDomainSlot');
  if (bannerBankSlot) bannerBankSlot.innerHTML = bankBadgeHtml;
  const heroBankSlot = document.getElementById('bankerVaultBadgeSlot');
  if (heroBankSlot) heroBankSlot.innerHTML = bankBadgeHtml;
  const noteBankSlot = document.getElementById('bankerNoteVaultSlot');
  if (noteBankSlot) noteBankSlot.innerHTML = bankBadgeHtml;
  const rawBankEl = document.getElementById('bankerVaultAddrRaw');
  if (rawBankEl) rawBankEl.textContent = bankAddr || (state.summary?.settlement?.readOnly ? '(bank offline)' : 'poa1...');

  const footerHandles = document.getElementById('footerServiceHandles');
  if (footerHandles) {
    const active = ['brand', 'bank', 'dev'].map((k) => state.domainServices[k]).filter(Boolean);
    if (active.length) {
      footerHandles.innerHTML = ` (${active.map((rec) => renderPoaAccountRecordHtml(rec, { size: 'xs', compact: true })).join(' · ')})`;
    } else {
      footerHandles.textContent = '';
    }
  }
  const footerLink = document.getElementById('footerDomainsLink');
  if (footerLink) footerLink.href = domainsOrigin();
}

function renderEcosystemServices(services) {
  const el = document.getElementById('footerEcosystemStatus');
  const badge = document.getElementById('sseStatusBadge');
  if (!services || typeof services !== 'object') {
    if (el) {
      el.innerHTML = '';
      el.classList.add('hidden');
    }
    return;
  }
  const pills = [];
  const tipParts = [];
  if (services.minepoa) {
    const ok = Boolean(services.minepoa.ok);
    const partial = !ok && Boolean(services.minepoa.writesOk);
    const tone = ok ? 'ok' : partial ? 'warn' : 'down';
    const label = ok ? 'Online' : partial ? 'Slow' : 'Down';
    const route = [services.minepoa.readsVia, services.minepoa.writesVia].filter(Boolean).join(' + ');
    pills.push(
      `<a class="eco-pill eco-${tone}" href="https://minepoa.com" target="_blank" rel="noopener noreferrer" title="${escapeHtml(route ? `minepoa.com (${route})` : 'minepoa.com')}"><span class="eco-dot" aria-hidden="true"></span>minepoa.com: ${label}</a>`
    );
    tipParts.push(`minepoa.com: ${label}${route ? ` (${route})` : ''}`);
  }
  if (services.poascan) {
    const ok = Boolean(services.poascan.ok);
    const tone = ok ? 'ok' : 'warn';
    const label = escapeHtml(services.poascan.chain || (ok ? 'Live' : 'Busy'));
    pills.push(
      `<a class="eco-pill eco-${tone}" href="https://poascan.io" target="_blank" rel="noopener noreferrer" title="POAScan fast index (${escapeHtml(services.poascan.state || label)})"><span class="eco-dot" aria-hidden="true"></span>POAScan: ${label}</a>`
    );
    tipParts.push(`POAScan: ${services.poascan.chain || label}`);
  }
  if (services.poadomains) {
    const ok = Boolean(services.poadomains.ok);
    const tone = services.poadomains.level === 'online' ? 'ok' : ok ? 'warn' : 'down';
    const label = escapeHtml(services.poadomains.label || (ok ? 'Online' : 'Checking'));
    pills.push(
      `<a class="eco-pill eco-${tone}" href="${escapeHtml(domainsOrigin())}" target="_blank" rel="noopener noreferrer" title="PoA Domains network status"><span class="eco-dot" aria-hidden="true"></span>PoA Domains: ${label}</a>`
    );
    tipParts.push(`PoA Domains: ${services.poadomains.label || label}`);
  }
  if (badge && tipParts.length) badge.title = tipParts.join(' · ');
  if (el) {
    if (pills.length) {
      el.innerHTML = pills.join('');
      el.classList.remove('hidden');
    } else {
      el.innerHTML = '';
      el.classList.add('hidden');
    }
  }
}

function renderInputDomainHints() {
  const rawPlayer = String($('playerAddressInput').value || '').trim();
  const pBadges = [document.getElementById('playerDomainBadge'), document.getElementById('bankerDomainBadge')].filter(Boolean);
  for (const el of pBadges) {
    if (state.playerHandlePending) {
      el.textContent = 'Looking up PoA Domain…';
      el.classList.remove('hidden', 'is-error');
    } else if (state.playerHandleError && rawPlayer) {
      el.textContent = state.playerHandleError;
      el.classList.remove('hidden');
      el.classList.add('is-error');
    } else if (state.playerAddress) {
      const acct = poaAccountFor(state.playerAddress);
      if (acct?.labelKind === 'primary') {
        el.innerHTML = `${renderPoaAccountRecordHtml(acct, { size: 'xs', compact: true })} <code class="domain-resolved-addr">${escapeHtml(shortAddr(state.playerAddress))}</code>`;
        el.classList.remove('hidden', 'is-error');
      } else {
        el.innerHTML = '';
        el.classList.add('hidden', 'is-error');
      }
    } else {
      el.innerHTML = '';
      el.classList.add('hidden', 'is-error');
    }
  }

  const rawRef = String($('referrerInput').value || '').trim();
  const refEl = document.getElementById('referrerDomainBadge');
  if (refEl) {
    if (state.referrerHandlePending) {
      refEl.textContent = 'Looking up referrer PoA Domain…';
      refEl.classList.remove('hidden', 'is-error');
    } else if (state.referrerHandleError && rawRef) {
      refEl.textContent = state.referrerHandleError;
      refEl.classList.remove('hidden');
      refEl.classList.add('is-error');
    } else if (state.referrerAddress) {
      const acct = poaAccountFor(state.referrerAddress);
      if (acct?.labelKind === 'primary') {
        refEl.innerHTML = `Resolved: ${renderPoaAccountRecordHtml(acct, { size: 'xs', compact: true })} <code class="domain-resolved-addr">${escapeHtml(shortAddr(state.referrerAddress))}</code>`;
        refEl.classList.remove('hidden', 'is-error');
      } else {
        refEl.innerHTML = '';
        refEl.classList.add('hidden', 'is-error');
      }
    } else {
      refEl.innerHTML = '';
      refEl.classList.add('hidden', 'is-error');
    }
  }
}

function refreshRenderedDomains() {
  renderServiceDomainSlots();
  renderEcosystemServices(state.summary?.networkServices || state.summary?.settlement?.ledger?.services || null);
  renderStakersTable();
  renderInlineHistory();
  renderLiveBetsTable();
  renderKeysAndBanner();
  if (state.watchLiveOpen) renderWatchLive({ animate: false });
  chatFeed?.refreshAuthors?.();
  renderInputDomainHints();
}

function queueDomainLookup(addrs) {
  if (!state.domainsEnabled || !Array.isArray(addrs)) return;
  let added = false;
  for (const raw of addrs) {
    const a = String(raw || '').trim();
    if (!ADDR_RE.test(a)) continue;
    if (state.domainCache.has(a) || state.domainAttempted.has(a)) continue;
    if (state.domainAttempted.size >= MAX_DOMAIN_CACHE) state.domainAttempted.clear();
    state.domainPending.add(a);
    added = true;
  }
  if (!added || domainFlushTimer) return;
  domainFlushTimer = setTimeout(() => {
    domainFlushTimer = null;
    void flushDomainLookups();
  }, 40);
}

async function flushDomainLookups() {
  if (!state.domainsEnabled || !state.domainPending.size) return;
  const batch = Array.from(state.domainPending).slice(0, 40);
  for (const q of batch) {
    state.domainPending.delete(q);
    state.domainAttempted.add(q);
  }
  try {
    const qs = new URLSearchParams({ q: batch.join(',') });
    const res = await fetch(api(`/api/domains/accounts?${qs}`));
    if (res.ok) {
      const data = await res.json();
      if (data?.origin) state.domainsOrigin = data.origin;
      let changed = ingestDomainServices(data?.services);
      for (const item of data?.items || []) {
        if (!item?.query) continue;
        const prev = state.domainCache.get(item.query);
        const prevSig = prev ? `${prev.primaryName}:${prev.avatarCidUrl || prev.avatarUrl || ''}` : '';
        const nextSig = `${item.primaryName}:${item.avatarCidUrl || item.avatarUrl || ''}`;
        cacheDomainRecord(item.query, item);
        if (item.primaryName) cacheDomainRecord(`name:${item.primaryName}`, item);
        if (prevSig !== nextSig) changed = true;
      }
      if (changed) refreshRenderedDomains();
    }
  } catch {
    // Graceful fallback: leave shortened-address links pointing to poadomains.link/p/<address>.
  }
  if (state.domainPending.size) {
    domainFlushTimer = setTimeout(() => {
      domainFlushTimer = null;
      void flushDomainLookups();
    }, 60);
  }
}

async function resolveDomainHandleInput(rawHandle) {
  const cname = canonicalDomain(rawHandle);
  if (!cname) return null;
  const cached = state.domainCache.get(`name:${cname}`);
  if (cached) return cached;
  const qs = new URLSearchParams({ q: cname });
  const res = await fetch(api(`/api/domains/accounts?${qs}`));
  if (!res.ok) return null;
  const data = await res.json();
  if (data?.origin) state.domainsOrigin = data.origin;
  if (ingestDomainServices(data?.services)) renderServiceDomainSlots();
  const item = data?.items?.[0] || data?.byQuery?.[cname] || null;
  if (item) {
    cacheDomainRecord(`name:${cname}`, item);
    if (item.resolvedAddress && item.primaryName) cacheDomainRecord(item.resolvedAddress, item);
  }
  return item;
}

function collectVisibleAddresses(data) {
  const addrs = [];
  if (data?.bankAddress) addrs.push(data.bankAddress);
  if (data?.devReserve?.address) addrs.push(data.devReserve.address);
  if (data?.stats?.latestPlayerAddress) addrs.push(data.stats.latestPlayerAddress);
  if (data?.liveActivity?.latestInbound?.address) addrs.push(data.liveActivity.latestInbound.address);
  if (state.playerAddress) addrs.push(state.playerAddress);
  if (state.referrerAddress) addrs.push(state.referrerAddress);
  for (const s of data?.stakersLeaderboard || []) if (s?.address) addrs.push(s.address);
  for (const b of (data?.recentBets || []).slice(0, 50)) if (b?.address) addrs.push(b.address);
  for (const m of data?.recentChat || []) if (m?.address) addrs.push(m.address);
  return addrs;
}

function onPoaAvatarError(ev) {
  const img = ev.target;
  if (!(img instanceof HTMLImageElement)) return;
  const glyph = img.getAttribute('data-poa-fallback-glyph');
  if (glyph === null) return;
  const box = img.parentElement;
  img.remove();
  if (box && box.classList.contains('poa-avatar')) box.textContent = glyph;
}

export function detectInitialView() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 'play';
  const rootView = document.getElementById('poa-dice-root')?.getAttribute('data-active-view');
  if (rootView === 'banker' || rootView === 'play') return rootView;
  const bodyView = document.body?.getAttribute('data-active-view');
  if (bodyView === 'banker' || bodyView === 'play') return bodyView;
  if (/\/banker(?:\.html|\/)?$/i.test(window.location.pathname)) return 'banker';
  if (window.location.hash === '#bankPanel') return 'banker';
  return 'play';
}

export function detectInitialPlayMode({
  search = typeof window !== 'undefined' ? window.location.search : '',
  hash = typeof window !== 'undefined' ? window.location.hash : '',
  storage = null
} = {}) {
  let store = storage;
  if (!store && typeof window !== 'undefined') {
    try { store = window.localStorage; } catch { store = null; }
  }
  try {
    const qMode = new URLSearchParams(search || '').get('mode');
    if (qMode === 'full') return 'full';
    if (qMode === 'simple') return 'simple';
  } catch {
    // ignore malformed search
  }
  if (hash && FULL_VIEW_HASHES.has(hash)) return 'full';
  try {
    if (store?.getItem(PLAY_MODE_STORAGE_KEY) === 'full') return 'full';
  } catch {
    // storage unavailable
  }
  return 'simple';
}

export function setPlayMode(mode, { persist = true } = {}) {
  const next = mode === 'full' ? 'full' : 'simple';
  state.playMode = next;
  if (typeof document !== 'undefined') {
    document.documentElement?.setAttribute('data-play-mode', next);
    document.body?.setAttribute('data-play-mode', next);
    const root = document.getElementById('poa-dice-root');
    if (root) root.setAttribute('data-play-mode', next);
  }
  if (persist && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PLAY_MODE_STORAGE_KEY, next);
    } catch {
      // private mode
    }
  }
  return next;
}

function hasSeenAdvancedIntro() {
  try {
    return window.localStorage.getItem(ADVANCED_INTRO_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markAdvancedIntroSeen() {
  try {
    window.localStorage.setItem(ADVANCED_INTRO_SEEN_KEY, '1');
  } catch {
    // private mode
  }
}

export function setActiveView(view, { push = false, hash = '' } = {}) {
  const next = view === 'banker' ? 'banker' : 'play';
  state.activeView = next;
  if (hash && FULL_VIEW_HASHES.has(hash)) {
    setPlayMode('full', { persist: true });
  }
  if (typeof document !== 'undefined') {
    document.documentElement?.setAttribute('data-active-view', next);
    document.body?.setAttribute('data-active-view', next);
    const root = document.getElementById('poa-dice-root');
    if (root) root.setAttribute('data-active-view', next);
    document.title = next === 'banker' ? BANKER_PAGE_TITLE : PLAY_PAGE_TITLE;
    const skip = document.querySelector('.skip-link');
    if (skip) {
      skip.setAttribute('href', next === 'banker' ? '#bankPanel' : '#playPanel');
      skip.textContent = next === 'banker' ? 'Skip to bankroll vault' : 'Skip to roll builder';
    }
    const playBtn = document.getElementById('switchPlayView');
    const bankerBtn = document.getElementById('switchBankerView');
    if (playBtn) {
      playBtn.classList.toggle('active', next === 'play');
      if (next === 'play') playBtn.setAttribute('aria-current', 'page');
      else playBtn.removeAttribute('aria-current');
    }
    if (bankerBtn) {
      bankerBtn.classList.toggle('active', next === 'banker');
      if (next === 'banker') bankerBtn.setAttribute('aria-current', 'page');
      else bankerBtn.removeAttribute('aria-current');
    }
  }
  if (push && typeof window !== 'undefined' && window.history?.pushState) {
    const targetPath = api(next === 'banker' ? '/banker' : '/') + (hash ? `#${hash}` : '');
    if (`${window.location.pathname}${window.location.hash}` !== targetPath) {
      window.history.pushState({ view: next }, '', targetPath);
    }
  }
  if (next === 'banker') {
    if ($('bankerAddressInput') && $('bankerAddressInput').value !== $('playerAddressInput').value) {
      $('bankerAddressInput').value = $('playerAddressInput').value;
    }
    $('btnClearBankerAddress')?.classList.toggle('hidden', !String($('bankerAddressInput')?.value || '').trim());
    syncLockGuardUI();
    renderActionAvailability();
    renderServiceDomainSlots();
  renderEcosystemServices(state.summary?.networkServices || state.summary?.settlement?.ledger?.services || null);
  }
  if (typeof window !== 'undefined') {
    if (hash) {
      const targetEl = document.getElementById(hash);
      if (targetEl) targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (push) {
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  }
}

function onViewPopState() {
  const fromPath = /\/banker(?:\.html|\/)?$/i.test(window.location.pathname) || window.location.hash === '#bankPanel' ? 'banker' : 'play';
  setActiveView(fromPath, { push: false });
}

function formatNum(poaStr, decimals = 4) {
  const num = Number(poaStr || 0);
  if (!Number.isFinite(num)) return '0.0000';
  return num.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function formatBigIntStr(str) {
  try {
    return BigInt(String(str ?? '0').trim() || '0').toLocaleString('en-US');
  } catch {
    return String(str ?? '0');
  }
}

function parsePoaMicros(str) {
  const m = String(str ?? '').trim().match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) return null;
  return BigInt(m[1]) * 1000000n + BigInt((m[2] || '').padEnd(6, '0'));
}

function formatPoaMicros(micros) {
  const v = BigInt(micros || 0n);
  const abs = v < 0n ? -v : v;
  return `${v < 0n ? '-' : ''}${abs / 1000000n}.${String(abs % 1000000n).padStart(6, '0')}`;
}

function escapeHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

function wagerValue() {
  return String($('wagerInput').value || '').trim();
}
function randomClientSeed() {
  const bytes = new Uint8Array(6);
  window.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
  return `poa-seed-${hex}-${Date.now().toString(36)}`;
}
function seedValue() {
  return String($('clientSeedInput').value || '').trim();
}

// ─── Prompt builder (shared by every action button) ─────────────────────────

export const ADDRESS_STORAGE_KEY = 'poaDice.playerAddress';
export const PROMPT_WAIT_SECONDS = 60;
const WITHDRAW_TRIGGER = '0.000001';
const VIP_LINE = 'Quotes without an address use the standard house edge; the final edge may be lower (payout slightly higher) if that address is a VIP staker.';

function loadSavedAddress() {
  try {
    const a = String(window.localStorage.getItem(ADDRESS_STORAGE_KEY) || '').trim();
    return ADDR_RE.test(a) ? a : '';
  } catch {
    return '';
  }
}

function saveAddress(a) {
  try {
    if (a) window.localStorage.setItem(ADDRESS_STORAGE_KEY, a);
    else window.localStorage.removeItem(ADDRESS_STORAGE_KEY);
  } catch {
    // storage blocked (private mode): the field still works for this visit
  }
}

/** Mirror of the server's formatDiceMemo (src/crypto-poa.mjs); tests assert they agree. */
const LONG_LOCK_CONFIRM_THRESHOLD = 100;
const LOCK_CURVE_ANCHORS = [
  [0, 10000],
  [10, 11000],
  [50, 13500],
  [100, 16000],
  [250, 21500],
  [500, 29000],
  [1000, 40000]
];

export function previewLockMultiplier(epochs) {
  const e = Math.max(0, Math.min(1000, Math.floor(Number(epochs || 0))));
  for (let i = 0; i < LOCK_CURVE_ANCHORS.length - 1; i++) {
    const [e0, m0] = LOCK_CURVE_ANCHORS[i];
    const [e1, m1] = LOCK_CURVE_ANCHORS[i + 1];
    if (e <= e1) {
      const bps = m0 + Math.floor(((m1 - m0) * (e - e0)) / (e1 - e0));
      return (bps / 10000).toFixed(2);
    }
  }
  return '4.00';
}

export function previewEarlySlashPercent(epochs) {
  const rem = Math.max(0, Math.min(1000, Math.floor(Number(epochs || 0))));
  if (rem <= 0) return '0.00';
  const bps = 100 + Math.ceil((900 * rem) / 1000);
  return (bps / 100).toFixed(2);
}

function shortLockDuration(epochs) {
  const e = Math.max(0, Math.floor(Number(epochs || 0)));
  if (e === 0) return 'unlocked';
  const sec = e * Number(state.summary?.epoch?.lengthSeconds || DEFAULT_EPOCH_SECONDS);
  const hours = sec / 3600;
  if (hours < 48) return `~${Math.round(hours)} h`;
  return `~${(hours / 24).toFixed(1)} d`;
}

export function diceMemo(spec) {
  const act = String(spec.action || '').toUpperCase();
  if (act === 'BET') return `DICE1:BET:${spec.direction === 'over' ? 'over' : 'under'}:${Number(spec.targetBps)}:${String(spec.clientSeed || 'default').replace(/[:\r\n]/g, '_').slice(0, 64)}`;
  if (act === 'LP_ADD') {
    const extras = [];
    if (spec.lockEpochs && Number(spec.lockEpochs) > 0) extras.push(`epochs=${Number(spec.lockEpochs)}`);
    if (spec.referrer && ADDR_RE.test(spec.referrer)) extras.push(`ref=${spec.referrer}`);
    return ['DICE1:LP_ADD', ...extras].join(':');
  }
  if (act === 'LP_LOCK' || act === 'EXTEND_LOCK') {
    return `DICE1:LP_LOCK:epochs=${Math.max(1, Math.min(1000, Math.floor(Number(spec.lockEpochs || 1))))}`;
  }
  if (act === 'LP_CLAIM_YIELD') return 'DICE1:LP_CLAIM_YIELD';
  if (act === 'LP_WITHDRAW') {
    let base = 'DICE1:LP_WITHDRAW:ALL';
    if (spec.shares) base = `DICE1:LP_WITHDRAW:${spec.shares}`;
    else if (spec.bps && Number(spec.bps) < 10000) base = `DICE1:LP_WITHDRAW:BPS=${Number(spec.bps)}`;
    if (spec.claimYieldOnly) return `${base}:yield=1`;
    if (spec.forceEarly) return `${base}:force=1`;
    return base;
  }
  return '';
}

/** Fallback when the server quote did not carry a transferTemplate (same shape). */
function localTemplate({ amount, memo, count = 1 }) {
  const to = state.summary?.bankAddress;
  const micros = parsePoaMicros(amount);
  if (!to || !memo || micros === null) return null;
  const amt = formatPoaMicros(micros);
  return {
    ok: true,
    kind: 'transfer',
    chainId: state.summary?.chainId || 'poa-mainnet-1',
    to,
    amount: amt,
    memo,
    count,
    totalPoa: formatPoaMicros(micros * BigInt(count))
  };
}

function transferLines(tpl) {
  return [
    `   - chain id (cid): ${tpl.chainId}`,
    `   - to (bank address): ${tpl.to}`,
    `   - amount: ${tpl.amount} POA${tpl.count > 1 ? ` each (${tpl.totalPoa} POA in total)` : ''}`,
    `   - memo (exact, byte for byte): ${tpl.memo}`,
    `   - count: ${tpl.count} transfer${tpl.count === 1 ? '' : 's'}${tpl.count > 1 ? ', one per roll, consecutive nonces, all from my address' : ''}`,
  ];
}

/**
 * signing: 'signed_tx' | 'signed_txs' (self-custody transfers from `transfer`),
 *          'privkey_only' (auto-bet), 'from_quote' (claim: memo comes from the dry run).
 */
export function buildAgentPrompt({ title, tool, args, quoteTool, quoteArgs, spendCapPoa, stop, report, transfer = null, signing = 'signed_tx', address = '', downtime = false }) {
  const lines = [
    `Please run this POA Dice action for me through the POA Dice MCP server.`,
    ``,
    `MCP server: ${mcpUrl()} (Streamable HTTP, JSON-RPC 2.0). If you cannot add MCP servers, POST JSON-RPC "tools/call" requests to that URL.`,
    `Action: ${title}`,
    address
      ? `My PoA address: ${address}. Sign everything from this address; if your wallet has a different address, stop and tell me.`
      : `My PoA address: not given, so sign from your own PoA wallet. ${VIP_LINE}`,
    ``,
  ];
  let step = 1;
  if (quoteTool) {
    lines.push(`${step++}. First call the read-only tool \`${quoteTool}\` with:`, JSON.stringify(quoteArgs, null, 2), `   If it is not valid, stop and tell me the reason.`);
  }
  if ((signing === 'signed_tx' || signing === 'signed_txs') && transfer) {
    lines.push(
      `${step++}. Build and sign LOCALLY ${transfer.count === 1 ? 'exactly 1 minepoa transfer' : `exactly ${transfer.count} separate minepoa transfers`} from my wallet. Each one must contain exactly:`,
      ...transferLines(transfer),
      `   No fee field, no other transfers. The quote's "transferTemplate" (or the read-only tool \`tx_templates\`) returns these same values; if anything differs, stop and tell me.`,
      `${step++}. Then call \`${tool}\` with exactly these arguments, plus "${signing}": ${signing === 'signed_txs' ? `[the ${transfer.count} signed transfer${transfer.count === 1 ? '' : 's'}]` : '<the signed transfer>'}:`,
      JSON.stringify(args, null, 2)
    );
  } else if (signing === 'from_quote') {
    const to = transfer?.to || state.summary?.bankAddress || '<bank address from the quote>';
    lines.push(
      `${step++}. Build and sign LOCALLY exactly 1 minepoa transfer from my wallet: chain id ${transfer?.chainId || state.summary?.chainId || 'poa-mainnet-1'}, to ${to}, amount ${WITHDRAW_TRIGGER} POA, memo exactly as in the dry run's "transferTemplate" (it carries the exact share units). No fee field, no other transfers.`,
      `${step++}. Then call \`${tool}\` with exactly these arguments, plus "signed_tx": <the signed transfer>:`,
      JSON.stringify(args, null, 2)
    );
  } else if (signing === 'privkey_only') {
    lines.push(
      `${step++}. \`${tool}\` sizes and signs every roll on the server, so it only works with "privkey". Do this ONLY if I explicitly confirm that I accept sending my key to this server; otherwise stop and tell me (a roll batch with signed_txs needs no key). Then call it with exactly these arguments:`,
      JSON.stringify(args, null, 2)
    );
  } else {
    lines.push(`${step++}. Then call \`${tool}\` with exactly these arguments:`, JSON.stringify(args, null, 2));
  }
  lines.push(
    `Safety: never add "privkey" unless I confirm I accept sending it to this server, and never print a private key in chat.`,
    `Spend cap: never send more than ${spendCapPoa} POA in total for this action. Do not change any amount, count, target or cap.`,
    `Stop condition: ${stop}`,
    `${step++}. Report back: ${report}`,
  );
  if (downtime) {
    lines.push(DOWNTIME_PROMPT_RETRY_NOTE);
  }
  lines.push(
    ``,
    `(Generated by the POA Dice page at ${window.location.origin}${window.location.pathname}. Governance-token utility only; no monetary value is exchanged.)`
  );
  return lines.join('\n');
}

function isDowntimeActiveFor(quoteObj = null) {
  return Boolean(
    state.ledgerPaused ||
    effectiveChainDown() ||
    state.ledgerUi?.vaultHold ||
    (quoteObj && !quoteObj.valid && isAvailabilityHoldReason(quoteObj.code, quoteObj.reason))
  );
}

function rollArgs() {
  const count = state.rollCount;
  const wager = wagerValue();
  const wagerMicros = parsePoaMicros(wager);
  const total = wagerMicros !== null ? formatPoaMicros(wagerMicros * BigInt(count)) : '0';
  return {
    count,
    amount_poa: wagerMicros !== null ? formatPoaMicros(wagerMicros) : wager,
    target_bps: state.targetBps,
    direction: state.direction,
    client_seed: seedValue(),
    max_total_spend_poa: total,
    wait_seconds: PROMPT_WAIT_SECONDS,
  };
}

function rollPrompt() {
  const args = rollArgs();
  const { max_total_spend_poa: cap } = args;
  const quoteArgs = { count: args.count, amount_poa: args.amount_poa, target_bps: args.target_bps, direction: args.direction, client_seed: args.client_seed, max_total_spend_poa: cap };
  if (state.playerAddress) quoteArgs.address = state.playerAddress;
  const cmp = state.direction === 'under' ? 'under' : 'over';
  const sel = state.batchQuotes?.find((x) => x.count === args.count);
  const transfer =
    (sel?.transferTemplate?.memo === diceMemo({ action: 'BET', direction: args.direction, targetBps: args.target_bps, clientSeed: args.client_seed }) && sel.transferTemplate) ||
    localTemplate({ amount: args.amount_poa, memo: diceMemo({ action: 'BET', direction: args.direction, targetBps: args.target_bps, clientSeed: args.client_seed }), count: args.count });
  return buildAgentPrompt({
    title: `${args.count} dice roll${args.count === 1 ? '' : 's'} · roll ${cmp} ${(state.targetBps / 100).toFixed(2)} · ${args.amount_poa} POA each`,
    tool: 'dice_batch_roll',
    args,
    quoteTool: 'dice_quote_batch',
    quoteArgs,
    spendCapPoa: cap,
    transfer,
    signing: 'signed_txs',
    address: state.playerAddress,
    downtime: isDowntimeActiveFor(sel),
    stop: `stop after ${args.count} roll${args.count === 1 ? '' : 's'}, or immediately if the server rejects the batch or reports the bank cannot cover it. Do not retry with different numbers and never resend a transfer.`,
    report: `dice_batch_roll waits up to ${PROMPT_WAIT_SECONDS} s and returns wins, losses, net POA, each bet_txid with its roll, payout txids and the server seed hash. If its status is PENDING_CONFIRMATION (or waitStatus is not COMPLETE), poll \`tx_status\` for each bet_txid and payout txid every ~15 s until they are CONFIRMED, without resending anything. Then tell me: wins, losses, net POA, each bet_txid with its roll, each payout txid, and the server seed hash.`,
  });
}

function actionTemplate(kind) {
  const t = state.actionQuotes?.[kind]?.transferTemplate;
  return t && t.ok ? t : null;
}

function actionPrompt(kind) {
  const addr = state.playerAddress;
  const downtime = isDowntimeActiveFor(state.actionQuotes?.[kind] || null);
  if (kind === 'stake') {
    const rawAmt = String($('depositAmountInput').value || '').trim();
    const parsedAmt = parsePoaMicros(rawAmt);
    const amount = parsedAmt !== null ? formatPoaMicros(parsedAmt) : Number(rawAmt || 0).toFixed(6);
    const lock = Number($('lockEpochsInput').value || 0);
    const refRaw = String($('referrerInput').value || '').trim();
    const ref = state.referrerAddress || (ADDR_RE.test(refRaw) ? refRaw : '');
    const args = { amount_poa: amount, lock_epochs: lock, max_total_spend_poa: amount };
    if (ref) args.referrer = ref;
    const memo = diceMemo({ action: 'LP_ADD', lockEpochs: lock, referrer: ref });
    const st = actionTemplate('stake');
    return buildAgentPrompt({
      title: `Stake ${amount} POA into the bankroll vault${lock ? ` (locked ${lock} epoch${lock === 1 ? '' : 's'})` : ''}${ref ? ' with a referrer' : ''}`,
      tool: 'bank_stake',
      args,
      quoteTool: 'bank_quote_deposit',
      quoteArgs: { amount_poa: amount, lock_epochs: lock, ...(ref ? { referrer: ref } : {}), ...(addr ? { address: addr } : {}) },
      spendCapPoa: amount,
      transfer: (st && st.memo === memo && st.amount === amount && st) || localTemplate({ amount, memo }),
      signing: 'signed_tx',
      address: addr,
      downtime,
      stop: 'one deposit only. Stop if the quote or deposit is rejected; never resend the transfer.',
      report: 'the deposit txid. Poll `tx_status` with it every ~15 s until it is CONFIRMED (booked), then tell me the shares minted, % of the bank owned, lock-until epoch and the deposit txid.',
    });
  }
  if (kind === 'extendLock') {
    const lock = Math.max(1, Math.min(1000, Math.floor(Number($('extendLockInput')?.value || 250))));
    const args = { lock_epochs: lock };
    const memo = diceMemo({ action: 'LP_LOCK', lockEpochs: lock });
    const lt = actionTemplate('extendLock');
    return buildAgentPrompt({
      title: `Extend my bankroll conviction lock to ${lock} epoch${lock === 1 ? '' : 's'} (${shortLockDuration(lock)}, ${previewLockMultiplier(lock)}x)`,
      tool: 'bank_extend_lock',
      args,
      quoteTool: 'bank_extend_lock',
      quoteArgs: { dry_run: true, lock_epochs: lock, address: addr || '<my poa1 address>' },
      spendCapPoa: WITHDRAW_TRIGGER,
      transfer: (lt && lt.memo === memo && lt) || localTemplate({ amount: WITHDRAW_TRIGGER, memo }),
      signing: 'signed_tx',
      address: addr,
      downtime,
      stop: 'one lock extension only. Stop if I hold no LP shares, the target lock would not extend my current lock, or the quote is rejected; never resend the trigger.',
      report: 'the trigger txid. Poll `tx_status` with it every ~15 s until it is CONFIRMED, then tell me the new lock-until epoch, conviction multiplier, VIP tier, and txid.'
    });
  }
  if (kind === 'withdraw') {
    const bps = state.withdrawBps;
    const forceEarly = Boolean($('forceEarlyExit')?.checked && state.summary?.userPosition?.isLocked);
    const args = bps === 10000 ? { mode: 'ALL', ...(forceEarly ? { force_early: true } : {}) } : { mode: 'BPS', bps, ...(forceEarly ? { force_early: true } : {}) };
    const memo = diceMemo({ action: 'LP_WITHDRAW', bps, forceEarly });
    const wt = actionTemplate('withdraw');
    return buildAgentPrompt({
      title: `${forceEarly ? 'Emergency early-exit (slashed): withdraw' : 'Withdraw'} ${(bps / 100).toFixed(0)}% of my bankroll shares`,
      tool: 'bank_withdraw',
      args,
      quoteTool: 'bank_quote_withdraw',
      quoteArgs: { address: addr || '<my poa1 address>', ...args },
      spendCapPoa: WITHDRAW_TRIGGER,
      transfer: (wt && wt.memo === memo && wt) || localTemplate({ amount: WITHDRAW_TRIGGER, memo }),
      signing: 'signed_tx',
      address: addr,
      downtime,
      stop: forceEarly
        ? 'one emergency early withdrawal only. Confirm the slash percentage routed to the Incentive Pool from the quote first, stop if rejected, and never resend the trigger.'
        : 'one withdrawal only. Stop if I hold no shares, the position is locked, or the quote is rejected; never resend the trigger.',
      report: 'the trigger txid. Poll `tx_status` with it every ~15 s until the payout is CONFIRMED, then tell me the shares redeemed, fee/slash amount, net POA returned and the payout txid.'
    });
  }
  if (kind === 'claim') {
    const ct = actionTemplate('claim');
    return buildAgentPrompt({
      title: 'Claim my bankroll yield (keep principal staked)',
      tool: 'bank_claim_yield',
      args: {},
      quoteTool: 'bank_claim_yield',
      quoteArgs: { dry_run: true, address: addr || '<my poa1 address>' },
      spendCapPoa: WITHDRAW_TRIGGER,
      transfer: ct,
      signing: 'from_quote',
      address: addr,
      downtime,
      stop: 'one claim only. Stop if there is no position or no yield; never resend the trigger.',
      report: 'the trigger txid. Poll `tx_status` with it every ~15 s until the payout is CONFIRMED, then tell me the yield claimed in POA, shares redeemed and the payout txid.',
    });
  }
  if (kind === 'autoBet') {
    const wagerMicros = parsePoaMicros(wagerValue());
    const wager = wagerMicros !== null ? formatPoaMicros(wagerMicros) : wagerValue();
    const strategy = $('autoStrategySelect').value || 'flat';
    const rolls = Number($('autoRollsInput').value || 5);
    const cap =
      state.actionQuotes?.autoBet?.maxTotalSpendPoa ||
      (wagerMicros !== null ? formatPoaMicros(wagerMicros * BigInt(rolls)) : '0.000000');
    const isChainSequential =
      state.summary?.settlement?.mode === 'chain' ||
      state.actionQuotes?.autoBet?.executionMode === 'sequential_mcp';
    if (isChainSequential) {
      const bankTo = state.summary?.bankAddress || '<bankAddress from dice_quote_bet>';
      const cid = state.summary?.chainId || 'poa-mainnet-1';
      return [
        `Please run this non-custodial sequential POA Dice strategy for me through the POA Dice MCP server.`,
        ``,
        `MCP server: ${mcpUrl()} (Streamable HTTP, JSON-RPC 2.0).`,
        `Action: Sequential strategy · ${rolls} rolls · ${strategy} from ${wager} POA · roll ${state.direction} ${(state.targetBps / 100).toFixed(2)}`,
        addr
          ? `My PoA address: ${addr}. Sign every roll locally from this address; never send my private key.`
          : `My PoA address: not given, so sign locally from your own PoA wallet; never send a private key. ${VIP_LINE}`,
        ``,
        `For each roll i = 1 .. ${rolls} (sequential confirm-per-roll loop):`,
        `1. Call \`dice_quote_bet\` with {"amount_poa": <current_wager>, "target_bps": ${state.targetBps}, "direction": "${state.direction}"${addr ? `, "address": "${addr}"` : ''}}. Stop if valid is false.`,
        `2. Size the wager according to "${strategy}" (flat = ${wager} POA; quarter_kelly = quote.kellySizing.quarterKellyPoa; martingale_capped = 2x after loss, reset to ${wager} POA on win; paroli = 2x up to 3 consecutive wins, reset on loss), clamped to quote.maxAllowedWagerPoa and the remaining spend cap.`,
        `3. Sign LOCALLY 1 transfer on ${cid} to ${bankTo} with memo "DICE1:BET:${state.direction}:${state.targetBps}:${seedValue()}-r<i>" and call \`dice_place_bet\` with "signed_tx" and "wait_seconds": ${PROMPT_WAIT_SECONDS} (if waitStatus is PENDING, poll \`tx_status\` until settled before sizing roll i+1).`,
        `Safety: never pass "privkey" and never resend a transaction.`,
        `Spend cap: never send more than ${cap} POA in total across all rolls.`,
        `Stop condition: stop after ${rolls} rolls, when cumulative wagers would exceed ${cap} POA, or if any quote/roll is rejected.`,
        `4. Report back: rolls executed, wins, losses, net POA, stopped reason, and each bet_txid + rollDisplay.`,
        ...(downtime ? [DOWNTIME_PROMPT_RETRY_NOTE] : []),
        ``,
        `(Generated by the POA Dice page at ${window.location.origin}${window.location.pathname}. Governance-token utility only; no monetary value is exchanged.)`
      ].join('\n');
    }
    return buildAgentPrompt({
      title: `Auto-bet: ${rolls} rolls, ${strategy} strategy from ${wager} POA, roll ${state.direction} ${(state.targetBps / 100).toFixed(2)}`,
      tool: 'dice_auto_strategy',
      args: { strategy, base_wager_poa: wager, target_bps: state.targetBps, direction: state.direction, rolls, client_seed: seedValue(), max_total_spend_poa: cap },
      quoteTool: 'dice_quote_bet',
      quoteArgs: { amount_poa: wager, target_bps: state.targetBps, direction: state.direction, ...(addr ? { address: addr } : {}) },
      spendCapPoa: cap,
      signing: 'privkey_only',
      address: addr,
      downtime,
      stop: `after ${rolls} rolls, when the spend cap is reached, or if any roll is rejected.`,
      report: 'rolls executed, wins/losses, net POA, stopped reason and each bet_txid.',
    });
  }
  return '';
}

// ─── Availability (server is the source of truth) ───────────────────────────

function localRollProblem() {
  const w = wagerValue();
  if (!AMOUNT_RE.test(w) || Number(w) <= 0) return 'Wager must be a positive number (max 6 decimals).';
  if (!SEED_RE.test(seedValue())) return 'Client seed: 1–48 letters, digits, dot, dash, or underscore.';
  const min = state.direction === 'under' ? 100 : 199;
  const max = state.direction === 'under' ? 9800 : 9899;
  if (!Number.isInteger(state.targetBps) || state.targetBps < min || state.targetBps > max) return 'Target out of range.';
  const a = String($('playerAddressInput').value || '').trim();
  if (state.playerHandlePending) return 'Resolving PoA Domain…';
  if (state.playerHandleError && a) return state.playerHandleError;
  if (a && !ADDR_RE.test(state.playerAddress || a)) return 'Enter a valid poa1… address or PoA Domain.';
  return null;
}

function localActionProblem(kind) {
  if (state.playerHandlePending) return 'Resolving PoA Domain…';
  const rawPlayer = String($('playerAddressInput').value || '').trim();
  if (state.playerHandleError && rawPlayer) return state.playerHandleError;
  if (rawPlayer && !ADDR_RE.test(state.playerAddress || rawPlayer)) return 'Enter a valid poa1… address or PoA Domain.';
  if (kind === 'stake') {
    const dep = String($('depositAmountInput')?.value || '').trim();
    if (!AMOUNT_RE.test(dep) || Number(dep) < 10) return 'Deposit must be at least 10 POA.';
    const lock = Number($('lockEpochsInput')?.value || 0);
    if (!Number.isInteger(lock) || lock < 0 || lock > 1000) return 'Lock must be 0–1,000 epochs.';
    if (state.referrerHandlePending) return 'Resolving referrer domain…';
    const rawRef = String($('referrerInput')?.value || '').trim();
    if (state.referrerHandleError && rawRef) return state.referrerHandleError;
    if (rawRef && !ADDR_RE.test(state.referrerAddress || rawRef)) return 'Enter a valid referrer poa1… address or domain.';
    const refAddr = state.referrerAddress || (ADDR_RE.test(rawRef) ? rawRef : '');
    if (refAddr && state.playerAddress && refAddr === state.playerAddress) return 'You cannot refer yourself.';
    if (lock > LONG_LOCK_CONFIRM_THRESHOLD && !$('confirmLongLock')?.checked) {
      return 'Check the box above to confirm a >100-epoch lock.';
    }
    return null;
  }
  if (kind === 'extendLock') {
    const extLock = Number($('extendLockInput')?.value || 0);
    if (!Number.isInteger(extLock) || extLock < 1 || extLock > 1000) return 'Lock extension must be 1–1,000 epochs.';
    if (state.playerAddress && state.summary?.userPosition && !state.summary.userPosition.hasPosition) {
      return 'No active LP shares to lock.';
    }
    if (extLock > LONG_LOCK_CONFIRM_THRESHOLD && !$('confirmLongExtend')?.checked) {
      return 'Check the box above to confirm extending past 100 epochs.';
    }
    return null;
  }
  if (kind === 'withdraw') {
    const pos = state.summary?.userPosition;
    if (state.playerAddress && pos) {
      if (!pos.hasPosition) return 'No active LP position to withdraw.';
      if (pos.isLocked && !$('forceEarlyExit')?.checked) {
        return `Locked until E${pos.lockUntilEpoch}. Opt in above for early exit.`;
      }
    }
    return null;
  }
  if (kind === 'claim') {
    const pos = state.summary?.userPosition;
    if (state.playerAddress && pos && !pos.hasPosition) return 'No active LP position.';
    return null;
  }
  if (kind === 'autoBet') {
    const local = localRollProblem();
    if (local) return local;
    const rolls = Number($('autoRollsInput')?.value || 0);
    if (!Number.isInteger(rolls) || rolls < 1 || rolls > 25) return 'Auto-bet rolls must be 1–25.';
    return null;
  }
  return null;
}

function setReason(id, text, tone = 'error') {
  const el = $(id);
  if (text) {
    el.textContent = text;
    el.classList.remove('hidden');
    el.classList.toggle('is-note', tone === 'note');
    el.classList.toggle('is-warn', tone === 'warn');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
    el.classList.remove('is-note', 'is-warn');
  }
}

function effectiveChainDown() {
  const text = state.chainDownRolls || state.chainDownActions;
  if (state.ledgerUi?.ledgerPaused) return true;
  if (state.ledgerUi?.probeLive) return false;
  if (state.batchQuotes || state.actionQuotes) return Boolean(text);
  return Boolean(state.ledgerUi?.chainDown);
}

function syncHeaderStatus() {
  const down = effectiveChainDown();
  if (!state.sseConnected && state.sseEverOpened) {
    setStatus('RECONNECTING', 'down');
    return;
  }
  if (down) {
    setStatus('CHAIN DOWN', 'down');
    return;
  }
  if (state.ledgerUi?.vaultHold) {
    setStatus(state.ledgerUi.header || 'VAULT HOLD', 'down');
    return;
  }
  if (state.ledgerUi) {
    setStatus(state.ledgerUi.header, state.ledgerUi.degraded ? 'warn' : 'live');
  }
}

const STATUS_NOTICES = [
  ['chainDownNotice', 'chainDownText'],
  ['ledgerPausedBanner', 'ledgerPausedText'],
  ['vaultHoldNotice', 'vaultHoldText'],
  ['ledgerDegradedNotice', 'ledgerDegradedText']
];

/** Pick at most one site-wide status notice so red/amber banners can never appear at the same time. */
export function selectActiveSiteNotice({ chainDown = false, ledgerUi = null, chainDownText = null, holdReason = null } = {}) {
  if (chainDown) {
    return {
      id: 'chainDownNotice',
      text: ledgerUi?.ledgerPaused && ledgerUi?.message ? ledgerUi.message : chainDownText || ledgerUi?.message || null
    };
  }
  if (ledgerUi?.ledgerPaused) {
    return { id: 'ledgerPausedBanner', text: ledgerUi.message || null };
  }
  if (ledgerUi?.vaultHold) {
    return {
      id: 'vaultHoldNotice',
      text: holdReason || VAULT_HOLD_NOTICE_TEXT
    };
  }
  if (ledgerUi?.degraded) {
    return { id: 'ledgerDegradedNotice', text: ledgerUi.message || null };
  }
  return { id: null, text: null };
}

/** Site-wide notice row under the header. Single source of truth ensuring at most one status notice is visible. */
function renderSiteNotices() {
  const quoteHoldReason = state.batchQuotes?.find((x) => x && !x.valid && isAvailabilityHoldReason(x.code, x.reason))?.reason || null;
  const rawHoldReason =
    state.summary?.settlement?.reconcile?.reason ||
    state.summary?.settlement?.writer?.reason ||
    state.summary?.settlement?.error ||
    quoteHoldReason ||
    null;
  const rawChainDown = state.chainDownRolls || state.chainDownActions || state.summary?.settlement?.ledger?.reason || null;
  const active = selectActiveSiteNotice({
    chainDown: effectiveChainDown(),
    ledgerUi: state.ledgerUi,
    chainDownText: rawChainDown ? LEDGER_PAUSED_TEXT : null,
    holdReason: state.ledgerUi?.vaultHold ? VAULT_HOLD_NOTICE_TEXT : null
  });
  const detailText =
    active.id === 'vaultHoldNotice'
      ? rawHoldReason || (state.ledgerUi?.holdCode ? `Status: ${state.ledgerUi.holdCode}` : null)
      : active.id === 'chainDownNotice' || active.id === 'ledgerPausedBanner'
        ? rawChainDown || rawHoldReason || null
        : active.id === 'ledgerDegradedNotice'
          ? state.summary?.settlement?.ledger?.reason || null
          : null;
  for (const [bannerId, textId] of STATUS_NOTICES) {
    const el = document.getElementById(bannerId);
    if (!el) continue;
    const show = bannerId === active.id;
    if (show && active.text) {
      const textEl = document.getElementById(textId);
      if (textEl) textEl.textContent = active.text;
    }
    const cleanDetail = show && detailText && detailText !== active.text ? detailText : '';
    el.title = cleanDetail;
    const detailsEl = el.querySelector('.notice-details');
    if (detailsEl) {
      const detailsBody = detailsEl.querySelector('.notice-details-text');
      if (detailsBody) detailsBody.textContent = cleanDetail;
      detailsEl.classList.toggle('hidden', !cleanDetail);
      if (!cleanDetail) detailsEl.open = false;
    }
    el.classList.toggle('hidden', !show);
  }
  syncHeaderStatus();
}

function renderRollAvailability() {
  const local = localRollProblem();
  const quotes = state.batchQuotes;
  if (quotes) state.chainDownRolls = quotes.find((x) => x && x.code === 'chain_down')?.reason || null;
  renderSiteNotices();
  document.querySelectorAll('[data-roll-count]').forEach((btn) => {
    const n = Number(btn.getAttribute('data-roll-count'));
    const q = quotes?.find((x) => x.count === n);
    const isHold = Boolean(q && !q.valid && isAvailabilityHoldReason(q.code, q.reason));
    const ok = !local && q && (q.valid || isHold);
    btn.disabled = !ok;
    btn.title = ok
      ? isHold
        ? `${n} roll(s): chain/site temporarily down — you can still copy your prompt`
        : `${n} roll(s): bank can cover every win`
      : local || q?.reason || 'Checking bank…';
    btn.classList.toggle('active', n === state.rollCount);
    btn.setAttribute('aria-checked', n === state.rollCount ? 'true' : 'false');
  });
  const sel = quotes?.find((x) => x.count === state.rollCount);
  $('batchTotalWager').textContent = sel ? `${formatNum(sel.totalWagerPoa, 2)} POA` : '—';
  $('batchExposure').textContent = sel ? `${formatNum(sel.maxBankExposurePoa, 2)} POA` : '—';
  $('batchBankAvail').textContent = sel ? `${formatNum(sel.availableBankrollPoa, 2)} POA` : '—';

  let hardError = local;
  let downtimeMsg = null;
  if (!hardError && !quotes) {
    hardError = 'Checking bank…';
  } else if (!hardError && sel && !sel.valid) {
    if (isAvailabilityHoldReason(sel.code, sel.reason)) {
      downtimeMsg = downtimeInlineText(sel.code, sel.reason);
    } else {
      hardError = sel.reason || 'Unavailable';
    }
  } else if (!hardError && quotes && !quotes.some((q) => q.valid)) {
    const first = quotes[0];
    if (quotes.every((q) => isAvailabilityHoldReason(q.code, q.reason))) {
      downtimeMsg = downtimeInlineText(first?.code, first?.reason);
    } else {
      hardError = first?.reason || 'Unavailable';
    }
  } else if (!hardError && (state.ledgerPaused || effectiveChainDown() || state.ledgerUi?.vaultHold)) {
    downtimeMsg = downtimeInlineText(
      state.ledgerPaused ? 'LEDGER_UNAVAILABLE' : effectiveChainDown() ? 'chain_down' : state.ledgerUi?.holdCode || 'HOLD'
    );
  }

  const btn = $('btnCopyPrompt');
  btn.disabled = Boolean(hardError);
  btn.dataset.downtime = !hardError && downtimeMsg ? '1' : '';
  const iconBtn = document.getElementById('btnCopyPromptIcon');
  if (iconBtn) {
    iconBtn.disabled = btn.disabled;
    iconBtn.dataset.downtime = btn.dataset.downtime;
  }
  if (hardError) {
    setReason('promptBlockReason', hardError, !quotes && !local ? 'note' : 'error');
  } else if (downtimeMsg) {
    setReason('promptBlockReason', downtimeMsg, 'warn');
  } else {
    setReason('promptBlockReason', null);
  }
  const latestPrompt = rollPrompt();
  $('promptPreview').textContent = latestPrompt;
  const introPre = document.getElementById('advancedIntroPromptPreview');
  if (introPre) introPre.textContent = latestPrompt;
  const introCopyBtn = document.getElementById('btnIntroCopyPrompt');
  if (introCopyBtn) {
    introCopyBtn.disabled = btn.disabled;
    introCopyBtn.dataset.downtime = btn.dataset.downtime;
  }
  if (sel?.maxWagerForCountPoa) $('maxWagerHint').textContent = `Max: ${formatNum(sel.maxWagerForCountPoa, 2)}`;
}

async function fetchBatchQuotes() {
  const local = localRollProblem();
  if (local && local.startsWith('Wager')) {
    state.batchQuotes = null;
    renderRollAvailability();
    return;
  }
  try {
    const qs = new URLSearchParams({
      amountPoa: wagerValue(),
      targetBps: String(state.targetBps),
      direction: state.direction,
      clientSeed: seedValue(),
      address: state.playerAddress,
    });
    const res = await fetch(api(`/api/quote/batch?${qs}`));
    const data = await res.json();
    state.batchQuotes = Array.isArray(data.counts) ? data.counts : null;
  } catch {
    state.batchQuotes = BATCH_COUNTS.map((count) => ({
      count,
      valid: false,
      code: 'SERVER_UNREACHABLE',
      reason: 'Site is temporarily unreachable'
    }));
  }
  renderRollAvailability();
}

const ACTIONS = [
  { kind: 'stake', btn: 'btnSubmitDeposit', reason: 'stakeReason', label: 'Copy stake prompt' },
  { kind: 'extendLock', btn: 'btnExtendLock', reason: 'extendLockReason', label: 'Copy lock prompt' },
  { kind: 'withdraw', btn: 'btnSubmitWithdraw', reason: 'withdrawReason', label: 'Copy withdraw prompt' },
  { kind: 'claim', btn: 'btnCopyClaim', reason: 'claimReason', label: 'Copy claim prompt' },
  { kind: 'autoBet', btn: 'btnCopyAutoPrompt', reason: 'autoBetReason', label: 'Copy auto-bet' },
];

function syncLockGuardUI() {
  const stakeLock = Math.max(0, Math.min(1000, Math.floor(Number($('lockEpochsInput')?.value || 0))));
  const stakeWrap = $('confirmLongLockWrap');
  const stakeChk = $('confirmLongLock');
  if (stakeWrap && stakeChk) {
    const needStakeGuard = stakeLock > LONG_LOCK_CONFIRM_THRESHOLD;
    stakeWrap.classList.toggle('hidden', !needStakeGuard);
    if (!needStakeGuard) stakeChk.checked = false;
    const lbl = $('confirmLongLockLabel');
    if (lbl && needStakeGuard) {
      lbl.textContent = `Confirm ${stakeLock.toLocaleString()}-epoch lock (${shortLockDuration(stakeLock)}, ${previewLockMultiplier(stakeLock)}x). Early exit slashes ${previewEarlySlashPercent(stakeLock)}% to pool.`;
    }
  }
  const extLock = Math.max(1, Math.min(1000, Math.floor(Number($('extendLockInput')?.value || 250))));
  const extWrap = $('confirmLongExtendWrap');
  const extChk = $('confirmLongExtend');
  if (extWrap && extChk) {
    const needExtGuard = extLock > LONG_LOCK_CONFIRM_THRESHOLD;
    extWrap.classList.toggle('hidden', !needExtGuard);
    if (!needExtGuard) extChk.checked = false;
    const lbl = $('confirmLongExtendLabel');
    if (lbl && needExtGuard) {
      lbl.textContent = `Confirm extending lock to ${extLock.toLocaleString()} epochs (${shortLockDuration(extLock)}, ${previewLockMultiplier(extLock)}x). Early exit slashes ${previewEarlySlashPercent(extLock)}%.`;
    }
  }
  const pos = state.summary?.userPosition;
  const isLocked = Boolean(pos?.hasPosition && pos?.isLocked);
  const forceWrap = $('forceEarlyExitWrap');
  const forceChk = $('forceEarlyExit');
  if (forceWrap && forceChk) {
    forceWrap.classList.toggle('hidden', !isLocked);
    if (!isLocked) forceChk.checked = false;
    const lbl = $('forceEarlyExitLabel');
    if (lbl && isLocked) {
      lbl.textContent = `Early exit (opt-in): locked to E${pos.lockUntilEpoch}. Pay ${pos.earlyUnlockSlashPercent}% slash to pool to withdraw now.`;
    }
  }
}

function renderExtendLockQuote() {
  const extLock = Math.max(1, Math.min(1000, Math.floor(Number($('extendLockInput')?.value || 250))));
  const prev = $('extendLockPreview');
  if (prev) prev.textContent = `${extLock.toLocaleString()} ep (${shortLockDuration(extLock)}) = ${previewLockMultiplier(extLock)}x`;
  document.querySelectorAll('[data-set-extend-lock]').forEach((b) => b.classList.toggle('active', Number(b.getAttribute('data-set-extend-lock')) === extLock));
  const eq = state.actionQuotes?.extendLock;
  const pos = state.summary?.userPosition;
  if ($('extendCurrentLock')) {
    if (!state.playerAddress) $('extendCurrentLock').textContent = 'Enter address';
    else if (!pos?.hasPosition) $('extendCurrentLock').textContent = 'No LP stake';
    else if (pos.isLocked) $('extendCurrentLock').textContent = `Locked to E${pos.lockUntilEpoch} (${pos.lockRemainingEpochs} left)`;
    else $('extendCurrentLock').textContent = `Unlocked (${pos.epochsHeld || 0} ep held)`;
  }
  if ($('extendTargetEpoch')) $('extendTargetEpoch').textContent = eq?.targetLockUntilEpoch ? `E${eq.targetLockUntilEpoch} (${shortLockDuration(extLock)})` : '--';
  if ($('extendMultiplierDelta')) {
    $('extendMultiplierDelta').textContent = eq?.previousConvictionMultiplier
      ? `${eq.previousConvictionMultiplier} → ${eq.projectedConvictionMultiplier}`
      : `${previewLockMultiplier(extLock)}x`;
  }
  if ($('extendVipTier')) {
    $('extendVipTier').textContent = eq?.unlockedVipTier
      ? `${eq.unlockedVipTier.name} (${eq.unlockedVipTier.houseEdgePercent}%)`
      : '--';
  }
}

function renderActionAvailability() {
  syncLockGuardUI();
  renderExtendLockQuote();
  const q = state.actionQuotes;
  if (q) state.chainDownActions = ACTIONS.map((a) => q[a.kind]).find((x) => x && x.code === 'chain_down')?.reason || null;
  renderSiteNotices();
  for (const a of ACTIONS) {
    const aq = q?.[a.kind];
    let hardError = localActionProblem(a.kind);
    let downtimeMsg = null;
    if (!hardError && !q) {
      hardError = 'Checking…';
    } else if (!hardError && q.addressError) {
      hardError = q.addressError;
    } else if (!hardError && !aq?.valid) {
      if (aq && isAvailabilityHoldReason(aq.code, aq.reason)) {
        downtimeMsg = downtimeInlineText(aq.code, aq.reason);
      } else {
        hardError = aq?.reason || 'Unavailable';
      }
    } else if (!hardError && (state.ledgerPaused || effectiveChainDown() || state.ledgerUi?.vaultHold)) {
      downtimeMsg = downtimeInlineText(
        state.ledgerPaused ? 'LEDGER_UNAVAILABLE' : effectiveChainDown() ? 'chain_down' : state.ledgerUi?.holdCode || 'HOLD'
      );
    }
    const btn = $(a.btn);
    if (!btn) continue;
    btn.disabled = Boolean(hardError);
    btn.dataset.prompt = hardError ? '' : actionPrompt(a.kind);
    btn.dataset.downtime = !hardError && downtimeMsg ? '1' : '';
    if (hardError) {
      setReason(a.reason, hardError, !q && !localActionProblem(a.kind) ? 'note' : 'error');
    } else if (downtimeMsg) {
      setReason(a.reason, downtimeMsg, 'warn');
    } else if (aq?.needsPositionCheck) {
      setReason(a.reason, 'Add your address above, or let your agent check.', 'note');
    } else {
      setReason(a.reason, null);
    }
  }
}

async function fetchActionQuotes() {
  try {
    const forceEarly = Boolean($('forceEarlyExit')?.checked && state.summary?.userPosition?.isLocked);
    const rawAddr = String($('playerAddressInput').value || '').trim();
    const rawRef = String($('referrerInput').value || '').trim();
    const qs = new URLSearchParams({
      address: state.playerAddress || (looksLikeDomainHandle(rawAddr) ? '' : rawAddr),
      depositPoa: String($('depositAmountInput').value || ''),
      lockEpochs: String($('lockEpochsInput').value || 0),
      extendLockEpochs: String($('extendLockInput')?.value || 250),
      referrer: state.referrerAddress || (looksLikeDomainHandle(rawRef) ? '' : rawRef),
      withdrawBps: String(state.withdrawBps),
      forceEarly: forceEarly ? '1' : '0',
      amountPoa: wagerValue(),
      targetBps: String(state.targetBps),
      direction: state.direction,
      strategy: $('autoStrategySelect').value || 'flat',
      autoRolls: String($('autoRollsInput').value || 5),
      clientSeed: seedValue(),
    });
    const res = await fetch(api(`/api/quote/actions?${qs}`));
    state.actionQuotes = await res.json();
  } catch {
    const down = { valid: false, code: 'SERVER_UNREACHABLE', reason: 'Site is temporarily unreachable' };
    state.actionQuotes = { stake: down, extendLock: down, withdraw: down, claim: down, autoBet: down };
  }
  renderActionAvailability();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

const copyFlashTimers = new WeakMap();
function flashCopied(btn, labelEl, label, copiedText = 'Copied ✓') {
  const target = labelEl || btn;
  const prevTimer = copyFlashTimers.get(btn);
  if (prevTimer) clearTimeout(prevTimer);
  target.textContent = copiedText;
  btn.dataset.state = 'copied';
  const timer = setTimeout(() => {
    target.textContent = label;
    delete btn.dataset.state;
    copyFlashTimers.delete(btn);
  }, 2200);
  copyFlashTimers.set(btn, timer);
}

// ─── Slider, quotes, state ──────────────────────────────────────────────────

function updateSliderVisuals() {
  const pct = (state.targetBps / 100).toFixed(2);
  const track = $('sliderTrackVisual');
  const win = 'rgba(16, 185, 129, 0.88)';
  const lose = 'rgba(244, 63, 94, 0.78)';
  track.style.background =
    state.direction === 'under'
      ? `linear-gradient(90deg, ${win} 0%, ${win} ${pct}%, ${lose} ${pct}%, ${lose} 100%)`
      : `linear-gradient(90deg, ${lose} 0%, ${lose} ${pct}%, ${win} ${pct}%, ${win} 100%)`;
  $('directionText').textContent = state.direction === 'under' ? 'Roll Under' : 'Roll Over';
  $('thresholdBadge').textContent = `ROLL ${state.direction === 'under' ? 'UNDER' : 'OVER'} ${pct}`;
  const winBps = state.direction === 'under' ? state.targetBps : 9999 - state.targetBps;
  $('targetInput').value = pct;
  $('winChanceInput').value = (winBps / 100).toFixed(2);
  $('diceSlider').value = String(state.targetBps);
  updateOfflineCommandPreview();
}

function updateOfflineCommandPreview() {
  const bankAddr = state.summary?.bankAddress || (state.summary?.settlement?.readOnly ? '(bank offline)' : 'poa1...');
  $('bannerBankAddr').textContent = bankAddr;
  const clientSeed = seedValue().replace(/[^a-zA-Z0-9._-]/g, '') || 'client-seed-1';
  const memo = `DICE1:BET:${state.direction}:${state.targetBps}:${clientSeed}`;
  $('lastSignedMemoText').textContent = memo;
  $('liveOfflineCommand').textContent = `node poa.mjs send --node https://minepoa.com --wallet ~/.poa --to ${bankAddr} --amount ${wagerValue() || '1.000000'} --memo "${memo}"`;
}

async function fetchState() {
  try {
    const res = await fetch(api(`/api/state?address=${encodeURIComponent(state.playerAddress)}`));
    const data = await res.json();
    if (data && data.bankroll) applyStateSnapshot(data);
  } catch {
    const label = document.getElementById('sseStatusText');
    if (label && !state.sseConnected) label.textContent = 'OFFLINE';
  }
}

function setStatus(text, st) {
  $('sseStatusText').textContent = text;
  $('sseStatusBadge').dataset.state = st;
}

/** "Average play: 52 s (last 20 plays)" from /api/state playTime (server-side timings, most recent completed plays). */
export function avgPlayText(pt) {
  if (!pt || typeof pt.avgPlaySeconds !== 'number' || !Number.isFinite(pt.avgPlaySeconds) || !(pt.plays > 0)) return 'Average play: — (no timed plays yet)';
  const secs = pt.avgPlaySeconds >= 10 ? Math.round(pt.avgPlaySeconds) : Math.round(pt.avgPlaySeconds * 10) / 10;
  return `Average play: ${secs} s (last ${pt.plays === 1 ? 'play' : `${pt.plays} plays`})`;
}

function renderAvgPlayTime(pt) {
  const el = document.getElementById('avgPlayTime');
  if (!el || pt === undefined) return;
  el.textContent = avgPlayText(pt);
  if (!el.dataset.baseTitle) el.dataset.baseTitle = el.title || '';
  const omitted = Number(pt?.backlogExcluded || 0);
  if (omitted > 0) {
    const hours = pt?.maxPlaySeconds ? Math.round(pt.maxPlaySeconds / 3600) : 24;
    el.title = `${el.dataset.baseTitle} (${omitted} backlog catch-up ${omitted === 1 ? 'play' : 'plays'} over ${hours} h omitted from rolling average; still included in all-time stats.)`.trim();
  } else if (el.dataset.baseTitle) {
    el.title = el.dataset.baseTitle;
  }
}

function applyStateSnapshot(data) {
  state.summary = data;
  const navPoa = data?.bankroll?.bankNavPoa ?? data?.ledgerUi?.navPoa ?? null;
  state.ledgerUi = data?.ledgerUi || ledgerUiState({
    probeStatus: data?.settlement?.ledger?.status ?? null,
    trading: data?.settlement?.trading ?? null,
    chainOk: data?.chain ? data.chain.ok : null,
    navPoa,
    hasChain: Boolean(data?.chain || data?.settlement),
    reconcileStatus: data?.settlement?.reconcile?.status ?? null,
    checks: data?.settlement?.ledger?.checks ?? null
  });
  state.ledgerPaused = Boolean(state.ledgerUi.ledgerPaused);
  renderRollAvailability();
  renderActionAvailability();
  const b = data.bankroll;
  if (b) {
    $('topBankNav').textContent = `${formatNum(state.ledgerUi.navPoa ?? b.bankNavPoa, 4)} POA`;
    $('topBankAvail').textContent = `${formatNum(b.availableBankrollPoa, 4)} POA`;
    $('topKellyMax').textContent = `Kelly ${formatNum(b.kellyMaxProfitPoa, 2)} POA`;
  }
  renderAvgPlayTime(data.playTime);
  if (data.stats) {
    const totalBets = Number(data.stats.totalBetsCount || 0);
    $('statTotalBets').textContent = totalBets.toLocaleString('en-US');
    const pendingFromMap = Number(data.stats.pendingBetsCount || 0);
    const pendingFromCounts =
      Number(data.settlement?.inbound?.SEEN || 0) + Number(data.settlement?.inbound?.BROADCAST || 0);
    const pendingIn = Math.max(
      pendingFromMap,
      pendingFromCounts,
      Array.isArray(data.settlement?.openInbound) ? data.settlement.openInbound.length : 0
    );
    $('statHouseNet').textContent = pendingIn > 0
      ? `House ${formatNum(data.stats.netHouseProfitPoa, 4)} POA · ${pendingIn} pending`
      : `House ${formatNum(data.stats.netHouseProfitPoa, 4)} POA`;
    if (data.stats.latestPlayerAddress) state.liveKeysSeen.add(data.stats.latestPlayerAddress);
  }
  if (data.liveActivity) {
    state.latestInboundBet = data.liveActivity.latestInbound || null;
    if (state.latestInboundBet?.address) state.liveKeysSeen.add(state.latestInboundBet.address);
    if (data.liveActivity.latestBet) upsertBet(data.liveActivity.latestBet);
  }
  const chain = data.chain;
  $('topBankChain').textContent = chain ? (chain.bank?.balance ? `Chain ${chain.bank.balance} POA` : 'Chain offline') : 'Local';
  if (chain?.dev?.balance) {
    $('topDevChain').textContent = `Chain ${chain.dev.balance} POA`;
    $('topDevChain').title = `Live minepoa.com balance of ${chain.dev.address}.`;
  } else {
    $('topDevChain').textContent = chain ? 'Chain offline' : 'Local';
  }
  if (state.playerAddress) {
    const balText = chain?.player?.spendable != null ? `Spendable ${chain.player.spendable} POA` : chain && !chain.ok ? 'Balance unavailable' : 'Local ledger';
    $('chainBalanceText').textContent = balText;
    $('bankerBalanceText').textContent = balText;
  } else {
    $('chainBalanceText').textContent = 'Optional.';
    $('bankerBalanceText').textContent = 'Optional.';
  }
  syncHeaderStatus();

  if (data.domains) {
    if (data.domains.origin) state.domainsOrigin = data.domains.origin;
    state.domainsEnabled = Boolean(data.domains.enabled);
    ingestDomainServices(data.domains.services);
  }
  if (data.devReserve) {
    $('topDevAccrued').textContent = `${formatNum(data.devReserve.accruedUnpaidPoa, 6)} POA`;
  }
  renderServiceDomainSlots();
  renderEcosystemServices(state.summary?.networkServices || state.summary?.settlement?.ledger?.services || null);
  if (data.incentives) {
    $('incentivePoolBalText').textContent = `${formatNum(data.incentives.poolBalancePoa, 6)} POA`;
    $('currentEpochText').textContent = `E${data.currentEpoch}`;
  }
  const h = data.provablyFair?.serverSeedHash;
  if (h) {
    $('seedHashShort').textContent = `${h.slice(0, 10)}...${h.slice(-8)}`;
    $('seedHashShort').title = `Committed Server Seed SHA-256: ${h}`;
    if (!$('verifyServerSeedHash').value) $('verifyServerSeedHash').value = h;
  }
  if (Array.isArray(data.stakersLeaderboard)) {
    state.stakers = data.stakersLeaderboard;
    renderStakersTable();
  }
  renderUserLpPosition(data.userPosition);
  if (Array.isArray(data.recentBets)) {
    for (const bet of data.recentBets) if (bet?.address) state.liveKeysSeen.add(bet.address);
    const prevTop = state.recentBets[0]?.betTxid || null;
    mergeBets(data.recentBets);
    const nextTop = state.recentBets[0]?.betTxid || null;
    renderBetsSoon();
    if (state.watchLiveOpen && nextTop && nextTop !== prevTop && !state.watchLiveSelectedTxid) {
      renderWatchLive({ animate: true });
    }
  }
  renderKeysAndBanner();
  if (state.watchLiveOpen) renderWatchLive({ animate: false });
  chatFeed?.setSnapshot(data.recentChat);
  updateOfflineCommandPreview();
  renderInputDomainHints();
  queueDomainLookup(collectVisibleAddresses(data));
}

async function fetchBetQuote() {
  const amountPoa = AMOUNT_RE.test(wagerValue()) ? wagerValue() : '1.000000';
  try {
    const qs = new URLSearchParams({ amountPoa, targetBps: String(state.targetBps), direction: state.direction, address: state.playerAddress });
    const q = await (await fetch(api(`/api/quote/bet?${qs}`))).json();
    state.lastBetQuote = q;
    if (q.multiplierDisplay) {
      $('multiplierDisplay').textContent = q.multiplierDisplay;
      $('profitOnWinDisplay').textContent = `+${formatNum(q.profitOnWinPoa, 6)} POA`;
      $('edgeHintBadge').textContent = `${q.houseEdgePercent}% Edge`;
      $('walletVipBadge').textContent = `${q.vipTierName} (${q.houseEdgePercent}% Edge)`;
      $('payoutPreviewText').textContent = `Payout ${formatNum(q.payoutOnWinPoa, 4)} POA · dev ${q.devReserveFeePoa}`;
    } else {
      $('multiplierDisplay').textContent = '—';
      $('profitOnWinDisplay').textContent = '—';
    }
  } catch {
    $('payoutPreviewText').textContent = 'Quote unavailable.';
  }
}

async function fetchDepositQuote() {
  const lockEpochs = Math.max(0, Math.min(1000, Math.floor(Number($('lockEpochsInput').value || 0))));
  $('convictionBoostPreview').textContent = `${lockEpochs.toLocaleString()} ep (${shortLockDuration(lockEpochs)}) = ${previewLockMultiplier(lockEpochs)}x`;
  document.querySelectorAll('[data-set-lock]').forEach((b) => b.classList.toggle('active', Number(b.getAttribute('data-set-lock')) === lockEpochs));
  const refHint = $('referrerRateHint');
  if (refHint) refHint.textContent = lockEpochs >= 250 ? '+15% long-lock bonus' : '+10% (+15% ≥250 ep)';
  const slashEl = $('quoteSlashPolicy');
  if (slashEl) {
    slashEl.textContent = lockEpochs > 0 ? `${previewEarlySlashPercent(lockEpochs)}% → pool` : '0% after 1 ep (0.10% <1 ep)';
  }
  const amountPoa = String($('depositAmountInput').value || '');
  if (!AMOUNT_RE.test(amountPoa)) return;
  try {
    const qs = new URLSearchParams({ amountPoa, lockEpochs: String(lockEpochs), address: state.playerAddress });
    const q = await (await fetch(api(`/api/quote/deposit?${qs}`))).json();
    if (!q.valid) return;
    $('quoteSharesMinted').textContent = formatBigIntStr(q.sharesMinted);
    $('quoteBankPercent').textContent = `${q.shareOfLpPoolPercent}%`;
    $('quoteVipUnlocked').textContent = `${q.unlockedVipTier.name} (${q.unlockedVipTier.houseEdgePercent}%)`;
    if (slashEl) {
      slashEl.textContent = q.projectedLockRemainingEpochs > 0
        ? `${q.earlyUnlockSlashPercent}% → pool`
        : '0% after 1 ep (0.10% <1 ep)';
    }
    $('depositProjectionsBody').innerHTML = (q.projections || [])
      .map((p) => `<tr><td>+${p.bankrollGrowthPercent}%</td><td class="highlight-cyan">${formatNum(p.projectedPositionValuePoa, 4)} POA</td><td class="highlight-emerald">+${formatNum(p.projectedNetProfitPoa, 4)} POA</td></tr>`)
      .join('');
  } catch {
    // offline
  }
}

async function fetchWithdrawQuote() {
  if (!state.playerAddress) return;
  try {
    const forceEarly = Boolean($('forceEarlyExit')?.checked && state.summary?.userPosition?.isLocked);
    const qs = new URLSearchParams({
      address: state.playerAddress,
      mode: state.withdrawBps === 10000 ? 'ALL' : 'BPS',
      bpsToRedeem: String(state.withdrawBps),
      forceEarly: forceEarly ? '1' : '0'
    });
    const q = await (await fetch(api(`/api/quote/withdraw?${qs}`))).json();
    if (!q.valid) {
      $('withdrawQuoteShares').textContent = q.isLocked ? `Locked to E${q.lockUntilEpoch}` : '0';
      if ($('withdrawQuoteFeeLabel')) $('withdrawQuoteFeeLabel').textContent = q.isLocked ? 'Early slash' : 'Exit fee';
      $('withdrawQuoteFee').textContent = q.isLocked ? `${q.earlyUnlockSlashPercent}% → pool` : '0.000000 POA';
      $('withdrawQuoteGross').textContent = state.summary?.userPosition?.currentValuePoa ? `${formatNum(state.summary.userPosition.currentValuePoa, 6)} POA` : '0.000000 POA';
      $('withdrawQuoteNet').textContent = q.isLocked ? 'Opt in to preview' : '0.000000 POA';
      $('withdrawQuoteStatus').textContent = q.isLocked ? 'LOCKED' : 'UNAVAILABLE';
      return;
    }
    $('withdrawQuoteShares').textContent = formatBigIntStr(q.sharesRedeemed);
    $('withdrawQuoteGross').textContent = `${formatNum(q.grossValuePoa, 6)} POA`;
    if (q.forcedEarlyExit) {
      if ($('withdrawQuoteFeeLabel')) $('withdrawQuoteFeeLabel').textContent = 'Early slash';
      $('withdrawQuoteFee').textContent = `${formatNum(q.earlyUnlockSlashPoa, 6)} POA (${q.earlyUnlockSlashPercent}%)`;
    } else {
      if ($('withdrawQuoteFeeLabel')) $('withdrawQuoteFeeLabel').textContent = 'Exit fee';
      $('withdrawQuoteFee').textContent = `${formatNum(q.earlyExitFeePoa, 6)} POA (${q.earlyExitFeeBps} bps)`;
    }
    $('withdrawQuoteNet').textContent = `${formatNum(q.netPayoutPoa, 6)} POA`;
    $('withdrawQuoteStatus').textContent = q.forcedEarlyExit ? (q.instant ? 'SLASHED · INSTANT' : 'SLASHED · QUEUED') : q.instant ? 'INSTANT' : 'QUEUED';
  } catch {
    // offline
  }
}

async function refreshQuotes() {
  await Promise.all([fetchBetQuote(), fetchBatchQuotes(), fetchActionQuotes(), fetchDepositQuote(), fetchWithdrawQuote()]);
}
const refreshQuotesSoon = debounce(refreshQuotes, 200);

// ─── Rendering ──────────────────────────────────────────────────────────────

function renderUserLpPosition(pos) {
  if (!pos || !pos.hasPosition) {
    $('userSharePct').textContent = '0.0000%';
    $('userRedeemablePoa').textContent = '0.000000 POA';
    $('userNetPnlPoa').textContent = '0.000000 POA';
    $('userConvictionBadge').textContent = 'Conviction: 1.00x';
    return;
  }
  $('userSharePct').textContent = `${pos.shareOfLpPoolPercent}%`;
  $('userRedeemablePoa').textContent = `${formatNum(pos.currentValuePoa, 6)} POA`;
  const pnl = Number(pos.netPnlPoa || 0);
  $('userNetPnlPoa').textContent = `${pnl >= 0 ? '+' : ''}${formatNum(pos.netPnlPoa, 6)} POA`;
  $('userConvictionBadge').textContent = pos.isLocked
    ? `Conviction: ${pos.convictionMultiplier} (${pos.vipTier?.tierName || 'Standard'}) · Locked to E${pos.lockUntilEpoch}`
    : `Conviction: ${pos.convictionMultiplier} (${pos.vipTier?.tierName || 'Standard'})`;
}

function renderStakersTable() {
  $('stakersCountBadge').textContent = `${state.stakers.length} Staker${state.stakers.length === 1 ? '' : 's'}`;
  const tbody = $('stakersTableBody');
  if (state.stakers.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4">No stakers yet.</td></tr>';
    return;
  }
  tbody.innerHTML = state.stakers
    .map((s) => `<tr><td title="${escapeHtml(s.address)}">${renderPoaIdHtml(s.address, { size: 'xs' })}${s.address === state.playerAddress ? ' <span class="badge badge-cyan">YOU</span>' : ''}</td><td class="highlight-cyan"><strong>${escapeHtml(s.shareOfLpPoolPercent)}%</strong></td><td class="highlight-emerald">${formatNum(s.currentValuePoa, 4)} POA</td><td>${escapeHtml(s.convictionMultiplier)} &bull; ${escapeHtml(s.vipTier?.tierName || 'Standard')}</td></tr>`)
    .join('');
}

function mergeBets(bets) {
  for (const bet of [...bets].reverse()) upsertBet(bet);
  state.recentBets.sort((a, b) => (b.ts || 0) - (a.ts || 0) || 0);
  if (state.recentBets.length > 200) state.recentBets.length = 200;
}

function upsertBet(bet) {
  if (!bet || !bet.betTxid) return;
  if (bet.address) {
    state.liveKeysSeen.add(bet.address);
    queueDomainLookup([bet.address]);
  }
  if (state.latestInboundBet?.txid === bet.betTxid) state.latestInboundBet = null;
  const idx = state.recentBets.findIndex((b) => b.betTxid === bet.betTxid);
  if (idx === -1) state.recentBets.unshift(bet);
  else state.recentBets[idx] = { ...state.recentBets[idx], ...bet };
}

const LIVE_FACE_CLASSES = ['show-1', 'show-2', 'show-3', 'show-4', 'show-5', 'show-6'];
let liveSpinTimer = null;
let liveScrambleTimer = null;
let liveClockTimer = null;
let liveLastFocus = null;

function stopLiveDiceTimers() {
  clearTimeout(liveSpinTimer);
  liveSpinTimer = null;
  clearInterval(liveScrambleTimer);
  liveScrambleTimer = null;
}

function liveExplorerBase() {
  const explicit = state.summary?.liveActivity?.explorerBaseUrl;
  if (explicit) return explicit;
  const node = String(state.summary?.chain?.node || 'https://minepoa.com').replace(/\/+$/, '');
  return `${node}/api/explorer/tx/`;
}

function formatRelativeTs(tsSec) {
  const n = Number(tsSec);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - (n > 1e12 ? Math.floor(n / 1000) : Math.floor(n)));
  if (diff < 3) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function liveStatsSnapshot() {
  const st = state.summary?.stats || {};
  const serverKeys = Number(st.uniqueKeysPlayed ?? st.keysPlayed ?? 0);
  const keysPlayed = Math.max(Number.isFinite(serverKeys) ? serverKeys : 0, state.liveKeysSeen.size);
  const settledKeys = Number(st.uniqueKeysSettled ?? serverKeys ?? 0);
  const pendingKeys = Math.max(0, Number(st.pendingKeysCount || 0));
  const totalBets = Math.max(Number(st.totalBetsCount || 0), state.recentBets.length);
  const pendingBets = Math.max(
    Number(st.pendingBetsCount || 0),
    Number(state.summary?.settlement?.inbound?.SEEN || 0) + Number(state.summary?.settlement?.inbound?.BROADCAST || 0)
  );
  return {
    keysPlayed,
    settledKeys: Number.isFinite(settledKeys) ? settledKeys : keysPlayed,
    pendingKeys,
    totalBets,
    pendingBets,
    latestAddr: state.latestInboundBet?.address || state.recentBets[0]?.address || st.latestPlayerAddress || null
  };
}

function renderKeysAndBanner() {
  const info = liveStatsSnapshot();
  const keysLabel = `${info.keysPlayed.toLocaleString('en-US')} ${info.keysPlayed === 1 ? 'key' : 'keys'} played`;
  const rollsLabel = `${info.totalBets.toLocaleString('en-US')} ${info.totalBets === 1 ? 'roll' : 'rolls'}`;
  $('statKeysPlayed').textContent = info.keysPlayed.toLocaleString('en-US');
  if (info.pendingKeys > 0) {
    $('statKeysSub').textContent = `${info.settledKeys.toLocaleString('en-US')} settled · ${info.pendingKeys} new pending`;
  } else if (info.latestAddr) {
    $('statKeysSub').innerHTML = `Latest ${renderPoaIdHtml(info.latestAddr, { size: 'xs', compact: true })}`;
    $('statKeysSub').title = `Latest player key: ${info.latestAddr}`;
  } else {
    $('statKeysSub').textContent = 'Unique keys';
  }
  $('bannerKeysPlayed').textContent = keysLabel;
  $('bannerRollsCount').textContent = rollsLabel;
  const ticker = $('watchLiveTicker');
  const latest = state.recentBets.find((b) => b && b.rollDisplay);
  const inbound = state.latestInboundBet;
  if (inbound && (!latest || Number(inbound.ts || 0) >= Number(latest.ts || 0))) {
    const dir = inbound.direction ? ` · ${inbound.direction} ${(Number(inbound.targetBps || 0) / 100).toFixed(2)}` : '';
    const amt = inbound.amountPoa ? `${formatNum(inbound.amountPoa, 2)} POA` : '';
    ticker.innerHTML = `Incoming ${escapeHtml(inbound.status || 'TX')}: ${renderPoaIdHtml(inbound.address, { size: 'xs', compact: true })} ${escapeHtml(amt + dir)}`.trim();
  } else if (latest) {
    const verdict = latest.won ? `WIN +${formatNum(latest.payoutPoa, 4)} POA` : `LOSS (${formatNum(latest.wagerPoa, 2)} POA)`;
    ticker.innerHTML = `Latest roll ${escapeHtml(latest.rollDisplay)} · ${escapeHtml(verdict)} · ${renderPoaIdHtml(latest.address, { size: 'xs', compact: true })}`;
  } else {
    ticker.textContent = 'Watch rolls and txs live.';
  }
}

function updateLiveMeter(direction, targetBps, rollBps) {
  const winZone = $('liveMeterWinZone');
  const pin = $('liveMeterPin');
  const label = $('liveMeterTargetLabel');
  const hasTarget = (direction === 'under' || direction === 'over') && Number.isFinite(Number(targetBps));
  if (!hasTarget) {
    winZone.style.left = '0%';
    winZone.style.width = '0%';
    label.textContent = 'Provably fair 00.00 – 99.99';
  } else {
    const pct = Math.min(99, Math.max(1, Number(targetBps) / 100));
    if (direction === 'under') {
      winZone.style.left = '0%';
      winZone.style.width = `${pct}%`;
      label.textContent = `Roll under ${pct.toFixed(2)}`;
    } else {
      winZone.style.left = `${pct}%`;
      winZone.style.width = `${100 - pct}%`;
      label.textContent = `Roll over ${pct.toFixed(2)}`;
    }
  }
  if (typeof rollBps === 'number' && Number.isFinite(rollBps)) {
    pin.style.left = `${Math.min(99, Math.max(1, rollBps / 100))}%`;
    pin.classList.remove('hidden');
  } else {
    pin.classList.add('hidden');
  }
}

function paintLiveSettledFinal(bet) {
  const hero = $('liveHeroPanel');
  const cube = $('liveDiceCube');
  const rollEl = $('liveRollValue');
  const verdict = $('liveVerdictPill');
  const faceIdx = typeof bet.rollBps === 'number' ? Math.abs(bet.rollBps) % 6 : 0;
  cube.classList.remove('is-idle', 'is-spinning', ...LIVE_FACE_CLASSES);
  cube.classList.add(LIVE_FACE_CLASSES[faceIdx], 'is-landed');
  hero.dataset.outcome = bet.won ? 'win' : 'loss';
  rollEl.textContent = bet.rollDisplay || '--.--';
  const mult = bet.multiplierDisplay ? ` · ${bet.multiplierDisplay}` : '';
  const cond = bet.direction ? ` · ${bet.direction.toUpperCase()} ${bet.targetDisplay || (Number(bet.targetBps || 0) / 100).toFixed(2)}` : '';
  verdict.textContent = bet.won ? `WIN${mult}` : `LOSS${cond}`;
  updateLiveMeter(bet.direction, bet.targetBps, typeof bet.rollBps === 'number' ? bet.rollBps : null);
}

function triggerLiveDiceSpin(bet) {
  stopLiveDiceTimers();
  const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    paintLiveSettledFinal(bet);
    return;
  }
  const hero = $('liveHeroPanel');
  const cube = $('liveDiceCube');
  const rollEl = $('liveRollValue');
  const verdict = $('liveVerdictPill');
  hero.dataset.outcome = 'rolling';
  verdict.textContent = 'ROLLING…';
  cube.classList.remove('is-idle', 'is-landed', ...LIVE_FACE_CLASSES);
  void cube.offsetWidth;
  cube.classList.add('is-spinning');
  updateLiveMeter(bet.direction, bet.targetBps, null);
  liveScrambleTimer = setInterval(() => {
    const r = Math.floor(Math.random() * 10000);
    rollEl.textContent = (r / 100).toFixed(2).padStart(5, '0');
  }, 55);
  liveSpinTimer = setTimeout(() => {
    stopLiveDiceTimers();
    paintLiveSettledFinal(bet);
  }, 720);
}

function setLiveTxHash(txid, explicitUrl = null) {
  const link = $('liveTxLink');
  const copyBtn = $('btnLiveCopyTx');
  if (txid) {
    link.textContent = txid;
    link.href = explicitUrl || `${liveExplorerBase()}${encodeURIComponent(txid)}`;
    link.dataset.txid = txid;
    link.classList.remove('is-disabled');
    copyBtn.classList.remove('hidden');
  } else {
    link.textContent = 'Waiting for next tx…';
    link.href = 'https://minepoa.com';
    delete link.dataset.txid;
    link.classList.add('is-disabled');
    copyBtn.classList.add('hidden');
  }
}

function renderWatchLive({ animate = false } = {}) {
  const info = liveStatsSnapshot();
  $('liveKeysPlayed').textContent = info.keysPlayed.toLocaleString('en-US');
  $('liveRollsCount').textContent = info.totalBets.toLocaleString('en-US');
  $('livePendingCount').textContent = info.pendingBets.toLocaleString('en-US');
  $('livePendingWrap').classList.toggle('hidden', info.pendingBets <= 0);
  const srcChip = document.getElementById('sseStatusBadge');
  const srcText = document.getElementById('sseStatusText');
  if (srcChip) $('liveConnChip').dataset.state = srcChip.dataset.state || 'connecting';
  if (srcText) $('liveConnText').textContent = srcText.textContent || 'CONNECTING';

  const settledList = state.recentBets.filter((b) => b && b.betTxid && b.rollDisplay);
  const selected = state.watchLiveSelectedTxid
    ? settledList.find((b) => b.betTxid === state.watchLiveSelectedTxid) || null
    : null;
  const latest = settledList[0] || null;
  const inbound = !selected ? state.latestInboundBet : null;
  const showInbound = Boolean(inbound && (!latest || Number(inbound.ts || 0) >= Number(latest.ts || 0)));

  const statusBadge = $('liveTxStatus');
  const payoutLink = $('livePayoutTxLink');
  payoutLink.classList.add('hidden');

  if (showInbound) {
    stopLiveDiceTimers();
    $('liveHeroPanel').dataset.outcome = 'rolling';
    const cube = $('liveDiceCube');
    cube.classList.remove('is-idle', 'is-landed', ...LIVE_FACE_CLASSES);
    cube.classList.add('is-spinning');
    $('liveVerdictPill').textContent = inbound.status === 'SEEN' ? 'CONFIRMING ON LEDGER…' : 'INCOMING ROLL…';
    $('liveRollValue').textContent = '••.••';
    updateLiveMeter(inbound.direction, inbound.targetBps, null);
    statusBadge.textContent = inbound.status || 'PENDING';
    statusBadge.className = 'badge badge-cyan';
    $('liveTxTime').textContent = formatRelativeTs(inbound.ts);
    setLiveTxHash(inbound.txid, inbound.explorer);
    $('liveTxPlayer').innerHTML = renderPoaIdHtml(inbound.address, { size: 'sm' });
    $('liveTxPlayer').title = inbound.address || '';
    $('liveTxTarget').textContent = inbound.direction && inbound.targetBps != null
      ? `${inbound.direction === 'under' ? 'Under' : 'Over'} ${(Number(inbound.targetBps) / 100).toFixed(2)}`
      : 'Pending memo';
    $('liveTxWager').textContent = inbound.amountPoa ? `${formatNum(inbound.amountPoa, 4)} POA` : '—';
    $('liveTxPayout').textContent = 'Awaiting roll…';
    $('liveTxPayout').className = '';
  } else if (selected || latest) {
    const bet = selected || latest;
    const isFresh = bet.betTxid !== state.lastAnimatedBetTxid;
    state.lastAnimatedBetTxid = bet.betTxid;
    if (animate && isFresh) triggerLiveDiceSpin(bet);
    else if (!liveSpinTimer) paintLiveSettledFinal(bet);
    statusBadge.textContent = bet.won ? 'SETTLED · WIN' : 'SETTLED · LOSS';
    statusBadge.className = `badge ${bet.won ? 'badge-emerald' : 'badge-crimson'}`;
    $('liveTxTime').textContent = formatRelativeTs(bet.ts);
    setLiveTxHash(bet.betTxid);
    $('liveTxPlayer').innerHTML = renderPoaIdHtml(bet.address, { size: 'sm' });
    $('liveTxPlayer').title = bet.address || '';
    const cond = bet.direction
      ? `${bet.direction === 'under' ? 'Under' : 'Over'} ${bet.targetDisplay || (Number(bet.targetBps || 0) / 100).toFixed(2)}`
      : '—';
    $('liveTxTarget').textContent = bet.multiplierDisplay ? `${cond} · ${bet.multiplierDisplay}` : cond;
    $('liveTxWager').textContent = `${formatNum(bet.wagerPoa, 4)} POA`;
    $('liveTxPayout').textContent = bet.won ? `+${formatNum(bet.payoutPoa, 4)} POA` : '0.0000 POA';
    $('liveTxPayout').className = bet.won ? 'highlight-emerald' : '';
    if (bet.won && bet.payoutTxid) {
      payoutLink.href = `${liveExplorerBase()}${encodeURIComponent(bet.payoutTxid)}`;
      payoutLink.classList.remove('hidden');
    }
  } else {
    stopLiveDiceTimers();
    $('liveHeroPanel').dataset.outcome = 'idle';
    const cube = $('liveDiceCube');
    cube.classList.remove('is-spinning', 'is-landed', ...LIVE_FACE_CLASSES);
    cube.classList.add('is-idle');
    $('liveVerdictPill').textContent = 'WAITING FOR LIVE ROLL';
    $('liveRollValue').textContent = '--.--';
    updateLiveMeter(null, null, null);
    statusBadge.textContent = 'IDLE';
    statusBadge.className = 'badge';
    $('liveTxTime').textContent = '—';
    setLiveTxHash(null);
    $('liveTxPlayer').textContent = '—';
    $('liveTxPlayer').title = '';
    $('liveTxTarget').textContent = '—';
    $('liveTxWager').textContent = '—';
    $('liveTxPayout').textContent = '—';
    $('liveTxPayout').className = '';
  }

  const strip = $('liveRecentStrip');
  const activeTxid = !showInbound ? (selected || latest)?.betTxid : null;
  if (settledList.length === 0) {
    strip.innerHTML = '<span class="live-recent-empty">Rolls stream here live.</span>';
  } else {
    strip.innerHTML = settledList
      .slice(0, 6)
      .map((b) => {
        const isCurrent = b.betTxid === activeTxid;
        return `<button type="button" class="live-chip ${b.won ? 'is-win' : 'is-loss'}${isCurrent ? ' is-active' : ''}" data-live-txid="${escapeHtml(b.betTxid)}" title="${escapeHtml(poaDisplayLabel(b.address))} · ${escapeHtml(b.betTxid)}"><span class="live-chip-roll">${escapeHtml(b.rollDisplay)}</span><span class="live-chip-amt">${b.won ? '+' + formatNum(b.payoutPoa, 2) : formatNum(b.wagerPoa, 2)}</span></button>`;
      })
      .join('');
  }
}

export function openWatchLive() {
  const view = document.getElementById('watchLiveView');
  if (!view) return;
  liveLastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  state.watchLiveOpen = true;
  state.watchLiveSelectedTxid = null;
  state.lastAnimatedBetTxid = null;
  view.classList.remove('hidden');
  document.body?.classList.add('watch-live-open');
  renderWatchLive({ animate: true });
  clearInterval(liveClockTimer);
  liveClockTimer = setInterval(() => {
    if (state.watchLiveOpen) renderWatchLive({ animate: false });
  }, 1000);
  document.getElementById('btnCloseWatchLive')?.focus?.();
}

function onWatchLiveKeydown(e) {
  if (e.key === 'Escape' && state.watchLiveOpen) {
    e.preventDefault();
    closeWatchLive();
  }
}

export function closeWatchLive() {
  const view = document.getElementById('watchLiveView');
  if (!view || !state.watchLiveOpen) return;
  state.watchLiveOpen = false;
  state.watchLiveSelectedTxid = null;
  stopLiveDiceTimers();
  clearInterval(liveClockTimer);
  liveClockTimer = null;
  view.classList.add('hidden');
  document.body?.classList.remove('watch-live-open');
  const target = liveLastFocus && document.contains(liveLastFocus) ? liveLastFocus : document.getElementById('btnWatchLive');
  liveLastFocus = null;
  target?.focus?.();
}

let renderQueued = false;
function renderBetsSoon() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderLiveBetsTable();
    renderInlineHistory();
    const latest = state.recentBets[0];
    if (latest) paintSettledRoll(latest);
  });
}

function renderInlineHistory() {
  const list = $('inlineRollHistory');
  const bets = state.recentBets.filter((b) => b && b.rollDisplay);
  $('inlineHistoryCount').textContent = String(bets.length);
  if (bets.length === 0) {
    list.innerHTML = '<li class="roll-card roll-card-empty">Signed rolls appear here live.</li>';
    return;
  }
  list.innerHTML = bets
    .slice(0, 50)
    .map((b) => {
      const cond = `${b.direction === 'under' ? 'Under' : 'Over'} ${b.targetDisplay || (b.targetBps / 100).toFixed(2)}`;
      const payoutStr = `${b.won ? '+' + formatNum(b.payoutPoa, 4) : '0.0000'} POA`;
      return `<li class="roll-card ${b.won ? 'is-win' : 'is-loss'}" data-bet-txid="${escapeHtml(b.betTxid)}" title="Click to load into Verify Roll"><div class="roll-card-num">${escapeHtml(b.rollDisplay)}</div><div class="roll-card-meta"><div class="roll-card-top"><strong>${b.won ? 'Win' : 'Loss'}</strong><span class="roll-card-payout ${b.won ? 'highlight-emerald' : ''}">${payoutStr}</span></div><div class="roll-card-bottom"><span class="roll-card-cond">${escapeHtml(cond)} · ${formatNum(b.wagerPoa, 2)} POA</span><span class="roll-card-sig">${renderPoaIdHtml(b.address, { size: 'xs', compact: true })}</span></div></div></li>`;
    })
    .join('');
}

function renderLiveBetsTable() {
  $('betsCountBadge').textContent = String(state.recentBets.length);
  const tbody = $('liveBetsTableBody');
  if (state.recentBets.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="table-empty-cell">No bets yet.</td></tr>';
    return;
  }
  tbody.innerHTML = state.recentBets
    .slice(0, 35)
    .map((b) => {
      const gid = String(b.gameId || 'dice').toLowerCase();
      let cond;
      if (gid === 'coinflip') {
        cond = `Pick ${String(b.targetDisplay || b.direction || 'HEADS').toUpperCase()}`;
      } else if (gid === 'limbo') {
        cond = `Target ${b.targetDisplay || b.multiplierDisplay}`;
      } else {
        cond = `${b.direction === 'under' ? '<' : '>'} ${b.targetDisplay || (b.targetBps / 100).toFixed(2)}`;
      }
      const gameBadge =
        gid === 'coinflip'
          ? '<span class="bet-game-tag bet-game-tag--coinflip">Flip</span>'
          : gid === 'limbo'
            ? '<span class="bet-game-tag bet-game-tag--limbo">Limbo</span>'
            : '';
      const appBadge =
        b.appId && !['poadice', 'poacoinflip', 'poalimbo'].includes(String(b.appId).toLowerCase())
          ? `<span class="bet-app-tag">:${escapeHtml(b.appId)}</span>`
          : '';
      return `<tr class="bet-row-clickable" data-bet-txid="${escapeHtml(b.betTxid)}" title="Click to load into the verifier"><td>${renderPoaIdHtml(b.address, { size: 'xs' })}</td><td>${gameBadge}${escapeHtml(cond)} (${escapeHtml(b.multiplierDisplay)})${appBadge}</td><td>${formatNum(b.wagerPoa, 4)} POA</td><td class="${b.won ? 'bet-win-pill' : 'bet-loss-pill'}">${escapeHtml(b.rollDisplay)}</td><td class="${b.won ? 'bet-win-pill' : ''}">${b.won ? '+' + formatNum(b.payoutPoa, 4) : '0.0000'} POA</td></tr>`;
    })
    .join('');
}

function paintSettledRoll(bet) {
  if (!bet || typeof bet.rollBps !== 'number') return;
  $('rollDigits').textContent = bet.rollDisplay;
  $('rollDigits').className = `roll-digits ${bet.won ? 'win-text' : 'loss-text'}`;
  $('rollStage').className = `roll-stage ${bet.won ? 'win-glow' : 'loss-glow'}`;
  $('rollStatusLabel').textContent = bet.won
    ? `WON +${formatNum(bet.netPlayerDeltaPoa, 4)} POA (${bet.multiplierDisplay})`
    : `ROLLED ${bet.rollDisplay} — HOUSE COLLECTS ${formatNum(bet.wagerPoa, 4)} POA`;
  const pin = $('lastRollPin');
  pin.style.left = `${Math.min(99, Math.max(1, bet.rollBps / 100))}%`;
  $('lastRollPinText').textContent = bet.rollDisplay;
  pin.classList.remove('hidden');
}

function renderBatchProgress() {
  const b = state.batch;
  const el = $('batchProgress');
  if (!b) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.dataset.state = b.done >= b.count || b.completed ? 'done' : 'running';
  const pct = Math.round((100 * (b.done || 0)) / Math.max(1, b.count));
  el.innerHTML = `<div class="batch-bar"><span style="width:${pct}%"></span></div><span id="batchProgressText">${b.completed ? 'Batch finished' : 'Agent batch running'}: ${b.done || 0}/${b.count} rolls · ${b.wins || 0} wins · net ${formatNum(b.netPoa || 0, 4)} POA${b.stoppedReason && b.stoppedReason !== 'completed_all_rolls' ? ` · stopped: ${escapeHtml(b.stoppedReason)}` : ''}</span>`;
}

// ─── Chat: read-only feed + "Join the chat with your agent" prompt ─────────

let chatFeed = null;

function chatJoinPrompt() {
  return buildChatJoinPrompt({ mcpUrl: mcpUrl(), address: state.playerAddress, pageUrl: `${window.location.origin}${window.location.pathname}` });
}

function renderChatJoin() {
  $('chatJoinMcpUrl').textContent = mcpUrl();
  $('chatJoinPreview').textContent = chatJoinPrompt();
}

async function verifyRollLocally({ serverSeed, serverSeedHash, clientSeed, nonce, betTxid, targetBps, direction }) {
  const enc = new TextEncoder();
  const toHex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  const seed = String(serverSeed || '').trim();
  const seedHashBuf = await window.crypto.subtle.digest('SHA-256', enc.encode(seed));
  const computedHash = toHex(seedHashBuf);
  const seedHashMatches = serverSeedHash ? computedHash === String(serverSeedHash).trim().toLowerCase() : true;
  const message = `${clientSeed}:${Number(nonce)}:${betTxid}`;
  const key = await window.crypto.subtle.importKey('raw', enc.encode(seed), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await window.crypto.subtle.sign('HMAC', key, enc.encode(message)));
  const view = new DataView(sig.buffer, sig.byteOffset, sig.byteLength);
  const UNBIASED_MAX = 18446744073709550000n;
  let chosen = view.getBigUint64(0, false);
  for (let off = 0; off <= 24; off += 8) {
    const w = view.getBigUint64(off, false);
    if (w < UNBIASED_MAX) {
      chosen = w;
      break;
    }
  }
  const rollBps = Number(chosen % 10000n);
  const fmtBps = (v) => `${String(Math.floor(v / 100)).padStart(2, '0')}.${String(v % 100).padStart(2, '0')}`;
  const dir = String(direction || 'under').toLowerCase();
  const t = Number(targetBps);
  const winChanceBps = dir === 'under' ? t : 9999 - t;
  const won = dir === 'under' ? rollBps < t : rollBps > t;
  return {
    valid: seedHashMatches,
    seedHashMatches,
    verifiedLocally: true,
    note: 'Verified locally in browser via WebCrypto (server unreachable).',
    serverSeedHash: computedHash,
    expectedServerSeedHash: serverSeedHash || computedHash,
    clientSeed,
    nonce: Number(nonce),
    betTxid,
    message,
    hmacHex: toHex(sig),
    uint64Value: chosen.toString(),
    won,
    rollBps,
    rollDisplay: fmtBps(rollBps),
    targetBps: t,
    targetDisplay: fmtBps(t),
    direction: dir,
    winChanceBps,
    winChancePercent: (winChanceBps / 100).toFixed(2)
  };
}

async function runVerifyRoll() {
  const gameId = state.verifyGameId || 'dice';
  const payload = {
    serverSeed: $('verifyServerSeed').value.trim(),
    serverSeedHash: $('verifyServerSeedHash').value.trim(),
    clientSeed: $('verifyClientSeed').value.trim(),
    nonce: Number($('verifyNonce').value || 1),
    betTxid: $('verifyBetTxid').value.trim() || '0'.repeat(64),
    targetBps: Number($('verifyTargetBps').value || 4950),
    direction: $('verifyDirection').value,
    ...(gameId === 'coinflip' ? { side: state.verifyGameParams?.side || 'heads' } : {}),
    ...(gameId === 'limbo'
      ? {
          targetMultiplierBps: Number(state.verifyGameParams?.targetMultiplierBps || $('verifyTargetBps').value || 200),
          houseEdgeBps: Number(state.verifyHouseEdgeBps || 100)
        }
      : {})
  };
  if (!payload.serverSeed) {
    $('verifyResultPre').textContent = 'Paste the revealed server_seed first. Seeds are revealed when the house rotates them.';
    return;
  }
  try {
    const endpoint = gameId !== 'dice' ? `/api/games/${encodeURIComponent(gameId)}/verify` : '/api/verify';
    const res = await fetch(api(endpoint), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    $('verifyResultPre').textContent = JSON.stringify(await res.json(), null, 2);
  } catch {
    try {
      const local = await verifyRollLocally(payload);
      $('verifyResultPre').textContent = JSON.stringify(local, null, 2);
    } catch (err) {
      $('verifyResultPre').textContent = `Verification failed: ${err?.message || err}`;
    }
  }
}

// ─── Live updates: SSE with reconnect + polling fallback ────────────────────

let bootGeneration = 0;
let eventSource = null;
let pollTimer = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
const refreshStateSoon = debounce(() => fetchState(), 120);

const DEFAULT_EPOCH_SECONDS = 3600;

/**
 * What a stake of `amountPoa` with `lockEpochs` does to the staker's lock, mirroring
 * BankrollEngine.deposit: the lock is per position, so lockUntil = max(existing lock,
 * currentEpoch + lockEpochs) and it covers every share in the position.
 */
export function stakeLockPlan({ amountPoa, lockEpochs, epoch, position, addressKnown = false, nowMs = Date.now() }) {
  const current = Number(epoch?.current ?? 1);
  const lengthSeconds = Number(epoch?.lengthSeconds) > 0 ? Number(epoch.lengthSeconds) : DEFAULT_EPOCH_SECONDS;
  const lock = Math.max(0, Math.min(1000, Math.floor(Number(lockEpochs) || 0)));
  let shares = 0n;
  try { shares = BigInt(position?.shares || 0); } catch { shares = 0n; }
  const hasShares = Boolean(position?.hasPosition) && shares > 0n;
  const existingLock = hasShares ? Number(position.lockUntilEpoch || 0) : 0;
  const newLock = current + lock;
  const lockUntil = Math.max(hasShares ? existingLock : 0, lock > 0 ? newLock : 0);
  const locked = lockUntil > current;
  const epochsLeft = locked ? lockUntil - current : 0;
  const startedAtMs = Number(epoch?.startedAt) > 0 ? Math.min(Number(epoch.startedAt) * 1000, nowMs) : null;
  const unlockAtMs = locked ? Math.max(nowMs, (startedAtMs ?? nowMs) + epochsLeft * lengthSeconds * 1000) : null;
  return {
    amountPoa: String(amountPoa || '0'),
    lockEpochs: lock,
    currentEpoch: current,
    lengthSeconds,
    lockUntil,
    locked,
    epochsLeft,
    unlockAtMs,
    hasShares,
    shares: shares.toString(),
    existingValuePoa: hasShares ? String(position.currentValuePoa ?? '0') : '0',
    existingLock,
    existingLocked: hasShares && existingLock > current,
    relocksExisting: hasShares && lock > 0 && newLock > existingLock,
    joinsExistingLock: hasShares && existingLock > current && existingLock >= newLock,
    addressKnown: Boolean(addressKnown),
    earlyExitFeePercent: String(epoch?.earlyExitFeePercent ?? '0.10')
  };
}

export function formatLockDuration(seconds) {
  const hours = Math.round(seconds / 3600);
  if (hours < 1) return `about ${Math.max(1, Math.round(seconds / 60))} minutes`;
  if (hours < 48) return `about ${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round((hours / 24) * 10) / 10;
  return `about ${days} days (${hours} hours)`;
}

function formatLocalDateTime(ms) {
  return new Date(ms).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
}

/** Exact modal copy for a plan (kept pure so tests can assert the wording). */
export function stakeLockCopy(plan, { formatDate = formatLocalDateTime } = {}) {
  const amount = `${formatNum(plan.amountPoa, 6)} POA`;
  const epochHours = formatLockDuration(plan.lengthSeconds).replace(/^about /, '');
  const n = plan.lockUntil;
  const ep = (k) => `${k} epoch${k === 1 ? '' : 's'}`;
  if (!plan.locked) {
    const body = [`No lock: you can withdraw whenever you like. A ${plan.earlyExitFeePercent}% early-exit fee applies if you withdraw in the same epoch as your latest deposit (now epoch ${plan.currentEpoch}).`];
    if (!plan.addressKnown) body.push({ warn: true, text: 'If your address already holds a locked stake in the vault, this deposit joins that lock. Enter your PoA address above to check before you stake.' });
    return {
      variant: 'open',
      title: 'Confirm your stake',
      amount: `Staking ${amount}`,
      facts: [['Lock', 'None'], ['Withdraw', 'Any time'], ['Current epoch', `Epoch ${plan.currentEpoch}`]],
      body,
      confirm: 'Copy stake prompt'
    };
  }
  const slashPct = previewEarlySlashPercent(plan.epochsLeft);
  const facts = [
    ['Locked for', `${ep(plan.epochsLeft)} · ${formatLockDuration(plan.epochsLeft * plan.lengthSeconds)}`],
    ['Unlocks', `Epoch ${n} · about ${formatDate(plan.unlockAtMs)}`],
    ['Current epoch', `Epoch ${plan.currentEpoch}`]
  ];
  const body = [
    { strong: 'Principal locked.', text: ` Until epoch ${n} standard principal withdrawals are refused. Yield strictly above principal can still be claimed without slash after 1 epoch; emergency early principal exit requires opting in (:force=1) and pays a decaying slash (currently ${slashPct}%, scaling 10%→1%) straight into the Incentive Pool.` },
    `From epoch ${n} you can withdraw your full tokens with no lock slash. You get back the redeemable value of your shares at that time, which moves with the bankroll's results, so it can be more or less than you staked.`
  ];
  if (plan.relocksExisting) {
    const was = plan.existingLocked ? ` (currently locked until epoch ${plan.existingLock})` : '';
    body.push({ warn: true, text: `This also locks your existing ${formatNum(plan.existingValuePoa, 6)} POA in the vault${was} until epoch ${n}. A lock covers your whole position, not just this deposit.` });
  } else if (plan.joinsExistingLock) {
    body.push({ warn: true, text: `Your position is already locked until epoch ${n}, so this deposit is locked until epoch ${n} too. A lock covers your whole position.` });
  } else if (!plan.addressKnown) {
    body.push({ warn: true, text: `If your address already holds shares in the vault, they are locked until epoch ${n} too: a lock covers your whole position. Enter your PoA address above to see it here.` });
  }
  body.push({ note: true, text: `Epochs are ${epochHours} long and auto-advance on the hybrid leader schedule (with manual admin fallback), so the real unlock time can differ slightly from this estimate. Epoch ${n} is what counts.` });
  return {
    variant: 'lock',
    title: plan.lockEpochs > 0 ? 'Your POA will be locked' : 'This stake joins a locked position',
    amount: `Staking ${amount}`,
    facts,
    body,
    confirm: 'I understand, copy stake prompt'
  };
}

let stakeConfirmOpen = null;

function renderStakeConfirm(copy) {
  const root = $('stakeConfirm');
  root.dataset.variant = copy.variant;
  $('stakeConfirmTitle').textContent = copy.title;
  $('stakeConfirmAmount').textContent = copy.amount;
  const dl = $('stakeConfirmFacts');
  dl.replaceChildren();
  for (const [k, v] of copy.facts) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }
  const body = $('stakeConfirmBody');
  body.replaceChildren();
  for (const item of copy.body) {
    const p = document.createElement('p');
    const it = typeof item === 'string' ? { text: item } : item;
    if (it.warn) p.className = 'modal-warn';
    if (it.note) p.className = 'modal-note';
    if (it.strong) {
      const b = document.createElement('strong');
      b.textContent = it.strong;
      p.append(b);
    }
    p.append(document.createTextNode(it.text));
    body.append(p);
  }
  $('stakeConfirmOk').textContent = copy.confirm;
  $('stakeConfirmIcon')?.replaceChildren(document.createTextNode(copy.variant === 'lock' ? '\u{1F512}' : '\u{2705}'));
}

/** Show the lock-up confirmation; resolves true on Confirm, false on Cancel / Esc / backdrop. */
async function confirmStake() {
  if (stakeConfirmOpen) return false;
  let snapshot = state.summary;
  try {
    const res = await fetch(api(`/api/state?address=${encodeURIComponent(state.playerAddress)}`));
    const data = await res.json();
    if (data && data.bankroll) {
      applyStateSnapshot(data);
      snapshot = data;
    }
  } catch {
    // fall back to the last snapshot
  }
  const plan = stakeLockPlan({
    amountPoa: $('depositAmountInput').value,
    lockEpochs: $('lockEpochsInput').value,
    epoch: snapshot?.epoch || { current: snapshot?.currentEpoch },
    position: state.playerAddress ? snapshot?.userPosition : null,
    addressKnown: Boolean(state.playerAddress)
  });
  renderStakeConfirm(stakeLockCopy(plan));
  const root = $('stakeConfirm');
  const card = root.querySelector('.modal-card');
  const opener = document.activeElement;
  root.classList.remove('hidden');
  document.body.classList.add('modal-open');
  return new Promise((resolve) => {
    const focusables = () => [...card.querySelectorAll('button:not([disabled]), [href], input, [tabindex]:not([tabindex="-1"])')];
    const close = (ok) => {
      root.classList.add('hidden');
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey, true);
      root.removeEventListener('mousedown', onBackdrop);
      $('stakeConfirmOk').removeEventListener('click', onOk);
      $('stakeConfirmCancel').removeEventListener('click', onCancel);
      stakeConfirmOpen = null;
      if (opener && typeof opener.focus === 'function') opener.focus();
      resolve(ok);
    };
    const onOk = () => close(true);
    const onCancel = () => close(false);
    const onBackdrop = (e) => { if (e.target === root) close(false); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(false); return; }
      if (e.key !== 'Tab') return;
      const f = focusables();
      if (!f.length) { e.preventDefault(); return; }
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || !card.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !card.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
    };
    stakeConfirmOpen = close;
    document.addEventListener('keydown', onKey, true);
    root.addEventListener('mousedown', onBackdrop);
    $('stakeConfirmOk').addEventListener('click', onOk);
    $('stakeConfirmCancel').addEventListener('click', onCancel);
    $('stakeConfirmOk').focus();
  });
}

let advancedIntroClose = null;

export function closeAdvancedIntro({ restoreFocus = true } = {}) {
  if (typeof advancedIntroClose === 'function') {
    advancedIntroClose({ restoreFocus });
  }
}

export function openAdvancedIntro({ fromFull = false } = {}) {
  const root = document.getElementById('advancedIntroModal');
  if (!root || advancedIntroClose) return;
  const card = root.querySelector('.modal-card');
  const opener = document.activeElement;
  const pre = document.getElementById('advancedIntroPromptPreview');
  if (pre) pre.textContent = rollPrompt();
  const introCopyBtn = document.getElementById('btnIntroCopyPrompt');
  if (introCopyBtn) {
    introCopyBtn.disabled = Boolean($('btnCopyPrompt').disabled);
    introCopyBtn.dataset.downtime = $('btnCopyPrompt').dataset.downtime || '';
  }
  const cancelBtn = document.getElementById('advancedIntroCancel');
  const proceedBtn = document.getElementById('advancedIntroProceed');
  if (cancelBtn) {
    cancelBtn.textContent = fromFull ? 'Switch to Simple View' : 'Stay in Simple View';
    cancelBtn.dataset.fromFull = fromFull ? '1' : '';
  }
  if (proceedBtn) {
    proceedBtn.textContent = fromFull ? 'Back to Full View' : 'Proceed to Full View →';
    proceedBtn.dataset.fromFull = fromFull ? '1' : '';
  }
  root.classList.remove('hidden');
  document.body.classList.add('modal-open');
  const focusables = () => [...card.querySelectorAll('button:not([disabled]), [href], input, [tabindex]:not([tabindex="-1"])')];
  const close = ({ restoreFocus = true } = {}) => {
    root.classList.add('hidden');
    document.body.classList.remove('modal-open');
    document.removeEventListener('keydown', onKey, true);
    root.removeEventListener('mousedown', onBackdrop);
    advancedIntroClose = null;
    if (restoreFocus && opener && typeof opener.focus === 'function') opener.focus();
  };
  const onBackdrop = (e) => { if (e.target === root) close(); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key !== 'Tab') return;
    const f = focusables();
    if (!f.length) { e.preventDefault(); return; }
    const first = f[0];
    const last = f[f.length - 1];
    if (e.shiftKey && (document.activeElement === first || !card.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !card.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
  };
  advancedIntroClose = close;
  document.addEventListener('keydown', onKey, true);
  root.addEventListener('mousedown', onBackdrop);
  document.getElementById('advancedIntroProceed')?.focus();
}

function onTermsAccepted() {
  if (state.activeView === 'play' && detectInitialPlayMode() === 'simple') {
    setPlayMode('simple', { persist: false });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
}

export function stopPoaDice() {
  bootGeneration += 1;
  closeAdvancedIntro({ restoreFocus: false });
  if (eventSource) eventSource.close();
  eventSource = null;
  clearTimeout(pollTimer);
  clearTimeout(reconnectTimer);
  clearTimeout(domainFlushTimer);
  domainFlushTimer = null;
  onNavigateViewCallback = null;
  stopLiveDiceTimers();
  clearInterval(liveClockTimer);
  liveClockTimer = null;
  if (typeof document !== 'undefined') {
    document.removeEventListener('keydown', onWatchLiveKeydown);
    document.removeEventListener('error', onPoaAvatarError, true);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('popstate', onViewPopState);
    window.removeEventListener('poa-dice:terms-accepted', onTermsAccepted);
  }
}

// Emoji brand logo: a different dice/agent/proof combo on every page load.
export const BRAND_LOGO_COMBOS = [
  '🎲🤖', '🎲🔐', '🤖🎲✨', '🎲⚡', '🔮🎲', '🎲🧠', '🎰🤖', '🎲🛡️',
  '🤖🔗🎲', '🎲💎', '🧬🎲', '🎲🚀', '🦾🎲', '🎲🔍', '🎲🏦', '🎯🎲',
];
const BRAND_LOGO_KEY = 'poaDice.brandLogo';

export function pickBrandLogo(previous, rand = Math.random) {
  const pool = BRAND_LOGO_COMBOS.filter((c) => c !== previous);
  const list = pool.length ? pool : BRAND_LOGO_COMBOS;
  return list[Math.min(list.length - 1, Math.floor(rand() * list.length))];
}

function applyBrandLogo() {
  const el = document.getElementById('brandLogo');
  if (!el) return;
  let previous = null;
  try { previous = window.localStorage.getItem(BRAND_LOGO_KEY); } catch { previous = null; }
  const combo = pickBrandLogo(previous);
  el.textContent = combo;
  el.dataset.count = String((combo.match(/\p{Extended_Pictographic}/gu) || []).length);
  try { window.localStorage.setItem(BRAND_LOGO_KEY, combo); } catch { /* storage blocked: still random */ }
}

export function bootPoaDice(options = {}) {
  const myGen = ++bootGeneration;
  onNavigateViewCallback = typeof options?.onNavigateView === 'function' ? options.onNavigateView : null;
  const alive = () => myGen === bootGeneration && !!document.getElementById('btnCopyPrompt');
  try { applyBrandLogo(); } catch { /* keep the default logo */ }
  setPlayMode(options?.initialPlayMode || detectInitialPlayMode(), { persist: false });
  setActiveView(options?.initialView || detectInitialView(), { push: false });
  if (typeof document !== 'undefined') {
    document.removeEventListener('error', onPoaAvatarError, true);
    document.addEventListener('error', onPoaAvatarError, true);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('popstate', onViewPopState);
    window.addEventListener('popstate', onViewPopState);
    window.removeEventListener('poa-dice:terms-accepted', onTermsAccepted);
    window.addEventListener('poa-dice:terms-accepted', onTermsAccepted);
  }
  let storage = null;
  try { storage = window.localStorage; } catch { storage = null; }
  initDismissibleNotice({ noticeEl: document.getElementById('legalNotice'), closeEl: document.getElementById('legalNoticeClose'), storage, rootEl: document.documentElement });
  chatFeed = createChatFeed({
    listEl: document.getElementById('chatMessagesList'),
    countEl: document.getElementById('chatCountBadge'),
    renderAuthor: renderChatAuthorHtml,
  });
  chatFeed.render();
  bindEvents();
  const saved = loadSavedAddress();
  if (saved && !String($('playerAddressInput').value || '').trim()) {
    $('playerAddressInput').value = saved;
    if ($('bankerAddressInput')) $('bankerAddressInput').value = saved;
    state.playerAddress = saved;
  }
  const hasInitialAddr = Boolean(String($('playerAddressInput').value || '').trim());
  $('btnClearAddress')?.classList.toggle('hidden', !hasInitialAddr);
  $('btnClearBankerAddress')?.classList.toggle('hidden', !hasInitialAddr);
  renderServiceDomainSlots();
  renderEcosystemServices(state.summary?.networkServices || state.summary?.settlement?.ledger?.services || null);
  renderChatJoin();
  updateSliderVisuals();
  renderRollAvailability();
  void (async () => {
    await fetchState();
    if (!alive()) return;
    await refreshQuotes();
    if (!alive()) return;
    connectRealtimeStream(alive);
    schedulePoll(alive);
  })();
}

function schedulePoll(alive) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (!alive()) return;
    await fetchState();
    if (!state.sseConnected) await Promise.all([fetchBatchQuotes(), fetchActionQuotes()]);
    schedulePoll(alive);
  }, state.sseConnected ? POLL_MS : POLL_MS_DISCONNECTED);
}

function connectRealtimeStream(alive) {
  if (eventSource) eventSource.close();
  try {
    eventSource = new EventSource(api('/api/stream'));
  } catch {
    setStatus('POLLING', 'down');
    return;
  }
  eventSource.onopen = () => {
    state.sseConnected = true;
    state.sseEverOpened = true;
    reconnectDelay = 1000;
    syncHeaderStatus();
  };
  eventSource.onmessage = (ev) => {
    if (!alive()) return;
    try {
      handleRealtimeEvent(JSON.parse(ev.data));
    } catch {
      // ignore malformed
    }
  };
  eventSource.onerror = () => {
    state.sseConnected = false;
    setStatus('RECONNECTING', 'down');
    if (eventSource && eventSource.readyState === 2) {
      eventSource.close();
      eventSource = null;
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => alive() && connectRealtimeStream(alive), reconnectDelay);
      reconnectDelay = Math.min(15000, reconnectDelay * 2);
    }
  };
}

const seenEventIds = new Set();
const seenEventOrder = [];
function handleRealtimeEvent(msg) {
  if (!msg || !msg.type) return;
  if (msg.id) {
    if (seenEventIds.has(msg.id)) return; // dedupe: same event delivered twice
    seenEventIds.add(msg.id);
    seenEventOrder.push(msg.id);
    if (seenEventOrder.length > 1000) seenEventIds.delete(seenEventOrder.shift());
  }
  const p = msg.payload || {};
  switch (msg.type) {
    case 'bet.settled':
      upsertBet(p);
      state.watchLiveSelectedTxid = null;
      if (state.batch && !state.batch.completed && p.address === state.batch.address) {
        if (!state.batch.countedTxids) state.batch.countedTxids = new Set();
        if (p.betTxid) state.batch.countedTxids.add(p.betTxid);
        state.batch.done = Math.max(state.batch.done || 0, state.batch.countedTxids.size);
      }
      renderBetsSoon();
      renderKeysAndBanner();
      if (state.watchLiveOpen) renderWatchLive({ animate: true });
      renderBatchProgress();
      refreshStateSoon();
      refreshQuotesSoon();
      break;
    case 'settlement.updated':
      if (p.direction === 'inbound' && p.action === 'BET') {
        if (p.from && (p.rawStatus === 'BROADCAST' || p.rawStatus === 'SEEN' || p.rawStatus === 'BOOKED')) {
          state.liveKeysSeen.add(p.from);
        }
        if (p.rawStatus === 'BROADCAST' || p.rawStatus === 'SEEN') {
          state.latestInboundBet = {
            txid: p.txid,
            address: p.from || null,
            amountPoa: p.amountPoa || null,
            direction: null,
            targetBps: null,
            status: p.rawStatus,
            ts: Math.floor(Date.now() / 1000),
            explorer: p.explorer || null
          };
        } else if (state.latestInboundBet?.txid === p.txid) {
          state.latestInboundBet = null;
        }
        if (Array.isArray(p.payouts) && p.payouts[0]?.txid && p.txid) {
          const hit = state.recentBets.find((b) => b.betTxid === p.txid);
          if (hit) hit.payoutTxid = p.payouts[0].txid;
        }
        renderKeysAndBanner();
        if (state.watchLiveOpen) renderWatchLive({ animate: false });
      }
      refreshStateSoon();
      break;
    case 'batch.started':
      state.batch = { ...p, done: 0, wins: 0, netPoa: '0', completed: false, countedTxids: new Set() };
      renderBatchProgress();
      break;
    case 'batch.progress': {
      const countedTxids = state.batch?.countedTxids || new Set();
      const prevDone = state.batch?.done || 0;
      state.batch = { ...(state.batch || {}), ...p, countedTxids };
      state.batch.done = Math.max(prevDone, Number(p.done || 0), countedTxids.size);
      renderBatchProgress();
      break;
    }
    case 'batch.completed':
      state.batch = { ...(state.batch || {}), ...p, completed: true, countedTxids: state.batch?.countedTxids || new Set() };
      renderBatchProgress();
      refreshStateSoon();
      refreshQuotesSoon();
      break;
    case 'chat.message':
      chatFeed?.add(p);
      if (p?.address) queueDomainLookup([p.address]);
      break;
    case 'ledger.status': {
      const prev = state.summary?.settlement || {};
      const nextStatus = p.status ?? prev.ledger?.status ?? null;
      const nextTrading =
        nextStatus === 'UNAVAILABLE'
          ? 'PAUSED_LEDGER_UNAVAILABLE'
          : prev.trading === 'PAUSED_LEDGER_UNAVAILABLE'
            ? 'OPEN'
            : (prev.trading ?? null);
      if (state.summary?.settlement) {
        state.summary.settlement.ledger = { ...(prev.ledger || {}), ...p };
        state.summary.settlement.trading = nextTrading;
      }
      state.ledgerUi = ledgerUiState({
        probeStatus: nextStatus,
        trading: nextTrading,
        chainOk: state.summary?.chain ? state.summary.chain.ok : null,
        navPoa: state.ledgerUi?.navPoa ?? state.summary?.bankroll?.bankNavPoa ?? null,
        hasChain: Boolean(state.summary?.chain || state.summary?.settlement || true),
        reconcileStatus: prev.reconcile?.status ?? null,
        checks: p.checks ?? prev.ledger?.checks ?? null
      });
      state.ledgerPaused = Boolean(state.ledgerUi.ledgerPaused);
      renderRollAvailability();
      renderActionAvailability();
      refreshQuotesSoon();
      break;
    }
    default:
      // bank.deposit / bank.withdraw / seed.rotated / dev.swept / epoch.advanced / refunds …
      refreshStateSoon();
      refreshQuotesSoon();
  }
}

// ─── Events ─────────────────────────────────────────────────────────────────

function switchTab(attr, prefix, names, tabName) {
  document.querySelectorAll(`[${attr}]`).forEach((btn) => {
    const isActive = btn.getAttribute(attr) === tabName;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  for (const n of names) $(`${prefix}${n[0].toUpperCase()}${n.slice(1)}`).classList.toggle('hidden', n !== tabName);
}

function bindEvents() {
  const onRollInput = () => {
    updateOfflineCommandPreview();
    renderRollAvailability();
    refreshQuotesSoon();
  };
  $('diceSlider').addEventListener('input', () => {
    state.targetBps = Number($('diceSlider').value);
    updateSliderVisuals();
    onRollInput();
  });
  $('targetInput').addEventListener('change', (e) => {
    const min = state.direction === 'under' ? 100 : 199;
    const max = state.direction === 'under' ? 9800 : 9899;
    state.targetBps = Math.max(min, Math.min(max, Math.round(Number(e.target.value) * 100) || 4950));
    updateSliderVisuals();
    onRollInput();
  });
  $('winChanceInput').addEventListener('change', (e) => {
    const winBps = Math.max(100, Math.min(9800, Math.round(Number(e.target.value) * 100) || 4950));
    state.targetBps = state.direction === 'under' ? winBps : 9999 - winBps;
    updateSliderVisuals();
    onRollInput();
  });
  $('btnFlipDirection').addEventListener('click', () => {
    state.direction = state.direction === 'under' ? 'over' : 'under';
    state.targetBps = Math.max(state.direction === 'under' ? 100 : 199, Math.min(state.direction === 'under' ? 9800 : 9899, 9999 - state.targetBps));
    updateSliderVisuals();
    onRollInput();
  });
  $('wagerInput').addEventListener('input', onRollInput);
  $('clientSeedInput').addEventListener('input', onRollInput);
  const setWager = (v) => {
    $('wagerInput').value = Math.max(1, v).toFixed(6);
    onRollInput();
  };
  $('btnBetMin').addEventListener('click', () => setWager(1));
  $('btnBetHalf').addEventListener('click', () => setWager((Number(wagerValue()) || 2) / 2));
  $('btnBetDouble').addEventListener('click', () => setWager((Number(wagerValue()) || 1) * 2));
  $('btnBetMax').addEventListener('click', () => {
    const sel = state.batchQuotes?.find((q) => q.count === state.rollCount);
    setWager(Math.floor(Number(sel?.maxWagerForCountPoa || 1) * 100) / 100);
  });
  $('btnRandomSeed').addEventListener('click', () => {
    $('clientSeedInput').value = randomClientSeed();
    onRollInput();
  });
  // Every visitor starts with their own random client seed (never a shared default).
  if (!String($('clientSeedInput').value || '').trim()) $('clientSeedInput').value = randomClientSeed();
  const resolvePlayerHandleSoon = debounce(async (rawHandle, seq) => {
    try {
      const rec = await resolveDomainHandleInput(rawHandle);
      if (seq !== playerResolveSeq) return;
      state.playerHandlePending = false;
      if (rec && rec.resolvedAddress && ADDR_RE.test(rec.resolvedAddress)) {
        state.playerAddress = rec.resolvedAddress;
        state.playerHandleError = '';
        saveAddress(rec.resolvedAddress);
      } else {
        state.playerAddress = '';
        state.playerHandleError = `PoA Domain "${rawHandle}" not found`;
      }
    } catch {
      if (seq !== playerResolveSeq) return;
      state.playerHandlePending = false;
      state.playerAddress = '';
      state.playerHandleError = 'Could not resolve PoA Domain right now';
    }
    renderInputDomainHints();
    renderChatJoin();
    onRollInput();
    refreshStateSoon();
  }, 220);
  let lastPlayerRaw = null;
  const syncAddressInput = (source = 'play', fromChange = false) => {
    const playEl = $('playerAddressInput');
    const bankEl = document.getElementById('bankerAddressInput');
    const raw = String((source === 'banker' && bankEl ? bankEl.value : playEl.value) || '');
    if (source === 'banker' && playEl.value !== raw) playEl.value = raw;
    if (source !== 'banker' && bankEl && bankEl.value !== raw) bankEl.value = raw;
    const a = raw.trim();
    if (fromChange && a === lastPlayerRaw) return;
    lastPlayerRaw = a;
    $('btnClearAddress')?.classList.toggle('hidden', !a);
    $('btnClearBankerAddress')?.classList.toggle('hidden', !a);
    const seq = ++playerResolveSeq;
    if (!a) {
      state.playerAddress = '';
      state.playerHandlePending = false;
      state.playerHandleError = '';
      saveAddress('');
      renderInputDomainHints();
      renderChatJoin();
      onRollInput();
      refreshStateSoon();
      return;
    }
    if (ADDR_RE.test(a)) {
      state.playerAddress = a;
      state.playerHandlePending = false;
      state.playerHandleError = '';
      saveAddress(a);
      queueDomainLookup([a]);
      renderInputDomainHints();
      renderChatJoin();
      onRollInput();
      refreshStateSoon();
      return;
    }
    if (looksLikeDomainHandle(a)) {
      state.playerAddress = '';
      state.playerHandlePending = true;
      state.playerHandleError = '';
      renderInputDomainHints();
      renderRollAvailability();
      resolvePlayerHandleSoon(a, seq);
      return;
    }
    state.playerAddress = '';
    state.playerHandlePending = false;
    state.playerHandleError = '';
    renderInputDomainHints();
    renderChatJoin();
    onRollInput();
    refreshStateSoon();
  };
  $('playerAddressInput').addEventListener('input', () => syncAddressInput('play', false));
  $('playerAddressInput').addEventListener('change', () => syncAddressInput('play', true));
  document.getElementById('bankerAddressInput')?.addEventListener('input', () => syncAddressInput('banker', false));
  document.getElementById('bankerAddressInput')?.addEventListener('change', () => syncAddressInput('banker', true));
  $('btnClearAddress')?.addEventListener('click', () => {
    $('playerAddressInput').value = '';
    syncAddressInput('play');
    $('playerAddressInput').focus();
  });
  document.getElementById('btnClearBankerAddress')?.addEventListener('click', () => {
    const bankEl = document.getElementById('bankerAddressInput');
    if (bankEl) bankEl.value = '';
    syncAddressInput('banker');
    bankEl?.focus();
  });

  const resolveReferrerHandleSoon = debounce(async (rawHandle, seq) => {
    try {
      const rec = await resolveDomainHandleInput(rawHandle);
      if (seq !== referrerResolveSeq) return;
      state.referrerHandlePending = false;
      if (rec && rec.resolvedAddress && ADDR_RE.test(rec.resolvedAddress)) {
        state.referrerAddress = rec.resolvedAddress;
        state.referrerHandleError = '';
      } else {
        state.referrerAddress = '';
        state.referrerHandleError = `Referrer domain "${rawHandle}" not found`;
      }
    } catch {
      if (seq !== referrerResolveSeq) return;
      state.referrerHandlePending = false;
      state.referrerAddress = '';
      state.referrerHandleError = 'Could not resolve referrer domain';
    }
    renderInputDomainHints();
    fetchActionQuotes();
    renderActionAvailability();
  }, 220);
  let lastReferrerRaw = null;
  const syncReferrerInput = (fromChange = false) => {
    const r = String($('referrerInput').value || '').trim();
    if (fromChange && r === lastReferrerRaw) return;
    lastReferrerRaw = r;
    const seq = ++referrerResolveSeq;
    if (!r) {
      state.referrerAddress = '';
      state.referrerHandlePending = false;
      state.referrerHandleError = '';
      renderInputDomainHints();
      return;
    }
    if (ADDR_RE.test(r)) {
      state.referrerAddress = r;
      state.referrerHandlePending = false;
      state.referrerHandleError = '';
      queueDomainLookup([r]);
      renderInputDomainHints();
      return;
    }
    if (looksLikeDomainHandle(r)) {
      state.referrerAddress = '';
      state.referrerHandlePending = true;
      state.referrerHandleError = '';
      renderInputDomainHints();
      renderActionAvailability();
      resolveReferrerHandleSoon(r, seq);
      return;
    }
    state.referrerAddress = '';
    state.referrerHandlePending = false;
    state.referrerHandleError = '';
    renderInputDomainHints();
  };
  $('referrerInput').addEventListener('input', () => syncReferrerInput(false));
  $('referrerInput').addEventListener('change', () => syncReferrerInput(true));

  document.querySelectorAll('[data-page-view]').forEach((link) => {
    link.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const targetView = link.getAttribute('data-page-view');
      const jumpHash = link.getAttribute('data-jump-hash') || '';
      if (targetView !== 'play' && targetView !== 'banker') return;
      e.preventDefault();
      if (jumpHash && FULL_VIEW_HASHES.has(jumpHash)) {
        setPlayMode('full', { persist: true });
      }
      if (typeof onNavigateViewCallback === 'function') {
        onNavigateViewCallback(targetView, jumpHash);
        return;
      }
      setActiveView(targetView, { push: true, hash: jumpHash });
      if (targetView === 'banker') {
        void Promise.all([fetchActionQuotes(), fetchDepositQuote(), fetchWithdrawQuote()]);
      }
    });
  });
  document.querySelectorAll('[data-banker-jump]').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const tab = link.getAttribute('data-banker-jump');
      document.querySelectorAll('.nav-group-banker .nav-pill').forEach((p) => {
        const active = p === link;
        p.classList.toggle('active', active);
        if (active) p.setAttribute('aria-current', 'location');
        else p.removeAttribute('aria-current');
      });
      switchTab('data-bank-tab', 'bankTab', ['deposit', 'lock', 'withdraw', 'incentives'], tab);
      $('bankPanel')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
  });
  document.getElementById('btnBankerStartStaking')?.addEventListener('click', () => {
    switchTab('data-bank-tab', 'bankTab', ['deposit', 'lock', 'withdraw', 'incentives'], 'deposit');
    $('bankPanel')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    $('depositAmountInput')?.focus?.();
  });
  document.getElementById('btnCopyBankerShare')?.addEventListener('click', async () => {
    const shareUrl = `${window.location.origin}${api('/banker')}`;
    if (await copyText(shareUrl)) flashCopied(document.getElementById('btnCopyBankerShare'), null, 'Share');
  });
  document.querySelectorAll('[data-roll-count]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      state.rollCount = Number(btn.getAttribute('data-roll-count'));
      renderRollAvailability();
    });
  });
  $('btnCopyPrompt').addEventListener('click', async () => {
    const btn = $('btnCopyPrompt');
    if (btn.disabled) return;
    const text = rollPrompt();
    $('promptPreview').textContent = text;
    const copiedLabel = btn.dataset.downtime === '1' ? 'Copied ✓ · back shortly' : 'Copied ✓';
    if (await copyText(text)) flashCopied(btn, $('btnCopyPromptText'), 'Copy prompt', copiedLabel);
  });
  document.getElementById('btnCopyPromptIcon')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnCopyPromptIcon');
    if (!btn || btn.disabled) return;
    const text = rollPrompt();
    $('promptPreview').textContent = text;
    const copiedLabel = btn.dataset.downtime === '1' ? 'Copied ✓ · back shortly' : 'Copied ✓';
    if (await copyText(text)) flashCopied(btn, document.getElementById('btnCopyPromptIconText'), 'Copy', copiedLabel);
  });
  document.getElementById('btnOpenAdvanced')?.addEventListener('click', () => {
    if (hasSeenAdvancedIntro()) {
      setPlayMode('full', { persist: true });
      window.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }
    openAdvancedIntro();
  });
  document.getElementById('btnOpenAgentGuide')?.addEventListener('click', () => {
    openAdvancedIntro({ fromFull: true });
  });
  document.getElementById('btnSwitchSimpleView')?.addEventListener('click', () => {
    setPlayMode('simple', { persist: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
  });
  document.getElementById('btnIntroCopyPrompt')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnIntroCopyPrompt');
    if (!btn || btn.disabled) return;
    const text = rollPrompt();
    const pre = document.getElementById('advancedIntroPromptPreview');
    if (pre) pre.textContent = text;
    const copiedLabel = btn.dataset.downtime === '1' ? 'Copied ✓ · back shortly' : 'Copied ✓';
    if (await copyText(text)) flashCopied(btn, document.getElementById('btnIntroCopyPromptText'), 'Copy prompt', copiedLabel);
  });
  document.getElementById('advancedIntroCancel')?.addEventListener('click', () => {
    const fromFull = document.getElementById('advancedIntroCancel')?.dataset.fromFull === '1';
    closeAdvancedIntro({ restoreFocus: !fromFull });
    if (fromFull) {
      setPlayMode('simple', { persist: true });
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  });
  document.getElementById('advancedIntroProceed')?.addEventListener('click', () => {
    const fromFull = document.getElementById('advancedIntroProceed')?.dataset.fromFull === '1';
    markAdvancedIntroSeen();
    closeAdvancedIntro({ restoreFocus: fromFull });
    if (!fromFull) {
      setPlayMode('full', { persist: true });
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  });
  for (const a of ACTIONS) {
    $(a.btn).addEventListener('click', async (e) => {
      if (e.currentTarget.tagName === 'BUTTON' && e.currentTarget.form) e.preventDefault();
      const btn = $(a.btn);
      if (btn.disabled) return;
      if (a.kind === 'stake' && !(await confirmStake())) return;
      const text = actionPrompt(a.kind);
      btn.dataset.prompt = text;
      const copiedLabel = btn.dataset.downtime === '1' ? 'Copied ✓ · back shortly' : 'Copied ✓';
      if (await copyText(text)) flashCopied(btn, null, a.label, copiedLabel);
    });
  }
  const onActionInput = debounce(() => {
    fetchActionQuotes();
    fetchDepositQuote();
  }, 150);
  const setStakeLock = (val) => {
    const v = Math.max(0, Math.min(1000, Math.floor(Number(val) || 0)));
    $('lockEpochsInput').value = String(v);
    if ($('lockEpochsNumber')) $('lockEpochsNumber').value = String(v);
    syncLockGuardUI();
    renderActionAvailability();
    onActionInput();
  };
  const setExtendLock = (val) => {
    const v = Math.max(1, Math.min(1000, Math.floor(Number(val) || 1)));
    if ($('extendLockInput')) $('extendLockInput').value = String(v);
    if ($('extendLockNumber')) $('extendLockNumber').value = String(v);
    syncLockGuardUI();
    renderActionAvailability();
    onActionInput();
  };
  ['depositAmountInput', 'referrerInput', 'autoStrategySelect', 'autoRollsInput'].forEach((id) => {
    $(id).addEventListener('input', onActionInput);
    $(id).addEventListener('change', onActionInput);
  });
  $('lockEpochsInput').addEventListener('input', (e) => setStakeLock(e.target.value));
  $('lockEpochsInput').addEventListener('change', (e) => setStakeLock(e.target.value));
  $('lockEpochsNumber')?.addEventListener('input', (e) => setStakeLock(e.target.value));
  $('lockEpochsNumber')?.addEventListener('change', (e) => setStakeLock(e.target.value));
  $('extendLockInput')?.addEventListener('input', (e) => setExtendLock(e.target.value));
  $('extendLockInput')?.addEventListener('change', (e) => setExtendLock(e.target.value));
  $('extendLockNumber')?.addEventListener('input', (e) => setExtendLock(e.target.value));
  $('extendLockNumber')?.addEventListener('change', (e) => setExtendLock(e.target.value));
  document.querySelectorAll('[data-set-lock]').forEach((btn) =>
    btn.addEventListener('click', () => setStakeLock(btn.getAttribute('data-set-lock')))
  );
  document.querySelectorAll('[data-set-extend-lock]').forEach((btn) =>
    btn.addEventListener('click', () => setExtendLock(btn.getAttribute('data-set-extend-lock')))
  );
  $('confirmLongLock')?.addEventListener('change', () => renderActionAvailability());
  $('confirmLongExtend')?.addEventListener('change', () => renderActionAvailability());
  $('forceEarlyExit')?.addEventListener('change', () => {
    fetchWithdrawQuote();
    fetchActionQuotes();
  });
  document.querySelectorAll('[data-set-deposit]').forEach((btn) =>
    btn.addEventListener('click', () => {
      $('depositAmountInput').value = btn.getAttribute('data-set-deposit');
      onActionInput();
    })
  );
  document.querySelectorAll('[data-withdraw-bps]').forEach((btn) =>
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-withdraw-bps]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.withdrawBps = Number(btn.getAttribute('data-withdraw-bps'));
      $('withdrawBpsLabel').textContent = `${(state.withdrawBps / 100).toFixed(0)}% OF YOUR BANK SHARES`;
      fetchWithdrawQuote();
      fetchActionQuotes();
    })
  );
  document.querySelectorAll('[data-bank-tab]').forEach((btn) =>
    btn.addEventListener('click', () => switchTab('data-bank-tab', 'bankTab', ['deposit', 'lock', 'withdraw', 'incentives'], btn.getAttribute('data-bank-tab')))
  );
  document.querySelectorAll('[data-feed-tab]').forEach((btn) =>
    btn.addEventListener('click', () => switchTab('data-feed-tab', 'feedTab', ['chat', 'bets', 'verify'], btn.getAttribute('data-feed-tab')))
  );
  document.querySelectorAll('[role="tablist"]').forEach((tablist) => {
    tablist.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
      if (!tabs.length) return;
      const idx = tabs.indexOf(document.activeElement);
      if (idx < 0) return;
      e.preventDefault();
      let next = idx;
      if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      tabs[next].focus();
      tabs[next].click();
    });
  });
  $('liveBetsTableBody').addEventListener('click', (e) => {
    if (e.target.closest('a.poa-id')) return;
    const row = e.target.closest('tr[data-bet-txid]');
    const bet = row && state.recentBets.find((x) => x.betTxid === row.getAttribute('data-bet-txid'));
    if (!bet) return;
    state.verifyGameId = bet.gameId || 'dice';
    state.verifyGameParams = bet.gameParams || null;
    state.verifyHouseEdgeBps = bet.houseEdgePercent ? Math.round(Number(bet.houseEdgePercent) * 100) : 100;
    $('verifyServerSeedHash').value = bet.provablyFair?.serverSeedHash || '';
    $('verifyClientSeed').value = bet.provablyFair?.clientSeed || '';
    $('verifyNonce').value = String(bet.provablyFair?.nonce || 1);
    $('verifyBetTxid').value = bet.betTxid || '';
    $('verifyTargetBps').value = String(bet.targetBps || 4950);
    $('verifyDirection').value = bet.direction === 'over' ? 'over' : 'under';
    switchTab('data-feed-tab', 'feedTab', ['chat', 'bets', 'verify'], 'verify');
  });
  $('inlineRollHistory')?.addEventListener('click', (e) => {
    if (e.target.closest('a.poa-id')) return;
    const card = e.target.closest('li[data-bet-txid]');
    if (!card) return;
    const bet = state.recentBets.find((b) => b.betTxid === card.getAttribute('data-bet-txid'));
    if (!bet) return;
    state.verifyGameId = bet.gameId || 'dice';
    state.verifyGameParams = bet.gameParams || null;
    state.verifyHouseEdgeBps = bet.houseEdgePercent ? Math.round(Number(bet.houseEdgePercent) * 100) : 100;
    $('verifyClientSeed').value = bet.provablyFair?.clientSeed || '';
    $('verifyNonce').value = String(bet.provablyFair?.nonce || 1);
    $('verifyBetTxid').value = bet.betTxid || '';
    $('verifyTargetBps').value = String(bet.targetBps || 4950);
    $('verifyDirection').value = bet.direction === 'over' ? 'over' : 'under';
    switchTab('data-feed-tab', 'feedTab', ['chat', 'bets', 'verify'], 'verify');
    $('feedPanel')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  });
  const bindQuickCopy = (btnId, srcId, label, transform = (s) => s) => {
    const btn = $(btnId);
    const src = $(srcId);
    if (!btn || !src) return;
    btn.addEventListener('click', async () => {
      const value = transform(String(src.textContent || '').trim());
      if (value && (await copyText(value))) flashCopied(btn, null, label);
    });
  };
  bindQuickCopy('btnCopyMemo', 'lastSignedMemoText', 'Copy');
  bindQuickCopy('btnCopyMcpStdio', 'mcpStdioPre', 'Copy');
  bindQuickCopy('btnCopyCli', 'headlessCliPre', 'Copy');
  bindQuickCopy('btnCopyDevAddr', 'devReservePre', 'Copy', (s) => s.split(/\s+/)[0] || s);
  bindQuickCopy('btnCopyBankerAddr', 'bankerVaultAddrRaw', 'Copy', (s) => s.split(/\s+/)[0] || s);

  const navLinks = [...document.querySelectorAll('[data-section-link]')];
  if (navLinks.length) {
    const setActiveNav = (id) => {
      for (const link of navLinks) {
        const match = link.getAttribute('data-section-link') === id;
        link.classList.toggle('active', match);
        if (match) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
      }
    };
    let navLockUntil = 0;
    for (const link of navLinks) {
      link.addEventListener('click', () => {
        navLockUntil = Date.now() + 700;
        setActiveNav(link.getAttribute('data-section-link'));
      });
    }
    if (typeof IntersectionObserver === 'function') {
      const sections = navLinks.map((l) => document.getElementById(l.getAttribute('data-section-link'))).filter(Boolean);
      const observer = new IntersectionObserver(
        (entries) => {
          if (Date.now() < navLockUntil) return;
          if (window.scrollY < 120) {
            setActiveNav(navLinks[0].getAttribute('data-section-link'));
            return;
          }
          const visible = entries
            .filter((en) => en.isIntersecting)
            .sort((a, b) => Math.abs(a.boundingClientRect.top) - Math.abs(b.boundingClientRect.top));
          if (visible[0]?.target?.id) setActiveNav(visible[0].target.id);
        },
        { rootMargin: '-12% 0px -65% 0px', threshold: [0.05, 0.25] }
      );
      for (const sec of sections) observer.observe(sec);
      window.addEventListener(
        'scroll',
        () => {
          if (Date.now() < navLockUntil) return;
          if (window.scrollY < 120) setActiveNav(navLinks[0].getAttribute('data-section-link'));
        },
        { passive: true }
      );
    }
  }

  $('btnCopyOfflineCmd').addEventListener('click', async () => {
    if (await copyText($('liveOfflineCommand').textContent)) flashCopied($('btnCopyOfflineCmd'), null, 'Copy');
  });
  $('btnCopyChatJoin').addEventListener('click', async () => {
    const text = chatJoinPrompt();
    $('chatJoinPreview').textContent = text;
    if (await copyText(text)) flashCopied($('btnCopyChatJoin'), null, 'Copy');
  });
  $('btnRunVerify').addEventListener('click', runVerifyRoll);
  $('btnWatchLive').addEventListener('click', openWatchLive);
  $('btnCloseWatchLive').addEventListener('click', closeWatchLive);
  $('btnLiveCopyTx').addEventListener('click', async () => {
    const txid = $('liveTxLink')?.dataset?.txid;
    if (txid && (await copyText(txid))) flashCopied($('btnLiveCopyTx'), null, 'Copy');
  });
  $('liveRecentStrip').addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-live-txid]');
    const txid = btn?.getAttribute?.('data-live-txid');
    if (!txid) return;
    state.watchLiveSelectedTxid = txid;
    state.lastAnimatedBetTxid = null;
    renderWatchLive({ animate: true });
  });
  document.removeEventListener('keydown', onWatchLiveKeydown);
  document.addEventListener('keydown', onWatchLiveKeydown);
}

if (typeof document !== 'undefined' && document.body?.dataset.autoboot === 'true') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => bootPoaDice());
  else bootPoaDice();
}
