@echo off
chcp 65001 >nul
setlocal
title Voice Hub
cd /d "%~dp0"

if not exist "server.mjs" (
  echo 找不到 server.mjs，请确认 start.bat 和 server.mjs 在同一个目录。
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js。
  echo 请先安装 Node.js 18 或更新版本：https://nodejs.org/
  pause
  exit /b 1
)

set "NODE_MAJOR=0"
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set "NODE_MAJOR=%%v"
if %NODE_MAJOR% LSS 18 (
  echo Node.js 版本过低，需要 18 或更新版本。
  node -v
  pause
  exit /b 1
)

if not defined HUB_PORT set "HUB_PORT=8790"
echo.
echo 正在启动 Voice Hub
echo 启动后用浏览器打开：http://127.0.0.1:%HUB_PORT%
echo 停止服务：Ctrl+C
echo.

node server.mjs %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
echo Voice Hub 已退出（exit=%EXIT_CODE%）。
pause
exit /b %EXIT_CODE%
