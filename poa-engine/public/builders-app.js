import {
  PoaArcadeClient,
  buildAppClaimPrompt,
  buildAppRegisterPrompt,
  buildBankFundPrompt
} from '/sdk/poa-arcade-client.js';

const origin = window.location.origin;
const client = new PoaArcadeClient({ baseUrl: origin });

const statusPill = document.getElementById('buildersStatusPill');
const navEl = document.getElementById('bldNav');
const availEl = document.getElementById('bldAvail');
const volEl = document.getElementById('bldVol');
const countEl = document.getElementById('bldAppCount');
const appsBody = document.getElementById('bldAppsBody');
const gamesBody = document.getElementById('bldGamesBody');
const claimFeedback = document.getElementById('bldClaimFeedback');

const appIdInput = document.getElementById('bldAppId');
const nameInput = document.getElementById('bldName');
const payoutInput = document.getElementById('bldPayout');
const originInput = document.getElementById('bldOrigin');
const primaryGameInput = document.getElementById('bldPrimaryGame');
const taglineInput = document.getElementById('bldTagline');
const webhookInput = document.getElementById('bldWebhook');
const listedInput = document.getElementById('bldListed');
const regPromptEl = document.getElementById('bldRegPrompt');
const snippetEl = document.getElementById('bldSnippet');

const copyFundBtn = document.getElementById('bldCopyFundBtn');
const copyRegBtn = document.getElementById('bldCopyRegBtn');
const copySnippetBtn = document.getElementById('bldCopySnippetBtn');

// Signature tester elements
const sigTsInput = document.getElementById('sigTsInput');
const sigNonceInput = document.getElementById('sigNonceInput');
const sigCanonicalPre = document.getElementById('sigCanonicalPre');
const sigRefreshBtn = document.getElementById('sigRefreshBtn');
const sigCopyCanonicalBtn = document.getElementById('sigCopyCanonicalBtn');
const sigValueInput = document.getElementById('sigValueInput');
const sigSubmitBtn = document.getElementById('sigSubmitBtn');
const sigResultBox = document.getElementById('sigResultBox');

// Operator moderation elements (token held strictly in memory)
const modStatusTag = document.getElementById('modStatusTag');
const modTokenInput = document.getElementById('modTokenInput');
const modUnlockBtn = document.getElementById('modUnlockBtn');
const modLockBtn = document.getElementById('modLockBtn');
const modFeedbackBox = document.getElementById('modFeedbackBox');

let liveBankAddress = null;
let liveChainId = 'poa-mainnet-1';
let latestApps = [];
let adminTokenMemory = '';

function makeNonce() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return 'reg_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function copyText(text, btn, defaultLabel) {
  if (!text) return;
  navigator.clipboard?.writeText(text).catch(() => {});
  if (btn) {
    btn.textContent = '✓ Copied';
    setTimeout(() => {
      btn.textContent = defaultLabel;
    }, 1800);
  }
}

function showBox(el, text, ok = null) {
  if (!el) return;
  el.textContent = text;
  el.classList.remove('hidden', 'is-ok', 'is-err');
  if (ok === true) el.classList.add('is-ok');
  else if (ok === false) el.classList.add('is-err');
}

function formValues() {
  return {
    appId: (appIdInput?.value || 'my-poa-app').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'my-poa-app',
    name: (nameInput?.value || 'My POA Game').trim(),
    payoutAddress: (payoutInput?.value || '').trim(),
    appOrigin: (originInput?.value || '').trim(),
    primaryGame: primaryGameInput?.value || 'multi',
    tagline: (taglineInput?.value || '').trim(),
    webhookUrl: (webhookInput?.value || '').trim(),
    listed: Boolean(listedInput?.checked)
  };
}

function updateCanonicalPreview() {
  if (!sigCanonicalPre) return;
  const v = formValues();
  const ts = Number(sigTsInput?.value || Math.floor(Date.now() / 1000));
  const nonce = (sigNonceInput?.value || '').trim();
  sigCanonicalPre.textContent = `POA_ARCADE_APP_V1\n${v.appId}\n${v.payoutAddress || '<payoutAddress>'}\n${v.appOrigin}\n${v.webhookUrl}\n${ts}\n${nonce}`;
}

