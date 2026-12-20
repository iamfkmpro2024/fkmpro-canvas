// Zhiying AI provider (Canvas Generation API): catalog, /v1/usage balance, /v1/files upload,
// POST /v1/generations + task polling + result download, and type migration from GoodAPI.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-zhiying-test-'));
process.env.FKM_DATA = DATA;
const settings = await import('../server/settings.mjs');
const { createZhiyingProvider } = await import('../server/providers/zhiying.mjs');
const shared = await import('../src/shared/multimodal.js');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64)]);
const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; fs.rmSync(DATA, { recursive: true, force: true }); });

function json(status, body) { return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }); }
const MODELS = {
  object: 'list',
  data: [
    { id: 'gpt-image-2-line1', media_type: 'image', display_name: 'GPT-Image-2-专线1', status: 'available', default_size: '1K', default_aspect_ratio: '1:1', sizes: { '1K': { points_per_generation: 10 }, '2K': { points_per_generation: 15 } }, aspect_ratios: ['1:1', '16:9'], reference_limits: { images: 4, videos: 0, audios: 0 }, prompt_max: 5000, billing_mode: 'per_generation', create_endpoint: '/v1/generations' },
    { id: 'seedance-2.6-line3', media_type: 'video', display_name: 'seedance 2.6-专线3（特价）', status: 'available', default_resolution: '720p', default_duration: 5, resolutions: { '720p': { durations: [4, 5, 6], points_per_generation: 258 } }, aspect_ratios: ['16:9', '9:16'], reference_limits: { images: 10, videos: 0, audios: 5, total: 15 }, prompt_max: 15000, billing_mode: 'per_generation', create_endpoint: '/v1/seedance26-line3/generations' },
    { id: 'kling-4.5', media_type: 'video', display_name: '可灵 Kling 4.5', status: 'maintenance', resolutions: { '480p': { durations: [3, 4, 5], points_per_generation: 198 } }, aspect_ratios: ['auto', '16:9'], reference_limits: { images: 10 }, pricing: { bands: [{ resolution: '480p', points: 198 }] } },
  ],
};

test('catalog parses image/video metadata, prices, refs and disabled statuses', async () => {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    assert.equal(u.origin, 'https://zhi.mock');
    assert.match(init.headers.Authorization, /^Bearer sk-zhi-test/);
    if (u.pathname === '/v1/models') return json(200, MODELS);
    if (u.pathname === '/v1/usage') return json(200, { object: 'usage', balance_points: 448, api_tasks: { active: 0 } });
    throw new Error(`unexpected ${u.pathname}`);
  };
  const p = createZhiyingProvider(() => ({ baseUrl: 'https://zhi.mock', key: { file: '', key: 'sk-zhi-test-123456' } }), { name: 'api_z', label: 'Zhi', type: 'zhiying' });
  const c = await p.catalog();
  assert.equal(c.ok, true, c.error);
  assert.equal(c.models.length, 3);
  const img = c.models.find((m) => m.model === 'gpt-image-2-line1');
  assert.equal(img.kind, 'image');
  assert.equal(img.disabled, false);
  assert.equal(img.label, 'GPT Image 2 · Ligne 1');
  assert.deepEqual(img.price.tiers, { '1K': 10, '2K': 15 });
  assert.deepEqual(img.caps.resolutions, ['1K', '2K']);
  assert.equal(img.caps.maxRefs, 4);
  assert.equal(img.caps.zhi.createEndpoint, '/v1/generations');
  const vid = c.models.find((m) => m.model === 'seedance-2.6-line3');
  assert.equal(vid.kind, 'video');
  assert.equal(vid.label, 'Seedance 2.6 · Ligne 3');
  assert.equal(vid.price.amount, 258);
  assert.equal(vid.price.per, 'call');
  assert.deepEqual(vid.price.tiers, { '720p': 258 });
  assert.deepEqual(vid.caps.seconds, { min: 4, max: 6, step: 1, def: 5 });
  assert.deepEqual(vid.caps.ratios, ['16:9', '9:16']);
  assert.equal(vid.caps.refs.image.max, 10);
  assert.equal(vid.caps.refs.audio.max, 5);
  assert.equal(vid.caps.refs.total, 15);
  assert.equal(vid.caps.refs.transport, 'zhiying-file');
  assert.equal(vid.caps.zhi.createEndpoint, '/v1/seedance26-line3/generations');
  const kling = c.models.find((m) => m.model === 'kling-4.5');
  assert.equal(kling.disabled, true); // maintenance models stay in the catalog but disabled
  assert.deepEqual(kling.caps.ratios, ['16:9']); // 'auto' filtered out
  assert.deepEqual(await p.balance(), { amount: 448, unit: 'cr Zhi' });
  const t = await p.test();
  assert.equal(t.ok, true);
  assert.match(t.message, /1 modèles image · 1 vidéo · solde 448 pts/);
  // per-resolution video pricing support
  const cost = shared.videoCost({ price: { amount: 25, per: 'second', tiers: { '480p': 20, '720p': 25, '1080p': 35 } }, caps: {} }, 10, [], '1080p');
  assert.equal(cost.amount, 350);
});

