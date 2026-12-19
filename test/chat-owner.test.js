'use strict';
// Tests for server/chat-owner.js (chat keys and the migration of old agents), for the start of an agent with its owner chat
// (server/agents.js), the event text that names the chat (server/pm.js formatEvent) and scripts/agent-chats.js (read only).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync, spawnSync } = require('node:child_process');
const chatOwner = require('../server/chat-owner.js');
const agentsModule = require('../server/agents.js');
const { formatEvent } = require('../server/pm.js');

const REPO = path.resolve(__dirname, '..');
const SCRIPT = path.join(REPO, 'scripts', 'agent-chats.js');

/** A docs stand-in with the two lookups chat-owner.js uses: hasDoc and findDoc (id or title, as docs.js does). */
function docsStub(list) {
  const byId = new Map(list.map((d) => [d.id, d]));
  return {
    hasDoc: (id) => byId.has(id),
    findDoc: (ref) => {
      if (byId.has(ref)) return byId.get(ref);
      const same = list.filter((d) => d.title.trim().toLowerCase() === String(ref).trim().toLowerCase());
      if (same.length === 1) return same[0];
      if (same.length > 1) throw Object.assign(new Error(`more than one doc is called "${ref}"`), { status: 409 });
      throw Object.assign(new Error(`no doc "${ref}"`), { status: 404 });
    },
  };
}

const DOCS = docsStub([
  { id: 'doc-city', title: 'Demo City: Immersion list' },
  { id: 'doc-bench', title: 'Bonsai benchmark' },
]);

test('resolveChat: null and "pm" are the PM tab; a doc id or title is that doc', () => {
  assert.equal(chatOwner.resolveChat(null, DOCS), null);
  assert.equal(chatOwner.resolveChat('pm', DOCS), null);
  assert.equal(chatOwner.resolveChat(' pm ', DOCS), null, 'surrounding spaces do not matter');
});

test('resolveChat: a doc id, or its title in any case, gives the id', () => {
  assert.equal(chatOwner.resolveChat('doc-city', DOCS), 'doc-city');
  assert.equal(chatOwner.resolveChat('demo city: immersion list', DOCS), 'doc-city');
  assert.equal(chatOwner.resolveChat('  Bonsai benchmark ', DOCS), 'doc-bench');
});

test('resolveChat: an unknown doc is a 400 that names it', () => {
  assert.throws(() => chatOwner.resolveChat('nope', DOCS), (err) => err.status === 400 && /no doc "nope"/.test(err.message));
});

test('resolveChat: a title used by two docs is a 400, not a guess', () => {
  const twins = docsStub([{ id: 'doc-1', title: 'Plans' }, { id: 'doc-2', title: 'plans' }]);
  assert.throws(() => chatOwner.resolveChat('Plans', twins), (err) => err.status === 400);
  assert.equal(chatOwner.resolveChat('doc-2', twins), 'doc-2', 'an id always works');
});

test('resolveChat: a project PM key is refused for now', () => {
  assert.throws(() => chatOwner.resolveChat('ppm:racer', DOCS), (err) => err.status === 400 && err.message === 'project PMs are not built yet');
});

test('chatAlive: the PM tab always exists; a doc exists while it is saved; a project PM key does not yet', () => {
  assert.equal(chatOwner.chatAlive(null, DOCS), true);
  assert.equal(chatOwner.chatAlive('doc-city', DOCS), true);
  assert.equal(chatOwner.chatAlive('doc-gone', DOCS), false);
  assert.equal(chatOwner.chatAlive('ppm:racer', DOCS), false);
});

test('liveKey: a live doc is its key; a gone doc, a project PM key, null and "" are the PM tab (null)', () => {
  assert.equal(chatOwner.liveKey('doc-city', DOCS), 'doc-city');
  assert.equal(chatOwner.liveKey('doc-gone', DOCS), null);
  assert.equal(chatOwner.liveKey('ppm:racer', DOCS), null);
  assert.equal(chatOwner.liveKey(null, DOCS), null);
  assert.equal(chatOwner.liveKey('', DOCS), null);
});

test('chatTitle: "PM tab" for null, the title for a live doc, null for a gone one', () => {
  assert.equal(chatOwner.chatTitle(null, DOCS), 'PM tab');
  assert.equal(chatOwner.chatTitle('doc-city', DOCS), 'Demo City: Immersion list');
  assert.equal(chatOwner.chatTitle('doc-gone', DOCS), null);
});

