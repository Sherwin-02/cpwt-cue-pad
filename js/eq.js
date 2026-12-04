// The EQ sheet: a basic three-band tone control (Low / Mid / High) for the
// main output, with an on/off switch to compare and a Reset to flat. Changes
// are heard immediately; the caller saves them.
import { EQ_BANDS, EQ_RANGE, EQ_FLAT, normalizeEq } from './engine.js';

const fmt = (v) => (v === 0 ? '0 dB' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1).replace(/\.0$/, '')} dB`);

export function createEqPanel(initial, onChange) {
  let eq = normalizeEq(initial);
  const root = document.createElement('div');
  root.className = 'eq';

  const onRow = document.createElement('label');
  onRow.className = 'check eq-on';
  const onBox = document.createElement('input');
  onBox.type = 'checkbox';
  onBox.id = 'eqOn';
  onRow.append(onBox, document.createTextNode('EQ on'));
  const onHint = document.createElement('small');
  onHint.className = 'eq-on-hint';
  onHint.textContent = 'Turn off to hear the difference. Your settings are kept.';
  onRow.append(onHint);

  const bands = document.createElement('div');
  bands.className = 'eq-bands';
  const rows = EQ_BANDS.map((b) => {
    const row = document.createElement('div');
    row.className = 'eq-band';
    row.dataset.band = b.id;
    const name = document.createElement('div');
    name.className = 'eq-name';
    name.innerHTML = `<b></b><small></small>`;
    name.querySelector('b').textContent = b.label;
    name.querySelector('small').textContent = b.hint;
    const slider = document.createElement('div');
    slider.className = 'eq-slider';
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(-EQ_RANGE);
    input.max = String(EQ_RANGE);
    input.step = '0.5';
    input.setAttribute('aria-label', `${b.label} (${b.hint})`);
    input.addEventListener('input', () => update({ [b.id]: Number(input.value) }));
    const ticks = document.createElement('div');
    ticks.className = 'eq-ticks';
    ticks.innerHTML = `<span>−${EQ_RANGE}</span><span>0</span><span>+${EQ_RANGE}</span>`;
    slider.append(input, ticks);
    const value = document.createElement('button');
    value.type = 'button';
    value.className = 'btn eq-value';
    value.title = `Set ${b.label} back to 0 dB`;
    value.addEventListener('click', () => update({ [b.id]: 0 }));
    row.append(name, slider, value);
    bands.append(row);
    return { b, input, value, row };
  });

  const resetRow = document.createElement('div');
  resetRow.className = 'btn-row';
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'btn';
  reset.id = 'eqReset';
  reset.textContent = 'Reset to flat';
  reset.addEventListener('click', () => update({ ...EQ_FLAT }));
  resetRow.append(reset);

  const note = document.createElement('div');
  note.className = 'muted';
  note.textContent = 'Affects everything this iPad plays, straight away. Tap a dB value to set that band back to 0. Boosting a band lowers the overall level by the same amount so loud tracks don\'t distort; cutting is often cleaner than boosting.';

  onBox.addEventListener('change', () => update({ on: onBox.checked }));

  function paint() {
    onBox.checked = eq.on;
    root.classList.toggle('off', !eq.on);
    for (const { b, input, value } of rows) {
      input.value = String(eq[b.id]);
      const pct = ((eq[b.id] + EQ_RANGE) / (2 * EQ_RANGE)) * 100;
      input.style.setProperty('--pct', `${pct}%`);
      value.textContent = fmt(eq[b.id]);
      value.classList.toggle('zero', eq[b.id] === 0);
    }
    reset.disabled = eq.on && EQ_BANDS.every((b) => eq[b.id] === 0);
  }

  function update(patch) {
    eq = normalizeEq({ ...eq, ...patch });
    paint();
    onChange(eq);
  }

  root.append(onRow, bands, resetRow, document.createElement('div'), note);
  root.children[3].className = 'divider';
  paint();
  return root;
}
