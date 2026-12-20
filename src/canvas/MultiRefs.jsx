// Video composer widgets for multimodal references: reference chips with roles and @mentions, counters
// against the model's real limits, @mention field (highlight + autocomplete), request preview, model
// capabilities table / comparator, audio direction, scene cast (continuity sheets).
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Image as ImageIcon, Video, Music, X, AtSign, ShieldCheck, AlertTriangle, Info, CheckCircle2, XCircle, HelpCircle, Users, Mic, Eye, Table2, Search, Plus, BookUser, HardDrive, ArrowRightLeft } from 'lucide-react';
import { Modal, Popover, Spinner, Segmented } from '../ui.jsx';
import { API } from '../api.js';
import { cx, fmtNum, fmtMoney, priceLabel, modelsFor, estimate } from '../util.js';
import { REF_ROLES, roleSupport, roleLabel, aliasProblem, TAG_RE, KIND_FR, videoCost, checkRefs } from '../shared/multimodal.js';
import { roleBadge, sheetLabel, voiceAlias } from './refs.js';

const KIND_ICON = { image: ImageIcon, video: Video, audio: Music };
const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const fmtS = (s) => (s == null ? '?' : `${Math.round(s * 10) / 10} s`);

// ------------------------------------------------------------------ reference chips
export function RefChips({ items, inputs, model, actions }) {
  const [menu, setMenu] = useState(null); // { item, anchorEl }
  const anchor = useRef(null);
  const edgeItems = items.filter((i) => i.source === 'edge');
  const textInputs = inputs.filter((i) => i.kind === 'text');
  const emptyInputs = inputs.filter((i) => i.kind !== 'text' && !i.assetId);
  const sheetGroups = useMemo(() => {
    const g = new Map();
    for (const it of items.filter((i) => i.source === 'sheet')) { if (!g.has(it.sheetId)) g.set(it.sheetId, []); g.get(it.sheetId).push(it); }
    return [...g.values()];
  }, [items]);
  if (!items.length && !textInputs.length && !emptyInputs.length) return null;
  const open = (e, it) => { anchor.current = e.currentTarget; setMenu(it); };
  return (
    <div className="cmp-refs mm-refs">
      {edgeItems.map((it) => {
        const Icon = KIND_ICON[it.kind];
        const b = roleBadge(model, it.kind, it.role);
        return (
          <button type="button" key={it.edgeId} className={cx('mm-chip', b.cls === 'none' && 'bad')} onClick={(e) => open(e, it)} title={`${it.name || ''} — ${roleLabel(it.kind, it.role)} (${b.text}). Clic : rôle, mention, insertion…`}>
            {it.kind === 'image' && it.thumb ? <img src={it.thumb} alt="" loading="lazy" /> : <span className="mm-ico"><Icon size={16} /></span>}
            <span className="mm-tag">@{it.alias || it.tag}</span>
            <span className={cx('mm-role', b.cls)}>{roleLabel(it.kind, it.role)}</span>
            {it.kind !== 'image' && it.duration ? <span className="mm-dur">{fmtS(it.duration)}</span> : null}
          </button>
        );
      })}
      {sheetGroups.map((g) => {
        const img = g.find((i) => i.kind === 'image'); const voice = g.find((i) => i.kind === 'audio');
        return (
          <button type="button" key={g[0].sheetId} className="mm-chip sheet" onClick={() => actions.openCast()} title={`Fiche de continuité : ${g.length} référence${g.length > 1 ? 's' : ''}${voice ? ' dont une voix' : ''}. Clic : distribution de la scène.`}>
            {img?.thumb ? <img src={img.thumb} alt="" loading="lazy" /> : <span className="mm-ico"><BookUser size={16} /></span>}
            <span className="mm-tag">@{g[0].alias || g[0].name}</span>
            <span className="mm-role prompt">{g.filter((i) => i.kind === 'image').length} img{voice ? ' + voix' : ''}</span>
          </button>
        );
      })}
      {textInputs.map((i) => (
        <button type="button" key={i.edgeId} className="mm-chip text" onClick={() => actions.insert(i.tag)} title={(i.text || '(vide)').slice(0, 300)}>
          <span className="mm-ico">T</span><span className="mm-tag">@{i.tag}</span><span className="mm-role prompt">texte</span>
        </button>
      ))}
      {emptyInputs.map((i) => (
        <span key={i.edgeId} className="mm-chip bad" title="Ce nœud relié n’a pas encore de fichier : il ne sera pas envoyé.">
          <span className="mm-ico"><AlertTriangle size={15} /></span><span className="mm-tag">@{i.tag}</span><span className="mm-role none">vide</span>
          <span className="mm-x" onClick={(e) => { e.stopPropagation(); actions.removeEdge(i.edgeId); }}><X size={11} /></span>
        </span>
      ))}
      <Popover open={!!menu} onClose={() => setMenu(null)} anchor={anchor} placement="top" className="menu mm-menu">
        {menu && <RefMenu item={menu} model={model} actions={actions} onClose={() => setMenu(null)} />}
      </Popover>
    </div>
  );
}

