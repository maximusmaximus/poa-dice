import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDiceServer } from '../src/server.mjs';
import { buildSignedTransfer, formatDiceMemo, genKeypair, parseDiceMemo, signRaw, toMicros } from '../src/crypto-poa.mjs';
import { validateWebhookUrl, verifyWebhookSignature } from '../src/webhooks.mjs';
import {
  PoaArcadeClient,
  buildAgentPrompt,
  buildAppClaimPrompt,
  buildAppRegisterPrompt,
  buildBankFundPrompt,
  formatBankMemo,
  formatGameMemo,
  verifyProofOffline
} from '../../packages/poa-arcade-client/index.js';
import { startMockMinepoa } from './helpers/mock-minepoa.mjs';

const SIGNER_WIN_MEMO_RE = /^DICE1:WIN:([0-9a-f]{16}):roll=([0-9.]{1,12}):payout=(\d{1,15}\.\d{6}):ord=([0-9a-f]{12})(:repay=1)?$/;

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function rpc(baseUrl, method, params = {}, id = 1) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  });
  return res.json();
}

test('Arcade 1: Multi-game math, Kelly caps, signer-compatible memos, offline proof parity & circuit breaker', async () => {
  const dir = tempDir('poa-arcade-1-');
  const adminToken = 'test-admin-secret-arcade';
  const app = createDiceServer({
    dataDir: dir,
    watcherMode: 'simulated',
    initialBootstrapPoa: '50000.000000',
    adminToken
  });
  const info = await app.listen(0);
  const client = new PoaArcadeClient({ baseUrl: info.url });

  try {
    // 1. OpenAPI 3.1 & CORS browser SDK endpoint
    const oaRes = await fetch(`${info.url}/api/openapi.json`);
    assert.equal(oaRes.status, 200);
    assert.equal(oaRes.headers.get('access-control-allow-origin'), '*');
    const oa = await oaRes.json();
    assert.equal(oa.openapi, '3.1.0');
    assert.ok(oa.paths['/api/games']);
    assert.ok(oa.paths['/api/apps/register']);

    const sdkRes = await fetch(`${info.url}/sdk/poa-arcade-client.js`);
    assert.equal(sdkRes.status, 200);
    assert.equal(sdkRes.headers.get('access-control-allow-origin'), '*');
    assert.match(sdkRes.headers.get('content-type') || '', /javascript/);
    const sdkBody = await sdkRes.text();
    assert.ok(sdkBody.includes('export class PoaArcadeClient'));

    // 2. Games catalog & Kelly cap comparison (Dice 1.00% vs Limbo 0.50%)
    const catalog = await client.getGames();
    assert.equal(catalog.ok, true);
    assert.deepEqual(catalog.games.map((g) => g.id), ['dice', 'coinflip', 'limbo']);
    const diceGame = catalog.games.find((g) => g.id === 'dice');
    const cfGame = catalog.games.find((g) => g.id === 'coinflip');
    const limboGame = catalog.games.find((g) => g.id === 'limbo');
    assert.equal(diceGame.kellyMaxProfitBps, 100);
    assert.equal(cfGame.kellyMaxProfitBps, 100);
    assert.equal(limboGame.kellyMaxProfitBps, 50);
    assert.equal(toMicros(limboGame.maxProfitPoa) * 2n, toMicros(diceGame.maxProfitPoa));

    // 3. Coinflip & Limbo quotes + signer-compatible memo format
    const cfQuote = await client.quoteGame({ gameId: 'coinflip', side: 'heads', amountPoa: '10.000000', count: 1, clientSeed: 'cf-seed' });
    assert.equal(cfQuote.valid, true);
    assert.equal(cfQuote.multiplierDisplay, '1.9800x');
    assert.equal(cfQuote.payoutOnWinPoa, '19.800000');
    assert.equal(cfQuote.transferTemplate.memo, 'DICE1:BET:coinflip:heads:cf-seed');
    assert.equal(formatGameMemo({ gameId: 'coinflip', side: 'heads', clientSeed: 'cf-seed' }), cfQuote.transferTemplate.memo);

    const limboQuote = await client.quoteGame({ gameId: 'limbo', targetMultiplierBps: 250, amountPoa: '10.000000', count: 1, clientSeed: 'lm-seed' });
    assert.equal(limboQuote.valid, true);
    assert.equal(limboQuote.multiplierDisplay, '2.50x');
    assert.equal(limboQuote.payoutOnWinPoa, '25.000000');
    assert.equal(limboQuote.transferTemplate.memo, 'DICE1:BET:limbo:250:lm-seed');

    // Also confirm GAME1:* alias parses identically to DICE1:BET:<game>:*
    const p1 = parseDiceMemo('GAME1:coinflip:tails:seed-a:app=partner1');
    assert.equal(p1.valid, true);
    assert.equal(p1.gameId, 'coinflip');
    assert.equal(p1.side, 'tails');
    assert.equal(p1.appId, 'partner1');
    const p2 = parseDiceMemo('GAME1:limbo:500:seed-b:app=partner1');
    assert.equal(p2.valid, true);
    assert.equal(p2.gameId, 'limbo');
    assert.equal(p2.targetMultiplierBps, 500);
    assert.equal(p2.appId, 'partner1');

    // 4. Play Coinflip & Limbo until at least 1 win each, verify live signer memo regex + offline WebCrypto proof parity!
    const player = genKeypair();
    let cfWin = null;
    let limboWin = null;
    let nonce = 1;
    for (let i = 0; i < 40 && (!cfWin || !limboWin); i++) {
      if (!cfWin) {
        const memo = formatDiceMemo({ action: 'BET', gameId: 'coinflip', side: 'heads', clientSeed: `cf-${i}` });
        const tx = buildSignedTransfer({ wallet: player, to: app.engine.bankAddress, amount: '5.000000', memo, nonce: nonce++ });
        const resp = await client.submitSignedTx(tx);
        const receipt = resp.receipt || resp;
        assert.equal(receipt.action, 'BET_SETTLED');
        assert.equal(receipt.gameId, 'coinflip');
        if (receipt.won) cfWin = receipt;
      }
      if (!limboWin) {
        const memo = formatDiceMemo({ action: 'BET', gameId: 'limbo', targetMultiplierBps: 150, clientSeed: `lm-${i}` });
        const tx = buildSignedTransfer({ wallet: player, to: app.engine.bankAddress, amount: '5.000000', memo, nonce: nonce++ });
        const resp = await client.submitSignedTx(tx);
        const receipt = resp.receipt || resp;
        assert.equal(receipt.action, 'BET_SETTLED');
        assert.equal(receipt.gameId, 'limbo');
        if (receipt.won) limboWin = receipt;
      }
    }
    assert.ok(cfWin, 'Expected at least one Coinflip win');
    assert.ok(limboWin, 'Expected at least one Limbo win');

    // Check every outbound BET_WIN_PAYOUT memo matches the live Cloudflare Remote Signer Worker regex!
    for (const win of [cfWin, limboWin]) {
      const order = app.engine.outboundQueue.find((o) => o.orderId === win.payoutOrderId);
      assert.ok(order, `Missing outbound order for ${win.gameId} win`);
      const wireMemo = `${order.memo}:ord=${order.orderId.slice(0, 12)}`;
      assert.match(wireMemo, SIGNER_WIN_MEMO_RE, `Outbound win memo for ${win.gameId} must pass signer policy: ${wireMemo}`);
    }

    // Rotate seed so we can verify both server API & offline WebCrypto SDK verifier bit-for-bit!
    const rotRes = await fetch(`${info.url}/api/seed/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const rot = await rotRes.json();
    assert.equal(rot.ok, true);
    const revealedSeed = rot.revealed?.serverSeed || rot.revealedServerSeed;
    assert.ok(revealedSeed, `Expected revealed serverSeed in ${JSON.stringify(rot)}`);

    for (const win of [cfWin, limboWin]) {
      const serverProof = await client.verifyOutcome({
        gameId: win.gameId,
        serverSeed: revealedSeed,
        serverSeedHash: win.provablyFair.serverSeedHash,
        clientSeed: win.provablyFair.clientSeed,
        nonce: win.provablyFair.nonce,
        betTxid: win.betTxid,
        ...(win.gameId === 'coinflip' ? { side: win.gameParams.side } : { targetMultiplierBps: win.gameParams.targetMultiplierBps })
      });
      const offlineProof = await verifyProofOffline({
        gameId: win.gameId,
        serverSeed: revealedSeed,
        serverSeedHash: win.provablyFair.serverSeedHash,
        clientSeed: win.provablyFair.clientSeed,
        nonce: win.provablyFair.nonce,
        betTxid: win.betTxid,
        ...(win.gameId === 'coinflip' ? { side: win.gameParams.side } : { targetMultiplierBps: win.gameParams.targetMultiplierBps })
      });
      assert.equal(serverProof.valid, true);
      assert.equal(offlineProof.valid, true);
      assert.equal(offlineProof.won, win.won);
      assert.equal(offlineProof.hmacHex, serverProof.hmacHex);
      assert.equal(offlineProof.outcomeDisplay, serverProof.outcomeDisplay);
    }

    // 5. Per-game pause circuit breaker pauses Limbo without impacting Coinflip or Dice
    const pauseRes = await fetch(`${info.url}/api/admin/games/limbo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(pauseRes.status, 200);
    const pausedQuote = await client.quoteGame({ gameId: 'limbo', targetMultiplierBps: 200, amountPoa: '1.000000', count: 1 });
    assert.equal(pausedQuote.valid, false);
    assert.equal(pausedQuote.code, 'game_paused');
    const activeCfQuote = await client.quoteGame({ gameId: 'coinflip', side: 'tails', amountPoa: '1.000000', count: 1 });
    assert.equal(activeCfQuote.valid, true);

    // 6. Accounting invariants remain 100% intact
    assert.equal(app.engine.verifySystemInvariants().ok, true);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Arcade 2: Builder app registration, :app= fee-share, self-referral guard, claim & HMAC webhooks', async () => {
  const dir = tempDir('poa-arcade-2-');
  const webhookDeliveries = [];
  const mockWebhookFetch = async (url, init) => {
    webhookDeliveries.push({ url, headers: init.headers, body: init.body });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const app = createDiceServer({
    dataDir: dir,
    watcherMode: 'simulated',
    initialBootstrapPoa: '50000.000000',
    webhookFetch: mockWebhookFetch
  });
  const info = await app.listen(0);
  const client = new PoaArcadeClient({ baseUrl: info.url, appId: 'neonarcade' });

  try {
    // SSRF guard must reject localhost & RFC1918 webhooks
    assert.equal(validateWebhookUrl('http://127.0.0.1:8080/hook').valid, false);
    assert.equal(validateWebhookUrl('https://10.0.0.5/hook').valid, false);
    assert.equal(validateWebhookUrl('https://169.254.169.254/latest/meta-data').valid, false);
    assert.equal(validateWebhookUrl('https://partner.example.com/webhooks/poa').valid, true);

    const builder = genKeypair();
    const player = genKeypair();
    const tsSec = Math.floor(Date.now() / 1000);
    const nonce = 'reg-nonce-123456';
    const origin = 'https://neonarcade.example.com';
    const webhookUrl = 'https://neonarcade.example.com/api/poa-webhook';
    const webhookSecret = 'whsec_test_secret_9876543210';
    const msg = `POA_ARCADE_APP_V1\nneonarcade\n${builder.address}\n${origin}\n${webhookUrl}\n${tsSec}\n${nonce}`;
    const signature = signRaw(msg, builder.privkey);

    // Bad signature rejected
    await assert.rejects(
      () =>
        client.registerApp({
          appId: 'neonarcade',
          name: 'Neon Arcade',
          payoutAddress: builder.address,
          origin,
          webhookUrl,
          webhookSecret,
          timestamp: tsSec,
          nonce: 'bad-sig-nonce-123',
          signature: signRaw('tampered', builder.privkey)
        }),
      (err) => err.status === 401
    );

    // Valid Ed25519 registration succeeds
    const reg = await client.registerApp({
      appId: 'neonarcade',
      name: 'Neon Arcade',
      payoutAddress: builder.address,
      origin,
      webhookUrl,
      webhookSecret,
      timestamp: tsSec,
      nonce,
      signature
    });
    assert.equal(reg.ok, true);
    assert.equal(reg.app.appId, 'neonarcade');
    assert.equal(reg.app.feeBps, 15);
    assert.equal(reg.app.webhookConfigured, true);

    // 1. Third-party player bet tagged with :app=neonarcade accrues 0.15% (0.015000 POA on 10 POA)
    const betMemo = formatGameMemo({ gameId: 'coinflip', side: 'heads', clientSeed: 'p1', appId: 'neonarcade' });
    const betTx = buildSignedTransfer({ wallet: player, to: app.engine.bankAddress, amount: '10.000000', memo: betMemo, nonce: 1 });
    const betResp = await client.submitSignedTx(betTx);
    const receipt = betResp.receipt || betResp;
    assert.equal(receipt.action, 'BET_SETTLED');
    assert.equal(receipt.appId, 'neonarcade');
    assert.equal(receipt.builderFeeReservedPoa, '0.015000');
    assert.equal(app.engine.builderReserveMicros, 15_000n);

    // Wait briefly for async webhook delivery & verify HMAC-SHA256 signature
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(webhookDeliveries.length, 1);
    const deliv = webhookDeliveries[0];
    assert.equal(deliv.url, webhookUrl);
    assert.equal(deliv.headers['X-Poa-Arcade-Event'], 'bet.settled');
    assert.equal(
      verifyWebhookSignature(
        webhookSecret,
        deliv.headers['X-Poa-Arcade-Timestamp'],
        deliv.body,
        deliv.headers['X-Poa-Arcade-Signature']
      ),
      true
    );

    // 2. Self-referral bet (builder bets via own appId) accrues 0.000000 POA (self-farming blocked!)
    const selfTx = buildSignedTransfer({ wallet: builder, to: app.engine.bankAddress, amount: '10.000000', memo: betMemo, nonce: 1 });
    const selfResp = await client.submitSignedTx(selfTx);
    const selfReceipt = selfResp.receipt || selfResp;
    assert.equal(selfReceipt.action, 'BET_SETTLED');
    assert.equal(selfReceipt.builderFeeReservedPoa, '0.000000');
    assert.equal(app.engine.builderReserveMicros, 15_000n);

    // 3. Signed builder claim pays builder.address and zeroes builderReserveMicros
    const claimTs = Math.floor(Date.now() / 1000);
    const claimNonce = 'claim-nonce-123456';
    const claimSig = signRaw(`POA_ARCADE_APP_CLAIM_V1\nneonarcade\n${builder.address}\n${claimTs}\n${claimNonce}`, builder.privkey);
    const claimRes = await fetch(`${info.url}/api/apps/neonarcade/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timestamp: claimTs, nonce: claimNonce, signature: claimSig })
    });
    const claimJson = await claimRes.json();
    assert.equal(claimRes.status, 200);
    assert.equal(claimJson.claimed, true);
    assert.equal(claimJson.claimedPoa, '0.015000');
    assert.equal(claimJson.payoutAddress, builder.address);
    assert.equal(app.engine.builderReserveMicros, 0n);
    assert.equal(app.engine.verifySystemInvariants().ok, true);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Arcade 3: 4 new MCP tools (games_list, game_quote, game_place_bet, game_verify_outcome) & HTML pages', async () => {
  const dir = tempDir('poa-arcade-3-');
  const app = createDiceServer({
    dataDir: dir,
    watcherMode: 'simulated',
    initialBootstrapPoa: '25000.000000'
  });
  const info = await app.listen(0);
  try {
    const listRes = await rpc(info.url, 'tools/list', {}, 1);
    const names = listRes.result.tools.map((t) => t.name);
    assert.equal(names.length, 28);
    for (const tool of ['games_list', 'game_quote', 'game_place_bet', 'game_verify_outcome', 'apps_list']) {
      assert.ok(names.includes(tool), `Missing MCP tool ${tool}`);
    }

    const gl = await rpc(info.url, 'tools/call', { name: 'games_list', arguments: {} }, 2);
    const glData = JSON.parse(gl.result.content[0].text);
    assert.equal(glData.games.length, 3);
    assert.equal(glData.treasury.sharedTreasury, true);
    assert.equal(glData.treasury.howToFundBank.bankerUrl, '/banker');

    // Multi-game offline_memo_builder (coinflip, limbo, APP_CLAIM)
    const omCf = await rpc(
      info.url,
      'tools/call',
      { name: 'offline_memo_builder', arguments: { action: 'BET', game_id: 'coinflip', side: 'tails', app_id: 'partner1', client_seed: 'off1' } },
      21
    );
    assert.equal(JSON.parse(omCf.result.content[0].text).memo, 'DICE1:BET:coinflip:tails:off1:app=partner1');
    const omClaim = await rpc(
      info.url,
      'tools/call',
      { name: 'offline_memo_builder', arguments: { action: 'APP_CLAIM', app_id: 'partner1' } },
      22
    );
    assert.equal(JSON.parse(omClaim.result.content[0].text).memo, 'GAME1:APP_CLAIM:partner1');

    const gq = await rpc(
      info.url,
      'tools/call',
      { name: 'game_quote', arguments: { game_id: 'limbo', target_multiplier_bps: 300, amount_poa: '2.000000', count: 1 } },
      3
    );
    const gqData = JSON.parse(gq.result.content[0].text);
    assert.equal(gqData.valid, true);
    assert.equal(gqData.transferTemplate.memo, 'DICE1:BET:limbo:300:agent-game');

    const gp = await rpc(
      info.url,
      'tools/call',
      { name: 'game_place_bet', arguments: { game_id: 'coinflip', side: 'tails', amount_poa: '2.000000', count: 5, max_total_spend_poa: '10.000000' } },
      4
    );
    const gpData = JSON.parse(gp.result.content[0].text);
    assert.equal(gpData.ok, true);
    assert.equal(gpData.done, 5);

    // Check HTML routes: /, /games, /coinflip, /limbo, /builders — strict CSP, zero inline scripts, no "example game" wording
    for (const route of ['/', '/games', '/coinflip', '/limbo', '/builders']) {
      const r = await fetch(`${info.url}${route}`);
      assert.equal(r.status, 200, `${route} must return 200`);
      const csp = r.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("script-src 'self'"), `${route} must emit strict CSP`);
      const html = await r.text();
      assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(html), false, `${route} must have zero inline scripts`);
      assert.equal(/example game/i.test(html), false, `${route} must not call games "example games"`);
      if (route === '/') assert.ok(html.includes('href="/games"') && html.includes('Other games'));
      if (route === '/games') {
        assert.ok(html.includes('POA Dice') && html.includes('POA Coinflip') && html.includes('POA Limbo'));
        assert.ok(html.includes('prev-dice-slider') && html.includes('prev-coins') && html.includes('prev-limbo'));
        assert.ok(html.includes('Community Apps') && html.includes('Single Shared Treasury'));
      }
      if (route === '/builders') {
        assert.ok(html.includes('Builders Portal') && html.includes('Fund Bankroll'));
        assert.ok(html.includes('sigTesterDrawer') && html.includes('modDrawer'));
      }
      if (route === '/coinflip' || route === '/limbo') {
        assert.ok(html.includes('Tools, Live Feed') && html.includes('Offline Provably Fair Verifier'));
        assert.ok(html.includes('topFundBankBtn') && html.includes('openFundBankBtn'));
      }
    }

    // Verify buildAgentPrompt produces clean downtime notice when offline
    const offlinePrompt = buildAgentPrompt({
      origin: info.url,
      gameId: 'coinflip',
      side: 'heads',
      amountPoa: '1.000000',
      count: 1,
      serviceOffline: true
    });
    assert.ok(offlinePrompt.includes('temporarily unavailable'));
    assert.ok(offlinePrompt.includes('DICE1:BET:coinflip:heads:'));
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Arcade 4: Chain-settled Coinflip & Limbo bets settle end-to-end against mock minepoa with balanced audit', async () => {
  const dir = tempDir('poa-arcade-4-');
  const bank = genKeypair();
  const lp = genKeypair();
  const player = genKeypair();
  const mock = await startMockMinepoa({
    autoFinal: true,
    balances: {
      [lp.address]: '5000.000000',
      [player.address]: '500.000000',
      [bank.address]: '0.000000'
    }
  });
  const app = createDiceServer({
    dataDir: dir,
    watcherMode: 'live',
    chainSettlement: true,
    nodeUrl: mock.url,
    bankSigner: true,
    bindStore: true,
    allowEphemeralStore: true,
    bankEnv: { POA_DICE_BANK_PRIVKEY: bank.privkey, POA_DICE_BANK_SIGNER: '1' },
    ledgerProbe: false
  });
  const info = await app.listen(0);
  try {
    await app.ready();
    await app.settlement.tick();

    // LP seeds the bankroll on chain
    const lpTx = buildSignedTransfer({ wallet: lp, to: bank.address, amount: '2000.000000', memo: 'DICE1:LP_ADD:epochs=0', nonce: 1 });
    const lpRes = await fetch(`${info.url}/api/tx/submit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(lpTx) });
    assert.ok(lpRes.status === 200 || lpRes.status === 202);
    await app.settlement.tick();
    await app.settlement.tick();

    // Submit Coinflip (DICE1:BET:coinflip:...) AND Limbo (GAME1:limbo:...) on chain!
    const cfTx = buildSignedTransfer({ wallet: player, to: bank.address, amount: '5.000000', memo: 'DICE1:BET:coinflip:heads:chain-cf', nonce: 1 });
    const lmTx = buildSignedTransfer({ wallet: player, to: bank.address, amount: '5.000000', memo: 'GAME1:limbo:150:chain-lm', nonce: 2 });
    for (const tx of [cfTx, lmTx]) {
      const r = await fetch(`${info.url}/api/tx/submit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tx) });
      const bodyText = await r.text();
      assert.ok(r.status === 200 || r.status === 202, `Unexpected status ${r.status}: ${bodyText}`);
      for (let i = 0; i < 3; i++) await app.settlement.tick();
    }

    const stCf = app.settlement.getTxStatus(cfTx.id);
    const stLm = app.settlement.getTxStatus(lmTx.id);
    assert.equal(stCf.rawStatus, 'BOOKED');
    assert.equal(stCf.result.gameId, 'coinflip');
    assert.equal(stLm.rawStatus, 'BOOKED');
    assert.equal(stLm.result.gameId, 'limbo');

    const audit = await app.settlement.auditAgainstChain();
    assert.equal(audit.ok, true, `Chain solvency audit failed: ${JSON.stringify(audit)}`);
    assert.equal(app.engine.verifySystemInvariants().ok, true);
  } finally {
    await app.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Arcade 5: Shared treasury stats, auto-listed Community Apps, admin moderation, SDK bank tools & CLI multi-game parity', async () => {
  const dir = tempDir('poa-arcade-5-');
  const adminToken = 'arcade-5-admin-secret';
  const app = createDiceServer({
    dataDir: dir,
    watcherMode: 'simulated',
    initialBootstrapPoa: '50000.000000',
    adminToken
  });
  const info = await app.listen(0);
  const client = new PoaArcadeClient({ baseUrl: info.url });

  try {
    const builder1 = genKeypair();
    const builder2 = genKeypair();
    const player = genKeypair();
    const tsSec = Math.floor(Date.now() / 1000);

    // 1. Register a public https:// community app -> automatically listed on /games & /api/games
    const origin1 = 'https://cyberflip.example.com';
    const sig1 = signRaw(`POA_ARCADE_APP_V1\ncyberflip\n${builder1.address}\n${origin1}\n\n${tsSec}\nnonce-pub-001`, builder1.privkey);
    const reg1 = await client.registerApp({
      appId: 'cyberflip',
      name: 'CyberFlip',
      payoutAddress: builder1.address,
      origin: origin1,
      tagline: 'Fast 50/50 neon coinflip',
      primaryGame: 'coinflip',
      icon: '⚡',
      timestamp: tsSec,
      nonce: 'nonce-pub-001',
      signature: sig1
    });
    assert.equal(reg1.app.listed, true);
    assert.equal(reg1.app.launchUrl, origin1);

    // 2. Register an unsafe localhost origin app -> stored, but NEVER auto-listed in communityApps
    const origin2 = 'http://localhost:3000';
    const sig2 = signRaw(`POA_ARCADE_APP_V1\nlocaldev\n${builder2.address}\n${origin2}\n\n${tsSec}\nnonce-loc-001`, builder2.privkey);
    const reg2 = await client.registerApp({
      appId: 'localdev',
      name: 'Local Dev App',
      payoutAddress: builder2.address,
      origin: origin2,
      timestamp: tsSec,
      nonce: 'nonce-loc-001',
      signature: sig2
    });
    assert.equal(reg2.app.listed, false);
    assert.equal(reg2.app.launchUrl, null);

    // 3. Play both Coinflip and Limbo via :app=cyberflip and verify full per-game & per-app stats
    const cfTx = buildSignedTransfer({
      wallet: player,
      to: app.engine.bankAddress,
      amount: '10.000000',
      memo: formatGameMemo({ gameId: 'coinflip', side: 'heads', clientSeed: 'st1', appId: 'cyberflip' }),
      nonce: 1
    });
    const lmTx = buildSignedTransfer({
      wallet: player,
      to: app.engine.bankAddress,
      amount: '5.000000',
      memo: formatGameMemo({ gameId: 'limbo', targetMultiplierBps: 200, clientSeed: 'st2', appId: 'cyberflip' }),
      nonce: 2
    });
    await client.submitSignedTx(cfTx);
    await client.submitSignedTx(lmTx);

    const gamesData = await client.getGames();
    assert.equal(gamesData.treasury.sharedTreasury, true);
    assert.equal(gamesData.treasury.bankAddress, app.engine.bankAddress);
    assert.equal(gamesData.treasury.totalBetsCount, 2);
    assert.equal(gamesData.treasury.totalVolumePoa, '15.000000');
    const cfStats = gamesData.games.find((g) => g.id === 'coinflip').stats;
    const lmStats = gamesData.games.find((g) => g.id === 'limbo').stats;
    assert.equal(cfStats.bets, 1);
    assert.equal(cfStats.wins + cfStats.losses, 1);
    assert.equal(cfStats.volumePoa, '10.000000');
    assert.equal(cfStats.uniquePlayersCount, 1);
    assert.ok(cfStats.lastPlayedAt > 0);
    assert.equal(lmStats.bets, 1);
    assert.equal(lmStats.volumePoa, '5.000000');
    assert.equal(lmStats.uniquePlayersCount, 1);

    // Auto-listed communityApps includes cyberflip (with per-game breakdown), excludes localdev
    assert.equal(gamesData.communityApps.length, 1);
    assert.equal(gamesData.communityApps[0].appId, 'cyberflip');
    assert.equal(gamesData.communityApps[0].betsCount, 2);
    assert.equal(gamesData.communityApps[0].uniquePlayersCount, 1);
    assert.equal(gamesData.communityApps[0].gamesUsed.coinflip.bets, 1);
    assert.equal(gamesData.communityApps[0].gamesUsed.limbo.bets, 1);

    // MCP apps_list reflects both all apps and communityApps
    const appsMcp = await rpc(info.url, 'tools/call', { name: 'apps_list', arguments: {} }, 99);
    const appsMcpData = JSON.parse(appsMcp.result.content[0].text);
    assert.equal(appsMcpData.apps.length, 2);
    assert.equal(appsMcpData.communityApps.length, 1);

    // 4. Admin moderation via SDK setAppModeration hides cyberflip, adjusts feeBps, and can re-show it
    const modHidden = await client.setAppModeration('cyberflip', { listed: false, feeBps: 20 }, adminToken);
    assert.equal(modHidden.ok, true);
    assert.equal(modHidden.app.listed, false);
    assert.equal(modHidden.app.adminHidden, true);
    assert.equal(modHidden.app.feeBps, 20);
    const afterHide = await client.getGames();
    assert.equal(afterHide.communityApps.length, 0);
    const modShown = await client.setAppModeration('cyberflip', { listed: true }, adminToken);
    assert.equal(modShown.app.listed, true);
    assert.equal(modShown.app.adminHidden, false);
    assert.equal((await client.getGames()).communityApps.length, 1);

    // 4b. Legacy pre-multi-game Dice stats backfill: simulate historical totalBetsCount > tracked gameStats
    app.engine.totalBetsCount += 100;
    app.engine.totalPlayerWinsCount += 48;
    app.engine.totalPlayerLossesCount += 52;
    app.engine.totalVolumeMicros += 500_000_000n;
    const legacyGames = (await client.getGames()).games;
    const diceBackfilled = legacyGames.find((g) => g.id === 'dice').stats;
    assert.equal(diceBackfilled.bets, 100);
    assert.equal(diceBackfilled.wins, 48);
    assert.equal(diceBackfilled.losses, 52);
    assert.equal(diceBackfilled.volumePoa, '500.000000');

    // 5. SDK bank-funding & full Dice tooling helpers
    const depQ = await client.quoteBankDeposit({ amountPoa: '100.000000', lockEpochs: 100 });
    assert.equal(depQ.valid, true);
    assert.equal(formatBankMemo({ action: 'LP_ADD', lockEpochs: 100 }), 'DICE1:LP_ADD:epochs=100');
    assert.equal(formatBankMemo({ action: 'APP_CLAIM', appId: 'cyberflip' }), 'GAME1:APP_CLAIM:cyberflip');
    assert.ok(buildBankFundPrompt({ origin: info.url, amountPoa: '100.000000', lockEpochs: 50 }).includes('bank_stake'));
    assert.ok(buildAppRegisterPrompt({ origin: info.url, appId: 'demo-app', payoutAddress: builder1.address }).includes('POA_ARCADE_APP_V1'));
    assert.ok(buildAppClaimPrompt({ origin: info.url, appId: 'cyberflip', payoutAddress: builder1.address }).includes('GAME1:APP_CLAIM:cyberflip'));
    const auditRes = await client.getAudit();
    assert.equal(auditRes.ok, true);
    const chatRes = await client.getChat(10);
    assert.ok(Array.isArray(chatRes.messages));

    // 6. CLI multi-game parity (offline-tx for coinflip, limbo, and APP_CLAIM)
    const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'bin', 'poa-dice-cli.mjs');
    const cliWalletDir = path.join(dir, 'cli-wallet');
    const outCf = JSON.parse(
      execFileSync(
        process.execPath,
        [cliPath, 'offline-tx', '--offline', '--wallet', cliWalletDir, '--to', app.engine.bankAddress, '--game', 'coinflip', '--side', 'tails', '--app', 'cyberflip', '--seed', 'cli1', '--amount', '2.000000'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(outCf.ok, true);
    assert.equal(outCf.memo, 'DICE1:BET:coinflip:tails:cli1:app=cyberflip');

    const outLm = JSON.parse(
      execFileSync(
        process.execPath,
        [cliPath, 'offline-tx', '--offline', '--wallet', cliWalletDir, '--to', app.engine.bankAddress, '--game', 'limbo', '--multiplier', '3.50', '--seed', 'cli2', '--amount', '2.000000'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(outLm.ok, true);
    assert.equal(outLm.memo, 'DICE1:BET:limbo:350:cli2');

    const outClaim = JSON.parse(
      execFileSync(
        process.execPath,
        [cliPath, 'offline-tx', '--offline', '--wallet', cliWalletDir, '--to', app.engine.bankAddress, '--action', 'APP_CLAIM', '--app', 'cyberflip'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(outClaim.ok, true);
    assert.equal(outClaim.memo, 'GAME1:APP_CLAIM:cyberflip');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
