// ffmpeg helpers: light thumbnails for the UI and downscaled copies of heavy reference images
// sent to the providers. Everything is optional: without ffmpeg the originals are used.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { currentWorkspace } from './workspace.mjs';

const thumbDir = () => path.join(currentWorkspace().root, 'thumbs');
const refDir = () => path.join(currentWorkspace().root, 'refcache');
export const THUMB_MAX = 1280; // long side of UI thumbnails (nodes, grids, covers)
export const REF_MAX = 2048; // long side of reference images sent to the providers

// ffmpeg detection: done once, asynchronously at start-up (never blocks a request).
let ffmpeg = null;
export function initFfmpeg() {
  return new Promise((resolve) => {
    try {
      const p = spawn('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => { p.kill(); ffmpeg = false; resolve(false); }, 10000);
      p.on('error', () => { clearTimeout(timer); ffmpeg = false; resolve(false); });
      p.on('close', (code) => { clearTimeout(timer); ffmpeg = code === 0; resolve(ffmpeg); });
    } catch { ffmpeg = false; resolve(false); }
  });
}
export function hasFfmpeg() {
  if (ffmpeg === null) { try { ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-version'], { timeout: 8000, windowsHide: true }).status === 0; } catch { ffmpeg = false; } }
  return ffmpeg;
}
// Runs ffmpeg; killed after `timeoutMs` or when `signal` aborts.
export function runFfmpeg(args, signal, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const kill = () => { try { p.kill(); } catch { /* gone */ } };
    const timer = setTimeout(() => { err = `ffmpeg trop long (> ${Math.round(timeoutMs / 1000)} s)`; kill(); }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer); signal?.removeEventListener('abort', kill);
      if (code === 0) resolve(); else reject(new Error(err.split('\n').filter(Boolean).slice(-2).join(' ') || `ffmpeg ${code}`));
    });
  });
}

// At most two ffmpeg processes at a time (2-core CPU); work for a paid job jumps the queue.
let active = 0; const waiting = [];
const acquire = (priority) => new Promise((r) => { if (active < 2) { active++; r(); } else if (priority) waiting.unshift(r); else waiting.push(r); });
const release = () => { const next = waiting.shift(); if (next) next(); else active--; };
const inflight = new Map();
function once(key, fn, priority = false) {
  const fullKey = `${currentWorkspace().key}:${key}`;
  if (inflight.has(fullKey)) return inflight.get(fullKey);
  const p = (async () => { await acquire(priority); try { return await fn(); } finally { release(); inflight.delete(fullKey); } })();
  inflight.set(fullKey, p);
  return p;
}
const scaleFilter = (max) => `scale='min(${max},iw)':'min(${max},ih)':force_original_aspect_ratio=decrease`;

export const needsThumb = (a) => a?.kind === 'image' && !/gif/.test(a.mime || '') && (!a.width || !a.height || a.width > THUMB_MAX || a.height > THUMB_MAX || a.bytes > 2.5e6);
export const thumbFile = (id) => path.join(thumbDir(), `${id}.jpg`);

// Path of a JPEG thumbnail for this image asset, created on first use; null = use the original.
export async function ensureThumb(asset, srcPath) {
  if (!needsThumb(asset)) return null;
  const out = thumbFile(asset.id);
  if (fs.existsSync(out)) return out;
  if (!hasFfmpeg()) return null;
  return once(`t:${asset.id}`, async () => {
    if (fs.existsSync(out)) return out;
    fs.mkdirSync(thumbDir(), { recursive: true });
    const tmp = `${out}.${process.pid}.tmp.jpg`;
    try {
      await runFfmpeg(['-y', '-v', 'error', '-i', srcPath, '-vf', scaleFilter(THUMB_MAX), '-frames:v', '1', '-q:v', '4', tmp], undefined, 60000);
      fs.renameSync(tmp, out);
      return out;
    } catch { fs.rmSync(tmp, { force: true }); return null; }
  });
}

