// Unit tests for pure canvas graph helpers (src/canvas/graph.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanNode, cleanEdge, parentsFirst, mergeGen, coverOf, sameGraph, findFreeSpot, copyGraphData } from '../src/canvas/graph.js';

test('cleanNode strips missing flags, rounds coordinates, preserves group fields', () => {
  const n = cleanNode({
    id: 'img_1', type: 'image', position: { x: 10.6, y: -4.2 }, width: 320.4, height: 240.9,
    parentId: 'grp_1', extent: 'parent', selected: true, measured: { width: 320, height: 240 },
    data: { title: 'A', outputs: [{ id: 'as_1', missing: true }, { id: 'as_2' }] },
  });
  assert.deepEqual(n.position, { x: 11, y: -4 });
  assert.equal(n.width, 320); assert.equal(n.height, 241);
  assert.equal(n.parentId, 'grp_1'); assert.equal(n.extent, 'parent');
  assert.equal('selected' in n, false); assert.equal('measured' in n, false);
  assert.equal('missing' in n.data.outputs[0], false);
});

test('cleanEdge keeps only non-auto role metadata and handles', () => {
  assert.deepEqual(cleanEdge({ id: 'e1', source: 'a', target: 'b', data: { role: 'auto', kind: 'image', active: true } }), { id: 'e1', source: 'a', target: 'b', type: 'flow' });
  assert.deepEqual(cleanEdge({ id: 'e2', source: 'a', target: 'b', sourceHandle: 's', data: { role: 'first_frame', kind: 'image', active: true } }), { id: 'e2', source: 'a', target: 'b', type: 'flow', sourceHandle: 's', data: { role: 'first_frame', kind: 'image' } });
});

test('parentsFirst puts group nodes before children', () => {
  const sorted = parentsFirst([{ id: 'c1', type: 'image' }, { id: 'g1', type: 'group' }, { id: 'c2', type: 'video' }]);
  assert.deepEqual(sorted.map((n) => n.id), ['g1', 'c1', 'c2']);
});

test('mergeGen keeps newer outputs, job state, text updates, and measured size across undo', () => {
  const snap = { id: 'n1', type: 'image', position: { x: 0, y: 0 }, data: { title: 'Old', status: 'queued', outputs: [{ id: 'as_1', addedAt: 100 }], current: 0 } };
  const cur = { id: 'n1', type: 'image', selected: true, measured: { width: 300, height: 200 }, data: { title: 'New', status: 'done', progress: 100, outputs: [{ id: 'as_1', addedAt: 100 }, { id: 'as_2', addedAt: 500 }], current: 1 } };
  const merged = mergeGen(snap, cur, 200);
  assert.equal(merged.data.title, 'Old');
  assert.equal(merged.data.status, 'done');
  assert.deepEqual(merged.data.outputs.map((o) => o.id), ['as_1', 'as_2']);
  assert.equal(merged.data.current, 1);
  assert.equal(merged.selected, true);
  assert.deepEqual(merged.measured, { width: 300, height: 200 });

  const tSnap = { id: 't1', type: 'text', data: { jobId: 'j1', text: 'v1', versions: [], textAt: 10 } };
  const tCur = { id: 't1', type: 'text', selected: false, data: { jobId: 'j2', text: 'v2', versions: ['v1'], textAt: 50 } };
  const tMerged = mergeGen(tSnap, tCur, 20);
  assert.equal(tMerged.data.text, 'v2');
  assert.deepEqual(tMerged.data.versions, ['v1']);
});

test('coverOf picks latest visible image output and skips missing ones', () => {
  const nodes = [
    { type: 'image', data: { outputs: [{ id: 'as_old' }], current: 0 } },
    { type: 'video', data: { outputs: [{ id: 'as_vid' }], current: 0 } },
    { type: 'image', data: { outputs: [{ id: 'as_gone', missing: true }], current: 0 } },
  ];
  assert.equal(coverOf(nodes), 'as_old');
  assert.equal(coverOf([]), null);
});

test('sameGraph compares nodes and edges structurally', () => {
  const a = { nodes: [{ id: '1' }], edges: [{ id: 'e' }] };
  assert.equal(sameGraph(a, { nodes: [{ id: '1' }], edges: [{ id: 'e' }] }), true);
  assert.equal(sameGraph(a, { nodes: [{ id: '2' }], edges: [{ id: 'e' }] }), false);
  assert.equal(sameGraph(null, a), false);
});

test('findFreeSpot avoids overlapping rects both downwards and rightwards', () => {
  const rects = [{ x: 0, y: 0, w: 300, h: 200 }];
  const down = findFreeSpot(rects, 0, 0, 300, 200, 'down');
  assert.equal(down.x, 0); assert.ok(down.y >= 240);
  const right = findFreeSpot(rects, 0, 0, 300, 200, 'right');
  assert.equal(right.y, 0); assert.ok(right.x >= 340);
});

test('copyGraphData includes group children and distinguishes internal vs incoming edges', () => {
  const nodes = [
    { id: 'ext', type: 'text', position: { x: 0, y: 0 }, data: {} },
    { id: 'g', type: 'group', position: { x: 10, y: 10 }, selected: true, data: {} },
    { id: 'c', type: 'image', position: { x: 20, y: 20 }, parentId: 'g', data: {} },
    { id: 'd', type: 'video', position: { x: 30, y: 30 }, selected: true, data: {} },
  ];
  const edges = [
    { id: 'e_in', source: 'ext', target: 'c' },
    { id: 'e_mid', source: 'c', target: 'd', data: { role: 'first_frame', kind: 'image' } },
  ];
  const d = copyGraphData(nodes, edges);
  assert.equal(d.fkmCanvas, 1);
  assert.deepEqual(d.nodes.map((n) => n.id), ['g', 'c', 'd']);
  assert.deepEqual(d.edges.map((e) => e.id), ['e_mid']);
  assert.deepEqual(d.incoming.map((e) => e.id), ['e_in']);
  assert.equal(copyGraphData([{ id: 'x', type: 'image', position: { x: 0, y: 0 }, data: {} }], []), null);
});
