import {
  PoaArcadeClient,
  buildAgentPrompt,
  buildBankFundPrompt,
  formatGameMemo,
  verifyProofOffline
} from '/sdk/poa-arcade-client.js';
import { mountFundBankModal } from '/fund-bank-modal.js';

const origin = window.location.origin;
const client = new PoaArcadeClient({ baseUrl: origin, appId: 'poacoinflip' });

const state = {
  side: 'heads',
  wager: 1,
  count: 1,
  address: '',
  bankAddress: null,
  chainId: 'poa-mainnet-1',
  maxWager: null,
  serviceOffline: false,
  quote: null,
  recentPlays: []
};

const els = {
  statusPill: document.getElementById('statusPill'),
  downtimeNotice: document.getElementById('downtimeNotice'),
  sideBtns: [...document.querySelectorAll('.arc-coin-btn[data-side]')],
  wagerInput: document.getElementById('wagerInput'),
  wagerChips: [...document.querySelectorAll('.arc-chip[data-wager]')],
  countChips: [...document.querySelectorAll('.arc-chip[data-count]')],
  addressInput: document.getElementById('addressInput'),
  metricChance: document.getElementById('metricChance'),
  metricMult: document.getElementById('metricMult'),
  metricPayout: document.getElementById('metricPayout'),
  maxWagerHint: document.getElementById('maxWagerHint'),
  quoteNote: document.getElementById('quoteNote'),
  promptOutput: document.getElementById('promptOutput'),
  copyBtn: document.getElementById('copyPromptBtn'),
  copyBtnLabel: document.getElementById('copyBtnLabel'),
  topFundBankBtn: document.getElementById('topFundBankBtn'),
  openFundBankBtn: document.getElementById('openFundBankBtn'),
  copyFundBankBtn: document.getElementById('copyFundBankBtn'),
  recentPlaysFeed: document.getElementById('recentPlaysFeed'),
  offlineCmdPre: document.getElementById('offlineCmdPre'),
  copyOfflineBtn: document.getElementById('copyOfflineBtn'),
  vServerSeed: document.getElementById('vServerSeed'),
  vServerHash: document.getElementById('vServerHash'),
  vClientSeed: document.getElementById('vClientSeed'),
  vNonce: document.getElementById('vNonce'),
  vTxid: document.getElementById('vTxid'),
  vSide: document.getElementById('vSide'),
  vRunBtn: document.getElementById('vRunBtn'),
  vOutput: document.getElementById('vOutput')
};

function renderPrompt() {
  const amt = Math.max(1, Number(state.wager) || 1);
  const mult = state.quote?.multiplierDisplay || '1.9800x';
  const payout = state.quote?.payoutOnWinPoa || (amt * 1.98).toFixed(6);
  els.metricChance.textContent = `${state.quote?.winChancePercent || '50.00'}%`;
  els.metricMult.textContent = mult;
  els.metricPayout.textContent = `${payout} POA`;
  els.promptOutput.value = buildAgentPrompt({
    origin,
    bankAddress: state.bankAddress,
    chainId: state.chainId,
    gameId: 'coinflip',
    side: state.side,
    amountPoa: amt.toFixed(6),
    count: state.count,
    address: state.address,
    clientSeed: 'coinflip-play',
    appId: 'poacoinflip',
    quote: state.quote,
    serviceOffline: state.serviceOffline
  });
  if (els.offlineCmdPre) {
    const memo = formatGameMemo({ gameId: 'coinflip', side: state.side, clientSeed: 'coinflip-play' });
    els.offlineCmdPre.textContent = `node poa.mjs send --node https://minepoa.com --wallet ~/.poa --to ${state.bankAddress || '<bankAddress>'} --amount ${amt.toFixed(6)} --memo "${memo}"`;
  }
}

