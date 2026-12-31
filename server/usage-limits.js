'use strict';
// Usage-limit handling, per-carrier concurrency caps, and headed Antigravity (agy) idle detection.
// Pure helpers reusing server/pm-failover.js, server/carrier.js, server/agent-choice.js, server/tmux.js and server/usage.js.
const { isLimitError, parseResetAt, UNKNOWN_RESET_MS } = require('./pm-failover');
const { carrierOf, CARRIER_LABEL } = require('./carrier');
const { parseChoice } = require('./agent-choice');
const { promptBoxText, isQueuedScreen } = require('./tmux');
const { parseAgyQuotaReset } = require('./usage');

const DEFAULT_MAX_PER_CARRIER = {
  claude: 4,
  claude2: 4,
  codex: 4,
  agy: 3,
  muse: 3,
  opencode: 2,
};

const KNOWN_CARRIERS = Object.keys(DEFAULT_MAX_PER_CARRIER);

// Options on a usage-limit menu that Anvil must NEVER choose (anything involving upgrading, credits, billing or extra paid usage).
const FORBIDDEN_LIMIT_OPTION_RE = /\b(upgrade|extra\s+usage|buy|credits?|billing|pay|paid|plan|subscribe|subscription|top[ -]?up|add\s+funds|purchase|pro\s+plan|max\s+plan|switch\s+to\s+extra|enable\s+extra|overage)\b/i;

// Options on a usage-limit menu that safely dismiss or wait without spending money or changing plan.
const SAFE_DISMISS_OPTION_RE = /\b(stop\s+and\s+wait|wait\s+for.*reset|dismiss|cancel|close|not\s+now|no\s+thanks|later|back|exit|continue\s+without|keep\s+waiting)\b/i;

// Headed agy TUI lines that indicate the agent is still actively working (not idle):
// - interrupt/cancel hint
// - any non-blank Braille spinner character (covers both 6-dot ⠋..⠏ and 8-dot ⣾⣽⣻⢿⡿⣟⣯⣷ frames)
// - standard busy verbs with ellipsis ("Thinking...", "Working…")
// - a long thinking/status line ending with ellipsis + elapsed duration (e.g. "... 18s", "… 1m 12s")
// - a queued-message indicator line below/around the prompt (e.g. "Queued: ...", "1 queued", "Press up to edit queued messages")
const AGY_BUSY_RE = /esc\s+to\s+(?:cancel|interrupt)|[\u2801-\u28ff]|\b(?:Thinking|Working|Generating|Running|Searching|Reading|Editing|Executing|Planning)\b(?:\.{2,3}|…)|(?:\.{2,3}|…)\s*\d+\s*[smh]\b/i;
const AGY_QUEUED_LINE_RE = /^\s*(?:[↳└├•]\s*)?(?:queued(?:\s+messages?)?\s*:|\(\s*queued\s*\)|queued\s*\(\d+\))/im;

// Background-only wait indicator on a headed CLI screen (e.g. "1 background task", "running in background", "waiting for background").
const BACKGROUND_WAIT_RE = /\b(?:\d+\s+background\s+(?:tasks?|shells?|agents?|jobs?)|running\s+in\s+(?:the\s+)?background|waiting\s+(?:on|for)\s+(?:a\s+)?background|background\s+(?:task|agent|job|shell)s?\s+running)\b/i;

