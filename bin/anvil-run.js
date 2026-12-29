#!/usr/bin/env node
'use strict';
// Windows only: anvil-run.js <program> <arguments...> runs a program with no window and passes its output and exit code on.
// The server starts this detached, so the run goes on when the server restarts. The program gets a hidden console of its own,
// which what it starts in turn shares (server/agents.js).
const { spawn } = require('../server/programs');

const [program, ...args] = process.argv.slice(2);
const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on('error', (err) => {
  console.error(`could not run ${program}: ${err.message}`);
  process.exitCode = 127;
});
// Set, not exit: the last of the output may still be on its way.
child.on('close', (code) => { if (process.exitCode === undefined) process.exitCode = code === null ? 1 : code; });
