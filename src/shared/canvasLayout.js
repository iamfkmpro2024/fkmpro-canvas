// Automatic canvas organisation (pure functions, shared with the tests).
// Loose top-level nodes are gathered by type into tidy columns: notes/texts, images, videos, audio, then
// existing groups (kept intact, their children keep their relative positions). Each column wraps into
// several rows when it holds many nodes. Links and node contents are never changed. Nodes keep their
// reading order (top-to-bottom, left-to-right).

export const LAYOUT_GAP_X = 56;
export const LAYOUT_GAP_Y = 56;
export const LAYOUT_SECTION_GAP = 140;

export const LAYOUT_SECTIONS = [
  { id: 'text', label: 'Textes', one: 'texte', many: 'textes', types: ['text'] },
  { id: 'image', label: 'Images', one: 'image', many: 'images', types: ['image'] },
  { id: 'video', label: 'Vidéos', one: 'vidéo', many: 'vidéos', types: ['video'] },
  { id: 'audio', label: 'Audios', one: 'audio', many: 'audios', types: ['audio'] },
  { id: 'group', label: 'Groupes', one: 'groupe', many: 'groupes', types: ['group'] },
  { id: 'other', label: 'Autres', one: 'nœud', many: 'nœuds', types: [] },
];

const visualOrder = (a, b) => {
  const pa = a.position || { x: 0, y: 0 };
  const pb = b.position || { x: 0, y: 0 };
  return pa.y - pb.y || pa.x - pb.x || String(a.id).localeCompare(String(b.id));
};

/**
 * Compute new top-level node positions grouped by type.
 * @param {Array} nodes React Flow nodes (group children included; they are left in place).
 * @param {(node) => ({w:number,h:number})} sizeOf measured size of a node.
 * @returns {{ positions: Record<string,{x:number,y:number}>, sections: Array, changed: boolean, width: number, height: number }}
 */
export function organizeCanvasLayout(nodes, sizeOf, opts = {}) {
  const gapX = opts.gapX ?? LAYOUT_GAP_X;
  const gapY = opts.gapY ?? LAYOUT_GAP_Y;
  const sectionGap = opts.sectionGap ?? LAYOUT_SECTION_GAP;
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : [];
  const idSet = new Set(list.map((n) => n.id));
  // A node with an existing parent is a group child: it moves with its group and keeps its relative place.
  const top = list.filter((n) => !n.parentId || !idSet.has(n.parentId));

  const buckets = new Map(LAYOUT_SECTIONS.map((s) => [s.id, []]));
  const typeToBucket = new Map();
  for (const s of LAYOUT_SECTIONS) for (const t of s.types) typeToBucket.set(t, s.id);
  for (const n of top) {
    const bucket = typeToBucket.get(n.type) || 'other';
    buckets.get(bucket).push(n);
  }

  const positions = {};
  const sections = [];
  let cursorX = 0;
  let maxH = 0;

  for (const meta of LAYOUT_SECTIONS) {
    const items = buckets.get(meta.id).slice().sort(visualOrder);
    if (!items.length) continue;
    const entries = items.map((n) => {
      const raw = typeof sizeOf === 'function' ? sizeOf(n) : null;
      const w = Math.max(40, Number(raw?.w) || Number(n.width) || 320);
      const h = Math.max(40, Number(raw?.h) || Number(n.height) || 240);
      return { n, w, h };
    });
    // Pick the number of columns whose block is closest to a readable ~1.3:1 aspect ratio.
    let grid = null;
    for (let cols = 1; cols <= entries.length; cols++) {
      const rows = [];
      for (let i = 0; i < entries.length; i += cols) rows.push(entries.slice(i, i + cols));
      let w = 0;
      let h = 0;
      rows.forEach((row, ri) => {
        const rw = row.reduce((sum, e) => sum + e.w, 0) + gapX * (row.length - 1);
        const rh = Math.max(...row.map((e) => e.h));
        w = Math.max(w, rw);
        h += rh + (ri ? gapY : 0);
      });
      const score = Math.abs(Math.log((w / h) / 1.3));
      if (!grid || score < grid.score) grid = { cols, rows, w, h, score };
    }
    let y = 0;
    for (const row of grid.rows) {
      let x = 0;
      let rh = 0;
      for (const e of row) {
        positions[e.n.id] = { x: Math.round(cursorX + x), y: Math.round(y) };
        x += e.w + gapX;
        rh = Math.max(rh, e.h);
      }
      y += rh + gapY;
    }
    maxH = Math.max(maxH, grid.h);
    sections.push({ id: meta.id, label: meta.label, one: meta.one, many: meta.many, count: entries.length, width: Math.round(grid.w), height: Math.round(grid.h), cols: grid.cols });
    cursorX += grid.w + sectionGap;
  }

  const changed = top.some((n) => {
    const p = positions[n.id];
    if (!p) return false;
    const cur = n.position || { x: 0, y: 0 };
    return Math.abs((Number(cur.x) || 0) - p.x) > 0.5 || Math.abs((Number(cur.y) || 0) - p.y) > 0.5;
  });

  return {
    positions,
    sections,
    changed,
    width: Math.round(Math.max(0, cursorX - sectionGap)),
    height: Math.round(maxH),
  };
}
