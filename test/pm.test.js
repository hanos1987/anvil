'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
// Tests for server/pm.js. Drives the real module with the test-only fake claude
// (test/fake/pm-only-claude.js) in a temp ANVIL_HOME. Never touches /var/lib/anvil or the real claude.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const pmModule = require('../server/pm.js');
const promptTemplate = require('../server/prompt-template.js');
const imagesModule = require('../server/images.js');
const filesModule = require('../server/files.js');
const unreadModule = require('../server/unread.js');
const pinsModule = require('../server/pins.js');
const docsModule = require('../server/docs.js');
const presenceModule = require('../server/presence.js');
const settingsModule = require('../server/settings.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-claude.js');
// The prompts are rendered as the PM gets them (the owner's name filled in, the overlays placed; none here, so a fresh install).
const PM_PROMPT = promptTemplate.renderFile(path.join(REPO, 'server', 'prompts', 'pm.md'));
// The computer-use notes are added after the PM prompt when the desktop is on (config.desktopOn, set in this file's config).
const DESKTOP_PM = path.join(REPO, 'server', 'desktop', 'pm.md');
const SYSTEM_PROMPT = fs.existsSync(DESKTOP_PM) ? `${PM_PROMPT}\n\n${promptTemplate.renderFile(DESKTOP_PM)}` : PM_PROMPT;
const ALLOWED = [
  'mcp__anvil', 'mcp__claude_ai_Wrappit', 'Bash(wrappit:*)', 'Bash(git log:*)', 'Bash(git status:*)',
  'Bash(ls:*)', 'Read', 'Glob', 'Grep',
];
// Driving mode notes, added after the system prompt while pm.driving is on.
const DRIVING_PM = promptTemplate.renderFile(path.join(REPO, 'server', 'prompts', 'driving.md'));

