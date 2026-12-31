'use strict';

// The owner's name in the text the server shows. A generic name, so tests never need a real one.
process.env.ANVIL_OWNER_NAME = 'Sam';
// Tests for bin/anvil-mcp. Starts the server as a child over stdio with the MCP SDK client,
// pointed at a stub HTTP backend that records every request. Nothing touches a real Anvil.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const BIN = path.join(__dirname, '..', 'bin', 'anvil-mcp');
const TOKEN = 'testtoken';

// Fixture agents as the backend would return them.
const AGENT_ONE = {
  id: 'a-111111', name: 'anvil-1', projectName: 'anvil', mode: 'headed', status: 'attention',
  task: 'Fix it', attention: 'Claude needs your permission to use Bash', lastMessage: 'Working on it',
  chat: null, chatSource: 'explicit', chatTitle: 'PM tab', chatConfirmed: true,
};
const AGENT_TWO = {
  id: 'a-222222', name: 'anvil-2', projectName: 'anvil', mode: 'headless', status: 'done',
  task: 'Check', attention: '', lastMessage: 'Did: fix',
  chat: 'doc-city', chatSource: 'migrated-started-in', chatTitle: 'Harbor Demo', chatConfirmed: false,
};
const AGENT_NEW = {
  id: 'a-333333', name: 'anvil-3', projectName: 'anvil', mode: 'headless', status: 'working',
  task: 'Fix the bug', attention: '', lastMessage: '',
};

let stub;
let stubUrl;
let client;
let requests = [];
// Ids the secret box stub hands out, one per answer the wait can give.
const SECRET_IDS = { saved: 'abcdef012345abcdef012345', backup: 'abcdef012345abcdef012346', cancelled: 'abcdef012345abcdef012347', expired: 'abcdef012345abcdef012348', failed: 'abcdef012345abcdef012349' };
// When set, the next /api/desktop/* call fails with this status and message (one shot), so a test can
// check how the tools show the backend's refusals.
let nextDesktopError = null;

const DESKTOP_SHOT = '/home/user/.config/anvil/desktop/shots/shot-20261028-101010-ab12.png';

/** The stub's answer to one /api/desktop/* route: the same shape the backend returns. */
function desktopRoute(method, action, body) {
  if (method !== 'POST') return { status: 404, json: { error: `no route ${method} /api/desktop/${action}` } };
  if (nextDesktopError) {
    const fail = nextDesktopError;
    nextDesktopError = null;
    return { status: fail.status, json: { error: fail.error } };
  }
  const b = body || {};
  const ok = (did) => ({ status: 200, json: { ok: true, did } });
  switch (action) {
    case 'screenshot': {
      const all = b.monitor === 'all';
      return {
        status: 200,
        json: {
          path: DESKTOP_SHOT,
          monitor: all ? 'all' : b.monitor || 'HDMI-0',
          imageWidth: 1568,
          imageHeight: all ? 353 : 882,
          scale: all ? 0.245 : 1,
          screen: all ? { x: 0, y: 0, width: 6400, height: 1440 } : { x: 2560, y: 0, width: 1920, height: 1080 },
          shown: b.show === true,
        },
      };
    }
    case 'click': return ok(`Clicked ${b.button || 'left'} at ${b.x},${b.y} (screen ${b.x},${b.y}).`);
    case 'double_click': return ok(`Double-clicked at ${b.x},${b.y}.`);
    case 'move': return ok(`Moved the mouse to ${b.x},${b.y}.`);
    case 'scroll': return ok(`Scrolled ${b.direction} ${b.amount || 3}.`);
    case 'type':
      return ok(b.password
        ? `Typed a password (${b.text.length} characters).`
        : `Typed "${b.text.slice(0, 40)}" (${b.text.length} characters).`);
    case 'key': return ok(`Pressed ${b.combo}.`);
    case 'open': return ok(`Opened ${b.target}${b.app ? ` in ${b.app}` : ''}.`);
    case 'save_clipboard':
      // The real backend never sends the clipboard value back, and neither does the stub.
      return {
        status: 200,
        json: { saved: b.paths, chars: 73, backups: [`${b.paths[0]}.bak-20261028-101010`] },
      };
    default: return { status: 404, json: { error: `no route POST /api/desktop/${action}` } };
  }
}

// The two docs the stub holds. Titles and ids are fixed so the tests can check the text the tools return.
const DOC_ONE = { id: 'doc-111111111111', title: 'Game ideas', rev: 4, updated: '2026-10-30T09:00:00.000Z', by: 'pm', blocks: 10 };
const DOC_TWO = { id: 'doc-222222222222', title: 'Plans', rev: 1, updated: '2026-10-29T09:00:00.000Z', by: 'owner', blocks: 2 };
// A sub-page of DOC_ONE. A sub-page can be a parent too, so the nested tests use it.
const SUB_ONE = { id: 'doc-444444444444', title: 'Arc Lantern', rev: 2, updated: '2026-10-31T09:00:00.000Z', by: 'owner', blocks: 5, parent: 'doc-111111111111' };

// When true, the stub holds only DOC_ONE, so `_` (the only doc) resolves. Otherwise `_` is ambiguous, as the backend says.
let soleDoc = false;
// The tool-gate tests: the name the next gated call must come in under (set per test), and whether the gate denies.
let gateToolName = null;
let guestLockDeny = false;
// When set, the stub's list of docs is this one (for the sub-page tree), instead of the two above.
let docListOverride = null;
// How many screens the stub says are connected (doc_open's reply depends on it). Tests set 0 for none.
let showClients = 1;

/** Runs fn with the stub holding one doc only, so a call that leaves the doc out gets DOC_ONE. */
async function asSoleDoc(fn) {
  soleDoc = true;
  try {
    return await fn();
  } finally {
    soleDoc = false;
  }
}

/** Runs fn with the stub's list of docs set to docs, so the list can have sub-pages in it. */
async function asDocList(docs, fn) {
  docListOverride = docs;
  try {
    return await fn();
  } finally {
    docListOverride = null;
  }
}

/**
 * The stub's answer to POST /api/docs/import_markdown: the paths name what the backend would say. A file under /home/user/warn
 * imports with a warning; /home/user/missing.md is missing and /home/user/outside.md is outside the roots; a new sub-page
 * needs a parent, and replace_doc replaces the doc it names.
 */
function importMarkdownRoute(body) {
  const b = body || {};
  if (b.path === '/home/user/missing.md') return { status: 404, json: { error: `no such file: ${b.path}` } };
  if (b.path === '/home/user/outside.md') return { status: 403, json: { error: `${b.path} is outside the folders Anvil may read from (/opt, /home/user)` } };
  if (b.replace_doc !== undefined) {
    const found = [DOC_ONE, DOC_TWO, SUB_ONE].find((d) => d.id === b.replace_doc || d.title === b.replace_doc);
    if (!found) return { status: 404, json: { error: `no doc "${b.replace_doc}"` } };
    return { status: 200, json: { id: found.id, title: b.title || found.title, blocks: 4, warnings: [], replaced: true } };
  }
  if (b.parent === undefined) return { status: 400, json: { error: 'parent is required: the id or title of the doc to make the sub-page of' } };
  const warnings = b.path === '/home/user/warn.md' ? ['picture x.png was skipped: no such file'] : [];
  return { status: 200, json: { id: 'doc-555555555555', title: b.title || 'Plan', blocks: 5, warnings, replaced: false } };
}

/** The stub's answer to one /api/docs route: the list, and the PM's helper routes for a doc named in the path. */
function docRoute(method, pathname, body) {
  if (method === 'GET' && pathname === '/api/docs') {
    if (docListOverride) return { status: 200, json: { docs: docListOverride } };
    return { status: 200, json: { docs: soleDoc ? [DOC_ONE] : [DOC_ONE, DOC_TWO] } };
  }
  if (method === 'POST' && pathname === '/api/docs') {
    // A parent is an id or a title of a doc in the stub; a parent it does not hold is a 404, as the backend says.
    let parent = null;
    if (body.parent !== undefined) {
      const found = [DOC_ONE, DOC_TWO, SUB_ONE].find((d) => d.id === body.parent || d.title === body.parent);
      if (!found) return { status: 404, json: { error: `no doc "${body.parent}"` } };
      parent = found.id;
    }
    return { status: 200, json: { id: 'doc-333333333333', title: body.title, rev: 1, updated: '2026-11-01T09:00:00.000Z', by: 'pm', blocks: 1, parent } };
  }
  if (method === 'POST' && pathname === '/api/docs/import_markdown') return importMarkdownRoute(body);
  const show = /^\/api\/docs\/([^/]+)\/show$/.exec(pathname);
  if (show && method === 'POST') {
    // The tab goes to the top-level doc; a sub-page is the page on show, and its title is its own.
    const name = decodeURIComponent(show[1]);
    // _ is the only doc, as the backend reads it (the stub holds one doc when soleDoc is set).
    const found = name === '_' && soleDoc ? DOC_ONE : [DOC_ONE, DOC_TWO, SUB_ONE].find((d) => d.id === name || d.title === name);
    if (!found) return { status: 404, json: { error: `no doc "${name}"` } };
    return { status: 200, json: { ok: true, docId: found.parent || found.id, page: found.parent ? found.id : null, title: found.title, clients: showClients } };
  }
  const one = /^\/api\/docs\/([^/]+)$/.exec(pathname);
  if (one && method === 'GET') {
    const name = decodeURIComponent(one[1]);
    const found = [DOC_ONE, DOC_TWO, SUB_ONE].find((d) => d.id === name || d.title === name);
    if (!found) return { status: 404, json: { error: `no doc "${name}"` } };
    return { status: 200, json: { ...found, parent: null } };
  }
  const move = /^\/api\/docs\/([^/]+)\/move$/.exec(pathname);
  if (move && method === 'POST') {
    // The stub's own rules for a move: a doc cannot go under itself or under one of its sub-pages (one level is enough here).
    const name = decodeURIComponent(move[1]);
    const doc = [DOC_ONE, DOC_TWO, SUB_ONE].find((d) => d.id === name || d.title === name);
    if (!doc) return { status: 404, json: { error: `no doc "${name}"` } };
    let parent = null;
    if (body.parent !== undefined && body.parent !== null) {
      const found = [DOC_ONE, DOC_TWO, SUB_ONE].find((d) => d.id === body.parent || d.title === body.parent);
      if (!found) return { status: 404, json: { error: `no doc "${body.parent}"` } };
      parent = found.id;
    }
    const holder = [DOC_ONE, DOC_TWO, SUB_ONE].find((d) => d.id === parent);
    if (parent === doc.id || (holder && holder.parent === doc.id)) {
      return { status: 400, json: { error: 'a doc cannot go under itself or under one of its sub-pages' } };
    }
    return { status: 200, json: { id: doc.id, title: doc.title, rev: doc.rev, updated: doc.updated, by: doc.by, blocks: doc.blocks, parent } };
  }
  const folders =/^\/api\/docs\/([^/]+)\/folders$/.exec(pathname);
  if (folders && method === 'POST') {
    const name = decodeURIComponent(folders[1]);
    if (name === '_' && !soleDoc) return { status: 409, json: { error: `there is more than one doc; name one: "${DOC_ONE.title}" [${DOC_ONE.id}], "${DOC_TWO.title}" [${DOC_TWO.id}]` } };
    if (body && body.path === '/etc') return { status: 400, json: { error: '/etc cannot be linked: it is the root, a system folder, or Anvil\'s own data' } };
    return { status: 201, json: { id: 'f-abcdef12', label: (body && body.label) || 'Shots', path: body.path } };
  }
  const m = /^\/api\/docs\/([^/]+)\/pm\/(read|add_block|update_block|remove_block|tick|add_image|add_video|comment)$/.exec(pathname);
  if (!m) return { status: 404, json: { error: `no route ${method} ${pathname}` } };
  let name = decodeURIComponent(m[1]);
  const b = body || {};
  if (name === '_') {
    if (!soleDoc) {
      return { status: 409, json: { error: `there is more than one doc; name one: "${DOC_ONE.title}" [${DOC_ONE.id}], "${DOC_TWO.title}" [${DOC_TWO.id}]` } };
    }
    name = DOC_ONE.id;
  }
  const doc = [DOC_ONE, DOC_TWO].find((d) => d.id === name || d.title === name);
  if (!doc) return { status: 404, json: { error: `no doc "${name}"` } };
  switch (m[2]) {
    case 'read':
      return { status: 200, json: { text: `# ${doc.title}   [${doc.id}, rev ${doc.rev}]\n## Ideas   [b2]\n[b3] Low-poly platformer` } };
    case 'add_block':
      if (b.section === 'Nope') return { status: 404, json: { error: 'no section "Nope". Sections: Ideas, Mechanics' } };
      return { status: 200, json: { ref: 'b11', doc: { id: doc.id, title: doc.title } } };
    case 'update_block':
      if (b.ref === 'b9') return { status: 404, json: { error: 'no block b9' } };
      return { status: 200, json: { ref: b.ref } };
    case 'remove_block':
      if (b.ref === 'b9') return { status: 404, json: { error: 'no block b9' } };
      if (b.ref.includes('.')) return { status: 400, json: { error: `remove a whole block: use ${b.ref.split('.')[0]}, not ${b.ref}` } };
      return { status: 200, json: { ref: b.ref, doc: { id: doc.id, title: doc.title } } };
    case 'tick':
      return { status: 200, json: { ref: b.ref.includes('.') ? b.ref : `${b.ref}.1`, done: b.done === undefined ? true : b.done } };
    case 'add_image':
      if (!b.section && !b.after) return { status: 400, json: { error: 'section or after is required: the heading text, or a block ref such as b7' } };
      if (b.after === 'b99') return { status: 404, json: { error: 'no block b99' } };
      if (b.path === '/missing.png') return { status: 404, json: { error: 'no such file' } };
      if (b.path === '/home/user/clip.mp4') return { status: 200, json: { ref: 'b13', asset: 'asset-abcdef654321', kind: 'video' } };
      return { status: 200, json: { ref: 'b12', asset: 'asset-abcdef123456', kind: 'image' } };
    case 'add_video':
      if (b.path === '/missing.mp4') return { status: 404, json: { error: 'no such file' } };
      if (b.path === '/home/user/shot.png') return { status: 400, json: { error: 'add_video takes an MP4 or WebM file: use add_image for a picture' } };
      return { status: 200, json: { ref: 'b13', asset: 'asset-abcdef654321', kind: 'video' } };
    case 'comment':
      // b4 stands for a picture block: a comment on it has no words, and a pin when x and y are sent.
      if (b.ref === 'b4') return { status: 200, json: { ref: 'cm-pic001', on: null, picture: true, pin: b.x === undefined ? null : 1, doc: { id: doc.id, title: doc.title } } };
      if (b.reply_to === 'c9') return { status: 404, json: { error: 'no comment c9' } };
      if (b.reply_to) return { status: 200, json: { ref: `${b.reply_to}.r2`, on: null, doc: { id: doc.id, title: doc.title } } };
      if (b.quote === 'nope') return { status: 400, json: { error: 'the words "nope" are not in b3: quote the exact words that doc_read shows' } };
      return { status: 200, json: { ref: 'cm-7f3a9c', on: b.ref ? b.quote || 'Low-poly' : null, doc: { id: doc.id, title: doc.title } } };
    default:
      return { status: 404, json: { error: `no route ${method} ${pathname}` } };
  }
}

