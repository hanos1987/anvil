'use strict';
// Tests for server/tabs.js (the open tabs saved on the server). The module runs on a temp data folder with a stub bus,
// so nothing touches the owner's data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const tabsModule = require('../server/tabs.js');
const store = require('../server/store.js');

/** The module on a temp data folder, with the tabs events recorded. */
function setup(home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'))) {
  const bus = new EventEmitter();
  const emitted = [];
  bus.on('tabs', (list) => emitted.push(list));
  const ctx = { config: { home }, bus, store, log: () => {} };
  return {
    home, ctx, bus, emitted,
    tabs: tabsModule.create(ctx),
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Checks that a function throws a 400 error. */
function assertRefused(fn) {
  assert.throws(fn, (e) => e.status === 400 && typeof e.message === 'string' && e.message.length > 0);
}

test('tabs: get is null until a list is saved', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  assert.equal(s.tabs.get(), null);
});

test('tabs: set then get round-trips, and a new create() on the same folder reads it back', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const list = [{ kind: 'agent', id: 'a1' }, { kind: 'web', id: 'w1', url: 'https://example.com/x' }, { kind: 'doc', id: 'd1' }];
  assert.deepEqual(s.tabs.set(list), list);
  assert.deepEqual(s.tabs.get(), list);
  const again = tabsModule.create({ config: { home: s.home }, bus: new EventEmitter(), store, log: () => {} });
  assert.deepEqual(again.get(), list);
});

test('tabs: bad input is refused with status 400', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  assertRefused(() => s.tabs.set({ kind: 'agent', id: 'a1' }));
  assertRefused(() => s.tabs.set(Array.from({ length: 61 }, (_, i) => ({ kind: 'agent', id: `a${i}` }))));
  assertRefused(() => s.tabs.set([{ kind: 'pm', id: 'p1' }]));
  assertRefused(() => s.tabs.set([{ kind: 'agent', id: '' }]));
  assertRefused(() => s.tabs.set([{ kind: 'agent', id: 'x'.repeat(201) }]));
  assertRefused(() => s.tabs.set([{ kind: 'web', id: 'w1', url: 'ftp://example.com' }]));
  assertRefused(() => s.tabs.set([{ kind: 'web', id: 'w1' }]));
  assertRefused(() => s.tabs.set(['agent']));
  assert.equal(s.tabs.get(), null, 'nothing is saved after a refusal');
  assert.equal(s.emitted.length, 0);
});

test('tabs: extra fields are dropped and repeats are removed, the first one kept', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.tabs.set([
    { kind: 'agent', id: 'a1', title: 'Mine', extra: true },
    { kind: 'doc', id: 'a1' },
    { kind: 'agent', id: 'a1', url: 'https://ignored.example' },
    { kind: 'web', id: 'w1', url: 'http://example.com', title: 'x' },
  ]);
  assert.deepEqual(saved, [
    { kind: 'agent', id: 'a1' },
    { kind: 'doc', id: 'a1' },
    { kind: 'web', id: 'w1', url: 'http://example.com' },
  ]);
});

test('tabs: each save tells the bus the saved list', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.tabs.set([{ kind: 'doc', id: 'd9' }]);
  assert.deepEqual(s.emitted, [saved]);
});

test('tabs: a doc tab keeps its sub-page (a doc id), and a doc tab without one still saves', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.tabs.set([
    { kind: 'doc', id: 'd1', page: 'd1-sub' },
    { kind: 'doc', id: 'd2' },
    { kind: 'doc', id: 'd3', page: 'd3' },
  ]);
  assert.deepEqual(saved, [
    { kind: 'doc', id: 'd1', page: 'd1-sub' },
    { kind: 'doc', id: 'd2' },
    { kind: 'doc', id: 'd3' },
  ], 'a page equal to the doc itself is Main, so it is not kept');
  assert.deepEqual(s.tabs.get(), saved);
});

