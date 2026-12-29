'use strict';
// Parts of the page that are not offered where they would do nothing: the driving mode button and setting while the mode is off, and
// the RunPod and ElevenLabs usage switches without their key files, and a doc's Export button without the wrappit command.
// The real renderer files run on index.html in linkedom, or on the chat's DOM stub.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');
const { buildChat } = require('./chat-dom');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', name), 'utf8');

/**
 * Opens the Settings dialog on index.html with these settings and this usage snapshot. Returns the words of its fields, the
 * "Usage strip shows" switches as { label: checkbox }, and save(), which gives the patch the dialog sends.
 */
async function settingsDialog({ pm = {}, ui = {}, usage } = {}) {
  const { window, document } = parseHTML(read('index.html'));
  // linkedom's <select> and <input type=range> have no writable value; a page's have one, so the test gives them a plain property.
  const create = document.createElement.bind(document);
  document.createElement = (tag) => {
    const node = create(tag);
    if (tag === 'select' || tag === 'input') Object.defineProperty(node, 'value', { value: '', writable: true });
    return node;
  };
  const sent = [];
  window.A = {};
  window.anvil = {};
  const page = { navigator: { mediaDevices: { enumerateDevices: async () => [] } }, setTimeout: () => 0 };
  const load = (name) => new Function('window', 'document', 'navigator', 'setTimeout', read(name))(window, document, page.navigator, page.setTimeout);
  load('util.js');
  const A = window.A;
  Object.assign(A, {
    state: { settings: { pm, ui, agents: {}, voice: {} }, projects: [], usage },
    on() {}, emit() {}, toast() {}, get: async () => ({}), voice: {},
    put: async (url, body) => { sent.push(body); return null; },
  });
  load('settings.js');
  await A.settings.open();
  const modal = document.querySelector('.modal.wide');
  const labels = [...modal.querySelectorAll('.field-label')].map((e) => e.textContent);
  const strip = [...modal.querySelectorAll('.field')].find((f) => f.querySelector('.field-label').textContent === 'Usage strip shows');
  const switches = Object.fromEntries([...strip.querySelectorAll('.switch-row')].map((r) => [r.querySelector('.switch-text > span').textContent, r.querySelector('input')]));
  const save = async () => {
    [...modal.querySelectorAll('.modal-actions button')].find((b) => b.textContent === 'Save').click();
    await new Promise(setImmediate);
    return sent.at(-1);
  };
  return { labels, switches, save };
}

test('the driving mode button shows only while the mode is on', () => {
  const { A, P, root } = buildChat();
  const btn = () => root.querySelectorAll('button').find((b) => b.getAttribute('aria-label') === 'Driving mode');
  assert.equal(btn().classList.contains('hidden'), true, 'hidden before the settings are there');
  P.voiceUI();
  assert.equal(btn().classList.contains('hidden'), true, 'off: hidden');
  A.state.settings.pm = { driving: true };
  P.voiceUI();
  assert.equal(btn().classList.contains('hidden'), false, 'on: shown, so it can be turned off');
  assert.equal(btn().getAttribute('aria-pressed'), 'true');
});

test('Settings has the driving voice field only while driving mode is on', async () => {
  const has = async (pm) => (await settingsDialog({ pm })).labels.includes('Driving mode speaks');
  assert.equal(await has({}), false);
  assert.equal(await has({ driving: false, drivingVoice: 'all' }), false);
  assert.equal(await has({ driving: true }), true);
});

test('a save with driving mode off keeps the saved driving voice', async () => {
  const d = await settingsDialog({ pm: { driving: false, drivingVoice: 'all' } });
  assert.equal((await d.save()).pm.drivingVoice, 'all');
});