/** The store module: the real one if server/store.js exists, else a small inline one. */
function loadStore() {
  const real = path.join(REPO, 'server', 'store.js');
  if (fs.existsSync(real)) return require(real);
  return {
    readJson(file, fallback) {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return fallback;
      }
    },
    writeJson(file, obj) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
      fs.renameSync(tmp, file);
    },
    appendJsonl(file, obj) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(obj)}\n`);
    },
    readJsonlTail(file, n) {
      try {
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        return lines.slice(-n).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
  };
}

/**
 * Build a PM with a minimal ctx: temp home, EventEmitter bus, settings stub, and a recorder
 * for the events the app would see. pmOverrides replaces pm settings fields.
 * withImages adds the image store (ctx.images) and withFiles the file store (ctx.files), as index.js does; the default
 * ctx has neither.
 */
function setup(pmOverrides = {}, withImages = false, withFiles = false, realSettings = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'));
  const bus = new EventEmitter();
  // digestMinutes 0 sends every agent event at once, as the older tests expect. The digest tests set it themselves.
  let settings = { pm: { model: 'claude-sonnet-5-5', autoEvents: true, driving: false, digestMinutes: 0, ...pmOverrides } };
  const logLines = [];
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin: FAKE, repoDir: REPO, desktopOn: true, imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024 },
    bus,
    store: loadStore(),
    settings: {
      get: () => settings,
      update(patch) {
        settings = { ...settings, pm: { ...settings.pm, ...(patch.pm || {}) } };
        bus.emit('settings', settings);
        return settings;
      },
    },
    log: (msg) => logLines.push(msg),
  };
  const rec = { entries: [], statuses: [], partials: [] };
  bus.on('pm.entry', (e) => rec.entries.push(e));
  bus.on('pm.status', (s) => rec.statuses.push(s));
  bus.on('pm.partial', (p) => rec.partials.push(p));
  if (withImages) ctx.images = imagesModule.create(ctx);
  if (withFiles) ctx.files = filesModule.create(ctx);
  ctx.unread = unreadModule.create(ctx);
  ctx.pins = pinsModule.create(ctx);
  // realSettings: the real settings module (server/settings.js) on this home, so a model change clears the saved effort
  // as it does in Anvil. The stub above does a plain merge and never clears anything.
  if (realSettings) {
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ pm: { model: 'claude-sonnet-5-5', digestMinutes: 0, ...pmOverrides } }));
    ctx.settings = settingsModule.create(ctx);
  }
  const pm = pmModule.create(ctx);
  return {
    ctx, bus, home, pm, rec, logLines,
    unread: ctx.unread,
    pins: ctx.pins,
    cleanup() {
      pm.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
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

// Idle and the session id known (the init line has been read). Late-init tests check status directly.
const idle = (s) => () => s.pm.status().status === 'idle' && typeof s.pm.status().sessionId === 'string';
const replies = (s) => s.rec.entries.filter((e) => e.role === 'pm').map((e) => e.text);
const eventTexts = (s) => s.rec.entries.filter((e) => e.role === 'event').map((e) => e.text);
const systemTexts = (s) => s.rec.entries.filter((e) => e.role === 'system').map((e) => e.text);

/** The docs module on a setup's ctx, as index.js wires it: the PM is its ctx.pm, and the seed is off. */
function withDocs(s, opts = {}) {
  // The stub wrappit for any export (none here), so the docs module never reaches the real one.
  s.ctx.config.env = { ANVIL_DOCS_SEED: 'off', ANVIL_WRAPPIT_BIN: path.join(REPO, 'test', 'fake', 'wrappit-stub.js') };
  s.ctx.pm = s.pm;
  s.ctx.docs = docsModule.create(s.ctx, { digestQuietMs: opts.quietMs || 60000, digestMaxMs: 600000 });
  return s.ctx.docs;
}

/** Calls a docs route by method and path, the way the server does (synchronous for the docs module). */
function docCall(docs, method, p, body = {}) {
  const route = docs.routes.find((r) => r.method === method && r.re.test(p));
  return route.fn(route.re.exec(p), body, new URLSearchParams());
}

/** Sends one message and waits until the PM has answered it and is idle again. */
async function sendAndWait(s, text, view = null) {
  const before = replies(s).length;
  s.pm.send(text, 'typed', [], [], view);
  await until(() => replies(s).length === before + 1 && idle(s)(), `reply to ${text}`);
}

/**
 * Every launch of the fake so far: its argv, in order. The fake is still writing the file while a turn runs, so the text after
 * the last newline (a line not whole yet) is left out; the next read takes it.
 */
function launches(s) {
  const file = path.join(s.home, 'pm', 'launches.jsonl');
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.pop();
  return lines.filter(Boolean).map((l) => JSON.parse(l));
}

/** Values that follow a flag, up to the next flag. */
function valuesAfter(argv, flag) {
  const i = argv.indexOf(flag);
  assert.ok(i >= 0, `missing ${flag}`);
  const out = [];
  for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j += 1) out.push(argv[j]);
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('send: the owner\'s entry is role owner whatever the owner name is (a fresh install has none yet)', async (t) => {
  const named = process.env.ANVIL_OWNER_NAME;
  process.env.ANVIL_OWNER_NAME = '';
  t.after(() => { process.env.ANVIL_OWNER_NAME = named; });
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'first idle');
  s.pm.send('hello from a fresh install');
  await until(() => replies(s).length === 1, 'PM reply');
  await until(idle(s), 'idle after reply');
  assert.deepEqual(s.pm.transcript().map((e) => e.role), ['owner', 'pm']);
  assert.equal(s.rec.entries.find((e) => e.text === 'hello from a fresh install').role, 'owner');
});

test('status before start is down; an empty message is refused', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  assert.equal(s.pm.status().status, 'down');
  assert.throws(() => s.pm.send('   '), /empty/);
});

test('send: the owner entry, PM reply, back to idle; transcript and state saved', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'first idle');
  const sid = s.pm.status().sessionId;
  assert.equal(typeof sid, 'string');

  s.pm.send('hello there');
  await until(() => replies(s).length === 1, 'PM reply');
  assert.deepEqual(replies(s), ['PM heard: hello there']);
  await until(idle(s), 'idle after reply');

  const owner = s.rec.entries.find((e) => e.role === 'owner');
  assert.equal(owner.text, 'hello there');
  assert.equal(owner.source, 'typed');
  assert.match(owner.id, /^e-[0-9a-f]{8}$/);
  assert.ok(s.rec.statuses.some((st) => st.status === 'thinking'), 'status went thinking');
  assert.equal(s.pm.status().model, 'claude-sonnet-5-5');
  assert.equal(s.pm.status().queue, 0);

  assert.deepEqual(s.pm.transcript().map((e) => e.role), ['owner', 'pm']);
  const onDisk = fs.readFileSync(path.join(s.home, 'pm', 'transcript.jsonl'), 'utf8').trim().split('\n');
  assert.equal(onDisk.length, 2);
  const state = JSON.parse(fs.readFileSync(path.join(s.home, 'pm', 'state.json'), 'utf8'));
  assert.equal(state.sessionId, sid);
});

test('voice source is kept on the owner entry', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('by voice', 'voice');
  await until(() => replies(s).length === 1, 'reply');
  assert.equal(s.rec.entries.find((e) => e.role === 'owner').source, 'voice');
});

test('argv and mcp.json match SPEC section 1', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  const [argv] = launches(s);
  assert.equal(argv[0], process.execPath);
  for (const flag of ['-p', '--verbose', '--include-partial-messages']) assert.ok(argv.includes(flag), flag);
  assert.deepEqual(valuesAfter(argv, '--input-format'), ['stream-json']);
  assert.deepEqual(valuesAfter(argv, '--output-format'), ['stream-json']);
  assert.deepEqual(valuesAfter(argv, '--model'), ['claude-sonnet-5-5']);
  assert.deepEqual(valuesAfter(argv, '--mcp-config'), [path.join(s.home, 'mcp.json')]);
  assert.deepEqual(valuesAfter(argv, '--permission-mode'), ['default']);
  assert.deepEqual(valuesAfter(argv, '--allowedTools'), ALLOWED);
  assert.deepEqual(valuesAfter(argv, '--disallowedTools'), ['Edit', 'Write', 'NotebookEdit']);
  assert.deepEqual(valuesAfter(argv, '--append-system-prompt'), [SYSTEM_PROMPT]);
  assert.equal(argv.includes('--resume'), false, 'a first start has nothing to resume');

  const mcp = JSON.parse(fs.readFileSync(path.join(s.home, 'mcp.json'), 'utf8'));
  assert.deepEqual(mcp, {
    mcpServers: {
      anvil: {
        command: 'node',
        args: [path.join(REPO, 'bin', 'anvil-mcp')],
        // The PM's own token, never the owner's (see server/pm.js pmToken).
        env: { ANVIL_URL: 'http://127.0.0.1:11999', ANVIL_TOKEN: s.ctx.pmToken, ANVIL_EXTRAS: require('../server/extras').extrasText(s.ctx.config), ANVIL_PM_MEMORY_DIR: require('../server/pm-memory').memoryDir(s.home) },
        // The longest one Anvil tool call may run: 30 minutes, so the secret box's ten-minute wait is not cut short.
        timeout: 30 * 60 * 1000,
      },
    },
  });
  assert.notEqual(s.ctx.pmToken, 'testtoken');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.home, 'mcp.json')).mode & 0o777, 0o600);
});

test('queue: three messages sent while busy are answered in order', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('SLOW a');
  s.pm.send('b');
  s.pm.send('c');
  assert.equal(s.pm.status().queue, 2);
  await until(() => replies(s).length === 3, 'three replies');
  await until(idle(s), 'idle');
  assert.deepEqual(replies(s), ['PM heard: SLOW a', 'PM heard: b', 'PM heard: c']);
  assert.ok(s.rec.statuses.some((st) => st.queue === 2), 'queue count was reported');
});

test('events queued while busy are merged into one message', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('SLOW x');
  s.pm.injectEvent('[Anvil event] one');
  s.pm.injectEvent('[Anvil event] two');
  s.pm.injectEvent('[Anvil event] three');
  assert.equal(s.pm.status().queue, 1, 'three events are one queued item');
  assert.equal(eventTexts(s).length, 3, 'each event is still in the transcript');

  await until(() => replies(s).length === 2, 'two replies');
  await until(idle(s), 'idle');
  assert.deepEqual(replies(s), [
    'PM heard: SLOW x',
    'PM heard: [Anvil event] one\n\n[Anvil event] two\n\n[Anvil event] three',
  ]);
});

test('an event is not merged into a message from the owner queued before it', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('SLOW x');
  s.pm.send('from owner');
  s.pm.injectEvent('[Anvil event] late');
  assert.equal(s.pm.status().queue, 2);
  await until(() => replies(s).length === 3, 'three replies');
  assert.deepEqual(replies(s).slice(1), ['PM heard: from owner', 'PM heard: [Anvil event] late']);
});

test('[quiet] is stripped, marked, and the entry still goes out', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('QUIET hi');
  await until(() => replies(s).length === 1, 'reply');
  const pmEntry = s.rec.entries.find((e) => e.role === 'pm');
  assert.equal(pmEntry.text, 'PM heard: QUIET hi');
  assert.equal(pmEntry.quiet, true);
  s.pm.send('normal');
  await until(() => replies(s).length === 2, 'second reply');
  const normal = s.rec.entries.filter((e) => e.role === 'pm')[1];
  assert.equal('quiet' in normal, false);
});

test('partial text streams to pm.partial and is cleared when the message lands', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('hello world');
  const full = 'PM heard: hello world';
  await until(() => replies(s).length === 1, 'reply');
  const seen = s.rec.partials.filter((p) => p.text !== '');
  const half = full.slice(0, Math.ceil(full.length / 2));
  assert.deepEqual(seen.map((p) => p.text), [half, full]);
  assert.equal(new Set(seen.map((p) => p.turnId)).size, 1, 'one turn id for the whole message');
  assert.equal(s.rec.partials[s.rec.partials.length - 1].text, '');
});

test('pm.partial carries the chat of its turn: the doc the owner is in, or null for the PM tab', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.ctx.docs = { hasDoc: (id) => id === 'doc-aaaaaaaaaaaa' };
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('from a doc', 'typed', [], [], { kind: 'doc', docId: 'doc-aaaaaaaaaaaa' });
  await until(() => replies(s).length === 1, 'reply from the doc');
  s.pm.send('from the tab');
  await until(() => replies(s).length === 2, 'reply from the tab');
  const docTurn = s.rec.partials.find((p) => p.docId);
  assert.equal(docTurn.docId, 'doc-aaaaaaaaaaaa');
  const tabTurn = s.rec.partials.filter((p) => p.turnId !== docTurn.turnId);
  assert.ok(tabTurn.length > 0, 'the second message streamed too');
  assert.ok(tabTurn.every((p) => p.docId === null), 'the PM-tab turn carries null');
});

test('tool calls become tool entries with a short summary', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('TOOL look');
  await until(() => replies(s).length === 1, 'reply');
  const tool = s.rec.entries.find((e) => e.role === 'tool');
  assert.equal(tool.tool.name, 'mcp__anvil__list_projects');
  assert.deepEqual(tool.tool.input, {});
  assert.equal(tool.text, 'list_projects');
  assert.deepEqual(replies(s), ['PM heard: TOOL look']);
});

test('CRASH: status goes down, then restarts with --resume of the saved session', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const sid = s.pm.status().sessionId;

  s.pm.send('CRASH');
  await until(() => systemTexts(s).some((x) => /stopped unexpectedly/.test(x)), 'crash note');
  assert.equal(s.pm.status().status, 'down');
  await until(() => launches(s).length === 2, 'second launch');
  await until(idle(s), 'restart');
  assert.equal(s.pm.status().sessionId, sid, 'same conversation after restart');

  const all = launches(s);
  assert.equal(all.length, 2, 'the crashing message was not sent again');
  assert.deepEqual(valuesAfter(all[1], '--resume'), [sid]);

  s.pm.send('after crash');
  await until(() => replies(s).includes('PM heard: after crash'), 'reply after restart');
});

test('gives up after 5 automatic restarts until restart() is called', { timeout: 60000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  for (let i = 1; i <= 5; i += 1) {
    s.pm.send('CRASH');
    await until(() => s.pm.status().status === 'down', `down after crash ${i}`);
    await until(idle(s), `restart after crash ${i}`);
  }
  s.pm.send('CRASH');
  await until(() => s.pm.status().status === 'down', 'down after crash 6');
  await until(() => systemTexts(s).some((x) => /stays down/.test(x)), 'stays-down note');
  await sleep(2600);
  assert.equal(s.pm.status().status, 'down', 'no restart after the limit');
  assert.equal(launches(s).length, 6);

  s.pm.restart();
  await until(idle(s), 'idle after restart()');
  s.pm.send('back');
  await until(() => replies(s).includes('PM heard: back'), 'reply after restart()');
});

test('stop(): drops the queue, notes the cut-off turn, resumes the same conversation', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const sid = s.pm.status().sessionId;

  s.pm.send('SLOW long');
  s.pm.send('queued one');
  assert.equal(s.pm.status().queue, 1);
  s.pm.stop();
  assert.equal(s.pm.status().queue, 0);
  assert.ok(systemTexts(s).includes('Stopped.'));

  await until(idle(s), 'idle after stop');
  assert.equal(s.pm.status().sessionId, sid);
  s.pm.send('after stop');
  await until(() => replies(s).includes('PM heard: after stop'), 'reply after stop');
  assert.equal(replies(s).includes('PM heard: SLOW long'), false);
  assert.equal(replies(s).includes('PM heard: queued one'), false);
  assert.deepEqual(valuesAfter(launches(s)[launches(s).length - 1], '--resume'), [sid]);
});

test('newConversation(): forgets the session and starts fresh', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const old = s.pm.status().sessionId;

  s.pm.newConversation();
  assert.ok(systemTexts(s).includes('New conversation.'));
  await until(() => idle(s)() && s.pm.status().sessionId && s.pm.status().sessionId !== old, 'fresh session');
  const fresh = s.pm.status().sessionId;
  const state = JSON.parse(fs.readFileSync(path.join(s.home, 'pm', 'state.json'), 'utf8'));
  assert.equal(state.sessionId, fresh);

  const last = launches(s)[launches(s).length - 1];
  assert.equal(last.includes('--resume'), false, 'the fresh start does not resume');
});

test('changing pm.model restarts with --resume and the new --model', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const sid = s.pm.status().sessionId;

  s.ctx.settings.update({ pm: { model: 'claude-opus-5-5' } });
  await until(() => launches(s).length === 2 && idle(s)(), 'restarted');
  const [, second] = launches(s);
  assert.deepEqual(valuesAfter(second, '--model'), ['claude-opus-5-5']);
  assert.deepEqual(valuesAfter(second, '--resume'), [sid]);
  assert.equal(s.pm.status().model, 'claude-opus-5-5');
  await until(() => systemTexts(s).includes('Switched to claude-opus-5-5.'), 'the switch note');
});

test('an unchanged model in settings does not restart the PM', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.ctx.settings.update({ pm: { model: 'claude-sonnet-5-5' } });
  await sleep(100);
  assert.equal(launches(s).length, 1);
});

test('a model change during a turn waits for that reply, then relaunches with --resume and the new --model', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const sid = s.pm.status().sessionId;

  s.pm.send('SLOW finish this first');
  await until(() => s.pm.status().status === 'thinking', 'thinking');
  s.ctx.settings.update({ pm: { model: 'claude-opus-5-5' } });
  assert.equal(launches(s).length, 1, 'no restart while the turn is in flight');

  await until(() => replies(s).includes('PM heard: SLOW finish this first'), 'the turn completes');
  await until(() => launches(s).length === 2 && idle(s)(), 'relaunched after the turn');
  const [first, second] = launches(s);
  assert.deepEqual(valuesAfter(first, '--model'), ['claude-sonnet-5-5']);
  assert.deepEqual(valuesAfter(second, '--model'), ['claude-opus-5-5']);
  assert.deepEqual(valuesAfter(second, '--resume'), [sid]);
  await until(() => systemTexts(s).includes('Switched to claude-opus-5-5.'), 'the switch note');
  assert.equal(s.pm.status().model, 'claude-opus-5-5');
});

test('a message queued during the switch is still answered, on the new model', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('SLOW first');
  await until(() => s.pm.status().status === 'thinking', 'thinking');
  s.ctx.settings.update({ pm: { model: 'claude-haiku-5-5' } });
  s.pm.send('second after the switch');
  await until(() => replies(s).includes('PM heard: second after the switch'), 'second reply');
  const [, second] = launches(s);
  assert.deepEqual(valuesAfter(second, '--model'), ['claude-haiku-5-5']);
  assert.equal(replies(s).indexOf('PM heard: SLOW first') < replies(s).indexOf('PM heard: second after the switch'), true);
});

test('changing the model back during a turn cancels the switch: no relaunch', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('SLOW keep going');
  await until(() => s.pm.status().status === 'thinking', 'thinking');
  s.ctx.settings.update({ pm: { model: 'claude-opus-5-5' } });
  s.ctx.settings.update({ pm: { model: 'claude-sonnet-5-5' } });
  await until(() => replies(s).includes('PM heard: SLOW keep going'), 'the turn completes');
  await sleep(200);
  assert.equal(launches(s).length, 1);
  assert.deepEqual(systemTexts(s).filter((x) => x.startsWith('Switched')), []);
});

test('driving mode on while idle: relaunches with --resume and the driving notes, and says so', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const sid = s.pm.status().sessionId;

  s.ctx.settings.update({ pm: { driving: true } });
  await until(() => launches(s).length === 2 && idle(s)(), 'relaunched for driving mode');
  const [first, second] = launches(s);
  assert.equal(valuesAfter(first, '--append-system-prompt')[0], SYSTEM_PROMPT, 'the first launch has no driving notes');
  assert.equal(valuesAfter(second, '--append-system-prompt')[0], `${SYSTEM_PROMPT}\n\n${DRIVING_PM}`);
  assert.deepEqual(valuesAfter(second, '--resume'), [sid]);
  assert.deepEqual(valuesAfter(second, '--model'), ['claude-sonnet-5-5'], 'the model is unchanged');
  await until(() => systemTexts(s).includes('Driving mode on.'), 'the driving note');
  assert.equal(systemTexts(s).includes('Switched to claude-sonnet-5-5.'), false, 'no model switch note');

  s.ctx.settings.update({ pm: { driving: false } });
  await until(() => launches(s).length === 3 && idle(s)(), 'relaunched without driving mode');
  const third = launches(s)[2];
  assert.equal(valuesAfter(third, '--append-system-prompt')[0], SYSTEM_PROMPT);
  assert.deepEqual(valuesAfter(third, '--resume'), [sid]);
  await until(() => systemTexts(s).includes('Driving mode off.'), 'the off note');
});

test('driving mode changed during a turn waits for that reply, then relaunches with the driving notes', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const sid = s.pm.status().sessionId;

  s.pm.send('SLOW finish this before driving');
  await until(() => s.pm.status().status === 'thinking', 'thinking');
  s.ctx.settings.update({ pm: { driving: true } });
  assert.equal(launches(s).length, 1, 'no restart while the turn is in flight');

  await until(() => replies(s).includes('PM heard: SLOW finish this before driving'), 'the turn completes');
  await until(() => launches(s).length === 2 && idle(s)(), 'relaunched after the turn');
  const [first, second] = launches(s);
  assert.equal(valuesAfter(first, '--append-system-prompt')[0], SYSTEM_PROMPT);
  assert.equal(valuesAfter(second, '--append-system-prompt')[0], `${SYSTEM_PROMPT}\n\n${DRIVING_PM}`);
  assert.deepEqual(valuesAfter(second, '--resume'), [sid]);
  await until(() => systemTexts(s).includes('Driving mode on.'), 'the driving note');
});

test('agent.event becomes an injected event with the exact SPEC text', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.bus.emit('agent.event', {
    kind: 'finished',
    agent: { id: 'a-123abc', name: 'anvil-1', projectName: 'anvil', mode: 'headed' },
    text: 'Tests pass.',
  });
  const expected = '[Anvil event] Agent "anvil-1" (a-123abc, project anvil, headed) finished its turn.\nTests pass.';
  assert.deepEqual(eventTexts(s), [expected]);
  await until(() => replies(s).length === 1, 'PM reply to the event');
  assert.deepEqual(replies(s), [`PM heard: ${expected}`]);
});

test('only an available PM taking the permission event acknowledges it', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const ask = () => {
    let accepted = false;
    const agent = { id: 'a-9', name: 'site-2', projectName: 'site', mode: 'headed' };
    s.bus.emit('agent.event', { kind: 'attention', agent, text: 'May I run the build?' }, () => { accepted = true; });
    return accepted;
  };
  assert.equal(ask(), false, 'the main PM is down');
  s.pm.start();
  await until(idle(s), 'idle');
  assert.equal(ask(), true);
  assert.equal(ask(), true, 'a busy PM queues the next request');
});

test('the other agent event kinds use their own wording', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const agent = { id: 'a-9', name: 'site-2', projectName: 'site', mode: 'headless' };
  const cases = [
    ['attention', 'needs permission', 'Claude needs your permission to use Bash'],
    ['exited', 'exited', ''],
    ['error', 'failed', 'boom'],
  ];
  for (const [kind, verb, text] of cases) {
    s.bus.emit('agent.event', { kind, agent, text });
    const last = eventTexts(s)[eventTexts(s).length - 1];
    assert.equal(last, `[Anvil event] Agent "site-2" (a-9, project site, headless) ${verb}.\n${text}`);
  }
  await until(idle(s), 'idle');
});

test('autoEvents off: agent events are not injected', async (t) => {
  const s = setup({ autoEvents: false });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.bus.emit('agent.event', {
    kind: 'finished',
    agent: { id: 'a-1', name: 'x-1', projectName: 'x', mode: 'headed' },
    text: 'done',
  });
  s.pm.send('marker');
  await until(() => replies(s).includes('PM heard: marker'), 'marker reply');
  assert.deepEqual(eventTexts(s), []);
  assert.equal(replies(s).length, 1);
});

test('injectEvent() is the raw entry point and works without autoEvents', async (t) => {
  const s = setup({ autoEvents: false });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.injectEvent('[Anvil event] direct');
  assert.deepEqual(eventTexts(s), ['[Anvil event] direct']);
  await until(() => replies(s).length === 1, 'reply');
});

test('digest: routine check-ins are held, then arrive as one message with only the latest from each agent', async (t) => {
  // 0.02 minutes is 1.2 seconds.
  const s = setup({ digestMinutes: 0.02 });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const agent = { id: 'a-123abc', name: 'anvil-1', projectName: 'anvil', mode: 'headed' };
  s.bus.emit('agent.event', { kind: 'finished', agent, text: 'Still waiting on the coder.' });
  s.bus.emit('agent.event', { kind: 'finished', agent, text: 'Checked the build; nothing new.' });
  assert.deepEqual(eventTexts(s), [], 'nothing is sent at once');

  await until(() => replies(s).length === 1, 'digest reply');
  assert.equal(eventTexts(s).length, 1, 'one message for both check-ins');
  assert.match(eventTexts(s)[0], new RegExp('^\\[Anvil digest\\] 1 routine update since \\d\\d:\\d\\d '
    + '\\(read_agent for detail\\):\\n'
    + '- anvil-1 \\(a-123abc, anvil\\): Checked the build; nothing new\\.$'));
  assert.equal(replies(s)[0], `PM heard: ${eventTexts(s)[0]}`);
  await until(idle(s), 'idle');
});

test('digest: a permission request goes straight to the PM, with the held digest after it in the same message', async (t) => {
  const s = setup({ digestMinutes: 0.02 });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const coder = { id: 'a-123abc', name: 'anvil-1', projectName: 'anvil', mode: 'headed' };
  const tester = { id: 'b-2', name: 'tester-2', projectName: 'anvil', mode: 'headed' };
  s.bus.emit('agent.event', { kind: 'finished', agent: tester, text: 'Kicked off the build.' });
  s.bus.emit('agent.event', { kind: 'attention', agent: coder, text: 'Claude needs your permission to use Bash' });

  assert.equal(eventTexts(s).length, 1, 'the permission request is sent at once');
  const msg = eventTexts(s)[0];
  assert.ok(msg.startsWith('[Anvil event] Agent "anvil-1" (a-123abc, project anvil, headed) needs permission.\n'
    + 'Claude needs your permission to use Bash\n\n[Anvil digest] 1 routine update since '), msg);
  assert.ok(msg.endsWith('- tester-2 (b-2, anvil): Kicked off the build.'), msg);
  await until(() => replies(s).length === 1, 'reply');
  assert.equal(replies(s)[0], `PM heard: ${msg}`);
  await until(idle(s), 'idle');
});

test('digest: with autoEvents off, check-ins are not held or sent at all', async (t) => {
  const s = setup({ autoEvents: false, digestMinutes: 0.02 });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const agent = { id: 'a-1', name: 'x-1', projectName: 'x', mode: 'headed' };
  s.bus.emit('agent.event', { kind: 'finished', agent, text: 'Still waiting on the coder.' });
  s.bus.emit('agent.event', { kind: 'attention', agent, text: 'Needs permission' });
  await sleep(1500);
  assert.deepEqual(eventTexts(s), []);
  assert.equal(replies(s).length, 0);
});

test('digest: turning autoEvents off drops the held check-ins, so nothing arrives later', async (t) => {
  const s = setup({ digestMinutes: 0.02 });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const agent = { id: 'a-1', name: 'x-1', projectName: 'x', mode: 'headed' };
  s.bus.emit('agent.event', { kind: 'finished', agent, text: 'Still waiting on the coder.' });
  s.ctx.settings.update({ pm: { autoEvents: false } });
  await sleep(1500);
  assert.deepEqual(eventTexts(s), []);
  assert.equal(replies(s).length, 0);
});

test('late init (real CLI): idle as soon as the process spawns, before any message', { timeout: 15000 }, async (t) => {
  const s = setup();
  const before = process.env.FAKE_PM_LATE_INIT;
  process.env.FAKE_PM_LATE_INIT = '1';
  t.after(() => {
    if (before === undefined) delete process.env.FAKE_PM_LATE_INIT;
    else process.env.FAKE_PM_LATE_INIT = before;
    s.cleanup();
  });
  s.pm.start();
  await until(() => s.pm.status().status === 'idle', 'idle with no message sent');
  assert.equal(s.pm.status().queue, 0);
  assert.equal(s.pm.status().sessionId, null, 'no init line yet, so no session id yet');
  assert.equal(replies(s).length, 0);

  s.pm.send('first words');
  await until(() => replies(s).length === 1, 'reply to the first message');
  await until(idle(s), 'idle again');
  const sid = s.pm.status().sessionId;
  assert.equal(typeof sid, 'string', 'init arrived with the first message and saved the session');
  const state = JSON.parse(fs.readFileSync(path.join(s.home, 'pm', 'state.json'), 'utf8'));
  assert.equal(state.sessionId, sid);
});

test('ANVIL_URL follows config.url, read when the PM starts (port 0 servers)', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.ctx.config.url = 'http://127.0.0.1:53421';
  s.pm.start();
  await until(idle(s), 'idle');
  const mcp = JSON.parse(fs.readFileSync(path.join(s.home, 'mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.anvil.env.ANVIL_URL, 'http://127.0.0.1:53421');
});

test('ANVIL_URL falls back to the configured port when config.url is not set', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const mcp = JSON.parse(fs.readFileSync(path.join(s.home, 'mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.anvil.env.ANVIL_URL, 'http://127.0.0.1:11999');
});

// Small fake pictures: the right signature, then filler. The image store checks only the signature and the size.
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const fakePng = () => Buffer.concat([PNG_SIG, Buffer.alloc(120, 3)]);
const fakeJpeg = () => Buffer.concat([JPEG_SIG, Buffer.alloc(120, 4)]);

/** Every user line the fake claude was sent so far, parsed. Each line is one message to the PM. */
function stdinLines(s) {
  const file = path.join(s.home, 'pm', 'stdin.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).message.content);
}

test('images: the PM gets one image block per image, then one text block with the saved paths', async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  const png = fakePng();
  const jpeg = fakeJpeg();
  const id1 = s.ctx.images.save({ type: 'image/png', data: png.toString('base64') }).id;
  const id2 = s.ctx.images.save({ type: 'image/jpeg', data: jpeg.toString('base64') }).id;
  s.pm.send('what is this', 'typed', [id1, id2]);
  await until(() => replies(s).length === 1, 'reply');

  const content = stdinLines(s).pop();
  assert.deepEqual(content.map((b) => b.type), ['image', 'image', 'text']);
  assert.deepEqual(content[0], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } });
  assert.deepEqual(content[1], { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } });
  const p1 = path.join(s.home, 'images', `${id1}.png`);
  const p2 = path.join(s.home, 'images', `${id2}.jpg`);
  assert.equal(
    content[2].text,
    `what is this\n\n[Sam attached 2 images. Saved copies, if you need to look again or hand one to an agent: ${p1}, ${p2}]`,
  );

  const owner = s.rec.entries.find((e) => e.role === 'owner');
  assert.equal(owner.text, 'what is this');
  assert.deepEqual(owner.images, [{ id: id1, type: 'image/png' }, { id: id2, type: 'image/jpeg' }]);
  assert.match(replies(s)[0], / \[2 images\]$/);
});

test('images only: no text is needed, and the note says the owner sent the image with no message', async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const id = s.ctx.images.save({ type: 'image/png', data: fakePng().toString('base64') }).id;
  s.pm.send('', 'typed', [id]);
  await until(() => replies(s).length === 1, 'reply');
  const content = stdinLines(s).pop();
  assert.deepEqual(content.map((b) => b.type), ['image', 'text']);
  assert.equal(content[1].text, `[Sam sent 1 image with no message. Saved copy, if you need to look again or hand one to an agent: ${path.join(s.home, 'images', `${id}.png`)}]`);
  assert.equal(s.rec.entries.find((e) => e.role === 'owner').text, '');
});

test('a plain message is still sent as a plain string, and its entry has no images key', async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('just words');
  await until(() => replies(s).length === 1, 'reply');
  assert.equal(stdinLines(s).pop(), 'just words');
  assert.equal('images' in s.rec.entries.find((e) => e.role === 'owner'), false);
});

test('an image that is gone from disk is left out, and the note says so', async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const gone = s.ctx.images.save({ type: 'image/png', data: fakePng().toString('base64') }).id;
  const kept = s.ctx.images.save({ type: 'image/jpeg', data: fakeJpeg().toString('base64') }).id;
  fs.rmSync(path.join(s.home, 'images', `${gone}.png`));
  s.pm.send('hi', 'typed', [gone, kept]);
  await until(() => replies(s).length === 1, 'reply');
  const content = stdinLines(s).pop();
  assert.deepEqual(content.map((b) => b.type), ['image', 'text']);
  assert.equal(content[1].text, `hi\n\n[Sam attached 1 image. Saved copy, if you need to look again or hand one to an agent: ${path.join(s.home, 'images', `${kept}.jpg`)}. One image was no longer on disk, so not sent.]`);
  assert.deepEqual(s.rec.entries.find((e) => e.role === 'owner').images, [{ id: kept, type: 'image/jpeg' }]);
});

test('no text and every image gone: refused with 400, nothing is queued', async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const id = s.ctx.images.save({ type: 'image/png', data: fakePng().toString('base64') }).id;
  fs.rmSync(path.join(s.home, 'images', `${id}.png`));
  assert.throws(() => s.pm.send('', 'typed', [id]), { status: 400 });
  assert.equal(s.rec.entries.filter((e) => e.role === 'owner').length, 0);
  assert.throws(() => s.pm.send('   '), /empty/);
});

test('without ctx.images, a message with image ids still goes out; the missing images are noted', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('no store here', 'typed', ['img-000000000000']);
  await until(() => replies(s).length === 1, 'reply');
  assert.equal(stdinLines(s).pop(), 'no store here\n\n[Sam tried to attach an image, but the saved copy was gone, so none were sent.]');
  assert.equal('images' in s.rec.entries.find((e) => e.role === 'owner'), false);
});

test('showImage: the picture is stored, a PM entry with its caption and image is added, and nothing goes to the PM', async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const src = path.join(s.home, 'shot.png');
  fs.writeFileSync(src, fakePng());
  const saved = await s.pm.showImage(src, '  The login form  ');
  const entry = s.rec.entries.find((e) => e.role === 'pm' && e.shown);
  assert.equal(entry.text, 'The login form');
  assert.deepEqual(entry.images, [{ id: saved.id, type: 'image/png' }]);
  assert.equal(stdinLines(s).length, 0, 'the PM was not sent a message');
  assert.equal(s.rec.entries.filter((e) => e.role === 'pm' && !e.shown).length, 0, 'no PM reply was made');
});

/** Stores a finished file through the file store, the way the app's upload does. Returns its id. */
function storeFile(s, name, body, type = 'application/json') {
  const started = s.ctx.files.start({ name, type, size: body.length });
  for (let off = 0; off < body.length; off += 512 * 1024) {
    s.ctx.files.chunk(started.id, off, body.subarray(off, off + 512 * 1024).toString('base64'));
  }
  return started.id;
}

test('files: the PM gets a note with the saved path, name, size and type, and never the contents', async (t) => {
  const s = setup({}, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const body = Buffer.from('{"private_key":"SECRET-KEY-MARKER"}');
  const id = storeFile(s, 'service-account.json', body);
  s.pm.send('set this up', 'typed', [], [id]);
  await until(() => replies(s).length === 1, 'reply');
  const p = path.join(s.home, 'files', id, 'service-account.json');
  assert.equal(
    stdinLines(s).pop(),
    `set this up\n\n[Sam attached a file: service-account.json (${body.length} B, application/json), saved at ${p}. Only the path is here, not the contents. If it holds secrets such as keys or tokens, don't read them out or paste them into replies; use the file by its path.]`,
  );
  assert.deepEqual(s.rec.entries.find((e) => e.role === 'owner').files, [{ id, name: 'service-account.json', type: 'application/json', bytes: body.length }]);
});

