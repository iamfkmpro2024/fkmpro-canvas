// Generation jobs: validation, cost estimate, queue with per-kind concurrency, persistence and resume.
import { getSettings } from './settings.mjs';
import { PROVIDERS, findModel, getCatalog } from './catalog.mjs';
import { allJobs, getJob, putJob, addAsset, getAsset, assetUrl, thumbUrl as storeThumbUrl, flushAssets } from './store.mjs';
import { HttpError, newId, uuid, isSafeId, scrub, slug } from './util.mjs';
import { goodapiImageCaps, goodapiVideoCaps } from './models.mjs';
import { needsThumb, ensureThumb, referenceBytes } from './media.mjs';
import { assetPath } from './store.mjs';
import { storageConfig } from './settings.mjs';
import { REF_ROLES, TAG_RE, aliasProblem, checkRefs, compilePrompt, citationFormat, orderItems, videoCost } from '../src/shared/multimodal.js';
import { ensureDuration, toGuaguAssets, toSignedUrls, cleanupJob } from './transport.mjs';
import { currentWorkspace, isSaasMode, listWorkspaceKeys, runWithWorkspaceKey } from './workspace.mjs';
import { priceModelJob, reserveJob, settleHold, releaseHold, markHoldReview, getHold, reopenHold, chargeTextCall, refundTextCall } from './credits.mjs';


const queue = [];
const running = { image: 0, video: 0, text: 0, audio: 0 };
const controllers = new Map();
let shuttingDown = false;

export function publicAsset(a) {
  return { id: a.id, kind: a.kind, mime: a.mime, name: a.name, url: assetUrl(a), thumbUrl: needsThumb(a) ? storeThumbUrl(a) : assetUrl(a), width: a.width, height: a.height, duration: a.duration, bytes: a.bytes, origin: a.origin, category: a.category, folderId: a.folderId, library: !!a.library, canvasId: a.canvasId, jobId: a.jobId, createdAt: a.createdAt, prompt: a.prompt, model: a.model };
}
export function publicJob(j) {
  const outputs = (j.outputs || []).map((id) => { try { return publicAsset(getAsset(id)); } catch { return { id, missing: true }; } });
  const { idem, system, quote, holdId, ...rest } = j;
  const q = quote ? { id: quote.id, maximum: quote.maximum, currency: quote.currency, expiresAt: quote.expiresAt, mode: quote.mode } : undefined;
  return { ...rest, ...(q ? { quote: q } : {}), outputs, providerType: PROVIDERS[j.provider]?.type || '' };
}

export function estimateCost(model, params, items = []) {
  const p = model?.price;
  if (!p) return null;
  if (p.per === 'tokens' || p.amount === null || p.amount === undefined) return { amount: null, unit: p.unit || 'cr', label: 'facturé au token' };
  if (model.kind === 'video') {
    const v = videoCost(model, params.seconds || 5, items, params.resolution);
    return { amount: v.amount, unit: p.unit || 'cr', provider: model.provider, ...(v.refSec ? { refVideoSeconds: v.refSec } : {}), ...(v.unknownRefSurcharge && items.some((i) => i.kind === 'video') ? { note: 'les vidéos de référence sont facturées en plus par ce palier (montant non publié)' } : {}) };
  }
  if (model.kind === 'audio') {
    if (p.per === '1000chars') return { amount: null, unit: p.unit || '$', provider: model.provider, label: 'devis Wivy requis (au nombre de caractères)' };
    if (p.per === 'minute') return { amount: null, unit: p.unit || '$', provider: model.provider, label: 'devis Wivy requis (tarif à la minute)' };
    if (p.per === 'second') { const sec = Number(params.seconds) || 5; return { amount: Math.round(p.amount * sec * 1000) / 1000, unit: p.unit || '$', provider: model.provider }; }
    return { amount: Math.round(p.amount * 1000) / 1000, unit: p.unit || '$', provider: model.provider };
  }
  let amount = p.amount;
  if (model.kind === 'image') amount = (p.tiers?.[params.resolution] ?? p.amount) * (params.count || 1);
  return { amount: Math.round(amount * 1000) / 1000, unit: p.unit || 'cr', provider: model.provider };
}

// References sent by the interface: asset ids (old screens) or { assetId, role, alias(es), tag(s) }.
async function resolveItems(raw) {
  const items = [];
  for (const r of (Array.isArray(raw) ? raw : []).slice(0, 80)) {
    const o = typeof r === 'string' ? { assetId: r } : r && typeof r === 'object' ? r : null;
    if (!o || !isSafeId(o.assetId)) continue;
    const a = getAsset(o.assetId); // 404 if a reference file was deleted
    const role = typeof o.role === 'string' && (REF_ROLES[a.kind] || []).some((x) => x.id === o.role) ? o.role : 'auto';
    const aliases = [...new Set([o.alias, ...(Array.isArray(o.aliases) ? o.aliases : [])].filter((x) => typeof x === 'string' && x && !aliasProblem(x)))];
    const tags = [...new Set([o.tag, ...(Array.isArray(o.tags) ? o.tags : [])].filter((x) => typeof x === 'string' && TAG_RE.test(x)))];
    const duration = a.kind === 'image' ? null : await ensureDuration(a).catch(() => null);
    items.push({ assetId: a.id, kind: a.kind, role, aliases, tags, duration, name: a.name });
  }
  return items;
}

