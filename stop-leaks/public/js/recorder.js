// Turns what the microphone delivers into log records: runs the detector, and
// keeps account of every stretch of time in which nothing was being heard.
//
// There is one rule for gaps: whatever the cause, if no usable audio arrived
// for a few seconds, that time goes in the log as a gap.

import { Detector } from './detector.js';

const GAP_MS = 4000;
const SAVE_MS = 5000; // how far behind the truth a crash can leave us

export class Recorder {
  constructor(store, config) {
    this.store = store;
    this.config = { ...config };
    this.detector = null;
    this.listening = false;
    this.reason = null; // why not, as last announced
    this.lastSave = 0;

    // Close the books on a page that died: an open noise was last heard at
    // lastHeard, and nothing has been heard since.
    const { live } = store;
    const noise = store.current('noise');
    if (noise) store.update(noise, { end: Math.max(noise.start, live.lastHeard ?? 0), endKnown: false, endReason: 'lost' });
    if (live.wanted && !store.current('gap')) this._openGap('page-closed');
  }

  // Begins a session, or resumes the one a reload or crash cut short. Resuming
  // keeps the old background: if the noise is still running it must not be
  // learned as normal. A new session learns again, as the tablet may have moved.
  start(now) {
    const { store } = this;
    const { live } = store;
    if (live.wanted) {
      this.detector = new Detector(this.config, live.background);
      store.announce('session-resume', { session: live.session, at: now });
      if (live.paused) this._setListening(false, now, 'paused');
      return;
    }
    this._closeGap(now);
    this.detector = new Detector(this.config);
    Object.assign(live, { wanted: true, paused: false, session: crypto.randomUUID(), lastHeard: now, background: null });
    store.announce('session-start', { session: live.session, at: now });
    store.add({ kind: 'note', note: 'started', start: now, end: now, endKnown: true });
  }

  stop(now) {
    if (!this.detector) return;
    const { store } = this;
    const { live } = store;
    this._handle(this.detector.interrupt());
    this._closeGap(now);
    this.detector = null;
    this._setListening(false, now, 'stopped');
    store.announce('session-stop', { session: live.session, at: now });
    Object.assign(live, { wanted: false, paused: false, session: null });
    this._openGap('stopped', now); // between sessions, so it belongs to none
  }

  // Stops listening without ending the session: its link stays good, and what
  // was learned about the room is kept. The time shows in the log as a gap.
  pause(now) {
    const { store } = this;
    if (!this.detector || store.live.paused) return;
    this._handle(this.detector.interrupt());
    this._closeGap(now);
    store.live.paused = true;
    this._openGap('paused', now);
    this._setListening(false, now, 'paused');
    this.save();
  }

  // Ends the pause. Listening counts again from the first sound that arrives;
  // if none does, tick() logs that as a gap of its own.
  resume(now) {
    const { live } = this.store;
    if (!live.paused) return;
    live.paused = false;
    this._closeGap(now);
    live.lastHeard = now;
    this.store.saveLive();
  }

  setConfig(config) {
    Object.assign(this.config, config);
    this.detector?.setConfig(config);
  }

  relearn(now) {
    if (this.detector) this._handle(this.detector.relearn(now));
  }

  // frame: what features.js emits, plus t, the time it ended.
  // reason: what is known to have been wrong, if this frame follows a gap.
  frame(frame, reason = 'interrupted') {
    if (!this.detector || frame.silent || this.store.live.paused) return; // a frame may arrive late
    const { store } = this;
    const { live } = store;
    const start = frame.t - frame.dur;
    if (!store.current('gap') && Math.abs(start - live.lastHeard) > GAP_MS) this._lose(reason);
    this._closeGap(start);
    live.lastHeard = frame.t;
    this._setListening(true, start);
    this._handle(this.detector.push(frame));

    if (Math.abs(frame.t - this.lastSave) >= SAVE_MS) this.save();
  }

  // To be called regularly, so that a gap shows while it is still going on.
  tick(now, reason) {
    const { lastHeard } = this.store.live;
    if (this.detector && !this.store.current('gap') && now - lastHeard > GAP_MS) this._lose(reason);
  }

  save() {
    const { store, detector } = this;
    if (!detector) return;
    const noise = store.current('noise');
    if (noise && detector.event) store.update(noise, { level: detector.event.level, peak: detector.event.peak });
    store.live.background = detector.background;
    store.saveLive();
    this.lastSave = store.live.lastHeard;
  }

  // Empties the log, except for what is still going on if we are listening.
  clear() {
    const { store } = this;
    for (const r of [...store.records]) if (!this.detector || r.end !== null) store.remove(r);
    store.live.trimmed = 0;
    store.saveLive();
  }

  _lose(reason) {
    this._handle(this.detector.interrupt());
    this._openGap(reason);
    this._setListening(false, this.store.live.lastHeard, reason);
  }

  _openGap(reason, start = this.store.live.lastHeard) {
    this.store.add({ kind: 'gap', start, end: null, endKnown: null, reason });
  }

  _closeGap(end) {
    const gap = this.store.current('gap');
    if (!gap) return;
    // Nothing was really missed if the frames were only late in reaching us.
    if (end - gap.start < 500) this.store.remove(gap);
    else this.store.update(gap, { end, endKnown: true });
  }

  _setListening(listening, at, reason) {
    if (listening === this.listening && (listening || reason === this.reason)) return;
    this.listening = listening;
    this.reason = listening ? null : reason;
    this.store.announce(listening ? 'listening' : 'not-listening', { session: this.store.live.session, at, reason });
  }

  _handle(events) {
    const { store } = this;
    for (const e of events) {
      if (e.type === 'start') {
        store.add({ kind: 'noise', ...e.event, endKnown: null });
      } else if (e.type === 'end') {
        const noise = store.current('noise');
        if (noise) store.update(noise, { ...e.event, endKnown: e.event.endReason === 'stopped' });
      } else if (e.type === 'learned') {
        store.add({ kind: 'note', note: 'learned', start: e.start, end: e.end, endKnown: true, unsteady: e.unsteady });
      } else if (e.type === 'quieter') {
        store.add({ kind: 'note', note: 'quieter', start: e.at, end: e.at, endKnown: true });
      }
    }
    if (events.length) this.save();
  }
}
