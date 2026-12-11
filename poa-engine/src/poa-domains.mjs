// @ts-nocheck
/**
 * src/poa-domains.mjs — Zero-dependency server-side batch client and identity helper
 * for PoA Domains (https://poadomains.link), following docs/IDENTITY-STANDARD.md.
 *
 * Security & offline invariants:
 * - Only ever accepts HTTPS URLs strictly under the configured origin (default https://poadomains.link).
 * - Never auto-promotes an arbitrary held domain as a wallet's primary badge — only the owner's
 *   explicitly signed `primaryName` brands a user account.
 * - Curated POA Dice service handles (`poadice`, `poadicebank`, `poadicedev`) activate ONLY once
 *   the registry confirms ownership by an expected POA Dice signer and (when owner !== target) a
 *   matching `profile.poa` record pointing strictly to the target `poa1...` address.
 * - Bounded in-memory cache + in-flight request coalescing + strict timeout; degrades cleanly to
 *   shortened-address profile links with zero impact on betting, payouts, or offline verification.
 */

import { DEV_RESERVE_ADDRESS } from './bankroll-engine.mjs';
import { LIVE_BANK_ADDRESS } from './remote-signer.mjs';
import { isValidPoaAddress } from './crypto-poa.mjs';

export const POA_DOMAINS_ORIGIN = 'https://poadomains.link';
export const MAX_BATCH_QUERIES = 40;

export const SERVICE_DOMAIN_CLAIMS = Object.freeze({
  brand: Object.freeze({
    role: 'project',
    name: 'poadice',
    label: 'POADICE',
    address: LIVE_BANK_ADDRESS,
    expectedOwners: Object.freeze([DEV_RESERVE_ADDRESS, LIVE_BANK_ADDRESS]),
    requireProfileMatch: false,
  }),
  bank: Object.freeze({
    role: 'bank',
    name: 'poadicebank',
    label: 'POADICEBANK',
    address: LIVE_BANK_ADDRESS,
    expectedOwners: Object.freeze([LIVE_BANK_ADDRESS, DEV_RESERVE_ADDRESS]),
    requireProfileMatch: true,
  }),
  dev: Object.freeze({
    role: 'dev',
    name: 'poadicedev',
    label: 'POADICEDEV',
    address: DEV_RESERVE_ADDRESS,
    expectedOwners: Object.freeze([DEV_RESERVE_ADDRESS]),
    requireProfileMatch: false,
  }),
});

export function shortPoaAddress(addr) {
  const s = String(addr || '').trim();
  if (!s) return 'poa1...';
  if (s.startsWith('ed25519:') && s.length > 21) return `${s.slice(0, 14)}...${s.slice(-4)}`;
  if (s.length <= 12) return s;
  return `${s.slice(0, 5)}...${s.slice(-4)}`;
}

/** Lowercase ASCII A-Z only so Unicode variation selectors and ZWJ emoji sequences stay intact. */
export function canonicalDomainName(raw) {
  return String(raw || '')
    .trim()
    .replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** Uppercase ASCII a-z only; never append synthetic TLD suffixes like .poa. */
export function displayDomainLabel(canonical) {
  return String(canonical || '').replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32));
}

export function avatarTone(canonical) {
  let hash = 0;
  const s = String(canonical || '');
  for (let i = 0; i < s.length; i += 1) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return hash % 6;
}

export function avatarGlyph(canonical) {
  const s = String(canonical || '').trim();
  if (!s) return '?';
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const it = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)[Symbol.iterator]();
    const first = it.next().value?.segment || s[0];
    return displayDomainLabel(first);
  }
  const first = Array.from(s)[0] || '?';
  return displayDomainLabel(first);
}

export function normalizeOrigin(origin = POA_DOMAINS_ORIGIN) {
  const s = String(origin || POA_DOMAINS_ORIGIN).trim().replace(/\/+$/, '');
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      return POA_DOMAINS_ORIGIN;
    }
    return u.origin;
  } catch {
    return POA_DOMAINS_ORIGIN;
  }
}

