// Remote side: a phone or second iPad that mirrors the main iPad's tiles and
// sends taps to it. It plays no audio itself.
import { createRemoteAnswer, remoteIdentity, standbyAnswer, reconnectToStandby, qrSvg, PAIR_PREFIX } from './pairing.js';
import { createVolumeRail } from './volume.js';
import { createTransport } from './transport.js';
import { sendFiles, isAudio, MAX_FILE } from './upload.js';

let transport = null;
import { renderPauseBtn, squareGrid } from './layout.js';

let volumeRail = null;

const $ = (s) => document.querySelector(s);
const fmt = (sec) => {
  if (sec == null || !isFinite(sec)) return '--:--';
  sec = Math.max(0, Math.round(sec));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
};

let link = null;
let snap = null;
let snapAt = 0;
let lastMsgAt = 0;
let connected = false;
let identity = null;
let pairing = null; // { from: pairing code it was first paired with, offer: standby to reconnect to }
let retryTimer = null;
let attempt = 0;
let reconnecting = false;

const PAIRING_KEY = 'cuepad.remote.pairing';

function loadPairing() {
  try { return JSON.parse(localStorage.getItem(PAIRING_KEY) || 'null'); } catch { return null; }
}

function savePairing() {
  try {
    if (pairing) localStorage.setItem(PAIRING_KEY, JSON.stringify(pairing));
    else localStorage.removeItem(PAIRING_KEY);
  } catch {}
}

function setStatus(text, warn = false) {
  const s = $('#status');
  s.textContent = '';
  const span = document.createElement('span');
  if (warn) span.className = 'warn';
  span.textContent = text;
  s.append(span);
}

function banner(text, info = false) {
  const b = $('#banner');
  b.hidden = !text;
  b.textContent = text || '';
  b.classList.toggle('info', !!text && info);
}

// While pairing or waiting there are no tiles yet, so the code (or message)
// gets the whole screen and the tile controls are hidden.
function setPairingView(on) {
  document.body.classList.toggle('remote-pairing', on);
  if (on) renderedKey = '';
}

function showPairing(html, note, codeText = '') {
  setPairingView(true);
  const grid = $('#grid');
  grid.className = 'grid';
  grid.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'remote-pair';
  card.innerHTML = `<h2>Show this to the main iPad</h2><div class="qr-box big">${html}</div><p>Hold this screen up to the main iPad's camera until it says connected. Turn your brightness up if it doesn't read.</p><p class="muted">${note || ''}</p>`;
  if (codeText) {
    const box = document.createElement('div');
    box.className = 'pair-send';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.textContent = 'No camera there? Send code instead';
    const msg = document.createElement('p');
    msg.className = 'muted';
    const ta = document.createElement('textarea');
    ta.className = 'pair-paste';
    ta.readOnly = true;
    ta.rows = 3;
    ta.value = codeText;
    ta.hidden = true;
    btn.addEventListener('click', async () => {
      ta.hidden = false;
      msg.textContent = 'Send this code to the main device, then paste it there under "No camera? Paste the code instead".';
      if (navigator.share) {
        try { await navigator.share({ text: codeText }); return; } catch (err) { if (err && err.name === 'AbortError') return; }
      }
      try {
        await navigator.clipboard.writeText(codeText);
        msg.textContent = 'Code copied. Send it to the main device (Messages, WhatsApp or email to yourself), then paste it there under "No camera? Paste the code instead".';
      } catch {
        ta.select();
      }
    });
    box.append(btn, msg, ta);
    card.append(box);
  }
  grid.append(card);
}

function showMessage(title, text, { full = true } = {}) {
  if (full) setPairingView(true);
  const grid = $('#grid');
  grid.className = 'grid';
  grid.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'remote-pair';
  const h = document.createElement('h2'); h.textContent = title;
  const p = document.createElement('p'); p.textContent = text;
  card.append(h, p);
  grid.append(card);
}

