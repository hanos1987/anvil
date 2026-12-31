'use strict';

const fs = require('node:fs');
const os = require('node:os');
const { readGpu } = require('./gpu');
const { readTemps } = require('./temps');

function cpuTimes() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (const { times } of cpus) {
    idle += times.idle;
    total += Object.values(times).reduce((sum, time) => sum + time, 0);
  }
  return { idle, total, cores: cpus.length };
}

function memory() {
  const mem = { available: os.freemem(), total: os.totalmem(), swapTotal: null, swapFree: null };
  try {
    const linux = fs.readFileSync('/proc/meminfo', 'utf8');
    for (const [key, column] of [['available','MemAvailable'],['swapTotal','SwapTotal'],['swapFree','SwapFree']]) {
      const match = new RegExp('^' + column + ':\\s+(\\d+) kB$', 'm').exec(linux);
      if (match) mem[key] = Number(match[1]) * 1024;
    }
  } catch { /* The operating system may not expose swap readings. */ }
  return mem;
}

function storage() {
  const mounts = new Map();
  if (process.platform === 'win32') {
    for (let code = 65; code <= 90; code++) {
      const drive = String.fromCharCode(code) + ':\\';
      mounts.set(drive, drive);
    }
  } else {
    mounts.set('/', '/');
    try {
      for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
        const [mount, source] = line.split(' - ');
        if (!source) continue;
        const [, device] = source.split(' ');
        if (!device.startsWith('/dev/')) continue;
        const name = mount.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal,8)));
        if (!mounts.has(device)) mounts.set(device, name);
      }
    } catch { /* The root filesystem is still available. */ }
  }
  const seen = new Set();
  const disks = [];
  for (const mount of mounts.values()) {
    try {
      const dev = fs.statSync(mount).dev;
      if (seen.has(dev)) continue;
      seen.add(dev);
      const { bsize, bavail, blocks } = fs.statfsSync(mount);
      if (blocks > 0) disks.push({ mount, avail: bsize * bavail, freePct: Math.round(100 * bavail / blocks) });
    } catch { /* An unavailable mount has no reading. */ }
  }
  return disks;
}

function create() {
  let previous = cpuTimes(), cache, pending;
  async function sample() {
    const at = Date.now();
    const cpus = cpuTimes();
    const delta = cpus.total - previous.total;
    const pct = delta > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - (cpus.idle - previous.idle) / delta)))) : null;
    previous = cpus;
    const mem = memory();
    const disks = storage();
    const { cards } = await readGpu();
    return {
      at, cpu: { cores: cpus.cores, pct }, mem, temps: readTemps(),
      isMemoryLow: mem.total > 0 && mem.available / mem.total < 0.08,
      gpu: { cards: cards.map(({ index, name, memUsed, memTotal, util, temp }) => ({ index, name, memUsed, memTotal, util, temp })) },
      disks, configuredLow: disks.filter(disk => disk.freePct <= 10).map(disk => disk.mount),
    };
  }
  return function snapshot() {
    if (cache && Date.now() - cache.at < 10000) return Promise.resolve(cache);
    if (!pending) pending = sample().then(value => cache = value).finally(() => pending = null);
    return pending;
  };
}

module.exports = { create };