test('files: the marker in a file never reaches claude or the transcript, with or without text', async (t) => {
  const s = setup({}, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const body = Buffer.from('{"private_key":"SECRET-KEY-MARKER"}');
  const id = storeFile(s, 'service-account.json', body);
  s.pm.send('with words', 'typed', [], [id]);
  await until(() => replies(s).length === 1, 'first reply');
  s.pm.send('', 'typed', [], [id]);
  await until(() => replies(s).length === 2, 'second reply');

  assert.ok(fs.readFileSync(path.join(s.home, 'files', id, 'service-account.json')).includes('SECRET-KEY-MARKER'), 'the file itself holds the marker');
  const sent = fs.readFileSync(path.join(s.home, 'pm', 'stdin.jsonl'), 'utf8');
  assert.equal(sent.includes('SECRET-KEY-MARKER'), false, 'claude never received the contents');
  assert.ok(stdinLines(s).every((line) => line.includes(path.join(s.home, 'files', id, 'service-account.json'))), 'claude got the path');
  const transcript = fs.readFileSync(path.join(s.home, 'pm', 'transcript.jsonl'), 'utf8');
  assert.equal(transcript.includes('SECRET-KEY-MARKER'), false, 'the transcript never holds the contents');
  assert.equal(stdinLines(s).pop(), `[Sam sent a file with no message: service-account.json (${body.length} B, application/json), saved at ${path.join(s.home, 'files', id, 'service-account.json')}. Only the path is here, not the contents. If it holds secrets such as keys or tokens, don't read them out or paste them into replies; use the file by its path.]`);
});

test('files: no text is a note that says the owner sent a file with no message; several files are listed in one line', async (t) => {
  const s = setup({}, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const a = storeFile(s, 'a.json', Buffer.from('{}'));
  const b = storeFile(s, 'notes.txt', Buffer.from('hello there'), 'text/plain');
  const c = storeFile(s, 'report.pdf', Buffer.alloc(3 * 1024 * 1024 + 512), 'application/pdf');
  s.pm.send('', 'typed', [], [a, b, c]);
  await until(() => replies(s).length === 1, 'reply');
  const pa = path.join(s.home, 'files', a, 'a.json');
  const pb = path.join(s.home, 'files', b, 'notes.txt');
  const pc = path.join(s.home, 'files', c, 'report.pdf');
  assert.equal(
    stdinLines(s).pop(),
    `[Sam sent 3 files with no message: a.json (2 B, application/json), saved at ${pa}; notes.txt (11 B, text/plain), saved at ${pb}; report.pdf (3.0 MB, application/pdf), saved at ${pc}. Only the paths are here, not the contents. If they hold secrets such as keys or tokens, don't read them out or paste them into replies; use the files by their paths.]`,
  );
  assert.deepEqual(s.rec.entries.find((e) => e.role === 'owner').files.map((f) => f.id), [a, b, c]);
});

test('files: a file gone from disk is left out and the note says so; files only gone are refused with 400', async (t) => {
  const s = setup({}, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const gone = storeFile(s, 'gone.log', Buffer.from('old'), 'text/plain');
  const kept = storeFile(s, 'kept.log', Buffer.from('new'), 'text/plain');
  fs.rmSync(path.join(s.home, 'files', gone, 'gone.log'));
  assert.equal(s.ctx.files.has(gone), false, 'a file that is gone is not stored any more');
  s.pm.send('hi', 'typed', [], [gone, kept]);
  await until(() => replies(s).length === 1, 'reply');
  assert.equal(
    stdinLines(s).pop(),
    `hi\n\n[Sam attached a file: kept.log (3 B, text/plain), saved at ${path.join(s.home, 'files', kept, 'kept.log')}. Only the path is here, not the contents. If it holds secrets such as keys or tokens, don't read them out or paste them into replies; use the file by its path. One file was no longer on disk, so not sent.]`,
  );
  assert.deepEqual(s.rec.entries.find((e) => e.role === 'owner').files, [{ id: kept, name: 'kept.log', type: 'text/plain', bytes: 3 }]);

  s.pm.send('only missing', 'typed', [], ['file-000000000000']);
  await until(() => replies(s).length === 2, 'second reply');
  assert.equal(stdinLines(s).pop(), 'only missing\n\n[Sam tried to attach a file, but the saved copy was gone, so none were sent.]');
  assert.equal('files' in s.rec.entries.filter((e) => e.role === 'owner')[1], false, 'no files key when none were sent');
  assert.throws(() => s.pm.send('', 'typed', [], ['file-000000000000']), { status: 400, message: 'the attached files are gone' });
  assert.equal(s.rec.entries.filter((e) => e.role === 'owner').length, 2, 'the refused message is not queued');
});

test('files and images together: the image note comes first, then the file note, each after a blank line', async (t) => {
  const s = setup({}, true, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const img = s.ctx.images.save({ type: 'image/png', data: fakePng().toString('base64') }).id;
  const file = storeFile(s, 'config.toml', Buffer.from('a = 1'), 'text/plain');
  s.pm.send('both', 'typed', [img], [file]);
  await until(() => replies(s).length === 1, 'reply');
  const content = stdinLines(s).pop();
  assert.deepEqual(content.map((b) => b.type), ['image', 'text']);
  const text = content[1].text;
  const [first, second, ...rest] = text.split('\n\n');
  assert.equal(first, 'both');
  assert.match(second, /^\[Sam attached 1 image\. Saved copy/);
  assert.match(rest.join('\n\n'), /^\[Sam attached a file: config\.toml \(5 B, text\/plain\), saved at /);
  assert.equal(rest.length, 1);
});

test('sendFile: the file is copied in from pm, a PM entry with its caption and file is added, and nothing goes to the PM', async (t) => {
  const s = setup({}, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const src = path.join(s.home, 'build.log');
  fs.writeFileSync(src, 'all green\n');
  const saved = await s.pm.sendFile(src, '  Build log  ');
  assert.deepEqual(saved, { id: saved.id, name: 'build.log', type: 'text/plain', bytes: 10 });
  const entry = s.rec.entries.find((e) => e.role === 'pm' && e.shown);
  assert.equal(entry.text, 'Build log');
  assert.deepEqual(entry.files, [{ id: saved.id, name: 'build.log', type: 'text/plain', bytes: 10 }]);
  assert.equal(s.ctx.files.meta(saved.id).from, 'pm');
  assert.equal(stdinLines(s).length, 0, 'the PM was not sent a message');
  assert.equal(s.rec.entries.filter((e) => e.role === 'pm' && !e.shown).length, 0, 'no PM reply was made');
  assert.equal((await s.pm.sendFile(src)).bytes, 10, 'a caption is optional');
});

test('sendFile: bad paths are refused with the file errors; without a file store it says so', async (t) => {
  const s = setup({}, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  await assert.rejects(s.pm.sendFile('build.log'), { status: 400, message: 'path must be an absolute path' });
  await assert.rejects(s.pm.sendFile(path.join(s.home, 'none.log')), { status: 404, message: 'no such file' });
  assert.equal(s.rec.entries.filter((e) => e.shown).length, 0, 'nothing was shown');

  const bare = setup();
  t.after(() => bare.cleanup());
  await assert.rejects(bare.pm.sendFile('/tmp/x'), { status: 500, message: 'files are not available' });
});

// A stand-in claude that answers every message with a computer-use tool call (with a password in its input), a normal
// tool call and a reply.
const DESKTOP_CLAUDE = `#!${process.execPath}
'use strict';
const readline = require('readline');
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
out({ type: 'system', subtype: 'init', session_id: 'desk-1' });
readline.createInterface({ input: process.stdin }).on('line', () => {
  out({ type: 'assistant', message: { role: 'assistant', content: [
    { type: 'tool_use', id: 't1', name: 'mcp__anvil__desktop_type', input: { text: 'hunter2', password: true } },
    { type: 'tool_use', id: 't2', name: 'mcp__anvil__list_projects', input: {} },
  ] } });
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'desk-1' });
});
`;

test('computer-use tool calls are not listed in the transcript; desktopNote adds a desktop line', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const wrapper = path.join(s.home, 'desktop-claude.js');
  fs.writeFileSync(wrapper, DESKTOP_CLAUDE, { mode: 0o755 });
  s.ctx.config.claudeBin = wrapper;
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.desktopNote('Pressed ctrl+l.');
  s.pm.send('go');
  await until(() => replies(s).length === 1, 'reply');
  const toolNames = s.pm.transcript().filter((e) => e.role === 'tool').map((e) => e.tool.name);
  assert.deepEqual(toolNames, ['desktop', 'mcp__anvil__list_projects']);
  const desk = s.pm.transcript().find((e) => e.role === 'tool' && e.tool.name === 'desktop');
  assert.equal(desk.text, 'desktop: Pressed ctrl+l.');
  assert.equal(JSON.stringify(s.pm.transcript()).includes('hunter2'), false, 'a typed password never reaches the transcript');
});

// The car note as server/pm.js writes it. It goes after the owner's text, to claude only.
const CAR_NOTE = '[Sam sent this from the car through Android Auto, and the car reads your reply aloud. Answer in one to three short spoken sentences: no markdown, lists, code, paths or links. If the job needs longer work, say in one sentence what you\'re starting and report back the same short way.]';

test('source car: claude gets the car note after the text; the transcript keeps only what the owner said', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('what is on the board', 'car');
  await until(() => replies(s).length === 1, 'reply');
  assert.equal(stdinLines(s).pop(), `what is on the board\n\n${CAR_NOTE}`);
  const owner = s.rec.entries.find((e) => e.role === 'owner');
  assert.equal(owner.text, 'what is on the board');
  assert.equal(owner.source, 'car');
  assert.equal(s.pm.transcript().find((e) => e.role === 'owner').text, 'what is on the board');
});

test('source typed: claude gets the text alone, with no car note', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('what is on the board', 'typed');
  await until(() => replies(s).length === 1, 'reply');
  assert.equal(stdinLines(s).pop(), 'what is on the board');
  assert.equal(s.rec.entries.find((e) => e.role === 'owner').source, 'typed');
});

// The view note (the tab the owner had open) as server/pm.js writes it. It goes after the owner's text, to claude only.
/** Sends each message with its view, waits for every reply, and returns what the PM got on its stdin, in order. */
async function sendWithViews(s, items) {
  const base = replies(s).length;
  for (const [text, view] of items) s.pm.send(text, 'typed', [], [], view);
  await until(() => replies(s).length === base + items.length, 'replies to the view messages');
  return stdinLines(s).slice(-items.length);
}

test('view: a doc, a website or an agent tab goes to claude as a note after the text', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const got = await sendWithViews(s, [
    ['look at this', { kind: 'doc', label: 'Launch plan' }],
    ['and this', { kind: 'web', label: 'https://example.test/page' }],
    ['what is wrong here', { kind: 'agent', label: 'anvil-1' }],
  ]);
  assert.deepEqual(got, [
    'look at this\n\n[Sam is viewing doc: Launch plan]',
    'and this\n\n[Sam is viewing website: https://example.test/page]',
    'what is wrong here\n\n[Sam is viewing agent: anvil-1]',
  ]);
});

test('view: the transcript keeps only what the owner typed, with no tag', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('look at this', 'typed', [], [], { kind: 'doc', label: 'Launch plan', device: 'phone' });
  await until(() => replies(s).length === 1, 'reply');
  const owner = s.rec.entries.find((e) => e.role === 'owner');
  assert.equal(owner.text, 'look at this');
  assert.equal(s.pm.transcript().find((e) => e.role === 'owner').text, 'look at this');
  // The owner's lines in the transcript file. (The PM's own reply echoes the wire text, so only the owner's lines are checked.)
  const onDisk = fs.readFileSync(path.join(s.home, 'pm', 'transcript.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(onDisk.filter((e) => e.role === 'owner').map((e) => e.text), ['look at this']);
});

test('view: the PM tab, no view, and a device alone give no tag', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const got = await sendWithViews(s, [
    ['plain', null],
    ['undefined view', undefined],
    ['device only', { device: 'phone' }],
    ['unknown kind', { kind: 'pm', label: 'Project Manager' }],
    ['prototype name', { kind: 'constructor', label: 'x' }],
    ['no label', { kind: 'doc', label: '   ' }],
  ]);
  assert.deepEqual(got, ['plain', 'undefined view', 'device only', 'unknown kind', 'prototype name', 'no label']);
});

test('view: device phone says "on phone", car says "in the car", any other device is ignored', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const got = await sendWithViews(s, [
    ['a', { kind: 'doc', label: 'Plan', device: 'phone' }],
    ['b', { kind: 'agent', label: 'anvil-1', device: 'car' }],
    ['c', { kind: 'web', label: 'https://example.test/', device: 'tablet' }],
    ['d', { kind: 'doc', label: 'Plan', device: ['phone'] }],
  ]);
  assert.deepEqual(got, [
    'a\n\n[Sam is on phone, viewing doc: Plan]',
    'b\n\n[Sam is in the car, viewing agent: anvil-1]',
    'c\n\n[Sam is viewing website: https://example.test/]',
    'd\n\n[Sam is viewing doc: Plan]',
  ]);
});

test('view: the label has its line breaks and square brackets cleaned, and is clipped to 200 characters (300 for a website)', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const longDoc = 'd'.repeat(250);
  const longWeb = 'w'.repeat(350);
  const got = await sendWithViews(s, [
    ['x', { kind: 'doc', label: 'First line\r\nSecond [draft] ]\n\n  line' }],
    ['y', { kind: 'doc', label: longDoc }],
    ['z', { kind: 'web', label: longWeb }],
    ['w', { kind: 'agent', label: '[ ]\n' }],
  ]);
  assert.deepEqual(got, [
    'x\n\n[Sam is viewing doc: First line Second draft line]',
    `y\n\n[Sam is viewing doc: ${'d'.repeat(200)}]`,
    `z\n\n[Sam is viewing website: ${'w'.repeat(300)}]`,
    'w',
  ]);
});

// The client tag (server/place.js) on the owner's message: the note names the client and the place. Sends each message with its
// view and tag (and source), waits for every reply, and returns what the PM got on its stdin, in order.
async function sendWithTags(s, items) {
  const base = replies(s).length;
  for (const [text, view, tag, source = 'typed'] of items) s.pm.send(text, source, [], [], view, tag);
  await until(() => replies(s).length === base + items.length, 'replies to the tagged messages');
  return stdinLines(s).slice(-items.length);
}

test('tag: with no tag (null or left out) the view notes are exactly the old wording', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const base = replies(s).length;
  s.pm.send('a', 'typed', [], [], { kind: 'doc', label: 'Plan', device: 'phone' }, null);
  s.pm.send('b', 'typed', [], [], { kind: 'agent', label: 'anvil-1', device: 'car' });
  s.pm.send('c', 'typed', [], [], { kind: 'web', label: 'https://example.test/' }, undefined);
  s.pm.send('d', 'typed', [], [], null, null);
  await until(() => replies(s).length === base + 4, 'four replies');
  assert.deepEqual(stdinLines(s).slice(-4), [
    'a\n\n[Sam is on phone, viewing doc: Plan]',
    'b\n\n[Sam is in the car, viewing agent: anvil-1]',
    'c\n\n[Sam is viewing website: https://example.test/]',
    'd',
  ]);
  assert.equal(s.rec.entries.filter((e) => e.role === 'owner').some((e) => 'tag' in e), false, 'no tag on any entry');
});

test('tag: the note names the client and the place, with the view or with no view', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const phone = { client: 'pm-app', place: 'Tailscale' };
  const got = await sendWithTags(s, [
    ['a', { kind: 'doc', label: 'Plan' }, phone],
    ['b', null, { client: 'pm-app', place: 'mobile data' }],
    ['c', null, { client: 'desktop', place: 'unknown' }],
    ['d', { kind: 'agent', label: 'anvil-1', device: 'car' }, { client: 'pm-app', place: 'home LAN' }],
    ['e', { kind: 'web', label: 'https://example.test/' }, { client: 'browser', place: 'Tailscale' }],
    ['f', { kind: 'doc', label: 'Plan', device: 'phone' }, { client: 'phone', place: 'home LAN' }],
    ['g', { kind: 'pm', label: 'Project Manager' }, { client: 'desktop', place: 'Tailscale' }],
    ['h', { kind: 'doc', label: 'Plan', device: 'car' }, { client: 'browser', place: 'unknown' }],
  ]);
  assert.deepEqual(got, [
    'a\n\n[Sam is on phone, Anvil PM app, Tailscale, viewing doc: Plan]',
    'b\n\n[Sam is on phone, Anvil PM app, mobile data.]',
    'c\n\n[Sam is on desktop, desktop app, unknown.]',
    'd\n\n[Sam is in the car, Anvil PM app, home LAN, viewing agent: anvil-1]',
    'e\n\n[Sam is on desktop, browser, Tailscale, viewing website: https://example.test/]',
    'f\n\n[Sam is on phone, browser, home LAN, viewing doc: Plan]',
    'g\n\n[Sam is on desktop, desktop app, Tailscale.]',
    'h\n\n[Sam is in the car, browser, unknown, viewing doc: Plan]',
  ]);
});