// Groups the snapshot's tiles under their section headings (same rules as the main iPad).
function groupsOfSnap(sn) {
  const secs = sn.sections || [];
  const byId = new Map(secs.map((x) => [x.id, { section: x, tiles: [] }]));
  const loose = { section: null, tiles: [] };
  for (const t of sn.tiles) (byId.get(t.section) || loose).tiles.push(t);
  const out = [];
  if (loose.tiles.length || !secs.length) out.push(loose);
  for (const x of secs) out.push(byId.get(x.id));
  return out;
}

const HEAD_H = 34;
let lastGroups = [];
// Sections hidden on this remote (▸), by section id.
const COLLAPSE_KEY = 'cuepad.remote.collapsed';
let collapsed = new Set();
try { collapsed = new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]')); } catch {}
const shut = (g) => !!g.section && collapsed.has(g.section.id);
function toggleSection(id) {
  if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed])); } catch {}
  renderedKey = '';
  render();
}
function layout() {
  const heads = lastGroups.filter((g) => g.section).length;
  squareGrid($('#grid'), lastGroups.map((g) => (shut(g) ? 0 : g.tiles.length)), { minSide: window.innerWidth < 500 ? 92 : 110, fixedH: heads * HEAD_H, fixedRows: heads });
}

let renderedKey = '';
function render() {
  if (!snap) return;
  $('#showName').textContent = snap.showName || 'Show';
  const grid = $('#grid');
  const key = JSON.stringify([snap.tiles.map((t) => [t.id, t.label, t.color, t.section]), snap.sections || []]);
  if (key !== renderedKey) {
    renderedKey = key;
    setPairingView(false);
    grid.className = 'grid';
    grid.innerHTML = '';
    lastGroups = groupsOfSnap(snap);
    for (const t of lastGroups.flatMap((g) => {
      if (!g.section) return g.tiles;
      const head = document.createElement('button');
      head.type = 'button';
      head.className = `sec-head${shut(g) ? ' collapsed' : ''}`;
      head.dataset.section = g.section.id;
      head.setAttribute('aria-expanded', String(!shut(g)));
      head.innerHTML = '<span class="sec-toggle"></span><span class="sec-name"></span><span class="sec-badge"></span><span class="sec-count"></span>';
      head.querySelector('.sec-toggle').textContent = shut(g) ? '▸' : '▾';
      head.querySelector('.sec-name').textContent = g.section.name;
      head.querySelector('.sec-count').textContent = `${g.tiles.length} cue${g.tiles.length === 1 ? '' : 's'}`;
      head.addEventListener('click', () => toggleSection(g.section.id));
      return shut(g) ? [head] : [head, ...g.tiles];
    })) {
      if (t instanceof Element) { grid.append(t); continue; }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tile';
      b.dataset.id = t.id;
      b.style.setProperty('--stripe', `var(--stripe-${t.color || 'none'})`);
      b.innerHTML = '<div class="top"><span class="num"></span><span class="flags"></span></div><div class="label"></div><div class="info"></div><div class="progress"></div>';
      b.querySelector('.num').textContent = String(t.n);
      b.querySelector('.flags').textContent = t.loop ? '⟳ loop' : '';
      b.querySelector('.label').textContent = t.label;
      grid.append(b);
    }
    if (!snap.tiles.length) showMessage('No cues yet', 'Add cues on the main iPad and they will appear here.', { full: false });
    layout();
  }
  tick();
}

