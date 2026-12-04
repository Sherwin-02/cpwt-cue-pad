// Audio engine for Cue Pad.
//
// Instant start without holding every song in memory:
//   * When a show opens, each tile's track is decoded once and only the first
//     HEAD_SECONDS (from the tile's start point) is kept in memory as a small
//     AudioBuffer. That is what plays the instant a tile is tapped.
//   * On tap, the whole track is decoded again in the background and scheduled
//     to start exactly where the head ends (sample-accurate, same decoder, so
//     the join is seamless). The full buffer is released when the tile stops.
//
// 40 heads of 15 s stereo at 48 kHz is about 230 MB, versus roughly 3 GB if
// every track were fully decoded.
//
// Recovering from a lost output (e.g. a USB audio interface that drops out
// for a moment). iPadOS moves the sound to the built-in speakers and back,
// but Safari's AudioContext often dies on that route change (WebKit bug
// 232640): it goes suspended/"interrupted", or keeps "running" with a frozen
// clock, and never recovers. A watchdog notices within about 0.7 s and
// rebuilds the context straight away. The decoded heads are plain
// AudioBuffers, so nothing reloads, and a cue that was playing carries on
// from where it would be by now, through whatever output iPadOS has
// selected. If iPadOS refuses to start the new context without a tap, the
// screen asks for one and the tap brings the sound straight back, in time.

export const HEAD_SECONDS = 15;
// The context counts as lost when its clock has not moved for this long.
export const STALL_MS = 700;
// How long a rebuilt context may take to start before we ask for a tap.
export const START_WAIT_MS = 1500;

// Main-output EQ: a simple three-band tone control after the master volume.
//   master gain -> headroom gain -> low shelf -> mid peak -> high shelf -> speakers
// A band at 0 dB is transparent. When a band is boosted, the headroom gain
// turns the signal down by the same amount first, so a boost can't clip.
export const EQ_RANGE = 12; // dB either way
export const EQ_BANDS = [
  { id: 'low', label: 'Low', type: 'lowshelf', freq: 120, hint: 'Bass, below about 120 Hz' },
  { id: 'mid', label: 'Mid', type: 'peaking', freq: 1000, q: 0.8, hint: 'Voices and body, around 1 kHz' },
  { id: 'high', label: 'High', type: 'highshelf', freq: 8000, hint: 'Brightness, above about 8 kHz' },
];
export const EQ_FLAT = Object.freeze({ on: true, low: 0, mid: 0, high: 0 });

export function normalizeEq(eq) {
  const out = { on: !(eq && eq.on === false) };
  for (const b of EQ_BANDS) {
    const v = Number(eq && eq[b.id]);
    out[b.id] = isFinite(v) ? Math.max(-EQ_RANGE, Math.min(EQ_RANGE, Math.round(v * 2) / 2)) : 0;
  }
  return out;
}

export function eqIsFlat(eq) {
  return !eq.on || EQ_BANDS.every((b) => !eq[b.id]);
}

export class Engine extends EventTarget {
  constructor(loadBytes) {
    super();
    this.loadBytes = loadBytes; // async (trackId) => ArrayBuffer
    this.ctx = null;
    this.master = null;
    this.masterGain = 1;
    this.eq = { ...EQ_FLAT };
    this.eqNodes = null; // { pre, bands: [BiquadFilterNode] } for the current context
    this.preps = new Map(); // tileId -> { status, head, playDuration, trackDuration, sig, error }
    this.players = new Map(); // tileId -> player
    this.queue = Promise.resolve();
    this.loadGeneration = 0;
    // Output health (see the note at the top).
    this.ctxRan = false; // the current context has been running at least once
    this.starting = false; // resume() requested from a gesture, not settled yet
    this.lost = false; // was running, now suspended/interrupted or its clock froze
    this.everRan = false; // some context has run (audio was started by a tap)
    this.pendingSince = 0; // a rebuilt context is waiting to start
    this.lastResetAt = -1e9;
    this.resets = 0;
    this.lastCt = null;
    this.lastAdvance = 0;
    this.lastNudge = 0;
    this.watchdog = null;
    try {
      const md = navigator.mediaDevices;
      if (md && md.addEventListener) md.addEventListener('devicechange', () => this.onDeviceChange());
    } catch {}
  }

