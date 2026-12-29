'use strict';
// Temp folders for the unit tests. Each folder made here is removed when the test process exits, so a run leaves nothing
// behind in the OS temp folder. A process killed by a signal skips the exit hook, so its folders stay.
const fs = require('fs');
const os = require('os');
const path = require('path');

const made = new Set();
process.on('exit', () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** A new empty folder under the OS temp folder, named after prefix. Removed when this test process exits. */
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.add(dir);
  return dir;
}

module.exports = { tempDir };
