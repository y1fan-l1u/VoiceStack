#!/usr/bin/env node
/**
 * Voice Hub — ASR + Kokoro TTS 中控台
 *
 * 一个独立的小服务：静态托管 dashboard，并把 /api/asr/* 与 /api/tts/*
 * 转发到已有的两个 HTTP 服务。零第三方依赖，Node.js >= 18。
 *
 * 它不会读写 ASR API / kokoro-tts-api-main 这两个文件夹里的任何内容，
 * 只通过 HTTP 调用它们。
 */
import http from 'node:http';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const VERSION = '1.2.0';
const STARTED_AT = Date.now();
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_FILE = process.env.HUB_CONFIG
  ? path.resolve(process.env.HUB_CONFIG)
  : path.join(ROOT, 'data', 'config.json');

const DEFAULTS = Object.freeze({
  asrBase: 'http://127.0.0.1:8765',
  ttsBase: 'http://127.0.0.1:8020',
  ttsApiKey: '',
  timeoutMs: 300000,
});

const MAX_JSON_BODY = 1 * 1024 * 1024;       // 1 MB
const MAX_AUDIO_BODY = 100 * 1024 * 1024;    // 100 MB

/* ------------------------------------------------------------------ utils */

class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const pad = (n) => String(n).padStart(2, '0');
function stamp() {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function logInfo(...args) {
  console.log(`[${stamp()}]`, ...args);
}
function logWarn(...args) {
  console.warn(`[${stamp()}] WARN`, ...args);
}
function logError(...args) {
  console.error(`[${stamp()}] ERR `, ...args);
}

function normalizeBase(raw, field) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'invalid_config', `${field} 不能为空`);
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HttpError(400, 'invalid_config', `${field} 不是合法 URL：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'invalid_config', `${field} 只支持 http:// 或 https://`);
  }
  if (url.username || url.password) {
    throw new HttpError(400, 'invalid_config', `${field} 里不要带用户名/密码`);
  }
  if (url.search || url.hash) {
    throw new HttpError(400, 'invalid_config', `${field} 里不要带查询参数或锚点`);
  }
  return url.toString().replace(/\/+$/, '');
}

function normalizeTimeout(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1000 || n > 600000) {
    throw new HttpError(400, 'invalid_config', '超时时间需要在 1000 ~ 600000 毫秒之间');
  }
  return Math.round(n);
}

function normalizeKey(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  if (typeof raw !== 'string' || raw.length > 500) {
    throw new HttpError(400, 'invalid_config', 'API Key 不合法');
  }
  return raw.trim();
}

/* ------------------------------------------------------------------ config */

let settings = { ...DEFAULTS };

async function loadConfig() {
  try {
    // 兼容 Windows 记事本保存的 UTF-8 BOM
    const text = (await fs.readFile(CONFIG_FILE, 'utf8')).replace(/^\uFEFF/, '');
    const raw = JSON.parse(text);
    const next = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) {
      if (raw[key] === undefined) continue;
      try {
        if (key === 'asrBase' || key === 'ttsBase') next[key] = normalizeBase(raw[key], key);
        else if (key === 'timeoutMs') next[key] = normalizeTimeout(raw[key]);
        else next[key] = normalizeKey(raw[key]);
      } catch (err) {
        logWarn(`配置文件里的 ${key} 无效，已忽略（${err.message}）`);
      }
    }
    settings = next;
  } catch (err) {
    if (err.code !== 'ENOENT') logWarn(`读取配置文件失败，使用默认值：${err.message}`);
  }
}

async function saveConfig(next) {
  await fs.mkdir(path.dirname(CONFIG_FILE), { recursive: true });
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, CONFIG_FILE);
  settings = next;
}

const ENV_OVERRIDES = {
  asrBase: process.env.HUB_ASR_BASE,
  ttsBase: process.env.HUB_TTS_BASE,
  ttsApiKey: process.env.HUB_TTS_API_KEY,
  timeoutMs: process.env.HUB_TIMEOUT_MS,
};

