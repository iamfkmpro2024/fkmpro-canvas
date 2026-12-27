// SaaS authentication: Better Auth (email/password + sessions in PostgreSQL) and Resend for transactional emails.
// Enabled when DATABASE_URL is set, or in memory mode for tests (VIDEOWISE_AUTH_MEMORY=1).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Pool } from 'pg';
import { betterAuth } from 'better-auth';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { admin, organization } from 'better-auth/plugins';
import { getMigrations } from 'better-auth/db/migration';
import { envValue } from './env.mjs';
import { DATA_DIR } from './settings.mjs';
import { scrub } from './util.mjs';
import { setSaasMode, personalKey, orgKey, parseWorkspaceKey } from './workspace.mjs';

let auth = null;
let handler = null;
let pool = null;
let enabled = false;

export function getAuthPool() { return pool; }
export async function getAuthContext() { return auth ? await auth.$context : null; }

const adminEmailSet = () => new Set(String(envValue('ADMIN_EMAILS') || process.env.VIDEOWISE_ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
export function isAdminUser(user) {
  if (!user) return false;
  const roles = String(user.role || '').split(',').map((s) => s.trim().toLowerCase());
  return roles.includes('admin');
}
export function adminEmails() { return adminEmailSet(); }

const flagOn = (v) => ['1', 'true', 'yes', 'on'].includes(String(v || '').toLowerCase());
const resendKey = () => envValue('RESEND_API_KEY') || process.env.RESEND_API_KEY || '';

function authSecret() {
  const fromEnv = envValue('AUTH_SECRET') || process.env.BETTER_AUTH_SECRET || process.env.AUTH_SECRET;
  if (fromEnv) return fromEnv;
  // Stable per-installation fallback stored privately on the data volume (0600); env stays preferred.
  const file = path.join(DATA_DIR, '.auth-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch { /* create below */ }
  const generated = crypto.randomBytes(48).toString('hex');
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(file, generated, { mode: 0o600 }); fs.chmodSync(file, 0o600); } catch { /* read-only data: still works for this run */ }
  return generated;
}

async function sendEmail({ to, subject, html, text }) {
  const key = resendKey();
  if (!key) {
    if (process.env.NODE_ENV !== 'production' || flagOn(envValue('AUTH_EMAIL_DEV'))) {
      console.log(`[auth email dev] to=${to} subject="${subject}"\n${text || html}`);
      return;
    }
    throw new Error('Service e-mail non configuré : ajoutez VIDEOWISE_RESEND_API_KEY sur le serveur.');
  }
  let res;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: emailFrom(), to: [to], subject, html, text }),
    });
  } catch (e) { throw new Error(`Envoi e-mail impossible (${scrub(e?.message || e)})`); }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Resend a refusé l’e-mail (HTTP ${res.status}${body ? ` — ${scrub(body.slice(0, 160))}` : ''}).`);
  }
}

let _from = null;
function emailFrom() {
  if (_from) return _from;
  _from = envValue('EMAIL_FROM') || process.env.EMAIL_FROM || 'Videowise <no-reply@videowise.studio>';
  return _from;
}
const appName = () => envValue('APP_NAME', 'Videowise');
function emailHtml({ title, intro, url, cta, note }) {
  const safeTitle = String(title).replace(/[<>&]/g, '');
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f5f5f3;font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1c1d20">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e4e4df;border-radius:16px;padding:28px">
    <div style="font-weight:800;font-size:18px;margin-bottom:18px">${appName()}</div>
    <h1 style="font-size:22px;margin:0 0 10px">${safeTitle}</h1>
    <p style="font-size:15px;line-height:1.55;color:#45474d;margin:0 0 18px">${intro}</p>
    <p style="margin:0 0 20px"><a href="${url}" style="display:inline-block;background:#141a04;color:#d4f34a;text-decoration:none;font-weight:700;padding:12px 18px;border-radius:10px">${cta}</a></p>
    <p style="font-size:12px;line-height:1.5;color:#777;word-break:break-all;margin:0 0 12px">${url}</p>
    <p style="font-size:12px;line-height:1.5;color:#777;margin:0">${note}</p>
  </div></body></html>`;
}
function emailText({ title, intro, url, cta, note }) {
  return `${title}\n\n${intro}\n\n${cta}: ${url}\n\n${note}`;
}

export function authEnabled() { return enabled; }

