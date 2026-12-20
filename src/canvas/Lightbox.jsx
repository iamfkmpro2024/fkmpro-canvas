// Full-screen lightbox + image editor. Double-clicking an image node opens it: « Voir », « Recadrer »
// (crop rectangle, aspect ratios) and « Annoter » (pen, arrow, rectangle, text, colors, stroke, undo/redo).
// The edited picture can be added to the canvas or sent to the model (flattened PNG uploaded as a new
// reference node linked to a ready image node — nothing is generated until the user clicks « Générer »).
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, ChevronLeft, ChevronRight, Download, Eye, Crop, PenLine, ArrowUpRight, Square, Type, Check, Undo2, Redo2, Eraser, Sparkles, Plus, Camera } from 'lucide-react';
import { cx, download, thumbOf } from '../util.js';
import { Spinner, useEscape } from '../ui.jsx';
import { toast, confirmDialog } from '../store.js';

const MAX_EDIT_SIDE = 4096; // working canvas cap (sent references are downscaled to 2048 px anyway)
const TOOLS = [
  { id: 'pen', label: 'Crayon (dessin libre)', icon: PenLine },
  { id: 'arrow', label: 'Flèche', icon: ArrowUpRight },
  { id: 'rect', label: 'Rectangle', icon: Square },
  { id: 'text', label: 'Texte', icon: Type },
];
const COLORS = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#ffffff', '#111111'];
const RATIO_OPTIONS = [{ id: 'free', label: 'Libre' }, { id: '1:1', label: '1:1' }, { id: '4:3', label: '4:3' }, { id: '16:9', label: '16:9' }, { id: '9:16', label: '9:16' }];
const ratioVal = (r) => { if (!r || r === 'free') return 0; const [a, b] = String(r).split(':').map(Number); return a && b ? a / b : 0; };
const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
const editableTarget = (el) => !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
const cropRectForRatio = (W, H, ratio) => {
  const r = ratioVal(ratio);
  let w = W * 0.9, h = H * 0.9;
  if (r) { if (w / h > r) w = h * r; else h = w / r; }
  return { x: Math.round((W - w) / 2), y: Math.round((H - h) / 2), w: Math.round(w), h: Math.round(h) };
};

function drawShape(ctx, s) {
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  if (s.type === 'pen') {
    ctx.strokeStyle = s.color; ctx.lineWidth = s.lw; ctx.fillStyle = s.color;
    const pts = s.points || [];
    if (pts.length === 1) { ctx.beginPath(); ctx.arc(pts[0][0], pts[0][1], s.lw / 2, 0, Math.PI * 2); ctx.fill(); }
    else if (pts.length > 1) {
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.stroke();
    }
  } else if (s.type === 'arrow') {
    ctx.strokeStyle = s.color; ctx.lineWidth = s.lw; ctx.fillStyle = s.color;
    ctx.beginPath(); ctx.moveTo(s.x1, s.y1); ctx.lineTo(s.x2, s.y2); ctx.stroke();
    const ang = Math.atan2(s.y2 - s.y1, s.x2 - s.x1); const head = Math.max(s.lw * 4, 16);
    ctx.beginPath();
    ctx.moveTo(s.x2, s.y2);
    ctx.lineTo(s.x2 - head * Math.cos(ang - Math.PI / 6), s.y2 - head * Math.sin(ang - Math.PI / 6));
    ctx.lineTo(s.x2 - head * Math.cos(ang + Math.PI / 6), s.y2 - head * Math.sin(ang + Math.PI / 6));
    ctx.closePath(); ctx.fill();
  } else if (s.type === 'rect') {
    ctx.strokeStyle = s.color; ctx.lineWidth = s.lw; ctx.strokeRect(s.x, s.y, s.w, s.h);
  } else if (s.type === 'text') {
    ctx.font = `700 ${s.size}px Inter, system-ui, -apple-system, sans-serif`;
    ctx.textBaseline = 'top';
    ctx.lineWidth = Math.max(3, s.size * 0.11); ctx.strokeStyle = 'rgba(0, 0, 0, 0.7)';
    ctx.strokeText(s.text, s.x, s.y);
    ctx.fillStyle = s.color; ctx.fillText(s.text, s.x, s.y);
  }
  ctx.restore();
}

