'use strict';
// Sets up the second Claude account's config folder so it shares account 1's settings, memory, skills, agents, plugins and
// projects through symlinks. It never touches a credentials file (.credentials.json) in either folder: each account keeps its
// own login. Running it again changes nothing that is already right. `--check` only reports whether the links are still right.
// Env (for tests): ANVIL_CLAUDE2_DIR (default ~/.claude-second), ANVIL_CLAUDE1_DIR (default ~/.claude).
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || path.join(os.homedir(), '.claude-second');
const CLAUDE1_DIR = process.env.ANVIL_CLAUDE1_DIR || path.join(os.homedir(), '.claude');
const LINKED = ['CLAUDE.md', 'settings.json', 'settings.local.json', 'skills', 'agents', 'plugins', 'projects'];
const ONBOARDING = { hasCompletedOnboarding: true };

const checkOnly = process.argv.slice(2).includes('--check');

// The file or folder at a path, or null when nothing is there (a dangling link counts as there).
function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    return null;
  }
}

// True when `link` is a symlink that points at `target`.
function linksTo(link, target) {
  const st = lstatOrNull(link);
  if (!st || !st.isSymbolicLink()) return false;
  return path.resolve(path.dirname(link), fs.readlinkSync(link)) === path.resolve(target);
}

// The line for one item in the output.
function say(text) {
  console.log(text);
}

// Makes the account 2 folder, private to its owner.
function ensureDir() {
  fs.mkdirSync(CLAUDE2_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(CLAUDE2_DIR, 0o700);
}

// Moves a real file or folder out of the way. A folder that is empty is removed instead (nothing is lost). Never deletes data.
function clearPath(link, name, stamp) {
  const st = lstatOrNull(link);
  if (st.isSymbolicLink()) {
    fs.renameSync(link, `${link}.before-link-${stamp}`);
    return `moved old link ${name} to ${name}.before-link-${stamp}`;
  }
  if (st.isDirectory() && fs.readdirSync(link).length === 0) {
    fs.rmdirSync(link);
    return `removed empty folder ${name}`;
  }
  fs.renameSync(link, `${link}.before-link-${stamp}`);
  return `moved existing ${name} to ${name}.before-link-${stamp}`;
}

// Links every item that account 1 has. Returns true when something went wrong.
function linkAll() {
  ensureDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const name of LINKED) {
    const source = path.join(CLAUDE1_DIR, name);
    const link = path.join(CLAUDE2_DIR, name);
    if (!lstatOrNull(source)) {
      say(`skip ${name}: not in ${CLAUDE1_DIR}`);
      continue;
    }
    if (linksTo(link, source)) {
      say(`ok ${name}: already linked`);
      continue;
    }
    let note = '';
    if (lstatOrNull(link)) note = clearPath(link, name, stamp) + '; ';
    const isDir = fs.statSync(source).isDirectory();
    fs.symlinkSync(source, link, isDir ? 'dir' : 'file');
    say(`linked ${name}: ${note}${link} -> ${source}`);
  }
  const cj = path.join(CLAUDE2_DIR, '.claude.json');
  if (lstatOrNull(cj)) {
    say('kept .claude.json: already there, not changed');
  } else {
    fs.writeFileSync(cj, JSON.stringify(ONBOARDING) + '\n', { flag: 'wx', mode: 0o600 });
    say(`wrote ${cj} (onboarding done)`);
  }
  return false;
}

// Reports whether each link is still a link to account 1's item. Returns true when one is not.
function checkAll() {
  let bad = false;
  for (const name of LINKED) {
    const source = path.join(CLAUDE1_DIR, name);
    const link = path.join(CLAUDE2_DIR, name);
    if (!lstatOrNull(source)) {
      say(`skip ${name}: not in ${CLAUDE1_DIR}`);
      continue;
    }
    if (linksTo(link, source)) {
      say(`ok ${name}: links to ${source}`);
    } else {
      bad = true;
      say(`BAD ${name}: ${link} is not a link to ${source}`);
    }
  }
  return bad;
}

function main() {
  const failed = checkOnly ? checkAll() : linkAll();
  if (failed) process.exitCode = 1;
}

main();
