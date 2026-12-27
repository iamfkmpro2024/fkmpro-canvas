# Configuration

Tout se règle dans **Paramètres** ; ce document détaille les options et les variables d’environnement.

## Clés API

Chaque clé peut être donnée de trois façons. Ordre de priorité : **variable d’environnement**, puis **clé collée** dans Paramètres, puis **fichier**.

| Moyen | Où est la clé | Quand l’utiliser |
|---|---|---|
| Variable d’environnement | dans l’environnement du serveur | PC partagé, scripts, rien sur le disque de l’app |
| Fichier `.txt` (chemin dans Paramètres) | dans ton fichier, lu par le serveur | clés déjà rangées dans tes documents |
| Clé collée dans Paramètres | `data/settings.json`, en clair, sur ton PC | le plus simple sur ton propre ordinateur |

Le fichier peut contenir la clé seule (`sk-…`), une ligne `api_key = "sk-…"` ou un JSON `{ "key": "sk-…" }`. Dans tous les cas la clé est lue par le serveur local et **jamais envoyée au navigateur** : l’interface n’affiche que ses 4 derniers caractères, et les messages d’erreur sont nettoyés de tout ce qui ressemble à une clé.

Les variables préfixées **`VIDEOWISE_`** sont préférées ; les anciennes variables **`FKM_`** restent acceptées en alias.

| Variable | Usage |
|---|---|
| `VIDEOWISE_GOODAPI_IMAGE_KEY` | GoodAPI — jeton images |
| `VIDEOWISE_GOODAPI_TEXT_KEY` | GoodAPI — jeton texte (Améliorer, Storyboard, nœuds Texte, **agent**) |
| `VIDEOWISE_GOODAPI_VIDEO_KEY` | GoodAPI — jeton vidéo |
| `VIDEOWISE_GUAGU_KEY` | Guagu |
| `VIDEOWISE_WIVY_API_KEY`, `VIDEOWISE_UPWOW_API_KEY` | Wivy et UpUp (les noms `WIVY_API_KEY`, `UPWOW_API_KEY` restent acceptés) |
| `VIDEOWISE_S3_ACCESS_KEY_ID`, `VIDEOWISE_S3_SECRET_ACCESS_KEY` | stockage privé des références (voir plus bas) |

## Fournisseurs

- **GoodAPI** — passerelle compatible OpenAI (« new-api ») : `/v1/images`, `/v1/chat/completions`, `/v1/videos`. Adresse par défaut `https://api.goodapi.click`, modifiable (une autre passerelle du même type peut fonctionner, sans garantie). Les modèles proposés sont ceux que chacun de tes jetons voit (`/v1/models`) ; les prix viennent de la grille publique de la passerelle. Pour l’agent, le sélecteur montre le prix relatif par token de chaque modèle de chat. Un modèle n’apparaît que si ton jeton appartient au bon groupe (par exemple DeepSeek demande un jeton du groupe « deepseek »).
- **Guagu** — `https://chen.guagu.cc` : images GPT Image, variantes vidéo Seedance / Wan, envoi officiel des fichiers de référence (`asset://`), estimation gratuite avant commande, commandes idempotentes (pas de double débit en cas de coupure).
- **Démo** — gratuit, hors ligne, sans clé : images de test, vidéos de test (avec ffmpeg), textes et agent scriptés. Désactivable dans Paramètres.

Les modèles par défaut, le **seuil de confirmation** (en crédits) et le nombre de générations simultanées se règlent dans Paramètres.

## Stockage privé des références (vidéos GoodAPI)

Les modèles vidéo de GoodAPI (Seedance, HappyWan) n’acceptent les images, vidéos et audios de référence que sous forme de **liens HTTPS**. L’application peut les déposer dans **ton propre bucket privé** S3 compatible (Cloudflare R2, AWS S3, Backblaze B2, Wasabi, MinIO…) et transmettre des liens signés temporaires :

1. Crée un bucket **privé** et une clé d’accès limitée à ce bucket.
2. Paramètres → Stockage privé des références : point d’accès `https://…` (ex. `https://<compte>.r2.cloudflarestorage.com`), région (`auto` pour R2), bucket, style d’URL, préfixe, durée de validité des liens, suppression après usage.
3. **Tester le stockage** : dépose un petit fichier, le relit par un lien signé, puis le supprime.

Sans stockage configuré, ces modèles restent bloqués (message clair) ; utilise le même moteur chez Guagu, qui reçoit les fichiers directement. Rien n’est jamais publié sur un hébergeur public.

## Agent

