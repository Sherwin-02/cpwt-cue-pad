import { Engine, eqIsFlat } from './engine.js';
import { createEqPanel } from './eq.js';
import * as db from './db.js';
import * as backup from './backup.js';
import { setupRemoteHost, openPairingSheet, remoteCount, disconnectAll, pairedCount } from './remote-host.js';
import { createVolumeRail, toGain } from './volume.js';
import { createTransport } from './transport.js';
import { createReceiver } from './upload.js';
import { ask, tell } from './ask.js';
import { sectionsOf, normalize, groupsOf, lastSectionId, moveTileTo } from './sections.js';
import { renderPauseBtn, setupOrientationGuard, squareGrid } from './layout.js';
import { createEditors, fmtPrecise } from './editor.js';

export const APP_VERSION = '1.16.0';

const COLORS = [
  { key: 'none', name: 'None' },
  { key: 'apricot', name: 'Apricot' },
  { key: 'gold', name: 'Gold' },
  { key: 'rust', name: 'Orange' },
  { key: 'sky', name: 'Blue' },
  { key: 'green', name: 'Green' },
  { key: 'pink', name: 'Pink' },
];

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'style') node.setAttribute('style', v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (v === true) node.setAttribute(k, '');
    else if (v !== false && v != null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
};

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));