// Prompt/question cues in an agent's last message so short owner answers bypass the carrier cap immediately.
const QUESTION_PROMPT_RE = /\?[\s"'`)*_\]]*$/;
const CONFIRM_PROMPT_RE = /\b(?:please\s+confirm|do\s+you\s+want|should\s+i|would\s+you\s+like|which\s+(?:option|one)|proceed\??|continue\??|approve\??|y\/n|yes\/no|allow\s+this|grant\s+permission)\b/i;
const SHORT_ANSWER_MAX_CHARS = 240;
// Box rule line (matches tmux.js / agent-choice.js).
const RULE_RE = /^\s*─{20,}\s*$/u;

/**
 * Detects whether a message, stderr or screen contains a carrier usage limit, and parses its reset time.
 * Reuses pm-failover.js (isLimitError, parseResetAt) and usage.js (parseAgyQuotaReset).
 * Returns { limited: true, resetAt, resetEstimated, reason } or null.
 */
function detectLimit(text, nowMs = Date.now(), opts = {}) {
  const s = String(text || '');
  const agyQuota = opts.payload ? parseAgyQuotaReset(opts.payload, nowMs) : null;
  const matched = isLimitError(s) || Boolean(agyQuota);
  if (!matched) return null;

  let resetAt = parseResetAt(s, nowMs);
  if (!resetAt && agyQuota && agyQuota.resetsAt) {
    const parsed = Date.parse(agyQuota.resetsAt);
    if (Number.isFinite(parsed) && parsed > nowMs) resetAt = parsed;
  }
  const resetEstimated = !resetAt;
  if (!resetAt) resetAt = nowMs + UNKNOWN_RESET_MS;

  const line = s.split('\n').map((l) => l.trim()).find((l) => isLimitError(l)) || (agyQuota && agyQuota.reason) || s.trim().slice(0, 200);
  return { limited: true, resetAt, resetEstimated, reason: line.slice(0, 240) };
}

/** True when a choice option label asks to upgrade, buy credits, or enable paid extra usage. */
function isForbiddenLimitOption(label) {
  return FORBIDDEN_LIMIT_OPTION_RE.test(String(label || ''));
}

/** True when a parsed menu (from parseChoice) is a carrier usage-limit menu. */
function isLimitMenu(menu, screen = '') {
  if (!menu || !Array.isArray(menu.options) || menu.options.length < 2) return false;
  if (isLimitError(menu.question)) return true;
  const hasUpgradeOrReset = menu.options.some((o) => isForbiddenLimitOption(o.label) || /limit\s+to\s+reset/i.test(o.label));
  if (hasUpgradeOrReset && isLimitError(screen)) return true;
  return false;
}

/**
 * Picks a safe non-spending dismiss/wait option from a usage-limit menu, or null if none is guaranteed safe.
 * Never returns an option matching FORBIDDEN_LIMIT_OPTION_RE.
 */
function safeDismissOption(menu) {
  if (!menu || !Array.isArray(menu.options)) return null;
  for (const o of menu.options) {
    if (!o || typeof o.label !== 'string') continue;
    if (isForbiddenLimitOption(o.label)) continue;
    if (SAFE_DISMISS_OPTION_RE.test(o.label)) return { n: o.n, label: o.label };
  }
  return null;
}

/** Counts actively running ('working' or 'starting', non-shell, not background-only) agents per carrier. */
function countRunningByCarrier(agentsList, excludeId = null) {
  const counts = {};
  for (const a of Array.isArray(agentsList) ? agentsList : []) {
    if (!a || a.shell || a.id === excludeId) continue;
    if (a.backgroundOnly === true) continue;
    if (a.status !== 'working' && a.status !== 'starting') continue;
    const c = carrierOf(a.model);
    counts[c] = (counts[c] || 0) + 1;
  }
  return counts;
}

/**
 * True when a headed agent's screen shows no foreground active turn (no spinner/busy line, empty prompt box)
 * and only waits on a background task/shell/agent. Such an agent must not consume a carrier cap slot.
 */
function isBackgroundWaitScreen(screen) {
  const s = String(screen || '');
  if (!s.trim()) return false;
  if (isAgyBusyScreen(s)) return false;
  if (!BACKGROUND_WAIT_RE.test(s)) return false;
  const box = promptBoxText(s);
  return box === '' || box === null;
}

/**
 * True when `message` is a short answer to an agent waiting on a permission prompt, choice menu, or question.
 * Those answers always go through immediately without waiting in the carrier-cap queue.
 */
function isShortAnswerToPrompt(agent, message) {
  if (!agent) return false;
  const trimmed = String(message == null ? '' : message).trim();
  if (!trimmed) return false;
  if (agent.status === 'attention') return true;
  if (agent.status !== 'waiting') return false;
  if (trimmed.length > SHORT_ANSWER_MAX_CHARS) return false;
  if (agent.attention && String(agent.attention).trim()) return true;
  const last = String(agent.lastMessage || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!last.length) return false;
  const tailLine = last[last.length - 1];
  const tailBlock = last.slice(-3).join('\n');
  return QUESTION_PROMPT_RE.test(tailLine) || CONFIRM_PROMPT_RE.test(tailBlock);
}

/**
 * Checks whether starting or waking an agent on `carrier` would exceed the configured per-carrier cap.
 * Returns { capped: false, running, cap, carrier } or { capped: true, running, cap, carrier, message }.
 */
function checkCarrierCap(carrier, agentsList, maxPerCarrier, excludeId = null) {
  const caps = maxPerCarrier && typeof maxPerCarrier === 'object' ? maxPerCarrier : DEFAULT_MAX_PER_CARRIER;
  const cap = Object.prototype.hasOwnProperty.call(caps, carrier) ? caps[carrier] : DEFAULT_MAX_PER_CARRIER[carrier];
  const counts = countRunningByCarrier(agentsList, excludeId);
  const running = counts[carrier] || 0;
  if (!Number.isInteger(cap) || cap <= 0) return { capped: false, running, cap: null, carrier };
  if (running >= cap) {
    const label = CARRIER_LABEL[carrier] || carrier;
    return {
      capped: true,
      running,
      cap,
      carrier,
      message: `Carrier cap reached for ${label}: ${running} of ${cap} agents are already running. Wait for one to finish or raise agents.maxPerCarrier in Settings.`,
    };
  }
  return { capped: false, running, cap, carrier };
}

/**
 * Picks the first owner-approved fallback model whose carrier is not limited and has cap room.
 * Only ever returns a model explicitly listed in `approvedModels`. Returns null when none is usable.
 */
function pickApprovedFallback(limitedCarrier, approvedModels, limitedSet, agentsList, maxPerCarrier, excludeId = null) {
  if (!Array.isArray(approvedModels) || approvedModels.length === 0) return null;
  const limited = limitedSet instanceof Set ? limitedSet : new Set();
  for (const model of approvedModels) {
    if (typeof model !== 'string' || !model.trim()) continue;
    const c = carrierOf(model);
    if (c === limitedCarrier || c === 'local' || limited.has(c)) continue;
    if (checkCarrierCap(c, agentsList, maxPerCarrier, excludeId).capped) continue;
    return model;
  }
  return null;
}

/** True when a headed Antigravity (agy) TUI capture shows active work (spinner / elapsed thinking line / cancel hint / queued message). */
function isAgyBusyScreen(screen) {
  const lines = String(screen || '').split('\n');
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end -= 1;
  const tail = lines.slice(Math.max(0, end - 18), end).join('\n');
  return AGY_BUSY_RE.test(tail) || isQueuedScreen(tail) || AGY_QUEUED_LINE_RE.test(tail);
}

/**
 * True when a headed Antigravity (agy) TUI capture is sitting at its empty idle prompt box
 * (not busy, no pending choice menu, no typed unsent text).
 */
function isAgyIdleScreen(screen) {
  const s = String(screen || '');
  if (!s.trim()) return false;
  if (parseChoice(s)) return false;
  if (isAgyBusyScreen(s)) return false;
  return promptBoxText(s) === '';
}

/**
 * Extracts the latest assistant reply drawn above agy's input box on a captured tmux screen.
 * Walks upward from the top rule of the input box until the previous user prompt (`> ...`) or startup banner.
 */
function extractAgyLastReply(screen) {
  const lines = String(screen || '').split('\n');
  let bottom = -1;
  let top = -1;
  for (let i = lines.length - 1; i >= 0 && top < 0; i -= 1) {
    if (!RULE_RE.test(lines[i])) continue;
    if (bottom < 0) bottom = i;
    else top = i;
  }
  if (top <= 0) return '';
  const collected = [];
  for (let i = top - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trimEnd();
    const clean = trimmed.trim();
    if (!clean) {
      if (collected.length) collected.push('');
      continue;
    }
    if (/^[❯>]\s+\S/.test(clean)) break;
    if (/^Antigravity CLI\b/i.test(clean) || /^resumed conversation:/i.test(clean)) break;
    if (RULE_RE.test(trimmed)) break;
    collected.push(trimmed);
  }
  collected.reverse();
  while (collected.length && !collected[0].trim()) collected.shift();
  while (collected.length && !collected[collected.length - 1].trim()) collected.pop();
  return collected.join('\n').trim();
}

module.exports = {
  DEFAULT_MAX_PER_CARRIER,
  KNOWN_CARRIERS,
  FORBIDDEN_LIMIT_OPTION_RE,
  SAFE_DISMISS_OPTION_RE,
  detectLimit,
  isForbiddenLimitOption,
  isLimitMenu,
  safeDismissOption,
  countRunningByCarrier,
  checkCarrierCap,
  pickApprovedFallback,
  isBackgroundWaitScreen,
  isShortAnswerToPrompt,
  isAgyBusyScreen,
  isAgyIdleScreen,
  extractAgyLastReply,
};
