#!/usr/bin/env sh
# Videowise - macOS / Linux launcher: installs once, builds once, then starts the local server.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then echo "Node.js est introuvable : installe Node.js 22 LTS (ou 20.19+) depuis https://nodejs.org"; exit 1; fi
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=12)||(a===20&&b>=19)?0:1)" || { echo "Node.js trop ancien : il faut la version 20.19 ou plus récente."; exit 1; }
[ -d node_modules/react ] || { echo "Installation des dépendances, une seule fois…"; npm install --no-audit --no-fund || exit 1; }
[ -f dist/index.html ] || { echo "Construction de l'interface…"; npm run build || exit 1; }
exec node server.mjs
