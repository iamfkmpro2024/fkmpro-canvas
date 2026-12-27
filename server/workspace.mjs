// Multi-tenant workspace context: one isolated data root per personal or organization workspace.
// When auth is disabled (local mode), the workspace is the legacy DATA_DIR root ("local").
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { envValue } from './env.mjs';

export const APP_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DATA_DIR = path.resolve(envValue('DATA', path.join(APP_DIR, 'data')));
export const WORKSPACES_DIR = path.join(DATA_DIR, 'workspaces');
export const LOCAL_KEY = 'local';
const SAFE_KEY = /^[A-Za-z0-9_-]{1,80}$/;

let saasMode = false;
const als = new AsyncLocalStorage();

export const LOCAL_CONTEXT = Object.freeze({
  key: LOCAL_KEY, type: 'local', root: DATA_DIR, saas: false,
  userId: null, orgId: null, user: null, session: null,
  isAdmin: true, workspaceRole: 'owner', permissionAdmin: true,
});

function assertKey(key) {
  if (typeof key !== 'string' || !SAFE_KEY.test(key)) throw new Error('Clé de workspace invalide');
  return key;
}

export function personalKey(userId) {
  if (!userId) throw new Error('Identifiant utilisateur manquant');
  const raw = `user_${String(userId)}`;
  if (!SAFE_KEY.test(raw)) throw new Error('Identifiant utilisateur invalide');
  return raw;
}
export function orgKey(orgId) {
  if (!orgId) throw new Error('Identifiant d’organisation manquant');
  const raw = `org_${String(orgId)}`;
  if (!SAFE_KEY.test(raw)) throw new Error('Identifiant d’organisation invalide');
  return raw;
}
export function parseWorkspaceKey(key) {
  assertKey(key);
  if (key === LOCAL_KEY) return { type: 'local' };
  if (key.startsWith('user_')) return { type: 'personal', userId: key.slice(5) };
  if (key.startsWith('org_')) return { type: 'organization', orgId: key.slice(4) };
  return { type: 'unknown' };
}
export function rootForKey(key) {
  assertKey(key);
  if (key === LOCAL_KEY) return DATA_DIR;
  return path.join(WORKSPACES_DIR, key);
}

export function normalizeContext(ctx) {
  if (!ctx) return LOCAL_CONTEXT;
  if (ctx.key === LOCAL_KEY) return { ...LOCAL_CONTEXT, ...ctx, type: 'local', root: DATA_DIR, saas: false, isAdmin: true, workspaceRole: 'owner' };
  const key = assertKey(ctx.key);
  const parsed = parseWorkspaceKey(key);
  return {
    ...ctx, key, type: parsed.type, userId: parsed.userId || ctx.userId || null, orgId: parsed.orgId || ctx.orgId || null,
    root: rootForKey(key), saas: true,
    isAdmin: !!ctx.isAdmin, workspaceRole: ctx.workspaceRole || (parsed.type === 'personal' ? 'owner' : 'member'),
  };
}
export function currentWorkspace() { return als.getStore() || LOCAL_CONTEXT; }
export function ensureWorkspaceDir(ctx = currentWorkspace()) {
  const root = ctx.root || DATA_DIR;
  fs.mkdirSync(root, { recursive: true });
  return root;
}
export function runWithWorkspace(ctx, fn) {
  const full = normalizeContext(ctx);
  ensureWorkspaceDir(full);
  return als.run(full, fn);
}
export function runWithWorkspaceKey(key, extra, fn) {
  const args = typeof extra === 'function' ? [undefined, extra] : [extra, fn];
  const ctx = { key, ...(args[0] || {}) };
  return runWithWorkspace(ctx, args[1]);
}
export function isSaasMode() { return saasMode; }
export function setSaasMode(on) { saasMode = !!on; }

export function listWorkspaceKeys() {
  if (!saasMode) return [LOCAL_KEY];
  if (!fs.existsSync(WORKSPACES_DIR)) return [];
  return fs.readdirSync(WORKSPACES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && SAFE_KEY.test(d.name) && (d.name.startsWith('user_') || d.name.startsWith('org_')))
    .map((d) => d.name);
}
export function workspaceRoot(ctx = currentWorkspace()) {
  return ctx.root || DATA_DIR;
}
