// Multimodal references shared by the browser and the server (pure functions, no Node or DOM API):
// roles of a connected image / video / audio, checks against a model's real capabilities, and the
// translation of @mentions into the format the provider expects.

export const KINDS = ['image', 'video', 'audio'];
export const KIND_FR = { image: 'image', video: 'vidéo', audio: 'audio' };
const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;

// Roles offered per kind. `api` = sent as a dedicated field by providers that have one; every other role
// is sent as a plain reference and its meaning is written into the prompt (`hint`, for the model).
export const REF_ROLES = {
  image: [
    { id: 'auto', label: 'Auto', hint: 'visual reference', desc: 'Le modèle l’utilise à sa façon (une image seule sert en général d’image de départ).' },
    { id: 'identity', label: 'Identité', hint: 'identity reference: keep exactly this person (face, body, age, skin tone)' },
    { id: 'face', label: 'Visage', hint: 'face reference: keep exactly this face' },
    { id: 'outfit', label: 'Tenue', hint: 'outfit reference: same clothes and accessories' },
    { id: 'set', label: 'Décor', hint: 'set reference: same room or location, same layout' },
    { id: 'environment', label: 'Environnement', hint: 'environment reference: same surroundings and atmosphere' },
    { id: 'prop', label: 'Accessoire', hint: 'prop reference: exactly this object' },
    { id: 'style', label: 'Style', hint: 'style reference: match the look, colour grading and rendering' },
    { id: 'composition', label: 'Composition', hint: 'composition reference: match the framing and layout' },
    { id: 'continuity', label: 'Continuité', hint: 'continuity frame: this shot follows right after this image (same place, light and characters)' },
    { id: 'first_frame', label: 'Première image', api: 'first_frame', hint: 'opening frame: the video starts exactly on this image' },
    { id: 'last_frame', label: 'Dernière image', api: 'last_frame', hint: 'closing frame: the video ends exactly on this image' },
  ],
  video: [
    { id: 'auto', label: 'Auto', hint: 'video reference' },
    { id: 'motion', label: 'Mouvement', hint: 'motion reference: reproduce this movement' },
    { id: 'camera', label: 'Caméra', hint: 'camera reference: reproduce this camera movement and framing' },
    { id: 'performance', label: 'Performance', hint: 'performance reference: same acting, expressions and gestures' },
    { id: 'action', label: 'Action', hint: 'action reference: same action and choreography' },
    { id: 'style', label: 'Style', hint: 'style reference: same look and grading' },
    { id: 'edit', label: 'Vidéo à modifier', hint: 'video to edit: keep it and apply only the requested changes' },
    { id: 'previous', label: 'Scène précédente', hint: 'previous shot: this new shot continues directly from its end' },
    { id: 'extend', label: 'Extension', hint: 'video to extend: continue it seamlessly from its last frame' },
    { id: 'continuity', label: 'Continuité', hint: 'continuity reference: same characters, set, light and colours' },
  ],
  audio: [
    { id: 'auto', label: 'Auto', hint: 'audio reference' },
    { id: 'voice', label: 'Voix', hint: 'voice reference: same voice timbre for this character' },
    { id: 'dialogue', label: 'Dialogue', hint: 'dialogue audio: the character speaks these exact words, lips in sync' },
    { id: 'narration', label: 'Narration', hint: 'narration / voice-over track' },
    { id: 'music', label: 'Musique', hint: 'music: use as the soundtrack' },
    { id: 'ambience', label: 'Ambiance', hint: 'ambience: background sound of the scene' },
    { id: 'sfx', label: 'SFX', hint: 'sound effects to place in the scene' },
    { id: 'rhythm', label: 'Rythme', hint: 'rhythm: cut and move on this beat' },
  ],
};
export const roleDef = (kind, id) => (REF_ROLES[kind] ? REF_ROLES[kind].find((r) => r.id === (id || 'auto')) || REF_ROLES[kind][0] : Object.values(REF_ROLES).flat().find((r) => r.id === id)) || null;
export const roleLabel = (kind, id) => roleDef(kind, id)?.label || 'Auto';

