'use strict';
// Codex worker agents (models "codex/<slug>"). Headless: one `codex exec --json` per run, a later run is `codex exec resume
// <thread id>`. Headed: the interactive `codex` TUI in tmux, which reports its status through hooks (bin/anvil-hook). This file
// holds the parts that need no agent state: model check, env, argv and the reading of Codex's JSONL events and rollout file.
// server/agents.js owns the process and the agent's status.
const fs = require('fs');
const path = require('path');
const os = require('os');
const permissions = require('./permissions');
const { effortFor } = require('./effort');
const { isLimitError } = require('./pm-failover');
const { PM_MODELS } = require('./settings');
const programs = require('./programs');

const CODEX_PREFIX = 'codex/';
const MAX_LINE = 300;
// The hook events a headed Codex agent reports (PascalCase, as Codex names them), each one relayed by bin/anvil-hook.
const HEADED_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PostToolUse', 'Stop', 'Interrupt', 'SessionEnd'];
const ROLLOUT_TAIL_BYTES = 512 * 1024;

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// The Codex model slug: the id after the prefix.
const codexSlug = (model) => String(model || '').slice(CODEX_PREFIX.length);

// A codex model must be codex/<slug> and one of the Codex ids Anvil lists (a 400 otherwise).
function checkModel(model) {
  if (!codexSlug(model)) throw fail(400, 'codex model name is empty');
  if (!PM_MODELS.includes(model)) throw fail(400, `unknown codex model: ${model}`);
}

// The env a Codex worker gets: only what the CLI needs. No Anvil token, URL or home, and none of the server's own env.
// CODEX_HOME holds the Codex login; only the codex child ever sees it.
function codexEnv(config) {
  return {
    ...programs.baseEnv(),
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME || os.homedir(),
    ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}),
    LANG: process.env.LANG || 'C.UTF-8',
  };
}

// The env a HEADED Codex agent gets: the headless set plus TERM, and the three ANVIL_* values its hooks need. ANVIL_TOKEN is the
// agent's narrow hook token (agents.hookToken), good only for POST /hook of this one agent, never a real Anvil token.
function codexHeadedEnv(config, agentId, hookToken) {
  return { ...codexEnv(config), TERM: 'xterm-256color', ANVIL_AGENT_ID: agentId, ANVIL_URL: config.url, ANVIL_TOKEN: hookToken };
}

// One `-c` override per hook event: hooks.<Event>=[{hooks=[{type="command",command="<repo>/bin/anvil-hook <Event>"}]}].
// Windows does not start a script by its first line, so there the command is node "<repo>/bin/anvil-hook" <Event>.
function hookOverrides(repoDir, platform = process.platform) {
  const bin = path.join(repoDir, 'bin', 'anvil-hook');
  const start = platform === 'win32' ? `node "${programs.shellPath(bin, platform)}"` : bin;
  return HEADED_HOOK_EVENTS.flatMap((ev) => ['-c', `hooks.${ev}=[{hooks=[{type="command",command=${JSON.stringify(`${start} ${ev}`)}}]}]`]);
}

// Codex asks "Trust this folder?" in a git folder it has not seen, and saves the answer in the shared CODEX_HOME config. An inline
// `projects` override trusts the agent's own folder for this session only (nothing is saved). A path with a quote or backslash
// gets no override (the question then shows in the agent's tab).
function trustOverride(projectPath, platform = process.platform) {
  // A Windows path is full of backslashes, which JSON.stringify escapes the way TOML reads them.
  const unusual = platform === 'win32' ? /["\n]/ : /["\\\n]/;
  if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath) || unusual.test(projectPath)) return [];
  return ['-c', `projects={${JSON.stringify(projectPath)}={trust_level="trusted"}}`];
}

// Argv (program first) that starts a headed Codex agent in tmux, with the task (if any) as the positional prompt. The inner
// `env -i` wipes everything tmux inherited (the server's own env may hold the real Anvil token) and passes back only the headed
// set; the values come from the tmux session env, so nothing but the program and its flags sits on the command line.
// On Windows the same is done by bin/anvil-clean-env.js.
// --dangerously-bypass-hook-trust skips the "hooks need review" screen without saving trust into the shared CODEX_HOME.
function codexHeadedArgv(bin, config, agent, task, perms = null, platform = process.platform) {
  const names = Object.keys(codexHeadedEnv(config, agent.id, ''));
  // The shell switch from the permissions (server/permissions.js). Nothing extra when no switches are given (all on).
  const cx = perms ? permissions.workerCodexFlags(perms, { headless: false }) : { flags: [] };
  const keep = names.map((n) => (n === 'TERM' ? 'TERM=xterm-256color' : `${n}="$${n}"`)).join(' ');
  const flags = [
    '--dangerously-bypass-hook-trust', '-s', 'workspace-write', '-a', 'on-request', '-m', codexSlug(agent.model),
    '-c', `model_reasoning_effort=${effortFor(agent.model, agent.effort)}`,
    '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    ...cx.flags,
    ...trustOverride(agent.projectPath, platform),
    ...hookOverrides(config.repoDir, platform),
    ...(task ? (task.startsWith('-') ? ['--', task] : [task]) : []),
  ];
  // Windows has no sh or env: a small Node script does the same (bin/anvil-clean-env.js).
  if (platform === 'win32') return [process.execPath, path.join(config.repoDir, 'bin', 'anvil-clean-env.js'), names.join(','), bin, ...flags];
  return ['/bin/sh', '-c', `exec env -i ${keep} "$0" "$@"`, bin, ...flags];
}

