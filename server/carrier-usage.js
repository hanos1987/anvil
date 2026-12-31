'use strict';

const path = require('node:path');
const { readJson, writeJson } = require('./store');

const NAMES = { claude: 'Claude', claude2: 'Claude 2', codex: 'Codex', gemini: 'Gemini' };
const DEFAULT_WEEKLY_ALERTS = {};
const MINUTE = 60000;

function accounts(snapshot) {
  const providers = new Map((snapshot?.providers || []).map(provider => [provider.id, provider]));
  return Object.entries(NAMES).map(([id, name]) => {
    const p = providers.get(id);
    const readWindow = (window, group) => ({
      label: group ? group + ' · ' + window.label : window.label,
      percent: Number.isFinite(window.percent) ? window.percent : null,
      resetsAt: window.resetsAt || null,
    });
    return {
      id, name, state: p?.state || 'unavailable', fetchedAt: p?.fetchedAt || null,
      windows: [...(p?.windows || []).map(window => readWindow(window)),
        ...(p?.quotaOther || []).flatMap(group => (group.windows || []).map(window => readWindow(window, group.name)))],
    };
  });
}

function format(rows, now = Date.now()) {
  return rows.map(account => {
    const sample = Date.parse(account.fetchedAt);
    const minutes = Number.isFinite(sample) ? Math.max(0, Math.floor((now - sample) / MINUTE)) : null;
    const age = minutes === null ? 'reading age not known' : minutes + ' min old';
    const state = account.state === 'ok' ? age : [account.state === 'stale' ? 'stale' : 'reading unavailable', age].join(', ');
    const windows = account.windows.map(window =>
      window.label + ' ' + (window.percent === null ? 'used not known' : window.percent + '% used') +
      ', resets ' + (window.resetsAt || 'not known'));
    return '- ' + account.name + ' (' + state + '): ' + (windows.length ? windows.join('; ') : 'no quota windows available');
  });
}

function validateMarks(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, mark]) => Object.hasOwn(NAMES, key) &&
      (mark === null || Number.isInteger(mark) && mark >= 1 && mark <= 100));
}

function monitor({ home, settings, send, log, now = Date.now }) {
  const file = path.join(home, 'carrier-weekly-alerts.json');
  return function observe(snapshot) {
    try {
      const marked = settings().ui?.weeklyUsageAlerts || DEFAULT_WEEKLY_ALERTS;
      const saved = readJson(file, {});
      const at = now();
      for (const account of accounts(snapshot)) {
        const threshold = marked[account.id];
        const weekly = account.windows.find(window => window.label === '7d');
        const reset = Date.parse(weekly?.resetsAt);
        const sample = Date.parse(account.fetchedAt);
        if (!Number.isInteger(threshold) || !weekly || account.state !== 'ok' ||
            !Number.isFinite(reset) || reset <= at || !Number.isFinite(sample) ||
            sample > at || at - sample > 30 * MINUTE || weekly.percent === null ||
            weekly.percent < threshold || saved[account.id] === reset) continue;
        saved[account.id] = reset;
        writeJson(file, saved);
        send(account.name + ' reached ' + weekly.percent + '% of its weekly limit (alert at ' + threshold +
          '%, resets ' + new Date(reset).toISOString() + ').');
      }
    } catch {
      log('Could not record a weekly carrier usage alert');
    }
  };
}

module.exports = { accounts, format, validateMarks, monitor, DEFAULT_WEEKLY_ALERTS };
