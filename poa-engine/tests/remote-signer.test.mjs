// @ts-nocheck
/**
 * feat/remote-signer: bank payouts signed by the remote signer Worker when POA_DICE_SIGNER_URL and
 * POA_DICE_SIGNER_HMAC are set; today's local key path otherwise. Runs against the local mock
 * minepoa and an in-process fake signer holding a freshly generated TEST key. Nothing touches
 * minepoa.com or Cloudflare.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createDiceServer } from '../src/server.mjs';
import { buildSignedTransfer, genKeypair, txidOf } from '../src/crypto-poa.mjs';
import { AUTH_VERSION, LIVE_BANK_ADDRESS, RemoteSigner, RemoteSignerError, loadBankSigner, signerHealth, signerMode } from '../src/remote-signer.mjs';
import { startMockMinepoa } from './helpers/mock-minepoa.mjs';

const tmp = (t) => fs.mkdtempSync(path.join(os.tmpdir(), `poa-dice-remote-${t}-`));
const SECRET = crypto.randomBytes(32).toString('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Minimal stand-in for the Worker: checks HMAC + replay, signs the requested transfer with the test bank key. */
async function startFakeSigner(bank, { secret = SECRET, mode = 'ok' } = {}) {
  const seen = new Set();
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const ts = req.headers['x-signer-ts'];
      const id = req.headers['x-signer-req'];
      const msg = `${AUTH_VERSION}\n${ts}\n${id}\n${req.method}\n${req.url}\n${sha(raw)}`;
      const want = crypto.createHmac('sha256', secret).update(msg).digest('hex');
      const got = String(req.headers['x-signer-sig'] || '');
      if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return send(401, { ok: false, error: 'AUTH' });
      if (seen.has(id)) return send(409, { ok: false, error: 'REPLAY' });
      seen.add(id);
      const r = JSON.parse(raw);
      calls.push(r);
      if (srv.mode === 'down') return send(503, { ok: false, error: 'SOURCE_UNVERIFIED', reason: 'minepoa busy' });
      const tx = buildSignedTransfer({ wallet: bank, to: r.to, amount: r.amount, memo: r.memo, nonce: r.nonce, parents: r.parents, ts: r.ts, cid: r.cid });
      if (srv.mode === 'tamper') tx.body.amount = '999.000000';
      if (srv.mode === 'badsig') tx.body.sig = buildSignedTransfer({ wallet: genKeypair(), to: r.to, amount: r.amount, memo: r.memo, nonce: r.nonce, parents: r.parents, ts: r.ts, cid: r.cid }).body.sig;
      send(200, { ok: true, id: txidOf(tx.body), kind: 'tx', body: tx.body, repeat: false, policy: {} });
    });
  });
  srv.mode = mode;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, calls, srv, close: () => new Promise((r) => srv.close(r)) };
}

test('mode and health: remote only when both variables are set; health shows SET/MISSING, never values', () => {
  assert.equal(signerMode({}), 'local');
  assert.equal(signerMode({ POA_DICE_SIGNER_URL: 'https://signer.example' }), 'local');
  assert.equal(signerMode({ POA_DICE_SIGNER_HMAC: SECRET }), 'local');
  const env = { POA_DICE_SIGNER_URL: 'https://signer.example', POA_DICE_SIGNER_HMAC: SECRET };
  assert.equal(signerMode(env), 'remote');
  const h = signerHealth(env);
  assert.deepEqual(h, { mode: 'remote', POA_DICE_SIGNER_URL: 'SET', POA_DICE_SIGNER_HMAC: 'SET' });
  assert.ok(!JSON.stringify(h).includes(SECRET));
  assert.deepEqual(signerHealth({}), { mode: 'local', POA_DICE_SIGNER_URL: 'MISSING', POA_DICE_SIGNER_HMAC: 'MISSING' });
});