function renderRecentPlays() {
  if (!els.recentPlaysFeed) return;
  els.recentPlaysFeed.textContent = '';
  const list = state.recentPlays.slice(0, 8);
  if (!list.length) {
    const row = document.createElement('div');
    row.className = 'arc-mini-row';
    row.textContent = 'No coinflip plays settled yet.';
    els.recentPlaysFeed.appendChild(row);
    return;
  }
  for (const b of list) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'arc-mini-row';
    row.style.cursor = 'pointer';
    row.style.width = '100%';
    row.style.textAlign = 'left';
    const left = document.createElement('span');
    left.textContent = `${String(b.address || '').slice(0, 10)}… · Pick ${String(b.targetDisplay || b.direction || '').toUpperCase()} · ${Number(b.wagerPoa || 0).toFixed(2)} POA`;
    const right = document.createElement('span');
    right.className = b.won ? 'arc-mini-row-win' : 'arc-mini-row-loss';
    right.textContent = `${b.rollDisplay || (b.won ? 'WIN' : 'LOSS')} ${b.won ? `+${Number(b.payoutPoa || 0).toFixed(2)}` : '0'} POA`;
    row.appendChild(left);
    row.appendChild(right);
    row.addEventListener('click', () => {
      if (els.vServerHash) els.vServerHash.value = b.provablyFair?.serverSeedHash || '';
      if (els.vClientSeed) els.vClientSeed.value = b.provablyFair?.clientSeed || 'coinflip-play';
      if (els.vNonce) els.vNonce.value = String(b.provablyFair?.nonce || 1);
      if (els.vTxid) els.vTxid.value = b.betTxid || '';
      if (els.vSide) els.vSide.value = b.direction === 'tails' ? 'tails' : 'heads';
    });
    els.recentPlaysFeed.appendChild(row);
  }
}

async function loadRecentPlays() {
  try {
    const st = await client.getState();
    if (st?.bankAddress && !state.bankAddress) state.bankAddress = st.bankAddress;
    state.recentPlays = (st?.recentBets || []).filter((b) => (b.gameId || 'dice') === 'coinflip');
    renderRecentPlays();
    renderPrompt();
  } catch {
    // ignore when offline
  }
}

let timer = null;
async function refreshQuote() {
  const amt = Math.max(1, Number(state.wager) || 1).toFixed(6);
  try {
    const q = await client.quoteGame({
      gameId: 'coinflip',
      side: state.side,
      amountPoa: amt,
      count: state.count,
      address: state.address.startsWith('poa1') ? state.address : '',
      clientSeed: 'coinflip-play'
    });
    state.quote = q;
    state.serviceOffline = false;
    if (q.transferTemplate?.to) state.bankAddress = q.transferTemplate.to;
    if (q.transferTemplate?.chainId) state.chainId = q.transferTemplate.chainId;
    const maxHint = Number(q.maxWagerForCountPoa || q.maxAllowedWagerPoa || 0);
    if (maxHint > 0) {
      state.maxWager = Math.max(1, Math.floor(maxHint * 100) / 100);
      els.maxWagerHint.textContent = `Max: ${state.maxWager.toFixed(2)} POA`;
    }
    els.statusPill.textContent = q.valid ? 'Live' : 'Paused';
    els.statusPill.classList.toggle('is-down', !q.valid);
    els.downtimeNotice.classList.toggle('hidden', q.valid || q.code === 'below_min' || q.code === 'kelly_cap');
    els.quoteNote.textContent = q.valid ? `Edge ${q.houseEdgePercent || '1.00'}% · Zero-key` : q.reason || q.error || 'Check limits';
  } catch {
    state.serviceOffline = true;
    els.statusPill.textContent = 'Offline';
    els.statusPill.classList.add('is-down');
    els.downtimeNotice.classList.remove('hidden');
    els.quoteNote.textContent = 'Offline fallback prompt ready';
  }
  renderPrompt();
}

function scheduleQuote() {
  renderPrompt();
  clearTimeout(timer);
  timer = setTimeout(refreshQuote, 180);
}

