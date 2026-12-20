// Local JSON storage: canvases, folders, assets (files on disk) and generation jobs.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './settings.mjs';
import { readJsonSafe, writeJsonAtomic, newId, isSafeId, sniff, isHeic, imageSize, HttpError, slug, scrub } from './util.mjs';
import { removeDerived } from './media.mjs';

export const DIRS = {
  canvases: path.join(DATA_DIR, 'canvases'),
  files: path.join(DATA_DIR, 'files'),
  trash: path.join(DATA_DIR, 'trash'),
};
for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });
const F = {
  canvasIndex: path.join(DATA_DIR, 'canvases.json'),
  folders: path.join(DATA_DIR, 'folders.json'),
  assets: path.join(DATA_DIR, 'assets.json'),
  jobs: path.join(DATA_DIR, 'jobs.json'),
  presets: path.join(DATA_DIR, 'presets.json'),
  continuity: path.join(DATA_DIR, 'continuity.json'),
};

// Debounced writers so bursts of updates hit the disk once. A failed write (antivirus lock, full
// disk) is logged and retried later: it must never throw from a timer and kill the server.
function debouncedWriter(file, getData, delay = 250) {
  let timer = null; let failures = 0;
  const write = () => { writeJsonAtomic(file, getData()); failures = 0; };
  const fromTimer = () => {
    timer = null;
    try { write(); } catch (e) {
      failures++;
      console.error(`[stockage] écriture de ${path.basename(file)} impossible (${scrub(e.message)}), nouvel essai…`);
      if (failures < 50) timer = setTimeout(fromTimer, Math.min(30000, 1000 * failures));
    }
  };
  return {
    schedule() { if (!timer) timer = setTimeout(fromTimer, delay); },
    flush() { if (timer) { clearTimeout(timer); timer = null; } write(); }, // throws: callers decide
  };
}

// ------------------------------------------------------------------ canvases
let canvasIndex = readJsonSafe(F.canvasIndex, []);
const canvasWriter = debouncedWriter(F.canvasIndex, () => canvasIndex);
const canvasFile = (id) => { if (!isSafeId(id)) throw new HttpError(400, 'Identifiant invalide'); return path.join(DIRS.canvases, `${id}.json`); };
function summary(doc) {
  return { id: doc.id, name: doc.name, folderId: doc.folderId || null, cover: doc.cover || null, createdAt: doc.createdAt, updatedAt: doc.updatedAt, nodeCount: (doc.nodes || []).length };
}
// The canvas files are the source of truth: re-list any canvas missing from the index (lost or damaged index).
(function reconcileCanvases() {
  const known = new Set(canvasIndex.map((c) => c.id));
  let added = 0;
  for (const f of fs.readdirSync(DIRS.canvases)) {
    const id = f.replace(/\.json$/, '');
    if (!f.endsWith('.json') || known.has(id) || !isSafeId(id)) continue;
    const doc = readJsonSafe(path.join(DIRS.canvases, f), null);
    if (doc?.id === id) { canvasIndex.push(summary(doc)); added++; }
  }
  canvasIndex = canvasIndex.filter((c) => fs.existsSync(path.join(DIRS.canvases, `${c.id}.json`)));
  if (added) { console.log(`[stockage] ${added} canevas re-listé(s) depuis le dossier canvases/`); canvasWriter.schedule(); }
})();

