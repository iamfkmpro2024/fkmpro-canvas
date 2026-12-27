// Client Better Auth (mêmes origines, cookies de session HttpOnly envoyés automatiquement par le navigateur).
async function parse(r) {
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json().catch(() => null) : await r.text().catch(() => null);
  if (!r.ok) {
    const msg = data?.message || data?.error?.message || (typeof data?.error === 'string' ? data.error : '') || (typeof data === 'string' && data) || `Erreur ${r.status}`;
    const e = new Error(msg);
    e.status = r.status;
    e.code = data?.code || data?.error?.code || '';
    throw e;
  }
  return data;
}
const post = (path, body) => fetch(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), cache: 'no-store',
}).then(parse);
const get = (path, params) => {
  const p = new URLSearchParams(); for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  const qs = p.toString();
  return fetch(path + (qs ? `?${qs}` : ''), { cache: 'no-store' }).then(parse);
};

export const authStatus = () => fetch('/api/auth/status', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : { enabled: false })).catch(() => ({ enabled: false }));
export const getAuthSession = async () => {
  try {
    const r = await fetch('/api/auth/get-session', { cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
};
export const signInEmail = (email, password) => post('/api/auth/sign-in/email', { email, password });
export const signUpEmail = (name, email, password) => post('/api/auth/sign-up/email', { name, email, password, callbackURL: `${location.origin}/` });
export const signOutAuth = () => post('/api/auth/sign-out', {}).catch(() => null);
export const requestPasswordReset = (email) => post('/api/auth/request-password-reset', { email, redirectTo: `${location.origin}/` });
export const resetPassword = (token, newPassword) => post('/api/auth/reset-password', { token, newPassword });
export const sendVerificationEmail = (email) => post('/api/auth/send-verification-email', { email, callbackURL: `${location.origin}/` });

export const isAdminUser = (user) => String(user?.role || '').split(',').map((s) => s.trim().toLowerCase()).includes('admin');
export const roleLabel = (role) => {
  const list = String(role || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (list.includes('owner')) return 'Propriétaire';
  if (list.includes('admin')) return 'Admin';
  return 'Membre';
};

// --- Workspaces (Better Auth organizations) ---
export const listOrganizations = () => get('/api/auth/organization/list');
export const createOrganization = (name, slug) => post('/api/auth/organization/create', { name, slug });
export const setActiveOrganization = (organizationId) => post('/api/auth/organization/set-active', { organizationId });
export const getFullOrganization = (organizationId) => get('/api/auth/organization/get-full-organization', { organizationId });
export const listMembers = (organizationId) => get('/api/auth/organization/list-members', { organizationId });
export const listInvitations = (organizationId) => get('/api/auth/organization/list-invitations', { organizationId });
export const inviteMember = ({ email, role = 'member', organizationId }) => post('/api/auth/organization/invite-member', { email, role, organizationId });
export const cancelInvitation = (invitationId) => post('/api/auth/organization/cancel-invitation', { invitationId });
export const acceptInvitation = (invitationId) => post('/api/auth/organization/accept-invitation', { invitationId });
export const rejectInvitation = (invitationId) => post('/api/auth/organization/reject-invitation', { invitationId });
export const updateMemberRole = ({ memberId, role, organizationId }) => post('/api/auth/organization/update-member-role', { memberId, role, organizationId });
export const removeMember = ({ memberId, organizationId }) => post('/api/auth/organization/remove-member', { memberId, organizationId });
export const leaveOrganization = (organizationId) => post('/api/auth/organization/leave', { organizationId });
export const updateOrganization = ({ organizationId, data }) => post('/api/auth/organization/update', { organizationId, data });

// --- Plateforme (admin) ---
export const adminSetRole = (userId, role) => post('/api/auth/admin/set-role', { userId, role });
export const adminBanUser = (userId, opts = {}) => post('/api/auth/admin/ban-user', { userId, ...opts });
export const adminUnbanUser = (userId) => post('/api/auth/admin/unban-user', { userId });
export const adminRevokeUserSessions = (userId) => post('/api/auth/admin/revoke-user-sessions', { userId });
