import test from 'node:test';
import assert from 'node:assert/strict';
import { FeatureExtractor } from '../public/js/features.js';
import { RATE, ROOM, listen, near } from './listen.js';
import { bangs, during, echoing, hiss, lowpassed, mix, room, speech, white } from './synth.js';

test('features: a sine lands in its band at its level', () => {
  for (const rate of [16000, 24000, 44100, 48000, 96000]) {
    const fx = new FeatureExtractor(rate);
    const frames = [];
    const samples = Float32Array.from({ length: rate * 2 }, (_, i) => 0.1 * Math.sin((2 * Math.PI * 1200 * i) / rate));
    fx.push(samples, (f) => frames.push(f));
    const { floors, rms, dur } = frames[1];
    assert.ok(Math.abs(floors[1] - -23) < 0.3, `${rate}: ${floors}`);
    assert.ok(Math.abs(rms - -23) < 0.3);
    floors.forEach((db, b) => b !== 1 && assert.ok(db < -60, `${rate} band ${b}: ${db}`));
    assert.ok(dur > 400 && dur < 600);
  }
});

test('a quiet room logs nothing', () => {
  const { log } = listen(room(ROOM, RATE, 1), 600);
  assert.deepEqual(log.map((e) => e.type), ['learned']);
});

test('a steady hiss is logged with its true start and end', () => {
  for (const db of [-66, -60, -50, -35]) {
    const { runs, log } = listen(mix(room(ROOM, RATE, 1), during([[60, 150]], hiss(db, RATE, 2))), 200);
    near(runs, [[60, 150]]);
    assert.equal(log.at(-1).event.startKnown, true);
    assert.equal(log.at(-1).event.endReason, 'stopped');
  }
});

test('speech and bangs log nothing', () => {
  for (const seed of [3, 4, 5]) {
    const { runs, starts } = listen(
      mix(room(ROOM, RATE, 1), during([[25, 600]], mix(speech(-30, RATE, seed), bangs(-20, 20, RATE, seed + 10)))), 600);
    assert.deepEqual([starts, runs], [[], []]);
  }
});

test('speech in an echoing room logs nothing, and a hiss in it is still caught', () => {
  for (const [db, seed] of [[-40, 3], [-30, 4], [-25, 5]]) {
    const talk = () => mix(room(ROOM, RATE, 1), during([[25, 300]], echoing(speech(db, RATE, seed), RATE, seed)));
    assert.deepEqual(listen(talk(), 320).starts, [], `${db} dB`);
    const { starts } = listen(mix(talk(), during([[100, 200]], hiss(-45, RATE, 2))), 320);
    near([starts], [[100]], 6); // talk just before can pull it early
  }
});

test('an unsteady noise that goes on and on is logged all the same', () => {
  const src = hiss(-45, RATE, 2);
  const sputter = (t) => src() * (Math.sin(t * 2.1) + Math.sin(t * 1.3) > 0 ? 1 : 0.2);
  near(listen(mix(room(ROOM, RATE, 1), during([[40, 160]], sputter)), 200).runs, [[40, 160]], 2);
});

test('a hiss under speech and bangs is one run with the right times', () => {
  for (const seed of [6, 7, 8, 9]) {
    const { runs } = listen(
      mix(room(ROOM, RATE, 1), during([[100, 200]], hiss(-48, RATE, 2)), during([[40, 260]], mix(speech(-35, RATE, seed), bangs(-20, 20, RATE, seed)))), 280);
    near(runs, [[100, 200]], 3);
  }
});

test('strong low-frequency rumble logs nothing, and does not hide a hiss', () => {
  const rumble = during([[40, 300]], lowpassed(-25, 60, RATE, 8, 3));
  assert.deepEqual(listen(mix(room(ROOM, RATE, 1), rumble), 340).starts, []);
  near(listen(mix(room(ROOM, RATE, 1), rumble, during([[100, 200]], hiss(-50, RATE, 2))), 340).runs, [[100, 200]]);
});

