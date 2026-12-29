'use strict';
// Real hook and PM routing with temporary state, a held local wake, and only the fake runner.
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { tempDir } = require('./temp-dir');
const store = require('../../server/store');

module.exports = function alertFixture(rows) {
  const home = tempDir('anvil-agent-alerts-');
  const bus = new EventEmitter();
  const settings = { pm: { model: 'local/qwen4-35b-a3b', autoEvents: true } };
  const wakes = [];
  let state = 'off';
  const ctx = {
    config: { home, repoDir: path.resolve(__dirname, '../..'), port: 11999, opencodeBin: path.join(__dirname, 'pm-only-opencode.js') },
    bus, store, log() {}, settings: { get: () => settings },
    localModel: {
      status: () => ({ state }),
      wake: () => new Promise((resolve, reject) => wakes.push({ resolve, reject })),
    },
  };
  store.writeJson(path.join(home, 'agents.json'), { agents: rows.map((a) => ({
    mode: 'headed', status: 'working', projectName: 'anvil', ...a, model: 'codex/gpt-6.2-astra',
  })) });
  const agents = require('../../server/agents').create(ctx);
  agents.close(); // Hooks only, no tmux polling.
  const pm = require('../../server/pm').create(ctx);
  pm.start();
  const ask = (id, command) => agents.handleHook('PermissionRequest', { anvilAgentId: id, tool_input: { command } });
  async function finish(result) {
    // wake() starts on a microtask. Complete this attempt and flush the PM's result handler.
    await Promise.resolve();
    const wake = wakes.shift();
    if (result instanceof Error) wake.reject(result);
    else {
      if (result.ok) state = 'ready';
      wake.resolve(result);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { agents, pm, settings: settings.pm, ask, finish, bus };
};
