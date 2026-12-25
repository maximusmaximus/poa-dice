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

let liveBankAddress = null;
let liveChainId = 'poa-mainnet-1';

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

function updatePrompts() {
  const appId = (appIdInput?.value || 'my-poa-app').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'my-poa-app';
  const name = (nameInput?.value || 'My POA Game').trim();
  const payoutAddress = (payoutInput?.value || '').trim();
  const appOrigin = (originInput?.value || '').trim();
  const primaryGame = primaryGameInput?.value || 'multi';
  const tagline = (taglineInput?.value || '').trim();
  const webhookUrl = (webhookInput?.value || '').trim();
  const listed = Boolean(listedInput?.checked);

  if (regPromptEl) {
    regPromptEl.value = buildAppRegisterPrompt({
      origin,
      appId,
      name,
      payoutAddress,
      appOrigin,
      tagline,
      primaryGame,
      listed,
      webhookUrl
    });
  }

  if (snippetEl) {
    snippetEl.textContent = [
      `import { PoaArcadeClient, formatBankMemo } from '${origin}/sdk/poa-arcade-client.js';`,
      '',
      `const client = new PoaArcadeClient({ baseUrl: '${origin}', appId: '${appId}' });`,
      `const q = await client.quoteGame({ gameId: '${primaryGame === 'multi' ? 'coinflip' : primaryGame}', side: 'heads', amountPoa: '1.000000', count: 1 });`,
      '// Fund the shared bankroll anytime to raise max bet limits:',
      `const lpQuote = await client.quoteBankDeposit({ amountPoa: '100.000000', lockEpochs: 100 });`,
      `const lpMemo = formatBankMemo({ action: 'LP_ADD', lockEpochs: 100 }); // -> DICE1:LP_ADD:epochs=100`
    ].join('\n');
  }
}

function renderApps(apps) {
  if (!appsBody) return;
  appsBody.textContent = '';
  if (!apps || !apps.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.textContent = 'No third-party apps registered yet. Use the form on the left to register and auto-list on /games.';
    tr.appendChild(td);
    appsBody.appendChild(tr);
    return;
  }
  for (const app of apps) {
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
    badge.textContent = app.listed ? 'Listed' : 'Unlisted';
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

updatePrompts();
loadData();
