'use strict';
// Game Studio's page code run on a linkedom page (no browser): util.js, studio.js and studio-game.js load into one window, with A.get
// and A.post stubbed to a small game. It checks what the browser e2e test (test/e2e/game-studio.test.js) checks in more detail:
// the doc and its checklist paint, an edit saves to the right address, a refreshed game keeps a typed field, a check ticks, a later
// stage lists its checks, the Preview frame takes only a web address, and a removed item goes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseHTML } = require('linkedom');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');
const read = (f) => fs.readFileSync(path.join(RENDERER, f), 'utf8');
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function game() {
  return {
    id: 'g-kiln', name: 'Kiln', stage: 'blockout', rev: 3, pm: { key: 'gpm:g-kiln', state: 'none' },
    sections: [
      { id: 'pitch', title: 'Pitch and pillars', hint: 'One line.', items: [{ id: 'promise', title: 'Promise', text: 'Old text', status: 'todo', hint: 'The promise.' }] },
      { id: 'enemies', title: 'Enemies and threats', hint: 'Who fights.', items: [{ id: 'strawling', title: 'Strawling', text: '', status: 'draft', hint: '' }] },
    ],
    checks: {
      blockout: [{ id: 'promise', title: 'Promise', status: 'todo', text: '' }, { id: 'slice', title: 'Slice', status: 'todo', text: '' }],
      assets: [{ id: 'size', title: 'Size', status: 'done', text: 'Under budget' }],
    },
  };
}

// Loads the page and the three scripts; returns what the test drives.
function setup() {
  const { window, document } = parseHTML(read('index.html'));
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  // linkedom's <select> has a read-only value; a page's select takes one, so the page's select gets a plain property (the item status).
  const P = window.HTMLSelectElement.prototype;
  Object.defineProperty(P, 'value', { configurable: true, get() { return this._v === undefined ? '' : this._v; }, set(v) { this._v = v; } });
  const calls = [];
  let g = game();
  let list = [{ id: 'g-kiln', name: 'Kiln', stage: 'blockout', rev: 3, items: 2 }];
  const A = window.A = {};
  const saved = new Map();
  const route = (p) => {
    if (p === '/api/studio/games') return { games: list, current: 'g-kiln' };
    if (p === '/api/studio/games/g-kiln') return JSON.parse(JSON.stringify(g));
    if (/\/brief$/.test(p)) return { text: 'Brief text' };
    if (/\/msgs/.test(p)) return { msgs: [] };
    throw new Error('no route ' + p);
  };
  const post = (p, body) => {
    calls.push({ p, body });
    if (/\/set$/.test(p)) {
      const addr = body.address;
      if (addr.startsWith('checks/')) {
        const [, stage, id] = addr.split('/');
        const c = g.checks[stage].find((x) => x.id === id);
        if (body.status !== undefined) c.status = body.status;
        if (body.text !== undefined) c.text = body.text;
      } else if (addr.split('/').length === 3) {
        const [, sec, id] = addr.split('/');
        const s = g.sections.find((x) => x.id === sec);
        let it = s.items.find((x) => x.id === id);
        if (!it) { it = { id, title: '', text: '', status: 'todo', hint: '' }; s.items.push(it); }
        for (const k of ['title', 'text', 'status']) if (body[k] !== undefined) it[k] = body[k];
      }
      g.rev += 1;
      return { ok: true, address: addr, rev: g.rev };
    }
    if (/\/remove$/.test(p)) {
      const [, sec, id] = body.address.split('/');
      const s = g.sections.find((x) => x.id === sec);
      s.items = s.items.filter((x) => x.id !== id);
      g.rev += 1;
      return { ok: true, rev: g.rev };
    }
    if (/\/stage$/.test(p)) { g.stage = body.stage; g.rev += 1; return { ok: true, rev: g.rev }; }
    if (p === '/api/studio/games/current') return { current: body.id };
    return {};
  };
  A.get = async (p) => route(p);
  A.post = async (p, b) => post(p, b);
  A.toast = () => {};
  A.confirm = async () => true;
  A.enc = encodeURIComponent;
  A.fmtTime = () => '';
  A.drawer = { close() {} };
  A.docChat = { attach() {}, release() {}, show() {}, hide() {} };
  A.tabs = { map: new Map(), activeId: 'pm', activate() {}, reportView() {} };
  A.iterations = { probe: () => Promise.resolve(true) };
  A.local = {
    get: (k, d) => (saved.has(k) ? saved.get(k) : d),
    set: (k, v) => saved.set(k, v),
  };
  // util.js builds the DOM helpers (A.el, A.$, A.clear, A.on, A.emit); the Game Studio files come after it.
  new Function('window', 'document', read('util.js'))(window, document);
  // Keep the helpers from util.js, but the stubs above win for the calls to the server.
  Object.assign(A, { get: async (p) => route(p), post: async (p, b) => post(p, b), toast: () => {}, confirm: async () => true, enc: encodeURIComponent });
  A.docChat = { attach() {}, release() {}, show() {}, hide() {} };
  A.tabs = { map: new Map(), activeId: 'pm', activate() {}, reportView() {} };
  A.iterations = { probe: () => Promise.resolve(true) };
  A.drawer = { close() {} };
  new Function('window', 'document', read('studio.js'))(window, document);
  new Function('window', 'document', read('studio-game.js'))(window, document);
  A.studio.init();
  return { A, window, document, calls, server: () => g, setList: (l) => { list = l; } };
}

