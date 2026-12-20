# Guide d’utilisation

## 1. Le principe

Un canevas est un tableau infini de **nœuds** (Image, Vidéo, Texte, Audio, Groupe) reliés par des **liens**. Sélectionne un nœud Image, Vidéo ou Texte : le **compositeur** s’ouvre en bas (prompt, modèle, format, coût). Clique sur la flèche ou fais `Ctrl Entrée` pour générer.

Relier un nœud à un autre (glisser du point de droite vers le point de gauche) en fait une **référence** : une image devient image de référence, un texte devient une partie du prompt. Un fichier importé (glisser-déposer, `Ctrl V`, bouton Importer) devient un nœud.

![Accueil](screenshots/01-accueil.png)

La page **Créer** lance un projet en une phrase : choisis Image, Vidéo ou Texte, décris, ajoute des références, puis **Commencer** crée le canevas et la génération.

## 2. Références et mentions

Les entrées d’un nœud sont numérotées par type : `@Image1`, `@Image2`, `@Texte1`, `@Video1`, `@Audio1`. Donne un **nom de mention** à une référence (clic sur sa vignette → « Nom de mention ») pour écrire `@Produit`, `@Decor`, `@VoixNana` dans le prompt. Tape `@` dans le compositeur : la liste des références apparaît avec leurs miniatures. Les mentions reconnues sont surlignées, les inconnues en rouge.

`@Texte1` est remplacé par le contenu du nœud texte. Si un prompt d’image cite `@Image2` alors qu’une seule image est reliée, l’application te prévient avant de lancer.

## 3. Vidéo multimodale

![Canevas et compositeur vidéo](screenshots/02-canevas-video-multimodale.png)

- **Relier** au nœud vidéo autant d’images, de vidéos, d’audios et de textes que le modèle l’accepte. Les compteurs (`Images 2 / 30`, `Vidéos 0 / 10`…) suivent les **vraies limites** du modèle ; ce qui est impossible est en rouge et la génération reste **bloquée** : rien n’est jamais ignoré en silence.
- **Rôles** (clic sur la vignette ou clic droit sur le lien) : identité, visage, tenue, décor, environnement, accessoire, style, composition, continuité, première / dernière image ; pour les vidéos : mouvement, caméra, performance, action, scène précédente, extension ; pour les audios : voix, dialogue, narration, musique, ambiance, bruitages, rythme. Badge **natif** = champ dédié chez le fournisseur, **prompt** = rôle écrit dans le prompt.
- **Aperçu de la requête** (œil du compositeur) : prompt réellement envoyé, numéros des références, transport des fichiers, coût. Chez Guagu, « Vérifier chez Guagu » contrôle les références gratuitement.

![Aperçu de la requête](screenshots/03-apercu-requete.png)

- **Capacités** compare tous les modèles pour ce nœud ; l’**Optimiseur de crédits** découpe un film en clips et affiche le solde avant / après.
- **Son** : langue, répliques (personnage, texte, émotion, intonation, débit), musique, ambiance, bruitages, synchronisation labiale.
- La ressemblance des visages et des voix n’est jamais garantie : les modèles s’inspirent des références.

## 4. Continuité, scènes et outils vidéo

- **Continuité** (`K`) : fiches réutilisables dans tous les canevas — personnages, décors, lumière, palette, style, ambiance — avec plusieurs images, une description et, pour un personnage, une voix de référence dont tu as l’autorisation. Cite `@Rayane` dans le prompt ou coche la fiche dans « Distribution ».
- **Continuer** (clic droit sur une vidéo terminée) : crée la scène suivante à partir de la dernière image (et de la vidéo précédente si le modèle l’accepte).
- **Outils vidéo** (clic droit) : image à un instant, première / dernière image, extrait d’une plage, son, copie sans son, nouvelle bande son, assemblage. Chaque résultat devient un nouveau nœud ; l’original n’est jamais modifié.

## 5. Préréglages, versions et comparaison

![Préréglages](screenshots/04-prereglages.png)

- **Préréglages** (`P`) : 40 effets image (vue → rendu, nuit, heure dorée, pluie, vue drone, personnes, arbres, croquis, maquette…) et 21 mouvements de caméra. Sélectionne une image, clique un effet : un nœud relié est créé avec un prompt adapté. Enregistre les tiens dans **Mes préréglages**. Le **lieu de tes projets** (Paramètres) adapte les préréglages « personnes » et « arbres ».
- Une génération de plusieurs images crée **un nœud par image**. Relancer un nœud ajoute une **version** (flèches ‹ ›).
- **Comparer A / B** : sélectionne 2 images puis `C` — curseur, côte à côte ou bascule.
- **Améliorer** réécrit ton idée en prompt détaillé ; sur un nœud Texte, **Storyboard** découpe une histoire en plans.
- `Ctrl D` duplique un nœud avec ses références et leurs rôles.

## 6. Agent IA

Bouton **Agent** (en haut) ou touche `A` sur un canevas. L’agent utilise tes modèles de chat GoodAPI (GPT‑5.6 / 6.x, Claude, Muse…) ; **Démo agent** est gratuit et montre le fonctionnement sans IA. Le sélecteur indique le prix relatif de chaque modèle par token.

![Agent autonome avec pièces jointes](screenshots/06-agent-pieces-jointes.png)

Il sait : lire et modifier le canevas, écrire les prompts avec les mentions et les rôles, vérifier les coûts gratuitement, lancer et suivre les générations, utiliser les outils vidéo et les fiches de continuité, lister / lire / importer des fichiers **dans les dossiers que tu autorises** (Paramètres → Agent). Il ne supprime pas un nœud qu’il n’a pas créé sans te demander.

