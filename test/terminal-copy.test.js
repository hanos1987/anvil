'use strict';
// Ctrl+Shift+C in an agent's terminal (app/renderer/terminals.js). A browser has no navigator.clipboard on a plain http address
// that is not localhost, so the copy goes through a textarea there. The real util.js and terminals.js run on index.html in
// linkedom, with a stand-in for xterm that holds a selection and takes the focus.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', name), 'utf8');
const LINK = 'https://example.com/sign-in?code=abc';
const settle = () => new Promise(setImmediate);

/**
 * An open terminal tab. clipboard: the page's navigator.clipboard, if it has one. execCommand: what the browser does for a copy.
 * Returns press(event), which sends a key to the terminal, and what happened: the texts copied through the textarea, the toasts,
 * and the element or terminal that has the focus.
 */
async function terminal({ clipboard, execCommand = () => true, selection = LINK } = {}) {
  const { document } = parseHTML(read('index.html'));
  const seen = { copied: [], toasts: [], focus: null, boxes: 0 };
  const create = document.createElement.bind(document);
  document.createElement = (tag) => {
    const node = create(tag);
    if (tag === 'textarea') {
      Object.defineProperty(node, 'value', { value: '', writable: true });
      Object.assign(node, { focus() { seen.focus = node; }, select() {}, setSelectionRange() {} });
    }
    return node;
  };
  document.execCommand = (name) => {
    assert.equal(name, 'copy');
    seen.boxes = document.body.querySelectorAll('textarea[aria-hidden]').length;
    const ok = execCommand();
    if (ok) seen.copied.push(seen.focus.value);
    return ok;
  };
  let onKey = null;
  const term = {
    options: {}, loadAddon() {}, open() {}, onData() {}, onResize() {}, dispose() {},
    focus() { seen.focus = 'terminal'; }, getSelection: () => selection, attachCustomKeyEventHandler(fn) { onKey = fn; },
  };
  const FitAddon = { FitAddon: class { fit() {} proposeDimensions() {} } };
  const window = { anvil: {}, A: {}, FitAddon };
  const globals = {
    window, document, FitAddon, navigator: clipboard ? { clipboard } : {}, getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: (fn) => fn(), ResizeObserver: class { observe() {} disconnect() {} }, Terminal: function Terminal() { return term; },
    setInterval: () => 0, clearInterval() {},
  };
  const load = (name) => new Function(...Object.keys(globals), read(name))(...Object.values(globals));
  load('util.js');
  const { A } = window;
  Object.assign(A, {
    state: { settings: { ui: {} } }, lazy: { load: async () => {} }, Sock: class { sendJson() {} close() {} },
    get: async () => ({ choice: null }), enc: encodeURIComponent, toast: (level, text) => { seen.toasts.push([level, text]); },
  });
  load('terminals.js');
  const view = A.agentView({ id: 'a1', name: 'one', mode: 'headed', status: 'working', projectName: 'p' }, { close() {} });
  view.activate();
  await settle();
  const press = async (over = {}) => {
    const e = { type: 'keydown', ctrlKey: true, shiftKey: true, code: 'KeyC', prevented: false, preventDefault() { this.prevented = true; }, ...over };
    const passed = onKey(e);
    await settle();
    return { passed, prevented: e.prevented };
  };
  return { press, seen, left: () => document.body.querySelectorAll('textarea[aria-hidden]').length };
}

test('without navigator.clipboard the selection is copied through a textarea, and the terminal has the focus again', async () => {
  const t = await terminal();
  t.seen.focus = null;
  assert.deepEqual(await t.press(), { passed: false, prevented: true });
  assert.equal(t.seen.boxes, 1, 'one box while the copy runs');
  assert.deepEqual(t.seen.copied, [LINK]);
  assert.equal(t.left(), 0, 'and none after it');
  assert.equal(t.seen.focus, 'terminal');
  assert.deepEqual(t.seen.toasts, []);
});

test('with navigator.clipboard that is used, and the focus never moves', async () => {
  const written = [];
  const t = await terminal({ clipboard: { writeText: async (text) => { written.push(text); } } });
  t.seen.focus = 'terminal before';
  await t.press();
  assert.deepEqual(written, [LINK]);
  assert.deepEqual(t.seen.copied, []);
  assert.equal(t.seen.focus, 'terminal before');
});

test('a clipboard that refuses falls back to the textarea', async () => {
  const t = await terminal({ clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } });
  await t.press();
  assert.deepEqual(t.seen.copied, [LINK]);
  assert.equal(t.seen.focus, 'terminal');
  assert.deepEqual(t.seen.toasts, []);
});

test('when no way works a toast says so, and the terminal keeps the focus', async () => {
  for (const execCommand of [() => false, () => { throw new Error('not supported'); }]) {
    const t = await terminal({ execCommand });
    await t.press();
    assert.equal(t.seen.toasts.length, 1);
    assert.equal(t.seen.toasts[0][0], 'warn');
    assert.match(t.seen.toasts[0][1], /blocked the copy/);
    assert.equal(t.seen.focus, 'terminal');
    assert.equal(t.left(), 0);
  }
});

test('with nothing selected nothing is copied, and plain Ctrl+C still goes to the agent', async () => {
  const none = await terminal({ selection: '' });
  assert.deepEqual(await none.press(), { passed: false, prevented: false });
  assert.deepEqual(none.seen.copied, []);
  assert.deepEqual(none.seen.toasts, []);
  const t = await terminal();
  assert.deepEqual(await t.press({ shiftKey: false }), { passed: true, prevented: false });
  assert.deepEqual(t.seen.copied, []);
});
