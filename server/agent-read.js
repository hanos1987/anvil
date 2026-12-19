'use strict';
// The text the PM gets from read_agent (bin/anvil-mcp). A read is compact by default: status, model, effort, time since
// the last activity and the last message. The terminal screen comes only when the agent waits for a permission answer,
// has failed or stopped, or when the PM asks for it with screen (60 lines) or lines (1 to 200).

const MAX_MESSAGE = 1200;
const MAX_LINES = 200;
const SCREEN_ALL = 60;
const SCREEN_WAIT = 15;
const WAIT_STATES = ['attention', 'error', 'stopped'];

/** "<1 min", "N min", "N h" or "N d" for a time that many milliseconds ago. */
function ago(ms) {
  const min = Math.floor(Math.max(0, ms) / 60000);
  if (min < 1) return '<1 min';
  if (min < 60) return `${min} min`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

/** The last message, trimmed and cut to MAX_MESSAGE characters (the cut ends in "..."). */
function clip(text) {
  const chars = Array.from(String(text || '').trim());
  return chars.length > MAX_MESSAGE ? chars.slice(0, MAX_MESSAGE - 3).join('') + '...' : chars.join('');
}

/** How many screen lines to show: lines wins, then screen true, then a short view for a wait or a failure. */
function screenCount(a, opts) {
  if (typeof opts.lines === 'number' && Number.isFinite(opts.lines)) return Math.min(MAX_LINES, Math.max(1, Math.floor(opts.lines)));
  if (opts.screen === true) return SCREEN_ALL;
  if (WAIT_STATES.includes(a.status) || a.attention) return SCREEN_WAIT;
  return 0;
}

/** The last k lines of the screen, with trailing blank lines dropped and trailing spaces trimmed. */
function lastLines(screen, k) {
  const all = String(screen || '').split('\n').map((line) => line.trimEnd());
  while (all.length && all[all.length - 1] === '') all.pop();
  return all.slice(-k);
}

/**
 * The read_agent text. data = { agent, screen }; opts = { lines, screen, now }, where now is in ms (Date.now() by default).
 */
function formatRead(data, opts = {}) {
  const a = data.agent || {};
  const now = opts.now === undefined ? Date.now() : opts.now;

  let first = `${a.name} is ${a.status}.`;
  if (a.model) first += ` ${a.model}, effort ${a.effort || 'default'}.`;
  if (typeof a.updatedAt === 'number') first += ` Last activity ${ago(now - a.updatedAt)} ago.`;
  const out = [first];
  if (a.attention) out.push(`Waiting for: ${a.attention}`);
  out.push(`Last message: ${clip(a.lastMessage) || 'none yet'}`);

  const k = screenCount(a, opts);
  if (k > 0) {
    const kept = lastLines(data.screen, k);
    if (kept.length) out.push(`Screen (last ${kept.length} ${kept.length === 1 ? 'line' : 'lines'}):`, ...kept);
    else out.push('Screen: (empty)');
  }
  return out.join('\n');
}

module.exports = { formatRead };
