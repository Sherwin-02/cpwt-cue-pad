// Main-output EQ: button, sheet, audio graph, saving, reset.
// Usage: node tests/eq.mjs   (needs playwright and ffmpeg on PATH)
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


const shots = process.env.SHOTS;
await page.goto(url);
await page.waitForFunction(() => window.cuepad && window.cuepad.state.show);
await page.click('#startOverlay');
check(await page.isVisible('#eqBtn'), 'EQ button in the top bar');
check(await page.getAttribute('#eqBtn', 'aria-pressed') === 'false', 'EQ button not lit when flat');

// Graph: master -> headroom -> low -> mid -> high -> destination, flat at first.
const g0 = await page.evaluate(() => {
  const n = window.cuepad.engine.eqNodes;
  return { types: n.bands.map((b) => b.type), gains: n.bands.map((b) => b.gain.value), pre: n.pre.gain.value };
});
check(JSON.stringify(g0.types) === '["lowshelf","peaking","highshelf"]', `bands ${g0.types}`);
check(g0.gains.every((v) => v === 0) && g0.pre === 1, 'flat by default');

await page.click('#eqBtn');
check(await page.isVisible('.eq-band[data-band="low"]'), 'EQ sheet opens');
const setRange = (band, v) => page.$eval(`.eq-band[data-band="${band}"] input`, (i, v) => { i.value = String(v); i.dispatchEvent(new Event('input', { bubbles: true })); }, v);
await setRange('low', 6);
await setRange('high', -4.5);
await page.waitForTimeout(400);
const g1 = await page.evaluate(() => {
  const n = window.cuepad.engine.eqNodes;
  const f = new Float32Array([60, 1000, 12000]);
  const mag = new Float32Array(3), ph = new Float32Array(3);
  const total = [1, 1, 1];
  for (const b of n.bands) { b.getFrequencyResponse(f, mag, ph); mag.forEach((m, i) => { total[i] *= m; }); }
  return { gains: n.bands.map((b) => +b.gain.value.toFixed(2)), pre: n.pre.gain.value, db: total.map((m) => 20 * Math.log10(m * n.pre.gain.value)) };
});
check(g1.gains[0] === 6 && g1.gains[1] === 0 && g1.gains[2] === -4.5, `band gains ${g1.gains}`);
check(Math.abs(g1.pre - Math.pow(10, -6 / 20)) < 0.01, `headroom ${g1.pre.toFixed(3)} offsets the +6 dB boost`);
check(g1.db.every((d) => d <= 0.5), `no level above 0 dB after headroom (${g1.db.map((d) => d.toFixed(1))})`);
check((await page.textContent('.eq-band[data-band="low"] .eq-value')) === '+6 dB', 'value label shows +6 dB');
check(await page.getAttribute('#eqBtn', 'aria-pressed') === 'true', 'EQ button lit while EQ shapes the sound');
if (shots) await page.screenshot({ path: `${shots}/eq-sheet-ipad.png` });

// Tap a value to zero that band.
await page.click('.eq-band[data-band="high"] .eq-value');
check(await page.evaluate(() => window.cuepad.engine.eq.high) === 0, 'tapping the dB value zeroes the band');

// On/off keeps the settings.
await page.click('#eqOn');
await page.waitForTimeout(400);
let st = await page.evaluate(() => ({ eq: window.cuepad.engine.eq, g: window.cuepad.engine.eqNodes.bands[0].gain.value, pre: window.cuepad.engine.eqNodes.pre.gain.value }));
check(!st.eq.on && st.eq.low === 6 && Math.abs(st.g) < 0.01 && Math.abs(st.pre - 1) < 0.01, 'EQ off is flat but keeps the settings');
check(await page.getAttribute('#eqBtn', 'aria-pressed') === 'false', 'EQ button not lit when off');
await page.click('#eqOn');
await page.click('.sheet-head .btn');

// Saved across a reload.
await page.waitForTimeout(500);
await page.reload();
await page.waitForFunction(() => window.cuepad && window.cuepad.state.show);
await page.click('#startOverlay');
st = await page.evaluate(() => ({ eq: window.cuepad.engine.eq, g: window.cuepad.engine.eqNodes.bands[0].gain.value }));
check(st.eq.on && st.eq.low === 6 && st.g === 6, 'EQ saved and re-applied after reload');
check(await page.getAttribute('#eqBtn', 'aria-pressed') === 'true', 'EQ button lit after reload');

// A rebuilt audio output (USB dropout recovery / Settings > Reset audio) keeps the EQ.
await page.evaluate(() => window.cuepad.resetAudio());
await page.waitForTimeout(300);
st = await page.evaluate(() => ({ g: window.cuepad.engine.eqNodes.bands.map((b) => b.gain.value), ctxOk: window.cuepad.engine.eqNodes.pre.context === window.cuepad.engine.ctx }));
check(st.ctxOk && st.g[0] === 6, 'EQ rebuilt with its settings after Reset audio');

// Plays through the EQ.
await page.click('#editBtn');
await page.setInputFiles('#filePicker', files.slice(0, 1));
await page.waitForFunction(() => window.cuepad.state.show.tiles.length >= 1 && window.cuepad.state.show.tiles.every((t) => window.cuepad.engine.prepStatus(t.id) === 'ready'), null, { timeout: 30000 });
await page.click('#editBtn');
const id = await page.evaluate(() => window.cuepad.state.show.tiles[0].id);
await page.locator(`.tile[data-id="${id}"]`).dispatchEvent('pointerdown');
check(await page.evaluate((id) => window.cuepad.engine.isPlaying(id), id), 'cue plays with EQ in the chain');
await page.click('#eqBtn');
await page.click('#eqReset');
await page.waitForTimeout(400);
st = await page.evaluate((id) => ({ eq: window.cuepad.engine.eq, g: window.cuepad.engine.eqNodes.bands.map((b) => b.gain.value), playing: window.cuepad.engine.isPlaying(id) }), id);
check(st.eq.on && st.eq.low === 0 && st.g.every((v) => Math.abs(v) < 0.01), 'Reset to flat');
check(st.playing, 'changing the EQ does not interrupt the playing cue');
await page.click('.sheet-head .btn');
await page.evaluate(() => window.cuepad.stopAll());

// Phone width.
const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
await phone.goto(url);
await phone.waitForFunction(() => window.cuepad && window.cuepad.state.show);
await phone.click('#startOverlay');
await phone.evaluate(() => window.cuepad.openEqSheet());
const overflow = await phone.$eval('.sheet-body', (b) => b.scrollWidth > b.clientWidth + 1);
check(!overflow, 'EQ sheet fits a phone-width screen');

check(errors.length === 0, `no page errors ${errors.length ? JSON.stringify(errors) : ''}`);
await browser.close();
srv.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