test('tag: the entry keeps the cleaned tag, the transcript file has it too, and no ip is ever stored or sent', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  // The caller's object carries an extra ip field: it must not reach the entry, the file or the PM.
  const sent = s.pm.send('where am I', 'typed', [], [], null, { client: 'pm-app', place: 'Tailscale', ip: '100.64.0.9' });
  await until(() => replies(s).length === 1, 'reply');
  assert.deepEqual(sent.tag, { client: 'pm-app', place: 'Tailscale' });
  assert.deepEqual(s.rec.entries.find((e) => e.role === 'owner').tag, { client: 'pm-app', place: 'Tailscale' });
  assert.deepEqual(s.pm.transcript().find((e) => e.role === 'owner').tag, { client: 'pm-app', place: 'Tailscale' });
  const onDisk = fs.readFileSync(path.join(s.home, 'pm', 'transcript.jsonl'), 'utf8');
  assert.ok(!onDisk.includes('100.64.0.9'), 'the ip is not in the transcript file');
  assert.deepEqual(JSON.parse(onDisk.trim().split('\n').find((l) => l.includes('"role":"owner"'))).tag, { client: 'pm-app', place: 'Tailscale' });
  assert.ok(!stdinLines(s).some((l) => l.includes('100.64.0.9')), 'the ip is not sent to the PM');
});

