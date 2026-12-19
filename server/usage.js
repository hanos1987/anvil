'use strict';
// Usage meter: asks each AI provider how much allowance is left, and checks the local model servers and GPUs.
// Keys are read from their files at fetch time and kept only in memory. They never reach a log, an error or a snapshot.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const FETCH_MS = 10000;
const LOCAL_MS = 2000;
const RETRY_MS = 60000; // first retry after a failure; the wait doubles up to the provider's interval
const MAX_RETRY_AFTER_MS = 3600000; // a 429 Retry-After is honoured, up to an hour
const REFRESH_GAP_MS = 15000; // refresh() skips a provider that ran this recently
const RECHECK_MS = 60000; // how often a provider that is not there (no key, no tool) is looked for again
const HOUR_MS = 3600000;
const AGY_FIVE_HOURS_MS = 5 * HOUR_MS;
const AGY_SEVEN_DAYS_MS = 7 * 24 * HOUR_MS;
const AGY_MAX_RESET_MS = 14 * 24 * HOUR_MS; // ignore nonsensical reset durations longer than two weeks
const CODEX_MS = 20000; // the whole `codex app-server` exchange
const AGY_USAGE_MS = 8000; // `agy usage --json` takes about 2 s
const AGY_MAX_EVENTS = 10000; // cap stored turn events so agy-usage.json never grows unbounded

const DEFAULTS = {
  claudeCredentials: path.join(os.homedir(), '.claude', '.credentials.json'),
  claude2Credentials: null, // null: <config.claude2Dir>/.credentials.json (the second Claude account)
  anthropicBase: 'https://api.anthropic.com',
  agyBin: null,
  agyUsageFile: null,
  codexBin: 'codex',
  codexHome: null, // null: the config's codexHome, else the Codex CLI's own folder (~/.codex)
  codexTimeoutMs: CODEX_MS,
  openrouterKeyFiles: [path.join(os.homedir(), '.openrouter_key')],
  openrouterBase: 'https://openrouter.ai',
  runpodKeyFile: path.join(os.homedir(), '.runpod_key'),
  runpodUrl: 'https://api.runpod.io/graphql',
  elevenlabsKeyFile: path.join(os.homedir(), 'elevenlabs.key'),
  elevenlabsBase: 'https://api.elevenlabs.io',
  opencodeBin: 'opencode',
  opencodeConfigs: [path.join(os.homedir(), '.config', 'opencode', 'opencode.json'), path.join(os.homedir(), '.config', 'opencode', 'opencode.jsonc')],
  metaKeyFile: path.join(os.homedir(), '.config', 'opencode', 'meta-api-key'),
  nvidiaSmi: 'nvidia-smi',
  localHost: '127.0.0.1',
};

const SEVERITIES = ['normal', 'warning', 'critical'];
const OPENCODE_NOTE = 'opencode free tier · no usage API';
const AGY_NOTE = 'local tracking · 5h & 7d rolling';
const AGY_QUOTA_RE = /\b429\b|resource[_\s-]?exhausted|quota|rate[\s_-]?limit|too many requests|exhausted/i;
const AGY_ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/;
const AGY_DELAY_CUE_RE = /(?:reset(?:s|ting)?\s+(?:after|in)|retry[\s_-]*after[:\s=]*|try again in|available in|quotaResetDelay["':\s=]+)([^\n,;.)"]{1,60})/i;
const AGY_DURATION_PART_RE = /(\d+(?:\.\d+)?)\s*(days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|d|h|m|s)(?![a-z])/gi;

// Plain helpers used by the fetchers below.

// Is there a value at this path (a file or a folder)?
const exists = (file) => fs.existsSync(file);

// The text of a file, or '' when it cannot be read. Errors are not passed on, since they can show file contents.
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    return '';
  }
}

// The parsed JSON object in a file, or null when it is missing or not an object.
function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isObject(value) ? value : null;
  } catch (e) {
    return null;
  }
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// A finite number, or null. Accepts numbers and numeric strings.
function num(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

// An ISO time string, or null when the value is not a time.
function iso(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const stamp = () => new Date().toISOString();

// A short, expected failure. Its message is shown as it is, so it never holds a key or a reply body.
function fail(message, extra = {}) {
  return Object.assign(new Error(message), { usage: true }, extra);
}

// One request with a timeout. Resolves { status, retryAfter, data }; data is the parsed JSON or null.
// Network problems and timeouts become short errors.
async function call(url, { method = 'GET', headers = {}, body, ms = FETCH_MS } = {}) {
  try {
    const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(ms) });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = null;
    }
    const after = Number(res.headers.get('retry-after'));
    return { status: res.status, retryAfter: after > 0 ? after : null, data };
  } catch (e) {
    throw fail(e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'network error');
  }
}

// Throws the short HTTP error for any reply that is not 200.
function checkStatus(r) {
  if (r.status !== 200) throw fail(`HTTP ${r.status}`, { retryAfter: r.status === 429 ? r.retryAfter : null });
}