test('deliveryFor: the main PM, with the doc id to tag the entry (null for the PM tab and a gone chat)', () => {
  assert.deepEqual(chatOwner.deliveryFor('doc-city', DOCS), { target: 'main', docId: 'doc-city' });
  assert.deepEqual(chatOwner.deliveryFor(null, DOCS), { target: 'main', docId: null });
  assert.deepEqual(chatOwner.deliveryFor('doc-gone', DOCS), { target: 'main', docId: null });
});

test('groupKey: null and "" are the same group; any other key is its own string', () => {
  assert.equal(chatOwner.groupKey(null), '');
  assert.equal(chatOwner.groupKey(''), '');
  assert.equal(chatOwner.groupKey('doc-city'), 'doc-city');
});

test('eventChat: the owner chat of an event\'s agent, or null', () => {
  assert.equal(chatOwner.eventChat({ agent: { chat: 'doc-city' } }), 'doc-city');
  assert.equal(chatOwner.eventChat({ agent: { chat: null } }), null);
  assert.equal(chatOwner.eventChat({ agent: {} }), null);
  assert.equal(chatOwner.eventChat({}), null);
});

// The migration (inferStartedIn): which start_agent call made an agent, by project and time.
const AGENT = { id: 'a-aaaaaa', name: 'city-lead', projectName: 'racer', projectPath: '/work/city-demo', mode: 'headed', createdAt: '2026-11-20T10:00:05.000Z' };

/** A start_agent tool row, as the transcript keeps it. */
function startRow(ts, input, docId) {
  return { role: 'tool', ts, text: 'start_agent', ...(docId ? { docId } : {}), tool: { name: 'mcp__anvil__start_agent', input } };
}

test('inferStartedIn: the chat of the start_agent call made the agent in the same project within 20 s', () => {
  const rows = [startRow('2026-11-20T10:00:00.000Z', { project: 'racer', task: 'x' }, 'doc-city')];
  const got = chatOwner.inferStartedIn([AGENT], rows, DOCS);
  assert.deepEqual(got.get('a-aaaaaa'), { chat: 'doc-city', source: 'migrated-started-in' });
});

test('inferStartedIn: the project may be named by its path; the nearest call wins', () => {
  const rows = [
    startRow('2026-11-20T09:59:50.000Z', { project: 'racer' }, 'doc-bench'),
    startRow('2026-11-20T10:00:01.000Z', { project: '/work/city-demo' }, 'doc-city'),
  ];
  assert.equal(chatOwner.inferStartedIn([AGENT], rows, DOCS).get('a-aaaaaa').chat, 'doc-city');
});

test('inferStartedIn: no call in time, or for another project, is migrated-none with no chat', () => {
  const late = [startRow('2026-11-20T10:01:00.000Z', { project: 'racer' }, 'doc-city')];
  assert.deepEqual(chatOwner.inferStartedIn([AGENT], late, DOCS).get('a-aaaaaa'), { chat: null, source: 'migrated-none' });
  const other = [startRow('2026-11-20T10:00:00.000Z', { project: 'anvil' }, 'doc-city')];
  assert.deepEqual(chatOwner.inferStartedIn([AGENT], other, DOCS).get('a-aaaaaa'), { chat: null, source: 'migrated-none' });
});

test('inferStartedIn: a call from the PM tab (no docId) or into a doc that is gone is migrated-none', () => {
  const tab = [startRow('2026-11-20T10:00:00.000Z', { project: 'racer' })];
  assert.deepEqual(chatOwner.inferStartedIn([AGENT], tab, DOCS).get('a-aaaaaa'), { chat: null, source: 'migrated-none' });
  const gone = [startRow('2026-11-20T10:00:00.000Z', { project: 'racer' }, 'doc-deleted')];
  assert.deepEqual(chatOwner.inferStartedIn([AGENT], gone, DOCS).get('a-aaaaaa'), { chat: null, source: 'migrated-none' });
});

test('inferStartedIn: only start_agent tool rows count (not other tools, not the owner\'s rows)', () => {
  const rows = [
    { role: 'tool', ts: '2026-11-20T10:00:00.000Z', docId: 'doc-city', tool: { name: 'mcp__anvil__send_to_agent', input: { project: 'racer' } } },
    { role: 'owner', ts: '2026-11-20T10:00:00.000Z', docId: 'doc-city', text: 'start it' },
  ];
  assert.equal(chatOwner.inferStartedIn([AGENT], rows, DOCS).get('a-aaaaaa').source, 'migrated-none');
});

