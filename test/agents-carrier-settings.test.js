'use strict';
// agents.carrierModels settings tests: the default, a saved change, and the refusals (only codex and agy keys, each value a
// PM model on that same carrier). Uses a fresh settings file in its own folder, so nothing real is read or written.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tempDir } = require('./fake/temp-dir');
const { EventEmitter } = require('events');
const settings = require('../server/settings');

function fresh() {
  const home = tempDir('anvil-carrier-settings-');
  return settings.create({ config: { home }, bus: new EventEmitter() });
}

test('agents.carrierModels defaults to the Codex and agy worker models', () => {
  const want = { codex: 'codex/gpt-6.3-astra', agy: 'agy/gemini-4-neon-high' };
  assert.deepEqual(settings.DEFAULTS.agents.carrierModels, want);
  assert.deepEqual(fresh().get().agents.carrierModels, want);
  // The other agents settings keep their defaults next to it.
  assert.equal(settings.DEFAULTS.agents.model, 'claude-sonnet-5-6');
  assert.equal(settings.DEFAULTS.agents.defaultMode, 'headed');
});

test('new defaults use 5.6 and a settings round trip preserves saved 5.5 models', () => {
  const home = tempDir('anvil-saved-models-');
  const load = () => settings.create({ config: { home }, bus: new EventEmitter() });
  const before = load();
  const { pm, agents } = before.get();
  assert.equal(pm.model, 'claude-sonnet-5-6');
  assert.equal(pm.projectPmModel, 'claude-sonnet-5-6');
  assert.equal(agents.model, 'claude-sonnet-5-6');
  before.update({
    pm: { model: 'claude-opus-5-5', projectPmModel: 'claude-sonnet-5-5' },
    agents: { model: 'claude-sonnet-5-5' },
  });
  load().update({ ui: { fontSize: 16 } });
  const saved = load().get();
  assert.equal(saved.pm.model, 'claude-opus-5-5');
  assert.equal(saved.pm.projectPmModel, 'claude-sonnet-5-5');
  assert.equal(saved.agents.model, 'claude-sonnet-5-5');
});

test('agents.carrierModels saves a codex and an agy model, and a partial patch keeps the other key', () => {
  const s = fresh();
  assert.deepEqual(s.update({ agents: { carrierModels: { codex: 'codex/gpt-6.2-sol', agy: 'agy/gemini-4-carbon-high' } } }).agents.carrierModels,
    { codex: 'codex/gpt-6.2-sol', agy: 'agy/gemini-4-carbon-high' });
  assert.equal(s.update({ agents: { carrierModels: { agy: 'agy/gemini-4-neon-medium' } } }).agents.carrierModels.codex, 'codex/gpt-6.2-sol');
  assert.equal(s.get().agents.carrierModels.agy, 'agy/gemini-4-neon-medium');
});

test('agents.carrierModels refuses a key other than codex or agy', () => {
  const s = fresh();
  assert.throws(() => s.update({ agents: { carrierModels: { claude: 'claude-opus-5-5' } } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { carrierModels: { opencode: 'opencode/glm-5.3-flash-free' } } }), (e) => e.status === 400);
});

test('agents.carrierModels refuses a value that is not on the PM model list', () => {
  const s = fresh();
  assert.throws(() => s.update({ agents: { carrierModels: { codex: 'codex/gpt-9-made-up' } } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { carrierModels: { agy: 'agy/not-a-model' } } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { carrierModels: { agy: '' } } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { carrierModels: { agy: null } } }), (e) => e.status === 400);
});

test('agents.carrierModels refuses a model from another carrier under the wrong key', () => {
  const s = fresh();
  assert.throws(() => s.update({ agents: { carrierModels: { codex: 'agy/gemini-4-neon-high' } } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { carrierModels: { agy: 'codex/gpt-6.2-astra' } } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { carrierModels: { agy: 'claude-opus-5-5' } } }), (e) => e.status === 400);
});

test('agents.carrierModels refuses anything that is not an object', () => {
  const s = fresh();
  assert.throws(() => s.update({ agents: { carrierModels: 'codex/gpt-6.2-astra' } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { carrierModels: ['codex/gpt-6.2-astra'] } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { carrierModels: null } }), (e) => e.status === 400);
});

test('a refused carrierModels patch leaves the saved settings unchanged', () => {
  const s = fresh();
  assert.throws(() => s.update({ agents: { carrierModels: { agy: 'codex/gpt-6.2-astra' } } }), (e) => e.status === 400);
  assert.equal(s.get().agents.carrierModels.agy, 'agy/gemini-4-neon-high');
});
