// @ts-nocheck
/**
 * Unit, HTTP SSR, security-claim, and headless Chrome E2E tests for:
 *  - PoA Domains server-side batch client (`poa-engine/src/poa-domains.mjs`)
 *  - Anti-front-running `verifyServiceClaim` verification for `poadice`, `poadicebank`, `poadicedev`
 *  - Same-origin proxy `GET /api/domains/accounts` & disabled-mode zero external fetches
 *  - Dedicated solo `/banker` (and `/banker.html`) route with OpenGraph / X (`summary_large_image`)
 *    tags and `1200x630` `/og-banker.jpg` preview card
 *  - Live UI rendering of PoA Domain badges, clickable links to https://poadomains.link, footer
 *    attribution, forward handle resolution on Play & Referrer inputs, non-hijacked bet-row link
 *    clicks, raw copy buttons, and Play <-> Banker navigation
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiceServer } from '../src/server.mjs';
import { DEV_RESERVE_ADDRESS } from '../src/bankroll-engine.mjs';
import { LIVE_BANK_ADDRESS } from '../src/remote-signer.mjs';
import { genKeypair } from '../src/crypto-poa.mjs';
import {
  POA_DOMAINS_ORIGIN,
  SERVICE_DOMAIN_CLAIMS,
  canonicalDomainName,
  displayDomainLabel,
  avatarTone,
  avatarGlyph,
  safeDomainsUrl,
  shortPoaAddress,
  verifyServiceClaim,
  createPoaDomainsClient,
} from '../src/poa-domains.mjs';

function findBrowserBinary() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  const winRoots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  for (const root of winRoots) {
    candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '/usr/bin/google-chrome';
}

const CHROME = findBrowserBinary();
let chromium = null;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  chromium = null;
}
const haveBrowser = Boolean(chromium) && fs.existsSync(CHROME);
if (!haveBrowser && process.env.REQUIRE_BROWSER) {
  throw new Error(`Browser e2e required but Chrome/playwright-core missing (${CHROME})`);
}
const browserSkip = haveBrowser
  ? false
  : (!chromium ? 'playwright-core not installed' : `headless Chrome not found at ${CHROME}`);

const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-domains-${tag}-`));

function makeMockDomainsFetch(records, counter = { calls: 0 }) {
  return async (rawUrl) => {
    counter.calls += 1;
    const u = new URL(rawUrl);
    assert.equal(u.pathname, '/v1/accounts');
    const queries = (u.searchParams.get('q') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const items = queries.map((q) => {
      const hit = records[q] ?? records[canonicalDomainName(q)] ?? null;
      return hit ? { query: q, ...hit } : { query: q, found: false };
    });
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, items };
      },
    };
  };
}

test('poa-domains unit helpers obey IDENTITY-STANDARD.md casing, emoji preservation, fallback tones, and origin safety', () => {
  assert.equal(POA_DOMAINS_ORIGIN, 'https://poadomains.link');
  assert.equal(canonicalDomainName('  PoADiceBank  '), 'poadicebank');
  assert.equal(displayDomainLabel('poadicebank'), 'POADICEBANK');
  assert.ok(!displayDomainLabel('poadicebank').includes('.'), 'never append synthetic .poa suffix');

  // Preserve emoji variation selectors and ZWJ sequences unmodified
  const zwj = '👩\u200d🚀\ufe0f';
  assert.equal(canonicalDomainName(zwj), zwj);
  assert.equal(displayDomainLabel(zwj), zwj);
  assert.equal(avatarGlyph('alice'), 'A');
  assert.equal(avatarGlyph(zwj), zwj);

  const tone = avatarTone('poadicebank');
  assert.ok(Number.isInteger(tone) && tone >= 0 && tone <= 5);
  assert.equal(avatarTone('poadicebank'), tone, 'deterministic tone');

  assert.equal(shortPoaAddress(DEV_RESERVE_ADDRESS), `${DEV_RESERVE_ADDRESS.slice(0, 5)}...${DEV_RESERVE_ADDRESS.slice(-4)}`);

  // Strict origin allowlist rejects evil origins, javascript:, and data:
  assert.equal(safeDomainsUrl('https://poadomains.link/d/army'), 'https://poadomains.link/d/army');
  assert.equal(safeDomainsUrl('/v1/avatars/cid123'), 'https://poadomains.link/v1/avatars/cid123');
  assert.equal(safeDomainsUrl('https://evil.example/d/army'), null);
  assert.equal(safeDomainsUrl('javascript:alert(1)'), null);
  assert.equal(safeDomainsUrl('data:image/svg+xml,<svg/>'), null);
});

test('poa-domains verifyServiceClaim blocks front-runners and unlinked custody deeds', async () => {
  const attacker = genKeypair().address;

  // Front-runner owns poadicebank -> MUST be rejected
  assert.equal(
    verifyServiceClaim(SERVICE_DOMAIN_CLAIMS.bank, {
      found: true,
      owner: attacker,
      _queried: { name: 'poadicebank', owner: attacker, profilePoa: LIVE_BANK_ADDRESS },
    }),
    null
  );

  // DEV_RESERVE owns poadicebank, but profile.poa does NOT yet pin LIVE_BANK_ADDRESS -> MUST be rejected
  assert.equal(
    verifyServiceClaim(SERVICE_DOMAIN_CLAIMS.bank, {
      found: true,
      owner: DEV_RESERVE_ADDRESS,
      _queried: { name: 'poadicebank', owner: DEV_RESERVE_ADDRESS, profilePoa: DEV_RESERVE_ADDRESS },
    }),
    null
  );

  // DEV_RESERVE owns poadicebank AND profile.poa pins LIVE_BANK_ADDRESS -> verified
  const verifiedBank = verifyServiceClaim(SERVICE_DOMAIN_CLAIMS.bank, {
    found: true,
    owner: DEV_RESERVE_ADDRESS,
    _queried: {
      name: 'poadicebank',
      owner: DEV_RESERVE_ADDRESS,
      profilePoa: LIVE_BANK_ADDRESS,
      hasAvatar: false,
      domainUrl: 'https://poadomains.link/d/poadicebank',
    },
  });
  assert.ok(verifiedBank);
  assert.equal(verifiedBank.label, 'POADICEBANK');
  assert.equal(verifiedBank.resolvedAddress, LIVE_BANK_ADDRESS);
  assert.equal(verifiedBank.domainUrl, 'https://poadomains.link/d/poadicebank');
  assert.equal(verifiedBank.serviceHandle, true);

  // Disabled client must never invoke upstream fetchImpl
  const counter = { calls: 0 };
  const offlineClient = createPoaDomainsClient({
    enabled: false,
    fetchImpl: makeMockDomainsFetch({}, counter),
  });
  const res = await offlineClient.lookupAccounts([DEV_RESERVE_ADDRESS, 'alpha']);
  assert.equal(counter.calls, 0);
  assert.equal(res.enabled, false);
  assert.equal(res.byQuery[DEV_RESERVE_ADDRESS].labelKind, 'address');
  assert.equal(res.byQuery[DEV_RESERVE_ADDRESS].profileUrl, `https://poadomains.link/p/${DEV_RESERVE_ADDRESS}`);
  assert.equal(res.byQuery.alpha.found, false);
});

test('server exposes /banker + /banker.html OpenGraph/X summary_large_image SSR tags, /og-banker.jpg JPEG, and /api/domains/accounts', async () => {
  const alice = genKeypair().address;
  const counter = { calls: 0 };
  const domainsFetch = makeMockDomainsFetch({
    [DEV_RESERVE_ADDRESS]: {
      found: true,
      owner: DEV_RESERVE_ADDRESS,
      primaryName: 'army',
      hasAvatar: false,
      domainUrl: 'https://poadomains.link/d/army',
      profileUrl: 'https://poadomains.link/p/army',
    },
    poadice: {
      found: true,
      owner: DEV_RESERVE_ADDRESS,
      queriedDomain: { name: 'poadice', profile: { poa: LIVE_BANK_ADDRESS }, domainUrl: 'https://poadomains.link/d/poadice' },
    },
    poadicebank: {
      found: true,
      owner: DEV_RESERVE_ADDRESS,
      queriedDomain: { name: 'poadicebank', profile: { poa: LIVE_BANK_ADDRESS }, domainUrl: 'https://poadomains.link/d/poadicebank' },
    },
    poadicedev: { found: false },
    [alice]: {
      found: true,
      owner: alice,
      primaryName: 'alpha',
      hasAvatar: true,
      avatarUrl: 'https://evil.example/spoof.png', // must be stripped by strict origin check
      domainUrl: 'https://poadomains.link/d/alpha',
    },
  }, counter);

  const app = createDiceServer({
    dataDir: tmp('http'),
    initialBootstrapPoa: '50000.000000',
    requireChain: true,
    chainCacheMs: 0,
    domainsEnabled: true,
    domainsFetch,
    chainFetch: async (address) => ({ address, balance: '50000.000000', txs: [] }),
  });
  const info = await app.listen(0, '127.0.0.1');
  try {
    // 1. SSR metadata on /banker and /banker.html
    for (const route of ['/banker', '/banker.html']) {
      const res = await fetch(`${info.url}${route}`);
      assert.equal(res.status, 200, route);
      assert.match(res.headers.get('content-type') || '', /text\/html/);
      assert.match(res.headers.get('content-security-policy') || '', /img-src[^;]*https:\/\/poadomains\.link/);
      const html = await res.text();
      assert.match(html, /<body[^>]*data-active-view="banker"/, `${route}: body active view`);
      assert.match(html, /property="og:title" content="[^"]*Banker/i, `${route}: og:title`);
      assert.match(html, /property="og:description" content="[^"]*4\.40x[^"]*"/i, `${route}: og:description lists features`);
      assert.match(html, /property="og:image" content="[^"]*\/og-banker\.jpg"/, `${route}: og:image`);
      assert.match(html, /property="og:image:width" content="1200"/, `${route}: og:image:width`);
      assert.match(html, /property="og:image:height" content="630"/, `${route}: og:image:height`);
      assert.match(html, /name="twitter:card" content="summary_large_image"/, `${route}: twitter:card`);
      assert.match(html, /rel="canonical" href="[^"]*\/banker"/, `${route}: canonical`);
    }

    // Play route keeps data-active-view="play" and exposes matching 1200x630 OG/X tags
    const playHtml = await (await fetch(`${info.url}/`)).text();
    assert.match(playHtml, /<body[^>]*data-active-view="play"/);
    assert.match(playHtml, /property="og:image" content="[^"]*\/og\.jpg"/);
    assert.match(playHtml, /property="og:image:width" content="1200"/);
    assert.match(playHtml, /property="og:image:height" content="630"/);
    assert.match(playHtml, /name="twitter:card" content="summary_large_image"/);

    // 2. Both /og.jpg and /og-banker.jpg serve valid binary JPEGs
    for (const imgPath of ['/og.jpg', '/og-banker.jpg']) {
      const imgRes = await fetch(`${info.url}${imgPath}`);
      assert.equal(imgRes.status, 200, imgPath);
      assert.equal(imgRes.headers.get('content-type'), 'image/jpeg', imgPath);
      const bytes = new Uint8Array(await imgRes.arrayBuffer());
      assert.ok(bytes.length > 20_000, `expected full OG JPEG for ${imgPath}, got ${bytes.length} bytes`);
      assert.equal(bytes[0], 0xff);
      assert.equal(bytes[1], 0xd8);
    }

    // 3. Batch account lookup proxy verifies claims, falls back to ARMY for unminted poadicedev, strips spoofed avatar origin
    const dRes = await fetch(`${info.url}/api/domains/accounts?q=${encodeURIComponent(`${DEV_RESERVE_ADDRESS},${alice}`)}`);
    assert.equal(dRes.status, 200);
    assert.match(dRes.headers.get('cache-control') || '', /max-age=15/);
    const body = await dRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.services.brand.label, 'POADICE');
    assert.equal(body.services.bank.label, 'POADICEBANK');
    assert.equal(body.services.dev, null);
    assert.equal(body.byQuery[DEV_RESERVE_ADDRESS].label, 'ARMY', 'dev reserve immediately displays live ARMY primary handle');
    assert.equal(body.byQuery[alice].label, 'ALPHA');
    assert.equal(body.byQuery[alice].hasAvatar, false, 'non-poadomains.link avatarUrl stripped');
    assert.equal(body.byQuery[alice].avatarUrl, null);

    // 4. Subsequent lookup serves from cache without extra upstream calls
    const callsAfterFirst = counter.calls;
    const dRes2 = await fetch(`${info.url}/api/domains/accounts?q=${encodeURIComponent(alice)}`);
    assert.equal(dRes2.status, 200);
    assert.equal(counter.calls, callsAfterFirst, 'cached lookup must not re-fetch upstream');

    // 5. GET /api/state exposes domains service summary
    const state = await (await fetch(`${info.url}/api/state`)).json();
    assert.equal(state.domains.origin, POA_DOMAINS_ORIGIN);
    assert.equal(state.domains.enabled, true);
    assert.equal(state.domains.services.brand.label, 'POADICE');
    assert.equal(state.domains.services.bank.label, 'POADICEBANK');
  } finally {
    await app.close();
  }
});

test('browser e2e: PoA Domain pills, forward handle inputs, non-hijacked row links, footer attribution, raw copy buttons & solo /banker navigation', { skip: browserSkip, timeout: 90000 }, async () => {
  const alice = genKeypair();
  const bob = genKeypair();
  const balances = { [alice.address]: '2500.000000', [bob.address]: '2500.000000' };
  const domainRecords = {
    poadice: {
      found: true,
      owner: DEV_RESERVE_ADDRESS,
      queriedDomain: { name: 'poadice', profile: { poa: LIVE_BANK_ADDRESS }, domainUrl: 'https://poadomains.link/d/poadice' },
    },
    poadicebank: {
      found: true,
      owner: DEV_RESERVE_ADDRESS,
      queriedDomain: { name: 'poadicebank', profile: { poa: LIVE_BANK_ADDRESS }, domainUrl: 'https://poadomains.link/d/poadicebank' },
    },
    poadicedev: {
      found: true,
      owner: DEV_RESERVE_ADDRESS,
      queriedDomain: { name: 'poadicedev', profile: { poa: DEV_RESERVE_ADDRESS }, domainUrl: 'https://poadomains.link/d/poadicedev' },
    },
    [alice.address]: {
      found: true,
      owner: alice.address,
      primaryName: 'alpha',
      hasAvatar: false,
      domainUrl: 'https://poadomains.link/d/alpha',
    },
    alpha: {
      found: true,
      owner: alice.address,
      primaryName: 'alpha',
      hasAvatar: false,
      domainUrl: 'https://poadomains.link/d/alpha',
    },
    [bob.address]: {
      found: true,
      owner: bob.address,
      primaryName: 'bravo',
      hasAvatar: false,
      domainUrl: 'https://poadomains.link/d/bravo',
    },
    bravo: {
      found: true,
      owner: bob.address,
      primaryName: 'bravo',
      hasAvatar: false,
      domainUrl: 'https://poadomains.link/d/bravo',
    },
  };
  const domainsFetch = makeMockDomainsFetch(domainRecords);

  const app = createDiceServer({
    dataDir: tmp('browser'),
    initialBootstrapPoa: '50000.000000',
    requireChain: true,
    chainCacheMs: 0,
    domainsEnabled: true,
    domainsFetch,
    chainFetch: async (address) => ({ address, balance: balances[address] ?? '0.000000', txs: [] }),
  });
  const info = await app.listen(0, '127.0.0.1');
  domainRecords[app.engine.bankAddress] = {
    found: true,
    owner: app.engine.bankAddress,
    primaryName: 'poadicebank',
    hasAvatar: false,
    domainUrl: 'https://poadomains.link/d/poadicebank',
  };
  balances[app.engine.bankAddress] = '50000.000000';
  balances[DEV_RESERVE_ADDRESS] = '15.000000';

  // Seed one roll by alice so Live Bets renders her ALPHA domain pill
  const rollRes = await (await fetch(`${info.url}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dice_batch_roll',
        arguments: { count: 1, amount_poa: '1.000000', target_bps: 4950, direction: 'under', client_seed: 'dom-e2e', max_total_spend_poa: '1.000000', privkey: alice.privkey },
      },
    }),
  })).json();
  assert.equal(rollRes.result?.isError, false, JSON.stringify(rollRes));

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: info.url });
    const page = await context.newPage();
    await page.goto(`${info.url}/?mode=full`, { waitUntil: 'domcontentloaded' });

    // Service domain pills & footer attribution populate cleanly
    await page.waitForFunction(
      () => /POADICE/.test(document.getElementById('brandDomainSlot')?.textContent || '') &&
        /POADICEDEV/.test(document.getElementById('topDevAddrShort')?.textContent || ''),
      null,
      { timeout: 10000 }
    );
    assert.equal(await page.getAttribute('#brandDomainSlot a.poa-id', 'href'), 'https://poadomains.link/d/poadice');
    assert.equal(await page.getAttribute('#topDevAddrShort', 'href'), 'https://poadomains.link/d/poadicedev');
    assert.equal(await page.getAttribute('#footerDomainsLink', 'href'), 'https://poadomains.link');
    assert.match(await page.textContent('.site-footer'), /Domains supported by PoA Domains/);
    assert.match(await page.textContent('#footerServiceHandles'), /POADICEBANK/);

    // Copy dev reserve still copies pure raw poa1... address
    await page.click('#btnCopyDevAddr');
    await page.waitForFunction(() => document.getElementById('btnCopyDevAddr')?.getAttribute('data-state') === 'copied', null, { timeout: 3000 });
    assert.equal((await page.evaluate(() => navigator.clipboard.readText())).trim(), DEV_RESERVE_ADDRESS);

    // Live Bets renders ALPHA pill linking to https://poadomains.link/d/alpha; clicking it does NOT hijack to Verify tab
    await page.click('[data-feed-tab="bets"]');
    await page.waitForFunction(
      () => /ALPHA/.test(document.getElementById('liveBetsTableBody')?.textContent || ''),
      null,
      { timeout: 10000 }
    );
    const betDomainLink = page.locator('#liveBetsTableBody a.poa-id').first();
    assert.equal(await betDomainLink.getAttribute('href'), 'https://poadomains.link/d/alpha');
    assert.equal(await betDomainLink.getAttribute('target'), '_blank');
    // Prevent opening a live external tab while exercising the click bubbling guard on <tbody>
    await betDomainLink.evaluate((el) => el.addEventListener('click', (ev) => ev.preventDefault()));
    await betDomainLink.click();
    assert.equal(await page.getAttribute('[data-feed-tab="bets"]', 'aria-selected'), 'true', 'clicking player domain pill must not switch tab to verify');

    // Forward handle resolution in #playerAddressInput resolves alpha -> alice.address in roll prompt
    await page.fill('#playerAddressInput', 'alpha');
    await page.dispatchEvent('#playerAddressInput', 'input');
    await page.waitForFunction(
      (addr) => (document.getElementById('promptPreview')?.textContent || '').includes(`My PoA address: ${addr}`),
      alice.address,
      { timeout: 10000 }
    );
    assert.match(await page.textContent('#playerDomainBadge'), /ALPHA/);

    // Switch to solo Banker view via header pill switch
    await page.click('#switchBankerView');
    await page.waitForFunction(() => window.location.pathname === '/banker' && document.body.getAttribute('data-active-view') === 'banker', null, { timeout: 5000 });
    assert.equal(await page.locator('#playPanel').isVisible(), false);
    assert.equal(await page.locator('#bankerHero').isVisible(), true);
    assert.match(await page.textContent('#bankerVaultBadgeSlot'), /POADICEBANK/);
    assert.equal(await page.getAttribute('#bankerVaultBadgeSlot a.poa-id', 'href'), 'https://poadomains.link/d/poadicebank');
    assert.equal(await page.inputValue('#bankerAddressInput'), 'alpha', 'wallet input stays synced across Play and Banker');

    // Hero primary CTA focuses #depositAmountInput
    await page.click('#btnBankerStartStaking');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'depositAmountInput');

    // Referrer forward handle resolution puts raw bob.address into the stake memo
    await page.fill('#depositAmountInput', '100');
    await page.dispatchEvent('#depositAmountInput', 'input');
    await page.fill('#lockEpochsInput', '0');
    await page.dispatchEvent('#lockEpochsInput', 'change');
    await page.fill('#referrerInput', 'bravo');
    await page.dispatchEvent('#referrerInput', 'input');
    await page.waitForFunction(() => /BRAVO/.test(document.getElementById('referrerDomainBadge')?.textContent || ''), null, { timeout: 10000 });
    await page.waitForFunction(() => !document.getElementById('btnSubmitDeposit').disabled, null, { timeout: 6000 });
    await page.click('#btnSubmitDeposit');
    await page.waitForSelector('#stakeConfirm:not(.hidden)', { timeout: 5000 });
    await page.click('#stakeConfirmOk');
    await page.waitForFunction((ref) => navigator.clipboard.readText().then((t) => t.includes(`ref=${ref}`)), bob.address, { timeout: 6000 });

    // Banker raw vault copy button copies exact poa1... bank address
    await page.click('#btnCopyBankerAddr');
    await page.waitForFunction(() => document.getElementById('btnCopyBankerAddr')?.getAttribute('data-state') === 'copied', null, { timeout: 3000 });
    assert.equal((await page.evaluate(() => navigator.clipboard.readText())).trim(), app.engine.bankAddress);

    // Back to Play CTA restores /
    await page.click('#btnBankerBackPlay');
    await page.waitForFunction(() => window.location.pathname === '/' && document.body.getAttribute('data-active-view') === 'play', null, { timeout: 5000 });
    assert.equal(await page.locator('#playPanel').isVisible(), true);

    await context.close();
  } finally {
    await browser.close();
    await app.close();
  }
});