function RefMenu({ item, model, actions, onClose }) {
  const [alias, setAlias] = useState(item.alias || '');
  const problem = aliasProblem(alias);
  const roles = REF_ROLES[item.kind] || [];
  return (
    <div className="mm-menu-body">
      <div className="menu-title">{item.name || KIND_FR[item.kind]}</div>
      <button type="button" className="menu-item" onClick={() => { actions.insert(item.alias || item.tag); onClose(); }}><AtSign size={15} /><span>Insérer @{item.alias || item.tag} dans le prompt</span></button>
      <button type="button" className="menu-item" onClick={() => { actions.focusNode(item.nodeId); onClose(); }}><Eye size={15} /><span>Montrer le nœud sur le canevas</span></button>
      <div className="menu-sep" />
      <div className="menu-title">Rôle pour {model?.label || 'ce modèle'}</div>
      <div className="mm-roles">
        {roles.map((r) => {
          const s = roleSupport(model?.caps, item.kind, r.id);
          return (
            <button key={r.id} type="button" className={cx('mm-role-btn', (item.role || 'auto') === r.id && 'on', s.mode)} disabled={s.mode === 'none'} title={s.mode === 'none' ? s.reason : s.note || r.desc || r.hint} onClick={() => { actions.setRole(item.edgeId, r.id); onClose(); }}>
              {r.label}<i>{s.mode === 'api' ? 'natif' : s.mode === 'prompt' ? 'prompt' : '—'}</i>
            </button>
          );
        })}
      </div>
      <div className="mm-note">« natif » = champ dédié chez le fournisseur · « prompt » = la référence est envoyée et son rôle est écrit dans le prompt · grisé = impossible avec ce modèle.</div>
      <div className="menu-sep" />
      <div className="menu-title">Nom de mention</div>
      <form className="mm-alias" onSubmit={(e) => { e.preventDefault(); if (problem) return; actions.setAlias(item.nodeId, alias.trim()); onClose(); }}>
        <span>@</span><input value={alias} onChange={(e) => setAlias(e.target.value.replace(/\s+/g, ''))} placeholder={item.tag} maxLength={32} spellCheck={false} onKeyDown={(e) => e.stopPropagation()} />
        <button type="submit" className="btn primary small" disabled={!!problem}>OK</button>
      </form>
      {problem && <div className="mm-note bad">{problem}</div>}
      <div className="menu-sep" />
      <button type="button" className="menu-item danger" onClick={() => { actions.removeEdge(item.edgeId); onClose(); }}><X size={15} /><span>Détacher cette référence</span></button>
    </div>
  );
}

