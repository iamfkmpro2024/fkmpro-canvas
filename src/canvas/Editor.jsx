// The infinite canvas editor (React Flow): nodes, links, generation, undo/redo, clipboard, groups, autosave.
import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import { flushSync } from 'react-dom';
import { ReactFlow, Background, BackgroundVariant, MiniMap, useNodesState, useEdgesState, useReactFlow, useViewport, addEdge, SelectionMode } from '@xyflow/react';
import { Plus, Keyboard, Layers, Scan, History, Eraser, PanelLeftClose, PanelLeftOpen, Minus, Type, Image as ImageIcon, Video, Music, Upload, Home, Undo2, Redo2, Map as MapIcon, Copy, Trash2, Star, Download, Maximize2, Sparkles, Clipboard, MousePointerSquareDashed, Ungroup, Group, Check, CloudOff, Loader2, LayoutGrid, RefreshCw, Columns2, WandSparkles, BookUser, Calculator, Table2, Clapperboard, Scissors, Film, Move3d, Camera, Bot, Box as BoxIcon } from 'lucide-react';
import { API } from '../api.js';
import { go } from '../router.js';
import { useApp, getState, setState, toast, confirmDialog, prefs } from '../store.js';
import { Menu, Modal, IconButton } from '../ui.jsx';
import { Logo, ThemeToggle } from '../shell/Shell.jsx';
import CreditWidgets from '../shell/CreditWidgets.jsx';
import { cx, uid, clamp, pickModel, defaultParams, estimate, fmtMoney, collectInputs, assemblePrompt, currentOutput, fileKind, download, KIND_LABEL, thumbOf } from '../util.js';
import { nearestRatio, placeText } from '../presets.js';
import PresetPanel, { PresetForm } from './PresetPanel.jsx';
import { launchJob } from '../launch.js';
import { EditorContext } from './context.js';
import { nodeTypes } from './nodes.jsx';
import FlowEdge from './FlowEdge.jsx';
import Composer from './Composer.jsx';
import Lightbox from './Lightbox.jsx';
import { makeNode, nodeFromAsset, outputFromAsset, buildTextPrompt, widthFor } from './factory.js';
import { SHORTCUTS } from './shortcuts.js';
import AssetLibrary from '../panels/AssetLibrary.jsx';
import HistoryPanel from '../panels/HistoryPanel.jsx';
import CompareView from '../Compare.jsx';
import { refItemsFor, videoPromptOf, requestRefs, analyse, switchProblems } from './refs.js';
import { RequestPreview, CapabilitiesModal, AudioDirectionModal } from './MultiRefs.jsx';
import ContinuityPanel from './ContinuityPanel.jsx';
import VideoTools from './VideoTools.jsx';
import CreditOptimizer from './CreditOptimizer.jsx';
import ImageEditMenu from './ImageEditMenu.jsx';
import { REF_ROLES, roleSupport, roleLabel } from '../shared/multimodal.js';
import { normalizeSpec } from '../shared/previz.js';

// Three.js (≈ 600 kB) is only loaded when the user opens the Prévis 3D studio.
const Previz3D = lazy(() => import('./Previz3D.jsx'));
import { registerCanvas, agentCreated } from '../agent/bridge.js';
import { resolveNodeRef, nodeRefError, resolveModelRef, fitCanvas, clipText } from '../agent/canvasView.js';

const edgeTypes = { flow: FlowEdge };
// Stable props for React Flow (inline arrays would make it re-register its key listeners on every render).
const RF_ZOOM_KEYS = ['Control', 'Meta'];
const RF_DELETE_KEYS = ['Delete', 'Backspace'];
const RF_MULTI_KEYS = ['Shift', 'Control', 'Meta'];
const RF_PAN_BUTTONS = [1];
const RF_LINE_STYLE = { stroke: 'var(--accent)', strokeWidth: 2 };
const RF_EDGE_OPTIONS = { type: 'flow' };
const overlayOpen = () => !!document.querySelector('.modal-backdrop, .lightbox');
const busyStatus = (s) => s === 'queued' || s === 'running';
const ORPHAN_GRACE = 60000; // a busy node without job id gets this long for its job to show up on the server
const GEN_KEYS = ['outputs', 'current', 'status', 'progress', 'statusText', 'error', 'jobId', 'modelLabel'];
const isGenerator = (n) => !!n && ['image', 'video', 'text', 'audio'].includes(n.type);
const isEditable = (el) => !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
const focusComposer = (delay = 120) => setTimeout(() => document.querySelector('.canvas-composer textarea')?.focus(), delay);
// Fit the view inside the free area (toolbar on the left, header on top, composer at the bottom).
const fitOptions = (extra = {}) => ({ padding: { top: '96px', left: '96px', right: '64px', bottom: document.querySelector('.canvas-composer') ? '290px' : '84px' }, duration: 300, ...extra });

// 'missing' is checked again at each load (a server restart must not mark files deleted forever).
const cleanData = (d) => (d?.outputs?.some((o) => o.missing) ? { ...d, outputs: d.outputs.map(({ missing, ...o }) => o) } : d);
function cleanNode(n) {
  const o = { id: n.id, type: n.type, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) }, data: cleanData(n.data) };
  if (n.width) o.width = Math.round(n.width);
  if (n.height) o.height = Math.round(n.height);
  if (n.parentId) { o.parentId = n.parentId; if (n.extent) o.extent = n.extent; }
  if (n.zIndex !== undefined) o.zIndex = n.zIndex;
  if (n.style) o.style = n.style;
  return o;
}
// The role of a reference (identité, caméra, voix…) lives on its link; nothing else of the edge data is saved.
const cleanEdge = (e) => ({ id: e.id, source: e.source, target: e.target, type: 'flow', ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}), ...(e.targetHandle ? { targetHandle: e.targetHandle } : {}), ...(e.data?.role && e.data.role !== 'auto' ? { data: { role: e.data.role, kind: e.data.kind } } : {}) });
// React Flow needs parent (group) nodes before their children.
const parentsFirst = (ns) => [...ns.filter((n) => n.type === 'group'), ...ns.filter((n) => n.type !== 'group')];

// Undo/redo must never lose a generation result: the job state comes from the current node, and every
// output that arrived after the snapshot was taken (stamped addedAt) is kept on top of the snapshot's outputs.
function mergeGen(snapNode, cur, at = 0) {
  if (!cur) return { ...snapNode, selected: false };
  const data = { ...snapNode.data };
  for (const k of GEN_KEYS) if (k !== 'outputs' && k !== 'current' && k in cur.data) data[k] = cur.data[k];
  const have = new Set((data.outputs || []).map((o) => o.id));
  const newer = (cur.data.outputs || []).filter((o) => !have.has(o.id) && (o.addedAt || 0) > at);
  if (newer.length) { data.outputs = [...(data.outputs || []), ...newer]; data.current = data.outputs.length - 1; }
  if (cur.type === 'text' && (cur.data.jobId !== snapNode.data.jobId || (cur.data.textAt || 0) > at)) { data.text = cur.data.text; data.versions = cur.data.versions; data.textAt = cur.data.textAt; }
  // Keep React Flow's measured size: the DOM node is reused, so it will not be re-measured, and an
  // unmeasured node hides its edges.
  return { ...snapNode, data, selected: cur.selected, ...(cur.measured ? { measured: cur.measured } : {}) };
}
function coverOf(nodes) {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const o = currentOutput(nodes[i]);
    if (nodes[i].type === 'image' && o && !o.missing) return o.id;
  }
  return null;
}

function ZoomBar({ onUndo, onRedo, canUndo, canRedo, minimap, setMinimap }) {
  const rf = useReactFlow();
  const { zoom } = useViewport();
  return (
    <div className="zoom-bar">
      <IconButton icon={Minus} label="Zoom arrière" tip="top" size={16} onClick={() => rf.zoomOut({ duration: 150 })} />
      <button type="button" className="zoom-val" onClick={() => rf.zoomTo(1, { duration: 200 })} data-tip="Revenir à 100 %" data-tip-pos="top">{Math.round(zoom * 100)} %</button>
      <IconButton icon={Plus} label="Zoom avant" tip="top" size={16} onClick={() => rf.zoomIn({ duration: 150 })} />
      <span className="zoom-sep" />
      <IconButton icon={Undo2} label="Annuler (Ctrl Z)" tip="top" size={16} disabled={!canUndo} onClick={onUndo} />
      <IconButton icon={Redo2} label="Rétablir (Ctrl Y)" tip="top" size={16} disabled={!canRedo} onClick={onRedo} />
      <IconButton icon={MapIcon} label="Mini-carte" tip="top" size={16} active={minimap} onClick={() => setMinimap(!minimap)} />
    </div>
  );
}

