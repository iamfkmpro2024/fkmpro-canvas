// Wivy provider: server-env key, catalog per published mode, JSON-schema caps, free quote tickets,
// signed asset uploads, explicit maximum confirmation at submission, polling and result download.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-wivy-test-'));
process.env.FKM_DATA = DATA;
process.env.WIVY_API_KEY = 'wiv_mock_key_abcdef1234567890';
const settings = await import('../server/settings.mjs');
const store = await import('../server/store.mjs');
const shared = await import('../src/shared/multimodal.js');
const { createWivyProvider, parseWivyMode, parseWivyAudioMode } = await import('../server/providers/wivy.mjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]);
const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; fs.rmSync(DATA, { recursive: true, force: true }); });

const future = () => new Date(Date.now() + 10 * 60e3).toISOString();
const past = () => new Date(Date.now() - 60e3).toISOString();

const PROMPT = { type: 'string', minLength: 1, maxLength: 32000, description: 'What happens. Refer to @Image1, @Video1, @Audio1.' };
const DURATION = { type: 'integer', default: 5, minimum: 4, maximum: 30 };
const RESOLUTION = { enum: ['720p'], type: 'string', const: '720p', default: '720p' };
const RATIO = { type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], default: '16:9' };
const IMAGE_ID = { type: 'string', format: 'uuid', 'x-asset-kind': 'image' };
const VIDEO_ID = { type: 'string', format: 'uuid', 'x-asset-kind': 'video', description: 'The clip to continue, at least 4 seconds long. Only its last 30 seconds are sent.' };
const VIDEO_IDS = { type: 'array', items: { type: 'string', format: 'uuid', 'x-asset-kind': 'video' }, minItems: 1, maxItems: 5, description: 'Up to 5 videos. Each must be at least 4 seconds and all together at most 30 seconds.' };
const REF_IMAGES = { type: 'array', items: { type: 'string', format: 'uuid', 'x-asset-kind': 'image' }, maxItems: 20, description: 'Up to 20 reference images.' };
const REF_AUDIOS = { type: 'array', items: { type: 'string', format: 'uuid', 'x-asset-kind': 'audio' }, maxItems: 5, description: 'Up to 5 audio clips.' };

const MUSE_MODEL = {
  id: 'muse-video-2', name: 'Muse Video 2', provider: 'Meta', modality: 'video', status: 'active',
  description: 'Create 720p videos with audio.',
  publishedModes: ['continue-video', 'image-to-video', 'reference-to-video', 'text-to-video', 'video-to-video'],
  rates: [
    { label: 'text to video', amount: '0.480000', currency: 'USD', unit: 'example run', reference: { assumptions: ['duration: 5s', '5s output video'] } },
    { label: 'image to video', amount: '0.480000', currency: 'USD', unit: 'example run', reference: { assumptions: ['duration: 5s', '5s output video'] } },
    { label: 'reference to video', amount: '0.480000', currency: 'USD', unit: 'example run', reference: { assumptions: ['duration: 5s', '5s output video'] } },
    { label: 'video to video', amount: '0.960000', currency: 'USD', unit: 'example run', reference: { assumptions: ['duration: 5s', '5s output video', 'video ids: 1 × 5s input'] } },
  ],
};
const MUSE_RUNTIME = {
  model: 'muse-video-2', processingAvailable: true, modes: [
    { mode: 'continue-video', prices: [], schema: { type: 'object', required: ['prompt', 'video_id'], properties: { prompt: PROMPT, duration: DURATION, video_id: VIDEO_ID, resolution: RESOLUTION, aspect_ratio: { anyOf: [RATIO, { type: 'null' }] }, reference_audio_ids: REF_AUDIOS, reference_image_ids: REF_IMAGES } } },
    { mode: 'image-to-video', prices: [], schema: { type: 'object', required: ['prompt', 'image_id'], properties: { prompt: PROMPT, duration: DURATION, image_id: IMAGE_ID, resolution: RESOLUTION, aspect_ratio: { anyOf: [RATIO, { type: 'null' }] } } } },
    { mode: 'reference-to-video', prices: [], schema: { type: 'object', required: ['prompt'], properties: { prompt: PROMPT, duration: DURATION, resolution: RESOLUTION, aspect_ratio: RATIO, reference_audio_ids: REF_AUDIOS, reference_image_ids: REF_IMAGES } } },
    { mode: 'text-to-video', prices: [], schema: { type: 'object', required: ['prompt'], properties: { prompt: PROMPT, duration: DURATION, resolution: RESOLUTION, aspect_ratio: RATIO } } },
    { mode: 'video-to-video', prices: [], schema: { type: 'object', required: ['prompt', 'video_ids'], properties: { prompt: PROMPT, duration: DURATION, video_ids: VIDEO_IDS, resolution: RESOLUTION, aspect_ratio: { anyOf: [RATIO, { type: 'null' }] }, reference_audio_ids: REF_AUDIOS, reference_image_ids: REF_IMAGES } } },
    // a mode whose required field cannot be mapped must be skipped
    { mode: 'draft-to-video', prices: [], schema: { type: 'object', required: ['draft_request_id'], properties: { draft_request_id: { type: 'string', format: 'uuid' } } } },
  ],
};
const ELEVEN_MODEL = {
  id: 'eleven-v4', name: 'Eleven v4', provider: 'ElevenLabs', modality: 'audio', status: 'active',
  description: 'Eleven v4 lets you turn scripts into spoken audio.',
  publishedModes: ['text-to-speech'],
  rates: [{ label: 'text to speech', amount: '0.100000', currency: 'USD', unit: 'example run', reference: { assumptions: ['Text: 1,000 characters'] } }],
};
const ELEVEN_RUNTIME = {
  model: 'eleven-v4', processingAvailable: true, modes: [
    { mode: 'text-to-speech', prices: [], schema: { type: 'object', required: ['text'], properties: {
      seed: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
      text: { type: 'string', description: 'The text to convert to speech.' },
      voice: { anyOf: [{ type: 'string', enum: ['Rachel', 'Aria', 'Roger'] }, { type: 'string', 'x-asset-kind': 'voice' }], default: 'Rachel' },
      stability: { type: 'number', default: 0.5, minimum: 0, maximum: 1 },
      output_format: { type: 'string', enum: ['mp3_44100_128'], default: 'mp3_44100_128' },
    } } },
  ],
};
const CATALOG = { data: { items: [MUSE_MODEL, { id: 'muse-image-2', name: 'Muse Image 2', modality: 'image', status: 'active', rates: [] }, ELEVEN_MODEL] } };