// ------------------------------------------------------------------ counters + problems
export function CapsBar({ model, analysis, params, onCaps, fallback, onUseFallback, onStorage }) {
  if (!model || !analysis) return null;
  const r = model.caps?.refs;
  const c = analysis.counts;
  const chip = (kind, Icon) => {
    const max = r?.[kind]?.max ?? 0; const n = c[kind] || 0;
    if (!max && !n) return null;
    return <span key={kind} className={cx('mm-count', n > max && 'bad', n && n <= max && 'used')} title={max ? `${n} ${KIND_FR[kind]}${n > 1 ? 's' : ''} sur ${max} acceptée${max > 1 ? 's' : ''} par ${model.label}` : `${model.label} n’accepte pas de ${KIND_FR[kind]} de référence`}><Icon size={12} />{n} / {max}</span>;
  };
  const sec = model.caps?.seconds;
  const audio = model.caps?.audioOut;
  return (
    <div className="mm-caps">
      {model.kind !== 'audio' && <button type="button" className="mm-caps-btn" onClick={onCaps} title="Capacités réelles de tous les modèles vidéo et comparaison"><Table2 size={13} />Capacités</button>}
      {chip('image', ImageIcon)}{chip('video', Video)}{chip('audio', Music)}
      {sec && <span className="mm-count" title="Durées acceptées par ce modèle">{params.seconds} s · {sec.options ? sec.options.join('/') : `${sec.min}–${sec.max}`} s</span>}
      {model.kind !== 'audio' && <span className={cx('mm-count', audio === 'native' ? 'used' : '')} title={audio === 'native' ? 'Le modèle produit sa propre bande son (vérifié sur des vidéos réelles)' : 'Audio en sortie non vérifié pour ce modèle'}><Mic size={12} />{audio === 'native' ? 'son natif' : 'son ?'}</span>}
      {r?.transport && <span className="mm-count" title={TRANSPORT[r.transport]?.long}>{TRANSPORT[r.transport]?.short}</span>}
      {analysis.errors.length > 0 && (() => {
        const storageBlocked = analysis.errors.some((e) => e.includes('liens HTTPS'));
        const showFix = storageBlocked && (onStorage || (fallback && onUseFallback));
        const fbCost = fallback ? estimate(fallback, params) : null;
        return (
          <div className={cx('mm-problems bad', showFix && 'with-fix')}>
            <AlertTriangle size={13} />
            <div>
              {analysis.errors.map((e, i) => <div key={i}>{e}</div>)}
              {showFix && (
                <div className="mm-fixes">
                  {fallback && onUseFallback && (
                    <button type="button" className="btn primary small" onClick={onUseFallback}
                      title={`Basculer ce nœud sur ${fallback.label} (${fallback.providerLabel || fallback.provider}) : mêmes références, fichiers envoyés directement au fournisseur, sans stockage à configurer${fbCost?.label ? ` · ${fbCost.label} estimés` : ''}.`}>
                      <ArrowRightLeft size={13} />Passer à {fallback.providerLabel || fallback.provider} · {fallback.label}
                    </button>
                  )}
                  {onStorage && <button type="button" className="btn ghost small" onClick={onStorage}><HardDrive size={13} />Configurer le stockage privé</button>}
                </div>
              )}
            </div>
          </div>
        );
      })()}
      {!analysis.errors.length && analysis.warnings.length > 0 && <div className="mm-problems warn"><Info size={13} /><div>{analysis.warnings.map((e, i) => <div key={i}>{e}</div>)}</div></div>}
    </div>
  );
}
export const TRANSPORT = {
  'guagu-asset': { short: 'envoi officiel', long: 'Fichiers envoyés par l’envoi officiel de Guagu (asset://), jamais publiés.' },
  'https-url': { short: 'liens signés', long: 'GoodAPI exige des liens HTTPS : fichiers copiés dans TON stockage privé, liens signés temporaires, supprimés après la génération.' },
  'data-url': { short: 'intégré', long: 'L’image est intégrée à la requête (base64).' },
  'zhiying-file': { short: 'envoi Zhiying', long: 'Fichiers envoyés à Zhiying AI via /v1/files (upload privé), puis référencés par leur identifiant de fichier.' },
  'wivy-upload': { short: 'envoi Wivy', long: 'Fichiers envoyés à Wivy via /api/v1/assets/uploads (formulaire signé), vérifiés puis référencés par leur UUID de workspace.' },
  'upup-file': { short: 'envoi UpUp', long: 'Fichiers envoyés à UpUp via POST /v1/files (multipart), puis référencés par leur fileId dans references[].' },
  none: { short: 'simulation', long: 'Démo : rien n’est envoyé.' },
};

