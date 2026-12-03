#!/usr/bin/env node
/**
 * voice.mjs — one-command client for the Voice Stack (ASR + Kokoro TTS + Voice Hub).
 *
 * Zero dependencies (Node 18+). Talks plain HTTP to the three local services.
 *   node voice.mjs status | doctor | engines | use <name> | voices | asr <file>
 *                  | listen | tts <text> | say <text> | pipeline <file>
 *
 * stdout carries the result, stderr carries diagnostics. --json switches stdout
 * to a single JSON document. Exit codes: 0 ok, 1 call failed, 2 service down.
 */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const EXIT = { OK: 0, FAIL: 1, DOWN: 2 };
const ENV = (name, fallback) => (process.env[name] || fallback).replace(/\/+$/, '');

const BASE = {
  asr: ENV('VOICE_ASR_BASE', 'http://127.0.0.1:8765'),
  tts: ENV('VOICE_TTS_BASE', 'http://127.0.0.1:8020'),
  hub: ENV('VOICE_HUB_BASE', 'http://127.0.0.1:8790'),
};
const TTS_MAX_CHARS = 2000;

/* ------------------------------------------------------------------ args */
function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[token.slice(2)] = argv[i + 1];
        i += 1;
      } else {
        flags[token.slice(2)] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { flags, positional };
}

const num = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/* ------------------------------------------------------------------ http */
class CallError extends Error {
  constructor(message, { status, code, body } = {}) {
    super(message);
    this.name = 'CallError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function call(url, { method = 'GET', headers = {}, body, timeout = 180_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { method, headers, body, signal: controller.signal });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new CallError(`请求超时（${Math.round(timeout / 1000)} 秒）：${url}`);
    }
    throw new CallError(`连不上 ${url}：${error.cause?.code || error.message}`);
  } finally {
    clearTimeout(timer);
  }
}

async function callJson(url, options = {}) {
  const res = await call(url, options);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* keep the raw text for the error message */
  }
  if (!res.ok) {
    const err = data?.error;
    throw new CallError(
      `${url} → HTTP ${res.status}: ${err?.message || err || text.slice(0, 200) || res.statusText}`,
      { status: res.status, code: err?.code, body: text },
    );
  }
  return data;
}

async function readError(res) {
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  const err = data?.error;
  return {
    message: `${res.url} → HTTP ${res.status}: ${err?.message || text.slice(0, 200) || res.statusText}`,
    code: err?.code,
  };
}

