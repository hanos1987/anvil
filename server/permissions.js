'use strict';
// The permission switches (settings.permissions): what the agents and the PM may do. Each switch has a real stop where the
// action happens: the CLI's own deny rules and modes (claude, codex), the start of an agent (start_agent), and the routes and
// listeners of the features that are off. describe() says, for each carrier, whether Anvil can really enforce a switch there
// (true), or gives the short reason why not (a string); the setup page greys a switch out for a carrier that has a reason.
//
// "All on" (allOn) reproduces what Anvil did before these switches existed: every command line, tool list and route is the same.
// A settings object with no permissions block (only test stubs have one; the real settings always merge DEFAULTS) gets allOn.
const { PATHS } = require('./paths');
const path = require('path');

const DEFAULTS = {
  projectFolders: [],
  runCommands: 'ask',
  startAgents: 'ask-edits',
  readOutside: false,
  internet: true,
  gitCommit: 'off',
  desktop: false,
  sharedBrowser: false,
  voice: false,
  outside: false,
};

const CHOICES = {
  runCommands: ['on', 'ask', 'off'],
  startAgents: ['on', 'ask-edits', 'off'],
  gitCommit: ['on', 'off'],
};
// gitCommit used to have an "ask", which did what off does. A saved or sent one is still taken, and counts as off.
const gitChoice = (v) => (v === 'ask' ? 'off' : v);
const BOOLEANS = ['readOutside', 'internet', 'desktop', 'sharedBrowser', 'voice', 'outside'];
const FOLDERS_MAX = 50;
const FOLDER_MAX = 1024;

// Shell patterns that "ask" stops for claude agents (delete, install, system changes, running downloaded scripts).
const RISKY_BASH = [
  'Bash(rm:*)', 'Bash(sudo:*)', 'Bash(su:*)', 'Bash(systemctl:*)', 'Bash(service:*)', 'Bash(dd:*)', 'Bash(mkfs:*)',
  'Bash(shred:*)', 'Bash(chmod -R:*)', 'Bash(chown:*)', 'Bash(kill:*)', 'Bash(pkill:*)', 'Bash(reboot:*)', 'Bash(shutdown:*)',
  'Bash(apt:*)', 'Bash(apt-get:*)', 'Bash(npm install:*)', 'Bash(npm i:*)', 'Bash(pip install:*)', 'Bash(pip3 install:*)',
  'Bash(sh:*)', 'Bash(bash:*)',
];
// Git writes an agent may not make unless gitCommit is "on".
const GIT_WRITES = ['Bash(git commit:*)', 'Bash(git push:*)'];
// The Codex features that turn its shell off (the same names the PM's Codex runner uses, see server/pm.js). Only runCommands off
// turns the shell off: under ask, Codex keeps it inside its workspace-write sandbox, which blocks system changes.
const CODEX_NO_SHELL = ['shell_tool', 'unified_exec'];
// Edits a headless Claude worker may never make while readOutside is off: the system folders and the secret folders of the home
// folder. Claude's absolute form is //path; ~/ is the home folder. The project itself is still editable (acceptEdits, below).
const OUTSIDE_EDIT_DIRS = ['//etc', '//usr', '//bin', '//sbin', '//boot', '//lib', '//var', '//sys', '//proc', '~/.ssh', '~/.gnupg', '~/.config', '~/.aws'];
const OUTSIDE_EDIT_DENY = OUTSIDE_EDIT_DIRS.flatMap((d) => [`Edit(${d}/**)`, `Write(${d}/**)`]);

const CARRIERS = ['claude', 'codex', 'agy', 'opencode', 'muse'];

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const refuse = (message, status = 400) => Object.assign(new Error(message), { status });

// The switches all on, for this machine: the folder given (the owner's projects root) and every feature allowed.
function allOn(root = null) {
  return {
    projectFolders: root ? [root] : [],
    runCommands: 'on',
    startAgents: 'on',
    readOutside: true,
    internet: true,
    gitCommit: 'on',
    desktop: true,
    sharedBrowser: true,
    voice: true,
    outside: true,
  };
}

