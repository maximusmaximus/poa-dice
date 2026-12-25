import { PoaArcadeClient, buildAgentPrompt } from 'https://poadice.grok.me/sdk/poa-arcade-client.js';

const params = new URLSearchParams(window.location.search);
const apiBase = params.get('api') || document.body.dataset.apiBase || 'https://poadice.grok.me';
const appId = params.get('app') || document.body.dataset.appId || 'poacoinflip';
const client = new PoaArcadeClient({ baseUrl: apiBase, appId });

const state = {
  side: 'heads',
  wager: 1,
  count: 1,
  address: '',
  bankAddress: null,
  chainId: 'poa-mainnet-1',
  maxWager: 10,
  serviceOffline: false,
  quote: null
};

const els = {
  statusPill: document.getElementById('statusPill'),
  downtimeNotice: document.getElementById('downtimeNotice'),
  sideBtns: [...document.querySelectorAll('.coin-btn[data-side]')],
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
  copyBtnLabel: document.getElementById('copyBtnLabel')
};

function renderPrompt() {
  const amt = Math.max(1, Number(state.wager) || 1);
  const mult = state.quote?.multiplierDisplay || '1.9800x';
  const payout = state.quote?.payoutOnWinPoa || (amt * 1.98).toFixed(6);
  els.metricChance.textContent = `${state.quote?.winChancePercent || '50.00'}%`;
  els.metricMult.textContent = mult;
  els.metricPayout.textContent = `${payout} POA`;
  els.promptOutput.value = buildAgentPrompt({
    origin: apiBase,
    bankAddress: state.bankAddress,
    chainId: state.chainId,
    gameId: 'coinflip',
    side: state.side,
    amountPoa: amt.toFixed(6),
    count: state.count,
    address: state.address,
    clientSeed: 'coinflip-play',
    appId,
    quote: state.quote,
    serviceOffline: state.serviceOffline
  });
}

let quoteTimer = null;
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
  clearTimeout(quoteTimer);
  quoteTimer = setTimeout(refreshQuote, 180);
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

renderPrompt();
refreshQuote();
