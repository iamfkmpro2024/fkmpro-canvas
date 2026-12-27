// GoodAPI gateway (OpenAI-compatible "new-api"): images, chat, async videos. Three tokens: image / text / video.
import { getSettings, resolveKey } from '../settings.mjs';
import { ProviderError, scrub, sleep, downloadResult, isPublicHttpsUrl, toDataUrl, sniff } from '../util.mjs';
import { goodapiImageCaps, goodapiVideoCaps, sizeFor, classicSize, videoSize, prettyModel, parseGoodapiPrice, frDescription, hasChinese } from '../models.mjs';
import { goodapiVideoRefCaps } from '../refcaps.mjs';
import { envNames, envValue } from '../env.mjs';

const ENV = { image: envNames('GOODAPI_IMAGE_KEY'), text: envNames('GOODAPI_TEXT_KEY'), video: envNames('GOODAPI_VIDEO_KEY') };
export const kindOf = (id) => (/^(gpt-image|chatgpt-image|dall-e|gemini.*image|gemini-nano-banana|nano-banana|seedream|novelai|muse-image|flux|imagen|midjourney|mj)/i.test(id) ? 'image'
  : /^(seedance|veo|omni-flash|happywan|wan\d|kling|hailuo|sora|vidu|runway|pixverse)/i.test(id) ? 'video' : 'text');

// One gateway instance = one API entry (built-in GoodAPI, or a user-added Gateway-compatible API).
export function createGoodapiProvider(getConf, { name = 'goodapi', label = 'GoodAPI', type = 'goodapi', env = ENV, defaultBase = 'https://api.goodapi.click' } = {}) {
const conf = () => getConf() || {};
const base = () => String(conf().baseUrl || defaultBase).replace(/\/+$/, '').replace(/\/v1$/, '');
function creds(role) {
  const c = resolveKey(conf().keys?.[role], env?.[role]);
  if (!c?.key) throw new ProviderError(`Clé ${label} « ${role} » introuvable — renseigne-la dans Paramètres.`);
  return c.key;
}

async function request(role, path, init = {}, { timeoutMs = 120000, signal, binary = false, keyRole } = {}) {
  const key = creds(keyRole || role);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), timeoutMs);
  const onAbort = () => ctrl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(base() + path, { ...init, headers: { Authorization: `Bearer ${key}`, ...(init.headers || {}) }, signal: ctrl.signal, redirect: 'follow' });
    if (binary && res.ok) return { ok: true, status: res.status, buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') || '' };
    return { ok: res.ok, status: res.status, text: await res.text(), retryAfter: Number(res.headers.get('retry-after')) || 0 };
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ProviderError(`Réseau : ${scrub(e?.cause?.message || e?.message || e)}`, { retryable: true, ambiguous: true });
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}
function failure(res) {
  let msg = (res.text || '').slice(0, 500);
  try { const j = JSON.parse(res.text); msg = j?.error?.message || j?.message || (typeof j?.error === 'string' ? j.error : msg); } catch { /* raw */ }
  const s = res.status;
  const retryable = s === 429 || s === 503 || (s === 502 && /upstream_file_upload_limit|busy|繁忙/i.test(msg));
  return new ProviderError(`${label} ${s} : ${scrub(msg) || 'erreur'}`, { status: s, retryable, retryAfter: res.retryAfter });
}
const parse = (res) => { try { return JSON.parse(res.text); } catch { throw new ProviderError(`Réponse illisible : ${scrub(res.text.slice(0, 160))}`, { status: res.status }); } };

// Retry only what is safe to retry (rate limits, busy upstream) — never an ambiguous paid request.
async function withRetries(ctx, fn, { attempts = 5, first = 30 } = {}) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (!(e instanceof ProviderError) || !e.retryable || e.ambiguous || i >= attempts || ctx.signal?.aborted) throw e;
      const wait = Math.min(120, e.retryAfter || first * i);
      ctx.update({ statusText: `Fournisseur occupé (${e.status || 'réseau'}) — nouvel essai dans ${wait} s` });
      await sleep(wait * 1000, ctx.signal);
      ctx.update({ statusText: '' });
    }
  }
}

