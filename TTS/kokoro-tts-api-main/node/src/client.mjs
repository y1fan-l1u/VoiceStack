// Client SDK for the Kokoro TTS HTTP API.
//
// Any Node.js program can call the TTS service with three lines:
//
//   import { TTSClient } from './src/client.mjs';
//   const tts = new TTSClient({ baseUrl: 'http://127.0.0.1:8020' });
//   const audio = await tts.synthesize('你好，世界');       // Buffer (wav)
//
// It works against both the Python service (/python) and the Node service
// (/node) because the two share one HTTP contract (see docs/API.md).

import { writeFile } from 'node:fs/promises';

export class TTSApiError extends Error {
  constructor(message, { status = 0, code = 'network_error', body = null } = {}) {
    super(message);
    this.name = 'TTSApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

const MIME_BY_FORMAT = { wav: 'audio/wav', mp3: 'audio/mpeg' };

export class TTSClient {
  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl] service root, default http://127.0.0.1:8020
   * @param {string|null} [options.apiKey] optional X-API-Key
   * @param {number} [options.timeoutMs] per-request timeout, default 180000
   */
  constructor({ baseUrl = 'http://127.0.0.1:8020', apiKey = null, timeoutMs = 180000 } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  #headers(extra = {}) {
    const headers = { ...extra };
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;
    return headers;
  }

  async #fetch(path, init = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.baseUrl + path, {
        ...init,
        headers: this.#headers(init.headers),
        signal: init.signal || controller.signal,
      });
      if (!response.ok) {
        let body = null;
        let message = `HTTP ${response.status}`;
        const text = await response.text().catch(() => '');
        try {
          body = JSON.parse(text);
          const detail = body?.error ?? body?.detail;
          if (typeof detail === 'string') message = detail;
          else if (detail?.message) message = detail.message;
          else if (Array.isArray(detail) && detail[0]?.msg) message = detail[0].msg;
        } catch {
          if (text) message = text.slice(0, 500);
        }
        throw new TTSApiError(message, {
          status: response.status,
          code: body?.error?.code ?? body?.detail?.code ?? 'http_error',
          body,
        });
      }
      return response;
    } catch (error) {
      if (error instanceof TTSApiError) throw error;
      if (error.name === 'AbortError') {
        throw new TTSApiError(`request timed out after ${this.timeoutMs} ms`, { code: 'timeout' });
      }
      throw new TTSApiError(
        `cannot reach TTS service at ${this.baseUrl}: ${error.message}`,
        { code: 'network_error' },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Service and model status. */
  async health() {
    const response = await this.#fetch('/health');
    return response.json();
  }

  /** All voices plus the server default. */
  async voices() {
    const response = await this.#fetch('/v1/voices');
    return response.json();
  }

  /**
   * Synthesise text into audio.
   * @param {string} text
   * @param {object} [options]
   * @param {string} [options.voice] voice id, e.g. "zf_001"
   * @param {number} [options.speed] 0.5 - 2.0
   * @param {'wav'|'mp3'} [options.format]
   * @param {number} [options.sampleRate]
   * @returns {Promise<{audio: Buffer, mime: string, format: string, duration: number,
   *                    sampleRate: number, requestId: string, voice: string, synthSeconds: number}>}
   */
  async synthesize(text, { voice = null, speed = null, format = null, sampleRate = null, signal = null } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      throw new TTSApiError('text must be a non-empty string', { code: 'bad_request' });
    }
    const payload = { text };
    if (voice) payload.voice = voice;
    if (speed != null) payload.speed = Number(speed);
    if (format) payload.format = format;
    if (sampleRate != null) payload.sample_rate = Number(sampleRate);

    const response = await this.#fetch('/v1/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'audio/*' },
      body: JSON.stringify(payload),
      signal,
    });
    const audio = Buffer.from(await response.arrayBuffer());
    const mime = (response.headers.get('content-type') || '').split(';')[0];
    return {
      audio,
      mime,
      format: response.headers.get('x-audio-format') || format || (mime === MIME_BY_FORMAT.mp3 ? 'mp3' : 'wav'),
      duration: Number(response.headers.get('x-audio-duration') || 0),
      sampleRate: Number(response.headers.get('x-audio-sample-rate') || 0),
      requestId: response.headers.get('x-request-id') || '',
      voice: response.headers.get('x-voice') || voice || '',
      synthSeconds: Number(response.headers.get('x-synth-seconds') || 0),
    };
  }

  /** Synthesise and write the audio to disk; returns the written path. */
  async synthesizeToFile(text, filePath, options = {}) {
    const result = await this.synthesize(text, options);
    await writeFile(filePath, result.audio);
    return filePath;
  }
}

/**
 * One-shot helper: `const buf = await synthesize('你好')`.
 */
export async function synthesize(text, options = {}) {
  const { baseUrl, apiKey, ...rest } = options;
  const client = new TTSClient({ baseUrl, apiKey });
  const result = await client.synthesize(text, rest);
  return result.audio;
}

export default TTSClient;
