// The log and the settings. The truth is in memory, and every change is passed
// on to the database as it happens. Each record is saved under its own key, so
// a change costs a few hundred bytes however long the log is.
//
// The record format is described in README.md. Records are plain JSON, and
// treated as immutable by everyone but this file.

const RECORD = 'record:';

export class Store {
  // database: see database.js. saved: the Map its load() returned.
  constructor(database, saved, maxRecords = 3000) {
    this.database = database;
    this.maxRecords = maxRecords;
    this.listeners = [];
    this.records = [...saved]
      .filter(([key]) => key.startsWith(RECORD))
      .map(([, record]) => record)
      .sort((a, b) => a.seq - b.seq);
    this.settings = saved.get('settings') ?? {};
    // wanted: listening should be going on (so if it is not, something broke)
    // lastHeard: end of the last audio actually analysed
    // trimmed: how many old records were dropped to stay within maxRecords
    // session: id of the session under way. Start begins one, Stop ends it, and
    // a reload or crash in between does not
    this.live = { wanted: false, session: null, lastHeard: null, background: null, nextSeq: 1, trimmed: 0, ...saved.get('live') };
    const last = this.records.at(-1);
    if (last) this.live.nextSeq = Math.max(this.live.nextSeq, last.seq + 1);
  }

  // listener(change, record), where change is
  //   'open'    a new record that is still going on
  //   'update'  an open record has new details (every few seconds)
  //   'close'   a record is complete. Things that take no time, or were only
  //             noticed afterwards, arrive as a 'close' with no 'open' before
  //   'remove'  a record was deleted: log cleared, log too long, or a false start
  // and, as announced by the recorder, with { session, at, reason } for record:
  //   'session-start', 'session-resume' (after a reload or crash), 'session-stop'
  //   'listening', 'not-listening' (reason as for gap records)
  // A session starts and resumes not listening, until it says otherwise.
  subscribe(listener) {
    this.listeners.push(listener);
  }

  add(fields) {
    const record = { id: crypto.randomUUID(), session: this.live.session, seq: this.live.nextSeq++, ...fields };
    this._change(record.end === null ? 'open' : 'close', record);
    while (this.records.length > this.maxRecords) {
      this.live.trimmed++;
      this.remove(this.records[0]);
    }
    this.saveLive();
  }

  update(record, fields) {
    const next = { ...record, ...fields };
    this._change(next.end === null ? 'update' : 'close', next);
  }

  remove(record) {
    this._change('remove', record);
  }

  // The record of this kind that is still going on, if there is one.
  current(kind) {
    return this.records.findLast((r) => r.kind === kind && r.end === null) ?? null;
  }

  // Every change to the log goes through here.
  _change(change, record) {
    const i = this.records.findLastIndex((r) => r.id === record.id);
    if (change === 'remove') {
      if (i < 0) return;
      this.records.splice(i, 1);
      this.database.delete(RECORD + record.id);
    } else {
      this.records[i < 0 ? this.records.length : i] = record;
      this.database.set(RECORD + record.id, record);
    }
    this.announce(change, record);
  }

  announce(change, detail) {
    for (const listener of this.listeners) listener(change, detail);
  }

  saveLive() {
    this.database.set('live', { ...this.live });
  }

  saveSettings(settings) {
    this.settings = settings;
    this.database.set('settings', settings);
  }
}

// For a noise, start_known / end_known 'no' means the time given is only when
// listening began or broke off with the noise running: it really started
// earlier, or ended later, and duration_s is a minimum.
const localTime = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

export function toCsv(records) {
  const columns = ['id', 'session', 'kind', 'start_local', 'end_local', 'duration_s', 'start_known', 'end_known', 'level_db', 'peak_db', 'detail', 'start_utc', 'end_utc'];
  const rows = records.map((r) => {
    const open = r.end === null;
    const detail =
      r.kind === 'gap' ? [r.reason]
      : r.kind === 'note' ? [r.note, r.unsteady && 'room-was-not-steady']
      : [r.endReason];
    const noise = r.kind === 'noise';
    return [
      r.id,
      r.session ?? '',
      r.kind === 'gap' ? 'not-listening' : r.kind,
      localTime(r.start),
      open ? '' : localTime(r.end),
      open ? '' : ((r.end - r.start) / 1000).toFixed(1),
      noise ? (r.startKnown ? 'yes' : 'no') : '',
      noise && !open ? (r.endKnown ? 'yes' : 'no') : '',
      r.level?.toFixed(1) ?? '',
      r.peak?.toFixed(1) ?? '',
      [...detail, open && 'in-progress'].filter(Boolean).join('; '),
      new Date(r.start).toISOString(),
      open ? '' : new Date(r.end).toISOString(),
    ].map((v) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)).join(',');
  });
  return [columns.join(','), ...rows].join('\r\n') + '\r\n';
}
