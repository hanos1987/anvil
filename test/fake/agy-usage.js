#!/usr/bin/env node
'use strict';
// Test-only stand-in for `agy usage --json`: prints the usage JSON the real one prints (no tokens spent).
// AGY_FAKE_MODE: ok (default) | fail (exit 1) | garbage | nogroups.
const mode = process.env.AGY_FAKE_MODE || 'ok';
const args = process.argv.slice(2);
if (args[0] !== 'usage' || !args.includes('--json')) process.exit(2);
if (mode === 'fail') process.exit(1);
if (mode === 'garbage') {
  process.stdout.write('not json at all\n');
  process.exit(0);
}
const groups = mode === 'nogroups' ? [] : [
  {
    name: 'Gemini Models',
    buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5226, reset_time: '2026-12-14T20:57:01Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9984, reset_time: '2026-12-12T00:44:03Z' },
    ],
  },
  {
    name: 'Claude and GPT models',
    buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
      { id: '3p-5h', window: '5h', remaining_fraction: 0.75 },
    ],
  },
];
process.stdout.write(JSON.stringify({ conversation_id: '', status: 'SUCCESS', usage: { total_tokens: 0 }, command: { name: 'usage', data: { groups } } }) + '\n');
