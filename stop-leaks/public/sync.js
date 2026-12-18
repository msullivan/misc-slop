// Passes the listening page's log on to the server, for monitors to follow. How
// to connect it is in SERVER.md.
//
// Nothing here waits for the network or throws at the caller. What is not sent
// yet is saved with the rest of the page's data, so it survives reloads. Audio
// is never sent.

import { formatId, linkTo, newId } from './session-id.js';

const SOON_MS = 250; // things tend to happen together: send them together
const HEARTBEAT_MS = 60_000; // the server gives up on us after 150 s
const BLIP_MS = 10_000; // not listening for less than this is not reported
const TIMEOUT_MS = 30_000; // the database may have to wake up
const BATCH = 50; // the server's limit
const ABSENT_MS = 10 * 60_000; // how often to look for a server that is not there

// The only place that knows both the page's record format (README.md) and the
// server's (server/ingest.py).
function toWire(record, rev, deleted) {
  return {
    id: record.id,
    rev,
    kind: record.kind,
    start_ms: Math.round(record.start),
    end_ms: record.end === null ? null : Math.round(record.end),
    start_known: record.startKnown ?? null,
    end_known: record.endKnown ?? null,
    reason: record.endReason ?? record.reason ?? record.note ?? null,
    deleted,
    record,
  };
}

class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Sync {
  // save(state): keeps a plain object. saved: the last one kept, if any.
  // onchange(): called when `session` or `info` may have changed.
  constructor({ saved = null, save = () => {}, onchange = () => {}, api = new URL('api/', document.baseURI).href } = {}) {
    this.save = save;
    this.onchange = onchange;
    this.api = api;
    // { local, id, token, startedAt, registered, ended, refused, rev, outbox }
    // local is the page's own name for the session, id the one in the link.
    // Ended ones stay until everything has been delivered.
    this.sessions = saved?.sessions ?? [];
    this.reported = null; // { listening, reason, at } as last heard from the page
    this.delivered = null; // status the server has, as a string
    this.sentAt = -Infinity; // times here are performance.now(), which never jumps
    this.changedAt = null;
    this.failures = 0;
    this.absent = false; // these pages are being served without the API
    this.retryAt = 0;
    this.lastOk = null;
    this.limit = BATCH;
    this.sending = false;
    addEventListener('online', () => { this.retryAt = 0; this._plan(); });
    this._plan();
  }

  // For Store.subscribe(): takes every change to the log and every event of the
  // session.
  change(change, detail) {
    try {
      switch (change) {
        case 'session-start':
        case 'session-resume': return this._begin(detail);
        case 'session-stop': return this._end(detail);
        case 'listening':
        case 'not-listening': return this._listening(change === 'listening', detail.reason);
        default: return this._record(change, detail);
      }
    } catch (error) {
      console.warn('sync:', error); // the log matters more
    }
  }

  // The recording in progress, or null: { id, text, link, startedAt }
  get session() {
    const s = this._active;
    return s && { id: s.id, text: formatId(s.id), link: linkTo(s.id), startedAt: s.startedAt };
  }

  // state: 'idle', 'ok', 'failing' (will retry), 'absent' (there is no server
  // here; will look again now and then) or 'refused' (will not retry)
  // failures: attempts that have failed in a row
  // registered: whether the link works yet
  // pending: records not delivered yet
  get info() {
    const s = this._active;
    return {
      state: s?.refused ? 'refused' : this.absent ? 'absent' : this.failures ? 'failing' : s ? 'ok' : 'idle',
      failures: this.failures,
      registered: Boolean(s?.registered),
      pending: this.sessions.reduce((n, { outbox }) => n + Object.keys(outbox).length, 0),
      lastOk: this.lastOk,
    };
  }

  // ---- the rest is private ----

  _begin({ session: local, at }) {
    for (const s of this.sessions) if (s.local !== local) s.ended = true;
    if (!this._active) {
      const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      this.sessions.push({ local, id: newId(), token, startedAt: Math.round(at), registered: false, ended: false, refused: false, rev: 0, outbox: {} });
    }
    this.delivered = null;
    this.sentAt = -Infinity;
    // Neither is listening until it says so. It is usually a matter of seconds.
    this._listening(false, this._active.registered ? 'page-closed' : 'not-started');
    this._changed();
  }

  _end({ session: local }) {
    const session = this.sessions.find((s) => s.local === local);
    if (!session) return;
    session.ended = true;
    this.reported = null;
    this._changed();
  }

  _listening(listening, reason = null) {
    const was = this.reported;
    this.reported = { listening, reason, at: was && !was.listening && !listening ? was.at : performance.now() };
    this._plan();
  }

  _record(change, record) {
    // Updates come every few seconds, and only with details of an open noise.
    // The exception is sent, so that monitors can show how loud it is so far.
    if (change === 'update' && record.kind !== 'noise') return;
    // Open records are removed if they prove false. Others, to make room.
    if (change === 'remove' && record.end !== null) return;
    // The time between sessions has no session, and is of no interest.
    const session = this.sessions.find((s) => s.local === record.session);
    if (!session) return;
    session.outbox[record.id] = toWire(record, this._nextRev(session), change === 'remove');
    this._changed(change !== 'update');
  }

  get _active() {
    return this.sessions.find((s) => !s.ended) ?? null;
  }