// Bytes to send for a reference image: the original, or a 2048 px copy when it is huge
// (8K images of 40 MB time out or are refused once base64-encoded). PNG/WebP sources stay PNG
// so transparency survives; JPEG sources become a high-quality JPEG.
export async function referenceBytes(asset, srcPath, signal) {
  const ext = path.extname(asset.file).slice(1).toLowerCase();
  const heavy = asset.kind === 'image' && (asset.width > REF_MAX || asset.height > REF_MAX || asset.bytes > 8e6);
  if (!heavy || !hasFfmpeg()) return { buf: fs.readFileSync(srcPath), mime: asset.mime, ext };
  const keepAlpha = /png|webp/.test(asset.mime || '');
  const outExt = keepAlpha ? 'png' : 'jpg';
  const out = path.join(refDir(), `${asset.id}-${REF_MAX}.${outExt}`);
  const ok = fs.existsSync(out) || await once(`r:${asset.id}`, async () => {
    fs.mkdirSync(refDir(), { recursive: true });
    const tmp = `${out}.${process.pid}.tmp.${outExt}`;
    const args = ['-y', '-v', 'error', '-i', srcPath, '-vf', scaleFilter(REF_MAX), '-frames:v', '1', ...(keepAlpha ? [] : ['-q:v', '2']), tmp];
    try { await runFfmpeg(args, signal, 120000); fs.renameSync(tmp, out); return true; } catch { fs.rmSync(tmp, { force: true }); return false; }
  }, true);
  if (!ok) return { buf: fs.readFileSync(srcPath), mime: asset.mime, ext };
  return { buf: fs.readFileSync(out), mime: keepAlpha ? 'image/png' : 'image/jpeg', ext: outExt };
}

export function removeDerived(assetId) {
  fs.rmSync(thumbFile(assetId), { force: true });
  for (const e of ['jpg', 'png']) fs.rmSync(path.join(refDir(), `${assetId}-${REF_MAX}.${e}`), { force: true });
  for (const f of [`${assetId}-v720.mp4`, `${assetId}-a.mp3`]) fs.rmSync(path.join(refDir(), f), { force: true });
}

