'use strict';
// Small file helpers: JSON files (written atomically) and JSON-lines logs.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizeEntries } = require('./roles');

// Reads a JSON file. A missing file gives the fallback. A broken file throws, so nothing gets overwritten.
function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
  return normalizeEntries(JSON.parse(text));
}

// Writes JSON to a temp file in the same folder, then renames it over the target.
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// Adds one JSON object as a line at the end of a file.
function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

// The last n lines of a JSON-lines file, parsed. Lines that do not parse are skipped.
function readJsonlTail(file, n) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  if (!(n > 0)) return [];
  const out = [];
  for (const line of text.split('\n').filter(Boolean).slice(-n)) {
    try {
      out.push(normalizeEntries(JSON.parse(line)));
    } catch (e) {
      // a torn line from a crash: skip it
    }
  }
  return out;
}

module.exports = { readJson, writeJson, appendJsonl, readJsonlTail };
