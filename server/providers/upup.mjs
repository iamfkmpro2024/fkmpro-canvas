// UpUp / Up8.me — Open API v1 (https://up8.me/docs, OpenAPI: /openapi/upwow-openapi-v1.yaml).
// Base https://api.up8.me/v1, Bearer workspace key (server env UPWOW_API_KEY or UPWOW_KEY).
// Models: GET /models (id mdl_…, kind IMAGE/VIDEO/TEXT, billing points, parameter constraints).
// Generation: POST /generations (Idempotency-Key) -> poll GET /generations/{id} -> outputs[].url.
// Reference files: POST /files (multipart "file") -> file_… ids in references:[{fileId}].
// Balance: GET /account -> balancePoints. Outputs are kept 24 h; signed URLs last 300 s, with a
// /files/{fileId}/content redirect as fallback.
import { getSettings, resolveKey } from '../settings.mjs';
import { ProviderError, scrub, sleep, isPublicHttpsUrl } from '../util.mjs';
import { getAsset, assetPath } from '../store.mjs';
import { referenceBytes, referenceVideo, referenceAudio } from '../media.mjs';

const ENV_NAMES = ['VIDEOWISE_UPWOW_API_KEY', 'UPWOW_API_KEY', 'UPWOW_KEY'];
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac', ogg: 'audio/ogg' };
const KIND = { IMAGE: 'image', VIDEO: 'video', TEXT: 'text' };
const parseJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ''; } };
const round3 = (n) => Math.round(n * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ------------------------------------------------------------------ constraints -> app caps
function valuesOf(c) {
  if (Array.isArray(c)) return c;
  if (!c || typeof c !== 'object') return null;
  for (const k of ['enum', 'options', 'values', 'list', 'choices']) if (Array.isArray(c[k])) return c[k];
  return null;
}
function numOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const k of ['max', 'maxItems', 'maxCount', 'limit', 'count', 'maximum', 'value']) {
      if (typeof v[k] === 'number' && Number.isFinite(v[k])) return v[k];
    }
  }
  return null;
}
function parseDurationConstraint(c) {
  if (c == null) return null;
  const arr = valuesOf(c)?.map(Number).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  const obj = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  const defRaw = Number(obj.default ?? obj.initial ?? obj.value ?? NaN);
  if (arr?.length) {
    const uniq = [...new Set(arr)];
    const contig = uniq.every((v, i) => i === 0 || v === uniq[i - 1] + 1);
    if (uniq.length <= 8 || !contig) return { options: uniq, def: uniq.includes(defRaw) ? defRaw : (uniq.includes(5) ? 5 : uniq[0]) };
    return { min: uniq[0], max: uniq[uniq.length - 1], step: 1, def: (defRaw >= uniq[0] && defRaw <= uniq[uniq.length - 1]) ? defRaw : (uniq.includes(5) ? 5 : uniq[0]) };
  }
  let min = Number(obj.min ?? obj.minimum);
  let max = Number(obj.max ?? obj.maximum);
  if (Number.isFinite(min) || Number.isFinite(max)) {
    if (!Number.isFinite(min)) min = 1;
    if (!Number.isFinite(max)) max = Math.max(min, 30);
    min = Math.max(1, Math.round(min)); max = Math.round(max);
    if (max < min) return null;
    const step = Math.max(1, Math.round(Number(obj.step) || 1));
    const count = Math.floor((max - min) / step) + 1;
    const def = Number.isFinite(defRaw) && defRaw >= min && defRaw <= max ? defRaw : clamp(5, min, max);
    if (count <= 8) return { options: Array.from({ length: count }, (_, i) => min + i * step), def: (Number.isFinite(defRaw) && defRaw >= min && defRaw <= max) ? defRaw : (Array.from({ length: count }, (_, i) => min + i * step).includes(5) ? 5 : min) };
    return { min, max, step, def };
  }
  if (Number.isFinite(defRaw) && defRaw > 0) return { options: [defRaw], def: defRaw };
  if (c === true) return { min: 1, max: 30, step: 1, def: 5 };
  return null;
}
function parseReferenceLimits(rc, kind) {
  const out = { image: 0, video: 0, audio: 0, total: 0 };
  if (rc == null || rc === false) return out;
  if (rc === true) {
    if (kind === 'image') return { image: 10, video: 0, audio: 0, total: 10 };
    return { image: 10, video: 3, audio: 3, total: 16 };
  }
  if (typeof rc === 'number') { const n = clamp(Math.round(rc), 0, 50); return { image: n, video: 0, audio: 0, total: n }; }
  if (Array.isArray(rc)) {
    const txt = rc.map(String).join(' ').toLowerCase();
    const image = /image|img|图片/.test(txt) ? 10 : 0;
    const video = kind === 'video' && /video|视频/.test(txt) ? 3 : 0;
    const audio = /audio|音频|voice/.test(txt) ? 3 : 0;
    const nums = rc.map(Number).filter((n) => Number.isFinite(n));
    if (!image && !video && !audio && nums.length) return { image: clamp(Math.max(...nums), 0, 50), video: 0, audio: 0, total: clamp(Math.max(...nums), 0, 50) };
    return { image, video, audio, total: clamp(image + video + audio, 0, 50) };
  }
  if (typeof rc === 'object') {
    const find = (re) => { for (const [k, v] of Object.entries(rc)) if (re.test(k)) { const n = numOf(v); if (n != null) return n; if (v === true) return -1; } return null; };
    const img = find(/^(image|images|imageIds?|image_ids?|referenceImages?|reference_images?|maxImages?|max_images?|imageCount|image_count|maxImageCount)$/i);
    const vid = find(/^(video|videos|videoIds?|video_ids?|referenceVideos?|reference_videos?|maxVideos?|max_videos?|videoCount|video_count|maxVideoCount)$/i);
    const aud = find(/^(audio|audios|audioIds?|audio_ids?|referenceAudios?|reference_audios?|maxAudios?|max_audios?|audioCount|audio_count|maxAudioCount)$/i);
    const tot = find(/^(max|total|maxTotal|totalMax|maxCount|max_count|limit|count|maxItems|max_items|maxReferences?|max_references?)$/i);
    const conv = (n) => (n == null ? 0 : n === -1 ? 10 : clamp(Math.round(n), 0, 50));
    out.image = conv(img); out.video = kind === 'video' ? conv(vid) : 0; out.audio = kind === 'video' ? conv(aud) : 0;
    if (tot != null && tot >= 0) out.total = clamp(Math.round(tot), 0, 50);
    if (out.image || out.video || out.audio) { out.total = Math.max(out.total, clamp(out.image + out.video + out.audio, 0, 50)); return out; }
    if (tot != null && tot > 0) { out.image = kind === 'image' ? clamp(Math.round(tot), 0, 50) : 0; if (kind === 'video') out.image = clamp(Math.round(tot), 0, 50); out.total = clamp(Math.round(tot), 0, 50); return out; }
    // Unknown non-empty reference constraint: conservative reference images so edits stay usable.
    if (Object.keys(rc).length) {
      const imgMax = kind === 'image' ? 4 : 4;
      return { image: imgMax, video: kind === 'video' ? 1 : 0, audio: 0, total: imgMax + (kind === 'video' ? 1 : 0) };
    }
  }
  return out;
}

