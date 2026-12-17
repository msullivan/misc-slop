// The log itself: what is written when things start, stop, break and restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Recorder } from '../public/js/recorder.js';
import { Store, toCsv } from '../public/js/store.js';

// Stands in for database.js, keeping copies as the real one does.
class FakeDatabase {
  map = new Map();
  set(k, v) { this.map.set(k, JSON.stringify(v)); }
  delete(k) { this.map.delete(k); }
  load() { return new Map([...this.map].map(([k, v]) => [k, JSON.parse(v)])); }
}

const T0 = Date.UTC(2026, 0, 1, 22);

// One page load. feed(from, to, db) plays a steady sound, times in seconds.
function page(database, options) {
  const store = new Store(database, database.load(), options?.max);
  const recorder = new Recorder(store, { triggerDb: 5, persistSec: 10 });
  const feed = (from, to, db, extra) => {
    for (let t = from + 0.5; t <= to; t += 0.5) {
      const jitter = Math.sin(t * 7) * 0.3;
      recorder.frame({ t: T0 + t * 1000, dur: 500, floors: [db, db, db].map((v) => v + jitter), ...extra });
    }
  };
  const log = () => store.records.map(({ kind, start, end, reason, note, endReason, startKnown }) =>
    [kind, (start - T0) / 1000, end === null ? null : (end - T0) / 1000, reason ?? note ?? `${startKnown ? 'known' : 'before'}/${endReason}`]);
  return { store, recorder, feed, log };
}
const QUIET = -70;
const LEAK = -50;

test('a run is logged live and completed when it stops', () => {
  const p = page(new FakeDatabase());
  p.recorder.start(T0);
  p.feed(0, 100, QUIET);
  const changes = [];
  p.store.subscribe((change, r) => changes.push([change, r]));
  p.feed(100, 130, LEAK);
  assert.deepEqual(p.log().at(-1), ['noise', 100, null, 'known/null']);
  assert.equal(p.store.records.at(-1).endKnown, null);
  p.feed(130, 200, QUIET);
  assert.equal(p.store.records.at(-1).endKnown, true);
  // everything a subscriber needs: one open, updates, one close, one id
  assert.match(changes.map(([c]) => c).join(' '), /^open( update)+ close$/);
  assert.equal(new Set(changes.map(([, r]) => r.id)).size, 1);
  assert.deepEqual(changes.at(-1)[1], JSON.parse(JSON.stringify(p.store.records.at(-1))));
  assert.deepEqual(p.log(), [['note', 0, 0, 'started'], ['note', 0, 20, 'learned'], ['noise', 100, 130, 'known/stopped']]);
});

test('a crash during a run: end marked unknown, gap logged, leak not learned as normal', () => {
  const database = new FakeDatabase();
  const a = page(database);
  a.recorder.start(T0);
  a.feed(0, 100, QUIET);
  a.feed(100, 200, LEAK);
  // power gone at 200 s without a word; back at 900 s with the leak still running
  const { id } = a.store.records.at(-1);
  const b = page(database);
  assert.equal(b.store.records.at(-2).id, id);
  const [noise, gap] = b.log().slice(-2);
  assert.deepEqual(noise.slice(0, 2), ['noise', 100]);
  assert.ok(noise[2] > 194 && noise[2] <= 200, `${noise}`);
  assert.equal(noise[3], 'known/lost');
  assert.equal(b.store.records.at(-2).endKnown, false);
  assert.deepEqual(gap, ['gap', noise[2], null, 'page-closed']);
  assert.equal(b.store.live.wanted, true);
  b.recorder.start(T0 + 900000);
  b.feed(900, 950, LEAK);
  b.feed(950, 980, QUIET);
  assert.deepEqual(b.log().slice(-2), [['gap', noise[2], 900, 'page-closed'], ['noise', 900, 950, 'before/stopped']]);
  const csv = toCsv(b.store.records).split('\r\n');
  assert.match(csv.find((l) => l.includes('lost')), /,yes,no,/);
  assert.match(csv.at(-2), /,noise,.*,50\.0,no,yes,/);
});

test('a stop and restart is a gap, and learns the background again', () => {
  const p = page(new FakeDatabase());
  p.recorder.start(T0);
  p.feed(0, 60, QUIET);
  p.recorder.stop(T0 + 60000);
  p.recorder.start(T0 + 99000);
  p.feed(100, 160, LEAK);
  assert.deepEqual(p.log().slice(2), [['gap', 60, 99, 'stopped'], ['note', 99, 99, 'started'], ['note', 100, 120, 'learned']]);
});

test('lost audio is a gap whether noticed at the time or afterwards', () => {
  const p = page(new FakeDatabase());
  p.recorder.start(T0);
  p.feed(0, 60, QUIET);
  p.recorder.tick(T0 + 63000, 'mic-muted');
  assert.equal(p.log().length, 2);
  p.recorder.tick(T0 + 65000, 'mic-muted');
  p.recorder.tick(T0 + 75000, 'mic-muted');
  assert.deepEqual(p.log().slice(2), [['gap', 60, null, 'mic-muted']]);
  p.feed(90, 120, QUIET);
  p.feed(150, 160, QUIET); // the page itself was frozen: no ticks
  assert.deepEqual(p.log().slice(2), [['gap', 60, 90, 'mic-muted'], ['gap', 120, 150, 'interrupted']]);
});