export function fmtTime(sec) {
  if (sec == null || !isFinite(sec)) return '--:--';
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function cleanName(filename) {
  return filename.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function newTile(trackId, label) {
  return { id: uid(), trackId, label, color: 'none', volume: 1, startAt: 0, endAt: 0, fadeIn: 0, fadeOut: 2, loop: false, layer: false };
}

// ---------------------------------------------------------------- state

const state = {
  shows: [],
  show: null,
  tracks: new Map(), // id -> info
  editing: false,
  started: false,
  updateReady: false,
  swReg: null,
  fits: false,
  bannerMsg: null,
  nextId: null,
  collapsed: new Set(), // section ids hidden on this device
  fadeMode: false,
  fadeTime: 5, // seconds, for the Fade in / Fade out buttons
  fadeArmed: false, // In was pressed with nothing playing: the next cue started fades in
};

const engine = new Engine((trackId) => db.trackBytes(trackId));
// Hooks other modules (e.g. the remote) can subscribe to.
export const bus = new EventTarget();
const notify = () => bus.dispatchEvent(new Event('change'));

function tileById(id) {
  return state.show && state.show.tiles.find((t) => t.id === id);
}

async function saveShow() {
  normalize(state.show);
  state.show.updatedAt = Date.now();
  await db.put('shows', state.show);
}

// ---------------------------------------------------------------- commands (shared with remote)

// opts.fadeIn (seconds): start with a fade-in and fade the previous cue out
// over the same time (the Fade in button). Otherwise the Fade switch decides.
// An armed Fade in (In pressed with nothing playing) applies to the next cue
// that starts, from a tile, the remote or GO.
export function toggle(tileId, opts = {}) {
  const tile = tileById(tileId);
  let xfade = opts.fadeIn > 0 ? opts.fadeIn : null;
  if (!tile) return;
  if (!engine.running) {
    showOverlay('Tap anywhere to turn audio back on');
    return;
  }
  if (engine.isPaused(tileId)) {
    engine.resume(tileId, xfade || 0.04);
    return;
  }
  if (engine.isPlaying(tileId)) {
    engine.stop(tileId, state.fadeMode ? (tile.fadeOut ?? 2) : 0);
    return;
  }
  if (engine.prepStatus(tileId) !== 'ready') {
    flash(tileId);
    return;
  }
  if (state.fadeArmed) {
    xfade = xfade || state.fadeTime;
    setFadeArmed(false);
  }
  if (!tile.layer) {
    for (const id of engine.playingIds()) {
      const other = tileById(id);
      // Default: the previous cue cuts instantly. With Fade on, it fades out.
      engine.stop(id, xfade || (state.fadeMode && other ? Math.min(other.fadeOut ?? 2, 2) : 0));
    }
    for (const id of engine.pausedIds()) engine.stop(id, 0);
  }
  engine.play(tile, xfade ? { fadeIn: xfade } : { noFade: !state.fadeMode });
  // Starting a cue by hand moves GO along to the cue after it, so GO always
  // follows the operator. "Play over" stings are one-offs and leave it alone.
  if (!tile.layer) setNextIndex(state.show.tiles.indexOf(tile) + 1);
}

// ---------------------------------------------------------------- GO / running order
//
// state.nextId is the cue GO plays next: a tile id, or END after the last cue.

const END = 'end';
const GO_GUARD_MS = 400; // ignore a second GO this soon (double tap, pedal bounce)
let lastGoAt = -Infinity;

export function nextIndex() {
  const tiles = state.show ? state.show.tiles : [];
  if (state.nextId === END) return tiles.length;
  const i = tiles.findIndex((t) => t.id === state.nextId);
  return i < 0 ? 0 : i;
}

function setNextIndex(i) {
  if (!state.show) return;
  const tiles = state.show.tiles;
  i = Math.max(0, Math.min(tiles.length, i));
  const id = i >= tiles.length ? END : tiles[i].id;
  if (id === state.nextId) return;
  state.nextId = id;
  db.setMeta(`next:${state.show.id}`, id).catch(() => {});
  renderNext();
  notify();
}

export function go(opts = {}) {
  const now = performance.now();
  if (now - lastGoAt < GO_GUARD_MS) return;
  lastGoAt = now;
  const tiles = state.show ? state.show.tiles : [];
  const i = nextIndex();
  if (i >= tiles.length) { flashNext(); return; }
  const tile = tiles[i];
  if (!engine.running) {
    showOverlay('Tap anywhere to turn audio back on');
    return;
  }
  if (engine.prepStatus(tile.id) !== 'ready') {
    flash(tile.id);
    flashNext();
    return;
  }
  if (!engine.isPlaying(tile.id)) toggle(tile.id, opts);
  setNextIndex(i + 1);
}

export function stepNext(delta) {
  setNextIndex(nextIndex() + delta);
}

function nextInfo() {
  const tiles = state.show ? state.show.tiles : [];
  if (!tiles.length) return { id: null, n: 0, label: 'No cues', end: true };
  const i = nextIndex();
  if (i >= tiles.length) return { id: null, n: 0, label: 'End of show', end: true };
  return { id: tiles[i].id, n: i + 1, label: tiles[i].label, end: false };
}

function renderNext() {
  const info = nextInfo();
  const name = $('#nextName');
  name.textContent = info.end ? info.label : `${info.n}. ${info.label}`;
  name.classList.toggle('end', info.end);
  const tiles = state.show ? state.show.tiles : [];
  $('#prevCue').disabled = nextIndex() === 0;
  $('#skipCue').disabled = info.end;
  $('#goBtn').disabled = info.end;
  for (const node of document.querySelectorAll('#grid .tile[data-id]')) {
    node.classList.toggle('next', !state.editing && node.dataset.id === info.id);
  }
  if (!tiles.length) $('#prevCue').disabled = true;
}

function flashNext() {
  const node = document.querySelector('.next-box');
  node.classList.remove('flash');
  void node.offsetWidth;
  node.classList.add('flash');
}

async function loadNext() {
  const saved = state.show ? await db.getMeta(`next:${state.show.id}`) : null;
  const tiles = state.show ? state.show.tiles : [];
  state.nextId = saved === END || tiles.some((t) => t.id === saved) ? saved : (tiles[0] ? tiles[0].id : END);
  renderNext();
}

export function stopAll() {
  setFadeArmed(false);
  engine.stopAll(0);
}

// Fade out (and Esc): everything playing fades out over the fade time from Settings.
export function fadeAll() {
  for (const id of engine.playingIds()) engine.stop(id, state.fadeTime);
  for (const id of engine.pausedIds()) engine.stop(id, 0);
}

// Fade in: a paused current cue carries on, fading in. With nothing playing,
// it arms (or, pressed again, disarms) a fade-in for the next tile tapped.
// While a cue plays, the Next cue starts fading in and the playing one fades
// out over the same time.
export function fadeIn() {
  const id = engine.focusId();
  if (id && engine.isPaused(id)) { setFadeArmed(false); engine.resume(id, state.fadeTime); return; }
  if (!engine.playingIds().length) { setFadeArmed(!state.fadeArmed); return; }
  go({ fadeIn: state.fadeTime });
}

function setFadeArmed(on) {
  on = !!on;
  if (state.fadeArmed === on) return;
  state.fadeArmed = on;
  document.body.classList.toggle('fade-armed', on);
  if (transport) transport.update(focusInfo(), transportOpts());
  notify();
}

// Play the current cue again from its start point.
export function fromStart() {
  const id = engine.focusId();
  if (!id) return;
  engine.seek(id, 0);
  if (engine.isPaused(id)) engine.resume(id);
}

function canFadeIn() {
  const id = engine.focusId();
  if (id && engine.isPaused(id)) return true;
  if (state.fadeArmed) return true;
  if (!engine.playingIds().length) return !!(state.show && state.show.tiles.length);
  const n = nextInfo();
  return !n.end && engine.prepStatus(n.id) === 'ready';
}

export function setFadeTime(secs) {
  state.fadeTime = Math.max(0.5, Math.min(30, Number(secs) || 5));
  db.setMeta('fadeTime', state.fadeTime).catch(() => {});
  updateTiles();
  notify();
}

// Pause everything that's playing; if nothing is playing, resume what was paused.
export function pauseAll() {
  const playing = engine.playingIds();
  if (playing.length) playing.forEach((id) => engine.pause(id));
  else engine.pausedIds().forEach((id) => engine.resume(id));
}

function pauseState() {
  if (engine.playingIds().length) return 'pause';
  if (engine.pausedIds().length) return 'resume';
  return 'idle';
}

let volume = 1;
let volumeRail = null;
let volumeSaveTimer = null;

export function setVolume(v, fromRemote = false) {
  volume = Math.max(0, Math.min(1, Number(v) || 0));
  engine.setMasterGain(toGain(volume));
  if (fromRemote && volumeRail) volumeRail.set(volume);
  clearTimeout(volumeSaveTimer);
  volumeSaveTimer = setTimeout(() => db.setMeta('masterVolume', volume), 400);
  notify();
}

// ---------------------------------------------------------------- transport (current cue)

let transport = null;

function focusInfo() {
  const id = engine.focusId();
  if (!id || !state.show) return null;
  const i = state.show.tiles.findIndex((t) => t.id === id);
  const p = engine.position(id);
  if (!p) return null;
  // A cue deleted (or joined away) while playing keeps playing until it ends.
  const tile = i >= 0 ? state.show.tiles[i] : engine.players.get(id)?.tile;
  return { id, n: i >= 0 ? i + 1 : null, label: tile ? tile.label : '', pos: p.pos, dur: p.duration, paused: !!p.paused, loop: !!p.loop };
}

export function seekBy(delta) {
  const f = focusInfo();
  if (f) engine.seek(f.id, f.pos + delta);
}

// Loop button: the current cue repeats (between its trim points) until
// stopped, or plays on to its end when turned off. Only this playback; the
// tile's own Loop setting is unchanged.
export function setLoop(on) {
  const id = engine.focusId();
  if (id) engine.setLoop(id, on);
  if (transport) transport.update(focusInfo(), transportOpts());
}

export function seekTo(pos) {
  const id = engine.focusId();
  if (id) engine.seek(id, pos);
}

export function setFadeMode(on) {
  state.fadeMode = !!on;
  db.setMeta('fadeMode', state.fadeMode).catch(() => {});
  if (transport) transport.update(focusInfo(), transportOpts());
  notify();
}

function transportOpts() {
  return { fade: !!state.fadeMode, fadeTime: state.fadeTime, fadeArmed: !!state.fadeArmed, canFadeIn: canFadeIn(), canFadeOut: engine.playingIds().length > 0 };
}

export function snapshot() {
  const show = state.show;
  return {
    vol: volume,
    pause: pauseState(),
    fade: !!state.fadeMode,
    ...transportOpts(),
    focus: focusInfo(),
    showName: show ? show.name : '',
    sections: show ? sectionsOf(show).map((x) => ({ id: x.id, name: x.name })) : [],
    showId: show ? show.id : null,
    shows: state.shows
      .map((s) => ({ id: s.id, name: s.name, cues: s.tiles.length }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    tiles: show ? show.tiles.map((t, i) => {
      const p = engine.position(t.id);
      return {
        id: t.id, n: i + 1, label: t.label, color: t.color,
        status: engine.prepStatus(t.id),
        playing: engine.isPlaying(t.id),
        paused: !!(p && p.paused),
        stopping: !!(p && p.stopping),
        pos: p ? p.pos : null, dur: p ? p.duration : (engine.preps.get(t.id)?.playDuration ?? null),
        loop: p ? !!p.loop : !!t.loop,
        section: t.section ?? null,
      };
    }) : [],
    next: nextInfo(),
  };
}

function flash(tileId) {
  const node = document.querySelector(`.tile[data-id="${tileId}"]`);
  if (!node) return;
  node.classList.remove('flash');
  void node.offsetWidth;
  node.classList.add('flash');
}

// ---------------------------------------------------------------- rendering

const HEAD_H = 34; // section heading height (matches .sec-head in CSS)
const EMPTY_H = 52; // "drag cues here" strip for an empty section in Edit mode

function layoutGrid() {
  const grid = $('#grid');
  const groups = state.show ? groupsOf(state.show) : [];
  const sizes = groups.map((g) => (isCollapsed(g.section) ? 0 : g.tiles.length));
  if (state.editing) {
    if (!sizes.length) sizes.push(0);
    sizes[sizes.length - 1] += 2; // + Add tracks, + Section
  }
  let fixedH = 0;
  let fixedRows = 0;
  for (const g of groups) {
    if (g.section) { fixedH += HEAD_H; fixedRows++; }
    if (g.section && state.editing && !g.tiles.length && !isCollapsed(g.section)) { fixedH += EMPTY_H; fixedRows++; }
  }
  const res = squareGrid(grid, sizes.length ? sizes : 0, { minSide: window.innerWidth < 700 ? 100 : 96, fixedH, fixedRows });
  state.fits = res.fits;
  grid.classList.toggle('fits', state.fits && !state.editing);
}

function renderTopbar() {
  $('#showName').textContent = state.show ? state.show.name : 'Show';
  const edit = $('#editBtn');
  edit.setAttribute('aria-pressed', String(state.editing));
  edit.textContent = state.editing ? 'Done' : 'Edit';
  renderStatus();
}

function renderStatus() {
  const tiles = state.show ? state.show.tiles : [];
  let ready = 0, errors = 0;
  for (const t of tiles) {
    const s = engine.prepStatus(t.id);
    if (s === 'ready') ready++;
    else if (s === 'error') errors++;
  }
  const status = $('#status');
  status.textContent = '';
  // Shown here rather than in the banner so the tiles don't move mid-show.
  if (state.uploadMsg) { status.append(state.uploadMsg); return; }
  if (state.audioMsg) { status.append(el('span', { class: 'audio-note' }, state.audioMsg)); return; }
  if (!tiles.length) return;
  if (errors) status.append(el('span', { class: 'warn' }, `${errors} failed · `));
  status.append(ready === tiles.length ? `All ${ready} ready` : `Loading ${ready}/${tiles.length}`);
}

function renderBanner() {
  const b = $('#banner');
  const tiles = state.show ? state.show.tiles : [];
  const errors = tiles.filter((t) => engine.prepStatus(t.id) === 'error').length;
  let msg = state.bannerMsg;
  let info = false;
  if (!msg && errors) msg = `${errors} cue${errors > 1 ? 's' : ''} could not be loaded. Open Edit and replace the audio.`;
  if (!msg && state.started && engine.lost) msg = LOST_MSG;
  else if (!msg && state.started && engine.ctx && !engine.running) msg = 'Audio is paused by the iPad. Tap anywhere to turn it back on.';
  if (msg && msg === state.bannerMsg) info = true;
  b.hidden = !msg;
  b.textContent = msg || '';
  b.classList.toggle('info', info);
}

const isTrimmed = (tile) => (tile.startAt || 0) > 0 || (tile.endAt || 0) > 0;

function tileNode(tile, index) {
  const status = engine.prepStatus(tile.id);
  const node = el('button', {
    class: `tile ${status}`,
    type: 'button',
    dataset: { id: tile.id },
    style: `--stripe: var(--stripe-${tile.color || 'none'})`,
    'aria-label': `${index + 1}. ${tile.label}`,
  },
  el('div', { class: 'top' },
    el('span', { class: 'num' }, String(index + 1)),
    el('span', { class: 'flags' }, [isTrimmed(tile) ? '✂' : null, tile.loop ? '⟳ loop' : null, tile.layer ? '⧉ over' : null].filter(Boolean).join(' '))),
  el('div', { class: 'label' }, tile.label),
  el('div', { class: 'info' }, ''),
  el('div', { class: 'progress' }));
  return node;
}

// Collapsed sections (▸) hide their cues on this device; remembered per show.
const isCollapsed = (section) => !!section && state.collapsed.has(section.id);

async function loadCollapsed() {
  const ids = state.show ? await db.getMeta(`collapsed:${state.show.id}`, []) : [];
  state.collapsed = new Set(Array.isArray(ids) ? ids : []);
}

function toggleSection(id) {
  if (state.collapsed.has(id)) state.collapsed.delete(id); else state.collapsed.add(id);
  db.setMeta(`collapsed:${state.show.id}`, [...state.collapsed]).catch(() => {});
  renderGrid();
}

function sectionHead(section, count) {
  const shut = isCollapsed(section);
  return el('button', {
    class: `sec-head${shut ? ' collapsed' : ''}`, type: 'button',
    dataset: { section: section.id },
    'aria-expanded': String(!shut),
  },
  el('span', { class: 'sec-toggle', 'aria-label': shut ? 'Show this section' : 'Hide this section' }, shut ? '▸' : '▾'),
  el('span', { class: 'sec-name' }, section.name),
  el('span', { class: 'sec-badge' }, ''),
  el('span', { class: 'sec-count' }, `${count} cue${count === 1 ? '' : 's'}${state.editing ? ' · ✎ Edit' : ''}`));
}

function renderGrid() {
  const grid = $('#grid');
  grid.classList.toggle('editing', state.editing);
  grid.textContent = '';
  const tiles = state.show ? state.show.tiles : [];
  for (const g of state.show ? groupsOf(state.show) : []) {
    if (g.section) grid.append(sectionHead(g.section, g.tiles.length));
    if (isCollapsed(g.section)) continue;
    for (const { tile, index } of g.tiles) grid.append(tileNode(tile, index));
    if (g.section && state.editing && !g.tiles.length) {
      grid.append(el('div', { class: 'sec-empty', dataset: { section: g.section.id } }, 'Empty section. Drag cues here.'));
    }
  }
  if (state.editing) {
    grid.append(el('button', { class: 'tile add', type: 'button', id: 'addTile' }, '+ Add tracks'));
    grid.append(el('button', { class: 'tile add', type: 'button', id: 'addSection' }, '+ New section'));
  } else if (!tiles.length) {
    grid.append(el('div', { class: 'empty' },
      el('div', {}, 'This show has no cues yet.'),
      el('div', {}, 'Tap ', el('strong', {}, 'Edit'), ', then ', el('strong', {}, '+ Add tracks'), ' to choose MP3s from Files or iCloud Drive.')));
  }
  layoutGrid();
  updateTiles();
  renderNext();
}

// Cheap per-frame update of tile state, progress and the bottom bar.
function updateTiles() {
  const tiles = state.show ? state.show.tiles : [];
  const nowParts = [];
  for (const t of tiles) {
    const node = document.querySelector(`.tile[data-id="${t.id}"]`);
    const status = engine.prepStatus(t.id);
    const p = engine.position(t.id);
    const prep = engine.preps.get(t.id);
    if (!node) continue;
    const playing = !!p && !p.stopping && !p.paused;
    const paused = !!p && !p.stopping && p.paused;
    const stopping = !!p && p.stopping;
    node.classList.toggle('queued', status === 'queued');
    node.classList.toggle('loading', status === 'loading');
    node.classList.toggle('ready', status === 'ready');
    node.classList.toggle('error', status === 'error');
    node.classList.toggle('playing', playing);
    node.classList.toggle('stopping', stopping);
    node.classList.toggle('paused', paused);
    const info = node.querySelector('.info');
    const bar = node.querySelector('.progress');
    let text;
    if (p) {
      const left = p.loop ? null : p.duration - p.pos;
      text = stopping ? 'Fading…' : (p.loop ? `${fmtTime(p.pos)} looping` : `−${fmtTime(left)}`);
      if (paused) text = `Paused ${text}`;
      bar.style.width = `${Math.min(100, (p.pos / Math.max(0.1, p.duration)) * 100)}%`;
      if (playing || paused) nowParts.push({ n: tiles.indexOf(t) + 1, label: t.label, text });
    } else {
      bar.style.width = '0';
      if (status === 'ready') text = fmtTime(prep.playDuration);
      else if (status === 'error') text = 'Missing audio';
      else text = 'Loading…';
    }
    if (info.textContent !== text) info.textContent = text;
  }
  renderPauseBtn($('#pauseAll'), pauseState());
  // A hidden section still says when one of its cues is playing or is next.
  if (state.collapsed.size) {
    const nextId = nextInfo().id;
    for (const head of document.querySelectorAll('#grid .sec-head.collapsed')) {
      const sec = head.dataset.section;
      const inSec = tiles.filter((t) => t.section === sec);
      const text = inSec.some((t) => engine.players.has(t.id)) ? '● Playing' : inSec.some((t) => t.id === nextId) ? 'Next' : '';
      const badge = head.querySelector('.sec-badge');
      if (badge.textContent !== text) { badge.textContent = text; badge.classList.toggle('on', !!text); }
    }
  }
  if (transport) transport.update(focusInfo(), transportOpts());
  const now = $('#now');
  if (!nowParts.length) {
    if (now.textContent !== 'Nothing playing') now.textContent = 'Nothing playing';
  } else {
    now.textContent = '';
    nowParts.forEach((p, i) => {
      if (i) now.append('   ');
      now.append(el('b', {}, `${p.n}. ${p.label}`), ` ${p.text}`);
    });
  }
}

let rafPending = false;
function loop() {
  updateTiles();
  if (engine.players.size) requestAnimationFrame(loop);
  else rafPending = false;
}
function kick() {
  if (!rafPending) {
    rafPending = true;
    requestAnimationFrame(loop);
  }
}

function renderAll() {
  renderTopbar();
  renderBanner();
  renderGrid();
}

// ---------------------------------------------------------------- input

function setupGridInput() {
  const grid = $('#grid');
  let down = null;
  let drag = null;
  grid.addEventListener('pointerdown', (e) => {
    if (drag) return;
    const tileEl = e.target.closest('.tile, .sec-head, .sec-empty');
    if (!tileEl) return;
    tileEl.classList.add('pressed');
    if (!state.editing && tileEl.classList.contains('tile') && tileEl.dataset.id && state.fits) {
      // Grid doesn't scroll: fire on touch down for zero delay.
      e.preventDefault();
      triggerTile(tileEl.dataset.id);
      down = { el: tileEl, fired: true };
    } else {
      down = { el: tileEl, x: e.clientX, y: e.clientY, fired: false, id: e.pointerId, touch: e.pointerType !== 'mouse', at: performance.now() };
      // Edit mode: hold a cue (or drag it with a mouse) to move it.
      if (state.editing && tileEl.classList.contains('tile') && tileEl.dataset.id) {
        const fits = grid.scrollHeight <= grid.clientHeight + 2;
        if (!down.touch || fits) down.dragOnMove = true;
        else down.holdTimer = setTimeout(() => { if (down && down.el === tileEl) startDrag(e.clientX, e.clientY); }, 280);
      }
    }
  });
  window.addEventListener('pointermove', (e) => {
    if (drag) { e.preventDefault(); moveDrag(e.clientX, e.clientY); return; }
    if (!down || down.fired || e.pointerId !== down.id) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    if (down.dragOnMove && moved > 8) startDrag(e.clientX, e.clientY);
    else if (moved > 10 && down.holdTimer) { clearTimeout(down.holdTimer); down.holdTimer = null; }
  }, { passive: false });
  // Once a drag starts, the finger moves the cue, not the page.
  grid.addEventListener('touchmove', (e) => { if (drag || (down && down.dragOnMove)) e.preventDefault(); }, { passive: false });

  const release = (e, cancel) => {
    if (drag) { endDrag(cancel); return; }
    if (!down) return;
    clearTimeout(down.holdTimer);
    down.el.classList.remove('pressed');
    if (!cancel && !down.fired) {
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      if (moved < 12) {
        const n = down.el;
        if (n.id === 'addTile') $('#filePicker').click();
        else if (n.id === 'addSection') addSection();
        else if (n.classList.contains('sec-head')) {
          // The arrow always shows / hides; in Edit mode the rest of the heading edits it.
          if (state.editing && !e.target.closest('.sec-toggle')) openSectionEditor(n.dataset.section);
          else toggleSection(n.dataset.section);
        }
        else if (n.classList.contains('sec-empty')) {}
        else if (state.editing) openTileEditor(n.dataset.id);
        else triggerTile(n.dataset.id);
      }
    }
    down = null;
  };
  window.addEventListener('pointerup', (e) => release(e, false));
  window.addEventListener('pointercancel', (e) => { if (!drag) release(e, true); });
  grid.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---- drag to rearrange (Edit mode)
  function startDrag(x, y) {
    const src = down && down.el;
    if (!src || !state.editing) return;
    clearTimeout(down.holdTimer);
    src.classList.remove('pressed');
    const r = src.getBoundingClientRect();
    const ghost = src.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.style.width = `${r.width}px`;
    ghost.style.height = `${r.height}px`;
    document.body.append(ghost);
    src.classList.add('drag-source');
    drag = { id: src.dataset.id, src, ghost, dx: x - r.left, dy: y - r.top, target: null, scroll: 0, x, y };
    down = null;
    document.body.classList.add('dragging');
    moveDrag(x, y);
    autoScroll();
  }

  function clearMarks() {
    grid.querySelectorAll('.drop-before, .drop-after, .drop-into').forEach((n) => n.classList.remove('drop-before', 'drop-after', 'drop-into'));
  }

  function moveDrag(x, y) {
    drag.x = x; drag.y = y;
    drag.ghost.style.transform = `translate(${x - drag.dx}px, ${y - drag.dy}px)`;
    const gr = grid.getBoundingClientRect();
    drag.scroll = y < gr.top + 40 ? -1 : y > gr.bottom - 40 ? 1 : 0;
    const hit = document.elementFromPoint(x, y);
    const node = hit && hit.closest && hit.closest('#grid .tile[data-id], #grid .sec-head, #grid .sec-empty');
    clearMarks();
    drag.target = null;
    if (!node) return;
    if (node.classList.contains('tile')) {
      if (node.dataset.id === drag.id) return;
      const r = node.getBoundingClientRect();
      const after = x > r.left + r.width / 2;
      node.classList.add(after ? 'drop-after' : 'drop-before');
      drag.target = { tileId: node.dataset.id, after };
    } else {
      node.classList.add('drop-into');
      drag.target = { sectionId: node.dataset.section, start: node.classList.contains('sec-head') };
    }
  }

  function autoScroll() {
    if (!drag) return;
    if (drag.scroll) { grid.scrollTop += drag.scroll * 12; moveDrag(drag.x, drag.y); }
    requestAnimationFrame(autoScroll);
  }

  async function endDrag(cancel) {
    const d = drag;
    drag = null;
    d.ghost.remove();
    d.src.classList.remove('drag-source');
    document.body.classList.remove('dragging');
    clearMarks();
    if (cancel || !d.target || !state.show) return;
    const tiles = state.show.tiles;
    let changed = false;
    if (d.target.tileId) {
      const i = tiles.findIndex((t) => t.id === d.target.tileId);
      let beforeId = null;
      let sectionId = tiles[i].section;
      if (!d.target.after) beforeId = d.target.tileId;
      else {
        const next = tiles[i + 1];
        if (next && next.id === d.id) return; // already right after it
        if (next && (next.section ?? null) === (tiles[i].section ?? null)) beforeId = next.id;
      }
      changed = moveTileTo(state.show, d.id, { beforeId, sectionId });
    } else {
      const sec = d.target.sectionId;
      const first = d.target.start ? tiles.find((t) => t.section === sec && t.id !== d.id) : null;
      changed = moveTileTo(state.show, d.id, first ? { beforeId: first.id } : { sectionId: sec });
    }
    if (!changed) return;
    await saveShow();
    renderGrid();
    notify();
  }
}

// ---------------------------------------------------------------- sections

async function addSection() {
  const name = await ask({ title: 'New section', message: 'For example an event or a part of the programme. New cues go into the last section; drag cues to move them.', input: `Section ${sectionsOf(state.show).length + 1}`, ok: 'Add section' });
  if (!name) return;
  sectionsOf(state.show).push({ id: uid(), name });
  await saveShow();
  renderGrid();
  notify();
}

function openSectionEditor(sectionId) {
  const sections = sectionsOf(state.show);
  const idx = sections.findIndex((s) => s.id === sectionId);
  if (idx < 0) return;
  const sec = sections[idx];
  const cues = state.show.tiles.filter((t) => t.section === sec.id);
  const commit = async () => { await saveShow(); renderGrid(); notify(); };
  const swap = async (d) => {
    const j = idx + d;
    if (j < 0 || j >= sections.length) return;
    [sections[idx], sections[j]] = [sections[j], sections[idx]];
    await commit();
    openSectionEditor(sec.id);
  };
  const body = el('div', {},
    field('Name', el('input', {
      class: 'text-input', type: 'text', value: sec.name, maxlength: '60',
      onchange: (e) => { sec.name = e.target.value.trim() || sec.name; commit(); },
    })),
    el('div', { class: 'muted' }, `${cues.length} cue${cues.length === 1 ? '' : 's'}. Drag cues onto this heading to add them.`),
    el('div', { class: 'btn-row' },
      el('button', {
        class: 'btn', type: 'button', disabled: !cues.length,
        onclick: () => { setNextIndex(state.show.tiles.indexOf(cues[0])); sheet().close(); },
      }, 'Make GO start this section')),
    el('div', { class: 'btn-row' },
      el('button', { class: 'btn', type: 'button', disabled: idx === 0, onclick: () => swap(-1) }, '▲ Move section up'),
      el('button', { class: 'btn', type: 'button', disabled: idx === sections.length - 1, onclick: () => swap(1) }, 'Move section down ▼')),
    el('div', { class: 'divider' }),
    el('div', { class: 'btn-row' },
      el('button', {
        class: 'btn danger', type: 'button',
        onclick: async () => {
          const prev = sections[idx - 1];
          const where = prev ? `"${prev.name}"` : 'the top, without a section';
          if (!(await ask({ title: 'Remove section?', message: `Remove the "${sec.name}" heading? Its ${cues.length} cue${cues.length === 1 ? '' : 's'} move to ${where}. No cues are deleted.`, ok: 'Remove heading', danger: true }))) return;
          for (const t of cues) { if (prev) t.section = prev.id; else delete t.section; }
          state.show.sections = sections.filter((s) => s !== sec);
          sheet().close();
          await commit();
        },
      }, 'Remove section')));
  openSheet('Section', body);
}

function triggerTile(id) {
  toggle(id);
  kick();
}

// ---------------------------------------------------------------- overlay / audio unlock

const LOST_MSG = 'The iPad stopped the audio when the output changed. Tap anywhere to bring the sound back.';

function showOverlay(msg) {
  $('#startMsg').textContent = msg;
  $('#startOverlay').hidden = false;
}

// Called first on every tap and key press: if the audio output was lost and
// couldn't be restarted automatically, rebuild it inside this gesture, so
// the sound comes back and the tap itself works normally.
function recoverAudio() {
  if (!state.started) return;
  if (engine.recoverOnGesture() && $('#startMsg').textContent === LOST_MSG) $('#startOverlay').hidden = true;
}

// Rebuild the audio output on request (Settings > Reset audio).
export function resetAudio() {
  if (!state.started) return start();
  const done = engine.reset();
  $('#startOverlay').hidden = true;
  return done;
}

function onAudioReset({ reason }) {
  if (reason === 'manual') state.audioMsg = 'Audio reset';
  else state.audioMsg = `Audio output changed · sound restarted ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`;
  clearTimeout(onAudioReset.timer);
  onAudioReset.timer = setTimeout(() => { state.audioMsg = null; renderStatus(); }, 12000);
  renderStatus();
  renderBanner();
  updateTiles();
  notify();
}

async function start() {
  $('#startOverlay').hidden = true;
  await engine.unlock();
  state.started = true;
  requestWakeLock();
  renderBanner();
}

let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {}
}

// ---------------------------------------------------------------- sheets

const sheet = () => $('#sheet');

function openSheet(title, body, { onClose } = {}) {
  const d = sheet();
  d.textContent = '';
  d.append(
    el('div', { class: 'sheet-head' },
      el('h2', {}, title),
      el('button', { class: 'btn ghost', type: 'button', onclick: () => d.close() }, 'Done')),
    el('div', { class: 'sheet-body' }, body));
  d.onclose = () => { if (onClose) onClose(); };
  if (!d.open) d.showModal();
}

function field(label, input, hint) {
  return el('label', { class: 'field' }, el('span', {}, label), input, hint ? el('small', {}, hint) : null);
}

function numInput(value, { step = 0.1, min = 0, max = 3600 } = {}, onchange) {
  return el('input', {
    class: 'num-input', type: 'number', inputmode: 'decimal', step, min, max, value: String(value),
    onchange: (e) => {
      let v = parseFloat(e.target.value);
      if (!isFinite(v)) v = 0;
      v = Math.min(max, Math.max(min, v));
      e.target.value = String(v);
      onchange(v);
    },
  });
}

let editingTileId = null;

function openTileEditor(tileId) {
  const tile = tileById(tileId);
  if (!tile) return;
  editingTileId = tileId;
  const idx = state.show.tiles.indexOf(tile);
  const track = state.tracks.get(tile.trackId);
  const prep = engine.preps.get(tile.id);

  const commit = async (reload = false) => {
    await saveShow();
    renderGrid();
    renderStatus();
    if (reload) loadShowAudio();
    notify();
  };

  const swatches = el('div', { class: 'swatches' }, COLORS.map((c) => el('button', {
    type: 'button',
    class: `swatch ${c.key === 'none' ? 'none' : ''}`,
    style: `--sw: var(--stripe-${c.key})`,
    'aria-label': c.name,
    'aria-pressed': String((tile.color || 'none') === c.key),
    onclick: (e) => {
      tile.color = c.key;
      swatches.querySelectorAll('.swatch').forEach((s) => s.setAttribute('aria-pressed', 'false'));
      e.currentTarget.setAttribute('aria-pressed', 'true');
      commit();
    },
  })));

  const volLabel = el('span', {}, `Volume ${Math.round((tile.volume ?? 1) * 100)}%`);
  const vol = el('input', {
    type: 'range', min: '0', max: '1.5', step: '0.05', value: String(tile.volume ?? 1),
    oninput: (e) => { tile.volume = parseFloat(e.target.value); volLabel.textContent = `Volume ${Math.round(tile.volume * 100)}%`; },
    onchange: () => commit(),
  });

  const previewBtn = el('button', { class: 'btn', type: 'button' }, engine.isPlaying(tile.id) ? 'Stop preview' : 'Preview');
  const previewNote = el('div', { class: 'muted' }, '');
  previewBtn.addEventListener('click', async () => {
    if (!engine.running) await start();
    // Previewing would cut off (or play over) the cue the audience is hearing.
    if (!engine.players.has(tile.id) && engine.players.size) {
      previewNote.textContent = 'Preview is off while another cue is playing, so the show isn\'t interrupted.';
      return;
    }
    previewNote.textContent = '';
    toggle(tile.id);
    kick();
    setTimeout(() => { previewBtn.textContent = engine.isPlaying(tile.id) ? 'Stop preview' : 'Preview'; }, 50);
  });

  const body = el('div', {},
    field('Name', el('input', {
      class: 'text-input', type: 'text', value: tile.label, maxlength: '60',
      onchange: (e) => { tile.label = e.target.value.trim() || tile.label; commit(); },
    })),
    el('div', { class: 'field' }, el('span', {}, 'Colour'), swatches),
    el('label', { class: 'field' }, volLabel, vol),
    el('div', { class: 'field' },
      el('span', {}, 'Trim'),
      el('div', { class: 'trim-summary' },
        el('span', {}, trimSummary(tile, prep)),
        el('button', { class: 'btn', type: 'button', disabled: !track, onclick: () => editors.openTrim(tile) }, '✂ Trim start / end'))),
    el('div', { class: 'row' },
      field('Fade in (s)', numInput(tile.fadeIn || 0, { step: 0.5, min: 0, max: 30 }, (v) => { tile.fadeIn = v; commit(); })),
      field('Fade out (s)', numInput(tile.fadeOut ?? 2, { step: 0.5, min: 0, max: 30 }, (v) => { tile.fadeOut = v; commit(); }), 'Used when you tap to stop')),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!tile.loop, onchange: (e) => { tile.loop = e.target.checked; commit(); } }), 'Loop (repeat until stopped)'),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!tile.layer, onchange: (e) => { tile.layer = e.target.checked; commit(); } }), 'Play over other cues (don\'t stop what\'s playing)'),
    el('div', { class: 'muted' }, `Audio: ${track ? track.name : 'missing'}${prep && prep.trackDuration ? ` · ${fmtTime(prep.trackDuration)}` : ''}`),
    el('div', { class: 'btn-row' },
      previewBtn,
      el('button', { class: 'btn', type: 'button', onclick: () => $('#replacePicker').click() }, 'Replace audio')),
    previewNote,
    el('div', { class: 'btn-row' },
      el('button', { class: 'btn', type: 'button', disabled: state.show.tiles.length < 2, onclick: () => openJoinSheet(tile.id) }, '⧉ Join with other cues…')),
    el('div', { class: 'btn-row' },
      el('button', {
        class: 'btn', type: 'button', disabled: nextIndex() === idx,
        onclick: (e) => { setNextIndex(idx); e.currentTarget.disabled = true; e.currentTarget.textContent = 'This is the next cue for GO'; },
      }, nextIndex() === idx ? 'This is the next cue for GO' : 'Make this the next cue for GO')),
    el('div', { class: 'btn-row' },
      el('button', { class: 'btn', type: 'button', disabled: idx === 0, onclick: () => moveTile(tile.id, -1) }, '◀ Move earlier'),
      el('button', { class: 'btn', type: 'button', disabled: idx === state.show.tiles.length - 1, onclick: () => moveTile(tile.id, 1) }, 'Move later ▶')),
    el('div', { class: 'divider' }),
    el('div', { class: 'btn-row' },
      el('button', {
        class: 'btn danger', type: 'button',
        onclick: async () => {
          if (!(await ask({ title: 'Delete cue?', message: `Delete "${tile.label}"? The audio stays on the iPad for other shows.${engine.players.has(tile.id) ? ' It keeps playing until it ends or you stop it.' : ''}`, ok: 'Delete', danger: true }))) return;
          const wasNext = nextIndex() === idx;
          state.show.tiles = state.show.tiles.filter((t) => t.id !== tile.id);
          if (wasNext) { state.nextId = null; setNextIndex(idx); }
          sheet().close();
          await commit(true);
        },
      }, 'Delete cue')));

  openSheet(`Cue ${idx + 1}`, body, { onClose: () => { editingTileId = null; } });
}