function tick() {
  if (!snap) return;
  const elapsed = (performance.now() - snapAt) / 1000;
  if (transport) {
    const f = snap.focus;
    let ff = null;
    if (f) {
      let pos = f.pos + (f.paused ? 0 : elapsed);
      if (f.loop && f.dur) pos %= f.dur;
      ff = { ...f, pos: Math.min(pos, f.dur || pos) };
    }
    transport.update(ff, snap);
  }
  const parts = [];
  for (const t of snap.tiles) {
    const node = document.querySelector(`.tile[data-id="${t.id}"]`);
    if (!node) continue;
    node.classList.toggle('ready', t.status === 'ready');
    node.classList.toggle('loading', t.status === 'loading' || t.status === 'queued');
    node.classList.toggle('error', t.status === 'error');
    node.classList.toggle('playing', t.playing);
    node.classList.toggle('stopping', t.stopping);
    node.classList.toggle('paused', !!t.paused && !t.stopping);
    let text;
    const bar = node.querySelector('.progress');
    if (t.pos != null) {
      let pos = t.pos + (t.stopping || t.paused ? 0 : elapsed);
      if (t.loop && t.dur) pos %= t.dur;
      pos = Math.min(pos, t.dur || pos);
      text = t.stopping ? 'Fading…' : (t.loop ? `${fmt(pos)} looping` : `−${fmt((t.dur || 0) - pos)}`);
      if (t.paused && !t.stopping) text = `Paused ${text}`;
      bar.style.width = `${Math.min(100, (pos / Math.max(0.1, t.dur || 1)) * 100)}%`;
      if (t.playing || t.paused) parts.push(`${t.n}. ${t.label} ${text}`);
    } else {
      bar.style.width = '0';
      text = t.status === 'ready' ? fmt(t.dur) : t.status === 'error' ? 'Missing audio' : 'Loading…';
    }
    const info = node.querySelector('.info');
    if (info.textContent !== text) info.textContent = text;
  }
  renderNext();
  for (const head of document.querySelectorAll('#grid .sec-head.collapsed')) {
    const inSec = snap.tiles.filter((t) => t.section === head.dataset.section);
    const nextId = snap.next && snap.next.id;
    const text = inSec.some((t) => t.playing || t.paused || t.stopping) ? '● Playing' : inSec.some((t) => t.id === nextId) ? 'Next' : '';
    const badge = head.querySelector('.sec-badge');
    if (badge.textContent !== text) { badge.textContent = text; badge.classList.toggle('on', !!text); }
  }
  const now = $('#now');
  const s = parts.length ? parts.join('   ') : 'Nothing playing';
  if (now.textContent !== s) now.textContent = s;
}

function renderNext() {
  const n = snap.next || { id: null, n: 0, label: 'No cues', end: true };
  const text = n.end ? n.label : `${n.n}. ${n.label}`;
  const name = $('#nextName');
  if (name.textContent !== text) name.textContent = text;
  name.classList.toggle('end', !!n.end);
  $('#goBtn').disabled = !!n.end;
  $('#skipCue').disabled = !!n.end;
  $('#prevCue').disabled = !snap.tiles.length || n.n === 1;
  for (const node of document.querySelectorAll('#grid .tile[data-id]')) node.classList.toggle('next', node.dataset.id === n.id);
}

function frame() {
  tick();
  const quiet = performance.now() - lastMsgAt;
  if (connected && quiet > 4000) {
    setStatus('No signal from main iPad', true);
    banner('Lost contact with the main iPad. It keeps playing. Reconnecting…');
    if (quiet > 6000 && !reconnecting) reconnect();
  }
  requestAnimationFrame(frame);
}

function sendCmd(obj, node) {
  if (!link || !link.send(obj)) {
    banner('Not connected to the main iPad. Reconnecting…');
    if (!reconnecting) reconnect();
    return;
  }
  if (node) {
    node.classList.add('pressed');
    setTimeout(() => node.classList.remove('pressed'), 120);
  }
}

// ---------------------------------------------------------------- adding tracks

const replyWaiters = new Map(); // upload id -> resolve
let sending = false;
let uploadNote = null; // banner text while sending, or a short result after

function setUploadNote(text, ms = 0, info = true) {
  uploadNote = text;
  banner(text, info);
  if (ms) setTimeout(() => { if (uploadNote === text) { uploadNote = null; banner(''); } }, ms);
}

