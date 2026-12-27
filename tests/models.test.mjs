// Model picker classification: family/series, tier (Fast / Full), capability chips and formats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelFamily, modelTier, modelChips, modelFormats, durationLabel } from '../src/shared/modelGroups.js';
import { fallbackModel } from '../src/canvas/refs.js';

test('families: Seedance, Wan, HappyWan, Veo, Gemini, GPT Image, text families, demo', () => {
  const fam = (m) => modelFamily(m).label;
  assert.equal(fam({ label: 'Seedance 2.6Flash · 720p · 10/5/5', model: 'seedance414', kind: 'video', provider: 'guagu' }), 'Seedance');
  assert.equal(fam({ label: 'Seedance 2.5 · 720p', model: 'seedance-2.5-720p', kind: 'video', provider: 'goodapi', caps: { family: 'seedance' } }), 'Seedance');
  assert.equal(fam({ label: 'Wan 4 · 720p · 50/10/10', model: 'seedance416', kind: 'video', provider: 'guagu', caps: { family: 'guagu' } }), 'Wan');
  assert.equal(fam({ label: 'HappyWan · 720p', model: 'happywan-720', kind: 'video', provider: 'goodapi', caps: { family: 'seedance' } }), 'HappyWan');
  assert.equal(fam({ label: 'Veo 3.1 Fast', model: 'veo-3.1-fast', kind: 'video', provider: 'goodapi', caps: { family: 'openai' } }), 'Veo');
  assert.equal(fam({ label: 'Omni Flash (8 s)', model: 'omni-flash', kind: 'video', provider: 'goodapi', caps: { family: 'openai' } }), 'Omni');
  assert.equal(fam({ label: 'Gemini 3 Pro Image', model: 'gemini-3.0-pro-image', kind: 'image', provider: 'goodapi', caps: { family: 'gemini' } }), 'Gemini');
  assert.equal(fam({ label: 'Gemini 3.1 Flash Image', model: 'gemini-3.1-flash-image', kind: 'image', provider: 'goodapi', caps: { family: 'gemini' } }), 'Gemini');
  assert.equal(fam({ label: 'Nano Banana 3', model: 'gemini-nano-banana-3', kind: 'image', provider: 'goodapi', caps: { family: 'gemini' } }), 'Nano Banana');
  assert.equal(fam({ label: 'GPT Image 2.6', model: 'gpt-image-2.6', kind: 'image', provider: 'goodapi', caps: { family: 'gpt-image' } }), 'GPT Image');
  assert.equal(fam({ label: 'GPT Image 2.5 · 4K', model: 'gpt-image-2.6-sunburst', kind: 'image', provider: 'guagu', caps: { family: 'guagu' } }), 'GPT Image');
  assert.equal(fam({ label: 'GPT-5.6 Terra', model: 'gpt-5.6-terra', kind: 'text', provider: 'goodapi', caps: {} }), 'GPT');
  assert.equal(fam({ label: 'Claude Haiku 5.5', model: 'claude-haiku-5-5', kind: 'text', provider: 'goodapi', caps: {} }), 'Claude');
  assert.equal(fam({ label: 'DeepSeek V4 Pro[官转]', model: 'deepseek-v4-pro', kind: 'text', provider: 'goodapi', caps: {} }), 'DeepSeek');
  assert.equal(fam({ label: 'MiniMax M3.1 Flash', model: 'minimax-m3.1-flash', kind: 'text', provider: 'goodapi', caps: {} }), 'MiniMax');
  assert.equal(fam({ label: 'GLM 5.3 Flash', model: 'glm-5.3-flash', kind: 'text', provider: 'goodapi', caps: {} }), 'GLM');
  assert.equal(fam({ label: 'Démo vidéo (gratuit)', model: 'demo-video', kind: 'video', provider: 'demo', caps: { family: 'demo' } }), 'Démo');
  assert.equal(fam({ label: 'Seedream 5.5', model: 'seedream-5.5', kind: 'image', provider: 'goodapi', caps: { family: 'seedream' } }), 'Seedream');
  assert.equal(fam({ label: 'NovelAI V5 (anime)', model: 'NovelAI-V5', kind: 'image', provider: 'goodapi', caps: { family: 'novelai' } }), 'NovelAI');
});