// Mentions: @Image2, @Video1 / @Vidéo1, @Audio1, or a custom alias such as @Rayane.
export const TAG_RE = /^(image|vid[ée]o|audio|texte)\d+$/i;
export function aliasProblem(alias) {
  const a = String(alias || '');
  if (!a) return null;
  if (a.length > 32) return '32 caractères au plus.';
  if (!/^\p{L}[\p{L}\p{N}_]*$/u.test(a)) return 'Lettres, chiffres et _ seulement, en commençant par une lettre (sans espace).';
  if (TAG_RE.test(a)) return 'Ce nom est réservé (Image1, Video1…) : choisis-en un autre.';
  return null;
}
const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// What a model does with a role: 'api' (dedicated field), 'prompt' (plain reference + meaning in the prompt)
// or 'none' (impossible — the generation is blocked, never sent while ignoring it).
export function roleSupport(caps, kind, role = 'auto') {
  const r = caps?.refs;
  if (!r) return { mode: 'none', reason: 'Capacités inconnues pour ce modèle.' };
  const slot = r[kind];
  if (!slot || !slot.max) return { mode: 'none', reason: `Ce modèle n’accepte pas de ${KIND_FR[kind]} de référence.` };
  if (kind === 'image' && slot.mode === 'start') {
    if (role === 'auto' || role === 'first_frame') return { mode: 'api', note: 'Image de départ de la vidéo.' };
    return { mode: 'none', reason: 'Ce modèle prend seulement une image de départ (pas de référence de personnage, de décor…).' };
  }
  if (role === 'first_frame') return r.firstFrame === 'api' ? { mode: 'api', note: r.firstFrameExclusive ? 'Doit être la seule image reliée.' : '' } : r.firstFrame === 'prompt' ? { mode: 'prompt', note: 'Pas de champ « première image » chez ce fournisseur : demandé dans le prompt, sans garantie.' } : { mode: 'none', reason: 'Pas de première image imposée sur ce modèle.' };
  if (role === 'last_frame') return r.lastFrame === 'api' ? { mode: 'api' } : r.lastFrame === 'prompt' ? { mode: 'prompt', note: 'Pas de champ « dernière image » chez ce fournisseur : demandé dans le prompt, sans garantie.' } : { mode: 'none', reason: 'Aucun palier de ce fournisseur n’accepte de dernière image imposée.' };
  if (role === 'auto') return { mode: 'api' };
  return { mode: 'prompt', note: 'Envoyée comme référence ; son rôle est précisé dans le prompt.' };
}

// Same file connected twice (edge + continuity sheet…) = one reference: providers refuse duplicates.
export function normalizeItems(items) {
  const out = []; const byId = new Map();
  for (const it of items || []) {
    if (!it?.assetId || !KINDS.includes(it.kind)) continue;
    const prev = byId.get(it.assetId);
    if (prev) {
      for (const a of [it.alias, ...(it.aliases || [])]) if (a && !prev.aliases.includes(a)) prev.aliases.push(a);
      for (const t of [it.tag, ...(it.tags || [])]) if (t && !prev.tags.includes(t)) prev.tags.push(t);
      if ((!prev.role || prev.role === 'auto') && it.role && it.role !== 'auto') prev.role = it.role;
      continue;
    }
    const n = { ...it, role: it.role || 'auto', aliases: [...new Set([it.alias, ...(it.aliases || [])].filter(Boolean))], tags: [...new Set([it.tag, ...(it.tags || [])].filter(Boolean))] };
    byId.set(it.assetId, n); out.push(n);
  }
  return out;
}

