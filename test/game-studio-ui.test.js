'use strict';
// Game Studio's pure helpers (app/renderer/studio-game.js): the stage list, addresses, the outline, item edits, the unsaved-edit
// bookkeeping and the merge of a refreshed game that keeps what the owner is typing. No DOM: the file loads in node as a module.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const G = require('../app/renderer/studio-game.js');

// A small game in the shape GET /api/studio/games/<id> returns (sections and items, with the template's hints).
function sample() {
  return {
    id: 'g-kiln', name: 'Kiln', stage: 'blockout', rev: 4, pm: { key: 'gpm:g-kiln', state: 'none' },
    sections: [
      { id: 'enemies', title: 'Enemies and threats', hint: 'Who fights and how.', items: [
        { id: 'strawling', title: 'Strawling', text: 'Hops at the player.', status: 'draft', hint: 'Name, what it does, how many.' },
        { id: 'threat-budget', title: 'Threat budget', text: '', status: 'todo', hint: '' },
      ] },
      { id: 'pitch', title: 'Pitch and pillars', hint: 'One line.', items: [] },
    ],
  };
}

test('the seven stages in order, and only Blockout works', () => {
  assert.deepEqual(G.STAGES.map((s) => s.id), ['blockout', 'assets', 'animation', 'look', 'audio', 'performance', 'ship']);
  assert.deepEqual(G.STAGES.map((s) => s.name), ['Blockout', 'Assets', 'Animation', 'Look', 'Audio', 'Performance', 'Ship']);
  assert.deepEqual([...G.READY], ['blockout']);
  assert.equal(G.stageName('look'), 'Look');
  assert.equal(G.isStage('ship'), true);
  assert.equal(G.isStage('vibe'), false);
});

test('the game module registers Game Studio with studio.js and lists the same stages', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'studio-game.js'), 'utf8');
  assert.match(src, /A\.studio\.register\('game',/);
  const order = ['blockout', 'assets', 'animation', 'look', 'audio', 'performance', 'ship'];
  const at = order.map((id) => src.indexOf(`{ id: '${id}'`));
  assert.ok(at.every((i) => i > 0), 'every stage is written out');
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'in order');
});

test('addresses: a section is blockout/<section>, an item blockout/<section>/<item>', () => {
  assert.equal(G.sectionAddr('enemies'), 'blockout/enemies');
  assert.equal(G.itemAddr('enemies', 'strawling'), 'blockout/enemies/strawling');
  assert.deepEqual(G.parseAddr('blockout/enemies/strawling'), { doc: 'blockout', section: 'enemies', item: 'strawling' });
  assert.deepEqual(G.parseAddr('blockout/enemies'), { doc: 'blockout', section: 'enemies', item: null });
  assert.deepEqual(G.parseAddr('blockout/threat-budget/item-2'), { doc: 'blockout', section: 'threat-budget', item: 'item-2' });
  for (const bad of ['', 'enemies/strawling', 'blockout', 'blockout/Enemies', 'blockout/enemies/a/b', 'other/enemies/x',
    'blockout/enemies/-x', 'blockout/enemies/' + 'a'.repeat(41), 'blockout/enemies/has space', null, undefined]) {
    assert.equal(G.parseAddr(bad), null, `${bad} is not an address`);
  }
  assert.ok(G.parseAddr('blockout/enemies/' + 'a'.repeat(40)), 'forty characters is the most');
});

test('newItemId: an item-<time> id, never one already taken in the section', () => {
  const id = G.newItemId([], 1700000000000);
  assert.match(id, /^item-[a-z0-9]+$/);
  assert.ok(G.parseAddr(G.itemAddr('enemies', id)), 'it is a valid address part');
  const taken = [id];
  assert.equal(G.newItemId(taken, 1700000000000), `${id}-2`);
  assert.equal(G.newItemId([id, `${id}-2`], 1700000000000), `${id}-3`);
  assert.notEqual(G.newItemId([], 1700000000000), G.newItemId([], 1700000005000));
});

test('countItems and outline count the items of every section', () => {
  const g = sample();
  assert.equal(G.countItems(g), 2);
  assert.equal(G.countItems(null), 0);
  assert.deepEqual(G.outline(g), [
    { id: 'enemies', title: 'Enemies and threats', addr: 'blockout/enemies', count: 2 },
    { id: 'pitch', title: 'Pitch and pillars', addr: 'blockout/pitch', count: 0 },
  ]);
  assert.deepEqual(G.outline(null), []);
});

