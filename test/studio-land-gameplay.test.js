'use strict';
// Tests for the gameplay markers of a land (gameplay.json, land-markers.mjs): the lenient loader (rows that cannot be used are
// dropped and counted; no file, no markers), the 3d_markers filters, 3d_marker_edit's actions with undo and redo, the patch
// operations written to edits.json and read again after a reload, the key the pages redraw on, the pointer text of an m:<id>
// selection, the probe and look text, and the gp_ layers. A made-up land (land-fixture.js) in temp folders; no browser is started.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeLand, GAMEPLAY } = require('./land-fixture');

const REPO = path.join(__dirname, '..');
const studio = (name) => import(path.join(REPO, 'server', 'studio', name));
const S = { open: [], homes: [], asks: [] };

// A studio on a new folder with the made-up land in it. gameplay: true writes the fixture's markers, an object writes that
// gameplay.json, and nothing leaves the land without one. ops, when given, is the land's edits.json.
async function fresh({ gameplay = true, ops } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-gameplay-'));
  S.homes.push(home);
  const dir = path.join(home, 'studio', 'lands', 'testland');
  writeLand(dir, { gameplay: gameplay === true ? true : false });
  if (gameplay && gameplay !== true) fs.writeFileSync(path.join(dir, 'gameplay.json'), typeof gameplay === 'string' ? gameplay : JSON.stringify(gameplay));
  if (ops) fs.writeFileSync(path.join(dir, 'edits.json'), JSON.stringify({ format: 1, land: 'testland', gameCommit: 'fixture', ops }), { mode: 0o600 });
  return open(home, dir);
}

// A studio on an existing home (a restart): the land is read again from its folder and edits.json.
async function open(home, dir) {
  const bus = new EventEmitter();
  bus.on('studio.image_op', (op) => {
    S.asks.push(op);
    S.studio.imageAnswer({ id: op.id, images: [], info: '' });
  });
  const { createStudio } = await studio('routes.mjs');
  const s = createStudio({ home, bus, clients: () => 1, mode: () => '3d', lookTimeout: 300 });
  S.studio = s;
  S.open.push(s);
  s.dir = dir || path.join(home, 'studio', 'lands', 'testland');
  return s;
}

async function reopen(s) {
  s.close();
  S.open = S.open.filter((x) => x !== s);
  const home = path.dirname(path.dirname(path.dirname(s.dir)));
  return open(home, s.dir);
}

const act = async (s, name, input, by = 'PM') => (await s.action(name, input, by)).result;
const land = (s) => s.publicState().land;
const layers = (s) => land(s).layers;
const list = (s) => land(s).markers.list;
const marker = (s, id) => list(s).find((m) => m.id === id);
const readEdits = (s) => JSON.parse(fs.readFileSync(path.join(s.dir, 'edits.json'), 'utf8'));
const bigInfo = { blob: 'x'.repeat(5000) };

after(() => {
  for (const s of S.open) s.close();
  for (const home of S.homes) fs.rmSync(home, { recursive: true, force: true });
});

// ---- the loader ---------------------------------------------------------------------------------------

test('the fixture markers load: all 11 categories, and the land summary counts them', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(list(s).length, GAMEPLAY.markers.length);
  assert.deepEqual(list(s).map((m) => m.id), GAMEPLAY.markers.map((m) => m.id));
  assert.ok(list(s).every((m) => m.edited === false));
  const summary = await act(s, '3d_get', {});
  assert.match(summary, /Gameplay markers: 11 \(npc 1, interact 1, spawn 1, trigger 1, event 1, pickup 1, spawnpoint 1, boss 1, quest 1, shop 1, other 1\)\./);
  assert.ok(!/Left out of gameplay/.test(summary));
});

test('a land with no gameplay.json has no markers: null on the page, no summary line, nothing else changes', async () => {
  const s = await fresh({ gameplay: false });
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(land(s).markers, null);
  assert.ok(!/Gameplay markers/.test(await act(s, '3d_get', {})));
  assert.match(await act(s, '3d_markers', {}), /This land has no gameplay markers/);
  const { defaultLayers } = await studio('land.mjs');
  assert.ok(Object.keys(defaultLayers()).includes('gp_npc'));
});

