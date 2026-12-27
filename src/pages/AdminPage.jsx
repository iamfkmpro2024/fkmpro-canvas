// Platform admin dashboard: users/roles, workspaces, SaaS wallets/quotas and holds pending review.
import { useEffect, useState } from 'react';
import { Ban, Building2, Coins, RefreshCw, RotateCcw, ShieldCheck, Undo2, UserCheck, Users } from 'lucide-react';
import { API } from '../api.js';
import { useApp, toast, confirmDialog } from '../store.js';
import { isAdminUser, adminSetRole, adminBanUser, adminUnbanUser, adminRevokeUserSessions, roleLabel } from '../auth.js';
import { Modal, Spinner } from '../ui.jsx';
import { cx, fmtNum, fmtTime } from '../util.js';

const LEDGER_LABEL = { grant: 'Crédits offerts', reserve: 'Réservation', settle: 'Génération', release: 'Libération', text: 'Chat', refund: 'Remboursement', adjust: 'Ajustement', period_reset: 'Renouvellement' };

export default function AdminPage() {
  const auth = useApp('auth');
  const allowed = auth?.enabled && isAdminUser(auth.user);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [adjust, setAdjust] = useState(null);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);

  async function load() {
    if (!allowed) return;
    setLoading(true); setError('');
    try { setData(await API.adminOverview()); }
    catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, [allowed]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!auth?.enabled) return <div className="listing"><section className="card"><p className="muted">Administration disponible uniquement avec l’authentification activée.</p></section></div>;
  if (!allowed) return <div className="listing"><section className="card"><h2>Accès refusé</h2><p className="muted">Cette page est réservée aux administrateurs de la plateforme.</p><a className="btn ghost" href="#/">Retour</a></section></div>;
  if (!data && loading) return <div className="center pad40"><Spinner size={22} /></div>;
  if (error && !data) return <div className="listing"><section className="card"><h2>Erreur</h2><p className="auth-error">{error}</p><button type="button" className="btn primary" onClick={load}>Réessayer</button></section></div>;

  const totals = data?.totals || {};
  const users = data?.users || [];
  const workspaces = data?.workspaces || [];
  const holds = data?.holds || [];

  async function setRole(user, role) {
    setSaving(true);
    try { await adminSetRole(user.id, role); toast(`Rôle mis à jour pour ${user.email}`, 'success'); await load(); }
    catch (e) { toast(e.message, 'error'); } finally { setSaving(false); }
  }
  async function ban(user, on) {
    if (on && !(await confirmDialog({ title: 'Bannir cet utilisateur ?', message: `${user.email} ne pourra plus se connecter jusqu’au débannissement.`, confirmLabel: 'Bannir', danger: true }))) return;
    setSaving(true);
    try { if (on) await adminBanUser(user.id, { banReason: 'Banni par un administrateur' }); else await adminUnbanUser(user.id); toast(on ? 'Utilisateur banni' : 'Utilisateur débanni', 'success'); await load(); }
    catch (e) { toast(e.message, 'error'); } finally { setSaving(false); }
  }
  async function revoke(user) {
    if (!(await confirmDialog({ title: 'Déconnecter toutes les sessions ?', message: `${user.email} devra se reconnecter sur tous ses appareils.`, confirmLabel: 'Déconnecter' }))) return;
    setSaving(true);
    try { await adminRevokeUserSessions(user.id); toast('Sessions révoquées', 'success'); await load(); }
    catch (e) { toast(e.message, 'error'); } finally { setSaving(false); }
  }
  function openAdjust(w) {
    setAdjust(w);
    setForm({
      deltaCredits: '', setBalanceCredits: String(w.wallet.balanceCredits ?? ''), monthlyAllowanceCredits: String(w.wallet.monthlyAllowanceCredits ?? ''),
      dailyJobsLimit: String(w.wallet.limits?.dailyJobs ?? ''), monthlyJobsLimit: String(w.wallet.limits?.monthlyJobs ?? ''), maxConcurrentJobs: String(w.wallet.limits?.maxConcurrentJobs ?? ''),
      reason: 'Ajustement admin',
    });
  }
  async function saveAdjust(e) {
    e.preventDefault();
    if (!adjust || !form) return;
    setSaving(true);
    try {
      const body = { reason: form.reason || 'Ajustement admin' };
      if (form.deltaCredits !== '' && Number(form.deltaCredits)) body.deltaCredits = Number(form.deltaCredits);
      if (form.setBalanceCredits !== '' && Number(form.setBalanceCredits) !== Number(adjust.wallet.balanceCredits)) body.setBalanceCredits = Number(form.setBalanceCredits);
      if (form.monthlyAllowanceCredits !== '' && Number(form.monthlyAllowanceCredits) !== Number(adjust.wallet.monthlyAllowanceCredits)) body.monthlyAllowanceCredits = Number(form.monthlyAllowanceCredits);
      for (const k of ['dailyJobsLimit', 'monthlyJobsLimit', 'maxConcurrentJobs']) {
        if (form[k] !== '' && Number(form[k]) !== Number(adjust.wallet.limits?.[k === 'dailyJobsLimit' ? 'dailyJobs' : k === 'monthlyJobsLimit' ? 'monthlyJobs' : 'maxConcurrentJobs'])) body[k] = Number(form[k]);
      }
      await API.adminAdjustCredits(adjust.key, body);
      toast('Espace mis à jour', 'success'); setAdjust(null); setForm(null); await load();
    } catch (err) { toast(err.message, 'error'); } finally { setSaving(false); }
  }
  async function resolveHold(h, action) {
    const label = action === 'release' ? 'Rembourser / libérer la réservation' : 'Débiter le montant réservé';
    if (!(await confirmDialog({ title: 'Résoudre le hold ?', message: `${label} (${fmtNum(h.amountCredits)} crédits) pour le job ${h.jobId || h.id} ?`, confirmLabel: 'Valider' }))) return;
    setSaving(true);
    try {
      await API.adminResolveHold(h.id, { action, ...(action === 'settle' ? { actualCredits: h.amountCredits } : {}) });
      toast('Hold résolu', 'success'); await load();
    } catch (e) { toast(e.message, 'error'); } finally { setSaving(false); }
  }

  return (
    <div className="listing admin-page">
      <div className="listing-head">
        <div><h1>Administration</h1><p className="muted">Utilisateurs, espaces de travail, crédits SaaS et quotas. Les clés fournisseurs et la tarification se règlent dans <a href="#/settings">Paramètres</a>.</p></div>
        <button type="button" className="btn ghost" onClick={load} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />Actualiser</button>
      </div>

      <div className="admin-stats">
        <div className="card admin-stat"><Users size={18} /><span>Utilisateurs</span><b>{totals.users ?? '—'}</b></div>
        <div className="card admin-stat"><Building2 size={18} /><span>Espaces de travail</span><b>{totals.workspaces ?? '—'}</b></div>
        <div className="card admin-stat"><Coins size={18} /><span>Crédits disponibles</span><b>{fmtNum(totals.availableCredits || 0)}</b></div>
        <div className="card admin-stat"><Coins size={18} /><span>Crédits réservés</span><b>{fmtNum(totals.reservedCredits || 0)}</b></div>
        <div className="card admin-stat"><ShieldCheck size={18} /><span>Générations aujourd’hui</span><b>{totals.dailyJobs ?? 0}</b></div>
        <div className="card admin-stat"><ShieldCheck size={18} /><span>Générations ce mois</span><b>{totals.monthlyJobs ?? 0}</b></div>
      </div>

      {holds.length > 0 && (
        <section className="card">
          <div className="card-head"><div><h2>Réservations à vérifier</h2><p className="muted">Échecs ambigus après envoi : la réservation reste bloquée jusqu’à votre décision.</p></div></div>
          <div className="admin-table-wrap"><table className="admin-table">
            <thead><tr><th>Workspace</th><th>Job</th><th>Montant</th><th>Créé</th><th /></tr></thead>
            <tbody>{holds.map((h) => (
              <tr key={h.id}><td><code>{h.workspaceKey}</code></td><td className="tiny">{h.jobId || '—'}</td><td><b>{fmtNum(h.amountCredits)} cr</b></td><td className="tiny muted">{h.createdAt ? new Date(h.createdAt).toLocaleString('fr-FR') : ''}</td>
                <td className="row gap6 end"><button type="button" className="btn ghost small" disabled={saving} onClick={() => resolveHold(h, 'release')}><Undo2 size={14} />Libérer</button><button type="button" className="btn ghost small" disabled={saving} onClick={() => resolveHold(h, 'settle')}><UserCheck size={14} />Débiter</button></td></tr>
            ))}</tbody>
          </table></div>
        </section>
      )}

      <section className="card">
        <div className="card-head"><div><h2><Users size={18} /> Utilisateurs</h2><p className="muted">Rôles plateforme (admin = accès à cette page et aux réglages clés/stockage/tarification).</p></div></div>
        <div className="admin-table-wrap"><table className="admin-table">
          <thead><tr><th>Utilisateur</th><th>Rôle plateforme</th><th>Statut</th><th>Inscrit</th><th /></tr></thead>
          <tbody>{users.map((u) => (
            <tr key={u.id}>
              <td><b>{u.name || '—'}</b><div className="muted tiny">{u.email}</div></td>
              <td><select className="input small" value={String(u.role || 'user').split(',')[0]} disabled={saving} onChange={(e) => setRole(u, e.target.value)}><option value="user">Utilisateur</option><option value="admin">Admin</option></select></td>
              <td>{u.banned ? <span className="badge danger">Banni</span> : <span className="badge ok">Actif</span>}</td>
              <td className="tiny muted">{u.createdAt ? new Date(u.createdAt).toLocaleDateString('fr-FR') : '—'}</td>
              <td className="row gap6 end">
                <button type="button" className="btn ghost small" disabled={saving} onClick={() => revoke(u)} title="Révoquer toutes les sessions"><RotateCcw size={14} />Sessions</button>
                {u.banned ? <button type="button" className="btn ghost small" disabled={saving} onClick={() => ban(u, false)}><UserCheck size={14} />Débannir</button> : <button type="button" className="btn ghost small danger" disabled={saving} onClick={() => ban(u, true)}><Ban size={14} />Bannir</button>}
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      </section>

      <section className="card">
        <div className="card-head"><div><h2><Building2 size={18} /> Espaces de travail</h2><p className="muted">Chaque compte possède un espace personnel ; les espaces partagés sont les organisations invitées.</p></div></div>
        <div className="admin-table-wrap"><table className="admin-table">
          <thead><tr><th>Espace</th><th>Type</th><th>Membres</th><th>Disponible</th><th>Réservé</th><th>Allocation</th><th>Quotas (jour/mois/en cours)</th><th /></tr></thead>
          <tbody>{workspaces.map((w) => {
            const wal = w.wallet || {};
            const lim = wal.limits || {}; const use = wal.usage || {};
            return (
              <tr key={w.key}>
                <td><b>{w.name}</b><div className="muted tiny"><code>{w.key}</code></div></td>
                <td>{w.type === 'organization' ? 'Partagé' : 'Personnel'}</td>
                <td>{w.members?.length ? w.members.map((m) => m.email || m.name).join(', ') : '—'}</td>
                <td><b>{fmtNum(wal.availableCredits || 0)}</b></td>
                <td>{fmtNum(wal.reservedCredits || 0)}</td>
                <td>{fmtNum(wal.monthlyAllowanceCredits || 0)}</td>
                <td className="tiny">{use.dailyJobs ?? 0}/{lim.dailyJobs || '∞'} · {use.monthlyJobs ?? 0}/{lim.monthlyJobs || '∞'} · {use.activeJobs ?? 0}/{lim.maxConcurrentJobs ?? '—'}</td>
                <td className="row end"><button type="button" className="btn ghost small" onClick={() => openAdjust(w)}><Coins size={14} />Crédits / quotas</button></td>
              </tr>
            );
          })}</tbody>
        </table></div>
      </section>

      <Modal open={!!adjust} onClose={() => { if (!saving) { setAdjust(null); setForm(null); } }} title={`Crédits et quotas — ${adjust?.name || ''}`} subtitle={adjust?.key} width={640}>
        {form && adjust && (
          <form className="provider-modal" onSubmit={saveAdjust}>
            <div className="wallet-grid">
              <div><span className="muted tiny">Solde actuel</span><b>{fmtNum(adjust.wallet.balanceCredits)}</b></div>
              <div><span className="muted tiny">Réservé</span><b>{fmtNum(adjust.wallet.reservedCredits)}</b></div>
              <div><span className="muted tiny">Disponible</span><b>{fmtNum(adjust.wallet.availableCredits)}</b></div>
            </div>
            <div className="row gap12 wrap">
              <label className="field"><span>Ajouter / retirer des crédits</span><input className="input" type="number" step="0.01" value={form.deltaCredits} onChange={(e) => setForm({ ...form, deltaCredits: e.target.value })} placeholder="ex. 50 ou -10" /></label>
              <label className="field"><span>Fixer le solde total à</span><input className="input" type="number" step="0.01" min="0" value={form.setBalanceCredits} onChange={(e) => setForm({ ...form, setBalanceCredits: e.target.value })} /></label>
              <label className="field"><span>Allocation mensuelle</span><input className="input" type="number" step="0.01" min="0" value={form.monthlyAllowanceCredits} onChange={(e) => setForm({ ...form, monthlyAllowanceCredits: e.target.value })} /></label>
            </div>
            <div className="row gap12 wrap">
              <label className="field"><span>Quota générations / jour (0 = illimité)</span><input className="input" type="number" min="0" value={form.dailyJobsLimit} onChange={(e) => setForm({ ...form, dailyJobsLimit: e.target.value })} /></label>
              <label className="field"><span>Quota générations / mois (0 = illimité)</span><input className="input" type="number" min="0" value={form.monthlyJobsLimit} onChange={(e) => setForm({ ...form, monthlyJobsLimit: e.target.value })} /></label>
              <label className="field"><span>Générations simultanées max</span><input className="input" type="number" min="1" value={form.maxConcurrentJobs} onChange={(e) => setForm({ ...form, maxConcurrentJobs: e.target.value })} /></label>
            </div>
            <label className="field"><span>Motif (journal)</span><input className="input wide" maxLength={120} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
            {adjust.wallet.ledger?.length > 0 && <div className="wallet-ledger compact">{adjust.wallet.ledger.slice(0, 6).map((l) => <div key={l.id} className="ledger-row"><span className="grow">{LEDGER_LABEL[l.kind] || l.kind}</span><span className={cx('ledger-delta', l.deltaCredits > 0 ? 'pos' : l.deltaCredits < 0 ? 'neg' : '')}>{l.deltaCredits > 0 ? '+' : ''}{fmtNum(l.deltaCredits)}</span><small className="muted">{l.createdAt ? new Date(l.createdAt).toLocaleDateString('fr-FR') : ''}</small></div>)}</div>}
            <div className="dialog-actions"><div className="grow" /><button type="button" className="btn ghost" onClick={() => { setAdjust(null); setForm(null); }} disabled={saving}>Annuler</button><button type="submit" className="btn primary" disabled={saving}>{saving ? <Spinner size={15} /> : <Coins size={15} />}Enregistrer</button></div>
          </form>
        )}
      </Modal>
    </div>
  );
}
