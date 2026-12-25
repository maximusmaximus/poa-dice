// @ts-nocheck
/**
 * Browser e2e smoke test (headless Chrome via playwright-core).
 *
 * Runs ONLY against a local server on 127.0.0.1 with a mocked minepoa.com explorer.
 * Nothing here touches the live site or the real chain, and no real keys are used:
 * every signer is a throwaway keypair generated inside this test.
 *
 * Covers: clean top section (no dev-signer box, no shared-key endpoint), footer link,
 * copy-prompt buttons for every action with exact args, enabled/disabled edge cases
 * (bank 0, bank cannot cover the count, chain down, bad input), server-side rejection
 * of oversize batches (MCP + HTTP), concurrent reservations, MCP bank tools, live page
 * updates without reload (SSE) with measured latency, the polling fallback, the standalone
 * Latest rolls module and the site-wide notice row under the header (CHAIN DOWN).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiceServer } from '../src/server.mjs';
import { genKeypair, signRaw } from '../src/crypto-poa.mjs';
import { BankrollEngine, DEV_RESERVE_ADDRESS } from '../src/bankroll-engine.mjs';

function findBrowserBinary() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  const winRoots = [
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.LOCALAPPDATA,
  ].filter(Boolean);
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
const ADMIN = 'browser-e2e-admin';
let chromium = null;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  chromium = null;
}
const haveBrowser = Boolean(chromium) && fs.existsSync(CHROME);
if (!haveBrowser && process.env.REQUIRE_BROWSER) throw new Error(`Browser e2e required but Chrome/playwright-core missing (${CHROME})`);
const skip = haveBrowser ? false : (!chromium ? 'playwright-core not installed' : `headless Chrome not found at ${CHROME}`);

const latency = {};
const shotsDir = process.env.E2E_SCREENSHOT_DIR || '';

function tmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-browser-${tag}-`));
}

async function startServer({ bootstrap = '100000.000000', balances = {}, chainDown = () => false } = {}) {
  const app = createDiceServer({
    dataDir: tmp('srv'),
    initialBootstrapPoa: bootstrap,
    requireChain: true,
    chainCacheMs: 0,
    adminToken: ADMIN,
    chainFetch: async (address) => {
      if (chainDown()) throw new Error('mock minepoa.com down');
      return { address, balance: balances[address] ?? '0.000000' };
    },
  });
  const info = await app.listen(0, '127.0.0.1');
  balances[app.engine.bankAddress] = balances[app.engine.bankAddress] ?? bootstrap ?? '0.000000';
  balances[DEV_RESERVE_ADDRESS] = balances[DEV_RESERVE_ADDRESS] ?? '10.000000';
  return { app, url: info.url, close: () => app.close() };
}

let rpcId = 0;
async function mcp(url, name, args = {}) {
  const res = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json();
  const text = body.result?.content?.[0]?.text || '{}';
  return { isError: Boolean(body.result?.isError), data: JSON.parse(text), raw: body };
}

async function openPage(browser, url) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()} @ ${m.location()?.url || ''}`); });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('[data-roll-count]:not([disabled])').length > 0 || /0 available|CHAIN DOWN|unreachable/i.test(document.getElementById('promptBlockReason')?.textContent || ''), null, { timeout: 10000 });
  return { page, context, errors };
}

async function setInput(page, sel, value) {
  await page.fill(sel, '');
  await page.fill(sel, value);
  await page.dispatchEvent(sel, 'input');
}

async function countStates(page) {
  return page.$$eval('[data-roll-count]', (els) => Object.fromEntries(els.map((e) => [e.dataset.rollCount, !e.disabled])));
}

async function clipboard(page) {
  const text = await page.evaluate(() => navigator.clipboard.readText());
  return text.replace(/\r\n/g, '\n');
}

test('browser e2e: clean top, prompts, edge cases, MCP tools and live updates', { skip, timeout: 120000 }, async (t) => {
  const player = genKeypair();
  const staker = genKeypair();
  const balances = { [player.address]: '1000000.000000', [staker.address]: '500000.000000' };
  let down = false;
  const srv = await startServer({ balances, chainDown: () => down });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    const { page, errors } = await openPage(browser, srv.url);

    await t.test('first visit opens Simple View (slider, minimal fields, copy icon, top-right Advanced play) -> Advanced Intro -> Proceed to Full View', async () => {
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-play-mode')), 'simple');
      assert.equal(await page.isVisible('#btnOpenAdvanced'), true, 'Advanced play button visible top-right');
      assert.equal(await page.isVisible('#btnSwitchSimpleView'), false, 'Simple view button hidden while in Simple View');
      assert.equal(await page.isVisible('#diceSlider'), true, 'slider visible in Simple View');
      assert.equal(await page.isVisible('#wagerInput'), true, 'wager visible in Simple View');
      assert.equal(await page.isVisible('#playerAddressInput'), true, 'optional address visible in Simple View');
      assert.equal(await page.isVisible('#promptPreview'), true, 'generated prompt visible in Simple View');
      assert.equal(await page.isVisible('#btnCopyPrompt'), true, 'Copy prompt CTA visible in Simple View');
      assert.equal(await page.isVisible('#btnCopyPromptIcon'), true, 'Copy prompt icon button visible in Simple View');
      for (const hiddenSel of ['.stat-strip', '#watchLiveBanner', '#sectionNav', '#rollsPanel', '#feedPanel', '#mcpPanel', '#legalNotice', '#rollStage']) {
        assert.equal(await page.isVisible(hiddenSel), false, `${hiddenSel} stays hidden in Simple View`);
      }
      // Copy prompt directly from Simple View via the copy icon button
      await page.waitForFunction(() => !document.getElementById('btnCopyPromptIcon').disabled, null, { timeout: 6000 });
      await page.click('#btnCopyPromptIcon');
      await page.waitForFunction(() => /Copied/.test(document.getElementById('btnCopyPromptIconText').textContent), null, { timeout: 5000 });
      assert.match(await clipboard(page), /dice_batch_roll/);
      if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'simple-view.png'), fullPage: false });

      // Click top-right "Advanced play" -> opens fully agentic intro modal with live copy prompt & Proceed CTA
      await page.click('#btnOpenAdvanced');
      await page.waitForSelector('#advancedIntroModal:not(.hidden)', { timeout: 5000 });
      const introText = await page.textContent('#advancedIntroModal');
      assert.match(introText, /FULLY AGENTIC/i);
      assert.match(introText, /Welcome to Advanced Play/i);
      assert.match(await page.textContent('#advancedIntroPromptPreview'), /dice_batch_roll/);
      if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'advanced-intro.png'), fullPage: false });
      await page.evaluate(() => navigator.clipboard.writeText('untouched'));
      await page.click('#btnIntroCopyPrompt');
      await page.waitForFunction(() => /Copied/.test(document.getElementById('btnIntroCopyPromptText').textContent), null, { timeout: 5000 });
      assert.match(await clipboard(page), /dice_batch_roll/);

      // Escape closes intro and restores focus to Advanced play button
      await page.keyboard.press('Escape');
      await page.waitForSelector('#advancedIntroModal.hidden', { state: 'attached', timeout: 5000 });
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btnOpenAdvanced');

      // Re-open and click "Proceed to Full View" -> switches to Full View & persists choice
      await page.click('#btnOpenAdvanced');
      await page.waitForSelector('#advancedIntroModal:not(.hidden)', { timeout: 5000 });
      await page.click('#advancedIntroProceed');
      await page.waitForSelector('#advancedIntroModal.hidden', { state: 'attached', timeout: 5000 });
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-play-mode')), 'full');
      assert.equal(await page.evaluate(() => localStorage.getItem('poaDice.playMode')), 'full');
      assert.equal(await page.evaluate(() => localStorage.getItem('poaDice.advancedIntroSeen')), '1');
      assert.equal(await page.isVisible('#mcpPanel'), true, 'Full View reveals MCP panel');
      assert.equal(await page.isVisible('#feedPanel'), true, 'Full View reveals Live Feed');
      assert.equal(await page.isVisible('#btnSwitchSimpleView'), true, 'Full View shows Simple view toggle');

      // Toggling back to Simple View and clicking "Advanced play" a second time skips the already-seen intro
      await page.click('#btnSwitchSimpleView');
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-play-mode')), 'simple');
      await page.click('#btnOpenAdvanced');
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-play-mode')), 'full');
      assert.equal(await page.isVisible('#advancedIntroModal'), false, 'Advanced intro shows only once');

      // "? Guide" button in Full View re-opens the agentic guide anytime
      assert.equal(await page.isVisible('#btnOpenAgentGuide'), true, '? Guide button visible in Full View');
      await page.click('#btnOpenAgentGuide');
      await page.waitForSelector('#advancedIntroModal:not(.hidden)', { timeout: 5000 });
      assert.match(await page.textContent('#advancedIntroProceed'), /Back to Full View/);
      await page.click('#advancedIntroProceed');
      await page.waitForSelector('#advancedIntroModal.hidden', { state: 'attached', timeout: 5000 });
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-play-mode')), 'full');
    });

    await t.test('top section is clean: dev-signer box removed, edge badge kept, footer links the repo', async () => {
      for (const id of ['activeWalletAddr', 'btnNewWallet', 'btnToggleOfflineMode', 'btnRollDice', 'btnSweepDev', 'btnRotateSeed', 'btnAdvanceEpoch', 'walletSpendable']) {
        assert.equal(await page.$(`#${id}`), null, `#${id} must not exist`);
      }
      const html = await page.content();
      assert.ok(!/New Dev Signer|Offline Mode/i.test(html), 'no dev signer / offline mode UI');
      assert.match(await page.textContent('#walletVipBadge'), /Edge\)/);
      assert.ok(await page.isVisible('.site-header #walletVipBadge'));
      const href = await page.getAttribute('.site-footer a#repoLink', 'href');
      assert.equal(href, 'https://github.com/maximusmaximus/poa-dice');
      assert.doesNotMatch(await page.textContent('.site-footer'), /Built with/);
      const seed = await page.inputValue('#clientSeedInput');
      assert.match(seed, /^poa-seed-[0-9a-f]{12}-[0-9a-z]+$/, 'client seed is randomized at startup');
      assert.doesNotMatch(await page.content(), /tessellate-agent-seed/);
      if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'top.png'), clip: { x: 0, y: 0, width: 1400, height: 1000 } });
    });

    await t.test('MCP has its own panel below the feed (no tab) and the emoji logo changes on every load', async () => {
      assert.equal(await page.$('[data-feed-tab="mcp"]'), null, 'MCP is no longer a feed tab');
      assert.equal(await page.$('#feedTabMcp'), null);
      assert.ok(await page.isVisible('#mcpPanel.panel'), 'MCP panel visible without clicking anything');
      assert.match(await page.textContent('#mcpPanel .panel-title'), /MCP/);
      for (const id of ['mcpEndpointPre', 'offlineBanner', 'liveOfflineCommand', 'btnCopyOfflineCmd']) {
        assert.ok(await page.isVisible(`#mcpPanel #${id}`), `#${id} lives in the MCP panel`);
      }
      const feedBox = await page.locator('.panel-feed').boundingBox();
      const mcpBox = await page.locator('#mcpPanel').boundingBox();
      assert.ok(mcpBox.y >= feedBox.y + feedBox.height - 1, 'MCP panel sits below the feed');
      // Feed tabs still switch (chat/bets/verify only)
      await page.click('[data-feed-tab="bets"]');
      assert.ok(await page.isVisible('#feedTabBets'));
      await page.click('[data-feed-tab="chat"]');
      assert.ok(await page.isVisible('#feedTabChat'));
      // Logo: a new emoji combo each load, never the same as the previous load
      const seen = [];
      for (let i = 0; i < 4; i += 1) {
        const logo = (await page.textContent('#brandLogo')).trim();
        assert.ok(logo.length > 0 && /\p{Extended_Pictographic}/u.test(logo), `emoji logo: ${logo}`);
        assert.equal(await page.evaluate(() => localStorage.getItem('poaDice.brandLogo')), logo);
        if (seen.length) assert.notEqual(logo, seen[seen.length - 1], 'logo changes on reload');
        seen.push(logo);
        if (i < 3) {
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForFunction((prev) => document.getElementById('brandLogo').textContent.trim() !== prev, logo, { timeout: 5000 });
        }
      }
      assert.equal(await page.getAttribute('#brandLogo', 'aria-hidden'), 'true');
    });

    await t.test('latest rolls is its own module; site-wide notices sit in one full row right under the header', async () => {
      const layout = await page.evaluate(() => {
        const rolls = document.getElementById('rollsPanel');
        const list = document.getElementById('inlineRollHistory');
        const header = document.querySelector('.site-header');
        const notices = document.getElementById('siteNotices');
        const cs = getComputedStyle(list);
        return {
          rollsTag: rolls?.tagName,
          rollsIsPanel: rolls?.classList.contains('panel'),
          rollsParentIsGrid: rolls?.parentElement?.classList.contains('workspace-grid'),
          rollsInsidePlay: Boolean(rolls?.closest('.panel-dice')),
          listInRolls: rolls?.contains(list),
          countInRolls: rolls?.contains(document.getElementById('inlineHistoryCount')),
          listMaxHeight: cs.maxHeight,
          listOverflowY: cs.overflowY,
          afterHeader: header?.nextElementSibling?.id,
          noticeIds: [...(notices?.children || [])].map((e) => e.id),
          noticesWidth: notices?.getBoundingClientRect().width,
          gridWidth: document.querySelector('.workspace-grid').getBoundingClientRect().width,
        };
      });
      assert.equal(layout.rollsTag, 'SECTION');
      assert.equal(layout.rollsIsPanel, true, 'latest rolls is a panel of its own');
      assert.equal(layout.rollsParentIsGrid, true, 'latest rolls is a top-level module in the grid');
      assert.equal(layout.rollsInsidePlay, false, 'latest rolls is not nested in the roll builder');
      assert.equal(layout.listInRolls, true);
      assert.equal(layout.countInRolls, true);
      assert.notEqual(layout.listMaxHeight, 'none', 'latest rolls list has a bounded height');
      assert.match(layout.listOverflowY, /auto|scroll/, 'latest rolls list scrolls inside its module');
      assert.match(await page.textContent('#rollsPanel .panel-title'), /Latest rolls/);
      assert.equal(layout.afterHeader, 'siteNotices', 'notice row comes directly after the header');
      for (const id of ['chainDownNotice', 'ledgerPausedBanner', 'legalNotice']) assert.ok(layout.noticeIds.includes(id), `#${id} lives in the notice row`);
      assert.ok(layout.noticesWidth >= layout.gridWidth - 1, 'notice row spans the full page width');
      assert.equal(await page.isVisible('#chainDownNotice'), false, 'no CHAIN DOWN notice while the chain is up');
    });

    await t.test('/api/wallet/dev and /api/wallet/generate are not publicly served; the browser never sends privkeys', async () => {
      for (const [method, p] of [['GET', '/api/wallet/dev'], ['POST', '/api/wallet/dev'], ['POST', '/api/wallet/generate']]) {
        const r = await fetch(srv.url + p, { method });
        assert.equal(r.status, 404, `${method} ${p}`);
        assert.ok(!/privkey|priv_key/i.test(await r.text()));
      }
      const appJs = await (await fetch(`${srv.url}/app.js`)).text();
      assert.ok(!appJs.includes('/api/wallet/dev'));
      assert.ok(!/privkey\s*:/.test(appJs), 'app.js must not put privkey in a request body');
    });

    await t.test('roll prompt for every count (1/5/100/1000) with exact args, preview and Copied state', async () => {
      const sent = [];
      page.on('request', (r) => r.method() === 'POST' && sent.push(r.postData() || ''));
      await setInput(page, '#wagerInput', '2.000000');
      await setInput(page, '#clientSeedInput', 'e2e-seed-1');
      await page.waitForTimeout(400);
      for (const n of [1, 5, 100, 1000]) {
        await page.click(`[data-roll-count="${n}"]`);
        await page.waitForFunction(() => !document.getElementById('btnCopyPrompt').disabled);
        await page.click('#btnCopyPrompt');
        await page.waitForFunction(() => /Copied/.test(document.getElementById('btnCopyPromptText').textContent));
        const text = await clipboard(page);
        assert.match(text, new RegExp(`${srv.url.replace(/[./]/g, '\\$&')}/mcp`));
        assert.match(text, /dice_quote_batch/);
        assert.match(text, /dice_batch_roll/);
        assert.match(text, new RegExp(`"count": ${n}\\b`));
        assert.match(text, /"amount_poa": "2\.000000"/);
        assert.match(text, /"client_seed": "e2e-seed-1"/);
        assert.match(text, new RegExp(`"max_total_spend_poa": "${(2 * n).toFixed(6)}"`));
        assert.match(text, /Spend cap: never send more than/);
        assert.match(text, /Stop condition/);
        // exact unsigned transfer spec: no guessing for the agent
        const bankAddr = (await (await fetch(`${srv.url}/api/health`)).json()).bankAddress;
        assert.match(text, new RegExp(n === 1 ? 'exactly 1 minepoa transfer' : `exactly ${n} separate minepoa transfers`));
        assert.match(text, /- chain id \(cid\): poa-mainnet-1/);
        assert.ok(text.includes(`- to (bank address): ${bankAddr}`), 'bank address spelled out');
        assert.match(text, /- amount: 2\.000000 POA/);
        assert.match(text, /- memo \(exact, byte for byte\): DICE1:BET:under:\d+:e2e-seed-1/);
        assert.match(text, new RegExp(`- count: ${n} transfer`));
        assert.match(text, /plus "signed_txs"/);
        assert.match(text, /tx_templates/);
        assert.match(text, /"wait_seconds": 60/);
        assert.match(text, /waits up to 60 s[\s\S]*payout txids[\s\S]*server seed hash/);
        assert.match(text, /PENDING_CONFIRMATION[\s\S]*tx_status/);
        assert.match(text, /My PoA address: not given[\s\S]*final edge may be lower/);
        assert.ok(!/"address"/.test(text), 'no address in the args when none is given');
        assert.match(text, /never add "privkey" unless I confirm/);
        assert.equal(await page.textContent('#promptPreview'), text, 'preview shows the copied prompt');
      }
      assert.ok(!sent.some((b) => /privkey/i.test(b)), 'no POST body from the page carries a private key');
      await page.click('[data-roll-count="1"]');
    });

    await t.test('disabled states: bad input, bank cannot cover the count, chain down', async () => {
      await setInput(page, '#clientSeedInput', 'bad seed!');
      await page.waitForFunction(() => document.getElementById('btnCopyPrompt').disabled);
      assert.match(await page.textContent('#promptBlockReason'), /Client seed/);
      await setInput(page, '#clientSeedInput', 'e2e-seed-1');
      await setInput(page, '#wagerInput', 'abc');
      await page.waitForFunction(() => document.getElementById('btnCopyPrompt').disabled);
      assert.match(await page.textContent('#promptBlockReason'), /Wager/);

      // 200 POA × 1000 = 200k worst case > 100k bank: only 1000 is off.
      await setInput(page, '#wagerInput', '200.000000');
      await page.waitForFunction(() => document.querySelector('[data-roll-count="1000"]').disabled && !document.querySelector('[data-roll-count="1"]').disabled);
      assert.deepEqual(await countStates(page), { 1: true, 5: true, 100: true, 1000: false });
      assert.match(await page.getAttribute('[data-roll-count="1000"]', 'title'), /bank only has|Kelly/);

      // Huge wager: Kelly cap blocks everything, with a reason.
      await setInput(page, '#wagerInput', '50000.000000');
      await page.waitForFunction(() => document.getElementById('btnCopyPrompt').disabled);
      assert.deepEqual(await countStates(page), { 1: false, 5: false, 100: false, 1000: false });
      assert.ok((await page.textContent('#promptBlockReason')).length > 10);

      down = true;
      try {
        await setInput(page, '#wagerInput', '1.000000');
        await page.waitForFunction(
          () => /CHAIN DOWN/.test(document.getElementById('promptBlockReason').textContent) && document.getElementById('btnCopyPrompt').dataset.downtime === '1',
          null,
          { timeout: 10000 }
        );
        // During chain/site downtime, users can still select counts and copy prompts while informed it's temporarily down
        assert.equal(await page.$eval('#btnCopyPrompt', (b) => b.disabled), false, 'roll prompt stays copyable while chain is down');
        assert.equal(await page.$eval('#btnSubmitDeposit', (b) => b.disabled), false, 'stake prompt stays copyable while chain is down');
        assert.equal(await page.$eval('#promptBlockReason', (el) => el.classList.contains('is-warn')), true, 'downtime inline notice uses calm warning style');
        assert.match(await page.textContent('#promptBlockReason'), /back shortly/i);
        assert.match(await page.textContent('#promptBlockReason'), /copy your prompt/i);
        await page.evaluate(() => navigator.clipboard.writeText('untouched'));
        await page.click('#btnCopyPrompt');
        await page.waitForFunction(() => /Copied.*back shortly/i.test(document.getElementById('btnCopyPromptText').textContent), null, { timeout: 10000 });
        const downPrompt = await clipboard(page);
        assert.match(downPrompt, /dice_batch_roll/);
        assert.match(downPrompt, /"amount_poa": "1\.000000"/);
        assert.match(downPrompt, /Downtime note:.*wait ~30 s and retry once/i, 'copied prompt includes downtime retry hint');
        // The CHAIN DOWN message shows once, site-wide, in the notice row directly under the header
        await page.waitForSelector('#siteNotices > #chainDownNotice:not(.hidden)', { timeout: 5000 });
        for (const other of ['#ledgerPausedBanner', '#vaultHoldNotice', '#ledgerDegradedNotice']) {
          assert.equal(await page.isVisible(other), false, `${other} stays hidden while #chainDownNotice is shown`);
        }
        assert.match(await page.textContent('#chainDownText'), /temporarily down.*back shortly/i);
        // Expandable technical details toggle exposes the raw chain diagnostic on click
        await page.waitForSelector('#chainDownNotice .notice-details:not(.hidden)', { timeout: 5000 });
        await page.click('#chainDownNotice .notice-details-toggle');
        assert.match(await page.textContent('#chainDownNotice .notice-details-text'), /minepoa\.com.*CHAIN DOWN/i);
        const pos = await page.evaluate(() => {
          const n = document.getElementById('chainDownNotice').getBoundingClientRect();
          const h = document.querySelector('.site-header').getBoundingClientRect();
          const s = document.querySelector('.stat-strip').getBoundingClientRect();
          const g = document.querySelector('.workspace-grid').getBoundingClientRect();
          return { top: n.top, headerBottom: h.bottom, stripTop: s.top, gridTop: g.top, width: n.width, gridWidth: g.width };
        });
        assert.ok(pos.top >= pos.headerBottom - 1 && pos.top < pos.stripTop && pos.top < pos.gridTop, `notice sits under the header, above every module: ${JSON.stringify(pos)}`);
        assert.ok(pos.width >= pos.gridWidth - 32 - 1, 'notice is a full-width row');
        if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'chain-down-notice.png'), fullPage: false });
      } finally {
        down = false;
      }
      await setInput(page, '#wagerInput', '1.000000');
      await page.waitForSelector('#chainDownNotice.hidden', { state: 'attached', timeout: 5000 });
      await page.waitForFunction(() => document.getElementById('promptBlockReason').classList.contains('hidden'), null, { timeout: 5000 });
      assert.doesNotMatch(await page.textContent('#promptPreview'), /Downtime note:/i, 'downtime retry hint clears once chain recovers');
    });

    await t.test('MCP initialize names the browser prompts as the entry point and lists the new tools', async () => {
      const init = await (await fetch(`${srv.url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) })).json();
      assert.match(init.result.instructions, /prompt/i);
      assert.match(init.result.instructions, /Copy prompt|copied/i);
      const list = await (await fetch(`${srv.url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) })).json();
      const names = list.result.tools.map((x) => x.name);
      for (const n of ['dice_quote_batch', 'dice_batch_roll', 'bank_claim_yield', 'bank_stake', 'bank_withdraw', 'dice_auto_strategy', 'chat_send']) assert.ok(names.includes(n), n);
    });

    await t.test('server rejects batches the bank cannot cover (MCP + HTTP) and keyless calls on a chain server', async () => {
      const big = { count: 1000, amount_poa: '200.000000', target_bps: 4950, direction: 'under', client_seed: 'big', max_total_spend_poa: '200000.000000', privkey: player.privkey };
      const r = await mcp(srv.url, 'dice_batch_roll', big);
      assert.equal(r.isError, true);
      assert.match(r.data.code || '', /bank_insufficient|kelly_cap/);
      const h = await fetch(`${srv.url}/api/action/batch-roll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(big) });
      assert.equal(h.status, 409);
      const noCap = await mcp(srv.url, 'dice_batch_roll', { ...big, count: 5, amount_poa: '1.000000', max_total_spend_poa: '1.000000' });
      assert.equal(noCap.isError, true, 'spend cap below count × wager is rejected');
      const keyless = await mcp(srv.url, 'dice_batch_roll', { count: 1, amount_poa: '1.000000', target_bps: 4950, direction: 'under', client_seed: 'k', max_total_spend_poa: '1.000000' });
      assert.equal(keyless.isError, true, 'chain-backed server needs the agent’s own signature');
      for (const p of ['/api/seed/rotate', '/api/dev/sweep', '/api/epoch/advance']) {
        assert.equal((await fetch(srv.url + p, { method: 'POST' })).status, 401, `${p} needs admin auth`);
      }
    });

    await t.test('live updates without reload: MCP roll and 5-roll batch (SSE), latency measured', async () => {
      await setInput(page, '#playerAddressInput', player.address);
      await page.waitForFunction(() => /Spendable/.test(document.getElementById('chainBalanceText').textContent));
      await page.evaluate(() => (window.__noReload = 'still-here'));
      const before = Number(await page.textContent('#statTotalBets'));
      const spendBefore = await page.textContent('#chainBalanceText');

      let t0 = Date.now();
      const one = await mcp(srv.url, 'dice_batch_roll', { count: 1, amount_poa: '1.000000', target_bps: 4950, direction: 'under', client_seed: 'live-1', max_total_spend_poa: '1.000000', privkey: player.privkey });
      assert.equal(one.isError, false, JSON.stringify(one.data).slice(0, 300));
      const txid = one.data.rolls[0].betTxid;
      await page.waitForSelector(`#inlineRollHistory [data-bet-txid="${txid}"]`, { timeout: 5000 });
      latency.singleRollHistoryMs = Date.now() - t0;
      await page.waitForFunction((b) => Number(document.getElementById('statTotalBets').textContent) === b + 1, before, { timeout: 5000 });
      latency.singleRollStatsMs = Date.now() - t0;
      assert.equal(await page.textContent('#rollDigits'), one.data.rolls[0].rollDisplay);

      t0 = Date.now();
      const five = await mcp(srv.url, 'dice_batch_roll', { count: 5, amount_poa: '1.000000', target_bps: 4950, direction: 'under', client_seed: 'live-5', max_total_spend_poa: '5.000000', privkey: player.privkey });
      assert.equal(five.isError, false);
      assert.equal(five.data.rolls.length, 5);
      await page.waitForFunction((b) => Number(document.getElementById('statTotalBets').textContent) === b + 6, before, { timeout: 5000 });
      latency.batch5StatsMs = Date.now() - t0;
      await page.waitForFunction(() => /Batch finished: 5\/5/.test(document.getElementById('batchProgress').textContent), null, { timeout: 5000 });
      for (const r of five.data.rolls) assert.ok(await page.$(`#liveBetsTableBody [data-bet-txid="${r.betTxid}"]`), 'bet in live table');
      await page.waitForFunction((s) => document.getElementById('chainBalanceText').textContent !== s, spendBefore, { timeout: 5000 });
      assert.equal(await page.evaluate(() => window.__noReload), 'still-here', 'page was not reloaded');
      if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'after-batch.png'), fullPage: false });
    });

    await t.test('every bank/action button builds the right prompt; MCP bank tools work locally; page updates live', async () => {
      // Switch to dedicated solo Banker view
      await page.click('#switchBankerView');
      await page.waitForSelector('#bankPanel', { state: 'visible', timeout: 5000 });
      // Stake (deposit + lock-up + referral)
      await page.click('[data-bank-tab="deposit"]');
      await setInput(page, '#depositAmountInput', '1000.000000');
      await page.fill('#lockEpochsInput', '3');
      await page.dispatchEvent('#lockEpochsInput', 'change');
      await setInput(page, '#referrerInput', staker.address);
      await page.waitForFunction(() => !document.getElementById('btnSubmitDeposit').disabled);
      // Lock-up warning: nothing is copied until the user confirms; Esc, Cancel and the backdrop close it
      await page.evaluate(() => navigator.clipboard.writeText('untouched'));
      for (const how of ['escape', 'cancel', 'backdrop']) {
        await page.click('#btnSubmitDeposit');
        await page.waitForSelector('#stakeConfirm:not(.hidden)');
        if (how === 'escape') await page.keyboard.press('Escape');
        if (how === 'cancel') await page.click('#stakeConfirmCancel');
        if (how === 'backdrop') await page.mouse.click(5, 5);
        await page.waitForSelector('#stakeConfirm.hidden', { state: 'attached' });
        assert.equal(await clipboard(page), 'untouched', `${how} must not copy the prompt`);
      }
      await page.click('#btnSubmitDeposit');
      await page.waitForSelector('#stakeConfirm:not(.hidden)');
      const dialog = await page.$eval('#stakeConfirm [role="dialog"]', (d) => ({ modal: d.getAttribute('aria-modal'), label: document.getElementById(d.getAttribute('aria-labelledby')).textContent }));
      assert.deepEqual(dialog, { modal: 'true', label: 'Your POA will be locked' });
      const modalText = await page.textContent('#stakeConfirm');
      assert.match(modalText, /Staking 1,000\.000000 POA/);
      assert.match(modalText, /3 epochs · about 3 hours/);
      assert.match(modalText, /Epoch 4 · about /);
      assert.match(modalText, /Principal locked\. Until epoch 4 standard principal withdrawals are refused/);
      assert.match(modalText, /From epoch 4 you can withdraw your full tokens with no lock slash/);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'stakeConfirmOk', 'focus moves into the dialog');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.getElementById('stakeConfirm').contains(document.activeElement)), true, 'focus is trapped');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.getElementById('stakeConfirm').contains(document.activeElement)), true, 'focus is trapped');
      if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'stake-lock-modal.png'), fullPage: false });
      await page.click('#stakeConfirmOk');
      await page.waitForSelector('#stakeConfirm.hidden', { state: 'attached' });
      await page.waitForFunction(() => navigator.clipboard.readText().then((t) => t !== 'untouched'));
      let text = await clipboard(page);
      assert.match(text, /bank_quote_deposit/);
      assert.match(text, /bank_stake/);
      assert.ok(text.includes(`My PoA address: ${player.address}`), 'address in the prompt');
      assert.ok(text.includes(`"address": "${player.address}"`), 'quote uses the address (VIP edge)');
      assert.match(text, /- amount: 1000\.000000 POA/);
      assert.ok(text.includes(`- memo (exact, byte for byte): DICE1:LP_ADD:epochs=3:ref=${staker.address}`), text);
      assert.match(text, /plus "signed_tx"/);
      assert.match(text, /tx_status[\s\S]*CONFIRMED/);
      assert.match(text, /"amount_poa": "1000\.000000"/);
      assert.match(text, /"lock_epochs": 3/);
      assert.match(text, new RegExp(`"referrer": "${staker.address}"`));
      // self-referral is rejected inline
      await setInput(page, '#referrerInput', player.address);
      await page.waitForFunction(() => document.getElementById('btnSubmitDeposit').disabled);
      assert.match(await page.textContent('#stakeReason'), /refer/i);
      await setInput(page, '#referrerInput', '');
      await page.waitForFunction(() => !document.getElementById('btnSubmitDeposit').disabled);

      // Withdraw / claim are off without a position
      await page.click('[data-bank-tab="withdraw"]');
      await page.waitForFunction(() => document.getElementById('btnSubmitWithdraw').disabled && document.getElementById('btnCopyClaim').disabled);
      assert.match(await page.textContent('#withdrawReason'), /position|shares/i);

      const navBefore = await page.textContent('#topBankNav');
      let t0 = Date.now();
      const stake = await mcp(srv.url, 'bank_stake', { amount_poa: '1000.000000', lock_epochs: 0, max_total_spend_poa: '1000.000000', privkey: player.privkey });
      assert.equal(stake.isError, false, JSON.stringify(stake.data).slice(0, 300));
      await page.waitForFunction((n) => document.getElementById('topBankNav').textContent !== n, navBefore, { timeout: 5000 });
      latency.stakeNavMs = Date.now() - t0;
      await page.waitForFunction(() => !document.getElementById('btnSubmitWithdraw').disabled, null, { timeout: 5000 });
      assert.notEqual(await page.textContent('#userRedeemablePoa'), '0.000000 POA');

      // With a position, a locked stake warns that the existing shares get locked too
      await page.click('[data-bank-tab="deposit"]');
      await page.waitForFunction(() => !document.getElementById('btnSubmitDeposit').disabled);
      await page.click('#btnSubmitDeposit');
      await page.waitForSelector('#stakeConfirm:not(.hidden)');
      assert.match(await page.textContent('#stakeConfirmBody'), /This also locks your existing [\d,.]+ POA in the vault until epoch 4\. A lock covers your whole position/);
      await page.keyboard.press('Escape');
      // Lock 0 into an unlocked position: lighter confirmation
      await page.fill('#lockEpochsInput', '0');
      await page.dispatchEvent('#lockEpochsInput', 'change');
      await page.waitForFunction(() => !document.getElementById('btnSubmitDeposit').disabled);
      await page.click('#btnSubmitDeposit');
      await page.waitForSelector('#stakeConfirm:not(.hidden)');
      assert.equal(await page.textContent('#stakeConfirmTitle'), 'Confirm your stake');
      assert.match(await page.textContent('#stakeConfirmBody'), /No lock: you can withdraw whenever you like/);
      await page.click('#stakeConfirmCancel');
      await page.click('[data-bank-tab="withdraw"]');

      await page.click('[data-withdraw-bps="5000"]');
      await page.waitForFunction(() => !document.getElementById('btnSubmitWithdraw').disabled);
      await page.click('#btnSubmitWithdraw');
      text = await clipboard(page);
      assert.match(text, /bank_quote_withdraw/);
      assert.match(text, /bank_withdraw/);
      assert.match(text, /"mode": "BPS"/);
      assert.match(text, /"bps": 5000/);
      assert.match(text, /- amount: 0\.000001 POA/);
      assert.match(text, /- memo \(exact, byte for byte\): DICE1:LP_WITHDRAW:BPS=5000/);

      // Generate yield deterministically: rolls pay incentive fees; the (admin) epoch advance compounds them.
      await mcp(srv.url, 'dice_batch_roll', { count: 100, amount_poa: '5.000000', target_bps: 4950, direction: 'under', client_seed: 'yield', max_total_spend_poa: '500.000000', privkey: staker.privkey });
      const adv = await fetch(`${srv.url}/api/epoch/advance`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}` } });
      assert.equal(adv.status, 200);
      const claimQ = await mcp(srv.url, 'bank_claim_yield', { dry_run: true, address: player.address });
      if (claimQ.data.valid) {
        await page.waitForFunction(() => !document.getElementById('btnCopyClaim').disabled, null, { timeout: 6000 });
        await page.click('#btnCopyClaim');
        text = await clipboard(page);
        assert.match(text, /bank_claim_yield/);
        const redeemBefore = await page.textContent('#userRedeemablePoa');
        t0 = Date.now();
        const claim = await mcp(srv.url, 'bank_claim_yield', { privkey: player.privkey });
        assert.equal(claim.isError, false, JSON.stringify(claim.data).slice(0, 300));
        await page.waitForFunction((v) => document.getElementById('userRedeemablePoa').textContent !== v, redeemBefore, { timeout: 6000 });
        latency.claimPositionMs = Date.now() - t0;
      } else {
        assert.match(claimQ.data.code || claimQ.data.reason || '', /yield/i, 'claim is rejected only for no yield');
      }

      t0 = Date.now();
      const wd = await mcp(srv.url, 'bank_withdraw', { mode: 'ALL', privkey: player.privkey });
      assert.equal(wd.isError, false, JSON.stringify(wd.data).slice(0, 300));
      await page.waitForFunction(() => document.getElementById('btnSubmitWithdraw').disabled, null, { timeout: 6000 });
      latency.withdrawButtonMs = Date.now() - t0;

      // Switch back to Play view for Auto-bet and Chat
      await page.click('#switchPlayView');
      await page.waitForSelector('#playPanel', { state: 'visible', timeout: 5000 });

      // Auto-bet
      await page.evaluate(() => document.querySelector('details.auto-step')?.setAttribute('open', ''));
      await page.selectOption('#autoStrategySelect', 'martingale_capped');
      await page.fill('#autoRollsInput', '4');
      await page.dispatchEvent('#autoRollsInput', 'change');
      await page.waitForFunction(() => !document.getElementById('btnCopyAutoPrompt').disabled);
      await page.click('#btnCopyAutoPrompt');
      text = await clipboard(page);
      assert.match(text, /dice_auto_strategy/);
      assert.match(text, /"strategy": "martingale_capped"/);
      assert.match(text, /"rolls": 4/);
      assert.match(text, /"max_total_spend_poa": "\d+\.\d{6}"/);
      assert.match(text, /only works with "privkey"[\s\S]*ONLY if I explicitly confirm/);
      await page.fill('#autoRollsInput', '99');
      await page.dispatchEvent('#autoRollsInput', 'change');
      await page.waitForFunction(() => document.getElementById('btnCopyAutoPrompt').disabled);
      await page.fill('#autoRollsInput', '4');
      await page.dispatchEvent('#autoRollsInput', 'change');
      const before = Number(await page.textContent('#statTotalBets'));
      const auto = await mcp(srv.url, 'dice_auto_strategy', { strategy: 'flat', base_wager_poa: '1.000000', target_bps: 4950, direction: 'under', rolls: 3, client_seed: 'auto', max_total_spend_poa: '3.000000', privkey: player.privkey });
      assert.equal(auto.isError, false, JSON.stringify(auto.data).slice(0, 300));
      await page.waitForFunction((b) => Number(document.getElementById('statTotalBets').textContent) >= b + 3, before, { timeout: 5000 });

      // Chat: read-only feed, no human posting, copy-paste "join with your agent" prompt
      await page.click('[data-feed-tab="chat"]');
      for (const id of ['chatForm', 'chatTextInput', 'chatSenderInput', 'chatIsAgentCheck', 'btnCopyChatPrompt']) {
        assert.equal(await page.$(`#${id}`), null, `#${id} must not exist`);
      }
      assert.equal(await page.$('#feedTabChat input, #feedTabChat textarea, #feedTabChat form'), null, 'no typing field in the chat');
      assert.match(await page.textContent('#chatJoinTitle'), /Join the chat with your agent/);
      assert.equal(await page.textContent('#chatJoinMcpUrl'), `${srv.url}/mcp`);
      await page.click('#btnCopyChatJoin');
      const chatText = await clipboard(page);
      assert.equal(chatText, await page.textContent('#chatJoinPreview'), 'preview shows exactly what is copied');
      assert.ok(chatText.includes(`MCP server: ${srv.url}/mcp`));
      assert.match(chatText, /`chat_read`[\s\S]*`chat_send`/);
      assert.match(chatText, /"signature": "<Base58 signature>"/);
      assert.match(chatText, /never send my private key/);
      assert.ok(!/"privkey":/.test(chatText), 'prompt never asks for a privkey argument');
      t0 = Date.now();
      const unsigned = await mcp(srv.url, 'chat_send', { text: 'unsigned hello', sender_name: 'E2E' });
      assert.equal(unsigned.isError, true);
      const viaKey = await mcp(srv.url, 'chat_send', { text: 'key hello', sender_name: 'E2E', privkey: player.privkey });
      assert.equal(viaKey.isError, true);
      assert.equal(viaKey.data.code, 'privkey_refused');
      const chat = await mcp(srv.url, 'chat_send', { text: 'signed hello', sender_name: 'E2E', address: player.address, signature: signRaw('signed hello', player.privRaw) });
      assert.equal(chat.isError, false, JSON.stringify(chat.data));
      await page.waitForFunction(() => /signed hello/.test(document.getElementById('chatMessagesList').textContent), null, { timeout: 5000 });
      assert.match(await page.textContent('#chatMessagesList'), /✓ SIG/);
      assert.ok(!/unsigned hello|key hello/.test(await page.textContent('#chatMessagesList')));
      latency.chatMs = Date.now() - t0;
      assert.equal(await page.evaluate(() => window.__noReload), 'still-here');
    });

    await t.test('your PoA address is saved on this device and restored after a reload; clearing it removes it', async () => {
      assert.equal(await page.evaluate(() => localStorage.getItem('poaDice.playerAddress')), player.address);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction((a) => document.getElementById('playerAddressInput').value === a, player.address, { timeout: 5000 });
      await page.waitForFunction(() => !document.getElementById('btnCopyPrompt').disabled, null, { timeout: 10000 });
      await page.waitForFunction((a) => document.getElementById('promptPreview').textContent.includes(`My PoA address: ${a}`), player.address, { timeout: 5000 });
      const preview = await page.textContent('#promptPreview');
      assert.ok(preview.includes(`"address": "${player.address}"`), 'roll quote args carry the saved address');
      await setInput(page, '#playerAddressInput', '');
      assert.equal(await page.evaluate(() => localStorage.getItem('poaDice.playerAddress')), null);
      await page.waitForFunction(() => /My PoA address: not given/.test(document.getElementById('promptPreview').textContent));
    });

    await t.test('the "Governance token utility only" notice closes with X and stays closed after a reload', async () => {
      await page.evaluate(() => localStorage.removeItem('poaDice.legalNoticeDismissed'));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#legalNotice', { state: 'visible' });
      assert.match(await page.textContent('#legalNotice'), /Governance token utility only/);
      assert.equal(await page.getAttribute('#legalNoticeClose', 'aria-label'), 'Close this notice');
      await page.click('#legalNoticeClose');
      assert.equal(await page.isVisible('#legalNotice'), false);
      assert.equal(await page.evaluate(() => localStorage.getItem('poaDice.legalNoticeDismissed')), '1');
      await page.reload({ waitUntil: 'domcontentloaded' });
      assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('legalNotice')).display), 'none', 'hidden on first paint after reload');
      await page.waitForFunction(() => document.getElementById('legalNotice').hidden === true, null, { timeout: 5000 });
      assert.equal(await page.isVisible('#legalNotice'), false);
      assert.equal(await page.getAttribute('.site-footer a#footerTermsLink', 'href'), '/terms.html', 'Terms stay reachable after closing');
      if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'legal-dismissed.png'), clip: { x: 0, y: 0, width: 1400, height: 400 } });
    });

    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await browser.close();
    await srv.close();
    console.log(`# live-update latency (MCP call -> DOM updated, ms): ${JSON.stringify(latency)}`);
  }
});

test('browser e2e: bankroll 0 disables every roll and auto-bet with a reason', { skip, timeout: 60000 }, async () => {
  const srv = await startServer({ bootstrap: null });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    const { page } = await openPage(browser, srv.url);
    await page.waitForFunction(() => /0 available/.test(document.getElementById('promptBlockReason').textContent), null, { timeout: 8000 });
    assert.deepEqual(await countStates(page), { 1: false, 5: false, 100: false, 1000: false });
    assert.ok(await page.$eval('#btnCopyPrompt', (b) => b.disabled));
    await page.waitForFunction(() => document.getElementById('btnCopyAutoPrompt').disabled);
    // Staking is still possible (that is how the bank gets funded)
    assert.equal(await page.$eval('#btnSubmitDeposit', (b) => b.disabled), false);
  } finally {
    await browser.close();
    await srv.close();
  }
});

test('browser e2e: polling fallback keeps the page live when /api/stream is blocked', { skip, timeout: 60000 }, async () => {
  const p = genKeypair();
  const srv = await startServer({ balances: { [p.address]: '1000.000000' } });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext();
    await context.route('**/api/stream', (r) => r.abort());
    const page = await context.newPage();
    await page.goto(srv.url);
    await page.waitForFunction(() => document.getElementById('statTotalBets').textContent === '0');
    const t0 = Date.now();
    const r = await mcp(srv.url, 'dice_batch_roll', { count: 1, amount_poa: '1.000000', target_bps: 4950, direction: 'under', client_seed: 'poll', max_total_spend_poa: '1.000000', privkey: p.privkey });
    assert.equal(r.isError, false);
    await page.waitForFunction(() => document.getElementById('statTotalBets').textContent === '1', null, { timeout: 8000 });
    latency.pollingFallbackMs = Date.now() - t0;
    console.log(`# polling-fallback latency (ms): ${latency.pollingFallbackMs}`);
  } finally {
    await browser.close();
    await srv.close();
  }
});

test('engine: concurrent batch reservations cannot oversubscribe the bank', async () => {
  const engine = new BankrollEngine({ dataDir: null, initialBootstrapPoa: '1000.000000', bootstrapAddress: DEV_RESERVE_ADDRESS });
  const avail = engine.availableBankrollMicros;
  engine.reserveExposure('A', (avail * 3n) / 4n);
  assert.throws(() => engine.reserveExposure('B', avail / 2n), (e) => e.status === 409);
  engine.releaseExposure('A', null);
  engine.reserveExposure('B', avail / 2n);
  engine.releaseExposure('B', null);
  assert.equal(engine.availableBankrollMicros, avail);
});
