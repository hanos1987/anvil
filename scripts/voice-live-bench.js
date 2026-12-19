/**
 * voice-live-bench.js
 * Measures Anvil's live Project Manager voice, end to end: a streamed reply goes through the real
 * server/voice.js (with the real voice child and its models) the way the server gets it from the
 * Project Manager (pm.partial while the text streams in, then the final pm.entry). A fake /audio
 * client records every tts.chunk the server sends, and the numbers are what the app's player would
 * hear: how long until the first audio, how long until the first speakable piece was complete in the
 * stream, and how long the playback stalls between chunks.
 *
 * It loads voice.js from --server-dir, so the same script measures the code before and after a change.
 * With --journal OUT it does not speak at all: it reads the live server's journal lines and writes the
 * first-audio and speech-gap numbers the server logged.
 *
 * Usage:
 *   node scripts/voice-live-bench.js [--server-dir DIR] [--device auto|cpu|cuda] [--label NAME]
 *                                    [--json OUT] [--chars-per-s 160]
 *   node scripts/voice-live-bench.js --journal OUT [--since 2026-10-27]
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');
const { ownerName } = require('../server/local');

const ROOT = path.join(__dirname, '..');

/** Time between two partial-text updates, the rate the Project Manager streams at. */
const TICK_MS = 50;
/** Client-side latency before a chunk starts playing (see enqueueChunk in app/renderer/voice.js). */
const CLIENT_LATENCY_MS = 40;
/** Speed of the streamed reply when --chars-per-s is not given: 40 tokens/s at about 4 characters per token. */
const CHARS_PER_S = 160;
/** After a stop, chunks may still be in flight for this long; any later chunk is a leak. */
const STOP_GRACE_MS = 100;
/** The stop test presses stop this long after the first chunk arrives. */
const STOP_AFTER_MS = 300;
/** Longest wait for the voice child to load its models. */
const READY_TIMEOUT_MS = 15 * 60 * 1000;
/** Longest wait for one reply to finish speaking. */
const IDLE_TIMEOUT_MS = 4 * 60 * 1000;
/** Longest wait for speech to settle on an engine (Pocket ready, or Pocket given up) before the warm-up. */
const TTS_TIMEOUT_MS = 90 * 1000;
/** With no launch ever started (ANVIL_TTS=kokoro), kokoro is final after this long. */
const TTS_IDLE_MS = 5000;
/** Journal lines start on this day unless --since says otherwise. */
const JOURNAL_SINCE = '2026-10-27';

/** The replies played in order, after one untimed warm-up. Each is a different PM-style text. */
const REPLIES = [
  {
    label: 'short status',
    text:
      `Okay ${ownerName()}, the login fix is done and the session token check passes now. ` +
      'I will hold the merge until you say so. Want me to start on the settings page next?',
  },
  {
    label: 'numbers',
    text:
      'The full run covered 1,284 tests, and 87.5 percent of the export checks passed on the first try. ' +
      'The remaining failures are all in the CSV writer, and the second agent is already looking at them. ' +
      'I expect a clean run before lunch.',
  },
  {
    label: 'long first sentence',
    text:
      'Good news from the migration work, because the new index builds on the staging copy without any errors and it is about three times faster than before. ' +
      'The production run is scheduled for tonight after the backup finishes. ' +
      'I will confirm once the row counts match on both sides.',
  },
  {
    label: 'flaky test',
    text:
      'I looked into the flaky test on the checkout page. ' +
      'It only fails when the clock crosses midnight, so the date fixture is the likely cause. ' +
      'I am pinning the date in that fixture, then I will rerun the page five times to be sure.',
  },
  {
    label: 'two options',
    text:
      'Two things need your call before I go on. ' +
      'The cache change makes the first page load slower on phones, and the other option keeps the cache but adds a second table. ' +
      'Which one do you prefer?',
  },
  {
    label: 'release',
    text:
      'The build is green on every platform now, including the Windows installer that failed yesterday. ' +
      'The changelog is written and the release notes are in the draft folder. ' +
      'Nothing is published yet, and I will wait for your word.',
  },
];

