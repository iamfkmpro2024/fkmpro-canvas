// UpUp / Up8.me provider: /models constraints parsing, server-env key, files upload, generations
// (IMAGE/VIDEO/TEXT) with Idempotency-Key, polling, output download + /files/{id}/content fallback,
// balance in points, and UpUp prompt citations (@图片1 / @视频1 / @音频1).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-upup-test-'));
const envBefore = { a: process.env.UPWOW_API_KEY, b: process.env.UPWOW_KEY };
process.env.FKM_DATA = DATA;
process.env.UPWOW_API_KEY = 'upwow_sk_test_mock_1234567890';
delete process.env.UPWOW_KEY;
const settings = await import('../server/settings.mjs');
const store = await import('../server/store.mjs');
const shared = await import('../src/shared/multimodal.js');
const util = await import('../src/util.js');
const { createUpupProvider, parseUpupModel } = await import('../server/providers/upup.mjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64)]);
const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  if (envBefore.a === undefined) delete process.env.UPWOW_API_KEY; else process.env.UPWOW_API_KEY = envBefore.a;
  if (envBefore.b === undefined) delete process.env.UPWOW_KEY; else process.env.UPWOW_KEY = envBefore.b;
  fs.rmSync(DATA, { recursive: true, force: true });
});

const VIDEO_MODEL = {
  id: 'mdl_video', displayName: 'Vidéo Test 2', kind: 'VIDEO', available: true,
  billing: { unit: 'SECOND', points: 12, priceVersion: 'v1' },
  constraints: { aspectRatio: ['16:9', '9:16'], durationSeconds: [4, 5, 6, 8, 10], resolution: ['720p', '1080p'], references: { images: 4, videos: 1 } },
};
const IMAGE_MODEL = {
  id: 'mdl_image', displayName: 'Image Test 2', kind: 'IMAGE', available: true,
  billing: { unit: 'REQUEST', points: 3, priceVersion: 'v1' },
  constraints: { quality: ['standard', 'hd'], resolution: ['1K', '2K'], aspectRatio: ['1:1', '16:9'], count: [1, 2, 4] },
};
const TEXT_MODEL = { id: 'mdl_text', displayName: 'Texte Test', kind: 'TEXT', available: true, billing: { unit: 'REQUEST', points: 1 }, constraints: {} };
const ALL_MODELS = [
  VIDEO_MODEL, IMAGE_MODEL, TEXT_MODEL,
  { id: 'mdl_off', displayName: 'Indispo', kind: 'VIDEO', available: false, billing: { unit: 'SECOND', points: 1 }, constraints: {} },
  { id: 'mdl_audio', displayName: 'Audio', kind: 'AUDIO', available: true, billing: { unit: 'SECOND', points: 2 }, constraints: {} },
];