### Autonome ou pas à pas

![Modes de l’agent](screenshots/10-agent-modes.png)

Choisis le mode avec la puce au-dessus du champ de saisie, ou dans Paramètres → Agent.

- **Autonome** (par défaut) : donne une idée, un prompt ou un projet, l’agent le réalise de bout en bout. Il annonce son plan, crée les nœuds, lance les générations, attend les résultats (jusqu’à 30 minutes par attente), les regarde et enchaîne (image → vidéo, scène suivante…), puis résume ce qui est fait et ce que ça a coûté. Il ne te pose une question que s’il lui manque une information indispensable.
- **Budget par demande** (5 crédits par défaut, générations + chat) : dans cette limite, aucune confirmation. Une fois le budget atteint, une seule question : le prolonger, ou s’arrêter et résumer. Un prix inconnu demande toujours ton accord ; 0 = il te demande avant chaque image ou vidéo payante.
- **Pendant qu’il travaille**, écris-lui pour ajouter une consigne ou corriger quelque chose : il en tient compte à l’étape suivante, même pendant une attente. Le bouton ■ l’arrête ; un message qu’il n’a pas encore lu revient dans ta zone de saisie.
- **Garde-fous** : il ne lance jamais une génération dont une référence reliée n’est pas prête ; s’il a besoin de son canevas alors que tu en as ouvert un autre, il y revient (en te demandant d’abord si ta page a des modifications non enregistrées) ; fermer l’onglet l’arrête. Garde la fenêtre de l’application ouverte pendant qu’il travaille.
- **Pas à pas** : il prépare, puis te demande avant chaque génération ; il s’arrête après quelques étapes.

**Pièces jointes** : trombone, glisser-déposer sur le panneau, ou `Ctrl V` d’une image.

| Type | Traitement |
|---|---|
| Images, vidéos, audios | Ajoutés à la bibliothèque ; l’agent peut les placer sur le canevas et les relier. Les images sont montrées au modèle. |
| PDF | Texte extrait dans l’application (Mozilla PDF.js) ; les PDF courts ou visuels (plans, moodboards, scans) sont aussi joints en images (4 premières pages). |
| Word `.docx`, textes (txt, md, csv, json, srt…) | Texte extrait et joint. |

Le contenu des fichiers est traité comme une donnée, jamais comme un ordre.

## 7. Skills

![Skills](screenshots/07-skills.png)

Un **skill** est une procédure que tu écris une fois : un titre, un tag, une phrase « quand l’utiliser » et des instructions étape par étape (Markdown).

- **Utiliser** : tape `/` dans le chat et choisis le skill, puis ta demande — par exemple `/pub-tiktok-30s prépare la pub avec ces photos`. Il reste actif toute la conversation (× pour le retirer).

![Tag d’un skill](screenshots/05-agent-tag-skill.png)

- **Épingler** un skill à un canevas : il y est actif sans être tagué (un « skill de projet »).
- L’agent peut activer de lui-même un skill qui correspond à ta demande, et en écrire un nouveau quand tu le demandes (tu relis et tu confirmes).
- **Modèles prêts** : « Pub TikTok 30 s », « Rendu archi → photo réelle », « Série avec personnages récurrents ».
- **Importer / exporter** des fichiers `.md` ou des archives `.zip` (un dossier de skill avec son `SKILL.md`, à la manière de Claude ; les fichiers annexes du ZIP sont ignorés) ; l’export se fait en `.md`. Seuls les outils de l’agent de l’application sont disponibles.
- Les skills sont des fichiers `data/skills/<nom>.md` ; une version supprimée ou remplacée est gardée dans `data/skills/corbeille`.

## 8. Coûts

Le coût estimé s’affiche avant chaque génération (crédits du fournisseur). Au-delà du seuil réglé dans Paramètres — et toujours pour un prix inconnu — une confirmation est demandée ; le serveur refuse aussi de dépenser plus que le montant affiché. L’agent suit son mode : en pas à pas, chacune de ses générations est confirmée ; en autonome, il lance les siennes sans confirmation tant que le budget de la demande les couvre. Une coupure réseau pendant l’envoi n’entraîne jamais de second envoi automatique : l’application vérifie le débit et te dit quoi faire. Les vidéos prennent souvent 10 à 40 minutes : tu peux fermer le canevas, le résultat arrive tout seul.

## 9. Raccourcis clavier

| Action | Touche |
|---|---|
| Dupliquer / Copier / Coller | `Ctrl D` / `Ctrl C` / `Ctrl V` |
| Supprimer | `Suppr` |
| Tout sélectionner / Grouper / Dégrouper | `Ctrl A` / `Ctrl G` / `Ctrl Maj G` |
| Annuler / Rétablir | `Ctrl Z` / `Ctrl Y` |
| Ajuster la vue | `Maj 1` |
| Ajout rapide | double-clic sur le fond |
| Ajouter Texte / Image / Vidéo / Audio | `Alt 1` / `Alt 2` / `Alt 3` / `Alt 4` |
| Ouvrir le compositeur / Générer | `E` / `Ctrl Entrée` |
| Comparer 2 images | `C` |
| Préréglages / Continuité / Agent | `P` / `K` / `A` |
| Citer une référence | `@` dans le prompt |
| Choisir un skill dans le chat | `/` |
| Raccourcis | `?` |