test('formatEvent: names the agent\'s chat when there is a title, and is unchanged without one', () => {
  const ev = { kind: 'attention', agent: AGENT, text: 'Which way?' };
  assert.equal(formatEvent(ev), '[Anvil event] Agent "city-lead" (a-aaaaaa, project racer, headed) needs permission.\nWhich way?');
  assert.equal(formatEvent(ev, 'Demo City'), '[Anvil event] Agent "city-lead" (a-aaaaaa, project racer, headed, chat "Demo City") needs permission.\nWhich way?');
  assert.equal(formatEvent(ev, null), formatEvent(ev));
});

// The agents module with its owner chat: a stub for everything but the agent records and the PM's turn.
function agentsSetup({ records = [], pm = null, projectChat = null, rows = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-side-line-'));
  const proj = path.join(home, 'alpha');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(home, 'agents.json'), JSON.stringify({ agents: records, made: {} }));
  const logLines = [];
  const projectSets = []; // [project name, chat] for each setChat call on the projects stand-in
  const turn = pm || { inTurn: () => false, currentChat: () => null };
  const ctx = {
    config: { home, claudeBin: 'claude', repoDir: REPO, url: 'http://127.0.0.1:1', token: 't' },
    bus: new EventEmitter(),
    log: (msg) => logLines.push(msg),
    settings: { get: () => ({ agents: { defaultMode: 'headed', model: 'claude-sonnet-5-5' } }) },
    projects: {
      resolve: (name) => {
        if (name !== 'alpha') throw Object.assign(new Error(`unknown project: ${name}`), { status: 400 });
        return { name: 'alpha', path: proj };
      },
      chatOf: () => projectChat,
      setChat: (name, chat) => { projectSets.push([name, chat]); },
    },
    // A headed agent's tmux session is a stub: it starts, and no session is ever there.
    tmux: {
      newSession: async () => {},
      hasSession: async () => false,
      capture: async () => '',
      sendKeys: async () => {},
      sendText: async () => {},
      kill: async () => {},
    },
    docs: DOCS,
    pm: turn,
  };
  const agents = agentsModule.create(ctx);
  return { agents, home, logLines, projectSets, rows, cleanup: () => { agents.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

test('start: a chat given by id or title is the owner, from the explicit choice', async (t) => {
  const s = agentsSetup();
  t.after(() => s.cleanup());
  const byTitle = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'one', chat: 'bonsai benchmark' });
  assert.equal(byTitle.chat, 'doc-bench');
  assert.equal(byTitle.chatSource, 'explicit');
  const byId = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'two', chat: 'doc-city' });
  assert.equal(byId.chat, 'doc-city');
});

test('start: "pm" and null are the PM tab, explicitly', async (t) => {
  const s = agentsSetup();
  t.after(() => s.cleanup());
  const tab = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'tab', chat: 'pm' });
  assert.deepEqual([tab.chat, tab.chatSource], [null, 'explicit']);
  const nul = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'nul', chat: null });
  assert.deepEqual([nul.chat, nul.chatSource], [null, 'explicit']);
});

test('start: a chat that does not exist is a 400, and no agent is made', async (t) => {
  const s = agentsSetup();
  t.after(() => s.cleanup());
  await assert.rejects(s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', chat: 'no such doc' }), (err) => err.status === 400);
  assert.equal(s.agents.list().length, 0);
});

test('start: a project PM chat is refused for now', async (t) => {
  const s = agentsSetup();
  t.after(() => s.cleanup());
  await assert.rejects(s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', chat: 'ppm:alpha' }), (err) => err.status === 400 && err.message === 'project PMs are not built yet');
  assert.equal(s.agents.list().length, 0);
});

test('start from the PM: the chat of the PM turn in flight, and the PM tab when that turn has none', async (t) => {
  const inDoc = agentsSetup({ pm: { inTurn: () => true, currentChat: () => 'doc-city' } });
  t.after(() => inDoc.cleanup());
  const a = await inDoc.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'pm-doc', from: 'pm' });
  assert.deepEqual([a.chat, a.chatSource], ['doc-city', 'started-in']);

  const inTab = agentsSetup({ pm: { inTurn: () => true, currentChat: () => null }, projectChat: 'doc-bench' });
  t.after(() => inTab.cleanup());
  const b = await inTab.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'pm-tab', from: 'pm' });
  assert.deepEqual([b.chat, b.chatSource], [null, 'started-in'], 'the turn was in the PM tab, so the project default does not apply');
});

