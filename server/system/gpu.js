'use strict';
// GPU cards and the processes on them, from nvidia-smi's CSV output. Memory comes back in bytes. A machine with no
// nvidia-smi, or one where it fails, gives empty lists and missing: true.
const childProcess = require('child_process');

const TIMEOUT_MS = 8000;
const MIB = 1024 * 1024;
const CARD_QUERY = 'index,uuid,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw';
const APP_QUERY = 'pid,gpu_uuid,used_memory';

// Runs a program and gives back its exit code and output. It never rejects: a program that will not start gives code 127.
function defaultExec(cmd, args, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || TIMEOUT_MS;
  return new Promise((resolve) => {
    childProcess.execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
        let code = 1;
        if (typeof err.code === 'string') code = 127; // ENOENT: the program did not start
        else if (err.killed) code = 124;
        else if (typeof err.code === 'number') code = err.code;
        resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || err.message) });
      });
  });
}

// A number from a CSV cell. "[N/A]", blanks and other text give null.
function num(cell) {
  const s = String(cell || '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// A MiB cell as bytes, or null.
function mib(cell) {
  const n = num(cell);
  return n === null ? null : n * MIB;
}

// The CSV rows as arrays of trimmed cells. Blank lines are dropped.
function csvRows(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.split(',').map((c) => c.trim()));
}

// The card rows. The name may hold commas, so the numbers are counted from the right.
function parseCards(text) {
  const cards = [];
  for (const f of csvRows(text)) {
    const n = f.length;
    if (n < 8) continue;
    cards.push({
      index: num(f[0]),
      uuid: f[1],
      name: f.slice(2, n - 5).join(','),
      memUsed: mib(f[n - 5]),
      memTotal: mib(f[n - 4]),
      util: num(f[n - 3]),
      temp: num(f[n - 2]),
      power: num(f[n - 1]),
    });
  }
  return cards;
}

// The process rows: pid, the card's uuid and the memory used, in MiB.
function parseProcs(text, indexOf) {
  return csvRows(text).filter((f) => f.length >= 3).map((f) => ({
    pid: num(f[0]),
    index: indexOf.has(f[1]) ? indexOf.get(f[1]) : null,
    mem: mib(f[2]),
  }));
}

// Reads the cards and the processes on them. Never rejects.
async function readGpu(opts) {
  const exec = (opts && opts.exec) || defaultExec;
  const missing = () => ({ cards: [], procs: [], missing: true });
  let cardText = '';
  let appText = '';
  try {
    const cards = await exec('nvidia-smi', [`--query-gpu=${CARD_QUERY}`, '--format=csv,noheader,nounits'],
      { timeoutMs: TIMEOUT_MS });
    const apps = await exec('nvidia-smi', [`--query-compute-apps=${APP_QUERY}`, '--format=csv,noheader,nounits'],
      { timeoutMs: TIMEOUT_MS });
    if (!cards || cards.code !== 0 || !apps || apps.code !== 0) return missing();
    cardText = String(cards.stdout || '');
    appText = String(apps.stdout || '');
  } catch (e) {
    return missing();
  }
  const cards = parseCards(cardText);
  const indexOf = new Map();
  for (const c of cards) indexOf.set(c.uuid, c.index);
  return { cards, procs: parseProcs(appText, indexOf), missing: false };
}

module.exports = { readGpu };
