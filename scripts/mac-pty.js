'use strict';
// The macOS prebuild in node-pty 1.1.0 includes a non-executable spawn-helper. Without it posix_spawnp fails.
if (process.platform === 'darwin') {
  const fs = require('fs');
  const path = require('path');
  const root = path.dirname(require.resolve('node-pty/package.json'));
  const dir = ['build/Release', 'build/Debug', 'prebuilds/darwin-' + process.arch]
    .find((name) => fs.existsSync(path.join(root, name, 'pty.node')));
  if (!dir) throw new Error('node-pty has no native build for this Mac');
  const helper = path.join(root, dir, 'spawn-helper');
  const stat = fs.lstatSync(helper);
  if (!stat.isFile()) throw new Error('Expected a regular node-pty spawn-helper');
  if (!(stat.mode & 0o100)) fs.chmodSync(helper, 0o755);
  fs.accessSync(helper, fs.constants.X_OK);
}