function waitReply(id) {
  return new Promise((resolve) => {
    replyWaiters.set(id, resolve);
    setTimeout(() => {
      if (replyWaiters.delete(id)) resolve({ ok: false, msg: 'The main iPad didn\'t answer. Check it, then try again.' });
    }, 90000);
  });
}

async function uploadFiles(files) {
  if (sending || !files.length) return;
  const skipped = files.filter((f) => !isAudio(f.name, f.type) || f.size > MAX_FILE);
  files = files.filter((f) => !skipped.includes(f));
  if (!files.length) { setUploadNote('Those files aren\'t audio files Cue Pad can use.', 5000, false); return; }
  sending = true;
  $('#remoteAddBtn').disabled = true;
  let added = 0;
  const problems = [];
  try {
    const mb = (n) => (n / 1e6).toFixed(1);
    const results = await sendFiles(() => link, files, {
      waitReply,
      onProgress: ({ index, count, name, sent, size }) => {
        setUploadNote(`Sending ${count > 1 ? `${index + 1} of ${count}: ` : ''}${name} · ${mb(sent)} of ${mb(size)} MB. Keep this screen on.`);
      },
    });
    for (const r of results) { if (r.ok) added++; else problems.push(r.msg); }
  } catch (err) {
    problems.push((err && err.message) || String(err));
  }
  sending = false;
  $('#remoteAddBtn').disabled = false;
  const ok = added ? `Added ${added} track${added > 1 ? 's' : ''} to the main iPad.` : '';
  const bad = problems.length ? ` ${problems[0]}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}` : '';
  const skip = skipped.length ? ` Skipped ${skipped.length} file${skipped.length > 1 ? 's' : ''} that aren't audio.` : '';
  setUploadNote((ok + bad + skip).trim(), problems.length ? 9000 : 4000, !problems.length && !skipped.length);
}

// ---------------------------------------------------------------- switching shows

const sheet = () => $('#sheet');
let showsKey = '';
let confirmFor = null; // show id waiting on "Stop and switch"

function h(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, '');
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  for (const c of kids) if (c != null) n.append(c);
  return n;
}

// Older main iPads don't send their show list, so the button stays inert there.
function renderShowBtn() {
  const can = !!(snap && Array.isArray(snap.shows) && snap.shows.length > 1 && connected);
  const btn = $('#showBtn');
  btn.disabled = !can;
  btn.classList.toggle('can-switch', can);
  btn.setAttribute('aria-label', can ? `Show: ${snap.showName || 'Show'}. Tap to switch shows` : `Show: ${(snap && snap.showName) || 'Show'}`);
  if (sheet().open && sheet().dataset.kind === 'shows') {
    const key = JSON.stringify([snap && snap.showId, snap && snap.shows, isBusy()]);
    if (key !== showsKey) renderShowsSheet();
  }
}

// Anything playing, fading or paused would be stopped by a switch.
function isBusy() {
  return !!(snap && snap.tiles.some((t) => t.playing || t.paused || t.stopping));
}

function busyLabel() {
  const t = snap && snap.tiles.find((x) => x.playing || x.stopping) || snap.tiles.find((x) => x.paused);
  return t ? `${t.n}. ${t.label}` : 'A cue';
}

function openShowsSheet() {
  if ($('#showBtn').disabled) return;
  confirmFor = null;
  const d = sheet();
  d.dataset.kind = 'shows';
  d.onclose = () => { delete d.dataset.kind; confirmFor = null; };
  renderShowsSheet();
  if (!d.open) d.showModal();
}

function closeSheet() {
  if (sheet().open) sheet().close();
}

function chooseShow(id) {
  if (!snap || id === snap.showId) { closeSheet(); return; }
  if (isBusy() && confirmFor !== id) { confirmFor = id; renderShowsSheet(); return; }
  sendCmd({ t: 'openShow', id });
  closeSheet();
}