function trimSummary(tile, prep) {
  const full = prep && prep.trackDuration;
  if (!isTrimmed(tile)) return full ? `Whole track · ${fmtTime(full)}` : 'Whole track';
  const end = tile.endAt > 0 ? tile.endAt : full;
  const len = end != null ? end - (tile.startAt || 0) : null;
  return `${fmtPrecise(tile.startAt || 0)} to ${end != null ? fmtPrecise(end) : 'end'} · plays ${fmtTime(len)}`;
}

// ---------------------------------------------------------------- trim / join

const editors = createEditors({
  el, engine, db, fmtTime, openSheet,
  ensureAudio: async () => { if (!engine.running) await start(); },
  reopenTile: (id) => { if (state.editing && tileById(id)) openTileEditor(id); },
  onTrimSaved: async () => {
    await saveShow();
    renderGrid();
    renderStatus();
    loadShowAudio();
    notify();
  },
  onJoined: async ({ parts, blob, label, removeOriginals }) => {
    const id = uid();
    const name = `${label}.wav`;
    const info = { id, name, type: 'audio/wav', size: blob.size, addedAt: Date.now(), joinedFrom: parts.map((t) => t.trackId) };
    await db.put('tracks', { ...info, blob });
    state.tracks.set(id, info);
    const tile = newTile(id, label);
    tile.color = parts[0].color || 'none';
    if (parts[0].section) tile.section = parts[0].section;
    const tiles = state.show.tiles;
    const firstIdx = Math.min(...parts.map((t) => tiles.indexOf(t)));
    const nextWas = state.nextId;
    tiles.splice(firstIdx + 1, 0, tile);
    if (removeOriginals) {
      const gone = new Set(parts.map((t) => t.id));
      state.show.tiles = tiles.filter((t) => !gone.has(t.id));
      if (gone.has(nextWas)) { state.nextId = tile.id; db.setMeta(`next:${state.show.id}`, tile.id).catch(() => {}); }
    }
    await saveShow();
    renderAll();
    loadShowAudio();
    notify();
    openTileEditor(tile.id);
  },
});

