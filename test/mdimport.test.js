'use strict';
// Tests for server/mdimport.js: the markdown reader that turns an agent's .md file into doc blocks. Pure: no files, no doc.
// Each rule has its own test: headings and the title, paragraphs, lists (merging, ticks, nesting), quotes, tables, the inline
// marks, pictures (local and web), code fences, HTML comments, front matter, the file's bytes (BOM, CRLF, control characters)
// and the speed on a long file.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { convert, plain } = require('../server/mdimport.js');

test('headings: ## is level 2, ### and deeper are level 3; the first # is the title and not a block; later # are level 2', () => {
  const r = convert('# Plan\n## Ideas\n### Detail\n#### Deeper\n# Second\n');
  assert.equal(r.title, 'Plan');
  assert.deepEqual(r.blocks, [
    { kind: 'heading', level: 2, text: 'Ideas' },
    { kind: 'heading', level: 3, text: 'Detail' },
    { kind: 'heading', level: 3, text: 'Deeper' },
    { kind: 'heading', level: 2, text: 'Second' },
  ]);
});

test('headings: the closing hashes go, the title is plain text, and #tag without a space is text', () => {
  const r = convert('# **Plan** `v2` ##\n## Notes ##\n#tag is words\n');
  assert.equal(r.title, 'Plan v2');
  assert.deepEqual(r.blocks, [
    { kind: 'heading', level: 2, text: 'Notes' },
    { kind: 'paragraph', text: '#tag is words' },
  ]);
});

test('title: no H1 gives null; an empty H1 is not a title and the next H1 is', () => {
  assert.equal(convert('## Only sections\ntext').title, null);
  assert.equal(convert('#\n# Real title\n').title, 'Real title');
});

test('paragraphs: consecutive lines are one paragraph joined with a space; a blank line ends it', () => {
  const r = convert('one line\ncontinued here\n\nsecond   paragraph\n\n\nthird');
  assert.deepEqual(r.blocks, [
    { kind: 'paragraph', text: 'one line continued here' },
    { kind: 'paragraph', text: 'second paragraph' },
    { kind: 'paragraph', text: 'third' },
  ]);
});

test('lists: - * + bullets are one bullet list, consecutive same-kind items merge, blank lines between them do not split', () => {
  const r = convert('- a\n* b\n+ c\n\n- d');
  assert.deepEqual(r.blocks, [{ kind: 'bullet', items: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }] }]);
});

test('lists: numbered items (1. or 1)) are an ordered list; a change of kind starts a new list', () => {
  const r = convert('1. one\n2) two\n- bullet\n- again\n1. three');
  assert.deepEqual(r.blocks, [
    { kind: 'numbered', items: [{ text: 'one' }, { text: 'two' }] },
    { kind: 'bullet', items: [{ text: 'bullet' }, { text: 'again' }] },
    { kind: 'numbered', items: [{ text: 'three' }] },
  ]);
});

test('lists: task items keep their tick (- [ ], - [x], * [X]); a task list is its own list', () => {
  const r = convert('- [ ] open\n- [x] done\n* [X] also done\n- [ ]\n- plain');
  assert.deepEqual(r.blocks, [
    { kind: 'task', items: [{ text: 'open', done: false }, { text: 'done', done: true }, { text: 'also done', done: true }, { text: '', done: false }] },
    { kind: 'bullet', items: [{ text: 'plain' }] },
  ]);
});

test('lists: nested items (any indent) flatten into the same list; a wrapped line joins the item before it', () => {
  const r = convert('- top\n  - nested\n      - deeper\n  wrapped onto a line\n- last');
  assert.deepEqual(r.blocks, [{ kind: 'bullet', items: [{ text: 'top' }, { text: 'nested' }, { text: 'deeper wrapped onto a line' }, { text: 'last' }] }]);
});

test('lists: a paragraph after a blank line closes the list; an indented line after a blank stays in the item', () => {
  const r = convert('- item\n\nA paragraph.\n\n- item two\n\n  more of item two');
  assert.deepEqual(r.blocks, [
    { kind: 'bullet', items: [{ text: 'item' }] },
    { kind: 'paragraph', text: 'A paragraph.' },
    { kind: 'bullet', items: [{ text: 'item two more of item two' }] },
  ]);
});

test('lists: a bare dash or number has no text and is dropped; 2024 and 1.5 at the start of text are not list items', () => {
  assert.deepEqual(convert('-\n1.\n').blocks, []);
  assert.deepEqual(convert('1.5 GB free').blocks, [{ kind: 'paragraph', text: '1.5 GB free' }]);
});

test('quotes: lines in a row are one quote, joined with a space; a blank line ends it', () => {
  const r = convert('> one\n> two\n>\n> three\n\n> next');
  assert.deepEqual(r.blocks, [
    { kind: 'quote', text: 'one two three' },
    { kind: 'quote', text: 'next' },
  ]);
});

