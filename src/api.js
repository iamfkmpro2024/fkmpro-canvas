// Thin client for the local server API. The session token protects every write request.
let session = null;

export function clearSession() { session = null; }
function unauthorized() {
  session = null;
  window.dispatchEvent(new Event('videowise:unauthorized'));
}

export async function getSession(force = false) {
  if (!session || force) {
    const r = await fetch('/api/session', { cache: 'no-store' });
    if (r.status === 401) { unauthorized(); throw new ApiError('Connexion requise — connectez-vous pour continuer.', 401); }
    if (!r.ok) throw new Error('Serveur local injoignable — relance « Lancer-Videowise ».');
    session = await r.json();
  }
  return session;
}

export class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } }

async function call(method, path, body, { raw = false, headers = {}, keepalive = false, retried = false } = {}) {
  const s = method === 'GET' ? session : await getSession();
  const init = { method, headers: { ...(s ? { 'X-FKM-Token': s.token } : {}), ...headers }, keepalive, cache: 'no-store' };
  if (body !== undefined) {
    if (raw) init.body = body;
    else { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  }
  let r;
  try { r = await fetch(path, init); } catch { throw new ApiError('Serveur local injoignable — la fenêtre « Videowise » est-elle ouverte ?', 0); }
  if (r.status === 401) { unauthorized(); const j = await r.json().catch(() => null); throw new ApiError(j?.error || 'Connexion requise — connectez-vous pour continuer.', 401); }
  if (r.status === 403 && !retried) { await getSession(true); return call(method, path, body, { raw, headers, keepalive, retried: true }); }
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json().catch(() => null) : await r.text();
  if (!r.ok) throw new ApiError((data && data.error) || (typeof data === 'string' && data) || `Erreur ${r.status}`, r.status);
  return data;
}

const q = (o) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o || {})) if (v !== undefined && v !== null && v !== '') p.set(k, v); const s = p.toString(); return s ? `?${s}` : ''; };

// Streamed POST (Server-Sent Events): onEvent(name, data) for each event, until the server closes the stream.
export async function streamPost(path, body, onEvent, signal, retried = false) {
  const s = await getSession(retried);
  let r;
  try { r = await fetch(path, { method: 'POST', headers: { 'X-FKM-Token': s.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal, cache: 'no-store' }); }
  catch (e) { if (signal?.aborted) throw e; throw new ApiError('Serveur local injoignable — la fenêtre « Videowise » est-elle ouverte ?', 0); }
  if (r.status === 401) { unauthorized(); const j = await r.json().catch(() => null); throw new ApiError(j?.error || 'Connexion requise — connectez-vous pour continuer.', 401); }
  if (r.status === 403 && !retried) return streamPost(path, body, onEvent, signal, true); // server restarted: new session token
  if (!r.ok) { const j = await r.json().catch(() => null); throw new ApiError(j?.error || `Erreur ${r.status}`, r.status); }
  const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (let i; (i = buf.indexOf('\n\n')) >= 0;) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      let ev = 'message'; let data = '';
      for (const line of chunk.split('\n')) { if (line.startsWith('event:')) ev = line.slice(6).trim(); else if (line.startsWith('data:')) data += line.slice(5).trim(); }
      if (data) { let d = null; try { d = JSON.parse(data); } catch { /* ignore */ } if (d) onEvent(ev, d); }
    }
  }
}