// The plan name from the Claude credentials, e.g. 'Max 20x' or 'Pro'.
function claudePlan(oauth) {
  const sub = String(oauth.subscriptionType || '').trim();
  if (!sub) return null;
  const tier = String(oauth.rateLimitTier || '');
  if (sub === 'max' && tier.includes('max_20x')) return 'Max 20x';
  if (sub === 'max' && tier.includes('max_5x')) return 'Max 5x';
  return sub.charAt(0).toUpperCase() + sub.slice(1);
}

// One limit window, in the shape the page uses.
function windowOf(label, percent, resets, severity) {
  return { label, percent: num(percent), resetsAt: iso(resets), severity: SEVERITIES.includes(severity) ? severity : null };
}

// The label for one entry of the Claude limits list, or null for a kind we do not show.
function claudeLabel(l) {
  if (!isObject(l)) return null;
  if (l.kind === 'session') return '5h';
  if (l.kind === 'weekly_all') return '7d';
  const name = l.kind === 'weekly_scoped' && l.scope && l.scope.model && l.scope.model.display_name;
  return typeof name === 'string' && name ? `7d ${name}` : null;
}

// The windows from a Claude usage reply. Older replies have only five_hour and seven_day.
function claudeWindows(d) {
  const out = [];
  if (Array.isArray(d.limits)) {
    for (const l of d.limits) {
      const label = claudeLabel(l);
      if (label) out.push(windowOf(label, l.percent, l.resets_at, l.severity));
    }
    return out;
  }
  if (isObject(d.five_hour)) out.push(windowOf('5h', d.five_hour.utilization, d.five_hour.resets_at, null));
  if (isObject(d.seven_day)) out.push(windowOf('7d', d.seven_day.utilization, d.seven_day.resets_at, null));
  return out;
}

// ---- Codex rate limits (from `codex app-server`) --------------------------------------------------

// One Codex window (usedPercent and resetsAt in unix seconds) in the page's shape, or null when it has no percent.
function codexWindow(label, w) {
  if (!isObject(w) || num(w.usedPercent) === null) return null;
  const secs = num(w.resetsAt);
  return windowOf(label, w.usedPercent, secs === null ? null : secs * 1000, null);
}

// What we keep from the rateLimits reply: the two windows, the plan name and whether a limit was hit. Nothing else
// (no account id, no credits) is copied, so nothing else can reach a snapshot or a log.
function codexLimits(rl) {
  if (!isObject(rl)) return null;
  const windows = [codexWindow('5h', rl.primary), codexWindow('7d', rl.secondary)].filter(Boolean);
  if (!windows.length) return null;
  const plan = typeof rl.planType === 'string' && /^[\w .-]{1,30}$/.test(rl.planType) ? rl.planType : null;
  return { plan, windows, limited: rl.rateLimitReachedType !== null && rl.rateLimitReachedType !== undefined && rl.rateLimitReachedType !== false };
}

// ---- Gemini / Antigravity real quota (from `agy usage --json`) ------------------------------------

// The label for an agy bucket window, or null for one we do not show.
const agyWindowLabel = (w) => (w === '5h' ? '5h' : w === 'weekly' ? '7d' : null);

// The quota groups from the agy usage JSON: [{ name, windows: [{ label, percent, resetsAt }] }], 5h first. Null when the
// reply has no usable bucket. Used percent is 100 minus the remaining share.
function agyQuotaGroups(d) {
  const groups = isObject(d) && isObject(d.command) && isObject(d.command.data) ? d.command.data.groups : null;
  if (!Array.isArray(groups)) return null;
  const out = [];
  for (const g of groups) {
    if (!isObject(g) || typeof g.name !== 'string' || !Array.isArray(g.buckets)) continue;
    const windows = [];
    for (const b of g.buckets) {
      const label = isObject(b) ? agyWindowLabel(b.window) : null;
      const rem = isObject(b) ? num(b.remaining_fraction) : null;
      if (!label || rem === null) continue;
      windows.push(windowOf(label, Math.round((1 - Math.max(0, Math.min(1, rem))) * 100), b.reset_time, null));
    }
    windows.sort((a, b) => (a.label === '5h' ? -1 : 1) - (b.label === '5h' ? -1 : 1));
    if (windows.length) out.push({ name: g.name.slice(0, 60), windows });
  }
  return out.length ? out : null;
}

// ---- Gemini / Antigravity (agy) local usage tracking ----------------------------------------------

