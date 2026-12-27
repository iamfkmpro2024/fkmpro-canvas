// Multi-tenant isolation, workspace organizations, platform admin and SaaS wallet over HTTP (memory auth).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 47797;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'videowise-tenant-test-'));
const APP = path.resolve(import.meta.dirname, '..');
let proc; let logs = ''; let adminClient = null;

const ENV = (() => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(VIDEOWISE_|FKM_|DATABASE_URL$|BETTER_AUTH_SECRET$|AUTH_SECRET$|RESEND_API_KEY$|EMAIL_FROM$|NODE_ENV$)/.test(k)) delete env[k];
  return {
    ...env, NODE_ENV: 'test', VIDEOWISE_DATA: DATA, VIDEOWISE_NO_OPEN: '1', VIDEOWISE_HOST: '127.0.0.1',
    VIDEOWISE_AUTH_MEMORY: '1', VIDEOWISE_REQUIRE_EMAIL_VERIFICATION: '0', VIDEOWISE_AUTH_EMAIL_DEV: '1',
    VIDEOWISE_ADMIN_EMAILS: 'admin@example.com',
  };
})();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let clientSeq = 0;
class Client {
  constructor() { this.cookies = new Map(); this.token = null; this.ip = `203.0.113.${++clientSeq}`; }
  cookieHeader() { return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
  take(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    for (const c of list) {
      const part = c.split(';')[0]; const i = part.indexOf('=');
      if (i < 1) continue;
      const name = part.slice(0, i); const value = part.slice(i + 1);
      if (!value) this.cookies.delete(name); else this.cookies.set(name, value);
    }
  }
  async request(method, p, body, { origin = BASE, headers = {}, raw = false } = {}) {
    const init = { method, headers: { Origin: origin, 'X-Forwarded-For': this.ip, ...(this.cookieHeader() ? { Cookie: this.cookieHeader() } : {}), ...headers }, cache: 'no-store' };
    if (body !== undefined) {
      if (raw) { init.body = body; }
      else { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    }
    if (method !== 'GET' && p.startsWith('/api/') && this.token && !p.startsWith('/api/auth/')) init.headers['X-FKM-Token'] = this.token;
    const res = await fetch(BASE + p, init);
    this.take(res);
    return res;
  }
  async json(method, p, body, opts) {
    const r = await this.request(method, p, body, opts);
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('json') ? await r.json().catch(() => null) : await r.text().catch(() => null);
    if (!r.ok) { const e = new Error(data?.error || data?.message || `HTTP ${r.status}`); e.status = r.status; e.data = data; throw e; }
    return data;
  }
  async boot() {
    await this.json('POST', '/api/auth/sign-in/email', { email: this.email, password: this.password });
    const sess = await this.json('GET', '/api/session');
    this.token = sess.token;
    return sess;
  }
}
async function signUp(name, email, password = 'supersecret123') {
  const c = new Client(); c.email = email; c.password = password;
  await c.json('POST', '/api/auth/sign-up/email', { name, email, password, callbackURL: `${BASE}/` });
  await c.boot();
  return c;
}
const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1h8AAAAASUVORK5CYII=', 'base64');

before(async () => {
  proc = spawn(process.execPath, ['server.mjs', '--port', String(PORT), '--no-open'], { cwd: APP, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch {} await wait(200); }
  if (!(await fetch(`${BASE}/healthz`).then((r) => r.ok).catch(() => false))) throw new Error(`tenant server did not start\n${logs}`);
  adminClient = await signUp('Admin', 'admin@example.com');
});
after(async () => {
  if (proc && proc.exitCode === null) { proc.kill(); await new Promise((r) => proc.once('exit', r)); }
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('platform admin bootstrap, role permissions and public settings filtering', async () => {
  const admin = adminClient;
  const user = await signUp('Alice', 'alice@example.com');
  const adminSess = await admin.json('GET', '/api/auth/get-session');
  const userSess = await user.json('GET', '/api/auth/get-session');
  assert.equal(adminSess.user.role, 'admin');
  assert.equal(userSess.user.role, 'user');

  const overview = await admin.json('GET', '/api/admin/overview');
  assert.ok(overview.users.some((u) => u.email === 'alice@example.com'));
  assert.ok(overview.workspaces.some((w) => w.type === 'personal' && w.owner.email === 'alice@example.com'));
  await assert.rejects(() => user.json('GET', '/api/admin/overview'), (e) => e.status === 403);
  await assert.rejects(() => user.json('PUT', '/api/settings', { providers: { guagu: { baseUrl: 'https://evil.example' } } }), (e) => e.status === 403);
  await assert.rejects(() => user.json('GET', '/api/balances'), (e) => e.status === 403);

  const pub = await user.json('GET', '/api/settings');
  assert.equal(pub.access.platform, false);
  assert.equal(pub.dataDir, '');
  assert.deepEqual(pub.agent.roots, []);
  assert.equal(pub.customProviders.length, 0);
  assert.equal(pub.providers.goodapi.baseUrl, undefined);
  assert.equal(pub.providers.goodapi.keys, undefined);
  assert.equal(pub.saas.monthlyCredits, 100);

  const adminPub = await admin.json('GET', '/api/settings');
  assert.equal(adminPub.access.platform, true);
  assert.equal(adminPub.providers.goodapi.baseUrl, 'https://api.goodapi.click');

  // Plateforme : l'admin modifie la tarification SaaS (les utilisateurs la voient en lecture seule).
  const patched = await admin.json('PUT', '/api/settings', { saas: { signupCredits: 25, monthlyCredits: 120, creditsPerUnit: { cr: 2 }, textRequestCredits: 1.5, dailyJobsLimit: 30 } });
  assert.equal(patched.saas.signupCredits, 25);
  assert.equal(patched.saas.monthlyCredits, 120);
  assert.equal(patched.saas.creditsPerUnit.cr, 2);
  assert.equal(patched.saas.dailyJobsLimit, 30);
  const userPatched = await user.json('GET', '/api/settings');
  assert.equal(userPatched.saas.signupCredits, 25);
  await admin.json('PUT', '/api/settings', { saas: { signupCredits: 20, monthlyCredits: 100, creditsPerUnit: { cr: 1, '$': 100, '€': 100, pts: 1 }, textRequestCredits: 1, unknownPriceCredits: 2, dailyJobsLimit: 20, monthlyJobsLimit: 300, maxConcurrentJobs: 4 } });
  assert.equal((await user.json('GET', '/api/settings')).saas.signupCredits, 20);

  // Admin changes the platform defaults for a workspace setting and gets it back on admin path only.
  const ws = await user.json('GET', '/api/workspace');
  assert.equal(ws.active.type, 'personal');
  assert.equal(ws.active.key, `user_${userSess.user.id}`);

  // Promote the other user via Better Auth admin endpoint, then restore.
  const promoted = await admin.json('POST', '/api/auth/admin/set-role', { userId: userSess.user.id, role: 'admin' });
  assert.ok(promoted);
  const afterPromotion = await user.json('GET', '/api/auth/get-session');
  assert.equal(afterPromotion.user.role, 'admin');
  assert.equal((await user.json('GET', '/api/admin/overview')).users.length, 2);
  await admin.json('POST', '/api/auth/admin/set-role', { userId: userSess.user.id, role: 'user' });
  await assert.rejects(() => user.json('GET', '/api/admin/overview'), (e) => e.status === 403);
});

test('personal workspaces isolate canvases, assets, files, skills, presets and agent conversations', async () => {
  const alice = await signUp('Alice2', 'alice2@example.com');
  const bob = await signUp('Bob2', 'bob2@example.com');
  const cv = await alice.json('POST', '/api/canvases', { name: 'Alice secret' });
  const listB = await bob.json('GET', '/api/canvases');
  assert.equal(listB.canvases.length, 0);
  await assert.rejects(() => bob.json('GET', `/api/canvases/${cv.id}`), (e) => e.status === 404);

  const asset = await alice.json('POST', '/api/assets', tinyPng, { raw: true, headers: { 'Content-Type': 'image/png', 'X-File-Name': 'secret.png' } });
  assert.match(asset.url, /^\/files\/user_/);
  const aliceFetch = await alice.request('GET', asset.url);
  assert.equal(aliceFetch.status, 200);
  assert.match(aliceFetch.headers.get('cache-control') || '', /private/);
  const bobFetch = await bob.request('GET', asset.url);
  assert.equal(bobFetch.status, 404);
  assert.equal((await bob.request('GET', `/thumbs/${asset.id}.jpg`)).status, 404);
  assert.equal((await alice.request('GET', `/thumbs/${asset.id}.jpg`)).status, 200);

  await alice.json('POST', '/api/skills', { slug: 'secret-skill', title: 'Secret', body: 'private' });
  await assert.rejects(() => bob.json('GET', '/api/skills/secret-skill'), (e) => e.status === 404);
  assert.equal((await bob.json('GET', '/api/skills')).skills.length, 0);

  await alice.json('POST', '/api/presets', { name: 'Mon preset', prompt: 'foo' });
  assert.equal((await bob.json('GET', '/api/presets')).custom.length, 0);

  assert.equal((await bob.json('GET', '/api/agent/conversations')).length, 0);
});

test('shared workspace: create, invite, accept, switch, roles and file/tenant access', async () => {
  const alice = await signUp('Alice3', 'alice3@example.com');
  const bob = await signUp('Bob3', 'bob3@example.com');
  const org = await alice.json('POST', '/api/auth/organization/create', { name: 'Studio Partagé', slug: 'studio-partage' });
  assert.ok(org.id);
  const ws1 = await alice.json('GET', '/api/workspace');
  assert.equal(ws1.active.type, 'organization');
  assert.equal(ws1.active.key, `org_${org.id}`);
  assert.ok(ws1.workspaces.some((w) => w.key === ws1.active.key && w.active));
  assert.ok(ws1.workspaces.some((w) => w.type === 'personal'));

  const cv = await alice.json('POST', '/api/canvases', { name: 'Canevas studio' });
  await assert.rejects(() => bob.json('GET', `/api/canvases/${cv.id}`), (e) => e.status === 404);

  const invite = await alice.json('POST', '/api/auth/organization/invite-member', { email: 'bob3@example.com', role: 'member', organizationId: org.id });
  const invitationId = invite?.id || invite?.invitation?.id;
  assert.ok(invitationId, JSON.stringify(invite));
  await wait(150);
  assert.match(logs, /accept-invitation\?id=/);

  // Bob cannot switch before accepting.
  await assert.rejects(() => bob.json('POST', '/api/auth/organization/set-active', { organizationId: org.id }), (e) => e.status === 403);
  await bob.json('POST', '/api/auth/organization/accept-invitation', { invitationId });
  await bob.json('POST', '/api/auth/organization/set-active', { organizationId: org.id });
  const wsB = await bob.json('GET', '/api/workspace');
  assert.equal(wsB.active.key, `org_${org.id}`);
  assert.equal(wsB.active.role, 'member');
  const shared = await bob.json('GET', `/api/canvases/${cv.id}`);
  assert.equal(shared.name, 'Canevas studio');

  const asset = await alice.json('POST', '/api/assets', tinyPng, { raw: true, headers: { 'Content-Type': 'image/png', 'X-File-Name': 'studio.png' } });
  assert.match(asset.url, new RegExp(`^/files/org_${org.id}/`));
  assert.equal((await bob.request('GET', asset.url)).status, 200);

  // Member cannot change shared workspace prefs, owner can.
  await assert.rejects(() => bob.json('PUT', '/api/settings', { agent: { mode: 'guided' } }), (e) => e.status === 403);
  await alice.json('PUT', '/api/settings', { agent: { mode: 'guided' } });
  assert.equal((await bob.json('GET', '/api/settings')).agent.mode, 'guided');

  // Member cannot update org/member roles; owner can promote.
  const members = await alice.json('GET', `/api/auth/organization/list-members?organizationId=${encodeURIComponent(org.id)}`);
  const arr = Array.isArray(members) ? members : (members?.members || []);
  const bobSess = await bob.json('GET', '/api/auth/get-session');
  const bobMember = arr.find((m) => String(m.userId) === String(bobSess.user.id));
  assert.ok(bobMember);
  await assert.rejects(() => bob.json('POST', '/api/auth/organization/update-member-role', { memberId: bobMember.id, role: 'admin', organizationId: org.id }), (e) => e.status === 403);
  await alice.json('POST', '/api/auth/organization/update-member-role', { memberId: bobMember.id, role: 'admin', organizationId: org.id });

  // Switching back to personal isolates the shared canvas again.
  await bob.json('POST', '/api/auth/organization/set-active', { organizationId: null });
  assert.equal((await bob.json('GET', '/api/workspace')).active.type, 'personal');
  await assert.rejects(() => bob.json('GET', `/api/canvases/${cv.id}`), (e) => e.status === 404);
  assert.equal((await bob.request('GET', asset.url)).status, 200); // still a member of the org, file check is membership-based
});

test('wallet: signup credits, admin adjustments, quotas and demo job reservation/settlement', async () => {
  const admin = adminClient;
  const user = await signUp('Carol', 'carol@example.com');
  const ws = await user.json('GET', '/api/workspace');
  const wallet = await user.json('GET', '/api/wallet');
  assert.equal(wallet.enabled, true);
  assert.equal(wallet.availableCredits, 20);
  assert.equal(wallet.monthlyAllowanceCredits, 100);
  assert.equal(wallet.limits.dailyJobs, 20);

  await assert.rejects(() => user.json('PATCH', `/api/admin/workspaces/${ws.active.key}/credits`, { deltaCredits: 5 }), (e) => e.status === 403);
  const adjusted = await admin.json('PATCH', `/api/admin/workspaces/${encodeURIComponent(ws.active.key)}/credits`, { deltaCredits: 5, reason: 'test grant' });
  assert.equal(adjusted.availableCredits, 25);
  assert.ok(adjusted.ledger.some((l) => l.kind === 'adjust' && l.deltaCredits === 5));

  // Quota 1 job/day: first demo job is accepted, second one is refused.
  await admin.json('PATCH', `/api/admin/workspaces/${encodeURIComponent(ws.active.key)}/credits`, { dailyJobsLimit: 1, monthlyJobsLimit: 100, maxConcurrentJobs: 2 });
  const cat = await user.json('GET', '/api/catalog');
  const demoModel = (cat.image || []).find((m) => m.provider === 'demo');
  assert.ok(demoModel, 'demo image model available');
  const job1 = await user.json('POST', '/api/jobs', { kind: 'image', modelId: demoModel.id, prompt: 'un test', params: { ratio: '1:1', resolution: '1K', count: 1 } });
  assert.ok(job1.id);
  assert.equal(job1.saas?.credits, 0);
  await assert.rejects(() => user.json('POST', '/api/jobs', { kind: 'image', modelId: demoModel.id, prompt: 'un autre test', params: { ratio: '1:1', resolution: '1K', count: 1 } }), (e) => e.status === 429 && /Quota journalier/.test(e.message));

  const overview = await admin.json('GET', '/api/admin/overview');
  assert.ok(overview.totals.users >= 2);
  const w = overview.workspaces.find((x) => x.key === ws.active.key);
  assert.equal(w.wallet.limits.dailyJobs, 1);
  assert.equal(w.wallet.usage.dailyJobs, 1);
});
