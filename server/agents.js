'use strict';
// Agents: starts and tracks headed agents (interactive claude or agy in tmux) and headless agents (claude -p, agy -p or codex exec jobs).
// Also reads and answers the menus a headed agent shows (choice, choose, cancelChoice; the parsing is in agent-choice.js).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const store = require('./store');
const { parseChoice } = require('./agent-choice');
const { cleanEffort, effortFor, isOpencode, isAgy, isCodex, isMuse, isClaude2, cliModel, claudeEnvFor } = require('./effort');
const { claude2SignedIn } = require('./config');
const codex = require('./agent-codex');
const museRun = require('./agent-muse');
const carrier = require('./carrier');
const chatOwner = require('./chat-owner');
const { ownerName } = require('./local');
const permissions = require('./permissions');
const { clockText, UNKNOWN_RESET_MS } = require('./pm-failover');
const usageLimits = require('./usage-limits');
const { ACCEPTED_PM_MODELS } = require('./settings');

const ID_RE = /^a-[0-9a-f]{6}$/;
const AGY_PREFIX = 'agy/';
const agyModel = (model) => String(model || '').slice(AGY_PREFIX.length);
// The PM's one-time owner chats (deploy/agent-chat-overrides.json, copied into the data folder) and the name it has once used.
const OVERRIDES_FILE = 'agent-chat-overrides.json';
const OVERRIDES_APPLIED_FILE = 'agent-chat-overrides.applied.json';
const TICK_MS = 500;
const SCREEN_POLL_EVERY = 2; // ticks: headed agy idle prompts and usage-limit menus are checked every 1 s
const AGY_IDLE_POLLS = 2; // consecutive idle polls required before declaring a headed agy turn finished
const RECONCILE_EVERY = 10; // ticks: headed agents are checked every 5 s
const MAX_TEXT = 4000;
// The most of an agent's task and last message the control websocket's snapshot carries (snapshotCopy). The full text is
// GET /api/agents/:id.
const SNAPSHOT_TEXT_MAX = 600;
const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'Notification', 'SessionEnd'];
// How long a headed Codex agent's message sits before Enter: Codex reads text and Enter that come together as a paste.
const CODEX_ENTER_DELAY_MS = 1000;
// The longest "Codex wants to run: <command>" attention text.
const CODEX_ATTENTION_MAX = 300;
// Claude asks once per new folder whether to trust it. The question is answered by this file, see watchTrust().
const TRUST_QUESTION = /Yes,? .*trust/i;
const TRUST_YES = 'Yes, I trust this folder';
const TRUST_WATCH_MS = 10000;
const TRUST_POLL_MS = 500;
const TRUST_ATTENTION = "Claude is asking whether to trust this folder. Answer it in the agent's tab.";
const CHOICE_LINES = 60; // screen lines read for a menu
const CHOICE_MOVE_MS = 150; // wait after moving the highlight, before checking where it landed
const CHOICE_AFTER_MS = 300; // wait after Enter or Escape, before reading the screen again
// A headed agent's /effort is confirmed by the line Claude prints on its screen (see setEffort): read every 250 ms, for 6 s.
const EFFORT_SHOWN_RE = /Set effort level to (\w+)/;
const EFFORT_POLL_MS = 250;
const EFFORT_WAIT_MS = 6000;

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// Cuts text to the size the clients get.
function clip(text) {
  return String(text || '').slice(0, MAX_TEXT);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// argv pieces for a task: nothing when empty, and after `--` when it starts with a dash.
function positional(task) {
  if (!task) return [];
  return task.startsWith('-') ? ['--', task] : [task];
}

// True when a process id is alive (EPERM means alive but not ours).
function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// The trimmed, non-empty text blocks of one assistant message.
function textBlocks(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim())
    .map((b) => b.text.trim());
}

// The last assistant text in a Claude transcript file (JSON lines). Empty when there is none.
function lastAssistantText(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return '';
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch (e) {
    return '';
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch (e) {
      continue;
    }
    if (entry && entry.type === 'assistant') {
      const texts = textBlocks(entry.message);
      if (texts.length) return texts.join('\n');
    }
  }
  return '';
}

// The narrow token a headed Codex agent gets instead of a real Anvil token: HMAC-SHA256 of 'anvil-hook:<agent id>' keyed with the
// backend token. Nothing is stored, so it is the same after a restart. The backend accepts it only on POST /hook for that agent.
function hookTokenFor(secret, agentId) {
  return crypto.createHmac('sha256', String(secret)).update(`anvil-hook:${agentId}`).digest('hex');
}

