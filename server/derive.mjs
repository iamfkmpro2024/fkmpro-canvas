// Video tools as one function (used by the /api/media/derive route and by the agent): frames, segments,
// sound, mute, soundtrack, assembly. Every result is a NEW asset; originals are never modified.
import * as store from './store.mjs';
import { deriveMedia, probeMedia, ensureThumb } from './media.mjs';
import { publicAsset } from './jobs.mjs';
import { HttpError, isSafeId, scrub } from './util.mjs';
import { currentWorkspace } from './workspace.mjs';

const deriving = new Set();
export async function deriveAsset(body = {}) {
  const op = String(body.op || '');
  if (!['frame', 'segment', 'audio', 'mute', 'mux', 'concat'].includes(op)) throw new HttpError(400, 'Opération inconnue');
  const ids = op === 'concat' ? (Array.isArray(body.assetIds) ? body.assetIds : []).filter(isSafeId).slice(0, 20) : [body.assetId].filter(isSafeId);
  if (!ids.length) throw new HttpError(400, 'Fichier manquant');
  const srcAssets = ids.map((id) => store.getAsset(id));
  if (srcAssets.some((a) => a.kind !== 'video')) throw new HttpError(400, 'Ces outils s’appliquent aux vidéos.');
  const key = `${currentWorkspace().key}:${JSON.stringify([op, ids, body.t, body.start, body.end, body.audioAssetId])}`;
  if (deriving.has(key)) throw new HttpError(409, 'Opération déjà en cours sur ce fichier.');
  deriving.add(key);
  try {
    const src = store.assetPath(srcAssets[0]);
    const info = await probeMedia(src);
    const duration = info?.duration || srcAssets[0].duration || null;
    let audioSrc = null;
    if (op === 'mux') { const au = store.getAsset(String(body.audioAssetId || '')); if (au.kind !== 'audio') throw new HttpError(400, 'Choisis un fichier audio.'); audioSrc = store.assetPath(au); }
    const t = body.t === 'first' || body.t === 'last' ? body.t : Number(body.t);
    if (op === 'frame' && typeof t === 'number' && duration && (t < 0 || t > duration)) throw new HttpError(400, `Instant hors de la vidéo (0 à ${Math.round(duration * 10) / 10} s).`);
    const r = await deriveMedia(op, { src, duration, t, start: body.start, end: body.end, audioSrc, mix: !!body.mix, inputs: srcAssets.map((a) => store.assetPath(a)) });
    const base = (srcAssets[0].name || 'video').replace(/\.[a-z0-9]{2,5}$/i, '');
    const fmt = (x) => `${Math.floor(x / 60)}m${String(Math.round((x % 60) * 10) / 10).padStart(2, '0')}s`;
    const label = op === 'frame' ? (t === 'last' ? 'derniere image' : t === 'first' || !t ? 'premiere image' : `image ${fmt(t)}`) : op === 'segment' ? `extrait ${fmt(Number(body.start) || 0)}-${fmt(Number(body.end) || duration || 0)}` : op === 'audio' ? 'son' : op === 'mute' ? 'sans son' : op === 'mux' ? 'nouvelle bande son' : 'assemblage';
    const a = store.addAsset(r.buf, { name: `${base} - ${label}.${r.ext}`, origin: 'derived', canvasId: isSafeId(body.canvasId) ? body.canvasId : srcAssets[0].canvasId });
    const pi = r.kind !== 'image' ? await probeMedia(store.assetPath(a)) : null;
    if (pi) store.patchAsset(a.id, { duration: pi.duration, ...(pi.width ? { width: pi.width, height: pi.height } : {}) });
    store.flushAssets();
    ensureThumb(a, store.assetPath(a)).catch(() => {});
    return publicAsset(store.getAsset(a.id));
  } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(500, scrub(e.message)); } finally { deriving.delete(key); }
}
