// Node.js HTTP gateway for the Kokoro TTS engine.
//
// Why a gateway: the Chinese G2P that Kokoro-82M-v1.1-zh needs (jieba +
// pypinyin -> IPA) exists in Python. This process therefore owns the public
// contract while the model runs in the Python service; Node-only deployments
// get the same API, plus auth, rate limiting and a health view.

import express from 'express';
import config from './config.mjs';
import { isSpeakable, normalize } from './text.mjs';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

const log = (...args) => {
  if (config.logLevel !== 'silent') console.log(new Date().toISOString(), ...args);
};

const AUDIO_HEADERS = [
  'content-type',
  'x-request-id',
  'x-audio-duration',
  'x-audio-sample-rate',
  'x-audio-format',
  'x-voice',
  'x-synth-seconds',
  'content-disposition',
];

// ------------------------------------------------------------------ helpers
function cors(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, X-API-Key, Authorization',
  );
  res.setHeader('Access-Control-Expose-Headers', AUDIO_HEADERS.join(', '));
  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
}
app.use(cors);

function authorized(req) {
  if (!config.apiKeys.length) return true;
  const key = req.get('X-API-Key') ||
    (req.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  return Boolean(key) && config.apiKeys.includes(key);
}

function fail(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

// Fixed-window rate limit, per client IP.
const buckets = new Map();
function rateLimit(req, res, next) {
  if (config.rateLimitPerMinute <= 0) return next();
  const now = Date.now();
  const key = req.ip || 'unknown';
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= 60_000) {
    bucket = { start: now, count: 0 };
    buckets.set(key, bucket);
    if (buckets.size > 10_000) buckets.clear();
  }
  bucket.count += 1;
  res.setHeader('X-RateLimit-Limit', String(config.rateLimitPerMinute));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, config.rateLimitPerMinute - bucket.count)));
  if (bucket.count > config.rateLimitPerMinute) {
    res.setHeader('Retry-After', '60');
    return fail(res, 429, 'rate_limited', 'too many requests, slow down');
  }
  return next();
}

async function fetchUpstream(path, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    return await fetch(config.engineUrl + path, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function upstreamHealthy() {
  try {
    const response = await fetchUpstream('/health', { method: 'GET' });
    const body = await response.json().catch(() => ({}));
    return { reachable: true, status: response.status, body };
  } catch (error) {
    return { reachable: false, error: error.message };
  }
}

// -------------------------------------------------------------------- meta
app.get('/health', async (_req, res) => {
  const upstream = await upstreamHealthy();
  const ready = upstream.reachable && upstream.body?.ready === true;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : upstream.reachable ? 'loading' : 'error',
    ready,
    service: 'node-gateway',
    version: config.version,
    uptime_seconds: Math.round(process.uptime()),
    model: upstream.body?.model ?? null,
    device: upstream.body?.device ?? null,
    sample_rate: upstream.body?.sample_rate ?? null,
    voices: upstream.body?.voices ?? null,
    default_voice: upstream.body?.default_voice ?? null,
    engine: { url: config.engineUrl, ...upstream },
  });
});

app.get('/v1/voices', async (req, res) => {
  if (!authorized(req)) return fail(res, 401, 'unauthorized', 'missing or invalid API key');
  try {
    const response = await fetchUpstream('/v1/voices');
    const body = await response.text();
    res.status(response.status).type('application/json').send(body);
  } catch (error) {
    return fail(res, 503, 'engine_unavailable', `cannot reach TTS engine at ${config.engineUrl}: ${error.message}`);
  }
});

// --------------------------------------------------------------------- tts
app.post('/v1/tts', rateLimit, async (req, res) => {
  if (!authorized(req)) return fail(res, 401, 'unauthorized', 'missing or invalid API key');

  const { text, voice, speed, format, sample_rate: sampleRate } = req.body ?? {};
  const normalized = normalize(typeof text === 'string' ? text : '');
  if (!normalized) return fail(res, 400, 'bad_request', 'text must be a non-empty string');
  if (!isSpeakable(normalized)) return fail(res, 400, 'empty_text', 'text contains nothing speakable');
  if (normalized.length > config.maxBodyChars) {
    return fail(res, 400, 'bad_request', `text is too long (max ${config.maxBodyChars} characters)`);
  }
  if (speed != null && (Number(speed) < 0.5 || Number(speed) > 2.0)) {
    return fail(res, 400, 'bad_request', 'speed must be between 0.5 and 2.0');
  }
  if (format != null && !['wav', 'mp3'].includes(format)) {
    return fail(res, 400, 'bad_request', 'format must be wav or mp3');
  }

  const payload = { text: normalized };
  if (voice) payload.voice = String(voice);
  if (speed != null) payload.speed = Number(speed);
  if (format) payload.format = format;
  if (sampleRate != null) payload.sample_rate = Number(sampleRate);

  try {
    const upstream = await fetchUpstream('/v1/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (!upstream.ok) {
      res.status(upstream.status);
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
      return res.send(buffer);
    }
    for (const header of AUDIO_HEADERS) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader('X-Gateway', 'node');
    log(`tts ${res.getHeader('x-request-id') || '-'} bytes=${buffer.length}`);
    return res.send(buffer);
  } catch (error) {
    const message = error.name === 'AbortError'
      ? `TTS engine timed out after ${config.timeoutMs} ms`
      : `cannot reach TTS engine at ${config.engineUrl}: ${error.message}`;
    return fail(res, 503, 'engine_unavailable', message);
  }
});

// GET variant, for <audio src="...">
app.get('/v1/tts', rateLimit, async (req, res) => {
  if (!authorized(req)) return fail(res, 401, 'unauthorized', 'missing or invalid API key');
  const query = new URLSearchParams();
  for (const key of ['text', 'voice', 'speed', 'format', 'sample_rate']) {
    if (req.query[key] != null) query.set(key, String(req.query[key]));
  }
  try {
    const upstream = await fetchUpstream(`/v1/tts?${query.toString()}`);
    const buffer = Buffer.from(await upstream.arrayBuffer());
    for (const header of AUDIO_HEADERS) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader('X-Gateway', 'node');
    res.status(upstream.status);
    return res.send(buffer);
  } catch (error) {
    return fail(res, 503, 'engine_unavailable', `cannot reach TTS engine: ${error.message}`);
  }
});

app.get('/', (_req, res) => {
  res.type('text/plain').send(
    [
      'Kokoro-82M-v1.1-zh TTS gateway (Node.js)',
      '',
      'POST /v1/tts   {"text": "你好", "voice": "zf_001", "speed": 1.0}',
      'GET  /v1/tts?text=你好',
      'GET  /v1/voices',
      'GET  /health',
      '',
      `engine: ${config.engineUrl}`,
    ].join('\n'),
  );
});

app.use((err, _req, res, _next) => {
  log('unhandled error:', err.message);
  return fail(res, 500, 'internal_error', err.message);
});

const server = app.listen(config.port, config.host, () => {
  log(`node TTS gateway listening on http://${config.host}:${config.port} -> ${config.engineUrl}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log(`${signal} received, closing`);
    server.close(() => process.exit(0));
  });
}

export default app;
