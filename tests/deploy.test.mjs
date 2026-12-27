// Public deployment support: /healthz, optional Basic Auth, allowed Host/Origin env for reverse proxies.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const PORT = 47796;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-deploy-test-'));
const USER = 'admin'; const PASS = 'mot-de-passe-test';
const AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');
let proc;
const APP = path.resolve(import.meta.dirname, '..');
const ENV = {
  ...process.env, FKM_DATA: DATA, FKM_NO_OPEN: '1', FKM_HOST: '127.0.0.1',
  FKM_BASIC_USER: USER, FKM_BASIC_PASSWORD: PASS,
  FKM_PUBLIC_URL: 'https://videowise.studio', FKM_ALLOWED_HOSTS: 'www.videowise.studio',
};

before(async () => {
  proc = spawn(process.execPath, ['server.mjs', '--port', String(PORT), '--no-open'], { cwd: APP, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 80; i++) { try { const r = await fetch(`${BASE}/healthz`); if (r.ok) return; } catch {} await new Promise((r) => setTimeout(r, 250)); }
  throw new Error('server did not start');
});
after(async () => {
  if (proc && proc.exitCode === null) { proc.kill(); await new Promise((r) => proc.once('exit', r)); }
  fs.rmSync(DATA, { recursive: true, force: true });
});

const raw = (method, host, p, headers = {}, payload = null) => new Promise((resolve, reject) => {
  const q = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { Host: host, ...(payload != null ? { 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (r) => {
    let body = ''; r.on('data', (c) => { body += c; }); r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body }));
  });
  q.on('error', reject); q.end(payload ?? undefined);
});

test('healthz is public; every other route requires Basic Auth when FKM_BASIC_PASSWORD is set', async () => {
  const hz = await fetch(`${BASE}/healthz`);
  assert.equal(hz.status, 200);
  assert.equal((await hz.json()).ok, true);
  const denied = await fetch(`${BASE}/api/session`);
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate') || '', /^Basic realm="Videowise"/);
  const html = await fetch(`${BASE}/`);
  assert.equal(html.status, 401);
  const ok = await fetch(`${BASE}/api/session`, { headers: { Authorization: AUTH } });
  assert.equal(ok.status, 200);
  assert.match((await ok.json()).token, /^[a-f0-9]{48}$/);
  const wrong = await fetch(`${BASE}/api/session`, { headers: { Authorization: 'Basic ' + Buffer.from('admin:wrong').toString('base64') } });
  assert.equal(wrong.status, 401);
});

test('FKM_PUBLIC_URL / FKM_ALLOWED_HOSTS authorise the public Host and Origin', async () => {
  const apex = await raw('GET', 'videowise.studio', '/api/session', { Authorization: AUTH });
  assert.equal(apex.status, 200);
  const www = await raw('GET', 'www.videowise.studio', '/api/session', { Authorization: AUTH });
  assert.equal(www.status, 200);
  const evil = await raw('GET', 'evil.example', '/api/session', { Authorization: AUTH });
  assert.equal(evil.status, 421);
  const { token } = JSON.parse(apex.body);
  const originOk = await raw('POST', 'videowise.studio', '/api/canvases', {
    Authorization: AUTH, 'Content-Type': 'application/json', 'X-FKM-Token': token, Origin: 'https://videowise.studio',
  }, '{}');
  assert.equal(originOk.status, 200);
  const originBad = await raw('POST', 'videowise.studio', '/api/canvases', {
    Authorization: AUTH, 'Content-Type': 'application/json', 'X-FKM-Token': token, Origin: 'https://evil.example',
  }, '{}');
  assert.equal(originBad.status, 403);
});
