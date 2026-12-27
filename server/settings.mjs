// Settings + API credentials. Platform configuration (provider keys, storage, SaaS pricing) is admin-only;
// each workspace has its own preferences (default models, confirmation threshold, agent settings).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic, registerSecret, HttpError } from './util.mjs';
import { envValue, envNames } from './env.mjs';
import { APP_DIR, DATA_DIR, currentWorkspace, isSaasMode, ensureWorkspaceDir } from './workspace.mjs';

export { APP_DIR, DATA_DIR };
const FILE = path.join(DATA_DIR, 'settings.json');
const PLATFORM_KEYS = ['providers', 'customProviders', 'storage', 'concurrency', 'saas'];
const WORKSPACE_KEYS = ['defaults', 'agent', 'place', 'confirmAbove'];

function defaults() {
  return {
    providers: {
      goodapi: {
        enabled: true,
        baseUrl: 'https://api.goodapi.click',
        keys: { image: { file: '', key: '' }, text: { file: '', key: '' }, video: { file: '', key: '' } },
      },
      guagu: { enabled: true, baseUrl: 'https://chen.guagu.cc', key: { file: '', key: '' } },
      demo: { enabled: true },
    },
    defaults: { image: 'goodapi:gpt-image-2.6', video: 'goodapi:seedance-2.5-720p', text: 'goodapi:gpt-5.6-terra', audio: '' },
    storage: { enabled: false, endpoint: '', region: 'auto', bucket: '', pathStyle: true, prefix: 'fkm-refs/', expiresMinutes: 360, deleteAfter: true, accessKeyId: { file: '', key: '' }, secretAccessKey: { file: '', key: '' } },
    agent: { modelId: 'goodapi:gpt-5.6-terra', roots: [], mode: 'auto', budget: 5, autoMaxSteps: 150, confirmGenerations: true, maxSteps: 16, userName: '', about: '' },
    place: '',
    confirmAbove: 1,
    concurrency: { image: 3, video: 2, text: 3, audio: 2 },
    customProviders: [],
    saas: {
      signupCredits: 20,
      monthlyCredits: 100,
      creditsPerUnit: { cr: 1, $: 100, '€': 100, pts: 1 },
      textRequestCredits: 1,
      unknownPriceCredits: 2,
      dailyJobsLimit: 20,
      monthlyJobsLimit: 300,
      maxConcurrentJobs: 4,
    },
  };
}

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  return out;
}

// ------------------------------------------------------------ platform settings (root)
let platformCache = null;
function platformSettings() {
  if (!platformCache) platformCache = merge(defaults(), readJsonSafe(FILE, {}));
  return platformCache;
}
function savePlatform(next) {
  writeJsonAtomic(FILE, next); // written first: a failed write leaves the previous settings in force
  platformCache = next;
  keyCache.clear();
  prefsCache.clear();
}

// ------------------------------------------------------------ workspace preferences
const prefsCache = new Map(); // root path -> prefs
const prefsFile = (root) => path.join(root, 'settings.json');
function workspaceDefaults() {
  const d = defaults();
  return { defaults: d.defaults, agent: { ...d.agent, roots: [] }, place: d.place, confirmAbove: d.confirmAbove };
}
function getWorkspacePrefs(ctx = currentWorkspace()) {
  const root = ctx.root;
  if (prefsCache.has(root)) {
    // refresh defaults for keys missing from files saved by older versions
    return merge(workspaceDefaults(), prefsCache.get(root));
  }
  const raw = readJsonSafe(prefsFile(root), {});
  const prefs = merge(workspaceDefaults(), { defaults: raw.defaults, agent: raw.agent, place: raw.place, confirmAbove: raw.confirmAbove });
  prefsCache.set(root, prefs);
  return prefs;
}
function saveWorkspacePrefs(prefs, ctx = currentWorkspace()) {
  ensureWorkspaceDir(ctx);
  writeJsonAtomic(prefsFile(ctx.root), prefs);
  prefsCache.set(ctx.root, prefs);
}