test('Settings lists the RunPod and ElevenLabs usage switches only when the server has their keys', async () => {
  const usage = (...ids) => ({ providers: ids.map((id) => ({ id, name: id, state: 'ok', windows: [] })) });
  const listed = async (u) => Object.keys((await settingsDialog({ usage: u })).switches).filter((l) => /RunPod|ElevenLabs/.test(l));
  assert.deepEqual(await listed(undefined), [], 'no usage from the server yet');
  assert.deepEqual(await listed(usage('codex', 'local')), []);
  assert.deepEqual(await listed(usage('codex', 'runpod')), ['RunPod']);
  assert.deepEqual(await listed(usage('runpod', 'elevenlabs')), ['RunPod', 'ElevenLabs']);
});

test('a usage switch that is not listed keeps its saved value, and with none of the listed ones ticked none is saved', async () => {
  const d = await settingsDialog({ ui: { usageProviders: ['codex', 'gemini', 'runpod'] } });
  d.switches.Gemini.checked = false;
  assert.deepEqual((await d.save()).ui.usageProviders, ['codex', 'runpod']);
  const none = await settingsDialog({ ui: { usageProviders: ['codex', 'runpod'] } });
  none.switches.Codex.checked = false;
  assert.deepEqual((await none.save()).ui.usageProviders, [], 'the strip then shows the usual ones');
});

/** The provider ids and texts of the usage strip's items, drawn from these providers with these settings. */
function strip(providers, ui = {}) {
  const { document } = parseHTML(read('index.html'));
  const window = { A: {}, anvil: {}, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} };
  const ready = [];
  const add = document.addEventListener.bind(document);
  document.addEventListener = (type, fn) => (type === 'DOMContentLoaded' ? ready.push(fn) : add(type, fn));
  for (const name of ['util.js', 'settings.js', 'usage.js']) new Function('window', 'document', 'setInterval', read(name))(window, document, () => 0);
  window.A.state = { settings: { ui }, usage: { providers } };
  for (const fn of ready) fn();
  return [...document.querySelectorAll('#usage-strip .usage-seg')].map((e) => [e.dataset.provider, e.textContent]);
}

test('the usage strip has no item for RunPod or ElevenLabs without a key, ticked or not', () => {
  const codex = { id: 'codex', name: 'Codex', state: 'ok', windows: [{ label: '7d', percent: 40, resetsAt: null, severity: null }] };
  const runpod = { id: 'runpod', name: 'RunPod', state: 'ok', windows: [], money: { balance: 12.4, currency: 'USD' } };
  assert.deepEqual(strip([codex], { usageProviders: ['codex', 'runpod', 'elevenlabs'] }).map(([id]) => id), ['codex']);
  assert.deepEqual(strip([codex]).map(([id]) => id), ['codex'], 'the usual ones');
  assert.deepEqual(strip([codex, runpod]).at(-1), ['runpod', 'RP $12']);
});

test('a doc has the Export button only where the server has the wrappit command', () => {
  const tools = (extras) => {
    const { document } = parseHTML(read('index.html'));
    const window = { A: {}, anvil: {}, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} };
    for (const name of ['util.js', 'settings.js']) new Function('window', 'document', read(name))(window, document);
    const A = window.A;
    A.setExtras(extras);
    // The doc's sheet is not made here, only its toolbar, so the parts beside it do nothing.
    const none = () => null;
    Object.assign(A, {
      state: { settings: {}, docs: [] }, guestShare: { watch: none, open: none }, enterSends: none,
      docs: new Proxy({}, { get: (t, name) => (/^(subPages|ancestorsOf)$/.test(String(name)) ? () => [] : none) }),
      unread: { onChange: none, docHasUnread: () => false },
    });
    new Function('window', 'document', 'AnvilDocEditor', read('docview.js'))(window, document, {});
    const { el } = A.docView({ id: 'doc-1' }, {});
    return [...el.querySelectorAll('.doc-tool-end [data-cmd]')].map((b) => b.dataset.cmd);
  };
  assert.deepEqual(tools({}), ['share']);
  assert.deepEqual(tools({ wrappit: true }), ['share', 'export']);
});
