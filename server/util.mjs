// Shared helpers for the Videowise local server (no external dependencies).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}
// Error coming back from a provider. retryable = worth another try later (429, 503...).
export class ProviderError extends Error {
  constructor(message, { status = 0, retryable = false, ambiguous = false, retryAfter = 0 } = {}) {
    super(message); this.status = status; this.retryable = retryable; this.ambiguous = ambiguous; this.retryAfter = retryAfter;
  }
}

export const now = () => Date.now();
export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
}
export const uuid = () => crypto.randomUUID();
export const isSafeId = (s) => typeof s === 'string' && /^[a-z]{1,8}_[a-z0-9]{6,40}$/i.test(s);

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('aborted'));
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal.reason || new Error('aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Remove anything that looks like a secret before a message is logged or sent to the browser.
const secrets = new Set();
export function registerSecret(s) { if (s && s.length >= 12) secrets.add(s); }
export function scrub(text) {
  let s = String(text ?? '');
  for (const k of secrets) s = s.split(k).join('sk-***');
  return s.replace(/([?&]X-Amz-(?:Signature|Credential)=)[^&\s"']+/gi, '$1***').replace(/sk-guagu-[a-f0-9]{8,}/gi, 'sk-guagu-***').replace(/\bsk-[A-Za-z0-9_-]{12,}/g, 'sk-***').replace(/Bearer\s+[A-Za-z0-9._-]{12,}/g, 'Bearer ***');
}

// ---------------------------------------------------------------- file types
export function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  const ascii = (a, b) => buf.toString('latin1', a, b);
  if (buf[0] === 0x89 && ascii(1, 4) === 'PNG') return { kind: 'image', ext: 'png', mime: 'image/png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { kind: 'image', ext: 'jpg', mime: 'image/jpeg' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { kind: 'image', ext: 'webp', mime: 'image/webp' };
  if (ascii(0, 4) === 'GIF8') return { kind: 'image', ext: 'gif', mime: 'image/gif' };
  if (ascii(4, 8) === 'ftyp') {
    if (isHeic(buf)) return null;
    const brand = ascii(8, 12);
    if (/^(M4A |M4B )/.test(brand)) return { kind: 'audio', ext: 'm4a', mime: 'audio/mp4' };
    if (/^(qt  )/.test(brand)) return { kind: 'video', ext: 'mov', mime: 'video/quicktime' };
    if (/^(avif|avis)/.test(brand)) return { kind: 'image', ext: 'avif', mime: 'image/avif' };
    return { kind: 'video', ext: 'mp4', mime: 'video/mp4' };
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { kind: 'video', ext: 'webm', mime: 'video/webm' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return { kind: 'audio', ext: 'wav', mime: 'audio/wav' };
  if (ascii(0, 4) === 'OggS') return { kind: 'audio', ext: 'ogg', mime: 'audio/ogg' };
  if (ascii(0, 4) === 'fLaC') return { kind: 'audio', ext: 'flac', mime: 'audio/flac' };
  if (ascii(0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe6) === 0xe2)) return { kind: 'audio', ext: 'mp3', mime: 'audio/mpeg' };
  if (buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return { kind: 'audio', ext: 'aac', mime: 'audio/aac' }; // ADTS AAC
  return null;
}
// iPhone photos (HEIC / HEIF): same "ftyp" box as MP4, never to be stored as a video.
export function isHeic(buf) {
  if (!buf || buf.length < 16 || buf.toString('latin1', 4, 8) !== 'ftyp') return false;
  const major = buf.toString('latin1', 8, 12);
  if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs)$/.test(major)) return true;
  return /^(mif1|msf1)$/.test(major) && !buf.toString('latin1', 16, Math.min(buf.length, 64)).includes('avif');
}
export const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8', ico: 'image/x-icon', txt: 'text/plain; charset=utf-8', woff2: 'font/woff2', map: 'application/json',
  wasm: 'application/wasm', ttf: 'font/ttf', aac: 'audio/aac',
};

// Image pixel size from the file header (PNG / JPEG / WEBP / GIF) — used for node aspect ratios.
export function imageSize(buf) {
  try {
    const t = sniff(buf);
    if (!t || t.kind !== 'image') return null;
    if (t.ext === 'png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (t.ext === 'gif') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (t.ext === 'webp') {
      const chunk = buf.toString('latin1', 12, 16);
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') { const b = buf.readUInt32LE(21); return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; }
      if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
    if (t.ext === 'jpg') {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
  } catch { /* unknown layout */ }
  return null;
}

// ------------------------------------------------------------------ files
export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
// Like readJson, but a file that exists and cannot be parsed is moved aside (kept for recovery)
// instead of being silently replaced by an empty list on the next write.
export function readJsonSafe(file, fallback) {
  let raw;
  for (let i = 0; ; i++) {
    try { raw = fs.readFileSync(file, 'utf8'); break; } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return fallback; // really missing: start empty
      // locked (antivirus, backup, OneDrive placeholder…): wait, never start from an empty list that would overwrite it
      if (i >= 10) throw new Error(`Lecture impossible de ${path.basename(file)} (${e.code || e.message}) : le fichier est peut-être verrouillé par un antivirus ou une sauvegarde. Rien n’a été modifié ; réessaie dans un instant.`);
      const t = Date.now() + 100 * (i + 1); while (Date.now() < t) { /* short wait */ }
    }
  }
  try { return JSON.parse(raw); } catch {
    const aside = `${file}.illisible-${Date.now()}`;
    try { fs.renameSync(file, aside); } catch { /* keep going with the fallback */ }
    console.error(`[stockage] ${path.basename(file)} est illisible : mis de côté sous ${path.basename(aside)}`);
    return fallback;
  }
}
export function writeJsonAtomic(file, data) { writeTextAtomic(file, JSON.stringify(data, null, 1)); }
export function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600); // new data files (settings, keys, canvases) stay private to the user
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } // on disk before the rename (power cut)
  for (let i = 0; ; i++) { // Windows: antivirus / indexer may hold the target for a moment
    try { fs.renameSync(tmp, file); return; } catch (e) { if (i >= 5) { try { fs.unlinkSync(tmp); } catch {} throw e; } const t = Date.now() + 40 * (i + 1); while (Date.now() < t) { /* spin */ } }
  }
}
// Same as dirSize, without blocking the server (thousands of files on a cold disk take seconds).
export async function dirSizeAsync(dir) {
  let total = 0; let count = 0;
  const walk = async (d) => {
    let entries = [];
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else { try { total += (await fs.promises.stat(p)).size; count++; } catch { /* gone */ } }
    }
  };
  await walk(dir);
  return { bytes: total, files: count };
}
export function dirSize(dir) {
  let total = 0; let count = 0;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { try { total += fs.statSync(p).size; count++; } catch {} }
    }
  };
  walk(dir);
  return { bytes: total, files: count };
}