let current = null; // legacy local combined settings
export function getSettings() {
  const p = platformSettings();
  if (!isSaasMode()) {
    if (!current || current.__platform !== p) current = { ...p, __platform: p };
    return current;
  }
  // SaaS workspaces inherit platform providers, but use only their own preferences.
  const prefs = getWorkspacePrefs();
  return { ...p, defaults: prefs.defaults, agent: prefs.agent, place: prefs.place, confirmAbove: prefs.confirmAbove };
}
export function saveSettings(next) {
  const clean = { ...next }; delete clean.__platform;
  savePlatform(clean);
  current = null;
}
export function platformConfig() { return platformSettings(); }
export function savePlatformConfig(next) { savePlatform(next); }
export function saveWorkspacePreferences(prefs, ctx) { saveWorkspacePrefs(prefs, ctx); }

// ---------------------------------------------------------------- credentials
export function parseCredentials(raw) {
  raw = String(raw || '').replace(/^\uFEFF/, '');
  try { const j = JSON.parse(raw); if (j && typeof j.key === 'string') return { key: j.key.trim(), url: j.url }; } catch { /* not JSON */ }
  const key = (raw.match(/(sk-guagu-[a-f0-9]{48})/i) || raw.match(/api_key\s*=\s*["']([^"']+)["']/) || raw.match(/["']?\b(sk-[A-Za-z0-9_-]{16,})/) || [])[1];
  const url = (raw.match(/base_url\s*=\s*["']([^"']+)["']/) || [])[1];
  return { key: key ? key.trim() : '', url };
}
const keyCache = new Map();
export function resolveKey(spec, envName) {
  for (const name of Array.isArray(envName) ? envName : envName ? [envName] : []) {
    if (name && process.env[name]) { registerSecret(process.env[name]); return { key: process.env[name], url: null }; }
  }
  if (!spec) return null;
  if (spec.key && spec.key.trim()) { registerSecret(spec.key.trim()); return { key: spec.key.trim(), url: null }; }
  if (!spec.file) return null;
  const cacheKey = spec.file;
  let mtime = 0;
  try { mtime = fs.statSync(spec.file).mtimeMs; } catch { return null; }
  const hit = keyCache.get(cacheKey);
  if (hit && hit.mtime === mtime) return hit.value;
  let value = null;
  try { const c = parseCredentials(fs.readFileSync(spec.file, 'utf8')); if (c.key) { registerSecret(c.key); value = c; } } catch { value = null; }
  keyCache.set(cacheKey, { mtime, value });
  return value;
}
function resolvePlain(spec, envName) {
  for (const name of Array.isArray(envName) ? envName : envName ? [envName] : []) {
    if (name && process.env[name]) { registerSecret(process.env[name]); return process.env[name].trim(); }
  }
  if (spec?.key && spec.key.trim()) { registerSecret(spec.key.trim()); return spec.key.trim(); }
  if (spec?.file) { try { const v = fs.readFileSync(spec.file, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/)[0].trim(); if (v) { registerSecret(v); return v; } } catch { /* missing file */ } }
  return '';
}
export function storageConfig() {
  const st = platformSettings().storage || {};
  const accessKeyId = resolvePlain(st.accessKeyId, envNames('S3_ACCESS_KEY_ID'));
  const secretAccessKey = resolvePlain(st.secretAccessKey, envNames('S3_SECRET_ACCESS_KEY'));
  if (!st.enabled || !st.endpoint || !st.bucket || !accessKeyId || !secretAccessKey) return null;
  return { endpoint: st.endpoint, region: st.region || 'auto', bucket: st.bucket, pathStyle: st.pathStyle !== false, prefix: st.prefix || 'fkm-refs/', expiresMinutes: Math.max(15, Math.min(1440, Number(st.expiresMinutes) || 360)), deleteAfter: st.deleteAfter !== false, accessKeyId, secretAccessKey };
}
export function maskKey(k) { return k ? `${k.slice(0, k.startsWith('sk-guagu-') ? 9 : 3)}…${k.slice(-4)}` : ''; }

export const agentMode = (a = {}) => (a.mode === 'guided' ? 'guided' : 'auto');
export function agentBudget(a = {}) { const b = Number(a.budget ?? 5); return Number.isFinite(b) && b >= 0 ? Math.min(1000, b) : 5; }

function publicSaas(saas = {}) {
  const d = defaults().saas;
  const s = { ...d, ...saas, creditsPerUnit: { ...d.creditsPerUnit, ...(saas.creditsPerUnit || {}) } };
  return { ...s };
}

// What the browser is allowed to see.
export function publicSettings() {
  const ws = currentWorkspace();
  const saas = isSaasMode();
  const platform = platformSettings();
  const full = !saas || ws.type === 'local' || ws.isAdmin;
  const s = getSettings();
  const agent = (() => {
    const a = s.agent || {};
    const home = os.homedir();
    const roots = saas ? [] : (Array.isArray(a.roots) && a.roots.length ? a.roots : ['Documents', 'Pictures', 'Videos', 'Downloads', 'Desktop'].map((d) => path.join(home, d)).filter((p) => fs.existsSync(p)));
    return { modelId: a.modelId || 'goodapi:gpt-5.6-terra', roots, customRoots: !saas && Array.isArray(a.roots) && a.roots.length > 0, mode: agentMode(a), budget: agentBudget(a), autoMaxSteps: Number(a.autoMaxSteps) || 150, confirmGenerations: a.confirmGenerations !== false, maxSteps: Number(a.maxSteps) || 16, userName: a.userName || '', about: a.about || '' };
  })();
  const access = {
    platform: full,
    workspaceWrite: !saas || ws.isAdmin || ['owner', 'admin'].includes(ws.workspaceRole),
    workspaceRole: saas ? (ws.workspaceRole || 'member') : 'owner',
    workspaceKey: ws.key,
  };
  const saasInfo = publicSaas(platform.saas);
  if (!full) {
    const p = platform.providers;
    return {
      providers: {
        goodapi: { enabled: !!p.goodapi?.enabled },
        guagu: { enabled: !!p.guagu?.enabled },
        demo: { enabled: !!p.demo?.enabled },
      },
      customProviders: [],
      agent,
      storage: { enabled: false, endpoint: '', region: 'auto', bucket: '', pathStyle: true, prefix: '', expiresMinutes: 360, deleteAfter: true, accessKeyId: { file: '', inline: false, found: false, preview: '' }, secretAccessKey: { file: '', inline: false, found: false, preview: '' }, ready: !!storageConfig() },
      defaults: s.defaults,
      place: s.place || '',
      confirmAbove: s.confirmAbove,
      concurrency: platform.concurrency,
      dataDir: '',
      saas: saasInfo,
      access,
    };
  }
  const keyInfo = (spec, env) => {
    const r = resolveKey(spec, env);
    return { file: spec?.file || '', inline: !!(spec?.key && spec.key.trim()), found: !!r, preview: r ? maskKey(r.key) : '' };
  };
  const g = platform.providers.goodapi;
  return {
    providers: {
      goodapi: { enabled: !!g.enabled, baseUrl: g.baseUrl, keys: { image: keyInfo(g.keys.image, envNames('GOODAPI_IMAGE_KEY')), text: keyInfo(g.keys.text, envNames('GOODAPI_TEXT_KEY')), video: keyInfo(g.keys.video, envNames('GOODAPI_VIDEO_KEY')) } },
      guagu: { enabled: !!platform.providers.guagu.enabled, baseUrl: platform.providers.guagu.baseUrl, key: keyInfo(platform.providers.guagu.key, envNames('GUAGU_KEY')) },
      demo: { enabled: !!platform.providers.demo.enabled },
    },
    customProviders: (Array.isArray(platform.customProviders) ? platform.customProviders : []).map((p) => {
      const type = p.type === 'guagu' || p.type === 'zhiying' || p.type === 'wivy' || p.type === 'upup' ? p.type : 'goodapi';
      const base = { id: p.id, type, label: p.label || (type === 'guagu' ? 'Guagu' : type === 'zhiying' ? 'Zhiying' : type === 'wivy' ? 'Wivy' : type === 'upup' ? 'UpUp' : 'GoodAPI'), enabled: !!p.enabled, baseUrl: p.baseUrl || '' };
      const env = type === 'wivy' ? ['VIDEOWISE_WIVY_API_KEY', 'WIVY_API_KEY'] : type === 'upup' ? ['VIDEOWISE_UPWOW_API_KEY', 'UPWOW_API_KEY', 'UPWOW_KEY'] : undefined;
      return type !== 'goodapi'
        ? { ...base, key: keyInfo(p.key, env) }
        : { ...base, keys: { image: keyInfo(p.keys?.image), text: keyInfo(p.keys?.text), video: keyInfo(p.keys?.video) } };
    }),
    agent,
    storage: (() => {
      const st = platform.storage || {};
      const plain = (spec, env) => { const v = resolvePlain(spec, env); return { file: spec?.file || '', inline: !!(spec?.key && spec.key.trim()), found: !!v, preview: v ? `…${v.slice(-4)}` : '' }; };
      return { enabled: !!st.enabled, endpoint: st.endpoint || '', region: st.region || 'auto', bucket: st.bucket || '', pathStyle: st.pathStyle !== false, prefix: st.prefix || 'fkm-refs/', expiresMinutes: Number(st.expiresMinutes) || 360, deleteAfter: st.deleteAfter !== false, accessKeyId: plain(st.accessKeyId, envNames('S3_ACCESS_KEY_ID')), secretAccessKey: plain(st.secretAccessKey, envNames('S3_SECRET_ACCESS_KEY')), ready: !!storageConfig() };
    })(),
    defaults: s.defaults,
    place: s.place || '',
    confirmAbove: s.confirmAbove,
    concurrency: platform.concurrency,
    dataDir: saas ? '' : DATA_DIR,
    saas: saasInfo,
    access,
  };
}

function applyProviderPatch(s, p) {
  const str = (v, max = 400) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
  const setKey = (target, src) => {
    if (!src || typeof src !== 'object') return;
    if (src.file !== undefined) target.file = str(src.file) || '';
    if (src.key !== undefined) target.key = str(src.key, 300) || '';
  };
  const g = p?.providers?.goodapi;
  if (g) {
    if (g.enabled !== undefined) s.providers.goodapi.enabled = !!g.enabled;
    if (str(g.baseUrl)) s.providers.goodapi.baseUrl = str(g.baseUrl).replace(/\/+$/, '');
    for (const k of ['image', 'text', 'video']) setKey(s.providers.goodapi.keys[k], g.keys?.[k]);
  }
  const gu = p?.providers?.guagu;
  if (gu) {
    if (gu.enabled !== undefined) s.providers.guagu.enabled = !!gu.enabled;
    if (str(gu.baseUrl)) s.providers.guagu.baseUrl = str(gu.baseUrl).replace(/\/+$/, '');
    setKey(s.providers.guagu.key, gu.key);
  }
  if (p?.providers?.demo?.enabled !== undefined) s.providers.demo.enabled = !!p.providers.demo.enabled;
  if (p?.customProviders !== undefined) {
    if (!Array.isArray(p.customProviders)) throw new HttpError(400, 'Liste d’API invalide.');
    if (p.customProviders.length > 20) throw new HttpError(400, '20 API personnalisées au maximum.');
    const currentList = Array.isArray(s.customProviders) ? s.customProviders : [];
    const seen = new Set(); const out = [];
    for (const raw of p.customProviders) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id || '');
      if (!/^api_[a-z0-9]{6,24}$/.test(id) || id === 'goodapi' || id === 'guagu' || id === 'demo' || seen.has(id)) throw new HttpError(400, 'Identifiant d’API invalide.');
      seen.add(id);
      const prev = currentList.find((x) => x.id === id);
      const type = raw.type === 'guagu' || raw.type === 'zhiying' || raw.type === 'wivy' || raw.type === 'upup' ? raw.type : 'goodapi';
      const label = (str(raw.label, 60) || '').replace(/[\u0000-\u001f<>]/g, '') || (type === 'guagu' ? 'Guagu' : type === 'zhiying' ? 'Zhiying' : type === 'wivy' ? 'Wivy' : type === 'upup' ? 'UpUp' : 'GoodAPI');
      let baseUrl = str(raw.baseUrl) || '';
      if (!baseUrl) throw new HttpError(400, `Adresse manquante pour « ${label} » (ex. https://api.exemple.com).`);
      let u; try { u = new URL(baseUrl); } catch { throw new HttpError(400, `Adresse invalide pour « ${label} » (ex. https://api.exemple.com).`); }
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new HttpError(400, `Adresse invalide pour « ${label} » : adresse http(s) sans identifiants.`);
      baseUrl = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
      const cloneKey = (k) => ({ file: k?.file || '', key: k?.key || '' });
      const entry = { id, type, label, enabled: raw.enabled !== false, baseUrl };
      if (type === 'goodapi') {
        const prevKeys = prev?.type === 'goodapi' ? prev.keys : (prev?.key ? { image: prev.key } : null);
        entry.keys = { image: cloneKey(prevKeys?.image), text: cloneKey(prevKeys?.text), video: cloneKey(prevKeys?.video) };
        for (const k of ['image', 'text', 'video']) setKey(entry.keys[k], raw.keys?.[k]);
      } else {
        const prevKey = prev?.type === 'goodapi' ? (prev.keys?.image || prev.keys?.video || prev.keys?.text) : prev?.key;
        entry.key = cloneKey(prevKey);
        setKey(entry.key, raw.key);
      }
      out.push(entry);
    }
    s.customProviders = out;
  }
  const st = p?.storage;
  if (st && typeof st === 'object') {
    s.storage = { ...defaults().storage, ...(s.storage || {}) };
    if (st.enabled !== undefined) s.storage.enabled = !!st.enabled;
    if (st.endpoint !== undefined) {
      const e = str(st.endpoint) || '';
      if (e && !/^https:\/\/[^\s/]+(?::\d+)?\/?$/i.test(e)) throw new HttpError(400, 'Point d’accès du stockage : une adresse https://… sans chemin (ex. https://<compte>.r2.cloudflarestorage.com).');
      s.storage.endpoint = e.replace(/\/+$/, '');
    }
    if (st.region !== undefined) s.storage.region = (str(st.region, 40) || 'auto').replace(/[^a-z0-9-]/gi, '') || 'auto';
    if (st.bucket !== undefined) { const b = str(st.bucket, 63) || ''; if (b && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(b)) throw new HttpError(400, 'Nom de compartiment (bucket) invalide : minuscules, chiffres, points et tirets.'); s.storage.bucket = b; }
    if (st.pathStyle !== undefined) s.storage.pathStyle = !!st.pathStyle;
    if (st.prefix !== undefined) s.storage.prefix = ((str(st.prefix, 60) || 'fkm-refs/').replace(/[^A-Za-z0-9/_-]/g, '').replace(/^\/+/, '') || 'fkm-refs/').replace(/\/?$/, '/');
    if (st.expiresMinutes !== undefined && Number.isFinite(Number(st.expiresMinutes))) s.storage.expiresMinutes = Math.max(15, Math.min(1440, Math.round(Number(st.expiresMinutes))));
    if (st.deleteAfter !== undefined) s.storage.deleteAfter = !!st.deleteAfter;
    setKey(s.storage.accessKeyId, st.accessKeyId); setKey(s.storage.secretAccessKey, st.secretAccessKey);
  }
  if (p?.concurrency) for (const k of ['image', 'video', 'text', 'audio']) { const n = Number(p.concurrency[k]); if (Number.isInteger(n) && n >= 1 && n <= 8) s.concurrency[k] = n; }
  if (p?.saas && typeof p.saas === 'object') {
    const base = defaults().saas;
    const next = { ...base, ...(s.saas || {}), ...p.saas };
    const num = (v, min, max, def) => (Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Number(v))) : def);
    next.signupCredits = num(p.saas.signupCredits ?? next.signupCredits, 0, 1e6, base.signupCredits);
    next.monthlyCredits = num(p.saas.monthlyCredits ?? next.monthlyCredits, 0, 1e6, base.monthlyCredits);
    next.textRequestCredits = num(p.saas.textRequestCredits ?? next.textRequestCredits, 0, 1e4, base.textRequestCredits);
    next.unknownPriceCredits = num(p.saas.unknownPriceCredits ?? next.unknownPriceCredits, 0, 1e4, base.unknownPriceCredits);
    next.dailyJobsLimit = Math.round(num(p.saas.dailyJobsLimit ?? next.dailyJobsLimit, 0, 1e5, base.dailyJobsLimit));
    next.monthlyJobsLimit = Math.round(num(p.saas.monthlyJobsLimit ?? next.monthlyJobsLimit, 0, 1e6, base.monthlyJobsLimit));
    next.maxConcurrentJobs = Math.round(num(p.saas.maxConcurrentJobs ?? next.maxConcurrentJobs, 1, 100, base.maxConcurrentJobs));
    const rates = { ...base.creditsPerUnit, ...(next.creditsPerUnit || {}) };
    if (p.saas.creditsPerUnit && typeof p.saas.creditsPerUnit === 'object') {
      for (const k of ['cr', '$', '€', 'pts']) if (p.saas.creditsPerUnit[k] !== undefined) rates[k] = num(p.saas.creditsPerUnit[k], 0, 100000, base.creditsPerUnit[k]);
    }
    next.creditsPerUnit = rates;
    s.saas = next;
  }
}

