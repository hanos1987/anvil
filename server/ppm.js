'use strict';
// The project PMs of the project PM pilot: one PM per listed project (pm.projectPmProjects), each a pm.js instance with its own
// folder (<home>/ppm/<project>), its own token and its own transcript. This file is the registry: which projects have a PM,
// their tokens, the state each one is in, the idle sleep, the reports to the main PM, the state cards and the asks.
// Nothing starts until a project PM is used, and with pm.projectPms off nothing here touches the disk.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pmModule = require('./pm');
const chatOwner = require('./chat-owner');

// The prompt every project PM starts with.
const PROMPT_FILE = path.join(__dirname, 'prompts', 'project-pm.md');
// How long an ask waits for the project PM's answer before the route answers with an error.
const ASK_TIMEOUT_MS = 10 * 60 * 1000;
const REPORT_KINDS = ['milestone', 'decision', 'failure', 'conflict'];
// The rows of a project PM's transcript the route gives when no tail is asked for, and the most it gives.
const TRANSCRIPT_TAIL = 500;
const TRANSCRIPT_TAIL_MAX = 2000;
const REPORT_TEXT_MAX = 1200;
const STATE_TEXT_MAX = 3000;
// The state a project PM shows, from its process status (pm.js currentStatus).
const STATE_OF = { down: 'asleep', starting: 'waking', thinking: 'thinking', idle: 'idle' };

/** An error with an HTTP status, as the other modules make them. */
function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Timing-safe equality of two strings: the same compare server/index.js uses for tokens. */
function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** True for a project name that can be a folder name: no slash or backslash, and not "." or "..". */
function folderName(project) {
  return /^[^/\\]+$/.test(project) && project !== '.' && project !== '..';
}

/**
 * The registry. opts (for tests, all optional): idleMs (the idle sleep in ms, instead of pm.projectPmIdleMinutes), digestMs (the
 * milestone digest in ms, instead of pm.digestMinutes), askTimeoutMs (instead of 10 minutes).
 */