function openJoinSheet(firstTileId) {
  editors.openJoin(state.show, firstTileId, {
    tileDuration: (id) => {
      const p = engine.preps.get(id);
      return p && p.status === 'ready' ? p.playDuration : null;
    },
  });
}

async function moveTile(id, delta) {
  const tiles = state.show.tiles;
  const i = tiles.findIndex((t) => t.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= tiles.length) return;
  if ((tiles[j].section ?? null) !== (tiles[i].section ?? null)) {
    // Next to a section heading: step over it into the neighbouring section.
    if (tiles[j].section == null) delete tiles[i].section; else tiles[i].section = tiles[j].section;
  } else {
    [tiles[i], tiles[j]] = [tiles[j], tiles[i]];
  }
  await saveShow();
  renderGrid();
  notify();
  openTileEditor(id);
}

// quiet: report a failure by throwing instead of an alert (used for files
// sent from a remote, so nothing pops up over the show on this iPad).
async function addFiles(files, replaceTileId = null, { quiet = false } = {}) {
  if (!files.length) return;
  const startLen = state.show.tiles.length;
  const wasAtEnd = !replaceTileId && nextIndex() >= startLen;
  if (!quiet) {
    state.bannerMsg = `Saving ${files.length} file${files.length > 1 ? 's' : ''} to the iPad…`;
    renderBanner();
  }
  try {
    for (const f of files) {
      const id = uid();
      const blob = new Blob([await f.arrayBuffer()], { type: f.type || 'audio/mpeg' });
      const info = { id, name: f.name, type: blob.type, size: blob.size, addedAt: Date.now() };
      await db.put('tracks', { ...info, blob });
      state.tracks.set(id, info);
      if (replaceTileId) {
        const t = tileById(replaceTileId);
        if (t) t.trackId = id;
      } else {
        const t = newTile(id, cleanName(f.name));
        const sec = lastSectionId(state.show);
        if (sec) t.section = sec;
        state.show.tiles.push(t);
      }
    }
    await saveShow();
    // GO was past the last cue: point it at the first cue just added.
    if (wasAtEnd) { state.nextId = null; setNextIndex(startLen); }
  } catch (err) {
    if (quiet) {
      state.bannerMsg = null;
      renderAll();
      throw err;
    }
    tell('Could not save audio: ' + (err.message || err));
  }
  state.bannerMsg = null;
  renderAll();
  loadShowAudio();
  notify();
  if (replaceTileId) openTileEditor(replaceTileId);
}