export default function Editor({ doc, query }) {
  const rf = useReactFlow();
  const catalog = useApp('catalog');
  const settings = useApp('settings');
  const theme = useApp('theme');
  const agentOpen = useApp('agentOpen');
  const [nodes, setNodes, onNodesChangeBase] = useNodesState(parentsFirst(doc.nodes || []));
  const [edges, setEdges, onEdgesChangeBase] = useEdgesState((doc.edges || []).map(cleanEdge));
  const [name, setName] = useState(doc.name);
  const [saveState, setSaveState] = useState('saved');
  const [panel, setPanel] = useState(null);
  const [libraryTarget, setLibraryTarget] = useState(null);
  const [menu, setMenu] = useState(null);
  const [imgMenu, setImgMenu] = useState(null); // AI edit menu on an image node: { nodeId, point }
  const [addOpen, setAddOpen] = useState(false);
  // Continuity sheets (shared by every canvas) + multimodal dialogs.
  const [sheets, setSheets] = useState([]);
  const sheetsRef = useRef([]); sheetsRef.current = sheets;
  const sheetTries = useRef(0);
  const reloadSheets = useCallback(async () => {
    try { const r = await API.sheets(); setSheets(r.sheets || []); sheetTries.current = 0; }
    catch { if (++sheetTries.current <= 3) setTimeout(() => reloadSheets(), 4000 * sheetTries.current); } // a scene must never lose its sheets silently
  }, []);
  useEffect(() => { reloadSheets(); }, [reloadSheets]);
  const [durations, setDurations] = useState({});
  const askedDur = useRef(new Set());
  const withDurationsRef = useRef((x) => x); // read by generate()
  const withDurations = useCallback((items) => items.map((i) => (i.duration || !durations[i.assetId] ? i : { ...i, duration: durations[i.assetId] })), [durations]);
  const [mm, setMm] = useState(null);
  useEffect(() => { withDurationsRef.current = withDurations; }, [withDurations]);
  // mm = open multimodal dialog: { type: 'preview' | 'caps' | 'audio' | 'continuity' | 'optimizer' | 'tools', nodeId?, startNew? }
  const [lightbox, setLightbox] = useState(null);
  const [compare, setCompare] = useState(null); // [A, B] items shown in the comparison view
  const [previz, setPreviz] = useState(null); // Prévis 3D (Three.js) modal: { key, spec } | null
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [presetKind, setPresetKindState] = useState(prefs.get('presets.kind', 'image') === 'video' ? 'video' : 'image');
  const setPresetKind = (k) => { setPresetKindState(k); prefs.set('presets.kind', k); };
  // Opens the panel on the kind that fits the selection (a video node → video presets).
  const openPresets = (kind) => {
    const sel = nodesRef.current.filter((n) => n.selected);
    const k = kind || (sel.length === 1 && sel[0].type === 'video' ? 'video' : sel.length === 1 && sel[0].type === 'image' ? 'image' : null);
    if (k) setPresetKind(k);
    if (getState().agentOpen && window.innerWidth < 1500) setState({ agentOpen: false });
    setPresetsOpen(true);
  };
  useEffect(() => { if (agentOpen && window.innerWidth < 1500) setPresetsOpen(false); }, [agentOpen]);
  const [presetDraft, setPresetDraft] = useState(null); // preset being created / edited (form)
  const [presetsVersion, setPresetsVersion] = useState(0);
  const [toolbarHidden, setToolbarHidden] = useState(prefs.get('canvas.toolbarHidden', false));
  const [minimap, setMinimap] = useState(prefs.get('canvas.minimap', false));
  const [enhancing, setEnhancing] = useState(false);
  const [histTick, setHistTick] = useState(0);
  const [dirtyTick, setDirtyTick] = useState(0);
  const wrapper = useRef(null);
  const addBtn = useRef(null);
  const nodesRef = useRef(nodes); nodesRef.current = nodes;
  const edgesRef = useRef(edges); edgesRef.current = edges;
  const nameRef = useRef(name); nameRef.current = name;
  const dirtyRef = useRef(false);
  const clipboardRef = useRef(null);
  const mouseRef = useRef({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
  const hist = useRef({ past: [], future: [] });

  // ------------------------------------------------------------ autosave
  // Saves run one after the other and carry the version they replace (baseUpdatedAt): the server answers 409
  // when another tab saved in between, instead of silently overwriting that work.
  const baseRef = useRef(doc.updatedAt);
  const queueRef = useRef(Promise.resolve());
  const inFlight = useRef(0);
  const forceRef = useRef(false);
  const conflictOpen = useRef(false);
  const markDirty = useCallback(() => { dirtyRef.current = true; setDirtyTick((t) => t + 1); }, []);
  const onConflict = useCallback(async () => {
    if (conflictOpen.current) return;
    conflictOpen.current = true; setSaveState('error');
    const reload = await confirmDialog({ title: 'Canevas modifié ailleurs', message: 'Ce canevas a été enregistré depuis un autre onglet ou une autre fenêtre. Recharge pour retrouver cette version, ou garde la tienne (elle remplacera l’autre).', confirmLabel: 'Recharger', cancelLabel: 'Garder ma version', initialFocus: 'none' });
    conflictOpen.current = false;
    if (reload) { dirtyRef.current = false; window.location.reload(); return; }
    forceRef.current = true; dirtyRef.current = true; markDirty();
    saveRef.current?.(); // direct: the editor may already be closed (conflict on the save made when leaving)
  }, [markDirty]);
  const saveRef = useRef(null);
  const retryRef = useRef({ timer: null, n: 0 });
  const save = useCallback((opts = {}) => {
    const run = async () => {
      if (!dirtyRef.current || conflictOpen.current) return;
      dirtyRef.current = false;
      setSaveState('saving');
      let viewport; try { viewport = rf.getViewport(); } catch { /* editor closed: keep the saved one */ }
      const body = { name: nameRef.current, nodes: nodesRef.current.map(cleanNode), edges: edgesRef.current.map(cleanEdge), ...(viewport ? { viewport } : {}), cover: coverOf(nodesRef.current), ...(forceRef.current ? {} : { baseUpdatedAt: baseRef.current }) };
      // keepalive (page closing) only works for small bodies: browsers refuse more than 64 KB.
      const keepalive = !!opts.keepalive && JSON.stringify(body).length < 60000;
      inFlight.current++;
      try {
        const r = await API.saveCanvas(doc.id, body, { keepalive });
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
  }, [doc.id, rf, onConflict]);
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

  // ------------------------------------------------------------ undo / redo
  const snap = () => ({ at: Date.now(), nodes: nodesRef.current.map(cleanNode), edges: edgesRef.current.map(cleanEdge) });
  const sameGraph = (a, b) => !!a && !!b && JSON.stringify([a.nodes, a.edges]) === JSON.stringify([b.nodes, b.edges]);
  const record = useCallback(() => {
    const h = hist.current; const s = snap();
    if (sameGraph(h.past[h.past.length - 1], s)) return;
    h.past.push(s); if (h.past.length > 120) h.past.shift();
    h.future = []; setHistTick((t) => t + 1);
  }, []);
  const restore = (s) => {
    const cur = new Map(nodesRef.current.map((n) => [n.id, n]));
    const inSnap = new Set(s.nodes.map((n) => n.id));
    // Extra images of a generation that arrived after this snapshot stay on the canvas (with their links).
    const keep = nodesRef.current.filter((n) => !inSnap.has(n.id) && (n.data?.spawnedAt || 0) > s.at && (!n.parentId || inSnap.has(n.parentId)));
    const ids = new Set([...inSnap, ...keep.map((n) => n.id)]);
    const keepIds = new Set(keep.map((n) => n.id));
    const snapEdges = new Set(s.edges.map((e) => e.id));
    const keepEdges = edgesRef.current.filter((e) => !snapEdges.has(e.id) && (keepIds.has(e.source) || keepIds.has(e.target)) && ids.has(e.source) && ids.has(e.target)).map(cleanEdge);
    setNodes(parentsFirst([...s.nodes.map((n) => mergeGen(n, cur.get(n.id), s.at)), ...keep.map((n) => ({ ...n, selected: false }))]));
    setEdges([...s.edges, ...keepEdges]);
    markDirty(); setHistTick((t) => t + 1);
  };
  // A click in a text field records a step even without typing: identical steps are skipped, so that
  // Ctrl Z always changes something.
  const undo = () => {
    const h = hist.current; const cur = snap();
    while (h.past.length && sameGraph(h.past[h.past.length - 1], cur)) h.past.pop();
    if (!h.past.length) { setHistTick((t) => t + 1); return; }
    h.future.push(cur); restore(h.past.pop());
  };
  const redo = () => {
    const h = hist.current; const cur = snap();
    while (h.future.length && sameGraph(h.future[h.future.length - 1], cur)) h.future.pop();
    if (!h.future.length) { setHistTick((t) => t + 1); return; }
    h.past.push(cur); restore(h.future.pop());
  };

  // ------------------------------------------------------------ helpers
  const patchData = useCallback((id, patch, withHistory) => {
    if (withHistory) record();
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)));
    markDirty();
  }, [record, markDirty, setNodes]);
  const centerPos = () => {
    const r = wrapper.current?.getBoundingClientRect();
    const p = rf.screenToFlowPosition({ x: r ? r.left + r.width / 2 : window.innerWidth / 2, y: r ? r.top + r.height / 2 - 80 : window.innerHeight / 2 });
    return { x: p.x - 160 + Math.round((Math.random() - 0.5) * 60), y: p.y - 120 + Math.round((Math.random() - 0.5) * 60) };
  };
  const absPos = (n) => rf.getInternalNode(n.id)?.internals?.positionAbsolute || n.position;
  const nodeSize = (n) => { const i = rf.getInternalNode(n.id); return { w: i?.measured?.width || n.width || 320, h: i?.measured?.height || n.height || 240 }; };
  // First free spot near (x, y) for a w×h box, searching downwards (or rightwards) so new nodes never overlap.
  const freeSpot = (x, y, w = 340, h = 280, dir = 'down', extra = []) => {
    const rects = [...nodesRef.current.filter((n) => !n.parentId).map((n) => { const p = absPos(n); const s = nodeSize(n); return { x: p.x, y: p.y, w: s.w, h: s.h }; }), ...extra];
    const hit = (px, py) => rects.some((r) => px < r.x + r.w + 40 && px + w + 40 > r.x && py < r.y + r.h + 40 && py + h + 40 > r.y);
    for (let i = 0; i < 60; i++) {
      const px = dir === 'right' ? x + i * 80 : x; const py = dir === 'down' ? y + i * 70 : y;
      if (!hit(px, py)) return { x: px, y: py };
    }
    return { x, y };
  };
  const select = useCallback((id, withComposer) => {
    setNodes((ns) => ns.map((n) => (n.selected === (n.id === id) ? n : { ...n, selected: n.id === id })));
    setEdges((es) => es.map((e) => (e.selected ? { ...e, selected: false } : e)));
    if (withComposer) focusComposer();
  }, [setNodes, setEdges]);
  const lastModel = (type) => prefs.get(`canvas.model.${type}`, null);
  const newNodeData = (type) => {
    const { catalog: cat, settings: st } = getState();
    if (type === 'image' || type === 'video' || type === 'audio') {
      const m = pickModel(cat, type, lastModel(type), st?.defaults);
      return { prompt: '', modelId: m?.id, params: defaultParams(type, m, prefs.get(`canvas.params.${type}`, {})) };
    }
    if (type === 'text') { const m = pickModel(cat, 'text', lastModel('text'), st?.defaults); return { text: '', prompt: '', modelId: m?.id }; }
    return {};
  };
  const addNode = useCallback((type, position, data = {}, opts = {}) => {
    record();
    const merged = { ...newNodeData(type), ...data };
    let pos = position;
    if (!pos) { const c = centerPos(); const w = widthFor(type, merged.params?.ratio); pos = freeSpot(c.x, c.y, w, type === 'text' ? 200 : Math.round(w * 0.75) + 60); }
    const n = makeNode(type, pos, merged, opts);
    setNodes((ns) => (opts.noSelect ? [...ns, { ...n, selected: false }] : [...ns.map((x) => (x.selected ? { ...x, selected: false } : x)), { ...n, selected: true }]));
    markDirty();
    return n;
  }, [record, markDirty]);
  const connect = (source, target, data) => setEdges((es) => (es.some((e) => e.source === source && e.target === target) ? es : [...es, { id: uid('e'), source, target, type: 'flow', ...(data ? { data } : {}) }]));

  // New node to the right of `fromId`, linked to it (the source becomes a reference).
  const addConnected = useCallback((fromId, type, extra = {}) => {
    const from = nodesRef.current.find((n) => n.id === fromId);
    if (!from) return null;
    const p = absPos(from); const { w } = nodeSize(from);
    const nw = widthFor(type, extra.params?.ratio || prefs.get(`canvas.params.${type}`, {})?.ratio);
    const spot = freeSpot(p.x + w + 140, p.y, nw, type === 'text' ? 200 : Math.round(nw * 0.75) + 60);
    const n = addNode(type, spot, extra);
    connect(fromId, n.id);
    focusComposer(150);
    return n;
  }, [addNode]);

  const pickFiles = (cb, accept = 'image/*,video/*,audio/*') => {
    const i = document.createElement('input');
    i.type = 'file'; i.multiple = true; i.accept = accept;
    i.onchange = () => { if (i.files?.length) cb([...i.files]); };
    i.click();
  };
  async function importFiles(files, position, { connectTo } = {}) {
    const list = [...files].filter(fileKind);
    const skipped = [...files].filter((x) => !fileKind(x));
    if (!list.length) { toast('Formats acceptés sur le canevas : images, vidéos, audio. Un PDF ou un document se joint au chat de l’agent.', 'info', 6000); return; }
    if (skipped.length) toast(`Ignoré${skipped.length > 1 ? 's' : ''} (format non pris en charge sur le canevas) : ${skipped.map((x) => x.name).join(', ')}. Un PDF ou un document se joint au chat de l’agent.`, 'info', 7000);
    const base = position || centerPos();
    record();
    let y = 0;
    for (const f of list) {
      try {
        const a = await API.upload(f, { canvasId: doc.id });
        const n = nodeFromAsset(a, { x: base.x, y: base.y + y });
        y += (a.kind === 'image' && a.width ? Math.round((n.width * a.height) / a.width) : 200) + 90;
        setNodes((ns) => [...ns, n]);
        if (connectTo) connect(n.id, connectTo);
        markDirty();
      } catch (e) { toast(`${f.name} : ${e.message}`, 'error'); }
    }
  }
  function uploadInto(nodeId) {
    const node = nodesRef.current.find((n) => n.id === nodeId);
    if (!node) return;
    pickFiles(async ([f]) => {
      try {
        const a = await API.upload(f, { canvasId: doc.id });
        if (a.kind !== node.type) { toast(`Ce nœud attend un fichier ${KIND_LABEL[node.type].toLowerCase()}.`, 'error'); return; }
        record();
        setNodes((ns) => ns.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, outputs: [...(n.data.outputs || []), outputFromAsset(a)], current: (n.data.outputs || []).length, status: 'done', source: n.data.outputs?.length ? n.data.source : 'upload', error: null } } : n)));
        markDirty();
      } catch (e) { toast(e.message, 'error'); }
    }, node.type === 'audio' ? 'audio/*' : node.type === 'video' ? 'video/*' : 'image/*');
  }
  function addAssetsAsNodes(assets, { position, connectTo } = {}) {
    const base = position || centerPos();
    record();
    let y = 0; const created = [];
    for (const a of assets) {
      const n = nodeFromAsset(a, { x: base.x, y: base.y + y });
      y += (a.kind === 'image' && a.width ? Math.round((n.width * a.height) / a.width) : 200) + 90;
      created.push(n);
    }
    setNodes((ns) => [...ns, ...created]);
    if (connectTo) for (const n of created) connect(n.id, connectTo);
    markDirty();
    return created;
  }
  // One output = one node: extra images of a multi-image generation become sibling nodes placed
  // to the right of `base`, with the same incoming links (same references) and params.count = 1.
  // `spawnedAt` marks nodes created by a finishing generation (kept by undo, see restore).
  function siblingNodes(base, outs, title, extraRects = [], spawnedAt) {
    const p = absPos(base); const { w, h } = nodeSize(base);
    const incoming = edgesRef.current.filter((e) => e.target === base.id);
    const nodes = []; const edges = []; const rects = [...extraRects];
    // Continue the numbering already used on the canvas ("Image 2", "Image 3"…), never reuse a name.
    const root = String(title).replace(/\s+\d+$/, '');
    const re = new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s+(\\d+))?$`);
    let next = Math.max(1, ...nodesRef.current.map((x) => { const m = re.exec(x.data?.title || ''); return m ? Number(m[1] || 1) : 0; })) + 1;
    outs.forEach((o, i) => {
      const spot = freeSpot(p.x + (w + 48) * (i + 1), p.y, w, h, 'down', rects);
      rects.push({ x: spot.x, y: spot.y, w, h });
      const n = makeNode(base.type, spot, {
        title: `${root} ${next++}`, prompt: base.data.prompt, modelId: base.data.modelId, modelLabel: base.data.modelLabel,
        params: { ...(base.data.params || {}), count: 1 }, outputs: [o], current: 0, status: 'done', ...(spawnedAt ? { spawnedAt } : {}),
      }, { width: Math.round(w) });
      nodes.push(n);
      for (const e of incoming) edges.push({ id: uid('e'), source: e.source, target: n.id, type: 'flow' });
    });
    return { nodes, edges, rects };
  }
  function addJobAsNode(job) {
    const pos = centerPos();
    if (job.kind === 'text') { addNode('text', pos, { text: job.text || '', title: 'Texte généré' }); setPanel(null); return; }
    const outs = (job.outputs || []).filter((o) => !o.missing).map(outputFromAsset);
    if (!outs.length) return;
    record();
    const data = { prompt: job.prompt, modelId: job.modelId, params: { ...(job.params || {}), count: 1 }, current: 0, status: 'done', modelLabel: job.modelLabel };
    const w = widthFor(job.kind, job.params?.ratio || (outs[0].width ? `${outs[0].width}:${outs[0].height}` : null));
    const rects = []; const created = [];
    outs.forEach((o, i) => {
      const spot = freeSpot(pos.x + (w + 48) * i, pos.y, w, Math.round(w * 1.2), 'down', rects);
      rects.push({ x: spot.x, y: spot.y, w, h: Math.round(w * 1.2) });
      created.push(makeNode(job.kind, spot, { ...data, title: outs.length > 1 ? `${KIND_LABEL[job.kind]} ${i + 1}` : KIND_LABEL[job.kind], outputs: [o] }, { width: w }));
    });
    setNodes((ns) => [...ns.map((x) => (x.selected ? { ...x, selected: false } : x)), ...created]);
    markDirty();
    setPanel(null);
  }

  // ------------------------------------------------------------ generation
  // Nodes whose request (generation or storyboard) is on its way to the server in this session.
  const sendingRef = useRef(new Set());
  const videoCostRef = useRef(null);
  // Returns { jobId, status, cost } | { cancelled: true } | { error } (the agent reads it).
  // opts.agent: requested by the agent — a reference problem is answered to it (it fixes it) instead of a dialog.
  // opts.forceConfirm: always ask the user, whatever the price (agent in « pas à pas » mode).
  // opts.budgetLeft: agent in autonomous mode — launched without asking while the price fits in the budget left.
  // opts.signal: the agent's run stopped meanwhile — nothing is launched.
  const generate = useCallback(async (nodeId, opts = {}) => {
    const fail = (msg, type = 'info', extra) => { toast(msg, type, type === 'error' ? 9000 : 4200); extra?.(); return { error: msg }; };
    const node = nodesRef.current.find((n) => n.id === nodeId);
    if (!isGenerator(node)) return { error: 'Ce nœud ne se génère pas (importé ou groupe).' };
    if (node.type === 'audio' && (node.data.source === 'upload' || node.data.source === 'derived')) return fail('Ce nœud audio est un fichier importé : crée un nouveau nœud audio pour générer.', 'info');
    // One generation at a time per node: a second click (or a held Ctrl+Entrée) must not pay twice.
    if (busyStatus(node.data.status) || sendingRef.current.has(nodeId)) {
      return fail('Une génération est déjà en cours sur ce nœud. Pour en lancer une autre en parallèle, duplique-le (Ctrl D).');
    }
    const { catalog: cat, settings: st } = getState();
    const kind = node.type;
    const model = pickModel(cat, kind, node.data.modelId, st?.defaults);
    if (!model) return fail('Aucun modèle disponible pour ce nœud : vérifie les Paramètres.', 'error');
    const params = defaultParams(kind, model, node.data.params);
    const inputs = collectInputs(node.id, nodesRef.current, edgesRef.current);
    let prompt; let refs;
    if (kind === 'text') {
      if (!node.data.prompt?.trim() && !node.data.text?.trim() && !inputs.length) return fail('Écris une demande dans le compositeur.', 'info', () => focusComposer(0));
      prompt = buildTextPrompt(node.data.prompt, inputs, node.data.text);
      const av = inputs.filter((i) => (i.kind === 'video' || i.kind === 'audio') && i.assetId);
      if (av.length) return fail(`${av.map((i) => `@${i.tag}`).join(', ')} : les modèles texte ne lisent ni les vidéos ni les audios. Détache-${av.length > 1 ? 'les' : 'le'} (le modèle répondrait sans l’avoir vu), ou extrais une image avec les Outils vidéo.`, 'error');
      refs = inputs.filter((i) => i.kind === 'image' && i.assetId).map((i) => i.assetId);
    } else if (kind === 'video') {
      // Roles, @mentions, continuity sheets and audio direction; the server translates them for the provider.
      const sh = sheetsRef.current;
      const lostCast = (node.data.cast || []).filter((id) => !sh.some((x) => x.id === id));
      if (lostCast.length) { reloadSheets(); return fail(`${lostCast.length} fiche${lostCast.length > 1 ? 's' : ''} de continuité de la distribution ${lostCast.length > 1 ? 'sont introuvables' : 'est introuvable'} (pas encore chargée${lostCast.length > 1 ? 's' : ''} ou supprimée${lostCast.length > 1 ? 's' : ''}) : réessaie dans un instant, ou retire-${lostCast.length > 1 ? 'les' : 'la'} de la distribution.`, 'error'); }
      const items = withDurationsRef.current(refItemsFor(node, nodesRef.current, edgesRef.current, sh));
      prompt = videoPromptOf(node, inputs, sh); refs = requestRefs(items);
      if (!prompt.trim()) return fail('Écris un prompt ou relie un nœud texte.', 'info', () => focusComposer(0));
      const a = analyse(model, items, params, st);
      if (a?.errors.length) return fail(a.errors.length === 1 ? a.errors[0] : `Génération bloquée : ${a.errors.join(' · ')}`, 'error');
      videoCostRef.current = a?.cost;
    } else if (kind === 'audio') {
      const items = withDurationsRef.current(refItemsFor(node, nodesRef.current, edgesRef.current, []));
      const assembled = assemblePrompt(node.data.prompt || '', inputs, { keepMedia: true });
      prompt = assembled.prompt; refs = requestRefs(items);
      if (model.caps?.requiresPrompt !== false && !prompt.trim()) {
        const hint = model.caps?.audioKind === 'tts' ? 'Écris le texte à lire' : model.caps?.audioKind === 'music' ? 'Décris la musique à générer' : model.caps?.audioKind === 'sfx' ? 'Décris le son à générer' : 'Écris une consigne';
        return fail(`${hint} dans le compositeur.`, 'info', () => focusComposer(0));
      }
      const a = analyse(model, items, params, st);
      if (a?.errors.length) return fail(a.errors.length === 1 ? a.errors[0] : `Génération bloquée : ${a.errors.join(' · ')}`, 'error');
    } else {
      const a = assemblePrompt(node.data.prompt, inputs);
      prompt = a.prompt; refs = a.refs;
      if (!prompt.trim()) return fail('Écris un prompt ou relie un nœud texte.', 'info', () => focusComposer(0));
      const imgs = inputs.filter((i) => i.kind === 'image' && i.assetId).length;
      const missing = [...new Set([...String(node.data.prompt || '').matchAll(/@Image(\d+)/gi)].map((m) => Number(m[1])).filter((n) => n > imgs))];
      if (missing.length && opts.agent) return { error: `Le prompt cite ${missing.map((n) => `@Image${n}`).join(', ')}, mais ${imgs ? `seulement ${imgs} image${imgs > 1 ? 's sont reliées' : ' est reliée'}` : 'aucune image n’est reliée'} : relie l’image (connect) ou corrige le prompt, puis relance generate.` };
      if (missing.length && !(await confirmDialog({ title: 'Image citée mais non reliée', message: `Le prompt cite ${missing.map((n) => `@Image${n}`).join(', ')}, mais ${imgs ? `seulement ${imgs} image${imgs > 1 ? 's sont reliées' : ' est reliée'}` : 'aucune image n’est reliée'} : le modèle ne la recevra pas. Relie l’image, ou lance quand même.`, confirmLabel: 'Lancer quand même', ...(opts.forceConfirm ? { initialFocus: 'cancel' } : {}) }))) return { cancelled: true };
    }
    const empties = inputs.filter((i) => i.kind !== 'text' && !i.assetId);
    // never generate while ignoring a connected reference on the agent's behalf: it is told, and fixes it
    if (empties.length && opts.agent) return { error: `Référence vide : ${empties.map((i) => `@${i.tag} (« ${i.node?.data?.title || i.node?.id} »)`).join(', ')} n’a pas encore de fichier. Génère-la et attends-la (wait_jobs), ou retire le lien, puis relance generate.` };
    if (empties.length) toast(`${empties.map((i) => `@${i.tag}`).join(', ')} vide : ignoré.`, 'info');
    const vc = kind === 'video' ? videoCostRef.current : null;
    const cost = vc && model.provider !== 'demo' ? { amount: vc.amount, label: `${fmtMoney(vc.amount, model.price?.unit || 'cr')}${vc.refSec ? ` (dont ${vc.refSec} s de vidéo de référence)` : ''}`, ...(vc.unknownRefSurcharge && vc.refSec ? { extraUnknown: true } : {}) } : estimate(model, params);
    const before = { status: node.data.status, statusText: node.data.statusText || '', error: node.data.error || null, jobId: node.data.jobId };
    let started = false;
    sendingRef.current.add(nodeId);
    try {
      const job = await launchJob({ kind, modelId: model.id, prompt, params, refs, canvasId: doc.id, nodeId: node.id, clientRequestId: uid('rq') }, {
        model, cost, detail: `${(kind === 'video' || (kind === 'audio' && params.seconds)) ? `, ${params.seconds} s` : ''}${opts.reason ? ` — ${opts.reason}` : ''}`, forceConfirm: !!opts.forceConfirm,
        budgetLeft: Number.isFinite(opts.budgetLeft) ? opts.budgetLeft : null, signal: opts.signal || null,
        onStart: () => {
          started = true;
          prefs.set(`canvas.model.${kind}`, model.id);
          if (kind !== 'text') prefs.set(`canvas.params.${kind}`, params);
          // jobId cleared: until the server answers, the poller must not read the previous (finished) job.
          patchData(node.id, { status: 'queued', statusText: 'Envoi…', error: null, progress: 0, jobId: null, sentAt: Date.now(), modelId: model.id, params, modelLabel: model.label });
        },
      });
      if (!job) { if (started) patchData(node.id, before); return { cancelled: true }; } // cancelled in a confirmation
      patchData(node.id, { jobId: job.id, status: job.status, statusText: job.statusText });
      return { jobId: job.id, status: job.status, model: model.label, cost: cost?.amount ?? null };
    } catch (e) {
      if (e.status === 0 && started) {
        patchData(node.id, { status: 'queued', statusText: 'Serveur injoignable — vérification…', error: null });
        toast('Serveur local injoignable : si la génération est bien arrivée, elle reprendra ici toute seule ; sinon ce nœud passera en erreur dans une minute. Ne relance pas tout de suite (double facturation).', 'error', 10000);
        return { error: e.message };
      }
      patchData(node.id, { status: 'error', error: e.message, statusText: '' });
      toast(e.message, 'error');
      return { error: e.message };
    } finally { sendingRef.current.delete(nodeId); }
  }, [doc.id, patchData]);

  // Poll the jobs of busy nodes and apply their results (also after a reload or a « Vérifier »).
  // Guards: one request at a time; a result is applied only while the node still points to that job, and
  // each finished job is applied to a node once.
  const pollBusy = useRef(false);
  const pollWait = useRef(Promise.resolve()); // the poll in progress (awaited by syncJobsNow)
  const appliedJobs = useRef(new Set());
  const pollTick = useRef(0);
  // force: also the failed nodes, now (the agent syncs before chaining on a result it has just waited for).
  const pollRef = useRef(null);
  pollRef.current = async (force = false) => {
    if (pollBusy.current) return;
    pollBusy.current = true;
    let release; pollWait.current = new Promise((r) => { release = r; });
    try { await pollJobs(force); } finally { pollBusy.current = false; release(); }
  };
  async function pollJobs(force) {
    const tick = ++pollTick.current;
    const all = nodesRef.current;
    const active = all.filter((n) => n.data?.jobId && busyStatus(n.data.status));
    // A failed node can be followed again after « Vérifier » (here or in the history): looked at every ~30 s.
    const failed = force || tick % 12 === 1 ? all.filter((n) => n.data?.jobId && n.data.status === 'error') : [];
    // Busy without a job id: the request never reached the server, or the canvas was left before its answer.
    const orphans = all.filter((n) => !n.data?.jobId && busyStatus(n.data?.status) && !sendingRef.current.has(n.id));
    if (!active.length && !failed.length && !orphans.length) return;
    let jobs = []; let recent = [];
    try {
      const ids = [...new Set([...active, ...failed].map((n) => n.data.jobId))];
      if (ids.length) jobs = await API.jobs({ ids: ids.join(',') });
      if (orphans.length) recent = await API.jobs({ canvasId: doc.id, limit: 200 });
    } catch { return; }
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const now = Date.now();
    const patches = new Map(); const created = []; const newEdges = []; let rects = []; let finished = 0; let adopted = 0;
    const guard = (jobId, fn) => (cur) => (cur.jobId === jobId ? fn(cur) : null); // the node moved on: ignore
    const onCanvas = new Set(all.flatMap((n) => (n.data?.outputs || []).map((o) => o.id))); // never place a result twice
    for (const n of orphans) {
      const sentAt = n.data.sentAt || 0;
      // Only a job sent at that moment (or, for old canvases without sentAt, one still running) belongs to this node.
      const j = recent.filter((x) => x.nodeId === n.id && (sentAt ? x.createdAt >= sentAt - 5000 : busyStatus(x.status))).sort((a, b) => b.createdAt - a.createdAt)[0];
      if (j) { adopted++; patches.set(n.id, (cur) => (!cur.jobId && busyStatus(cur.status) ? { jobId: j.id } : null)); }
      else if (now - sentAt > ORPHAN_GRACE) {
        adopted++;
        patches.set(n.id, (cur) => (!cur.jobId && busyStatus(cur.status) ? { status: 'error', statusText: '', progress: 0, error: 'Interrompu avant d’arriver au serveur (page quittée ou serveur fermé) : relance si besoin.' } : null));
      }
    }
    for (const n of all) {
      const d = n.data; const j = d?.jobId && byId.get(d.jobId);
      if (!j) continue;
      if (d.status === 'error') {
        if (busyStatus(j.status)) { // resumed: follow it again
          appliedJobs.current.delete(`${j.id}:${n.id}`);
          patches.set(n.id, guard(j.id, () => ({ status: j.status, progress: j.progress, statusText: j.statusText, error: null })));
          continue;
        }
        if (j.status !== 'done') continue; // still failed
      } else if (!busyStatus(d.status)) continue;
      if (j.status === 'done' || j.status === 'error') {
        const key = `${j.id}:${n.id}`;
        if (appliedJobs.current.has(key)) continue;
        appliedJobs.current.add(key);
        finished++;
      }
      if (j.status === 'error') {
        toast(`${d.title} : ${j.error}`, 'error', 8000);
        patches.set(n.id, guard(j.id, () => ({ status: 'error', statusText: '', error: j.error })));
      } else if (j.status === 'done' && n.type === 'text') {
        patches.set(n.id, guard(j.id, (cur) => ({ status: 'done', progress: 100, statusText: '', error: null, text: j.text || '', textAt: now, versions: cur.text?.trim() && cur.text !== j.text ? [...(cur.versions || []), cur.text].slice(-20) : cur.versions || [] })));
      } else if (j.status === 'done') {
        if (j.partial) toast(`${d.title} : ${j.partial}`, 'error', 10000);
        const outs = (j.outputs || []).filter((o) => !o.missing).map((o) => ({ ...outputFromAsset(o), addedAt: now }));
        patches.set(n.id, guard(j.id, (cur) => {
          const have = new Set((cur.outputs || []).map((o) => o.id));
          const add = outs.slice(0, 1).filter((o) => !have.has(o.id));
          return { status: 'done', progress: 100, statusText: '', error: null, outputs: [...(cur.outputs || []), ...add], current: add.length ? (cur.outputs || []).length : cur.current };
        }));
        const extra = outs.slice(1).filter((o) => !onCanvas.has(o.id));
        if (extra.length) {
          const s = siblingNodes(n, extra, d.title || KIND_LABEL[n.type], rects, now);
          created.push(...s.nodes); newEdges.push(...s.edges); rects = s.rects;
        }
      } else if (j.status !== d.status || j.progress !== d.progress || j.statusText !== d.statusText) {
        patches.set(n.id, guard(j.id, () => ({ status: j.status, progress: j.progress, statusText: j.statusText })));
      }
    }
    if (!patches.size && !created.length) return;
    // committed at once (flushSync): the agent may chain on a result right after this poll
    flushSync(() => {
      setNodes((ns) => [...ns.map((n) => {
        const p = patches.get(n.id);
        const next = p && p(n.data);
        return next ? { ...n, data: { ...n.data, ...next } } : n;
      }), ...created]);
      if (newEdges.length) setEdges((es) => [...es, ...newEdges]);
    });
    if (finished || adopted) markDirty();
    if (finished) window.dispatchEvent(new Event('videowise:jobs-finished')); // refresh the credit widgets
    if (created.length) toast(`${created.length + 1} images : chacune a son propre nœud.`, 'success', 3500);
  }
  useEffect(() => { const t = setInterval(() => pollRef.current?.(), 2500); return () => clearInterval(t); }, []);
  // Applies at once the results of finished generations (the agent chains right after its own wait_jobs,
  // while this editor may still be waiting for its next poll, much slower in a background tab).
  const syncJobsNow = useCallback(async () => {
    if (pollBusy.current) await pollWait.current; // a poll in flight may have fetched too early: let it end, then look again
    await pollRef.current?.(true);
  }, []);

  async function enhance(nodeId) {
    const node = nodesRef.current.find((n) => n.id === nodeId);
    if (!node) return;
    if (!node.data.prompt?.trim()) { toast('Écris d’abord une idée dans le compositeur.', 'info'); return; }
    setEnhancing(true);
    try {
      const r = await API.assist({ mode: 'enhance', text: node.data.prompt, kind: node.type });
      patchData(nodeId, { prompt: r.text }, true);
      toast(`Prompt réécrit par ${r.model}`, 'success');
    } catch (e) { toast(e.message, 'error'); } finally { setEnhancing(false); }
  }
  async function storyboard(nodeId, shots) {
    const node = nodesRef.current.find((n) => n.id === nodeId);
    if (!node) return;
    const inputs = collectInputs(node.id, nodesRef.current, edgesRef.current);
    const idea = [...inputs.filter((i) => i.kind === 'text').map((i) => i.text), node.data.text, node.data.prompt].filter((x) => x?.trim()).join('\n\n');
    if (!idea.trim()) { toast('Écris d’abord l’idée ou l’histoire dans le nœud texte.', 'info'); return; }
    if (busyStatus(node.data.status) || sendingRef.current.has(nodeId)) { toast('Ce nœud travaille déjà : attends la fin.', 'info'); return; }
    sendingRef.current.add(nodeId);
    patchData(nodeId, { status: 'running', statusText: `Découpage en ${shots} plans…`, error: null, jobId: null, sentAt: Date.now() });
    try {
      const textModel = pickModel(getState().catalog, 'text', node.data.modelId, getState().settings?.defaults);
      const r = await API.assist({ mode: 'storyboard', text: idea, shots, modelId: textModel?.id });
      record();
      const p = absPos(node); const { w } = nodeSize(node);
      const imgData = newNodeData('image');
      const cols = r.shots.length <= 4 ? r.shots.length : Math.ceil(r.shots.length / 2);
      const nw = widthFor('image', imgData.params?.ratio || '16:9');
      const [rw, rh] = String(imgData.params?.ratio || '16:9').split(':').map(Number);
      const nh = Math.round((nw * rh) / rw) + 90;
      const gw = cols * (nw + 50) + 70; const gh = Math.ceil(r.shots.length / cols) * (nh + 70) + 90;
      const group = makeNode('group', freeSpot(p.x + w + 160, p.y, gw, gh, 'right'), { title: `Storyboard · ${r.shots.length} plans` }, { width: gw, height: gh });
      const created = r.shots.map((s, i) => ({ ...makeNode('image', { x: 40 + (i % cols) * (nw + 50), y: 70 + Math.floor(i / cols) * (nh + 70) }, { ...imgData, title: `${i + 1}. ${s.title}`, prompt: s.prompt }), parentId: group.id }));
      setNodes((ns) => [group, ...ns.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, status: 'done', statusText: '' } } : n)), ...created]);
      markDirty();
      toast(`${r.shots.length} plans créés par ${r.model} : sélectionne chaque nœud pour générer son image.`, 'success', 6000);
    } catch (e) {
      patchData(nodeId, { status: 'error', statusText: '', error: e.message });
      toast(e.message, 'error');
    } finally { sendingRef.current.delete(nodeId); }
  }

  // ------------------------------------------------------------ graph edits
  // React Flow 13 hands over a Changeset (iterable, no .some): a TypeError here used to cut its own drag,
  // delete and selection handlers short, and moves/deletions were never autosaved.
  const onNodesChange = useCallback((changes) => {
    onNodesChangeBase(changes);
    for (const c of changes) if (c.type !== 'select' && !(c.type === 'dimensions' && !c.resizing)) { markDirty(); break; }
  }, [onNodesChangeBase, markDirty]);
  const onEdgesChange = useCallback((changes) => {
    onEdgesChangeBase(changes);
    for (const c of changes) if (c.type !== 'select') { markDirty(); break; }
  }, [onEdgesChangeBase, markDirty]);
  const isValidConnection = useCallback((c) => {
    if (c.source === c.target) return false;
    const t = nodesRef.current.find((n) => n.id === c.target);
    const s = nodesRef.current.find((n) => n.id === c.source);
    if (!t || !s || t.type === 'group' || s.type === 'group') return false;
    return !edgesRef.current.some((e) => e.source === c.source && e.target === c.target);
  }, []);
  const onConnect = useCallback((c) => { record(); setEdges((es) => addEdge({ ...c, id: uid('e'), type: 'flow' }, es)); markDirty(); }, [record, markDirty, setEdges]);
  // Link dropped on empty space: propose to create the node there.
  const onConnectEnd = useCallback((event, state) => {
    if (state.isValid || !state.fromNode) return;
    if (event.target?.closest?.('.react-flow__node')) return;
    const pt = 'changedTouches' in event ? event.changedTouches[0] : event;
    const fromId = state.fromNode.id; const fromTarget = state.fromHandle?.type === 'target';
    const pos = rf.screenToFlowPosition({ x: pt.clientX, y: pt.clientY });
    const make = (type) => {
      const n = addNode(type, { x: fromTarget ? pos.x - 340 : pos.x, y: pos.y - 60 });
      if (fromTarget) connect(n.id, fromId); else connect(fromId, n.id);
    };
    setMenu({ point: { x: pt.clientX, y: pt.clientY }, items: [{ title: fromTarget ? 'Créer une entrée reliée' : 'Créer un nœud relié' }, { icon: Type, label: 'Texte', onClick: () => make('text') }, { icon: ImageIcon, label: 'Image', onClick: () => make('image') }, { icon: Video, label: 'Vidéo', onClick: () => make('video') }] });
  }, [addNode, rf]);
  // Delete / Backspace while a dialog, the library or the viewer is open must not remove canvas nodes behind it.
  const onBeforeDelete = useCallback(async () => { if (overlayOpen()) return false; record(); return true; }, [record]);
  const removeEdge = useCallback((id) => { record(); setEdges((es) => es.filter((e) => e.id !== id)); markDirty(); }, [record, markDirty, setEdges]);
  // Role of a reference link (stored on the edge, shown on it).
  const setEdgeRole = useCallback((id, role) => {
    record();
    setEdges((es) => es.map((e) => { if (e.id !== id) return e; const src = nodesRef.current.find((n) => n.id === e.source); return { ...e, data: { ...e.data, role, kind: src?.type } }; }));
    markDirty();
  }, [record, markDirty, setEdges]);
  // Mention name (@Rayane) of a node: unique on the canvas and among continuity sheets.
  const setAlias = useCallback((id, alias) => {
    const a = String(alias || '').trim();
    if (a) {
      const low = a.toLowerCase();
      const clash = nodesRef.current.find((n) => n.id !== id && String(n.data?.alias || '').toLowerCase() === low);
      if (clash) { toast(`@${a} est déjà le nom de « ${clash.data.title} » sur ce canevas.`, 'error'); return; }
      const sh = sheetsRef.current.find((x) => String(x.alias || '').toLowerCase() === low || `voix${String(x.alias || '').toLowerCase()}` === low);
      if (sh) { toast(`@${a} est déjà utilisé par la fiche « ${sh.name} » (Continuité).`, 'error'); return; }
    }
    patchData(id, { alias: a }, true);
  }, [patchData]);
  const focusNode = useCallback((id) => {
    const n = nodesRef.current.find((x) => x.id === id); if (!n) return;
    const p = absPos(n); const sz = nodeSize(n);
    rf.setCenter(p.x + sz.w / 2, p.y + sz.h / 2, { zoom: Math.max(0.6, rf.getZoom()), duration: 350 });
  }, [rf]);

  function selectionWithChildren() {
    const ns = nodesRef.current;
    const ids = new Set(ns.filter((n) => n.selected).map((n) => n.id));
    for (const n of ns) if (n.parentId && ids.has(n.parentId)) ids.add(n.id);
    return ns.filter((n) => ids.has(n.id));
  }
  function copyData() {
    const sel = selectionWithChildren();
    if (!sel.length) return null;
    const ids = new Set(sel.map((n) => n.id));
    return { fkmCanvas: 1, nodes: sel.map(cleanNode), edges: edgesRef.current.filter((e) => ids.has(e.source) && ids.has(e.target)).map(cleanEdge), incoming: edgesRef.current.filter((e) => !ids.has(e.source) && ids.has(e.target)).map(cleanEdge) };
  }
  function pasteData(data, at) {
    if (!data?.nodes?.length) return;
    record();
    const map = new Map(data.nodes.map((n) => [n.id, uid(n.type.slice(0, 3))]));
    const curById = new Map(nodesRef.current.map((n) => [n.id, n]));
    const absOf = (n) => { if (n.parentId && !map.has(n.parentId)) { const g = curById.get(n.parentId); if (g) return { x: n.position.x + g.position.x, y: n.position.y + g.position.y }; } return n.position; };
    const tops = data.nodes.filter((n) => !n.parentId || !map.has(n.parentId));
    const minX = Math.min(...tops.map((n) => absOf(n).x)); const minY = Math.min(...tops.map((n) => absOf(n).y));
    const off = at ? { x: at.x - minX, y: at.y - minY } : { x: 40, y: 40 };
    const fresh = data.nodes.map((n) => {
      const running = ['queued', 'running'].includes(n.data?.status);
      const inCopiedGroup = !!(n.parentId && map.has(n.parentId));
      const a = absOf(n);
      const o = {
        ...n, id: map.get(n.id), selected: !inCopiedGroup,
        position: inCopiedGroup ? n.position : { x: a.x + off.x, y: a.y + off.y },
        data: { ...n.data, ...(running ? { status: n.data.outputs?.length ? 'done' : 'idle', jobId: undefined, statusText: '', progress: 0 } : {}) },
      };
      // A mention name (@Rayane) stays unique on the canvas: the copy is renamed only if the user chooses to.
      if (o.data.alias && nodesRef.current.some((x) => String(x.data?.alias || '').toLowerCase() === o.data.alias.toLowerCase())) { const { alias, ...rest } = o.data; o.data = rest; }
      if (inCopiedGroup) o.parentId = map.get(n.parentId); else { delete o.parentId; delete o.extent; }
      return o;
    });
    setNodes((ns) => parentsFirst([...ns.map((n) => (n.selected ? { ...n, selected: false } : n)), ...fresh]));
    const here = new Set(nodesRef.current.map((n) => n.id)); // sources outside the copy, still on this canvas
    const incoming = (data.incoming || []).filter((e) => here.has(e.source) && map.has(e.target)).map((e) => ({ ...e, id: uid('e'), target: map.get(e.target), selected: false }));
    setEdges((es) => [...es, ...(data.edges || []).filter((e) => map.has(e.source) && map.has(e.target)).map((e) => ({ ...e, id: uid('e'), source: map.get(e.source), target: map.get(e.target), selected: false })), ...incoming]);
    markDirty();
  }
  const duplicate = () => { const d = copyData(); if (d) pasteData(d); };
  function deleteSelection() {
    const sel = nodesRef.current.filter((n) => n.selected);
    const selE = edgesRef.current.filter((e) => e.selected);
    if (sel.length || selE.length) rf.deleteElements({ nodes: sel.map((n) => ({ id: n.id })), edges: selE.map((e) => ({ id: e.id })) });
  }
  function groupSelection() {
    const sel = nodesRef.current.filter((n) => n.selected && !n.parentId && n.type !== 'group');
    if (sel.length < 2) { toast('Sélectionne au moins deux nœuds à grouper.', 'info'); return; }
    record();
    const b = rf.getNodesBounds(sel.map((n) => n.id));
    const pad = 40;
    const g = makeNode('group', { x: b.x - pad, y: b.y - pad - 30 }, {}, { width: b.width + pad * 2, height: b.height + pad * 2 + 30 });
    const ids = new Set(sel.map((n) => n.id));
    setNodes((ns) => parentsFirst([{ ...g, selected: true }, ...ns.map((n) => (ids.has(n.id) ? { ...n, selected: false, parentId: g.id, position: { x: n.position.x - g.position.x, y: n.position.y - g.position.y } } : n))]));
    markDirty();
  }
  function ungroupSelection() {
    const groups = nodesRef.current.filter((n) => n.type === 'group' && (n.selected || nodesRef.current.some((c) => c.selected && c.parentId === n.id)));
    if (!groups.length) { toast('Sélectionne un groupe.', 'info'); return; }
    record();
    const gmap = new Map(groups.map((g) => [g.id, g]));
    setNodes((ns) => ns.filter((n) => !gmap.has(n.id)).map((n) => {
      if (!gmap.has(n.parentId)) return n;
      const g = gmap.get(n.parentId);
      const { parentId, extent, ...rest } = n;
      return { ...rest, position: { x: n.position.x + g.position.x, y: n.position.y + g.position.y } };
    }));
    markDirty();
  }
  async function clearCanvas() {
    if (!nodesRef.current.length) return;
    const ok = await confirmDialog({ title: 'Vider le canevas ?', message: 'Tous les nœuds et liens seront retirés (Ctrl Z pour annuler). Les fichiers restent disponibles dans la bibliothèque.', confirmLabel: 'Vider', danger: true });
    if (!ok) return;
    record(); setNodes([]); setEdges([]); markDirty();
  }
  const setCurrent = useCallback((id, idx) => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, current: clamp(idx, 0, (n.data.outputs?.length || 1) - 1) } } : n)));
    markDirty();
  }, [setNodes, markDirty]);
  // Presets (kind 'image' or 'video'): each selected image → a new linked node of that kind, prompt ready to edit
  // (for a video, the image is the start frame); an empty node of that kind → its prompt is filled; a finished video
  // → a new video from its start image; nothing usable → a new node to link to a start image. Then the user edits,
  // picks the model and generates.
  const hasOutput = (n) => { const o = currentOutput(n); return !!o && !o.missing; };
  function presetPlan(kind, all = nodesRef.current) {
    const sel = all.filter((n) => n.selected);
    let sources = sel.filter((n) => n.type === 'image' && hasOutput(n));
    let fromVideo = null;
    if (!sources.length && kind === 'video' && sel.length === 1 && sel[0].type === 'video' && hasOutput(sel[0])) {
      const img = collectInputs(sel[0].id, all, edgesRef.current).find((i) => i.kind === 'image' && i.assetId);
      if (img) { sources = [img.node]; fromVideo = sel[0]; } // a video is never sent as a reference: reuse its start image
    }
    const target = !sources.length && sel.length === 1 && sel[0].type === kind && !hasOutput(sel[0]) ? sel[0] : null;
    return { sources, fromVideo, target };
  }
  // First selected image or video with a result: offered as the example of a preset card.
  const selectedMediaOf = (list) => {
    const n = list.find((x) => x.selected && (x.type === 'image' || x.type === 'video') && hasOutput(x));
    const o = n && currentOutput(n);
    return o ? { assetId: o.id, url: o.kind === 'image' ? thumbOf(o) : o.url, kind: o.kind, title: n.data.title } : null;
  };
  function applyPreset(preset, kind = 'image') {
    const p = { ...preset, prompt: placeText(preset.prompt, getState().settings?.place) }; // the user's place in people / trees presets
    const all = nodesRef.current;
    const { sources, target } = presetPlan(kind, all);
    const base = newNodeData(kind);
    const { catalog: cat, settings: st } = getState();
    const model = pickModel(cat, kind, base.modelId, st?.defaults);
    const ratioOf = (o) => (p.ratio && p.ratio !== 'same' ? p.ratio : nearestRatio(o?.width, o?.height, model?.caps?.ratios) || base.params?.ratio || (kind === 'video' ? '16:9' : '1:1'));
    const paramsFor = (o, prev) => ({ ...(prev || base.params || {}), ratio: ratioOf(o), ...(kind === 'video' && p.seconds ? { seconds: p.seconds } : {}) });
    const title = p.label || p.name;
    const after = kind === 'video' ? 'vérifie le prompt et la durée, choisis le modèle vidéo puis Générer.' : 'ajuste le prompt si besoin, choisis le modèle puis Générer.';
    if (sources.length) {
      record();
      const created = []; const links = []; const rects = [];
      for (const src of sources) {
        const at = absPos(src); const { w } = nodeSize(src);
        const params = paramsFor(currentOutput(src));
        const nw = widthFor(kind, params.ratio);
        const [rw, rh] = String(params.ratio).split(':').map(Number);
        const nh = Math.round((nw * rh) / rw) + 90;
        const spot = freeSpot(at.x + w + 120, at.y, nw, nh, 'down', rects);
        rects.push({ x: spot.x, y: spot.y, w: nw, h: nh });
        const n = makeNode(kind, spot, { ...base, title, prompt: p.prompt, params, presetId: p.id }, { width: nw });
        created.push(n);
        links.push({ id: uid('e'), source: src.id, target: n.id, type: 'flow' });
      }
      const last = created[created.length - 1];
      setNodes((ns) => [...ns.map((x) => (x.selected ? { ...x, selected: false } : x)), ...created.map((n) => ({ ...n, selected: n.id === last.id }))]);
      setEdges((es) => [...es, ...links]);
      markDirty(); focusComposer(160);
      toast(created.length > 1 ? `${created.length} nœuds « ${title} » créés : ${after}` : `« ${title} » prêt : ${after}`, 'success', 4500);
      return;
    }
    if (target) {
      const firstImg = collectInputs(target.id, all, edgesRef.current).find((i) => i.kind === 'image' && i.assetId);
      const o = firstImg && currentOutput(firstImg.node);
      patchData(target.id, { prompt: p.prompt, presetId: p.id, params: paramsFor(o, target.data.params) }, true);
      select(target.id, true);
      if (!firstImg) toast(`Relie une image de départ à ce nœud (bouton Références du compositeur) : le préréglage ${kind === 'video' ? 'anime' : 'transforme'} @Image1.`, 'info', 5500);
      return;
    }
    addNode(kind, null, { title, prompt: p.prompt, presetId: p.id, params: paramsFor(null) });
    focusComposer(160);
    toast(`Nœud ${kind === 'video' ? 'vidéo ' : ''}créé : relie-lui une image de départ (bouton Références) — ce préréglage ${kind === 'video' ? 'anime' : 'transforme'} @Image1.`, 'info', 5500);
  }

  // Image edit actions ("Modifier l'image" menu): create a NEW linked node (image edit, or video for
  // "Photo parlante") with this image as @Image1 reference and the action's prompt; never auto-generates.
  function applyImageEdit(nodeId, action) {
    const src = nodesRef.current.find((n) => n.id === nodeId);
    const o = currentOutput(src);
    if (!src || src.type !== 'image' || !o || o.missing) { toast('Image indisponible pour cette modification.', 'error'); return; }
    const kind = action.kind === 'video' ? 'video' : 'image';
    const base = newNodeData(kind);
    const { catalog: cat, settings: st } = getState();
    const model = pickModel(cat, kind, base.modelId, st?.defaults);
    let ratio = action.ratio && action.ratio !== 'same' ? action.ratio : nearestRatio(o.width, o.height, model?.caps?.ratios) || base.params?.ratio || (kind === 'video' ? '16:9' : '1:1');
    if (model?.caps?.ratios?.length && !model.caps.ratios.includes(ratio)) ratio = nearestRatio(o.width, o.height, model.caps.ratios) || model.caps.ratios[0];
    const params = { ...(base.params || {}), ratio };
    if (kind === 'image' && action.resolution === 'max') {
      const nums = (model?.caps?.resolutions || []).filter((r) => /^\d+K$/i.test(r)).sort((a, b) => parseInt(b) - parseInt(a));
      if (nums[0]) params.resolution = nums[0];
    }
    if (kind === 'video') { const sec = model?.caps?.seconds; if (sec?.def) params.seconds = sec.def; }
    const title = action.title || action.label;
    addConnected(nodeId, kind, { title, prompt: action.prompt, params, presetId: `edit-${action.id}` });
    toast(action.custom
      ? `« ${title} » : nœud créé — écris la modification dans le prompt puis clique Générer.`
      : `« ${title} » : nœud créé relié à l’image — vérifie le prompt puis clique Générer.`, 'success', 4800);
  }

  // Result of the image editor (double-click lightbox: crop + markup): upload the flattened PNG as a new
  // canvas asset. « send » also creates a linked image node ready to generate with the edited image as @Image1.
  async function handleEditedImage(sourceNodeId, file, info) {
    try {
      const a = await API.upload(file, { canvasId: doc.id });
      record();
      const src = nodesRef.current.find((n) => n.id === sourceNodeId);
      const anchor = src ? absPos(src) : { x: 0, y: 0 };
      const sz = src ? nodeSize(src) : { w: 320 };
      const rects = [];
      const epos = freeSpot(anchor.x + sz.w + 120, anchor.y, 320, 300, 'down', rects);
      const enode = nodeFromAsset(a, epos);
      enode.data = { ...enode.data, title: info.annotated ? 'Image annotée' : info.cropped ? 'Image recadrée' : 'Image modifiée' };
      rects.push({ x: epos.x, y: epos.y, w: enode.width || 320, h: 300 });
      let gen = null; let edge = null;
      if (info.action === 'send') {
        const base = newNodeData('image');
        const { catalog: cat, settings: st } = getState();
        const model = pickModel(cat, 'image', base.modelId, st?.defaults);
        const ratio = nearestRatio(a.width, a.height, model?.caps?.ratios) || base.params?.ratio || '1:1';
        const gw = widthFor('image', ratio);
        const [rw, rh] = String(ratio).split(':').map(Number);
        const gh = Math.round((gw * (rh || 1)) / (rw || 1)) + 70;
        const gspot = freeSpot(epos.x + (enode.width || 320) + 120, epos.y, gw, gh, 'down', rects);
        gen = makeNode('image', gspot, { ...base, title: 'Envoi au modèle', prompt: info.annotated ? 'En tenant compte des annotations ajoutées sur @Image1 : ' : 'Modifie @Image1 : ', params: { ...base.params, ratio } }, { width: gw });
        edge = { id: uid('e'), source: enode.id, target: gen.id, type: 'flow' };
      }
      const added = [enode, ...(gen ? [gen] : [])];
      setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), ...added.map((n) => ({ ...n, selected: gen ? n.id === gen.id : n.id === enode.id }))]);
      if (edge) setEdges((es) => [...es, edge]);
      markDirty();
      setLightbox(null);
      if (gen) { focusComposer(200); toast('Image modifiée envoyée au modèle : vérifie le prompt puis clique Générer.', 'success', 4800); }
      else toast('Image modifiée ajoutée au canevas.', 'success', 4500);
    } catch (e) { toast(e.message, 'error'); throw e; }
  }

  // Capture an image from the video open in the lightbox (current playback time): ffmpeg frame -> new
  // derived asset -> a normal image node on the canvas (ready to edit, annotate, use as reference…).
  async function handleVideoCapture(sourceNodeId, assetId, t) {
    const time = Math.max(0, Number(t) || 0);
    const a = await API.derive({ op: 'frame', assetId, t: Math.round(time * 100) / 100, canvasId: doc.id });
    record();
    const src = nodesRef.current.find((n) => n.id === sourceNodeId);
    const anchor = src ? absPos(src) : { x: 0, y: 0 };
    const sz = src ? nodeSize(src) : { w: 320 };
    const rects = [];
    const spot = freeSpot(anchor.x + sz.w + 120, anchor.y, 320, 260, 'down', rects);
    const n = nodeFromAsset(a, spot);
    const label = `${Math.floor(time / 60)}:${String(Math.floor(time % 60)).padStart(2, '0')}`;
    n.data = { ...n.data, source: 'derived', title: `Image vidéo (${label})` };
    setNodes((ns) => [...ns.map((x) => ({ ...x, selected: false })), { ...n, selected: true }]);
    markDirty();
    setLightbox(null);
    toast(`Image capturée à ${label} — ajoutée au canevas : tu peux la modifier, l’annoter, la télécharger ou l’utiliser comme référence.`, 'success', 4800);
    return n;
  }

  // Prévis 3D (Three.js) exported as an MP4 asset: place it as a regular video node, ready to be
  // linked as @Video1 (motion / camera reference) with character and location images.
  function handlePrevizDone(asset, sp) {
    record();
    const c = centerPos();
    const n = nodeFromAsset(asset, freeSpot(c.x, c.y, 340, 280));
    const title = sp?.title && sp.title !== 'Prévis 3D' ? `Prévis 3D — ${sp.title}` : 'Prévis 3D';
    n.data = { ...n.data, source: 'derived', previz: true, title: title.slice(0, 120) };
    setPreviz(null);
    setNodes((ns) => [...ns.map((x) => ({ ...x, selected: false })), { ...n, selected: true }]);
    markDirty();
    toast('Prévis 3D exporté en MP4 et ajouté au canevas. Relie-le à un nœud vidéo comme référence (@Video1) avec tes images de personnages et de décor.', 'success', 7000);
  }

  // « Comparer A / B »: the 2 selected image nodes (left one = A), or the last 2 versions of one node.
  const compareItem = (n, o) => ({ ...o, title: n.data.title, meta: [n.data.modelLabel, o.width && `${o.width} × ${o.height}`].filter(Boolean).join(' · ') });
  function compareTargets() {
    const sel = nodesRef.current.filter((n) => n.selected);
    const imgs = sel.filter((n) => n.type === 'image').map((n) => ({ n, o: currentOutput(n) })).filter((x) => x.o && !x.o.missing);
    if (imgs.length === 2) {
      const [p, q] = imgs.map((x) => ({ ...x, at: absPos(x.n) }));
      const [l, r] = p.at.x < q.at.x || (p.at.x === q.at.x && p.at.y <= q.at.y) ? [p, q] : [q, p];
      return [compareItem(l.n, l.o), compareItem(r.n, r.o)];
    }
    if (sel.length === 1 && sel[0].type === 'image') {
      const outs = (sel[0].data.outputs || []).filter((o) => !o.missing);
      if (outs.length >= 2) {
        const cur = clamp(sel[0].data.current ?? outs.length - 1, 0, outs.length - 1);
        const prev = cur > 0 ? cur - 1 : 1;
        const v = (o, i) => ({ ...compareItem(sel[0], o), title: `${sel[0].data.title} · version ${i + 1}` });
        return [v(outs[Math.min(prev, cur)], Math.min(prev, cur)), v(outs[Math.max(prev, cur)], Math.max(prev, cur))];
      }
    }
    return null;
  }
  function openCompare() {
    const t = compareTargets();
    if (t) { setMenu(null); setCompare(t); } else toast('Sélectionne 2 nœuds image (Maj + clic ou rectangle) pour les comparer.', 'info');
  }

  // Split a node holding several images (older canvases, re-generations) into one node per image.
  function splitOutputs(id) {
    const n = nodesRef.current.find((x) => x.id === id);
    const outs = n?.data?.outputs || [];
    if (outs.length < 2) return;
    record();
    const keep = outs[clamp(n.data.current ?? 0, 0, outs.length - 1)];
    const s = siblingNodes(n, outs.filter((o) => o !== keep), n.data.title || KIND_LABEL[n.type]);
    setNodes((ns) => [...ns.map((x) => (x.id === id ? { ...x, data: { ...x.data, outputs: [keep], current: 0 } } : x)), ...s.nodes]);
    setEdges((es) => [...es, ...s.edges]);
    markDirty();
    toast(`${outs.length} images séparées en ${outs.length} nœuds.`, 'success');
  }
  // An image that fails to load is only shown as deleted once the server confirms the file is gone (404):
  // a server restart or a network hiccup must not hide it.
  const markMissing = useCallback(async (id, assetId) => {
    const o = nodesRef.current.find((n) => n.id === id)?.data?.outputs?.find((x) => x.id === assetId);
    if (!o?.url || o.missing) return;
    try { const r = await fetch(o.url, { method: 'HEAD', cache: 'no-store' }); if (r.status !== 404) return; } catch { return; }
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, outputs: (n.data.outputs || []).map((x) => (x.id === assetId ? { ...x, missing: true } : x)) } } : n)));
  }, [setNodes]);
  // « Vérifier » on a failed generation: the server follows the provider task (or the Guagu order) again.
  const recheckNode = useCallback(async (id) => {
    const n = nodesRef.current.find((x) => x.id === id);
    if (!n?.data?.jobId) return;
    try {
      const job = await API.checkJob(n.data.jobId);
      appliedJobs.current.delete(`${job.id}:${id}`);
      setNodes((ns) => ns.map((x) => (x.id === id ? { ...x, data: { ...x.data, status: job.status, statusText: job.statusText || 'Reprise du suivi…', error: null, progress: 0 } } : x)));
      markDirty();
      toast('Suivi relancé : le résultat arrivera dans ce nœud.', 'success');
    } catch (e) { toast(e.message, 'error'); }
  }, [setNodes, markDirty]);
  const onJobRechecked = useCallback((job) => {
    if (!job?.nodeId || job.canvasId !== doc.id) return;
    appliedJobs.current.delete(`${job.id}:${job.nodeId}`);
    setNodes((ns) => ns.map((x) => (x.id === job.nodeId && x.data?.jobId === job.id ? { ...x, data: { ...x.data, status: job.status, statusText: job.statusText || 'Reprise du suivi…', error: null, progress: 0 } } : x)));
    markDirty();
  }, [doc.id, setNodes, markDirty]);
  const restoreTextVersion = useCallback((id, i) => {
    record();
    setNodes((ns) => ns.map((n) => {
      if (n.id !== id) return n;
      const v = [...(n.data.versions || [])];
      const [old] = v.splice(i, 1);
      if (n.data.text?.trim()) v.push(n.data.text);
      return { ...n, data: { ...n.data, text: old, versions: v } };
    }));
    markDirty();
  }, [record, setNodes, markDirty]);
  async function toLibrary(id) {
    const n = nodesRef.current.find((x) => x.id === id);
    const o = currentOutput(n);
    if (!o) return;
    try { await API.patchAsset(o.id, { library: true }); toast('Ajouté à la bibliothèque', 'success'); } catch (e) { toast(e.message, 'error'); }
  }

  // ------------------------------------------------------------ menus
  const addItems = (pos) => [
    { title: 'Ajouter un nœud' },
    { icon: Type, label: 'Texte / prompt', hint: 'Alt 1', onClick: () => addNode('text', pos) },
    { icon: ImageIcon, label: 'Image', hint: 'Alt 2', onClick: () => addNode('image', pos) },
    { icon: Video, label: 'Vidéo', hint: 'Alt 3', onClick: () => addNode('video', pos) },
    { icon: Music, label: 'Audio', hint: 'Alt 4', onClick: () => addNode('audio', pos) },
    'divider',
    { title: 'Fichiers' },
    { icon: Upload, label: 'Importer depuis le PC…', onClick: () => pickFiles((f) => importFiles(f, pos)) },
    { icon: Layers, label: 'Depuis la bibliothèque…', onClick: () => { setLibraryTarget(null); setPanel('library'); } },
  ];
  const plusMenu = useCallback((id, e) => setMenu({
    point: { x: e.clientX, y: e.clientY },
    items: [{ title: 'Créer à partir de ce nœud' }, { icon: Type, label: 'Texte relié', onClick: () => addConnected(id, 'text') }, { icon: ImageIcon, label: 'Image reliée', onClick: () => addConnected(id, 'image') }, { icon: Video, label: 'Vidéo reliée', onClick: () => addConnected(id, 'video') }, { icon: Music, label: 'Audio relié', onClick: () => addConnected(id, 'audio') }],
  }), [addConnected]);
  // ------------------------------------------------------------ multimodal video helpers
  // Model change on a video node: incompatible references are announced, never detached or ignored.
  const changeVideoModel = useCallback(async (nodeId, modelId) => {
    const node = nodesRef.current.find((n) => n.id === nodeId); const { catalog: cat, settings: st } = getState();
    if (!node) return;
    const kind = node.type;
    const m = (cat?.[kind] || []).find((x) => x.id === modelId);
    if (!m) return;
    const items = refItemsFor(node, nodesRef.current, edgesRef.current, kind === 'video' ? sheetsRef.current : []);
    const probs = switchProblems(m, items, defaultParams(kind, m, node.data.params), st);
    if (probs.length && !(await confirmDialog({ title: 'Références incompatibles avec ce modèle', message: `Avec ${m.label} :\n• ${probs.join('\n• ')}\n\nRien ne sera détaché ni ignoré : la génération restera bloquée tant que ces points ne sont pas réglés. Changer de modèle quand même ?`, confirmLabel: 'Changer quand même' }))) return;
    patchData(nodeId, { modelId }, true); prefs.set(`canvas.model.${kind}`, modelId);
  }, [patchData]);
  // « Continuer » : last frame of the clip -> image node -> new video node (first frame + previous scene when accepted).
  const continueScene = useCallback(async (id) => {
    const src = nodesRef.current.find((n) => n.id === id); const o = currentOutput(src);
    if (!src || src.type !== 'video' || !o || o.missing) return { error: 'Ce nœud n’a pas de vidéo terminée.' };
    const { catalog: cat, settings: st } = getState();
    const model = pickModel(cat, 'video', src.data.modelId, st?.defaults);
    toast('Extraction de la dernière image…', 'info', 2500);
    let frame;
    try { frame = await API.derive({ op: 'frame', assetId: o.id, t: 'last', canvasId: doc.id }); } catch (e) { toast(e.message, 'error'); return { error: e.message }; }
    record();
    const p = absPos(src); const { w } = nodeSize(src);
    const imgNode = nodeFromAsset(frame, freeSpot(p.x + w + 110, p.y, 300, 240));
    imgNode.data = { ...imgNode.data, title: `Dernière image — ${src.data.title}`, source: 'derived' };
    const refs = model?.caps?.refs;
    const vidOk = (refs?.video?.max || 0) > 0;
    const castImages = (src.data.cast || []).length > 0;
    const firstOk = roleSupport(model?.caps, 'image', 'first_frame').mode !== 'none' && !(refs?.firstFrameExclusive && castImages);
    const vw = widthFor('video', src.data.params?.ratio);
    const spot = freeSpot(imgNode.position.x + 300 + 110, p.y, vw, Math.round(vw * 0.75) + 60, 'down', [{ x: imgNode.position.x, y: imgNode.position.y, w: 300, h: 240 }]);
    const n = makeNode('video', spot, { ...newNodeData('video'), modelId: src.data.modelId, params: src.data.params, cast: src.data.cast, ...(src.data.audio?.language ? { audio: { language: src.data.audio.language } } : {}), title: `Suite — ${src.data.title}`, prompt: `Suite directe de la scène précédente${vidOk ? ' (@Video1)' : ''}, en partant exactement de sa dernière image (@Image1). ` });
    const typing = isEditable(document.activeElement); // e.g. the agent works while the user types in the chat
    setNodes((ns) => (typing ? [...ns, imgNode, n] : [...ns.map((x) => (x.selected ? { ...x, selected: false } : x)), imgNode, { ...n, selected: true }]));
    setEdges((es) => [...es, { id: uid('e'), source: imgNode.id, target: n.id, type: 'flow', data: { role: firstOk ? 'first_frame' : 'continuity', kind: 'image' } }, ...(vidOk ? [{ id: uid('e'), source: id, target: n.id, type: 'flow', data: { role: 'previous', kind: 'video' } }] : [])]);
    markDirty(); if (!typing) focusComposer(250);
    if (!vidOk) toast(`${model?.label || 'Ce modèle'} n’accepte pas de vidéo de référence : la continuité passe par la dernière image.`, 'info', 6500);
    return { imageNodeId: imgNode.id, videoNodeId: n.id, previousLinked: vidOk };
  }, [doc.id, record, markDirty]);
  // A finished clip as motion / camera reference for a new video node.
  const useAsReference = useCallback((id, role) => {
    const n = addConnected(id, 'video', { prompt: role === 'camera' ? 'Reprends exactement le mouvement de caméra de @Video1 : ' : 'Reprends le mouvement de @Video1 : ' });
    if (n) setEdges((es) => es.map((e) => (e.source === id && e.target === n.id ? { ...e, data: { role, kind: 'video' } } : e)));
  }, [addConnected]);
  // Result of a video tool: a new node next to its source.
  const onDerived = useCallback((asset, info, sourceId) => {
    const src = nodesRef.current.find((n) => n.id === sourceId);
    const p = src ? absPos(src) : centerPos(); const sz = src ? nodeSize(src) : { w: 320, h: 240 };
    const created = addAssetsAsNodes([asset], { position: freeSpot(p.x + sz.w + 100, p.y, 320, 260) });
    if (created?.[0]) patchData(created[0].id, { title: `${info.label}${src ? ` — ${src.data.title}` : ''}`, source: 'derived' });
  }, [patchData]);
  // Right-click on a link: role of the reference for the target video.
  const edgeMenu = useCallback((edge, e) => {
    const src = nodesRef.current.find((n) => n.id === edge.source); const tgt = nodesRef.current.find((n) => n.id === edge.target);
    if (!src || !tgt) return;
    const items = [];
    if (tgt.type === 'video' && REF_ROLES[src.type]) {
      const { catalog: cat, settings: st } = getState();
      const model = pickModel(cat, 'video', tgt.data.modelId, st?.defaults);
      items.push({ title: `Rôle de « ${src.data.title} » pour ${model?.label || 'la vidéo'}` });
      for (const r of REF_ROLES[src.type]) {
        const sup = roleSupport(model?.caps, src.type, r.id);
        items.push({ label: `${(edge.data?.role || 'auto') === r.id ? '✓ ' : ''}${r.label}${sup.mode === 'prompt' ? ' · via prompt' : sup.mode === 'none' ? ' · impossible' : ''}`, disabled: sup.mode === 'none', onClick: () => setEdgeRole(edge.id, r.id) });
      }
      items.push('divider');
    }
    items.push({ icon: Trash2, label: 'Supprimer le lien', danger: true, onClick: () => removeEdge(edge.id) });
    setMenu({ point: { x: e.clientX, y: e.clientY }, items });
  }, [setEdgeRole, removeEdge]);

  const nodeMenu = useCallback((id, e) => {
    const n = nodesRef.current.find((x) => x.id === id);
    if (!n) return;
    if (!n.selected) select(id);
    const o = currentOutput(n);
    // A right-click on an unselected node selects it alone (the new selection is not in nodesRef yet).
    const multi = !!n.selected && nodesRef.current.filter((x) => x.selected).length > 1;
    const canCompare = n.selected ? !!compareTargets() : n.type === 'image' && (n.data.outputs || []).filter((o) => !o.missing).length >= 2;
    const point = { x: e.clientX, y: e.clientY };
    setMenu({
      point,
      items: [
        isGenerator(n) && n.data.source !== 'upload' && n.data.source !== 'derived' && { icon: Sparkles, label: busyStatus(n.data.status) ? 'Génération en cours…' : 'Générer', disabled: busyStatus(n.data.status), onClick: () => generate(id) },
        n.data.status === 'error' && n.data.jobId && { icon: RefreshCw, label: 'Vérifier à nouveau', onClick: () => recheckNode(id) },
        n.type === 'image' && o && !o.missing && { icon: Wand2, label: 'Modifier l’image (IA)…', onClick: () => setImgMenu({ nodeId: id, point }) },
        n.type !== 'group' && { icon: ImageIcon, label: 'Créer une image à partir de…', onClick: () => addConnected(id, 'image') },
        n.type !== 'group' && { icon: Video, label: 'Créer une vidéo à partir de…', onClick: () => addConnected(id, 'video') },
        n.type !== 'group' && { icon: Music, label: 'Créer un audio à partir de…', onClick: () => addConnected(id, 'audio') },
        n.type === 'video' && o && !o.missing && { icon: Clapperboard, label: 'Continuer : créer la scène suivante', onClick: () => continueScene(id) },
        n.type === 'video' && o && !o.missing && { icon: Scissors, label: 'Outils vidéo (images, extraits, son)…', onClick: () => setMm({ type: 'tools', nodeId: id }) },
        n.type === 'video' && o && !o.missing && { icon: Move3d, label: 'Réutiliser son mouvement', onClick: () => useAsReference(id, 'motion') },
        n.type === 'video' && o && !o.missing && { icon: Camera, label: 'Réutiliser son mouvement de caméra', onClick: () => useAsReference(id, 'camera') },
        'divider',
        o && !o.missing && n.type !== 'audio' && { icon: Maximize2, label: 'Voir en grand', onClick: () => setLightbox({ nodeId: id, outputId: o.id }) },
        o && { icon: Download, label: 'Télécharger', onClick: () => download(o.url, o.name) },
        o && { icon: Star, label: 'Ajouter à la bibliothèque', onClick: () => toLibrary(id) },
        canCompare && { icon: Columns2, label: multi ? 'Comparer A / B' : 'Comparer les versions', hint: 'C', onClick: openCompare },
        (n.data.outputs?.length || 0) > 1 && { icon: LayoutGrid, label: `Séparer les ${n.data.outputs.length} images en nœuds`, onClick: () => splitOutputs(id) },
        { icon: Copy, label: 'Dupliquer', hint: 'Ctrl D', onClick: duplicate },
        multi && { icon: Group, label: 'Grouper', hint: 'Ctrl G', onClick: groupSelection },
        (n.type === 'group' || n.parentId) && { icon: Ungroup, label: 'Dégrouper', hint: 'Ctrl Maj G', onClick: ungroupSelection },
        'divider',
        { icon: Trash2, label: 'Supprimer', hint: 'Suppr', danger: true, onClick: deleteSelection },
      ].filter(Boolean),
    });
  }, [select, addConnected, generate, recheckNode, continueScene, useAsReference]);

  // ------------------------------------------------------------ agent tools (this canvas)
  // The agent never writes the canvas file itself: it asks this editor, which stays the only writer.
  // (nameRef: defined with the autosave, always the current canvas name)
  const agentFns = useRef({}); agentFns.current = { generate, continueScene, setAlias, setEdgeRole, focusNode, select, removeEdge, addNode, addAssetsAsNodes, patchData, isValidConnection, record, markDirty, syncJobsNow };
  useEffect(() => registerCanvas({
    canvasId: doc.id,
    name: () => nameRef.current,
    selection: () => nodesRef.current.filter((n) => n.selected).map((n) => ({ id: n.id, title: n.data?.title, type: n.type })),
    handlers: {
      // a: { nodeId } = one node in full (whole prompt, position, its links); { offset } = next page of a big canvas.
      // The result always fits the tool-result limit: long prompts are shortened (promptChars gives the real length) and
      // the links are listed as "source>cible:rôle" — the old output was cut mid-JSON on large canvases (links and last nodes lost).
      read_canvas: async (a = {}) => {
        if (nodesRef.current.some((n) => n.data?.jobId && (busyStatus(n.data.status) || n.data.status === 'error'))) await agentFns.current.syncJobsNow();
        const summ = (n, L = { prompt: 300, text: 400 }, full = false) => {
          const o = currentOutput(n); const d = n.data || {};
          const p = d.prompt ? clipText(d.prompt, full ? 6000 : L.prompt) : null; const t = n.type === 'text' && d.text ? clipText(d.text, full ? 6000 : L.text) : null;
          return { id: n.id, type: n.type, title: d.title, ...(d.alias ? { alias: d.alias } : {}), ...(p ? { prompt: p.value, ...(p.chars ? { promptChars: p.chars } : {}) } : {}), ...(t ? { text: t.value, ...(t.chars ? { textChars: t.chars } : {}) } : {}), ...(d.modelId ? { modelId: d.modelId } : {}), ...(d.params ? { params: d.params } : {}), status: d.source === 'upload' || d.source === 'derived' ? 'fichier' : d.status, ...(o && !o.missing ? { file: { assetId: o.id, kind: o.kind, ...(o.width ? { size: `${o.width}x${o.height}` } : {}), ...(o.duration ? { duration: o.duration } : {}) } } : {}), ...((d.outputs?.length || 0) > 1 ? { versions: d.outputs.length } : {}), ...(d.cast?.length ? { cast: d.cast } : {}), ...(d.audio ? { audio: true } : {}), ...(d.error ? { error: d.error.slice(0, 200) } : {}), ...(d.jobId ? { jobId: d.jobId } : {}), ...(full ? { position: { x: Math.round(n.position.x), y: Math.round(n.position.y) } } : {}) };
        };
        const es = edgesRef.current;
        const line = (e) => ({ source: e.source, target: e.target, ...(e.data?.role ? { role: e.data.role } : {}) });
        if (a.nodeId !== undefined && a.nodeId !== null && a.nodeId !== '') {
          const n = resolveNodeRef(nodesRef.current, a.nodeId);
          if (!n) return { error: nodeRefError(a.nodeId) };
          return { canvas: { id: doc.id, name: nameRef.current }, node: summ(n, undefined, true), links: es.filter((e) => e.source === n.id || e.target === n.id).map((e) => { const l = line(e); return `${l.source}>${l.target}${l.role ? `:${l.role}` : ''}`; }), summary: `« ${n.data?.title || n.id} » en détail` };
        }
        const ns = nodesRef.current.filter((n) => n.type !== 'group');
        const page = fitCanvas({ nodes: ns, edges: es.map(line), summarize: (n, L) => summ(n, L), offset: a.offset });
        return { canvas: { id: doc.id, name: nameRef.current }, ...page, selected: ns.filter((n) => n.selected).map((n) => n.id), summary: `${ns.length} nœuds, ${es.length} liens${page.next !== undefined ? ` (liste partielle : suite à partir de ${page.next})` : ''}` };
      },
      add_node: async (a) => {
        const F = agentFns.current;
        const type = ['image', 'video', 'text', 'audio'].includes(a.type) ? a.type : null;
        if (!type) return { error: 'type invalide (image, video, text ou audio).' };
        const near = a.near && resolveNodeRef(nodesRef.current, a.near);
        let pos;
        if (near) { const p = absPos(near); const sz = nodeSize(near); pos = freeSpot(p.x + sz.w + 120, p.y, 320, 260); } else { const c = centerPos(); pos = freeSpot(c.x, c.y, 320, 260); }
        let node;
        if (a.assetId) {
          let asset; try { asset = await API.asset(a.assetId); } catch (e) { return { error: e.message }; }
          node = F.addAssetsAsNodes([asset], { position: pos })?.[0];
          if (node && a.title) F.patchData(node.id, { title: String(a.title).slice(0, 120) });
        } else {
          const cat = getState().catalog;
          const data = { ...(a.title ? { title: String(a.title).slice(0, 120) } : {}), ...(type === 'text' ? { text: String(a.prompt || '') } : { prompt: String(a.prompt || '') }) };
          if (a.modelId) { const r = resolveModelRef(cat?.[type] || [], a.modelId, `un nœud ${type}`); if (r.error) return { error: r.error }; data.modelId = r.model.id; }
          const params = {}; for (const k of ['ratio', 'seconds', 'resolution', 'count']) if (a[k] !== undefined && a[k] !== null && a[k] !== '') params[k] = k === 'seconds' || k === 'count' ? Number(a[k]) : String(a[k]);
          for (const k of ['voice', 'targetLang']) if (typeof a[k] === 'string' && a[k]) params[k] = a[k];
          for (const k of ['instrumental', 'loop']) if (typeof a[k] === 'boolean') params[k] = a[k];
          if (Object.keys(params).length) data.params = { ...(newNodeData(type).params || {}), ...params };
          node = F.addNode(type, pos, data, { noSelect: true });
        }
        if (!node) return { error: 'Nœud non créé.' };
        agentCreated.add(node.id);
        if (a.alias) F.setAlias(node.id, String(a.alias).replace(/^@/, ''));
        return { nodeId: node.id, summary: `Nœud ${KIND_LABEL[node.type] || node.type} « ${a.title || node.data.title} » créé` };
      },
      update_node: (a) => {
        const F = agentFns.current;
        const n = resolveNodeRef(nodesRef.current, a.nodeId);
        if (!n) return { error: nodeRefError(a.nodeId) };
        const patch = {};
        if (a.title !== undefined) patch.title = String(a.title).slice(0, 120) || n.data.title;
        if (a.prompt !== undefined) { if (n.type === 'text') patch.text = String(a.prompt); else patch.prompt = String(a.prompt); }
        if (a.modelId !== undefined) { const r = resolveModelRef(getState().catalog?.[n.type] || [], a.modelId, `un nœud ${n.type}`); if (r.error) return { error: r.error }; patch.modelId = r.model.id; }
        const params = {}; for (const k of ['ratio', 'seconds', 'resolution', 'count']) if (a[k] !== undefined && a[k] !== null && a[k] !== '') params[k] = k === 'seconds' || k === 'count' ? Number(a[k]) : String(a[k]);
        for (const k of ['voice', 'targetLang']) if (typeof a[k] === 'string' && a[k]) params[k] = a[k];
        for (const k of ['instrumental', 'loop']) if (typeof a[k] === 'boolean') params[k] = a[k];
        if (Object.keys(params).length) patch.params = { ...(n.data.params || {}), ...params };
        if (Array.isArray(a.cast)) patch.cast = a.cast.filter((id) => sheetsRef.current.some((sh) => sh.id === id));
        if (a.audio && typeof a.audio === 'object') patch.audio = a.audio;
        if (Object.keys(patch).length) F.patchData(n.id, patch, true);
        if (a.alias !== undefined) F.setAlias(n.id, String(a.alias || '').replace(/^@/, ''));
        return { ok: true, summary: `« ${patch.title || n.data.title} » modifié` };
      },
      connect: (a) => {
        const F = agentFns.current;
        // source / target: id, @alias or exact title (the agent writes them the way the prompts do)
        const sN = resolveNodeRef(nodesRef.current, a.source); const tN = resolveNodeRef(nodesRef.current, a.target);
        if (!sN) return { error: nodeRefError(a.source, 'Source') };
        if (!tN) return { error: nodeRefError(a.target, 'Cible') };
        const role = a.role && a.role !== 'auto' ? a.role : null;
        if (role && !(REF_ROLES[sN.type] || []).some((r) => r.id === role)) return { error: `Rôle « ${role} » impossible pour un nœud ${sN.type}.` };
        const existing = edgesRef.current.find((e) => e.source === sN.id && e.target === tN.id);
        if (existing) { if (role) F.setEdgeRole(existing.id, role); return { edgeId: existing.id, summary: 'Lien déjà présent' + (role ? ` : rôle ${roleLabel(sN.type, role)}` : '') }; }
        if (!F.isValidConnection({ source: sN.id, target: tN.id })) return { error: 'Lien impossible (même nœud, groupe ou lien déjà présent).' };
        F.record();
        const id = uid('e');
        setEdges((es) => [...es, { id, source: sN.id, target: tN.id, type: 'flow', ...(role ? { data: { role, kind: sN.type } } : {}) }]);
        F.markDirty();
        return { edgeId: id, summary: `« ${sN.data.title} » → « ${tN.data.title} »${role ? ` (${roleLabel(sN.type, role)})` : ''}` };
      },
      disconnect: (a) => {
        const sId = a.edgeId ? null : resolveNodeRef(nodesRef.current, a.source)?.id; const tId = a.edgeId ? null : resolveNodeRef(nodesRef.current, a.target)?.id;
        const e = edgesRef.current.find((x) => (a.edgeId ? x.id === a.edgeId : !!sId && !!tId && x.source === sId && x.target === tId));
        if (!e) return { error: 'Lien introuvable.' };
        agentFns.current.removeEdge(e.id);
        return { ok: true, summary: 'Lien supprimé' };
      },
      delete_nodes: async (a) => {
        const ids = [...new Set((Array.isArray(a.nodeIds) ? a.nodeIds : []).map((ref) => resolveNodeRef(nodesRef.current, ref)?.id).filter(Boolean))];
        if (!ids.length) return { error: 'Aucun de ces nœuds n’existe.' };
        const foreign = ids.filter((id) => !agentCreated.has(id));
        if (foreign.length) {
          const titles = foreign.map((id) => `« ${nodesRef.current.find((n) => n.id === id)?.data?.title} »`).join(', ');
          if (!(await confirmDialog({ title: 'L’agent veut supprimer des nœuds', message: `Supprimer ${titles} ? (Ctrl Z permet d’annuler ensuite.)`, confirmLabel: 'Supprimer', danger: true, initialFocus: 'cancel' }))) return { cancelled: true, summary: 'Suppression refusée' };
        }
        agentFns.current.record();
        await rf.deleteElements({ nodes: ids.map((id) => ({ id })) });
        return { deleted: ids.length, summary: `${ids.length} nœud${ids.length > 1 ? 's' : ''} supprimé${ids.length > 1 ? 's' : ''}` };
      },
      // ctx (from the agent panel): { mode: 'auto' | 'guided', budgetLeft, signal } of the agent's run.
      generate: async (a, ctx = {}) => {
        const nodeId = resolveNodeRef(nodesRef.current, a.nodeId)?.id; // id, @alias or exact title
        if (!nodeId) return { error: nodeRefError(a.nodeId) };
        const targetBusy = () => busyStatus(nodesRef.current.find((n) => n.id === nodeId)?.data?.status);
        // A reference still being generated (or finished but not applied here yet) must never be skipped or replaced
        // by its previous version: sync with the server first, then refuse while it is not ready.
        const notReady = () => edgesRef.current.filter((e) => e.target === nodeId).map((e) => nodesRef.current.find((n) => n.id === e.source))
          .filter((n) => n && ((['image', 'video', 'audio'].includes(n.type) && (busyStatus(n.data?.status) || (!currentOutput(n) && n.data?.jobId))) || (n.type === 'text' && busyStatus(n.data?.status))));
        if (notReady().length || targetBusy()) await agentFns.current.syncJobsNow(); // results applied at once (flushSync)
        if (ctx.signal?.aborted) return { cancelled: true, summary: 'Agent arrêté : rien n’a été lancé' };
        const waiting = notReady();
        if (waiting.length) return { error: `Référence pas encore prête : ${waiting.map((n) => `« ${n.data?.title || n.id} »${n.data?.status === 'error' ? ' (en échec : à régénérer)' : ' (génération en cours)'}`).join(', ')}. Attends-la avec wait_jobs, puis relance generate.` };
        const auto = ctx.mode === 'auto';
        const st = getState().settings;
        const r = await agentFns.current.generate(nodeId, auto
          ? { agent: true, budgetLeft: Number.isFinite(ctx.budgetLeft) ? ctx.budgetLeft : 0, reason: 'lancée par l’agent', signal: ctx.signal }
          : { agent: true, forceConfirm: st?.agent?.confirmGenerations !== false, reason: 'demandée par l’agent', signal: ctx.signal });
        return { ...r, summary: r?.cancelled ? (auto ? 'Génération non lancée (refusée dans l’application)' : 'Génération refusée par l’utilisateur') : r?.error ? r.error : `Génération lancée (${r?.model || ''})` };
      },
      continue_scene: async (a) => { const src = resolveNodeRef(nodesRef.current, a.nodeId); if (!src) return { error: nodeRefError(a.nodeId) }; if (busyStatus(src.data?.status) || (!currentOutput(src) && src.data?.jobId)) await agentFns.current.syncJobsNow(); const r = await agentFns.current.continueScene(src.id); return { ...r, summary: r?.error || 'Scène suivante préparée (dernière image + nouveau nœud vidéo)' }; },
      focus_node: (a) => { const n = resolveNodeRef(nodesRef.current, a.nodeId); if (!n) return { error: nodeRefError(a.nodeId) }; if (!isEditable(document.activeElement)) agentFns.current.select(n.id); agentFns.current.focusNode(n.id); return { ok: true, summary: 'Nœud centré' }; },
      open_previz: (a) => {
        const spec = a?.spec && typeof a.spec === 'object' && !Array.isArray(a.spec) ? a.spec : null;
        if (!spec) return { error: 'spec manquante : donne un objet { template, pins, props, shots… }.' };
        const sp = normalizeSpec(spec);
        setPreviz({ key: uid('pv'), spec: sp });
        return { ok: true, summary: `Prévis 3D ouvert avec ${sp.shots.length} plan(s), ${sp.pins.length} pin(s) et ${sp.props.length} objet(s) sur ${sp.template}. L’utilisateur vérifie puis clique « Exporter en MP4 vers le canevas » : le MP4 devient un nœud vidéo (@Video1).` };
      },
    },
  }), [doc.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // ------------------------------------------------------------ keyboard + clipboard
  useEffect(() => {
    const onKey = (e) => {
      if (isEditable(e.target) || overlayOpen()) return;
      const k = e.key.toLowerCase(); const mod = e.ctrlKey || e.metaKey;
      if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((mod && k === 'y') || (mod && e.shiftKey && k === 'z')) { e.preventDefault(); redo(); }
      else if (mod && k === 'd') { e.preventDefault(); duplicate(); }
      else if (mod && k === 'a') { e.preventDefault(); setNodes((ns) => ns.map((n) => ({ ...n, selected: true }))); }
      else if (mod && e.shiftKey && k === 'g') { e.preventDefault(); ungroupSelection(); }
      else if (mod && k === 'g') { e.preventDefault(); groupSelection(); }
      else if (e.shiftKey && e.code === 'Digit1') { e.preventDefault(); rf.fitView(fitOptions()); }
      else if (e.altKey && /^Digit[1-4]$/.test(e.code)) { e.preventDefault(); addNode(['text', 'image', 'video', 'audio'][Number(e.code.slice(5)) - 1]); }
      else if (!mod && !e.altKey && k === 'c') { e.preventDefault(); openCompare(); }
      else if (!mod && !e.altKey && k === 'k') { e.preventDefault(); setMm({ type: 'continuity' }); }
      else if (!mod && !e.altKey && k === 'a') { e.preventDefault(); setState({ agentOpen: !getState().agentOpen }); }
      else if (!mod && !e.altKey && k === 'p') { e.preventDefault(); if (presetsOpen) setPresetsOpen(false); else openPresets(); }
      else if (!mod && !e.altKey && k === 'e') { const ta = document.querySelector('.canvas-composer textarea'); if (ta) { e.preventDefault(); ta.focus(); } }
      else if (e.key === '?') { e.preventDefault(); setPanel('shortcuts'); }
      else if (e.key === 'Escape') {
        setMenu(null);
        setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n)));
        setEdges((es) => es.map((x) => (x.selected ? { ...x, selected: false } : x)));
      }
    };
    // A copy made in a dialog, the viewer or on selected text belongs to them, not to the canvas nodes.
    const ownCopy = (e) => !isEditable(e.target) && !overlayOpen() && !String(window.getSelection?.() || '').trim();
    const onCopy = (e) => {
      if (!ownCopy(e)) return;
      const d = copyData();
      if (!d) return;
      clipboardRef.current = d;
      e.clipboardData.setData('text/plain', JSON.stringify(d));
      e.preventDefault();
      toast(`${d.nodes.length} nœud${d.nodes.length > 1 ? 's' : ''} copié${d.nodes.length > 1 ? 's' : ''}`, 'info', 1800);
    };
    const onCut = (e) => { if (!ownCopy(e) || !copyData()) return; onCopy(e); deleteSelection(); };
    const onPaste = (e) => {
      if (isEditable(e.target) || overlayOpen()) return;
      const at = rf.screenToFlowPosition(mouseRef.current);
      const files = [...(e.clipboardData?.files || [])];
      if (files.length) { e.preventDefault(); importFiles(files, at); return; }
      const text = e.clipboardData?.getData('text/plain') || '';
      if (text.startsWith('{"fkmCanvas"')) { try { const d = JSON.parse(text); e.preventDefault(); pasteData(d, at); return; } catch { /* plain text */ } }
      if (text.trim()) { e.preventDefault(); addNode('text', at, { text }); }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('copy', onCopy);
    window.addEventListener('cut', onCut);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('copy', onCopy);
      window.removeEventListener('cut', onCut);
      window.removeEventListener('paste', onPaste);
    };
  });

  // ------------------------------------------------------------ initial view (?sel=)
  useEffect(() => {
    const sel = query?.sel;
    const t = setTimeout(() => {
      if (!doc.viewport && nodesRef.current.length) rf.fitView(fitOptions({ maxZoom: 1, duration: 0 }));
      const n = sel && nodesRef.current.find((x) => x.id === sel);
      if (n) {
        select(sel, true);
        const p = absPos(n); const { w, h } = nodeSize(n);
        rf.setCenter(p.x + w / 2, p.y + h / 2 + 120, { zoom: Math.min(1, rf.getZoom() || 1), duration: 300 });
      }
    }, 80);
    return () => clearTimeout(t);
  }, []);

  const selected = nodes.filter((n) => n.selected);
  const single = selected.length === 1 ? selected[0] : null;
  const composerNode = single && isGenerator(single) ? single : null;
  const composerId = composerNode?.id;
  // Keep the selected node visible above the composer.
  useEffect(() => {
    if (!composerId) return;
    const el = document.querySelector(`.react-flow__node[data-id="${composerId}"]`);
    const r = el?.getBoundingClientRect();
    if (!r) return;
    const limit = window.innerHeight - 290;
    if (r.bottom > limit && r.height < limit - 80) {
      const vp = rf.getViewport();
      rf.setViewport({ ...vp, y: vp.y - (r.bottom - limit) }, { duration: 250 });
    }
  }, [composerId]);

  const selectedKey = selected.map((n) => n.id).join(',');
  const viewEdges = useMemo(() => {
    const ids = new Set(selectedKey ? selectedKey.split(',') : []);
    return edges.map((e) => (ids.has(e.source) || ids.has(e.target) ? { ...e, data: { ...e.data, active: true } } : e));
  }, [edges, selectedKey]);
  const inputs = useMemo(() => (composerNode ? collectInputs(composerNode.id, nodes, edges) : []), [composerNode, nodes, edges]);
  const composerModel = composerNode ? pickModel(catalog, composerNode.type, composerNode.data.modelId, settings?.defaults) : null;
  const composerParams = composerNode ? defaultParams(composerNode.type, composerModel, composerNode.data.params) : {};
  const mmItems = useMemo(() => ((composerNode?.type === 'video' || composerNode?.type === 'audio') ? withDurations(refItemsFor(composerNode, nodes, edges, composerNode.type === 'video' ? sheets : [])) : []), [composerNode, nodes, edges, sheets, withDurations]);
  // Durations of reference videos / audio not stored in the node yet (files imported before): asked once to the server.
  const missingDur = mmItems.filter((i) => i.kind !== 'image' && !i.duration && !askedDur.current.has(i.assetId)).map((i) => i.assetId).join(',');
  useEffect(() => {
    if (!missingDur) return;
    const ids = missingDur.split(','); for (const id of ids) askedDur.current.add(id);
    API.assetsMeta(ids).then((list) => setDurations((d) => { const n = { ...d }; for (const m of list) if (m.duration) n[m.id] = m.duration; return n; })).catch(() => {});
  }, [missingDur]);
  const mmAnalysis = (composerNode?.type === 'video' || composerNode?.type === 'audio') && composerModel ? analyse(composerModel, mmItems, composerParams, settings) : null;
  const mmSpeakers = [...new Set([...mmItems.map((i) => i.alias).filter((a) => a && !/^Voix/i.test(a)), ...sheets.filter((s) => s.type === 'character' && s.alias).map((s) => s.alias)])];
  // The viewer works on the node's visible outputs and follows an output id (never an index into another list).
  const lbNode = lightbox && nodes.find((n) => n.id === lightbox.nodeId);
  const lbItems = lbNode ? (lbNode.data.outputs || []).filter((o) => !o.missing) : [];
  const lbIndex = lbItems.length ? Math.max(0, lbItems.findIndex((o) => o.id === lightbox.outputId)) : -1;

  const ctx = useMemo(() => ({
    record, patchData, select, plusMenu, nodeMenu, setCurrent, markMissing, restoreTextVersion, removeEdge,
    imageEditMenu: (id, e) => setImgMenu({ nodeId: id, point: { x: e.clientX, y: e.clientY } }),
    uploadInto: (id) => uploadInto(id),
    openLightbox: (id) => {
      const o = currentOutput(nodesRef.current.find((x) => x.id === id));
      if (o && !o.missing) setLightbox({ nodeId: id, outputId: o.id });
    },
  }), [record, patchData, select, plusMenu, nodeMenu, setCurrent, markMissing, restoreTextVersion, removeEdge]);

  const composerActions = composerNode && {
    record,
    patch: (p, h) => { patchData(composerNode.id, p, h); if (p.modelId) prefs.set(`canvas.model.${composerNode.type}`, p.modelId); },
    generate: () => generate(composerNode.id),
    enhance: () => enhance(composerNode.id),
    enhancing,
    storyboard: (n) => storyboard(composerNode.id, n),
    removeEdge, addConnected, toLibrary,
    addRefUpload: () => {
      const target = composerNode; const p = absPos(target);
      const accept = target.type === 'audio' ? 'audio/*,video/*' : 'image/*,video/*,audio/*';
      pickFiles((f) => importFiles(f, { x: p.x - 420, y: p.y }, { connectTo: target.id }), accept);
    },
    addRefLibrary: () => { setLibraryTarget(composerNode.id); setPanel('library'); },
    openPresets: () => openPresets(composerNode.type === 'video' ? 'video' : 'image'),
    setRole: setEdgeRole, setAlias, focusNode,
    changeModel: (id) => changeVideoModel(composerNode.id, id),
    openStorage: () => go('/settings?focus=storage'),
    openAudio: () => setMm({ type: 'audio' }), openPreview: () => setMm({ type: 'preview' }), openCaps: () => setMm({ type: 'caps' }), openContinuity: () => setMm({ type: 'continuity' }),
    videoTools: (id) => setMm({ type: 'tools', nodeId: id }),
    savePreset: () => setPresetDraft({ kind: composerNode.type === 'video' ? 'video' : 'image', name: '', prompt: composerNode.data.prompt || '', ratio: 'same', ...(composerNode.type === 'video' ? { seconds: composerNode.data.params?.seconds || 5 } : {}) }),
  };

  const paneMenu = (e) => {
    e.preventDefault();
    const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    setMenu({
      point: { x: e.clientX, y: e.clientY },
      items: [
        ...addItems({ x: pos.x - 150, y: pos.y - 80 }),
        'divider',
        clipboardRef.current && { icon: Clipboard, label: 'Coller ici', onClick: () => pasteData(clipboardRef.current, pos) },
        { icon: MousePointerSquareDashed, label: 'Tout sélectionner', hint: 'Ctrl A', onClick: () => setNodes((ns) => ns.map((n) => ({ ...n, selected: true }))) },
        { icon: Scan, label: 'Ajuster la vue', hint: 'Maj 1', onClick: () => rf.fitView(fitOptions()) },
      ].filter(Boolean),
    });
  };
  const onDrop = (e) => {
    document.body.classList.remove('fkm-dragging'); // the library closes on drop: its dragend may never fire
    const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const raw = e.dataTransfer.getData('application/fkm-asset');
    if (raw) { e.preventDefault(); try { addAssetsAsNodes([JSON.parse(raw)], { position: pos }); setPanel(null); } catch { /* ignore */ } return; }
    if (e.dataTransfer.files?.length) { e.preventDefault(); importFiles(e.dataTransfer.files, pos); }
  };

  const SaveIcon = saveState === 'saved' ? Check : saveState === 'error' ? CloudOff : Loader2;
  const saveTip = saveState === 'saved' ? 'Enregistré' : saveState === 'error' ? 'Erreur de sauvegarde' : 'Enregistrement…';
  return (
    <EditorContext.Provider value={ctx}>
      <div
        className={cx('editor', presetsOpen && 'presets-open', agentOpen && 'agent-open')} ref={wrapper}
        onMouseMove={(e) => { mouseRef.current = { x: e.clientX, y: e.clientY }; }}
        onDoubleClick={(e) => {
          if (!e.target.classList?.contains('react-flow__pane')) return;
          const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
          setMenu({ point: { x: e.clientX, y: e.clientY }, items: addItems({ x: pos.x - 150, y: pos.y - 80 }) });
        }}
        onDragOver={(e) => { if ([...e.dataTransfer.types].some((t) => t === 'Files' || t === 'application/fkm-asset')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
        onDrop={onDrop}
      >
        <header className="editor-top">
          <a href="#/" className="pill logo-pill" aria-label="Accueil"><Logo compact /><span className="logo-name">Videowise</span></a>
          <div className="pill crumbs">
            <button type="button" className="icon-btn small" onClick={() => go('/canvases')} aria-label="Mes canevas" data-tip="Mes canevas" data-tip-pos="bottom"><Home size={16} /></button>
            <input className="name-input" style={{ width: `${Math.min(460, Math.max(140, (name.length + 2) * 8))}px` }} value={name} onChange={(e) => { setName(e.target.value); markDirty(); }} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); e.stopPropagation(); }} aria-label="Nom du canevas" spellCheck={false} />
            <span className={cx('save-state', saveState)} data-tip={saveTip} data-tip-pos="bottom"><SaveIcon size={14} className={saveState === 'saving' || saveState === 'dirty' ? 'spin' : ''} /></span>
          </div>
          <div className="credit-slot"><CreditWidgets /></div>
          <div className="pill tools-right"><ThemeToggle /></div>
        </header>

        {!toolbarHidden ? (
          <nav className="left-toolbar">
            <button ref={addBtn} type="button" className="add-btn" onClick={() => setAddOpen((o) => !o)} aria-label="Ajouter" data-tip="Ajouter un élément" data-tip-pos="right"><Plus size={20} /></button>
            <IconButton icon={Keyboard} label="Raccourcis (?)" onClick={() => setPanel('shortcuts')} />
            <IconButton icon={Layers} label="Bibliothèque" onClick={() => { setLibraryTarget(null); setPanel('library'); }} />
            <IconButton icon={WandSparkles} label="Préréglages image et vidéo (P)" active={presetsOpen} onClick={() => (presetsOpen ? setPresetsOpen(false) : openPresets())} />
            <IconButton icon={BoxIcon} label="Prévis 3D (Three.js)" active={!!previz} onClick={() => setPreviz({ key: uid('pv'), spec: null })} />
            <IconButton icon={Bot} label="Agent IA (A)" active={agentOpen} onClick={() => setState({ agentOpen: !getState().agentOpen })} />
            <IconButton icon={BookUser} label="Continuité : personnages, décors (K)" onClick={() => setMm({ type: 'continuity' })} />
            <IconButton icon={Table2} label="Capacités des modèles vidéo" onClick={() => setMm({ type: 'caps' })} />
            <IconButton icon={Calculator} label="Optimiseur de crédits" onClick={() => setMm({ type: 'optimizer' })} />
            <IconButton icon={Scan} label="Ajuster la vue (Maj 1)" onClick={() => rf.fitView(fitOptions())} />
            <IconButton icon={History} label="Historique des générations" onClick={() => setPanel('history')} />
            <span className="tb-sep" />
            <IconButton icon={Eraser} label="Vider le canevas" danger onClick={clearCanvas} />
            <IconButton icon={PanelLeftClose} label="Masquer la barre" onClick={() => { setToolbarHidden(true); prefs.set('canvas.toolbarHidden', true); }} />
          </nav>
        ) : (
          <button type="button" className="show-toolbar" onClick={() => { setToolbarHidden(false); prefs.set('canvas.toolbarHidden', false); }} aria-label="Afficher la barre" data-tip="Afficher la barre d’outils" data-tip-pos="right"><PanelLeftOpen size={18} /></button>
        )}
        <Menu open={addOpen} onClose={() => setAddOpen(false)} anchor={addBtn} placement="right" items={addItems()} />

        <ReactFlow
          nodes={nodes} edges={viewEdges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
          onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect} onConnectEnd={onConnectEnd}
          isValidConnection={isValidConnection} onBeforeDelete={onBeforeDelete}
          onNodeDragStart={record} onSelectionDragStart={record}
          onNodeContextMenu={(e, n) => { e.preventDefault(); nodeMenu(n.id, e); }}
          onEdgeContextMenu={(e, edge) => { e.preventDefault(); edgeMenu(edge, e); }}
          onPaneContextMenu={paneMenu}
          onMoveEnd={(e) => { if (e) markDirty(); }}
          defaultViewport={doc.viewport || { x: 0, y: 0, zoom: 1 }}
          minZoom={0.05} maxZoom={4}
          panOnScroll zoomOnScroll={false} zoomActivationKeyCode={RF_ZOOM_KEYS} panActivationKeyCode="Space"
          selectionOnDrag panOnDrag={RF_PAN_BUTTONS} selectionMode={SelectionMode.Partial}
          deleteKeyCode={RF_DELETE_KEYS} multiSelectionKeyCode={RF_MULTI_KEYS}
          zoomOnDoubleClick={false} elevateNodesOnSelect onlyRenderVisibleElements
          forceColorMode={theme === 'light' ? 'light' : 'dark'}
          connectionLineStyle={RF_LINE_STYLE}
          defaultEdgeOptions={RF_EDGE_OPTIONS}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.3} color="var(--dots)" />
          {minimap && <MiniMap pannable zoomable className="minimap" nodeColor={(n) => (n.type === 'group' ? 'transparent' : 'var(--line2)')} maskColor="var(--minimap-mask)" />}
        </ReactFlow>

        {nodes.length === 0 && (
          <div className="canvas-empty">
            <b>Canevas vide</b>
            <span>Double-clique sur le fond, glisse des images ici ou commence par :</span>
            <div className="row gap8">
              <button type="button" className="btn ghost small" onClick={() => addNode('text')}><Type size={14} />Texte</button>
              <button type="button" className="btn ghost small" onClick={() => addNode('image')}><ImageIcon size={14} />Image</button>
              <button type="button" className="btn ghost small" onClick={() => addNode('video')}><Video size={14} />Vidéo</button>
              <button type="button" className="btn ghost small" onClick={() => pickFiles((f) => importFiles(f))}><Upload size={14} />Importer</button>
            </div>
          </div>
        )}

        {presetsOpen && (() => {
          const video = presetKind === 'video';
          const { sources, fromVideo, target } = presetPlan(presetKind, nodes);
          const text = fromVideo ? `Un nouveau nœud vidéo repartira de la même image de départ que « ${fromVideo.data.title} ».`
            : sources.length > 1 ? `Un nœud ${video ? 'vidéo ' : ''}relié sera créé pour chacune des ${sources.length} images sélectionnées.`
              : sources.length ? (video ? `Clique un préréglage : une vidéo partira de « ${sources[0].data.title} » (image de départ).` : `Clique un préréglage : un nœud relié à « ${sources[0].data.title} » sera créé avec le prompt.`)
                : target ? `Le prompt sera placé dans « ${target.data.title} ».`
                  : video ? 'Sélectionne d’abord l’image de départ de la vidéo (un rendu…), puis clique un mouvement : un nœud vidéo relié est créé avec le prompt prêt à modifier.'
                    : 'Sélectionne d’abord une image du canevas, puis clique un préréglage : un nœud relié est créé avec le prompt prêt à modifier.';
          return <PresetPanel kind={presetKind} onKind={setPresetKind} onClose={() => setPresetsOpen(false)} onApply={(p) => applyPreset(p, presetKind)} onEdit={setPresetDraft} target={{ text }} selectedMedia={selectedMediaOf(nodes)} version={presetsVersion} />;
        })()}
        <ZoomBar key={histTick} onUndo={undo} onRedo={redo} canUndo={hist.current.past.length > 0} canRedo={hist.current.future.length > 0} minimap={minimap} setMinimap={(v) => { setMinimap(v); prefs.set('canvas.minimap', v); }} />
        {composerNode && <Composer key={composerNode.id} node={composerNode} inputs={inputs} catalog={catalog} settings={settings} actions={composerActions} storyboardHint={query?.storyboard === '1'} items={mmItems} analysis={mmAnalysis} sheets={sheets} />}
        {!composerNode && selected.length > 1 && (
          <div className="multi-hint"><span>{selected.length} nœuds sélectionnés</span><span className="mh-keys"> · <kbd>Ctrl G</kbd> grouper · <kbd>Ctrl D</kbd> dupliquer · <kbd>Suppr</kbd> supprimer</span>
            {selected.filter((n) => n.type === 'image' && currentOutput(n) && !currentOutput(n).missing).length === 2 && <button type="button" className="btn primary small" onClick={openCompare}><Columns2 size={14} />Comparer A / B <kbd>C</kbd></button>}
          </div>
        )}
      </div>

      <Menu open={!!menu} onClose={() => setMenu(null)} point={menu?.point} items={menu?.items || []} />
      <Modal open={panel === 'shortcuts'} onClose={() => setPanel(null)} title="Raccourcis clavier" width={980}>
        <div className="shortcut-cols">
          {SHORTCUTS.map((g) => <div key={g.group}><h3>{g.group}</h3>{g.items.map(([l, k]) => <div key={l} className="shortcut"><span>{l}</span><kbd>{k}</kbd></div>)}</div>)}
        </div>
      </Modal>
      <Modal open={panel === 'library'} onClose={() => setPanel(null)} title="Bibliothèque" subtitle={libraryTarget ? 'Choisis une référence : elle sera reliée au nœud sélectionné' : 'Fichiers importés et générés'} width={1200} bodyClass="flush">
        <AssetLibrary canvasId={doc.id} onAdd={(assets) => {
          const target = libraryTarget && nodesRef.current.find((n) => n.id === libraryTarget);
          if (target) { const p = absPos(target); addAssetsAsNodes(assets, { position: { x: p.x - 420, y: p.y }, connectTo: target.id }); } else addAssetsAsNodes(assets);
          setPanel(null);
        }} />
      </Modal>
      <Modal open={panel === 'history'} onClose={() => setPanel(null)} title="Historique des générations" width={1200} bodyClass="flush">
        <HistoryPanel canvasId={doc.id} onAdd={addJobAsNode} onRecheck={onJobRechecked} />
      </Modal>
      <ImageEditMenu open={!!imgMenu} point={imgMenu?.point} node={imgMenu ? nodes.find((n) => n.id === imgMenu.nodeId) : null}
        catalog={catalog} settings={settings} onClose={() => setImgMenu(null)} onAction={(a) => imgMenu && applyImageEdit(imgMenu.nodeId, a)} />
      {compare && <CompareView a={compare[0]} b={compare[1]} onClose={() => setCompare(null)} />}
      {mm?.type === 'preview' && composerNode?.type === 'video' && <RequestPreview open onClose={() => setMm(null)} model={composerModel} request={{ modelId: composerModel?.id, prompt: videoPromptOf(composerNode, inputs, sheets), params: composerParams, refs: requestRefs(mmItems) }} />}
      <CapabilitiesModal open={mm?.type === 'caps'} onClose={() => setMm(null)} catalog={catalog} settings={settings} current={composerNode?.type === 'video' ? composerModel : null} items={composerNode?.type === 'video' ? mmItems : []} params={composerNode?.type === 'video' ? composerParams : { seconds: 5 }}
        onChoose={(id) => { if (composerNode?.type === 'video') changeVideoModel(composerNode.id, id); else toast('Sélectionne d’abord un nœud vidéo pour lui attribuer ce modèle.', 'info'); setMm(null); }} />
      {composerNode?.type === 'video' && <AudioDirectionModal open={mm?.type === 'audio'} onClose={() => setMm(null)} value={composerNode.data.audio} model={composerModel} speakers={mmSpeakers} onSave={(a) => patchData(composerNode.id, { audio: a || undefined }, true)} />}
      <ContinuityPanel open={mm?.type === 'continuity'} onClose={() => setMm(null)} sheets={sheets} reload={reloadSheets} canvasId={doc.id} startNew={!!mm?.startNew}
        selection={selected.map((n) => currentOutput(n)).filter((o) => o && !o.missing && (o.kind === 'image' || o.kind === 'audio')).map((o) => ({ id: o.id, kind: o.kind, thumb: thumbOf(o), url: o.url }))} />
      <CreditOptimizer open={mm?.type === 'optimizer'} onClose={() => setMm(null)} catalog={catalog} settings={settings} nodes={nodes} itemsOf={(n) => refItemsFor(n, nodes, edges, sheets)} />
      {mm?.type === 'tools' && (() => {
        const n = nodes.find((x) => x.id === mm.nodeId); const o = currentOutput(n);
        if (!n || !o) return null;
        const outs = (t) => nodes.filter((x) => x.type === t && x.id !== n.id).map((x) => ({ x, o: currentOutput(x) })).filter((v) => v.o && !v.o.missing).map((v) => ({ id: v.o.id, label: v.x.data.title }));
        return <VideoTools open onClose={() => setMm(null)} node={n} output={o} canvasId={doc.id} audioChoices={outs('audio')} videoChoices={outs('video')} onResult={(a, info) => onDerived(a, info, n.id)} />;
      })()}
      {presetDraft && <PresetForm draft={presetDraft} onClose={() => setPresetDraft(null)} onSaved={() => { setPresetKind(presetDraft.kind === 'video' ? 'video' : 'image'); setPresetDraft(null); setPresetsVersion((x) => x + 1); setPresetsOpen(true); }} selectedMedia={selectedMediaOf(nodes)} />}
      {previz && (
        <Suspense fallback={<div className="modal-backdrop"><div className="pv-lazy"><Loader2 className="spin" size={18} />Chargement du prévis 3D…</div></div>}>
          <Previz3D key={previz.key} initialSpec={previz.spec} canvasId={doc.id} onClose={() => setPreviz(null)} onDone={handlePrevizDone} />
        </Suspense>
      )}
      {lbIndex >= 0 && (
        <Lightbox
          title={lbNode.data.title}
          items={lbItems}
          index={lbIndex}
          onIndex={(i) => setLightbox({ nodeId: lbNode.id, outputId: lbItems[i].id })}
          onClose={() => setLightbox(null)}
          onEditDone={(file, info) => handleEditedImage(lightbox.nodeId, file, info)}
          onCaptureFrame={(t) => handleVideoCapture(lightbox.nodeId, lbItems[lbIndex]?.id, t)}
        />
      )}
    </EditorContext.Provider>
  );
}
