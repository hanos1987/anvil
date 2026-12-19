'use strict';
// Tests for the doc sync session when the editor bundle is not in yet (app/renderer/docs.js, with the editor loaded on demand by
// lazy.js). Block ops cannot be applied without the bundle (applyOps lives there), so the session must not drop them: its copy of
// the blocks is marked stale, the bundle is loaded, and the doc is fetched again. With the bundle in, ops apply as they always did.
// docs.js runs in a node:vm context on a stub page, with the real doc-tree.js loaded first. The server is stubbed by A.get.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');
const read = (f) => fs.readFileSync(path.join(RENDERER, f), 'utf8');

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

const P = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A page with docs.js loaded. served: the docs the server answers GET /api/docs/<id> with, in order. */
function page(served) {
  const calls = [];        // the lazy loads asked for
  const gets = [];         // the paths fetched
  const listeners = {};
  const A = {
    state: { docs: [] },
    on: (evt, fn) => { (listeners[evt] = listeners[evt] || []).push(fn); },
    emit: (evt) => { for (const fn of listeners[evt] || []) fn(); },
    debounce: (fn) => fn,
    enc: encodeURIComponent,
    $: () => stubNode(),
    icon: () => stubNode(),
    toast: () => {},
    get: async (p) => { gets.push(p); return served.shift(); },
    lazy: { load: (names) => { calls.push(Array.from(names)); return new Promise((resolve) => { A.lazy.resolveLoad = resolve; }); } },
  };
  const ctx = {
    window: { A, addEventListener() {} },
    document: stubNode(),
    crypto: globalThis.crypto,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
  };
  ctx.window.document = ctx.document;
  vm.createContext(ctx);
  vm.runInContext(read('doc-tree.js'), ctx);
  vm.runInContext(read('docs.js'), ctx);
  return { A, ctx, calls, gets };
}

// The bundle's block helper as far as these tests need it: a put adds a block at the end.
const editor = {
  applyOps: (blocks, ops) => blocks.concat(ops.filter((o) => o.op === 'put').map((o) => ({ id: o.id, node: o.node, by: o.by }))),
};

const docAt = (rev, ids) => ({
  id: 'd1', title: 'Doc', rev, updated: '2026-10-01T10:00:00.000Z', comments: {},
  blocks: ids.map((id) => ({ id, node: P(id), by: 'owner' })),
});

test('without the editor, a block op makes the copy stale and loads the editor; the doc is then fetched again', async () => {
  const pg = page([docAt(1, ['b1']), docAt(2, ['b1', 'b2'])]);
  const s = pg.A.docs.session('d1');
  await s.resync();
  assert.equal(s.blocks.length, 1);

  s.remote({ id: 'd1', rev: 2, cid: 'other', by: 'pm', ops: [{ op: 'put', id: 'b2', node: P('b2'), after: 'b1' }] });
  assert.equal(s.rev, 2, 'the rev moved on, so the next change is not taken for a gap');
  assert.equal(s.stale, true);
  assert.deepEqual(pg.calls, [['doc-editor']], 'the editor is asked for once');

  // The bundle arrives: the session fetches the doc again and the copy is the server's.
  pg.ctx.window.AnvilDocEditor = editor;
  pg.A.lazy.resolveLoad();
  await settle();
  await settle();
  assert.deepEqual(pg.gets, ['/api/docs/d1', '/api/docs/d1']);
  assert.equal(s.stale, false);
  assert.deepEqual(s.blocks.map((b) => b.id), ['b1', 'b2']);
});

test('with the editor in, a block op applies at once and nothing is loaded', async () => {
  const pg = page([docAt(1, ['b1'])]);
  pg.ctx.window.AnvilDocEditor = editor;
  const s = pg.A.docs.session('d1');
  await s.resync();
  s.remote({ id: 'd1', rev: 2, cid: 'other', by: 'pm', ops: [{ op: 'put', id: 'b2', node: P('b2'), after: 'b1' }] });
  assert.equal(s.stale, false);
  assert.deepEqual(s.blocks.map((b) => b.id), ['b1', 'b2']);
  assert.deepEqual(pg.calls, []);
});

test('a title or comment change needs no editor, so nothing is marked stale', async () => {
  const pg = page([docAt(1, ['b1'])]);
  const s = pg.A.docs.session('d1');
  await s.resync();
  s.remote({ id: 'd1', rev: 2, cid: 'other', by: 'pm', ops: [{ op: 'title', title: 'New' }] });
  assert.equal(s.stale, false);
  assert.equal(s.title, 'New');
  assert.deepEqual(pg.calls, []);
  assert.deepEqual(s.blocks.map((b) => b.id), ['b1']);
});

test('a failed editor load leaves the copy stale, and the next block op asks for the editor again', async () => {
  const pg = page([docAt(1, ['b1'])]);
  const s = pg.A.docs.session('d1');
  await s.resync();
  let tries = 0;
  pg.A.lazy.load = () => { tries += 1; return Promise.reject(new Error('could not load doc-editor')); };
  s.remote({ id: 'd1', rev: 2, cid: 'other', by: 'pm', ops: [{ op: 'put', id: 'b2', node: P('b2'), after: 'b1' }] });
  await settle();
  await settle();
  assert.equal(tries, 1);
  assert.equal(s.stale, true);
  assert.equal(s.staleWait, null, 'the failed wait is over');
  s.remote({ id: 'd1', rev: 3, cid: 'other', by: 'pm', ops: [{ op: 'put', id: 'b3', node: P('b3'), after: 'b2' }] });
  await settle();
  assert.equal(tries, 2, 'the next block op asks again');
  assert.equal(s.rev, 3);
  assert.equal(s.stale, true);
});
