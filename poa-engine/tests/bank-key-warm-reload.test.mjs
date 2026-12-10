// @ts-nocheck
/**
 * Warm serverless instance: the bank key is scrubbed from process.env after the first load,
 * but every later load in the same process (the web handler re-creating the dice server after a
 * close, a listen failure, or a loopback retry) must still find it.
 * All keys here are throwaway keys generated in this file. Nothing reads a real key.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { genKeypair } from '../src/crypto-poa.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcUrl = (f) => pathToFileURL(path.join(here, '..', 'src', f)).href;
const tmp = (t) => fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-warm-${t}-`));

/**
 * Run a scenario in a fresh child process whose environment carries ONLY a throwaway bank key
 * (the parent's POA_DICE_BANK_* values are never copied in), so each scenario starts with a
 * clean module-private retained key.
 */
function runScenario(name, body, extraEnv = {}) {
  const dir = tmp(name);
  const bank = genKeypair();
  const script = path.join(dir, 'scenario.mjs');
  fs.writeFileSync(
    script,
    `import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadBankWallet } from ${JSON.stringify(srcUrl('bank-key.mjs'))};
import { createWebHandler } from ${JSON.stringify(srcUrl('web-handler.mjs'))};
const BANK = process.env.POA_DICE_BANK_PRIVKEY || '';
const BANK_ADDRESS = ${JSON.stringify(bank.address)};
const DIR = ${JSON.stringify(dir)};
${body}
console.log('SCENARIO_OK');
`
  );
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, POA_DICE_BANK_PRIVKEY: bank.privkey, ...extraEnv };
  const r = spawnSync(process.execPath, [script], { env, encoding: 'utf8', timeout: 60000 });
  const out = `${r.stdout}\n${r.stderr}`;
  assert.ok(!out.includes(bank.privkey), 'bank key must never be printed');
  assert.equal(r.status, 0, `scenario ${name} failed:\n${out}`);
  assert.match(r.stdout, /SCENARIO_OK/);
  return bank;
}

test('bank key: two consecutive loads from process.env are both OK with the same address, and process.env is scrubbed after the first', () => {
  runScenario(
    'two-loads',
    `
const first = loadBankWallet();
assert.equal(first.status, 'OK');
assert.equal(first.source, 'env');
assert.equal(first.wallet.address, BANK_ADDRESS);
assert.equal(Object.prototype.hasOwnProperty.call(process.env, 'POA_DICE_BANK_PRIVKEY'), false, 'process.env scrubbed after first load');

const second = loadBankWallet();
assert.equal(second.status, 'OK', 'second load in the same process still finds the key');
assert.equal(second.wallet.address, first.wallet.address);
assert.equal(second.source, 'env');
const third = loadBankWallet({ env: process.env });
assert.equal(third.status, 'OK');
assert.equal(third.wallet.address, first.wallet.address);
`
  );
});

test('bank key: a caller-supplied env object never uses or fills the retained process key', () => {
  runScenario(
    'custom-env',
    `
// Before any process.env load: an empty custom env is still MISSING.
assert.equal(loadBankWallet({ env: {} }).status, 'BANK_KEY_MISSING');
assert.equal(loadBankWallet().status, 'OK');
assert.equal(Object.prototype.hasOwnProperty.call(process.env, 'POA_DICE_BANK_PRIVKEY'), false);
// After the scrub: a custom env object is judged on its own contents.
assert.equal(loadBankWallet({ env: {} }).status, 'BANK_KEY_MISSING');
assert.equal(loadBankWallet({ env: {}, allowEphemeral: true }).status, 'EPHEMERAL');
// A custom env that is a copy of process.env (without the key) is also not process.env.
assert.equal(loadBankWallet({ env: { ...process.env } }).status, 'BANK_KEY_MISSING');
// process.env itself still works.
assert.equal(loadBankWallet().wallet.address, BANK_ADDRESS);
`
  );
});

test('bank key: scrubEnv false leaves process.env alone and later loads still work', () => {
  runScenario(
    'noscrub',
    `
assert.equal(loadBankWallet({ scrubEnv: false }).status, 'OK');
assert.equal(process.env.POA_DICE_BANK_PRIVKEY, BANK);
delete process.env.POA_DICE_BANK_PRIVKEY;
assert.equal(loadBankWallet().wallet.address, BANK_ADDRESS);
`
  );
});

test('bank key: key-file fallback survives the key file disappearing between server creations', () => {
  runScenario(
    'keyfile',
    `
delete process.env.POA_DICE_BANK_PRIVKEY;
const file = path.join(DIR, 'wallet.json');
fs.writeFileSync(file, JSON.stringify({ address: BANK_ADDRESS, privkey: BANK }));
process.env.POA_DICE_BANK_KEY_FILE = file;
const first = loadBankWallet();
assert.equal(first.status, 'OK');
assert.equal(first.source, 'file');
fs.unlinkSync(file);
const second = loadBankWallet();
assert.equal(second.status, 'OK', 'retained key-file key used after the file vanished');
assert.equal(second.wallet.address, BANK_ADDRESS);
delete process.env.POA_DICE_BANK_KEY_FILE;
const third = loadBankWallet();
assert.equal(third.status, 'OK', 'retained key used even if the key-file env is gone too');
assert.equal(third.wallet.address, BANK_ADDRESS);
`
  );
});

test('bank key: POA_DICE_BANK_ADDRESS pin still applies to the retained key', () => {
  runScenario(
    'pin',
    `
process.env.POA_DICE_BANK_ADDRESS = BANK_ADDRESS;
assert.equal(loadBankWallet().status, 'OK');
assert.equal(loadBankWallet().status, 'OK');
`
  );
});

test('web handler: re-creating the dice server after invalidation is still not read-only', () => {
  runScenario(
    'webhandler',
    `
const { startMockMinepoa } = await import(${JSON.stringify(pathToFileURL(path.join(here, 'helpers', 'mock-minepoa.mjs')).href)});
const mock = await startMockMinepoa();
const handler = createWebHandler({
  serverOptions: { dataDir: path.join(DIR, 'data'), watcherMode: 'live', nodeUrl: mock.url, initialBootstrapPoa: null }
});
const health = async () => (await handler.handle(new Request('http://edge.local/api/health'))).json();
try {
  const h1 = await health();
  assert.equal(h1.settlement.status, 'OK', JSON.stringify(h1.settlement));
  assert.equal(h1.settlement.readOnly, false);
  assert.equal(h1.bankAddress, BANK_ADDRESS);
  assert.equal(Object.prototype.hasOwnProperty.call(process.env, 'POA_DICE_BANK_PRIVKEY'), false, 'first server scrubbed process.env');

  // Drop the running server the way a server 'close', listen failure or loopback retry does.
  await handler.close();

  const h2 = await health();
  assert.equal(h2.settlement.status, 'OK', 're-created server must not be BANK_KEY_MISSING: ' + JSON.stringify(h2.settlement));
  assert.equal(h2.settlement.readOnly, false);
  assert.equal(h2.bankAddress, BANK_ADDRESS);

  await handler.close();
  const h3 = await health();
  assert.equal(h3.settlement.status, 'OK');
  assert.equal(h3.bankAddress, BANK_ADDRESS);
} finally {
  await handler.close();
  await mock.close();
}
`
  );
});
