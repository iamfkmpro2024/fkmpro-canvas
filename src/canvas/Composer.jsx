// Bottom generation panel for the selected node (prompt, references, model, format, cost).
// Video nodes: multimodal references (roles, @mentions, continuity sheets), counters against the model's real
// limits, audio direction, free request preview, capabilities table.
import { useMemo, useRef, useState } from 'react';
import { ArrowUp, Paperclip, Library, Maximize2, Minimize2, Wand2, Zap, X, Type, Video, Music, Boxes, Image as ImageIcon, Star, Sparkles, WandSparkles, BookmarkPlus, Users, Mic, Eye } from 'lucide-react';
import { ModelPicker, SpecPicker } from '../pickers.jsx';
import { Popover, Spinner } from '../ui.jsx';
import { cx, pickModel, defaultParams, estimate, fmtMoney, saasPrice } from '../util.js';
import { RefChips, CapsBar, MentionInput, MentionStrip, CastPicker } from './MultiRefs.jsx';
import { roleLabel } from '../shared/multimodal.js';
import { voiceAlias, fallbackModel } from './refs.js';

const KIND_ICON = { image: ImageIcon, video: Video, text: Type, audio: Music };

// Keys typed in a field stay in the composer; on its buttons, the canvas shortcuts (Ctrl Z, Ctrl D, Suppr…) still work.
const stopIfTyping = (e) => { const t = e.target; if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '')) e.stopPropagation(); };