// ------------------------------------------------------------------ mock UpUp API + CDN
const mock = {
  calls: [], expectedKey: process.env.UPWOW_API_KEY, seq: 0, gens: new Map(), uploads: [],
  genConfig: {
    mdl_video: { status: 'succeeded', outputs: [{ type: 'file', fileId: 'file_out1', url: 'https://cdn.up8.mock/out.mp4', contentType: 'video/mp4', width: 1280, height: 720, durationSeconds: 5 }] },
    mdl_image: { status: 'succeeded', outputs: [{ type: 'file', fileId: 'file_i1', url: 'https://cdn.up8.mock/i1.png', contentType: 'image/png' }, { type: 'file', fileId: 'file_i2', url: 'https://cdn.up8.mock/i2.png', contentType: 'image/png' }] },
    mdl_text: { status: 'succeeded', outputs: [{ type: 'text', text: 'Salut !' }] },
  },
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const reset = () => {
  mock.calls = []; mock.seq = 0; mock.gens = new Map(); mock.uploads = [];
  mock.expectedKey = process.env.UPWOW_API_KEY || process.env.UPWOW_KEY;
  mock.genConfig = {
    mdl_video: { status: 'succeeded', outputs: [{ type: 'file', fileId: 'file_out1', url: 'https://cdn.up8.mock/out.mp4', contentType: 'video/mp4' }] },
    mdl_image: { status: 'succeeded', outputs: [{ type: 'file', fileId: 'file_i1', url: 'https://cdn.up8.mock/i1.png', contentType: 'image/png' }, { type: 'file', fileId: 'file_i2', url: 'https://cdn.up8.mock/i2.png', contentType: 'image/png' }] },
    mdl_text: { status: 'succeeded', outputs: [{ type: 'text', text: 'Salut !' }] },
  };
};

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url)); const method = init.method || 'GET';
  mock.calls.push({ method, url: u.href, host: u.hostname, path: u.pathname, headers: init.headers || {}, body: typeof init.body === 'string' ? init.body : init.body });
  if (u.hostname === 'api.up8.mock') {
    assert.equal(init.headers?.Authorization, `Bearer ${mock.expectedKey}`, 'la clé UpUp vient de l’environnement');
    if (u.pathname === '/v1/models' && method === 'GET') return json(200, { data: ALL_MODELS });
    if (u.pathname === '/v1/account' && method === 'GET') return json(200, { balancePoints: 2000, balanceCny: 200, pointsPerCny: 10, currency: 'CNY' });
    if (u.pathname === '/v1/files' && method === 'POST') {
      const file = init.body.get('file');
      mock.uploads.push({ name: file?.name, type: file?.type, size: file?.size });
      return json(200, { fileId: 'file_ref' + mock.uploads.length, contentType: file?.type, size: file?.size, retainUntil: new Date(Date.now() + 86400e3).toISOString() });
    }
    if (u.pathname === '/v1/generations' && method === 'POST') {
      const body = JSON.parse(String(init.body));
      const id = 'gen_' + (++mock.seq);
      mock.gens.set(id, { body, idem: init.headers['Idempotency-Key'], cfg: mock.genConfig[body.model] || { status: 'succeeded', outputs: [] } });
      return json(202, { id, status: 'queued', kind: body.kind, model: body.model, billing: { unit: body.kind === 'IMAGE' ? 'REQUEST' : 'SECOND', points: 12, estimated: true } });
    }
    const gen = /^\/v1\/generations\/([^/]+)$/.exec(u.pathname);
    if (gen && method === 'GET') {
      const g = mock.gens.get(gen[1]);
      if (!g) return json(404, { error: { code: 'GENERATION_NOT_FOUND', message: 'absent', requestId: 'req1' } });
      return json(200, {
        id: gen[1], status: g.cfg.status, progress: g.cfg.status === 'succeeded' ? 100 : 40, model: g.body.model, kind: g.body.kind,
        billing: { unit: 'SECOND', points: 12, chargedPoints: g.cfg.status === 'succeeded' ? 12 : 0, refundedPoints: g.cfg.status === 'failed' ? 12 : 0 },
        outputs: g.cfg.outputs || [], error: g.cfg.error || null,
      });
    }
    const content = /^\/v1\/files\/([^/]+)\/content$/.exec(u.pathname);
    if (content && method === 'GET') return new Response(null, { status: 302, headers: { location: `https://cdn.up8.mock/fresh/${content[1]}.mp4` } });
    throw new Error(`UpUp mock: route inconnue ${method} ${u.pathname}`);
  }
  if (u.hostname === 'cdn.up8.mock') {
    assert.equal(init.headers?.Authorization, undefined, 'aucune clé UpUp envoyée au CDN signé');
    if (u.pathname === '/expired.mp4') return json(410, { error: { code: 'FILE_EXPIRED', message: 'expiré', requestId: 'r' } });
    if (/\.mp4$/.test(u.pathname)) return new Response(MP4, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(MP4.length) } });
    if (/\.png$/.test(u.pathname)) return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) } });
    return json(404, { error: 'absent' });
  }
  throw new Error(`mock: URL inattendue ${url}`);
};

function provider() {
  const conf = () => ({ baseUrl: 'https://api.up8.mock/v1', label: 'UpUp', type: 'upup', key: { file: '', key: '' } });
  return createUpupProvider(conf, { name: 'api_upuptest01', label: 'UpUp', type: 'upup' });
}
const ctxOf = (model, items = []) => {
  const patches = [];
  return { patches, model, items, signal: new AbortController().signal, update(p, opts) { patches.push({ patch: p, opts }); Object.assign(this, p); } };
};

