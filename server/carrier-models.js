'use strict';
// The models of each signed-in carrier (server/setup.js). Once a CLI is signed in, its own list command is run and the models it
// names join the PM model lists (settings.addPmModels), so nobody types a model name. The lists are kept in
// <data folder>/carrier-models.json and are back after a restart. A carrier with no list command, or one whose command fails,
// uses Anvil's own list in server/settings.js, and the page is told that it was not checked. What a CLI prints is not trusted:
// an id must match ID_RE, and a label loses anything but plain text.
const path = require('path');
const store = require('./store');
const { carrierOf } = require('./carrier');
const { CARRIERS, isCli } = require('./carrier-defs');
const { runCommand } = require('./carrier-login');
const { PM_MODELS, addPmModels } = require('./settings');

const FILE = 'carrier-models.json';
const LIST_TIMEOUT_MS = 30000;
const LIST_MAX_CHARS = 16 * 1024 * 1024; // Codex's catalog is about 1 MB on one line
const MAX_MODELS = 60; // models kept for one carrier
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// A line of a plain list: an id with at least one hyphen, alone or followed by its label.
const LINE_RE = /^(?:[*-]\s+)?([a-z0-9]+(?:[._-][a-z0-9]+)*)(?:(\s+)(.*))?$/;
const OWN_LIST = PM_MODELS.slice(); // before any CLI adds to it
const OWN_LIST_NOTE = "Anvil's own list, not checked against your account.";

const cleanLabel = (text) => (typeof text === 'string' ? text.replace(/[^\p{L}\p{N} .,()+/:_-]/gu, '').replace(/\s+/g, ' ').replace(/^[\s:–-]+/, '').trim().slice(0, 60) : '');

/** Keeps the valid models of a list ([{ id, label }]), each id once, at most MAX_MODELS. */
function cleanModels(list) {
  const out = new Map();
  for (const m of Array.isArray(list) ? list : []) {
    if (out.size >= MAX_MODELS) break;
    if (m && typeof m.id === 'string' && ID_RE.test(m.id) && !out.has(m.id)) out.set(m.id, { id: m.id, label: cleanLabel(m.label) });
  }
  return [...out.values()];
}

/** The models in `codex debug models`: { models: [{ slug, display_name, visibility }] }, the ones it lists for people only. */
function parseCodex(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = body && Array.isArray(body.models) ? body.models : [];
  return cleanModels(rows.filter((m) => m && m.visibility === 'list').map((m) => ({ id: m.slug, label: m.display_name })));
}

/**
 * The models in a plain list: one id on each line, with or without a label after it. A line of prose is not a model: an id has a
 * hyphen, and one that is followed by a single space also has a digit.
 */
function parseLines(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const m = LINE_RE.exec(line.trim());
    if (!m || !m[1].includes('-')) continue;
    if (m[2] === ' ' && !/\d/.test(m[1])) continue;
    rows.push({ id: m[1], label: m[3] });
  }
  return cleanModels(rows);
}

const PARSERS = { 'codex-json': parseCodex, lines: parseLines };

/**
 * The carriers' model lists. ctx needs config.home and bus. Returns { list, refresh, added }:
 *   list(id)     what the page offers for a signed-in carrier: { listed, note, prefer, models: [{ id, label }] } with full PM model
 *                ids. listed is true when the CLI gave the list. It is read from the CLI when there is no list yet.
 *   refresh(id)  reads the list from the CLI again (after a sign-in), then gives the same answer.
 *   added()      every model a CLI listed, [{ id, label }], for the page's own model list.
 */
function create(ctx) {
  const file = ctx.config && ctx.config.home ? path.join(ctx.config.home, FILE) : null;
  const saved = {}; // carrier -> [{ id, label }] as its CLI listed them
  const failed = new Set(); // carriers whose last read gave no list: Anvil's own list is offered instead
  const running = new Map(); // carrier -> the read going on, so two callers share one run

  const full = (id, m) => ({ id: `${id}/${m.id}`, label: `${m.label || m.id}${CARRIERS[id].tag ? ` (${CARRIERS[id].tag})` : ''}` });
  const canList = (id) => isCli(id) && !!CARRIERS[id].models.argv;
  const added = () => Object.keys(saved).flatMap((id) => saved[id].map((m) => full(id, m)));

  let stored = {};
  try {
    stored = (file && store.readJson(file, {})) || {};
  } catch {
    // a broken file: the lists are read from the CLIs again
  }
  for (const id of Object.keys(CARRIERS)) {
    const models = canList(id) ? cleanModels(stored[id]) : [];
    if (models.length) saved[id] = models;
  }
  addPmModels(added().map((m) => m.id));

  // Runs the CLI's list command. When it gives no list, the page is told so. Models it listed before stay usable.
  async function read(id) {
    const { argv, format } = CARRIERS[id].models;
    const run = await runCommand(argv, { timeoutMs: LIST_TIMEOUT_MS, capture: true, stdoutOnly: true, maxOutput: LIST_MAX_CHARS });
    const models = run.code === 0 ? PARSERS[format](run.output) : [];
    if (!models.length) {
      failed.add(id);
      return;
    }
    failed.delete(id);
    saved[id] = models;
    if (file) store.writeJson(file, saved);
    addPmModels(models.map((m) => full(id, m).id));
    if (ctx.bus) ctx.bus.emit('pm.models', added());
  }

  function answer(id) {
    const def = CARRIERS[id];
    const prefer = (def.models && def.models.prefer) || null;
    if (saved[id] && !failed.has(id)) return { listed: true, note: def.models.listNote, prefer, models: saved[id].map((m) => full(id, m)) };
    const own = OWN_LIST.filter((m) => carrierOf(m) === id).map((m) => ({ id: m, label: '' }));
    return { listed: false, note: canList(id) ? `${def.name} could not list its models. This is ${OWN_LIST_NOTE}` : OWN_LIST_NOTE, prefer, models: own };
  }

  async function refresh(id) {
    if (canList(id)) {
      if (!running.has(id)) running.set(id, read(id).finally(() => running.delete(id)));
      await running.get(id);
    }
    return answer(id);
  }

  return { refresh, added, list: async (id) => (saved[id] && !failed.has(id) ? answer(id) : refresh(id)) };
}

module.exports = { create, parseCodex, parseLines, cleanModels };
