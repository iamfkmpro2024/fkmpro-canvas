#!/usr/bin/env node
// Videowise — local server: serves the app (dist/), the JSON API and the generated files.
// Start: node server.mjs [--port 47700] [--no-open]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream';
import { APP_DIR, DATA_DIR, publicSettings, patchSettings } from './server/settings.mjs';
import * as store from './server/store.mjs';
import { getCatalog, invalidateCatalog, PROVIDERS, providerList } from './server/catalog.mjs';
import { createJob, listJobs, resumeJobs, resumeAllWorkspaces, shutdownJobs, publicAsset, assist, retryCheck, estimateCost, previewJob, quoteJob } from './server/jobs.mjs';
import { sweepTransport, testStorage, transportStats, ensureDuration } from './server/transport.mjs';
import { deriveAsset } from './server/derive.mjs';
import { previzStart, previzFrame, previzFinish, previzCancel } from './server/previz.mjs';
import * as agent from './server/agent.mjs';
import * as skills from './server/skills.mjs';
import { HttpError, MIME_BY_EXT, dirSizeAsync, scrub, isSafeId } from './server/util.mjs';
import { hasFfmpeg, initFfmpeg, ensureThumb, needsThumb, deriveMedia, probeMedia } from './server/media.mjs';
import { envValue } from './server/env.mjs';
import { initAuth, authEnabled, authHandler, getAuthSession, closeAuth, workspaceContextForSession, listWorkspaceOptions, userCanAccessWorkspace } from './server/auth.mjs';
import { runWithWorkspace, runWithWorkspaceKey, currentWorkspace, isSaasMode, listWorkspaceKeys, parseWorkspaceKey, rootForKey } from './server/workspace.mjs';
import { migrateLegacyData, legacyMigrationPending } from './server/migration.mjs';
import { initCredits, closeCredits, getWallet, priceModelJob, listReviewHolds, adminAdjustWallet, creditsStorage } from './server/credits.mjs';
import { adminOverview, adminWorkspaces, adminAdjust, adminResolveHold } from './server/admin.mjs';

const VERSION = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version;
const args = process.argv.slice(2);
const argVal = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const BASE_PORT = Number(argVal('--port') || envValue('PORT') || process.env.PORT || 47700);
const LISTEN_HOST = String(envValue('HOST', '127.0.0.1')).trim() || '127.0.0.1';
const OPEN = !args.includes('--no-open') && envValue('NO_OPEN') !== '1';
const DIST = path.join(APP_DIR, 'dist');
// A fresh session token on every start, never persisted to disk.
const TOKEN = crypto.randomBytes(24).toString('hex');
let PORT = BASE_PORT;