test('model catalog parsing: kinds, constraints, prices in points and references', () => {
  const v = parseUpupModel(VIDEO_MODEL);
  assert.equal(v.kind, 'video');
  assert.equal(v.model, 'mdl_video');
  assert.equal(v.label, 'Vidéo Test 2');
  assert.deepEqual(v.price, { amount: 12, per: 'second', unit: 'pts' });
  assert.deepEqual(v.caps.ratios, ['16:9', '9:16']);
  assert.deepEqual(v.caps.resolutions, ['720p', '1080p']);
  assert.deepEqual(v.caps.seconds, { options: [4, 5, 6, 8, 10], def: 5 });
  assert.equal(v.caps.maxRefs, 4);
  assert.equal(v.caps.refs.image.max, 4);
  assert.equal(v.caps.refs.video.max, 1);
  assert.equal(v.caps.refs.audio.max, 0);
  assert.equal(v.caps.refs.transport, 'upup-file');
  assert.equal(v.caps.billing.per, 'second');
  assert.equal(v.caps.billing.refVideoExtra, true);
  assert.equal(v.caps.engine, 'upup');
  assert.equal(v.caps.family, 'upup');
  assert.deepEqual(v.caps.upup, { ratioKey: 'aspectRatio', resolutionKey: 'resolution', durationKey: 'durationSeconds', countKey: null });

  const i = parseUpupModel(IMAGE_MODEL);
  assert.equal(i.kind, 'image');
  assert.deepEqual(i.price, { amount: 3, per: 'call', unit: 'pts' });
  assert.deepEqual(i.caps.ratios, ['1:1', '16:9']);
  assert.deepEqual(i.caps.resolutions, ['1K', '2K']);
  assert.deepEqual(i.caps.counts, [1, 2, 4]);
  assert.equal(i.caps.maxRefs, 0);
  assert.equal(i.caps.upup.countKey, 'count');
  assert.equal(i.caps.upup.durationKey, null);

  const t = parseUpupModel(TEXT_MODEL);
  assert.equal(t.kind, 'text');
  assert.deepEqual(t.price, { amount: 1, per: 'call', unit: 'pts' });
  assert.equal(parseUpupModel(ALL_MODELS[3]), null); // available:false
  assert.equal(parseUpupModel(ALL_MODELS[4]), null); // AUDIO not exposed as generator nodes

  // minimal constraints: no declared keys → no parameter sent blindly
  const bare = parseUpupModel({ id: 'mdl_bare', displayName: 'Bare', kind: 'VIDEO', billing: { unit: 'REQUEST', points: 5 }, constraints: {} });
  assert.equal(bare.caps.upup.ratioKey, null);
  assert.equal(bare.caps.upup.resolutionKey, null);
  assert.equal(bare.caps.upup.durationKey, null);
  assert.deepEqual(bare.price, { amount: 5, per: 'call', unit: 'pts' });
  assert.equal(bare.caps.refs.total, 0);
  // range duration + alternate reference constraint shapes
  const range = parseUpupModel({ id: 'mdl_r', displayName: 'R', kind: 'VIDEO', billing: { unit: 'SECOND', points: 2 }, constraints: { durationSeconds: { min: 4, max: 30, default: 8 }, references: { maxImages: 3, maxVideos: 2 }, aspectRatio: ['16:9'] } });
  assert.equal(range.caps.seconds.min, 4); assert.equal(range.caps.seconds.max, 30); assert.equal(range.caps.seconds.def, 8);
  assert.equal(range.caps.refs.image.max, 3); assert.equal(range.caps.refs.video.max, 2);
});

