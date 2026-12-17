// Decides when a new persistent noise starts and stops.
//
// Pure logic: feature frames with timestamps go in, plain event objects come
// out. It knows nothing about microphones, storage or the page, and has no
// clock of its own.
//
// Each frame gets one score: how many dB its band floors (see features.js) sit
// above the learned background, averaged over the two bands that rose most.
// Two, so that one jittery band is not enough; only two, so that a hiss
// confined to the high bands is not diluted by the rest.

export const DEFAULTS = {
  triggerDb: 5, // score that counts as "something is running"
  persistSec: 10, // how long it must last to be an event
  releaseSec: 5, // how long it must be gone before the event ends
  learnSec: 20, // how long to listen before trusting a background
};

const WINDOW = 5; // frames looked at together (2.5 s)
// Echoing or non-stop speech can keep the floor up for seconds on end, but it
// wanders, while running water keeps coming back to one level however much goes
// on over it. So most frames must be close to the lowest ones.
const STEADY_DB = 3;
const STEADY_SHARE = 0.75;
const STEADY_WINDOW_SEC = 20; // at most; normally persistSec
// A leak that sputters must not be missed altogether, so anything that keeps
// up for this long counts, steady or not.
const UNSTEADY_SEC = 60;
const HISTORY = 240; // frames kept for finding true start times (2 min)
// The background follows slow changes, quickly downward and slowly upward,
// and only while nothing is going on.
const RISE_SEC = 600;
const FALL_SEC = 120;

const ascending = (a, b) => a - b;
const quantile = (values, q) => [...values].sort(ascending)[Math.floor(q * (values.length - 1))];
const topTwoMean = (values) => {
  const top = [...values].sort(ascending).slice(-2);
  return top.reduce((a, b) => a + b, 0) / top.length;
};

export class Detector {
  // background: band floors saved from an earlier detector, or null to learn.
  constructor(config = {}, background = null) {
    this.config = { ...DEFAULTS, ...config };
    this.background = background;
    this.event = null;
    this._reset();
  }

  setConfig(config) {
    Object.assign(this.config, config);
  }

  // frame: { t: ms when it ended, dur: ms, floors: dB per band }
  // Returns a list of:
  //   { type: 'start', event }   { type: 'end', event }
  //   { type: 'learned', start, end, unsteady }
  //   { type: 'quieter', at, db }  the background itself fell away, so whatever
  //                                was running when it was learned has stopped
  // event: { start, end, startKnown, endReason, level, peak }, times in ms,
  // level and peak in dB above background. endReason: 'stopped', or 'lost' /
  // 'new-normal' when the detector quit following a noise that was still going.
  push(frame) {
    const start = frame.t - frame.dur;
    this.lastT = frame.t;
    if (this.background && this.background.length !== frame.floors.length) this.background = null;
    if (!this.background) return this._learn(start, frame);

    this.watchingSince ??= start;
    const diff = frame.floors.map((db, b) => db - this.background[b]);
    const now = {
      start,
      floors: frame.floors,
      score: topTwoMean(diff),
      drop: topTwoMean(diff.map((d) => -d)),
    };
    this.frames.push(now);
    if (this.frames.length > HISTORY) this.frames.shift();
    this.score = now.score;
    if (this.frames.length < WINDOW) return [];

    const recent = this.frames.slice(-WINDOW);
    const scores = recent.map((f) => f.score).sort(ascending);
    const sustained = scores[1]; // all but one frame of the window reach this
    const drop = recent.map((f) => f.drop).sort(ascending)[WINDOW >> 1];

    if (this.event) return this._follow(frame, now, recent, sustained);
    return this._watch(frame, now, recent, sustained, drop);
  }

  // Listening was cut off. An open event ends at the last frame heard; what
  // the noise did after that is not known.
  interrupt() {
    const out = this.event ? [this._end(this.lastT, 'lost')] : [];
    this._reset();
    return out;
  }

  // "Recalibrate to current noise": end any open event and learn the background afresh.
  relearn(t) {
    const out = this.event ? [this._end(t, 'new-normal')] : [];
    this._reset();
    this.background = null;
    return out;
  }

  // For display. phase: 'learning' | 'quiet' | 'checking' | 'noise'
  get status() {
    return {
      phase: !this.background ? 'learning' : this.event ? 'noise' : this.candidate ? 'checking' : 'quiet',
      score: this.background ? this.score : null,
      learnedSec: this.lessons.length ? (this.lastT - this.lessons[0].start) / 1000 : 0,
      since: this.event?.start ?? this.candidate?.since ?? null,
    };
  }

  _reset() {
    this.frames = [];
    this.lessons = [];
    this.candidate = null; // { since }
    this.quietSince = null;
    this.watchingSince = null;
    this.score = 0;
  }

