'use strict';
// Carrier tests: which carrier a model runs on, the model an agent gets when the PM is off Claude, and which carriers are out
// of usage (from the PM failover state and the usage strip). Pure functions, so no files and no server are needed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { carrierOf, agentModelFor, limitedCarriers } = require('../server/carrier');

const CARRIER_MODELS = { codex: 'codex/gpt-6.2-astra', agy: 'agy/gemini-4-neon-high' };
const ORDER = ['claude', 'codex', 'agy'];
const none = () => false;
const only = (...names) => (c) => names.includes(c);

test('carrierOf reads the prefix of a model id', () => {
  assert.equal(carrierOf('codex/gpt-6.2-astra'), 'codex');
  assert.equal(carrierOf('agy/gemini-4-neon-high'), 'agy');
  assert.equal(carrierOf('opencode/glm-5.3-flash-free'), 'opencode');
  assert.equal(carrierOf('claude-opus-5-5'), 'claude');
  assert.equal(carrierOf('claude-fable-5-2'), 'claude');
  assert.equal(carrierOf(''), 'claude');
  assert.equal(carrierOf(undefined), 'claude');
  assert.equal(carrierOf(null), 'claude');
  assert.equal(carrierOf(42), 'claude');
});

test('agentModelFor (a): a requested model on a carrier with usage is kept', () => {
  assert.deepEqual(agentModelFor({ requested: 'claude-haiku-5-5', pmModel: 'codex/gpt-6.2-astra', carrierModels: CARRIER_MODELS, limited: none, order: ORDER }), { model: 'claude-haiku-5-5', note: null });
  assert.deepEqual(agentModelFor({ requested: 'agy/gemini-4-neon-medium', pmModel: 'claude-opus-5-5', carrierModels: CARRIER_MODELS, limited: none, order: ORDER }), { model: 'agy/gemini-4-neon-medium', note: null });
  assert.deepEqual(agentModelFor({ requested: 'codex/gpt-6.2-sol', pmModel: 'claude-opus-5-5', carrierModels: CARRIER_MODELS, limited: only('claude'), order: ORDER }), { model: 'codex/gpt-6.2-sol', note: null });
});

test('agentModelFor (b): a requested model on a limited carrier moves to the first usable carrier, with a note', () => {
  const r = agentModelFor({ requested: 'claude-opus-5-5', pmModel: 'codex/gpt-6.2-astra', carrierModels: CARRIER_MODELS, limited: only('claude'), order: ORDER });
  assert.equal(r.model, 'codex/gpt-6.2-astra');
  assert.equal(r.note, 'Claude is out of usage, so this agent runs on codex/gpt-6.2-astra instead of claude-opus-5-5');
  assert.match(r.note, /Claude/);
  assert.match(r.note, /claude-opus-5-5/);
});

test('agentModelFor (b): the first usable carrier in order wins, claude gives the settings default (model null)', () => {
  // Claude and Codex are limited too, so agy takes it.
  const agy = agentModelFor({ requested: 'codex/gpt-6.2-astra', pmModel: 'agy/gemini-4-neon-high', carrierModels: CARRIER_MODELS, limited: only('codex', 'claude'), order: ORDER });
  assert.equal(agy.model, 'agy/gemini-4-neon-high');
  assert.match(agy.note, /^Codex is out of usage, so this agent runs on agy\/gemini-4-neon-high instead of codex\/gpt-6.2-astra$/);
  // Claude is first in the order and not limited: model null, and the note names the settings default.
  const claude = agentModelFor({ requested: 'agy/gemini-4-neon-high', pmModel: 'claude-opus-5-5', carrierModels: CARRIER_MODELS, limited: only('agy'), order: ORDER });
  assert.deepEqual(Object.keys(claude).sort(), ['model', 'note']);
  assert.equal(claude.model, null);
  assert.match(claude.note, /^Antigravity is out of usage, so this agent runs on the default Claude model instead of agy\/gemini-4-neon-high$/);
});

test('agentModelFor (b): skips a carrier in order with no default (opencode) and one that is limited', () => {
  const order = ['codex', 'opencode', 'agy'];
  const r = agentModelFor({ requested: 'claude-opus-5-5', pmModel: 'claude-opus-5-5', carrierModels: CARRIER_MODELS, limited: only('claude', 'codex'), order });
  assert.equal(r.model, 'agy/gemini-4-neon-high');
});

test('agentModelFor (c): no model asked, PM on Claude and not limited -> settings default', () => {
  assert.deepEqual(agentModelFor({ pmModel: 'claude-opus-5-5', carrierModels: CARRIER_MODELS, limited: none, order: ORDER }), { model: null, note: null });
});

