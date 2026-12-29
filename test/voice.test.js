/**
 * voice.test.js
 * Tests for Anvil's voice: the pure text and WAV helpers, then the real CPU models
 * (Parakeet recognizer, Silero VAD, Kokoro voice) driven through a fake audio socket.
 * The model tests load the models once for the whole file. Run with:
 *   node --test --test-concurrency=1 test/voice.test.js
 */
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const speech = require(path.join(__dirname, '..', 'server', 'speech-text'));
const voiceMod = require(path.join(__dirname, '..', 'server', 'voice'));
const vdev = require(path.join(__dirname, '..', 'server', 'voice-device'));
const ttsMod = require(path.join(__dirname, '..', 'server', 'voice-tts'));

// Tests never touch a GPU: every voice in this file runs on the CPU unless a test says otherwise.
process.env.ANVIL_VOICE_DEVICE = 'cpu';
// Speech in this file is Kokoro unless a test asks for Pocket, so no test starts the Python process by accident.
process.env.ANVIL_TTS = 'kokoro';

const MODELS = process.env.ANVIL_MODELS || '/opt/anvil-models';
const RATE = 16000;
const { WORKER_FILE } = voiceMod;

/**
 * Stand-in for a ws WebSocket: same send/on/readyState/close surface the voice module uses.
 * Incoming messages are emitted like ws does: a Buffer plus an isBinary flag.
 */
class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
    this.onSend = null;
  }
  send(data) {
    const msg = JSON.parse(data);
    this.sent.push(msg);
    if (this.onSend) this.onSend(msg);
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
  text(obj) {
    this.emit('message', Buffer.from(JSON.stringify(obj)), false);
  }
  binary(f32) {
    this.emit('message', Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength), true);
  }
  messages(type) {
    return this.sent.filter((m) => m.type === type);
  }
}

/**
 * Parse a 16-bit mono WAV produced by encodeWav into float samples.
 * @param {Buffer} buf
 * @returns {{rate: number, samples: Float32Array}}
 */
function decodeWav(buf) {
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.readUInt16LE(34), 16);
  const n = buf.readUInt32LE(40) / 2;
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(44 + 2 * i) / 32768;
  return { rate: buf.readUInt32LE(24), samples };
}

/**
 * Join float arrays end to end.
 * @param {Float32Array[]} parts
 * @returns {Float32Array}
 */
