// Multimodal references of a video node, on the canvas side: connected nodes (role stored on the link,
// mention name stored on the source node) + continuity sheets of the scene, and the prompt actually sent.
import { collectInputs, currentOutput, assemblePrompt, estimate } from '../util.js';
import { checkRefs, audioDirectionText, roleSupport, normalizeItems, videoCost, KIND_FR } from '../shared/multimodal.js';

export const SHEET_TYPES = [
  { id: 'character', label: 'Personnage', role: 'identity' },
  { id: 'set', label: 'Décor', role: 'set' },
  { id: 'light', label: 'Lumière', role: 'style' },
  { id: 'palette', label: 'Palette', role: 'style' },
  { id: 'style', label: 'Style', role: 'style' },
  { id: 'ambience', label: 'Ambiance', role: 'environment' },
];
const SHEET = Object.fromEntries(SHEET_TYPES.map((t) => [t.id, t]));
export const sheetLabel = (type) => SHEET[type]?.label || 'Fiche';
export const voiceAlias = (sh) => (sh?.alias ? `Voix${sh.alias}` : '');
const esc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Sheets of a scene: the ones ticked in « Distribution » + the ones named in the prompt (@Rayane, @VoixNana).
export function effectiveCast(node, sheets = []) {
  const cast = new Set(node?.data?.cast || []);
  const text = `${node?.data?.prompt || ''} ${JSON.stringify(node?.data?.audio || '')}`;
  for (const sh of sheets) {
    if (!sh.alias || cast.has(sh.id)) continue;
    if (new RegExp(`@(${esc(sh.alias)}|${esc(voiceAlias(sh))})(?![\\p{L}\\p{N}_])`, 'iu').test(text)) cast.add(sh.id);
  }
  return [...cast];
}

// Items sent with a video generation (same shape as the server's).
export function refItemsFor(node, nodes, edges, sheets = []) {
  if (!node) return [];
  const inputs = collectInputs(node.id, nodes, edges);
  const edgeById = new Map(edges.map((e) => [e.id, e]));
  const items = [];
  for (const i of inputs) {
    if (i.kind === 'text' || !i.assetId) continue;
    const o = currentOutput(i.node);
    items.push({ assetId: i.assetId, kind: i.kind, role: edgeById.get(i.edgeId)?.data?.role || 'auto', alias: i.node.data?.alias || '', tag: i.tag, duration: o?.duration || null, name: i.node.data?.title, source: 'edge', edgeId: i.edgeId, nodeId: i.node.id, thumb: i.thumb, url: i.url });
  }
  for (const id of effectiveCast(node, sheets)) {
    const sh = sheets.find((s) => s.id === id);
    if (!sh) continue;
    sh.images.forEach((assetId, k) => items.push({ assetId, kind: 'image', role: SHEET[sh.type]?.role || 'identity', alias: sh.alias || '', name: `${sh.name}${sh.images.length > 1 ? ` (${k + 1})` : ''}`, source: 'sheet', sheetId: sh.id, thumb: sh.imageUrls?.[k] || null }));
    if (sh.voiceAssetId && sh.voiceConsent) items.push({ assetId: sh.voiceAssetId, kind: 'audio', role: 'voice', alias: voiceAlias(sh), name: `Voix de ${sh.name}`, source: 'sheet', sheetId: sh.id });
  }
  return items;
}

// Sheets descriptions written at the top of the prompt (the server turns @Rayane into the right reference).
export function continuityText(node, sheets = []) {
  const lines = [];
  for (const id of effectiveCast(node, sheets)) {
    const sh = sheets.find((s) => s.id === id);
    if (!sh || !sh.description?.trim()) continue;
    lines.push(`${sh.alias ? `@${sh.alias}` : sh.name} (${sheetLabel(sh.type).toLowerCase()}) : ${sh.description.trim()}`);
  }
  return lines.length ? `Continuité — à respecter dans toute la scène :\n${lines.join('\n')}` : '';
}