// ------------------------------------------------------------------ catalog
// Public price list. A failure keeps the last good list and is retried after 2 min (never 'no price' for an hour:
// an unknown price would hide the cost of a generation).
let pricing = { at: 0, map: {} };
async function prices() {
  if (Date.now() - pricing.at < 3600e3) return pricing.map;
  try {
    const j = await (await fetch(base() + '/api/pricing', { signal: AbortSignal.timeout(15000) })).json();
    const map = {};
    for (const m of j.data || []) map[m.model_name] = { price: parseGoodapiPrice(m), desc: String(m.description || '').replace(/\s+/g, ' ').slice(0, 300), refVideoPerSecond: Number((String(m.billing_plugin_variants?.[0]?.billing_expr || '').match(/reference_video_seconds"\)\s*\*\s*([\d.]+)/) || [])[1]) || null };
    if (!Object.keys(map).length) throw new Error('liste de prix vide');
    pricing = { at: Date.now(), map };
  } catch (e) {
    console.warn('[goodapi] prix indisponibles :', scrub(e.message));
    pricing = { at: Date.now() - 3600e3 + 120e3, map: pricing.map };
  }
  return pricing.map;
}
async function listModels(role) {
  const res = await request(role, '/v1/models', {}, { timeoutMs: 20000 });
  if (!res.ok) throw failure(res);
  return (parse(res).data || []).map((x) => x.id).filter(Boolean);
}
async function catalog() {
  const s = conf();
  const roles = ['image', 'text', 'video'].filter((r) => resolveKey(s.keys[r], ENV[r]));
  if (!roles.length) return { ok: false, error: `Aucune clé ${label} configurée`, models: [] };
  const lists = {}; const errors = [];
  await Promise.all(roles.map(async (r) => { try { lists[r] = await listModels(r); } catch (e) { errors.push(`${r} : ${e.message}`); } }));
  const p = await prices();
  const seen = new Map(); // model id -> key role able to call it (prefer the matching role)
  for (const r of ['image', 'video', 'text']) for (const id of lists[r] || []) {
    const k = kindOf(id);
    if (!seen.has(id) || k === r) seen.set(id, r);
  }
  const models = [];
  for (const [id, keyRole] of seen) {
    const kind = kindOf(id);
    let caps = kind === 'image' ? goodapiImageCaps(id) : kind === 'video' ? goodapiVideoCaps(id) : { vision: /^(gpt-|gemini|muse|claude)/i.test(id) };
    if (kind === 'video') {
      const rc = goodapiVideoRefCaps(id, p[id]?.desc || '');
      if (p[id]?.refVideoPerSecond) rc.billing.refVideoPerSecond = p[id].refVideoPerSecond; // read from the public price formula
      caps = { ...caps, ...rc, maxRefs: rc.refs.image.max };
    }
    const pr = p[id]?.price || null;
    const raw = p[id]?.desc || '';
    models.push({ kind, model: id, label: prettyModel(id), keyRole, description: frDescription(id) || (hasChinese(raw) ? '' : raw), price: pr ? { ...pr, unit: 'cr' } : null, caps });
  }
  const order = (m) => (/gpt-image-2\.6$/.test(m.model) ? 0 : /seedance-2\.5-720p$/.test(m.model) ? 0 : /gpt-5\.6-terra/.test(m.model) ? 0 : 1);
  models.sort((a, b) => order(a) - order(b) || a.label.localeCompare(b.label));
  return { ok: models.length > 0, error: errors.join(' · ') || undefined, models };
}

// -------------------------------------------------------------------- images
async function readImages(res, signal) {
  const j = parse(res);
  const out = [];
  for (const d of j?.data ?? []) {
    if (d.b64_json) out.push(Buffer.from(d.b64_json, 'base64'));
    else if (d.url && isPublicHttpsUrl(d.url)) out.push(await downloadResult(d.url, { maxBytes: 120 * 1024 * 1024, timeoutMs: 180000, signal }, { what: 'fichier image' }));
  }
  const imgs = out.filter((b) => sniff(b)?.kind === 'image');
  if (!imgs.length) throw new ProviderError(`Aucune image dans la réponse : ${scrub(res.text.slice(0, 200))}`, { status: res.status });
  return imgs;
}
function imageFields(model, caps, params) {
  const ratio = caps.ratios.includes(params.ratio) ? params.ratio : caps.ratios[0];
  const tier = caps.resolutions.includes(params.resolution) ? params.resolution : caps.resolutions[0];
  if (caps.family === 'gpt-image') return { size: sizeFor(ratio, tier === '2K' ? '2K' : '1K') };
  if (caps.family === 'gemini') return { size: sizeFor(ratio, '1K'), image_size: tier, aspect_ratio: ratio };
  if (caps.family === 'seedream') return { size: sizeFor(ratio, tier === '4K' ? '4K' : 'S2K') };
  return { size: sizeFor(ratio, '1K') };
}
async function imageCall(job, ctx, n, extra, keyRole) {
  const refs = ctx.refs.filter((r) => r.kind === 'image');
  const send = async (fields) => {
    if (refs.length) {
      const form = new FormData();
      form.append('model', job.model); form.append('prompt', job.prompt); form.append('n', String(n));
      for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
      refs.forEach((r, i) => form.append('image[]', new Blob([r.buf], { type: r.mime }), `ref${i + 1}.${r.ext}`)); // same multipart shape as the Arco MCP (validated live)
      const upload = refs.reduce((t, r) => t + r.buf.length, 0);
      return request('image', '/v1/images/edits', { method: 'POST', body: form }, { signal: ctx.signal, timeoutMs: 330000 + Math.ceil(upload / 40000) * 1000, keyRole }); // + upload time at ~40 KB/s
    }
    return request('image', '/v1/images/generations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: job.model, prompt: job.prompt, n, ...fields }) }, { signal: ctx.signal, timeoutMs: 330000, keyRole });
  };
  let fields = { ...extra };
  for (let fix = 0; ; fix++) {
    const res = await send(fields);
    if (res.ok) return readImages(res, ctx.signal);
    const err = failure(res);
    // 400 on an optional field: drop / simplify it and try again (a 400 is never billed).
    if (res.status === 400 && fix < 3) {
      const m = err.message.toLowerCase();
      const bad = ['aspect_ratio', 'image_size'].find((f) => f in fields && m.includes(f));
      if (bad) { delete fields[bad]; continue; }
      if ('size' in fields && /size|dimension|resolution/.test(m)) {
        const classic = classicSize(job.params.ratio || '1:1');
        if (fields.size !== classic) fields = { ...fields, size: classic }; else delete fields.size;
        continue;
      }
    }
    throw err;
  }
}
async function image(job, ctx) {
  const m = ctx.model;
  const caps = m.caps;
  const count = Math.max(1, Math.min(4, Number(job.params.count) || 1));
  if (ctx.refs.some((r) => r.kind === 'image') && caps.maxRefs === 0) throw new ProviderError(`${m.label} ne prend pas d'image de référence (texte → image uniquement).`);
  const extra = imageFields(job.model, caps, job.params);
  // One call per image, run in parallel: a partial success still returns the images that came back.
  let done = 0;
  const results = await Promise.allSettled(Array.from({ length: count }, () => withRetries(ctx, () => imageCall(job, ctx, 1, extra, m.keyRole)).then((imgs) => { done++; ctx.update({ progress: Math.round((done / count) * 100) }); return imgs; })));
  const out = results.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value).slice(0, count);
  const lost = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
  if (out.length && out.length < count) ctx.update({ partial: `${out.length} image${out.length > 1 ? 's' : ''} sur ${count} : ${lost.length} n’a pas abouti (${scrub(lost[0]?.message || 'erreur')})${lost.some((e) => e?.ambiguous || e?.status >= 500) ? ' — elle a peut-être été facturée : vérifie ton historique ${label} avant de relancer' : ''}.` });
  if (!out.length) {
    const e = results.find((r) => r.status === 'rejected').reason;
    if (e?.ambiguous) throw new ProviderError(`Connexion coupée pendant la génération (${e.message}). ${label} a peut-être produit et facturé l’image : vérifie ton historique ${label} avant de relancer.`);
    throw e;
  }
  return out;
}

// ---------------------------------------------------------------------- text
async function text(job, ctx) {
  const m = ctx.model;
  const images = ctx.refs.filter((r) => r.kind === 'image').slice(0, 6);
  const user = images.length && m.caps?.vision
    ? [{ type: 'text', text: job.prompt }, ...images.map((r) => ({ type: 'image_url', image_url: { url: toDataUrl(r.buf, r.mime) } }))]
    : job.prompt;
  const body = { model: job.model, messages: [...(job.system ? [{ role: 'system', content: job.system }] : []), { role: 'user', content: user }], stream: false, max_tokens: job.maxTokens || 4000 };
  const call = async () => {
    let res = await request('text', '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { signal: ctx.signal, timeoutMs: 300000, keyRole: m.keyRole });
    if (!res.ok && res.status === 400 && /max_completion_tokens/i.test(res.text)) {
      body.max_completion_tokens = body.max_tokens; delete body.max_tokens;
      res = await request('text', '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { signal: ctx.signal, timeoutMs: 300000, keyRole: m.keyRole });
    }
    if (!res.ok) throw failure(res);
    const j = parse(res);
    let t = j.choices?.[0]?.message?.content ?? '';
    if (Array.isArray(t)) t = t.map((x) => x?.text ?? '').join('');
    if (!String(t).trim()) throw new ProviderError(`Réponse vide du modèle (${j.choices?.[0]?.finish_reason || 'n/a'})`);
    return String(t);
  };
  try {
    return await withRetries(ctx, call, { attempts: 3, first: 10 });
  } catch (e) {
    if (e?.ambiguous && /délai/.test(e.message)) throw new ProviderError(`${m.label} n’a pas répondu en 5 min (${label} lent ou surchargé). Relance, ou choisis un modèle texte plus rapide.`);
    throw e;
  }
}

// --------------------------------------------------------------------- video
function parseStatus(j) {
  const raw = String(j?.status ?? j?.data?.status ?? '').toLowerCase();
  const progress = Number(j?.progress ?? j?.data?.progress);
  const url = j?.url || j?.video_url || j?.data?.url || j?.metadata?.url || j?.result?.url || null;
  if (['completed', 'complete', 'succeeded', 'success', 'done', 'finished'].includes(raw)) return { state: 'done', url };
  if (['failed', 'failure', 'error', 'cancelled', 'canceled', 'expired', 'rejected'].includes(raw)) {
    const e = j?.error ?? j?.data?.error ?? j?.fail_reason ?? j?.message;
    return { state: 'failed', error: typeof e === 'string' ? e : e?.message || 'échec signalé par le fournisseur' };
  }
  return { state: raw === 'queued' || raw === 'pending' || raw === 'submitted' ? 'queued' : 'running', progress: Number.isFinite(progress) ? progress : undefined };
}
// Token usage (quota units) and the gateway's quota per credit: used to tell, after a dropped connection,
// whether GoodAPI debited a task (Seedance/HappyWan are debited at submission).
let quotaUnit = { at: 0, v: 500000 };
const AMBIGUOUS_WAIT_MS = Number(envValue('AMBIGUOUS_WAIT_MS')) || 8000;
const AMBIGUOUS_WATCH_MS = Number(envValue('AMBIGUOUS_WATCH_MS')) || 240000; // the gateway may still be handling the request after our own timeout
async function perCredit() {
  if (Date.now() - quotaUnit.at < 6 * 3600e3) return quotaUnit.v;
  try { const j = await (await fetch(base() + '/api/status', { signal: AbortSignal.timeout(15000) })).json(); const v = Number(j?.data?.quota_per_unit); quotaUnit = { at: Date.now(), v: v > 0 ? v : 500000 }; } catch { quotaUnit = { at: Date.now() - 6 * 3600e3 + 300e3, v: quotaUnit.v }; }
  return quotaUnit.v;
}
async function tokenUsage(role = 'video') {
  const res = await request(role, '/api/usage/token/', {}, { timeoutMs: 20000 });
  if (!res.ok) throw failure(res);
  return parse(res)?.data || null;
}
async function usedQuota(role = 'video') { const d = await tokenUsage(role); return Number(d?.total_used); }
async function ambiguousVerdict(head, before, role, ctx) {
  if (!Number.isFinite(before)) return `${head} La tâche a peut-être été créée et facturée chez ${label} : vérifie ton historique ${label} avant de relancer.`;
  try {
    const t0 = Date.now();
    for (let wait = AMBIGUOUS_WAIT_MS; ; wait = Math.max(AMBIGUOUS_WAIT_MS, Math.min(20000, AMBIGUOUS_WATCH_MS / 10))) {
      await sleep(wait, ctx.signal); // let the gateway record the debit, if any
      const spent = ((await usedQuota(role)) - before) / (await perCredit());
      if (spent > 0.005) return `${head} ${label} a débité ${Math.round(spent * 1000) / 1000} cr pendant l’envoi : la vidéo a sans doute été créée. Ne relance pas ; récupère-la depuis l’historique ${label}.`;
      if (Date.now() - t0 >= AMBIGUOUS_WATCH_MS) break;
      ctx.update({ statusText: `Réponse perdue : surveillance du débit chez ${label} (${Math.round((Date.now() - t0) / 1000)} s)…` });
    }
    return `${head} Aucun débit constaté chez ${label} pendant ${Math.max(1, Math.round(AMBIGUOUS_WATCH_MS / 60000))} min : la tâche n’a probablement pas été créée. Par prudence, regarde ton historique ${label} avant de relancer.`;
  } catch { return `${head} Vérification du débit impossible : consulte ton historique ${label} avant de relancer.`; }
}
// Account balance (credits) for the credit optimizer: the account's available quota, read with the video key.
// Any key configured (GoodAPI usually has one per usage; other gateways may have a single key).
const availableRole = () => ['video', 'image', 'text'].find((r) => { try { return !!resolveKey(conf().keys?.[r], env?.[r])?.key; } catch { return false; } }) || null;
// Some gateways (e.g. Zhiying AI) expose their balance on GET /v1/usage (balance_points) instead of GoodAPI's
// /api/usage/token/ + /api/status. Read whichever answers; the GoodAPI path is tried first.
async function usageBalance() {
  const role = availableRole(); if (!role) return null;
  const res = await request(role, '/v1/usage', {}, { timeoutMs: 20000 });
  if (!res.ok) return null;
  let j; try { j = JSON.parse(res.text); } catch { return null; }
  const pick = (o, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 2) return null;
    for (const k of ['balance_points', 'remaining_points', 'points_balance', 'available_points', 'balance', 'remaining', 'total_available']) {
      if (o[k] !== undefined && o[k] !== null && Number.isFinite(Number(o[k]))) return Number(o[k]);
    }
    return o.data && o.data !== o ? pick(o.data, depth + 1) : null;
  };
  const v = pick(j);
  return v == null ? null : { amount: Math.round(v * 100) / 100, unit: `cr ${label}` };
}
async function balance() {
  const role = availableRole();
  if (role) {
    try {
      const d = await tokenUsage(role); const unit = await perCredit(); const v = Number(d?.user_quota?.total_available);
      if (Number.isFinite(v) && unit > 0) return { amount: Math.round((v / unit) * 100) / 100, unit: `cr ${label}` };
    } catch { /* not a GoodAPI usage endpoint: try /v1/usage below */ }
  }
  try { return await usageBalance(); } catch { return null; }
}

async function video(job, ctx) {
  const m = ctx.model;
  const caps = m.caps;
  if (!job.remoteId) {
    const ratio = caps.ratios.includes(job.params.ratio) ? job.params.ratio : caps.ratios[0];
    const seconds = String(job.params.seconds || caps.seconds.def);
    const items = ctx.items || [];
    const prompt = job.finalPrompt || job.prompt;
    let body;
    if (caps.family === 'seedance') {
      // Seedance / HappyWan plugin: HTTPS links only (data URLs are refused) -> private bucket + signed links.
      const linked = items.length ? await ctx.signedUrls() : [];
      const urls = (k) => linked.filter((i) => i.kind === k).map((i) => i.url);
      body = { model: job.model, prompt, seconds, ratio, ...(urls('image').length ? { images: urls('image') } : {}), ...(urls('video').length ? { reference_videos: urls('video') } : {}), ...(urls('audio').length ? { reference_audios: urls('audio') } : {}) };
    } else {
      const img = items.find((i) => i.kind === 'image');
      const b = img ? await ctx.imageBuffer(img) : null;
      body = { model: job.model, prompt, seconds, size: videoSize(ratio, caps.resolutions[0]), ...(b ? { input_reference: toDataUrl(b.buf, b.mime) } : {}) };
    }
    const payload = JSON.stringify(body);
    const before = await usedQuota(m.keyRole).catch(() => null); // GoodAPI has no idempotency key: the token's usage tells if a lost request was billed
    const id = await withRetries(ctx, async () => {
      let res;
      try {
        res = await request('video', '/v1/videos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload }, { signal: ctx.signal, timeoutMs: 180000 + Math.ceil(payload.length / 40000) * 1000, keyRole: m.keyRole });
      } catch (e) {
        if (e?.ambiguous) { ctx.update({ keepRefs: true }); throw new ProviderError(await ambiguousVerdict(`Connexion coupée pendant l’envoi de la vidéo (${e.message}).`, before, m.keyRole, ctx)); } // a task may exist: its signed copies stay until they expire
        throw e;
      }
      if (!res.ok) {
        const err = failure(res);
        if (res.status >= 500 && !err.retryable) { ctx.update({ keepRefs: true }); throw new ProviderError(await ambiguousVerdict(`Réponse incomplète de ${label} à l’envoi de la vidéo (${err.message}).`, before, m.keyRole, ctx), { status: res.status }); }
        throw err;
      }
      let j = null; try { j = JSON.parse(res.text); } catch { /* below */ }
      const tid = j && (j.id || j.task_id || j.data?.id || j.data?.task_id);
      if (!tid) { ctx.update({ keepRefs: true }); throw new ProviderError(await ambiguousVerdict(`Réponse de ${label} sans identifiant de tâche (${scrub(res.text.slice(0, 160))}).`, before, m.keyRole, ctx), { status: res.status }); }
      return String(tid);
    }, { attempts: 5, first: 30 });
    ctx.update({ remoteId: id, statusText: 'Envoyée — en file chez GoodAPI', progress: 1 }, { persist: true });
  }
  const started = Date.now();
  let errors = 0; let urlHint = null;
  for (;;) {
    if (ctx.signal?.aborted) throw new Error('arrêt');
    let st = null;
    try {
      const res = await request('video', `/v1/videos/${encodeURIComponent(job.remoteId)}`, {}, { signal: ctx.signal, timeoutMs: 60000, keyRole: m.keyRole });
      if (!res.ok) throw failure(res);
      st = parseStatus(parse(res)); errors = 0;
    } catch (e) {
      if (ctx.signal?.aborted) throw e;
      if (++errors >= 30) { ctx.update({ keepRefs: true }); throw new ProviderError(`Suivi impossible (${e.message}). La tâche ${job.remoteId} continue peut-être chez ${label} : relance « Vérifier » plus tard.`, { status: e.status }); }
    }
    if (st) {
      if (st.url) urlHint = st.url;
      if (st.state === 'done') { ctx.update({ remoteFinal: true }); break; }
      if (st.state === 'failed') { ctx.update({ remoteFinal: true }); throw new ProviderError(`Vidéo refusée/échouée : ${scrub(st.error)}`); }
      const mins = Math.round((Date.now() - (job.startedAt || started)) / 60000);
      ctx.update({ progress: st.progress ?? job.progress, statusText: st.state === 'queued' ? `En file chez ${label} (${mins} min)` : `Génération ${st.progress ?? '…'} % (${mins} min)` });
    }
    if (Date.now() - started > 4 * 3600e3) { ctx.update({ keepRefs: true }); throw new ProviderError(`Toujours en cours après 4 h (tâche ${job.remoteId}) : clique « Vérifier » plus tard.`); }
    await sleep(15000, ctx.signal);
  }
  ctx.update({ statusText: 'Téléchargement de la vidéo…', progress: 99 });
  for (let i = 1; ; i++) {
    try {
      const res = await request('video', `/v1/videos/${encodeURIComponent(job.remoteId)}/content`, {}, { signal: ctx.signal, timeoutMs: 300000, binary: true, keyRole: m.keyRole });
      if (res.ok && sniff(res.buf)?.kind === 'video') return [res.buf];
      if (res.ok && /json/i.test(res.type || '')) { try { const j = JSON.parse(res.buf.toString('utf8')); urlHint = j.url || j.video_url || urlHint; } catch {} }
      if (urlHint && isPublicHttpsUrl(urlHint)) { const buf = await downloadResult(urlHint, { signal: ctx.signal }, { attempts: 2, what: 'fichier vidéo' }); if (sniff(buf)?.kind === 'video') return [buf]; }
      throw res.ok ? new ProviderError('Le fichier reçu n’est pas une vidéo') : failure(res);
    } catch (e) {
      if (ctx.signal?.aborted) throw e;
      if (i >= 4) throw new ProviderError(`La vidéo est prête chez ${label} (tâche ${job.remoteId}) mais le téléchargement a échoué : ${e.message}. Clique « Vérifier » plus tard pour la récupérer sans repayer.`, { status: e.status });
      await sleep(8000 * i, ctx.signal);
    }
  }
}

async function test() {
  const r = await catalog();
  const by = (k) => r.models.filter((m) => m.kind === k).length;
  return { ok: r.ok, message: r.ok ? `${by('image')} modèles image · ${by('video')} vidéo · ${by('text')} texte${r.error ? ` (attention : ${r.error})` : ''}` : r.error };
}

// -------------------------------------------------------------------- agent chat (tools, streaming)
// OpenAI-compatible chat with function calling, streamed: text deltas go to onDelta, tool calls are
// rebuilt from their fragments. Falls back to a non-streamed answer when the gateway sends plain JSON.
// A rate limit, a busy gateway or a dropped connection BEFORE the first byte is retried after a pause (seconds, here
// 3, 8, 20, 45; FKM_CHAT_RETRY_WAITS overrides): a long autonomous run must not stop for one 429. Nothing is retried
// once text or a tool call has started to arrive, and a request that timed out is never repeated.
const chatWaits = () => (envValue('CHAT_RETRY_WAITS', '3,8,20,45')).split(',').map(Number).filter((n) => Number.isFinite(n) && n >= 0);
const CHAT_RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
async function chatStream({ model, messages, tools, toolChoice = 'auto', keyRole = 'text', signal, onDelta, onRetry, maxTokens = 4096, timeoutMs = 300000 }) {
  const key = creds(keyRole);
  let body = { model, messages, ...(tools?.length ? { tools, tool_choice: toolChoice } : {}), stream: true, stream_options: { include_usage: true }, max_tokens: maxTokens };
  const waits = chatWaits(); let transient = 0;
  // → true once the pause is done (the caller starts a new attempt); false when the retries are used up
  const pauseBeforeRetry = async (why, retryAfter = 0) => {
    if (transient >= waits.length || signal?.aborted) return false;
    const wait = Math.min(60, retryAfter || waits[transient]); transient++;
    onRetry?.({ why, wait, attempt: transient, of: waits.length });
    await sleep(wait * 1000, signal);
    return true;
  };
  for (let attempt = 1; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), timeoutMs);
    const onAbort = () => ctrl.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let started = false; // text or a tool call has reached the caller: too late to start over
    try {
      let res;
      try { res = await fetch(`${base()}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal }); }
      catch (e) {
        if (signal?.aborted) throw e;
        const timedOut = ctrl.signal.aborted; // our own 5-minute limit: the gateway may still be working on it
        if (!timedOut && await pauseBeforeRetry('réseau')) continue;
        throw new ProviderError(`Réseau : ${scrub(e?.cause?.message || e?.message || e)}`, { retryable: true, ambiguous: true });
      }
      if (!res.ok) {
        const text = await res.text();
        if (res.status === 400 && attempt < 4) { // gateways differ on these optional fields: drop / rename and retry once each
          if (/stream_options/i.test(text) && body.stream_options) { const { stream_options: _, ...b } = body; body = b; continue; }
          if (/max_completion_tokens|max_tokens/i.test(text) && body.max_tokens) { const { max_tokens: mt, ...b } = body; body = { ...b, max_completion_tokens: mt }; continue; }
        }
        const retryAfter = Number(res.headers.get('retry-after')) || 0;
        if (CHAT_RETRY_STATUS.has(res.status) && await pauseBeforeRetry(res.status, retryAfter)) continue;
        throw failure({ status: res.status, text, retryAfter });
      }
      if (!/event-stream/i.test(res.headers.get('content-type') || '')) {
        const j = await res.json();
        const msg = j.choices?.[0]?.message || {};
        const content = Array.isArray(msg.content) ? msg.content.map((x) => x?.text ?? '').join('') : msg.content || '';
        if (content) onDelta?.(content);
        return { content, tool_calls: (msg.tool_calls || []).map((c, i) => ({ id: c.id || `call_${i}`, type: 'function', function: { name: c.function?.name || '', arguments: c.function?.arguments || '{}' } })), usage: j.usage || null, finish: j.choices?.[0]?.finish_reason || null };
      }
      const reader = res.body.getReader(); const dec = new TextDecoder();
      let buf = ''; let content = ''; let usage = null; let finish = null; const calls = [];
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          for (let i; (i = buf.indexOf('\n')) >= 0;) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            let j; try { j = JSON.parse(data); } catch { continue; }
            if (j.error) throw new ProviderError(`${model} : ${scrub(j.error.message || JSON.stringify(j.error))}`);
            if (j.usage) usage = j.usage;
            const ch = j.choices?.[0]; if (!ch) continue;
            const d = ch.delta || {};
            if (typeof d.content === 'string' && d.content) { content += d.content; started = true; onDelta?.(d.content); }
            for (const tc of d.tool_calls || []) {
              started = true;
              const k = Number.isInteger(tc.index) ? tc.index : calls.length;
              calls[k] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
              if (tc.id) calls[k].id = tc.id;
              if (tc.function?.name) calls[k].function.name += tc.function.name;
              if (tc.function?.arguments) calls[k].function.arguments += tc.function.arguments;
            }
            if (ch.finish_reason) finish = ch.finish_reason;
          }
        }
      } catch (e) {
        // the connection dropped before anything arrived: start over; after that a retry would repeat what the user already read
        if (signal?.aborted || started || ctrl.signal.aborted || e instanceof ProviderError) throw e;
        if (await pauseBeforeRetry('réseau')) continue;
        throw new ProviderError(`Réseau : ${scrub(e?.cause?.message || e?.message || e)}`, { retryable: true, ambiguous: true });
      }
      return { content, tool_calls: calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` })), usage, finish };
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  }
}

const api = { name, label, type, catalog, image, text, video, test, balance, perCredit, usedQuota, chatStream };
return api;
}

const builtin = createGoodapiProvider(() => getSettings().providers.goodapi, { name: 'goodapi', label: 'GoodAPI', type: 'goodapi', env: ENV, defaultBase: 'https://api.goodapi.click' });
export const { catalog, image, text, video, test, balance, perCredit, usedQuota, chatStream } = builtin;
export default builtin;
