/* Same-origin AudioWorkletProcessor for Kesoku live voice dictation.
 * Downsamples arbitrary hardware rates (48 kHz, 44.1 kHz, 24 kHz, 16 kHz, etc.)
 * to 16 kHz mono 16-bit signed little-endian PCM in 100 ms chunks (1600 samples). */

const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 1600;
const MIN_FLUSH_SAMPLES = 160;
const LOWPASS_CUTOFF_HZ = 7200;

class KesokuSttProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._inRate = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;
    this._ratio = this._inRate / TARGET_RATE;
    this._needsLowpass = this._inRate > TARGET_RATE;
    if (this._needsLowpass) {
      const dt = 1 / this._inRate;
      const rc = 1 / (2 * Math.PI * LOWPASS_CUTOFF_HZ);
      this._lpAlpha = dt / (rc + dt);
    } else {
      this._lpAlpha = 1;
    }
    this._lpPrev = 0;
    this._hasPrev = false;
    this._prevSample = 0;
    this._phase = 0;
    this._out = new Int16Array(CHUNK_SAMPLES);
    this._outIdx = 0;
    this._energySum = 0;
    this._stopped = false;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'flush') {
        this._flush();
        this._stopped = true;
        this.port.postMessage({ type: 'flushed' });
      }
    };
  }

  _emit(sampleCount) {
    const slice = sampleCount === CHUNK_SAMPLES ? this._out.slice(0) : this._out.slice(0, sampleCount);
    const rms = sampleCount > 0 ? Math.min(1, Math.sqrt(this._energySum / sampleCount)) : 0;
    this._outIdx = 0;
    this._energySum = 0;
    const buf = slice.buffer;
    this.port.postMessage({ type: 'pcm', pcm: buf, rms }, [buf]);
  }

  _pushOut(sample) {
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    this._energySum += clamped * clamped;
    this._out[this._outIdx++] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    if (this._outIdx >= CHUNK_SAMPLES) {
      this._emit(CHUNK_SAMPLES);
    }
  }

  _flush() {
    if (this._outIdx >= MIN_FLUSH_SAMPLES) {
      this._emit(this._outIdx);
    } else {
      this._outIdx = 0;
      this._energySum = 0;
    }
  }

  process(inputs) {
    if (this._stopped) return false;
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) return true;

    const n = ch0.length;
    if (this._inRate === TARGET_RATE) {
      for (let i = 0; i < n; i++) {
        this._pushOut(ch0[i]);
      }
      return true;
    }

    const alpha = this._lpAlpha;
    let lp = this._lpPrev;
    let prev = this._prevSample;
    let hasPrev = this._hasPrev;
    let phase = this._phase;
    const ratio = this._ratio;

    for (let i = 0; i < n; i++) {
      let s = ch0[i];
      if (this._needsLowpass) {
        lp = lp + alpha * (s - lp);
        s = lp;
      }
      if (!hasPrev) {
        prev = s;
        hasPrev = true;
        continue;
      }
      while (phase <= 1) {
        const interp = prev + (s - prev) * phase;
        this._pushOut(interp);
        phase += ratio;
      }
      phase -= 1;
      prev = s;
    }

    this._lpPrev = lp;
    this._prevSample = prev;
    this._hasPrev = hasPrev;
    this._phase = phase;
    return true;
  }
}

registerProcessor('kesoku-stt-processor', KesokuSttProcessor);