/** Answer one request. Returns { status, json }. */
// A one-pixel PNG, for the picture a Studio tool hands the PM.
const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** The stub's answer to POST /api/studio/action: pictures go back the way the real server sends image_look. */
function studioRoute(body) {
  const { name } = body || {};
  if (name === 'image_look') return { status: 200, json: { ok: true, result: 'Picture "T" 1x1.', images: [{ label: 'whole', mime: 'image/png', data: PIXEL_PNG }] } };
  if (name === 'image_get') {
    const over = Buffer.alloc(1700 * 1024, 1).toString('base64');
    return { status: 200, json: { ok: true, result: 'Two pictures.', images: [{ mime: 'image/png', data: over }, { mime: 'text/html', data: 'PGI+' }, { mime: 'image/png', data: 'not base64!' }] } };
  }
  return { status: 200, json: { ok: true, result: 'plain text' } };
}

function route(method, pathname, query, body) {
  if (pathname.includes('/ghost')) return { status: 400, json: { error: 'unknown agent: ghost' } };
  // The tool gate (asked by anvil-mcp itself while ANVIL_PM_RUNTIME is opencode): allowed unless guestLock says no,
  // and it echoes the tool name it saw, so the query is checked too.
  if (method === 'GET' && pathname === '/api/pm/gate') {
    const search = new URLSearchParams(query);
    if (search.get('tool') !== `mcp__anvil__${gateToolName}`) return { status: 200, json: { allow: false, reason: 'the gate saw another tool' } };
    return { status: 200, json: { allow: !guestLockDeny, reason: guestLockDeny ? 'guest turn: this tool is locked' : '' } };
  }
  if (method === 'POST' && pathname === '/api/studio/action') return studioRoute(body);
  if (pathname.startsWith('/api/desktop/')) return desktopRoute(method, pathname.slice('/api/desktop/'.length), body);
  if (pathname.startsWith('/api/docs')) return docRoute(method, pathname, body);
  // The Iteration Viewer (server/iterations.js): one viewer named Stars with three iterations.
  if (pathname.startsWith('/api/iterations')) {
    const stars = { id: 'stars', name: 'Stars', reference_path: '/r/target.png', watch_glob: '/r/{after*.png,pass*.png}' };
    if (method === 'GET' && pathname === '/api/iterations') return { status: 200, json: [stars] };
    if (method === 'POST' && pathname === '/api/iterations') return { status: 200, json: { ...stars, name: body.name, reference_path: body.reference_path, watch_glob: body.watch_glob } };
    if (method === 'GET' && pathname === '/api/iterations/stars') return { status: 200, json: { viewer: stars, reference: null, iterations: [], count: 3 } };
    if (method === 'POST' && /^\/api\/iterations\/stars\/(remove|show)$/.test(pathname)) return { status: 200, json: { ok: true, id: 'stars' } };
    return { status: 404, json: { error: 'not found' } };
  }
  if (method === 'GET' && pathname === '/api/projects') {
    return {
      status: 200,
      json: [
        {
          name: 'anvil', path: '/opt/anvil', wrappit: true, summary: 'Voice PM app', agents: 2,
          daysIdle: 0, sizeBytes: 1288490189, todos: 2, notesBehind: 3, archived: false,
        },
        {
          name: 'empty', path: '/opt/empty', wrappit: false, summary: '', agents: 0,
          daysIdle: 45, sizeBytes: 340 * 1024, todos: 0, notesBehind: 0, archived: true,
        },
      ],
    };
  }
  if (method === 'GET' && pathname === '/api/projects/brief') {
    return {
      status: 200,
      json: {
        project: { name: 'anvil', path: '/opt/anvil', sizeBytes: 1288490189 },
        brief: 'Anvil is a desktop app.',
        recentCommits: 'abc1234 first commit\ndef5678 second',
        lastCommit: 'abc1234 2026-10-22T09:00:00+00:00 first commit',
        daysIdle: 0,
        notesBehind: 3,
        todos: [{ id: 1, title: 'Phone access', by: 'person', added: '2026-10-22', state: 'open' }],
        notesWarning: 'PROJECT.md was last updated 2026-10-20 but there are 6 commits since; it may be out of date.',
      },
    };
  }
  if (method === 'GET' && pathname === '/api/projects/todos') {
    const all = query.includes('all=1');
    const items = [{ id: 1, title: 'Phone access', by: 'person', added: '2026-10-22', state: 'open' }];
    if (all) items.push({ id: 2, title: 'Old idea', by: 'agent', added: '2026-10-01', state: 'done' });
    return { status: 200, json: items };
  }
  if (method === 'POST' && pathname === '/api/projects/todos') {
    return { status: 200, json: [{ id: 1, title: 'Phone access', by: 'person', added: '2026-10-22', state: 'open' }, { id: 3, title: body.text, by: 'person', added: '2026-10-26', state: 'open' }] };
  }
  if (method === 'POST' && pathname.startsWith('/api/projects/todos/')) {
    return { status: 200, json: [] };
  }
  if (method === 'POST' && pathname === '/api/projects/archive') {
    return { status: 200, json: { name: body.project, path: '/opt/' + body.project, archived: body.archived } };
  }
  if (method === 'PUT' && pathname === '/api/pm/model') {
    if (body.model === 'claude-gpt') return { status: 400, json: { error: 'model must be one of the Claude models' } };
    return { status: 200, json: { ok: true, model: body.model } };
  }
  if (method === 'POST' && pathname === '/api/projects') {
    return { status: 200, json: { name: body.name, path: '/opt/demo' } };
  }
  if (method === 'GET' && pathname === '/api/agents') return { status: 200, json: [AGENT_ONE, AGENT_TWO] };
  if (method === 'POST' && pathname === '/api/agents') return { status: 200, json: AGENT_NEW };
  if (method === 'POST' && pathname === '/api/agents/anvil-2/send') {
    return { status: 200, json: { ...AGENT_TWO, status: 'working' } };
  }
  if (method === 'GET' && pathname === '/api/agents/anvil-2/read') {
    return { status: 200, json: { agent: AGENT_TWO, screen: 'line one\nline two\nline three\nline four\nline five\nline six\n' } };
  }
  if (method === 'GET' && pathname === '/api/agents/anvil-1/read') {
    return { status: 200, json: { agent: AGENT_ONE, screen: '$ ' } };
  }
  if (method === 'POST' && pathname === '/api/agents/anvil-2/stop') {
    return { status: 200, json: { ...AGENT_TWO, status: 'stopped' } };
  }
  if (method === 'POST' && pathname === '/api/agents/anvil-2/show') return { status: 200, json: { ok: true } };
  if (method === 'POST' && /^\/api\/agents\/[^/]+\/chat$/.test(pathname)) {
    if (body.chat === 'no such doc') return { status: 400, json: { error: 'no doc "no such doc"' } };
    const title = body.chat === 'pm' ? 'PM tab' : 'Harbor Demo';
    return { status: 200, json: { ...AGENT_TWO, chat: body.chat === 'pm' ? null : 'doc-city', chatSource: 'explicit', chatTitle: title, chatConfirmed: true } };
  }
  if (method === 'POST' && pathname === '/api/projects/chat') {
    if (body.chat === 'no such doc') return { status: 400, json: { error: 'no doc "no such doc"' } };
    return { status: 200, json: { ok: true, project: body.project, chat: body.chat === 'pm' ? null : 'doc-city' } };
  }
  // A headed agent (anvil-1) changes its effort now; a headless one (anvil-2) applies it on its next run.
  if (method === 'POST' && pathname === '/api/agents/anvil-1/effort') {
    return { status: 200, json: { ...AGENT_ONE, effort: body.effort, applies: 'now' } };
  }
  if (method === 'POST' && pathname === '/api/agents/anvil-2/effort') {
    return { status: 200, json: { ...AGENT_TWO, effort: body.effort, applies: 'next turn' } };
  }
  if (method === 'POST' && pathname === '/api/pm/show_image') {
    if (body.path === '/missing.png') return { status: 404, json: { error: 'no such file' } };
    return { status: 200, json: { id: 'img-abcdef123456', type: 'image/png', bytes: 42 } };
  }
  if (method === 'POST' && pathname === '/api/pm/attention') {
    if (!body.summary) return { status: 400, json: { error: 'summary is empty' } };
    if (body.summary.length > 200) return { status: 400, json: { error: 'summary is longer than 200 characters' } };
    return { status: 200, json: { ok: true } };
  }
  if (method === 'POST' && pathname === '/api/pm/pin') {
    if (!body.summary) return { status: 400, json: { error: 'summary is empty' } };
    if (body.summary.length > 200) return { status: 400, json: { error: 'summary is longer than 200 characters' } };
    return { status: 200, json: { ok: true } };
  }
  if (method === 'POST' && pathname === '/api/pm/send_file') {
    if (body.path === '/missing.log') return { status: 404, json: { error: 'no such file' } };
    if (body.path === '/huge.zip') return { status: 413, json: { error: 'file is 30.0 MB; the limit is 25 MB' } };
    return { status: 200, json: { id: 'file-abcdef123456', name: 'build.log', type: 'text/plain', bytes: 2048 } };
  }
  // Secret boxes: the id picks the answer the wait gives (the module decides the real ones; the stub only replays them).
  if (method === 'POST' && pathname === '/api/pm/secret') {
    if (body.path.startsWith('/tmp/')) return { status: 400, json: { error: 'the file must be under /home or /etc' } };
    const byLabel = { 'backup me': SECRET_IDS.backup, 'cancel me': SECRET_IDS.cancelled, 'expire me': SECRET_IDS.expired, 'fail me': SECRET_IDS.failed };
    return { status: 200, json: { id: byLabel[body.label] || SECRET_IDS.saved, expiresAt: '2026-11-18T12:10:00.000Z' } };
  }
  const waitMatch = /^\/api\/pm\/secret\/([^/]+)\/wait$/.exec(pathname);
  if (method === 'GET' && waitMatch) {
    const answers = {
      [SECRET_IDS.saved]: { ok: true, path: '/home/user/keys/app.pem', bytes: 33, fingerprint: '0a1b2c3d', backup: null },
      [SECRET_IDS.backup]: { ok: true, path: '/home/user/keys/app.pem', bytes: 40, fingerprint: 'deadbeef', backup: '/home/user/keys/app.pem.bak-20261118120000' },
      [SECRET_IDS.cancelled]: { ok: false, reason: 'cancelled' },
      [SECRET_IDS.expired]: { ok: false, reason: 'expired' },
      [SECRET_IDS.failed]: { ok: false, reason: 'error', message: 'EACCES: permission denied' },
    };
    if (!answers[waitMatch[1]]) return { status: 404, json: { error: 'no such secret box' } };
    return { status: 200, json: answers[waitMatch[1]] };
  }
  return { status: 404, json: { error: `no route ${method} ${pathname}` } };
}

