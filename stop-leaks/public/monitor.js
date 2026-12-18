// The monitor page. It always has one request waiting at the server, which is
// answered when something changes, and then asks again.

import { Announcer, REASONS, clock, currentNoise, length, loudness } from './monitor-core.js';
import { formatId, parseId } from './session-id.js';

const $ = (id) => document.getElementById(id);

const PREFIX = 'stop-leaks-monitor:';
const HOUR = 3600_000;
// A waiting request keeps the server's free allowance running down, so do not
// wait for ever for something that is not coming.
const GIVE_UP_MS = { unregistered: 2 * HOUR, silent: 6 * HOUR };

const load = (key, otherwise) => {
  try { return JSON.parse(localStorage.getItem(PREFIX + key)) ?? otherwise; } catch { return otherwise; }
};
const save = (key, value) => {
  try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* it only serves convenience */ }
};
const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const el = (tag, className, text = '') => Object.assign(document.createElement(tag), { className, textContent: text });

let settings = { minSeconds: 0, ...load('settings') };
let watch = null; // the Watch for the session in the address, if any

// ---- following one session ----

class Watch {
  constructor(id) {
    this.id = id;
    this.records = new Map();
    this.status = null;
    this.cursor = null;
    this.clockAhead = 0; // server clock minus ours
    this.announcer = new Announcer(load(`told:${id}`, []));
    this.until = null;
    this.failures = 0;
    this.failingSince = null;
    this.stateSince = Date.now();
    this.over = false; // no longer asking: ended, given up, or left
    this.gaveUp = false;
    this.run();
  }

  get serverNow() { return Date.now() + this.clockAhead; }

  close() {
    this.over = true;
    this.abort?.abort();
    this.resume?.();
  }

  // Drops whatever is going on, a request or a pause, and asks at once.
  restart() {
    this.restarting = true;
    this.abort?.abort();
    this.resume?.();
  }

  async run() {
    while (!this.over) {
      this.restarting = false;
      const asked = Date.now();
      const { cursor } = this;
      try {
        const body = await this.ask();
        if (this.over) return;
        this.connected();
        const changed = this.accept(body);
        render();
        // Cannot happen, but if it did it should not become a tight loop.
        if (!changed && this.cursor === cursor && Date.now() - asked < 1000) await this.pause(5000);
      } catch (error) {
        if (this.over) return;
        if (this.restarting) continue;
        console.warn('monitor:', error.message);
        this.failures++;
        this.failingSince ??= Date.now();
        render();
        await this.pause(Math.min(30_000, 1000 * 2 ** (this.failures - 1)) * (0.5 + Math.random() / 2));
      }
    }
  }

  pause(ms) {
    return new Promise((resolve) => {
      this.resume = resolve;
      setTimeout(resolve, ms);
    });
  }

  connected() {
    if (!this.failures) return;
    this.failures = 0;
    this.failingSince = null;
    render();
  }

  async ask() {
    this.abort = new AbortController();
    this.askedAt = this.lastByteAt = Date.now();
    const query = new URLSearchParams();
    if (this.cursor !== null) query.set('cursor', this.cursor);
    if (this.status) query.set('state', this.status.state);
    if (this.until) query.set('until_ms', Math.ceil(this.until));
    const response = await fetch(`api/poll?${query}`, { headers: { 'X-Session': this.id }, cache: 'no-store', signal: this.abort.signal });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      this.lastByteAt = Date.now();
      if (response.ok && !text.trim()) {
        // Blanks: the server has looked, and is waiting for news.
        this.connected();
        if (this.lastByteAt - this.askedAt > 5000) this.hearsBlanks = true;
      }
    }
    const body = JSON.parse(text);
    if (!response.ok || !body.status) throw new Error(body.error ?? `status ${response.status}`);
    return body;
  }

  accept(body) {
    const before = this.status?.state;
    if (body.reset) this.records.clear();
    for (const r of body.records) {
      if (r.deleted) this.records.delete(r.id);
      else this.records.set(r.id, r);
    }
    this.cursor = body.cursor;
    this.status = body.status;
    if (body.now_ms) this.clockAhead = body.now_ms - Date.now();
    if (before !== body.status.state) this.stateSince = Date.now();
    if (body.more) return true;
    this.announce();
    if (body.status.state !== 'unregistered') remember(this);
    if (body.status.state === 'ended') this.over = true;
    if (Date.now() - this.stateSince > GIVE_UP_MS[body.status.state]) this.over = this.gaveUp = true;
    return body.records.length > 0 || before !== body.status.state;
  }

  announce() {
    if (!this.status) return;
    const { notices, until } = this.announcer.update({ records: [...this.records.values()], status: this.status, now: this.serverNow }, settings.minSeconds * 1000);
    this.until = until;
    save(`told:${this.id}`, this.announcer.started);
    for (const notice of notices) notify(notice);
  }

  // Timers are late or stopped in hidden tabs and sleeping laptops. These checks
  // are for noticing that afterwards. Nothing else depends on them.
  check(sinceLastCheck) {
    if (this.over || this.failures) return;
    const now = Date.now();
    if (sinceLastCheck > 150_000 // we were asleep, and the connection may be dead without our knowing
      || (this.hearsBlanks && now - this.lastByteAt > 80_000) // they come every 25 s
      || now - this.askedAt > 330_000) this.restart(); // no function lives this long
  }
}