// 环境变量也做一次规整，避免末尾斜杠 / 非法值导致隐身 bug。
for (const key of ['asrBase', 'ttsBase']) {
  if (ENV_OVERRIDES[key] === undefined) continue;
  try {
    ENV_OVERRIDES[key] = normalizeBase(ENV_OVERRIDES[key], key);
  } catch (err) {
    logWarn(`环境变量里的 ${key} 无效，已忽略（${err.message}）`);
    delete ENV_OVERRIDES[key];
  }
}
if (ENV_OVERRIDES.timeoutMs !== undefined) {
  try {
    ENV_OVERRIDES.timeoutMs = normalizeTimeout(ENV_OVERRIDES.timeoutMs);
  } catch (err) {
    logWarn(`环境变量里的 timeoutMs 无效，已忽略（${err.message}）`);
    delete ENV_OVERRIDES.timeoutMs;
  }
}

const LOCKED = Object.keys(ENV_OVERRIDES).filter((k) => ENV_OVERRIDES[k] !== undefined);

function effective() {
  const out = { ...settings };
  for (const key of LOCKED) {
    if (key === 'timeoutMs') {
      const n = Number(ENV_OVERRIDES[key]);
      out[key] = Number.isFinite(n) && n >= 1000 ? Math.round(n) : out[key];
    } else {
      out[key] = String(ENV_OVERRIDES[key]);
    }
  }
  return out;
}

/* ------------------------------------------------------------------- http */

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > limit) {
      req.resume();
      reject(new HttpError(413, 'body_too_large', `请求体太大（上限 ${Math.round(limit / 1024 / 1024)} MB）`));
      return;
    }
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(new HttpError(413, 'body_too_large', `请求体太大（上限 ${Math.round(limit / 1024 / 1024)} MB）`));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

async function readJson(req, limit = MAX_JSON_BODY) {
  const body = await readBody(req, limit);
  if (!body.length) return {};
  let data;
  try {
    data = JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', '请求体不是合法 JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError(400, 'invalid_json', '请求体需要是一个 JSON 对象');
  }
  return data;
}

/** 把底层网络错误翻译成一眼能看懂的中文。 */
function friendlyUpstreamError(service, base, err, timedOut = false) {
  if (timedOut) {
    return `${service} 服务响应超时（${base}）。它可能正在加载模型或处理长任务，稍后再试。`;
  }
  const code = err?.cause?.code || err?.code;
  if (code === 'ECONNREFUSED') {
    return `连不上 ${service} 服务（${base}）：端口没有在监听。请确认服务已启动，并检查地址/端口是否正确。`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `解析不了 ${service} 服务地址（${base}），请检查主机名。`;
  }
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') {
    return `${service} 服务断开了连接（${base}），请重试。`;
  }
  if (err?.status === 401 || err?.status === 403) {
    return `${service} 服务拒绝了鉴权（HTTP ${err.status}），请检查设置里的 API Key。`;
  }
  return `${service} 服务请求失败：${err?.message || err}`;
}

