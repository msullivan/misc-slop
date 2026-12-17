// Audio samples in, two compact feature frames a second out.
//
// This one file is both an ordinary module (the Node tests import it) and the
// AudioWorklet module the page loads, so the tests exercise exactly the DSP the
// tablet runs.
//
// What a frame carries is chosen for spotting a quiet, steady hiss:
//  - Power is split into bands and everything below 400 Hz is ignored, so
//    traffic and plumbing rumble cannot hide (or imitate) running water.
//  - Each band reports the 20th percentile of its short-term power over the
//    half second, its "floor". A steady sound raises the floor; speech, steps
//    and bangs have gaps between them and mostly do not.

// Band edges in Hz. Bands the sample rate cannot carry are left out.
const EDGES = [400, 800, 1600, 3200, 6000, 10000, 16000];
const FRAME_SEC = 0.5;
const FLOOR_QUANTILE = 0.2;
// Below this a band is treated as empty, so that the difference between "almost
// digital silence" and "digital silence" never looks like a big jump.
const MIN_DB = -105;

const toDb = (power) => 10 * Math.log10(power + 1e-30);

export class FeatureExtractor {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    // About 40 ms of audio per transform whatever the sample rate.
    this.size = 2 ** Math.round(Math.log2(sampleRate * 0.043));
    this.hop = this.size / 2;
    this.hopsPerFrame = Math.round((FRAME_SEC * sampleRate) / this.hop);
    this.frameMs = (1000 * this.hopsPerFrame * this.hop) / sampleRate;

    const n = this.size;
    this.window = new Float32Array(n);
    let windowPower = 0;
    for (let i = 0; i < n; i++) {
      this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
      windowPower += this.window[i] ** 2;
    }
    this.scale = 2 / (n * windowPower); // bin power -> mean square

    const binHz = sampleRate / n;
    this.bands = [];
    for (let b = 0; b + 1 < EDGES.length; b++) {
      if (EDGES[b + 1] > sampleRate * 0.48) break;
      this.bands.push([Math.round(EDGES[b] / binHz), Math.round(EDGES[b + 1] / binHz)]);
    }

    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = -Math.sin((2 * Math.PI * i) / n);
    }
    const bits = Math.log2(n);
    this.reversed = new Uint16Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      this.reversed[i] = r;
    }
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);

    this.ring = new Float32Array(n);
    this.ringPos = 0;
    this.sinceHop = 0;
    this.hops = 0;
    this.history = this.bands.map(() => new Float32Array(this.hopsPerFrame));
    this.sumSquares = 0;
    this.allZero = true;
  }

  // Feed samples; calls emit(frame) each time a half second completes.
  //   floors: dBFS per band     rms: dBFS, whole signal, bangs included
  //   dur: ms of audio covered  silent: every single sample was exactly zero,
  //                             which no working microphone produces
  push(samples, emit) {
    const n = this.size;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      if (s !== 0) this.allZero = false;
      this.sumSquares += s * s;
      this.ring[this.ringPos] = s;
      this.ringPos = (this.ringPos + 1) & (n - 1);
      if (++this.sinceHop === this.hop) {
        this.sinceHop = 0;
        this._transform();
        if (++this.hops === this.hopsPerFrame) emit(this._frame());
      }
    }
  }

  _transform() {
    const { re, im, size: n } = this;
    for (let i = 0; i < n; i++) {
      const j = this.reversed[i];
      re[j] = this.ring[(this.ringPos + i) & (n - 1)] * this.window[i];
      im[j] = 0;
    }
    for (let len = 2; len <= n; len *= 2) {
      const half = len / 2;
      const step = n / len;
      for (let start = 0; start < n; start += len) {
        for (let k = 0; k < half; k++) {
          const a = start + k;
          const b = a + half;
          const c = this.cos[k * step];
          const d = this.sin[k * step];
          const tr = re[b] * c - im[b] * d;
          const ti = re[b] * d + im[b] * c;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    for (let b = 0; b < this.bands.length; b++) {
      const [lo, hi] = this.bands[b];
      let power = 0;
      for (let k = lo; k < hi; k++) power += re[k] * re[k] + im[k] * im[k];
      this.history[b][this.hops] = power * this.scale;
    }
  }

  _frame() {
    const floors = this.history.map((h) => {
      h.sort();
      return Math.max(MIN_DB, toDb(h[Math.floor(FLOOR_QUANTILE * (h.length - 1))]));
    });
    const samples = this.hopsPerFrame * this.hop;
    const frame = {
      dur: this.frameMs,
      floors,
      rms: Math.max(-120, toDb(this.sumSquares / samples)),
      silent: this.allZero,
    };
    this.hops = 0;
    this.sumSquares = 0;
    this.allZero = true;
    return frame;
  }
}

// Inside an AudioWorklet, also register the processor. Frames are stamped with
// the wall clock here, on the audio thread, so their times stay right even if
// the page's own timers are throttled or its main thread stalls.
if (typeof registerProcessor === 'function') {
  registerProcessor(
    'noise-features',
    class extends AudioWorkletProcessor {
      constructor() {
        super();
        this.extractor = new FeatureExtractor(sampleRate);
        this.emit = (frame) => this.port.postMessage({ t: Date.now(), ...frame });
        this.stopped = false;
        this.port.onmessage = () => { this.stopped = true; };
      }
      process(inputs) {
        const channel = inputs[0][0]; // absent when the microphone is gone
        if (channel) this.extractor.push(channel, this.emit);
        return !this.stopped;
      }
    },
  );
}
