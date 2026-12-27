// « Optimiseur de crédits »: how to cut a film into clips for each model (max length, per-clip or per-second
// billing, reference-video surcharge), what this canvas will cost, and the balances before / after.
import { useEffect, useMemo, useState } from 'react';
import { RefreshCw, ShieldCheck, AlertTriangle } from 'lucide-react';
import { Modal, Spinner, Segmented } from '../ui.jsx';
import { API } from '../api.js';
import { useApp, loadWallet } from '../store.js';
import { cx, fmtNum, modelsFor, pickModel, defaultParams, saasPrice } from '../util.js';
import { videoCost, checkRefs, normalizeItems, splitFor } from '../shared/multimodal.js';

export default function CreditOptimizer({ open, onClose, catalog, settings, nodes, itemsOf }) {
  const [total, setTotal] = useState(90); const [refSec, setRefSec] = useState(0); const [prov, setProv] = useState('all');
  const auth = useApp('auth'); const wallet = useApp('wallet');
  const saas = !!auth?.enabled && !!settings?.saas;
  const [bal, setBal] = useState(null); const [loading, setLoading] = useState(false);
  const load = () => {
    setLoading(true);
    if (saas) { loadWallet().finally(() => setLoading(false)); return; }
    API.balances().then(setBal).catch(() => setBal(null)).finally(() => setLoading(false));
  };
  useEffect(() => { if (open) load(); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const provs = useMemo(() => { const map = new Map(); for (const m of modelsFor(catalog, 'video')) map.set(m.provider, m.providerLabel || m.provider); return [...map.entries()].map(([value, label]) => ({ value, label })); }, [catalog]);
  const provLabel = (id) => provs.find((p) => p.value === id)?.label || id;
  const balanceOf = (p) => {
    if (p === 'demo') return Infinity;
    if (saas) return wallet?.enabled ? (wallet.availableCredits ?? null) : null;
    const e = Array.isArray(bal?.providers) ? bal.providers.find((x) => x.id === p) : null;
    if (e) return e.amount ?? null;
    if (p === 'guagu') return bal?.guagu?.amount ?? null;
    if (p === 'goodapi') return bal?.goodapi?.amount ?? null;
    return null;
  };
  const balanceList = saas
    ? [{ id: 'saas', label: 'SaaS', amount: wallet?.enabled ? wallet.availableCredits : null, frozen: wallet?.reservedCredits || 0 }]
    : Array.isArray(bal?.providers) ? bal.providers : (bal ? [{ id: 'guagu', label: 'Guagu', amount: bal.guagu?.amount ?? null, frozen: bal.guagu?.frozen || 0 }, { id: 'goodapi', label: 'GoodAPI', amount: bal.goodapi?.amount ?? null, frozen: 0 }] : []);

  const plans = useMemo(() => {
    const fake = refSec > 0 ? [{ assetId: 'ref', kind: 'video', duration: refSec }] : [];
    return modelsFor(catalog, 'video').filter((m) => m.provider !== 'demo' && (prov === 'all' || m.provider === prov)).map((m) => {
      const sp = splitFor(m, Math.max(1, Number(total) || 1));
      if (!sp) return { m, impossible: true };
      const refsOk = !fake.length || !checkRefs({ caps: m.caps, label: m.label, items: fake, seconds: sp.per, storageReady: true }).errors.length;
      const c = videoCost(m, sp.per, fake);
      const per = c?.amount ?? null;
      const totalNative = per == null ? null : Math.round(per * sp.n * 1000) / 1000;
      const totalSaas = saas && totalNative != null ? saasPrice(m, { amount: totalNative, unit: m.price?.unit }, settings) : null;
      return { m, ...sp, per$: per, total$: totalNative, totalSaas, refsOk, inferred: !!m.caps?.billing?.inferred, extra: !!m.caps?.billing?.refVideoExtra && refSec > 0 };
    }).sort((a, b) => (a.total$ ?? 1e9) - (b.total$ ?? 1e9));
  }, [catalog, total, refSec, prov]);

  const scenes = useMemo(() => {
    const vids = nodes.filter((n) => n.type === 'video' && n.data?.source !== 'upload' && n.data?.source !== 'derived');
    return vids.map((n) => {
      const m = pickModel(catalog, 'video', n.data.modelId, settings?.defaults);
      const p = defaultParams('video', m, n.data.params);
      const items = normalizeItems(itemsOf(n)); // the same file twice is sent once
      const c = m ? (m.provider === 'demo' ? { amount: 0 } : videoCost(m, p.seconds, items)) : null;
      const native = c?.amount ?? null;
      const sp = saas && native != null ? saasPrice(m, { amount: native, unit: m.price?.unit }, settings) : null;
      return { n, m, p, items, cost: native, costSaas: sp?.amount ?? null, done: n.data.status === 'done' };
    });
  }, [nodes, catalog, settings, itemsOf]);
  const byProv = {};
  for (const s of scenes) if (!s.done && s.m && s.m.provider !== 'demo') byProv[s.m.provider] = (byProv[s.m.provider] || 0) + (s.cost || 0);

  return (
    <Modal open={open} onClose={onClose} title="Optimiseur de crédits" subtitle="Découpage d’un film par modèle, coût de ce canevas, solde avant et après — calcul local, gratuit" width={1100} bodyClass="flush">
      <div className="opt">
        <div className="opt-bal">
          {balanceList.map((b) => <span key={b.id}>Solde {b.label || b.id} : <b>{b.amount != null ? `${fmtNum(b.amount)} cr` : '—'}</b>{b.frozen ? <i className="muted"> (gelé {fmtNum(b.frozen)})</i> : null}</span>)}
          <button type="button" className="btn ghost small" onClick={load} disabled={loading}>{loading ? <Spinner size={13} /> : <RefreshCw size={13} />}Actualiser</button>
        </div>
        <h3>Découper un film</h3>
        <div className="row gap12 wrap opt-in">
          <label className="vt-in">Durée totale <input className="input num" type="number" min="1" max="3600" value={total} onChange={(e) => setTotal(e.target.value)} /> s</label>
          <label className="vt-in">Vidéo de référence par scène <input className="input num" type="number" min="0" max="45" value={refSec} onChange={(e) => setRefSec(Number(e.target.value))} /> s</label>
          <Segmented small value={prov} onChange={setProv} options={[{ value: 'all', label: 'Tous' }, ...provs.filter((p) => p.value !== 'demo')]} />
        </div>
        <div className="caps-scroll nowheel opt-table">
          <table className="caps-table">
            <thead><tr><th>Modèle</th><th>Clips</th><th>Durée / clip</th><th>Produit</th><th>Prix / clip</th><th>Total</th><th>Solde après</th><th /></tr></thead>
            <tbody>
              {plans.map((p) => {
                const b = balanceOf(p.m.provider);
                const totalNum = saas ? p.totalSaas?.amount : p.total$;
                const after = totalNum != null && Number.isFinite(b) ? Math.round((b - totalNum) * 100) / 100 : null;
                return (
                  <tr key={p.m.id} className={cx(p.impossible && 'dim')}>
                    <td><b>{p.m.label}</b><div className="muted tiny">{p.m.providerLabel} · {p.m.price?.per === 'second' ? 'à la seconde' : 'au clip'}{p.inferred ? ' (déduit)' : ''}</div>{p.m.caps?.untested && <div className="tiny warn-t" title={p.m.caps.untested}>jamais testé</div>}</td>
                    <td>{p.impossible ? '—' : p.n}</td><td>{p.impossible ? '—' : `${p.per} s`}</td><td>{p.impossible ? '—' : `${p.produced} s`}</td>
                    <td>{p.per$ != null ? `${fmtNum(saas ? (p.totalSaas?.amount ?? 0) / p.n : p.per$)} ${saas ? 'cr SaaS' : 'cr'}` : 'inconnu'}</td>
                    <td><b>{p.total$ != null ? `${fmtNum(saas ? p.totalSaas?.amount ?? 0 : p.total$)} ${saas ? 'cr SaaS' : 'cr'}` : '—'}</b></td>
                    <td className={cx(after != null && after < 0 && 'warn-t')}>{after != null ? `${fmtNum(after)} ${saas ? 'cr SaaS' : 'cr'}` : '—'}</td>
                    <td className="tiny">{!p.refsOk ? <span className="warn-t">pas de vidéo de réf.</span> : p.extra ? <span className="warn-t">vidéo réf. facturée en plus</span> : null}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <h3>Ce canevas</h3>
        {!scenes.length ? <div className="muted tiny">Aucun nœud vidéo à générer sur ce canevas.</div> : (
          <div className="caps-scroll nowheel opt-table">
            <table className="caps-table">
              <thead><tr><th>Scène</th><th>Modèle</th><th>Durée</th><th>Références</th><th>Coût estimé</th><th>État</th></tr></thead>
              <tbody>{scenes.map((s) => <tr key={s.n.id} className={cx(s.done && 'dim')}><td>{s.n.data.title}</td><td className="tiny">{s.m?.label || '—'}</td><td>{s.p.seconds} s</td><td className="tiny">{s.items.filter((i) => i.kind === 'image').length} img · {s.items.filter((i) => i.kind === 'video').length} vid · {s.items.filter((i) => i.kind === 'audio').length} aud</td><td>{s.cost != null ? `${fmtNum(saas ? s.costSaas ?? 0 : s.cost)} ${saas ? 'cr SaaS' : 'cr'}` : 'inconnu'}</td><td className="tiny">{s.done ? 'déjà générée' : s.n.data.status === 'error' ? 'échec' : 'à générer'}</td></tr>)}</tbody>
            </table>
          </div>
        )}
        {!saas && Object.keys(byProv).length > 0 && <div className="opt-sum">{Object.entries(byProv).map(([p, v]) => { const b = balanceOf(p); return <span key={p}>{provLabel(p)} : <b>{fmtNum(Math.round(v * 1000) / 1000)} cr</b> à dépenser{Number.isFinite(b) ? <> · solde après : <b className={cx(b - v < 0 && 'warn-t')}>{fmtNum(Math.round((b - v) * 100) / 100)} cr</b></> : null}</span>; })}</div>}
        <div className="opt-safe"><ShieldCheck size={15} /><div>Pas de double débit : une génération par nœud à la fois, identifiant de requête unique (un double clic ou une reprise réseau renvoie la même génération), clé d’idempotence Guagu (une commande perdue est retrouvée, jamais recréée), et chez GoodAPI (sans clé d’idempotence) contrôle du débit du jeton après une coupure avant de dire s’il faut relancer.</div></div>
        <div className="opt-note muted tiny"><AlertTriangle size={12} /> Les prix « à la seconde » marqués « déduit » ne sont pas écrits par Guagu : ils sont déduits du prix unitaire (moins de 1,5 cr). Le prix final fait foi chez le fournisseur.</div>
      </div>
    </Modal>
  );
}
