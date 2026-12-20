// Agent skills, offline: Markdown files (ours and Claude-style SKILL.md), "/nom" tags, the skills store
// (create, rename, pin to a canvas, delete to the bin), names that could escape the folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-skills-test-'));
process.env.FKM_DATA = DATA;
const shared = await import('../src/shared/skills.js');
const skills = await import('../server/skills.mjs');
after(() => fs.rmSync(DATA, { recursive: true, force: true }));

test('skill files: Claude SKILL.md front matter, round trip of our own files, tags in a message', () => {
  const claude = '---\nname: seedance-genjutsu\ndescription: >-\n  Plan and write reference-driven prompts\n  for Seedance.\nmetadata:\n  version: 2\nallowed-tools: [Read, Write]\n---\n\n# Seedance Genjutsu\n\nStep 1…\n';
  const p = shared.parseSkillFile(claude, 'SKILL.md');
  assert.equal(p.slug, 'seedance-genjutsu');
  assert.equal(p.title, 'Seedance Genjutsu');
  assert.equal(p.description, 'Plan and write reference-driven prompts for Seedance.');
  assert.match(p.body, /^# Seedance Genjutsu/);
  // no front matter at all: name from the file, title from the first heading
  const bare = shared.parseSkillFile('# Mes Affiches\n\nFais des affiches.', 'Affiches FKMPro.md');
  assert.equal(bare.slug, 'affiches-fkmpro'); assert.equal(bare.title, 'Mes Affiches');
  // our files survive a round trip, whatever the punctuation
  const s = { slug: 'pub-x', title: 'Pub « X » : test', description: 'Desc avec "guillemets", deux-points : et #dièse', body: '# T\n\n1. a\n2. b', canvases: ['cv_abcdef123'] };
  const back = shared.parseSkillFile(shared.serializeSkill(s), 'pub-x.md');
  assert.deepEqual({ slug: back.slug, title: back.title, description: back.description, body: back.body, canvases: back.canvases }, s);
  // a too long description is cut, with a warning
  const long = shared.parseSkillFile(`---\nname: x\ndescription: ${'a'.repeat(900)}\n---\nb`, 'x.md');
  assert.equal(long.description.length, 600); assert.equal(long.warnings.length, 1);
  // tags: only known skills, never paths, ratios or file names
  const known = new Set(['pub-x', 'users']);
  assert.deepEqual(shared.findSkillTags('/pub-x fais la pub, puis (/pub-x) encore', known), ['pub-x']);
  assert.deepEqual(shared.findSkillTags('C:/Users/x et D:/pub-x et 16:9 / 9:16 et /pub-x/y et /pub-x.md', known), []);
  assert.deepEqual(shared.findSkillTags('/USERS et /inconnu', known), ['users']);
  assert.deepEqual(shared.splitSkillTags('a /pub-x b', known), [{ text: 'a ' }, { text: '/pub-x', slug: 'pub-x' }, { text: ' b' }]);
  assert.equal(shared.slugify('Rendu archi → photo réelle !'), 'rendu-archi-photo-reelle');
  // validation shared by the editor and the server
  assert.match(shared.checkSkill({ slug: 'Pas Bon', body: 'x' }).errors[0], /Nom de tag invalide/);
  assert.match(shared.checkSkill({ slug: 'ok', body: ' ' }).errors[0], /instructions/);
  assert.deepEqual(shared.checkSkill({ slug: 'ok', body: 'x', canvases: ['cv_abcdef123', '../x', 'cv_abcdef123'] }).skill.canvases, ['cv_abcdef123']);
  for (const t of shared.SKILL_TEMPLATES) assert.deepEqual(shared.checkSkill(t).errors, [], t.slug);
});

test('skills store: create, rename, pin to a canvas, previous versions kept, names that could escape refused', () => {
  const dir = path.join(DATA, 'skills');
  const k = skills.createSkill({ slug: 'mon-skill', title: 'Mon skill', description: 'd', body: 'b' });
  assert.equal(k.slug, 'mon-skill');
  assert.throws(() => skills.createSkill({ slug: 'mon-skill', body: 'x' }), /existe déjà/);
  assert.throws(() => skills.createSkill({ slug: '../evil', body: 'x' }), /Nom de tag invalide/);
  assert.throws(() => skills.getSkill('..\\evil'), /invalide/);
  assert.throws(() => skills.updateSkill('..%2Fevil', { body: 'x' }), /invalide/);
  // rename + new instructions: the old file is gone, its previous version kept in the bin
  const r = skills.updateSkill('mon-skill', { slug: 'mon-skill-2', body: 'b2' });
  assert.equal(r.slug, 'mon-skill-2'); assert.equal(r.body, 'b2');
  assert.equal(fs.existsSync(path.join(dir, 'mon-skill.md')), false);
  assert.ok(fs.readdirSync(path.join(dir, 'corbeille')).some((n) => n.startsWith('mon-skill.')));
  // pinned to a canvas = active there without a tag
  skills.linkSkill('mon-skill-2', 'cv_abcdef123', true);
  assert.deepEqual(skills.activeSkills([], 'cv_abcdef123').map((x) => [x.slug, x.why]), [['mon-skill-2', 'projet']]);
  assert.deepEqual(skills.activeSkills([], 'cv_autre00001'), []);
  assert.deepEqual(skills.activeSkills(['mon-skill-2', 'inexistant', '../x'], null).map((x) => x.why), ['tag']);
  // a file written by hand (Notepad: BOM + CRLF) is read; junk names are ignored
  fs.writeFileSync(path.join(dir, 'main.md'), '\uFEFF---\r\nname: main\r\ndescription: "Écrit à la main"\r\n---\r\n\r\nCorps\r\n');
  fs.writeFileSync(path.join(dir, 'Mauvais Nom.md'), 'x');
  assert.equal(skills.getSkill('main').description, 'Écrit à la main');
  assert.equal(skills.getSkill('main').body, 'Corps');
  assert.deepEqual(skills.listSkills().map((x) => x.slug).sort(), ['main', 'mon-skill-2']);
  skills.deleteSkill('main');
  assert.throws(() => skills.getSkill('main'), /introuvable/);
  assert.ok(fs.readdirSync(path.join(dir, 'corbeille')).some((n) => n.startsWith('main.')));
});

// ---- ZIP archives (built here: no dependency) ------------------------------------------------
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function makeZip(files) {
  const locals = []; const centrals = []; let off = 0;
  for (const f of files) {
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const comp = f.store ? data : zlib.deflateRawSync(data);
    const name = Buffer.from(f.name, 'utf8'); const method = f.store ? 0 : 8; const crc = crc32(data);
    const lh = Buffer.alloc(30 + name.length);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26); name.copy(lh, 30);
    const ch = Buffer.alloc(46 + name.length);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42); name.copy(ch, 46);
    locals.push(lh, comp); centrals.push(ch); off += lh.length + comp.length;
  }
  const cd = Buffer.concat(centrals); const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test('zip import: SKILL.md folder, multiple .md, stored/deflate, annexes ignored, bad archives refused', () => {
  const one = skills.importSkillsZip(makeZip([
    { name: 'mon-skill/SKILL.md', data: '---\nname: mon-skill\ndescription: "Un skill zippé"\n---\n\n# Mon skill\n\n1. Étape' },
    { name: 'mon-skill/references/guide.md', data: '# Annexe\n\nDétails' },
    { name: 'mon-skill/logo.png', data: Buffer.from([1, 2, 3]) },
  ]));
  assert.equal(one.skills.length, 1);
  assert.equal(one.skills[0].slug, 'mon-skill');
  assert.equal(one.skills[0].title, 'Mon skill');
  assert.equal(one.skills[0].description, 'Un skill zippé');
  assert.match(one.skills[0].body, /Étape/);
  assert.ok(one.skills[0].warnings.some((w) => /2 fichiers annexes/.test(w)));
  // folder name becomes the slug when SKILL.md has no name in its front matter
  const folder = skills.importSkillsZip(makeZip([{ name: 'mon-skill-2/SKILL.md', data: '# Titre\n\nCorps' }]));
  assert.equal(folder.skills[0].slug, 'mon-skill-2');
  assert.equal(folder.skills[0].warnings.length, 0);
  // stored (uncompressed) entry, our exported .md files at the root, macOS junk ignored
  const multi = skills.importSkillsZip(makeZip([
    { name: 'un.md', data: '# A\n\nCorps A', store: true },
    { name: 'deux.md', data: shared.serializeSkill({ slug: 'deux', title: 'Deux', description: 'd', body: '# Deux\n\nCorps B' }) },
    { name: '__MACOSX/._un.md', data: 'x' },
  ]));
  assert.deepEqual(multi.skills.map((s) => s.slug), ['un', 'deux']);
  assert.match(multi.skills[0].body, /Corps A/);
  // errors
  assert.throws(() => skills.importSkillsZip(Buffer.from('pas un zip')), /ZIP invalide/);
  assert.throws(() => skills.importSkillsZip(makeZip([{ name: 'photo.png', data: 'x' }])), /Aucun fichier Markdown/);
});