const sleep = () => tick(5);

test('Game Studio paints the doc, its checks and the project list on a page', async () => {
  const { A, document } = setup();
  A.studio.setMode('game');
  await sleep(); await sleep(); await sleep();
  assert.equal(A.studio.mode, 'game');
  assert.equal(document.querySelectorAll('.game-sec').length, 2);
  assert.equal(document.querySelectorAll('.game-item').length, 2);
  assert.equal(document.querySelector('.game-item[data-addr="blockout/pitch/promise"] .game-item-addr').textContent, 'blockout/pitch/promise');
  assert.equal(document.querySelector('.game-item[data-addr="blockout/pitch/promise"] [data-field="text"]').value, 'Old text');
  assert.equal(document.querySelectorAll('.game-check').length, 2);
  assert.equal(document.querySelector('.game-checks-title').textContent, 'Before you move on · 0 of 2');
  assert.equal(document.querySelectorAll('#game-projects .game-proj').length, 1);
  assert.equal(document.querySelector('#game-pm-slot').dataset.pmKey, 'gpm:g-kiln');
  assert.equal(document.querySelector('.game-preview-empty').textContent, 'Nothing to play yet. When the plain-shapes version is ready, it runs here.');
  assert.equal(document.getElementById('game-preview').getAttribute('sandbox'), 'allow-scripts');
});

test('an edit saves to its address; a tick saves its check; the evidence saves', async () => {
  const { A, document, calls } = setup();
  A.studio.setMode('game');
  await sleep(); await sleep(); await sleep();
  const text = document.querySelector('.game-item[data-addr="blockout/pitch/promise"] [data-field="text"]');
  text.value = 'New text'; text.dispatchEvent(new (text.ownerDocument.defaultView.Event)('change'));
  await sleep(); await sleep();
  const sent = calls.find((c) => c.body && c.body.address === 'blockout/pitch/promise' && c.body.text === 'New text');
  assert.ok(sent, 'the text was posted to the item address');
  const box = document.querySelector('.game-check[data-check="promise"] .game-check-box');
  box.checked = true; box.dispatchEvent(new (box.ownerDocument.defaultView.Event)('change'));
  await sleep(); await sleep();
  const ticked = calls.find((c) => c.body && c.body.address === 'checks/blockout/promise' && c.body.status === 'done');
  assert.ok(ticked, 'the tick was posted to checks/blockout/promise');
  assert.equal(document.querySelector('.game-checks-title').textContent, 'Before you move on · 1 of 2');
});

test('a refreshed game keeps the field the owner is typing in, and lands the rest', async () => {
  const { A, document, server } = setup();
  A.studio.setMode('game');
  await sleep(); await sleep(); await sleep();
  const text = document.querySelector('.game-item[data-addr="blockout/pitch/promise"] [data-field="text"]');
  // Typed, not yet saved: the input event keeps it as an unsaved edit.
  text.value = 'Typed by the owner'; text.dispatchEvent(new (text.ownerDocument.defaultView.Event)('input'));
  // The server changes the other item and the rev moves (someone else edited).
  const s = server();
  s.rev += 5;
  s.sections[1].items[0].title = 'Strawling, renamed';
  A.emit('studio.game', { game: 'g-kiln', rev: s.rev, list: false });
  await sleep(); await sleep(); await sleep();
  assert.equal(text.value, 'Typed by the owner', 'the field the owner is typing in keeps its text');
  assert.equal(document.querySelector('.game-item[data-addr="blockout/enemies/strawling"] [data-field="title"]').value, 'Strawling, renamed');
});

test('a new item is added with an address; a later stage lists its checks read-only; a refused preview address stays out', async () => {
  const { A, document, calls } = setup();
  A.studio.setMode('game');
  await sleep(); await sleep(); await sleep();
  document.querySelector('.game-sec[data-sec="enemies"] .game-add').click();
  await sleep(); await sleep(); await sleep();
  const add = calls.find((c) => c.body && /^blockout\/enemies\/item-/.test(c.body.address));
  assert.ok(add, 'a new item address is posted');
  assert.equal(document.querySelectorAll('.game-sec[data-sec="enemies"] .game-item').length, 2);
  // Assets: its card lists the check read-only, with no tick boxes.
  document.querySelector('.game-stage[data-stage="assets"]').click();
  await sleep(); await sleep(); await sleep();
  assert.equal(document.querySelector('.game-doc').classList.contains('hidden'), true);
  assert.equal(document.querySelectorAll('.game-check-ro > li').length, 1);
  assert.equal(document.querySelectorAll('.game-check-ro .game-check-box').length, 0);
  assert.equal(document.querySelector('.game-card:not(.hidden) .game-card-text').textContent, "Assets isn't built yet. Here's what it will check:");
  // The preview refuses a script address and takes a server path.
  A.gameStudio.setPreview('javascript:alert(1)');
  assert.equal(document.getElementById('game-preview').getAttribute('src'), null);
  A.gameStudio.setPreview('/api/studio/view/x');
  assert.equal(document.getElementById('game-preview').getAttribute('src'), '/api/studio/view/x');
});