// Everything decided before a video is sent: checks against the model's real capabilities, prompt with the
// @mentions translated for this provider, cost. Shared by createJob and the free « Aperçu de la requête ».
async function planVideo(model, input, params, prompt) {
  const items = await resolveItems(input.refs);
  const caps = model.caps || {};
  const chk = checkRefs({ caps, label: model.label, items, seconds: params.seconds, storageReady: !!storageConfig(), strictDurations: true });
  const comp = compilePrompt(prompt, chk.items, { format: citationFormat(caps) });
  const errors = [...chk.errors];
  if (caps.promptMax && comp.prompt.length > caps.promptMax) errors.push(`Prompt trop long pour ${model.label} : ${comp.prompt.length} caractères envoyés (carte des références comprise), ${caps.promptMax} au plus.`);
  if (caps.requiresImage && !chk.counts.image) errors.push(`${model.label} exige une image de départ : relie un nœud image.`);
  const warnings = [...chk.warnings, ...(comp.unknown.length ? [`Mention${comp.unknown.length > 1 ? 's' : ''} sans fichier relié : ${comp.unknown.join(', ')} (laissée${comp.unknown.length > 1 ? 's' : ''} telle${comp.unknown.length > 1 ? 's' : ''} quelle${comp.unknown.length > 1 ? 's' : ''}).`] : [])];
  return { items: comp.ordered, errors, warnings, infos: chk.infos, finalPrompt: comp.prompt, counts: chk.counts, estimate: estimateCost(model, params, comp.ordered), transport: caps.refs?.transport || null, citation: citationFormat(caps) };
}
// Everything decided before an audio clip is sent: references checked against the model's real caps,
// prompt length, cost estimate. Wivy audio modes take their references in dedicated fields (audio_id / video_id).
async function planAudio(model, input, params, prompt) {
  const items = await resolveItems(input.refs);
  const caps = model.caps || {};
  const chk = checkRefs({ caps, label: model.label, items, seconds: params.seconds, storageReady: !!storageConfig(), strictDurations: true });
  const errors = [...chk.errors];
  if (caps.promptMax && prompt.length > caps.promptMax) errors.push(`Texte trop long pour ${model.label} : ${prompt.length} caractères, ${caps.promptMax} au plus.`);
  if (caps.requiresPrompt !== false && !String(prompt || '').trim()) errors.push(`Écris un texte (script, description ou consigne) pour ${model.label}.`);
  return { items: chk.items, errors, warnings: [], infos: chk.infos, finalPrompt: prompt, counts: chk.counts, estimate: estimateCost(model, params, chk.items), transport: caps.refs?.transport || null, citation: null };
}
const blocked = (errors) => new HttpError(400, errors.length === 1 ? errors[0] : `Génération bloquée (${errors.length} problèmes) :\n• ${errors.join('\n• ')}`, { errors });

function sanitizeParams(kind, caps, p = {}) {
  const out = {};
  if (kind === 'image' || kind === 'video') {
    out.ratio = caps.ratios?.includes(p.ratio) ? p.ratio : caps.ratios?.[0] || '1:1';
    out.resolution = caps.resolutions?.includes(p.resolution) ? p.resolution : caps.resolutions?.[0] || '1K';
  }
  if (kind === 'image') { const c = Number(p.count) || 1; const choices = caps.counts || [1]; out.count = choices.includes(c) ? c : (choices[0] || 1); }
  if (kind === 'video') {
    const sec = caps.seconds || { min: 5, max: 10, def: 5 };
    let s = Math.round(Number(p.seconds) || sec.def);
    if (sec.options) s = sec.options.includes(s) ? s : sec.def;
    else { s = Math.max(sec.min, Math.min(sec.max, s)); if (sec.exclude?.includes(s)) s += 1; }
    out.seconds = s;
  }
  if (kind === 'audio') {
    if (Array.isArray(caps.voices) && caps.voices.length) out.voice = caps.voices.includes(p.voice) ? p.voice : (caps.defaultVoice || caps.voices[0]);
    if (caps.seconds) {
      const sec = caps.seconds;
      let s = Number.isFinite(Number(p.seconds)) ? Number(p.seconds) : (sec.def ?? 5);
      if (sec.options?.length) s = sec.options.includes(s) ? s : sec.def;
      else {
        s = Math.max(sec.min ?? 0.5, Math.min(sec.max ?? 60, s));
        const step = Number(sec.step) || 1;
        s = Math.round(s / step) * step;
        s = Math.max(sec.min ?? 0.5, Math.min(sec.max ?? 60, s));
      }
      out.seconds = s;
    }
    if (caps.instrumental) out.instrumental = !!p.instrumental;
    if (caps.loop) out.loop = !!p.loop;
    if (Array.isArray(caps.targetLanguages) && caps.targetLanguages.length) out.targetLang = caps.targetLanguages.includes(p.targetLang) ? p.targetLang : (caps.defaultTargetLang || caps.targetLanguages[0]);
  }
  return out;
}