test('tabs: a page is dropped from other kinds and from values that are not doc ids', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.tabs.set([
    { kind: 'agent', id: 'a1', page: 'd1-sub' },
    { kind: 'web', id: 'w1', url: 'https://example.com', page: 'd1-sub' },
    { kind: 'doc', id: 'd1', page: 7 },
    { kind: 'doc', id: 'd2', page: '' },
    { kind: 'doc', id: 'd3', page: 'x'.repeat(201) },
  ]);
  assert.deepEqual(saved, [
    { kind: 'agent', id: 'a1' },
    { kind: 'web', id: 'w1', url: 'https://example.com' },
    { kind: 'doc', id: 'd1' },
    { kind: 'doc', id: 'd2' },
    { kind: 'doc', id: 'd3' },
  ]);
});

test('tabs: a doc tab with a sub-page and one without are repeats only on kind and id', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.tabs.set([
    { kind: 'doc', id: 'd1', page: 'd1-sub' },
    { kind: 'doc', id: 'd1' },
  ]);
  assert.deepEqual(saved, [{ kind: 'doc', id: 'd1', page: 'd1-sub' }]);
});

test('tabs: closeWhere removes the matching tabs, saves, and tells the bus once', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.tabs.set([{ kind: 'agent', id: 'a1' }, { kind: 'doc', id: 'd1' }, { kind: 'agent', id: 'a2' }]);
  s.emitted.length = 0;
  s.tabs.closeWhere((tab) => tab.kind === 'agent' && tab.id === 'a1');
  assert.deepEqual(s.tabs.get(), [{ kind: 'doc', id: 'd1' }, { kind: 'agent', id: 'a2' }]);
  assert.deepEqual(s.emitted, [[{ kind: 'doc', id: 'd1' }, { kind: 'agent', id: 'a2' }]]);
  const again = tabsModule.create({ config: { home: s.home }, bus: new EventEmitter(), store, log: () => {} });
  assert.deepEqual(again.get(), [{ kind: 'doc', id: 'd1' }, { kind: 'agent', id: 'a2' }], 'the removal is saved to disk');
});

test('tabs: closeWhere with nothing to remove does not save or emit', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.tabs.set([{ kind: 'agent', id: 'a1' }]);
  s.emitted.length = 0;
  s.tabs.closeWhere((tab) => tab.id === 'nobody');
  assert.deepEqual(s.tabs.get(), [{ kind: 'agent', id: 'a1' }]);
  assert.equal(s.emitted.length, 0);
});

test('tabs: closeWhere on a list never saved does nothing', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.tabs.closeWhere(() => true);
  assert.equal(s.tabs.get(), null, 'no list is made by a close');
  assert.equal(s.emitted.length, 0);
});

test('tabs: a project PM tab keeps its project and its key, and survives a new create() on the same folder', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.tabs.set([{ kind: 'doc', id: 'd1' }, { kind: 'ppm', id: 'ppm:hover-racer', project: 'hover-racer', title: 'x' }]);
  assert.deepEqual(saved[1], { kind: 'ppm', id: 'ppm:hover-racer', project: 'hover-racer' }, 'extra fields are dropped');
  assert.deepEqual(tabsModule.create(s.ctx).get(), saved);
});

test('tabs: a project PM tab needs a valid project name and the key ppm:<project> as its id', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:hover-racer' }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:', project: '' }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:   ', project: '   ' }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:a/b', project: 'a/b' }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:a\\b', project: 'a\\b' }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:..', project: '..' }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:.', project: '.' }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:' + 'p'.repeat(101), project: 'p'.repeat(101) }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:hover-racer', project: 7 }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'p1', project: 'hover-racer' }]));
  assertRefused(() => s.tabs.set([{ kind: 'ppm', id: 'ppm:other', project: 'hover-racer' }]));
  assert.equal(s.tabs.get(), null, 'nothing is saved after a refusal');
  // A name with a space inside is a folder name, so it is kept.
  assert.deepEqual(s.tabs.set([{ kind: 'ppm', id: 'ppm:Demo City', project: 'Demo City' }]), [{ kind: 'ppm', id: 'ppm:Demo City', project: 'Demo City' }]);
});

test('tabs: a project PM tab and the same project twice are one tab', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.tabs.set([{ kind: 'ppm', id: 'ppm:hover-racer', project: 'hover-racer' }, { kind: 'ppm', id: 'ppm:hover-racer', project: 'hover-racer' }]);
  assert.equal(saved.length, 1);
});
