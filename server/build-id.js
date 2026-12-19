'use strict';
// The build id: a short hash of the renderer's files (their names, sizes and modified times) and the version. It is made
// once, at start. The page gets it from GET /api/health and from the control websocket's snapshot. A page that holds an
// older id was loaded before an update, so it shows a banner and reloads (app/renderer/build-watch.js).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** The id for the files under rendererDir (all folders, in name order) and the version. Same files, same id. */
function buildId(rendererDir, version) {
  const hash = crypto.createHash('sha256');
  hash.update(String(version || ''));
  const walk = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, prefix + e.name + '/');
      else if (e.isFile()) {
        const st = fs.statSync(full);
        hash.update(`${prefix}${e.name}\0${st.size}\0${st.mtimeMs}\n`);
      }
    }
  };
  walk(rendererDir, '');
  return hash.digest('hex').slice(0, 12);
}

module.exports = { buildId };
