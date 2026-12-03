@echo off
rem Start the Kokoro-82M-v1.1-zh TTS API (Python).
rem Extra args are passed to run.py, e.g.  start-api.bat --port 8021
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo [ERROR] .venv not found. Create it first:
  echo     py -3.10 -m venv .venv
  echo     .venv\Scripts\python.exe -m pip install -r python\requirements.txt
  exit /b 1
)

if not defined HF_HOME set "HF_HOME=%cd%\models\hf"
if not exist "%HF_HOME%" mkdir "%HF_HOME%"
set "PYTHONIOENCODING=utf-8"
set "PYTHONUNBUFFERED=1"

echo Starting TTS API ... model cache: %HF_HOME%
".venv\Scripts\python.exe" -u python\run.py %*

endlocal
