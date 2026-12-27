// Tiny global store (no dependency): catalog, settings, balance, theme, toasts, dialogs.
import { useSyncExternalStore } from 'react';
import { API } from './api.js';

const listeners = new Set();
const state = {
  catalog: null, catalogError: null, catalogLoading: false,
  settings: null, balance: null, session: null,
  auth: { loading: true, enabled: false, user: null, session: null },
  workspace: { active: null, workspaces: [] },
  wallet: null,
  theme: localStorage.getItem('fkm.theme') || 'dark',
  toasts: [], dialogs: [],
  agentOpen: false, // in-app agent chat panel
  dirtyPage: null, // name of a page with unsaved work (see setDirtyPage)
};
export function getState() { return state; }
export function setState(patch) { Object.assign(state, patch); for (const l of listeners) l(); }
const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
export function useApp(key) { return useSyncExternalStore(subscribe, () => state[key]); }

export async function loadCatalog(refresh = false) {
  setState({ catalogLoading: true });
  try { const c = await API.catalog(refresh); setState({ catalog: c, catalogError: null }); return c; }
  catch (e) { setState({ catalogError: e.message }); return null; }
  finally { setState({ catalogLoading: false }); }
}
export async function loadSettings() { try { setState({ settings: await API.settings() }); } catch { /* shown elsewhere */ } }
export async function loadWorkspace() { try { const w = await API.workspace(); setState({ workspace: w }); return w; } catch { return null; } }
export async function loadWallet() { try { const w = await API.wallet(); setState({ wallet: w }); return w; } catch { return null; } }
export function setTheme(t) { localStorage.setItem('fkm.theme', t); setState({ theme: t }); }

let toastId = 0;
export function toast(message, type = 'info', ms = 4200) {
  const id = ++toastId;
  setState({ toasts: [...state.toasts, { id, message, type }] });
  setTimeout(() => setState({ toasts: state.toasts.filter((t) => t.id !== id) }), ms);
}

// Promise-based dialogs rendered by <DialogHost/>. signal (optional): the dialog closes as cancelled when it
// aborts (a question asked for the agent whose run has stopped or given up: an old answer must not act).
let dialogId = 0;
function openDialog({ signal, ...d }) {
  return new Promise((resolve) => {
    const cancelled = d.type === 'prompt' ? null : false;
    if (signal?.aborted) { resolve(cancelled); return; }
    const id = ++dialogId;
    const done = (v) => { signal?.removeEventListener('abort', onAbort); setState({ dialogs: state.dialogs.filter((x) => x.id !== id) }); resolve(v); };
    const onAbort = () => done(cancelled);
    signal?.addEventListener('abort', onAbort, { once: true });
    setState({ dialogs: [...state.dialogs, { ...d, id, resolve: done }] });
  });
}
export const confirmDialog = (o) => openDialog({ type: 'confirm', ...o });
// A page holding work not saved yet (typed prompt, unsaved settings): the agent asks before leaving it.
export function setDirtyPage(name) { if ((state.dirtyPage || null) !== (name || null)) setState({ dirtyPage: name || null }); }
export const promptDialog = (o) => openDialog({ type: 'prompt', ...o });

// Remembered choices (last model per kind, last params...)
export const prefs = {
  get(k, def) { try { const v = localStorage.getItem(`fkm.${k}`); return v === null ? def : JSON.parse(v); } catch { return def; } },
  set(k, v) { try { localStorage.setItem(`fkm.${k}`, JSON.stringify(v)); } catch { /* quota */ } },
};