export function listCanvases() { return [...canvasIndex].sort((a, b) => b.updatedAt - a.updatedAt); }
export function getCanvas(id) {
  const doc = readJsonSafe(canvasFile(id), null);
  if (!doc) throw new HttpError(404, 'Canevas introuvable');
  return doc;
}
function cleanName(n, fallback = 'Canevas sans titre') { return (typeof n === 'string' && n.trim() ? n.trim() : fallback).slice(0, 120); }
function checkGraph(nodes, edges) {
  if (!Array.isArray(nodes) || !Array.isArray(edges)) throw new HttpError(400, 'Graphe invalide');
  if (nodes.length > 2000 || edges.length > 6000) throw new HttpError(413, 'Canevas trop grand');
}
export function createCanvas({ name, folderId = null, nodes = [], edges = [], viewport = null } = {}) {
  checkGraph(nodes, edges);
  const t = Date.now();
  const doc = { id: newId('cv'), name: cleanName(name), folderId: folderId && getFolder(folderId) ? folderId : null, createdAt: t, updatedAt: t, cover: null, viewport, nodes, edges };
  writeJsonAtomic(canvasFile(doc.id), doc);
  canvasIndex.push(summary(doc)); canvasWriter.schedule();
  return doc;
}
export function saveCanvas(id, patch) {
  const doc = getCanvas(id);
  // Optimistic concurrency: a stale tab must never silently overwrite newer work saved from another tab.
  if (patch.baseUpdatedAt !== undefined && patch.baseUpdatedAt !== null && Number(patch.baseUpdatedAt) !== doc.updatedAt) {
    throw new HttpError(409, 'Ce canevas a été modifié ailleurs (un autre onglet ou une autre fenêtre).');
  }
  if (patch.nodes !== undefined || patch.edges !== undefined) {
    checkGraph(patch.nodes ?? doc.nodes, patch.edges ?? doc.edges);
    doc.nodes = patch.nodes ?? doc.nodes; doc.edges = patch.edges ?? doc.edges;
  }
  if (patch.viewport && typeof patch.viewport === 'object') doc.viewport = { x: Number(patch.viewport.x) || 0, y: Number(patch.viewport.y) || 0, zoom: Number(patch.viewport.zoom) || 1 };
  if (patch.name !== undefined) doc.name = cleanName(patch.name);
  if (patch.folderId !== undefined) doc.folderId = patch.folderId && getFolder(patch.folderId) ? patch.folderId : null;
  if (patch.cover !== undefined) doc.cover = typeof patch.cover === 'string' && isSafeId(patch.cover) ? patch.cover : null;
  const content = patch.nodes !== undefined || patch.edges !== undefined || patch.viewport !== undefined || patch.cover !== undefined;
  if (content) doc.updatedAt = Math.max(Date.now(), (doc.updatedAt || 0) + 1); // strictly increasing: it is the version number (content only)
  writeJsonAtomic(canvasFile(id), doc);
  const i = canvasIndex.findIndex((c) => c.id === id);
  if (i >= 0) canvasIndex[i] = summary(doc); else canvasIndex.push(summary(doc));
  canvasWriter.schedule();
  return doc;
}
export function duplicateCanvas(id) {
  const src = getCanvas(id);
  return createCanvas({ name: `${src.name} (copie)`, folderId: src.folderId, nodes: src.nodes, edges: src.edges, viewport: src.viewport });
}
export function deleteCanvas(id) {
  const file = canvasFile(id);
  if (fs.existsSync(file)) fs.renameSync(file, path.join(DIRS.trash, `${id}-${Date.now()}.json`)); // soft delete, recoverable by hand
  canvasIndex = canvasIndex.filter((c) => c.id !== id); canvasWriter.schedule();
}

// ------------------------------------------------------------------- folders
let folders = readJsonSafe(F.folders, []);
const folderWriter = debouncedWriter(F.folders, () => folders);
export function listFolders(scope) { return folders.filter((f) => !scope || f.scope === scope); }
export function getFolder(id) { return folders.find((f) => f.id === id) || null; }
export function createFolder({ name, scope = 'canvas' }) {
  const f = { id: newId('fd'), name: cleanName(name, 'Nouveau dossier').slice(0, 60), scope: scope === 'asset' ? 'asset' : 'canvas', createdAt: Date.now() };
  folders.push(f); folderWriter.schedule();
  return f;
}
export function renameFolder(id, name) {
  const f = getFolder(id); if (!f) throw new HttpError(404, 'Dossier introuvable');
  f.name = cleanName(name, f.name).slice(0, 60); folderWriter.schedule();
  return f;
}
export function deleteFolder(id) {
  const f = getFolder(id); if (!f) return;
  folders = folders.filter((x) => x.id !== id); folderWriter.schedule();
  if (f.scope === 'canvas') for (const c of canvasIndex.filter((c) => c.folderId === id)) saveCanvas(c.id, { folderId: null });
  else { for (const a of assets.filter((a) => a.folderId === id)) a.folderId = null; assetWriter.schedule(); }
}

