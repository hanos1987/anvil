'use strict';
// Runs the desktop UI test (npm run e2e). Start it under xvfb-run, as the package.json script does.
const { spawnSync } = require('child_process');
const path = require('path');
const r = spawnSync(process.execPath, ['--test', path.join(__dirname, 'ui.test.js')], { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
