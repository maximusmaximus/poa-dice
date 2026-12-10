// @ts-nocheck
/**
 * tests/stability-hardening.test.mjs
 *
 * Regression tests for stability hardening:
 *  1. PersistQueue._schedule() survives throwing serializer callbacks without wedging.
 *  2. Postgres store logs redacted pool errors and retries transient disconnects once on safe queries only.
 *  3. SSE enforces global maxSseClients cap, drops slow/throwing clients with destroy(), cleans IP counts idempotently,
 *     and server configures explicit socket timeouts while exempting /api/stream.
 *  4. setBoundedMap() and pruneExpiredMap() enforce LRU caps and TTL expiry.
 *  5. _compactVault() bounds in-memory engine.processedTxids while preserving hot/unconfirmed txids and replay refusal.
 *  6. Explorer read path fails over across fallbackUrls (excluding definite 404) and coalesces concurrent loadTxDetails().
 *  7. Standby passMode status reads skip background maybePass() while _sharedWaitingLive() is true for another holder.
 *  8. createWebHandler() self-heals on loopback close / ECONNREFUSED and retries safe GET once, never POST.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createDiceServer } from '../src/server.mjs';
import { createWebHandler } from '../src/web-handler.mjs';
import { PersistQueue, createMemoryStore, createPostgresStore, isTransientPgError } from '../src/settlement-store.mjs';
import { pruneExpiredMap, setBoundedMap } from '../src/settlement/constants.mjs';
import { buildSignedTransfer, formatDiceMemo, genKeypair } from '../src/crypto-poa.mjs';
import { startMockMinepoa } from './helpers/mock-minepoa.mjs';

function makeFakeSsePair({ ip = '10.0.0.1', throwOnWrite = false, highWritableLength = 0 } = {}) {
  const req = new EventEmitter();
  req.method = 'GET';
  req.url = '/api/stream';
  req.headers = { host: '127.0.0.1', 'x-forwarded-for': ip };
  req.socket = { remoteAddress: '127.0.0.1' };
  req.timeoutSet = undefined;
  req.setTimeout = (ms) => {
    req.timeoutSet = ms;
  };

  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = null;
  res.chunks = [];
  res.destroyed = false;
  res.writableEnded = false;
  res.writableLength = 0;
  res.destroyCalls = 0;
  res.timeoutSet = undefined;
  res.writeCount = 0;
  res.setTimeout = (ms) => {
    res.timeoutSet = ms;
  };
  res.writeHead = (status, headers) => {
    res.statusCode = status;
    res.headers = headers;
    return res;
  };
  res.write = (chunk) => {
    res.writeCount += 1;
    if (throwOnWrite && res.writeCount >= 2) {
      throw new Error('EPIPE simulated broken pipe');
    }
    res.chunks.push(String(chunk));
    if (highWritableLength > 0 && res.writeCount >= 2) {
      res.writableLength = highWritableLength;
      return false;
    }
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.chunks.push(String(chunk));
    res.writableEnded = true;
    res.emit('close');
  };
  res.destroy = () => {
    res.destroyCalls += 1;
    res.destroyed = true;
    res.emit('close');
    req.emit('close');
  };
  return { req, res };
}

test('PersistQueue._schedule() recovers cleanly after a throwing serializer function', async () => {
  const saved = [];
  const store = {
    kind: 'memory',
    async: true,
    async save(doc) {
      saved.push(doc);
    }
  };
  const q = new PersistQueue(store);
  q.save(() => {
    throw new Error('circular snapshot boom');
  });
  await assert.rejects(() => q.flush(), /circular snapshot boom/);
  assert.equal(q.writes, 0);

  // Queue must remain usable on subsequent writes and must not re-run the broken serializer.
  q.save(() => ({ step: 2, ok: true }));
  await q.flush();
  assert.equal(q.writes, 1);
  assert.deepEqual(saved, [{ step: 2, ok: true }]);
});

test('createPostgresStore logs redacted pool errors and retries transient disconnects only on safe queries', async () => {
  assert.equal(isTransientPgError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
  assert.equal(isTransientPgError(Object.assign(new Error('admin stop'), { code: '57P01' })), true);
  assert.equal(isTransientPgError(Object.assign(new Error('fenced off'), { code: 'ECONNRESET', fenced: true })), false);
  assert.equal(isTransientPgError(Object.assign(new Error('syntax'), { code: '42601' })), false);

  const poolEmitter = new EventEmitter();
  let connectAttempts = 0;
  let loadAttempts = 0;
  let saveAttempts = 0;
  let fencedSaveAttempts = 0;
  let claimAttempts = 0;
  let fenced = false;
  const poolLogs = [];

  const fakePool = Object.assign(poolEmitter, {
    async connect() {
      connectAttempts += 1;
      if (connectAttempts === 1) throw Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' });
      return {
        async query() {
          return { rows: [] };
        },
        release() {}
      };
    },
    async query(sql) {
      if (sql.includes('pg_catalog.pg_tables')) return { rows: [{ n: 6 }] };
      if (sql.startsWith('SELECT doc FROM poa_dice_docs')) {
        loadAttempts += 1;
        if (loadAttempts === 1) throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
        return { rows: [{ doc: { loaded: true } }] };
      }
      if (sql.includes('INSERT INTO poa_dice_docs') && sql.includes('poa_dice_leases')) {
        if (fenced) {
          fencedSaveAttempts += 1;
          return { rows: [] };
        }
        saveAttempts += 1;
        if (saveAttempts === 1) throw Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
        return { rows: [{ key: 'k' }] };
      }
      if (sql.startsWith('INSERT INTO poa_dice_claims')) {
        claimAttempts += 1;
        throw Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' });
      }
      return { rows: [] };
    },
    async end() {}
  });

  const store = createPostgresStore({
    key: 'test-vault',
    retryDelayMs: 1,
    poolFactory: async () => fakePool,
    onPoolError: (line) => poolLogs.push(line)
  });

  const doc = await store.load();
  assert.deepEqual(doc, { loaded: true });
  assert.equal(connectAttempts, 3, '2 connect calls for probe retry + 1 connect call for schema init tx');
  assert.equal(loadAttempts, 2);

  // Pool idle error log strips URLs, hosts, IPs, and user names.
  poolEmitter.emit('error', Object.assign(new Error('fatal on postgres://alice:sampleword@db.example.internal:5432/prod user "alice" from 10.20.30.40'), { code: '57P01' }));
  assert.equal(poolLogs.length, 1);
  assert.match(poolLogs[0], /\[poa-dice\] pg pool error code=57P01/);
  assert.equal(poolLogs[0].includes('db.example.internal'), false);
  assert.equal(poolLogs[0].includes('sampleword'), false);
  assert.equal(poolLogs[0].includes('10.20.30.40'), false);

  // Fenced save retries once on transient disconnect, and does not retry when fenced off.
  store.setFence({ name: 'writer', holder: 'h1', token: 7 });
  await store.save({ ok: 1 });
  assert.equal(saveAttempts, 2);

  fenced = true;
  await assert.rejects(() => store.save({ ok: 2 }), (err) => err && err.fenced === true);
  assert.equal(fencedSaveAttempts, 1);

  // claim() must never retry automatically on ambiguous disconnects.
  await assert.rejects(() => store.claim('bet:abc', { x: 1 }), { code: '08006' });
  assert.equal(claimAttempts, 1);

  await store.close();
});

test('SSE enforces global maxSseClients cap, evicts slow/throwing clients, cleans IP counts idempotently, and configures HTTP timeouts', async (t) => {
  const app = createDiceServer({
    watcherMode: 'simulated',
    chainSettlement: false,
    trustProxy: true,
    maxSseClients: 2,
    maxSsePerIp: 1,
    maxSseBufferBytes: 32,
    sseKeepaliveMs: 0
  });
  t.after(() => app.close());

  assert.equal(app.server.keepAliveTimeout, 65000);
  assert.ok(app.server.headersTimeout > app.server.keepAliveTimeout);
  assert.equal(app.server.requestTimeout, 60000);

  const cSlow = makeFakeSsePair({ ip: '203.0.113.1', highWritableLength: 128 });
  const cThrow = makeFakeSsePair({ ip: '203.0.113.2', throwOnWrite: true });
  const cOverCap = makeFakeSsePair({ ip: '203.0.113.3' });

  app.server.emit('request', cSlow.req, cSlow.res);
  app.server.emit('request', cThrow.req, cThrow.res);
  await new Promise((r) => setImmediate(r));

  assert.equal(cSlow.res.statusCode, 200);
  assert.equal(cSlow.req.timeoutSet, 0);
  assert.equal(cSlow.res.timeoutSet, 0);
  assert.equal(cThrow.res.statusCode, 200);

  // 3rd client from a brand-new IP is rejected with 503 due to global cap.
  app.server.emit('request', cOverCap.req, cOverCap.res);
  await new Promise((r) => setImmediate(r));
  assert.equal(cOverCap.res.statusCode, 503);

  // Broadcasting triggers backpressure disconnect on cSlow and throw disconnect on cThrow.
  app.engine._emit('chat.message', { text: 'backpressure test frame payload exceeding 32 bytes' });
  assert.equal(cSlow.res.destroyed, true);
  assert.equal(cThrow.res.destroyed, true);

  // Duplicate close notifications must be idempotent.
  cSlow.req.emit('close');
  cSlow.res.emit('close');
  cThrow.req.emit('close');
  cThrow.res.emit('close');

  // Same IPs can immediately reconnect because counters were cleaned cleanly without leaking.
  const cReconnect1 = makeFakeSsePair({ ip: '203.0.113.1' });
  const cReconnect2 = makeFakeSsePair({ ip: '203.0.113.2' });
  app.server.emit('request', cReconnect1.req, cReconnect1.res);
  app.server.emit('request', cReconnect2.req, cReconnect2.res);
  await new Promise((r) => setImmediate(r));
  assert.equal(cReconnect1.res.statusCode, 200);
  assert.equal(cReconnect2.res.statusCode, 200);
});

test('setBoundedMap keeps LRU order under cap and pruneExpiredMap removes stale entries', () => {
  const m = new Map();
  setBoundedMap(m, 'a', 1, 3);
  setBoundedMap(m, 'b', 2, 3);
  setBoundedMap(m, 'c', 3, 3);
  setBoundedMap(m, 'a', 10, 3); // refresh 'a' so 'b' is oldest
  setBoundedMap(m, 'd', 4, 3);
  assert.deepEqual([...m.entries()], [
    ['c', 3],
    ['a', 10],
    ['d', 4]
  ]);

  const timed = new Map([
    ['old', { next: 1, at: 1000 }],
    ['fresh', { next: 2, at: 59500 }]
  ]);
  pruneExpiredMap(timed, 60000, 61000);
  assert.deepEqual([...timed.keys()], ['fresh']);
});

test('_compactVault prunes aged processedTxids beyond maxHotProcessedTxids while preserving hot, unconfirmed, stateRoot, and replay refusal', async (t) => {
  const bank = genKeypair();
  const player = genKeypair();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poa-dice-stab-cmp-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const mock = await startMockMinepoa({ realistic: true, autoFinal: true });
  t.after(() => mock.close());
  mock.setBalance(player.address, '10.000000');

  const store = createMemoryStore(null);
  const app = createDiceServer({
    dataDir,
    watcherMode: 'live',
    nodeUrl: mock.url,
    settlementStore: store,
    storeEnv: {},
    maxHotInbound: 2,
    maxHotProcessedTxids: 4,
    compactAgeMs: 0,
    bankEnv: {
      POA_DICE_BANK_PRIVKEY: bank.privkey,
      POA_DICE_BANK_SIGNER: '1',
      POA_DICE_BIND_STORE: bank.address
    }
  });
  t.after(() => app.close());
  await app.ready();
  const { engine, settlement } = app;
  await settlement.tick();
  await settlement.tick();
  assert.equal(settlement.writer.canWrite(), true);
  assert.equal(settlement.reconcile.status, 'OK');

  const replayTx = buildSignedTransfer({
    wallet: player,
    to: bank.address,
    amount: '1.000000',
    memo: formatDiceMemo({ action: 'BET', direction: 'under', targetBps: 5000, clientSeed: 'old-replay' }),
    nonce: 1,
    parents: mock.parents(),
    ts: Math.floor(Date.now() / 1000)
  });

  // Insert 9 processed entries: oldest is replayTx, one is hot in inbound, one backs a non-confirmed outbound.
  const hotId = '11'.repeat(32);
  const pendingOutSourceId = '22'.repeat(32);
  engine.processedTxids.set(replayTx.id, { ok: true, ledgerTs: 100 });
  engine.processedTxids.set(hotId, { ok: true, ledgerTs: 101 });
  engine.processedTxids.set(pendingOutSourceId, { ok: true, ledgerTs: 102 });
  for (let i = 0; i < 6; i += 1) {
    engine.processedTxids.set(String(i + 30).padStart(64, '0'), { ok: true, ledgerTs: 110 + i });
  }
  settlement.state.inbound[hotId] = { txid: hotId, status: 'BOOKED', seq: 1 };
  settlement.state.outbound['ord-pending'] = { orderId: 'ord-pending', sourceTxid: pendingOutSourceId, status: 'QUEUED' };

  const rootBefore = engine.computeStateRoot();
  const changed = await settlement._compactVault();
  assert.equal(changed, true);
  assert.equal(engine.computeStateRoot(), rootBefore);
  assert.equal(engine.processedTxids.size, 4);
  assert.equal(engine.processedTxids.has(hotId), true, 'hot inbound txid retained');
  assert.equal(engine.processedTxids.has(pendingOutSourceId), true, 'unconfirmed outbound source retained');
  assert.equal(engine.processedTxids.has(replayTx.id), false, 'aged processed txid pruned from memory');
  assert.equal(settlement.state.compacted.recentInboundIds.includes(replayTx.id), true, 'pruned txid recorded in replay guard');
  assert.equal(settlement.state.compacted.processedTxids, 5);

  // Replaying the pruned signed tx must return duplicate BOOKED without hitting chain broadcast.
  const dup = await settlement.submitInbound(replayTx);
  assert.equal(dup.status, 'BOOKED');
  assert.equal(dup.duplicate, true);
  assert.equal(dup.compacted, true);
});

test('explorer read path fails over to fallbackUrls (except definite 404) and coalesces concurrent loadTxDetails calls', async (t) => {
  const player = genKeypair().address;
  const txid = 'ab'.repeat(32);
  const missingTxid = 'cd'.repeat(32);
  const calls = [];
  let releaseDetail;
  const detailGate = new Promise((r) => {
    releaseDetail = r;
  });
  let detailCalls = 0;

  const mockFetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://primary.poa.invalid/')) {
      if (u.includes(missingTxid)) {
        return new Response(JSON.stringify({ error: 'HTTP 404 not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'origin busy' }), { status: 503, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes(`/api/explorer/address/${encodeURIComponent(player)}`)) {
      return new Response(
        JSON.stringify({
          address: player,
          balance: '10.000000',
          checkpoint_height: 100,
          txs: [
            { id: txid, from: player, to: player, amount: '1.000000', ts: 1_700_000_002, final: true },
            { id: missingTxid, from: player, to: player, amount: '0.500000', ts: 1_700_000_001, final: true }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u.includes('/api/explorer/address/')) {
      return new Response(JSON.stringify({ balance: '50.000000', checkpoint_height: 100, txs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.includes(`/api/explorer/tx/${txid}`)) {
      detailCalls += 1;
      await detailGate;
      return new Response(JSON.stringify({ id: txid, checkpointed: true, final: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ error: 'unexpected url' }), { status: 500, headers: { 'content-type': 'application/json' } });
  };

  const app = createDiceServer({
    watcherMode: 'simulated',
    chainSettlement: false,
    requireChain: true,
    nodeUrl: 'https://primary.poa.invalid',
    fallbackUrls: 'https://backup.poa.invalid',
    minepoaFetch: mockFetch
  });
  const info = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());

  const p1 = fetch(`${info.url}/api/state?address=${player}`);
  const p2 = fetch(`${info.url}/api/state?address=${player}`);
  const p3 = fetch(`${info.url}/api/state?address=${player}`);
  await new Promise((r) => setTimeout(r, 40));
  releaseDetail();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
  const body = await r1.json();
  assert.equal(body.chain.ok, true);
  assert.equal(detailCalls, 1, 'concurrent loadTxDetails calls coalesced to one backup tx fetch');
  assert.equal(
    calls.some((u) => u.startsWith(`https://backup.poa.invalid/api/explorer/tx/${missingTxid}`)),
    false,
    'definite 404 on primary must not fail over to fallback URL'
  );
});

test('standby passMode status read skips background maybePass while active writer is waiting live', async (t) => {
  const bank = genKeypair();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poa-dice-stab-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const mock = await startMockMinepoa({ realistic: true, autoFinal: true });
  t.after(() => mock.close());

  const store = createMemoryStore(null);
  const app = createDiceServer({
    dataDir,
    watcherMode: 'live',
    nodeUrl: mock.url,
    settlementStore: store,
    storeEnv: {},
    passMode: true,
    bankEnv: {
      POA_DICE_BANK_PRIVKEY: bank.privkey,
      POA_DICE_BANK_SIGNER: '1',
      POA_DICE_BIND_STORE: bank.address
    }
  });
  const info = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());

  let passCalls = 0;
  app.settlement.shared = {
    waiting: true,
    holder: 'other-writer-node',
    at: Date.now(),
    leaseExpiresAt: Date.now() + 25000
  };
  app.settlement._sharedFresh = () => false;
  app.settlement.maybePass = async () => {
    passCalls += 1;
  };

  const r1 = await fetch(`${info.url}/api/health`);
  assert.equal(r1.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(passCalls, 0, 'standby skipped maybePass while peer writer _sharedWaitingLive() is true');

  const r2 = await fetch(`${info.url}/api/health?sync=1`);
  assert.equal(r2.status, 200);
  assert.equal(passCalls, 1, 'explicit ?sync=1 still executes maybePass');
});

test('createWebHandler self-heals dead loopback servers and retries safe GET once without retrying POST', async (t) => {
  const spawned = [];
  const postHits = [];

  const makeMockApp = () => {
    const id = spawned.length + 1;
    let closeCalls = 0;
    const srv = http.createServer((req, res) => {
      if (req.method === 'POST') postHits.push(id);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, instance: id, method: req.method }));
    });
    const app = {
      server: srv,
      async listen(port, host) {
        await new Promise((resolve) => srv.listen(port, host, resolve));
        const addr = srv.address();
        return { port: addr.port, host: addr.address, url: `http://${host}:${addr.port}` };
      },
      async close() {
        closeCalls += 1;
        await new Promise((resolve) => srv.close(() => resolve()));
      },
      get closeCalls() {
        return closeCalls;
      }
    };
    spawned.push(app);
    return app;
  };

  const handler = createWebHandler({ serverOptions: {}, createServer: makeMockApp });
  t.after(() => handler.close());

  // Initial GET boots instance 1.
  const first = await handler.handle(new Request('http://edge.test/api/health'));
  assert.deepEqual(await first.json(), { ok: true, instance: 1, method: 'GET' });

  // Simulate silent socket death without letting the 'close' listener pre-clear state (exercises ECONNREFUSED retry path).
  spawned[0].server.removeAllListeners('close');
  await new Promise((resolve) => spawned[0].server.close(() => resolve()));

  const recoveredGet = await handler.handle(new Request('http://edge.test/api/health'));
  assert.deepEqual(await recoveredGet.json(), { ok: true, instance: 2, method: 'GET' });
  assert.ok(spawned[0].closeCalls >= 1);

  // Kill instance 2 without listener firing; POST must reject (never auto-retried) yet reset cached state.
  spawned[1].server.removeAllListeners('close');
  await new Promise((resolve) => spawned[1].server.close(() => resolve()));

  await assert.rejects(() =>
    handler.handle(new Request('http://edge.test/api/tx/submit', { method: 'POST', body: '{}' }))
  );
  assert.equal(spawned.length, 2, 'POST did not spin up and retry against a third server');
  assert.deepEqual(postHits, []);

  // Subsequent GET recovers immediately on instance 3.
  const afterPost = await handler.handle(new Request('http://edge.test/api/health'));
  assert.deepEqual(await afterPost.json(), { ok: true, instance: 3, method: 'GET' });

  // Normal unexpected server close clears state proactively before the next request.
  await new Promise((resolve) => spawned[2].server.close(() => resolve()));
  const afterCloseEvent = await handler.handle(new Request('http://edge.test/api/health'));
  assert.deepEqual(await afterCloseEvent.json(), { ok: true, instance: 4, method: 'GET' });
});
