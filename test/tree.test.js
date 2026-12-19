'use strict';
// Project tree tests: partOf and group for each project, from `wrappit projects --json` (a fake wrappit first on PATH)
// and from the .wrappit/config fallback. Runs server/projects.js on its own, with a temp data folder and no server.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { create } = require('../server/projects.js');

const rigs = []; // every temp folder, removed after the tests

// Fake wrappit: `projects --json` prints the file named by WRAPPIT_TREE_FILE (exit 1 when a .exit marker sits
// beside it, unknown command when there is no file). propositions and status answer with empty results.
const FAKE_WRAPPIT = `#!/bin/sh
if [ "$1" = "projects" ] && [ "$2" = "--json" ]; then
  if [ -f "$WRAPPIT_TREE_FILE.exit" ]; then echo "boom" >&2; exit 1; fi
  if [ -f "$WRAPPIT_TREE_FILE" ]; then cat "$WRAPPIT_TREE_FILE"; exit 0; fi
  echo "unknown command: projects" >&2
  exit 1
fi
case "$1" in
  propositions) echo "[]" ;;
  status) echo '{"files":[]}' ;;
  *) echo "unknown command: $1" >&2; exit 1 ;;
esac
`;

// A temp data folder with a projects root, a bin folder holding the fake wrappit, and the projects module on its own.
function rig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-tree-'));
  rigs.push(root);
  const r = {
    root,
    home: path.join(root, 'home'),
    bin: path.join(root, 'bin'),
    projects: path.join(root, 'projects'),
    claude: path.join(root, 'claude'),
    treeFile: path.join(root, 'tree.json'),
    wrappitList: path.join(root, 'wrappit-projects.json'),
    listed: [],
    logs: [],
    bus: new EventEmitter(),
  };
  for (const d of [r.home, r.bin, r.projects, r.claude]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(r.bin, 'wrappit'), FAKE_WRAPPIT, { mode: 0o755 });
  fs.chmodSync(path.join(r.bin, 'wrappit'), 0o755);
  // Same idea as makeEnv in core.test.js: nothing from ANVIL_* in the developer's shell, PATH with the fake first.
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('ANVIL_')) env[k] = v;
  }
  r.env = {
    ...env,
    PATH: `${r.bin}:/usr/bin:/bin`,
    ANVIL_USAGE: 'off',
    ANVIL_CLAUDE_PROJECTS: r.claude,
    WRAPPIT_TREE_FILE: r.treeFile,
  };
  r.mod = create({
    config: { home: r.home, env: r.env, wrappitProjectsFile: r.wrappitList },
    settings: { get: () => ({ agents: { projectsRoot: r.projects } }) },
    bus: r.bus,
    log: (msg) => r.logs.push(msg),
  });
  return r;
}

// A project folder under the rig's projects root, listed by Anvil unless listed is false. config is the .wrappit/config text.
function project(r, name, config = '', { listed = true } = {}) {
  const dir = path.join(r.projects, name);
  fs.mkdirSync(path.join(dir, '.wrappit'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wrappit', 'config'), config);
  if (listed) {
    r.listed.push(dir);
    fs.writeFileSync(r.wrappitList, JSON.stringify(r.listed));
  }
  return dir;
}

// Sets what `wrappit projects --json` prints. null: the command is unknown. exit: the command fails.
// Rows (an array or object) are written as JSON; a string is written as it is.
function setTree(r, value, { exit = false } = {}) {
  const exitMarker = `${r.treeFile}.exit`;
  fs.rmSync(r.treeFile, { force: true });
  fs.rmSync(exitMarker, { force: true });
  if (value === null) return;
  fs.writeFileSync(r.treeFile, typeof value === 'string' ? value : JSON.stringify(value));
  if (exit) fs.writeFileSync(exitMarker, '');
}

// One full refresh (what the 6-hourly timer runs), waiting until every project has been measured.
// Each measured project emits one 'projects' event, so counting them tells us the refresh is done.
async function refreshAll(r) {
  const want = r.mod.list().length;
  assert.ok(want > 0, 'the rig needs at least one listed project');
  let seen = 0;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('refresh timed out')), 15000);
    const onEmit = () => {
      seen += 1;
      if (seen === want) {
        r.bus.off('projects', onEmit);
        clearTimeout(timer);
        resolve();
      }
    };
    r.bus.on('projects', onEmit);
  });
  r.mod.refresh();
  await done;
}