function applyWorkspacePatch(s, p, { saas = false } = {}) {
  const str = (v, max = 400) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
  const ag = p?.agent;
  if (ag && typeof ag === 'object') {
    s.agent = { ...defaults().agent, ...(s.agent || {}) };
    if (typeof ag.modelId === 'string' && ag.modelId.trim()) s.agent.modelId = ag.modelId.trim().slice(0, 120);
    if (ag.mode !== undefined) s.agent.mode = ag.mode === 'guided' ? 'guided' : 'auto';
    if (ag.budget !== undefined && ag.budget !== null && ag.budget !== '' && Number.isFinite(Number(ag.budget))) s.agent.budget = Math.max(0, Math.min(1000, Math.round(Number(ag.budget) * 100) / 100));
    if (ag.autoMaxSteps !== undefined && Number.isFinite(Number(ag.autoMaxSteps))) s.agent.autoMaxSteps = Math.max(20, Math.min(400, Math.round(Number(ag.autoMaxSteps))));
    if (ag.confirmGenerations !== undefined) s.agent.confirmGenerations = !!ag.confirmGenerations;
    if (ag.maxSteps !== undefined && Number.isFinite(Number(ag.maxSteps))) s.agent.maxSteps = Math.max(4, Math.min(40, Math.round(Number(ag.maxSteps))));
    if (ag.userName !== undefined) s.agent.userName = String(ag.userName || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
    if (ag.about !== undefined) s.agent.about = String(ag.about || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 200);
    if (Array.isArray(ag.roots) && !saas) {
      const out = [];
      for (const r of ag.roots.slice(0, 20)) {
        const v = str(r, 400); if (!v) continue;
        const abs = path.resolve(v);
        if (/[\\/](windows|program files( \(x86\))?|programdata|appdata)([\\/]|$)/i.test(abs)) throw new HttpError(400, `Dossier système refusé pour l’agent : ${abs}`);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new HttpError(400, `Dossier introuvable : ${abs}`);
        if (!out.includes(abs)) out.push(abs);
      }
      s.agent.roots = out;
    }
  }
  if (p?.place !== undefined) s.place = String(p.place || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80);
  if (p?.defaults) for (const k of ['image', 'video', 'text', 'audio']) if (str(p.defaults[k], 120)) s.defaults[k] = str(p.defaults[k], 120);
  if (p?.confirmAbove !== undefined && Number.isFinite(Number(p.confirmAbove))) s.confirmAbove = Math.max(0, Number(p.confirmAbove));
}

// Apply a patch sent by the settings page (only known fields).
export function patchSettings(p) {
  const ws = currentWorkspace();
  const saas = isSaasMode();
  if (!saas) {
    const s = structuredClone(platformSettings());
    applyProviderPatch(s, p);
    applyWorkspacePatch(s, p, { saas: false });
    savePlatform(s);
    current = null;
    return publicSettings();
  }
  const isAdmin = ws.isAdmin;
  const canWorkspace = isAdmin || ['owner', 'admin'].includes(ws.workspaceRole);
  const hasPlatform = PLATFORM_KEYS.some((k) => p?.[k] !== undefined);
  const hasWorkspace = WORKSPACE_KEYS.some((k) => p?.[k] !== undefined);
  if (hasPlatform && !isAdmin) throw new HttpError(403, 'Réglages réservés aux administrateurs de la plateforme.');
  if (hasWorkspace && !canWorkspace) throw new HttpError(403, 'Seuls les propriétaires ou administrateurs du workspace peuvent modifier ces réglages.');
  if (hasPlatform) {
    const platform = structuredClone(platformSettings());
    const patch = Object.fromEntries(PLATFORM_KEYS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
    applyProviderPatch(platform, patch);
    savePlatform(platform);
  }
  if (hasWorkspace) {
    const prefs = structuredClone(getWorkspacePrefs(ws));
    const patch = Object.fromEntries(WORKSPACE_KEYS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
    applyWorkspacePatch(prefs, patch, { saas: true });
    prefs.agent.roots = [];
    saveWorkspacePrefs(prefs, ws);
  }
  return publicSettings();
}
