'use strict';
// The permission switches all on: what the owner's own Anvil runs with (his local file). The test suites that boot the server
// write this into their settings.json, so they keep testing today's behaviour. test/permissions.test.js tests the safe defaults.
const ALL_ON = {
  projectFolders: [],
  runCommands: 'on',
  startAgents: 'on',
  readOutside: true,
  internet: true,
  gitCommit: 'on',
  desktop: true,
  sharedBrowser: true,
  voice: true,
  outside: true,
};

module.exports = { ALL_ON };
