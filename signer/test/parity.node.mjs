/**
 * Contract checks against poa-dice itself, all with freshly generated throwaway keys.
 * Run: node --test test/parity.node.mjs
 * POA_DICE_REPO points at a poa-dice checkout (default the repo root two levels up); each test is skipped when its file is absent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { importBankKey, signBody, txidOf } from '../src/poa.js';
import { transferBody } from '../src/policy.js';

const repo = process.env.POA_DICE_REPO || path.resolve(import.meta.dirname, '../..');
const ref = path.join(repo, 'poa-engine/src/crypto-poa.mjs');
const siteSigner = path.join(repo, 'poa-engine/src/remote-signer.mjs');
const engineFile = path.join(repo, 'poa-engine/src/bankroll-engine.mjs');

test('signer output is byte-identical to poa-dice buildSignedTransfer', { skip: !fs.existsSync(ref) && 'poa-dice checkout not found' }, async () => {
  const poa = await import(pathToFileURL(ref).href);
  for (let i = 0; i < 25; i++) {
    const w = poa.genKeypair(); // throwaway test key
    const to = poa.genKeypair().address;
    const params = {
      to,
      amount: (Math.random() * 1000).toFixed(6),
      memo: `DICE1:WIN:${'ab'.repeat(8)}:roll=${(Math.random() * 100).toFixed(2)}:payout=1.000000:ord=${'cd'.repeat(6)}${i % 2 ? ':repay=1' : ''}`,
      nonce: 1000 + i,
      parents: [poa.sha256hex('p' + i), poa.sha256hex('q' + i)],
      ts: 1795859838 + i,
      cid: 'poa-mainnet-1'
    };
    const expected = poa.buildSignedTransfer({ wallet: w, ...params });
    const { key, address } = await importBankKey(w.privkey);
    assert.equal(address, w.address);
    const body = transferBody({ ...params, amount: poa.fromMicros(poa.toMicros(params.amount)) }, address);
    body.sig = await signBody(body, key);
    assert.deepEqual(body, expected.body);
    assert.equal(await txidOf(body), expected.id);
    assert.ok(poa.verifyBody(body, w.address));
  }
});

test("a request made by poa-dice RemoteSigner passes this Worker's HMAC check and request validation", { skip: !fs.existsSync(siteSigner) && 'poa-dice remote-signer.mjs not found' }, async () => {
  const poa = await import(pathToFileURL(ref).href);
  const { RemoteSigner } = await import(pathToFileURL(siteSigner).href);
  const { verifyRequest } = await import('../src/auth.js');
  const { policyConfig, validateSignRequest } = await import('../src/policy.js');
  const secret = poa.sha256hex('test-secret-' + Math.random());
  const bank = poa.genKeypair();
  const player = poa.genKeypair();
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return new Response(JSON.stringify({ ok: false, error: 'CAPTURED' }), { status: 400 });
  };
  const s = new RemoteSigner({ url: 'https://signer.poadomains.link', secret, bankAddress: bank.address, fetchImpl });
  const sourceTxid = poa.sha256hex('src' + Math.random());
  const amountPoa = '19.600000';
  const kind = 'BET_WIN_PAYOUT';
  const orderId = poa.sha256hex(`${sourceTxid}:${kind}:${player.address}:${poa.toMicros(amountPoa).toString()}`).slice(0, 24);
  const memo = `DICE1:WIN:${sourceTxid.slice(0, 16)}:roll=12.34:payout=${amountPoa}:ord=${orderId.slice(0, 12)}`;
  await s.signTransfer({ orderId, gen: 0, kind, sourceTxid, to: player.address, amount: amountPoa, memo, nonce: 42, parents: [poa.sha256hex('a'), poa.sha256hex('b')], cid: 'poa-mainnet-1' }).catch(() => {});
  assert.equal(captured.url, 'https://signer.poadomains.link/v1/sign-transfer');
  const req = new Request(captured.url, { method: 'POST', headers: captured.init.headers, body: captured.init.body });
  const a = await verifyRequest(req, captured.init.body, [secret], { nowSec: Math.floor(Date.now() / 1000), windowSec: 60 });
  assert.equal(a.ok, true, a.reason);
  const n = await validateSignRequest(JSON.parse(captured.init.body), { cfg: policyConfig({}), bankAddress: bank.address, nowSec: Math.floor(Date.now() / 1000) });
  assert.equal(n.orderId, orderId);
  assert.equal(n.amount, amountPoa);
});

test("real poa-dice engine payouts (refund, 0.1% dev sweep) pass this Worker's validation as the dispatcher sends them", { skip: !fs.existsSync(engineFile) && 'poa-dice engine not found' }, async () => {
  const poa = await import(pathToFileURL(ref).href);
  const { BankrollEngine, DEV_RESERVE_ADDRESS } = await import(pathToFileURL(engineFile).href);
  const { policyConfig, validateSignRequest, DEV_RESERVE_ADDRESS: PINNED_DEV } = await import('../src/policy.js');
  assert.equal(DEV_RESERVE_ADDRESS, PINNED_DEV, 'dev reserve address unchanged');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signer-parity-'));
  const bank = poa.genKeypair();
  const engine = new BankrollEngine({ dataDir: dir, bankAddress: bank.address, initialBootstrapPoa: null });
  const player = poa.genKeypair();
  engine.queueRefund({ sourceTxid: poa.sha256hex('r' + Math.random()), to: player.address, amountPoa: '3.000000', reason: 'Bet target out of range: weird <reason> here' });
  engine.devReserveMicros = 1234567n;
  engine.sweepDevReserve({});
  const items = engine.outboundQueue.slice(-2);
  assert.equal(items.length, 2);
  for (const item of items) {
    // exactly what settlement/outbound-dispatcher.mjs _adoptOutbound + remote-signer.mjs send
    const req = {
      orderId: item.orderId,
      gen: 0,
      kind: item.kind,
      sourceTxid: item.sourceTxid,
      to: item.to,
      amount: item.amountPoa,
      memo: `${item.memo}:ord=${item.orderId.slice(0, 12)}`.slice(0, 500),
      nonce: 9,
      parents: [],
      ts: Math.floor(Date.now() / 1000),
      cid: 'poa-mainnet-1'
    };
    const n = await validateSignRequest(req, { cfg: policyConfig({}), bankAddress: bank.address, nowSec: req.ts });
    assert.equal(n.kind, item.kind);
    const repay = await validateSignRequest({ ...req, gen: 1, memo: `${req.memo}:repay=1` }, { cfg: policyConfig({}), bankAddress: bank.address, nowSec: req.ts });
    assert.equal(repay.gen, 1);
  }
  assert.equal(items[1].to, 'poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U');
});
