// Sections, drag to rearrange, and audio that keeps playing while you edit.
// Usage: node tests/sections.mjs   (needs playwright and ffmpeg)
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

await mkdir(fixtures, { recursive: true });
const specs = [
  ['Short Sting.mp3', 'sine=frequency=440:duration=4'],
  ['Shepherds_Dance.mp3', 'sine=frequency=330:duration=40'],
  ['Drama BGM.mp3', 'anoisesrc=d=25:c=pink:a=0.2'],
];
for (const [name, src] of specs) {
  const out = path.join(fixtures, name);
  try { await access(out); } catch { execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', src, '-ac', '2', '-b:a', '320k', out]); }
}
const files = specs.map(([n]) => path.join(fixtures, n));

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const srv = await new Promise((resolve) => {
  const s = createServer(async (req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    try { const b = await readFile(path.join(root, p)); res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream' }); res.end(b); }
    catch { res.writeHead(404); res.end(); }
  });
  s.listen(0, () => resolve(s));
});
const url = `http://localhost:${srv.address().port}/`;

let failures = 0;
const check = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) failures++; };

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, permissions: ['camera'] });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

const C = () => page.evaluate(() => {
  const { state, engine } = window.cuepad;
  return { labels: state.show.tiles.map((t) => t.label), secs: state.show.tiles.map((t) => t.section ?? null), sections: (state.show.sections || []).map((s) => s.name), ids: state.show.tiles.map((t) => t.id), playing: state.show.tiles.filter((t) => engine.isPlaying(t.id)).map((t) => t.label) };
});
const posOf = (id) => page.evaluate((i) => { const p = window.cuepad.engine.position(i); return p ? p.pos : null; }, id);
const isPlaying = (id) => page.evaluate((i) => window.cuepad.engine.isPlaying(i), id);

await page.goto(url);
await page.waitForFunction(() => window.cuepad && window.cuepad.state.show);
await page.click('#startOverlay');
await page.setInputFiles('#filePicker', files.slice(0, 2));
await page.waitForFunction(() => window.cuepad.state.show.tiles.length === 2 && window.cuepad.state.show.tiles.every((t) => window.cuepad.engine.prepStatus(t.id) === 'ready'));
let c = await C();
const dance = c.ids[1];

// ---------------------------------------------------------------- audio keeps going
await page.locator(`.tile[data-id="${dance}"]`).dispatchEvent('pointerdown');
await page.waitForTimeout(300);
check(await isPlaying(dance), 'a cue is playing');

// Edit mode, tile editor, Preview of another cue
await page.click('#editBtn');
await page.locator(`.tile[data-id="${c.ids[0]}"]`).click();
await page.getByRole('button', { name: 'Preview' }).click();
await page.waitForTimeout(150);
check(await isPlaying(dance) && !(await isPlaying(c.ids[0])), 'Preview of another cue doesn\'t cut off what\'s playing');
check((await page.textContent('#sheet')).includes('Preview is off while another cue is playing'), 'Preview says why it\'s off');
await page.click('#sheet .sheet-head button');

// Add a track while it plays
await page.setInputFiles('#filePicker', files.slice(2, 3));
await page.waitForFunction(() => window.cuepad.state.show.tiles.length === 3);
check(await isPlaying(dance), 'adding a track doesn\'t stop the playing cue');

// The remote pairing sheet (camera on) while it plays
await page.click('#editBtn');
await page.click('#remoteBtn');
await page.waitForSelector('.qr-box svg', { timeout: 15000 });
check(await isPlaying(dance), 'opening Connect a remote doesn\'t stop the playing cue');
await page.click('#sheet .sheet-head button');

// A dialog left open across the hand-over to the full track (15 s in)
await page.click('#showBtn');
await page.getByRole('button', { name: 'Rename' }).click();
await page.waitForSelector('dialog.ask[open]');
const p0 = await posOf(dance);
await page.waitForTimeout(Math.max(0, (16.5 - p0) * 1000));
const tail = await page.evaluate((i) => window.cuepad.engine.players.get(i).tailState, dance);
check(await isPlaying(dance) && tail === 'scheduled', `the cue carries on past 15 s with a dialog open (full track ${tail})`);
await page.click('dialog.ask button:not([value])');
await page.waitForTimeout(100);
if (await page.evaluate(() => document.querySelector('#sheet').open)) await page.click('#sheet .sheet-head button');