// ------------------------------------------------------------------ mock Wivy + storage + CDN
const mock = {
  calls: [], quoteBodies: [], submitBodies: [], uploads: [], polls: [], submitStatus: 200, quoteMax: '0.480000', quoteId: 'quote_1', quoteExpiresAt: future(), runtime: MUSE_RUNTIME, audioRuntime: ELEVEN_RUNTIME, pages: null, runtimes: {}, result: { data: { result: { video_url: 'https://cdn.mock/out.mp4', poster_url: 'https://cdn.mock/poster.jpg' } } },
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const mp4Response = () => new Response(MP4, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(MP4.length) } });

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = init.method || 'GET';
  mock.calls.push({ method, url: u.href, path: u.pathname, headers: init.headers || {}, body: init.body });
  if (u.hostname === 'wivy.mock') {
    assert.equal(init.headers?.Authorization, 'Bearer wiv_mock_key_abcdef1234567890');
    if (u.pathname === '/api/v1/models' && method === 'GET') {
      if (!mock.pages) return json(200, CATALOG);
      const cursor = u.searchParams.get('cursor') || '';
      const page = mock.pages[cursor];
      if (!page) throw new Error('Wivy mock: curseur inconnu ' + cursor);
      return json(200, page);
    }
    const rtMatch = /^\/api\/v1\/models\/([^/]+)\/runtime$/.exec(u.pathname);
    if (rtMatch && method === 'GET') {
      const id = decodeURIComponent(rtMatch[1]);
      if (id === 'muse-video-2') return json(200, { data: mock.runtime });
      if (id === 'eleven-v4') return json(200, { data: mock.audioRuntime });
      if (mock.runtimes?.[id]) return json(200, { data: mock.runtimes[id] });
      throw new Error('Wivy mock: runtime inconnu ' + id);
    }
    if (u.pathname === '/api/v1/balance' && method === 'GET') return json(200, { data: { currency: 'USD', available: '14.000000', held: '0.500000' } });
    if (u.pathname === '/api/v1/quotes' && method === 'POST') {
      const body = JSON.parse(String(init.body)); mock.quoteBodies.push(body);
      return json(200, { data: { id: mock.quoteId, model: body.model, mode: body.mode, estimate: mock.quoteMax, maximum: mock.quoteMax, expiresAt: mock.quoteExpiresAt } });
    }
    if (u.pathname === '/api/v1/assets/uploads' && method === 'POST') {
      const body = JSON.parse(String(init.body)); mock.uploads.push({ alloc: body });
      return json(201, { data: { assetId: body.id, url: 'https://storage.mock/upload', fields: { key: 'k1', policy: 'p1' }, maxBytes: 300000000 } });
    }
    const complete = /^\/api\/v1\/assets\/([^/]+)\/complete$/.exec(u.pathname);
    if (complete && method === 'POST') return json(202, { data: { accepted: true } });
    const asset = /^\/api\/v1\/assets\/([^/]+)$/.exec(u.pathname);
    if (asset && method === 'GET') return json(200, { data: { id: asset[1], status: 'ready', kind: 'image' } });
    if (u.pathname === '/api/v1/requests' && method === 'POST') {
      const body = JSON.parse(String(init.body)); mock.submitBodies.push({ body, idem: init.headers['Idempotency-Key'] });
      if (mock.submitStatus !== 200) return json(mock.submitStatus, { error: { code: 'ERR', message: 'refus test' } });
      return json(200, { data: { id: 'op_abc', jobStatus: 'queued' } });
    }
    if (u.pathname === '/api/v1/requests/op_abc' && method === 'GET') {
      mock.polls.push(1);
      return json(200, { data: { id: 'op_abc', jobStatus: 'succeeded' } });
    }
    if (u.pathname === '/api/v1/requests/op_abc/result' && method === 'GET') return json(200, mock.result);
    throw new Error(`Wivy mock: route inconnue ${method} ${u.href}`);
  }
  if (u.hostname === 'storage.mock' && method === 'POST') {
    assert.equal(init.headers?.Authorization, undefined, 'aucune clé Wivy vers le stockage signé');
    const form = init.body;
    mock.uploads[mock.uploads.length - 1].storage = {
      key: form.get('key'), policy: form.get('policy'), file: form.get('file')?.name, type: form.get('file')?.type, size: form.get('file')?.size,
    };
    return new Response('', { status: 200 });
  }
  if (u.hostname === 'cdn.mock' && u.pathname === '/out.mp4') {
    assert.equal(init.headers?.Authorization, undefined, 'aucune clé Wivy vers le CDN');
    return mp4Response();
  }
  if (u.hostname === 'cdn.mock' && u.pathname === '/poster.jpg') return new Response('poster', { status: 200 });
  if (u.hostname === 'cdn.mock' && u.pathname === '/out.mp3') {
    assert.equal(init.headers?.Authorization, undefined, 'aucune clé Wivy vers le CDN');
    return new Response(MP3, { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': String(MP3.length) } });
  }
  throw new Error(`mock: URL inattendue ${method} ${u.href}`);
};

function provider() {
  const conf = () => ({ baseUrl: 'https://wivy.mock/api/v1', label: 'Wivy', type: 'wivy', key: { file: '', key: '' } });
  return createWivyProvider(conf, { name: 'api_wivytest1', label: 'Wivy', type: 'wivy' });
}
const reset = () => { mock.calls = []; mock.quoteBodies = []; mock.submitBodies = []; mock.uploads = []; mock.polls = []; mock.submitStatus = 200; mock.quoteMax = '0.480000'; mock.quoteId = 'quote_1'; mock.quoteExpiresAt = future(); mock.pages = null; mock.runtimes = {}; mock.result = { data: { result: { video_url: 'https://cdn.mock/out.mp4', poster_url: 'https://cdn.mock/poster.jpg' } } }; };

test('API key stays in the server environment; settings expose only a masked preview', () => {
  settings.patchSettings({ customProviders: [{ id: 'api_wivytest1', type: 'wivy', label: 'Wivy', enabled: true, baseUrl: 'https://wivy.mock/api/v1' }] });
  const pub = settings.publicSettings();
  const w = pub.customProviders.find((p) => p.id === 'api_wivytest1');
  assert.equal(w.type, 'wivy');
  assert.equal(w.key.found, true);
  assert.equal(w.key.inline, false);
  assert.match(w.key.preview, /…7890$/);
  assert.ok(!JSON.stringify(pub).includes('wiv_mock_key_abcdef1234567890'));
  const raw = fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8');
  assert.ok(!raw.includes('wiv_mock_key_abcdef1234567890'));
});

test('catalog exposes published modes with schema-driven caps, prices and USD balance', async () => {
  reset();
  const p = provider();
  const c = await p.catalog();
  assert.equal(c.ok, true, c.error);
  const muse = c.models.filter((m) => m.model === 'muse-video-2');
  assert.deepEqual(muse.map((m) => m.caps.wivy.mode).sort(), ['continue-video', 'image-to-video', 'reference-to-video', 'text-to-video', 'video-to-video']);
  assert.equal(c.models.some((m) => m.model === 'muse-image-2'), false);
  const get = (mode) => muse.find((m) => m.caps.wivy.mode === mode);
  const t2v = get('text-to-video');
  assert.equal(t2v.id, 'api_wivytest1:muse-video-2@text-to-video');
  assert.equal(t2v.label, 'Muse Video 2 · Texte → Vidéo');
  assert.deepEqual(t2v.price, { amount: 0.096, per: 'second', unit: '$' });
  assert.deepEqual(t2v.caps.seconds, { min: 4, max: 30, step: 1, def: 5 });
  assert.deepEqual(t2v.caps.ratios, ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']);
  assert.deepEqual(t2v.caps.resolutions, ['720p']);
  assert.equal(t2v.caps.refs.image.max, 0); assert.equal(t2v.caps.refs.video.max, 0); assert.equal(t2v.caps.refs.transport, 'wivy-upload');
  const i2v = get('image-to-video');
  assert.deepEqual(i2v.caps.refs.image, { max: 1, mode: 'start', minImages: 1 });
  assert.equal(i2v.caps.refs.minImages, 1);
  assert.equal(i2v.caps.refs.firstFrame, 'api');
  const r2v = get('reference-to-video');
  assert.equal(r2v.caps.refs.image.max, 20); assert.equal(r2v.caps.refs.image.mode, 'reference'); assert.equal(r2v.caps.refs.audio.max, 5);
  assert.equal(r2v.caps.refs.firstFrame, 'prompt');
  const v2v = get('video-to-video');
  assert.deepEqual(v2v.caps.refs.video, { max: 5, min: 1, minSec: 4, totalSec: 30 });
  assert.equal(v2v.price.amount, 0.192);
  const cont = get('continue-video');
  assert.deepEqual(cont.caps.refs.video, { max: 1, min: 1, minSec: 4 });
  assert.equal(cont.caps.refs.image.max, 20); assert.equal(cont.caps.refs.audio.max, 5);
  assert.deepEqual(await p.balance(), { amount: 14, frozen: 0.5, unit: '$' });
  const t = await p.test();
  assert.equal(t.ok, true);
  assert.match(t.message, /16 modèles vidéo|modèles vidéo/);
  assert.match(t.message, /Muse Video 2/);
  assert.match(t.message, /solde 14 \$/);
});

test('reference checks enforce required video, minimum duration and start-image exclusivity', () => {
  const t2v = parseWivyMode(MUSE_MODEL, MUSE_RUNTIME.modes.find((m) => m.mode === 'text-to-video'));
  const v2v = parseWivyMode(MUSE_MODEL, MUSE_RUNTIME.modes.find((m) => m.mode === 'video-to-video'));
  const i2v = parseWivyMode(MUSE_MODEL, MUSE_RUNTIME.modes.find((m) => m.mode === 'image-to-video'));
  const item = (assetId, kind, role, duration) => ({ assetId, kind, role, duration, name: `${assetId}.${kind}` });
  let chk = shared.checkRefs({ caps: v2v.caps, label: 'Muse', items: [], seconds: 5, strictDurations: true });
  assert.ok(chk.errors.some((e) => /exige au moins 1 vidéo/.test(e)), JSON.stringify(chk.errors));
  chk = shared.checkRefs({ caps: v2v.caps, label: 'Muse', items: [item('as_v1', 'video', 'edit', 3)], seconds: 5, strictDurations: true });
  assert.ok(chk.errors.some((e) => /au moins 4 s/.test(e)), JSON.stringify(chk.errors));
  chk = shared.checkRefs({ caps: v2v.caps, label: 'Muse', items: [item('as_v1', 'video', 'edit', 5)], seconds: 5, strictDurations: true });
  assert.deepEqual(chk.errors, []);
  chk = shared.checkRefs({ caps: i2v.caps, label: 'Muse', items: [], seconds: 5, strictDurations: true });
  assert.ok(chk.errors.some((e) => /au moins 1 image/.test(e)), JSON.stringify(chk.errors));
  chk = shared.checkRefs({ caps: i2v.caps, label: 'Muse', items: [item('as_i1', 'image', 'identity')], seconds: 5 });
  assert.ok(chk.errors.some((e) => /seulement une image de départ/.test(e)), JSON.stringify(chk.errors));
  chk = shared.checkRefs({ caps: i2v.caps, label: 'Muse', items: [item('as_i1', 'image', 'first_frame')], seconds: 5 });
  assert.deepEqual(chk.errors, []);
  chk = shared.checkRefs({ caps: t2v.caps, label: 'Muse', items: [item('as_i1', 'image', 'auto')], seconds: 5 });
  assert.ok(chk.errors.some((e) => /n’accepte pas de image/.test(e)), JSON.stringify(chk.errors));
});

test('text-to-video quote: schema-mapped input, free quote ticket, single claim', async () => {
  reset();
  const p = provider();
  const c = await p.catalog();
  const model = c.models.find((m) => m.id === 'api_wivytest1:muse-video-2@text-to-video');
  mock.calls = [];
  const q = await p.quotePlan({ model, prompt: 'A cat on a roof', params: { ratio: '16:9', resolution: '720p', seconds: 5 }, items: [], finalPrompt: 'A cat on a roof' });
  assert.equal(q.ok, true);
  assert.equal(q.maximum, '0.480000');
  assert.equal(q.currency, 'USD');
  assert.equal(q.mode, 'text-to-video');
  assert.match(q.token, /^[a-f0-9]{48}$/);
  assert.equal(mock.quoteBodies.length, 1);
  assert.deepEqual(mock.quoteBodies[0], { model: 'muse-video-2', mode: 'text-to-video', input: { prompt: 'A cat on a roof', duration: 5, resolution: '720p', aspect_ratio: '16:9' } });
  assert.equal(mock.submitBodies.length, 0, 'un devis ne soumet rien');
  const t = p.lookupQuote(q.token);
  assert.equal(t.quoteId, 'quote_1'); assert.equal(t.maximum, '0.480000'); assert.equal(t.modelKey, model.id);
  assert.equal(t.claimed, false);
  assert.ok(p.claimQuote(q.token));
  assert.equal(p.lookupQuote(q.token).claimed, true);
  assert.equal(p.claimQuote(q.token), null);
  // second quote with other params maps to the schema keys
  const q2 = await p.quotePlan({ model, prompt: 'Nuit', params: { ratio: '9:16', resolution: '1080p', seconds: 10 }, items: [], finalPrompt: 'Nuit' });
  assert.notEqual(q2.token, q.token);
  assert.deepEqual(mock.quoteBodies[1].input, { prompt: 'Nuit', duration: 10, resolution: '720p', aspect_ratio: '9:16' });
});

test('reference-to-video quote uploads through signed storage form and passes ready asset UUIDs', async () => {
  reset();
  const asset = store.addAsset(PNG, { name: 'photo.png', canvasId: 'cv_wivytest123456' });
  const p = provider();
  const c = await p.catalog();
  const model = c.models.find((m) => m.id === 'api_wivytest1:muse-video-2@reference-to-video');
  mock.calls = []; mock.uploads = []; mock.quoteBodies = [];
  const items = [{ assetId: asset.id, kind: 'image', role: 'identity', name: 'photo.png' }];
  const q = await p.quotePlan({ model, prompt: 'Alex [Image 1] marche', params: { ratio: '16:9', resolution: '720p', seconds: 5 }, items, finalPrompt: 'Alex @Image1 marche' });
  assert.equal(q.ok, true);
  assert.equal(mock.uploads.length, 1);
  const up = mock.uploads[0];
  assert.equal(up.alloc.name, `${asset.id}.png`); assert.equal(up.alloc.kind, 'image'); assert.equal(up.alloc.byteSize, PNG.length);
  assert.match(up.alloc.id, /^[0-9a-f-]{36}$/);
  assert.equal(up.storage.key, 'k1'); assert.equal(up.storage.policy, 'p1'); assert.equal(up.storage.file, `${asset.id}.png`);
  assert.equal(up.storage.size, PNG.length);
  assert.deepEqual(mock.quoteBodies[0].input, { prompt: 'Alex @Image1 marche', duration: 5, resolution: '720p', aspect_ratio: '16:9', reference_image_ids: [up.alloc.id] });
  const ticket = p.lookupQuote(q.token);
  assert.deepEqual(ticket.refs, [asset.id]);
  assert.deepEqual(ticket.input.reference_image_ids, [up.alloc.id]);
  // image-to-video uses the single image_id field and reference caps enforce first_frame role
  const i2v = c.models.find((m) => m.id === 'api_wivytest1:muse-video-2@image-to-video');
  await p.quotePlan({ model: i2v, prompt: 'La photo s’anime', params: { ratio: '16:9', resolution: '720p', seconds: 4 }, items: [{ assetId: asset.id, kind: 'image', role: 'first_frame', name: 'photo.png' }], finalPrompt: 'La photo s’anime' });
  const in2 = mock.quoteBodies[1].input;
  assert.equal(in2.image_id, mock.uploads[1].alloc.id);
  assert.equal(in2.duration, 4);
  assert.equal(in2.reference_image_ids, undefined);
});

test('video generation submits the accepted quote with Idempotency-Key, polls and downloads the MP4', async () => {
  reset();
  const p = provider();
  const job = {
    id: 'job_w1', idem: '11111111-2222-3333-4444-555555555555', model: 'muse-video-2', modelLabel: 'Muse Video 2 · Texte → Vidéo',
    quote: { id: 'quote_1', maximum: '0.480000', currency: 'USD', expiresAt: future(), mode: 'text-to-video', input: { prompt: 'A cat', duration: 5, resolution: '720p', aspect_ratio: '16:9' } },
  };
  const patches = [];
  const ctx = { signal: new AbortController().signal, update(patch, opts) { patches.push({ patch, opts }); } };
  const out = await p.video(job, ctx);
  assert.equal(out.length, 1);
  assert.ok(out[0].equals(MP4));
  assert.deepEqual(mock.submitBodies, [{ body: { quoteId: 'quote_1', maximum: '0.480000' }, idem: job.idem }]);
  assert.ok(patches.some((x) => x.patch.remoteId === 'op_abc' && x.opts?.persist === true));
  assert.equal(mock.quoteBodies.length, 0, 'devis encore valide : pas de nouvelle demande');
  // result picked video_url and ignored poster_url
  assert.ok(mock.calls.some((c) => c.path === '/api/v1/requests/op_abc/result'));
  assert.ok(!mock.calls.some((c) => String(c.url).includes('poster.jpg')));
});

test('expired quote: higher new maximum is never submitted; equal or lower maximum is submitted', async () => {
  reset();
  const p = provider();
  const baseJob = () => ({
    id: 'job_w2', idem: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', model: 'muse-video-2', modelLabel: 'Muse Video 2',
    quote: { id: 'quote_old', maximum: '0.480000', currency: 'USD', expiresAt: past(), mode: 'text-to-video', input: { prompt: 'A cat', duration: 5, resolution: '720p', aspect_ratio: '16:9' } },
  });
  const ctx = { signal: new AbortController().signal, update() {} };
  mock.quoteMax = '0.960000'; mock.quoteId = 'quote_high';
  await assert.rejects(() => p.video(baseJob(), ctx), /au-dessus du montant confirmé/);
  assert.equal(mock.submitBodies.length, 0, 'aucune soumission si le nouveau maximum dépasse le montant confirmé');
  // new maximum stays within the accepted maximum → new quote is submitted with its exact maximum
  mock.quoteMax = '0.400000'; mock.quoteId = 'quote_low';
  const out = await p.video(baseJob(), ctx);
  assert.ok(out[0].equals(MP4));
  assert.deepEqual(mock.submitBodies, [{ body: { quoteId: 'quote_low', maximum: '0.400000' }, idem: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }]);
});

test('shared currency formatting distinguishes USD from credits', async () => {
  const util = await import('../src/util.js');
  assert.equal(util.fmtMoney(0.48, '$'), '0,48 $');
  assert.equal(util.fmtMoney(12.5, 'cr'), '12,5 cr');
  assert.equal(util.fmtMoney(14, undefined), '14 cr');
});


test('Wivy audio: catalog parses published audio modes (TTS, music, isolation, voice changer) with prices and caps', async () => {
  reset();
  const p = provider();
  const c = await p.catalog();
  assert.equal(c.ok, true, c.error);
  const tts = c.models.find((m) => m.kind === 'audio' && m.model === 'eleven-v4' && m.caps.wivy.mode === 'text-to-speech');
  assert.ok(tts, 'modèle audio TTS absent du catalogue');
  assert.equal(tts.id, 'api_wivytest1:eleven-v4@text-to-speech');
  assert.equal(tts.label, 'Eleven v4 · Synthèse vocale');
  assert.deepEqual(tts.price, { amount: 0.1, per: '1000chars', unit: '$' });
  assert.deepEqual(tts.caps.voices, ['Rachel', 'Aria', 'Roger']);
  assert.equal(tts.caps.defaultVoice, 'Rachel');
  assert.equal(tts.caps.requiresPrompt, true);
  assert.equal(tts.caps.audioKind, 'tts');
  assert.equal(tts.caps.refs.audio.max, 0);
  assert.equal(tts.caps.refs.transport, 'wivy-upload');

  // Music: $5.10 for 600s output → per second, duration in ms mapped, instrumental toggle.
  const musicModel = { id: 'eleven-music-v2', name: 'Eleven Music v2', modality: 'audio', status: 'active', rates: [{ label: 'text to music', amount: '5.100000', currency: 'USD', unit: 'example run', reference: { assumptions: ['output format: mp3_48000_192', 'music length ms: 600000', '600s output audio'] } }] };
  const music = parseWivyAudioMode(musicModel, { mode: 'text-to-music', schema: { type: 'object', required: [], properties: { prompt: { anyOf: [{ type: 'string' }, { type: 'null' }] }, music_length_ms: { anyOf: [{ type: 'integer' }, { type: 'null' }] }, force_instrumental: { type: 'boolean', default: false } } } });
  assert.equal(music.kind, 'audio');
  assert.equal(music.caps.audioKind, 'music');
  assert.deepEqual(music.price, { amount: 0.0085, per: 'second', unit: '$' });
  assert.deepEqual(music.caps.seconds, { min: 3, max: 600, step: 1, def: 30 });
  assert.equal(music.caps.instrumental, true);
  assert.equal(music.caps.requiresPrompt, true);

  // Audio isolation: no prompt, one audio OR one video required; never sent without a reference.
  const iso = parseWivyAudioMode({ id: 'audio-isolation', name: 'Audio isolation', modality: 'audio', rates: [{ label: 'audio isolation', amount: '0.008500', currency: 'USD', unit: 'example run', reference: { assumptions: ['audio id: 1 × 5s input'] } }] }, {
    mode: 'audio-isolation', schema: { type: 'object', required: [], properties: { audio_id: { anyOf: [{ type: 'string', 'x-asset-kind': 'audio' }, { type: 'null' }] }, video_id: { anyOf: [{ type: 'string', 'x-asset-kind': 'video' }, { type: 'null' }] } } },
  });
  assert.equal(iso.caps.audioKind, 'isolation');
  assert.equal(iso.caps.requiresPrompt, false);
  assert.deepEqual(iso.caps.refs.anyOf, [['audio', 'video']]);
  assert.deepEqual(iso.price, { amount: 0.0017, per: 'second', unit: '$' });
  const item = (assetId, kind) => ({ assetId, kind, role: 'auto', name: `${assetId}.${kind}`, duration: 5 });
  let chk = shared.checkRefs({ caps: iso.caps, label: 'Audio isolation', items: [], strictDurations: true });
  assert.ok(chk.errors.some((e) => /exige au moins une référence : audio ou vidéo/.test(e)), JSON.stringify(chk.errors));
  chk = shared.checkRefs({ caps: iso.caps, label: 'Audio isolation', items: [item('as_a1', 'audio')], strictDurations: true });
  assert.deepEqual(chk.errors, []);

  // Voice changer: audio reference mandatory.
  const vc = parseWivyAudioMode({ id: 'eleven-voice-changer', name: 'Eleven Voice Changer', modality: 'audio', rates: [{ label: 'voice changer', amount: '0.030000', currency: 'USD', unit: 'example run', reference: { assumptions: ['audio id: 1 × 5s input'] } }] }, {
    mode: 'voice-changer', schema: { type: 'object', required: ['audio_id'], properties: { audio_id: { type: 'string', 'x-asset-kind': 'audio' }, voice: { anyOf: [{ type: 'string', enum: ['Rachel', 'Aria'] }, { type: 'string', 'x-asset-kind': 'voice' }], default: 'Rachel' } } },
  });
  assert.equal(vc.caps.requiresPrompt, false);
  assert.deepEqual(vc.caps.refs.audio, { max: 1, min: 1 });
  chk = shared.checkRefs({ caps: vc.caps, label: 'Voice changer', items: [], strictDurations: true });
  assert.ok(chk.errors.some((e) => /exige au moins 1 audio/.test(e)), JSON.stringify(chk.errors));
});

test('Wivy audio quote and generation: schema-mapped input, maximum confirmation, MP3 result', async () => {
  reset();
  const p = provider();
  const c = await p.catalog();
  const model = c.models.find((m) => m.id === 'api_wivytest1:eleven-v4@text-to-speech');
  mock.calls = []; mock.quoteBodies = [];
  mock.quoteMax = '0.050000'; mock.quoteId = 'quote_audio_1';
  const q = await p.quotePlan({ model, prompt: 'Bonjour le monde', params: { voice: 'Aria' }, items: [], finalPrompt: 'Bonjour le monde' });
  assert.equal(q.ok, true);
  assert.equal(q.kind, 'audio');
  assert.equal(q.maximum, '0.050000');
  assert.equal(q.voice, 'Aria');
  assert.deepEqual(mock.quoteBodies[0], { model: 'eleven-v4', mode: 'text-to-speech', input: { text: 'Bonjour le monde', voice: 'Aria' } });
  assert.equal(p.lookupQuote(q.token).kind, 'audio');
  mock.result = { data: { result: { audio_url: 'https://cdn.mock/out.mp3' } } };
  const job = {
    id: 'job_a1', kind: 'audio', idem: '22222222-3333-4444-5555-666666666666', model: 'eleven-v4', modelLabel: 'Eleven v4 · Synthèse vocale',
    quote: { id: q.id, maximum: q.maximum, currency: 'USD', expiresAt: future(), mode: 'text-to-speech', input: { text: 'Bonjour le monde', voice: 'Aria' } },
  };
  const patches = [];
  const ctx = { signal: new AbortController().signal, update(patch, opts) { patches.push({ patch, opts }); } };
  const out = await p.audio(job, ctx);
  assert.equal(out.length, 1);
  assert.ok(out[0].equals(MP3));
  assert.deepEqual(mock.submitBodies, [{ body: { quoteId: 'quote_audio_1', maximum: '0.050000' }, idem: job.idem }]);
  assert.ok(patches.some((x) => x.patch.remoteId === 'op_abc' && x.opts?.persist === true));
  assert.ok(mock.calls.some((call) => call.path === '/api/v1/requests/op_abc/result'));
  assert.equal(mock.calls.some((call) => String(call.url).includes('poster.jpg')), false);
});


test('Wivy audio through jobs: quote required, exact maximum confirmed, job runs and stores an audio asset', async () => {
  reset();
  settings.patchSettings({
    providers: { goodapi: { enabled: false }, guagu: { enabled: false }, demo: { enabled: false } },
    customProviders: [{ id: 'api_wivytest1', type: 'wivy', label: 'Wivy', enabled: true, baseUrl: 'https://wivy.mock/api/v1' }],
  });
  const catalogMod = await import('../server/catalog.mjs');
  catalogMod.invalidateCatalog();
  const jobsMod = await import('../server/jobs.mjs');
  const modelId = 'api_wivytest1:eleven-v4@text-to-speech';
  mock.quoteId = 'quote_audio_job'; mock.quoteMax = '0.071500';
  mock.result = { data: { result: { audio_url: 'https://cdn.mock/out.mp3' } } };
  const q = await jobsMod.quoteJob('api_wivytest1', { modelId, prompt: 'Bonjour le monde', params: { voice: 'Aria' }, refs: [], kind: 'audio' });
  assert.equal(q.kind, 'audio');
  assert.equal(q.maximum, '0.071500');
  assert.equal(q.voice, 'Aria');
  await assert.rejects(
    () => jobsMod.createJob({ kind: 'audio', modelId, prompt: 'Bonjour le monde', params: { voice: 'Aria' }, refs: [], quoteToken: q.token, canvasId: null }),
    (e) => e.status === 409 && /Confirme ce montant/.test(e.message),
  );
  const job = await jobsMod.createJob({ kind: 'audio', modelId, prompt: 'Bonjour le monde', params: { voice: 'Aria' }, refs: [], quoteToken: q.token, confirmed: true, confirmedCost: 0.0715, canvasId: null });
  assert.equal(job.kind, 'audio');
  let done = null;
  for (let i = 0; i < 120; i++) {
    const cur = jobsMod.listJobs({ ids: [job.id] })[0];
    if (cur && (cur.status === 'done' || cur.status === 'error')) { done = cur; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(done, 'job audio non terminé');
  assert.equal(done.status, 'done', done.error || '');
  assert.equal(done.outputs.length, 1);
  assert.equal(done.outputs[0].kind, 'audio');
  assert.equal(done.outputs[0].duration, null);
  assert.deepEqual(mock.submitBodies.at(-1).body, { quoteId: 'quote_audio_job', maximum: '0.071500' });
});


// ------------------------------------------------------------------ Google & ByteDance audio
const GOOGLE_MODEL = {
  id: 'gemini-3.8-flash-tts', name: 'Gemini 3.8 Flash TTS', provider: 'Google', modality: 'audio', status: 'active',
  description: 'Gemini 3.8 Flash TTS lets you turn scripts into spoken audio.', publishedModes: ['text-to-speech'],
  rates: [{ label: 'text to speech · Output', amount: '0.009200', currency: 'USD', unit: 'minute' }],
};
const GOOGLE_RUNTIME = {
  model: 'gemini-3.8-flash-tts', processingAvailable: true, modes: [
    { mode: 'text-to-speech', schema: { type: 'object', required: [], properties: {
      turns: { anyOf: [{ type: 'array', items: { type: 'object' } }, { type: 'null' }] },
      prompt: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Verbatim text for single-speaker speech.' },
      voice: { type: 'string', enum: ['Kore', 'Puck', 'Charon'], default: 'Kore' },
      style_instructions: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    } } },
  ],
};
const SEED10_MODEL = {
  id: 'seed-audio-1.0', name: 'Seed Audio 1.0', provider: 'ByteDance', modality: 'audio', status: 'active',
  description: 'Seed Audio 1.0 lets you generate audio from a description.', publishedModes: ['text-to-audio'],
  rates: [{ label: 'text to audio', amount: '1.594000', currency: 'USD', unit: 'example run', reference: { assumptions: ['output format: mp3', '600s output audio'] } }],
};
const SEED10_RUNTIME = {
  model: 'seed-audio-1.0', processingAvailable: true, modes: [
    { mode: 'text-to-audio', schema: { type: 'object', required: ['prompt'], properties: {
      prompt: { type: 'string', maxLength: 10000 },
      voice: { anyOf: [{ type: 'string', enum: ['stokie_en', 'vivi_mixed_en_zh_ja_es_id'] }, { type: 'string', 'x-asset-kind': 'voice' }, { type: 'null' }] },
      image_id: { anyOf: [{ type: 'string', format: 'uuid', 'x-asset-kind': 'image' }, { type: 'null' }] },
      audio_ids: { type: 'array', maxItems: 3, items: { type: 'string', format: 'uuid', 'x-asset-kind': 'audio' } },
      speed: { type: 'number', default: 1, minimum: 0.5, maximum: 2 },
    } } },
  ],
};
const SEED15_MODEL = {
  id: 'seed-audio-1.5', name: 'Seed Audio 1.5', provider: 'ByteDance', modality: 'audio', status: 'active',
  description: 'Seed Audio 1.5 lets you generate audio from a description.', publishedModes: ['reference-to-audio', 'separate-audio', 'text-to-audio', 'video-dubbing'],
  rates: [
    { label: 'text to audio · base', amount: '0.300000', currency: 'USD', unit: 'output audio minute' },
    { label: 'reference to audio · with_video', amount: '1.350000', currency: 'USD', unit: 'output audio minute' },
    { label: 'reference to audio · base', amount: '0.225000', currency: 'USD', unit: 'output audio minute' },
    { label: 'separate audio · base', amount: '0.108000', currency: 'USD', unit: 'output track minute' },
    { label: 'video dubbing · base', amount: '0.900000', currency: 'USD', unit: 'output audio minute' },
  ],
};
const SEED15_RUNTIME = {
  model: 'seed-audio-1.5', processingAvailable: true, modes: [
    { mode: 'text-to-audio', schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string', maxLength: 10000 }, include: { type: 'array', items: { type: 'string', enum: ['subtitles.srt'] } }, output_format: { type: 'string', enum: ['wav', 'mp3'], default: 'wav' } } } },
    { mode: 'separate-audio', schema: { type: 'object', required: ['prompt', 'audio_id'], properties: { prompt: { type: 'string' }, audio_id: { type: 'string', format: 'uuid', 'x-asset-kind': 'audio' } } } },
    { mode: 'reference-to-audio', schema: { type: 'object', required: ['prompt'], properties: {
      prompt: { type: 'string' },
      image_id: { type: 'string', format: 'uuid', 'x-asset-kind': 'image' },
      video_id: { type: 'string', format: 'uuid', 'x-asset-kind': 'video' },
      audio_references: { type: 'array', maxItems: 6, items: { oneOf: [{ type: 'object', required: ['audio_id'], properties: { audio_id: { type: 'string', format: 'uuid', 'x-asset-kind': 'audio' } } }] } },
    } } },
    { mode: 'video-dubbing', schema: { type: 'object', required: ['video_id', 'target_language'], properties: {
      video_id: { type: 'string', format: 'uuid', 'x-asset-kind': 'video' },
      target_language: { type: 'string', enum: ['fr', 'en', 'es', 'pt-BR'] },
    } } },
  ],
};

test('Wivy catalogue pagination: Google Gemini TTS and ByteDance Seed Audio modes are exposed', async () => {
  reset();
  mock.pages = {
    '': { data: { items: [ELEVEN_MODEL, GOOGLE_MODEL], nextCursor: 'page2' } },
    page2: { data: { items: [SEED10_MODEL, SEED15_MODEL], nextCursor: null } },
  };
  mock.runtimes = { 'gemini-3.8-flash-tts': GOOGLE_RUNTIME, 'seed-audio-1.0': SEED10_RUNTIME, 'seed-audio-1.5': SEED15_RUNTIME };
  const p = provider();
  const c = await p.catalog();
  assert.equal(c.ok, true, c.error);
  assert.ok(mock.calls.some((x) => x.path === '/api/v1/models' && x.url.includes('cursor=page2')), 'la deuxième page doit être lue');
  const ids = c.models.map((m) => m.id);
  assert.ok(ids.includes('api_wivytest1:gemini-3.8-flash-tts@text-to-speech'));
  assert.ok(ids.includes('api_wivytest1:seed-audio-1.0@text-to-audio'));
  for (const mode of ['text-to-audio', 'separate-audio', 'reference-to-audio', 'video-dubbing']) assert.ok(ids.includes(`api_wivytest1:seed-audio-1.5@${mode}`), mode);

  const google = c.models.find((m) => m.model === 'gemini-3.8-flash-tts');
  assert.equal(google.label, 'Gemini 3.8 Flash TTS · Synthèse vocale');
  assert.deepEqual(google.price, { amount: 0.0092, per: 'minute', unit: '$' });
  assert.deepEqual(google.caps.voices, ['Kore', 'Puck', 'Charon']);
  assert.equal(google.caps.defaultVoice, 'Kore');
  assert.equal(google.caps.engine, 'google');
  assert.equal(google.caps.requiresPrompt, true);

  const seed10 = c.models.find((m) => m.model === 'seed-audio-1.0');
  assert.equal(seed10.label, 'Seed Audio 1.0 · Audio depuis description');
  assert.deepEqual(seed10.price, { amount: 0.002657, per: 'second', unit: '$' });
  assert.deepEqual(seed10.caps.voices, ['stokie_en', 'vivi_mixed_en_zh_ja_es_id']);
  assert.deepEqual(seed10.caps.refs.audio, { max: 3 });
  assert.deepEqual(seed10.caps.refs.image, { max: 1, mode: 'reference', minImages: 0 });
  assert.equal(seed10.caps.engine, 'bytedance');

  const seed15 = (mode) => c.models.find((m) => m.model === 'seed-audio-1.5' && m.caps.wivy.mode === mode);
  assert.deepEqual(seed15('text-to-audio').price, { amount: 0.3, per: 'minute', unit: '$' });
  assert.equal(seed15('text-to-audio').caps.requiresPrompt, true);
  assert.deepEqual(seed15('separate-audio').price, { amount: 0.108, per: 'minute', unit: '$' });
  assert.deepEqual(seed15('separate-audio').caps.refs.audio, { max: 1, min: 1 });
  assert.deepEqual(seed15('video-dubbing').price, { amount: 0.9, per: 'minute', unit: '$' });
  assert.equal(seed15('video-dubbing').caps.requiresPrompt, false);
  assert.deepEqual(seed15('video-dubbing').caps.refs.video, { max: 1, min: 1 });
  assert.deepEqual(seed15('video-dubbing').caps.targetLanguages, ['fr', 'en', 'es', 'pt-BR']);
  assert.equal(seed15('video-dubbing').caps.defaultTargetLang, 'fr');
  const ref = seed15('reference-to-audio');
  assert.deepEqual(ref.price, { amount: 0.225, per: 'minute', unit: '$' });
  assert.equal(ref.caps.refs.image.max, 1); assert.equal(ref.caps.refs.video.max, 1); assert.equal(ref.caps.refs.audio.max, 6);
  assert.deepEqual(ref.caps.refs.anyOf, [['image', 'video', 'audio']]);
  const chkEmpty = shared.checkRefs({ caps: ref.caps, label: 'Seed Audio 1.5', items: [], strictDurations: true });
  assert.ok(chkEmpty.errors.some((e) => /exige au moins une référence/.test(e)), JSON.stringify(chkEmpty.errors));
});

test('Google TTS and ByteDance Seed Audio quotes map their real schema fields', async () => {
  reset();
  mock.pages = {
    '': { data: { items: [GOOGLE_MODEL], nextCursor: 'page2' } },
    page2: { data: { items: [SEED15_MODEL], nextCursor: null } },
  };
  mock.runtimes = { 'gemini-3.8-flash-tts': GOOGLE_RUNTIME, 'seed-audio-1.5': SEED15_RUNTIME };
  const p = provider();
  const c = await p.catalog();
  mock.calls = []; mock.quoteBodies = []; mock.uploads = [];
  mock.quoteMax = '0.012000'; mock.quoteId = 'quote_google_1';
  const google = c.models.find((m) => m.model === 'gemini-3.8-flash-tts');
  const qg = await p.quotePlan({ model: google, prompt: 'Bonjour le monde', params: { voice: 'Puck' }, items: [], finalPrompt: 'Bonjour le monde' });
  assert.equal(qg.kind, 'audio');
  assert.equal(qg.voice, 'Puck');
  assert.deepEqual(mock.quoteBodies[0], { model: 'gemini-3.8-flash-tts', mode: 'text-to-speech', input: { prompt: 'Bonjour le monde', voice: 'Puck' } });

  // ByteDance separate-audio: audio reference uploaded through signed storage and mapped to audio_id.
  const asset = store.addAsset(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]), { name: 'voix.mp3' });
  const separate = c.models.find((m) => m.id === 'api_wivytest1:seed-audio-1.5@separate-audio');
  mock.uploads = []; mock.quoteBodies = [];
  await p.quotePlan({ model: separate, prompt: 'Sépare la voix et la musique', params: {}, items: [{ assetId: asset.id, kind: 'audio', role: 'auto', name: 'voix.mp3' }], finalPrompt: 'Sépare la voix et la musique' });
  assert.equal(mock.uploads.length, 1);
  assert.equal(mock.uploads[0].alloc.kind, 'audio');
  const upId = mock.uploads[0].alloc.id;
  assert.deepEqual(mock.quoteBodies[0], { model: 'seed-audio-1.5', mode: 'separate-audio', input: { prompt: 'Sépare la voix et la musique', audio_id: upId } });

  // ByteDance reference-to-audio: audio_references is a list of objects { audio_id }.
  const ref = c.models.find((m) => m.id === 'api_wivytest1:seed-audio-1.5@reference-to-audio');
  mock.uploads = []; mock.quoteBodies = [];
  await p.quotePlan({ model: ref, prompt: 'Une voix douce et une musique légère', params: {}, items: [{ assetId: asset.id, kind: 'audio', role: 'auto', name: 'voix.mp3' }], finalPrompt: 'Une voix douce et une musique légère' });
  const up2 = mock.uploads[0].alloc.id;
  assert.deepEqual(mock.quoteBodies[0], { model: 'seed-audio-1.5', mode: 'reference-to-audio', input: { prompt: 'Une voix douce et une musique légère', audio_references: [{ audio_id: up2 }] } });
});

test('audio prices per minute display correctly', async () => {
  const util = await import('../src/util.js');
  const google = { kind: 'audio', provider: 'api_wivytest1', price: { amount: 0.0092, per: 'minute', unit: '$' } };
  assert.equal(util.priceLabel(google), '0,009 $/min');
  const est = util.estimate(google, {});
  assert.match(est.label, /0,009 \$ \/ min/);
  assert.equal(est.rate, true);
});