let checkedAt = Date.now();
setInterval(() => {
  const now = Date.now();
  watch?.check(now - checkedAt);
  checkedAt = now;
}, 20_000);
addEventListener('online', () => watch?.restart());

// ---- sessions opened in this browser ----

function remember({ id, status, records }) {
  const all = load('sessions', []);
  const before = all.find((s) => s.id === id);
  const now = { id, startedAt: status.started_ms, ended: status.state === 'ended', noises: [...records.values()].filter((r) => r.kind === 'noise').length };
  if (JSON.stringify(before) === JSON.stringify(now)) return;
  const kept = [now, ...all.filter((s) => s.id !== id)].sort((a, b) => b.startedAt - a.startedAt);
  for (const s of kept.splice(30)) localStorage.removeItem(`${PREFIX}told:${s.id}`);
  save('sessions', kept);
}

const dayAndTime = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const count = (n) => `${n} ${n === 1 ? 'noise' : 'noises'}`;

function renderHome() {
  const all = load('sessions', []);
  $('recent').hidden = !all.length;
  $('recent-list').replaceChildren(...all.map((s) => {
    const a = el('a', '');
    a.href = `#${formatId(s.id)}`;
    a.append(el('span', 'id', formatId(s.id)), el('span', 'when', `${dayAndTime(s.startedAt)}, ${count(s.noises)}${s.ended ? '' : ', not finished when last seen'}`));
    const li = el('li', '');
    li.append(a);
    return li;
  }));
}

$('open').onsubmit = (event) => {
  event.preventDefault();
  const id = parseId($('code').value);
  setText($('code-problem'), id ? '' : 'That is not a code. It has 10 letters and digits, like ABCDE-12345.');
  if (id) location.hash = formatId(id);
};

// ---- notifications ----

const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const android = /Android/.test(navigator.userAgent);

async function notify({ title, body, tag }) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const options = { body, tag, renotify: true, requireInteraction: true, data: { url: location.href } };
  try {
    const n = new Notification(title, options);
    n.onclick = () => { window.focus(); n.close(); };
  } catch {
    // Chrome on Android refuses, and wants a service worker to do it.
    try {
      const worker = await navigator.serviceWorker.register('monitor-sw.js', { scope: 'monitor' });
      await navigator.serviceWorker.ready;
      await worker.showNotification(title, options);
    } catch (error) {
      console.warn('monitor: cannot notify:', error.message);
      setText($('notify-state'), 'This browser would not show a notification. Keep this page in view instead.');
    }
  }
}

function renderNotify() {
  const permission = 'Notification' in window ? Notification.permission : 'missing';
  const phone = android ? ' Phones put hidden pages to sleep, so with the screen off or another app in front they may come late or not at all.' : '';
  setText($('notify-state'), {
    missing: ios
      ? 'iPhones and iPads do not let an ordinary page show notifications. Keep this page in view, or open the link on a computer to be notified there.'
      : 'This browser cannot show notifications from this page. Keep it in view instead.',
    default: `Get one when a noise starts or stops, or when the device stops listening. They work while this page is open, in any tab.${phone}`,
    granted: `On, for as long as this page is open, in any tab.${phone}`,
    denied: 'Blocked. To get them, allow notifications for this site in the browser\'s settings.',
  }[permission]);
  $('notify-on').hidden = permission !== 'default';
  $('notify-test').hidden = permission !== 'granted';
  $('min-label').hidden = permission === 'missing';
}