function joinAudio(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * Silence of a given length at 16 kHz.
 * @param {number} seconds
 * @returns {Float32Array}
 */
function silence(seconds) {
  return new Float32Array(Math.round(seconds * RATE));
}

/**
 * Send audio to a socket as 20 ms binary frames, the way the app does.
 * @param {FakeWs} ws
 * @param {Float32Array} samples - 16 kHz mono
 */
function feed(ws, samples) {
  for (let off = 0; off < samples.length; off += 320) ws.binary(samples.subarray(off, off + 320));
}

/**
 * Poll until a condition holds.
 * @param {() => boolean} check
 * @param {number} [timeoutMs=60000]
 * @param {string} [what] - shown when the wait times out
 */
async function waitFor(check, timeoutMs = 60000, what = 'condition') {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Speak text through the real TTS and return the audio at 16 kHz with half a second of silence each side.
 * @param {object} voice - voice module instance
 * @param {string} text
 * @returns {Promise<Float32Array>}
 */
async function synthesize16k(voice, text) {
  const ws = new FakeWs();
  voice.attach(ws);
  try {
    await voice.speak(text, 'e-synth');
    const chunks = ws.messages('tts.chunk').sort((a, b) => a.seq - b.seq);
    const parts = chunks.map((c) => decodeWav(Buffer.from(c.wav, 'base64')));
    const audio = joinAudio(parts.map((p) => p.samples));
    const rate = parts[0].rate;
    const r = speech.resampleLinear(audio, rate, RATE);
    return joinAudio([silence(0.5), r, silence(0.5)]);
  } finally {
    ws.close();
  }
}

// ---------------------------------------------------------------------------
// 1. Pure helpers (no models)
// ---------------------------------------------------------------------------

describe('speech text cleaner and splitter', () => {
  test('strips markdown symbols and list markers', () => {
    const out = speech.cleanForSpeech('## Plan\n- **Fix** the _login_ flow\n> Done *today*');
    assert.equal(out, 'Plan\nFix the login flow\nDone today');
  });

  test('a code block becomes one spoken line', () => {
    const out = speech.cleanForSpeech('Here it is:\n```js\nconst a = 1;\n```\nThat is all.');
    assert.match(out, /I put the code on screen\./);
    assert.doesNotMatch(out, /const a/);
    assert.match(out, /That is all\./);
  });

  test('an unclosed code block is still dropped', () => {
    const out = speech.cleanForSpeech('Look:\n```\nsecret = 1');
    assert.doesNotMatch(out, /secret/);
    assert.match(out, /I put the code on screen\./);
  });

  test('a URL is read as "a link", a link keeps its label', () => {
    assert.equal(speech.cleanForSpeech('See https://example.com/a/b?x=1 now'), 'See a link now');
    assert.equal(speech.cleanForSpeech('Read [the docs](https://x.dev/docs)'), 'Read the docs');
  });

  test('a long path is spoken as its last segment, a short one is kept', () => {
    const long = speech.cleanForSpeech('Edit /opt/anvil/node_modules/sherpa-onnx-node/vad.js today');
    assert.equal(long, 'Edit vad.js today');
    assert.equal(speech.cleanForSpeech('Edit /opt/anvil/voice.js'), 'Edit /opt/anvil/voice.js');
  });

  test('[quiet] never reaches the speech text', () => {
    assert.equal(speech.cleanForSpeech('[quiet] Still working.'), 'Still working.');
  });

  test('splits at sentence ends and newlines, keeps each piece under the cap', () => {
    assert.deepEqual(speech.splitSentences('One. Two! Three?\nFour'), ['One.', 'Two!', 'Three?', 'Four']);
    const long = Array.from({ length: 80 }, (_, i) => 'word' + i).join(' ');
    const parts = speech.splitSentences(long, 300);
    assert.ok(parts.length > 1);
    for (const p of parts) assert.ok(p.length <= 300, 'piece over 300 chars: ' + p.length);
    assert.equal(parts.join(' '), long);
  });

  test('a single unbroken run longer than the cap is still cut at the cap', () => {
    const parts = speech.splitSentences('x'.repeat(700), 300);
    assert.deepEqual(parts.map((p) => p.length), [300, 300, 100]);
  });

  test('pieces with no letters or digits are dropped', () => {
    assert.deepEqual(speech.splitSentences('... Hello.'), ['Hello.']);
    assert.deepEqual(speech.splitSentences(''), []);
  });

  test('filler-only detection', () => {
    assert.equal(speech.isFillerOnly('Um, uh. Hmm.'), true);
    assert.equal(speech.isFillerOnly('.'), true);
    assert.equal(speech.isFillerOnly(''), true);
    assert.equal(speech.isFillerOnly('um okay'), false);
    assert.equal(speech.isFillerOnly('Ja, das stimmt'), false);
  });
});

describe('WAV encoder', () => {
  test('writes a 44-byte header and 16-bit PCM samples', () => {
    const wav = speech.encodeWav(Float32Array.from([0, 1, -1, 0.5, 2, -2, NaN]), 24000);
    assert.equal(wav.length, 44 + 7 * 2);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(4), 36 + 14);
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
    assert.equal(wav.readUInt32LE(16), 16);
    assert.equal(wav.readUInt16LE(20), 1, 'PCM');
    assert.equal(wav.readUInt16LE(22), 1, 'mono');
    assert.equal(wav.readUInt32LE(24), 24000);
    assert.equal(wav.readUInt32LE(28), 48000, 'byte rate');
    assert.equal(wav.readUInt16LE(32), 2, 'block align');
    assert.equal(wav.readUInt16LE(34), 16, 'bits');
    assert.equal(wav.toString('ascii', 36, 40), 'data');
    assert.equal(wav.readUInt32LE(40), 14);
    const s = (i) => wav.readInt16LE(44 + 2 * i);
    assert.equal(s(0), 0);
    assert.equal(s(1), 32767);
    assert.equal(s(2), -32768);
    assert.equal(s(3), 16384);
    assert.equal(s(4), 32767, 'clamped');
    assert.equal(s(5), -32768, 'clamped');
    assert.equal(s(6), 0, 'NaN is silence');
  });

  test('resampleLinear changes the length by the rate ratio', () => {
    const out = speech.resampleLinear(new Float32Array(24000), 24000, 16000);
    assert.equal(out.length, 16000);
  });
});

describe('streamed speech cutter and quiet check', () => {
  test('cuts complete sentences from a growing message and keeps the open tail', () => {
    assert.deepEqual(speech.cutSpeakable('Okay Sam. I started', 0).pieces, ['Okay Sam.']);
    const b = speech.cutSpeakable('Okay Sam. I started two agents. Next', 0);
    assert.deepEqual(b.pieces, ['Okay Sam.', 'I started two agents.']);
    assert.deepEqual(speech.cutSpeakable('Okay Sam. I started two agents. Next one.', b.next).pieces, []);
    assert.deepEqual(speech.cutSpeakable('Okay Sam. I started two agents. Next one. ', b.next).pieces, ['Next one.']);
  });

  test('a list number or a decimal is not a sentence end', () => {
    assert.deepEqual(speech.cutSpeakable('Version 3.5 is out now. Then', 0).pieces, ['Version 3.5 is out now.']);
    assert.deepEqual(speech.cutSpeakable('1. Install the thing. 2. Test', 0).pieces, ['1. Install the thing.']);
  });

  test('nothing inside a code fence is cut; a closed fence is one piece', () => {
    assert.deepEqual(speech.cutSpeakable('Here:\n```js\nconst a = 1. b. c', 0).pieces, ['Here:']);
    const closed = speech.cutSpeakable('Here:\n```js\nconst a = 1;\n```\nThat is all. More', 0);
    assert.deepEqual(closed.pieces, ['Here:', '```js\nconst a = 1;\n```', 'That is all.']);
  });

  test('a long first sentence is split at a clause break after 25 characters', () => {
    const long =
      'I checked the login logs for the session bug, and then I will report back to you with what I found today. Next. ';
    const r = speech.cutSpeakable(long, 0);
    assert.equal(r.pieces[0], 'I checked the login logs for the session bug,');
    assert.equal(r.pieces[1], 'and then I will report back to you with what I found today.');
    assert.equal(r.pieces[2], 'Next.');
  });

  test('a later sentence is not split early', () => {
    const text =
      'First one is short. Second sentence is much longer than ninety characters, with a comma right after the first clause and more words to pass the limit. ';
    const r = speech.cutSpeakable(text, 0);
    assert.equal(r.pieces[0], 'First one is short.');
    assert.match(r.pieces[1], /^Second sentence .* limit\.$/);
    assert.equal(r.pieces.length, 2);
  });

  test('quiet check: the tag, a tag still arriving, and an ordinary reply', () => {
    assert.equal(speech.quietState('[quiet] Shh'), 'quiet');
    assert.equal(speech.quietState('  [qu'), 'maybe');
    assert.equal(speech.quietState(''), 'maybe');
    assert.equal(speech.quietState('Hello'), 'no');
    assert.equal(speech.quietState('[1] item'), 'no');
  });
});

// Test card UUIDs only: the card the tests pin, and a second card that is never chosen.
const TEST_CARD = 'GPU-00000000-0000-4000-8000-0000000000aa';
const TEST_OTHER = 'GPU-00000000-0000-4000-8000-0000000000bb';

describe('voice device choice (no GPU touched)', () => {
  const GPU = TEST_CARD;
  const BAD = TEST_OTHER;

  test('ANVIL_VOICE_DEVICE is auto, cpu or cuda; anything else is auto', () => {
    assert.equal(vdev.deviceMode({}), 'auto');
    assert.equal(vdev.deviceMode({ ANVIL_VOICE_DEVICE: 'CUDA' }), 'cuda');
    assert.equal(vdev.deviceMode({ ANVIL_VOICE_DEVICE: ' cpu ' }), 'cpu');
    assert.equal(vdev.deviceMode({ ANVIL_VOICE_DEVICE: 'gpu' }), 'auto');
  });

  test('there is no default card: the card comes from ANVIL_VOICE_GPU, and without one voice uses the CPU', async () => {
    assert.equal(vdev.DEFAULT_GPU, null);
    assert.equal(await vdev.queryCard(null, async () => { throw new Error('nvidia-smi must not run'); }), null);
    assert.equal(vdev.chooseDevice('auto', { libsReady: true, card: null }).device, 'cpu');
    assert.equal(vdev.chooseDevice('cuda', { libsReady: true, card: null }).device, 'cpu');
  });

  test('nvidia-smi rows are read; bad lines are skipped', () => {
    const rows = vdev.parseSmi(`${GPU}, 765, 24576\nnot a row\n${BAD}, 15574, 24576\n`);
    assert.deepEqual(rows, [
      { uuid: GPU, used: 765, total: 24576 },
      { uuid: BAD, used: 15574, total: 24576 },
    ]);
  });

  test('queryCard finds the pinned card; a missing card, a failed nvidia-smi or a bad row gives null', async () => {
    const run = async () => `${BAD}, 15574, 24576\n${GPU}, 765, 24576\n`;
    assert.deepEqual(await vdev.queryCard(GPU, run), { uuid: GPU, used: 765, total: 24576 });
    assert.equal(await vdev.queryCard('GPU-missing', run), null);
    assert.equal(await vdev.queryCard(GPU, async () => { throw new Error('no nvidia-smi'); }), null);
    assert.equal(await vdev.queryCard(GPU, async () => 'garbage'), null);
  });

  test('auto picks CUDA only with the libraries set up and at least 3000 MiB free', () => {
    const libsReady = true;
    assert.equal(vdev.chooseDevice('auto', { libsReady, card: { used: 1000, total: 24576 } }).device, 'cuda');
    assert.equal(vdev.chooseDevice('auto', { libsReady, card: { used: 21576, total: 24576 } }).device, 'cuda');
    assert.equal(vdev.chooseDevice('auto', { libsReady, card: { used: 21577, total: 24576 } }).device, 'cpu');
    assert.equal(vdev.chooseDevice('auto', { libsReady: false, card: { used: 0, total: 24576 } }).device, 'cpu');
    assert.equal(vdev.chooseDevice('auto', { libsReady, card: null }).device, 'cpu');
  });

  test('cpu is always the CPU; cuda is CUDA whenever the libraries and the card are there', () => {
    const card = { used: 23000, total: 24576 };
    assert.equal(vdev.chooseDevice('cpu', { libsReady: true, card: { used: 0, total: 24576 } }).device, 'cpu');
    assert.equal(vdev.chooseDevice('cuda', { libsReady: true, card }).device, 'cuda');
    assert.equal(vdev.chooseDevice('cuda', { libsReady: false, card }).device, 'cpu');
  });

  test('the card guard trips only above 23800 MiB used', () => {
    assert.equal(vdev.guardTripped({ used: 23800 }), false);
    assert.equal(vdev.guardTripped({ used: 23801 }), true);
    assert.equal(vdev.guardTripped(null), false);
  });

  test('the CUDA child is pinned by UUID, PCI bus order, the libraries first, under a memory cap', () => {
    const plan = vdev.childPlan({
      device: 'cuda',
      env: { PATH: '/usr/bin', LD_LIBRARY_PATH: '/x' },
      uuid: GPU,
      workerFile: '/w.js',
      node: '/usr/bin/node',
    });
    assert.equal(plan.cmd, 'systemd-run');
    assert.ok(plan.args.includes(`--setenv=CUDA_VISIBLE_DEVICES=${GPU}`));
    assert.ok(plan.args.includes('--setenv=CUDA_DEVICE_ORDER=PCI_BUS_ID'));
    assert.ok(plan.args.includes('MemoryMax=4G'));
    assert.deepEqual(plan.args.slice(-5), ['nice', '-n', '5', '/usr/bin/node', '/w.js']);
    assert.equal(plan.env.CUDA_VISIBLE_DEVICES, GPU);
    assert.equal(plan.env.CUDA_DEVICE_ORDER, 'PCI_BUS_ID');
    assert.ok(plan.env.LD_LIBRARY_PATH.startsWith(vdev.CUDA_LIBS + ':'));
    assert.ok(plan.env.LD_LIBRARY_PATH.endsWith(':/x'));
    assert.equal(plan.systemd, true);
  });

  test('without systemd the CUDA child is a plain start with the same variables; the CPU child has none', () => {
    const cuda = vdev.childPlan({ device: 'cuda', env: {}, uuid: GPU, workerFile: '/w.js', node: '/n', systemd: false });
    assert.equal(cuda.cmd, '/n');
    assert.deepEqual(cuda.args, ['/w.js']);
    assert.equal(cuda.env.CUDA_VISIBLE_DEVICES, GPU);
    const cpu = vdev.childPlan({ device: 'cpu', env: { PATH: '/usr/bin' }, uuid: GPU, workerFile: '/w.js', node: '/n' });
    assert.equal(cpu.cmd, '/n');
    assert.equal(cpu.env.CUDA_VISIBLE_DEVICES, undefined);
    assert.equal(cpu.systemd, false);
  });

  test('the GPU runtime counts as ready only when its package and the CUDA libraries exist', () => {
    assert.equal(vdev.gpuLibsReady({ exists: () => false }), false);
    assert.equal(vdev.gpuLibsReady({ exists: () => true }), true);
  });
});

test('voice off in config: no worker, status says so, close works', async () => {
  const ctx = {
    bus: new EventEmitter(),
    settings: { get: () => ({ voice: {} }) },
    pm: { send() {} },
    config: { modelsDir: MODELS, voiceEnabled: false },
  };
  const v = voiceMod.create(ctx);
  assert.equal(v.status().ready, false);
  assert.match(v.status().error, /off/);
  await v.close();
});

test('the voice worker runs only while the Microphone and voice switch is on: off at start there is none, on starts it, off stops it', async () => {
  const bus = new EventEmitter();
  const logs = [];
  const permissions = { voice: false };
  const settings = { voice: {}, permissions };
  const started = [];
  const ctx = { bus, settings: { get: () => settings }, pm: { send() {} }, config: { modelsDir: MODELS, voiceEnabled: true }, log: (m) => logs.push(m) };
  const fakeChild = path.join(__dirname, 'fake-voice-child.js');
  const v = voiceMod.create(ctx, {
    libsReady: false,
    plan: () => ({ cmd: process.execPath, args: [fakeChild], env: { ...process.env, FAKE_VOICE_MODE: 'stay' }, systemd: false }),
    onClient: (c) => started.push(c),
  });
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(started.length, 0, 'no worker starts while the switch is off');
    assert.equal(v.status().ready, false);
    assert.match(v.status().error, /switch is off/);

    permissions.voice = true;
    bus.emit('settings', settings);
    await waitFor(() => v.status().ready, 30000, 'the worker to answer init');
    assert.equal(started.length, 1);

    permissions.voice = false;
    bus.emit('settings', settings);
    assert.equal(v.status().ready, false, 'turning the switch off stops the worker');
    assert.match(v.status().error, /switch is off/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(started.length, 1, 'and nothing starts it again');

    permissions.voice = true;
    bus.emit('settings', settings);
    await waitFor(() => v.status().ready, 30000, 'a new worker after the switch is back on');
    assert.equal(started.length, 2);
  } finally {
    await v.close();
  }
});

// ---------------------------------------------------------------------------
// 2 and 3. Real models (CPU). Loaded once for this file.
// ---------------------------------------------------------------------------

describe('voice with the real models (CPU)', { skip: process.platform === 'win32' && 'Requires Linux model files or a Linux Python process', concurrency: false }, () => {
  const settings = {
    voice: { speak: true, speaker: 0, speed: 1.05, autoSend: true, handsFree: false, vadThreshold: 0.5, minSilenceMs: 800 },
  };
  const bus = new EventEmitter();
  const pm = {
    sent: [],
    send(text, source, images, files, view) {
      this.sent.push({ text, source, view });
      return Promise.resolve();
    },
  };
  let voice = null;
  const SENTENCE = 'Okay Sam. I started two agents to fix the login bug.';

  before(async () => {
    const ctx = {
      bus,
      settings: { get: () => settings },
      pm,
      config: { modelsDir: MODELS, voiceEnabled: true },
      log: (m) => console.log('# ' + m),
    };
    const t0 = Date.now();
    voice = voiceMod.create(ctx);
    await waitFor(() => voice.status().ready || voice.status().error, 180000, 'models to load');
    assert.equal(voice.status().error, '', 'models failed to load: ' + voice.status().error);
    console.log(`# timing: models ready in ${Date.now() - t0} ms`);
  }, { timeout: 240000 });

  after(async () => {
    if (voice) await voice.close();
  });

  test('speak() turns a sentence into one WAV chunk per sentence, in order', async () => {
    const ws = new FakeWs();
    voice.attach(ws);
    try {
      const one = 'I started two agents to fix the login bug.';
      const t0 = Date.now();
      await voice.speak(one, 'e-1');
      console.log(`# timing: TTS for one sentence (${one.length} chars) ${Date.now() - t0} ms`);
      const chunks = ws.messages('tts.chunk');
      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].entryId, 'e-1');
      assert.equal(chunks[0].seq, 0);
      assert.equal(chunks[0].last, true);
      const wav = decodeWav(Buffer.from(chunks[0].wav, 'base64'));
      assert.equal(wav.rate, 24000);
      assert.ok(wav.samples.length / wav.rate > 2, 'audio is longer than 2 s');
    } finally {
      ws.close();
    }
  });

  test('a multi-sentence reply is sent as chunks with the last flag only on the final one', async () => {
    const text = 'First sentence here. Second one is a little longer than that. Third.';
    const expected = speech.splitSentences(speech.cleanForSpeech(text), 300).length;
    const ws = new FakeWs();
    voice.attach(ws);
    try {
      await voice.speak(text, 'e-multi');
      const chunks = ws.messages('tts.chunk');
      assert.equal(chunks.length, expected);
      chunks.forEach((c, i) => {
        assert.equal(c.seq, i);
        assert.equal(c.last, i === expected - 1);
      });
    } finally {
      ws.close();
    }
  });

  test('tts.stop cancels the sentences that were not sent yet', async () => {
    const text = 'One sentence. Two sentence. Three sentence. Four sentence.';
    const ws = new FakeWs();
    voice.attach(ws);
    ws.onSend = (m) => {
      if (m.type === 'tts.chunk' && m.seq === 0) ws.text({ type: 'tts.stop' });
    };
    try {
      await voice.speak(text, 'e-stop');
      assert.equal(ws.messages('tts.chunk').length, 1);
    } finally {
      ws.onSend = null;
      ws.close();
    }
  });

  test('pm.entry replies are read out; quiet, the owner and off-setting entries are not', async () => {
    const ws = new FakeWs();
    voice.attach(ws);
    try {
      bus.emit('pm.entry', { id: 'e-pm', role: 'pm', text: 'Done. Two tests pass.' });
      await waitFor(
        () => ws.messages('tts.chunk').some((m) => m.entryId === 'e-pm' && m.last),
        60000,
        'reply speech',
      );
      bus.emit('pm.entry', { id: 'e-quiet', role: 'pm', text: '[quiet] shh', quiet: true });
      bus.emit('pm.entry', { id: 'e-owner', role: 'owner', text: 'hello' });
      settings.voice.speak = false;
      bus.emit('pm.entry', { id: 'e-off', role: 'pm', text: 'Not spoken.' });
      settings.voice.speak = true;
      await new Promise((r) => setTimeout(r, 300));
      const ids = new Set(ws.messages('tts.chunk').map((m) => m.entryId));
      assert.deepEqual([...ids], ['e-pm']);
    } finally {
      ws.close();
    }
  });

  test('a picture the PM showed is not spoken: its caption stays on screen, and the next reply is still spoken', async () => {
    const ws = new FakeWs();
    voice.attach(ws);
    try {
      bus.emit('pm.entry', { id: 'e-shown', role: 'pm', text: 'The login form', images: [{ id: 'img-000000000000', type: 'image/png' }], shown: true });
      bus.emit('pm.entry', { id: 'e-shown-bare', role: 'pm', text: 'Caption only', shown: true });
      bus.emit('pm.entry', { id: 'e-after', role: 'pm', text: 'Here is what it shows.' });
      await waitFor(
        () => ws.messages('tts.chunk').some((m) => m.entryId === 'e-after' && m.last),
        60000,
        'speech after the picture',
      );
      const ids = new Set(ws.messages('tts.chunk').map((m) => m.entryId));
      assert.deepEqual([...ids], ['e-after']);
    } finally {
      ws.close();
    }
  });

  /**
   * Wait a moment so that anything still queued has time to be sent.
   */
  const settle = () => new Promise((r) => setTimeout(r, 400));

  test('streamed reply: the first sentences are spoken before the entry, and the entry speaks only the rest', async () => {
    const ws = new FakeWs();
    voice.attach(ws);
    try {
      const turn = 'turn-stream-1';
      bus.emit('pm.partial', { turnId: turn, text: '' });
      bus.emit('pm.partial', { turnId: turn, text: 'Done. Two tests pass. ' });
      await waitFor(
        () => ws.messages('tts.chunk').filter((m) => m.entryId === turn).length === 2,
        60000,
        'two streamed sentences',
      );
      bus.emit('pm.partial', { turnId: turn, text: 'Done. Two tests pass. Still working on the rest.' });
      bus.emit('pm.partial', { turnId: turn, text: '' });
      bus.emit('pm.entry', { id: 'e-rest', role: 'pm', text: 'Done. Two tests pass. Still working on the rest.' });
      await waitFor(
        () => ws.messages('tts.chunk').some((m) => m.entryId === 'e-rest' && m.last),
        60000,
        'the rest of the reply',
      );
      await settle();
      assert.equal(ws.messages('tts.chunk').filter((m) => m.entryId === turn).length, 2);
      assert.equal(ws.messages('tts.chunk').filter((m) => m.entryId === 'e-rest').length, 1, 'only the rest is spoken');
    } finally {
      ws.close();
    }
  });

  test('streamed text that does not match the entry: nothing more is spoken', async () => {
    const ws = new FakeWs();
    voice.attach(ws);
    try {
      const turn = 'turn-mismatch';
      bus.emit('pm.partial', { turnId: turn, text: 'Alpha is fine. ' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === turn), 60000, 'streamed sentence');
      bus.emit('pm.partial', { turnId: turn, text: '' });
      bus.emit('pm.entry', { id: 'e-mismatch', role: 'pm', text: 'Gamma is different. Beta is here.' });
      await settle();
      assert.equal(ws.messages('tts.chunk').filter((m) => m.entryId === 'e-mismatch').length, 0);
    } finally {
      ws.close();
    }
  });

  test('a quiet reply is never spoken, even while it streams', async () => {
    const ws = new FakeWs();
    voice.attach(ws);
    try {
      const turn = 'turn-quiet';
      bus.emit('pm.partial', { turnId: turn, text: '[quiet] Shh. Still here. ' });
      bus.emit('pm.partial', { turnId: turn, text: '' });
      bus.emit('pm.entry', { id: 'e-q2', role: 'pm', text: 'Shh. Still here.', quiet: true });
      await settle();
      assert.equal(ws.messages('tts.chunk').length, 0);
    } finally {
      ws.close();
    }
  });

  test('tts.stop cancels the rest of a streaming reply, including its entry', async () => {
    const ws = new FakeWs();
    voice.attach(ws);
    const turn = 'turn-cancel';
    let stopped = false;
    ws.onSend = (m) => {
      if (m.type === 'tts.chunk' && m.entryId === turn && !stopped) {
        stopped = true;
        ws.text({ type: 'tts.stop' });
      }
    };
    try {
      bus.emit('pm.partial', { turnId: turn, text: 'One piece here. Two piece here. ' });
      await waitFor(() => stopped, 60000, 'first streamed sentence');
      bus.emit('pm.partial', { turnId: turn, text: 'One piece here. Two piece here. Three piece here. ' });
      bus.emit('pm.partial', { turnId: turn, text: '' });
      bus.emit('pm.entry', { id: 'e-cancel', role: 'pm', text: 'One piece here. Two piece here. Three piece here.' });
      await settle();
      await settle();
      assert.equal(ws.messages('tts.chunk').filter((m) => m.entryId === turn).length, 1, 'only the sentence sent before the stop');
      assert.equal(ws.messages('tts.chunk').filter((m) => m.entryId === 'e-cancel').length, 0);
    } finally {
      ws.onSend = null;
      ws.close();
    }
  });

  test('a code block that is still open is not spoken until it closes, and is spoken as one line', async () => {
    const ws = new FakeWs();
    voice.attach(ws);
    try {
      const turn = 'turn-fence';
      bus.emit('pm.partial', { turnId: turn, text: 'Here is the code:\n```js\nconst a = 1. b. c' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === turn), 60000, 'first line');
      await settle();
      assert.equal(ws.messages('tts.chunk').filter((m) => m.entryId === turn).length, 1, 'open fence is not cut');
      bus.emit('pm.partial', { turnId: turn, text: 'Here is the code:\n```js\nconst a = 1. b. c\n```\nAll done. ' });
      await waitFor(() => ws.messages('tts.chunk').filter((m) => m.entryId === turn).length === 3, 60000, 'the code and the last line');
      bus.emit('pm.partial', { turnId: turn, text: '' });
      bus.emit('pm.entry', {
        id: 'e-fence',
        role: 'pm',
        text: 'Here is the code:\n```js\nconst a = 1. b. c\n```\nAll done.',
      });
      await settle();
      assert.equal(ws.messages('tts.chunk').filter((m) => m.entryId === 'e-fence').length, 0, 'nothing left to speak');
    } finally {
      ws.close();
    }
  });

  /**
   * Push-to-talk: press, send the frames, release, wait for the answer.
   * @param {FakeWs} ws
   * @param {Float32Array} samples - audio to feed
   * @returns {Promise<{transcript: object, ms: number}>}
   */
  async function pushToTalk(ws, samples) {
    const before = ws.messages('transcript').length;
    ws.text({ type: 'ptt.start' });
    feed(ws, samples);
    const t0 = Date.now();
    ws.text({ type: 'ptt.end' });
    await waitFor(() => ws.messages('transcript').length > before, 60000, 'transcript');
    const ms = Date.now() - t0;
    const all = ws.messages('transcript');
    return { transcript: all[all.length - 1], ms };
  }

  test('push-to-talk: speech comes back as text, reaches the PM as voice, and is broadcast', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const ws = new FakeWs();
    voice.attach(ws);
    const heard = [];
    const onHeard = (e) => heard.push(e);
    bus.on('voice.transcript', onHeard);
    pm.sent.length = 0;
    try {
      const { transcript, ms } = await pushToTalk(ws, audio);
      console.log(`# timing: ASR for ${(audio.length / RATE).toFixed(1)} s of speech ${ms} ms`);
      assert.equal(transcript.final, true);
      const low = transcript.text.toLowerCase();
      assert.ok(low.includes('agents'), 'transcript: ' + transcript.text);
      assert.ok(low.includes('login'), 'transcript: ' + transcript.text);
      assert.equal(pm.sent.length, 1);
      assert.equal(pm.sent[0].source, 'voice');
      assert.equal(pm.sent[0].text, transcript.text);
      assert.equal(heard.length, 1);
      assert.equal(heard[0].text, transcript.text);
      assert.ok(ws.messages('voice.state').some((m) => m.listening === true), 'listening state sent');
    } finally {
      bus.off('voice.transcript', onHeard);
      ws.close();
    }
  });

  test('push-to-talk carries the tab the owner had open to the PM as the view (5th argument); the press keeps it when the release has none', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const doc = { kind: 'doc', label: 'X' };
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    try {
      // The view comes with the press and with the release: the release's view is the one sent.
      ws.text({ type: 'ptt.start', view: doc });
      feed(ws, audio);
      ws.text({ type: 'ptt.end', view: doc });
      await waitFor(() => ws.messages('transcript').length >= 1, 60000, 'push-to-talk transcript');
      assert.equal(pm.sent.length, 1);
      assert.deepEqual(pm.sent[0].view, doc);
      assert.equal(pm.sent[0].source, 'voice');
      assert.ok(pm.sent[0].text.toLowerCase().includes('login'), 'transcript: ' + pm.sent[0].text);
      // The release has no view: the one from the press is used.
      pm.sent.length = 0;
      const agent = { kind: 'agent', label: 'anvil-1', device: 'phone' };
      ws.text({ type: 'ptt.start', view: agent });
      feed(ws, audio);
      ws.text({ type: 'ptt.end' });
      await waitFor(() => ws.messages('transcript').length >= 2, 60000, 'second push-to-talk transcript');
      assert.equal(pm.sent.length, 1);
      assert.deepEqual(pm.sent[0].view, agent);
      // A press with no view at all sends null, as before.
      pm.sent.length = 0;
      await pushToTalk(ws, audio);
      assert.equal(pm.sent.length, 1);
      assert.equal(pm.sent[0].view, null);
    } finally {
      ws.close();
    }
  });

  test('push-to-talk wins: a press during a multi-sentence reply stops it and its audio is transcribed', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const reply = 'First sentence here. Second one is a little longer. Third one goes next. Fourth ends it.';
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    let pressed = false;
    // Press the button as soon as the first sentence has been sent.
    ws.onSend = (m) => {
      if (m.type === 'tts.chunk' && m.seq === 0 && !pressed) {
        pressed = true;
        ws.text({ type: 'ptt.start' });
        feed(ws, audio);
        ws.text({ type: 'ptt.end' });
      }
    };
    try {
      await voice.speak(reply, 'e-cut');
      assert.equal(ws.messages('tts.chunk').length, 1, 'chunks sent after the press');
      await waitFor(() => ws.messages('transcript').length >= 1, 60000, 'push-to-talk transcript');
      const low = ws.messages('transcript')[0].text.toLowerCase();
      assert.ok(low.includes('agents') && low.includes('login'), 'transcript: ' + low);
      assert.equal(pm.sent.length, 1);
      assert.equal(pm.sent[0].source, 'voice');
    } finally {
      ws.onSend = null;
      ws.close();
    }
  });

  test('push-to-talk is accepted while this socket says speech is playing', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    try {
      ws.text({ type: 'tts.playing', on: true });
      const { transcript } = await pushToTalk(ws, audio);
      assert.ok(transcript.text.toLowerCase().includes('login'), 'transcript: ' + transcript.text);
      assert.equal(pm.sent.length, 1);
    } finally {
      ws.close();
    }
  });

  test('autoSend off: the transcript comes back but the PM gets nothing', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const ws = new FakeWs();
    voice.attach(ws);
    settings.voice.autoSend = false;
    pm.sent.length = 0;
    try {
      const { transcript } = await pushToTalk(ws, audio);
      assert.ok(transcript.text.toLowerCase().includes('login'), 'transcript: ' + transcript.text);
      assert.equal(pm.sent.length, 0);
    } finally {
      settings.voice.autoSend = true;
      ws.close();
    }
  });

  test('a press under 0.3 s is ignored: empty answer, no PM message, no broadcast', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    let broadcasts = 0;
    const count = () => (broadcasts += 1);
    bus.on('voice.transcript', count);
    try {
      const { transcript } = await pushToTalk(ws, audio.subarray(0, Math.round(0.1 * RATE)));
      assert.equal(transcript.text, '');
      assert.equal(pm.sent.length, 0);
      assert.equal(broadcasts, 0);
    } finally {
      bus.off('voice.transcript', count);
      ws.close();
    }
  });

  test('push-to-talk cancel: the partial audio is dropped, no transcript or error, and listening ends', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    try {
      ws.text({ type: 'ptt.start' });
      feed(ws, audio);
      ws.text({ type: 'ptt.cancel' });
      // Nothing is decoded, so no transcript can arrive; wait a little to be sure.
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(ws.messages('transcript').length, 0, 'transcript after a cancel');
      assert.equal(ws.messages('error').length, 0, 'error after a cancel');
      assert.equal(pm.sent.length, 0);
      const states = ws.messages('voice.state');
      assert.equal(states[states.length - 1].listening, false);
    } finally {
      ws.close();
    }
  });

  test('push-to-talk cancel, then release: the released press is not transcribed', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    try {
      ws.text({ type: 'ptt.start' });
      feed(ws, audio);
      ws.text({ type: 'ptt.cancel' });
      ws.text({ type: 'ptt.end' });
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(ws.messages('transcript').length, 0, 'the server decoded after a cancel');
      assert.equal(ws.messages('error').length, 0, 'error after a cancel');
      assert.equal(pm.sent.length, 0);
    } finally {
      ws.close();
    }
  });

  test('push-to-talk cancel with no press in progress is harmless: the next push-to-talk still works', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    try {
      ws.text({ type: 'ptt.cancel' });
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(ws.messages('transcript').length, 0, 'transcript after a cancel');
      assert.equal(ws.messages('error').length, 0, 'error after a cancel');
      const { transcript } = await pushToTalk(ws, audio);
      assert.ok(transcript.text.toLowerCase().includes('login'), 'transcript: ' + transcript.text);
      assert.equal(pm.sent.length, 1);
    } finally {
      ws.close();
    }
  });

  test('filler-only or empty speech is not sent to the PM', async () => {
    const audio = await synthesize16k(voice, 'Um. Uh. Hmm.');
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    try {
      const { transcript } = await pushToTalk(ws, audio);
      assert.ok(speech.isFillerOnly(transcript.text), 'not filler: ' + transcript.text);
      assert.equal(pm.sent.length, 0);
    } finally {
      ws.close();
    }
  });

  test('half-duplex: audio is ignored while speech is playing', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    try {
      ws.text({ type: 'tts.playing', on: true });
      ws.text({ type: 'handsfree', on: true });
      feed(ws, joinAudio([silence(1), audio, silence(1.5)]));
      await new Promise((r) => setTimeout(r, 4000));
      assert.equal(ws.messages('transcript').length, 0, 'heard speech while playing');
      assert.equal(pm.sent.length, 0);

      // Same audio after playback ends must be heard: the test above is not just a dead microphone.
      ws.text({ type: 'tts.playing', on: false });
      feed(ws, joinAudio([silence(1), audio, silence(1.5)]));
      await waitFor(() => ws.messages('transcript').length >= 1, 60000, 'hands-free transcript');
      assert.equal(pm.sent.length, 1);
    } finally {
      ws.text({ type: 'handsfree', on: false });
      ws.close();
    }
  });

  test('hands-free: 1 s silence, speech, 1.5 s silence gives exactly one transcript', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    try {
      ws.text({ type: 'handsfree', on: true });
      const t0 = Date.now();
      feed(ws, joinAudio([silence(1), audio, silence(1.5)]));
      await waitFor(() => ws.messages('transcript').length >= 1, 60000, 'hands-free transcript');
      console.log(`# timing: hands-free utterance answered ${Date.now() - t0} ms after the frames were sent`);
      await new Promise((r) => setTimeout(r, 2000));
      const got = ws.messages('transcript');
      assert.equal(got.length, 1, 'transcripts: ' + got.map((m) => m.text).join(' | '));
      const low = got[0].text.toLowerCase();
      assert.ok(low.includes('agents') && low.includes('login'), 'transcript: ' + got[0].text);
      assert.equal(pm.sent.length, 1);
      assert.equal(pm.sent[0].source, 'voice');
    } finally {
      ws.text({ type: 'handsfree', on: false });
      ws.close();
    }
  });

  test('hands-free: two pages, the one the owner used keeps listening after another page turns hands-free on', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const a = new FakeWs();
    const b = new FakeWs();
    voice.attach(a, { client: 'page-a' });
    voice.attach(b, { client: 'page-b' });
    pm.sent.length = 0;
    try {
      a.text({ type: 'active' });
      a.text({ type: 'handsfree', on: true });
      b.text({ type: 'handsfree', on: true });
      // Page B is not the one feeding the VAD, so its audio is dropped and page A hears the speech.
      feed(b, silence(3));
      feed(a, joinAudio([silence(1), audio, silence(1.5)]));
      await waitFor(() => a.messages('transcript').length >= 1, 60000, 'hands-free transcript on the page Sam used');
      await pause(2000);
      const got = a.messages('transcript');
      assert.equal(got.length, 1, 'transcripts: ' + got.map((m) => m.text).join(' | '));
      const low = got[0].text.toLowerCase();
      assert.ok(low.includes('agents') && low.includes('login'), 'transcript: ' + got[0].text);
      assert.equal(b.messages('transcript').length, 0, 'the other page got a transcript');
      assert.equal(pm.sent.length, 1);
      assert.equal(pm.sent[0].source, 'voice');
      assert.equal(pm.sent[0].text, got[0].text);
      assert.equal(a.messages('voice.state').at(-1).listening, true);
      assert.equal(b.messages('voice.state').at(-1).listening, false);
    } finally {
      a.text({ type: 'handsfree', on: false });
      b.text({ type: 'handsfree', on: false });
      a.close();
      b.close();
    }
  });

  test('hands-free follows the page the owner uses: the page touched last hears the speech', async () => {
    const audio = await synthesize16k(voice, SENTENCE);
    const a = new FakeWs();
    const b = new FakeWs();
    voice.attach(a, { client: 'page-a' });
    voice.attach(b, { client: 'page-b' });
    pm.sent.length = 0;
    try {
      a.text({ type: 'active' });
      a.text({ type: 'handsfree', on: true });
      b.text({ type: 'handsfree', on: true });
      b.text({ type: 'active' });
      feed(a, joinAudio([silence(1), audio, silence(1.5)]));
      feed(b, joinAudio([silence(1), audio, silence(1.5)]));
      await waitFor(() => b.messages('transcript').length >= 1, 60000, 'hands-free transcript on the page Sam used');
      await pause(2000);
      assert.equal(b.messages('transcript').length, 1, 'transcripts on B: ' + b.messages('transcript').length);
      assert.equal(a.messages('transcript').length, 0, 'the page Sam left heard speech');
      assert.equal(pm.sent.length, 1);
      assert.equal(pm.sent[0].source, 'voice');
      assert.equal(a.messages('voice.state').at(-1).listening, false);
      assert.equal(b.messages('voice.state').at(-1).listening, true);
    } finally {
      a.text({ type: 'handsfree', on: false });
      b.text({ type: 'handsfree', on: false });
      a.close();
      b.close();
    }
  });

  test('driving mode waits longer before ending a sentence: a 1.1 s pause stays inside one sentence', async () => {
    // synthesize16k adds half a second of silence on each side. Here the 1.1 s pause must be
    // the only silence between the two sentences.
    const bare = (a) => a.subarray(RATE / 2, a.length - RATE / 2);
    const s1 = bare(await synthesize16k(voice, 'Open the login page.'));
    const s2 = bare(await synthesize16k(voice, 'Then check the build log.'));
    const audio = joinAudio([silence(1), s1, silence(1.1), s2, silence(2)]);
    const prevPm = settings.pm;
    const ws = new FakeWs();
    voice.attach(ws);
    pm.sent.length = 0;
    try {
      // Driving off: the VAD ends a sentence after 0.8 s of silence, so the 1.1 s pause makes two sentences.
      ws.text({ type: 'handsfree', on: true });
      feed(ws, audio);
      await waitFor(() => ws.messages('transcript').length >= 2, 60000, 'two transcripts');
      await pause(2000);
      const first = ws.messages('transcript');
      assert.equal(first.length, 2, 'transcripts: ' + first.map((m) => m.text).join(' | '));
      ws.text({ type: 'handsfree', on: false });

      // Driving on: the VAD waits 1.4 s, so the same pause stays inside one sentence.
      settings.pm = { ...(settings.pm || {}), driving: true };
      bus.emit('settings', settings);
      const base = ws.messages('transcript').length;
      ws.text({ type: 'handsfree', on: true });
      feed(ws, audio);
      await waitFor(() => ws.messages('transcript').length > base, 60000, 'driving transcript');
      await pause(2000);
      const got = ws.messages('transcript').slice(base);
      assert.equal(got.length, 1, 'driving transcripts: ' + got.map((m) => m.text).join(' | '));
      const low = got[0].text.toLowerCase();
      assert.ok(low.includes('login') && low.includes('build'), 'transcript: ' + got[0].text);
    } finally {
      settings.pm = prevPm;
      bus.emit('settings', settings);
      ws.text({ type: 'handsfree', on: false });
      ws.close();
    }
  });
});

