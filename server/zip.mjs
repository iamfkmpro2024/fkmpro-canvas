// Minimal ZIP reader (no dependency): central directory listing + stored / deflate entries.
// Only what skill import needs — files are never extracted to disk, so entry names are never used as paths.
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

// Lists files in a ZIP archive (name, compression method, sizes, offset). Throws on invalid archives.
export function listZipEntries(buf, { maxEntries = 2000 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('Fichier ZIP invalide ou vide.');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Fichier ZIP invalide (répertoire introuvable).');
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOff === 0xffffffff || cdSize === 0xffffffff) throw new Error('ZIP64 non pris en charge.');
  if (total > maxEntries) throw new Error(`Trop de fichiers dans le ZIP (${maxEntries} max).`);
  if (cdOff + cdSize > buf.length) throw new Error('Fichier ZIP tronqué ou corrompu.');
  const entries = [];
  let p = cdOff;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CD_SIG) throw new Error('Fichier ZIP corrompu (répertoire illisible).');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > buf.length) throw new Error('Fichier ZIP corrompu (nom illisible).');
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    p += 46 + nameLen + extraLen + commentLen;
    if (compSize === 0xffffffff || size === 0xffffffff || localOff === 0xffffffff) throw new Error('ZIP64 non pris en charge.');
    entries.push({ name, method, compSize, size, localOff, encrypted: !!(flags & 1) });
  }
  return entries;
}

// Reads one entry as a Buffer, refusing anything bigger than maxBytes (zip bomb protection).
export function readZipEntry(buf, e, { maxBytes = 1024 * 1024 } = {}) {
  if (e.encrypted) throw new Error('ZIP protégé par mot de passe');
  if (e.size > maxBytes || e.compSize > maxBytes) throw new Error(`fichier trop gros (${Math.round(e.size / 1024)} Ko)`);
  if (e.method !== 0 && e.method !== 8) throw new Error(`compression non gérée (méthode ${e.method})`);
  const off = e.localOff;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== LFH_SIG) throw new Error('archive corrompue');
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const start = off + 30 + nameLen + extraLen;
  const end = start + e.compSize;
  if (end > buf.length) throw new Error('archive tronquée');
  const raw = buf.subarray(start, end);
  if (e.method === 0) return Buffer.from(raw);
  try { return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes }); }
  catch (err) { throw new Error(err?.code === 'ERR_BUFFER_TOO_LARGE' ? 'fichier trop gros après décompression' : 'archive corrompue'); }
}