// ------------------------------------------------------------------ @mention field
export function MentionInput({ value, onChange, candidates, taRef, className, ...rest }) {
  const hl = useRef(null);
  const [ac, setAc] = useState(null); // { start, end, query, index }
  const known = useMemo(() => new Map(candidates.map((c) => [fold(c.token), c])), [candidates]);
  const list = useMemo(() => {
    if (!ac) return [];
    const q = fold(ac.query);
    return candidates.filter((c) => !q || fold(c.token).includes(q) || fold(c.label).includes(q)).slice(0, 8);
  }, [ac, candidates]);
  const parts = useMemo(() => {
    const out = []; let last = 0; const re = /@([\p{L}][\p{L}\p{N}_]*)/gu; let m;
    const v = String(value || '');
    while ((m = re.exec(v))) {
      if (m.index > last) out.push(v.slice(last, m.index));
      const hit = known.get(fold(m[1]));
      out.push(<mark key={m.index} className={hit ? 'ok' : TAG_RE.test(m[1]) || /^\p{Lu}/u.test(m[1]) ? 'bad' : 'plain'}>{m[0]}</mark>);
      last = m.index + m[0].length;
    }
    out.push(v.slice(last));
    return out;
  }, [value, known]);
  const detect = (el) => {
    const pos = el.selectionStart; const before = el.value.slice(0, pos);
    const m = before.match(/@([\p{L}\p{N}_]*)$/u);
    setAc(m && candidates.length ? { start: pos - m[0].length, end: pos, query: m[1], index: 0 } : null);
  };
  const pick = (c) => {
    const el = taRef.current; const v = String(value || '');
    const next = `${v.slice(0, ac.start)}@${c.token} ${v.slice(ac.end)}`;
    onChange({ target: { value: next } });
    setAc(null);
    requestAnimationFrame(() => { const p = ac.start + c.token.length + 2; el?.focus(); el?.setSelectionRange(p, p); });
  };
  return (
    <div className="mention-wrap">
      <div ref={hl} className={cx(className, 'mention-hl')} aria-hidden="true">{parts}{'\n'}</div>
      <textarea
        ref={taRef} className={cx(className, 'mention-ta')} value={value} {...rest}
        onChange={(e) => { onChange(e); detect(e.target); }}
        onScroll={(e) => { if (hl.current) hl.current.scrollTop = e.currentTarget.scrollTop; }}
        onClick={(e) => detect(e.currentTarget)}
        onKeyDown={(e) => {
          if (ac && list.length) {
            if (e.key === 'ArrowDown') { e.preventDefault(); setAc({ ...ac, index: (ac.index + 1) % list.length }); return; }
            if (e.key === 'ArrowUp') { e.preventDefault(); setAc({ ...ac, index: (ac.index - 1 + list.length) % list.length }); return; }
            if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(list[ac.index] || list[0]); return; }
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setAc(null); return; }
          }
          rest.onKeyDown?.(e);
        }}
        onBlur={(e) => { setTimeout(() => setAc(null), 150); rest.onBlur?.(e); }}
      />
      {ac && list.length > 0 && (
        <div className="mention-ac nowheel">
          {list.map((c, i) => (
            <button type="button" key={c.token} className={cx('mention-opt', i === ac.index && 'on')} onMouseDown={(e) => { e.preventDefault(); pick(c); }}>
              {c.thumb ? <img src={c.thumb} alt="" /> : <span className="mm-ico">{(() => { const I = KIND_ICON[c.kind] || AtSign; return <I size={14} />; })()}</span>}
              <b>@{c.token}</b><span>{c.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
// Mentions found in the prompt, resolved (thumbnail) or not: clickable.
export function MentionStrip({ value, candidates, onPick }) {
  const found = useMemo(() => {
    const seen = new Map();
    for (const m of String(value || '').matchAll(/@([\p{L}][\p{L}\p{N}_]*)/gu)) {
      const k = fold(m[1]); if (seen.has(k)) continue;
      const c = candidates.find((x) => fold(x.token) === k);
      if (c || TAG_RE.test(m[1]) || /^\p{Lu}/u.test(m[1])) seen.set(k, { word: m[1], c });
    }
    return [...seen.values()];
  }, [value, candidates]);
  if (!found.length) return null;
  return (
    <div className="mention-strip">
      {found.map(({ word, c }) => (
        <button key={word} type="button" className={cx('mention-pill', !c && 'bad')} onClick={() => c && onPick(c)} title={c ? `${c.label} — clic : rôle et réglages` : 'Aucun fichier relié ne porte ce nom : la mention sera envoyée telle quelle.'}>
          {c?.thumb ? <img src={c.thumb} alt="" /> : c ? (() => { const I = KIND_ICON[c.kind] || AtSign; return <I size={12} />; })() : <AlertTriangle size={12} />}
          @{word}{c?.roleText ? <i>{c.roleText}</i> : null}
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ request preview (free)
export function RequestPreview({ open, onClose, request, model }) {
  const [data, setData] = useState(null); const [busy, setBusy] = useState(false); const [deep, setDeep] = useState(null);
  useEffect(() => {
    if (!open) { setData(null); setDeep(null); return; }
    setBusy(true);
    API.previewJob(request).then(setData).catch((e) => setData({ ok: false, errors: [e.message], warnings: [], infos: [], items: [] })).finally(() => setBusy(false));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const runDeep = async () => { setDeep({ loading: true }); try { const r = await API.previewJob({ ...request, deep: true }); setDeep(r.providerCheck || { ok: r.ok, message: r.errors?.join(' · ') || 'Rien à vérifier.' }); } catch (e) { setDeep({ ok: false, message: e.message }); } };
  const label = (it) => (data?.citation === 'upup' ? `@${{ image: '图片', video: '视频', audio: '音频' }[it.kind]}${it.index}` : data?.citation === 'at' ? `@${{ image: 'Image', video: 'Video', audio: 'Audio' }[it.kind]}${it.index}` : data?.citation === 'start' ? 'image de départ' : `[${{ image: 'Image', video: 'Video', audio: 'Audio' }[it.kind]} ${it.index}]`);
  return (
    <Modal open={open} onClose={onClose} title="Aperçu de la requête" subtitle={`${model?.label || ''} — ce qui sera réellement envoyé (gratuit, rien n’est lancé)`} width={860}>
      {busy || !data ? <div className="center pad40"><Spinner size={20} /></div> : (
        <div className="rp">
          <div className={cx('rp-verdict', data.ok ? 'ok' : 'bad')}>{data.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}{data.ok ? 'Requête compatible avec ce modèle.' : 'Génération bloquée : rien ne sera envoyé tant que ces points ne sont pas réglés.'}</div>
          {data.errors?.length > 0 && <ul className="rp-list bad">{data.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
          {data.warnings?.length > 0 && <ul className="rp-list warn">{data.warnings.map((e, i) => <li key={i}>{e}</li>)}</ul>}
          {data.infos?.length > 0 && <ul className="rp-list">{data.infos.map((e, i) => <li key={i}>{e}</li>)}</ul>}
          <div className="rp-meta">
            <span><b>Transport</b> {TRANSPORT[data.transport]?.long || '—'}</span>
            <span><b>Coût estimé</b> {data.estimate?.amount != null ? fmtMoney(data.estimate.amount, data.estimate.unit) : 'inconnu'}{data.estimate?.refVideoSeconds ? ` (dont ${data.estimate.refVideoSeconds} s de vidéo de référence)` : ''}{data.estimate?.note ? ` — ${data.estimate.note}` : ''}{model?.providerType === 'wivy' ? ' — devis exact confirmé avant envoi' : ''}</span>
          </div>
          {data.items?.length > 0 && (
            <table className="rp-table">
              <thead><tr><th>Envoyé comme</th><th>Type</th><th>Rôle</th><th>Mention</th><th>Durée</th></tr></thead>
              <tbody>{data.items.map((it) => <tr key={it.assetId}><td><code>{label(it)}</code></td><td>{KIND_FR[it.kind]}</td><td>{roleLabel(it.kind, it.role)} <i className={cx('mm-role', roleBadge(model, it.kind, it.role).cls)}>{roleBadge(model, it.kind, it.role).text}</i></td><td>{[...(it.aliases || []).map((a) => `@${a}`), ...(it.tags || []).map((t) => `@${t}`)].join(' ') || '—'}</td><td>{it.kind === 'image' ? '—' : fmtS(it.duration)}</td></tr>)}</tbody>
            </table>
          )}
          <div className="rp-prompt-head"><b>Prompt envoyé</b><span className="muted tiny">{data.finalPrompt?.length || 0} caractères{model?.caps?.promptMax ? ` / ${model.caps.promptMax}` : ''}</span></div>
          <pre className="rp-prompt">{data.finalPrompt}</pre>
          {model?.providerType === 'guagu' && data.ok && data.items?.length > 0 && (
            <div className="row gap8 wrap">
              <button type="button" className="btn ghost" onClick={runDeep} disabled={deep?.loading}>{deep?.loading ? <Spinner size={14} /> : <ShieldCheck size={15} />}Vérifier chez Guagu (gratuit)</button>
              <span className="muted tiny">Envoie les fichiers par l’envoi officiel puis demande une estimation : aucune commande, aucun débit.</span>
              {deep && !deep.loading && <span className={cx('test-result', deep.ok ? 'ok' : 'ko')}>{deep.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}{deep.message}</span>}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------------ capabilities table + comparator
const yes = (v, title) => <span className="cap-yes" title={title}><CheckCircle2 size={13} />{v}</span>;
const no = (title) => <span className="cap-no" title={title}><XCircle size={13} /></span>;
const maybe = (v, title) => <span className="cap-maybe" title={title}><HelpCircle size={13} />{v}</span>;
export function CapabilitiesModal({ open, onClose, catalog, current, items, params, settings, onChoose }) {
  const [q, setQ] = useState(''); const [prov, setProv] = useState('all'); const [onlyOk, setOnlyOk] = useState(false); const [sort, setSort] = useState('cost');
  const provOptions = useMemo(() => { const map = new Map(); for (const m of modelsFor(catalog, 'video')) if (!map.has(m.provider)) map.set(m.provider, m.providerLabel || m.provider); return [{ value: 'all', label: 'Tous' }, ...[...map.entries()].map(([value, label]) => ({ value, label }))]; }, [catalog]);
  const rows = useMemo(() => {
    const list = modelsFor(catalog, 'video').filter((m) => (prov === 'all' || m.provider === prov) && (!q || fold(`${m.label} ${m.model} ${m.description}`).includes(fold(q))));
    return list.map((m) => {
      const sec = m.caps?.seconds || {};
      const s = sec.options ? sec.options.includes(params?.seconds) ? params.seconds : sec.def : Math.max(sec.min || 1, Math.min(sec.max || 30, params?.seconds || 5));
      const chk = checkRefs({ caps: m.caps, label: m.label, items, seconds: s, storageReady: !!settings?.storage?.ready });
      const cost = m.provider === 'demo' ? { amount: 0 } : videoCost(m, s, items);
      return { m, s, chk, cost };
    }).filter((r) => !onlyOk || !r.chk.errors.length).sort((a, b) => (sort === 'cost' ? (!!a.chk.errors.length - !!b.chk.errors.length) || ((a.cost?.amount ?? 1e9) - (b.cost?.amount ?? 1e9)) : a.m.label.localeCompare(b.m.label))); // compatible models first, then the cheapest
  }, [catalog, prov, q, onlyOk, sort, items, params, settings]);
  return (
    <Modal open={open} onClose={onClose} title="Capacités réelles des modèles vidéo" subtitle="Ce que chaque fournisseur accepte vraiment (sondes gratuites du 18 déc. 2026 + catalogues du jour). La dernière colonne compare avec CE nœud." width={1280} bodyClass="flush">
      <div className="caps-tools">
        <label className="pop-search"><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filtrer…" /></label>
        <Segmented small value={prov} onChange={setProv} options={provOptions} />
        <Segmented small value={sort} onChange={setSort} options={[{ value: 'cost', label: 'Moins cher pour ce nœud' }, { value: 'name', label: 'Nom' }]} />
        <label className="row gap6 tiny"><input type="checkbox" checked={onlyOk} onChange={(e) => setOnlyOk(e.target.checked)} />compatibles avec ce nœud seulement</label>
      </div>
      <div className="caps-scroll nowheel">
        <table className="caps-table">
          <thead><tr><th>Modèle</th><th>Images</th><th>Vidéos</th><th>Audios</th><th>1re image</th><th>Dern. image</th><th>Durées</th><th>Formats</th><th>Son</th><th>Envoi</th><th>Prix</th><th>Ce nœud ({items.length} réf.)</th><th /></tr></thead>
          <tbody>
            {rows.map(({ m, s, chk, cost }) => {
              const r = m.caps?.refs || {};
              const ff = r.firstFrame === 'api' ? yes(r.firstFrameExclusive ? 'seule' : '', 'Champ dédié (vérifié)') : r.firstFrame === 'prompt' ? maybe('prompt', 'Pas de champ : demandée dans le prompt') : no('Indisponible');
              const lf = r.lastFrame === 'api' ? yes('', 'Champ dédié') : r.lastFrame === 'prompt' ? maybe('prompt', 'Pas de champ : demandée dans le prompt') : no('Refusée par le fournisseur (vérifié)');
              const sec = m.caps?.seconds || {};
              return (
                <tr key={m.id} className={cx(m.id === current?.id && 'on')}>
                  <td><b>{m.label}</b><div className="muted tiny">{m.providerLabel}{m.caps?.engine ? ` · ${m.caps.engine}` : ''}</div>{m.caps?.untested && <div className="tiny warn-t" title={m.caps.untested}>jamais testé</div>}</td>
                  <td>{r.image?.max ? (r.image.mode === 'start' ? maybe('1 départ', 'Une image de départ (format non vérifié)') : r.image.max) : no()}{r.minImages ? <div className="tiny warn-t">≥ {r.minImages} exigée</div> : null}</td>
                  <td>{r.video?.max ? <>{r.video.max}{r.video.maxSec ? <div className="tiny muted">≤ {r.video.maxSec} s</div> : null}{r.video.needsImage ? <div className="tiny warn-t">+ image exigée</div> : null}</> : no('Pas de vidéo de référence')}</td>
                  <td>{r.audio?.max ? <>{r.audio.max}{r.audio.totalSec || r.mediaTotalSec ? <div className="tiny muted">≤ {r.audio.totalSec || r.mediaTotalSec} s cumulés</div> : null}</> : no('Pas d’audio de référence')}</td>
                  <td>{ff}</td><td>{lf}</td>
                  <td>{sec.options ? sec.options.join(' / ') : `${sec.min}–${sec.max}`} s{sec.exclude?.length ? <div className="tiny muted">sauf {sec.exclude.join(', ')}</div> : null}</td>
                  <td className="tiny">{(m.caps?.ratios || []).join(' ')}<div className="muted">{(m.caps?.resolutions || []).join(' ')}</div></td>
                  <td>{m.caps?.audioOut === 'native' ? yes('', m.caps?.verified?.audioOut || 'Son natif') : maybe('', 'Non vérifié')}</td>
                  <td className="tiny">{TRANSPORT[r.transport]?.short || '—'}</td>
                  <td className="tiny">{priceLabel(m)}{m.caps?.billing?.inferred ? <div className="muted">mode déduit</div> : null}{m.caps?.billing?.refVideoPerSecond ? <div className="muted">+{m.caps.billing.refVideoPerSecond}/s vidéo réf.</div> : null}</td>
                  <td>{chk.errors.length ? <span className="cap-no" title={chk.errors.join('\n')}><XCircle size={13} />{chk.errors.length} blocage{chk.errors.length > 1 ? 's' : ''}</span> : <span className="cap-yes"><CheckCircle2 size={13} />{cost?.amount != null ? `${fmtNum(cost.amount)} cr` : 'prix ?'}<span className="muted tiny"> · {s} s</span></span>}</td>
                  <td>{m.id !== current?.id && <button type="button" className="btn ghost small" onClick={() => onChoose(m.id)}>Choisir</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!rows.length && <div className="muted pad24">Aucun modèle ne correspond.</div>}
      </div>
      <div className="caps-foot muted tiny">✓ = vérifié (sonde gratuite, estimation Guagu ou vidéo réelle) · ? = annoncé mais non vérifié · ✗ = refusé ou absent. « prompt » = pas de champ chez le fournisseur : le rôle est demandé dans le texte, sans garantie. Les fiches de capacités Guagu sont relues à chaque actualisation du catalogue.</div>
    </Modal>
  );
}

// ------------------------------------------------------------------ audio direction
const LANGS = ['Français', 'Lingala', 'Swahili', 'Tshiluba', 'Kikongo', 'Anglais'];
const EMOTIONS = ['', 'joyeux', 'tendre', 'ému', 'triste', 'en colère', 'surpris', 'calme', 'inquiet', 'solennel'];
const SPEEDS = ['', 'lent', 'normal', 'rapide'];
export function AudioDirectionModal({ open, onClose, value, onSave, model, speakers }) {
  const [a, setA] = useState(value || {});
  useEffect(() => { if (open) setA(value || { language: 'Français', lines: [] }); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const lines = a.lines || [];
  const setLine = (i, p) => setA({ ...a, lines: lines.map((l, k) => (k === i ? { ...l, ...p } : l)) });
  const native = model?.caps?.audioOut === 'native';
  const audioRefs = model?.caps?.refs?.audio?.max || 0;
  return (
    <Modal open={open} onClose={onClose} title="Direction sonore" subtitle="Langue, répliques, émotions, musique, ambiance et bruitages — ajoutés au prompt de la vidéo" width={820}>
      <div className="ad">
        <div className={cx('ad-cap', native ? 'ok' : 'warn')}>
          {native ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
          <div>
            <b>{model?.label}</b> : {native ? 'produit sa propre bande son (voix, bruitages, musique — vérifié sur des vidéos réelles).' : 'son en sortie non vérifié.'} {audioRefs ? `Accepte ${audioRefs} audio${audioRefs > 1 ? 's' : ''} de référence (voix autorisée, musique…).` : 'N’accepte pas d’audio de référence.'} Synchronisation labiale : demandée dans le prompt, sans garantie.
            {!native && <div className="ad-post">Post-production conseillée : génère la vidéo, enregistre ou importe les voix et la musique, puis <b>Outils vidéo → Remplacer / mixer la bande son</b>.</div>}
          </div>
        </div>
        <div className="ad-grid">
          <label className="field"><span>Langue parlée</span>
            <select className="input" value={a.language || ''} onChange={(e) => setA({ ...a, language: e.target.value })}><option value="">—</option>{LANGS.map((l) => <option key={l}>{l}</option>)}</select></label>
          <label className="row gap6 ad-check"><input type="checkbox" checked={!!a.lipSync} onChange={(e) => setA({ ...a, lipSync: e.target.checked })} />Synchronisation labiale</label>
          <label className="row gap6 ad-check"><input type="checkbox" checked={!!a.noMusic} onChange={(e) => setA({ ...a, noMusic: e.target.checked })} />Pas de musique</label>
        </div>
        <div className="ad-lines">
          <div className="row gap8"><b>Répliques</b><span className="muted tiny">L’ordre est celui du film. Une voix de référence autorisée se relie au nœud (rôle Voix) ou se met dans une fiche de continuité.</span></div>
          {lines.map((l, i) => (
            <div key={i} className="ad-line">
              <input className="input" list="ad-speakers" value={l.speaker || ''} onChange={(e) => setLine(i, { speaker: e.target.value })} placeholder="@Nana" />
              <input className="input grow" value={l.text || ''} onChange={(e) => setLine(i, { text: e.target.value })} placeholder="Réplique exacte, dans la langue choisie" />
              <select className="input" value={l.emotion || ''} onChange={(e) => setLine(i, { emotion: e.target.value })}>{EMOTIONS.map((x) => <option key={x} value={x}>{x || 'émotion'}</option>)}</select>
              <input className="input" value={l.intonation || ''} onChange={(e) => setLine(i, { intonation: e.target.value })} placeholder="intonation" />
              <select className="input" value={l.speed || ''} onChange={(e) => setLine(i, { speed: e.target.value })}>{SPEEDS.map((x) => <option key={x} value={x}>{x || 'débit'}</option>)}</select>
              <button type="button" className="icon-btn small" onClick={() => setA({ ...a, lines: lines.filter((_, k) => k !== i) })} aria-label="Supprimer"><X size={14} /></button>
            </div>
          ))}
          <datalist id="ad-speakers">{speakers.map((s) => <option key={s} value={`@${s}`} />)}</datalist>
          <button type="button" className="btn ghost small" onClick={() => setA({ ...a, lines: [...lines, { speaker: speakers[0] ? `@${speakers[0]}` : '', text: '' }] })}><Plus size={14} />Ajouter une réplique</button>
        </div>
        <label className="field"><span>Musique</span><input className="input" value={a.music || ''} onChange={(e) => setA({ ...a, music: e.target.value })} placeholder="ex. orchestre de Noël, cordes douces, montée émotionnelle" /></label>
        <label className="field"><span>Ambiance</span><input className="input" value={a.ambience || ''} onChange={(e) => setA({ ...a, ambience: e.target.value })} placeholder="ex. salon familial, rires lointains, pluie sur le toit" /></label>
        <label className="field"><span>Bruitages (SFX)</span><input className="input" value={a.sfx || ''} onChange={(e) => setA({ ...a, sfx: e.target.value })} placeholder="ex. papier cadeau déchiré, cloches, porte qui s’ouvre" /></label>
        <div className="row gap8 end">
          <button type="button" className="btn ghost" onClick={() => { onSave(null); onClose(); }}>Tout effacer</button>
          <button type="button" className="btn primary" onClick={() => { onSave(a); onClose(); }}>Enregistrer</button>
        </div>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ scene cast (continuity sheets)
export function CastPicker({ open, onClose, anchor, sheets, value, onChange, onManage }) {
  const set = new Set(value || []);
  return (
    <Popover open={open} onClose={onClose} anchor={anchor} placement="top" className="menu cast-pop">
      <div className="menu-title">Distribution de la scène</div>
      {!sheets.length && <div className="muted pad12 tiny">Aucune fiche. Crée tes personnages et décors pour les réutiliser dans toutes les scènes.</div>}
      <div className="cast-list nowheel">
        {sheets.map((sh) => (
          <label key={sh.id} className={cx('cast-item', set.has(sh.id) && 'on')}>
            <input type="checkbox" checked={set.has(sh.id)} onChange={(e) => { const next = new Set(set); if (e.target.checked) next.add(sh.id); else next.delete(sh.id); onChange([...next]); }} />
            {sh.imageUrls?.[0] ? <img src={sh.imageUrls[0]} alt="" /> : <span className="mm-ico"><Users size={14} /></span>}
            <span className="grow"><b>{sh.name}</b>{sh.alias ? <i> @{sh.alias}</i> : null}<div className="muted tiny">{sheetLabel(sh.type)} · {sh.images.length} image{sh.images.length > 1 ? 's' : ''}{sh.voiceAssetId ? ` · voix @${voiceAlias(sh)}` : ''}</div></span>
          </label>
        ))}
      </div>
      <div className="menu-sep" />
      <button type="button" className="menu-item" onClick={() => { onClose(); onManage(); }}><BookUser size={15} /><span>Gérer les fiches de continuité…</span></button>
      <div className="mm-note">Les images et la description des fiches cochées sont ajoutées à chaque génération de cette scène. Le modèle s’en inspire : ressemblance non garantie.</div>
    </Popover>
  );
}

export { Fragment };
