'use strict';
// Game Studio: the search that answers "where does X go?" (server/studio/game.mjs, where). Local text scoring, no model: the
// best slot (add, or update an existing item the query names), its section, and up to three neighbours with addresses. Every
// reply is plain text under 600 characters, and none of them ever holds the whole doc.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.join(__dirname, '..');
const game = () => import(path.join(REPO, 'server', 'studio', 'game.mjs'));

async function fresh() {
  const { createGameStore } = await game();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-game-where-test-'));
  return createGameStore({ dir: path.join(dir, 'games') });
}

test('stemming: plurals and -ing, the same way for the query and the doc', async () => {
  const { words } = await game();
  assert.deepEqual(words('bosses'), words('boss'));
  assert.deepEqual(words('Threats'), ['threat']);
  assert.deepEqual(words('enemies'), words('enemy'));
  assert.deepEqual(words('Frame rate'), ['frame', 'rate']);
  assert.deepEqual(words('where does the boss go'), ['boss'], 'stop words are dropped');
  assert.deepEqual(words('how big can the download be'), ['download'], 'so are how, big, can, be');
});

test('where does the boss go: the enemies section, a new boss item there', async () => {
  const store = await fresh();
  const g = store.create('Search');
  const text = store.where(g.id, 'where does the boss go');
  assert.match(text.split('\n')[0], /^where "where does the boss go": add blockout\/enemies\/boss$/);
  assert.match(text, /^section: Enemies and dangers \(2 items, 0 draft\)$/m);
  assert.match(text, /near: blockout\/enemies\/(roster|telegraphs) "/);
});

test('how big can the download be: tech, and the download size item', async () => {
  const store = await fresh();
  const g = store.create('Search');
  const text = store.where(g.id, 'how big can the download be');
  assert.match(text.split('\n')[0], /: update blockout\/tech\/download$/);
  assert.match(text, /^section: Size and speed limits/m);
});

test('checks: a stage check is found by its words, and the reply names its address and stage', async () => {
  const store = await fresh();
  const g = store.create('Search');
  const text = store.where(g.id, 'blind test');
  assert.match(text.split('\n')[0], /: update checks\/blockout\/blind-test$/);
  assert.match(text, /^stage: Blockout \(0\/5 checks done\)$/m);
  assert.match(store.where(g.id, 'does the p95 stay in budget on the laptop'), /: update blockout\/tech\/laptop\n/);
  assert.match(store.where(g.id, 'is the packaged build clean'), /: update checks\/ship\/packaged-clean\n/);
});

test('a query with no word in the doc names no slot, and lists the section ids', async () => {
  const store = await fresh();
  const g = store.create('Search');
  const text = store.where(g.id, 'xyzzy plugh');
  assert.match(text, /nothing matches/);
  assert.match(text, /Sections: pitch, fantasy, loop/);
  assert.ok(text.length < 600);
});

test('an add: a new thing in the matching section, with a suggested id and neighbours', async () => {
  const store = await fresh();
  const g = store.create('Search');
  const text = store.where(g.id, 'a creature that hops at the player');
  const head = text.split('\n')[0];
  assert.match(head, /: add blockout\/enemies\/creature-hops-player$/, head);
  assert.match(text, /^section: Enemies and dangers/m);
  const near = text.split('\n').find((l) => l.startsWith('near: '));
  assert.ok(near, 'neighbours are there');
  assert.match(near, /blockout\/[a-z]+\/[a-z0-9-]+ "[^"]+" \[[a-z]+\]/);
  assert.ok(near.split('; ').length <= 3, 'at most three neighbours');
});

test('an existing item the query names comes back as an update with its address', async () => {
  const store = await fresh();
  const g = store.create('Search');
  store.set(g.id, { address: 'blockout/enemies/strawling', title: 'Strawling', text: 'Hops on the spot.' });
  assert.match(store.where(g.id, 'strawling that hops'), /: update blockout\/enemies\/strawling\n/);
  store.set(g.id, { address: 'blockout/progression/coins', title: 'Gold coins', text: 'Dropped by every enemy.' });
  assert.match(store.where(g.id, 'where do gold coins go'), /: update blockout\/progression\/coins\n/, 'a new item is found right after the change');
});

test('an id named in the query updates that item too', async () => {
  const store = await fresh();
  const g = store.create('Search');
  assert.match(store.where(g.id, 'download'), /: update blockout\/tech\/download\n/);
  assert.match(store.where(g.id, 'telegraphs'), /: update blockout\/enemies\/telegraphs\n/);
  // A craft phrase has no title word in it: the reply is an add in enemies, with the telegraph item as a neighbour.
  assert.match(store.where(g.id, 'what warning comes before each attack'), /: add blockout\/enemies\/[a-z-]+\n[^\n]*\nnear: blockout\/enemies\/telegraphs "/, 'the telegraph item is the neighbour');
});

test('replies: under 600 characters even for a full section, with neighbours and addresses, never the whole doc', async () => {
  const store = await fresh();
  const g = store.create('Full');
  const long = 'Word '.repeat(700);
  // The enemies section has two template items; 198 more make the 200 a section may hold.
  for (let i = 0; i < 198; i += 1) {
    store.set(g.id, { address: `blockout/enemies/enemy-${i}-${'n'.repeat(20)}`, title: `Enemy number ${i} of the long list ${'t'.repeat(40)}`, text: long });
  }
  const queries = ['where does the enemy go', 'boss', 'how big can the download be', 'a new hopping creature', 'enemy 42', 'title screen', 'open questions'];
  for (const q of queries) {
    const text = store.where(g.id, q);
    assert.ok(text.length < 600, `"${q}" is ${text.length} characters`);
    assert.ok(text.split('\n').length <= 3, `"${q}" has three lines at most`);
    assert.ok(!text.includes('Word Word'), `"${q}" carries no item text`);
    assert.ok(!text.includes('{'), `"${q}" is plain text, not JSON`);
  }
  const text = store.where(g.id, 'where does the boss go');
  assert.match(text, /near: blockout\/enemies\/[^ ]+ "/, 'neighbours are shown with their addresses');
});

test('a long query is cut in the echo, and an empty or stop-word query asks for words', async () => {
  const store = await fresh();
  const g = store.create('Search');
  const text = store.where(g.id, `${'where do we put the very long idea '.repeat(6)}`);
  assert.ok(text.length < 600);
  assert.ok(text.split('\n')[0].includes('...'), 'the echo is cut');
  assert.equal(store.where(g.id, ''), 'where: say what the thing is, in a few words.');
  assert.equal(store.where(g.id, 'where does the'), 'where: say what the thing is, in a few words.');
});

test('the same query gives the same reply, and it is quick across many queries', async () => {
  const store = await fresh();
  const g = store.create('Search');
  const a = store.where(g.id, 'controls for a jump');
  assert.equal(store.where(g.id, 'controls for a jump'), a);
  const start = Date.now();
  for (let i = 0; i < 200; i += 1) store.where(g.id, `boss number ${i} and the fps budget`);
  assert.ok(Date.now() - start < 3000, 'two hundred searches take well under 3 seconds');
});
