#!/usr/bin/env node
'use strict';
// Test-only stand-in for the wrappit CLI: create, propose, propositions, proposition, status, and page publish.
// It never touches the network or real projects. Each folder keeps its to-dos in .wrappit/test-todos.json
// and its file states (for status --json) in .wrappit/test-status.json. A folder without .wrappit fails, like the real one.
const fs = require('fs');
const path = require('path');

const cwd = process.cwd();
const wrappitDir = path.join(cwd, '.wrappit');
const todoFile = path.join(wrappitDir, 'test-todos.json');
const statusFile = path.join(wrappitDir, 'test-status.json');
const [cmd, ...rest] = process.argv.slice(2);

function die(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function readTodos() {
  try {
    return JSON.parse(fs.readFileSync(todoFile, 'utf8'));
  } catch (e) {
    return [];
  }
}

function writeTodos(items) {
  fs.writeFileSync(todoFile, `${JSON.stringify(items, null, 2)}\n`);
}

function requireWrappit() {
  if (!fs.existsSync(wrappitDir)) die(`${cwd} is not a Wrappit repo`);
}

const today = () => new Date().toISOString().slice(0, 10);

switch (cmd) {
  case 'create': {
    const name = rest[0];
    const dir = path.join(cwd, name);
    fs.mkdirSync(path.join(dir, '.wrappit'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.wrappit', 'PROJECT.md'), `# ${name}\n\n`);
    process.exit(0);
    break;
  }
  case 'propose': {
    requireWrappit();
    const items = readTodos();
    const id = items.reduce((max, t) => Math.max(max, t.id), 0) + 1;
    items.push({ id, title: rest.join(' '), by: 'person', added: today(), state: 'open' });
    writeTodos(items);
    process.stdout.write(`parked as P${id}\n`);
    process.exit(0);
    break;
  }
  case 'propositions': {
    requireWrappit();
    const all = rest.includes('--all');
    const items = readTodos().filter((t) => all || (t.state !== 'done' && t.state !== 'declined'));
    if (rest.includes('--json')) process.stdout.write(`${JSON.stringify(items)}\n`);
    else process.stdout.write(items.map((t) => `P${t.id} ${t.title}\n`).join(''));
    process.exit(0);
    break;
  }
  case 'proposition': {
    requireWrappit();
    const [ref, verb, ...words] = rest;
    const id = Number(String(ref || '').replace(/^P/, ''));
    const items = readTodos();
    const item = items.find((t) => t.id === id);
    if (!item) die(`no proposition ${ref}`);
    const states = { done: 'done', reopen: 'open', start: 'started', decline: 'declined' };
    if (!states[verb]) die(`unknown action ${verb}`);
    item.state = states[verb];
    if (words.length) item.reason = words.join(' ');
    writeTodos(items);
    process.exit(0);
    break;
  }
  case 'status': {
    requireWrappit();
    let files = [];
    try {
      files = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    } catch (e) {
      files = [];
    }
    process.stdout.write(`${JSON.stringify({ root: cwd, files })}\n`);
    process.exit(0);
    break;
  }
  case 'page': {
    // page publish [-name <name>] <folder>: logs the name and folder in .wrappit/test-pages.json and prints a link. The
    // name defaults to the folder's name. Nothing is uploaded.
    const args = rest.slice();
    let flagName = null;
    const at = args.indexOf('-name');
    if (at >= 0) {
      if (!args[at + 1]) die('-name needs a name');
      flagName = args[at + 1];
      args.splice(at, 2);
    }
    const [sub, folder] = args;
    if (sub !== 'publish' || !folder) die('usage: wrappit page publish [-name <name>] <folder>');
    const dir = path.resolve(cwd, folder);
    if (!fs.existsSync(dir)) die(`no such folder: ${dir}`);
    const name = flagName || path.basename(dir);
    const pagesFile = path.join(wrappitDir, 'test-pages.json');
    let pages = [];
    try {
      pages = JSON.parse(fs.readFileSync(pagesFile, 'utf8'));
    } catch (e) {
      pages = [];
    }
    fs.mkdirSync(wrappitDir, { recursive: true });
    pages.push({ name, folder: dir });
    fs.writeFileSync(pagesFile, `${JSON.stringify(pages, null, 2)}\n`);
    process.stdout.write(`Published ${name}\nhttps://wrappit.test/p/${name}\n`);
    process.exit(0);
    break;
  }
  default:
    die(`unknown command: ${cmd || '(none)'}`);
}