  // Also survives a lost count, because the clock has moved on.
  _nextRev(session) {
    return session.rev = Math.max(session.rev + 1, Date.now());
  }

  _save() {
    this.save(structuredClone({ sessions: this.sessions }));
  }

  // hurry: news that is worth cutting a long wait between retries short for.
  _changed(hurry = true) {
    this._save();
    this.changedAt ??= performance.now();
    if (hurry) this.retryAt = Math.min(this.retryAt, this.sentAt + 5000);
    this._plan();
    this.onchange();
  }

  // What to say about listening, or null while there is nothing to say.
  _status() {
    const r = this.reported;
    if (!r) return null;
    if (!r.listening && r.reason !== 'paused' && performance.now() - r.at < BLIP_MS) return this.delivered && JSON.parse(this.delivered);
    return { listening: r.listening, reason: r.listening ? null : r.reason };
  }

  // When the session in progress next needs to send, if ever.
  _due(active) {
    if (!active || active.refused) return Infinity;
    let at = this.sentAt + HEARTBEAT_MS;
    if (this.changedAt !== null) at = Math.min(at, this.changedAt + SOON_MS);
    if (this.reported) {
      const { at: since, listening } = this.reported;
      const status = this._status();
      if (status && JSON.stringify(status) !== this.delivered) at = Math.min(at, since + SOON_MS);
      if (!listening && performance.now() < since + BLIP_MS) at = Math.min(at, since + BLIP_MS);
    }
    return at;
  }

  // One timer at most, and none when there is nothing to do.
  _plan() {
    clearTimeout(this.timer);
    if (this.sending) return;
    const at = this.sessions.some((s) => s.ended) ? 0 : this._due(this._active);
    if (at === Infinity) return;
    this.timer = setTimeout(() => this._send(), Math.max(0, Math.max(at, this.retryAt) - performance.now()));
  }

  async _send() {
    // What is going on now comes before what is over.
    const active = this._active;
    const session = this._due(active) <= performance.now() ? active : this.sessions.find((s) => s.ended);
    if (!session) return this._plan();
    this.sending = true;
    this.sentAt = performance.now();
    if (!session.ended) this.changedAt = null;
    let batch = [];
    const registering = !session.registered;
    try {
      if (!session.registered) {
        await this._post('session', session, { started_ms: session.startedAt, sent_ms: Date.now() });
        session.registered = true;
        this._save();
      }
      const waiting = Object.values(session.outbox);
      batch = waiting.slice(0, this.limit);
      const last = session.ended && batch.length === waiting.length;
      const status = last ? { ended: true, listening: false, reason: 'stopped' } : session.ended ? null : this._status();
      const rev = this._nextRev(session);
      this._save();
      await this._post('sync', session, { records: batch, status: status && { ...status, rev, sent_ms: Date.now() } });
      this._delivered(session, batch);
      if (last) this.sessions = this.sessions.filter((s) => s !== session);
      else if (!session.ended) {
        if (status) this.delivered = JSON.stringify(status);
        if (batch.length < waiting.length) this.changedAt ??= performance.now();
      }
      if (batch.length === waiting.length) this.limit = BATCH;
      this.failures = 0;
      this.absent = false;
      this.retryAt = 0;
      this.lastOk = Date.now();
    } catch (error) {
      this._failed(error, session, batch, registering);
    }
    this._save();
    this.sending = false;
    this._plan();
    this.onchange();
  }

  // Keeps what has changed again since it was sent.
  _delivered(session, batch) {
    for (const { id, rev } of batch) if (session.outbox[id]?.rev === rev) delete session.outbox[id];
  }

  _failed(error, session, batch, registering) {
    console.warn('sync:', error.message);
    if (!session.ended) this.changedAt ??= performance.now();
    if (registering && error.foreign && [404, 405, 501].includes(error.status)) {
      // A plain file server answered: a copy of these pages put up without the
      // API. Our own server says no in JSON. Look again only now and then, in
      // case it was a deployment on its way in.
      this.absent = true;
      this.failures++;
      this.retryAt = performance.now() + ABSENT_MS;
      return;
    }
    if ([400, 413, 422].includes(error.status) && batch.length) {
      // Something in there will never be accepted. Find it and let it go, so
      // that it does not hold up the rest.
      if (batch.length > 1) this.limit = 1;
      else this._delivered(session, batch);
      return;
    }
    if (error.status === 403 || error.status === 409) {
      // Somebody else's session. Retrying cannot help.
      session.refused = true;
      if (session.ended) this.sessions = this.sessions.filter((s) => s !== session);
      return;
    }
    if (error.status === 404) session.registered = false;
    this.failures++;
    this.retryAt = performance.now() + Math.min(60_000, 2000 * 2 ** (this.failures - 1)) * (0.5 + Math.random() / 2);
  }

  async _post(path, session, body) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(this.api + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}`, 'X-Session': session.id },
        body: JSON.stringify(body),
        cache: 'no-store',
        signal: abort.signal,
        keepalive: session.ended, // people close the page after pressing stop
      });
      const answer = await response.json().catch(() => null);
      // Anything else that answers 200, such as a login page, is not our server.
      if (!response.ok || !answer?.ok) {
        const refused = new Refused(response.ok ? 0 : response.status, `${response.status} ${answer?.error ?? ''}`);
        refused.foreign = typeof answer?.error !== 'string'; // not in our server's words
        throw refused;
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
