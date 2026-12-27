import { useEffect, useRef, useState } from 'react';
import { Infinity as InfinityIcon, Mail, LockKeyhole, UserRound, ArrowRight, Sun, Moon, CheckCircle2 } from 'lucide-react';
import { Spinner } from '../ui.jsx';
import { useApp, setTheme } from '../store.js';
import { signInEmail, signUpEmail, requestPasswordReset, resetPassword, sendVerificationEmail } from '../auth.js';

const ERRORS = {
  INVALID_EMAIL_OR_PASSWORD: 'E-mail ou mot de passe incorrect.',
  USER_ALREADY_EXISTS: 'Un compte existe déjà avec cette adresse e-mail.',
  EMAIL_NOT_VERIFIED: 'Vérifiez votre adresse e-mail avant de vous connecter.',
  PASSWORD_TOO_SHORT: 'Le mot de passe doit contenir au moins 8 caractères.',
  PASSWORD_TOO_LONG: 'Mot de passe trop long (128 caractères maximum).',
  INVALID_TOKEN: 'Ce lien est invalide ou expiré. Demandez un nouveau lien.',
  TOO_MANY_REQUESTS: 'Trop de tentatives : réessayez dans un instant.',
};
const errText = (e) => ERRORS[e?.code] || e?.message || 'Une erreur est survenue.';

