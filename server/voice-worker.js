/**
 * voice-worker.js
 * Child process that owns every sherpa-onnx-node object for Anvil's voice:
 * the Parakeet speech recognizer, the Silero voice activity detector (VAD) and
 * the Kokoro text-to-speech voice. Decoding and generating block for seconds,
 * so they run here and not in the server's main process. Being a separate process
 * means a CUDA crash only takes voice down, not the backend or the Project Manager.
 *
 * Protocol with voice.js (over the IPC channel): the parent sends { id, op, ...payload };
 * this child answers { id, ok: true, ...data } or { id, ok: false, error }.
 * Messages are handled in the order they arrive. The first message is 'init', which picks
 * the device: 'cuda' runs Parakeet and Kokoro on the GPU, the VAD always runs on the CPU.
 * When the parent goes away the channel closes and this process exits, so it never keeps GPU memory.
 */
const fs = require('fs');
const path = require('path');

const SAMPLE_RATE = 16000;

// Loaded objects. Each is null until its model has loaded.
let sherpa = null;
let asr = null;
let tts = null;
let vad = null;
let vadKey = '';
let vadModelFile = '';
// Device the models were built for: 'cuda' or 'cpu'.
let device = 'cpu';

// The parent may go away at any time. Exit with it so the GPU is never held by an orphan.
process.on('disconnect', () => process.exit(0));

/**
 * Fail early with a clear message when a model file is missing.
 * @param {string} file - path that must exist
 * @returns {string} the same path
 */
function needFile(file) {
  if (!fs.existsSync(file)) throw new Error('model file missing: ' + file);
  return file;
}

/**
 * Build the Silero VAD for hands-free listening.
 * @param {number} threshold - speech probability threshold (0..1)
 * @param {number} minSilence - seconds of silence that end a segment
 * @returns {object} sherpa Vad
 */
function makeVad(threshold, minSilence) {
  return new sherpa.Vad(
    {
      sileroVad: {
        model: vadModelFile,
        threshold,
        minSilenceDuration: minSilence,
        minSpeechDuration: 0.25,
        windowSize: 512,
        maxSpeechDuration: 30,
      },
      sampleRate: SAMPLE_RATE,
      numThreads: 1,
      provider: 'cpu',
      debug: false,
    },
    60,
  );
}

/**
 * Load all three models. Called once, right after the child starts.
 * On 'cuda' the CUDA build of sherpa-onnx is loaded from msg.sherpaDir, and the process lowers its own
 * OOM score so the kernel picks it before the desktop when memory runs out.
 * @param {{modelsDir: string, device?: string, sherpaDir?: string}} msg
 * @returns {{data: object}} the device used and the load time in milliseconds per model
 */
function init(msg) {
  device = msg.device === 'cuda' ? 'cuda' : 'cpu';
  if (device === 'cuda') {
    try {
      fs.writeFileSync('/proc/self/oom_score_adj', '500');
    } catch {
      // Not allowed here: the child keeps its normal score.
    }
    sherpa = require(path.join(msg.sherpaDir, 'sherpa-onnx-node'));
  } else {
    sherpa = require('sherpa-onnx-node');
  }
  const dir = msg.modelsDir;
  const asrDir = path.join(dir, 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8');
  const ttsDir = path.join(dir, 'kokoro-en-v0_19');
  const loadMs = {};

  // Speech recognizer: Parakeet TDT v3, int8, four threads (CPU) or the GPU.
  let t = Date.now();
  asr = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: needFile(path.join(asrDir, 'encoder.int8.onnx')),
        decoder: needFile(path.join(asrDir, 'decoder.int8.onnx')),
        joiner: needFile(path.join(asrDir, 'joiner.int8.onnx')),
      },
      tokens: needFile(path.join(asrDir, 'tokens.txt')),
      numThreads: 4,
      provider: device,
      modelType: 'nemo_transducer',
    },
  });
  loadMs.asr = Date.now() - t;

  // Voice activity detector: Silero, default settings until hands-free starts.
  t = Date.now();
  vadModelFile = needFile(path.join(dir, 'silero_vad.onnx'));
  vad = makeVad(0.5, 0.8);
  vadKey = '0.5:0.8';
  loadMs.vad = Date.now() - t;

  // Text to speech: Kokoro v0.19, six threads (CPU) or the GPU, one sentence per call.
  t = Date.now();
  tts = new sherpa.OfflineTts({
    model: {
      kokoro: {
        model: needFile(path.join(ttsDir, 'model.onnx')),
        voices: needFile(path.join(ttsDir, 'voices.bin')),
        tokens: needFile(path.join(ttsDir, 'tokens.txt')),
        dataDir: needFile(path.join(ttsDir, 'espeak-ng-data')),
      },
      numThreads: 6,
      provider: device,
    },
    maxNumSentences: 1,
  });
  loadMs.tts = Date.now() - t;

  return { data: { loadMs, device } };
}