test('digital silence is not listening', () => {
  const p = page(new FakeDatabase());
  p.recorder.start(T0);
  p.feed(0, 60, QUIET);
  p.feed(60, 90, -105, { silent: true });
  p.recorder.tick(T0 + 90000, 'no-sound');
  p.feed(90, 100, QUIET);
  assert.deepEqual(p.log().slice(2), [['gap', 60, 90, 'no-sound']]);
});

test('clearing keeps what is still going on', () => {
  const p = page(new FakeDatabase());
  p.recorder.start(T0);
  p.feed(0, 100, QUIET);
  p.feed(100, 130, LEAK);
  p.recorder.clear();
  p.feed(130, 160, QUIET);
  assert.deepEqual(p.log(), [['noise', 100, 130, 'known/stopped']]);
  p.recorder.stop(T0 + 160000);
  p.recorder.clear();
  assert.deepEqual(p.log(), []);
});

test('the log is bounded and survives reloading', () => {
  const database = new FakeDatabase();
  const p = page(database, { max: 20 });
  for (let i = 0; i < 50; i++) p.store.add({ kind: 'gap', start: T0 + i, end: T0 + i, endKnown: true, reason: 'stopped' });
  assert.equal(p.store.records.length, 20);
  assert.equal(database.map.size, 21); // and the live state
  const again = page(database, { max: 20 });
  assert.deepEqual(again.store.records, p.store.records);
  assert.equal(again.store.live.trimmed, 30);
});

test('a session runs from Start to Stop, through reloads, and is announced', () => {
  const database = new FakeDatabase();
  const heard = [];
  const note = (change, d) => heard.push(d.kind ? `${change} ${d.kind}` : `${change} ${(d.at - T0) / 1000}${d.reason ? ` ${d.reason}` : ''}`);
  const announced = () => heard.splice(0).filter((h) => !h.startsWith('update'));
  const a = page(database);
  a.store.subscribe(note);
  a.recorder.start(T0);
  a.feed(1, 60, QUIET);
  a.recorder.tick(T0 + 70000, 'mic-muted');
  a.feed(80, 100, QUIET);
  assert.deepEqual(announced(), [
    'session-start 0', 'close note', 'listening 1', 'close note', // started, learned
    'open gap', 'not-listening 60 mic-muted', 'close gap', 'listening 80',
  ]);
  const { session } = a.store.live;

  const b = page(database); // reloaded
  b.store.subscribe(note);
  b.recorder.start(T0 + 110000);
  b.feed(111, 120, QUIET);
  b.recorder.stop(T0 + 120000);
  assert.deepEqual(announced(), ['session-resume 110', 'close gap', 'listening 111', 'not-listening 120 stopped', 'session-stop 120', 'open gap']);
  b.recorder.start(T0 + 200000);
  b.feed(201, 205, QUIET);

  const c = page(database);
  const ids = c.store.records.map((r) => r.session);
  const second = c.store.live.session;
  assert.notEqual(second, session);
  assert.deepEqual(ids, [session, session, session, session, null, second, second]);
});

test('a microphone that never arrives is a gap from the start', () => {
  const p = page(new FakeDatabase());
  p.recorder.start(T0);
  p.recorder.tick(T0 + 5000, 'mic-denied');
  assert.deepEqual(p.log(), [['note', 0, 0, 'started'], ['gap', 0, null, 'mic-denied']]);
});

test('a pause is a gap that keeps the session, and is announced as a pause', () => {
  const database = new FakeDatabase();
  const p = page(database);
  const said = [];
  p.store.subscribe((change, d) => { if (/listening|session/.test(change)) said.push(`${change}${d.reason ? `:${d.reason}` : ''}`); });
  p.recorder.start(T0);
  p.feed(0, 60, QUIET);
  const { session } = p.store.live;
  p.recorder.pause(T0 + 60000);
  p.feed(60, 62, LEAK); // frames already on their way are not heard
  p.recorder.tick(T0 + 100000, 'no-sound');
  assert.deepEqual(p.log().at(-1), ['gap', 60, null, 'paused']);

  // A reload in the middle stays paused, in the same session.
  const q = page(database);
  q.store.subscribe((change, d) => { if (/listening|session/.test(change)) said.push(`${change}${d.reason ? `:${d.reason}` : ''}`); });
  q.recorder.start(T0 + 110000);
  assert.equal(q.store.live.paused, true);
  assert.equal(q.store.live.session, session);

  q.recorder.resume(T0 + 120000);
  q.feed(120, 150, QUIET);
  q.feed(150, 180, LEAK);
  q.feed(180, 200, QUIET);
  assert.deepEqual(q.log().filter(([kind]) => kind === 'gap'), [['gap', 60, 120, 'paused']]);
  const noise = q.log().filter(([kind]) => kind === 'noise');
  assert.equal(noise.length, 1);
  assert.ok(Math.abs(noise[0][1] - 150) <= 1 && Math.abs(noise[0][2] - 180) <= 1, JSON.stringify(noise));
  assert.deepEqual(said, ['session-start', 'listening', 'not-listening:paused', 'session-resume', 'not-listening:paused', 'listening']);
});
