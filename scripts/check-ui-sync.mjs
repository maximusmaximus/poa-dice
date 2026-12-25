#!/usr/bin/env node
/**
 * scripts/check-ui-sync.mjs — keeps the Grok app's UI copy in step with the engine's static UI.
 *
 * The deployed site renders `src/poa-ui/*` and `src/styles/poa-dice.css` through TanStack Start.
 * The standalone Node server (`poa-engine/src/server.mjs`) and the engine tests use
 * `poa-engine/public/*`. Both must stay the same UI, so this check fails when they drift:
 *  - chat/*, notice-dismiss.js and the stylesheet are byte-identical;
 *  - app.js differs only in how it imports ledgerUiState;
 *  - shell.html is the <body> of index.html without its <script> tags.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const errors = [];

const identical = [
  ['src/poa-ui/chat/chat-feed.js', 'poa-engine/public/chat/chat-feed.js'],
  ['src/poa-ui/chat/chat-join-prompt.js', 'poa-engine/public/chat/chat-join-prompt.js'],
  ['src/poa-ui/chat/chat.css', 'poa-engine/public/chat/chat.css'],
  ['src/poa-ui/notice-dismiss.js', 'poa-engine/public/notice-dismiss.js'],
  ['src/styles/poa-dice.css', 'poa-engine/public/styles.css'],
  ['public/terms.html', 'poa-engine/public/terms.html'],
  ['packages/poa-arcade-client/index.js', 'poa-engine/public/sdk/poa-arcade-client.js'],
];
for (const [app, engine] of identical) {
  if (read(app) !== read(engine)) errors.push(`${app} differs from ${engine}`);
}
const identicalBinary = [
  ['public/og.jpg', 'poa-engine/public/og.jpg'],
  ['public/og-banker.jpg', 'poa-engine/public/og-banker.jpg'],
];
for (const [app, engine] of identicalBinary) {
  const a = fs.readFileSync(path.join(ROOT, app));
  const b = fs.readFileSync(path.join(ROOT, engine));
  if (!a.equals(b)) errors.push(`${app} differs from ${engine}`);
}

const APP_IMPORT = "import { ledgerUiState } from '../../poa-engine/src/ledger-ui.mjs';";
const ENGINE_IMPORT = "import { ledgerUiState } from './ledger-ui.js';";
const appJs = read('src/poa-ui/app.js');
const engineJs = read('poa-engine/public/app.js');
if (!appJs.includes(APP_IMPORT)) errors.push('src/poa-ui/app.js no longer imports ../../poa-engine/src/ledger-ui.mjs');
if (appJs.replace(APP_IMPORT, ENGINE_IMPORT) !== engineJs) {
  errors.push('src/poa-ui/app.js differs from poa-engine/public/app.js beyond the ledger-ui import line');
}

const indexHtml = read('poa-engine/public/index.html');
const body = indexHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
if (!body) {
  errors.push('poa-engine/public/index.html has no <body>');
} else {
  const expected = body[1].replace(/^[ \t]*<script\b[^>]*><\/script>[ \t]*\r?\n/gim, '');
  if (read('src/poa-ui/shell.html') !== expected) {
    errors.push('src/poa-ui/shell.html is not the <body> of poa-engine/public/index.html (without <script> tags)');
  }
}

const css = read('src/styles/poa-dice.css');
for (const sel of ['.terms-gate', '.terms-dialog', '.terms-scroll', '.terms-btn-agree', '.xero-terms']) {
  if (!css.includes(sel)) {
    errors.push(`src/styles/poa-dice.css is missing required React TermsGate selector "${sel}"`);
  }
}

if (errors.length) {
  console.error('UI sync check FAILED (update src/poa-ui and poa-engine/public together):');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, uiSync: identical.length + 2 }));