  // The lower quartile, so that walking out of the room after pressing Start,
  // or a noise that begins late in the learning period, is not learned.
  _learn(start, frame) {
    if (this.lessons.length && this.lessons[0].floors.length !== frame.floors.length) this.lessons = [];
    this.lessons.push({ start, floors: frame.floors });
    const first = this.lessons[0].start;
    if (frame.t - first < this.config.learnSec * 1000) return [];
    const bands = frame.floors.map((_, b) => this.lessons.map((l) => l.floors[b]));
    this.background = bands.map((v) => quantile(v, 0.25));
    const unsteady = topTwoMean(bands.map((v) => quantile(v, 0.75) - quantile(v, 0.25))) > this.config.triggerDb;
    this._reset();
    return [{ type: 'learned', start: first, end: frame.t, unsteady }];
  }

  _watch(frame, now, recent, sustained, drop) {
    const { triggerDb, persistSec } = this.config;
    if (!this.candidate && sustained >= triggerDb) {
      this.candidate = { since: recent[0].start };
    } else if (this.candidate && sustained < triggerDb / 2) {
      this.candidate = null;
    }

    if (this.candidate) {
      const lasted = (frame.t - this.candidate.since) / 1000;
      if (lasted < persistSec) return [];
      const window = Math.ceil((Math.min(persistSec, STEADY_WINDOW_SEC) * 1000) / frame.dur);
      const latest = this.frames.slice(-window).map((f) => f.score);
      const floor = quantile(latest, 0.1);
      const steady = latest.filter((s) => Math.abs(s - floor) <= STEADY_DB).length >= STEADY_SHARE * latest.length;
      if (!steady && lasted < UNSTEADY_SEC) return [];
      // With the level of the noise known, talk just before it can be told apart.
      const lowest = steady ? Math.max(triggerDb / 2, floor - 5) : triggerDb / 2;
      const start = this._runStart((f) => f.score >= lowest);
      this.candidate = null;
      const heard = this.frames.filter((f) => f.start >= start).map((f) => f.score);
      this.levelSum = heard.reduce((a, b) => a + b, 0);
      this.levelCount = heard.length;
      this.event = {
        start,
        end: null,
        startKnown: start > this.watchingSince + 1000,
        endReason: null,
        level: this.levelSum / this.levelCount,
        peak: Math.max(...heard),
      };
      return [{ type: 'start', event: { ...this.event } }];
    }

    if (drop >= triggerDb) {
      const at = this._runStart((f) => f.drop >= triggerDb);
      // (at most what the history can show, if persistSec is set very long)
      const needed = Math.min(persistSec * 1000, (HISTORY - WINDOW) * frame.dur);
      if (frame.t - at < needed) return [];
      const since = this.frames.filter((f) => f.start >= at);
      this.background = frame.floors.map((_, b) => quantile(since.map((f) => f.floors[b]), 0.5));
      this._reset();
      return [{ type: 'quieter', at, db: drop }];
    }

    if (now.score < triggerDb) {
      this.background = this.background.map((db, b) => {
        const d = frame.floors[b] - db;
        return db + d * Math.min(1, frame.dur / 1000 / (d > 0 ? RISE_SEC : FALL_SEC));
      });
    }
    return [];
  }

  // The background is left alone for as long as an event is open, so a long
  // leak cannot fade into it.
  _follow(frame, now, recent, sustained) {
    const { triggerDb, releaseSec } = this.config;
    // Gone means half the trigger level. A noise that was loud and is now
    // nearly gone counts too, which keeps a small change in the room during a
    // long event from holding it open for ever.
    const gone = Math.min(triggerDb, Math.max(triggerDb / 2, this.event.level * 0.35));
    if (sustained < gone) {
      this.quietSince ??= recent.find((f) => f.score < gone).start;
      if (frame.t - this.quietSince < releaseSec * 1000) return [];
      const out = [this._end(this.quietSince, 'stopped')];
      this.quietSince = null;
      return out;
    }
    this.quietSince = null;
    this.levelSum += now.score;
    this.levelCount++;
    this.event.level = this.levelSum / this.levelCount;
    this.event.peak = Math.max(this.event.peak, now.score);
    return [];
  }

  _end(t, endReason) {
    const event = { ...this.event, end: Math.max(t, this.event.start), endReason };
    this.event = null;
    return { type: 'end', event };
  }

  // Start of the run of frames satisfying `test` that leads up to now, looking
  // through single-frame exceptions.
  _runStart(test) {
    let start = this.lastT;
    let misses = 0;
    for (let i = this.frames.length - 1; i >= 0; i--) {
      if (test(this.frames[i])) {
        start = this.frames[i].start;
        misses = 0;
      } else if (++misses === 2) break;
    }
    return start;
  }
}
