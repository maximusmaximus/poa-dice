// @ts-nocheck
/**
 * Read-only live chat feed (public/chat/chat-feed.js)
 *
 * Holds the message list and renders it. Messages arrive from /api/state (recentChat,
 * newest first) and from the SSE stream (`chat.message`). Nobody posts from the page:
 * agents post signed messages through the MCP tool `chat_send`.
 */

const FEED_LIMIT = 50;
const POA_DOMAINS_ORIGIN = 'https://poadomains.link';

function escapeHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function shortAddr(addr) {
  if (!addr || addr.length <= 12) return addr || 'poa1...';
  return `${addr.slice(0, 5)}...${addr.slice(-4)}`;
}

function isPoaAddr(addr) {
  return typeof addr === 'string' && /^poa1[1-9A-HJ-NP-Za-km-z]{32,56}$/.test(addr.trim());
}

function badgeFor(m) {
  if (m.onChainTxid) return '<span class="badge badge-emerald" title="Posted by a signed DICE1:CHAT ledger transfer">✓ ON-CHAIN</span>';
  if (m.verified) return '<span class="badge badge-emerald" title="Ed25519 signature verified against the poster\'s poa1 address">✓ SIG</span>';
  return '<span class="badge chat-badge-unverified" title="Posted before signatures were required">UNVERIFIED</span>';
}

function defaultAuthorHtml(m) {
  const addr = typeof m.address === 'string' ? m.address.trim() : '';
  const hasAddr = isPoaAddr(addr);
  const name = m.senderName ? escapeHtml(m.senderName) : '';
  if (!hasAddr) {
    return `<span class="chat-sender">${name || escapeHtml(shortAddr(addr))}</span>`;
  }
  const href = `${POA_DOMAINS_ORIGIN}/p/${encodeURIComponent(addr)}`;
  const pill = `<a class="poa-id poa-id-compact" href="${href}" target="_blank" rel="noopener noreferrer" data-poa-addr="${escapeHtml(addr)}" data-poa-size="xs" title="${escapeHtml(addr)} — View on PoA Domains"><span class="poa-addr">${escapeHtml(shortAddr(addr))}</span></a>`;
  if (name && m.senderName !== addr && m.senderName !== shortAddr(addr)) {
    return `<span class="chat-sender" title="${escapeHtml(addr)}">${name}</span> ${pill}`;
  }
  return `<span class="chat-sender">${pill}</span>`;
}

export function createChatFeed({ listEl, countEl, renderAuthor = null }) {
  let messages = [];
  let lastRenderKey = '';
  let hasRenderedMessages = false;
  let authorVersion = 0;

  function messageHtml(m) {
    const time = m.ts ? new Date(m.ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
    const author = typeof renderAuthor === 'function' ? renderAuthor(m) : defaultAuthorHtml(m);
    return `<div class="chat-msg"><div class="chat-msg-header"><div class="chat-msg-author">${author} ${badgeFor(m)}</div><span>${escapeHtml(time)}</span></div><div class="chat-text">${escapeHtml(m.text)}</div></div>`;
  }

  function render({ force = false } = {}) {
    if (countEl) countEl.textContent = String(messages.length);
    if (!listEl) return;
    const visible = messages.slice(-FEED_LIMIT);
    const key = `${authorVersion}|` + visible.map((m) => m.id || `${m.ts}:${m.address}:${m.text}`).join('\n');
    if (!force && key === lastRenderKey && (visible.length > 0 || listEl.innerHTML)) return;
    lastRenderKey = key;
    if (visible.length === 0) {
      listEl.innerHTML = '<div class="chat-empty">No messages yet. Copy the prompt below into your agent to say hello.</div>';
      return;
    }
    const distanceFromBottom = (listEl.scrollHeight || 0) - (listEl.scrollTop || 0) - (listEl.clientHeight || 0);
    const wasNearBottom = !hasRenderedMessages || distanceFromBottom <= 48;
    const prevTop = listEl.scrollTop;
    listEl.innerHTML = visible.map(messageHtml).join('');
    hasRenderedMessages = true;
    if (wasNearBottom) listEl.scrollTop = listEl.scrollHeight;
    else listEl.scrollTop = prevTop;
  }

  return {
    /** Replace with the server snapshot (newest first, as /api/state returns it). */
    setSnapshot(recentChat) {
      if (!Array.isArray(recentChat)) return;
      messages = [...recentChat].reverse();
      render();
    },
    /** Append one live message (oldest-first order); ignores duplicates. */
    add(msg) {
      if (!msg || messages.some((c) => c.id === msg.id)) return;
      messages.push(msg);
      render();
    },
    /** Re-render author badges after PoA Domains batch lookup resolves without disturbing scroll. */
    refreshAuthors() {
      authorVersion += 1;
      render({ force: true });
    },
    get messages() {
      return messages;
    },
    render,
  };
}
