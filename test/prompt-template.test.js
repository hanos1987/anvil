'use strict';
// Tests for the prompt filler (server/prompt-template.js): {{OWNER}}, the {{LOCAL:<name>}} overlay lines and what a missing
// overlay leaves behind. Each test passes its own env. The last test renders the shipped prompts as a fresh install gets them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tpl = require('../server/prompt-template.js');

const REPO = path.join(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'local.json');
// A fresh install: no local file, and no prompts folder (so no overlays).
const FRESH = { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_PROMPTS_DIR: '/nonexistent-anvil-prompts' };

/** A temp prompts folder with the given overlay files ({ name: text }). Returns { dir, env } with the env pointing at it. */
function notes(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-prompts-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${name}.md`), text);
  return { dir, env: { ANVIL_LOCAL_FILE: FIXTURE, ANVIL_PROMPTS_DIR: dir } };
}

test('{{OWNER}} becomes the owner name, every time it appears', () => {
  assert.equal(tpl.render('Hi {{OWNER}}, {{OWNER}}\'s desk.', { ANVIL_LOCAL_FILE: FIXTURE }), 'Hi Sam, Sam\'s desk.');
  assert.equal(tpl.render('Hi {{OWNER}}.', { ...FRESH, ANVIL_OWNER_NAME: 'Kim' }), 'Hi Kim.');
  assert.equal(tpl.render('Hi {{OWNER}}.', FRESH), 'Hi the owner.', 'a fresh install says "the owner"');
});

test('{{LOCAL:name}} is replaced by the overlay file, inserted as it is', () => {
  const t = notes({ notes: 'line one\nline two\n' });
  try {
    assert.equal(tpl.render('before\n{{LOCAL:notes}}\nafter\n', t.env), 'before\nline one\nline two\nafter\n');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('an overlay without a final newline gets one', () => {
  const t = notes({ notes: 'only line' });
  try {
    assert.equal(tpl.render('a\n{{LOCAL:notes}}\nb\n', t.env), 'a\nonly line\nb\n');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('a missing overlay removes its whole line, with no blank line left behind', () => {
  assert.equal(tpl.render('a\n{{LOCAL:missing}}\nb\n', FRESH), 'a\nb\n');
  assert.equal(tpl.render('a\n\n{{LOCAL:missing}}\nb\n', FRESH), 'a\n\nb\n', 'a blank line before it stays, once');
  assert.equal(tpl.render('a\n{{LOCAL:missing}}\n\nb\n', FRESH), 'a\n\nb\n', 'and a blank line after it, once');
  assert.equal(tpl.render('a\n{{LOCAL:missing}}', FRESH), 'a\n', 'at the end of the text too');
});

test('an overlay is inserted as it is: its own {{OWNER}} and {{LOCAL:...}} are not filled or placed again', () => {
  const t = notes({ notes: 'Ask {{OWNER}} first.\n{{LOCAL:other}}\n', other: 'never seen\n' });
  try {
    assert.equal(tpl.render('{{LOCAL:notes}}\n', t.env), 'Ask {{OWNER}} first.\n{{LOCAL:other}}\n');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('a placeholder with a bad name, or not alone on its line, is left alone', () => {
  for (const text of ['{{LOCAL:Bad_Name}}\n', '{{LOCAL:../secret}}\n', '{{LOCAL:}}\n', '{{LOCAL:-x}}\n', 'see {{LOCAL:notes}}\n', ' {{LOCAL:notes}}\n', '{{LOCAL:notes}} tail\n']) {
    const t = notes({ notes: 'NOTES\n' });
    try {
      assert.equal(tpl.render(text, t.env), text, text);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  }
});

test('a block with a note: the note replaces the whole block, markers and generic lines included, and is not filled', () => {
  const t = notes({ blk: 'Ask {{OWNER}} first.\nSecond line\n' });
  try {
    assert.equal(tpl.render('a\n{{LOCAL:blk}}\ngeneric {{OWNER}}\n{{/LOCAL}}\nb\n', t.env), 'a\nAsk {{OWNER}} first.\nSecond line\nb\n');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('a block note without a final newline gets one', () => {
  const t = notes({ blk: 'only line' });
  try {
    assert.equal(tpl.render('a\n{{LOCAL:blk}}\ng\n{{/LOCAL}}\nb\n', t.env), 'a\nonly line\nb\n');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('a block without a note keeps its generic lines, filled, and loses only the markers', () => {
  assert.equal(tpl.render('a\n{{LOCAL:missing}}\nHi {{OWNER}}.\nMore.\n{{/LOCAL}}\nb\n', FRESH), 'a\nHi the owner.\nMore.\nb\n');
  assert.equal(tpl.render('a\n\n{{LOCAL:missing}}\ng\n{{/LOCAL}}\n\nb\n', FRESH), 'a\n\ng\n\nb\n', 'blank lines around it stay as they are');
});

test('an empty note removes the whole block, generic lines and all', () => {
  const t = notes({ blk: '' });
  try {
    assert.equal(tpl.render('a\n{{LOCAL:blk}}\ngeneric one\ngeneric two\n{{/LOCAL}}\nb\n', t.env), 'a\nb\n');
    assert.equal(tpl.render('a\n\n{{LOCAL:blk}}\ng\n{{/LOCAL}}\n\nb\n', t.env), 'a\n\n\nb\n', 'the two blank lines stay, as the text had them');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('a block with no generic lines takes its note in place', () => {
  const t = notes({ blk: 'added\n' });
  try {
    assert.equal(tpl.render('a\n{{LOCAL:blk}}\n{{/LOCAL}}\nb\n', t.env), 'a\nadded\nb\n');
    assert.equal(tpl.render('a\n{{LOCAL:none}}\n{{/LOCAL}}\nb\n', FRESH), 'a\nb\n', 'and nothing without a note');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('a block cannot hold another block: the nesting is refused with a clear error', () => {
  assert.throws(() => tpl.render('{{LOCAL:outer}}\n{{LOCAL:inner}}\nx\n{{/LOCAL}}\n{{/LOCAL}}\n', FRESH), /\{\{LOCAL:outer\}\} at line 1 is not closed before \{\{LOCAL:inner\}\} at line 2.*cannot hold another block/);
});

test('a block that is not closed before the next block opens is an error', () => {
  assert.throws(() => tpl.render('a\n{{LOCAL:one}}\nx\n{{LOCAL:two}}\ny\n{{/LOCAL}}\n', FRESH), /\{\{LOCAL:one\}\} at line 2 is not closed/);
});

test('a closing line with no block before it is an error', () => {
  assert.throws(() => tpl.render('a\n{{/LOCAL}}\nb\n', FRESH), /\{\{\/LOCAL\}\} at line 2 has no/);
});

test('the single-line form is unchanged: the line is replaced by the note, or removed with no note', () => {
  const t = notes({ one: 'NOTE\n' });
  try {
    assert.equal(tpl.render('a\n{{LOCAL:one}}\nb\n', t.env), 'a\nNOTE\nb\n');
    assert.equal(tpl.render('a\n{{LOCAL:two}}\nb\n', t.env), 'a\nb\n');
    assert.equal(tpl.render('a\n{{LOCAL:two}}\n{{OWNER}}\n', FRESH), 'a\nthe owner\n');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('renderFile reads the file and renders it', () => {
  const t = notes({ notes: 'NOTES\n' });
  const file = path.join(t.dir, 'prompt.md');
  try {
    fs.writeFileSync(file, '# {{OWNER}}\n{{LOCAL:notes}}\n');
    assert.equal(tpl.renderFile(file, t.env), '# Sam\nNOTES\n');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('the shipped prompts, as a fresh install renders them, say nothing about the owner or his machine', () => {
  const files = [
    ...fs.readdirSync(path.join(REPO, 'server', 'prompts')).filter((f) => f.endsWith('.md')).map((f) => path.join(REPO, 'server', 'prompts', f)),
    path.join(REPO, 'server', 'desktop', 'pm.md'),
  ];
  assert.ok(files.length >= 5, 'the prompt files are there');
  // The old owner's name and paths, joined here so that this file holds no literal copy of them.
  const OLD = ['b', 'en'].join('');
  const banned = [['B', 'en'].join(''), '/home/' + OLD, '/' + 'root' + '/'];
  for (const file of files) {
    const text = tpl.renderFile(file, FRESH);
    for (const word of banned) assert.equal(text.includes(word), false, `${path.basename(file)} has "${word}"`);
    assert.equal(/\{\{(OWNER|LOCAL:|ANVIL_DIR)/.test(text), false, `${path.basename(file)} has a placeholder left`);
    assert.equal(text.includes('\n\n\n'), false, `${path.basename(file)} has a double blank line`);
  }
});

test('{{ANVIL_DIR}} is the ANVIL_DIR setting, or the folder the running code is in when it is not set', () => {
  assert.equal(tpl.render('in {{ANVIL_DIR}}.', { ...FRESH, ANVIL_DIR: '/srv/anvil' }), 'in /srv/anvil.');
  assert.equal(tpl.render('in {{ANVIL_DIR}}.', FRESH), `in ${REPO}.`, 'a fresh install gets the repo root');
});

test('the generic PM prompt has the Anvil folder note, with the real folder filled in and no placeholder left', () => {
  const text = tpl.renderFile(path.join(REPO, 'server', 'prompts', 'pm.md'), FRESH);
  const at = text.indexOf("## Anvil's own code");
  assert.ok(at > 0, 'the note is there');
  const note = text.slice(at, text.indexOf('## Rules', at));
  assert.ok(note.includes(`Anvil's code lives in ${REPO}.`), 'the folder is named');
  assert.ok(note.includes(`Add existing folder and enter ${REPO};`), 'the step to add it as a project names it too');
  assert.ok(note.includes('Project folders'), 'and the folder switch is named');
  assert.ok(note.includes('npm test') && note.includes('own yes'), 'the tests and the restart rule are there');
  assert.equal(text.includes('{{ANVIL_DIR}}'), false);
});

