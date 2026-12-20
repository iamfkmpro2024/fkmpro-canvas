// "Démo" provider: free, offline, instant results to try the canvas without spending credits.
import zlib from 'node:zlib';
import { assetPath, getAsset } from '../store.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sleep, ProviderError } from '../util.mjs';
import { IMAGE_RATIOS, VIDEO_RATIOS } from '../models.mjs';
import { hasFfmpeg, runFfmpeg } from '../media.mjs';
export { hasFfmpeg };

// --- tiny PNG encoder (RGB, filter 0)
function png(width, height, rgb) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (width * 3 + 1)] = 0; rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3); }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}
const FONT = {
  A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30], C: [14, 17, 16, 16, 16, 17, 14], D: [30, 17, 17, 17, 17, 17, 30], E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16], G: [14, 17, 16, 23, 17, 17, 15], H: [17, 17, 17, 31, 17, 17, 17], I: [14, 4, 4, 4, 4, 4, 14], J: [7, 2, 2, 2, 2, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17], L: [16, 16, 16, 16, 16, 16, 31], M: [17, 27, 21, 21, 17, 17, 17], N: [17, 17, 25, 21, 19, 17, 17], O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16], Q: [14, 17, 17, 17, 21, 18, 13], R: [30, 17, 17, 30, 20, 18, 17], S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14], V: [17, 17, 17, 17, 17, 10, 4], W: [17, 17, 17, 21, 21, 21, 10], X: [17, 17, 10, 4, 10, 17, 17], Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31], 0: [14, 17, 19, 21, 25, 17, 14], 1: [4, 12, 4, 4, 4, 4, 14], 2: [14, 17, 1, 2, 4, 8, 31], 3: [31, 2, 4, 2, 1, 17, 14],
  4: [2, 6, 10, 18, 31, 2, 2], 5: [31, 16, 30, 1, 1, 17, 14], 6: [6, 8, 16, 30, 17, 17, 14], 7: [31, 1, 2, 4, 8, 8, 8], 8: [14, 17, 17, 14, 17, 17, 14],
  9: [14, 17, 17, 15, 1, 2, 12], ':': [0, 12, 12, 0, 12, 12, 0], '.': [0, 0, 0, 0, 0, 12, 12], '-': [0, 0, 0, 31, 0, 0, 0], ' ': [0, 0, 0, 0, 0, 0, 0],
};
function hash(s) { let h = 2166136261; for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function hsl(h, s, l) {
  const k = (n) => (n + h / 30) % 12; const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}
export function demoImage(prompt, ratio = '1:1', variant = 0, salt = '') {
  const [rw, rh] = ratio.split(':').map(Number);
  const long = 1024; const W = rw >= rh ? long : Math.round((long * rw) / rh); const H = rw >= rh ? Math.round((long * rh) / rw) : long;
  const h0 = hash(`${prompt}|${variant}|${salt}`);
  const c1 = hsl(h0 % 360, 0.55, 0.32); const c2 = hsl((h0 >> 9) % 360, 0.65, 0.58); const c3 = hsl((h0 >> 17) % 360, 0.7, 0.7);
  const rgb = Buffer.alloc(W * H * 3);
  const cx = W * (0.3 + ((h0 >> 3) % 40) / 100); const cy = H * (0.35 + ((h0 >> 5) % 30) / 100); const rad = Math.min(W, H) * 0.32;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const t = (x / W) * 0.6 + (y / H) * 0.4;
    let r = c1[0] + (c2[0] - c1[0]) * t; let g = c1[1] + (c2[1] - c1[1]) * t; let b = c1[2] + (c2[2] - c1[2]) * t;
    const d = Math.hypot(x - cx, y - cy);
    if (d < rad) { const k = 0.55 * (1 - d / rad); r += (c3[0] - r) * k; g += (c3[1] - g) * k; b += (c3[2] - b) * k; }
    if (((x + y) >> 5) % 9 === 0) { r *= 0.94; g *= 0.94; b *= 0.94; }
    const i = (y * W + x) * 3; rgb[i] = r; rgb[i + 1] = g; rgb[i + 2] = b;
  }
  const write = (text, scale0, y0) => {
    const chars = [...text]; const scale = Math.max(2, Math.min(scale0, Math.floor((W * 0.9) / Math.max(1, chars.length * 6)))); const w = chars.length * 6 * scale; let x0 = Math.round((W - w) / 2);
    for (const ch of chars) {
      const g = FONT[ch] || FONT[' '];
      for (let row = 0; row < 7; row++) for (let col = 0; col < 5; col++) if (g[row] & (16 >> col)) {
        for (let yy = 0; yy < scale; yy++) for (let xx = 0; xx < scale; xx++) {
          const px = x0 + col * scale + xx; const py = y0 + row * scale + yy;
          if (px >= 0 && px < W && py >= 0 && py < H) { const i = (py * W + px) * 3; rgb[i] = 255; rgb[i + 1] = 255; rgb[i + 2] = 255; }
        }
      }
      x0 += 6 * scale;
    }
  };
  const words = String(prompt).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9 :.-]/g, ' ').split(/\s+/).filter(Boolean);
  const big = Math.max(4, Math.floor(Math.min(W, H) / 70));
  write('DEMO', big * 2, Math.round(H * 0.12));
  const line1 = words.slice(0, 3).join(' ').slice(0, 22); const line2 = words.slice(3, 6).join(' ').slice(0, 22);
  write(line1, big, Math.round(H * 0.5)); write(line2, big, Math.round(H * 0.5) + big * 9);
  write(`${ratio} - V${variant + 1}`, Math.max(3, Math.round(big * 0.7)), H - big * 10);
  return png(W, H, rgb);
}

