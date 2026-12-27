// Per-workspace JSON storage: canvases, folders, assets (files on disk), jobs, presets and continuity sheets.
// Each workspace has its own directory and in-memory indexes; lookups are tenant-local by construction.
import fs from 'node:fs';
import path from 'node:path';
import { currentWorkspace } from './workspace.mjs';
import { readJsonSafe, writeJsonAtomic, newId, isSafeId, sniff, isHeic, imageSize, HttpError, slug, scrub } from './util.mjs';
import { removeDerived } from './media.mjs';

export const CATEGORIES = ['none', 'character', 'scene', 'object', 'style', 'sound', 'prompt', 'other'];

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

export const SHEET_TYPES = ['character', 'set', 'light', 'palette', 'style', 'ambience'];
const ALIAS_OK = /^\p{L}[\p{L}\p{N}_]{0,31}$/u;
const PRESET_RATIOS = ['same', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'];
const BUILTIN_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;

function createStore(ctx) {
  const root = ctx.root;
  const key = ctx.key;
  const DIRS = {
    canvases: path.join(root, 'canvases'),
    files: path.join(root, 'files'),
    trash: path.join(root, 'trash'),
  };
  for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });
  const F = {
    canvasIndex: path.join(root, 'canvases.json'),
    folders: path.join(root, 'folders.json'),
    assets: path.join(root, 'assets.json'),
    jobs: path.join(root, 'jobs.json'),
    presets: path.join(root, 'presets.json'),
    continuity: path.join(root, 'continuity.json'),
  };
  const fileUrlPrefix = key === 'local' ? '' : `${key}/`;
  const assetUrlOf = (a) => `/files/${fileUrlPrefix}${a.file}`;
  const thumbUrlOf = (a) => `/thumbs/${fileUrlPrefix}${a.id}.jpg`;
  const assetPathOf = (a) => path.join(DIRS.files, a.file);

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
    let entries = [];
    try { entries = fs.readdirSync(DIRS.canvases); } catch { /* created above */ }
    for (const f of entries) {
      const id = f.replace(/\.json$/, '');
      if (!f.endsWith('.json') || known.has(id) || !isSafeId(id)) continue;
      const doc = readJsonSafe(path.join(DIRS.canvases, f), null);
      if (doc?.id === id) { canvasIndex.push(summary(doc)); added++; }
    }
    canvasIndex = canvasIndex.filter((c) => fs.existsSync(path.join(DIRS.canvases, `${c.id}.json`)));
    if (added) { console.log(`[stockage] ${added} canevas re-listé(s) depuis le dossier canvases/ (${key})`); canvasWriter.schedule(); }
  })();

  // ------------------------------------------------------------------- folders
  let folders = readJsonSafe(F.folders, []);
  const folderWriter = debouncedWriter(F.folders, () => folders);
  const getFolder = (id) => folders.find((f) => f.id === id) || null;
  const cleanName = (n, fallback = 'Canevas sans titre') => (typeof n === 'string' && n.trim() ? n.trim() : fallback).slice(0, 120);
  function checkGraph(nodes, edges) {
    if (!Array.isArray(nodes) || !Array.isArray(edges)) throw new HttpError(400, 'Graphe invalide');
    if (nodes.length > 2000 || edges.length > 6000) throw new HttpError(413, 'Canevas trop grand');
  }
  function createCanvas({ name, folderId = null, nodes = [], edges = [], viewport = null } = {}) {
    checkGraph(nodes, edges);
    const t = Date.now();
    const doc = { id: newId('cv'), workspaceId: key, name: cleanName(name), folderId: folderId && getFolder(folderId) ? folderId : null, createdAt: t, updatedAt: t, cover: null, viewport, nodes, edges };
    writeJsonAtomic(canvasFile(doc.id), doc);
    canvasIndex.push(summary(doc)); canvasWriter.schedule();
    return doc;
  }
  function getCanvas(id) {
    const doc = readJsonSafe(canvasFile(id), null);
    if (!doc) throw new HttpError(404, 'Canevas introuvable');
    return doc;
  }
  function saveCanvas(id, patch) {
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
  function duplicateCanvas(id) {
    const src = getCanvas(id);
    return createCanvas({ name: `${src.name} (copie)`, folderId: src.folderId, nodes: src.nodes, edges: src.edges, viewport: src.viewport });
  }
  function deleteCanvas(id) {
    const file = canvasFile(id);
    if (fs.existsSync(file)) fs.renameSync(file, path.join(DIRS.trash, `${id}-${Date.now()}.json`)); // soft delete, recoverable by hand
    canvasIndex = canvasIndex.filter((c) => c.id !== id); canvasWriter.schedule();
  }

  // folders API
  const listFolders = (scope) => folders.filter((f) => !scope || f.scope === scope);
  function createFolder({ name, scope = 'canvas' }) {
    const f = { id: newId('fd'), workspaceId: key, name: cleanName(name, 'Nouveau dossier').slice(0, 60), scope: scope === 'asset' ? 'asset' : 'canvas', createdAt: Date.now() };
    folders.push(f); folderWriter.schedule();
    return f;
  }
  function renameFolder(id, name) {
    const f = getFolder(id); if (!f) throw new HttpError(404, 'Dossier introuvable');
    f.name = cleanName(name, f.name).slice(0, 60); folderWriter.schedule();
    return f;
  }
  function deleteFolder(id) {
    const f = getFolder(id); if (!f) return;
    folders = folders.filter((x) => x.id !== id); folderWriter.schedule();
    if (f.scope === 'canvas') for (const c of canvasIndex.filter((c) => c.folderId === id)) saveCanvas(c.id, { folderId: null });
    else { for (const a of assets.filter((a) => a.folderId === id)) a.folderId = null; assetWriter.schedule(); }
  }

  // -------------------------------------------------------------------- assets
  let assets = readJsonSafe(F.assets, []);
  const assetWriter = debouncedWriter(F.assets, () => assets);
  function listAssets({ library, canvasId, kind } = {}) {
    return assets.filter((a) => (library === undefined || !!a.library === library) && (!canvasId || a.canvasId === canvasId) && (!kind || a.kind === kind))
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  function getAsset(id) {
    const a = isSafeId(id) ? assets.find((x) => x.id === id) : null;
    if (!a) throw new HttpError(404, 'Fichier introuvable');
    return a;
  }
  function readAsset(id) { const a = getAsset(id); return { asset: a, buf: fs.readFileSync(assetPathOf(a)) }; }
  function addAsset(buf, { name = '', origin = 'upload', canvasId = null, jobId = null, library = false, prompt = '', model = '', category = 'none', width, height, duration } = {}) {
    const t = sniff(buf);
    if (!t) throw new HttpError(415, isHeic(buf) ? 'Photo HEIC (iPhone) non prise en charge : exporte-la en JPG ou PNG (sur l’iPhone : Réglages → Appareil photo → Formats → « Le plus compatible »).' : 'Format non reconnu (images PNG/JPG/WEBP/GIF/AVIF, vidéos MP4/MOV/WEBM, audio MP3/WAV/OGG/M4A/AAC/FLAC)');
    const id = newId('as');
    const base = slug(name.replace(/\.[a-z0-9]{2,5}$/i, ''), 32);
    const file = `${id}${base ? `-${base}` : ''}.${t.ext}`;
    fs.writeFileSync(path.join(DIRS.files, file), buf, { mode: 0o600 });
    const size = t.kind === 'image' ? imageSize(buf) : null;
    const a = {
      id, workspaceId: key, kind: t.kind, mime: t.mime, file, name: (name || `${t.kind}-${id.slice(-6)}.${t.ext}`).slice(0, 140), bytes: buf.length,
      width: width || size?.width || null, height: height || size?.height || null, duration: duration || null,
      origin, canvasId: isSafeId(canvasId) ? canvasId : null, jobId, library: !!library, category: CATEGORIES.includes(category) ? category : 'none', folderId: null,
      prompt: String(prompt || '').slice(0, 4000), model: String(model || '').slice(0, 80), createdAt: Date.now(),
    };
    assets.push(a); assetWriter.schedule();
    return a;
  }
  // Write the asset index now (before a job that references new assets is marked done).
  function flushAssets() { try { assetWriter.flush(); } catch (e) { console.error('[stockage] index des fichiers :', scrub(e.message)); assetWriter.schedule(); } }
  // A file sniffed as MP4 video that has no picture (audio-only .m4a with an isom / mp42 brand) is audio.
  function audioOnlyFix(id, info) {
    const a = getAsset(id);
    if (a.kind === 'video' && info && info.hasAudio && !info.hasVideo) { a.kind = 'audio'; a.mime = 'audio/mp4'; a.width = null; a.height = null; assetWriter.schedule(); }
    return a;
  }
  function patchAsset(id, p) {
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
  function deleteAsset(id) {
    const a = getAsset(id);
    assets = assets.filter((x) => x.id !== id); assetWriter.schedule(); // index first: a locked file must not leave a broken entry
    try { fs.renameSync(assetPathOf(a), path.join(DIRS.trash, a.file)); } catch { /* already gone or locked */ }
    try { removeDerived(id); } catch { /* thumbnail locked: harmless */ }
  }

  // ---------------------------------------------------------------------- jobs
  let jobs = readJsonSafe(F.jobs, []);
  const jobWriter = debouncedWriter(F.jobs, () => jobs.slice(-3000), 400);
  const allJobs = () => jobs;
  const getJob = (id) => jobs.find((j) => j.id === id) || null;
  function putJob(job, { now = false } = {}) {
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
    const sec = body.seconds === undefined ? prev.seconds : body.seconds;
    const seconds = kind === 'video' && Number.isInteger(Number(sec)) && Number(sec) >= 1 && Number(sec) <= 60 ? Number(sec) : null;
    return { name, prompt, ratio, kind, imageAssetId, seconds };
  }
  const listPresets = () => presets;
  function createPreset(body = {}) {
    if (presets.custom.length >= 500) throw new HttpError(400, 'Trop de préréglages (500 au plus).');
    const t = Date.now();
    const p = { id: newId('pr'), workspaceId: key, ...cleanPreset(body), createdAt: t, updatedAt: t };
    presets.custom.push(p); presetWriter.schedule();
    return p;
  }
  function updatePreset(id, body = {}) {
    const i = presets.custom.findIndex((p) => p.id === id);
    if (i < 0) throw new HttpError(404, 'Préréglage introuvable');
    presets.custom[i] = { ...presets.custom[i], ...cleanPreset(body, presets.custom[i]), updatedAt: Date.now() };
    presetWriter.schedule();
    return presets.custom[i];
  }
  function deletePreset(id) {
    const n = presets.custom.length;
    presets.custom = presets.custom.filter((p) => p.id !== id);
    if (presets.custom.length === n) throw new HttpError(404, 'Préréglage introuvable');
    presetWriter.schedule();
  }
  function setPresetCover(presetId, assetId) {
    if (!BUILTIN_ID.test(String(presetId))) throw new HttpError(400, 'Préréglage inconnu');
    if (!assetId) delete presets.covers[presetId];
    else { if (!isSafeId(assetId)) throw new HttpError(400, 'Image invalide'); getAsset(assetId); presets.covers[presetId] = assetId; }
    presetWriter.schedule();
    return presets.covers;
  }

  // ---------------------------------------------------------------- continuity
  let continuity = (() => { const c = readJsonSafe(F.continuity, {}); return { sheets: Array.isArray(c.sheets) ? c.sheets : [] }; })();
  const continuityWriter = debouncedWriter(F.continuity, () => continuity);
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
  const listSheets = () => continuity.sheets;
  function createSheet(body = {}) {
    if (continuity.sheets.length >= 300) throw new HttpError(400, 'Trop de fiches (300 au plus).');
    const t = Date.now();
    const sh = { id: newId('ch'), workspaceId: key, type: 'character', alias: '', description: '', images: [], voiceAssetId: null, voiceConsent: false, ...cleanSheet(body), createdAt: t, updatedAt: t };
    continuity.sheets.push(sh); continuityWriter.schedule();
    return sh;
  }
  function updateSheet(id, body = {}) {
    const i = continuity.sheets.findIndex((x) => x.id === id);
    if (i < 0) throw new HttpError(404, 'Fiche introuvable');
    continuity.sheets[i] = { ...continuity.sheets[i], ...cleanSheet(body, continuity.sheets[i]), updatedAt: Date.now() };
    continuityWriter.schedule();
    return continuity.sheets[i];
  }
  function deleteSheet(id) {
    const n = continuity.sheets.length;
    continuity.sheets = continuity.sheets.filter((x) => x.id !== id);
    if (continuity.sheets.length === n) throw new HttpError(404, 'Fiche introuvable');
    continuityWriter.schedule();
  }

  function flushAll() {
    for (const w of [canvasWriter, folderWriter, assetWriter, jobWriter, presetWriter, continuityWriter]) { try { w.flush(); } catch (e) { console.error('[stockage]', scrub(e.message)); } }
  }

  return {
    key, root, DIRS, assetUrlOf, thumbUrlOf, assetPathOf,
    listCanvases: () => [...canvasIndex].sort((a, b) => b.updatedAt - a.updatedAt),
    getCanvas, createCanvas, saveCanvas, duplicateCanvas, deleteCanvas,
    listFolders, getFolder, createFolder, renameFolder, deleteFolder,
    listAssets, getAsset, readAsset, addAsset, flushAssets, audioOnlyFix, patchAsset, deleteAsset,
    allJobs, getJob, putJob,
    listPresets, createPreset, updatePreset, deletePreset, setPresetCover,
    listSheets, createSheet, updateSheet, deleteSheet,
    flushAll,
  };
}

const stores = new Map();
function currentStore() {
  const ws = currentWorkspace();
  let st = stores.get(ws.key);
  if (!st) { st = createStore(ws); stores.set(ws.key, st); }
  return st;
}
export function getStoreForWorkspace(key) {
  const ctx = currentWorkspace();
  if (ctx.key === key) return currentStore();
  return stores.get(key) || null;
}
export function hasStore(key) { return stores.has(key); }

export const assetUrl = (a) => currentStore().assetUrlOf(a);
export const thumbUrl = (a) => currentStore().thumbUrlOf(a);
export const assetPath = (a) => currentStore().assetPathOf(a);
export const filesDir = () => currentStore().DIRS.files;
export const workspaceId = () => currentStore().key;
export const listCanvases = () => currentStore().listCanvases();
export const getCanvas = (...a) => currentStore().getCanvas(...a);
export const createCanvas = (...a) => currentStore().createCanvas(...a);
export const saveCanvas = (...a) => currentStore().saveCanvas(...a);
export const duplicateCanvas = (...a) => currentStore().duplicateCanvas(...a);
export const deleteCanvas = (...a) => currentStore().deleteCanvas(...a);
export const listFolders = (...a) => currentStore().listFolders(...a);
export const getFolder = (...a) => currentStore().getFolder(...a);
export const createFolder = (...a) => currentStore().createFolder(...a);
export const renameFolder = (...a) => currentStore().renameFolder(...a);
export const deleteFolder = (...a) => currentStore().deleteFolder(...a);
export const listAssets = (...a) => currentStore().listAssets(...a);
export const getAsset = (...a) => currentStore().getAsset(...a);
export const readAsset = (...a) => currentStore().readAsset(...a);
export const addAsset = (...a) => currentStore().addAsset(...a);
export const flushAssets = () => currentStore().flushAssets();
export const audioOnlyFix = (...a) => currentStore().audioOnlyFix(...a);
export const patchAsset = (...a) => currentStore().patchAsset(...a);
export const deleteAsset = (...a) => currentStore().deleteAsset(...a);
export const allJobs = () => currentStore().allJobs();
export const getJob = (...a) => currentStore().getJob(...a);
export const putJob = (...a) => currentStore().putJob(...a);
export const listPresets = () => currentStore().listPresets();
export const createPreset = (...a) => currentStore().createPreset(...a);
export const updatePreset = (...a) => currentStore().updatePreset(...a);
export const deletePreset = (...a) => currentStore().deletePreset(...a);
export const setPresetCover = (...a) => currentStore().setPresetCover(...a);
export const listSheets = () => currentStore().listSheets();
export const createSheet = (...a) => currentStore().createSheet(...a);
export const updateSheet = (...a) => currentStore().updateSheet(...a);
export const deleteSheet = (...a) => currentStore().deleteSheet(...a);
export function flushAll() {
  for (const st of stores.values()) st.flushAll();
}
