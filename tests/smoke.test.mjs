// End-to-end smoke test of the local API with the free Demo provider (no credit spent).
// Run: node --test tests/  (spawns the server on a spare port with a temporary data folder)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const PORT = 47791;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-canvas-test-'));
let proc; let token;

async function api(method, p, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const r = await fetch(BASE + p, { method, headers: { 'X-FKM-Token': token || '', ...(body && !isBuf ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? (isBuf ? body : JSON.stringify(body)) : undefined });
  const j = await r.json().catch(() => null);
  return { status: r.status, body: j };
}
async function waitJob(id, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    const { body } = await api('GET', `/api/jobs?ids=${id}`);
    const j = body[0];
    if (j && ['done', 'error'].includes(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`job ${id} still ${j?.status}`);
    await new Promise((r) => setTimeout(r, 400));
  }
}

// Isolated from the real accounts: paid providers disabled, no key file, no key in the environment.
const ENV = { ...process.env, FKM_DATA: DATA, FKM_NO_OPEN: '1' };
for (const k of Object.keys(ENV)) if (/^FKM_(GOODAPI_.*_KEY|GUAGU_KEY)$/.test(k)) delete ENV[k];
fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({ providers: {
  goodapi: { enabled: false, keys: { image: { file: '', key: '' }, text: { file: '', key: '' }, video: { file: '', key: '' } } },
  guagu: { enabled: false, key: { file: '', key: '' } }, demo: { enabled: true },
}, defaults: { image: 'demo:demo-image', video: 'demo:demo-video', text: 'demo:demo-text' } }));
const APP = path.resolve(import.meta.dirname, '..');

before(async () => {
  proc = spawn(process.execPath, ['server.mjs', '--port', String(PORT), '--no-open'], { cwd: APP, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  for (let i = 0; i < 80; i++) { try { const r = await fetch(`${BASE}/api/session`); if (r.ok) { token = (await r.json()).token; break; } } catch {} await new Promise((r) => setTimeout(r, 250)); }
  assert.ok(token, 'server did not start');
});
after(async () => { if (proc && proc.exitCode === null) { proc.kill(); await new Promise((r) => proc.once('exit', r)); } fs.rmSync(DATA, { recursive: true, force: true }); });

test('security: wrong host and missing token are refused', async () => {
  const status = await new Promise((resolve, reject) => { const q = http.request({ host: '127.0.0.1', port: PORT, path: '/api/session', headers: { Host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }); q.on('error', reject); q.end(); });
  assert.equal(status, 421); // DNS-rebinding protection
  const r2 = await fetch(`${BASE}/api/canvases`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r2.status, 403);
  const r3 = await fetch(`${BASE}/api/canvases`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-FKM-Token': token, Origin: 'https://evil.example' }, body: '{}' });
  assert.equal(r3.status, 403);
});

test('big images get a light JPEG thumbnail', async (t) => {
  const sess = await api('GET', '/api/session');
  if (!sess.body.ffmpeg) return t.skip('ffmpeg absent');
  const { spawnSync } = await import('node:child_process');
  const src = path.join(DATA, 'big-test.png');
  spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=3000x2000', '-frames:v', '1', src]);
  const buf = fs.readFileSync(src);
  const up = await api('POST', '/api/assets', buf, { 'Content-Type': 'image/png', 'X-File-Name': 'big.png' });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.width, 3000);
  assert.match(up.body.thumbUrl, /^\/thumbs\/as_[a-z0-9]+\.jpg$/);
  const r = await fetch(BASE + up.body.thumbUrl);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/jpeg');
  const thumb = Buffer.from(await r.arrayBuffer());
  assert.ok(thumb.length < buf.length / 2, `thumbnail ${thumb.length} vs original ${buf.length}`);
  assert.equal((await fetch(`${BASE}/thumbs/as_doesnotexist1.jpg`)).status, 404);
});

test('catalog lists demo models and never leaks keys', async () => {
  const { body } = await api('GET', '/api/catalog');
  assert.ok(body.image.some((m) => m.id === 'demo:demo-image'));
  assert.ok(body.text.some((m) => m.id === 'demo:demo-text'));
  assert.doesNotMatch(JSON.stringify(body), /sk-[A-Za-z0-9]{12,}/);
  const s = await api('GET', '/api/settings');
  assert.doesNotMatch(JSON.stringify(s.body), /sk-[A-Za-z0-9_-]{12,}/);
  console.log('providers', JSON.stringify(body.providers), 'counts', body.image.length, body.video.length, body.text.length);
});

test('canvas CRUD, folders, upload, demo generations, assist', async () => {
  const c = await api('POST', '/api/canvases', { name: 'Test' });
  assert.equal(c.status, 200);
  const id = c.body.id;
  const f = await api('POST', '/api/folders', { name: 'Clients' });
  await api('PATCH', `/api/canvases/${id}`, { folderId: f.body.id, name: 'Test renommé' });
  const list = await api('GET', '/api/canvases');
  assert.equal(list.body.canvases.find((x) => x.id === id).folderId, f.body.id);

  // upload a PNG (1x1)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const up = await api('POST', '/api/assets', png, { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent('référence.png'), 'X-Canvas-Id': id });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.kind, 'image'); assert.equal(up.body.width, 1);
  const file = await fetch(BASE + up.body.url);
  assert.equal(file.status, 200); assert.equal(file.headers.get('content-type'), 'image/png');
  const bad = await api('POST', '/api/assets', Buffer.from('hello world, not an image'), { 'Content-Type': 'application/octet-stream' });
  assert.equal(bad.status, 415);

  // demo image job with a reference, 2 images
  const j = await api('POST', '/api/jobs', { kind: 'image', modelId: 'demo:demo-image', prompt: 'Villa @Image1 au crépuscule', params: { ratio: '16:9', count: 2 }, refs: [up.body.id], canvasId: id, nodeId: 'n1' });
  assert.equal(j.status, 200, JSON.stringify(j.body));
  assert.equal(j.body.estimate.amount, 0);
  const done = await waitJob(j.body.id);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.outputs.length, 2);
  assert.equal(done.outputs[0].width, 1024); assert.equal(done.outputs[0].height, 576);

  // validation errors
  assert.equal((await api('POST', '/api/jobs', { kind: 'image', modelId: 'demo:demo-image', prompt: '  ' })).status, 400);
  assert.equal((await api('POST', '/api/jobs', { kind: 'video', modelId: 'demo:demo-image', prompt: 'x' })).status, 400);
  assert.equal((await api('POST', '/api/jobs', { kind: 'image', modelId: 'nope:x', prompt: 'x' })).status, 400);

  // demo text job
  const t = await api('POST', '/api/jobs', { kind: 'text', modelId: 'demo:demo-text', prompt: 'Écris un slogan', canvasId: id, nodeId: 'n2' });
  const tdone = await waitJob(t.body.id);
  assert.equal(tdone.status, 'done'); assert.match(tdone.text, /slogan/);

  // demo video job (needs ffmpeg)
  const sess = await api('GET', '/api/session');
  if (sess.body.ffmpeg) {
    const v = await api('POST', '/api/jobs', { kind: 'video', modelId: 'demo:demo-video', prompt: 'Drone sur une villa', params: { ratio: '9:16', seconds: 2 }, canvasId: id, nodeId: 'n3' });
    assert.equal(v.status, 200, JSON.stringify(v.body));
    const vdone = await waitJob(v.body.id, 90000);
    assert.equal(vdone.status, 'done', vdone.error);
    assert.equal(vdone.outputs[0].kind, 'video');
    const head = await fetch(BASE + vdone.outputs[0].url, { headers: { Range: 'bytes=0-99' } });
    assert.equal(head.status, 206);
  }

  // assist with the demo text model
  const a = await api('POST', '/api/assist', { mode: 'storyboard', text: 'Pub pour une villa', shots: 4, modelId: 'demo:demo-text' });
  assert.equal(a.status, 200, JSON.stringify(a.body)); assert.equal(a.body.shots.length, 4);
  const e = await api('POST', '/api/assist', { mode: 'enhance', text: 'Une villa', modelId: 'demo:demo-text' });
  assert.match(e.body.text, /villa/i);

  // save graph + cover, duplicate, delete
  const save = await api('PUT', `/api/canvases/${id}`, { nodes: [{ id: 'n1', type: 'image', position: { x: 0, y: 0 }, data: {} }], edges: [], viewport: { x: 1, y: 2, zoom: 0.5 }, cover: done.outputs[0].id });
  assert.equal(save.status, 200);
  const got = await api('GET', `/api/canvases/${id}`);
  assert.equal(got.body.nodes.length, 1); assert.equal(got.body.cover, done.outputs[0].id);
  const dup = await api('POST', `/api/canvases/${id}/duplicate`);
  assert.equal(dup.status, 200);
  assert.equal((await api('DELETE', `/api/canvases/${dup.body.id}`)).status, 200);
  assert.equal((await api('GET', `/api/canvases/${dup.body.id}`)).status, 404);
  const hist = await api('GET', `/api/jobs?canvasId=${id}`);
  assert.ok(hist.body.length >= 2);
});

test('paths outside the app and the data files are never served', async () => {
  const get = (p) => new Promise((resolve, reject) => { const q = http.request({ host: '127.0.0.1', port: PORT, path: p }, (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => resolve({ status: r.statusCode, body: b })); }); q.on('error', reject); q.end(); });
  for (const p of ['/..%2f..%2fserver.mjs', '/..%2fpackage.json', '/%2e%2e/%2e%2e/server.mjs', '/../dist-x/../server.mjs']) {
    const r = await get(p);
    assert.doesNotMatch(r.body, /local server|"dependencies"/, p);
  }
  assert.equal((await get('/files/..%2fsettings.json')).status, 404);
  assert.equal((await get('/files/%E0%A4%A')).status, 400);
});

test('references are validated before anything is paid', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const ids = [];
  for (let i = 0; i < 9; i++) ids.push((await api('POST', '/api/assets', png, { 'Content-Type': 'image/png', 'X-File-Name': `r${i}.png` })).body.id);
  const tooMany = await api('POST', '/api/jobs', { kind: 'image', modelId: 'demo:demo-image', prompt: 'x', refs: ids });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.error, /au plus 8/);
  const gone = await api('POST', '/api/jobs', { kind: 'image', modelId: 'demo:demo-image', prompt: 'x', refs: ['as_doesnotexist1'] });
  assert.equal(gone.status, 404);
});

