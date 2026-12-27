// Wivy AI — workspace API (https://wivy.ai/docs). One workspace key (server env WIVY_API_KEY).
// Catalog: GET /api/v1/models then GET /api/v1/models/{model}/runtime (published modes + JSON schemas).
// Paid flow is always a free quote then an explicitly accepted maximum:
//   uploads (POST /assets/uploads -> signed storage form -> complete -> asset ready)
//   POST /quotes { model, mode, input } -> { id, estimate, maximum, expiresAt }
//   POST /requests { quoteId, maximum } with Idempotency-Key -> operation id
//   GET /requests/{id} -> GET /requests/{id}/result -> signed output URLs.
// One model is exposed per published mode (id "provider:model@mode") so the picker, reference checks
// and cost all follow the mode's real input schema.
import crypto from 'node:crypto';
import { resolveKey } from '../settings.mjs';
import { ProviderError, scrub, sleep, isPublicHttpsUrl } from '../util.mjs';
import { getAsset, assetPath } from '../store.mjs';
import { referenceBytes, referenceVideo, referenceAudio } from '../media.mjs';
import { currentWorkspace } from '../workspace.mjs';

const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac', ogg: 'audio/ogg' };
const MODE_LABELS = {
  'text-to-video': 'Texte → Vidéo',
  'image-to-video': 'Image → Vidéo',
  'reference-to-video': 'Références → Vidéo',
  'video-to-video': 'Vidéo → Vidéo',
  'continue-video': 'Continuer une vidéo',
  'first-last-frame': 'Première → Dernière image',
  'first-last-frame-to-video': 'Première → Dernière image',
  'extend-video': 'Prolonger la vidéo',
  extend: 'Prolonger la vidéo',
  edit: 'Édition vidéo',
  'edit-video': 'Édition vidéo',
  'draft-to-video': 'Brouillon → Vidéo',
  'text-to-speech': 'Synthèse vocale',
  'text-to-dialogue': 'Dialogue vocal',
  'text-to-music': 'Musique',
  'text-to-sound': 'Effets sonores',
  'voice-changer': 'Changement de voix',
  'audio-isolation': 'Isolation vocale',
  dubbing: 'Doublage',
  'video-dubbing': 'Doublage vidéo',
  'text-to-audio': 'Audio depuis description',
  'reference-to-audio': 'Audio avec références',
  'separate-audio': 'Séparation de pistes',
};
const prettyMode = (m) => MODE_LABELS[m] || String(m || '').split(/[-_]/).filter(Boolean).map((w, i) => (i ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
const fmtUsd = (n) => `${Number(n).toFixed(Number(n) < 0.1 ? 3 : 2).replace(/\.?0+$/, '').replace('.', ',')} $`;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const parseJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ''; } };
const originOf = (u) => { try { const x = new URL(u); return `${x.protocol}//${x.host}`; } catch { return ''; } };
const sleepMs = sleep;

// ------------------------------------------------------------------ JSON Schema helpers
const typeVariants = (prop) => (Array.isArray(prop?.anyOf) ? prop.anyOf.filter((x) => x && typeof x === 'object' && x.type !== 'null') : Array.isArray(prop?.oneOf) ? prop.oneOf.filter((x) => x && typeof x === 'object' && x.type !== 'null') : [prop]);

function enumOf(prop) {
  for (const v of typeVariants(prop)) if (Array.isArray(v.enum)) return v.enum;
  return null;
}
function constOf(prop) {
  for (const v of [prop, ...(Array.isArray(prop?.anyOf) ? prop.anyOf : [])]) if (v && v.const !== undefined) return v.const;
  return undefined;
}
function numericRange(prop) {
  let min = null; let max = null; const values = [];
  for (const v of [prop, ...(Array.isArray(prop?.anyOf) ? prop.anyOf : [])]) {
    if (!v || typeof v !== 'object') continue;
    if (typeof v.const === 'number') values.push(v.const);
    if (Array.isArray(v.enum)) for (const x of v.enum) if (typeof x === 'number') values.push(x);
    if (typeof v.minimum === 'number') min = min === null ? v.minimum : Math.min(min, v.minimum);
    if (typeof v.maximum === 'number') max = max === null ? v.maximum : Math.max(max, v.maximum);
  }
  return { min, max, values: [...new Set(values)].sort((a, b) => a - b) };
}
function assetSlot(prop) {
  if (!prop || typeof prop !== 'object') return null;
  for (const v of typeVariants(prop)) {
    if (!v || typeof v !== 'object') continue;
    if (v.type === 'array') {
      const it = v.items && typeof v.items === 'object' ? v.items : {};
      const itVar = Array.isArray(it.anyOf) ? it.anyOf.filter(Boolean) : [it];
      const ak = it['x-asset-kind'] || itVar.map((x) => x && x['x-asset-kind']).find(Boolean);
      if (ak) return { type: 'array', kind: ak, max: Number(v.maxItems ?? prop.maxItems ?? 0) || null, min: Number(v.minItems ?? prop.minItems ?? 0) || 0, desc: String(prop.description || v.description || '') };
    }
    const ak = v['x-asset-kind'] || (Array.isArray(v.anyOf) ? v.anyOf.map((x) => x && x['x-asset-kind']).find(Boolean) : null);
    if (ak) return { type: 'single', kind: ak, desc: String(prop.description || v.description || '') };
  }
  return null;
}
function parseDuration(prop) {
  const r = numericRange(prop);
  const def = Number(prop?.default);
  const values = r.values.filter((n) => n >= 1);
  if (values.length) {
    const options = values;
    return { options, def: options.includes(def) ? def : options[0] };
  }
  if (r.min == null && r.max == null) {
    const c = constOf(prop);
    if (typeof c === 'number' && c >= 1) return { options: [c], def: c };
    if (Number.isFinite(def) && def >= 1) return { options: [def], def };
    return null;
  }
  const min = Math.max(1, Math.round(r.min ?? 1));
  const max = Math.round(r.max ?? Math.max(min, 30));
  if (max < min) return null;
  if (max - min + 1 <= 8) {
    const options = Array.from({ length: max - min + 1 }, (_, i) => min + i);
    return { options, def: options.includes(def) ? def : (options.includes(5) ? 5 : options[0]) };
  }
  return { min, max, step: 1, def: Number.isFinite(def) && def >= min && def <= max ? Math.round(def) : Math.min(max, Math.max(min, 5)) };
}
function constraintsFromDesc(desc, kind) {
  const d = String(desc || '');
  const out = {};
  const minSec = Number((d.match(/at least (\d+(?:\.\d+)?)\s*seconds?/i) || [])[1]);
  if (Number.isFinite(minSec) && minSec > 0) out.minSec = minSec;
  const totalSec = Number((d.match(/all together at most (\d+(?:\.\d+)?)\s*seconds?/i) || d.match(/total (?:of )?(?:at most )?(\d+(?:\.\d+)?)\s*seconds?/i) || [])[1]);
  if (kind !== 'image' && Number.isFinite(totalSec) && totalSec > 0) out.totalSec = totalSec;
  return out;
}

// Price estimate from the catalog rates (USD). The exact maximum always comes from POST /quotes.
function priceForMode(item, modeName) {
  const rates = Array.isArray(item.rates) ? item.rates : [];
  const key = modeName.replace(/-/g, ' ').toLowerCase();
  let matches = rates.filter((r) => { const l = String(r.label || '').toLowerCase(); return l === key || l.startsWith(`${key} `) || l.startsWith(`${key} ·`); });
  if (!matches.length) matches = rates.filter((r) => String(r.label || '').toLowerCase().includes(key));
  if (!matches.length) {
    const pick = (re) => rates.filter((r) => re.test(String(r.label || '').toLowerCase())).slice(0, 1);
    if (/continue/.test(key)) matches = pick(/video to video|reference to video|extend/);
    else if (/extend/.test(key)) matches = pick(/extend|video to video/);
    else if (/^edit/.test(key)) matches = pick(/edit|video to video/);
    else if (/first/.test(key)) matches = pick(/first last frame|image to video/);
  }
  if (!matches.length) return null;
  const normalized = [];
  for (const r of matches) {
    const amt = Number(r.amount); if (!Number.isFinite(amt) || amt < 0) continue;
    const unit = String(r.unit || '').toLowerCase();
    const label = String(r.label || '').toLowerCase();
    const assumptions = (r.reference?.assumptions || []).map(String).join(' ');
    const durM = assumptions.match(/duration:\s*(\d+(?:\.\d+)?)\s*s/i);
    const perSecond = unit.includes('second') || (unit.includes('example run') && durM);
    const value = perSecond && durM && !unit.includes('second') ? amt / Number(durM[1]) : amt;
    const tail = label.includes(key) ? label.slice(label.indexOf(key) + key.length) : label;
    const rm = tail.match(/\b(\d{3,4}p|[468]k)\b/);
    normalized.push({ amt, value, perSecond, res: rm ? rm[1] : null });
  }
  if (!normalized.length) return null;
  const per = normalized.every((x) => x.perSecond) ? 'second' : 'call';
  const tiers = {};
  for (const x of normalized) if (x.res) tiers[x.res] = round6(x.perSecond ? x.value : x.amt);
  let amount;
  if (Object.keys(tiers).length) amount = Object.values(tiers)[0];
  else amount = round6(normalized[0].perSecond ? normalized[0].value : normalized[0].amt);
  return { amount, per, unit: '$', ...(Object.keys(tiers).length ? { tiers } : {}) };
}

