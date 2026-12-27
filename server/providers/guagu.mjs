// Guagu Studio open API (contract in Documents\Guagu API.txt): images via the OpenAI-compatible
// endpoints (synchronous, idempotent). Videos: text-only or one start image through the OpenAI-compatible
// /videos (path used since Dec 13); several references, video/audio references or roles through the NATIVE
// API (official upload -> asset://, free /estimate pre-check, roles first_frame / reference_image / …).
// Contract rules followed here: a timeout, a dropped connection, 429 or any 5xx never ends an order; an order
// whose creation got no answer is looked up by its Idempotency-Key (?request_id=) and, if absent, re-sent with
// the SAME key (same order, paid once); changed parameters need a NEW key; ids are kept as strings.
import { getSettings, resolveKey } from '../settings.mjs';
import { envNames } from '../env.mjs';
import { ProviderError, scrub, sleep, downloadResult, isPublicHttpsUrl, toDataUrl, sniff } from '../util.mjs';
import { sizeFor, classicSize, videoSize } from '../models.mjs';
import { guaguTierCaps } from '../refcaps.mjs';
import { forgetGuaguAssets } from '../transport.mjs';

// One Guagu Studio instance = one API entry (built-in Guagu, or a user-added Guagu-compatible API).
export function createGuaguProvider(getConf, { name = 'guagu', label = 'Guagu', type = 'guagu', env = envNames('GUAGU_KEY'), defaultBase = 'https://chen.guagu.cc' } = {}) {
const conf = () => getConf() || {};
const root = () => String(conf().baseUrl || defaultBase).replace(/\/+$/, '');
const NATIVE = '/openapi/v1';
const OPENAI = '/openapi/openai/v1';
function key() {
  const c = resolveKey(conf().key, env);
  if (!c?.key) throw new ProviderError(`Clé ${label} introuvable — renseigne-la dans Paramètres.`);
  return c.key;
}
async function request(path, init = {}, { timeoutMs = 60000, signal, idem } = {}) {
  const auth = key(); // throws "clé manquante" before anything is sent
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), timeoutMs);
  const onAbort = () => ctrl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const headers = { Authorization: `Bearer ${auth}`, ...(idem ? { 'Idempotency-Key': idem } : {}), ...(init.headers || {}) };
    const res = await fetch(root() + path, { ...init, headers, signal: ctrl.signal, redirect: 'follow' });
    const ct = res.headers.get('content-type') || '';
    if (init.binary && res.ok && !/json/i.test(ct)) return { ok: true, status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
    return { ok: res.ok, status: res.status, text: await res.text(), retryAfter: Number(res.headers.get('retry-after')) || 0 };
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ProviderError(`Réseau : ${scrub(e?.cause?.message || e?.message || e)}`, { retryable: true, ambiguous: true });
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}
const json = (res) => { try { return JSON.parse(res.text); } catch { return null; } };
function message(res) { const j = json(res); return scrub(j?.error?.message || j?.message || j?.fail_reason || (res.text || '').slice(0, 300)); }
// "This HTTP call did not complete" (contract): never a verdict on the order itself.
const transient = (s) => s === 0 || s === 429 || s >= 500;
// Native envelope {code, message, data}
async function native(path, init, opts) {
  const res = await request(NATIVE + path, init, opts);
  const j = json(res);
  if (res.ok && j?.code === 0) return j.data;
  throw new ProviderError(`${label} ${res.status} : ${message(res)}`, { status: res.status, retryable: transient(res.status), retryAfter: res.retryAfter });
}
const firstItem = (d) => (Array.isArray(d) ? d[0] : (d?.items || d?.list || d?.data || [])[0] || (d?.id !== undefined ? d : null)) || null;

