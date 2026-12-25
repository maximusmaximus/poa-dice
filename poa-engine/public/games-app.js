import { PoaArcadeClient } from '/sdk/poa-arcade-client.js';

const client = new PoaArcadeClient({ baseUrl: window.location.origin });
const pill = document.getElementById('gamesBankPill');
const availChip = document.getElementById('gamesAvailChip');
const navVal = document.getElementById('gamesNavVal');
const totalVolVal = document.getElementById('gamesTotalVolVal');
const totalBetsVal = document.getElementById('gamesTotalBetsVal');
const communityGrid = document.getElementById('communityAppsGrid');

function renderCommunityApps(apps) {
  if (!communityGrid) return;
  communityGrid.textContent = '';
  if (!Array.isArray(apps) || apps.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'arc-community-empty';
    empty.style.gridColumn = '1 / -1';
    const msg = document.createElement('span');
    msg.textContent = 'No community apps listed yet — register your frontend in seconds to appear here and earn 0.15% builder fees.';
    const cta = document.createElement('a');
    cta.className = 'arc-btn-primary';
    cta.href = '/builders';
    cta.textContent = 'Open Builders Portal →';
    empty.appendChild(msg);
    empty.appendChild(cta);
    communityGrid.appendChild(empty);
    return;
  }

  for (const app of apps) {
    const card = document.createElement('a');
    card.className = 'arc-community-card';
    card.href = app.launchUrl;
    card.target = '_blank';
    card.rel = 'noopener noreferrer';
    card.dataset.communityApp = app.appId;

    const top = document.createElement('div');
    top.className = 'arc-community-top';
    const title = document.createElement('h3');
    title.className = 'arc-community-title';
    title.textContent = `${app.icon || '🕹️'} ${app.name}`;
    const tag = document.createElement('span');
    tag.className = 'arc-tag';
    tag.textContent = app.primaryGame === 'multi' ? 'Multi-game' : String(app.primaryGame || 'game').toUpperCase();
    top.appendChild(title);
    top.appendChild(tag);

    const desc = document.createElement('p');
    desc.className = 'arc-game-desc';
    desc.textContent = app.tagline || `Community frontend (:app=${app.appId}) powered by the shared POA bankroll.`;

    const stats = document.createElement('div');
    stats.className = 'arc-game-stats arc-game-stats--3';
    const makeStat = (label, val) => {
      const box = document.createElement('div');
      const l = document.createElement('span');
      l.className = 'arc-game-stat-label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'arc-game-stat-val';
      v.textContent = val;
      box.appendChild(l);
      box.appendChild(v);
      return box;
    };
    stats.appendChild(makeStat('Plays', String(app.betsCount ?? 0)));
    stats.appendChild(makeStat('Volume', `${Number(app.volumePoa || 0).toFixed(1)} POA`));
    stats.appendChild(makeStat('Players', String(app.uniquePlayersCount ?? 0)));

    const cta = document.createElement('span');
    cta.className = 'arc-play-cta';
    cta.textContent = 'Launch app ↗';

    card.appendChild(top);
    card.appendChild(desc);
    card.appendChild(stats);
    card.appendChild(cta);
    communityGrid.appendChild(card);
  }
}

async function loadGames() {
  try {
    const data = await client.getGames();
    const tr = data.treasury || {};
    if (pill) {
      pill.textContent = `${data.games.filter((g) => g.enabled).length} Live`;
      pill.classList.remove('is-down');
    }
    if (availChip) {
      availChip.textContent = `Bankroll available: ${Number(data.availableBankrollPoa || 0).toFixed(2)} POA`;
    }
    if (navVal) navVal.textContent = `${Number(tr.bankNavPoa || data.availableBankrollPoa || 0).toFixed(2)} POA`;
    if (totalVolVal) totalVolVal.textContent = `${Number(tr.totalVolumePoa || 0).toFixed(2)} POA`;
    if (totalBetsVal) totalBetsVal.textContent = String(tr.totalBetsCount ?? 0);

    for (const g of data.games || []) {
      const statusEl = document.querySelector(`[data-game-status="${g.id}"]`);
      const maxEl = document.querySelector(`[data-game-max="${g.id}"]`);
      const betsEl = document.querySelector(`[data-game-bets="${g.id}"]`);
      const volEl = document.querySelector(`[data-game-vol="${g.id}"]`);
      if (statusEl) {
        statusEl.textContent = g.enabled ? 'LIVE' : 'PAUSED';
        statusEl.classList.toggle('arc-preview-badge--live', Boolean(g.enabled));
        statusEl.classList.toggle('arc-preview-badge--paused', !g.enabled);
      }
      if (maxEl) maxEl.textContent = `${Number(g.maxProfitPoa || 0).toFixed(2)} POA`;
      if (betsEl) betsEl.textContent = String(g.stats?.bets ?? 0);
      if (volEl) volEl.textContent = `${Number(g.stats?.volumePoa || 0).toFixed(1)} POA`;
    }
    renderCommunityApps(data.communityApps || []);
  } catch {
    if (pill) {
      pill.textContent = 'Offline';
      pill.classList.add('is-down');
    }
    if (availChip) availChip.textContent = 'Bankroll temporarily unavailable';
  }
}

loadGames();