// ---------------------------------------------------------------- shows

// A remote asked to switch shows. Refused while this iPad is mid-edit, so a
// tile editor or Trim/Join sheet can't end up saving into the wrong show.
// Returns a message for the remote, or null when the switch went ahead.
async function openShowFromRemote(id) {
  if (!state.shows.some((s) => s.id === id)) return 'That show is no longer on the main iPad.';
  if (state.show && state.show.id === id) return null;
  if (state.editing || sheet().open) return 'The main iPad is busy (Edit mode or a menu is open there). Finish there, then try again.';
  setFadeArmed(false);
  await openShow(id);
  return null;
}

async function openShow(id) {
  const show = state.shows.find((s) => s.id === id);
  if (!show) return;
  if (engine.players.size) engine.stopAll(0.5);
  state.show = normalize(show);
  await db.setMeta('currentShow', id);
  await loadNext();
  await loadCollapsed();
  renderAll();
  loadShowAudio();
  notify();
}

function loadShowAudio() {
  if (!state.show) return;
  engine.loadShow(state.show.tiles);
}

async function createShow(name, tiles = [], sections = []) {
  const show = { id: uid(), name, tiles, sections, updatedAt: Date.now() };
  await db.put('shows', show);
  state.shows.push(show);
  return show;
}

function openShowsSheet() {
  const body = el('div', {});
  const list = el('ul', { class: 'list' }, state.shows
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => el('li', {}, el('button', {
      type: 'button',
      class: s === state.show ? 'current' : '',
      onclick: async () => { sheet().close(); await openShow(s.id); },
    }, s.name, el('small', {}, `${s.tiles.length} cue${s.tiles.length === 1 ? '' : 's'}`)))));

  const act = (label, fn, cls = 'btn') => el('button', { class: cls, type: 'button', onclick: fn }, label);

  body.append(
    list,
    el('div', { class: 'btn-row' },
      act('New show', async () => {
        const name = await ask({ title: 'New show', input: 'New show', ok: 'Create' });
        if (!name) return;
        const s = await createShow(name.trim());
        sheet().close();
        await openShow(s.id);
      }, 'btn primary'),
      act('Rename', async () => {
        const name = await ask({ title: 'Rename show', input: state.show.name, ok: 'Rename' });
        if (!name) return;
        state.show.name = name.trim();
        await saveShow();
        renderTopbar();
        openShowsSheet();
        notify();
      }),
      act('Duplicate', async () => {
        const copy = await createShow(`${state.show.name} (copy)`, state.show.tiles.map((t) => ({ ...t, id: uid() })), (state.show.sections || []).map((x) => ({ ...x })));
        sheet().close();
        await openShow(copy.id);
      })),
    el('div', { class: 'btn-row' },
      act('Export backup', async () => {
        try {
          state.bannerMsg = 'Preparing backup file…';
          renderBanner();
          const blob = await backup.exportShow(state.show);
          state.bannerMsg = null;
          renderBanner();
          const safe = state.show.name.replace(/[^\w\- ]+/g, '').trim() || 'show';
          await backup.saveFile(blob, `${safe}.cuepad`);
        } catch (err) {
          state.bannerMsg = null;
          renderBanner();
          tell('Export failed: ' + (err.message || err));
        }
      }),
      act('Import backup', () => $('#backupPicker').click())),
    el('div', { class: 'btn-row' },
      act('Start again from cue 1', () => { setNextIndex(0); sheet().close(); })),
    el('div', { class: 'divider' }),
    el('div', { class: 'btn-row' },
      act('Delete this show', async () => {
        if (state.shows.length === 1) { tell('You need at least one show.'); return; }
        if (!(await ask({ title: 'Delete show?', message: `Delete the show "${state.show.name}"? Its audio stays on the iPad.`, ok: 'Delete', danger: true }))) return;
        await db.del('shows', state.show.id);
        state.shows = state.shows.filter((s) => s !== state.show);
        sheet().close();
        await openShow(state.shows[0].id);
      }, 'btn danger'),
      act('Clean up unused audio', cleanUnusedAudio)),
    el('div', { class: 'divider' }),
    storageInfo(),
    updateRow());

  openSheet('Shows', body);
}