test('tag: a bad tag is ignored, and the message goes on as if there were none', { timeout: 60000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const bad = [
    { client: 'root', place: 'Tailscale' },
    { client: 'pm-app', place: '' },
    { client: 'pm-app', place: '   ' },
    { client: 'pm-app', place: 'has [brackets]' },
    { client: 'pm-app', place: 'line\nbreak' },
    { client: 'pm-app', place: 'p'.repeat(41) },
    { client: 'pm-app' },
    { client: 'pm-app', place: 42 },
    'phone',
    ['pm-app', 'Tailscale'],
  ];
  const got = await sendWithTags(s, bad.map((tag, i) => [`bad ${i}`, null, tag, 'voice']));
  assert.deepEqual(got, bad.map((_, i) => `bad ${i}`));
  const said = s.rec.entries.filter((e) => e.role === 'owner');
  assert.equal(said.length, bad.length);
  assert.ok(said.every((e) => !('tag' in e)), 'no bad tag reaches an entry');
  // A place of exactly 40 characters is fine.
  const ok = await sendWithTags(s, [['fine', null, { client: 'phone', place: 'p'.repeat(40) }]]);
  assert.equal(ok[0], `fine\n\n[Sam is on phone, browser, ${'p'.repeat(40)}.]`);
});

test('source car with driving off: driving turns on, the PM relaunches with the driving notes, and answers the car message there', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.equal(s.ctx.settings.get().pm.driving, false);

  s.pm.send('what is on the board', 'car');
  assert.equal(s.ctx.settings.get().pm.driving, true, 'driving is on at once');
  // The fake echoes the whole message it got, car note included, so match the start of the reply.
  await until(() => replies(s).some((x) => x.startsWith('PM heard: what is on the board')), 'reply');
  await until(idle(s), 'idle after the reply');

  const [, second] = launches(s);
  assert.equal(launches(s).length, 2, 'the PM relaunched once');
  assert.equal(valuesAfter(second, '--append-system-prompt')[0], `${SYSTEM_PROMPT}\n\n${DRIVING_PM}`);
  assert.equal(stdinLines(s).pop(), `what is on the board\n\n${CAR_NOTE}`, 'the car note still goes with the message');
  assert.equal(s.rec.entries.find((e) => e.role === 'owner').text, 'what is on the board');

  s.pm.send('and the next one', 'car');
  await until(() => replies(s).some((x) => x.startsWith('PM heard: and the next one')), 'second car reply');
  assert.equal(launches(s).length, 2, 'driving was already on: no more relaunches');
});