function create(ctx, opts = {}) {
  const { config, bus, settings } = ctx;
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.log(`[anvil] ${msg}`));
  // Project name -> { pm, token, idleTimer, held (milestone lines waiting), flushTimer, closing }, for the projects with a PM made.
  const entries = new Map();
  // Token -> project, for the PMs made (roleOf).
  const tokens = new Map();

  /** The pilot now: null when pm.projectPms is off, else { projects: Set } (chat-owner.js pilotFrom). */
  const pilot = () => chatOwner.pilotFrom(settings.get());

  /** True when a project has a project PM now: the pilot is on and lists the project. */
  function listed(project) {
    const p = pilot();
    return !!p && typeof project === 'string' && p.projects.has(project) && folderName(project);
  }

  /** Refuses (400) a project that has no project PM now. */
  function requireListed(project) {
    if (!listed(project)) throw fail(400, `no project PM for ${project}`);
  }

  /** Milliseconds a project PM may sit idle before it sleeps (pm.projectPmIdleMinutes, read each time). */
  function idleMs() {
    return opts.idleMs !== undefined ? opts.idleMs : settings.get().pm.projectPmIdleMinutes * 60 * 1000;
  }

  /** Milliseconds the milestones of a project are held before they go to the main PM (pm.digestMinutes, read each time). */
  function digestMs() {
    return opts.digestMs !== undefined ? opts.digestMs : settings.get().pm.digestMinutes * 60 * 1000;
  }

  /** The state and the model of a project PM as the routes and the app see it: { project, state, model, lastActive }. */
  function statusOf(project) {
    const entry = entries.get(project);
    if (!entry) return { project, state: 'asleep', model: settings.get().pm.projectPmModel, lastActive: null };
    const st = entry.pm.status();
    return { project, state: STATE_OF[st.status] || 'idle', model: st.model, lastActive: entry.lastActive };
  }

  /** Stops the idle timer of a project PM, if one runs. */
  function clearIdle(entry) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  /** Starts the idle timer: after the idle time with nothing queued and no turn running, the PM sleeps. One timer per project. */
  function scheduleIdle(project, entry) {
    clearIdle(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      const st = entry.pm.status();
      if (st.status === 'idle' && st.queue === 0 && entries.get(project) === entry) entry.pm.sleep();
    }, idleMs());
    entry.idleTimer.unref();
  }

  /**
   * A project PM's status changed (its onStatus callback): the idle timer follows the state, the last activity is kept, and the
   * app gets a ppm.status event. The main PM's pm.status is not involved.
   */
  function onStatus(project, entry, status) {
    if (entries.get(project) !== entry || entry.closing) return;
    const state = STATE_OF[status.status] || 'idle';
    if (state === 'idle') {
      entry.lastActive = new Date().toISOString();
      scheduleIdle(project, entry);
    } else {
      if (state === 'thinking' || state === 'waking') entry.lastActive = new Date().toISOString();
      clearIdle(entry);
    }
    bus.emit('ppm.status', statusOf(project));
  }

  /**
   * The entry of a listed project, made on first use: its folder and mcp.json, its own token, and its PM (asleep: nothing is
   * started). Refuses (400) a project that is not listed.
   */
  function ensure(project) {
    requireListed(project);
    const have = entries.get(project);
    if (have) return have;
    const pmDir = path.join(config.home, 'ppm', project);
    const token = crypto.randomBytes(32).toString('hex');
    const entry = { pm: null, token, lastActive: null, idleTimer: null, held: [], flushTimer: null, closing: false };
    entry.pm = pmModule.create(ctx, {
      project,
      pmDir,
      mcpFile: path.join(pmDir, 'mcp.json'),
      promptFile: PROMPT_FILE,
      token,
      model: () => settings.get().pm.projectPmModel,
      mcpEnv: { ANVIL_PM_ROLE: 'project', ANVIL_PM_PROJECT: project },
      onStatus: (status) => onStatus(project, entry, status),
    });
    entry.pm.writeConfig();
    entries.set(project, entry);
    tokens.set(token, project);
    return entry;
  }

  /** The entry of a listed project for a message: its idle timer stops, since it has work now. */
  function takeWork(project) {
    const entry = ensure(project);
    clearIdle(entry);
    return entry;
  }

  /** Shuts one project PM down: its timers, its held milestones (dropped, with a log line), its process and its token. Its folder stays. */
  function drop(project, why) {
    const entry = entries.get(project);
    if (!entry) return;
    entry.closing = true;
    clearIdle(entry);
    clearTimeout(entry.flushTimer);
    if (entry.held.length > 0) log(`project PM ${project}: ${entry.held.length} held milestone(s) dropped (${why})`);
    entry.pm.shutdown();
    entries.delete(project);
    tokens.delete(entry.token);
    bus.emit('ppm.status', statusOf(project));
  }

  /** The project a request's token belongs to, as 'ppm:<project>', or null for any other token (and when no PM is up). */
  function roleOf(token) {
    if (typeof token !== 'string' || token === '') return null;
    for (const [known, project] of tokens) {
      if (safeEqual(known, token)) return `ppm:${project}`;
    }
    return null;
  }

  /** The projects the pilot lists, with the state of each (none when the pilot is off). */
  function list() {
    const p = pilot();
    if (!p) return [];
    return [...p.projects].filter(folderName).map(statusOf);
  }

  /** The status of one project PM (see statusOf). Does not wake it. */
  function status(project) {
    return statusOf(project);
  }

  /** The project PM of a listed project, awake: the PM is woken (its process starts if it sleeps). Returns the status. */
  function wake(project, reason = 'asked') {
    const entry = ensure(project);
    if (entry.pm.status().status === 'down') log(`project PM ${project}: woken (${reason})`);
    entry.pm.wake();
    return statusOf(project);
  }

  /** Puts a project PM to sleep. Its session is kept, so the next wake resumes it. Returns the status. */
  function sleep(project) {
    requireListed(project);
    const entry = entries.get(project);
    if (entry) entry.pm.sleep();
    return statusOf(project);
  }

  /** The PM instance for a listed project, made on first use. Used for pictures and files the project PM shows (not a message). */
  function get(project) {
    return ensure(project).pm;
  }

  /**
   * The PM a message or a digest goes to: a project PM's view (kind 'ppm') goes to its project's PM, and so does a doc view or a
   * doc in a project's tree (kind 'doc', when pm.projectPmDocTrees is on). Anything else, and every case with the pilot off, goes
   * to the main PM. A project PM taking a message stops its idle timer.
   */
  function pmFor(view) {
    if (pilot() && view && typeof view === 'object') {
      let project = null;
      if (view.kind === 'ppm' && typeof view.project === 'string') project = view.project.trim();
      else if (view.kind === 'doc' && settings.get().pm.projectPmDocTrees && ctx.docs) project = ctx.docs.projectOf(view.docId);
      if (project && listed(project)) return takeWork(project).pm;
    }
    return ctx.pm;
  }

  /** Sends the held milestones of a project to the main PM as one message, lines joined with blank lines. */
  function flush(project) {
    const entry = entries.get(project);
    if (!entry) return;
    entry.flushTimer = null;
    if (entry.held.length === 0) return;
    const text = entry.held.splice(0).join('\n\n');
    ctx.pm.injectEvent(text);
  }

  /** Shows a picture the project PM reported, in the main PM's tab. A failure is logged; the report still went. */
  function showPicture(file, caption) {
    Promise.resolve()
      .then(() => ctx.pm.showImage(file, caption, undefined))
      .catch((err) => log(`project report: could not show the picture (${err.message})`));
  }

  /**
   * A report from a project PM to the main PM: { kind, text, picture? }. decision, failure and conflict go to the main PM at
   * once; a milestone is held and sent with the other milestones of its project after pm.digestMinutes (0 sends it at once).
   * A picture (a file path) is shown in the main PM's tab after the text.
   */
  function report(project, body) {
    const b = body && typeof body === 'object' ? body : {};
    if (!REPORT_KINDS.includes(b.kind)) throw fail(400, 'kind must be milestone, decision, failure or conflict');
    if (typeof b.text !== 'string' || b.text.trim() === '') throw fail(400, 'text must be a non-empty string');
    const text = b.text.trim();
    if (text.length > REPORT_TEXT_MAX) throw fail(400, `text must be at most ${REPORT_TEXT_MAX} characters`);
    if (b.picture !== undefined && b.picture !== null && (typeof b.picture !== 'string' || b.picture.trim() === '')) {
      throw fail(400, 'picture must be a file path');
    }
    const entry = ensure(project);
    const line = `[Project report] ${project} (${b.kind}): ${text}`;
    const wait = digestMs();
    if (b.kind === 'milestone' && wait > 0) {
      entry.held.push(line);
      if (!entry.flushTimer) {
        entry.flushTimer = setTimeout(() => flush(project), wait);
        entry.flushTimer.unref();
      }
    } else {
      ctx.pm.injectEvent(line);
    }
    if (b.picture) showPicture(b.picture.trim(), text);
    return { ok: true };
  }

  /** The state card path of a project: <home>/ppm/<project>/state.md. */
  function stateFile(project) {
    return path.join(config.home, 'ppm', project, 'state.md');
  }

  /** Saves a project's state card (plain text, private). Refuses (400) a text over 3000 characters. */
  function setState(project, text) {
    if (typeof text !== 'string') throw fail(400, 'text must be text');
    if (text.length > STATE_TEXT_MAX) throw fail(400, `the state card is at most ${STATE_TEXT_MAX} characters`);
    requireListed(project);
    const file = stateFile(project);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // best effort
    }
    return { ok: true };
  }

  /**
   * A project PM's transcript: { project, entries }, its last rows in file order. tailText is the query's tail (a whole number
   * from 1 to TRANSCRIPT_TAIL_MAX, TRANSCRIPT_TAIL when absent). 404 for a project with no project PM now. Does not wake the PM.
   */
  function transcript(project, tailText) {
    if (!listed(project)) throw fail(404, `no project PM for ${project}`);
    const text = tailText === null || tailText === undefined ? '' : String(tailText).trim();
    const tail = text === '' ? TRANSCRIPT_TAIL : Number(text);
    if (!Number.isInteger(tail) || tail < 1 || tail > TRANSCRIPT_TAIL_MAX) throw fail(400, `tail must be a whole number from 1 to ${TRANSCRIPT_TAIL_MAX}`);
    return { project, entries: ensure(project).pm.transcript(tail) };
  }

  /** A project's state card: { project, text }, with '' when there is none. Does not wake the PM. */
  function getState(project) {
    requireListed(project);
    const file = stateFile(project);
    return { project, text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' };
  }

  /**
   * Asks a project PM a question (the main PM asking). Wakes it and waits at most the ask timeout. Resolves { answer } when the
   * reply came back (even ''), or { error } when it did not come in time.
   */
  async function ask(project, question) {
    const text = typeof question === 'string' ? question.trim() : '';
    if (!text) throw fail(400, 'question must be a non-empty string');
    requireListed(project);
    const entry = takeWork(project);
    const answer = entry.pm.ask(text).then((reply) => ({ answer: reply }));
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), opts.askTimeoutMs !== undefined ? opts.askTimeoutMs : ASK_TIMEOUT_MS);
      timer.unref();
    });
    const won = await Promise.race([answer, late]);
    clearTimeout(timer);
    if (won === null) return { error: 'the project PM did not answer within 10 minutes' };
    return won;
  }

  /**
   * The pilot setting changed (bus 'settings'). Switched off: every project PM is shut down and the list is cleared (the folders
   * stay). A project removed from the list is shut down. A new name needs nothing yet: its PM is made when it is first used.
   */
  function onSettings(next) {
    const p = chatOwner.pilotFrom(next || settings.get());
    if (!p) {
      for (const project of [...entries.keys()]) drop(project, 'project PMs are off');
      tokens.clear();
      return;
    }
    for (const project of [...entries.keys()]) {
      if (!p.projects.has(project)) drop(project, 'removed from the project list');
    }
  }

  bus.on('settings', onSettings);

  /** Stops every project PM and its timers, and detaches from the settings. Called when the backend closes. */
  function shutdown() {
    bus.off('settings', onSettings);
    for (const project of [...entries.keys()]) drop(project, 'the backend stops');
    tokens.clear();
  }

  return { roleOf, listed, list, status, wake, sleep, get, pmFor, report, setState, getState, transcript, ask, shutdown };
}

module.exports = { create, folderName };