// The same click must never create two jobs, even when its two requests arrive at the same time.
const inflightRequests = new Map(); // workspace:clientRequestId -> pending creation
export function createJob(input) {
  const crid = typeof input?.clientRequestId === 'string' ? input.clientRequestId.slice(0, 80) : null;
  if (!crid) return createJobOnce(input);
  const key = `${currentWorkspace().key}:${crid}`;
  if (inflightRequests.has(key)) return inflightRequests.get(key);
  const p = createJobOnce(input).finally(() => inflightRequests.delete(key));
  inflightRequests.set(key, p);
  return p;
}
async function createJobOnce(input) {
  const wsKey = currentWorkspace().key;
  const kind = input?.kind;
  if (!['image', 'video', 'text', 'audio'].includes(kind)) throw new HttpError(400, 'Type de génération inconnu');
  const model = await findModel(String(input.modelId || ''));
  if (!model) throw new HttpError(400, 'Modèle indisponible — actualise le catalogue ou choisis-en un autre.');
  const KIND_WHAT = { image: 'des images', video: 'des vidéos', text: 'du texte', audio: 'de l’audio' };
  if (model.kind !== kind) throw new HttpError(400, `Ce modèle produit ${KIND_WHAT[model.kind] || model.kind}, pas ${KIND_WHAT[kind] || kind}.`);
  if (model.disabled) throw new HttpError(400, 'Ce modèle est en pause chez le fournisseur.');
  const prompt = String(input.prompt || '').trim();
  if (!prompt && !(kind === 'audio' && model.caps?.requiresPrompt === false)) throw new HttpError(400, kind === 'audio' ? 'Écris le texte à générer (script, description ou consigne) avant de lancer.' : 'Écris une consigne (prompt) avant de générer.');
  if (prompt.length > 20000) throw new HttpError(400, 'Consigne trop longue (20 000 caractères max).');
  // The same click sent twice (network retry, double submit) must not pay twice.
  const clientRequestId = typeof input.clientRequestId === 'string' ? input.clientRequestId.slice(0, 80) : null;
  if (clientRequestId) { const prev = allJobs().find((j) => j.clientRequestId === clientRequestId && Date.now() - j.createdAt < 3600e3); if (prev) return publicJob(prev); }
  const params = sanitizeParams(kind, model.caps || {}, input.params);
  let plan = null;
  if (kind === 'video') {
    plan = await planVideo(model, input, params, prompt);
    if (plan.errors.length) throw blocked(plan.errors); // never pay for a generation that would ignore connected references
  } else if (kind === 'audio') {
    plan = await planAudio(model, input, params, prompt);
    if (plan.errors.length) throw blocked(plan.errors);
  }
  const refs = plan ? plan.items.map((i) => i.assetId) : [...new Set((Array.isArray(input.refs) ? input.refs : []).map((r) => (typeof r === 'string' ? r : r?.assetId)).filter(isSafeId))].slice(0, 30);
  const refAssets = refs.map((id) => getAsset(id)); // 404 if a reference file was deleted
  if (kind !== 'video' && kind !== 'audio') {
    const other = [...new Set(refAssets.filter((a) => a.kind !== 'image').map((a) => (a.kind === 'video' ? 'vidéo' : 'audio')))];
    if (other.length) throw new HttpError(400, `Les références ${other.join(' et ')} ne servent qu’aux nœuds vidéo ou audio : détache-les de ce nœud (seules les images servent de référence ici).`);
  }
  const nImg = refAssets.filter((a) => a.kind === 'image').length;
  if (kind !== 'video' && kind !== 'audio' && model.caps?.requiresImage && !nImg) throw new HttpError(400, `${model.label} exige une image de départ : relie un nœud image.`);
  if (kind === 'text') {
    if (nImg && !model.caps?.vision) throw new HttpError(400, `${model.label} ne lit pas les images : détache les images reliées ou choisis un autre modèle.`);
    if (nImg > 6) throw new HttpError(400, `Au plus 6 images peuvent être lues par le modèle texte (${nImg} reliées).`);
  } else if (kind === 'image') {
    const max = model.caps?.maxRefs ?? 8;
    if (nImg > max) throw new HttpError(400, max === 0 ? `${model.label} ne prend pas d’image de référence : détache les images reliées.` : `${model.label} accepte au plus ${max} image${max > 1 ? 's' : ''} de référence (${nImg} reliées) : détaches-en ${nImg - max}.`);
  }
  // Fail closed on spending: above the threshold, or a video whose price is unknown, needs an explicit confirmation.
  // Wivy is different: a free quote gives the exact maximum, which must be accepted as-is (no debit without it).
  const provider = PROVIDERS[model.provider];
  const isWivy = provider?.type === 'wivy';
  let estimate = plan ? plan.estimate : estimateCost(model, params);
  let wivyTicket = null;
  if (isWivy) {
    if (!provider.quotePlan) throw new HttpError(400, 'Wivy : devis indisponible pour ce fournisseur.');
    wivyTicket = input.quoteToken ? provider.lookupQuote(String(input.quoteToken)) : null;
    if (!wivyTicket) throw new HttpError(409, 'Devis Wivy requis ou expiré : relance la génération pour obtenir un nouveau devis gratuit.');
    if (wivyTicket.claimed) throw new HttpError(409, 'Ce devis Wivy a déjà été utilisé — relance la génération pour obtenir un nouveau devis.');
    const sameRefs = JSON.stringify(wivyTicket.refs) === JSON.stringify(plan.items.map((i) => i.assetId));
    if ((wivyTicket.kind && wivyTicket.kind !== kind) || wivyTicket.modelKey !== model.id || wivyTicket.finalPrompt !== plan.finalPrompt || JSON.stringify(wivyTicket.params) !== JSON.stringify(params) || !sameRefs) {
      throw new HttpError(409, 'Le devis Wivy ne correspond plus à cette requête (prompt, réglages ou références modifiés) : relance la génération pour obtenir un nouveau devis.');
    }
    const maxNum = Number(wivyTicket.maximum);
    const curSym = wivyTicket.currency === 'USD' ? '$' : (wivyTicket.currency || '$');
    const maxTxt = `${maxNum.toFixed(2).replace('.', ',')} ${curSym}`;
    if (input.confirmed !== true) throw new HttpError(409, `Wivy — devis maximum ${maxTxt}. Confirme ce montant pour lancer la génération.`);
    const seenW = Number(input.confirmedCost);
    if (!Number.isFinite(seenW) || Math.abs(seenW - maxNum) > 1e-9) throw new HttpError(409, `Wivy — le devis maximum est ${maxTxt} : confirme exactement ce montant.`);
    estimate = { amount: Math.round(maxNum * 1e6) / 1e6, unit: '$', provider: model.provider, label: `${maxTxt} (devis maximum)`, quote: true };
  } else {
    const unknownPrice = !estimate || estimate.amount === null || estimate.amount === undefined;
    const threshold = getSettings().confirmAbove ?? 1;
    const needsConfirm = model.provider !== 'demo' && (unknownPrice ? kind !== 'text' : estimate.amount > 0 && estimate.amount >= threshold);
    if (needsConfirm && input.confirmed !== true) {
      throw new HttpError(409, unknownPrice ? `Prix inconnu pour ${model.label} : ${kind === 'video' ? 'une vidéo coûte souvent plusieurs crédits' : 'chaque image est facturée'}. Lancer quand même ?` : `${model.label} — coût estimé ${estimate.amount} cr${estimate.note ? ` (${estimate.note})` : ''}. Lancer ?`);
    }
    // The amount the user saw and confirmed: the server's own estimate must not be higher (durations rounded,
    // reference-video surcharge…). Otherwise ask again with the real amount.
    const seen = Number(input.confirmedCost);
    if (input.confirmed === true && model.provider !== 'demo' && !unknownPrice && Number.isFinite(seen) && input.confirmedCost !== null && estimate.amount > seen + Math.max(0.01, seen * 0.02)) {
      throw new HttpError(409, `${model.label} — le coût réel est ${estimate.amount} cr${estimate.note ? ` (${estimate.note})` : ''}, plus que les ${seen} cr affichés. Lancer quand même ?`);
    }
  }
  const jobId = newId('job');
  const saasPrice = isSaasMode() ? priceModelJob(model, estimate, kind) : null;
  const job = {
    id: jobId, workspaceId: wsKey, userId: currentWorkspace().userId || null, ...(saasPrice ? { saas: saasPrice, holdId: null } : {}), kind, provider: model.provider, model: model.model, modelId: model.id, modelLabel: model.label,
    prompt, system: typeof input.system === 'string' && input.system.trim() ? input.system.slice(0, 8000) : kind === 'text' ? SYS.text : undefined, mode: input.mode || undefined,
    params, refs, ...(plan ? { items: plan.items, finalPrompt: plan.finalPrompt, warnings: plan.warnings.length ? plan.warnings : undefined } : {}), clientRequestId: clientRequestId || undefined, canvasId: isSafeId(input.canvasId) ? input.canvasId : null, nodeId: typeof input.nodeId === 'string' ? input.nodeId.slice(0, 80) : null,
    ...(wivyTicket ? { quote: { id: wivyTicket.quoteId, maximum: wivyTicket.maximum, estimate: wivyTicket.estimate, currency: wivyTicket.currency, expiresAt: wivyTicket.expiresAt, mode: wivyTicket.mode, input: wivyTicket.input } } : {}),
    status: 'queued', progress: 0, statusText: 'En file d’attente', error: null, outputs: [], text: null,
    estimate, remoteId: null, idem: uuid(), createdAt: Date.now(),
  };
  let hold = null;
  if (saasPrice) {
    hold = await reserveJob({ workspaceKey: wsKey, userId: currentWorkspace().userId || null, jobId: job.id, amountMicro: saasPrice.micro, priceSnapshot: { ...saasPrice, modelId: model.id, model: model.model, provider: model.provider, kind }, idempotencyKey: clientRequestId || null, modelId: model.id, provider: model.provider });
    job.holdId = hold.id;
    job.saas = { ...saasPrice, holdId: hold.id };
  }
  if (wivyTicket && !provider.claimQuote(wivyTicket.token)) {
    if (hold) await releaseHold(hold.id, 'wivy_quote_claim_failed').catch(() => {});
    throw new HttpError(409, 'Ce devis Wivy a déjà été utilisé — relance la génération pour obtenir un nouveau devis.');
  }
  try { putJob(job, { now: true }); } catch (e) {
    if (hold) await releaseHold(hold.id, 'job_write_failed').catch(() => {});
    throw new HttpError(500, `Enregistrement impossible (${scrub(e.message)}) : rien n’a été lancé.`);
  }
  queue.push({ key: wsKey, id: job.id });
  pump();
  return publicJob(job);
}

