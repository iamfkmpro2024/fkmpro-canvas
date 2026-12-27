// One-time move of legacy single-tenant root data into the first platform admin's personal workspace.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, WORKSPACES_DIR, rootForKey, isSaasMode } from './workspace.mjs';
import { readJsonSafe, writeJsonAtomic } from './util.mjs';

const MARKER = path.join(DATA_DIR, '.tenant-migrated');
const LEGACY_DIRS = ['canvases', 'files', 'trash', 'skills', 'agent', 'previz', 'thumbs', 'refcache'];
const LEGACY_FILES = ['canvases.json', 'folders.json', 'assets.json', 'jobs.json', 'presets.json', 'continuity.json', 'transport.json'];

function moveEntry(src, dest) {
  if (!fs.existsSync(src)) return;
  if (!fs.existsSync(dest)) {
    try { fs.renameSync(src, dest); return; } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      fs.cpSync(src, dest, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
      return;
    }
  }
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (path.basename(dest) === 'skills' && name === 'corbeille') {
        // merge trash preserving old versions
        const t = path.join(dest, 'corbeille'); fs.mkdirSync(t, { recursive: true });
        for (const f of fs.readdirSync(path.join(src, name))) {
          const to = path.join(t, f);
          if (!fs.existsSync(to)) fs.renameSync(path.join(src, name, f), to);
        }
        continue;
      }
      moveEntry(path.join(src, name), path.join(dest, name));
    }
    try { fs.rmdirSync(src); } catch { /* not empty */ }
  }
}

export function legacyMigrationPending() {
  if (fs.existsSync(MARKER)) return false;
  const hasDir = LEGACY_DIRS.some((d) => {
    const p = path.join(DATA_DIR, d);
    try { return fs.existsSync(p) && fs.readdirSync(p).length > 0; } catch { return false; }
  });
  const hasFile = LEGACY_FILES.some((f) => fs.existsSync(path.join(DATA_DIR, f)));
  return hasDir || hasFile;
}

export function migrateLegacyData(workspaceKey, userId) {
  if (!isSaasMode() || fs.existsSync(MARKER)) return false;
  if (!legacyMigrationPending()) { try { writeJsonAtomic(MARKER, { at: Date.now(), empty: true }); } catch {} return false; }
  const dest = rootForKey(workspaceKey);
  fs.mkdirSync(dest, { recursive: true });
  for (const d of LEGACY_DIRS) moveEntry(path.join(DATA_DIR, d), path.join(dest, d));
  for (const f of LEGACY_FILES) moveEntry(path.join(DATA_DIR, f), path.join(dest, f));
  // copy workspace preferences from the legacy combined settings file (platform keys stay in the root file)
  const legacy = readJsonSafe(path.join(DATA_DIR, 'settings.json'), {});
  const prefsSrc = {};
  for (const k of ['defaults', 'agent', 'place', 'confirmAbove']) if (legacy?.[k] !== undefined) prefsSrc[k] = legacy[k];
  if (Object.keys(prefsSrc).length) {
    const prefsFile = path.join(dest, 'settings.json');
    if (!fs.existsSync(prefsFile)) {
      if (prefsSrc.agent && typeof prefsSrc.agent === 'object') prefsSrc.agent = { ...prefsSrc.agent, roots: [] };
      writeJsonAtomic(prefsFile, prefsSrc);
    }
  }
  try { writeJsonAtomic(MARKER, { at: Date.now(), workspaceKey, userId, from: DATA_DIR }); } catch { /* best effort */ }
  console.log(`[migration] données historiques déplacées vers le workspace ${workspaceKey}`);
  return true;
}