export default function Composer({ node, inputs, catalog, settings, actions, storyboardHint, items = [], analysis = null, sheets = [] }) {
  const [expanded, setExpanded] = useState(false);
  const [sbOpen, setSbOpen] = useState(false);
  const [castOpen, setCastOpen] = useState(false);
  const sbAnchor = useRef(null);
  const castAnchor = useRef(null);
  const ta = useRef(null);
  const armed = useRef(false); // undo step at the first keystroke after focus
  const kind = node.type;
  const d = node.data;
  const video = kind === 'video';
  const audio = kind === 'audio';
  const model = pickModel(catalog, kind, d.modelId, settings?.defaults);
  const params = useMemo(() => defaultParams(kind, model, d.params), [kind, model, d.params]);
  const cost = kind === 'text' ? null : video && analysis?.cost ? { amount: analysis.cost.amount, label: model?.provider === 'demo' ? 'gratuit' : fmtMoney(analysis.cost.amount, model?.price?.unit), unit: model?.price?.unit } : estimate(model, params);
  const shownCost = cost ? (saasPrice(model, cost, settings) || cost) : null;
  const busy = d.status === 'queued' || d.status === 'running';
  const blocked = (video || audio) && analysis?.errors?.length > 0;
  const storageBlocked = video && analysis?.errors?.some((e) => e.includes('liens HTTPS'));
  const fallback = useMemo(() => (storageBlocked ? fallbackModel(model, catalog, items, params, settings) : null), [storageBlocked, model, catalog, items, params, settings]);

  // @mention candidates: video = names given to connected nodes, numbered tags, continuity sheets;
  // image = every connected input, numbered by type (@Image1, @Image2, @Texte1…), like the reference chips.
  const candidates = useMemo(() => {
    if (!video && kind !== 'image') return [];
    const out = []; const seen = new Set();
    const add = (c) => { const k = c.token.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(c); } };
    if (video) {
      for (const it of items) {
        const roleText = it.role && it.role !== 'auto' ? roleLabel(it.kind, it.role) : '';
        if (it.alias) add({ token: it.alias, label: it.name || it.alias, thumb: it.kind === 'image' ? it.thumb : null, kind: it.kind, roleText, nodeId: it.nodeId, sheetId: it.sheetId });
        if (it.tag) add({ token: it.tag, label: it.name || it.tag, thumb: it.kind === 'image' ? it.thumb : null, kind: it.kind, roleText, nodeId: it.nodeId });
      }
      for (const i of inputs.filter((x) => x.kind === 'text')) add({ token: i.tag, label: (i.text || '').slice(0, 40) || 'texte relié', kind: 'text', nodeId: i.node.id });
      for (const sh of sheets) { // every sheet can be named, even before it is in the scene (it is then added)
        if (sh.alias) add({ token: sh.alias, label: `${sh.name} (fiche)`, thumb: sh.imageUrls?.[0] || null, kind: 'image', sheetId: sh.id });
        if (sh.alias && sh.voiceAssetId && sh.voiceConsent) add({ token: voiceAlias(sh), label: `Voix de ${sh.name}`, kind: 'audio', sheetId: sh.id });
      }
      return out;
    }
    for (const i of inputs) {
      add({ token: i.tag, label: i.kind === 'text' ? ((i.text || '').slice(0, 40) || 'texte relié') : (i.node?.data?.title || i.tag), thumb: i.kind === 'image' ? i.thumb : null, kind: i.kind, nodeId: i.node?.id });
    }
    return out;
  }, [video, kind, items, inputs, sheets]);

  if (audio && (d.source === 'upload' || d.source === 'derived')) {
    return (
      <div className="composer canvas-composer slim" onKeyDown={stopIfTyping}>
        <div className="slim-row">
          <span className="muted">Audio importé — utilise-le comme référence :</span>
          <div className="grow" />
          <button type="button" className="btn white small" onClick={() => actions.addConnected(node.id, 'audio')}><Music size={14} />Créer un audio relié</button>
          <button type="button" className="btn ghost small" onClick={() => actions.toLibrary(node.id)}><Star size={14} />Bibliothèque</button>
        </div>
      </div>
    );
  }
  if ((d.source === 'upload' || d.source === 'derived') && (kind === 'image' || kind === 'video')) {
    return (
      <div className="composer canvas-composer slim" onKeyDown={stopIfTyping}>
        <div className="slim-row">
          <span className="muted">{kind === 'image' ? 'Image importée' : 'Vidéo importée'} — utilise-la comme point de départ :</span>
          <div className="grow" />
          <button type="button" className="btn white small" onClick={() => actions.addConnected(node.id, 'image')}><ImageIcon size={14} />Créer une image</button>
          <button type="button" className="btn white small" onClick={() => actions.addConnected(node.id, 'video')}><Video size={14} />Créer une vidéo</button>
          {kind === 'video' && <button type="button" className="btn ghost small" onClick={() => actions.videoTools(node.id)}><Boxes size={14} />Outils vidéo</button>}
          <button type="button" className="btn ghost small" onClick={() => actions.toLibrary(node.id)}><Star size={14} />Bibliothèque</button>
        </div>
      </div>
    );
  }

  const insert = (tag) => {
    const el = ta.current; const v = d.prompt || '';
    const s = el ? el.selectionStart : v.length; const e = el ? el.selectionEnd : v.length;
    const before = v.slice(0, s); const sep = before && !/\s$/.test(before) ? ' ' : '';
    const next = `${before}${sep}@${tag} ${v.slice(e)}`;
    actions.patch({ prompt: next });
    requestAnimationFrame(() => { el?.focus(); const pos = (before + sep + tag).length + 2; el?.setSelectionRange(pos, pos); });
  };
  const audioKind = model?.caps?.audioKind;
  const requiresPrompt = model?.caps?.requiresPrompt !== false;
  const placeholder = kind === 'text'
    ? 'Demande à l’IA : écris un script, résume, traduis, transforme en prompt… (le texte du nœud et les textes reliés servent de contexte)'
    : video ? 'Décris le plan : sujet, action, caméra, lumière… Tape @ pour citer une référence (@Rayane, @Image1, @Video1, @VoixNana).'
      : audio ? (audioKind === 'tts' ? 'Écris le texte à lire : script, dialogue, narration…'
        : audioKind === 'music' ? 'Décris la musique : style, instruments, ambiance, tempo, paroles éventuelles…'
          : audioKind === 'sfx' ? 'Décris le son ou l’effet sonore à créer (ex. pluie sur un toit en tôle)…'
            : audioKind === 'audio-gen' ? 'Décris les voix, la musique, les sons et les répliques à générer…'
              : audioKind === 'separation' ? 'Décris les pistes à séparer (ex. voix, musique, bruitages)…'
                : 'Décris ce que tu veux générer…')
        : 'Décris l’image à créer… Tape @ pour citer une référence (@Image1).';
  const audioRefsCaps = model?.caps?.refs || {};
  const audioHint = audioKind === 'voice-changer' ? 'Relie un audio puis choisis la voix : l’audio sera transformé.'
    : audioKind === 'isolation' ? 'Relie un audio ou une vidéo : la voix sera isolée du fond sonore.'
      : audioKind === 'dubbing' ? (audioRefsCaps.video?.min && !audioRefsCaps.audio?.max
        ? 'Relie une vidéo puis choisis la langue cible : la voix sera doublée.'
        : 'Relie un audio ou une vidéo puis choisis la langue cible : la voix sera doublée.')
        : 'Relie une référence audio ou vidéo pour lancer cette opération.';
  const onText = (e) => { if (armed.current) { armed.current = false; actions.record(); } actions.patch({ prompt: e.target.value }); };
  const onKeys = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!e.repeat && !busy) actions.generate(); } if (e.key === 'Escape') e.currentTarget.blur(); };
  const audioSet = !!(d.audio && (d.audio.language || d.audio.music || d.audio.ambience || d.audio.sfx || d.audio.lines?.some((l) => l.text)));

  return (
    <div className={cx('composer canvas-composer', video && 'mm')} onKeyDown={stopIfTyping}>
      <div className="cmp-top">
        <button type="button" className="chip-btn" onClick={() => actions.addRefUpload()} data-tip={video ? 'Importer images, vidéos ou audios et les relier comme références' : audio ? 'Importer un audio ou une vidéo et le relier comme référence' : 'Importer une image/vidéo et la relier comme référence'} data-tip-pos="top"><Paperclip size={14} />Références{(video || audio ? items.length : inputs.length) > 0 && <b className="count">{video || audio ? items.length : inputs.length}</b>}</button>
        <button type="button" className="chip-btn" onClick={() => actions.addRefLibrary()}><Library size={14} />Bibliothèque</button>
        {video && (
          <>
            <button ref={castAnchor} type="button" className={cx('chip-btn', d.cast?.length && 'on')} onClick={() => setCastOpen((o) => !o)} data-tip="Personnages et décors de la scène (fiches de continuité)" data-tip-pos="top"><Users size={14} />Distribution{d.cast?.length ? <b className="count">{d.cast.length}</b> : null}</button>
            <button type="button" className={cx('chip-btn', audioSet && 'on')} onClick={() => actions.openAudio()} data-tip="Langue, répliques, émotions, musique, ambiance, bruitages" data-tip-pos="top"><Mic size={14} />Son{audioSet ? <i className="dot" /> : null}</button>
          </>
        )}
        {(kind === 'image' || video) && <button type="button" className="chip-btn" onClick={() => actions.openPresets()} data-tip={video ? 'Mouvements de caméra prêts : travelling, drone, rotation… (P)' : 'Effets prêts à l’emploi : nuit, drone, croquis… (P)'} data-tip-pos="top"><WandSparkles size={14} />Préréglages</button>}
        <span className="cmp-kind">{kind === 'image' ? 'Nœud image' : video ? 'Nœud vidéo' : audio ? 'Nœud audio' : 'Nœud texte'} · {d.title}</span>
        <div className="grow" />
        {video && <button type="button" className="icon-btn small" onClick={() => actions.openPreview()} aria-label="Aperçu de la requête" data-tip="Aperçu de la requête envoyée (gratuit)" data-tip-pos="top"><Eye size={15} /></button>}
        {(kind === 'image' || video) && (d.prompt || '').trim() && <button type="button" className="icon-btn small" onClick={() => actions.savePreset()} aria-label="Enregistrer ce prompt comme préréglage" data-tip="Enregistrer ce prompt dans Mes préréglages" data-tip-pos="top"><BookmarkPlus size={15} /></button>}
        <button type="button" className="icon-btn small" onClick={() => setExpanded((x) => !x)} aria-label={expanded ? 'Réduire' : 'Agrandir'} data-tip={expanded ? 'Réduire' : 'Agrandir'} data-tip-pos="top">{expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>
      </div>
      {(video || audio) ? (
        <RefChips items={items} inputs={inputs} model={model} actions={{ ...actions, insert, openCast: () => setCastOpen(true) }} />
      ) : inputs.length > 0 && (
        <div className="cmp-refs">
          {inputs.map((i) => {
            const Icon = KIND_ICON[i.kind] || Boxes;
            return (
              <div key={i.edgeId} className={cx('cmp-ref', !i.assetId && i.kind !== 'text' && 'empty')} onClick={() => insert(i.tag)} title={i.kind === 'text' ? (i.text || '(vide)').slice(0, 300) : 'Clique pour insérer dans le prompt'}>
                {i.kind === 'image' && i.url ? <img src={i.thumb || i.url} alt="" loading="lazy" /> : <span className="cmp-ref-ico"><Icon size={16} /></span>}
                <span>@{i.tag}</span>
                <button type="button" className="cmp-ref-x" onClick={(e) => { e.stopPropagation(); actions.removeEdge(i.edgeId); }} aria-label="Détacher"><X size={11} /></button>
              </div>
            );
          })}
        </div>
      )}
      {audio ? (
        requiresPrompt ? (
          <textarea ref={ta} className="cmp-text nowheel" rows={expanded ? 12 : 3} value={d.prompt || ''} placeholder={placeholder} spellCheck={false}
            onFocus={() => { armed.current = true; }} onChange={onText} onKeyDown={onKeys} />
        ) : (
          <div className="cmp-audio-note"><Music size={15} /><span>{audioHint}</span></div>
        )
      ) : video ? (
        <>
          <MentionInput taRef={ta} className="cmp-text nowheel" rows={expanded ? 12 : 3} value={d.prompt || ''} placeholder={placeholder} spellCheck={false} candidates={candidates}
            onFocus={() => { armed.current = true; }} onChange={onText} onKeyDown={onKeys} />
          <MentionStrip value={d.prompt || ''} candidates={candidates} onPick={(c) => (c.nodeId ? actions.focusNode(c.nodeId) : setCastOpen(true))} />
        </>
      ) : kind === 'image' ? (
        <>
          <MentionInput taRef={ta} className="cmp-text nowheel" rows={expanded ? 12 : 3} value={d.prompt || ''} placeholder={placeholder} spellCheck={false} candidates={candidates}
            onFocus={() => { armed.current = true; }} onChange={onText} onKeyDown={onKeys} />
          <MentionStrip value={d.prompt || ''} candidates={candidates} onPick={(c) => c.nodeId && actions.focusNode(c.nodeId)} />
        </>
      ) : (
        <textarea ref={ta} className="cmp-text nowheel" rows={expanded ? 12 : 3} value={d.prompt || ''} placeholder={placeholder} spellCheck={false}
          onFocus={() => { armed.current = true; }} onChange={onText} onKeyDown={onKeys} />
      )}
      {(video || audio) && <CapsBar model={model} analysis={analysis} params={params} onCaps={() => actions.openCaps()} fallback={video ? fallback : null} onUseFallback={fallback ? () => actions.changeModel(fallback.id) : undefined} onStorage={video ? actions.openStorage : undefined} />}
      <div className="cmp-bar">
        <ModelPicker catalog={catalog} kind={kind} value={model?.id} onChange={(id) => ((video || audio) ? actions.changeModel(id) : actions.patch({ modelId: id }, true))} compact />
        <SpecPicker kind={kind} model={model} params={params} onChange={(p) => actions.patch({ params: p }, true)} />
        {(kind === 'image' || video) ? (
          <button type="button" className="chip-btn" onClick={actions.enhance} disabled={actions.enhancing} data-tip="Réécrire en prompt détaillé" data-tip-pos="top">{actions.enhancing ? <Spinner size={14} /> : <Wand2 size={14} />}Améliorer</button>
        ) : kind === 'text' ? (
          <>
            <button ref={sbAnchor} type="button" className={cx('chip-btn', storyboardHint && 'pulse')} onClick={() => setSbOpen((o) => !o)} data-tip="Découper le texte en plans + 1 nœud image par plan" data-tip-pos="top"><Boxes size={14} />Storyboard</button>
            <Popover open={sbOpen} onClose={() => setSbOpen(false)} anchor={sbAnchor} placement="top" className="menu">
              <div className="menu-title">Nombre de plans</div>
              {[3, 4, 6, 8].map((n) => <button key={n} type="button" className="menu-item" onClick={() => { setSbOpen(false); actions.storyboard(n); }}><Sparkles size={14} /><span>{n} plans</span></button>)}
            </Popover>
          </>
        ) : null}
        <div className="grow" />
        {cost && <span className="cost" data-tip={model?.price?.per === 'second' ? (model?.kind === 'audio' ? 'Tarif à la seconde (le devis Wivy fixe le maximum exact)' : 'Facturé à la seconde') : model?.price?.per === '1000chars' ? 'Tarif pour 1 000 caractères (le devis Wivy fixe le maximum exact)' : analysis?.cost?.refSec ? `Dont ${analysis.cost.refSec} s de vidéo de référence facturées` : shownCost?.saas ? `Coût estimé en crédits SaaS (fournisseur : ${cost.label})` : 'Coût estimé (crédits du fournisseur)'} data-tip-pos="top"><Zap size={13} />{shownCost.label}</span>}
        <button type="button" className="send-btn" onClick={actions.generate} disabled={busy || blocked} aria-label="Générer" data-tip={busy ? 'Génération en cours…' : blocked ? 'Génération bloquée : voir les points en rouge' : 'Générer (Ctrl+Entrée)'} data-tip-pos="top">{busy ? <Spinner size={16} /> : <ArrowUp size={18} />}</button>
      </div>
      {video && <CastPicker open={castOpen} onClose={() => setCastOpen(false)} anchor={castAnchor} sheets={sheets} value={d.cast || []} onChange={(ids) => actions.patch({ cast: ids }, true)} onManage={() => actions.openContinuity()} />}
    </div>
  );
}
