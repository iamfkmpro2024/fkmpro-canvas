// Compact credit widgets: remaining balance of every active API that exposes a balance.
// Adaptive row: up to 5 pills fit inline; with more APIs (up to 20), the rest collapse into a "+N"
// chip whose hover/click popover lists every balance. Refreshed on mount, every 60 s while visible,
// when the tab gets focus, and right after a generation ends. Click a pill to refresh immediately.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { RefreshCw, Wallet } from 'lucide-react';
import { API } from '../api.js';
import { useApp, loadWallet } from '../store.js';
import { Popover } from '../ui.jsx';
import { cx, fmtNum, fmtMoney, fmtTime } from '../util.js';

const PROVIDERS = [
  { id: 'guagu', label: 'Guagu' },
  { id: 'goodapi', label: 'GoodAPI' },
];
const MAX_INLINE = 5;
const widgetItems = (data) => {
  if (Array.isArray(data?.providers)) {
    return data.providers.filter((p) => p && p.id).map((p) => ({
      id: p.id, label: p.label || PROVIDERS.find((x) => x.id === p.id)?.label || p.id, type: p.type || '',
      amount: p.amount != null && Number.isFinite(Number(p.amount)) ? Number(p.amount) : null,
      frozen: Number(p.frozen) || 0, unit: p.unit || '',
    }));
  }
  const enabled = data?.enabled || {};
  return PROVIDERS.filter((p) => (enabled[p.id] !== undefined ? enabled[p.id] : !!data?.[p.id])).map((p) => {
    const b = data?.[p.id];
    return { ...p, type: p.id, amount: b && Number.isFinite(Number(b.amount)) ? Number(b.amount) : null, frozen: Number(b?.frozen) || 0, unit: b?.unit || '' };
  });
};
const dotStyle = (id, type) => {
  if (id === 'guagu' || type === 'guagu') return { background: 'var(--amber)' };
  if (id === 'goodapi' || type === 'goodapi') return { background: 'var(--blue)' };
  if (type === 'zhiying') return { background: '#c59bff' };
  if (type === 'wivy') return { background: '#3ecf8e' };
  if (type === 'upup') return { background: '#ff9d6c' };
  let h = 0; for (const ch of String(id || type || '?')) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return { background: `hsl(${h} 55% 48%)` };
};

