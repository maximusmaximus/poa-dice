// @ts-nocheck
/**
 * Comprehensive headless Chrome browser inspection suite (Playwright).
 *
 * Verifies production web & crypto-app best practices against local ephemeral 127.0.0.1 servers:
 *  1. Strict CSP compliance (zero `securitypolicyviolation`, console, page, or HTTP 4xx/5xx errors)
 *     on both `/` and `/terms.html`
 *  2. Multi-viewport responsive layout inspection (Desktop 1440x900, Tablet 768x1024, Mobile 390x844):
 *     zero horizontal overflow, zero clipped panels, zero duplicate DOM IDs, all form controls labeled,
 *     zero orphan <label> tags
 *  3. Accessibility & keyboard interaction: tablist ArrowLeft/ArrowRight/Home/End navigation on both
 *     Bankroll & Live Feed tablists, Stake modal ARIA dialog + Escape dismissal + focus restoration
 *  4. Offline WebCrypto provably-fair roll verifier fallback matches Node `verifyRoll()` bit-for-bit
 *     when `/api/verify` is unreachable
 *  5. Live bet row click auto-populates Verify tab; chat scroll position is preserved when scrolled up
 *  6. Vault-hold (`VAULT HOLD` / `READ-ONLY`) displays `#vaultHoldNotice` and non-live header chip
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiceServer } from '../src/server.mjs';
import { DEV_RESERVE_ADDRESS } from '../src/bankroll-engine.mjs';
import { genKeypair, signRaw } from '../src/crypto-poa.mjs';
import { hashServerSeed, verifyRoll } from '../src/provably-fair.mjs';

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
  throw new Error(`Browser inspection required but Chrome/playwright-core missing (${CHROME})`);
}
const skip = haveBrowser ? false : !chromium ? 'playwright-core not installed' : `headless Chrome not found at ${CHROME}`;
const shotsDir = process.env.INSPECT_SCREENSHOT_DIR || '';

const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-inspect-${tag}-`));

async function bootServer(opts = {}) {
  const balances = {};
  const app = createDiceServer({
    dataDir: tmp('srv'),
    initialBootstrapPoa: '100000.000000',
    requireChain: true,
    chainSettlement: false,
    chainCacheMs: 0,
    chainFetch: async (address) => ({ address, balance: balances[address] ?? '500.000000', txs: [] }),
    ...opts
  });
  const info = await app.listen(0, '127.0.0.1');
  balances[app.engine.bankAddress] = '100000.000000';
  balances[DEV_RESERVE_ADDRESS] = '12.345678';
  return { app, url: info.url, close: () => app.close() };
}

test('browser inspection: responsive viewports, strict CSP, a11y, keyboard nav, offline WebCrypto verify, modal & chat scroll', { skip }, async (t) => {
  const srv = await bootServer();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  // Seed realistic activity: 15 chat messages + 5 rolls so feed, chat scroll, and bet-to-verify click are populated
  const alice = genKeypair();
  for (let i = 1; i <= 15; i++) {
    const text = `Agent telemetry update #${i} - bankroll healthy`;
    const cr = await fetch(`${srv.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, address: alice.address, signature: signRaw(text, alice.privRaw), senderName: 'InspectorBot' })
    });
    assert.equal(cr.status, 200, `seed chat ${i}`);
  }
  const rr = await (
    await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dice_batch_roll',
          arguments: { count: 5, amount_poa: '1.000000', target_bps: 4950, direction: 'under', client_seed: 'inspect-seed', max_total_spend_poa: '5.000000', privkey: alice.privkey }
        }
      })
    })
  ).json();
  assert.equal(rr.result?.isError, false, JSON.stringify(rr));

  try {
    const viewports = [
      { name: 'wide', width: 1920, height: 1080, capture: false },
      { name: 'desktop', width: 1440, height: 900, capture: true },
      { name: 'laptop', width: 1024, height: 768, capture: true },
      { name: 'tablet', width: 768, height: 1024, capture: true },
      { name: 'mobile', width: 390, height: 844, capture: true },
      { name: 'compact', width: 360, height: 780, capture: true }
    ];

    await t.test('multi-viewport layout, CSP, console/network errors, and DOM accessibility audit', async () => {
      for (const vp of viewports) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: srv.url });
        const page = await context.newPage();
        const cspViolations = [];
        const consoleErrors = [];
        const pageErrors = [];
        const failedRequests = [];

        await page.addInitScript(() => {
          window.__cspViolations = [];
          document.addEventListener('securitypolicyviolation', (e) => {
            window.__cspViolations.push({
              violatedDirective: e.violatedDirective,
              blockedURI: e.blockedURI,
              sourceFile: e.sourceFile,
              lineNumber: e.lineNumber
            });
          });
        });
        page.on('console', (m) => {
          if (m.type() === 'error') consoleErrors.push(m.text());
        });
        page.on('pageerror', (e) => pageErrors.push(String(e)));
        page.on('response', (res) => {
          if (res.status() >= 400 && !res.url().includes('/api/verify')) {
            failedRequests.push(`${res.status()} ${res.url()}`);
          }
        });

        await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(
          () =>
            document.querySelectorAll('[data-roll-count]:not([disabled])').length > 0 &&
            !document.getElementById('btnCopyPrompt')?.disabled &&
            document.getElementById('sseStatusText')?.textContent === 'CHAIN LIVE',
          null,
          { timeout: 10000 }
        );
        // Allow button opacity transition to settle before capturing screenshots
        await page.waitForTimeout(180);

        // First-visit Simple View audit (minimal slider + prompt + top-right Advanced play)
        const simpleAudit = await page.evaluate(() => {
          const vw = window.innerWidth;
          const titleRect = document.querySelector('.brand-title')?.getBoundingClientRect();
          const statusRect = document.getElementById('sseStatusBadge')?.getBoundingClientRect();
          const advRect = document.getElementById('btnOpenAdvanced')?.getBoundingClientRect();
          const copyRect = document.getElementById('btnCopyPrompt')?.getBoundingClientRect();
          const pin = document.getElementById('lastRollPin');
          const overlaps = (a, b) => {
            if (!a || !b || a.width <= 0 || b.width <= 0) return false;
            return Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
          };
          return {
            playMode: document.documentElement.getAttribute('data-play-mode'),
            docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
            advVisible: Boolean(advRect && advRect.width > 40 && advRect.height >= 32 && advRect.right <= vw + 2),
            advTopRightSameRow: Boolean(titleRect && advRect && Math.abs(titleRect.top - advRect.top) < 28 && advRect.left > titleRect.right - 2),
            headerOverlap: overlaps(titleRect, statusRect) || overlaps(titleRect, advRect) || overlaps(statusRect, advRect),
            lastRollPinHidden: !pin || getComputedStyle(pin).display === 'none',
            copyDisabled: Boolean(document.getElementById('btnCopyPrompt')?.disabled),
            copyHeight: copyRect ? copyRect.height : 0,
            copyBottom: copyRect ? copyRect.bottom : 9999,
            feedHidden: getComputedStyle(document.getElementById('feedPanel')).display === 'none',
            mcpHidden: getComputedStyle(document.getElementById('mcpPanel')).display === 'none',
            statHidden: getComputedStyle(document.querySelector('.stat-strip')).display === 'none',
            cspViolations: window.__cspViolations || []
          };
        });
        if (shotsDir && vp.capture) {
          fs.mkdirSync(shotsDir, { recursive: true });
          await page.screenshot({ path: path.join(shotsDir, `inspect-${vp.name}-simple-top.png`), fullPage: false, caret: 'initial' });
        }
        assert.equal(simpleAudit.playMode, 'simple', `${vp.name}: fresh visit starts in Simple View`);
        assert.deepEqual(simpleAudit.cspViolations, [], `${vp.name} Simple View: zero CSP violations`);
        assert.ok(simpleAudit.docOverflow <= 1 && simpleAudit.bodyOverflow <= 1, `${vp.name} Simple View: zero overflow (doc=${simpleAudit.docOverflow}, body=${simpleAudit.bodyOverflow})`);
        assert.equal(simpleAudit.advVisible, true, `${vp.name} Simple View: top-right Advanced play button visible inside viewport`);
        assert.equal(simpleAudit.advTopRightSameRow, true, `${vp.name} Simple View: Advanced play stays in top-right header row`);
        assert.equal(simpleAudit.headerOverlap, false, `${vp.name} Simple View: zero header element collisions`);
        assert.equal(simpleAudit.lastRollPinHidden, true, `${vp.name} Simple View: #lastRollPin hidden`);
        assert.equal(simpleAudit.copyDisabled, false, `${vp.name} Simple View: Copy prompt active`);
        assert.ok(simpleAudit.copyHeight >= 44, `${vp.name} Simple View: Copy prompt button >= 44px`);
        assert.equal(simpleAudit.feedHidden, true, `${vp.name} Simple View: feed hidden`);
        assert.equal(simpleAudit.mcpHidden, true, `${vp.name} Simple View: MCP hidden`);
        assert.equal(simpleAudit.statHidden, true, `${vp.name} Simple View: stat strip hidden`);
        if (vp.width >= 1440) {
          assert.ok(simpleAudit.copyBottom <= vp.height, `${vp.name} Simple View: Copy prompt sits above the fold (bottom=${Math.round(simpleAudit.copyBottom)}px)`);
        }

        // Click "Advanced play" -> intro modal -> click "Proceed to Full View"
        await page.click('#btnOpenAdvanced');
        await page.waitForSelector('#advancedIntroModal:not(.hidden)', { timeout: 5000 });
        if (shotsDir && (vp.name === 'desktop' || vp.name === 'mobile')) {
          await page.screenshot({ path: path.join(shotsDir, `inspect-${vp.name}-intro.png`), fullPage: false, caret: 'initial' });
        }
        const introOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(introOverflow <= 1, `${vp.name} Advanced Intro: zero overflow (${introOverflow})`);
        await page.click('#advancedIntroProceed');
        await page.waitForFunction(() => document.documentElement.getAttribute('data-play-mode') === 'full', null, { timeout: 5000 });

        // Wait for live chat and rolls to render in Full View
        await page.waitForFunction(
          () => document.querySelectorAll('#chatMessagesList .chat-msg').length >= 10 && document.querySelectorAll('#liveBetsTableBody tr[data-bet-txid]').length >= 3,
          null,
          { timeout: 10000 }
        );

        const audit = await page.evaluate(() => {
          const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
          const bodyOverflow = document.body.scrollWidth - document.body.clientWidth;

          // Duplicate IDs check
          const idCounts = new Map();
          for (const el of document.querySelectorAll('[id]')) {
            idCounts.set(el.id, (idCounts.get(el.id) || 0) + 1);
          }
          const duplicateIds = [...idCounts.entries()].filter(([, n]) => n > 1).map(([id]) => id);

          // Orphan <label> check (every <label> must have a matching [for] target or wrap a control)
          const orphanLabels = [];
          for (const lbl of document.querySelectorAll('label')) {
            const forId = lbl.getAttribute('for');
            const hasNested = Boolean(lbl.querySelector('input, select, textarea'));
            const targetExists = Boolean(forId && document.getElementById(forId));
            if (!hasNested && !targetExists) {
              orphanLabels.push(lbl.textContent.trim());
            }
          }

          // Every visible input/select/textarea has an accessible name
          const unlabeledControls = [];
          for (const ctrl of document.querySelectorAll('input, select, textarea')) {
            const hasAria = Boolean(ctrl.getAttribute('aria-label') || ctrl.getAttribute('aria-labelledby'));
            const hasFor = Boolean(ctrl.id && document.querySelector(`label[for="${CSS.escape(ctrl.id)}"]`));
            const hasWrap = Boolean(ctrl.closest('label'));
            if (!hasAria && !hasFor && !hasWrap) {
              unlabeledControls.push(ctrl.id || ctrl.name || ctrl.tagName);
            }
          }

          // Check major panels stay within viewport width
          const clippedPanels = [];
          const vw = window.innerWidth;
          for (const p of document.querySelectorAll('.site-header, .site-notices, .stat-strip, .section-nav, .panel')) {
            const r = p.getBoundingClientRect();
            if (r.width > 0 && r.right > vw + 2) {
              clippedPanels.push({ cls: p.className, right: Math.round(r.right), vw });
            }
          }

          // Unified outer container edges across header inner, notices, stat strip, sticky nav, and workspace grid
          const bandSelectors = ['.site-header-inner', '.site-notices', '.stat-strip', '.section-nav-inner', '.workspace-grid'];
          const bandRects = bandSelectors.map((sel) => {
            const r = document.querySelector(sel)?.getBoundingClientRect();
            return { sel, left: r ? Math.round(r.left) : -1, right: r ? Math.round(r.right) : -1 };
          });

          // Zero accidental overlap among sibling grid tiles
          const overlappingTiles = [];
          for (const gridSel of ['.stat-strip', '.dice-stats-grid', '.count-picker', '.batch-summary']) {
            const kids = [...document.querySelectorAll(`${gridSel} > *`)].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
            for (let i = 0; i < kids.length; i++) {
              for (let j = i + 1; j < kids.length; j++) {
                const a = kids[i];
                const b = kids[j];
                const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                if (overlapX > 1 && overlapY > 1) {
                  overlappingTiles.push({ gridSel, i, j, overlapX: Math.round(overlapX), overlapY: Math.round(overlapY) });
                }
              }
            }
          }

          const rectOf = (sel) => {
            const r = document.querySelector(sel)?.getBoundingClientRect();
            return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } : null;
          };

          // Zero unexpected inline style attributes outside dynamic runtime slider visual elements
          const allowedInlineIds = new Set(['sliderTrackVisual', 'lastRollPin']);
          const unexpectedInlineStyles = [...document.querySelectorAll('[style]')]
            .filter((el) => !allowedInlineIds.has(el.id))
            .map((el) => el.id || el.className || el.tagName);

          return {
            docOverflow,
            bodyOverflow,
            duplicateIds,
            orphanLabels,
            unlabeledControls,
            clippedPanels,
            bandRects,
            overlappingTiles,
            unexpectedInlineStyles,
            rects: {
              playHeading: rectOf('#playPanel .panel-heading'),
              seedPill: rectOf('#playPanel .seed-pill'),
              playPanel: rectOf('#playPanel'),
              feedPanel: rectOf('#feedPanel'),
              mcpPanel: rectOf('#mcpPanel'),
              wagerInput: rectOf('#wagerInput'),
              mcpCli: rectOf('#headlessCliPre'),
              mcpDev: rectOf('#devReservePre'),
              copyPromptBtn: rectOf('#btnCopyPrompt')
            },
            bankerHidden: getComputedStyle(document.getElementById('bankerView')).display === 'none',
            activeView: document.body.getAttribute('data-active-view') || '',
            activeNavId: document.querySelector('.nav-group-play [data-section-link].active')?.getAttribute('data-section-link') || '',
            navClipped: (document.querySelector('.section-nav-inner')?.scrollWidth || 0) - (document.querySelector('.section-nav-inner')?.clientWidth || 0),
            cspViolations: window.__cspViolations || []
          };
        });

        cspViolations.push(...audit.cspViolations);
        if (shotsDir && vp.capture) {
          fs.mkdirSync(shotsDir, { recursive: true });
          await page.screenshot({ path: path.join(shotsDir, `inspect-${vp.name}-top.png`), fullPage: false, animations: 'disabled' });
          await page.screenshot({ path: path.join(shotsDir, `inspect-${vp.name}-full.png`), fullPage: true, animations: 'disabled' });
        }

        assert.deepEqual(cspViolations, [], `${vp.name}: zero CSP violations`);
        assert.deepEqual(consoleErrors, [], `${vp.name}: zero console errors`);
        assert.deepEqual(pageErrors, [], `${vp.name}: zero uncaught page errors`);
        assert.deepEqual(failedRequests, [], `${vp.name}: zero 4xx/5xx responses`);
        assert.ok(audit.docOverflow <= 1 && audit.bodyOverflow <= 1, `${vp.name}: zero horizontal overflow (doc=${audit.docOverflow}, body=${audit.bodyOverflow})`);
        assert.deepEqual(audit.duplicateIds, [], `${vp.name}: zero duplicate DOM IDs`);
        assert.deepEqual(audit.orphanLabels, [], `${vp.name}: zero orphan <label> elements`);
        assert.deepEqual(audit.unlabeledControls, [], `${vp.name}: every form control has an accessible name`);
        assert.deepEqual(audit.clippedPanels, [], `${vp.name}: zero clipped panels`);
        assert.deepEqual(audit.overlappingTiles, [], `${vp.name}: zero overlapping sibling tiles`);
        assert.deepEqual(audit.unexpectedInlineStyles, [], `${vp.name}: zero unexpected inline styles`);

        const refBand = audit.bandRects[0];
        for (const band of audit.bandRects) {
          assert.ok(
            Math.abs(band.left - refBand.left) <= 2 && Math.abs(band.right - refBand.right) <= 2,
            `${vp.name}: horizontal container alignment mismatch ${JSON.stringify(audit.bandRects)}`
          );
        }

        assert.equal(audit.activeView, 'play', `${vp.name}: / activates play view`);
        assert.equal(audit.bankerHidden, true, `${vp.name}: #bankerView is hidden on /`);
        assert.ok(audit.rects.mcpPanel.top >= audit.rects.feedPanel.bottom - 1, `${vp.name}: MCP panel below feed`);
        assert.ok(audit.rects.copyPromptBtn.height >= 44, `${vp.name}: primary copy prompt tap target >= 44px`);
        assert.ok(audit.rects.wagerInput.width >= 180, `${vp.name}: wager input retains comfortable width (${Math.round(audit.rects.wagerInput.width)}px)`);
        assert.ok(audit.rects.wagerInput.height <= 56, `${vp.name}: wager input stays single-line height (${Math.round(audit.rects.wagerInput.height)}px)`);
        assert.ok(audit.rects.mcpDev.top >= audit.rects.mcpCli.bottom - 1, `${vp.name}: MCP block 4 (dev reserve) appears below block 3 (CLI)`);
        assert.equal(audit.activeNavId, 'playPanel', `${vp.name}: Play jump pill active at top of page`);
        assert.ok(audit.navClipped <= 2, `${vp.name}: Play sticky jump nav pills fit without clipping (overflow=${audit.navClipped}px)`);

        if (vp.width >= 1440) {
          assert.ok(audit.rects.seedPill.left >= audit.rects.playHeading.right - 2, `${vp.name}: seed pill stays on header right without wrapping`);
          assert.ok(Math.abs(audit.rects.playPanel.bottom - audit.rects.feedPanel.bottom) <= 4, `${vp.name}: play and feed panels align along bottom edge`);
          assert.ok(audit.rects.copyPromptBtn.bottom <= vp.height, `${vp.name}: Copy prompt CTA sits fully above the ${vp.height}px fold (bottom=${Math.round(audit.rects.copyPromptBtn.bottom)}px)`);
        }

        // Also inspect the solo /banker view under strict CSP on this viewport
        await page.goto(`${srv.url}/banker`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(
          () => document.body.getAttribute('data-active-view') === 'banker' && document.getElementById('sseStatusText')?.textContent === 'CHAIN LIVE',
          null,
          { timeout: 10000 }
        );
        const bankerAudit = await page.evaluate(() => {
          const rectOf = (sel) => {
            const r = document.querySelector(sel)?.getBoundingClientRect();
            return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } : null;
          };
          const vw = window.innerWidth;
          const clipped = [];
          for (const p of document.querySelectorAll('.site-header, .site-notices, .stat-strip, .section-nav, .banker-hero, .banker-wallet-bar, #bankPanel')) {
            const r = p.getBoundingClientRect();
            if (r.width > 0 && r.right > vw + 2) clipped.push({ cls: p.className, right: Math.round(r.right), vw });
          }
          const bandRects = ['.site-header-inner', '.site-notices', '.stat-strip', '.section-nav-inner', '.workspace-grid'].map((sel) => {
            const r = document.querySelector(sel)?.getBoundingClientRect();
            return { sel, left: r ? Math.round(r.left) : -1, right: r ? Math.round(r.right) : -1 };
          });
          const overlappingTiles = [];
          for (const gridSel of ['.stat-strip', '.banker-feature-grid']) {
            const kids = [...document.querySelectorAll(`${gridSel} > *`)].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
            for (let i = 0; i < kids.length; i++) {
              for (let j = i + 1; j < kids.length; j++) {
                const overlapX = Math.min(kids[i].right, kids[j].right) - Math.max(kids[i].left, kids[j].left);
                const overlapY = Math.min(kids[i].bottom, kids[j].bottom) - Math.max(kids[i].top, kids[j].top);
                if (overlapX > 1 && overlapY > 1) overlappingTiles.push({ gridSel, i, j });
              }
            }
          }
          const meta = (attr, name) => document.querySelector(`meta[${attr}="${name}"]`)?.getAttribute('content') || '';
          return {
            docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
            clipped,
            bandRects,
            overlappingTiles,
            playHidden: getComputedStyle(document.getElementById('playPanel')).display === 'none',
            navClipped: (document.querySelector('.section-nav-inner')?.scrollWidth || 0) - (document.querySelector('.section-nav-inner')?.clientWidth || 0),
            rects: {
              bankerHero: rectOf('#bankerHero'),
              bankHeading: rectOf('#bankPanel .panel-heading'),
              bankTag: rectOf('#bankPanel .badge-header-tag'),
              bankControls: rectOf('#bankTabDeposit .bank-split-controls'),
              bankQuote: rectOf('#bankTabDeposit .quote-preview-card'),
              depositInput: rectOf('#depositAmountInput'),
              copyStakeBtn: rectOf('#btnSubmitDeposit')
            },
            ogImage: meta('property', 'og:image'),
            twitterCard: meta('name', 'twitter:card'),
            cspViolations: window.__cspViolations || []
          };
        });
        if (shotsDir && vp.capture) {
          await page.screenshot({ path: path.join(shotsDir, `inspect-${vp.name}-banker-top.png`), fullPage: false, animations: 'disabled' });
        }
        assert.deepEqual(bankerAudit.cspViolations, [], `${vp.name} /banker: zero CSP violations`);
        assert.ok(bankerAudit.docOverflow <= 1 && bankerAudit.bodyOverflow <= 1, `${vp.name} /banker: zero overflow (doc=${bankerAudit.docOverflow}, body=${bankerAudit.bodyOverflow})`);
        assert.deepEqual(bankerAudit.clipped, [], `${vp.name} /banker: zero clipped panels`);
        assert.deepEqual(bankerAudit.overlappingTiles, [], `${vp.name} /banker: zero overlapping tiles`);
        assert.equal(bankerAudit.playHidden, true, `${vp.name} /banker: #playPanel hidden`);
        assert.ok(bankerAudit.rects.bankerHero.height >= 80, `${vp.name} /banker: hero banner visible`);
        assert.ok(bankerAudit.rects.copyStakeBtn.height >= 44, `${vp.name} /banker: primary copy stake tap target >= 44px`);
        assert.ok(bankerAudit.rects.depositInput.height <= 56, `${vp.name} /banker: deposit input stays single-line height (${Math.round(bankerAudit.rects.depositInput.height)}px)`);
        assert.ok(bankerAudit.navClipped <= 2, `${vp.name} /banker: sticky nav fits without clipping (overflow=${bankerAudit.navClipped}px)`);
        assert.match(bankerAudit.ogImage, /\/og-banker\.jpg$/, `${vp.name} /banker: og:image points to og-banker.jpg`);
        assert.equal(bankerAudit.twitterCard, 'summary_large_image', `${vp.name} /banker: X/Twitter summary_large_image card`);
        const refBankerBand = bankerAudit.bandRects[0];
        for (const band of bankerAudit.bandRects) {
          assert.ok(
            Math.abs(band.left - refBankerBand.left) <= 2 && Math.abs(band.right - refBankerBand.right) <= 2,
            `${vp.name} /banker: horizontal container alignment mismatch ${JSON.stringify(bankerAudit.bandRects)}`
          );
        }
        if (vp.width >= 1440) {
          assert.ok(bankerAudit.rects.bankTag.left >= bankerAudit.rects.bankHeading.right - 2, `${vp.name} /banker: bank badge stays on header right without wrapping`);
          assert.ok(bankerAudit.rects.bankQuote.left >= bankerAudit.rects.bankControls.right - 2, `${vp.name} /banker: bank deposit calculator uses side-by-side split`);
        }

        // Also inspect /terms.html under strict CSP on this viewport
        await page.goto(`${srv.url}/terms.html`, { waitUntil: 'domcontentloaded' });
        const termsAudit = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          cspViolations: window.__cspViolations || [],
          inlineStyles: document.querySelectorAll('[style]').length,
          title: document.title
        }));
        assert.ok(termsAudit.overflow <= 1, `${vp.name} /terms.html overflow=${termsAudit.overflow}`);
        assert.deepEqual(termsAudit.cspViolations, [], `${vp.name} /terms.html zero CSP violations`);
        assert.equal(termsAudit.inlineStyles, 0, `${vp.name} /terms.html zero inline styles`);
        assert.match(termsAudit.title, /Terms/);

        await page.goto('about:blank').catch(() => {});
        await context.close();
      }
    });

    await t.test('interactive audit: keyboard tablist navigation, stake modal Escape/focus, chat scroll preservation, bet-row verify & offline WebCrypto fallback', async () => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: srv.url });
      const page = await context.newPage();
      await page.goto(`${srv.url}/?mode=full`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () => document.querySelectorAll('#chatMessagesList .chat-msg').length >= 10 && document.querySelectorAll('#liveBetsTableBody tr[data-bet-txid]').length >= 3,
        null,
        { timeout: 10000 }
      );

      // 1. Skip link & sticky quick-jump navigation links on Play view
      assert.equal(await page.getAttribute('.skip-link', 'href'), '#playPanel');
      const navTargets = await page.$$eval('.nav-group-play [data-section-link]', (els) =>
        els.map((el) => ({ id: el.getAttribute('data-section-link'), exists: Boolean(document.getElementById(el.getAttribute('data-section-link'))) }))
      );
      assert.equal(navTargets.length, 4);
      assert.ok(navTargets.every((x) => x.exists), `all play section-nav targets exist: ${JSON.stringify(navTargets)}`);
      await page.click('.nav-group-play [data-section-link="feedPanel"]');
      assert.equal(await page.getAttribute('.nav-group-play [data-section-link="feedPanel"]', 'aria-current'), 'location');

      // 1b. Switch to dedicated /banker page for Bankroll tablist keyboard navigation & Stake modal Escape/focus
      await page.click('#switchBankerView');
      await page.waitForFunction(() => document.body.getAttribute('data-active-view') === 'banker' && window.location.pathname === '/banker', null, { timeout: 5000 });
      const firstBankTab = page.locator('[data-bank-tab="deposit"]');
      await firstBankTab.focus();
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.getAttribute('[data-bank-tab="lock"]', 'aria-selected'), 'true');
      assert.equal(await page.locator('#bankTabLock').isVisible(), true);
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.getAttribute('[data-bank-tab="withdraw"]', 'aria-selected'), 'true');
      assert.equal(await page.locator('#bankTabWithdraw').isVisible(), true);
      await page.keyboard.press('End');
      assert.equal(await page.getAttribute('[data-bank-tab="incentives"]', 'aria-selected'), 'true');
      await page.keyboard.press('Home');
      assert.equal(await page.getAttribute('[data-bank-tab="deposit"]', 'aria-selected'), 'true');

      await page.waitForFunction(() => !document.getElementById('btnSubmitDeposit').disabled, null, { timeout: 5000 });
      await page.click('#btnSubmitDeposit');
      await page.waitForSelector('#stakeConfirm:not(.hidden)', { timeout: 5000 });
      assert.equal(await page.getAttribute('#stakeConfirm .modal-card', 'role'), 'dialog');
      assert.equal(await page.getAttribute('#stakeConfirm .modal-card', 'aria-modal'), 'true');
      await page.keyboard.press('Escape');
      await page.waitForSelector('#stakeConfirm.hidden', { state: 'attached', timeout: 5000 });
      const activeIdAfterEsc = await page.evaluate(() => document.activeElement?.id || '');
      assert.equal(activeIdAfterEsc, 'btnSubmitDeposit', 'Escape restores focus to opener button');

      // Return to Play view via top nav switch
      await page.click('#switchPlayView');
      await page.waitForFunction(() => document.body.getAttribute('data-active-view') === 'play' && window.location.pathname === '/', null, { timeout: 5000 });

      // 1c. Quick-copy buttons for memo, stdio MCP, CLI, and pinned dev reserve address
      for (const [btnId, pattern] of [
        ['btnCopyMemo', /^DICE1:BET:(?:under|over):\d+:/],
        ['btnCopyMcpStdio', /^node src\/mcp-server\.mjs --stdio$/],
        ['btnCopyCli', /node bin\/poa-dice-replay\.mjs/],
        ['btnCopyDevAddr', new RegExp(`^${DEV_RESERVE_ADDRESS}$`)]
      ]) {
        await page.click(`#${btnId}`);
        await page.waitForFunction((id) => document.getElementById(id)?.getAttribute('data-state') === 'copied', btnId, { timeout: 3000 });
        const copied = (await page.evaluate(() => navigator.clipboard.readText())).trim();
        assert.match(copied, pattern, `#${btnId} copied expected text`);
      }

      // 1d. Inline clear-address button toggles visibility, clears localStorage, and returns focus
      assert.equal(await page.locator('#btnClearAddress').isVisible(), false, 'clear button hidden when address empty');
      await page.fill('#playerAddressInput', alice.address);
      await page.dispatchEvent('#playerAddressInput', 'input');
      assert.equal(await page.locator('#btnClearAddress').isVisible(), true, 'clear button visible when address entered');
      await page.click('#btnClearAddress');
      assert.equal(await page.inputValue('#playerAddressInput'), '');
      assert.equal(await page.evaluate(() => localStorage.getItem('poaDice.playerAddress')), null);
      assert.equal(await page.locator('#btnClearAddress').isVisible(), false);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'playerAddressInput');

      // 1e. Feed tablist keyboard navigation & clicking a latest-roll card loads Verify Roll
      await page.locator('[data-feed-tab="chat"]').focus();
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.getAttribute('[data-feed-tab="bets"]', 'aria-selected'), 'true');
      await page.keyboard.press('Home');
      assert.equal(await page.getAttribute('[data-feed-tab="chat"]', 'aria-selected'), 'true');
      await page.locator('#inlineRollHistory li[data-bet-txid]').first().click();
      assert.equal(await page.getAttribute('[data-feed-tab="verify"]', 'aria-selected'), 'true');
      assert.ok((await page.inputValue('#verifyBetTxid')).length > 10, 'latest roll card populates verifier');
      await page.click('[data-feed-tab="chat"]');

      // 3. Chat scroll preservation: scroll to top of chat list, trigger snapshot refresh, confirm scrollTop stays near 0
      const scrollAfterPoll = await page.evaluate(async () => {
        const list = document.getElementById('chatMessagesList');
        list.scrollTop = 0;
        const before = list.scrollTop;
        await new Promise((r) => setTimeout(r, 150));
        return { before, after: list.scrollTop, scrollHeight: list.scrollHeight, clientHeight: list.clientHeight };
      });
      assert.ok(scrollAfterPoll.scrollHeight > scrollAfterPoll.clientHeight, 'chat list is scrollable');
      assert.equal(scrollAfterPoll.after, 0, 'scrolling up in chat is preserved without snapping back to bottom');

      // 4. Click a bet row in Live Bets tab (non-link Payout cell) -> auto-fills Verify tab and switches to it
      await page.click('[data-feed-tab="bets"]');
      await page.locator('#liveBetsTableBody tr[data-bet-txid] td').last().click();
      assert.equal(await page.getAttribute('[data-feed-tab="verify"]', 'aria-selected'), 'true');
      assert.ok((await page.inputValue('#verifyBetTxid')).length > 10, 'bet txid auto-filled');

      // 5. Offline WebCrypto verifier fallback matches Node verifyRoll() bit-for-bit when /api/verify is offline
      const testSeed = 'deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567';
      const testSeedHash = hashServerSeed(testSeed);
      const testBetTxid = 'a'.repeat(64);
      const expected = verifyRoll({
        serverSeed: testSeed,
        serverSeedHash: testSeedHash,
        clientSeed: 'offline-webcrypto-test',
        nonce: 42,
        betTxid: testBetTxid,
        targetBps: 4950,
        direction: 'under'
      });

      await page.route('**/api/verify', (route) => route.abort('failed'));
      await page.fill('#verifyServerSeed', testSeed);
      await page.fill('#verifyServerSeedHash', testSeedHash);
      await page.fill('#verifyClientSeed', 'offline-webcrypto-test');
      await page.fill('#verifyNonce', '42');
      await page.fill('#verifyBetTxid', testBetTxid);
      await page.fill('#verifyTargetBps', '4950');
      await page.selectOption('#verifyDirection', 'under');
      await page.click('#btnRunVerify');
      await page.waitForFunction(
        () => /verifiedLocally/.test(document.getElementById('verifyResultPre').textContent || ''),
        null,
        { timeout: 5000 }
      );
      const browserOut = JSON.parse(await page.textContent('#verifyResultPre'));
      assert.equal(browserOut.valid, true);
      assert.equal(browserOut.seedHashMatches, true);
      assert.equal(browserOut.verifiedLocally, true);
      assert.equal(browserOut.serverSeedHash, expected.serverSeedHash);
      assert.equal(browserOut.hmacHex, expected.hmacHex);
      assert.equal(browserOut.uint64Value, expected.uint64Value);
      assert.equal(browserOut.rollBps, expected.rollBps);
      assert.equal(browserOut.rollDisplay, expected.rollDisplay);
      assert.equal(browserOut.targetDisplay, expected.targetDisplay);
      assert.equal(browserOut.winChanceBps, expected.winChanceBps);
      assert.equal(browserOut.won, expected.won);

      // 6. Security hygiene endpoints & headers (security.txt, robots.txt, favicon 204, HSTS on HTTPS, no wildcard CORS on admin)
      const secTxt = await fetch(`${srv.url}/.well-known/security.txt`);
      assert.equal(secTxt.status, 200);
      assert.match(await secTxt.text(), /Contact:/);

      const robots = await fetch(`${srv.url}/robots.txt`);
      assert.equal(robots.status, 200);
      assert.match(await robots.text(), /Disallow: \/api\/admin\//);

      const fav = await fetch(`${srv.url}/favicon.ico`);
      assert.equal(fav.status, 204);

      const httpsHtml = await fetch(`${srv.url}/`, { headers: { 'X-Forwarded-Proto': 'https' } });
      assert.equal(httpsHtml.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
      assert.equal(httpsHtml.headers.get('cross-origin-opener-policy'), 'same-origin');

      const adminPreflight = await fetch(`${srv.url}/api/admin/repayments/resolve`, { method: 'OPTIONS' });
      assert.equal(adminPreflight.headers.get('access-control-allow-origin'), null, 'admin preflight must NOT emit wildcard CORS');
      const adminDenied = await fetch(`${srv.url}/api/admin/repayments/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(adminDenied.headers.get('access-control-allow-origin'), null, 'admin response must NOT emit wildcard CORS');

      await context.close();
    });

    await t.test('vault-hold / read-only server shows VAULT HOLD / READ-ONLY header chip and #vaultHoldNotice', async () => {
      // Boot a chain-mode server WITHOUT a bank privkey -> enters READ-ONLY mode cleanly
      const roApp = createDiceServer({
        dataDir: tmp('ro'),
        watcherMode: 'live',
        bankEnv: {},
        storeEnv: {},
        chainCacheMs: 0,
        chainFetch: async (address) => ({ address, balance: '100.000000', txs: [] })
      });
      const roInfo = await roApp.listen(0, '127.0.0.1');
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: roInfo.url });
      const page = await context.newPage();
      try {
        await page.goto(roInfo.url, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(
          () => document.getElementById('sseStatusText')?.textContent === 'READ-ONLY',
          null,
          { timeout: 10000 }
        );
        await page.waitForSelector('#siteNotices > #vaultHoldNotice:not(.hidden)', { timeout: 5000 });
        const holdText = await page.textContent('#vaultHoldText');
        assert.ok(holdText.length > 10, `vault hold notice populated: ${holdText}`);
        assert.match(holdText, /back shortly/i, `vault hold notice is concise and reassuring: ${holdText}`);
        // Even in READ-ONLY / VAULT HOLD, users can still copy their prompt while informed the site is back shortly.
        await page.waitForFunction(
          () => !document.getElementById('btnCopyPrompt')?.disabled && document.getElementById('promptBlockReason')?.classList.contains('is-warn'),
          null,
          { timeout: 5000 }
        );
        assert.match(await page.textContent('#promptBlockReason'), /back shortly/i);
        await page.evaluate(() => navigator.clipboard.writeText('untouched'));
        await page.click('#btnCopyPrompt');
        await page.waitForFunction(() => /Copied.*back shortly/i.test(document.getElementById('btnCopyPromptText')?.textContent || ''), null, { timeout: 5000 });
        const copiedRo = await page.evaluate(() => navigator.clipboard.readText());
        assert.match(copiedRo, /dice_batch_roll/);
        assert.match(copiedRo, /Downtime note:.*wait ~30 s and retry once/i);
        // Expandable Details toggle on #vaultHoldNotice reveals read-only / hold diagnostic detail
        await page.waitForSelector('#vaultHoldNotice .notice-details:not(.hidden)', { timeout: 5000 });
        await page.click('#vaultHoldNotice .notice-details-toggle');
        assert.match(await page.textContent('#vaultHoldNotice .notice-details-text'), /read-only|BANK KEY|READ_ONLY/i);
        if (shotsDir) {
          await page.screenshot({ path: path.join(shotsDir, 'inspect-readonly-hold.png'), fullPage: false, animations: 'disabled' });
        }
      } finally {
        await context.close();
        await roApp.close();
      }
    });
  } finally {
    await browser.close();
    await srv.close();
  }
});