export function slug(s, max = 40) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).toLowerCase();
}

// Public https URL check before the server downloads a provider result.
export function isPublicHttpsUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:') return false;
    const h = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || /\.(localhost|local|internal|lan|home)$/.test(h)) return false;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
      const [a, b] = h.split('.').map(Number);
      if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
    }
    if (h.includes(':')) return false; // raw IPv6: refuse
    return true;
  } catch { return false; }
}

export async function downloadBinary(url, { maxBytes = 600 * 1024 * 1024, timeoutMs = 180000, headers = {}, signal } = {}) {
  if (!isPublicHttpsUrl(url)) throw new ProviderError('Adresse de résultat refusée (https public uniquement)');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), timeoutMs);
  const onAbort = () => ctrl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    let r; let at = url;
    for (let hop = 0; ; hop++) {
      r = await fetch(at, { headers: hop ? {} : headers, signal: ctrl.signal, redirect: 'manual' });
      if (r.status < 300 || r.status >= 400 || !r.headers.get('location')) break;
      if (hop >= 5) throw new ProviderError('Téléchargement du résultat : trop de redirections');
      at = new URL(r.headers.get('location'), at).href;
      if (!isPublicHttpsUrl(at)) throw new ProviderError('Adresse de résultat refusée après redirection (https public uniquement)');
      r.body?.cancel().catch(() => {});
    }
    if (!r.ok) throw new ProviderError(`Téléchargement du résultat : HTTP ${r.status}`, { status: r.status, retryable: r.status >= 500 || r.status === 429 });
    const len = Number(r.headers.get('content-length') || 0);
    if (len && len > maxBytes) throw new ProviderError('Résultat trop volumineux');
    const chunks = []; let total = 0;
    for await (const c of r.body) { total += c.length; if (total > maxBytes) { ctrl.abort(new Error('trop volumineux')); throw new ProviderError('Résultat trop volumineux'); } chunks.push(Buffer.from(c)); }
    return Buffer.concat(chunks);
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(`Téléchargement du résultat impossible : ${scrub(e?.cause?.message || e?.message || e)}`, { retryable: true });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Download a result that is ALREADY generated (and billed): retry the download itself a few times, then fail with a
// non-retryable error so that callers never answer a lost download by ordering (and paying for) a new generation.
export async function downloadResult(url, opts = {}, { attempts = 4, what = 'résultat' } = {}) {
  for (let i = 1; ; i++) {
    try { return await downloadBinary(url, opts); } catch (e) {
      if (opts.signal?.aborted) throw e;
      const permanent = e instanceof ProviderError && !e.retryable && e.status && e.status < 500 && e.status !== 429;
      if (permanent || i >= attempts) {
        throw new ProviderError(`Le ${what} a été généré (et sans doute facturé) mais son téléchargement a échoué : ${e.message}. Réessaie « Vérifier » plus tard ou récupère-le dans l’historique du fournisseur.`, { status: e.status, retryable: false });
      }
      await sleep(i * 5000, opts.signal);
    }
  }
}

export function parseDataUrl(s) {
  const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(String(s || ''));
  return m ? { mime: m[1], buf: Buffer.from(m[2], 'base64') } : null;
}
export const toDataUrl = (buf, mime) => `data:${mime};base64,${buf.toString('base64')}`;

// Greatest-common-divisor ratio of a "WxH" size, e.g. "1920x1080" -> "16:9".
export function ratioOf(w, h) {
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const d = gcd(w, h) || 1;
  return `${w / d}:${h / d}`;
}
