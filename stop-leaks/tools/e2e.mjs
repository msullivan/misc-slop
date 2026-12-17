// The real page in headless Chrome, with a WAV file as the microphone.
// Takes about six minutes, in real time. Needs Playwright installed globally.
// usage: node tools/e2e.mjs [directory for screenshots and scratch files]
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { bangs, during, hiss, mix, room, speech } from '../tests/synth.js';

const require = createRequire(execSync('npm root -g').toString().trim() + '/');
const { chromium } = require('playwright');
const out = process.argv[2] ?? join(tmpdir(), 'stop-leaks-e2e');
const profile = join(out, 'profile');
rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });

// What the microphone hears, in seconds from when it is opened.
const RATE = 48000;
const RUNS = [[50, 80], [100, 125], [145, 400]];
const sound = mix(
  room(-60, RATE, 1),
  during([[25, 45], [105, 120]], mix(speech(-35, RATE, 3), bangs(-25, 20, RATE, 4))),
  during(RUNS, hiss(-50, RATE, 2)),
);
const wav = Buffer.alloc(44 + 400 * RATE * 2);
wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(RATE, 24); wav.writeUInt32LE(RATE * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
for (let i = 0; i < 400 * RATE; i++) {
  wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sound(i / RATE) * 32767))), 44 + i * 2);
}
writeFileSync(join(out, 'mic.wav'), wav);

