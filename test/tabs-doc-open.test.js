'use strict';
// Tests for showing a doc tab while the editor bundle is not in yet (T.activate in app/renderer/tabs.js). The sheet is built
// only with the editor in (docview.js), so a doc tab is shown once the bundle has loaded (A.docs.loadEditor). The tab is made at
// once either way, so the strip and the order do not change; a quiet open (restore) shows nothing and waits for nothing; a tab
// switch during the wait wins; a bundle that cannot load still shows the tab. tabs.js runs in a node:vm context; every other
// part of the page is a stub that accepts any call, so only the tab bookkeeping is real.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');
const read = (f) => fs.readFileSync(path.join(RENDERER, f), 'utf8');
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A stub that takes any property or call: over holds the values that are set, and everything else is another stub.
function stub(over = {}) {
  return new Proxy(function () {}, {
    get(target, key) {
      if (key in over) return over[key];
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'then') return undefined;
      over[key] = stub();
      return over[key];
    },
    set(target, key, value) { over[key] = value; return true; },
    apply() { return stub(); },
  });
}

/** tabs.js on a stub page. result: 'editor' (the bundle is in already), 'ok' (it loads later), or 'fail' (the load fails). */
function load({ result = 'ok' } = {}) {
  const calls = { loadEditor: 0, activated: [] };
  const window = { AnvilDocEditor: result === 'editor' ? {} : undefined, addEventListener: () => {} };
  const A = stub({
    docs: stub({
      topOf: (id) => id,
      titleOf: () => 'Doc',
      isUnder: () => false,
      exists: () => true,
      loadEditor: () => {
        calls.loadEditor += 1;
        if (result === 'fail') return Promise.reject(new Error('could not load doc-editor'));
        window.AnvilDocEditor = {};
        return Promise.resolve();
      },
    }),
    docView: (entry) => stub({ activate: () => { calls.activated.push(entry.id); } }),
    on: () => {},
    emit: () => {},
    state: { settings: { ui: {} } },
    local: stub({ get: (k, d) => d }),
    pm: stub({ build: () => stub(), activate() {} }),
  });
  window.A = A;
  const ctx = { window, document: stub(), console, setTimeout: () => 0, clearTimeout: () => {}, localStorage: { getItem: () => null, setItem: () => {} } };
  vm.createContext(ctx);
  vm.runInContext(read('tabs.js'), ctx);
  A.tabs.init();
  return { T: A.tabs, calls };
}

test('a quiet open (restore) makes the doc tab, shows nothing and waits for nothing', () => {
  const s = load({ result: 'ok' });
  s.T.openDoc('d1', true);
  assert.equal(s.T.map.has('d1'), true);
  assert.equal(s.T.activeId, 'pm');
  assert.equal(s.calls.loadEditor, 0);
});

test('a doc opened with the editor in is shown at once', () => {
  const s = load({ result: 'editor' });
  s.T.openDoc('d1');
  assert.equal(s.T.activeId, 'd1');
  assert.deepEqual(s.calls.activated, ['d1']);
  assert.equal(s.calls.loadEditor, 0);
});

test('a doc opened before the editor is in gets its tab at once and is shown when the editor is in', async () => {
  const s = load({ result: 'ok' });
  s.T.openDoc('d1');
  assert.equal(s.T.map.has('d1'), true, 'the tab is there at once');
  assert.equal(s.T.activeId, 'pm', 'but not shown yet');
  assert.deepEqual(s.calls.activated, []);
  assert.equal(s.calls.loadEditor, 1, 'the editor is asked for once');
  await settle();
  assert.equal(s.T.activeId, 'd1');
  assert.deepEqual(s.calls.activated, ['d1']);
});

test('a tab switch during the wait wins: the doc is not shown later', async () => {
  const s = load({ result: 'ok' });
  s.T.openDoc('d1');
  s.T.activate('pm');
  await settle();
  assert.equal(s.T.activeId, 'pm');
  assert.deepEqual(s.calls.activated, []);
});

test('a bundle that cannot load still shows the doc tab (its sheet says so)', async () => {
  const s = load({ result: 'fail' });
  s.T.openDoc('d1');
  await settle();
  assert.equal(s.T.activeId, 'd1');
  assert.equal(s.calls.loadEditor, 1, 'no second wait after the failure');
});
