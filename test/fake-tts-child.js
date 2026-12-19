#!/usr/bin/env node
/**
 * fake-tts-child.js
 * Stand-in for the Pocket TTS process (server/voice-tts.py) in tests. It speaks the same newline-delimited
 * JSON protocol: ready after a short start, then for each generate a few chunks of silence (chunk {id, seq, pcm}),
 * then done {id, chunks, cancelled}. A cancel stops the generation at the next chunk, or drops it while queued.
 * FAKE_TTS_MODE picks what it does: stay (the default, speaks normally), die-mid (exits right after the first
 * chunk of a generate, to test the restart), failinit (reports a load failure and exits 2), hanginit (never says
 * ready, to test the start timeout), slow (a chunk every 40 ms, so a stop can land in the middle).
 * FAKE_TTS_TRACE (optional) is a file the child appends each request to, as "op id", so a test can see a cancel.
 * It never touches a GPU. Run only by test/voice.test.js, with --device on its command line like the real one.
 */
const fs = require('fs');

const mode = process.env.FAKE_TTS_MODE || 'stay';
const trace = process.env.FAKE_TTS_TRACE || '';
const at = process.argv.indexOf('--device');
const device = at >= 0 ? process.argv[at + 1] : 'cpu';
// Chunks per generate, and the samples in each (50 ms at 24 kHz), as the real process would send.
const CHUNKS = 3;
const CHUNK_SAMPLES = 1200;
const RATE = 24000;

/**
 * Write one protocol line to stdout, then run done (used when the process must exit after its line is out).
 * @param {object} obj
 * @param {Function} [then] - runs once the line has been written
 */
function out(obj, then) {
  process.stdout.write(JSON.stringify(obj) + '\n', then);
}

/**
 * Append one request to the trace file, when the test asked for one.
 * @param {string} line
 */
function note(line) {
  if (trace) fs.appendFileSync(trace, line + '\n');
}

/**
 * Wait for a number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

if (mode === 'failinit') {
  out({ type: 'fatal', message: 'fake Pocket load failed' }, () => process.exit(2));
} else if (mode !== 'hanginit') {
  setTimeout(() => out({ type: 'ready', device, sampleRate: RATE, voice: 'alba', loadMs: 1 }), 5);
}

const cancelled = new Set();
const queue = [];
let running = false;

/**
 * Speak one request: a few silent chunks, stopping early when it is cancelled.
 * @param {{id: number, text: string}} req
 * @returns {Promise<void>}
 */
async function run(req) {
  if (cancelled.has(req.id)) {
    cancelled.delete(req.id);
    out({ id: req.id, type: 'done', chunks: 0, audioMs: 0, genMs: 0, cancelled: true });
    return;
  }
  const delay = mode === 'slow' ? 40 : 2;
  let n = 0;
  for (let seq = 0; seq < CHUNKS; seq++) {
    await sleep(delay);
    if (cancelled.has(req.id)) break;
    n += 1;
    const pcm = Buffer.alloc(CHUNK_SAMPLES * 2).toString('base64');
    if (mode === 'die-mid' && seq === 0) {
      // Dies after the first chunk went out: the line is written, then the process ends.
      out({ id: req.id, type: 'chunk', seq, pcm }, () => process.exit(9));
      return;
    }
    out({ id: req.id, type: 'chunk', seq, pcm });
  }
  const was = cancelled.has(req.id);
  cancelled.delete(req.id);
  out({ id: req.id, type: 'done', chunks: n, audioMs: n * 50, genMs: 0, cancelled: was });
}

/**
 * Run queued requests one at a time, in arrival order.
 * @returns {Promise<void>}
 */
async function pump() {
  if (running) return;
  running = true;
  while (queue.length) await run(queue.shift());
  running = false;
}

/**
 * Handle one request line.
 * @param {object} msg
 */
function handle(msg) {
  note(`${msg.op} ${msg.id}`);
  if (msg.op === 'cancel') {
    cancelled.add(msg.id);
    return;
  }
  if (msg.op === 'ping') {
    out({ id: msg.id, type: 'pong' });
    return;
  }
  if (msg.op === 'generate') {
    queue.push(msg);
    pump();
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (text) => {
  buf += text;
  let at = buf.indexOf('\n');
  while (at >= 0) {
    const line = buf.slice(0, at).trim();
    buf = buf.slice(at + 1);
    if (line) handle(JSON.parse(line));
    at = buf.indexOf('\n');
  }
});
// The real process exits when its input closes, so the supervisor's stop works the same way.
process.stdin.on('end', () => process.exit(0));
