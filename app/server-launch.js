'use strict';
// Windows: starts Anvil's server in the background (bin/anvil-server.js), with no console window. Used by the app when no
// server answers and by app/start-server.js, which the Startup shortcut runs at sign-in.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PATHS } = require('../server/paths');

/** The node that scripts/install.ps1 found, or "node" from PATH. */
function nodeProgram() {
  try {
    const { node } = JSON.parse(fs.readFileSync(PATHS.installFile, 'utf8'));
    if (fs.existsSync(node)) return node;
  } catch {
    // not installed by the script
  }
  return 'node';
}

function launchServer() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(nodeProgram(), [path.join(__dirname, '..', 'bin', 'anvil-server.js')], { detached: true, stdio: 'ignore', windowsHide: true, env });
  child.on('error', () => {});
  child.unref();
}

module.exports = { launchServer };