// ---------------------------------------------------------------- helpers
function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': typeof body === 'string' || Buffer.isBuffer(body) ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}
async function readBody(req, limit) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new HttpError(413, 'Fichier ou requête trop volumineux'); chunks.push(c); }
  return Buffer.concat(chunks);
}
async function readJsonBody(req, limit = 30 * 1024 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new HttpError(400, 'JSON invalide'); }
}
const stream = (res, file, opts) => pipeline(fs.createReadStream(file, opts), res, (e) => { if (e && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('[fichier]', scrub(e.message)); });
function serveFile(req, res, file, { immutable = false, privateCache = false } = {}) {
  let st; try { st = fs.statSync(file); } catch { return send(res, 404, 'Introuvable'); }
  if (!st.isFile()) return send(res, 404, 'Introuvable');
  const ext = path.extname(file).slice(1).toLowerCase();
  const type = MIME_BY_EXT[ext] || 'application/octet-stream';
  const cacheControl = immutable ? (privateCache ? 'private, max-age=3600' : 'public, max-age=31536000, immutable') : 'no-cache';
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': cacheControl };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
    if (start < 0) start = 0; if (end >= st.size) end = st.size - 1;
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return stream(res, file, { start, end });
  }
  res.writeHead(200, { ...base, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  stream(res, file);
}
// Public deployment: VIDEOWISE_PUBLIC_URL / VIDEOWISE_DEV_ORIGIN (FKM_ legacy accepted; comma-separated)
// add their hosts + origins; VIDEOWISE_ALLOWED_HOSTS adds extra Host headers (www., proxy hostname…).
const PUBLIC_ORIGINS = [envValue('DEV_ORIGIN'), envValue('PUBLIC_URL')]
  .filter(Boolean).flatMap((v) => String(v).split(',')).map((v) => v.trim().replace(/\/+$/, '')).filter(Boolean);
const EXTRA_HOSTS = (() => {
  const out = [];
  for (const o of PUBLIC_ORIGINS) { try { out.push(new URL(o).host.toLowerCase()); } catch { /* ignore */ } }
  for (const h of String(envValue('ALLOWED_HOSTS', '')).split(',')) { const v = h.trim().toLowerCase(); if (v) out.push(v); }
  return out;
})();
const allowedHosts = () => new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, ...EXTRA_HOSTS]);
// Extra Host headers (www., proxy hostname…) are also accepted as browser origins with the public scheme.
const EXTRA_ORIGINS = (() => {
  const schemes = new Set();
  for (const o of PUBLIC_ORIGINS) { try { schemes.add(new URL(o).protocol.replace(/:$/, '')); } catch { /* ignore */ } }
  if (!schemes.size) schemes.add('http');
  return EXTRA_HOSTS.flatMap((h) => [...schemes].map((sc) => `${sc}://${h}`));
})();
const allowedOrigins = () => new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, ...PUBLIC_ORIGINS, ...EXTRA_ORIGINS]);
// Better Auth : URL publique, origines autorisées et base PostgreSQL (DATABASE_URL / VIDEOWISE_DATABASE_URL).
const AUTH_BASE_URL = PUBLIC_ORIGINS.find((o) => o.startsWith('https://')) || PUBLIC_ORIGINS[0] || `http://127.0.0.1:${BASE_PORT}`;
const AUTH_DATABASE_URL = envValue('DATABASE_URL') || process.env.DATABASE_URL || '';
const AUTH_ORIGINS = [...new Set([
  ...PUBLIC_ORIGINS,
  ...EXTRA_ORIGINS,
  `http://127.0.0.1:${BASE_PORT}`, `http://localhost:${BASE_PORT}`,
].filter(Boolean))];
function authOriginAllowed(req) {
  const origin = req.headers.origin;
  let o = origin || '';
  if (!o && req.headers.referer) { try { o = new URL(req.headers.referer).origin; } catch { /* ignore */ } }
  if (!o) return true; // non-browser client; Better Auth still rejects cookie requests with no origin
  return allowedOrigins().has(o);
}
// Optional HTTP Basic Auth gate for public deployments (VIDEOWISE_BASIC_PASSWORD; user defaults to "videowise").
const BASIC_USER = envValue('BASIC_USER', 'videowise');
const BASIC_HASH = (() => {
  const pw = envValue('BASIC_PASSWORD');
  return pw ? crypto.createHash('sha256').update(`${BASIC_USER}:${pw}`).digest() : null;
})();
function isAuthorized(req) {
  if (!BASIC_HASH) return true;
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(String(req.headers.authorization || ''));
  if (!m) return false;
  let decoded = '';
  try { decoded = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return false; }
  const got = crypto.createHash('sha256').update(decoded).digest();
  return crypto.timingSafeEqual(BASIC_HASH, got);
}
const CSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// ------------------------------------------------------------------ routes
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });

