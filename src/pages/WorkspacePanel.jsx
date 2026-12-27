// Settings sections: workspace membership/invitations and SaaS wallet.
import { useEffect, useState } from 'react';
import { Building2, Coins, LogOut, Pencil, RefreshCw, Trash2, UserPlus, Users } from 'lucide-react';
import { useApp, loadWorkspace, loadWallet, toast, confirmDialog, promptDialog } from '../store.js';
import {
  createOrganization, inviteMember, cancelInvitation, listInvitations, listMembers,
  leaveOrganization, removeMember, roleLabel, updateMemberRole, updateOrganization,
} from '../auth.js';
import { Spinner } from '../ui.jsx';
import { cx, fmtNum, fmtTime } from '../util.js';

const slugOf = (name) => {
  const base = String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'espace';
  return `${base}-${Math.random().toString(36).slice(2, 7)}`;
};
const LEDGER_LABEL = {
  grant: 'Crédits offerts', reserve: 'Réservation', settle: 'Génération facturée', release: 'Réservation libérée',
  text: 'Chat / assistance', refund: 'Remboursement', adjust: 'Ajustement admin', period_reset: 'Renouvellement mensuel',
};

export function WorkspaceCard() {
  const auth = useApp('auth');
  const workspace = useApp('workspace');
  const [members, setMembers] = useState([]);
  const [invites, setInvites] = useState([]);
  const [loading, setLoading] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const [busy, setBusy] = useState(false);
  const active = workspace?.active;
  const orgId = active?.type === 'organization' ? active.id : null;
  const canManage = active?.type === 'organization' ? ['owner', 'admin'].includes(active.role) : false;
  const isOwner = active?.type === 'organization' && active.role === 'owner';

  async function refresh() {
    if (!orgId) { setMembers([]); setInvites([]); return; }
    setLoading(true);
    try {
      const [m, inv] = await Promise.all([listMembers(orgId).catch(() => []), canManage ? listInvitations(orgId).catch(() => []) : Promise.resolve([])]);
      setMembers(Array.isArray(m) ? m : (m?.members || []));
      setInvites(Array.isArray(inv) ? inv : (inv?.invitations || []));
    } finally { setLoading(false); }
  }
  useEffect(() => { refresh(); }, [orgId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!auth?.enabled || !active) return null;

  const reload = () => { location.hash = '#/settings'; location.reload(); };
  async function createWorkspace() {
    const name = await promptDialog({ title: 'Créer un espace de travail', placeholder: 'Mon studio, Équipe vidéo…', confirmLabel: 'Créer' });
    if (!name) return;
    setBusy(true);
    try { await createOrganization(String(name).trim().slice(0, 80), slugOf(name)); reload(); }
    catch (e) { toast(e.message, 'error'); setBusy(false); }
  }
  async function renameWorkspace() {
    const name = await promptDialog({ title: 'Renommer l’espace de travail', value: active.name || '', confirmLabel: 'Renommer' });
    if (!name || name === active.name) return;
    setBusy(true);
    try { await updateOrganization({ organizationId: orgId, data: { name: String(name).trim().slice(0, 80) } }); await loadWorkspace(); toast('Espace renommé', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  }
  async function leave() {
    if (!(await confirmDialog({ title: 'Quitter cet espace de travail ?', message: 'Vous n’aurez plus accès à ses canevas, fichiers et crédits. Un propriétaire ne peut pas quitter s’il est le seul propriétaire.', confirmLabel: 'Quitter', danger: true }))) return;
    setBusy(true);
    try { await leaveOrganization(orgId); reload(); }
    catch (e) { toast(e.message, 'error'); setBusy(false); }
  }
  async function invite(e) {
    e.preventDefault();
    const addr = email.trim();
    if (!addr) return;
    setBusy(true);
    try {
      await inviteMember({ email: addr, role, organizationId: orgId });
      setEmail(''); toast(`Invitation envoyée à ${addr}`, 'success'); await refresh();
    } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  }
  async function changeRole(memberId, nextRole) {
    setBusy(true);
    try { await updateMemberRole({ memberId, role: nextRole, organizationId: orgId }); toast('Rôle mis à jour', 'success'); await refresh(); await loadWorkspace(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  }
  async function remove(m) {
    if (!(await confirmDialog({ title: 'Retirer ce membre ?', message: `${m.user?.name || m.user?.email || m.user?.email || 'Ce membre'} n’aura plus accès à l’espace de travail.`, confirmLabel: 'Retirer', danger: true }))) return;
    setBusy(true);
    try { await removeMember({ memberId: m.id, organizationId: orgId }); toast('Membre retiré', 'success'); await refresh(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  }
  async function cancel(inviteId) {
    setBusy(true);
    try { await cancelInvitation(inviteId); toast('Invitation annulée', 'success'); await refresh(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  }

  return (
    <section className="card ws-card">
      <div className="card-head">
        <div>
          <h2><Building2 size={18} /> Espace de travail</h2>
          <p className="muted">
            {active.type === 'organization'
              ? <>Espace partagé « <b>{active.name}</b> » · votre rôle : {roleLabel(active.role)}.</>
              : <>Espace personnel : vos canevas, fichiers et réglages ne sont visibles que par vous. Créez un espace partagé pour travailler à plusieurs.</>}
          </p>
        </div>
        <div className="row gap8 wrap">
          {active.type === 'organization' && canManage && <button type="button" className="btn ghost small" onClick={renameWorkspace} disabled={busy}><Pencil size={14} />Renommer</button>}
          {active.type === 'organization' && <button type="button" className="btn ghost small" onClick={leave} disabled={busy}><LogOut size={14} />Quitter</button>}
          {active.type === 'personal' && <button type="button" className="btn primary small" onClick={createWorkspace} disabled={busy}><Building2 size={14} />Créer un espace partagé</button>}
        </div>
      </div>
      {active.type === 'organization' && (
        <>
          {canManage && (
            <form className="ws-invite" onSubmit={invite}>
              <label className="field grow"><span>Inviter un membre par e-mail</span><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="collegue@exemple.com" required /></label>
              <label className="field"><span>Rôle</span><select className="input" value={role} onChange={(e) => setRole(e.target.value)}><option value="member">Membre</option><option value="admin">Admin</option></select></label>
              <button type="submit" className="btn primary" disabled={busy || !email.trim()}><UserPlus size={15} />Inviter</button>
            </form>
          )}
          <div className="ws-list-head"><Users size={14} /><b>Membres</b><span className="muted tiny">{members.length}</span>{loading && <Spinner size={14} />}</div>
          <div className="ws-members">
            {members.map((m) => {
              const u = m.user || {}; const name = u.name || m.name || u.email || m.email || m.userId;
              const mail = u.email || m.email || '';
              const mRole = m.role || 'member';
              const editable = isOwner || (canManage && !String(mRole).includes('owner'));
              return (
                <div key={m.id} className="ws-member">
                  <div className="grow"><b className="ellipsis">{name}</b><small className="muted">{mail}</small></div>
                  {editable ? (
                    <select className="input small" value={String(mRole).split(',')[0]} onChange={(e) => changeRole(m.id, e.target.value)} disabled={busy}>
                      <option value="member">Membre</option><option value="admin">Admin</option>{isOwner && <option value="owner">Propriétaire</option>}
                    </select>
                  ) : <span className="ws-role">{roleLabel(mRole)}</span>}
                  {canManage && String(mRole).split(',').map((s) => s.trim()).every((r) => r !== 'owner') && <button type="button" className="icon-btn small danger" onClick={() => remove(m)} disabled={busy} aria-label="Retirer le membre" data-tip="Retirer"><Trash2 size={14} /></button>}
                </div>
              );
            })}
          </div>
          {invites.length > 0 && (
            <>
              <div className="ws-list-head"><b>Invitations en attente</b><span className="muted tiny">{invites.length}</span></div>
              <div className="ws-members">
                {invites.filter((i) => i.status === 'pending' || !i.status).map((i) => (
                  <div key={i.id} className="ws-member">
                    <div className="grow"><b className="ellipsis">{i.email}</b><small className="muted">{roleLabel(i.role)} · expire {i.expiresAt ? fmtTime(new Date(i.expiresAt).getTime()) : 'dans 7 jours'}</small></div>
                    {canManage && <button type="button" className="btn ghost small" onClick={() => cancel(i.id)} disabled={busy}>Annuler</button>}
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

export function WalletCard() {
  const auth = useApp('auth');
  const wallet = useApp('wallet');
  const [loading, setLoading] = useState(false);
  const refresh = async () => { setLoading(true); try { await loadWallet(); } finally { setLoading(false); } };
  useEffect(() => { if (auth?.enabled && !wallet?.enabled) loadWallet(); }, [auth?.enabled]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!auth?.enabled) return null;
  if (!wallet?.enabled) return <section className="card"><div className="center pad12"><Spinner size={18} /></div></section>;
  const ledger = wallet.ledger || [];
  return (
    <section className="card wallet-card">
      <div className="card-head">
        <div><h2><Coins size={18} /> Crédits SaaS</h2><p className="muted">Les générations et les appels de chat sont débités de cette réserve, partagée avec les membres de l’espace de travail.</p></div>
        <button type="button" className="btn ghost small" onClick={refresh} disabled={loading}><RefreshCw size={14} className={loading ? 'spin' : ''} />Actualiser</button>
      </div>
      <div className="wallet-grid">
        <div className="wallet-main"><span className="muted tiny">Disponible</span><b>{fmtNum(wallet.availableCredits)} <small>crédits</small></b></div>
        <div><span className="muted tiny">Total</span><b>{fmtNum(wallet.balanceCredits)}</b></div>
        <div><span className="muted tiny">Réservé</span><b>{fmtNum(wallet.reservedCredits)}</b></div>
        <div><span className="muted tiny">Allocation mensuelle</span><b>{fmtNum(wallet.monthlyAllowanceCredits)}</b></div>
        <div><span className="muted tiny">Renouvellement</span><b>{wallet.nextReset ? new Date(wallet.nextReset).toLocaleDateString('fr-FR') : '—'}</b></div>
      </div>
      <div className="wallet-quotas">
        <span className={cx(wallet.limits.dailyJobs > 0 && wallet.usage.dailyJobs >= wallet.limits.dailyJobs && 'warn-t')}>Aujourd’hui : <b>{wallet.usage.dailyJobs}</b> / {wallet.limits.dailyJobs > 0 ? wallet.limits.dailyJobs : '∞'} générations</span>
        <span className={cx(wallet.limits.monthlyJobs > 0 && wallet.usage.monthlyJobs >= wallet.limits.monthlyJobs && 'warn-t')}>Ce mois : <b>{wallet.usage.monthlyJobs}</b> / {wallet.limits.monthlyJobs > 0 ? wallet.limits.monthlyJobs : '∞'}</span>
        <span>En cours : <b>{wallet.usage.activeJobs}</b> / {wallet.limits.maxConcurrentJobs}</span>
      </div>
      {ledger.length > 0 && (
        <div className="wallet-ledger">
          <div className="ws-list-head"><b>Derniers mouvements</b></div>
          {ledger.slice(0, 12).map((l) => (
            <div key={l.id} className="ledger-row">
              <span className="grow">{LEDGER_LABEL[l.kind] || l.kind}{l.metadata?.reason && l.kind === 'adjust' ? ` · ${l.metadata.reason}` : ''}</span>
              <span className={cx('ledger-delta', l.deltaCredits > 0 ? 'pos' : l.deltaCredits < 0 ? 'neg' : '')}>{l.deltaCredits > 0 ? '+' : ''}{fmtNum(l.deltaCredits)}</span>
              <small className="muted">{l.createdAt ? new Date(l.createdAt).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''}</small>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export default function WorkspacePanel() {
  return <><WorkspaceCard /><WalletCard /></>;
}
