// Generation history: grouped by day, filters, detail pane. Used as a page and inside the canvas.
import { useEffect, useMemo, useState } from 'react';
import { Image as ImageIcon, Video, Type, ExternalLink, Copy, Download, Plus, RefreshCw, AlertTriangle, Loader2, CheckCircle2, X, Columns2 } from 'lucide-react';
import { API } from '../api.js';
import { go } from '../router.js';
import { toast } from '../store.js';
import { Segmented, Empty, Spinner } from '../ui.jsx';
import { cx, fmtDay, fmtTime, fmtDate, specLabel, download, fmtNum, fmtMoney, compareItemFromAsset } from '../util.js';
import CompareView from '../Compare.jsx';

const KIND_ICON = { image: ImageIcon, video: Video, text: Type };
const STATUS = { queued: ['En file', 'amber'], running: ['En cours', 'blue'], done: ['Terminé', 'green'], error: ['Échec', 'red'] };

export function StatusBadge({ status }) {
  const [label, color] = STATUS[status] || ['Prêt', 'grey'];
  const Icon = status === 'done' ? CheckCircle2 : status === 'error' ? AlertTriangle : status === 'running' || status === 'queued' ? Loader2 : null;
  return <span className={cx('status-badge', color)}>{Icon && <Icon size={12} className={status === 'running' ? 'spin' : ''} />}{label}</span>;
}