const fmtSec = (s) => `${Math.round(s * 10) / 10} s`;
// Checks a set of references against a model. Never drops anything: every problem is reported.
// items: [{ assetId, kind, role, alias(es), tag(s), duration (s), name }]
// strictDurations (server, just before paying): a reference whose duration could not be measured blocks the job
// when the model limits or bills durations, instead of being skipped.
export function checkRefs({ caps, label = 'Ce modèle', items, seconds, promptLength, storageReady = false, strictDurations = false }) {
  const errors = []; const warnings = []; const infos = [];
  const list = normalizeItems(items);
  const r = caps?.refs;
  const name = (it) => `@${it.aliases?.[0] || it.tags?.[0] || it.name || KIND_FR[it.kind]}`;
  const by = { image: list.filter((i) => i.kind === 'image'), video: list.filter((i) => i.kind === 'video'), audio: list.filter((i) => i.kind === 'audio') };
  if (!r) {
    if (list.length) errors.push(`${label} : capacités de référence inconnues, rien n’est envoyé à l’aveugle. Actualise le catalogue ou choisis un autre modèle.`);
    return { errors, warnings, infos, items: list, counts: { image: by.image.length, video: by.video.length, audio: by.audio.length } };
  }
  for (const k of KINDS) {
    const max = r[k]?.max || 0; const n = by[k].length;
    if (n > max) errors.push(max === 0 ? `${label} n’accepte pas de ${KIND_FR[k]} de référence : détache ${by[k].map(name).join(', ')} ou choisis un modèle qui en accepte.` : `${label} accepte au plus ${plural(max, KIND_FR[k])} de référence (${n} reliées) : détaches-en ${n - max}.`);
  }
  if (r.total && list.length > r.total) errors.push(`${label} accepte au plus ${r.total} références au total (${list.length} reliées).`);
  if (r.minImages && by.image.length < r.minImages) errors.push(`${label} exige au moins ${plural(r.minImages, 'image')} de référence.`);
  for (const k of ['video', 'audio']) if (r[k]?.min && by[k].length < r[k].min) errors.push(`${label} exige au moins ${plural(r[k].min, KIND_FR[k])} de référence.`);
  if (Array.isArray(r.anyOf)) for (const group of r.anyOf) {
    const kinds = (Array.isArray(group) ? group : []).filter((k) => KINDS.includes(k));
    if (kinds.length && !kinds.some((k) => (by[k]?.length || 0) > 0)) errors.push(`${label} exige au moins une référence : ${kinds.map((k) => KIND_FR[k] || k).join(' ou ')}.`);
  }
  if (r.video?.needsImage && by.video.length && !by.image.length) errors.push(`${label} : une vidéo de référence doit être accompagnée d’au moins une image de référence.`);
  // Roles
  for (const it of list) {
    const s = roleSupport(caps, it.kind, it.role);
    if (s.mode === 'none' && (r[it.kind]?.max || 0) >= 1) errors.push(`${name(it)} (${roleLabel(it.kind, it.role)}) : ${s.reason}`);
  }
  const firsts = by.image.filter((i) => i.role === 'first_frame'); const lasts = by.image.filter((i) => i.role === 'last_frame');
  if (firsts.length > 1) errors.push('Une seule « Première image » possible.');
  if (lasts.length > 1) errors.push('Une seule « Dernière image » possible.');
  if (firsts.length && r.firstFrame === 'api' && r.firstFrameExclusive && by.image.length > 1) errors.push(`${label} : la « Première image » doit être la seule image envoyée (le fournisseur refuse d’autres images avec elle) : retire les autres images ou donne à celle-ci un autre rôle (Auto, Identité, Continuité…).`);
  // Durations (seconds) of reference videos / audio
  for (const k of ['video', 'audio']) {
    const slot = r[k]; if (!slot || !by[k].length) continue;
    let total = 0; let unknown = 0;
    for (const it of by[k]) {
      const d = Number(it.duration);
      if (!d) { unknown++; continue; }
      total += d;
      if (slot.minSec && d < slot.minSec - 0.05) errors.push(`${name(it)} dure ${fmtSec(d)} : au moins ${slot.minSec} s pour ${label}.`);
      if (slot.maxSec && d > slot.maxSec + 0.05) errors.push(`${name(it)} dure ${fmtSec(d)} : au plus ${slot.maxSec} s pour ${label} — extrais un segment (Outils vidéo).`);
      if (k === 'video' && slot.notLongerThanOutput && seconds && d > seconds + 0.05) errors.push(`${name(it)} (${fmtSec(d)}) est plus longue que la vidéo demandée (${seconds} s) : ${label} l’interdit.`);
    }
    if (slot.totalSec && total > slot.totalSec + 0.05) errors.push(`${KIND_FR[k] === 'vidéo' ? 'Vidéos' : 'Audios'} de référence : ${fmtSec(total)} au total, ${slot.totalSec} s au plus pour ${label}.`);
    const limited = slot.minSec || slot.maxSec || slot.totalSec || (k === 'video' && (slot.notLongerThanOutput || caps.billing?.refVideoPerSecond)) || r.mediaTotalSec;
    if (unknown && strictDurations && limited) errors.push(`Durée illisible pour ${unknown} ${KIND_FR[k]}${unknown > 1 ? 's' : ''} de référence : ${label} limite ou facture cette durée. Ré-encode le fichier (Outils vidéo → extrait de la plage voulue) puis relie la copie.`);
    else if (unknown) warnings.push(`Durée inconnue pour ${unknown} ${KIND_FR[k]}${unknown > 1 ? 's' : ''} : vérifiée par le serveur avant l’envoi.`);
  }
  if (r.mediaTotalSec) {
    const t = [...by.video, ...by.audio].reduce((s, i) => s + (Number(i.duration) || 0), 0);
    if (t > r.mediaTotalSec + 0.05) errors.push(`Vidéos + audios de référence : ${fmtSec(t)} au total, ${r.mediaTotalSec} s au plus pour ${label}.`);
  }
  if (list.length && r.transport === 'https-url' && !storageReady) errors.push(`${label} (GoodAPI) n’accepte les références que sous forme de liens HTTPS : configure un stockage privé dans Paramètres → Stockage des références, ou choisis le même moteur chez Guagu, qui reçoit les fichiers directement.`);
  if (promptLength && caps.promptMax && promptLength > caps.promptMax) errors.push(`Prompt trop long pour ${label} : ${promptLength} caractères, ${caps.promptMax} au plus.`);
  // Information for the user (no blocking)
  const viaPrompt = list.filter((it) => roleSupport(caps, it.kind, it.role).mode === 'prompt');
  if (viaPrompt.length) infos.push(`${viaPrompt.length} rôle${viaPrompt.length > 1 ? 's' : ''} transmis par le prompt (le fournisseur reçoit la référence, pas le rôle).`);
  if (list.some((it) => ['identity', 'face', 'voice'].includes(it.role))) warnings.push('Ressemblance du visage et de la voix non garantie : le modèle s’en inspire, sans fidélité parfaite.');
  return { errors, warnings, infos, items: list, counts: { image: by.image.length, video: by.video.length, audio: by.audio.length } };
}