test('bad rows are dropped and counted; an unknown category becomes other; a bad zone leaves a point', async () => {
  const rows = [
    { id: 'ok_a', category: 'npc', label: 'A', x: 0, y: 0, z: 0 },
    { id: 'bad id', category: 'npc', x: 0, z: 0 }, // a space in the id
    { id: 'ok_b', category: 'npc', x: '5', z: 0 }, // a number as text
    { id: 'ok_c', category: 'npc', x: 900, z: 0 }, // far off the land
    { id: 'ok_a', category: 'npc', x: 1, z: 1 }, // the same id again
    { id: 'ok_d', category: 'npc', x: 1, z: 1, info: [1, 2] }, // info that is not an object
    { id: 'ok_e', category: 'npc', x: 1, z: 1, info: bigInfo }, // info over 4 KB
    null, // not a row
    { id: 'ok_f', category: 'dragon', label: 'Odd', x: 2, z: 2 },
    { id: 'ok_g', category: 'trigger', x: 3, z: 3, shape: [[0, 0], [1, 1]] },
    { id: 'ok_h', category: 'npc', x: 4, z: 4 }, // no y: the ground height
  ];
  const s = await fresh({ gameplay: JSON.stringify({ version: 1, markers: rows }) });
  await act(s, '3d_open_land', { name: 'testland' });
  assert.deepEqual(list(s).map((m) => m.id), ['ok_a', 'ok_f', 'ok_g', 'ok_h']);
  assert.equal(marker(s, 'ok_f').category, 'other');
  assert.equal(marker(s, 'ok_g').shape, null);
  assert.equal(marker(s, 'ok_g').category, 'trigger');
  assert.equal(typeof marker(s, 'ok_h').y, 'number');
  const summary = await act(s, '3d_get', {});
  assert.match(summary, /Gameplay markers: 4 \(npc 2, trigger 1, other 1\)\. Left out of gameplay\.json: 7\./);
  assert.match(await act(s, '3d_markers', { id: 'ok_g' }), /^m:ok_g trigger at 3, [-\d.]+, 3\.$/m);
});

test('a gameplay.json that is not JSON gives no markers, and the land still opens', async () => {
  const s = await fresh({ gameplay: '{not json' });
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(land(s).markers, null);
});

test('the cap: 20000 markers at most, the rest are counted as left out', async () => {
  const many = Array.from({ length: 20001 }, (_, i) => ({ id: `c${i}`, category: 'other', x: 0, z: 0 }));
  const s = await fresh({ gameplay: JSON.stringify({ markers: many }) });
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(list(s).length, 20000);
  assert.match(await act(s, '3d_get', {}), /Gameplay markers: 20000 \(other 20000\)\. Left out of gameplay\.json: 1\./);
});

// ---- 3d_markers ----------------------------------------------------------------------------------------

test('3d_markers: no filter lists all with a count per category; the filters narrow it', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  const all = await act(s, '3d_markers', {});
  assert.match(all, /^11 of 11 markers match\. By category: npc 1, interact 1, spawn 1, trigger 1, event 1, pickup 1, spawnpoint 1, boss 1, quest 1, shop 1, other 1\./);
  assert.match(all, /^ {2}m:npc_mara npc villager "Mara the baker" at 10, [-\d.]+, -16, facing 90 deg$/m);
  assert.match(await act(s, '3d_markers', { category: 'npc' }), /^1 of 11 markers match\. By category: npc 1\./);
  assert.match(await act(s, '3d_markers', { area: { x: -70, z: 40, w: 20, h: 20 } }), /^1 of 11 markers match\. By category: spawn 1\.\n {2}m:spawn_wolves/);
  assert.match(await act(s, '3d_markers', { area: { x: 0, z: 0, radius: 5 } }), /^1 of 11 markers match\. By category: spawnpoint 1\./);
  assert.match(await act(s, '3d_markers', { text: 'bread' }), /^1 of 11 markers match\. By category: npc 1\./);
  assert.match(await act(s, '3d_markers', { text: 'FAIR' }), /m:event_fair/);
  assert.match(await act(s, '3d_markers', { category: 'npc', text: 'bread', area: { x: 0, z: 0, w: 1, h: 1 } }), /^0 of 11 markers match\. By category: none\./);
  const two = await act(s, '3d_markers', { limit: 2 });
  assert.equal(two.split('\n').filter((l) => l.startsWith('  m:')).length, 2);
  assert.match(two, /and 9 more/);
});