// Strips any leading "agy/" prefix from a model id.
function cleanAgyModel(model) {
  return String(model || '').replace(/^agy\//i, '').trim();
}

// Maps an agy model id (with or without "agy/") to its display family. Neon and Carbon are the primary Gemini 4 families.
function agyFamily(model) {
  const m = cleanAgyModel(model).toLowerCase();
  if (m.includes('neon')) return { id: 'neon', label: 'Neon' };
  if (m.includes('carbon') || m === 'gemini-pro-orchestrator') return { id: 'carbon', label: 'Carbon' };
  if (m.includes('argon')) return { id: 'argon', label: 'Argon' };
  if (m.includes('hydrogen')) return { id: 'hydrogen', label: 'Hydrogen' };
  if (m.includes('flash')) return { id: 'flash', label: 'Flash' };
  return { id: 'other', label: 'Other' };
}

// Extracts non-negative integer token and turn counts from an agy JSON result payload or usage block.
function extractAgyUsage(usage, numTurns) {
  const u = isObject(usage) ? usage : {};
  const inRaw = num(u.input_tokens) ?? num(u.prompt_tokens) ?? num(u.inputTokens);
  const outRaw = num(u.output_tokens) ?? num(u.completion_tokens) ?? num(u.outputTokens);
  const totRaw = num(u.total_tokens) ?? num(u.totalTokens);
  const inputTokens = inRaw !== null && inRaw > 0 ? Math.round(inRaw) : 0;
  const outputTokens = outRaw !== null && outRaw > 0 ? Math.round(outRaw) : 0;
  const totalTokens = totRaw !== null && totRaw >= 0 ? Math.round(totRaw) : inputTokens + outputTokens;
  const turnsRaw = num(numTurns);
  const turns = turnsRaw !== null && turnsRaw >= 0 ? Math.round(turnsRaw) : 1;
  return { inputTokens, outputTokens, totalTokens, turns };
}

// Parses a duration string like "3h42m15s", "2h 15m", "1 hour 20 minutes", or "45s" into milliseconds, or null.
function parseDurationMs(text) {
  const s = String(text || '');
  let total = 0;
  let matched = false;
  AGY_DURATION_PART_RE.lastIndex = 0;
  for (const m of s.matchAll(AGY_DURATION_PART_RE)) {
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) continue;
    const unit = m[2].toLowerCase();
    matched = true;
    if (unit.startsWith('d')) total += val * 24 * HOUR_MS;
    else if (unit.startsWith('h')) total += val * HOUR_MS;
    else if (unit.startsWith('m')) total += val * 60000;
    else if (unit.startsWith('s')) total += val * 1000;
  }
  return matched && total > 0 && total <= AGY_MAX_RESET_MS ? Math.round(total) : null;
}

// Looks for a future quota reset timestamp in an agy error object or error text (429 / RESOURCE_EXHAUSTED).
// Returns { resetsAt, reason } or null. Reason is fixed text so nothing from a raw response leaks into storage or UI.
function parseAgyQuotaReset(input, nowMs = Date.now()) {
  const futureIso = (val) => {
    const s = iso(val);
    if (!s) return null;
    const t = Date.parse(s);
    return t > nowMs && t <= nowMs + AGY_MAX_RESET_MS ? s : null;
  };
  const futureDelay = (ms) => (ms && ms > 0 && ms <= AGY_MAX_RESET_MS ? new Date(nowMs + ms).toISOString() : null);

  // 1. Check structured fields if an object was supplied (result payload, error event, nested error/details).
  const objs = [];
  if (isObject(input)) {
    objs.push(input);
    if (isObject(input.error)) objs.push(input.error);
    if (isObject(input.details)) objs.push(input.details);
    if (isObject(input.payload)) {
      objs.push(input.payload);
      if (isObject(input.payload.error)) objs.push(input.payload.error);
    }
  }
  for (const obj of objs) {
    for (const key of ['resets_at', 'reset_at', 'resetsAt', 'resetAt', 'quotaResetTimeStamp', 'quota_reset_timestamp', 'resetTime']) {
      const s = futureIso(obj[key]);
      if (s) return { resetsAt: s, reason: 'Quota exceeded (429)' };
    }
    for (const key of ['quotaResetDelay', 'quota_reset_delay', 'reset_in', 'resetIn']) {
      if (typeof obj[key] === 'string') {
        const s = futureDelay(parseDurationMs(obj[key]));
        if (s) return { resetsAt: s, reason: 'Quota exceeded (429)' };
      }
    }
    for (const key of ['retry_after', 'retryAfter', 'retry_after_seconds']) {
      const sec = num(obj[key]);
      if (sec !== null && sec > 0) {
        const s = futureDelay(sec * 1000);
        if (s) return { resetsAt: s, reason: 'Quota exceeded (429)' };
      }
    }
  }

  // 2. Inspect error text (only when it actually indicates a 429 / quota / rate-limit error).
  const pieces = [];
  if (typeof input === 'string') pieces.push(input);
  else if (isObject(input)) {
    for (const src of objs) {
      for (const key of ['error', 'message', 'response', 'stderr', 'status']) {
        if (typeof src[key] === 'string' && src[key].trim()) pieces.push(src[key]);
      }
    }
  }
  const text = pieces.join('\n');
  if (!text || !AGY_QUOTA_RE.test(text)) return null;

  const isoMatch = AGY_ISO_RE.exec(text);
  if (isoMatch) {
    const s = futureIso(isoMatch[0]);
    if (s) return { resetsAt: s, reason: 'Quota exceeded (429)' };
  }
  const cueMatch = AGY_DELAY_CUE_RE.exec(text);
  if (cueMatch) {
    const ms = parseDurationMs(cueMatch[1]);
    if (ms) return { resetsAt: futureDelay(ms), reason: 'Quota exceeded (429)' };
    const plainSec = /^\s*(\d+)\s*$/.exec(cueMatch[1]);
    if (plainSec) {
      const s = futureDelay(Number(plainSec[1]) * 1000);
      if (s) return { resetsAt: s, reason: 'Quota exceeded (429)' };
    }
  }
  return null;
}

