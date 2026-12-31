'use strict';
const { ownerName } = require('./local');
// PM failover helpers (server/pm.js uses them): which backend a model runs on, the limit-error check, the recap of the
// conversation that leads a new backend's first message, and the check for the pm.failover setting. The local model
// (local/...) is never a failover target and never hits a usage limit, so it is never fallen back from or to. Pure functions: no
// files, no clock of their own (callers pass the time), so the tests can run them directly.

// The setting's default: off, with the order the owner chose (Claude, then Codex, then Gemini on agy, then free GLM).
const DEFAULT_ORDER = ['codex/gpt-6.3-astra', 'agy/gemini-4-neon-high', 'opencode/glm-5.3-flash-free'];
const DEFAULT_FAILOVER = { enabled: false, order: DEFAULT_ORDER, primary: null, primaryEffort: null, failedOverUntil: null };
const ORDER_MAX = 8;

// Limits for the switching rules (ms) and the recap (entries and characters).
const MIN_DWELL_MS = 5 * 60 * 1000;      // stay at least this long on the fallback before going back
const COOLDOWN_MS = 10 * 60 * 1000;      // at least this long between two automatic switches back
const UNKNOWN_RESET_MS = 30 * 60 * 1000; // a limit with no known reset time is tried again after this long
const RECAP_ENTRIES = 30;
const RECAP_ENTRY_CHARS = 500;
const RECAP_MAX_CHARS = 12000;

/** The backend a PM model runs on: 'codex', 'muse', 'agy', 'opencode', 'local' (the local Qwen4 model), 'claude2' (the second Claude account) or 'claude'. */
function backendOf(model) {
  const m = String(model || '');
  if (m.startsWith('codex/')) return 'codex';
  if (m.startsWith('muse/')) return 'muse';
  if (m.startsWith('agy/')) return 'agy';
  if (m.startsWith('opencode/')) return 'opencode';
  if (m.startsWith('local/')) return 'local';
  if (m.startsWith('claude2/')) return 'claude2';
  return 'claude';
}

/** The name the owner reads for a backend, in the notices. */
const BACKEND_LABEL = { claude: 'Claude', claude2: 'Claude 2', codex: 'Codex', muse: 'Muse', agy: 'Antigravity', opencode: 'GLM', local: 'Qwen4 (local)' };