/** The seventh reply: five sentences, long enough that the stop lands in the middle of it. */
const STOP_REPLY = {
  label: 'stop test',
  text:
    'Starting the review of the billing module now. ' +
    'I read through the invoice code first and found three places where rounding happens twice. ' +
    'Each one is small, but together they explain the cent differences the accountant saw last month. ' +
    'I am writing a test for each case so the fix cannot slip back in later. ' +
    'When that is done I will run the whole billing suite and report the numbers to you.',
};

/**
 * Parse the command line.
 * @param {string[]} argv
 * @returns {{serverDir: string, device: string, label: string, json: string, charsPerS: number, journal: string, since: string}}
 */
function parseArgs(argv) {
  const out = {
    serverDir: '',
    device: 'auto',
    label: 'live',
    json: '',
    charsPerS: CHARS_PER_S,
    journal: '',
    since: JOURNAL_SINCE,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--server-dir') out.serverDir = argv[++i];
    else if (a === '--device') out.device = argv[++i];
    else if (a === '--label') out.label = argv[++i];
    else if (a === '--json') out.json = argv[++i];
    else if (a === '--chars-per-s') out.charsPerS = Number(argv[++i]);
    else if (a === '--journal') out.journal = argv[++i];
    else if (a === '--since') out.since = argv[++i];
    else throw new Error('unknown argument: ' + a);
  }
  if (!['auto', 'cpu', 'cuda'].includes(out.device)) throw new Error('--device must be auto, cpu or cuda');
  if (!(out.charsPerS > 0)) throw new Error('--chars-per-s must be a positive number');
  out.serverDir = path.resolve(out.serverDir || path.join(ROOT, 'server'));
  return out;
}

/**
 * Wait for a number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * Middle value of a list of numbers.
 * @param {number[]} xs
 * @returns {number}
 */
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Nearest-rank percentile of a list of numbers.
 * @param {number[]} xs
 * @param {number} p - between 0 and 1
 * @returns {number}
 */
function percentile(xs, p) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
}

/**
 * Round a number to a fixed number of decimals.
 * @param {number} x
 * @param {number} d
 * @returns {number}
 */
function round(x, d) {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}

/**
 * Read the length of a WAV file from its header. Walks the RIFF chunks to find the format and the data.
 * @param {Buffer} buf - a 16-bit PCM WAV, as encodeWav in server/speech-text.js writes it
 * @returns {{rate: number, seconds: number}} sample rate and audio length
 */
function wavInfo(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('chunk is not a WAV file');
  }
  let rate = 0;
  let channels = 1;
  let bits = 16;
  let dataBytes = 0;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(off + 10);
      rate = buf.readUInt32LE(off + 12);
      bits = buf.readUInt16LE(off + 22);
    } else if (id === 'data') {
      dataBytes = Math.min(size, buf.length - off - 8);
      break;
    }
    off += 8 + size + (size % 2);
  }
  if (!rate) throw new Error('WAV header has no format chunk');
  return { rate, seconds: dataBytes / (rate * channels * (bits / 8)) };
}

/**
 * Stand-in for the app's /audio WebSocket. The server writes JSON text frames to it, and each one is kept with
 * the time it arrived. The page's own messages (active, tts.stop) go in through `say`.
 */
class FakeAudio extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    // Every frame the server sent: { at: ms epoch, msg }.
    this.received = [];
    // The last voice.state the server sent: true while speech is queued or being made.
    this.generating = false;
  }

  /**
   * Called by the server for each frame it sends.
   * @param {string} data - JSON text
   */
  send(data) {
    const at = Date.now();
    const msg = JSON.parse(data);
    this.received.push({ at, msg });
    if (msg.type === 'voice.state') this.generating = !!msg.generating;
    if (msg.type === 'tts.chunk') this.emit('chunk', msg);
  }

  /**
   * Send a message from the page to the server, as a text frame.
   * @param {object} obj
   */
  say(obj) {
    this.emit('message', Buffer.from(JSON.stringify(obj)), false);
  }

  /**
   * Close the socket. The server removes it on the 'close' event.
   */
  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