function renderShowsSheet() {
  const d = sheet();
  if (!snap) { closeSheet(); return; }
  showsKey = JSON.stringify([snap.showId, snap.shows, isBusy()]);
  const shows = snap.shows || [];
  const target = confirmFor && shows.find((s) => s.id === confirmFor);
  if (confirmFor && !target) confirmFor = null;
  let body;
  if (target && isBusy()) {
    body = h('div', { class: 'switch-confirm' },
      h('p', {}, `${busyLabel()} is playing on the main iPad. Switching to “${target.name}” stops all audio.`),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn', type: 'button', onclick: () => { confirmFor = null; renderShowsSheet(); } }, 'Keep playing'),
        h('button', { class: 'btn stop-switch', type: 'button', onclick: () => chooseShow(target.id) }, 'Stop and switch')));
  } else {
    confirmFor = null;
    body = h('div', {},
      h('ul', { class: 'list' }, ...shows.map((s) => h('li', {}, h('button', {
        type: 'button',
        class: s.id === snap.showId ? 'current' : '',
        'aria-current': s.id === snap.showId ? 'true' : false,
        onclick: () => chooseShow(s.id),
      }, s.name, h('small', {}, `${s.cues} cue${s.cues === 1 ? '' : 's'}${s.id === snap.showId ? ' · on now' : ''}`))))),
      h('p', { class: 'muted' }, isBusy()
        ? 'Audio is playing. You\'ll be asked before anything stops.'
        : 'Switches the show on the main iPad. Create, rename or delete shows there.'));
  }
  d.textContent = '';
  d.append(
    h('div', { class: 'sheet-head' },
      h('h2', {}, target ? 'Switch show?' : 'Shows'),
      h('button', { class: 'btn ghost', type: 'button', onclick: closeSheet }, target ? 'Cancel' : 'Done')),
    h('div', { class: 'sheet-body' }, body));
}

// ---------------------------------------------------------------- link handling

function useLink(l) {
  const old = link;
  link = l;
  if (old && old !== l) old.close();
  l.addEventListener('message', (e) => {
    if (l !== link) return;
    const m = e.detail;
    lastMsgAt = performance.now();
    if (m.t === 'upDone') {
      const w = replyWaiters.get(m.id);
      if (w) { replyWaiters.delete(m.id); w(m); }
      return;
    }
    if (m.t === 'notice') {
      setUploadNote(String(m.msg || ''), 6000, false);
      return;
    }
    if (m.t === 'state') {
      snap = m;
      snapAt = performance.now();
      if (volumeRail && typeof m.vol === 'number') volumeRail.set(m.vol);
      render();
      renderShowBtn();
      renderPauseBtn($('#pauseAll'), m.pause || 'idle');
      if (connected) { setStatus('Connected'); if (!uploadNote) banner(''); }
      $('#remoteAddBtn').hidden = false;
    } else if (m.t === 'standby') {
      prepareStandby(l, m.sdp);
    } else if (m.t === 'armed' && pairing) {
      pairing.offer = m.offer;
      savePairing();
    } else if (m.t === 'forget') {
      forget('The main iPad disconnected this remote. To use it again, tap Remote on the main iPad and scan its code.');
    }
  });
  l.addEventListener('state', (e) => {
    if (l !== link) return;
    const s = e.detail;
    if (s === 'open') {
      connected = true;
      reconnecting = false;
      attempt = 0;
      clearTimeout(retryTimer);
      lastMsgAt = performance.now();
      setStatus('Connected');
      banner('');
      l.send({ t: 'hello', rid: identity && identity.id, reconnect: !!(identity && identity.cert) });
    } else if (s === 'reconnecting') {
      setStatus('Reconnecting…', true);
      banner('Lost contact with the main iPad. It keeps playing. Reconnecting…');
      // Short wifi blips recover by themselves; if not, use the standby.
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { if (l === link && l.state !== 'open') reconnect(); }, 4000);
    } else if (s === 'closed') {
      connected = false;
      if (!reconnecting) reconnect();
    }
  });
}