// Deleting the playing cue lets it finish
await page.click('#editBtn');
await page.locator(`.tile[data-id="${dance}"]`).click();
await page.getByRole('button', { name: 'Delete cue' }).click();
await page.click('dialog.ask button[value="ok"]');
await page.waitForFunction(() => window.cuepad.state.show.tiles.length === 2);
check(await isPlaying(dance), 'deleting the playing cue lets it keep playing');
check((await page.textContent('.tp-name')).includes('Shepherds Dance'), 'the transport still shows it');
await page.locator('#stopAll').dispatchEvent('pointerdown');
await page.waitForTimeout(200);
check(!(await isPlaying(dance)), 'Stop all still stops it');

// put the dance back for the section tests
await page.setInputFiles('#filePicker', files.slice(1, 2));
await page.waitForFunction(() => window.cuepad.state.show.tiles.length === 3);

// ---------------------------------------------------------------- sections
const addSection = async (name) => {
  await page.click('#addSection');
  await page.waitForSelector('dialog.ask[open] input');
  await page.fill('dialog.ask input', name);
  await page.click('dialog.ask button[value="ok"]');
  await page.waitForFunction((n) => (window.cuepad.state.show.sections || []).some((s) => s.name === n), name);
};
await addSection('Christmas Drama');
await addSection('Dance Night');
check((await page.$$eval('.sec-head .sec-name', (n) => n.map((x) => x.textContent))).join('|') === 'Christmas Drama|Dance Night', 'section headings appear in order');
await page.setInputFiles('#filePicker', files.slice(0, 1));
await page.waitForFunction(() => window.cuepad.state.show.tiles.length === 4);
c = await C();
const danceSec = await page.evaluate(() => window.cuepad.state.show.sections[1].id);
check(c.secs[3] === danceSec, 'new cues go into the last section');

// Drag a cue onto a section heading (mouse)
const drag = async (fromSel, toSel, { dx = 0.5, dy = 0.5 } = {}) => {
  const a = await page.locator(fromSel).boundingBox();
  const b = await page.locator(toSel).boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 20, a.y + a.height / 2 + 10, { steps: 3 });
  await page.mouse.move(b.x + b.width * dx, b.y + b.height * dy, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(250);
};
const firstLoose = c.ids[0];
await drag(`.tile[data-id="${firstLoose}"]`, '.sec-head >> nth=0');
c = await C();
const dramaSec = await page.evaluate(() => window.cuepad.state.show.sections[0].id);
check(c.secs[c.ids.indexOf(firstLoose)] === dramaSec, 'dragging a cue onto a heading moves it into that section');

// Drag within the loose group: put the last loose cue before the first one
const loose = c.ids.filter((id, i) => c.secs[i] === null);
await drag(`.tile[data-id="${loose[1]}"]`, `.tile[data-id="${loose[0]}"]`, { dx: 0.15 });
c = await C();
check(c.ids.indexOf(loose[1]) < c.ids.indexOf(loose[0]), 'dragging a cue onto the left half of another puts it before');
// Drag the drama cue after the dance-night cue
const dn = c.ids[c.secs.indexOf(danceSec)];
await drag(`.tile[data-id="${firstLoose}"]`, `.tile[data-id="${dn}"]`, { dx: 0.85 });
c = await C();
check(c.secs[c.ids.indexOf(firstLoose)] === danceSec && c.ids.indexOf(firstLoose) === c.ids.indexOf(dn) + 1, 'dragging onto the right half of a cue in another section puts it after, in that section');
check(await page.$$eval('.sec-empty', (n) => n.length) === 1, 'an empty section shows a drop strip in Edit mode');
// numbers follow the new order
const nums = await page.$$eval('#grid .tile[data-id] .num', (n) => n.map((x) => +x.textContent));
check(nums.join(',') === '1,2,3,4', `cue numbers follow the new order (${nums})`);
// a tap still opens the editor (no accidental drag)
await page.locator(`.tile[data-id="${c.ids[0]}"]`).click();
check(await page.evaluate(() => document.querySelector('#sheet').open), 'a plain tap in Edit mode still opens the cue');
// Move earlier across a heading
await page.click('#sheet .sheet-head button');
// The first cue of Dance Night steps over the heading into the section above.
const firstDn = c.ids[c.secs.indexOf(danceSec)];
const aboveSec = c.secs[c.ids.indexOf(firstDn) - 1];
await page.locator(`.tile[data-id="${firstDn}"]`).click();
await page.getByRole('button', { name: '◀ Move earlier' }).click();
c = await C();
await page.click('#sheet .sheet-head button');
check(c.secs[c.ids.indexOf(firstDn)] === aboveSec, 'Move earlier on the first cue of a section moves it into the section above');

