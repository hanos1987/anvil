'use strict';
// Open questions from the PM to the owner (server/questions.js).
// Automatically detects questions in normal PM replies (ignoring quiet replies, guest turns,
// shown/pinned/media cards, fenced/inline code, URLs with query strings, blockquotes, and
// quoted speech from someone else). Persists open questions to <home>/pm/questions.json so
// state survives refreshes, restarts, and second devices. Deduplicates repeated questions so
// only the newest stays boxed. Never fires an extra alert or sound.

const crypto = require('node:crypto');
const path = require('node:path');

const MAX_ITEMS = 300;

// Common abbreviations whose trailing period does NOT end a sentence.
const ABBREV_RE = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|prof|sr|jr|st|no|fig|approx|min|max|dept|inc|ltd|est)$/i;

/** Strips inline markdown wrappers so plain-text matching in the renderer aligns with rendered DOM text. */
function stripInlineMarkdown(s) {
  return String(s || '')
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .trim();
}

/** Normalized key for deduplicating repeated questions ("Want me to ship it?" == "want me to ship it"). */
function normalizeQuestion(text) {
  return stripInlineMarkdown(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Masks out inline code spans, markdown links, bare URLs, and quoted speech spans inside a single line
 * by replacing their characters with spaces (preserving string length & offsets) so sentence splitting
 * and '?' detection never trigger on a '?' inside code, URLs, or quotes from someone else.
 */
function maskNonSpeech(line) {
  const chars = [...line];
  const blank = (from, to) => {
    for (let i = from; i < to; i += 1) chars[i] = ' ';
  };

  // 1. Inline code (`...`), markdown links ([text](https://...?...)), bare URLs (https://...?...).
  const codeOrUrl = /`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<>)"']+/g;
  let m;
  while ((m = codeOrUrl.exec(line))) {
    // For a markdown link [label](url), only mask the (url) part so a real question inside [label] isn't lost,
    // while any ? in the URL query string is completely masked.
    if (m[0].startsWith('[')) {
      const paren = m[0].indexOf('](');
      if (paren >= 0) blank(m.index + paren + 1, m.index + m[0].length);
    } else {
      blank(m.index, m.index + m[0].length);
    }
  }

  // 2. Quoted speech spans ("..." or “...” or single-quoted speech '...') that are not contractions.
  // Masking the inside of quotes means:
  //   - The owner asked "why does it break?" -> the '?' inside quotes is masked -> NOT a PM question.
  //   - Should we call it "Recent media"? -> the '?' outside quotes stays -> IS a PM question.
  const maskedSoFar = chars.join('');
  const quoteRe = /"[^"\n]*"|“[^”\n]*”|(?<=^|[\s(—–:-])'[^'\n]{2,}'(?=$|[\s.,!?;:)—–-])/g;
  while ((m = quoteRe.exec(maskedSoFar))) {
    blank(m.index, m.index + m[0].length);
  }

  return chars.join('');
}

/**
 * Extracts questions asked by the PM from one reply's markdown text.
 * Returns an array of { text, plain, norm } in appearance order.
 */
function extractQuestions(rawText) {
  const src = String(rawText || '').replace(/\r/g, '');
  if (!src.includes('?')) return [];

  const out = [];
  const parts = src.split(/^```[^\n]*\n?/m);

  // Even indices are prose; odd indices sit inside fenced code blocks (skipped).
  for (let p = 0; p < parts.length; p += 2) {
    const lines = parts[p].split('\n');
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      // Skip markdown blockquotes (words quoted from someone else).
      if (/^>/.test(trimmed)) continue;

      // Strip leading markdown list / heading prefix so the box wraps only the question's own words.
      let line = rawLine;
      const prefix = /^\s*(?:#{1,4}\s+|[-*]\s+|\d+[.)]\s+)/.exec(line);
      if (prefix) line = line.slice(prefix[0].length);
      if (!line.includes('?')) continue;

      const masked = maskNonSpeech(line);
      if (!masked.includes('?')) continue;

      // Walk through the masked line splitting into sentences.
      let segStart = 0;
      const pushSegment = (startIdx, endIdx) => {
        const segMask = masked.slice(startIdx, endIdx);
        const segOrig = line.slice(startIdx, endIdx);
        const leadWs = /^\s*/.exec(segOrig)[0].length;
        const trailWs = /\s*$/.exec(segOrig)[0].length;
        const s = startIdx + leadWs;
        const e = endIdx - trailWs;
        if (e <= s) return;
        const mTrim = masked.slice(s, e);
        const oTrim = line.slice(s, e);
        // Must end with '?' (outside code/URLs/quotes), allowing trailing markdown/closing brackets.
        if (!/\?[\s*_)[\]]*$/.test(mTrim)) return;
        const plain = stripInlineMarkdown(oTrim);
        const norm = normalizeQuestion(oTrim);
        if (!norm) return;
        out.push({ text: oTrim, plain, norm });
      };

      for (let i = 0; i < masked.length; i += 1) {
        const ch = masked[i];
        if (ch !== '?' && ch !== '!' && ch !== '.') continue;

        // Ignore ellipses (...) and decimal/version dots (3.14, pm.js).
        if (ch === '.') {
          if (masked[i + 1] === '.' || masked[i - 1] === '.') continue;
          const next = masked[i + 1];
          if (next !== undefined && !/[\s)\]"”'*_]/.test(next)) continue;
          const before = line.slice(segStart, i);
          if (ABBREV_RE.test(before)) continue;
        }

        // Consume any repeated punctuation (?!, ??) and immediate closing markdown/brackets.
        let end = i + 1;
        while (end < masked.length && /[?!]/.test(masked[end])) end += 1;
        while (end < masked.length && /[*_)\]]/.test(masked[end])) end += 1;

        // For '?' or '!' or '.', only end sentence at EOL or whitespace (or quote/dash boundary).
        const after = masked[end];
        if (after !== undefined && !/[\s—–-]/.test(after)) continue;

        pushSegment(segStart, end);
        segStart = end;
        i = end - 1;
      }
      if (segStart < masked.length) pushSegment(segStart, masked.length);
    }
  }
  return out;
}