// Parse a published mode + its input schema into app caps and Wivy input mapping.
export function parseWivyMode(item, modeObj) {
  if (!item?.id || !modeObj?.mode) return null;
  const schema = modeObj.schema && typeof modeObj.schema === 'object' ? modeObj.schema : null;
  if (!schema?.properties || typeof schema.properties !== 'object') return null;
  const props = schema.properties;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const names = Object.keys(props);
  const isString = (p) => typeVariants(p).some((v) => v && v.type === 'string');
  const promptKey = names.find((n) => n === 'prompt') || names.find((n) => /prompt$/i.test(n) && n !== 'system_prompt' && isString(props[n])) || null;
  if (!promptKey || !isString(props[promptKey])) return null;
  const durationKey = names.find((n) => ['duration', 'duration_seconds', 'seconds'].includes(n)) || null;
  const resolutionKey = names.find((n) => ['resolution', 'output_resolution'].includes(n)) || null;
  const ratioKey = names.find((n) => ['aspect_ratio', 'ratio'].includes(n)) || null;
  const duration = durationKey ? parseDuration(props[durationKey]) : null;
  if (durationKey && !duration) return null; // unsupported duration constraint (e.g. fixed -1)

  // Resolution choices
  let resolutions = ['auto'];
  if (resolutionKey) {
    const en = enumOf(props[resolutionKey])?.map(String).filter(Boolean);
    const c = constOf(props[resolutionKey]);
    let list = en?.length ? [...new Set(en)] : (typeof c === 'string' ? [c] : []);
    if (!list.length) list = ['auto'];
    let def = String(props[resolutionKey].default ?? '');
    if (!list.includes(def)) def = list[0];
    resolutions = [def, ...list.filter((x) => x !== def)];
    if (resolutions.length === 1 && resolutions[0] === 'auto' && !en && !c) resolutions = [resolutions[0]]; // omit later? no: send only if enum/const existed
  }
  const hasResolutionField = !!resolutionKey; // sends chosen value if schema has it

  // Ratios
  let ratioAllowed = null; let ratioDefault = null; let ratios = ['16:9'];
  if (ratioKey) {
    const en = enumOf(props[ratioKey])?.map(String).filter(Boolean);
    if (en?.length) {
      ratioAllowed = [...new Set(en)];
      const numeric = ratioAllowed.filter((r) => /^\d+:\d+$/.test(r));
      if (numeric.length) {
        const def = String(props[ratioKey].default ?? '');
        ratioDefault = numeric.includes(def) ? def : (numeric.includes('16:9') ? '16:9' : numeric[0]);
        ratios = [ratioDefault, ...numeric.filter((r) => r !== ratioDefault)];
      } else {
        ratioDefault = ratioAllowed[0];
        ratios = ['16:9']; // app needs a numeric-looking value; provider sends the only published enum/adaptive
      }
    } else {
      ratioAllowed = null;
      ratios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
      ratioDefault = '16:9';
    }
  }

  // Asset fields. Every required field must be mapped, otherwise this mode is left out.
  const slots = { image: { singles: [], arrays: [] }, video: { singles: [], arrays: [] }, audio: { singles: [], arrays: [] } };
  for (const name of names) {
    if ([promptKey, durationKey, resolutionKey, ratioKey].includes(name)) continue;
    const prop = props[name];
    const slot = assetSlot(prop);
    if (!slot) {
      if (required.has(name)) return null;
      continue;
    }
    if (!['image', 'video', 'audio'].includes(slot.kind)) {
      if (required.has(name)) return null;
      continue;
    }
    const entry = { key: name, required: required.has(name), ...slot };
    slots[slot.kind][slot.type === 'array' ? 'arrays' : 'singles'].push(entry);
  }
  const map = { imageStartKey: null, firstImageKey: null, lastImageKey: null, imageArrayKey: null, imageArrayRequired: false, imageArrayMin: 0, videoSingleKey: null, videoSingleRequired: false, videoArrayKey: null, videoArrayRequired: false, audioSingleKey: null, audioSingleRequired: false, audioArrayKey: null, audioArrayRequired: false };
  const img = slots.image; const vid = slots.video; const aud = slots.audio;
  if (img.arrays.length > 1 || img.singles.length > 2) return null;
  if (img.singles.length === 2) {
    const first = img.singles.find((s) => /first|start/i.test(s.key));
    const last = img.singles.find((s) => /last|end/i.test(s.key));
    if (!first || !last || first === last || img.arrays.length) return null;
    map.firstImageKey = first.key; map.lastImageKey = last.key;
    map.firstImageRequired = first.required; map.lastImageRequired = last.required;
  } else if (img.singles.length === 1) {
    if (img.arrays.length) return null;
    map.imageStartKey = img.singles[0].key; map.imageStartRequired = img.singles[0].required;
  }
  if (img.arrays.length === 1) {
    const a = img.arrays[0]; map.imageArrayKey = a.key; map.imageArrayRequired = a.required; map.imageArrayMin = a.min || (a.required ? 1 : 0);
    map.imageArrayMax = a.max || 20; map.imageArrayDesc = a.desc;
  }
  if (vid.singles.length > 1 || vid.arrays.length > 1 || (vid.singles.length && vid.arrays.length)) return null;
  if (vid.singles.length) { map.videoSingleKey = vid.singles[0].key; map.videoSingleRequired = vid.singles[0].required; map.videoSingleDesc = vid.singles[0].desc; }
  if (vid.arrays.length) { const a = vid.arrays[0]; map.videoArrayKey = a.key; map.videoArrayRequired = a.required; map.videoArrayMin = a.min || (a.required ? 1 : 0); map.videoArrayMax = a.max || 5; map.videoArrayDesc = a.desc; }
  if (aud.singles.length > 1 || aud.arrays.length > 1 || (aud.singles.length && aud.arrays.length)) return null;
  if (aud.singles.length) { map.audioSingleKey = aud.singles[0].key; map.audioSingleRequired = aud.singles[0].required; map.audioSingleDesc = aud.singles[0].desc; }
  if (aud.arrays.length) { const a = aud.arrays[0]; map.audioArrayKey = a.key; map.audioArrayRequired = a.required; map.audioArrayMin = a.min || (a.required ? 1 : 0); map.audioArrayMax = a.max || 5; map.audioArrayDesc = a.desc; }

  // Reference caps for the app
  const imageRefs = { max: 0 };
  let firstFrame = 'none'; let lastFrame = 'none';
  if (map.imageStartKey) {
    imageRefs.max = 1; imageRefs.mode = 'start'; imageRefs.minImages = map.imageStartRequired ? 1 : 0;
    firstFrame = 'api'; lastFrame = 'none';
  } else if (map.firstImageKey && map.lastImageKey) {
    imageRefs.max = 2; imageRefs.mode = 'reference'; imageRefs.minImages = (map.firstImageRequired ? 1 : 0) + (map.lastImageRequired ? 1 : 0);
    firstFrame = 'api'; lastFrame = 'api';
  } else if (map.imageArrayKey) {
    imageRefs.max = map.imageArrayMax; imageRefs.mode = 'reference'; imageRefs.minImages = map.imageArrayMin || 0;
    firstFrame = 'prompt'; lastFrame = 'prompt';
  }
  if (!imageRefs.max) delete imageRefs.mode;
  const videoRefs = { max: 0 };
  if (map.videoSingleKey) {
    const c = constraintsFromDesc(map.videoSingleDesc, 'video');
    Object.assign(videoRefs, { max: 1, ...(map.videoSingleRequired ? { min: 1 } : {}), ...c });
  } else if (map.videoArrayKey) {
    const c = constraintsFromDesc(map.videoArrayDesc, 'video');
    Object.assign(videoRefs, { max: map.videoArrayMax, ...(map.videoArrayMin ? { min: map.videoArrayMin } : {}), ...c });
  }
  const audioRefs = { max: 0 };
  if (map.audioSingleKey) Object.assign(audioRefs, { max: 1, ...(map.audioSingleRequired ? { min: 1 } : {}), ...constraintsFromDesc(map.audioSingleDesc, 'audio') });
  else if (map.audioArrayKey) Object.assign(audioRefs, { max: map.audioArrayMax, ...(map.audioArrayMin ? { min: map.audioArrayMin } : {}), ...constraintsFromDesc(map.audioArrayDesc, 'audio') });
  const total = imageRefs.max + videoRefs.max + audioRefs.max;
  const refs = { image: imageRefs, video: videoRefs, audio: audioRefs, total, ...(imageRefs.minImages ? { minImages: imageRefs.minImages } : {}), firstFrame, lastFrame, transport: 'wivy-upload', noDuplicates: true };

  const requiredAssetKeys = [];
  for (const [key, on] of [['imageStartKey', map.imageStartRequired], ['firstImageKey', map.firstImageRequired], ['lastImageKey', map.lastImageRequired], ['videoSingleKey', map.videoSingleRequired], ['videoArrayKey', map.videoArrayRequired], ['audioSingleKey', map.audioSingleRequired], ['audioArrayKey', map.audioArrayRequired]]) if (on && map[key]) requiredAssetKeys.push(map[key]);
  if (map.imageArrayKey) map.imageArrayRequired = map.imageArrayRequired || false;

  const modeName = String(modeObj.mode);
  const price = priceForMode(item, modeName);
  const seconds = duration || { options: [5], def: 5 };
  const promptProp = props[promptKey];
  const promptDesc = String(promptProp.description || '');
  const engine = /@(?:Image|Video|Audio)\d/.test(promptDesc) || !/\[Image\s*1\]/i.test(promptDesc) ? 'muse' : 'generic';
  // Aspect ratio / resolution fields only exist when the schema declares them.
  const resolutionSendable = !!(resolutionKey && (enumOf(props[resolutionKey])?.length || constOf(props[resolutionKey]) != null));
  const promptMax = Number(promptProp.maxLength) || null;

  const modeLabel = prettyMode(modeName);
  const secText = seconds.options ? `${seconds.options.join('/')} s` : `${seconds.min}–${seconds.max} s`;
  const ratioText = ratios.filter((r) => /^\d+:\d+$/.test(r)).slice(0, 6).join(' ');
  const refBits = [];
  if (imageRefs.max) refBits.push(`${imageRefs.max} image${imageRefs.max > 1 ? 's' : ''}`);
  if (videoRefs.max) refBits.push(`${videoRefs.max} vidéo${videoRefs.max > 1 ? 's' : ''}${videoRefs.totalSec ? ` (${videoRefs.totalSec} s max au total)` : ''}`);
  if (audioRefs.max) refBits.push(`${audioRefs.max} audio${audioRefs.max > 1 ? 's' : ''}`);
  const priceText = price ? (price.per === 'second' ? `${fmtUsd(price.amount)}/s (estimé)` : `${fmtUsd(price.amount)}/clip (estimé)`) : 'prix au devis';
  const description = [
    String(item.description || '').trim(),
    `Mode Wivy « ${modeLabel} » : ${secText}, ${resolutions.join('/')}${ratioText ? `, formats ${ratioText}` : ''}${refBits.length ? `, réf. ${refBits.join(' / ')}` : ' · sans référence'}.`,
    `${priceText} — devis exact demandé et confirmé avant tout envoi.`,
  ].filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 700);

  const caps = {
    family: 'wivy', engine, ratios, resolutions,
    ...(seconds.options ? {} : { seconds: { min: seconds.min, max: seconds.max, step: 1, def: seconds.def } }),
    ...(seconds.options ? { seconds: { options: seconds.options, def: seconds.def } } : {}),
    maxRefs: imageRefs.max, refs, ...(promptMax ? { promptMax } : {}),
    billing: { per: price?.per === 'second' ? 'second' : 'call' },
  };
  return {
    kind: 'video', modelId: item.id, mode: modeName, label: `${item.name || item.id} · ${modeLabel}`, description, price, caps,
    promptKey, durationKey, duration: seconds, resolutionKey: resolutionSendable ? resolutionKey : null, resolutions,
    ratioKey, ratioAllowed, ratioDefault, ratios,
    ...map,
    imageArrayRequired: map.imageArrayRequired || false, requiredAssetKeys,
  };
}