test('a stale tab cannot overwrite a newer save', async () => {
  const c = await api('POST', '/api/canvases', { name: 'Version' });
  const first = await api('PUT', `/api/canvases/${c.body.id}`, { nodes: [], edges: [], baseUpdatedAt: c.body.updatedAt });
  assert.equal(first.status, 200);
  const stale = await api('PUT', `/api/canvases/${c.body.id}`, { nodes: [], edges: [], baseUpdatedAt: c.body.updatedAt });
  assert.equal(stale.status, 409);
  const next = await api('PUT', `/api/canvases/${c.body.id}`, { nodes: [], edges: [], baseUpdatedAt: first.body.updatedAt });
  assert.equal(next.status, 200);
});

test('a second server on the same data folder hands over to the first one', async () => {
  const p2 = spawn(process.execPath, ['server.mjs', '--port', String(PORT + 1), '--no-open'], { cwd: APP, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p2.stdout.on('data', (d) => { out += d; });
  const code = await new Promise((resolve) => { const t = setTimeout(() => { p2.kill(); resolve('timeout'); }, 15000); p2.on('exit', (c) => { clearTimeout(t); resolve(c); }); });
  assert.equal(code, 0, out);
  assert.match(out, /déjà ouvert/);
});

test('presets: my presets CRUD and example images of built-in presets', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const img = (await api('POST', '/api/assets', png, { 'Content-Type': 'image/png', 'X-File-Name': 'ex.png' })).body;
  assert.equal((await api('POST', '/api/presets', { name: '', prompt: 'x' })).status, 400);
  const c = await api('POST', '/api/presets', { name: '  Ma façade  ', prompt: 'Make @Image1 brighter', ratio: '9:16', imageAssetId: img.id });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(c.body.name, 'Ma façade'); assert.equal(c.body.ratio, '9:16'); assert.equal(c.body.kind, 'image'); assert.ok(c.body.imageUrl);
  const u = await api('PATCH', `/api/presets/${c.body.id}`, { prompt: 'Make @Image1 darker', ratio: 'nope' });
  assert.equal(u.body.prompt, 'Make @Image1 darker'); assert.equal(u.body.ratio, '9:16'); assert.equal(u.body.name, 'Ma façade');
  assert.equal((await api('PUT', '/api/presets/covers/night', { assetId: img.id })).status, 200);
  assert.notEqual((await api('PUT', '/api/presets/covers/..%2fx', { assetId: img.id })).status, 200); // never reaches the store
  assert.equal((await api('PUT', '/api/presets/covers/Mauvais%20id', { assetId: img.id })).status, 400);
  assert.equal((await api('PUT', '/api/presets/covers/night', { assetId: 'as_doesnotexist1' })).status, 404);
  let all = (await api('GET', '/api/presets')).body;
  assert.equal(all.custom.length, 1); assert.equal(all.covers.night.assetId, img.id);
  assert.equal((await api('PUT', '/api/presets/covers/night', { assetId: null })).status, 200);
  assert.equal((await api('DELETE', `/api/presets/${c.body.id}`)).status, 200);
  assert.equal((await api('DELETE', `/api/presets/${c.body.id}`)).status, 404);
  all = (await api('GET', '/api/presets')).body;
  assert.equal(all.custom.length, 0); assert.equal(all.covers.night, undefined);
  // video presets keep a clip length; image presets never do
  const v = await api('POST', '/api/presets', { name: 'Travelling lent', prompt: 'Start on @Image1, slow dolly in', kind: 'video', seconds: 8 });
  assert.equal(v.body.kind, 'video'); assert.equal(v.body.seconds, 8);
  const i = await api('POST', '/api/presets', { name: 'Image', prompt: 'x @Image1', seconds: 8 });
  assert.equal(i.body.seconds, null);
  assert.equal((await api('PUT', '/api/presets/covers/v-dolly-in', { assetId: img.id })).status, 200);
  assert.equal((await api('GET', '/api/presets')).body.covers['v-dolly-in'].kind, 'image');
});

test('multimodal video (Démo, free): preview, roles, @mentions, one job per click, continuity sheets, video tools', async () => {
  const sess = await api('GET', '/api/session');
  if (!sess.body.ffmpeg) return; // demo video and video tools need ffmpeg
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const sr = 8000; const n = sr * 2; const wav = Buffer.alloc(44 + n * 2); // 2 s of silence (16-bit mono PCM)
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write('WAVE', 8); wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * 2, 40);
  const img = (await api('POST', '/api/assets', png, { 'Content-Type': 'image/png', 'X-File-Name': 'rayane.png' })).body;
  const voice = (await api('POST', '/api/assets', wav, { 'Content-Type': 'audio/wav', 'X-File-Name': 'voix-nana.wav' })).body;
  assert.equal(voice.kind, 'audio'); assert.equal(Math.round(voice.duration), 2); // measured at upload
  const refs = [{ assetId: img.id, role: 'identity', alias: 'Rayane', tag: 'Image1' }, { assetId: voice.id, role: 'voice', alias: 'VoixNana', tag: 'Audio1' }, { assetId: img.id, role: 'auto', tag: 'Image2' }];
  const input = { kind: 'video', modelId: 'demo:demo-video', prompt: '@Rayane sourit, @VoixNana parle, @Inconnu passe', params: { ratio: '16:9', seconds: 3 }, refs };
  // free preview: translation of the mentions, the same file once, roles kept
  const pv = await api('POST', '/api/jobs/preview', input);
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.equal(pv.body.ok, true);
  assert.equal(pv.body.items.length, 2);
  assert.match(pv.body.finalPrompt, /^Rayane \[Image 1\] sourit, VoixNana \[Audio 1\] parle, @Inconnu passe/);
  assert.match(pv.body.finalPrompt, /Reference map:\n\[Image 1\] Rayane — identity reference/);
  assert.ok(pv.body.warnings.some((w) => /@Inconnu/.test(w)));
  // a click sent twice (network retry) creates ONE job
  const [a, b] = await Promise.all([api('POST', '/api/jobs', { ...input, clientRequestId: 'rq_test_1' }), api('POST', '/api/jobs', { ...input, clientRequestId: 'rq_test_1' })]); // both at the same time
  const c2 = await api('POST', '/api/jobs', { ...input, clientRequestId: 'rq_test_1' }); // and once more later
  assert.equal(a.status, 200, JSON.stringify(a.body)); assert.equal(b.body.id, a.body.id); assert.equal(c2.body.id, a.body.id);
  assert.equal((await api('GET', '/api/jobs?limit=50')).body.filter((j) => j.clientRequestId === 'rq_test_1').length, 1);
  const done = await waitJob(a.body.id, 90000);
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(done.items.map((i) => `${i.kind}:${i.role}`), ['image:identity', 'audio:voice']);
  // old screens send plain ids: still accepted
  const old = await api('POST', '/api/jobs', { kind: 'video', modelId: 'demo:demo-video', prompt: 'x [Image 1]', params: { seconds: 2 }, refs: [img.id] });
  assert.equal(old.status, 200, JSON.stringify(old.body));
  await waitJob(old.body.id, 90000);
  // video tools on the result: frames, segment, sound — new files, original untouched
  const vid = done.outputs[0];
  const last = await api('POST', '/api/media/derive', { op: 'frame', assetId: vid.id, t: 'last' });
  assert.equal(last.status, 200, JSON.stringify(last.body)); assert.equal(last.body.kind, 'image');
  const seg = await api('POST', '/api/media/derive', { op: 'segment', assetId: vid.id, start: 0.5, end: 1.5 });
  assert.equal(seg.body.kind, 'video'); assert.ok(Math.abs(seg.body.duration - 1) < 0.3, String(seg.body.duration));
  const snd = await api('POST', '/api/media/derive', { op: 'audio', assetId: vid.id });
  assert.equal(snd.body.kind, 'audio');
  const bad = await api('POST', '/api/media/derive', { op: 'frame', assetId: vid.id, t: 999 });
  assert.equal(bad.status, 400);
  const meta = await api('GET', `/api/assets-meta?ids=${vid.id},${voice.id}`);
  assert.ok(meta.body.every((m) => m.duration > 0));
  // continuity sheets: unique mention, voice only with consent
  const sh = await api('POST', '/api/continuity', { type: 'character', name: 'Nana', alias: 'Nana', description: 'grand-mère', images: [img.id] });
  assert.equal(sh.status, 200, JSON.stringify(sh.body));
  assert.equal((await api('POST', '/api/continuity', { name: 'Autre', alias: 'nana' })).status, 409);
  assert.equal((await api('PATCH', `/api/continuity/${sh.body.id}`, { voiceAssetId: voice.id })).status, 400);
  assert.equal((await api('PATCH', `/api/continuity/${sh.body.id}`, { voiceAssetId: voice.id, voiceConsent: true })).body.voiceAssetId, voice.id);
  assert.equal((await api('GET', '/api/continuity')).body.sheets.length, 1);
  assert.equal((await api('DELETE', `/api/continuity/${sh.body.id}`)).status, 200);
  // no private storage configured here: the test says so, nothing is uploaded anywhere
  const st = await api('POST', '/api/storage/test');
  assert.equal(st.body.ok, false);
  // settings never expose storage secrets
  const s = await api('GET', '/api/settings');
  assert.equal(s.body.storage.ready, false); assert.equal('key' in s.body.storage.secretAccessKey, false);
});

