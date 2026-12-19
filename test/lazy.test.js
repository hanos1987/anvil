'use strict';
// Tests for the lazy loader in the renderer (app/renderer/lazy.js): one load per library however many callers ask, the order
// of several libraries, the href read from the index.html element (a ?v= hash comes along), a stylesheet for a .css, a failed
// load that is tried again and says so once, and the quiet warm-up on a wide screen only. The real file runs in a node:vm
// context with a stub DOM that records the tags it adds and lets the test fire their load and error events.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');
const src = fs.readFileSync(path.join(RENDERER, 'lazy.js'), 'utf8');

// The entries index.html lists, as the loader reads them: href resolved to an absolute address, as a browser gives it.
const ENTRIES = {
  'xterm-css': { href: 'http://127.0.0.1:1/node_modules/@xterm/xterm/css/xterm.css?v=abc', dataset: { name: 'xterm-css', label: 'the terminal' } },
  xterm: { href: 'http://127.0.0.1:1/node_modules/@xterm/xterm/lib/xterm.js', dataset: { name: 'xterm', label: 'the terminal' } },
  'doc-editor': { href: 'http://127.0.0.1:1/app/renderer/doc-editor.js?v=0123', dataset: { name: 'doc-editor', label: 'the document editor' } },
};

/** The loader on a stub page. wide: what matchMedia says for the wide-screen rule. Returns the parts the tests read. */
function load({ wide = true } = {}) {
  const added = [];   // every tag the loader created, in order
  const toasts = [];
  const handlers = {};
  const head = { append: (el) => added.push(el) };
  const document = {
    head,
    querySelector: (sel) => {
      const m = /data-name="([^"]+)"/.exec(sel);
      const entry = m && ENTRIES[m[1]];
      return entry ? { ...entry, href: entry.href } : null;
    },
    createElement: (tag) => {
      const el = { tag, remove() { el.removed = true; } };
      return el;
    },
  };
  const A = {
    on: (evt, fn) => { (handlers[evt] = handlers[evt] || []).push(fn); },
    toast: (level, text) => toasts.push({ level, text }),
  };
  const ctx = {
    window: { A, matchMedia: () => ({ matches: wide }), requestIdleCallback: (fn) => fn() },
    document,
    setTimeout: () => 0,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { A, added, toasts, snapshot: () => (handlers.snapshot || []).forEach((fn) => fn()) };
}

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('load: a script is added once with the element href, and the call resolves when it has loaded', async () => {
  const s = load();
  const p = s.A.lazy.load(['doc-editor']);
  assert.equal(s.added.length, 1);
  assert.equal(s.added[0].tag, 'script');
  assert.equal(s.added[0].src, 'http://127.0.0.1:1/app/renderer/doc-editor.js?v=0123');
  assert.equal(s.added[0].async, false, 'scripts keep their order');
  let done = false;
  p.then(() => { done = true; });
  await settle();
  assert.equal(done, false, 'not yet: the script has not loaded');
  s.added[0].onload();
  await p;
  assert.equal(done, true);
});

test('load: callers that come while it loads share one tag and one wait', async () => {
  const s = load();
  const a = s.A.lazy.load('doc-editor');
  const b = s.A.lazy.load(['doc-editor']);
  await settle();
  assert.equal(s.added.length, 1, 'one tag for both callers');
  s.added[0].onload();
  await Promise.all([a, b]);
  // A call after it has loaded adds nothing.
  await s.A.lazy.load('doc-editor');
  assert.equal(s.added.length, 1);
});

test('load: a list loads in order, the second only after the first has run', async () => {
  const s = load();
  const p = s.A.lazy.load(['xterm-css', 'xterm']);
  await settle();
  assert.equal(s.added.length, 1, 'the stylesheet first');
  assert.equal(s.added[0].tag, 'link');
  assert.equal(s.added[0].rel, 'stylesheet');
  assert.equal(s.added[0].href, 'http://127.0.0.1:1/node_modules/@xterm/xterm/css/xterm.css?v=abc', 'the ?v= hash is kept');
  s.added[0].onload();
  await settle();
  assert.equal(s.added.length, 2, 'then the script');
  assert.equal(s.added[1].src, 'http://127.0.0.1:1/node_modules/@xterm/xterm/lib/xterm.js');
  s.added[1].onload();
  await p;
});

test('load: a failed load is tried again on the next call, and the toast says so once', async () => {
  const s = load();
  const first = s.A.lazy.load('doc-editor');
  const second = s.A.lazy.load('doc-editor');   // shares the failing load
  await settle();
  s.added[0].onerror();
  await assert.rejects(first, /could not load doc-editor/);
  await assert.rejects(second, /could not load doc-editor/);
  assert.equal(s.added[0].removed, true, 'the failed tag is taken out');
  assert.deepEqual(s.toasts, [{ level: 'error', text: "Couldn't load the document editor. It will be tried again when you need it." }]);

  const retry = s.A.lazy.load('doc-editor');
  await settle();
  assert.equal(s.added.length, 2, 'a new tag for the new try');
  s.added[1].onload();
  await retry;
});

test('load: quiet (the warm-up) says nothing when it fails', async () => {
  const s = load();
  const p = s.A.lazy.load(['doc-editor'], true);
  await settle();
  s.added[0].onerror();
  await assert.rejects(p);
  assert.deepEqual(s.toasts, []);
});

test('load: an unknown name is refused without adding anything', async () => {
  const s = load();
  await assert.rejects(s.A.lazy.load('no-such-library'), /no library called no-such-library/);
  assert.equal(s.added.length, 0);
});

test('warm-up: on a wide screen the first snapshot loads the editor and the terminal, once', async () => {
  const s = load({ wide: true });
  s.snapshot();
  await settle();
  const srcs = s.added.map((el) => el.src || el.href);
  assert.ok(srcs.some((x) => x.endsWith('doc-editor.js?v=0123')), 'the editor starts');
  assert.ok(srcs.some((x) => x.endsWith('xterm.css?v=abc')), 'the terminal starts, with its sheet first');
  const count = s.added.length;
  s.snapshot();
  await settle();
  assert.equal(s.added.length, count, 'a second snapshot warms nothing new');
});

test('warm-up: a narrow screen (a phone) loads nothing up front', async () => {
  const s = load({ wide: false });
  s.snapshot();
  await settle();
  assert.equal(s.added.length, 0);
});
