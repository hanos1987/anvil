'use strict';
// Tests for the agent list's first cards (G.visibleAgents in app/renderer/agents.js): only the first 80 cards are drawn at
// first, and every running or attention agent is drawn whatever the count, and so is the current tab's agent. The real
// agents.js runs in a node:vm context on a stub page; the cards and the "Show more" button are drawn in test/e2e/ui.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');

// A stand-in for any DOM node: every property and method exists and does nothing.
function stubNode() {
  const node = new Proxy(function () {}, {
    get(target, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'then') return undefined;
      return node;
    },
    set() { return true; },
    apply() { return node; },
  });
  return node;
}

const G = (() => {
  const A = { state: { agents: [], projects: [] }, on() {}, emit() {}, $: () => stubNode(), icon: () => stubNode() };
  const ctx = { window: { A, addEventListener() {} }, document: stubNode(), setTimeout, clearTimeout };
  ctx.window.document = ctx.document;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(RENDERER, 'agents.js'), 'utf8'), ctx);
  return A.agentsUI;
})();

/** n agents with one status, ids `<status>-<i>`, already in the order the list sorts them (newest first). */
const many = (n, status) => Array.from({ length: n }, (_, i) => ({ id: `${status}-${i}`, status }));
const idsOf = (list) => Array.from(list, (a) => a.id);

test('visibleAgents: 500 finished agents draw the first 80 only', () => {
  const list = many(500, 'done');
  const shown = G.visibleAgents(list, 80, null);
  assert.equal(shown.length, 80);
  assert.equal(shown[0].id, 'done-0');
  assert.equal(shown[79].id, 'done-79');
});

test('visibleAgents: every running or attention agent is drawn, even past the count', () => {
  // In rank order, as the caller sorts them: attention first, then working, then finished.
  const ranked = [...many(20, 'attention'), ...many(90, 'working'), ...many(300, 'done')];
  const shown = G.visibleAgents(ranked, 80, null);
  assert.equal(shown.length, 110, 'all 110 running or attention agents, and no finished one');
  assert.ok(shown.every((a) => a.status !== 'done'));
});

test('visibleAgents: waiting counts as running; error and stopped do not', () => {
  const ranked = [...many(3, 'waiting'), ...many(100, 'error'), ...many(100, 'stopped')];
  assert.equal(G.visibleAgents(ranked, 80, null).length, 80, 'three waiting ones are inside the first 80 anyway');
  const ranked2 = [...many(85, 'waiting'), ...many(100, 'error')];
  assert.equal(G.visibleAgents(ranked2, 80, null).length, 85);
});

test('visibleAgents: the current tab\'s agent is drawn even when it sits past the cut, and keeps its place in the order', () => {
  const list = many(200, 'done');
  const shown = G.visibleAgents(list, 80, 'done-150');
  assert.equal(shown.length, 81);
  assert.equal(shown.at(-1).id, 'done-150');
  assert.deepEqual(idsOf(shown.slice(0, 80)), idsOf(list.slice(0, 80)));
});

test('visibleAgents: a short list is drawn whole, and an empty one gives nothing', () => {
  assert.equal(G.visibleAgents(many(5, 'done'), 80, null).length, 5);
  assert.equal(G.visibleAgents([], 80, null).length, 0);
});
