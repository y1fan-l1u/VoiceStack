// Node gateway configuration (environment variables, optional .env file).

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

function loadDotEnv() {
  for (const candidate of [resolve(ROOT, '.env'), resolve(process.cwd(), '.env')]) {
    try {
      const text = readFileSync(candidate, 'utf8');
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || !line.includes('=')) continue;
        const idx = line.indexOf('=');
        const key = line.slice(0, idx).trim();
        const value = line
          .slice(idx + 1)
          .trim()
          .replace(/^["']|["']$/g, '');
        if (!(key in process.env)) process.env[key] = value;
      }
      break;
    } catch {
      /* no .env, fine */
    }
  }
}

loadDotEnv();

const num = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const config = {
  root: ROOT,
  host: process.env.NODE_TTS_HOST || '127.0.0.1',
  port: num(process.env.NODE_TTS_PORT, 8030),
  // The Python service owns the model; this gateway forwards to it.
  engineUrl: (process.env.TTS_ENGINE_URL || 'http://127.0.0.1:8020').replace(/\/+$/, ''),
  apiKeys: (process.env.TTS_API_KEYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  rateLimitPerMinute: num(process.env.NODE_TTS_RATE_LIMIT, 120),
  timeoutMs: num(process.env.NODE_TTS_TIMEOUT_MS, 180000),
  maxBodyChars: num(process.env.TTS_MAX_CHARS, 2000),
  corsOrigin: process.env.TTS_CORS_ORIGINS || '*',
  logLevel: (process.env.TTS_LOG_LEVEL || 'info').toLowerCase(),
  version: '1.0.0',
};

export default config;