// ------------------------------------------------------------------ probing + reference copies + video tools
let ffprobe = null;
export function hasFfprobe() {
  if (ffprobe === null) { try { ffprobe = spawnSync('ffprobe', ['-version'], { timeout: 8000, windowsHide: true }).status === 0; } catch { ffprobe = false; } }
  return ffprobe;
}
// { duration (s), width, height, hasVideo, hasAudio, vcodec, acodec, format, rotation } or null without ffprobe.
// width / height are the DISPLAYED size (a portrait phone video stored 1920x1080 with a 90° rotation is 1080x1920).
export async function probeMedia(file, signal, timeoutMs = 30000) {
  const info = await probeRaw(file, signal, timeoutMs);
  if (info && !info.duration && (info.hasVideo || info.hasAudio)) info.duration = await measureDuration(file, signal).catch(() => null);
  return info;
}
// Duration read by remuxing to nowhere (no decoding): for files whose header has none.
function measureDuration(file, signal, timeoutMs = 120000) {
  if (!hasFfmpeg()) return Promise.resolve(null);
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-nostdin', '-i', file, '-map', '0', '-c', 'copy', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    const kill = () => { try { p.kill(); } catch { /* gone */ } };
    const timer = setTimeout(kill, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
    p.on('close', () => {
      clearTimeout(timer); signal?.removeEventListener('abort', kill);
      const all = [...err.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
      const d = all ? Number(all[1]) * 3600 + Number(all[2]) * 60 + Number(all[3]) : 0;
      resolve(d > 0 ? d : null);
    });
  });
}
function probeRaw(file, signal, timeoutMs) {
  if (!hasFfprobe()) return Promise.resolve(null);
  return new Promise((resolve) => {
    const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,width,height:stream_tags=rotate:stream_side_data=rotation', '-of', 'json', file], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    const kill = () => { try { p.kill(); } catch { /* gone */ } };
    const timer = setTimeout(kill, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
    p.on('close', () => {
      clearTimeout(timer); signal?.removeEventListener('abort', kill);
      try {
        const j = JSON.parse(out); const st = j.streams || [];
        const v = st.find((s) => s.codec_type === 'video'); const a = st.find((s) => s.codec_type === 'audio');
        const rot = Number(v?.side_data_list?.find((x) => x.rotation !== undefined)?.rotation ?? v?.tags?.rotate ?? 0) || 0;
        const turned = Math.abs(rot) % 180 === 90;
        resolve({ duration: Number(j.format?.duration) || null, width: (turned ? v?.height : v?.width) || null, height: (turned ? v?.width : v?.height) || null, rotation: rot, hasVideo: !!v, hasAudio: !!a, vcodec: v?.codec_name || null, acodec: a?.codec_name || null, format: j.format?.format_name || '' });
      } catch { resolve(null); }
    });
  });
}

// Reference video sent to a provider: the original when it is a light H.264 MP4, otherwise a 720p H.264/AAC
// copy (kept in refcache). Providers document MP4/MOV H.264; heavy 4K files time out or are refused.
export const REF_VIDEO_MAX_BYTES = 50e6;
export async function referenceVideo(asset, srcPath, signal) {
  const info = await probeMedia(srcPath, signal);
  const light = /mp4/.test(asset.mime || '') && asset.bytes <= REF_VIDEO_MAX_BYTES && (!info || (info.vcodec === 'h264' && Math.max(info.width || 0, info.height || 0) <= 1920));
  if (light || !hasFfmpeg()) return { buf: fs.readFileSync(srcPath), mime: asset.mime, ext: path.extname(asset.file).slice(1).toLowerCase(), info };
  const out = path.join(refDir(), `${asset.id}-v720.mp4`);
  const ok = fs.existsSync(out) || await once(`v:${asset.id}`, async () => {
    fs.mkdirSync(refDir(), { recursive: true });
    const tmp = `${out}.${process.pid}.tmp.mp4`;
    const args = ['-y', '-v', 'error', '-i', srcPath, '-vf', `${scaleFilter(1280)},scale=trunc(iw/2)*2:trunc(ih/2)*2`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', ...(info?.hasAudio === false ? ['-an'] : ['-c:a', 'aac', '-b:a', '128k']), '-movflags', '+faststart', tmp];
    try { await runFfmpeg(args, signal, 15 * 60000); fs.renameSync(tmp, out); return true; } catch { fs.rmSync(tmp, { force: true }); return false; }
  }, true);
  if (!ok) return { buf: fs.readFileSync(srcPath), mime: asset.mime, ext: path.extname(asset.file).slice(1).toLowerCase(), info };
  return { buf: fs.readFileSync(out), mime: 'video/mp4', ext: 'mp4', info: await probeMedia(out, signal) };
}
// Reference audio: MP3/WAV as is (documented formats), anything else -> MP3 192 kb/s.
export async function referenceAudio(asset, srcPath, signal) {
  const ext = path.extname(asset.file).slice(1).toLowerCase();
  if ((/mpeg|wav/.test(asset.mime || '') && asset.bytes <= 15e6) || !hasFfmpeg()) return { buf: fs.readFileSync(srcPath), mime: asset.mime, ext };
  const out = path.join(refDir(), `${asset.id}-a.mp3`);
  const ok = fs.existsSync(out) || await once(`a:${asset.id}`, async () => {
    fs.mkdirSync(refDir(), { recursive: true });
    const tmp = `${out}.${process.pid}.tmp.mp3`;
    try { await runFfmpeg(['-y', '-v', 'error', '-i', srcPath, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', tmp], signal, 5 * 60000); fs.renameSync(tmp, out); return true; } catch { fs.rmSync(tmp, { force: true }); return false; }
  }, true);
  if (!ok) return { buf: fs.readFileSync(srcPath), mime: asset.mime, ext };
  return { buf: fs.readFileSync(out), mime: 'audio/mpeg', ext: 'mp3' };
}

// Video tools (« Outils vidéo »): one ffmpeg operation -> bytes of a new file. Times in seconds.
const ts = (s) => (Math.max(0, Number(s) || 0)).toFixed(3);
export async function deriveMedia(op, { src, duration, t, start, end, audioSrc, mix = false, inputs = [] }, signal) {
  if (!hasFfmpeg()) throw new Error('ffmpeg est introuvable : installe-le pour utiliser les outils vidéo.');
  fs.mkdirSync(refDir(), { recursive: true });
  const tmpBase = path.join(refDir(), `derive-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const run = async (args, ext, ms = 10 * 60000) => {
    const out = `${tmpBase}.${ext}`;
    try { await runFfmpeg(['-y', '-v', 'error', ...args, out], signal, ms); return fs.readFileSync(out); } finally { fs.rmSync(out, { force: true }); }
  };
  const enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
  if (op === 'frame') {
    if (t === 'last') return { buf: await run(['-sseof', '-0.6', '-i', src, '-update', '1', '-q:v', '2'], 'png'), ext: 'png', kind: 'image' };
    return { buf: await run([...(t && t !== 'first' ? ['-ss', ts(t)] : []), '-i', src, '-frames:v', '1'], 'png'), ext: 'png', kind: 'image' };
  }
  if (op === 'segment') {
    const a = Math.max(0, Number(start) || 0); const b = Math.min(Number(end) || duration || a + 1, duration || Infinity);
    if (!(b > a)) throw new Error('Segment vide : la fin doit être après le début.');
    return { buf: await run(['-ss', ts(a), '-i', src, '-t', ts(b - a), ...enc, '-c:a', 'aac', '-b:a', '160k'], 'mp4'), ext: 'mp4', kind: 'video' };
  }
  if (op === 'audio') {
    const info = await probeMedia(src, signal);
    if (info && !info.hasAudio) throw new Error('Cette vidéo n’a pas de piste son à extraire.');
    const a = Math.max(0, Number(start) || 0); const b = Number(end) || 0;
    return { buf: await run([...(a ? ['-ss', ts(a)] : []), '-i', src, ...(b > a ? ['-t', ts(b - a)] : []), '-vn', '-c:a', 'libmp3lame', '-b:a', '192k'], 'mp3'), ext: 'mp3', kind: 'audio' };
  }
  if (op === 'mute') return { buf: await run(['-i', src, '-c:v', 'copy', '-an', '-movflags', '+faststart'], 'mp4'), ext: 'mp4', kind: 'video' };
  if (op === 'mux') { // replace (or mix with) the soundtrack
    const info = await probeMedia(src, signal);
    const args = mix && info?.hasAudio
      ? ['-i', src, '-i', audioSrc, '-filter_complex', '[0:a][1:a]amix=inputs=2:duration=first:dropout_transition=2[a]', '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart']
      : ['-i', src, '-i', audioSrc, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart'];
    return { buf: await run(args, 'mp4'), ext: 'mp4', kind: 'video' };
  }
  if (op === 'concat') { // scenes end to end: same size/fps as the first clip, silent track added where missing
    if (inputs.length < 2) throw new Error('Choisis au moins deux vidéos à assembler.');
    const first = await probeMedia(inputs[0], signal);
    const W = (first?.width || 1280) & ~1; const H = (first?.height || 720) & ~1;
    const parts = [];
    try {
      for (let i = 0; i < inputs.length; i++) {
        const info = await probeMedia(inputs[i], signal);
        const out = `${tmpBase}-p${i}.mp4`;
        const audio = info?.hasAudio ? ['-map', '0:v:0', '-map', '0:a:0'] : ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000', '-map', '0:v:0', '-map', '1:a:0', '-shortest'];
        await runFfmpeg(['-y', '-v', 'error', '-i', inputs[i], ...audio, '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,fps=24,format=yuv420p`, ...enc, '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2', out], signal, 20 * 60000);
        parts.push(out);
      }
      const list = `${tmpBase}-list.txt`;
      fs.writeFileSync(list, parts.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
      try { return { buf: await run(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart'], 'mp4'), ext: 'mp4', kind: 'video' }; } finally { fs.rmSync(list, { force: true }); }
    } finally { for (const p of parts) fs.rmSync(p, { force: true }); }
  }
  throw new Error(`Opération inconnue : ${op}`);
}