function drawCropOverlay(ctx, W, H, c) {
  const x = clampN(Math.round(c.x), 0, W), y = clampN(Math.round(c.y), 0, H);
  const w = clampN(Math.round(c.w), 0, W - x), h = clampN(Math.round(c.h), 0, H - y);
  ctx.save();
  ctx.fillStyle = 'rgba(0, 0, 0, 0.56)';
  ctx.fillRect(0, 0, W, y); ctx.fillRect(0, y + h, W, H - y - h);
  ctx.fillRect(0, y, x, h); ctx.fillRect(x + w, y, W - x - w, h);
  const lw = Math.max(2, Math.round(Math.min(W, H) * 0.003));
  ctx.strokeStyle = '#d4f34a'; ctx.lineWidth = lw; ctx.strokeRect(x, y, w, h);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)'; ctx.lineWidth = Math.max(1, Math.round(Math.min(W, H) * 0.0015));
  for (let i = 1; i < 3; i++) {
    ctx.beginPath(); ctx.moveTo(x + (w * i) / 3, y); ctx.lineTo(x + (w * i) / 3, y + h); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x, y + (h * i) / 3); ctx.lineTo(x + w, y + (h * i) / 3); ctx.stroke();
  }
  const hs = Math.max(10, Math.round(Math.min(W, H) * 0.014));
  ctx.fillStyle = '#d4f34a';
  for (const [hx, hy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) ctx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
  ctx.restore();
}

