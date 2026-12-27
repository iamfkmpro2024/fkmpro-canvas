// Serialized autosave hook for the canvas editor:
// optimistic concurrency (baseUpdatedAt / 409), debounced saves, exponential retry backoff,
// keepalive save on tab close (< 60 KB), and final save on unmount.
import { useCallback, useEffect, useRef, useState } from 'react';
import { API } from '../api.js';
import { toast, confirmDialog } from '../store.js';

export default function useCanvasAutosave({ docId, initialUpdatedAt, rf, getSnapshot }) {
  const [saveState, setSaveState] = useState('saved');
  const [dirtyTick, setDirtyTick] = useState(0);
  const snapshotRef = useRef(getSnapshot);
  snapshotRef.current = getSnapshot;
  const dirtyRef = useRef(false);
  const baseRef = useRef(initialUpdatedAt);
  const queueRef = useRef(Promise.resolve());
  const inFlight = useRef(0);
  const forceRef = useRef(false);
  const conflictOpen = useRef(false);
  const markDirty = useCallback(() => { dirtyRef.current = true; setDirtyTick((t) => t + 1); }, []);
  const saveRef = useRef(null);
  const retryRef = useRef({ timer: null, n: 0 });
  const onConflict = useCallback(async () => {
    if (conflictOpen.current) return;
    conflictOpen.current = true; setSaveState('error');
    const reload = await confirmDialog({ title: 'Canevas modifié ailleurs', message: 'Ce canevas a été enregistré depuis un autre onglet ou une autre fenêtre. Recharge pour retrouver cette version, ou garde la tienne (elle remplacera l’autre).', confirmLabel: 'Recharger', cancelLabel: 'Garder ma version', initialFocus: 'none' });
    conflictOpen.current = false;
    if (reload) { dirtyRef.current = false; window.location.reload(); return; }
    forceRef.current = true; dirtyRef.current = true; markDirty();
    saveRef.current?.(); // direct: the editor may already be closed (conflict on the save made when leaving)
  }, [markDirty]);
  const save = useCallback((opts = {}) => {
    const run = async () => {
      if (!dirtyRef.current || conflictOpen.current) return;
      dirtyRef.current = false;
      setSaveState('saving');
      let viewport; try { viewport = rf.getViewport(); } catch { /* editor closed: keep the saved one */ }
      const body = { ...snapshotRef.current(), ...(viewport ? { viewport } : {}), ...(forceRef.current ? {} : { baseUpdatedAt: baseRef.current }) };
      // keepalive (page closing) only works for small bodies: browsers refuse more than 64 KB.
      const keepalive = !!opts.keepalive && JSON.stringify(body).length < 60000;
      inFlight.current++;
      try {
        const r = await API.saveCanvas(docId, body, { keepalive });
        baseRef.current = r.updatedAt; forceRef.current = false; retryRef.current.n = 0;
        setSaveState(dirtyRef.current ? 'dirty' : 'saved');
      } catch (e) {
        dirtyRef.current = true;
        if (e.status === 409) { onConflict(); return; }
        setSaveState('error');
        if (opts.keepalive) return;
        const rt = retryRef.current; rt.n++;
        if (rt.n === 1) toast(`Sauvegarde impossible : ${e.message} — nouvel essai automatique.`, 'error');
        clearTimeout(rt.timer); // unsaved work is retried (server restarting, disk busy…), even after leaving the canvas
        if (rt.n <= 12) rt.timer = setTimeout(() => { if (dirtyRef.current) saveRef.current?.(); }, Math.min(30000, 2000 * 2 ** Math.min(rt.n, 4)));
      } finally { inFlight.current--; }
    };
    queueRef.current = queueRef.current.then(run, run);
    return queueRef.current;
  }, [docId, rf, onConflict]);
  saveRef.current = save;
  useEffect(() => {
    if (!dirtyTick) return undefined;
    setSaveState('dirty');
    const t = setTimeout(save, 700);
    return () => clearTimeout(t);
  }, [dirtyTick, save]);
  useEffect(() => {
    // Closing or reloading the tab with unsaved work: try a last save and let the browser ask for confirmation.
    const onUnload = (e) => {
      if (!dirtyRef.current && !inFlight.current) return;
      if (dirtyRef.current) save({ keepalive: true });
      e.preventDefault(); e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    // Leaving the canvas inside the app: the page stays alive, so a normal request finishes the save.
    return () => { window.removeEventListener('beforeunload', onUnload); if (dirtyRef.current) save(); };
  }, [save]);

  return { saveState, markDirty };
}