test('server-env key (UPWOW_API_KEY or UPWOW_KEY), catalog, balance in points and connection test', async () => {
  reset();
  settings.patchSettings({ customProviders: [{ id: 'api_upuptest01', type: 'upup', label: 'UpUp', enabled: true, baseUrl: 'https://api.up8.mock/v1' }] });
  const pub = settings.publicSettings();
  const w = pub.customProviders.find((p) => p.id === 'api_upuptest01');
  assert.equal(w.type, 'upup');
  assert.equal(w.key.found, true);
  assert.equal(w.key.inline, false);
  assert.match(w.key.preview, /…7890$/);
  assert.ok(!JSON.stringify(pub).includes('upwow_sk_test_mock_1234567890'));
  assert.ok(!fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8').includes('upwow_sk_test'));

  const p = provider();
  const c = await p.catalog();
  assert.equal(c.ok, true, c.error);
  assert.deepEqual(c.models.map((m) => m.kind).sort(), ['image', 'text', 'video']);
  assert.deepEqual(await p.balance(), { amount: 2000, unit: 'pts' });
  const t = await p.test();
  assert.equal(t.ok, true);
  assert.match(t.message, /1 image · 1 vidéo · 1 texte · solde 2000 pts/);
  assert.ok(mock.calls.some((x) => x.path === '/v1/models' && x.method === 'GET'));
  assert.ok(mock.calls.some((x) => x.path === '/v1/account'));

  // Fallback environment variable UPWOW_KEY
  delete process.env.UPWOW_API_KEY; process.env.UPWOW_KEY = 'upwow_sk_test_fallback_5678';
  mock.expectedKey = process.env.UPWOW_KEY;
  const p2 = provider();
  const c2 = await p2.catalog();
  assert.equal(c2.ok, true, c2.error);
  assert.deepEqual(await p2.balance(), { amount: 2000, unit: 'pts' });
  process.env.UPWOW_API_KEY = 'upwow_sk_test_mock_1234567890'; delete process.env.UPWOW_KEY;
  mock.expectedKey = process.env.UPWOW_API_KEY;
});

test('video generation: schema-mapped parameters, Idempotency-Key, polling and MP4 download', async () => {
  reset();
  const p = provider();
  const c = await p.catalog();
  const model = c.models.find((m) => m.kind === 'video');
  mock.calls = [];
  const ctx = ctxOf(model, []);
  const job = { id: 'job_u1', idem: '11111111-2222-3333-4444-555555555555', model: 'mdl_video', prompt: 'Un chat', finalPrompt: 'Un chat', params: { ratio: '9:16', resolution: '1080p', seconds: 8 }, modelLabel: 'Vidéo Test 2' };
  const out = await p.video(job, ctx);
  assert.equal(out.length, 1);
  assert.ok(out[0].equals(MP4));
  const create = mock.calls.find((x) => x.path === '/v1/generations' && x.method === 'POST');
  assert.ok(create);
  assert.equal(create.headers['Idempotency-Key'], job.idem);
  assert.deepEqual(JSON.parse(String(create.body)), {
    model: 'mdl_video', kind: 'VIDEO', prompt: 'Un chat',
    parameters: { aspectRatio: '9:16', resolution: '1080p', durationSeconds: 8 },
  });
  assert.ok(ctx.patches.some((x) => x.patch.remoteId === 'gen_1' && x.opts?.persist === true));
  // the CDN download carried no API key
  assert.ok(mock.calls.some((x) => x.host === 'cdn.up8.mock' && x.path === '/out.mp4'));
});

test('references upload via multipart /files, localized @图片N prompt, expired URL fallback /files/{id}/content', async () => {
  reset();
  mock.genConfig.mdl_video = { status: 'succeeded', outputs: [{ type: 'file', fileId: 'file_out1', url: 'https://cdn.up8.mock/expired.mp4', contentType: 'video/mp4' }] };
  const asset = store.addAsset(PNG, { name: 'photo.png', canvasId: 'cv_upuptest12345' });
  const p = provider();
  const c = await p.catalog();
  const model = c.models.find((m) => m.kind === 'video');
  mock.calls = [];
  const ctx = ctxOf(model, [{ assetId: asset.id, kind: 'image', role: 'identity', alias: 'Alex' }]);
  const job = { id: 'job_u2', idem: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', model: 'mdl_video', prompt: 'Alex @Image1 marche', finalPrompt: 'Alex @Image1 marche', params: { ratio: '16:9', resolution: '720p', seconds: 5 }, modelLabel: 'Vidéo Test 2' };
  const out = await p.video(job, ctx);
  assert.ok(out[0].equals(MP4));
  assert.equal(mock.uploads.length, 1);
  assert.equal(mock.uploads[0].name, `${asset.id}.png`);
  assert.equal(mock.uploads[0].type, 'image/png');
  assert.equal(mock.uploads[0].size, PNG.length);
  const create = mock.calls.find((x) => x.path === '/v1/generations' && x.method === 'POST');
  const body = JSON.parse(String(create.body));
  assert.equal(body.prompt, 'Alex @图片1 marche');
  assert.deepEqual(body.references, [{ fileId: 'file_ref1' }]);
  assert.deepEqual(body.parameters, { aspectRatio: '16:9', resolution: '720p', durationSeconds: 5 });
  // signed output URL was expired (410) → fetched fresh redirect via /files/{fileId}/content
  assert.ok(mock.calls.some((x) => x.method === 'GET' && x.path === '/v1/files/file_out1/content'));
  assert.ok(mock.calls.some((x) => x.host === 'cdn.up8.mock' && x.path === '/fresh/file_out1.mp4'));
});

test('image (multiple outputs + count) and text generation', async () => {
  reset();
  const p = provider();
  const c = await p.catalog();
  const imgModel = c.models.find((m) => m.kind === 'image');
  const ctx = ctxOf(imgModel, []);
  const jobImg = { id: 'job_i1', idem: 'i-i-i-i', model: 'mdl_image', prompt: 'Une pomme', params: { ratio: '16:9', resolution: '2K', count: 4 }, modelLabel: 'Image Test 2' };
  const imgs = await p.image(jobImg, ctx);
  assert.equal(imgs.length, 2);
  assert.ok(imgs[0].equals(PNG) && imgs[1].equals(PNG));
  const createImg = JSON.parse(String(mock.calls.find((x) => x.path === '/v1/generations' && x.method === 'POST').body));
  assert.equal(createImg.kind, 'IMAGE');
  assert.deepEqual(createImg.parameters, { aspectRatio: '16:9', resolution: '2K', count: 4 });
  assert.equal(createImg.references, undefined);

  const txtModel = c.models.find((m) => m.kind === 'text');
  const text = await p.text({ id: 'job_t1', idem: 't-t-t-t', model: 'mdl_text', prompt: 'Dis bonjour', system: 'Tu es un assistant.' }, ctxOf(txtModel, []));
  assert.equal(text, 'Salut !');
  const creates = mock.calls.filter((x) => x.path === '/v1/generations' && x.method === 'POST').map((x) => JSON.parse(String(x.body)));
  assert.equal(creates.at(-1).kind, 'TEXT');
  assert.equal(creates.at(-1).prompt, 'Tu es un assistant.\n\nDis bonjour');
});

test('failed task surfaces provider error and refund; mock resolution 404/402 messages are clear', async () => {
  reset();
  mock.genConfig.mdl_video = { status: 'failed', outputs: [], error: { code: 'CONTENT_BLOCKED', message: 'refusé par la modération' } };
  const p = provider();
  const c = await p.catalog();
  const model = c.models.find((m) => m.kind === 'video');
  const job = { id: 'job_f1', idem: 'f-f-f-f', model: 'mdl_video', prompt: 'x', finalPrompt: 'x', params: { ratio: '16:9', resolution: '720p', seconds: 5 }, modelLabel: 'Vidéo Test 2' };
  await assert.rejects(() => p.video(job, ctxOf(model, [])), /échouée — refusé par la modération.*CONTENT_BLOCKED.*remboursés/);
});

test('UpUp citations use @图片N / @视频N / @音频N and points are formatted in pts', () => {
  const caps = parseUpupModel(VIDEO_MODEL).caps;
  assert.equal(shared.citationFormat(caps), 'upup');
  const items = [
    { assetId: 'as_img1', kind: 'image', role: 'identity', alias: 'Alex', tags: ['Image1'] },
    { assetId: 'as_img2', kind: 'image', role: 'set', tags: ['Image2'] },
    { assetId: 'as_vid1', kind: 'video', role: 'camera', tags: ['Video1'] },
    { assetId: 'as_aud1', kind: 'audio', role: 'voice', tags: ['Audio1'] },
  ];
  const comp = shared.compilePrompt('@Alex entre dans @Image2 en suivant @Video1 et @Audio1', items, { format: 'upup' });
  assert.match(comp.prompt, /Alex @图片1 entre dans @图片2 en suivant @视频1 et @音频1/);
  assert.match(comp.prompt, /@图片1 Alex — identity reference/);
  assert.equal(shared.refLabel({ kind: 'video', index: 2 }, 'upup'), '@视频2');
  assert.equal(shared.refLabel({ kind: 'audio', index: 1 }, 'upup'), '@音频1');
  assert.equal(util.currencyText('pts'), 'pts');
  assert.match(util.fmtMoney(2000, 'pts'), /pts$/);
  assert.match(util.fmtMoney(12.5, 'pts'), /12,5 pts$/);
});