route('GET', '/api/session', () => ({ token: TOKEN, version: VERSION, ...(authEnabled() ? {} : { dataDir: DATA_DIR }), ffmpeg: hasFfmpeg(), app: 'videowise' }));
route('GET', '/api/admin/overview', async ({ req }) => { requireAdminIfSaas(req); return adminOverview(); });
route('GET', '/api/admin/workspaces', async ({ req }) => { requireAdminIfSaas(req); return adminWorkspaces(); });
route('PATCH', '/api/admin/workspaces/:key/credits', async ({ req, params, body }) => {
  requireAdminIfSaas(req);
  return adminAdjust({ workspaceKey: params.key, body: body || {}, adminUserId: req.ws?.userId || null });
});
route('GET', '/api/admin/holds', async ({ req, query }) => { requireAdminIfSaas(req); return { holds: await listReviewHolds(query.get('workspace') || null, 100) }; });
route('POST', '/api/admin/holds/:id/resolve', async ({ req, params, body }) => {
  requireAdminIfSaas(req);
  return adminResolveHold({ holdId: params.id, action: body?.action, actualCredits: body?.actualCredits, adminUserId: req.ws?.userId || null });
});
route('GET', '/api/wallet', async () => {
  if (!authEnabled()) return { enabled: false };
  const wallet = await getWallet(currentWorkspace().key);
  return { enabled: true, ...wallet };
});
route('GET', '/api/workspace', async ({ req }) => {
  const ws = currentWorkspace();
  const list = authEnabled() && req.auth ? await listWorkspaceOptions(req, req.auth) : [];
  const active = { key: ws.key, type: ws.type, id: ws.orgId || null, role: ws.workspaceRole || 'owner', isAdmin: !!ws.isAdmin };
  const name = (list.find((o) => o.key === ws.key) || {}).name || (ws.type === 'personal' ? 'Personnel' : 'Espace de travail');
  return { active: { ...active, name }, workspaces: list.map((o) => ({ ...o, active: o.key === ws.key })) };
});
route('GET', '/api/catalog', async ({ query, req }) => {
  const c = await getCatalog({ refresh: query.get('refresh') === '1' });
  if (authEnabled() && !req?.ws?.isAdmin) {
    const providers = Object.fromEntries(Object.entries(c.providers || {}).map(([k, v]) => [k, { ...v, balance: null }]));
    return { ...c, providers };
  }
  return c;
});
route('GET', '/api/balance', async ({ req }) => { requireAdminIfSaas(req); return { guagu: PROVIDERS.guagu.balance ? await PROVIDERS.guagu.balance() : null }; });
// Balances of every active API that exposes one (credit widgets + credit optimizer + settings cards).
// Read server-side with the keys; the browser only gets the amounts.
let balancesCache = null; // 15 s: the widgets may refresh often without calling the providers each time
route('GET', '/api/balances', async ({ query, req }) => {
  requireAdminIfSaas(req);
  const force = query?.get?.('refresh') === '1';
  if (!force && balancesCache && Date.now() - balancesCache.at < 15000) return balancesCache.data;
  const list = providerList().filter((p) => p.enabled && p.hasBalance);
  const entries = await Promise.all(list.map(async (p) => {
    let b = null;
    try { b = await PROVIDERS[p.name].balance(); } catch { b = null; }
    return { id: p.name, label: p.label, type: p.type, amount: b && Number.isFinite(Number(b.amount)) ? Number(b.amount) : null, frozen: Number(b?.frozen) || 0, unit: b?.unit || `cr ${p.label}` };
  }));
  const legacy = (id) => { const e = entries.find((x) => x.id === id); return e && e.amount != null ? { amount: e.amount, frozen: e.frozen, unit: e.unit } : null; };
  const data = { guagu: legacy('guagu'), goodapi: legacy('goodapi'), providers: entries, enabled: Object.fromEntries(providerList().map((p) => [p.name, p.enabled])), at: Date.now() };
  balancesCache = { at: Date.now(), data };
  return data;
});
route('POST', '/api/storage/test', async ({ req }) => { requireAdminIfSaas(req); return testStorage(); });
route('GET', '/api/transport', () => transportStats());
route('GET', '/api/settings', () => publicSettings());
route('PUT', '/api/settings', async ({ body }) => { const r = patchSettings(body); invalidateCatalog(); balancesCache = null; return r; });
// Free provider quote (Wivy): no job, no charge; returns the exact maximum to confirm before submitting.
route('POST', '/api/providers/:name/quote', async ({ params, body }) => {
  if (!isSafeId(params.name)) throw new HttpError(400, 'Fournisseur invalide');
  return quoteJob(params.name, body || {});
});
route('POST', '/api/providers/:name/test', async ({ params, req }) => {
  requireAdminIfSaas(req);
  const p = PROVIDERS[params.name]; if (!p) throw new HttpError(404, 'Fournisseur inconnu');
  try { const r = await p.test(); invalidateCatalog(); return r; } catch (e) { return { ok: false, message: scrub(e.message) }; }
});

route('GET', '/api/canvases', () => ({
  canvases: store.listCanvases().map((c) => { let coverUrl = null; try { if (c.cover) coverUrl = publicAsset(store.getAsset(c.cover)).thumbUrl; } catch { /* deleted */ } return { ...c, coverUrl }; }),
  folders: store.listFolders('canvas'),
}));
route('POST', '/api/canvases', ({ body }) => store.createCanvas(body || {}));
route('GET', '/api/canvases/:id', ({ params }) => store.getCanvas(params.id));
route('PUT', '/api/canvases/:id', ({ params, body }) => { const d = store.saveCanvas(params.id, body || {}); return { id: d.id, updatedAt: d.updatedAt, name: d.name }; });
route('PATCH', '/api/canvases/:id', ({ params, body }) => { const d = store.saveCanvas(params.id, { name: body?.name, folderId: body?.folderId }); return { id: d.id, name: d.name, folderId: d.folderId, updatedAt: d.updatedAt }; });
route('DELETE', '/api/canvases/:id', ({ params }) => { store.deleteCanvas(params.id); return { ok: true }; });
route('POST', '/api/canvases/:id/duplicate', ({ params }) => { const d = store.duplicateCanvas(params.id); return { id: d.id, name: d.name }; });

