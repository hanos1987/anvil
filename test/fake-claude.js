#!/usr/bin/env node
'use strict';
// Test stand-in for the claude CLI. Picks the mode from the arguments: the PM stream mode, or the agent mode.
if (process.argv.slice(2).includes('--input-format')) {
  require('./fake/pm-mode.js');
} else {
  require('./fake/agent-mode.js');
}