test('tables: a header row and a delimiter row make one paragraph, one line per row, "Header: value" joined by a middle dot', () => {
  const r = convert('| Name | Qty |\n|:---|---:|\n| apple | 3 |\n| | 4 |\n| empty | |');
  assert.deepEqual(r.blocks, [{ kind: 'paragraph', text: 'Name: apple · Qty: 3\nQty: 4\nName: empty' }]);
});

test('tables: a line with pipes and no delimiter row under it is text; the header itself is not written', () => {
  const r = convert('a | b\nnot a table');
  assert.deepEqual(r.blocks, [{ kind: 'paragraph', text: 'a | b not a table' }]);
  assert.equal(convert('| h |\n|---|\n').blocks.length, 0, 'a table with no rows gives no block');
});

test('inline: bold, italic, strike and code lose their marks', () => {
  assert.equal(plain('**bold** and __also bold__'), 'bold and also bold');
  assert.equal(plain('*it* and _it too_'), 'it and it too');
  assert.equal(plain('~~gone~~ and `code here`'), 'gone and code here');
});

test('inline: snake_case_names and words with underscores or stars inside are kept as they are', () => {
  assert.equal(plain('snake_case_names here'), 'snake_case_names here');
  assert.equal(plain('2 * 3 * 4 is 24'), '2 * 3 * 4 is 24');
  assert.equal(plain('__init__ file'), 'init file', 'a double-underscore pair at word edges is bold, as markdown has it');
});

test('inline: nested bold with italic inside, and unmatched markers stay as written', () => {
  assert.equal(plain('**bold *it***'), 'bold it');
  assert.equal(plain('***both*** done'), 'both done');
  assert.equal(plain('**unmatched and *half'), '**unmatched and *half');
});

test('inline: a link reads "text (url)", a link with parentheses in its url keeps them, an empty label gives the url', () => {
  assert.equal(plain('[docs](https://example.com/a)'), 'docs (https://example.com/a)');
  assert.equal(plain('[wiki](https://en.wikipedia.org/wiki/Cat_(film))'), 'wiki (https://en.wikipedia.org/wiki/Cat_(film))');
  assert.equal(plain('[](https://x.io)'), 'https://x.io');
});

test('inline: an autolink is the address; a picture inline in text is its alt text; raw HTML tags go, <br> is a space', () => {
  assert.equal(plain('see <https://auto.example/x> now'), 'see https://auto.example/x now');
  assert.equal(plain('a ![alt text](a.png) here'), 'a alt text here');
  assert.equal(plain('<span class="x">one</span> <br/> two'), 'one two');
});

test('inline: backslash escapes give the character alone, and a code span is not read for marks', () => {
  assert.equal(plain('\\*not italic\\* and \\_not\\_ and \\\\ slash'), '*not italic* and _not_ and \\ slash');
  assert.equal(plain('`**kept** [x](y)`'), '**kept** [x](y)');
});

test('pictures: a line that is only ![caption](src) is an image block, with the caption as alt', () => {
  const r = convert('![The hall](art/hall.png)\n![](shot.jpg)\n![t](<with space.png> "title")');
  assert.deepEqual(r.blocks, [
    { kind: 'image', alt: 'The hall', src: 'art/hall.png' },
    { kind: 'image', alt: '', src: 'shot.jpg' },
    { kind: 'image', alt: 't', src: 'with space.png' },
  ]);
  assert.deepEqual(r.warnings, []);
});

test('pictures: an image inside a sentence is text (its alt), not a block', () => {
  assert.deepEqual(convert('Look at ![hall](hall.png) here.').blocks, [{ kind: 'paragraph', text: 'Look at hall here.' }]);
});

test('pictures: a web or data picture is not imported: its link stays as text, and a warning says so', () => {
  const r = convert('![Logo](https://example.com/logo.png)\n![](data:image/png;base64,AAAA)');
  assert.deepEqual(r.blocks, [
    { kind: 'paragraph', text: 'Logo (https://example.com/logo.png)' },
    { kind: 'paragraph', text: 'data:image/png;base64,AAAA' },
  ]);
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[0], /https:\/\/example\.com\/logo\.png/);
  assert.match(r.warnings[1], /data:image\/png/);
});

test('code: a fence (``` or ~~~) is one code block with its lines as written; no marks are read inside', () => {
  const r = convert('```js\n**not bold** [x](y)\n# not a heading\n```\n~~~\ntilde <b>tag</b>\n~~~');
  assert.deepEqual(r.blocks, [
    { kind: 'code', text: '**not bold** [x](y)\n# not a heading' },
    { kind: 'code', text: 'tilde <b>tag</b>' },
  ]);
  assert.equal(r.title, null);
});

test('code: an unclosed fence runs to the end of the text; a fence closes only with its own mark', () => {
  assert.deepEqual(convert('```\nline one\n~~~\nline two').blocks, [{ kind: 'code', text: 'line one\n~~~\nline two' }]);
});

