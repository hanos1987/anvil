'use strict';
// Finding and starting other programs. On Linux and macOS this is plain PATH and spawn. Windows differs in four ways, all kept
// here: a program's name has an extension (.exe, .cmd), a .cmd only runs through cmd.exe, the AI CLIs' installers put them in
// folders a running server does not have on its PATH, and a whole process tree is stopped with taskkill.
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const WINDOWS = process.platform === 'win32';
const EXTENSIONS = ['.exe', '.cmd', '.bat'];
// Text that cmd.exe takes as it is, with or without quotes around it.
const PLAIN_RE = /^[\w.:\\/=@,+-]*$/;
// The variables a Windows program needs to run at all. The agents that get a small environment get these too.
const WINDOWS_ENV = [
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'TEMP', 'TMP', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
];

/** The value of an environment variable. A copy of process.env on Windows keeps its own spelling (Path), so look past case. */
function envValue(env, name, platform = process.platform) {
  if (env[name] !== undefined || platform !== 'win32') return env[name];
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** Sets PATH in env under the spelling it already has. */
function setPath(env, value, platform = process.platform) {
  const key = platform === 'win32' ? Object.keys(env).find((k) => k.toLowerCase() === 'path') : 'PATH';
  env[key || 'PATH'] = value;
}

/** The folders the AI CLIs' own installers use, for a user with this environment. */
function vendorDirs(env = process.env, platform = process.platform) {
  const home = envValue(env, 'USERPROFILE', platform) || os.homedir();
  if (platform !== 'win32') return [path.join(os.homedir(), '.local', 'bin')];
  const local = envValue(env, 'LOCALAPPDATA', platform) || path.join(home, 'AppData', 'Local');
  return [
    path.join(home, '.local', 'bin'), // Claude Code
    path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin'), // Codex
    path.join(local, 'agy', 'bin'), // Antigravity
    path.join(local, 'Programs', 'muse'), // Muse
  ];
}

/** Adds the installers' folders to the end of env's PATH, so a CLI installed while Anvil runs is found without a restart. */
function addUserBin(env = process.env, platform = process.platform) {
  const delimiter = platform === 'win32' ? ';' : ':';
  const dirs = String(envValue(env, 'PATH', platform) || '').split(delimiter).filter(Boolean);
  const missing = vendorDirs(env, platform).filter((dir) => !dirs.includes(dir));
  if (missing.length) setPath(env, [...dirs, ...missing].join(delimiter), platform);
}

// Only an explicit path can select a Node CLI. Never prefer an extensionless shell script on PATH.
function nodeScript(file) {
  return path.isAbsolute(file) && /\.[cm]?js$/i.test(file);
}

function runnableFile(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The full path of a program, or null. bin is a name, looked up on PATH (and on Windows in the installers' folders), or a path.
 * On Windows only .exe, .cmd and .bat count: npm also leaves a shell script with the bare name next to its .cmd.
 */
function findProgram(bin, { env = process.env, platform = process.platform } = {}) {
  if (!bin) return null;
  const windows = platform === 'win32';
  const names = !windows || nodeScript(bin) || EXTENSIONS.includes(path.extname(bin).toLowerCase()) ? [bin] : EXTENSIONS.map((ext) => bin + ext);
  if (bin.includes('/') || (windows && bin.includes('\\'))) return names.find((file) => runnableFile(file, platform)) || null;
  const delimiter = windows ? ';' : ':';
  const dirs = String(envValue(env, 'PATH', platform) || '').split(delimiter).filter(Boolean);
  if (windows) dirs.push(...vendorDirs(env, platform));
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (runnableFile(file, platform)) return file;
    }
  }
  return null;
}

// The program a .cmd stands for, as [program, ...first arguments], or null when it is not one of the two kinds known here:
// Muse's muse.cmd, whose PowerShell script starts muse-bin-<version>.exe (the version written in .muse-version), and the .cmd
// npm writes for a package's program. The program itself takes any text as an argument, which cmd.exe does not.
function behindShim(file) {
  const dir = path.dirname(file);
  try {
    if (path.basename(file).toLowerCase() === 'muse.cmd') {
      const version = fs.readFileSync(path.join(dir, '.muse-version'), 'utf8').trim();
      const exe = path.join(dir, `muse-bin-${version}.exe`);
      return /^[\w.+-]+$/.test(version) && runnableFile(exe, 'win32') ? [exe] : null;
    }
    const found = /"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|js|cjs|mjs))"\s+%\*/i.exec(fs.readFileSync(file, 'utf8'));
    if (!found) return null;
    const target = path.join(dir, ...found[1].split('\\'));
    if (!runnableFile(target, 'win32')) return null;
    return /\.exe$/i.test(target) ? [target] : [process.execPath, target];
  } catch {
    return null;
  }
}

/**
 * How to start argv (program first): { file, args, options } for child_process. On Windows the program is looked up, and a .cmd
 * is run by cmd.exe when its arguments are plain text. Anything else goes to the program behind the .cmd, since cmd.exe would
 * read it as part of its own command line. direct asks for that program even for plain text: text written to its input does not
 * get through PowerShell. Throws when a .cmd is given text that has nowhere safe to go.
 */
function command(argv, { env = process.env, platform = process.platform, direct = false } = {}) {
  const [bin, ...args] = argv;
  if (platform !== 'win32') return { file: bin, args, options: {} };
  const file = findProgram(bin, { env, platform }) || bin;
  if (nodeScript(file)) return { file: process.execPath, args: [file, ...args], options: {} };
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args, options: {} };
  const plain = args.every((a) => PLAIN_RE.test(a));
  if (!plain || direct) {
    const behind = behindShim(file);
    if (behind) return { file: behind[0], args: [...behind.slice(1), ...args], options: {} };
    if (!plain) throw new Error(`${path.basename(file)} cannot be given that text, because it runs through cmd.exe`);
  }
  const line = [file, ...args].map((part) => (PLAIN_RE.test(part) && part ? part : `"${part}"`)).join(' ');
  return { file: envValue(env, 'ComSpec', platform) || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
}

/** child_process.spawn for a program that may be a .cmd on Windows. */
function spawn(bin, args, options = {}) {
  const env = options.env || process.env;
  let how;
  try {
    how = command([bin, ...args], { env, direct: true });
  } catch (err) {
    // The caller expects a process: one that says why and fails.
    how = { file: process.execPath, args: ['-e', 'console.error(process.argv[1]); process.exitCode = 1', '--', err.message], options: {} };
  }
  return childProcess.spawn(how.file, how.args, { windowsHide: true, ...options, ...how.options });
}

/** argv for a terminal session: on Windows the program's full path, since the terminal does not add .exe or run a .cmd. */
function terminalArgv(argv, { env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return argv;
  const [bin, ...args] = argv;
  const file = findProgram(bin, { env, platform }) || bin;
  if (nodeScript(file)) return [process.execPath, file, ...args];
  if (!/\.(cmd|bat)$/i.test(file)) return [file, ...args];
  return [envValue(env, 'ComSpec', platform) || 'cmd.exe', '/d', '/c', file, ...args];
}

/** The part of env every Windows program needs, or nothing on the other systems. */
function baseEnv(env = process.env, platform = process.platform) {
  const out = {};
  if (platform !== 'win32') return out;
  for (const name of WINDOWS_ENV) {
    const value = envValue(env, name, platform);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

// On Windows, stopping a launcher alone leaves its child running.
function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (WINDOWS) killTree(child.pid);
  else child.kill('SIGTERM');
}

/** Ends a process and everything it started (Windows has no process groups to signal). */
function killTree(pid) {
  childProcess.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}

/** A path as it goes into a hook command line: forward slashes work in every shell Windows may use. */
function shellPath(file, platform = process.platform) {
  return platform === 'win32' ? String(file).replace(/\\/g, '/') : String(file);
}

/**
 * An absolute path as a claude permission rule takes it: two slashes for the root. Windows paths are matched in their POSIX
 * form, C:\Users\a as //c/Users/a.
 */
function rulePath(file, platform = process.platform) {
  if (platform !== 'win32') return `/${file}`;
  return `//${shellPath(file, platform).replace(/^([A-Za-z]):/, (m, drive) => drive.toLowerCase()).replace(/^\/+/, '')}`;
}

module.exports = {
  WINDOWS, envValue, setPath, vendorDirs, addUserBin, findProgram, command, spawn, terminalArgv, baseEnv, stop, killTree, shellPath, rulePath,
};