export function safeDomainsUrl(rawUrl, origin = POA_DOMAINS_ORIGIN) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const base = normalizeOrigin(origin);
  try {
    const u = new URL(rawUrl.trim(), base);
    if (u.origin !== base) return null;
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function domainPageUrl(canonicalName, origin = POA_DOMAINS_ORIGIN) {
  const name = canonicalDomainName(canonicalName);
  if (!name) return null;
  return `${normalizeOrigin(origin)}/d/${encodeURIComponent(name)}`;
}

export function profilePageUrl(query, origin = POA_DOMAINS_ORIGIN) {
  const q = String(query || '').trim();
  if (!q) return null;
  const encoded = isValidPoaAddress(q) ? encodeURIComponent(q) : encodeURIComponent(canonicalDomainName(q));
  return `${normalizeOrigin(origin)}/p/${encoded}`;
}

export function isLikelyDomainQuery(raw) {
  const q = String(raw || '').trim();
  if (!q || q.length > 128) return false;
  if (isValidPoaAddress(q)) return false;
  if (/\s/.test(q)) return false;
  if (/[/?#\\@:]/.test(q)) return false;
  // Reject partial/invalid poa1 strings so users typing an address don't fire noisy domain queries.
  if (/^poa1[1-9A-HJ-NP-Za-km-z]{12,}$/.test(q)) return false;
  return true;
}

export function fallbackAccount(rawQuery, origin = POA_DOMAINS_ORIGIN) {
  const query = String(rawQuery || '').trim();
  const base = normalizeOrigin(origin);
  if (isValidPoaAddress(query)) {
    const short = shortPoaAddress(query);
    return {
      query,
      found: false,
      owner: query,
      resolvedAddress: query,
      primaryName: null,
      label: short,
      labelKind: 'address',
      shortAddress: short,
      hasAvatar: false,
      avatarUrl: null,
      avatarCidUrl: null,
      avatarFallback: null,
      domainUrl: null,
      profileUrl: profilePageUrl(query, base),
      serviceHandle: false,
      serviceRole: null,
    };
  }
  return {
    query,
    found: false,
    owner: null,
    resolvedAddress: null,
    primaryName: null,
    label: null,
    labelKind: 'none',
    shortAddress: null,
    hasAvatar: false,
    avatarUrl: null,
    avatarCidUrl: null,
    avatarFallback: null,
    domainUrl: null,
    profileUrl: null,
    serviceHandle: false,
    serviceRole: null,
  };
}

function sanitizeAccountRecord(rawQuery, item, origin) {
  const base = normalizeOrigin(origin);
  const query = String(rawQuery || item?.query || '').trim();
  if (!item || typeof item !== 'object' || item.error || item.withheld) {
    return fallbackAccount(query, base);
  }
  const owner = typeof item.owner === 'string' && isValidPoaAddress(item.owner)
    ? item.owner
    : isValidPoaAddress(query)
      ? query
      : null;
  const primaryName = typeof item.primaryName === 'string' && item.primaryName.trim()
    ? canonicalDomainName(item.primaryName)
    : null;
  const short = owner ? shortPoaAddress(owner) : null;
  const qd = item.queriedDomain && typeof item.queriedDomain === 'object' ? item.queriedDomain : null;
  const qdName = typeof qd?.name === 'string' && qd.name.trim() ? canonicalDomainName(qd.name) : null;
  const qdProfilePoa = typeof qd?.profile?.poa === 'string' && isValidPoaAddress(qd.profile.poa) ? qd.profile.poa : null;
  const primaryProfilePoa = typeof item.primaryProfile?.poa === 'string' && isValidPoaAddress(item.primaryProfile.poa)
    ? item.primaryProfile.poa
    : null;

  const hasAvatar = Boolean(primaryName && item.hasAvatar && (item.avatarCidUrl || item.avatarUrl));
  const avatarUrl = hasAvatar ? safeDomainsUrl(item.avatarUrl, base) : null;
  const avatarCidUrl = hasAvatar ? safeDomainsUrl(item.avatarCidUrl, base) : null;
  const fb = primaryName
    ? {
        glyph: typeof item.avatarFallback?.glyph === 'string' && item.avatarFallback.glyph
          ? item.avatarFallback.glyph
          : avatarGlyph(primaryName),
        tone: Number.isInteger(item.avatarFallback?.tone) && item.avatarFallback.tone >= 0 && item.avatarFallback.tone <= 5
          ? item.avatarFallback.tone
          : avatarTone(primaryName),
      }
    : null;

  return {
    query,
    found: Boolean(item.found),
    owner,
    resolvedAddress: owner,
    primaryName,
    label: primaryName ? displayDomainLabel(primaryName) : short,
    labelKind: primaryName ? 'primary' : owner ? 'address' : 'none',
    shortAddress: short,
    hasAvatar: Boolean(hasAvatar && (avatarCidUrl || avatarUrl)),
    avatarUrl,
    avatarCidUrl,
    avatarFallback: fb,
    domainUrl: primaryName ? (safeDomainsUrl(item.domainUrl, base) || domainPageUrl(primaryName, base)) : null,
    profileUrl: primaryName
      ? (safeDomainsUrl(item.profileUrl, base) || profilePageUrl(primaryName, base))
      : owner
        ? (safeDomainsUrl(item.profileUrl, base) || profilePageUrl(owner, base))
        : null,
    serviceHandle: false,
    serviceRole: null,
    _queried: qdName
      ? {
          name: qdName,
          owner,
          profilePoa: qdProfilePoa || primaryProfilePoa,
          hasAvatar: Boolean(qd.hasAvatar && (qd.avatarCidUrl || qd.avatarUrl)),
          avatarUrl: safeDomainsUrl(qd.avatarUrl, base),
          avatarCidUrl: safeDomainsUrl(qd.avatarCidUrl, base),
          avatarFallback: {
            glyph: typeof qd.avatarFallback?.glyph === 'string' && qd.avatarFallback.glyph
              ? qd.avatarFallback.glyph
              : avatarGlyph(qdName),
            tone: Number.isInteger(qd.avatarFallback?.tone) && qd.avatarFallback.tone >= 0 && qd.avatarFallback.tone <= 5
              ? qd.avatarFallback.tone
              : avatarTone(qdName),
          },
          domainUrl: safeDomainsUrl(qd.domainUrl, base) || domainPageUrl(qdName, base),
        }
      : primaryName && canonicalDomainName(query) === primaryName
        ? {
            name: primaryName,
            owner,
            profilePoa: primaryProfilePoa,
            hasAvatar: Boolean(hasAvatar && (avatarCidUrl || avatarUrl)),
            avatarUrl,
            avatarCidUrl,
            avatarFallback: fb,
            domainUrl: safeDomainsUrl(item.domainUrl, base) || domainPageUrl(primaryName, base),
          }
        : null,
  };
}

function stripInternal(rec) {
  if (!rec) return null;
  const { _queried, ...pub } = rec;
  return pub;
}

/**
 * Confirm that a curated POA Dice service handle is genuinely registered to an expected signer
 * (and when custodied by DEV_RESERVE on behalf of LIVE_BANK, that profile.poa pins LIVE_BANK).
 */
export function verifyServiceClaim(claim, sanitizedDomainRec, origin = POA_DOMAINS_ORIGIN) {
  if (!claim || !sanitizedDomainRec || !sanitizedDomainRec.found) return null;
  const base = normalizeOrigin(origin);
  const owner = sanitizedDomainRec.owner;
  if (!owner || !claim.expectedOwners.includes(owner)) return null;
  const q = sanitizedDomainRec._queried;
  if (claim.requireProfileMatch && owner !== claim.address) {
    if (!q || q.profilePoa !== claim.address) return null;
  }
  const canonical = canonicalDomainName(claim.name);
  const target = claim.address || owner;
  const hasAvatar = Boolean(q?.hasAvatar && (q.avatarCidUrl || q.avatarUrl));
  return {
    query: target,
    found: true,
    owner,
    resolvedAddress: target,
    primaryName: canonical,
    label: displayDomainLabel(canonical),
    labelKind: 'primary',
    shortAddress: shortPoaAddress(target),
    hasAvatar,
    avatarUrl: hasAvatar ? q.avatarUrl : null,
    avatarCidUrl: hasAvatar ? q.avatarCidUrl : null,
    avatarFallback: q?.avatarFallback || { glyph: avatarGlyph(canonical), tone: avatarTone(canonical) },
    domainUrl: q?.domainUrl || domainPageUrl(canonical, base),
    profileUrl: profilePageUrl(canonical, base),
    serviceHandle: true,
    serviceRole: claim.role,
  };
}

export function createPoaDomainsClient({
  origin = POA_DOMAINS_ORIGIN,
  enabled = true,
  fetchImpl = globalThis.fetch,
  cacheTtlMs = 30_000,
  negativeTtlMs = 15_000,
  maxCache = 500,
  timeoutMs = 4_000,
  serviceClaims = SERVICE_DOMAIN_CLAIMS,
} = {}) {
  const base = normalizeOrigin(origin);
  const cache = new Map(); // normalizedKey -> { value, expiresAt }
  const inflight = new Map(); // batchKey -> Promise<Map>
  let serviceSnapshot = { brand: null, bank: null, dev: null };
  let servicesRefreshedAt = 0;
  let servicesInflight = null;

  const claimsList = Object.entries(serviceClaims || {}).filter(([, c]) => c && c.name);
  const claimByName = new Map(claimsList.map(([, c]) => [canonicalDomainName(c.name), c]));

  function cacheKey(query) {
    const q = String(query || '').trim();
    return isValidPoaAddress(q) ? q : `name:${canonicalDomainName(q)}`;
  }

  function getCached(query, nowMs = Date.now()) {
    const key = cacheKey(query);
    const hit = cache.get(key);
    if (!hit) return { fresh: false, value: null };
    if (hit.expiresAt > nowMs) return { fresh: true, value: hit.value };
    return { fresh: false, value: hit.value };
  }

  function setCached(query, value, nowMs = Date.now()) {
    const key = cacheKey(query);
    if (cache.has(key)) cache.delete(key);
    const ttl = value && (value.primaryName || value._queried) ? cacheTtlMs : negativeTtlMs;
    cache.set(key, { value, expiresAt: nowMs + ttl });
    while (cache.size > maxCache) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
  }

  async function fetchChunk(queries) {
    if (!enabled || typeof fetchImpl !== 'function' || !queries.length) {
      return new Map(queries.map((q) => [q, fallbackAccount(q, base)]));
    }
    const qs = new URLSearchParams({ q: queries.join(','), includeNames: 'false' });
    const url = `${base}/v1/accounts?${qs.toString()}`;
    const existing = inflight.get(url);
    if (existing) return existing;

    const task = (async () => {
      const out = new Map();
      const nowMs = Date.now();
      try {
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          credentials: 'omit',
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
        });
        if (!res || !res.ok) {
          for (const q of queries) {
            const stale = getCached(q, nowMs).value;
            out.set(q, stale || fallbackAccount(q, base));
          }
          return out;
        }
        const data = await res.json();
        const items = Array.isArray(data?.items) ? data.items : [];
        const byQ = new Map();
        for (const it of items) {
          if (it && typeof it.query === 'string') byQ.set(it.query.trim(), it);
        }
        for (const q of queries) {
          const rec = sanitizeAccountRecord(q, byQ.get(q) || null, base);
          setCached(q, rec, nowMs);
          out.set(q, rec);
        }
        return out;
      } catch {
        for (const q of queries) {
          const stale = getCached(q, nowMs).value;
          out.set(q, stale || fallbackAccount(q, base));
        }
        return out;
      } finally {
        inflight.delete(url);
      }
    })();

    inflight.set(url, task);
    return task;
  }

  function updateServiceSnapshotFromMap(rawByKey) {
    const next = { ...serviceSnapshot };
    for (const [slot, claim] of claimsList) {
      const rec = rawByKey.get(cacheKey(claim.name)) || getCached(claim.name).value;
      if (rec) next[slot] = verifyServiceClaim(claim, rec, base);
    }
    serviceSnapshot = next;
  }

  async function refreshServices({ force = false } = {}) {
    if (!enabled || !claimsList.length) return peekServices();
    const nowMs = Date.now();
    if (!force && servicesRefreshedAt && nowMs - servicesRefreshedAt < cacheTtlMs) {
      return peekServices();
    }
    if (servicesInflight) return servicesInflight;
    servicesInflight = (async () => {
      try {
        const names = claimsList.map(([, c]) => canonicalDomainName(c.name));
        const fetched = await fetchChunk(names);
        const byKey = new Map();
        for (const [q, rec] of fetched) byKey.set(cacheKey(q), rec);
        updateServiceSnapshotFromMap(byKey);
        servicesRefreshedAt = Date.now();
        return peekServices();
      } finally {
        servicesInflight = null;
      }
    })();
    return servicesInflight;
  }

  function peekServices() {
    return {
      brand: serviceSnapshot.brand ? { ...serviceSnapshot.brand } : null,
      bank: serviceSnapshot.bank ? { ...serviceSnapshot.bank } : null,
      dev: serviceSnapshot.dev ? { ...serviceSnapshot.dev } : null,
    };
  }

  function verifiedForAddress(address) {
    if (!isValidPoaAddress(address)) return null;
    for (const slot of ['bank', 'dev']) {
      const rec = serviceSnapshot[slot];
      if (rec && rec.resolvedAddress === address) return { ...rec, query: address };
    }
    return null;
  }

  async function lookupAccounts(rawQueries, { includeServices = true } = {}) {
    const list = Array.isArray(rawQueries) ? rawQueries : [rawQueries];
    const clean = [];
    const seen = new Set();
    for (const entry of list) {
      const q = String(entry || '').trim();
      if (!q || q.length > 128) continue;
      if (!isValidPoaAddress(q) && !isLikelyDomainQuery(q)) continue;
      if (seen.has(q)) continue;
      seen.add(q);
      clean.push(q);
      if (clean.length >= MAX_BATCH_QUERIES) break;
    }

    const nowMs = Date.now();
    const toFetch = [];
    const rawResults = new Map();
    const fetchSet = new Set();

    const enqueue = (q) => {
      const key = cacheKey(q);
      const hit = getCached(q, nowMs);
      if (hit.fresh) {
        rawResults.set(key, hit.value);
      } else if (!fetchSet.has(key)) {
        fetchSet.add(key);
        toFetch.push(isValidPoaAddress(q) ? q : canonicalDomainName(q));
      }
    };

    for (const q of clean) enqueue(q);
    const shouldRefreshServices = includeServices && enabled && (!servicesRefreshedAt || nowMs - servicesRefreshedAt >= cacheTtlMs);
    if (shouldRefreshServices) {
      for (const [, claim] of claimsList) enqueue(claim.name);
    }

    for (let i = 0; i < toFetch.length; i += MAX_BATCH_QUERIES) {
      const fetched = await fetchChunk(toFetch.slice(i, i + MAX_BATCH_QUERIES));
      for (const [q, rec] of fetched) rawResults.set(cacheKey(q), rec);
    }
    if (shouldRefreshServices) {
      updateServiceSnapshotFromMap(rawResults);
      servicesRefreshedAt = Date.now();
    } else if (toFetch.length) {
      updateServiceSnapshotFromMap(rawResults);
    }

    const items = [];
    const byQuery = Object.create(null);
    for (const q of clean) {
      let out = null;
      if (isValidPoaAddress(q)) {
        const svc = verifiedForAddress(q);
        out = svc || stripInternal(rawResults.get(cacheKey(q)) || fallbackAccount(q, base));
      } else {
        const cname = canonicalDomainName(q);
        const claim = claimByName.get(cname);
        const raw = rawResults.get(cacheKey(q)) || fallbackAccount(q, base);
        const svc = claim ? verifyServiceClaim(claim, raw, base) : null;
        if (svc) {
          out = { ...svc, query: q };
        } else {
          const baseRec = stripInternal(raw);
          // For direct non-service domain queries that resolve to an owner with a domain-level profile.poa,
          // keep resolvedAddress equal to the authoritative deed owner per IDENTITY-STANDARD.md.
          out = { ...baseRec, query: q };
        }
      }
      items.push(out);
      if (q !== '__proto__' && q !== 'constructor' && q !== 'prototype') {
        byQuery[q] = out;
      }
    }

    return {
      ok: true,
      origin: base,
      enabled: Boolean(enabled),
      services: peekServices(),
      items,
      byQuery,
    };
  }

  return {
    origin: base,
    enabled: Boolean(enabled),
    lookupAccounts,
    refreshServices,
    peekServices,
    warm() {
      if (enabled) void refreshServices().catch(() => {});
    },
  };
}
