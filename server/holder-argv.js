'use strict';
// What a holder (server/holder.js) starts, from a session's argv. Outside Windows that is the argv as it is. On Windows the
// program is found the way the rest of the server finds it (server/programs.js). A .cmd or .bat file has to go through cmd.exe,
// which reads its command line its own way: every character it treats as special is escaped, so that an argument can never
// become a command. Where the program behind a .cmd is known, that is started instead, and takes any text.
const path = require('path');
const programs = require('./programs');

const BATCH_RE = /\.(cmd|bat)$/i;
const SHELL_RE = /(^|[\\/])cmd(\.exe)?$/i;
const CMD_SPECIAL_RE = /([()\][%!^"`<>&|;, *?])/g;
const CMD_LINE_MAX = 8000; // cmd.exe stops at 8191 characters

// An argument as a program's own start-up code splits the command line (the Microsoft C runtime rules).
const escapeQuotes = (arg) => arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
const quoteArg = (arg) => (arg !== '' && !/[\s"]/.test(arg) ? arg : `"${escapeQuotes(arg)}"`);
// An empty array, not an empty string: with a string node-pty leaves a program path that has spaces unquoted.
const commandLine = (args) => (args.length ? args.map(quoteArg).join(' ') : []);

// The same for an argument to a batch file. cmd.exe reads it twice (once on its own command line, once more where the batch
// file passes it on with %*), so what cmd treats as special is escaped twice.
const batchArg = (arg) => `"${escapeQuotes(arg)}"`.replace(CMD_SPECIAL_RE, '^$1').replace(CMD_SPECIAL_RE, '^$1');

// cmd.exe's arguments that run a batch file with these arguments, as one string.
function batchCommandLine(file, args) {
  // cmd.exe ends a command at a line break, and there is no way to escape one.
  if (args.some((a) => /[\r\n\0]/.test(a))) throw new Error(`${path.win32.basename(file)} is a batch file, which cannot take an argument with a line break`);
  const line = [file.replace(CMD_SPECIAL_RE, '^$1'), ...args.map(batchArg)].join(' ');
  if (line.length > CMD_LINE_MAX) throw new Error(`the command for ${path.win32.basename(file)} is longer than cmd.exe takes`);
  return `/d /s /v:off /c "${line}"`;
}

// An argv that already runs a batch file through `cmd /d /c` (programs.terminalArgv) is taken apart again: cmd.exe would read
// its arguments as they are, so the escaping is done here.
function unwrap(argv) {
  const [shell, d, c, file] = argv;
  return argv.length > 3 && SHELL_RE.test(shell) && /^\/d$/i.test(d) && /^\/c$/i.test(c) && BATCH_RE.test(file) ? argv.slice(3) : argv;
}

/** { file, args } for node-pty. On Windows args is one command line string (node-pty takes it as it is). */
function programFor(argv, env, cwd, platform = process.platform) {
  const all = argv.map(String);
  if (platform !== 'win32') return { file: all[0], args: all.slice(1) };
  const [program, ...args] = unwrap(all);
  const named = /[\\/]/.test(program) ? path.resolve(cwd, program) : program;
  const file = programs.findProgram(named, { env, platform }) || program; // not found: the start fails with the name
  if (!BATCH_RE.test(file)) return { file, args: commandLine(args) };
  try {
    const how = programs.command([file, ...args], { env, platform });
    if (!BATCH_RE.test(how.file) && !SHELL_RE.test(how.file)) return { file: how.file, args: commandLine(how.args) };
  } catch (e) {
    // no program known behind it: cmd.exe runs the batch file
  }
  const shell = programs.envValue(env, 'ComSpec', platform) || path.win32.join(programs.envValue(env, 'SystemRoot', platform) || 'C:\\Windows', 'System32', 'cmd.exe');
  return { file: shell, args: batchCommandLine(file, args) };
}

module.exports = { programFor, quoteArg, batchArg, batchCommandLine };
