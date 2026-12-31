'use strict';
// Anvil's saved settings (settings.json in the data folder), with defaults for anything not saved yet.
const os = require('os');
const path = require('path');
const store = require('./store');
const { parseRange } = require('./place');
const { cleanEffort } = require('./effort');
const { DEFAULT_WEEKLY_ALERTS, validateMarks } = require('./carrier-usage');
const { DEFAULT_FAILOVER, cleanFailover } = require('./pm-failover');
const { carrierOf } = require('./carrier');
const { isClaude2 } = require('./effort');
const { claude2SignedIn } = require('./config');
const local = require('./local');
const permissions = require('./permissions');
const { DEFAULT_MAX_PER_CARRIER, KNOWN_CARRIERS } = require('./usage-limits');

const DEFAULTS = {
  // digestMinutes: how long routine agent check-ins are held before they reach the PM as one digest. 0 sends each one at once.
  // drivingVoice: while driving, which PMs are read aloud: 'main-only' (the main PM alone, the default) or 'all'.
  // effort: low, medium, high, xhigh or max, or null for the default (Fable runs at low; other models get no effort flag).
  // projectPms: the project PM pilot switch. Off (false, the default) means no project PM runs at all.
  // projectPmProjects: the project names that get a project PM during the pilot (trimmed, no duplicates).
  // projectPmDocTrees: whether a doc tree goes to its project's PM when it has one (on by default).
  // projectPmModel: the model the project PMs run on. Opencode, agy, codex and claude2 models are not allowed here.
  // projectPmIdleMinutes: minutes with no work before a project PM goes to sleep (1 to 1440).
  // local.idleMinutes: minutes with no PM turn before the local Qwen4 model is stopped and its paused jobs resume (1 to 240).
  // routineEvents: what happens to routine agent updates (a turn that finished with no question or failure). 'digest' (the
  //   default) holds them for the digest; 'immediate' sends each one to the PM at once, as before.
  // failover: switch the main PM to the next model in order when its backend hits a usage limit (off by default). primary is
  //   the model the owner chose while a failover is on (null when none), primaryEffort its effort, failedOverUntil when it should work again.
  pm: {
    model: 'claude-sonnet-5-6', autoEvents: true, driving: false, drivingVoice: 'main-only', digestMinutes: 10, effort: null,
    routineEvents: 'digest',
    projectPms: false, projectPmProjects: [], projectPmDocTrees: true, projectPmModel: 'claude-sonnet-5-6', projectPmIdleMinutes: 15,
    failover: DEFAULT_FAILOVER,
    local: { idleMinutes: 20 },
  },
  // carrierModels: the model an agent gets on each non-Claude carrier when the PM runs there and no model is asked for (server/carrier.js).
  agents: {
    model: 'claude-sonnet-5-6', defaultMode: 'headed', projectsRoot: path.join(os.homedir(), 'anvil-projects'),
    carrierModels: { codex: 'codex/gpt-6.3-astra', agy: 'agy/gemini-4-neon-high' },
    maxPerCarrier: { ...DEFAULT_MAX_PER_CARRIER },
    approvedFallbackModels: [],
  },
  voice: {
    speak: false, speaker: 0, speed: 1.0, autoSend: false, handsFree: false,
    vadThreshold: 0.5, minSilenceMs: 800, pttKey: 'F8', toggleShortcut: 'CommandOrControl+Alt+Space',
  },
  // theme: 'system' (the default, follows the computer), 'light' or 'dark'.
  // usageProviders: the providers the top bar's usage strip shows, in this order. The page ignores ids it does not know.
  // linkOpen: what a link click does: 'ask' (show the popup), 'tab' (Anvil website tab) or 'browser' (default browser).
  // claude2Usage: whether the usage strip shows the second Claude account (true or false).
  ui: { theme: 'system', fontSize: 15, terminalFontSize: 14, archiveAfterDays: 30, linkOpen: 'ask', weeklyUsageAlerts: DEFAULT_WEEKLY_ALERTS, usageProviders: ['codex', 'gemini', 'openrouter'] },
  // places: names the user gives to IP ranges, e.g. { name: 'mobile data', range: '100.100.0.0/16' }. The PM's note and the place tag use them.
  places: [],
  // permissions: the switches (server/permissions.js): which folders the agents may use, and what they may run, start, read and reach.
  // owner.name: the name the PM and the labels use when the local file and ANVIL_OWNER_NAME do not set one (Settings or the PM sets it).
  permissions: { ...permissions.DEFAULTS },
  owner: { name: '' },
  // setup.done: true once the first run is finished (server/setup.js).
  setup: { done: false },
};