test('start from the app (no from): a PM turn in flight is not used for the owner chat', async (t) => {
  const s = agentsSetup({ pm: { inTurn: () => true, currentChat: () => 'doc-city' } });
  t.after(() => s.cleanup());
  const a = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'ui' });
  assert.deepEqual([a.chat, a.chatSource], [null, 'none']);
});

test('start: the project default chat when it exists; a default that is gone is the PM tab', async (t) => {
  const s = agentsSetup({ projectChat: 'doc-city' });
  t.after(() => s.cleanup());
  const a = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'dflt' });
  assert.deepEqual([a.chat, a.chatSource], ['doc-city', 'project']);

  const gone = agentsSetup({ projectChat: 'doc-deleted' });
  t.after(() => gone.cleanup());
  const b = await gone.agents.start({ project: 'alpha', mode: 'headed', task: 'x', name: 'gone' });
  assert.deepEqual([b.chat, b.chatSource], [null, 'none']);
});

test('migrateChats: an agent saved with no chat gets its start chat from the transcript, once; a saved chat is left alone', (t) => {
  const old = { ...AGENT, status: 'waiting' }; // no chat field at all: saved before owner chats
  const kept = { ...AGENT, id: 'a-bbbbbb', name: 'kept', chat: 'doc-bench', chatSource: 'explicit' };
  const alone = { ...AGENT, id: 'a-cccccc', name: 'alone', projectName: 'alpha', projectPath: '/work/alpha', createdAt: '2026-11-21T09:00:10.000Z' };
  const rows = [
    startRow('2026-11-20T10:00:00.000Z', { project: 'racer' }, 'doc-city'),
    startRow('2026-11-21T09:00:00.000Z', { project: 'alpha' }, 'doc-deleted'),
  ];
  const s = agentsSetup({ records: [old, kept, alone] });
  t.after(() => s.cleanup());
  s.agents.migrateChats(rows);
  assert.deepEqual([s.agents.get('a-aaaaaa').chat, s.agents.get('a-aaaaaa').chatSource], ['doc-city', 'migrated-started-in']);
  assert.deepEqual([s.agents.get('a-bbbbbb').chat, s.agents.get('a-bbbbbb').chatSource], ['doc-bench', 'explicit']);
  assert.deepEqual([s.agents.get('a-cccccc').chat, s.agents.get('a-cccccc').chatSource], [null, 'migrated-none']);
  assert.equal(s.logLines.length, 2, 'one line per agent assigned');

  // Saved to disk, so a restart sees the field and does nothing more.
  const saved = JSON.parse(fs.readFileSync(path.join(s.home, 'agents.json'), 'utf8')).agents;
  assert.equal(saved.find((a) => a.id === 'a-aaaaaa').chat, 'doc-city');
  s.agents.migrateChats(rows);
  assert.equal(s.logLines.length, 2, 'the second run changes nothing');
});

/** Every file under a folder, with its text, so a test can see that nothing was written. */
function snapshot(dir, prefix = '') {
  const out = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.join(prefix, e.name);
    if (e.isDirectory()) Object.assign(out, snapshot(path.join(dir, e.name), rel));
    else out[rel] = fs.readFileSync(path.join(dir, e.name), 'utf8');
  }
  return out;
}