describe('Pocket TTS device rules (no GPU, no Python touched)', () => {
  const GPU = TEST_CARD;
  const PY = '/opt/anvil-models/pocket-tts/venv/bin/python';
  const SCRIPT = path.join(__dirname, '..', 'server', 'voice-tts.py');
  const HF = '/opt/anvil-models/pocket-tts/hf';

  test('ANVIL_TTS is pocket (default) or kokoro; anything else is pocket', () => {
    assert.equal(vdev.ttsEngine({}), 'pocket');
    assert.equal(vdev.ttsEngine({ ANVIL_TTS: 'kokoro' }), 'kokoro');
    assert.equal(vdev.ttsEngine({ ANVIL_TTS: ' KOKORO ' }), 'kokoro');
    assert.equal(vdev.ttsEngine({ ANVIL_TTS: 'chatterbox' }), 'pocket');
  });

  test('the retry waits: the base times 1, 2, 4, then 6; the busy poll is at most 30 s; the base comes from ANVIL_VOICE_RETRY_MS', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 9].map((f) => vdev.retryWaitMs(30, f)), [30, 30, 60, 120, 180, 180]);
    assert.equal(vdev.busyWaitMs(300000), 30000);
    assert.equal(vdev.busyWaitMs(20), 20);
    assert.equal(vdev.retryBaseMs({ ANVIL_VOICE_RETRY_MS: '20' }), 20);
    assert.equal(vdev.retryBaseMs({}), 300000);
  });

  test('the CUDA Pocket process: pinned card, PCI order, a memory cap, nice, and the offline cache', { skip: process.platform === 'win32' && 'Requires Linux model files or a Linux Python process' }, () => {
    const plan = vdev.ttsPlan({ device: 'cuda', env: { PATH: '/usr/bin' }, uuid: GPU, python: PY, script: SCRIPT });
    assert.equal(plan.cmd, 'systemd-run');
    assert.ok(plan.args.includes('MemoryMax=4G'));
    assert.ok(plan.args.includes(`--setenv=CUDA_VISIBLE_DEVICES=${GPU}`));
    assert.ok(plan.args.includes('--setenv=CUDA_DEVICE_ORDER=PCI_BUS_ID'));
    assert.deepEqual(plan.args.slice(plan.args.indexOf('nice')), ['nice', '-n', '5', PY, '-I', SCRIPT, '--device', 'cuda', '--voice', 'alba']);
    assert.equal(plan.env.CUDA_VISIBLE_DEVICES, GPU);
    assert.equal(plan.env.CUDA_DEVICE_ORDER, 'PCI_BUS_ID');
    assert.equal(plan.env.HF_HOME, HF);
    assert.equal(plan.env.HF_HUB_OFFLINE, '1');
    assert.equal(plan.env.PYTHONUNBUFFERED, '1');
    assert.equal(plan.systemd, true);
  });

  test('the CPU Pocket process: nice, six threads, and no view of the card; without systemd the CUDA one is plain', { skip: process.platform === 'win32' && 'Requires Linux model files or a Linux Python process' }, () => {
    const cpu = vdev.ttsPlan({ device: 'cpu', env: {}, python: PY, script: SCRIPT });
    assert.equal(cpu.cmd, 'nice');
    assert.deepEqual(cpu.args, ['-n', '5', PY, '-I', SCRIPT, '--device', 'cpu', '--voice', 'alba', '--threads', '6']);
    assert.equal(cpu.env.CUDA_VISIBLE_DEVICES, '');
    assert.equal(cpu.env.HF_HOME, HF);
    assert.equal(cpu.systemd, false);
    const plain = vdev.ttsPlan({ device: 'cuda', env: {}, uuid: GPU, python: PY, script: SCRIPT, systemd: false });
    assert.equal(plain.cmd, PY);
    assert.deepEqual(plain.args, ['-I', SCRIPT, '--device', 'cuda', '--voice', 'alba']);
    assert.equal(plain.env.CUDA_VISIBLE_DEVICES, GPU);
  });

  test('Pocket counts as ready only when the Python, the script and the model folder all exist', { skip: process.platform === 'win32' && 'Requires Linux model files or a Linux Python process' }, () => {
    assert.equal(vdev.ttsReady({ exists: () => true }), true);
    assert.equal(vdev.ttsReady({ exists: () => false }), false);
    assert.equal(vdev.ttsReady({ exists: (p) => p !== HF }), false, 'the model folder is needed');
    assert.equal(vdev.ttsReady({ exists: (p) => p !== PY }), false, 'the Python is needed');
    assert.equal(vdev.ttsReady({ exists: (p) => p !== SCRIPT }), false, 'the script is needed');
  });
});