test('agentModelFor (c): no model asked, PM on opencode (no worker default) -> settings default like Claude', () => {
  assert.deepEqual(agentModelFor({ requested: '', pmModel: 'opencode/glm-5.3-flash-free', carrierModels: CARRIER_MODELS, limited: none, order: ORDER }), { model: null, note: null });
});

test('agentModelFor (c): no model asked, PM on codex or agy -> that carrier model', () => {
  assert.deepEqual(agentModelFor({ pmModel: 'codex/gpt-6.2-sol', carrierModels: CARRIER_MODELS, limited: none, order: ORDER }), { model: 'codex/gpt-6.2-astra', note: null });
  assert.deepEqual(agentModelFor({ pmModel: 'agy/gemini-4-carbon-medium', carrierModels: CARRIER_MODELS, limited: none, order: ORDER }), { model: 'agy/gemini-4-neon-high', note: null });
});

test('agentModelFor (c): no default for the PM carrier -> next usable in order', () => {
  const r = agentModelFor({ pmModel: 'codex/gpt-6.2-astra', carrierModels: { agy: 'agy/gemini-4-neon-high' }, limited: only('claude'), order: ORDER });
  assert.deepEqual(r, { model: 'agy/gemini-4-neon-high', note: null });
});

test('agentModelFor (c): PM carrier limited -> next usable in order, with a note', () => {
  const r = agentModelFor({ pmModel: 'agy/gemini-4-carbon-medium', carrierModels: CARRIER_MODELS, limited: only('agy'), order: ORDER });
  assert.equal(r.model, null);
  assert.equal(r.note, 'Antigravity is out of usage, so this agent runs on the default Claude model instead of agy/gemini-4-carbon-medium');
  const codex = agentModelFor({ pmModel: 'claude-opus-5-5', carrierModels: CARRIER_MODELS, limited: only('claude'), order: ORDER });
  assert.equal(codex.model, 'codex/gpt-6.2-astra');
  assert.equal(codex.note, 'Claude is out of usage, so this agent runs on codex/gpt-6.2-astra instead of claude-opus-5-5');
});

test('agentModelFor (d): nothing usable -> requested or null, no note', () => {
  const all = () => true;
  assert.deepEqual(agentModelFor({ requested: 'codex/gpt-6.2-sol', pmModel: 'codex/gpt-6.2-astra', carrierModels: CARRIER_MODELS, limited: all, order: ORDER }), { model: 'codex/gpt-6.2-sol', note: null });
  assert.deepEqual(agentModelFor({ pmModel: 'codex/gpt-6.2-astra', carrierModels: CARRIER_MODELS, limited: all, order: ORDER }), { model: null, note: null });
  assert.deepEqual(agentModelFor({ requested: 'claude-haiku-5-5', pmModel: 'claude-opus-5-5', carrierModels: {}, limited: all, order: ['codex'] }), { model: 'claude-haiku-5-5', note: null });
});

test('agentModelFor: the order defaults to claude, codex, agy when none is given', () => {
  const r = agentModelFor({ pmModel: 'claude-opus-5-5', carrierModels: CARRIER_MODELS, limited: only('claude') });
  assert.equal(r.model, 'codex/gpt-6.2-astra');
});

test('agentModelFor never throws on garbage input', () => {
  const junk = [undefined, null, 5, 'x', [], {}, { requested: 7, pmModel: {}, carrierModels: 'no', limited: 'no', order: 'no' }];
  for (const j of junk) {
    const r = agentModelFor(j);
    assert.ok(r && typeof r === 'object');
    assert.ok('model' in r && 'note' in r);
  }
  assert.doesNotThrow(() => agentModelFor({ requested: 'codex/x', limited: () => { throw new Error('boom'); } }));
  assert.deepEqual(agentModelFor({ requested: 'codex/x', limited: () => { throw new Error('boom'); } }), { model: 'codex/x', note: null });
  assert.deepEqual(agentModelFor(), { model: null, note: null });
  assert.deepEqual(agentModelFor(null), { model: null, note: null });
});

test('limitedCarriers reads the failover limited map (backend -> until ms)', () => {
  const now = 1_000_000;
  const state = {
    enabled: true, order: ['codex/gpt-6.2-astra'], primary: null, primaryEffort: null, failedOverUntil: null,
    limited: { claude: now + 60_000, codex: now - 1, agy: now, opencode: now + 5 },
    since: 0, lastSwitch: 0, streak: { claude: 1 },
  };
  const set = limitedCarriers(state, null, now);
  assert.ok(set instanceof Set);
  assert.deepEqual([...set].sort(), ['claude', 'opencode']);
});