/** Stub backend: checks the bearer token, records the request, then answers it. */
function handleStub(req, res) {
  const url = new URL(req.url, 'http://stub');
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    requests.push({
      method: req.method,
      path: url.pathname,
      query: url.search,
      auth: req.headers.authorization,
      contentType: req.headers['content-type'] || null,
      body,
    });
    let answer;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) answer = { status: 401, json: { error: 'unauthorized' } };
    else answer = route(req.method, url.pathname, url.search, body);
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer.json));
  });
}

/** Start an MCP client with the server pointed at baseUrl. extraEnv goes on the child's environment. */
async function connect(baseUrl, token, extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_OWNER_NAME: 'Sam', ANVIL_URL: baseUrl, ANVIL_TOKEN: token, ...extraEnv },
  });
  const c = new Client({ name: 'anvil-mcp-test', version: '0.0.0' });
  await c.connect(transport);
  return c;
}

/** Call a tool and return its text and error flag. */
async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  assert.equal(res.content[0].type, 'text');
  return { text: res.content[0].text, isError: res.isError === true };
}

/** The most recent request the stub received. */
function last() {
  assert.ok(requests.length > 0, 'the backend got no request');
  return requests[requests.length - 1];
}

before(async () => {
  stub = http.createServer(handleStub);
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  stubUrl = `http://127.0.0.1:${stub.address().port}`;
  // Every optional part on, so every tool and model shows; test/extras.test.js has the machine without them.
  client = await connect(stubUrl, TOKEN, { ANVIL_EXTRAS: 'local,claude2,opencode,wrappit,desktop' });
});

after(async () => {
  if (client) await client.close();
  await new Promise((resolve) => stub.close(resolve));
});

// The Studio modes' commands, each a studio_ tool of its own (see server/studio/registry.mjs).
const STUDIO_TOOLS = [
  '3d_add', '3d_add_model', '3d_background', '3d_bulk', '3d_close_land', '3d_collider', '3d_duplicate', '3d_get', '3d_goto', '3d_land_art', '3d_land_get', '3d_layers', '3d_look', '3d_marker_edit', '3d_markers', '3d_open_land', '3d_probe', '3d_remove', '3d_replace', '3d_select', '3d_select_many', '3d_shape', '3d_terrain', '3d_update', '3d_water', '3d_window_check',
  'asset_add_file', 'asset_add_url', 'asset_list', 'asset_place', 'asset_remove', 'chat_show_media', 'flow_add_box', 'flow_connect',
  'flow_disconnect', 'flow_remove_box', 'flow_update_box', 'get_state', 'history_list', 'image_adjust', 'image_close',
  'image_diff', 'image_draw', 'image_export', 'image_fill', 'image_filter', 'image_get', 'image_layer', 'image_look', 'image_new',
  'image_open', 'image_probe', 'image_render_code', 'image_select', 'image_text', 'image_transform', 'redo', 'set_mode', 'set_tool',
  'ui_set_pane', 'undo', 'web_export_html', 'web_find', 'web_get_element', 'web_get_outline', 'web_get_page_css',
  'web_insert_html', 'web_remove_element', 'web_replace_element', 'web_replace_page', 'web_select', 'web_set_attribute',
  'web_set_page_css', 'web_set_style', 'web_set_text', 'web_set_title',
].map((name) => `studio_${name}`);

test('the server offers exactly the Anvil tools, plus the sixty-seven Studio tools', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).filter((n) => n.startsWith('studio_')).sort(), [...STUDIO_TOOLS].sort());
  assert.deepEqual(
    tools.map((t) => t.name).filter((n) => !n.startsWith('studio_')).sort(),
    [
      'add_todo', 'archive_project', 'carrier_limits', 'clear_questions', 'create_project', 'desktop_click', 'desktop_double_click', 'desktop_key',
      'desktop_move', 'desktop_open', 'desktop_save_clipboard', 'desktop_screenshot', 'desktop_scroll', 'desktop_type',
      'doc_add_block', 'doc_add_image', 'doc_add_video', 'doc_comment', 'doc_create', 'doc_import_markdown', 'doc_link_folder', 'doc_list', 'doc_move', 'doc_open', 'doc_read', 'doc_remove_block', 'doc_tick',
      'doc_update_block',
      'guest_add_note', 'guest_list_pages', 'guest_read_page', 'guest_reply',
      'iteration_view_list', 'iteration_view_remove', 'iteration_view_set', 'iteration_view_show',
      'list_agents', 'list_projects', 'memory_list', 'memory_read', 'memory_save', 'needs_attention', 'pin_message', 'project_brief', 'project_todos', 'read_agent', 'request_screen_recording', 'resume_agent',
      'secret_box', 'secret_copy', 'send_file', 'send_to_agent', 'set_agent_chat', 'set_agent_effort', 'set_owner_name', 'set_pm_model', 'set_project_chat', 'show_agent', 'show_image', 'start_agent', 'stop_agent', 'stop_screen_recording', 'update_todo',
    ].sort(),
  );
});

test('doc_list: GET /api/docs; one line per doc with its title, id, revision and block count', async () => {
  const r = await call('doc_list');
  assert.equal(last().method, 'GET');
  assert.equal(last().path, '/api/docs');
  assert.equal(r.isError, false);
  assert.equal(r.text, '- Game ideas [doc-111111111111] rev 4, 10 blocks\n- Plans [doc-222222222222] rev 1, 2 blocks');
});