// Named places: at most this many, and the names the built-in places already use (checked without case).
const PLACES_MAX = 50;
const PLACE_NAME_MAX = 30;
const RESERVED_PLACE_NAMES = ['home lan', 'tailscale', 'unknown'];

// Models the Project Manager can run on (PUT /api/pm/model and the set_pm_model tool).
// Models starting with "agy/" run on the Antigravity CLI (agy); the rest after the prefix is its model id (agy models).
// Models starting with "codex/" run on the Codex CLI (one `codex exec` per turn); the rest after the prefix is its model slug.
// Models starting with "muse/" run on Meta's Muse CLI (one `muse exec` per turn); the rest after the prefix is its model id.
// Models starting with "claude2/" run on the claude CLI with the second Claude account's folder; the rest is the claude model id.
// The model starting with "local/" is the local Qwen4 model (server/local-model.js), run through opencode.
const AGY_MODEL_IDS = [
  'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
  'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low',
  'gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low',
  'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
  'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon',
  'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
  'gpt-oss-120b-medium',
].map((id) => `agy/${id}`);
const CODEX_MODEL_IDS = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol'].map((id) => `codex/${id}`);
// The Muse model ids, as `muse exec --list-models` names them.
const MUSE_MODEL_IDS = ['muse-spark-1.3', 'muse-spark-1.2', 'muse-ember-1.1', 'muse-ember-1.0', 'muse-wonder-1.0'].map((id) => `muse/${id}`);
const CLAUDE_MODEL_IDS = ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5', 'claude-fable-5-1', 'claude-fable-5-2'];
const CLAUDE2_MODEL_IDS = CLAUDE_MODEL_IDS.map((id) => `claude2/${id}`);
const LOCAL_MODEL_IDS = ['local/qwen4-35b-a3b'];
const PM_MODELS = [...CLAUDE_MODEL_IDS, 'opencode/glm-5.3-flash-free', ...LOCAL_MODEL_IDS, ...CODEX_MODEL_IDS, ...MUSE_MODEL_IDS, ...AGY_MODEL_IDS, ...CLAUDE2_MODEL_IDS];

// Old settings and existing clients can still name these models. Only PM_MODELS is advertised.
const previousClaude = ['claude-sonnet-5-5', 'claude-opus-5-5'];
const previousAgy = [
  'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
  'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
].map((id) => `agy/${id}`);
const ACCEPTED_PM_MODELS = [...PM_MODELS, ...previousAgy, ...previousClaude, ...previousClaude.map((id) => `claude2/${id}`)];

/** The PM models to offer: the local model, the second Claude account and the opencode models only when this machine has them (server/extras.js). */
const offeredPmModels = ({ local, claude2, opencode }) => PM_MODELS.filter((id) => (local || !id.startsWith('local/')) && (claude2 || !id.startsWith('claude2/')) && (opencode || !id.startsWith('opencode/')));

/** Adds models a signed-in CLI listed itself (server/carrier-models.js) to both lists, in place, so every module that uses them sees them. */
function addPmModels(ids) {
  for (const id of ids) {
    if (!PM_MODELS.includes(id)) PM_MODELS.push(id);
    if (!ACCEPTED_PM_MODELS.includes(id)) ACCEPTED_PM_MODELS.push(id);
  }
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));
const refuse = (message) => Object.assign(new Error(message), { status: 400 });