test('no generic prompt says he, him, his or himself for the owner: rendered with no overlays, every line is they/them', () => {
  const dir = path.join(REPO, 'server', 'prompts');
  const files = [...fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => path.join(dir, f)), path.join(REPO, 'server', 'desktop', 'pm.md')];
  for (const file of files) {
    const bad = tpl.renderFile(file, FRESH).split('\n').filter((line) => /\b(he|him|his|himself)\b/i.test(line));
    assert.deepEqual(bad, [], `${path.basename(file)} has a he/him/his line`);
  }
});

test('{{THEY}}, {{THEM}}, {{THEIR}} are they/them/their with no local file, and the local file ownerPronouns with it', () => {
  assert.equal(tpl.render('{{Their}} {{THEY}} {{THEM}} {{THEIR}}.', FRESH), 'Their they them their.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-pronouns-'));
  const file = path.join(dir, 'local.json');
  fs.writeFileSync(file, JSON.stringify({ ownerPronouns: { subject: 'he', object: 'him', possessive: 'his' } }));
  const env = { ANVIL_LOCAL_FILE: file, ANVIL_PROMPTS_DIR: '/nonexistent-anvil-prompts' };
  assert.equal(tpl.render('{{Their}} {{THEY}} {{THEM}} {{THEIR}}.', env), 'His he him his.');
  fs.writeFileSync(file, JSON.stringify({ ownerPronouns: { subject: 'she' } }));
  assert.equal(tpl.render('{{They}} {{THEIR}}.', env), 'She their.', 'a key left out keeps its default');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a bad ownerPronouns entry is refused, and the message names the file and the key', () => {
  const local = require('../server/local.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-pronouns-bad-'));
  const file = path.join(dir, 'local.json');
  try {
    for (const bad of [{ subject: 'He' }, { subject: 'he and she' }, { plural: 'x' }, 'he']) {
      fs.writeFileSync(file, JSON.stringify({ ownerPronouns: bad }));
      assert.throws(() => local.read({ ANVIL_LOCAL_FILE: file }), (err) => err.message.startsWith(file) && err.message.includes('ownerPronouns'));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
