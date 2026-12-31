'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { create } = require('../server/project-bars');

test('project bars read a replacement seed and preserve per-goal edits and project pins', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-bars-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const filename = path.join(home, 'bars.json');
  fs.writeFileSync(filename, JSON.stringify([
    { bar: 'Workshop', group: 'Build', name: 'One', status: 'tied', source: '/private/example' },
    { bar: 'Workshop', group: 'Build', name: 'Two', status: 'won' },
  ]));
  const first = create(home, () => [{ name: 'work-shop' }, { name: 'Harbor Demo' }, { name: 'Cedar Demo' }, { name: 'New project' }, { name: 'Old project', archived: true }]);
  assert.deepEqual(first.list().projects.map(project => project.name), ['Workshop','Harbor Demo','Cedar Demo','New project']);
  assert.deepEqual(first.list().projects[3].goals, []);
  const [goal, removed] = first.list().projects[0].goals;
  assert.equal(goal.status, 'tied');
  assert.equal(goal.source, undefined);
  first.change({ project: 'Workshop', action: 'status', id: goal.id, status: 'won' });
  first.change({ project: 'Workshop', action: 'add', title: 'Three', group: 'Build' });
  first.change({ project: 'Workshop', action: 'pin', pinned: true });
  first.change({ project: 'Workshop', action: 'remove', id: removed.id });
  const replacement = filename + '.new';
  fs.writeFileSync(replacement, JSON.stringify([
    { bar: 'Workshop', group: 'Build', name: 'Two', status: 'won' },
    { bar: 'Workshop', group: 'QA', name: 'One', status: 'mixed' },
    { bar: 'Workshop', group: 'Build', name: 'One', status: 'behind' },
  ]));
  fs.renameSync(replacement, filename);
  const workshop = first.list().projects[0];
  assert.equal(workshop.pinned, true);
  assert.deepEqual(workshop.goals.map(row => [row.name, row.status]),
    [['One','mixed'], ['One','won'], ['Three','not tested']]);
  assert.equal(workshop.goals[1].id, goal.id);
  assert.deepEqual(create(home).list().projects[0], workshop);
  fs.writeFileSync(filename, '[{');
  assert.match(first.list().issue, /Showing the previous list/);
  assert.deepEqual(first.list().projects[0], workshop);
  assert.throws(() => first.change({ project: 'Workshop', action: 'status', id: goal.id, status: 'unknown' }), { status: 400 });
  fs.writeFileSync(filename, '[]');
  assert.deepEqual(first.list().projects[0].goals.map(row => row.name), ['Three']);
});


test('a fresh server uses the short list while the primary file is broken', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-bars-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'bars-fallback.json'), JSON.stringify([
    { bar: 'Cedar Demo', name: 'Short check', status: 'tied' },
  ]));
  fs.writeFileSync(path.join(home, 'bars.json'), '[{}]');
  const bars = create(home);
  assert.match(bars.list().issue, /Showing the previous list/);
  assert.equal(bars.list().projects[0].goals[0].name, 'Short check');
  fs.writeFileSync(path.join(home, 'bars.json'), JSON.stringify([
    { bar: 'Cedar Demo', name: 'Full check', status: 'won' },
  ]));
  assert.equal(bars.list().issue, undefined);
  assert.equal(bars.list().projects[0].goals[0].name, 'Full check');
});

test('goals and project pins from the earlier saved format carry over', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-bars-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const one = { bar: 'Workshop', name: 'Earlier removed goal', group: 'Goals', status: 'not tested' };
  const two = { bar: 'Workshop', name: 'Earlier completed goal', group: 'Goals', status: 'mixed' };
  fs.writeFileSync(path.join(home, 'bars.json'), JSON.stringify([one, two, { ...one, name: 'Removed last' }]));
  fs.writeFileSync(path.join(home, 'project-bars.json'), JSON.stringify({
    projects: [{ name: 'Workshop', pinned: true, goals: [{ ...two, id: 'seed-1', status: 'won' }] }],
  }));
  const bars = create(home);
  const project = bars.list().projects[0];
  assert.equal(project.pinned, true);
  assert.deepEqual(project.goals.map(row => [row.name, row.status]), [[two.name, 'won']]);
  bars.change({ project: 'Workshop', action: 'add', title: 'New goal' });
  assert.equal(create(home).list().projects[0].goals.length, 2);
});