function refreshSigParams() {
  if (sigTsInput) sigTsInput.value = String(Math.floor(Date.now() / 1000));
  if (sigNonceInput) sigNonceInput.value = makeNonce();
  updateCanonicalPreview();
}

function updatePrompts() {
  const v = formValues();
  if (regPromptEl) {
    regPromptEl.value = buildAppRegisterPrompt({
      origin,
      appId: v.appId,
      name: v.name,
      payoutAddress: v.payoutAddress,
      appOrigin: v.appOrigin,
      tagline: v.tagline,
      primaryGame: v.primaryGame,
      listed: v.listed,
      webhookUrl: v.webhookUrl
    });
  }

  if (snippetEl) {
    snippetEl.textContent = [
      `import { PoaArcadeClient, formatBankMemo } from '${origin}/sdk/poa-arcade-client.js';`,
      '',
      `const client = new PoaArcadeClient({ baseUrl: '${origin}', appId: '${v.appId}' });`,
      `const q = await client.quoteGame({ gameId: '${v.primaryGame === 'multi' ? 'coinflip' : v.primaryGame}', side: 'heads', amountPoa: '1.000000', count: 1 });`,
      '// Fund the shared bankroll anytime to raise max bet limits:',
      `const lpQuote = await client.quoteBankDeposit({ amountPoa: '100.000000', lockEpochs: 100 });`,
      `const lpMemo = formatBankMemo({ action: 'LP_ADD', lockEpochs: 100 }); // -> DICE1:LP_ADD:epochs=100`
    ].join('\n');
  }
  updateCanonicalPreview();
}

function renderApps(apps) {
  latestApps = Array.isArray(apps) ? apps : [];
  if (!appsBody) return;
  appsBody.textContent = '';
  if (!latestApps.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.textContent = 'No third-party apps registered yet. Use the form on the left to register and auto-list on /games.';
    tr.appendChild(td);
    appsBody.appendChild(tr);
    return;
  }
  const modUnlocked = Boolean(adminTokenMemory);
  for (const app of latestApps) {
    const tr = document.createElement('tr');

    const tdName = document.createElement('td');
    const title = document.createElement('div');
    title.style.fontWeight = '700';
    title.textContent = `${app.icon || '🕹️'} ${app.name}`;
    const sub = document.createElement('div');
    sub.style.fontSize = '0.7rem';
    sub.style.color = '#94a3b8';
    sub.style.marginTop = '2px';
    sub.textContent = `:app=${app.appId} · ${app.feePercent}`;
    const badge = document.createElement('span');
    badge.className = `arc-tag ${app.listed ? 'arc-tag--live' : 'arc-tag--muted'}`;
    badge.style.marginLeft = '6px';
    badge.textContent = app.adminHidden ? 'Hidden (Admin)' : app.listed ? 'Listed' : 'Unlisted';
    sub.appendChild(badge);
    tdName.appendChild(title);
    tdName.appendChild(sub);

    const tdVol = document.createElement('td');
    tdVol.textContent = `${app.betsCount} · ${Number(app.volumePoa || 0).toFixed(2)} POA`;

    const tdAcc = document.createElement('td');
    tdAcc.textContent = `${Number(app.accruedPoa || 0).toFixed(4)} POA`;

    const tdAct = document.createElement('td');
    const wrap = document.createElement('div');
    wrap.style.display = 'flex';
    wrap.style.gap = '6px';
    wrap.style.flexWrap = 'wrap';
    if (app.launchUrl) {
      const openA = document.createElement('a');
      openA.className = 'arc-btn-sm';
      openA.href = app.launchUrl;
      openA.target = '_blank';
      openA.rel = 'noopener noreferrer';
      openA.textContent = 'Open ↗';
      wrap.appendChild(openA);
    }
    const claimBtn = document.createElement('button');
    claimBtn.type = 'button';
    claimBtn.className = 'arc-btn-sm';
    claimBtn.textContent = 'Claim';
    claimBtn.addEventListener('click', () => {
      const prompt = buildAppClaimPrompt({
        origin,
        bankAddress: liveBankAddress,
        chainId: liveChainId,
        appId: app.appId,
        payoutAddress: app.payoutAddress,
        accruedPoa: app.accruedPoa
      });
      copyText(prompt, claimBtn, 'Claim');
      if (claimFeedback) {
        claimFeedback.textContent = `Copied zero-key fee claim prompt for :app=${app.appId} (${app.accruedPoa} POA accrued).`;
      }
    });
    wrap.appendChild(claimBtn);

    if (modUnlocked) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `arc-btn-sm ${app.listed ? 'arc-btn-danger' : ''}`;
      toggleBtn.textContent = app.listed ? 'Hide' : 'Show';
      toggleBtn.addEventListener('click', async () => {
        try {
          const res = await client.setAppModeration(app.appId, { listed: !app.listed }, adminTokenMemory);
          showBox(modFeedbackBox, `✓ Updated :app=${app.appId} → ${res.app.listed ? 'Listed on /games' : 'Hidden from /games'}.`, true);
          await loadData();
        } catch (err) {
          showBox(modFeedbackBox, `Moderation failed: ${err?.message || err}`, false);
        }
      });
      wrap.appendChild(toggleBtn);

      const feeWrap = document.createElement('span');
      feeWrap.className = 'arc-mod-inline';
      const feeIn = document.createElement('input');
      feeIn.type = 'number';
      feeIn.min = '0';
      feeIn.max = '25';
      feeIn.value = String(app.feeBps ?? 15);
      feeIn.className = 'arc-fee-mini';
      feeIn.title = 'Builder fee bps (0..25)';
      const saveFeeBtn = document.createElement('button');
      saveFeeBtn.type = 'button';
      saveFeeBtn.className = 'arc-btn-sm';
      saveFeeBtn.textContent = 'Set bps';
      saveFeeBtn.addEventListener('click', async () => {
        try {
          const bps = Number(feeIn.value);
          const res = await client.setAppModeration(app.appId, { feeBps: bps }, adminTokenMemory);
          showBox(modFeedbackBox, `✓ Updated :app=${app.appId} builder fee → ${res.app.feeBps} bps (${res.app.feePercent}).`, true);
          await loadData();
        } catch (err) {
          showBox(modFeedbackBox, `Fee update failed: ${err?.message || err}`, false);
        }
      });
      feeWrap.appendChild(feeIn);
      feeWrap.appendChild(saveFeeBtn);
      wrap.appendChild(feeWrap);
    }

    tdAct.appendChild(wrap);
    tr.appendChild(tdName);
    tr.appendChild(tdVol);
    tr.appendChild(tdAcc);
    tr.appendChild(tdAct);
    appsBody.appendChild(tr);
  }
}

