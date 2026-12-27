// Starts a generation, asking first when it spends credits. Same rule as the server, which refuses an
// unconfirmed paid job with 409: the server's message is then shown and the job re-sent once confirmed.
import { API } from './api.js';
import { confirmDialog, getState } from './store.js';
import { saasPrice } from './util.js';

export function needsConfirm(model, kind, cost, settings = getState().settings) {
  if (!model || model.provider === 'demo') return false;
  if (model.providerType === 'wivy') return true; // exact quote maximum must always be accepted by the user
  if (cost?.amount == null) return kind !== 'text'; // unknown price: images and videos are billed (text: per token, cheap)
  const saas = settings?.saas ? saasPrice(model, cost, settings) : null;
  const amount = saas ? saas.amount : cost.amount;
  return amount > 0 && amount >= (settings?.confirmAbove ?? 1);
}
const fmtCr = (n) => String(Math.round((Number(n) || 0) * 1000) / 1000).replace('.', ',');
const fmtQuoteMax = (maximum, currency) => {
  const n = Number(maximum);
  const cur = !currency || currency === 'USD' ? '$' : currency;
  return `${Number.isFinite(n) ? n.toFixed(2).replace('.', ',') : maximum} ${cur}`;
};

// Resolves to the created job, or null when the user cancelled. `onStart` runs once confirmed, just before sending.
// `confirmed: true` = the caller already asked the user.
// forceConfirm: ask even below the threshold (generations requested by the agent in « pas à pas » mode), except
// free Demo models.
// budgetLeft (number): generation launched by the agent in autonomous mode — no question while its known price
// fits in what is left of the request's budget; above it, or with an unknown price (or an unpublished surcharge),
// the user is asked once.
// signal: the agent's run stopped (or gave up on this action): its questions close and nothing is launched.
export async function launchJob(input, { model, cost, detail = '', onStart, confirmed: already = false, forceConfirm = false, budgetLeft = null, signal = null } = {}) {
  let confirmed = !!already;
  if (signal?.aborted) return null;
  const state = getState();
  const saas = state.auth?.enabled && state.settings?.saas ? saasPrice(model, cost, state.settings) : null;
  const shownCost = saas || cost;
  const shownLabel = shownCost?.label || cost?.label || '';
  const paid = !!model && model.provider !== 'demo';
  const ask = (title, message) => confirmDialog({ title, message, confirmLabel: 'Lancer', initialFocus: 'cancel', signal });
  // Wivy: free quote on the exact input, then the user accepts its maximum before anything is submitted.
  // Mandatory even in the agent's autonomous mode and below the usual threshold.
  if (paid && model.providerType === 'wivy') {
    const quote = await API.quoteJob(model.provider, { modelId: model.id, prompt: input.prompt, params: input.params, refs: input.refs, kind: input.kind });
    if (signal?.aborted) return null;
    const maxTxt = fmtQuoteMax(quote.maximum, quote.currency);
    const details = [
      quote.mode ? `mode ${quote.mode}` : '',
      quote.seconds ? `${quote.seconds} s` : '',
      quote.resolution || '',
      quote.ratio || '',
      quote.voice ? `voix ${quote.voice}` : '',
      quote.targetLang ? `langue ${quote.targetLang}` : '',
    ].filter(Boolean).join(' · ');
    const saasQuote = quote.saas ? `${fmtCr(quote.saas.credits)} crédits SaaS` : '';
    const ok = await confirmDialog({
      title: 'Confirmer le devis Wivy',
      message: `${model.label}${model.providerLabel ? ` (${model.providerLabel})` : ''} — devis maximum ${maxTxt}${saasQuote ? ` (${saasQuote})` : ''}${details ? ` · ${details}` : ''}. Aucun montant n’est débité avant ta confirmation. Confirmer et lancer ?`,
      confirmLabel: 'Confirmer et lancer', cancelLabel: 'Annuler', initialFocus: 'cancel', signal,
    });
    if (!ok || signal?.aborted) return null;
    onStart?.();
    try {
      return await API.createJob({ ...input, confirmed: true, quoteToken: quote.token, confirmedCost: Number(quote.maximum) });
    } catch (e) {
      throw e;
    }
  }
  const budgetAmount = saas ? saas.amount : cost?.amount;
  if (!confirmed && paid && Number.isFinite(budgetLeft)) {
    if (cost?.extraUnknown) {
      if (!(await ask('Supplément au prix inconnu', `${model.label}${model.providerLabel ? ` (${model.providerLabel})` : ''} — coût estimé ${shownLabel}${detail}, plus un supplément non publié pour les vidéos de référence : l’agent ne peut pas le compter dans son budget. Lancer quand même ?`))) return null;
      confirmed = true;
    } else if (cost?.amount != null) {
      if (budgetAmount > budgetLeft + 1e-9 && !(await ask('Budget de l’agent dépassé', `${model.label}${model.providerLabel ? ` (${model.providerLabel})` : ''} — coût estimé ${shownLabel}${detail}. Il reste ${fmtCr(budgetLeft)} crédits sur le budget de cette demande : lancer quand même ?`))) return null;
      confirmed = true;
    } else if (input.kind !== 'text') { // text: billed per token, counted with the chat
      if (!(await ask('Prix inconnu', `${model.label}${model.providerLabel ? ` (${model.providerLabel})` : ''} — prix inconnu${detail} : l’agent ne peut pas le compter dans son budget. Lancer quand même ?`))) return null;
      confirmed = true;
    }
  } else if (!confirmed && (needsConfirm(model, input.kind, cost, state.settings) || (forceConfirm && paid))) {
    const price = cost?.amount == null ? (input.kind === 'text' ? (saas ? shownLabel : 'facturé au token') : `prix inconnu (${input.kind === 'video' ? 'une vidéo coûte souvent plusieurs crédits' : 'image facturée'})`) : `coût estimé ${shownLabel}${saas ? ` (fournisseur : ${cost.label})` : ''}`;
    // asked by the agent (forceConfirm): the user may be typing elsewhere, so the focus goes to « Annuler »
    const ok = await confirmDialog({ title: 'Confirmer la génération', message: `${model.label}${model.providerLabel ? ` (${model.providerLabel})` : ''} — ${price}${detail}. Lancer ?`, confirmLabel: 'Lancer', ...(forceConfirm ? { initialFocus: 'cancel' } : {}), signal });
    if (!ok) return null;
    confirmed = true;
  }
  if (signal?.aborted) return null; // stopped while a question was open
  onStart?.();
  try {
    // confirmedCost: the amount shown; the server asks again if its own amount is higher (never pay more than seen)
    return await API.createJob({ ...input, confirmed, ...(confirmed && cost?.amount != null ? { confirmedCost: cost.amount } : {}) });
  } catch (e) {
    if (e.status !== 409) throw e;
    if (!(await confirmDialog({ title: 'Confirmer la génération', message: e.message, confirmLabel: 'Lancer', ...(forceConfirm || budgetLeft !== null ? { initialFocus: 'cancel' } : {}), signal })) || signal?.aborted) return null;
    return API.createJob({ ...input, confirmed: true });
  }
}