async function prepareStandby(l, offerSdp) {
  if (!identity || !identity.cert || !pairing) return;
  try {
    const sdp = await standbyAnswer(offerSdp, identity);
    l.send({ t: 'standbyAnswer', offer: offerSdp, sdp });
  } catch (err) {
    console.warn('Could not prepare reconnect', err);
  }
}

function forget(text) {
  closeSheet();
  pairing = null;
  savePairing();
  clearTimeout(retryTimer);
  reconnecting = false;
  connected = false;
  if (link) { const l = link; link = null; l.close(); }
  snap = null;
  setStatus('Not paired', true);
  banner('');
  showMessage('Not connected', text);
}

// Reconnect to the main iPad's waiting standby. No codes to scan. Keeps trying
// while this screen is on; the main iPad just needs Cue Pad left open.
async function reconnect() {
  clearTimeout(retryTimer);
  if (!pairing || !pairing.offer || !identity || !identity.cert) {
    connected = false;
    if (link) { const l = link; link = null; l.close(); }
    setStatus('Disconnected', true);
    banner('');
    showMessage('Disconnected', 'This remote can\'t reconnect by itself. On the main iPad, tap Remote and scan its code to pair again.');
    return;
  }
  if (document.visibilityState === 'hidden') { reconnecting = false; return; }
  reconnecting = true;
  connected = false;
  attempt++;
  setStatus('Reconnecting…', true);
  if (attempt > 3) {
    banner('Still trying to reach the main iPad. Check this phone is on the same wifi. If Cue Pad was closed on the main iPad, tap Remote there and scan again.');
  } else {
    banner('Lost contact with the main iPad. It keeps playing. Reconnecting…');
  }
  if (!snap) showMessage('Reconnecting…', 'Finding the main iPad. You don\'t need to scan anything.');
  let l = null;
  try {
    l = await reconnectToStandby(pairing.offer, identity);
    useLink(l);
  } catch (err) {
    console.warn('Reconnect failed', err);
  }
  // Give this attempt a few seconds, then try again. Don't cut off an attempt
  // that is part-way through connecting: that could use up the standby.
  const started = performance.now();
  const check = () => {
    if (!l || l !== link) { if (!l) reconnect(); return; }
    if (l.state === 'open') return;
    const busy = l.pc && (l.pc.connectionState === 'connecting' || l.pc.connectionState === 'connected');
    if (busy && performance.now() - started < 15000) { retryTimer = setTimeout(check, 1000); return; }
    reconnect();
  };
  retryTimer = setTimeout(check, attempt > 3 ? 5000 : 3000);
}

async function pairFresh(code) {
  setStatus('Pairing…');
  showMessage('Getting ready…', 'Creating a pairing code.');
  try {
    const res = await createRemoteAnswer(code, identity);
    pairing = { from: code, offer: null };
    savePairing();
    useLink(res.link);
    showPairing(await qrSvg(res.answerText), 'You only need to do this once. After that, this remote reconnects by itself.', res.answerText);
  } catch (err) {
    console.error(err);
    setStatus('Not paired', true);
    showMessage('This pairing code has expired', 'On the main iPad, tap Remote, then scan the new code with this device\'s camera.');
  }
}

