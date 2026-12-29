'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
// Tests for the shared PM memory: server/pm-memory.js (the folder, the notes and the index), the memory_* tools in
// bin/anvil-mcp, and the memory block that the codex and agy runners get (server/pm.js). Every folder is a temp one: HOME and
// ANVIL_PM_MEMORY_DIR point at temp folders, and the fake codex and agy runners stand in for the real CLIs.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const memory = require('../server/pm-memory.js');
const pmModule = require('../server/pm.js');
const unreadModule = require('../server/unread.js');
const settingsModule = require('../server/settings.js');

const REPO = path.join(__dirname, '..');
const BIN = path.join(REPO, 'bin', 'anvil-mcp');
const FAKE_CODEX = path.join(__dirname, 'fake', 'pm-only-codex.js');
const FAKE_AGY = path.join(__dirname, 'fake', 'pm-only-agy.js');
const CODEX_MODEL = 'codex/gpt-6.2-astra';
const AGY_MODEL = 'agy/gemini-4-carbon-medium';

// Every test runs with HOME in a temp folder, so os.homedir() (and the fake codex's log) never touch the real /root.
const SAVED_ENV = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, ANVIL_PM_MEMORY_DIR: process.env.ANVIL_PM_MEMORY_DIR, ANVIL_AGY_LOG: process.env.ANVIL_AGY_LOG };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-pm-memory-'));
const FAKE_HOME = path.join(TMP, 'home');
const MEM = path.join(TMP, 'memory');
const CODEX_LOG = path.join(FAKE_HOME, '.anvil-codex-fake', 'log.jsonl');
const CODEX_MODE = path.join(FAKE_HOME, '.anvil-codex-fake', 'mode.json');
const AGY_LOG = path.join(TMP, 'agy.jsonl');
fs.mkdirSync(FAKE_HOME, { recursive: true });
fs.mkdirSync(path.join(FAKE_HOME, '.claude'), { recursive: true });

before(() => {
  process.env.HOME = FAKE_HOME;
  if (process.platform === 'win32') process.env.USERPROFILE = FAKE_HOME;
  process.env.ANVIL_PM_MEMORY_DIR = MEM;
  process.env.ANVIL_AGY_LOG = AGY_LOG;
});

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

/** A fresh, empty memory folder for one test. */
function freshDir(name) {
  const dir = path.join(TMP, name);
  fs.rmSync(dir, { recursive: true, force: true });
  return dir;
}

/** Throws unless fn throws an error whose message matches re. */
function assertRefused(fn, re) {
  assert.throws(fn, (err) => re.test(err.message));
}

// ---- server/pm-memory.js ----

test('memoryDir: the live folder is under ~/.claude/projects, named from the Anvil home, and the env var overrides it', () => {
  const saved = process.env.ANVIL_PM_MEMORY_DIR;
  delete process.env.ANVIL_PM_MEMORY_DIR;
  try {
    assert.equal(memory.memoryDir('/var/lib/anvil'), path.join(FAKE_HOME, '.claude', 'projects', '-var-lib-anvil-pm', 'memory'));
    assert.equal(memory.memoryDir('/x/y.z'), path.join(FAKE_HOME, '.claude', 'projects', '-x-y-z-pm', 'memory'));
  } finally {
    process.env.ANVIL_PM_MEMORY_DIR = saved;
  }
  assert.equal(memory.memoryDir('/anything'), MEM, 'ANVIL_PM_MEMORY_DIR wins');
});

