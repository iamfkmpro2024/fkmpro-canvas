// Platform admin views: list users/workspaces/wallets and adjust credits. All data comes from Better Auth
// records or the credits ledger; no tenant content (canvases, files, prompts) is exposed here.
import { getAuthContext } from './auth.mjs';
import { personalKey, orgKey, parseWorkspaceKey } from './workspace.mjs';
import { getWallet, adminAdjustWallet, listReviewHolds, releaseHold, settleHold, toMicro } from './credits.mjs';
import { HttpError } from './util.mjs';

async function authRows(model, limit = 5000) {
  const ctx = await getAuthContext();
  if (!ctx) return [];
  try {
    return await ctx.adapter.findMany({ model, limit });
  } catch {
    try { return await ctx.adapter.findMany({ model }); } catch { return []; }
  }
}
const roleList = (role) => String(role || '').split(',').map((s) => s.trim()).filter(Boolean);
const publicUser = (u) => ({
  id: u.id, name: u.name || '', email: u.email || '', role: u.role || 'user',
  banned: !!u.banned, banReason: u.banReason || null, emailVerified: !!u.emailVerified,
  createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : null,
});

export async function adminOverview() {
  const [usersRaw, orgsRaw, membersRaw] = await Promise.all([authRows('user'), authRows('organization'), authRows('member')]);
  const users = usersRaw.map(publicUser).sort((a, b) => a.email.localeCompare(b.email));
  const userById = new Map(users.map((u) => [u.id, u]));
  const orgById = new Map(orgsRaw.map((o) => [String(o.id), o]));
  const membersByOrg = new Map();
  const personalMembers = new Map();
  for (const m of membersRaw) {
    const orgId = String(m.organizationId); const list = membersByOrg.get(orgId) || [];
    const u = userById.get(m.userId);
    list.push({ id: m.id, userId: m.userId, name: u?.name || '', email: u?.email || '', role: m.role || 'member' });
    membersByOrg.set(orgId, list);
    if (u) personalMembers.set(u.id, { id: `personal_${u.id}`, userId: u.id, name: u.name, email: u.email, role: 'owner' });
  }
  const workspaces = [];
  for (const u of users) {
    const key = personalKey(u.id);
    const wallet = await getWallet(key, { ledgerLimit: 5 });
    workspaces.push({ key, type: 'personal', id: null, name: `Personnel · ${u.name || u.email}`, slug: null, owner: { id: u.id, name: u.name, email: u.email }, members: [{ id: `personal_${u.id}`, userId: u.id, name: u.name, email: u.email, role: 'owner' }], wallet });
  }
  for (const o of orgsRaw) {
    const key = orgKey(o.id);
    const wallet = await getWallet(key, { ledgerLimit: 5 });
    const members = membersByOrg.get(String(o.id)) || [];
    const owner = members.find((m) => roleList(m.role).includes('owner')) || members[0] || null;
    workspaces.push({ key, type: 'organization', id: String(o.id), name: o.name || 'Organisation', slug: o.slug || null, owner, members, wallet });
  }
  const totals = {
    users: users.length, organizations: orgsRaw.length, workspaces: workspaces.length,
    availableCredits: Math.round(workspaces.reduce((s, w) => s + w.wallet.availableCredits, 0) * 10000) / 10000,
    reservedCredits: Math.round(workspaces.reduce((s, w) => s + w.wallet.reservedCredits, 0) * 10000) / 10000,
    balanceCredits: Math.round(workspaces.reduce((s, w) => s + w.wallet.balanceCredits, 0) * 10000) / 10000,
    dailyJobs: workspaces.reduce((s, w) => s + (w.wallet.usage?.dailyJobs || 0), 0),
    monthlyJobs: workspaces.reduce((s, w) => s + (w.wallet.usage?.monthlyJobs || 0), 0),
    activeJobs: workspaces.reduce((s, w) => s + (w.wallet.usage?.activeJobs || 0), 0),
  };
  return { users, workspaces, totals, holds: await listReviewHolds(null, 50) };
}

export async function adminWorkspaces() {
  const o = await adminOverview();
  return { workspaces: o.workspaces, holds: o.holds };
}

export async function adminAdjust({ workspaceKey, body = {}, adminUserId = null }) {
  const parsed = parseWorkspaceKey(workspaceKey);
  if (!parsed || parsed.type === 'unknown') throw new HttpError(400, 'Workspace invalide.');
  const numOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const deltaCredits = numOrNull(body.deltaCredits);
  const setBalanceCredits = numOrNull(body.setBalanceCredits);
  const monthlyAllowanceCredits = numOrNull(body.monthlyAllowanceCredits);
  if (deltaCredits !== null && !Number.isFinite(deltaCredits)) throw new HttpError(400, 'Montant invalide.');
  if (setBalanceCredits !== null && (!Number.isFinite(setBalanceCredits) || setBalanceCredits < 0)) throw new HttpError(400, 'Solde invalide.');
  if (monthlyAllowanceCredits !== null && (!Number.isFinite(monthlyAllowanceCredits) || monthlyAllowanceCredits < 0)) throw new HttpError(400, 'Allocation invalide.');
  const quota = {};
  for (const k of ['dailyJobsLimit', 'monthlyJobsLimit', 'maxConcurrentJobs']) {
    if (body[k] !== undefined && body[k] !== null && body[k] !== '') {
      const n = Number(body[k]);
      if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `Quota invalide (${k}).`);
      quota[k] = Math.round(n);
    }
  }
  return adminAdjustWallet({
    workspaceKey, userId: adminUserId,
    deltaMicro: deltaCredits === null ? null : toMicro(deltaCredits),
    setBalanceMicro: setBalanceCredits === null ? null : toMicro(setBalanceCredits),
    monthlyAllowanceMicro: monthlyAllowanceCredits === null ? null : toMicro(monthlyAllowanceCredits),
    quota: Object.keys(quota).length ? quota : null,
    reason: String(body.reason || 'admin').slice(0, 120),
    metadata: { adminUserId },
  });
}

export async function adminResolveHold({ holdId, action, actualCredits = null, adminUserId = null }) {
  if (!holdId) throw new HttpError(400, 'Hold manquant.');
  if (action === 'release') return releaseHold(holdId, 'admin_release');
  if (action === 'settle') {
    const actualMicro = actualCredits === null || actualCredits === undefined ? null : toMicro(Number(actualCredits));
    if (actualMicro !== null && (!Number.isFinite(actualMicro) || actualMicro < 0)) throw new HttpError(400, 'Montant invalide.');
    return settleHold(holdId, actualMicro, { adminUserId, reason: 'admin_settle' });
  }
  throw new HttpError(400, 'Action inconnue.');
}