test('scripts/agent-chats.js: lists the live agents with their chats, and writes nothing', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-agent-chats-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const base = { projectPath: '/work/city-demo', mode: 'headed', createdAt: '2026-11-20T10:00:05.000Z', projectName: 'racer' };
  const records = [
    { ...base, id: 'a-aaaaaa', name: 'city-lead', status: 'waiting' },
    { ...base, id: 'a-bbbbbb', name: 'bench', status: 'working', chat: 'doc-bench', chatSource: 'explicit' },
    { ...base, id: 'a-cccccc', name: 'finished', status: 'done' },
    { ...base, id: 'a-dddddd', name: 'gone', status: 'waiting', chat: 'doc-deleted', chatSource: 'explicit' },
  ];
  fs.writeFileSync(path.join(home, 'agents.json'), JSON.stringify({ agents: records, made: {} }));
  fs.mkdirSync(path.join(home, 'docs', 'doc-city'), { recursive: true });
  fs.writeFileSync(path.join(home, 'docs', 'doc-city', 'doc.json'), JSON.stringify({ id: 'doc-city', title: 'Demo City' }));
  fs.mkdirSync(path.join(home, 'docs', 'doc-bench'), { recursive: true });
  fs.writeFileSync(path.join(home, 'docs', 'doc-bench', 'doc.json'), JSON.stringify({ id: 'doc-bench', title: 'Bonsai benchmark' }));
  fs.mkdirSync(path.join(home, 'pm'));
  fs.writeFileSync(path.join(home, 'pm', 'transcript.jsonl'), `${JSON.stringify(startRow('2026-11-20T10:00:00.000Z', { project: 'racer' }, 'doc-city'))}\nnot json\n`);

  const before = snapshot(home);
  const out = execFileSync(process.execPath, [SCRIPT, '--home', home], { encoding: 'utf8' });
  assert.deepEqual(snapshot(home), before, 'nothing was written');

  const lines = out.trimEnd().split('\n');
  assert.equal(lines[0], `Agents waiting or working in ${home}: 3. Read only: nothing is written.`);
  const rowOf = (id) => lines.find((l) => l.startsWith(id));
  assert.match(rowOf('a-aaaaaa'), /"Demo City" \[doc-city\]\s+migrated-started-in$/);
  assert.match(rowOf('a-bbbbbb'), /"Bonsai benchmark" \[doc-bench\]\s+explicit$/);
  assert.match(rowOf('a-dddddd'), /PM tab \(doc-deleted is gone\)\s+explicit$/);
  assert.equal(rowOf('a-cccccc'), undefined, 'a finished agent is not listed');
  assert.match(lines[lines.length - 1], /^1 of them have no chat field yet/);
});

test('scripts/agent-chats.js: no --home is a usage error', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: node scripts\/agent-chats\.js --home/);
});

test('sameKey: two keys name one chat; null and empty mean the PM tab, and a doc is never the PM tab', () => {
  assert.equal(chatOwner.sameKey(null, null), true, 'PM tab and PM tab');
  assert.equal(chatOwner.sameKey(undefined, ''), true, 'no key and an empty key are both the PM tab');
  assert.equal(chatOwner.sameKey('doc-aaaaaaaaaaaa', 'doc-aaaaaaaaaaaa'), true);
  assert.equal(chatOwner.sameKey('doc-aaaaaaaaaaaa', 'doc-bbbbbbbbbbbb'), false);
  assert.equal(chatOwner.sameKey('doc-aaaaaaaaaaaa', null), false, 'a doc chat is not the PM tab');
  assert.equal(chatOwner.sameKey('ppm:demo', 'doc-aaaaaaaaaaaa'), false, 'a project PM key is its own chat');
});

test('confirmed: a guessed migration is not confirmed; every other source is', () => {
  assert.equal(chatOwner.confirmed('migrated-started-in'), false);
  assert.equal(chatOwner.confirmed('migrated-none'), false);
  assert.equal(chatOwner.confirmed('migrated-confirmed'), true);
  assert.equal(chatOwner.confirmed('explicit'), true);
  assert.equal(chatOwner.confirmed('started-in'), true);
  assert.equal(chatOwner.confirmed(undefined), true);
});

test('overridesFor: an agent entry wins, a project entry covers the agents of that project with no entry, "pm" is the PM tab', () => {
  const agents = [
    { id: 'a-111111', projectName: 'racer' },
    { id: 'a-222222', projectName: 'racer' },
    { id: 'a-333333', projectName: 'alpha' },
    { id: 'a-444444', projectName: 'alpha' },
  ];
  const ov = {
    projects: { 'racer': 'doc-city', alpha: 'pm' },
    agents: { 'a-222222': { name: 'bench', chat: 'doc-bench' }, 'a-444444': { name: 'pm-one', chat: 'pm' } },
  };
  const got = chatOwner.overridesFor(ov, agents, DOCS);
  assert.deepEqual(got.agents.get('a-111111'), { chat: 'doc-city', source: 'migrated-confirmed' }, 'the project entry covers it');
  assert.deepEqual(got.agents.get('a-222222'), { chat: 'doc-bench', source: 'migrated-confirmed' }, 'the agent entry wins over the project');
  assert.deepEqual(got.agents.get('a-333333'), { chat: null, source: 'migrated-confirmed' }, 'a project with "pm" gives the PM tab');
  assert.deepEqual(got.agents.get('a-444444'), { chat: null, source: 'migrated-confirmed' });
  assert.deepEqual(got.projects.get('racer'), 'doc-city');
  assert.deepEqual(got.projects.get('alpha'), null);
});