// GO order follows sections
await page.click('#editBtn');
check(await page.$$eval('.sec-head', (n) => n.length) === 2, 'headings show outside Edit mode too');
const snap = await page.evaluate(() => window.cuepad.snapshot());
check(snap.sections.length === 2 && snap.tiles.every((t, i) => t.n === i + 1), 'remote snapshot carries the sections');
// section editor: Make GO start this section, then remove a section
await page.click('#editBtn');
await page.locator('.sec-head >> nth=1').click();
await page.getByRole('button', { name: 'Make GO start this section' }).click();
c = await C();
check(await page.evaluate(() => window.cuepad.nextIndex()) === c.secs.indexOf(danceSec), 'Make GO start this section points Next at its first cue');
await page.locator('.sec-head >> nth=0').click();
await page.getByRole('button', { name: 'Remove section' }).click();
await page.click('dialog.ask button[value="ok"]');
await page.waitForTimeout(200);
const before = c.ids.length;
c = await C();
check(c.sections.join('|') === 'Dance Night' && c.ids.length === before, 'removing a section keeps its cues');

// survives a reload
await page.reload();
await page.waitForFunction(() => window.cuepad && window.cuepad.state.show && window.cuepad.state.show.tiles.length === 4);
const c2 = await C();
check(c2.sections.join('|') === 'Dance Night' && c2.ids.join() === c.ids.join(), 'sections and order are saved');
await page.click('#startOverlay').catch(() => {});

// ▾ / ▸ hides and shows a section
const dnCount = c2.secs.filter((x) => x !== null).length;
const visible = () => page.$$eval('#grid .tile[data-id]', (n) => n.length);
const allTiles = await visible();
await page.click('.sec-head .sec-toggle');
check(await visible() === allTiles - dnCount && (await page.textContent('.sec-head .sec-toggle')) === '▸', 'tapping the arrow hides the section\'s cues');
await page.waitForFunction(() => window.cuepad.state.show.tiles.every((t) => window.cuepad.engine.prepStatus(t.id) === 'ready'), null, { timeout: 20000 });
await page.evaluate(() => { const c = window.cuepad; c.state.nextId = c.state.show.tiles.find((t) => t.section).id; });
await page.locator('#goBtn').dispatchEvent('pointerdown');
await page.waitForTimeout(200);
check((await page.textContent('.sec-head .sec-badge')) === '● Playing', 'a hidden section shows when one of its cues is playing');
await page.locator('#stopAll').dispatchEvent('pointerdown');
await page.reload();
await page.waitForFunction(() => window.cuepad && window.cuepad.state.show && document.querySelector('.sec-head'));
check(await visible() === allTiles - dnCount, 'a hidden section stays hidden after a reload');
await page.click('#startOverlay').catch(() => {});
await page.click('#editBtn');
await page.click('.sec-head .sec-name');
check(await page.evaluate(() => document.querySelector('#sheet').open), 'in Edit mode the heading name still opens the section settings');
await page.click('#sheet .sheet-head button');
await page.click('.sec-head .sec-toggle');
check(await visible() === allTiles, 'the arrow shows the section again (also in Edit mode)');
await page.screenshot({ path: path.join(fixtures, 'sections-edit.png') });
await page.click('#editBtn');
await page.screenshot({ path: path.join(fixtures, 'sections.png') });

check(errors.length === 0, `no page errors ${errors.length ? JSON.stringify(errors) : ''}`);
await browser.close();
srv.close();
process.exit(failures ? 1 : 0);