function renderGames(games) {
  if (!gamesBody) return;
  gamesBody.textContent = '';
  for (const g of games || []) {
    const tr = document.createElement('tr');
    const tdGame = document.createElement('td');
    const link = document.createElement('a');
    link.href = g.route || '/';
    link.style.color = '#7dd3fc';
    link.style.fontWeight = '700';
    link.style.textDecoration = 'none';
    link.textContent = `${g.icon || '🎮'} ${g.name}`;
    tdGame.appendChild(link);

    const tdPlays = document.createElement('td');
    tdPlays.textContent = `${g.stats?.bets ?? 0} (${g.stats?.wins ?? 0}W / ${g.stats?.losses ?? 0}L)`;

    const tdVol = document.createElement('td');
    tdVol.textContent = `${Number(g.stats?.volumePoa || 0).toFixed(2)} POA`;

    const tdPlayers = document.createElement('td');
    tdPlayers.textContent = String(g.stats?.uniquePlayersCount ?? 0);

    tr.appendChild(tdGame);
    tr.appendChild(tdPlays);
    tr.appendChild(tdVol);
    tr.appendChild(tdPlayers);
    gamesBody.appendChild(tr);
  }
}

async function loadData() {
  try {
    const [gamesData, appsData] = await Promise.all([client.getGames(), client.getApps()]);
    liveBankAddress = gamesData.bankAddress || null;
    liveChainId = gamesData.chainId || 'poa-mainnet-1';
    const tr = gamesData.treasury || {};
    if (statusPill) {
      statusPill.textContent = `${(gamesData.games || []).filter((g) => g.enabled).length} Games Live`;
      statusPill.classList.remove('is-down');
    }
    if (navEl) navEl.textContent = `${Number(tr.bankNavPoa || gamesData.availableBankrollPoa || 0).toFixed(2)} POA`;
    if (availEl) availEl.textContent = `${Number(gamesData.availableBankrollPoa || 0).toFixed(2)} POA`;
    if (volEl) volEl.textContent = `${Number(tr.totalVolumePoa || 0).toFixed(2)} POA`;
    if (countEl) countEl.textContent = String((appsData.apps || []).length);
    renderApps(appsData.apps || []);
    renderGames(gamesData.games || []);
  } catch {
    if (statusPill) {
      statusPill.textContent = 'Offline';
      statusPill.classList.add('is-down');
    }
    renderApps([]);
  }
}