route('GET', '/api/folders', ({ query }) => store.listFolders(query.get('scope') || undefined));
route('POST', '/api/folders', ({ body }) => store.createFolder(body || {}));
route('PATCH', '/api/folders/:id', ({ params, body }) => store.renameFolder(params.id, body?.name));
route('DELETE', '/api/folders/:id', ({ params }) => { store.deleteFolder(params.id); return { ok: true }; });

route('GET', '/api/assets', ({ query }) => {
  const lib = query.get('library');
  return store.listAssets({ library: lib === '1' ? true : lib === '0' ? false : undefined, canvasId: query.get('canvasId') || undefined, kind: query.get('kind') || undefined }).map(publicAsset);
});
route('POST', '/api/assets', async ({ req }) => {
  const buf = await readBody(req, 400 * 1024 * 1024);
  if (!buf.length) throw new HttpError(400, 'Fichier vide');
  let name = ''; try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { /* keep empty */ }
  const a = store.addAsset(buf, { name, origin: 'upload', canvasId: String(req.headers['x-canvas-id'] || '') || null, library: req.headers['x-library'] === '1', category: String(req.headers['x-category'] || 'none') });
  ensureThumb(a, store.assetPath(a)).catch(() => {});
  if (a.kind !== 'image') { const info = await probeMedia(store.assetPath(a)).catch(() => null); store.audioOnlyFix(a.id, info); if (info?.duration) store.patchAsset(a.id, { duration: info.duration, ...(info.width && info.hasVideo ? { width: info.width, height: info.height } : {}) }); } // duration known from the start (reference limits)
  store.flushAssets();
  return publicAsset(store.getAsset(a.id));
});
route('GET', '/api/assets/:id', ({ params }) => publicAsset(store.getAsset(params.id)));
route('PATCH', '/api/assets/:id', ({ params, body }) => publicAsset(store.patchAsset(params.id, body || {})));
// Durations of video / audio files (measured once with ffprobe): the composer checks reference limits with them.
route('GET', '/api/assets-meta', async ({ query }) => {
  const ids = String(query.get('ids') || '').split(',').filter(isSafeId).slice(0, 60);
  const out = [];
  for (const id of ids) { try { const a = store.getAsset(id); const d = await ensureDuration(a); out.push({ id, kind: a.kind, duration: d, width: a.width, height: a.height }); } catch { out.push({ id, missing: true }); } }
  return out;
});
route('DELETE', '/api/assets/:id', ({ params }) => { store.deleteAsset(params.id); return { ok: true }; });

// Presets: the built-in ones live in the interface; here the user's own presets and the example images.
// Example media: an image (its light preview) or a video (played on hover in the panel).
const assetThumb = (id) => { try { return id ? publicAsset(store.getAsset(id)).thumbUrl : null; } catch { return null; } };
const assetKind = (id) => { try { return id ? store.getAsset(id).kind : null; } catch { return null; } };
const presetOut = (p) => ({ ...p, imageUrl: assetThumb(p.imageAssetId), imageKind: assetKind(p.imageAssetId) });
route('GET', '/api/presets', () => {
  const p = store.listPresets();
  const covers = {};
  for (const [k, id] of Object.entries(p.covers)) { const u = assetThumb(id); if (u) covers[k] = { assetId: id, url: u, kind: assetKind(id) }; }
  return { custom: p.custom.map(presetOut), covers };
});
route('POST', '/api/presets', ({ body }) => presetOut(store.createPreset(body || {})));
route('PATCH', '/api/presets/:id', ({ params, body }) => presetOut(store.updatePreset(params.id, body || {})));
route('DELETE', '/api/presets/:id', ({ params }) => { store.deletePreset(params.id); return { ok: true }; });
route('PUT', '/api/presets/covers/:id', ({ params, body }) => { store.setPresetCover(params.id, body?.assetId || null); return { ok: true }; });

