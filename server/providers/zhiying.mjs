// Zhiying AI — Canvas Generation API (https://zhiyingai.org/api/docs, OpenAPI: /api/openapi).
// One API key (Bearer). Catalog: GET /v1/models (rich metadata: sizes, points, ratios, reference limits).
// Generation: POST create_endpoint (default /v1/generations) with Idempotency-Key -> task id; poll
// GET /v1/generations/{task_id} until succeeded/failed; download result_url. Reference files are uploaded
// first through POST /v1/files (multipart field "file") and passed as file_… ids.
// Balance: GET /v1/usage -> balance_points (points shared with the Zhiying canvas).
import { getSettings, resolveKey } from '../settings.mjs';
import { ProviderError, scrub, sleep, isPublicHttpsUrl } from '../util.mjs';
import { getAsset, assetPath } from '../store.mjs';
import { referenceBytes, referenceVideo, referenceAudio } from '../media.mjs';

const LABELS = {
  'gpt-image-2-line1': 'GPT Image 2 · Ligne 1',
  'gpt-image-2.5-flare': 'GPT Image 2.5 Flare',
  'gpt-image-2.5-sunburst': 'GPT Image 2.5 Sunburst',
  'gpt-image-2.6-sunburst': 'GPT Image 2.6 Sunburst',
  'nano-banana-2.1': 'Nano Banana 2.1',
  'nano-banana-3': 'Nano Banana 3',
  'sd-2.5-fullblood-line1': 'Seedance 2.5 Full · Ligne 1',
  'sd-2.5-fullblood-line2': 'Seedance 2.5 Full · Ligne 2',
  'seedance-2.0-special-98': 'Seedance 2.0 Special 98',
  'seedance-2.0-fast-discount': 'Seedance 2.0 Fast Discount',
  'seedance-2.5-line2': 'Seedance 2.5 · Ligne 2',
  'seedance-2.6-line3': 'Seedance 2.6 · Ligne 3',
  'happywan-line1': 'HappyWan · Ligne 1',
  'happywan-deal': 'HappyWan Deal',
  'kling-4.5': 'Kling 4.5',
  'muse': 'Muse',
};
const prettyId = (id) => String(id || '').split(/[-_]/).filter(Boolean).map((w) => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
const humanLabel = (m) => LABELS[m.id] || prettyId(m.id);
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg' };
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/x-wav', 'audio/ogg']);

function parseJson(text) { try { return JSON.parse(text); } catch { return null; } }

function parseModel(m) {
  if (!m || !m.id) return null;
  const kind = m.media_type === 'image' ? 'image' : m.media_type === 'video' ? 'video' : null;
  if (!kind) return null;
  const disabled = m.status ? m.status !== 'available' && m.status !== 'open' : false;
  const label = humanLabel(m);
  const ratios = (Array.isArray(m.aspect_ratios) ? m.aspect_ratios : []).filter((r) => /^\d+:\d+$/.test(r));
  const rl = m.reference_limits || {};
  const minBalance = Number(m.minimum_balance_points) || null;
  const zhiBase = {
    createEndpoint: m.create_endpoint || '/v1/generations',
    contentEndpoint: m.content_endpoint || null,
    minBalance,
  };
  if (kind === 'image') {
    const sizes = m.sizes && typeof m.sizes === 'object' ? m.sizes : {};
    const tiers = {};
    for (const [size, info] of Object.entries(sizes)) {
      const pts = Number(info?.points_per_generation);
      if (Number.isFinite(pts)) tiers[size] = pts;
    }
    if (!Object.keys(tiers).length) {
      for (const b of m.pricing?.bands || []) {
        if (b?.size && Number.isFinite(Number(b.points))) tiers[String(b.size)] = Number(b.points);
      }
    }
    const resKeys = Object.keys(sizes);
    const defSize = m.default_size && tiers[m.default_size] != null ? m.default_size : (Object.keys(tiers)[0] || resKeys[0] || '1K');
    const resolutions = [defSize, ...resKeys.filter((r) => r !== defSize)];
    const refsMax = Number(rl.images) || 0;
    const price = Object.keys(tiers).length ? { amount: tiers[defSize] ?? Math.min(...Object.values(tiers)), per: 'call', tiers, unit: 'cr' } : null;
    const priceText = Object.entries(tiers).map(([r, v]) => `${v} pts (${r})`).join(' · ');
    const desc = `Zhiying AI — ${priceText || 'prix inconnu'} par image${refsMax ? ` · jusqu’à ${refsMax} image${refsMax > 1 ? 's' : ''} de référence` : ' · sans référence'}${minBalance ? ` · solde minimum ${minBalance} pts pour soumettre` : ''}.`;
    return {
      kind: 'image', model: m.id, label, description: desc, price, disabled,
      caps: {
        family: 'zhiying', engine: 'zhiying', ratios: ratios.length ? ratios : ['1:1'], resolutions: resolutions.length ? resolutions : ['1K'],
        counts: [1], maxRefs: refsMax, nPerCall: false, promptMax: Number(m.prompt_max) || null,
        zhi: { ...zhiBase, defaultSize: defSize, defaultRatio: m.default_aspect_ratio || '1:1' },
      },
    };
  }
  // video
  const resMap = m.resolutions && typeof m.resolutions === 'object' ? m.resolutions : {};
  const resKeys = Object.keys(resMap).filter((r) => /^\d+p$/i.test(r));
  const defRes = m.default_resolution && resMap[m.default_resolution] ? m.default_resolution : (resKeys[0] || '720p');
  const resolutions = [defRes, ...resKeys.filter((r) => r !== defRes)];
  const priceBands = new Map();
  for (const b of m.pricing?.bands || []) {
    if (b?.resolution && Number.isFinite(Number(b.points))) priceBands.set(String(b.resolution).toLowerCase(), Number(b.points));
  }
  const tiers = {}; const durationsByRes = {};
  for (const r of resolutions) {
    const info = resMap[r] || {};
    const durs = Array.isArray(info.durations) ? info.durations.map(Number).filter(Number.isFinite) : [];
    if (durs.length) durationsByRes[r] = durs;
    let pts = Number(info.points_per_second ?? info.points_per_generation ?? info.fixed_points);
    if (!Number.isFinite(pts)) pts = priceBands.get(String(r).toLowerCase());
    if (Number.isFinite(pts)) tiers[r] = pts;
  }
  const perSecond = m.billing_mode === 'per_second' || m.pricing?.unit === 'per_second';
  const amounts = Object.values(tiers).filter(Number.isFinite);
  const price = amounts.length ? { amount: tiers[defRes] ?? amounts[0], per: perSecond ? 'second' : 'call', tiers, unit: 'cr' } : null;
  const defDurations = durationsByRes[defRes] || [];
  const defDurRaw = Number(m.default_duration);
  const defaultDuration = Number.isFinite(defDurRaw) && (!defDurations.length || defDurations.includes(defDurRaw)) ? defDurRaw : (defDurations[0] ?? 5);
  let seconds;
  if (defDurations.length) {
    const sorted = [...defDurations].sort((a, b) => a - b);
    const contiguous = sorted.every((v, i) => i === 0 || v === sorted[i - 1] + 1);
    seconds = (!contiguous && sorted.length <= 8) ? { options: sorted, def: defaultDuration } : { min: sorted[0], max: sorted[sorted.length - 1], step: 1, def: defaultDuration };
  } else seconds = { min: 1, max: 60, step: 1, def: defaultDuration };
  const videoTotal = Number(m.reference_video_duration_total_max ?? rl.video_seconds);
  const audioTotal = Number(m.reference_audio_duration_total_max ?? rl.audio_seconds);
  const refs = {
    image: { max: Number(rl.images) || 0, mode: 'reference' },
    video: { max: Number(rl.videos) || 0, ...(videoTotal > 0 ? { totalSec: videoTotal } : {}) },
    audio: { max: Number(rl.audios) || 0, ...(audioTotal > 0 ? { totalSec: audioTotal } : {}) },
    total: Number(rl.total) || null, mediaTotalSec: null, minImages: 0,
    firstFrame: 'prompt', firstFrameExclusive: false, lastFrame: 'prompt', transport: 'zhiying-file', noDuplicates: true,
  };
  const priceText = Object.entries(tiers).map(([r, v]) => `${v} pts/${perSecond ? 's' : 'clip'} (${r})`).join(' · ');
  const durText = seconds.options ? seconds.options.join('/') : `${seconds.min}–${seconds.max} s`;
  const desc = `Zhiying AI — ${durText} · ${priceText || 'prix inconnu'} · réf. ${refs.image.max} images / ${refs.video.max} vidéos / ${refs.audio.max} audios${minBalance ? ` · solde minimum ${minBalance} pts` : ''}.`;
  return {
    kind: 'video', model: m.id, label, description: desc, price, disabled,
    caps: {
      family: 'zhiying', engine: /^(seedance|sd-2\.5|happywan|muse)/i.test(m.id) ? 'seedance' : 'zhiying',
      ratios: ratios.length ? ratios : ['16:9'], resolutions, seconds, maxRefs: refs.image.max, refs,
      promptMax: Number(m.prompt_max) || null, billing: { per: perSecond ? 'second' : 'call' },
      zhi: { ...zhiBase, defaultResolution: defRes, defaultDuration, defaultRatio: m.default_aspect_ratio || ratios[0] || '16:9', durationsByRes },
    },
  };
}

export function createZhiyingProvider(getConf, { name = 'zhiying', label = 'Zhiying', type = 'zhiying', env = null, defaultBase = 'https://zhiyingai.org' } = {}) {
  const conf = () => getConf() || {};
  const base = () => String(conf().baseUrl || defaultBase).replace(/\/+$/, '').replace(/\/v1$/, '');
  function key() {
    const c = resolveKey(conf().key, env);
    if (!c?.key) throw new ProviderError(`Clé ${label} introuvable — renseigne-la dans Paramètres.`);
    return c.key;
  }
  const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ''; } };
  const apiHost = () => hostOf(base());

  async function request(method, path, { json, headers = {}, signal, timeoutMs = 60000, absolute = null } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), timeoutMs);
    const onAbort = () => ctrl.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const target = absolute || (base() + path);
    const sendAuth = hostOf(target) === apiHost();
    try {
      const res = await fetch(target, {
        method,
        headers: { ...(sendAuth ? { Authorization: `Bearer ${key()}` } : {}), ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: json !== undefined ? JSON.stringify(json) : undefined,
        signal: ctrl.signal,
        redirect: 'manual',
      });
      const text = await res.text();
      return { res, text };
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new ProviderError(`${label} : réseau (${scrub(e?.cause?.message || e?.message || e)})`, { retryable: true, ambiguous: true });
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  }
  function failure(status, text, what = '') {
    const j = parseJson(text); const e = j?.error;
    let msg = typeof e === 'string' ? e : e?.message || j?.message || j?.fail_reason || (text || '').slice(0, 300);
    msg = scrub(String(msg || `erreur ${status}`));
    const prefix = what ? `${label} (${what})` : label;
    if (status === 401) return new ProviderError(`${prefix} : clé API refusée (${msg})`, { status });
    if (status === 402) return new ProviderError(`${prefix} : points insuffisants (${msg})`, { status });
    if (status === 409) return new ProviderError(`${prefix} : conflit d’idempotence (${msg})`, { status });
    if (status === 400) return new ProviderError(`${prefix} : requête refusée (${msg})`, { status });
    return new ProviderError(`${prefix} ${status} : ${msg}`, { status, retryable: status === 429 || status >= 500 });
  }

  async function catalog() {
    try {
      const { res, text } = await request('GET', '/v1/models', { timeoutMs: 25000 });
      if (!res.ok) return { ok: false, error: failure(res.status, text).message, models: [] };
      const j = parseJson(text);
      const models = [];
      for (const m of Array.isArray(j?.data) ? j.data : []) { const p = parseModel(m); if (p) models.push(p); }
      return { ok: models.length > 0, error: models.length ? undefined : `${label} : aucun modèle disponible`, models };
    } catch (e) {
      return { ok: false, error: scrub(e.message || String(e)), models: [] };
    }
  }

  async function balance() {
    try {
      const { res, text } = await request('GET', '/v1/usage', { timeoutMs: 20000 });
      if (!res.ok) return null;
      const j = parseJson(text);
      const v = Number(j?.balance_points ?? j?.data?.balance_points ?? j?.balance ?? j?.remaining);
      return Number.isFinite(v) ? { amount: Math.round(v * 100) / 100, unit: `cr ${label}` } : null;
    } catch { return null; }
  }

  async function uploadFile(buf, mime, filename, signal) {
    const mt = ALLOWED_MIME.has(mime) ? mime : (MIME_BY_EXT[String(filename || '').split('.').pop().toLowerCase()] || '');
    if (!mt) throw new ProviderError(`${label} : format de référence non accepté (${mime || filename || 'inconnu'}).`);
    const form = new FormData();
    form.append('file', new Blob([buf], { type: mt }), filename || 'reference');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), 180000);
    const onAbort = () => ctrl.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      let res;
      try { res = await fetch(base() + '/v1/files', { method: 'POST', headers: { Authorization: `Bearer ${key()}` }, body: form, signal: ctrl.signal }); }
      catch (e) { if (signal?.aborted) throw e; throw new ProviderError(`${label} (envoi de référence) : réseau (${scrub(e.message)})`, { retryable: true }); }
      const text = await res.text();
      if (!res.ok) throw failure(res.status, text, 'envoi de référence');
      const j = parseJson(text) || {};
      const id = j.id || j.data?.id || j.file_id || j.data?.file_id;
      if (!id || !/^file_[A-Za-z0-9_-]{8,}$/.test(String(id))) throw new ProviderError(`${label} : réponse d’envoi de référence sans identifiant valide.`);
      return String(id);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  }

  async function createTask(job, ctx, body, endpoint = '/v1/generations') {
    const idem = String(job.idem || job.id || '').slice(0, 200);
    let lastErr = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      try {
        const { res, text } = await request('POST', endpoint, { json: body, headers: { 'Idempotency-Key': idem, 'X-Task-Urls': '1' }, signal: ctx.signal, timeoutMs: 180000 });
        if (res.ok) {
          const j = parseJson(text);
          const id = j?.id || j?.task_id || j?.data?.id || j?.data?.task_id || (String(text || '').trim().match(/^[A-Za-z][A-Za-z0-9_-]{5,90}$/)?.[0]);
          if (!id) throw new ProviderError(`${label} : réponse de création sans identifiant de tâche (${scrub((text || '').slice(0, 160))}).`);
          return { id: String(id) };
        }
        const err = failure(res.status, text, 'création de la tâche');
        if (!err.retryable || attempt >= 5) throw err;
        lastErr = err;
        const wait = attempt * 5;
        ctx.update({ statusText: `${label} occupé (${res.status}) — nouvel essai dans ${wait} s (même clé d’idempotence)` });
        await sleep(wait * 1000, ctx.signal);
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        if (!(e instanceof ProviderError) || !e.retryable || attempt >= 5) throw e;
        lastErr = e;
        await sleep(attempt * 5000, ctx.signal);
      }
    }
    throw lastErr || new ProviderError(`${label} : création de tâche impossible.`);
  }

  async function resolveResultUrl(st, taskId, model, ctx) {
    const raw = st?.result_url || st?.direct_download_url;
    if (typeof raw === 'string' && raw.trim()) return new URL(raw, base() + '/').href;
    if (typeof st?.download_link_url === 'string' && st.download_link_url.trim()) {
      try {
        const { res, text } = await request('GET', '', { absolute: new URL(st.download_link_url, base() + '/').href, signal: ctx.signal, timeoutMs: 30000 });
        if (res.ok) { const j = parseJson(text); if (j?.url) return new URL(j.url, base() + '/').href; }
      } catch { /* fall back to content endpoint */ }
    }
    const content = model.caps?.zhi?.contentEndpoint;
    if (content && taskId) return base() + content.replace('{task_id}', encodeURIComponent(taskId));
    return null;
  }

  async function download(url, signal, maxBytes = 600 * 1024 * 1024) {
    let at = url;
    for (let hop = 0; hop < 6; hop++) {
      if (!isPublicHttpsUrl(at)) throw new ProviderError(`${label} : adresse de résultat refusée (https public uniquement).`);
      const headers = hostOf(at) === apiHost() ? { Authorization: `Bearer ${key()}` } : {};
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), 180000);
      const onAbort = () => ctrl.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await fetch(at, { headers, signal: ctrl.signal, redirect: 'manual' });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          at = new URL(res.headers.get('location'), at).href;
          res.body?.cancel().catch(() => {});
          continue;
        }
        if (!res.ok) {
          res.body?.cancel().catch(() => {});
          throw new ProviderError(`${label} : téléchargement du résultat HTTP ${res.status}`, { status: res.status, retryable: res.status >= 500 || res.status === 429 });
        }
        const len = Number(res.headers.get('content-length') || 0);
        if (len && len > maxBytes) throw new ProviderError(`${label} : résultat trop volumineux.`);
        const chunks = []; let total = 0;
        for await (const c of res.body) {
          total += c.length;
          if (total > maxBytes) throw new ProviderError(`${label} : résultat trop volumineux.`);
          chunks.push(Buffer.from(c));
        }
        return Buffer.concat(chunks);
      } catch (e) {
        if (e instanceof ProviderError) throw e;
        if (signal?.aborted) throw e;
        throw new ProviderError(`${label} : téléchargement du résultat impossible (${scrub(e.message || e)})`, { retryable: true });
      } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
    }
    throw new ProviderError(`${label} : trop de redirections pour télécharger le résultat.`);
  }

  async function downloadWithRetries(url, signal) {
    for (let i = 1; ; i++) {
      try { return await download(url, signal); } catch (e) {
        if (signal?.aborted || (e instanceof ProviderError && !e.retryable) || i >= 4) throw e;
        await sleep(i * 5000, signal);
      }
    }
  }

  async function waitTask(job, ctx, model, taskId, kind) {
    const t0 = Date.now();
    const maxMs = kind === 'video' ? 2 * 3600e3 : 30 * 60e3;
    let errors = 0;
    for (let i = 0; ; i++) {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      let st = null;
      try {
        const { res, text } = await request('GET', `/v1/generations/${encodeURIComponent(taskId)}`, { signal: ctx.signal, timeoutMs: 30000 });
        if (res.status === 404) throw new ProviderError(`${label} : tâche ${taskId} introuvable.`, { status: 404 });
        if (!res.ok) throw failure(res.status, text, 'suivi de la tâche');
        st = parseJson(text);
        if (!st) throw new ProviderError(`${label} : réponse de suivi illisible.`);
        errors = 0;
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        if (e instanceof ProviderError && e.status && e.status < 500 && e.status !== 429) throw e;
        errors++;
        if (errors >= 20) throw new ProviderError(`${label} : suivi impossible (${scrub(e.message || e)}). La tâche ${taskId} continue peut-être : clique « Vérifier » plus tard.`);
      }
      if (st) {
        const status = String(st.status || '').toLowerCase();
        if (status === 'succeeded') {
          const url = await resolveResultUrl(st, taskId, model, ctx);
          if (!url) {
            const delivery = st.delivery_status ? ` (${st.delivery_status})` : '';
            if (i < 600) { ctx.update({ statusText: `${label} : résultat en préparation${delivery}…`, progress: 95 }); await sleep(5000, ctx.signal); continue; }
            throw new ProviderError(`${label} : tâche terminée mais résultat indisponible (${taskId}).`);
          }
          ctx.update({ statusText: `${label} : téléchargement du résultat…`, progress: 97 });
          let buf;
          try { buf = await downloadWithRetries(url, ctx.signal); }
          catch (e) { throw new ProviderError(`${label} : la génération a réussi (tâche ${taskId}) mais le téléchargement a échoué : ${scrub(e.message || e)}. Clique « Vérifier » plus tard pour la récupérer sans repayer.`); }
          return buf;
        }
        if (status === 'failed' || status === 'canceled') {
          const reasonRaw = st.error;
          const reason = reasonRaw ? (typeof reasonRaw === 'string' ? reasonRaw : reasonRaw.message || JSON.stringify(reasonRaw)) : status;
          throw new ProviderError(`${label} : génération ${status === 'canceled' ? 'annulée' : 'échouée'} : ${scrub(reason)}${st.refunded ? ' (points remboursés)' : ''}`);
        }
        const labelStatus = { created: 'en préparation', queued: 'en file', processing: 'en cours', review: 'en vérification' }[status] || status || 'en cours';
        const mins = Math.max(0, Math.floor((Date.now() - t0) / 60000));
        const progress = Number(st.progress);
        ctx.update({ statusText: `${label} : ${labelStatus}${st.processing_stage === 'editing' ? ' — édition des images' : ''}${mins ? ` (${mins} min)` : ''}`, ...(Number.isFinite(progress) ? { progress: Math.max(1, Math.min(99, progress)) } : {}) });
      }
      if (Date.now() - t0 > maxMs) throw new ProviderError(`${label} : tâche ${taskId} toujours en cours après ${Math.round(maxMs / 60000)} min. Clique « Vérifier » plus tard.`);
      const waitMs = i < 5 ? 4000 : i < 20 ? 8000 : 15000;
      await sleep(waitMs, ctx.signal);
    }
  }

  async function runTask(job, ctx, model, body, kind) {
    let taskId = job.remoteId || null;
    if (!taskId) {
      const created = await createTask(job, ctx, body, model.caps?.zhi?.createEndpoint || '/v1/generations');
      taskId = created.id;
      ctx.update({ remoteId: taskId, statusText: `Envoyée — en file chez ${label}`, progress: 1 }, { persist: true });
    } else {
      ctx.update({ statusText: `Reprise du suivi ${label}…` });
    }
    return waitTask(job, ctx, model, taskId, kind);
  }

  async function image(job, ctx) {
    const model = ctx.model; const caps = model.caps || {};
    const params = job.params || {};
    const refIds = [];
    for (const r of ctx.refs || []) {
      if (r.kind !== 'image') continue;
      const filename = `${r.name || r.id || 'ref'}.${r.ext || 'png'}`;
      refIds.push(await uploadFile(r.buf, r.mime, filename, ctx.signal));
    }
    const size = (caps.resolutions || []).includes(params.resolution) ? params.resolution : (caps.zhi?.defaultSize || (caps.resolutions || [])[0] || '1K');
    const ratio = (caps.ratios || []).includes(params.ratio) ? params.ratio : (caps.zhi?.defaultRatio || (caps.ratios || [])[0] || '1:1');
    const body = { model: job.model, prompt: job.prompt, size, aspect_ratio: ratio };
    if (refIds.length) body.reference_images = refIds;
    ctx.update({ statusText: `${label} : préparation…`, progress: 1 });
    const buf = await runTask(job, ctx, model, body, 'image');
    return [buf];
  }

  async function video(job, ctx) {
    const model = ctx.model; const caps = model.caps || {};
    const params = job.params || {};
    const refs = { reference_images: [], reference_videos: [], reference_audios: [] };
    for (const it of ctx.items || []) {
      const a = getAsset(it.assetId); const src = assetPath(a);
      let p;
      if (it.kind === 'image') p = await referenceBytes(a, src, ctx.signal);
      else if (it.kind === 'video') p = await referenceVideo(a, src, ctx.signal);
      else if (it.kind === 'audio') p = await referenceAudio(a, src, ctx.signal);
      else continue;
      const mime = p.mime || MIME_BY_EXT[p.ext] || '';
      const fid = await uploadFile(p.buf, mime, `${a.id}.${p.ext || Object.keys(MIME_BY_EXT).find((k) => MIME_BY_EXT[k] === mime) || 'bin'}`, ctx.signal);
      if (it.kind === 'image') refs.reference_images.push(fid);
      else if (it.kind === 'video') refs.reference_videos.push(fid);
      else refs.reference_audios.push(fid);
      ctx.update({ statusText: `${label} : référence ${refs.reference_images.length + refs.reference_videos.length + refs.reference_audios.length} envoyée…` });
    }
    const resolution = (caps.resolutions || []).includes(params.resolution) ? params.resolution : (caps.zhi?.defaultResolution || (caps.resolutions || [])[0] || '720p');
    const durations = caps.zhi?.durationsByRes?.[resolution] || caps.zhi?.durationsByRes?.[caps.zhi?.defaultResolution] || [];
    let duration = Number(params.seconds) || caps.seconds?.def || durations[0] || 5;
    if (durations.length && !durations.includes(duration)) duration = durations.includes(caps.zhi?.defaultDuration) ? caps.zhi.defaultDuration : durations[0];
    const ratio = (caps.ratios || []).includes(params.ratio) ? params.ratio : (caps.zhi?.defaultRatio || (caps.ratios || [])[0] || '16:9');
    const body = { model: job.model, prompt: job.finalPrompt || job.prompt, resolution, duration, aspect_ratio: ratio };
    for (const k of ['reference_images', 'reference_videos', 'reference_audios']) if (refs[k].length) body[k] = refs[k];
    ctx.update({ statusText: `${label} : préparation…`, progress: 1 });
    const buf = await runTask(job, ctx, model, body, 'video');
    return [buf];
  }

  async function test() {
    const c = await catalog();
    if (!c.ok) return { ok: false, message: c.error };
    const b = await balance();
    const n = (k) => c.models.filter((m) => !m.disabled && m.kind === k).length;
    return { ok: true, message: `${n('image')} modèles image · ${n('video')} vidéo${b ? ` · solde ${b.amount} pts` : ''}` };
  }

  return { name, label, type, catalog, image, video, test, balance };
}