// Creates the agents module. Needs ctx.config, ctx.bus, ctx.settings, ctx.projects and ctx.tmux.
function create(ctx) {
  const { config, bus } = ctx;
  const log = (msg) => ctx.log(msg);
  const file = path.join(config.home, 'agents.json');
  const limitsFile = path.join(config.home, 'carrier-limits.json');
  const queueFile = path.join(config.home, 'carrier-queue.json');
  const settingsFile = path.join(config.home, 'agent-settings.json');
  const saved = store.readJson(file, { agents: [], made: {} });
  const agents = new Map();
  for (const a of saved.agents || []) agents.set(a.id, a);
  const made = saved.made || {}; // project path -> how many agents were ever made there
  const children = new Map(); // id -> ChildProcess started by this backend process
  const tails = new Map(); // id -> read position in stream.jsonl
  const sessionSeen = new Set(); // ids whose SessionStart hook arrived for the current launch
  const agyTurns = new Map(); // headed agy id -> { baseline, seenChange, idlePolls }
  const closingLimitMenu = new Set(); // headed agent ids currently dismissing a usage-limit menu
  const nowMs = () => (typeof ctx.now === 'function' ? ctx.now() : Date.now());
  const carrierLimits = new Map(); // carrier -> { carrier, since, resetAt, resetEstimated, reason, agentId }
  try {
    const savedLimits = store.readJson(limitsFile, { limits: {} });
    for (const [c, lim] of Object.entries((savedLimits && savedLimits.limits) || {})) {
      if (lim && Number.isFinite(lim.resetAt) && lim.resetAt > nowMs()) carrierLimits.set(c, lim);
    }
  } catch { /* start with empty limits on unreadable file */ }
  // Persistent FIFO queue for send_to_agent and start_agent calls that arrive while a carrier is at its cap.
  let carrierQueue = [];
  let drainingQueue = false;
  try {
    const savedQueue = store.readJson(queueFile, { items: [] });
    if (savedQueue && Array.isArray(savedQueue.items)) {
      carrierQueue = savedQueue.items.filter((q) => q && typeof q.id === 'string' && (q.kind === 'send' || q.kind === 'start') && typeof q.carrier === 'string');
    }
  } catch { /* start with empty queue on unreadable file */ }
  let timer = null;
  let ticks = 0;
  let busy = false;

  // Hook settings handed to every claude we start, so its hook events reach the backend.
  const hooks = {};
  for (const ev of HOOK_EVENTS) {
    hooks[ev] = [{ hooks: [{ type: 'command', command: `${path.join(config.repoDir, 'bin', 'anvil-hook')} ${ev}` }] }];
  }
  store.writeJson(settingsFile, { hooks });

  const now = () => new Date().toISOString();
  const agentDir = (id) => path.join(config.home, 'agents', id);
  const streamFile = (id) => path.join(agentDir(id), 'stream.jsonl');
  const stderrFile = (id) => path.join(agentDir(id), 'stderr.log');
  const agySettingsFile = (id) => path.join(agentDir(id), 'agy-settings.json');
  const agyBin = () => config.agyBin || 'agy';
  const codexBin = () => config.codexBin || 'codex';
  const museBin = () => config.museBin || 'muse';

  // Per-agent Antigravity CLI settings: accept-edits with isolated non-interactive permissions for the worker's repo
  // and MCP tools denied. Passed via --settings so global agy settings are never mutated.
  function writeAgySettings(agent) {
    const file = agySettingsFile(agent.id);
    store.writeJson(file, {
      agentMode: 'accept-edits',
      toolPermission: 'always-proceed',
      artifactReviewPolicy: 'always-proceed',
      allowNonWorkspaceAccess: false,
      trustedWorkspaces: [agent.projectPath],
      showFeedbackSurvey: false,
      notifications: false,
      permissions: {
        deny: ['call_mcp_tool', 'list_resources', 'read_resource'],
      },
    });
    return file;
  }

  function save() {
    store.writeJson(file, { agents: [...agents.values()], made });
  }

  function saveLimits() {
    try {
      store.writeJson(limitsFile, { limits: Object.fromEntries(carrierLimits) });
    } catch { /* best effort */ }
  }

  function allLimitedCarriers() {
    const quiet = (fn) => {
      try { return fn(); } catch { return null; }
    };
    const nowT = nowMs();
    const out = carrier.limitedCarriers(
      quiet(() => (ctx.pm && ctx.pm.failoverState ? ctx.pm.failoverState() : null)),
      quiet(() => (ctx.usage && ctx.usage.snapshot ? ctx.usage.snapshot() : null)),
      nowT,
    );
    for (const [c, lim] of carrierLimits) {
      if (lim && Number.isFinite(lim.resetAt) && lim.resetAt > nowT) out.add(c);
    }
    return out;
  }

  function maxPerCarrierSetting() {
    const s = ctx.settings && typeof ctx.settings.get === 'function' ? ctx.settings.get() : null;
    return (s && s.agents && s.agents.maxPerCarrier) || usageLimits.DEFAULT_MAX_PER_CARRIER;
  }

  function approvedFallbackSetting() {
    const s = ctx.settings && typeof ctx.settings.get === 'function' ? ctx.settings.get() : null;
    return (s && s.agents && Array.isArray(s.agents.approvedFallbackModels)) ? s.agents.approvedFallbackModels : [];
  }

  // A copy of an agent for the clients. chatTitle is the name of its owner chat ("PM tab" for the PM tab, and for a chat
  // that is gone); chatConfirmed is false for an owner the migration only guessed (chat-owner.js confirmed).
  // The project PM pilot now (chat-owner.js pilotFrom): a project PM's chat is a real chat only while its pilot is on.
  const pilotNow = () => chatOwner.pilotFrom(ctx.settings.get());
  // pilot is passed in, so a list of many agents reads the settings once, not once per agent.
  const copyOf = (a, pilot) => ({
    ...a,
    chatTitle: chatOwner.chatTitle(a.chat, ctx.docs, pilot) || chatOwner.PM_TAB,
    chatConfirmed: chatOwner.confirmed(a.chatSource),
  });
  const clone = (a) => copyOf(a, pilotNow());

  // The fingerprint stays here. Only the short id goes to the renderer, so it can distinguish clipped prompts.
  const pendingAttention = new WeakMap();
  let nextAttentionId = 0;

  function saveUpdate(a) {
    if (a.status !== 'attention') pendingAttention.delete(a);
    a.updatedAt = now();
    save();
    return clone(a);
  }

  function emitUpdate(a) {
    bus.emit('agent.update', saveUpdate(a));
  }

  function emitEvent(kind, a, text, onAccepted) {
    bus.emit('agent.event', { kind, agent: clone(a), text: clip(text) }, onAccepted);
  }

  // A retry of the same pending prompt keeps its display id, but supersedes the previous delivery attempt.
  function emitAttention(a, text, original = text) {
    const fingerprint = crypto.createHash('sha256').update(original).digest('hex');
    const previous = pendingAttention.get(a);
    const id = previous?.fingerprint === fingerprint && a.attention === text ? previous.id : ++nextAttentionId;
    const request = { fingerprint, id };
    pendingAttention.set(a, request);
    a.status = 'attention';
    a.attention = text;
    const update = saveUpdate(a);
    update.attentionId = id;
    update.pmNotified = false;
    try {
      emitEvent('attention', a, text, () => {
        update.pmNotified = true;
        // A local PM can accept while waking. On failure refresh from the live agent, never an old copy.
        return () => {
          if (pendingAttention.get(a) !== request || a.status !== 'attention') return;
          bus.emit('agent.update', { ...clone(a), attentionId: id, pmNotified: false });
        };
      });
    } finally {
      bus.emit('agent.update', update);
    }
  }

  const hookToken = (id) => hookTokenFor(config.token, id);

  // The id of the agent whose hook token is `given`, or null. Every agent is compared (constant time, equal-length buffers).
  function hookAgentFor(given) {
    if (typeof given !== 'string' || given === '') return null;
    const want = Buffer.from(given);
    let found = null;
    for (const id of agents.keys()) {
      const have = Buffer.from(hookToken(id));
      if (have.length === want.length && crypto.timingSafeEqual(have, want)) found = id;
    }
    return found;
  }

  // Env vars every claude agent gets, so its hooks and tools can reach the backend.
  function agentEnv(id) {
    return { ANVIL_AGENT_ID: id, ANVIL_URL: config.url, ANVIL_TOKEN: config.token };
  }

  // Env for a headless worker run. An agy worker gets no Anvil token/URL/home and sets ANVIL_NO_MCP=1 so
  // bin/anvil-mcp-agy.js exits before loading the PM's Anvil MCP server.
  function headlessEnv(agent) {
    if (isCodex(agent.model)) return codex.codexEnv(config); // codex: PATH, HOME, CODEX_HOME, LANG only
    if (isMuse(agent.model)) return museRun.museEnv(); // muse: PATH, HOME, LANG, TMPDIR (outside any project)
    if (!isAgy(agent.model)) return claudeEnvFor(agent.model, { ...config.env, ...agentEnv(agent.id) }, config.claude2Dir);
    const env = { ...config.env };
    delete env.ANVIL_TOKEN;
    delete env.ANVIL_URL;
    delete env.ANVIL_HOME;
    return { ...env, ANVIL_AGENT_ID: agent.id, ANVIL_NO_MCP: '1' };
  }

  // Env vars set on a headed tmux session. For agy, clears any inherited Anvil credentials and disables Anvil MCP.
  function headedEnv(agent) {
    if (isCodex(agent.model)) return codex.codexHeadedEnv(config, agent.id, hookToken(agent.id)); // never a real token
    if (!isAgy(agent.model)) return claudeEnvFor(agent.model, agentEnv(agent.id), config.claude2Dir);
    return { ANVIL_AGENT_ID: agent.id, ANVIL_NO_MCP: '1', ANVIL_TOKEN: '', ANVIL_URL: '' };
  }

  // Last part of a headless agent's stderr log.
  function stderrTail(id) {
    try {
      return fs.readFileSync(stderrFile(id), 'utf8').slice(-MAX_TEXT).trim();
    } catch (e) {
      return '';
    }
  }

  function fileSize(f) {
    try {
      return fs.statSync(f).size;
    } catch (e) {
      return 0;
    }
  }

  function newTail(offset) {
    return { offset, buf: '', decoder: new StringDecoder('utf8'), agyStep: null, agyText: '', codexFinal: false, codexError: '' };
  }

  // A headless agent is alive if this process started it and it has not exited, or else if its pid answers.
  function isAlive(a) {
    const child = children.get(a.id);
    if (child) return child.exitCode === null && child.signalCode === null;
    return pidAlive(a.pid);
  }

  function find(idOrName) {
    const key = String(idOrName || '');
    if (agents.has(key)) return agents.get(key);
    const lower = key.toLowerCase();
    for (const a of agents.values()) {
      if (a.name.toLowerCase() === lower) return a;
    }
    return null;
  }

  // The live agent object for an id or name. Throws when there is none.
  function must(idOrName) {
    const a = find(idOrName);
    if (!a) throw fail(400, `unknown agent: ${idOrName}`);
    return a;
  }

  function nameTaken(name) {
    const lower = name.toLowerCase();
    for (const a of agents.values()) {
      if (a.name.toLowerCase() === lower) return true;
    }
    return false;
  }

  // A name the caller chose, or the next default `<project>-<n>` that is free.
  function pickName(project, custom) {
    if (custom !== undefined && custom !== null && String(custom).trim() !== '') {
      const name = String(custom).trim();
      if (name.length > 60) throw fail(400, 'name is too long');
      if (nameTaken(name)) throw fail(400, `name already used: ${name}`);
      return name;
    }
    let n = (made[project.path] || 0) + 1;
    while (nameTaken(`${project.name}-${n}`)) n++;
    return `${project.name}-${n}`;
  }

  function newId() {
    let id;
    do {
      id = `a-${crypto.randomBytes(3).toString('hex')}`;
    } while (agents.has(id));
    return id;
  }

  // The --effort flag for an agent, or nothing. An agent saved before efforts existed has none, so its effort is worked out
  // here from its model (a Fable agent still runs at low).
  function effortArgs(agent) {
    const effort = agent.effort || effortFor(agent.model, null);
    return effort ? ['--effort', effort] : [];
  }

  // The permission flags for a claude worker from the switches (server/permissions.js). Headless runs also get their permission
  // mode (auto as before, default under startAgents ask-edits). Nothing is added when every switch is on.
  function claudeFlags(headless) {
    return permissions.workerClaudeFlags(permissions.of(ctx.settings), { headless });
  }

  // Argv after the program for a headless claude run. `extra` adds --resume and the task.
  function headlessArgs(agent, extra) {
    return ['-p', '--output-format', 'stream-json', '--verbose', '--model', cliModel(agent.model), ...effortArgs(agent),
      '--settings', settingsFile, ...claudeFlags(true), ...extra];
  }

  // Argv after the program for a headless agy run: -p takes the prompt as its value, --output-format stream-json streams
  // NDJSON events, --mode accept-edits and --settings configure isolated worker permissions, and --conversation resumes.
  function agyHeadlessArgs(agent, prompt, conversationId = null) {
    const args = [
      '-p', prompt,
      '--output-format', 'stream-json',
      '--model', agyModel(agent.model),
      '--mode', 'accept-edits',
      '--settings', writeAgySettings(agent),
    ];
    if (conversationId) args.push('--conversation', conversationId);
    return args;
  }

  // Starts one headless run (claude or agy) for an agent. Output goes to the stream file, stderr to stderr.log.
  // Stdin is closed on purpose: claude -p waits for stdin otherwise.
  function spawnRun(a, argv, offset) {
    const agy = isAgy(a.model);
    const runName = isCodex(a.model) ? 'codex' : isMuse(a.model) ? 'muse' : agy ? 'agy' : 'claude';
    fs.mkdirSync(agentDir(a.id), { recursive: true });
    const out = fs.openSync(streamFile(a.id), 'a');
    const err = fs.openSync(stderrFile(a.id), 'a');
    let child;
    try {
      child = spawn(isCodex(a.model) ? codexBin() : isMuse(a.model) ? museBin() : agy ? agyBin() : config.claudeBin, argv, {
        cwd: a.projectPath,
        env: headlessEnv(a),
        detached: true,
        stdio: ['ignore', out, err],
      });
    } finally {
      fs.closeSync(out);
      fs.closeSync(err);
    }
    child.on('error', (e) => {
      children.delete(a.id);
      tails.delete(a.id);
      if (a.status === 'working') failRun(a, `could not run ${runName}: ${e.message}`);
    });
    child.on('exit', (code) => {
      children.delete(a.id);
      a.exitCode = code;
    });
    child.unref();
    children.set(a.id, child);
    a.pid = child.pid || null;
    a.status = 'working';
    a.attention = '';
    tails.set(a.id, newTail(offset));
    emitUpdate(a);
  }

  // Marks a headless run as failed and tells the clients.
  function failRun(a, text, opts = {}) {
    const lim = usageLimits.detectLimit(text, nowMs(), { payload: opts.payload });
    if (lim) {
      handleCarrierLimit(a, lim, { rawText: text }).catch((e) => log(`limit pause failed: ${e.message}`));
      return;
    }
    a.status = 'error';
    a.attention = '';
    a.lastMessage = clip(text);
    emitUpdate(a);
    emitEvent('error', a, text);
  }

  // Safely closes a usage-limit menu on a headed agent's screen without EVER choosing upgrade, credits, or billing options.
  // Always presses Escape first; only if the menu stays open AND has an explicitly safe dismiss/wait option does it select it.
  async function closeLimitMenu(a, session) {
    if (!session || closingLimitMenu.has(a.id)) return { closed: false, method: 'skipped' };
    closingLimitMenu.add(a.id);
    try {
      const firstScreen = await ctx.tmux.capture(session, CHOICE_LINES).catch(() => '');
      const firstMenu = parseChoice(firstScreen);
      if (!usageLimits.isLimitMenu(firstMenu, firstScreen)) return { closed: true, method: 'none' };

      // Try Escape first — closes menus without selecting any option.
      await ctx.tmux.sendKeys(session, 'Escape').catch(() => {});
      await sleep(CHOICE_AFTER_MS);
      const afterEsc = await ctx.tmux.capture(session, CHOICE_LINES).catch(() => '');
      const stillMenu = parseChoice(afterEsc);
      if (!usageLimits.isLimitMenu(stillMenu, afterEsc)) {
        log(`agent ${a.name}: closed usage-limit menu with Escape`);
        return { closed: true, method: 'escape' };
      }

      // Only if Escape left the menu up, look for an explicitly safe dismiss/wait option (never upgrade/credits).
      const safe = usageLimits.safeDismissOption(stillMenu);
      if (!safe || usageLimits.isForbiddenLimitOption(safe.label)) {
        await ctx.tmux.sendKeys(session, 'Escape').catch(() => {});
        log(`agent ${a.name}: usage-limit menu had no safe dismiss option; sent Escape only (never upgrade/credits)`);
        return { closed: false, method: 'escape-only' };
      }
      const steps = safe.n - stillMenu.selected;
      if (steps) await ctx.tmux.sendKeys(session, ...Array(Math.abs(steps)).fill(steps > 0 ? 'Down' : 'Up'));
      await sleep(CHOICE_MOVE_MS);
      const movedScreen = await ctx.tmux.capture(session, CHOICE_LINES).catch(() => '');
      const moved = parseChoice(movedScreen);
      const picked = moved && moved.options.find((o) => o.n === moved.selected);
      if (moved && moved.selected === safe.n && picked && !usageLimits.isForbiddenLimitOption(picked.label)) {
        await ctx.tmux.sendKeys(session, 'Enter');
        log(`agent ${a.name}: closed usage-limit menu with safe option "${picked.label}"`);
        await sleep(CHOICE_AFTER_MS);
        return { closed: true, method: 'safe-option', label: picked.label };
      }
      await ctx.tmux.sendKeys(session, 'Escape').catch(() => {});
      return { closed: false, method: 'escape-fallback' };
    } finally {
      closingLimitMenu.delete(a.id);
    }
  }

  // Kills a headless child process cleanly without emitting an error event (used when pausing jobs on a limited carrier).
  function killHeadlessQuiet(a) {
    if (a.pid && isAlive(a)) {
      try { process.kill(-a.pid, 'SIGTERM'); } catch {
        try { process.kill(a.pid, 'SIGTERM'); } catch { /* already gone */ }
      }
    }
    tails.delete(a.id);
  }

  // Records a carrier usage limit, safely closes any limit menu, pauses active jobs on that carrier, and immediately resumes
  // on an owner-approved fallback model if one is configured in settings.agents.approvedFallbackModels.
  async function handleCarrierLimit(sourceAgent, limitInfo, opts = {}) {
    const c = carrier.carrierOf(sourceAgent.model);
    const nowT = nowMs();
    const resetAt = Number.isFinite(limitInfo.resetAt) && limitInfo.resetAt > nowT ? limitInfo.resetAt : nowT + UNKNOWN_RESET_MS;
    const reason = String(limitInfo.reason || 'usage limit reached');
    carrierLimits.set(c, {
      carrier: c,
      since: nowT,
      resetAt,
      resetEstimated: !!limitInfo.resetEstimated,
      reason,
      agentId: sourceAgent.id,
    });
    saveLimits();

    // Pause the triggering agent plus any other currently working non-shell jobs on the same carrier.
    const toPause = [sourceAgent];
    for (const other of agents.values()) {
      if (other.id === sourceAgent.id || other.shell) continue;
      if (carrier.carrierOf(other.model) !== c) continue;
      if (other.status === 'working' || other.status === 'starting') toPause.push(other);
    }

    const pausedIds = [];
    for (const target of toPause) {
      if (target.mode === 'headed' && target.tmuxSession && (await ctx.tmux.hasSession(target.tmuxSession).catch(() => false))) {
        await closeLimitMenu(target, target.tmuxSession);
      } else if (target.mode === 'headless' && target !== sourceAgent) {
        killHeadlessQuiet(target);
      }
      agyTurns.delete(target.id);
      target.status = 'paused';
      target.pausedReason = 'usage-limit';
      target.pausedCarrier = c;
      target.resumeAt = resetAt;
      target.pausedPrompt = target.pausedPrompt || (target === sourceAgent && opts.prompt ? opts.prompt : target.task);
      target.attention = '';
      if (target === sourceAgent && opts.rawText) target.lastMessage = clip(opts.rawText);
      else if (!target.lastMessage) target.lastMessage = clip(reason);
      emitUpdate(target);
      pausedIds.push(target.id);
    }

    const label = carrier.CARRIER_LABEL[c] || c;
    const resetStr = clockText(resetAt);
    bus.emit('carrier.limit', { carrier: c, resetAt, resetEstimated: !!limitInfo.resetEstimated, reason, pausedIds });
    emitEvent(
      'paused',
      sourceAgent,
      `${label} hit a usage limit (${reason}). Paused ${pausedIds.length} ${pausedIds.length === 1 ? 'job' : 'jobs'} until ${resetStr}.`,
    );

    // If the owner has explicitly approved fallback models, try resuming each paused job on an approved non-limited model.
    const approved = approvedFallbackSetting();
    if (approved.length) {
      const limitedSet = allLimitedCarriers();
      const caps = maxPerCarrierSetting();
      for (const target of toPause) {
        const fb = usageLimits.pickApprovedFallback(c, approved, limitedSet, [...agents.values()], caps, target.id);
        if (!fb) break;
        try {
          await resumeAgent(target, { model: fb, reason: 'approved-fallback' });
        } catch (e) {
          log(`agent ${target.name}: approved fallback resume to ${fb} failed: ${e.message}`);
        }
      }
    }
  }

  // Resumes a paused agent (at reset time, or immediately on an owner-approved/explicit model).
  async function resumeAgent(a, opts = {}) {
    if (a.status !== 'paused') throw fail(400, `agent ${a.name} is not paused (status: ${a.status})`);
    const nextModel = opts.model ? String(opts.model) : a.model;
    if (opts.model) {
      if (!ACCEPTED_PM_MODELS.includes(nextModel)) throw fail(400, `unknown model: ${nextModel}`);
      if (isAgy(nextModel) && !agyModel(nextModel)) throw fail(400, 'agy model name is empty');
      if (isCodex(nextModel)) codex.checkModel(nextModel);
      if (isMuse(nextModel)) {
        if (a.mode === 'headed') throw fail(400, 'Muse agents run headless for now');
        museRun.checkModel(nextModel);
      }
      if (isClaude2(nextModel) && !claude2SignedIn(config.claude2Dir)) throw fail(400, 'Claude 2 is not signed in yet');
    }

    const nextCarrier = carrier.carrierOf(nextModel);
    const capCheck = usageLimits.checkCarrierCap(nextCarrier, [...agents.values()], maxPerCarrierSetting(), a.id);
    if (capCheck.capped) throw fail(429, capCheck.message);

    const prevModel = a.model;
    const switchedCarrier = carrier.carrierOf(prevModel) !== nextCarrier;
    if (opts.model && nextModel !== prevModel) {
      a.resumedFromModel = prevModel;
      a.model = nextModel;
      a.effort = effortFor(nextModel, cleanEffort(opts.effort !== undefined ? opts.effort : null, nextModel));
      if (switchedCarrier) a.sessionId = isMuse(nextModel) ? museRun.newSessionId() : null;
    }

    const basePrompt = a.pausedPrompt || a.task || 'Continue where you left off.';
    const prompt = switchedCarrier
      ? `Continuing task paused by a usage limit on ${prevModel}. Original task:\n${basePrompt}`
      : (a.sessionId ? 'The usage limit has reset. Please continue where you left off.' : basePrompt);

    a.pausedReason = null;
    a.pausedCarrier = null;
    a.resumeAt = null;
    a.pausedPrompt = null;
    a.attention = '';

    if (a.mode === 'headless') {
      const argv = isMuse(a.model)
        ? museRun.museArgs({ model: a.model, effort: a.effort, sessionId: a.sessionId, prompt, perms: permissions.of(ctx.settings) })
        : isCodex(a.model)
          ? codex.codexArgs(a, prompt, a.sessionId, permissions.of(ctx.settings))
          : isAgy(a.model)
            ? agyHeadlessArgs(a, prompt, a.sessionId)
            : [...headlessArgs(a, a.sessionId ? ['--resume', a.sessionId] : []), ...positional(prompt)];
      spawnRun(a, argv, fileSize(streamFile(a.id)));
    } else {
      const live = !switchedCarrier && a.tmuxSession && (await ctx.tmux.hasSession(a.tmuxSession).catch(() => false));
      if (live) {
        a.status = 'working';
        emitUpdate(a);
        if (isAgy(a.model)) {
          const baseline = await ctx.tmux.capture(a.tmuxSession, 80).catch(() => null);
          agyTurns.set(a.id, { baseline, seenChange: false, idlePolls: 0 });
        }
        await ctx.tmux.sendText(a.tmuxSession, prompt, isCodex(a.model) ? { enterDelayMs: CODEX_ENTER_DELAY_MS } : undefined);
      } else {
        if (a.tmuxSession) await ctx.tmux.kill(a.tmuxSession).catch(() => {});
        a.status = 'starting';
        await startHeaded(a, a.model, prompt);
      }
    }
    const via = opts.model && nextModel !== prevModel ? ` on ${nextModel}` : '';
    emitEvent('resumed', a, `Resumed ${a.name}${via}.`);
    return clone(a);
  }

  // Resumes one paused agent by id/name, optionally on an owner-approved model.
  async function resume(idOrName, opts = {}) {
    return resumeAgent(must(idOrName), opts);
  }

  // Clears a carrier's limit and resumes all paused agents on that carrier (optionally on an explicit model).
  async function resumeCarrier(carrierName, opts = {}) {
    const c = String(carrierName || '').trim();
    if (!usageLimits.KNOWN_CARRIERS.includes(c)) throw fail(400, `unknown carrier: ${c}`);
    carrierLimits.delete(c);
    saveLimits();
    const paused = [...agents.values()].filter((a) => a.status === 'paused' && a.pausedCarrier === c);
    const resumed = [];
    const stillPaused = [];
    for (const a of paused) {
      try {
        resumed.push(await resumeAgent(a, opts));
      } catch (e) {
        stillPaused.push({ id: a.id, name: a.name, reason: e.message });
      }
    }
    return { carrier: c, resumed, stillPaused };
  }

  function saveQueue() {
    store.writeJson(queueFile, { items: carrierQueue });
    bus.emit('agents.queue', queueSnapshot());
  }

  function queueSnapshot() {
    const perCarrier = {};
    return carrierQueue.map((item) => {
      const ahead = perCarrier[item.carrier] || 0;
      perCarrier[item.carrier] = ahead + 1;
      return {
        id: item.id,
        kind: item.kind,
        carrier: item.carrier,
        ahead,
        agentId: item.agentId || null,
        agentName: item.agentName || null,
        projectName: item.projectName || item.project || null,
        name: item.name || null,
        mode: item.mode || null,
        model: item.model || null,
        preview: clip(item.kind === 'send' ? item.text : item.task, 140),
        createdAt: item.createdAt,
      };
    });
  }

  function newQueueId() {
    let id;
    do {
      id = `cq-${crypto.randomBytes(4).toString('hex')}`;
    } while (carrierQueue.some((q) => q.id === id));
    return id;
  }

  function enqueueItem(item) {
    const ahead = carrierQueue.filter((q) => q.carrier === item.carrier).length;
    carrierQueue.push(item);
    saveQueue();
    log(`carrier ${item.carrier}: queued ${item.kind} ${item.id} (${ahead} ahead)`);
    return ahead;
  }

  function cancelQueued(id) {
    const idx = carrierQueue.findIndex((q) => q.id === id);
    if (idx < 0) throw fail(404, `no queued item "${id}"`);
    const [removed] = carrierQueue.splice(idx, 1);
    saveQueue();
    log(`carrier ${removed.carrier}: cancelled queued ${removed.kind} ${removed.id}`);
    return { ok: true, cancelled: removed.id, queue: queueSnapshot() };
  }

  // Drains queued starts and messages oldest-first whenever a carrier has a free slot.
  async function drainCarrierQueue() {
    if (drainingQueue || carrierQueue.length === 0) return;
    drainingQueue = true;
    try {
      let progressed = true;
      while (progressed && carrierQueue.length > 0) {
        progressed = false;
        const caps = maxPerCarrierSetting();
        const nowT = nowMs();
        for (let i = 0; i < carrierQueue.length; i += 1) {
          const item = carrierQueue[i];
          const lim = carrierLimits.get(item.carrier);
          if (lim && Number.isFinite(lim.resetAt) && lim.resetAt > nowT) continue;
          const excludeId = item.kind === 'send' ? item.agentId : null;
          const capCheck = usageLimits.checkCarrierCap(item.carrier, [...agents.values()], caps, excludeId);
          if (capCheck.capped) continue;

          // Pull item out before dispatching so a slow start never dispatches it twice.
          carrierQueue.splice(i, 1);
          saveQueue();
          progressed = true;

          if (item.kind === 'send') {
            const target = agents.get(item.agentId);
            if (!target || target.status === 'stopped') {
              log(`carrier ${item.carrier}: dropped queued send ${item.id} (agent gone or stopped)`);
              break;
            }
            try {
              await send(item.agentId, item.text, { _fromQueue: true });
              log(`carrier ${item.carrier}: dispatched queued send ${item.id} to ${target.name}`);
            } catch (e) {
              log(`carrier ${item.carrier}: queued send ${item.id} to ${target.name} failed: ${e.message}`);
            }
          } else if (item.kind === 'start') {
            try {
              const started = await start({ ...(item.opts || {}), _fromQueue: true });
              log(`carrier ${item.carrier}: dispatched queued start ${item.id} as ${started.name} [${started.id}]`);
            } catch (e) {
              log(`carrier ${item.carrier}: queued start ${item.id} failed: ${e.message}`);
            }
          }
          break;
        }
      }
    } finally {
      drainingQueue = false;
    }
  }

  // Current carrier limits, running counts vs caps, paused agents, and queued starts/messages.
  function carrierLimitsStatus() {
    const nowT = nowMs();
    const limits = {};
    for (const [c, lim] of carrierLimits) {
      if (lim && Number.isFinite(lim.resetAt) && lim.resetAt > nowT) limits[c] = { ...lim };
    }
    const list = [...agents.values()];
    const counts = usageLimits.countRunningByCarrier(list);
    const caps = { ...usageLimits.DEFAULT_MAX_PER_CARRIER, ...maxPerCarrierSetting() };
    const paused = list
      .filter((a) => a.status === 'paused')
      .map((a) => ({ id: a.id, name: a.name, model: a.model, carrier: a.pausedCarrier, resumeAt: a.resumeAt, reason: a.pausedReason }));
    return { limits, counts, caps, paused, queue: queueSnapshot(), approvedFallbackModels: approvedFallbackSetting() };
  }

  // Checks if any carrier's usage limit has reached its reset time, resumes paused jobs, and drains any queued work.
  async function tickLimits() {
    const nowT = nowMs();
    let changed = false;
    for (const [c, lim] of [...carrierLimits]) {
      if (lim && Number.isFinite(lim.resetAt) && nowT >= lim.resetAt) {
        carrierLimits.delete(c);
        changed = true;
        log(`carrier ${c}: usage limit reset reached; resuming paused jobs`);
      }
    }
    if (changed) saveLimits();
    for (const a of [...agents.values()]) {
      if (a.status !== 'paused' || a.pausedReason !== 'usage-limit') continue;
      if (a.pausedCarrier && carrierLimits.has(a.pausedCarrier)) continue;
      if (Number.isFinite(a.resumeAt) && nowT < a.resumeAt) continue;
      try {
        await resumeAgent(a, { reason: 'reset' });
      } catch (e) {
        if (e.status !== 429) log(`agent ${a.name}: auto-resume failed: ${e.message}`);
      }
    }
    await drainCarrierQueue();
  }

  // Records a completed headless agy worker turn's token/turn usage into the local usage tracker.
  function recordAgyTurn(a, data) {
    if (!isAgy(a.model) || !ctx.usage || typeof ctx.usage.recordAgyTurn !== 'function') return;
    try {
      ctx.usage.recordAgyTurn({ model: a.model, source: 'agent', ...data });
    } catch (e) {
      log(`agent ${a.name}: agy usage record failed: ${e.message}`);
    }
  }

  // Checks a failed headless agy worker run for a 429 quota reset time and records it if found.
  function recordAgyError(a, data) {
    if (!isAgy(a.model) || !ctx.usage || typeof ctx.usage.recordAgyError !== 'function') return;
    try {
      ctx.usage.recordAgyError({ model: a.model, source: 'agent', ...data });
    } catch (e) {
      log(`agent ${a.name}: agy quota record failed: ${e.message}`);
    }
  }

  // Applies one codex event: the thread id, the latest final answer (else the latest message), and the end of the run.
  // Returns true when the run's end has been seen.
  function applyCodexEvent(a, ev) {
    const e = codex.readEvent(ev);
    const t = tails.get(a.id);
    if (!e) return false;
    if (e.kind === 'thread') {
      a.sessionId = e.id;
      emitUpdate(a);
    } else if (e.kind === 'message') {
      if (t && t.codexFinal && !e.final) return false;
      if (t && e.final) t.codexFinal = true;
      a.lastMessage = clip(e.text);
      emitUpdate(a);
    } else if (e.kind === 'error') {
      if (t) t.codexError = e.text; // may only be "reconnecting": the end comes from turn.failed or the exit
    } else {
      if (a.status !== 'working') return true; // stopped meanwhile: ignore the late end
      if (e.kind === 'failed') {
        failRun(a, codex.failText(e.text || (t && t.codexError)));
      } else {
        a.status = 'done';
        a.attention = '';
        emitUpdate(a);
        emitEvent('finished', a, a.lastMessage);
      }
    }
    return e.kind === 'done' || e.kind === 'failed';
  }

  // Applies one Muse event: the answer so far (its text pieces), and the end of the run. Returns true when the run's end has been seen.
  function applyMuseEvent(a, ev) {
    const e = museRun.readEvent(ev);
    const t = tails.get(a.id);
    if (!e) return false;
    if (e.kind === 'text') {
      if (t) t.museText = (t.museText || '') + e.text;
      a.lastMessage = clip(t && t.museText ? t.museText : a.lastMessage);
      return false;
    }
    if (a.status !== 'working') return true; // stopped meanwhile: ignore the late end
    if (e.kind === 'failed') {
      failRun(a, museRun.failText(e.text));
    } else {
      a.lastMessage = clip(e.text || (t && t.museText) || a.lastMessage);
      a.status = 'done';
      a.attention = '';
      emitUpdate(a);
      emitEvent('finished', a, a.lastMessage);
    }
    return true;
  }

  // Applies one line of stream-json (claude `type` events or agy `event` events). Returns true when the run's result has been seen.
  function applyLine(a, line) {
    if (!line.trim()) return false;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch (e) {
      return false;
    }
    if (!ev || typeof ev !== 'object') return false;
    if (isCodex(a.model)) return applyCodexEvent(a, ev); // codex exec --json events
    if (isMuse(a.model)) return applyMuseEvent(a, ev); // muse exec --json events
    // Claude stream-json events.
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (ev.session_id) {
        a.sessionId = String(ev.session_id);
        emitUpdate(a);
      }
      return false;
    }
    if (ev.type === 'assistant') {
      const texts = textBlocks(ev.message);
      if (texts.length) {
        a.lastMessage = clip(texts[texts.length - 1]);
        emitUpdate(a);
      }
      return false;
    }
    if (ev.type === 'result') {
      if (a.status !== 'working') return true; // stopped meanwhile: ignore the late result
      if (typeof ev.total_cost_usd === 'number') a.costUsd = ev.total_cost_usd;
      const text = typeof ev.result === 'string' ? ev.result.trim() : '';
      if (ev.is_error) {
        failRun(a, text || stderrTail(a.id) || 'claude reported an error');
      } else {
        if (text) a.lastMessage = clip(text);
        a.status = 'done';
        a.attention = '';
        emitUpdate(a);
        emitEvent('finished', a, a.lastMessage);
      }
      return true;
    }
    // Antigravity CLI (agy --output-format stream-json) events.
    if (ev.event === 'init') {
      if (typeof ev.conversation_id === 'string' && ev.conversation_id) {
        a.sessionId = ev.conversation_id;
        emitUpdate(a);
      }
      return false;
    }
    if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
      const u = ev.step_update;
      if (!a.sessionId && typeof u.conversation_id === 'string' && u.conversation_id) {
        a.sessionId = u.conversation_id;
        emitUpdate(a);
      }
      if (u.step_type === 'agent_response') {
        const t = tails.get(a.id);
        if (t) {
          if (t.agyStep !== u.step_index) {
            t.agyStep = u.step_index;
            t.agyText = '';
          }
          if (typeof u.text_delta === 'string') t.agyText += u.text_delta;
          if (u.state === 'DONE' && t.agyText.trim()) {
            a.lastMessage = clip(t.agyText.trim());
            emitUpdate(a);
          }
        }
      }
      return false;
    }
    if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
      const r = ev.result;
      if (typeof r.conversation_id === 'string' && r.conversation_id) a.sessionId = r.conversation_id;
      if (a.status !== 'working') return true; // stopped meanwhile: ignore the late result
      const text = typeof r.response === 'string' ? r.response.trim() : '';
      if (r.status !== 'SUCCESS') {
        const stderr = stderrTail(a.id);
        const errText = (typeof r.error === 'string' && r.error.trim()) || text || stderr || `agy failed (${r.status || 'error'})`;
        recordAgyError(a, { payload: r, error: errText, stderr });
        failRun(a, errText, { payload: r });
      } else {
        recordAgyTurn(a, { usage: r.usage || ev.usage, numTurns: r.num_turns });
        if (text) a.lastMessage = clip(text);
        a.status = 'done';
        a.attention = '';
        emitUpdate(a);
        emitEvent('finished', a, a.lastMessage);
      }
      return true;
    }
    if (ev.event === 'error') {
      if (a.status !== 'working') return true;
      const stderr = stderrTail(a.id);
      const errText = (ev.error && (ev.error.message || (typeof ev.error === 'string' ? ev.error : ''))) || ev.message || stderr || 'agy reported an error';
      recordAgyError(a, { payload: ev, error: errText, stderr });
      failRun(a, errText);
      return true;
    }
    return false;
  }

  // Reads what the stream file gained since the last poll.
  function readNew(a, t) {
    let fd;
    try {
      fd = fs.openSync(streamFile(a.id), 'r');
    } catch (e) {
      return '';
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= t.offset) return '';
      const buf = Buffer.alloc(size - t.offset);
      const n = fs.readSync(fd, buf, 0, buf.length, t.offset);
      t.offset += n;
      return t.decoder.write(buf.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
  }

  // One poll of a working headless agent. The process state is read before the file, so nothing is missed.
  function pollRun(a) {
    const t = tails.get(a.id);
    if (!t) return;
    const alive = isAlive(a);
    const lines = (t.buf + readNew(a, t)).split('\n');
    t.buf = lines.pop();
    for (const line of lines) {
      if (applyLine(a, line)) {
        tails.delete(a.id);
        return;
      }
    }
    if (!alive && t.buf.trim()) {
      if (applyLine(a, t.buf)) {
        tails.delete(a.id);
        return;
      }
      t.buf = '';
    }
    if (!alive && a.status === 'working') {
      tails.delete(a.id);
      const tail = stderrTail(a.id);
      if (isAgy(a.model)) recordAgyError(a, { stderr: tail });
      // codex: the last error event, else stderr (a usage limit shows there when nothing reached the stream)
      if (isCodex(a.model)) return failRun(a, codex.failText(t.codexError || tail || 'codex exited without a result'));
      if (isMuse(a.model)) return failRun(a, museRun.failText(tail || 'muse exited without a result'));
      failRun(a, tail || `${isAgy(a.model) ? 'agy' : 'claude'} exited without a result`);
    }
  }

  function tickHeadless() {
    for (const a of agents.values()) {
      if (a.mode !== 'headless' || a.status !== 'working') continue;
      if (!tails.has(a.id)) tails.set(a.id, newTail(0));
      pollRun(a);
    }
  }

  // Headed agents whose tmux session has gone become done.
  async function tickHeaded(checkLiveness) {
    for (const a of [...agents.values()]) {
      if (a.mode !== 'headed' || !a.tmuxSession || a.shell) continue;
      if (a.status === 'done' || a.status === 'stopped' || a.status === 'starting' || a.status === 'paused') continue;
      const alive = await ctx.tmux.hasSession(a.tmuxSession);
      if (!alive) {
        if (checkLiveness) {
          agyTurns.delete(a.id);
          a.status = 'done';
          a.attention = '';
          emitUpdate(a);
          emitEvent('exited', a, a.lastMessage);
        }
        continue;
      }
      if (a.status !== 'working' && a.status !== 'attention') continue;
      const screen = await ctx.tmux.capture(a.tmuxSession, 80).catch(() => '');
      if (!screen) continue;
      // 1. Detect a usage-limit menu on screen: close it safely (never upgrade/credits) and pause carrier jobs.
      const menu = parseChoice(screen);
      if (usageLimits.isLimitMenu(menu, screen)) {
        const lim = usageLimits.detectLimit(`${menu.question}\n${screen}`, nowMs()) || {
          limited: true,
          resetAt: nowMs() + UNKNOWN_RESET_MS,
          resetEstimated: true,
          reason: menu.question || 'usage limit reached',
        };
        await handleCarrierLimit(a, lim);
        continue;
      }
      // 1b. An agent whose screen only waits on a background job (empty prompt, no foreground spinner) does not count against the carrier cap.
      if (a.status === 'working') {
        const bgWait = usageLimits.isBackgroundWaitScreen(screen);
        if (bgWait !== !!a.backgroundOnly) {
          a.backgroundOnly = bgWait;
          emitUpdate(a);
          if (bgWait) drainCarrierQueue().catch(() => {});
        }
      }
      // 2. Headed agy has no Stop hook: detect when its idle '>' prompt returns after a turn and report 'finished'.
      if (a.status === 'working' && isAgy(a.model)) {
        const tailText = screen.split('\n').slice(-18).join('\n');
        const agyLim = usageLimits.detectLimit(tailText, nowMs());
        if (agyLim && !usageLimits.isAgyBusyScreen(screen)) {
          await handleCarrierLimit(a, agyLim, { rawText: agyLim.reason });
          continue;
        }
        let turn = agyTurns.get(a.id);
        if (!turn) {
          turn = { baseline: null, seenChange: true, idlePolls: 0 };
          agyTurns.set(a.id, turn);
        }
        if (usageLimits.isAgyIdleScreen(screen)) {
          if (turn.seenChange || turn.baseline === null || screen !== turn.baseline) {
            turn.idlePolls += 1;
            if (turn.idlePolls >= AGY_IDLE_POLLS) {
              agyTurns.delete(a.id);
              const reply = usageLimits.extractAgyLastReply(screen);
              if (reply) a.lastMessage = clip(reply);
              a.status = 'waiting';
              a.attention = '';
              a.backgroundOnly = false;
              const reportText = a.lastMessage;
              emitUpdate(a);
              emitEvent('finished', a, reportText);
              drainCarrierQueue().catch(() => {});
            }
          }
        } else {
          turn.seenChange = true;
          turn.idlePolls = 0;
        }
      }
    }
  }

  function tick() {
    if (busy) return;
    busy = true;
    const t = ticks++;
    Promise.resolve()
      .then(async () => {
        tickHeadless();
        await tickLimits();
        if (t % RECONCILE_EVERY === 0) await tickHeaded(true);
        else if (t % SCREEN_POLL_EVERY === 0) await tickHeaded(false);
      })
      .catch((e) => ctx.log(`agent check failed: ${e.message}`))
      .finally(() => {
        busy = false;
      });
  }

  // Startup: headed agents without a live tmux session become done. Headless ones are checked by the next tick.
  async function reconcile() {
    for (const a of agents.values()) {
      if (a.mode !== 'headed') continue;
      if (['done', 'stopped', 'error', 'starting'].includes(a.status)) continue;
      const live = a.tmuxSession ? await ctx.tmux.hasSession(a.tmuxSession) : false;
      if (!live) {
        a.status = 'done';
        a.attention = '';
        emitUpdate(a);
      }
    }
  }

  // Watches a new headed session's screen for claude's trust question, and answers it.
  // Stops once SessionStart arrives, the agent is gone or stopped, or after TRUST_WATCH_MS.
  async function watchTrust(a) {
    const session = a.tmuxSession;
    const end = Date.now() + TRUST_WATCH_MS;
    while (Date.now() < end) {
      if (sessionSeen.has(a.id)) return;
      const current = agents.get(a.id);
      if (!current || current.tmuxSession !== session || current.status === 'stopped') return;
      if (!(await ctx.tmux.hasSession(session))) return;
      const screen = await ctx.tmux.capture(session, 40).catch(() => '');
      if (TRUST_QUESTION.test(screen)) return answerTrust(a, session);
      await sleep(TRUST_POLL_MS);
    }
    if (!sessionSeen.has(a.id)) log(`agent ${a.name}: no session start within 10 s`);
  }

  // Presses Down, checks the highlighted line is "Yes, I trust this folder", then presses Enter.
  // If the screen is not what we expect, nothing more is pressed and the owner is asked in the agent's tab.
  async function answerTrust(a, session) {
    await ctx.tmux.sendKeys(session, 'Down');
    await sleep(300);
    const screen = await ctx.tmux.capture(session, 40).catch(() => '');
    // The last highlighted line is the live one: older frames can still sit in the capture above it.
    const highlighted = screen.split('\n').filter((line) => line.includes('\u276f')).pop() || '';
    if (highlighted.includes(TRUST_YES)) {
      await ctx.tmux.sendKeys(session, 'Enter');
      log(`agent ${a.name}: trusted folder ${a.projectPath}`);
      return;
    }
    emitAttention(a, TRUST_ATTENTION);
    log(`agent ${a.name}: trust question did not match, left for ${ownerName()}`);
  }

  // Creates the headed session for an agent. A failure leaves the agent in error and throws.
  async function startHeaded(agent, model, task) {
    const agy = isAgy(model);
    const cdx = isCodex(model);
    agent.tmuxSession = `anvil-${agent.id}`;
    emitUpdate(agent);
    let argv;
    if (cdx) argv = codex.codexHeadedArgv(codexBin(), config, agent, task, permissions.of(ctx.settings));
    else if (agy) argv = [agyBin(), '--model', agyModel(model), '--mode', 'accept-edits', '--settings', writeAgySettings(agent), ...(task ? ['-i', task] : [])];
    else argv = [config.claudeBin, '--model', cliModel(model), ...effortArgs(agent), ...claudeFlags(false), '--settings', settingsFile, ...positional(task)];
    sessionSeen.delete(agent.id);
    try {
      await ctx.tmux.newSession(agent.tmuxSession, agent.projectPath, argv, headedEnv(agent));
    } catch (e) {
      agent.status = 'error';
      agent.tmuxSession = null;
      agent.lastMessage = clip(e.message);
      emitUpdate(agent);
      throw fail(500, `could not start agent: ${e.stderr || e.message}`);
    }
    // Hooks may already have moved the status while tmux started; only fill in a status that is still starting.
    if (agent.status === 'starting') agent.status = task ? 'working' : 'waiting';
    if (agy && task) agyTurns.set(agent.id, { baseline: null, seenChange: false, idlePolls: 0 });
    emitUpdate(agent);
    // agy gets trustedWorkspaces via --settings (and does not emit Claude's SessionStart hook), so Claude's trust watcher only runs for claude.
    if (!agy && !cdx) watchTrust(agent).catch((e) => log(`trust watch failed: ${e.message}`));
  }

  // The owner chat of a new agent and where it came from (chat-owner.js keys). In order: the chat the caller gave (opts.chat:
  // a doc id or title, or "pm"/null for the PM tab); else, for a start from the PM, the chat of the PM turn in flight; else
  // the project's default chat; else the PM tab. Throws 400 for a chat that does not exist.
  function ownerFor(opts, project) {
    const pilot = pilotNow();
    if (opts.chat !== undefined && opts.chat !== '') {
      return { chat: chatOwner.resolveChat(opts.chat, ctx.docs, pilot), chatSource: 'explicit' };
    }
    const pm = ctx.pm;
    if (opts.from === 'pm' && pm && typeof pm.inTurn === 'function' && pm.inTurn()) {
      return { chat: chatOwner.liveKey(pm.currentChat(), ctx.docs, pilot), chatSource: 'started-in' };
    }
    const dflt = chatOwner.liveKey(ctx.projects.chatOf(project.name), ctx.docs, pilot);
    if (dflt !== null) return { chat: dflt, chatSource: 'project' };
    return { chat: null, chatSource: 'none' };
  }

  // The PM's confirmed owner chats, read from <home>/agent-chat-overrides.json (chat-owner.js overridesFor). A file that is
  // missing gives null. A file that is not a JSON object is logged and ignored, and stays where it is.
  function readOverrides() {
    const file = path.join(ctx.config.home, OVERRIDES_FILE);
    if (!fs.existsSync(file)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not a JSON object');
      return data;
    } catch (e) {
      log(`agent owner chats: ${OVERRIDES_FILE} ignored: ${e.message}`);
      return null;
    }
  }

  // Saved agents with no chat field (made before owner chats) get one, once: the PM's confirmed chat when the overrides file
  // names it (readOverrides), else the chat of the start_agent call that made them (chat-owner.js inferStartedIn), else the
  // PM tab. A project's default chat from the file is set when the project has none yet. rows is the PM transcript. Logs one
  // line per agent and saves. The overrides file is renamed once it is used, so it runs once.
  function migrateChats(rows) {
    const old = [...agents.values()].filter((a) => !('chat' in a));
    const overrides = readOverrides();
    if (old.length === 0 && !overrides) return;
    const ov = chatOwner.overridesFor(overrides, old, ctx.docs, (msg) => log(`agent owner chats: ${msg}`));
    for (const [name, chat] of ov.projects) {
      if (chat === null || ctx.projects.chatOf(name) !== null) continue;
      try {
        ctx.projects.setChat(name, chat);
        log(`project ${name}: default chat ${chat} (migrated-confirmed)`);
      } catch (e) {
        log(`project ${name}: default chat not set: ${e.message}`);
      }
    }
    const found = chatOwner.inferStartedIn(old, rows, ctx.docs);
    for (const a of old) {
      const got = ov.agents.get(a.id) || found.get(a.id) || { chat: null, source: 'migrated-none' };
      a.chat = got.chat;
      a.chatSource = got.source;
      log(`agent ${a.id} (${a.name}) owner chat: ${got.chat || 'PM tab'} (${got.source})`);
    }
    save();
    if (overrides) {
      const file = path.join(ctx.config.home, OVERRIDES_FILE);
      try {
        fs.renameSync(file, path.join(ctx.config.home, OVERRIDES_APPLIED_FILE));
        log(`agent owner chats: ${OVERRIDES_FILE} applied, renamed to ${OVERRIDES_APPLIED_FILE}`);
      } catch (e) {
        log(`agent owner chats: could not rename ${OVERRIDES_FILE}: ${e.message}`);
      }
    }
  }

  // Moves an agent's owner chat (chat: a doc id or title, or "pm" or null for the PM tab). Only where its NEXT events,
  // pictures and files go: its old rows stay where they were. Sets the source to 'explicit', which also confirms it.
  function setChat(idOrName, chat) {
    const a = must(idOrName);
    if (chat === undefined) throw fail(400, 'chat is required: a doc id or title, "pm" for the PM tab, or null');
    const pilot = pilotNow();
    const key = chatOwner.resolveChat(chat, ctx.docs, pilot);
    a.chat = key;
    a.chatSource = 'explicit';
    emitUpdate(a);
    log(`agent ${a.name}: owner chat ${chatOwner.chatTitle(key, ctx.docs, pilot) || chatOwner.PM_TAB}`);
    return clone(a);
  }

  // Starts an agent in a project. Headed by default; headless needs a task.
  async function start(opts = {}) {
    const settings = ctx.settings.get();
    // The start switch (server/permissions.js): while it is off, nothing is started, before the project is even looked up.
    if (permissions.of(ctx.settings).startAgents === 'off') throw fail(403, "Starting coding agents is off in Anvil's permissions. Turn it on in Settings.");
    const project = ctx.projects.resolve(opts.project);
    // A Muse agent has no headed (tmux) mode yet, so a Muse model with no mode asked for runs headless.
    const mode = opts.mode || (isMuse(opts.model) ? 'headless' : settings.agents.defaultMode);
    if (mode !== 'headed' && mode !== 'headless') throw fail(400, 'mode must be headed or headless');
    // A start from the PM may move to another carrier: with no model the PM's own carrier, and a model on a carrier that is out of
    // usage goes to the first usable one (server/carrier.js). Any failure here leaves the model as asked.
    let model = String(opts.model || settings.agents.model);
    let modelNote = null;
    if (opts.from === 'pm') {
      try {
        // A source that fails says nothing about a limit, so it counts as "not limited".
        const quiet = (fn) => {
          try {
            return fn();
          } catch (e) {
            return null;
          }
        };
        const limitedSet = carrier.limitedCarriers(
          quiet(() => (ctx.pm && ctx.pm.failoverState ? ctx.pm.failoverState() : null)),
          quiet(() => (ctx.usage && ctx.usage.snapshot ? ctx.usage.snapshot() : null)),
          Date.now(),
        );
        const picked = carrier.agentModelFor({
          requested: opts.model,
          pmModel: settings.pm.model,
          carrierModels: settings.agents.carrierModels,
          limited: (c) => limitedSet.has(c),
          order: ['claude', 'codex', 'agy'],
        });
        model = picked.model || String(opts.model || settings.agents.model);
        modelNote = picked.note || null;
      } catch (e) {
        log(`carrier choice skipped: ${e.message}`);
      }
    }
    if (isAgy(model) && !agyModel(model)) throw fail(400, 'agy model name is empty');
    // The permission switches (server/permissions.js): starting is refused while startAgents is off, for a folder outside the
    // allowed ones (unless readOutside is on), and for an Antigravity worker while run commands is off (its rules are not mapped).
    const perms = permissions.of(ctx.settings);
    if (!permissions.projectAllowed(perms, project.path, settings.agents.projectsRoot)) {
      throw fail(403, `${project.name} is outside the folders Anvil may use. Add its folder in Settings > Permissions, or allow reading outside project folders.`);
    }
    if (isAgy(model) && perms.runCommands === 'off') throw fail(403, 'Antigravity agents cannot start while run commands is off in Anvil\'s permissions.');
    if (isCodex(model)) {
      codex.checkModel(model); // codex/<slug>, one of the listed Codex ids
    }
    if (isMuse(model)) {
      if (mode === 'headed') throw fail(400, 'Muse agents run headless for now');
      museRun.checkModel(model); // muse/<id>, one of the listed Muse ids
    }
    // A Claude 2 agent needs the second account signed in (only its folder's .credentials.json is looked at, never read).
    if (isClaude2(model) && !claude2SignedIn(config.claude2Dir)) throw fail(400, 'Claude 2 is not signed in yet');
    // The effort is checked before anything is made (an invalid one is a 400), and a Fable agent with none gets low.
    const effort = effortFor(model, cleanEffort(opts.effort, model));
    const task = String(opts.task || '').trim();
    if (mode === 'headless' && !task) throw fail(400, 'a headless agent needs a task');
    // The owner chat is checked here too, before anything is made (a chat that does not exist is a 400).
    const owner = ownerFor(opts, project);
    // Per-carrier concurrency cap: when at cap, queue the whole start (with task and options) instead of failing & losing it.
    if (!opts._fromQueue && (mode === 'headless' || task)) {
      const targetCarrier = carrier.carrierOf(model);
      const capCheck = usageLimits.checkCarrierCap(targetCarrier, [...agents.values()], maxPerCarrierSetting());
      if (capCheck.capped) {
        const cleanOpts = {
          project: project.path,
          task,
          mode,
          model,
          ...(opts.name ? { name: opts.name } : {}),
          ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
          ...(opts.chat !== undefined ? { chat: opts.chat } : {}),
          ...(opts.from ? { from: opts.from } : {}),
        };
        const qItem = {
          id: newQueueId(),
          kind: 'start',
          carrier: targetCarrier,
          project: project.name,
          projectName: project.name,
          name: opts.name || project.name,
          mode,
          model,
          task,
          opts: cleanOpts,
          createdAt: now(),
        };
        const ahead = enqueueItem(qItem);
        return {
          id: qItem.id,
          queued: true,
          queueId: qItem.id,
          ahead,
          carrier: targetCarrier,
          projectName: project.name,
          name: qItem.name,
          mode,
          model,
          status: 'queued',
          task,
          ...(opts.from === 'pm' && modelNote ? { modelNote } : {}),
        };
      }
    }
    const name = pickName(project, opts.name);
    const id = newId();
    const stamp = now();
    const agent = {
      id,
      name,
      projectPath: project.path,
      projectName: project.name,
      mode,
      model,
      effort,
      chat: owner.chat,
      chatSource: owner.chatSource,
      status: 'starting',
      task,
      createdAt: stamp,
      updatedAt: stamp,
      sessionId: isMuse(model) ? museRun.newSessionId() : null, // muse keeps its conversation under an id Anvil makes
      tmuxSession: null,
      pid: null,
      lastMessage: '',
      attention: '',
      costUsd: null,
      exitCode: null,
    };
    made[project.path] = (made[project.path] || 0) + 1;
    agents.set(id, agent);
    fs.mkdirSync(agentDir(id), { recursive: true });
    if (mode === 'headed') {
      await startHeaded(agent, model, task);
    } else {
      const argv = isMuse(model)
        ? museRun.museArgs({ model, effort: agent.effort, sessionId: agent.sessionId, prompt: task, perms: permissions.of(ctx.settings) })
        : isCodex(model)
          ? codex.codexArgs(agent, task, null, permissions.of(ctx.settings))
          : isAgy(model)
            ? agyHeadlessArgs(agent, task)
            : [...headlessArgs(agent, []), ...positional(task)];
      spawnRun(agent, argv, 0);
    }
    return opts.from === 'pm' ? { ...clone(agent), modelNote } : clone(agent);
  }

  // A terminal tab: a headed agent whose tmux session runs argv (a CLI's login, or a plain shell) instead of a coding CLI. The
  // first run (server/setup.js) opens these, and the owner starts them, so the startAgents and projectFolders gates do not apply
  // here: those gates are for the PM starting workers. The tab has no model, carrier, usage or failover (shell: true marks it),
  // it does not use up a project's default agent names, and it is closed like any headed agent (stop, or remove).
  // Its tmux session gets no Anvil token or URL: a login does not need them.
  async function openShell(opts = {}) {
    const argv = Array.isArray(opts.argv) ? opts.argv.map((part) => String(part)) : [];
    if (!argv.length || !argv[0]) throw fail(400, 'a terminal tab needs a command');
    const cwd = opts.cwd ? String(opts.cwd) : os.homedir();
    try {
      if (!fs.statSync(cwd).isDirectory()) throw new Error('not a folder');
    } catch (e) {
      throw fail(400, `terminal folder not found: ${cwd}`);
    }
    const base = String(opts.name || '').trim().slice(0, 50) || 'Terminal';
    let name = base;
    for (let n = 2; nameTaken(name); n++) name = `${base} ${n}`;
    const id = newId();
    const stamp = now();
    const agent = {
      id,
      name,
      projectPath: cwd,
      projectName: '',
      mode: 'headed',
      shell: true,
      model: null,
      effort: null,
      chat: null,
      chatSource: null,
      status: 'starting',
      task: '',
      createdAt: stamp,
      updatedAt: stamp,
      sessionId: null,
      tmuxSession: `anvil-${id}`,
      pid: null,
      lastMessage: '',
      attention: '',
      costUsd: null,
      exitCode: null,
    };
    agents.set(id, agent);
    try {
      await ctx.tmux.newSession(agent.tmuxSession, cwd, argv, {});
    } catch (e) {
      agents.delete(id);
      save();
      throw fail(500, `could not open terminal: ${e.stderr || e.message}`);
    }
    agent.status = 'waiting';
    emitUpdate(agent);
    return clone(agent);
  }

  // Sends text to a running headed agent (bracketed paste), or starts a headless follow-up run with --resume.
  async function send(idOrName, text, sendOpts = {}) {
    const a = must(idOrName);
    const message = String(text == null ? '' : text);
    if (!message.trim()) throw fail(400, 'message is empty');
    // Enforce per-carrier cap when waking an idle/done/paused agent into working:
    // - Short answers to a permission prompt or a question ALWAYS go through immediately.
    // - Otherwise, if the carrier is at its cap, queue the message FIFO on the server so it is never lost.
    if (!sendOpts._fromQueue && !a.shell && a.status !== 'working' && a.status !== 'starting' && !usageLimits.isShortAnswerToPrompt(a, message)) {
      const targetCarrier = carrier.carrierOf(a.model);
      const capCheck = usageLimits.checkCarrierCap(targetCarrier, [...agents.values()], maxPerCarrierSetting(), a.id);
      if (capCheck.capped) {
        if (a.mode === 'headed' && (!a.tmuxSession || !(await ctx.tmux.hasSession(a.tmuxSession)))) throw fail(400, 'agent is not running');
        if (a.mode !== 'headed' && !a.sessionId) throw fail(400, 'agent has no session to continue');
        const qItem = {
          id: newQueueId(),
          kind: 'send',
          carrier: targetCarrier,
          agentId: a.id,
          agentName: a.name,
          projectName: a.projectName,
          text: message,
          createdAt: now(),
        };
        const ahead = enqueueItem(qItem);
        return { ...clone(a), queued: true, queueId: qItem.id, ahead, carrier: targetCarrier };
      }
    }
    if (a.mode === 'headed') {
      if (!a.tmuxSession || !(await ctx.tmux.hasSession(a.tmuxSession))) throw fail(400, 'agent is not running');
      const before = a.status;
      const agyBaseline = isAgy(a.model) ? await ctx.tmux.capture(a.tmuxSession, 80).catch(() => null) : null;
      a.status = 'working';
      a.attention = '';
      a.backgroundOnly = false;
      if (isAgy(a.model)) agyTurns.set(a.id, { baseline: agyBaseline, seenChange: false, idlePolls: 0 });
      emitUpdate(a);
      try {
        // A Codex TUI has no input box tmux.js can read, and it treats Enter that follows text at once as part of a paste, so
        // Enter waits a second (the spike left such messages unsent).
        await ctx.tmux.sendText(a.tmuxSession, message, isCodex(a.model) ? { enterDelayMs: CODEX_ENTER_DELAY_MS } : undefined);
      } catch (e) {
        if (e.unsent) {
          // A message queued on an already-busy agent must NOT be reported as "needs permission".
          if (before === 'working' && e.busy) {
            log(`agent ${a.name}: message queued while busy (staying working, not attention)`);
            return { ...clone(a), queued: true };
          }
          // Enter never took the message on an idle agent: it sits in the prompt box, so the owner has to send it from the tab.
          emitAttention(a, "Message not sent: it is still in the agent's prompt box. Press Enter in the agent's tab.");
        } else {
          a.status = before;
          if (isAgy(a.model)) agyTurns.delete(a.id);
          emitUpdate(a);
        }
        throw fail(500, `could not send: ${e.message}`);
      }
      return clone(a);
    }
    if (a.status === 'working' || a.status === 'starting') throw fail(400, 'agent is busy');
    if (!a.sessionId) throw fail(400, 'agent has no session to continue');
    const argv = isMuse(a.model)
      ? museRun.museArgs({ model: a.model, effort: a.effort, sessionId: a.sessionId, prompt: message, perms: permissions.of(ctx.settings) })
      : isCodex(a.model)
        ? codex.codexArgs(a, message, a.sessionId, permissions.of(ctx.settings))
        : isAgy(a.model)
          ? agyHeadlessArgs(a, message, a.sessionId)
          : [...headlessArgs(a, ['--resume', a.sessionId]), ...positional(message)];
    spawnRun(a, argv, fileSize(streamFile(a.id)));
    return clone(a);
  }

  // Changes an agent's thinking effort without losing its conversation. A headless agent keeps the new effort for its next
  // run (--resume carries the conversation on). A headed agent must be running and waiting: "/effort <level>" is typed into
  // its terminal, and the screen has to confirm it before the new effort is kept. Its status is left alone.
  async function setEffort(idOrName, effort) {
    const a = must(idOrName);
    if (a.shell) throw fail(400, 'a terminal tab has no effort');
    const level = cleanEffort(effort, a.model);
    if (!level) throw fail(400, 'effort is required: low, medium, high, xhigh or max');
    if (isOpencode(a.model)) throw fail(400, 'opencode models take no effort');
    if (isAgy(a.model)) throw fail(400, 'agy models take no effort');
    if (a.mode !== 'headed') {
      a.effort = level;
      emitUpdate(a);
      log(`agent ${a.name}: effort ${level} from its next run`);
      return { ...clone(a), applies: 'next turn' };
    }
    if (isCodex(a.model)) throw fail(400, "a headed Codex agent's effort is set at start and cannot be changed");
    if (!a.tmuxSession || !(await ctx.tmux.hasSession(a.tmuxSession))) throw fail(400, 'agent is not running');
    if (a.status !== 'waiting') {
      throw fail(400, `agent is ${a.status}; its effort can only change while it is waiting (idle). Try again after it finishes its reply.`);
    }
    const session = a.tmuxSession;
    const before = await ctx.tmux.capture(session, 40).catch(() => '');
    try {
      await ctx.tmux.sendText(session, `/effort ${level}`);
    } catch (e) {
      // An unsent /effort sits in the agent's prompt box, so the owner has to clear it from the tab.
      const stuck = e.unsent ? " The /effort text is still in the agent's prompt box; clear it in the agent's tab." : '';
      throw fail(500, `could not send: ${e.message}.${stuck}`);
    }
    if (!(await effortShown(session, before, level))) {
      throw fail(500, "could not confirm the effort change on the agent's screen");
    }
    a.effort = level;
    emitUpdate(a);
    log(`agent ${a.name}: effort ${level} now`);
    return { ...clone(a), applies: 'now' };
  }

  // The level on the last "Set effort level to <x>" line of a screen, or null when there is none.
  function lastEffort(screen) {
    const lines = String(screen || '').split('\n').filter((line) => EFFORT_SHOWN_RE.test(line));
    return lines.length ? EFFORT_SHOWN_RE.exec(lines[lines.length - 1])[1] : null;
  }

  // Polls a session's screen until it differs from `before` and its last "Set effort level to" line names `level`. True when it
  // does within EFFORT_WAIT_MS, false when it never does.
  async function effortShown(session, before, level) {
    const end = Date.now() + EFFORT_WAIT_MS;
    for (;;) {
      const screen = await ctx.tmux.capture(session, 40).catch(() => '');
      if (screen !== before && lastEffort(screen) === level) return true;
      if (Date.now() >= end) return false;
      await sleep(EFFORT_POLL_MS);
    }
  }

  // ---- choices: the menus Claude shows in a headed agent's terminal -----------------------------
  // The live tmux session of a headed agent that is running, or null (headless, stopped, done, or no session).
  async function runningSession(a) {
    if (a.mode !== 'headed' || !a.tmuxSession || a.status === 'stopped' || a.status === 'done') return null;
    return (await ctx.tmux.hasSession(a.tmuxSession)) ? a.tmuxSession : null;
  }

  // The menu on a session's screen right now, or null. A capture that fails (the session just ended) reads as no menu.
  async function screenChoice(session) {
    const screen = await ctx.tmux.capture(session, CHOICE_LINES).catch(() => '');
    return parseChoice(screen);
  }

  // The menu Claude shows for an agent right now, if any.
  async function choice(idOrName) {
    const a = must(idOrName);
    const session = await runningSession(a);
    return { agentId: a.id, choice: session ? await screenChoice(session) : null };
  }

  // Ids with a choice or a cancel on its way. A second tap waits for the first one to finish.
  const choosing = new Set();

  // Picks option n of the menu: Down or Up to its line, then Enter. Refuses with 409 when there is no menu, option n is
  // not on it, the label given is not its label (a stale tap), or the highlight does not land on n. Presses nothing more
  // once it refuses. The status is left to the hooks: a prompt that was answered moves the agent on by itself.
  async function choose(idOrName, n, label) {
    const a = must(idOrName);
    const num = Number(n);
    if (!Number.isInteger(num) || num < 1) throw fail(400, 'n must be an option number');
    const session = await runningSession(a);
    const screen = session ? await ctx.tmux.capture(session, CHOICE_LINES).catch(() => '') : '';
    const menu = screen ? parseChoice(screen) : null;
    if (!menu) throw fail(409, 'no choice is pending');
    const option = menu.options.find((o) => o.n === num);
    if (!option) throw fail(409, `option ${num} is not on the screen`);
    if (usageLimits.isLimitMenu(menu, screen) && usageLimits.isForbiddenLimitOption(option.label)) {
      throw fail(403, `refused: Anvil never chooses upgrade or credits options ("${option.label}")`);
    }
    if (label !== undefined && label !== null && String(label).trim() !== option.label) {
      throw fail(409, 'that choice is gone; the screen changed');
    }
    if (choosing.has(a.id)) throw fail(409, 'a choice is already being sent');
    choosing.add(a.id);
    try {
      const steps = num - menu.selected;
      if (steps) await ctx.tmux.sendKeys(session, ...Array(Math.abs(steps)).fill(steps > 0 ? 'Down' : 'Up'));
      await sleep(CHOICE_MOVE_MS);
      const moved = await screenChoice(session);
      if (!moved || moved.selected !== num) throw fail(409, 'that choice is gone; the screen changed');
      await ctx.tmux.sendKeys(session, 'Enter');
      log(`agent ${a.name}: chose ${num} (${option.label})`);
      await sleep(CHOICE_AFTER_MS);
      return { agentId: a.id, choice: await screenChoice(session) };
    } finally {
      choosing.delete(a.id);
    }
  }

  // Presses Escape on a menu, which cancels it. Only with a menu on screen: Escape in plain input would interrupt Claude.
  async function cancelChoice(idOrName) {
    const a = must(idOrName);
    const session = await runningSession(a);
    const menu = session ? await screenChoice(session) : null;
    if (!menu) throw fail(409, 'no choice is pending');
    if (choosing.has(a.id)) throw fail(409, 'a choice is already being sent');
    choosing.add(a.id);
    try {
      await ctx.tmux.sendKeys(session, 'Escape');
      await sleep(CHOICE_AFTER_MS);
      return { agentId: a.id, choice: await screenChoice(session) };
    } finally {
      choosing.delete(a.id);
    }
  }

  // Stops an agent: headed gets Escape and then its session is killed; headless gets SIGTERM.
  async function stop(idOrName) {
    const a = must(idOrName);
    if (a.mode === 'headed') {
      if (a.tmuxSession && (await ctx.tmux.hasSession(a.tmuxSession))) {
        await ctx.tmux.sendKeys(a.tmuxSession, 'Escape').catch(() => {});
        await sleep(300);
        await ctx.tmux.kill(a.tmuxSession);
      }
    } else if (a.pid && isAlive(a)) {
      try {
        process.kill(-a.pid, 'SIGTERM'); // the run is its own process group
      } catch (e) {
        try {
          process.kill(a.pid, 'SIGTERM');
        } catch (e2) {
          // already gone
        }
      }
    }
    tails.delete(a.id);
    a.status = 'stopped';
    a.attention = '';
    a.backgroundOnly = false;
    emitUpdate(a);
    drainCarrierQueue().catch(() => {});
    return clone(a);
  }

  // Stops an agent if needed, then forgets it. Its files stay on disk.
  async function remove(idOrName) {
    const a = must(idOrName);
    await stop(a.id);
    agents.delete(a.id);
    tails.delete(a.id);
    save();
    bus.emit('agent.removed', { id: a.id });
    return { ok: true };
  }

  // The last n readable lines of a headless agent's stream: assistant text and tool names (claude or agy stream-json).
  function humanLines(id, n) {
    let text;
    try {
      text = fs.readFileSync(streamFile(id), 'utf8');
    } catch (e) {
      return [];
    }
    const lines = [];
    let agyStep = null;
    let agyText = '';
    let agyTurnHasText = false;
    const flushAgyText = () => {
      const clean = agyText.trim();
      if (clean) {
        lines.push(...clean.split('\n'));
        agyTurnHasText = true;
      }
      agyText = '';
      agyStep = null;
    };
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(raw);
      } catch (e) {
        continue;
      }
      if (!ev || typeof ev !== 'object') continue;
      const cl = codex.humanLines(ev) || museRun.humanLines(ev); // codex and muse exec --json events (null for the others)
      if (cl) {
        lines.push(...cl);
        continue;
      }
      if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
        for (const block of ev.message.content) {
          if (block.type === 'text' && block.text) lines.push(...String(block.text).split('\n'));
          else if (block.type === 'tool_use') lines.push(`tool: ${block.name}`);
        }
      } else if (ev.event === 'init') {
        flushAgyText();
        agyTurnHasText = false;
      } else if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
        const u = ev.step_update;
        if (u.step_type === 'tool' && u.state === 'ACTIVE' && u.tool_name) {
          flushAgyText();
          lines.push(`tool: ${u.tool_name}`);
        } else if (u.step_type === 'agent_response') {
          if (agyStep !== u.step_index) {
            flushAgyText();
            agyStep = u.step_index;
          }
          if (typeof u.text_delta === 'string') agyText += u.text_delta;
          if (u.state === 'DONE') flushAgyText();
        }
      } else if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
        flushAgyText();
        const rText = typeof ev.result.response === 'string' ? ev.result.response.trim() : '';
        if (rText && !agyTurnHasText) lines.push(...rText.split('\n'));
        agyTurnHasText = false;
      }
    }
    flushAgyText();
    return lines.slice(-n);
  }

  // The agent plus its screen: the tmux pane for headed, readable lines for headless.
  async function read(idOrName) {
    const a = must(idOrName);
    let screen = '';
    if (a.mode === 'headed') {
      if (a.tmuxSession && (await ctx.tmux.hasSession(a.tmuxSession))) screen = await ctx.tmux.capture(a.tmuxSession, 200);
    } else {
      screen = humanLines(a.id, 200).join('\n');
    }
    return { agent: clone(a), screen };
  }

  // Turns a headless agent into a headed one: opens its session with claude --resume or agy --conversation in tmux.
  async function promote(idOrName) {
    const a = must(idOrName);
    if (a.mode !== 'headless') throw fail(400, 'agent is already headed');
    if (isCodex(a.model)) throw fail(400, 'Codex agents run headless for now: they cannot be promoted');
    if (isMuse(a.model)) throw fail(400, 'Muse agents run headless for now: they cannot be promoted');
    if (!a.sessionId) throw fail(400, 'agent has no session to resume');
    if (a.status === 'working' || a.status === 'starting') throw fail(400, 'agent is busy');
    tails.delete(a.id);
    const previous = { mode: a.mode, tmuxSession: a.tmuxSession, status: a.status, pid: a.pid };
    const agy = isAgy(a.model);
    a.mode = 'headed';
    a.tmuxSession = `anvil-${a.id}`;
    a.pid = null;
    a.status = 'starting';
    emitUpdate(a);
    const argv = agy
      ? [agyBin(), '--conversation', a.sessionId, '--model', agyModel(a.model), '--mode', 'accept-edits', '--settings', writeAgySettings(a)]
      : [config.claudeBin, '--resume', a.sessionId, '--model', cliModel(a.model), ...effortArgs(a), ...claudeFlags(false), '--settings', settingsFile];
    sessionSeen.delete(a.id);
    try {
      await ctx.tmux.newSession(a.tmuxSession, a.projectPath, argv, headedEnv(a));
    } catch (e) {
      Object.assign(a, previous);
      emitUpdate(a);
      throw fail(500, `could not open terminal: ${e.message}`);
    }
    if (a.status === 'starting') a.status = 'waiting';
    emitUpdate(a);
    if (!agy) watchTrust(a).catch((e) => log(`trust watch failed: ${e.message}`));
    return clone(a);
  }

  // Asks the app to bring an agent's terminal to the front.
  function show(idOrName, opts = {}) {
    const a = must(idOrName);
    bus.emit('focus', { agentId: a.id, popout: !!opts.popout });
    return { ok: true };
  }

  // Records one hook payload and updates the agent it belongs to. Unknown agents are dropped.
  function handleHook(event, payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const id = data.anvilAgentId;
    const a = typeof id === 'string' && ID_RE.test(id) ? agents.get(id) : null;
    if (!a) return;
    store.appendJsonl(path.join(agentDir(a.id), 'hooks.jsonl'), { ts: now(), event, payload: data });
    if (event === 'SessionStart') {
      sessionSeen.add(a.id);
      // The session is up, so a trust question that was left for the owner (and answered from the tab) is no longer waiting.
      const answered = a.status === 'attention' && a.attention === TRUST_ATTENTION;
      if (answered) {
        a.status = 'waiting';
        a.attention = '';
      }
      if (data.session_id) a.sessionId = String(data.session_id);
      if (answered || data.session_id) emitUpdate(a);
      return;
    }
    // Headless runs report their own finish through the stream, so their hooks only get logged.
    if (a.mode !== 'headed' || a.status === 'stopped') return;
    if (event === 'UserPromptSubmit') {
      a.status = 'working';
      a.attention = '';
      a.backgroundOnly = false;
      emitUpdate(a);
    } else if (event === 'Stop') {
      const said = typeof data.last_assistant_message === 'string' ? data.last_assistant_message.trim() : '';
      // A Stop with no last_assistant_message (a turn that ended after tools) falls back to the transcript; when that has nothing
      // either, the agent keeps the last message it had.
      let msg = said || lastAssistantText(data.transcript_path);
      if (!msg && isCodex(a.model)) msg = codex.lastRolloutText(data.transcript_path, config.codexHome);
      a.status = 'waiting';
      a.attention = '';
      a.backgroundOnly = false;
      if (msg) a.lastMessage = clip(msg);
      emitUpdate(a);
      emitEvent('finished', a, a.lastMessage);
    } else if (event === 'PermissionRequest' && isCodex(a.model)) {
      // Codex shows its approval prompt in the terminal (y = yes, p = yes and do not ask again for this command, Escape = no).
      // The agent waits for the owner: answer it in the agent's tab.
      const input = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};
      const command = String(input.command || data.tool_name || 'a command');
      const what = command.replace(/\s+/g, ' ').trim();
      emitAttention(a, `Codex wants to run: ${what}`.slice(0, CODEX_ATTENTION_MAX), command);
    } else if (event === 'PostToolUse' && isCodex(a.model)) {
      // There is no "approved" event: a tool that ran after the prompt means the question was answered.
      if (a.status === 'attention') {
        a.status = 'working';
        a.attention = '';
        emitUpdate(a);
      }
    } else if (event === 'Interrupt' && isCodex(a.model)) {
      // Esc or a "no" at the approval prompt. Stop does not fire after an interrupt, and nothing finished.
      a.status = 'waiting';
      a.attention = '';
      emitUpdate(a);
    } else if (event === 'Notification') {
      const msg = String(data.message || '');
      if (data.notification_type !== 'permission_prompt' && /\bqueued\b/i.test(msg)) return;
      if (data.notification_type === 'permission_prompt' || msg.toLowerCase().includes('permission')) {
        emitAttention(a, clip(msg), msg);
      }
    } else if (event === 'SessionEnd') {
      a.status = 'done';
      a.attention = '';
      a.backgroundOnly = false;
      emitUpdate(a);
      emitEvent('exited', a, a.lastMessage);
      drainCarrierQueue().catch(() => {});
    }
  }

  // All agents, oldest first. Returns copies.
  function list(opts = {}) {
    let out = [...agents.values()];
    if (opts.project) {
      const want = String(opts.project).toLowerCase();
      out = out.filter((a) => a.projectName.toLowerCase() === want || a.projectPath === opts.project);
    }
    const pilot = pilotNow();
    return out.map((a) => copyOf(a, pilot));
  }

  function get(idOrName) {
    return clone(must(idOrName));
  }

  function close() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  timer = setInterval(tick, TICK_MS);
  timer.unref();

  return {
    list, get, hookToken, hookAgentFor, start, openShell, send, setEffort, setChat,
    stop, remove, read, promote, show, handleHook, reconcile, close, choice, choose, cancelChoice, migrateChats,
    resume, resumeCarrier, carrierLimits: carrierLimitsStatus, carrierQueue: queueSnapshot, cancelQueued, drainCarrierQueue, tickLimits,
  };
}

/**
 * The copy of an agent the control websocket's snapshot carries: its task and last message cut to SNAPSHOT_TEXT_MAX
 * characters, with clipped true when either one was cut. Other agents are returned as they are. The full agent comes from
 * GET /api/agents/:id, and agent.update messages always carry the full text.
 */
function snapshotCopy(a) {
  const long = (text) => String(text || '').length > SNAPSHOT_TEXT_MAX;
  if (!long(a.task) && !long(a.lastMessage)) return a;
  return {
    ...a,
    task: String(a.task || '').slice(0, SNAPSHOT_TEXT_MAX),
    lastMessage: String(a.lastMessage || '').slice(0, SNAPSHOT_TEXT_MAX),
    clipped: true,
  };
}

module.exports = { create, hookTokenFor, snapshotCopy, SNAPSHOT_TEXT_MAX };
