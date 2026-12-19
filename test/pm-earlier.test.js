'use strict';
// Tests for how the chat's rows are joined (P.joinRows in app/renderer/pm.js), which "Show earlier messages", a jump to an old
// message and a reconnect snapshot all use. The real pm.js runs in a node:vm context on a stub page; the button and the redraw
// are drawn in test/e2e/ui.test.js. Rows are plain objects with an id, and the order of the result is the file order.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');

// A stand-in for any DOM node: every property and method exists and does nothing.
function stubNode() {
  const node = new Proxy(function () {}, {
    get(target, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'then') return undefined;
      return node;
    },
    set() { return true; },
    apply() { return node; },
  });
  return node;
}

/** P (the chat module's helpers) loaded on a stub page. */
function loadPm() {
  const A = { state: { transcript: [], transcriptMore: false, pins: {}, unread: {} }, on() {}, emit() {}, el: () => stubNode(), $: () => stubNode(), icon: () => stubNode() };
  const ctx = { window: { A, addEventListener() {} }, document: stubNode(), setTimeout, clearTimeout, setInterval: () => 0 };
  ctx.window.document = ctx.document;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(RENDERER, 'owner-role.js'), 'utf8'), ctx); // the owner's rows (A.isOwnerRole)
  vm.runInContext(fs.readFileSync(path.join(RENDERER, 'pm.js'), 'utf8'), ctx);
  return A.pm;
}

const P = loadPm();
/** Rows e-from ... e-to (inclusive) as the server sends them. */
const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: `e-${from + i}`, role: 'pm', text: `m${from + i}` }));
// Array.from (not map) so the ids are plain arrays of this realm; the page's arrays come from another vm realm.
const ids = (list) => Array.from(list, (e) => e.id);
const plain = (value) => JSON.parse(JSON.stringify(value));

test('joinRows: loaded rows before the fresh copy are kept, then the fresh rows', () => {
  // Loaded 50..99; a message at 10 was jumped to, so the fetch is 0..99 (its 40 before, then to the end).
  const out = P.joinRows(rows(50, 99), rows(0, 99));
  assert.deepEqual(ids(out.rows), ids(rows(0, 99)));
  assert.equal(out.head, 0, 'the fresh copy starts first');
});

test('joinRows: a fresh copy that starts after the loaded rows keeps the loaded ones in front', () => {
  // Loaded 0..99 (earlier rows loaded), and a jump fetch of 60..99: the loaded 0..59 stay in front, with no gap.
  const out = P.joinRows(rows(0, 99), rows(60, 99));
  assert.deepEqual(ids(out.rows), ids(rows(0, 99)));
  assert.equal(out.head, 60);
});

test('joinRows: loaded rows after the fresh copy\'s last shared row are kept at the end', () => {
  const live = { id: 'e-live', role: 'pm', text: 'new' };
  // Loaded 10..20 and a live row; the fresh copy is 10..15 (taken before 16..20 were loaded). Nothing loaded is lost.
  const out = P.joinRows([...rows(10, 20), live], rows(10, 15));
  assert.deepEqual(ids(out.rows), ['e-10', 'e-11', 'e-12', 'e-13', 'e-14', 'e-15', 'e-16', 'e-17', 'e-18', 'e-19', 'e-20', 'e-live']);
  assert.equal(out.head, 0);
});

test('joinRows: nothing shared means the fresh copy alone (a gap cannot be told from older rows)', () => {
  const out = P.joinRows(rows(0, 9), rows(100, 120));
  assert.deepEqual(ids(out.rows), ids(rows(100, 120)));
  assert.equal(out.head, 0);
});

test('joinRows: nothing loaded gives the fresh copy; nothing fresh gives an empty list', () => {
  assert.deepEqual(ids(P.joinRows([], rows(1, 3)).rows), ['e-1', 'e-2', 'e-3']);
  assert.equal(P.joinRows(rows(1, 3), []).rows.length, 0);
  assert.deepEqual(plain(P.joinRows(undefined, undefined)), { rows: [], head: 0 });
});

test('joinRows: the same rows again change nothing and never duplicate a row', () => {
  const same = rows(5, 12);
  const out = P.joinRows(same, rows(5, 12));
  assert.deepEqual(ids(out.rows), ids(same));
  assert.equal(new Set(ids(out.rows)).size, out.rows.length);
});