// The view object of one project, by name.
const view = (r, name) => r.mod.list().find((p) => p.name === name);

// Log lines about the tree source.
const switchLines = (r) => r.logs.filter((l) => l.includes('parent tree'));

after(() => {
  for (const root of rigs) fs.rmSync(root, { recursive: true, force: true });
});

test('tree: each project carries partOf, group and its default chat, and nothing else is added to the view', () => {
  const r = rig();
  project(r, 'solo');
  const p = view(r, 'solo');
  const keys = Object.keys(p).sort();
  assert.deepEqual(keys, [
    'agents', 'archived', 'chat', 'daysIdle', 'group', 'lastWorked', 'name', 'notesBehind', 'partOf', 'path', 'sizeBytes', 'summary', 'todos', 'wrappit',
  ]);
  assert.equal(p.partOf, null);
  assert.deepEqual(p.group, []);
});

test('config fallback: part-of-group splits on "/", part-of-path and part-of names resolve to listed folders', () => {
  const r = rig();
  const engine = project(r, 'stars-engine', 'part-of-group: STARS\n');
  project(r, 'stars', 'part-of-group: STARS/STARS Model\n');
  const nh = project(r, 'crowd-sim', `# Wrappit settings\nverify: warn\npart-of: stars-engine\npart-of-path: ${engine}\npart-of-linked: stars-engine\n`);
  project(r, 'walk-cycle', `part-of-path: ${nh}\n`);
  const plugin = project(r, 'wrappit-plugin', 'part-of: wrappit\n');
  const wrappit = project(r, 'wrappit');
  project(r, 'anvil', 'part-of-group: Anvil\n');

  assert.deepEqual(view(r, 'stars').group, ['STARS', 'STARS Model']);
  assert.equal(view(r, 'stars').partOf, null);
  assert.deepEqual(view(r, 'stars-engine').group, ['STARS']);
  assert.equal(view(r, 'crowd-sim').partOf, engine, 'part-of-path wins over the part-of name');
  assert.deepEqual(view(r, 'crowd-sim').group, []);
  assert.equal(view(r, 'walk-cycle').partOf, nh);
  assert.equal(view(r, 'wrappit-plugin').partOf, wrappit, 'part-of name matches a folder name');
  assert.equal(view(r, 'anvil').partOf, null);
  assert.deepEqual(view(r, 'anvil').group, ['Anvil']);
  assert.equal(view(r, 'wrappit').partOf, null);
});

test('config fallback: a parent outside the list, a self reference or an unknown name gives partOf null (group kept)', () => {
  const r = rig();
  const stray = project(r, 'stray', '', { listed: false });
  project(r, 'orphan', `part-of-path: ${stray}\npart-of-group: Side\n`);
  project(r, 'self-ref', `part-of-path: ${path.join(r.projects, 'self-ref')}\n`);
  project(r, 'self', `part-of: self\n`);
  project(r, 'lost', 'part-of: missing-name\n');
  project(r, 'gone', `part-of-path: ${path.join(r.root, 'nowhere')}\n`);
  assert.equal(view(r, 'orphan').partOf, null);
  assert.deepEqual(view(r, 'orphan').group, ['Side']);
  assert.equal(view(r, 'self-ref').partOf, null);
  assert.equal(view(r, 'self').partOf, null);
  assert.equal(view(r, 'lost').partOf, null);
  assert.equal(view(r, 'gone').partOf, null);
  assert.equal(r.mod.list().some((p) => p.name === 'stray'), false, 'the stray folder is not listed');
});

test('config fallback: an archived parent still counts', () => {
  const r = rig();
  const parent = project(r, 'old-parent', 'part-of-group: Old\n');
  project(r, 'child', `part-of-path: ${parent}\n`);
  fs.writeFileSync(path.join(r.home, 'projects-archived.json'), JSON.stringify([parent]));
  assert.equal(view(r, 'old-parent').archived, true);
  assert.equal(view(r, 'child').partOf, parent);
});

