'use strict';
// Tests for opening a picture with marks (A.viewer.open with opts.markup) while the editor bundle is not in yet. The marks come
// from the bundle's stroke helpers, so the picture waits for the bundle before it is drawn; a bundle that cannot load opens the
// picture with no marks, and a picture with no marks never waits. Closing before the wait ends draws nothing. viewer.js runs in a
// node:vm context; the page is a stub that accepts any call, and A.el is counted, since each drawn element goes through it.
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

const STROKES = { strokeElement: () => stub(), normaliseStrokes: (l) => l, COLOURS: [], COLOUR_NAMES: [], KINDS: [], DEFAULT_WIDTH: 1, MAX_STROKES: 10 };

/** viewer.js on a stub page. result: 'strokes' (the bundle comes in with its helpers), 'bare' (it comes in with none), or 'fail'. */
function load({ result = 'strokes' } = {}) {
  const calls = { loadEditor: 0, drawn: 0 };
  const window = { AnvilDocEditor: undefined, addEventListener() {}, matchMedia: () => ({ matches: false }) };
  const A = stub({
    docs: stub({
      loadEditor: () => {
        calls.loadEditor += 1;
        if (result === 'fail') return Promise.reject(new Error('could not load doc-editor'));
        window.AnvilDocEditor = result === 'strokes' ? { strokes: STROKES } : {};
        return Promise.resolve();
      },
    }),
    el: () => { calls.drawn += 1; return stub(); },
  });
  window.A = A;
  const ctx = {
    window,
    document: stub({ activeElement: null, addEventListener() {}, removeEventListener() {}, createElementNS: () => stub() }),
    console, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, Promise, Math, Number, String, Array, Object, JSON,
  };
  vm.createContext(ctx);
  vm.runInContext(read('viewer.js'), ctx);
  return { viewer: A.viewer, calls };
}

const marked = () => ({ load: () => 'u', alt: 'a picture', markup: { strokes: [], aspect: 1, onSave: () => true } });

test('a picture with marks waits for the editor, then is drawn with its marks', async () => {
  const s = load({ result: 'strokes' });
  const h = s.viewer.open(marked());
  assert.equal(typeof h.close, 'function');
  assert.equal(s.calls.drawn, 0, 'nothing is drawn while the editor loads');
  assert.equal(s.calls.loadEditor, 1, 'the editor is asked for once');
  await settle();
  assert.ok(s.calls.drawn > 0, 'the picture is drawn after the editor is in');
  assert.equal(s.calls.loadEditor, 1, 'the drawn picture does not wait again');
});

test('a picture with marks opens with none when the editor cannot load', async () => {
  const s = load({ result: 'fail' });
  s.viewer.open(marked());
  await settle();
  assert.ok(s.calls.drawn > 0, 'the picture still opens');
  assert.equal(s.calls.loadEditor, 1);
});

test('a bundle with no stroke helpers opens the picture once, with no wait loop', async () => {
  const s = load({ result: 'bare' });
  s.viewer.open(marked());
  await settle();
  await settle();
  assert.ok(s.calls.drawn > 0);
  assert.equal(s.calls.loadEditor, 1, 'the second open does not ask for the editor again');
});

test('closing before the editor is in draws nothing', async () => {
  const s = load({ result: 'strokes' });
  const h = s.viewer.open(marked());
  h.close();
  await settle();
  assert.equal(s.calls.drawn, 0);
});

test('a picture with no marks opens at once and does not wait for the editor', () => {
  const s = load({ result: 'strokes' });
  s.viewer.open({ load: () => 'u', alt: 'a picture' });
  assert.ok(s.calls.drawn > 0);
  assert.equal(s.calls.loadEditor, 0);
});
