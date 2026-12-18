// The page: wires microphone -> recorder -> screen. Everything on screen is
// redrawn from current state once a second, and no more, to spare the battery.

import { Database } from './database.js';
import { DEFAULTS } from './detector.js';
import { Microphone, missingFeature } from './microphone.js';
import { Recorder } from './recorder.js';
import { Store, toCsv } from './store.js';
import { Sync } from '../sync.js';
import { showShare } from '../share.js';

const $ = (id) => document.getElementById(id);

const SCALE_DB = 24; // full width of the meter, full height of the history
const HISTORY_MS = 10 * 60 * 1000;
const MAX_ROWS = 200;

const REASONS = {
  stopped: 'stopped by you',
  paused: 'paused by you',
  'page-closed': 'the page was closed, reloaded, or the device shut down',
  interrupted: 'the page or its audio was suspended',
  opening: 'the microphone was being reopened',
  'audio-suspended': 'the browser suspended audio',
  'mic-ended': 'the system took the microphone away',
  'mic-muted': 'the system muted the microphone',
  'mic-denied': 'microphone permission was refused',
  'mic-busy': 'the microphone was in use elsewhere',
  'mic-timeout': 'no answer to the microphone request',
  'mic-failed': 'the microphone could not be opened',
  'no-mic': 'no microphone was found',
  'no-sound': 'the microphone delivered no sound',
};
const ADVICE = {
  opening: 'Waiting for the microphone. Allow it if asked.',
  'audio-suspended': 'The browser has suspended audio. A tap should bring it back.',
  'mic-denied': 'Microphone permission was refused. In Safari, tap the page menu in the address bar, then Website Settings, and allow the microphone.',
};
const PROCESSING = { echoCancellation: 'echo cancellation', noiseSuppression: 'noise suppression', autoGainControl: 'automatic gain' };

const clock = (ms, seconds = true) =>
  new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', ...(seconds && { second: '2-digit' }) });
const day = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
function length(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}
function stopwatch(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n) => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}
// A level in dB above background. Small ones are worth a decimal.
const db = (v) => (v < 10 ? v.toFixed(1) : String(Math.round(v)));
const loudness = ({ level, peak }) => `${db(level)} dB average, ${db(peak)} dB peak above background`;
// Assigning only on change keeps the browser from repainting for nothing.
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

// Keeps the screen on, and with it the microphone.
const screenLock = {
  lock: null,
  get supported() { return 'wakeLock' in navigator; },
  get held() { return Boolean(this.lock && !this.lock.released); },
  async acquire() {
    if (!this.supported || this.held || this.asking || document.hidden) return;
    this.asking = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (recorder?.detector) this.lock = lock;
      else lock.release();
    } catch (e) {
      console.warn('wake lock:', e);
    }
    this.asking = false;
  },
  release() {
    this.lock?.release();
    this.lock = null;
  },
};

let store;
let recorder;
let sync;
const points = []; // { t, score } for the history chart
let rms = null;

const microphone = new Microphone(
  (frame) => {
    const wasDeaf = Boolean(store.current('gap'));
    recorder.frame(frame);
    if (frame.silent || !recorder.detector) return;
    rms = frame.rms;
    const { score, phase } = recorder.detector.status;
    points.push({ t: frame.t, score, noise: phase === 'noise' });
    while (points[0].t < frame.t - HISTORY_MS) points.shift();
    if (wasDeaf) render();
  },
  () => render(),
);

function begin() {
  recorder.start(Date.now());
  // The wake lock must be asked for within the tap, before anything is awaited.
  screenLock.acquire();
  if (!store.live.paused) microphone.start();
  render();
}

// ---- drawing ----

function render() {
  if (!recorder || document.hidden) return;
  const view = describe(Date.now());
  document.body.dataset.state = view.state;
  if (!$('dimmed').hidden) {
    setText($('dim-headline'), view.headline);
    setText($('dim-detail'), view.detail);
    return;
  }
  const on = Boolean(recorder.detector);
  setText($('headline'), view.headline);
  setText($('detail'), view.detail);
  $('intro').hidden = on;
  $('start').hidden = on;
  $('live').hidden = !on;
  $('listening-buttons').hidden = !on;
  $('resume').hidden = view.state !== 'deaf' && view.state !== 'paused';
  $('pause').hidden = view.state === 'paused';
  renderWarnings(on);
  if (on) renderLevel(view.state);
  renderLog();
}