test('findItem, setItemFields and removeItemFrom change one item and only its editable fields', () => {
  const g = sample();
  assert.equal(G.findItem(g, 'blockout/enemies/strawling').title, 'Strawling');
  assert.equal(G.findItem(g, 'blockout/enemies'), null, 'a section is not an item');
  assert.equal(G.setItemFields(g, 'blockout/enemies/strawling', { text: 'Hops.', status: 'done', id: 'nope' }), true);
  const it = G.findItem(g, 'blockout/enemies/strawling');
  assert.equal(it.text, 'Hops.');
  assert.equal(it.status, 'done');
  assert.equal(it.id, 'strawling', 'the id (the address) never changes');
  assert.equal(G.setItemFields(g, 'blockout/enemies/missing', { text: 'x' }), false);
  assert.equal(G.removeItemFrom(g, 'blockout/enemies/strawling'), true);
  assert.equal(G.countItems(g), 1);
  assert.equal(G.removeItemFrom(g, 'blockout/enemies/strawling'), false);
  assert.equal(G.addItemTo(g, 'pitch', { id: 'one-liner', title: 'One line', text: '', status: 'todo', hint: '' }), true);
  assert.equal(G.addItemTo(g, 'nope', { id: 'x' }), false);
  assert.equal(G.findItem(g, 'blockout/pitch/one-liner').title, 'One line');
});

test('unsaved edits: typed values are kept until saved, and a newer edit survives the save of an older one', () => {
  let d = {};
  d = G.withEdit(d, 'blockout/enemies/strawling', 'text', 'Hops');
  d = G.withEdit(d, 'blockout/enemies/strawling', 'title', 'Strawling 2');
  assert.deepEqual(d['blockout/enemies/strawling'], { text: 'Hops', title: 'Strawling 2' });
  // The old map is not changed by an edit (a new map each time).
  const before = d;
  d = G.withEdit(d, 'blockout/enemies/strawling', 'text', 'Hops more');
  assert.equal(before['blockout/enemies/strawling'].text, 'Hops');
  // The save of "Hops" lands; the owner has typed "Hops more" since, so that edit stays.
  d = G.clearSaved(d, 'blockout/enemies/strawling', { text: 'Hops' });
  assert.deepEqual(d, { 'blockout/enemies/strawling': { text: 'Hops more', title: 'Strawling 2' } });
  d = G.clearSaved(d, 'blockout/enemies/strawling', { text: 'Hops more', title: 'Strawling 2' });
  assert.deepEqual(d, {}, 'an address with nothing left is dropped');
  assert.deepEqual(G.clearSaved({}, 'blockout/x/y', { text: 'a' }), {});
});

test('mergeGame: the refreshed game, with the unsaved edits laid over it; the input is not changed', () => {
  const incoming = sample();
  incoming.rev = 5;
  incoming.sections[0].items[0].text = 'Server text';
  incoming.sections[0].items[0].status = 'done';
  incoming.sections[0].items.push({ id: 'new-one', title: 'From the PM', text: '', status: 'todo', hint: '' });
  const dirty = { 'blockout/enemies/strawling': { text: 'Typed by the owner' }, 'blockout/enemies/gone': { text: 'lost' } };
  const merged = G.mergeGame(incoming, dirty);
  const it = G.findItem(merged, 'blockout/enemies/strawling');
  assert.equal(it.text, 'Typed by the owner', 'the field the owner is typing in keeps his text');
  assert.equal(it.status, 'done', 'a field with no edit takes the server value');
  assert.equal(merged.rev, 5);
  assert.equal(G.findItem(merged, 'blockout/enemies/new-one').title, 'From the PM', 'an item the PM added shows');
  assert.equal(G.findItem(merged, 'blockout/enemies/gone'), null, 'an edit to an item that is gone is not invented');
  assert.equal(incoming.sections[0].items[0].text, 'Server text', 'the incoming game is not changed');
  assert.deepEqual(G.mergeGame(incoming, {}).sections.map((s) => s.id), ['enemies', 'pitch'], 'section order is kept');
  assert.equal(G.mergeGame(null, {}), null);
});

test('the PM slot text: no session yet says so; the messages name who sent them', () => {
  assert.equal(G.pmStateText('none'), 'Not running yet');
  assert.equal(G.pmStateText(undefined), 'Not running yet');
  assert.equal(G.pmStateText('running'), 'running');
  assert.equal(G.fromLabel('main'), 'Main PM');
  assert.equal(G.fromLabel('project'), "This game's PM");
});

test('the PM tools listed are the six game tools', () => {
  assert.deepEqual(G.TOOLS.map((t) => t.name), ['game_where', 'game_get', 'game_set', 'game_new', 'game_tell', 'game_inbox']);
});