describe('voice child process and device restarts (no GPU touched)', { concurrency: false }, () => {
  const FAKE = path.join(__dirname, 'fake-voice-child.js');
  const GPU = TEST_CARD;
  // voice.create reads the card from ANVIL_VOICE_GPU, so the tests set it for their run.
  let savedGpu;
  before(() => {
    savedGpu = process.env.ANVIL_VOICE_GPU;
    process.env.ANVIL_VOICE_GPU = GPU;
  });
  after(() => {
    if (savedGpu === undefined) delete process.env.ANVIL_VOICE_GPU;
    else process.env.ANVIL_VOICE_GPU = savedGpu;
  });

  /**
   * Wait for a number of milliseconds.
   * @param {number} ms
   */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * A test context for voice.create(): logs go to an array.
   * @param {string[]} logs - receives every log line
   * @returns {object}
   */
  function ctxFor(logs) {
    return {
      bus: new EventEmitter(),
      settings: { get: () => ({ voice: { speak: true, speaker: 0, speed: 1.05 } }) },
      pm: { send() {} },
      config: { modelsDir: MODELS, voiceEnabled: true },
      log: (m) => logs.push(m),
    };
  }

  test('the child exits by itself when its channel closes', async () => {
    const c = voiceMod.openClient({
      plan: { cmd: process.execPath, args: [FAKE], env: { ...process.env, FAKE_VOICE_MODE: 'stay' }, systemd: false },
      device: 'cpu',
    });
    await sleep(300);
    const exited = new Promise((res) => c.child.once('exit', res));
    c.child.disconnect();
    const outcome = await Promise.race([exited.then(() => 'exited'), sleep(5000).then(() => 'alive')]);
    assert.equal(outcome, 'exited');
  });

  // Windows has no local models. Exercise the same IPC fallback with the silent stand-in there.
  const fallback = () => process.platform === 'win32'
    ? { cmd: process.execPath, args: [FAKE], env: { ...process.env, FAKE_VOICE_MODE: 'stay' }, systemd: false }
    : { cmd: process.execPath, args: [WORKER_FILE], env: process.env, systemd: false };

  test('a CUDA child that dies is replaced by a CPU child (simulated on Windows)', async () => {
    const prev = process.env.ANVIL_VOICE_DEVICE;
    process.env.ANVIL_VOICE_DEVICE = 'auto';
    const logs = [];
    const ctx = ctxFor(logs);
    const hooks = {
      libsReady: true,
      systemd: false,
      runSmi: async () => `${GPU}, 1000, 24576\n`,
      plan: (dev) =>
        dev === 'cuda'
          ? { cmd: process.execPath, args: [FAKE], env: { ...process.env, FAKE_VOICE_MODE: 'die' }, systemd: false }
          : fallback(),
    };
    const v = voiceMod.create(ctx, hooks);
    const ws = new FakeWs();
    try {
      await waitFor(() => v.status().device === 'cuda' && v.status().ready, 30000, 'the fake CUDA child to load');
      v.attach(ws);
      await v.speak('This request kills the child.', 'e-die');
      await waitFor(() => v.status().device === 'cpu' && v.status().ready, 180000, 'the CPU child to load');
      assert.ok(logs.some((m) => /restarting on the CPU/.test(m)), 'restart logged: ' + logs.join(' | '));
      await v.speak('Now the CPU speaks.', 'e-cpu');
      assert.ok(ws.messages('tts.chunk').some((m) => m.entryId === 'e-cpu'), 'speech after the restart');
    } finally {
      process.env.ANVIL_VOICE_DEVICE = prev === undefined ? '' : prev;
      ws.close();
      await v.close();
    }
  });

  test('a card over the guard limit moves voice from the CUDA child to the CPU', async () => {
    const prev = process.env.ANVIL_VOICE_DEVICE;
    process.env.ANVIL_VOICE_DEVICE = 'auto';
    const logs = [];
    // The guard starts when the process spawns. Keep the card free until the child actually reports ready.
    let overloaded = false;
    const hooks = {
      libsReady: true,
      systemd: false,
      guardMs: 50,
      runSmi: async () => {
        return !overloaded ? `${GPU}, 1000, 24576\n` : `${GPU}, 24000, 24576\n`;
      },
      plan: (dev) =>
        dev === 'cuda'
          ? { cmd: process.execPath, args: [FAKE], env: { ...process.env, FAKE_VOICE_MODE: 'stay' }, systemd: false }
          : fallback(),
    };
    const v = voiceMod.create(ctxFor(logs), hooks);
    try {
      await waitFor(() => v.status().device === 'cuda' && v.status().ready, 30000, 'the fake CUDA child to load');
      overloaded = true;
      await waitFor(() => v.status().device === 'cpu' && v.status().ready, 180000, 'voice to move to the CPU');
      assert.ok(logs.some((m) => /over the desktop limit/.test(m)), 'guard logged: ' + logs.join(' | '));
    } finally {
      process.env.ANVIL_VOICE_DEVICE = prev === undefined ? '' : prev;
      await v.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Spoken replies go to one device, and the GPU retry (fake children: no models, no GPU)
// ---------------------------------------------------------------------------

describe('spoken replies go to one device (fake child, no GPU touched)', { concurrency: false }, () => {
  const FAKE_CHILD = path.join(__dirname, 'fake-voice-child.js');

  /**
   * A launch plan that runs the fake child in a mode (stay, die, failinit, hanginit).
   * @param {string} mode - FAKE_VOICE_MODE for the child
   * @returns {object} plan for openClient()
   */
  function fakePlan(mode) {
    return { cmd: process.execPath, args: [FAKE_CHILD], env: { ...process.env, FAKE_VOICE_MODE: mode }, systemd: false };
  }

  /**
   * A voice context whose speech is on, with logs and a bus the test drives.
   * @param {string[]} logs - receives every log line
   * @param {EventEmitter} bus
   * @returns {object}
   */
  function fakeCtx(logs, bus) {
    return {
      bus,
      settings: { get: () => ({ voice: { speak: true, speaker: 0, speed: 1.05, autoSend: true } }) },
      pm: { send() { return Promise.resolve(); } },
      config: { modelsDir: MODELS, voiceEnabled: true },
      log: (m) => logs.push(m),
    };
  }

  /**
   * Wait for the fake CPU child to answer init.
   * @param {object} v - voice instance
   */
  async function ready(v) {
    await waitFor(() => v.status().ready, 30000, 'the fake child to answer init');
  }

  test('a reply goes to the socket of the page that sent the message, and to no other', async () => {
    const bus = new EventEmitter();
    const logs = [];
    const v = voiceMod.create(fakeCtx(logs, bus), { libsReady: false, plan: () => fakePlan('stay') });
    const a = new FakeWs();
    const b = new FakeWs();
    v.attach(a, { client: 'page-a' });
    v.attach(b, { client: 'page-b' });
    try {
      await ready(v);
      v.noteActive('page-a');
      bus.emit('pm.entry', { id: 'e-a', role: 'pm', text: 'One. Two. Three.' });
      await waitFor(() => a.messages('tts.chunk').some((m) => m.last), 15000, 'the reply on the sender');
      assert.equal(a.messages('tts.chunk').length, 3);
      assert.equal(b.messages('tts.chunk').length, 0, 'the other page must not speak');
      assert.ok(logs.some((m) => m === 'voice: reply spoken on 1 of 2 devices'), logs.join(' | '));
    } finally {
      a.close();
      b.close();
      await v.close();
    }
  });

  test('an agent event reply (no message sent) goes to the most recently active socket', async () => {
    const bus = new EventEmitter();
    const v = voiceMod.create(fakeCtx([], bus), { libsReady: false, plan: () => fakePlan('stay') });
    const a = new FakeWs();
    const b = new FakeWs();
    v.attach(a, { client: 'page-a' });
    v.attach(b, { client: 'page-b' });
    try {
      await ready(v);
      v.noteActive('page-a');
      bus.emit('pm.entry', { id: 'e-typed', role: 'pm', text: 'Answer to a message.' });
      await waitFor(() => a.messages('tts.chunk').some((m) => m.entryId === 'e-typed'), 15000, 'the typed reply');
      b.text({ type: 'active' });
      bus.emit('pm.entry', { id: 'e-agent', role: 'pm', text: 'An agent finished.' });
      await waitFor(() => b.messages('tts.chunk').some((m) => m.entryId === 'e-agent'), 15000, 'the agent event reply');
      assert.equal(a.messages('tts.chunk').filter((m) => m.entryId === 'e-agent').length, 0);
    } finally {
      a.close();
      b.close();
      await v.close();
    }
  });

  test('the target closes mid-reply: the rest of the reply goes to the next socket', async () => {
    const bus = new EventEmitter();
    const v = voiceMod.create(fakeCtx([], bus), { libsReady: false, plan: () => fakePlan('stay') });
    const a = new FakeWs();
    const b = new FakeWs();
    v.attach(a, { client: 'page-a' });
    v.attach(b, { client: 'page-b' });
    a.onSend = (m) => {
      if (m.type === 'tts.chunk' && m.seq === 0) a.close();
    };
    try {
      await ready(v);
      v.noteActive('page-a');
      bus.emit('pm.entry', { id: 'e-close', role: 'pm', text: 'One. Two. Three.' });
      await waitFor(() => b.messages('tts.chunk').some((m) => m.last), 15000, 'the rest on the other socket');
      assert.equal(a.messages('tts.chunk').length, 1, 'only the chunk sent before the close');
      assert.deepEqual(b.messages('tts.chunk').map((m) => m.seq), [1, 2]);
    } finally {
      a.onSend = null;
      a.close();
      b.close();
      await v.close();
    }
  });

  test('a socket with no client id is still served when it is the only one', async () => {
    const bus = new EventEmitter();
    const v = voiceMod.create(fakeCtx([], bus), { libsReady: false, plan: () => fakePlan('stay') });
    const old = new FakeWs();
    v.attach(old);
    try {
      await ready(v);
      bus.emit('pm.entry', { id: 'e-old', role: 'pm', text: 'Old page. Still speaks.' });
      await waitFor(() => old.messages('tts.chunk').some((m) => m.last), 15000, 'speech on the old page');
      assert.equal(old.messages('tts.chunk').length, 2);
    } finally {
      old.close();
      await v.close();
    }
  });

  test('tts.stop from the other socket still stops the reply', async () => {
    const bus = new EventEmitter();
    const v = voiceMod.create(fakeCtx([], bus), { libsReady: false, plan: () => fakePlan('stay') });
    const a = new FakeWs();
    const b = new FakeWs();
    v.attach(a, { client: 'page-a' });
    v.attach(b, { client: 'page-b' });
    a.onSend = (m) => {
      if (m.type === 'tts.chunk' && m.seq === 0) b.text({ type: 'tts.stop' });
    };
    try {
      await ready(v);
      v.noteActive('page-a');
      bus.emit('pm.entry', { id: 'e-stop', role: 'pm', text: 'One. Two. Three. Four.' });
      await pause(700);
      assert.equal(a.messages('tts.chunk').length, 1, 'the rest was cancelled');
      assert.equal(b.messages('tts.chunk').length, 0);
    } finally {
      a.onSend = null;
      a.close();
      b.close();
      await v.close();
    }
  });

  test('a reconnected page: the newest open socket with its id gets the reply; unknown ids are ignored', async () => {
    const bus = new EventEmitter();
    const v = voiceMod.create(fakeCtx([], bus), { libsReady: false, plan: () => fakePlan('stay') });
    const older = new FakeWs();
    const newer = new FakeWs();
    v.attach(older, { client: 'page-r' });
    v.attach(newer, { client: 'page-r' });
    try {
      await ready(v);
      v.noteActive('nobody-here');
      v.noteActive('');
      v.noteActive('page-r');
      bus.emit('pm.entry', { id: 'e-r', role: 'pm', text: 'Reconnected. Speaks.' });
      await waitFor(() => newer.messages('tts.chunk').some((m) => m.last), 15000, 'reply on the newest socket');
      assert.equal(older.messages('tts.chunk').length, 0);
    } finally {
      older.close();
      newer.close();
      await v.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4b. Which replies are read aloud: the chat the owner is in, driving mode, the owner's own turns (fake child, no GPU touched)
// ---------------------------------------------------------------------------

describe('which replies are spoken (fake child, no GPU touched)', { concurrency: false }, () => {
  const FAKE_CHILD = path.join(__dirname, 'fake-voice-child.js');

  /**
   * A voice context with speech on. pm is the settings' pm object (driving, drivingVoice). view.key is the chat key the
   * presence module reports for the owner's view (a doc id, or null for the PM tab). With view null there is no presence module.
   * @param {string[]} logs - receives every log line
   * @param {EventEmitter} bus
   * @param {object} pm
   * @param {{key: string|null}|null} view
   * @returns {object}
   */
  function replyCtx(logs, bus, pm, view) {
    const ctx = {
      bus,
      settings: { get: () => ({ voice: { speak: true, speaker: 0, speed: 1.05, autoSend: true }, pm }) },
      pm: { send() { return Promise.resolve(); } },
      config: { modelsDir: MODELS, voiceEnabled: true },
      log: (m) => logs.push(m),
    };
    if (view) ctx.presence = { chatKeyOfView: () => view.key };
    return ctx;
  }

  /**
   * Start voice on the fake child, with one audio socket for the page 'page-a'.
   * @returns {Promise<{v: object, ws: FakeWs, bus: EventEmitter, logs: string[]}>}
   */
  async function start(pm, view) {
    const bus = new EventEmitter();
    const logs = [];
    const v = voiceMod.create(replyCtx(logs, bus, pm, view), {
      libsReady: false,
      plan: () => ({ cmd: process.execPath, args: [FAKE_CHILD], env: { ...process.env, FAKE_VOICE_MODE: 'stay' }, systemd: false }),
    });
    const ws = new FakeWs();
    v.attach(ws, { client: 'page-a' });
    await waitFor(() => v.status().ready, 30000, 'the fake child to answer init');
    return { v, ws, bus, logs };
  }

  /** The entry ids that were sent speech for. */
  const spokenIds = (ws) => new Set(ws.messages('tts.chunk').map((m) => m.entryId));
  /** The log lines that say a reply was not spoken. */
  const notSpoken = (logs) => logs.filter((m) => m.startsWith('voice: not spoken'));

  test('a reply in another chat is not read aloud, and is logged once', async () => {
    const { v, ws, bus, logs } = await start({}, { key: 'doc-b' });
    try {
      bus.emit('pm.entry', { id: 'e-other', role: 'pm', docId: 'doc-a', text: 'Doc A answer.' });
      await pause(400);
      assert.equal(ws.messages('tts.chunk').length, 0);
      assert.deepEqual(notSpoken(logs), ['voice: not spoken (chat doc-a, Sam in doc-b)']);
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a reply in the chat the owner is in is read aloud', async () => {
    const { v, ws, bus } = await start({}, { key: 'doc-a' });
    try {
      bus.emit('pm.entry', { id: 'e-same', role: 'pm', docId: 'doc-a', text: 'Same chat.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-same' && m.last), 15000, 'the same-chat reply');
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a PM tab reply is read aloud while the owner is on the PM tab, and a doc reply is not', async () => {
    const { v, ws, bus, logs } = await start({}, { key: null });
    try {
      bus.emit('pm.entry', { id: 'e-pm-tab', role: 'pm', text: 'On the PM tab.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-pm-tab' && m.last), 15000, 'the PM tab reply');
      bus.emit('pm.entry', { id: 'e-doc', role: 'pm', docId: 'doc-a', text: 'From a doc.' });
      await pause(400);
      assert.deepEqual([...spokenIds(ws)], ['e-pm-tab']);
      assert.deepEqual(notSpoken(logs), ['voice: not spoken (chat doc-a, Sam in pm)']);
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a PM tab reply is not read aloud while the owner is in a doc chat, and says so in the log', async () => {
    const { v, ws, bus, logs } = await start({}, { key: 'doc-a' });
    try {
      bus.emit('pm.entry', { id: 'e-tab', role: 'pm', text: 'From the PM tab.' });
      await pause(400);
      assert.equal(ws.messages('tts.chunk').length, 0);
      assert.deepEqual(notSpoken(logs), ['voice: not spoken (chat pm, Sam in doc-a)']);
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('without a presence module the PM tab counts as the owner\'s chat', async () => {
    const { v, ws, bus } = await start({}, null);
    try {
      bus.emit('pm.entry', { id: 'e-none', role: 'pm', text: 'No presence here.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-none' && m.last), 15000, 'the reply');
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a reply the owner started himself is read aloud whatever chat he is in', async () => {
    const { v, ws, bus, logs } = await start({}, { key: 'doc-b' });
    try {
      v.noteActive('page-a');
      bus.emit('pm.entry', { id: 'e-own', role: 'pm', docId: 'doc-a', text: 'Answer to my message.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-own' && m.last), 15000, 'Sam\'s own reply');
      assert.deepEqual(notSpoken(logs), []);
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('driving mode speaks a reply in another chat (the main PM, by default)', async () => {
    const { v, ws, bus } = await start({ driving: true }, { key: 'doc-b' });
    try {
      bus.emit('pm.entry', { id: 'e-drive', role: 'pm', docId: 'doc-a', text: 'Driving, so spoken.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-drive' && m.last), 15000, 'the driving reply');
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('driving with drivingVoice main-only does not speak a project PM reply; drivingVoice all does', async () => {
    const pm = { driving: true, drivingVoice: 'main-only' };
    const { v, ws, bus, logs } = await start(pm, { key: null });
    try {
      bus.emit('pm.entry', { id: 'e-project', role: 'pm', pm: 'ppm:demo', text: 'The project PM speaks.' });
      await pause(400);
      assert.equal(ws.messages('tts.chunk').length, 0, 'main-only: no project PM speech');
      assert.deepEqual(notSpoken(logs), [], 'driving does not use the chat line');
      pm.drivingVoice = 'all';
      bus.emit('pm.entry', { id: 'e-project-all', role: 'pm', pm: 'ppm:demo', text: 'Now it speaks.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-project-all' && m.last), 15000, 'all PMs speak');
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('driving with main-only does not speak a project PM reply even in that PM\'s own chat', async () => {
    const { v, ws, bus, logs } = await start({ driving: true, drivingVoice: 'main-only' }, { key: 'ppm:demo' });
    try {
      bus.emit('pm.entry', { id: 'e-ppm-own', role: 'pm', pm: 'ppm:demo', text: 'Driving, own chat, still quiet.' });
      await pause(400);
      assert.equal(ws.messages('tts.chunk').length, 0);
      assert.deepEqual(notSpoken(logs), [], 'driving does not use the chat line');
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('not driving, a project PM reply in the project PM\'s own chat is read aloud', async () => {
    const { v, ws, bus, logs } = await start({ driving: false, drivingVoice: 'main-only' }, { key: 'ppm:demo' });
    try {
      bus.emit('pm.entry', { id: 'e-ppm-here', role: 'pm', pm: 'ppm:demo', text: 'Project PM, same chat.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-ppm-here' && m.last), 15000, 'the project PM reply');
      assert.deepEqual(notSpoken(logs), []);
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('not driving, a project PM reply for another chat is not read aloud, and is logged once', async () => {
    const { v, ws, bus, logs } = await start({}, { key: 'ppm:demo' });
    try {
      bus.emit('pm.entry', { id: 'e-ppm-other', role: 'pm', pm: 'ppm:other', text: 'Another project.' });
      await pause(400);
      assert.equal(ws.messages('tts.chunk').length, 0);
      assert.deepEqual(notSpoken(logs), ['voice: not spoken (chat ppm:other, Sam in ppm:demo)']);
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('not driving, a doc reply is not read aloud while the owner is in a project PM chat', async () => {
    const { v, ws, bus, logs } = await start({}, { key: 'ppm:demo' });
    try {
      bus.emit('pm.entry', { id: 'e-doc-in-ppm', role: 'pm', docId: 'doc-a', text: 'A doc, not the project PM.' });
      await pause(400);
      assert.equal(ws.messages('tts.chunk').length, 0);
      assert.deepEqual(notSpoken(logs), ['voice: not spoken (chat doc-a, Sam in ppm:demo)']);
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a streamed project PM reply in its own chat is spoken as it streams (pm.partial keeps its pm field)', async () => {
    const { v, ws, bus } = await start({}, { key: 'ppm:demo' });
    try {
      bus.emit('pm.partial', { turnId: 't-ppm', text: 'Project PM streams here. ', pm: 'ppm:demo' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 't-ppm'), 15000, 'the streamed project PM sentence');
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a doc reply in its own doc chat is spoken, with no pm field needed', async () => {
    const { v, ws, bus, logs } = await start({}, { key: 'doc-a' });
    try {
      bus.emit('pm.entry', { id: 'e-doc-own', role: 'pm', docId: 'doc-a', text: 'Doc chat, unchanged.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-doc-own' && m.last), 15000, 'the doc reply');
      assert.deepEqual(notSpoken(logs), []);
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a streamed reply in another chat is not spoken as it streams, nor from its entry, and is logged once', async () => {
    const { v, ws, bus, logs } = await start({}, { key: 'doc-b' });
    try {
      bus.emit('pm.partial', { turnId: 't-other', text: 'Doc A streams here. ', docId: 'doc-a' });
      await pause(200);
      bus.emit('pm.partial', { turnId: 't-other', text: 'Doc A streams here. More. ', docId: 'doc-a' });
      bus.emit('pm.partial', { turnId: 't-other', text: '', docId: 'doc-a' });
      bus.emit('pm.entry', { id: 'e-streamed', role: 'pm', docId: 'doc-a', text: 'Doc A streams here. More.' });
      await pause(400);
      assert.equal(ws.messages('tts.chunk').length, 0);
      assert.equal(notSpoken(logs).length, 1, 'one line for the reply: ' + notSpoken(logs).join(' | '));
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a streamed reply in the chat the owner is in is spoken as it streams', async () => {
    const { v, ws, bus } = await start({}, { key: 'doc-a' });
    try {
      bus.emit('pm.partial', { turnId: 't-same', text: 'Same chat streams. ', docId: 'doc-a' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 't-same'), 15000, 'the streamed sentence');
    } finally {
      ws.close();
      await v.close();
    }
  });
});

describe('GPU retry after a fallback (fake children: no models, no GPU touched)', { concurrency: false }, () => {
  const FAKE_CHILD = path.join(__dirname, 'fake-voice-child.js');
  const CARD = TEST_CARD;
  // The file runs on the CPU by default; these tests need auto mode, where a full card is retried.
  let savedMode;
  let savedGpu;
  before(() => {
    savedMode = process.env.ANVIL_VOICE_DEVICE;
    process.env.ANVIL_VOICE_DEVICE = 'auto';
    savedGpu = process.env.ANVIL_VOICE_GPU;
    process.env.ANVIL_VOICE_GPU = CARD;
  });
  after(() => {
    if (savedMode === undefined) delete process.env.ANVIL_VOICE_DEVICE;
    else process.env.ANVIL_VOICE_DEVICE = savedMode;
    if (savedGpu === undefined) delete process.env.ANVIL_VOICE_GPU;
    else process.env.ANVIL_VOICE_GPU = savedGpu;
  });

  /**
   * A launch plan that runs the fake child in a mode (stay, die, failinit, hanginit).
   * @param {string} mode - FAKE_VOICE_MODE for the child
   * @returns {object} plan for openClient()
   */
  function fakePlan(mode) {
    return { cmd: process.execPath, args: [FAKE_CHILD], env: { ...process.env, FAKE_VOICE_MODE: mode }, systemd: false };
  }

  /**
   * Voice context with logs; speech on.
   * @param {string[]} logs
   * @returns {object}
   */
  function ctxFor(logs) {
    return {
      bus: new EventEmitter(),
      settings: { get: () => ({ voice: { speak: true, speaker: 0, speed: 1.05, autoSend: true } }) },
      pm: { send() { return Promise.resolve(); } },
      config: { modelsDir: MODELS, voiceEnabled: true },
      log: (m) => logs.push(m),
    };
  }

  /**
   * Hooks for a GPU test: fake children, a card reader the test controls, and a record of every child started.
   * @param {object} o
   * @param {string} o.cudaMode - what the GPU child does (stay, failinit, hanginit)
   * @param {Function} o.smi - stands in for nvidia-smi
   * @param {number} o.retryMs - base wait between GPU checks
   * @param {object[]} o.clients - receives every child record
   * @returns {object}
   */
  function gpuHooks({ cudaMode, smi, retryMs, clients }) {
    return {
      libsReady: true,
      systemd: false,
      retryMs,
      runSmi: smi,
      onClient: (c) => clients.push(c),
      plan: (dev) => fakePlan(dev === 'cuda' ? cudaMode : 'stay'),
    };
  }

  /**
   * A card reader the test can switch between full (fallback) and free.
   * @returns {{state: {free: boolean}, smi: Function}}
   */
  function cardReader() {
    const state = { free: false };
    const smi = async () => (state.free ? `${CARD}, 1000, 24576\n` : `${CARD}, 22000, 24576\n`);
    return { state, smi };
  }

  /**
   * Wait until voice is on the CPU and ready.
   * @param {object} v
   */
  async function onCpu(v) {
    await waitFor(() => v.status().device === 'cpu' && v.status().ready, 30000, 'the CPU to be ready');
  }

  test('a full card at start falls back to the CPU; when the card frees up, voice moves back to the GPU', async () => {
    const logs = [];
    const clients = [];
    const card = cardReader();
    const v = voiceMod.create(ctxFor(logs), gpuHooks({ cudaMode: 'stay', smi: card.smi, retryMs: 30, clients }));
    try {
      await onCpu(v);
      assert.equal(v.retryState().scheduled, true, 'a retry is scheduled after the fallback');
      card.state.free = true;
      await waitFor(() => v.status().device === 'cuda' && v.status().ready, 15000, 'voice back on the GPU');
      assert.ok(logs.includes('voice: retrying the GPU'), logs.join(' | '));
      assert.ok(logs.includes('voice: back on cuda'), logs.join(' | '));
      const cpu = clients.find((c) => c.device === 'cpu');
      await waitFor(() => !cpu.alive, 15000, 'the old CPU child to stop');
      await waitFor(() => clients.filter((c) => c.alive).length === 1, 5000, 'only one child running');
      assert.equal(v.retryState().scheduled, false, 'no retry is left after the swap');
      assert.equal(v.retryState().fails, 0);
    } finally {
      await v.close();
    }
  });

  test('a card that is still full: no GPU attempt, the check repeats', async () => {
    const logs = [];
    const clients = [];
    const card = cardReader();
    const v = voiceMod.create(ctxFor(logs), gpuHooks({ cudaMode: 'stay', smi: card.smi, retryMs: 20, clients }));
    try {
      await onCpu(v);
      await pause(400);
      assert.ok(!logs.some((m) => m === 'voice: retrying the GPU'), 'no attempt while the card is full');
      assert.equal(clients.filter((c) => c.device === 'cuda').length, 0);
      assert.equal(v.status().device, 'cpu');
      assert.equal(v.retryState().scheduled, true);
    } finally {
      await v.close();
    }
  });

  test('voice in use waits: speech playing, then hands-free listening, then the attempt', async () => {
    const logs = [];
    const clients = [];
    const card = cardReader();
    const v = voiceMod.create(ctxFor(logs), gpuHooks({ cudaMode: 'stay', smi: card.smi, retryMs: 30, clients }));
    const ws = new FakeWs();
    v.attach(ws, { client: 'busy-page' });
    try {
      await onCpu(v);
      card.state.free = true;
      ws.text({ type: 'tts.playing', on: true });
      await pause(400);
      assert.ok(!logs.includes('voice: retrying the GPU'), 'no attempt while speech plays');
      ws.text({ type: 'tts.playing', on: false });
      ws.text({ type: 'handsfree', on: true });
      await pause(400);
      assert.ok(!logs.includes('voice: retrying the GPU'), 'no attempt while hands-free listens');
      ws.text({ type: 'handsfree', on: false });
      await waitFor(() => v.status().device === 'cuda' && v.status().ready, 15000, 'voice back on the GPU');
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a GPU that fails to load: voice stays on the CPU, the wait doubles and stops at 6 times the base', async () => {
    const logs = [];
    const clients = [];
    const card = cardReader();
    const v = voiceMod.create(ctxFor(logs), gpuHooks({ cudaMode: 'failinit', smi: card.smi, retryMs: 20, clients }));
    try {
      await onCpu(v);
      card.state.free = true;
      const seen = [];
      await waitFor(() => {
        const s = v.retryState();
        if (s.fails > 0 && (seen.length === 0 || seen[seen.length - 1].fails !== s.fails)) seen.push({ fails: s.fails, nextMs: s.nextMs });
        return seen.length >= 5;
      }, 20000, 'five failed GPU attempts');
      assert.deepEqual(seen.map((s) => s.nextMs), [20, 40, 80, 120, 120]);
      assert.equal(v.status().device, 'cpu');
      assert.equal(v.status().ready, true, 'voice stays ready on the CPU');
      assert.ok(logs.some((m) => /^voice: GPU retry failed \(fake GPU load failed\), next in /.test(m)), logs.join(' | '));
      assert.ok(!logs.includes('voice: back on cuda'));
      await waitFor(() => clients.filter((c) => c.alive).length === 1, 5000, 'only the CPU child running');
    } finally {
      await v.close();
    }
  });

  test('ANVIL_VOICE_DEVICE=cpu never retries', async () => {
    const prev = process.env.ANVIL_VOICE_DEVICE;
    process.env.ANVIL_VOICE_DEVICE = 'cpu';
    const logs = [];
    const clients = [];
    const card = cardReader();
    card.state.free = true;
    const v = voiceMod.create(ctxFor(logs), gpuHooks({ cudaMode: 'stay', smi: card.smi, retryMs: 20, clients }));
    try {
      await onCpu(v);
      await pause(300);
      assert.equal(v.retryState().scheduled, false);
      assert.equal(v.retryState().fails, 0);
      assert.ok(!logs.some((m) => /retrying the GPU/.test(m)));
      assert.equal(clients.filter((c) => c.device === 'cuda').length, 0);
    } finally {
      process.env.ANVIL_VOICE_DEVICE = prev === undefined ? '' : prev;
      await v.close();
    }
  });

  test('close during a pending retry leaves no child and no timer', async () => {
    const logs = [];
    const clients = [];
    const card = cardReader();
    const v = voiceMod.create(ctxFor(logs), gpuHooks({ cudaMode: 'hanginit', smi: card.smi, retryMs: 20, clients }));
    try {
      await onCpu(v);
      card.state.free = true;
      await waitFor(() => v.retryState().busy, 15000, 'a GPU load in progress');
      assert.ok(clients.some((c) => c.device === 'cuda' && c.alive), 'the GPU child is loading');
    } finally {
      await v.close();
    }
    await waitFor(() => clients.every((c) => !c.alive), 10000, 'every child stopped');
    const before = clients.length;
    assert.equal(v.retryState().scheduled, false, 'no timer left');
    assert.equal(v.retryState().busy, false);
    await pause(200);
    assert.equal(clients.length, before, 'no new child after close');
  });

  test('close while a check is scheduled leaves no timer behind', async () => {
    const logs = [];
    const clients = [];
    const card = cardReader();
    const v = voiceMod.create(ctxFor(logs), gpuHooks({ cudaMode: 'stay', smi: card.smi, retryMs: 5000, clients }));
    await onCpu(v);
    assert.equal(v.retryState().scheduled, true);
    await v.close();
    assert.equal(v.retryState().scheduled, false);
    assert.ok(clients.every((c) => !c.alive || c.device === 'cpu'));
    await waitFor(() => clients.every((c) => !c.alive), 10000, 'the CPU child stopped');
  });
});

// ---------------------------------------------------------------------------
// 5. Pocket TTS: spoken replies from the Python process (fake process: no GPU, no Python touched)
// ---------------------------------------------------------------------------

describe('Pocket TTS speech (fake process, no GPU touched)', { concurrency: false }, () => {
  const FAKE_TTS = path.join(__dirname, 'fake-tts-child.js');
  const FAKE_VOICE = path.join(__dirname, 'fake-voice-child.js');
  const CARD = TEST_CARD;
  const TRACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-tts-test-'));
  let savedDevice;
  let savedTts;
  let savedGpu;
  before(() => {
    savedDevice = process.env.ANVIL_VOICE_DEVICE;
    savedTts = process.env.ANVIL_TTS;
    savedGpu = process.env.ANVIL_VOICE_GPU;
    process.env.ANVIL_VOICE_DEVICE = 'auto';
    process.env.ANVIL_VOICE_GPU = CARD;
  });
  after(() => {
    process.env.ANVIL_VOICE_DEVICE = savedDevice === undefined ? '' : savedDevice;
    if (savedTts === undefined) delete process.env.ANVIL_TTS;
    else process.env.ANVIL_TTS = savedTts;
    if (savedGpu === undefined) delete process.env.ANVIL_VOICE_GPU;
    else process.env.ANVIL_VOICE_GPU = savedGpu;
    fs.rmSync(TRACE_DIR, { recursive: true, force: true });
  });

  /**
   * A launch plan for the fake Pocket process on a device, in a mode.
   * @param {'cuda'|'cpu'} dev
   * @param {string} mode - FAKE_TTS_MODE (stay, die-mid, failinit, hanginit, slow)
   * @param {string} [trace] - file the fake appends its requests to
   * @returns {object} plan for the voice module
   */
  function ttsPlan(dev, mode, trace = '') {
    return {
      cmd: process.execPath,
      args: [FAKE_TTS, '--device', dev],
      env: { ...process.env, FAKE_TTS_MODE: mode, FAKE_TTS_TRACE: trace },
      systemd: false,
    };
  }

  /**
   * The Kokoro stand-in: the fake voice child, which answers generate with a short silent clip at 16 kHz.
   * @returns {object} launch plan for the voice child
   */
  function kokoroPlan() {
    return { cmd: process.execPath, args: [FAKE_VOICE], env: { ...process.env, FAKE_VOICE_MODE: 'stay' }, systemd: false };
  }

  /**
   * A card reader the test controls: free (voice may use the GPU) or full (it may not).
   * @param {boolean} free - the starting state
   * @returns {{state: {free: boolean}, smi: Function}}
   */
  function cardReader(free) {
    const state = { free };
    const smi = async () => (state.free ? `${CARD}, 1000, 24576\n` : `${CARD}, 22000, 24576\n`);
    return { state, smi };
  }

  /**
   * A voice context with speech on and the logs and bus the test drives.
   * @param {string[]} logs
   * @param {EventEmitter} bus
   * @returns {object}
   */
  function ctxFor(logs, bus) {
    return {
      bus,
      settings: { get: () => ({ voice: { speak: true, speaker: 0, speed: 1.05, autoSend: true } }) },
      pm: { send() { return Promise.resolve(); } },
      config: { modelsDir: MODELS, voiceEnabled: true },
      log: (m) => logs.push(m),
    };
  }

  /**
   * Voice hooks for Pocket: the Kokoro stand-in for the voice child, and Pocket's own hooks.
   * @param {object} o
   * @param {Function} o.plan - (device, systemd) => launch plan for the Pocket process
   * @param {Function} o.smi - stands in for nvidia-smi
   * @param {number} [o.retryMs=30] - base wait for retries
   * @param {number} [o.guardMs=30000] - card check interval
   * @param {number} [o.startMs=3000] - ready timeout
   * @param {Function} [o.idle] - voice idle check
   * @returns {object}
   */
  function pocketHooks({ plan, smi, retryMs = 30, guardMs = 30000, startMs = 3000, idle }) {
    const tts = { mode: 'pocket', ready: true, systemd: false, plan, runSmi: smi, retryMs, guardMs, startMs };
    if (idle) tts.idle = idle;
    return { libsReady: false, plan: () => kokoroPlan(), tts };
  }

  /**
   * Wait until Pocket is up on a device.
   * @param {object} v - voice instance
   * @param {string} dev - 'cuda' or 'cpu'
   */
  async function pocketOn(v, dev) {
    await waitFor(() => v.ttsState().ready && v.ttsState().device === dev, 20000, `Pocket on ${dev}`);
  }

  test('chunks stream in order to the one target socket; the first-audio line names the engine', async () => {
    const bus = new EventEmitter();
    const logs = [];
    const card = cardReader(true);
    const v = voiceMod.create(ctxFor(logs, bus), pocketHooks({ plan: (dev) => ttsPlan(dev, 'stay'), smi: card.smi }));
    const a = new FakeWs();
    const b = new FakeWs();
    v.attach(a, { client: 'page-a' });
    v.attach(b, { client: 'page-b' });
    try {
      await pocketOn(v, 'cuda');
      v.noteActive('page-a');
      bus.emit('pm.entry', { id: 'e-p', role: 'pm', text: 'One sentence here. Two here.' });
      await waitFor(() => a.messages('tts.chunk').length === 6, 15000, 'six Pocket chunks');
      const chunks = a.messages('tts.chunk');
      assert.deepEqual(chunks.map((m) => m.seq), [0, 1, 2, 3, 4, 5]);
      assert.ok(chunks.every((m) => m.entryId === 'e-p'));
      for (const m of chunks) assert.equal(decodeWav(Buffer.from(m.wav, 'base64')).rate, 24000, 'Pocket audio is 24 kHz');
      assert.equal(b.messages('tts.chunk').length, 0, 'the other page must not speak');
      assert.ok(logs.some((m) => /^voice: first audio \d+ ms after reply start \(pocket-cuda\)$/.test(m)), logs.join(' | '));
    } finally {
      a.close();
      b.close();
      await v.close();
    }
  });

  test('stop cancels Pocket, and no chunk reaches the socket after the stop', async () => {
    const bus = new EventEmitter();
    const trace = path.join(TRACE_DIR, 'stop.trace');
    const card = cardReader(true);
    const hooks = pocketHooks({ plan: (dev) => ttsPlan(dev, 'slow', trace), smi: card.smi });
    const v = voiceMod.create(ctxFor([], bus), hooks);
    const ws = new FakeWs();
    v.attach(ws, { client: 'page-s' });
    let stopped = false;
    ws.onSend = (m) => {
      if (m.type === 'tts.chunk' && !stopped) {
        stopped = true;
        ws.text({ type: 'tts.stop' });
      }
    };
    try {
      await pocketOn(v, 'cuda');
      v.noteActive('page-s');
      bus.emit('pm.entry', { id: 'e-stop-p', role: 'pm', text: 'One sentence here. Two here. Three here.' });
      await waitFor(() => stopped, 15000, 'the first Pocket chunk');
      await pause(600);
      assert.equal(ws.messages('tts.chunk').length, 1, 'only the chunk sent before the stop');
      await pause(200);
      assert.equal(ws.messages('tts.chunk').length, 1, 'nothing after the stop');
      assert.match(fs.readFileSync(trace, 'utf8'), /^cancel \d+$/m, 'Pocket was sent a cancel');
    } finally {
      ws.onSend = null;
      ws.close();
      await v.close();
    }
  });

  test('a Pocket process that dies mid-sentence: that sentence is spoken by Kokoro, and Pocket restarts on the CPU', async () => {
    const bus = new EventEmitter();
    const logs = [];
    const card = cardReader(true);
    const hooks = pocketHooks({ plan: (dev) => ttsPlan(dev, dev === 'cuda' ? 'die-mid' : 'stay'), smi: card.smi });
    const v = voiceMod.create(ctxFor(logs, bus), hooks);
    const ws = new FakeWs();
    v.attach(ws, { client: 'page-d' });
    try {
      await pocketOn(v, 'cuda');
      v.noteActive('page-d');
      bus.emit('pm.entry', { id: 'e-die-p', role: 'pm', text: 'This sentence kills the process.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-die-p' && m.last), 15000, 'the Kokoro sentence');
      const mine = ws.messages('tts.chunk').filter((m) => m.entryId === 'e-die-p');
      assert.equal(decodeWav(Buffer.from(mine[0].wav, 'base64')).rate, 24000, 'the first chunk came from Pocket');
      assert.equal(decodeWav(Buffer.from(mine[mine.length - 1].wav, 'base64')).rate, 16000, 'the last one came from Kokoro');
      assert.ok(logs.some((m) => /restarting on the CPU/.test(m)), logs.join(' | '));
      await pocketOn(v, 'cpu');
      bus.emit('pm.entry', { id: 'e-after-die', role: 'pm', text: 'Back on the CPU.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-after-die'), 15000, 'speech after the restart');
      assert.ok(logs.some((m) => /first audio .* \(pocket-cpu\)$/.test(m)), logs.join(' | '));
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('CUDA fails to start: Pocket comes up on the CPU', async () => {
    const logs = [];
    const card = cardReader(true);
    const hooks = pocketHooks({ plan: (dev) => ttsPlan(dev, dev === 'cuda' ? 'failinit' : 'stay'), smi: card.smi });
    const v = voiceMod.create(ctxFor(logs, new EventEmitter()), hooks);
    try {
      await pocketOn(v, 'cpu');
      assert.ok(logs.some((m) => /Pocket TTS did not start on cuda/.test(m)), logs.join(' | '));
    } finally {
      await v.close();
    }
  });

  test('CUDA hangs at start: the start timeout gives up on it, and Pocket comes up on the CPU', async () => {
    const logs = [];
    const card = cardReader(true);
    const hooks = pocketHooks({ plan: (dev) => ttsPlan(dev, dev === 'cuda' ? 'hanginit' : 'stay'), smi: card.smi, startMs: 300 });
    const v = voiceMod.create(ctxFor(logs, new EventEmitter()), hooks);
    try {
      await pocketOn(v, 'cpu');
      assert.ok(logs.some((m) => /no ready message after/.test(m)), logs.join(' | '));
    } finally {
      await v.close();
    }
  });

  test('both fail to start: speech uses Kokoro, and the retry timer brings Pocket back when it loads', async () => {
    const bus = new EventEmitter();
    const logs = [];
    const card = cardReader(true);
    let failing = true;
    const hooks = pocketHooks({ plan: (dev) => ttsPlan(dev, failing ? 'failinit' : 'stay'), smi: card.smi, retryMs: 30 });
    const v = voiceMod.create(ctxFor(logs, bus), hooks);
    const ws = new FakeWs();
    v.attach(ws, { client: 'page-f' });
    try {
      await waitFor(() => v.ttsRetryState().fails >= 2, 15000, 'two failed Pocket retries');
      assert.equal(v.ttsState().ready, false);
      assert.equal(v.ttsState().engine, 'kokoro');
      assert.equal(v.ttsRetryState().scheduled, true, 'a retry is still scheduled');
      v.noteActive('page-f');
      bus.emit('pm.entry', { id: 'e-kokoro', role: 'pm', text: 'Kokoro speaks this.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-kokoro' && m.last), 15000, 'Kokoro speech');
      assert.equal(decodeWav(Buffer.from(ws.messages('tts.chunk')[0].wav, 'base64')).rate, 16000);
      assert.ok(logs.some((m) => /first audio .* \(kokoro-cpu\)$/.test(m)), logs.join(' | '));
      failing = false;
      card.state.free = true;
      await pocketOn(v, 'cuda');
      assert.ok(logs.some((m) => m === 'voice: Pocket TTS ready on cuda'), logs.join(' | '));
    } finally {
      ws.close();
      await v.close();
    }
  });

  test('a card over the guard limit moves Pocket from the CUDA process to the CPU', async () => {
    const logs = [];
    let calls = 0;
    const smi = async () => {
      calls += 1;
      return calls === 1 ? `${CARD}, 1000, 24576\n` : `${CARD}, 24000, 24576\n`;
    };
    const hooks = pocketHooks({ plan: (dev) => ttsPlan(dev, 'stay'), smi, guardMs: 50 });
    const v = voiceMod.create(ctxFor(logs, new EventEmitter()), hooks);
    try {
      await pocketOn(v, 'cuda');
      await pocketOn(v, 'cpu');
      assert.ok(logs.some((m) => /over the desktop limit; moving Pocket TTS to the CPU/.test(m)), logs.join(' | '));
    } finally {
      await v.close();
    }
  });

  test('ANVIL_TTS=kokoro never starts the Python process; speech is Kokoro', async () => {
    const bus = new EventEmitter();
    const logs = [];
    const prev = process.env.ANVIL_TTS;
    process.env.ANVIL_TTS = 'kokoro';
    let planCalls = 0;
    const card = cardReader(true);
    const hooks = {
      libsReady: false,
      plan: () => kokoroPlan(),
      tts: {
        ready: true,
        runSmi: card.smi,
        plan: () => {
          planCalls += 1;
          return ttsPlan('cpu', 'stay');
        },
      },
    };
    const v = voiceMod.create(ctxFor(logs, bus), hooks);
    const ws = new FakeWs();
    v.attach(ws, { client: 'page-k' });
    try {
      await pause(300);
      v.noteActive('page-k');
      bus.emit('pm.entry', { id: 'e-kok', role: 'pm', text: 'Only Kokoro.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.last), 15000, 'Kokoro speech');
      assert.equal(planCalls, 0, 'no Python process was planned');
      assert.equal(v.ttsState().engine, 'kokoro');
      assert.equal(v.ttsState().ready, false);
      assert.equal(v.ttsRetryState().scheduled, false);
      assert.ok(!logs.some((m) => /Pocket/.test(m)), logs.join(' | '));
    } finally {
      ws.close();
      await v.close();
      if (prev === undefined) delete process.env.ANVIL_TTS;
      else process.env.ANVIL_TTS = prev;
    }
  });

  test('Pocket files missing: speech is Kokoro and nothing is started', async () => {
    const logs = [];
    let planCalls = 0;
    const hooks = {
      libsReady: false,
      plan: () => kokoroPlan(),
      tts: {
        mode: 'pocket',
        ready: false,
        plan: () => {
          planCalls += 1;
          return ttsPlan('cpu', 'stay');
        },
      },
    };
    const v = voiceMod.create(ctxFor(logs, new EventEmitter()), hooks);
    try {
      await pause(200);
      assert.equal(planCalls, 0);
      assert.equal(v.ttsState().ready, false);
      assert.ok(logs.some((m) => /Pocket TTS is not set up/.test(m)), logs.join(' | '));
    } finally {
      await v.close();
    }
  });

  test('a picture the PM showed is still not spoken with Pocket on', async () => {
    const bus = new EventEmitter();
    const card = cardReader(true);
    const v = voiceMod.create(ctxFor([], bus), pocketHooks({ plan: (dev) => ttsPlan(dev, 'stay'), smi: card.smi }));
    const ws = new FakeWs();
    v.attach(ws, { client: 'page-i' });
    try {
      await pocketOn(v, 'cuda');
      bus.emit('pm.entry', { id: 'e-pic', role: 'pm', text: 'The login form', images: [{ id: 'img-000000000000', type: 'image/png' }], shown: true });
      bus.emit('pm.entry', { id: 'e-pic-after', role: 'pm', text: 'Here is what it shows.' });
      await waitFor(() => ws.messages('tts.chunk').some((m) => m.entryId === 'e-pic-after' && m.seq === 2), 15000, 'speech after the picture');
      const ids = new Set(ws.messages('tts.chunk').map((m) => m.entryId));
      assert.deepEqual([...ids], ['e-pic-after']);
    } finally {
      ws.close();
      await v.close();
    }
  });
});

// Runs only when the Pocket folder is set up on this machine (and not when ANVIL_TEST_POCKET=0). It loads the real
// model on the CPU, so it is slow the first time, and it never touches the GPU.
describe('Pocket TTS with the real process (CPU)', {
  concurrency: false,
  skip: process.env.ANVIL_TEST_POCKET === '0' || !vdev.ttsReady(),
}, () => {
  test('voice-tts.py on the CPU streams a sentence as 24 kHz chunks, then stops cleanly', { timeout: 300000 }, async () => {
    const logs = [];
    const tts = ttsMod.create({ mode: 'pocket', deviceMode: 'cpu', log: (m) => logs.push(m) });
    try {
      const st = await tts.start();
      assert.equal(st.ready, true, logs.join(' | '));
      assert.equal(st.device, 'cpu');
      const chunks = [];
      const r = await tts.speak('Okay Sam. I started two agents.', {
        onChunk: (samples, rate) => chunks.push({ n: samples.length, rate }),
      });
      assert.equal(r.cancelled, false);
      assert.equal(r.engine, 'pocket');
      assert.ok(chunks.length >= 1, 'at least one chunk');
      assert.ok(chunks.every((c) => c.rate === 24000 && c.n > 0));
    } finally {
      await tts.close();
    }
  });
});


/**
 * Wait for a number of milliseconds (top-level helper for the sections above).
 * @param {number} ms
 */
function pause(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