// -------------------------------------------------------------------- assets
let assets = readJsonSafe(F.assets, []);
const assetWriter = debouncedWriter(F.assets, () => assets);
export const CATEGORIES = ['none', 'character', 'scene', 'object', 'style', 'sound', 'prompt', 'other'];
export function listAssets({ library, canvasId, kind } = {}) {
  return assets.filter((a) => (library === undefined || !!a.library === library) && (!canvasId || a.canvasId === canvasId) && (!kind || a.kind === kind))
    .sort((a, b) => b.createdAt - a.createdAt);
}
export function getAsset(id) {
  const a = isSafeId(id) ? assets.find((x) => x.id === id) : null;
  if (!a) throw new HttpError(404, 'Fichier introuvable');
  return a;
}
export const assetPath = (a) => path.join(DIRS.files, a.file);
export const assetUrl = (a) => `/files/${a.file}`;
export function readAsset(id) { const a = getAsset(id); return { asset: a, buf: fs.readFileSync(assetPath(a)) }; }

export function addAsset(buf, { name = '', origin = 'upload', canvasId = null, jobId = null, library = false, prompt = '', model = '', category = 'none', width, height, duration } = {}) {
  const t = sniff(buf);
  if (!t) throw new HttpError(415, isHeic(buf) ? 'Photo HEIC (iPhone) non prise en charge : exporte-la en JPG ou PNG (sur l’iPhone : Réglages → Appareil photo → Formats → « Le plus compatible »).' : 'Format non reconnu (images PNG/JPG/WEBP/GIF/AVIF, vidéos MP4/MOV/WEBM, audio MP3/WAV/OGG/M4A/AAC/FLAC)');
  const id = newId('as');
  const base = slug(name.replace(/\.[a-z0-9]{2,5}$/i, ''), 32);
  const file = `${id}${base ? `-${base}` : ''}.${t.ext}`;
  fs.writeFileSync(path.join(DIRS.files, file), buf, { mode: 0o600 });
  const size = t.kind === 'image' ? imageSize(buf) : null;
  const a = {
    id, kind: t.kind, mime: t.mime, file, name: (name || `${t.kind}-${id.slice(-6)}.${t.ext}`).slice(0, 140), bytes: buf.length,
    width: width || size?.width || null, height: height || size?.height || null, duration: duration || null,
    origin, canvasId: isSafeId(canvasId) ? canvasId : null, jobId, library: !!library, category: CATEGORIES.includes(category) ? category : 'none', folderId: null,
    prompt: String(prompt || '').slice(0, 4000), model: String(model || '').slice(0, 80), createdAt: Date.now(),
  };
  assets.push(a); assetWriter.schedule();
  return a;
}
// Write the asset index now (before a job that references new assets is marked done).
export function flushAssets() { try { assetWriter.flush(); } catch (e) { console.error('[stockage] index des fichiers :', scrub(e.message)); assetWriter.schedule(); } }
// A file sniffed as MP4 video that has no picture (audio-only .m4a with an isom / mp42 brand) is audio.
export function audioOnlyFix(id, info) {
  const a = getAsset(id);
  if (a.kind === 'video' && info && info.hasAudio && !info.hasVideo) { a.kind = 'audio'; a.mime = 'audio/mp4'; a.width = null; a.height = null; assetWriter.schedule(); }
  return a;
}
export function patchAsset(id, p) {
  const a = getAsset(id);
  if (typeof p.name === 'string' && p.name.trim()) a.name = p.name.trim().slice(0, 140);
  if (p.category !== undefined && CATEGORIES.includes(p.category)) a.category = p.category;
  if (p.folderId !== undefined) a.folderId = p.folderId && getFolder(p.folderId)?.scope === 'asset' ? p.folderId : null;
  if (p.library !== undefined) a.library = !!p.library;
  if (p.width && p.height && !a.width) { a.width = Math.round(p.width); a.height = Math.round(p.height); }
  if (p.duration && !a.duration) a.duration = Number(p.duration) || null;
  assetWriter.schedule();
  return a;
}
export function deleteAsset(id) {
  const a = getAsset(id);
  assets = assets.filter((x) => x.id !== id); assetWriter.schedule(); // index first: a locked file must not leave a broken entry
  try { fs.renameSync(assetPath(a), path.join(DIRS.trash, a.file)); } catch { /* already gone or locked */ }
  try { removeDerived(id); } catch { /* thumbnail locked: harmless */ }
}

