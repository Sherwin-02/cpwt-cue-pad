import { ICONS } from './icons.js';

// Shared layout helpers: square tile grid, the Pause button, and the
// landscape guard for the main iPad.


// Lays out `count` square tiles. Picks the largest square size that fits every
// tile on screen without scrolling; if even minSide doesn't fit, it fills the
// width and lets the grid scroll. When several column counts give the same
// size (tiles capped at maxSide), it takes the most columns, so tiles run
// left to right across the screen before wrapping. Returns { fits, side, cols }.
// `count` is a number, or an array of group sizes when the grid has section
// headings: each group starts on a new row. `fixedH` / `fixedRows` are the
// total height and number of the full-width rows between them (headings).
export function squareGrid(grid, count, { minSide = 96, maxSide = 200, fixedH = 0, fixedRows = 0 } = {}) {
  const groups = Array.isArray(count) ? count : [count];
  const total = groups.reduce((a, b) => a + b, 0);
  const rect = grid.getBoundingClientRect();
  // Read the real padding and gap, which are smaller on phones.
  const cs = getComputedStyle(grid);
  const px = (v) => parseFloat(v) || 0;
  const GAP = px(cs.rowGap) || 10;
  const w = rect.width - px(cs.paddingLeft) - px(cs.paddingRight);
  const h = rect.height - px(cs.paddingTop) - px(cs.paddingBottom) - fixedH - GAP * fixedRows;
  const maxCols = Math.max(...groups, 1);
  let best = null;
  if (total > 0 && w > 0 && h > 0) {
    for (let cols = 1; cols <= Math.min(14, maxCols); cols++) {
      const rows = groups.reduce((a, n) => a + Math.ceil(n / cols), 0);
      const side = Math.floor(Math.min((w - GAP * (cols - 1)) / cols, (h - GAP * (rows - 1)) / rows, maxSide));
      if (side < minSide) continue;
      if (!best || side >= best.side) best = { cols, side, fits: true };
    }
  }
  if (!best) {
    const cols = Math.max(1, Math.floor((w + GAP) / (minSide + GAP)));
    const side = Math.min(maxSide, (w - GAP * (cols - 1)) / cols);
    best = { cols, side: Math.max(60, side), fits: total === 0 };
  }
  const side = Math.floor(best.side);
  grid.style.setProperty('--cols', best.cols);
  grid.style.setProperty('--tile', `${side}px`);
  grid.style.setProperty('--row-h', `${side}px`);
  const size = Math.max(13, Math.min(20, side * 0.12));
  grid.style.setProperty('--label-size', `${size.toFixed(1)}px`);
  const lines = Math.floor((side - 58) / (size * 1.15));
  grid.style.setProperty('--label-lines', Math.max(1, Math.min(4, lines)));
  return { ...best, side };
}

// state: 'pause' (something is playing), 'resume' (only paused cues), 'idle'.
export function renderPauseBtn(btn, state) {
  if (!btn || btn.dataset.state === state) return;
  btn.dataset.state = state;
  btn.innerHTML = state === 'resume' ? ICONS.play : ICONS.pause;
  btn.title = state === 'resume' ? 'Resume' : 'Pause';
  btn.disabled = state === 'idle';
  btn.classList.toggle('resume', state === 'resume');
  btn.setAttribute('aria-label', state === 'resume' ? 'Resume paused cues' : 'Pause what is playing');
}

// The main iPad is laid out for landscape. On a tablet held upright, show a
// "turn sideways" screen that still offers Stop all, so audio can always be
// silenced whatever the orientation.
export function setupOrientationGuard({ onStopAll }) {
  const overlay = document.getElementById('rotateOverlay');
  if (!overlay) return;
  overlay.querySelector('.rotate-stop').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    onStopAll();
  });
  const check = () => {
    const tablet = Math.min(screen.width, screen.height) >= 600;
    const portrait = window.innerHeight > window.innerWidth;
    overlay.hidden = !(tablet && portrait);
  };
  window.addEventListener('resize', check);
  window.addEventListener('orientationchange', check);
  check();
  try {
    // Locks where the platform allows it (installed apps on some devices).
    if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});
  } catch {}
}