route('GET', '/api/jobs', ({ query }) => listJobs({
  ids: query.get('ids') ? query.get('ids').split(',').filter(isSafeId).slice(0, 200) : undefined,
  canvasId: query.get('canvasId') || undefined, kind: query.get('kind') || undefined, status: query.get('status') || undefined, limit: Math.min(1000, Number(query.get('limit')) || 300),
}));
route('POST', '/api/jobs', async ({ body }) => createJob(body || {}));
route('POST', '/api/jobs/preview', async ({ body }) => previewJob(body || {}));
route('POST', '/api/jobs/:id/check', ({ params }) => retryCheck(params.id));
route('POST', '/api/estimate', async ({ body }) => { const c = await getCatalog(); const m = [...c.image, ...c.video, ...c.text, ...c.audio].find((x) => x.id === body?.modelId); if (!m) return null; const est = estimateCost(m, body.params || {}); return { ...est, ...(isSaasMode() ? { saas: priceModelJob(m, est, m.kind) } : {}) }; });
route('POST', '/api/assist', async ({ body }) => assist(body || {}));

// Continuity Lock sheets (characters, sets, light, palette, style, ambience).
const sheetOut = (sh) => ({ ...sh, imageUrls: sh.images.map((id) => { try { return publicAsset(store.getAsset(id)).thumbUrl; } catch { return null; } }), voiceUrl: (() => { try { return sh.voiceAssetId ? publicAsset(store.getAsset(sh.voiceAssetId)).url : null; } catch { return null; } })() });
route('GET', '/api/continuity', () => ({ sheets: store.listSheets().map(sheetOut) }));
route('POST', '/api/continuity', ({ body }) => sheetOut(store.createSheet(body || {})));
route('PATCH', '/api/continuity/:id', ({ params, body }) => sheetOut(store.updateSheet(params.id, body || {})));
route('DELETE', '/api/continuity/:id', ({ params }) => { store.deleteSheet(params.id); return { ok: true }; });

// Video tools: frames, segments, audio, mute, soundtrack, assembly (ffmpeg, local, free). Originals untouched.
route('POST', '/api/media/derive', async ({ body }) => deriveAsset(body || {}));
// Préviz 3D (Three.js): the browser streams JPEG frames, ffmpeg encodes a clean H.264 MP4 asset.
route('POST', '/api/previz/start', ({ body }) => previzStart(body || {}));
route('POST', '/api/previz/frame/:id', async ({ params, req }) => previzFrame(params.id, await readBody(req, 5 * 1024 * 1024)));
route('POST', '/api/previz/finish/:id', ({ params }) => previzFinish(params.id));
route('POST', '/api/previz/cancel/:id', ({ params }) => previzCancel(params.id));
// In-app agent (chat with tools). The run is streamed (Server-Sent Events); canvas tools are executed by the
// open editor, which posts their results back; every generation it launches is confirmed by the user.
route('GET', '/api/agent/info', async () => { const cat = await getCatalog(); const s = publicSettings(); return { models: agent.agentModels(cat), defaultModel: s.agent.modelId, roots: s.agent.roots, confirmGenerations: s.agent.confirmGenerations, mode: s.agent.mode, budget: s.agent.budget, autoMaxSteps: s.agent.autoMaxSteps }; });
route('GET', '/api/agent/conversations', () => agent.listConversations());
route('GET', '/api/agent/conversations/:id', ({ params }) => { const c = agent.getConversation(params.id); return { ...c, skills: c.skills || [], messages: c.messages.map((m) => (m.attachments ? { ...m, attachments: m.attachments.map(({ text, ...t }) => t) } : m)) }; });
route('PATCH', '/api/agent/conversations/:id', ({ params, body }) => agent.patchConversation(params.id, body || {}));
route('DELETE', '/api/agent/conversations/:id', ({ params }) => { agent.deleteConversation(params.id); return { ok: true }; });
route('POST', '/api/agent/runs', async ({ req, res, body }) => { await agent.runAgent(req, res, body || {}); });
route('POST', '/api/agent/runs/:id/tool-result', ({ params, body }) => agent.submitToolResult(params.id, String(body?.callId || ''), body?.result));
route('POST', '/api/agent/runs/:id/stop', ({ params }) => agent.stopRun(params.id));
route('POST', '/api/agent/runs/:id/message', ({ params, body }) => agent.postRunMessage(params.id, body?.text));
// Agent skills: Markdown instruction packs in data/skills, tagged "/nom" in the chat.
route('GET', '/api/skills', () => ({ skills: skills.listSkills() }));
route('GET', '/api/skills/:slug', ({ params }) => skills.getSkill(params.slug));
route('POST', '/api/skills', ({ body }) => skills.createSkill(body || {}));
route('POST', '/api/skills/import-zip', async ({ req }) => skills.importSkillsZip(await readBody(req, 20 * 1024 * 1024)));
route('PATCH', '/api/skills/:slug', ({ params, body }) => skills.updateSkill(params.slug, body || {}));
route('PUT', '/api/skills/:slug/canvases/:canvasId', ({ params, body }) => { if (!isSafeId(params.canvasId)) throw new HttpError(400, 'Canevas invalide'); return skills.linkSkill(params.slug, params.canvasId, body?.on !== false); });
route('DELETE', '/api/skills/:slug', ({ params }) => { skills.deleteSkill(params.slug); return { ok: true }; });
const sizeCaches = new Map(); // workspace key -> { at, v, p }
function storageSize() {
  const key = currentWorkspace().key;
  const hit = sizeCaches.get(key);
  if (hit?.v && Date.now() - hit.at < 60000) return Promise.resolve(hit.v);
  if (hit?.p) return hit.p;
  const entry = hit || { at: 0, v: null, p: null };
  entry.p = dirSizeAsync(currentWorkspace().root).then((v) => { entry.at = Date.now(); entry.v = v; entry.p = null; sizeCaches.set(key, entry); return v; }, (e) => { entry.p = null; throw e; });
  sizeCaches.set(key, entry);
  return entry.p;
}
route('GET', '/api/stats', async () => ({ storage: await storageSize(), canvases: store.listCanvases().length, assets: store.listAssets().length }));
route('POST', '/api/open-data-folder', ({ req }) => { if (authEnabled()) throw new HttpError(403, 'Indisponible en mode SaaS.'); if (process.platform === 'win32') spawn('explorer.exe', [DATA_DIR], { detached: true, stdio: 'ignore' }).unref(); return { ok: true }; });

