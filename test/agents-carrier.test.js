'use strict';
// Carrier choice in agents.start() for a start from the PM (server/agents.js + server/carrier.js): with no model the PM's own
// carrier, a model on a carrier that is out of usage moved to the first usable one (with a note), a start from the app left alone,
// and a failing failover state or usage snapshot changing nothing. Stand-ins for everything: no server, no CLI, no tmux.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./fake/temp-dir');
const { EventEmitter } = require('events');
const agentsModule = require('../server/agents.js');

const REPO = path.resolve(__dirname, '..');
const CARRIER_MODELS = { codex: 'codex/gpt-6.2-astra', agy: 'agy/gemini-4-neon-high' };

// The agents module over stand-ins. pmModel is the PM's model; failoverState and usage are the stand-ins' own functions.
function setup({ pmModel = 'claude-opus-5-5', failoverState, usage } = {}) {
  const home = tempDir('anvil-agents-carrier-');
  const proj = path.join(home, 'alpha');
  fs.mkdirSync(proj);
  const sessions = [];
  const ctx = {
    config: { home, claudeBin: 'claude', repoDir: REPO, url: 'http://127.0.0.1:1', token: 't' },
    bus: new EventEmitter(),
    log: () => {},
    settings: { get: () => ({ pm: { model: pmModel }, agents: { defaultMode: 'headed', model: 'claude-sonnet-5-5', carrierModels: CARRIER_MODELS } }) },
    projects: { resolve: () => ({ name: 'alpha', path: proj }), chatOf: () => null, setChat: () => {} },
    tmux: {
      newSession: async (name, cwd, argv) => { sessions.push({ name, argv }); },
      hasSession: async () => false,
      capture: async () => '',
      sendKeys: async () => {},
      sendText: async () => {},
      kill: async () => {},
    },
    docs: { hasDoc: () => false, findDoc: () => { throw new Error('no docs'); } },
    pm: { inTurn: () => false, currentChat: () => null, failoverState },
    usage,
  };
  const agents = agentsModule.create(ctx);
  return { agents, sessions, cleanup: () => { agents.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); } };
}

const farFuture = () => Date.now() + 3600 * 1000;
const codexFull = { snapshot: () => ({ providers: [{ id: 'codex', state: 'ok', windows: [{ percent: 100 }] }] }) };
const startFrom = (s, extra = {}) => s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', from: 'pm', ...extra });

test('PM on a Codex model, no model asked: the agent gets the Codex carrier model, with no note', async (t) => {
  const s = setup({ pmModel: 'codex/gpt-6.2-sol' });
  t.after(() => s.cleanup());
  const a = await startFrom(s, { name: 'one' });
  assert.equal(a.model, 'codex/gpt-6.2-astra');
  assert.equal(a.modelNote, null);
  assert.equal(a.mode, 'headed');
  // A headed Codex agent is a Codex TUI in tmux, not claude.
  assert.ok(s.sessions[0].argv.includes('--dangerously-bypass-hook-trust'));
});

test('PM on an agy model, no model asked: the agy carrier model', async (t) => {
  const s = setup({ pmModel: 'agy/gemini-4-carbon-high' });
  t.after(() => s.cleanup());
  const a = await startFrom(s);
  assert.equal(a.model, 'agy/gemini-4-neon-high');
  assert.equal(a.modelNote, null);
});

test('PM on Claude with Claude usable: the settings default, as before', async (t) => {
  const s = setup({ pmModel: 'claude-opus-5-5', failoverState: () => ({ limited: {} }), usage: { snapshot: () => ({ providers: [] }) } });
  t.after(() => s.cleanup());
  const none = await startFrom(s, { name: 'none' });
  assert.equal(none.model, 'claude-sonnet-5-5');
  assert.equal(none.modelNote, null);
  const asked = await startFrom(s, { name: 'asked', model: 'claude-haiku-5-5' });
  assert.equal(asked.model, 'claude-haiku-5-5');
  assert.equal(asked.modelNote, null);
  const codex = await startFrom(s, { name: 'codex', model: 'codex/gpt-6.2-sol' });
  assert.equal(codex.model, 'codex/gpt-6.2-sol', 'a model asked for on a usable carrier is kept');
});

test('a Claude model asked for while the failover state says Claude is limited: swapped, with a note, not saved on the agent', async (t) => {
  const s = setup({ failoverState: () => ({ limited: { claude: farFuture() } }) });
  t.after(() => s.cleanup());
  const a = await startFrom(s, { model: 'claude-opus-5-5' });
  assert.equal(a.model, 'codex/gpt-6.2-astra');
  assert.match(a.modelNote, /Claude is out of usage/);
  assert.match(a.modelNote, /codex\/gpt-6\.2-astra/);
  assert.equal('modelNote' in s.agents.get(a.id), false, 'the note is for the caller only');
  assert.equal(s.agents.get(a.id).model, 'codex/gpt-6.2-astra');
});

test('the usage strip at 100% for Codex counts too: with Claude limited and no model asked it is agy', async (t) => {
  const s = setup({ usage: codexFull, failoverState: () => ({ limited: { claude: farFuture() } }) });
  t.after(() => s.cleanup());
  const a = await startFrom(s);
  assert.equal(a.model, 'agy/gemini-4-neon-high');
  assert.match(a.modelNote, /Claude is out of usage/);
});

test('Codex limited too: the next carrier in the order, agy', async (t) => {
  const s = setup({ failoverState: () => ({ limited: { claude: farFuture(), codex: farFuture() } }) });
  t.after(() => s.cleanup());
  const a = await startFrom(s, { model: 'claude-opus-5-5', mode: 'headless' }).catch((e) => e);
  assert.equal(a instanceof Error, false);
  assert.equal(a.model, 'agy/gemini-4-neon-high');
});

test('a start without from: "pm" ignores the logic and has no modelNote', async (t) => {
  const s = setup({ pmModel: 'codex/gpt-6.2-sol', failoverState: () => ({ limited: { claude: farFuture() } }), usage: codexFull });
  t.after(() => s.cleanup());
  const a = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', model: 'claude-opus-5-5' });
  assert.equal(a.model, 'claude-opus-5-5');
  assert.equal('modelNote' in a, false);
  const dflt = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'dflt' });
  assert.equal(dflt.model, 'claude-sonnet-5-5', 'the app does not take the PM carrier');
});

test('a failoverState or usage snapshot that throws changes nothing', async (t) => {
  const s = setup({
    pmModel: 'codex/gpt-6.2-sol',
    failoverState: () => { throw new Error('boom'); },
    usage: { snapshot: () => { throw new Error('boom too'); } },
  });
  t.after(() => s.cleanup());
  // Both are ignored, so only the PM's own carrier decides: Codex, usable.
  const a = await startFrom(s, { name: 'a' });
  assert.equal(a.model, 'codex/gpt-6.2-astra');
  const asked = await startFrom(s, { name: 'b', model: 'claude-opus-5-5' });
  assert.equal(asked.model, 'claude-opus-5-5');
  assert.equal(asked.modelNote, null);

  // A PM on Claude with the same failing sources behaves exactly as before.
  const c = setup({ failoverState: () => { throw new Error('boom'); }, usage: { snapshot: () => { throw new Error('boom'); } } });
  t.after(() => c.cleanup());
  const plain = await startFrom(c);
  assert.equal(plain.model, 'claude-sonnet-5-5');
  assert.equal(plain.modelNote, null);
});