test('image generation: reference upload, idempotent task creation, polling and download', async () => {
  let upload = null; let create = null; let polls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.origin === 'https://zhi.mock') assert.match(init.headers.Authorization, /^Bearer sk-zhi-test/);
    if (u.pathname === '/v1/files' && init.method === 'POST') {
      const file = init.body.get('file');
      upload = { name: file.name, type: file.type, size: file.size };
      return json(201, { object: 'file', id: 'file_abcdefghijklmnop', size: file.size });
    }
    if (u.pathname === '/v1/generations' && init.method === 'POST') {
      create = { headers: init.headers, body: JSON.parse(init.body) };
      return json(202, { id: 'image_task_1', task_id: 'image_task_1', status: 'queued' });
    }
    if (u.pathname === '/v1/generations/image_task_1') {
      polls++;
      return json(200, polls === 1 ? { id: 'image_task_1', status: 'processing' } : { id: 'image_task_1', status: 'succeeded', result_url: 'https://cdn.zhi.mock/result.png' });
    }
    if (u.origin === 'https://cdn.zhi.mock' && u.pathname === '/result.png') return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
  const p = createZhiyingProvider(() => ({ baseUrl: 'https://zhi.mock', key: { file: '', key: 'sk-zhi-test-123456' } }), { name: 'api_z', label: 'Zhi', type: 'zhiying' });
  const model = {
    id: 'api_z:gpt-image-2-line1', provider: 'api_z', model: 'gpt-image-2-line1', label: 'GPT Image 2 · Ligne 1', kind: 'image',
    caps: { ratios: ['1:1', '16:9'], resolutions: ['1K', '2K'], maxRefs: 4, zhi: { createEndpoint: '/v1/generations', defaultSize: '1K', defaultRatio: '1:1' } },
  };
  const job = { id: 'job_i', idem: '11111111-2222-3333-4444-555555555555', model: 'gpt-image-2-line1', prompt: 'Villa [Image 1]', params: { resolution: '2K', ratio: '16:9' }, remoteId: null };
  const updates = [];
  const ctx = {
    signal: new AbortController().signal, model,
    refs: [{ id: 'as_ref', kind: 'image', name: 'photo', buf: PNG, mime: 'image/png', ext: 'png' }],
    update(patch, opts) { updates.push({ patch, opts }); Object.assign(job, patch); },
  };
  const out = await p.image(job, ctx);
  assert.equal(out.length, 1);
  assert.ok(out[0].equals(PNG));
  assert.equal(upload.name, 'photo.png');
  assert.equal(upload.type, 'image/png');
  assert.equal(create.headers['Idempotency-Key'], job.idem);
  assert.equal(create.headers['X-Task-Urls'], '1');
  assert.deepEqual(create.body, { model: 'gpt-image-2-line1', prompt: 'Villa [Image 1]', size: '2K', aspect_ratio: '16:9', reference_images: ['file_abcdefghijklmnop'] });
  assert.equal(job.remoteId, 'image_task_1');
  assert.ok(updates.some((u) => u.patch.remoteId === 'image_task_1' && u.opts?.persist === true));
  assert.equal(polls, 2);
});