function requireAdminIfSaas(req) {
  if (isSaasMode() && !req?.ws?.isAdmin) throw new HttpError(403, 'Réservé aux administrateurs de la plateforme.');
}
function findAssetWorkspace({ file, id }) {
  for (const key of listWorkspaceKeys()) {
    try {
      const raw = fs.readFileSync(path.join(rootForKey(key), 'assets.json'), 'utf8');
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) continue;
      const a = id ? list.find((x) => x.id === id) : list.find((x) => x.file === file);
      if (a) return { key, asset: a };
    } catch { /* workspace without assets */ }
  }
  return null;
}
async function serveInWorkspace(req, res, kind, name) {
  if (kind === 'files') {
    if (!/^as_[a-z0-9]+[\w.-]*$/i.test(name)) return send(res, 404, 'Introuvable');
    return serveFile(req, res, path.join(store.filesDir(), name), { immutable: true, privateCache: authEnabled() });
  }
  const id = name.replace(/\.jpg$/i, '');
  let a = null; try { a = store.getAsset(id); } catch { return send(res, 404, 'Introuvable'); }
  const t = await ensureThumb(a, store.assetPath(a)).catch(() => null);
  return serveFile(req, res, t || store.assetPath(a), { immutable: !!t || !needsThumb(a), privateCache: authEnabled() });
}
async function serveProtectedAsset(req, res, kind, p) {
  if (!authEnabled()) return serveInWorkspace(req, res, kind, path.basename(p));
  const sess = await getAuthSession(req);
  if (!sess) return send(res, 401, 'Connexion requise');
  const prefix = kind === 'files' ? '/files/' : '/thumbs/';
  const segs = p.slice(prefix.length).split('/').filter(Boolean);
  let wsKey = null; let name = '';
  if (segs.length === 2 && /^(user_|org_)/.test(segs[0])) { wsKey = segs[0]; name = segs[1]; }
  else if (segs.length === 1) { name = segs[0]; }
  else return send(res, 404, 'Introuvable');
  if (!wsKey) {
    const found = findAssetWorkspace(kind === 'files' ? { file: name } : { id: name.replace(/\.jpg$/i, '') });
    if (!found) return send(res, 404, 'Introuvable');
    wsKey = found.key;
  }
  if (!(await userCanAccessWorkspace(req, sess, wsKey))) return send(res, 404, 'Introuvable');
  return runWithWorkspaceKey(wsKey, {}, () => serveInWorkspace(req, res, kind, name));
}