export async function catalog() {
  const v = hasFfmpeg();
  return {
    ok: true,
    models: [
      { kind: 'image', model: 'demo-image', label: 'Démo image (gratuit)', description: 'Image de test générée localement, sans IA ni crédit.', price: { amount: 0, per: 'image', unit: 'cr' }, caps: { family: 'demo', ratios: IMAGE_RATIOS, resolutions: ['1K'], counts: [1, 2, 4], maxRefs: 8 } },
      ...(v ? [{ kind: 'video', model: 'demo-video', label: 'Démo vidéo (gratuit)', description: 'Mire de test (ffmpeg), sans IA ni crédit.', price: { amount: 0, per: 'call', unit: 'cr' }, caps: { family: 'demo', engine: 'demo', ratios: VIDEO_RATIOS, resolutions: ['720p'], seconds: { min: 2, max: 8, step: 1, def: 3 }, maxRefs: 30, refs: { image: { max: 30, mode: 'reference' }, video: { max: 10 }, audio: { max: 10 }, total: null, mediaTotalSec: null, minImages: 0, firstFrame: 'api', firstFrameExclusive: false, lastFrame: 'api', transport: 'none', noDuplicates: true }, audioOut: 'native', promptMax: 20000, billing: { per: 'call' }, verified: { fields: 'Simulation locale : rien n’est envoyé.' } } }] : []),
      { kind: 'text', model: 'demo-text', label: 'Démo texte (gratuit)', description: 'Réponse fictive pour tester le flux.', price: { amount: 0, per: 'call', unit: 'cr' }, caps: { vision: true } },
    ],
  };
}
export async function image(job, ctx) {
  const n = Math.max(1, Math.min(4, Number(job.params.count) || 1));
  const out = [];
  for (let i = 0; i < n; i++) {
    await sleep(700 + Math.random() * 700, ctx.signal);
    out.push(demoImage(job.prompt, job.params.ratio || '1:1', i, job.id));
    ctx.update({ progress: Math.round(((i + 1) / n) * 100) });
  }
  return out;
}
export async function video(job, ctx) {
  if (!hasFfmpeg()) throw new ProviderError('La démo vidéo a besoin de ffmpeg dans le PATH.');
  const [rw, rh] = String(job.params.ratio || '16:9').split(':').map(Number);
  const W = rw >= rh ? 1280 : Math.round((720 * rw) / rh / 2) * 2; const H = rw >= rh ? Math.round((1280 * rh) / rw / 2) * 2 : 1280;
  const secs = Math.max(2, Math.min(8, Number(job.params.seconds) || 3));
  const items = ctx.items || [];
  const n = (k) => items.filter((i) => i.kind === k).length;
  const got = items.length ? ` — ${items.length} référence${items.length > 1 ? 's' : ''} reçue${items.length > 1 ? 's' : ''} (${n('image')} image, ${n('video')} vidéo, ${n('audio')} audio)` : '';
  for (let p = 10; p <= 60; p += 25) { ctx.update({ progress: p, statusText: `Démo : rendu ${p} %${got}` }); await sleep(600, ctx.signal); }
  const out = path.join(os.tmpdir(), `fkm-demo-${job.id}.mp4`);
  // A connected audio reference becomes the soundtrack: the demo proves the reference really reached the « provider ».
  const audio = items.find((i) => i.kind === 'audio');
  const audioIn = audio ? ['-i', assetPath(getAsset(audio.assetId))] : ['-f', 'lavfi', '-i', `sine=frequency=330:duration=${secs}`];
  const base = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${W}x${H}:rate=24:duration=${secs}`, ...audioIn, '-map', '0:v', '-map', '1:a', '-t', String(secs), '-shortest', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart'];
  try { await runFfmpeg([...base, '-c:v', 'libx264', '-preset', 'veryfast', out], ctx.signal); }
  catch { await runFfmpeg([...base, '-c:v', 'mpeg4', '-q:v', '4', out], ctx.signal); }
  const buf = fs.readFileSync(out); fs.rmSync(out, { force: true });
  return [buf];
}
export async function text(job, ctx) {
  await sleep(900, ctx.signal);
  const p = String(job.prompt || '').trim();
  if (job.mode === 'storyboard') {
    const n = job.shots || 3;
    return JSON.stringify({ shots: Array.from({ length: n }, (_, i) => ({ title: `Plan ${i + 1}`, prompt: `Démo — plan ${i + 1} sur ${n} : ${p.slice(0, 160)}${i === 0 ? ' (plan large d’ouverture)' : i === n - 1 ? ' (plan final, gros plan)' : ' (plan moyen)'}` })) });
  }
  if (job.mode === 'enhance') return `${p}\n\nCinematic composition, natural soft light, realistic textures, rich details, professional photography, sharp focus. (démo : réécriture fictive)`;
  return `✦ Réponse de démonstration\n\nTu as demandé : « ${p.slice(0, 400)} »\n\nAvec un vrai modèle texte (GoodAPI GPT-5.6, GPT-6…), la réponse apparaîtrait ici. Choisis un modèle dans le sélecteur pour obtenir un vrai texte.`;
}
export async function test() { return { ok: true, message: `Démo prête${hasFfmpeg() ? ' (images, vidéos, texte)' : ' (images, texte — vidéo : installe ffmpeg)'}` }; }
export default { name: 'demo', label: 'Démo', type: 'demo', catalog, image, video, text, test };