// ---------------------------------------------------------------- EQ

let eqSaveTimer = null;

export function setEq(eq) {
  const v = engine.setEq(eq);
  renderEqBtn();
  clearTimeout(eqSaveTimer);
  eqSaveTimer = setTimeout(() => db.setMeta('eq', v).catch(() => {}), 300);
  return v;
}

// The EQ button lights up while the EQ is changing the sound.
function renderEqBtn() {
  const b = $('#eqBtn');
  if (!b) return;
  const active = !eqIsFlat(engine.eq);
  b.setAttribute('aria-pressed', String(active));
  b.title = active ? 'EQ is shaping the main output' : 'EQ (flat)';
}

function openEqSheet() {
  openSheet('EQ · Main output', createEqPanel(engine.eq, (v) => setEq(v)));
}

function openSettingsSheet() {
  const body = el('div', {});
  body.append(
    field('Fade in / Fade out time (seconds)',
      numInput(state.fadeTime, { step: 0.5, min: 0.5, max: 30 }, (v) => setFadeTime(v)),
      'Used by the Fade in and Fade out buttons and the Esc key. Default 5 s.'),
    el('div', { class: 'divider' }),
    field('Audio output',
      el('div', { class: 'btn-row' }, el('button', {
        class: 'btn', type: 'button', id: 'resetAudioBtn',
        onclick: async () => { sheet().close(); await resetAudio(); },
      }, 'Reset audio')),
      `Cue Pad restarts the audio by itself when the audio interface or USB hub drops out or comes back. If the sound is ever silent anyway, tap Reset audio: anything playing carries on. ${audioInfo()}`),
    el('div', { class: 'divider' }),
    el('div', { class: 'muted' }, `Cue Pad ${APP_VERSION}`));
  openSheet('Settings', body);
}