export default function HistoryPanel({ canvasId, onAdd, onRecheck }) {
  const [jobs, setJobs] = useState(null);
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [scope, setScope] = useState(canvasId ? 'canvas' : 'all');
  const [sel, setSel] = useState(null);
  const [compare, setCompare] = useState(null);

  const load = () => API.jobs({ limit: 600, kind: kind || undefined, status: status || undefined, canvasId: scope === 'canvas' ? canvasId : undefined }).then(setJobs).catch((e) => toast(e.message, 'error'));
  useEffect(() => { load(); }, [kind, status, scope]);
  useEffect(() => {
    if (!jobs?.some((j) => j.status === 'queued' || j.status === 'running')) return undefined;
    const t = setInterval(load, 4000); return () => clearInterval(t);
  }, [jobs]);

  const groups = useMemo(() => {
    const g = new Map();
    for (const j of jobs || []) { const d = fmtDay(j.createdAt); if (!g.has(d)) g.set(d, []); g.get(d).push(j); }
    return [...g.entries()];
  }, [jobs]);
  const selected = jobs?.find((j) => j.id === sel) || null;

  async function recheck(j) { try { const job = await API.checkJob(j.id); onRecheck?.(job); toast('Suivi relancé : le résultat ira dans son nœud.', 'success'); load(); } catch (e) { toast(e.message, 'error'); } }

  return (
    <div className="history">
      {compare && <CompareView a={compare[0]} b={compare[1]} onClose={() => setCompare(null)} />}
      <div className="history-main">
        <div className="filter-bar">
          <Segmented small options={[{ value: '', label: 'Tout' }, { value: 'image', label: 'Images' }, { value: 'video', label: 'Vidéos' }, { value: 'text', label: 'Textes' }]} value={kind} onChange={setKind} />
          <Segmented small options={[{ value: '', label: 'Tous statuts' }, { value: 'done', label: 'Terminés' }, { value: 'active', label: 'En cours' }, { value: 'error', label: 'Échecs' }]} value={status} onChange={setStatus} />
          {canvasId && <Segmented small options={[{ value: 'canvas', label: 'Ce canevas' }, { value: 'all', label: 'Tous les canevas' }]} value={scope} onChange={setScope} />}
          <div className="grow" />
          <button type="button" className="icon-btn" onClick={load} aria-label="Actualiser" data-tip="Actualiser" data-tip-pos="bottom"><RefreshCw size={16} /></button>
        </div>
        {!jobs ? <div className="center pad40"><Spinner size={22} /></div> : !jobs.length ? <Empty icon={ImageIcon} title="Aucune génération">Les images, vidéos et textes que tu génères apparaîtront ici.</Empty> : (
          <div className="history-scroll">
            {groups.map(([day, list]) => (
              <section key={day}>
                <h3 className="day">{day} <span>{list.length}</span></h3>
                <div className="history-grid">
                  {list.map((j) => {
                    const Icon = KIND_ICON[j.kind] || ImageIcon;
                    const out = j.outputs?.find((o) => !o.missing);
                    return (
                      <button type="button" key={j.id} className={cx('hist-card', sel === j.id && 'on')} onClick={() => setSel(j.id)}>
                        <div className="hist-thumb">
                          {out?.kind === 'image' ? <img src={out.thumbUrl || out.url} alt="" loading="lazy" /> : out?.kind === 'video' ? <video src={`${out.url}#t=0.5`} muted preload="metadata" /> : j.kind === 'text' && j.text ? <p className="hist-text">{j.text.slice(0, 220)}</p> : <Icon size={26} />}
                          <span className="hist-kind"><Icon size={12} />{j.outputs?.length > 1 ? `${j.outputs.length}` : ''}</span>
                        </div>
                        <div className="hist-meta"><span>{fmtTime(j.createdAt)}</span><StatusBadge status={j.status} /></div>
                        <div className="hist-model ellipsis">{j.modelLabel}</div>
                      </button>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
      {selected && (
        <aside className="history-detail">
          <div className="row between"><b>Détail</b><button type="button" className="icon-btn" onClick={() => setSel(null)} aria-label="Fermer"><X size={16} /></button></div>
          <div className="detail-media">
            {selected.outputs?.filter((o) => !o.missing).map((o) => o.kind === 'image' ? <a key={o.id} href={o.url} target="_blank" rel="noreferrer" title="Ouvrir en taille réelle"><img src={o.thumbUrl || o.url} alt="" /></a> : <video key={o.id} src={o.url} controls />)}
            {selected.kind === 'text' && selected.text && <pre className="detail-text">{selected.text}</pre>}
          </div>
          <div className="kv"><span>Statut</span><StatusBadge status={selected.status} /></div>
          {selected.error && <div className="error-box">{selected.error}</div>}
          <div className="kv"><span>Modèle</span><b>{selected.modelLabel}</b></div>
          <div className="kv"><span>Fournisseur</span><b>{{ goodapi: 'GoodAPI', guagu: 'Guagu', demo: 'Démo' }[selected.provider] || selected.providerLabel || selected.provider}</b></div>
          {selected.kind !== 'text' && <div className="kv"><span>Format</span><b>{specLabel(selected.kind, selected.params)}</b></div>}
          <div className="kv"><span>Coût {selected.estimate?.quote ? 'confirmé (max)' : 'estimé'}</span><b>{selected.estimate?.amount != null ? fmtMoney(selected.estimate.amount, selected.estimate.unit) : selected.estimate?.label || '—'}</b></div>
          <div className="kv"><span>Créée</span><b>{fmtDate(selected.createdAt)}</b></div>
          {selected.finishedAt && <div className="kv"><span>Durée</span><b>{Math.max(1, Math.round((selected.finishedAt - (selected.startedAt || selected.createdAt)) / 1000))} s</b></div>}
          <div className="detail-prompt">{selected.prompt}</div>
          <div className="detail-actions">
            <button type="button" className="btn ghost small" onClick={() => { navigator.clipboard?.writeText(selected.prompt); toast('Prompt copié', 'success'); }}><Copy size={14} />Copier le prompt</button>
            {selected.outputs?.filter((o) => !o.missing).map((o, i) => <button key={o.id} type="button" className="btn ghost small" onClick={() => download(o.url, o.name)}><Download size={14} />Télécharger{selected.outputs.length > 1 ? ` ${i + 1}` : ''}</button>)}
            {(() => { const imgs = (selected.outputs || []).filter((o) => !o.missing && o.kind === 'image'); return imgs.length >= 2 && <button type="button" className="btn ghost small" onClick={() => setCompare(imgs.slice(0, 2).map((o, i) => compareItemFromAsset(o, `${selected.modelLabel} · image ${i + 1}`)))}><Columns2 size={14} />{imgs.length === 2 ? 'Comparer les 2 images' : 'Comparer les images 1 et 2'}</button>; })()}
            {onAdd && (selected.outputs?.length > 0 || selected.text) && <button type="button" className="btn primary small" onClick={() => onAdd(selected)}><Plus size={14} />Ajouter au canevas</button>}
            {selected.canvasId && selected.canvasId !== canvasId && <button type="button" className="btn ghost small" onClick={() => go(`/canvas/${selected.canvasId}?sel=${selected.nodeId || ''}`)}><ExternalLink size={14} />Ouvrir le canevas</button>}
            {selected.status === 'error' && (selected.remoteId || ['guagu', 'upup'].includes(selected.providerType)) && <button type="button" className="btn ghost small" onClick={() => recheck(selected)}><RefreshCw size={14} />Vérifier à nouveau</button>}
          </div>
        </aside>
      )}
    </div>
  );
}
