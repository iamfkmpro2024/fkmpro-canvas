// Agent skills: instruction packs written by the user, one Markdown file per skill in data/skills/<nom>.md
// (editable with any text editor, importable from Claude-style SKILL.md files). The file name is the tag:
// "/nom" in the agent chat. Deleting or replacing a skill keeps the previous file in data/skills/corbeille.
import fs from 'node:fs';
import path from 'node:path';
import { currentWorkspace } from './workspace.mjs';
import { HttpError, writeTextAtomic } from './util.mjs';
import { listZipEntries, readZipEntry } from './zip.mjs';
import { SKILL_SLUG_RE, SKILL_LIMITS, checkSkill, parseSkillFile, serializeSkill, skillTokens, slugify } from '../src/shared/skills.js';

const dir = () => path.join(currentWorkspace().root, 'skills');
const trashDir = () => path.join(dir(), 'corbeille');
const caches = new Map(); // workspace key -> Map(slug -> { mtimeMs, size, skill })
const cache = () => { const k = currentWorkspace().key; if (!caches.has(k)) caches.set(k, new Map()); return caches.get(k); };

const fileOf = (slug) => {
  if (!SKILL_SLUG_RE.test(String(slug || ''))) throw new HttpError(400, 'Nom de skill invalide.');
  return path.join(dir(), `${slug}.md`);
};

function load(slug) {
  const file = fileOf(slug);
  let st;
  try { st = fs.statSync(file); } catch { cache().delete(slug); return null; }
  if (!st.isFile()) return null;
  const c = cache().get(slug);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.skill;
  let skill;
  if (st.size > SKILL_LIMITS.file) skill = { slug, title: slug, description: '', body: '', canvases: [], error: 'Fichier trop gros (400 Ko max) : ignoré.' };
  else {
    const p = parseSkillFile(fs.readFileSync(file, 'utf8'), `${slug}.md`);
    skill = { slug, title: p.title, description: p.description, body: p.body, canvases: p.canvases };
  }
  skill.updatedAt = Math.round(st.mtimeMs);
  cache().set(slug, { mtimeMs: st.mtimeMs, size: st.size, skill });
  return skill;
}

const summary = (s) => ({ slug: s.slug, title: s.title, description: s.description, canvases: s.canvases, updatedAt: s.updatedAt, chars: s.body.length, tokens: skillTokens(s.body), ...(s.error ? { error: s.error } : {}) });

export function listSkills() {
  let names = [];
  try { names = fs.readdirSync(dir()); } catch { return []; }
  return names.filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)).filter((s) => SKILL_SLUG_RE.test(s))
    .map(load).filter(Boolean).map(summary).sort((a, b) => a.title.localeCompare(b.title, 'fr'));
}
export function getSkill(slug) {
  const s = load(slug);
  if (!s) throw new HttpError(404, `Skill introuvable : /${slug}`);
  return { ...s, tokens: skillTokens(s.body) };
}

function stamp() { return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19); }
function toTrash(slug) { // the previous version is kept, never silently lost
  const file = fileOf(slug);
  if (!fs.existsSync(file)) return;
  fs.mkdirSync(trashDir(), { recursive: true });
  fs.copyFileSync(file, path.join(trashDir(), `${slug}.${stamp()}.md`));
  try { // keep the 200 most recent copies
    const old = fs.readdirSync(trashDir()).filter((n) => n.endsWith('.md')).map((n) => ({ n, t: fs.statSync(path.join(trashDir(), n)).mtimeMs })).sort((a, b) => b.t - a.t).slice(200);
    for (const o of old) fs.rmSync(path.join(trashDir(), o.n), { force: true });
  } catch { /* best effort */ }
}

function validate(data) {
  const { skill, errors } = checkSkill(data);
  if (errors.length) throw new HttpError(400, errors.join(' '));
  return skill;
}
function write(skill) {
  writeTextAtomic(fileOf(skill.slug), serializeSkill(skill));
  cache().delete(skill.slug);
  return getSkill(skill.slug);
}

export function createSkill(body = {}) {
  const skill = validate(body);
  if (load(skill.slug)) throw new HttpError(409, `Le skill /${skill.slug} existe déjà : choisis un autre nom.`);
  if (listSkills().length >= SKILL_LIMITS.count) throw new HttpError(400, `Trop de skills (${SKILL_LIMITS.count} max).`);
  return write(skill);
}

export function updateSkill(slug, body = {}) {
  const cur = getSkill(slug);
  const next = { ...cur };
  for (const k of ['slug', 'title', 'description', 'body', 'canvases']) if (body[k] !== undefined) next[k] = body[k];
  const skill = validate(next);
  if (skill.slug !== slug && load(skill.slug)) throw new HttpError(409, `Le skill /${skill.slug} existe déjà : choisis un autre nom.`);
  if (skill.body !== cur.body || skill.description !== cur.description || skill.title !== cur.title) toTrash(slug);
  const out = write(skill);
  if (skill.slug !== slug) { fs.rmSync(fileOf(slug), { force: true }); cache().delete(slug); } // renamed: new file written first
  return out;
}

