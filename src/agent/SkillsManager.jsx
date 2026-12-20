// Skills of the agent: list, create, edit, import (.md / SKILL.md / .zip), export, pin to the open canvas.
import { useEffect, useMemo, useState } from 'react';
import { ScrollText, Plus, Upload, Download, Trash2, Pencil, Search, Pin, PinOff, ArrowLeft, Sparkles, X } from 'lucide-react';
import { API } from '../api.js';
import { toast, confirmDialog } from '../store.js';
import { Modal, useFilePicker } from '../ui.jsx';
import { cx, fmtNum } from '../util.js';
import { SKILL_TEMPLATES, SKILL_LIMITS, checkSkill, parseSkillFile, serializeSkill, slugify, skillTokens } from '../shared/skills.js';

const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
const snapOf = (x) => JSON.stringify([x.slug, x.title, x.description, x.body, x.canvases]);
const freeSlug = (slug, taken) => { if (!taken.has(slug)) return slug; for (let i = 2; ; i++) { const s = `${slug.slice(0, 44)}-${i}`; if (!taken.has(s)) return s; } };

// Compact preview used in the agent's save_skill confirmation.
export function SkillPreview({ skill, replacing, canvasName }) {
  return (
    <div className="skill-preview">
      <div><b>{skill.title}</b> <code>/{skill.slug}</code></div>
      {skill.description && <div className="muted">{skill.description}</div>}
      <pre className="nowheel">{skill.body.slice(0, 1500)}{skill.body.length > 1500 ? '\n…' : ''}</pre>
      {canvasName && <div className="muted tiny"><Pin size={11} /> Toujours actif dans le canevas « {canvasName} ».</div>}
      {replacing && <div className="muted tiny">L’ancienne version est gardée dans data/skills/corbeille.</div>}
    </div>
  );
}

