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

// 1. The clock freezes while a cue plays (what iPadOS does when the USB interface drops).
await tap(ids[1]);
await page.waitForTimeout(1500);
await E(() => {
  const c = window.cuepad.engine.ctx;
  const t = c.currentTime;
  window.__oldCtx = c;
  Object.defineProperty(c, 'currentTime', { get: () => t, configurable: true });
});
await page.waitForFunction(() => window.cuepad.engine.lost, null, { timeout: 4000 });
check(true, 'watchdog notices the frozen audio clock');
check(await page.isVisible('#startOverlay') && /Audio output lost/.test(await page.textContent('#startMsg')), 'lost-audio screen shown');
check(await E(() => !window.cuepad.engine.running), 'engine reports not running');

// The next tap rebuilds the context; the cue is kept, paused where it stopped.
await page.locator('#startOverlay').dispatchEvent('pointerdown');
await page.waitForFunction(() => window.cuepad.engine.ctx.state === 'running');
check(await E(() => window.cuepad.engine.ctx !== window.__oldCtx && window.__oldCtx.state === 'closed'), 'old context closed, new one running');
check(!(await page.isVisible('#startOverlay')), 'overlay gone after the tap');
const p = await E((id) => window.cuepad.engine.position(id), ids[1]);
check(p && p.paused && p.pos > 1 && p.pos < 2.5, `cue paused where the sound stopped (${p && p.pos.toFixed(2)}s)`);
check(/Audio reconnected/.test(await page.textContent('#status')), `status says reconnected: ${await page.textContent('#status')}`);
check(await E(() => window.cuepad.state.show.tiles.every((t) => window.cuepad.engine.prepStatus(t.id) === 'ready')), 'preloaded cues still ready (no reload)');
await page.locator('#pauseAll').dispatchEvent('pointerdown');
await page.waitForTimeout(600);
const p2 = await E((id) => window.cuepad.engine.position(id), ids[1]);
check(await E((id) => window.cuepad.engine.isPlaying(id), ids[1]) && p2.pos > p.pos + 0.3, `Play carries on from there (${p2.pos.toFixed(2)}s)`);
// The tail (past the 15 s head) still joins on the new context.
await page.waitForFunction((id) => window.cuepad.engine.players.get(id)?.tailState === 'scheduled' || window.cuepad.engine.players.get(id)?.full, ids[1], { timeout: 10000 });
check(true, 'full track decoded again on the new context');
await E((id) => window.cuepad.seekTo(20), ids[1]);
await page.waitForTimeout(400);
const p3 = await E((id) => window.cuepad.engine.position(id), ids[1]);
check(p3.pos > 20 && p3.pos < 21, `seek past the head works after reset (${p3.pos.toFixed(2)}s)`);

// 2. Context suspended by the system, then a tile tap: the same tap plays.
await page.locator('#stopAll').dispatchEvent('pointerdown');
await page.waitForTimeout(300);
await E(() => window.cuepad.engine.ctx.suspend());
await page.waitForFunction(() => window.cuepad.engine.lost, null, { timeout: 4000 });
check(true, 'suspended context counts as lost');
await E(() => { document.getElementById('startOverlay').hidden = true; });
await tap(ids[2]);
check(await E((id) => window.cuepad.engine.isPlaying(id), ids[2]), 'tile tap after loss plays straight away');
await page.waitForTimeout(500);
const q = await E((id) => window.cuepad.engine.position(id), ids[2]);
check(q.pos > 0.2 && await E(() => window.cuepad.engine.ctx.state === 'running'), `and the clock runs (${q.pos.toFixed(2)}s)`);

// 3. Device change: nothing playing -> next tap rebuilds; while playing -> left alone.
const before = await E(() => window.cuepad.engine.resets);
await E(() => navigator.mediaDevices.dispatchEvent(new Event('devicechange')));
await tap(ids[0]);
check(await E((b) => window.cuepad.engine.resets === b, before), 'device change while a cue plays does not interrupt it');
await page.locator('#stopAll').dispatchEvent('pointerdown');
await page.waitForTimeout(300);
await tap(ids[0]);
check(await E((b) => window.cuepad.engine.resets === b + 1, before) && await E((id) => window.cuepad.engine.isPlaying(id), ids[0]), 'device change then tap with nothing playing rebuilds and plays');

// 4. Settings > Reset audio.
await page.locator('#stopAll').dispatchEvent('pointerdown');
await page.click('#settingsBtn');
check(await page.isVisible('#resetAudioBtn'), 'Reset audio button in Settings');
const r0 = await E(() => window.cuepad.engine.resets);
await page.click('#resetAudioBtn');
await page.waitForFunction(() => window.cuepad.engine.ctx.state === 'running');
check(await E((r) => window.cuepad.engine.resets === r + 1, r0), 'Reset audio rebuilds the output');
await tap(ids[0]);
check(await E((id) => window.cuepad.engine.isPlaying(id), ids[0]), 'plays after manual reset');

// 5. No false alarm during normal playback.
await page.locator('#stopAll').dispatchEvent('pointerdown');
const r1 = await E(() => window.cuepad.engine.resets);
await tap(ids[1]);
await page.waitForTimeout(3000);
check(await E((r) => !window.cuepad.engine.lost && window.cuepad.engine.resets === r, r1), 'no loss detected during 3 s of normal playback');

check(errors.length === 0, `no page errors ${JSON.stringify(errors)}`);
await browser.close();
srv.close();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
