/**
 * voice-bench.js
 * Measures Anvil's voice worker: how fast speech is recognized, how fast each
 * sentence of a reply is spoken, and (simulated from those numbers) how long a
 * streamed reply takes to reach its first audio and how many gaps it leaves
 * between sentences. Prints a readable table and, with --json, writes the numbers.
 *
 * It talks to the real voice worker (server/voice-worker.js) with the same
 * request ids and ops that server/voice.js uses, so the same script can measure
 * the code after a change. Models come from ANVIL_MODELS (default /opt/anvil-models).
 *
 * Usage:
 *   node scripts/voice-bench.js [--device cpu|cuda] [--runs N] [--json out.json]
 */
const path = require('path');
const os = require('os');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const speech = require(path.join(ROOT, 'server', 'speech-text'));
const voice = require(path.join(ROOT, 'server', 'voice'));
const vdev = require(path.join(ROOT, 'server', 'voice-device'));
const { ownerName } = require('../server/local');

const RATE = 16000;
/** Kokoro writes 24 kHz audio. */
const TTS_RATE = 24000;
/** Streamed reply speed used for the simulation: 40 tokens/s at about 4 characters per token. */
const CHARS_PER_SECOND = 160;
/** Client-side tail after the key is released (see app/renderer/voice.js). */
const CLIENT_TAIL_MS = 220;
/** Settings the server uses by default for speech. */
const SPEAKER = 0;
const SPEED = 1.05;

/** Utterances for the recognizer. Each is spoken by Kokoro and read back by Parakeet. */
const UTTERANCES = [
  { target: 2, text: `Okay ${ownerName()}, I started two agents.` },
  {
    target: 5,
    text: `Okay ${ownerName()}. I started two agents to fix the login bug, and I will tell you when they are done.`,
  },
  {
    target: 10,
    text:
      `Okay ${ownerName()}. I started two agents to fix the login bug. One is checking the session token code, ` +
      'and the other is running the tests on the settings page. I will report back as soon as either one finishes.',
  },
];

/** A fixed five-sentence reply in the Project Manager's usual style. */
const REPLY = [
  `Okay ${ownerName()}, I have the login bug in hand.`,
  'Two agents are working on the fix in parallel, one on the form handling and one on the session token.',
  'The first run of the test suite timed out, so I have asked the second agent to look at that first.',
  'I will tell you as soon as either of them reports back, and I will not merge anything until you say so.',
  'Anything else you want me to check while they work?',
];

/**
 * Parse the command line.
 * @param {string[]} argv
 * @returns {{device: string, runs: number, json: string}}
 */
function parseArgs(argv) {
  const out = { device: 'cpu', runs: 5, json: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--device') out.device = argv[++i];
    else if (a === '--runs') out.runs = Math.max(1, Number(argv[++i]) || 5);
    else if (a === '--json') out.json = argv[++i];
    else throw new Error('unknown argument: ' + a);
  }
  if (!['cpu', 'cuda'].includes(out.device)) throw new Error('--device must be cpu or cuda');
  return out;
}

/**
 * Start the voice child process the same way server/voice.js does and return a request client.
 * CUDA runs inside a systemd scope pinned to the card, exactly like the server's child.
 * @param {'cpu'|'cuda'} device
 * @returns {{call: Function, close: Function}}
 */