// Free preflight quote for providers that price per exact input (Wivy): validates the request, uploads
// references and returns the exact maximum without creating a job or charging anything.
export async function quoteJob(providerName, input = {}) {
  const model = await findModel(String(input.modelId || ''));
  if (!model) throw new HttpError(400, 'Modèle indisponible — actualise le catalogue ou choisis-en un autre.');
  if (model.provider !== providerName) throw new HttpError(400, 'Ce modèle n’appartient pas à cette API.');
  const prov = PROVIDERS[model.provider];
  if (!prov?.quotePlan) throw new HttpError(400, `${prov?.label || providerName} ne propose pas de devis.`);
  if (model.kind !== 'video' && model.kind !== 'audio') throw new HttpError(400, `${model.label} : devis indisponible pour ce type de modèle.`);
  if (model.disabled) throw new HttpError(400, 'Ce modèle est en pause chez le fournisseur.');
  const prompt = String(input.prompt || '').trim();
  if (!prompt && !(model.kind === 'audio' && model.caps?.requiresPrompt === false)) throw new HttpError(400, 'Écris une consigne (prompt) avant de demander un devis.');
  if (prompt.length > 20000) throw new HttpError(400, 'Consigne trop longue (20 000 caractères max).');
  const params = sanitizeParams(model.kind, model.caps || {}, input.params);
  const plan = model.kind === 'audio' ? await planAudio(model, input, params, prompt) : await planVideo(model, input, params, prompt);
  if (plan.errors.length) throw blocked(plan.errors);
  const q = await prov.quotePlan({ model, prompt, params, items: plan.items, finalPrompt: plan.finalPrompt });
  if (isSaasMode() && q && q.maximum !== undefined) {
    const amount = Number(q.maximum);
    const saas = priceModelJob(model, { amount: Number.isFinite(amount) ? amount : null, unit: q.currency || '$' }, model.kind);
    return { ...q, saas };
  }
  return q;
}