$('notify-on').onclick = async () => {
  await Notification.requestPermission();
  renderNotify();
};
$('notify-test').onclick = () => notify({ title: 'This is a test', body: 'Notifications from stop-leaks look like this.', tag: 'test' });
$('min-seconds').value = settings.minSeconds;
$('min-seconds').onchange = () => {
  const seconds = Math.round($('min-seconds').valueAsNumber);
  settings = { ...settings, minSeconds: seconds > 0 ? Math.min(seconds, 86400) : 0 };
  $('min-seconds').value = settings.minSeconds;
  save('settings', settings);
  if (!watch || watch.over) return;
  watch.announce();
  watch.restart(); // the server is told when to answer
};

// ---- drawing ----

function stopwatch(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n) => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

// Device time to server time
const at = (ms) => ms + (watch.status.clock_offset_ms ?? 0);

function describe() {
  const { status } = watch;
  if (!status) return { state: 'waiting', headline: 'Connecting', detail: '' };
  const noise = currentNoise(watch.records.values());
  switch (status.state) {
    case 'unregistered':
      return { state: 'waiting', headline: 'Waiting', detail: 'Nothing from this recording yet. If the device has no network, it will appear once it does. Otherwise check the code.' };
    case 'silent':
      return { state: 'deaf', headline: 'Device not heard from', detail: `Since ${clock(status.last_seen_ms)}. Its battery may be flat or its network down.${noise ? ` A noise was running, since ${clock(noise.start_ms)}.` : ''}` };
    case 'interrupted':
      if (status.reason === 'starting') return { state: 'waiting', headline: 'Starting', detail: 'The device is about to listen.' };
      if (status.reason === 'paused') return { state: 'waiting', headline: 'Paused', detail: `Paused on the device at ${clock(status.since_ms)}. Nothing is being listened for until it is resumed there.` };
      return { state: 'deaf', headline: 'Not listening', detail: `Since ${clock(status.since_ms)}${REASONS[status.reason] ? `: ${REASONS[status.reason]}` : ''}.` };
    case 'ended':
      return { state: 'waiting', headline: 'Finished', detail: `Listening was stopped at ${clock(status.since_ms)}. The next recording has a new link.` };
  }
  if (noise) return { state: 'noise', headline: `Noise ${stopwatch(watch.serverNow - at(noise.start_ms))}`, title: `Noise since ${clock(noise.start_ms)}`, detail: `${noise.start_known === false ? 'Already running at' : 'Since'} ${clock(noise.start_ms)}.${loudness(noise) ? ` So far ${loudness(noise)}.` : ''}`, running: true };
  const last = [...watch.records.values()].filter((r) => r.kind === 'noise').sort((a, b) => b.start_ms - a.start_ms)[0];
  return { state: 'quiet', headline: 'Quiet', detail: last ? `Listening. Last noise ended ${clock(last.end_ms)}, after ${length(last.end_ms - last.start_ms)}.` : 'Listening. No noise so far.' };
}

let ticker;
let drawn = null; // what the log on screen was made from

function render() {
  clearTimeout(ticker);
  if (!watch) return;
  let view = describe();
  // One failure is often a blip, and is retried within a second.
  if (watch.failures > 1) {
    view = { state: 'offline', headline: 'Monitor offline', detail: `This computer cannot reach the server, since ${clock(watch.failingSince)}. Trying again.${watch.status ? ` Before that: ${(view.title ?? view.headline).toLowerCase()}.` : ''}` };
  } else if (watch.gaveUp) {
    view = { state: 'offline', headline: 'Stopped watching', detail: watch.status.state === 'silent' ? `The device has not been heard from since ${clock(watch.status.last_seen_ms)}.` : 'Nothing came from this recording.' };
  }
  document.body.dataset.state = view.state;
  document.title = `${view.title ?? view.headline} – stop-leaks`;
  setText($('headline'), view.headline);
  setText($('detail'), view.detail);
  $('again').hidden = !(watch.failures > 1 || watch.gaveUp);
  setText($('again'), watch.gaveUp ? 'Watch again' : 'Try now');
  renderLog();
  // Only for the running length on screen. Not needed, and not done, when hidden.
  if (view.running && !document.hidden) ticker = setTimeout(render, 1000);
}

$('again').onclick = () => (watch.gaveUp ? open() : watch.restart());