// ------------------------------------------------------------------ server
const server = http.createServer(async (req, res) => {
  try {
    // Container/reverse-proxy health check (does not expose the session token or data).
    if (req.method === 'GET' && (req.url === '/healthz' || req.url.startsWith('/healthz?'))) return send(res, 200, { ok: true, app: 'videowise', version: VERSION });
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Videowise", charset="UTF-8"', 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Authentification requise');
    }
    if (!allowedHosts().has(String(req.headers.host || '').toLowerCase())) return send(res, 421, 'Hôte refusé');
    const url = new URL(req.url, `http://${req.headers.host}`);
    let p; try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'Adresse invalide'); }
    if (p === '/api/auth/status') return send(res, 200, { enabled: authEnabled() });
    if (authEnabled() && p.startsWith('/api/auth/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !authOriginAllowed(req)) return send(res, 403, { error: 'Origine refusée' });
      return authHandler()(req, res);
    }
    if (p.startsWith('/api/')) {
      const authSess = authEnabled() ? await getAuthSession(req) : null;
      if (authEnabled() && !authSess) return send(res, 401, { error: 'Connexion requise — connectez-vous pour continuer.' });
      req.auth = authSess || null;
      const wsCtx = authEnabled() ? await workspaceContextForSession(req, authSess) : currentWorkspace();
      if (!wsCtx) return send(res, 401, { error: 'Connexion requise — connectez-vous pour continuer.' });
      req.ws = wsCtx;
      return await runWithWorkspace(wsCtx, async () => {
        if (wsCtx.isAdmin && wsCtx.type === 'personal' && legacyMigrationPending()) {
          try { migrateLegacyData(wsCtx.key, wsCtx.userId); } catch (e) { console.error('[migration] échec :', scrub(e?.message || e)); }
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const origin = req.headers.origin;
          if ((origin && !allowedOrigins().has(origin)) || req.headers['x-fkm-token'] !== TOKEN) return send(res, 403, { error: 'Session expirée — recharge la page (F5).' });
        }
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const m = r.re.exec(p);
          if (!m) continue;
          const ctype = String(req.headers['content-type'] || '');
          const body = req.method !== 'GET' && !(r.method === 'POST' && p === '/api/assets') && ctype.includes('json') ? await readJsonBody(req) : undefined;
          const out = await r.handler({ req, res, params: m.groups || {}, query: url.searchParams, body });
          if (res.headersSent || res.writableEnded) return undefined; // streamed answer (agent)
          return send(res, 200, out ?? null);
        }
        return send(res, 404, { error: 'Route inconnue' });
      });
    }
    if (p.startsWith('/thumbs/')) return await serveProtectedAsset(req, res, 'thumbs', p);
    if (p.startsWith('/files/')) return await serveProtectedAsset(req, res, 'files', p);
    // static app
    const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const file = path.join(DIST, rel);
    const inside = path.relative(DIST, file);
    if (inside && !inside.startsWith('..') && !path.isAbsolute(inside) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      if (rel === 'index.html') res.setHeader('Content-Security-Policy', CSP);
      return serveFile(req, res, file, { immutable: rel.startsWith('assets/') });
    }
    if (!fs.existsSync(path.join(DIST, 'index.html'))) return send(res, 503, 'Interface non construite : lance « npm run build » dans le dossier de l’application.');
    res.setHeader('Content-Security-Policy', CSP);
    return serveFile(req, res, path.join(DIST, 'index.html'));
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error('[erreur]', scrub(e?.stack || e));
    if (!res.headersSent) send(res, status, { error: scrub(e?.message || 'Erreur interne') });
    else res.end();
  }
});
server.requestTimeout = 0; // uploads and long requests
server.headersTimeout = 60000;

