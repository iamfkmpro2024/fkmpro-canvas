import { useEffect, useMemo, useRef, useState } from 'react';
import { Image as ImageIcon, Video, Type, Music, Plus, X, ArrowRight, Clapperboard, ImagePlus, PenLine, Boxes, ChevronLeft, ChevronRight, Wand2, Zap } from 'lucide-react';
import { useApp, prefs, toast, confirmDialog, setDirtyPage } from '../store.js';
import { API } from '../api.js';
import { go } from '../router.js';
import { ModelPicker, SpecPicker } from '../pickers.jsx';
import { Spinner, useFilePicker } from '../ui.jsx';
import { cx, pickModel, defaultParams, estimate, collectInputs, assemblePrompt, fileKind, saasPrice } from '../util.js';
import { makeNode, nodeFromAsset, buildTextPrompt } from '../canvas/factory.js';
import { launchJob, needsConfirm } from '../launch.js';
import { refItemsFor, videoPromptOf, requestRefs } from '../canvas/refs.js';
import { MentionInput, MentionStrip } from '../canvas/MultiRefs.jsx';

const IDEAS = [
  { kind: 'image', tag: 'Architecture', title: 'Rendu 3D → photo réelle', ratio: '16:9', colors: ['#3b4a2a', '#c9a86a'], prompt: 'Transforme @Image1 en photographie d’architecture photoréaliste. Garde exactement le même cadrage, la même volumétrie et la position de chaque élément. Matériaux réels, lumière naturelle de saison sèche à Lubumbashi, ciel bleu avec quelques nuages, sol latéritique, végétation tropicale. Aucun texte, aucun logo.' },
  { kind: 'image', tag: 'Personnage', title: 'Fiche personnage 4 vues', ratio: '16:9', colors: ['#3a2b4f', '#e7a3c3'], prompt: 'Fiche personnage professionnelle sur fond gris clair uni : même personne en 4 vues (face, trois-quarts, profil, dos) et un gros plan du visage. Éclairage studio doux, proportions exactes, vêtements identiques sur chaque vue, aucun texte.' },
  { kind: 'video', tag: 'Drone', title: 'Survol cinématique d’une villa', ratio: '16:9', colors: ['#1f3b4d', '#7fc8d8'], prompt: 'Plan drone cinématique qui s’approche lentement d’une villa moderne au coucher du soleil, lumière dorée, reflets dans la piscine, palmiers qui bougent doucement, mouvement fluide et stable, rendu photoréaliste.' },
  { kind: 'image', tag: 'Produit', title: 'Packshot studio', ratio: '1:1', colors: ['#2d2d2d', '#d8d2c4'], prompt: 'Packshot produit professionnel de @Image1 sur fond studio uni crème, lumière douce avec reflet subtil, ombre portée naturelle, étiquette parfaitement lisible, rendu photo réel, aucun élément flottant.' },
  { kind: 'video', tag: 'Pub 9:16', title: 'Pub TikTok produit', ratio: '9:16', colors: ['#4a1f2b', '#ff8a5c'], prompt: 'Publicité verticale dynamique : le produit de @Image1 apparaît sur une table en bois, la caméra tourne autour en plan serré, lumière chaude de fin d’après-midi, mains qui le prennent et le montrent, ambiance authentique.' },
  { kind: 'text', tag: 'Story time', title: 'Histoire courte de 60 s', ratio: '9:16', colors: ['#1f2f24', '#9fd37a'], prompt: 'Écris une histoire courte (60 secondes à l’oral) qui se passe à Lubumbashi : un chauffeur de taxi honnête trouve un sac oublié. Ton chaleureux, 3 rebondissements, fin positive. Donne aussi 6 plans visuels numérotés.' },
];

const KINDS = [
  { value: 'image', label: 'Image', icon: ImageIcon },
  { value: 'video', label: 'Vidéo', icon: Video },
  { value: 'audio', label: 'Audio', icon: Music },
  { value: 'text', label: 'Texte', icon: Type },
];

