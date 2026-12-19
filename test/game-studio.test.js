'use strict';
// Game Studio, stage 1: the data model (server/studio/game.mjs). The template, addresses, set, get, remove, the limits, atomic
// persistence and reload, project scoping, the stage, the message log, and the switcher's game mode (set_mode, the presence
// check). Everything runs in temp folders; nothing touches a real Anvil home.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.join(__dirname, '..');
const game = () => import(path.join(REPO, 'server', 'studio', 'game.mjs'));

/** A fresh games folder in the OS temp area, and a store on it. Events are collected in events. */
async function fresh(extra = {}) {
  const { createGameStore } = await game();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-game-studio-test-'));
  const events = [];
  const store = createGameStore({ dir: path.join(dir, 'games'), onChange: (ev) => events.push(ev), ...extra });
  return { store, dir: path.join(dir, 'games'), events };
}

test('template: fourteen Blockout sections, in order, with their hints and keywords, and 45 items', async () => {
  const { TEMPLATE, STAGES, READY } = await game();
  assert.deepEqual(TEMPLATE.map((s) => s[0]), [
    'pitch', 'fantasy', 'loop', 'controls', 'kit', 'enemies', 'world', 'progression', 'ui', 'audio', 'tech', 'cuts', 'decisions', 'questions',
  ]);
  assert.equal(TEMPLATE.reduce((n, s) => n + s[4].length, 0), 45, 'the template has 45 items');
  for (const [id, title, hint, keywords, items] of TEMPLATE) {
    assert.ok(title && hint, `${id} has a title and a hint`);
    assert.ok(keywords.length > 0, `${id} has keywords`);
    assert.ok(items.length > 0, `${id} has items`);
    for (const [iid, ititle, ihint] of items) assert.ok(/^[a-z0-9][a-z0-9-]{0,39}$/.test(iid) && ititle && ihint, `${id}/${iid} is complete`);
  }
  const loop = TEMPLATE.find((s) => s[0] === 'loop');
  assert.deepEqual(loop[4].map((i) => i[0]), ['s30', 'm5', 'session', 'first-session'], 'the core loop has 30 s, 5 min, session and first session');
  assert.deepEqual(STAGES, ['blockout', 'assets', 'animation', 'look', 'audio', 'performance', 'ship']);
  assert.deepEqual(READY, ['blockout'], 'only Blockout works in stage 1');
});

test('create: a game starts from the template, becomes the current one, and has the hooks', async () => {
  const { store, dir, events } = await fresh();
  const g = store.create('Strawling Hunt');
  assert.equal(g.id, 'g-strawling-hunt');
  assert.equal(g.stage, 'blockout');
  assert.equal(g.rev, 1);
  assert.deepEqual(g.pm, { key: 'gpm:g-strawling-hunt', state: 'none' });
  assert.equal(g.engine, null, 'the Vibe engine hook is reserved');
  assert.deepEqual(g.backends, {}, 'the Blender back end hook is reserved');
  assert.equal(g.sections.length, 14);
  const enemies = g.sections.find((s) => s.id === 'enemies');
  assert.equal(enemies.items.find((i) => i.id === 'roster').status, 'todo');
  assert.equal(enemies.items.find((i) => i.id === 'roster').text, '');
  assert.match(enemies.items.find((i) => i.id === 'roster').hint, /does/i);
  assert.equal(g.checks.blockout.length, 5, 'the blockout checks start todo');
  assert.equal(store.current(), 'g-strawling-hunt');
  assert.ok(fs.existsSync(path.join(dir, 'g-strawling-hunt', 'game.json')));
  assert.deepEqual(events, [{ game: 'g-strawling-hunt', rev: 1, list: true }]);
});

test('create: the id is a slug of the name, made unique with a number; a name is required', async () => {
  const { store } = await fresh();
  assert.equal(store.create('Tiny Blocks!').id, 'g-tiny-blocks');
  assert.equal(store.create('Tiny blocks').id, 'g-tiny-blocks-2');
  assert.equal(store.create('Ünïcode Ünïcode').id.startsWith('g-'), true);
  assert.throws(() => store.create('   '), /needs a name/);
  assert.throws(() => store.create('x'.repeat(81)), /characters; the most is 80/);
});

