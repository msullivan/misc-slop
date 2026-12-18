// What the monitor makes of the server's answers: words for things, and which
// notifications are due. No network and no DOM, so it can be tested alone.

export const REASONS = {
  'not-started': 'it has not got the microphone yet',
  'page-closed': 'the page was closed or reloaded',
  paused: 'it was paused on the device',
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

export const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function length(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

// A level in dB above background. Small ones are worth a decimal.
export const db = (v) => (v < 10 ? v.toFixed(1) : String(Math.round(v)));

// "5.5 dB average, 9.6 dB peak above background", or null if not known.
export function loudness(r) {
  const { level, peak } = r.record ?? {};
  if (!Number.isFinite(level)) return null;
  return `${db(level)} dB average${Number.isFinite(peak) ? `, ${db(peak)} dB peak` : ''} above background`;
}

// The noise that is going on, going by the latest records, or null. Records
// left open before the newest one can only be leftovers.
export function currentNoise(records) {
  let last = null;
  for (const r of records) if (r.kind === 'noise' && (!last || r.start_ms > last.start_ms)) last = r;
  return last?.end_ms === null ? last : null;
}

const TROUBLE = {
  silent: ({ last_seen_ms }, noise) => ({
    title: 'Device not heard from',
    body: `Since ${clock(last_seen_ms)}. Its battery may be flat or its network down.${noise ? ' A noise was running.' : ''}`,
  }),
  interrupted: ({ reason, since_ms }) => ({
    title: 'The device is not listening',
    body: `Since ${clock(since_ms)}${REASONS[reason] ? `: ${REASONS[reason]}` : ''}.`,
  }),
  ended: ({ since_ms }) => ({ title: 'Listening was stopped', body: `At ${clock(since_ms)}.` }),
};

export class Announcer {
  // started: ids of noises announced as started. Save it, and hand it to the
  // next one for the same session, so that a reload does not bring them again.
  constructor(started = []) {
    this.started = started;
    this.over = new Set(); // ids of noises that need no more announcing
    this.open = new Set(); // ids of noises seen while they were going on
    this.since = null; // when the page started watching, server time
    this.state = null;
  }

  // Returns the notifications due, at most one of each tag, and the server time
  // at which a noise will have lasted long enough to be worth one.
  update({ records, status, now }, minMs) {
    const first = this.since === null;
    if (first) this.since = now;
    const offset = status.clock_offset_ms ?? 0;
    const notices = [];
    let until = null;

    const ended = [];
    for (const r of records) {
      if (r.kind !== 'noise' || this.over.has(r.id)) continue;
      if (r.end_ms === null) {
        this.open.add(r.id);
        continue;
      }
      this.over.add(r.id);
      // What was over before the page was opened is for the log, not for now.
      // The end of something it showed as going on is news whenever it ended.
      const watched = this.open.has(r.id) || this.started.includes(r.id);
      if (first || !(watched || r.end_ms + offset > this.since)) continue;
      if (this.started.includes(r.id) || r.end_ms - r.start_ms >= minMs) ended.push(r);
    }
    ended.sort((a, b) => a.start_ms - b.start_ms);
    if (ended.length === 1) notices.push({ tag: 'noise', ...this._over(ended[0]) });
    else if (ended.length) {
      const total = ended.reduce((sum, r) => sum + r.end_ms - r.start_ms, 0);
      notices.push({ tag: 'noise', title: `${ended.length} noises have come and gone`, body: `${length(total)} in all, the last at ${clock(ended.at(-1).start_ms)}.` });
    }

    const noise = currentNoise(records);
    if (noise && !this.started.includes(noise.id) && ['listening', 'interrupted'].includes(status.state)) {
      const begun = noise.start_ms + offset;
      if (now - begun >= minMs) {
        this.started = [...this.started.slice(-9), noise.id];
        const body = minMs ? `Going on for ${length(now - begun)}, since ${clock(noise.start_ms)}.` : `At ${clock(noise.start_ms)}.`;
        const notice = { tag: 'noise', title: 'Noise started', body };
        if (notices.length) notices[0] = { ...notice, body: `${body} Before that: ${notices[0].title.toLowerCase()}.` };
        else notices.push(notice);
      } else {
        until = begun + minMs;
      }
    }

    // Neither starting nor a pause is trouble: somebody at the device chose it.
    const state = status.state === 'interrupted' && ['starting', 'paused'].includes(status.reason) ? status.reason : status.state;
    if (!first && state !== this.state && TROUBLE[state]) {
      notices.push({ tag: 'state', ...TROUBLE[state](status, noise) });
    }
    this.state = state;

    return { notices, until };
  }

  _over(r) {
    const lasted = length(r.end_ms - r.start_ms);
    if (r.end_known === false) {
      return r.reason === 'new-normal'
        ? { title: `Noise marked as normal after ${lasted}`, body: `It was still running at ${clock(r.end_ms)}.` }
        : { title: 'Lost track of the noise', body: `Still running after ${lasted}, at ${clock(r.end_ms)}, when listening broke off.` };
    }
    return { title: `Noise stopped after ${r.start_known === false ? 'at least ' : ''}${lasted}`, body: `${clock(r.start_ms)} to ${clock(r.end_ms)}.` };
  }
}