export default function CreditWidgets() {
  const auth = useApp('auth');
  const wallet = useApp('wallet');
  const saas = !!auth?.enabled;
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(false);
  const [inline, setInline] = useState(0);
  const busy = useRef(false);
  const alive = useRef(true);
  const wrapRef = useRef(null);
  const measureRef = useRef(null);
  const moreMeasureRef = useRef(null);
  const moreRef = useRef(null);
  const closeTimer = useRef(null);

  const load = useCallback(async (force = false) => {
    if (busy.current) return;
    busy.current = true;
    if (alive.current) setLoading(true);
    try {
      const d = await API.balances(force);
      if (alive.current) { setData(d); setError(false); }
    } catch {
      if (alive.current) setError(true);
    } finally {
      busy.current = false;
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    if (saas) {
      const tick = () => { if (document.visibilityState !== 'hidden') loadWallet(); };
      loadWallet();
      const timer = setInterval(tick, 60000);
      const onFocus = () => loadWallet();
      const onVisible = () => { if (document.visibilityState === 'visible') loadWallet(); };
      const onJobsFinished = () => loadWallet();
      window.addEventListener('focus', onFocus);
      window.addEventListener('videowise:jobs-finished', onJobsFinished);
      document.addEventListener('visibilitychange', onVisible);
      return () => {
        alive.current = false;
        clearInterval(timer);
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('videowise:jobs-finished', onJobsFinished);
        document.removeEventListener('visibilitychange', onVisible);
      };
    }
    load();
    const tick = () => { if (document.visibilityState !== 'hidden') load(); };
    const timer = setInterval(tick, 60000);
    const onFocus = () => load();
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    const onJobsFinished = () => load(true); // a generation just ended: the balance changed
    window.addEventListener('focus', onFocus);
    window.addEventListener('videowise:jobs-finished', onJobsFinished);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive.current = false;
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('videowise:jobs-finished', onJobsFinished);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load, saas]);

  const items = widgetItems(data || {});
  const sig = `${items.length}|${items.map((p) => `${p.id}:${p.label}:${p.amount}:${p.frozen}:${p.unit}`).join('~')}`;

  // Fit as many pills as the available header space allows (capped at MAX_INLINE), reserving room
  // for the "+N" overflow chip. Widths are measured from a hidden copy of the same pills.
  useLayoutEffect(() => {
    const root = wrapRef.current;
    if (!root || !items.length) { setInline(0); return undefined; }
    if (typeof ResizeObserver === 'undefined') { setInline(Math.min(items.length, MAX_INLINE)); return undefined; }
    const compute = () => {
      const avail = root.clientWidth;
      const pillEls = measureRef.current ? [...measureRef.current.querySelectorAll('[data-measure="pill"]')] : [];
      const widths = pillEls.map((el) => el.getBoundingClientRect().width);
      if (!widths.length) return;
      const gap = 6;
      const moreW = moreMeasureRef.current ? moreMeasureRef.current.getBoundingClientRect().width : 58;
      const n = items.length;
      const maxInline = Math.min(n, MAX_INLINE);
      if (n <= maxInline) {
        const total = widths.slice(0, n).reduce((a, b) => a + b, 0) + gap * Math.max(0, n - 1);
        if (total <= avail) { setInline(n); return; }
      }
      let best = 0;
      const limit = Math.min(n - 1, maxInline);
      for (let k = limit; k >= 1; k--) {
        const used = widths.slice(0, k).reduce((a, b) => a + b, 0) + gap * Math.max(0, k - 1) + gap + moreW;
        if (used <= avail) { best = k; break; }
      }
      setInline(best);
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(root);
    return () => ro.disconnect();
  }, [sig]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => clearTimeout(closeTimer.current), []);
  const hasMore = inline < items.length;
  useEffect(() => { if (open && !hasMore) setOpen(false); }, [open, hasMore]);

  const cancelClose = () => { if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; } };
  const openList = () => { cancelClose(); setOpen(true); };
  const scheduleClose = () => { cancelClose(); closeTimer.current = setTimeout(() => setOpen(false), 180); };

  if (saas) {
    const w = wallet?.enabled ? wallet : null;
    const tip = w ? `Crédits SaaS disponibles : ${fmtNum(w.availableCredits)} crédits (allocation mensuelle ${fmtNum(w.monthlyAllowanceCredits)}, réservé ${fmtNum(w.reservedCredits)}) — ${w.usage?.dailyJobs ?? 0}/${w.limits?.dailyJobs || '∞'} générations aujourd’hui` : 'Crédits SaaS — clique pour actualiser';
    return (
      <div className="credit-widgets" role="group" aria-label="Crédits SaaS">
        <div className="credit-inline">
          <button type="button" className="credit-widget saas" title={tip} aria-label={tip} onClick={() => loadWallet()}>
            <span className="cw-dot" aria-hidden="true" />
            <span className="cw-name">Crédits SaaS</span>
            <b>{w ? fmtNum(w.availableCredits) : '—'}</b>
          </button>
        </div>
      </div>
    );
  }
  if (!data || !items.length) return null;
  const shown = items.slice(0, inline);
  const pill = (p, measure = false) => {
    const usd = p.unit === '$' || /^usd$/i.test(String(p.unit || ''));
    const tip = p.amount == null
      ? `Solde ${p.label} indisponible${error ? ' (serveur ou fournisseur injoignable)' : ''} — clique pour réessayer`
      : `Solde ${p.label} : ${fmtNum(p.amount)} ${usd ? 'USD' : /^pts?$/i.test(String(p.unit || '')) ? 'points' : 'crédits'}${p.frozen ? ` (dont ${fmtNum(p.frozen)} ${usd ? 'USD' : ''} gelés)` : ''}${data.at ? ` · actualisé à ${fmtTime(data.at)}` : ''} — clique pour actualiser`;
    const inner = (
      <>
        <span className="cw-dot" aria-hidden="true" style={dotStyle(p.id, p.type)} />
        <span className="cw-name">{p.label}</span>
        <b>{p.amount == null ? '—' : fmtMoney(p.amount, p.unit || 'cr')}</b>
        {p.frozen > 0 && <span className="cw-frozen">gelé {fmtNum(p.frozen)}</span>}
      </>
    );
    if (measure) return <span key={p.id} className={cx('credit-widget', p.id)} data-measure="pill">{inner}</span>;
    return (
      <button key={p.id} type="button" className={cx('credit-widget', p.id, loading && 'loading', p.amount == null && 'unavailable')} onClick={() => load(true)} title={tip} aria-label={tip}>
        {inner}
        {loading && <RefreshCw size={11} className="spin" aria-hidden="true" />}
      </button>
    );
  };

  return (
    <div className="credit-widgets" ref={wrapRef} role="group" aria-label="Crédits restants">
      <div className="credit-measure" ref={measureRef} aria-hidden="true">
        {items.map((p) => pill(p, true))}
        <span className="credit-widget credit-more" ref={moreMeasureRef}><Wallet size={13} /><b>+{items.length}</b></span>
      </div>
      <div className="credit-inline">
        {shown.map((p) => pill(p))}
        {hasMore && (
          <button ref={moreRef} type="button" className={cx('credit-widget', 'credit-more', loading && 'loading', open && 'on')}
            aria-haspopup="dialog" aria-expanded={open}
            aria-label={`Voir les ${items.length} soldes d’API`} title={`Voir les ${items.length} soldes d’API — survole ou clique`}
            onMouseEnter={openList} onMouseLeave={scheduleClose} onFocus={openList} onBlur={scheduleClose}
            onClick={() => (open ? setOpen(false) : openList())}>
            <Wallet size={13} />
            <b>{inline === 0 ? `${items.length}` : `+${items.length - inline}`}</b>
            {loading && <RefreshCw size={11} className="spin" aria-hidden="true" />}
          </button>
        )}
      </div>
      <Popover open={open} onClose={() => setOpen(false)} anchor={moreRef} placement="bottom" className="credit-pop">
        <div className="cw-pop" onMouseEnter={openList} onMouseLeave={scheduleClose}>
          <div className="cw-pop-head">
            <span><Wallet size={14} /><b>Soldes des API</b><small>{items.length} API active{items.length > 1 ? 's' : ''}</small></span>
            <button type="button" className="icon-btn small" onClick={() => load(true)} disabled={loading} title="Actualiser tous les soldes" aria-label="Actualiser tous les soldes"><RefreshCw size={14} className={loading ? 'spin' : ''} /></button>
          </div>
          <div className="cw-pop-list nowheel">
            {items.map((p) => (
              <button key={p.id} type="button" className={cx('cw-pop-row', p.amount == null && 'unavailable')} onClick={() => load(true)} disabled={loading}
                title={p.amount == null ? 'Solde indisponible — clique pour réessayer' : 'Clique pour actualiser tous les soldes'}>
                <span className="cw-dot" aria-hidden="true" style={dotStyle(p.id, p.type)} />
                <span className="cw-pop-name">{p.label}</span>
                {p.frozen > 0 && <small>gelé {fmtNum(p.frozen)}</small>}
                <b className="cw-pop-val">{p.amount == null ? '—' : fmtMoney(p.amount, p.unit || 'cr')}</b>
              </button>
            ))}
          </div>
          <div className="cw-pop-foot">
            {error ? 'Fournisseur injoignable — clique Actualiser pour réessayer.' : data.at ? `Actualisé à ${fmtTime(data.at)} · chaque solde reste dans sa devise (cr, $, pts).` : 'Chaque solde reste dans sa devise (cr, $, pts).'}
          </div>
        </div>
      </Popover>
    </div>
  );
}