test('3d_markers: id gives one marker in full with its info; refusals name the problem', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  const one = await act(s, '3d_markers', { id: 'm:npc_mara' });
  assert.match(one, /^m:npc_mara npc villager "Mara the baker" at 10, [-\d.]+, -16, facing 90 deg\.$/m);
  assert.match(one, /Info \{"dialogue":"Fresh bread!"\}\./);
  assert.match(await act(s, '3d_markers', { id: 'trigger_gate' }), /Zone corners \[\[-10,25\],\[10,25\],\[10,35\],\[-10,35\]\]\./);
  await assert.rejects(act(s, '3d_markers', { id: 'nope' }), /No marker m:nope on the land/);
  await assert.rejects(act(s, '3d_markers', { category: 'dragon' }), /"category" must be one of: npc/);
  await assert.rejects(act(s, '3d_markers', { area: { x: 0, z: 0, w: -1, h: 4 } }), /rectangle area takes/);
  await assert.rejects(act(s, '3d_markers', { limit: 0 }), /"limit" is 1 to 500/);
});

// ---- 3d_marker_edit: the actions, undo and the patch --------------------------------------------------

test('3d_marker_edit: move, set, add, delete and restore, each one undo step, with clear refusals', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  assert.match(await act(s, '3d_marker_edit', { action: 'move', id: 'm:npc_mara', x: 12, z: -14 }), /^Moved m:npc_mara to 12, [-\d.]+, -14\.$/);
  assert.equal(marker(s, 'npc_mara').x, 12);
  assert.equal(marker(s, 'npc_mara').edited, true);
  assert.equal(await act(s, '3d_marker_edit', { action: 'set', id: 'npc_mara', label: 'Mara', info: { dialogue: '', mood: 'happy' } }), 'Changed m:npc_mara: label, info.');
  assert.deepEqual(marker(s, 'npc_mara').info, { mood: 'happy' });
  await act(s, '3d_marker_edit', { action: 'set', id: 'interact_well', radius: null });
  assert.equal(marker(s, 'interact_well').radius, null);
  await act(s, '3d_marker_edit', { action: 'set', id: 'trigger_gate', shape: null });
  assert.equal(marker(s, 'trigger_gate').shape, null);
  assert.match(await act(s, '3d_marker_edit', { action: 'add', category: 'quest', kind: 'giver', label: 'New quest', x: 20, z: 20, info: { quest: 'nails' } }), /^Added marker m_new1 \(m:m_new1\), quest "New quest" at 20, [-\d.]+, 20\.$/);
  assert.equal(marker(s, 'm_new1').category, 'quest');
  assert.equal(marker(s, 'm_new1').source, 'studio');
  assert.equal(await act(s, '3d_marker_edit', { action: 'delete', id: 'other_note' }), 'Deleted m:other_note. Restore brings it back.');
  assert.equal(marker(s, 'other_note'), undefined);
  assert.equal(await act(s, '3d_marker_edit', { action: 'restore', id: 'other_note' }), 'Restored m:other_note to the file.');
  assert.equal(marker(s, 'other_note').edited, false);
  assert.equal(await act(s, '3d_marker_edit', { action: 'delete', id: 'm_new1' }), 'Deleted m:m_new1.');
  assert.equal(marker(s, 'm_new1'), undefined);
  const history = await act(s, 'history_list', {});
  for (const label of ['Move marker npc_mara', 'Edit marker npc_mara', 'Add marker "New quest"', 'Delete marker other_note', 'Restore marker other_note']) assert.ok(history.includes(label), label);

  await assert.rejects(act(s, '3d_marker_edit', { action: 'set', id: 'npc_mara', category: 'dragon' }), /"category" must be one of: npc/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'set', id: 'npc_mara', x: 3 }), /To change a place use move/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'set', id: 'npc_mara' }), /Pass what to change/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'set', id: 'npc_mara', radius: -3 }), /"radius" is a size in meters/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'set', id: 'trigger_gate', shape: [[0, 0], [1, 1]] }), /"shape" is 3 to 500 corners/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'set', id: 'npc_mara', info: JSON.parse('{"__proto__":1}') }), /An info key is 1 to 60/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'set', id: 'npc_mara', info: bigInfo }), /at most 4 KB/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'move', id: 'npc_mara', x: 500, z: 0 }), /"x" and "z" are meters on the land/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'move', id: 'npc_mara', x: 1 }), /"x" and "z" are meters on the land/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'add', category: 'npc', label: 'x', x: 0, z: 0 }), /"kind" and "label" are text/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'add', category: 'dragon', kind: 'a', label: 'x', x: 0, z: 0 }), /"category" must be one of/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'delete', id: 'nope' }), /No marker m:nope on the land/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'restore', id: 'pickup_herb' }), /has no edits to drop/);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'delete', id: 'm_new9' }), /No marker m:m_new9/);
  // A refused change leaves nothing behind: the label is still the one before.
  assert.equal(marker(s, 'npc_mara').label, 'Mara');
  assert.deepEqual(marker(s, 'npc_mara').info, { mood: 'happy' });
});