Paramètres → Agent : modèle par défaut ; **mode** — *autonome* (par défaut : l’agent réalise la demande de bout en bout, dans la limite d’un **budget par demande** en crédits, générations + chat ; 0 = il demande avant chaque image ou vidéo payante) ou *pas à pas* (confirmation de chaque génération lancée par l’agent) ; nombre maximal d’étapes par demande (autonome : 150 par défaut, de 20 à 400 ; pas à pas : 16, de 4 à 40) ; **dossiers du PC autorisés** (un par ligne ; vide = Documents, Images, Vidéos, Téléchargements, Bureau ; les dossiers système, les fichiers cachés et les fichiers de clés sont toujours refusés), ton prénom et ton contexte (facultatifs : l’agent s’adresse à toi et adapte ses propositions). Le **lieu des projets** (section Général) adapte les préréglages « personnes » et « arbres ».

Dans `data/settings.json`, ces réglages sont sous `agent` : `mode` (`"auto"` ou `"guided"`), `budget`, `autoMaxSteps`, `maxSteps`, `confirmGenerations`, `roots`, `modelId`. Le mode et le budget se changent aussi d’un clic dans le panneau de l’agent.

Les **skills** se gèrent dans le panneau Agent (bouton ≡) et sont des fichiers `data/skills/<nom>.md` que tu peux aussi éditer dans un éditeur de texte.

## Serveur

| Option | Effet |
|---|---|
| `--port 47800` ou `PORT=47800` | port d’écoute (47700 par défaut ; le suivant libre est pris si besoin) |
| `--no-open` ou `VIDEOWISE_NO_OPEN=1` | ne pas ouvrir le navigateur au démarrage |
| `VIDEOWISE_DATA=D:\MesDonnees\fkm` | dossier de données (par défaut `data/` à côté de l’app) |
| `VIDEOWISE_DEV_ORIGIN=http://localhost:5173` | autorise l’interface de développement Vite |
| `VIDEOWISE_HOST=127.0.0.1` | interface d’écoute (`0.0.0.0` derrière un proxy/conteneur) |
| `VIDEOWISE_PUBLIC_URL=https://videowise.studio` | URL publique autorisée (Host + Origin) |
| `VIDEOWISE_ALLOWED_HOSTS=www.videowise.studio` | hôtes supplémentaires autorisés |
| `VIDEOWISE_BASIC_USER`, `VIDEOWISE_BASIC_PASSWORD` | protection HTTP Basic optionnelle en déploiement public |
| `DATABASE_URL` | PostgreSQL : active l’authentification Better Auth (comptes, sessions ; tables migrées au démarrage) |
| `VIDEOWISE_AUTH_SECRET` | secret de signature des sessions Better Auth (long et aléatoire ; sinon généré dans `data/.auth-secret`) |
| `VIDEOWISE_RESEND_API_KEY`, `VIDEOWISE_EMAIL_FROM` | envoi des e-mails (vérification, mot de passe oublié) via Resend |
| `VIDEOWISE_REQUIRE_EMAIL_VERIFICATION` | `1`/`0` : exiger la vérification e-mail (activé par défaut quand Resend est configuré) |
| `VIDEOWISE_ADMIN_EMAILS` | e-mails des administrateurs plateforme, séparés par des virgules (promus automatiquement au démarrage et à l’inscription) |

Les anciennes variables `FKM_NO_OPEN`, `FKM_DATA`, `FKM_DEV_ORIGIN`, `FKM_HOST`, `FKM_PUBLIC_URL`, `FKM_ALLOWED_HOSTS`, `FKM_BASIC_USER`, `FKM_BASIC_PASSWORD`, `FKM_GOODAPI_*_KEY`, `FKM_GUAGU_KEY`, `FKM_S3_*` restent lues en secours.

Le serveur n’écoute que sur `127.0.0.1` : l’application n’est pas accessible depuis le réseau. Un seul serveur à la fois peut utiliser un dossier de données (fichier `data/.lock`) ; relancer le lanceur rouvre simplement l’onglet.

## Authentification SaaS, espaces de travail et crédits

Quand `DATABASE_URL` est défini, l’accès à l’application demande un compte (inscription, connexion, mot de passe oublié, vérification d’e-mail). Les sessions et les organisations sont stockées dans PostgreSQL et envoyées dans un cookie `HttpOnly` / `SameSite=Lax` (`Secure` en HTTPS). Sans base de données, l’application reste en accès local sans compte (comme avant).

