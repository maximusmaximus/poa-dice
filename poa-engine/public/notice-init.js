// Keep dismissed notices, active view, and Simple/Full play mode applied before app.js loads (zero FOUC).
try {
  if (localStorage.getItem('poaDice.legalNoticeDismissed') === '1') {
    document.documentElement.setAttribute('data-legal-dismissed', '');
  }
  var isBanker = /\/banker(?:\.html|\/)?$/i.test(window.location.pathname || '') || window.location.hash === '#bankPanel';
  document.documentElement.setAttribute('data-active-view', isBanker ? 'banker' : 'play');
  var search = new URLSearchParams(window.location.search || '');
  var qMode = search.get('mode');
  var fullHashes = { '#mcpPanel': 1, '#feedPanel': 1, '#rollsPanel': 1, '#bankPanel': 1 };
  var storedMode = localStorage.getItem('poaDice.playMode');
  var mode =
    qMode === 'full' || fullHashes[window.location.hash || '']
      ? 'full'
      : qMode === 'simple'
        ? 'simple'
        : storedMode === 'full'
          ? 'full'
          : 'simple';
  document.documentElement.setAttribute('data-play-mode', mode);
} catch {
  // storage unavailable
}