function describe(now) {
  const { detector } = recorder;
  if (!detector) {
    const gap = store.current('gap');
    return gap
      ? { state: 'off', headline: 'Stopped', detail: `Not listening since ${clock(gap.start)}.` }
      : { state: 'off', headline: 'stop-leaks', detail: '' };
  }
  if (store.live.paused) {
    const gap = store.current('gap');
    return { state: 'paused', headline: 'Paused', detail: `${gap ? `Since ${clock(gap.start)}. ` : ''}Not listening, and nothing is being logged. The link stays the same.` };
  }
  if (!microphone.hearing) {
    const { problem } = microphone;
    const gap = store.current('gap');
    const why = ADVICE[problem] ?? `It looks like ${REASONS[problem]}. Trying again.`;
    return { state: 'deaf', headline: 'Not listening', detail: gap ? `Since ${clock(gap.start)}. ${why}` : why };
  }
  const status = detector.status;
  if (status.phase === 'learning') {
    const left = Math.max(1, Math.ceil(detector.config.learnSec - status.learnedSec));
    return { state: 'learning', headline: `Learning ${left} s`, detail: 'Learning what normal sounds like. Please keep quiet.' };
  }
  if (status.phase === 'checking') {
    const lasted = now - status.since;
    const { persistSec } = recorder.config;
    return {
      state: 'checking',
      headline: 'Checking',
      detail: lasted < (persistSec + 1) * 1000
        ? `Something started ${length(lasted)} ago. It counts once it lasts ${persistSec} s.`
        : `Something has been going on for ${length(lasted)}, but it is not steady like running water.`,
    };
  }
  if (status.phase === 'noise') {
    const { startKnown } = detector.event;
    return {
      state: 'noise',
      headline: `Noise ${stopwatch(now - status.since)}`,
      detail: `${startKnown ? 'Since' : 'Already running at'} ${clock(status.since)}. So far ${loudness(detector.event)}.`,
    };
  }
  const last = store.records.findLast((r) => r.kind === 'noise');
  return {
    state: 'quiet',
    headline: 'Quiet',
    detail: last ? `Last noise ended ${clock(last.end)}, after ${length(last.end - last.start)}.` : 'Listening. No noise logged yet.',
  };
}

function renderWarnings(on) {
  const list = [];
  if (store.database.failed) list.push('The log is not being saved: this browser is refusing storage, or it is full. Export the CSV before closing the page.');
  if (on) {
    if (!screenLock.supported) list.push('This browser cannot keep the screen awake (on an iPad, that needs iPadOS 16.4 or later). Set Auto-Lock to Never, or listening will stop when the screen locks.');
    else if (!screenLock.held) list.push('The screen is not being kept awake, so it may lock and stop listening. Tap anywhere to try again, or set Auto-Lock to Never.');
    if (microphone.stream) {
      const { on: left, unreported } = microphone.processing;
      if (left.length) list.push(`The browser left ${left.map((n) => PROCESSING[n]).join(' and ')} on. That can remove a steady hiss, so faint leaks may be missed.`);
      else if (unreported.includes('echoCancellation')) list.push('The browser does not say whether its voice processing is off. If it is on, faint leaks may be missed.');
    }
    const { state, registered, failures } = sync.info;
    if (state === 'absent') list.push('There is no server behind this copy of the page, so this recording cannot be followed from another device. The log on this device works as usual.');
    else if (state === 'refused') list.push('The server refused this recording, so it cannot be followed from another device. The log on this device works as usual.');
    else if (state === 'failing' && failures > 1) {
      list.push(registered
        ? 'The server cannot be reached. The log is kept on this device, and is sent when the server is back.'
        : 'The server has not been reached yet, so the link will not work until it is. The log is kept on this device.');
    }
    const learned = store.records.findLast((r) => r.note === 'learned');
    if (learned?.unsteady && recorder.detector.background) list.push('The room was not steady while the background was being learned. When it is quiet, press "Recalibrate to current noise" to learn again.');
  }
  const key = list.join('\n');
  if ($('warnings').dataset.key === key) return;
  $('warnings').dataset.key = key;
  $('warnings').replaceChildren(...list.map((text) => Object.assign(document.createElement('li'), { textContent: text })));
}

const share = (db) => Math.min(1, Math.max(0, db / SCALE_DB));

function renderLevel(state) {
  const { triggerDb } = recorder.config;
  const { score } = recorder.detector.status;
  const deaf = state === 'deaf' || state === 'paused';
  const known = !deaf && score !== null;
  $('fill').style.width = `${known ? share(score) * 100 : 0}%`;
  $('trigger').style.left = `${share(triggerDb) * 100}%`;
  const parts = [known ? `${Math.max(0, score).toFixed(1)} dB above background, triggers at ${triggerDb} dB` : `Triggers at ${triggerDb} dB above background`];
  if (!deaf && rms !== null) parts.push(`room level ${Math.round(rms)} dBFS`);
  if (screenLock.held) parts.push('screen kept awake');
  setText($('reading'), parts.join(' · '));
  drawHistory(triggerDb);
}