// ---------------------------------------------------------------------- jobs
let jobs = readJsonSafe(F.jobs, []);
const jobWriter = debouncedWriter(F.jobs, () => jobs.slice(-3000), 400);
export function allJobs() { return jobs; }
export function getJob(id) { return jobs.find((j) => j.id === id) || null; }
export function putJob(job, { now = false } = {}) {
  const i = jobs.findIndex((j) => j.id === job.id);
  if (i >= 0) jobs[i] = job; else jobs.push(job);
  if (!now) { jobWriter.schedule(); return; }
  try { jobWriter.flush(); } catch (e) {
    if (i < 0) jobs = jobs.filter((j) => j.id !== job.id); // a new job that cannot be saved must not exist
    else jobWriter.schedule();
    throw e;
  }
}
// ------------------------------------------------------------------- presets
// « Mes préréglages » (the user's own prompt presets) and the example images chosen for built-in presets.
const PRESET_RATIOS = ['same', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'];
const BUILTIN_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
let presets = (() => {
  const p = readJsonSafe(F.presets, {});
  return { custom: Array.isArray(p.custom) ? p.custom : [], covers: p.covers && typeof p.covers === 'object' && !Array.isArray(p.covers) ? p.covers : {} };
})();
const presetWriter = debouncedWriter(F.presets, () => presets);
function cleanPreset(body, prev = {}) {
  const name = String(body.name ?? prev.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const prompt = String(body.prompt ?? prev.prompt ?? '').trim().slice(0, 8000);
  if (!name) throw new HttpError(400, 'Donne un nom au préréglage.');
  if (!prompt) throw new HttpError(400, 'Le prompt du préréglage est vide.');
  const ratio = PRESET_RATIOS.includes(body.ratio) ? body.ratio : (prev.ratio || 'same');
  const kind = body.kind === 'video' || (body.kind === undefined && prev.kind === 'video') ? 'video' : 'image';
  const imageAssetId = body.imageAssetId === undefined ? (prev.imageAssetId ?? null) : (body.imageAssetId || null);
  if (imageAssetId !== null) { if (!isSafeId(imageAssetId)) throw new HttpError(400, 'Image invalide'); getAsset(imageAssetId); }
  // Video presets may carry a clip length (seconds); the model's own limits apply at generation time.
  const sec = body.seconds === undefined ? prev.seconds : body.seconds;
  const seconds = kind === 'video' && Number.isInteger(Number(sec)) && Number(sec) >= 1 && Number(sec) <= 60 ? Number(sec) : null;
  return { name, prompt, ratio, kind, imageAssetId, seconds };
}
export function listPresets() { return presets; }
export function createPreset(body = {}) {
  if (presets.custom.length >= 500) throw new HttpError(400, 'Trop de préréglages (500 au plus).');
  const t = Date.now();
  const p = { id: newId('pr'), ...cleanPreset(body), createdAt: t, updatedAt: t };
  presets.custom.push(p); presetWriter.schedule();
  return p;
}
export function updatePreset(id, body = {}) {
  const i = presets.custom.findIndex((p) => p.id === id);
  if (i < 0) throw new HttpError(404, 'Préréglage introuvable');
  presets.custom[i] = { ...presets.custom[i], ...cleanPreset(body, presets.custom[i]), updatedAt: Date.now() };
  presetWriter.schedule();
  return presets.custom[i];
}
export function deletePreset(id) {
  const n = presets.custom.length;
  presets.custom = presets.custom.filter((p) => p.id !== id);
  if (presets.custom.length === n) throw new HttpError(404, 'Préréglage introuvable');
  presetWriter.schedule();
}
export function setPresetCover(presetId, assetId) {
  if (!BUILTIN_ID.test(String(presetId))) throw new HttpError(400, 'Préréglage inconnu');
  if (!assetId) delete presets.covers[presetId];
  else { if (!isSafeId(assetId)) throw new HttpError(400, 'Image invalide'); getAsset(assetId); presets.covers[presetId] = assetId; }
  presetWriter.schedule();
  return presets.covers;
}

// ---------------------------------------------------------------- continuity
// « Continuity Lock »: character / set / style sheets reused across canvases and projects. A sheet = several
// images + a description (+ optional voice reference the user declares authorized). Injected into the video
// generations whose scene lists it; the model is inspired by it — no fidelity is guaranteed.
export const SHEET_TYPES = ['character', 'set', 'light', 'palette', 'style', 'ambience'];
let continuity = (() => { const c = readJsonSafe(F.continuity, {}); return { sheets: Array.isArray(c.sheets) ? c.sheets : [] }; })();
const continuityWriter = debouncedWriter(F.continuity, () => continuity);
const ALIAS_OK = /^\p{L}[\p{L}\p{N}_]{0,31}$/u;
function cleanSheet(b = {}, prev = {}) {
  const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : undefined);
  const out = {};
  const name = str(b.name, 80); if (name !== undefined) { if (!name) throw new HttpError(400, 'Donne un nom à la fiche.'); out.name = name; } else if (!prev.name) throw new HttpError(400, 'Donne un nom à la fiche.');
  if (b.type !== undefined) { if (!SHEET_TYPES.includes(b.type)) throw new HttpError(400, 'Type de fiche inconnu.'); out.type = b.type; } else if (!prev.type) out.type = 'character';
  if (b.alias !== undefined) {
    const a = str(b.alias, 32) || '';
    if (a && (!ALIAS_OK.test(a) || /^(image|vid[ée]o|audio|texte)\d+$/i.test(a))) throw new HttpError(400, 'Mention invalide : lettres, chiffres et _ (sans espace), ex. Rayane ou VoixNana.');
    if (a && continuity.sheets.some((x) => x.id !== prev.id && x.alias && x.alias.toLowerCase() === a.toLowerCase())) throw new HttpError(409, `La mention @${a} est déjà utilisée par une autre fiche.`);
    out.alias = a;
  }
  if (b.description !== undefined) out.description = str(b.description, 2000) || '';
  if (b.images !== undefined) {
    if (!Array.isArray(b.images)) throw new HttpError(400, 'Images invalides');
    const ids = [...new Set(b.images.filter(isSafeId))].slice(0, 12);
    for (const id of ids) { const a = getAsset(id); if (a.kind !== 'image') throw new HttpError(400, 'Une fiche ne prend que des images (la voix se règle à part).'); }
    out.images = ids;
  }
  if (b.voiceAssetId !== undefined) {
    if (!b.voiceAssetId) { out.voiceAssetId = null; out.voiceConsent = false; }
    else { if (!isSafeId(b.voiceAssetId) || getAsset(b.voiceAssetId).kind !== 'audio') throw new HttpError(400, 'La voix de référence doit être un fichier audio.'); out.voiceAssetId = b.voiceAssetId; }
  }
  if (b.voiceConsent !== undefined) out.voiceConsent = !!b.voiceConsent;
  const voice = out.voiceAssetId !== undefined ? out.voiceAssetId : prev.voiceAssetId;
  const consent = out.voiceConsent !== undefined ? out.voiceConsent : prev.voiceConsent;
  if (voice && !consent) throw new HttpError(400, 'Coche « J’ai l’autorisation d’utiliser cette voix » pour garder une voix de référence.');
  return out;
}
export function listSheets() { return continuity.sheets; }
export function createSheet(body = {}) {
  if (continuity.sheets.length >= 300) throw new HttpError(400, 'Trop de fiches (300 au plus).');
  const t = Date.now();
  const sh = { id: newId('ch'), type: 'character', alias: '', description: '', images: [], voiceAssetId: null, voiceConsent: false, ...cleanSheet(body), createdAt: t, updatedAt: t };
  continuity.sheets.push(sh); continuityWriter.schedule();
  return sh;
}
export function updateSheet(id, body = {}) {
  const i = continuity.sheets.findIndex((x) => x.id === id);
  if (i < 0) throw new HttpError(404, 'Fiche introuvable');
  continuity.sheets[i] = { ...continuity.sheets[i], ...cleanSheet(body, continuity.sheets[i]), updatedAt: Date.now() };
  continuityWriter.schedule();
  return continuity.sheets[i];
}
export function deleteSheet(id) {
  const n = continuity.sheets.length;
  continuity.sheets = continuity.sheets.filter((x) => x.id !== id);
  if (continuity.sheets.length === n) throw new HttpError(404, 'Fiche introuvable');
  continuityWriter.schedule();
}

export function flushAll() {
  for (const w of [canvasWriter, folderWriter, assetWriter, jobWriter, presetWriter, continuityWriter]) { try { w.flush(); } catch (e) { console.error('[stockage]', scrub(e.message)); } }
}