test('create: forty projects at most', async () => {
  const { store } = await fresh();
  for (let i = 0; i < 40; i += 1) store.create(`Game ${i}`);
  assert.throws(() => store.create('One more'), (err) => err.status === 400 && /40 game projects/.test(err.message));
  assert.equal(store.list().length, 40);
});

test('addresses: blockout, blockout/<section>, blockout/<section>/<item>; anything else is refused with the choices', async () => {
  const { parseAddress } = await game();
  assert.deepEqual(parseAddress('blockout'), { root: 'blockout', section: null, item: null });
  assert.deepEqual(parseAddress('blockout/enemies'), { root: 'blockout', section: 'enemies', item: null });
  assert.deepEqual(parseAddress(' /blockout/enemies/strawling/ '), { root: 'blockout', section: 'enemies', item: 'strawling' });
  assert.deepEqual(parseAddress('BLOCKOUT/Enemies/Bosses'), { root: 'blockout', section: 'enemies', item: 'bosses' }, 'case is ignored');
  assert.throws(() => parseAddress('blockout/enemies/a_b'), /not a valid id/);
  assert.throws(() => parseAddress('blockout/enemies/x'.padEnd(60, 'y')), /not a valid id/);
  assert.throws(() => parseAddress('blockout/a/b/c'), /An address is blockout/);
  assert.throws(() => parseAddress('assets/models/hero'), /stage has no doc yet/);
  assert.deepEqual(parseAddress('checks/look/no-hue-only'), { root: 'checks', section: 'look', item: 'no-hue-only' });
  assert.deepEqual(parseAddress('checks'), { root: 'checks', section: null, item: null });
  assert.throws(() => parseAddress('checks/music/x'), /No stage "music"/);
  assert.throws(() => parseAddress('nowhere/x'), /starts with blockout/);
});

test('set: creates an item, updates its title, text and status, and appends to its text', async () => {
  const { store, events } = await fresh();
  const g = store.create('Addr');
  const made = store.set(g.id, { address: 'blockout/enemies/strawling', text: 'Hops on the spot.' });
  assert.deepEqual(made, { ok: true, address: 'blockout/enemies/strawling', created: true, rev: 2 });
  let item = store.get(g.id).sections.find((s) => s.id === 'enemies').items.find((i) => i.id === 'strawling');
  assert.equal(item.title, 'Strawling', 'a new item takes its title from its id');
  assert.equal(item.status, 'draft', 'a new item with text is a draft');
  const upd = store.set(g.id, { address: 'blockout/enemies/strawling', title: 'Strawling hopper', status: 'done' });
  assert.equal(upd.created, false);
  assert.equal(upd.rev, 3);
  store.set(g.id, { address: 'blockout/enemies/strawling', text: 'Lands soft.', append: true });
  item = store.get(g.id).sections.find((s) => s.id === 'enemies').items.find((i) => i.id === 'strawling');
  assert.equal(item.title, 'Strawling hopper');
  assert.equal(item.status, 'done');
  assert.equal(item.text, 'Hops on the spot.\nLands soft.');
  store.set(g.id, { address: 'blockout/enemies/strawling', text: 'Only this.' });
  assert.equal(store.get(g.id).sections.find((s) => s.id === 'enemies').items.find((i) => i.id === 'strawling').text, 'Only this.');
  assert.equal(events.at(-1).rev, 5, 'each change bumps the rev and tells the bus');
  assert.equal(events.at(-1).list, false, 'an item change is not a list change');
});

test('set: validation names what is valid, and a bad change changes nothing', async () => {
  const { store } = await fresh();
  const g = store.create('Valid');
  assert.throws(() => store.set(g.id, { address: 'blockout/enemys/x', text: 'a' }), (e) => e.status === 400 && /Sections: pitch, fantasy/.test(e.message));
  assert.throws(() => store.set(g.id, { address: 'blockout/enemies', text: 'a' }), /needs an item address/);
  assert.throws(() => store.set(g.id, { address: 'blockout/enemies/roster', status: 'later' }), /Status must be one of todo, draft, done/);
  assert.throws(() => store.set(g.id, { address: 'blockout/enemies/roster', title: 'x'.repeat(81) }), /the most is 80/);
  assert.throws(() => store.set(g.id, { address: 'blockout/enemies/roster', text: 'x'.repeat(4001) }), /the most is 4000/);
  assert.throws(() => store.set(g.id, { address: 'blockout/enemies/roster' }), /Nothing to change/);
  assert.throws(() => store.set(g.id, { address: 'blockout/enemies/roster', title: '  ' }), /cannot be empty/);
  const before = store.get(g.id).rev;
  store.set(g.id, { address: 'blockout/enemies/roster', text: 'x'.repeat(3000) });
  assert.throws(() => store.set(g.id, { address: 'blockout/enemies/roster', text: 'y'.repeat(1200), append: true }), /would be 4201 characters/);
  assert.equal(store.get(g.id).rev, before + 1, 'the refused append changed nothing');
  assert.equal(store.get(g.id).sections.find((s) => s.id === 'enemies').items.find((i) => i.id === 'roster').text.length, 3000);
});