test('config fallback: a loop is cut once, at the project that points back', () => {
  const r = rig();
  const a = path.join(r.projects, 'cyc-a');
  const b = path.join(r.projects, 'cyc-b');
  project(r, 'cyc-a', `part-of-path: ${b}\n`);
  project(r, 'cyc-b', `part-of-path: ${a}\n`);
  assert.equal(view(r, 'cyc-a').partOf, b);
  assert.equal(view(r, 'cyc-b').partOf, null, 'cyc-b closes the loop, so it loses its parent');
});

test('config fallback: a changed config is read again when its mtime changes', () => {
  const r = rig();
  const dir = project(r, 'changing', 'part-of-group: One\n');
  const file = path.join(dir, '.wrappit', 'config');
  const t1 = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(file, t1, t1);
  assert.deepEqual(view(r, 'changing').group, ['One']);
  // Same length and same mtime: the cached values are still used, so the file is not read again.
  fs.writeFileSync(file, 'part-of-group: Two\n');
  fs.utimesSync(file, t1, t1);
  assert.deepEqual(view(r, 'changing').group, ['One']);
  const t2 = new Date('2026-02-01T00:00:00Z');
  fs.writeFileSync(file, 'part-of-group: Three\n');
  fs.utimesSync(file, t2, t2);
  assert.deepEqual(view(r, 'changing').group, ['Three']);
});

test('JSON source: rows set path (or root), group text, partOf and the groups above a row', async () => {
  const r = rig();
  // Configs say something else for the projects the JSON names, so a passing check proves the JSON won.
  const stars = project(r, 'stars', 'part-of-group: Old\n');
  const engine = project(r, 'stars-engine', 'part-of-group: Old\n');
  const swarm = project(r, 'stars-swarm', 'part-of-group: Old\n');
  project(r, 'side', 'part-of-group: Side\n');
  const wrappit = project(r, 'wrappit');
  project(r, 'wrappit-plugin', `part-of-path: ${wrappit}\n`);
  assert.deepEqual(view(r, 'stars').group, ['Old'], 'before any refresh the configs are used');
  setTree(r, [
    { kind: 'group', name: 'STARS', group: 'STARS', depth: 0 },
    { kind: 'group', name: 'STARS Model', group: 'STARS/STARS Model', depth: 1 },
    { kind: 'project', name: 'stars', root: stars, group: 'STARS/STARS Model', depth: 2 },
    { kind: 'project', name: 'stars-swarm', root: swarm, partOf: stars, depth: 3 },
    { kind: 'project', name: 'stars-engine', root: engine, depth: 0 },
    // Names Anvil does not list: ignored.
    { kind: 'project', name: 'not-listed', root: '/opt/not-listed-here', depth: 0 },
  ]);
  await refreshAll(r);
  assert.deepEqual(view(r, 'stars').group, ['STARS', 'STARS Model']);
  assert.equal(view(r, 'stars').partOf, null);
  assert.equal(view(r, 'stars-swarm').partOf, stars);
  assert.deepEqual(view(r, 'stars-swarm').group, [], 'a JSON row with a parent has no groups of its own');
  assert.equal(view(r, 'stars-engine').partOf, null);
  assert.deepEqual(view(r, 'stars-engine').group, [], 'a row at depth 0 with no group text has no groups');
  // Projects the JSON does not name fall back to their configs.
  assert.deepEqual(view(r, 'side').group, ['Side']);
  assert.equal(view(r, 'wrappit-plugin').partOf, wrappit);
  assert.equal(r.mod.list().some((p) => p.name === 'not-listed'), false);
});

test('JSON source: a row with an unlisted path does not apply to a listed folder that has the same name', async () => {
  const r = rig();
  project(r, 'stars-swarm', 'part-of-group: Own\n');
  const other = project(r, 'elsewhere', 'part-of-group: Config\n');
  setTree(r, [
    { kind: 'group', name: 'STARS', group: 'STARS', depth: 0 },
    // The row is for /home/user/Projects/stars-swarm, which is not listed here, so it must not touch /projects/stars-swarm.
    { kind: 'project', name: 'stars-swarm', root: '/home/user/Projects/stars-swarm', group: 'STARS', partOf: other, depth: 1 },
  ]);
  await refreshAll(r);
  assert.deepEqual(view(r, 'stars-swarm').group, ['Own'], 'the listed folder keeps its config group');
  assert.equal(view(r, 'stars-swarm').partOf, null, 'no parent from the unlisted row');
  assert.deepEqual(view(r, 'elsewhere').group, ['Config']);
  assert.equal(view(r, 'elsewhere').partOf, null);
});

