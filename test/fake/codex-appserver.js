#!/usr/bin/env node
'use strict';
// Test-only stand-in for `codex app-server`: speaks JSON lines on stdin/stdout. It answers `initialize` and
// `account/rateLimits/read` with fixed numbers (and an accountId that the meter must never keep).
// CODEX_FAKE_MODE: ok (default) | limited | garbage | hang | error | exit. CODEX_FAKE_LOG: a file that gets one line per run.
const fs = require('fs');
const readline = require('readline');

const mode = process.env.CODEX_FAKE_MODE || 'ok';
if (process.env.CODEX_FAKE_LOG) {
  fs.appendFileSync(process.env.CODEX_FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2), home: process.env.CODEX_HOME || null }) + '\n');
}
if (mode === 'exit') process.exit(3);

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const limits = (limited) => ({
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: limited ? 100 : 12, windowDurationMins: 300, resetsAt: 1790000000 },
    secondary: { usedPercent: limited ? 64 : 3, windowDurationMins: 10080, resetsAt: 1790500000 },
    credits: { hasCredits: false, unlimited: false, balance: null },
    planType: 'pro',
    rateLimitReachedType: limited ? 'primary' : null,
    accountId: 'acct-SECRET-codex-9',
  },
});

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch (e) { return; }
  if (msg.method === 'initialize') {
    if (mode === 'garbage') return process.stdout.write('this is not json\n');
    return send({ id: msg.id, result: { userAgent: 'fake-codex', accountId: 'acct-SECRET-codex-9' } });
  }
  if (msg.method === 'account/rateLimits/read') {
    if (mode === 'hang') return;
    if (mode === 'error') return send({ id: msg.id, error: { code: -32000, message: 'not logged in acct-SECRET-codex-9' } });
    return send({ id: msg.id, result: limits(mode === 'limited') });
  }
});
rl.on('close', () => process.exit(0));