// Checks a partial permissions object and returns its cleaned form (only the keys given). Anything unknown is refused.
function validate(values) {
  if (!isPlain(values)) throw refuse('permissions must be an object');
  const out = {};
  for (const [key, given] of Object.entries(values)) {
    const value = key === 'gitCommit' ? gitChoice(given) : given;
    if (key === 'projectFolders') {
      if (!Array.isArray(value) || value.length > FOLDERS_MAX) throw refuse(`projectFolders must be a list of at most ${FOLDERS_MAX} folders`);
      const folders = value.map((f, i) => {
        const text = typeof f === 'string' ? f.trim() : '';
        if (!text || text.length > FOLDER_MAX || !path.isAbsolute(text) || /[\r\n\0]/.test(text)) {
          throw refuse(`projectFolders[${i}] must be an absolute folder path`);
        }
        return path.resolve(text);
      });
      if (new Set(folders).size !== folders.length) throw refuse('projectFolders must not repeat a folder');
      out.projectFolders = folders;
    } else if (CHOICES[key]) {
      if (!CHOICES[key].includes(value)) throw refuse(`${key} must be ${CHOICES[key].join(', ')}`);
      out[key] = value;
    } else if (BOOLEANS.includes(key)) {
      if (typeof value !== 'boolean') throw refuse(`${key} must be true or false`);
      out[key] = value;
    } else {
      throw refuse(`unknown permission "${key}"`);
    }
  }
  return out;
}

// The outside switch as saved, for a process that does not load server/settings.js (the web gateway): the local file's
// permissions block, then the saved settings.json in the data folder (ANVIL_HOME), over DEFAULTS.
function outsideSaved(env = process.env) {
  const local = require('./local');
  const store = require('./store');
  const home = env.ANVIL_HOME || PATHS.data;
  const fromFile = local.settingsDefaults(env).permissions || {};
  const saved = store.readJson(path.join(home, 'settings.json'), {}).permissions || {};
  return of({ ...fromFile, ...saved }).outside;
}

// The effective values for a settings object (anything with get()), a whole plain settings object (its permissions block), or a
// plain saved block. Missing keys take DEFAULTS. A whole plain settings object must not be spread over DEFAULTS: its other keys
// are not switches.
function of(source) {
  let saved = source;
  if (source && typeof source.get === 'function') saved = source.get().permissions;
  else if (isPlain(source) && isPlain(source.permissions)) saved = source.permissions;
  if (!isPlain(saved)) return allOn();
  const p = { ...DEFAULTS, ...saved };
  return { ...p, gitCommit: gitChoice(p.gitCommit) };
}

// Extra claude arguments for the main PM (and a project PM): only where a switch is off. "On" and the default "ask" add nothing,
// so the PM's command line stays the same. The PM's own shell allowlist (server/pm.js) already holds git to log and status.
function pmDisallowed(p) {
  const deny = [];
  if (p.runCommands === 'off') deny.push('Bash');
  if (!p.internet) deny.push('WebFetch', 'WebSearch');
  return deny;
}

// The claude arguments for a worker (headed or headless). Returns the flags as an array to splice in before the task:
// --disallowedTools and --allowedTools come before a flag that follows them, so a task is never read as a tool name.
// Headed workers keep the CLI's own ask-before-edit mode (default), so nothing is added for startAgents ask-edits.
// Headless workers cannot answer a question, so under ask-edits they run with acceptEdits (edits in the project go through; any
// other edit is refused), the commands and web tools the switches allow are pre-approved, and the system and secret folders
// are denied outright while readOutside is off. Under startAgents on, headless is "auto" as before.
function workerClaudeFlags(p, { headless }) {
  const flags = [];
  const deny = [];
  if (p.runCommands === 'off') deny.push('Bash');
  if (p.runCommands === 'ask') deny.push(...RISKY_BASH);
  if (!p.internet) deny.push('WebFetch', 'WebSearch');
  if (p.gitCommit !== 'on') deny.push(...GIT_WRITES);
  const asksNothing = headless && p.startAgents !== 'on';
  if (asksNothing && !p.readOutside) deny.push(...OUTSIDE_EDIT_DENY);
  if (deny.length) flags.push('--disallowedTools', ...deny);
  if (asksNothing) {
    const allow = [];
    if (p.runCommands !== 'off') allow.push('Bash');
    if (p.internet) allow.push('WebFetch', 'WebSearch');
    if (allow.length) flags.push('--allowedTools', ...allow);
  }
  if (headless) flags.push('--permission-mode', p.startAgents === 'on' ? 'auto' : 'acceptEdits');
  return flags;
}

