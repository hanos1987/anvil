'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const usage = require('../server/carrier-usage');

const initial = Date.parse('2026-12-30T12:00:00Z');
const day = 86400000;
function sample(percent, { now = initial, reset = initial + day, state = 'ok' } = {}) {
  return { providers: [{
    id: 'claude', name: 'Claude', state, fetchedAt: new Date(now).toISOString(),
    windows: [
      { label: '7d', percent, resetsAt: new Date(reset).toISOString() },
      { label: '7d Fable', percent: 99, resetsAt: null },
    ],
  }] };
}

test('carrier tool quota text lists each account and window with reset and age', () => {
  const providers = usage.accounts(sample(25));
  const lines = usage.format(providers, initial + 5 * 60000);
  assert.match(lines[0], /5 min old.*7d 25% used, resets 2026-12-31T12:00:00.000Z; 7d Fable 99% used, resets not known/);
  assert.deepEqual(providers.map(account => account.id), ['claude','claude2','codex','gemini']);
  assert.match(lines[1], /Claude 2.*reading unavailable.*no quota windows available/);
  assert.match(usage.format(usage.accounts(sample(null, { state: 'stale' })), initial)[0], /stale.*used not known/);
});

test('weekly alert fires once per account and reset across a restart', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-weekly-alert-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const alerts = [];
  let now = initial;
  const opts = { home, settings: () => ({ ui: { weeklyUsageAlerts: { claude: 61 } } }),
    send: alert => alerts.push(alert), log: assert.fail, now: () => now };
  const observe = usage.monitor(opts);
  observe(sample(49));
  observe(sample(90, { state: 'stale' }));
  observe(sample(90, { now: initial - day }));
  assert.equal(alerts.length, 0);
  observe(sample(61));
  observe(sample(75));
  const afterRestart = usage.monitor(opts);
  afterRestart(sample(76));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /Claude reached 61% of its weekly limit/);
  now += day;
  afterRestart(sample(62, { now, reset: now + 7 * day }));
  assert.equal(alerts.length, 2);
});