// Links (or unlinks) a skill to a canvas: a linked skill is active on that canvas without being tagged.
export function linkSkill(slug, canvasId, on) {
  const cur = getSkill(slug);
  const set = new Set(cur.canvases);
  if (on) set.add(canvasId); else set.delete(canvasId);
  return updateSkill(slug, { canvases: [...set] });
}

export function deleteSkill(slug) {
  if (!load(slug)) throw new HttpError(404, `Skill introuvable : /${slug}`);
  toTrash(slug);
  fs.rmSync(fileOf(slug), { force: true });
  cache().delete(slug);
}

// ZIP archive -> skill drafts (not saved yet: the caller reviews or creates them).
// A skill folder (SKILL.md, Claude-style or ours) is preferred; otherwise the .md files at the archive root.
const ZIP_IGNORED_MD = /^(readme|changelog|licen[cs]e|contributing|security|index)\.md$/i;
const zipEntryOk = (name) => {
  if (!name || name.endsWith('/')) return false;
  const parts = name.split('/');
  return !parts.some((p) => !p || p === '.' || p === '..' || p.startsWith('.') || p === '__MACOSX');
};
export function importSkillsZip(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, 'Fichier ZIP vide.');
  if (buf.length > SKILL_LIMITS.zip) throw new HttpError(400, 'ZIP trop gros (20 Mo max).');
  let entries;
  try { entries = listZipEntries(buf); } catch (e) { throw new HttpError(400, e.message || 'Fichier ZIP invalide.'); }
  const files = entries.filter((e) => zipEntryOk(e.name));
  const md = files.filter((e) => /\.(md|markdown)$/i.test(e.name));
  if (!md.length) throw new HttpError(400, 'Aucun fichier Markdown trouvé dans ce ZIP : ajoute un SKILL.md (ou un .md) au skill.');
  const base = (n) => n.slice(n.lastIndexOf('/') + 1).toLowerCase();
  const depth = (n) => n.split('/').length;
  let chosen = md.filter((e) => base(e.name) === 'skill.md');
  if (!chosen.length) {
    const useful = md.filter((e) => !ZIP_IGNORED_MD.test(base(e.name)));
    const root = useful.filter((e) => depth(e.name) === 1);
    chosen = root.length ? root : useful.length ? useful : md;
  }
  if (chosen.length > 50) throw new HttpError(400, 'Trop de skills dans ce ZIP (50 max).');
  const out = []; const skipped = [];
  for (const e of chosen) {
    let text;
    try { text = readZipEntry(buf, e, { maxBytes: SKILL_LIMITS.file }).toString('utf8'); }
    catch (err) { skipped.push(`${e.name} (${err.message})`); continue; }
    const parts = e.name.split('/').filter(Boolean);
    const folder = parts.length > 1 ? parts[parts.length - 2] : '';
    // folder name gives the default slug of a SKILL.md ("mon-skill/SKILL.md" -> /mon-skill), unless front matter has a name
    const pseudo = base(e.name) === 'skill.md' && folder && !/^skill$/i.test(folder) ? `${folder}.md` : e.name;
    const p = parseSkillFile(text, pseudo);
    if (!p.slug) p.slug = slugify(folder) || 'skill-importe';
    out.push({ slug: p.slug, title: p.title, description: p.description, body: p.body, canvases: p.canvases, warnings: [...p.warnings], path: e.name });
  }
  if (!out.length) throw new HttpError(400, `Aucun skill importable dans ce ZIP : ${skipped.join(' · ')}`);
  const annexes = files.filter((f) => !chosen.includes(f));
  if (annexes.length) {
    const names = annexes.slice(0, 3).map((n) => n.name.slice(n.name.lastIndexOf('/') + 1)).join(', ');
    const note = `${annexes.length} fichier${annexes.length > 1 ? 's' : ''} annexe${annexes.length > 1 ? 's' : ''} du ZIP ignoré${annexes.length > 1 ? 's' : ''} (${names}${annexes.length > 3 ? '…' : ''}) : seuls les SKILL.md / .md sont importés.`;
    for (const s of out) s.warnings.push(note);
  }
  return { skills: out };
}

// Skills in force for an agent step: tagged in the conversation (kept until removed) + linked to the canvas.
export function activeSkills(slugs = [], canvasId = null) {
  const out = []; const seen = new Set();
  for (const s of slugs) {
    let k = null;
    try { k = load(s); } catch { /* invalid name in an old conversation */ }
    if (k && !k.error && !seen.has(k.slug)) { seen.add(k.slug); out.push({ ...k, why: 'tag' }); }
  }
  if (canvasId) {
    for (const sum of listSkills()) {
      if (sum.error || seen.has(sum.slug) || !sum.canvases.includes(canvasId)) continue;
      const k = load(sum.slug); if (k) { seen.add(k.slug); out.push({ ...k, why: 'projet' }); }
    }
  }
  return out;
}
