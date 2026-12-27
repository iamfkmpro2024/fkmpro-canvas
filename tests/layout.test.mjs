// Auto-organisation du canevas : regroupement par type, ordre de lecture, groupes conservés, undo-ready.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { organizeCanvasLayout } from '../src/shared/canvasLayout.js';

const sizes = {
  text: { w: 340, h: 220 },
  image: { w: 360, h: 340 },
  video: { w: 380, h: 300 },
  audio: { w: 320, h: 160 },
  group: { w: 760, h: 480 },
};
const sizeOf = (n) => sizes[n.type] || { w: 320, h: 240 };
const node = (id, type, x, y, extra = {}) => ({ id, type, position: { x, y }, ...extra });

test('regroupe les nœuds par type en colonnes textes → images → vidéos → audios → groupes', () => {
  const nodes = [
    node('i1', 'image', 500, 0),
    node('t1', 'text', 0, 200),
    node('v1', 'video', 900, 100),
    node('a1', 'audio', 1100, 300),
    node('i2', 'image', 700, 500),
    node('t2', 'text', 100, 600),
    node('v2', 'video', 1200, 700),
  ];
  const r = organizeCanvasLayout(nodes, sizeOf);
  assert.equal(r.changed, true);
  assert.deepEqual(r.sections.map((s) => [s.id, s.count]), [['text', 2], ['image', 2], ['video', 2], ['audio', 1]]);
  // Toutes les positions sont définies pour les nœuds de premier niveau
  for (const n of nodes) assert.ok(r.positions[n.id], `position manquante pour ${n.id}`);
  // Les colonnes sont ordonnées horizontalement : textes à gauche des images, etc.
  const right = (ids) => Math.max(...ids.map((id) => r.positions[id].x + sizeOf(nodes.find((n) => n.id === id)).w));
  const left = (ids) => Math.min(...ids.map((id) => r.positions[id].x));
  assert.ok(right(['t1', 't2']) < left(['i1', 'i2']), 'les textes doivent être à gauche des images');
  assert.ok(right(['i1', 'i2']) < left(['v1', 'v2']), 'les images doivent être à gauche des vidéos');
  assert.ok(right(['v1', 'v2']) < left(['a1']), 'les vidéos doivent être à gauche des audios');
  // Ordre de lecture conservé à l'intérieur d'un type : i1 (y=0) avant i2 (y=500), sur une rangée ou en colonne
  assert.ok(r.positions.i1.y < r.positions.i2.y || (r.positions.i1.y === r.positions.i2.y && r.positions.i1.x < r.positions.i2.x));
  // Aucun chevauchement entre les rectangles calculés
  const boxes = nodes.map((n) => ({ id: n.id, ...r.positions[n.id], ...sizeOf(n) }));
  for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
    const A = boxes[a], B = boxes[b];
    const overlap = A.x < B.x + B.w && A.x + A.w > B.x && A.y < B.y + B.h && A.y + A.h > B.y;
    assert.equal(overlap, false, `chevauchement ${A.id}/${B.id}`);
  }
  assert.equal(r.width > 0, true);
  assert.equal(r.height > 0, true);
});

test('conserve les groupes existants et ne déplace pas leurs enfants', () => {
  const nodes = [
    node('g1', 'group', 800, 800, { width: 760, height: 480 }),
    node('child1', 'image', 40, 70, { parentId: 'g1', width: 360 }),
    node('child2', 'video', 430, 70, { parentId: 'g1', width: 380 }),
    node('img', 'image', 20, 10),
    node('txt', 'text', 20, 400),
  ];
  const r = organizeCanvasLayout(nodes, sizeOf);
  assert.equal(r.positions.g1 !== undefined, true);
  assert.equal(r.positions.child1, undefined);
  assert.equal(r.positions.child2, undefined);
  assert.equal(r.sections.find((s) => s.id === 'group')?.count, 1);
  assert.equal(r.sections.find((s) => s.id === 'image')?.count, 1);
  const g = nodes[0], groupPos = r.positions.g1, imgPos = r.positions.img;
  assert.ok(groupPos.x >= imgPos.x + sizes.image.w, 'le groupe doit être rangé à droite des images');
  void g;
  // Les enfants n'ont pas été modifiés dans le résultat (seuls les nœuds de premier niveau sont listés)
  assert.deepEqual(nodes[1].position, { x: 40, y: 70 });
  assert.deepEqual(nodes[2].position, { x: 430, y: 70 });
});

test('détecte un canevas déjà rangé et se comporte de façon déterministe', () => {
  const nodes = [node('a', 'image', 300, 200), node('b', 'text', 0, 0), node('c', 'audio', 600, 500)];
  const first = organizeCanvasLayout(nodes, sizeOf);
  assert.equal(first.changed, true);
  const arranged = nodes.map((n) => ({ ...n, position: first.positions[n.id] }));
  const second = organizeCanvasLayout(arranged, sizeOf);
  assert.equal(second.changed, false);
  assert.deepEqual(second.positions, first.positions);
  // Idempotent et indépendant de l'ordre du tableau d'entrée
  const reversed = organizeCanvasLayout(nodes.slice().reverse(), sizeOf);
  assert.deepEqual(reversed.positions, first.positions);
});

test('répartit beaucoup d’images sur plusieurs rangées sans chevauchement', () => {
  const nodes = Array.from({ length: 18 }, (_, i) => node(`i${i}`, 'image', i * 100, 0));
  const r = organizeCanvasLayout(nodes, sizeOf);
  const ys = new Set(Object.values(r.positions).map((p) => p.y));
  assert.ok(ys.size >= 3, `les images doivent être réparties sur plusieurs rangées (${ys.size})`);
  // Un bloc compact : ni colonne interminable, ni ligne unique géante
  assert.ok(r.width <= 4200, `bloc trop large: ${r.width}`);
  assert.ok(r.height <= 4200, `bloc trop haut: ${r.height}`);
  // Sans chevauchement
  const all = Object.values(r.positions);
  for (let a = 0; a < all.length; a++) for (let b = a + 1; b < all.length; b++) {
    const A = all[a], B = all[b];
    assert.equal(A.x < B.x + sizes.image.w && A.x + sizes.image.w > B.x && A.y < B.y + sizes.image.h && A.y + sizes.image.h > B.y, false);
  }
});