test('limitedCarriers reads the usage strip: 100% or flagged limited, mapped to carriers', () => {
  const now = 1_000_000;
  const snap = {
    updatedAt: now,
    providers: [
      { id: 'codex', state: 'ok', limited: true, windows: [] },
      { id: 'gemini', state: 'ok', limited: false, windows: [{ label: 'Neon', percent: 99 }] },
      { id: 'openrouter', state: 'ok', limited: true, windows: [{ label: 'x', percent: 100 }] },
    ],
  };
  assert.deepEqual([...limitedCarriers({}, snap, now)], ['codex']);
  const codexFull = { providers: [{ id: 'codex', state: 'ok', limited: false, windows: [{ label: '5h', percent: 100 }] }] };
  assert.deepEqual([...limitedCarriers({}, codexFull, now)], ['codex']);
  const agyFull = { providers: [{ id: 'gemini', state: 'ok', windows: [{ label: 'Neon', percent: 100 }] }] };
  assert.deepEqual([...limitedCarriers({}, agyFull, now)], ['agy']);
});

test('limitedCarriers knows about Claude from the failover record only: the strip has no Claude number', () => {
  const now = 1000;
  const strip = { providers: [{ id: 'codex', state: 'ok', windows: [{ percent: 5 }] }] };
  assert.equal(limitedCarriers({}, strip, now).size, 0, 'no record: Claude counts as usable');
  assert.deepEqual([...limitedCarriers({ limited: { claude: 2000 } }, strip, now)], ['claude']);
  const claude = { providers: [{ id: 'claude', state: 'ok', limited: true, windows: [{ percent: 100 }] }] };
  assert.equal(limitedCarriers({}, claude, now).size, 0, 'a Claude item would not count');
});

test('limitedCarriers ignores strip providers that do not know the answer', () => {
  const snap = { providers: [
    { id: 'codex', state: 'error', limited: true, windows: [{ percent: 100 }] },
    { id: 'codex', state: 'checking', windows: [{ percent: 100 }] },
    { id: 'gemini', state: 'no-api', windows: [{ percent: 100 }] },
  ] };
  assert.equal(limitedCarriers({}, snap, 1).size, 0);
});

test('limitedCarriers combines the failover record and the strip', () => {
  const now = 1000;
  const set = limitedCarriers({ limited: { agy: 2000 } }, { providers: [{ id: 'codex', state: 'ok', windows: [{ percent: 100 }] }] }, now);
  assert.deepEqual([...set].sort(), ['agy', 'codex']);
});

test('limitedCarriers returns an empty Set for garbage input', () => {
  const now = 1000;
  const junk = [
    [undefined, undefined, undefined], [null, null, null], ['x', 5, 'y'], [[], [], []],
    [{ limited: 'codex' }, 'nope', now], [{ limited: { codex: 'soon' } }, {}, now],
    [{ limited: { codex: NaN } }, { providers: 'no' }, now], [{}, { providers: [null, 3, { id: 'codex', windows: 'x' }] }, now],
    [{ limited: { codex: 5000 } }, { providers: [] }, NaN],
    [{ limited: { codex: 5000 } }, { providers: [{ id: 'codex', windows: [{ percent: '100' }] }] }, undefined],
  ];
  for (const [a, b, c] of junk) {
    const set = limitedCarriers(a, b, c);
    assert.ok(set instanceof Set);
    assert.equal(set.size, 0, `expected empty for ${JSON.stringify([a, b, c])}`);
  }
});

test('carrierOf: a local/ model is its own carrier, and the local model is never a worker default or a fallback', () => {
  assert.equal(carrierOf('local/qwen4-35b-a3b'), 'local');
  // A PM on the local model gets the settings default for its agents (null), like a PM on opencode.
  assert.deepEqual(agentModelFor({ requested: '', pmModel: 'local/qwen4-35b-a3b', carrierModels: CARRIER_MODELS, limited: none, order: ORDER }), { model: null, note: null });
  // A local entry in the failover order is skipped: the next usable carrier is used instead.
  const order = ['local', 'codex', 'agy'];
  const moved = agentModelFor({ requested: '', pmModel: 'claude-opus-5-5', carrierModels: CARRIER_MODELS, limited: only('claude'), order });
  assert.equal(moved.model, 'codex/gpt-6.2-astra', 'with claude out of usage, the local entry is skipped and codex is used');
});