**Espaces de travail (multi-tenant)** : chaque compte dispose d’un espace personnel isolé (`data/workspaces/user_<id>/`). Il peut créer jusqu’à 10 espaces partagés (organisations) et inviter des membres par e-mail (`owner`, `admin`, `member`). Toutes les données — canevas, fichiers, jobs, skills, préréglages, fiches de continuité et conversations de l’agent — sont stockées dans le dossier de l’espace actif et ne sont accessibles qu’aux membres autorisés. Les fichiers sont servis par des URL vérifiées par session et appartenance (`/files/<workspace>/<fichier>`, `/thumbs/<workspace>/<assetId>.jpg`). Les données historiques de la racine sont déplacées automatiquement une seule fois dans l’espace personnel du premier administrateur (marqueur `data/.tenant-migrated`) : sauvegardez le volume `/data` avant la mise à jour.

**Clés API plateforme** : les clés des fournisseurs (`VIDEOWISE_GOODAPI_*_KEY`, `VIDEOWISE_GUAGU_KEY`, `VIDEOWISE_WIVY_API_KEY`, `VIDEOWISE_UPWOW_API_KEY`, stockage S3) restent côté serveur et sont administrées par les administrateurs plateforme dans Paramètres. Elles ne sont jamais renvoyées aux utilisateurs ordinaires ; les cartes APIs, les soldes fournisseurs et le stockage privé sont réservés aux admins. Les membres simples ne règlent que les préférences de leur espace de travail.

**Crédits et quotas SaaS** : chaque espace possède un portefeuille en crédits SaaS (montants stockés en micro-crédits) avec journal des mouvements, réservations, règlements, remboursements et quotas (générations par jour/mois, générations simultanées). Les coûts fournisseurs natifs (`cr`, `$`, `pts`) sont convertis par la table de tarification de la plateforme (Paramètres → Tarification et quotas SaaS) ; les crédits offerts à l’inscription, l’allocation mensuelle et les quotas par défaut y sont configurables, ainsi que les dépassements par espace dans **Administration**. Les générations sont réservées à la création (solde insuffisant → refus 402, quota → refus 429), réglées à la fin et libérées en cas d’échec avant envoi ; un échec ambigu après envoi reste en revue pour décision admin. Les appels `assist` et le chat de l’agent sont facturés au coût texte configuré. `POST /api/jobs` accepte `confirmedCost` en unité fournisseur pour la confirmation de prix ; le montant débité reste calculé côté serveur.

**Rôles plateforme** : `VIDEOWISE_ADMIN_EMAILS` (liste séparée par des virgules) promeut automatiquement les comptes correspondants administrateurs. La page `#/admin` permet de gérer les rôles/bannissements, les espaces, les crédits/quotas et les réservations à vérifier. Les routes `/api/admin/*`, les réglages clés/stockage et `/api/balances` sont refusées aux non-admins.

Variables utiles : `VIDEOWISE_AUTH_SECRET`, `DATABASE_URL`, `VIDEOWISE_RESEND_API_KEY`, `VIDEOWISE_EMAIL_FROM`, `VIDEOWISE_REQUIRE_EMAIL_VERIFICATION`, `VIDEOWISE_ADMIN_EMAILS`, `VIDEOWISE_PUBLIC_URL` (obligatoire pour des liens e-mail et des cookies corrects en production) et `VIDEOWISE_ALLOWED_HOSTS`.

La protection HTTP Basic (`VIDEOWISE_BASIC_PASSWORD`) est indépendante : vous pouvez la garder pendant la mise en place, puis la retirer une fois la connexion applicative vérifiée et les tests d’espaces validate.

## Données et sauvegarde

`data/` contient : `canvases/` (un fichier par canevas) et `canvases.json` (leur liste), `folders.json`, `files/` (images, vidéos, audios), `assets.json` (index des fichiers), `thumbs/` et `refcache/` (copies allégées, recréables), `jobs.json` (historique des générations), `continuity.json` (fiches), `presets.json` (tes préréglages), `skills/`, `agent/` (conversations), `transport.json` (liens de références temporaires), `trash/` (éléments supprimés) et `settings.json`.

Pour sauvegarder : arrête l’application et copie le dossier `data/`. Pour déménager : copie `data/` dans la nouvelle installation (ou pointe `VIDEOWISE_DATA` dessus). Ne mets jamais `data/` dans un dépôt Git : il contient tes fichiers et peut contenir tes clés.

## ffmpeg

Facultatif mais recommandé : miniatures des grandes images, outils vidéo, durées des médias, conversion des références vidéo / audio lourdes, vidéos du mode Démo. Sans ffmpeg, l’application fonctionne avec les fichiers d’origine et les outils vidéo sont désactivés.