test('limits: two hundred items to a section', async () => {
  const { store } = await fresh();
  const g = store.create('Full');
  // The template has one open question already.
  for (let i = 0; i < 199; i += 1) store.set(g.id, { address: 'blockout/questions/q-' + i, title: 'Q' + i });
  assert.equal(store.get(g.id).sections.find((s) => s.id === 'questions').items.length, 200);
  assert.throws(() => store.set(g.id, { address: 'blockout/questions/one-more', title: 'Over' }), /has 200 items already/);
});

test('get: an item gives its text (capped), a section its item lines without text, the doc its section index', async () => {
  const { store } = await fresh();
  const g = store.create('Read');
  assert.equal(store.read(g.id, 'blockout/enemies/roster'), 'blockout/enemies/roster [todo] Enemy list\n(no text yet) Hint: Each enemy in one line: what it does and what it teaches the player.');
  store.set(g.id, { address: 'blockout/enemies/roster', text: 'z'.repeat(2000) });
  const item = store.read(g.id, 'blockout/enemies/roster');
  assert.match(item.split('\n')[0], /^blockout\/enemies\/roster \[draft\] Enemy list$/);
  assert.ok(item.includes('the first 1500 shown'), 'the text is capped at 1500 characters');
  assert.ok(item.length < 1700);
  const section = store.read(g.id, 'blockout/enemies');
  assert.equal(section.split('\n')[0], 'blockout/enemies Enemies and dangers');
  assert.match(section, /^roster \[draft\] Enemy list$/m);
  assert.ok(!section.includes('zzzz'), 'a section never carries text');
  const doc = store.read(g.id, 'blockout');
  assert.equal(doc.split('\n').length, 15, 'the doc is its section index only: a header and 14 lines');
  assert.ok(!doc.includes('Hint'), 'no item text or hints in the index');
  assert.throws(() => store.read(g.id, 'blockout/enemies/nope'), /No item blockout\/enemies\/nope/);
  assert.match(store.read(g.id, 'checks/blockout'), /^checks\/blockout Blockout checks \(0\/5 done\)\npromise \[todo\] /);
  assert.equal(store.read(g.id, 'checks/blockout/promise').split('\n')[1], '(no evidence yet)');
});

test('checks: set the status and the evidence of a stage check; no new checks, no removals, no titles, no draft', async () => {
  const { store, events } = await fresh();
  const g = store.create('Checks');
  assert.deepEqual(store.set(g.id, { address: 'checks/blockout/blind-test', status: 'done', text: 'Two of three testers retried unprompted.' }), { ok: true, address: 'checks/blockout/blind-test', created: false, rev: 2 });
  const c = store.get(g.id).checks.blockout.find((x) => x.id === 'blind-test');
  assert.equal(c.status, 'done');
  assert.equal(c.text, 'Two of three testers retried unprompted.');
  store.set(g.id, { address: 'checks/blockout/blind-test', text: 'Third tester did too.', append: true });
  assert.equal(store.get(g.id).checks.blockout.find((x) => x.id === 'blind-test').text, 'Two of three testers retried unprompted.\nThird tester did too.');
  assert.match(store.read(g.id, 'checks/blockout'), /^checks\/blockout Blockout checks \(1\/5 done\)\n(?:.*\n)*blind-test \[done\] Someone new plays with no help: /);
  assert.ok(!store.read(g.id, 'checks/blockout').includes('Two of three'), 'a check list carries no evidence text');
  assert.match(store.read(g.id, 'checks/blockout/blind-test'), /^checks\/blockout\/blind-test \[done\] Someone new plays with no help: .*\nTwo of three/);
  assert.match(store.read(g.id, 'checks'), /^checks: the checks for each stage[^\n]*\nblockout 1\/5 done\nassets 0\/4 done/);
  assert.throws(() => store.set(g.id, { address: 'checks/blockout/new-one', status: 'done' }), /No check "new-one" in blockout/);
  assert.throws(() => store.set(g.id, { address: 'checks/blockout/promise', status: 'draft' }), /A check is todo or done/);
  assert.throws(() => store.set(g.id, { address: 'checks/blockout/promise', title: 'Renamed' }), /keep their titles/);
  assert.throws(() => store.set(g.id, { address: 'checks/blockout/promise' }), /Nothing to change/);
  assert.throws(() => store.set(g.id, { address: 'checks/blockout' }), /needs a check address/);
  assert.throws(() => store.remove(g.id, 'checks/blockout/promise'), /Checks are fixed/);
  assert.equal(store.set(g.id, { address: 'checks/ship/notes', status: 'done' }).address, 'checks/ship/notes', 'every stage is settable, not only blockout');
  assert.equal(events.at(-1).list, false, 'a check change is an item-level change');
});

