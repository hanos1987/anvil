'use strict';
// Projects: the folders Anvil knows about (Wrappit's list plus any folder the owner added), their stats
// (idle time, size, to-dos, notes behind), where each sits in the project tree (partOf, group),
// archiving, to-dos, and creating new projects.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const programs = require('./programs');
const store = require('./store');
const chatOwner = require('./chat-owner');
const { hasProgram } = require('./extras');

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SUMMARY_MAX = 160;
const BRIEF_LINES = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const REFRESH_EVERY_MS = 6 * 60 * 60 * 1000;
const TREE_TIMEOUT_MS = 15 * 1000;
const WRAPPIT_BIN = 'wrappit';
const TODO_VERBS = { done: 'done', open: 'reopen', start: 'start', decline: 'decline' };
const NICE = ['/usr/bin/nice', '/bin/nice'].find((p) => fs.existsSync(p));
const IONICE = ['/usr/bin/ionice', '/bin/ionice'].find((p) => fs.existsSync(p));

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// Claude Code's folder name for a project: every "/" and "." becomes "-". /opt/block-games -> -opt-block-games
// On Windows every character that is not a letter or a digit does: C:\Users\a -> C--Users-a
function claudeSlug(dir, platform = process.platform) {
  return String(dir).replace(platform === 'win32' ? /[^a-zA-Z0-9]/g : /[/.]/g, '-');
}

// "1.2 GB", "340 KB", "0 B".
function humanSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return 'size unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return i === 0 ? `${n} B` : `${n.toFixed(1)} ${units[i]}`;
}

// Runs a program with an argv array (never a shell). Resolves with stdout; `children` lets close() kill it.
// opts.timeout (ms) stops a child that hangs; 0 or missing means no limit.
function run(file, args, opts, children) {
  return new Promise((resolve, reject) => {
    const options = { cwd: opts.cwd, env: opts.env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: opts.timeout || 0 };
    const how = programs.command([file, ...args], { env: opts.env, direct: true });
    const child = execFile(how.file, how.args, { ...options, ...how.options, windowsHide: true }, (err, stdout, stderr) => {
      if (children) children.delete(child);
      if (err) {
        err.stderr = String(stderr || '').trim();
        reject(err);
        return;
      }
      resolve(String(stdout));
    });
    if (children) children.add(child);
  });
}