export const API = {
  session: getSession,
  catalog: (refresh) => call('GET', `/api/catalog${refresh ? '?refresh=1' : ''}`),
  balance: () => call('GET', '/api/balance'),
  settings: () => call('GET', '/api/settings'),
  saveSettings: (patch) => call('PUT', '/api/settings', patch),
  testProvider: (name) => call('POST', `/api/providers/${name}/test`),
  quoteJob: (name, input) => call('POST', `/api/providers/${name}/quote`, input),
  stats: () => call('GET', '/api/stats'),
  openDataFolder: () => call('POST', '/api/open-data-folder'),
  workspace: () => call('GET', '/api/workspace'),
  wallet: () => call('GET', '/api/wallet'),
  adminOverview: () => call('GET', '/api/admin/overview'),
  adminWorkspaces: () => call('GET', '/api/admin/workspaces'),
  adminAdjustCredits: (key, data) => call('PATCH', `/api/admin/workspaces/${encodeURIComponent(key)}/credits`, data),
  adminResolveHold: (id, data) => call('POST', `/api/admin/holds/${encodeURIComponent(id)}/resolve`, data),

  canvases: () => call('GET', '/api/canvases'),
  createCanvas: (data) => call('POST', '/api/canvases', data),
  getCanvas: (id) => call('GET', `/api/canvases/${id}`),
  saveCanvas: (id, data, opts) => call('PUT', `/api/canvases/${id}`, data, opts),
  patchCanvas: (id, data) => call('PATCH', `/api/canvases/${id}`, data),
  deleteCanvas: (id) => call('DELETE', `/api/canvases/${id}`),
  duplicateCanvas: (id) => call('POST', `/api/canvases/${id}/duplicate`),

  folders: (scope) => call('GET', `/api/folders${q({ scope })}`),
  createFolder: (name, scope = 'canvas') => call('POST', '/api/folders', { name, scope }),
  renameFolder: (id, name) => call('PATCH', `/api/folders/${id}`, { name }),
  deleteFolder: (id) => call('DELETE', `/api/folders/${id}`),

  assets: (query) => call('GET', `/api/assets${q(query)}`),
  upload: (file, { canvasId, library, category } = {}) => call('POST', '/api/assets', file, {
    raw: true,
    headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name || 'fichier'), ...(canvasId ? { 'X-Canvas-Id': canvasId } : {}), ...(library ? { 'X-Library': '1' } : {}), ...(category ? { 'X-Category': category } : {}) },
  }),
  asset: (id) => call('GET', `/api/assets/${id}`),
  patchAsset: (id, data) => call('PATCH', `/api/assets/${id}`, data),
  deleteAsset: (id) => call('DELETE', `/api/assets/${id}`),

  jobs: (query) => call('GET', `/api/jobs${q(query)}`),
  createJob: (input) => call('POST', '/api/jobs', input),
  checkJob: (id) => call('POST', `/api/jobs/${id}/check`),
  assist: (input) => call('POST', '/api/assist', input),

  presets: () => call('GET', '/api/presets'),
  createPreset: (data) => call('POST', '/api/presets', data),
  updatePreset: (id, data) => call('PATCH', `/api/presets/${id}`, data),
  deletePreset: (id) => call('DELETE', `/api/presets/${id}`),
  setPresetCover: (presetId, assetId) => call('PUT', `/api/presets/covers/${presetId}`, { assetId }),

  previewJob: (input) => call('POST', '/api/jobs/preview', input),
  balances: (refresh = false) => call('GET', `/api/balances${refresh ? '?refresh=1' : ''}`),
  testStorage: () => call('POST', '/api/storage/test'),
  sheets: () => call('GET', '/api/continuity'),
  createSheet: (data) => call('POST', '/api/continuity', data),
  updateSheet: (id, data) => call('PATCH', `/api/continuity/${id}`, data),
  deleteSheet: (id) => call('DELETE', `/api/continuity/${id}`),
  derive: (input) => call('POST', '/api/media/derive', input),
  previzStart: (input) => call('POST', '/api/previz/start', input),
  previzFrame: (id, blob) => call('POST', `/api/previz/frame/${id}`, blob, { raw: true, headers: { 'Content-Type': 'image/jpeg' } }),
  previzFinish: (id) => call('POST', `/api/previz/finish/${id}`, {}),
  previzCancel: (id) => call('POST', `/api/previz/cancel/${id}`, {}),
  assetsMeta: (ids) => call('GET', `/api/assets-meta?ids=${ids.join(',')}`),
  agentInfo: () => call('GET', '/api/agent/info'),
  agentConversations: () => call('GET', '/api/agent/conversations'),
  agentConversation: (id) => call('GET', `/api/agent/conversations/${id}`),
  renameAgentConversation: (id, title) => call('PATCH', `/api/agent/conversations/${id}`, { title }),
  patchAgentConversation: (id, data) => call('PATCH', `/api/agent/conversations/${id}`, data),
  skills: () => call('GET', '/api/skills'),
  skill: (slug) => call('GET', `/api/skills/${encodeURIComponent(slug)}`),
  createSkill: (data) => call('POST', '/api/skills', data),
  importSkillsZip: (file) => call('POST', '/api/skills/import-zip', file, { raw: true, headers: { 'Content-Type': 'application/zip' } }),
  updateSkill: (slug, data) => call('PATCH', `/api/skills/${encodeURIComponent(slug)}`, data),
  linkSkill: (slug, canvasId, on) => call('PUT', `/api/skills/${encodeURIComponent(slug)}/canvases/${canvasId}`, { on }),
  deleteSkill: (slug) => call('DELETE', `/api/skills/${encodeURIComponent(slug)}`),
  deleteAgentConversation: (id) => call('DELETE', `/api/agent/conversations/${id}`),
  agentToolResult: (runId, callId, result) => call('POST', `/api/agent/runs/${runId}/tool-result`, { callId, result }),
  stopAgent: (runId) => call('POST', `/api/agent/runs/${runId}/stop`),
  agentRunMessage: (runId, text) => call('POST', `/api/agent/runs/${runId}/message`, { text }),
};
