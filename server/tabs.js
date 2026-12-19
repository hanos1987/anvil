'use strict';
// Anvil's open tabs, saved on the server (tabs.json in the data folder) so every device sees the same list.
// The list holds only the kind, the id and (for web tabs) the address of each tab. Clients read it and send it back whole.
const path = require('path');
const store = require('./store');

const MAX_TABS = 60;
const MAX_ID = 200;
const MAX_URL = 2000;
const KINDS = ['agent', 'doc', 'web', 'ppm'];
const MAX_PROJECT = 100;

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));
const refuse = (msg) => Object.assign(new Error(msg), { status: 400 });
// A project name as a tab keeps it: a folder name (server/ppm.js folderName), not blank, at most MAX_PROJECT characters.
const isProjectName = (v) => typeof v === 'string' && v.trim() !== '' && v.length <= MAX_PROJECT && /^[^/\\]+$/.test(v) && v !== '.' && v !== '..';

// Checks one tab and returns it with only the fields we keep: kind, id, the url (web tabs only), the page (doc tabs only) and
// the project (project PM tabs only, whose id is 'ppm:<project>').
function clean(entry) {
  if (!isPlain(entry)) throw refuse('each tab must be an object');
  if (!KINDS.includes(entry.kind)) throw refuse('tab kind must be agent, doc, web or ppm');
  if (typeof entry.id !== 'string' || entry.id === '' || entry.id.length > MAX_ID) {
    throw refuse(`tab id must be a non-empty string of at most ${MAX_ID} characters`);
  }
  // A project PM's tab names its project, and its id is the project PM's chat key.
  if (entry.kind === 'ppm') {
    if (!isProjectName(entry.project)) throw refuse(`project PM tab project must be a project name of at most ${MAX_PROJECT} characters`);
    if (entry.id !== `ppm:${entry.project}`) throw refuse('project PM tab id must be ppm:<project>');
    return { kind: 'ppm', id: entry.id, project: entry.project };
  }
  const out = { kind: entry.kind, id: entry.id };
  // Web tabs need a web address. Only http and https are kept, so a tab never opens anything else.
  if (entry.kind === 'web') {
    if (typeof entry.url !== 'string' || entry.url.length > MAX_URL || !/^https?:\/\//.test(entry.url)) {
      throw refuse(`web tab url must start with http:// or https:// and be at most ${MAX_URL} characters`);
    }
    out.url = entry.url;
  }
  // A doc tab may show one of its sub-pages: the page is that doc's id. Main (the tab's own doc) keeps no page, and any
  // other page value is dropped rather than refused.
  if (entry.kind === 'doc' && typeof entry.page === 'string' && entry.page !== '' && entry.page !== entry.id && entry.page.length <= MAX_ID) {
    out.page = entry.page;
  }
  return out;
}

// Loads the saved tab list and returns { get, set }. The list is null until it is saved once.
function create(ctx) {
  const file = path.join(ctx.config.home, 'tabs.json');
  let current = store.readJson(file, null);

  return {
    // The saved list (a copy), or null when no list has been saved yet.
    get() {
      return current === null ? null : clone(current);
    },
    // Checks the list, drops fields we do not keep, removes repeats (kind plus id, the first one stays),
    // saves it and tells every client. Returns the saved list.
    set(list) {
      if (!Array.isArray(list)) throw refuse('tabs must be a list');
      if (list.length > MAX_TABS) throw refuse(`at most ${MAX_TABS} tabs`);
      const seen = new Set();
      const saved = [];
      for (const entry of list) {
        const tab = clean(entry);
        const key = JSON.stringify([tab.kind, tab.id]);
        if (seen.has(key)) continue;
        seen.add(key);
        saved.push(tab);
      }
      current = saved;
      store.writeJson(file, current);
      ctx.bus.emit('tabs', clone(current));
      return clone(current);
    },
    // Removes the tabs that fn returns true for (fn gets one saved tab). Saves and tells every client only when something was
    // removed. Does nothing while no list is saved.
    closeWhere(fn) {
      if (current === null) return;
      const keep = current.filter((tab) => !fn(clone(tab)));
      if (keep.length === current.length) return;
      current = keep;
      store.writeJson(file, current);
      ctx.bus.emit('tabs', clone(current));
    },
  };
}

module.exports = { create };