// The codex flags for a worker: the shell is off only under runCommands off; under ask it stays on inside the workspace-write
// sandbox (the caller's -s), which blocks system changes. The approval policy: headless runs never ask ("never"), headed ones
// ask on request, as the CLI's own mode does. Under startAgents on, headless is "never" as before.
function workerCodexFlags(p, { headless }) {
  const flags = [];
  if (p.runCommands === 'off') for (const f of CODEX_NO_SHELL) flags.push('--disable', f);
  return { flags, approval: headless ? 'never' : 'on-request' };
}

// Whether start_agent may run for a project path: any path when readOutside is on, else only inside a project folder or the
// projects root. Secret folders are never allowed (see server/pm.js SECRET paths); this check does not list them.
function projectAllowed(p, projectPath, projectsRoot) {
  if (p.readOutside) return true;
  const target = path.resolve(projectPath);
  const roots = [...p.projectFolders, projectsRoot].filter(Boolean).map((r) => path.resolve(r));
  return roots.some((root) => target === root || target.startsWith(root + path.sep));
}

// The switch behind each route or websocket path that a switch covers.
const FEATURE_LABELS = { desktop: 'Desktop control', sharedBrowser: 'The shared browser', voice: 'Voice' };
const ROUTE_FEATURES = [{ re: /^\/api\/desktop(\/|$)/, feature: 'desktop' }];
const SOCKET_FEATURES = { '/audio': 'voice', '/stream': 'sharedBrowser' };

// Features that do not run on Windows, whatever the switch says.
const NOT_ON_WINDOWS = ['desktop', 'sharedBrowser'];

// The refusal ({ status, error }) for a request path or websocket path whose switch is off, or null when it may go on.
function routeRefusal(settings, pathname, { socket = false, platform = process.platform } = {}) {
  const p = of(settings);
  const feature = socket ? SOCKET_FEATURES[pathname] : (ROUTE_FEATURES.find((r) => r.re.test(pathname)) || {}).feature;
  if (feature && platform === 'win32' && NOT_ON_WINDOWS.includes(feature)) return { status: 403, error: `${FEATURE_LABELS[feature]} does not run on Windows.` };
  if (!feature || p[feature]) return null;
  return { status: 403, error: `${FEATURE_LABELS[feature]} is off in Anvil's permissions. Turn it on in Settings.` };
}

// The PUT /api/setup/permissions route (the setup page and Settings). Saves the values and says which switches need a restart.
function routes(ctx) {
  return [{
    method: 'PUT',
    re: /^\/api\/setup\/permissions$/,
    fn: (m, b) => {
      const before = of(ctx.settings);
      const cleaned = validate(b && b.values);
      ctx.settings.update({ permissions: cleaned });
      const after = of(ctx.settings);
      // The guest server and the web gateway start once, at start-up, so a change to outside shows at the next start.
      const restartNeeded = before.outside !== after.outside ? ['outside'] : [];
      return { values: after, restartNeeded };
    },
  }];
}

// The labels, plain explanations and kinds of the switches, with the enforced map per carrier.
const ON_ALL = Object.fromEntries(CARRIERS.map((c) => [c, true]));
const MUSE_NOT_MAPPED = 'Muse permission profiles not mapped yet';