function renderLog() {
  const records = [...watch.records.values()].filter((r) => r.kind !== 'note' || r.reason === 'quieter').sort((a, b) => b.start_ms - a.start_ms);
  const current = currentNoise(records);
  const { state, since_ms: since } = watch.status ?? {};
  // How far the open ones have come, as far as is known.
  const now = { ended: since, silent: watch.status?.last_seen_ms }[state] ?? watch.serverNow;
  const span = (r) => (r.end_ms === null ? now - at(r.start_ms) : r.end_ms - r.start_ms);

  const key = `${watch.id} ${watch.cursor} ${state}`;
  if (drawn !== key) {
    drawn = key;
    const out = [];
    let list;
    let heading;
    for (const r of records) {
      const day = new Date(r.start_ms).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
      if (day !== heading) {
        heading = day;
        out.push(el('h3', '', day), list = el('ol', ''));
      }
      list.append(row(r, r === current || r.kind === 'gap'));
    }
    $('entries').replaceChildren(...out);
    const started = watch.status?.started_ms;
    $('which').replaceChildren(`Recording ${formatId(watch.id)}${started ? `, started ${dayAndTime(started)}` : ''}. `, Object.assign(el('a', '', 'Follow another'), { href: '#' }));
  }
  for (const li of $('entries').querySelectorAll('[data-open]')) {
    const r = watch.records.get(li.dataset.open);
    setText(li.querySelector('.length'), `${state === 'silent' ? 'at least ' : ''}${length(span(r))}`);
  }

  const total = (kind) => records.filter((r) => r.kind === kind && (r.end_ms !== null || kind === 'gap' || r === current)).reduce((sum, r) => sum + Math.max(0, span(r)), 0);
  const noises = records.filter((r) => r.kind === 'noise').length;
  const deaf = total('gap');
  setText($('summary'), noises || deaf ? `${count(noises)}${noises ? `, ${length(total('noise'))} in all` : ''}.${deaf ? ` Not listening for ${length(deaf)}.` : ''}` : 'Nothing yet.');
}

function row(r, live) {
  const open = r.end_ms === null;
  const li = el('li', r.kind + (open && live ? ' open' : ''));
  if (r.kind === 'note') {
    li.append(el('span', 'when', clock(r.start_ms)), el('span', 'about', 'The room got quieter: something that was running from the start has stopped'));
    return li;
  }
  const noise = r.kind === 'noise';
  const unknown = r.end_known === false || (open && !live);
  const atLeast = r.end_known === false || r.start_known === false ? 'at least ' : '';
  li.append(
    el('span', 'when', `${r.start_known === false ? 'before ' : ''}${clock(r.start_ms)} – ${unknown ? '?' : open ? 'now' : clock(r.end_ms)}`),
    el('span', 'length', open ? '' : atLeast + length(r.end_ms - r.start_ms)),
  );
  if (open && live) li.dataset.open = r.id;
  const about = [];
  if (!noise) about.push(`Not listening: ${REASONS[r.reason] ?? r.reason}`);
  else {
    about.push(open && live ? 'Noise, in progress' : 'Noise');
    if (loudness(r)) about.push(open && live ? `so far ${loudness(r)}` : loudness(r));
    if (r.start_known === false) about.push('already running when listening began');
    if (r.reason === 'new-normal') about.push(`still running at ${clock(r.end_ms)}, when it was marked as normal`);
    else if (r.end_known === false) about.push(`still running when listening broke off at ${clock(r.end_ms)}`);
    else if (open && !live) about.push('end unknown');
  }
  li.append(el('span', 'about', about.join(', ')));
  return li;
}

// ---- which session ----

function open() {
  watch?.close();
  const id = parseId(location.hash);
  watch = id ? new Watch(id) : null;
  $('home').hidden = Boolean(id);
  $('watch').hidden = !id;
  if (id) {
    renderNotify();
    render();
    return;
  }
  document.title = 'stop-leaks monitor';
  document.body.dataset.state = 'waiting';
  if (location.hash.length > 1) setText($('code-problem'), 'That link has no valid code in it.');
  renderHome();
}

addEventListener('hashchange', open);
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  if (document.hidden || !watch) return;
  // Phones freeze hidden pages, and their connections die.
  if (Date.now() - hiddenAt > 60_000 && Date.now() - watch.lastByteAt > 30_000) watch.restart();
  renderNotify(); // permission may have been changed elsewhere
  render();
});
open();