test('overridesFor: a doc that is gone is reported and not applied; an agent with such an entry is left to inference', () => {
  const warnings = [];
  const agents = [{ id: 'a-111111', projectName: 'racer' }, { id: 'a-222222', projectName: 'racer' }];
  const ov = {
    projects: { 'racer': 'doc-deleted' },
    agents: { 'a-222222': { chat: 'doc-deleted' } },
  };
  const got = chatOwner.overridesFor(ov, agents, DOCS, (msg) => warnings.push(msg));
  assert.equal(got.agents.size, 0, 'neither agent gets the gone doc, and the project entry does not reach them');
  assert.equal(got.projects.size, 0);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /project racer: .* not applied/);
  assert.match(warnings[1], /agent a-222222: .* not applied/);
});

test('overridesFor: nothing given, or a value of the wrong kind, changes nothing', () => {
  const agents = [{ id: 'a-111111', projectName: 'racer' }];
  assert.equal(chatOwner.overridesFor(null, agents, DOCS).agents.size, 0);
  assert.equal(chatOwner.overridesFor('nope', agents, DOCS).agents.size, 0);
  assert.equal(chatOwner.overridesFor({ agents: { 'a-111111': 'doc-city' } }, agents, DOCS, () => {}).agents.size, 0);
});

test('migrateChats: the PM\'s overrides win over inference, project entries cover the rest and set the project default, the file is renamed once', (t) => {
  const base = { mode: 'headed', status: 'waiting', projectPath: '/work/city-demo', createdAt: '2026-11-20T10:00:05.000Z' };
  const records = [
    { ...base, id: 'a-111111', name: 'by-project', projectName: 'racer' },
    { ...base, id: 'a-222222', name: 'by-agent', projectName: 'racer' },
    { ...base, id: 'a-333333', name: 'pm-tab', projectName: 'racer' },
    { ...base, id: 'a-444444', name: 'gone-entry', projectName: 'racer' },
    { ...base, id: 'a-555555', name: 'never-listed', projectName: 'other-project', projectPath: '/work/other' },
  ];
  const rows = [startRow('2026-11-20T10:00:00.000Z', { project: 'racer' }, 'doc-bench')];
  const s = agentsSetup({ records });
  t.after(() => s.cleanup());
  fs.writeFileSync(path.join(s.home, 'agent-chat-overrides.json'), JSON.stringify({
    projects: { 'racer': 'doc-city' },
    agents: {
      'a-222222': { name: 'by-agent', chat: 'doc-bench' },
      'a-333333': { name: 'pm-tab', chat: 'pm' },
      'a-444444': { name: 'gone-entry', chat: 'doc-deleted' },
    },
  }));
  s.agents.migrateChats(rows);

  const at = (id) => [s.agents.get(id).chat, s.agents.get(id).chatSource];
  assert.deepEqual(at('a-111111'), ['doc-city', 'migrated-confirmed'], 'no entry of its own: the project entry');
  assert.deepEqual(at('a-222222'), ['doc-bench', 'migrated-confirmed'], 'its own entry, not the project one');
  assert.deepEqual(at('a-333333'), [null, 'migrated-confirmed'], '"pm" is the PM tab, confirmed');
  assert.deepEqual(at('a-444444'), ['doc-bench', 'migrated-started-in'], 'a gone doc falls back to the transcript');
  assert.deepEqual(at('a-555555'), [null, 'migrated-none'], 'an agent with no entry and no start call is inferred as before');
  assert.deepEqual(s.projectSets, [['racer', 'doc-city']], 'the project had no default, so the file sets it');
  assert.ok(s.logLines.some((l) => /agent a-444444: .*not applied/.test(l)), 'the gone doc is logged');
  assert.ok(s.logLines.some((l) => /a-111111 \(by-project\) owner chat: .* \(migrated-confirmed\)$/.test(l)), 'one line per agent with its source');

  assert.equal(fs.existsSync(path.join(s.home, 'agent-chat-overrides.json')), false, 'the file is gone from its name');
  assert.equal(fs.existsSync(path.join(s.home, 'agent-chat-overrides.applied.json')), true, 'and kept under the applied name');
  s.projectSets.length = 0;
  s.agents.migrateChats(rows);
  assert.deepEqual(s.projectSets, [], 'a second start does not apply it again');
});

