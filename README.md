# Videowise

**Canevas infini local pour créer des images, des vidéos et des textes avec l’IA** — chaque génération est un nœud, chaque lien une référence. Vidéo multimodale (images, vidéos, audios et textes dans une même vidéo), agent IA autonome avec skills et pièces jointes, mode Démo gratuit pour tout essayer sans clé.

*A local, privacy-first infinite canvas for AI images, videos and texts, with multimodal video references, a built-in autonomous AI agent, skills and file attachments. French UI — [English summary below](#english-summary).*

![Canevas : vidéo multimodale avec références, rôles et coût](docs/screenshots/02-canevas-video-multimodale.png)

## Fonctionnalités

- **Canevas infini** (React Flow) : nœuds Image, Vidéo, Texte, Audio et Groupes, liens = références, annuler / rétablir, copier-coller, sauvegarde automatique, plusieurs canevas et dossiers.
- **Génération d’images** (GPT Image, Nano Banana, Gemini, Seedream…) avec images de référence, et **vidéos** (Seedance 2.x, HappyWan / Wan, Veo…) via les passerelles **GoodAPI** et **Guagu** — ou le **mode Démo**, gratuit et hors ligne.
- **Vidéo multimodale** : jusqu’à 30 images, 10 vidéos et 10 audios de référence selon le modèle, mentions `@Produit` `@Decor`, **rôles** par lien (identité, décor, style, première image, caméra, voix…), limites réelles de chaque modèle vérifiées avant de payer, aperçu gratuit de la requête envoyée.
- **Continuité** : fiches personnages / décors / styles réutilisables, scène suivante enchaînée sur la dernière image.
- **Outils vidéo** (ffmpeg) : image à un instant, extrait, son, nouvelle bande son, assemblage de scènes.
- **Préréglages** : 40 effets image et 21 mouvements de caméra prêts, plus les tiens.
- **Agent IA autonome** (chat) branché sur tes modèles de chat. Donne-lui une idée, un prompt ou un projet : il le réalise **de bout en bout** — plan, nœuds, prompts, images, vidéos, attente des résultats, étapes suivantes — sans te redemander à chaque étape, dans la limite d’un **budget par demande** (5 crédits par défaut). Tu peux lui écrire pendant qu’il travaille ; il ne te pose une question que s’il lui manque une information indispensable. Au choix, mode **pas à pas** : il te demande avant chaque génération.
- **Skills** : tes procédures réutilisables, tapées `/nom` dans le chat ou épinglées à un projet ; import en Markdown (compatible SKILL.md) ou en archive **ZIP** (dossier d’un skill), export en Markdown.
- **Pièces jointes** dans le chat : images, vidéos, audios, **PDF** (texte + pages en images), **Word**, fichiers texte.
- **Coûts maîtrisés** : coût affiché avant chaque génération, confirmation au-delà d’un seuil, budget par demande pour l’agent autonome, jamais de double débit sur une coupure réseau, optimiseur de crédits.
- **Local et privé** : serveur Node sur `127.0.0.1`, tes clés ne quittent jamais ton PC et ne sont jamais envoyées au navigateur.

## Captures

| | |
|---|---|
| ![Accueil](docs/screenshots/01-accueil.png) **Accueil** : idées prêtes, image / vidéo / texte en une phrase. | ![Aperçu de la requête](docs/screenshots/03-apercu-requete.png) **Aperçu gratuit** de la requête : prompt envoyé, références numérotées, coût. |
| ![Agent autonome](docs/screenshots/06-agent-pieces-jointes.png) **Agent autonome** : pièces jointes (image + PDF), puis image et vidéo enchaînées sans question. | ![Modes de l’agent](docs/screenshots/10-agent-modes.png) **Autonome ou pas à pas**, avec un budget par demande. |
| ![Skills](docs/screenshots/07-skills.png) **Skills** : créer, importer, épingler à un canevas. | ![Préréglages](docs/screenshots/04-prereglages.png) **Préréglages** image et vidéo. |
| ![Paramètres](docs/screenshots/08-parametres.png) **Paramètres** : tes clés restent sur ton PC. | ![Bibliothèque](docs/screenshots/09-bibliotheque.png) **Bibliothèque** de tous tes fichiers. |

## Installation

Prérequis : **[Node.js](https://nodejs.org) 22 LTS** (ou 20.19+). Recommandé : **[ffmpeg](https://ffmpeg.org)** dans le PATH (miniatures, outils vidéo, vidéos Démo) — `winget install Gyan.FFmpeg` (Windows), `brew install ffmpeg` (macOS), `sudo apt install ffmpeg` (Linux).

```bash
git clone https://github.com/iamfkmpro2024/fkmpro-canvas.git
cd fkmpro-canvas
```

- **Windows** : double-clique sur `Lancer-Videowise.cmd`.
- **macOS / Linux** : `./lancer.sh`

Le lanceur installe les dépendances et construit l’interface au premier lancement, puis démarre le serveur et ouvre le navigateur sur `http://127.0.0.1:47700`. Ferme la fenêtre du serveur pour arrêter l’application.

Installation manuelle :

```bash
npm install
npm run build
npm start          # options : --port 47800, --no-open
```

Mise à jour : `git pull`, puis `npm install` et `npm run build`. Tes données (`data/`) ne sont jamais touchées.

## Premier lancement

1. Sans aucune clé, le **mode Démo** fonctionne tout de suite : images, vidéos, textes et agent « Démo » gratuits, pour découvrir l’interface.
2. Ouvre **Paramètres** et ajoute tes clés : colle-les, ou indique un fichier `.txt` qui les contient, ou utilise des variables d’environnement (voir [Configuration](docs/CONFIGURATION.md)).
   - **GoodAPI** (passerelle compatible OpenAI, `https://api.goodapi.click` par défaut, adresse modifiable) : un jeton par usage — images, texte (chat et agent), vidéo.
   - **Guagu** (`https://chen.guagu.cc`) : GPT Image et les variantes Seedance / Wan, avec envoi officiel des fichiers de référence.
3. **Tester la connexion**, puis choisis tes modèles par défaut, le **seuil de confirmation** des dépenses et, pour l’agent, son mode (**autonome** ou **pas à pas**) et son **budget par demande**.

Les vidéos GoodAPI avec références demandent des liens HTTPS : configure un **stockage privé** S3 compatible (Cloudflare R2, AWS S3, Backblaze B2…) dans Paramètres. Tes fichiers ne sont jamais publiés sur un hébergeur public.

## Documentation

- [Guide d’utilisation](docs/GUIDE.md) — canevas, références, vidéo multimodale, continuité, préréglages, agent, skills, pièces jointes, raccourcis.
- [Configuration](docs/CONFIGURATION.md) — clés, fournisseurs, stockage privé, dossier de données, port, variables d’environnement, authentification SaaS (Better Auth/PostgreSQL/Resend), espaces de travail, crédits et quotas SaaS, sauvegarde.
- [Sécurité](SECURITY.md) — ce qui reste sur ton PC, ce que l’agent peut et ne peut pas faire.
- [Nouveautés](CHANGELOG.md) — ce qui change d’une version à l’autre.

Le Guide est aussi intégré dans l’application (menu **Guide**).

## Où sont mes données ?

Tout est dans le dossier `data/` à côté de l’application (ou celui indiqué par `VIDEOWISE_DATA`, anciennement `FKM_DATA`) : canevas, fichiers générés et importés, historique, fiches, skills (`data/skills/*.md`), conversations de l’agent et `settings.json` (tes paramètres et, si tu les as collées, tes clés). Sauvegarde ce dossier ; **ne le publie jamais** (il est exclu par `.gitignore`).

## Développement

```bash
npm install
VIDEOWISE_DEV_ORIGIN=http://localhost:5173 node server.mjs --no-open   # API (port 47700)
npm run dev                                                      # interface Vite (port 5173)
npm test                                                         # 141 tests hors ligne, sans clé ni crédit
```

Structure : `server.mjs` + `server/` (serveur Node sans dépendance : API, fournisseurs, tâches, agent, skills), `src/` (interface React 19 + @xyflow/react), `src/shared/` (code commun serveur / navigateur), `tests/` (tests `node:test`, fournisseurs simulés), `public/vendor/pdfjs` (Mozilla PDF.js pour les PDF joints).

## Licence

[MIT](LICENSE). Contient Mozilla PDF.js (Apache 2.0, `public/vendor/pdfjs/LICENSE`). GoodAPI, Guagu, Seedance, GPT, Claude, Veo et les autres noms cités appartiennent à leurs propriétaires ; ce projet n’est affilié à aucun d’eux et chaque fournisseur facture selon ses propres conditions.

## English summary

Videowise is a local web app (Node server on `127.0.0.1` + React UI) to create AI images, videos and texts on an infinite canvas where every generation is a node and every link a reference. It supports multimodal video references with per-link roles and real model limits, continuity sheets, ffmpeg video tools, presets, a credit-aware launcher (cost shown, confirmation threshold, no double billing on network drops), and a built-in AI agent. In **autonomous mode** (the default) it carries a request through on its own — plans, creates nodes, launches generations, waits for the results and chains the next steps — within a per-request credit budget, asking only when essential information is missing or the budget is used up; you can write to it while it works. In **step-by-step mode** it asks before every generation. It edits the canvas, reads attached files (images, videos, audio, PDF, Word, text) and follows reusable **skills** tagged with `/name`. Providers: GoodAPI (OpenAI-compatible gateway) and Guagu; a free offline **Demo** provider lets you try everything without any key. API keys stay on your machine and are never sent to the browser.

Install: Node.js 22 LTS (or 20.19+), optional ffmpeg, then `npm install && npm run build && npm start` (or the `Lancer-Videowise.cmd` / `lancer.sh` launchers) and open `http://127.0.0.1:47700`. The UI is in French.