function queueId(entry) { return typeof entry === 'string' ? entry : entry.id; }
function queueKey(entry) { return typeof entry === 'string' ? currentWorkspace().key : entry.key; }
function pump() {
  const conc = getSettings().concurrency;
  for (let i = 0; i < queue.length;) {
    const entry = queue[i];
    const key = queueKey(entry); const id = queueId(entry);
    const job = runWithWorkspaceKey(key, () => getJob(id));
    if (!job || job.status !== 'queued') { queue.splice(i, 1); continue; }
    if (running[job.kind] < (conc[job.kind] || 2)) {
      queue.splice(i, 1);
      runWithWorkspaceKey(key, () => { const fresh = getJob(id); if (fresh && fresh.status === 'queued') run(fresh); });
    } else i++;
  }
}

function fallbackModel(job) { // when the catalog is unreachable while resuming a job
  if (job.kind === 'audio') return { id: job.modelId, provider: job.provider, model: job.model, label: job.modelLabel, kind: 'audio', caps: {}, keyRole: 'audio' };
  const pt = PROVIDERS[job.provider]?.type || (job.provider === 'goodapi' ? 'goodapi' : 'guagu');
  const caps = pt === 'goodapi' ? (job.kind === 'video' ? goodapiVideoCaps(job.model) : goodapiImageCaps(job.model)) : { ratios: ['16:9', '9:16'], resolutions: ['720p'], seconds: { def: 5 } };
  return { id: job.modelId, provider: job.provider, model: job.model, label: job.modelLabel, kind: job.kind, caps, keyRole: job.kind };
}