test('save: creates the folder, writes the note with its frontmatter, and adds one index line', () => {
  const dir = freshDir('save-new');
  const file = memory.save(dir, { name: 'owner-short-replies', title: 'Short replies', description: 'Sam wants short answers', type: 'feedback', body: 'Keep it to a few sentences.' });
  assert.equal(file, 'owner-short-replies.md');
  const note = fs.readFileSync(path.join(dir, file), 'utf8');
  assert.match(note, /^---\nname: owner-short-replies\ndescription: Sam wants short answers\nmetadata:\n  type: feedback\n---\n\nKeep it to a few sentences\.\n$/);
  assert.equal(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8'), '- [Short replies](owner-short-replies.md) — Sam wants short answers\n');
  assert.deepEqual(memory.list(dir), { index: '- [Short replies](owner-short-replies.md) — Sam wants short answers\n', notes: ['owner-short-replies'] });
  assert.equal(memory.read(dir, 'owner-short-replies'), note);
});

test('save: a second save of the same name replaces its index line, and another name is added after it', () => {
  const dir = freshDir('save-replace');
  memory.save(dir, { name: 'alpha', title: 'Alpha', description: 'first', type: 'project', body: 'a' });
  memory.save(dir, { name: 'beta', title: 'Beta', description: 'second', type: 'reference', body: 'b' });
  memory.save(dir, { name: 'alpha', title: 'Alpha two', description: 'first, updated', type: 'project', body: 'a2' });
  const index = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
  assert.equal(index, '- [Alpha two](alpha.md) — first, updated\n- [Beta](beta.md) — second\n');
  assert.match(memory.read(dir, 'alpha'), /a2\n$/);
});

test('save: a bad type or an over-long body is refused and nothing is written', () => {
  const dir = freshDir('save-bad');
  assertRefused(() => memory.save(dir, { name: 'ok', title: 't', description: 'd', type: 'secret', body: 'x' }), /type is one of/);
  assertRefused(() => memory.save(dir, { name: 'ok', title: 't', description: 'd', type: 'user', body: 'x'.repeat(100001) }), /over 100000/);
  assert.equal(fs.existsSync(dir), false);
});

test('names: lower-case letters, digits, dash and underscore only; MEMORY and paths are refused', () => {
  const dir = freshDir('names');
  for (const bad of ['MEMORY', 'Memory', '../evil', 'a/b', 'with space', '-lead', '', 'x'.repeat(82), 'dot.md']) {
    assertRefused(() => memory.save(dir, { name: bad, title: 't', description: 'd', type: 'user', body: 'x' }), /note name|lowercase/);
  }
  assert.equal(memory.validName('a'), true);
  assert.equal(memory.validName('a'.repeat(81)), true);
  assert.equal(memory.validName('MEMORY'), false);
  assertRefused(() => memory.read(dir, '../MEMORY'), /note name|lowercase/);
  assert.equal(fs.existsSync(path.join(TMP, 'evil.md')), false);
});

test('read: a missing note is an error, not an empty answer', () => {
  const dir = freshDir('read-missing');
  fs.mkdirSync(dir, { recursive: true });
  assertRefused(() => memory.read(dir, 'nothing-here'), /no note named "nothing-here"/);
});

test('symlinks: a note that is a symlink is refused on read and save, and never listed', () => {
  const dir = freshDir('symlinks');
  fs.mkdirSync(dir, { recursive: true });
  const outside = path.join(TMP, 'outside.txt');
  fs.writeFileSync(outside, 'secret text');
  fs.symlinkSync(outside, path.join(dir, 'link.md'));
  fs.symlinkSync(outside, path.join(dir, 'MEMORY.md'));
  assert.deepEqual(memory.list(dir).notes, []);
  assert.equal(memory.list(dir).index, '', 'a symlinked index is not read');
  assertRefused(() => memory.read(dir, 'link'), /symlink|no note named/);
  assertRefused(() => memory.save(dir, { name: 'link', title: 't', description: 'd', type: 'user', body: 'x' }), /symlink/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'secret text', 'the file outside the folder is untouched');
});

test('list: a folder that does not exist is empty, and only valid .md note names are listed', () => {
  assert.deepEqual(memory.list(path.join(TMP, 'not-there')), { index: '', notes: [] });
  const dir = freshDir('list');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'b-note.md'), 'x');
  fs.writeFileSync(path.join(dir, 'a-note.md'), 'x');
  fs.writeFileSync(path.join(dir, 'Bad.md'), 'x');
  fs.writeFileSync(path.join(dir, '.hidden.md'), 'x');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  assert.deepEqual(memory.list(dir).notes, ['a-note', 'b-note']);
});

test('stamp: changes when a note or the index changes, and is the same when nothing does', () => {
  const dir = freshDir('stamp');
  assert.equal(memory.stamp(dir), 'none');
  memory.save(dir, { name: 'one', title: 'One', description: 'd', type: 'user', body: 'first' });
  const a = memory.stamp(dir);
  assert.equal(memory.stamp(dir), a, 'the same memory gives the same stamp');
  memory.save(dir, { name: 'one', title: 'One', description: 'd', type: 'user', body: 'second' });
  const b = memory.stamp(dir);
  assert.notEqual(b, a, 'a changed note changes the stamp');
  memory.save(dir, { name: 'two', title: 'Two', description: 'd', type: 'user', body: 'x' });
  assert.notEqual(memory.stamp(dir), b, 'a new note changes the stamp');
});

