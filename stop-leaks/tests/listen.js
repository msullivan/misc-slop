import assert from 'node:assert/strict';
import { FeatureExtractor } from '../public/js/features.js';
import { Detector } from '../public/js/detector.js';

export const RATE = 48000;
export const ROOM = -60; // a quiet room as a tablet microphone might hear it

// Runs a sound through features and detector, block by block as the worklet
// does. Times come back in seconds from the start of the sound.
export function listen(source, seconds, { rate = RATE, config, perFrame } = {}) {
  const fx = new FeatureExtractor(rate);
  const detector = new Detector(config);
  const log = [];
  const block = new Float32Array(1024);
  let t = 0;
  const emit = (frame) => {
    t += frame.dur;
    for (const e of detector.push({ t, ...frame })) log.push(e);
    perFrame?.(t / 1000, detector);
  };
  let n = 0;
  while (n < seconds * rate) {
    for (let i = 0; i < block.length; i++) block[i] = source(n++ / rate);
    fx.push(block, emit);
  }
  return {
    log,
    detector,
    starts: log.filter((e) => e.type === 'start').map((e) => e.event.start / 1000),
    runs: log.filter((e) => e.type === 'end').map((e) => [e.event.start / 1000, e.event.end / 1000]),
  };
}

export function near(actual, expected, tolerance = 1) {
  const show = JSON.stringify(actual);
  assert.equal(actual.length, expected.length, `expected ${JSON.stringify(expected)}, got ${show}`);
  actual.forEach((run, i) =>
    run.forEach((v, j) => assert.ok(Math.abs(v - expected[i][j]) <= tolerance, `expected ${JSON.stringify(expected)}, got ${show}`)));
}
