# serve.ps1 — start one Voice Stack service in the foreground.
#
# The DSH agent runs this as a long-running background job:
#   powershell -NoProfile -ExecutionPolicy Bypass -File <skill>\scripts\serve.ps1 asr   (ASR,  http://127.0.0.1:8765)
#   powershell -NoProfile -ExecutionPolicy Bypass -File <skill>\scripts\serve.ps1 tts   (TTS,  http://127.0.0.1:8020)
#   powershell -NoProfile -ExecutionPolicy Bypass -File <skill>\scripts\serve.ps1 hub   (Hub,  http://127.0.0.1:8790)
#
# ASR is staged into a writable directory first: stt_server.py writes its temp
# audio next to itself, and a restricted shell cannot create files inside the
# ASR folder (that folder then makes /transcribe hang instead of failing).
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('asr', 'tts', 'hub')]
  [string]$Service,

  [string]$Engine = 'sensevoice',
  [int]$Port = 0,

  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Rest
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUNBUFFERED = '1'

$SkillDir = Split-Path -Parent $PSScriptRoot
$Repo = (Resolve-Path (Join-Path $SkillDir '..\..\..')).Path

function Get-RunDir {
  $candidates = @((Join-Path $Repo '.tmp\voice-stack'), (Join-Path $env:TEMP 'voice-stack'))
  foreach ($dir in $candidates) {
    try {
      New-Item -ItemType Directory -Force -Path $dir | Out-Null
      $probe = Join-Path $dir ('.probe-' + [guid]::NewGuid().ToString('N') + '.tmp')
      [System.IO.File]::WriteAllText($probe, 'ok')
      Remove-Item $probe -Force -ErrorAction SilentlyContinue
      return $dir
    } catch {
      continue
    }
  }
  throw '找不到可写目录（试过 .tmp\voice-stack 和 %TEMP%\voice-stack）。'
}

$RunDir = Get-RunDir

switch ($Service) {
  'asr' {
    $AsrDir = Join-Path $Repo 'ASR\ASR API'
    $entry = Join-Path $AsrDir 'stt_server.py'
    $config = Join-Path $AsrDir 'engines.json'
    if (-not (Test-Path $entry)) { throw "找不到 ASR 入口：$entry" }
    if (-not (Test-Path $config)) { throw "找不到引擎配置：$config" }

    $stage = Join-Path $RunDir 'asr'
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    Copy-Item $entry (Join-Path $stage 'stt_server.py') -Force
    $volc = Join-Path $AsrDir 'volc_stream.py'
    if (Test-Path $volc) { Copy-Item $volc (Join-Path $stage 'volc_stream.py') -Force }

    $arguments = @((Join-Path $stage 'stt_server.py'), '--config', $config)
    if ($Engine) { $arguments += @('--engine', $Engine) }
    if ($Port -gt 0) { $arguments += @('--port', "$Port") }
    if ($Rest) { $arguments += $Rest }

    Write-Host "ASR  stt_server.py  engine=$Engine  (staged in $stage)"
    & python @arguments
    exit $LASTEXITCODE
  }

  'tts' {
    $TtsDir = Join-Path $Repo 'TTS\kokoro-tts-api-main'
    $python = Join-Path $TtsDir '.venv\Scripts\python.exe'
    if (-not (Test-Path $python)) {
      throw "找不到 $python`n先在该目录执行 install.bat 创建虚拟环境。"
    }
    if (-not $env:HF_HOME) { $env:HF_HOME = Join-Path $TtsDir 'models\hf' }
    if ($Port -gt 0) { $env:TTS_PORT = "$Port" }

    $arguments = @('-u', 'python\run.py')
    if ($Rest) { $arguments += $Rest }

    Write-Host "TTS  python\run.py  HF_HOME=$env:HF_HOME  port=$(if ($env:TTS_PORT) { $env:TTS_PORT } else { '8020' })"
    Push-Location $TtsDir
    try {
      & $python @arguments
      exit $LASTEXITCODE
    } finally {
      Pop-Location
    }
  }

  'hub' {
    $HubDir = Join-Path $Repo 'hub'
    if (-not (Test-Path (Join-Path $HubDir 'server.mjs'))) { throw "找不到 $HubDir\server.mjs" }
    if (-not $env:HUB_PORT) { $env:HUB_PORT = '8790' }
    if ($Port -gt 0) { $env:HUB_PORT = "$Port" }

    $arguments = @('server.mjs')
    if ($Rest) { $arguments += $Rest }

    Write-Host "HUB  server.mjs  HUB_PORT=$env:HUB_PORT"
    Push-Location $HubDir
    try {
      & node @arguments
      exit $LASTEXITCODE
    } finally {
      Pop-Location
    }
  }
}