/**
 * Wait until the voice child has loaded its models.
 * @param {object} voice - the object voice.create() returned
 * @returns {Promise<void>}
 */
async function waitReady(voice) {
  const end = Date.now() + READY_TIMEOUT_MS;
  while (!voice.status().ready) {
    if (Date.now() > end) throw new Error('voice did not become ready: ' + (voice.status().error || 'no error'));
    await sleep(200);
  }
}

/**
 * Wait until speech has settled on an engine before the warm-up: Pocket ready, or Pocket given up for Kokoro.
 * ttsState() says kokoro while Pocket is still starting, so kokoro counts as final only once a launch attempt
 * has run and is over (ttsRetryState().busy was seen, and is now false), or after TTS_IDLE_MS when no attempt
 * ever starts (ANVIL_TTS=kokoro). It stops at TTS_TIMEOUT_MS and reports the state it has.
 * Old server directories have no ttsState, so there is nothing to wait for.
 * @param {object} voice - the object voice.create() returned
 * @returns {Promise<object|null>} {engine, device, ready, waited_ms, timed_out}, or null when the server has no ttsState
 */
async function waitTts(voice) {
  if (typeof voice.ttsState !== 'function') return null;
  const hasRetry = typeof voice.ttsRetryState === 'function';
  const t0 = Date.now();
  let seenBusy = false;
  let timedOut = false;
  for (;;) {
    const s = voice.ttsState();
    const busy = hasRetry ? !!voice.ttsRetryState().busy : false;
    if (busy) seenBusy = true;
    const elapsed = Date.now() - t0;
    if (s.ready) break;
    if (s.engine === 'kokoro' && !busy && (seenBusy || elapsed >= TTS_IDLE_MS)) break;
    if (elapsed >= TTS_TIMEOUT_MS) {
      timedOut = true;
      break;
    }
    await sleep(200);
  }
  const s = voice.ttsState();
  const out = {
    engine: s.engine,
    device: s.device,
    ready: s.ready,
    waited_ms: Date.now() - t0,
    timed_out: timedOut,
  };
  console.log(
    `tts at start: engine ${out.engine}, device ${out.device || 'none'}, ready ${out.ready}` +
      (timedOut ? ' (timed out waiting)' : ''),
  );
  return out;
}

/**
 * Wait until the server reports no speech queued or being made. The server sends voice.state with
 * generating: false when its last queued sentence has been sent, so every chunk is in by then.
 * @param {FakeAudio} audio
 * @returns {Promise<void>}
 */
async function waitIdle(audio) {
  const end = Date.now() + IDLE_TIMEOUT_MS;
  while (audio.generating) {
    if (Date.now() > end) throw new Error('speech did not finish in time');
    await sleep(20);
  }
}

/**
 * Simulate the app's player (enqueueChunk in app/renderer/voice.js) on a list of chunks. Each chunk starts at
 * the later of its arrival plus the client latency and the end of the chunk before it. A gap is the wait the
 * player has before a chunk after the first.
 * @param {{arrivalMs: number, durMs: number}[]} chunks - arrival time from the reply's first partial, and audio length
 * @returns {number[]} gap before each chunk after the first, in ms
 */
function playbackGaps(chunks) {
  let nextAt = 0;
  const gaps = [];
  chunks.forEach((c, k) => {
    const ready = c.arrivalMs + CLIENT_LATENCY_MS;
    if (k > 0) gaps.push(Math.max(0, ready - nextAt));
    nextAt = Math.max(ready, nextAt) + c.durMs;
  });
  return gaps;
}