const META = [
  {
    id: 'projectFolders', label: 'Project folders', kind: 'folders',
    explain: 'The folders the agents may read and change. Only projects inside these folders can be started, unless reading outside is on.',
    enforced: ON_ALL,
  },
  {
    id: 'runCommands', label: 'Run commands', kind: 'choice', options: CHOICES.runCommands,
    explain: 'On: agents run shell commands as you. Ask: Claude stops the risky commands (delete, install, system changes, scripts run through a shell); Codex and Muse run commands in a sandbox limited to the project folder, which blocks system changes. Off: no shell commands.',
    enforced: { claude: true, codex: true, agy: 'Antigravity command rules are not mapped yet; Anvil refuses Antigravity workers while this is off', opencode: true, muse: true },
  },
  {
    id: 'startAgents', label: 'Start coding agents', kind: 'choice', options: CHOICES.startAgents,
    explain: 'On: the PM starts workers that edit without asking. Ask before edits: a worker in a terminal tab asks before each edit, as its CLI does. A background worker cannot ask, so it edits only inside its project folder (Claude, Codex) and anything else is refused. Off: the PM cannot start workers.',
    enforced: { claude: true, codex: true, agy: 'Antigravity workers run in accept-edits mode; ask-before-edit is not mapped yet (Off is enforced)', opencode: true, muse: 'Muse workers run in the background and cannot ask, so there is no ask-before-edit mode for them yet (Off is enforced)' },
  },
  {
    id: 'readOutside', label: 'Read outside project folders', kind: 'bool',
    explain: `Let the agents work in any folder, not only your project folders. Off: Anvil does not start an agent outside them. The PM's own file tools never read secret folders (.ssh, .config, the CLI account folders, ${PATHS.config}).`,
    enforced: { claude: 'Anvil refuses to start Claude workers outside the folders; the Claude CLI itself can still read other files', codex: 'Anvil refuses to start Codex workers outside the folders; Codex can still read other files in its sandbox', agy: 'Anvil refuses to start Antigravity workers outside the folders; the CLI can still read other files', opencode: true, muse: 'Anvil refuses to start Muse workers outside the folders; Muse can still read other files' },
  },
  {
    id: 'internet', label: 'Internet access for agents', kind: 'bool',
    explain: 'Web search and web fetch for the agents. Off stops them for Claude; Codex already has no network in Anvil.',
    enforced: { claude: true, codex: true, agy: 'Not mapped yet for Antigravity', opencode: true, muse: true },
  },
  {
    id: 'gitCommit', label: 'Commit with git', kind: 'choice', options: CHOICES.gitCommit,
    explain: 'On: agents may commit and push in your projects. Off: they may do neither.',
    enforced: { claude: true, codex: 'Codex cannot block git on its own; Run commands off stops it', agy: 'Not mapped yet for Antigravity', opencode: true, muse: 'Muse cannot block git on its own; Run commands off stops its shell' },
  },
  {
    id: 'desktop', label: 'Desktop control', kind: 'bool',
    explain: 'Let the PM see your screen and move the mouse and keyboard. Linux with X11 only.',
    enforced: ON_ALL,
  },
  {
    id: 'sharedBrowser', label: 'Shared browser', kind: 'bool',
    explain: 'A browser the agent drives and you watch in Anvil.',
    enforced: ON_ALL,
  },
  {
    id: 'voice', label: 'Microphone and voice', kind: 'bool',
    explain: 'Talk to the PM and hear its replies. Anvil does not open the microphone or the voice service while this is off.',
    enforced: ON_ALL,
  },
  {
    id: 'outside', label: 'Guest page and outside access', kind: 'bool',
    explain: 'Let other people or devices reach Anvil through the guest page and the web gateway. Off: those do not listen at all (takes effect at the next start).',
    enforced: ON_ALL,
  },
];

// The settings view for GET /api/setup: the effective values and the meta for each switch. A switch for something that cannot
// work here is left out: desktop control (config.desktopOn false), the shared browser and voice (config, both on Windows).
function describe(source, { desktopOn = true, sharedBrowserOn = true, voiceEnabled = true } = {}) {
  const here = { desktop: desktopOn, sharedBrowser: sharedBrowserOn, voice: voiceEnabled || process.platform !== 'win32' };
  return { values: of(source), meta: META.filter((m) => here[m.id] !== false).map((m) => ({ ...m, enforced: { ...m.enforced } })) };
}

module.exports = {
  DEFAULTS, CARRIERS, RISKY_BASH, GIT_WRITES, META, FOLDERS_MAX,
  allOn, validate, of, outsideSaved, describe, routes, routeRefusal, projectAllowed,
  pmDisallowed, workerClaudeFlags, workerCodexFlags,
};