test('doc_create: POST /api/docs with the title; the reply names the new doc, its id and its revision', async () => {
  const r = await call('doc_create', { title: 'Level design' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/docs');
  assert.deepEqual(last().body, { title: 'Level design' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Created "Level design" [doc-333333333333] (rev 1).');
});

test('doc_create: with parent (a title or an id) the body carries it, and the reply says the sub-page and names its parent', async () => {
  const byTitle = await call('doc_create', { title: 'Arc Lantern', parent: 'Plans' });
  assert.deepEqual(requests.at(-2).body, { title: 'Arc Lantern', parent: 'Plans' }, 'the POST has the parent as given');
  assert.equal(last().path, `/api/docs/${DOC_TWO.id}`, 'the parent title is read back by its id');
  assert.equal(byTitle.isError, false);
  assert.equal(byTitle.text, 'Created "Arc Lantern" [doc-333333333333] (rev 1) as a sub-page of "Plans" [doc-222222222222].');
  const byId = await call('doc_create', { title: 'Arc Lantern', parent: DOC_ONE.id });
  assert.equal(byId.text, 'Created "Arc Lantern" [doc-333333333333] (rev 1) as a sub-page of "Game ideas" [doc-111111111111].');
});

test('doc_create: a parent the backend does not hold is an error, and nothing is named as created', async () => {
  const r = await call('doc_create', { title: 'Lost', parent: 'Nowhere' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'no doc "Nowhere"');
});

test('doc_list: sub-pages sit under their doc, indented and marked; a doc whose parent is not listed is top-level', async () => {
  const sub = { id: 'doc-444444444444', title: 'Arc Lantern', rev: 2, updated: '2026-10-31T09:00:00.000Z', by: 'owner', blocks: 5, parent: DOC_ONE.id };
  const orphan = { id: 'doc-555555555555', title: 'Lost', rev: 1, updated: '2026-10-28T09:00:00.000Z', by: 'owner', blocks: 1, parent: 'doc-999999999999' };
  const r = await asDocList([DOC_ONE, sub, DOC_TWO, orphan], () => call('doc_list'));
  assert.equal(r.isError, false);
  assert.equal(r.text, [
    '- Game ideas [doc-111111111111] rev 4, 10 blocks',
    '  - Arc Lantern [doc-444444444444] rev 2, 5 blocks (sub-page)',
    '- Plans [doc-222222222222] rev 1, 2 blocks',
    '- Lost [doc-555555555555] rev 1, 1 blocks',
  ].join('\n'));
});

test('doc_create: a sub-page can be the parent too, and the reply names it by its title', async () => {
  const r = await call('doc_create', { title: 'Tower', parent: 'Arc Lantern' });
  assert.deepEqual(requests.at(-2).body, { title: 'Tower', parent: 'Arc Lantern' }, 'the POST has the parent as given');
  assert.equal(last().path, `/api/docs/${SUB_ONE.id}`, 'the parent title is read back by its id');
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Created "Tower" [doc-333333333333] (rev 1) as a sub-page of "Arc Lantern" [doc-444444444444].');
});

test('doc_move: POST /api/docs/<doc>/move with the parent; the reply names both docs', async () => {
  const r = await call('doc_move', { doc: 'Plans', parent: 'Game ideas' });
  assert.equal(requests.at(-2).method, 'POST');
  assert.equal(requests.at(-2).path, '/api/docs/Plans/move');
  assert.deepEqual(requests.at(-2).body, { parent: 'Game ideas' });
  assert.equal(last().path, `/api/docs/${DOC_ONE.id}`, 'the parent title is read back by its id');
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Moved "Plans" [doc-222222222222] under "Game ideas" [doc-111111111111].');
});

test('doc_move: with no parent, or an empty one, the doc goes to the top level; the body says null', async () => {
  let r = await call('doc_move', { doc: 'Arc Lantern' });
  assert.deepEqual(last().body, { parent: null });
  assert.equal(last().path, `/api/docs/${encodeURIComponent('Arc Lantern')}/move`, 'no parent title is read back for the top level');
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Moved "Arc Lantern" [doc-444444444444] to the top level.');
  r = await call('doc_move', { doc: 'Arc Lantern', parent: '' });
  assert.deepEqual(last().body, { parent: null }, 'an empty parent is the top level too');
  assert.equal(r.text, 'Moved "Arc Lantern" [doc-444444444444] to the top level.');
});

test('doc_move: a doc under itself, or under its own sub-page, is refused as a tool error with the server message', async () => {
  const self = await call('doc_move', { doc: 'Plans', parent: 'Plans' });
  assert.equal(self.isError, true);
  assert.equal(self.text, 'a doc cannot go under itself or under one of its sub-pages');
  const under = await call('doc_move', { doc: 'Game ideas', parent: 'Arc Lantern' });
  assert.equal(under.isError, true);
  assert.equal(under.text, 'a doc cannot go under itself or under one of its sub-pages');
});

test('doc_list: a three-level tree is printed in order, each level one step further in', async () => {
  const tower = { id: 'doc-666666666666', title: 'Tower', rev: 1, updated: '2026-10-31T10:00:00.000Z', by: 'owner', blocks: 1, parent: SUB_ONE.id };
  const r = await asDocList([DOC_ONE, SUB_ONE, tower, DOC_TWO], () => call('doc_list'));
  assert.equal(r.isError, false);
  assert.equal(r.text, [
    '- Game ideas [doc-111111111111] rev 4, 10 blocks',
    '  - Arc Lantern [doc-444444444444] rev 2, 5 blocks (sub-page)',
    '    - Tower [doc-666666666666] rev 1, 1 blocks (sub-page)',
    '- Plans [doc-222222222222] rev 1, 2 blocks',
  ].join('\n'));
});

test('doc_read: with no doc named it asks for _, and with two docs the backend says to name one', async () => {
  const r = await call('doc_read');
  assert.equal(last().method, 'GET');
  assert.equal(last().path, '/api/docs/_/pm/read');
  assert.equal(r.isError, true);
  assert.match(r.text, /name one: "Game ideas" \[doc-111111111111\]/);
});

test('doc_read: with one doc, _ is that doc and its text is returned as the backend renders it', async () => {
  const r = await asSoleDoc(() => call('doc_read'));
  assert.equal(last().path, '/api/docs/_/pm/read');
  assert.equal(r.isError, false);
  assert.equal(r.text, '# Game ideas   [doc-111111111111, rev 4]\n## Ideas   [b2]\n[b3] Low-poly platformer');
});

test('doc_read: a named doc (title or id) is read by that name, URL-encoded', async () => {
  const r = await call('doc_read', { doc: 'Plans' });
  assert.equal(last().path, '/api/docs/Plans/pm/read');
  assert.equal(r.isError, false);
  assert.match(r.text, /^# Plans   \[doc-222222222222, rev 1\]/);
  await call('doc_read', { doc: 'Game ideas / v2' });
  assert.equal(last().path, `/api/docs/${encodeURIComponent('Game ideas / v2')}/pm/read`, 'the doc name is URL-encoded');
});

test('doc_add_block: POST pm/add_block by pm with the section, kind and text; the reply gives the new ref', async () => {
  const r = await asSoleDoc(() => call('doc_add_block', { section: 'Ideas', kind: 'bullet', text: 'Low-poly gravity flip' }));
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/docs/_/pm/add_block');
  assert.deepEqual(last().body, { by: 'pm', section: 'Ideas', kind: 'bullet', text: 'Low-poly gravity flip' });
  assert.equal(r.text, 'Added b11 to "Game ideas" in Ideas.');
  assert.equal(r.isError, false);
});

test('doc_add_block: after and create_section are passed through; no section in the reply when none is given', async () => {
  const r = await call('doc_add_block', { doc: 'Plans', kind: 'quote', text: 'Keep it short', after: 'b2', create_section: true });
  assert.equal(last().path, '/api/docs/Plans/pm/add_block');
  assert.deepEqual(last().body, { by: 'pm', kind: 'quote', text: 'Keep it short', after: 'b2', create_section: true });
  assert.equal(r.text, 'Added b11 to "Plans".');
});

test('doc_add_block: an unknown section is an error that lists the sections; a bad kind is refused before the backend is called', async () => {
  let r = await asSoleDoc(() => call('doc_add_block', { section: 'Nope', kind: 'paragraph', text: 'x' }));
  assert.equal(r.isError, true);
  assert.equal(r.text, 'no section "Nope". Sections: Ideas, Mechanics');
  const before = requests.length;
  r = await call('doc_add_block', { section: 'Ideas', kind: 'table', text: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
  assert.equal(requests.length, before, 'the backend must not be called');
});

test('doc_update_block: POST pm/update_block by pm with the ref and the new text', async () => {
  const r = await asSoleDoc(() => call('doc_update_block', { ref: 'b3', text: 'Low-poly platformer, gravity flip' }));
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/docs/_/pm/update_block');
  assert.deepEqual(last().body, { by: 'pm', ref: 'b3', text: 'Low-poly platformer, gravity flip' });
  assert.equal(r.text, 'Updated b3.');
  const item = await call('doc_update_block', { doc: 'Plans', ref: 'b4.2', done: true });
  assert.deepEqual(last().body, { by: 'pm', ref: 'b4.2', done: true });
  assert.equal(item.text, 'Updated b4.2.');
  const bad = await asSoleDoc(() => call('doc_update_block', { ref: 'b9', text: 'x' }));
  assert.equal(bad.isError, true);
  assert.equal(bad.text, 'no block b9');
});

test('doc_remove_block: POST pm/remove_block by pm with the ref; the reply names the block and the doc; a list item or unknown block is an error', async () => {
  const r = await asSoleDoc(() => call('doc_remove_block', { ref: 'b3' }));
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/docs/_/pm/remove_block');
  assert.deepEqual(last().body, { by: 'pm', ref: 'b3' });
  assert.equal(r.text, `Removed b3 from ${DOC_ONE.title}.`);
  const named = await call('doc_remove_block', { doc: 'Plans', ref: 'b4' });
  assert.equal(last().path, '/api/docs/Plans/pm/remove_block');
  assert.equal(named.text, 'Removed b4 from Plans.');
  const item = await call('doc_remove_block', { doc: 'Plans', ref: 'b4.2' });
  assert.equal(item.isError, true);
  assert.equal(item.text, 'remove a whole block: use b4, not b4.2');
  const bad = await asSoleDoc(() => call('doc_remove_block', { ref: 'b9' }));
  assert.equal(bad.isError, true);
  assert.equal(bad.text, 'no block b9');
});

test('doc_tick: POST pm/tick by pm; ticked by default, unticked with done false', async () => {
  let r = await asSoleDoc(() => call('doc_tick', { ref: 'b6.2' }));
  assert.equal(last().path, '/api/docs/_/pm/tick');
  assert.deepEqual(last().body, { by: 'pm', ref: 'b6.2' });
  assert.equal(r.text, 'Ticked b6.2.');
  r = await call('doc_tick', { doc: 'Plans', ref: 'b6.2', done: false });
  assert.equal(last().path, '/api/docs/Plans/pm/tick');
  assert.deepEqual(last().body, { by: 'pm', ref: 'b6.2', done: false });
  assert.equal(r.text, 'Unticked b6.2.');
});

test('doc_add_image: POST pm/add_image by pm with the path, section and caption; a missing file is an error', async () => {
  const r = await asSoleDoc(() => call('doc_add_image', { path: '/home/user/shot.png', section: 'Art direction', caption: 'The hall' }));
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/docs/_/pm/add_image');
  assert.deepEqual(last().body, { by: 'pm', path: '/home/user/shot.png', section: 'Art direction', caption: 'The hall' });
  assert.equal(r.text, 'Added the picture as b12 in Art direction.');
  await asSoleDoc(() => call('doc_add_image', { path: '/home/user/shot.png', section: 'Art direction' }));
  assert.deepEqual(last().body, { by: 'pm', path: '/home/user/shot.png', section: 'Art direction', caption: '' });
  const missing = await asSoleDoc(() => call('doc_add_image', { path: '/missing.png', section: 'Art direction' }));
  assert.equal(missing.isError, true);
  assert.equal(missing.text, 'no such file');
  // A video through the picture tool: the route says kind video, and the reply says so.
  const clip = await asSoleDoc(() => call('doc_add_image', { path: '/home/user/clip.mp4', section: 'Art direction', caption: 'Turn' }));
  assert.equal(last().path, '/api/docs/_/pm/add_image');
  assert.equal(clip.text, 'Added the video as b13 in Art direction.');
});

test('doc_add_image after: POST pm/add_image with after (and no section) and the reply says after; a video works too; neither is an error', async () => {
  const r = await asSoleDoc(() => call('doc_add_image', { path: '/home/user/shot.png', after: 'b4', caption: 'The hall' }));
  assert.equal(last().path, '/api/docs/_/pm/add_image');
  assert.deepEqual(last().body, { by: 'pm', path: '/home/user/shot.png', caption: 'The hall', after: 'b4' });
  assert.equal(r.text, 'Added the picture as b12 after b4.');
  const clip = await asSoleDoc(() => call('doc_add_image', { path: '/home/user/clip.mp4', after: 'b2' }));
  assert.deepEqual(last().body, { by: 'pm', path: '/home/user/clip.mp4', caption: '', after: 'b2' });
  assert.equal(clip.text, 'Added the video as b13 after b2.');
  const gone = await asSoleDoc(() => call('doc_add_image', { path: '/home/user/shot.png', after: 'b99' }));
  assert.equal(gone.isError, true);
  assert.equal(gone.text, 'no block b99');
  const neither = await asSoleDoc(() => call('doc_add_image', { path: '/home/user/shot.png' }));
  assert.equal(neither.isError, true);
  assert.equal(neither.text, 'section or after is required: the heading text, or a block ref such as b7');
});

test('doc_add_video: POST pm/add_video by pm with the path, section and caption; a picture or a missing file is an error', async () => {
  const r = await asSoleDoc(() => call('doc_add_video', { path: '/home/user/clip.mp4', section: 'Art direction', caption: 'The hall' }));
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/docs/_/pm/add_video');
  assert.deepEqual(last().body, { by: 'pm', path: '/home/user/clip.mp4', section: 'Art direction', caption: 'The hall' });
  assert.equal(r.text, 'Added the video as b13 in Art direction.');
  await asSoleDoc(() => call('doc_add_video', { path: '/home/user/clip.mp4', section: 'Art direction' }));
  assert.deepEqual(last().body, { by: 'pm', path: '/home/user/clip.mp4', section: 'Art direction', caption: '' });
  const picture = await asSoleDoc(() => call('doc_add_video', { path: '/home/user/shot.png', section: 'Art direction' }));
  assert.equal(picture.isError, true);
  assert.match(picture.text, /add_video takes an MP4 or WebM file/);
  const missing = await asSoleDoc(() => call('doc_add_video', { path: '/missing.mp4', section: 'Art direction' }));
  assert.equal(missing.isError, true);
  assert.equal(missing.text, 'no such file');
});

test('doc_comment: a picture (b4) takes a comment on the whole picture, or a pin with x and y; the reply says which', async () => {
  let r = await asSoleDoc(() => call('doc_comment', { ref: 'b4', text: 'The sign is wrong' }));
  assert.equal(last().path, '/api/docs/_/pm/comment');
  assert.deepEqual(last().body, { by: 'pm', text: 'The sign is wrong', ref: 'b4' });
  assert.equal(r.text, 'Added comment cm-pic001 on b4 (the whole picture).');
  r = await asSoleDoc(() => call('doc_comment', { ref: 'b4', text: 'Here', x: 0.35, y: 0.6 }));
  assert.equal(last().body.x, 0.35);
  assert.equal(last().body.y, 0.6);
  assert.equal(r.text, 'Added comment cm-pic001 on b4, pin 1.');
  const bad = await asSoleDoc(() => call('doc_comment', { ref: 'b4', text: 'Off the edge', x: 2, y: 0.5 }));
  assert.equal(bad.isError, true, 'x is 0 to 1: the tool refuses 2 before the server sees it');
});

test('doc_import_markdown: POST /api/docs/import_markdown with the path and parent; the reply names the new sub-page and its parent by title', async () => {
  const r = await call('doc_import_markdown', { path: '/home/user/plan.md', parent: 'Plans' });
  // The reply reads the parent back by its title, so the import is the request before the last one.
  assert.equal(requests.at(-2).method, 'POST');
  assert.equal(requests.at(-2).path, '/api/docs/import_markdown');
  assert.deepEqual(requests.at(-2).body, { path: '/home/user/plan.md', parent: 'Plans' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Imported "Plan" [doc-555555555555] as a sub-page of "Plans" [doc-222222222222]: 5 blocks.');
  const titled = await call('doc_import_markdown', { path: '/home/user/plan.md', parent: 'Plans', title: 'Arc Lantern plan' });
  assert.equal(requests.at(-2).body.title, 'Arc Lantern plan');
  assert.equal(titled.text, 'Imported "Arc Lantern plan" [doc-555555555555] as a sub-page of "Plans" [doc-222222222222]: 5 blocks.');
});

test('doc_import_markdown: with replace_doc the body carries it and no parent, and the reply says the contents were replaced', async () => {
  const r = await call('doc_import_markdown', { path: '/home/user/plan.md', replace_doc: 'Plans' });
  assert.equal(last().path, '/api/docs/import_markdown');
  assert.deepEqual(last().body, { path: '/home/user/plan.md', replace_doc: 'Plans' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Replaced the contents of "Plans" [doc-222222222222]: 4 blocks.');
});

test('doc_import_markdown: warnings from the import come after the reply, one Warning line each', async () => {
  const r = await call('doc_import_markdown', { path: '/home/user/warn.md', parent: 'Plans' });
  assert.equal(r.text, 'Imported "Plan" [doc-555555555555] as a sub-page of "Plans" [doc-222222222222]: 5 blocks.\nWarning: picture x.png was skipped: no such file');
  const replaced = await call('doc_import_markdown', { path: '/home/user/warn.md', replace_doc: 'Plans' });
  assert.equal(replaced.text, 'Replaced the contents of "Plans" [doc-222222222222]: 4 blocks.');
});

test('doc_import_markdown: a file the backend cannot read, or a missing parent, is an error with the backend\'s message', async () => {
  const missing = await call('doc_import_markdown', { path: '/home/user/missing.md', parent: 'Plans' });
  assert.equal(missing.isError, true);
  assert.equal(missing.text, 'no such file: /home/user/missing.md');
  const outside = await call('doc_import_markdown', { path: '/home/user/outside.md', parent: 'Plans' });
  assert.equal(outside.isError, true);
  assert.match(outside.text, /outside the folders Anvil may read from/);
  const noParent = await call('doc_import_markdown', { path: '/home/user/plan.md' });
  assert.equal(noParent.isError, true);
  assert.equal(noParent.text, 'parent is required: the id or title of the doc to make the sub-page of');
});

test('doc_comment: POST pm/comment by pm with the block, the quote and the text; the reply gives the comment ref and the words', async () => {
  let r = await asSoleDoc(() => call('doc_comment', { ref: 'b3', quote: 'Low-poly', text: 'Too close to VVVVVV?' }));
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/docs/_/pm/comment');
  assert.deepEqual(last().body, { by: 'pm', text: 'Too close to VVVVVV?', ref: 'b3', quote: 'Low-poly' });
  assert.equal(r.text, 'Added comment cm-7f3a9c on "Low-poly" in b3.');
  assert.equal(r.isError, false);
  r = await asSoleDoc(() => call('doc_comment', { ref: 'b3', text: 'Whole line' }));
  assert.deepEqual(last().body, { by: 'pm', text: 'Whole line', ref: 'b3' }, 'no quote is left out');
  r = await call('doc_comment', { doc: 'Plans', text: 'Not on any words' });
  assert.equal(last().path, '/api/docs/Plans/pm/comment');
  assert.deepEqual(last().body, { by: 'pm', text: 'Not on any words' });
  assert.equal(r.text, 'Added comment cm-7f3a9c (not on any words).');
});

test('doc_comment: reply_to makes a reply to a comment, and a missing comment or a quote that is not there is an error', async () => {
  let r = await asSoleDoc(() => call('doc_comment', { reply_to: 'c3', text: 'Keep it.' }));
  assert.deepEqual(last().body, { by: 'pm', text: 'Keep it.', reply_to: 'c3' });
  assert.equal(r.text, 'Replied to c3 as c3.r2.');
  r = await asSoleDoc(() => call('doc_comment', { reply_to: 'c9', text: 'x' }));
  assert.equal(r.isError, true);
  assert.equal(r.text, 'no comment c9');
  r = await asSoleDoc(() => call('doc_comment', { ref: 'b3', quote: 'nope', text: 'x' }));
  assert.equal(r.isError, true);
  assert.match(r.text, /are not in b3/);
  const before = requests.length;
  r = await call('doc_comment', { ref: 'b3' });
  assert.equal(r.isError, true, 'text is needed');
  assert.match(r.text, /Input validation error/);
  assert.equal(requests.length, before, 'the backend must not be called');
});

test('doc_link_folder: POST folders by pm with the path and label; the reply names the folder', async () => {
  let r = await asSoleDoc(() => call('doc_link_folder', { path: '/home/user/Pictures', label: 'Shots' }));
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/docs/_/folders');
  assert.deepEqual(last().body, { by: 'pm', path: '/home/user/Pictures', label: 'Shots' });
  assert.equal(r.text, 'Linked the folder "Shots" (/home/user/Pictures).');
  assert.equal(r.isError, false);
  r = await call('doc_link_folder', { doc: 'Plans', path: '/home/user/Pictures' });
  assert.equal(last().path, '/api/docs/Plans/folders');
  assert.deepEqual(last().body, { by: 'pm', path: '/home/user/Pictures' }, 'no label is left out of the body');
  assert.equal(r.isError, false);
});

test('doc_link_folder: a refused folder is an error with the backend message; two docs with no name is refused', async () => {
  let r = await asSoleDoc(() => call('doc_link_folder', { path: '/etc' }));
  assert.equal(r.isError, true);
  assert.match(r.text, /cannot be linked/);
  r = await call('doc_link_folder', { path: '/home/user/Pictures' });
  assert.equal(r.isError, true);
  assert.match(r.text, /name one/);
});

test('needs_attention: POST /api/pm/attention with the summary; the reply says what is flagged', async () => {
  const r = await call('needs_attention', { summary: 'Approve the deploy to the test server' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/pm/attention');
  assert.deepEqual(last().body, { summary: 'Approve the deploy to the test server' });
  assert.equal(r.text, 'Flagged for Sam: Approve the deploy to the test server');
  assert.equal(r.isError, false);
});

test('needs_attention: the backend refusal (empty or too long) comes back as isError', async () => {
  const before = requests.length;
  let r = await call('needs_attention', { summary: '' });
  assert.equal(last().path, '/api/pm/attention');
  assert.equal(r.isError, true);
  assert.equal(r.text, 'summary is empty');
  r = await call('needs_attention', { summary: 'x'.repeat(201) });
  assert.equal(r.isError, true);
  assert.equal(requests.length, before + 2);
});

test('needs_attention: a missing summary is refused by the schema, before the backend is called', async () => {
  const before = requests.length;
  const r = await call('needs_attention', {});
  assert.equal(requests.length, before, 'the backend must not be called');
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
});

test('pin_message: POST /api/pm/pin with the summary; the reply says what is pinned', async () => {
  const r = await call('pin_message', { summary: 'Install steps: npm install' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/pm/pin');
  assert.deepEqual(last().body, { summary: 'Install steps: npm install' });
  assert.equal(r.text, 'Pinned for Sam: Install steps: npm install');
  assert.equal(r.isError, false);
});

test('pin_message: with text, POST /api/pm/pin sends the text too; the reply is the same', async () => {
  const r = await call('pin_message', { summary: 'Install steps', text: 'Step 1: npm install\nStep 2: npm test' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/pm/pin');
  assert.deepEqual(last().body, { summary: 'Install steps', text: 'Step 1: npm install\nStep 2: npm test' });
  assert.equal(r.text, 'Pinned for Sam: Install steps');
  assert.equal(r.isError, false);
});

test('pin_message: the backend refusal (empty or too long) comes back as isError', async () => {
  const before = requests.length;
  let r = await call('pin_message', { summary: '' });
  assert.equal(last().path, '/api/pm/pin');
  assert.equal(r.isError, true);
  assert.equal(r.text, 'summary is empty');
  r = await call('pin_message', { summary: 'x'.repeat(201) });
  assert.equal(r.isError, true);
  assert.equal(requests.length, before + 2);
});

test('pin_message: a missing summary is refused by the schema, before the backend is called', async () => {
  const before = requests.length;
  const r = await call('pin_message', {});
  assert.equal(requests.length, before, 'the backend must not be called');
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
});

test('send_file: POST /api/pm/send_file with the path and caption; the reply gives name, size and id', async () => {
  let r = await call('send_file', { path: '/home/user/build.log', caption: 'Build output' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/pm/send_file');
  assert.deepEqual(last().body, { path: '/home/user/build.log', caption: 'Build output' });
  assert.equal(r.text, 'Sent to Sam: build.log (2.0 KB, file-abcdef123456).');
  assert.equal(r.isError, false);

  r = await call('send_file', { path: '/home/user/build.log' });
  assert.deepEqual(last().body, { path: '/home/user/build.log', caption: '' });

  r = await call('send_file', { path: '/missing.log' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'no such file');

  r = await call('send_file', { path: '/huge.zip' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'file is 30.0 MB; the limit is 25 MB');
});

test('show_image: POST /api/pm/show_image with the path and caption; the reply names the image', async () => {
  let r = await call('show_image', { path: '/home/user/shot.png', caption: 'Login form' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/pm/show_image');
  assert.deepEqual(last().body, { path: '/home/user/shot.png', caption: 'Login form' });
  assert.equal(r.text, 'Shown to Sam (img-abcdef123456).');
  assert.equal(r.isError, false);

  r = await call('show_image', { path: '/home/user/shot.png' });
  assert.deepEqual(last().body, { path: '/home/user/shot.png', caption: '' });

  r = await call('show_image', { path: '/missing.png' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'no such file');
});

test('list_projects: GET /api/projects with the token; idle, size, to-dos, notes and archived per project', async () => {
  const r = await call('list_projects');
  assert.equal(last().method, 'GET');
  assert.equal(last().path, '/api/projects');
  assert.equal(last().auth, `Bearer ${TOKEN}`);
  assert.equal(last().body, null);
  assert.equal(r.isError, false);
  assert.equal(r.text, [
    '- anvil [/opt/anvil]: Voice PM app',
    '  idle today, 1.2 GB, 2 agents, 2 to-dos, 3 notes behind',
    '- empty [/opt/empty]: no summary yet',
    '  idle 45 days, 340.0 KB, 0 agents, 0 to-dos, 0 notes behind, archived',
  ].join('\n'));
});

test('project_brief: GET /api/projects/brief?project=, with idle, to-dos and the notes warning', async () => {
  const r = await call('project_brief', { project: 'anvil' });
  assert.equal(last().method, 'GET');
  assert.equal(last().path, '/api/projects/brief');
  assert.equal(last().query, '?project=anvil');
  assert.equal(last().auth, `Bearer ${TOKEN}`);
  assert.equal(r.text, [
    'Project anvil',
    'Idle today, 1.2 GB, 1 open to-do, 3 notes behind',
    'PROJECT.md was last updated 2026-10-20 but there are 6 commits since; it may be out of date.',
    '',
    'Anvil is a desktop app.',
    '',
    'Recent commits:',
    'abc1234 first commit\ndef5678 second',
  ].join('\n'));
});

test('project_brief: project is required; the call is refused before the backend is asked', async () => {
  const before = requests.length;
  const r = await call('project_brief', {});
  assert.equal(requests.length, before, 'the backend must not be called');
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
  assert.match(r.text, /project/);
});

test('project_todos: GET /api/projects/todos, open only unless all is true', async () => {
  let r = await call('project_todos', { project: 'anvil' });
  assert.equal(last().path, '/api/projects/todos');
  assert.equal(last().query, '?project=anvil');
  assert.equal(r.text, '- P1: Phone access (added 2026-10-22)');

  r = await call('project_todos', { project: 'anvil', all: true });
  assert.equal(last().query, '?project=anvil&all=1');
  assert.equal(r.text, '- P1: Phone access (added 2026-10-22)\n- P2: Old idea (added 2026-10-01, done)');
});

test('add_todo: POST /api/projects/todos with project and text, then the open list', async () => {
  const r = await call('add_todo', { project: 'anvil', text: 'Ship the tracker' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/projects/todos');
  assert.deepEqual(last().body, { project: 'anvil', text: 'Ship the tracker' });
  assert.equal(r.text, 'Added to anvil. Open to-dos:\n- P1: Phone access (added 2026-10-22)\n- P3: Ship the tracker (added 2026-10-26)');
});

test('update_todo: POST /api/projects/todos/:id with the state and reason', async () => {
  const r = await call('update_todo', { project: 'anvil', id: 'P1', state: 'decline', reason: 'not this year' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/projects/todos/P1');
  assert.deepEqual(last().body, { project: 'anvil', state: 'decline', reason: 'not this year' });
  assert.equal(r.text, 'P1 declined in anvil. Open to-dos:\n(none)');
});

test('update_todo: the state must be one of the four', async () => {
  const before = requests.length;
  const r = await call('update_todo', { project: 'anvil', id: 'P1', state: 'later' });
  assert.equal(requests.length, before);
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
});

test('archive_project: POST /api/projects/archive', async () => {
  let r = await call('archive_project', { project: 'anvil', archived: true });
  assert.equal(last().path, '/api/projects/archive');
  assert.deepEqual(last().body, { project: 'anvil', archived: true });
  assert.equal(r.text, 'Archived anvil.');
  r = await call('archive_project', { project: 'anvil', archived: false });
  assert.equal(r.text, 'Unarchived anvil.');
});

test('model tools offer Opus and Sonnet 5.6 and still accept previous IDs on either account', async () => {
  const { tools } = await client.listTools();
  const model = (name) => tools.find((t) => t.name === name).inputSchema.properties.model;
  const pm = model('set_pm_model');
  const agent = model('start_agent');
  for (const prefix of ['', 'claude2/']) {
    for (const family of ['opus', 'sonnet']) {
      const current = `${prefix}claude-${family}-5-6`;
      const previous = `${prefix}claude-${family}-5-5`;
      assert.ok(pm.enum.includes(current) && !pm.enum.includes(previous));
      assert.ok(agent.description.includes(current) && !agent.description.includes(previous));
      for (const id of [previous, current]) {
        const result = await call('set_pm_model', { model: id });
        assert.equal(result.text, `Switching to ${id} after this reply.`);
        assert.deepEqual(last().body, { model: id });
      }
    }
  }
});

test('set_pm_model: PUT /api/pm/model; the reply says the switch waits for this reply', async () => {
  const r = await call('set_pm_model', { model: 'claude-opus-5-5' });
  assert.equal(last().method, 'PUT');
  assert.equal(last().path, '/api/pm/model');
  assert.deepEqual(last().body, { model: 'claude-opus-5-5' });
  assert.equal(r.text, 'Switching to claude-opus-5-5 after this reply.');
});

test('set_pm_model: an unknown model is refused by the schema, before the backend is asked', async () => {
  const before = requests.length;
  const r = await call('set_pm_model', { model: 'claude-gpt' });
  assert.equal(requests.length, before);
  assert.equal(r.isError, true);
});

test('set_pm_model: claude-fable-5-1 is the fourth model it accepts', async () => {
  const r = await call('set_pm_model', { model: 'claude-fable-5-1' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Switching to claude-fable-5-1 after this reply.');
});

test('set_pm_model: claude-fable-5-2 is accepted and sent to PUT /api/pm/model', async () => {
  const r = await call('set_pm_model', { model: 'claude-fable-5-2' });
  assert.equal(r.isError, false);
  assert.equal(last().path, '/api/pm/model');
  assert.deepEqual(last().body, { model: 'claude-fable-5-2' });
  assert.equal(r.text, 'Switching to claude-fable-5-2 after this reply.');
});

test('project_brief: the project name is URL-encoded', async () => {
  await call('project_brief', { project: '/opt/my app' });
  assert.equal(last().query, `?project=${encodeURIComponent('/opt/my app')}`);
});

test('create_project: POST /api/projects with name only when no description is given', async () => {
  const r = await call('create_project', { name: 'demo' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/projects');
  assert.deepEqual(last().body, { name: 'demo' });
  assert.equal(last().contentType, 'application/json');
  assert.equal(last().auth, `Bearer ${TOKEN}`);
  assert.equal(r.text, 'Created project demo at /opt/demo.');
});

test('create_project: sends the description when given', async () => {
  await call('create_project', { name: 'demo', description: 'A demo' });
  assert.deepEqual(last().body, { name: 'demo', description: 'A demo' });
});

test('list_agents with a project: GET /api/agents?project=', async () => {
  const r = await call('list_agents', { project: 'anvil' });
  assert.equal(last().method, 'GET');
  assert.equal(last().path, '/api/agents');
  assert.equal(last().query, '?project=anvil');
  assert.equal(r.text,
    '- anvil-1 [a-111111] in anvil, headed, attention, chat: PM tab: Claude needs your permission to use Bash\n'
    + '- anvil-2 [a-222222] in anvil, headless, done, chat: Harbor Demo (guessed): Did: fix');
});

test('list_agents without a project: GET /api/agents with no query', async () => {
  await call('list_agents');
  assert.equal(last().path, '/api/agents');
  assert.equal(last().query, '');
});

test('start_agent: POST /api/agents with only the fields given', async () => {
  const r = await call('start_agent', { project: 'anvil', task: 'Fix the bug', mode: 'headless' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/agents');
  assert.deepEqual(last().body, { project: 'anvil', task: 'Fix the bug', mode: 'headless', from: 'pm' });
  assert.equal(last().auth, `Bearer ${TOKEN}`);
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Started anvil-3 [a-333333] in anvil (headless). Status: working.');
});

test('start_agent: model and name are passed through when given', async () => {
  await call('start_agent', { project: 'anvil', task: 'Look', model: 'claude-haiku-5-5', name: 'probe' });
  assert.deepEqual(last().body, { project: 'anvil', task: 'Look', model: 'claude-haiku-5-5', name: 'probe', from: 'pm' });
});

test('send_to_agent: POST /api/agents/:id/send with {text}', async () => {
  const r = await call('send_to_agent', { agent: 'anvil-2', message: 'Also add tests' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/agents/anvil-2/send');
  assert.deepEqual(last().body, { text: 'Also add tests' });
  assert.equal(r.text, 'Sent to anvil-2. Status: working.');
});

test('read_agent: GET /api/agents/:id/read, status and last message, no screen by default', async () => {
  const r = await call('read_agent', { agent: 'anvil-2' });
  assert.equal(last().method, 'GET');
  assert.equal(last().path, '/api/agents/anvil-2/read');
  assert.equal(r.text, 'anvil-2 is done.\nLast message: Did: fix');
});

test('read_agent: a waiting agent shows what it waits for, and its screen', async () => {
  const r = await call('read_agent', { agent: 'anvil-1' });
  assert.equal(r.text,
    'anvil-1 is attention.\nWaiting for: Claude needs your permission to use Bash\n'
    + 'Last message: Working on it\nScreen (last 1 line):\n$');
});

test('read_agent: screen true returns the whole screen the backend sent', async () => {
  const r = await call('read_agent', { agent: 'anvil-2', screen: true });
  assert.equal(r.text, 'anvil-2 is done.\nLast message: Did: fix\n'
    + 'Screen (last 6 lines):\nline one\nline two\nline three\nline four\nline five\nline six');
});

test('read_agent: lines 5 returns the last 5 screen lines', async () => {
  const r = await call('read_agent', { agent: 'anvil-2', lines: 5 });
  assert.equal(r.text, 'anvil-2 is done.\nLast message: Did: fix\n'
    + 'Screen (last 5 lines):\nline two\nline three\nline four\nline five\nline six');
});

test('stop_agent: POST /api/agents/:id/stop with no body', async () => {
  const r = await call('stop_agent', { agent: 'anvil-2' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/agents/anvil-2/stop');
  assert.equal(last().body, null);
  assert.equal(r.text, 'Stopped anvil-2. Status: stopped.');
});

test('show_agent: POST /api/agents/:id/show, with popout true or not given', async () => {
  let r = await call('show_agent', { agent: 'anvil-2', popout: true });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/agents/anvil-2/show');
  assert.deepEqual(last().body, { popout: true });
  assert.equal(r.text, 'Showing anvil-2 in Anvil and in its own window.');

  r = await call('show_agent', { agent: 'anvil-2' });
  assert.deepEqual(last().body, {});
  assert.equal(r.text, 'Showing anvil-2 in Anvil.');
});

test('doc_open: POST /api/docs/<doc>/show; with a screen connected the reply says it is open on the owner\'s screen', async () => {
  const r = await call('doc_open', { doc: 'Plans' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/docs/Plans/show');
  assert.equal(last().body, null);
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Opened "Plans" on Sam\'s screen.');
});

test('doc_open: a sub-page is sent by its id and the reply names the sub-page; with no doc given it is the only doc (_)', async () => {
  let r = await call('doc_open', { doc: 'Arc Lantern' });
  assert.equal(last().path, `/api/docs/${encodeURIComponent('Arc Lantern')}/show`);
  assert.equal(r.text, 'Opened "Arc Lantern" on Sam\'s screen.');
  r = await asSoleDoc(() => call('doc_open'));
  assert.equal(last().path, '/api/docs/_/show');
  assert.equal(r.text, 'Opened "Game ideas" on Sam\'s screen.');
});

test('doc_open: with no app or browser connected the reply says it is saved as a tab for when the owner next opens Anvil', async () => {
  showClients = 0;
  try {
    const r = await call('doc_open', { doc: 'Plans' });
    assert.equal(r.isError, false);
    assert.equal(r.text, 'Saved "Plans" as a tab. No app or browser is connected, so it opens when Sam next opens Anvil.');
  } finally {
    showClients = 1;
  }
});

test('doc_open: a doc that is not there is an error with the backend\'s message', async () => {
  const r = await call('doc_open', { doc: 'Nope' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'no doc "Nope"');
});

test('an agent name is URL-encoded in the path', async () => {
  await call('read_agent', { agent: 'ghost agent' });
  assert.equal(last().path, `/api/agents/${encodeURIComponent('ghost agent')}/read`);
});

test('a backend error becomes an isError result with the backend message', async () => {
  const r = await call('read_agent', { agent: 'ghost' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'unknown agent: ghost');
});

test('a wrong token is refused by the backend and reported as an error', async () => {
  const bad = await connect(stubUrl, 'wrong');
  try {
    const res = await bad.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, 'unauthorized');
  } finally {
    await bad.close();
  }
});

test('under ANVIL_PM_RUNTIME=opencode every call is gated, and an allowed call goes on', async () => {
  // opencode has no PreToolUse hook, so the MCP server gates its own calls (the guest-turn lock).
  const oc = await connect(stubUrl, TOKEN, { ANVIL_PM_RUNTIME: 'opencode' });
  try {
    // A call whose gate answer denies is refused with that reason, and no project request went out.
    gateToolName = 'list_projects';
    guestLockDeny = true;
    const projectsBefore = requests.filter((r) => r.path === '/api/projects').length;
    const gateBefore = requests.filter((r) => r.path === '/api/pm/gate').length;
    const denied = await oc.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(denied.isError, true);
    assert.equal(denied.content[0].text, 'Refused: guest turn: this tool is locked');
    assert.equal(requests.filter((r) => r.path === '/api/projects').length, projectsBefore, 'the gated-off tool never reached the backend');
    assert.equal(requests.filter((r) => r.path === '/api/pm/gate').length, gateBefore + 1, 'the gate was asked once');
    // The gate names the tool as claude sees it (mcp__anvil__<name>), then the call runs as usual.
    guestLockDeny = false;
    const allowed = await oc.callTool({ name: 'list_projects', arguments: {} });
    assert.ok(!allowed.isError, 'the allowed call succeeded');
    const tail = requests.slice(-2);
    assert.equal(tail[0].path, '/api/pm/gate');
    assert.equal(tail[0].query, '?tool=mcp__anvil__list_projects');
    assert.equal(tail[1].method, 'GET');
    assert.equal(tail[1].path, '/api/projects', 'the gated call went on to the backend');
  } finally {
    gateToolName = null;
    guestLockDeny = false;
    await oc.close();
  }
});

test('without ANVIL_PM_RUNTIME (claude mode) no gate call is made', async () => {
  const gateBefore = requests.filter((r) => r.path === '/api/pm/gate').length;
  const projectsBefore = requests.filter((r) => r.path === '/api/projects').length;
  await call('list_projects');
  assert.equal(requests.filter((r) => r.path === '/api/pm/gate').length, gateBefore, 'claude gates its calls with the hook, not the MCP server');
  assert.equal(requests.filter((r) => r.path === '/api/projects').length, projectsBefore + 1, 'the call went to the backend ungated');
});

test('an unreachable backend is reported as an isError result, not a crash', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const down = await connect(`http://127.0.0.1:${port}`, TOKEN);
  try {
    const res = await down.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /^Anvil server is not reachable/);
  } finally {
    await down.close();
  }
});

test('a missing required input is refused before the backend is called', async () => {
  const before = requests.length;
  const r = await call('start_agent', { project: 'anvil' });
  assert.equal(requests.length, before, 'the backend must not be called');
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
  assert.match(r.text, /task/);
});

test('desktop_screenshot: POST /api/desktop/screenshot; no body fields when none are given', async () => {
  let r = await call('desktop_screenshot');
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/desktop/screenshot');
  assert.deepEqual(last().body, {});
  assert.equal(last().auth, `Bearer ${TOKEN}`);
  assert.equal(r.isError, false);
  assert.equal(r.text, `Screenshot saved: ${DESKTOP_SHOT} (1568x882 of HDMI-0). `
    + "Read it to see the screen. Click coordinates are in this image's pixels.");

  r = await call('desktop_screenshot', { monitor: 'DP-2', show: true, caption: 'Browser' });
  assert.deepEqual(last().body, { monitor: 'DP-2', show: true, caption: 'Browser' });
  assert.match(r.text, / Shown to Sam\.$/);
});

test('desktop_screenshot: monitor all sends the name and the reply gives the size of the whole desktop', async () => {
  const r = await call('desktop_screenshot', { monitor: 'all' });
  assert.deepEqual(last().body, { monitor: 'all' });
  assert.match(r.text, /\(1568x353 of all\)/);
});

test('desktop_click: POST /api/desktop/click with x, y and the button when given', async () => {
  let r = await call('desktop_click', { x: 512, y: 300 });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/desktop/click');
  assert.deepEqual(last().body, { x: 512, y: 300 });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Clicked left at 512,300 (screen 512,300).');

  r = await call('desktop_click', { x: 4, y: 9, button: 'right' });
  assert.deepEqual(last().body, { x: 4, y: 9, button: 'right' });
  assert.equal(r.text, 'Clicked right at 4,9 (screen 4,9).');
});

test('desktop_double_click: POST /api/desktop/double_click', async () => {
  const r = await call('desktop_double_click', { x: 20, y: 30 });
  assert.equal(last().path, '/api/desktop/double_click');
  assert.deepEqual(last().body, { x: 20, y: 30 });
  assert.equal(r.text, 'Double-clicked at 20,30.');
});

test('desktop_move: POST /api/desktop/move', async () => {
  const r = await call('desktop_move', { x: 7, y: 8 });
  assert.equal(last().path, '/api/desktop/move');
  assert.deepEqual(last().body, { x: 7, y: 8 });
  assert.equal(r.text, 'Moved the mouse to 7,8.');
});

test('desktop_scroll: POST /api/desktop/scroll; the position is sent only when given', async () => {
  let r = await call('desktop_scroll', { direction: 'down', amount: 5 });
  assert.equal(last().path, '/api/desktop/scroll');
  assert.deepEqual(last().body, { direction: 'down', amount: 5 });
  assert.equal(r.text, 'Scrolled down 5.');

  r = await call('desktop_scroll', { direction: 'left', x: 100, y: 200 });
  assert.deepEqual(last().body, { direction: 'left', x: 100, y: 200 });
  assert.equal(r.text, 'Scrolled left 3.');
});

test('desktop_type: POST /api/desktop/type with the text; a password sends its flag and owner_said, and the reply never shows it', async () => {
  let r = await call('desktop_type', { text: 'hello there' });
  assert.equal(last().path, '/api/desktop/type');
  assert.deepEqual(last().body, { text: 'hello there' });
  assert.equal(r.text, 'Typed "hello there" (11 characters).');

  r = await call('desktop_type', { text: 'hunter2-secret', password: true, owner_said: 'Log me into the bank' });
  assert.deepEqual(last().body, { text: 'hunter2-secret', password: true, owner_said: 'Log me into the bank' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Typed a password (14 characters).');
  assert.ok(!r.text.includes('hunter2'), 'the password must not appear in the reply');
});

test('desktop_key: POST /api/desktop/key with the combo', async () => {
  const r = await call('desktop_key', { combo: 'ctrl+shift+t' });
  assert.equal(last().path, '/api/desktop/key');
  assert.deepEqual(last().body, { combo: 'ctrl+shift+t' });
  assert.equal(r.text, 'Pressed ctrl+shift+t.');
});

test('desktop_open: POST /api/desktop/open with the target, and the app when given', async () => {
  let r = await call('desktop_open', { target: 'https://openrouter.ai/settings/keys' });
  assert.equal(last().path, '/api/desktop/open');
  assert.deepEqual(last().body, { target: 'https://openrouter.ai/settings/keys' });
  assert.equal(r.text, 'Opened https://openrouter.ai/settings/keys.');

  r = await call('desktop_open', { target: 'https://example.com', app: 'firefox' });
  assert.deepEqual(last().body, { target: 'https://example.com', app: 'firefox' });
  assert.equal(r.text, 'Opened https://example.com in firefox.');
});

test('desktop_save_clipboard: POST /api/desktop/save_clipboard; the reply counts characters and never shows the value', async () => {
  const r = await call('desktop_save_clipboard', { paths: ['/home/user/notes.txt'] });
  assert.equal(last().path, '/api/desktop/save_clipboard');
  assert.deepEqual(last().body, { paths: ['/home/user/notes.txt'] });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Saved the clipboard (73 characters) to /home/user/notes.txt. '
    + 'Earlier copies kept: /home/user/notes.txt.bak-20261028-101010.');
  // The clipboard value itself is never sent back, so nothing the tool prints can carry it.
  assert.ok(!/value|secret/i.test(r.text));
});

test('desktop_save_clipboard: two paths are listed in the reply', async () => {
  const r = await call('desktop_save_clipboard', { paths: ['/home/user/a.txt', '/home/user/b.txt'] });
  assert.deepEqual(last().body, { paths: ['/home/user/a.txt', '/home/user/b.txt'] });
  assert.match(r.text, /^Saved the clipboard \(73 characters\) to \/home\/user\/a\.txt, \/home\/user\/b\.txt\./);
});

test('a 409 from the desktop backend (no fresh screenshot) comes back as isError with its message', async () => {
  const msg = 'Take a desktop_screenshot first: every click needs a fresh look at the screen.';
  nextDesktopError = { status: 409, error: msg };
  const r = await call('desktop_click', { x: 1, y: 1 });
  assert.equal(last().path, '/api/desktop/click');
  assert.equal(r.isError, true);
  assert.equal(r.text, msg);
});

test('a 423 from the desktop backend (kill switch off) comes back as isError with its message', async () => {
  const msg = "Computer use is switched off (the switch in the Anvil header). Ask Sam to turn it back on.";
  nextDesktopError = { status: 423, error: msg };
  const r = await call('desktop_screenshot', {});
  assert.equal(last().path, '/api/desktop/screenshot');
  assert.equal(r.isError, true);
  assert.equal(r.text, msg);
});

test('a 403 from the desktop backend (password without the owner\'s words) comes back as isError with its message', async () => {
  const msg = "Typing into a password field needs Sam's own words from this task asking for it (owner_said).";
  nextDesktopError = { status: 403, error: msg };
  const r = await call('desktop_type', { text: 'pw', password: true });
  assert.equal(last().path, '/api/desktop/type');
  assert.equal(r.isError, true);
  assert.equal(r.text, msg);
});

test('desktop_click: a negative x is refused by the schema, before the backend is called', async () => {
  const before = requests.length;
  const r = await call('desktop_click', { x: -1, y: 5 });
  assert.equal(requests.length, before, 'the backend must not be called');
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
});

test('desktop_click: an unknown button is refused by the schema, before the backend is called', async () => {
  const before = requests.length;
  const r = await call('desktop_click', { x: 1, y: 1, button: 'wheel' });
  assert.equal(requests.length, before, 'the backend must not be called');
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
});

test('desktop_scroll: an amount of 0 is refused by the schema, before the backend is called', async () => {
  const before = requests.length;
  const r = await call('desktop_scroll', { direction: 'up', amount: 0 });
  assert.equal(requests.length, before, 'the backend must not be called');
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
});

test('desktop_type: empty text is refused by the schema, before the backend is called', async () => {
  const before = requests.length;
  const r = await call('desktop_type', { text: '' });
  assert.equal(requests.length, before, 'the backend must not be called');
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
});

test('desktop_save_clipboard: five paths, or none, are refused by the schema', async () => {
  const before = requests.length;
  let r = await call('desktop_save_clipboard', { paths: ['/a', '/b', '/c', '/d', '/e'] });
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
  r = await call('desktop_save_clipboard', { paths: [] });
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
  assert.equal(requests.length, before, 'the backend must not be called');
});

test('desktop_move and desktop_double_click: a fractional coordinate is refused by the schema', async () => {
  const before = requests.length;
  let r = await call('desktop_move', { x: 1.5, y: 2 });
  assert.equal(r.isError, true);
  r = await call('desktop_double_click', { x: 1, y: 2.25 });
  assert.equal(r.isError, true);
  assert.equal(requests.length, before, 'the backend must not be called');
});

test('set_pm_model: an effort is sent with the model, and the reply names it', async () => {
  const r = await call('set_pm_model', { model: 'claude-fable-5-2', effort: 'medium' });
  assert.equal(r.isError, false);
  assert.equal(last().path, '/api/pm/model');
  assert.deepEqual(last().body, { model: 'claude-fable-5-2', effort: 'medium' });
  assert.equal(r.text, 'Switching to claude-fable-5-2 at medium effort after this reply.');
});

test('set_pm_model: max and xhigh are accepted for Fable and sent to the backend', async () => {
  for (const effort of ['max', 'xhigh']) {
    const r = await call('set_pm_model', { model: 'claude-fable-5-2', effort });
    assert.equal(r.isError, false, effort);
    assert.equal(last().path, '/api/pm/model');
    assert.deepEqual(last().body, { model: 'claude-fable-5-2', effort });
    assert.equal(r.text, `Switching to claude-fable-5-2 at ${effort} effort after this reply.`);
  }
});

test('set_pm_model: the schema takes all five efforts', async () => {
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'set_pm_model');
  assert.deepEqual(t.inputSchema.properties.effort.enum, ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('set_pm_model: the tool says Fable runs at low by default', async () => {
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'set_pm_model');
  assert.match(t.description, /Fable[^.]*low/);
  assert.ok(t.inputSchema.properties.effort, 'effort is in the schema');
});

test('start_agent: an effort is sent to POST /api/agents, and the reply names it', async () => {
  const r = await call('start_agent', { project: 'anvil', task: 'Fix it', model: 'claude-fable-5-2', effort: 'high' });
  assert.equal(last().method, 'POST');
  assert.deepEqual(last().body, { project: 'anvil', task: 'Fix it', model: 'claude-fable-5-2', effort: 'high', from: 'pm' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Started anvil-3 [a-333333] in anvil (headless). Status: working. Effort: high.');
});

test('start_agent: a chat is passed on, and the call says it came from the PM', async () => {
  const r = await call('start_agent', { project: 'anvil', task: 'Look', chat: 'Harbor Demo' });
  assert.deepEqual(last().body, { project: 'anvil', task: 'Look', chat: 'Harbor Demo', from: 'pm' });
  assert.equal(r.isError, false);
});

test('show_image: a doc is passed on when given, and left out when not', async () => {
  await call('show_image', { path: '/home/user/shot.png', doc: 'Harbor Demo' });
  assert.deepEqual(last().body, { path: '/home/user/shot.png', caption: '', doc: 'Harbor Demo' });
  await call('send_file', { path: '/home/user/build.log', doc: 'pm' });
  assert.deepEqual(last().body, { path: '/home/user/build.log', caption: '', doc: 'pm' });
  await call('show_image', { path: '/home/user/shot.png' });
  assert.deepEqual(last().body, { path: '/home/user/shot.png', caption: '' });
});

test('start_agent: max and xhigh are accepted for Fable and sent to POST /api/agents', async () => {
  for (const effort of ['max', 'xhigh']) {
    const r = await call('start_agent', { project: 'anvil', task: 'Fix it', model: 'claude-fable-5-2', effort });
    assert.equal(r.isError, false, effort);
    assert.equal(last().path, '/api/agents');
    assert.deepEqual(last().body, { project: 'anvil', task: 'Fix it', model: 'claude-fable-5-2', effort, from: 'pm' });
    assert.equal(r.text, `Started anvil-3 [a-333333] in anvil (headless). Status: working. Effort: ${effort}.`);
  }
});

test('start_agent: the schema takes all five efforts', async () => {
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'start_agent');
  assert.deepEqual(t.inputSchema.properties.effort.enum, ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('set_agent_chat: POST /api/agents/:id/chat with {chat}; the reply says where its reports go now', async () => {
  const r = await call('set_agent_chat', { agent: 'anvil-2', chat: 'Harbor Demo' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/agents/anvil-2/chat');
  assert.deepEqual(last().body, { chat: 'Harbor Demo' });
  assert.equal(r.isError, false);
  assert.equal(r.text, "anvil-2's reports, pictures and files now go to Harbor Demo.");
});

test('set_agent_chat: "pm" is the PM tab, and a chat that does not exist is an error with the backend message', async () => {
  const tab = await call('set_agent_chat', { agent: 'a-222222', chat: 'pm' });
  assert.deepEqual(last().body, { chat: 'pm' });
  assert.equal(tab.text, "anvil-2's reports, pictures and files now go to PM tab.");
  const bad = await call('set_agent_chat', { agent: 'anvil-2', chat: 'no such doc' });
  assert.equal(bad.isError, true);
  assert.equal(bad.text, 'no doc "no such doc"');
});

test('set_agent_chat and set_project_chat: the schema asks for the agent or project and the chat', async () => {
  const { tools } = await client.listTools();
  const agentTool = tools.find((x) => x.name === 'set_agent_chat');
  assert.deepEqual(agentTool.inputSchema.required.sort(), ['agent', 'chat']);
  assert.match(agentTool.description, /reports, pictures and files/);
  const projectTool = tools.find((x) => x.name === 'set_project_chat');
  assert.deepEqual(projectTool.inputSchema.required.sort(), ['chat', 'project']);
  assert.match(projectTool.description, /default chat/);
});

test('set_project_chat: POST /api/projects/chat with {project, chat}; the reply names the default', async () => {
  const r = await call('set_project_chat', { project: 'anvil', chat: 'Harbor Demo' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/projects/chat');
  assert.deepEqual(last().body, { project: 'anvil', chat: 'Harbor Demo' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Agents started in anvil with no chat of their own now go to "Harbor Demo".');
  const tab = await call('set_project_chat', { project: 'anvil', chat: 'pm' });
  assert.equal(tab.text, 'Agents started in anvil with no chat of their own now go to the PM tab.');
  const bad = await call('set_project_chat', { project: 'anvil', chat: 'no such doc' });
  assert.equal(bad.isError, true);
});

test('set_agent_effort: POST /api/agents/:id/effort with {effort}; a headed agent applies it now', async () => {
  const r = await call('set_agent_effort', { agent: 'anvil-1', effort: 'max' });
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/agents/anvil-1/effort');
  assert.deepEqual(last().body, { effort: 'max' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'anvil-1 now runs at max effort.');
});

test('set_agent_effort: a headless agent runs its next turn at the new effort', async () => {
  const r = await call('set_agent_effort', { agent: 'anvil-2', effort: 'high' });
  assert.equal(last().path, '/api/agents/anvil-2/effort');
  assert.deepEqual(last().body, { effort: 'high' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'anvil-2 will run its next turn at high effort.');
});

test('set_agent_effort: an effort outside the five is refused by the schema, before the backend is asked', async () => {
  const before = requests.length;
  const r = await call('set_agent_effort', { agent: 'anvil-1', effort: 'turbo' });
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
  assert.equal(requests.length, before, 'the backend must not be called');
});

test('set_agent_effort: the schema takes all five efforts and says it works for Fable', async () => {
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'set_agent_effort');
  assert.deepEqual(t.inputSchema.properties.effort.enum, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.match(t.description, /Fable/);
});

test('set_agent_effort: a backend refusal comes back as an error with its message', async () => {
  // The stub has no effort route for this agent, so it answers with an error: the tool returns it as an error, with the name encoded.
  const r = await call('set_agent_effort', { agent: 'ghost agent', effort: 'low' });
  assert.equal(last().path, `/api/agents/${encodeURIComponent('ghost agent')}/effort`);
  assert.equal(r.isError, true);
  assert.ok(r.text.length > 0);
});

test('start_agent: the tool says Fable defaults to low', async () => {
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'start_agent');
  assert.match(t.description, /Fable[^.]*low/);
  assert.ok(t.inputSchema.properties.effort, 'effort is in the schema');
});

test('start_agent: agy/* models are documented and passed through to POST /api/agents', async () => {
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'start_agent');
  assert.match(t.description, /agy\/\*/);
  assert.match(t.inputSchema.properties.model.description, /agy\/gemini-4-neon-high/);
  const r = await call('start_agent', { project: 'anvil', task: 'Build it', mode: 'headless', model: 'agy/gemini-4-neon-high', name: 'neon-1' });
  assert.equal(r.isError, false);
  assert.deepEqual(last().body, { project: 'anvil', task: 'Build it', mode: 'headless', model: 'agy/gemini-4-neon-high', name: 'neon-1', from: 'pm' });
});

// ---- secret box: the tool opens the box, waits for the owner, and says only how it went (never the content) ----

test('secret_box: opens the box with the path, label, mode and owner, then waits for the owner and says what was saved', async () => {
  const r = await call('secret_box', { path: '/home/user/keys/app.pem', label: 'my-app origin private key', mode: '600', owner: 'nobody' });
  assert.equal(requests.at(-2).method, 'POST');
  assert.equal(requests.at(-2).path, '/api/pm/secret');
  assert.deepEqual(requests.at(-2).body, { path: '/home/user/keys/app.pem', label: 'my-app origin private key', mode: '600', owner: 'nobody' });
  assert.equal(last().method, 'GET');
  assert.equal(last().path, `/api/pm/secret/${SECRET_IDS.saved}/wait`);
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Saved the secret to /home/user/keys/app.pem (33 bytes, fingerprint 0a1b2c3d).');
});

test('secret_box: a file that was replaced says where the old one was kept', async () => {
  const r = await call('secret_box', { path: '/home/user/keys/app.pem', label: 'backup me' });
  assert.equal(r.isError, false);
  assert.equal(r.text, 'Saved the secret to /home/user/keys/app.pem (40 bytes, fingerprint deadbeef). The old file is kept at /home/user/keys/app.pem.bak-20261118120000.');
});

test('secret_box: a cancelled or expired box says nothing was written; neither is an error', async () => {
  const cancelled = await call('secret_box', { path: '/home/user/keys/a.pem', label: 'cancel me' });
  assert.equal(cancelled.isError, false);
  assert.equal(cancelled.text, 'Sam cancelled the secret box for cancel me. Nothing was written.');
  const expired = await call('secret_box', { path: '/home/user/keys/b.pem', label: 'expire me' });
  assert.equal(expired.isError, false);
  assert.equal(expired.text, 'The secret box for expire me expired before Sam saved it. Nothing was written.');
});

test('secret_box: a failed write is an error that names the file and the reason, never the content', async () => {
  const r = await call('secret_box', { path: '/home/user/keys/c.pem', label: 'fail me' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'Could not save the secret to /home/user/keys/c.pem: EACCES: permission denied');
});

test('secret_box: a bad label is refused by the schema before the backend is asked', async () => {
  const before = requests.length;
  const r = await call('secret_box', { path: '/home/user/keys/x.pem', label: '' });
  assert.equal(r.isError, true);
  assert.match(r.text, /Input validation error/);
  assert.equal(requests.length, before, 'the backend must not be called');
});

test('secret_box: a path outside the allowed folders comes back as the backend refused it', async () => {
  const before = requests.length;
  const r = await call('secret_box', { path: '/tmp/x.pem', label: 'x' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'the file must be under /home or /etc');
  assert.equal(requests.length, before + 1, 'the open call was sent once, and nothing waited');
});

test('studio_image_look: the picture comes to the PM as an image block after the text', async () => {
  const res = await client.callTool({ name: 'studio_image_look', arguments: {} });
  assert.equal(res.isError, undefined);
  assert.equal(res.content.length, 2);
  assert.deepEqual(res.content[0], { type: 'text', text: 'Picture "T" 1x1.' });
  assert.deepEqual(res.content[1], { type: 'image', data: PIXEL_PNG, mimeType: 'image/png' });
  assert.deepEqual(last().body, { name: 'image_look', input: {} });
  // A tool with no pictures is still one text block.
  const plain = await client.callTool({ name: 'studio_get_state', arguments: {} });
  assert.deepEqual(plain.content, [{ type: 'text', text: 'plain text' }]);
});

test('studio tools: a picture over 1.5 MB, one that is not a PNG, JPEG or WebP and one that is not base64 are left out and named', async () => {
  const res = await client.callTool({ name: 'studio_image_get', arguments: {} });
  assert.equal(res.content.filter((c) => c.type === 'image').length, 0);
  assert.equal(res.content[0].type, 'text');
  assert.match(res.content[0].text, /^Two pictures\./);
  assert.match(res.content[0].text, /over 1536 KB/);
  assert.equal((res.content[0].text.match(/not a PNG, JPEG or WebP/g) || []).length, 2);
});

test('iteration_view tools: set posts the name, paths and glob; list counts each viewer; show and remove find the viewer by name', async () => {
  const set = await call('iteration_view_set', { name: 'Stars', reference_path: '/r/target.png', watch_glob: '/r/{after*.png,pass*.png}' });
  assert.equal(set.isError, false);
  assert.equal(set.text, 'Iteration viewer "Stars" is set. Reference: /r/target.png. Watching: /r/{after*.png,pass*.png}.');
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/iterations');
  assert.deepEqual(last().body, { name: 'Stars', reference_path: '/r/target.png', watch_glob: '/r/{after*.png,pass*.png}' });
  const listed = await call('iteration_view_list');
  assert.equal(listed.text, '- Stars [stars]: reference /r/target.png; watching /r/{after*.png,pass*.png}; 3 iterations');
  const shown = await call('iteration_view_show', { name: 'stars' });
  assert.equal(shown.isError, false, 'the name is matched without case');
  assert.equal(shown.text, 'Showing the "Stars" iteration viewer to Sam.');
  assert.equal(last().method, 'POST');
  assert.equal(last().path, '/api/iterations/stars/show');
  const missing = await call('iteration_view_remove', { name: 'Millbrook' });
  assert.equal(missing.isError, true);
  assert.equal(missing.text, 'No iteration viewer named "Millbrook". Set one with iteration_view_set.');
  const removed = await call('iteration_view_remove', { name: 'Stars' });
  assert.equal(removed.text, 'Iteration viewer "Stars" is removed.');
  assert.equal(last().path, '/api/iterations/stars/remove');
});

test('iteration_view tools: offered to the main PM only, not to a project PM', async () => {
  const main = await client.listTools();
  for (const name of ['iteration_view_set', 'iteration_view_list', 'iteration_view_remove', 'iteration_view_show']) {
    assert.ok(main.tools.some((t) => t.name === name), `${name} is offered to the main PM`);
  }
  const project = await connect(stubUrl, TOKEN, { ANVIL_PM_ROLE: 'project' });
  try {
    const { tools } = await project.listTools();
    assert.ok(!tools.some((t) => t.name.startsWith('iteration_view_')), 'a project PM has no iteration tools');
  } finally {
    await project.close();
  }
});
