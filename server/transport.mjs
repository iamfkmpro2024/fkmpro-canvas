// Media transport manager: how each reference file reaches a provider.
//  - 'guagu-asset' : Guagu's official upload (POST /video-generations/references) -> asset://id (preferred: the
//                    provider's own channel, nothing public). Cached 12 h per file (lifetime not documented).
//  - 'https-url'   : providers that only take HTTPS links (GoodAPI video). The file goes to the user's PRIVATE
//                    S3-compatible bucket under a random name; the provider gets a presigned link that expires
//                    (default 6 h), checked readable before sending, and the object is deleted after the job.
//  - 'data-url'    : base64 inside the request (models that take one start image).
// Images are sent as ≤ 2048 px copies, heavy videos as 720p H.264, other audio as MP3; originals never change.
import path from 'node:path';
import crypto from 'node:crypto';
import { storageConfig } from './settings.mjs';
import { currentWorkspace } from './workspace.mjs';
import { readJsonSafe, writeJsonAtomic, scrub, ProviderError } from './util.mjs';
import { referenceBytes, referenceVideo, referenceAudio, probeMedia } from './media.mjs';
import { assetPath, getAsset, patchAsset } from './store.mjs';
import * as s3 from './s3.mjs';

const FILE = () => path.join(currentWorkspace().root, 'transport.json');
const regs = new Map(); // workspace key -> registry
function load() {
  const key = currentWorkspace().key;
  let reg = regs.get(key);
  if (!reg) { const r = readJsonSafe(FILE(), {}); reg = { guagu: r.guagu && typeof r.guagu === 'object' ? r.guagu : {}, s3: Array.isArray(r.s3) ? r.s3 : [] }; regs.set(key, reg); }
  return reg;
}
function save() { const reg = load(); try { writeJsonAtomic(FILE(), reg); } catch (e) { console.warn('[transport] registre non écrit :', scrub(e.message)); } }

export const GUAGU_ASSET_TTL = 12 * 3600e3;
const label = (it) => `@${it.aliases?.[0] || it.tags?.[0] || `${it.kind}${it.index || ''}`}`;

// Bytes actually sent for one reference.
export async function referencePayload(asset, signal) {
  const src = assetPath(asset);
  if (asset.kind === 'image') return { ...(await referenceBytes(asset, src, signal)), kind: 'image' };
  if (asset.kind === 'video') return { ...(await referenceVideo(asset, src, signal)), kind: 'video' };
  if (asset.kind === 'audio') return { ...(await referenceAudio(asset, src, signal)), kind: 'audio' };
  throw new ProviderError('Type de fichier non pris en charge comme référence.');
}

// Duration (s) of a video / audio asset, measured once with ffprobe and kept in the asset index.
export async function ensureDuration(asset, signal) {
  if (!asset || asset.kind === 'image') return null;
  if (asset.duration) return asset.duration;
  const info = await probeMedia(assetPath(asset), signal);
  if (info?.duration) { patchAsset(asset.id, { duration: info.duration, ...(info.width ? { width: info.width, height: info.height } : {}) }); return info.duration; }
  return null;
}

// ------------------------------------------------------------- Guagu official upload
export async function toGuaguAssets(items, { upload, signal, onProgress } = {}) {
  const reg = load();
  const out = [];
  for (const it of items) {
    const a = getAsset(it.assetId);
    const key = `${a.id}:${a.bytes}`;
    const hit = reg.guagu[key];
    if (hit?.url && Date.now() - hit.at < GUAGU_ASSET_TTL) { out.push({ ...it, url: hit.url }); continue; }
    onProgress?.(`Envoi de ${label(it)} à Guagu (envoi officiel)…`);
    const p = await referencePayload(a, signal);
    const r = await upload({ buf: p.buf, mime: p.mime, name: `${a.id}.${p.ext}`, kind: it.kind }, signal);
    reg.guagu[key] = { url: r.url, at: Date.now(), bytes: p.buf.length };
    save();
    out.push({ ...it, url: r.url });
  }
  return out;
}
export function forgetGuaguAssets(assetIds) {
  const reg = load(); let n = 0;
  for (const k of Object.keys(reg.guagu)) if (assetIds.includes(k.split(':')[0])) { delete reg.guagu[k]; n++; }
  if (n) save();
}

