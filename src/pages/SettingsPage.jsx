import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, XCircle, FolderOpen, RefreshCw, KeyRound, PlugZap, HardDrive, ShieldCheck, Bot, Zap, ListChecks, Plus, Trash2, ChevronRight, Coins } from 'lucide-react';
import { API } from '../api.js';
import { useApp, loadCatalog, loadSettings, toast, setState, setDirtyPage, confirmDialog } from '../store.js';
import { ModelPicker } from '../pickers.jsx';
import { Modal, Spinner } from '../ui.jsx';
import { cx, fmtBytes, fmtNum, fmtMoney, uid } from '../util.js';
import WorkspacePanel from './WorkspacePanel.jsx';

// How the agent works (autonomous with a budget per request, or step by step), as the settings say.
const agentModeOf = (s) => ({ mode: s?.agent?.mode === 'guided' ? 'guided' : 'auto', budget: s?.agent?.budget ?? 5, autoMaxSteps: s?.agent?.autoMaxSteps || 150 });
const API_TYPES = ['goodapi', 'guagu', 'zhiying', 'wivy', 'upup'];
const TYPE_LABEL = { goodapi: 'Compatible GoodAPI', guagu: 'Guagu Studio', zhiying: 'Zhiying AI (Canvas)', wivy: 'Wivy AI', upup: 'UpUp (up8.me)', demo: 'Démo' };
const TYPE_DESC = {
  goodapi: 'Passerelle compatible OpenAI : images, texte et vidéo. Une clé par usage (3 clés).',
  guagu: 'Guagu Studio : images GPT Image 2.5, vidéos Seedance / Wan 4. Une seule clé.',
  zhiying: 'Zhiying AI : images et vidéos (GPT Image, Nano Banana, Seedance, Kling, HappyWan, Muse…). Une seule clé API, solde en points.',
  wivy: 'Wivy AI : vidéos (Muse Video 2, Seedance, Kling, Veo…) et audios (Eleven v4/v3, Eleven Music, Text to Sound, doublage, voix) par mode publié, devis maximum à confirmer avant chaque envoi. Clé serveur WIVY_API_KEY, solde en USD.',
  upup: 'UpUp / up8.me : images, vidéos et texte via l’Open API v1 (api.up8.me). Une seule clé upwow_sk_…, solde en points, tâches asynchrones.',
};
const BASE_HINT = { guagu: 'https://chen.guagu.cc', wivy: 'https://wivy.ai', goodapi: 'https://api.exemple.com', zhiying: 'https://zhiyingai.org', upup: 'https://api.up8.me/v1' };
const KEY_LABELS = { image: 'Clé images', text: 'Clé texte', video: 'Clé vidéo' };
const blankKey = () => ({ file: '', key: '' });
const blankApi = (type = 'goodapi') => ({ id: '', type, label: '', enabled: true, baseUrl: '', keys: { image: blankKey(), text: blankKey(), video: blankKey() }, key: blankKey() });
const isSingleKeyType = (t) => t === 'guagu' || t === 'zhiying' || t === 'wivy' || t === 'upup';

function SecretRow({ label, info, value, onChange, placeholder }) {
  return (
    <div className="key-row">
      <div className="key-label"><KeyRound size={14} />{label}{info?.found ? <span className="ok"><CheckCircle2 size={13} />{info.preview}</span> : <span className="ko"><XCircle size={13} />non renseignée</span>}</div>
      <input className="input" value={value.file} onChange={(e) => onChange({ ...value, file: e.target.value })} placeholder="Chemin d’un fichier .txt (première ligne = la valeur)" spellCheck={false} />
      <input className="input" type="password" value={value.key} onChange={(e) => onChange({ ...value, key: e.target.value })} placeholder={info?.inline ? 'Valeur enregistrée (laisser vide pour la garder)' : placeholder} autoComplete="off" />
    </div>
  );
}

function KeyRow({ label, info, value, onChange, keyPlaceholder = 'ou colle la clé directement (sk-…)' }) {
  return (
    <div className="key-row">
      <div className="key-label"><KeyRound size={14} />{label}{info?.found ? <span className="ok"><CheckCircle2 size={13} />{info.preview}</span> : info ? <span className="ko"><XCircle size={13} />clé introuvable</span> : null}</div>
      <input className="input" value={value.file} onChange={(e) => onChange({ ...value, file: e.target.value })} placeholder="Chemin du fichier .txt contenant la clé" spellCheck={false} />
      <input className="input" type="password" value={value.key} onChange={(e) => onChange({ ...value, key: e.target.value })} placeholder={info?.inline ? 'Clé collée enregistrée (laisser vide pour la garder)' : keyPlaceholder} autoComplete="off" />
    </div>
  );
}

function keysFound(type, info) {
  if (isSingleKeyType(type)) return info?.key?.found ? 1 : 0;
  return Object.values(info?.keys || {}).filter((k) => k?.found).length;
}

