'use strict';
// Windows has no /etc or /home. Only the private directory made by the installer may hold box files.
const path = require('path');
const fs = require('fs');
const windows = process.platform === 'win32';
const root = path.join(require('./paths').PATHS.root, 'secrets');

function inside(parent, file) {
  const rel = path.relative(parent, file);
  return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// Refuse network paths, device paths and alternate streams before touching the filesystem.
function local(file) {
  return /^[a-z]:[\\/]/i.test(file) && !file.slice(2).includes(':') &&
    !file.slice(3).split(/[\\/]/).some((part) => /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

function privatePath(file) {
  if (!local(file) || !inside(root, file)) return false;
  try {
    const parent = fs.realpathSync(path.dirname(file));
    const base = fs.realpathSync(root);
    return !fs.lstatSync(root).isSymbolicLink() && (base === parent || inside(base, parent));
  } catch {
    return false;
  }
}

module.exports = { windows, root, inside, local, privatePath };