// ------------------------------------------------------------- private bucket + signed links
export async function toSignedUrls(items, { jobId, signal, onProgress } = {}) {
  const cfg = storageConfig();
  if (!cfg) throw new ProviderError('Stockage privé non configuré : GoodAPI n’accepte les références que sous forme de liens HTTPS (Paramètres → Stockage des références), ou choisis le même moteur chez Guagu.');
  const reg = load();
  const out = [];
  const wsKey = currentWorkspace().key;
  const wsPrefix = wsKey === 'local' ? '' : `${wsKey}/`;
  for (const it of items) {
    const a = getAsset(it.assetId);
    const p = await referencePayload(a, signal);
    const key = `${cfg.prefix}${wsPrefix}${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${p.ext}`; // random name: nothing about the file leaks
    onProgress?.(`Envoi de ${label(it)} vers ton stockage privé…`);
    try { await s3.putObject(cfg, key, p.buf, p.mime, { signal }); } catch (e) { throw new ProviderError(`Stockage privé : envoi de ${label(it)} impossible (${scrub(e.message)}).`); }
    reg.s3.push({ key, at: Date.now(), jobId: jobId || null, bucket: cfg.bucket, endpoint: cfg.endpoint }); save();
    const url = s3.presign(cfg, { key, expires: cfg.expiresMinutes * 60 });
    const chk = await s3.checkUrl(url, { signal });
    if (!chk.ok) throw new ProviderError(`Le lien signé de ${label(it)} n’est pas lisible (${chk.status || scrub(chk.error || '')}) : vérifie le stockage (Paramètres → Tester le stockage).`);
    out.push({ ...it, url });
  }
  return out;
}
// Objects of a finished job are deleted (unless the user chose to keep them until the links expire).
export async function cleanupJob(jobId) {
  const reg = load();
  const mine = reg.s3.filter((e) => e.jobId === jobId);
  if (!mine.length) return 0;
  const cfg = storageConfig();
  if (!cfg || !cfg.deleteAfter) return 0;
  let n = 0;
  for (const e of mine) {
    try { await s3.deleteObject({ ...cfg, bucket: e.bucket || cfg.bucket, endpoint: e.endpoint || cfg.endpoint }, e.key); reg.s3 = reg.s3.filter((x) => x !== e); n++; } catch (err) { console.warn('[transport] suppression différée :', scrub(err.message)); }
  }
  save();
  return n;
}
// At start-up: forget stale Guagu handles, delete bucket objects older than 24 h (their links have expired).
export async function sweepTransport({ activeJobIds = [] } = {}) {
  const reg = load();
  for (const [k, v] of Object.entries(reg.guagu)) if (!v?.at || Date.now() - v.at > GUAGU_ASSET_TTL) delete reg.guagu[k];
  const cfg = storageConfig();
  const old = reg.s3.filter((e) => Date.now() - e.at > 24 * 3600e3 && !activeJobIds.includes(e.jobId));
  if (cfg) for (const e of old) {
    try { await s3.deleteObject({ ...cfg, bucket: e.bucket || cfg.bucket, endpoint: e.endpoint || cfg.endpoint }, e.key); reg.s3 = reg.s3.filter((x) => x !== e); } catch { /* retried next start */ }
  }
  save();
}
export function transportStats() { const reg = load(); return { guaguCached: Object.keys(reg.guagu).length, bucketObjects: reg.s3.length }; }

// Settings page « Tester le stockage »: put a 16-byte object, read it through a signed link, delete it. Free.
export async function testStorage() {
  const cfg = storageConfig();
  if (!cfg) return { ok: false, message: 'Stockage incomplet : active-le et renseigne le point d’accès, le compartiment et les deux clés.' };
  const wsKey = currentWorkspace().key;
  const key = `${cfg.prefix}${wsKey === 'local' ? '' : `${wsKey}/`}test/${crypto.randomUUID()}.bin`;
  const body = crypto.randomBytes(16);
  try {
    await s3.putObject(cfg, key, body, 'application/octet-stream');
    const url = s3.presign(cfg, { key, expires: 300 });
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
    const got = Buffer.from(await res.arrayBuffer());
    const anon = await fetch(url.split('?')[0], { signal: AbortSignal.timeout(30000) }).then((r) => r.status).catch(() => 0);
    await s3.deleteObject(cfg, key).catch(() => {});
    if (!res.ok || !got.equals(body)) return { ok: false, message: `Envoi réussi mais lecture par lien signé impossible (${res.status}).` };
    const privateOk = anon === 403 || anon === 400 || anon === 401;
    return { ok: true, private: privateOk, message: `Stockage opérationnel : envoi, lien signé (${cfg.expiresMinutes} min) et suppression vérifiés.${privateOk ? ' Accès sans signature refusé : le compartiment est bien privé.' : ` Attention : l’accès sans signature répond ${anon || 'autre chose qu’un refus'} — vérifie que le compartiment n’est pas public.`}` };
  } catch (e) {
    await s3.deleteObject(cfg, key).catch(() => {});
    return { ok: false, message: scrub(e.message) };
  }
}
