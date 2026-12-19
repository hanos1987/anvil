'use strict';
// Terminal tabs (agents.openShell, used by the first run's "open in a terminal" in server/setup.js): a headed agent whose tmux
// session runs the given argv, with no model, carrier, usage or failover, closable like any headed agent, and started without
// the startAgents and projectFolders gates. Stand-ins for everything: no server, no CLI, no tmux.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const agentsModule = require('../server/agents.js');

const REPO = path.resolve(__dirname, '..');

// The agents module over stand-ins. perms are the permission switches the settings hold (the owner's choice, read by start()).
// The tmux stand-in records every session it is asked for and every kill; failNew makes newSession throw.
function setup({ perms = {}, failNew = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-agents-shell-'));
  const proj = path.join(home, 'alpha');
  fs.mkdirSync(proj);
  const sessions = [];
  const kills = [];
  const live = new Set();
  const ctx = {
    config: { home, claudeBin: 'claude', repoDir: REPO, url: 'http://127.0.0.1:1', token: 't' },
    bus: new EventEmitter(),
    log: () => {},
    settings: { get: () => ({ permissions: perms, pm: { model: 'claude-opus-5-5' }, agents: { defaultMode: 'headed', model: 'claude-sonnet-5-5', carrierModels: {}, projectsRoot: home } }) },
    projects: { resolve: () => ({ name: 'alpha', path: proj }), chatOf: () => null, setChat: () => {} },
    tmux: {
      newSession: async (name, cwd, argv, env) => {
        if (failNew) throw Object.assign(new Error('tmux is not running'), { stderr: 'no server' });
        sessions.push({ name, cwd, argv, env });
        live.add(name);
      },
      hasSession: async (name) => live.has(name),
      capture: async () => '',
      sendKeys: async () => {},
      sendText: async () => {},
      kill: async (name) => {
        kills.push(name);
        live.delete(name);
      },
    },
    docs: { hasDoc: () => false, findDoc: () => { throw new Error('no docs'); } },
    pm: { inTurn: () => false, currentChat: () => null },
  };
  const agents = agentsModule.create(ctx);
  return { agents, sessions, kills, home, proj, cleanup: () => { agents.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

const LOGIN = ['codex', 'login'];

async function rejectsWith(promise, status) {
  await assert.rejects(promise, (e) => e.status === status);
}

test('a terminal tab runs the given argv in its own tmux session, in the given folder, with no Anvil token in its env', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = await s.agents.openShell({ name: 'Log in: Codex', argv: LOGIN, cwd: s.proj });
  assert.equal(s.sessions.length, 1);
  assert.equal(s.sessions[0].name, `anvil-${a.id}`);
  assert.deepEqual(s.sessions[0].argv, LOGIN);
  assert.equal(s.sessions[0].cwd, s.proj);
  assert.deepEqual(s.sessions[0].env, {}, 'no ANVIL_TOKEN or ANVIL_URL: a login does not need them');
  assert.equal(a.name, 'Log in: Codex');
  assert.equal(a.mode, 'headed');
  assert.equal(a.tmuxSession, `anvil-${a.id}`);
  assert.equal(a.status, 'waiting');
  assert.equal(a.shell, true);
});

test('a terminal tab is not a coding agent: no model, no effort, and it does not use up a project default name', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const tab = await s.agents.openShell({ name: 'Log in: Codex', argv: LOGIN, cwd: s.proj });
  assert.equal(tab.model, null);
  assert.equal(tab.effort, null);
  assert.equal(tab.projectName, '');
  assert.equal(tab.chat, null, 'no owner chat: it is not a PM worker');
  await rejectsWith(s.agents.setEffort(tab.id, 'high'), 400);
  const next = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x' });
  assert.equal(next.name, 'alpha-1', 'the first project agent still gets alpha-1');
  assert.equal(s.agents.list().filter((x) => x.shell).length, 1);
});

test('a second tab with the same name gets a number, and an empty name gets "Terminal"', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const first = await s.agents.openShell({ name: 'Log in: Codex', argv: LOGIN });
  const second = await s.agents.openShell({ name: 'Log in: Codex', argv: LOGIN });
  const plain = await s.agents.openShell({ argv: ['sh'] });
  assert.equal(first.name, 'Log in: Codex');
  assert.equal(second.name, 'Log in: Codex 2');
  assert.equal(plain.name, 'Terminal');
  assert.equal(s.sessions[0].cwd, os.homedir(), 'no folder given: the home folder');
});

test('a terminal tab starts while the startAgents and projectFolders gates are off (the owner starts it from first run)', async (t) => {
  const s = setup({ perms: { startAgents: 'off', projectFolders: 'none' } });
  t.after(() => s.cleanup());
  await rejectsWith(s.agents.start({ project: 'alpha', mode: 'headed', task: 'x' }), 403);
  const tab = await s.agents.openShell({ name: 'Log in: Codex', argv: LOGIN, cwd: s.proj });
  assert.equal(tab.status, 'waiting');
  assert.equal(s.sessions.length, 1);
});

test('a terminal tab needs a command and an existing folder (400), and a tmux failure opens nothing and answers 500', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await rejectsWith(s.agents.openShell({ name: 'x', argv: [] }), 400);
  await rejectsWith(s.agents.openShell({ name: 'x' }), 400);
  await rejectsWith(s.agents.openShell({ argv: LOGIN, cwd: path.join(s.home, 'missing') }), 400);
  assert.equal(s.sessions.length, 0);
  const failing = setup({ failNew: true });
  t.after(() => failing.cleanup());
  await rejectsWith(failing.agents.openShell({ name: 'Log in: Codex', argv: LOGIN }), 500);
  assert.equal(failing.agents.list().length, 0, 'the tab that failed is not left in the list');
});

test('a terminal tab is in the tab list, and closes like any headed agent: stop kills its session, remove drops it', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const tab = await s.agents.openShell({ name: 'Log in: Codex', argv: LOGIN });
  assert.ok(s.agents.list().some((x) => x.id === tab.id), 'listed');
  assert.equal(s.agents.get(tab.id).name, 'Log in: Codex');
  await s.agents.stop(tab.id);
  assert.deepEqual(s.kills, [`anvil-${tab.id}`]);
  await s.agents.remove(tab.id);
  assert.equal(s.agents.list().some((x) => x.id === tab.id), false);
});

test('the module exposes openShell next to start', () => {
  const s = setup();
  s.cleanup();
  assert.equal(typeof s.agents.openShell, 'function');
  assert.equal(typeof s.agents.start, 'function');
});
