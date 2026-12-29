'use strict';
// Starts the main PM (server/pm.js) with the test-only fake claude and returns the argv it was launched with, with the paths
// of this checkout, the data folder, node and the home folder written as <REPO>, <HOME>, <NODE> and /home/user. Never touches
// the real claude or /var/lib/anvil. The owner's own values never come in: the local file, the prompt notes and the owner's
// name are set to neutral ones for each launch, so the argv is the same on every machine.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const REPO = path.join(__dirname, '..', '..');
const FAKE = path.join(REPO, 'test', 'fake', 'pm-only-claude.js');
const REAL_HOME = os.homedir();
const NEUTRAL_HOME = '/home/user';
const NEUTRAL_ENV = { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_PROMPTS_DIR: '/nonexistent', ANVIL_OWNER_NAME: 'Sam' };
const pmModule = require('../../server/pm.js');
const store = require('../../server/store.js');

/** The argv of the main PM's first launch. opts: { settings (the settings block, merged over the PM defaults), pm (pm settings) }. */
async function pmArgv(opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-perm-pm-'));
  const saved = Object.fromEntries(Object.keys(NEUTRAL_ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, NEUTRAL_ENV);
  const settings = { ...(opts.settings || {}), pm: { model: 'claude-sonnet-5-5', autoEvents: true, driving: false, digestMinutes: 0, ...(opts.pm || {}) } };
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin: FAKE, repoDir: REPO, desktopOn: opts.desktopOn !== false, imagesMaxBytes: 1, filesMaxBytes: 1 },
    bus: new EventEmitter(),
    store,
    settings: { get: () => settings, update: () => settings },
    log: () => {},
  };
  const pm = pmModule.create(ctx);
  try {
    pm.start();
    const file = path.join(home, 'pm', 'launches.jsonl');
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes('\n')) {
      if (Date.now() > deadline) throw new Error('the PM was not launched');
      await new Promise((r) => setTimeout(r, 50));
    }
    const argv = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]);
    // The real home folder (the module reads it when it loads) is written as the fixed neutral one, the same on both sides.
    if (process.platform === 'win32') {
      // Normalize native paths, Git Bash paths in hooks and drive roots in Claude's deny rules.
      return argv.map((arg) => {
        let text = arg.replace(/\r\n/g, '\n');
        for (const [native, label] of [[home, '<HOME>'], [REPO, '<REPO>'], [process.execPath, '<NODE>'], [REAL_HOME, NEUTRAL_HOME]]) {
          const slash = native.replaceAll('\\', '/');
          text = text.replaceAll(native, label).replaceAll(slash, label)
            .replaceAll('//' + slash[0].toLowerCase() + slash.slice(2), '/' + label);
        }
        return text.replaceAll('\\', '/');
      });
    }
    const text = JSON.stringify(argv).split(REPO).join('<REPO>').split(process.execPath).join('<NODE>').split(home).join('<HOME>');
    return JSON.parse(text.split(`${REAL_HOME}/`).join(`${NEUTRAL_HOME}/`).split(REAL_HOME).join(NEUTRAL_HOME));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    pm.shutdown();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

module.exports = { pmArgv, REPO };