test('tiers: Flash/Fast/Lite/Haiku/Highspeed = fast, the others full (no false positive on MiniMax / Nano Banana)', () => {
  assert.equal(modelTier({ label: 'Seedance 2.6Flash · 720p', model: 'seedance414' }), 'fast');
  assert.equal(modelTier({ label: 'Seedance 2.5 · 720p', model: 'seedance-2.5-720p' }), 'full');
  assert.equal(modelTier({ label: 'Veo 3.1 Fast · 1080p', model: 'veo-3.1-fast-1080p' }), 'fast');
  assert.equal(modelTier({ label: 'Veo 3.1 Lite', model: 'veo-3.1-lite' }), 'fast');
  assert.equal(modelTier({ label: 'Veo 3.1', model: 'veo-3.1' }), 'full');
  assert.equal(modelTier({ label: 'Gemini 3.1 Flash Image', model: 'gemini-3.1-flash-image' }), 'fast');
  assert.equal(modelTier({ label: 'Gemini 3 Pro Image', model: 'gemini-3.0-pro-image' }), 'full');
  assert.equal(modelTier({ label: 'Nano Banana 3', model: 'gemini-nano-banana-3' }), 'full');
  assert.equal(modelTier({ label: 'MiniMax M3', model: 'minimax-m3' }), 'full');
  assert.equal(modelTier({ label: 'Claude Haiku 5.5', model: 'claude-haiku-5-5' }), 'fast');
  assert.equal(modelTier({ label: 'Claude Opus 5.5', model: 'claude-opus-5-5' }), 'full');
  assert.equal(modelTier({ label: 'kimi K2.7 Code Highspeed[官转]', model: 'kimi-k2.7-code-highspeed' }), 'fast');
});

test('chips and formats: references, duration, resolution, audio, aspect ratios', () => {
  const video = {
    kind: 'video', label: 'Seedance 2.6Flash', model: 'seedance414', provider: 'guagu',
    caps: { refs: { image: { max: 10 }, video: { max: 5 }, audio: { max: 5 } }, seconds: { min: 4, max: 30 }, resolutions: ['720p'], ratios: ['16:9', '9:16', '21:9'], audioOut: 'native' },
  };
  assert.deepEqual(modelChips(video), ['10 images', '5 vidéos', '5 audios', '4–30 s', '720p', 'Son natif']);
  assert.match(modelFormats(video), /21:9/);
  const img = { kind: 'image', label: 'GPT Image 2.6', model: 'gpt-image-2.6', caps: { maxRefs: 8, resolutions: ['1K', '2K'], counts: [1, 2, 4], ratios: ['1:1', '16:9'] } };
  assert.deepEqual(modelChips(img), ['8 images de réf.', '1K · 2K', '1–4 par appel']);
  assert.equal(modelFormats(img), '1:1 · 16:9');
  const text = { kind: 'text', label: 'GPT-6.3 Astra', model: 'gpt-6.3-astra', caps: { vision: true } };
  assert.deepEqual(modelChips(text), ['Vision']);
  assert.equal(modelFormats(text), '');
  assert.equal(durationLabel({ options: [4, 6, 8] }), '4/6/8 s');
  assert.equal(durationLabel({ options: [8] }), '8 s');
  assert.equal(durationLabel(undefined), '');
});


test('fallbackModel: proposes a compatible direct-upload Guagu model when GoodAPI HTTPS storage is missing', () => {
  const good = {
    id: 'goodapi:seedance-2.6-flash', kind: 'video', provider: 'goodapi', providerLabel: 'GoodAPI', model: 'seedance-2.6-flash', label: 'seedance 2.6 Flash',
    price: { amount: 4.5, per: 'call', unit: 'cr' }, caps: { engine: 'seedance', seconds: { min: 5, max: 30, def: 5 }, refs: { image: { max: 10, mode: 'reference' }, video: { max: 2 }, audio: { max: 2 }, firstFrame: 'prompt', lastFrame: 'prompt', transport: 'https-url' } },
  };
  const guaguCaps = (image, video, audio, engine, { exclusive = true, needsImage = false } = {}) => ({
    engine, seconds: { min: 4, max: 30, def: 5 },
    refs: { image: { max: image, mode: 'reference' }, video: { max: video, ...(needsImage ? { needsImage: true } : {}) }, audio: { max: audio }, firstFrame: 'api', firstFrameExclusive: exclusive, lastFrame: 'none', transport: 'guagu-asset' },
  });
  const catalog = {
    video: [
      good,
      { id: 'guagu:seedance415', kind: 'video', provider: 'guagu', providerLabel: 'Guagu', model: 'seedance415', label: 'Seedance 2.6Flash · 720p · 10/5/0', price: { amount: 3.3, per: 'call', unit: 'cr' }, caps: guaguCaps(10, 0, 5, 'seedance-flash') },
      { id: 'guagu:seedance414', kind: 'video', provider: 'guagu', providerLabel: 'Guagu', model: 'seedance414', label: 'Seedance 2.6Flash · 720p · 10/5/5', price: { amount: 4.4, per: 'call', unit: 'cr' }, caps: guaguCaps(10, 5, 5, 'seedance-flash', { needsImage: true }) },
      { id: 'guagu:seedance407', kind: 'video', provider: 'guagu', providerLabel: 'Guagu', model: 'seedance407', label: 'Seedance 2.6 · 720p · 30/10/10 · 即梦', price: { amount: 0.4, per: 'second', unit: 'cr' }, caps: guaguCaps(30, 10, 10, 'seedance') },
      { id: 'guagu:seedance410', kind: 'video', provider: 'guagu', providerLabel: 'Guagu', model: 'seedance410', label: 'Seedance 2.5Flash · 720p · 10/5/5', price: { amount: 3, per: 'call', unit: 'cr' }, caps: guaguCaps(10, 5, 5, 'seedance-flash') },
      { id: 'demo:video', kind: 'video', provider: 'demo', label: 'Démo vidéo', price: { amount: 0 }, caps: { engine: 'demo', refs: { image: { max: 4 }, video: { max: 1 }, audio: { max: 1 }, transport: 'none' } } },
    ],
  };
  const settings = { storage: { ready: false } };
  const params = { seconds: 5, resolution: '720p' };
  const img = { assetId: 'a1', kind: 'image', role: 'auto', tag: 'Image1' };
  const aud = { assetId: 'a2', kind: 'audio', role: 'auto', tag: 'Audio1' };
  const vid = { assetId: 'a3', kind: 'video', role: 'auto', tag: 'Video1', duration: 5 };
  assert.equal(fallbackModel(good, catalog, [img, aud], params, settings)?.id, 'guagu:seedance415');
  assert.equal(fallbackModel(good, catalog, [img, vid], params, settings)?.id, 'guagu:seedance414');
  assert.equal(fallbackModel(good, catalog, [vid], params, settings)?.id, 'guagu:seedance407');
  // Première image exclusive chez Guagu : aucune suggestion incompatible, l'utilisateur règle ses références ou configure le stockage.
  const two = [{ ...img, role: 'first_frame' }, { assetId: 'a4', kind: 'image', role: 'auto', tag: 'Image2' }];
  assert.equal(fallbackModel(good, catalog, two, params, settings), null);
  // Sans référence, pas de blocage stockage et pas de bascule proposée.
  assert.equal(fallbackModel(good, catalog, [], params, settings), null);
});