export default function SettingsPage({ route }) {
  const settings = useApp('settings');
  const catalog = useApp('catalog');
  const auth = useApp('auth');
  const platformAdmin = settings ? settings.access?.platform !== false : false;
  const saasMode = !!settings?.access?.workspaceKey && settings.access.workspaceKey !== 'local';
  const canWriteWorkspace = settings?.access?.workspaceWrite !== false;
  const [form, setForm] = useState(null);
  const storageRef = useRef(null);
  const savedRef = useRef(null); // form as saved, kept from the first change until the next save
  const agentInit = useRef(null); // agent mode / budget / steps as loaded (see below)
  const [tests, setTests] = useState({});
  const [stats, setStats] = useState(null);
  const [saving, setSaving] = useState(false);
  const [agentModels, setAgentModels] = useState([]);
  const [modal, setModal] = useState(null); // { kind: 'provider', id } | { kind: 'demo' } | { kind: 'new' }
  const [newApi, setNewApi] = useState(blankApi());
  const [balances, setBalances] = useState(null);
  const loadBalances = (force = false) => { API.balances(force).then(setBalances).catch(() => {}); };
  useEffect(() => { API.agentInfo().then((i) => setAgentModels(i.models || [])).catch(() => {}); }, []);
  useEffect(() => { if (modal?.kind === 'new') setNewApi(blankApi()); }, [modal]);

  useEffect(() => { loadSettings(); API.stats().then(setStats).catch(() => {}); }, []);
  useEffect(() => { if (platformAdmin) loadBalances(true); }, [platformAdmin]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!settings || form) return;
    const g = settings.providers?.goodapi || {}; const gu = settings.providers?.guagu || {};
    setForm({
      goodEnabled: g.enabled !== false, goodBase: g.baseUrl || '',
      keys: { image: { file: g.keys?.image?.file || '', key: '' }, text: { file: g.keys?.text?.file || '', key: '' }, video: { file: g.keys?.video?.file || '', key: '' } },
      guaguEnabled: gu.enabled !== false, guaguBase: gu.baseUrl || '', guaguKey: { file: gu.key?.file || '', key: '' },
      demoEnabled: settings.providers?.demo?.enabled !== false,
      customApis: (settings.customProviders || []).map((cp) => ({
        id: cp.id, type: cp.type === 'guagu' || cp.type === 'zhiying' || cp.type === 'wivy' || cp.type === 'upup' ? cp.type : 'goodapi', label: cp.label || '', enabled: !!cp.enabled, baseUrl: cp.baseUrl || '',
        ...(cp.type !== 'goodapi'
          ? { key: { file: cp.key?.file || '', key: '' } }
          : { keys: { image: { file: cp.keys?.image?.file || '', key: '' }, text: { file: cp.keys?.text?.file || '', key: '' }, video: { file: cp.keys?.video?.file || '', key: '' } } }),
      })),
      agent: { modelId: settings.agent?.modelId || 'goodapi:gpt-5.6-terra', roots: (settings.agent?.roots || []).join('\n'), ...agentModeOf(settings), confirmGenerations: settings.agent?.confirmGenerations !== false, maxSteps: settings.agent?.maxSteps || 16, userName: settings.agent?.userName || '', about: settings.agent?.about || '' },
      place: settings.place || '',
      storage: (() => { const st = settings.storage || {}; return { enabled: !!st.enabled, endpoint: st.endpoint || '', region: st.region || 'auto', bucket: st.bucket || '', pathStyle: st.pathStyle !== false, prefix: st.prefix || 'fkm-refs/', expiresMinutes: st.expiresMinutes || 360, deleteAfter: st.deleteAfter !== false, accessKeyId: { file: st.accessKeyId?.file || '', key: '' }, secretAccessKey: { file: st.secretAccessKey?.file || '', key: '' } }; })(),
      defaults: { ...(settings.defaults || {}) }, confirmAbove: settings.confirmAbove ?? 1, concurrency: { ...(settings.concurrency || {}) },
      saas: { ...(settings.saas || {}), creditsPerUnit: { ...(settings.saas?.creditsPerUnit || {}) } },
    });
    agentInit.current = agentModeOf(settings);
  }, [settings, form]);
  // Mode and budget may also change from the agent panel: followed here unless edited on this page (and only
  // sent on save when edited here, so an open page never puts back an old value).
  useEffect(() => {
    const now = settings && agentModeOf(settings); const ai = agentInit.current;
    if (!form || !now || !ai || (now.mode === ai.mode && now.budget === ai.budget && now.autoMaxSteps === ai.autoMaxSteps)) return;
    setForm((f) => ({ ...f, agent: { ...f.agent, ...(f.agent.mode === ai.mode ? { mode: now.mode } : {}), ...(String(f.agent.budget) === String(ai.budget) ? { budget: now.budget } : {}), ...(String(f.agent.autoMaxSteps) === String(ai.autoMaxSteps) ? { autoMaxSteps: now.autoMaxSteps } : {}) } }));
    agentInit.current = now;
  }, [settings]); // eslint-disable-line react-hooks/exhaustive-deps

  const unsavedNow = !!form && savedRef.current !== null && savedRef.current !== JSON.stringify(form);
  useEffect(() => { setDirtyPage(unsavedNow ? 'Paramètres' : null); }, [unsavedNow]);
  useEffect(() => () => setDirtyPage(null), []);
  const formReady = !!form;
  useEffect(() => {
    if (route?.query?.focus !== 'storage' || !formReady) return undefined;
    const timer = setTimeout(() => {
      const el = storageRef.current;
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('focus-flash');
      setTimeout(() => el.classList.remove('focus-flash'), 2600);
    }, 150);
    return () => clearTimeout(timer);
  }, [route?.query?.focus, formReady]);

  if (!form) return <div className="center pad40"><Spinner size={22} /></div>;
  const set = (p) => { savedRef.current ??= JSON.stringify(form); setForm((f) => ({ ...f, ...p })); };
  const editApi = (id, fn) => { savedRef.current ??= JSON.stringify(form); setForm((f) => ({ ...f, customApis: f.customApis.map((a) => (a.id === id ? fn(a) : a)) })); };
  const unsaved = savedRef.current !== null && savedRef.current !== JSON.stringify(form);
  const mustSave = () => { if (!unsaved) return false; toast('Enregistre d’abord tes modifications : le test utilise les paramètres enregistrés.', 'info', 5000); return true; };
  const keyPatch = (v) => ({ file: v.file, ...(v.key ? { key: v.key } : {}) });
  const clearKeyInputs = (f) => ({
    ...f,
    keys: { image: { ...f.keys.image, key: '' }, text: { ...f.keys.text, key: '' }, video: { ...f.keys.video, key: '' } },
    guaguKey: { ...f.guaguKey, key: '' },
    storage: { ...f.storage, accessKeyId: { ...f.storage.accessKeyId, key: '' }, secretAccessKey: { ...f.storage.secretAccessKey, key: '' } },
    customApis: (f.customApis || []).map((a) => (a.type !== 'goodapi'
      ? { ...a, key: { ...a.key, key: '' } }
      : { ...a, keys: { image: { ...a.keys.image, key: '' }, text: { ...a.keys.text, key: '' }, video: { ...a.keys.video, key: '' } } })),
  });

  async function save(f = form, { close = false } = {}) {
    setSaving(true);
    try {
      const payload = {
        agent: {
          modelId: f.agent.modelId, roots: saasMode ? [] : f.agent.roots.split(/\r?\n/).map((x) => x.trim()).filter(Boolean), confirmGenerations: f.agent.confirmGenerations, maxSteps: Number(f.agent.maxSteps) || 16, userName: f.agent.userName, about: f.agent.about,
          ...(f.agent.mode !== agentInit.current?.mode ? { mode: f.agent.mode } : {}),
          ...(String(f.agent.budget).trim() !== '' && Number.isFinite(Number(String(f.agent.budget).replace(',', '.'))) && String(f.agent.budget) !== String(agentInit.current?.budget) ? { budget: Number(String(f.agent.budget).replace(',', '.')) } : {}),
          ...(String(f.agent.autoMaxSteps) !== String(agentInit.current?.autoMaxSteps) ? { autoMaxSteps: Number(f.agent.autoMaxSteps) || 150 } : {}),
        },
        place: f.place,
        defaults: f.defaults, confirmAbove: Number(f.confirmAbove),
      };
      if (platformAdmin) {
        payload.providers = {
          goodapi: { enabled: f.goodEnabled, baseUrl: f.goodBase, keys: { image: keyPatch(f.keys.image), text: keyPatch(f.keys.text), video: keyPatch(f.keys.video) } },
          guagu: { enabled: f.guaguEnabled, baseUrl: f.guaguBase, key: keyPatch(f.guaguKey) },
          demo: { enabled: f.demoEnabled },
        };
        payload.customProviders = (f.customApis || []).map((a) => ({
          id: a.id, type: a.type, label: a.label, enabled: !!a.enabled, baseUrl: a.baseUrl,
          ...(a.type !== 'goodapi' ? { key: keyPatch(a.key) } : { keys: { image: keyPatch(a.keys.image), text: keyPatch(a.keys.text), video: keyPatch(a.keys.video) } }),
        }));
        payload.storage = { ...f.storage, expiresMinutes: Number(f.storage.expiresMinutes), accessKeyId: keyPatch(f.storage.accessKeyId), secretAccessKey: keyPatch(f.storage.secretAccessKey) };
        payload.concurrency = f.concurrency;
        if (f.saas) payload.saas = f.saas;
      }
      const next = await API.saveSettings(payload);
      setState({ settings: next });
      setForm((cur) => clearKeyInputs(cur));
      savedRef.current = null;
      toast('Paramètres enregistrés', 'success');
      loadCatalog(true);
      if (platformAdmin) loadBalances(true);
      if (close) setModal(null);
      return true;
    } catch (e) { toast(e.message, 'error'); return false; } finally { setSaving(false); }
  }
  async function addApi() {
    if (!newApi.label.trim()) { toast('Donne un nom à cette API.', 'info'); return; }
    if (!newApi.baseUrl.trim()) { toast('Indique l’adresse de l’API (https://…).', 'info'); return; }
    const entry = { id: uid('api'), type: newApi.type, label: newApi.label.trim(), enabled: !!newApi.enabled, baseUrl: newApi.baseUrl.trim(), ...(newApi.type !== 'goodapi' ? { key: newApi.key } : { keys: newApi.keys }) };
    const prev = form;
    const next = { ...form, customApis: [...form.customApis, entry] };
    setForm(next);
    const ok = await save(next, { close: true });
    if (ok) { toast(`API « ${entry.label} » ajoutée.`, 'success'); setNewApi(blankApi()); }
    else setForm(prev);
  }
  async function removeApi(id) {
    const a = form.customApis.find((x) => x.id === id);
    if (!a) return;
    if (!(await confirmDialog({ title: `Supprimer l’API « ${a.label || 'API'} » ?`, message: 'Ses clés seront effacées des Paramètres et ses modèles ne seront plus proposés. Les nœuds existants du canevas sont conservés.', confirmLabel: 'Supprimer', danger: true }))) return;
    const prev = form;
    const next = { ...form, customApis: form.customApis.filter((x) => x.id !== id) };
    setForm(next);
    if (!(await save(next, { close: true }))) setForm(prev);
  }
  async function testStorage() {
    if (mustSave()) return;
    setTests((t) => ({ ...t, storage: { loading: true } }));
    try { const r = await API.testStorage(); setTests((t) => ({ ...t, storage: r })); } catch (e) { setTests((t) => ({ ...t, storage: { ok: false, message: e.message } })); }
  }
  async function test(name) {
    if (mustSave()) return;
    setTests((t) => ({ ...t, [name]: { loading: true } }));
    try { const r = await API.testProvider(name); setTests((t) => ({ ...t, [name]: r })); } catch (e) { setTests((t) => ({ ...t, [name]: { ok: false, message: e.message } })); }
    loadCatalog(true);
    loadBalances(true);
  }
  const TestResult = ({ name }) => { const t = tests[name]; if (!t) return null; if (t.loading) return <span className="muted row gap6"><Spinner size={14} />Test en cours…</span>; return <span className={cx('test-result', t.ok ? 'ok' : 'ko')}>{t.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}{t.message}</span>; };
  const p = settings.providers || {};
  const cpInfo = Object.fromEntries((settings.customProviders || []).map((x) => [x.id, x]));
  const balOf = (id) => {
    const list = balances?.providers;
    if (Array.isArray(list)) return list.find((x) => x.id === id) || null;
    if (id === 'guagu' && balances?.guagu) return { ...balances.guagu, label: 'Guagu' };
    if (id === 'goodapi' && balances?.goodapi) return { ...balances.goodapi, label: 'GoodAPI' };
    return null;
  };
  const cards = [
    { id: 'goodapi', kind: 'builtin', type: 'goodapi', label: 'GoodAPI', desc: 'Passerelle compatible OpenAI : images (GPT Image, Nano Banana, Seedream…), texte (GPT‑5.6/6), vidéo (Seedance, Veo). Une clé par usage.', enabled: form.goodEnabled, baseUrl: form.goodBase, keyFound: Object.values(p.goodapi?.keys || {}).filter((k) => k.found).length, keyTotal: 3 },
    { id: 'guagu', kind: 'builtin', type: 'guagu', label: 'Guagu', desc: 'GPT Image 2.5 et les variantes Seedance 2.5 / Wan 4 de Guagu Studio. Commandes idempotentes : jamais de double débit en cas de coupure.', enabled: form.guaguEnabled, baseUrl: form.guaguBase, keyFound: p.guagu?.key?.found ? 1 : 0, keyTotal: 1 },
    ...(form.customApis || []).map((a) => ({
      id: a.id, kind: 'custom', type: a.type, label: a.label || TYPE_LABEL[a.type], desc: TYPE_DESC[a.type], enabled: a.enabled, baseUrl: a.baseUrl,
      keyFound: keysFound(a.type, cpInfo[a.id]), keyTotal: a.type === 'goodapi' ? 3 : 1,
    })),
    { id: 'demo', kind: 'demo', type: 'demo', label: 'Démo', desc: 'Modèles gratuits et hors ligne (images de test, mire vidéo, texte fictif) pour essayer le canevas sans dépenser de crédits.', enabled: form.demoEnabled },
  ];
  const iconFor = (card) => {
    const letters = String(card.label || '?').replace(/[^A-Za-zÀ-ÿ0-9]/g, '').slice(0, 2).toUpperCase() || '?';
    let h = 0; for (const ch of String(card.id)) h = (h * 31 + ch.charCodeAt(0)) % 360;
    return <span className="api-ico" style={{ background: `hsl(${h} 46% 33%)` }}>{letters}</span>;
  };
  // The API being configured in the provider modal (built-in or custom).
  const active = (() => {
    if (modal?.kind !== 'provider') return null;
    if (modal.id === 'goodapi') return {
      id: 'goodapi', type: 'goodapi', custom: false, title: 'GoodAPI', subtitle: TYPE_DESC.goodapi, enabled: form.goodEnabled, baseUrl: form.goodBase,
      keys: form.keys, info: p.goodapi.keys, testName: 'goodapi', canDelete: false,
      setEnabled: (v) => set({ goodEnabled: v }), setBase: (v) => set({ goodBase: v }), setKey: (k, v) => set({ keys: { ...form.keys, [k]: v } }),
    };
    if (modal.id === 'guagu') return {
      id: 'guagu', type: 'guagu', custom: false, title: 'Guagu', subtitle: TYPE_DESC.guagu, enabled: form.guaguEnabled, baseUrl: form.guaguBase,
      key: form.guaguKey, info: p.guagu.key, testName: 'guagu', canDelete: false,
      setEnabled: (v) => set({ guaguEnabled: v }), setBase: (v) => set({ guaguBase: v }), setKey: (_k, v) => set({ guaguKey: v }),
    };
    const a = form.customApis.find((x) => x.id === modal.id);
    if (!a) return null;
    const info = cpInfo[a.id];
    return {
      id: a.id, type: a.type, custom: true, title: a.label || 'API', subtitle: TYPE_DESC[a.type], enabled: a.enabled, label: a.label, baseUrl: a.baseUrl,
      keys: a.type === 'goodapi' ? a.keys : undefined, key: a.type !== 'goodapi' ? a.key : undefined,
      info: a.type !== 'goodapi' ? info?.key : info?.keys, testName: a.id, canDelete: true,
      setEnabled: (v) => editApi(a.id, (x) => ({ ...x, enabled: v })),
      setLabel: (v) => editApi(a.id, (x) => ({ ...x, label: v })),
      setBase: (v) => editApi(a.id, (x) => ({ ...x, baseUrl: v })),
      setType: (t) => editApi(a.id, (x) => ({
        ...x, type: t,
        key: x.key || { ...(x.keys?.image || { file: '', key: '' }) },
        keys: x.keys && Object.keys(x.keys).length ? x.keys : { image: { ...(x.key || { file: '', key: '' }) }, text: { file: '', key: '' }, video: { file: '', key: '' } },
      })),
      setKey: (k, v) => (a.type !== 'goodapi' ? editApi(a.id, (x) => ({ ...x, key: v })) : editApi(a.id, (x) => ({ ...x, keys: { ...x.keys, [k]: v } }))),
    };
  })();

  return (
    <div className="listing settings">
      <div className="listing-head"><div><h1>Paramètres</h1><p className="muted">{platformAdmin ? (saasMode ? 'Réglages de plateforme (clés fournisseurs, stockage, tarification) et préférences de votre espace de travail.' : 'Tes clés restent sur ce PC : elles sont lues par le serveur local et ne sont jamais envoyées au navigateur.') : 'Préférences de votre espace de travail. Les clés API et le stockage sont gérés par l’administrateur de la plateforme.'}</p></div>
        <button type="button" className="btn primary" onClick={() => save()} disabled={saving || !canWriteWorkspace} title={!canWriteWorkspace ? 'Seuls les propriétaires ou admins de l’espace peuvent modifier ces réglages.' : undefined}>{saving && <Spinner size={15} />}Enregistrer</button></div>

      {auth?.enabled && <WorkspacePanel />}
      {!canWriteWorkspace && <p className="auth-error" style={{ maxWidth: 680 }}>Vous êtes membre de cet espace : les réglages partagés sont en lecture seule.</p>}

      {platformAdmin && (<>
      <section className="api-section">
        <div className="api-section-head">
          <div><h2>APIs disponibles</h2><p className="muted">Une carte par API configurée. Clique sur une carte pour ouvrir ses paramètres ; ajoute autant d’API que tu veux.</p></div>
          <button type="button" className="btn primary" onClick={() => setModal({ kind: 'new' })}><Plus size={15} />Ajouter une API</button>
        </div>
        <div className="api-cards">
          {cards.map((card) => {
            const b = card.kind === 'demo' ? null : balOf(card.id);
            return (
              <button key={card.id} type="button" className={cx('api-card', card.enabled ? 'on' : 'off')} onClick={() => setModal({ kind: card.kind === 'demo' ? 'demo' : 'provider', id: card.id })}>
                <div className="api-card-top">
                  {iconFor(card)}
                  <div className="api-card-title"><b>{card.label}</b><span>{TYPE_LABEL[card.type]}</span></div>
                  <span className={cx('api-status', card.enabled && 'on')}><i />{card.enabled ? 'Activée' : 'Désactivée'}</span>
                </div>
                <p className="api-desc">{card.desc}</p>
                {card.baseUrl && <div className="api-url">{card.baseUrl}</div>}
                <div className="api-card-foot">
                  {card.kind !== 'demo' && <span className={cx('api-key-pill', card.keyFound === card.keyTotal && 'ok')}>{card.keyFound}/{card.keyTotal} clé{card.keyTotal > 1 ? 's' : ''}</span>}
                  {b && card.enabled && <span className={cx('api-balance', b.amount == null && 'muted')}>{b.amount != null ? fmtMoney(b.amount, b.unit) : 'solde indisponible'}{b.frozen > 0 && <i> · gelé {fmtNum(b.frozen)}</i>}</span>}
                  <span className="api-manage">Configurer <ChevronRight size={14} /></span>
                </div>
              </button>
            );
          })}
          <button type="button" className="api-card add" onClick={() => setModal({ kind: 'new' })}>
            <span className="api-add-ico"><Plus size={22} /></span>
            <b>Ajouter une API</b>
            <span>Connecter une nouvelle API : Compatible GoodAPI, Guagu Studio, Zhiying AI, Wivy AI ou UpUp (up8.me)</span>
          </button>
        </div>
      </section>

      <Modal open={modal?.kind === 'provider' && !!active} onClose={() => setModal(null)} title={active?.title} subtitle={active?.subtitle} width={760}
        headerExtra={active?.custom ? <span className="api-status on"><i />Personnalisée</span> : null}>
        {active && (
          <div className="provider-modal">
            <div className="row between gap12 pm-top">
              <span className="muted tiny">{active.type === 'guagu' ? 'Images et vidéos via Guagu Studio.' : active.type === 'zhiying' ? 'Images et vidéos via Zhiying AI (Canvas).' : active.type === 'wivy' ? 'Vidéos Wivy par mode publié : devis gratuit puis confirmation du maximum avant envoi.' : active.type === 'upup' ? 'Images, vidéos et texte via UpUp Open API (api.up8.me), tâches asynchrones et solde en points.' : 'Images, texte et vidéo via une passerelle compatible OpenAI.'}</span>
              <label className="switch"><input type="checkbox" checked={active.enabled} onChange={(e) => active.setEnabled(e.target.checked)} /><span />Activé</label>
            </div>
            {active.custom && <label className="field"><span>Nom de l’API</span><input className="input wide" maxLength={60} value={active.label} onChange={(e) => active.setLabel(e.target.value)} placeholder="ex. Mon API Guagu" /></label>}
            {active.custom && (
              <div className="field"><span>Type d’API (protocole)</span>
                <div className="api-type-grid">
                  {API_TYPES.map((t) => (
                    <label key={t} className={cx('api-type-opt', active.type === t && 'on')}>
                      <input type="radio" name="api-edit-type" checked={active.type === t} onChange={() => active.setType(t)} />
                      <b>{TYPE_LABEL[t]}</b><span>{TYPE_DESC[t]}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            <label className="field"><span>Adresse</span><input className="input wide" value={active.baseUrl} onChange={(e) => active.setBase(e.target.value)} placeholder={BASE_HINT[active.type] || 'https://api.exemple.com'} spellCheck={false} /></label>
            {active.type === 'goodapi'
              ? ['image', 'text', 'video'].map((k) => <KeyRow key={k} label={KEY_LABELS[k]} info={active.info?.[k]} value={active.keys[k]} onChange={(v) => active.setKey(k, v)} />)
              : <KeyRow label="Clé API" info={active.info} value={active.key} onChange={(v) => active.setKey('key', v)} keyPlaceholder={active.type === 'wivy' ? 'secours : ou colle la clé Wivy' : active.type === 'upup' ? 'upwow_sk_live_… ou variable serveur' : undefined} />}
            {active.type === 'wivy' && <p className="muted tiny" style={{ margin: '-4px 0 0' }}>Clé lue en priorité dans la variable d’environnement serveur <code>WIVY_API_KEY</code> (recommandé). Les champs ci-dessus ne servent que de secours.</p>}
            {active.type === 'upup' && <p className="muted tiny" style={{ margin: '-4px 0 0' }}>Clé lue en priorité dans la variable d’environnement serveur <code>UPWOW_API_KEY</code> (ou <code>UPWOW_KEY</code>). Les champs ci-dessus restent un secours.</p>}
            <div className="row gap8 wrap">
              <button type="button" className="btn ghost" onClick={() => test(active.testName)}><PlugZap size={15} />{active.type === 'guagu' ? 'Tester et lire le solde' : 'Tester la connexion'}</button>
              <TestResult name={active.testName} />
            </div>
            <div className="dialog-actions">
              {active.canDelete && <button type="button" className="btn ghost danger" onClick={() => removeApi(active.id)}><Trash2 size={14} />Supprimer l’API</button>}
              <div className="grow" />
              <button type="button" className="btn ghost" onClick={() => setModal(null)}>Fermer</button>
              <button type="button" className="btn primary" onClick={() => save(form, { close: true })} disabled={saving}>{saving && <Spinner size={15} />}Enregistrer</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={modal?.kind === 'demo'} onClose={() => setModal(null)} title="Mode Démo" subtitle="Modèles gratuits et hors ligne pour essayer le canevas sans dépenser de crédits." width={560}>
        <div className="provider-modal">
          <div className="row between gap12 pm-top">
            <span className="muted tiny">Images de test, mire vidéo et texte fictif, générés localement.</span>
            <label className="switch"><input type="checkbox" checked={form.demoEnabled} onChange={(e) => set({ demoEnabled: e.target.checked })} /><span />Activé</label>
          </div>
          <div className="dialog-actions"><div className="grow" /><button type="button" className="btn ghost" onClick={() => setModal(null)}>Fermer</button><button type="button" className="btn primary" onClick={() => save(form, { close: true })} disabled={saving}>{saving && <Spinner size={15} />}Enregistrer</button></div>
        </div>
      </Modal>

      <Modal open={modal?.kind === 'new'} onClose={() => setModal(null)} title="Ajouter une API" subtitle="Connecte une nouvelle API avec ses propres adresses et clés : elle apparaîtra en carte et ses modèles rejoindront le catalogue." width={760}>
        <div className="provider-modal">
          <label className="field"><span>Nom de l’API</span><input className="input wide" maxLength={60} value={newApi.label} onChange={(e) => setNewApi({ ...newApi, label: e.target.value })} placeholder="ex. Mon API GoodAPI" autoFocus /></label>
          <div className="field"><span>Type d’API (protocole)</span>
            <div className="api-type-grid">
              {API_TYPES.map((t) => (
                <label key={t} className={cx('api-type-opt', newApi.type === t && 'on')}>
                  <input type="radio" name="api-type" checked={newApi.type === t} onChange={() => setNewApi((a) => {
                    const prevDefault = Object.values(BASE_HINT).includes(a.baseUrl) || !a.baseUrl;
                    return { ...a, type: t, baseUrl: prevDefault && t !== 'goodapi' && BASE_HINT[t] ? BASE_HINT[t] : a.baseUrl };
                  })} />
                  <b>{TYPE_LABEL[t]}</b><span>{TYPE_DESC[t]}</span>
                </label>
              ))}
            </div>
          </div>
          <label className="field"><span>Adresse (URL de base)</span><input className="input wide" value={newApi.baseUrl} onChange={(e) => setNewApi({ ...newApi, baseUrl: e.target.value })} placeholder={BASE_HINT[newApi.type] || 'https://api.exemple.com'} spellCheck={false} /></label>
          {newApi.type === 'goodapi'
            ? ['image', 'text', 'video'].map((k) => <KeyRow key={k} label={KEY_LABELS[k]} info={null} value={newApi.keys[k]} onChange={(v) => setNewApi({ ...newApi, keys: { ...newApi.keys, [k]: v } })} />)
            : <KeyRow label="Clé API" info={null} value={newApi.key} onChange={(v) => setNewApi({ ...newApi, key: v })} keyPlaceholder={newApi.type === 'wivy' ? 'ou variable serveur WIVY_API_KEY (recommandé)' : newApi.type === 'upup' ? 'upwow_sk_live_… ou variable serveur UPWOW_API_KEY' : undefined} />}
          {newApi.type === 'upup' && <p className="muted tiny" style={{ margin: '-4px 0 0' }}>Clé lue en priorité dans <code>UPWOW_API_KEY</code> (ou <code>UPWOW_KEY</code>) côté serveur ; vous pouvez aussi la coller ici.</p>}
          <div className="row between gap12">
            <span className="muted tiny">L’API sera enregistrée et ajoutée à la liste immédiatement.</span>
            <label className="switch"><input type="checkbox" checked={newApi.enabled} onChange={(e) => setNewApi({ ...newApi, enabled: e.target.checked })} /><span />Activée</label>
          </div>
          <div className="dialog-actions">
            <button type="button" className="btn ghost" onClick={() => setModal(null)}>Annuler</button>
            <button type="button" className="btn primary" onClick={addApi} disabled={saving}>{saving ? <Spinner size={15} /> : <Plus size={15} />}Ajouter l’API</button>
          </div>
        </div>
      </Modal>

      </>)}
      <section className="card">
        <div className="card-head"><div><h2><Bot size={18} /> Agent IA</h2><p className="muted">Le chat de l’application (bouton « Agent » ou touche A) : il utilise tes modèles de chat GoodAPI (GPT, Claude, Muse…), crée et relie des nœuds, prépare des scènes, lance des générations <b>selon le mode choisi ci-dessous</b>, et lit / importe des fichiers <b>uniquement</b> dans les dossiers ci-dessous (jamais de suppression, d’écriture ni de commande ; les fichiers de clés restent inaccessibles).</p></div></div>
        <div className="agent-modes">
          <label className={cx('agent-mode-card', form.agent.mode === 'auto' && 'on')}><input type="radio" name="agent-mode" checked={form.agent.mode === 'auto'} onChange={() => set({ agent: { ...form.agent, mode: 'auto' } })} />
            <span><b><Zap size={14} /> Autonome</b>L’agent réalise ta demande de bout en bout : il crée les nœuds, lance les générations, attend les résultats et enchaîne les étapes, sans te redemander. Tu peux lui écrire pendant qu’il travaille ; il ne te pose une question que s’il lui manque une information indispensable ou si le budget est atteint.</span></label>
          <label className={cx('agent-mode-card', form.agent.mode === 'guided' && 'on')}><input type="radio" name="agent-mode" checked={form.agent.mode === 'guided'} onChange={() => set({ agent: { ...form.agent, mode: 'guided' } })} />
            <span><b><ListChecks size={14} /> Pas à pas</b>L’agent prépare et te demande avant chaque génération ; il s’arrête après quelques étapes.</span></label>
        </div>
        {form.agent.mode === 'auto' ? (
          <div className="row gap12 wrap">
            <label className="field inline"><span>Budget par demande</span><input className="input num" type="number" min="0" max="1000" step="0.5" value={form.agent.budget} onChange={(e) => set({ agent: { ...form.agent, budget: e.target.value } })} /><span>cr</span></label>
            <label className="field inline"><span>Étapes max par demande</span><input className="input num" type="number" min="20" max="400" value={form.agent.autoMaxSteps} onChange={(e) => set({ agent: { ...form.agent, autoMaxSteps: e.target.value } })} /></label>
            <p className="muted tiny agent-mode-help">Budget = générations lancées + chat de la demande. Dans cette limite, l’agent lance ses générations sans te demander ; au-delà, il te pose une seule question : prolonger ou s’arrêter et résumer. 0 = il te demande avant chaque image ou vidéo payante (le chat et les nœuds texte restent facturés au token, limités par le nombre d’étapes). Un prix inconnu demande toujours ton accord.</p>
          </div>
        ) : (
          <div className="row gap12 wrap">
            <label className="field inline"><span>Étapes max par demande</span><input className="input num" type="number" min="4" max="40" value={form.agent.maxSteps} onChange={(e) => set({ agent: { ...form.agent, maxSteps: e.target.value } })} /></label>
            <label className="row gap6"><input type="checkbox" checked={form.agent.confirmGenerations} onChange={(e) => set({ agent: { ...form.agent, confirmGenerations: e.target.checked } })} />Toujours me demander avant une génération lancée par l’agent (sinon : même règle que le seuil de confirmation ci-dessous)</label>
          </div>
        )}
        <div className="row gap12 wrap">
          <label className="field"><span>Modèle par défaut</span>
            <select className="input" value={form.agent.modelId} onChange={(e) => set({ agent: { ...form.agent, modelId: e.target.value } })}>
              {agentModels.map((m) => <option key={m.id} value={m.id}>{m.label} — {m.ratio === 0 ? 'gratuit' : m.ratio ? `prix ×${m.ratio}` : m.provider}</option>)}
              {!agentModels.some((m) => m.id === form.agent.modelId) && <option value={form.agent.modelId}>{form.agent.modelId}</option>}
            </select></label>
          <label className="field inline"><span>Ton prénom (l’agent s’adresse à toi)</span><input className="input" maxLength={60} value={form.agent.userName} placeholder="facultatif" onChange={(e) => set({ agent: { ...form.agent, userName: e.target.value } })} /></label>
          <label className="field inline grow"><span>Contexte (activité, ville…)</span><input className="input wide" maxLength={200} value={form.agent.about} placeholder="ex. studio d’architecture à Lyon" onChange={(e) => set({ agent: { ...form.agent, about: e.target.value } })} /></label>
        </div>
        {!saasMode && (<>
        <label className="field"><span>Dossiers du PC accessibles à l’agent (un par ligne, lecture et import seulement)</span>
          <textarea className="input" rows={5} value={form.agent.roots} onChange={(e) => set({ agent: { ...form.agent, roots: e.target.value } })} placeholder={'C:\\Users\\…\\Pictures\nD:\\Projets'} spellCheck={false} /></label>
        <p className="muted tiny">Vide = Documents, Images, Vidéos, Téléchargements et Bureau. Les dossiers système (Windows, Program Files, AppData) sont refusés ; les fichiers cachés et les fichiers de clés ne sont jamais lisibles. Le chat est facturé au token par GoodAPI (sauf « Démo agent ») : le coût de chaque réponse s’affiche dans le panneau. Les <b>skills</b> (procédures réutilisables, tag <code>/nom</code>) se gèrent avec le bouton ≡ du panneau Agent ; ils sont enregistrés dans data/skills.</p>
        </>)}
        {saasMode && <p className="muted tiny">En mode SaaS, l’agent travaille uniquement sur les canevas et fichiers de votre espace de travail (pas d’accès aux dossiers du serveur). Les <b>skills</b> se gèrent avec le bouton ≡ du panneau Agent.</p>}
      </section>

      {platformAdmin && (
      <section className="card" id="storage" ref={storageRef}>
        <div className="card-head"><div><h2>Stockage privé des références (GoodAPI vidéo)</h2><p className="muted">GoodAPI n’accepte les images, vidéos et audios de référence que sous forme de <b>liens HTTPS</b>. Pour ne jamais publier tes fichiers, l’application les copie dans <b>ton</b> compartiment privé compatible S3 (Cloudflare R2, AWS S3, Backblaze B2, MinIO…), sous un nom aléatoire, et donne à GoodAPI un <b>lien signé qui expire</b>, vérifié avant l’envoi ; la copie est supprimée après la génération. Guagu n’en a pas besoin (envoi officiel).</p></div>
          <label className="switch"><input type="checkbox" checked={form.storage.enabled} onChange={(e) => set({ storage: { ...form.storage, enabled: e.target.checked } })} /><span />Activé</label></div>
        <div className="row gap8 wrap">
          <label className="field grow"><span>Point d’accès (https://…)</span><input className="input" value={form.storage.endpoint} onChange={(e) => set({ storage: { ...form.storage, endpoint: e.target.value } })} placeholder="https://<id-compte>.r2.cloudflarestorage.com" spellCheck={false} /></label>
          <label className="field"><span>Région</span><input className="input" value={form.storage.region} onChange={(e) => set({ storage: { ...form.storage, region: e.target.value } })} placeholder="auto" /></label>
          <label className="field"><span>Compartiment (bucket)</span><input className="input" value={form.storage.bucket} onChange={(e) => set({ storage: { ...form.storage, bucket: e.target.value } })} placeholder="fkmpro-refs" spellCheck={false} /></label>
        </div>
        <SecretRow label="Identifiant de clé d’accès" info={p.storage?.accessKeyId} value={form.storage.accessKeyId} onChange={(v) => set({ storage: { ...form.storage, accessKeyId: v } })} placeholder="Access Key ID" />
        <SecretRow label="Clé secrète" info={p.storage?.secretAccessKey} value={form.storage.secretAccessKey} onChange={(v) => set({ storage: { ...form.storage, secretAccessKey: v } })} placeholder="Secret Access Key" />
        <div className="row gap12 wrap">
          <label className="field inline"><span>Durée de validité des liens</span><input className="input num" type="number" min="15" max="1440" value={form.storage.expiresMinutes} onChange={(e) => set({ storage: { ...form.storage, expiresMinutes: e.target.value } })} /><span>minutes</span></label>
          <label className="row gap6"><input type="checkbox" checked={form.storage.deleteAfter} onChange={(e) => set({ storage: { ...form.storage, deleteAfter: e.target.checked } })} />Supprimer les copies après chaque génération</label>
          <label className="row gap6"><input type="checkbox" checked={!form.storage.pathStyle} onChange={(e) => set({ storage: { ...form.storage, pathStyle: !e.target.checked } })} />Adresse « bucket.domaine » (AWS)</label>
        </div>
        <div className="row gap8"><button type="button" className="btn ghost" onClick={testStorage}><HardDrive size={15} />Tester le stockage</button><span className="muted tiny">Enregistre d’abord. Le test envoie 16 octets, les relit par lien signé, vérifie que l’accès sans signature est refusé, puis les supprime.</span></div>
        <div className="row gap8"><TestResult name="storage" />{tests.storage?.ok && tests.storage.private === false && <span className="test-result ko"><ShieldCheck size={14} />Compartiment public ?</span>}</div>
      </section>
      )}

      {platformAdmin && saasMode && (
      <section className="card">
        <div className="card-head"><div><h2><Coins size={18} /> Tarification et quotas SaaS</h2><p className="muted">Conversion des coûts fournisseurs en crédits SaaS, crédits offerts à l’inscription, allocation mensuelle et quotas par défaut des espaces de travail. Les dépassements par espace se règlent dans <a href="#/admin">Administration</a>.</p></div></div>
        <div className="defaults">
          <label className="field"><span>Crédits offerts à l’inscription</span><input className="input num" type="number" min="0" step="0.01" value={form.saas.signupCredits ?? 0} onChange={(e) => set({ saas: { ...form.saas, signupCredits: e.target.value } })} /></label>
          <label className="field"><span>Allocation mensuelle</span><input className="input num" type="number" min="0" step="0.01" value={form.saas.monthlyCredits ?? 0} onChange={(e) => set({ saas: { ...form.saas, monthlyCredits: e.target.value } })} /></label>
          <label className="field"><span>Coût d’un appel texte (assist / chat)</span><input className="input num" type="number" min="0" step="0.01" value={form.saas.textRequestCredits ?? 0} onChange={(e) => set({ saas: { ...form.saas, textRequestCredits: e.target.value } })} /></label>
          <label className="field"><span>Coût si prix fournisseur inconnu</span><input className="input num" type="number" min="0" step="0.01" value={form.saas.unknownPriceCredits ?? 0} onChange={(e) => set({ saas: { ...form.saas, unknownPriceCredits: e.target.value } })} /></label>
          <label className="field"><span>Crédits par crédit fournisseur (cr)</span><input className="input num" type="number" min="0" step="0.01" value={form.saas.creditsPerUnit?.cr ?? 1} onChange={(e) => set({ saas: { ...form.saas, creditsPerUnit: { ...form.saas.creditsPerUnit, cr: e.target.value } } })} /></label>
          <label className="field"><span>Crédits par USD / EUR ($, €)</span><input className="input num" type="number" min="0" step="0.01" value={form.saas.creditsPerUnit?.['$'] ?? 100} onChange={(e) => set({ saas: { ...form.saas, creditsPerUnit: { ...form.saas.creditsPerUnit, $: e.target.value, '€': e.target.value } } })} /></label>
          <label className="field"><span>Crédits par point (pts)</span><input className="input num" type="number" min="0" step="0.01" value={form.saas.creditsPerUnit?.pts ?? 1} onChange={(e) => set({ saas: { ...form.saas, creditsPerUnit: { ...form.saas.creditsPerUnit, pts: e.target.value } } })} /></label>
          <label className="field"><span>Quota générations / jour (0 = illimité)</span><input className="input num" type="number" min="0" value={form.saas.dailyJobsLimit ?? 20} onChange={(e) => set({ saas: { ...form.saas, dailyJobsLimit: e.target.value } })} /></label>
          <label className="field"><span>Quota générations / mois (0 = illimité)</span><input className="input num" type="number" min="0" value={form.saas.monthlyJobsLimit ?? 300} onChange={(e) => set({ saas: { ...form.saas, monthlyJobsLimit: e.target.value } })} /></label>
          <label className="field"><span>Générations simultanées max / espace</span><input className="input num" type="number" min="1" value={form.saas.maxConcurrentJobs ?? 4} onChange={(e) => set({ saas: { ...form.saas, maxConcurrentJobs: e.target.value } })} /></label>
        </div>
        <p className="muted tiny">Les prix fournisseurs restent en unités natives (cr, $, pts) pour le catalogue ; chaque génération est convertie et débitée en crédits SaaS au moment de la création. Les réservations non consommées sont libérées, les échecs ambigus restent en revue dans Administration.</p>
      </section>
      )}
      <section className="card">
        <div className="card-head"><div><h2>Génération</h2><p className="muted">Modèles proposés par défaut et garde-fou sur les dépenses.</p></div>
          <button type="button" className="btn ghost" onClick={() => loadCatalog(true)}><RefreshCw size={15} />Actualiser le catalogue</button></div>
        <div className="defaults">
          {['image', 'video', 'audio', 'text'].map((k) => (
            <div key={k} className="field"><span>Modèle {k === 'image' ? 'image' : k === 'video' ? 'vidéo' : k === 'audio' ? 'audio' : 'texte'} par défaut</span>
              <ModelPicker catalog={catalog} kind={k} value={form.defaults[k]} onChange={(id) => set({ defaults: { ...form.defaults, [k]: id } })} placement="bottom" /></div>
          ))}
        </div>
        <label className="field inline"><span>Lieu des projets</span><input className="input" maxLength={80} value={form.place} placeholder="ex. Lubumbashi, DR Congo" onChange={(e) => set({ place: e.target.value })} /><span className="muted tiny">utilisé par les préréglages « personnes » et « arbres » (en anglais de préférence)</span></label>
        <label className="field inline"><span>Demander confirmation à partir de</span><input className="input num" type="number" min="0" step="0.1" value={form.confirmAbove} onChange={(e) => set({ confirmAbove: e.target.value })} /><span>{saasMode ? 'crédits SaaS' : 'crédits'} par génération</span></label>
        {platformAdmin && <div className="field inline"><span>Générations simultanées</span>
          {['image', 'video', 'audio', 'text'].map((k) => <label key={k} className="row gap6">{k === 'image' ? 'images' : k === 'video' ? 'vidéos' : k === 'audio' ? 'audios' : 'textes'}<input className="input num" type="number" min="1" max="8" value={form.concurrency[k] ?? 2} onChange={(e) => set({ concurrency: { ...form.concurrency, [k]: Number(e.target.value) } })} /></label>)}
        </div>}
        {catalog && <p className="muted tiny">Catalogue : {catalog.image.length} modèles image · {catalog.video.length} vidéo · {(catalog.audio || []).length} audio · {catalog.text.length} texte. {Object.entries(catalog.providers).map(([k, v]) => `${v.label} ${v.disabled ? 'désactivé' : v.ok ? '✓' : `✗ ${v.error || ''}`}`).join(' · ')}</p>}
      </section>

      {platformAdmin && !saasMode && (
      <section className="card">
        <div className="card-head"><div><h2>Stockage</h2><p className="muted">Canevas, fichiers et historique sont enregistrés dans ce dossier (sauvegarde-le pour tout conserver).</p></div>
          <button type="button" className="btn ghost" onClick={() => API.openDataFolder()}><FolderOpen size={15} />Ouvrir le dossier</button></div>
        <code className="path">{settings.dataDir}</code>
        {stats && <p className="muted tiny">{fmtBytes(stats.storage.bytes)} · {stats.storage.files} fichiers · {stats.canvases} canevas · {stats.assets} médias</p>}
      </section>
      )}
    </div>
  );
}
