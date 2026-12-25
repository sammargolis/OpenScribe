@echo off
rem Windows equivalent of "pnpm dev:local", whose scripts hardcode the Unix venv path.
cd /d "%~dp0"
set PYTHONUTF8=1
node node_modules\concurrently\dist\bin\concurrently.js -k -n whisper,web "local-only\openscribe-backend\.venv-backend\Scripts\python.exe scripts\whisper_server.py --port 8002 --model tiny.en --backend cpp" "node node_modules\next\dist\bin\next dev apps\web --webpack -H 127.0.0.1 -p 3001"