// Reads the persisted agy usage store, returning an empty store when missing or unreadable.
function readAgyStore(file) {
  const raw = readJson(file);
  const events = raw && Array.isArray(raw.events) ? raw.events.filter((e) => isObject(e) && iso(e.ts)) : [];
  const quotas = raw && isObject(raw.quotas) ? { ...raw.quotas } : {};
  return { version: 1, events, quotas };
}

// Drops events older than 7 days and expired quota resets so the persisted file stays small and bounded.
function pruneAgyStore(data, nowMs = Date.now()) {
  const cutoff = nowMs - AGY_SEVEN_DAYS_MS;
  const maxTs = nowMs + 60000;
  let events = (data.events || []).filter((e) => {
    const t = Date.parse(e.ts);
    return !Number.isNaN(t) && t >= cutoff && t <= maxTs;
  });
  if (events.length > AGY_MAX_EVENTS) events = events.slice(-AGY_MAX_EVENTS);
  const quotas = {};
  for (const [fam, q] of Object.entries(data.quotas || {})) {
    if (!isObject(q)) continue;
    const s = iso(q.resetsAt);
    if (s && Date.parse(s) > nowMs) quotas[fam] = { ...q, resetsAt: s };
  }
  return { version: 1, events, quotas };
}

// Writes the persisted agy usage store atomically (private temp file + rename).
function writeAgyStore(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

// Aggregates rolling 5-hour and 7-day tokens and turn counts across all agy models and per model family (Neon / Carbon first).
function summarizeAgyUsage(data, nowMs = Date.now()) {
  const cut5h = nowMs - AGY_FIVE_HOURS_MS;
  const cut7d = nowMs - AGY_SEVEN_DAYS_MS;
  const w5h = { tokens: 0, inputTokens: 0, outputTokens: 0, turns: 0 };
  const w7d = { tokens: 0, inputTokens: 0, outputTokens: 0, turns: 0 };
  const byFamily = new Map([
    ['neon', { id: 'neon', label: 'Neon', w5h: { tokens: 0, turns: 0 }, w7d: { tokens: 0, turns: 0 }, resetsAt: null }],
    ['carbon', { id: 'carbon', label: 'Carbon', w5h: { tokens: 0, turns: 0 }, w7d: { tokens: 0, turns: 0 }, resetsAt: null }],
  ]);
  const ensureFamily = (fam) => {
    if (!byFamily.has(fam.id)) {
      byFamily.set(fam.id, { id: fam.id, label: fam.label, w5h: { tokens: 0, turns: 0 }, w7d: { tokens: 0, turns: 0 }, resetsAt: null });
    }
    return byFamily.get(fam.id);
  };

  for (const e of (data && data.events) || []) {
    if (!isObject(e)) continue;
    const t = Date.parse(e.ts);
    if (Number.isNaN(t) || t < cut7d || t > nowMs + 60000) continue;
    const fam = agyFamily(e.model || e.family);
    const entry = ensureFamily(fam);
    const inTok = Math.max(0, num(e.inputTokens) || 0);
    const outTok = Math.max(0, num(e.outputTokens) || 0);
    const totTok = Math.max(0, num(e.totalTokens) ?? (inTok + outTok));
    const turns = Math.max(0, num(e.turns) ?? 1);
    w7d.tokens += totTok;
    w7d.inputTokens += inTok;
    w7d.outputTokens += outTok;
    w7d.turns += turns;
    entry.w7d.tokens += totTok;
    entry.w7d.turns += turns;
    if (t >= cut5h) {
      w5h.tokens += totTok;
      w5h.inputTokens += inTok;
      w5h.outputTokens += outTok;
      w5h.turns += turns;
      entry.w5h.tokens += totTok;
      entry.w5h.turns += turns;
    }
  }

  let resetsAt = null;
  let resetsMs = Infinity;
  let quotaFamily = null;
  let quotaReason = null;
  for (const [famId, q] of Object.entries((data && data.quotas) || {})) {
    if (!isObject(q)) continue;
    const s = iso(q.resetsAt);
    if (!s) continue;
    const t = Date.parse(s);
    if (t <= nowMs) continue;
    const fam = agyFamily(q.model || famId);
    const entry = ensureFamily(fam);
    entry.resetsAt = s;
    if (t < resetsMs) {
      resetsMs = t;
      resetsAt = s;
      quotaFamily = entry.label;
      quotaReason = typeof q.reason === 'string' && q.reason ? q.reason : 'Quota exceeded (429)';
    }
  }

  return { w5h, w7d, families: [...byFamily.values()], resetsAt, quotaFamily, quotaReason };
}

// Makes the usage meter. It runs each provider on its own timer and emits a 'usage' event on ctx.bus after each change.
function create(ctx, sources = {}) {
  const src = { ...DEFAULTS, ...sources };
  const env = (ctx.config && ctx.config.env) || process.env;
  const log = ctx.log || (() => {});

  const segs = new Map(); // id -> segment, only for providers that are there now
  const timers = new Map(); // id -> the next timer for that provider
  const inflight = new Map(); // id -> the attempt running now, so two fetches never overlap
  const last = new Map(); // id -> when the last attempt started (ms)
  const fails = new Map(); // id -> failures in a row
  let updatedAt = null;
  let stopped = false;

  // Whether a binary is on the PATH, or the configured path exists.
  function hasBin(bin) {
    if (!bin) return false;
    if (bin.includes('/')) return exists(bin);
    const dirs = String(env.PATH || process.env.PATH || '').split(path.delimiter);
    return dirs.some((dir) => dir && exists(path.join(dir, bin)));
  }

  // Whether opencode is on the PATH, or the configured path exists.
  const hasOpencode = () => hasBin(src.opencodeBin);

  // Persisted agy usage file and agy binary path.
  // The second account's folder: config, then ANVIL_CLAUDE2_DIR (the tests point it at a path that does not exist), then the default.
  const claude2Dir = (ctx.config && ctx.config.claude2Dir) || env.ANVIL_CLAUDE2_DIR || process.env.ANVIL_CLAUDE2_DIR || path.join(os.homedir(), '.claude-second');
  const claude2Creds = src.claude2Credentials || path.join(claude2Dir, '.credentials.json');
  // Account 2's usage shows unless Settings turns it off (ui.claude2Usage === false). Read on every pass, so a change needs no restart.
  const claude2On = () => {
    const s = ctx.settings ? ctx.settings.get() : null;
    return !(s && s.ui && s.ui.claude2Usage === false);
  };
  const agyUsageFile = src.agyUsageFile || path.join((ctx.config && ctx.config.home) || '/var/lib/anvil', 'agy-usage.json');
  const agyBin = src.agyBin !== null && src.agyBin !== undefined
    ? src.agyBin
    : ((ctx.config && ctx.config.agyBin) || (exists(path.join(os.homedir(), '.local', 'bin', 'agy')) ? path.join(os.homedir(), '.local', 'bin', 'agy') : 'agy'));
  // The Codex folder: the source's (tests), then the config's, else the Codex CLI's own folder.
  const codexHome = src.codexHome || (ctx.config && ctx.config.codexHome) || path.join(os.homedir(), '.codex');
  // The opencode configs: the defaults, then ANVIL_OPENCODE_CONFIG_EXTRA (colon-separated paths) for more.
  const opencodeConfigs = [...src.opencodeConfigs, ...String(env.ANVIL_OPENCODE_CONFIG_EXTRA || '').split(':').map((s) => s.trim()).filter(Boolean)];
  const geminiPresent = () => hasBin(agyBin) || exists(agyUsageFile);

  // The OpenRouter key: the first key file that exists, else OPENROUTER_API_KEY.
  function openrouterKey() {
    const file = src.openrouterKeyFiles.find((f) => exists(f));
    const fromFile = file ? readText(file).trim() : '';
    return fromFile || String(env.OPENROUTER_API_KEY || '').trim();
  }

  function openrouterPresent() {
    return src.openrouterKeyFiles.some((f) => exists(f)) || String(env.OPENROUTER_API_KEY || '').trim() !== '';
  }

  // The local model server ports from the opencode configs: every local baseURL, no repeats, lowest first.
  function localPorts() {
    const ports = new Set();
    for (const file of opencodeConfigs) {
      for (const m of readText(file).matchAll(/"baseURL":\s*"http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/g)) ports.add(Number(m[1]));
    }
    return [...ports].sort((a, b) => a - b);
  }

  // Does a local model server answer on this port? Any reply below 500 counts (a 503 means it is still loading).
  async function probe(port) {
    try {
      const r = await call(`http://${src.localHost}:${port}/v1/models`, { ms: LOCAL_MS });
      return r.status < 500;
    } catch (e) {
      return false;
    }
  }

  // The GPUs from nvidia-smi. A missing or failing nvidia-smi gives an empty list.
  function gpuList() {
    return new Promise((resolve) => {
      const args = ['--query-gpu=index,name,pci.bus_id,utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'];
      execFile(src.nvidiaSmi, args, { timeout: 5000, encoding: 'utf8' }, (err, stdout) => {
        if (err) return resolve([]);
        const gpus = [];
        for (const line of String(stdout).split('\n')) {
          const f = line.split(',').map((s) => s.trim());
          if (f.length < 6) continue;
          // The name is everything between the index and the bus id, in case it has a comma.
          const n = f.length;
          gpus.push({
            index: num(f[0]),
            name: f.slice(1, n - 4).join(', '),
            busId: f[n - 4],
            util: num(f[n - 3]),
            memUsedMiB: num(f[n - 2]),
            memTotalMiB: num(f[n - 1]),
          });
        }
        resolve(gpus);
      });
    });
  }

  // Claude: the token comes from the CLI's credentials file on every fetch. The CLI refreshes it; this never writes it.
  async function fetchClaude() {
    return fetchClaudeAt(src.claudeCredentials);
  }

  // The same for the second account, read from its own credentials file.
  async function fetchClaude2() {
    return fetchClaudeAt(claude2Creds);
  }

  async function fetchClaudeAt(file) {
    const creds = readJson(file);
    const oauth = creds && isObject(creds.claudeAiOauth) ? creds.claudeAiOauth : null;
    if (!oauth || !oauth.accessToken) throw fail('no key');
    const r = await call(`${src.anthropicBase}/api/oauth/usage`, {
      headers: { Authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
    });
    if (r.status === 401) throw fail('login expired');
    checkStatus(r);
    if (!isObject(r.data)) throw fail('bad reply');
    return { plan: claudePlan(oauth), windows: claudeWindows(r.data) };
  }

  // OpenRouter: the key's usage and limit, and the balance from the credits call.
  async function fetchOpenRouter() {
    const key = openrouterKey();
    if (!key) throw fail('no key');
    const headers = { Authorization: `Bearer ${key}` };
    const k = await call(`${src.openrouterBase}/api/v1/key`, { headers });
    if (k.status === 401) throw fail('key rejected (HTTP 401)');
    checkStatus(k);
    const d = k.data && k.data.data;
    if (!isObject(d)) throw fail('bad reply');
    // The credits call is extra. When it fails, the balance is simply unknown.
    let balance = null;
    try {
      const c = await call(`${src.openrouterBase}/api/v1/credits`, { headers });
      const cd = c.status === 200 && c.data ? c.data.data : null;
      if (isObject(cd) && num(cd.total_credits) !== null && num(cd.total_usage) !== null) {
        balance = num(cd.total_credits) - num(cd.total_usage);
      }
    } catch (e) {
      balance = null;
    }
    return { money: { used: num(d.usage), limit: num(d.limit), balance, perHour: null, currency: 'USD' } };
  }

  // RunPod: the account balance and the hourly spend, from one GraphQL query.
  async function fetchRunpod() {
    const key = readText(src.runpodKeyFile).trim();
    if (!key) throw fail('no key');
    const r = await call(src.runpodUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'query{myself{clientBalance currentSpendPerHr spendLimit}}' }),
    });
    checkStatus(r);
    const d = r.data;
    const me = isObject(d) && isObject(d.data) ? d.data.myself : null;
    if (!isObject(d) || (d.errors && d.errors.length) || !isObject(me)) throw fail('bad reply');
    const cap = num(me.spendLimit);
    return {
      money: { balance: num(me.clientBalance), perHour: num(me.currentSpendPerHr), limit: null, currency: 'USD' },
      note: cap === null ? null : `spend cap $${cap}/h`,
    };
  }

  // ElevenLabs: the characters used and the character limit this month. The strip shows the characters left.
  async function fetchElevenLabs() {
    const key = readText(src.elevenlabsKeyFile).trim();
    if (!key) throw fail('no key');
    const r = await call(`${src.elevenlabsBase}/v1/user/subscription`, { headers: { 'xi-api-key': key } });
    if (r.status === 401) throw fail('key rejected (HTTP 401)');
    checkStatus(r);
    const d = r.data;
    if (!isObject(d) || num(d.character_count) === null || num(d.character_limit) === null) throw fail('bad reply');
    const count = num(d.character_count);
    const limit = num(d.character_limit);
    return { money: { used: count, limit, balance: limit - count, perHour: null, currency: 'credits' } };
  }

  // Codex: asks `codex app-server` for the account's rate limits over stdio JSON lines, then kills it. The CLI holds the
  // login; this never reads an auth file. Only percents, reset times, the plan and the limited flag are kept.
  function fetchCodex() {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(src.codexBin, ['app-server'], { env: { ...process.env, ...env, CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'ignore'] });
      } catch (e) {
        return reject(fail('codex not available'));
      }
      let buf = '';
      let done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
        if (err) reject(err);
        else resolve(value);
      };
      const send = (obj) => {
        try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch (e) { /* the exit handler reports it */ }
      };
      const timer = setTimeout(() => finish(fail('timeout')), src.codexTimeoutMs);
      timer.unref();
      child.on('error', () => finish(fail('codex not available')));
      child.on('close', () => finish(fail('codex exited')));
      child.stdin.on('error', () => {});
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        if (buf.length > 1000000) return finish(fail('bad reply'));
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const text = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          let msg = null;
          try { msg = JSON.parse(text); } catch (e) { msg = null; }
          if (!isObject(msg)) continue;
          if (msg.id === 1) {
            if (msg.error) return finish(fail('codex error'));
            send({ method: 'initialized' });
            send({ id: 2, method: 'account/rateLimits/read', params: null });
          } else if (msg.id === 2) {
            if (msg.error) return finish(fail('codex error'));
            const got = isObject(msg.result) ? codexLimits(msg.result.rateLimits) : null;
            return got ? finish(null, got) : finish(fail('bad reply'));
          }
        }
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'anvil-usage', version: '0' } } });
    });
  }

  // The real Gemini quota from `agy usage --json` (no tokens spent). Null when agy is missing, fails or answers oddly.
  function agyQuota() {
    if (!hasBin(agyBin)) return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile(agyBin, ['usage', '--json'], { timeout: AGY_USAGE_MS, encoding: 'utf8', maxBuffer: 1000000, env: { ...process.env, ...env } }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          resolve(agyQuotaGroups(JSON.parse(stdout)));
        } catch (e) {
          resolve(null);
        }
      });
    });
  }

  // Gemini / Antigravity (agy): the real quota windows when `agy usage` works, plus the local rolling 5h and 7d tally from the
  // persisted store (kept as the fallback and for the detail rows). Never touches tokens.
  async function fetchGemini() {
    const summary = summarizeAgyUsage(readAgyStore(agyUsageFile), Date.now());
    const groups = await agyQuota();
    const main = groups && (groups.find((g) => /gemini/i.test(g.name)) || groups[0]);
    return {
      plan: 'Antigravity',
      agy: summary,
      note: AGY_NOTE,
      windows: main ? main.windows : [],
      quotaOther: groups ? groups.filter((g) => g !== main) : [], // the other quota groups, for the tooltip and the panel
    };
  }

  // The local model servers and GPUs. Returns null when there are neither, so the segment is left out.
  async function fetchLocal() {
    const servers = await Promise.all(localPorts().map(async (port) => ({ port, up: await probe(port) })));
    const gpus = await gpuList();
    if (!servers.length && !gpus.length) return null;
    return { local: { servers, gpus }, note: 'free' };
  }

  // Every provider, in the order the page shows them. A provider with no fetch has no usage API: it is only shown.
  const providers = [
    { id: 'claude', name: 'Claude', kind: 'subscription', intervalMs: 5 * 60000, present: () => exists(src.claudeCredentials), fetch: fetchClaude },
    { id: 'claude2', name: 'Claude 2', kind: 'subscription', intervalMs: 5 * 60000, present: () => claude2On() && exists(claude2Creds), fetch: fetchClaude2 },
    { id: 'codex', name: 'Codex', kind: 'subscription', intervalMs: 5 * 60000, present: () => hasBin(src.codexBin) && exists(codexHome), fetch: fetchCodex },
    { id: 'gemini', name: 'Gemini', kind: 'tracked', intervalMs: 5 * 60000, present: geminiPresent, fetch: fetchGemini },
    { id: 'openrouter', name: 'OpenRouter', kind: 'credits', intervalMs: 15 * 60000, present: openrouterPresent, fetch: fetchOpenRouter },
    { id: 'runpod', name: 'RunPod', kind: 'balance', intervalMs: 5 * 60000, present: () => exists(src.runpodKeyFile), fetch: fetchRunpod },
    { id: 'deepseek', name: 'DeepSeek', kind: 'free', intervalMs: 0, note: OPENCODE_NOTE, present: hasOpencode },
    { id: 'nemotron', name: 'Nemotron', kind: 'free', intervalMs: 0, note: OPENCODE_NOTE, present: hasOpencode },
    { id: 'meta', name: 'Meta', kind: 'credits', intervalMs: 0, note: 'no usage API', present: () => exists(src.metaKeyFile) },
    { id: 'local', name: 'Local', kind: 'local', intervalMs: 30000, present: () => true, fetch: fetchLocal },
    { id: 'elevenlabs', name: 'ElevenLabs', kind: 'credits', intervalMs: 15 * 60000, present: () => exists(src.elevenlabsKeyFile), fetch: fetchElevenLabs },
  ];
  const geminiProvider = providers.find((p) => p.id === 'gemini');

  // The segment for a provider before its first answer.
  function blank(p) {
    return {
      id: p.id,
      name: p.name,
      plan: null,
      kind: p.kind,
      state: 'checking',
      windows: [],
      money: null,
      local: null,
      agy: null,
      note: p.note || null,
      error: null,
      fetchedAt: null,
      checkedAt: null,
      intervalMs: p.intervalMs,
    };
  }

  // Tells the page about a change. Only the page sees the event, so nothing secret goes in it.
  function changed() {
    updatedAt = stamp();
    if (ctx.bus) ctx.bus.emit('usage', snapshot());
  }

  // Merges a patch into a provider's segment. Emits only when the segment really changed.
  function put(p, patch) {
    if (stopped) return;
    const prev = segs.get(p.id);
    const seg = { ...(prev || blank(p)), ...patch };
    segs.set(p.id, seg);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(seg)) changed();
  }

  // Takes a provider out of the list, because its key or tool is gone.
  function drop(p) {
    if (stopped) return;
    fails.delete(p.id);
    if (segs.delete(p.id)) changed();
  }

  // One pass for one provider. Returns how many ms to wait before the next pass.
  async function attempt(p) {
    last.set(p.id, Date.now());
    if (!p.present()) {
      drop(p);
      return RECHECK_MS;
    }
    if (!p.fetch) {
      if (!segs.has(p.id)) put(p, { state: 'no-api', checkedAt: stamp() });
      return RECHECK_MS;
    }
    if (!segs.has(p.id)) put(p, {}); // shows 'checking' until the first answer
    const at = stamp();
    try {
      const patch = await p.fetch();
      fails.set(p.id, 0);
      if (!patch) {
        drop(p);
        return p.intervalMs;
      }
      put(p, { ...patch, state: 'ok', error: null, fetchedAt: at, checkedAt: at });
      return p.intervalMs;
    } catch (e) {
      const n = (fails.get(p.id) || 0) + 1;
      fails.set(p.id, n);
      // With an earlier success the old numbers stay on the page, marked stale.
      const had = segs.has(p.id) && segs.get(p.id).fetchedAt;
      const usageErr = !!(e && e.usage);
      put(p, { state: had ? 'stale' : 'error', error: usageErr ? e.message : 'error', checkedAt: at });
      if (!usageErr) log(`usage: ${p.id} check failed`);
      if (usageErr && e.retryAfter) return Math.min(e.retryAfter * 1000, MAX_RETRY_AFTER_MS);
      return Math.min(RETRY_MS * 2 ** (n - 1), p.intervalMs);
    }
  }

  // Runs one provider now, unless it is already running. The next pass is timed from the result.
  function run(p) {
    if (inflight.has(p.id)) return inflight.get(p.id);
    const job = attempt(p)
      .catch(() => RETRY_MS)
      .then((ms) => {
        inflight.delete(p.id);
        if (!stopped) schedule(p, ms);
      });
    inflight.set(p.id, job);
    return job;
  }

  function schedule(p, ms) {
    clearTimeout(timers.get(p.id));
    const t = setTimeout(() => run(p), ms);
    t.unref();
    timers.set(p.id, t);
  }

  // The page's view: the providers that are there, in order.
  function snapshot() {
    return {
      updatedAt,
      providers: providers.filter((p) => segs.has(p.id) && (p.id !== 'claude2' || claude2On())).map((p) => ({ ...segs.get(p.id) })),
    };
  }

  // Runs every provider now. One that ran less than 15 s ago is skipped, and one already running is waited for.
  async function refresh() {
    const jobs = [];
    for (const p of providers) {
      if (inflight.has(p.id)) jobs.push(inflight.get(p.id));
      else if (Date.now() - (last.get(p.id) || 0) >= REFRESH_GAP_MS) jobs.push(run(p));
    }
    await Promise.all(jobs);
    return snapshot();
  }

  // Updates the live Gemini segment immediately from a fresh store snapshot and emits 'usage' when it changed.
  function publishGemini(data, nowMs) {
    const at = new Date(nowMs).toISOString();
    const summary = summarizeAgyUsage(data, nowMs);
    put(geminiProvider, { plan: 'Antigravity', agy: summary, note: AGY_NOTE, state: 'ok', error: null, fetchedAt: at, checkedAt: at });
    return summary;
  }

  // Persists one completed agy turn (PM or worker agent) into agy-usage.json and pushes the updated Gemini segment.
  function recordAgyTurn({ model = '', source = 'pm', usage = null, numTurns = null, ts = null } = {}) {
    const nowMs = Date.now();
    const eventTs = iso(ts) || new Date(nowMs).toISOString();
    const cleanModel = cleanAgyModel(model);
    const fam = agyFamily(cleanModel);
    const counts = extractAgyUsage(usage, numTurns);
    const event = {
      ts: eventTs,
      source: source === 'agent' ? 'agent' : 'pm',
      model: cleanModel,
      family: fam.id,
      inputTokens: counts.inputTokens,
      outputTokens: counts.outputTokens,
      totalTokens: counts.totalTokens,
      turns: counts.turns,
    };
    const data = pruneAgyStore(readAgyStore(agyUsageFile), nowMs);
    data.events.push(event);
    if (data.events.length > AGY_MAX_EVENTS) data.events = data.events.slice(-AGY_MAX_EVENTS);
    // A successful turn in this model family means any earlier 429 block for that family is over.
    if (data.quotas && data.quotas[fam.id]) delete data.quotas[fam.id];
    writeAgyStore(agyUsageFile, data);
    publishGemini(data, nowMs);
    return event;
  }

  // Inspects an agy error/result/stderr for a 429 quota reset time; persists and publishes it when found.
  function recordAgyError({ model = '', source = 'pm', error = null, stderr = '', payload = null, ts = null } = {}) {
    const nowMs = Date.now();
    const parsed = parseAgyQuotaReset({ error, stderr, payload }, nowMs);
    if (!parsed) return null;
    const cleanModel = cleanAgyModel(model);
    const fam = agyFamily(cleanModel);
    const quota = {
      resetsAt: parsed.resetsAt,
      recordedAt: iso(ts) || new Date(nowMs).toISOString(),
      source: source === 'agent' ? 'agent' : 'pm',
      model: cleanModel,
      family: fam.id,
      reason: parsed.reason,
    };
    const data = pruneAgyStore(readAgyStore(agyUsageFile), nowMs);
    data.quotas[fam.id] = quota;
    writeAgyStore(agyUsageFile, data);
    publishGemini(data, nowMs);
    return quota;
  }

  // Stops every timer. Results that come in after this are dropped.
  function stop() {
    stopped = true;
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  }

  for (const p of providers) run(p);

  return { snapshot, refresh, stop, recordAgyTurn, recordAgyError };
}

module.exports = { create, agyFamily, extractAgyUsage, parseAgyQuotaReset, summarizeAgyUsage };
