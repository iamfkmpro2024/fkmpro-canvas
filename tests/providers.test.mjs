// Provider behaviour under failures, with fetch stubbed in-process (no network, no credit spent).
// The property checked everywhere: a lost answer or a failed download never pays for a second generation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-providers-test-'));
process.env.FKM_DATA = DATA;
process.env.FKM_GOODAPI_IMAGE_KEY = 'sk-test0000000000000000000000';
process.env.FKM_GOODAPI_VIDEO_KEY = 'sk-test0000000000000000000000';
process.env.FKM_GUAGU_KEY = `sk-guagu-${'0'.repeat(48)}`;
fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({ providers: { goodapi: { baseUrl: 'https://goodapi.mock' }, guagu: { baseUrl: 'https://guagu.mock' } } }));

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64)]);
const TASK = `task_${'a1'.repeat(16)}`;

let goodapi; let guagu; let models;
let calls; let handler;
const realFetch = globalThis.fetch;
before(async () => {
  goodapi = await import('../server/providers/goodapi.mjs');
  guagu = await import('../server/providers/guagu.mjs');
  models = await import('../server/models.mjs');
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const call = { method: init.method || 'GET', host: u.host, path: u.pathname + u.search, idem: init.headers?.['Idempotency-Key'] };
    calls.push(call);
    return handler(call, init);
  };
});
after(() => { globalThis.fetch = realFetch; fs.rmSync(DATA, { recursive: true, force: true }); });
beforeEach(() => { calls = []; });

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const posts = () => calls.filter((c) => c.method === 'POST' && !/refresh/.test(c.path));
const ctx = (model) => ({ signal: new AbortController().signal, refs: [], model, update() {} });
const imgJob = (model) => ({ id: 'job_t', model, prompt: 'une villa', params: { ratio: '1:1', resolution: '1K', count: 1 }, idem: 'idem-1' });

test('GoodAPI: a failed result download is never answered by a new paid generation', async () => {
  handler = (c) => {
    if (c.host === 'goodapi.mock' && c.path === '/v1/images/generations') return json(200, { data: [{ url: 'https://cdn.mock/result.png' }] });
    if (c.host === 'cdn.mock') return new Response('gone', { status: 404 });
    throw new Error(`unexpected ${c.method} ${c.host}${c.path}`);
  };
  const model = { label: 'GPT Image 2.6', keyRole: 'image', caps: models.goodapiImageCaps('gpt-image-2.6') };
  await assert.rejects(goodapi.image(imgJob('gpt-image-2.6'), ctx(model)), /généré.*facturé/);
  assert.equal(posts().length, 1);
});

test('GoodAPI: a connection lost during the generation is reported as possibly billed, not retried', async () => {
  handler = (c) => { if (c.path === '/v1/images/generations') throw new TypeError('fetch failed'); throw new Error('unexpected'); };
  const model = { label: 'GPT Image 2.6', keyRole: 'image', caps: models.goodapiImageCaps('gpt-image-2.6') };
  await assert.rejects(goodapi.image(imgJob('gpt-image-2.6'), ctx(model)), /facturé/);
  assert.equal(posts().length, 1);
});

test('GoodAPI: a lost connection when sending a video is not re-sent', async () => {
  handler = (c) => { if (c.path === '/v1/videos') throw new TypeError('socket hang up'); throw new Error('unexpected'); };
  const model = { label: 'Seedance', keyRole: 'video', caps: models.goodapiVideoCaps('seedance-2.5-720p') };
  const job = { id: 'job_v', model: 'seedance-2.5-720p', prompt: 'drone', params: { ratio: '16:9', seconds: 5 }, idem: 'idem-v' };
  await assert.rejects(goodapi.video(job, ctx(model)), /vérifie ton historique GoodAPI/);
  assert.equal(posts().length, 1);
});

test('Guagu image: a 504 carrying the order id is followed, never re-ordered', async () => {
  handler = (c) => {
    if (c.path === '/openapi/openai/v1/images/generations') return json(504, { error: { message: `gateway timeout after 300 s, task ${TASK}` } });
    if (c.path === `/openapi/v1/image-generations/${TASK}`) return json(200, { code: 0, data: { id: TASK, status: 'succeeded', result: { image_url: 'https://cdn.mock/g.png' } } });
    if (c.host === 'cdn.mock') return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    throw new Error(`unexpected ${c.method} ${c.path}`);
  };
  const [buf] = await guagu.image(imgJob('gpt-image-2.5'), ctx({ label: 'GPT Image 2.5', caps: {} }));
  assert.ok(buf.equals(PNG));
  assert.equal(posts().length, 1);
});

test('Guagu image: "504" or "300" in an error text is not mistaken for an order id', async () => {
  let n = 0;
  handler = (c) => {
    if (c.path === '/openapi/openai/v1/images/generations') return ++n === 1 ? json(503, { error: { message: 'upstream 504 after 300 s' } }) : json(200, { data: [{ b64_json: PNG.toString('base64') }] });
    if (c.path.startsWith('/openapi/v1/image-generations?request_id=')) return json(200, { code: 0, data: [] });
    throw new Error(`unexpected ${c.method} ${c.path}`);
  };
  const [buf] = await guagu.image(imgJob('gpt-image-2.5'), ctx({ label: 'GPT Image 2.5', caps: {} }));
  assert.ok(buf.equals(PNG));
  assert.ok(!calls.some((c) => /image-generations\/(504|300)/.test(c.path)));
  const p = posts();
  assert.equal(p.length, 2);
  assert.equal(p[0].idem, p[1].idem, 'same Idempotency-Key when re-sending the same order');
}, { timeout: 60000 });