test('migrateChats: a project that already has a default keeps it', (t) => {
  const base = { mode: 'headed', status: 'waiting', projectPath: '/work/city-demo', createdAt: '2026-11-20T10:00:05.000Z', projectName: 'racer' };
  const s = agentsSetup({ records: [{ ...base, id: 'a-111111', name: 'one' }], projectChat: 'doc-bench' });
  t.after(() => s.cleanup());
  fs.writeFileSync(path.join(s.home, 'agent-chat-overrides.json'), JSON.stringify({ projects: { 'racer': 'doc-city' } }));
  s.agents.migrateChats([]);
  assert.deepEqual(s.projectSets, [], 'the existing default stays');
  assert.equal(s.agents.get('a-111111').chat, 'doc-city', 'the agent still takes the project entry');
});

test('migrateChats: a file that is not a JSON object is logged and ignored, and stays where it is', (t) => {
  const base = { mode: 'headed', status: 'waiting', projectPath: '/work/city-demo', createdAt: '2026-11-20T10:00:05.000Z', projectName: 'racer' };
  const rows = [startRow('2026-11-20T10:00:00.000Z', { project: 'racer' }, 'doc-city')];
  const s = agentsSetup({ records: [{ ...base, id: 'a-111111', name: 'one' }] });
  t.after(() => s.cleanup());
  fs.writeFileSync(path.join(s.home, 'agent-chat-overrides.json'), '{ not json');
  s.agents.migrateChats(rows);
  assert.deepEqual([s.agents.get('a-111111').chat, s.agents.get('a-111111').chatSource], ['doc-city', 'migrated-started-in'], 'inference as if there were no file');
  assert.ok(s.logLines.some((l) => /agent-chat-overrides\.json ignored/.test(l)));
  assert.equal(fs.existsSync(path.join(s.home, 'agent-chat-overrides.json')), true, 'not renamed');
  assert.deepEqual(s.projectSets, []);
});

test('setChat: moves where the next events go, confirms the owner, and names it; "pm" is the PM tab; a bad chat changes nothing', (t) => {
  const records = [{ ...AGENT, status: 'waiting', chat: null, chatSource: 'migrated-started-in' }];
  const s = agentsSetup({ records });
  t.after(() => s.cleanup());
  const before = s.agents.get('a-aaaaaa');
  assert.deepEqual([before.chatConfirmed, before.chatTitle], [false, 'PM tab'], 'a guessed owner is not confirmed');
  const moved = s.agents.setChat('a-aaaaaa', 'bonsai benchmark');
  assert.deepEqual([moved.chat, moved.chatSource, moved.chatConfirmed, moved.chatTitle], ['doc-bench', 'explicit', true, 'Bonsai benchmark']);
  assert.equal(s.agents.get('a-aaaaaa').chat, 'doc-bench', 'it is saved');
  const tab = s.agents.setChat('city-lead', 'pm');
  assert.deepEqual([tab.chat, tab.chatSource, tab.chatTitle], [null, 'explicit', 'PM tab']);
  assert.throws(() => s.agents.setChat('a-aaaaaa', 'no such doc'), (err) => err.status === 400);
  assert.throws(() => s.agents.setChat('a-aaaaaa'), (err) => err.status === 400 && /chat is required/.test(err.message));
  assert.equal(s.agents.get('a-aaaaaa').chat, null, 'a refused change saves nothing');
  assert.throws(() => s.agents.setChat('ghost', 'pm'), (err) => err.status === 400);
});

test('scripts/agent-chats.js --overrides: the list shows the confirmed owners, the file is only read', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-agent-chats-ov-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const base = { projectPath: '/work/city-demo', mode: 'headed', createdAt: '2026-11-20T10:00:05.000Z', projectName: 'racer', status: 'waiting' };
  fs.writeFileSync(path.join(home, 'agents.json'), JSON.stringify({ agents: [
    { ...base, id: 'a-aaaaaa', name: 'city-lead' },
    { ...base, id: 'a-bbbbbb', name: 'bench-lead' },
  ], made: {} }));
  fs.mkdirSync(path.join(home, 'docs', 'doc-city'), { recursive: true });
  fs.writeFileSync(path.join(home, 'docs', 'doc-city', 'doc.json'), JSON.stringify({ id: 'doc-city', title: 'Demo City' }));
  fs.mkdirSync(path.join(home, 'docs', 'doc-bench'), { recursive: true });
  fs.writeFileSync(path.join(home, 'docs', 'doc-bench', 'doc.json'), JSON.stringify({ id: 'doc-bench', title: 'Bonsai benchmark' }));
  const ovFile = path.join(home, 'overrides.json');
  fs.writeFileSync(ovFile, JSON.stringify({ projects: { 'racer': 'doc-city' }, agents: { 'a-bbbbbb': { chat: 'pm' } } }));
  const before = snapshot(home);
  const out = execFileSync(process.execPath, [SCRIPT, '--home', home, '--overrides', ovFile], { encoding: 'utf8' });
  assert.deepEqual(snapshot(home), before, 'nothing was written or renamed');
  const lines = out.trimEnd().split('\n');
  assert.match(lines[1], /^Overrides from .*overrides\.json: 2 agents with a confirmed chat\.$/);
  const rowOf = (id) => lines.find((l) => l.startsWith(id));
  assert.match(rowOf('a-aaaaaa'), /"Demo City" \[doc-city\]\s+migrated-confirmed$/);
  assert.match(rowOf('a-bbbbbb'), /PM tab\s+migrated-confirmed$/);
});

