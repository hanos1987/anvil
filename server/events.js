'use strict';
// Agent event gate for the Project Manager. Routine "finished its turn" updates from headed agents are held for a while and
// sent together as one digest, so the PM wakes once instead of once per agent turn. Only what needs the owner or the PM now goes
// out at once: a permission request, a failure, an exit, a final report, or a question. The older rule (nearly every
// finished turn at once) is kept as classifyLegacy, for the pm.routineEvents 'immediate' setting. Nothing here writes files
// or touches the bus: pm.js passes in inject (deliver a PM message) and format (its formatEvent, so the wording stays in one
// place). Held updates are grouped by the chat their agent belongs to (chat-owner.js): a chat's updates are sent together,
// and a "now" event takes only the held updates of its own chat.

const chatOwner = require('./chat-owner');
const { ownerName } = require('./local');

// Digest interval used when the caller gives none, in minutes.
const DEFAULT_INTERVAL_MIN = 10;
// Longest text one digest line keeps, ellipsis included.
const LINE_MAX = 300;
// The legacy rule holds a message only up to this length, so a longer one goes at once (classifyLegacy only).
const HOLD_TEXT_MAX = 1200;
// How far back from the end of a message the question check looks.
const QUESTION_TAIL = 300;

// Trailing markdown, quotes, brackets and spaces, ignored when reading the last line of a message.
const TRAILING_RE = /[\s*_`"')\]]+$/;
// A question mark that ends a sentence: a closing mark may follow it, then a space or the end of the text.
const SENTENCE_QUESTION_RE = /\?[*_`"')\]]*(\s|$)/;
// Completion words that are negated ("not done", "isn't finished"). They are taken out before the other checks,
// so a routine "not done yet" does not count as a completion.
const NEGATED_RE = /\b(?:not|isn't|is not|aren't|are not|wasn't|was not)\s+(?:yet\s+)?(?:done|finished|complete|completed)\b|\bnothing\s+committed\b/gi;
// Phrases that ask the owner or the PM for a decision, an answer or a go-ahead. Matched case-insensitively, on whole words.
// The owner's name is built in when one is set, so "waiting for <name>" counts too. With no name, ownerName() is "the owner",
// which the phrases already hold. Built at each check, so a changed name is seen at once.
function questionPhraseRe() {
  const name = ownerName();
  const who = name === 'the owner' ? '' : `|${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
  return new RegExp(`\\b(?:should I|do you want|would you like|which (?:one|option|way)|your call|needs? (?:your|the owner${who}|a) (?:call|input|decision|answer|approval|ok|go-ahead)|waiting (?:for|on) (?:you|the owner${who}|your))\\b`, 'i');
}
// Words that mark a failure: the work is blocked, stuck or broken, or a step could not be done.
const FAILURE_RE = /\b(?:blocked|stuck|failed|failing|broke|broken|crash(?:ed)?|can't|cannot|unable)\b/i;
// A final report opens with one of these words, after any leading markdown.
const REPORT_START_RE = /^(?:done|finished|complete|completed|all done|all set)\b/i;
// A final report says the work landed: committed, pushed, merged, deployed, shipped or released.
const REPORT_WORD_RE = /\b(?:committed|pushed|merged|deployed|shipped|released)\b/i;
// The word list of the legacy rule (classifyLegacy only). Matched case-insensitively, on whole words.
const URGENT_WORDS = [
  /\b(?:done|finished|complete|completed|committed|pushed|merged|deployed|shipped|released)\b/i,
  /\bready (?:to (?:restart|ship|merge|review|deploy|test)|for)\b/i,
  // "all tests pass" is covered by this one too.
  /\btests? pass(?:ed)?\b/i,
  /\bPR\b/i,
  /\b(?:blocked|stuck|errors?|failed|failing|broke|broken|crash(?:ed)?)\b/i,
  /\b(?:can't|cannot|unable)\b/i,
  /\bneeds? (?:your|the owner|a) (?:call|input|decision|answer|approval|ok|go-ahead)\b/i,
  /\byour call\b/i,
  /\bshould I\b/i,
  /\bdo you want\b/i,
  /\bwould you like\b/i,
  /\bwhich (?:one|option|way)\b/i,
  /\b(?:approve|approval|confirm)\b/i,
  /\bwaiting (?:for|on) (?:you|the owner|your)\b/i,
  /\b(?:question|decide|decision)\b/i,
];

/**
 * True when the last non-empty line of a message ends in a question mark. Trailing markdown and closing brackets
 * after the mark are ignored, so "Want me to keep going?**" and "(want me to keep going?)" both count.
 */
function endsInQuestion(text) {
  const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  return lines[lines.length - 1].replace(TRAILING_RE, '').endsWith('?');
}

/**
 * Decide whether an agent event goes out at once ('now') or is held for the digest ('hold'). Only a routine 'finished'
 * update from a headed agent is held. A question, a failure or a final report goes now, and so does anything that is not
 * a finished turn (permission asks, exits, errors) or that came from a headless run or a done agent.
 * @param {object} ev - the agent.event payload: { kind, agent, text }
 * @returns {'now'|'hold'}
 */
function classify(ev) {
  // Only a routine finished turn can be held. Permission asks, exits and errors always go now.
  if (!ev || ev.kind !== 'finished') return 'now';
  const a = ev.agent || {};
  // A headless run that ended, or an agent whose run is done, is its final report.
  if (a.mode === 'headless' || a.status === 'done') return 'now';
  // Write curly quotes as plain ones so the patterns below match both.
  const text = String(ev.text || '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .trim();
  // No text at all is nothing to act on, so it can wait.
  if (!text) return 'hold';
  // A question needs an answer: one on the last line, one that ends a sentence near the end, or a request for a decision.
  if (endsInQuestion(text) || SENTENCE_QUESTION_RE.test(text.slice(-QUESTION_TAIL)) || questionPhraseRe().test(text)) return 'now';
  // Take out negated completions first, so "not done" is not read as a completion.
  const rest = text.replace(NEGATED_RE, ' ');
  // The message without its leading markdown, for the check on how the final report starts.
  const lead = rest.replace(/^[\s*_`#>-]+/, '');
  if (FAILURE_RE.test(rest) || REPORT_START_RE.test(lead) || REPORT_WORD_RE.test(rest)) return 'now';
  // Anything else is routine, short or long.
  return 'hold';
}

/**
 * The old rule, kept for the pm.routineEvents 'immediate' setting. A finished turn is held only when it is short, has no
 * question or urgent word in it, and is not a headless or done agent. Same arguments and answers as classify before the
 * digest was narrowed.
 * @param {object} ev - the agent.event payload: { kind, agent, text }
 * @returns {'now'|'hold'}
 */
function classifyLegacy(ev) {
  // Only a routine finished turn can be held. Permission asks, exits and errors always go now.
  if (!ev || ev.kind !== 'finished') return 'now';
  const a = ev.agent || {};
  // A headless run that ended, or an agent whose run is done, is its final report.
  if (a.mode === 'headless' || a.status === 'done') return 'now';
  // Write curly quotes as plain ones so the patterns below match both.
  const text = String(ev.text || '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .trim();
  // No text at all is nothing to act on, so it can wait.
  if (!text) return 'hold';
  if (text.length > HOLD_TEXT_MAX) return 'now';
  // A question on the last line, or a question that ends a sentence near the end, needs an answer.
  if (endsInQuestion(text)) return 'now';
  if (SENTENCE_QUESTION_RE.test(text.slice(-QUESTION_TAIL))) return 'now';
  // Take out negated completions first, so "not done" does not count, then look for anything urgent.
  const rest = text.replace(NEGATED_RE, ' ');
  return URGENT_WORDS.some((re) => re.test(rest)) ? 'now' : 'hold';
}

/**
 * The time of day for a timestamp, as HH:MM in local time.
 * @param {number} ms - milliseconds since the epoch
 * @returns {string} e.g. "09:14"
 */
function clockTime(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * One message as a single digest line: newlines and runs of spaces become one space, and the text is cut to LINE_MAX
 * characters with "..." at the end when it is longer.
 * @param {string} text - the agent's message
 * @returns {string} the cut, one-line text
 */
function clipLine(text) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  return one.length > LINE_MAX ? `${one.slice(0, LINE_MAX - 3)}...` : one;
}

/**
 * The digest text for a list of held updates: a header with the count and the time the oldest one was held, then one
 * line per agent with its latest message. Oldest first. A title (the chat's name) goes in the header as for chat "<title>".
 * @param {Array<{id: string, ev: object, since: number}>} entries - held updates, one per agent
 * @param {string|null} [title] - the name of the chat these updates belong to, or null
 * @returns {string} the digest, ready to send to the PM
 */
function digestText(entries, title) {
  const sorted = [...entries].sort((x, y) => x.since - y.since);
  const n = sorted.length;
  const since = n > 0 ? clockTime(sorted[0].since) : '';
  const forChat = title ? ` for chat "${title}"` : '';
  const lines = [
    `[Anvil digest] ${n} routine ${n === 1 ? 'update' : 'updates'} since ${since}${forChat} (read_agent for detail):`,
  ];
  for (const e of sorted) {
    const a = e.ev.agent || {};
    lines.push(`- ${a.name} (${a.id}, ${a.projectName}): ${clipLine(e.ev.text)}`);
  }
  return lines.join('\n');
}

/**
 * Build the digest module. Options:
 *   inject(text, chat)   delivers one PM message (required). chat is the chat key the message belongs to, or null (the PM tab)
 *   format(ev, title)    pm.js's formatEvent (required). title is the chat's name, or null
 *   chatOf(ev)           the chat key of an event's agent (defaults to ev.agent.chat)
 *   titleOf(chat)        the name of a chat for the text, or null (defaults to no name)
 *   interval()     digest interval in ms, read on every push; 0 or less means deliver everything at once
 *   legacy()       true when the old rule (classifyLegacy) should decide, read on every push (defaults to false)
 *   now()          the clock, in ms (defaults to Date.now)
 *   setTimeout / clearTimeout   timers (default to the real ones; tests pass fakes)
 *   log(msg)       optional, for a line when a digest goes out
 * Returns { push, flush, held, close }.
 */
function create(opts) {
  const { inject, format } = opts;
  if (typeof inject !== 'function' || typeof format !== 'function') {
    throw new TypeError('events: inject and format are required');
  }
  const chatOf = typeof opts.chatOf === 'function' ? opts.chatOf : (ev) => chatOwner.eventChat(ev);
  const titleOf = typeof opts.titleOf === 'function' ? opts.titleOf : () => null;
  const interval = typeof opts.interval === 'function' ? opts.interval : () => DEFAULT_INTERVAL_MIN * 60 * 1000;
  const legacy = typeof opts.legacy === 'function' ? opts.legacy : () => false;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const later = typeof opts.setTimeout === 'function' ? opts.setTimeout : (fn, ms) => setTimeout(fn, ms);
  const cancel = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : (h) => clearTimeout(h);
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  // The chat of a held entry, as its group key (the PM tab and '' are one group).
  const groupOf = (e) => chatOwner.groupKey(chatOf(e.ev));

  // Held updates by agent id: one entry per agent, with its latest event and the time its first held event came in.
  const holds = new Map();
  let timer = null;
  let timerOn = false;

  /** Cancel the digest timer if one is running. */
  function stopTimer() {
    if (timerOn) cancel(timer);
    timer = null;
    timerOn = false;
  }

  /** Start the digest timer. When it fires, the held updates go out as one digest. */
  function startTimer(ms) {
    timer = later(() => {
      timerOn = false;
      timer = null;
      flush('timer');
    }, Math.max(0, ms));
    timerOn = true;
  }

  /** The held entries, oldest first. */
  function sorted() {
    return [...holds.values()].sort((x, y) => x.since - y.since);
  }

  /**
   * Take the held updates out of the holds, oldest first: those of one chat (group is its group key, '' for the PM tab), or
   * all of them when no group is given. The timer is then set again for what is left, so the rest goes out at its own time.
   */
  function takeHeld(group) {
    const list = sorted().filter((e) => group === undefined || groupOf(e) === group);
    for (const e of list) holds.delete(e.id);
    stopTimer();
    if (holds.size > 0) startTimer(sorted()[0].since + interval() - now());
    return list;
  }

  /** The held updates grouped by chat: a Map from group key to its entries, oldest first (the order of the list given). */
  function byChat(list) {
    const groups = new Map();
    for (const e of list) {
      const g = groupOf(e);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(e);
    }
    return groups;
  }

  /**
   * Take in one agent event. It goes out at once when the rule says so or when the interval is 0 or less; otherwise
   * it is held for the digest. A held event for the same agent is replaced, and the agent's first held time is kept
   * so a chatty agent cannot keep pushing the digest back.
   * @param {object} ev - the agent.event payload: { kind, agent, text }
   * @returns {'now'|'hold'} what happened to the event
   */
  function push(ev) {
    const ms = interval();
    const id = ev && ev.agent ? ev.agent.id : undefined;
    const decision = (legacy() ? classifyLegacy : classify)(ev);
    if (decision === 'now' || ms <= 0) {
      // This event supersedes the agent's held one. The held updates of the same chat go out in the same message; other
      // chats keep theirs.
      holds.delete(id);
      const chat = chatOwner.keyOf(chatOf(ev));
      const title = titleOf(chat);
      const rest = takeHeld(chatOwner.groupKey(chat));
      const text = format(ev, title);
      inject(rest.length > 0 ? `${text}\n\n${digestText(rest, title)}` : text, chat);
      return 'now';
    }
    const prev = holds.get(id);
    holds.set(id, { id, ev, since: prev ? prev.since : now() });
    // Only the first held event starts the timer. Later events for the same hold do not move it.
    if (!timerOn) startTimer(sorted()[0].since + ms - now());
    return 'hold';
  }

  /**
   * Send any held updates now: one digest per chat, oldest chat first. Does nothing when nothing is held.
   * @param {string} [reason] - why it is sent now, for the log
   */
  function flush(reason) {
    if (holds.size === 0) return;
    const list = takeHeld();
    log(`events: sent a digest of ${list.length} held update(s) (${reason || 'flush'})`);
    for (const group of byChat(list).values()) {
      const chat = chatOwner.keyOf(chatOf(group[0].ev));
      inject(digestText(group, titleOf(chat)), chat);
    }
  }

  /**
   * The held updates, oldest first, as copies: { id, ev, since }. For tests and status.
   * @returns {Array<{id: string, ev: object, since: number}>}
   */
  function held() {
    return sorted().map((e) => ({ id: e.id, ev: e.ev, since: e.since }));
  }

  /** Stop the digest timer and drop whatever is held, without sending it. */
  function close() {
    stopTimer();
    holds.clear();
  }

  return { push, flush, held, close };
}

module.exports = { create, classify, classifyLegacy, digestText, DEFAULT_INTERVAL_MIN };