test('registerStage takes a stage and a handler with render(), and refuses the rest', () => {
  assert.equal(typeof G.registerStage, 'function');
  assert.throws(() => G.registerStage('vibe', { render() {} }), /bad stage/);
  assert.throws(() => G.registerStage('assets', {}), /bad stage/);
  assert.doesNotThrow(() => G.registerStage('assets', { render() {} }));
});

// ---- exit checks (checks/<stage>/<id>) ------------------------------------------------------------------

function withChecks(g) {
  g.checks = {
    blockout: [
      { id: 'promise', title: 'Promise', status: 'todo', text: '' },
      { id: 'slice', title: 'Slice', status: 'todo', text: '' },
      { id: 'blind-test', title: 'Blind test', status: 'todo', text: '' },
      { id: 'budget', title: 'Budget', status: 'todo', text: '' },
      { id: 'cuts', title: 'Cuts', status: 'todo', text: '' },
    ],
    assets: [{ id: 'size', title: 'Size', status: 'done', text: 'Under budget' }],
  };
  return g;
}

test('check addresses: checks/<stage>/<id>, a known stage and a slug id', () => {
  assert.equal(G.checkAddr('blockout', 'promise'), 'checks/blockout/promise');
  assert.deepEqual(G.parseCheckAddr('checks/blockout/promise'), { stage: 'blockout', id: 'promise' });
  for (const bad of ['checks/nope/x', 'checks/blockout', 'blockout/checks/x', 'checks/blockout/Bad_ID', 'checks/blockout/a/b', '']) {
    assert.equal(G.parseCheckAddr(bad), null, `${bad} is not a check address`);
  }
});

test('checks: the five Blockout checks count 0 of 5; setCheckFields ticks one and keeps its evidence', () => {
  const g = withChecks(sample());
  assert.deepEqual(G.checkCount(g, 'blockout'), { done: 0, total: 5 });
  assert.deepEqual(G.checkCount(g, 'assets'), { done: 1, total: 1 });
  assert.deepEqual(G.checkCount(g, 'ship'), { done: 0, total: 0 }, 'a stage with no checks has none');
  assert.equal(G.setCheckFields(g, 'checks/blockout/promise', { status: 'done' }), true);
  assert.equal(G.findCheck(g, 'checks/blockout/promise').status, 'done');
  assert.deepEqual(G.checkCount(g, 'blockout'), { done: 1, total: 5 });
  assert.equal(G.setCheckFields(g, 'checks/blockout/promise', { text: 'Said it to a friend' }), true);
  assert.equal(G.findCheck(g, 'checks/blockout/promise').status, 'done', 'a text change keeps the status');
  assert.equal(G.setCheckFields(g, 'checks/blockout/missing', { status: 'done' }), false);
  assert.deepEqual(G.checksOf(null, 'blockout'), []);
});

test('mergeGame lays unsaved check edits over the server checks, and does not change the input', () => {
  const incoming = withChecks(sample());
  incoming.checks.blockout[1].status = 'done';
  const merged = G.mergeGame(incoming, { 'checks/blockout/promise': { status: 'done', text: 'Typed' } });
  assert.equal(G.findCheck(merged, 'checks/blockout/promise').text, 'Typed');
  assert.equal(G.findCheck(merged, 'checks/blockout/promise').status, 'done');
  assert.equal(G.findCheck(merged, 'checks/blockout/slice').status, 'done', 'a check with no edit takes the server value');
  assert.equal(G.findCheck(incoming, 'checks/blockout/promise').status, 'todo', 'the input is not changed');
});

// ---- browser first: the Preview pane and the page's rules --------------------------------------------------

test('previewSrc: a web address or a server path goes in the Preview pane; anything else does not', () => {
  assert.equal(G.previewSrc('https://example.test/play'), 'https://example.test/play');
  assert.equal(G.previewSrc('http://localhost:8080/'), 'http://localhost:8080/');
  assert.equal(G.previewSrc('/api/studio/view/abc'), '/api/studio/view/abc');
  for (const bad of ['javascript:alert(1)', 'data:text/html,hi', '//evil.test/x', 'ftp://a/b', '', '   ', 'file:///etc/passwd']) {
    assert.equal(G.previewSrc(bad), '', `${JSON.stringify(bad)} is refused`);
  }
});

test('the game page never uses a native dialog, and its Preview frame is scripts only', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'studio-game.js'), 'utf8');
  assert.ok(!/(^|[^A-Za-z_.])(prompt|confirm|alert)\s*\(/m.test(src), 'no prompt(), confirm() or alert()');
  assert.match(src, /sandbox: 'allow-scripts'/);
  assert.ok(!/allow-same-origin/.test(src), 'never same-origin');
});
