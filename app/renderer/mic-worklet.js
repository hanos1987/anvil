'use strict';
// Anvil mic worklet: runs on the audio thread. Turns the microphone's native sample rate into
// 16 kHz mono Float32 frames of 320 samples (20 ms) and posts them to the page, together with the
// frame's loudness for the level meter. It does nothing until the page sends {active: true}.
class AnvilMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.ratio = sampleRate / 16000; // input samples per output sample (may be fractional)
    this.phase = 0;
    this.acc = 0;
    this.cnt = 0;
    this.frame = new Float32Array(320);
    this.n = 0;
    this.port.onmessage = (e) => {
      if (e.data && typeof e.data.active === 'boolean') {
        this.active = e.data.active;
        this.phase = 0; this.acc = 0; this.cnt = 0; this.n = 0;
      }
    };
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!this.active || !ch) return true;
    for (let i = 0; i < ch.length; i++) {
      // Box-filter downsample: average every input sample that falls into one output slot.
      this.acc += ch[i];
      this.cnt++;
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        this.frame[this.n++] = this.acc / this.cnt;
        this.acc = 0;
        this.cnt = 0;
        if (this.n === this.frame.length) {
          let sum = 0;
          for (let k = 0; k < this.n; k++) sum += this.frame[k] * this.frame[k];
          this.port.postMessage({ pcm: this.frame, rms: Math.sqrt(sum / this.n) }, [this.frame.buffer]);
          this.frame = new Float32Array(320);
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('anvil-mic', AnvilMic);