test('audio model chips: voice, duration, options and reference requirements', () => {
  const tts = { kind: 'audio', label: 'Eleven v4 · Synthèse vocale', caps: { audioKind: 'tts', voices: ['Rachel', 'Aria'], requiresPrompt: true, refs: { audio: { max: 0 }, video: { max: 0 } } } };
  assert.deepEqual(modelChips(tts), ['Synthèse vocale', '2 voix']);
  const iso = { kind: 'audio', label: 'Audio isolation · Isolation vocale', caps: { audioKind: 'isolation', requiresPrompt: false, refs: { audio: { max: 1 }, video: { max: 1 }, anyOf: [['audio', 'video']] } } };
  assert.deepEqual(modelChips(iso), ['Isolation vocale', '1 audio ou vidéo', 'Sans texte']);
  const music = { kind: 'audio', label: 'Eleven Music v2 · Musique', caps: { audioKind: 'music', requiresPrompt: true, seconds: { min: 3, max: 600, def: 30 }, instrumental: true } };
  assert.deepEqual(modelChips(music), ['Musique', '3–600 s', 'Instrumental']);
  assert.equal(modelFamily(tts).id, 'eleven');
  assert.equal(modelFamily(iso).id, 'audio-other');
  assert.equal(modelFamily({ kind: 'audio', label: 'Seed Audio 1.5 · Audio depuis description', caps: { engine: 'bytedance' } }).id, 'seed-audio');
  assert.equal(modelFamily({ kind: 'audio', label: 'Gemini 3.8 Flash TTS · Synthèse vocale', caps: { engine: 'google' } }).id, 'gemini');
  assert.equal(modelFamily({ kind: 'audio', label: 'Speech 2.6 HD · Synthèse vocale', caps: { engine: 'minimax' } }).id, 'minimax');
  assert.equal(modelFamily({ kind: 'audio', label: 'HeyGen Voice 1 · Synthèse vocale', caps: { engine: 'heygen' } }).id, 'heygen');
  const seed = { kind: 'audio', label: 'Seed Audio 1.5 · Audio avec références', caps: { audioKind: 'audio-gen', requiresPrompt: true, refs: { image: { max: 1 }, video: { max: 1 }, audio: { max: 6 }, anyOf: [['image', 'video', 'audio']] } } };
  assert.deepEqual(modelChips(seed), ['Audio génératif', 'Réf. 1 image / 1 vidéo / 6 audios']);
  const seed10 = { kind: 'audio', label: 'Seed Audio 1.0 · Audio depuis description', caps: { audioKind: 'audio-gen', voices: ['a', 'b'], refs: { image: { max: 1 }, video: { max: 0 }, audio: { max: 3 } } } };
  assert.deepEqual(modelChips(seed10), ['Audio génératif', '2 voix', 'Réf. 1 image / 3 audios']);
});