async function promoteAdmins() {
  const emails = adminEmailSet();
  if (!emails.size || !auth) return;
  try {
    const ctx = await auth.$context;
    const adapter = ctx.internalAdapter;
    for (const email of emails) {
      const found = await adapter.findUserByEmail(email);
      if (found?.user && !isAdminUser(found.user)) await adapter.updateUser(found.user.id, { role: 'admin' });
    }
  } catch (e) { console.warn('[auth] promotion admin impossible :', scrub(e?.message || e)); }
}

// Workspace active dérivé de la session Better Auth (jamais d'un identifiant fourni par le client).
export async function workspaceContextForSession(req, sess) {
  if (!enabled || !auth || !sess?.user) return null;
  const headers = fromNodeHeaders(req.headers);
  let orgId = sess.session?.activeOrganizationId || null;
  let workspaceRole = 'owner';
  if (orgId) {
    try {
      const member = await auth.api.getActiveMember({ headers });
      if (!member || String(member.organizationId) !== String(orgId)) orgId = null;
      else workspaceRole = String(member.role || 'member');
    } catch { orgId = null; }
  }
  if (workspaceRole.includes('owner')) workspaceRole = 'owner';
  else if (workspaceRole.includes('admin')) workspaceRole = 'admin';
  else workspaceRole = 'member';
  const forced = adminEmailSet().has(String(sess.user.email || '').toLowerCase());
  if (forced && !isAdminUser(sess.user)) {
    try { await auth.$context.then((ctx) => ctx.internalAdapter.updateUser(sess.user.id, { role: 'admin' })); sess.user = { ...sess.user, role: 'admin' }; } catch { /* best effort */ }
  }
  return {
    key: orgId ? orgKey(orgId) : personalKey(sess.user.id),
    type: orgId ? 'organization' : 'personal',
    userId: sess.user.id, orgId: orgId || null,
    workspaceRole, isAdmin: isAdminUser(sess.user),
    user: sess.user, session: sess.session,
    saas: true,
  };
}

export async function userCanAccessWorkspace(req, sess, workspaceKey) {
  if (!enabled || !auth || !sess?.user) return false;
  try {
    const parsed = parseWorkspaceKey(workspaceKey);
    if (parsed.type === 'personal') return String(parsed.userId) === String(sess.user.id);
    if (parsed.type === 'organization') {
      const orgs = await auth.api.listOrganizations({ headers: fromNodeHeaders(req.headers) });
      return (Array.isArray(orgs) ? orgs : []).some((o) => String(o.id) === String(parsed.orgId));
    }
  } catch { /* refuse */ }
  return false;
}

export async function listWorkspaceOptions(req, sess) {
  if (!enabled || !auth || !sess?.user) return [];
  const headers = fromNodeHeaders(req.headers);
  let orgs = [];
  try { orgs = await auth.api.listOrganizations({ headers }); } catch { orgs = []; }
  const roleByOrg = new Map();
  try {
    const ctx = await auth.$context;
    const rows = await ctx.adapter.findMany({ model: 'member', where: [{ field: 'userId', value: sess.user.id }], limit: 100 });
    for (const row of rows || []) roleByOrg.set(String(row.organizationId), row.role || 'member');
  } catch { /* fallback role below */ }
  const active = sess.session?.activeOrganizationId || null;
  const personal = { key: personalKey(sess.user.id), type: 'personal', id: null, name: 'Personnel', slug: null, role: 'owner', active: !active };
  return [personal, ...(Array.isArray(orgs) ? orgs : []).map((o) => ({ key: orgKey(o.id), type: 'organization', id: o.id, name: o.name, slug: o.slug || null, role: roleByOrg.get(String(o.id)) || 'member', active: o.id === active }))];
}

