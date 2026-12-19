#!/usr/bin/env node
/**
 * fake-voice-child.js
 * Stand-in for the voice child process in tests. It answers 'init' as if a CUDA build had loaded,
 * and then either dies on the first request (FAKE_VOICE_MODE=die, to test the restart to the CPU)
 * or stays alive and ignores everything (FAKE_VOICE_MODE=stay, to test the card guard).
 * FAKE_VOICE_MODE=failinit refuses to load (a GPU that will not start), and FAKE_VOICE_MODE=hanginit
 * never answers 'init' (a GPU load still pending when the test closes voice).
 * 'generate' answers with a short silent clip, so speech can be counted in tests.
 * It never touches a GPU. Run only by test/voice.test.js, through voice.js's launch hooks.
 */
const mode = process.env.FAKE_VOICE_MODE || 'stay';

process.on('disconnect', () => process.exit(0));

process.on('message', (msg) => {
  if (msg.op === 'init') {
    if (mode === 'hanginit') return;
    if (mode === 'failinit') {
      process.send({ id: msg.id, ok: false, error: 'fake GPU load failed' });
      return;
    }
    process.send({ id: msg.id, ok: true, loadMs: { asr: 0, vad: 0, tts: 0 }, device: msg.device });
    return;
  }
  if (mode === 'die') process.exit(9);
  if (msg.op === 'generate') {
    // Silence: 0.05 s at 16 kHz per sentence.
    process.send({ id: msg.id, ok: true, samples: new Array(800).fill(0), sampleRate: 16000 });
    return;
  }
  process.send({ id: msg.id, ok: true });
});