test('Guagu image: no answer -> the order is found by its key instead of being re-created', async () => {
  handler = (c) => {
    if (c.path === '/openapi/openai/v1/images/generations') throw new TypeError('ECONNRESET');
    if (c.path === `/openapi/v1/image-generations?request_id=${encodeURIComponent('idem-1-0')}`) return json(200, { code: 0, data: [{ id: TASK, status: 'running' }] });
    if (c.path === `/openapi/v1/image-generations/${TASK}`) return json(200, { code: 0, data: { id: TASK, status: 'succeeded', result: { image_url: 'https://cdn.mock/g.png' } } });
    if (c.host === 'cdn.mock') return new Response(PNG, { status: 200 });
    throw new Error(`unexpected ${c.method} ${c.path}`);
  };
  const [buf] = await guagu.image(imgJob('gpt-image-2.5'), ctx({ label: 'GPT Image 2.5', caps: {} }));
  assert.ok(buf.equals(PNG));
  assert.equal(posts().length, 1);
});

test('Guagu image: a size refused with 400 is re-sent under a NEW key (changed parameters)', async () => {
  handler = (c, init) => {
    if (c.path === '/openapi/openai/v1/images/generations') {
      const size = JSON.parse(init.body).size;
      return size === '1024x1024' ? json(200, { data: [{ b64_json: PNG.toString('base64') }] }) : json(400, { error: { message: `invalid size ${size}` } });
    }
    throw new Error(`unexpected ${c.method} ${c.path}`);
  };
  await guagu.image(imgJob('gpt-image-2.5'), ctx({ label: 'GPT Image 2.5', caps: {} }));
  const p = posts();
  assert.equal(p.length, 2);
  assert.notEqual(p[0].idem, p[1].idem);
});

test('Guagu video: a resumed order is looked up by its key before anything is re-sent', async () => {
  handler = (c) => {
    if (c.path.startsWith('/openapi/v1/video-generations?request_id=')) return json(200, { code: 0, data: { items: [{ id: TASK, status: 'running' }] } });
    if (c.path === `/openapi/openai/v1/videos/${TASK}`) return json(200, { id: `video_${TASK}`, status: 'completed' });
    if (c.path === `/openapi/openai/v1/videos/${TASK}/content`) return new Response(MP4, { status: 200, headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${c.method} ${c.path}`);
  };
  const caps = { ratios: ['16:9'], resolutions: ['720p'], seconds: { min: 4, max: 15, def: 5 }, maxRefs: 1 };
  const job = { id: 'job_gv', model: 'seedance-x', prompt: 'drone', params: { ratio: '16:9', seconds: 5 }, idem: 'idem-gv', resumed: true };
  const updates = [];
  const out = await guagu.video(job, { ...ctx({ label: 'Seedance', caps }), update: (p) => { updates.push(p); Object.assign(job, p); } });
  assert.equal(out.length, 1);
  assert.equal(posts().length, 0);
  assert.equal(job.remoteId, TASK);
});

test('GoodAPI image: a reference image is uploaded to /v1/images/edits with the typed @Image1 prompt translated', async () => {
  let seen = null;
  handler = async (c, init) => {
    if (c.host === 'goodapi.mock' && c.path === '/v1/images/edits') {
      const files = init.body.getAll('image[]');
      seen = { prompt: init.body.get('prompt'), model: init.body.get('model'), files: await Promise.all(files.map(async (f) => ({ name: f.name, type: f.type, bytes: Buffer.from(await f.arrayBuffer()) }))) };
      return json(200, { data: [{ b64_json: PNG.toString('base64') }] });
    }
    throw new Error(`unexpected ${c.method} ${c.host}${c.path}`);
  };
  const model = { label: 'GPT Image 2.6', keyRole: 'image', caps: models.goodapiImageCaps('gpt-image-2.6') };
  const ref = { id: 'as_ref123456', kind: 'image', name: 'photo.png', buf: PNG, mime: 'image/png', ext: 'png' };
  const [out] = await goodapi.image({ ...imgJob('gpt-image-2.6'), prompt: 'Transforme [Image 1] en aquarelle' }, { ...ctx(model), refs: [ref] });
  assert.equal(out.length, PNG.length);
  assert.equal(seen.prompt, 'Transforme [Image 1] en aquarelle');
  assert.equal(seen.model, 'gpt-image-2.6');
  assert.equal(seen.files.length, 1);
  assert.equal(seen.files[0].name, 'ref1.png');
  assert.equal(seen.files[0].type, 'image/png');
  assert.ok(seen.files[0].bytes.equals(PNG));
  assert.equal(posts().length, 1);
});

test('Guagu image: a reference image is uploaded to /openai/v1/images/edits', async () => {
  let seen = null;
  handler = async (c, init) => {
    if (c.path === '/openapi/openai/v1/images/edits') {
      const files = init.body.getAll('image');
      seen = { prompt: init.body.get('prompt'), files: await Promise.all(files.map(async (f) => Buffer.from(await f.arrayBuffer()))) };
      return json(200, { data: [{ b64_json: PNG.toString('base64') }] });
    }
    throw new Error(`unexpected ${c.method} ${c.host}${c.path}`);
  };
  const ref = { id: 'as_ref123456', kind: 'image', name: 'photo.png', buf: PNG, mime: 'image/png', ext: 'png' };
  const [out] = await guagu.image({ ...imgJob('gpt-image-2.5'), prompt: 'Transforme [Image 1] en aquarelle' }, { ...ctx({ label: 'GPT Image 2.5', caps: {} }), refs: [ref] });
  assert.equal(out.length, PNG.length);
  assert.ok(seen);
  assert.equal(seen.files.length, 1);
  assert.ok(seen.files[0].equals(PNG));
  assert.equal(seen.prompt, 'Transforme [Image 1] en aquarelle');
});
