/**
 * voice-device.js
 * Chooses where Anvil's speech models run (the desktop GPU, or the CPU), reads the card's memory from
 * nvidia-smi, and builds the command that starts the voice child process. Pure apart from the optional
 * nvidia-smi call, so the tests can stub nvidia-smi and check every choice without a GPU.
 *
 * Rules (ANVIL_VOICE_DEVICE): auto (default) uses CUDA only when the GPU libraries are set up and the
 * card has at least MIN_FREE_MIB free; cpu always uses the CPU; cuda uses CUDA whenever the libraries
 * and the card are there. The card is pinned by UUID, never by index.
 *
 * The same rules place the Pocket TTS process (server/voice-tts.py, see voice-tts.js): ttsPlan builds its
 * command, ttsEnv its environment, ttsReady checks its Python and model folder, and ttsEngine reads ANVIL_TTS.
 */
const path = require('path');

/** No default card: the voice card is ANVIL_VOICE_GPU (its UUID). Null means no card, so voice runs on the CPU. */
const DEFAULT_GPU = null;
/** auto needs this much free memory on the card before it picks CUDA. */
const MIN_FREE_MIB = 3000;
/** While on CUDA, the card is checked every 30 s; above this much used memory voice moves to the CPU. */
const GUARD_MIB = 23800;
/** Memory cap for the CUDA child (systemd-run MemoryMax). */
const CHILD_MEMORY_MAX = '4G';
/** Where scripts/setup-voice-gpu.sh puts the CUDA runtime tree (JS package plus GPU addon). */
const GPU_NODE_DIR = '/opt/anvil-models/sherpa-onnx-gpu/runtime/node_modules';
/** Where scripts/setup-voice-gpu.sh puts the CUDA 12 libraries the GPU onnxruntime loads. */
const CUDA_LIBS = '/opt/anvil-models/sherpa-onnx-gpu/cuda12-libs';
/** How often the card is checked while voice runs on it (the guard). */
const GUARD_MS = 30000;
/** How long the GPU is left alone after it fell back, before the first retry (ANVIL_VOICE_RETRY_MS overrides). */
const RETRY_MS = 300000;
/** Waits after failed GPU retries, as multiples of the base wait: 5, 10, 20 and 30 min by default. */
const RETRY_STEPS = [1, 2, 4, 6];
/** While voice is busy, the GPU check is repeated at most this often. */
const BUSY_POLL_MS = 30000;
/** Where scripts/setup-voice-pocket.sh puts the Pocket TTS folder: a venv, and the model cache (HF_HOME). */
const POCKET_DIR = '/opt/anvil-models/pocket-tts';
/** The Python that runs server/voice-tts.py (ANVIL_TTS_PYTHON overrides). */
const TTS_PYTHON = path.join(POCKET_DIR, 'venv', 'bin', 'python');
/** The Hugging Face cache the Pocket weights are read from. The process never downloads (HF_HUB_OFFLINE=1). */
const POCKET_HF_HOME = path.join(POCKET_DIR, 'hf');
/** The Python side of the Pocket TTS protocol. */
const TTS_SCRIPT = path.join(__dirname, 'voice-tts.py');
/** The Pocket voice (ANVIL_TTS_VOICE overrides). */
const TTS_VOICE = 'alba';
/** Torch threads for the Pocket process on the CPU. */
const TTS_THREADS = 6;

/**
 * Read the voice device mode from the environment.
 * @param {object} [env=process.env]
 * @returns {'auto'|'cpu'|'cuda'} anything unknown counts as auto
 */
function deviceMode(env = process.env) {
  const m = String(env.ANVIL_VOICE_DEVICE || 'auto').trim().toLowerCase();
  return m === 'cpu' || m === 'cuda' ? m : 'auto';
}

/**
 * Parse the CSV that `nvidia-smi --query-gpu=uuid,memory.used,memory.total --format=csv,noheader,nounits` prints.
 * @param {string} text - nvidia-smi output
 * @returns {{uuid: string, used: number, total: number}[]} one row per card, in MiB
 */
