// Agent skills = reusable instruction packs ("procédures") written once by the user and tagged in the
// agent chat with /nom. Stored as Markdown files with a small front matter, compatible with Claude-style
// SKILL.md files (name + description; the body is the instructions). Shared by the server and the browser.

export const SKILL_LIMITS = { slug: 48, title: 80, description: 600, body: 60000, canvases: 50, count: 300, file: 400 * 1024, zip: 20 * 1024 * 1024 };
export const SKILL_SLUG_RE = /^(?!(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$)[a-z0-9][a-z0-9-]{0,47}$/; // not a Windows device name
const SAFE_ID = /^[a-z]{1,8}_[a-z0-9]{6,40}$/i;
// A tag is "/nom" at the start of the text or after a space / opening punctuation, and is not part of a
// path ("C:/Users", "/home/x", "/x.md" are never tags).
const TAG_RE = /(^|[\s(\[«"'“])\/([a-z0-9][a-z0-9-]{0,47})(?![a-z0-9\-/]|\.[a-z0-9])/gi;

export function slugify(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SKILL_LIMITS.slug).replace(/-+$/, '');
}
export const prettySlug = (slug) => String(slug || '').split('-').filter(Boolean).map((w, i) => (i ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
// Rough token count (French/English text ≈ 3.6 characters per token).
export const skillTokens = (text) => Math.ceil(String(text || '').length / 3.6);

// Slugs tagged in a text, in order of appearance, among the known ones.
export function findSkillTags(text, known) {
  const set = known instanceof Set ? known : new Set(known || []);
  const out = [];
  for (const m of String(text || '').matchAll(TAG_RE)) { const s = m[2].toLowerCase(); if (set.has(s) && !out.includes(s)) out.push(s); }
  return out;
}
// Text cut into plain parts and known tags, for display: [{ text } | { text, slug }].
export function splitSkillTags(text, known) {
  const set = known instanceof Set ? known : new Set(known || []);
  const v = String(text || ''); const out = []; let last = 0;
  for (const m of v.matchAll(TAG_RE)) {
    const slug = m[2].toLowerCase(); if (!set.has(slug)) continue;
    const start = m.index + m[1].length; const end = start + 1 + m[2].length;
    if (start > last) out.push({ text: v.slice(last, start) });
    out.push({ text: v.slice(start, end), slug });
    last = end;
  }
  if (last < v.length) out.push({ text: v.slice(last) });
  return out;
}

// ---- front matter (the small YAML subset found in SKILL.md files)
function unquote(v) {
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) { try { return JSON.parse(v); } catch { return v.slice(1, -1); } }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v.replace(/\s+#.*$/, '');
}
function parseFrontMatter(text) {
  const out = {}; const lines = text.split('\n');
  const indented = (l) => l !== undefined && (/^\s+\S/.test(l) || l.trim() === '');
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue; // lines of a nested block already consumed, or junk
    const key = m[1]; let v = m[2].trim();
    if (/^[|>][+-]?\d*$/.test(v)) { // block scalar: | keeps the lines, > folds them
      const buf = [];
      while (i + 1 < lines.length && indented(lines[i + 1])) buf.push(lines[++i]);
      const ind = Math.min(...buf.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length), 1000);
      const ls = buf.map((l) => l.slice(Math.min(ind, l.match(/^\s*/)[0].length)));
      out[key] = (v[0] === '>' ? ls.join('\n').replace(/([^\n])\n(?=[^\n])/g, '$1 ') : ls.join('\n')).trim();
      continue;
    }
    if (v === '') { // block list or nested map
      const items = []; let nested = false;
      while (i + 1 < lines.length && (indented(lines[i + 1]) || /^-\s/.test(lines[i + 1]))) {
        const l = lines[++i]; const li = /^\s*-\s+(.*)$/.exec(l);
        if (li) items.push(unquote(li[1].trim())); else if (l.trim()) nested = true;
      }
      out[key] = items.length ? items : nested ? {} : '';
      continue;
    }
    if (v.startsWith('[') && v.endsWith(']')) { out[key] = v.slice(1, -1).split(',').map((x) => unquote(x.trim())).filter(Boolean); continue; }
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^\s*-\s/.test(lines[i + 1])) v += ` ${lines[++i].trim()}`; // plain scalar on several lines
    out[key] = unquote(v);
  }
  return out;
}

// Markdown file -> skill draft. Accepts our own files and Claude-style SKILL.md (extra keys ignored).
export function parseSkillFile(text, fileName = '') {
  let src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let meta = {};
  const fm = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
  if (fm) { meta = parseFrontMatter(fm[1]); src = src.slice(fm[0].length); }
  const body = src.replace(/^\s*\n/, '').trimEnd();
  const warnings = [];
  const heading = /^\s*#\s+(.+)$/m.exec(body.split('\n').slice(0, 6).join('\n'))?.[1]?.trim() || '';
  const base = String(fileName || '').replace(/^.*[\\/]/, '').replace(/\.(md|markdown|txt)$/i, '');
  const str = (v) => (typeof v === 'string' ? v : '');
  const slug = slugify(str(meta.name) || (/^skill$/i.test(base) ? '' : base) || str(meta.title) || heading);
  let description = str(meta.description).replace(/\s+/g, ' ').trim();
  if (description.length > SKILL_LIMITS.description) { description = `${description.slice(0, SKILL_LIMITS.description - 1)}…`; warnings.push('Description raccourcie à 600 caractères.'); }
  if (body.length > SKILL_LIMITS.body) warnings.push(`Instructions très longues (${body.length} caractères) : seules les 60 000 premières sont gardées.`);
  const canvases = (Array.isArray(meta.canvases) ? meta.canvases : Array.isArray(meta.projets) ? meta.projets : []).filter((x) => SAFE_ID.test(x)).slice(0, SKILL_LIMITS.canvases);
  return { slug, title: (str(meta.title) || heading || prettySlug(slug)).slice(0, SKILL_LIMITS.title), description, body: body.slice(0, SKILL_LIMITS.body), canvases, warnings };
}

export function serializeSkill(s) {
  const lines = ['---', `name: ${s.slug}`, `title: ${JSON.stringify(String(s.title || ''))}`, `description: ${JSON.stringify(String(s.description || ''))}`];
  if (s.canvases?.length) lines.push(`canvases: [${s.canvases.join(', ')}]`);
  lines.push('---', '', String(s.body || '').trim(), '');
  return lines.join('\n');
}

// Validation shared by the editor (immediate feedback) and the server (authoritative).
export function checkSkill(d = {}) {
  const errors = [];
  const slug = String(d.slug || '').trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(slug)) errors.push('Nom de tag invalide : lettres minuscules, chiffres et tirets, 48 caractères max (ex. pub-tiktok-30s).');
  const title = String(d.title || '').replace(/\s+/g, ' ').trim().slice(0, SKILL_LIMITS.title);
  const description = String(d.description || '').replace(/\s+/g, ' ').trim();
  if (description.length > SKILL_LIMITS.description) errors.push('Description trop longue (600 caractères max).');
  const body = String(d.body || '').replace(/\r\n?/g, '\n').trim();
  if (!body) errors.push('Écris les instructions du skill.');
  if (body.length > SKILL_LIMITS.body) errors.push('Instructions trop longues (60 000 caractères max).');
  const canvases = [...new Set((Array.isArray(d.canvases) ? d.canvases : []).filter((x) => typeof x === 'string' && SAFE_ID.test(x)))].slice(0, SKILL_LIMITS.canvases);
  return { skill: { slug, title: title || prettySlug(slug), description, body, canvases }, errors };
}

// Ready-made skills the user can add in one click (then edit). Tool names are the agent's real tools.
export const SKILL_TEMPLATES = [
  {
    slug: 'pub-tiktok-30s',
    title: 'Pub TikTok 30 s (9:16)',
    description: 'Projet de pub verticale de 30 s pour un produit : canevas, plan en 6 scènes, nœuds vidéo 9:16 reliés aux photos du produit, coût vérifié avant tout lancement.',
    body: `# Pub TikTok 30 s (9:16)

Objectif : préparer sur le canevas une pub verticale de 30 s prête à générer, sans rien lancer sans mon accord.

1. Si aucun canevas n'est ouvert ou s'il s'agit d'un nouveau produit, crée un canevas « Pub – <produit> » (create_canvas).
2. Rassemble les photos du produit : pièces jointes du message, nœuds déjà présents (read_canvas), bibliothèque (search_library) ou mes dossiers (list_pc_folder puis import_pc_file). Un fichier = un nœud, avec un nom de mention : @Produit, @Logo, @Modele…
3. Écris dans un nœud texte « Plan de la pub » : accroche (0-3 s), problème, produit en action, bénéfices, preuve, appel à l'action avec le logo. 6 scènes de 5 s, en français.
4. Crée un nœud vidéo par scène, format 9:16, 5 s, avec un modèle qui accepte des images de référence (list_models). Prompt en français qui cite les références (@Produit…), le mouvement de caméra, la lumière et l'ambiance.
5. Relie les photos aux vidéos avec un rôle : identity pour le produit, style pour une ambiance, first_frame si une image doit ouvrir la scène.
6. Vérifie chaque scène avec estimate_video (gratuit) et donne-moi le coût total. Ne lance aucune génération sans mon accord.
7. Style : vrai tournage pro, fond simple, pas d'effet « IA », texte à l'écran court et lisible.`,
  },
  {
    slug: 'rendu-archi-photo',
    title: 'Rendu archi → photo réelle',
    description: 'Transforme des rendus 3D (SketchUp, D5, Lumion…) en photos d’architecture réalistes : un nœud image par rendu, même cadrage, coût annoncé avant génération.',
    body: `# Rendu archi → photo réelle

1. Prends les rendus joints au message ou sélectionnés sur le canevas ; sinon demande-moi lesquels, ou importe-les depuis le dossier que j'indique (import_pc_file).
2. Pour chaque rendu, crée un nœud image à côté (paramètre near), relié au rendu avec connect (le rendu devient @Image1), même format que le rendu (16:9, 4:3…), 2K.
3. Prompt : « Transforme @Image1 en photographie d'architecture photoréaliste. Garde exactement le même cadrage, la même architecture, les mêmes ouvertures et matériaux. Lumière naturelle réaliste, ombres douces, végétation et ciel crédibles, appareil plein format, objectif 24 mm, pas de personnes inventées, pas de texte. »
4. Ajoute à la fin du prompt l'ambiance demandée (matin, coucher de soleil, nuit éclairée, pluie…).
5. Annonce le coût total, puis lance les générations seulement si je dis oui (l'application me demande confirmation).
6. Quand c'est fini, regarde les résultats (look_at) : signale les déformations (fenêtres, verticales, toiture) et propose une correction.`,
  },
  {
    slug: 'serie-continuite',
    title: 'Série avec personnages récurrents',
    description: 'Épisodes vidéo avec les mêmes personnages et décors : fiches de continuité, mentions @, rôles des références, scène suivante enchaînée sur la dernière image.',
    body: `# Série avec personnages récurrents

1. Lis les fiches de continuité (list_continuity). Chaque personnage, décor ou voix a un nom de mention (@Rayane, @Salon, @VoixNana). S'il en manque une, propose de la créer (save_continuity_sheet) avec ses images.
2. Pour chaque scène : un nœud vidéo, prompt en français qui cite les mentions (« @Rayane entre dans @Salon… »), avec les dialogues et émotions que je donne.
3. Relie les références avec un rôle précis : identity (personnage), outfit (tenue), set (décor), voice (voix), previous (scène précédente), first_frame (image d'ouverture).
4. Respecte les limites réelles du modèle (list_models) : nombre d'images, de vidéos et d'audios de référence, durées. Vérifie avec estimate_video avant toute génération.
5. Pour enchaîner deux scènes : quand une scène est terminée, utilise continue_scene pour partir de sa dernière image.
6. Ne promets jamais une ressemblance parfaite ; signale les incohérences (vêtements, décor, lumière) entre les scènes.
7. Ne lance aucune génération sans mon accord.`,
  },
  {
    slug: '3d-previz',
    title: '3D-Previz (Three.js)',
    description: 'Transforme une idée vidéo en blockout 3D gris (Three.js) : découpage des plans, pins rayés sans membres, blocs-étiquettes, caméra animée, export MP4 24 i/s puis prompt Seedance anglais avec @Video1.',
    body: `# 3D-Previz (Three.js)

Objectif : transformer n'importe quelle idée vidéo en (1) un découpage de plans chiffré, (2) un blockout 3D gris construit dans l'outil local Prévis 3D (Three.js), (3) un MP4 propre de ce blockout, et (4) un prompt Seedance 2.5 en anglais qui utilise ce MP4 comme vidéo de référence (@Video1) avec les images de personnages et de décor (@Image1, @Image2…).

Principe central : une vidéo de référence transmet deux choses que Seedance copie, où va la caméra et comment les corps bougent. On lui donne donc une caméra à suivre et personne à copier. Le blockout décide la caméra, le cadrage, les raccords, le timing et la place des gens. Les mots décident du reste : l'identité, les vêtements, le jeu, les matériaux, le lieu, la lumière et le son.

Réponds toujours dans la langue de l'utilisateur. Le prompt Seedance, lui, s'écrit en anglais.

## 1. Règles d'or

1. Jamais de corps dans la référence : pas de mannequins, figurines, silhouettes, contours dessinés, membres, mains, pieds ni empreintes. Un corps dans la référence revient comme un corps rigide de jeu vidéo.
2. Choisis la route par clip : le plateau (plate, décor vide, caméra seule) donne le mouvement le plus naturel mais les gens atterrissent n'importe où ; les pins (figurants rayés sans membres) donnent la position, la taille à l'image et l'orientation exactes sans rien avoir à copier.
3. Le décor reste grossier et incolore : gris neutres, blocs simples, aucun détail, aucune texture, aucune lumière colorée, aucun halo, aucun marquage au sol ni damier. Plus le décor est détaillé, plus il revient. La couleur n'existe que sur les pins et les accessoires qui agissent, comme étiquettes.
4. La vidéo possède la caméra et le timing, les mots possèdent le monde. Caméra trop rapide, mauvais raccord, personnage mal placé : corrige la 3D. Mauvais look, mauvais jeu, mauvais accessoire : corrige les mots.
5. Fais bouger la caméra dans chaque clip envoyé. Un clip sans aucun mouvement de caméra revient rigide. Un plan fixe à l'intérieur d'un clip qui bouge est acceptable.
6. Donne au moins 2 secondes par plan et par effet de caméra par défaut (exception : inserts d'impact de 0,75 à 1,5 s, rares). Un clip de 30 s compte 8 à 12 plans, pas 13 à 20.
7. Décide une fois et garde fixe : axe de la route, côté du soleil, qui est à gauche ou à droite de l'écran, sens de déplacement, côté de la ligne des 180°. Les erreurs de continuité viennent de changements entre les plans.
8. Vérifie la physique : une voiture freine à 1 g au plus (distance = v² / 2a), un piéton marche à 1,2–1,8 m/s, un jogging à environ 3 m/s. Corrige la géométrie, pas la physique.
9. Un noir pur (coupe au noir) ne se fait jamais avec un objet noir : évite les coupes au noir dans le blockout, ou fais-les en post.
10. Ne prétends jamais avoir regardé une image que tu n'as pas regardée. Dis ce qui a été vérifié et ce qui ne l'a pas été.
11. Ne dépense rien sans accord : aucune génération sans un oui pour cette demande précise. Un nouveau rendu est une nouvelle prise.
12. Aucun texte, carton, timecode ni calque dans l'image du clip.

## 2. Rassembler les entrées (demande seulement ce qui manque, en un seul tour court, sinon suppose et dis-le)

- Idée ou histoire, durée totale (Seedance 2.5 accepte 4 à 30 s par génération ; garde le clip de référence à 29 s ou moins), format (16:9 par défaut ou 9:16).
- Personnages : fiches ou images (ci-jointes ou sur le canevas), taille, look et tenue exacts en mots, personnalité (elle dicte le mouvement et les micro-expressions).
- Dialogues : les répliques exactes, qui les dit, dans quel plan. Demande-les mot pour mot si la scène parle.
- Lieu : image de référence ou description. Note le côté du soleil et le sens de la route.
- Accessoires et véhicules : ce que c'est, sa taille, qui le tient ou le conduit, si sa position compte. Pas de marque, logo ni plaque lisible.
- Style : réalisme live-action par défaut. Style stylisé seulement si demandé.
- Le clip fait-il partie d'une vidéo plus longue ? Si oui, planifie toute la timeline d'abord (section 7).

## 3. Beat sheet et découpage

L'histoire d'abord, puis la 3D : chaque action a une raison, un lieu à atteindre et un changement pendant le plan. Écris un tableau : n° de plan, début–fin en secondes, ce qui se passe et pourquoi, route (pins ou plateau), mouvement de caméra (côté de départ, direction, arrivée), focale, cadrage (taille et où le cadre coupe le corps), ce qui se transmet au raccord, son. Les raccords sont des coupes franches aux limites de plans. Termine les plans sur des secondes entières ou des demi-secondes pour que le blockout et le prompt partagent les mêmes timestamps.

Règles de plan :
- Un seul mouvement nommé par plan, lent et adouci, qui commence tôt. Un whip pan, crash zoom ou punch-in est un effet de caméra et reçoit aussi ses 2 s (crash zoom : zoom en 6 images environ puis verrouillage sur les yeux 1,5 à 2 s).
- Chaque coupe est un changement net d'angle et de taille : au moins 30° autour du même sujet, ou deux tailles de plan nommées. Reste du même côté de la ligne entre deux personnages en interaction ; ne traverse que par un plan sur l'axe, un mouvement qui traverse dans le plan, ou un plan de coupe. Le sens à l'écran persiste à travers la coupe.
- Coupe sur une action : le plan B commence légèrement plus tard dans l'action que la fin du plan A (environ 4 images). Un match cut garde le sujet à la même place dans le cadre des deux côtés. Relie deux mouvements de caméra différents par la même pose de caméra au joint, pas par un fondu entre poses éloignées.
- N'entasse pas les actions : chaque passage d'objet est un risque de morphing. Environ dix actions en 15 s suffisent à faire déraper un accessoire. Moins, plus lent.
- Garde l'objet de l'histoire dans le cadre : vise entre la personne et le but.

Vocabulaire caméra par genre (choisis ce qui sert l'idée, ne recopie pas à l'aveugle) :
- Combat / action : orbite, bullet-time (action quasi figée, caméra autour jusqu'à un tour complet, contre-plongée), tonneau, spirale de grue, pull-back à grande vitesse, plongée oiseau avec rotation lente, inserts d'impact avec micro-tremblement. Ouvre sur un plan large de géographie et reviens-y tous les 4 à 6 plans.
- Poursuite / arrivée : approche frontale large à longue focale, caméra à hauteur de cabine, passage à la ligne centrale, suivi à hauteur de roue, glissement de drone.
- Produit / pub : macro push-in, orbite 360° sur plateau tournant, révélation derrière un premier plan, lent travelling avant avec sensation de faible profondeur de champ.
- Drame / dialogue : maître, puis paire champ-contrechamp, singles propres, un gros plan au tournant, puis retour au deux-shot. Lent push-in, gros plans à hauteur d'yeux à 50–85 mm avec la caméra à au moins 1,5 m des yeux.
- Clip / musique : whip pans, dolly zoom, coupes au rythme, balayages au sol.
- Installation / voyage : glissement aérien, grue montante, révélation large vers serré (route plateau).
- Horreur / suspense : montre la menace d'abord, lent push-in rampant, angle hollandais de 10 à 25°.

## 4. Construire la scène dans le Prévis 3D (Three.js)

L'outil local s'ouvre par le bouton « Prévis 3D (Three.js) » de la barre du canevas, ou s'ouvre prérempli avec l'outil open_previz. Il rend un blockout Workbench-like sans Blender : matcap studio, contours d'objet 1 px, fond gris neutre #d7d7d5, sol et blocs gris neutres, pins rayés sans membres avec point blanc à hauteur d'yeux, blocs-étiquettes colorés, caméra 36 mm, 24 i/s. Les images sont exportées sans perte (PNG) puis encodées en H.264 (1280×720 ou 720×1280), sans aucun texte ni surimpression.

Unités : mètres, Y vers le haut, sol à y = 0. Le champ y d'un bloc ou accessoire est son élévation de base (0 = posé au sol). La caméra donne pos et target en [x, y, z], une focale en mm (capteur 36 mm). yaw en degrés : 0 regarde vers +Z.

Décor de base (template) :
- « street » : rue simple (route, trottoirs, rangées de bâtiments en blocs) pour poursuites, arrivées, scènes urbaines.
- « room » : pièce à quatre murs sans plafond avec quelques masses (table, étagère, banc) pour dialogues et intérieurs.
- « studio » : sol et fond cyclone pour pub produit, portrait, démo.
- « empty » : plateau vide (sol seul) pour la route plateau : drone, révélation de lieu, établissement.

Champs du spec (JSON, onglet JSON ou outil open_previz) :
- title, template, ratio ("16:9" ou "9:16"), fps (24 par défaut).
- pins : [{ name, color (rouge, jaune, vert, bleu, orange, magenta, cyan, blanc ou #hex), height (1,0 à 2,4 m), x, z, yaw, to?: { x, z, yaw } pour un déplacement linéaire adouci sur toute la durée, keys?: [{ t, x, z, yaw, y, crouch, tilt }] }]. Les keyframes (prioritaires sur to) animent la racine : t en secondes sur tout le clip, y = hauteur (saut), crouch = échelle verticale (< 1 accroupi, le pin se raccourcit sans se plier), tilt = inclinaison en degrés (chute). Champs omis hérités de la clé précédente.
- props : [{ name, color, shape ("box" ou "pill"), x, y, z, w, h, d, rot }]. Un accessoire qui agit (valise, téléphone, clé, véhicule qui roule) est un bloc-étiquette : une seule couleur, sa taille réelle, aucun détail. Un produit est une pilule (pill). Un véhicule garé qui ne fait rien est laissé de côté.
- blocks : blocs gris personnalisés en plus du template : [{ x, y, z, w, h, d, rot, tone ("light" | "mid" | "dark" | "road") }].
- background : [{ t, color }] pour animer la couleur du monde (fond gris #d7d7d5 par défaut ; #000000 pour une coupe au noir ; interpolation linéaire, deux clés rapprochées = coupe franche).
- shots : [{ name, duration (secondes, 0,5 à 20), ease ("smooth" | "linear" | "in" | "out"), from: { pos:[x,y,z], target:[x,y,z], lens, roll }, to: { pos, target, lens, roll }, shake (0 à 2) }]. roll en degrés (0→360 = tonneau complet ; 10–25° = angle hollandais). shake ajoute une secousse d'impact déterministe en début de plan, décroissante. Dolly zoom : faire varier la focale et la distance à la cible du même rapport (distance × lensTo/lensFrom) pour garder le sujet de la même taille.

Règles des pins :
- Chaque personne est un pin : corps fin rayé à largeur d'épaules, petite tête rayée, aussi grand que la personne, point blanc à hauteur d'yeux du côté qu'elle regarde. Le devant local est +Z.
- Jamais de membres, jamais de marques au sol pour la marche. Mains, pieds, démarche, boiterie, trébuchement viennent des mots. Un plan sur les mains ou les pieds est un mouvement de caméra plus un pin, avec l'action écrite en détail.
- Une couleur fixe par personnage pour tout le projet (rouge, jaune, vert, bleu, orange, magenta, cyan, blanc, dans cet ordre), notée dans un tableau de cast pour que chaque prompt dise « le figurant rayé rouge et noir est Alex ». Trois pins espacés sont testés ; au-delà, reste prudent.
- Un pin avec to marche en ligne droite adoucie sur toute la durée du clip. Avec keys, tu peux enchaîner marche, saut (y), accroupissement (crouch) et chute (tilt) sur toute la durée, sans jamais ajouter de membres. Les pins dont la caméra occupe le volume sont masqués automatiquement (plan POV / par-dessus l'épaule).
- Un accessoire ne doit pas ressembler à une partie du corps : pas de sphère pour un poing.

## 5. Animer la caméra et vérifier

Chaque plan est une fonction du temps : position et cible interpolées (adoucies), focale et roulis interpolés, shake déterministe éventuel, orientation look-at. Une coupe est simplement un saut entre deux plans ; une coupe au noir se fait par les clés de fond (background). Pour chaque plan, vérifie :
- la caméra n'est pas dans un bloc du décor ;
- chaque pin important est dans le cadre (entre 3 % et 97 % de l'image) et visible (pas masqué par un mur) ;
- la taille et la position du pin au milieu du plan correspondent au cadrage prévu (note-les pour le prompt) ;
- le clip bouge : au moins un plan avec un vrai mouvement de caméra (travel > 0,15 m ou rotation > 3° ou changement de focale > 3 mm). Refuse un clip dont tous les plans sont fixes ;
- chaque plan dure au moins 2 s, sauf insert d'impact autorisé ;
- entre deux plans du même sujet, l'azimut change d'au moins 30° ou la taille change de deux crans ;
- en gros plan, la caméra est à au moins 1,5 m des yeux ;
- aucun pin n'intersecte un autre pin ni un bloc ;
- le raccord entre le dernier plan d'un clip et le premier du clip suivant garde la même pose (caméra, pins) quand il s'agit d'un match cut.

L'outil n'affiche pas de rapport automatique : fais ces vérifications en lisant le spec (positions, cibles, focales) et en vérifiant quelques images du rendu si tu peux les regarder. Dis clairement ce que tu as vérifié.

## 6. Exporter le MP4 et l'utiliser

1. L'utilisateur (ou toi via open_previz puis validation) vérifie l'aperçu dans l'outil puis clique « Exporter en MP4 vers le canevas ». L'export rend les images PNG sans perte à 24 i/s et ffmpeg encode un H.264 propre, sans texte ni audio.
2. Le MP4 devient un nœud vidéo « Prévis 3D — <titre> » sur le canevas. C'est un fichier normal : tu peux le lire avec read_canvas, le copier, l'extraire avec video_tool si besoin.
3. Crée le nœud vidéo Seedance (ou réutilise celui prévu) et relie le nœud prévis avec le rôle caméra/mouvement (connect, role "camera" ou "motion"), les images de personnages (identity / face / outfit), les images de lieu (set / environment), les accessoires (prop), etc.
4. Dans le prompt, cite le prévis comme @Video1 et les images comme @Image1, @Image2… Vérifie l'ordre réel des références sur le nœud (read_canvas) car la numérotation suit l'ordre des références du nœud.
5. Si le clip de référence est trop long pour le modèle, découpe-le le long des coupes avec video_tool (segment) et utilise les morceaux comme références séparées. Un prévis de plus de 30 s doit être partagé en fenêtres de 29–30 s.

Avant toute génération : lis les limites réelles du modèle (list_models : nombre d'images, de vidéos et d'audios de référence, durées, formats), vérifie le coût avec estimate_video (gratuit), puis demande l'accord de l'utilisateur. Ne lance jamais une génération sans un oui explicite. Un job en file ne s'annule pas toujours.

## 7. Prompt Seedance (en anglais)

Structure, dans l'ordre :
1. 【Generation Goal】 une ou deux phrases : l'action, le lieu, la personne, ce que raconte le moment.
2. 【Dialogue, exact words】 seulement si quelqu'un parle, près du début, avec les répliques exactes et qui parle.
3. 【Reference Asset Roles】 les phrases verrouillées. Version pins :
   « @Video1 is a 3D previz blockout. Follow its camera movement, framing, cuts and timing exactly. Every grey block in @Video1 is only a placeholder for a real object described below. The striped stand-ins and label-coloured blocks in @Video1 are only position, size and facing markers and must never appear in the video: do not copy stripes, capsules, white dots, flat label colours or grey blocks. »
   Version plateau :
   « @Video1 is a 3D previz blockout of the empty set. Follow its camera movement, framing, cuts and timing exactly. Every grey block in @Video1 is only a placeholder for a real object described below; never show grey blockout shapes in the video. »
   Puis pour chaque image : « @Image1 is the identity reference for Alex; use only the face, hairstyle and wardrobe described below. » (adapte le rôle : décor, accessoire, produit).
4. 【Subjects and Relationships】 quel stand-in ou étiquette est quelle personne ou quel objet, tenue en mots simples, le lieu en couleurs, matériaux, lumière, brume, usure et saleté. Dis qui tient quoi dans chaque plan, car les pins n'ont pas de mains. Répète la tenue et l'état des accessoires clés à chaque plan.
5. 【Camera and Event Script】 par plan : la caméra écrite avec les chiffres du blockout (focale, hauteur, distance, côté de départ, direction, vitesse, arrivée) et la ligne de cadrage, puis le jeu avec un mobile et un changement, ce qui se transmet au raccord. Termine par la ligne de mouvement humain verrouillée (« Natural human movement only: relaxed, weight-bearing, with inertia and follow-through; no stiff or robotic motion. »), la ligne de son (sons naturels par plan, pas de musique) finissant par « There is no music of any kind. » sauf si la musique est demandée, la ligne de look (caméra et optique réelles, grain naturel, halation douce, faible profondeur de champ, lumière motivée, brume réelle, lieu usé et réel) et la phrase de secours anti-montage (« The edit is fixed by @Video1: keep every cut, shot duration and camera move exactly as in @Video1. »).
6. 【Maintain Consistency】 ce qui ne doit pas dériver : visages, tenues, accessoires, géographie, côté du soleil, axe de la route, sens de déplacement.

Règles d'écriture strictes :
- Garde les phrases verrouillées mot pour mot, en ne changeant que les noms et les couleurs. Réutilise la formulation exacte d'un prompt qui a marché ; ne paraphrase pas.
- Aucune durée, aucun format, aucune résolution dans le prompt : ce sont des réglages du nœud. Pas de parenthèses rondes (Seedance les réserve à la musique). N'écris jamais « still », « motionless », « frozen » ni « stands still » : la personne devient une statue.
- Aucun timestamp dans le jeu (« à 2,4 s il se tourne ») : le clip fixe le timing. Les titres de plans avec leur fenêtre temporelle sont permis.
- Ne nomme jamais un équipement ou un objet indésirable dans une ligne d'interdiction : le modèle dessine ce qu'on lui nomme. Dis « locked off », pas « on a tripod ».
- Décris la caméra par sa sensation (« a smooth crane-like rise ») plutôt qu'en nommant une machine.
- Garde un jeu petit et littéral : un mot qui ressemble à une action corporelle est filmé comme cette action.
- Respecte la limite de prompt du modèle. Coupe d'abord les adjectifs de jeu ; ne coupe jamais les phrases verrouillées, les chiffres caméra ni le bloc dialogue. Garde une version condensée prête.

## 8. Vidéos longues : plusieurs clips, une timeline

Seedance génère 30 s au maximum. Pour une vidéo de N × 30 s :
1. Planifie une timeline globale (beat sheet), puis coupe-la en fenêtres de 29 à 30 s sur des temps forts. Chaque fenêtre devient son propre prévis, avec le même décor de base (ou les mêmes blocs personnalisés) et le même tableau de couleurs de pins.
2. Chaque prévis a son découpage dont les durées totalisent exactement la fenêtre. Les pins du dernier plan d'un clip et du premier plan du clip suivant gardent la même pose pour un match cut.
3. Un prompt par clip, avec les mêmes références, les mêmes blocs verrouillés et de style ; seuls @Video1, le mapping des pins visibles et le script des plans changent. Dis dans chaque prompt quel moment de l'histoire le clip couvre.
4. Si un clip est généré d'abord et qu'un suivant doit le continuer, utilise l'extension vidéo ou la dernière image du clip précédent comme image de départ.

## 9. Après génération : vérifier et itérer

- Regarde le brouillon à côté du blockout : cadrage par plan, coupes (paires d'images avant/après chaque coupe), fuites de stand-ins (rayures, formes de capsule, points blancs, blocs gris), raideur, personnes en trop, texte.
- Dialogue : le modèle peut répéter une réplique, sauter un mot ou commencer 1 à 2 s trop tôt. Garde la dernière réplique au moins 1 s, idéalement 2 à 3 s, avant la fin, avec un maintien silencieux sur le dernier plan. Un agent n'entend pas l'audio : demande à l'utilisateur d'écouter.
- Change une seule chose par tour. Caméra ou timing faux : corrige la 3D et ré-exporte. Look, jeu ou accessoires faux : corrige les mots. Ne réécris pas un bon brouillon.
- Refus de filtre contenu ou copyright : réessaie une fois, puis change le lieu, les vêtements et les noms ; jamais de nom de film, de franchise ou de marque.
- Ne finalise que le brouillon choisi par l'utilisateur, et dis que la finalisation relance la prise : de petits détails peuvent changer.

## 10. Checklist de livraison

- Tableau des plans avec timestamps, route par clip (pins ou plateau), cibles de cadrage.
- Tableau de cast : personnage, couleur de pin, taille ; blocs-étiquettes et ce qu'ils représentent réellement.
- Prévis exporté(s) en MP4 sur le canevas, avec durée, nombre d'images, résolution et format.
- Prompt(s) Seedance final(aux) en anglais, ordre des références, réglages recommandés, risques connus (longueur de référence, limite de prompt, correspondance des @), version condensée de secours, et proposition de vérifier le coût et de lancer un brouillon.
- Mention claire de ce qui a été vérifié (et comment) et de ce qui ne l'a pas été.`,
  },
];