  ensureContext() {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC({ latencyHint: 'interactive' });
    this.ctx = ctx;
    this.ctxRan = ctx.state === 'running';
    if (this.ctxRan) this.everRan = true;
    this.lastCt = null;
    this.master = ctx.createGain();
    this.master.gain.value = this.masterGain;
    this.master.connect(this.buildEq(ctx));
    ctx.addEventListener('statechange', () => {
      if (ctx !== this.ctx) return;
      if (ctx.state === 'running') { this.ctxRan = true; this.everRan = true; this.pendingSince = 0; this.lastCt = null; }
      this.check();
      this.emit('contextstate');
    });
    if (!this.watchdog) this.watchdog = setInterval(() => this.check(), 200);
    return ctx;
  }

  // True when a tap can start sound now (or the moment a pending resume lands).
  get running() {
    return !!this.ctx && !this.lost && (this.ctx.state === 'running' || this.starting);
  }

  // Must be called from a user gesture (iOS requirement).
  async unlock() {
    if (this.needsReset()) return this.reset();
    this.ensureContext();
    return this.startContext();
  }

  // Resume the current context and push a silent sample through it, which is
  // what iOS needs to really open the output. Call from a user gesture.
  startContext() {
    const ctx = this.ctx;
    try {
      // Play through the ring/silent switch on iPhone/iPad.
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
    } catch {}
    this.starting = true;
    const settle = () => {
      if (ctx !== this.ctx || !this.starting) return;
      this.starting = false;
      this.check();
      this.emit('contextstate');
    };
    let resumed;
    try { resumed = Promise.resolve(ctx.resume()).catch(() => {}); } catch { resumed = Promise.resolve(); }
    try {
      const s = ctx.createBufferSource();
      s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      s.connect(ctx.destination);
      s.start();
    } catch {}
    this.emit('contextstate');
    // resume() can hang on iOS after an interruption; don't wait forever.
    const timeout = new Promise((r) => setTimeout(r, 1500));
    return Promise.race([resumed, timeout]).then(settle);
  }

  // Should the next gesture rebuild the audio output? Yes when it was lost
  // and the automatic rebuild could not get going without a tap.
  needsReset() {
    return !!this.ctx && this.lost;
  }

  // Called at the start of every tap/key press. Returns true if it rebuilt.
  recoverOnGesture() {
    if (!this.needsReset()) return false;
    this.reset('tap');
    return true;
  }

  // An audio device came or went (where Safari reports it): rebuild the
  // output straight away so the sound follows the new route.
  onDeviceChange() {
    if (!this.ctx || !this.everRan) return;
    clearTimeout(this.deviceTimer);
    this.deviceTimer = setTimeout(() => this.reset('device'), 250);
  }

  // Watchdog: is the context still producing audio? It's "lost" when it has
  // been running before and is now suspended/interrupted/closed, or claims to
  // run but its clock has stopped. A lost output is rebuilt at once, with
  // playing cues carrying on in time (see reset()).
  check() {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = performance.now();
    if (!this.ctxRan) {
      // A rebuilt context that iPadOS won't start without a tap.
      if (this.pendingSince && !this.lost && now - this.pendingSince > START_WAIT_MS) {
        this.lost = true;
        this.emit('contextstate');
      }
      return;
    }
    // In the background iPadOS may pause audio on purpose; deal with it
    // when the app is back on screen.
    if (document.hidden) { this.lastCt = null; return; }
    let lost = this.lost;
    if (ctx.state !== 'running') {
      if (!this.starting) lost = true;
    } else {
      const ct = ctx.currentTime;
      if (this.lastCt === null || ct > this.lastCt + 0.001) {
        this.lastCt = ct;
        this.lastAdvance = now;
        lost = false;
      } else if (now - this.lastAdvance > STALL_MS) {
        lost = true;
      }
    }
    if (lost && !this.lost) {
      // A flapping connection: at most one rebuild a second.
      if (now - this.lastResetAt < 1000) return;
      console.warn('Audio output lost:', ctx.state, 'clock', ctx.currentTime.toFixed(3));
      this.reset('lost');
      return;
    }
    if (lost !== this.lost) {
      this.lost = lost;
      this.emit('contextstate');
    }
  }

