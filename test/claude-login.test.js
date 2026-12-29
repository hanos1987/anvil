'use strict';
// Anvil never opens the login Claude Code saved, for either account, and never asks Anthropic how much of a plan is used.
// The whole server runs here with the usage meter on, in a temp home folder where both accounts look signed in. Every file the
// server opens and every request it makes is noted. No request leaves this machine: the ones to other hosts are refused.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const TOKEN = 'login-test-token';
const LOGIN = 'sk-ant-oat-SECRET-login';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude-login-'));
const home = path.join(dir, 'user');
const sock = path.join(dir, 'tmux.sock');
const logins = [path.join(home, '.claude', '.credentials.json'), path.join(home, '.claude-second', '.credentials.json')];
if (process.platform === 'win32') process.env.USERPROFILE = home;
process.env.HOME = home; // before the server files load: they work out the default paths from it
delete process.env.OPENROUTER_API_KEY;

const opened = []; // the login files something opened
const asked = []; // the requests to other hosts

// Notes a login file in any fs call that reads one. The server files are loaded after this, so they get these functions.
for (const [obj, names] of [
  [fs, ['readFileSync', 'openSync', 'readFile', 'open', 'createReadStream', 'copyFileSync', 'copyFile', 'cpSync', 'cp']],
  [fs.promises, ['readFile', 'open', 'copyFile', 'cp']],
]) {
  for (const name of names) {
    const real = obj[name];
    obj[name] = function (file, ...rest) {
      if (String(file).endsWith('.credentials.json')) opened.push(String(file));
      return real.call(this, file, ...rest);
    };
  }
}
const isLocal = (url) => ['127.0.0.1', 'localhost'].includes(new URL(url).hostname);
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (isLocal(String(url))) return realFetch(url, opts);
  asked.push(String(url));
  throw new Error('no request leaves this test');
};
for (const mod of [http, https]) {
  for (const name of ['request', 'get']) {
    const real = mod[name];
    mod[name] = function (target, ...rest) {
      const host = typeof target === 'string' ? new URL(target).hostname : String((target && (target.hostname || target.host)) || 'localhost');
      if (!['127.0.0.1', 'localhost'].includes(host)) {
        asked.push(typeof target === 'string' ? target : host + ((target && target.path) || ''));
        throw new Error('no request leaves this test');
      }
      return real.call(this, target, ...rest);
    };
  }
}

let backend = null;

before(async () => {
  for (const file of logins) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: LOGIN, subscriptionType: 'max' } }));
  }
  // One provider with a key, so the test can see that the meter runs.
  fs.writeFileSync(path.join(home, '.openrouter_key'), 'sk-or-fake\n');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    ANVIL_HOME: path.join(dir, 'anvil'),
    ANVIL_LOCAL_FILE: path.join(dir, 'no-local.json'),
    ANVIL_PORT: '0',
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: sock,
    ANVIL_CLAUDE_BIN: path.join(REPO, 'test', 'fake-claude.js'),
    ANVIL_CLAUDE2_DIR: path.dirname(logins[1]),
    ANVIL_CLAUDE_PROJECTS: path.join(home, '.claude', 'projects'),
    ANVIL_WRAPPIT_PROJECTS: path.join(dir, 'no-wrappit.json'),
    ANVIL_VOICE: 'off',
    ANVIL_MODELS: path.join(dir, 'no-models'),
    ANVIL_CLAUDE_USAGE: 'on', // an old setting: it does nothing now
  };
  fs.mkdirSync(env.ANVIL_HOME, { recursive: true });
  // Saved by an older Anvil, with both Claude meters on.
  fs.writeFileSync(path.join(env.ANVIL_HOME, 'settings.json'), JSON.stringify({ ui: { usageProviders: ['claude', 'openrouter'], claude2Usage: true } }));
  backend = await require('../server/index.js').start({ env, log: () => {} });
});

after(async () => {
  if (backend) await backend.close();
  spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('with both accounts signed in and the usage meter on, no login file is opened and no Claude usage is asked for', async () => {
  const { ctx } = backend;
  const auth = { Authorization: `Bearer ${TOKEN}` };
  await ctx.usage.refresh();
  const got = await (await fetch(`${ctx.config.url}/api/usage`, { headers: auth })).json();
  const ids = got.providers.map((p) => p.id);
  assert.ok(ids.includes('openrouter'), 'the meter runs: ' + ids);
  assert.ok(asked.some((u) => u.includes('openrouter.ai')), 'and it asks the provider that has a key');
  assert.deepEqual(ids.filter((id) => id.startsWith('claude')), [], 'no Claude in the usage');

  // Both accounts are seen as they should be (from the file being there), and the setup page is asked too.
  assert.equal(require('../server/config.js').claude2SignedIn(ctx.config.claude2Dir), true);
  assert.equal((await fetch(`${ctx.config.url}/api/setup`, { headers: auth })).status, 200);

  assert.deepEqual(opened, [], 'no login file was opened');
  assert.deepEqual(asked.filter((u) => !u.includes('openrouter.ai')), [], 'nothing else was asked, Anthropic least of all');

  // The notes above do work: a read of a login file is seen.
  fs.readFileSync(logins[0]);
  assert.ok(opened.includes(logins[0]));
});

test('no file of Anvil holds the usage address, or the names a Claude login is read by', () => {
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) files.push(p);
    }
  };
  for (const d of ['server', 'bin', 'app', 'scripts', 'deploy']) walk(path.join(REPO, d));
  assert.ok(files.length > 50);
  const bad = files.filter((f) => /oauth\/usage|claudeAiOauth|anthropic-beta|CLAUDE_USAGE/.test(fs.readFileSync(f, 'latin1')));
  assert.deepEqual(bad.map((f) => path.relative(REPO, f)), []);
});