test('video generation: model endpoint, resolution/duration/ratio body, polling and download', async () => {
  let create = null; let polls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === '/v1/seedance26-line3/generations' && init.method === 'POST') {
      create = { headers: init.headers, body: JSON.parse(init.body) };
      return json(202, { id: 'video_sd26_task_1', task_id: 'video_sd26_task_1', status: 'queued' });
    }
    if (u.pathname === '/v1/generations/video_sd26_task_1') {
      polls++;
      return json(200, polls === 1 ? { id: 'video_sd26_task_1', status: 'processing', progress: 40 } : { id: 'video_sd26_task_1', status: 'succeeded', result_url: 'https://cdn.zhi.mock/v.mp4' });
    }
    if (u.origin === 'https://cdn.zhi.mock' && u.pathname === '/v.mp4') return new Response(MP4, { status: 200, headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
  const p = createZhiyingProvider(() => ({ baseUrl: 'https://zhi.mock', key: { file: '', key: 'sk-zhi-test-123456' } }), { name: 'api_z', label: 'Zhi', type: 'zhiying' });
  const model = {
    id: 'api_z:seedance-2.6-line3', provider: 'api_z', model: 'seedance-2.6-line3', label: 'Seedance 2.6 · Ligne 3', kind: 'video',
    caps: { ratios: ['16:9', '9:16'], resolutions: ['720p'], seconds: { min: 4, max: 6, step: 1, def: 5 }, refs: { image: { max: 10, mode: 'reference' }, video: { max: 0 }, audio: { max: 5 } }, zhi: { createEndpoint: '/v1/seedance26-line3/generations', defaultResolution: '720p', defaultDuration: 5, defaultRatio: '16:9', durationsByRes: { '720p': [4, 5, 6] } } },
  };
  const job = { id: 'job_v', idem: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', model: 'seedance-2.6-line3', finalPrompt: 'Un chat sur un toit', params: { resolution: '720p', seconds: 6, ratio: '9:16' }, remoteId: null };
  const ctx = { signal: new AbortController().signal, model, items: [], update(patch, opts) { Object.assign(job, patch); } };
  const out = await p.video(job, ctx);
  assert.equal(out.length, 1);
  assert.ok(out[0].equals(MP4));
  assert.equal(create.headers['Idempotency-Key'], job.idem);
  assert.deepEqual(create.body, { model: 'seedance-2.6-line3', prompt: 'Un chat sur un toit', resolution: '720p', duration: 6, aspect_ratio: '9:16' });
  assert.equal(job.remoteId, 'video_sd26_task_1');
  assert.equal(polls, 2);
});

test('changing a custom API from Compatible GoodAPI to Zhiying preserves its key (migration)', () => {
  const secret = 'sk-zhi-secret-1234567890';
  settings.patchSettings({ customProviders: [{ id: 'api_zhimig01', type: 'goodapi', label: 'Zhi', enabled: true, baseUrl: 'https://zhiyingai.org', keys: { image: { key: secret } } }] });
  const pub = settings.patchSettings({ customProviders: [{ id: 'api_zhimig01', type: 'zhiying', label: 'Zhi', enabled: true, baseUrl: 'https://zhiyingai.org' }] });
  const z = pub.customProviders[0];
  assert.equal(z.type, 'zhiying');
  assert.equal(z.key.found, true);
  assert.equal(z.key.inline, true);
  assert.ok(!JSON.stringify(pub).includes(secret));
});
