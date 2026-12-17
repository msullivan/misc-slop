// node --test tests_server/*.test.js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Announcer, currentNoise } from '../public/monitor-core.js';

const T = 1_800_000_000_000;
const noise = (id, from, to = null, more = {}) => ({ id, kind: 'noise', start_ms: T + from * 1000, end_ms: to === null ? null : T + to * 1000, start_known: true, end_known: to === null ? null : true, reason: null, ...more });
const listening = { state: 'listening', clock_offset_ms: 0 };
const at = (now, records, status = listening) => ({ now: T + now * 1000, records, status });
const titles = ({ notices }) => notices.map((n) => n.title);

test('a noise is announced when it starts and when it stops, once each', () => {
  const a = new Announcer();
  assert.deepEqual(titles(a.update(at(0, []), 0)), []);
  assert.deepEqual(titles(a.update(at(5, [noise('x', 4)]), 0)), ['Noise started']);
  assert.deepEqual(titles(a.update(at(6, [noise('x', 4)]), 0)), []);
  assert.deepEqual(titles(a.update(at(70, [noise('x', 4, 69)]), 0)), ['Noise stopped after 1 min 5 s']);
  assert.deepEqual(titles(a.update(at(71, [noise('x', 4, 69)]), 0)), []);
});

test('history is not news, after a reload either', () => {
  const first = new Announcer();
  assert.deepEqual(titles(first.update(at(100, [noise('old', 1, 50), noise('x', 90)]), 0)), ['Noise started']);
  const second = new Announcer(first.started);
  assert.deepEqual(titles(second.update(at(110, [noise('old', 1, 50), noise('x', 90)]), 0)), []);
  assert.deepEqual(titles(second.update(at(120, [noise('old', 1, 50), noise('x', 90, 119)]), 0)), ['Noise stopped after 29 s']);
  const third = new Announcer(second.started);
  assert.deepEqual(titles(third.update(at(130, [noise('x', 90, 119)]), 0)), []);
});

test('a backlog from before the page was opened is not announced', () => {
  const a = new Announcer();
  a.update(at(100, [], { state: 'unregistered' }), 0);
  assert.deepEqual(titles(a.update(at(110, [noise('x', 10, 50), noise('y', 60, 105)]), 0)), ['Noise stopped after 45 s']);
});

test('short noises are left out, and the server is asked to answer in time', () => {
  const a = new Announcer();
  a.update(at(0, []), 30_000);
  const early = a.update(at(5, [noise('x', 4)]), 30_000);
  assert.deepEqual([titles(early), early.until], [[], T + 34_000]);
  assert.deepEqual(titles(a.update(at(20, [noise('x', 4, 19)]), 30_000)), []);
  assert.deepEqual(titles(a.update(at(21, [noise('x', 4, 19)]), 0)), [], 'nor when the setting is changed later');
  a.update(at(25, [noise('y', 24)]), 30_000);
  const due = a.update(at(54, [noise('y', 24)]), 30_000);
  assert.deepEqual([titles(due), due.until], [['Noise started'], null]);
  assert.deepEqual(titles(a.update(at(60, [noise('y', 24, 55)]), 30_000)), ['Noise stopped after 31 s']);
});

test('a device clock that is off is allowed for', () => {
  const a = new Announcer();
  const status = { state: 'listening', clock_offset_ms: 3600_000 };
  a.update(at(0, [], status), 10_000);
  assert.equal(a.update(at(5, [noise('x', 4 - 3600)], status), 10_000).until, T + 14_000);
});

test('what happened during an outage comes as one notification', () => {
  const a = new Announcer();
  a.update(at(0, []), 0);
  const { notices } = a.update(at(1000, [noise('x', 10, 20), noise('y', 30, 70), noise('z', 900)]), 0);
  assert.equal(notices.length, 1);
  assert.match(notices[0].title + notices[0].body, /^Noise started.*2 noises have come and gone/);
});

test('trouble is announced when it begins, not when the page is opened', () => {
  const silent = { state: 'silent', last_seen_ms: T };
  const a = new Announcer();
  assert.deepEqual(titles(a.update(at(0, [], silent), 0)), []);
  assert.deepEqual(titles(a.update(at(1, []), 0)), []);
  const { notices } = a.update(at(2, [noise('x', 1)], silent), 0);
  assert.equal(notices[0].title, 'Device not heard from');
  assert.match(notices[0].body, /A noise was running/);
  assert.deepEqual(titles(a.update(at(3, [], silent), 0)), []);
  assert.deepEqual(titles(a.update(at(4, [], { state: 'interrupted', reason: 'starting' }), 0)), []);
  assert.deepEqual(titles(a.update(at(5, [], { state: 'interrupted', reason: 'mic-muted', since_ms: T }), 0)), ['The device is not listening']);
  assert.deepEqual(titles(a.update(at(6, [], { state: 'ended', since_ms: T }), 0)), ['Listening was stopped']);
});

test('a noise whose end is unknown', () => {
  const a = new Announcer();
  a.update(at(0, []), 0);
  assert.deepEqual(titles(a.update(at(9, [noise('x', 1, 8, { end_known: false, reason: 'lost' })]), 0)), ['Lost track of the noise']);
  assert.equal(currentNoise([noise('left open', 1), noise('newer', 5, 6)]), null);
});