function parseSmi(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const cols = line.split(',').map((c) => c.trim());
    if (cols.length < 3) continue;
    const used = Number(cols[1]);
    const total = Number(cols[2]);
    if (!cols[0] || !Number.isFinite(used) || !Number.isFinite(total)) continue;
    rows.push({ uuid: cols[0], used, total });
  }
  return rows;
}

/**
 * Ask nvidia-smi for one card's memory. Never throws: a missing nvidia-smi or a missing card gives null.
 * @param {string} uuid - the card to look for
 * @param {(args: string[]) => Promise<string>} [run] - runs nvidia-smi (stubbed in tests)
 * @returns {Promise<{uuid: string, used: number, total: number}|null>}
 */
async function queryCard(uuid, run = runSmi) {
  if (!uuid) return null; // no card set: nvidia-smi is not asked
  let out = '';
  try {
    out = await run(['--query-gpu=uuid,memory.used,memory.total', '--format=csv,noheader,nounits']);
  } catch {
    return null;
  }
  return parseSmi(out).find((r) => r.uuid === uuid) || null;
}

/**
 * Run nvidia-smi with a short timeout.
 * @param {string[]} args
 * @returns {Promise<string>} stdout
 */
function runSmi(args) {
  const { execFile } = require('child_process');
  return new Promise((resolve, reject) => {
    execFile('nvidia-smi', args, { timeout: 5000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/**
 * Read the speech engine from ANVIL_TTS. pocket (default) runs Pocket TTS when it is set up; kokoro keeps
 * the old behaviour and never starts the Python process.
 * @param {object} [env=process.env]
 * @returns {'pocket'|'kokoro'} anything unknown counts as pocket
 */
function ttsEngine(env = process.env) {
  return String(env.ANVIL_TTS || 'pocket').trim().toLowerCase() === 'kokoro' ? 'kokoro' : 'pocket';
}

/**
 * The retry base wait: ANVIL_VOICE_RETRY_MS when it is a positive number, else RETRY_MS.
 * @param {object} [env=process.env]
 * @returns {number} milliseconds
 */
function retryBaseMs(env = process.env) {
  const n = Number(env.ANVIL_VOICE_RETRY_MS);
  return n > 0 ? n : RETRY_MS;
}

/**
 * Wait before the next GPU attempt after a failure: the base wait times 1, 2, 4, then 6 (by failed attempts so far).
 * @param {number} base - the base wait in milliseconds
 * @param {number} fails - failed attempts so far
 * @returns {number} milliseconds
 */
function retryWaitMs(base, fails) {
  const step = RETRY_STEPS[Math.min(Math.max(fails, 1) - 1, RETRY_STEPS.length - 1)];
  return base * step;
}

/**
 * Wait before looking again while voice is busy or the card is too full.
 * @param {number} base - the base wait in milliseconds
 * @returns {number} milliseconds
 */
function busyWaitMs(base) {
  return Math.min(base, BUSY_POLL_MS);
}

/**
 * Pick the device for the voice child.
 * @param {'auto'|'cpu'|'cuda'} mode
 * @param {{libsReady: boolean, card: {used: number, total: number}|null}} state - libraries and card facts
 * @returns {{device: 'cuda'|'cpu', reason: string}}
 */
function chooseDevice(mode, { libsReady, card }) {
  if (mode === 'cpu') return { device: 'cpu', reason: 'ANVIL_VOICE_DEVICE=cpu' };
  if (!libsReady) return { device: 'cpu', reason: 'GPU libraries are not set up (scripts/setup-voice-gpu.sh)' };
  if (!card) return { device: 'cpu', reason: 'no GPU card (ANVIL_VOICE_GPU is unset, or nvidia-smi did not find it)' };
  if (mode === 'cuda') return { device: 'cuda', reason: 'ANVIL_VOICE_DEVICE=cuda' };
  const free = card.total - card.used;
  if (free < MIN_FREE_MIB) return { device: 'cpu', reason: `only ${free} MiB free on the card` };
  return { device: 'cuda', reason: `${free} MiB free on the card` };
}

/**
 * True when the card is over the desktop guard limit, so voice must leave it.
 * @param {{used: number}|null} card
 * @returns {boolean}
 */
function guardTripped(card) {
  return !!card && card.used > GUARD_MIB;
}

/**
 * True when a card passes the startup check for CUDA: enough free memory and under the guard limit.
 * Used before any GPU retry.
 * @param {{used: number, total: number}|null} card
 * @returns {boolean}
 */
function cardReady(card) {
  return chooseDevice('auto', { libsReady: true, card }).device === 'cuda' && !guardTripped(card);
}

/**
 * Environment for the CUDA child: the card pinned by UUID, PCI bus order, and the CUDA libraries first on the path.
 * @param {object} base - environment to start from
 * @param {string} uuid - the card
 * @param {string} [libsDir=CUDA_LIBS]
 * @returns {object} a new environment object
 */
function cudaEnv(base, uuid, libsDir = CUDA_LIBS) {
  const libs = base.LD_LIBRARY_PATH ? `${libsDir}:${base.LD_LIBRARY_PATH}` : libsDir;
  return {
    ...base,
    CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
    CUDA_VISIBLE_DEVICES: uuid,
    LD_LIBRARY_PATH: libs,
  };
}

/**
 * Build the command that starts the voice child. CPU: plain node with the environment as is.
 * CUDA: inside a systemd scope with a memory cap, under nice (the scope cannot set Nice itself),
 * with the CUDA variables passed through --setenv. The child lowers its own OOM score (see voice-worker.js).
 * @param {object} opts
 * @param {'cuda'|'cpu'} opts.device
 * @param {object} opts.env - environment for the child (already has the CUDA variables for cuda)
 * @param {string} opts.uuid - the card (cuda only)
 * @param {string} opts.workerFile - path to voice-worker.js (or a stand-in in tests)
 * @param {string} [opts.node=process.execPath]
 * @param {boolean} [opts.systemd=true] - false starts the child with a plain fork
 * @param {string} [opts.libsDir=CUDA_LIBS]
 * @returns {{cmd: string, args: string[], env: object, systemd: boolean}}
 */
function childPlan({ device, env, uuid, workerFile, node = process.execPath, systemd = true, libsDir = CUDA_LIBS }) {
  if (device !== 'cuda') {
    return { cmd: node, args: [workerFile], env, systemd: false };
  }
  const cuda = cudaEnv(env, uuid, libsDir);
  if (!systemd) return { cmd: node, args: [workerFile], env: cuda, systemd: false };
  const setenv = ['CUDA_DEVICE_ORDER', 'CUDA_VISIBLE_DEVICES', 'LD_LIBRARY_PATH'].map(
    (k) => `--setenv=${k}=${cuda[k]}`,
  );
  return {
    cmd: 'systemd-run',
    args: [
      '--scope',
      '--quiet',
      '-p',
      `MemoryMax=${CHILD_MEMORY_MAX}`,
      ...setenv,
      'nice',
      '-n',
      '5',
      node,
      workerFile,
    ],
    env: cuda,
    systemd: true,
  };
}

/**
 * True when the GPU libraries from scripts/setup-voice-gpu.sh are in place.
 * @param {{gpuNodeDir?: string, cudaLibs?: string, exists?: Function}} [o] - paths and an existence check (stubbed in tests)
 * @returns {boolean}
 */
function gpuLibsReady(o = {}) {
  const exists = o.exists || require('fs').existsSync;
  const nodeDir = o.gpuNodeDir || GPU_NODE_DIR;
  const libs = o.cudaLibs || CUDA_LIBS;
  return exists(path.join(nodeDir, 'sherpa-onnx-node', 'package.json')) && exists(libs);
}

/**
 * Environment for the Pocket TTS process. Offline model cache, unbuffered output. On CUDA the card is pinned by
 * UUID in PCI order. On the CPU CUDA_VISIBLE_DEVICES is empty, so torch never opens the card.
 * @param {object} base - environment to start from
 * @param {object} o
 * @param {'cuda'|'cpu'} o.device
 * @param {string} [o.uuid=DEFAULT_GPU] - the card (cuda only)
 * @param {string} [o.hfHome=POCKET_HF_HOME]
 * @returns {object} a new environment object
 */
function ttsEnv(base, { device, uuid = DEFAULT_GPU, hfHome = POCKET_HF_HOME }) {
  const env = { ...base, HF_HOME: hfHome, HF_HUB_OFFLINE: '1', PYTHONUNBUFFERED: '1' };
  if (device === 'cuda') {
    env.CUDA_DEVICE_ORDER = 'PCI_BUS_ID';
    env.CUDA_VISIBLE_DEVICES = uuid;
  } else {
    env.CUDA_VISIBLE_DEVICES = '';
  }
  return env;
}

/**
 * Build the command that starts the Pocket TTS process: `python -I server/voice-tts.py --device <d> --voice <v>`.
 * CPU: under nice, with --threads. CUDA: inside a systemd scope with a memory cap and the card pinned, under nice
 * (the scope cannot set Nice itself), with the variables also passed through --setenv. Plain python when systemd is off.
 * The Python process lowers its own OOM score on CUDA (see voice-tts.py).
 * @param {object} opts
 * @param {'cuda'|'cpu'} opts.device
 * @param {object} [opts.env=process.env] - base environment
 * @param {string} [opts.uuid=DEFAULT_GPU] - the card (cuda only)
 * @param {string} [opts.voice=TTS_VOICE]
 * @param {string} [opts.python=TTS_PYTHON]
 * @param {string} [opts.script=TTS_SCRIPT]
 * @param {string} [opts.hfHome=POCKET_HF_HOME]
 * @param {boolean} [opts.systemd=true] - false starts the CUDA process with a plain start
 * @returns {{cmd: string, args: string[], env: object, systemd: boolean}}
 */
function ttsPlan({
  device,
  env = process.env,
  uuid = DEFAULT_GPU,
  voice = TTS_VOICE,
  python = TTS_PYTHON,
  script = TTS_SCRIPT,
  hfHome = POCKET_HF_HOME,
  systemd = true,
}) {
  const base = ttsEnv(env, { device, uuid, hfHome });
  const args = ['-I', script, '--device', device, '--voice', voice];
  if (device !== 'cuda') {
    return { cmd: 'nice', args: ['-n', '5', python, ...args, '--threads', String(TTS_THREADS)], env: base, systemd: false };
  }
  if (!systemd) return { cmd: python, args, env: base, systemd: false };
  const names = ['CUDA_DEVICE_ORDER', 'CUDA_VISIBLE_DEVICES', 'HF_HOME', 'HF_HUB_OFFLINE', 'PYTHONUNBUFFERED'];
  const setenv = names.map((k) => `--setenv=${k}=${base[k]}`);
  return {
    cmd: 'systemd-run',
    args: ['--scope', '--quiet', '-p', `MemoryMax=${CHILD_MEMORY_MAX}`, ...setenv, 'nice', '-n', '5', python, ...args],
    env: base,
    systemd: true,
  };
}

/**
 * True when the Pocket TTS files are in place: the Python, server/voice-tts.py and the model folder.
 * @param {{python?: string, script?: string, hfHome?: string, exists?: Function}} [o] - paths and an existence check (stubbed in tests)
 * @returns {boolean}
 */
function ttsReady(o = {}) {
  const exists = o.exists || require('fs').existsSync;
  return (
    exists(o.python || TTS_PYTHON) && exists(o.script || TTS_SCRIPT) && exists(o.hfHome || POCKET_HF_HOME)
  );
}

module.exports = {
  DEFAULT_GPU,
  MIN_FREE_MIB,
  GUARD_MIB,
  GUARD_MS,
  RETRY_MS,
  RETRY_STEPS,
  BUSY_POLL_MS,
  GPU_NODE_DIR,
  CUDA_LIBS,
  POCKET_DIR,
  TTS_PYTHON,
  POCKET_HF_HOME,
  TTS_SCRIPT,
  TTS_VOICE,
  TTS_THREADS,
  deviceMode,
  ttsEngine,
  retryBaseMs,
  retryWaitMs,
  busyWaitMs,
  parseSmi,
  queryCard,
  runSmi,
  chooseDevice,
  guardTripped,
  cardReady,
  cudaEnv,
  childPlan,
  gpuLibsReady,
  ttsEnv,
  ttsPlan,
  ttsReady,
};