function parseJson(text) {
  try {
    return JSON.parse(String(text));
  } catch (e) {
    return null;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (e) {
    return false;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    return null;
  }
}

// First plain line of .wrappit/PROJECT.md, else of README.md. Skips blank lines, # headings, <!-- comments (also ones over
// several lines), and a README's pictures, badges and HTML.
function summaryOf(dir) {
  const text = readText(path.join(dir, '.wrappit', 'PROJECT.md')) ?? readText(path.join(dir, 'README.md'));
  if (!text) return '';
  let inComment = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('<!--')) {
      if (!line.includes('-->')) inComment = true;
      continue;
    }
    if (/^(<|!\[|\[!\[)/.test(line)) continue;
    return line.slice(0, SUMMARY_MAX);
  }
  return '';
}

// Depth of a tree row: a whole number from 0 up (a number or numeric text), or null when the row has none.
function depthOf(row) {
  const n = typeof row.depth === 'string' && row.depth.trim() !== '' ? Number(row.depth) : row.depth;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// "A/B" -> ['A', 'B']: split on "/", trim, drop empty parts.
function groupsOf(text) {
  return String(text).split('/').map((s) => s.trim()).filter(Boolean);
}

// Reads `wrappit projects --json`: a list of rows in tree order (or an object with the list under projects, rows or
// tree). Group rows set the group at their depth; project rows keep their path (path or root), partOf and groups.
// A project row's own "group" text wins over the group rows above it. Rows that cannot be placed are skipped.
// Returns null when no project row is usable.
function parseTree(text) {
  const data = parseJson(text);
  let rows = null;
  if (Array.isArray(data)) rows = data;
  else if (data && typeof data === 'object') rows = [data.projects, data.rows, data.tree].find(Array.isArray) || null;
  if (!rows) return null;
  const entries = [];
  const stack = []; // group names by depth
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const depth = depthOf(row);
    if (depth === null) continue;
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    if (row.kind === 'group') {
      if (!name) continue;
      stack.length = depth + 1; // a group clears the groups below it
      stack[depth] = name;
      continue;
    }
    const where = typeof row.path === 'string' ? row.path : row.root;
    const abs = typeof where === 'string' && path.isAbsolute(where) ? path.resolve(where) : null;
    if (!abs && !name) continue;
    const partOf = typeof row.partOf === 'string' && row.partOf.trim() ? row.partOf.trim() : null;
    const groups = typeof row.group === 'string' ? groupsOf(row.group) : stack.slice(0, depth).filter((g) => typeof g === 'string');
    entries.push({ path: abs, name: name || null, partOf, groups });
  }
  return entries.length ? entries : null;
}

// The parts of .wrappit/config that place a project in the tree: part-of-path (a folder), part-of (a folder name)
// and part-of-group. Other keys, such as part-of-linked, are ignored here.
function parseConfig(text) {
  const out = { partOfPath: null, partOfName: null, group: [] };
  for (const raw of String(text).split('\n')) {
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(raw.trim()); // comment lines start with "#" and never match
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'part-of-path' && path.isAbsolute(value)) out.partOfPath = path.resolve(value);
    else if (key === 'part-of') out.partOfName = value || null;
    else if (key === 'part-of-group') out.group = groupsOf(value);
  }
  return out;
}

// The project a reference names: an absolute path must be one of dirs exactly, anything else matches a folder name.
function findParent(ref, dirs) {
  if (!ref) return null;
  if (path.isAbsolute(ref)) {
    const abs = path.resolve(ref);
    return dirs.includes(abs) ? abs : null;
  }
  return dirs.find((d) => path.basename(d) === ref) || null;
}

// The folder a JSON tree row names. A row with an absolute path matches only that path (a row for another
// folder with the same name must not be applied here). A row with no path matches a listed folder by name.
// Null for projects Anvil does not list.
function rowDir(row, dirs) {
  if (row.path) return dirs.includes(row.path) ? row.path : null;
  return row.name ? dirs.find((d) => path.basename(d) === row.name) || null : null;
}

// Cuts loops in the parent map. When a parent chain comes back to a project already on it, the project
// that points back loses its parent. Projects are walked by path so the cut is the same every time.
function breakCycles(parent) {
  for (const start of [...parent.keys()].sort()) {
    const chain = [start];
    let cur = parent.get(start);
    while (cur) {
      if (chain.includes(cur)) {
        parent.set(chain[chain.length - 1], null);
        break;
      }
      chain.push(cur);
      cur = parent.get(cur);
    }
  }
}

// Creates the projects module. Needs ctx.config, ctx.settings, ctx.bus and (later) ctx.agents.
function create(ctx) {
  const { config, bus } = ctx;
  const log = (msg) => ctx.log(msg);
  const extraFile = path.join(config.home, 'projects-extra.json');
  const archiveFile = path.join(config.home, 'projects-archived.json');
  const statsFile = path.join(config.home, 'project-stats.json');
  const chatsFile = path.join(config.home, 'project-chats.json');
  const claudeBase = config.env.ANVIL_CLAUDE_PROJECTS || path.join(os.homedir(), '.claude', 'projects');
  const warned = new Set(); // "kind:path" pairs already logged, so a failing project logs once
  const children = new Set(); // running child processes, killed on close()
  let stats = {};
  try {
    stats = store.readJson(statsFile, {}) || {};
  } catch (e) {
    stats = {};
  }
  let closed = false;
  let chain = Promise.resolve(); // background work runs one job at a time
  let timer = null;
  const configCache = new Map(); // .wrappit/config file -> { mtimeMs, size, values }, read again only when it changes
  let treeRows = null; // rows from `wrappit projects --json`, or null when the config files are in use
  let treeSource = 'configs'; // the source the tree last came from, so a switch is logged once

  // Paths from a JSON array file. A missing or broken file counts as an empty list.
  function listed(file) {
    try {
      const items = store.readJson(file, []);
      if (!Array.isArray(items)) return [];
      return items.filter((p) => typeof p === 'string' && path.isAbsolute(p)).map((p) => path.resolve(p));
    } catch (e) {
      return [];
    }
  }
  const wrappitPaths = () => listed(config.wrappitProjectsFile);
  const extraPaths = () => listed(extraFile);
  const archivedPaths = () => listed(archiveFile);

  function saveStats() {
    store.writeJson(statsFile, stats);
  }

  // The saved default chats: { "<project name>": "<doc id>" }. A missing or broken file counts as none.
  function storedChats() {
    try {
      const chats = store.readJson(chatsFile, {});
      return chats && typeof chats === 'object' && !Array.isArray(chats) ? chats : {};
    } catch (e) {
      return {};
    }
  }

  // Logs a failure for one project once, then stays quiet.
  function warnOnce(kind, dir, err) {
    const key = `${kind}:${dir}`;
    if (warned.has(key)) return;
    warned.add(key);
    log(`projects: ${kind} failed for ${dir}: ${(err && (err.stderr || err.message)) || err}`);
  }

  // Newest timestamp of a Claude Code session file for this project, as ISO text, or null.
  function claudeSessionTime(dir) {
    const folder = path.join(claudeBase, claudeSlug(dir));
    let newest = 0;
    try {
      for (const name of fs.readdirSync(folder)) {
        if (!name.endsWith('.jsonl')) continue;
        newest = Math.max(newest, fs.statSync(path.join(folder, name)).mtimeMs);
      }
    } catch (e) {
      return null;
    }
    return newest ? new Date(newest).toISOString() : null;
  }

  // The latest of: last commit, newest Claude session, newest Anvil agent update. Null when nothing is known.
  function lastWorkedOf(dir, agents) {
    const s = stats[dir] || {};
    const times = [s.gitAt, s.claudeAt, ...agents.filter((a) => a.projectPath === dir).map((a) => a.updatedAt)]
      .map((t) => (t ? Date.parse(t) : NaN))
      .filter(Number.isFinite);
    return times.length ? Math.max(...times) : null;
  }

  // Parsed .wrappit/config of one folder. Read again only when the file's mtime or size changes.
  function configOf(dir) {
    const file = path.join(dir, '.wrappit', 'config');
    let st;
    try {
      st = fs.statSync(file);
    } catch (e) {
      return parseConfig('');
    }
    const hit = configCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.values;
    const values = parseConfig(readText(file) || '');
    configCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, values });
    return values;
  }

  // Asks `wrappit projects --json` for the tree and keeps its rows. Any failure, or an answer with nothing
  // usable, means the config files are used. A switch between the two sources is logged once.
  async function refreshTree() {
    let rows = null;
    try {
      if (hasWrappit()) rows = parseTree(await run(WRAPPIT_BIN, ['projects', '--json'], { cwd: config.home, env: config.env, timeout: TREE_TIMEOUT_MS }, children));
    } catch (e) {
      rows = null;
    }
    treeRows = rows;
    const source = rows ? 'wrappit' : 'configs';
    if (source !== treeSource) {
      treeSource = source;
      log(rows ? 'projects: parent tree from wrappit projects --json' : 'projects: parent tree from .wrappit/config (wrappit projects --json gave nothing usable)');
    }
  }

  // Where each folder in dirs sits: its partOf (another folder in dirs, or null) and its group names.
  // A row from the JSON (when it names the folder) wins; every other folder reads its own config.
  // A JSON folder with a parent gets no groups (the parent's tree shows it); a config folder keeps its part-of-group either way.
  function treeFor(dirs) {
    const named = new Map(); // dir -> the JSON row that names it
    for (const row of treeRows || []) {
      const dir = rowDir(row, dirs);
      if (dir && !named.has(dir)) named.set(dir, row);
    }
    const configs = new Map(); // dir -> config values, for folders the JSON does not name
    const parent = new Map();
    for (const dir of dirs) {
      let ref;
      if (named.has(dir)) {
        ref = named.get(dir).partOf;
      } else {
        const cfg = configOf(dir);
        configs.set(dir, cfg);
        ref = cfg.partOfPath || cfg.partOfName;
      }
      const p = findParent(ref, dirs);
      parent.set(dir, p === dir ? null : p);
    }
    breakCycles(parent);
    const out = new Map();
    for (const dir of dirs) {
      const p = parent.get(dir);
      const row = named.get(dir);
      const group = row ? (p ? [] : row.groups) : configs.get(dir).group;
      out.set(dir, { partOf: p, group });
    }
    return out;
  }

  // One project's public object: the folder facts plus the cached stats and its place in the tree.
  function viewOf(dir, wrappit, archived, agents, placed) {
    const s = stats[dir] || {};
    const last = lastWorkedOf(dir, agents);
    return {
      name: path.basename(dir),
      path: dir,
      wrappit: wrappit.has(dir),
      summary: summaryOf(dir),
      agents: agents.filter((a) => a.projectPath === dir).length,
      lastWorked: last === null ? null : new Date(last).toISOString(),
      daysIdle: last === null ? null : Math.max(0, Math.floor((Date.now() - last) / DAY_MS)),
      sizeBytes: typeof s.sizeBytes === 'number' ? s.sizeBytes : null,
      archived: archived.has(dir),
      todos: typeof s.todos === 'number' ? s.todos : 0,
      notesBehind: typeof s.notesBehind === 'number' ? s.notesBehind : 0,
      partOf: placed.partOf,
      group: placed.group,
      chat: chatOf(path.basename(dir)),
    };
  }

  // Every project that exists on disk, sorted by name, with its stats and its place in the tree.
  function list() {
    const wrappit = new Set(wrappitPaths());
    const archived = new Set(archivedPaths());
    const dirs = [...new Set([...wrappit, ...extraPaths()])].filter(isDir);
    const agents = ctx.agents ? ctx.agents.list() : [];
    const placed = treeFor(dirs);
    return dirs.map((dir) => viewOf(dir, wrappit, archived, agents, placed.get(dir))).sort((a, b) => a.name.localeCompare(b.name));
  }

  // Finds one project by exact absolute path, else by name (case-insensitive). Throws when unknown.
  function resolve(nameOrPath) {
    const query = String(nameOrPath || '').trim();
    if (!query) throw fail(400, 'project is required');
    const projects = list();
    if (path.isAbsolute(query)) {
      const exact = projects.find((p) => p.path === path.resolve(query));
      if (exact) return exact;
    }
    const lower = query.toLowerCase();
    const byName = projects.find((p) => p.name.toLowerCase() === lower);
    if (byName) return byName;
    throw fail(400, `unknown project: ${query}`);
  }

  // The project's default chat: a live doc id, or null for the PM tab (also when the doc is gone). Agents started in the
  // project with no other chat go there (agents.js ownerFor).
  function chatOf(name) {
    const key = storedChats()[name];
    if (typeof key !== 'string' || !ctx.docs) return null;
    return chatOwner.liveKey(key, ctx.docs, chatOwner.pilotFrom(ctx.settings.get()));
  }

  // Sets a project's default chat: a doc id or title, "pm" or null for the PM tab (no default). Throws 400 for a chat that
  // does not exist and 404 for an unknown project. Agents already made keep their own chat.
  function setChat(nameOrPath, chat) {
    if (!String(nameOrPath || '').trim()) throw fail(400, 'project is required');
    if (chat === undefined) throw fail(400, 'chat is required: a doc id or title, "pm" for the PM tab, or null');
    let project;
    try {
      project = resolve(nameOrPath);
    } catch (e) {
      throw fail(404, `unknown project: ${nameOrPath}`);
    }
    const key = chatOwner.resolveChat(chat, ctx.docs, chatOwner.pilotFrom(ctx.settings.get()));
    const chats = storedChats();
    if (key === null) delete chats[project.name];
    else chats[project.name] = key;
    store.writeJson(chatsFile, chats);
    bus.emit('projects', list());
    return { ok: true, project: project.name, chat: key };
  }

  // Whether the wrappit command is on this machine. Without it there are no to-dos and no notes, and a new project is plain git.
  const hasWrappit = () => hasProgram(WRAPPIT_BIN, config.env);

  // Runs wrappit in a project folder. Returns stdout; errors carry wrappit's own message.
  function wrappit(dir, args) {
    return run(WRAPPIT_BIN, args, { cwd: dir, env: config.env }, children);
  }

  // Git text for a folder ('' when git fails, e.g. no commits or not a repo).
  async function gitText(dir, args) {
    try {
      return (await run('git', args, { cwd: dir, env: config.env }, children)).trim();
    } catch (e) {
      return '';
    }
  }

  // Size of a folder in bytes, measured at low priority when nice and ionice exist.
  async function measureSize(dir) {
    if (programs.WINDOWS) {
      // No du on stock Windows. Walk one directory at a time and never descend into junctions.
      let bytes = 0;
      const pending = [dir];
      while (pending.length) {
        const current = pending.pop();
        for await (const entry of await fs.promises.opendir(current)) {
          const file = path.join(current, entry.name);
          if (entry.isDirectory()) pending.push(file);
          else if (entry.isFile()) {
            try {
              bytes += (await fs.promises.lstat(file)).size;
            } catch (err) {
              if (err.code !== 'ENOENT') throw err;
            }
          }
        }
      }
      return bytes;
    }
    const mac = process.platform === 'darwin';
    const argv = [...(NICE ? [NICE, '-n', '19'] : []), ...(IONICE ? [IONICE, '-c3'] : []), 'du', mac ? '-sk' : '-sb', dir];
    const [file, ...args] = argv;
    const out = await run(file, args, { cwd: dir, env: config.env }, children);
    const n = Number(String(out).trim().split(/\s+/)[0]);
    if (!Number.isFinite(n)) throw new Error('du gave no size');
    return mac ? n * 1024 : n;
  }

  // Open to-dos of a project from `wrappit propositions --json` (done and declined are left out unless all).
  async function readTodos(dir, all = false) {
    const out = await wrappit(dir, ['propositions', ...(all ? ['--all'] : []), '--json']);
    const items = parseJson(out);
    if (!Array.isArray(items)) return [];
    return items.map(({ id, title, by, added, state }) => ({ id, title, by, added, state }));
  }

  // Files whose Wrappit notes are not ok, from `wrappit status --json`.
  async function notesBehindCount(dir) {
    const data = parseJson(await wrappit(dir, ['status', '--json']));
    const files = data && Array.isArray(data.files) ? data.files : [];
    return files.filter((f) => f && f.state !== 'ok').length;
  }

  // Re-measures one project and caches the result. Failures keep the old value (or 0) and are logged once.
  async function measure(dir) {
    if (closed || !isDir(dir)) return;
    const prev = stats[dir] || {};
    const next = {
      ...prev,
      measuredAt: new Date().toISOString(),
      claudeAt: claudeSessionTime(dir),
      gitAt: null,
    };
    const git = await gitText(dir, ['log', '-1', '--format=%cI']);
    next.gitAt = Number.isFinite(Date.parse(git)) ? new Date(git).toISOString() : null;
    try {
      next.sizeBytes = await measureSize(dir);
    } catch (e) {
      warnOnce('size', dir, e);
      next.sizeBytes = typeof prev.sizeBytes === 'number' ? prev.sizeBytes : null;
    }
    const withWrappit = hasWrappit();
    try {
      next.todos = withWrappit ? (await readTodos(dir)).length : 0;
    } catch (e) {
      warnOnce('to-dos', dir, e);
      next.todos = 0;
    }
    try {
      next.notesBehind = withWrappit ? await notesBehindCount(dir) : 0;
    } catch (e) {
      warnOnce('notes', dir, e);
      next.notesBehind = 0;
    }
    if (closed) return;
    stats[dir] = next;
    saveStats();
    bus.emit('projects', list());
  }

  // Runs a job after the jobs already queued. Jobs skipped after close() resolve to null.
  function enqueue(job) {
    const result = chain.then(() => (closed ? null : job()));
    chain = result.catch(() => {});
    return result;
  }

  // Re-reads the project tree, then re-measures every project, one at a time. Runs inside the queue, so it must not enqueue again.
  async function refreshJob() {
    await refreshTree();
    for (const p of list()) {
      if (closed) break;
      await measure(p.path);
    }
  }

  // Queues a full refresh behind any work already running.
  function refreshAll() {
    return enqueue(refreshJob);
  }

  // Starts the background refresh: once now, then every 6 hours.
  function startBackground() {
    refreshAll().catch((e) => log(`projects: refresh failed: ${e.message}`));
    timer = setInterval(() => {
      refreshAll().catch((e) => log(`projects: refresh failed: ${e.message}`));
    }, REFRESH_EVERY_MS);
    timer.unref();
  }

  // Re-measures one project now (awaits), or every project in the background when no project is given.
  async function refresh(nameOrPath) {
    if (!String(nameOrPath || '').trim()) {
      refreshAll().catch((e) => log(`projects: refresh failed: ${e.message}`));
      return { ok: true, refreshing: true };
    }
    const project = resolve(nameOrPath);
    await enqueue(() => measure(project.path));
    return resolve(project.path);
  }

  // Keeps a folder in the extra list unless Wrappit already lists it.
  function rememberExtra(dir) {
    if (wrappitPaths().includes(dir) || extraPaths().includes(dir)) return;
    store.writeJson(extraFile, [...extraPaths(), dir]);
  }

  // Writes the description as the first paragraph under the title of PROJECT.md.
  function writeDescription(dir, description) {
    const file = path.join(dir, '.wrappit', 'PROJECT.md');
    const text = readText(file) || '';
    const lines = text.split('\n');
    const titleAt = lines.findIndex((l) => l.startsWith('# '));
    let out;
    if (titleAt < 0) {
      out = `# ${path.basename(dir)}\n\n${description}\n` + (text ? `\n${text}` : '');
    } else {
      const rest = lines.slice(titleAt + 1).join('\n').replace(/^\s+/, '');
      out = `${lines.slice(0, titleAt + 1).join('\n')}\n\n${description}\n\n${rest}`;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, out);
  }

  // A plain new project, for a machine without Wrappit: the folder, `git init`, and the description in README.md.
  async function createPlain(dir, description) {
    fs.mkdirSync(dir);
    try {
      await run('git', ['init', '-q'], { cwd: dir, env: config.env }, children);
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw fail(500, e.code === 'ENOENT' ? 'git is not installed, so the project was not made' : `git init failed: ${e.stderr || e.message}`);
    }
    if (description) fs.writeFileSync(path.join(dir, 'README.md'), `# ${path.basename(dir)}\n\n${description}\n`);
  }

  // Makes a new project in the projects root: `wrappit create <name>`, or a plain git repo when wrappit is not installed.
  async function createProject(input = {}) {
    const name = String(input.name || '').trim();
    if (!NAME_RE.test(name)) {
      throw fail(400, 'name must use lowercase letters, digits and dashes (up to 41 characters)');
    }
    const root = ctx.settings.get().agents.projectsRoot;
    const dir = path.join(root, name);
    if (fs.existsSync(dir)) throw fail(400, `a folder named ${name} already exists`);
    fs.mkdirSync(root, { recursive: true });
    const description = String(input.description || '').trim();
    if (hasWrappit()) {
      try {
        await run(WRAPPIT_BIN, ['create', name], { cwd: root, env: config.env }, children);
      } catch (e) {
        throw fail(500, `wrappit create failed: ${e.stderr || e.message}`);
      }
      if (!isDir(dir)) throw fail(500, 'wrappit did not make the folder');
      if (description) writeDescription(dir, description);
    } else {
      await createPlain(dir, description);
    }
    rememberExtra(dir);
    bus.emit('projects', list());
    return resolve(dir);
  }

  // Adds an existing folder to the list.
  function add(p) {
    const text = String(p || '');
    if (!path.isAbsolute(text)) throw fail(400, 'path must be an absolute folder path');
    const dir = path.resolve(text);
    if (!isDir(dir)) throw fail(400, `not a folder: ${dir}`);
    rememberExtra(dir);
    bus.emit('projects', list());
    return resolve(dir);
  }

  // Archive (Anvil only, reversible): the path goes in or out of projects-archived.json. Nothing else changes.
  function archive(nameOrPath, archived) {
    const project = resolve(nameOrPath);
    if (typeof archived !== 'boolean') throw fail(400, 'archived must be true or false');
    const set = archivedPaths().filter((p) => p !== project.path);
    if (archived) set.push(project.path);
    store.writeJson(archiveFile, set);
    bus.emit('projects', list());
    return resolve(project.path);
  }

  // The project's open to-dos (all of them when all is true).
  async function todos(nameOrPath, all = false) {
    const project = resolve(nameOrPath);
    return readTodos(project.path, all);
  }

  // Keeps the cached to-do count in step after a change made through Anvil, then answers with the open list.
  async function afterTodoChange(project) {
    const open = await readTodos(project.path);
    stats[project.path] = { ...(stats[project.path] || {}), todos: open.length, measuredAt: new Date().toISOString() };
    saveStats();
    bus.emit('projects', list());
    return open;
  }

  // Adds a to-do to a project's Wrappit To do list (`wrappit propose`).
  async function addTodo(nameOrPath, text) {
    const project = resolve(nameOrPath);
    const title = String(text || '').trim();
    if (!title) throw fail(400, 'to-do text is empty');
    if (title.startsWith('-')) throw fail(400, 'to-do text cannot start with a dash');
    try {
      await wrappit(project.path, ['propose', title]);
    } catch (e) {
      throw fail(500, `wrappit propose failed: ${e.stderr || e.message}`);
    }
    return afterTodoChange(project);
  }

  // Moves a to-do along: done, open (reopen), start, or decline (with an optional reason).
  async function updateTodo(nameOrPath, id, state, reason) {
    const project = resolve(nameOrPath);
    const n = Number(String(id || '').replace(/^P/i, ''));
    if (!Number.isInteger(n) || n < 1) throw fail(400, `bad to-do id: ${id}`);
    const verb = TODO_VERBS[state];
    if (!verb) throw fail(400, 'state must be done, open, start or decline');
    const words = String(reason || '').trim();
    try {
      await wrappit(project.path, ['proposition', `P${n}`, verb, ...(words ? [words] : [])]);
    } catch (e) {
      throw fail(500, `wrappit proposition failed: ${e.stderr || e.message}`);
    }
    return afterTodoChange(project);
  }

  // The project's brief: PROJECT.md (or README) and the last commits, plus idle time, to-dos,
  // notes behind, the last commit, and a warning when PROJECT.md is older than the newest commits.
  async function brief(nameOrPath) {
    const project = resolve(nameOrPath);
    const text = readText(path.join(project.path, '.wrappit', 'PROJECT.md')) ?? readText(path.join(project.path, 'README.md')) ?? '';
    const recentCommits = await gitText(project.path, ['log', '--oneline', '-8']);
    const lastCommit = await gitText(project.path, ['log', '-1', '--format=%h %cI %s']);
    let openTodos = [];
    try {
      if (hasWrappit()) openTodos = await readTodos(project.path);
    } catch (e) {
      warnOnce('to-dos', project.path, e);
    }
    return {
      project,
      brief: text.split('\n').slice(0, BRIEF_LINES).join('\n'),
      recentCommits,
      lastCommit,
      daysIdle: project.daysIdle,
      notesBehind: project.notesBehind,
      todos: openTodos,
      notesWarning: await notesWarningOf(project.path),
    };
  }

  // A sentence when commits came after PROJECT.md's last change, else ''.
  async function notesWarningOf(dir) {
    const mdTime = await gitText(dir, ['log', '-1', '--format=%cI', '--', '.wrappit/PROJECT.md']);
    const headTime = await gitText(dir, ['log', '-1', '--format=%cI']);
    if (!mdTime || !headTime || Date.parse(headTime) <= Date.parse(mdTime)) return '';
    const mdHash = await gitText(dir, ['log', '-1', '--format=%H', '--', '.wrappit/PROJECT.md']);
    const count = Number(await gitText(dir, ['rev-list', '--count', `${mdHash}..HEAD`])) || 0;
    if (!count) return '';
    return `PROJECT.md was last updated ${mdTime.slice(0, 10)} but there are ${count} commit${count === 1 ? '' : 's'} since; it may be out of date.`;
  }

  // Stops the background work: no new jobs, running children are killed, and the queue is drained.
  async function close() {
    closed = true;
    if (timer) clearInterval(timer);
    timer = null;
    for (const child of children) {
      try {
        programs.stop(child);
      } catch (e) {
        // already gone
      }
    }
    await chain;
  }

  return {
    list,
    resolve,
    chatOf,
    setChat,
    create: createProject,
    add,
    brief,
    archive,
    refresh,
    startBackground,
    todos,
    addTodo,
    updateTodo,
    close,
  };
}

module.exports = { create, claudeSlug, humanSize };