const root = new URL('../public/', import.meta.url);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
// Served from a subdirectory, to prove that the paths are relative.
const server = createServer((req, res) => {
  const path = req.url.replace(/^\/some\/dir\//, '') || 'index.html';
  try {
    res.setHeader('content-type', types[extname(path)] ?? 'application/octet-stream');
    res.end(readFileSync(new URL(path, root)));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://localhost:${server.address().port}/some/dir/`;

const problems = [];
async function launch() {
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    viewport: { width: 1180, height: 820 },
    hasTouch: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${join(out, 'mic.wav')}%noloop`],
  });
  const page = context.pages()[0] ?? (await context.newPage());
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => ['error', 'warning'].includes(m.type()) && console.log('  [console]', m.text()));
  return { context, page };
}
const records = (page) => page.evaluate(() => window.stopLeaks.store.records);
const state = (page) => page.evaluate(() => document.body.dataset.state);
const until = (page, want, timeout = 30000) => page.waitForFunction((w) => document.body.dataset.state === w, want, { timeout });
async function shoot(page, name) {
  for (const [way, width, height] of [['landscape', 1180, 820], ['portrait', 820, 1180]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(1200);
    await page.screenshot({ path: join(out, `${name}-${way}.png`) });
  }
}
const ok = (what) => console.log('ok  ', what);

let { context, page } = await launch();
await page.goto(url);
await shoot(page, '1-start');
await page.evaluate(() => window.stopLeaks.store.subscribe((change, { at }) => { if (change === 'listening') window.heardFrom ??= at; }));
await page.tap('#start');
const t0 = (await (await page.waitForFunction(() => window.heardFrom, null, { timeout: 10000 })).jsonValue());
const at = async (s) => page.waitForTimeout(Math.max(0, t0 + s * 1000 - Date.now()));

assert.deepEqual(await page.evaluate(() => window.stopLeaks.microphone.processing), { on: [], unreported: [] });
assert.equal(await page.evaluate(() => window.stopLeaks.screenLock.held), true);
ok('microphone opened with all processing off, and the screen lock held');
await at(8);
await shoot(page, '2-learning');
await at(44);
assert.equal(await state(page), 'quiet');
assert.equal((await records(page)).filter((r) => r.kind === 'noise').length, 0);
ok('speech and bangs logged nothing');
await at(70);
assert.equal(await state(page), 'noise');
await shoot(page, '3-noise');
await at(135);
await shoot(page, '4-quiet');
const seen = (await records(page)).filter((r) => r.kind === 'noise').map((r) => [(r.start - t0) / 1000, (r.end - t0) / 1000]);
console.log('     expected', JSON.stringify(RUNS.slice(0, 2)), 'logged', JSON.stringify(seen));
assert.equal(seen.length, 2);
seen.forEach((run, i) => run.forEach((v, j) => assert.ok(Math.abs(v - RUNS[i][j]) < 2)));
ok('both refills logged within 2 s, the second with speech over it');

// CPU, by process, with a noise running.
await at(165);
const cdp = await context.browser()?.newBrowserCDPSession().catch(() => null) ?? await context.newCDPSession(page);
const cpu = async () => {
  try {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    return Object.fromEntries(processInfo.map((p) => [`${p.type} ${p.id}`, p.cpuTime]));
  } catch { return null; }
};
const measure = async (name) => {
  const a = await cpu();
  if (!a) return console.log('     CPU not measurable here');
  await page.waitForTimeout(20000);
  const b = await cpu();
  console.log(`     CPU, ${name}:`, Object.keys(b).map((k) => [k.split(' ')[0], (b[k] - (a[k] ?? 0)) / 0.2]).filter(([, v]) => v > 0.05).map(([k, v]) => `${k} ${v.toFixed(1)}%`).join(', '));
};
await measure('full view');
await page.tap('#dim');
await shoot(page, '5-dim');
await measure('dim view');
await page.tap('#dimmed');

// The browser suspends audio for a while in the middle of a run.
await page.evaluate(() => {
  const { ctx } = window.stopLeaks.microphone;
  ctx.resume = () => Promise.resolve();
  ctx.suspend();
  setTimeout(() => delete ctx.resume, 9000);
});
await until(page, 'deaf');
await page.waitForTimeout(2000);
await shoot(page, '6-deaf');
await page.waitForFunction(() => document.body.dataset.state !== 'deaf', null, { timeout: 40000 });
let log = await records(page);
let gap = log.findLast((r) => r.kind === 'gap');
let cut = log.findLast((r) => r.kind === 'noise' && r.end !== null);
console.log(`     gap of ${((gap.end - gap.start) / 1000).toFixed(1)} s, reason ${gap.reason}; run ended as '${cut.endReason}'`);
assert.equal(cut.endReason, 'lost');
assert.equal(gap.reason, 'audio-suspended');
assert.ok(gap.end - gap.start > 4000);
ok('suspended audio: gap logged, run cut short honestly, listening recovered by itself');

// The system takes the microphone away. Reopening it replays the file.
await page.evaluate(() => window.stopLeaks.microphone.stream.getTracks().forEach((t) => t.stop()));
await until(page, 'deaf');
await page.waitForFunction(() => document.body.dataset.state !== 'deaf', null, { timeout: 40000 });
gap = (await records(page)).findLast((r) => r.kind === 'gap');
assert.equal(gap.reason, 'mic-ended');
assert.ok(gap.end > gap.start);
ok('microphone lost: gap logged and microphone reopened by itself');

// Reload in the middle of a run.
await until(page, 'noise', 120000);
const before = (await records(page)).length;
await page.reload();
await page.waitForFunction(() => window.stopLeaks);
log = (await records(page)).slice(before - 1);
assert.equal(log[0].endReason, 'lost');
assert.equal(log[1].reason, 'page-closed');
await page.waitForTimeout(3000);
const alone = (await state(page)) !== 'deaf';
console.log(`     after the reload Chrome ${alone ? 'let listening resume without a tap' : 'wanted a tap'}`);
if (!alone) await page.tap('#resume');
await page.waitForFunction(() => document.body.dataset.state !== 'deaf', null, { timeout: 40000 });
assert.equal((await records(page)).filter((r) => r.end === null && r.kind === 'gap').length, 0);
assert.ok((await records(page)).findLast((r) => r.note === 'learned').seq < log[0].seq);
assert.equal(new Set((await records(page)).map((r) => r.session)).size, 1);
ok('reload: log kept, same session, gap logged, background not learned again');

// The power goes: kill the browser outright in the middle of a run.
await until(page, 'noise', 120000);
await page.waitForTimeout(8000);
const killedAt = Date.now();
// (the brackets stop the pattern matching the shell that runs pkill)
execSync(`pkill -9 -f -- "[-]-user-data-dir=${profile}"`);
await new Promise((r) => setTimeout(r, 3000));
({ context, page } = await launch());
await page.goto(url);
await page.waitForFunction(() => window.stopLeaks);
log = (await records(page)).slice(-2);
console.log(`     killed; last known listening was ${((killedAt - log[1].start) / 1000).toFixed(1)} s before that`);
assert.equal(log[0].kind, 'noise');
assert.equal(log[0].endReason, 'lost');
assert.equal(log[1].reason, 'page-closed');
assert.ok(killedAt - log[1].start < 10000);
ok('browser killed: run and gap are in the log afterwards');

// Export, stop, clear, and a second tab.
const second = await context.newPage();
await second.goto(url);
await second.waitForFunction(() => document.querySelector('#detail').textContent.includes('another tab'), null, { timeout: 10000 });
await second.close();
ok('a second tab refuses to run');
await page.bringToFront();
const download = page.waitForEvent('download');
await page.tap('#export');
const csv = readFileSync(await (await download).path(), 'utf8');
writeFileSync(join(out, 'export.csv'), csv);
assert.equal(csv.trim().split('\r\n').length, 1 + (await records(page)).length);
await page.tap('#stop');
await page.tap('#clear');
await page.tap('#confirm-clear button[value=no]');
assert.ok((await records(page)).length > 0);
await page.tap('#clear');
await shoot(page, '7-clear');
await page.tap('#confirm-clear button[value=yes]');
assert.equal((await records(page)).length, 0);
ok('CSV exported; clearing asks first');

assert.deepEqual(problems, []);
await context.close();
server.close();
console.log('all passed');
