'use strict';
// Temperatures from hwmon (/sys/class/hwmon/hwmon*): the chip name, each temp*_input with its label, in degrees C to
// one decimal place. A chip or file that cannot be read is skipped.
const fs = require('fs');
const path = require('path');

// Reads a file as text. Gives null when it cannot be read.
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    return null;
  }
}

// The names in a folder, or none when it cannot be read.
function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
}

// Reads every temperature sensor. Gives [{ chip, label, c }]. The label is the temp*_label file, or temp<N> when there is none.
function readTemps(opts = {}) {
  const sysRoot = opts.sysRoot || '/sys';
  const dir = path.join(sysRoot, 'class', 'hwmon');
  const out = [];
  const chips = listDir(dir).filter((n) => /^hwmon\d+$/.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const hw of chips) {
    const base = path.join(dir, hw);
    const chip = (readText(path.join(base, 'name')) || hw).trim();
    for (const file of listDir(base)) {
      const m = file.match(/^temp(\d+)_input$/);
      if (!m) continue;
      const raw = Number(readText(path.join(base, file)));
      if (!Number.isFinite(raw)) continue;
      const label = readText(path.join(base, `temp${m[1]}_label`));
      out.push({ chip, label: label ? label.trim() : `temp${m[1]}`, c: Math.round(raw / 100) / 10 });
    }
  }
  return out;
}

module.exports = { readTemps };
