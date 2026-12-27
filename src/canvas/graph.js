// Pure graph helpers for the infinite canvas editor (no React, no DOM): unit-tested with node:test.
import { currentOutput } from '../util.js';

export const GEN_KEYS = ['outputs', 'current', 'status', 'progress', 'statusText', 'error', 'jobId', 'modelLabel'];
export const busyStatus = (s) => s === 'queued' || s === 'running';
export const isGenerator = (n) => !!n && ['image', 'video', 'text', 'audio'].includes(n.type);

// 'missing' is checked again at each load (a server restart must not mark files deleted forever).
export const cleanData = (d) => (d?.outputs?.some((o) => o.missing) ? { ...d, outputs: d.outputs.map(({ missing, ...o }) => o) } : d);

export function cleanNode(n) {
  const o = { id: n.id, type: n.type, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) }, data: cleanData(n.data) };
  if (n.width) o.width = Math.round(n.width);
  if (n.height) o.height = Math.round(n.height);
  if (n.parentId) { o.parentId = n.parentId; if (n.extent) o.extent = n.extent; }
  if (n.zIndex !== undefined) o.zIndex = n.zIndex;
  if (n.style) o.style = n.style;
  return o;
}

// The role of a reference (identité, caméra, voix…) lives on its link; nothing else of the edge data is saved.
export const cleanEdge = (e) => ({
  id: e.id, source: e.source, target: e.target, type: 'flow',
  ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}),
  ...(e.targetHandle ? { targetHandle: e.targetHandle } : {}),
  ...(e.data?.role && e.data.role !== 'auto' ? { data: { role: e.data.role, kind: e.data.kind } } : {}),
});

// React Flow needs parent (group) nodes before their children.
export const parentsFirst = (ns) => [...ns.filter((n) => n.type === 'group'), ...ns.filter((n) => n.type !== 'group')];

// Undo/redo must never lose a generation result: the job state comes from the current node, and every
// output that arrived after the snapshot was taken (stamped addedAt) is kept on top of the snapshot's outputs.
export function mergeGen(snapNode, cur, at = 0) {
  if (!cur) return { ...snapNode, selected: false };
  const data = { ...snapNode.data };
  for (const k of GEN_KEYS) if (k !== 'outputs' && k !== 'current' && k in cur.data) data[k] = cur.data[k];
  const have = new Set((data.outputs || []).map((o) => o.id));
  const newer = (cur.data.outputs || []).filter((o) => !have.has(o.id) && (o.addedAt || 0) > at);
  if (newer.length) { data.outputs = [...(data.outputs || []), ...newer]; data.current = data.outputs.length - 1; }
  if (cur.type === 'text' && (cur.data.jobId !== snapNode.data.jobId || (cur.data.textAt || 0) > at)) { data.text = cur.data.text; data.versions = cur.data.versions; data.textAt = cur.data.textAt; }
  // Keep React Flow's measured size: the DOM node is reused, so it will not be re-measured, and an
  // unmeasured node hides its edges.
  return { ...snapNode, data, selected: cur.selected, ...(cur.measured ? { measured: cur.measured } : {}) };
}

export function coverOf(nodes) {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const o = currentOutput(nodes[i]);
    if (nodes[i].type === 'image' && o && !o.missing) return o.id;
  }
  return null;
}

export const sameGraph = (a, b) => !!a && !!b && JSON.stringify([a.nodes, a.edges]) === JSON.stringify([b.nodes, b.edges]);

// First free spot near (x, y) for a w×h box among occupied `rects`, searching downwards (or rightwards).
export function findFreeSpot(rects, x, y, w = 340, h = 280, dir = 'down') {
  const hit = (px, py) => rects.some((r) => px < r.x + r.w + 40 && px + w + 40 > r.x && py < r.y + r.h + 40 && py + h + 40 > r.y);
  for (let i = 0; i < 60; i++) {
    const px = dir === 'right' ? x + i * 80 : x;
    const py = dir === 'down' ? y + i * 70 : y;
    if (!hit(px, py)) return { x: px, y: py };
  }
  return { x, y };
}

export function selectionWithChildrenFrom(nodes) {
  const ids = new Set(nodes.filter((n) => n.selected).map((n) => n.id));
  for (const n of nodes) if (n.parentId && ids.has(n.parentId)) ids.add(n.id);
  return nodes.filter((n) => ids.has(n.id));
}

export function copyGraphData(nodes, edges) {
  const sel = selectionWithChildrenFrom(nodes);
  if (!sel.length) return null;
  const ids = new Set(sel.map((n) => n.id));
  return {
    fkmCanvas: 1,
    nodes: sel.map(cleanNode),
    edges: edges.filter((e) => ids.has(e.source) && ids.has(e.target)).map(cleanEdge),
    incoming: edges.filter((e) => !ids.has(e.source) && ids.has(e.target)).map(cleanEdge),
  };
}