/* --------------------------------------------------------------- output */
function emit(flags, human, machine) {
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(machine, null, 2)}\n`);
  } else {
    for (const line of human) process.stdout.write(`${line}\n`);
  }
}

function note(message) {
  process.stderr.write(`${message}\n`);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/* --------------------------------------------------------------- probes */
async function probe(service, timeout = 3000) {
  const suffix = service === 'hub' ? '/api/health' : '/health';
  const url = `${BASE[service]}${suffix}`;
  const started = performance.now();
  try {
    const res = await call(url, { timeout });
    const ms = Math.round(performance.now() - started);
    if (!res.ok) return { service, online: false, ms, error: `HTTP ${res.status}` };
    const health = await res.json();
    return { service, online: true, ms, health };
  } catch (error) {
    return {
      service,
      online: false,
      ms: Math.round(performance.now() - started),
      error: error.message,
    };
  }
}

function summarize(entry) {
  if (!entry.online) return `offline  (${entry.error})`;
  const h = entry.health || {};
  if (entry.service === 'asr') return `online   ${entry.ms} ms  engine=${h.engine} model=${h.model}`;
  if (entry.service === 'tts') {
    const state = h.ready ? 'ready' : h.status || 'loading';
    return `online   ${entry.ms} ms  ${state} device=${h.device} voices=${h.voices} rate=${h.sample_rate}Hz`;
  }
  return `online   ${entry.ms} ms  v${entry.version || h.version || '?'} node=${h.node || '?'}`;
}

/* -------------------------------------------------------------- commands */
async function cmdStatus(flags) {
  const checks = await Promise.all(['asr', 'tts', 'hub'].map((s) => probe(s)));
  const map = Object.fromEntries(checks.map((c) => [c.service, c]));
  const human = checks.map((c) => `${c.service.toUpperCase().padEnd(3)}  ${BASE[c.service].padEnd(24)}  ${summarize(c)}`);
  human.push('');
  human.push(checks.every((c) => c.online) ? '三个服务都在线。' : '有服务离线：见 references/operations.md 的启动命令。');
  emit(flags, human, map);
  return checks.every((c) => c.online) ? EXIT.OK : EXIT.DOWN;
}

async function listEngines() {
  const data = await callJson(`${BASE.asr}/engines`, { timeout: 8000 });
  return data;
}

async function cmdEngines(flags) {
  const data = await listEngines();
  let runtime = null;
  try {
    runtime = (await callJson(`${BASE.asr}/health`, { timeout: 5000 })).engine;
  } catch {
    /* keep config value */
  }
  const activeName = runtime || data.active;
  const human = [`runtime: ${activeName}   config(engines.json): ${data.active}`, ''];
  for (const e of data.engines || []) {
    const mark = e.name === activeName ? '*' : ' ';
    const state = e.ready ? 'ready' : `unavailable${e.missing?.length ? ` (${e.missing.join(', ')})` : ''}`;
    human.push(`${mark} ${e.name.padEnd(24)} ${String(e.type || 'cmd').padEnd(12)} ${state}`);
  }
  human.push('');
  human.push('切换：node voice.mjs use <name>（只改运行时；重启回到 engines.json 的 active）');
  emit(flags, human, { ...data, runtime, active: activeName });
  return EXIT.OK;
}

async function setEngine(name) {
  return callJson(`${BASE.asr}/engine`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ name }),
    timeout: 30_000,
  });
}

async function cmdUse(flags, positional) {
  const name = positional[0];
  if (!name) throw new CallError('用法：voice.mjs use <engine-name>（先用 engines 查看）');
  const data = await setEngine(name);
  emit(flags, [`已切换到 ${data.active}`], data);
  return EXIT.OK;
}

async function cmdVoices(flags) {
  const data = await callJson(`${BASE.tts}/v1/voices`, { timeout: 8000 });
  const filter = typeof flags.filter === 'string' ? flags.filter : '';
  const voices = (data.voices || []).filter((v) => !filter || v.id.includes(filter) || v.lang.includes(filter) || v.gender.includes(filter));
  const human = [`default=${data.default}  sample_rate=${data.sample_rate}  count=${data.count}${filter ? `  filter=${filter} → ${voices.length}` : ''}`, ''];
  for (const v of voices) human.push(`  ${v.id.padEnd(10)} ${v.lang} ${v.gender}`);
  emit(flags, human, { ...data, voices });
  return EXIT.OK;
}

async function cmdAsr(flags, positional) {
  const file = positional[0];
  if (!file) throw new CallError('用法：voice.mjs asr <音频文件> [--engine name]');
  const abs = path.resolve(file);
  const info = await stat(abs);
  if (!info.isFile()) throw new CallError(`不是文件：${abs}`);
  if (flags.engine) {
    const switched = await setEngine(flags.engine);
    note(`[asr] 引擎切到 ${switched.active}`);
  }

  const audio = await readFile(abs);
  const started = performance.now();
  const res = await call(`${BASE.asr}/transcribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: audio,
    timeout: num(flags.timeout, 180_000),
  });
  const ms = Math.round(performance.now() - started);
  if (!res.ok) {
    const err = await readError(res);
    throw new CallError(err.message, { status: res.status, code: err.code });
  }
  const data = await res.json();
  note(`[asr] ${Math.round(info.size / 1024)} KB · ${ms} ms · text ${(data.text || '').length} 字`);
  emit(flags, [data.text || ''], { ...data, ms, file: abs });
  return EXIT.OK;
}