// ---- unread markers (server/unread.js) and the needs_attention note ----

/** The unread item for a transcript entry, or null when that entry is not unread. */
const unreadFor = (s, entry) => s.unread.list().items.find((it) => it.id === entry.id) || null;

test('needsAttention during a turn: the note goes on the last PM entry of that turn, when the turn ends', async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const src = path.join(s.home, 'plan.png');
  fs.writeFileSync(src, fakePng());

  s.pm.send('SLOW build the plan');
  await until(() => s.pm.status().status === 'thinking', 'turn in flight');
  // A picture shown during the turn is a PM entry too, so the reply that comes after it is the turn's last one.
  await s.pm.showImage(src, 'The plan');
  assert.deepEqual(s.pm.needsAttention('Approve the plan'), { ok: true });
  assert.equal(s.rec.entries.filter((e) => e.role === 'pm').length, 1, 'nothing new is added while the turn runs');
  await until(() => replies(s).includes('PM heard: SLOW build the plan'), 'reply');
  await until(idle(s), 'idle after the turn');

  const reply = s.rec.entries.find((e) => e.role === 'pm' && e.text === 'PM heard: SLOW build the plan');
  const shown = s.rec.entries.find((e) => e.role === 'pm' && e.shown);
  const item = unreadFor(s, reply);
  assert.equal(item.attention, 'Approve the plan');
  assert.ok(item.reasons.includes('attention'));
  assert.equal(item.sticky, true);
  assert.equal(unreadFor(s, shown).attention, null, 'only the last PM entry of the turn is flagged');
  assert.equal(s.rec.entries.filter((e) => e.role === 'pm').length, 2, 'no extra entry is added');
  assert.equal(s.unread.list().attention, 1);
});

test('needsAttention in a turn cut off before any reply: a new PM entry carries the note, flagged', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('SLOW never finished');
  await until(() => s.pm.status().status === 'thinking', 'turn in flight');
  s.pm.needsAttention('Decide on the branch');
  s.pm.stop();
  const entry = s.rec.entries.find((e) => e.role === 'pm' && e.attention === true);
  assert.ok(entry, 'a PM entry was added for the note');
  assert.equal(entry.text, 'Decide on the branch');
  assert.equal(unreadFor(s, entry).attention, 'Decide on the branch');

  await until(idle(s), 'idle after stop');
  assert.equal(replies(s).includes('PM heard: SLOW never finished'), false);
});

test('needsAttention outside a turn: a new PM entry carries the note at once, and nothing is sent to the PM', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  assert.deepEqual(s.pm.needsAttention('  Need a yes on the plan  '), { ok: true });
  const entry = s.rec.entries.find((e) => e.role === 'pm');
  assert.equal(entry.text, 'Need a yes on the plan');
  assert.equal(entry.attention, true);
  assert.equal(unreadFor(s, entry).attention, 'Need a yes on the plan');
  assert.equal(s.unread.list().attention, 1);
  assert.equal(stdinLines(s).length, 0, 'the PM was not sent a message');
});

test('needsAttention: an empty or longer than 200 characters summary is refused with status 400', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  assert.throws(() => s.pm.needsAttention('   '), (e) => e.status === 400 && e.message === 'summary is empty');
  assert.throws(() => s.pm.needsAttention('x'.repeat(201)), (e) => e.status === 400);
  assert.equal(s.pm.needsAttention('x'.repeat(200)).ok, true);
  assert.equal(s.rec.entries.filter((e) => e.role === 'pm').length, 1, 'only the accepted note added an entry');
});

test('the owner sends a message: plain replies are read; quiet replies are never unread', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('first');
  await until(() => replies(s).length === 1, 'first reply');
  await until(idle(s), 'idle after first');
  const plain = s.rec.entries.find((e) => e.role === 'pm');
  assert.equal(unreadFor(s, plain).sticky, false);

  s.pm.send('QUIET second');
  // The owner's message counts as a reply, so the plain one is read at once.
  assert.equal(unreadFor(s, plain), null);
  await until(() => replies(s).length === 2, 'quiet reply');
  await until(idle(s), 'idle after quiet');
  const quiet = s.rec.entries.filter((e) => e.role === 'pm')[1];
  assert.equal(quiet.quiet, true);
  assert.equal(unreadFor(s, quiet), null);
  assert.equal(s.unread.list().count, 0);
});

// ---- pinned messages (server/pins.js) and the pin_message note ----

test('pinMessage during a turn: the pin goes on the last PM entry of that turn, by the PM, when the turn ends', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('SLOW write the steps');
  await until(() => s.pm.status().status === 'thinking', 'turn in flight');
  assert.deepEqual(s.pm.pinMessage('  Install steps  '), { ok: true });
  assert.equal(s.pins.list().count, 0, 'nothing is pinned while the turn runs');
  await until(() => replies(s).includes('PM heard: SLOW write the steps'), 'reply');
  await until(idle(s), 'idle after the turn');

  const reply = s.rec.entries.find((e) => e.role === 'pm' && e.text === 'PM heard: SLOW write the steps');
  const list = s.pins.list();
  assert.deepEqual(list.items.map((it) => it.id), [reply.id]);
  assert.equal(list.items[0].by, 'pm');
  assert.equal(list.items[0].summary, 'Install steps');
  assert.equal(s.rec.entries.filter((e) => e.role === 'pm').length, 1, 'no extra entry is added');
});

test('pinMessage and needsAttention in one turn: both land on the turn\'s last PM entry', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('SLOW both notes');
  await until(() => s.pm.status().status === 'thinking', 'turn in flight');
  s.pm.needsAttention('Approve it');
  s.pm.pinMessage('Keep it');
  await until(() => replies(s).includes('PM heard: SLOW both notes'), 'reply');
  await until(idle(s), 'idle after the turn');

  const reply = s.rec.entries.find((e) => e.role === 'pm' && e.text === 'PM heard: SLOW both notes');
  assert.equal(unreadFor(s, reply).attention, 'Approve it');
  assert.equal(s.pins.list().items[0].id, reply.id);
  assert.equal(s.pins.list().items[0].summary, 'Keep it');
});

test('pinMessage in a turn cut off before any reply: a new PM line, pinned, carries the note', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('SLOW never finished');
  await until(() => s.pm.status().status === 'thinking', 'turn in flight');
  s.pm.pinMessage('Keep the install steps');
  s.pm.stop();
  const line = s.rec.entries.find((e) => e.role === 'pm' && e.pinned === true);
  assert.ok(line, 'a PM line was added for the pin');
  assert.equal(line.text, 'Keep the install steps');
  const item = s.pins.list().items[0];
  assert.equal(item.id, line.id);
  assert.equal(item.summary, 'Keep the install steps');
  assert.equal(item.by, 'pm');

  await until(idle(s), 'idle after stop');
  assert.equal(replies(s).includes('PM heard: SLOW never finished'), false);
});

test('pinMessage in a turn that crashes: the pin is kept on the new PM line', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('CRASH');
  s.pm.pinMessage('Crash note to keep');
  await until(() => systemTexts(s).some((x) => /stopped unexpectedly/.test(x)), 'crash note');
  const item = s.pins.list().items[0];
  assert.ok(item, 'the pin survives the crash');
  assert.equal(item.summary, 'Crash note to keep');
  assert.equal(item.by, 'pm');
  await until(() => launches(s).length === 2, 'second launch');
  await until(idle(s), 'restart');
});

test('pinMessage outside a turn: a new PM line is added and pinned at once; nothing is sent to the PM', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  assert.deepEqual(s.pm.pinMessage('  Keep the link  '), { ok: true });
  const line = s.rec.entries.find((e) => e.role === 'pm');
  assert.equal(line.text, 'Keep the link');
  assert.equal(line.pinned, true);
  const item = s.pins.list().items[0];
  assert.equal(item.id, line.id);
  assert.equal(item.summary, 'Keep the link');
  assert.equal(item.by, 'pm');
  assert.equal(stdinLines(s).length, 0, 'the PM was not sent a message');
});

test('pinMessage: an empty or longer than 200 characters summary is refused with status 400; nothing is pinned', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  assert.throws(() => s.pm.pinMessage('   '), (e) => e.status === 400 && e.message === 'summary is empty');
  assert.throws(() => s.pm.pinMessage('x'.repeat(201)), (e) => e.status === 400);
  assert.equal(s.pins.list().count, 0);
  assert.equal(s.pm.pinMessage('x'.repeat(200)).ok, true);
  assert.equal(s.pins.list().count, 1);
});

test('pinMessage with text: the text is its own shown, pinned PM line, pinned by the PM, and is never sent to claude', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  const body = 'Step 1: npm install\nStep 2: npm test';
  assert.deepEqual(s.pm.pinMessage('  Install steps  ', `  ${body}  `), { ok: true });
  const line = s.rec.entries.find((e) => e.role === 'pm');
  assert.equal(line.text, body);
  assert.equal(line.shown, true);
  assert.equal(line.pinned, true);
  const item = s.pins.list().items[0];
  assert.equal(item.id, line.id);
  assert.equal(item.summary, 'Install steps');
  assert.equal(item.by, 'pm');
  assert.equal(s.pins.list().count, 1);
  assert.equal(stdinLines(s).length, 0, 'the PM was not sent a message');

  s.pm.send('next question');
  await until(() => replies(s).includes('PM heard: next question'), 'reply');
  const raw = fs.readFileSync(path.join(s.home, 'pm', 'stdin.jsonl'), 'utf8');
  assert.equal(raw.includes('Step 2'), false, 'the pinned text never reaches claude');
});