// ------------------------------------------------------------------ catalog
const FR = { '速度快': 'rapide', '较慢': 'lent', '优先': 'prioritaire', '稳定': 'stable', '特价': 'promo ', '次': 'au clip', '秒': 'à la seconde' };
function frLabel(name = '') {
  let s = String(name);
  for (const [zh, fr] of Object.entries(FR)) s = s.split(zh).join(fr);
  s = s.replace(/\s+/g, ' ').trim();
  return /^wan/i.test(s) ? s.replace(/^wan4/i, 'Wan 4') : `Seedance ${s}`;
}
async function catalog() {
  try {
    const [imgs, vids, bal] = await Promise.all([
      native('/image-generations/models', {}, { timeoutMs: 20000 }),
      native('/video-generations/models', {}, { timeoutMs: 20000 }),
      native('/balance', {}, { timeoutMs: 20000 }).catch(() => null),
    ]);
    const models = [];
    for (const m of imgs || []) models.push({ kind: 'image', model: m.model, label: `GPT Image 2.5 · ${m.name?.split('·').pop()?.trim() || m.model}`, description: `GPT Image 2.5 via ${label === 'Guagu' ? 'Guagu Studio' : label} : génération et retouche à partir de 4 images de référence au plus.`, price: { amount: Number(m.credit_cost) || null, per: 'image', unit: 'cr' }, caps: { family: 'guagu', ratios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'], resolutions: ['Auto'], counts: [1, 2, 4], maxRefs: 4 } });
    for (const m of vids || []) {
      const caps = guaguTierCaps(m);
      const r = caps.refs;
      const desc = [m.resolution, `${caps.seconds.min} à ${caps.seconds.max} s`, `réf. ${r.image.max} images · ${r.video.max} vidéos · ${r.audio.max} audios`, r.minImages ? 'image obligatoire' : '', caps.perSecond ? `facturé à la seconde${caps.billing.inferred ? ' (déduit du prix)' : ''}` : 'prix par clip', caps.paused ? `en pause chez ${label}` : ''].filter(Boolean).join(' · ');
      models.push({ kind: 'video', model: m.model, label: frLabel(m.name), description: desc, price: { amount: Number(m.credit_cost) || null, per: caps.perSecond ? 'second' : 'call', unit: 'cr' }, caps, disabled: caps.paused || Number(m.producible) === 0 });
    }
    return { ok: true, models, balance: bal ? { amount: Number(bal.balance), frozen: Number(bal.frozen) || 0, unit: `cr ${label}` } : null };
  } catch (e) { return { ok: false, error: e.message, models: [] }; }
}

// -------------------------------------------------------------------- images
const TASK_RE = /\b(task_[0-9a-f]{32})\b/i; // the only id format worth following from an error message
async function pollNativeImage(id, ctx) {
  for (let i = 0; ; i++) {
    let d = null;
    try { d = await native(`/image-generations/${encodeURIComponent(id)}`, {}, { signal: ctx.signal, timeoutMs: 30000 }); } catch (e) { if (ctx.signal?.aborted || !e.retryable) throw e; }
    if (d) {
      if (d.status === 'succeeded' && d.result?.image_url) return downloadResult(d.result.image_url, { signal: ctx.signal, maxBytes: 120 * 1024 * 1024 }, { what: 'fichier image' });
      if (d.status === 'failed' || d.status === 'canceled') {
        if (/暂未取回/.test(d.fail_reason || '')) { await native(`/image-generations/${encodeURIComponent(id)}/refresh`, { method: 'POST' }, { signal: ctx.signal }).catch(() => {}); }
        else throw new ProviderError(`Image refusée par ${label} : ${scrub(d.fail_reason || d.status)} (commande ${id})`);
      }
    }
    if (i > 240) throw new ProviderError(`Image toujours en cours chez ${label} après 2 h (commande ${id}) : clique « Vérifier » plus tard.`);
    ctx.update({ statusText: 'Rendu en cours chez Guagu…' });
    await sleep(30000, ctx.signal);
  }
}
// Was the order created although the HTTP call got no answer? id = found, null = not found, undefined = lookup failed.
async function findOrder(kind, idem, ctx) {
  try {
    const item = firstItem(await native(`/${kind}-generations?request_id=${encodeURIComponent(idem)}`, {}, { signal: ctx.signal, timeoutMs: 30000 }));
    if (item?.id !== undefined && item?.id !== null) return String(item.id);
    return null;
  } catch (e) { if (ctx.signal?.aborted) throw e; return undefined; }
}
async function oneImage(job, ctx, baseIdem, size) {
  const refs = ctx.refs.filter((r) => r.kind === 'image');
  const classic = classicSize(job.params.ratio || '1:1');
  let curSize = size; let idem = baseIdem;
  const upload = refs.reduce((t, r) => t + r.buf.length, 0);
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      if (refs.length) {
        const form = new FormData();
        form.append('model', job.model); form.append('prompt', job.prompt); form.append('n', '1'); form.append('size', curSize);
        refs.forEach((r, i) => form.append('image', new Blob([r.buf], { type: r.mime }), `ref${i + 1}.${r.ext}`));
        res = await request(`${OPENAI}/images/edits`, { method: 'POST', body: form }, { signal: ctx.signal, timeoutMs: 330000 + Math.ceil(upload / 40000) * 1000, idem });
      } else {
        res = await request(`${OPENAI}/images/generations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: job.model, prompt: job.prompt, size: curSize, n: 1 }) }, { signal: ctx.signal, timeoutMs: 330000, idem });
      }
    } catch (e) {
      if (ctx.signal?.aborted || attempt >= 6) throw e;
      const id = await findOrder('image', idem, ctx); if (id) return pollNativeImage(id, ctx);
      ctx.update({ statusText: 'Connexion coupée — même commande renvoyée (pas de double débit)' });
      await sleep(15000, ctx.signal); continue; // same Idempotency-Key: same order, paid once
    }
    if (res.ok) {
      const d = json(res)?.data?.[0];
      if (d?.b64_json) return Buffer.from(d.b64_json, 'base64');
      if (d?.url && isPublicHttpsUrl(d.url)) return downloadResult(d.url, { signal: ctx.signal, maxBytes: 120 * 1024 * 1024 }, { what: 'fichier image' });
      throw new ProviderError(`Réponse ${label} sans image : ${scrub(res.text.slice(0, 200))}`);
    }
    const msg = message(res);
    if (res.status === 400 && /size/i.test(msg) && curSize !== classic) { curSize = classic; idem = `${baseIdem}-c`; continue; } // new parameters = new key
    if (transient(res.status)) {
      const id = (msg.match(TASK_RE) || [])[1];
      if (id) return pollNativeImage(id, ctx); // Guagu dropped the call but gave the order id: follow it, never re-POST
      if (attempt >= 8) throw new ProviderError(`${label} indisponible (${res.status}) : ${msg}. Clique « Vérifier » plus tard (même commande, pas de double débit).`, { status: res.status });
      const wait = res.status === 429 ? (res.retryAfter || 30) : Math.min(60, 15 * attempt);
      ctx.update({ statusText: `${label} occupé (${res.status}) — nouvel essai dans ${wait} s` });
      await sleep(wait * 1000, ctx.signal);
      if (res.status !== 429) { const found = await findOrder('image', idem, ctx); if (found) return pollNativeImage(found, ctx); }
      continue;
    }
    throw new ProviderError(`${label} ${res.status} : ${msg}`, { status: res.status });
  }
}
async function image(job, ctx) {
  const count = Math.max(1, Math.min(4, Number(job.params.count) || 1));
  const size = sizeFor(job.params.ratio || '1:1', '2K');
  let done = 0;
  const results = await Promise.allSettled(Array.from({ length: count }, async (_, i) => {
    const buf = await oneImage(job, ctx, `${job.idem}-${i}`, size); // one idempotency key per image
    if (sniff(buf)?.kind !== 'image') throw new ProviderError('Le fichier reçu n’est pas une image');
    done++; ctx.update({ progress: Math.round((done / count) * 100), statusText: '' });
    return buf;
  }));
  const out = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (!out.length) throw results.find((r) => r.status === 'rejected').reason;
  if (out.length < count) { // S6: say what is missing, with the order number when Guagu gave one
    const lost = results.filter((r) => r.status === 'rejected').map((r) => scrub(r.reason?.message || 'erreur').replace(/clique « Vérifier » plus tard/g, 'récupère-la dans ton historique Guagu'));
    ctx.update({ partial: `${out.length} image${out.length > 1 ? 's' : ''} sur ${count} : ${lost.length} n’a pas abouti (${lost[0]}).` });
  }
  return out;
}

// --------------------------------------------------------------------- video
const nativeVideoId = (id) => String(id).replace(/^video_/, ''); // "video_" prefix is optional on Guagu's side

// Guagu's Chinese refusals, in French (the original is kept in parentheses).
function frGuagu(msg) {
  const m = String(msg || '');
  const rules = [
    [/本挡位不支持参考视频/, () => 'ce palier n’accepte pas de vidéo de référence'],
    [/本挡位参考图至少\s*(\d+)\s*张/, (x) => `ce palier exige au moins ${x[1]} image(s) de référence`],
    [/所选模型当前不可用/, () => 'combinaison refusée par ce palier (première image avec d’autres images, dernière image, fichier en double) ou palier momentanément indisponible'],
    [/参考素材请先通过/, () => 'les références doivent passer par l’envoi officiel de Guagu'],
    [/分辨率/, () => 'résolution imposée par le palier'],
    [/模型不可用或无权限/, () => 'modèle indisponible ou non autorisé pour ce type de requête'],
    [/超时/, () => 'délai dépassé chez Guagu (souvent des fichiers bloqués par la modération : réessaie ou change de palier)'],
  ];
  for (const [re, fr] of rules) { const x = m.match(re); if (x) return `${fr(x)} (${m.slice(0, 160)})`; }
  return m;
}

// Official reference upload (free): returns { url: 'asset://…', durationMs }.
async function uploadReference({ buf, mime, name, kind }, signal) {
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime }), name);
  form.append('kind', kind);
  for (let i = 1; ; i++) {
    let res = null;
    try { res = await request(`${NATIVE}/video-generations/references`, { method: 'POST', body: form }, { signal, timeoutMs: 120000 + Math.ceil(buf.length / 50000) * 1000 }); }
    catch (e) { if (signal?.aborted || i >= 3) throw e; }
    const j = res ? json(res) : null;
    if (res?.ok && j?.code === 0 && j.data?.url) return { url: String(j.data.url), durationMs: Number(j.data.duration_ms) || null };
    if (res && !transient(res.status)) throw new ProviderError(`${label} refuse le fichier de référence (${res.status}) : ${frGuagu(message(res))}`, { status: res.status });
    if (i >= 3) throw new ProviderError(`Envoi du fichier de référence impossible (${res?.status || 'réseau'}) : réessaie plus tard.`);
    await sleep(5000 * i, signal);
  }
}

// Refusals that may come from an expired asset:// handle (wording not documented: broad on purpose, the retry is free).
const STALE_ASSET = /asset|素材|句柄|不存在|无效|过期|expired|not found/i;
// The OpenAI-compatible path (verified since Dec 13) is kept for text-only and single-start-image videos.
const needsNative = (items) => items.length > 1 || (items.length === 1 && (items[0].kind !== 'image' || !['auto', 'first_frame'].includes(items[0].role || 'auto')));
const API_ROLE = { first_frame: 'first_frame', last_frame: 'last_frame' };
function contentItem(it) {
  const type = `${it.kind}_url`;
  const role = it.kind === 'image' ? (API_ROLE[it.role] || 'reference_image') : it.kind === 'video' ? 'reference_video' : 'reference_audio';
  return { type, role, [type]: { url: it.url } };
}
function nativeBody(job, caps, items) {
  const ratio = caps.ratios.includes(job.params.ratio) ? job.params.ratio : caps.ratios[0];
  return { model: job.model, content: [{ type: 'text', text: job.finalPrompt || job.prompt }, ...items.map(contentItem)], duration: Number(job.params.seconds || caps.seconds.def), ratio };
}

async function createOrder(path, payload, job, ctx, pick) {
  let id = job.resumed ? await findOrder('video', job.idem, ctx) : null;
  // days later Guagu may no longer remember the idempotency key: never re-send an order we could not look up
  if (id === undefined) throw new ProviderError('Recherche de la commande impossible chez Guagu pour l’instant : clique « Vérifier » un peu plus tard (rien n’a été renvoyé, pas de double débit).');
  for (let attempt = 1; !id; attempt++) {
    let res = null;
    try { res = await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload }, { signal: ctx.signal, timeoutMs: 120000 + Math.ceil(payload.length / 40000) * 1000, idem: job.idem }); }
    catch (e) { if (ctx.signal?.aborted) throw e; }
    if (res?.ok) { id = pick(json(res)); if (!id) throw new ProviderError(`Création sans identifiant : ${scrub(res.text.slice(0, 200))}`); break; }
    if (res && !transient(res.status)) throw new ProviderError(`${label} ${res.status} : ${frGuagu(message(res))}`, { status: res.status });
    if (attempt >= 8) throw new ProviderError(`${label} injoignable (${res?.status || 'réseau'}). La commande existe peut-être déjà : clique « Vérifier » plus tard (même commande, pas de double débit).`);
    const wait = res?.status === 429 ? (res.retryAfter || 30) : Math.min(60, 15 * attempt);
    ctx.update({ statusText: `${label} occupé — nouvel essai dans ${wait} s (même commande, pas de double débit)` });
    await sleep(wait * 1000, ctx.signal);
    if (res?.status !== 429) id = (await findOrder('video', job.idem, ctx)) || null;
  }
  return String(id);
}

async function video(job, ctx) {
  const m = ctx.model; const caps = m.caps;
  const items = ctx.items || [];
  if (caps.requiresImage && !items.some((i) => i.kind === 'image')) throw new ProviderError(`${m.label} exige une image de départ : relie un nœud image.`);
  const useNative = job.remoteApi === 'native' || (!job.remoteId && needsNative(items));
  if (!job.remoteId) {
    if (useNative) {
      // 1) official upload (asset://), 2) free pre-check with /estimate, 3) idempotent creation
      let linked = await ctx.guaguAssets(uploadReference);
      let body = nativeBody(job, caps, linked);
      for (let attempt = 1; ; attempt++) {
        try {
          const est = await native('/video-generations/estimate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { signal: ctx.signal, timeoutMs: 30000 });
          if (est?.estimated_cost != null) ctx.update({ providerEstimate: Number(est.estimated_cost) });
          break;
        } catch (e) {
          if (ctx.signal?.aborted) throw e;
          if (e.status !== 400 && e.status !== 422) break; // busy / network: the creation itself will tell (same key, no double order)
          // A cached asset:// handle may have expired on Guagu's side (lifetime not documented): send the files again once.
          if (attempt === 1 && STALE_ASSET.test(e.message)) { forgetGuaguAssets(linked.map((i) => i.assetId)); linked = await ctx.guaguAssets(uploadReference); body = nativeBody(job, caps, linked); continue; }
          throw new ProviderError(`${label} refuse ces références avant tout débit : ${frGuagu(e.message.replace(new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\d+ : `), ''))}`, { status: e.status });
        }
      }
      let id;
      try { id = await createOrder(`${NATIVE}/video-generations`, JSON.stringify(body), job, ctx, (j) => (j?.code === 0 && j.data?.id != null ? j.data.id : null)); }
      catch (e) { if (e.status === 400 && /asset/i.test(e.message)) forgetGuaguAssets(linked.map((i) => i.assetId)); throw e; }
      ctx.update({ remoteId: id, remoteApi: 'native', statusText: 'Envoyée — en file chez Guagu', progress: 1 }, { persist: true });
    } else {
      const ratio = caps.ratios.includes(job.params.ratio) ? job.params.ratio : caps.ratios[0];
      const body = { model: job.model, prompt: job.finalPrompt || job.prompt, seconds: String(job.params.seconds || caps.seconds.def), size: videoSize(ratio, caps.resolutions[0]) };
      const img = items.find((i) => i.kind === 'image');
      if (img) { const b = await ctx.imageBuffer(img); body.input_reference = { image_url: toDataUrl(b.buf, b.mime) }; }
      const id = await createOrder(`${OPENAI}/videos`, JSON.stringify(body), job, ctx, (j) => j?.id);
      ctx.update({ remoteId: id, statusText: 'Envoyée — en file chez Guagu', progress: 1 }, { persist: true });
    }
  }
  return job.remoteApi === 'native' ? followNative(job, ctx) : followOpenAI(job, ctx);
}

async function followNative(job, ctx) {
  const started = Date.now();
  const id = nativeVideoId(job.remoteId);
  let refreshed = 0; let url = null;
  for (let misses = 0; ;) {
    let d = null;
    try { d = await native(`/video-generations/${encodeURIComponent(id)}`, {}, { signal: ctx.signal, timeoutMs: 60000 }); }
    catch (e) { if (ctx.signal?.aborted || !e.retryable) throw e; }
    if (d) {
      misses = 0;
      const st = String(d.status || '').toLowerCase();
      if (d.final_cost != null) ctx.update({ finalCost: Number(d.final_cost) });
      if (st === 'succeeded') { url = d.result?.video_url; if (url) break; }
      if (st === 'failed' || st === 'canceled') {
        const reason = d.fail_reason || st;
        if (/暂未取回/.test(reason) && refreshed++ < 5) await native(`/video-generations/${encodeURIComponent(id)}/refresh`, { method: 'POST' }, { signal: ctx.signal }).catch(() => {});
        else throw new ProviderError(`Vidéo échouée chez ${label} : ${frGuagu(scrub(reason))} (commande ${job.remoteId})`);
      } else {
        const mins = Math.round((Date.now() - (job.startedAt || started)) / 60000);
        const p = Number(d.progress);
        ctx.update({ progress: Number.isFinite(p) && p > 0 ? p : job.progress, statusText: st === 'queued' ? `En file chez ${label} (${mins} min)` : `Génération${Number.isFinite(p) && p > 0 ? ` ${p} %` : '…'} (${mins} min)` });
      }
    } else misses++;
    if (Date.now() - started > 6 * 3600e3) throw new ProviderError(`Toujours en cours après 6 h (commande ${job.remoteId}) : clique « Vérifier » plus tard.`);
    await sleep(misses ? Math.min(120, 30 + misses * 15) * 1000 : 30000, ctx.signal);
  }
  ctx.update({ statusText: 'Téléchargement de la vidéo…', progress: 99 });
  if (!isPublicHttpsUrl(url)) throw new ProviderError(`Lien de la vidéo inattendu (commande ${job.remoteId}) : clique « Vérifier » plus tard.`);
  try {
    const buf = await downloadResult(url, { signal: ctx.signal }, { attempts: 4, what: 'fichier vidéo' });
    if (sniff(buf)?.kind === 'video') return [buf];
    throw new ProviderError('Le fichier reçu n’est pas une vidéo');
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    throw new ProviderError(`La vidéo est prête chez ${label} (commande ${job.remoteId}) mais le téléchargement a échoué : ${e.message}. Clique « Vérifier » plus tard pour la récupérer sans repayer.`, { status: e.status });
  }
}

async function followOpenAI(job, ctx) {
  const started = Date.now();
  let refreshed = 0;
  for (let misses = 0; ;) {
    let j = null;
    try {
      const res = await request(`${OPENAI}/videos/${encodeURIComponent(job.remoteId)}`, {}, { signal: ctx.signal, timeoutMs: 60000 });
      if (res.ok) j = json(res);
      else if (!transient(res.status)) throw new ProviderError(`${label} ${res.status} : ${message(res)}`, { status: res.status });
    } catch (e) { if (ctx.signal?.aborted || !e.retryable) throw e; }
    if (j) {
      misses = 0;
      const st = String(j.status || '').toLowerCase();
      if (st === 'completed') break;
      if (st === 'failed' || st === 'canceled' || st === 'cancelled') {
        const reason = j.error?.message || j.fail_reason || st;
        if (/暂未取回/.test(reason) && refreshed++ < 5) { // finished but not fetched yet: ask Guagu to fetch it again (no new charge)
          await native(`/video-generations/${encodeURIComponent(nativeVideoId(job.remoteId))}/refresh`, { method: 'POST' }, { signal: ctx.signal }).catch(() => {});
        } else throw new ProviderError(`Vidéo échouée chez ${label} : ${frGuagu(scrub(reason))} (commande ${job.remoteId})`);
      } else {
        const mins = Math.round((Date.now() - (job.startedAt || started)) / 60000);
        const p = Number(j.progress);
        ctx.update({ progress: Number.isFinite(p) ? p : job.progress, statusText: st === 'queued' ? `En file chez ${label} (${mins} min)` : `Génération${Number.isFinite(p) ? ` ${p} %` : '…'} (${mins} min)` });
      }
    } else misses++;
    if (Date.now() - started > 6 * 3600e3) throw new ProviderError(`Toujours en cours après 6 h (commande ${job.remoteId}) : clique « Vérifier » plus tard.`);
    await sleep(misses ? Math.min(120, 30 + misses * 15) * 1000 : 30000, ctx.signal); // failed calls: longer pauses, same id
  }
  ctx.update({ statusText: 'Téléchargement de la vidéo…', progress: 99 });
  for (let i = 1; ; i++) {
    try {
      const res = await request(`${OPENAI}/videos/${encodeURIComponent(job.remoteId)}/content`, { binary: true }, { signal: ctx.signal, timeoutMs: 300000 });
      if (res.ok && res.buf && sniff(res.buf)?.kind === 'video') return [res.buf];
      const j = res.text ? json(res) : null;
      const url = j?.url || j?.video_url || j?.data?.result?.video_url;
      if (url && isPublicHttpsUrl(url)) { const buf = await downloadResult(url, { signal: ctx.signal }, { attempts: 2, what: 'fichier vidéo' }); if (sniff(buf)?.kind === 'video') return [buf]; }
      throw new ProviderError(`Téléchargement impossible (${res.status})`, { status: res.status });
    } catch (e) {
      if (ctx.signal?.aborted) throw e;
      if (i >= 4) throw new ProviderError(`La vidéo est prête chez ${label} (commande ${job.remoteId}) mais le téléchargement a échoué : ${e.message}. Clique « Vérifier » plus tard pour la récupérer sans repayer.`, { status: e.status });
      await sleep(10000 * i, ctx.signal);
    }
  }
}

// Free check of a request against a tier (« Vérifier chez Guagu »): official upload + /estimate, no order.
async function precheck(job, ctx) {
  const linked = await ctx.guaguAssets(uploadReference);
  const body = nativeBody(job, ctx.model.caps, linked);
  try {
    const est = await native('/video-generations/estimate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { signal: ctx.signal, timeoutMs: 30000 });
    return { ok: true, cost: est?.estimated_cost ?? null, message: `${label} accepte ces références (estimation ${est?.estimated_cost ?? '?'} cr${ctx.model.caps.perSecond ? ' par seconde' : ''}).` };
  } catch (e) { return { ok: false, message: frGuagu(String(e.message).replace(/^Guagu \d+ : /, '')) }; }
}

async function balance() {
  try { const d = await native('/balance', {}, { timeoutMs: 15000 }); return { amount: Number(d.balance), frozen: Number(d.frozen) || 0, unit: `cr ${label}` }; } catch { return null; }
}
async function test() {
  const r = await catalog();
  if (!r.ok) return { ok: false, message: r.error };
  return { ok: true, message: `${r.models.filter((m) => m.kind === 'image').length} modèles image · ${r.models.filter((m) => m.kind === 'video').length} vidéo · solde ${r.balance ? r.balance.amount : '?'} cr` };
}

const api = { name, label, type, catalog, image, video, test, balance, precheck, frGuagu, uploadReference, needsNative, nativeBody };
return api;
}

const builtin = createGuaguProvider(() => getSettings().providers.guagu, { name: 'guagu', label: 'Guagu', type: 'guagu', env: envNames('GUAGU_KEY'), defaultBase: 'https://chen.guagu.cc' });
export const { catalog, image, video, test, balance, precheck, frGuagu, uploadReference, needsNative, nativeBody } = builtin;
export default builtin;
