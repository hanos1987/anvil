'use strict';
// Boots the real backend (server/index.js) in a temp data folder, with the fake claude and the fake Codex, on a free port. The
// owner's settings are the ones given (on top of the pm model), so a test can run with the safe defaults (settings: {}) or with
// given switches. Never touches the real accounts, the real tmux server or /var/lib/anvil.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..', '..');
const FAKE_CLAUDE = path.join(REPO, 'test', 'fake-claude.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Boots the backend. opts: { settings, env (extra ANVIL_ settings), projects (absolute folders Anvil knows about) }. */
async function bootServer(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-perm-srv-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ pm: { model: 'claude-sonnet-5-5' }, ...(opts.settings || {}) }));
  const projectsFile = path.join(root, 'projects.json');
  fs.writeFileSync(projectsFile, JSON.stringify(opts.projects || []));
  const token = `t-${crypto.randomBytes(12).toString('hex')}`;
  const port = await freePort();
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ANVIL_') && k !== 'TMUX') env[k] = v;
  const logs = [];
  const { start } = require('../../server/index.js');
  const handle = await start({
    env: {
      ...env,
      ANVIL_HOME: home,
      ANVIL_PORT: String(port),
      ANVIL_TOKEN: token,
      ANVIL_TMUX_SOCKET: path.join(root, 'tmux.sock'),
      ANVIL_CLAUDE_BIN: FAKE_CLAUDE,
      ANVIL_WRAPPIT_PROJECTS: projectsFile,
      ANVIL_VOICE: 'off',
      ANVIL_GUEST_PORT: 'off',
      ...(opts.env || {}),
    },
    usageSources: {
      claudeCredentials: path.join(root, 'no-claude'),
      openrouterKeyFiles: [path.join(root, 'no-or')],
      runpodKeyFile: path.join(root, 'no-rp'),
      elevenlabsKeyFile: path.join(root, 'no-el'),
      opencodeBin: path.join(root, 'no-oc'),
      opencodeConfigs: [],
      metaKeyFile: path.join(root, 'no-meta'),
      nvidiaSmi: path.join(root, 'no-smi'),
      agyBin: path.join(root, 'no-agy'),
      codexBin: path.join(root, 'no-codex'),
      codexHome: path.join(root, 'no-codex-home'),
    },
    log: (msg) => logs.push(String(msg)),
  });
  return {
    port,
    token,
    handle,
    home,
    logs,
    async api(method, p, body) {
      const res = await fetch(`http://127.0.0.1:${port}${p}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      return { status: res.status, body: parsed, text };
    },
    async close() {
      await handle.close();
      spawnSync('tmux', ['-S', path.join(root, 'tmux.sock'), 'kill-server'], { stdio: 'ignore' });
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

module.exports = { bootServer, freePort };
