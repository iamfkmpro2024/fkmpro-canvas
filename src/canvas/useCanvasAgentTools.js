// Registers the open canvas editor's tool handlers with the in-app agent bridge.
// The agent never writes canvas files directly: this editor remains the single writer.
import { useEffect, useRef } from 'react';
import { API } from '../api.js';
import { getState, confirmDialog } from '../store.js';
import { uid, currentOutput, KIND_LABEL } from '../util.js';
import { REF_ROLES, roleLabel } from '../shared/multimodal.js';
import { normalizeSpec } from '../shared/previz.js';
import { registerCanvas, agentCreated } from '../agent/bridge.js';
import { resolveNodeRef, nodeRefError, resolveModelRef, fitCanvas, clipText } from '../agent/canvasView.js';
import { busyStatus } from './graph.js';

const isEditable = (el) => !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));

export default function useCanvasAgentTools({ docId, rf, nodesRef, edgesRef, nameRef, sheetsRef, setEdges, setPreviz, fns }) {
  const agentFns = useRef({});
  agentFns.current = fns;
  useEffect(() => registerCanvas({
    canvasId: docId,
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
          return { canvas: { id: docId, name: nameRef.current }, node: summ(n, undefined, true), links: es.filter((e) => e.source === n.id || e.target === n.id).map((e) => { const l = line(e); return `${l.source}>${l.target}${l.role ? `:${l.role}` : ''}`; }), summary: `« ${n.data?.title || n.id} » en détail` };
        }
        const ns = nodesRef.current.filter((n) => n.type !== 'group');
        const page = fitCanvas({ nodes: ns, edges: es.map(line), summarize: (n, L) => summ(n, L), offset: a.offset });
        return { canvas: { id: docId, name: nameRef.current }, ...page, selected: ns.filter((n) => n.selected).map((n) => n.id), summary: `${ns.length} nœuds, ${es.length} liens${page.next !== undefined ? ` (liste partielle : suite à partir de ${page.next})` : ''}` };
      },
      add_node: async (a) => {
        const F = agentFns.current;
        const type = ['image', 'video', 'text', 'audio'].includes(a.type) ? a.type : null;
        if (!type) return { error: 'type invalide (image, video, text ou audio).' };
        const near = a.near && resolveNodeRef(nodesRef.current, a.near);
        let pos;
        if (near) { const p = F.absPos(near); const sz = F.nodeSize(near); pos = F.freeSpot(p.x + sz.w + 120, p.y, 320, 260); } else { const c = F.centerPos(); pos = F.freeSpot(c.x, c.y, 320, 260); }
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
          if (Object.keys(params).length) data.params = { ...(F.newNodeData(type).params || {}), ...params };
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
  }), [docId]); // eslint-disable-line react-hooks/exhaustive-deps

}