test('code: an HTML comment inside a fence is kept as it is', () => {
  assert.deepEqual(convert('```\n<!-- keep me -->\n```').blocks, [{ kind: 'code', text: '<!-- keep me -->' }]);
});

test('comments: a single-line HTML comment is dropped, text around it stays', () => {
  assert.deepEqual(convert('before <!-- hidden --> after').blocks, [{ kind: 'paragraph', text: 'before after' }]);
  assert.deepEqual(convert('<!-- only a comment -->\n\ntext').blocks, [{ kind: 'paragraph', text: 'text' }]);
});

test('comments: a comment over several lines is dropped whole, including a heading or list inside it', () => {
  const r = convert('# Title\n<!--\n# not a heading\n- not a list\n-->\n## Real\ntext');
  assert.equal(r.title, 'Title');
  assert.deepEqual(r.blocks, [
    { kind: 'heading', level: 2, text: 'Real' },
    { kind: 'paragraph', text: 'text' },
  ]);
});

test('front matter: a YAML block at the very top is dropped; a --- rule later on is not front matter', () => {
  assert.deepEqual(convert('---\ntitle: Notes\ntags: [a]\n---\n# Doc\nbody').blocks, [{ kind: 'paragraph', text: 'body' }]);
  assert.equal(convert('---\ntitle: Notes\n---\n# Doc').title, 'Doc');
  const notYaml = convert('---\n# Heading\n---\ntext');
  assert.equal(notYaml.title, 'Heading', 'no front matter here, so the # line is the title');
  assert.deepEqual(notYaml.blocks, [{ kind: 'rule' }, { kind: 'rule' }, { kind: 'paragraph', text: 'text' }]);
});

test('rules: three or more of -, * or _ is a rule, and it is not a list', () => {
  assert.deepEqual(convert('---\n\n* * *\n___').blocks, [{ kind: 'rule' }, { kind: 'rule' }, { kind: 'rule' }]);
});

test('file bytes: a BOM, CRLF line ends and a file with no H1 read the same as LF text', () => {
  const r = convert('﻿# BOM title\r\n\r\nfirst\r\nline\r\n\r\n- item\r\n');
  assert.equal(r.title, 'BOM title');
  assert.deepEqual(r.blocks, [
    { kind: 'paragraph', text: 'first line' },
    { kind: 'bullet', items: [{ text: 'item' }] },
  ]);
  assert.deepEqual(convert('just words\nand more'), { title: null, blocks: [{ kind: 'paragraph', text: 'just words and more' }], warnings: [] });
});

test('file bytes: an empty text, or one that is only blank lines, gives no blocks and no title', () => {
  assert.deepEqual(convert(''), { title: null, blocks: [], warnings: [] });
  assert.deepEqual(convert('\n\n  \n\t\n'), { title: null, blocks: [], warnings: [] });
  assert.deepEqual(convert(undefined), { title: null, blocks: [], warnings: [] });
});

test('file bytes: NUL and other control characters are cut out; tabs and newlines stay', () => {
  const r = convert('a\u0000b\u0001c\u0007d\u001be\tf\n\u007fnext');
  assert.deepEqual(r.blocks, [{ kind: 'paragraph', text: 'abcde f next' }], 'the tab reads as a space in plain text');
  assert.equal(convert('x\ty').blocks[0].text, 'x y');
  assert.equal(convert('x\u0000\ty').blocks[0].text, 'x y');
});

test('text: a block of text over the doc limit is not cut here (the route cuts and warns); a long file is read in one go', () => {
  const long = 'x'.repeat(15000);
  assert.equal(convert(long).blocks[0].text.length, 15000);
});

test('speed: a 10,000-line file with marks on every line is read in well under a second', () => {
  const lines = [];
  for (let i = 0; i < 10000; i += 1) {
    lines.push(i % 4 === 0 ? `## Section ${i}` : i % 4 === 1 ? `- item **b${i}** with \`c\` and [l](http://x/${i}) snake_case_${i}` : `text ${i} *it* _x_ **a`);
  }
  const started = Date.now();
  const r = convert(lines.join('\n'));
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  assert.ok(r.blocks.length > 0);
});

test('speed: pathological marks on one long line do not hang the reader', () => {
  const bad = `${'**a '.repeat(20000)}${'[x]('.repeat(5000)}${'`'.repeat(5000)}${'*'.repeat(5000)}`;
  const started = Date.now();
  convert(bad);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test('safety: markdown is only text; script tags, script links and command text are read as plain text and nothing runs', () => {
  const r = convert('<script>process.exit(1)</script>\n\n[bad](javascript:alert(1))\n\n`$(rm -rf /)`');
  assert.deepEqual(r.blocks, [
    { kind: 'paragraph', text: 'process.exit(1)' },
    { kind: 'paragraph', text: 'bad (javascript:alert(1))' },
    { kind: 'paragraph', text: '$(rm -rf /)' },
  ]);
});