// Price estimate from the catalog rates for audio models (USD). Exact maximum always comes from POST /quotes.
function priceForAudio(item, modeName) {
  const rates = Array.isArray(item.rates) ? item.rates : [];
  const key = modeName.replace(/-/g, ' ').toLowerCase();
  let matches = rates.filter((r) => { const l = String(r.label || '').toLowerCase(); return l === key || l.startsWith(`${key} `) || l.startsWith(`${key} ·`); });
  if (!matches.length) matches = rates.filter((r) => String(r.label || '').toLowerCase().includes(key));
  if (!matches.length) return null;
  // Modes with several tariffs (e.g. with/without video) show the base estimate; the quote gives the exact maximum.
  const r = matches.find((x) => /·\s*base\b/i.test(String(x.label || ''))) || matches[0];
  const amt = Number(r.amount); if (!Number.isFinite(amt) || amt < 0) return null;
  const unit = String(r.unit || '').toLowerCase();
  if (unit.includes('minute')) return { amount: round6(amt), per: 'minute', unit: '$' };
  const assumptions = (r.reference?.assumptions || []).map(String).join(' ');
  if (/Text:\s*[\d,]+\s*characters?/i.test(assumptions)) return { amount: round6(amt), per: '1000chars', unit: '$' };
  const secM = assumptions.match(/(\d+(?:\.\d+)?)\s*s\b/i);
  if (secM) { const sec = Number(secM[1]); if (sec > 0) return { amount: round6(amt / sec), per: 'second', unit: '$' }; }
  if (unit.includes('second')) return { amount: round6(amt), per: 'second', unit: '$' };
  return { amount: round6(amt), per: 'call', unit: '$' };
}

const AUDIO_LANGS = ['fr', 'en', 'es', 'de', 'it', 'pt', 'nl', 'ru', 'ar', 'zh', 'ja', 'ko', 'hi', 'tr', 'pl', 'sv', 'id', 'vi', 'th', 'uk'];
const AUDIO_KINDS = {
  'text-to-speech': 'tts',
  'text-to-music': 'music',
  'text-to-sound': 'sfx',
  'voice-changer': 'voice-changer',
  'audio-isolation': 'isolation',
  dubbing: 'dubbing',
  'video-dubbing': 'dubbing',
  'text-to-audio': 'audio-gen',
  'reference-to-audio': 'audio-gen',
  'separate-audio': 'separation',
};
const AUDIO_PROMPT_MODES = new Set(['text-to-speech', 'text-to-music', 'text-to-sound', 'text-to-audio', 'reference-to-audio', 'separate-audio']);