test('pinMessage with text during a turn: the turn keeps its own pin on its reply, not on the long text', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('SLOW explain the setup');
  await until(() => s.pm.status().status === 'thinking', 'turn in flight');
  s.pm.pinMessage('Long setup', 'FULL SETUP TEXT');
  s.pm.pinMessage('Keep the reply');
  await until(() => replies(s).includes('PM heard: SLOW explain the setup'), 'reply');
  await until(idle(s), 'idle after the turn');

  const reply = s.rec.entries.find((e) => e.role === 'pm' && e.text === 'PM heard: SLOW explain the setup');
  const long = s.rec.entries.find((e) => e.role === 'pm' && e.text === 'FULL SETUP TEXT');
  assert.ok(long, 'the long text is its own PM line');
  const items = s.pins.list().items;
  assert.equal(items.length, 2);
  assert.equal(items.find((it) => it.id === reply.id).summary, 'Keep the reply');
  assert.equal(items.find((it) => it.id === long.id).summary, 'Long setup');
  assert.equal(s.rec.entries.filter((e) => e.role === 'pm').length, 2, 'the reply and the long text, no extra line');
});

test('pinMessage: text longer than 20000 characters is refused with status 400; nothing is pinned', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  assert.throws(() => s.pm.pinMessage('Keep', 'x'.repeat(20001)), (e) => e.status === 400);
  assert.equal(s.pins.list().count, 0);
  assert.equal(s.rec.entries.filter((e) => e.role === 'pm').length, 0);
  assert.equal(s.pm.pinMessage('Keep', 'x'.repeat(20000)).ok, true);
  assert.equal(s.pins.list().count, 1);
  // Blank text is the same as no text: the summary is pinned on its own line.
  assert.equal(s.pm.pinMessage('Keep the link', '   ').ok, true);
  assert.equal(s.pins.list().items[0].summary, 'Keep the link');
});

test('doc tags: a send with a doc view stores its docId on the owner\'s entry; the PM\'s reply and tools in that turn carry it', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const plans = docCall(docs, 'POST', '/api/docs', { title: 'Plans' });
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('TOOL look at the plan', 'typed', [], [], { kind: 'doc', label: 'Plans', docId: plans.id });
  await until(() => replies(s).length === 1 && idle(s)(), 'reply');
  const owner = s.rec.entries.find((e) => e.role === 'owner');
  assert.equal(owner.docId, plans.id);
  assert.equal(s.rec.entries.find((e) => e.role === 'tool').docId, plans.id, 'the tool call of that turn');
  assert.equal(s.rec.entries.find((e) => e.role === 'pm').docId, plans.id, 'the PM reply of that turn');
});

test('doc tags: a later message with no doc view has no docId, and the main transcript keeps every entry', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const plans = docCall(docs, 'POST', '/api/docs', { title: 'Plans' });
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('TOOL look at the plan', 'typed', [], [], { kind: 'doc', label: 'Plans', docId: plans.id });
  await until(() => replies(s).length === 1 && idle(s)(), 'first reply');
  await sendAndWait(s, 'a plain message');
  const all = s.pm.transcript();
  assert.deepEqual(all.map((e) => e.role), ['owner', 'tool', 'pm', 'owner', 'pm']);
  assert.deepEqual(all.map((e) => e.docId || null), [plans.id, plans.id, plans.id, null, null]);
  assert.ok(all.slice(3).every((e) => !('docId' in e)), 'the later entries have no docId key at all');
  assert.equal(all[3].text, 'a plain message');
  assert.equal(all[4].text, 'PM heard: a plain message');
});

test('doc tags: an unknown doc id, a non-text id, or a website or agent view is not stored', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const plans = docCall(docs, 'POST', '/api/docs', { title: 'Plans' });
  s.pm.start();
  await until(idle(s), 'idle');
  await sendAndWait(s, 'gone doc', { kind: 'doc', label: 'Gone', docId: 'doc-000000000000' });
  await sendAndWait(s, 'bad id', { kind: 'doc', label: 'Plans', docId: 42 });
  await sendAndWait(s, 'a title, not an id', { kind: 'doc', label: 'Plans', docId: 'Plans' });
  await sendAndWait(s, 'a website', { kind: 'web', label: 'https://example.test/', docId: plans.id });
  await sendAndWait(s, 'an agent', { kind: 'agent', label: 'anvil-1', docId: plans.id });
  const all = s.pm.transcript();
  const said = all.filter((e) => e.role === 'owner');
  assert.equal(said.length, 5);
  assert.ok(said.every((e) => !('docId' in e)), 'none of the five is tagged');
  assert.ok(all.filter((e) => e.role === 'pm').every((e) => !('docId' in e)), 'and none of their replies');
});

test('doc tags: a doc tool call is tagged with the doc it acts on; otherwise the turn\'s doc; otherwise none', { timeout: 60000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const plans = docCall(docs, 'POST', '/api/docs', { title: 'Plans' });
  const ideas = docCall(docs, 'POST', '/api/docs', { title: 'Ideas' });
  // Ideas holds a block with its own id (the other doc holds only the default b1, which both have).
  docCall(docs, 'POST', `/api/docs/${ideas.id}/ops`, { ops: [{ op: 'put', id: 'c-bbbbbb', node: { type: 'paragraph', content: [{ type: 'text', text: 'x' }] } }], by: 'owner' });
  s.pm.start();
  await until(idle(s), 'idle');
  const toolDocs = () => s.pm.transcript().filter((e) => e.role === 'tool').map((e) => (e.docId ? e.docId : null));
  // The title in the input names the doc, even when the owner has another doc open.
  await sendAndWait(s, 'DOCCALL {"doc":"Ideas","ref":"b1"}', { kind: 'doc', label: 'Plans', docId: plans.id });
  // A ref that only Ideas holds finds Ideas, with no doc in view.
  await sendAndWait(s, 'DOCCALL {"ref":"c-bbbbbb"}');
  // b1 is in both docs, so the ref alone does not choose one: no view means no tag.
  await sendAndWait(s, 'DOCCALL {"ref":"b1"}');
  // ...and with Plans open, the turn's doc is used.
  await sendAndWait(s, 'DOCCALL {"ref":"b1"}', { kind: 'doc', label: 'Plans', docId: plans.id });
  assert.deepEqual(toolDocs(), [ideas.id, ideas.id, null, plans.id]);
});

test('doc tags: the digest event carries its doc\'s id, and the PM\'s reply to it does too', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const docs = withDocs(s, { quietMs: 30 });
  t.after(() => docs.close());
  const plans = docCall(docs, 'POST', '/api/docs', { title: 'Plans' });
  s.pm.start();
  await until(idle(s), 'idle');
  docCall(docs, 'POST', `/api/docs/${plans.id}/ops`, { ops: [{ op: 'put', node: { type: 'paragraph', content: [{ type: 'text', text: 'hello' }] } }], by: 'owner' });
  await until(() => s.rec.entries.some((e) => e.role === 'event'), 'the digest event');
  assert.equal(s.rec.entries.find((e) => e.role === 'event').docId, plans.id);
  await until(() => replies(s).length === 1 && idle(s)(), 'the PM reply to the digest');
  assert.ok(s.rec.entries.find((e) => e.role === 'pm').text.includes('[Anvil doc] Sam edited "Plans"'));
  assert.equal(s.rec.entries.find((e) => e.role === 'pm').docId, plans.id);
});

test('doc tags: an event for one doc is not merged with a plain event or with another doc\'s event', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  // While the first message is in flight (SLOW waits 1.5 s), three events queue up: one plain, then two for a doc.
  s.pm.send('SLOW wait', 'typed');
  s.pm.injectEvent('[e1] plain');
  s.pm.injectEvent('[e2] doc', 'doc-aaaaaaaaaaaa');
  s.pm.injectEvent('[e3] doc', 'doc-aaaaaaaaaaaa');
  await until(() => replies(s).length === 3 && idle(s)(), 'three replies');
  assert.deepEqual(replies(s), ['PM heard: SLOW wait', 'PM heard: [e1] plain', 'PM heard: [e2] doc\n\n[e3] doc']);
  const pms = s.pm.transcript().filter((e) => e.role === 'pm');
  assert.deepEqual(pms.map((e) => e.docId || null), [null, null, 'doc-aaaaaaaaaaaa']);
  const events = s.pm.transcript().filter((e) => e.role === 'event');
  assert.deepEqual(events.map((e) => e.docId || null), [null, 'doc-aaaaaaaaaaaa', 'doc-aaaaaaaaaaaa']);
});

test('entry(id): finds a transcript line by its id; null for an id that is not there', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');

  s.pm.send('find me');
  await until(() => replies(s).includes('PM heard: find me'), 'reply');
  const line = s.rec.entries.find((e) => e.role === 'pm' && e.text === 'PM heard: find me');
  const found = s.pm.entry(line.id);
  assert.equal(found.id, line.id);
  assert.equal(found.role, 'pm');
  assert.equal(found.text, 'PM heard: find me');
  assert.equal(s.pm.entry('e-not-there'), null);
});

// Pictures and files the PM shows, and the doc they go with: the doc of the turn in flight, else the doc the owner has open on his
// device (presence.js), else none.
test('showImage and sendFile: with no doc turn in flight, the entries have no doc, even when the owner has one open (presence, F2)', async (t) => {
  const s = setup({}, true, true);
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const plans = docCall(docs, 'POST', '/api/docs', { title: 'Plans' });
  s.ctx.presence = presenceModule.create(s.ctx);
  s.ctx.presence.set({ kind: 'doc', docId: plans.id });
  s.pm.start();
  await until(idle(s), 'idle');
  const png = path.join(s.home, 'plan.png');
  fs.writeFileSync(png, fakePng());
  const log = path.join(s.home, 'build.log');
  fs.writeFileSync(log, 'all green\n');
  await s.pm.showImage(png, 'The plan');
  await s.pm.sendFile(log, 'Build log');
  const shown = s.rec.entries.filter((e) => e.shown);
  assert.deepEqual(shown.map((e) => e.text), ['The plan', 'Build log']);
  assert.deepEqual(shown.map((e) => e.docId), [undefined, undefined], 'the doc Sam has open is not a chat for them');
  assert.ok(s.pm.transcript().filter((e) => e.shown).every((e) => e.docId === undefined), 'the transcript file has no tag either');
});

test('showImage during a doc turn keeps the turn\'s own doc, even when the device shows another doc', { timeout: 30000 }, async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const plans = docCall(docs, 'POST', '/api/docs', { title: 'Plans' });
  const other = docCall(docs, 'POST', '/api/docs', { title: 'Other' });
  s.ctx.presence = presenceModule.create(s.ctx);
  s.ctx.presence.set({ kind: 'doc', docId: other.id });
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('SLOW build the plan', 'typed', [], [], { kind: 'doc', label: 'Plans', docId: plans.id });
  await until(() => s.pm.status().status === 'thinking', 'turn in flight');
  const png = path.join(s.home, 'plan.png');
  fs.writeFileSync(png, fakePng());
  await s.pm.showImage(png, 'The plan');
  // The reply echoes the view note too (it comes after the text), so only its start is checked.
  await until(() => replies(s).some((r) => r.startsWith('PM heard: SLOW build the plan')) && idle(s)(), 'reply');
  const shown = s.rec.entries.find((e) => e.shown);
  assert.equal(shown.docId, plans.id, 'the turn\'s doc wins over the device\'s');
});