test('checks: each game has its own; a check set in one never shows in another', async () => {
  const { store } = await fresh();
  const a = store.create('Check A');
  const b = store.create('Check B');
  store.set(a.id, { address: 'checks/blockout/budget', status: 'done' });
  assert.equal(store.get(a.id).checks.blockout.find((x) => x.id === 'budget').status, 'done');
  assert.equal(store.get(b.id).checks.blockout.find((x) => x.id === 'budget').status, 'todo');
  assert.match(store.read(b.id, 'checks'), /blockout 0\/5 done/);
  assert.equal(Object.keys(store.get(a.id).checks).length, 7, 'seven stages');
  // The per-stage counts add up to 26 (5, 4, 3, 3, 3, 4, 4), the number in the notes table; the brief said 27.
  assert.equal(Object.values(store.get(a.id).checks).reduce((n, l) => n + l.length, 0), 26, 'twenty-six checks');
});

test('remove: takes out one item; a section or the doc is refused', async () => {
  const { store } = await fresh();
  const g = store.create('Remove');
  const r = store.remove(g.id, 'blockout/enemies/roster');
  assert.deepEqual(r, { ok: true, address: 'blockout/enemies/roster', rev: 2 });
  assert.equal(store.get(g.id).sections.find((s) => s.id === 'enemies').items.some((i) => i.id === 'roster'), false);
  assert.throws(() => store.remove(g.id, 'checks/blockout/promise'), /Checks are fixed/);
  assert.throws(() => store.remove(g.id, 'blockout/enemies'), /needs an item address/);
  assert.throws(() => store.remove(g.id, 'blockout'), /needs an item address/);
  assert.throws(() => store.remove(g.id, 'blockout/enemies/roster'), /No item/);
});

test('persistence: a change is in game.json, written by rename, no temp file is left, and a new store reads it back', async () => {
  const { store, dir } = await fresh();
  const g = store.create('Keep');
  store.set(g.id, { address: 'blockout/tech/download', text: '40 MB at most.', status: 'draft' });
  store.rename(g.id, 'Keep Going');
  const { createGameStore } = await game();
  const again = createGameStore({ dir });
  const back = again.get(g.id);
  assert.equal(back.name, 'Keep Going');
  assert.equal(back.rev, 3);
  assert.equal(back.sections.find((s) => s.id === 'tech').items.find((i) => i.id === 'download').text, '40 MB at most.');
  assert.equal(again.current(), g.id, 'the current game survives a restart');
  assert.deepEqual(fs.readdirSync(path.join(dir, g.id)).sort(), ['game.json'], 'no temp file is left behind');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, g.id, 'game.json'), 'utf8')).pm.key, 'gpm:' + g.id);
});

test('a broken game file is not a game: it is skipped, never read from outside the folder', async () => {
  const { store, dir } = await fresh();
  const g = store.create('Fine');
  fs.mkdirSync(path.join(dir, 'g-broken'));
  fs.writeFileSync(path.join(dir, 'g-broken', 'game.json'), '{not json');
  assert.deepEqual(store.list().map((x) => x.id), [g.id]);
  assert.throws(() => store.get('../../etc'), /No game/);
  assert.throws(() => store.get('g-../x'), /No game/);
});