export default function SkillsManager({ open, onClose, skills, reload, canvas, onUse }) {
  const [draft, setDraft] = useState(null); // edited skill: { orig, slug, title, description, body, canvases, slugTouched, warnings }
  const [q, setQ] = useState('');
  const [names, setNames] = useState({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setDraft(null); setQ('');
    API.canvases().then((r) => setNames(Object.fromEntries((r.canvases || []).map((c) => [c.id, c.name])))).catch(() => {});
  }, [open]);
  const taken = useMemo(() => new Set(skills.map((k) => k.slug)), [skills]);
  const list = useMemo(() => { const f = fold(q).split(/\s+/).filter(Boolean); return skills.filter((k) => !f.length || f.every((w) => fold(`${k.slug} ${k.title} ${k.description}`).includes(w))); }, [skills, q]);
  const canvasId = canvas?.canvasId || null;

  // snap = state when the editor opened: leaving with changes asks first (Escape must never lose a long skill)
  const newDraft = (d = {}, imported = false) => { const nd = { orig: null, slug: '', title: '', description: '', body: '', canvases: [], slugTouched: false, warnings: [], ...d }; setDraft({ ...nd, snap: imported ? '' : snapOf(nd) }); };
  const leaveEdit = async () => {
    if (draft && draft.snap !== snapOf(draft) && !(await confirmDialog({ title: 'Abandonner les modifications ?', message: 'Ce skill n’est pas enregistré : les changements seront perdus.', confirmLabel: 'Abandonner', danger: true }))) return;
    setDraft(null);
  };
  const edit = async (slug) => {
    try { const k = await API.skill(slug); const nd = { orig: slug, slug: k.slug, title: k.title, description: k.description, body: k.body, canvases: k.canvases || [], slugTouched: true, warnings: [] }; setDraft({ ...nd, snap: snapOf(nd) }); } catch (e) { toast(e.message, 'error'); }
  };
  const save = async () => {
    const { skill, errors } = checkSkill(draft);
    if (errors.length) { toast(errors[0], 'error'); return; }
    if (skill.slug !== draft.orig && taken.has(skill.slug)) { toast(`Le skill /${skill.slug} existe déjà : choisis un autre nom.`, 'error'); return; }
    setBusy(true);
    try {
      const out = draft.orig ? await API.updateSkill(draft.orig, skill) : await API.createSkill(skill);
      toast(`Skill /${out.slug} ${draft.orig ? 'enregistré' : 'créé'} — tape /${out.slug} dans le chat pour l’utiliser.`, 'success');
      await reload(); setDraft(null);
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const remove = async (k) => {
    if (!(await confirmDialog({ title: `Supprimer le skill /${k.slug} ?`, message: `« ${k.title} » ne sera plus proposé à l’agent. Une copie est gardée dans data/skills/corbeille.`, confirmLabel: 'Supprimer', danger: true }))) return;
    try { await API.deleteSkill(k.slug); await reload(); toast(`Skill /${k.slug} supprimé.`, 'info'); } catch (e) { toast(e.message, 'error'); }
  };
  const exportOne = async (slug) => { try { const k = await API.skill(slug); download(`${k.slug}.md`, serializeSkill(k)); } catch (e) { toast(e.message, 'error'); } };
  const togglePin = async (k) => {
    if (!canvasId) return;
    const on = !k.canvases.includes(canvasId);
    try { await API.linkSkill(k.slug, canvasId, on); await reload(); toast(on ? `/${k.slug} est maintenant toujours actif dans ce canevas.` : `/${k.slug} n’est plus épinglé à ce canevas.`, 'info'); } catch (e) { toast(e.message, 'error'); }
  };
  const addTemplate = async (t) => {
    try { const out = await API.createSkill({ ...t, slug: freeSlug(t.slug, taken) }); await reload(); toast(`Skill /${out.slug} ajouté : modifie-le à ton goût.`, 'success'); } catch (e) { toast(e.message, 'error'); }
  };
  const pickFiles = useFilePicker(async (files) => {
    const drafts = []; const used = new Set(taken);
    for (const f of files) {
      if (/\.zip$/i.test(f.name) || /zip/i.test(f.type || '')) {
        if (f.size > SKILL_LIMITS.zip) { toast(`« ${f.name} » : trop gros (20 Mo max).`, 'error'); continue; }
        try {
          const res = await API.importSkillsZip(f);
          for (const s of res.skills || []) {
            const slug = freeSlug(s.slug || 'skill-importe', used); used.add(slug);
            drafts.push({ ...s, slug, name: s.path || f.name });
          }
        } catch (e) { toast(`« ${f.name} » : ${e.message}`, 'error'); }
        continue;
      }
      if (f.size > SKILL_LIMITS.file) { toast(`« ${f.name} » : trop gros pour un skill (400 Ko max).`, 'error'); continue; }
      const p = parseSkillFile(await f.text(), f.name);
      const slug = freeSlug(p.slug || slugify(f.name.replace(/\.[a-z]+$/i, '')) || 'skill-importe', used); used.add(slug);
      drafts.push({ ...p, slug, name: f.name });
    }
    if (!drafts.length) return;
    if (drafts.length === 1) { const d = drafts[0]; newDraft({ slug: d.slug, title: d.title, description: d.description, body: d.body, canvases: [], slugTouched: true, warnings: d.warnings }, true); return; }
    let ok = 0; const bad = [];
    for (const d of drafts) { try { await API.createSkill(d); ok++; } catch (e) { bad.push(`${d.name} : ${e.message}`); } }
    await reload();
    toast(`${ok} skill${ok > 1 ? 's' : ''} importé${ok > 1 ? 's' : ''}${bad.length ? ` — ${bad.length} refusé${bad.length > 1 ? 's' : ''} : ${bad.join(' · ')}` : ''}.`, bad.length ? 'error' : 'success');
    const notes = [...new Set(drafts.flatMap((d) => d.warnings || []))];
    if (notes.length && !bad.length) toast(notes[0], 'info');
  }, '.md,.markdown,.txt,.zip,text/markdown,text/plain,application/zip,application/x-zip-compressed', true);

  const d = draft;
  const check = d ? checkSkill(d) : null;
  return (
    <Modal open={open} onClose={() => (d ? leaveEdit() : onClose())} title={d ? (d.orig ? `Modifier /${d.orig}` : 'Nouveau skill') : 'Skills de l’agent'} width={760} className="skills-modal"
      subtitle={d ? 'Un skill = des instructions que l’agent suit quand tu tapes /nom dans le chat, ou toujours dans un canevas épinglé.' : 'Tes procédures réutilisables : tape /nom dans le chat pour que l’agent les suive.'}>
      {!d ? (
        <div className="skills-list">
          <div className="row gap8 skills-bar">
            <div className="skills-search"><Search size={14} /><input className="input wide" placeholder="Chercher un skill" value={q} onChange={(e) => setQ(e.target.value)} /></div>
            <button type="button" className="btn small" onClick={pickFiles} title="Importer des fichiers .md ou .zip (dont les SKILL.md de Claude)"><Upload size={14} />Importer</button>
            <button type="button" className="btn small primary" onClick={() => newDraft()}><Plus size={14} />Nouveau skill</button>
          </div>
          {canvasId && <div className="muted tiny skills-hint"><Pin size={11} /> Épingle un skill au canevas « {canvas.name()} » : il y sera actif sans le taguer.</div>}
          {!skills.length && <div className="skills-empty"><ScrollText size={26} /><b>Aucun skill pour l’instant.</b><span className="muted">Crée le tien, importe un fichier .md ou .zip ou pars d’un modèle ci-dessous.</span></div>}
          {list.map((k) => {
            const pinned = !!canvasId && k.canvases.includes(canvasId);
            const others = k.canvases.filter((c) => c !== canvasId).length;
            return (
              <div key={k.slug} className={cx('skill-row', k.error && 'bad')}>
                <div className="grow">
                  <div className="skill-row-head"><b>{k.title}</b><code>/{k.slug}</code>{pinned && <span className="skill-badge"><Pin size={10} />ce canevas</span>}{others > 0 && <span className="skill-badge">{others} autre{others > 1 ? 's' : ''} canevas</span>}</div>
                  {k.error ? <div className="tiny bad-text">{k.error}</div> : <div className="muted tiny skill-desc">{k.description || 'Sans description : l’agent ne le choisira que si tu le tagues.'}</div>}
                  <div className="faint tiny">≈ {fmtNum(k.tokens)} tokens par message quand il est actif</div>
                </div>
                <div className="skill-actions">
                  <button type="button" className="btn small" onClick={() => onUse(k.slug)} disabled={!!k.error} title="Insère /nom dans le message">Utiliser</button>
                  {canvasId && <button type="button" className={cx('icon-btn small', pinned && 'on')} onClick={() => togglePin(k)} aria-label={pinned ? 'Désépingler de ce canevas' : 'Épingler à ce canevas'} title={pinned ? 'Désépingler de ce canevas' : 'Toujours actif dans ce canevas'}>{pinned ? <PinOff size={14} /> : <Pin size={14} />}</button>}
                  <button type="button" className="icon-btn small" onClick={() => edit(k.slug)} aria-label="Modifier" title="Modifier"><Pencil size={14} /></button>
                  <button type="button" className="icon-btn small" onClick={() => exportOne(k.slug)} aria-label="Exporter" title="Exporter en .md"><Download size={14} /></button>
                  <button type="button" className="icon-btn small" onClick={() => remove(k)} aria-label="Supprimer" title="Supprimer"><Trash2 size={14} /></button>
                </div>
              </div>
            );
          })}
          {skills.length > 0 && !list.length && <div className="muted tiny pad12">Aucun skill ne correspond à « {q} ».</div>}
          <div className="skills-tpl">
            <div className="menu-title"><Sparkles size={12} /> Modèles prêts à l’emploi</div>
            {SKILL_TEMPLATES.map((t) => (
              <div key={t.slug} className="skill-row tpl">
                <div className="grow"><div className="skill-row-head"><b>{t.title}</b><code>/{t.slug}</code></div><div className="muted tiny skill-desc">{t.description}</div></div>
                <button type="button" className="btn small" onClick={() => addTemplate(t)}>{taken.has(t.slug) ? 'Ajouter une copie' : 'Ajouter'}</button>
              </div>
            ))}
          </div>
          <div className="faint tiny skills-foot">Fichiers : data/skills (un .md par skill, modifiable dans un éditeur de texte). Les SKILL.md de Claude et les archives .zip (dossier d’un skill) s’importent aussi — seuls les fichiers .md sont gardés — mais seuls les outils de l’agent de l’application sont disponibles.</div>
        </div>
      ) : (
        <div className="skill-edit">
          <div className="row gap8">
            <label className="field grow"><span>Titre</span><input className="input wide" value={d.title} maxLength={SKILL_LIMITS.title} placeholder="Ex. Pub TikTok 30 s" autoFocus
              onChange={(e) => setDraft({ ...d, title: e.target.value, ...(d.slugTouched ? {} : { slug: slugify(e.target.value) }) })} /></label>
            <label className="field skill-slug"><span>Tag dans le chat</span><div className="slug-input"><i>/</i><input className="input wide" value={d.slug} maxLength={SKILL_LIMITS.slug} placeholder="pub-tiktok-30s"
              onChange={(e) => setDraft({ ...d, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'), slugTouched: true })} /></div></label>
          </div>
          <label className="field"><span>Quand l’utiliser (l’agent lit cette phrase pour choisir le skill)</span>
            <textarea className="input wide" rows={2} value={d.description} maxLength={SKILL_LIMITS.description} placeholder="Ex. Pour préparer une pub verticale de 30 s à partir des photos d’un produit." onChange={(e) => setDraft({ ...d, description: e.target.value })} /></label>
          <label className="field"><span>Instructions (Markdown, étape par étape : ce que l’agent doit faire, dans quel ordre, avec quels réglages)</span>
            <textarea className="input wide skill-body nowheel" rows={16} value={d.body} spellCheck={false} placeholder={'# Mon skill\n\n1. Lis le canevas (read_canvas).\n2. Crée un nœud vidéo 9:16 de 5 s par scène…\n3. Vérifie le coût avec estimate_video avant toute génération.'} onChange={(e) => setDraft({ ...d, body: e.target.value })} /></label>
          <div className="row gap8 skill-meta">
            <span className={cx('tiny', d.body.length > SKILL_LIMITS.body ? 'bad-text' : 'muted')}>{fmtNum(d.body.length)} / {fmtNum(SKILL_LIMITS.body)} caractères · ≈ {fmtNum(skillTokens(d.body))} tokens par message</span>
            <div className="grow" />
            {canvasId && (
              <label className="tiny skill-pin"><input type="checkbox" checked={d.canvases.includes(canvasId)} onChange={(e) => setDraft({ ...d, canvases: e.target.checked ? [...new Set([...d.canvases, canvasId])] : d.canvases.filter((c) => c !== canvasId) })} /> Toujours actif dans « {canvas.name()} »</label>
            )}
          </div>
          {d.canvases.filter((c) => c !== canvasId).length > 0 && (
            <div className="skill-canvases tiny"><span className="muted">Aussi épinglé à :</span>{d.canvases.filter((c) => c !== canvasId).map((c) => (
              <span key={c} className="skill-badge">{names[c] || c}<button type="button" onClick={() => setDraft({ ...d, canvases: d.canvases.filter((x) => x !== c) })} aria-label="Retirer"><X size={10} /></button></span>
            ))}</div>
          )}
          {d.warnings?.map((w) => <div key={w} className="tiny warn-text">{w}</div>)}
          {check.errors.length > 0 && (d.body || d.slug) && <div className="tiny bad-text">{check.errors[0]}</div>}
          <div className="dialog-actions">
            <button type="button" className="btn ghost" onClick={leaveEdit}><ArrowLeft size={14} />Retour</button>
            {d.orig && <button type="button" className="btn ghost" onClick={() => download(`${check.skill.slug || 'skill'}.md`, serializeSkill(check.skill))}><Download size={14} />Exporter</button>}
            <button type="button" className="btn primary" onClick={save} disabled={busy || check.errors.length > 0}>{busy ? 'Enregistrement…' : 'Enregistrer'}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}