async function run(job) {
  running[job.kind]++;
  const ctrl = new AbortController();
  controllers.set(job.id, ctrl);
  job.status = 'running'; job.startedAt = job.startedAt || Date.now(); job.statusText = job.remoteId ? 'Reprise du suivi…' : 'Génération…';
  let interrupted = false;
  try {
    // On disk BEFORE anything is sent: after a crash a 'queued' job would be sent (and billed) again.
    try { putJob(job, { now: true }); } catch (e) { throw new Error(`Écriture sur le disque impossible (${scrub(e.message)}) : génération non lancée.`); }
    const model = (await findModel(job.modelId).catch(() => null)) || fallbackModel(job);
    const provider = PROVIDERS[job.provider];
    if (!provider?.[job.kind]) throw new Error(`${provider?.label || job.provider} ne gère pas ce type de génération.`);
    const refs = [];
    if (job.kind === 'image' || job.kind === 'text') { // image / text jobs: images only, loaded now (huge ones as a 2048 px copy)
      for (const a of job.refs.map((id) => getAsset(id)).filter((x) => x.kind === 'image')) refs.push({ id: a.id, kind: a.kind, name: a.name, ...(await referenceBytes(a, assetPath(a), ctrl.signal)) });
    }
    // Videos: references in the order sent, transported the way the provider demands (see transport.mjs).
    const items = job.kind === 'video' ? orderItems(job.items || job.refs.map((id) => { const a = getAsset(id); return { assetId: id, kind: a.kind, role: 'auto' }; })) : [];
    const ctx = {
      signal: ctrl.signal, refs, items, model,
      update(patch, opts) { Object.assign(job, patch); putJob(job, { now: !!opts?.persist }); },
      imageBuffer: (it) => { const a = getAsset(it.assetId); return referenceBytes(a, assetPath(a), ctrl.signal); },
      guaguAssets: (upload) => toGuaguAssets(items, { upload, signal: ctrl.signal, onProgress: (t) => ctx.update({ statusText: t }) }),
      signedUrls: () => toSignedUrls(items, { jobId: job.id, signal: ctrl.signal, onProgress: (t) => ctx.update({ statusText: t }) }),
    };
    if (job.kind === 'text') {
      job.text = await provider.text(job, ctx);
    } else {
      const bufs = await provider[job.kind](job, ctx);
      const base = slug(job.prompt, 28) || job.kind;
      const created = bufs.map((buf, i) => addAsset(buf, { name: `${base}-${i + 1}`, origin: 'generated', canvasId: job.canvasId, jobId: job.id, prompt: job.prompt, model: job.modelLabel }));
      job.outputs = created.map((a) => a.id);
      flushAssets(); // the index lists the new files before the job says 'done'
      for (const a of created) {
        if (a.kind === 'audio') await ensureDuration(a).catch(() => {}); // duration known for the player and later reference limits
        else ensureThumb(a, assetPath(a)).catch(() => {}); // ready before the UI asks
      }
    }
    job.status = 'done'; job.progress = 100; job.statusText = '';
  } catch (e) {
    if (shuttingDown && ctrl.signal.aborted) { interrupted = true; return; }
    job.status = 'error'; job.statusText = ''; job.error = scrub(e?.message || String(e)).slice(0, 600);
    job.ambiguous = !!(e?.ambiguous || job.remoteId || job.keepRefs);
  } finally {
    controllers.delete(job.id);
    running[job.kind]--;
    if (!interrupted) {
      const mayRun = job.status === 'error' && job.remoteId && !job.remoteFinal; // tracking stopped, the provider task may still need its references
      if (job.kind === 'video' && !job.keepRefs && !mayRun) cleanupJob(job.id).catch(() => {}); // temporary signed copies are deleted (kept until expiry if a task may exist)
      job.finishedAt = Date.now();
      try { putJob(job, { now: true }); } catch (e) { console.error('[jobs] état final non écrit :', scrub(e.message)); }
      if (job.holdId && isSaasMode()) {
        try {
          if (job.status === 'done') await settleHold(job.holdId, null, { modelId: job.modelId, provider: job.provider, kind: job.kind });
          else if (job.status === 'error') {
            if (job.ambiguous) await markHoldReview(job.holdId);
            else await releaseHold(job.holdId, 'job_error');
          }
        } catch (e) { console.error('[credits] règlement du job impossible :', scrub(e?.message || e)); }
      }
      pump();
    }
  }
}