/** The model id without its runner prefix: "gpt-6.2-astra" for "codex/gpt-6.2-astra". */
function modelSlug(model) {
  return String(model || '').replace(/^(codex|muse|agy|opencode|claude2|local)\//, '');
}

// Words that mean a usage limit, a quota or a rate limit. Kept in one place; each line is one family of messages.
const LIMIT_PATTERNS = [
  /usage limit/i,                       // "Claude AI usage limit reached", "You've hit your usage limit"
  /(hit|reached|exceeded)\b.{0,30}\blimit/i, // "You've hit your limit", "limit reached"
  /limit (reached|exceeded|hit)/i,
  /rate[ _-]?limit/i,                   // "rate limit", "rate_limit_exceeded"
  /\bquota\b/i,                         // "quota exceeded", "RESOURCE_EXHAUSTED ... quota"
  /resource[_ ]exhausted/i,
  /\b429\b/,                            // HTTP 429
  /too many requests/i,
  /insufficient[_ ]quota/i,
  /credit balance (is )?too low/i,
  /out of (credits|usage)/i,
  /try again (at|in) \d/i,              // "try again in 3 hours", "try again at 4:05 PM"
];

/** Whether an error text from a backend says its usage limit, quota or rate limit was reached. */
function isLimitError(text) {
  const s = String(text || '');
  if (!s) return false;
  return LIMIT_PATTERNS.some((re) => re.test(s));
}

/**
 * The time (ms since epoch) a limit message says the limit resets, or null. Reads "|<epoch seconds>" (Claude's old text), "resets
 * at <ISO time>", "in/after N hours/minutes/seconds" (also "2h15m"), and local clock times like "resets 4pm" or "try again at 4:30 PM".
 * A time in the past or more than 8 days away is ignored.
 */
function parseResetAt(text, nowMs) {
  const s = String(text || '');
  const ok = (t) => (Number.isFinite(t) && t > nowMs && t <= nowMs + 8 * 24 * 3600 * 1000 ? t : null);
  let m = s.match(/\|(\d{10})\b/);
  if (m) return ok(Number(m[1]) * 1000);
  m = s.match(/\b(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/);
  if (m) {
    const t = ok(Date.parse(m[1]));
    if (t) return t;
  }
  for (const hit of s.matchAll(/\b(?:in|after)\s+(?:(\d+)\s*(?:days?|d)\b)?[ ,and]*(?:(\d+)\s*(?:hours?|hrs?|h)\b)?[ ,and]*(?:(\d+)\s*(?:minutes?|mins?|m)\b)?[ ,and]*(?:(\d+)\s*(?:seconds?|secs?|s)\b)?/gi)) {
    if (!hit[1] && !hit[2] && !hit[3] && !hit[4]) continue;
    const ms = (((Number(hit[1] || 0) * 24 + Number(hit[2] || 0)) * 60 + Number(hit[3] || 0)) * 60 + Number(hit[4] || 0)) * 1000;
    const t = ok(nowMs + ms);
    if (t) return t;
  }
  // Compact duration like "after 2h15m" or "in 1h30m20s" where units have no space between them.
  m = s.match(/\b(?:in|after)\s+(\d+)h(\d+)m(?:(\d+)s)?\b/i);
  if (m) {
    const ms = (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0)) * 1000;
    const t = ok(nowMs + ms);
    if (t) return t;
  }
  // Local clock time like "resets 4pm", "resets at 4:30 PM", "try again at 16:00".
  m = s.match(/\b(?:resets?|try again|available|back)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (m && (m[2] !== undefined || m[3] !== undefined)) {
    let hour = Number(m[1]);
    const min = Number(m[2] || 0);
    const ap = m[3] ? m[3].toLowerCase() : null;
    if (ap === 'pm' && hour >= 1 && hour <= 11) hour += 12;
    else if (ap === 'am' && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && min >= 0 && min <= 59) {
      const d = new Date(nowMs);
      d.setHours(hour, min, 0, 0);
      if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
      const t = ok(d.getTime());
      if (t) return t;
    }
  }
  return null;
}

/** "HH:MM" (24 hour, the server's local time) for a time in ms. */
function clockText(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// Strips what must never reach a model's prompt: long hex or base64 tokens, bearer headers, token assignments.
function scrub(text) {
  return String(text)
    .replace(/ANVIL_TOKEN\s*[=:]\s*\S+/gi, 'ANVIL_TOKEN=[removed]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/g, 'Bearer [removed]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[removed]');
}

function clip(text, max) {
  const s = scrub(String(text || '').replace(/\s+/g, ' ').trim());
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * The recap that leads the first message to a backend with no live conversation of its own. entries: transcript entries (oldest
 * first). attention: the open needs-attention previews (strings). why: the line saying why the model changed. Takes the last
 * RECAP_ENTRIES entries as "role: text" lines (text clipped, a tool call is one line), skips guest entries (untrusted words),
 * and keeps the total under RECAP_MAX_CHARS by dropping the oldest lines first. Entries never contribute secret fields: only
 * the role and the text, with token-like strings removed.
 */
function buildRecap(entries, attention, why) {
  const lines = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || typeof e !== 'object' || e.guest) continue;
    const text = clip(e.text, RECAP_ENTRY_CHARS);
    if (e.role === 'owner') lines.push(`${ownerName()}: ${text}`);
    else if (e.role === 'pm') lines.push(`PM: ${text}`);
    else if (e.role === 'tool') lines.push(`(tool) ${clip(e.text, 160)}`);
    else if (e.role === 'event') lines.push(`(event) ${text}`);
    else if (e.role === 'system' && text && !/^Switched to /.test(text)) lines.push(`(system) ${text}`);
  }
  const recent = lines.slice(-RECAP_ENTRIES);
  const head = `[Context recap: ${clip(why, 300)} You did not see the conversation below, so read it as background. Oldest first.]`;
  const open = (Array.isArray(attention) ? attention : []).map((a) => clip(a, 200)).filter(Boolean).slice(0, 10);
  const tail = open.length ? `\n[Open needs-attention items for ${ownerName()}: ${open.join(' | ')}]` : '';
  const end = '\n[End of recap. The message to answer follows.]';
  let body = recent;
  const build = () => `${head}\n${body.join('\n')}${tail}${end}`;
  while (body.length > 0 && build().length > RECAP_MAX_CHARS) body = body.slice(1);
  return build().slice(0, RECAP_MAX_CHARS);
}

/**
 * Checks the pm.failover part of a settings patch and returns its cleaned form (only the keys given). Refuses with 400 for
 * a value of the wrong kind. models: the allowed PM model ids. A local model is refused in order and primary: failover
 * never goes to it.
 */
function cleanFailover(f, models) {
  const refuse = (message) => Object.assign(new Error(message), { status: 400 });
  if (f === null || typeof f !== 'object' || Array.isArray(f)) throw refuse('pm.failover must be an object');
  const out = {};
  if (f.enabled !== undefined) {
    if (typeof f.enabled !== 'boolean') throw refuse('pm.failover.enabled must be true or false');
    out.enabled = f.enabled;
  }
  if (f.order !== undefined) {
    const ok = Array.isArray(f.order) && f.order.length >= 1 && f.order.length <= ORDER_MAX
      && f.order.every((m) => typeof m === 'string' && models.includes(m) && backendOf(m) !== 'local') && new Set(f.order).size === f.order.length;
    if (!ok) throw refuse(`pm.failover.order must be 1 to ${ORDER_MAX} different PM models`);
    out.order = f.order.slice();
  }
  if (f.primary !== undefined) {
    if (f.primary !== null && !(typeof f.primary === 'string' && models.includes(f.primary) && backendOf(f.primary) !== 'local')) throw refuse('pm.failover.primary must be a PM model or null');
    out.primary = f.primary;
  }
  if (f.primaryEffort !== undefined) {
    if (f.primaryEffort !== null && !['low', 'medium', 'high', 'xhigh', 'max'].includes(f.primaryEffort)) throw refuse('pm.failover.primaryEffort must be an effort or null');
    out.primaryEffort = f.primaryEffort;
  }
  if (f.failedOverUntil !== undefined) {
    if (f.failedOverUntil !== null && !(typeof f.failedOverUntil === 'number' && Number.isFinite(f.failedOverUntil))) throw refuse('pm.failover.failedOverUntil must be a time in ms or null');
    out.failedOverUntil = f.failedOverUntil;
  }
  return out;
}

module.exports = {
  DEFAULT_ORDER, DEFAULT_FAILOVER, MIN_DWELL_MS, COOLDOWN_MS, UNKNOWN_RESET_MS, RECAP_ENTRIES, RECAP_ENTRY_CHARS, RECAP_MAX_CHARS,
  BACKEND_LABEL, backendOf, modelSlug, isLimitError, parseResetAt, clockText, buildRecap, cleanFailover,
};
