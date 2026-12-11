// @ts-nocheck
/**
 * End-to-end coverage for the 1,000-epoch staking CLI flags (`extend-lock` and `--force-early`
 * in both bin/poa-dice-cli.mjs and bin/poa-dice-cli.py) and headless Chrome staking guardrails
 * (synced deposit slider/presets + >100-epoch checkbox, Extend Lock tab + >100-epoch checkbox,
 * opt-in emergency early-exit toggle on locked withdrawals, and the 7-row milestone curve table).
 *
 * Runs strictly locally on 127.0.0.1 with throwaway Ed25519 wallets in os.tmpdir().
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDiceServer } from '../src/server.mjs';
import { genKeypair, toMicros } from '../src/crypto-poa.mjs';
import { DEV_RESERVE_ADDRESS } from '../src/bankroll-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = path.resolve(__dirname, '..');
const NODE_CLI = path.join(ENGINE_DIR, 'bin', 'poa-dice-cli.mjs');
const PY_CLI = path.join(ENGINE_DIR, 'bin', 'poa-dice-cli.py');

function findPython() {
  for (const bin of ['python3', 'python']) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return bin;
  }
  return null;
}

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

const PYTHON = findPython();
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

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-staking-${tag}-`));
}

function writeTempWallet(kp) {
  const dir = tmpDir('wallet');
  fs.writeFileSync(path.join(dir, 'key'), `${kp.privkey}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'address'), `${kp.address}\n`, { mode: 0o644 });
  return dir;
}

function runCli(bin, script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [script, ...args], {
      cwd: ENGINE_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${bin} ${script} ${args.join(' ')}`));
    }, 20000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      const raw = stdout.trim() || stderr.trim();
      let json = null;
      for (const candidate of [raw, stdout.trim(), stderr.trim().split(/\r?\n/)[0] || '']) {
        if (!candidate) continue;
        try {
          json = JSON.parse(candidate);
          break;
        } catch {
          // try next line/stream
        }
      }
      resolve({ status, stdout, stderr, raw, json });
    });
  });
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
  return { isError: Boolean(body.result?.isError), data: JSON.parse(text) };
}

test('CLI (Node + Python): extend-lock, --force-early withdraw/quote, tx-templates, and offline-tx', { timeout: 60000 }, async () => {
  const staker = genKeypair();
  const walletDir = writeTempWallet(staker);
  const balances = { [staker.address]: '10000.000000' };
  const app = createDiceServer({
    dataDir: tmpDir('cli-srv'),
    initialBootstrapPoa: '50000.000000',
    requireChain: true,
    chainCacheMs: 0,
    chainFetch: async (address) => ({ address, balance: balances[address] ?? '0.000000' }),
  });
  const info = await app.listen(0, '127.0.0.1');
  balances[app.engine.bankAddress] = '50000.000000';
  balances[DEV_RESERVE_ADDRESS] = '10.000000';

  try {
    // 1. Out-of-range lock horizons fail cleanly before hitting network/signing.
    for (const bad of ['0', '1001', '-5']) {
      const r = await runCli(process.execPath, NODE_CLI, ['extend-lock', '--server', info.url, '--wallet', walletDir, '--epochs', bad]);
      assert.equal(r.status, 1, `epochs=${bad} should exit 1: ${r.raw}`);
      assert.equal(r.json?.ok, false);
      assert.match(r.json?.error || '', /1\.\.1000/);
    }

    // 2. Seed a locked stake (10 epochs) via Node CLI.
    const stakeRes = await runCli(process.execPath, NODE_CLI, [
      'stake', '--server', info.url, '--wallet', walletDir, '--amount', '500.000000', '--epochs', '10',
    ]);
    assert.equal(stakeRes.status, 0, stakeRes.raw);
    assert.equal(stakeRes.json?.ok, true, stakeRes.raw);
    const posAfterStake = app.engine.getLpPosition(staker.address);
    assert.equal(posAfterStake.lockUntilEpoch, 11);

    // 3. extend-lock --dry-run previews memo and multiplier without mutating state.
    const dryRes = await runCli(process.execPath, NODE_CLI, [
      'extend-lock', '--server', info.url, '--wallet', walletDir, '--epochs', '500', '--dry-run',
    ]);
    assert.equal(dryRes.status, 0, dryRes.raw);
    assert.equal(dryRes.json?.valid, true, dryRes.raw);
    assert.equal(dryRes.json?.memo, 'DICE1:LP_LOCK:epochs=500');
    assert.equal(app.engine.getLpPosition(staker.address).lockUntilEpoch, 11);

    // 4. Live extend-lock signs a 0.000001 POA dust trigger locally and credits incentivePoolMicros (+1n).
    const poolBefore = app.engine.incentivePoolMicros;
    const extRes = await runCli(process.execPath, NODE_CLI, [
      'extend-lock', '--server', info.url, '--wallet', walletDir, '--epochs', '500',
    ]);
    assert.equal(extRes.status, 0, extRes.raw);
    assert.equal(extRes.json?.ok, true, extRes.raw);
    assert.equal(app.engine.getLpPosition(staker.address).lockUntilEpoch, 501);
    assert.equal(app.engine.incentivePoolMicros, poolBefore + 1n);

    // 5. tx-templates reflects both bank_extend_lock and --force-early on bank_withdraw.
    const tplLock = await runCli(process.execPath, NODE_CLI, [
      'tx-templates', '--server', info.url, '--wallet', walletDir, '--tool', 'bank_extend_lock', '--epochs', '750',
    ]);
    assert.equal(tplLock.status, 0, tplLock.raw);
    assert.equal(tplLock.json?.memo, 'DICE1:LP_LOCK:epochs=750', tplLock.raw);
    assert.equal(tplLock.json?.transfers?.[0]?.memo, 'DICE1:LP_LOCK:epochs=750', tplLock.raw);

    const tplForce = await runCli(process.execPath, NODE_CLI, [
      'tx-templates', '--server', info.url, '--wallet', walletDir, '--tool', 'bank_withdraw', '--force-early',
    ]);
    assert.equal(tplForce.status, 0, tplForce.raw);
    assert.equal(tplForce.json?.memo, 'DICE1:LP_WITHDRAW:ALL:force=1', tplForce.raw);
    assert.equal(tplForce.json?.transfers?.[0]?.memo, 'DICE1:LP_WITHDRAW:ALL:force=1', tplForce.raw);

    // 6. quote-withdraw rejects without --force-early and quotes decaying slash with --force-early.
    const qLocked = await runCli(process.execPath, NODE_CLI, [
      'quote-withdraw', '--server', info.url, '--wallet', walletDir,
    ]);
    assert.notEqual(qLocked.status, 0, qLocked.raw);
    assert.equal(qLocked.json?.ok, false, qLocked.raw);
    assert.match(qLocked.json?.error || qLocked.raw, /conviction-locked.*5\.50% slash/i);

    const qForced = await runCli(process.execPath, NODE_CLI, [
      'quote-withdraw', '--server', info.url, '--wallet', walletDir, '--force-early',
    ]);
    assert.equal(qForced.status, 0, qForced.raw);
    assert.equal(qForced.json?.valid, true, qForced.raw);
    assert.ok(toMicros(qForced.json?.earlyUnlockSlashPoa || '0') > 0n, `expected positive slash: ${qForced.raw}`);
    const expectedSlash = toMicros(qForced.json.earlyUnlockSlashPoa);

    // 7. Standard withdraw without --force-early fails while locked.
    const wdBlocked = await runCli(process.execPath, NODE_CLI, [
      'withdraw', '--server', info.url, '--wallet', walletDir,
    ]);
    assert.notEqual(wdBlocked.status, 0, `locked withdraw without --force-early should fail: ${wdBlocked.raw}`);
    assert.equal(app.engine.getLpPosition(staker.address).lockUntilEpoch, 501);

    // 8. Exercise Python wrapper offline-tx (LP_LOCK + LP_WITHDRAW --force-early) and live --force-early withdraw.
    if (PYTHON) {
      const offLock = await runCli(PYTHON, PY_CLI, [
        'offline-tx', '--offline', '--wallet', walletDir, '--to', app.engine.bankAddress,
        '--action', 'LP_LOCK', '--epochs', '1000',
      ]);
      assert.equal(offLock.status, 0, offLock.raw);
      assert.equal(offLock.json?.memo, 'DICE1:LP_LOCK:epochs=1000');
      assert.equal(offLock.json?.signedTransaction?.body?.amount, '0.000001');

      const offForce = await runCli(PYTHON, PY_CLI, [
        'offline-tx', '--offline', '--wallet', walletDir, '--to', app.engine.bankAddress,
        '--action', 'LP_WITHDRAW', '--bps', '5000', '--force-early',
      ]);
      assert.equal(offForce.status, 0, offForce.raw);
      assert.equal(offForce.json?.memo, 'DICE1:LP_WITHDRAW:BPS=5000:force=1');
      assert.equal(offForce.json?.signedTransaction?.body?.amount, '0.000001');

      const poolPreExit = app.engine.incentivePoolMicros;
      const wdForced = await runCli(PYTHON, PY_CLI, [
        'withdraw', '--server', info.url, '--wallet', walletDir, '--force-early',
      ]);
      assert.equal(wdForced.status, 0, wdForced.raw);
      assert.equal(wdForced.json?.ok, true, wdForced.raw);
      assert.equal(app.engine.incentivePoolMicros, poolPreExit + expectedSlash);
      const afterExit = app.engine.getLpPosition(staker.address);
      assert.equal(afterExit.hasPosition, false, JSON.stringify(afterExit));
      assert.equal(afterExit.lockUntilEpoch || 0, 0);
      assert.equal(afterExit.shares, '0');
    } else {
      const poolPreExit = app.engine.incentivePoolMicros;
      const wdForced = await runCli(process.execPath, NODE_CLI, [
        'withdraw', '--server', info.url, '--wallet', walletDir, '--force-early',
      ]);
      assert.equal(wdForced.status, 0, wdForced.raw);
      assert.equal(app.engine.incentivePoolMicros, poolPreExit + expectedSlash);
      const afterExit = app.engine.getLpPosition(staker.address);
      assert.equal(afterExit.hasPosition, false, JSON.stringify(afterExit));
      assert.equal(afterExit.lockUntilEpoch || 0, 0);
    }
  } finally {
    await app.close();
  }
});

test('browser e2e: Extend Lock tab, >100-epoch confirmation guards, opt-in early-exit toggle, and milestone curve table', { skip: browserSkip, timeout: 90000 }, async () => {
  const player = genKeypair();
  const balances = { [player.address]: '10000.000000' };
  const app = createDiceServer({
    dataDir: tmpDir('ui-srv'),
    initialBootstrapPoa: '50000.000000',
    requireChain: true,
    chainCacheMs: 0,
    chainFetch: async (address) => ({ address, balance: balances[address] ?? '0.000000' }),
  });
  const info = await app.listen(0, '127.0.0.1');
  balances[app.engine.bankAddress] = '50000.000000';
  balances[DEV_RESERVE_ADDRESS] = '10.000000';
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: info.url });
    const page = await context.newPage();
    await page.goto(`${info.url}/banker`, { waitUntil: 'domcontentloaded' });

    // Connect throwaway player address directly in the solo Banker wallet bar (read-only).
    await page.fill('#bankerAddressInput', player.address);
    await page.dispatchEvent('#bankerAddressInput', 'input');
    await page.dispatchEvent('#bankerAddressInput', 'change');
    await page.waitForFunction(() => /Spendable/.test(document.getElementById('bankerBalanceText')?.textContent || ''), null, { timeout: 10000 });

    // 1. Deposit tab: default lock (10 epochs) keeps >100 guard hidden and CTA enabled.
    await page.fill('#depositAmountInput', '500');
    await page.dispatchEvent('#depositAmountInput', 'input');
    await page.waitForFunction(() => !document.getElementById('btnSubmitDeposit').disabled, null, { timeout: 6000 });
    assert.equal(await page.locator('#confirmLongLockWrap').isHidden(), true);

    // Preset 500 syncs slider + numeric box, reveals guard checkbox, and disables Submit until checked.
    await page.click('[data-set-lock="500"]');
    assert.equal(await page.inputValue('#lockEpochsInput'), '500');
    assert.equal(await page.inputValue('#lockEpochsNumber'), '500');
    await page.waitForFunction(
      () => !document.getElementById('confirmLongLockWrap').classList.contains('hidden') && document.getElementById('btnSubmitDeposit').disabled,
      null,
      { timeout: 6000 }
    );
    await page.check('#confirmLongLock');
    await page.waitForFunction(() => !document.getElementById('btnSubmitDeposit').disabled, null, { timeout: 6000 });

    // Dropping back to 50 hides the guard and keeps Submit enabled.
    await page.click('[data-set-lock="50"]');
    assert.equal(await page.inputValue('#lockEpochsNumber'), '50');
    await page.waitForFunction(
      () => document.getElementById('confirmLongLockWrap').classList.contains('hidden') && !document.getElementById('btnSubmitDeposit').disabled,
      null,
      { timeout: 6000 }
    );

    // 2. Extend Lock tab before staking: disabled with reason.
    await page.click('[data-bank-tab="lock"]');
    assert.equal(await page.locator('#bankTabLock').isVisible(), true);
    await page.waitForFunction(() => document.getElementById('btnExtendLock').disabled, null, { timeout: 6000 });
    assert.match(await page.textContent('#extendLockReason'), /position|shares|stake/i);

    // Stake 500 POA locked for 10 epochs via MCP; wait for live SSE position update.
    const staked = await mcp(info.url, 'bank_stake', {
      amount_poa: '500.000000',
      lock_epochs: 10,
      max_total_spend_poa: '500.000000',
      privkey: player.privkey,
    });
    assert.equal(staked.isError, false, JSON.stringify(staked.data));

    // Default extend horizon (250 epochs > 100) reveals confirmation guard and disables #btnExtendLock.
    await page.waitForFunction(
      () => !document.getElementById('confirmLongExtendWrap').classList.contains('hidden') && document.getElementById('btnExtendLock').disabled,
      null,
      { timeout: 8000 }
    );

    // Selecting 500 syncs slider + numeric input, shows 2.90x preview, unlocks CTA once checked, and copies prompt.
    await page.click('[data-set-extend-lock="500"]');
    assert.equal(await page.inputValue('#extendLockInput'), '500');
    assert.equal(await page.inputValue('#extendLockNumber'), '500');
    assert.match(await page.textContent('#extendLockPreview'), /2\.90x/);
    await page.waitForFunction(() => document.getElementById('btnExtendLock').disabled, null, { timeout: 6000 });
    await page.check('#confirmLongExtend');
    await page.waitForFunction(() => !document.getElementById('btnExtendLock').disabled, null, { timeout: 6000 });

    await page.evaluate(() => navigator.clipboard.writeText('untouched'));
    await page.click('#btnExtendLock');
    await page.waitForFunction(() => navigator.clipboard.readText().then((t) => t !== 'untouched'), null, { timeout: 6000 });
    const extPrompt = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(extPrompt, /bank_extend_lock/);
    assert.ok(extPrompt.includes('DICE1:LP_LOCK:epochs=500'), extPrompt);

    // Selecting 50 (<= 100, still > remaining 10) hides guard checkbox and keeps #btnExtendLock enabled.
    await page.click('[data-set-extend-lock="50"]');
    await page.waitForFunction(
      () => document.getElementById('confirmLongExtendWrap').classList.contains('hidden') && !document.getElementById('btnExtendLock').disabled,
      null,
      { timeout: 6000 }
    );

    // 3. Withdraw tab: opt-in early-exit toggle is visible for locked positions and required to enable withdraw.
    await page.click('[data-bank-tab="withdraw"]');
    await page.waitForFunction(
      () => !document.getElementById('forceEarlyExitWrap').classList.contains('hidden') && document.getElementById('btnSubmitWithdraw').disabled,
      null,
      { timeout: 8000 }
    );
    assert.match(await page.textContent('#withdrawReason'), /lock/i);

    await page.check('#forceEarlyExit');
    await page.waitForFunction(() => !document.getElementById('btnSubmitWithdraw').disabled, null, { timeout: 8000 });
    await page.evaluate(() => navigator.clipboard.writeText('untouched'));
    await page.click('#btnSubmitWithdraw');
    await page.waitForFunction(() => navigator.clipboard.readText().then((t) => t !== 'untouched'), null, { timeout: 6000 });
    const forcePrompt = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(forcePrompt, /bank_withdraw/);
    assert.match(forcePrompt, /"force_early": true/);
    assert.ok(forcePrompt.includes('DICE1:LP_WITHDRAW:ALL:force=1'), forcePrompt);

    // Forced full exit clears the lock; SSE hides #forceEarlyExitWrap again.
    const exited = await mcp(info.url, 'bank_withdraw', {
      mode: 'ALL',
      force_early: true,
      privkey: player.privkey,
    });
    assert.equal(exited.isError, false, JSON.stringify(exited.data));
    await page.waitForFunction(
      () => document.getElementById('forceEarlyExitWrap').classList.contains('hidden'),
      null,
      { timeout: 8000 }
    );

    // 4. Staking Incentives tab displays all 7 milestone curve rows (0 -> 1.00x through 1,000 -> 4.00x).
    await page.click('[data-bank-tab="incentives"]');
    const curveRows = await page.$$eval('#incentiveCurveBody tr', (rows) => rows.map((r) => r.textContent.trim()));
    assert.equal(curveRows.length, 7);
    assert.match(curveRows[0], /^0.*1\.00x.*10%.*0\.00%/);
    assert.match(curveRows[4], /^250.*2\.15x.*15%.*3\.25%/);
    assert.match(curveRows[6], /^1,000.*4\.00x.*4\.40x.*15%.*10\.00%/);

    await context.close();
  } finally {
    await browser.close();
    await app.close();
  }
});