export default function Lightbox({ items, index, onIndex, onClose, title, onEditDone, onCaptureFrame }) {
  const it = items[index];
  const isImage = !!it && it.kind !== 'video';
  const canvasRef = useRef(null);
  const videoRef = useRef(null);
  const dragRef = useRef(null);
  const [base, setBase] = useState(null); // { canvas, width, height } working picture
  const [baseEdited, setBaseEdited] = useState(false);
  const [bakedAnnotations, setBakedAnnotations] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [mode, setMode] = useState('view'); // 'view' | 'crop' | 'annotate'
  const [tool, setTool] = useState('pen');
  const [color, setColor] = useState('#ff3b30');
  const [stroke, setStroke] = useState(2);
  const [shapes, setShapes] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const [draft, setDraft] = useState(null);
  const [crop, setCrop] = useState(null);
  const [cropRatio, setCropRatio] = useState('free');
  const [textDraft, setTextDraft] = useState(null);
  const [exporting, setExporting] = useState(false);
  const [videoTime, setVideoTime] = useState(0);
  const [capturing, setCapturing] = useState(false);

  const hasEdits = shapes.length > 0 || baseEdited;
  const cropActive = mode === 'crop' && crop && crop.w > 4 && crop.h > 4;
  const dirty = hasEdits || !!cropActive;

  // Reset everything when the shown file changes, then load the image into a working canvas.
  useEffect(() => {
    setMode('view'); setTool('pen'); setShapes([]); setRedoStack([]); setCrop(null); setCropRatio('free');
    setBase(null); setBaseEdited(false); setBakedAnnotations(false); setTextDraft(null); setDraft(null); setExporting(false); setLoadError(false); setVideoTime(0); setCapturing(false);
    dragRef.current = null;
    if (!it || it.kind === 'video') { setLoading(false); return undefined; }
    let cancelled = false; setLoading(true);
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const maxSide = Math.max(img.naturalWidth || 1, img.naturalHeight || 1);
      const scale = Math.min(1, MAX_EDIT_SIDE / maxSide);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
      c.height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      setBase({ canvas: c, width: c.width, height: c.height });
      setLoading(false);
    };
    img.onerror = () => { if (!cancelled) { setLoading(false); setLoadError(true); } };
    img.src = it.url;
    return () => { cancelled = true; img.onload = null; img.onerror = null; };
  }, [it?.id, it?.url, it?.kind]);

  // Redraw the working canvas (base picture + annotations + crop overlay).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !base) return;
    if (canvas.width !== base.width) canvas.width = base.width;
    if (canvas.height !== base.height) canvas.height = base.height;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, base.width, base.height);
    ctx.drawImage(base.canvas, 0, 0);
    for (const s of shapes) drawShape(ctx, s);
    if (draft) drawShape(ctx, draft);
    if (mode === 'crop' && crop) drawCropOverlay(ctx, base.width, base.height, crop);
  }, [base, shapes, draft, mode, crop]);

  const pushShape = (s) => { setShapes([...shapes, s]); setRedoStack([]); };
  const undo = () => { if (!shapes.length) return; setRedoStack([...redoStack, shapes[shapes.length - 1]]); setShapes(shapes.slice(0, -1)); };
  const redo = () => { if (!redoStack.length) return; const last = redoStack[redoStack.length - 1]; setRedoStack(redoStack.slice(0, -1)); setShapes([...shapes, last]); };
  const clearShapes = () => { if (!shapes.length) return; setShapes([]); setRedoStack([]); };

  const confirmDiscard = async () => {
    if (!dirty) return true;
    return confirmDialog({ title: 'Fermer sans enregistrer ?', message: 'Les annotations et le recadrage non envoyés seront perdus.', confirmLabel: 'Fermer sans enregistrer', danger: true });
  };
  const requestClose = async () => { if (await confirmDiscard()) onClose(); };
  const goTo = async (i) => { if (await confirmDiscard()) onIndex(i); };
  useEscape(!!it && !textDraft, requestClose);
  useEffect(() => {
    if (!it) return undefined;
    const onKey = (e) => {
      if (editableTarget(e.target)) return;
      if (e.key === 'Escape') return; // handled by useEscape
      if (textDraft) return;
      if (mode === 'annotate' && (e.ctrlKey || e.metaKey)) {
        const k = e.key.toLowerCase();
        if (k === 'z') { e.preventDefault(); e.stopPropagation(); if (e.shiftKey) redo(); else undo(); return; }
        if (k === 'y') { e.preventDefault(); e.stopPropagation(); redo(); return; }
      }
      if (mode !== 'view') return; // do not change picture while editing
      if (e.key === 'ArrowLeft' && index > 0) { e.preventDefault(); goTo(index - 1); }
      if (e.key === 'ArrowRight' && index < items.length - 1) { e.preventDefault(); goTo(index + 1); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  if (!it) return null;

  const canvasPos = (e) => {
    const c = canvasRef.current; const r = c.getBoundingClientRect();
    const sx = base.width / Math.max(1, r.width), sy = base.height / Math.max(1, r.height);
    return { x: clampN((e.clientX - r.left) * sx, 0, base.width), y: clampN((e.clientY - r.top) * sy, 0, base.height), scale: sx };
  };

  function enterMode(next) {
    setTextDraft(null); setDraft(null); dragRef.current = null;
    if (next === 'crop' && !crop && base) setCrop(cropRectForRatio(base.width, base.height, cropRatio));
    setMode(next);
  }
  function setRatio(r) {
    setCropRatio(r);
    if (!base) return;
    if (r === 'free' && crop) return;
    setCrop(cropRectForRatio(base.width, base.height, r));
  }

  const lwForStroke = () => Math.max(3, Math.round(Math.min(base.width, base.height) * 0.005)) * stroke;
  const textSize = () => Math.max(20, Math.round(Math.min(base.width, base.height) * 0.045)) * stroke;

  function commitText() {
    if (!textDraft) return;
    const t = textDraft.value.trim();
    if (t) pushShape({ type: 'text', x: textDraft.x, y: textDraft.y, text: t, color, size: textSize() });
    setTextDraft(null);
  }

  function startCropDrag(p) {
    const hit = 18 * p.scale;
    if (crop && crop.w > 1 && crop.h > 1) {
      const corners = [['tl', crop.x, crop.y, -1, -1], ['tr', crop.x + crop.w, crop.y, 1, -1], ['bl', crop.x, crop.y + crop.h, -1, 1], ['br', crop.x + crop.w, crop.y + crop.h, 1, 1]];
      let best = null; let bd = Infinity;
      for (const [name, cx, cy, dx, dy] of corners) { const d = Math.hypot(p.x - cx, p.y - cy); if (d <= hit && d < bd) { bd = d; best = { name, dx, dy }; } }
      if (best) {
        const fixed = best.name === 'br' ? { x: crop.x, y: crop.y } : best.name === 'tl' ? { x: crop.x + crop.w, y: crop.y + crop.h } : best.name === 'tr' ? { x: crop.x, y: crop.y + crop.h } : { x: crop.x + crop.w, y: crop.y };
        dragRef.current = { mode: 'resize', fixed, dx: best.dx, dy: best.dy, orig: { ...crop } };
        return;
      }
      if (p.x >= crop.x && p.x <= crop.x + crop.w && p.y >= crop.y && p.y <= crop.y + crop.h) {
        dragRef.current = { mode: 'move', start: p, orig: { ...crop } };
        return;
      }
    }
    dragRef.current = { mode: 'new', fixed: { x: p.x, y: p.y }, dx: 1, dy: 1, orig: null };
    setCrop({ x: p.x, y: p.y, w: 0, h: 0 });
  }
  function updateCropDrag(p) {
    const d = dragRef.current; if (!d) return;
    if (d.mode === 'move') {
      const dx = p.x - d.start.x, dy = p.y - d.start.y;
      setCrop({ x: clampN(d.orig.x + dx, 0, base.width - d.orig.w), y: clampN(d.orig.y + dy, 0, base.height - d.orig.h), w: d.orig.w, h: d.orig.h });
      return;
    }
    const { fixed } = d;
    if (d.mode === 'new') { d.dx = p.x >= fixed.x ? 1 : -1; d.dy = p.y >= fixed.y ? 1 : -1; }
    const maxW = d.dx > 0 ? base.width - fixed.x : fixed.x;
    const maxH = d.dy > 0 ? base.height - fixed.y : fixed.y;
    let w = Math.min(Math.abs(p.x - fixed.x), maxW), h = Math.min(Math.abs(p.y - fixed.y), maxH);
    const r = ratioVal(cropRatio);
    if (r) {
      if (w / Math.max(h, 1e-6) > r) w = h * r; else h = w / r;
      if (w > maxW) { w = maxW; h = w / r; }
      if (h > maxH) { h = maxH; w = h * r; }
    }
    setCrop({ x: d.dx > 0 ? fixed.x : fixed.x - w, y: d.dy > 0 ? fixed.y : fixed.y - h, w, h });
  }
  function endCropDrag() {
    dragRef.current = null;
    setCrop((c) => {
      if (!c) return c;
      const w = Math.round(c.w), h = Math.round(c.h);
      if (w < 8 || h < 8) return null;
      return { x: clampN(Math.round(c.x), 0, base.width - w), y: clampN(Math.round(c.y), 0, base.height - h), w, h };
    });
  }

  function onPointerDown(e) {
    if (mode === 'view' || !base) return;
    e.preventDefault();
    if (mode === 'annotate' && textDraft) commitText();
    try { canvasRef.current.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    const p = canvasPos(e);
    if (mode === 'crop') { startCropDrag(p); return; }
    if (mode === 'annotate') {
      if (tool === 'text') { setTextDraft({ x: p.x, y: p.y, value: '' }); return; }
      const lw = lwForStroke();
      if (tool === 'pen') setDraft({ type: 'pen', points: [[p.x, p.y]], color, lw });
      else if (tool === 'arrow') setDraft({ type: 'arrow', x1: p.x, y1: p.y, x2: p.x, y2: p.y, color, lw });
      else if (tool === 'rect') setDraft({ type: 'rect', sx: p.x, sy: p.y, x: p.x, y: p.y, w: 0, h: 0, color, lw });
    }
  }
  function onPointerMove(e) {
    if (mode === 'view' || !base) return;
    const p = canvasPos(e);
    if (mode === 'crop') { if (dragRef.current) updateCropDrag(p); return; }
    if (mode === 'annotate' && draft) {
      if (draft.type === 'pen') {
        const last = draft.points[draft.points.length - 1];
        if (Math.hypot(p.x - last[0], p.y - last[1]) < 1.5) return;
        setDraft({ ...draft, points: [...draft.points, [p.x, p.y]] });
      } else if (draft.type === 'arrow') setDraft({ ...draft, x2: p.x, y2: p.y });
      else if (draft.type === 'rect') setDraft({ ...draft, x: Math.min(draft.sx, p.x), y: Math.min(draft.sy, p.y), w: Math.abs(p.x - draft.sx), h: Math.abs(p.y - draft.sy) });
    }
  }
  function onPointerUp(e) {
    if (mode === 'view' || !base) return;
    try { canvasRef.current?.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
    if (mode === 'crop') { endCropDrag(); return; }
    if (mode === 'annotate' && draft) {
      const d = draft;
      const valid = d.type === 'pen' ? d.points.length > 0 : d.type === 'arrow' ? Math.hypot(d.x2 - d.x1, d.y2 - d.y1) > 3 : d.type === 'rect' ? (d.w > 3 || d.h > 3) : false;
      setDraft(null);
      if (valid) pushShape(d);
    }
  }

  // Flatten base picture + annotations (optionally cropped) into a PNG blob.
  const flatten = useCallback(async (useCrop) => {
    if (!base) return null;
    const sw = clampN(Math.round(useCrop ? crop.w : base.width), 1, base.width);
    const sh = clampN(Math.round(useCrop ? crop.h : base.height), 1, base.height);
    const sx = clampN(Math.round(useCrop ? crop.x : 0), 0, base.width - sw);
    const sy = clampN(Math.round(useCrop ? crop.y : 0), 0, base.height - sh);
    const out = document.createElement('canvas');
    out.width = sw; out.height = sh;
    const ctx = out.getContext('2d');
    ctx.drawImage(base.canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, sw, sh); ctx.clip(); ctx.translate(-sx, -sy);
    for (const s of shapes) drawShape(ctx, s);
    ctx.restore();
    return new Promise((resolve) => out.toBlob((b) => resolve(b), 'image/png'));
  }, [base, crop, shapes]);

  function applyCrop() {
    if (!base || !crop || crop.w < 4 || crop.h < 4) return;
    const sw = clampN(Math.round(crop.w), 1, base.width), sh = clampN(Math.round(crop.h), 1, base.height);
    const sx = clampN(Math.round(crop.x), 0, base.width - sw), sy = clampN(Math.round(crop.y), 0, base.height - sh);
    const out = document.createElement('canvas'); out.width = sw; out.height = sh;
    const ctx = out.getContext('2d');
    ctx.drawImage(base.canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, sw, sh); ctx.clip(); ctx.translate(-sx, -sy);
    for (const s of shapes) drawShape(ctx, s);
    ctx.restore();
    if (shapes.length) setBakedAnnotations(true);
    setBase({ canvas: out, width: sw, height: sh });
    setBaseEdited(true); setShapes([]); setRedoStack([]); setCrop(null); setCropRatio('free');
    setMode('annotate'); setTool('pen');
    toast('Recadrage appliqué : tu peux annoter puis envoyer au modèle.', 'success', 3000);
  }

  const fileName = (suffix) => {
    const n = String(title || 'image').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'image';
    return `${n}-${suffix}.png`;
  };

  async function handleDownload() {
    if (!dirty || !base) { download(it.url, it.name); return; }
    try {
      const blob = await flatten(cropActive);
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = fileName((shapes.length || bakedAnnotations) ? 'annote' : cropActive ? 'recadre' : 'modifie'); document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch { toast('Téléchargement de l’image modifiée impossible.', 'error'); }
  }

  const fmtShort = (t) => `${Math.floor((Number(t) || 0) / 60)}:${String(Math.floor((Number(t) || 0) % 60)).padStart(2, '0')}`;
  async function captureFrame() {
    if (!onCaptureFrame || capturing || !it || it.kind !== 'video') return;
    const el = videoRef.current;
    const t = el && Number.isFinite(el.currentTime) ? Math.max(0, el.currentTime) : 0;
    setCapturing(true);
    try { await onCaptureFrame(t); }
    catch (e) { toast(e?.message || 'Capture de l’image impossible.', 'error'); }
    finally { setCapturing(false); }
  }

  async function finish(action) {
    if (!base || exporting) return;
    setExporting(true);
    try {
      const blob = await flatten(cropActive);
      if (!blob) throw new Error('Export de l’image impossible.');
      const annotated = shapes.length > 0 || bakedAnnotations;
      const cropped = baseEdited || !!cropActive;
      const file = new File([blob], fileName(annotated ? 'annote' : cropped ? 'recadre' : 'modifie'), { type: 'image/png' });
      await onEditDone?.(file, { action, annotated, cropped });
    } catch (e) { toast(e?.message || 'Envoi de l’image modifiée impossible.', 'error'); } finally { setExporting(false); }
  }

  const preview = thumbOf(it);
  const shownUrl = base ? null : (preview || it.url);
  return createPortal(
    <div className="lightbox" onMouseDown={(e) => { if (e.target === e.currentTarget) requestClose(); }}>
      <div className="lb-top">
        <span className="lb-title">{title} · {index + 1}/{items.length}{base ? ` · ${base.width}×${base.height}` : it.width ? ` · ${it.width}×${it.height}` : ''}{(loading || (isImage && !base && !loadError)) && <span className="lb-loading"><Spinner size={13} />Chargement de l’image…</span>}{baseEdited && <span className="lb-edited">modifiée</span>}</span>
        {isImage && (
          <div className="lb-modes" role="tablist" aria-label="Mode d’édition">
            <button type="button" className={cx(mode === 'view' && 'on')} onClick={() => enterMode('view')}><Eye size={14} />Voir</button>
            <button type="button" className={cx(mode === 'crop' && 'on')} onClick={() => enterMode('crop')} disabled={!base}><Crop size={14} />Recadrer</button>
            <button type="button" className={cx(mode === 'annotate' && 'on')} onClick={() => enterMode('annotate')} disabled={!base}><PenLine size={14} />Annoter</button>
          </div>
        )}
        <div className="row gap8 lb-actions">
          {it.kind === 'video' && onCaptureFrame && (
            <button type="button" className="btn primary small" onClick={captureFrame} disabled={capturing} title={`Capturer l’image à ${fmtShort(videoTime)} : elle sera ajoutée au canevas comme nœud image`}>
              {capturing ? <Spinner size={14} /> : <Camera size={14} />}Capturer l’image
            </button>
          )}
          <button type="button" className="btn ghost small lb-btn" onClick={handleDownload}><Download size={14} />Télécharger</button>
          {isImage && mode !== 'view' && onEditDone && <button type="button" className="btn ghost small lb-btn" onClick={() => finish('add')} disabled={exporting || !base}><Plus size={14} />Ajouter au canevas</button>}
          {isImage && onEditDone && <button type="button" className="btn primary small" onClick={() => finish('send')} disabled={exporting || !base} title="Ajoute l’image modifiée au canevas et crée un nœud image relié, prêt à générer">{exporting ? <Spinner size={14} /> : <Sparkles size={14} />}Envoyer au modèle</button>}
          <button type="button" className="icon-btn" onClick={requestClose} aria-label="Fermer"><X size={18} /></button>
        </div>
      </div>

      {mode === 'view' && index > 0 && <button type="button" className="lb-nav left" onClick={() => goTo(index - 1)} aria-label="Précédent"><ChevronLeft size={26} /></button>}
      {it.kind === 'video' ? (
        <video ref={videoRef} key={it.url} src={it.url} controls autoPlay className="lb-media" onTimeUpdate={(e) => setVideoTime(e.currentTarget.currentTime || 0)} onSeeked={(e) => setVideoTime(e.currentTarget.currentTime || 0)} />
      ) : loadError ? (
        <div className="lb-error">Impossible de charger cette image.</div>
      ) : base ? (
        <div className="ie-stage">
          <canvas ref={canvasRef} className={cx('ie-canvas', mode !== 'view' && mode)} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} />
          {textDraft && (
            <input className="ie-text-input" autoFocus value={textDraft.value} placeholder="Texte…" spellCheck={false}
              style={{ left: `${(textDraft.x / base.width) * 100}%`, top: `${(textDraft.y / base.height) * 100}%`, color: color === '#ffffff' ? '#fff' : color }}
              onChange={(e) => setTextDraft({ ...textDraft, value: e.target.value })}
              onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); commitText(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setTextDraft(null); } }}
              onBlur={commitText} />
          )}
        </div>
      ) : (
        <img key={it.url} src={shownUrl} alt="" className="lb-media" />
      )}
      {mode === 'view' && index < items.length - 1 && <button type="button" className="lb-nav right" onClick={() => goTo(index + 1)} aria-label="Suivant"><ChevronRight size={26} /></button>}

      {isImage && base && mode === 'annotate' && (
        <div className="ie-toolbar" role="toolbar" aria-label="Outils d’annotation">
          <div className="ie-group">
            {TOOLS.map((t) => { const Icon = t.icon; return <button key={t.id} type="button" className={cx('ie-tool', tool === t.id && 'on')} onClick={() => { if (textDraft) commitText(); setTool(t.id); }} title={t.label} aria-label={t.label}><Icon size={16} /></button>; })}
          </div>
          <span className="ie-sep" />
          <div className="ie-group ie-colors">
            {COLORS.map((c) => <button key={c} type="button" className={cx('ie-color', color === c && 'on')} style={{ background: c }} onClick={() => setColor(c)} aria-label={`Couleur ${c}`} title={`Couleur ${c}`} />)}
            <label className="ie-color-custom" title="Couleur personnalisée"><input type="color" value={color} onChange={(e) => setColor(e.target.value)} aria-label="Couleur personnalisée" /></label>
          </div>
          <span className="ie-sep" />
          <div className="ie-group">
            {[1, 2, 3].map((v) => <button key={v} type="button" className={cx('ie-tool ie-stroke', stroke === v && 'on')} onClick={() => setStroke(v)} title={`Épaisseur ${v === 1 ? 'fine' : v === 2 ? 'moyenne' : 'épaisse'} (${v})`} aria-label={`Épaisseur ${v}`}><span style={{ width: 4 + v * 3, height: 4 + v * 3 }} /></button>)}
          </div>
          <span className="ie-sep" />
          <div className="ie-group">
            <button type="button" className="ie-tool" onClick={undo} disabled={!shapes.length} title="Annuler (Ctrl+Z)" aria-label="Annuler"><Undo2 size={16} /></button>
            <button type="button" className="ie-tool" onClick={redo} disabled={!redoStack.length} title="Rétablir (Ctrl+Y)" aria-label="Rétablir"><Redo2 size={16} /></button>
            <button type="button" className="ie-tool" onClick={clearShapes} disabled={!shapes.length} title="Effacer toutes les annotations" aria-label="Effacer"><Eraser size={16} /></button>
          </div>
          <span className="ie-sep" />
          <button type="button" className="btn primary small" onClick={() => { if (textDraft) commitText(); enterMode('view'); }}><Check size={14} />Terminé</button>
        </div>
      )}
      {isImage && base && mode === 'crop' && (
        <div className="ie-toolbar" role="toolbar" aria-label="Outils de recadrage">
          <span className="ie-label">Format</span>
          <div className="ie-group">
            {RATIO_OPTIONS.map((r) => <button key={r.id} type="button" className={cx('ie-ratio', cropRatio === r.id && 'on')} onClick={() => setRatio(r.id)}>{r.label}</button>)}
          </div>
          <span className="ie-sep" />
          <button type="button" className="ie-tool ie-textbtn" onClick={() => { setCrop(null); }} disabled={!crop} title="Toute l’image">Tout</button>
          <button type="button" className="btn primary small" onClick={applyCrop} disabled={!crop || crop.w < 8 || crop.h < 8}><Check size={14} />Appliquer le recadrage</button>
        </div>
      )}
    </div>,
    document.body,
  );
}