test('showImage: the PM tab, no report, and a stale doc view give no doc tag', async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const plans = docCall(docs, 'POST', '/api/docs', { title: 'Plans' });
  s.ctx.presence = presenceModule.create(s.ctx);
  s.pm.start();
  await until(idle(s), 'idle');
  const png = path.join(s.home, 'plan.png');
  fs.writeFileSync(png, fakePng());
  const lastShown = () => s.rec.entries.filter((e) => e.shown).at(-1);
  await s.pm.showImage(png, 'no report yet');
  assert.equal('docId' in lastShown(), false, 'nothing reported: no tag');
  s.ctx.presence.set({ kind: 'doc', docId: plans.id });
  s.ctx.presence.set({ kind: 'pm' });
  await s.pm.showImage(png, 'on the PM tab');
  assert.equal('docId' in lastShown(), false, 'the PM tab: no tag');
  s.ctx.presence.set({ kind: 'doc', docId: plans.id }, { at: Date.now() - 31 * 60 * 1000 });
  await s.pm.showImage(png, 'stale doc view');
  assert.equal('docId' in lastShown(), false, 'a view older than 30 minutes: no tag');
});

// ---- effort: --effort on the PM's claude launch (see server/effort.js) ----------------------

test('effort: a Fable PM launches with --effort low, and the start log says so', async (t) => {
  const s = setup({ model: 'claude-fable-5-2' });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const [argv] = launches(s);
  assert.deepEqual(valuesAfter(argv, '--effort'), ['low']);
  assert.deepEqual(valuesAfter(argv, '--model'), ['claude-fable-5-2']);
  assert.ok(s.logLines.includes('pm: started (model claude-fable-5-2, effort low)'), s.logLines.join('\n'));
  assert.equal(s.pm.status().effort, 'low');
});

test('effort: a Sonnet PM has no --effort flag, and its status has no effort', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const [argv] = launches(s);
  assert.equal(argv.includes('--effort'), false);
  assert.equal(s.pm.status().effort, null);
});

test('effort: an explicit medium on Fable launches --effort medium', async (t) => {
  const s = setup({ model: 'claude-fable-5-2', effort: 'medium' });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.deepEqual(valuesAfter(launches(s)[0], '--effort'), ['medium']);
  assert.equal(s.pm.status().effort, 'medium');
});

test('effort: a Sonnet PM with an effort set launches with that effort', async (t) => {
  const s = setup({ effort: 'high' });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.deepEqual(valuesAfter(launches(s)[0], '--effort'), ['high']);
});

test('effort: switching Sonnet to Fable relaunches with --resume and --effort low', { timeout: 30000 }, async (t) => {
  const s = setup({}, false, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const sid = s.pm.status().sessionId;

  s.ctx.settings.update({ pm: { model: 'claude-fable-5-2' } });
  await until(() => launches(s).length === 2 && idle(s)(), 'relaunched on Fable');
  const [first, second] = launches(s);
  assert.equal(first.includes('--effort'), false);
  assert.deepEqual(valuesAfter(second, '--effort'), ['low']);
  assert.deepEqual(valuesAfter(second, '--resume'), [sid]);
  assert.equal(s.pm.status().effort, 'low');
});

test('effort: a model switch clears a stale effort high, so Fable runs at low', { timeout: 30000 }, async (t) => {
  const s = setup({ model: 'claude-sonnet-5-5', effort: 'high' }, false, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.deepEqual(valuesAfter(launches(s)[0], '--effort'), ['high']);

  s.ctx.settings.update({ pm: { model: 'claude-fable-5-2' } });
  await until(() => launches(s).length === 2 && idle(s)(), 'relaunched on Fable');
  assert.deepEqual(valuesAfter(launches(s)[1], '--effort'), ['low'], 'not the stale high');
  assert.equal(s.ctx.settings.get().pm.effort, null);
});

test('effort: changing only the effort relaunches with --resume, and the log names it', { timeout: 30000 }, async (t) => {
  const s = setup({ model: 'claude-fable-5-2' }, false, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const sid = s.pm.status().sessionId;

  s.ctx.settings.update({ pm: { effort: 'high' } });
  await until(() => launches(s).length === 2 && idle(s)(), 'relaunched for effort');
  const second = launches(s)[1];
  assert.deepEqual(valuesAfter(second, '--effort'), ['high']);
  assert.deepEqual(valuesAfter(second, '--model'), ['claude-fable-5-2'], 'the model is unchanged');
  assert.deepEqual(valuesAfter(second, '--resume'), [sid]);
  assert.ok(s.logLines.includes('pm: restarting with effort high'), s.logLines.join('\n'));
  assert.equal(s.pm.status().effort, 'high');

  // Back to the default: Fable is low again, and that is a change too.
  s.ctx.settings.update({ pm: { effort: null } });
  await until(() => launches(s).length === 3 && idle(s)(), 'relaunched back to the default');
  assert.deepEqual(valuesAfter(launches(s)[2], '--effort'), ['low']);
  assert.equal(s.pm.status().effort, 'low');
});

test('effort: an effort change with the same effort does not restart the PM', async (t) => {
  const s = setup({ model: 'claude-fable-5-2' }, false, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  // Default and low are the same on Fable, so nothing is relaunched.
  s.ctx.settings.update({ pm: { effort: null } });
  await sleep(100);
  assert.equal(launches(s).length, 1);
});

test('effort: max is accepted by settings for Fable, and the PM relaunches at max; an invalid word is 400 and the PM keeps its launch', { timeout: 30000 }, async (t) => {
  const s = setup({ model: 'claude-fable-5-2' }, false, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.throws(() => s.ctx.settings.update({ pm: { effort: 'turbo' } }), (e) => e.status === 400 && e.message === 'effort must be low, medium, high, xhigh or max');
  await sleep(100);
  assert.equal(launches(s).length, 1);
  assert.equal(s.ctx.settings.get().pm.effort, null);

  s.ctx.settings.update({ pm: { effort: 'max' } });
  await until(() => launches(s).length === 2 && idle(s)(), 'relaunched at max');
  assert.deepEqual(valuesAfter(launches(s)[1], '--effort'), ['max']);
  assert.equal(s.ctx.settings.get().pm.effort, 'max');
});

test('effort: an effort change during a turn waits for that reply, then relaunches with --resume', { timeout: 30000 }, async (t) => {
  const s = setup({ model: 'claude-fable-5-2' }, false, false, true);
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  const sid = s.pm.status().sessionId;

  s.pm.send('SLOW finish this before the effort change');
  await until(() => s.pm.status().status === 'thinking', 'thinking');
  s.ctx.settings.update({ pm: { effort: 'medium' } });
  assert.equal(launches(s).length, 1, 'no restart while the turn is in flight');

  await until(() => replies(s).includes('PM heard: SLOW finish this before the effort change'), 'the turn completes');
  await until(() => launches(s).length === 2 && idle(s)(), 'relaunched after the turn');
  assert.deepEqual(valuesAfter(launches(s)[1], '--effort'), ['medium']);
  assert.deepEqual(valuesAfter(launches(s)[1], '--resume'), [sid]);
});

// Owner chats (F2, chat-owner.js): a picture or file goes with the chat it was made for, not with the doc the owner has open.
test('owner chat: a picture shown during an event turn goes with the agent\'s chat, not the doc the owner has open', { timeout: 30000 }, async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const city = docCall(docs, 'POST', '/api/docs', { title: 'Demo City' });
  const bench = docCall(docs, 'POST', '/api/docs', { title: 'Model benchmarks' });
  s.ctx.presence = { docId: () => bench.id }; // the owner has the benchmarks doc open on their device
  s.pm.start();
  await until(idle(s), 'idle');
  // SLOW waits 1.5 s, so the picture is shown while the turn for the agent's event is in flight.
  s.pm.injectEvent('SLOW [Anvil event] Agent "city-lead" finished.', city.id);
  await until(() => s.pm.status().status === 'thinking', 'the event turn');
  const src = path.join(s.home, 'city.png');
  fs.writeFileSync(src, fakePng());
  await s.pm.showImage(src, 'City screenshot');
  assert.equal(s.rec.entries.find((e) => e.role === 'pm' && e.shown).docId, city.id);
  await until(idle(s), 'idle after the event turn');
});

test('owner chat: with no chat for the turn, a picture has no doc, even when the owner has one open', { timeout: 30000 }, async (t) => {
  const s = setup({}, true);
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const bench = docCall(docs, 'POST', '/api/docs', { title: 'Model benchmarks' });
  s.ctx.presence = { docId: () => bench.id };
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.send('SLOW x');
  await until(() => s.pm.status().status === 'thinking', 'the turn');
  const src = path.join(s.home, 'plain.png');
  fs.writeFileSync(src, fakePng());
  await s.pm.showImage(src, 'Plain');
  const shown = s.rec.entries.find((e) => e.role === 'pm' && e.shown);
  assert.equal(shown.docId, undefined);
  await until(idle(s), 'idle after the turn');
});

test('owner chat: show_image with a doc names the chat (id or title), "pm" is the PM tab, and an unknown doc is a 400 that saves nothing', { timeout: 30000 }, async (t) => {
  const s = setup({}, true, true);
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const city = docCall(docs, 'POST', '/api/docs', { title: 'Demo City' });
  const bench = docCall(docs, 'POST', '/api/docs', { title: 'Model benchmarks' });
  s.pm.start();
  await until(idle(s), 'idle');
  s.pm.injectEvent('SLOW [Anvil event] Agent "city-lead" finished.', city.id);
  await until(() => s.pm.status().status === 'thinking', 'the event turn');
  const src = path.join(s.home, 'named.png');
  fs.writeFileSync(src, fakePng());
  await s.pm.showImage(src, 'by title', 'model benchmarks');
  await s.pm.showImage(src, 'by id', bench.id);
  await s.pm.showImage(src, 'pm tab', 'pm');
  const shown = s.rec.entries.filter((e) => e.role === 'pm' && e.shown);
  assert.deepEqual(shown.map((e) => e.docId), [bench.id, bench.id, null]);
  const before = s.rec.entries.length;
  await assert.rejects(s.pm.showImage(src, 'lost', 'no such doc'), (err) => err.status === 400);
  assert.equal(s.rec.entries.length, before, 'no picture entry was written');
  await until(idle(s), 'idle after the turn');
});

test('owner chat: an agent event goes with its agent\'s chat, and names it; a chat that is gone reads as the PM tab', { timeout: 30000 }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const docs = withDocs(s);
  t.after(() => docs.close());
  const city = docCall(docs, 'POST', '/api/docs', { title: 'Demo City' });
  s.pm.start();
  await until(idle(s), 'idle');
  const agent = (chat) => ({ id: 'a-111111', name: 'city-lead', projectName: 'puzzlebox', mode: 'headed', chat });
  s.bus.emit('agent.event', { kind: 'attention', agent: agent(city.id), text: 'Which way?' });
  await until(() => eventTexts(s).length === 1, 'the event');
  const ev = s.rec.entries.find((e) => e.role === 'event');
  assert.equal(ev.docId, city.id);
  assert.equal(ev.text, '[Anvil event] Agent "city-lead" (a-111111, project puzzlebox, headed, chat "Demo City") needs permission.\nWhich way?');
  await until(idle(s), 'idle after the reply');

  s.bus.emit('agent.event', { kind: 'attention', agent: agent('doc-gone00000000'), text: 'Still?' });
  await until(() => eventTexts(s).length === 2, 'the second event');
  const gone = s.rec.entries.filter((e) => e.role === 'event')[1];
  assert.equal(gone.docId, undefined, 'a gone chat is the PM tab');
  assert.equal(gone.text, '[Anvil event] Agent "city-lead" (a-111111, project puzzlebox, headed) needs permission.\nStill?');
  await until(idle(s), 'idle after the second reply');
});