test('3d_marker_edit: undo and redo bring a move back and forth; the key the pages redraw on follows the list', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  const k0 = land(s).markers.key;
  await act(s, '3d_marker_edit', { action: 'move', id: 'npc_mara', x: 12, z: -14 });
  const k1 = land(s).markers.key;
  assert.notEqual(k1, k0);
  await act(s, 'undo', {});
  assert.equal(marker(s, 'npc_mara').x, 10);
  assert.equal(land(s).markers.key, k0);
  await act(s, 'redo', {});
  assert.equal(marker(s, 'npc_mara').x, 12);
  assert.equal(land(s).markers.key, k1);
});

test('3d_marker_edit: the patch is written to edits.json and read again after a restart, with the added marker and the removal', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  await act(s, '3d_marker_edit', { action: 'move', id: 'npc_mara', x: 12, z: -14 });
  await act(s, '3d_marker_edit', { action: 'set', id: 'npc_mara', info: { mood: 'happy' } });
  await act(s, '3d_marker_edit', { action: 'delete', id: 'other_note' });
  await act(s, '3d_marker_edit', { action: 'add', category: 'shop', kind: 'stall', label: 'Stall', x: 5, z: 5, radius: 3 });
  const before = list(s);
  const ops = readEdits(s).ops.filter((o) => o.op.startsWith('marker_'));
  assert.ok(ops.some((o) => o.op === 'marker_set' && o.id === 'npc_mara' && o.set.x === 12 && o.set.info.mood === 'happy'), JSON.stringify(ops));
  assert.ok(ops.some((o) => o.op === 'marker_remove' && o.id === 'other_note'));
  assert.ok(ops.some((o) => o.op === 'marker_add' && o.marker.id === 'm_new1' && o.marker.label === 'Stall'));
  const again = await reopen(s);
  await act(again, '3d_open_land', { name: 'testland' });
  assert.deepEqual(list(again), before);
  // A later edit is written to the same file.
  await act(again, '3d_marker_edit', { action: 'set', id: 'boss_troll', label: 'Troll' });
  assert.ok(readEdits(again).ops.some((o) => o.op === 'marker_set' && o.id === 'boss_troll'));
});

test('a patch with a marker op for a marker this export lacks keeps the op and reads the rest', async () => {
  const ops = [
    { op: 'marker_set', id: 'ghost', set: { x: 1 } },
    { op: 'marker_remove', id: 'pickup_herb' },
    { op: 'marker_add', marker: { id: 'm_new4', category: 'event', kind: 'rain', label: 'Rain', x: 1, z: 2, radius: 4, info: {} } },
  ];
  const s = await fresh({ ops });
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(marker(s, 'pickup_herb'), undefined);
  assert.equal(marker(s, 'm_new4').label, 'Rain');
  await act(s, '3d_marker_edit', { action: 'move', id: 'npc_mara', x: 11, z: -15 });
  const kept = readEdits(s).ops;
  assert.ok(kept.some((o) => o.op === 'marker_set' && o.id === 'ghost'), 'the unmatched op is kept in the file');
  await act(s, '3d_marker_edit', { action: 'add', category: 'npc', kind: 'x', label: 'Next', x: 0, z: 0 });
  assert.ok(marker(s, 'm_new5'), 'new ids go on from the ones read');
});

// ---- the pointer, the probe, the look and the layers --------------------------------------------------

