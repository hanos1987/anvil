'use strict';
// Fills in the prompt files. {{OWNER}} becomes the owner's name (server/local.js). {{ANVIL_DIR}} becomes the folder Anvil's
// own code runs from: ANVIL_DIR when it is set, else the repo root of the running code. The owner's pronouns (local file key
// ownerPronouns, default they/them/their) fill {{THEY}} (he, she, they), {{THEM}} (him, her, them) and {{THEIR}} (his, her,
// their), and {{They}} and {{Their}} with a capital letter. Use a placeholder only where the sentence reads right with both
// forms ("{{THEY}} can", "{{THEM}} to repeat"). A verb that changes with the person ("he says", "he is") needs a block with
// a note instead. The owner's own notes are the files
// <promptsDir>/<name>.md, inserted as they are, in one of two forms:
// - a line that is only {{LOCAL:<name>}} is replaced by the note. When the note is missing the line goes.
// - a block: a line {{LOCAL:<name>}}, the generic lines, and a line {{/LOCAL}}. A note replaces the whole block, markers
//   included. A missing note keeps the generic lines (markers removed), so a fresh install gets them. An empty note
//   removes the block, so the owner gets his own text only.
// A block cannot hold another block: a placeholder whose next marker line is another placeholder (not its {{/LOCAL}}) is
// an error. Notes are inserted after the fill, so they are never filled again.
const fs = require('fs');
const path = require('path');
const local = require('./local');

const OPEN = /^\{\{LOCAL:([a-z0-9][a-z0-9-]*)\}\}$/;
const CLOSE = /^\{\{\/LOCAL\}\}$/;

// The text of one note as it goes into the prompt: verbatim, with a final newline. An empty note gives ''. null when there is no file.
function note(dir, name) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, `${name}.md`), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (text === '') return '';
  return text.endsWith('\n') ? text : `${text}\n`;
}

// The folder Anvil's own code runs from: ANVIL_DIR, else the repo root (this file's folder's parent).
function anvilDir(env) {
  return env.ANVIL_DIR || path.resolve(__dirname, '..');
}

const cap = (word) => word.charAt(0).toUpperCase() + word.slice(1);

/** The prompt text with the owner's name and Anvil's folder filled in and the owner's notes placed. env defaults to process.env. */
function render(text, env = process.env) {
  const owner = local.ownerName(env);
  const dir = local.promptsDir(env);
  const home = anvilDir(env);
  const p = local.ownerPronouns(env);
  const words = { THEY: p.subject, THEM: p.object, THEIR: p.possessive, They: cap(p.subject), Their: cap(p.possessive) };
  const fill = (part) => {
    let out = part.split('{{OWNER}}').join(owner).split('{{ANVIL_DIR}}').join(home);
    for (const [key, word] of Object.entries(words)) out = out.split(`{{${key}}}`).join(word);
    return out;
  };
  const bare = (line) => line.replace(/\r?\n$/, '');
  const lines = text.split(/(?<=\n)/);
  const out = [];
  let plain = [];
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(bare(lines[i]));
    if (!open) {
      if (CLOSE.test(bare(lines[i]))) throw new Error(`{{/LOCAL}} at line ${i + 1} has no {{LOCAL:...}} line before it`);
      plain.push(lines[i]);
      continue;
    }
    out.push(fill(plain.join('')));
    plain = [];
    const name = open[1];
    // The next marker line says whether this is a block (its {{/LOCAL}} comes next) or a single line.
    let end = i + 1;
    while (end < lines.length && !OPEN.test(bare(lines[end])) && !CLOSE.test(bare(lines[end]))) end++;
    if (end === lines.length) {
      out.push(note(dir, name) ?? '');
      continue;
    }
    if (!CLOSE.test(bare(lines[end]))) {
      const other = OPEN.exec(bare(lines[end]))[1];
      throw new Error(`{{LOCAL:${name}}} at line ${i + 1} is not closed before {{LOCAL:${other}}} at line ${end + 1}: a block cannot hold another block, and it needs its {{/LOCAL}} line`);
    }
    const kept = note(dir, name);
    out.push(kept === null ? fill(lines.slice(i + 1, end).join('')) : kept);
    i = end;
  }
  out.push(fill(plain.join('')));
  return out.join('');
}

/** The prompt file read and rendered (see render). */
function renderFile(file, env = process.env) {
  return render(fs.readFileSync(file, 'utf8'), env);
}

module.exports = { render, renderFile };