test('loadBankSigner: local mode is the existing key loader; remote mode holds no key and defaults to the live bank', () => {
  const bank = genKeypair();
  const local = loadBankSigner({ env: { POA_DICE_BANK_PRIVKEY: bank.privkey } });
  assert.equal(local.status, 'OK');
  assert.equal(local.mode, 'local');
  assert.equal(local.wallet.address, bank.address);
  assert.equal(loadBankSigner({ env: {} }).status, 'BANK_KEY_MISSING');

  const remote = loadBankSigner({ env: { POA_DICE_SIGNER_URL: 'https://signer.example', POA_DICE_SIGNER_HMAC: SECRET, POA_DICE_BANK_PRIVKEY: bank.privkey } });
  assert.equal(remote.status, 'OK');
  assert.equal(remote.source, 'remote');
  assert.equal(remote.wallet.address, LIVE_BANK_ADDRESS, 'local key ignored in remote mode; live bank by default');
  assert.equal(remote.wallet.privkey, undefined);
  assert.equal(remote.wallet.privRaw, undefined);
  assert.ok(!JSON.stringify(remote).includes(SECRET));
  assert.ok(!JSON.stringify(remote.wallet.remoteSigner).includes(SECRET));

  assert.equal(loadBankSigner({ env: { POA_DICE_SIGNER_URL: 'http://signer.example', POA_DICE_SIGNER_HMAC: SECRET } }).status, 'SIGNER_CONFIG_INVALID', 'plain http refused');
  assert.equal(loadBankSigner({ env: { POA_DICE_SIGNER_URL: 'https://signer.example', POA_DICE_SIGNER_HMAC: 'short' } }).status, 'SIGNER_CONFIG_INVALID');
});

test('RemoteSigner verifies every response: matching fields, txid, and signature by the bank', async () => {
  const bank = genKeypair();
  const player = genKeypair();
  const fake = await startFakeSigner(bank);
  try {
    const s = new RemoteSigner({ url: fake.url, secret: SECRET, bankAddress: bank.address });
    const req = { orderId: 'a'.repeat(24), gen: 0, kind: 'BET_WIN_PAYOUT', sourceTxid: 'b'.repeat(64), to: player.address, amount: '1.5', memo: 'DICE1:WIN:x', nonce: 7, parents: ['c'.repeat(64)], cid: 'poa-mainnet-1' };
    const ok = await s.signTransfer(req);
    assert.equal(ok.body.from, bank.address);
    assert.equal(ok.body.amount, '1.500000');
    assert.equal(fake.calls[0].amount, '1.500000');
    fake.srv.mode = 'tamper';
    await assert.rejects(s.signTransfer(req), (e) => e instanceof RemoteSignerError && e.code === 'BAD_RESPONSE');
    fake.srv.mode = 'badsig';
    await assert.rejects(s.signTransfer(req), (e) => e.code === 'BAD_SIGNATURE');
    fake.srv.mode = 'down';
    await assert.rejects(s.signTransfer(req), (e) => e.code === 'SOURCE_UNVERIFIED' && e.retryable === true);
    const wrong = new RemoteSigner({ url: fake.url, secret: crypto.randomBytes(32).toString('hex'), bankAddress: bank.address });
    fake.srv.mode = 'ok';
    await assert.rejects(wrong.signTransfer(req), (e) => e.code === 'AUTH');
  } finally {
    await fake.close();
  }
});

