'use strict';
// Prints the owner chat of every agent that is waiting or working: which chat its events, pictures and files go to, and
// where that came from. It is a read-only dry run of the owner-chat migration (server/chat-owner.js): it reads agents.json,
// the PM transcript and the doc folders under the data folder, and writes nothing. The docs module is not used, because
// starting it writes files.
// With --overrides <file> (the PM's agent-chat-overrides.json), the list shows the owners the first start would give, with
// those confirmed owners applied. The file is read, never renamed.
// Usage: node scripts/agent-chats.js --home /var/lib/anvil [--overrides deploy/agent-chat-overrides.json]

const fs = require('fs');
const path = require('path');
const chatOwner = require('../server/chat-owner');

// Agent states that count as live (the others are finished, stopped or failed).
const LIVE = new Set(['waiting', 'working']);
const HEADERS = ['ID', 'NAME', 'PROJECT', 'MODE', 'STATUS', 'CHAT', 'SOURCE'];

/** The data folder from the command line (--home <folder>), or null when it is not given. */
function homeArg(argv) {
  const i = argv.indexOf('--home');
  return i >= 0 && argv[i + 1] ? path.resolve(argv[i + 1]) : null;
}

/** The overrides file from the command line (--overrides <file>), or null when it is not given. */
function overridesArg(argv) {
  const i = argv.indexOf('--overrides');
  return i >= 0 && argv[i + 1] ? path.resolve(argv[i + 1]) : null;
}

/** A JSON file's value, or the fallback when the file is missing. A file that is not JSON stops the script. */
function readJsonOr(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
  return JSON.parse(text);
}

/** The PM transcript rows, oldest first. A line that is not JSON is skipped, as the backend skips it. */
function readRows(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (e) {
      // not a row: skipped
    }
  }
  return rows;
}

/**
 * The saved docs, read from their folders (<home>/docs/<id>/doc.json), with the two lookups chat-owner.js needs. The
 * folder name is the doc id.
 */
function readDocs(home) {
  const root = path.join(home, 'docs');
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const byId = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const doc = readJsonOr(path.join(root, entry.name, 'doc.json'), null);
    if (doc) byId.set(entry.name, { id: entry.name, title: String(doc.title || '') });
  }
  return {
    hasDoc: (id) => byId.has(id),
    findDoc: (ref) => {
      if (byId.has(ref)) return byId.get(ref);
      throw new Error(`no doc "${ref}"`);
    },
  };
}

/** The chat as people read it: the PM tab, or the doc's title and id. A doc that is gone reads as the PM tab, with its id. */
function chatCell(raw, key, docs) {
  if (key !== null) return `"${docs.findDoc(key).title}" [${key}]`;
  if (typeof raw === 'string' && raw !== '') return `PM tab (${raw} is gone)`;
  return 'PM tab';
}

/** Lines of a table, each column as wide as its longest cell. */
function tableLines(rows) {
  const widths = HEADERS.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  return [HEADERS, ...rows].map((r) => r.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd());
}

/** Prints the table. Returns the exit code. */
function main(argv, out = process.stdout, err = process.stderr) {
  const home = homeArg(argv);
  if (!home) {
    err.write('usage: node scripts/agent-chats.js --home <data folder>\n');
    return 2;
  }
  const overridesFile = overridesArg(argv);
  const saved = readJsonOr(path.join(home, 'agents.json'), { agents: [] });
  const live = (saved.agents || []).filter((a) => LIVE.has(a.status));
  const docs = readDocs(home);
  // Agents saved before the chat field: their chat is worked out from the transcript, as the backend's migration does, and
  // the PM's confirmed chats (the overrides file) come first, as the backend's migration applies them.
  const old = live.filter((a) => !('chat' in a));
  let overrides = null;
  if (overridesFile) {
    try {
      overrides = readJsonOr(overridesFile, null);
    } catch (e) {
      err.write(`${overridesFile} ignored: ${e.message}\n`);
    }
  }
  const ov = chatOwner.overridesFor(overrides, old, docs, (msg) => err.write(`overrides: ${msg}\n`));
  const inferred = chatOwner.inferStartedIn(old, readRows(path.join(home, 'pm', 'transcript.jsonl')), docs);
  const rows = live.map((a) => {
    const got = 'chat' in a
      ? { chat: chatOwner.liveKey(a.chat, docs), source: a.chatSource || 'none' }
      : ov.agents.get(a.id) || inferred.get(a.id);
    const raw = 'chat' in a ? a.chat : got.chat;
    return [a.id, a.name, a.projectName, a.mode, a.status, chatCell(raw, got.chat, docs), got.source];
  });
  const applied = old.filter((a) => ov.agents.has(a.id)).length;
  out.write(`Agents waiting or working in ${home}: ${rows.length}. Read only: nothing is written.\n`);
  if (overridesFile) out.write(`Overrides from ${overridesFile}: ${applied} agent${applied === 1 ? '' : 's'} with a confirmed chat.\n`);
  if (rows.length === 0) {
    out.write('No agents are waiting or working.\n');
    return 0;
  }
  out.write(`${tableLines(rows).join('\n')}\n`);
  if (old.length > 0) {
    out.write(`${old.length} of them have no chat field yet: their chat is worked out here${overridesFile ? ' (the overrides first, then the PM transcript)' : ' from the PM transcript'}, and Anvil saves it at its next start.\n`);
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, readDocs, tableLines, chatCell };