// Checks the named places from Settings and returns the cleaned list. Each name is trimmed, 1 to 30 characters, with no
// square brackets or line breaks, and not a built-in place name. Each range is an IP address or CIDR range.
function cleanPlaces(list) {
  if (!Array.isArray(list) || list.length > PLACES_MAX) throw refuse(`places must be a list of at most ${PLACES_MAX} named places`);
  return list.map((item, i) => {
    if (!isPlain(item)) throw refuse(`places[${i}] must be an object with name and range`);
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (name.length < 1 || name.length > PLACE_NAME_MAX || /[[\]\r\n\u2028\u2029]/.test(name)) {
      throw refuse(`places[${i}].name must be 1 to ${PLACE_NAME_MAX} characters with no square brackets or line breaks`);
    }
    if (RESERVED_PLACE_NAMES.includes(name.toLowerCase())) throw refuse(`places[${i}].name cannot be ${name}`);
    const range = typeof item.range === 'string' ? item.range.trim() : '';
    if (!parseRange(range)) throw refuse(`places[${i}].range must be an IP address or a CIDR range`);
    return { name, range };
  });
}

// Checks the project PM pilot settings in a pm patch and returns them in their cleaned form. Only the keys in the patch
// are returned. The project list is trimmed, every name is non-empty, and no name is repeated. The model is trimmed too.
function cleanProjectPm(pm) {
  const out = {};
  if (pm.projectPms !== undefined) {
    if (typeof pm.projectPms !== 'boolean') throw refuse('pm.projectPms must be true or false');
    out.projectPms = pm.projectPms;
  }
  if (pm.projectPmProjects !== undefined) {
    const list = Array.isArray(pm.projectPmProjects) ? pm.projectPmProjects.map((p) => (typeof p === 'string' ? p.trim() : '')) : null;
    if (!list || list.some((p) => p === '') || new Set(list).size !== list.length) {
      throw refuse('pm.projectPmProjects must be a list of unique, non-empty project names');
    }
    out.projectPmProjects = list;
  }
  if (pm.projectPmDocTrees !== undefined) {
    if (typeof pm.projectPmDocTrees !== 'boolean') throw refuse('pm.projectPmDocTrees must be true or false');
    out.projectPmDocTrees = pm.projectPmDocTrees;
  }
  if (pm.projectPmModel !== undefined) {
    const model = typeof pm.projectPmModel === 'string' ? pm.projectPmModel.trim() : '';
    if (model === '' || model.startsWith('opencode/') || model.startsWith('agy/') || model.startsWith('codex/') || model.startsWith('muse/') || model.startsWith('claude2/') || model.startsWith('local/')) {
      throw refuse('pm.projectPmModel must be a model name that does not start with opencode/, agy/, codex/, muse/, claude2/ or local/');
    }
    out.projectPmModel = model;
  }
  if (pm.projectPmIdleMinutes !== undefined) {
    const mins = pm.projectPmIdleMinutes;
    if (typeof mins !== 'number' || !Number.isFinite(mins) || mins < 1 || mins > 1440) {
      throw refuse('pm.projectPmIdleMinutes must be a number from 1 to 1440');
    }
    out.projectPmIdleMinutes = mins;
  }
  return out;
}

// Local model settings in a pm patch: the idle minutes (1 to 240) before the local model is stopped. Only the keys in the patch
// are returned, the same way cleanProjectPm does it.
function cleanLocal(local) {
  const out = {};
  if (local.idleMinutes !== undefined) {
    const mins = local.idleMinutes;
    if (typeof mins !== 'number' || !Number.isFinite(mins) || mins < 1 || mins > 240) {
      throw refuse('pm.local.idleMinutes must be a number from 1 to 240');
    }
    out.idleMinutes = mins;
  }
  return out;
}

// Deep merge: nested objects merge key by key, everything else (arrays, numbers, strings) is replaced.
function merge(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    out[key] = isPlain(value) && isPlain(base[key]) ? merge(base[key], value) : value;
  }
  return out;
}

