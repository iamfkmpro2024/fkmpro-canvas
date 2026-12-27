import { useEffect, useState } from 'react';
import { Plus, Sparkles, LayoutGrid, History, Library, BookOpen, Settings, Sun, Moon, HardDrive, Bot, Infinity as InfinityIcon, ShieldCheck } from 'lucide-react';
import { useApp, setTheme, toast, setState, getState } from '../store.js';
import { API } from '../api.js';
import { go } from '../router.js';
import { cx, fmtBytes } from '../util.js';
import CreditWidgets from './CreditWidgets.jsx';
import AuthMenu from './AuthMenu.jsx';
import WorkspaceSwitcher from './WorkspaceSwitcher.jsx';
import { isAdminUser } from '../auth.js';

export async function newCanvas(extra = {}) {
  try { const c = await API.createCanvas({ name: 'Canevas sans titre', ...extra }); go(`/canvas/${c.id}`); }
  catch (e) { toast(e.message, 'error'); }
}

export function Logo({ compact }) {
  return (
    <div className={cx('logo', compact && 'compact')}>
      <div className="logo-mark"><InfinityIcon size={20} strokeWidth={2.6} /></div>
      {!compact && <div className="logo-text"><b>Videowise</b><span>Canevas infini</span></div>}
    </div>
  );
}

export function ThemeToggle() {
  const theme = useApp('theme');
  return <button type="button" className="icon-btn" aria-label="Thème" data-tip={theme === 'dark' ? 'Thème clair' : 'Thème sombre'} data-tip-pos="bottom" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button>;
}

const NAV = [
  { name: 'create', label: 'Créer', icon: Sparkles, href: '/' },
  { name: 'canvases', label: 'Mes canevas', icon: LayoutGrid, href: '/canvases' },
  { name: 'history', label: 'Historique', icon: History, href: '/history' },
  { name: 'library', label: 'Bibliothèque', icon: Library, href: '/library' },
];
const RES = [
  { name: 'guide', label: 'Guide', icon: BookOpen, href: '/guide' },
  { name: 'settings', label: 'Paramètres', icon: Settings, href: '/settings' },
];

export default function Shell({ route, children }) {
  const [stats, setStats] = useState(null);
  const session = useApp('session');
  const auth = useApp('auth');
  const agentOpen = useApp('agentOpen');
  const platformAdmin = auth?.enabled && isAdminUser(auth.user);
  useEffect(() => { API.stats().then(setStats).catch(() => {}); }, [route.name]);
  return (
    <div className={cx('shell', agentOpen && 'agent-open')}>
      <aside className="sidebar">
        <a href="#/" className="sidebar-logo"><Logo /></a>
        <WorkspaceSwitcher />
        <button type="button" className="btn new-canvas" onClick={() => newCanvas()}><Plus size={18} />Nouveau canevas</button>
        <nav>
          {NAV.map((n) => <a key={n.name} href={`#${n.href}`} className={cx('nav-item', route.name === n.name && 'on')}><n.icon size={18} />{n.label}</a>)}
          <div className="nav-section">Ressources</div>
          {RES.map((n) => <a key={n.name} href={`#${n.href}`} className={cx('nav-item', route.name === n.name && 'on')}><n.icon size={18} />{n.label}</a>)}
          {platformAdmin && <a href="#/admin" className={cx('nav-item', route.name === 'admin' && 'on')}><ShieldCheck size={18} />Administration</a>}
        </nav>
        <div className="sidebar-foot">
          <div className="storage"><HardDrive size={14} /><span>Stockage local</span><b>{stats ? fmtBytes(stats.storage.bytes) : '…'}</b></div>
          <div className="muted tiny">{stats ? `${stats.canvases} canevas · ${stats.assets} fichiers` : ''}{session ? ` · v${session.version}` : ''}</div>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="credit-slot"><CreditWidgets /></div>
          <button type="button" className="btn ghost small agent-open-btn" onClick={() => setState({ agentOpen: !getState().agentOpen })}><Bot size={15} />Agent</button>
          <AuthMenu />
          <ThemeToggle />
        </header>
        <div className="page">{children}</div>
      </div>
    </div>
  );
}