async function cmdListen(flags) {
  const maxSeconds = num(flags['max-seconds'], 15);
  const body = {
    max_seconds: maxSeconds,
    silence_ms: num(flags['silence-ms'], 800),
    start_timeout: num(flags['start-timeout'], 8),
    min_speech_ms: num(flags['min-speech-ms'], 200),
  };
  const started = performance.now();
  const res = await call(`${BASE.asr}/listen`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
    timeout: maxSeconds * 1000 + 20_000,
  });
  const ms = Math.round(performance.now() - started);
  if (!res.ok) {
    const err = await readError(res);
    throw new CallError(err.message, { status: res.status, code: err.code });
  }
  const data = await res.json();
  note(
    `[listen] reason=${data.reason} speech=${data.speech_ms ?? 0}ms record=${data.record_ms ?? 0}ms asr=${data.asr_ms ?? '?'}ms wall=${ms}ms`,
  );
  if (data.reason && data.reason !== 'ok') {
    note(`[listen] 未识别到有效语音：${data.reason}（调大 --silence-ms / --max-seconds，或确认 ASR 那台机器有麦克风）`);
  }
  emit(flags, [data.text || ''], { ...data, ms });
  return EXIT.OK;
}

async function synthesize(flags, text, { play = false } = {}) {
  if (text.length > TTS_MAX_CHARS) {
    throw new CallError(`文本 ${text.length} 字，超过 TTS 上限 ${TTS_MAX_CHARS} 字；请拆分后分别合成。`);
  }
  const voice = flags.voice || 'zf_001';
  const fmt = flags.format || 'wav';
  if (!['wav', 'mp3'].includes(fmt)) throw new CallError('--format 只支持 wav 或 mp3');
  const payload = {
    text,
    voice,
    speed: num(flags.speed, 1.0),
    format: fmt,
    sample_rate: num(flags['sample-rate'], 24_000),
  };
  const started = performance.now();
  const res = await call(`${BASE.tts}/v1/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
    timeout: num(flags.timeout, 300_000),
  });
  const ms = Math.round(performance.now() - started);
  if (!res.ok) {
    const err = await readError(res);
    const hint = err.code === 'unknown_voice' ? '（用 voice.mjs voices 查看可用音色）' : '';
    throw new CallError(`${err.message}${hint}`, { status: res.status, code: err.code });
  }
  const audio = Buffer.from(await res.arrayBuffer());
  const out = path.resolve(flags.out || `tts-${voice}-${stamp()}.${fmt}`);
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, audio);

  const duration = Number(res.headers.get('x-audio-duration') || 0);
  const meta = {
    file: out,
    bytes: audio.length,
    ms,
    duration: Number.isFinite(duration) ? duration : null,
    voice: res.headers.get('x-voice') || voice,
    format: res.headers.get('x-audio-format') || fmt,
    sample_rate: Number(res.headers.get('x-audio-sample-rate') || payload.sample_rate),
    synth_seconds: Number(res.headers.get('x-synth-seconds') || 0) || null,
    chars: text.length,
  };
  note(`[tts] ${meta.chars} 字 → ${meta.duration ?? '?'} 秒音频 · ${ms} ms · ${meta.format} · ${audio.length} 字节`);
  if (play) playAudio(out, meta.format);
  return meta;
}

async function cmdTts(flags, positional, { play = false } = {}) {
  const text = positional.join(' ').trim();
  if (!text) throw new CallError('用法：voice.mjs tts "<文本>" [--voice zf_001] [--format wav|mp3]');
  const meta = await synthesize(flags, text, { play: play || Boolean(flags.play) });
  emit(flags, [meta.file], meta);
  return EXIT.OK;
}

function playAudio(file, format) {
  if (format !== 'wav') {
    note('[play] 只有 WAV 能直接播放；MP3 请用系统播放器打开。');
    return;
  }
  const escaped = file.replace(/'/g, "''");
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `(New-Object Media.SoundPlayer '${escaped}').PlaySync()`],
    { stdio: 'ignore', windowsHide: true },
  );
  if (result.error) note(`[play] 播放失败：${result.error.message}`);
}

async function cmdPipeline(flags, positional) {
  const file = positional[0];
  if (!file) throw new CallError('用法：voice.mjs pipeline <音频文件> [--voice zf_001] [--out FILE]');
  if (flags.engine) {
    const switched = await setEngine(flags.engine);
    note(`[pipeline] 引擎切到 ${switched.active}`);
  }
  const abs = path.resolve(file);
  const audio = await readFile(abs);
  const started = performance.now();
  const res = await call(`${BASE.asr}/transcribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: audio,
    timeout: num(flags.timeout, 180_000) || 180_000,
  });
  if (!res.ok) {
    const err = await readError(res);
    throw new CallError(err.message, { status: res.status, code: err.code });
  }
  const { text } = await res.json();
  const asrMs = Math.round(performance.now() - started);
  const spoken = (text || '').trim();
  if (!spoken) throw new CallError('ASR 没有识别出文本，未合成语音。');
  const trimmed = spoken.length > TTS_MAX_CHARS ? spoken.slice(0, TTS_MAX_CHARS) : spoken;
  if (trimmed.length !== spoken.length) note(`[pipeline] 文本 ${spoken.length} 字，只合成前 ${TTS_MAX_CHARS} 字。`);

  const out = path.resolve(flags.out || `pipeline-${stamp()}.wav`);
  const meta = await synthesize({ ...flags, out, format: 'wav' }, trimmed, {
    play: Boolean(flags.play),
  });
  note(`[pipeline] ASR ${asrMs} ms → "${trimmed.slice(0, 60)}${trimmed.length > 60 ? '…' : ''}"`);
  emit(flags, [meta.file], { text: trimmed, asr_ms: asrMs, ...meta });
  return EXIT.OK;
}

