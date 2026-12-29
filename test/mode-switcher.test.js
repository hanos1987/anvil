'use strict';
// The mode switcher (index.html, studio.js): the bar reads Home · Studios, the Studios group holds Web, Image, 3D and Views, the
// phone's select has the same modes, and the switcher runs on a linkedom page: the menu opens, a pick closes it and shows the
// mode's name on the Studios button, and Views goes when the server has no viewer.
// The page is only parsed and run here (no browser): studio.js runs against stubs of the parts it calls (A.$, A.tabs, A.docChat).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseHTML } = require('linkedom');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');
const read = (f) => fs.readFileSync(path.join(RENDERER, f), 'utf8');
const html = read('index.html');
const studioSrc = read('studio.js');
const GROUP = ['web', 'image', '3d', 'views'];

// The MODES list in studio.js, as { id, name } (read from the source: studio.js is a browser file).
function modesOf(src) {
  const block = src.slice(src.indexOf('const MODES = ['), src.indexOf('];', src.indexOf('const MODES = [')));
  return [...block.matchAll(/\{ id: '([^']+)', name: '([^']+)' \}/g)].map((m) => ({ id: m[1], name: m[2] }));
}

test('the bar reads Home, Studios, in that order', () => {
  const { document } = parseHTML(html);
  const bar = document.querySelector('#mode-tabs');
  assert.equal(bar.getAttribute('role'), 'tablist');
  const kids = [...bar.children];
  assert.equal(kids.length, 2);
  assert.equal(kids[0].dataset.mode, 'home');
  assert.equal(kids[1].id, 'studios-btn');
  assert.equal(kids[1].textContent.trim(), 'Studios');
  assert.equal(kids[1].getAttribute('aria-haspopup'), 'menu');
  assert.equal(kids[1].getAttribute('aria-expanded'), 'false');
  assert.equal(kids[1].getAttribute('aria-controls'), 'studios-menu');
  assert.ok(!kids[1].classList.contains('mode-tab'), 'the Studios button is not a mode tab itself');
});

test('the Studios menu holds exactly Web, Image, 3D and Views, each a .mode-tab[data-mode]', () => {
  const { document } = parseHTML(html);
  const menu = document.querySelector('#studios-menu');
  assert.equal(menu.getAttribute('role'), 'menu');
  assert.ok(menu.classList.contains('hidden'), 'the menu starts closed');
  const items = [...menu.querySelectorAll('.mode-tab[data-mode]')];
  assert.deepEqual(items.map((i) => i.dataset.mode), GROUP);
  assert.deepEqual(items.map((i) => i.textContent.trim()), ['Web', 'Image', '3D', 'Views']);
  for (const i of items) assert.equal(i.getAttribute('role'), 'menuitemradio');
  // No mode tab sits outside the bar or the menu.
  assert.equal(document.querySelectorAll('.mode-tab[data-mode]').length, 1 + GROUP.length);
});

test('the phone select has Home and a Studios optgroup with the rest', () => {
  const { document } = parseHTML(html);
  const sel = document.querySelector('#drawer-mode-select');
  const top = [...sel.children];
  assert.equal(top[0].tagName, 'OPTION');
  assert.equal(top[0].value, 'home');
  assert.equal(top[1].tagName, 'OPTGROUP');
  assert.equal(top[1].getAttribute('label'), 'Studios');
  assert.deepEqual([...top[1].children].map((o) => o.value), GROUP);
});

test('every mode on the bar and in the menu is a mode studio.js knows', () => {
  const { document } = parseHTML(html);
  const known = new Set(modesOf(studioSrc).map((m) => m.id));
  const ids = [...document.querySelectorAll('#mode-switch .mode-tab[data-mode]')].map((t) => t.dataset.mode);
  for (const id of ids) assert.ok(known.has(id), `${id} is in MODES`);
  assert.deepEqual(modesOf(studioSrc).map((m) => m.id), ['home', ...GROUP]);
  // The Studios group in studio.js is the same four modes.
  const grp = studioSrc.match(/const GROUP = new Set\(\[([^\]]*)\]\)/);
  assert.ok(grp, 'studio.js has a GROUP set');
  assert.deepEqual([...grp[1].matchAll(/'([^']+)'/g)].map((m) => m[1]), GROUP);
  // Views has no PM chat beside it.
  const noChat = studioSrc.match(/const NO_CHAT = new Set\(\[([^\]]*)\]\)/);
  assert.ok(noChat && /'views'/.test(noChat[1]));
});

test('every script and stylesheet the page loads from this folder exists', () => {
  const { document } = parseHTML(html);
  const local = (v) => v && !/^(https?:|\/|\.\.\/)/.test(v);
  const files = [
    ...[...document.querySelectorAll('script[src]')].map((s) => s.getAttribute('src')),
    ...[...document.querySelectorAll('link[rel="stylesheet"][href]')].map((l) => l.getAttribute('href')),
  ].filter(local);
  for (const f of files) assert.ok(fs.existsSync(path.join(RENDERER, f)), `${f} exists`);
  // Every built mode's script loads after studio.js (it registers with it) and before app.js.
  const scripts = files.filter((f) => f.endsWith('.js'));
  for (const f of ['studio-web.js', 'studio-image.js', 'studio-3d.js', 'iterations.js']) {
    assert.ok(scripts.indexOf(f) > scripts.indexOf('studio.js') && scripts.indexOf(f) < scripts.indexOf('app.js'), f);
  }
});