// Free « Aperçu de la requête »: what would be sent, to which provider, how, for how much — nothing is created.
// deep = also ask the provider for free when it can (Guagu: official upload + /estimate).
export async function previewJob(input) {
  const model = await findModel(String(input?.modelId || ''));
  if (!model) throw new HttpError(400, 'Modèle indisponible — actualise le catalogue ou choisis-en un autre.');
  if (model.kind !== 'video') throw new HttpError(400, 'L’aperçu de requête concerne les nœuds vidéo.');
  const prompt = String(input.prompt || '').trim();
  const params = sanitizeParams('video', model.caps || {}, input.params);
  const plan = await planVideo(model, input, params, prompt);
  const out = { ok: !plan.errors.length, model: { id: model.id, label: model.label, provider: model.provider }, params, ...plan, ...(isSaasMode() ? { saas: priceModelJob(model, plan.estimate, 'video') } : {}) };
  const prov = PROVIDERS[model.provider];
  if (input.deep && out.ok && prov?.precheck && plan.items.length) {
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé')), 180000);
    try {
      const fake = { model: model.model, params, finalPrompt: plan.finalPrompt, prompt };
      const ctx = { signal: ctrl.signal, model, items: plan.items, update() {}, guaguAssets: (upload) => toGuaguAssets(plan.items, { upload, signal: ctrl.signal }) };
      out.providerCheck = await prov.precheck(fake, ctx);
    } catch (e) { out.providerCheck = { ok: false, message: scrub(e.message) }; } finally { clearTimeout(timer); }
  }
  return out;
}

export function listJobs({ ids, canvasId, kind, status, limit = 300 } = {}) {
  let list = allJobs();
  if (ids) { const set = new Set(ids); list = list.filter((j) => set.has(j.id)); }
  if (canvasId) list = list.filter((j) => j.canvasId === canvasId);
  if (kind) list = list.filter((j) => j.kind === kind);
  if (status) list = list.filter((j) => (status === 'active' ? ['queued', 'running'].includes(j.status) : j.status === status));
  return list.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(publicJob);
}

export async function retryCheck(id) { // re-follow a video whose tracking stopped (task still alive at the provider)
  const job = getJob(id);
  if (!job) throw new HttpError(404, 'Génération introuvable');
  // A provider task id to follow, or a Guagu order (idempotent key: the same order is found or recreated once).
  const prov = PROVIDERS[job.provider];
  if (job.status !== 'error' || !(job.remoteId || (['guagu', 'zhiying', 'upup'].includes(prov?.type) && job.idem))) throw new HttpError(400, 'Rien à reprendre pour cette génération.');
  if (isSaasMode()) {
    let hold = job.holdId ? await getHold(job.holdId) : null;
    if (!hold || ['released', 'settled'].includes(hold.status)) {
      const prev = job.saas || priceModelJob({ provider: job.provider, id: job.modelId, kind: job.kind }, job.estimate, job.kind);
      hold = await reserveJob({ workspaceKey: currentWorkspace().key, userId: currentWorkspace().userId || null, jobId: job.id, amountMicro: prev.micro || 0, priceSnapshot: { ...prev, modelId: job.modelId, provider: job.provider, kind: job.kind }, modelId: job.modelId, provider: job.provider });
    } else if (hold.status === 'review') await reopenHold(job.holdId);
    job.holdId = hold.id; job.saas = { ...(job.saas || {}), holdId: hold.id };
  }
  job.status = 'queued'; job.error = null; job.ambiguous = false; job.statusText = 'Reprise du suivi…'; job.resumed = true;
  putJob(job, { now: true }); queue.push({ key: currentWorkspace().key, id: job.id }); pump();
  return publicJob(job);
}

// Called once at start: resume what a previous run left unfinished.
export function resumeJobs() {
  const wsKey = currentWorkspace().key;
  for (const job of allJobs()) {
    const entry = { key: wsKey, id: job.id };
    if (job.status === 'queued') { queue.push(entry); continue; }
    if (job.status !== 'running') continue;
    if (job.kind === 'video' && job.remoteId) { job.status = 'queued'; queue.push(entry); continue; }
    const pt = PROVIDERS[job.provider]?.type || (job.provider === 'demo' ? 'demo' : '');
    if (job.remoteId) { job.status = 'queued'; queue.push(entry); continue; }
    if (pt === 'guagu' || pt === 'demo' || pt === 'zhiying' || pt === 'upup') { job.status = 'queued'; job.progress = 0; job.resumed = true; queue.push(entry); continue; } // idempotent provider keys: same key = same order/task
    job.status = 'error'; job.finishedAt = Date.now();
    job.error = `Interrompu : l’application a été fermée pendant la génération. ${job.modelLabel || job.provider} a peut-être déjà facturé ce résultat : vérifie ton historique d’utilisation avant de relancer.`;
    job.ambiguous = true;
    putJob(job);
    if (job.holdId) markHoldReview(job.holdId).catch(() => {});
  }
  setTimeout(pump, 1500);
}
export function resumeAllWorkspaces() {
  if (!isSaasMode()) { resumeJobs(); return; }
  for (const key of listWorkspaceKeys()) {
    try { runWithWorkspaceKey(key, () => resumeJobs()); } catch (e) { console.error('[jobs] reprise du workspace', key, scrub(e.message)); }
  }
}
export function shutdownJobs() { shuttingDown = true; for (const c of controllers.values()) c.abort(new Error('arrêt')); }