/* ---------------------------------------------------------------- doctor */
function silentWav(seconds = 0.2, rate = 16_000) {
  const samples = Math.round(seconds * rate);
  const data = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function cmdDoctor(flags) {
  const issues = [];
  const checks = await Promise.all(['asr', 'tts', 'hub'].map((s) => probe(s)));
  const map = Object.fromEntries(checks.map((c) => [c.service, c]));
  const human = [];

  for (const c of checks) {
    human.push(`${c.service.toUpperCase().padEnd(3)}  ${summarize(c)}`);
    if (!c.online) {
      issues.push(`${c.service} 离线：用 scripts/serve.ps1 ${c.service} 启动（见 references/operations.md）。`);
    }
  }
  human.push('');

  if (map.asr.online) {
    try {
      const engines = await listEngines();
      const ready = (engines.engines || []).filter((e) => e.ready);
      const activeName = map.asr.health?.engine || engines.active;
      human.push(`ASR 引擎：active=${activeName}  可用=${ready.length}/${engines.engines.length}`);
      if (activeName !== 'sensevoice') {
        const active = (engines.engines || []).find((e) => e.name === activeName);
        if (active && /whisper/i.test(active.name)) {
          human.push('  提示：whisper 在本机约 12–16 秒/条；交互场景建议 voice.mjs use sensevoice。');
        }
      }
      const probeRes = await call(`${BASE.asr}/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: silentWav(),
        timeout: 20_000,
      });
      const probeMs = probeRes.ok ? 'ok' : `HTTP ${probeRes.status}`;
      human.push(`ASR 转写自检：${probeMs}`);
      if (!probeRes.ok) issues.push('ASR /transcribe 返回错误：检查引擎文件是否缺失（voice.mjs engines）。');
      await probeRes.arrayBuffer().catch(() => {});
    } catch (error) {
      human.push(`ASR 转写自检：失败（${error.message}）`);
      if (/超时/.test(error.message)) {
        issues.push(
          'ASR /transcribe 超时：多半是 ASR 目录的 .tmp 不可写（受限 shell 下会挂住）。用 scripts/serve.ps1 asr 启动，它会用可写的临时目录。',
        );
      } else {
        issues.push(`ASR 自检失败：${error.message}`);
      }
    }
  }

  if (map.tts.online) {
    try {
      const voices = await callJson(`${BASE.tts}/v1/voices`, { timeout: 8000 });
      human.push(`TTS 音色：${voices.count} 个，默认 ${voices.default}，采样率 ${voices.sample_rate}`);
      if (!map.tts.health?.ready) issues.push('TTS 还在加载模型：等待 /health 的 ready=true 再合成。');
    } catch (error) {
      issues.push(`TTS /v1/voices 失败：${error.message}`);
    }
  }

  if (map.hub.online) {
    try {
      const status = await callJson(`${BASE.hub}/api/status?force=1`, { timeout: 20_000 });
      const asrOn = status.asr?.online ? 'ok' : 'down';
      const ttsOn = status.tts?.online ? 'ok' : 'down';
      human.push(`Hub 上游：asr=${asrOn} tts=${ttsOn}`);
      const cfg = status.config || {};
      human.push(`Hub 配置：asr=${cfg.asrBase} tts=${cfg.ttsBase} timeout=${cfg.timeoutMs}ms`);
      if (!status.asr?.online || !status.tts?.online) {
        issues.push('Hub 有上游离线：核对 hub/data/config.json 与两个服务端口。');
      }
    } catch (error) {
      issues.push(`Hub /api/status 失败：${error.message}`);
    }
  }

  human.push('');
  if (issues.length === 0) {
    human.push('结论：三项服务均可用，可以直接调用。');
  } else {
    human.push('需要处理：');
    for (const issue of issues) human.push(`  - ${issue}`);
  }
  emit(flags, human, { checks: map, issues });
  return issues.length === 0 ? EXIT.OK : EXIT.DOWN;
}

/* ------------------------------------------------------------------ help */
const HELP = `voice.mjs — Voice Stack 客户端（ASR :8765 · TTS :8020 · Hub :8790）

  status [--json]                三个服务的健康状态
  doctor [--json]                体检：在线状态 + ASR 转写自检 + TTS/Hub 细节
  engines [--json]               ASR 引擎列表（含可用性）
  use <name>                     热切换 ASR 引擎
  voices [--filter zf_] [--json] TTS 音色列表
  asr <file> [--engine N]        转写音频文件 → 文本
  listen [--max-seconds 15] [--silence-ms 800] [--start-timeout 8]
                                 录音（ASR 那台机器的麦克风）→ 文本
  tts "<text>" [--voice zf_001] [--speed 1.0] [--format wav|mp3]
      [--sample-rate 24000] [--out FILE] [--play]
                                 文本 → 音频文件
  say "<text>"                   合成并播放（WAV）
  pipeline <file> [--voice ...] [--out FILE] [--play]
                                 转写 → 合成 → 得到朗读该文件的音频

环境变量：VOICE_ASR_BASE / VOICE_TTS_BASE / VOICE_HUB_BASE
退出码：0 成功 · 1 调用失败 · 2 服务不可用
`;

/* ------------------------------------------------------------------ main */
async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);

  switch (command) {
    case 'status':
      return cmdStatus(flags);
    case 'doctor':
      return cmdDoctor(flags);
    case 'engines':
      return cmdEngines(flags);
    case 'use':
      return cmdUse(flags, positional);
    case 'voices':
      return cmdVoices(flags);
    case 'asr':
      return cmdAsr(flags, positional);
    case 'listen':
      return cmdListen(flags);
    case 'tts':
      return cmdTts(flags, positional);
    case 'say':
      return cmdTts(flags, positional, { play: true });
    case 'pipeline':
      return cmdPipeline(flags, positional);
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return EXIT.OK;
    default:
      note(`未知命令：${command}`);
      process.stdout.write(HELP);
      return EXIT.FAIL;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    note(`[error] ${error.message}`);
    if (error.body) note(`[error] 响应：${String(error.body).slice(0, 400)}`);
    process.exit(error instanceof CallError ? EXIT.FAIL : EXIT.FAIL);
  });