/**
 * The time, from the reply's first partial, that the first speakable piece was complete in the stream. It is
 * found the way server/voice.js finds it: cutSpeakable on each partial text, the first partial that yields a
 * piece. If no partial did, it is the time of the final entry.
 * @param {object} speech - server/speech-text module from the server under test
 * @param {{at: number, text: string}[]} partials - partial texts with the time each was sent
 * @param {number} entryAt - when the final entry was sent
 * @param {number} replyStart - when the reply's first partial was sent
 * @returns {number} ms
 */
function firstSentenceReadyMs(speech, partials, entryAt, replyStart) {
  const hit = partials.find((p) => speech.cutSpeakable(p.text, 0).pieces.length > 0);
  return (hit ? hit.at : entryAt) - replyStart;
}

/**
 * Stream one reply into the server the way the Project Manager does: a message starts (empty partial), the
 * cumulative text goes out every TICK_MS at the chosen speed, then the empty partial that ends the text, and
 * the final pm.entry. Then it waits until the server is done speaking, and returns what the socket received.
 * @param {object} env - {bus, audio, cps, speech, voice}
 * @param {{label: string, text: string}} reply
 * @param {number} index - turn number, used in the ids
 * @param {number} stopAfterMs - when >= 0, the page sends tts.stop this long after the first chunk arrives
 * @returns {Promise<object>} the reply's measurements (see main)
 */
async function playReply(env, reply, index, stopAfterMs = -1) {
  const { bus, audio, cps, speech } = env;
  const turnId = 'bench-' + index;
  // The page that sent the message is the one the reply goes to (index.js calls noteActive on each message).
  env.voice.noteActive('bench-page');
  const from = audio.received.length;
  const partials = [];
  let replyStart = 0;
  let entryAt = 0;
  let stopAt = 0;

  if (stopAfterMs >= 0) {
    audio.once('chunk', () => {
      setTimeout(() => {
        stopAt = Date.now();
        audio.say({ type: 'tts.stop' });
      }, stopAfterMs);
    });
  }

  bus.emit('pm.partial', { turnId, text: '' });
  const t0 = Date.now();
  for (let tick = 1; ; tick++) {
    const elapsed = Date.now() - t0;
    const n = Math.min(reply.text.length, Math.floor((elapsed / 1000) * cps));
    if (n > 0) {
      const at = Date.now();
      if (!replyStart) replyStart = at;
      const text = reply.text.slice(0, n);
      partials.push({ at, text });
      bus.emit('pm.partial', { turnId, text });
    }
    if (n >= reply.text.length) break;
    await sleep(t0 + tick * TICK_MS - Date.now());
  }

  // The text is complete: the server gets the empty partial, then the entry (pm.js onAssistant does the same).
  bus.emit('pm.partial', { turnId, text: '' });
  bus.emit('pm.entry', { id: 'e-bench-' + index, ts: new Date().toISOString(), role: 'pm', text: reply.text });
  entryAt = Date.now();
  await waitIdle(audio);

  const start = replyStart || t0;
  const chunks = audio.received
    .slice(from)
    .filter((r) => r.msg.type === 'tts.chunk')
    .map((r) => ({ at: r.at, msg: r.msg, info: wavInfo(Buffer.from(r.msg.wav, 'base64')) }));
  const timed = chunks.map((c) => ({ arrivalMs: c.at - start, durMs: c.info.seconds * 1000 }));
  const gaps = playbackGaps(timed);
  const readyMs = firstSentenceReadyMs(speech, partials, entryAt, start);
  const firstAudio = timed.length ? timed[0].arrivalMs : null;

  const out = {
    kind: stopAfterMs >= 0 ? 'stop' : 'play',
    index,
    label: reply.label,
    chars: reply.text.length,
    chunks: timed.length,
    first_audio_ms: firstAudio === null ? null : round(firstAudio, 0),
    first_sentence_ready_ms: round(readyMs, 0),
    tts_first_ms: firstAudio === null ? null : round(firstAudio - readyMs, 0),
    max_gap_ms: round(gaps.length ? Math.max(...gaps) : 0, 0),
    sum_gap_ms: round(gaps.reduce((a, b) => a + b, 0), 0),
    arrivals_ms: timed.map((c) => round(c.arrivalMs, 0)),
    durations_ms: timed.map((c) => round(c.durMs, 0)),
    gaps_ms: gaps.map((g) => round(g, 0)),
    speech_done_ms: round(Date.now() - start, 0),
  };

  if (stopAfterMs >= 0) {
    const after = chunks.filter((c) => stopAt && c.at > stopAt);
    out.stop = {
      stop_sent_ms: stopAt ? round(stopAt - start, 0) : null,
      chunks_before_stop: chunks.length - after.length,
      chunks_after_stop: after.length,
      chunks_after_grace: after.filter((c) => c.at > stopAt + STOP_GRACE_MS).length,
      after_stop_ms: after.map((c) => round(c.at - stopAt, 0)),
    };
  }
  return out;
}