/**
 * Recognize one block of 16 kHz (or any rate, sherpa resamples) mono audio.
 * @param {Float32Array} samples - audio
 * @param {number} sampleRate - rate of samples
 * @returns {string} recognized text, '' for silence
 */
function recognize(samples, sampleRate) {
  if (!asr) throw new Error('speech recognizer is not loaded');
  const stream = asr.createStream();
  stream.acceptWaveform({ samples, sampleRate });
  asr.decode(stream);
  return asr.getResult(stream).text || '';
}

/**
 * Decode a whole push-to-talk recording.
 * @param {{samples: Float32Array, sampleRate: number}} msg
 * @returns {{data: {text: string}}}
 */
function decode(msg) {
  return { data: { text: recognize(msg.samples, msg.sampleRate) } };
}

/**
 * Feed hands-free audio to the VAD and recognize every segment it finishes.
 * @param {{samples: Float32Array}} msg
 * @returns {{data: {texts: string[]}}} one text per finished speech segment
 */
function vadAccept(msg) {
  if (!vad) throw new Error('voice activity detector is not loaded');
  vad.acceptWaveform(msg.samples);
  const texts = [];
  while (!vad.isEmpty()) {
    const segment = vad.front(false);
    vad.pop();
    texts.push(recognize(segment.samples, SAMPLE_RATE));
  }
  return { data: { texts } };
}

/**
 * Clear the VAD state, rebuilding the detector if the threshold or the
 * silence length changed since it was built.
 * @param {{threshold: number, minSilence: number}} msg
 * @returns {{data: object}}
 */
function vadReset(msg) {
  if (!vad) throw new Error('voice activity detector is not loaded');
  const key = msg.threshold + ':' + msg.minSilence;
  if (key !== vadKey) {
    vad = makeVad(msg.threshold, msg.minSilence);
    vadKey = key;
  } else {
    vad.reset();
  }
  return { data: {} };
}

/**
 * Speak one sentence.
 * @param {{text: string, sid: number, speed: number}} msg
 * @returns {{data: object, transfer: ArrayBuffer[]}} audio with its buffer ready to hand back
 */
function generate(msg) {
  if (!tts) throw new Error('voice is not loaded');
  const audio = tts.generate({ text: msg.text, sid: msg.sid, speed: msg.speed });
  // Copy first: the sherpa buffer can't be transferred safely.
  const samples = Float32Array.from(audio.samples);
  return { data: { samples, sampleRate: audio.sampleRate }, transfer: [samples.buffer] };
}

const ops = { init, decode, vadAccept, vadReset, generate };

process.on('message', (msg) => {
  try {
    const op = ops[msg.op];
    if (!op) throw new Error('unknown voice op: ' + msg.op);
    const out = op(msg);
    process.send({ id: msg.id, ok: true, ...out.data });
  } catch (e) {
    process.send({ id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
  }
});
