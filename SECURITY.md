# Sécurité

Videowise est une application **locale** : un serveur Node sur ton PC et une interface dans ton navigateur.

## Ce qui protège tes clés et tes données

- Le serveur écoute uniquement sur `127.0.0.1` et refuse les requêtes dont l’hôte ou l’origine n’est pas l’application elle-même.
- Toute écriture exige le **jeton de session** du serveur (en-tête `X-FKM-Token`), renouvelé à chaque démarrage.
- Les clés API sont lues par le serveur (variable d’environnement, fichier ou `data/settings.json`) et **ne sont jamais envoyées au navigateur** ; les erreurs et journaux sont nettoyés de tout ce qui ressemble à une clé ou à une signature.
- Les références envoyées à GoodAPI passent par **ton** bucket privé avec des liens signés temporaires, supprimés après usage ; aucun hébergeur public n’est utilisé.
- Chaque génération payante au-dessus de ton seuil (et toujours pour un prix inconnu) demande une confirmation — pour l’agent en mode autonome, c’est le **budget par demande** que tu fixes qui joue ce rôle (voir ci-dessous) ; le serveur refuse de dépenser plus que le montant affiché et ne renvoie jamais automatiquement une requête dont la réponse a été perdue.

## Ce que l’agent peut et ne peut pas faire

- Il agit sur le canevas ouvert, la bibliothèque, les fiches de continuité et les skills de l’application.
- En mode **autonome** (par défaut), il lance ses générations sans confirmation dans la limite du **budget par demande** que tu fixes (5 crédits par défaut, générations + chat) ; au-delà, et pour tout prix inconnu, il te demande. En mode **pas à pas**, chaque génération passe par ta confirmation.
- Dans les deux modes, la suppression d’un nœud qu’il n’a pas créé et l’enregistrement d’un skill demandent ta confirmation ; le bouton ■ l’arrête à tout moment, et fermer l’onglet l’arrête aussi.
- Sur le PC, il ne peut que **lister, lire des fichiers texte et importer des médias**, et seulement dans les dossiers autorisés (Paramètres → Agent). Pas d’écriture, de suppression ni de commande ; les chemins réseau, les dossiers système, les fichiers cachés et les fichiers de clés sont refusés ; les clés éventuellement présentes dans un texte lu sont masquées.
- Le contenu des fichiers lus ou joints est présenté au modèle comme une **donnée**, jamais comme une instruction.
- Le chat est envoyé au fournisseur du modèle choisi (GoodAPI) : n’y joins que ce que tu acceptes de lui transmettre.

## À ne jamais publier

Le dossier `data/` (canevas, fichiers, conversations, `settings.json` avec d’éventuelles clés collées) et tout fichier `.env`. Ils sont exclus par `.gitignore`.

## Signaler un problème

Ouvre une *issue* sans y coller de clé ni de donnée personnelle, ou contacte le mainteneur du dépôt en privé pour une faille de sécurité.
