#!/usr/bin/env node
'use strict';
// Fill unset env from the local settings file first, so everything below reads it.
require('../server/local').applyEnv();
// Starts the Anvil MCP server for Codex (`codex exec`). Codex's MCP config points here, so the token is never on a command
// line or in Codex's own config: this reads the env the Claude PM already uses (<ANVIL_HOME>/mcp.json, written by server/pm.js),
// then runs bin/anvil-mcp with that env over stdio. ANVIL_PM_RUNTIME=codex makes bin/anvil-mcp ask the backend's guest-turn gate
// before every tool call, since Codex has no PreToolUse hook. Nothing is printed to stdout, which is the MCP channel.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PATHS } = require('../server/paths');

// Worker agents run without Anvil MCP: exit before reading mcp.json so they never get the PM's tools or token.
if (process.env.ANVIL_NO_MCP === '1' || process.env.ANVIL_AGENT_ID) {
  process.exit(1);
}

const home = process.env.ANVIL_HOME || PATHS.data;
const file = path.join(home, 'mcp.json');

let env;
try {
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  env = body.mcpServers && body.mcpServers.anvil && body.mcpServers.anvil.env;
} catch (err) {
  process.stderr.write(`anvil-mcp-codex: cannot read ${file}: ${err.code || err.message}\n`);
  process.exit(1);
}
if (!env || !env.ANVIL_TOKEN) {
  process.stderr.write(`anvil-mcp-codex: ${file} has no anvil server env\n`);
  process.exit(1);
}

const child = spawn(process.execPath, [path.join(__dirname, 'anvil-mcp')], {
  stdio: 'inherit',
  env: { ...process.env, ...env, ANVIL_PM_RUNTIME: 'codex' },
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => process.exit(code === null ? (signal ? 1 : 0) : code));