export async function startRemote() {
  document.body.classList.add('remote-mode');
  $('#startOverlay').hidden = true;
  $('#editBtn').hidden = true;
  $('#settingsBtn').hidden = true;
  $('#eqBtn').hidden = true;
  $('#remoteBtn').hidden = true;
  $('#showBtn').disabled = true;
  $('#showBtn').addEventListener('click', openShowsSheet);
  $('.app-name').textContent = 'Cue Pad Remote';
  $('#logo')?.addEventListener('error', (e) => e.target.remove());

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  try { if ('wakeLock' in navigator) await navigator.wakeLock.request('screen'); } catch {}
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    try { if ('wakeLock' in navigator) await navigator.wakeLock.request('screen'); } catch {}
    // Back from a locked screen or another app: reconnect straight away.
    if (pairing && pairing.offer && (!link || link.state !== 'open' || performance.now() - lastMsgAt > 2500)) {
      attempt = 0;
      reconnect();
    }
  });

  setupControls();
  requestAnimationFrame(frame);
  // Used by automated tests.
  window.cuepadRemote = { uploadFiles, openShowsSheet, chooseShow, get sending() { return sending; }, get link() { return link; }, get pairing() { return pairing; }, get identity() { return identity; }, reconnect: () => { attempt = 0; return reconnect(); } };

  showMessage('Getting ready…', 'Starting the remote.');
  try { identity = await remoteIdentity(); } catch { identity = null; }

  const code = location.hash.slice(PAIR_PREFIX.length);
  const saved = loadPairing();
  if (saved && saved.from === code && saved.offer) {
    // Same link as before (the page was reloaded): reconnect without codes.
    pairing = saved;
    reconnect();
  } else {
    await pairFresh(code);
  }
}

function setupControls() {
  const grid = $('#grid');
  // Fire on touch-down when the grid fits on screen; if it scrolls (phones),
  // fire on lift only when the finger didn't move, so scrolling is safe.
  let down = null;
  grid.addEventListener('pointerdown', (e) => {
    const t = e.target.closest('.tile');
    if (!t || !t.dataset.id) return;
    if (grid.scrollHeight <= grid.clientHeight + 2) {
      e.preventDefault();
      sendCmd({ t: 'toggle', id: t.dataset.id }, t);
      down = null;
    } else {
      down = { t, x: e.clientX, y: e.clientY };
    }
  });
  grid.addEventListener('pointerup', (e) => {
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 12) sendCmd({ t: 'toggle', id: down.t.dataset.id }, down.t);
    down = null;
  });
  grid.addEventListener('pointercancel', () => { down = null; });
  grid.addEventListener('contextmenu', (e) => e.preventDefault());
  $('#stopAll').addEventListener('pointerdown', (e) => { e.preventDefault(); sendCmd({ t: 'stopAll' }); });
  $('#pauseAll').addEventListener('pointerdown', (e) => { e.preventDefault(); sendCmd({ t: 'pauseAll' }); });
  $('#goBtn').addEventListener('pointerdown', (e) => { e.preventDefault(); sendCmd({ t: 'go' }, e.currentTarget); });
  $('#prevCue').addEventListener('click', () => sendCmd({ t: 'step', delta: -1 }));
  $('#skipCue').addEventListener('click', () => sendCmd({ t: 'step', delta: 1 }));
  volumeRail = createVolumeRail($('#volume'), { value: 1, onChange: (v) => sendCmd({ t: 'volume', v }) });
  $('#remoteAddBtn').addEventListener('click', () => { if (!sending) $('#filePicker').click(); });
  $('#filePicker').addEventListener('change', (e) => { const files = [...e.target.files]; e.target.value = ''; uploadFiles(files); });
  transport = createTransport($('#transport'), {
    onSeekBy: (delta) => sendCmd({ t: 'seek', delta }),
    onSeekTo: (pos) => sendCmd({ t: 'seekTo', pos }),
    onFadeToggle: (on) => sendCmd({ t: 'fadeMode', on }),
    onFromStart: () => sendCmd({ t: 'fromStart' }),
    onLoop: (on) => sendCmd({ t: 'loop', on }),
    onFadeIn: () => sendCmd({ t: 'fadeIn' }),
    onFadeOut: () => sendCmd({ t: 'fadeAll' }),
  });
  window.addEventListener('resize', () => snap && renderedKey && layout());
}