// ---------------------------------------------------------------- assistant
const SYS = {
  enhance: (kind) => `You are an expert prompt writer for AI ${kind === 'video' ? 'video' : 'image'} generation models.
Rewrite the user's idea into ONE detailed, production-ready prompt in English: subject, setting, composition, ${kind === 'video' ? 'camera movement, action over time, pacing, ' : 'camera and lens, '}lighting, mood, materials, style.
Keep every concrete requirement from the user (names, exact text to render, colours, counts, places, references such as [Image 1] or @Image1). Keep every @mention exactly as written (@Image1, @Video1, @Audio1, @Rayane, @VoixNana…): they point to reference files.
Output only the prompt, with no preamble, no quotes and no markdown.`,
  storyboard: (n) => `You are a film director preparing a storyboard for AI image generation.
Split the user's idea into exactly ${n} shots that tell the story in order. Keep the same characters, wardrobe, setting and style in every shot: repeat the key visual descriptors in each prompt so every image can be generated alone.
Answer with JSON only: {"shots":[{"title":"short French title","prompt":"detailed English image prompt"}]}`,
  text: 'Tu es un assistant de création (scénarios, prompts, textes publicitaires, idées visuelles). Réponds en français sauf demande contraire, de façon concrète et directement utilisable, sans préambule.',
};
export const SYSTEM_TEXT = SYS.text;

export async function assist({ mode, text, kind = 'image', shots = 3, modelId, refs = [] }) {
  const prompt = String(text || '').trim();
  if (!prompt) throw new HttpError(400, 'Écris d’abord une idée.');
  const cat = await getCatalog();
  const s = getSettings();
  if (modelId && !cat.text.some((m) => m.id === modelId)) throw new HttpError(400, 'Le modèle texte choisi n’est plus disponible : choisis-en un autre dans le compositeur.');
  const model = cat.text.find((m) => m.id === modelId) || cat.text.find((m) => m.id === s.defaults.text) || cat.text.find((m) => m.provider !== 'demo') || cat.text[0];
  if (!model) throw new HttpError(400, 'Aucun modèle texte disponible (vérifie la clé texte GoodAPI ou active la Démo).');
  const n = Math.max(2, Math.min(12, Number(shots) || 3));
  const job = { id: newId('job'), kind: 'text', model: model.model, prompt, mode, shots: n, system: mode === 'storyboard' ? SYS.storyboard(n) : mode === 'enhance' ? SYS.enhance(kind) : SYS.text, maxTokens: mode === 'storyboard' ? 6000 : 3000, params: {} };
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(new Error('délai dépassé (3 min)')), 180000);
  let textCharge = null;
  try {
    const refBufs = [];
    for (const id of (refs || []).filter(isSafeId).slice(0, 4)) { const a = getAsset(id); if (a.kind === 'image') refBufs.push({ id, kind: a.kind, ...(await referenceBytes(a, assetPath(a), ctrl.signal)) }); }
    if (isSaasMode() && model.provider !== 'demo') {
      textCharge = await chargeTextCall({ workspaceKey: currentWorkspace().key, userId: currentWorkspace().userId || null, reason: 'assist', modelId: model.id });
    }
    const out = await PROVIDERS[model.provider].text(job, { signal: ctrl.signal, refs: refBufs, model, update() {} });
    textCharge = null;
    if (mode !== 'storyboard') return { text: out.trim().replace(/^```\w*\n?|```$/g, '').trim(), model: model.label };
    const m = out.match(/\{[\s\S]*\}/);
    let parsed = null; try { parsed = JSON.parse(m ? m[0] : out); } catch { /* below */ }
    const list = Array.isArray(parsed?.shots) ? parsed.shots : null;
    if (!list?.length) throw new HttpError(502, 'Le modèle n’a pas renvoyé de storyboard lisible — réessaie.');
    return { shots: list.slice(0, n).map((x, i) => ({ title: String(x.title || `Plan ${i + 1}`).slice(0, 80), prompt: String(x.prompt || '').slice(0, 4000) })), model: model.label };
  } catch (e) {
    if (textCharge?.micro) await refundTextCall({ workspaceKey: currentWorkspace().key, userId: currentWorkspace().userId || null, reason: 'assist_failed', amountMicro: textCharge.micro }).catch(() => {});
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, scrub(e.message || String(e)));
  } finally { clearTimeout(timer); }
}