test('agent over HTTP (Démo agent, free): streamed events, canvas tools answered by the page, conversations', async () => {
  const info = await api('GET', '/api/agent/info');
  assert.ok(info.body.models.some((m) => m.id === 'demo:demo-agent'));
  const res = await fetch(BASE + '/api/agent/runs', { method: 'POST', headers: { 'X-FKM-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Bonjour agent', modelId: 'demo:demo-agent' }) });
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /event-stream/);
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ''; const events = [];
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    for (let i; (i = buf.indexOf('\n\n')) >= 0;) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = /event: (\w+)/.exec(block)?.[1]; const data = JSON.parse(/data: (.*)/.exec(block)?.[1] || 'null');
      events.push(ev);
      if (ev === 'client_tool') await api('POST', `/api/agent/runs/${data.runId}/tool-result`, { callId: data.id, result: { summary: `${data.name} ok` } });
    }
  }
  assert.ok(events.includes('start') && events.includes('done'));
  assert.equal(events.filter((e) => e === 'client_tool').length, 2);
  const convs = await api('GET', '/api/agent/conversations');
  assert.equal(convs.body.length, 1);
  const conv = await api('GET', `/api/agent/conversations/${convs.body[0].id}`);
  assert.equal(conv.body.messages[0].content, 'Bonjour agent');
  assert.equal((await api('POST', '/api/agent/runs/run_inexistant00/tool-result', { callId: 'x', result: {} })).status, 404);
  assert.equal((await api('DELETE', `/api/agent/conversations/${convs.body[0].id}`)).status, 200);
});