// Loads the saved settings and returns { get, update }.
function create(ctx) {
  const file = path.join(ctx.config.home, 'settings.json');
  // The local file's settingsDefaults (server/local.js) sit between the code defaults and the saved settings.
  let current = merge(merge(clone(DEFAULTS), local.settingsDefaults(process.env)), store.readJson(file, {}));
  local.rememberOwnerName(current.owner.name);

  return {
    get() {
      return clone(current);
    },
    // Merges a partial settings object, saves it and tells every client.
    update(patch) {
      if (!isPlain(patch)) throw Object.assign(new Error('settings must be an object'), { status: 400 });
      const mode = patch.agents && patch.agents.defaultMode;
      if (mode !== undefined && mode !== 'headed' && mode !== 'headless') {
        throw Object.assign(new Error('agents.defaultMode must be headed or headless'), { status: 400 });
      }
      // Carrier models: only the codex and agy keys, each a PM model that runs on that same carrier. Anything else is refused.
      const carriers = isPlain(patch.agents) ? patch.agents.carrierModels : undefined;
      if (carriers !== undefined) {
        if (!isPlain(carriers)) throw refuse('agents.carrierModels must be an object with codex and agy keys');
        for (const [key, model] of Object.entries(carriers)) {
          if (key !== 'codex' && key !== 'agy') throw refuse('agents.carrierModels only takes the codex and agy keys');
          if (typeof model !== 'string' || !ACCEPTED_PM_MODELS.includes(model) || carrierOf(model) !== key) {
            throw refuse(`agents.carrierModels.${key} must be a ${key} model from the PM model list`);
          }
        }
      }
      // Per-carrier concurrency caps (agents.maxPerCarrier): known carrier keys, each a whole number 1..20 or null (unlimited).
      const maxPer = isPlain(patch.agents) ? patch.agents.maxPerCarrier : undefined;
      if (maxPer !== undefined) {
        if (!isPlain(maxPer)) throw refuse('agents.maxPerCarrier must be an object mapping carrier names to limits');
        for (const [key, val] of Object.entries(maxPer)) {
          if (!KNOWN_CARRIERS.includes(key)) throw refuse(`agents.maxPerCarrier.${key} is not a known carrier`);
          if (val !== null && (!Number.isInteger(val) || val < 1 || val > 20)) {
            throw refuse(`agents.maxPerCarrier.${key} must be a whole number from 1 to 20, or null`);
          }
        }
      }
      // Approved fallback models for resuming usage-limited jobs (agents.approvedFallbackModels).
      const approved = isPlain(patch.agents) ? patch.agents.approvedFallbackModels : undefined;
      if (approved !== undefined) {
        const ok = Array.isArray(approved) && approved.length <= 8
          && approved.every((m) => typeof m === 'string' && ACCEPTED_PM_MODELS.includes(m) && carrierOf(m) !== 'local')
          && new Set(approved).size === approved.length;
        if (!ok) throw refuse('agents.approvedFallbackModels must be a list of up to 8 unique non-local PM models');
      }
      // Claude 2 as the PM model: checked here so the choice is refused before anything changes. Only the folder's
      // .credentials.json is looked at (its existence); the file itself is never read.
      const pmModel = isPlain(patch.pm) ? patch.pm.model : undefined;
      if (typeof pmModel === 'string' && isClaude2(pmModel) && !claude2SignedIn(ctx.config.claude2Dir)) {
        throw refuse('Claude 2 is not signed in yet');
      }
      // Driving mode: on while the owner is driving, so the PM answers in short spoken sentences. Only true or false.
      const driving = isPlain(patch.pm) ? patch.pm.driving : undefined;
      if (driving !== undefined && typeof driving !== 'boolean') {
        throw Object.assign(new Error('pm.driving must be true or false'), { status: 400 });
      }
      // Driving voice: 'main-only' or 'all'. Anything else is refused, so the voice never gets a choice it cannot act on.
      const drivingVoice = isPlain(patch.pm) ? patch.pm.drivingVoice : undefined;
      if (drivingVoice !== undefined && drivingVoice !== 'main-only' && drivingVoice !== 'all') {
        throw Object.assign(new Error('pm.drivingVoice must be main-only or all'), { status: 400 });
      }
      // Theme: light, dark or system. Anything else is refused, so the page never gets a value it cannot show.
      const theme = isPlain(patch.ui) ? patch.ui.theme : undefined;
      if (theme !== undefined && theme !== 'light' && theme !== 'dark' && theme !== 'system') {
        throw Object.assign(new Error('ui.theme must be light, dark or system'), { status: 400 });
      }
      // Usage strip: a list of provider ids (strings). Only the shape is checked, so ids the page does not know are kept.
      const usage = isPlain(patch.ui) ? patch.ui.usageProviders : undefined;
      if (usage !== undefined && (!Array.isArray(usage) || usage.some((id) => typeof id !== 'string'))) {
        throw Object.assign(new Error('ui.usageProviders must be a list of provider ids'), { status: 400 });
      }
      const weekly = isPlain(patch.ui) ? patch.ui.weeklyUsageAlerts : undefined;
      if (weekly !== undefined && !validateMarks(weekly)) throw refuse('Weekly usage marks must be whole percentages from 1 to 100, or null to turn alerts off');
      // Link clicks: 'ask', 'tab' or 'browser'. Anything else is refused, so the page never gets a choice it cannot act on.
      const linkOpen = isPlain(patch.ui) ? patch.ui.linkOpen : undefined;
      if (linkOpen !== undefined && linkOpen !== 'ask' && linkOpen !== 'tab' && linkOpen !== 'browser') {
        throw Object.assign(new Error('ui.linkOpen must be ask, tab or browser'), { status: 400 });
      }
      // Digest interval for routine agent check-ins: a number of minutes from 0 (no holding) to 120. Decimals are fine.
      const digest = isPlain(patch.pm) ? patch.pm.digestMinutes : undefined;
      if (digest !== undefined && (typeof digest !== 'number' || !Number.isFinite(digest) || digest < 0 || digest > 120)) {
        throw Object.assign(new Error('pm.digestMinutes must be a number from 0 to 120'), { status: 400 });
      }
      // Routine agent updates: 'digest' or 'immediate'. Anything else is refused, so the gate never gets a rule it cannot act on.
      const routine = isPlain(patch.pm) ? patch.pm.routineEvents : undefined;
      if (routine !== undefined && routine !== 'digest' && routine !== 'immediate') {
        throw Object.assign(new Error('pm.routineEvents must be digest or immediate'), { status: 400 });
      }
      // PM effort: low, medium, high, xhigh or max, or null for the default. Checked against the model the PM will run on
      // after this patch (every claude model takes all five, so an invalid word is the only refusal). A model change without
      // an effort clears the saved one, so Fable lands on low and the old effort does not carry over.
      let next = patch;
      if (isPlain(patch.pm)) {
        const model = patch.pm.model !== undefined ? patch.pm.model : current.pm.model;
        if (patch.pm.effort !== undefined) {
          next = { ...next, pm: { ...patch.pm, effort: cleanEffort(patch.pm.effort, model) } };
        } else if (patch.pm.model !== undefined && patch.pm.model !== current.pm.model) {
          next = { ...next, pm: { ...patch.pm, effort: null } };
        }
        // Project PM pilot settings: checked, then stored in their cleaned form (trimmed names and model).
        next = { ...next, pm: { ...next.pm, ...cleanProjectPm(patch.pm) } };
        // Local model: the idle minutes, checked before anything is saved.
        if (patch.pm.local !== undefined) {
          if (!isPlain(patch.pm.local)) throw refuse('pm.local must be an object');
          next = { ...next, pm: { ...next.pm, local: cleanLocal(patch.pm.local) } };
        }
        // Failover: checked, then merged into the saved one (the order list replaces the saved list).
        if (patch.pm.failover !== undefined) next = { ...next, pm: { ...next.pm, failover: cleanFailover(patch.pm.failover, ACCEPTED_PM_MODELS) } };
      }
      // Permission switches (server/permissions.js): checked, then merged in. Owner name: trimmed, 1 to 60 characters, or '' to clear it.
      if (patch.permissions !== undefined) next = { ...next, permissions: permissions.validate(patch.permissions) };
      if (isPlain(patch.owner) && patch.owner.name !== undefined) {
        const name = typeof patch.owner.name === 'string' ? patch.owner.name.trim() : null;
        if (name === null || name.length > 60 || /[\r\n\[\]]/.test(name)) throw refuse('owner.name must be a name of at most 60 characters with no line breaks or square brackets');
        next = { ...next, owner: { name } };
      }
      // Named places: checked first, then stored in their cleaned form. The list replaces the saved one (arrays do).
      if (patch.places !== undefined) next = { ...next, places: cleanPlaces(patch.places) };
      current = merge(current, next);
      store.writeJson(file, current);
      local.rememberOwnerName(current.owner.name);
      ctx.bus.emit('settings', clone(current));
      return clone(current);
    },
  };
}

module.exports = { create, DEFAULTS, PM_MODELS, ACCEPTED_PM_MODELS, offeredPmModels, addPmModels };