for (const btn of els.sideBtns) {
  btn.addEventListener('click', () => {
    state.side = btn.dataset.side === 'tails' ? 'tails' : 'heads';
    for (const b of els.sideBtns) {
      const active = b.dataset.side === state.side;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    scheduleQuote();
  });
}

els.wagerInput.addEventListener('input', () => {
  state.wager = Math.max(0, Number(els.wagerInput.value) || 0);
  scheduleQuote();
});

for (const chip of els.wagerChips) {
  chip.addEventListener('click', () => {
    const kind = chip.dataset.wager;
    let next = Number(els.wagerInput.value) || 1;
    if (kind === 'min') next = 1;
    else if (kind === 'half') next = Math.max(1, Math.round((next / 2) * 100) / 100);
    else if (kind === 'double') next = Math.min(state.maxWager || 1000, Math.round(next * 2 * 100) / 100);
    else if (kind === 'max') next = Math.max(1, state.maxWager || 1);
    state.wager = next;
    els.wagerInput.value = String(next);
    scheduleQuote();
  });
}

for (const chip of els.countChips) {
  chip.addEventListener('click', () => {
    state.count = Number(chip.dataset.count) || 1;
    for (const c of els.countChips) c.classList.toggle('is-active', Number(c.dataset.count) === state.count);
    scheduleQuote();
  });
}

els.addressInput.addEventListener('input', () => {
  state.address = els.addressInput.value.trim();
  scheduleQuote();
});

els.copyBtn.addEventListener('click', async () => {
  renderPrompt();
  try {
    await navigator.clipboard.writeText(els.promptOutput.value);
  } catch {
    els.promptOutput.select();
    document.execCommand('copy');
  }
  els.copyBtnLabel.textContent = state.serviceOffline ? 'Copied (chain/site down — retry shortly)' : 'Copied!';
  setTimeout(() => {
    els.copyBtnLabel.textContent = 'Copy prompt';
  }, 2200);
});

els.copyFundBankBtn?.addEventListener('click', () => {
  const prompt = buildBankFundPrompt({
    origin,
    bankAddress: state.bankAddress,
    chainId: state.chainId,
    amountPoa: '100.000000',
    lockEpochs: 100,
    address: state.address
  });
  navigator.clipboard?.writeText(prompt).catch(() => {});
  els.copyFundBankBtn.textContent = '✓ Copied';
  setTimeout(() => {
    els.copyFundBankBtn.textContent = '📋 Copy Fund Prompt';
  }, 1800);
});

els.copyOfflineBtn?.addEventListener('click', () => {
  navigator.clipboard?.writeText(els.offlineCmdPre?.textContent || '').catch(() => {});
  els.copyOfflineBtn.textContent = '✓ Copied';
  setTimeout(() => {
    els.copyOfflineBtn.textContent = '📋 Copy Offline Command';
  }, 1800);
});

els.vRunBtn?.addEventListener('click', async () => {
  if (!els.vOutput) return;
  const serverSeed = (els.vServerSeed?.value || '').trim();
  els.vOutput.classList.remove('hidden');
  if (!serverSeed) {
    els.vOutput.textContent = 'Paste a revealed server_seed first.';
    return;
  }
  const res = await verifyProofOffline({
    gameId: 'coinflip',
    serverSeed,
    serverSeedHash: (els.vServerHash?.value || '').trim() || null,
    clientSeed: (els.vClientSeed?.value || 'coinflip-play').trim(),
    nonce: Number(els.vNonce?.value || 1),
    betTxid: (els.vTxid?.value || '0').trim(),
    side: els.vSide?.value === 'tails' ? 'tails' : 'heads'
  });
  els.vOutput.textContent = JSON.stringify(res, null, 2);
});

client.subscribeEvents({
  onEvent(evt) {
    if (evt?.type === 'bet.settled' && (evt.payload?.gameId || 'dice') === 'coinflip') {
      state.recentPlays.unshift(evt.payload);
      if (state.recentPlays.length > 20) state.recentPlays.pop();
      renderRecentPlays();
    }
  }
});

const fundModal = mountFundBankModal({
  client,
  getContext: () => ({
    origin,
    bankAddress: state.bankAddress,
    chainId: state.chainId,
    address: state.address
  })
});
els.topFundBankBtn?.addEventListener('click', () => fundModal.open());
els.openFundBankBtn?.addEventListener('click', () => fundModal.open());

renderPrompt();
refreshQuote();
loadRecentPlays();
