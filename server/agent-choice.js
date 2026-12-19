'use strict';
// Reads the menu Claude Code shows while it waits for a choice out of a captured screen: the folder trust question,
// a permission yes or no (numbered options), or a list of unnumbered options that ends in a footer such as
// "Enter to confirm · Esc to cancel" (the real trust screen). Pure: no tmux and no I/O, so it is tested on its own.
// Used by agents.js (choice, choose, cancelChoice) and served to the web and phone views through /api/agents/:id/choice.

// Only the bottom of the drawn screen is read: the last BOTTOM_LINES lines, once the blank rows under the last drawn line
// are dropped (a short screen leaves its menu near the top of the pane, with empty rows below it).
const BOTTOM_LINES = 30;
// One numbered option: an optional box border, an optional highlight mark ('❯' or '›'), "N. " and the label, then an
// optional trailing box border.
const OPTION_RE = /^\s*(?:│\s*)?([❯›])?\s*(\d+)\.\s+(\S.*?)\s*(?:│\s*)?$/u;
// One unnumbered option: the indent (an optional box border, an optional highlight mark, then spaces) and the label.
// The label starts at the same column on every option, so the indent's length is the option's column.
const PLAIN_OPTION_RE = /^(\s*(?:│\s*)?(?:[❯›]\s*)?)(\S.*?)\s*(?:│\s*)?$/u;
// The footer under an unnumbered menu. Without one, a list of plain lines is not a menu.
const FOOTER_RE = /Enter to confirm|Esc to cancel|Esc to exit/u;
// How many lines above the options are searched for the question of an unnumbered menu.
const QUESTION_WINDOW = 8;
// The input box's rule lines (the top and bottom edges), 20 or more '─' and nothing else.
const RULE_RE = /^\s*─{20,}\s*$/u;
// The input box's prompt line, which starts with '❯'.
const PROMPT_RE = /^\s*❯/u;

// The numbered option on a line, as { n, label, marked }, or null when the line is not one.
function optionOf(line) {
  const m = OPTION_RE.exec(String(line));
  if (!m) return null;
  return { n: Number(m[2]), label: m[3].trim(), marked: !!m[1] };
}

// The unnumbered option on a line, as { col, label, marked }, or null. Numbered lines are not counted here.
function plainOptionOf(line) {
  if (optionOf(line)) return null;
  const m = PLAIN_OPTION_RE.exec(String(line));
  if (!m || !m[2]) return null;
  return { col: m[1].length, label: m[2].trim(), marked: /[❯›]/u.test(m[1]) };
}

// True when the input box is drawn below line `last`: a rule, a prompt line, and another rule, in that order.
// A menu with the input box under it is not a pending choice, since the box shows only when no menu is up.
function inputBoxBelow(lines, last) {
  for (let i = last + 1; i + 2 < lines.length; i++) {
    if (RULE_RE.test(lines[i]) && PROMPT_RE.test(lines[i + 1]) && !optionOf(lines[i + 1]) && RULE_RE.test(lines[i + 2])) return true;
  }
  return false;
}

// A line with its box borders and spaces taken off.
function plain(line) {
  return String(line).replace(/^\s*│/u, '').replace(/│\s*$/u, '').trim();
}

// The nearest line above the options that is not empty, not a rule and not an option. '' when there is none.
function questionAbove(lines, first) {
  for (let i = first - 1; i >= 0; i--) {
    if (optionOf(lines[i])) continue;
    const text = plain(lines[i]);
    if (!text || /^─+$/u.test(text)) continue;
    return text;
  }
  return '';
}

// The question of an unnumbered menu: the nearest line within QUESTION_WINDOW lines above the options that has a '?',
// cut after that '?'. Else the nearest line that is not empty (questionAbove).
function plainQuestionAbove(lines, first) {
  for (let i = first - 1; i >= Math.max(0, first - QUESTION_WINDOW); i--) {
    const text = plain(lines[i]);
    if (text.includes('?')) return text.slice(0, text.indexOf('?') + 1).trim();
  }
  return questionAbove(lines, first);
}

// A numbered menu in the lines: the bottom run of options, numbered 1..k, with exactly one highlighted. Null otherwise.
function numberedMenu(lines) {
  const opts = lines.map(optionOf);
  let last = opts.length - 1;
  while (last >= 0 && !opts[last]) last--;
  if (last < 0) return null;
  if (inputBoxBelow(lines, last)) return null;
  // The run of options that ends at the bottom one and counts down by one as it goes up: a list above the menu stops it.
  let first = last;
  while (first > 0 && opts[first - 1] && opts[first - 1].n === opts[first].n - 1) first--;
  const block = opts.slice(first, last + 1);
  if (block.length < 2 || block.some((o, i) => o.n !== i + 1)) return null;
  const marked = block.filter((o) => o.marked);
  if (marked.length !== 1) return null;
  return {
    question: questionAbove(lines, first),
    options: block.map((o) => ({ n: o.n, label: o.label })),
    selected: marked[0].n,
  };
}

// An unnumbered menu: two or more option lines at the same column, one highlighted, directly above the footer (blank
// lines allowed). The options are numbered 1..k by position. Null otherwise.
function plainMenu(lines) {
  let footer = lines.length - 1;
  while (footer >= 0 && !FOOTER_RE.test(lines[footer])) footer--;
  if (footer < 0) return null;
  let last = footer - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  const bottom = last >= 0 ? plainOptionOf(lines[last]) : null;
  if (!bottom) return null;
  // The run above the bottom option: the option lines at its column, with no blank line between them.
  const run = [bottom];
  let first = last;
  while (first > 0 && lines[first - 1].trim()) {
    const o = plainOptionOf(lines[first - 1]);
    if (!o || o.col !== bottom.col) break;
    run.unshift(o);
    first--;
  }
  if (run.length < 2) return null;
  const marked = run.filter((o) => o.marked);
  if (marked.length !== 1) return null;
  return {
    question: plainQuestionAbove(lines, first),
    options: run.map((o, i) => ({ n: i + 1, label: o.label })),
    selected: run.indexOf(marked[0]) + 1,
  };
}

// The menu on a captured screen: { question, options: [{ n, label }], selected } where selected is the number of the
// highlighted option. Null when there is no menu. A numbered menu is tried first, then an unnumbered one with a footer.
// A numbered list with the input box under it is agent output, not a menu.
function parseChoice(screen) {
  const all = String(screen == null ? '' : screen).split('\n');
  let end = all.length;
  while (end > 0 && !all[end - 1].trim()) end--;
  const lines = all.slice(0, end).slice(-BOTTOM_LINES);
  return numberedMenu(lines) || plainMenu(lines);
}

module.exports = { parseChoice };