function drawHistory(triggerDb) {
  const canvas = $('history');
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
  }
  const g = canvas.getContext('2d');
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, w, h);
  const plot = h - 22;
  const now = Date.now();
  const x = (t) => w * (1 - (now - t) / HISTORY_MS);
  const y = (db) => 2 + (plot - 3) * (1 - share(db));

  g.fillStyle = '#1b3350'; // time inside logged noises
  for (const r of store.records.slice(-100)) {
    if (r.kind !== 'noise' || (r.end ?? now) < now - HISTORY_MS) continue;
    const from = Math.max(0, x(r.start));
    g.fillRect(from, 0, Math.max(1, x(r.end ?? now) - from), plot);
  }
  g.strokeStyle = '#444';
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(0, plot + 0.5);
  g.lineTo(w, plot + 0.5);
  g.stroke();
  g.strokeStyle = '#9c9c9c';
  g.setLineDash([6, 6]);
  g.beginPath();
  g.moveTo(0, y(triggerDb));
  g.lineTo(w, y(triggerDb));
  g.stroke();
  g.setLineDash([]);

  g.strokeStyle = '#338ced';
  g.lineWidth = 2;
  g.beginPath();
  let last = null;
  for (const p of points) {
    if (p.score === null) { last = null; continue; }
    if (last === null || p.t - last > 3000) g.moveTo(x(p.t), y(p.score));
    else g.lineTo(x(p.t), y(p.score));
    last = p.t;
  }
  g.stroke();

  g.fillStyle = '#9c9c9c';
  g.font = '14px system-ui, sans-serif';
  g.textBaseline = 'alphabetic';
  g.textAlign = 'left';
  g.fillText('10 min ago', 0, h - 4);
  g.fillText('trigger', 4, y(triggerDb) - 5);
  g.textAlign = 'right';
  g.fillText('now', w, h - 4);
}

let logChanged = true;
let openRows = []; // { record, el } whose length is still growing

function renderLog() {
  const now = Date.now();
  const { records } = store;
  if (logChanged) {
    logChanged = false;
    openRows = [];
    const out = [];
    let list;
    let heading;
    for (const r of records.slice(-MAX_ROWS).reverse()) {
      if (day(r.start) !== heading) {
        heading = day(r.start);
        out.push(Object.assign(document.createElement('h3'), { textContent: heading }));
        out.push(list = document.createElement('ol'));
      }
      list.append(row(r));
    }
    $('entries').replaceChildren(...out);
    const more = [];
    if (records.length > MAX_ROWS) more.push(`Showing the latest ${MAX_ROWS} of ${records.length} entries. The CSV has them all.`);
    if (store.live.trimmed) more.push(`The log is full, so the oldest ${store.live.trimmed} entries were dropped.`);
    setText($('more'), more.join(' '));
    $('export').disabled = $('clear').disabled = !records.length;
  }
  for (const { record, el } of openRows) setText(el, length(now - record.start));

  const since = now - 24 * 3600 * 1000;
  let runs = 0;
  let running = 0;
  let deaf = 0;
  for (const r of records) {
    const span = (r.end ?? now) - Math.max(r.start, since);
    if (span <= 0) continue;
    if (r.kind === 'noise') { runs++; running += span; }
    if (r.kind === 'gap' && r.reason !== 'stopped') deaf += span;
  }
  setText($('summary'), records.length
    ? `Last 24 hours: ${runs} ${runs === 1 ? 'noise' : 'noises'}, ${length(running)} in all.${deaf ? ` Not listening for ${length(deaf)}.` : ''}`
    : 'Nothing yet.');
}

function row(r) {
  const li = document.createElement('li');
  li.className = r.kind + (r.end === null ? ' open' : '');
  const cell = (name, text) => {
    const el = Object.assign(document.createElement('span'), { className: name, textContent: text });
    li.append(el);
    return el;
  };
  if (r.kind === 'note') {
    const text = {
      started: 'Started listening',
      learned: r.unsteady ? 'Learned the background, but the room was not steady' : 'Learned the background',
      quieter: 'Room got quieter: something that was running when the background was learned has stopped',
    }[r.note];
    cell('when', clock(r.start));
    cell('about', text);
    return li;
  }
  const noise = r.kind === 'noise';
  const lost = r.endKnown === false;
  const from = `${noise && !r.startKnown ? 'before ' : ''}${clock(r.start)}`;
  const to = r.end === null ? 'now' : lost ? '?' : clock(r.end);
  cell('when', `${from} – ${to}`);
  const size = cell('length', '');
  if (r.end === null) openRows.push({ record: r, el: size });
  else size.textContent = `${lost || (noise && !r.startKnown) ? 'at least ' : ''}${length(r.end - r.start)}`;
  if (!noise) {
    cell('about', `Not listening: ${REASONS[r.reason] ?? r.reason}`);
    return li;
  }
  const about = [];
  if (r.end !== null) about.push(loudness(r));
  if (!r.startKnown) about.push('already running when listening began');
  if (r.endReason === 'lost') about.push(`end unknown: still running when listening broke off at ${clock(r.end)}`);
  if (r.endReason === 'new-normal') about.push(`still running at ${clock(r.end)}, when you marked it as normal`);
  cell('about', r.end === null ? ['Noise, in progress', ...about].join(', ') : `Noise, ${about.join(', ')}`);
  return li;
}

