#!/usr/bin/env node
'use strict';
// Windows has no `env -i`. anvil-clean-env.js <NAME,NAME,...> <program> <arguments...> runs the program on this terminal with
// only the named variables, so a headed Codex agent never sees the server's own environment (server/agent-codex.js).
const { spawn } = require('../server/programs');

const [names, program, ...args] = process.argv.slice(2);
const env = {};
for (const name of names.split(',')) if (process.env[name] !== undefined) env[name] = process.env[name];
env.TERM = 'xterm-256color';

// Ctrl+C is for the program on the terminal, not for this wrapper.
process.on('SIGINT', () => {});
const child = spawn(program, args, { env, stdio: 'inherit' });
child.on('error', (err) => {
  console.error(`could not run ${program}: ${err.message}`);
  process.exit(127);
});
child.on('exit', (code) => process.exit(code === null ? 1 : code));
