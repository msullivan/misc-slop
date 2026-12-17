// Hours of synthetic audio, at a low sample rate to keep the wait to a minute or so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOM, listen, near } from './listen.js';
import { during, hiss, mix, room, white } from './synth.js';

test('a background drifting slowly up and down logs nothing', () => {
  // 10 dB up and back over four hours
  const src = white(ROOM, 9);
  const drift = (t) => src() * 10 ** ((5 * (1 - Math.cos((2 * Math.PI * t) / 14400))) / 20);
  const { log } = listen(drift, 14400, { rate: 16000 });
  assert.deepEqual(log.map((e) => e.type), ['learned']);
});

test('a leak lasting hours stays one open event until it stops', () => {
  const leak = [600, 600 + 5 * 3600];
  const { runs, detector } = listen(mix(room(ROOM, 16000, 1), during([leak], hiss(-55, 16000, 2))), leak[1] + 300, { rate: 16000 });
  near(runs, [leak]);
  assert.ok(detector.frames.length <= 240);
});
