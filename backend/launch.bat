@echo off
set PORT=3101
cd /d "%~dp0"
node --disable-warning=ExperimentalWarning --env-file-if-exists .env src/server\index.ts