test('the page has the containers the Studio code writes into', () => {
  const { document } = parseHTML(html);
  for (const id of ['mode-switch', 'mode-tabs', 'studios-btn', 'studios-menu', 'drawer-mode-select', 'studio', 'studio-body',
    'studio-mode-name', 'studio-tools', 'studio-left-panel', 'studio-card-title', 'studio-card-text', 'studio-media-body']) {
    assert.ok(document.getElementById(id), `#${id} is on the page`);
  }
});

// ---- studio.js on the page -------------------------------------------------------------------------------

// Builds a page from index.html and runs studio.js on it. A and the window are stubs for what studio.js calls; the page itself is
// linkedom's. Returns the document and the parts a test checks.
function runSwitcher({ viewerOk = false, savedMode = null } = {}) {
  const { window, document } = parseHTML(html);
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  const saved = new Map(savedMode ? [['studio.mode', savedMode]] : []);
  const shows = { attach: 0, release: 0 };
  const A = {
    $: (sel) => document.querySelector(sel),
    local: { get: (k, d) => (saved.has(k) ? saved.get(k) : d), set: (k, v) => saved.set(k, v) },
    on() {},
    enc: encodeURIComponent,
    tabs: { map: new Map(), activeId: 'pm', activate() {}, reportView() {} },
    docChat: { attach() { shows.attach++; }, release() { shows.release++; }, show() {}, hide() {} },
    drawer: { close() {} },
    iterations: { probe: () => Promise.resolve(viewerOk) },
    studio: null,
  };
  window.A = A;
  // linkedom's <select> has a read-only value; a page's select takes one, so the test gives it a plain property.
  for (const sel of document.querySelectorAll('select')) {
    Object.defineProperty(sel, 'value', { configurable: true, get() { return this._v === undefined ? '' : this._v; }, set(v) { this._v = v; } });
  }
  // studio.js is a browser file: its one global is `window`, and `document` is the page.
  new Function('window', 'document', studioSrc)(window, document);
  A.studio.init();
  return { A, document, saved, shows };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
// The Event class of the page (linkedom's), taken from a fresh page.
const { window: pageWindow } = parseHTML('<p></p>');
const Ev = pageWindow.Event;
const click = (el) => el.dispatchEvent(new Ev('click'));

test('the Studios menu opens from its button, a pick shows its name and closes it', async () => {
  const { A, document } = runSwitcher({ viewerOk: true });
  await tick();
  const btn = document.getElementById('studios-btn');
  const menu = document.getElementById('studios-menu');
  assert.ok(menu.classList.contains('hidden'));
  click(btn);
  assert.ok(!menu.classList.contains('hidden'), 'the menu opens');
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  click(document.querySelector('#studios-menu .mode-tab[data-mode="web"]'));
  assert.equal(A.studio.mode, 'web');
  assert.ok(menu.classList.contains('hidden'), 'a pick closes the menu');
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  assert.equal(btn.textContent.trim(), 'Studios: Web', 'the button shows the mode in the group');
  assert.ok(btn.classList.contains('on'));
  assert.equal(document.querySelector('#studios-menu .mode-tab[data-mode="web"]').getAttribute('aria-checked'), 'true');
  assert.equal(document.querySelector('#studios-menu .mode-tab[data-mode="image"]').getAttribute('aria-checked'), 'false');
  assert.equal(document.getElementById('drawer-mode-select').value, 'web', 'the phone select follows');
  assert.equal(document.getElementById('studio-mode-name').textContent, 'Web');
});

test('a Studio mode has the PM chat beside it, and Views has none', async () => {
  const { A, shows } = runSwitcher({ viewerOk: true });
  await tick();
  A.studio.setMode('web');
  assert.equal(shows.attach, 1);
  A.studio.setMode('views');
  assert.equal(A.studio.mode, 'views');
  assert.equal(shows.attach, 1, 'the chat is not attached again');
  assert.ok(shows.release > 0);
});

test('a saved mode this copy does not have opens in Home', async () => {
  const { A } = runSwitcher({ viewerOk: true, savedMode: 'cad' });
  await tick();
  assert.equal(A.studio.mode, 'home');
});

test('Views leaves the menu when the server has no Iteration Viewer, and is not picked then', async () => {
  const { A, document } = runSwitcher({ viewerOk: false });
  await tick();
  assert.equal(document.querySelector('#studios-menu .mode-tab[data-mode="views"]'), null, 'the Views item is gone');
  assert.equal(document.querySelector('#drawer-mode-select option[value="views"]'), null, 'and its option');
  assert.equal(document.querySelectorAll('#studios-menu .mode-tab[data-mode]').length, GROUP.length - 1);
  assert.equal(A.studio.mode, 'home');
});

test('the arrow keys move along the bar (Home picks, Studios only takes the focus), and Down opens the Studios menu', async () => {
  const { A, document } = runSwitcher({ viewerOk: true });
  await tick();
  const home = document.querySelector('#mode-tabs .mode-tab[data-mode="home"]');
  const key = (el, k) => { const e = new Ev('keydown', { bubbles: true }); e.key = k; el.dispatchEvent(e); };
  key(home, 'ArrowRight');
  assert.equal(A.studio.mode, 'home', 'the Studios button only takes the focus');
  A.studio.setMode('web');
  key(document.getElementById('studios-btn'), 'ArrowLeft');
  assert.equal(A.studio.mode, 'home', 'ArrowLeft picks Home');
  key(document.getElementById('studios-btn'), 'ArrowDown');
  assert.ok(!document.getElementById('studios-menu').classList.contains('hidden'), 'Down opens the menu');
  key(document.getElementById('studios-menu'), 'Escape');
  assert.ok(document.getElementById('studios-menu').classList.contains('hidden'), 'Escape closes it');
});