test('contextBlock: the header, the global CLAUDE.md, then MEMORY.md; capped; empty when there is nothing', () => {
  const dir = freshDir('context');
  const claudeMd = path.join(TMP, 'global-CLAUDE.md');
  assert.equal(memory.contextBlock(dir, claudeMd), '', 'nothing to send');
  fs.writeFileSync(claudeMd, 'Sam likes plain words.');
  memory.save(dir, { name: 'pointer', title: 'Pointer', description: 'where things are', type: 'reference', body: 'in /opt' });
  const block = memory.contextBlock(dir, claudeMd);
  assert.match(block, /^This is your shared memory\. .*memory_read, and save a new one with memory_save/);
  assert.ok(block.indexOf('Sam likes plain words.') < block.indexOf('- [Pointer](pointer.md)'), 'CLAUDE.md comes first');
  const big = freshDir('context-big');
  memory.save(big, { name: 'long', title: 'Long', description: 'd', type: 'project', body: 'y'.repeat(30000) });
  fs.writeFileSync(claudeMd, 'z'.repeat(25000));
  const cut = memory.contextBlock(big, claudeMd);
  assert.ok(cut.length <= memory.CONTEXT_MAX + 80, `capped (${cut.length})`);
  assert.match(cut, /cut short/);
});

test('contextBlock: the global CLAUDE.md is read from the home folder by default', () => {
  const dir = freshDir('context-default');
  fs.writeFileSync(path.join(FAKE_HOME, '.claude', 'CLAUDE.md'), 'Default home instructions.');
  try {
    assert.match(memory.contextBlock(dir), /Default home instructions\./);
    assert.equal(memory.globalClaudeMd(), path.join(FAKE_HOME, '.claude', 'CLAUDE.md'));
  } finally {
    fs.rmSync(path.join(FAKE_HOME, '.claude', 'CLAUDE.md'), { force: true });
  }
});

// ---- bin/anvil-mcp: the memory_* tools ----

/** Starts bin/anvil-mcp over stdio with a given environment, and returns its client. */
async function mcpClient(env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', PATH: process.env.PATH, HOME: FAKE_HOME, ANVIL_URL: 'http://127.0.0.1:9', ANVIL_TOKEN: 'testtoken', ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'memory-test', version: '0.0.0' });
  await client.connect(transport);
  return client;
}

test('mcp: the main PM gets memory_list, memory_read and memory_save; a project PM does not', async () => {
  const main = await mcpClient({ ANVIL_PM_MEMORY_DIR: MEM });
  try {
    const names = (await main.listTools()).tools.map((t) => t.name);
    for (const name of ['memory_list', 'memory_read', 'memory_save']) assert.ok(names.includes(name), `${name} is offered`);
  } finally {
    await main.close();
  }
  const project = await mcpClient({ ANVIL_PM_MEMORY_DIR: MEM, ANVIL_PM_ROLE: 'project' });
  try {
    const names = (await project.listTools()).tools.map((t) => t.name);
    assert.equal(names.some((n) => n.startsWith('memory_')), false, 'no memory tools for a project PM');
  } finally {
    await project.close();
  }
});

test('mcp: memory_save writes a note that memory_list and memory_read show', async () => {
  const dir = freshDir('mcp-roundtrip');
  const client = await mcpClient({ ANVIL_PM_MEMORY_DIR: dir });
  try {
    assert.equal((await client.callTool({ name: 'memory_list', arguments: {} })).content[0].text, 'The memory is empty.');
    const saved = await client.callTool({
      name: 'memory_save',
      arguments: { name: 'owner-tabs', title: 'Tabs', description: 'Sam uses tabs in Go', type: 'feedback', body: 'Use tabs.' },
    });
    assert.equal(saved.isError, undefined);
    assert.equal(saved.content[0].text, 'Saved the note owner-tabs.md to your memory.');
    const listed = (await client.callTool({ name: 'memory_list', arguments: {} })).content[0].text;
    assert.match(listed, /- \[Tabs\]\(owner-tabs\.md\) — Sam uses tabs in Go/);
    assert.match(listed, /Notes: owner-tabs/);
    const read = await client.callTool({ name: 'memory_read', arguments: { name: 'owner-tabs' } });
    assert.match(read.content[0].text, /Use tabs\./);
    const bad = await client.callTool({ name: 'memory_read', arguments: { name: 'nope' } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});

test('mcp: during a guest turn the gate refuses the memory tools (opencode runtime asks the backend)', async () => {
  const dir = freshDir('mcp-guest');
  const asked = [];
  const stub = http.createServer((req, res) => {
    asked.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ allow: false, reason: 'guest turn: this tool is locked' }));
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const client = await mcpClient({ ANVIL_PM_MEMORY_DIR: dir, ANVIL_PM_RUNTIME: 'opencode', ANVIL_URL: `http://127.0.0.1:${stub.address().port}` });
  try {
    const res = await client.callTool({ name: 'memory_save', arguments: { name: 'guest-try', title: 't', description: 'd', type: 'user', body: 'x' } });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Refused: guest turn: this tool is locked/);
    assert.ok(asked.some((u) => u.includes('tool=mcp__anvil__memory_save')), 'the gate was asked about memory_save');
    assert.equal(fs.existsSync(path.join(dir, 'guest-try.md')), false, 'nothing was written');
  } finally {
    await client.close();
    stub.close();
  }
});

// ---- server/pm.js: the memory block for codex and agy turns ----

/** A PM with the codex or agy fake runner, on the real settings module in a temp ANVIL_HOME. */
function setup(model) {
  const home = fs.mkdtempSync(path.join(TMP, 'pm-'));
  const bus = new EventEmitter();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model, digestMinutes: 0 } }));
  const ctx = {
    config: {
      home, port: 11999, token: 'testtoken', repoDir: REPO, claudeBin: 'not-used', codexBin: FAKE_CODEX, agyBin: FAKE_AGY,
      opencodeBin: path.join(home, 'no-opencode'), imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024,
    },
    bus,
    store: require('../server/store.js'),
    log: () => {},
    now: () => Date.now(),
  };
  ctx.settings = settingsModule.create(ctx);
  const rec = { entries: [], statuses: [] };
  bus.on('pm.entry', (e) => rec.entries.push(e));
  bus.on('pm.status', (s) => rec.statuses.push(s));
  ctx.unread = unreadModule.create(ctx);
  const pm = pmModule.create(ctx);
  return { home, pm, rec, cleanup() { pm.shutdown(); fs.rmSync(home, { recursive: true, force: true }); } };
}