/**
 * Print the results as readable tables.
 * @param {object} res - the full result object
 */
function printTables(res) {
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`\nvoice live bench: ${res.label}, device ${res.device_used} (asked ${res.device}), server ${res.server_dir}`);
  console.log(`reply speed ${res.chars_per_s} chars/s, client latency ${CLIENT_LATENCY_MS} ms\n`);
  console.log(
    pad('reply', 22) +
      pad('chars', 7) +
      pad('chunks', 8) +
      pad('first audio', 13) +
      pad('sentence ready', 15) +
      pad('tts first', 11) +
      pad('max gap', 9) +
      'sum gap',
  );
  for (const r of res.replies) {
    console.log(
      pad(r.kind === 'stop' ? 'stop test' : r.label, 22) +
        pad(r.chars, 7) +
        pad(r.chunks, 8) +
        pad(r.first_audio_ms, 13) +
        pad(r.first_sentence_ready_ms, 15) +
        pad(r.tts_first_ms, 11) +
        pad(r.max_gap_ms, 9) +
        r.sum_gap_ms,
    );
  }
  const s = res.summary;
  console.log('\nsummary (6 replies)');
  console.log(`  first audio ms      median ${s.first_audio_median_ms}  p90 ${s.first_audio_p90_ms}`);
  console.log(`  tts first ms        median ${s.tts_first_median_ms}  p90 ${s.tts_first_p90_ms}`);
  console.log(`  max gap ms          median ${s.max_gap_median_ms}  max ${s.max_gap_max_ms}`);
  console.log(`  stop leak chunks    ${s.stop_leak_chunks} (after ${STOP_GRACE_MS} ms grace)`);
  if (res.replies.some((r) => r.stop)) {
    const st = res.replies.find((r) => r.stop).stop;
    console.log(
      `  stop test: stop sent at ${st.stop_sent_ms} ms, ${st.chunks_before_stop} chunks before, ` +
        `${st.chunks_after_stop} after (${JSON.stringify(st.after_stop_ms)} ms after stop)`,
    );
  }
  console.log(`\nvoice log lines: ${res.voice_logs.length}`);
}

/**
 * Pull the first-audio and speech-gap numbers out of the live server's journal, and write them to a JSON file.
 * @param {{since: string, journal: string}} args
 */