async function bootRemote({ mock, bank, fake, tag }) {
  const app = createDiceServer({
    dataDir: tmp(tag),
    watcherMode: 'live',
    nodeUrl: mock.url,
    bankEnv: {
      POA_DICE_SIGNER_URL: fake.url,
      POA_DICE_SIGNER_HMAC: SECRET,
      POA_DICE_BANK_ADDRESS: bank.address,
      POA_DICE_BANK_SIGNER: '1',
      POA_DICE_BIND_STORE: bank.address
    },
    storeEnv: {},
    chainCacheMs: 0,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    rejectCheckIntervalMs: 0,
    sentGraceMs: 0,
    ledgerProbe: false
  });
  const info = await app.listen(0, '127.0.0.1');
  app.settlement.client.retryBaseMs = 5;
  await app.settlement.ready();
  let id = 0;
  const mcp = async (name, args = {}) => {
    const r = await fetch(`${info.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })
    });
    const j = await r.json();
    return { isError: j.result.isError, data: JSON.parse(j.result.content[0].text) };
  };
  const settle = async (rounds = 4) => {
    for (let i = 0; i < rounds; i++) {
      await app.settlement.tick();
      await new Promise((r) => setTimeout(r, 20));
    }
    await app.settlement.idle();
  };
  return { app, url: info.url, mcp, settle, close: () => app.close() };
}

test('remote mode end to end: the payout is signed by the remote signer and paid exactly once; a signer outage only delays it', async () => {
  const mock = await startMockMinepoa({ autoFinal: true });
  const bank = genKeypair(); // TEST key held only by the fake signer
  const player = genKeypair();
  mock.setBalance(player.address, '50.000000');
  mock.setBalance(bank.address, '5.000000');
  const fake = await startFakeSigner(bank);
  const srv = await bootRemote({ mock, bank, fake, tag: 'e2e' });
  try {
    const health = await (await fetch(`${srv.url}/api/health`)).json();
    assert.deepEqual(health.signer, { mode: 'remote', POA_DICE_SIGNER_URL: 'SET', POA_DICE_SIGNER_HMAC: 'SET' });
    assert.equal(health.settlement.readOnly, false, JSON.stringify(health.settlement));
    assert.ok(!JSON.stringify(health).includes(SECRET));

    const st = await srv.mcp('bank_stake', { amount_poa: '20.000000', max_total_spend_poa: '20.000000', privkey: player.privkey });
    assert.equal(st.isError, false, JSON.stringify(st.data));
    await srv.settle();
    fake.srv.mode = 'down';
    const wd = await srv.mcp('bank_withdraw', { mode: 'ALL', privkey: player.privkey });
    assert.equal(wd.isError, false, JSON.stringify(wd.data));
    await srv.settle(3);
    let rec = Object.values(srv.app.settlement.state.outbound)[0];
    assert.match(rec.lastError || '', /remote signer/);
    assert.notEqual(rec.status, 'CONFIRMED');
    assert.equal(mock.transfersFrom(bank.address).length, 0, 'nothing sent while the signer refuses');

    fake.srv.mode = 'ok';
    rec.nextAttemptAt = 0;
    await srv.settle(6);
    rec = Object.values(srv.app.settlement.state.outbound)[0];
    assert.equal(rec.status, 'CONFIRMED', JSON.stringify(srv.app.settlement._outboundView(rec)));
    const paid = mock.transfersFrom(bank.address).filter((t) => t.body.to === player.address);
    assert.equal(paid.length, 1, 'paid exactly once');
    const last = fake.calls.at(-1);
    assert.equal(last.kind, 'LP_WITHDRAW_PAYOUT');
    assert.equal(last.orderId, rec.orderId);
    assert.equal(last.sourceTxid, rec.sourceTxid);
    assert.equal(last.memo, rec.memo);
    assert.equal(last.gen, 0);
    assert.equal(paid[0].body.memo, rec.memo);
  } finally {
    await srv.close();
    await fake.close();
    await mock.close();
  }
});

test('local mode unchanged: no signer variables, the local key signs', async () => {
  const mock = await startMockMinepoa({ autoFinal: true });
  const bank = genKeypair();
  const app = createDiceServer({
    dataDir: tmp('local'),
    watcherMode: 'live',
    nodeUrl: mock.url,
    bankEnv: { POA_DICE_BANK_PRIVKEY: bank.privkey },
    storeEnv: {},
    chainCacheMs: 0,
    ledgerProbe: false
  });
  const info = await app.listen(0, '127.0.0.1');
  try {
    const health = await (await fetch(`${info.url}/api/health`)).json();
    assert.deepEqual(health.signer, { mode: 'local', POA_DICE_SIGNER_URL: 'MISSING', POA_DICE_SIGNER_HMAC: 'MISSING' });
    assert.equal(app.settlement.bankWallet.address, bank.address);
    assert.equal(app.settlement.bankWallet.remoteSigner, undefined);
  } finally {
    await app.close();
    await mock.close();
  }
});