// Order sent to the provider: first frame, other images, last frame, videos, audio. Index per kind (1-based).
export function orderItems(items) {
  const list = normalizeItems(items);
  const rank = (it) => (it.kind === 'image' ? (it.role === 'first_frame' ? 0 : it.role === 'last_frame' ? 2 : 1) : it.kind === 'video' ? 3 : 4);
  const sorted = list.map((it, i) => ({ it, i })).sort((a, b) => rank(a.it) - rank(b.it) || a.i - b.i).map((x) => x.it);
  const count = { image: 0, video: 0, audio: 0 };
  return sorted.map((it) => ({ ...it, index: ++count[it.kind] }));
}

const KIND_EN = { image: 'Image', video: 'Video', audio: 'Audio' };
const KIND_UPUP = { image: '图片', video: '视频', audio: '音频' };
// Citation formats: 'upup' = @图片1/@视频1/@音频1 (UpUp / Up8.me), 'at' = @Image1 (Seedance 2.5/2.6, Muse —
// official docs), 'bracket' = [Image 1] (Seedance 2.0, HappyWan and unknown engines), 'start' = the only image
// is the starting image (Veo, Omni Flash).
export const refLabel = (it, format = 'bracket') => (format === 'upup' ? `@${KIND_UPUP[it.kind]}${it.index}` : format === 'at' ? `@${KIND_EN[it.kind]}${it.index}` : format === 'start' ? 'the starting image' : `[${KIND_EN[it.kind]} ${it.index}]`);
export function citationFormat(caps) {
  if (caps?.engine === 'upup' || caps?.refs?.citation === 'upup') return 'upup';
  if (caps?.refs?.image?.mode === 'start') return 'start';
  const e = caps?.engine || '';
  return /^seedance(-flash)?$/.test(e) || e === 'muse' ? 'at' : 'bracket';
}