function titleFrom(prompt) {
  const t = prompt.replace(/@\w+/g, '').replace(/\s+/g, ' ').trim();
  return t.length > 48 ? `${t.slice(0, 46).replace(/\s+\S*$/, '')}…` : t || 'Canevas sans titre';
}

export default function CreatePage() {
  const catalog = useApp('catalog');
  const settings = useApp('settings');
  const [kind, setKind] = useState(prefs.get('create.kind', 'image'));
  const [prompt, setPrompt] = useState('');
  const [modelIds, setModelIds] = useState(prefs.get('create.models', {}));
  const [paramsBy, setParamsBy] = useState(prefs.get('create.params', {}));
  const [files, setFiles] = useState([]); // { file, url, kind }
  const [busy, setBusy] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  const carousel = useRef(null);
  const textRef = useRef(null);
  const starting = useRef(false); // a double click or a held Ctrl+Entrée must not create two paid jobs
  // a prompt being typed is not saved anywhere: the agent asks before taking the user to its canvas
  useEffect(() => { setDirtyPage(prompt.trim() || files.length ? 'Créer' : null); }, [prompt, files.length]);
  useEffect(() => () => setDirtyPage(null), []);

  const model = pickModel(catalog, kind, modelIds[kind], settings?.defaults);
  const params = useMemo(() => defaultParams(kind, model, paramsBy[kind]), [kind, model, paramsBy]);
  const cost = estimate(model, params);
  const displayCost = cost ? (saasPrice(model, cost, settings) || cost) : cost;

  const setKindP = (k) => { setKind(k); prefs.set('create.kind', k); };
  const setModel = (id) => { const next = { ...modelIds, [kind]: id }; setModelIds(next); prefs.set('create.models', next); };
  const setParams = (p) => { const next = { ...paramsBy, [kind]: p }; setParamsBy(next); prefs.set('create.params', next); };
  const filesRef = useRef([]); filesRef.current = files;
  useEffect(() => () => { for (const f of filesRef.current) URL.revokeObjectURL(f.url); }, []);
  const addFiles = (list) => {
    const ok = list.filter((x) => fileKind(x)); const bad = list.filter((x) => !fileKind(x));
    const room = Math.max(0, 8 - filesRef.current.length);
    if (bad.length) toast(`Ignoré${bad.length > 1 ? 's' : ''} (format non pris en charge) : ${bad.map((x) => x.name).join(', ')}`, 'info', 6000);
    if (ok.length > room) toast(`8 références au maximum : ${ok.length - room} fichier${ok.length - room > 1 ? 's' : ''} non ajouté${ok.length - room > 1 ? 's' : ''}.`, 'info', 6000);
    setFiles((f) => [...f, ...ok.slice(0, room).map((x) => ({ file: x, url: URL.createObjectURL(x), kind: fileKind(x) }))]);
  };
  const removeFile = (f) => { URL.revokeObjectURL(f.url); setFiles((all) => all.filter((x) => x !== f)); };
  const pickRefs = useFilePicker(addFiles, 'image/*,video/*,audio/*');
  // @mention candidates for the prompt field: attached references numbered by kind (@Image1, @Vidéo1, @Audio1).
  const mentionCandidates = useMemo(() => {
    const out = []; const seen = new Set();
    if (kind === 'audio') return out;
    files.forEach((f, i) => {
      const base = f.kind === 'image' ? 'Image' : f.kind === 'video' ? 'Vidéo' : 'Audio';
      const token = `${base}${files.slice(0, i + 1).filter((x) => x.kind === f.kind).length}`;
      if (seen.has(token.toLowerCase())) return; seen.add(token.toLowerCase());
      out.push({ token, label: f.file?.name || token, thumb: f.kind === 'image' ? f.url : null, kind: f.kind });
    });
    return out;
  }, [files, kind]);

  function applyIdea(idea) {
    setKindP(idea.kind);
    setPrompt(idea.prompt);
    const p = { ...(paramsBy[idea.kind] || {}), ratio: idea.ratio };
    setParamsBy((prev) => ({ ...prev, [idea.kind]: p }));
    setTimeout(() => textRef.current?.focus(), 50);
  }

  async function enhance() {
    if (!prompt.trim()) return toast('Écris d’abord ton idée.', 'info');
    setEnhancing(true);
    try { const r = await API.assist({ mode: 'enhance', text: prompt, kind }); setPrompt(r.text); toast(`Prompt amélioré par ${r.model}`, 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setEnhancing(false); }
  }

  async function start() {
    if (starting.current) return;
    if (!model) return toast('Aucun modèle disponible : vérifie les Paramètres.', 'error');
    const needsText = kind !== 'audio' || model.caps?.requiresPrompt !== false;
    if (needsText && !prompt.trim()) { textRef.current?.focus(); return toast(kind === 'audio' ? 'Écris le texte ou la description à générer.' : 'Décris ce que tu veux créer.', 'info'); }
    starting.current = true;
    try { await startNow(); } finally { starting.current = false; }
  }
  async function startNow() {
    // Asked here, before creating the canvas; the server would refuse an unconfirmed paid job anyway.
    let confirmed = false;
    if (model?.providerType !== 'wivy' && needsConfirm(model, kind, cost, settings)) {
      const price = cost?.amount == null ? (kind === 'text' ? 'facturé au token' : `prix inconnu (${kind === 'video' ? 'une vidéo coûte souvent plusieurs crédits' : 'image facturée'})`) : `coût estimé ${displayCost.label}${displayCost !== cost ? ` (fournisseur : ${cost.label})` : ''}`;
      if (!(await confirmDialog({ title: 'Confirmer la génération', message: `${model.label} (${model.providerLabel}) · ${price}. Lancer ?`, confirmLabel: 'Lancer' }))) return;
      confirmed = true;
    }
    setBusy(true);
    try {
      const canvas = await API.createCanvas({ name: titleFrom(prompt) });
      const nodes = []; const edges = [];
      let y = 0;
      for (const f of files) {
        const a = await API.upload(f.file, { canvasId: canvas.id });
        const n = nodeFromAsset(a, { x: 0, y });
        y += a.kind === 'image' && a.height && a.width ? Math.round((n.width * a.height) / a.width) + 90 : 220;
        nodes.push(n);
      }
      const gen = kind === 'text'
        ? makeNode('text', { x: files.length ? 460 : 0, y: 0 }, { prompt, modelId: model.id, modelLabel: model.label, text: '' })
        : makeNode(kind, { x: files.length ? 460 : 0, y: 0 }, { prompt, modelId: model.id, modelLabel: model.label, params });
      for (const n of nodes) edges.push({ id: `e_${n.id}_${gen.id}`, source: n.id, target: gen.id, type: 'flow' });
      nodes.push(gen);
      const inputs = collectInputs(gen.id, nodes, edges);
      const assembled = kind === 'video' ? { prompt: videoPromptOf(gen, inputs, []), refs: requestRefs(refItemsFor(gen, nodes, edges, [])) }
        : kind === 'audio' ? { prompt: assemblePrompt(prompt, inputs, { keepMedia: true }).prompt, refs: requestRefs(refItemsFor(gen, nodes, edges, [])) }
          : assemblePrompt(prompt, inputs);
      // The canvas keeps its nodes even if the job is refused (wrong reference, model in pause…): fix it there.
      try {
        const job = await launchJob({ kind, modelId: model.id, prompt: kind === 'text' ? buildTextPrompt(prompt, inputs, '') : assembled.prompt, params, refs: assembled.refs, canvasId: canvas.id, nodeId: gen.id }, { model, cost, confirmed });
        if (job) Object.assign(gen.data, { jobId: job.id, status: 'queued', statusText: 'En file d’attente', progress: 0, sentAt: Date.now() });
      } catch (e) {
        Object.assign(gen.data, { status: 'error', error: e.message });
        toast(e.message, 'error');
      }
      await API.saveCanvas(canvas.id, { nodes, edges });
      go(`/canvas/${canvas.id}?sel=${gen.id}`);
    } catch (e) { toast(e.message, 'error'); setBusy(false); }
  }

  async function quick(type) {
    try {
      if (type === 'reference') {
        const input = document.createElement('input'); input.type = 'file'; input.accept = 'image/*';
        input.onchange = async () => {
          const f = input.files?.[0]; if (!f) return;
          try {
            const a = await API.upload(f); // first: a refused file leaves no empty canvas behind
            const canvas = await API.createCanvas({ name: 'Depuis une référence' });
            const ref = nodeFromAsset(a, { x: 0, y: 0 });
            const gen = makeNode('image', { x: 460, y: 0 }, { prompt: 'Utilise @Image1 comme référence de style et crée ', params: { ratio: '16:9', resolution: '2K', count: 1 } });
            await API.saveCanvas(canvas.id, { nodes: [ref, gen], edges: [{ id: `e_${ref.id}_${gen.id}`, source: ref.id, target: gen.id, type: 'flow' }] });
            go(`/canvas/${canvas.id}?sel=${gen.id}`);
          } catch (e) { toast(e.message, 'error'); }
        };
        input.click();
        return;
      }
      const preset = {
        shot: { name: 'Premier plan', node: makeNode('video', { x: 0, y: 0 }, { prompt: '', params: { ratio: '16:9', seconds: 5 } }) },
        story: { name: 'Histoire', node: makeNode('text', { x: 0, y: 0 }, { prompt: 'Écris une histoire courte sur : ', text: '' }) },
        storyboard: { name: 'Storyboard', node: makeNode('text', { x: 0, y: 0 }, { title: 'Idée du film', prompt: '', text: 'Décris ici ton idée de film ou de pub (personnages, lieu, ambiance, message). Puis clique « Storyboard » pour la découper en plans.' }) },
      }[type];
      const canvas = await API.createCanvas({ name: preset.name, nodes: [preset.node], edges: [] });
      go(`/canvas/${canvas.id}?sel=${preset.node.id}${type === 'storyboard' ? '&storyboard=1' : ''}`);
    } catch (e) { toast(e.message, 'error'); }
  }

  const scroll = (d) => carousel.current?.scrollBy({ left: d * 360, behavior: 'smooth' });

  return (
    <div className="create">
      <h1 className="hero-title">Commencer à créer</h1>
      <p className="hero-sub">À partir d’une image, d’un personnage ou d’une simple phrase.</p>

      <div className="ideas-wrap">
        <button type="button" className="round-btn left" onClick={() => scroll(-1)} aria-label="Précédent"><ChevronLeft size={18} /></button>
        <div className="ideas" ref={carousel}>
          {IDEAS.map((idea) => (
            <div key={idea.title} className="idea" style={{ '--c1': idea.colors[0], '--c2': idea.colors[1] }}>
              <span className="idea-badge">{KINDS.find((k) => k.value === idea.kind).label}</span>
              <div className="idea-body">
                <small>{idea.tag}</small>
                <b>{idea.title}</b>
                <p>{idea.prompt}</p>
                <button type="button" className="btn white small" onClick={() => applyIdea(idea)}>Utiliser cette idée <ArrowRight size={14} /></button>
              </div>
            </div>
          ))}
        </div>
        <button type="button" className="round-btn right" onClick={() => scroll(1)} aria-label="Suivant"><ChevronRight size={18} /></button>
      </div>

      <div className="kind-tabs">
        {KINDS.map((k) => <button key={k.value} type="button" className={cx(kind === k.value && 'on')} onClick={() => setKindP(k.value)}><k.icon size={16} />{k.label}</button>)}
      </div>

      <div className="composer big" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); addFiles([...e.dataTransfer.files]); }}>
        {files.length > 0 && (
          <div className="ref-row">
            {files.map((f, i) => (
              <div key={f.url} className="ref-thumb">
                {f.kind === 'image' ? <img src={f.url} alt="" /> : <span className="ref-kind">{f.kind === 'video' ? <Video size={18} /> : '♪'}</span>}
                <span className="ref-tag" onClick={() => setPrompt((p) => `${p}${p && !p.endsWith(' ') ? ' ' : ''}@${f.kind === 'image' ? 'Image' : f.kind === 'video' ? 'Vidéo' : 'Audio'}${files.slice(0, i + 1).filter((x) => x.kind === f.kind).length} `)}>@{f.kind === 'image' ? 'Image' : f.kind === 'video' ? 'Vidéo' : 'Audio'}{files.slice(0, i + 1).filter((x) => x.kind === f.kind).length}</span>

                <button type="button" className="ref-x" onClick={() => removeFile(f)} aria-label="Retirer"><X size={12} /></button>
              </div>
            ))}
          </div>
        )}
        <MentionInput taRef={textRef} className="composer-text" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} candidates={mentionCandidates} spellCheck={false}
          placeholder={kind === 'text' ? 'Demande un texte : scénario, script de pub, prompts…'
            : kind === 'video' ? 'Décris le plan : sujet, action, mouvement de caméra, lumière…'
              : kind === 'audio' ? (model?.caps?.audioKind === 'tts' ? 'Écris le texte à lire : script, dialogue, narration…'
                : model?.caps?.audioKind === 'music' ? 'Décris la musique : style, instruments, ambiance, tempo…'
                  : model?.caps?.audioKind === 'sfx' ? 'Décris le son ou l’effet sonore à créer…'
                    : model?.caps?.audioKind === 'audio-gen' ? 'Décris les voix, la musique, les sons et les répliques à générer…'
                      : model?.caps?.audioKind === 'separation' ? 'Décris les pistes à séparer (ex. voix, musique, bruitages)…'
                        : model?.caps?.audioKind === 'dubbing' ? (model?.caps?.refs?.video?.min && !model?.caps?.refs?.audio?.max ? 'Relie une vidéo puis choisis la langue cible.' : 'Relie un audio ou une vidéo puis choisis la langue cible.')
                          : model?.caps?.audioKind === 'isolation' ? 'Relie un audio ou une vidéo pour isoler la voix.'
                            : model?.caps?.audioKind === 'voice-changer' ? 'Relie un audio puis choisis la voix.'
                              : 'Décris ce que tu veux générer…')
                : 'Décris l’image : sujet, lieu, cadrage, lumière, style… (glisse des images ici comme références)'}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!e.repeat) start(); } }} />
        {kind !== 'audio' && <MentionStrip value={prompt} candidates={mentionCandidates} onPick={() => textRef.current?.focus()} />}
        <div className="composer-bar">
          <button type="button" className="chip-btn" onClick={pickRefs}><Plus size={14} />Références</button>
          <ModelPicker catalog={catalog} kind={kind} value={model?.id} onChange={setModel} placement="bottom" />
          <SpecPicker kind={kind} model={model} params={params} onChange={setParams} placement="bottom" />
          {kind !== 'text' && kind !== 'audio' && <button type="button" className="chip-btn" onClick={enhance} disabled={enhancing} data-tip="Réécrit ton idée en prompt détaillé (modèle texte)" data-tip-pos="bottom">{enhancing ? <Spinner size={14} /> : <Wand2 size={14} />}Améliorer</button>}
          <div className="grow" />
          {cost && <span className="cost"><Zap size={13} />{displayCost.label}</span>}
          <button type="button" className="btn primary" onClick={start} disabled={busy}>{busy ? <Spinner size={16} /> : null}Commencer <ArrowRight size={16} /></button>
        </div>
      </div>

      <div className="quick">
        <button type="button" onClick={() => quick('shot')}><Clapperboard size={20} /><div><b>Générer un premier plan</b><span>Décrire l’image, le mouvement et la lumière</span></div></button>
        <button type="button" onClick={() => quick('reference')}><ImagePlus size={20} /><div><b>Partir d’une image de référence</b><span>Importer une image et créer dans son style</span></div></button>
        <button type="button" onClick={() => quick('story')}><PenLine size={20} /><div><b>Écrire l’histoire</b><span>Discuter intrigue, personnages et dialogues avec l’IA</span></div></button>
        <button type="button" onClick={() => quick('storyboard')}><Boxes size={20} /><div><b>Construire un storyboard</b><span>Découper l’idée en plans prêts à générer</span></div></button>
      </div>
    </div>
  );
}
