import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, XCircle, ArrowRight } from 'lucide-react';
import { useApp } from '../store.js';
import { acceptInvitation } from '../auth.js';
import { Spinner } from '../ui.jsx';

export default function AcceptInvitationPage({ route }) {
  const auth = useApp('auth');
  const id = route?.query?.id || '';
  const [state, setState] = useState('working');
  const [message, setMessage] = useState('');
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    if (!id) { setState('error'); setMessage('Lien d’invitation incomplet.'); return; }
    (async () => {
      try {
        const r = await acceptInvitation(id);
        const orgName = r?.invitation?.organization?.name || r?.organization?.name || '';
        setState('done'); setMessage(orgName ? `Invitation acceptée : bienvenue dans « ${orgName} ».` : 'Invitation acceptée.');
        setTimeout(() => { location.hash = '#/settings'; location.reload(); }, 600);
      } catch (e) {
        setState('error'); setMessage(e?.message || 'Invitation invalide ou expirée.');
      }
    })();
  }, [id]);
  return (
    <div className="auth-page">
      <div className="auth-card">
        <h1>Invitation</h1>
        {state === 'working' && <p className="auth-sub row gap8"><Spinner size={16} />Validation de l’invitation…</p>}
        {state === 'done' && <div className="auth-notice"><CheckCircle2 size={16} /><span>{message}</span></div>}
        {state === 'error' && <div className="auth-error"><XCircle size={15} /> {message}</div>}
        <div className="auth-links"><a href="#/" className="btn primary auth-submit"><ArrowRight size={16} />Retour à Videowise</a></div>
      </div>
    </div>
  );
}