/** Poll until check() returns a truthy value, or fail after ms. */
async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** The records a fake runner wrote (oldest first). */
function records(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

const isIdle = (pm) => () => pm.status().status === 'idle';

/** Sends one message and waits for the reply and the idle state. */
async function turn(h, text, replyPrefix) {
  h.pm.send(text);
  await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text.startsWith(replyPrefix) && e.text.includes(text)), `the reply to ${text}`);
  await until(isIdle(h.pm), 'idle');
}

test('codex: the memory block leads a new thread, is not sent again while the memory is the same, and comes back when it changes', async () => {
  fs.rmSync(MEM, { recursive: true, force: true });
  fs.rmSync(CODEX_LOG, { force: true });
  fs.rmSync(CODEX_MODE, { force: true });
  memory.save(MEM, { name: 'codex-fact', title: 'Codex fact', description: 'a fact for codex', type: 'project', body: 'the memory block marker' });
  const h = setup(CODEX_MODEL);
  try {
    h.pm.start();
    await turn(h, 'first codex message', 'codex reply');
    const first = records(CODEX_LOG)[0];
    assert.ok(first.message.includes('This is your shared memory.'), 'the first message carries the memory header');
    assert.ok(first.message.includes('- [Codex fact](codex-fact.md) — a fact for codex'), 'the index is in the block');
    assert.ok(first.message.endsWith('\n\nfirst codex message'), 'the user message still ends the text');
    await turn(h, 'second codex message', 'codex reply');
    const second = records(CODEX_LOG)[1];
    assert.equal(second.message.includes('This is your shared memory.'), false, 'an unchanged memory is not sent again');
    assert.equal(second.message, 'second codex message');
    memory.save(MEM, { name: 'codex-fact', title: 'Codex fact', description: 'a changed fact', type: 'project', body: 'changed' });
    await turn(h, 'third codex message', 'codex reply');
    const third = records(CODEX_LOG)[2];
    assert.ok(third.message.includes('a changed fact'), 'a changed memory is sent again');
  } finally {
    h.cleanup();
  }
});

test('agy: the memory block leads a new conversation and is sent again when the memory changes', async () => {
  fs.rmSync(MEM, { recursive: true, force: true });
  fs.rmSync(AGY_LOG, { force: true });
  memory.save(MEM, { name: 'agy-fact', title: 'Agy fact', description: 'a fact for agy', type: 'user', body: 'agy block marker' });
  const h = setup(AGY_MODEL);
  try {
    h.pm.start();
    await turn(h, 'first agy message', 'agy reply');
    const first = records(AGY_LOG)[0];
    assert.ok(first.message.includes('This is your shared memory.'), 'the first agy message carries the memory header');
    assert.ok(first.message.includes('- [Agy fact](agy-fact.md) — a fact for agy'), 'the index is in the agy block');
    await turn(h, 'second agy message', 'agy reply');
    assert.equal(records(AGY_LOG)[1].message.includes('This is your shared memory.'), false, 'an unchanged memory is not sent again on the same conversation');
    memory.save(MEM, { name: 'agy-fact', title: 'Agy fact', description: 'agy changed', type: 'user', body: 'changed' });
    await turn(h, 'third agy message', 'agy reply');
    assert.ok(records(AGY_LOG)[2].message.includes('agy changed'), 'the changed memory goes again');
  } finally {
    h.cleanup();
  }
});