test('skills over HTTP: token required, CRUD, pin to a canvas, names that could escape refused', async () => {
  const noTok = await fetch(BASE + '/api/skills', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug: 'x', body: 'y' }) });
  assert.equal(noTok.status, 403);
  const c = await api('POST', '/api/skills', { slug: 'essai', title: 'Essai', description: 'Pour tester.', body: '# Essai\n1. Lis le canevas.' });
  assert.equal(c.status, 200); assert.equal(c.body.slug, 'essai');
  assert.equal((await api('POST', '/api/skills', { slug: 'essai', body: 'x' })).status, 409);
  assert.equal((await api('GET', '/api/skills')).body.skills[0].slug, 'essai');
  assert.ok([400, 404].includes((await api('GET', '/api/skills/..%2F..%2Fsettings')).status)); // refused, never read
  assert.equal((await api('PUT', '/api/skills/essai/canvases/cv_abcdef1234', { on: true })).body.canvases[0], 'cv_abcdef1234');
  assert.equal((await api('PUT', '/api/skills/essai/canvases/pas-un-id', { on: true })).status, 400);
  assert.equal((await api('PATCH', '/api/skills/essai', { title: 'Essai 2' })).body.title, 'Essai 2');
  assert.equal((await api('DELETE', '/api/skills/essai')).status, 200);
  assert.equal((await api('GET', '/api/skills/essai')).status, 404);
});

test('security: session token is regenerated on startup and not persisted to disk', async () => {
  assert.equal(fs.existsSync(path.join(DATA, '.session-token')), false);
  const altData = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-canvas-tok-'));
  const stale = 'a'.repeat(48);
  fs.writeFileSync(path.join(altData, '.session-token'), stale);
  const altPort = PORT + 2;
  const altBase = `http://127.0.0.1:${altPort}`;
  const child = spawn(process.execPath, ['server.mjs', '--port', String(altPort), '--no-open'], { cwd: APP, env: { ...ENV, FKM_DATA: altData }, stdio: 'ignore' });
  try {
    let newToken = null;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(`${altBase}/api/session`); if (r.ok) { newToken = (await r.json()).token; break; } } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(newToken, 'second server did not start');
    assert.notEqual(newToken, stale);
    assert.notEqual(newToken, token);
    const oldRes = await fetch(`${altBase}/api/canvases`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-FKM-Token': stale }, body: '{}' });
    assert.equal(oldRes.status, 403);
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(altData, { recursive: true, force: true });
  }
});