// Prompt of a video node as sent: continuity + prompt (@Texte expanded, media mentions kept) + audio direction.
export function videoPromptOf(node, inputs, sheets) {
  const base = assemblePrompt(node.data.prompt, inputs, { keepMedia: true }).prompt;
  return [continuityText(node, sheets), base, audioDirectionText(node.data.audio)].filter((x) => x && x.trim()).join('\n\n');
}

// Request references for the server: only what it needs.
export const requestRefs = (items) => items.map((i) => ({ assetId: i.assetId, role: i.role || 'auto', ...(i.alias ? { alias: i.alias } : {}), ...(i.tag ? { tag: i.tag } : {}) }));

// Everything the composer shows for a video node + model: counts, problems, cost.
export function analyse(model, items, params, settings) {
  if (!model) return null;
  const chk = checkRefs({ caps: model.caps, label: model.label, items, seconds: params?.seconds, storageReady: !!settings?.storage?.ready });
  const cost = model.provider === 'demo' ? { amount: 0 } : model.kind === 'video' ? videoCost(model, params?.seconds || 5, items, params?.resolution) : estimate(model, params);
  return { ...chk, cost };
}

// Closest model on a provider that accepts direct file uploads, compatible with the current references.
// Used when a GoodAPI model is blocked only because private HTTPS reference storage is not configured.
export function fallbackModel(currentModel, catalog, items, params, settings) {
  if (!currentModel || !items?.length || !catalog?.video?.length) return null;
  const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const tokenSet = (m) => new Set((fold(`${m.label || ''} ${m.model || ''} ${m.caps?.engine || ''}`).match(/[a-z]+|\d+(?:\.\d+)*/g) || []).filter((t) => t.length > 1));
  const weight = (t) => (/^\d/.test(t) ? 3 : t === 'flash' || t === 'pro' || t === 'mini' ? 2 : 1);
  const cur = tokenSet(currentModel);
  const fit = (m) => {
    const sec = m.caps?.seconds;
    let seconds = Number(params?.seconds) || sec?.def || 5;
    if (sec) { if (sec.min && seconds < sec.min) seconds = sec.min; if (sec.max && seconds > sec.max) seconds = sec.max; }
    return { ...params, seconds };
  };
  let best = null;
  for (const m of catalog.video) {
    if (!m || m.id === currentModel.id || m.disabled || m.provider === 'demo' || m.provider === currentModel.provider) continue;
    const transport = m.caps?.refs?.transport;
    if (!transport || transport === 'https-url' || transport === 'none') continue;
    const a = analyse(m, items, fit(m), settings);
    if (!a || a.errors.length) continue;
    const cand = tokenSet(m);
    let score = 0;
    for (const t of cur) if (cand.has(t)) score += weight(t);
    if (!score) continue;
    // Prefer Guagu (direct upload), then other direct providers; Wivy last (requires a confirmed quote).
    const rank = transport === 'guagu-asset' ? 3 : transport === 'wivy-upload' ? 1 : 2;
    const cost = a.cost?.amount ?? Number.POSITIVE_INFINITY;
    if (!best || rank > best.rank || (rank === best.rank && (score > best.score || (score === best.score && cost < best.cost)))) best = { model: m, rank, score, cost };
  }
  return best ? best.model : null;
}

// What breaks if this node switches to another model (never detached silently: the user decides).
export function switchProblems(nextModel, items, params, settings) {
  if (!nextModel || !items.length) return [];
  const a = analyse(nextModel, items, { ...params, seconds: params?.seconds }, settings);
  return a ? a.errors : [];
}

export function roleBadge(model, kind, role) {
  const s = roleSupport(model?.caps, kind, role);
  return s.mode === 'api' ? { cls: 'api', text: 'natif' } : s.mode === 'prompt' ? { cls: 'prompt', text: 'via prompt' } : { cls: 'none', text: 'impossible' };
}
export const kindFr = (k) => KIND_FR[k] || k;
export { normalizeItems };
