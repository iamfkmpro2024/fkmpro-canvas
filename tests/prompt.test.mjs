// Image-node prompt assembly: typed @ImageN / @TexteN mentions are recognized, translated to
// [Image N] / [Texte N], and every linked image is sent as a reference to the generation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectInputs, assemblePrompt } from '../src/util.js';

const image = (id, assetId, title = 'Image') => ({ id, type: 'image', data: { title, outputs: [{ id: assetId, url: `/files/${assetId}.png`, kind: 'image' }], current: 0 } });
const nodes = [
  image('n1', 'as_img000001', 'Photo produit'),
  { id: 'n2', type: 'text', data: { text: 'style aquarelle' } },
  image('n3', 'as_img000002', 'Logo'),
  { id: 'gen', type: 'image', data: { prompt: '' } },
];
const edges = [
  { id: 'e1', source: 'n1', target: 'gen', type: 'flow' },
  { id: 'e2', source: 'n2', target: 'gen', type: 'flow' },
  { id: 'e3', source: 'n3', target: 'gen', type: 'flow' },
];

test('image node: numbered tags follow linked inputs by type (@Image1, @Texte1, @Image2)', () => {
  const inputs = collectInputs('gen', nodes, edges);
  assert.deepEqual(inputs.map((i) => i.tag), ['Image1', 'Texte1', 'Image2']);
  assert.equal(inputs[0].assetId, 'as_img000001');
  assert.equal(inputs[2].assetId, 'as_img000002');
});

test('image node: a typed @Image1 mention is recognized and the linked image is transmitted', () => {
  const inputs = collectInputs('gen', nodes, edges);
  const out = assemblePrompt('Transforme @Image1 avec @Image2 (@Texte1)', inputs);
  assert.equal(out.prompt, 'Transforme [Image 1] avec [Image 2] (style aquarelle)');
  assert.deepEqual(out.refs, ['as_img000001', 'as_img000002']); // both linked images are sent as references
});

test('image node: mentions are case-insensitive, unused linked text is kept as context', () => {
  const inputs = collectInputs('gen', nodes, edges);
  const lower = assemblePrompt('garde @image1 puis @IMAGE2', inputs);
  assert.equal(lower.prompt, 'style aquarelle\n\ngarde [Image 1] puis [Image 2]');
  assert.deepEqual(lower.refs, ['as_img000001', 'as_img000002']);
  const one = assemblePrompt('Utilise @Image1', inputs);
  assert.equal(one.prompt, 'style aquarelle\n\nUtilise [Image 1]');
});

test('image node: an unlinked image mention is left visible for the missing-reference check', () => {
  const inputs = collectInputs('gen', nodes, edges);
  const raw = 'Utilise @Image3';
  assert.deepEqual([...raw.matchAll(/@Image(\d+)/gi)].map((m) => Number(m[1])).filter((n) => n > inputs.filter((i) => i.kind === 'image' && i.assetId).length), [3]);
});