export default function AuthPage({ onAuthed }) {
  const theme = useApp('theme');
  const params = new URLSearchParams(location.search);
  const token = params.get('token') || '';
  const initialError = params.get('error') || '';
  const [mode, setMode] = useState(token ? 'reset' : 'login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError === 'INVALID_TOKEN' ? ERRORS.INVALID_TOKEN : '');
  const [notice, setNotice] = useState(params.get('verified') ? 'Votre adresse e-mail est vérifiée : vous pouvez vous connecter.' : '');
  const [resetToken, setResetToken] = useState(token);
  const firstRef = useRef(null);

  useEffect(() => { firstRef.current?.focus(); }, [mode]);
  const clearQuery = () => { if (location.search) history.replaceState(null, '', location.pathname + location.hash); };
  const go = (m) => { clearQuery(); setMode(m); setError(''); setNotice(''); setPassword(''); setConfirm(''); };

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    setError(''); setNotice('');
    if (mode === 'register') {
      if (!name.trim()) return setError('Indiquez votre nom.');
      if (password.length < 8) return setError(ERRORS.PASSWORD_TOO_SHORT);
      if (password !== confirm) return setError('Les deux mots de passe ne correspondent pas.');
    }
    if (mode === 'reset') {
      if (!resetToken) return setError('Lien de réinitialisation manquant.');
      if (password.length < 8) return setError(ERRORS.PASSWORD_TOO_SHORT);
      if (password !== confirm) return setError('Les deux mots de passe ne correspondent pas.');
    }
    setBusy(true);
    try {
      if (mode === 'login') {
        const r = await signInEmail(email.trim(), password);
        if (r?.user) { onAuthed?.(r.user); return; }
        setError('Connexion impossible.');
      } else if (mode === 'register') {
        const r = await signUpEmail(name.trim(), email.trim(), password);
        if (r?.token && r?.user) { onAuthed?.(r.user); return; }
        setNotice('Compte créé. Vérifiez votre boîte e-mail pour activer votre compte, puis connectez-vous.');
        setMode('login');
      } else if (mode === 'forgot') {
        await requestPasswordReset(email.trim());
        setNotice('Si un compte existe avec cette adresse, un e-mail de réinitialisation vient d’être envoyé.');
      } else if (mode === 'reset') {
        await resetPassword(resetToken, password);
        clearQuery();
        setResetToken('');
        setPassword(''); setConfirm('');
        setNotice('Mot de passe modifié. Vous pouvez maintenant vous connecter.');
        setMode('login');
      }
    } catch (err) {
      setError(errText(err));
      if (err?.code === 'EMAIL_NOT_VERIFIED') setMode('verify');
    } finally { setBusy(false); }
  }

  async function resend() {
    if (!email.trim()) { setError('Indiquez d’abord votre adresse e-mail.'); return; }
    setError(''); setNotice(''); setBusy(true);
    try {
      await sendVerificationEmail(email.trim());
      setNotice('Si ce compte est en attente de vérification, un nouvel e-mail vient d’être envoyé.');
    } catch (err) { setError(errText(err)); } finally { setBusy(false); }
  }

  const title = { login: 'Connexion', register: 'Créer un compte', forgot: 'Mot de passe oublié', reset: 'Nouveau mot de passe', verify: 'Vérifier votre e-mail' }[mode];
  const sub = {
    login: 'Retrouvez vos canevas et vos générations.',
    register: 'Quelques secondes suffisent pour commencer.',
    forgot: 'Recevez un lien sécurisé pour choisir un nouveau mot de passe.',
    reset: 'Choisissez un mot de passe d’au moins 8 caractères.',
    verify: 'Confirmez votre adresse e-mail pour activer votre compte.',
  }[mode];

  return (
    <div className="auth-page">
      <div className="auth-top">
        <div className="logo"><div className="logo-mark"><InfinityIcon size={20} strokeWidth={2.6} /></div><div className="logo-text"><b>Videowise</b><span>Canevas infini</span></div></div>
        <button type="button" className="icon-btn" aria-label="Thème" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button>
      </div>
      <form className="auth-card" onSubmit={submit}>
        <h1>{title}</h1>
        <p className="auth-sub">{sub}</p>
        {notice && <div className="auth-notice"><CheckCircle2 size={15} /><span>{notice}</span></div>}
        {error && <div className="auth-error">{error}</div>}
        {mode === 'register' && (
          <label className="auth-field"><span>Nom</span><div className="auth-input"><UserRound size={15} /><input ref={firstRef} type="text" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder="Votre nom" required /></div></label>
        )}
        {mode !== 'reset' && (
          <label className="auth-field"><span>Adresse e-mail</span><div className="auth-input"><Mail size={15} /><input ref={mode === 'register' ? undefined : firstRef} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="vous@exemple.com" required /></div></label>
        )}
        {mode !== 'forgot' && mode !== 'verify' && (
          <label className="auth-field"><span>{mode === 'reset' ? 'Nouveau mot de passe' : 'Mot de passe'}</span><div className="auth-input"><LockKeyhole size={15} /><input ref={mode === 'reset' ? firstRef : undefined} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} placeholder="••••••••" minLength={mode === 'login' ? undefined : 8} required /></div></label>
        )}
        {(mode === 'register' || mode === 'reset') && (
          <label className="auth-field"><span>Confirmer le mot de passe</span><div className="auth-input"><LockKeyhole size={15} /><input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" placeholder="••••••••" minLength={8} required /></div></label>
        )}
        {mode === 'verify' ? (
          <>
            <button type="button" className="btn primary auth-submit" onClick={resend} disabled={busy}>{busy ? <Spinner size={16} /> : <Mail size={16} />}Renvoyer l’e-mail de vérification</button>
            <div className="auth-links"><button type="button" onClick={() => go('login')}>Retour à la connexion</button></div>
          </>
        ) : (
          <button type="submit" className="btn primary auth-submit" disabled={busy}>{busy ? <Spinner size={16} /> : <ArrowRight size={16} />}{mode === 'login' ? 'Se connecter' : mode === 'register' ? 'Créer mon compte' : mode === 'forgot' ? 'Envoyer le lien' : 'Changer le mot de passe'}</button>
        )}
        {mode === 'login' && (
          <div className="auth-links">
            <button type="button" onClick={() => go('forgot')}>Mot de passe oublié ?</button>
            <span>Pas encore de compte ? <button type="button" className="link-strong" onClick={() => go('register')}>Créer un compte</button></span>
          </div>
        )}
        {mode === 'register' && <div className="auth-links"><span>Déjà inscrit ? <button type="button" className="link-strong" onClick={() => go('login')}>Se connecter</button></span></div>}
        {mode === 'forgot' && <div className="auth-links"><button type="button" onClick={() => go('login')}>Retour à la connexion</button></div>}
        {mode === 'reset' && <div className="auth-links"><button type="button" onClick={() => go('login')}>Retour à la connexion</button></div>}
      </form>
    </div>
  );
}