function startWorker(device) {
  const plan = vdev.childPlan({
    device,
    env: process.env,
    uuid: process.env.ANVIL_VOICE_GPU || vdev.DEFAULT_GPU,
    workerFile: voice.WORKER_FILE,
  });
  const client = voice.openClient({ plan, device });
  return {
    call: (op, payload) => client.call(op, payload),
    close: async () => client.stop(),
  };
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
 * Time the recognizer on each utterance. One untimed warm-up call comes first.
 * @param {object} worker - client from startWorker()
 * @param {number} runs - timed calls per utterance
 * @returns {Promise<object[]>} one row per utterance
 */
async function benchStt(worker, runs) {
  const rows = [];
  for (const u of UTTERANCES) {
    const f = await synthesize16k(worker, u.text);
    const audioS = f.length / RATE;
    await worker.call('decode', { samples: f, sampleRate: RATE });
    const ms = [];
    let heard = '';
    for (let i = 0; i < runs; i++) {
      const t0 = Date.now();
      const r = await worker.call('decode', { samples: f, sampleRate: RATE });
      ms.push(Date.now() - t0);
      heard = r.text;
    }
    rows.push({
      target_s: u.target,
      audio_s: round(audioS, 2),
      median_ms: round(median(ms), 0),
      p90_ms: round(percentile(ms, 0.9), 0),
      runs_ms: ms,
      heard,
    });
  }
  return rows;
}

/**
 * Speak a text with Kokoro and return it at 16 kHz, the rate the recognizer takes.
 * @param {object} worker
 * @param {string} text
 * @returns {Promise<Float32Array>}
 */
async function synthesize16k(worker, text) {
  const r = await worker.call('generate', { text, sid: SPEAKER, speed: SPEED });
  return speech.resampleLinear(r.samples, r.sampleRate, RATE);
}

/**
 * Time speech generation for each sentence of the fixed reply.
 * @param {object} worker
 * @param {number} runs
 * @returns {Promise<object[]>} one row per sentence: gen times, audio length, real-time factor
 */
async function benchTts(worker, runs) {
  await worker.call('generate', { text: 'Warm up.', sid: SPEAKER, speed: SPEED });
  const rows = [];
  for (const text of REPLY) {
    const ms = [];
    let audioS = 0;
    for (let i = 0; i < runs; i++) {
      const t0 = Date.now();
      const r = await worker.call('generate', { text, sid: SPEAKER, speed: SPEED });
      ms.push(Date.now() - t0);
      audioS = r.samples.length / r.sampleRate;
    }
    const genMs = median(ms);
    rows.push({
      text,
      chars: text.length,
      audio_s: round(audioS, 2),
      gen_median_ms: round(genMs, 0),
      gen_p90_ms: round(percentile(ms, 0.9), 0),
      rtf: round(genMs / 1000 / audioS, 3),
      runs_ms: ms,
    });
  }
  return rows;
}

/**
 * Simulate playback of the reply's sentences.
 * Each sentence is generated one after another in the worker, starting once it is available
 * (arrivals[k], seconds from the first token). Playback starts with sentence 0 and plays each
 * sentence back to back; a gap is the time sentence k+1 is not ready when sentence k ends.
 * @param {number[]} genMs - generation time per sentence
 * @param {number[]} durS - audio length per sentence, seconds
 * @param {number[]} arrivals - when each sentence can start generating, seconds
 * @returns {{firstAudioMs: number, gapsMs: number[], maxGapMs: number, totalMs: number}}
 */
function simulate(genMs, durS, arrivals) {
  const ready = [];
  let workerFree = 0;
  for (let k = 0; k < genMs.length; k++) {
    const start = Math.max(workerFree, arrivals[k]);
    ready[k] = start + genMs[k] / 1000;
    workerFree = ready[k];
  }
  const gaps = [];
  let end = ready[0] + durS[0];
  for (let k = 1; k < genMs.length; k++) {
    gaps.push(Math.max(0, ready[k] - end) * 1000);
    end = Math.max(end, ready[k]) + durS[k];
  }
  return {
    firstAudioMs: round(ready[0] * 1000, 0),
    gapsMs: gaps.map((g) => round(g, 0)),
    maxGapMs: round(gaps.length ? Math.max(...gaps) : 0, 0),
    totalMs: round((end - 0) * 1000, 0),
  };
}

/**
 * Work out when each sentence of the reply is complete in the stream, and the reply's total length.
 * A sentence counts as complete once the space after it has arrived; the last one at the end of the text.
 * @param {string[]} sentences
 * @returns {{complete: number[], total: number}} seconds from the first token
 */
function streamTimes(sentences) {
  const complete = [];
  let at = 0;
  sentences.forEach((s, k) => {
    // The space after a sentence is the character that completes it, so it counts here too.
    at += s.length + (k < sentences.length - 1 ? 1 : 0);
    complete.push(at / CHARS_PER_SECOND);
  });
  return { complete, total: at / CHARS_PER_SECOND };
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
 * Print the results as readable tables.
 * @param {object} res - the full result object
 */
function printTables(res) {
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`\nvoice bench: device ${res.deviceUsed}, ${res.runs} timed runs per item, models ${res.models}`);
  console.log(`load ms: asr ${res.loadMs.asr}, vad ${res.loadMs.vad}, tts ${res.loadMs.tts}\n`);
  console.log('a) speech to text (full buffer, worker decode)');
  console.log(pad('target', 8) + pad('audio s', 9) + pad('median ms', 11) + pad('p90 ms', 9) + 'end->text est ms');
  for (const r of res.stt) {
    console.log(
      pad(r.target_s + ' s', 8) +
        pad(r.audio_s, 9) +
        pad(r.median_ms, 11) +
        pad(r.p90_ms, 9) +
        (r.median_ms + CLIENT_TAIL_MS),
    );
  }
  console.log('\nb) text to speech, one sentence per call');
  console.log(pad('#', 4) + pad('chars', 7) + pad('audio s', 9) + pad('gen median ms', 15) + pad('RTF', 7) + 'text');
  res.tts.sentences.forEach((r, i) => {
    console.log(
      pad(i + 1, 4) +
        pad(r.chars, 7) +
        pad(r.audio_s, 9) +
        pad(r.gen_median_ms, 15) +
        pad(r.rtf, 7) +
        r.text.slice(0, 48),
    );
  });
  console.log(`total: audio ${res.tts.totalAudioS} s, gen ${res.tts.totalGenMs} ms, RTF ${res.tts.rtf}`);
  console.log(`\nc) reply to first audio (simulated, reply at ${CHARS_PER_SECOND / 4} tokens/s is ${CHARS_PER_SECOND} chars/s)`);
  console.log(pad('', 34) + pad('old', 12) + 'new');
  const o = res.reply.old;
  const n = res.reply.new;
  console.log(pad('first audio ms', 34) + pad(o.firstAudioMs, 12) + n.firstAudioMs);
  console.log(pad('max gap between sentences ms', 34) + pad(o.maxGapMs, 12) + n.maxGapMs);
  console.log(pad('gaps ms (sentence 2..5)', 34) + pad(JSON.stringify(o.gapsMs), 12) + JSON.stringify(n.gapsMs));
  console.log(pad('playback ends at ms', 34) + pad(o.totalMs, 12) + n.totalMs);
}

/**
 * Entry point: run the benchmarks, print the tables, optionally write JSON.
 * @returns {Promise<void>}
 */
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const modelsDir = process.env.ANVIL_MODELS || '/opt/anvil-models';
  const sherpaVersion = require(path.join(ROOT, 'node_modules', 'sherpa-onnx-node', 'package.json')).version;

  const worker = startWorker(args.device);
  let init;
  try {
    init = await worker.call('init', { modelsDir, device: args.device, sherpaDir: vdev.GPU_NODE_DIR });
  } catch (e) {
    await worker.close();
    throw e;
  }

  const stt = await benchStt(worker, args.runs);
  const sentences = await benchTts(worker, args.runs);
  await worker.close();

  // Simulation inputs: the medians measured above and the audio length of each sentence.
  const genMs = sentences.map((s) => s.gen_median_ms);
  const durS = sentences.map((s) => s.audio_s);
  const times = streamTimes(REPLY);
  const oldArrivals = REPLY.map(() => times.total);
  const sumAudio = durS.reduce((a, b) => a + b, 0);
  const sumGen = genMs.reduce((a, b) => a + b, 0);

  const res = {
    device: args.device,
    deviceUsed: init.device || 'cpu',
    runs: args.runs,
    models: modelsDir,
    sherpaVersion,
    node: process.version,
    cpus: os.cpus().length,
    date: new Date().toISOString(),
    loadMs: init.loadMs || {},
    stt,
    tts: {
      sentences,
      totalAudioS: round(sumAudio, 2),
      totalGenMs: round(sumGen, 0),
      rtf: round(sumGen / 1000 / sumAudio, 3),
    },
    reply: {
      charsPerSecond: CHARS_PER_SECOND,
      text: REPLY.join(' '),
      old: simulate(genMs, durS, oldArrivals),
      new: simulate(genMs, durS, times.complete),
    },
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
    console.error('voice-bench failed: ' + (e && e.message ? e.message : e));
    process.exit(1);
  });
}

module.exports = { simulate, streamTimes, median, percentile };