test('project scoping: two games never see each other, and a query for one never finds the other', async () => {
  const { store } = await fresh();
  const a = store.create('Alpha');
  const b = store.create('Beta');
  store.set(a.id, { address: 'blockout/enemies/dragon-kin', title: 'Dragon kin', text: 'Breathes fire at the player.' });
  assert.throws(() => store.read(b.id, 'blockout/enemies/dragon-kin'), /No item/);
  assert.equal(store.read(a.id, 'blockout/enemies/dragon-kin').split('\n')[0], 'blockout/enemies/dragon-kin [draft] Dragon kin');
  assert.match(store.where(b.id, 'dragon kin'), /nothing matches/, 'Beta has no dragon slot');
  assert.doesNotMatch(store.where(b.id, 'dragon kin'), /dragon-kin/);
  assert.match(store.where(a.id, 'dragon kin'), /update blockout\/enemies\/dragon-kin/);
  assert.equal(store.get(b.id).sections.find((s) => s.id === 'enemies').items.length, 2, 'Beta keeps its template items only');
  assert.equal(store.get(a.id).sections.find((s) => s.id === 'enemies').items.length, 3);
  assert.match(store.brief(b.id), /Game "Beta"/);
  assert.ok(!store.brief(b.id).includes('Alpha'));
});

test('resolve: by id or name (ignoring case), else the selected game, else the only one; several and none are named', async () => {
  const { store } = await fresh();
  assert.throws(() => store.resolve(), /no game projects yet/);
  const a = store.create('Alpha');
  assert.equal(store.resolve().id, a.id, 'the only game');
  const b = store.create('Beta');
  assert.equal(store.resolve().id, b.id, 'the selected one is the last made');
  assert.equal(store.resolve('alpha').id, a.id);
  assert.equal(store.resolve(a.id).id, a.id);
  assert.throws(() => store.resolve('Gamma'), /No game "Gamma"/);
  store.setCurrent(null);
  assert.throws(() => store.resolve(), /Name a game: g-alpha \(Alpha\), g-beta \(Beta\)/);
  assert.equal(store.setCurrent(a.id), a.id);
  assert.equal(store.resolve().id, a.id);
  assert.throws(() => store.setCurrent('g-nope'), /No game/);
});

test('stage: any stage can be selected; a stage that is not there is refused', async () => {
  const { store, events } = await fresh();
  const g = store.create('Stage');
  assert.deepEqual(store.setStage(g.id, 'ship'), { ok: true, stage: 'ship', rev: 2 });
  assert.equal(store.get(g.id).stage, 'ship');
  assert.equal(store.setStage(g.id, 'blockout').stage, 'blockout');
  assert.throws(() => store.setStage(g.id, 'music'), /Stage must be one of blockout, assets/);
  assert.equal(events.at(-1).list, true, 'a stage change changes the project list');
});