export function parseUpupModel(m) {
  if (!m || typeof m !== 'object' || !m.id) return null;
  if (m.available === false) return null;
  if (m.status && !['active', 'available', 'enabled'].includes(String(m.status).toLowerCase())) return null;
  const kind = KIND[String(m.kind || '').toUpperCase()];
  if (!kind) return null; // audio models are not exposed as generator nodes in Videowise
  const b = m.billing && typeof m.billing === 'object' ? m.billing : {};
  const points = Number(b.points);
  if (!Number.isFinite(points) || points < 0) return null;
  const unit = String(b.unit || 'REQUEST').toUpperCase();
  const perSecond = unit === 'SECOND';
  const constraints = m.constraints && typeof m.constraints === 'object' ? m.constraints : {};
  const label = String(m.displayName || m.name || m.id).trim().slice(0, 100);
  const price = { amount: round3(points), per: kind !== 'text' && perSecond ? 'second' : 'call', unit: 'pts' };

  if (kind === 'text') {
    return {
      kind: 'text', model: String(m.id), label, price,
      description: `UpUp — ${points} pts/appel · génération de texte.`,
      caps: { family: 'upup', engine: 'upup', vision: false, upup: {} },
    };
  }

  // Aspect ratio
  let ratioEntry = null; let ratioValues = null;
  for (const [k, v] of Object.entries(constraints)) if (/^(aspectRatio|aspect_ratio|ratio|ratios)$/i.test(k)) { ratioEntry = k; ratioValues = valuesOf(v); break; }
  let ratios = [kind === 'video' ? '16:9' : '1:1'];
  let ratioKey = null;
  if (ratioEntry && ratioValues?.length) {
    const vals = [...new Set(ratioValues.map((x) => String(x)).filter(Boolean))];
    if (vals.length) {
      const pref = kind === 'video' ? '16:9' : '1:1';
      const def = vals.includes(pref) ? pref : vals[0];
      ratios = [def, ...vals.filter((x) => x !== def)];
      ratioKey = ratioEntry;
    }
  } else if (ratioEntry) {
    ratios = kind === 'video' ? ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] : ['1:1', '16:9', '9:16', '4:3', '3:4'];
    ratioKey = ratioEntry;
  }

  // Resolution
  let resEntry = null; let resValues = null;
  for (const [k, v] of Object.entries(constraints)) if (/^(resolution|resolutions|outputResolution|output_resolution)$/i.test(k)) { resEntry = k; resValues = valuesOf(v); break; }
  let resolutions = kind === 'video' ? ['720p'] : ['1K'];
  let resolutionKey = null;
  if (resEntry && resValues?.length) {
    const vals = [...new Set(resValues.map((x) => String(x)).filter(Boolean))];
    if (vals.length) { resolutions = vals; resolutionKey = resEntry; }
  } else if (resEntry) {
    resolutions = kind === 'video' ? ['720p', '1080p'] : ['1K', '2K'];
    resolutionKey = resEntry;
  }

  // Duration (video)
  let durationKey = null; let seconds = { options: [5], def: 5 };
  if (kind === 'video') {
    for (const [k, v] of Object.entries(constraints)) {
      if (/^(durationSeconds|duration_seconds|duration|seconds)$/i.test(k)) {
        const parsed = parseDurationConstraint(v);
        if (parsed) { seconds = parsed; durationKey = k; }
        break;
      }
    }
  }

  // Image count
  let countKey = null; let counts = [1];
  if (kind === 'image') {
    for (const [k, v] of Object.entries(constraints)) {
      if (/^(count|counts|n|numImages|num_images|imageCount|image_count)$/i.test(k)) {
        const vals = valuesOf(v)?.map(Number).filter((n) => Number.isFinite(n) && n >= 1);
        if (vals?.length) { counts = [...new Set(vals)].sort((a, b) => a - b); countKey = k; break; }
      }
    }
  }

  // References (generic array of {fileId})
  let refCon = null;
  for (const [k, v] of Object.entries(constraints)) if (/^(references?|referenceMaterials?|reference_materials?)$/i.test(k)) { refCon = v; break; }
  const rl = parseReferenceLimits(refCon, kind);
  const anyRefs = rl.image + rl.video + rl.audio > 0;
  const total = Math.max(rl.total || 0, rl.image + rl.video + rl.audio, 0);
  const refs = {
    image: { max: rl.image, mode: 'reference' }, video: { max: rl.video }, audio: { max: rl.audio },
    total: Math.min(50, total),
    firstFrame: rl.image > 0 ? 'prompt' : 'none', lastFrame: rl.image > 0 ? 'prompt' : 'none',
    transport: 'upup-file', noDuplicates: true,
  };
  const billing = { per: perSecond ? 'second' : 'call', ...(kind === 'video' && rl.video > 0 ? { refVideoExtra: true } : {}) };

  const caps = {
    family: 'upup', engine: 'upup',
    ...(kind === 'video' ? { ratios, resolutions, seconds, refs, maxRefs: rl.image, billing } : { ratios, resolutions, counts, maxRefs: rl.image, refs }),
    upup: { ratioKey, resolutionKey, durationKey, countKey },
  };

  const parts = [];
  parts.push(`${points} pts/${perSecond ? 's' : (kind === 'image' ? 'image' : 'clip')} (${unit})`);
  if (kind === 'video') parts.push(seconds.options ? `${seconds.options.join('/')} s` : `${seconds.min}–${seconds.max} s`);
  if (resolutions.length) parts.push(resolutions.join('/'));
  if (ratios.length) parts.push(ratios.slice(0, 6).join(' '));
  if (anyRefs) {
    const rb = [];
    if (rl.image) rb.push(`${rl.image} image${rl.image > 1 ? 's' : ''}`);
    if (rl.video) rb.push(`${rl.video} vidéo${rl.video > 1 ? 's' : ''}`);
    if (rl.audio) rb.push(`${rl.audio} audio${rl.audio > 1 ? 's' : ''}`);
    parts.push(`réf. ${rb.join(' / ')}`);
  } else parts.push('sans référence');
  const description = `UpUp — ${parts.join(' · ')}.`;

  return {
    kind, model: String(m.id), label, description, price, caps,
  };
}

