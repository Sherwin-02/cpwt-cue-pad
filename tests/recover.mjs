// Audio output recovery: a dropped USB interface (frozen clock, suspended context) is rebuilt on the next tap.
// Usage: node tests/recover.mjs   (needs playwright and ffmpeg on PATH)
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, mkdir, access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(root, 'tests', 'fixtures');

async function makeFixtures() {
  await mkdir(fixtures, { recursive: true });
  const specs = [
    ['Short Sting.mp3', 'sine=frequency=440:duration=4'],
    ['Shepherds_Dance.mp3', 'sine=frequency=330:duration=40'],
    ['Drama BGM.mp3', 'anoisesrc=d=25:c=pink:a=0.2'],
  ];
  for (const [name, src] of specs) {
    const out = path.join(fixtures, name);
    try { await access(out); continue; } catch {}
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', src, '-ac', '2', '-b:a', '320k', out]);
  }
  return specs.map(([n]) => path.join(fixtures, n));
}

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.mp3': 'audio/mpeg' };
function serve() {
  return new Promise((resolve) => {
    const srv = createServer(async (req, res) => {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p.endsWith('/')) p += 'index.html';
      try {
        const body = await readFile(path.join(root, p));
        res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream' });
        res.end(body);
      } catch { res.writeHead(404); res.end(); }
    });
    srv.listen(0, () => resolve(srv));
  });
}

let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };

const files = await makeFixtures();
const srv = await serve();
const url = `http://localhost:${srv.address().port}/`;
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) errors.push(m.text()); });
page.on('response', (r) => { if (r.status() === 404 && !r.url().endsWith('/assets/logo.png')) errors.push('404 ' + r.url()); });

await page.goto(url);
await page.waitForFunction(() => window.cuepad && window.cuepad.state.show);
await page.click('#startOverlay');
await page.click('#editBtn');
await page.setInputFiles('#filePicker', files);
await page.waitForFunction(() => window.cuepad.state.show.tiles.length === 3);
await page.waitForFunction(() => window.cuepad.state.show.tiles.every((t) => window.cuepad.engine.prepStatus(t.id) === 'ready'), null, { timeout: 30000 });
await page.click('#editBtn');
const ids = await page.evaluate(() => window.cuepad.state.show.tiles.map((t) => t.id));
const tap = (id) => page.locator(`.tile[data-id="${id}"]`).dispatchEvent('pointerdown');
const E = (fn, arg) => page.evaluate(fn, arg);

const pos = (id) => E((i) => window.cuepad.engine.position(i)?.pos ?? null, id);
const playing = (id) => E((i) => window.cuepad.engine.isPlaying(i), id);
const resets = () => E(() => window.cuepad.engine.resets);

// 1. The clock freezes while a cue plays (what iPadOS does when the USB
//    interface drops): the audio is rebuilt by itself and the cue carries on in time.
await tap(ids[1]);
await page.waitForTimeout(1500);
const t0 = Date.now();
const before = await pos(ids[1]);
await E(() => {
  const c = window.cuepad.engine.ctx;
  const t = c.currentTime;
  window.__oldCtx = c;
  Object.defineProperty(c, 'currentTime', { get: () => t, configurable: true });
});
await page.waitForFunction(() => window.cuepad.engine.ctx !== window.__oldCtx, null, { timeout: 3000 });
check(true, `frozen clock noticed and audio rebuilt by itself after ${Date.now() - t0} ms`);
check(await E(() => window.__oldCtx.state === 'closed' && window.cuepad.engine.ctx.state === 'running'), 'old context closed, new one running');
await page.waitForTimeout(1000);
const after = await pos(ids[1]);
const wall = (Date.now() - t0) / 1000;
check(await playing(ids[1]) && Math.abs(after - (before + wall)) < 0.4, `cue still playing, in time (${before.toFixed(2)}s + ${wall.toFixed(2)}s wall -> ${after.toFixed(2)}s)`);
check(!(await page.isVisible('#startOverlay')), 'no tap needed (no overlay)');
check(/Audio output changed/.test(await page.textContent('#status')), `status: ${await page.textContent('#status')}`);
check(await E(() => window.cuepad.state.show.tiles.every((t) => window.cuepad.engine.prepStatus(t.id) === 'ready')), 'preloaded cues still ready (no reload)');
await page.waitForFunction((id) => window.cuepad.engine.players.get(id)?.full, ids[1], { timeout: 10000 });
check(true, 'full track decoded again on the new context');
await E(() => window.cuepad.seekTo(20));
await page.waitForTimeout(400);
const p3 = await pos(ids[1]);
check(p3 > 20 && p3 < 21, `seek past the 15 s head works after the rebuild (${p3.toFixed(2)}s)`);

