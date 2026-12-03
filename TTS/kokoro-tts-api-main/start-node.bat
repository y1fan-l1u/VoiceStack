@echo off
rem Start the Node.js gateway in front of the Python TTS service.
rem Engine URL: TTS_ENGINE_URL (default http://127.0.0.1:8020)
setlocal
cd /d "%~dp0node"

if not exist "node_modules" (
  echo Installing node dependencies ...
  call npm install --no-audit --no-fund
  if errorlevel 1 exit /b 1
)

if not defined TTS_ENGINE_URL set "TTS_ENGINE_URL=http://127.0.0.1:8020"
if not defined NODE_TTS_PORT set "NODE_TTS_PORT=8030"

echo Starting Node TTS gateway on :%NODE_TTS_PORT% -^> %TTS_ENGINE_URL%
node src\server.mjs

endlocal
