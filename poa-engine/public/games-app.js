import { PoaArcadeClient } from '/sdk/poa-arcade-client.js';

const client = new PoaArcadeClient({ baseUrl: window.location.origin });
const pill = document.getElementById('gamesBankPill');
const availChip = document.getElementById('gamesAvailChip');

async function loadGames() {
  try {
    const data = await client.getGames();
    if (pill) {
      pill.textContent = `${data.games.filter((g) => g.enabled).length} Live`;
      pill.classList.remove('is-down');
    }
    if (availChip) {
      availChip.textContent = `Bankroll available: ${Number(data.availableBankrollPoa || 0).toFixed(2)} POA`;
    }
    for (const g of data.games || []) {
      const statusEl = document.querySelector(`[data-game-status="${g.id}"]`);
      const maxEl = document.querySelector(`[data-game-max="${g.id}"]`);
      const betsEl = document.querySelector(`[data-game-bets="${g.id}"]`);
      if (statusEl) {
        statusEl.textContent = g.enabled ? 'LIVE' : 'PAUSED';
        statusEl.classList.toggle('arc-preview-badge--live', Boolean(g.enabled));
        statusEl.classList.toggle('arc-preview-badge--paused', !g.enabled);
      }
      if (maxEl) maxEl.textContent = `${Number(g.maxProfitPoa || 0).toFixed(2)} POA`;
      if (betsEl) betsEl.textContent = String(g.stats?.bets ?? 0);
    }
  } catch {
    if (pill) {
      pill.textContent = 'Offline';
      pill.classList.add('is-down');
    }
    if (availChip) availChip.textContent = 'Bankroll temporarily unavailable';
  }
}

loadGames();