function audioInfo() {
  const c = engine.ctx;
  if (!c) return '';
  const st = engine.lost ? 'lost' : c.state;
  return `Now: ${st}, ${Math.round(c.sampleRate / 100) / 10} kHz${engine.resets ? `, reconnected ${engine.resets}×` : ''}.`;
}

function storageInfo() {
  const node = el('div', { class: 'muted' }, `Cue Pad ${APP_VERSION}`);
  db.estimate().then((est) => {
    if (!est) return;
    const mb = (n) => `${Math.round(n / 1e6).toLocaleString()} MB`;
    node.textContent = `Cue Pad ${APP_VERSION} · ${state.tracks.size} audio files · ${mb(est.usage || 0)} used of ${mb(est.quota || 0)} available`;
  });
  return node;
}

function updateRow() {
  if (!state.updateReady) return el('div', { class: 'muted' }, 'You have the latest version.');
  return el('div', { class: 'btn-row' }, el('button', {
    class: 'btn primary', type: 'button',
    onclick: async () => {
      if (engine.players.size) {
        tell('Audio is playing. Update when nothing is playing, so the show isn\'t cut off.');
        return;
      }
      const w = state.swReg && state.swReg.waiting;
      if (w) w.postMessage('skipWaiting');
      else location.reload();
    },
  }, 'Update to the new version'));
}

async function cleanUnusedAudio() {
  const used = new Set(state.shows.flatMap((s) => s.tiles.map((t) => t.trackId)));
  const unused = [...state.tracks.keys()].filter((id) => !used.has(id));
  if (!unused.length) { tell('All saved audio is used by a show.'); return; }
  if (!(await ask({ title: 'Clean up audio?', message: `Remove ${unused.length} audio file${unused.length > 1 ? 's' : ''} that no show uses?`, ok: 'Remove', danger: true }))) return;
  for (const id of unused) { await db.del('tracks', id); state.tracks.delete(id); }
  openShowsSheet();
}

async function importBackup(file) {
  try {
    state.bannerMsg = 'Importing backup…';
    renderBanner();
    const show = await backup.importShow(file, uid());
    for (const info of await db.listTrackInfo()) state.tracks.set(info.id, info);
    state.shows.push(show);
    state.bannerMsg = null;
    if (sheet().open) sheet().close();
    await openShow(show.id);
  } catch (err) {
    state.bannerMsg = null;
    renderBanner();
    tell('Import failed: ' + (err.message || err));
  }
}

// ---------------------------------------------------------------- service worker

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    state.swReg = reg;
    const mark = () => { state.updateReady = true; };
    if (reg.waiting && navigator.serviceWorker.controller) mark();
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (!w) return;
      w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) mark();
      });
    });
  }).catch((err) => console.warn('Service worker failed', err));
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded || !state.updateReady) return;
    reloaded = true;
    location.reload();
  });
}

