// Legacy single-tenant root data migrates once into the first admin's personal workspace and stays private.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const PORT = 47798;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'videowise-migration-test-'));
fs.mkdirSync(path.join(DATA, 'canvases'), { recursive: true });
const legacyDoc = { id: 'cv_legacy', name: 'Ancien canevas', folderId: null, createdAt: 1000, updatedAt: 2000, nodes: [], edges: [] };
fs.writeFileSync(path.join(DATA, 'canvases', 'cv_legacy.json'), JSON.stringify(legacyDoc));
fs.writeFileSync(path.join(DATA, 'canvases.json'), JSON.stringify([{ id: 'cv_legacy', name: 'Ancien canevas', folderId: null, cover: null, createdAt: 1000, updatedAt: 2000, nodeCount: 0 }]));
fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({ agent: { mode: 'guided', budget: 7, userName: 'Jay' }, place: 'Lubumbashi' }));
const ENV = (() => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(VIDEOWISE_|FKM_|DATABASE_URL$|BETTER_AUTH_SECRET$|AUTH_SECRET$|RESEND_API_KEY$|EMAIL_FROM$|NODE_ENV$)/.test(k)) delete env[k];
  return { ...env, NODE_ENV: 'test', VIDEOWISE_DATA: DATA, VIDEOWISE_NO_OPEN: '1', VIDEOWISE_HOST: '127.0.0.1', VIDEOWISE_AUTH_MEMORY: '1', VIDEOWISE_REQUIRE_EMAIL_VERIFICATION: '0', VIDEOWISE_AUTH_EMAIL_DEV: '1', VIDEOWISE_ADMIN_EMAILS: 'admin@example.com' };
})();

async function signUp(email, ip) {
  const r = await fetch(`${BASE}/api/auth/sign-up/email`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, 'X-Forwarded-For': ip }, body: JSON.stringify({ name: email.split('@')[0], email, password: 'supersecret123', callbackURL: `${BASE}/` }) });
  assert.equal(r.status, 200);
  const cookies = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const s = await fetch(`${BASE}/api/session`, { headers: { Cookie: cookies } });
  assert.equal(s.status, 200);
  const { token } = await s.json();
  const call = async (method, p, body) => {
    const res = await fetch(BASE + p, { method, headers: { Cookie: cookies, Origin: BASE, 'X-FKM-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(j?.error || `HTTP ${res.status}`), { status: res.status });
    return j;
  };
  return { call, email };
}

test('legacy data is moved into the admin personal workspace only', async () => {
  const proc = spawn(process.execPath, ['server.mjs', '--port', String(PORT), '--no-open'], { cwd: APP, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; proc.stdout.on('data', (d) => { logs += d; }); proc.stderr.on('data', (d) => { logs += d; });
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 200)); }
    const admin = await signUp('admin@example.com', '203.0.113.50');
    const list = await admin.call('GET', '/api/canvases');
    assert.equal(list.canvases.length, 1);
    assert.equal(list.canvases[0].name, 'Ancien canevas');
    const cv = await admin.call('GET', '/api/canvases/cv_legacy');
    assert.equal(cv.name, 'Ancien canevas');
    const settings = await admin.call('GET', '/api/settings');
    assert.equal(settings.agent.mode, 'guided');
    assert.equal(settings.agent.budget, 7);
    assert.equal(settings.place, 'Lubumbashi');

    // Root legacy files were moved, marker written.
    assert.equal(fs.existsSync(path.join(DATA, 'canvases.json')), false);
    assert.equal(fs.existsSync(path.join(DATA, '.tenant-migrated')), true);
    const ws = await admin.call('GET', '/api/workspace');
    assert.ok(fs.existsSync(path.join(DATA, 'workspaces', ws.active.key, 'canvases', 'cv_legacy.json')));

    const other = await signUp('other@example.com', '203.0.113.51');
    const empty = await other.call('GET', '/api/canvases');
    assert.equal(empty.canvases.length, 0);
    await assert.rejects(() => other.call('GET', '/api/canvases/cv_legacy'), (e) => e.status === 404);
  } finally {
    proc.kill(); await new Promise((r) => proc.once('exit', r));
    fs.rmSync(DATA, { recursive: true, force: true });
  }
});