function journalMain(args) {
  const text = execFileSync('journalctl', ['-u', 'anvil', '--since', args.since, '--no-pager'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  const firstByEngine = {};
  const gaps = [];
  for (const line of text.split('\n')) {
    let m = /voice: first audio (\d+) ms after reply start \(([^)]+)\)/.exec(line);
    if (m) {
      if (!firstByEngine[m[2]]) firstByEngine[m[2]] = [];
      firstByEngine[m[2]].push(Number(m[1]));
      continue;
    }
    m = /voice: speech gaps max (\d+) ms/.exec(line);
    if (m) gaps.push(Number(m[1]));
  }
  const group = (xs) => ({
    count: xs.length,
    median_ms: xs.length ? round(median(xs), 0) : null,
    p90_ms: xs.length ? round(percentile(xs, 0.9), 0) : null,
    max_ms: xs.length ? Math.max(...xs) : null,
  });
  const out = {
    source: `journalctl -u anvil --since ${args.since}`,
    first_audio_by_engine: Object.fromEntries(Object.keys(firstByEngine).map((k) => [k, group(firstByEngine[k])])),
    speech_gaps: group(gaps),
  };
  fs.mkdirSync(path.dirname(path.resolve(args.journal)), { recursive: true });
  fs.writeFileSync(args.journal, JSON.stringify(out, null, 2) + '\n');
  console.log(JSON.stringify(out, null, 2));
  console.log('wrote ' + args.journal);
}

/**
 * Entry point: start the real voice, play the replies, print the tables, optionally write JSON.
 * @returns {Promise<void>}
 */
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.journal) return journalMain(args);

  process.env.ANVIL_VOICE_DEVICE = args.device;
  const modelsDir = process.env.ANVIL_MODELS || '/opt/anvil-models';
  const voiceMod = require(path.join(args.serverDir, 'voice'));
  const speech = require(path.join(args.serverDir, 'speech-text'));

  // The server context the way index.js builds it, with the pieces voice.js reads.
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  const logs = [];
  const ctx = {
    config: { modelsDir, voiceEnabled: true },
    bus,
    settings: { get: () => ({ voice: { speak: true, speaker: 0, speed: 1 } }) },
    log: (m) => {
      logs.push(m);
      console.error('  ' + m);
    },
    pm: null,
  };

  const voice = voiceMod.create(ctx);
  const audio = new FakeAudio();
  const env = { bus, audio, cps: args.charsPerS, speech, voice };
  let replies = [];
  let deviceUsed = '';
  let ttsStart = null;
  try {
    await waitReady(voice);
    deviceUsed = voice.status().device;
    ttsStart = await waitTts(voice);
    voice.attach(audio, { client: 'bench-page' });
    audio.say({ type: 'active' });

    // One untimed warm-up reply, so the first timed reply is not the first ever on this child.
    await playReply(env, { label: 'warm-up', text: 'Warming the voice up.' }, 0);

    let n = 1;
    for (const reply of REPLIES) {
      replies.push(await playReply(env, reply, n++));
    }
    replies.push(await playReply(env, STOP_REPLY, n, STOP_AFTER_MS));
  } finally {
    await voice.close();
  }

  const plays = replies.filter((r) => r.kind === 'play');
  const stop = replies.find((r) => r.kind === 'stop');
  const firsts = plays.map((r) => r.first_audio_ms);
  const tts = plays.map((r) => r.tts_first_ms);
  const gapMax = plays.map((r) => r.max_gap_ms);
  const res = {
    label: args.label,
    device: args.device,
    device_used: deviceUsed,
    server_dir: args.serverDir,
    chars_per_s: args.charsPerS,
    tts_state: ttsStart,
    date: new Date().toISOString(),
    node: process.version,
    cpus: os.cpus().length,
    replies,
    summary: {
      first_audio_median_ms: round(median(firsts), 0),
      first_audio_p90_ms: round(percentile(firsts, 0.9), 0),
      tts_first_median_ms: round(median(tts), 0),
      tts_first_p90_ms: round(percentile(tts, 0.9), 0),
      max_gap_median_ms: round(median(gapMax), 0),
      max_gap_max_ms: Math.max(...gapMax),
      stop_leak_chunks: stop && stop.stop ? stop.stop.chunks_after_grace : null,
    },
    voice_logs: logs,
  };

  printTables(res);
  if (args.json) {
    fs.mkdirSync(path.dirname(path.resolve(args.json)), { recursive: true });
    fs.writeFileSync(args.json, JSON.stringify(res, null, 2) + '\n');
    console.log('\nwrote ' + args.json);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('voice-live-bench failed: ' + (e && e.message ? e.message : e));
    process.exit(1);
  });
}

module.exports = { playbackGaps, firstSentenceReadyMs, wavInfo, parseArgs };