/** True when a transcript entry is a normal PM reply eligible for automatic open-question boxing. */
function isEligibleEntry(entry) {
  if (!entry || entry.role !== 'pm' || !entry.id) return false;
  if (entry.quiet || entry.guest || entry.shown) return false;
  if (typeof entry.text !== 'string' || !entry.text.includes('?')) return false;
  return true;
}

/** Formats the short bracket note appended to the owner's next message to the PM (mirrors requestsNote). */
function questionsNote(open, ownerName = 'the owner') {
  if (!Array.isArray(open) || open.length === 0) return '';
  const shown = open.slice(-20).map((q) => {
    const snippet = String(q.plain || q.text || '').replace(/[\r\n\]]+/g, ' ').trim().slice(0, 180);
    return `${q.id} "${snippet}"`;
  }).join('; ');
  const older = open.length > 20 ? ` (+${open.length - 20} older: clear_questions with no ids lists them)` : '';
  return `[Open questions waiting on ${ownerName}: ${shown}${older}. If ${ownerName} answered any in this message, clear ONLY those with clear_questions. Leave unanswered ones open.]`;
}

/**
 * Creates the persistent open-questions store (<home>/pm/questions.json).
 * Emits 'pm.questions' on ctx.bus whenever the open list changes.
 */
function create(ctx) {
  const { config, bus, store } = ctx;
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.log(`[anvil] ${msg}`));
  const file = path.join(config.home, 'pm', 'questions.json');

  function load() {
    try {
      const data = store.readJson(file, { items: [] });
      const raw = data && Array.isArray(data.items) ? data.items : [];
      return raw
        .filter((q) => q && typeof q.id === 'string' && typeof q.entryId === 'string' && typeof q.text === 'string')
        .map((q) => ({
          id: q.id,
          entryId: q.entryId,
          text: q.text,
          plain: q.plain || stripInlineMarkdown(q.text),
          norm: q.norm || normalizeQuestion(q.text),
          ts: q.ts || null,
          docId: q.docId || null,
          ...(q.pm ? { pm: q.pm } : {}),
        }));
    } catch (err) {
      log(`questions: could not read ${file}, starting empty (${err.message})`);
      return [];
    }
  }

  let items = load(); // oldest first

  function list(pm = null) {
    const filtered = pm ? items.filter((q) => q.pm === pm) : items;
    return {
      items: filtered.map((q) => ({ ...q })),
      count: filtered.length,
    };
  }

  function changed() {
    store.writeJson(file, { items });
    if (bus && typeof bus.emit === 'function') bus.emit('pm.questions', list());
  }

  function trim() {
    if (items.length > MAX_ITEMS) items.splice(0, items.length - MAX_ITEMS);
  }

  function freshId() {
    let id;
    do {
      id = `q-${crypto.randomBytes(4).toString('hex')}`;
    } while (items.some((q) => q.id === id));
    return id;
  }

  /**
   * Scans a newly added PM transcript entry and registers any questions it asks.
   * If the exact same question (normalized) is already open in the same PM scope, replaces it so only the newest stays boxed.
   */
  function addFromEntry(entry) {
    if (!isEligibleEntry(entry)) return [];
    const found = extractQuestions(entry.text);
    if (!found.length) return [];
    const scopePm = entry.pm || null;
    const added = [];
    for (const q of found) {
      // Deduplicate: if the same question is asked again, only the newest stays boxed.
      items = items.filter((old) => !((old.pm || null) === scopePm && old.norm === q.norm));
      const item = {
        id: freshId(),
        entryId: entry.id,
        text: q.text,
        plain: q.plain,
        norm: q.norm,
        ts: entry.ts || new Date().toISOString(),
        docId: entry.docId || null,
        ...(scopePm ? { pm: scopePm } : {}),
      };
      items.push(item);
      added.push({ ...item });
    }
    trim();
    changed();
    return added;
  }

  /** Returns open questions for one PM scope (null = main PM, string = project PM id), oldest first. */
  function openFor(pm = null) {
    const scope = pm || null;
    return items.filter((q) => (q.pm || null) === scope).map((q) => ({ ...q }));
  }

  /**
   * Clears answered questions by id (used by the PM's clear_questions tool).
   * Scoped to pm when called by a project PM. Returns { cleared, open }.
   */
  function clear(ids, pm = null) {
    const wanted = new Set(Array.isArray(ids) ? ids : []);
    const scope = pm || null;
    const eligible = openFor(scope);
    const cleared = eligible.filter((q) => wanted.has(q.id)).map((q) => q.id);
    if (cleared.length > 0) {
      const drop = new Set(cleared);
      items = items.filter((q) => !drop.has(q.id));
      changed();
    }
    return { cleared, open: openFor(scope) };
  }

  /** Dismisses one open question by id (used when the owner clicks the small × on the red outline). */
  function dismiss(id) {
    const before = items.length;
    items = items.filter((q) => q.id !== id);
    if (items.length !== before) changed();
    return { ok: true, dismissed: before !== items.length, ...list() };
  }

  return { list, openFor, addFromEntry, clear, dismiss };
}

module.exports = { create, extractQuestions, isEligibleEntry, normalizeQuestion, stripInlineMarkdown, questionsNote };
