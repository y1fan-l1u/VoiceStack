@echo off
rem One-time setup: create the virtualenv and install dependencies.
rem Requires Python 3.10+ (py launcher). CPU build of torch is installed first.
setlocal
cd /d "%~dp0"

where py >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Python launcher "py" not found. Install Python 3.10+ and try again.
  exit /b 1
)

if not exist ".venv\Scripts\python.exe" (
  echo Creating virtualenv .venv ...
  py -3 -m venv .venv
  if errorlevel 1 exit /b 1
)

echo Upgrading pip ...
".venv\Scripts\python.exe" -m pip install --upgrade pip setuptools wheel
if errorlevel 1 exit /b 1

echo Installing torch (CPU build) ...
".venv\Scripts\python.exe" -m pip install --index-url https://download.pytorch.org/whl/cpu torch
if errorlevel 1 exit /b 1

echo Installing service dependencies ...
".venv\Scripts\python.exe" -m pip install -r python\requirements.txt
if errorlevel 1 exit /b 1

echo.
echo Done. Start the service with:  start-api.bat
endlocal
