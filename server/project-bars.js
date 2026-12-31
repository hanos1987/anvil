'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { readJson, writeJson } = require('./store');

const STATUSES = new Set(['won', 'behind', 'tied', 'mixed', 'not tested']);

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

function create(home, activeProjects = () => []) {
  const source = path.join(home, 'bars.json');
  const saved = path.join(home, 'project-bars.json');

  function includeActive(data) {
    const normalize = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const present = new Set(data.projects.map(project => normalize(project.name)));
    for (const project of activeProjects()) {
      if (!project || project.archived || typeof project.name !== 'string' || !project.name.trim()) continue;
      const key = normalize(project.name);
      if (present.has(key)) continue;
      present.add(key);
      data.projects.push({ name: project.name, pinned: false, goals: [] });
    }
    return data;
  }

  function readSeed(file) {
    const rows = readJson(file, null);
    if (rows === null && file !== source) return [];
    const input = Array.isArray(rows) ? rows : rows?.lines;
    if (!Array.isArray(input)) throw new Error('Invalid goal list');
    const keys = new Map();
    return input.map(row => {
      if (!row || typeof row.bar !== 'string' || !row.bar.trim() ||
          typeof row.name !== 'string' || !row.name.trim()) throw new Error('Invalid goal');
      const group = typeof row.group === 'string' && row.group.trim() ? row.group : 'Goals';
      const key = JSON.stringify([row.bar, group, row.name]);
      const occurrence = keys.get(key) || 0;
      keys.set(key, occurrence + 1);
      const id = 'seed-' + createHash('sha256').update(JSON.stringify([key, occurrence])).digest('hex');
      return {
        id, bar: row.bar, name: row.name, group,
        status: STATUSES.has(row.status) ? row.status : 'not tested',
      };
    });
  }

  let seedKey, rows, lastGood, issue;
  function currentSeed() {
    try {
      const info = fs.statSync(source);
      const key = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
      if (key !== seedKey) {
        lastGood = readSeed(source);
        rows = lastGood;
        seedKey = key;
        issue = '';
      }
    } catch (err) {
      seedKey = undefined;
      rows = lastGood || readSeed(path.join(home, 'bars-fallback.json'));
      issue = err.code === 'ENOENT' && !lastGood ? '' : 'Could not load the new goal list. Showing the previous list.';
    }
    return rows;
  }

  function readEdits(seed) {
    const edits = readJson(saved, { version: 1, projects: [] });
    if (edits.version === 1) return edits;

    // The earlier format saved the full list when any goal changed.
    const projects = (edits.projects || []).map(project => {
      const changes = {};
      const added = [];
      const previous = new Set(project.goals.map(goal => goal.id));
      let aligned = true;
      for (const goal of project.goals) {
        const index = /^seed-\d+$/.test(goal.id) ? Number(goal.id.slice(5)) : -1;
        const original = seed[index];
        if (original && original.bar === project.name && original.name === goal.name) {
          if (goal.status !== original.status) changes[original.id] = goal.status;
        } else {
          if (index >= 0) aligned = false;
          added.push(goal);
        }
      }
      if (aligned) {
        for (const [index, row] of seed.entries()) {
          if (row.bar === project.name && !previous.has('seed-' + index)) changes[row.id] = null;
        }
      }
      return { name: project.name, pinned: project.pinned, changes, added };
    });
    return { version: 1, projects };
  }

  function read(seed = currentSeed(), edits = readEdits(seed)) {
    const projects = new Map();
    function get(name) {
      if (!projects.has(name)) projects.set(name, { name, pinned: false, goals: [] });
      return projects.get(name);
    }
    for (const row of seed) get(row.bar).goals.push(row);
    for (const { name, pinned, changes, added } of edits.projects) {
      const project = get(name);
      project.pinned = pinned;
      project.goals = project.goals.filter(goal => changes[goal.id] !== null)
        .map(goal => Object.hasOwn(changes, goal.id) ? { ...goal, status: changes[goal.id] } : goal)
        .concat(added);
    }
    return includeActive({ projects: [...projects.values()] });
  }

  function list(data = read()) {
    return {
      ...(issue ? { issue } : {}),
      projects: data.projects.map(project => ({
        name: project.name,
        pinned: project.pinned,
        goals: project.goals.map(({ id, name, group, status }) => ({ id, name, group, status })),
      })),
    };
  }

  function change({ project: name, action, id, title, group, status, pinned } = {}) {
    const seed = currentSeed();
    const edits = readEdits(seed);
    const project = read(seed, edits).projects.find(item => item.name === name);
    if (!project) throw fail(404, 'Project not found');
    let edit = edits.projects.find(item => item.name === name);
    if (!edit) {
      edit = { name, pinned: false, changes: {}, added: [] };
      edits.projects.push(edit);
    }
    if (action === 'pin') {
      if (typeof pinned !== 'boolean') throw fail(400, 'Pinned must be true or false');
      edit.pinned = pinned;
    } else if (action === 'add') {
      const text = typeof title === 'string' ? title.trim() : '';
      const category = typeof group === 'string' ? group.trim() : '';
      if (!text || text.length > 350 || category.length > 100) throw fail(400, 'Enter a goal of up to 350 characters');
      edit.added.push({ id: randomUUID(), bar: name, name: text, group: category || 'Goals', status: 'not tested' });
    } else {
      if (!project.goals.some(goal => goal.id === id)) throw fail(404, 'Goal not found');
      const addedIndex = edit.added.findIndex(goal => goal.id === id);
      if (action === 'remove') {
        if (addedIndex >= 0) edit.added.splice(addedIndex, 1);
        else edit.changes[id] = null;
      } else if (action === 'status' && STATUSES.has(status)) {
        if (addedIndex >= 0) edit.added[addedIndex].status = status;
        else edit.changes[id] = status;
      } else throw fail(400, 'Unknown goal change');
    }
    writeJson(saved, edits);
    return list(read(seed, edits));
  }
  return { list, change };
}

module.exports = { create };
