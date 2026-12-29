'use strict';
// What a session's holder starts on Windows (server/holder-argv.js): the program looked up on PATH, and the command lines. The
// quoting is checked against a model of how Windows reads them; the last test runs a real .cmd file, on Windows only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { programFor, quoteArg, batchArg, batchCommandLine } = require('../server/holder-argv');

const HARD = [
  'plain', '', 'two words', 'say "hi"', 'ends in a slash\\', 'C:\\a folder\\', '\\"', 'a & b', 'x | del *', '<in >out', '(1) [2] !three!',
  '100% %PATH% %', '^caret^', 'semi;colon, comma?', "it's `this`", 'tab\there', 'ünïcode 界面',
];

// The Microsoft C runtime's way of splitting a command line into arguments.
function splitLine(line) {
  const args = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (i >= line.length) break;
    let arg = '';
    let quoted = false;
    while (i < line.length && (quoted || (line[i] !== ' ' && line[i] !== '\t'))) {
      let slashes = 0;
      while (line[i] === '\\') { slashes++; i++; }
      if (line[i] === '"') {
        arg += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2) arg += '"';
        else quoted = !quoted;
        i++;
      } else {
        arg += '\\'.repeat(slashes);
        if (i < line.length && (quoted || (line[i] !== ' ' && line[i] !== '\t'))) arg += line[i++];
      }
    }
    args.push(arg);
  }
  return args;
}

// One reading of a line by cmd.exe: a caret makes the next character plain. Nothing may be special without one.
function cmdReads(line) {
  let out = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (!quoted && line[i] === '^') {
      out += line[++i];
      continue;
    }
    if (line[i] === '"') quoted = !quoted;
    else if (!quoted) assert.ok(!'&|<>'.includes(line[i]), `${line[i]} is bare in: ${line}`);
    out += line[i];
  }
  return out;
}

test('an argument to a program comes through as it was', () => {
  for (const arg of HARD) assert.deepEqual(splitLine(quoteArg(arg)), [arg], JSON.stringify(arg));
  assert.deepEqual(splitLine(HARD.map(quoteArg).join(' ')), HARD);
  assert.equal(quoteArg('--flag'), '--flag');
});

test('an argument to a batch file is plain text to cmd.exe both times it reads it', () => {
  for (const arg of HARD) {
    const escaped = batchArg(arg);
    // Every special character is behind a caret, quotes included, so cmd never counts itself inside quotes.
    assert.doesNotMatch(escaped.replace(/\^./g, ''), /[()[\]%!^"`<>&|;, *?]/, JSON.stringify(arg));
    assert.deepEqual(splitLine(cmdReads(cmdReads(escaped))), [arg], JSON.stringify(arg));
  }
});

test('the batch command line, and what it refuses', () => {
  const line = batchCommandLine('C:\\Users\\a b\\tool.cmd', ['x y']);
  assert.ok(line.startsWith('/d /s /v:off /c "C:\\Users\\a^ b\\tool.cmd '), line);
  assert.ok(line.endsWith('"'), line);
  assert.throws(() => batchCommandLine('C:\\tool.cmd', ['two\nlines']), /line break/);
  assert.throws(() => batchCommandLine('C:\\tool.cmd', ['x'.repeat(9000)]), /longer than cmd\.exe takes/);
});

test('on Windows a batch file goes through cmd.exe, or gives way to the program behind it', (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-argv-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const make = (name, text = '') => fs.writeFileSync(path.join(bin, name), text);
  make('claude.exe');
  make('tool.cmd', '@echo off');
  make('shim.cmd', '@"node" "%~dp0\\cli.js" %*');
  make('cli.js');
  const env = { Path: bin, ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  const start = (argv) => programFor(argv, env, bin, 'win32');

  assert.deepEqual(start(['claude', '--resume', 'a b']), { file: path.join(bin, 'claude.exe'), args: '--resume "a b"' });
  assert.deepEqual(start(['claude']), { file: path.join(bin, 'claude.exe'), args: [] });
  const tool = start(['tool', 'a&b']);
  assert.equal(tool.file, env.ComSpec);
  assert.ok(tool.args.startsWith('/d /s /v:off /c "') && tool.args.endsWith(' ^^^"a^^^&b^^^""'), tool.args);
  // An argv that was already wrapped in cmd /c is escaped all the same.
  assert.deepEqual(start([env.ComSpec, '/d', '/c', path.join(bin, 'tool.cmd'), 'a&b']), tool);
  // A .cmd that npm wrote: its script gets the text, line breaks and all.
  assert.deepEqual(start(['shim', 'two\nlines']), { file: process.execPath, args: `${quoteArg(path.join(bin, 'cli.js'))} "two\nlines"` });
  assert.throws(() => start(['tool', 'two\nlines']), /line break/);
  // Elsewhere the argv is left alone.
  assert.deepEqual(programFor(['sh', '-c', 'x "y"'], {}, '/tmp', 'linux'), { file: 'sh', args: ['-c', 'x "y"'] });
});

test('a real .cmd file in a session gets its arguments as they were', { skip: process.platform !== 'win32' }, async () => {
  const sessions = require('../server/sessions');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil cmd '));
  const out = path.join(root, 'args.json');
  fs.writeFileSync(path.join(root, 'args.js'), `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));setInterval(() => {}, 1000);`);
  // Not written the way npm writes one, so that cmd.exe really runs it.
  fs.writeFileSync(path.join(root, 'tool.cmd'), `@echo off\r\nset HERE=%~dp0\r\n"${process.execPath}" "%HERE%args.js" %*\r\n`);
  const layer = sessions.create({ config: { home: path.join(root, 'data'), env: process.env } });
  const args = HARD.filter((a) => !/[^\x20-\x7e]/.test(a)); // cmd.exe reads a batch file in the console's code page
  try {
    await layer.newSession('cmd', root, [path.join(root, 'tool'), ...args]);
    for (let i = 0; i < 100 && !fs.existsSync(out); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(fs.existsSync(out), `the batch file did not run:\n${await layer.capture('cmd').catch((e) => e.message)}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), args);
  } finally {
    await layer.kill('cmd');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