// ------------------------------------------------------------------ provider instance
export function createUpupProvider(getConf, { name = 'upup', label = 'UpUp', type = 'upup', env = ENV_NAMES, defaultBase = 'https://api.up8.me/v1' } = {}) {
  const conf = () => getConf() || {};
  const apiRoot = () => {
    let b = String(conf().baseUrl || defaultBase).trim().replace(/\/+$/, '');
    if (!/\/v1$/i.test(b)) b += '/v1';
    return b;
  };
  const apiHost = () => hostOf(apiRoot());
  const envNames = Array.isArray(env) ? env : env ? [env] : ENV_NAMES;

  function key() {
    const c = resolveKey(conf().key, envNames);
    if (!c?.key) throw new ProviderError(`Clé ${label} introuvable — définis ${envNames[0]} (ou ${envNames.slice(1).join(', ') || 'UPWOW_KEY'}) côté serveur, ou renseigne-la dans Paramètres.`);
    return c.key;
  }
  async function request(method, path, { json, form, headers = {}, signal, timeoutMs = 60000, absolute = null } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), timeoutMs);
    const onAbort = () => ctrl.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const target = absolute || (apiRoot() + path);
    const sendAuth = hostOf(target) === apiHost();
    const auth = sendAuth ? { Authorization: `Bearer ${key()}` } : {}; // missing key must surface as-is, not as a network error
    try {
      const res = await fetch(target, {
        method,
        headers: { ...auth, ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: json !== undefined ? JSON.stringify(json) : form !== undefined ? form : undefined,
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
    const code = typeof e === 'object' && e?.code ? String(e.code) : '';
    const rawMsg = typeof e === 'string' ? e : e?.message || j?.message || text || `erreur ${status}`;
    const msg = scrub(String(rawMsg).slice(0, 400));
    const prefix = what ? `${label} (${what})` : label;
    const suffix = code ? ` [${code}]` : '';
    let err;
    if (status === 401) err = new ProviderError(`${prefix} : clé API refusée (${msg}${suffix})`, { status });
    else if (status === 402) err = new ProviderError(`${prefix} : points insuffisants ou plafond mensuel atteint (${msg}${suffix})`, { status });
    else if (status === 403) err = new ProviderError(`${prefix} : accès refusé (IP ou modèle hors du périmètre de la clé) (${msg}${suffix})`, { status });
    else if (status === 404) err = new ProviderError(`${prefix} : introuvable (${msg}${suffix})`, { status });
    else if (status === 409) err = new ProviderError(`${prefix} : conflit (${msg}${suffix})`, { status });
    else if (status === 410) err = new ProviderError(`${prefix} : fichier expiré après 24 h (${msg}${suffix})`, { status });
    else if (status === 422) err = new ProviderError(`${prefix} : paramètres refusés (${msg}${suffix})`, { status });
    else if (status === 429) err = new ProviderError(`${prefix} : limite de requêtes atteinte (${msg}${suffix})`, { status, retryable: true });
    else err = new ProviderError(`${prefix} ${status} : ${msg}${suffix}`, { status, retryable: status >= 500 });
    err.code = code || undefined;
    return err;
  }

  async function catalog() {
    try {
      const { res, text } = await request('GET', '/models', { timeoutMs: 25000 });
      if (!res.ok) return { ok: false, error: failure(res.status, text, 'catalogue').message, models: [] };
      const j = parseJson(text);
      const items = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : Array.isArray(j?.data?.items) ? j.data.items : [];
      const models = [];
      for (const m of items) { const p = parseUpupModel(m); if (p) models.push(p); }
      return models.length ? { ok: true, models } : { ok: false, error: `${label} : aucun modèle image, vidéo ou texte disponible pour cette clé`, models: [] };
    } catch (e) {
      return { ok: false, error: scrub(e.message || String(e)), models: [] };
    }
  }

  async function balance() {
    try {
      const { res, text } = await request('GET', '/account', { timeoutMs: 20000 });
      if (!res.ok) return null;
      const j = parseJson(text); const a = j?.data ?? j ?? {};
      const pts = Number(a.balancePoints ?? a.balance_points ?? a.points);
      if (!Number.isFinite(pts)) return null;
      return { amount: Math.round(pts * 100) / 100, unit: 'pts' };
    } catch { return null; }
  }

  async function test() {
    try {
      const { res, text } = await request('GET', '/models', { timeoutMs: 20000 });
      if (!res.ok) return { ok: false, message: failure(res.status, text, 'test').message };
      const j = parseJson(text);
      const items = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : Array.isArray(j?.data?.items) ? j.data.items : [];
      const parsed = items.map(parseUpupModel).filter(Boolean);
      const counts = { image: 0, video: 0, text: 0 };
      for (const p of parsed) counts[p.kind]++;
      const b = await balance();
      const bits = [];
      if (counts.image) bits.push(`${counts.image} image${counts.image > 1 ? 's' : ''}`);
      if (counts.video) bits.push(`${counts.video} vidéo${counts.video > 1 ? 's' : ''}`);
      if (counts.text) bits.push(`${counts.text} texte${counts.text > 1 ? 's' : ''}`);
      return { ok: true, message: `${bits.join(' · ') || '0 modèle'}${b ? ` · solde ${String(b.amount).replace('.', ',')} pts` : ''}` };
    } catch (e) { return { ok: false, message: scrub(e.message || String(e)) }; }
  }

  async function uploadFile(buf, mime, filename, signal) {
    if (!buf?.length) throw new ProviderError(`${label} : fichier de référence vide.`);
    const form = new FormData();
    form.append('file', new Blob([buf], { type: mime || 'application/octet-stream' }), String(filename || 'reference').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 180));
    const { res, text } = await request('POST', '/files', { form, signal, timeoutMs: 180000 });
    if (!res.ok) throw failure(res.status, text, 'envoi de référence');
    const j = parseJson(text); const d = j?.data ?? j ?? {};
    const id = d.fileId || d.id;
    if (!id || !/^file_[A-Za-z0-9_-]{3,}$/.test(String(id))) throw new ProviderError(`${label} : réponse d’envoi sans identifiant de fichier valide.`);
    return String(id);
  }

  async function uploadRefs(refs, ctx, prefix = 'référence') {
    const out = []; let n = 0;
    for (const r of refs) {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      n++;
      ctx.update?.({ statusText: `${label} : envoi de la ${prefix} ${n}/${refs.length}…` });
      const fileId = await uploadFile(r.buf, r.mime, r.filename, ctx.signal);
      out.push({ fileId });
    }
    return out;
  }

  function buildParameters(model, params = {}) {
    const caps = model?.caps || {}; const keys = caps.upup || {}; const p = {};
    if (keys.resolutionKey) {
      const allowed = caps.resolutions || [];
      p[keys.resolutionKey] = allowed.includes(params.resolution) ? params.resolution : allowed[0];
    }
    if (keys.ratioKey) {
      const allowed = caps.ratios || [];
      p[keys.ratioKey] = allowed.includes(params.ratio) ? params.ratio : allowed[0];
    }
    if (keys.durationKey) {
      const sec = caps.seconds || { def: 5 };
      let v = Number(params.seconds) || sec.def;
      if (sec.options) v = sec.options.includes(v) ? v : sec.def;
      else v = clamp(Math.round(v), sec.min ?? 1, sec.max ?? 60);
      p[keys.durationKey] = v;
    }
    if (keys.countKey) {
      const allowed = caps.counts || [1];
      const v = Number(params.count) || 1;
      p[keys.countKey] = allowed.includes(v) ? v : allowed[0];
    }
    return p;
  }
  function localizePrompt(text) {
    return String(text || '')
      .replace(/@Image(\d+)/gi, '@图片$1')
      .replace(/@Video(\d+)/gi, '@视频$1')
      .replace(/@Audio(\d+)/gi, '@音频$1')
      .replace(/\[Image\s*(\d+)\]/gi, '@图片$1')
      .replace(/\[Vid[ée]o\s*(\d+)\]/gi, '@视频$1')
      .replace(/\[Audio\s*(\d+)\]/gi, '@音频$1');
  }

  async function createTask(job, ctx, body) {
    const idem = String(job.idem || job.id || '').slice(0, 200);
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      let res; let text; let retryAfter = 0;
      try {
        ({ res, text } = await request('POST', '/generations', { json: body, headers: { 'Idempotency-Key': idem }, signal: ctx.signal, timeoutMs: 60000 }));
        retryAfter = Number(res.headers.get('retry-after')) || 0;
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        if (attempt >= 4) throw new ProviderError(`${label} : soumission incertaine (${scrub(e.message || e)}). Ne relance pas une nouvelle génération : la clé d’idempotence est conservée pour réconcilier l’opération.`, { ambiguous: true });
        await sleep(attempt * 5000, ctx.signal);
        continue;
      }
      if (res.ok) {
        const j = parseJson(text); const d = j?.data ?? j ?? {};
        const id = d.id || d.generationId;
        if (!id) throw new ProviderError(`${label} : réponse de création sans identifiant de génération.`);
        return { id: String(id), data: d };
      }
      const err = failure(res.status, text, 'création de la tâche');
      if (!(err.status === 429 || err.status >= 500) || attempt >= 4) throw err;
      const waitMs = Math.min(30000, Math.max(3000, (retryAfter || attempt * 5) * 1000));
      ctx.update?.({ statusText: `${label} occupé (${res.status}) — nouvel essai dans ${Math.round(waitMs / 1000)} s` });
      await sleep(waitMs, ctx.signal);
    }
    throw new ProviderError(`${label} : création de tâche impossible.`);
  }

  async function downloadDirect(url, signal, maxBytes = 600 * 1024 * 1024) {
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

  async function downloadOutput(output, signal) {
    const fileId = output.fileId || output.file_id;
    let lastErr = null;
    const urls = [];
    if (typeof output.url === 'string' && isPublicHttpsUrl(output.url)) urls.push(output.url);
    if (urls.length) {
      try { return await downloadDirect(urls[0], signal); }
      catch (e) { lastErr = e; if (signal?.aborted) throw e; }
    }
    if (fileId) {
      // Fresh signed URL: GET /files/{fileId}/content -> 302 -> CDN (auth only on the API host).
      const ctrlUrl = apiRoot() + `/files/${encodeURIComponent(fileId)}/content`;
      try { return await downloadDirect(ctrlUrl, signal); }
      catch (e) { if (signal?.aborted) throw e; lastErr = e; }
    }
    throw lastErr || new ProviderError(`${label} : sortie de génération sans URL téléchargeable.`);
  }

  async function downloadWithRetries(output, signal) {
    for (let i = 1; ; i++) {
      try { return await downloadOutput(output, signal); } catch (e) {
        if (signal?.aborted || (e instanceof ProviderError && !e.retryable) || i >= 4) throw e;
        await sleep(i * 5000, signal);
      }
    }
  }

  async function waitTask(job, ctx, kind, taskId) {
    const t0 = Date.now();
    const maxMs = kind === 'video' ? 2 * 3600e3 : 30 * 60e3;
    let errors = 0;
    for (let i = 0; ; i++) {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      let st = null; let retryAfter = 0;
      try {
        const { res, text } = await request('GET', `/generations/${encodeURIComponent(taskId)}`, { signal: ctx.signal, timeoutMs: 30000 });
        retryAfter = Number(res.headers.get('retry-after')) || 0;
        if (res.status === 404) throw new ProviderError(`${label} : génération ${taskId} introuvable.`, { status: 404 });
        if (!res.ok) throw failure(res.status, text, 'suivi de la génération');
        const j = parseJson(text); st = j?.data ?? j;
        if (!st) throw new ProviderError(`${label} : réponse de suivi illisible.`);
        errors = 0;
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        if (e instanceof ProviderError && e.status && e.status < 500 && e.status !== 429) throw e;
        errors++;
        if (errors >= 20) throw new ProviderError(`${label} : suivi impossible (${scrub(e.message || e)}). La génération ${taskId} continue peut-être : clique « Vérifier » plus tard.`);
      }
      if (st) {
        const status = String(st.status || '').toLowerCase();
        if (status === 'succeeded') {
          if (st.outputsExpired) throw new ProviderError(`${label} : la génération ${taskId} a réussi mais ses fichiers ont expiré (conservation 24 h).`);
          const outputs = Array.isArray(st.outputs) ? st.outputs : [];
          if (kind === 'text') {
            const txt = outputs.filter((o) => o?.type === 'text' && typeof o.text === 'string').map((o) => o.text).join('\n').trim();
            if (!txt) throw new ProviderError(`${label} : génération texte terminée sans texte de sortie.`);
            return { text: txt, raw: st };
          }
          const files = outputs.filter((o) => o && (o.type === 'file' || o.url || o.fileId));
          if (!files.length) throw new ProviderError(`${label} : génération terminée sans fichier de sortie.`);
          ctx.update?.({ statusText: `${label} : téléchargement du résultat…`, progress: 97 });
          const bufs = [];
          for (const o of files) {
            try { bufs.push(await downloadWithRetries(o, ctx.signal)); }
            catch (e) {
              if (!bufs.length) throw new ProviderError(`${label} : la génération a réussi (tâche ${taskId}) mais le téléchargement a échoué : ${scrub(e.message || e)}. Clique « Vérifier » plus tard pour la récupérer sans repayer.`);
            }
          }
          return { bufs, raw: st };
        }
        if (status === 'failed' || status === 'cancelled') {
          const raw = st.error;
          const reason = raw ? (typeof raw === 'string' ? raw : `${raw.message || raw.code || JSON.stringify(raw)}${raw.code && raw.message ? ` [${raw.code}]` : ''}`) : status;
          throw new ProviderError(`${label} : génération ${status === 'cancelled' ? 'annulée' : 'échouée'} — ${scrub(reason)} (points prélevés remboursés).`);
        }
        const labelStatus = { queued: 'en file', running: 'en cours' }[status] || status || 'en cours';
        const mins = Math.max(0, Math.floor((Date.now() - t0) / 60000));
        const prog = Number(st.progress);
        ctx.update?.({ statusText: `${label} : ${labelStatus}${Number.isFinite(prog) && prog > 0 ? ` (${Math.round(prog)} %)` : ''}${mins ? ` — ${mins} min` : ''}`, ...(Number.isFinite(prog) && prog > 0 && prog < 100 ? { progress: Math.max(2, Math.min(99, Math.round(prog))) } : {}) });
      }
      if (Date.now() - t0 > maxMs) throw new ProviderError(`${label} : génération ${taskId} toujours en cours après ${Math.round(maxMs / 60000)} min. Clique « Vérifier » plus tard.`);
      const waitMs = retryAfter > 0 ? Math.min(60000, Math.max(3000, retryAfter * 1000)) : (i < 4 ? 2500 : i < 15 ? 5000 : 10000);
      await sleep(waitMs, ctx.signal);
    }
  }

  async function runGeneration(job, ctx, kind, body) {
    let taskId = job.remoteId || null;
    let created = null;
    if (!taskId) {
      ctx.update?.({ statusText: `${label} : envoi de la tâche…`, progress: 1 });
      created = await createTask(job, ctx, body);
      taskId = created.id;
      ctx.update?.({ remoteId: taskId, statusText: `${label} : en file`, progress: 2 }, { persist: true });
    } else {
      ctx.update?.({ statusText: `Reprise du suivi ${label} (${taskId})…` });
    }
    return waitTask(job, ctx, kind, taskId);
  }

  async function image(job, ctx) {
    const model = ctx.model;
    const caps = model.caps || {};
    const params = job.params || {};
    const refs = [];
    const srcRefs = (ctx.refs || []).filter((r) => r?.kind === 'image' && r.buf);
    const uploaded = await uploadRefs(srcRefs.map((r) => ({ buf: r.buf, mime: r.mime || MIME_BY_EXT[String(r.ext || '').toLowerCase()] || 'image/png', filename: `${r.id || r.name || 'ref'}.${r.ext || 'png'}` })), ctx);
    void refs;
    const body = { model: job.model, kind: 'IMAGE', prompt: localizePrompt(job.prompt), parameters: buildParameters(model, params) };
    if (uploaded.length) body.references = uploaded;
    const out = await runGeneration(job, ctx, 'image', body);
    void caps;
    return out.bufs;
  }

  async function video(job, ctx) {
    const model = ctx.model;
    const params = job.params || {};
    const uploads = [];
    for (const it of ctx.items || []) {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      const a = getAsset(it.assetId); const src = assetPath(a);
      let p;
      if (it.kind === 'image') p = await referenceBytes(a, src, ctx.signal);
      else if (it.kind === 'video') p = await referenceVideo(a, src, ctx.signal);
      else if (it.kind === 'audio') p = await referenceAudio(a, src, ctx.signal);
      else continue;
      const ext = p.ext || (it.kind === 'image' ? 'png' : it.kind === 'video' ? 'mp4' : 'mp3');
      uploads.push({ buf: p.buf, mime: p.mime || MIME_BY_EXT[String(ext).toLowerCase()] || 'application/octet-stream', filename: `${a.id}.${ext}` });
    }
    const references = await uploadRefs(uploads, ctx);
    const body = { model: job.model, kind: 'VIDEO', prompt: localizePrompt(job.finalPrompt || job.prompt), parameters: buildParameters(model, params) };
    if (references.length) body.references = references;
    const out = await runGeneration(job, ctx, 'video', body);
    return out.bufs;
  }

  async function text(job, ctx) {
    const prompt = job.system ? `${job.system}\n\n${job.prompt}` : job.prompt;
    const body = { model: job.model, kind: 'TEXT', prompt: localizePrompt(prompt) };
    const out = await runGeneration(job, ctx, 'text', body);
    return out.text;
  }

  return { name, label, type, catalog, image, video, text, test, balance };
}
