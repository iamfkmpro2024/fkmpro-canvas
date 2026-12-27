// Préviz 3D (Three.js) export: the browser renders the grey blockout frames to JPEG and streams
// them here; ffmpeg encodes a clean H.264 MP4 (24 fps, faststart) stored as a regular video asset.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { currentWorkspace } from './workspace.mjs';
import * as store from './store.mjs';
import { publicAsset } from './jobs.mjs';
import { hasFfmpeg, probeMedia } from './media.mjs';
import { HttpError, isSafeId, scrub } from './util.mjs';

const dir = () => path.join(currentWorkspace().root, 'previz');
const MAX_SESSIONS = 2;
const MAX_FRAMES = 3600; // 2 min 30 at 24 fps
const MAX_FRAME_BYTES = 5 * 1024 * 1024;
const SESSION_TTL = 15 * 60 * 1000;
const sessions = new Map(); // id -> { proc, file, frames, ... }

const even = (v, min, max, def) => {
  let n = Math.round(Number(v));
  if (!Number.isFinite(n)) n = def;
  n = Math.min(max, Math.max(min, n));
  return n % 2 ? n - 1 : n;
};
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

function cleanup(s) {
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  if (s.proc && s.exitCode === undefined) { try { s.proc.kill('SIGKILL'); } catch { /* already gone */ } }
  try { fs.rmSync(s.file, { force: true }); } catch { /* locked: harmless */ }
  sessions.delete(s.id);
}
function pruneStale() {
  const now = Date.now();
  for (const s of [...sessions.values()]) if (now - s.startedAt > SESSION_TTL) cleanup(s);
  // orphan files from an interrupted export
  try {
    for (const f of fs.readdirSync(dir())) {
      if (sessions.has(f.replace(/\.mp4$/, ''))) continue;
      const p = path.join(dir(), f);
      try { if (now - fs.statSync(p).mtimeMs > 60 * 60 * 1000) fs.rmSync(p, { force: true }); } catch { /* skip */ }
    }
  } catch { /* folder not created yet */ }
}
function getSession(id) {
  const s = /^[a-f0-9]{16}$/.test(String(id || '')) ? sessions.get(id) : null;
  if (!s || (s.wsKey && s.wsKey !== currentWorkspace().key)) throw new HttpError(404, 'Export de prévis introuvable ou expiré.');
  return s;
}
function waitExit(s, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ffmpeg trop long pour encoder le prévis')), timeoutMs);
    s.exit.then(() => { clearTimeout(timer); resolve(); });
  });
}

export function previzStart(body = {}) {
  if (!hasFfmpeg()) throw new HttpError(503, 'ffmpeg est introuvable : l’export MP4 du prévis nécessite ffmpeg.');
  pruneStale();
  const active = [...sessions.values()].filter((x) => x.wsKey === currentWorkspace().key).length;
  if (active >= MAX_SESSIONS) throw new HttpError(429, 'Un autre export de prévis est déjà en cours. Réessaie dans un instant.');
  fs.mkdirSync(dir(), { recursive: true });
  const id = crypto.randomBytes(8).toString('hex');
  const width = even(body.width, 240, 1920, 1280);
  const height = even(body.height, 240, 1920, 720);
  const fps = clamp(Math.round(Number(body.fps) || 24), 8, 30);
  const canvasId = isSafeId(body.canvasId) ? body.canvasId : null;
  const format = body.format === 'png' ? 'png' : 'jpeg';
  const name = String(body.name || 'Prévis 3D').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90) || 'Prévis 3D';
  const file = path.join(dir(), `${id}.mp4`);
  const proc = spawn('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'image2pipe', '-vcodec', format === 'png' ? 'png' : 'mjpeg', '-framerate', String(fps), '-i', 'pipe:0',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', '-an', file,
  ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  const s = { id, wsKey: currentWorkspace().key, proc, file, canvasId, name, width, height, fps, format, frames: 0, stderr: '', startedAt: Date.now(), exitCode: undefined, error: null, writing: Promise.resolve(), finished: false };
  s.exit = new Promise((resolve) => {
    proc.on('close', (code, signal) => { s.exitCode = code === null ? (signal ? 1 : 0) : code; resolve(); });
    proc.on('error', (e) => { s.error = e; resolve(); });
  });
  proc.stderr.on('data', (d) => { s.stderr = (s.stderr + d).slice(-2000); });
  proc.stdin.on('error', (e) => { if (!s.error) s.error = e; });
  s.timer = setTimeout(() => { if (!s.finished) cleanup(s); }, SESSION_TTL);
  s.timer.unref?.();
  sessions.set(id, s);
  return { id, width, height, fps, format, maxFrames: MAX_FRAMES };
}

export async function previzFrame(id, buf) {
  const s = getSession(id);
  if (s.finished) throw new HttpError(409, 'Export déjà terminé.');
  const isPng = Buffer.isBuffer(buf) && buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
  const isJpeg = Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
  if (s.format === 'png' ? !isPng : !isJpeg) throw new HttpError(400, s.format === 'png' ? 'Image PNG attendue.' : 'Image JPEG attendue.');
  if (buf.length > MAX_FRAME_BYTES) throw new HttpError(413, 'Image trop volumineuse.');
  if (s.frames >= MAX_FRAMES) throw new HttpError(400, `Prévis trop long (${MAX_FRAMES} images maximum).`);
  const dead = () => new HttpError(500, `ffmpeg s’est arrêté : ${scrub(s.stderr || s.error?.message || 'erreur inconnue')}`);
  if (s.error || s.exitCode !== undefined) throw dead();
  const write = s.writing.then(async () => {
    if (s.error || s.exitCode !== undefined) throw dead();
    if (!s.proc.stdin.write(buf)) await once(s.proc.stdin, 'drain').catch(() => {});
  });
  s.writing = write.catch(() => {});
  await write;
  s.frames++;
  return { ok: true, frames: s.frames };
}

export async function previzFinish(id) {
  const s = getSession(id);
  if (s.finished) throw new HttpError(409, 'Export déjà terminé.');
  if (!s.frames) { cleanup(s); throw new HttpError(400, 'Aucune image reçue : rendu vide.'); }
  s.finished = true;
  try {
    await s.writing;
    try { s.proc.stdin.end(); } catch { /* already closed */ }
    await waitExit(s, 180000);
    if (s.error) throw new HttpError(500, `Encodage impossible : ${scrub(s.error.message)}`);
    if (s.exitCode !== 0) throw new HttpError(500, `ffmpeg a échoué : ${scrub(s.stderr || `code ${s.exitCode}`)}`);
    let buf; try { buf = fs.readFileSync(s.file); } catch { throw new HttpError(500, 'Fichier MP4 introuvable après encodage.'); }
    if (buf.length < 100) throw new HttpError(500, 'Fichier MP4 vide.');
    const a = store.addAsset(buf, { name: `${s.name}.mp4`, origin: 'derived', canvasId: s.canvasId });
    const info = await probeMedia(store.assetPath(a)).catch(() => null);
    store.patchAsset(a.id, {
      duration: info?.duration || s.frames / s.fps,
      ...(info?.width ? { width: info.width, height: info.height } : { width: s.width, height: s.height }),
    });
    store.flushAssets();
    return publicAsset(store.getAsset(a.id));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(500, scrub(e.message));
  } finally { cleanup(s); }
}

export function previzCancel(id) {
  if (/^[a-f0-9]{16}$/.test(String(id || ''))) cleanup(sessions.get(id));
  return { ok: true };
}
