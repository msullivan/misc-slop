// Synthetic bathroom sounds for the tests. Everything is seeded, so a failure
// is repeatable.

export function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const amp = (db) => 10 ** (db / 20);

// A source is (t seconds) => sample, called once per sample in order.
// Levels are RMS in dBFS.

export function white(db, seed) {
  const rnd = random(seed);
  const a = amp(db) * Math.sqrt(3);
  return () => a * (2 * rnd() - 1);
}

// One-pole filtered noise, scaled to the level asked for.
export function lowpassed(db, cutoff, rate, seed, poles = 1) {
  const src = white(0, seed);
  const k = 1 - Math.exp((-2 * Math.PI * cutoff) / rate);
  const state = new Float64Array(poles);
  const step = () => {
    let v = src();
    for (let p = 0; p < poles; p++) v = state[p] += k * (v - state[p]);
    return v;
  };
  let power = 0;
  for (let i = 0; i < 20000; i++) power += step() ** 2 / 20000;
  const g = amp(db) / Math.sqrt(power);
  return () => g * step();
}

// Running water: noise with the bottom taken off.
export function hiss(db, rate, seed) {
  const src = white(0, seed);
  const k = 1 - Math.exp((-2 * Math.PI * 1500) / rate);
  let low = 0;
  const g = amp(db) * 1.25;
  return () => {
    const v = src();
    low += k * (v - low);
    return g * (v - low);
  };
}

// A quiet room: mostly low, with a little microphone hiss.
export function room(db, rate, seed) {
  const low = lowpassed(db, 300, rate, seed);
  const self = white(db - 12, seed + 1);
  return () => low() + self();
}

// Sentences of syllables (buzzy vowels, noisy consonants) with breaths between.
export function speech(db, rate, seed) {
  const rnd = random(seed);
  const a = amp(db) * 2;
  let left = 0;
  let total = 1;
  let kind = 'pause';
  let syllables = 0;
  let pitch = 120;
  let phase = 0;
  return () => {
    if (left-- <= 0) {
      if (syllables-- <= 0) {
        syllables = 5 + Math.floor(rnd() * 15);
        kind = 'pause';
        total = rate * (0.3 + rnd() * 0.9);
      } else {
        kind = kind === 'vowel' ? (rnd() < 0.6 ? 'consonant' : 'stop') : 'vowel';
        total = rate * (kind === 'vowel' ? 0.08 + rnd() * 0.14 : 0.04 + rnd() * 0.08);
        pitch = 90 + rnd() * 80;
      }
      left = total;
    }
    if (kind === 'pause' || kind === 'stop') return 0;
    const envelope = Math.sin((Math.PI * left) / total);
    if (kind === 'consonant') return a * 0.4 * envelope * (2 * rnd() - 1);
    phase += pitch / rate;
    phase -= Math.floor(phase);
    return a * envelope * (2 * phase - 1);
  };
}

// Bangs and clatter: decaying noise at random moments, `rate_` per minute.
export function bangs(db, perMinute, rate, seed) {
  const rnd = random(seed);
  let level = 0;
  return () => {
    if (rnd() < perMinute / 60 / rate) level = amp(db) * 4 * (0.3 + rnd());
    level *= 1 - 1 / (0.08 * rate);
    return level * (2 * rnd() - 1);
  };
}

// The source in a hard-walled room: sound dies away over `seconds` (by 60 dB),
// filling in the gaps that dry speech has.
export function echoing(source, rate, seed, seconds = 0.6) {
  const rnd = random(seed);
  const decay = 10 ** (-6 / (seconds * rate));
  let energy = 0;
  return (t) => {
    const s = source(t);
    energy = energy * decay + s * s * (1 - decay);
    return s + Math.sqrt(3 * energy) * 0.7 * (2 * rnd() - 1);
  };
}

// source, but only during the given [from, to] spans (seconds).
export function during(spans, source) {
  return (t) => (spans.some(([a, b]) => t >= a && t < b) ? source(t) : 0);
}

export function mix(...sources) {
  return (t) => {
    let v = 0;
    for (const s of sources) v += s(t);
    return v;
  };
}

export const render = (source, rate, seconds) =>
  Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => source(i / rate));