// ---- controls ----

function wireSlider(id, setting, unit) {
  const input = $(id);
  const show = () => setText($(`${id}-value`), `${input.value} ${unit}`);
  input.value = recorder.config[setting];
  show();
  input.oninput = () => {
    recorder.setConfig({ [setting]: Number(input.value) });
    store.saveSettings({ ...store.settings, [setting]: Number(input.value) });
    show();
    render();
  };
}

function exportCsv() {
  const d = new Date();
  const name = `stop-leaks-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.csv`;
  const url = URL.createObjectURL(new Blob([toCsv(store.records)], { type: 'text/csv' }));
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function stuck(message) {
  setText($('detail'), message);
  for (const id of ['start', 'intro', 'controls', 'log']) $(id).hidden = true;
}

// Two copies of the page would overwrite each other's log.
async function onlyCopy() {
  if (!navigator.locks) return true;
  return new Promise((resolve) => {
    navigator.locks
      .request('stop-leaks', { signal: AbortSignal.timeout?.(3000) }, () => {
        resolve(true);
        return new Promise(() => {}); // held until the page goes away
      })
      .catch(() => resolve(false));
  });
}

async function main() {
  const missing = missingFeature();
  if (missing) return stuck(missing);
  if (!(await onlyCopy())) return stuck('stop-leaks is already open in another tab. Use that one, or close it and reload this page.');

  const database = new Database();
  const saved = await database.load();
  store = new Store(database, saved);
  // Passes the log on to the server, and shows the link for following it.
  sync = new Sync({
    saved: saved.get('sync'),
    save: (state) => database.set('sync', state),
    onchange: () => {
      // No link is offered where there is no server for it to lead to.
      $('share').hidden = !sync.session || sync.info.state === 'absent';
      showShare($('share'), sync.session);
    },
  });
  // Subscribe before creating the recorder, which may close records left open by
  // a crash, and before begin(), which announces the session.
  store.subscribe((change) => { logChanged ||= change !== 'update'; });
  store.subscribe((change, detail) => sync.change(change, detail));
  const { triggerDb = DEFAULTS.triggerDb, persistSec = DEFAULTS.persistSec } = store.settings;
  recorder = new Recorder(store, { triggerDb, persistSec });
  window.stopLeaks = { store, recorder, microphone, screenLock, sync }; // for the console and tests

  wireSlider('sensitivity', 'triggerDb', 'dB above background');
  wireSlider('persist', 'persistSec', 's');
  $('start').onclick = begin;
  $('resume').onclick = () => {
    if (store.live.paused) {
      recorder.resume(Date.now());
      screenLock.acquire();
      microphone.start();
    } else {
      microphone.tick(true);
    }
    render();
  };
  $('pause').onclick = () => {
    recorder.pause(Date.now());
    microphone.stop();
    render();
  };
  $('stop').onclick = () => {
    recorder.stop(Date.now());
    microphone.stop();
    screenLock.release();
    points.length = 0;
    render();
  };
  $('relearn').onclick = () => { recorder.relearn(Date.now()); render(); };
  $('dim').onclick = () => { $('dimmed').hidden = false; render(); };
  $('dimmed').onclick = () => { $('dimmed').hidden = true; render(); };
  $('export').onclick = exportCsv;
  $('clear').onclick = () => $('confirm-clear').showModal();
  $('confirm-clear').onclose = () => {
    if ($('confirm-clear').returnValue === 'yes') recorder.clear();
    $('confirm-clear').returnValue = '';
    render();
  };

  // Any tap is a chance to get back what needs one.
  addEventListener('pointerup', () => {
    if (!recorder.detector) return;
    screenLock.acquire();
    microphone.tick(true);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return recorder.save();
    if (recorder.detector) {
      screenLock.acquire();
      microphone.tick(true);
    }
    render();
  });
  addEventListener('pagehide', () => recorder.save());

  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    const stalled = now - lastTick > 3000;
    lastTick = now;
    // After a stall, frames heard meanwhile may still be queued. Let them in
    // before concluding that nothing was heard.
    if (recorder.detector && !stalled) {
      recorder.tick(now, microphone.problem);
      microphone.tick();
      screenLock.acquire();
    }
    render();
  }, 1000);

  // It was listening when the page went away, so carry on without being asked.
  // If the browser insists on a tap, the page says so.
  if (store.live.wanted) begin();
  else render();
}

main();
