// Unified model catalog across providers, cached 10 minutes.
// Providers = built-in GoodAPI / Guagu / Démo + user-added APIs (customProviders in settings), each one an
// instance of the GoodAPI-compatible gateway protocol or the Guagu Studio protocol.
import { getSettings } from './settings.mjs';
import goodapi, { createGoodapiProvider } from './providers/goodapi.mjs';
import guagu, { createGuaguProvider } from './providers/guagu.mjs';
import { createZhiyingProvider } from './providers/zhiying.mjs';
import { createWivyProvider } from './providers/wivy.mjs';
import { createUpupProvider } from './providers/upup.mjs';
import demo from './providers/demo.mjs';

const BUILTIN = { goodapi, guagu, demo };
const customCache = new Map(); // id -> { key, provider }
export const isCustomId = (name) => typeof name === 'string' && name.startsWith('api_');
const customConfig = (id) => (getSettings().customProviders || []).find((p) => p.id === id) || null;

function customProvider(id) {
  const c = customConfig(id);
  if (!c) { customCache.delete(id); return null; }
  const key = `${c.type}|${c.baseUrl}|${c.label}`;
  const hit = customCache.get(id);
  if (hit && hit.key === key) return hit.provider;
  const getConf = () => customConfig(id) || { baseUrl: '', keys: {}, key: {} };
  const provider = c.type === 'guagu'
    ? createGuaguProvider(getConf, { name: id, label: c.label || 'Guagu', type: 'guagu', env: null })
    : c.type === 'zhiying'
      ? createZhiyingProvider(getConf, { name: id, label: c.label || 'Zhiying', type: 'zhiying', env: null })
      : c.type === 'wivy'
        ? createWivyProvider(getConf, { name: id, label: c.label || 'Wivy', type: 'wivy', env: ['VIDEOWISE_WIVY_API_KEY', 'WIVY_API_KEY'] })
        : c.type === 'upup'
          ? createUpupProvider(getConf, { name: id, label: c.label || 'UpUp', type: 'upup' })
          : createGoodapiProvider(getConf, { name: id, label: c.label || 'GoodAPI', type: 'goodapi', env: null });
  customCache.set(id, { key, provider });
  return provider;
}

export const PROVIDERS = new Proxy(BUILTIN, {
  get(t, name) {
    if (typeof name !== 'string') return t[name];
    if (Object.hasOwn(t, name)) return t[name];
    return customProvider(name) || undefined;
  },
  has(t, name) { return typeof name === 'string' && (Object.hasOwn(t, name) || !!customProvider(name)); },
  ownKeys(t) { return [...Object.keys(t), ...(getSettings().customProviders || []).map((p) => p.id)]; },
  getOwnPropertyDescriptor(t, name) {
    if (typeof name === 'string' && Object.hasOwn(t, name)) return { configurable: true, enumerable: true, writable: false, value: t[name] };
    if (typeof name === 'string' && customProvider(name)) return { configurable: true, enumerable: true, writable: false, value: customProvider(name) };
    return undefined;
  },
});

export function providerList() {
  const s = getSettings();
  const builtin = [
    { name: 'goodapi', label: PROVIDERS.goodapi.label, type: PROVIDERS.goodapi.type || 'goodapi', enabled: !!s.providers.goodapi?.enabled },
    { name: 'guagu', label: PROVIDERS.guagu.label, type: PROVIDERS.guagu.type || 'guagu', enabled: !!s.providers.guagu?.enabled },
  ];
  const custom = (Array.isArray(s.customProviders) ? s.customProviders : []).map((p) => {
    const prov = PROVIDERS[p.id];
    return { name: p.id, label: p.label || prov?.label || 'API', type: p.type || 'goodapi', enabled: !!p.enabled, custom: true };
  });
  return [...builtin, ...custom, { name: 'demo', label: 'Démo', type: 'demo', enabled: !!s.providers.demo?.enabled }]
    .map((p) => ({ ...p, hasBalance: !!PROVIDERS[p.name]?.balance }));
}

let cache = null; let loading = null; let version = 0; // version: bumped when the settings change

const withTimeout = (p, ms) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('délai dépassé')), ms); t.unref?.(); })]).finally(() => clearTimeout(t)); };

export function invalidateCatalog() { cache = null; version++; loading = null; }
export async function getCatalog({ refresh = false } = {}) {
  if (cache && !refresh && Date.now() - cache.at < 10 * 60e3) return cache.data;
  if (loading) return loading;
  const previous = cache?.data;
  const v = version;
  const p = (async () => {
    const s = getSettings();
    const out = { image: [], video: [], text: [], audio: [], providers: {}, updatedAt: Date.now() };
    const custom = Array.isArray(s.customProviders) ? s.customProviders : [];
    const order = ['goodapi', 'guagu', ...custom.map((p) => p.id), 'demo'];
    const enabled = (name) => (isCustomId(name) ? !!custom.find((p) => p.id === name)?.enabled : !!s.providers[name]?.enabled);
    const results = await Promise.all(order.map(async (name) => {
      const prov = PROVIDERS[name];
      if (!prov) return null;
      if (!enabled(name)) return [name, { ok: false, disabled: true, models: [] }];
      try { return [name, await withTimeout(prov.catalog(), 35000)]; } catch (e) { return [name, { ok: false, error: e.message, models: [] }]; }
    }));
    for (const item of results) {
      if (!item) continue;
      const [name, r] = item; const prov = PROVIDERS[name];
      let models = r.models || []; let stale = false;
      if (!r.ok && !r.disabled && previous) { // keep the last good list if the provider is temporarily unreachable
        const old = ['image', 'video', 'text', 'audio'].flatMap((k) => (previous[k] || []).filter((m) => m.provider === name));
        if (old.length) { models = old; stale = true; }
      }
      out.providers[name] = { label: prov.label, type: prov.type || '', ok: !!r.ok, disabled: !!r.disabled, error: r.error || null, balance: r.balance || null, count: models.length, stale };
      for (const m of models) out[m.kind].push(m.id
        ? { ...m, provider: name, providerLabel: prov.label, providerType: prov.type || '' }
        : { ...m, id: `${name}:${m.model}`, provider: name, providerLabel: prov.label, providerType: prov.type || '' });
    }
    if (v === version) cache = { at: Date.now(), data: out }; // settings changed meanwhile: not kept, the next call reloads
    return out;
  })().finally(() => { if (loading === p) loading = null; });
  loading = p;
  return p;
}
export async function findModel(id) {
  const c = await getCatalog();
  for (const k of ['image', 'video', 'text', 'audio']) { const m = c[k].find((x) => x.id === id); if (m) return m; }
  return null;
}
export function cachedBalance() { return cache?.data?.providers?.guagu?.balance || null; }
