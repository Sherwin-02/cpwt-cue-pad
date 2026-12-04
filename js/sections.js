// Sections: named dividers that group a show's cues, e.g. one per event.
//
// show.sections is the ordered list [{ id, name }]. Each tile may carry
// tile.section (a section id). Tiles with no section (or one that no longer
// exists) sit in a group before the first section, with no heading.
// show.tiles always stays in display order, grouped by section, so GO, cue
// numbers and the remote keep using it exactly as before.

export function sectionsOf(show) {
  if (!show) return [];
  if (!Array.isArray(show.sections)) show.sections = [];
  return show.sections;
}

// Puts show.tiles into section order (stable within each section) and clears
// references to sections that are gone.
export function normalize(show) {
  const sections = sectionsOf(show);
  const rank = new Map(sections.map((s, i) => [s.id, i]));
  for (const t of show.tiles) if (t.section != null && !rank.has(t.section)) delete t.section;
  const keyed = show.tiles.map((t, i) => [rank.has(t.section) ? rank.get(t.section) : -1, i, t]);
  keyed.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  show.tiles = keyed.map((k) => k[2]);
  return show;
}

// [{ section: {id,name} | null, tiles: [{ tile, index }] }] in display order.
// The no-section group is only listed when it has cues, or when there are no
// sections at all. Empty sections are listed (they show their heading).
export function groupsOf(show) {
  const sections = sectionsOf(show);
  const tiles = show ? show.tiles : [];
  const byId = new Map(sections.map((s) => [s.id, { section: s, tiles: [] }]));
  const loose = { section: null, tiles: [] };
  tiles.forEach((tile, index) => (byId.get(tile.section) || loose).tiles.push({ tile, index }));
  const out = [];
  if (loose.tiles.length || !sections.length) out.push(loose);
  for (const s of sections) out.push(byId.get(s.id));
  return out;
}

// The section new cues go into: the last one, if there are any.
export function lastSectionId(show) {
  const sections = sectionsOf(show);
  return sections.length ? sections[sections.length - 1].id : undefined;
}

// Moves tile `id` so it sits before tile `beforeId` (or at the end of
// `sectionId` when beforeId is null). Returns true if anything changed.
export function moveTileTo(show, id, { beforeId = null, sectionId = undefined } = {}) {
  const tiles = show.tiles;
  const from = tiles.findIndex((t) => t.id === id);
  if (from < 0 || id === beforeId) return false;
  const tile = tiles[from];
  const oldOrder = tiles.map((t) => `${t.id}:${t.section ?? ''}`).join(',');
  tiles.splice(from, 1);
  if (beforeId) {
    const at = tiles.findIndex((t) => t.id === beforeId);
    if (at < 0) { tiles.splice(from, 0, tile); return false; }
    if (tiles[at].section == null) delete tile.section; else tile.section = tiles[at].section;
    tiles.splice(at, 0, tile);
  } else {
    if (sectionId == null) delete tile.section; else tile.section = sectionId;
    // After the last cue of that section (normalize keeps sections in order).
    let at = -1;
    tiles.forEach((t, i) => { if ((t.section ?? null) === (sectionId ?? null)) at = i; });
    tiles.splice(at < 0 ? tiles.length : at + 1, 0, tile);
  }
  normalize(show);
  return show.tiles.map((t) => `${t.id}:${t.section ?? ''}`).join(',') !== oldOrder;
}
