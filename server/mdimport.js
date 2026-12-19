'use strict';
// Markdown to doc blocks, the pure part. It reads a markdown text (such as a plan or notes an agent wrote) and gives the
// blocks a shared doc takes: headings, paragraphs, lists (with ticks), quotes, pictures, code blocks and rules, with the
// inline marks stripped to plain text. Nothing here touches files, the network or a doc: server/docs.js reads the file,
// saves the pictures and puts the blocks in a doc. The text is data only; nothing in it is run.

// Control characters that are not a tab or a newline (NUL and the rest of the C0 range, and DEL). They are cut from the input.
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// A line that opens or closes a fenced code block: three or more backticks or tildes, up to three spaces in.
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
// A thematic break: three or more of the same mark (-, * or _), with spaces allowed between.
const RULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
// An ATX heading: one to six hashes, then a space and the text (or nothing).
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
// A line that is only a picture: ![caption](src), with the src in angle brackets or without spaces, and an optional title.
const PICTURE_LINE_RE = /^ {0,3}!\[([^\]]*)\]\([ \t]*(<[^>\n]*>|[^ \t()<>]+)(?:[ \t]+"[^"\n]*")?[ \t]*\)[ \t]*$/;
// A block quote line: > and the text after it.
const QUOTE_RE = /^ {0,3}>[ \t]?(.*)$/;
// A list item: any indent, then -, *, + or a number with . or ), then the text (the text may be missing).
const ITEM_RE = /^[ \t]*([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;
// A task box at the start of a list item's text: [ ] or [x] (or [X]), then the text.
const TASK_RE = /^\[([ xX])\](?:[ \t]+(.*))?$/;
// The delimiter row of a table: dashes in cells split by pipes, with optional colons for alignment.
const TABLE_SEP_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const REMOTE_RE = /^(https?:|data:)/i;
// The bounds on the inline patterns: a span is read at most this far, so a long line cannot make them slow.
const SPAN = '2000';

// Inline patterns for plain (see plain below).
const CODE_RE = new RegExp(`(\`+)(?!\`)([\\s\\S]{0,${SPAN}}?[^\`])\\1(?!\`)`, 'g');
const ESCAPE_RE = /\\([!-\/:-@\[-`{-~])/g;
const AUTOLINK_RE = /<((?:https?|mailto):[^\s<>]{1,2000})>/gi;
const PICTURE_INLINE_RE = /!\[([^\]\n]{0,2000})\]\(\s*(?:<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:\s+"[^"\n]*")?\s*\)/g;
const LINK_RE = /\[([^\]\n]{0,2000})\]\(\s*(<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:\s+"[^"\n]*")?\s*\)/g;
const TAG_RE = /<\/?[A-Za-z][^<>\n]{0,500}>/g;
const STRIKE_RE = new RegExp(`~~(?=\\S)([\\s\\S]{0,${SPAN}}?\\S)~~`, 'g');
const BOLD_STAR_RE = new RegExp(`\\*\\*(?=\\S)([\\s\\S]{0,${SPAN}}?\\S)\\*\\*`, 'g');
const BOLD_UNDER_RE = new RegExp(`(^|[^A-Za-z0-9_])__(?=\\S)([\\s\\S]{0,${SPAN}}?\\S)__(?![A-Za-z0-9_])`, 'g');
const ITALIC_STAR_RE = new RegExp(`(^|[^\\w*])\\*(?=[^\\s*])([^*]{1,${SPAN}}?)\\*(?![\\w*])`, 'g');
const ITALIC_UNDER_RE = new RegExp(`(^|[^\\w])_(?=[^\\s_])([^_]{1,${SPAN}}?)_(?!\\w)`, 'g');
// A held piece in plain: \u0001, its index, \u0002. The input has no control characters, so these never clash.
const HOLE_RE = /\u0001(\d+)\u0002/g;
// The middle dot between the cells of a table row, as the PM's text has it.
const CELL_SEP = ' · ';

/**
 * Plain text of one piece of markdown on one line: code spans, backslash escapes and autolinks are kept as written (their
 * marks are not read), a link [text](url) reads "text (url)", a picture reads its alt text, raw HTML tags go, and the
 * emphasis marks (bold, italic, strike) are taken off only where they pair up at word edges, so snake_case_names survive.
 */
function plain(text) {
  const holes = [];
  const hold = (s) => `\u0001${holes.push(s) - 1}\u0002`;
  let s = String(text);
  s = s.replace(CODE_RE, (m, ticks, body) => hold(body));
  s = s.replace(ESCAPE_RE, (m, ch) => hold(ch));
  s = s.replace(AUTOLINK_RE, (m, url) => hold(url));
  s = s.replace(PICTURE_INLINE_RE, (m, alt) => alt);
  s = s.replace(LINK_RE, (m, label, url) => {
    const target = url.replace(/^<|>$/g, '');
    if (!target) return label;
    return label.trim() ? `${label} (${hold(target)})` : hold(target);
  });
  s = s.replace(/<br\s*\/?>/gi, ' ').replace(TAG_RE, '');
  s = s.replace(STRIKE_RE, '$1');
  s = s.replace(BOLD_STAR_RE, '$1').replace(BOLD_UNDER_RE, '$1$2');
  s = s.replace(ITALIC_STAR_RE, '$1$2').replace(ITALIC_UNDER_RE, '$1$2');
  return s.replace(HOLE_RE, (m, i) => holes[Number(i)]).replace(/\s+/g, ' ').trim();
}

/**
 * True when the lines from index `from` on open a front matter block: a first line of ---, a closing --- or ... line, and
 * at least one "key:" line (or nothing) in between. Returns the index of the first line after it, or 0 when there is none.
 */
function frontMatterEnd(raw) {
  if (raw.length === 0 || raw[0].trim() !== '---') return 0;
  for (let j = 1; j < raw.length; j += 1) {
    const line = raw[j].trim();
    if (line === '---' || line === '...') {
      const inside = raw.slice(1, j);
      const looksLikeYaml = inside.every((l) => !l.trim()) || inside.some((l) => /^[A-Za-z_][\w.-]*\s*:/.test(l));
      return looksLikeYaml ? j + 1 : 0;
    }
  }
  return 0;
}

/**
 * The part of one line that is not inside an HTML comment. state.open says whether a comment is still open from the lines
 * before (a comment may run over several lines), and is updated. A comment that closes on this line hands back the rest.
 */
function cutComments(line, state) {
  let rest = line;
  let out = '';
  for (;;) {
    if (state.open) {
      const end = rest.indexOf('-->');
      if (end < 0) return out;
      rest = rest.slice(end + 3);
      state.open = false;
    } else {
      const start = rest.indexOf('<!--');
      if (start < 0) return out + rest;
      out += rest.slice(0, start);
      rest = rest.slice(start + 4);
      state.open = true;
    }
  }
}

/** True when a line closes a fenced code block that was opened with the mark (same character, at least as long). */
function closesFence(line, mark) {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!m && m[1][0] === mark[0] && m[1].length >= mark.length;
}

/**
 * The lines of the text, as the block reader wants them: CRLF becomes LF, the BOM and control characters go, front matter
 * is dropped, HTML comments are cut out (a comment can run over lines), and each fenced code block is kept whole as
 * { code } with its lines as they were. Every other line is a string. An unclosed fence runs to the end of the text.
 */
function sourceItems(text) {
  let s = String(text == null ? '' : text).replace(/^﻿/, '');
  s = s.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '');
  const raw = s.split('\n');
  const items = [];
  const comment = { open: false };
  let i = frontMatterEnd(raw);
  while (i < raw.length) {
    const open = comment.open ? null : FENCE_OPEN_RE.exec(raw[i]);
    // A backtick fence's info string cannot hold a backtick; a line like that is text.
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      const mark = open[1];
      const body = [];
      i += 1;
      while (i < raw.length && !closesFence(raw[i], mark)) {
        body.push(raw[i]);
        i += 1;
      }
      i += 1;
      items.push({ code: body.join('\n') });
      continue;
    }
    items.push(cutComments(raw[i], comment));
    i += 1;
  }
  return items;
}

/** The cells of a table row: the text between the pipes, trimmed, with \| read as a pipe in a cell. */
function cellsOf(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

/** True when a line is the delimiter row of a table, and its cell count is the header's. */
function isTableSeparator(line, headerLine) {
  return line.includes('|') && TABLE_SEP_RE.test(line) && cellsOf(line).length === cellsOf(headerLine).length;
}

/**
 * Reads the items into blocks. Returns { title, blocks, warnings }. The first # heading is the title; later # headings are
 * level 2. Consecutive list items of the same kind are one list block; a wrapped line joins the item before it.
 */
function readBlocks(items) {
  const blocks = [];
  const warnings = [];
  let title = null;
  let para = null; // the trimmed lines of the paragraph being read
  let list = null; // { kind, items: [{ raw, done }] } being read
  let quote = null; // the lines of the block quote being read
  let blank = false; // the line before this one was blank

  const flushPara = () => {
    if (!para) return;
    const text = plain(para.join(' '));
    if (text) blocks.push({ kind: 'paragraph', text });
    para = null;
  };
  const flushList = () => {
    if (!list) return;
    const listItems = list.items.map((it) => (list.kind === 'task' ? { text: plain(it.raw), done: it.done } : { text: plain(it.raw) }));
    blocks.push({ kind: list.kind, items: listItems });
    list = null;
  };
  const flushQuote = () => {
    if (!quote) return;
    const text = plain(quote.join(' '));
    if (text) blocks.push({ kind: 'quote', text });
    quote = null;
  };
  const flushAll = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (typeof item !== 'string') {
      flushAll();
      blocks.push({ kind: 'code', text: item.code });
      blank = false;
      continue;
    }
    if (item.trim() === '') {
      // A blank line ends a paragraph and a quote; a list goes on across it.
      flushPara();
      flushQuote();
      blank = true;
      continue;
    }
    const afterBlank = blank;
    blank = false;
    if (RULE_RE.test(item)) {
      flushAll();
      blocks.push({ kind: 'rule' });
      continue;
    }
    const heading = HEADING_RE.exec(item);
    if (heading) {
      flushAll();
      const text = plain((heading[2] || '').replace(/[ \t]+#+$/, ''));
      if (!text) continue;
      if (heading[1] === '#' && title === null) {
        title = text;
        continue;
      }
      blocks.push({ kind: 'heading', level: heading[1].length >= 3 ? 3 : 2, text });
      continue;
    }
    const picture = PICTURE_LINE_RE.exec(item);
    if (picture) {
      flushAll();
      const alt = plain(picture[1]);
      const src = picture[2].replace(/^<|>$/g, '');
      if (REMOTE_RE.test(src)) {
        // A web or inline picture is not fetched: its link stays as text, and the reply says so.
        blocks.push({ kind: 'paragraph', text: alt ? `${alt} (${src})` : src });
        warnings.push(`picture ${src} was not imported (only pictures in the files can be); its link is kept as text`);
      } else {
        blocks.push({ kind: 'image', alt, src });
      }
      continue;
    }
    const q = QUOTE_RE.exec(item);
    if (q) {
      flushPara();
      flushList();
      if (!quote) quote = [];
      if (q[1].trim()) quote.push(q[1].trim());
      continue;
    }
    const li = ITEM_RE.exec(item);
    if (li) {
      flushPara();
      flushQuote();
      const rest = (li[2] || '').trim();
      // A bare dash or number has no text to keep.
      if (!rest) continue;
      const task = TASK_RE.exec(rest);
      let kind = /^\d/.test(li[1]) ? 'numbered' : 'bullet';
      let entry = { raw: rest, done: false };
      if (task) {
        kind = 'task';
        entry = { raw: (task[2] || '').trim(), done: task[1].toLowerCase() === 'x' };
      }
      if (!list || list.kind !== kind) {
        flushList();
        list = { kind, items: [] };
      }
      list.items.push(entry);
      continue;
    }
    if (item.includes('|') && i + 1 < items.length && typeof items[i + 1] === 'string' && isTableSeparator(items[i + 1], item)) {
      flushAll();
      const head = cellsOf(item).map((c) => plain(c));
      const rows = [];
      let j = i + 2;
      while (j < items.length && typeof items[j] === 'string' && items[j].trim() && items[j].includes('|')) {
        const parts = cellsOf(items[j]).map((c, k) => {
          const value = plain(c);
          if (!value) return '';
          return head[k] ? `${head[k]}: ${value}` : value;
        });
        const row = parts.filter(Boolean).join(CELL_SEP);
        if (row) rows.push(row);
        j += 1;
      }
      if (rows.length > 0) blocks.push({ kind: 'paragraph', text: rows.join('\n') });
      i = j - 1;
      continue;
    }
    // A line after a list item is part of that item when it is indented or comes straight after the item (a wrapped line).
    if (list && (!afterBlank || /^[ \t]/.test(item))) {
      const last = list.items[list.items.length - 1];
      last.raw = `${last.raw} ${item.trim()}`.trim();
      continue;
    }
    flushList();
    flushQuote();
    if (!para) para = [];
    para.push(item.trim());
  }
  flushAll();
  return { title, blocks, warnings };
}

/**
 * Converts a markdown text to doc blocks. Gives { title, blocks, warnings }: title is the first # heading (or null), and
 * each block is one of { kind: 'heading', level: 2|3, text }, { kind: 'paragraph', text }, { kind: 'bullet'|'numbered'|'task',
 * items: [{ text, done? }] }, { kind: 'quote', text }, { kind: 'image', alt, src } (src as written, relative to the file),
 * { kind: 'code', text }, or { kind: 'rule' }. warnings lists what was not taken as it was (a web picture, for one).
 * Nothing is read from disk here and nothing in the text is run.
 */
function convert(markdownText) {
  const { title, blocks, warnings } = readBlocks(sourceItems(markdownText));
  return { title, blocks, warnings };
}

module.exports = { convert, plain };