test('JSON source: a group row clears the groups below it, a project with no group text takes the groups above it, bad rows are skipped', async () => {
  const r = rig();
  const p1 = project(r, 'p1');
  const p2 = project(r, 'p2');
  const p3 = project(r, 'p3');
  setTree(r, {
    rows: [
      null,
      'not a row',
      { kind: 'project', name: 'p1', root: p1, depth: 'deep' }, // depth is not a number: skipped
      { kind: 'group', name: 'Top', depth: 0 },
      { kind: 'group', depth: 1 }, // no name: skipped
      { kind: 'group', name: 'Mid', depth: 1 },
      { kind: 'project', depth: 2 }, // no name or path: skipped
      { kind: 'project', name: 'p1', root: p1, depth: 2, partOf: 'nowhere' }, // unknown parent: partOf null, groups kept
      { kind: 'project', name: 'p2', root: p2, depth: 1 },
      { kind: 'group', name: 'Other', depth: 0 },
      { kind: 'project', name: 'p3', path: p3, depth: 1, partOf: p2 },
    ],
  });
  await refreshAll(r);
  assert.equal(view(r, 'p1').partOf, null);
  assert.deepEqual(view(r, 'p1').group, ['Top', 'Mid']);
  assert.deepEqual(view(r, 'p2').group, ['Top']);
  assert.equal(view(r, 'p3').partOf, p2, 'a path in partOf is resolved');
  assert.deepEqual(view(r, 'p3').group, []);
});

test('JSON source: a broken loop in the JSON is cut the same way as in the configs', async () => {
  const r = rig();
  const a = project(r, 'loop-a');
  const b = project(r, 'loop-b');
  setTree(r, [
    { kind: 'project', name: 'loop-a', root: a, partOf: b, depth: 0 },
    { kind: 'project', name: 'loop-b', root: b, partOf: a, depth: 0 },
  ]);
  await refreshAll(r);
  assert.equal(view(r, 'loop-a').partOf, b);
  assert.equal(view(r, 'loop-b').partOf, null);
});

test('JSON source: a command that fails, is unknown, prints junk or has nothing usable falls back to the configs', async () => {
  const r = rig();
  project(r, 'alpha', 'part-of-group: Alpha\n');
  project(r, 'beta', 'part-of-group: Beta\n');
  const cases = [
    () => setTree(r, null),
    () => setTree(r, [{ kind: 'project', name: 'alpha', root: path.join(r.projects, 'alpha'), depth: 0, group: 'Json' }], { exit: true }),
    () => setTree(r, 'not json at all'),
    () => setTree(r, { projects: [] }),
    () => setTree(r, { projects: [{ kind: 'group', name: 'Only', depth: 0 }] }),
    () => setTree(r, [{ kind: 'project', name: 'elsewhere', root: '/opt/elsewhere', depth: 0, partOf: '/nope' }]),
  ];
  for (const set of cases) {
    set();
    await refreshAll(r);
    assert.deepEqual(view(r, 'alpha').group, ['Alpha']);
    assert.deepEqual(view(r, 'beta').group, ['Beta']);
  }
  assert.equal(view(r, 'beta').partOf, null);
});

test('JSON source: the source switch is logged once per switch, never per call', async () => {
  const r = rig();
  const alpha = project(r, 'alpha', 'part-of-group: Alpha\n');
  setTree(r, [{ kind: 'project', name: 'alpha', root: alpha, group: 'Json', depth: 0 }]);
  await refreshAll(r);
  assert.deepEqual(view(r, 'alpha').group, ['Json']);
  assert.equal(switchLines(r).length, 1);
  await refreshAll(r);
  r.mod.list();
  r.mod.list();
  assert.equal(switchLines(r).length, 1, 'same source again: nothing logged');
  setTree(r, null);
  await refreshAll(r);
  assert.deepEqual(view(r, 'alpha').group, ['Alpha']);
  assert.equal(switchLines(r).length, 2, 'back to the configs: one more line');
  await refreshAll(r);
  assert.equal(switchLines(r).length, 2);
  assert.ok(switchLines(r)[1].includes('.wrappit/config'));
});