async function fetchWithTimeout(url, { timeoutMs = 5000, headers = {}, method = 'GET', body } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(url, { method, headers, body, signal: controller.signal, redirect: 'manual' });
  } catch (err) {
    if (timedOut) {
      const e = new Error(`请求超时（${timeoutMs}ms）`);
      e.timedOut = true;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, { timeoutMs = 5000, headers = {} } = {}) {
  const res = await fetchWithTimeout(url, {
    timeoutMs,
    headers: { accept: 'application/json', ...headers },
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* 非 JSON 响应，下面按错误处理 */
  }
  if (!res.ok) {
    const message =
      data?.error?.message ||
      data?.detail?.message ||
      (typeof data?.detail === 'string' ? data.detail : '') ||
      `HTTP ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  if (data === null) {
    throw new Error(`响应不是合法 JSON（HTTP ${res.status}）`);
  }
  return data;
}

/**
 * 转发请求到上游，透传状态码、JSON 错误、音频响应头。
 * 客户端中止（点取消/关页面）时同步中止对上游的请求。
 */
async function forward(req, res, opts) {
  const {
    service,               // 'ASR' | 'TTS'
    base,
    path: apiPath,         // '/listen'
    method = 'POST',
    body,
    contentType,
    headers = {},
    timeoutMs = 300000,
    binary = false,
  } = opts;

  const url = `${base}${apiPath}`;
  const started = Date.now();
  const requestId = randomUUID().slice(0, 8);
  const controller = new AbortController();
  let timedOut = false;
  let clientGone = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onClose = () => {
    if (res.writableEnded) return;
    clientGone = true;
    controller.abort();
  };
  res.on('close', onClose);

  const outHeaders = {
    accept: binary ? 'audio/*, application/json' : 'application/json',
    ...(contentType ? { 'content-type': contentType } : {}),
    ...headers,
  };

  try {
    const upstream = await fetch(url, {
      method,
      headers: outHeaders,
      body,
      signal: controller.signal,
      redirect: 'manual',
    });
    const buffer = Buffer.from(await upstream.arrayBuffer());
    const ms = Date.now() - started;

    if (clientGone || res.writableEnded) return;

    if (!upstream.ok) {
      let payload = null;
      try {
        payload = JSON.parse(buffer.toString('utf8'));
      } catch {
        /* 非 JSON 错误体，下面包装 */
      }
      if (!payload || typeof payload !== 'object') {
        payload = {
          error: {
            code: 'upstream_error',
            message: `${service} 返回 HTTP ${upstream.status}`,
            detail: buffer.toString('utf8').slice(0, 500),
          },
        };
      }
      sendJson(res, upstream.status, payload, { 'X-Hub-Upstream-Ms': String(ms), 'X-Hub-Request-Id': requestId });
      logInfo(`${method} ${apiPath} → ${upstream.status} (${ms}ms) [${service} 透传错误]`);
      return;
    }

    if (binary) {
      const passthrough = [
        'content-disposition',
        'x-request-id',
        'x-audio-duration',
        'x-audio-sample-rate',
        'x-audio-format',
        'x-voice',
        'x-synth-seconds',
      ];
      const audioHeaders = {
        'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
        'Content-Length': String(buffer.length),
        'Cache-Control': 'no-store',
        'X-Hub-Upstream-Ms': String(ms),
        'X-Hub-Request-Id': requestId,
      };
      for (const name of passthrough) {
        const value = upstream.headers.get(name);
        if (value) audioHeaders[name] = value;
      }
      res.writeHead(upstream.status, audioHeaders);
      res.end(buffer);
      return;
    }

    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'Content-Length': String(buffer.length),
      'Cache-Control': 'no-store',
      'X-Hub-Upstream-Ms': String(ms),
      'X-Hub-Request-Id': requestId,
    });
    res.end(buffer);
  } catch (err) {
    if (clientGone || res.writableEnded || res.destroyed) return;
    const status = timedOut ? 504 : 502;
    sendJson(res, status, {
      error: {
        code: timedOut ? 'upstream_timeout' : 'upstream_unreachable',
        message: friendlyUpstreamError(service, base, err, timedOut),
        service: service.toLowerCase(),
      },
    });
    logError(`${method} ${apiPath} → ${status} [${service}] ${friendlyUpstreamError(service, base, err, timedOut)}`);
  } finally {
    clearTimeout(timer);
    res.off('close', onClose);
  }
}

/* ----------------------------------------------------------------- status */

async function probeAsr(t) {
  const base = t.asrBase;
  const started = Date.now();
  try {
    const health = await fetchJson(`${base}/health`, { timeoutMs: 3000 });
    let engines = null;
    let enginesError = null;
    try {
      engines = await fetchJson(`${base}/engines`, { timeoutMs: 5000 });
    } catch (err) {
      enginesError = friendlyUpstreamError('ASR', base, err, err.timedOut);
    }
    return {
      online: true,
      ready: health?.status === 'ok',
      base,
      latencyMs: Date.now() - started,
      health,
      engines,
      enginesError,
      error: null,
    };
  } catch (err) {
    return {
      online: false,
      ready: false,
      base,
      latencyMs: Date.now() - started,
      health: null,
      engines: null,
      enginesError: null,
      error: friendlyUpstreamError('ASR', base, err, err.timedOut),
    };
  }
}

async function probeTts(t) {
  const base = t.ttsBase;
  const started = Date.now();
  try {
    const health = await fetchJson(`${base}/health`, { timeoutMs: 3000 });
    let voices = null;
    let voicesError = null;
    try {
      voices = await fetchJson(`${base}/v1/voices`, {
        timeoutMs: 5000,
        headers: t.ttsApiKey ? { 'x-api-key': t.ttsApiKey } : {},
      });
    } catch (err) {
      voicesError = friendlyUpstreamError('TTS', base, err, err.timedOut);
    }
    return {
      online: true,
      ready: Boolean(health?.ready),
      loading: health?.status === 'loading',
      base,
      latencyMs: Date.now() - started,
      health,
      voices,
      voicesError,
      error: null,
    };
  } catch (err) {
    return {
      online: false,
      ready: false,
      loading: false,
      base,
      latencyMs: Date.now() - started,
      health: null,
      voices: null,
      voicesError: null,
      error: friendlyUpstreamError('TTS', base, err, err.timedOut),
    };
  }
}

async function buildStatus() {
  const t = effective();
  const [asr, tts] = await Promise.all([probeAsr(t), probeTts(t)]);
  return {
    asr,
    tts,
    config: {
      asrBase: t.asrBase,
      ttsBase: t.ttsBase,
      timeoutMs: t.timeoutMs,
      hasTtsKey: Boolean(t.ttsApiKey),
      locked: LOCKED,
    },
    hub: {
      name: 'voice-hub',
      version: VERSION,
      uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
      node: process.version,
    },
  };
}

let statusCache = { at: 0, data: null };

async function getStatus(force) {
  const now = Date.now();
  if (!force && statusCache.data && now - statusCache.at < 2500) return statusCache.data;
  const data = await buildStatus();
  statusCache = { at: Date.now(), data };
  return data;
}

/* ---------------------------------------------------------------- routes */

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function handleListen(req, res) {
  const body = await readJson(req);
  const opts = {
    max_seconds: clampNumber(body.max_seconds, 1, 300, 15),
    silence_ms: Math.round(clampNumber(body.silence_ms, 100, 10000, 800)),
    min_speech_ms: Math.round(clampNumber(body.min_speech_ms, 0, 10000, 200)),
    start_timeout: clampNumber(body.start_timeout, 1, 120, 8),
  };
  const t = effective();
  const listenMs = (opts.max_seconds + opts.start_timeout + 30) * 1000;
  await forward(req, res, {
    service: 'ASR',
    base: t.asrBase,
    path: '/listen',
    method: 'POST',
    body: JSON.stringify(opts),
    contentType: 'application/json; charset=utf-8',
    timeoutMs: Math.max(t.timeoutMs, listenMs),
  });
}

async function handleTranscribe(req, res) {
  const t = effective();
  const contentType = req.headers['content-type'] || 'application/octet-stream';
  const body = await readBody(req, MAX_AUDIO_BODY);
  if (!body.length) {
    throw new HttpError(400, 'empty_body', '没有收到音频数据');
  }
  await forward(req, res, {
    service: 'ASR',
    base: t.asrBase,
    path: '/transcribe',
    method: 'POST',
    body,
    contentType,
    timeoutMs: t.timeoutMs,
  });
}

async function handleTts(req, res) {
  const body = await readJson(req);
  if (typeof body.text !== 'string' || !body.text.trim()) {
    throw new HttpError(400, 'empty_text', '要朗读的文字不能为空');
  }
  const payload = { text: body.text };
  if (typeof body.voice === 'string' && body.voice.trim()) payload.voice = body.voice.trim();
  if (body.speed !== undefined) payload.speed = clampNumber(body.speed, 0.5, 2.0, 1.0);
  if (body.format !== undefined) payload.format = body.format === 'mp3' ? 'mp3' : 'wav';
  if (body.sample_rate !== undefined) payload.sample_rate = Math.round(clampNumber(body.sample_rate, 8000, 48000, 24000));

  const t = effective();
  await forward(req, res, {
    service: 'TTS',
    base: t.ttsBase,
    path: '/v1/tts',
    method: 'POST',
    body: JSON.stringify(payload),
    contentType: 'application/json; charset=utf-8',
    headers: t.ttsApiKey ? { 'x-api-key': t.ttsApiKey } : {},
    timeoutMs: t.timeoutMs,
    binary: true,
  });
}

async function handleConfig(req, res) {
  if (req.method === 'GET') {
    const t = effective();
    sendJson(res, 200, {
      asrBase: settings.asrBase,
      ttsBase: settings.ttsBase,
      timeoutMs: settings.timeoutMs,
      hasTtsKey: Boolean(settings.ttsApiKey),
      effective: { asrBase: t.asrBase, ttsBase: t.ttsBase, timeoutMs: t.timeoutMs, hasTtsKey: Boolean(t.ttsApiKey) },
      defaults: DEFAULTS,
      locked: LOCKED,
      configFile: CONFIG_FILE,
    });
    return;
  }

  const body = await readJson(req);
  const next = { ...settings };
  const ignored = [];

  for (const key of ['asrBase', 'ttsBase', 'timeoutMs', 'ttsApiKey']) {
    if (!(key in body)) continue;
    if (LOCKED.includes(key)) {
      ignored.push(key);
      continue;
    }
    if (key === 'asrBase' || key === 'ttsBase') next[key] = normalizeBase(body[key], key);
    else if (key === 'timeoutMs') next[key] = normalizeTimeout(body[key]);
    else next[key] = normalizeKey(body[key]);
  }

  await saveConfig(next);
  const t = effective();
  sendJson(res, 200, {
    ok: true,
    ignored,
    asrBase: next.asrBase,
    ttsBase: next.ttsBase,
    timeoutMs: next.timeoutMs,
    hasTtsKey: Boolean(next.ttsApiKey),
    effective: { asrBase: t.asrBase, ttsBase: t.ttsBase, timeoutMs: t.timeoutMs, hasTtsKey: Boolean(t.ttsApiKey) },
    configFile: CONFIG_FILE,
  });
}

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method || 'GET';

  if (pathname === '/api/health' && method === 'GET') {
    const t = effective();
    sendJson(res, 200, {
      status: 'ok',
      name: 'voice-hub',
      version: VERSION,
      uptime_seconds: Math.round((Date.now() - STARTED_AT) / 1000),
      node: process.version,
      upstreams: { asr: t.asrBase, tts: t.ttsBase },
    });
    return;
  }

  if (pathname === '/api/status' && method === 'GET') {
    sendJson(res, 200, await getStatus(url.searchParams.get('force') === '1'));
    return;
  }

  if (pathname === '/api/config' && (method === 'GET' || method === 'POST')) {
    await handleConfig(req, res);
    return;
  }

  if (pathname === '/api/asr/engines' && method === 'GET') {
    const t = effective();
    await forward(req, res, {
      service: 'ASR',
      base: t.asrBase,
      path: '/engines',
      method: 'GET',
      timeoutMs: 8000,
    });
    return;
  }

  if (pathname === '/api/asr/engine' && method === 'POST') {
    const body = await readJson(req);
    if (typeof body.name !== 'string' || !body.name.trim()) {
      throw new HttpError(400, 'invalid_engine', '缺少引擎名 name');
    }
    const t = effective();
    await forward(req, res, {
      service: 'ASR',
      base: t.asrBase,
      path: '/engine',
      method: 'POST',
      body: JSON.stringify({ name: body.name.trim() }),
      contentType: 'application/json; charset=utf-8',
      timeoutMs: Math.min(t.timeoutMs, 30000),
    });
    return;
  }

  if (pathname === '/api/asr/listen' && method === 'POST') {
    await handleListen(req, res);
    return;
  }

  if (pathname === '/api/asr/transcribe' && method === 'POST') {
    await handleTranscribe(req, res);
    return;
  }

  if (pathname === '/api/tts/voices' && method === 'GET') {
    const t = effective();
    await forward(req, res, {
      service: 'TTS',
      base: t.ttsBase,
      path: '/v1/voices',
      method: 'GET',
      headers: t.ttsApiKey ? { 'x-api-key': t.ttsApiKey } : {},
      timeoutMs: 8000,
    });
    return;
  }

  if (pathname === '/api/tts' && method === 'POST') {
    await handleTts(req, res);
    return;
  }

  sendJson(res, 404, {
    error: {
      code: 'not_found',
      message: `没有这个接口：${method} ${pathname}`,
      endpoints: [
        'GET /api/health',
        'GET /api/status',
        'GET|POST /api/config',
        'GET /api/asr/engines',
        'POST /api/asr/engine',
        'POST /api/asr/listen',
        'POST /api/asr/transcribe',
        'GET /api/tts/voices',
        'POST /api/tts',
      ],
    },
  });
}

/* ----------------------------------------------------------------- static */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

async function serveStatic(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendJson(res, 400, { error: { code: 'bad_path', message: '路径编码不合法' } });
    return;
  }
  if (pathname === '/') pathname = '/index.html';

  const filePath = path.join(PUBLIC_DIR, pathname);
  const relative = path.relative(PUBLIC_DIR, filePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    sendJson(res, 403, { error: { code: 'forbidden', message: '不能访问这个路径' } });
    return;
  }

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    sendJson(res, 404, { error: { code: 'not_found', message: '文件不存在' } });
    return;
  }
  if (!stat.isFile()) {
    sendJson(res, 404, { error: { code: 'not_found', message: '文件不存在' } });
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': String(stat.size),
    'Cache-Control': ext === '.png' || ext === '.ico' ? 'public, max-age=3600' : 'no-cache',
    'Last-Modified': stat.mtime.toUTCString(),
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const content = await fs.readFile(filePath);
  res.end(content);
}

/* ----------------------------------------------------------------- server */

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CSP);

  res.on('finish', () => {
    const ms = Date.now() - started;
    if (url.pathname.startsWith('/api/') && url.pathname !== '/api/status') {
      logInfo(`${req.method} ${url.pathname}${url.search} → ${res.statusCode} (${ms}ms)`);
    }
  });

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStatic(req, res, url);
    } else {
      sendJson(res, 405, { error: { code: 'method_not_allowed', message: '只支持 GET / HEAD' } });
    }
  } catch (err) {
    if (res.writableEnded || res.destroyed) return;
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: { code: err.code, message: err.message, ...err.extra } });
    } else {
      logError('未处理的错误：', err);
      sendJson(res, 500, { error: { code: 'internal_error', message: err?.message || '内部错误' } });
    }
  }
});

server.on('clientError', (err, socket) => {
  if (err.code === 'ECONNRESET' || !socket.writable) return;
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

/* ------------------------------------------------------------------- boot */

const HOST = process.env.HUB_HOST || '127.0.0.1';
const PORT = Number(process.env.HUB_PORT || 8790);

await loadConfig();
const t0 = effective();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    logError(`端口 ${PORT} 已被占用。在 cmd 里执行 set HUB_PORT=8791 后重新运行 node server.mjs`);
  } else {
    logError('服务启动失败：', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const shownHost = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  console.log('');
  console.log('  Voice Hub v' + VERSION);
  console.log('  ────────────────────────────────────────────');
  console.log(`  Dashboard   http://${shownHost}:${PORT}`);
  console.log(`  ASR   →     ${t0.asrBase}`);
  console.log(`  TTS   →     ${t0.ttsBase}`);
  console.log(`  配置        ${CONFIG_FILE}`);
  console.log(`  Node        ${process.version}`);
  console.log('  ────────────────────────────────────────────');
  console.log('  停止服务：Ctrl+C');
  console.log('');
});

function shutdown(signal) {
  logInfo(`收到 ${signal}，正在关闭…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
