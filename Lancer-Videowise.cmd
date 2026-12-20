@echo off
rem Videowise - Windows launcher: installs once, builds once, then starts the local server and opens the browser.
chcp 65001 >nul
title Videowise
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js est introuvable : installe Node.js 22 LTS ^(ou 20.19+^) depuis https://nodejs.org puis relance. & pause & exit /b 1)
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=12)||(a===20&&b>=19)?0:1)" || (echo Node.js trop ancien : il faut la version 20.19 ou plus recente ^(https://nodejs.org^). & pause & exit /b 1)
if not exist "node_modules\react" (echo Installation des dependances, une seule fois... & call npm install --no-audit --no-fund || (pause & exit /b 1))
if not exist "dist\index.html" (echo Construction de l interface... & call npm run build || (pause & exit /b 1))
node server.mjs
pause