  // Wall-clock moment (performance.now() ms) at which the cue was at 0 s, so
  // a cue can carry on "in time" across a rebuild, as if it never stopped.
  // Taken from the audio clock while that clock is healthy.
  anchorFor(pl, now) {
    const ctx = this.ctx;
    if (this.ctxRan && ctx && this.lastCt !== null) {
      // Audio clock time at the last moment it was seen moving.
      const pos = this.lastCt - pl.t0;
      return this.lastAdvance - pos * 1000;
    }
    return pl.liveAnchor != null ? pl.liveAnchor : now - (ctx ? (ctx.currentTime - pl.t0) * 1000 : 0);
  }

  // Throw the audio context away and build a fresh one. Prepared heads are
  // kept. Cues that were playing carry on from where they would be by now
  // (so the sound stays in time with the stage); paused cues stay paused.
  // Works without a tap where iPadOS allows it; if the new context won't
  // start within START_WAIT_MS it's marked lost and the next tap retries.
  reset(reason = 'manual') {
    clearTimeout(this.deviceTimer);
    const old = this.ctx;
    const now = performance.now();
    this.lastResetAt = now;
    const carry = [];
    for (const pl of [...this.players.values()]) {
      if (!pl.paused && !pl.stopping) pl.liveAnchor = this.anchorFor(pl, now);
      for (const s of pl.sources) {
        s.onended = null;
        try { s.stop(); } catch {}
      }
      pl.sources = [];
      try { pl.gain.disconnect(); } catch {}
      if (pl.stopping) {
        this.players.delete(pl.tileId);
        this.emit('playback', { tileId: pl.tileId, state: 'ended' });
        continue;
      }
      if (!pl.paused) carry.push(pl);
    }
    if (old) {
      try { Promise.resolve(old.close()).catch(() => {}); } catch {}
    }
    this.ctx = null;
    this.master = null;
    this.lost = false;
    this.starting = false;
    const ctx = this.ensureContext();
    this.pendingSince = ctx.state === 'running' ? 0 : now;
    for (const pl of this.players.values()) {
      pl.gain = ctx.createGain();
      pl.gain.gain.value = 0;
      pl.gain.connect(this.master);
    }
    const ended = [];
    for (const pl of carry) {
      let pos = (now - pl.liveAnchor) / 1000;
      if (pl.loop && pl.playDuration > 0) pos %= pl.playDuration;
      if (!pl.loop && pos >= pl.playDuration - 0.05) { ended.push(pl); continue; }
      this.startFrom(pl, Math.max(0, pos), 0.03);
    }
    for (const pl of ended) {
      this.players.delete(pl.tileId);
      this.emit('playback', { tileId: pl.tileId, state: 'ended' });
    }
    // A full-track decode that was in flight on the old context is redone.
    for (const pl of this.players.values()) {
      if (pl.prep.needsTail && !pl.full) {
        pl.tailState = 'loading';
        this.attachTail(pl.tile, pl.prep, pl, pl.finalize);
      }
    }
    this.resets++;
    const started = this.startContext();
    this.emit('contextstate');
    this.emit('audioreset', { reason, carried: carry.filter((p) => !ended.includes(p)).map((p) => p.tileId) });
    return started;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  static signature(tile) {
    return `${tile.trackId}|${tile.startAt || 0}|${tile.endAt || 0}`;
  }

  // Trim points in frames: start (inclusive) and end (exclusive) of the part
  // of the track this tile plays. tile.endAt of 0 or null means the end.
  static trimFrames(tile, length, sampleRate) {
    const minFrames = Math.round(0.05 * sampleRate);
    const startAt = Math.max(0, tile.startAt || 0);
    const startFrame = Math.min(Math.floor(startAt * sampleRate), Math.max(0, length - minFrames));
    let endFrame = tile.endAt > 0 ? Math.round(tile.endAt * sampleRate) : length;
    endFrame = Math.min(length, Math.max(startFrame + minFrames, endFrame));
    return { startFrame, endFrame };
  }

  prepStatus(tileId) {
    const p = this.preps.get(tileId);
    return p ? p.status : 'none';
  }

  // Prepare (preload) every tile of a show, one track at a time to keep peak
  // memory low. Tiles already prepared with the same track/start are kept.
  loadShow(tiles) {
    const gen = ++this.loadGeneration;
    this.ensureContext();
    const wanted = new Set(tiles.map((t) => t.id));
    for (const id of [...this.preps.keys()]) {
      if (!wanted.has(id) && !this.players.has(id)) this.preps.delete(id);
    }
    for (const tile of tiles) {
      const sig = Engine.signature(tile);
      const p = this.preps.get(tile.id);
      if (p && p.sig === sig && (p.status === 'ready' || p.status === 'loading')) continue;
      this.preps.set(tile.id, { status: 'queued', sig });
    }
    this.emit('prep');
    for (const tile of tiles) {
      const sig = Engine.signature(tile);
      this.queue = this.queue.then(async () => {
        if (gen !== this.loadGeneration) {
          // A newer load superseded this one; leave it queued for that load.
          return;
        }
        const p = this.preps.get(tile.id);
        if (!p || p.sig !== sig || p.status === 'ready') return;
        p.status = 'loading';
        this.emit('prep', { tileId: tile.id });
        try {
          let full = null;
          // Retry once if the audio context was rebuilt mid-decode.
          for (let attempt = 0; !full; attempt++) {
            const ctx = this.ensureContext();
            try {
              full = await ctx.decodeAudioData(await this.loadBytes(tile.trackId));
            } catch (err) {
              if (attempt > 0 || ctx === this.ctx) throw err;
            }
          }
          const { startFrame, endFrame } = Engine.trimFrames(tile, full.length, full.sampleRate);
          const headFrames = Math.min(
            Math.round(HEAD_SECONDS * full.sampleRate),
            endFrame - startFrame
          );
          const head = this.ctx.createBuffer(full.numberOfChannels, Math.max(1, headFrames), full.sampleRate);
          for (let c = 0; c < full.numberOfChannels; c++) {
            head.copyToChannel(full.getChannelData(c).subarray(startFrame, startFrame + headFrames), c);
          }
          Object.assign(p, {
            status: 'ready',
            head,
            startFrame,
            endFrame,
            headFrames,
            sampleRate: full.sampleRate,
            trackDuration: full.duration,
            playDuration: (endFrame - startFrame) / full.sampleRate,
            needsTail: startFrame + headFrames < endFrame,
          });
        } catch (err) {
          console.error('Could not load tile', tile, err);
          Object.assign(p, { status: 'error', error: String(err && err.message || err) });
        }
        this.emit('prep', { tileId: tile.id });
      });
    }
    return this.queue;
  }

  // Overall output level (0..1 gain), applied smoothly to everything playing.
  setMasterGain(g) {
    this.masterGain = Math.max(0, Math.min(1, g));
    if (this.master) {
      const now = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(now);
      this.master.gain.setTargetAtTime(this.masterGain, now, 0.03);
    }
  }

  // Build the EQ chain into `ctx.destination`; returns the node to feed it.
  buildEq(ctx) {
    const pre = ctx.createGain();
    const bands = EQ_BANDS.map((b) => {
      const f = ctx.createBiquadFilter();
      f.type = b.type;
      f.frequency.value = b.freq;
      if (b.q) f.Q.value = b.q;
      return f;
    });
    pre.connect(bands[0]);
    for (let i = 1; i < bands.length; i++) bands[i - 1].connect(bands[i]);
    bands[bands.length - 1].connect(ctx.destination);
    this.eqNodes = { pre, bands };
    this.applyEq(true);
    return pre;
  }

  // Set the main-output EQ ({ on, low, mid, high } in dB). Applied smoothly.
  setEq(eq) {
    this.eq = normalizeEq(eq);
    this.applyEq(false);
    return this.eq;
  }

  applyEq(instant) {
    const n = this.eqNodes;
    if (!n || !this.ctx) return;
    const db = EQ_BANDS.map((b) => (this.eq.on ? this.eq[b.id] : 0));
    const headroom = Math.pow(10, -Math.max(0, ...db) / 20);
    const now = this.ctx.currentTime;
    const set = (param, v) => {
      if (instant) { param.value = v; return; }
      param.cancelScheduledValues(now);
      param.setTargetAtTime(v, now, 0.04);
    };
    n.bands.forEach((f, i) => set(f.gain, db[i]));
    set(n.pre.gain, headroom);
  }

  isPlaying(tileId) {
    const pl = this.players.get(tileId);
    return !!pl && !pl.stopping && !pl.paused;
  }

  playingIds() {
    return [...this.players.values()].filter((p) => !p.stopping && !p.paused).map((p) => p.tileId);
  }

  // Returns true if playback started.
  // fadeIn (seconds) overrides the tile's own fade-in; noFade starts at full level.
  play(tile, { noFade = false, fadeIn: fadeInOverride = null } = {}) {
    const prep = this.preps.get(tile.id);
    if (!this.ctx || !prep || prep.status !== 'ready') return false;
    if (this.players.has(tile.id)) this.stop(tile.id, 0.02);

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const t0 = now;
    const vol = tile.volume ?? 1;
    const gain = ctx.createGain();
    gain.connect(this.master);
    const fadeIn = fadeInOverride != null ? Math.max(0, fadeInOverride) : (noFade ? 0 : Math.max(0, tile.fadeIn || 0));
    if (fadeIn > 0) {
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(vol, t0 + fadeIn);
    } else {
      gain.gain.setValueAtTime(vol, t0);
    }

    const head = ctx.createBufferSource();
    head.buffer = prep.head;
    head.connect(gain);
    const loop = !!tile.loop;
    if (loop && !prep.needsTail) {
      head.loop = true;
    }
    head.start(t0);

    const player = {
      tileId: tile.id,
      tile,
      prep,
      vol,
      t0,
      gain,
      sources: [head],
      loop,
      playDuration: prep.playDuration,
      stopping: false,
      paused: false,
      pausedPos: 0,
      full: null,
      tailState: prep.needsTail ? 'loading' : 'none',
    };
    this.players.set(tile.id, player);

    const finalize = () => {
      if (this.players.get(tile.id) === player) {
        this.players.delete(tile.id);
        try { player.gain.disconnect(); } catch {}
        this.emit('playback', { tileId: tile.id, state: 'ended' });
      }
    };

    player.finalize = finalize;
    if (!prep.needsTail) {
      if (!loop) head.onended = finalize;
    } else {
      this.attachTail(tile, prep, player, finalize);
    }

    this.emit('playback', { tileId: tile.id, state: 'playing' });
    return true;
  }

  async attachTail(tile, prep, player, finalize) {
    const ctx = this.ctx;
    // A reset starts a new decode on the new context; older ones bow out.
    const token = player.tailToken = (player.tailToken || 0) + 1;
    const stale = () => player.stopping || this.players.get(tile.id) !== player || player.tailToken !== token;
    try {
      const bytes = await this.loadBytes(tile.trackId);
      if (stale()) return;
      const full = await ctx.decodeAudioData(bytes);
      if (stale()) return;
      player.full = full;
      // Paused while decoding: resume() will play from the full buffer.
      if (player.paused) { player.tailState = 'ready'; return; }
      const src = ctx.createBufferSource();
      src.buffer = full;
      src.connect(player.gain);
      // Positions in seconds use the head's rate: a rebuilt context may run
      // at a different sample rate, so frame counts don't carry over.
      const endSec = prep.endFrame / prep.sampleRate;
      if (player.loop) {
        src.loop = true;
        src.loopStart = prep.startFrame / prep.sampleRate;
        src.loopEnd = endSec;
      }
      const headLen = prep.headFrames / prep.sampleRate;
      const when = player.t0 + headLen;
      const offset = (prep.startFrame + prep.headFrames) / prep.sampleRate;
      // A looping source ignores the duration; otherwise it stops at the trim end.
      const dur = (from) => (player.loop ? undefined : Math.max(0.001, endSec - from));
      if (when > ctx.currentTime + 0.01) {
        src.start(when, offset, dur(offset));
        player.tailState = 'scheduled';
      } else {
        // Decoding took longer than the head (should not happen in practice).
        const late = ctx.currentTime - when;
        src.start(ctx.currentTime, offset + late, dur(offset + late));
        player.tailState = 'late';
        console.warn('Tail started late by', late.toFixed(3), 's');
      }
      player.sources.push(src);
      if (!player.loop) src.onended = finalize;
    } catch (err) {
      if (stale()) return;
      console.error('Tail decode failed', err);
      player.tailState = 'error';
      // Let the head finish, then end.
      if (player.sources[0]) player.sources[0].onended = finalize;
    }
  }

  isPaused(tileId) {
    const pl = this.players.get(tileId);
    return !!pl && pl.paused && !pl.stopping;
  }

  pausedIds() {
    return [...this.players.values()].filter((p) => p.paused && !p.stopping).map((p) => p.tileId);
  }

  // Pause keeps the cue's place; resume carries on from exactly there.
  pause(tileId) {
    const pl = this.players.get(tileId);
    if (!pl || pl.stopping || pl.paused) return false;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    let pos = now - pl.t0;
    if (pl.loop && pl.playDuration > 0) pos %= pl.playDuration;
    pl.pausedPos = Math.max(0, Math.min(pos, pl.playDuration));
    pl.paused = true;
    const g = pl.gain.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(0, now + 0.04);
    for (const s of pl.sources) {
      s.onended = null;
      try { s.stop(now + 0.05); } catch {}
    }
    pl.sources = [];
    this.emit('playback', { tileId, state: 'paused' });
    return true;
  }

  resume(tileId, rampIn = 0.04) {
    const pl = this.players.get(tileId);
    if (!pl || pl.stopping || !pl.paused) return false;
    pl.paused = false;
    this.startFrom(pl, pl.pausedPos, Math.max(0.02, rampIn));
    this.emit('playback', { tileId, state: 'playing' });
    return true;
  }

  // Jump to `pos` seconds into the cue (playing or paused).
  seek(tileId, pos) {
    const pl = this.players.get(tileId);
    if (!pl || pl.stopping) return false;
    let max = Math.max(0, pl.playDuration - 0.1);
    if (pl.tailState === 'error' && !pl.full) max = Math.min(max, pl.prep.headFrames / pl.prep.sampleRate - 0.1);
    pos = Math.max(0, Math.min(max, pos));
    if (pl.paused) pl.pausedPos = pos;
    else this.startFrom(pl, pos, 0.02);
    this.emit('playback', { tileId, state: pl.paused ? 'paused' : 'playing' });
    return true;
  }

  // The cue the transport controls act on: the most recently started one
  // that is still playing or paused.
  focusId() {
    let id = null;
    for (const p of this.players.values()) if (!p.stopping) id = p.tileId;
    return id;
  }

  // Turn looping on or off for a cue that is already playing (the Loop
  // button). The audio is handed over to a new source at the same sample a
  // few milliseconds ahead, so the change is seamless. Loops respect the
  // tile's trim points.
  setLoop(tileId, on) {
    const pl = this.players.get(tileId);
    if (!pl || pl.stopping || !this.ctx) return false;
    on = !!on;
    if (pl.loop === on) return true;
    if (pl.paused) { pl.loop = on; this.emit('playback', { tileId, state: 'paused' }); return true; }
    const at = this.ctx.currentTime + 0.03;
    let pos = at - pl.t0;
    if (pl.loop && pl.playDuration > 0) pos %= pl.playDuration;
    pl.loop = on;
    const headLen = pl.prep.headFrames / pl.prep.sampleRate;
    // Past the in-memory head with the full track still decoding: the tail
    // reads pl.loop when it is scheduled, so there is nothing to swap yet.
    if (pos < pl.playDuration - 0.005 && (pl.full || !pl.prep.needsTail || pos < headLen - 0.05)) {
      this.startFrom(pl, pos, 0, at);
    }
    this.emit('playback', { tileId, state: 'playing' });
    return true;
  }

  // (Re)start a player's audio from `pos` seconds into the cue. With `at`,
  // the old audio is swapped for the new at exactly that time with no dip.
  startFrom(pl, pos, rampIn = 0.02, at = null) {
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const { prep } = pl;
    const g = pl.gain.gain;
    const t = at ?? now + 0.012;
    if (at == null) {
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(0, now + 0.01);
    }
    for (const s of pl.sources) {
      s.onended = null;
      try { s.stop(t); } catch {}
    }
    pl.sources = [];
    pl.t0 = t - pos;
    if (at == null) {
      g.setValueAtTime(0, t);
      g.linearRampToValueAtTime(pl.vol, t + rampIn);
    }
    const headLen = prep.headFrames / prep.sampleRate;
    let src = null;
    if (pl.full) {
      const startSec = prep.startFrame / prep.sampleRate;
      const endSec = prep.endFrame / prep.sampleRate;
      src = ctx.createBufferSource();
      src.buffer = pl.full;
      if (pl.loop) { src.loop = true; src.loopStart = startSec; src.loopEnd = endSec; }
      src.connect(pl.gain);
      if (pl.loop) src.start(t, startSec + pos);
      else src.start(t, startSec + pos, Math.max(0.001, endSec - startSec - pos));
      if (!pl.loop) src.onended = pl.finalize;
      pl.tailState = 'scheduled';
    } else if (!prep.needsTail || pos < headLen - 0.05) {
      src = ctx.createBufferSource();
      src.buffer = prep.head;
      if (pl.loop && !prep.needsTail) src.loop = true;
      src.connect(pl.gain);
      src.start(t, Math.min(pos, Math.max(0, prep.head.duration - 0.01)));
      if (!pl.loop && (!prep.needsTail || pl.tailState === 'error')) src.onended = pl.finalize;
      // A tail decode still in flight schedules itself from the new t0.
    }
    // Otherwise the jump is past the in-memory head and the full track is
    // still decoding: it starts at the right place the moment it's ready.
    if (src) pl.sources = [src];
  }

  stop(tileId, fadeSeconds = 0) {
    const pl = this.players.get(tileId);
    if (!pl) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const fade = Math.max(0.015, fadeSeconds || 0); // tiny ramp avoids clicks
    pl.stopping = true;
    const g = pl.gain.gain;
    const current = g.value;
    g.cancelScheduledValues(now);
    g.setValueAtTime(current, now);
    g.linearRampToValueAtTime(0, now + fade);
    for (const s of pl.sources) {
      s.onended = null;
      try { s.stop(now + fade + 0.02); } catch {}
    }
    pl.stopAt = now + fade;
    this.emit('playback', { tileId, state: 'stopping' });
    setTimeout(() => {
      if (this.players.get(tileId) === pl) {
        this.players.delete(tileId);
        try { pl.gain.disconnect(); } catch {}
        pl.sources.length = 0;
        this.emit('playback', { tileId, state: 'ended' });
      }
    }, (fade + 0.1) * 1000);
  }

  stopAll(fadeSeconds = 0) {
    for (const id of [...this.players.keys()]) this.stop(id, fadeSeconds);
  }

  // Seconds since the tile started (wrapped for loops), or null.
  position(tileId) {
    const pl = this.players.get(tileId);
    if (!pl || !this.ctx) return null;
    if (pl.paused) return { pos: pl.pausedPos, duration: pl.playDuration, loop: pl.loop, stopping: pl.stopping, paused: true };
    let pos = this.ctx.currentTime - pl.t0;
    if (pl.loop && pl.playDuration > 0) pos = pos % pl.playDuration;
    return { pos: Math.max(0, pos), duration: pl.playDuration, loop: pl.loop, stopping: pl.stopping, paused: false };
  }
}