/** The projects module with one project (alpha, a folder under a temp home) and the docs stand-in. */
function projectsSetup(docs = DOCS) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-project-chats-'));
  const alpha = path.join(home, 'alpha');
  fs.mkdirSync(alpha);
  fs.writeFileSync(path.join(home, 'projects-extra.json'), JSON.stringify([alpha]));
  const bus = new EventEmitter();
  const sent = [];
  bus.on('projects', (list) => sent.push(list));
  const projects = require('../server/projects.js').create({
    config: { home, env: {} },
    settings: { get: () => ({}) },
    bus,
    log: () => {},
    agents: null,
    docs,
  });
  return { projects, home, sent, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('projects chat: the default chat is saved by name; a title or id is resolved; "pm" and null clear it', (t) => {
  const p = projectsSetup();
  t.after(() => p.cleanup());
  assert.equal(p.projects.chatOf('alpha'), null, 'nothing saved yet: the PM tab');
  assert.deepEqual(p.projects.setChat('alpha', 'bonsai benchmark'), { ok: true, project: 'alpha', chat: 'doc-bench' });
  assert.equal(p.projects.chatOf('alpha'), 'doc-bench');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(p.home, 'project-chats.json'), 'utf8')), { alpha: 'doc-bench' });
  assert.equal(p.projects.list().find((x) => x.name === 'alpha').chat, 'doc-bench', 'the project payload carries it');
  assert.equal(p.sent.length, 1, 'the projects update goes out on the change');
  assert.equal(p.sent[0].find((x) => x.name === 'alpha').chat, 'doc-bench');

  assert.deepEqual(p.projects.setChat('alpha', 'doc-city'), { ok: true, project: 'alpha', chat: 'doc-city' });
  assert.deepEqual(p.projects.setChat(path.join(p.home, 'alpha'), 'pm'), { ok: true, project: 'alpha', chat: null }, 'a folder path names the project too');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(p.home, 'project-chats.json'), 'utf8')), {}, 'the PM tab is no entry');
  assert.equal(p.projects.chatOf('alpha'), null);
  assert.deepEqual(p.projects.setChat('alpha', null), { ok: true, project: 'alpha', chat: null });
});

test('projects chat: a default whose doc is gone reads as the PM tab; the file is left as it is', (t) => {
  const p = projectsSetup();
  t.after(() => p.cleanup());
  fs.writeFileSync(path.join(p.home, 'project-chats.json'), JSON.stringify({ alpha: 'doc-deleted' }));
  assert.equal(p.projects.chatOf('alpha'), null);
  assert.equal(p.projects.list().find((x) => x.name === 'alpha').chat, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(p.home, 'project-chats.json'), 'utf8')), { alpha: 'doc-deleted' });
});

test('projects chat: an unknown doc is 400, an unknown project 404, a missing chat or project 400, a project PM key 400', (t) => {
  const p = projectsSetup();
  t.after(() => p.cleanup());
  assert.throws(() => p.projects.setChat('alpha', 'no such doc'), (err) => err.status === 400);
  assert.throws(() => p.projects.setChat('nope', 'pm'), (err) => err.status === 404 && err.message === 'unknown project: nope');
  assert.throws(() => p.projects.setChat('alpha'), (err) => err.status === 400 && /chat is required/.test(err.message));
  assert.throws(() => p.projects.setChat('', 'pm'), (err) => err.status === 400);
  assert.throws(() => p.projects.setChat('alpha', 'ppm:alpha'), (err) => err.status === 400 && err.message === 'project PMs are not built yet');
  assert.equal(fs.existsSync(path.join(p.home, 'project-chats.json')), false, 'nothing was saved');
  assert.equal(p.sent.length, 0);
});