// Parse a published audio mode + its input schema into app caps and Wivy input mapping.
// Supported: TTS, music, sound effects, voice changer, audio isolation, dubbing (audio/video),
// generic audio generation (Seed Audio 1.0/1.5), reference audio and audio separation.
// Modes whose required structure we cannot map (text-to-dialogue, speech-to-text, MiniMax lyrics) are skipped.
export function parseWivyAudioMode(item, modeObj) {
  if (!item?.id || !modeObj?.mode) return null;
  const schema = modeObj.schema && typeof modeObj.schema === 'object' ? modeObj.schema : null;
  if (!schema?.properties || typeof schema.properties !== 'object') return null;
  const props = schema.properties; const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const modeName = String(modeObj.mode); const audioKind = AUDIO_KINDS[modeName];
  if (!audioKind) return null;
  const names = Object.keys(props);
  const isString = (p) => typeVariants(p).some((v) => v && v.type === 'string');
  const promptKey = ['text', 'prompt'].find((n) => props[n] && isString(props[n]) && !enumOf(props[n])) || null;
  const promptRequired = promptKey ? (required.has(promptKey) || AUDIO_PROMPT_MODES.has(modeName)) : false;
  if (!promptKey && promptRequired) return null;

  let voices = null; let defaultVoice = null; let voiceKey = null;
  if (props.voice) {
    const en = enumOf(props.voice)?.map(String).filter(Boolean) || [];
    if (en.length) {
      voices = [...new Set(en)]; voiceKey = 'voice';
      const def = String(props.voice.default ?? '');
      defaultVoice = voices.includes(def) ? def : voices[0];
    }
  }
  let durationKey = null; let durationUnit = null; let duration = null;
  if (props.music_length_ms) {
    durationKey = 'music_length_ms'; durationUnit = 'ms'; duration = { min: 3, max: 600, step: 1, def: 30 };
  } else if (props.duration_seconds) {
    durationKey = 'duration_seconds'; durationUnit = 's'; duration = { min: 0.5, max: 22, step: 0.5, def: 5 };
  } else if (props.duration) {
    const r = numericRange(props.duration);
    if (r.min != null && r.max != null && r.max >= 1) {
      durationKey = 'duration'; durationUnit = 's';
      const min = Math.max(1, Math.round(r.min)); const max = Math.round(r.max);
      const def = Number(props.duration.default);
      duration = { min, max, step: 1, def: Number.isFinite(def) && def >= min && def <= max ? Math.round(def) : Math.min(max, Math.max(min, 5)) };
    }
  }
  const instrumentalKey = props.force_instrumental ? 'force_instrumental' : null;
  const loopKey = props.loop ? 'loop' : null;
  let targetLangKey = null; let targetLanguages = null; let defaultTargetLang = null;
  const targetLangProp = ['target_lang', 'target_language'].find((n) => props[n] && isString(props[n]));
  if (targetLangProp) {
    targetLangKey = targetLangProp;
    const en = enumOf(props[targetLangProp])?.map(String).filter(Boolean) || [];
    targetLanguages = en.length ? [...new Set(en)] : [...AUDIO_LANGS];
    const def = String(props[targetLangProp].default ?? '');
    defaultTargetLang = targetLanguages.includes(def) ? def : (targetLanguages.includes('fr') ? 'fr' : targetLanguages[0]);
  }

  // Asset fields: generic single/array slots (audio_id, audio_ids, video_id, image_id, audio_references…).
  const slots = { image: { singles: [], arrays: [] }, video: { singles: [], arrays: [] }, audio: { singles: [], arrays: [] } };
  for (const name of names) {
    if ([promptKey, voiceKey, durationKey, instrumentalKey, loopKey, targetLangKey].includes(name)) continue;
    const prop = props[name];
    const slot = assetSlot(prop);
    if (slot && ['image', 'video', 'audio'].includes(slot.kind)) {
      slots[slot.kind][slot.type === 'array' ? 'arrays' : 'singles'].push({ key: name, required: required.has(name), ...slot });
      continue;
    }
    // ByteDance audio_references: array of objects ({ audio_id } | preset | voice) — uploaded audio refs map to { audio_id }.
    if (name === 'audio_references' && prop?.type === 'array') {
      slots.audio.arrays.push({ key: name, required: required.has(name), type: 'array', kind: 'audio', max: Number(prop.maxItems ?? 0) || null, min: Number(prop.minItems ?? 0) || 0, desc: String(prop.description || ''), wrap: 'audio_id' });
    }
  }
  if (slots.image.singles.length > 1 || slots.image.arrays.length) return null;
  if (slots.video.singles.length > 1 || slots.video.arrays.length) return null;
  if (slots.audio.singles.length > 1 || slots.audio.arrays.length > 1 || (slots.audio.singles.length && slots.audio.arrays.length)) return null;
  const imageEntry = slots.image.singles[0] || null;
  const videoEntry = slots.video.singles[0] || null;
  const audioSingleEntry = slots.audio.singles[0] || null;
  const audioArrayEntry = slots.audio.arrays[0] || null;
  const imageRefKey = imageEntry?.key || null;
  const videoSingleKey = videoEntry?.key || null;
  const audioSingleKey = audioSingleEntry?.key || null;
  const audioArrayKey = audioArrayEntry?.key || null;
  const audioArrayWrap = audioArrayEntry?.wrap || null;

  const handled = new Set([promptKey, voiceKey, durationKey, instrumentalKey, loopKey, targetLangKey, imageRefKey, videoSingleKey, audioSingleKey, audioArrayKey].filter(Boolean));
  for (const name of required) if (!handled.has(name)) return null;
  const hasAudioRef = !!(audioSingleKey || audioArrayKey);
  const hasVideoRef = !!videoSingleKey;
  if (AUDIO_PROMPT_MODES.has(modeName) && !promptKey) return null;
  if (audioKind === 'voice-changer' && !hasAudioRef) return null;
  if (audioKind === 'isolation' && !(hasAudioRef || hasVideoRef)) return null;
  if (audioKind === 'dubbing' && (!targetLangKey || !(hasAudioRef || hasVideoRef))) return null;
  if (audioKind === 'separation' && !hasAudioRef) return null;

  const anyOfKinds = modeName === 'reference-to-audio' ? [['image', 'video', 'audio']] : (audioSingleKey && videoSingleKey ? [['audio', 'video']] : null);
  const anyOf = anyOfKinds;
  const imageRefs = imageRefKey ? { max: 1, mode: 'reference', minImages: imageEntry.required ? 1 : 0 } : { max: 0 };
  if (!imageRefs.max) delete imageRefs.mode;
  const videoRefs = videoSingleKey ? { max: 1, ...(videoEntry.required ? { min: 1 } : {}) } : { max: 0 };
  const audioRefs = { max: 0 };
  if (audioSingleEntry) Object.assign(audioRefs, { max: 1, ...(audioSingleEntry.required ? { min: 1 } : {}) });
  else if (audioArrayEntry) Object.assign(audioRefs, { max: audioArrayEntry.max || 6, ...(audioArrayEntry.required ? { min: audioArrayEntry.min || 1 } : {}) });
  const total = imageRefs.max + videoRefs.max + audioRefs.max;
  const refs = { image: imageRefs, video: videoRefs, audio: audioRefs, ...(total ? { total } : {}), firstFrame: 'none', lastFrame: 'none', transport: 'wivy-upload', noDuplicates: true, ...(anyOf ? { anyOf } : {}) };
  const requiredAssetKeys = [];
  for (const e of [imageEntry, videoEntry, audioSingleEntry, audioArrayEntry]) if (e?.required) requiredAssetKeys.push(e.key);
  const anyOfRefs = audioSingleKey && videoSingleKey ? [{ keys: [audioSingleKey, videoSingleKey], label: 'un audio ou une vidéo de référence' }] : null;

  const price = priceForAudio(item, modeName);
  const promptProp = promptKey ? props[promptKey] : null;
  const promptMax = Number(promptProp?.maxLength) || null;
  const modeLabel = prettyMode(modeName);
  const priceText = price ? (price.per === '1000chars' ? `${fmtUsd(price.amount)} / 1000 caractères (estimé)` : price.per === 'minute' ? `${fmtUsd(price.amount)}/min (estimé)` : price.per === 'second' ? `${fmtUsd(price.amount)}/s (estimé)` : `${fmtUsd(price.amount)} (estimé)`) : 'prix au devis';
  const refBits = [];
  if (imageRefs.max) refBits.push(`${imageRefs.max} image${imageRefs.max > 1 ? 's' : ''}`);
  if (videoRefs.max) refBits.push(`${videoRefs.max} vidéo${videoRefs.max > 1 ? 's' : ''}`);
  if (audioRefs.max) refBits.push(`${audioRefs.max} audio${audioRefs.max > 1 ? 's' : ''}`);
  const refText = anyOf ? (anyOf.flat().length > 2 ? 'une image, un audio ou une vidéo de référence requis' : 'un audio ou une vidéo de référence requis')
    : audioRefs.min ? 'un audio de référence requis'
      : videoRefs.min ? 'une vidéo de référence requise'
        : imageRefs.minImages ? 'une image de référence requise'
          : refBits.length ? `réf. ${refBits.join(' / ')}` : '';
  const description = [
    String(item.description || '').trim(),
    `Mode Wivy « ${modeLabel} »${voices ? `, ${voices.length} voix` : ''}${duration ? `, durée ${duration.min}–${duration.max} s` : ''}${refText ? `, ${refText}` : ''}.`,
    `${priceText} — devis exact demandé et confirmé avant tout envoi.`,
  ].filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 700);

  const engine = String(item.provider || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'audio';
  const caps = {
    family: 'wivy', engine, audioKind,
    refs, requiresPrompt: promptRequired,
    ...(voices ? { voices, defaultVoice } : {}),
    ...(duration ? { seconds: duration } : {}),
    ...(instrumentalKey ? { instrumental: true } : {}),
    ...(loopKey ? { loop: true } : {}),
    ...(targetLanguages ? { targetLanguages, defaultTargetLang } : {}),
    ...(promptMax ? { promptMax } : {}),
    billing: { per: price?.per === 'second' ? 'second' : price?.per === '1000chars' ? '1000chars' : price?.per === 'minute' ? 'minute' : 'call' },
  };
  return {
    kind: 'audio', modelId: item.id, mode: modeName, label: `${item.name || item.id} · ${modeLabel}`, description, price, caps,
    promptKey, promptRequired, promptMax: promptMax || undefined,
    voiceKey, voices, defaultVoice,
    durationKey, durationUnit, duration,
    instrumentalKey, loopKey,
    targetLangKey, targetLanguages, defaultTargetLang,
    imageRefKey, imageRefRequired: !!imageEntry?.required,
    audioSingleKey, audioSingleRequired: !!(audioSingleEntry?.required),
    audioArrayKey, audioArrayWrap, audioArrayRequired: !!audioArrayEntry?.required,
    videoSingleKey, videoSingleRequired: !!(videoEntry?.required),
    requiredAssetKeys, anyOfRefs, anyOfKinds,
  };
}

