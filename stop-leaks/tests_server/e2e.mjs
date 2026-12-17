// The real server and monitor page, with sync.js and share.js feeding them from
// a page that has the listener's store but no microphone. About a minute.
//
//   TEST_PG=postgresql://... uv run node tests_server/e2e.mjs [directory for screenshots]
//
// TEST_PG is as for the other tests. Needs Chrome, and Playwright installed globally.
import assert from 'node:assert/strict';
import { execSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(execSync('npm root -g').toString().trim() + '/');
const { chromium } = require('playwright');
const out = process.argv[2] ?? join(tmpdir(), 'stop-leaks-e2e-server');
mkdirSync(out, { recursive: true });
const root = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- database and server ----

assert(process.env.TEST_PG, 'set TEST_PG');
const DB = 'stop_leaks_e2e';
const url = process.env.TEST_PG.replace(/[^/]*$/, DB);
const psql = (db, ...args) => execSync(['psql', db, '-qAt', '-v', 'ON_ERROR_STOP=1', ...args].map((a) => `'${a}'`).join(' '), { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
psql(process.env.TEST_PG, '-c', `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
psql(process.env.TEST_PG, '-c', `CREATE DATABASE ${DB}`);
psql(url, '-1', '-f', 'server/schema.sql');

const PORT = 20000 + (process.pid % 20000);
const base = `http://localhost:${PORT}`;
let server;
async function serve(env = {}) {
  server = spawn('python', ['-m', 'uvicorn', 'server.dev:app', '--port', PORT, '--log-level', 'warning'], {
    cwd: root, stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: url, DATABASE_URL_UNPOOLED: url, KEEPALIVE_SECONDS: '2', STALE_SECONDS: '60', PYTHONDONTWRITEBYTECODE: '1', ...env },
  });
  for (;;) {
    if (await fetch(base).then(() => true, () => false)) return;
    await sleep(100);
  }
}
async function stopServing() {
  const gone = new Promise((r) => server.once('exit', r));
  server.kill('SIGKILL');
  await gone;
}

// ---- pages ----

const problems = [];
function watchForProblems(page, name) {
  page.on('pageerror', (e) => problems.push(`${name}: ${e}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
}

const LISTENER = `<!DOCTYPE html><link rel="stylesheet" href="style.css"><section id="share"></section><script type="module">
  import { Database } from './js/database.js';
  import { DEFAULTS } from './js/detector.js';
  import { Recorder } from './js/recorder.js';
  import { Store } from './js/store.js';
  import { Sync } from './sync.js';
  import { showShare } from './share.js';
  const database = new Database();
  const saved = await database.load();
  const store = new Store(database, saved);
  const share = () => showShare(document.getElementById('share'), sync.session);
  const sync = new Sync({ saved: saved.get('sync'), save: (state) => database.set('sync', state), onchange: share });
  store.subscribe((change, detail) => sync.change(change, detail));
  const recorder = new Recorder(store, DEFAULTS);
  share();
  // Stands in for the sound.
  Object.assign(window, { store, sync, recorder,
    start: () => recorder.start(Date.now()),
    stop: () => recorder.stop(Date.now()),
    hear: (listening, reason) => (store.live.lastHeard = Date.now(), store.saveLive(), recorder)._setListening(listening, Date.now(), reason),
    noise: (ago = 0) => store.add({ kind: 'noise', start: Date.now() - ago, startKnown: true, end: null, endKnown: null }),
    hush: (more) => store.update(store.current('noise'), { end: Date.now(), endKnown: true, endReason: 'stopped', level: 8.2, peak: 9, ...more }),
  });
  if (store.live.wanted) start();
</script>`;

async function openListener(context) {
  const page = await context.newPage();
  watchForProblems(page, 'listener');
  await page.route('**/listener-for-test', (r) => r.fulfill({ contentType: 'text/html', body: LISTENER }));
  await page.goto(`${base}/listener-for-test`);
  await page.waitForFunction(() => window.sync);
  return page;
}

async function openMonitor(context, link) {
  const page = await context.newPage();
  watchForProblems(page, 'monitor');
  await page.addInitScript(() => {
    window.notes = [];
    const Real = window.Notification;
    window.Notification = class extends Real {
      constructor(title, options) { super(title, options); window.notes.push(`${title} | ${options.body}`); }
    };
  });
  await page.goto(link);
  return page;
}
const headline = (page, text, timeout = 5000) => page.waitForFunction((t) => document.getElementById('headline').textContent.startsWith(t), text, { timeout });
const notes = (page) => page.evaluate(() => window.notes);
const shot = (page, name) => page.screenshot({ path: join(out, `${name}.png`), fullPage: true });
const inDb = (sql) => psql(url, '-c', sql);

const browser = await chromium.launch({ channel: 'chrome' });
const requests = [];
let step = '';
const say = (text) => { step = text; console.log(text); };
try {
  await serve();
  const ipad = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  const laptop = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['notifications'] });
  let listener = await openListener(ipad);
  listener.on('request', (r) => { if (r.url().includes('/api/')) requests.push(r); });

  say('starting without a network');
  await ipad.setOffline(true);
  await listener.evaluate(() => {
    start();
    noise(20000);
    hush();
  });
  const session = await listener.evaluate(() => sync.session);
  assert.match(session.link, /\/monitor#[0-9A-Z]{5}-[0-9A-Z]{5}$/);
  const monitor = await openMonitor(laptop, session.link);
  assert.equal(new URL(monitor.url()).pathname + new URL(monitor.url()).hash, `/monitor.html#${session.text}`);
  await headline(monitor, 'Waiting');
  const polls = [];
  monitor.on('request', (r) => { if (r.url().includes('/api/')) polls.push(r); });
  await sleep(3000);
  assert.ok(polls.length <= 1, `no hot loop while waiting: ${polls.length}`);
  await shot(monitor, '1-waiting');

  say('the network comes back');
  await ipad.setOffline(false);
  await listener.evaluate(() => hear(true));
  await headline(monitor, 'Quiet', 10000);
  assert.equal(await monitor.locator('#entries li').count(), 1);

  say('a noise');
  await listener.evaluate(() => noise(12000));
  let t = Date.now();
  await headline(monitor, 'Noise 0:1');
  console.log(`  shown after ${Date.now() - t} ms, of which 250 are sync.js collecting`);
  assert.match((await notes(monitor)).at(-1), /^Noise started/);
  await shot(monitor, '2-noise');
  // Updates every few seconds stay on the device.
  const before = requests.length;
  for (let i = 0; i < 5; i++) await listener.evaluate((i) => store.update(store.current('noise'), { level: i }), i);
  await sleep(700);
  assert.equal(requests.length, before);

  say('the monitor reloads');
  await monitor.reload();
  await headline(monitor, 'Noise 0:');
  await sleep(500);
  assert.deepEqual(await notes(monitor), [], 'nothing is announced twice');

  say('the listener reloads: same session, and the noise it lost track of is closed');
  await listener.close();
  listener = await openListener(ipad);
  assert.deepEqual(await listener.evaluate(() => sync.session), session);
  await headline(monitor, 'Quiet');
  assert.match((await notes(monitor)).at(-1), /^Lost track of the noise/);
  await listener.evaluate(() => { hear(true); noise(); });
  await headline(monitor, 'Noise');
  assert.equal((await notes(monitor)).length, 2);
  assert.equal(inDb('SELECT count(*) FROM noise_sessions'), '1');

  say('the server goes away, and comes back');
  await stopServing();
  await listener.evaluate(() => hush());
  await headline(monitor, 'Monitor offline', 10000);
  await shot(monitor, '3-offline');
  await sleep(3000);
  assert.equal(await listener.evaluate(() => sync.info.pending), 1);
  assert.equal(await listener.evaluate(() => sync.info.state), 'failing');
  await serve();
  await headline(monitor, 'Quiet', 40000);
  await monitor.waitForFunction(() => window.notes.length > 2, null, { timeout: 40000 });
  assert.match((await notes(monitor)).at(-1), /^Noise stopped after/);
  assert.equal(await listener.evaluate(() => sync.info.pending), 0);
  assert.equal(inDb('SELECT count(*), count(end_ms) FROM noise_records WHERE kind = $$noise$$'), '3|3');

  say('only noises of 3 s or more');
  await monitor.fill('#min-seconds', '3');
  await monitor.press('#min-seconds', 'Enter');
  const told = (await notes(monitor)).length;
  await listener.evaluate(() => noise());
  await headline(monitor, 'Noise');
  await sleep(1000);
  await listener.evaluate(() => hush());
  await headline(monitor, 'Quiet');
  assert.equal((await notes(monitor)).length, told, 'short one');
  await listener.evaluate(() => noise());
  t = Date.now();
  await monitor.waitForFunction((n) => window.notes.length > n, told);
  console.log(`  told after ${Date.now() - t} ms`);
  assert.ok(Date.now() - t > 2800 && Date.now() - t < 4000);
  await shot(monitor, '4-noise-with-history');

  say('not listening: blips are kept quiet, real trouble is not');
  await listener.evaluate(() => hear(false, 'mic-muted'));
  await sleep(2000);
  await listener.evaluate(() => hear(true));
  await sleep(1000);
  assert.ok((await monitor.textContent('#headline')).startsWith('Noise'));
  await listener.evaluate(() => {
    hear(false, 'mic-muted');
    hush({ endKnown: false, endReason: 'lost' });
    store.add({ kind: 'gap', start: Date.now(), end: null, endKnown: null, reason: 'mic-muted' });
  });
  await headline(monitor, 'Not listening', 15000);
  assert.match((await notes(monitor)).at(-1), /^The device is not listening/);
  await shot(monitor, '5-not-listening');

  say('a false start is taken back');
  const rows = await monitor.locator('#entries li').count();
  await listener.evaluate(() => { store.remove(store.current('gap')); hear(true); });
  await headline(monitor, 'Quiet');
  assert.equal(await monitor.locator('#entries li').count(), rows - 1);

  say('a second session does not show in the first');
  const second = await openListener(await browser.newContext());
  await second.evaluate(() => {
    start();
    hear(true);
    noise();
  });
  await second.waitForFunction(() => sync.info.registered && !sync.info.pending);
  await sleep(500);
  assert.ok((await monitor.textContent('#headline')).startsWith('Quiet'));

  say('a connection that dies without a word is noticed after sleep');
  // What the page sees when a laptop wakes: its timers have been away.
  await monitor.evaluate(() => { const now = Date.now; Date.now = () => now() + 200_000; });
  const asked = polls.length;
  await sleep(21000);
  assert.ok(polls.length > asked, 'asked again');
  assert.ok((await monitor.textContent('#headline')).startsWith('Quiet'));

  say('stop ends the session');
  await listener.evaluate(() => { stop(); });
  await headline(monitor, 'Finished');
  assert.match((await notes(monitor)).at(-1), /^Listening was stopped/);
  await sleep(500);
  const after = polls.length;
  await sleep(3000);
  assert.equal(polls.length, after, 'no more requests');
  assert.equal(inDb(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`), '0');
  await shot(monitor, '6-finished');
  assert.equal(await listener.evaluate(() => sync.session), null);
  assert.deepEqual(await listener.evaluate(() => sync.sessions), []);
  await listener.evaluate(() => { start(); });
  assert.notEqual((await listener.evaluate(() => sync.session)).id, session.id);
  await listener.waitForFunction(() => sync.info.registered);
  assert.equal(inDb(`SELECT count(*) FROM noise_records WHERE reason = $$stopped$$ AND kind = $$gap$$`), '0');
  await shot(listener, '7-share');

  say('stopping without a network, and starting again');
  const firstId = (await listener.evaluate(() => sync.session)).id;
  await ipad.setOffline(true);
  await listener.evaluate(() => { noise(5); hush(); stop(); start(); });
  await sleep(1000);
  await listener.reload();
  await ipad.setOffline(false);
  listener = await openListener(ipad);
  for (let i = 0; i < 100 && inDb(`SELECT ended_at IS NOT NULL AND records = 2 FROM noise_sessions WHERE id = $$${firstId}$$`) !== 't'; i++) await sleep(200);
  assert.equal(inDb(`SELECT ended_at IS NOT NULL AND records = 2 FROM noise_sessions WHERE id = $$${firstId}$$`), 't');

  say('home, typing a code, a wrong code');
  await monitor.click('text=Follow another');
  await monitor.waitForSelector('#recent-list li');
  await monitor.fill('#code', 'nope');
  await monitor.click('text=Follow');
  assert.match(await monitor.textContent('#code-problem'), /not a code/);
  await shot(monitor, '8-home');
  await monitor.fill('#code', session.text.toLowerCase().replace('-', ' ').replaceAll('0', 'o').replaceAll('1', 'l'));
  await monitor.press('#code', 'Enter');
  await headline(monitor, 'Finished');

  say('an iPad that goes silent');
  await stopServing();
  await serve({ STALE_SECONDS: '4' });
  const third = await openListener(await browser.newContext());
  await third.evaluate(() => { start(); hear(true); });
  const quiet = await openMonitor(laptop, await third.evaluate(() => sync.session.link));
  await headline(quiet, 'Quiet');
  await third.context().close();
  await headline(quiet, 'Device not heard from', 8000);
  assert.match((await notes(quiet))[0], /^Device not heard from/);

  say('Android: notifications come from the service worker');
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ['notifications'], userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36' });
  const android = await phone.newPage();
  watchForProblems(android, 'android');
  await android.addInitScript(() => {
    const { requestPermission } = Notification;
    window.Notification = class { constructor() { throw new TypeError('Illegal constructor'); } static permission = 'granted'; static requestPermission = requestPermission; };
  });
  await android.goto(session.link);
  await headline(android, 'Finished');
  await android.click('#notify-test');
  await android.waitForFunction(async () => (await (await navigator.serviceWorker.getRegistration('monitor'))?.getNotifications())?.[0]?.title === 'This is a test');
  await shot(android, '9-phone');

  say('iPhone: says that it cannot');
  const iphone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' })).newPage();
  watchForProblems(iphone, 'iphone');
  await iphone.addInitScript(() => { delete window.Notification; });
  await iphone.goto(session.link);
  await headline(iphone, 'Finished');
  assert.match(await iphone.textContent('#notify-state'), /do not let/);
  assert.equal(await iphone.locator('#notify button:visible').count(), 0);
  await shot(iphone, '10-iphone');

  assert.deepEqual(problems, []);
  console.log(`passed, screenshots in ${out}`);
} catch (error) {
  console.error(`FAILED at: ${step}`, problems);
  for (const context of browser.contexts()) for (const page of context.pages()) await shot(page, `failed-${Math.random()}`).catch(() => {});
  throw error;
} finally {
  await browser.close();
  server.kill();
}