function openBrowser(url) {
  if (!OPEN) return;
  const p = process.platform === 'win32' ? spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }) // opens the default browser
    : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
  p.on('error', () => console.log(`  Ouvre ${url} dans ton navigateur.`)); // no desktop (server, WSL…): just say where to go
  p.unref();
}
// Another Videowise on this port working on the SAME data folder?
async function alreadyRunning(port, ms = 1500) {
  try { const r = await fetch(`http://127.0.0.1:${port}/api/session`, { signal: AbortSignal.timeout(ms) }); const j = await r.json(); return j?.app === 'videowise' && path.resolve(String(j.dataDir || '')) === path.resolve(DATA_DIR); } catch { return false; }
}
// One instance per data folder: two servers writing the same JSON files would overwrite each other.
const LOCK_FILE = path.join(DATA_DIR, '.lock');
async function checkLock() {
  let l = null; try { l = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch { return; }
  if (!l?.pid || l.pid === process.pid) return;
  let alive = false; try { process.kill(l.pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
  if (!alive) return; // stale lock
  for (let i = 0; i < 4 && l.port; i++) { // busy (big save, ffmpeg…): give it time to answer
    if (await alreadyRunning(l.port, 3000)) {
      console.log(`Videowise est déjà ouvert sur ce dossier de données : http://127.0.0.1:${l.port}`);
      openBrowser(`http://127.0.0.1:${l.port}`); process.exit(0);
    }
  }
  if (isNodeProcess(l.pid)) { // alive, ours, but not answering: never start a second writer on the same files
    console.error(`Un autre Videowise (processus ${l.pid}) utilise déjà ce dossier de données mais ne répond pas. Ferme sa fenêtre puis relance. Rien n’a été démarré, pour ne pas abîmer tes données.`);
    process.exit(1);
  }
}
// The PID of an old lock may now belong to another program (after a reboot): only a Node process counts.
function isNodeProcess(pid) {
  try {
    if (process.platform === 'win32') return /node/i.test(spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 8000, windowsHide: true }).stdout || '');
    return /node/i.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
  } catch { return process.platform !== 'win32' && process.platform !== 'linux'; } // unknown (macOS): assume it is ours
}
const writeLock = () => { try { fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, port: PORT, at: Date.now() })); } catch { /* optional */ } };
const dropLock = () => { try { if (JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')).pid === process.pid) fs.rmSync(LOCK_FILE, { force: true }); } catch { /* gone */ } };
let attempt = 0;
server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE' || e.code === 'EACCES') { // port taken, or reserved by Windows (Hyper-V ranges)
    if (e.code === 'EADDRINUSE' && await alreadyRunning(PORT)) { console.log(`Videowise tourne déjà : http://127.0.0.1:${PORT}`); openBrowser(`http://127.0.0.1:${PORT}`); process.exit(0); }
    if (++attempt <= 10) { PORT += 1; return server.listen(PORT, LISTEN_HOST); }
  }
  console.error('Démarrage impossible :', e.message); process.exit(1);
});
server.on('listening', () => {
  const url = `http://127.0.0.1:${PORT}`;
  writeLock();
  console.log(`\n  Videowise ${VERSION} — ${url}\n  Données : ${DATA_DIR}\n  (Ferme cette fenêtre pour arrêter l'application.)\n`);
  if (isSaasMode()) {
    resumeAllWorkspaces();
    for (const key of listWorkspaceKeys()) {
      try { runWithWorkspaceKey(key, {}, () => setTimeout(() => sweepTransport({ activeJobIds: listJobs({ status: 'active' }).map((j) => j.id) }).catch(() => {}), 20000)); } catch { /* ignore */ }
    }
  } else {
    resumeJobs();
    setTimeout(() => sweepTransport({ activeJobIds: listJobs({ status: 'active' }).map((j) => j.id) }).catch(() => {}), 20000);
  }
  getCatalog().then((c) => console.log(`  Modèles : ${c.image.length} image · ${c.video.length} vidéo · ${c.text.length} texte`)).catch(() => {});
  openBrowser(url);
});
function stop() { shutdownJobs(); try { store.flushAll(); } catch {} dropLock(); closeCredits().catch(() => {}); closeAuth().catch(() => {}); process.exit(0); }
process.on('SIGINT', stop); process.on('SIGTERM', stop); process.on('SIGHUP', stop); process.on('SIGBREAK', stop);
process.on('exit', dropLock);
process.on('unhandledRejection', (e) => console.error('[promesse]', scrub(e?.stack || e)));
// Keep serving: one failed request must not stop running generations (they are saved and resumable anyway).
process.on('uncaughtException', (e) => { console.error('[erreur inattendue]', scrub(e?.stack || e)); try { store.flushAll(); } catch { /* logged */ } });

await checkLock();
await initFfmpeg(); // detected once here, never in the middle of a request
try {
  const a = await initAuth({ baseURL: AUTH_BASE_URL, trustedOrigins: AUTH_ORIGINS, databaseUrl: AUTH_DATABASE_URL });
  await initCredits();
  if (a.enabled) console.log(`  Auth : Better Auth (${a.storage})${a.requireEmailVerification ? ' — vérification e-mail requise' : ''}${a.resend ? ' — Resend configuré' : ''} — crédits ${creditsStorage()}`);
} catch (e) {
  console.error(`[auth] initialisation impossible : ${scrub(e?.message || e)}`);
  process.exit(1);
}
PORT = BASE_PORT;
server.listen(PORT, LISTEN_HOST);