export async function initAuth({ baseURL, trustedOrigins, databaseUrl }) {
  enabled = false; auth = null; handler = null;
  const useMemory = !databaseUrl && flagOn(envValue('AUTH_MEMORY'));
  if (!databaseUrl && !useMemory) { setSaasMode(false); return { enabled: false }; }
  setSaasMode(true);
  if (baseURL) _from = envValue('EMAIL_FROM') || process.env.EMAIL_FROM || `Videowise <no-reply@${new URL(baseURL).hostname}>`;
  const secret = authSecret();
  if (databaseUrl) {
    pool = new Pool({ connectionString: databaseUrl, max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
    await pool.query('select 1');
  }
  const hasResend = !!resendKey();
  const verificationFlag = envValue('REQUIRE_EMAIL_VERIFICATION');
  const requireVerification = verificationFlag !== undefined ? flagOn(verificationFlag) : hasResend;
  const options = {
    appName: appName(),
    ...(pool ? { database: pool } : {}),
    secret,
    baseURL,
    basePath: '/api/auth',
    trustedOrigins,
    advanced: {
      useSecureCookies: String(baseURL || '').startsWith('https://'),
      // Behind Easypanel/Traefik/Cloudflare: strip trusted internal proxy hops from X-Forwarded-For.
      ipAddress: { trustedProxies: ['127.0.0.1', '::1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'] },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      requireEmailVerification: requireVerification,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => {
        const content = {
          title: 'Réinitialiser votre mot de passe',
          intro: `Bonjour ${user.name || ''}, une demande de réinitialisation du mot de passe a été faite pour votre compte ${appName()}. Ce lien expire dans 1 heure.`,
          url,
          cta: 'Choisir un nouveau mot de passe',
          note: 'Si vous n’êtes pas à l’origine de cette demande, ignorez simplement cet e-mail : votre mot de passe reste inchangé.',
        };
        await sendEmail({ to: user.email, subject: `Réinitialiser votre mot de passe — ${appName()}`, html: emailHtml(content), text: emailText(content) });
      },
    },
    emailVerification: {
      sendVerificationEmail: async ({ user, url }) => {
        const content = {
          title: 'Vérifiez votre adresse e-mail',
          intro: `Bonjour ${user.name || ''}, confirmez votre adresse e-mail pour activer votre compte ${appName()}. Ce lien expire dans 1 heure.`,
          url,
          cta: 'Vérifier mon e-mail',
          note: 'Si vous n’avez pas créé de compte, ignorez cet e-mail.',
        };
        await sendEmail({ to: user.email, subject: `Vérifiez votre e-mail — ${appName()}`, html: emailHtml(content), text: emailText(content) });
      },
      sendOnSignUp: requireVerification,
      autoSignInAfterVerification: true,
      expiresIn: 3600,
    },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24, cookieCache: { enabled: false } },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (adminEmailSet().has(String(user.email || '').toLowerCase())) return { data: { ...user, role: 'admin' } };
            return undefined;
          },
        },
      },
    },
    plugins: [
      admin({ defaultRole: 'user', adminRoles: ['admin'] }),
      organization({
        allowUserToCreateOrganization: true,
        organizationLimit: 10,
        creatorRole: 'owner',
        membershipLimit: 100,
        invitationExpiresIn: 60 * 60 * 24 * 7,
        sendInvitationEmail: async ({ id, role, email, organization: org, inviter }) => {
          const esc = (v) => String(v || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
          const orgName = esc(org?.name || 'un espace de travail');
          const inviterName = esc(inviter?.user?.name || inviter?.user?.email || 'Un membre');
          const url = `${String(baseURL || '').replace(/\/+$/, '')}/#/accept-invitation?id=${encodeURIComponent(id)}`;
          const content = {
            title: `Invitation à rejoindre ${orgName}`,
            intro: `Bonjour, ${inviterName} vous invite à rejoindre l’espace de travail « ${orgName} » sur ${esc(appName())} avec le rôle ${esc(role)}. Ce lien expire dans 7 jours.`,
            url,
            cta: 'Accepter l’invitation',
            note: 'Si vous n’attendiez pas cette invitation, ignorez simplement cet e-mail.',
          };
          await sendEmail({ to: email, subject: `Invitation à rejoindre ${orgName} — ${appName()}`, html: emailHtml(content), text: emailText(content) });
        },
      }),
    ],
    rateLimit: {
      enabled: true, window: 60, max: 120,
      customRules: {
        '/sign-in/email': { window: 60, max: 10 },
        '/sign-up/email': { window: 60, max: 5 },
      },
    },
  };
  if (pool) {
    const migrations = await getMigrations(options);
    await migrations.runMigrations();
  }
  auth = betterAuth(options);
  handler = toNodeHandler(auth);
  enabled = true;
  await promoteAdmins();
  return { enabled: true, storage: pool ? 'postgres' : 'memory', requireEmailVerification: requireVerification, resend: hasResend };
}

export function authHandler() { return handler; }

export async function getAuthSession(req) {
  if (!enabled || !auth) return null;
  try { return (await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })) || null; } catch { return null; }
}

export async function closeAuth() {
  try { await pool?.end(); } catch { /* ignore */ }
  pool = null; auth = null; handler = null; enabled = false;
  setSaasMode(false);
}