test('messages: appended to the log, read newest last, numbered, and checked', async () => {
  const { store, dir, events } = await fresh();
  const g = store.create('Talk');
  assert.deepEqual(store.message(g.id, { from: 'main', text: 'Keep the boss short.' }), { ok: true, n: 1 });
  assert.deepEqual(store.message(g.id, { from: 'project', text: 'Done. Want a phase two?' }), { ok: true, n: 2 });
  for (let i = 3; i <= 9; i += 1) store.message(g.id, { from: 'main', text: `m${i}` });
  const last = store.messages(g.id);
  assert.equal(last.length, 5, 'the default is the newest five');
  assert.deepEqual(last.map((m) => m.n), [5, 6, 7, 8, 9]);
  assert.equal(store.messages(g.id, 200).length, 9);
  assert.equal(store.messages(g.id, 1)[0].text, 'm9');
  assert.equal(store.messages(g.id)[0].from, 'main');
  assert.throws(() => store.message(g.id, { from: 'owner', text: 'hi' }), /from must be "main" or "project"/);
  assert.throws(() => store.message(g.id, { from: 'main', text: '' }), /needs text/);
  assert.throws(() => store.message(g.id, { from: 'main', text: 'x'.repeat(501) }), /the most is 500/);
  const lines = fs.readFileSync(path.join(dir, g.id, 'messages.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 9, 'one JSON line a message');
  assert.equal(JSON.parse(lines[0]).from, 'main');
  assert.equal(events.at(-1).msg, 9, 'a new message is told on the bus');
  assert.equal(events.at(-1).list, false);
});

test('messages: the log is read back by a new store (the log is kept)', async () => {
  const { store, dir } = await fresh();
  const g = store.create('Log');
  store.message(g.id, { from: 'main', text: 'one' });
  const { createGameStore } = await game();
  assert.equal(createGameStore({ dir }).messages(g.id)[0].text, 'one');
});

test('brief: the project PM starting context is short and names the three tools', async () => {
  const { store } = await fresh();
  const g = store.create('Brief Me');
  store.set(g.id, { address: 'blockout/pitch/promise', text: 'A strawling hunter.\nRuns on rope bridges.' });
  const text = store.brief(g.id);
  assert.ok(text.length < 1200, `brief is ${text.length} characters`);
  assert.match(text, /Idea: A strawling hunter\. Runs on rope bridges\./);
  assert.match(text, /Sections \(items\): pitch 4, fantasy 2/);
  assert.match(text, /Checks \(done\/total\): blockout 0\/5, assets 0\/4/);
  for (const tool of ['game_where', 'game_get', 'game_set']) assert.ok(text.includes(tool), tool);
});

test('rename and stage are checked; the list shows each project with its item count', async () => {
  const { store } = await fresh();
  const g = store.create('Old Name');
  assert.equal(store.rename(g.id, 'New Name').name, 'New Name');
  assert.throws(() => store.rename(g.id, ''), /needs a name/);
  const [row] = store.list();
  assert.deepEqual(Object.keys(row).sort(), ['id', 'items', 'name', 'rev', 'stage', 'updated']);
  assert.equal(row.items, 45, 'the template has 45 items');
});

test('the switcher: the game mode is a studio mode (set_mode and the presence check)', async () => {
  const { MODES } = await import(path.join(REPO, 'server', 'studio', 'workspace.mjs'));
  assert.ok(MODES.includes('game'));
  const { runAction } = await import(path.join(REPO, 'server', 'studio', 'registry.mjs'));
  const seen = [];
  assert.equal(await runAction({ setMode: (m) => (seen.push(m), 1) }, 'set_mode', { mode: 'game' }), 'Mode is now game.');
  assert.deepEqual(seen, ['game']);
  await assert.rejects(runAction({ setMode: () => 1 }, 'set_mode', { mode: 'office' }), /must be one of/);
  const presence = require(path.join(REPO, 'server', 'presence.js'));
  const p = presence.create({});
  p.set({ kind: 'studio', mode: 'game' });
  assert.equal(p.latestView().mode, 'game');
  assert.throws(() => p.set({ kind: 'studio', mode: 'office' }), /a studio view needs a mode/);
});

test('plain words: no template title, hint or check title has a jargon word we removed, an em dash, or a long title', async () => {
  const { TEMPLATE, CHECKS } = await game();
  // Jargon we took out of the text (a whole word, any case). Ids and search keywords still use some of them; that is fine.
  const BANNED = ['pillar', 'pillars', 'telegraph', 'telegraphs', 'slice proof', 'percentile', 'percentiles', 'p95', 'p99', 'unprompted',
    'affordance', 'scope cut', 'fantasy', 'root motion', 'pivot', 'drought', 'verb', 'verbs', 'HUD', 'blind test', 'blind reviewer', 'hue', 'recognised'];
  const texts = [];
  for (const [, title, hint, , items] of TEMPLATE) {
    texts.push(title, hint);
    for (const [, itemTitle, itemHint] of items) texts.push(itemTitle, itemHint);
  }
  for (const list of Object.values(CHECKS)) for (const [, title] of list) texts.push(title);
  for (const word of BANNED) {
    const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    for (const t of texts) assert.doesNotMatch(t, re, `"${word}" is jargon: ${t}`);
  }
  for (const t of texts) assert.doesNotMatch(t, /\u2014/, `no em dash, please: ${t}`);
  for (const [, title] of TEMPLATE.map((s) => [s[0], s[1]])) assert.ok(title.length < 80, `"${title}" is under 80 characters`);
  for (const [id, title, hint, , items] of TEMPLATE) {
    assert.ok(hint.length <= 130, `${id} hint is ${hint.length} characters`);
    for (const [iid, t] of items.map((i) => [i[0], i[1]])) assert.ok(t.length < 80, `${id}/${iid} title is under 80 characters`);
  }
});