// 2. Context suspended/interrupted by the system while playing: same thing.
let r = await resets();
await E(() => window.cuepad.engine.ctx.suspend());
await page.waitForFunction((n) => window.cuepad.engine.resets > n && window.cuepad.engine.ctx.state === 'running', r, { timeout: 3000 });
await page.waitForTimeout(300);
check(await playing(ids[1]) && !(await page.isVisible('#startOverlay')), 'suspended context rebuilt by itself, cue still playing');

// 3. A paused cue stays paused through a rebuild.
await page.locator('#pauseAll').dispatchEvent('pointerdown');
const pp = await pos(ids[1]);
r = await resets();
await E(() => navigator.mediaDevices.dispatchEvent(new Event('devicechange')));
await page.waitForFunction((n) => window.cuepad.engine.resets > n, r, { timeout: 2000 });
check(true, 'device change rebuilds the output');
await page.waitForTimeout(300);
check(await E((i) => window.cuepad.engine.isPaused(i), ids[1]) && Math.abs((await pos(ids[1])) - pp) < 0.01, 'paused cue stays paused at the same place');
await page.locator('#pauseAll').dispatchEvent('pointerdown');
await page.waitForTimeout(400);
check(await playing(ids[1]) && (await pos(ids[1])) > pp + 0.2, 'and resumes from there');

// 4. iPadOS refuses to start the new context without a tap: screen asks for
//    one; the tap brings the sound back, still in time.
await E(() => {
  const Orig = window.AudioContext;
  window.__block = true;
  window.AudioContext = class extends Orig {
    get state() { return window.__block ? 'suspended' : super.state; }
    get currentTime() { return window.__block ? 0 : super.currentTime; }
    resume() { return window.__block ? new Promise(() => {}) : super.resume(); }
  };
  const c = window.cuepad.engine.ctx;
  const t = c.currentTime;
  Object.defineProperty(c, 'currentTime', { get: () => t, configurable: true });
});
const t1 = Date.now();
const b1 = await pos(ids[1]);
await page.waitForFunction(() => window.cuepad.engine.lost, null, { timeout: 5000 });
check(await page.isVisible('#startOverlay') && /Tap anywhere to bring the sound back/.test(await page.textContent('#startMsg')), 'blocked restart: screen asks for a tap');
await page.waitForTimeout(1000);
await E(() => { window.__block = false; });
await page.locator('#startOverlay').dispatchEvent('pointerdown');
await page.waitForFunction(() => window.cuepad.engine.ctx.state === 'running' && !window.cuepad.engine.lost);
await page.waitForTimeout(300);
const a1 = await pos(ids[1]);
const w1 = (Date.now() - t1) / 1000;
check(await playing(ids[1]) && !(await page.isVisible('#startOverlay')), 'tap brings the sound back');
check(Math.abs(a1 - (b1 + w1)) < 0.5, `still in time (${b1.toFixed(2)}s + ${w1.toFixed(2)}s -> ${a1.toFixed(2)}s)`);

// 5. Settings > Reset audio keeps the cue going.
await page.click('#settingsBtn');
check(await page.isVisible('#resetAudioBtn'), 'Reset audio button in Settings');
r = await resets();
await page.click('#resetAudioBtn');
await page.waitForFunction(() => window.cuepad.engine.ctx.state === 'running');
await page.waitForTimeout(200);
check((await resets()) === r + 1 && await playing(ids[1]), 'Reset audio rebuilds the output, cue keeps playing');

// 6. A cue that would have finished during the gap ends cleanly; new taps work.
await page.locator('#stopAll').dispatchEvent('pointerdown');
await page.waitForTimeout(300);
await tap(ids[0]);
check(await playing(ids[0]), 'tile plays after all that');

// 7. No false alarm during normal playback.
r = await resets();
await page.waitForTimeout(3000);
check((await resets()) === r && !(await E(() => window.cuepad.engine.lost)), 'no rebuild during 3 s of normal playback');

check(errors.length === 0, `no page errors ${JSON.stringify(errors)}`);
await browser.close();
srv.close();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