test('a selection of m:<id> reads as its category, kind, label, place, facing, source and info', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  await act(s, '3d_select', { id: 'm:npc_mara' });
  const text = await act(s, '3d_get', {});
  assert.match(text, /Pointing at: m:npc_mara Mara the baker, marker npc, 10 [-\d.]+ -16, layer gp_npc: villager, facing 90 deg, source fixture, info dialogue Fresh bread!/);
  await act(s, '3d_select', { id: 'm:spawn_wolves' });
  assert.match(await act(s, '3d_get', {}), /m:spawn_wolves Wolf den, marker spawn, .*: wolf_pack, radius 12 m, source fixture, info mob wolf; count 3; respawn_s 120/);
});

test('3d_probe lists the markers at a point: inside a zone, inside a radius, or within 3 m', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  assert.match(await act(s, '3d_probe', { x: 0, z: 30 }), /Gameplay markers here \(within 3 m, or inside their zone or radius\): m:trigger_gate trigger "Gate cutscene"\./);
  assert.match(await act(s, '3d_probe', { x: 0, z: 1 }), /m:spawnpoint_start spawnpoint "Player start"/);
  assert.match(await act(s, '3d_probe', { x: 30, z: -10 }), /m:interact_well interact "Village well"/);
  assert.match(await act(s, '3d_probe', { x: -100, z: -100 }), /Gameplay markers here \(within 3 m, or inside their zone or radius\): none\./);
  const none = await fresh({ gameplay: false });
  await act(none, '3d_open_land', { name: 'testland' });
  assert.ok(!/Gameplay markers/.test(await act(none, '3d_probe', { x: 0, z: 1 })));
});

test('3d_look sends the markers in view to the page, only while their category layer is on', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  const asked = async () => {
    S.asks = [];
    await act(s, '3d_look', { x: 0, z: 30, radius: 20 }).catch(() => {});
    return (S.asks[0]?.args?.marks ?? []).map((m) => m.id).filter((id) => id.startsWith('m:'));
  };
  assert.deepEqual(await asked(), ['m:trigger_gate']);
  await act(s, '3d_layers', { layer: 'gp_trigger', on: false });
  assert.deepEqual(await asked(), []);
  await act(s, '3d_layers', { layer: 'gp_trigger', on: true });
  assert.equal(layers(s).gp_trigger, true);
});

test('the gp_ layers are on by default and togglable; a wrong layer name is refused', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  for (const c of GAMEPLAY.categories) assert.equal(layers(s)[`gp_${c}`], true, c);
  await act(s, '3d_layers', { layer: 'gp_npc', on: false });
  assert.equal(layers(s).gp_npc, false);
  assert.equal(layers(s).gp_interact, true);
  await assert.rejects(act(s, '3d_layers', { layer: 'gp_nope', on: true }), /"layer" must be one of: terrain/);
});

test('a zone moves with its marker; an added marker takes a set in place; y defaults to the ground', async () => {
  const s = await fresh();
  await act(s, '3d_open_land', { name: 'testland' });
  await act(s, '3d_marker_edit', { action: 'move', id: 'trigger_gate', x: 5, z: 40 });
  assert.deepEqual(marker(s, 'trigger_gate').shape, [[-5, 35], [15, 35], [15, 45], [-5, 45]]);
  assert.match(await act(s, '3d_markers', { id: 'trigger_gate' }), /Zone corners \[\[-5,35\],\[15,35\],\[15,45\],\[-5,45\]\]\./);
  await assert.rejects(act(s, '3d_marker_edit', { action: 'move', id: 'trigger_gate', x: 165, z: 40 }), /zone would reach past the land's edge/);
  await act(s, '3d_marker_edit', { action: 'add', category: 'boss', kind: 'wisp', label: 'Wisp', x: 60, z: 60 });
  await act(s, '3d_marker_edit', { action: 'set', id: 'm_new1', label: 'Wisp king', info: { hp: 300, phase: 'two' } });
  assert.equal(marker(s, 'm_new1').label, 'Wisp king');
  assert.deepEqual(marker(s, 'm_new1').info, { hp: 300, phase: 'two' });
  assert.equal(marker(s, 'm_new1').edited, true);
  assert.equal(typeof marker(s, 'm_new1').y, 'number');
  await act(s, '3d_marker_edit', { action: 'set', id: 'm_new1', info: { phase: '' } });
  assert.deepEqual(marker(s, 'm_new1').info, { hp: 300 });
  assert.ok(readEdits(s).ops.some((o) => o.op === 'marker_add' && o.marker.info.hp === 300), 'the added marker carries its info in edits.json');
});
