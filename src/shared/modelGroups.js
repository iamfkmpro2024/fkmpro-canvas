// Catalogue classification for the model picker: family/series, tier (Fast / Full) and capability
// chips (references, duration, resolution, formats). Pure functions, shared by the UI and the tests.

// Ordered rules: first match wins (HappyWan before Wan, GPT Image before GPT, Nano Banana before Gemini).
const FAMILY_RULES = [
  ['seedance', 'Seedance', /seedance/i],
  ['happywan', 'HappyWan', /happy[\s-]?wan/i],
  ['wan', 'Wan', /(^|[\s\-_/])wan(\s*\d|\b)/i],
  ['veo', 'Veo', /(^|[\s\-_/])veo\b/i],
  ['omni', 'Omni', /omni/i],
  ['kling', 'Kling', /kling/i],
  ['minimax', 'MiniMax', /minimax|hailuo/i],
  ['sora', 'Sora', /sora/i],
  ['vidu', 'Vidu', /vidu/i],
  ['runway', 'Runway', /runway/i],
  ['pixverse', 'PixVerse', /pixverse/i],
  ['gpt-image', 'GPT Image', /gpt[\s-]?image|chatgpt[\s-]?image|dall[\s-]?e/i],
  ['nano-banana', 'Nano Banana', /nano[\s-]?banana/i],
  ['gemini', 'Gemini', /gemini/i],
  ['seedream', 'Seedream', /seedream/i],
  ['novelai', 'NovelAI', /novelai/i],
  ['midjourney', 'Midjourney', /midjourney/i],
  ['flux', 'FLUX', /(^|[\s\-_/])flux\b/i],
  ['imagen', 'Imagen', /imagen/i],
  ['claude', 'Claude', /claude/i],
  ['deepseek', 'DeepSeek', /deepseek/i],
  ['kimi', 'Kimi', /kimi/i],
  ['glm', 'GLM', /(^|[\s\-_/])glm\b/i],
  ['gpt', 'GPT', /(^|[\s\-_/])gpt/i],
  ['muse', 'Muse', /muse/i],
  ['qwen', 'Qwen', /qwen|qwq/i],
  ['grok', 'Grok', /grok/i],
  ['llama', 'Llama', /llama/i],
  ['eleven', 'Eleven', /eleven/i],
  ['audio-other', 'Audio', /audio isolation|dubbing|voice changer/i],
];

export function modelFamily(m) {
  if (!m) return { id: 'other', label: 'Autres' };
  if (m.provider === 'demo' || m.caps?.family === 'demo') return { id: 'demo', label: 'Démo' };
  // The readable label first (Guagu internal ids like seedance416 can label a Wan model), then the model id.
  for (const text of [m.label || '', m.model || '']) {
    for (const [id, label, re] of FAMILY_RULES) if (re.test(text)) return { id, label };
  }
  const fam = m.caps?.family;
  if (fam === 'upup') return { id: 'upup', label: 'UpUp' };
  if (fam && !['guagu', 'other'].includes(fam)) return { id: String(fam), label: String(fam).charAt(0).toUpperCase() + String(fam).slice(1) };
  return { id: 'other', label: m.providerLabel || 'Autres' };
}

// Fast tier = Flash / Fast / Lite / Mini / Haiku / Turbo / Highspeed models, Full = the rest.
export function modelTier(m) {
  if (!m || m.provider === 'demo' || m.caps?.family === 'demo') return 'full';
  const text = `${m.label || ''} ${m.model || ''}`;
  return /flash|\b(fast|lite|mini|haiku|turbo|instant|highspeed|rapide)\b/i.test(text) ? 'fast' : 'full';
}

export function durationLabel(sec) {
  if (!sec) return '';
  if (Array.isArray(sec.options) && sec.options.length) {
    const vals = [...new Set(sec.options.map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
    if (!vals.length) return '';
    return vals.length === 1 ? `${vals[0]} s` : `${vals.join('/')} s`;
  }
  const a = Number(sec.min), b = Number(sec.max);
  if (sec.min == null || sec.max == null) return '';
  return a === b ? `${a} s` : `${a}–${b} s`;
}

export function modelChips(m) {
  const caps = m?.caps || {};
  const out = [];
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  if (m?.kind === 'video') {
    const r = caps.refs || {};
    const imgs = n(r.image?.max ?? caps.maxRefs);
    const vids = n(r.video?.max);
    const auds = n(r.audio?.max);
    if (imgs) out.push(`${imgs} image${imgs > 1 ? 's' : ''}`);
    if (vids) out.push(`${vids} vidéo${vids > 1 ? 's' : ''}`);
    if (auds) out.push(`${auds} audio${auds > 1 ? 's' : ''}`);
    const dur = durationLabel(caps.seconds);
    if (dur) out.push(dur);
    if (caps.resolutions?.length) out.push(caps.resolutions.join(' · '));
    if (caps.audioOut === 'native') out.push('Son natif');
    if (caps.requiresImage) out.push('Image obligatoire');
  } else if (m?.kind === 'image') {
    if (caps.maxRefs != null && Number.isFinite(Number(caps.maxRefs))) {
      const refs = Number(caps.maxRefs);
      out.push(refs > 0 ? `${refs} image${refs > 1 ? 's' : ''} de réf.` : 'Sans réf.');
    }
    if (caps.resolutions?.length) out.push(caps.resolutions.join(' · '));
    if (caps.counts?.length > 1) out.push(`1–${Math.max(...caps.counts)} par appel`);
  } else if (m?.kind === 'audio') {
    const kindLabel = { tts: 'Synthèse vocale', music: 'Musique', sfx: 'Effets sonores', 'voice-changer': 'Changement de voix', isolation: 'Isolation vocale', dubbing: 'Doublage' }[caps.audioKind];
    if (kindLabel) out.push(kindLabel);
    if (caps.voices?.length) out.push(`${caps.voices.length} voix`);
    const dur = durationLabel(caps.seconds);
    if (dur) out.push(dur);
    if (caps.instrumental) out.push('Instrumental');
    if (caps.loop) out.push('Boucle');
    if (caps.targetLanguages?.length) out.push(`${caps.targetLanguages.length} langues`);
    const r = caps.refs || {};
    if (r.anyOf) out.push('1 audio ou vidéo');
    else if (r.audio?.min) out.push('1 audio requis');
    else if (r.video?.min) out.push('1 vidéo requise');
    else if (r.audio?.max || r.video?.max) out.push('Réf. audio/vidéo');
    if (caps.requiresPrompt === false) out.push('Sans texte');
  } else if (caps.vision) out.push('Vision');
  return out;
}

export function modelFormats(m) {
  const r = m?.caps?.ratios;
  return Array.isArray(r) && r.length ? r.join(' · ') : '';
}
