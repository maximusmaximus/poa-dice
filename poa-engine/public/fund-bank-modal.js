import { buildBankFundPrompt, formatBankMemo } from '/sdk/poa-arcade-client.js';

const AMT_PRESETS = [10, 50, 100, 500];
const LOCK_PRESETS = [
  { epochs: 0, label: '0 (1.00x)' },
  { epochs: 10, label: '10 (1.10x)' },
  { epochs: 100, label: '100 (1.60x)' },
  { epochs: 250, label: '250 (2.15x)' },
  { epochs: 1000, label: '1,000 (4.00x)' }
];

export function mountFundBankModal({ client, getContext }) {
  const modalState = {
    open: false,
    amount: 100,
    lockEpochs: 100,
    referrer: '',
    quote: null
  };

  const backdrop = document.createElement('div');
  backdrop.id = 'fundBankModal';
  backdrop.className = 'arc-modal-backdrop hidden';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'fundModalTitle');

  const card = document.createElement('div');
  card.className = 'arc-modal-card';

  const head = document.createElement('div');
  head.className = 'arc-modal-head';
  const h2 = document.createElement('h2');
  h2.id = 'fundModalTitle';
  h2.textContent = '🏦 Fund the Shared Bankroll';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'arc-modal-close';
  closeBtn.setAttribute('aria-label', 'Close fund bankroll dialog');
  closeBtn.textContent = '×';
  head.append(h2, closeBtn);

  const sub = document.createElement('p');
  sub.className = 'arc-panel-sub';
  sub.textContent =
    'Every game shares ONE POA LP bankroll. Staking raises max bets across Dice, Coinflip & Limbo and earns house-edge yield + staking incentives (min 10 POA).';

  const metrics = document.createElement('div');
  metrics.className = 'arc-metrics';
  const mkMetric = (label, init) => {
    const m = document.createElement('div');
    m.className = 'arc-metric';
    const l = document.createElement('span');
    l.className = 'arc-metric-label';
    l.textContent = label;
    const v = document.createElement('span');
    v.className = 'arc-metric-val';
    v.textContent = init;
    m.append(l, v);
    metrics.appendChild(m);
    return v;
  };
  const mShare = mkMetric('Pool Share', '—');
  const mConv = mkMetric('Conviction', '—');
  const mVip = mkMetric('VIP Edge', '1.00%');

  // Amount field
  const fAmt = document.createElement('div');
  fAmt.className = 'arc-field';
  const lAmt = document.createElement('label');
  lAmt.className = 'arc-field-label';
  lAmt.htmlFor = 'fmAmtInput';
  const lAmtLeft = document.createElement('span');
  lAmtLeft.textContent = 'Stake Amount (POA · min 10)';
  const lAmtRight = document.createElement('span');
  lAmtRight.textContent = 'ERC-4626 LP';
  lAmt.append(lAmtLeft, lAmtRight);
  const amtInput = document.createElement('input');
  amtInput.id = 'fmAmtInput';
  amtInput.className = 'arc-input';
  amtInput.type = 'number';
  amtInput.min = '10';
  amtInput.step = '10';
  amtInput.value = '100';
  const amtChips = document.createElement('div');
  amtChips.className = 'arc-chips';
  const amtChipBtns = AMT_PRESETS.map((v) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `arc-chip${v === 100 ? ' is-active' : ''}`;
    b.textContent = `${v} POA`;
    b.addEventListener('click', () => {
      modalState.amount = v;
      amtInput.value = String(v);
      scheduleQuote();
    });
    amtChips.appendChild(b);
    return { v, b };
  });
  fAmt.append(lAmt, amtInput, amtChips);

  // Lock presets
  const fLock = document.createElement('div');
  fLock.className = 'arc-field';
  const lLock = document.createElement('span');
  lLock.className = 'arc-field-label';
  const lLockSpan = document.createElement('span');
  lLockSpan.textContent = 'Conviction Lock (1h epochs)';
  lLock.appendChild(lLockSpan);
  const lockChips = document.createElement('div');
  lockChips.className = 'arc-chips';
  const lockChipBtns = LOCK_PRESETS.map((p) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `arc-chip${p.epochs === 100 ? ' is-active' : ''}`;
    b.textContent = p.label;
    b.addEventListener('click', () => {
      modalState.lockEpochs = p.epochs;
      scheduleQuote();
    });
    lockChips.appendChild(b);
    return { epochs: p.epochs, b };
  });
  fLock.append(lLock, lockChips);

  // Referrer
  const fRef = document.createElement('div');
  fRef.className = 'arc-field';
  const lRef = document.createElement('label');
  lRef.className = 'arc-field-label';
  lRef.htmlFor = 'fmRefInput';
  const lRefSpan = document.createElement('span');
  lRefSpan.textContent = 'Referrer Address (optional · +10–15% boost)';
  lRef.appendChild(lRefSpan);
  const refInput = document.createElement('input');
  refInput.id = 'fmRefInput';
  refInput.className = 'arc-input';
  refInput.type = 'text';
  refInput.placeholder = 'poa1… (optional)';
  fRef.append(lRef, refInput);

  // Prompt + copy
  const fPrompt = document.createElement('div');
  fPrompt.className = 'arc-field';
  const lPrompt = document.createElement('div');
  lPrompt.className = 'arc-field-label';
  const lPLeft = document.createElement('span');
  lPLeft.textContent = 'Zero-Key Agent Stake Prompt';
  const lPRight = document.createElement('span');
  lPrompt.append(lPLeft, lPRight);
  const promptArea = document.createElement('textarea');
  promptArea.className = 'arc-prompt';
  promptArea.readOnly = true;
  promptArea.setAttribute('aria-label', 'Bankroll funding agent prompt');
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'arc-copy-btn';
  copyBtn.textContent = 'Copy Stake Prompt';
  fPrompt.append(lPrompt, promptArea, copyBtn);

  const footer = document.createElement('div');
  footer.className = 'arc-modal-footer';
  const footNote = document.createElement('span');
  footNote.textContent = 'Zero browser private keys · signs via MCP bank_stake';
  const footLink = document.createElement('a');
  footLink.href = '/banker';
  footLink.textContent = 'Full /banker dashboard →';
  footer.append(footNote, footLink);

  card.append(head, sub, metrics, fAmt, fLock, fRef, fPrompt, footer);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  function render() {
    const ctx = getContext();
    const amt = Math.max(10, Number(modalState.amount) || 10);
    const memo = formatBankMemo({ action: 'LP_ADD', lockEpochs: modalState.lockEpochs, referrer: modalState.referrer.trim() || null });
    lPRight.textContent = `Memo: ${memo}`;
    promptArea.value = buildBankFundPrompt({
      origin: ctx.origin,
      bankAddress: ctx.bankAddress,
      chainId: ctx.chainId,
      amountPoa: amt.toFixed(6),
      lockEpochs: modalState.lockEpochs,
      referrer: modalState.referrer.trim(),
      address: ctx.address || ''
    });
    for (const { v, b } of amtChipBtns) b.classList.toggle('is-active', Number(modalState.amount) === v);
    for (const { epochs, b } of lockChipBtns) b.classList.toggle('is-active', modalState.lockEpochs === epochs);
    mShare.textContent = modalState.quote?.shareOfLpPoolPercent ? `${Number(modalState.quote.shareOfLpPoolPercent).toFixed(2)}%` : '—';
    mConv.textContent = modalState.quote?.projectedConvictionMultiplier || modalState.quote?.initialConvictionMultiplier || '—';
    mVip.textContent = modalState.quote?.unlockedVipTier?.houseEdgePercent ? `${modalState.quote.unlockedVipTier.houseEdgePercent}%` : '1.00%';
    lAmtRight.textContent = modalState.quote?.valid === false ? modalState.quote.error || 'Check amount' : 'ERC-4626 LP';
  }

  let qTimer = null;
  async function refreshQuote() {
    const ctx = getContext();
    const amt = Math.max(10, Number(modalState.amount) || 10);
    try {
      modalState.quote = await client.quoteBankDeposit({
        amountPoa: amt.toFixed(6),
        lockEpochs: modalState.lockEpochs,
        address: ctx.address && ctx.address.startsWith('poa1') ? ctx.address : ''
      });
    } catch {
      modalState.quote = null;
    }
    render();
  }

  function scheduleQuote() {
    render();
    clearTimeout(qTimer);
    qTimer = setTimeout(refreshQuote, 150);
  }

  function open() {
    modalState.open = true;
    backdrop.classList.remove('hidden');
    scheduleQuote();
  }

  function close() {
    modalState.open = false;
    backdrop.classList.add('hidden');
  }

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  document.addEventListener('keydown', (e) => {
    if (modalState.open && e.key === 'Escape') close();
  });
  amtInput.addEventListener('input', () => {
    modalState.amount = Math.max(0, Number(amtInput.value) || 0);
    scheduleQuote();
  });
  refInput.addEventListener('input', () => {
    modalState.referrer = refInput.value.trim();
    render();
  });
  copyBtn.addEventListener('click', () => {
    navigator.clipboard?.writeText(promptArea.value).catch(() => {});
    copyBtn.textContent = '✓ Stake Prompt Copied!';
    setTimeout(() => {
      copyBtn.textContent = 'Copy Stake Prompt';
    }, 2000);
  });

  return { open, close };
}