// ---------------------------------------------------------------- init

async function init() {
  registerSW();
  db.requestPersistence();

  volume = await db.getMeta('masterVolume', 1);
  engine.setMasterGain(toGain(volume));
  engine.setEq(await db.getMeta('eq', null));
  renderEqBtn();
  volumeRail = createVolumeRail($('#volume'), { value: volume, onChange: (v) => setVolume(v) });
  state.fadeMode = !!(await db.getMeta('fadeMode', false));
  state.fadeTime = Number(await db.getMeta('fadeTime', 5)) || 5;
  transport = createTransport($('#transport'), {
    onSeekBy: (d) => { seekBy(d); updateTiles(); kick(); },
    onSeekTo: (p) => { seekTo(p); updateTiles(); kick(); },
    onFadeToggle: (on) => setFadeMode(on),
    onFromStart: () => { fromStart(); updateTiles(); kick(); },
    onLoop: (on) => { setLoop(on); updateTiles(); kick(); },
    onFadeIn: () => { fadeIn(); updateTiles(); kick(); },
    onFadeOut: () => { fadeAll(); updateTiles(); kick(); },
  });
  transport.update(null, { fade: state.fadeMode, fadeTime: state.fadeTime });

  for (const info of await db.listTrackInfo()) state.tracks.set(info.id, info);
  state.shows = await db.getAll('shows');
  if (!state.shows.length) await createShow('My first show');
  const currentId = await db.getMeta('currentShow');
  state.show = state.shows.find((s) => s.id === currentId) || state.shows[0];
  normalize(state.show);
  await loadNext();
  await loadCollapsed();

  engine.addEventListener('prep', () => { updateTiles(); renderStatus(); renderBanner(); notify(); });
  engine.addEventListener('playback', () => { kick(); notify(); });
  engine.addEventListener('contextstate', () => {
    renderBanner();
    if (!state.started) return;
    if (engine.lost) showOverlay(LOST_MSG);
    else if (!engine.running) showOverlay('Tap anywhere to turn audio back on');
    // The output came back by itself: take the lost-audio screen away.
    else if ($('#startMsg').textContent === LOST_MSG) $('#startOverlay').hidden = true;
  });
  engine.addEventListener('audioreset', (e) => onAudioReset(e.detail));
  // Capture phase, so it runs before the tile/GO/key handlers of the same tap.
  window.addEventListener('pointerdown', recoverAudio, true);
  window.addEventListener('keydown', recoverAudio, true);

  setupRemoteHost({
    toggle: (id) => { toggle(id); kick(); },
    stopAll: () => { stopAll(); kick(); },
    pauseAll: () => { pauseAll(); kick(); },
    fadeAll: () => { fadeAll(); kick(); },
    fadeIn: () => { fadeIn(); kick(); },
    fromStart: () => { fromStart(); kick(); },
    go: () => { go(); kick(); },
    stepNext,
    setVolume: (v) => setVolume(v, true),
    seekBy: (d) => { seekBy(d); kick(); },
    setLoop: (on) => { setLoop(on); kick(); },
    seekTo: (p) => { seekTo(p); kick(); },
    setFadeMode,
    openShow: openShowFromRemote,
    upload: createReceiver({
      save: (file) => addFiles([file], null, { quiet: true }),
      onActivity: (a) => {
        state.uploadMsg = a ? `Receiving “${a.name}” ${Math.min(99, Math.round((a.got / Math.max(1, a.size)) * 100))}%` : null;
        renderStatus();
      },
    }),
    snapshot, bus, el, openSheet,
    closeSheet: () => { if (sheet().open) sheet().close(); },
    onCount: (n, away = 0) => { $('#remoteBtn').textContent = (n ? `Remote · ${n}` : 'Remote') + (away ? ` · ${away} away` : ''); },
  });
  $('#remoteBtn').hidden = false;
  $('#remoteBtn').addEventListener('click', openPairingSheet);

  setupGridInput();
  $('#startOverlay').addEventListener('pointerdown', (e) => { e.preventDefault(); start(); });
  $('#startOverlay').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') start(); });
  $('#banner').addEventListener('click', () => { if (!engine.running) start(); });
  $('#editBtn').addEventListener('click', () => {
    state.editing = !state.editing;
    renderTopbar();
    renderGrid();
  });
  $('#showBtn').addEventListener('click', openShowsSheet);
  $('#stopAll').addEventListener('pointerdown', (e) => { e.preventDefault(); stopAll(); kick(); });
  $('#settingsBtn').addEventListener('click', openSettingsSheet);
  $('#eqBtn').addEventListener('click', openEqSheet);
  $('#pauseAll').addEventListener('pointerdown', (e) => { e.preventDefault(); pauseAll(); updateTiles(); kick(); });
  setupOrientationGuard({ onStopAll: () => { stopAll(); kick(); } });
  $('#goBtn').addEventListener('pointerdown', (e) => { e.preventDefault(); go(); kick(); });
  // blur() so a later Space/Enter from a pedal is GO, not another click here.
  $('#prevCue').addEventListener('click', (e) => { e.currentTarget.blur(); stepNext(-1); });
  $('#skipCue').addEventListener('click', (e) => { e.currentTarget.blur(); stepNext(1); });
  setupKeys();
  $('#filePicker').addEventListener('change', (e) => { const files = [...e.target.files]; e.target.value = ''; addFiles(files); });
  $('#replacePicker').addEventListener('change', (e) => {
    const files = [...e.target.files]; e.target.value = '';
    if (editingTileId && files.length) { sheet().close(); addFiles(files.slice(0, 1), editingTileId); }
  });
  $('#backupPicker').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importBackup(f); });

  window.addEventListener('resize', layoutGrid);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      requestWakeLock();
      if (state.started && engine.lost) showOverlay(LOST_MSG);
      else if (state.started && engine.ctx && !engine.running) showOverlay('Tap anywhere to turn audio back on');
    }
  });

  renderAll();
  loadShowAudio();
}

// A Bluetooth keyboard or page-turner pedal can drive the show:
// GO = Space, Enter, Page Down, → or ↓. Back one = Page Up, ← or ↑. Esc = Fade all.
function setupKeys() {
  const GO_KEYS = new Set([' ', 'Enter', 'PageDown', 'ArrowRight', 'ArrowDown']);
  const BACK_KEYS = new Set(['PageUp', 'ArrowLeft', 'ArrowUp']);
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (sheet().open || !$('#startOverlay').hidden || state.editing) return;
    if (e.target.closest && e.target.closest('input, textarea, select')) return;
    // Arrow keys on a focused slider (the volume rail) belong to the slider.
    if (e.key.startsWith('Arrow') && e.target.closest && e.target.closest('[role="slider"]')) return;
    if (GO_KEYS.has(e.key)) {
      e.preventDefault();
      if (!e.repeat) { go(); kick(); }
    } else if (BACK_KEYS.has(e.key)) {
      e.preventDefault();
      stepNext(-1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      fadeAll(); kick();
    }
  });
}

// Exposed for automated tests and the remote module.
window.cuepad = { state, engine, resetAudio, setEq, openEqSheet, editors, openJoinSheet, openTileEditor, setVolume, seekBy, seekTo, setLoop, setFadeMode, setFadeTime, fadeIn, fromStart, getVolume: () => volume, toggle, stopAll, fadeAll, pauseAll, go, stepNext, nextIndex, snapshot, bus, start, addFiles, remoteCount, pairedCount, disconnectAll };

init();