test('repeated 30 s refills are logged separately', () => {
  const spans = Array.from({ length: 10 }, (_, i) => [60 + i * 180, 90 + i * 180]);
  near(listen(mix(room(ROOM, RATE, 1), during(spans, hiss(-52, RATE, 2))), 1900).runs, spans);
});

test('sounds shorter than the persistence setting are ignored, longer ones kept', () => {
  const spans = [[40, 46], [60, 75], [100, 130]];
  const source = () => mix(room(ROOM, RATE, 1), during(spans, hiss(-45, RATE, 2)));
  near(listen(source(), 160).runs, spans.slice(1));
  near(listen(source(), 160, { config: { persistSec: 3 } }).runs, spans);
  near(listen(source(), 160, { config: { persistSec: 20 } }).runs, spans.slice(2));
});

test('brief dips do not split a run', () => {
  const spans = [[60, 80], [83, 100], [101, 140]];
  near(listen(mix(room(ROOM, RATE, 1), during(spans, hiss(-48, RATE, 2))), 180).runs, [[60, 140]]);
});

test('the trigger setting decides how faint a hiss counts', () => {
  const faint = () => mix(white(ROOM, 1), during([[60, 120]], white(ROOM + 1, 2))); // about 3.5 dB up
  assert.deepEqual(listen(faint(), 160).runs, []);
  near(listen(faint(), 160, { config: { triggerDb: 2.5 } }).runs, [[60, 120]]);
});

test('a flush that settles into a trickle is one run', () => {
  const source = mix(room(ROOM, RATE, 1), during([[60, 72]], hiss(-25, RATE, 2)), during([[72, 130]], hiss(-52, RATE, 3)));
  near(listen(source, 170).runs, [[60, 130]]);
});

test('a small change in the room during a loud event does not hold it open', () => {
  const source = mix(white(ROOM, 1), during([[60, 160]], hiss(-38, RATE, 2)), during([[100, 999]], white(ROOM + 0.5, 3)));
  near(listen(source, 220).runs, [[60, 160]]);
});

test('started with the noise running: says so when it stops, then catches its return', () => {
  const { log, runs } = listen(mix(room(ROOM, RATE, 1), during([[0, 90], [200, 260]], hiss(-45, RATE, 2))), 300);
  assert.equal(log[1].type, 'quieter');
  assert.ok(Math.abs(log[1].at / 1000 - 90) < 1);
  near(runs, [[200, 260]]);
});

test('commotion while learning does not spoil the background', () => {
  const source = mix(room(ROOM, RATE, 1), during([[0, 10]], mix(speech(-30, RATE, 3), hiss(-40, RATE, 4))), during([[60, 100]], hiss(-52, RATE, 2)));
  near(listen(source, 140).runs, [[60, 100]]);
});

test('"new normal" closes the event and accepts the noise; interruption is not an end', () => {
  const source = () => mix(room(ROOM, RATE, 1), during([[60, 999]], hiss(-45, RATE, 2)));
  let done = false;
  const act = (what) => {
    done = false;
    const extra = [];
    const { log } = listen(source(), 200, { perFrame: (t, d) => { if (!done && t > 100) { done = true; extra.push(...what(d, t * 1000)); } } });
    return { extra, after: log.filter((e) => e.type === 'start').length };
  };
  const normal = act((d, t) => d.relearn(t));
  assert.equal(normal.extra[0].event.endReason, 'new-normal');
  assert.equal(normal.after, 1);

  const lost = act((d) => d.interrupt());
  assert.equal(lost.extra[0].event.endReason, 'lost');
  assert.ok(Math.abs(lost.extra[0].event.end - 100000) < 1000);
  assert.equal(lost.after, 2); // picked up again at once, as a noise already running
});

test('works from a 16 kHz microphone', () => {
  near(listen(mix(room(ROOM, 16000, 1), during([[60, 100]], hiss(-50, 16000, 2))), 140, { rate: 16000 }).runs, [[60, 100]]);
});
