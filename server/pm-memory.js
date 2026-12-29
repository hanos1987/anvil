'use strict';
// The main PM's shared memory. It is Claude Code's auto memory folder for the PM's project (<home>/pm), so the claude backend
// loads it natively, and codex, agy and opencode read it through the memory tools (bin/anvil-mcp) and the context block below.
// Every backend and every Claude account reads and writes this one folder. MEMORY.md is the index: one line per note.
// Notes are .md files with a small frontmatter (name, description, metadata: type).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { claudeSlug } = require('./projects');
const { ownerName } = require('./local');
const { PATHS } = require('./paths');

const INDEX = 'MEMORY.md';
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/;
const TYPES = ['user', 'feedback', 'project', 'reference'];
// The most text the context block may hold, in characters.
const CONTEXT_MAX = 20000;
// The most body text one note may hold, in characters.
const BODY_MAX = 100000;

/** The folder the main PM's memory lives in. home is the Anvil home (ANVIL_HOME, or /var/lib/anvil). ANVIL_PM_MEMORY_DIR overrides it (tests). */
function memoryDir(home) {
  if (process.env.ANVIL_PM_MEMORY_DIR) return process.env.ANVIL_PM_MEMORY_DIR;
  const base = home || process.env.ANVIL_HOME || PATHS.data;
  return path.join(os.homedir(), '.claude', 'projects', claudeSlug(path.join(base, 'pm')), 'memory');
}

/** The user's global instructions file, which every Claude Code session also reads. */
function globalClaudeMd() {
  return path.join(os.homedir(), '.claude', 'CLAUDE.md');
}

/** A note name: lower-case letters, digits, "-" and "_", starting with a letter or digit. MEMORY (the index) is not one. */
function validName(name) {
  return typeof name === 'string' && NAME_RE.test(name) && name !== INDEX;
}

function fail(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/** The path of a note file in dir, refused when the name is bad or the file is a symlink (or sits outside dir). */
function noteFile(dir, name) {
  if (!validName(name)) throw fail(`a note name is lowercase letters, digits, "-" and "_" (up to 81 characters): "${name}" is not`);
  return checkedFile(dir, `${name}.md`);
}

/** A file in dir by its plain name, refused when it is a symlink or would land outside dir. Returns the path (it may not exist yet). */
function checkedFile(dir, file) {
  const target = path.join(dir, file);
  if (path.dirname(target) !== path.resolve(dir)) throw fail('the memory file must sit in the memory folder');
  let st = null;
  try {
    st = fs.lstatSync(target);
  } catch {
    st = null;
  }
  if (st && st.isSymbolicLink()) throw fail(`refused: ${file} is a symlink`);
  return target;
}

/** The file names in dir that are notes: plain .md files with a valid name (no symlinks, no dotfiles, no index). */
function noteNames(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.md') && validName(e.name.slice(0, -3)))
    .map((e) => e.name.slice(0, -3))
    .sort();
}

/** The index text (MEMORY.md) and the note names. A folder that does not exist yet is empty. */
function list(dir) {
  let index = '';
  try {
    index = fs.readFileSync(checkedFile(dir, INDEX), 'utf8');
  } catch {
    index = '';
  }
  return { index, notes: noteNames(dir) };
}

/** The text of one note. A missing note, a bad name or a symlink is an error. */
function read(dir, name) {
  const file = noteFile(dir, name);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw fail(`there is no note named "${name}"`);
  }
}

/** Writes a file so a reader never sees half of it: a temp file in the same folder, then a rename over the target. */
function writeAtomic(dir, file, text) {
  const target = checkedFile(dir, file);
  const tmp = path.join(dir, `.${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

/** One line on one line: newlines and runs of spaces become single spaces. */
function oneLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/** The index line for a note: "- [Title](file.md) — hook". The title keeps no "[" or "]" so the link stays whole. */
function indexLine(name, title, hook) {
  const shown = oneLine(title).replace(/[[\]]/g, '') || name;
  return `- [${shown}](${name}.md) — ${oneLine(hook) || shown}`;
}

/**
 * Saves a note and its index line. The note is written as <name>.md with its frontmatter; the index line for it is added,
 * or replaced when the note already has one. The folder is created if it is missing. Returns the note's file name.
 */
function save(dir, { name, title, description, type, body } = {}) {
  noteFile(dir, name); // checks the name and the path first, so nothing is written for a bad one
  const kind = TYPES.includes(type) ? type : null;
  if (!kind) throw fail(`the type is one of ${TYPES.join(', ')}`);
  const text = typeof body === 'string' ? body : '';
  if (text.length > BODY_MAX) throw fail(`the note is over ${BODY_MAX} characters`);
  const shown = oneLine(title) || name;
  const hook = oneLine(description) || shown;
  fs.mkdirSync(dir, { recursive: true });
  const note = `---\nname: ${name}\ndescription: ${hook}\nmetadata:\n  type: ${kind}\n---\n\n${text.trimEnd()}\n`;
  writeAtomic(dir, `${name}.md`, note);
  // The index: replace this note's line (matched by its link), or add one at the end.
  const line = indexLine(name, shown, hook);
  const link = `](${name}.md)`;
  const old = list(dir).index;
  const lines = old ? old.split('\n').filter((l) => l.length) : [];
  const at = lines.findIndex((l) => l.includes(link));
  if (at >= 0) lines[at] = line;
  else lines.push(line);
  writeAtomic(dir, INDEX, `${lines.join('\n')}\n`);
  return `${name}.md`;
}

/**
 * The text Codex, agy and opencode read at the start of a turn: the user's global CLAUDE.md, then MEMORY.md, under a short
 * header about the shared memory. Empty when there is neither. Capped at CONTEXT_MAX characters.
 */
function contextBlock(dir, claudeMdPath = globalClaudeMd()) {
  const parts = [];
  const claudeMd = readIfPlain(claudeMdPath);
  if (claudeMd.trim()) parts.push(`${ownerName()}'s global instructions (~/.claude/CLAUDE.md):\n\n${claudeMd.trim()}`);
  const index = readIfPlain(path.join(dir, INDEX));
  if (index.trim()) parts.push(`Your memory index (MEMORY.md, one line per note):\n\n${index.trim()}`);
  if (!parts.length) return '';
  const header = 'This is your shared memory. Every Project Manager backend and Claude account reads and writes it. ' +
    'Read a note with memory_read, and save a new one with memory_save (memory_list shows them all).';
  const text = `${header}\n\n${parts.join('\n\n')}`;
  return text.length > CONTEXT_MAX ? `${text.slice(0, CONTEXT_MAX)}\n[cut short: the memory is longer than the context allows]` : text;
}

/** The text of a plain file (not a symlink), or '' when it is missing or refused. */
function readIfPlain(file) {
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return '';
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * A fingerprint of the memory: a hash of the index and of every note's name and text. It changes when any note or the index
 * changes, so a backend that already has the memory can tell it is stale. 'none' for a folder that is missing or empty.
 */
function stamp(dir) {
  const { index, notes } = list(dir);
  if (!index && !notes.length) return 'none';
  const hash = crypto.createHash('sha256');
  hash.update(`index\n${index}\n`);
  for (const name of notes) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(dir, `${name}.md`), 'utf8');
    } catch {
      text = '';
    }
    hash.update(`note ${name}\n${text}\n`);
  }
  return hash.digest('hex');
}

module.exports = { memoryDir, globalClaudeMd, validName, list, read, save, contextBlock, stamp, TYPES, CONTEXT_MAX };
