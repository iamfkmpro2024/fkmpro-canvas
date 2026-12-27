// Formatting, ids, costs and prompt assembly shared by the pages and the canvas.
export const uid = (p = 'n') => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
export const cx = (...a) => a.filter(Boolean).join(' ');
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const nf = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 3 });
export const fmtNum = (n) => nf.format(n);
export const currencyText = (unit) => (unit === '$' || /^usd$/i.test(String(unit || '')) ? '$' : /^pts?$/i.test(String(unit || '')) ? 'pts' : 'cr');
export const fmtMoney = (amount, unit = 'cr') => `${fmtNum(amount)} ${currencyText(unit)}`;
export function fmtBytes(b) {
  if (!b && b !== 0) return '';
  const u = ['o', 'Ko', 'Mo', 'Go', 'To']; let i = 0; let v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 && i ? 1 : 0).replace('.', ',')} ${u[i]}`;
}
export function fmtDate(t, withTime = true) {
  if (!t) return '';
  const d = new Date(t);
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }) + (withTime ? ` · ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}` : '');
}
export function fmtTime(t) { return new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }); }
export function fmtDay(t) {
  const d = new Date(t); const today = new Date(); const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Aujourd’hui';
  if (d.toDateString() === y.toDateString()) return 'Hier';
  return d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
}
export function relTime(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'à l’instant';
  if (s < 3600) return `il y a ${Math.round(s / 60)} min`;
  if (s < 86400) return `il y a ${Math.round(s / 3600)} h`;
  return fmtDate(t, false);
}

// ---------------------------------------------------------------- models
export function allModels(catalog) { return catalog ? [...catalog.image, ...catalog.video, ...catalog.text, ...(catalog.audio || [])] : []; }
export function modelsFor(catalog, kind) { return (catalog?.[kind] || []).filter((m) => !m.disabled); }
export function findModel(catalog, id) { return allModels(catalog).find((m) => m.id === id) || null; }
export function pickModel(catalog, kind, wanted, defaults) {
  const list = modelsFor(catalog, kind);
  return list.find((m) => m.id === wanted) || list.find((m) => m.id === defaults?.[kind]) || list.find((m) => m.provider !== 'demo') || list[0] || null;
}
export function defaultParams(kind, model, prev = {}) {
  const caps = model?.caps || {};
  if (kind === 'image') return {
    ratio: caps.ratios?.includes(prev.ratio) ? prev.ratio : caps.ratios?.includes('16:9') ? '16:9' : caps.ratios?.[0] || '1:1',
    resolution: caps.resolutions?.includes(prev.resolution) ? prev.resolution : caps.resolutions?.includes('2K') ? '2K' : caps.resolutions?.[0] || '1K',
    count: caps.counts?.includes(prev.count) ? prev.count : (caps.counts?.[0] || 1),
  };
  if (kind === 'video') {
    const sec = caps.seconds || { def: 5 };
    let s = Number(prev.seconds) || sec.def;
    if (sec.options) s = sec.options.includes(s) ? s : sec.def; else s = clamp(s, sec.min ?? 1, sec.max ?? 30);
    return { ratio: caps.ratios?.includes(prev.ratio) ? prev.ratio : caps.ratios?.[0] || '16:9', resolution: caps.resolutions?.[0] || '720p', seconds: s };
  }
  if (kind === 'audio') {
    const out = {};
    if (Array.isArray(caps.voices) && caps.voices.length) out.voice = caps.voices.includes(prev.voice) ? prev.voice : (caps.defaultVoice || caps.voices[0]);
    if (caps.seconds) {
      const sec = caps.seconds; let s = Number(prev.seconds);
      if (!Number.isFinite(s)) s = sec.def ?? 5;
      if (sec.options?.length) s = sec.options.includes(s) ? s : sec.def;
      else { const step = Number(sec.step) || 1; s = clamp(s, sec.min ?? 0.5, sec.max ?? 60); s = Math.round(s / step) * step; s = clamp(s, sec.min ?? 0.5, sec.max ?? 60); }
      out.seconds = s;
    }
    if (caps.instrumental) out.instrumental = !!prev.instrumental;
    if (caps.loop) out.loop = !!prev.loop;
    if (Array.isArray(caps.targetLanguages) && caps.targetLanguages.length) out.targetLang = caps.targetLanguages.includes(prev.targetLang) ? prev.targetLang : (caps.defaultTargetLang || caps.targetLanguages[0]);
    return out;
  }
  return {};
}
export function estimate(model, params = {}) {
  const p = model?.price;
  if (!p) return null;
  if (model.provider === 'demo') return { amount: 0, label: 'gratuit' };
  if (p.per === 'tokens') return { amount: null, label: 'au token' };
  if (p.amount === null || p.amount === undefined) return { amount: null, label: 'prix inconnu' };
  let a = p.amount;
  if (model.kind === 'image') a = (p.tiers?.[params.resolution] ?? p.amount) * (params.count || 1);
  if (model.kind === 'video') {
    const unit = p.tiers?.[params.resolution] ?? p.amount;
    a = p.per === 'second' ? unit * (params.seconds || 5) : unit;
  }
  if (model.kind === 'audio') {
    if (p.per === '1000chars') return { amount: null, unit: p.unit || '$', label: `${fmtMoney(p.amount, p.unit || '$')} / 1000 car.`, rate: true };
    if (p.per === 'minute') return { amount: null, unit: p.unit || '$', label: `${fmtMoney(p.amount, p.unit || '$')} / min`, rate: true };
    if (p.per === 'second') { const sec = Number(params.seconds) || 5; a = p.amount * sec; }
  }
  a = Math.round(a * 1000) / 1000;
  return { amount: a, unit: p.unit || 'cr', label: fmtMoney(a, p.unit) };
}
// Convertit un coût fournisseur natif en crédits SaaS (affichage ; le serveur reste l'autorité).
export function saasPrice(model, cost, settings) {
  const saas = settings?.saas;
  if (!saas) return null;
  if (model?.provider === 'demo') return { amount: 0, unit: 'cr', label: 'gratuit', saas: true };
  const raw = String(cost?.unit || model?.price?.unit || 'cr').trim().toLowerCase();
  const unit = !raw || raw === 'cr' || raw.includes('credit') ? 'cr' : (raw === '$' || raw.includes('usd')) ? '$' : (raw === '€' || raw.includes('eur')) ? '€' : (raw === 'pts' || raw.includes('point')) ? 'pts' : raw;
  const rate = Number(saas.creditsPerUnit?.[unit] ?? 1);
  let credits;
  if (cost?.amount !== null && cost?.amount !== undefined && Number.isFinite(Number(cost.amount))) credits = Math.ceil(Number(cost.amount) * rate * 1e6) / 1e6;
  else if (model?.kind === 'text' || /token/i.test(String(cost?.label || ''))) credits = Number(saas.textRequestCredits) || 0;
  else credits = Number(saas.unknownPriceCredits) || 0;
  credits = Math.round(credits * 10000) / 10000;
  return { amount: credits, unit: 'cr', label: `${fmtNum(credits)} crédit${credits > 1 ? 's' : ''} SaaS`, saas: true };
}

export function priceLabel(m) {
  if (!m?.price) return '';
  if (m.provider === 'demo') return 'gratuit';
  if (m.price.per === 'tokens') return 'au token';
  if (m.price.amount == null) return 'prix inconnu';
  const per = { image: '/image', call: m.kind === 'video' ? '/clip' : m.kind === 'audio' ? '/audio' : '/appel', second: '/s', minute: '/min', '1000chars': '/1000 car.' }[m.price.per] || '';
  return `${fmtMoney(m.price.amount, m.price.unit)}${per}`;
}
export function specLabel(kind, params = {}) {
  if (kind === 'image') return [params.ratio, params.resolution, `${params.count || 1} image${(params.count || 1) > 1 ? 's' : ''}`].filter(Boolean).join(' · ');
  if (kind === 'video') return [params.ratio, params.resolution, params.seconds ? `${params.seconds} s` : ''].filter(Boolean).join(' · ');
  if (kind === 'audio') return [params.voice, params.targetLang ? String(params.targetLang).toUpperCase() : '', params.seconds ? `${params.seconds} s` : '', params.instrumental ? 'instrumental' : '', params.loop ? 'boucle' : ''].filter(Boolean).join(' · ');
  return '';
}

// ---------------------------------------------------------------- graph
export const KIND_LABEL = { image: 'Image', video: 'Vidéo', text: 'Texte', audio: 'Audio' };
// Light preview for big images (server builds a 1280 px JPEG on first request); full file otherwise.
export const thumbOf = (o) => (!o ? null : o.thumb || (o.kind === 'image' && o.id && (o.width > 1280 || o.height > 1280) ? `/thumbs/${o.id}.jpg` : o.url));
export const currentOutput = (n) => { const o = n?.data?.outputs; if (!o?.length) return null; return o[clamp(n.data.current ?? o.length - 1, 0, o.length - 1)]; };

// Inputs of a node = sources of its incoming edges, numbered per kind (Image1, Image2, Texte1...).
export function collectInputs(nodeId, nodes, edges) {
  const counters = { image: 0, video: 0, text: 0, audio: 0 };
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = [];
  for (const e of edges) {
    if (e.target !== nodeId) continue;
    const n = byId.get(e.source);
    if (!n || !KIND_LABEL[n.type]) continue;
    counters[n.type]++;
    const o = currentOutput(n);
    out.push({ edgeId: e.id, node: n, kind: n.type, index: counters[n.type], tag: `${KIND_LABEL[n.type]}${counters[n.type]}`, assetId: o?.id || null, url: o?.url || null, thumb: thumbOf(o), text: n.type === 'text' ? (n.data?.text || '') : undefined });
  }
  return out;
}
// keepMedia: video prompts keep @Image1 / @Video1 / @Audio1 / @Alias — the server translates them for the provider.
export function assemblePrompt(prompt, inputs, { keepMedia = false } = {}) {
  const texts = inputs.filter((i) => i.kind === 'text' && i.text?.trim());
  const used = new Set();
  let p = String(prompt || '');
  p = p.replace(/@Texte(\d+)/gi, (m, n) => { const t = texts.find((x) => x.index === Number(n)); if (!t) return m; used.add(t); return t.text.trim(); });
  if (!keepMedia) p = p.replace(/@Image(\d+)/gi, (m, n) => `[Image ${n}]`).replace(/@Vid[ée]o(\d+)/gi, (m, n) => `[Vidéo ${n}]`).replace(/@Audio(\d+)/gi, (m, n) => `[Audio ${n}]`);
  const context = texts.filter((t) => !used.has(t)).map((t) => t.text.trim());
  const full = [...context, p.trim()].filter(Boolean).join('\n\n');
  const refs = inputs.filter((i) => i.kind !== 'text' && i.assetId).map((i) => i.assetId);
  return { prompt: full, refs };
}
export function fileKind(file) {
  const t = file?.type || '';
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  const ext = (file?.name || '').split('.').pop().toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'].includes(ext)) return 'image';
  if (['mp4', 'mov', 'webm'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'audio';
  return null;
}
export function download(url, name) {
  const a = document.createElement('a'); a.href = url; a.download = name || ''; document.body.appendChild(a); a.click(); a.remove();
}

// Library / history asset -> item for the « Comparer A / B » view.
export const compareItemFromAsset = (a, title) => ({ id: a.id, url: a.url, thumb: a.thumbUrl && a.thumbUrl !== a.url ? a.thumbUrl : undefined, kind: a.kind, width: a.width, height: a.height, name: a.name, title: title || a.name, meta: [a.model, a.width && `${a.width} × ${a.height}`].filter(Boolean).join(' · ') });