// The text of the last assistant message in a Codex rollout file (the hook's transcript_path), or ''. Only a file inside the
// Codex home is read, and only its tail. Used when a Stop hook has no last_assistant_message (a turn that ended after tools).
function lastRolloutText(file, codexHome) {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file)) return '';
    const home = path.resolve(codexHome || path.join(os.homedir(), '.codex')) + path.sep;
    if (!path.resolve(file).startsWith(home)) return '';
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    let text;
    try {
      const len = Math.min(size, ROLLOUT_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      let o;
      try {
        o = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const p = o && o.type === 'response_item' && o.payload;
      if (!p || p.type !== 'message' || p.role !== 'assistant' || !Array.isArray(p.content)) continue;
      const said = p.content.filter((c) => c && typeof c.text === 'string' && c.text.trim()).map((c) => c.text.trim()).join('\n');
      if (said) return said;
    }
  } catch {
    // no readable rollout: the caller keeps the last message it has
  }
  return '';
}

// Argv after the program for one Codex run. The sandbox is workspace-write (the run's cwd, the agent's own project folder, is
// its only writable place: /tmp and $TMPDIR are excluded, no network). `codex exec resume` takes no -s, so there the sandbox
// goes in as a config value. The prompt follows "--" so a message starting with "-" is not read as a flag.
function codexArgs(agent, prompt, threadId = null, perms = null) {
  // The switches (server/permissions.js): the shell off under runCommands off or ask, and on-request approval under startAgents
  // ask-edits. With no switches given (all on) the flags are exactly as before.
  const cx = perms ? permissions.workerCodexFlags(perms, { headless: true }) : { flags: [], approval: null };
  const flags = [
    '--json', '--skip-git-repo-check', '--ignore-user-config', '-m', codexSlug(agent.model),
    '-c', `model_reasoning_effort=${effortFor(agent.model, agent.effort)}`,
    '-c', `approval_policy=${cx.approval || 'never'}`,
    '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    ...cx.flags,
  ];
  const args = threadId
    ? ['exec', 'resume', ...flags, '-c', 'sandbox_mode="workspace-write"', threadId]
    : ['exec', ...flags, '-s', 'workspace-write'];
  args.push('--', prompt);
  return args;
}

// A failure text the PM can tell is a usage limit: the Codex text, led by "usage limit" when it is limit-like.
function failText(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim() || 'codex failed';
  return isLimitError(t) && !/usage limit/i.test(t) ? `Codex usage limit reached: ${t}` : t;
}

// What one Codex event means for a run, or null. Kinds: thread (id), message (text, final), done, failed (text), error (text,
// not the end of the turn: Codex also reports "reconnecting" this way).
function readEvent(ev) {
  if (!ev || typeof ev !== 'object' || !isCodexType(ev.type)) return null;
  const item = ev.item && typeof ev.item === 'object' ? ev.item : {};
  if (ev.type === 'thread.started') return typeof ev.thread_id === 'string' && /^[\w-]{1,100}$/.test(ev.thread_id) ? { kind: 'thread', id: ev.thread_id } : null;
  if (ev.type === 'item.completed' && item.type === 'agent_message') {
    return typeof item.text === 'string' && item.text.trim() ? { kind: 'message', text: item.text.trim(), final: item.phase === 'final_answer' } : null;
  }
  if (ev.type === 'turn.completed') return { kind: 'done' };
  if (ev.type === 'turn.failed') return { kind: 'failed', text: errorText(ev.error || ev) };
  if (ev.type === 'error') return { kind: 'error', text: errorText(ev) };
  return null;
}

const isCodexType = (t) => typeof t === 'string' && /^(thread|turn|item)\.|^error$/.test(t);

function errorText(e) {
  if (typeof e === 'string') return e;
  if (!e || typeof e !== 'object') return '';
  return String(e.message || (e.error && (e.error.message || e.error)) || '');
}

// Readable lines of one event for read_agent: the agent's words, and one line per tool or command. null when it is not a Codex event.
function humanLines(ev) {
  if (!ev || typeof ev !== 'object' || !isCodexType(ev.type)) return null;
  const item = ev.item && typeof ev.item === 'object' ? ev.item : {};
  if (ev.type === 'item.completed' && item.type === 'agent_message') return String(item.text || '').split('\n');
  if (ev.type === 'item.started' && item.type === 'command_execution') return [`$ ${String(item.command || '').replace(/\s+/g, ' ').slice(0, MAX_LINE)}`];
  if (ev.type === 'item.started' && (item.type === 'mcp_tool_call' || item.type === 'tool_call')) {
    return [`tool: ${[item.server, item.tool || item.name].filter(Boolean).join('/')}`];
  }
  if (ev.type === 'item.completed' && item.type === 'file_change') return ['tool: file_change'];
  return [];
}

module.exports = { checkModel, codexEnv, codexHeadedEnv, codexHeadedArgv, lastRolloutText, HEADED_HOOK_EVENTS, codexArgs, failText, readEvent, humanLines };