// ------------------------------------------------------------------ provider instance
export function createWivyProvider(getConf, { name = 'wivy', label = 'Wivy', type = 'wivy', env = ['VIDEOWISE_WIVY_API_KEY', 'WIVY_API_KEY'], defaultBase = 'https://wivy.ai' } = {}) {
  const conf = () => getConf() || {};
  const origin = () => {
    let b = String(conf().baseUrl || defaultBase).trim().replace(/\/+$/, '');
    b = b.replace(/\/api\/v1$/i, '').replace(/\/api$/i, '').replace(/\/v1$/i, '');
    return b || defaultBase;
  };
  const apiRoot = () => `${origin()}/api/v1`;
  const apiHost = () => hostOf(origin());
  const manifestCache = { at: 0, items: [] };
  const runtimeCache = new Map(); // modelId -> { at, data }
  const tickets = new Map(); // token -> quote ticket
  const TICKET_TTL = 30 * 60 * 1000;

  function key() {
    const c = resolveKey(conf().key, env);
    if (!c?.key) throw new ProviderError(`Clé ${label} introuvable — définis la variable serveur ${env} (ou renseigne-la dans Paramètres).`);
    return c.key;
  }
  async function request(method, path, { json, headers = {}, signal, timeoutMs = 60000 } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), timeoutMs);
    const onAbort = () => ctrl.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const auth = { Authorization: `Bearer ${key()}` }; // missing key must surface as-is, not as a network error
    try {
      const res = await fetch(apiRoot() + path, {
        method,
        headers: { ...auth, ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: json !== undefined ? JSON.stringify(json) : undefined,
        signal: ctrl.signal,
        redirect: 'manual',
      });
      const text = await res.text();
      return { res, text };
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new ProviderError(`${label} : réseau (${scrub(e?.cause?.message || e?.message || e)})`, { retryable: true, ambiguous: true });
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  }
  function failure(status, text, what = '') {
    const j = parseJson(text); const e = j?.error;
    let msg = typeof e === 'string' ? e : e?.message || j?.message || (text || '').slice(0, 300);
    const code = typeof e === 'object' && e?.code ? ` [${e.code}]` : '';
    msg = scrub(String(msg || `erreur ${status}`));
    const prefix = what ? `${label} (${what})` : label;
    if (status === 401 || status === 403) return new ProviderError(`${prefix} : clé ou permissions Wivy refusées (${msg}${code})`, { status });
    if (status === 404) return new ProviderError(`${prefix} : ressource Wivy introuvable (${msg}${code})`, { status });
    if (status === 409) return new ProviderError(`${prefix} : conflit (${msg}${code})`, { status });
    if (status === 400 || status === 422) return new ProviderError(`${prefix} : requête refusée (${msg}${code})`, { status });
    return new ProviderError(`${prefix} ${status} : ${msg}${code}`, { status, retryable: status === 429 || status >= 500 });
  }
  function pruneTickets() { const now = Date.now(); for (const [t, v] of tickets) if (now - v.createdAt > TICKET_TTL) tickets.delete(t); }

  async function mapLimit(list, limit, fn) {
    const out = new Array(list.length); let i = 0;
    const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
      for (;;) { const idx = i++; if (idx >= list.length) return; out[idx] = await fn(list[idx], idx); }
    });
    await Promise.all(workers);
    return out;
  }
  async function fetchManifest(force = false) {
    if (!force && manifestCache.items.length && Date.now() - manifestCache.at < 10 * 60e3) return manifestCache.items;
    // The catalogue is paginated (48 models per page): follow nextCursor to see every provider's models.
    const items = []; const seenIds = new Set(); const seenCursors = new Set();
    let cursor = null;
    for (let page = 0; page < 30; page++) {
      const path = cursor ? `/models?cursor=${encodeURIComponent(cursor)}` : '/models';
      const { res, text } = await request('GET', path, { timeoutMs: 25000 });
      if (!res.ok) throw failure(res.status, text, 'catalogue');
      const j = parseJson(text); const d = j?.data;
      const pageItems = Array.isArray(d?.items) ? d.items : Array.isArray(d) ? d : null;
      if (!Array.isArray(pageItems)) throw new ProviderError(`${label} : catalogue Wivy illisible.`);
      for (const it of pageItems) {
        if (!it || !it.id) continue;
        if (!seenIds.has(it.id)) { seenIds.add(it.id); items.push(it); }
      }
      const next = typeof d?.nextCursor === 'string' && d.nextCursor ? d.nextCursor : null;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next); cursor = next;
    }
    manifestCache.items = items; manifestCache.at = Date.now();
    return items;
  }
  async function fetchRuntime(modelId, { force = false } = {}) {
    const hit = runtimeCache.get(modelId);
    if (!force && hit && Date.now() - hit.at < 10 * 60e3) return hit.data;
    const { res, text } = await request('GET', `/models/${encodeURIComponent(modelId)}/runtime`, { timeoutMs: 25000 });
    if (!res.ok) throw failure(res.status, text, 'schéma du modèle');
    const j = parseJson(text);
    const data = j?.data;
    if (!data || !Array.isArray(data.modes)) throw new ProviderError(`${label} : schéma Wivy illisible pour ${modelId}.`);
    runtimeCache.set(modelId, { at: Date.now(), data });
    return data;
  }
  async function ensureModeInfo(modelId, mode) {
    const [items, runtime] = await Promise.all([fetchManifest(), fetchRuntime(modelId)]);
    const item = items.find((x) => x?.id === modelId);
    const modeObj = (runtime.modes || []).find((m) => m?.mode === mode);
    if (!item || !modeObj) throw new ProviderError(`${label} : mode « ${mode} » introuvable dans le schéma publié de ${modelId}.`);
    const info = item.modality === 'audio' ? parseWivyAudioMode(item, modeObj) : parseWivyMode(item, modeObj);
    if (!info) throw new ProviderError(`${label} : le mode « ${mode} » de ${modelId} n’est pas compatible avec les champs gérés.`);
    return info;
  }
  function publicModel(info) {
    return {
      kind: info.kind, id: `${name}:${info.modelId}@${info.mode}`, model: info.modelId,
      label: info.label, description: info.description, price: info.price, disabled: false,
      caps: { ...info.caps, wivy: { mode: info.mode } },
    };
  }

  async function catalog() {
    try {
      const items = await fetchManifest();
      const candidates = items.filter((m) => m && (m.modality === 'video' || m.modality === 'audio') && m.id && (!m.status || m.status === 'active'));
      const models = []; const errors = [];
      await mapLimit(candidates, 5, async (item) => {
        try {
          const runtime = await fetchRuntime(item.id);
          if (runtime.processingAvailable === false) return;
          for (const m of runtime.modes || []) {
            const info = item.modality === 'audio' ? parseWivyAudioMode(item, m) : parseWivyMode(item, m);
            if (info) models.push(publicModel(info));
          }
        } catch (e) { errors.push(`${item.id}: ${scrub(e.message || e)}`); }
      });
      if (models.length) return { ok: true, models };
      return { ok: false, error: errors[0] ? `${label} : ${errors[0]}` : `${label} : aucun modèle disponible`, models: [] };
    } catch (e) {
      return { ok: false, error: scrub(e.message || String(e)), models: [] };
    }
  }

  async function balance() {
    try {
      const { res, text } = await request('GET', '/balance', { timeoutMs: 20000 });
      if (!res.ok) return null;
      const d = parseJson(text)?.data || {};
      const avail = Number(d.available);
      if (!Number.isFinite(avail)) return null;
      return { amount: Math.round(avail * 1e6) / 1e6, frozen: Number.isFinite(Number(d.held)) ? Number(d.held) : 0, unit: '$' };
    } catch { return null; }
  }

  async function uploadAsset(buf, mime, filename, { signal, update } = {}) {
    const kind = /^image\//i.test(mime || '') ? 'image' : /^video\//i.test(mime || '') ? 'video' : /^audio\//i.test(mime || '') ? 'audio' : null;
    if (!kind) throw new ProviderError(`${label} : format de référence non accepté (${mime || filename || 'inconnu'}).`);
    const limit = kind === 'video' ? 500_000_000 : 300_000_000;
    if (!buf?.length) throw new ProviderError(`${label} : fichier de référence vide.`);
    if (buf.length > limit) throw new ProviderError(`${label} : fichier trop volumineux (${Math.round(buf.length / 1e6)} Mo, limite ${Math.round(limit / 1e6)} Mo).`);
    const clientId = crypto.randomUUID();
    const safeName = String(filename || `${clientId}.${kind === 'image' ? 'png' : kind === 'video' ? 'mp4' : 'mp3'}`).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 180);
    const allocBody = { id: clientId, name: safeName, kind, byteSize: buf.length };
    let grant = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (signal?.aborted) throw signal.reason;
      try {
        const { res, text } = await request('POST', '/assets/uploads', { json: allocBody, signal, timeoutMs: 60000 });
        if (!res.ok) throw failure(res.status, text, 'allocation d’envoi');
        const j = parseJson(text); grant = j?.data || j;
        break;
      } catch (e) {
        if (signal?.aborted) throw e;
        if (e instanceof ProviderError && e.status && e.status < 500 && e.status !== 429) throw e;
        if (attempt >= 3) throw new ProviderError(`${label} : allocation d’envoi impossible (${scrub(e.message || e)}).`, { retryable: true });
        await sleepMs(attempt * 2000, signal);
      }
    }
    if (!grant?.url || !grant?.assetId) throw new ProviderError(`${label} : réponse d’allocation d’envoi incomplète.`);
    const assetId = String(grant.assetId);
    if (grant.maxBytes && buf.length > Number(grant.maxBytes)) throw new ProviderError(`${label} : fichier trop volumineux pour l’envoi alloué.`);
    const form = new FormData();
    for (const [k, v] of Object.entries(grant.fields || {})) form.append(k, String(v));
    form.append('file', new Blob([buf], { type: mime || 'application/octet-stream' }), safeName);
    let up;
    try { up = await fetch(grant.url, { method: 'POST', body: form, redirect: 'error', signal }); }
    catch (e) { if (signal?.aborted) throw e; throw new ProviderError(`${label} : envoi du fichier vers le stockage Wivy impossible (${scrub(e.message || e)}).`, { retryable: true }); }
    if (!up.ok) { const tx = await up.text().catch(() => ''); throw new ProviderError(`${label} : le stockage Wivy a refusé le fichier (HTTP ${up.status}${tx ? ` — ${scrub(tx.slice(0, 160))}` : ''}).`); }
    const { res: cres, text: ctext } = await request('POST', `/assets/${encodeURIComponent(assetId)}/complete`, { json: {}, signal, timeoutMs: 60000 });
    if (!cres.ok) throw failure(cres.status, ctext, 'validation d’envoi');
    for (let i = 0; i < 200; i++) {
      if (signal?.aborted) throw signal.reason;
      const { res, text } = await request('GET', `/assets/${encodeURIComponent(assetId)}`, { signal, timeoutMs: 30000 });
      if (!res.ok) throw failure(res.status, text, 'statut d’envoi');
      const a = parseJson(text)?.data || {};
      const status = String(a.status || '').toLowerCase();
      if (status === 'ready') return assetId;
      if (['failed', 'expired', 'deleted'].includes(status)) throw new ProviderError(`${label} : vérification du fichier échouée (${status}).`);
      update?.(`${label} : vérification du fichier de référence (${status || 'en cours'})…`);
      await sleepMs(3000, signal);
    }
    throw new ProviderError(`${label} : fichier toujours en vérification (${assetId}) — réessaie dans un instant.`);
  }

  async function refPayload(it, signal) {
    const a = getAsset(it.assetId); const src = assetPath(a);
    let p;
    if (it.kind === 'image') p = await referenceBytes(a, src, signal);
    else if (it.kind === 'video') p = await referenceVideo(a, src, signal);
    else if (it.kind === 'audio') p = await referenceAudio(a, src, signal);
    else throw new ProviderError(`${label} : type de référence non géré (${it.kind}).`);
    const ext = p.ext || (it.kind === 'image' ? 'png' : it.kind === 'video' ? 'mp4' : 'mp3');
    const mime = p.mime || MIME_BY_EXT[String(ext).toLowerCase()] || '';
    return { buf: p.buf, mime, ext };
  }

  function buildInput(mi, { prompt, params, refs }) {
    const input = {};
    if (mi.promptKey) {
      const text = String(prompt || '');
      if (mi.promptRequired !== false && !text.trim()) throw new ProviderError(`${label} : le mode « ${mi.mode} » exige un texte.`);
      input[mi.promptKey] = text;
    }
    if (mi.durationKey) {
      let sec = Number(params.seconds);
      if (mi.duration.options) sec = mi.duration.options.includes(sec) ? sec : mi.duration.def;
      else { const n = Number.isFinite(sec) ? sec : mi.duration.def; sec = Math.min(mi.duration.max, Math.max(mi.duration.min, n)); if (mi.duration.step) sec = Math.round(sec / mi.duration.step) * mi.duration.step; }
      input[mi.durationKey] = mi.durationUnit === 'ms' ? Math.round(sec * 1000) : sec;
    }
    if (mi.resolutionKey) {
      const r = params.resolution;
      input[mi.resolutionKey] = mi.resolutions.includes(r) ? r : mi.resolutions[0];
    }
    if (mi.ratioKey) {
      const r = String(params.ratio || '');
      input[mi.ratioKey] = mi.ratioAllowed ? (mi.ratioAllowed.includes(r) ? r : mi.ratioDefault) : (r || mi.ratioDefault || '16:9');
    }
    if (mi.voiceKey) {
      const opts = mi.voices || [];
      input[mi.voiceKey] = opts.includes(params.voice) ? params.voice : (mi.defaultVoice || opts[0]);
    }
    if (mi.instrumentalKey) input[mi.instrumentalKey] = !!params.instrumental;
    if (mi.loopKey) input[mi.loopKey] = !!params.loop;
    if (mi.targetLangKey) {
      const langs = mi.targetLanguages || [];
      input[mi.targetLangKey] = langs.includes(params.targetLang) ? params.targetLang : (mi.defaultTargetLang || langs[0]);
    }
    const by = { image: [], video: [], audio: [] };
    for (const it of refs || []) if (by[it.kind] && it.uploadId) by[it.kind].push(it);
    for (const group of mi.anyOfKinds || []) {
      if (!group.some((k) => (by[k] || []).length)) {
        const names = group.map((k) => (k === 'image' ? 'une image' : k === 'video' ? 'une vidéo' : k === 'audio' ? 'un audio' : k));
        throw new ProviderError(`${label} : le mode « ${mi.mode} » exige ${names.join(' ou ')} de référence.`);
      }
    }
    const used = new Set();
    if (mi.imageStartKey) {
      const im = by.image.find((i) => i.role === 'first_frame') || by.image.find((i) => !used.has(i)) || by.image[0];
      if (im) { input[mi.imageStartKey] = im.uploadId; used.add(im); }
    }
    if (mi.firstImageKey) {
      const im = by.image.find((i) => i.role === 'first_frame' && !used.has(i)) || by.image.find((i) => !used.has(i));
      if (im) { input[mi.firstImageKey] = im.uploadId; used.add(im); }
    }
    if (mi.lastImageKey) {
      const im = by.image.find((i) => i.role === 'last_frame' && !used.has(i)) || by.image.find((i) => !used.has(i));
      if (im) { input[mi.lastImageKey] = im.uploadId; used.add(im); }
    }
    if (mi.imageRefKey && by.image[0]) input[mi.imageRefKey] = by.image[0].uploadId;
    const remainingImg = by.image.filter((i) => !used.has(i));
    if (mi.imageArrayKey && (remainingImg.length || mi.imageArrayRequired)) input[mi.imageArrayKey] = remainingImg.map((i) => i.uploadId);
    if (mi.videoSingleKey && by.video[0]) input[mi.videoSingleKey] = by.video[0].uploadId;
    if (mi.videoArrayKey && by.video.length) input[mi.videoArrayKey] = by.video.map((i) => i.uploadId);
    if (mi.audioSingleKey && by.audio[0]) input[mi.audioSingleKey] = by.audio[0].uploadId;
    if (mi.audioArrayKey && by.audio.length) input[mi.audioArrayKey] = mi.audioArrayWrap === 'audio_id' ? by.audio.map((i) => ({ audio_id: i.uploadId })) : by.audio.map((i) => i.uploadId);
    for (const field of mi.requiredAssetKeys || []) {
      const v = input[field];
      if (v == null || (Array.isArray(v) && !v.length)) throw new ProviderError(`${label} : le mode « ${mi.mode} » exige une référence pour ${field}.`);
    }
    for (const rule of mi.anyOfRefs || []) {
      if (!rule.keys.some((k) => input[k] != null && input[k] !== '')) throw new ProviderError(`${label} : le mode « ${mi.mode} » exige ${rule.label || rule.keys.join(' ou ')}.`);
    }
    return input;
  }

  async function createQuote(modelId, mode, input, signal) {
    const { res, text } = await request('POST', '/quotes', { json: { model: modelId, mode, input }, signal, timeoutMs: 60000 });
    if (!res.ok) throw failure(res.status, text, 'devis');
    const d = parseJson(text)?.data;
    if (!d?.id || d.maximum == null || !Number.isFinite(Number(d.maximum))) throw new ProviderError(`${label} : réponse de devis Wivy incomplète.`);
    return { id: String(d.id), estimate: d.estimate != null ? String(d.estimate) : String(d.maximum), maximum: String(d.maximum), currency: String(d.currency || 'USD'), expiresAt: d.expiresAt || null };
  }

  // Free: upload the references, ask Wivy for a quote, keep a server-side ticket for confirmation.
  async function quotePlan({ model, prompt, params, items = [], finalPrompt, signal, update }) {
    const mode = model?.caps?.wivy?.mode;
    if (!mode) throw new ProviderError(`${label} : mode Wivy absent pour ce modèle.`);
    const mi = await ensureModeInfo(model.model, mode);
    const uploaded = [];
    let n = 0;
    for (const it of items || []) {
      if (signal?.aborted) throw signal.reason;
      n++;
      update?.(`${label} : envoi de la référence ${n}/${items.length}…`);
      const p = await refPayload(it, signal);
      const uploadId = await uploadAsset(p.buf, p.mime, `${it.assetId}.${p.ext}`, { signal, update });
      uploaded.push({ ...it, uploadId });
    }
    const input = buildInput(mi, { prompt: finalPrompt, params, refs: uploaded });
    update?.(`${label} : demande de devis…`);
    const q = await createQuote(model.model, mode, input, signal);
    const token = crypto.randomBytes(24).toString('hex');
    pruneTickets();
    const ticket = {
      token, quoteId: q.id, maximum: q.maximum, estimate: q.estimate, currency: q.currency, expiresAt: q.expiresAt,
      kind: model.kind, mode, modelId: model.model, modelKey: model.id, input, finalPrompt, params, refs: (items || []).map((i) => i.assetId),
      workspaceKey: currentWorkspace().key, userId: currentWorkspace().userId || null,
      createdAt: Date.now(), claimed: false,
    };
    tickets.set(token, ticket);
    const details = {};
    if (input[mi.durationKey] != null) details.seconds = mi.durationUnit === 'ms' ? input[mi.durationKey] / 1000 : input[mi.durationKey];
    if (input[mi.resolutionKey] != null) details.resolution = input[mi.resolutionKey];
    if (input[mi.ratioKey] != null) details.ratio = input[mi.ratioKey];
    if (input[mi.voiceKey]) details.voice = input[mi.voiceKey];
    if (input[mi.targetLangKey]) details.targetLang = input[mi.targetLangKey];
    return { ok: true, token, id: q.id, maximum: q.maximum, estimate: q.estimate, currency: q.currency, expiresAt: q.expiresAt, kind: model.kind, mode, model: model.model, modelLabel: model.label, ...details };
  }
  function lookupQuote(token) { pruneTickets(); const t = typeof token === 'string' ? tickets.get(token) || null : null; if (!t) return null; if (t.workspaceKey && t.workspaceKey !== currentWorkspace().key) return null; return t; }
  function claimQuote(token) { const t = lookupQuote(token); if (!t || t.claimed) return null; t.claimed = true; return t; }

  async function submitQuote(job, ctx, quoteId, maximum) {
    const idem = String(job.idem || job.id || crypto.randomUUID()).slice(0, 200);
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      let res; let text; let retryAfter = 0;
      try {
        ({ res, text } = await request('POST', '/requests', { json: { quoteId, maximum }, headers: { 'Idempotency-Key': idem }, signal: ctx.signal, timeoutMs: 60000 }));
        retryAfter = Number(res.headers.get('retry-after')) || 0;
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        if (attempt >= 4) throw new ProviderError(`${label} : soumission incertaine (${scrub(e.message || e)}). Ne relance pas une nouvelle génération : conserve le devis et la clé d’idempotence pour vérifier l’opération dans Wivy.`, { ambiguous: true });
        await sleepMs(attempt * 5000, ctx.signal);
        continue;
      }
      if (res.ok) {
        const j = parseJson(text); const d = j?.data || j || {};
        const id = d.id || d.operationId || d.operation?.id;
        if (!id || typeof id !== 'string') throw new ProviderError(`${label} : réponse de soumission sans identifiant d’opération.`);
        return String(id);
      }
      const err = failure(res.status, text, 'soumission');
      if (!(err.status === 429 || err.status >= 500) || attempt >= 4) {
        if (err.status === 409 && /quote|expired|devis/i.test(text || '')) throw new ProviderError(`${label} : devis refusé ou expiré (${scrub(err.message)}). Rien n’a été soumis.`, { status: 409 });
        throw err;
      }
      await sleepMs(Math.min(30000, Math.max(3000, (retryAfter || attempt * 5) * 1000)), ctx.signal);
    }
    throw new ProviderError(`${label} : soumission impossible.`);
  }

  // Extract output URLs from the result contract (which wraps outputs in a few shapes).
  function extractMediaUrls(data, kind = 'video') {
    const URL_KEYS = ['url', 'signed_url', 'signedUrl', 'download_url', 'downloadUrl', 'result_url', 'resultUrl', 'output_url', 'outputUrl', 'video_url', 'videoUrl', 'audio_url', 'audioUrl', 'sound_url', 'soundUrl', 'music_url', 'musicUrl', 'file_url', 'fileUrl', 'media_url', 'mediaUrl', 'src', 'href'];
    const SKIP = /^(poster|thumbnail|thumb|preview|cover|icon|avatar)/i;
    const found = []; const seen = new Set();
    const push = (url, hint = '') => {
      if (typeof url !== 'string' || !isPublicHttpsUrl(url) || seen.has(url)) return;
      seen.add(url); found.push({ url, hint: String(hint || '').toLowerCase() });
    };
    const walk = (node, depth, hint) => {
      if (!node || depth > 8 || found.length > 30) return;
      if (typeof node === 'string') {
        if (/^https:\/\//i.test(node) && /\.(?:mp4|mov|webm|m4v|png|jpe?g|webp|gif|mp3|wav|m4a|aac|ogg|flac|opus)(?:\?|#|$)/i.test(node)) push(node, hint);
        return;
      }
      if (Array.isArray(node)) { for (const x of node) walk(x, depth + 1, hint); return; }
      if (typeof node !== 'object') return;
      const local = [node.kind, node.type, node.media_type, node.mime_type, node.mime, node.format, hint].filter(Boolean).join(' ').toLowerCase();
      for (const k of URL_KEYS) if (typeof node[k] === 'string' && !SKIP.test(k) && isPublicHttpsUrl(node[k])) push(node[k], local);
      for (const [k, v] of Object.entries(node)) {
        if (URL_KEYS.includes(k) || SKIP.test(k)) continue;
        walk(v, depth + 1, /^(videos?|outputs?|results?|assets?|files?|generations?|items?|data)$/i.test(k) ? `${k} ${local}` : local);
      }
    };
    walk(data, 0, '');
    if (!found.length) return [];
    const videoLike = (x) => /video|mp4|webm|quicktime|mov/.test(x.hint) || /\.(?:mp4|mov|webm|m4v)(?:\?|#|$)/i.test(x.url);
    const imageLike = (x) => /image|jpe?g|png|webp|gif/.test(x.hint) || /\.(?:png|jpe?g|webp|gif)(?:\?|#|$)/i.test(x.url);
    const audioLike = (x) => /audio|music|speech|sound|voice|mp3|wav|m4a|aac|ogg|flac|opus/.test(x.hint) || /\.(?:mp3|wav|m4a|aac|ogg|flac|opus)(?:\?|#|$)/i.test(x.url);
    if (kind === 'video') {
      const vids = found.filter(videoLike);
      if (vids.length) return vids.map((x) => x.url);
      const others = found.filter((x) => !imageLike(x) && !audioLike(x));
      return (others.length ? others : found.filter((x) => !imageLike(x))).map((x) => x.url);
    }
    if (kind === 'audio') {
      const auds = found.filter(audioLike);
      if (auds.length) return auds.map((x) => x.url);
      const others = found.filter((x) => !imageLike(x) && !videoLike(x));
      return (others.length ? others : found).map((x) => x.url);
    }
    return found.map((x) => x.url);
  }

  async function resolveAssetUrls(data, ctx) {
    const ids = [];
    const walk = (o, depth = 0) => {
      if (!o || depth > 6 || ids.length >= 4 || typeof o !== 'object') return;
      if (Array.isArray(o)) { for (const x of o) walk(x, depth + 1); return; }
      const hint = [o.kind, o.type, o.media_type].filter(Boolean).join(' ').toLowerCase();
      const id = o.assetId || o.asset_id || o.id;
      if (typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) && (!hint || /video|audio|music|sound|speech|voice/.test(hint))) ids.push(id);
      for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, depth + 1);
    };
    walk(data);
    const urls = [];
    for (const id of [...new Set(ids)].slice(0, 4)) {
      try {
        const { res, text } = await request('GET', `/assets/${encodeURIComponent(id)}`, { signal: ctx.signal, timeoutMs: 30000 });
        if (!res.ok) continue;
        const a = parseJson(text)?.data || parseJson(text) || {};
        const direct = a.url || a.signedUrl || a.signed_url || a.downloadUrl || a.download_url || a.download?.url;
        if (typeof direct === 'string' && isPublicHttpsUrl(direct)) urls.push(direct);
      } catch { /* try next */ }
    }
    return [...new Set(urls)];
  }

  async function download(url, signal, maxBytes = 600 * 1024 * 1024) {
    let at = url;
    for (let hop = 0; hop < 6; hop++) {
      if (!isPublicHttpsUrl(at)) throw new ProviderError(`${label} : adresse de résultat refusée (https public uniquement).`);
      const headers = hostOf(at) === apiHost() ? { Authorization: `Bearer ${key()}` } : {};
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), 180000);
      const onAbort = () => ctrl.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await fetch(at, { headers, signal: ctrl.signal, redirect: 'manual' });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          at = new URL(res.headers.get('location'), at).href;
          res.body?.cancel().catch(() => {});
          continue;
        }
        if (!res.ok) {
          res.body?.cancel().catch(() => {});
          throw new ProviderError(`${label} : téléchargement du résultat HTTP ${res.status}`, { status: res.status, retryable: res.status >= 500 || res.status === 429 });
        }
        const len = Number(res.headers.get('content-length') || 0);
        if (len && len > maxBytes) throw new ProviderError(`${label} : résultat trop volumineux.`);
        const chunks = []; let total = 0;
        for await (const c of res.body) {
          total += c.length;
          if (total > maxBytes) throw new ProviderError(`${label} : résultat trop volumineux.`);
          chunks.push(Buffer.from(c));
        }
        return Buffer.concat(chunks);
      } catch (e) {
        if (e instanceof ProviderError) throw e;
        if (signal?.aborted) throw e;
        throw new ProviderError(`${label} : téléchargement du résultat impossible (${scrub(e.message || e)})`, { retryable: true });
      } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
    }
    throw new ProviderError(`${label} : trop de redirections pour télécharger le résultat.`);
  }
  async function downloadWithRetries(url, signal) {
    for (let i = 1; ; i++) {
      try { return await download(url, signal); } catch (e) {
        if (signal?.aborted || (e instanceof ProviderError && !e.retryable) || i >= 4) throw e;
        await sleepMs(i * 5000, signal);
      }
    }
  }

  async function fetchResult(job, ctx, opId) {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      let res; let text; let retryAfter = 0;
      try {
        ({ res, text } = await request('GET', `/requests/${encodeURIComponent(opId)}/result`, { signal: ctx.signal, timeoutMs: 45000 }));
        retryAfter = Number(res.headers.get('retry-after')) || 0;
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        if (attempt >= 70) throw new ProviderError(`${label} : résultat indisponible (${scrub(e.message || e)}). Clique « Vérifier » plus tard.`);
        await sleepMs(4000, ctx.signal); continue;
      }
      const j = parseJson(text);
      const code = String(j?.error?.code || '').toUpperCase();
      if (res.ok) {
        const data = j?.data ?? j;
        if (data && data.pending === true) { await sleepMs(3000, ctx.signal); continue; }
        let urls = extractMediaUrls(data, job.kind === 'audio' ? 'audio' : 'video');
        if (!urls.length) urls = await resolveAssetUrls(data, ctx);
        if (urls.length) {
          ctx.update({ statusText: `${label} : téléchargement du résultat…`, progress: 97 });
          const bufs = [];
          for (const u of urls.slice(0, 4)) {
            try { bufs.push(await downloadWithRetries(u, ctx.signal)); }
            catch (e) { if (!bufs.length) throw new ProviderError(`${label} : la génération a réussi (opération ${opId}) mais le téléchargement a échoué : ${scrub(e.message || e)}. Clique « Vérifier » plus tard pour le récupérer sans repayer.`); }
          }
          if (bufs.length) return bufs;
        }
        if (attempt < 10) { await sleepMs(3000, ctx.signal); continue; }
        throw new ProviderError(`${label} : opération ${opId} terminée mais aucun fichier résultat trouvé. Clique « Vérifier » plus tard.`);
      }
      if (code === 'RESULT_PENDING' || res.status === 409 || res.status === 425 || res.status === 429 || res.status >= 500) {
        await sleepMs(Math.min(15000, Math.max(3000, (retryAfter || 4) * 1000)), ctx.signal); continue;
      }
      if (code === 'GENERATION_FAILED') throw new ProviderError(`${label} : génération échouée sur Wivy (opération ${opId}).`);
      throw failure(res.status, text, 'résultat');
    }
    throw new ProviderError(`${label} : résultat toujours en préparation (opération ${opId}). Clique « Vérifier » plus tard.`);
  }

  async function pollOperation(job, ctx, opId) {
    const t0 = Date.now(); const maxMs = 2 * 3600e3; let errors = 0;
    for (let i = 0; ; i++) {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      let st = null; let retryAfter = 0;
      try {
        const { res, text } = await request('GET', `/requests/${encodeURIComponent(opId)}`, { signal: ctx.signal, timeoutMs: 30000 });
        retryAfter = Number(res.headers.get('retry-after')) || 0;
        if (res.status === 404) throw new ProviderError(`${label} : opération ${opId} introuvable.`, { status: 404 });
        if (!res.ok) throw failure(res.status, text, 'suivi');
        const j = parseJson(text); st = j?.data || j;
        if (!st) throw new ProviderError(`${label} : réponse de suivi illisible.`);
        errors = 0;
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        if (e instanceof ProviderError && e.status && e.status < 500 && e.status !== 429) throw e;
        errors++;
        if (errors >= 20) throw new ProviderError(`${label} : suivi impossible (${scrub(e.message || e)}). L’opération ${opId} continue peut-être : clique « Vérifier » plus tard.`);
      }
      if (st) {
        const status = String(st.jobStatus || st.status || '').toLowerCase();
        if (status === 'succeeded' || status === 'completed' || status === 'success') return fetchResult(job, ctx, opId);
        if (['failed', 'expired', 'canceled', 'cancelled', 'review', 'submission_unknown', 'rejected', 'error'].includes(status)) {
          const raw = st.error || st.failure || st.operation?.error;
          const reason = raw ? (typeof raw === 'string' ? raw : raw.message || raw.code || JSON.stringify(raw)) : status;
          const fin = st.operation?.state ? ` (état financier : ${st.operation.state})` : '';
          throw new ProviderError(`${label} : génération ${status} — ${scrub(reason)}${fin}. Vérifie l’opération dans Wivy ; ne relance pas automatiquement.`);
        }
        const labelStatus = { preparing: 'en préparation', queued: 'en file', running: 'en cours', processing: 'en cours', pending: 'en attente', submitted: 'soumise', created: 'en préparation' }[status] || status || 'en cours';
        const stage = st.stage ? ` (${st.stage})` : '';
        const mins = Math.max(0, Math.floor((Date.now() - t0) / 60000));
        const prog = Number(st.progress ?? st.percent ?? st.operation?.progress);
        ctx.update({ statusText: `${label} : ${labelStatus}${stage}${mins ? ` — ${mins} min` : ''}`, ...(Number.isFinite(prog) && prog > 0 && prog < 100 ? { progress: Math.max(2, Math.min(99, Math.round(prog))) } : {}) });
      }
      if (Date.now() - t0 > maxMs) throw new ProviderError(`${label} : opération ${opId} toujours en cours après ${Math.round(maxMs / 60000)} min. Clique « Vérifier » plus tard.`);
      const waitMs = retryAfter > 0 ? Math.min(60000, Math.max(3000, retryAfter * 1000)) : (i < 5 ? 3500 : i < 20 ? 7000 : 12000);
      await sleepMs(waitMs, ctx.signal);
    }
  }

  async function generate(job, ctx) {
    const modelId = job.model;
    const label2 = job.modelLabel || label;
    if (job.remoteId) {
      ctx.update({ statusText: `Reprise du suivi Wivy (${job.remoteId})…` });
      return pollOperation(job, ctx, job.remoteId);
    }
    const q = job.quote;
    if (!q?.id || !q.maximum || !q.input || !q.mode) throw new ProviderError(`${label2} : devis Wivy manquant pour cette génération — relance la demande pour obtenir un nouveau devis.`);
    const acceptedMax = Number(q.maximum);
    let quoteId = q.id; let maximum = String(q.maximum); let quoteInput = q.input;
    const exp = Date.parse(q.expiresAt || '');
    if (!Number.isFinite(exp) || exp <= Date.now() + 2000) {
      ctx.update({ statusText: `${label2} : devis expiré — nouvelle demande de devis (plafond confirmé ${q.maximum} ${q.currency || 'USD'})…` });
      const nq = await createQuote(modelId, q.mode, quoteInput, ctx.signal);
      if (Number(nq.maximum) > acceptedMax + 1e-9) throw new ProviderError(`${label2} : le devis ${q.maximum} ${q.currency || 'USD'} a expiré et le nouveau maximum est ${nq.maximum} USD, au-dessus du montant confirmé. Rien n’a été soumis : relance la génération pour accepter le nouveau devis.`);
      quoteId = nq.id; maximum = nq.maximum;
      ctx.update({ quote: { ...q, id: nq.id, maximum: nq.maximum, estimate: nq.estimate, currency: nq.currency || q.currency || 'USD', expiresAt: nq.expiresAt } }, { persist: true });
    }
    ctx.update({ statusText: `${label2} : soumission du devis (max ${maximum} ${q.currency || 'USD'})…`, progress: 2 });
    const opId = await submitQuote(job, ctx, quoteId, maximum);
    ctx.update({ remoteId: opId, statusText: `${label2} : en préparation…`, progress: 3 }, { persist: true });
    return pollOperation(job, ctx, opId);
  }

  async function test() {
    try {
      const { res, text } = await request('GET', '/models', { timeoutMs: 20000 });
      if (!res.ok) return { ok: false, message: failure(res.status, text, 'test').message };
      const j = parseJson(text);
      const items = Array.isArray(j?.data?.items) ? j.data.items : Array.isArray(j?.data) ? j.data : [];
      const videos = items.filter((m) => m && m.modality === 'video' && (!m.status || m.status === 'active'));
      const audios = items.filter((m) => m && m.modality === 'audio' && (!m.status || m.status === 'active'));
      const muse = videos.some((m) => m.id === 'muse-video-2');
      const b = await balance();
      return { ok: true, message: `${videos.length} modèles vidéo${audios.length ? `, ${audios.length} audio` : ''}${muse ? ' (dont Muse Video 2)' : ''}${b ? ` · solde ${String(b.amount).replace('.', ',')} $` : ''}` };
    } catch (e) { return { ok: false, message: scrub(e.message || String(e)) }; }
  }

  return { name, label, type, catalog, video: generate, audio: generate, test, balance, quotePlan, lookupQuote, claimQuote };
}