for (const el of [appIdInput, nameInput, payoutInput, originInput, primaryGameInput, taglineInput, webhookInput, listedInput]) {
  el?.addEventListener('input', updatePrompts);
  el?.addEventListener('change', updatePrompts);
}

for (const el of [sigTsInput, sigNonceInput]) {
  el?.addEventListener('input', updateCanonicalPreview);
}

sigRefreshBtn?.addEventListener('click', refreshSigParams);
sigCopyCanonicalBtn?.addEventListener('click', () => copyText(sigCanonicalPre?.textContent || '', sigCopyCanonicalBtn, '📋 Copy String'));

sigSubmitBtn?.addEventListener('click', async () => {
  const v = formValues();
  const timestamp = Number(sigTsInput?.value || 0);
  const nonce = (sigNonceInput?.value || '').trim();
  const signature = (sigValueInput?.value || '').trim();
  if (!v.payoutAddress || !signature) {
    showBox(sigResultBox, 'Enter both your poa1… Payout Address above and your Base58 Ed25519 signature first.', false);
    return;
  }
  try {
    const res = await client.registerApp({
      appId: v.appId,
      name: v.name,
      payoutAddress: v.payoutAddress,
      origin: v.appOrigin,
      tagline: v.tagline,
      primaryGame: v.primaryGame,
      listed: v.listed,
      ...(v.webhookUrl ? { webhookUrl: v.webhookUrl } : {}),
      timestamp,
      nonce,
      signature
    });
    const app = res.app;
    showBox(
      sigResultBox,
      `✓ Registered :app=${app.appId} (${app.feePercent} builder fee). ${app.listed ? 'Auto-listed under Community Apps on /games!' : 'Saved (unlisted — add a public https:// URL to auto-list on /games).'}`,
      true
    );
    if (sigValueInput) sigValueInput.value = '';
    refreshSigParams();
    await loadData();
  } catch (err) {
    showBox(sigResultBox, `✗ Registration rejected (${err?.status || 'error'}): ${err?.message || err}`, false);
  }
});

modUnlockBtn?.addEventListener('click', () => {
  const tok = (modTokenInput?.value || '').trim();
  if (!tok) {
    showBox(modFeedbackBox, 'Paste an admin bearer token first.', false);
    return;
  }
  adminTokenMemory = tok;
  if (modTokenInput) modTokenInput.value = '';
  if (modStatusTag) {
    modStatusTag.textContent = 'Unlocked';
    modStatusTag.classList.remove('arc-tag--muted');
    modStatusTag.classList.add('arc-tag--live');
  }
  modLockBtn?.classList.remove('hidden');
  showBox(modFeedbackBox, 'Operator controls unlocked for this tab session (held in memory only).', true);
  renderApps(latestApps);
});

modLockBtn?.addEventListener('click', () => {
  adminTokenMemory = '';
  if (modStatusTag) {
    modStatusTag.textContent = 'Locked';
    modStatusTag.classList.remove('arc-tag--live');
    modStatusTag.classList.add('arc-tag--muted');
  }
  modLockBtn?.classList.add('hidden');
  showBox(modFeedbackBox, 'Operator controls locked and token cleared from memory.', null);
  renderApps(latestApps);
});

copyFundBtn?.addEventListener('click', () => {
  const prompt = buildBankFundPrompt({
    origin,
    bankAddress: liveBankAddress,
    chainId: liveChainId,
    amountPoa: '100.000000',
    lockEpochs: 100
  });
  copyText(prompt, copyFundBtn, '📋 Copy Fund Prompt');
});

copyRegBtn?.addEventListener('click', () => copyText(regPromptEl?.value || '', copyRegBtn, '📋 Copy Prompt'));
copySnippetBtn?.addEventListener('click', () => copyText(snippetEl?.textContent || '', copySnippetBtn, '📋 Copy Code'));

refreshSigParams();
updatePrompts();
loadData();
