// SaaS auth: Better Auth (memory mode) protects the API, files and thumbs, sign-up/in/out, reset password, CSRF origin.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 47794;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'videowise-auth-test-'));
const APP = path.resolve(import.meta.dirname, '..');
let proc;
let logs = '';

const ENV = (() => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(VIDEOWISE_|FKM_|DATABASE_URL$|BETTER_AUTH_SECRET$|AUTH_SECRET$|RESEND_API_KEY$|EMAIL_FROM$|NODE_ENV$)/.test(k)) delete env[k];
  return {
    ...env,
    NODE_ENV: 'test',
    VIDEOWISE_DATA: DATA, VIDEOWISE_NO_OPEN: '1', VIDEOWISE_HOST: '127.0.0.1',
    VIDEOWISE_AUTH_MEMORY: '1', VIDEOWISE_REQUIRE_EMAIL_VERIFICATION: '0',
    VIDEOWISE_AUTH_EMAIL_DEV: '1',
  };
})();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await wait(40);
  }
  throw new Error('condition not met in time');
}
function cookieOf(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return list.map((c) => c.split(';')[0]).filter((c) => !c.endsWith('=')).join('; ');
}
const authPost = (p, body, { cookie = '', origin = BASE } = {}) => fetch(`${BASE}${p}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}) },
  body: JSON.stringify(body),
});
async function signUp(name, email, password) {
  const r = await authPost('/api/auth/sign-up/email', { name, email, password, callbackURL: `${BASE}/` });
  const data = await r.json();
  return { status: r.status, data, cookie: cookieOf(r), res: r };
}
async function signIn(email, password) {
  const r = await authPost('/api/auth/sign-in/email', { email, password });
  const data = await r.json();
  return { status: r.status, data, cookie: cookieOf(r), res: r };
}

before(async () => {
  proc = spawn(process.execPath, ['server.mjs', '--port', String(PORT), '--no-open'], { cwd: APP, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });
  for (let i = 0; i < 100; i++) { try { const r = await fetch(`${BASE}/healthz`); if (r.ok) return; } catch {} await wait(200); }
  throw new Error(`auth test server did not start\n${logs}`);
});
after(async () => {
  if (proc && proc.exitCode === null) { proc.kill(); await new Promise((r) => proc.once('exit', r)); }
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('auth gates the API, files and thumbs; sign-up, session, writes and sign-out work', async () => {
  const status = await fetch(`${BASE}/api/auth/status`);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).enabled, true);
  assert.equal((await fetch(`${BASE}/healthz`)).status, 200);

  const noSession = await fetch(`${BASE}/api/session`);
  assert.equal(noSession.status, 401);
  assert.match((await noSession.json()).error, /Connexion requise/);
  assert.equal((await fetch(`${BASE}/api/canvases`)).status, 401);
  assert.equal((await fetch(`${BASE}/api/settings`)).status, 401);
  assert.equal((await fetch(`${BASE}/files/as_test.jpg`)).status, 401);
  assert.equal((await fetch(`${BASE}/thumbs/as_test.jpg`)).status, 401);

  // Cross-origin sign-up must be refused before Better Auth runs.
  const evil = await authPost('/api/auth/sign-up/email', { name: 'Evil', email: 'evil@example.com', password: 'supersecret123' }, { origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
  assert.match((await evil.json()).error, /Origine refusée/);

  const email = 'alice@example.com';
  const password = 'supersecret123';
  const su = await signUp('Alice', email, password);
  assert.equal(su.status, 200);
  assert.equal(su.data.user.email, email);
  assert.equal(su.data.user.name, 'Alice');
  assert.ok(su.cookie.includes('better-auth.session_token='));
  const setCookies = su.res.headers.getSetCookie().join('\n');
  assert.match(setCookies, /HttpOnly/i);
  assert.match(setCookies, /SameSite=Lax/i);

  const sess = await fetch(`${BASE}/api/session`, { headers: { Cookie: su.cookie } });
  assert.equal(sess.status, 200);
  const { token } = await sess.json();
  assert.match(token, /^[a-f0-9]{48}$/);

  const who = await (await fetch(`${BASE}/api/auth/get-session`, { headers: { Cookie: su.cookie } })).json();
  assert.equal(who.user.email, email);
  assert.equal(who.user.emailVerified, false);

  // App writes still require the session cookie, the local token and an allowed Origin.
  const canvasBody = JSON.stringify({ name: 'Canevas Alice' });
  const postBase = { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, 'X-FKM-Token': token, Cookie: su.cookie }, body: canvasBody };
  const created = await fetch(`${BASE}/api/canvases`, postBase);
  assert.equal(created.status, 200);
  assert.ok((await created.json()).id);
  const noToken = await fetch(`${BASE}/api/canvases`, { ...postBase, headers: { ...postBase.headers, 'X-FKM-Token': '' } });
  assert.equal(noToken.status, 403);
  const noCookie = await fetch(`${BASE}/api/canvases`, { ...postBase, headers: { ...postBase.headers, Cookie: '' } });
  assert.equal(noCookie.status, 401);

  // Duplicate account and wrong password are rejected; valid login returns a working cookie.
  const dup = await signUp('Alice 2', email, password);
  assert.ok(dup.status >= 400);
  assert.ok(dup.data.code === 'USER_ALREADY_EXISTS' || /existe|exists/i.test(dup.data.message || ''));
  const bad = await signIn(email, 'wrong-password');
  assert.equal(bad.status, 401);
  const crossLogin = await authPost('/api/auth/sign-in/email', { email, password }, { origin: 'https://evil.example' });
  assert.equal(crossLogin.status, 403);
  const ok = await signIn(email, password);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.email, email);
  assert.ok(ok.cookie.includes('better-auth.session_token='));
  assert.equal((await fetch(`${BASE}/api/session`, { headers: { Cookie: ok.cookie } })).status, 200);

  // Sign-out revokes the session server-side.
  const out = await authPost('/api/auth/sign-out', {}, { cookie: ok.cookie });
  assert.equal(out.status, 200);
  assert.equal((await fetch(`${BASE}/api/session`, { headers: { Cookie: ok.cookie } })).status, 401);
});

test('password reset email link, token rotation and session revocation', async () => {
  const email = 'bob@example.com';
  const oldPassword = 'oldsecret123';
  const newPassword = 'newsecret456';
  const su = await signUp('Bob', email, oldPassword);
  assert.equal(su.status, 200);
  assert.equal((await fetch(`${BASE}/api/session`, { headers: { Cookie: su.cookie } })).status, 200);

  // Unknown address: generic 200 and no e-mail.
  const beforeUnknown = logs.length;
  const unknown = await authPost('/api/auth/request-password-reset', { email: 'nobody@example.com', redirectTo: `${BASE}/` });
  assert.equal(unknown.status, 200);
  await wait(250);
  assert.doesNotMatch(logs.slice(beforeUnknown), /nobody@example\.com/);

  const sent = await authPost('/api/auth/request-password-reset', { email, redirectTo: `${BASE}/` });
  assert.equal(sent.status, 200);
  const url = await waitFor(() => {
    const m = logs.match(/http:\/\/127\.0\.0\.1:\d+\/api\/auth\/reset-password\/[A-Za-z0-9_-]+[^\s]*/);
    return m && m[0];
  });
  // The emailed link redirects to the SPA with a one-time token in the query string.
  const redir = await fetch(url, { redirect: 'manual' });
  assert.equal(redir.status, 302);
  const loc = redir.headers.get('location') || '';
  assert.ok(loc.startsWith(`${BASE}/?token=`), loc);
  const resetToken = new URL(loc).searchParams.get('token');
  assert.ok(resetToken);

  const evilReset = await authPost('/api/auth/reset-password', { token: resetToken, newPassword }, { origin: 'https://evil.example' });
  assert.equal(evilReset.status, 403);
  const reset = await authPost('/api/auth/reset-password', { token: resetToken, newPassword });
  assert.equal(reset.status, 200);

  // Old sessions are revoked, old password fails, new one succeeds; the token cannot be replayed.
  assert.equal((await fetch(`${BASE}/api/session`, { headers: { Cookie: su.cookie } })).status, 401);
  assert.equal((await signIn(email, oldPassword)).status, 401);
  const login = await signIn(email, newPassword);
  assert.equal(login.status, 200);
  assert.equal((await fetch(`${BASE}/api/session`, { headers: { Cookie: login.cookie } })).status, 200);
  const replay = await authPost('/api/auth/reset-password', { token: resetToken, newPassword: 'anothersecret789' });
  assert.ok(replay.status >= 400);
});

test('email verification is required after sign-up and the emailed link signs the user in', async () => {
  const port = 47795;
  const base = `http://127.0.0.1:${port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'videowise-verify-test-'));
  let out = '';
  const child = spawn(process.execPath, ['server.mjs', '--port', String(port), '--no-open'], {
    cwd: APP,
    env: { ...ENV, VIDEOWISE_DATA: data, VIDEOWISE_REQUIRE_EMAIL_VERIFICATION: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {} await wait(200); }
    const post = (p, body, { origin = base, cookie = '' } = {}) => fetch(`${base}${p}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body),
    });
    const email = 'carol@example.com';
    const password = 'supersecret123';
    const su = await post('/api/auth/sign-up/email', { name: 'Carol', email, password, callbackURL: `${base}/` });
    assert.equal(su.status, 200);
    const suData = await su.json();
    assert.equal(suData.user.emailVerified, false);
    assert.equal((await fetch(`${base}/api/session`, { headers: { Cookie: cookieOf(su) || 'x=1' } })).status, 401);

    const blocked = await post('/api/auth/sign-in/email', { email, password });
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).code, 'EMAIL_NOT_VERIFIED');

    const verifyUrl = await waitFor(() => {
      const m = out.match(/http:\/\/127\.0\.0\.1:47795\/api\/auth\/verify-email\?[^\s]+/);
      return m && m[0];
    });
    const verify = await fetch(verifyUrl, { redirect: 'manual' });
    assert.equal(verify.status, 302);
    assert.ok((verify.headers.get('location') || '').startsWith(`${base}/`));
    const cookie = cookieOf(verify);
    assert.ok(cookie.includes('better-auth.session_token='));
    const session = await fetch(`${base}/api/auth/get-session`, { headers: { Cookie: cookie } });
    const who = await session.json();
    assert.equal(who.user.email, email);
    assert.equal(who.user.emailVerified, true);
    assert.equal((await fetch(`${base}/api/session`, { headers: { Cookie: cookie } })).status, 200);
  } finally {
    if (child.exitCode === null) { child.kill(); await new Promise((r) => child.once('exit', r)); }
    fs.rmSync(data, { recursive: true, force: true });
  }
});
