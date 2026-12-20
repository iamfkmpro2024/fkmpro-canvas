// Model selector and spec selector (ratio / resolution / count / duration) used by both composers.
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Check, Search, SlidersHorizontal, Cpu } from 'lucide-react';
import { Popover, Segmented } from './ui.jsx';
import { cx, priceLabel, specLabel, modelsFor } from './util.js';
import { modelFamily, modelTier, modelChips, modelFormats } from './shared/modelGroups.js';

const TIERS = [{ id: 'all', label: 'Tous' }, { id: 'fast', label: 'Fast' }, { id: 'full', label: 'Full' }];

function FamilyIcon({ family }) {
  const letters = String(family.label || '?').replace(/[^A-Za-zÀ-ÿ0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  let h = 0; for (const ch of String(family.id)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return <span className="mp-ico" style={{ background: `hsl(${h} 46% 33%)` }}>{letters}</span>;
}

export function ModelPicker({ catalog, kind, value, onChange, placement = 'top', compact }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [family, setFamily] = useState('all');
  const [tier, setTier] = useState('all');
  const anchor = useRef(null);
  const models = modelsFor(catalog, kind);
  const current = models.find((m) => m.id === value);
  const decorated = useMemo(() => models.map((m, i) => ({ m, i, family: modelFamily(m), tier: modelTier(m) })), [models]);

  // On open: start on the selected model's series (or all models when none is selected).
  useEffect(() => {
    if (!open) return;
    const cur = models.find((m) => m.id === value);
    setQ(''); setTier('all'); setFamily(cur ? modelFamily(cur).id : 'all');
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const searched = useMemo(() => {
    const ql = q.trim().toLowerCase();
    if (!ql) return decorated;
    return decorated.filter(({ m, family: f }) => `${m.label} ${m.model} ${m.description || ''} ${m.providerLabel || ''} ${f.label}`.toLowerCase().includes(ql));
  }, [decorated, q]);

  const families = useMemo(() => {
    const map = new Map();
    for (const d of searched) {
      const f = map.get(d.family.id) || { ...d.family, count: 0 };
      f.count++; map.set(d.family.id, f);
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'fr'));
  }, [searched]);

  const activeFamily = family !== 'all' && families.some((f) => f.id === family) ? family : 'all';
  const inFamily = useMemo(() => (activeFamily === 'all' ? searched : searched.filter((d) => d.family.id === activeFamily)), [searched, activeFamily]);
  const tierCounts = useMemo(() => ({ all: inFamily.length, fast: inFamily.filter((d) => d.tier === 'fast').length, full: inFamily.filter((d) => d.tier === 'full').length }), [inFamily]);
  const activeTier = tier !== 'all' && tierCounts[tier] > 0 ? tier : 'all';
  const mixedTiers = tierCounts.fast > 0 && tierCounts.full > 0;

  const sections = useMemo(() => {
    const order = new Map(families.map((f, i) => [f.id, i]));
    const list = (activeTier === 'all' ? inFamily : inFamily.filter((d) => d.tier === activeTier)).slice()
      .sort((a, b) => (a.family.id !== b.family.id ? order.get(a.family.id) - order.get(b.family.id) : a.tier !== b.tier ? (a.tier === 'fast' ? -1 : 1) : a.i - b.i));
    const out = [];
    for (const d of list) {
      const last = out[out.length - 1];
      if (last && last.id === d.family.id) last.items.push(d); else out.push({ ...d.family, items: [d] });
    }
    return out;
  }, [inFamily, activeTier, families]);

  return (
    <>
      <button ref={anchor} type="button" className={cx('chip-btn', compact && 'compact')} onClick={() => setOpen((o) => !o)} title={current?.description || ''}>
        <Cpu size={14} /><span className="ellipsis">{current ? current.label : models.length ? 'Choisir un modèle' : 'Aucun modèle'}</span>
        {current && <span className="provider-tag">{current.providerLabel}</span>}<ChevronDown size={14} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement={placement} className="model-pop">
        <div className="pop-title mp-title"><span>Choisir le modèle</span><span className="mp-count">{inFamily.length} / {models.length}</span></div>
        {models.length > 8 && <label className="pop-search"><Search size={14} /><input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Rechercher un modèle…" /></label>}
        {models.length > 0 && (
          <div className="mp-wrap">
            <aside className="mp-series">
              <button type="button" className={cx('mp-series-item', activeFamily === 'all' && 'on')} onClick={() => setFamily('all')}>
                <span className="mp-ico all"><Cpu size={14} /></span>
                <span className="mp-series-text"><b>Toutes séries</b><small>{searched.length} modèle{searched.length > 1 ? 's' : ''}</small></span>
              </button>
              {families.map((f) => (
                <button key={f.id} type="button" className={cx('mp-series-item', activeFamily === f.id && 'on')} onClick={() => setFamily(f.id)}>
                  <FamilyIcon family={f} />
                  <span className="mp-series-text"><b>{f.label}</b><small>{f.count} modèle{f.count > 1 ? 's' : ''}</small></span>
                </button>
              ))}
            </aside>
            <div className="mp-main">
              <div className="mp-tiers" role="tablist" aria-label="Niveau du modèle">
                {TIERS.map((t) => (
                  <button key={t.id} type="button" role="tab" aria-selected={activeTier === t.id} className={cx('mp-tab', activeTier === t.id && 'on')} disabled={!tierCounts[t.id]} onClick={() => setTier(t.id)}>
                    {t.label}<span>{tierCounts[t.id]}</span>
                  </button>
                ))}
              </div>
              <div className="mp-list">
                {sections.map((sec) => (
                  <div key={sec.id} className="mp-section">
                    {activeFamily === 'all' && <div className="mp-section-title">{sec.label}<span>{sec.items.length}</span></div>}
                    {sec.items.map(({ m, tier: t }) => {
                      const chips = modelChips(m); const formats = modelFormats(m);
                      const on = m.id === value;
                      return (
                        <button key={m.id} type="button" className={cx('mp-card', on && 'on')} onClick={() => { onChange(m.id); setOpen(false); }}>
                          <div className="mp-card-head">
                            <span className="mp-card-name">{m.label}</span>
                            {mixedTiers && <span className={cx('mp-tier', t)}>{t === 'fast' ? 'Fast' : 'Full'}</span>}
                            <span className="mp-provider">{m.providerLabel}</span>
                            <span className="mp-price">{priceLabel(m)}</span>
                            {on && <Check size={14} className="mp-check" />}
                          </div>
                          {chips.length > 0 && <div className="mp-chips">{chips.map((c) => <span key={c} className="mp-chip">{c}</span>)}</div>}
                          {formats && <div className="mp-formats">Formats : {formats}</div>}
                          {m.description && <div className="mp-desc">{m.description}</div>}
                        </button>
                      );
                    })}
                  </div>
                ))}
                {!sections.length && <div className="muted pad12">Aucun modèle ne correspond{q.trim() ? ` à « ${q.trim()} »` : ''}.</div>}
              </div>
            </div>
          </div>
        )}
        {!models.length && <div className="muted pad12">Aucun modèle {kind === 'image' ? 'image' : kind === 'video' ? 'vidéo' : kind === 'audio' ? 'audio' : 'texte'} disponible. Vérifie tes clés dans Paramètres.</div>}
      </Popover>
    </>
  );
}

function RatioIcon({ ratio }) {
  const [w, h] = ratio.split(':').map(Number);
  const s = 18 / Math.max(w, h);
  return <span className="ratio-ico" style={{ width: Math.max(6, w * s), height: Math.max(6, h * s) }} />;
}

export function SpecPicker({ kind, model, params, onChange, placement = 'top' }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef(null);
  const caps = model?.caps || {};
  if (kind === 'text' || !model) return null;
  const set = (k, v) => onChange({ ...params, [k]: v });
  const sec = caps.seconds || {};
  if (kind === 'audio') {
    const hasVoices = Array.isArray(caps.voices) && caps.voices.length > 0;
    const hasLangs = Array.isArray(caps.targetLanguages) && caps.targetLanguages.length > 0;
    const hasSec = !!caps.seconds;
    const hasInstrumental = !!caps.instrumental;
    const hasLoop = !!caps.loop;
    if (!hasVoices && !hasLangs && !hasSec && !hasInstrumental && !hasLoop) return null;
    return (
      <>
        <button ref={anchor} type="button" className="chip-btn" onClick={() => setOpen((o) => !o)}><SlidersHorizontal size={14} /><span>{specLabel(kind, params) || 'Réglages'}</span><ChevronDown size={14} /></button>
        <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement={placement} className="spec-pop">
          {hasVoices && (
            <>
              <div className="pop-label">Voix <b>{params.voice}</b></div>
              <select className="input spec-select" value={params.voice || ''} onChange={(e) => set('voice', e.target.value)}>
                {caps.voices.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            </>
          )}
          {hasLangs && (
            <>
              <div className="pop-label">Langue cible <b>{String(params.targetLang || '').toUpperCase()}</b></div>
              <div className="spec-grid">
                {caps.targetLanguages.map((l) => <button key={l} type="button" className={cx('spec-opt', params.targetLang === l && 'on')} onClick={() => set('targetLang', l)}>{l.toUpperCase()}</button>)}
              </div>
            </>
          )}
          {hasSec && (
            <>
              <div className="pop-label">Durée <b>{params.seconds} s</b></div>
              {sec.options ? (
                <Segmented options={sec.options.map((s) => ({ value: s, label: `${s} s` }))} value={params.seconds} onChange={(v) => set('seconds', v)} />
              ) : (
                <input type="range" className="range" min={sec.min} max={sec.max} step={sec.step || 1} value={params.seconds} onChange={(e) => set('seconds', Number(e.target.value))} />
              )}
            </>
          )}
          {hasInstrumental && <label className="row gap6 spec-check"><input type="checkbox" checked={!!params.instrumental} onChange={(e) => set('instrumental', e.target.checked)} />Instrumental uniquement (sans voix)</label>}
          {hasLoop && <label className="row gap6 spec-check"><input type="checkbox" checked={!!params.loop} onChange={(e) => set('loop', e.target.checked)} />Boucle sans coupure</label>}
        </Popover>
      </>
    );
  }
  return (
    <>
      <button ref={anchor} type="button" className="chip-btn" onClick={() => setOpen((o) => !o)}><SlidersHorizontal size={14} /><span>{specLabel(kind, params)}</span><ChevronDown size={14} /></button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement={placement} className="spec-pop">
        <div className="pop-label">Format</div>
        <div className="ratio-grid">
          {(caps.ratios || []).map((r) => (
            <button key={r} type="button" className={cx('ratio-btn', params.ratio === r && 'on')} onClick={() => set('ratio', r)}><RatioIcon ratio={r} /><span>{r}</span></button>
          ))}
        </div>
        {(caps.resolutions || []).length > 1 && (<><div className="pop-label">Résolution</div><Segmented options={caps.resolutions} value={params.resolution} onChange={(v) => set('resolution', v)} /></>)}
        {kind === 'image' && (caps.counts || []).length > 1 && (<><div className="pop-label">Nombre d’images <span className="muted">· une par nœud</span></div><Segmented options={caps.counts.map((c) => ({ value: c, label: `${c}` }))} value={params.count || 1} onChange={(v) => set('count', v)} /></>)}
        {kind === 'video' && (
          <>
            <div className="pop-label">Durée <b>{params.seconds} s</b></div>
            {sec.options ? (
              <Segmented options={sec.options.map((s) => ({ value: s, label: `${s} s` }))} value={params.seconds} onChange={(v) => set('seconds', v)} />
            ) : (
              <input type="range" className="range" min={sec.min} max={sec.max} step={1} value={params.seconds} onChange={(e) => { let v = Number(e.target.value); if (sec.exclude?.includes(v)) v += 1; set('seconds', v); }} />
            )}
          </>
        )}
      </Popover>
    </>
  );
}
