'use strict';
// Chat keys: which chat an agent's events, pictures and files belong to. A key is an opaque string or null. The keys are
// doc page ids, null for the PM tab, and "ppm:<project>" for a project's own PM (the project PM pilot). A project PM is a
// real chat only while the pilot is on for its project (pilotFrom, from settings); the pilot argument on the functions
// below is that pilot, and null (the default) means the pilot is off, so every caller that does not pass one behaves
// as before. Every caller goes through this file, so nothing else assumes a key is a doc id.
// Apart from the docs object it is given (hasDoc, findDoc), nothing here reads or writes files.
const path = require('path');

// The name the PM tab has in titles and messages.
const PM_TAB = 'PM tab';
// Keys with this prefix are project PMs.
const PROJECT_PM_PREFIX = 'ppm:';
// How close in time a start_agent call and the agent's creation must be to count as the same start.
const MATCH_MS = 20000;

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/** A key as a string, or null: null, '' and anything that is not a string all mean the PM tab. */
function keyOf(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * The project PM pilot as the settings say it: null when pm.projectPms is not true (nothing project-PM happens), else
 * { projects: Set of the names in pm.projectPmProjects }. settings is the settings object (settings.get()). Pure.
 */
function pilotFrom(settings) {
  const pm = settings && typeof settings === 'object' && settings.pm && typeof settings.pm === 'object' ? settings.pm : {};
  if (pm.projectPms !== true) return null;
  const list = Array.isArray(pm.projectPmProjects) ? pm.projectPmProjects : [];
  return { projects: new Set(list.filter((p) => typeof p === 'string')) };
}

/** The project a project PM key names ("ppm:<project>"), or null for any other key (the PM tab, a doc, null, "ppm:"). */
function projectOfKey(key) {
  const k = keyOf(key);
  if (k === null || !k.startsWith(PROJECT_PM_PREFIX)) return null;
  const project = k.slice(PROJECT_PM_PREFIX.length);
  return project === '' ? null : project;
}

/** True when a project PM key's project has a project PM now: the pilot is on and lists that project. */
function projectPmAlive(key, pilot) {
  const project = projectOfKey(key);
  return !!pilot && project !== null && pilot.projects.has(project);
}

/**
 * The key for a chat a person or the PM named: null for the PM tab (null or "pm"), the id of the doc named by its id or its
 * title, or a project PM key. A project PM is named "ppm:<project>" or "<project> PM", and is accepted only when the pilot
 * (pilot, see pilotFrom) lists that project; otherwise it is a 400. With the pilot off, a "ppm:" name is a 400 saying the
 * project PMs are not built yet. Throws 400 for a doc that does not exist (or whose title is used twice).
 */
function resolveChat(input, docs, pilot = null) {
  if (input === null) return null;
  const ref = String(input).trim();
  if (ref === 'pm') return null;
  if (ref.startsWith(PROJECT_PM_PREFIX)) {
    const project = ref.slice(PROJECT_PM_PREFIX.length).trim();
    if (pilot && pilot.projects.has(project)) return PROJECT_PM_PREFIX + project;
    throw fail(400, pilot ? `no project PM for ${project}` : 'project PMs are not built yet');
  }
  const named = /^(.+) PM$/.exec(ref);
  if (pilot && named && pilot.projects.has(named[1].trim())) return PROJECT_PM_PREFIX + named[1].trim();
  try {
    return docs.findDoc(ref).id;
  } catch (e) {
    throw fail(400, e.message);
  }
}

/**
 * True when the chat a key names exists now. The PM tab (null) always does. A doc key does while the doc is saved. A
 * project PM key does while the pilot is on for its project (pilot, see pilotFrom; null means off).
 */
function chatAlive(key, docs, pilot = null) {
  const k = keyOf(key);
  if (k === null) return true;
  if (k.startsWith(PROJECT_PM_PREFIX)) return projectPmAlive(k, pilot);
  return docs.hasDoc(k);
}

/** The key when its chat exists now, else null. A chat that is gone counts as the PM tab. */
function liveKey(key, docs, pilot = null) {
  const k = keyOf(key);
  return k !== null && chatAlive(k, docs, pilot) ? k : null;
}

/**
 * The name of a chat for people to read: "PM tab" for the PM tab, "<project> PM" for a project PM that is alive, the doc's
 * title for a doc that exists, else null (a chat that is gone, so there is no name to show).
 */
function chatTitle(key, docs, pilot = null) {
  const k = keyOf(key);
  if (k === null) return PM_TAB;
  if (!chatAlive(k, docs, pilot)) return null;
  if (k.startsWith(PROJECT_PM_PREFIX)) return `${projectOfKey(k)} PM`;
  return docs.findDoc(k).title;
}

/**
 * Where a message or picture for a chat is delivered. A live project PM key goes to that project's PM: { target:
 * 'project-pm', project }. Any other chat goes to the main PM, with the doc id to tag its entry (null for the PM tab, and for
 * a chat that is gone, a dead project PM key included).
 */
function deliveryFor(key, docs, pilot = null) {
  const k = liveKey(key, docs, pilot);
  if (k !== null && k.startsWith(PROJECT_PM_PREFIX)) return { target: 'project-pm', project: projectOfKey(k) };
  return { target: 'main', docId: k };
}

/** True when two chat keys name the same chat. null (the PM tab) equals null, and '' equals null too. */
function sameKey(a, b) {
  return keyOf(a) === keyOf(b);
}

/** The group an agent event's held update is put in: its chat key as a string, with the PM tab as ''. */
function groupKey(key) {
  return keyOf(key) || '';
}

/** The key of the chat an agent's event belongs to (its owner chat). */
function eventChat(ev) {
  return ev && ev.agent ? keyOf(ev.agent.chat) : null;
}

/**
 * The owner chat of agents saved before the chat field existed, from the PM transcript. For each agent, the tool row of a
 * start_agent call whose project is the agent's (by name or path) and whose time is within MATCH_MS of the agent's
 * creation, the nearest one when there are several. Its doc (when that doc still exists) is the chat, with source
 * 'migrated-started-in'. No such row, or a row with no live doc (the PM tab), gives null with 'migrated-none'.
 * Returns Map agent id -> { chat, source }. Pure: the agents and rows are passed in.
 */
function inferStartedIn(agents, rows, docs) {
  const starts = (rows || []).filter((r) => r && r.role === 'tool' && r.tool && /start_agent$/.test(String(r.tool.name || '')));
  const out = new Map();
  for (const agent of agents) {
    const made = Date.parse(agent.createdAt);
    let best = null;
    for (const row of starts) {
      if (!namesProject(row.tool.input, agent)) continue;
      const gap = Math.abs(Date.parse(row.ts) - made);
      if (!(gap <= MATCH_MS)) continue; // also false for a bad time
      if (!best || gap < best.gap) best = { row, gap };
    }
    const chat = best ? liveKey(best.row.docId, docs) : null;
    out.set(agent.id, chat !== null
      ? { chat, source: 'migrated-started-in' }
      : { chat: null, source: 'migrated-none' });
  }
  return out;
}

/** True when a start_agent call's project input names the agent's project, by its name or by its folder. */
function namesProject(input, agent) {
  const p = input && typeof input === 'object' && typeof input.project === 'string' ? input.project.trim() : '';
  if (!p) return false;
  if (p.toLowerCase() === String(agent.projectName || '').toLowerCase()) return true;
  return path.isAbsolute(p) && typeof agent.projectPath === 'string' && path.isAbsolute(agent.projectPath) && path.relative(agent.projectPath, p) === '';
}

// The sources of an owner chat that was guessed from the transcript. Anything else (a start, a move, the PM's confirmed
// overrides) is confirmed.
const UNCONFIRMED_SOURCES = new Set(['migrated-started-in', 'migrated-none']);
// The source given to an owner the PM confirmed (agent-chat-overrides.json, or a project's default in it).
const CONFIRMED_SOURCE = 'migrated-confirmed';

/** True when an owner chat is confirmed: every source except the guessed migrations. */
function confirmed(source) {
  return !UNCONFIRMED_SOURCES.has(source);
}

/**
 * The owner chats the PM confirmed (the one-time agent-chat-overrides.json). overrides is the parsed file, agents are the
 * old agents (no chat field yet), docs the lookups. An agent entry (by id) gives that agent its chat. A project entry gives
 * every old agent of that project with no agent entry its chat. A value is a doc id, or "pm" for the PM tab (null). A value
 * that is no live doc is reported through warn and not applied: an agent with an entry then falls back to inference, and a
 * project entry does not reach its agents. Returns { agents: Map agent id -> { chat, source }, projects: Map project name ->
 * chat (null for the PM tab) }. Pure: nothing is read or written.
 */
function overridesFor(overrides, agents, docs, warn = () => {}) {
  const out = { agents: new Map(), projects: new Map() };
  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  const values = (group) => (ov[group] && typeof ov[group] === 'object' ? ov[group] : {});
  const pick = (label, value) => {
    try {
      return { ok: true, chat: resolveChat(value, docs) };
    } catch (e) {
      warn(`${label}: ${e.message}; not applied`);
      return { ok: false };
    }
  };
  for (const [name, value] of Object.entries(values('projects'))) {
    const got = pick(`project ${name}`, value);
    if (got.ok) out.projects.set(name, got.chat);
  }
  const byAgent = values('agents');
  for (const agent of agents) {
    const entry = Object.prototype.hasOwnProperty.call(byAgent, agent.id) ? byAgent[agent.id] : undefined;
    if (entry !== undefined) {
      const got = pick(`agent ${agent.id}`, entry && entry.chat);
      if (got.ok) out.agents.set(agent.id, { chat: got.chat, source: CONFIRMED_SOURCE });
      continue;
    }
    if (out.projects.has(agent.projectName)) {
      out.agents.set(agent.id, { chat: out.projects.get(agent.projectName), source: CONFIRMED_SOURCE });
    }
  }
  return out;
}

module.exports = {
  PM_TAB,
  PROJECT_PM_PREFIX,
  MATCH_MS,
  keyOf,
  pilotFrom,
  projectOfKey,
  resolveChat,
  chatAlive,
  liveKey,
  chatTitle,
  deliveryFor,
  sameKey,
  groupKey,
  eventChat,
  inferStartedIn,
  confirmed,
  overridesFor,
  CONFIRMED_SOURCE,
};
