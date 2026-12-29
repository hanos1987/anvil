#!/usr/bin/env node
'use strict';
// Windows only (Linux has systemd): runs the server and keeps its output in %LOCALAPPDATA%\Anvil\logs\server.log. Started at
// sign-in (the Startup shortcut), by scripts/install.ps1 and by the app when no server answers. It is started with no console
// (app/server-launch.js), and gives the server a hidden one, so that nothing the server runs opens a window.
//
//   anvil-server.js          run the server; ends at once when one already answers on the port
//   anvil-server.js --init   make the data folder and the token files, then end
require('../server/local').applyEnv();
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PATHS } = require('../server/paths');
const programs = require('../server/programs');

const ROOT = path.resolve(__dirname, '..');
const LOG_MAX = 5 * 1024 * 1024;

async function answers(port) {
  try {
    return (await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

async function main() {
  if (process.argv.includes('--init')) {
    fs.mkdirSync(PATHS.data, { recursive: true });
    require('../server/config').load(); // writes the token files when they are missing
    return;
  }
  const port = Number(process.env.ANVIL_PORT || 11460);
  if (await answers(port)) return;
  const logs = PATHS.logs || path.join(require('os').tmpdir(), 'anvil');
  fs.mkdirSync(logs, { recursive: true });
  const file = path.join(logs, 'server.log');
  // One older log is kept.
  if (fs.statSync(file, { throwIfNoEntry: false })?.size > LOG_MAX) fs.renameSync(file, path.join(logs, 'server.old.log'));
  const log = fs.createWriteStream(file, { flags: 'a' });
  // Muse's training mode is off, as the Linux service file has it (deploy/anvil.service).
  const env = { MUSE_CONTRIBUTOR_MODE: '0', ...process.env };
  // The MCP servers are started as "node": this node's folder goes first on PATH.
  const git = path.join(ROOT, 'runtime', 'git', 'cmd');
  const gitDir = fs.existsSync(path.join(git, 'git.exe')) ? git : null;
  programs.setPath(env, [path.dirname(process.execPath), gitDir, programs.envValue(env, 'PATH')].filter(Boolean).join(path.delimiter));
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => log.write(chunk));
  child.on('error', (err) => log.end(`could not start the server: ${err.message}\n`, () => process.exit(1)));
  child.on('close', (code) => log.end(() => process.exit(code === null ? 1 : code)));
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