// Prompt sent to the model: @mentions replaced by the reference numbers of THIS request, plus a short
// reference map (English, for the model) when roles or names were given. Unknown mentions are reported.
export function compilePrompt(prompt, items, { legend = true, format = 'bracket' } = {}) {
  const ordered = orderItems(items);
  const unknown = new Set();
  const byAlias = new Map(); const byTag = new Map();
  for (const it of ordered) {
    for (const a of it.aliases || []) { const k = fold(a); byAlias.set(k, [...(byAlias.get(k) || []), it]); }
    for (const t of it.tags || []) byTag.set(fold(t), it); // « Vidéo1 » and « Video1 » are the same tag
  }
  let out = String(prompt || '').replace(/@([\p{L}][\p{L}\p{N}_]*)/gu, (m, word) => {
    const hits = byAlias.get(fold(word));
    if (hits?.length) return format === 'start' ? `${word} (${refLabel(hits[0], format)})` : `${word} ${hits.map((h) => refLabel(h, format)).join(' ')}`;
    const t = byTag.get(fold(word));
    if (t) return refLabel(t, format);
    if (TAG_RE.test(word) || /^\p{Lu}/u.test(word)) unknown.add(m);
    return m;
  });
  const lines = [];
  if (legend) for (const it of ordered) {
    const named = it.aliases?.length; const role = it.role && it.role !== 'auto';
    if (!named && !role) continue;
    const def = roleDef(it.kind, it.role);
    lines.push(`${refLabel(it, format === 'start' ? 'bracket' : format)}${named ? ` ${it.aliases.join(' / ')}` : ''} — ${def?.hint || 'reference'}`);
  }
  if (lines.length) out = `${out.trim()}\n\nReference map:\n${lines.join('\n')}`;
  return { prompt: out.trim(), ordered, unknown: [...unknown] };
}

// « Direction sonore » of a video node -> text block appended to the prompt.
export function audioDirectionText(a) {
  if (!a || typeof a !== 'object') return '';
  const lines = [];
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  if (clean(a.language)) lines.push(`Spoken language: ${clean(a.language)}.`);
  for (const d of Array.isArray(a.lines) ? a.lines : []) {
    if (!clean(d?.text)) continue;
    const attrs = [clean(d.emotion) && `emotion: ${clean(d.emotion)}`, clean(d.intonation) && `intonation: ${clean(d.intonation)}`, clean(d.speed) && `pace: ${clean(d.speed)}`].filter(Boolean);
    lines.push(`${clean(d.speaker) || 'Voice'}${attrs.length ? ` (${attrs.join(', ')})` : ''} says: « ${clean(d.text)} »`);
  }
  if (clean(a.music)) lines.push(`Music: ${clean(a.music)}.`);
  if (clean(a.ambience)) lines.push(`Ambience: ${clean(a.ambience)}.`);
  if (clean(a.sfx)) lines.push(`Sound effects: ${clean(a.sfx)}.`);
  if (a.lipSync) lines.push('Lip-sync: mouth movements match the spoken lines exactly.');
  if (a.noMusic) lines.push('No background music.');
  return lines.length ? `Audio direction:\n- ${lines.join('\n- ')}` : '';
}

// Cost of a video with these references (credits): per clip or per second, plus a per-second surcharge for
// reference videos when the provider bills them (GoodAPI HappyWan: +0.3 / s, rounded up).
export function videoCost(model, seconds, items = [], resolution = null) {
  const p = model?.price;
  if (!p || p.amount == null || p.per === 'tokens') return null;
  const unit = resolution && p.tiers && p.tiers[resolution] != null ? Number(p.tiers[resolution]) : p.amount;
  let amount = p.per === 'second' ? unit * (seconds || 5) : unit;
  const extra = model.caps?.billing?.refVideoPerSecond;
  let refSec = 0;
  if (extra) {
    refSec = Math.ceil(normalizeItems(items).filter((i) => i.kind === 'video').reduce((s, i) => s + (Number(i.duration) || 0), 0));
    amount += refSec * extra;
  }
  return { amount: Math.round(amount * 1000) / 1000, refSec, unknownRefSurcharge: !!model.caps?.billing?.refVideoExtra };
}

// Split `total` seconds into clips this model can make: as few clips as possible, lengths it accepts.
export function splitFor(model, total) {
  const sec = model.caps?.seconds || { min: 4, max: 10 };
  if (sec.options?.length) {
    const max = Math.max(...sec.options); const n = Math.max(1, Math.ceil(total / max));
    const per = sec.options.filter((o) => o * n >= total).sort((a, b) => a - b)[0] || max;
    return { n, per, produced: n * per };
  }
  const max = sec.max || 10; const min = sec.min || 1;
  for (let n = Math.max(1, Math.ceil(total / max)); n <= 400; n++) {
    let per = Math.max(min, Math.ceil(total / n));
    while (sec.exclude?.includes(per) && per < max) per++;
    if (per <= max && !sec.exclude?.includes(per)) return { n, per, produced: n * per };
  }
  return null;
}
