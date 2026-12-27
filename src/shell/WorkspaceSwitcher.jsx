// Workspace switcher: personal workspace + shared organizations.
import { useEffect, useRef, useState } from 'react';
import { Building2, Check, ChevronDown, Plus, UserRound } from 'lucide-react';
import { useApp, promptDialog, toast } from '../store.js';
import { createOrganization, setActiveOrganization, roleLabel } from '../auth.js';
import { cx } from '../util.js';

const slugOf = (name) => {
  const base = String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'espace';
  return `${base}-${Math.random().toString(36).slice(2, 7)}`;
};

export default function WorkspaceSwitcher({ compact = false }) {
  const auth = useApp('auth');
  const workspace = useApp('workspace');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);
  if (!auth?.enabled || !workspace?.active) return null;
  const active = workspace.active;
  const list = workspace.workspaces || [];
  const reload = (hash = '#/') => { if (location.hash !== hash) location.hash = hash; location.reload(); };
  async function pick(o) {
    setOpen(false);
    if (!o || o.key === active.key || busy) return;
    setBusy(true);
    try {
      await setActiveOrganization(o.type === 'organization' ? o.id : null);
      reload('#/');
    } catch (e) { toast(e.message, 'error'); setBusy(false); }
  }
  async function create() {
    setOpen(false);
    const name = await promptDialog({ title: 'Créer un espace de travail', label: 'Nom de l’espace', placeholder: 'Mon studio, Équipe vidéo…', confirmLabel: 'Créer' });
    if (!name) return;
    setBusy(true);
    try { await createOrganization(String(name).trim().slice(0, 80), slugOf(name)); reload('#/settings'); }
    catch (e) { toast(e.message, 'error'); setBusy(false); }
  }
  return (
    <div className={cx('ws-switcher', compact && 'compact', open && 'open')} ref={boxRef}>
      <button type="button" className="ws-current" onClick={() => setOpen((o) => !o)} disabled={busy} title="Changer d’espace de travail" aria-expanded={open}>
        {active.type === 'organization' ? <Building2 size={15} /> : <UserRound size={15} />}
        <span className="ws-current-text"><b className="ellipsis">{active.name || (active.type === 'organization' ? 'Espace partagé' : 'Personnel')}</b>{!compact && <small>{roleLabel(active.role)}{active.isAdmin ? ' · Admin plateforme' : ''}</small>}</span>
        <ChevronDown size={14} className="ws-chev" />
      </button>
      {open && (
        <div className="ws-menu" role="menu">
          <div className="ws-menu-title">Espaces de travail</div>
          {list.map((o) => (
            <button key={o.key} type="button" role="menuitem" className={cx('ws-item', o.key === active.key && 'on')} onClick={() => pick(o)}>
              {o.type === 'organization' ? <Building2 size={15} /> : <UserRound size={15} />}
              <span className="grow ellipsis">{o.name || (o.type === 'organization' ? 'Espace partagé' : 'Personnel')}</span>
              {o.key === active.key ? <Check size={14} /> : <small>{o.type === 'organization' ? roleLabel(o.role) : ''}</small>}
            </button>
          ))}
          <div className="ws-sep" />
          <button type="button" role="menuitem" className="ws-item ws-create" onClick={create}><Plus size={15} /><span>Créer un espace de travail</span></button>
        </div>
      )}
    </div>
  );
}
