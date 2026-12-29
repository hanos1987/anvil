'use strict';
// One stand-in for every AI CLI in the platform check (smoke.js): stand-in.js <name> <arguments>. No real CLI, account or
// download is used. claude is the unit tests' stand-in, and is signed out. codex's login opens this system's own shell, so
// Anvil's sign-in tab is a real terminal that runs what is typed. curl refuses, so no installer can be fetched by mistake.
// Everything else says it is not signed in.
const { spawnSync } = require('child_process');

const [name] = process.argv.splice(2, 1);
const args = process.argv.slice(2);

if (name === 'claude' && args[0] !== 'auth') {
  require('../fake-claude.js');
} else if (name === 'codex' && args[0] === 'login' && args[1] !== 'status') {
  console.log('stand-in shell ready');
  const shell = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : 'sh';
  process.exit(spawnSync(shell, [], { stdio: 'inherit' }).status || 0);
} else if (name === 'curl') {
  console.error('curl stand-in: the platform check downloads nothing');
  process.exit(6);
} else {
  console.log(`${name} stand-in: not signed in`);
  process.exit(1);
}
