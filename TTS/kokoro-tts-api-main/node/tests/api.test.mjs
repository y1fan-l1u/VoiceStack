// Integration tests against a running service:  npm test
//
//   TTS_BASE_URL=http://127.0.0.1:8020 TTS_API_KEY=... npm test
//
// Everything here is black-box HTTP; it works for the Python service and for
// the Node gateway.

import test from 'node:test';
import assert from 'node:assert/strict';

const BASE = (process.env.TTS_BASE_URL || 'http://127.0.0.1:8020').replace(/\/+$/, '');
const KEY = process.env.TTS_API_KEY || null;
const H = KEY ? { 'X-API-Key': KEY } : {};

async function post(body) {
  return fetch(`${BASE}/v1/tts`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('health reports a ready model', async () => {
  const response = await fetch(`${BASE}/health`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ready, true);
  assert.ok(body.sample_rate > 0);
});

test('voices endpoint lists Chinese voices', async () => {
  const response = await fetch(`${BASE}/v1/voices`, { headers: H });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.count > 0);
  assert.ok(body.voices.some((v) => v.id.startsWith('z')));
});

test('POST /v1/tts returns a wav with duration headers', async () => {
  const started = Date.now();
  const response = await post({ text: '你好，这是接口测试。', voice: 'zf_001' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /audio\/wav/);
  const buffer = Buffer.from(await response.arrayBuffer());
  assert.ok(buffer.length > 1000, 'audio payload too small');
  assert.equal(buffer.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.ok(Number(response.headers.get('x-audio-duration')) > 0.5);
  assert.ok(Number(response.headers.get('x-synth-seconds')) > 0);
  console.log(`  wav ${buffer.length} bytes in ${Date.now() - started} ms`);
});

test('mp3 output is transcoded', async () => {
  const response = await post({ text: '这是一段用来测试 MP3 输出的文字。', format: 'mp3' });
  if (response.status === 501) {
    console.log('  skipped: ffmpeg not configured on this service');
    return;
  }
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /audio\/mpeg/);
  const buffer = Buffer.from(await response.arrayBuffer());
  assert.ok(buffer.length > 1000);
});

test('speed and voice are honoured', async () => {
  const fast = await post({ text: '语速变化测试。', voice: 'zm_010', speed: 1.5 });
  assert.equal(fast.status, 200);
  const slow = await post({ text: '语速变化测试。', voice: 'zm_010', speed: 0.8 });
  assert.equal(slow.status, 200);
  const fastDur = Number(fast.headers.get('x-audio-duration'));
  const slowDur = Number(slow.headers.get('x-audio-duration'));
  assert.ok(fastDur < slowDur, `expected fast < slow, got ${fastDur} vs ${slowDur}`);
});

test('identical requests are served from cache', async () => {
  const body = { text: '缓存命中测试。', voice: 'zf_001', speed: 1.0 };
  await post(body).then((r) => r.arrayBuffer());
  const second = await post(body);
  assert.equal(second.status, 200);
  await second.arrayBuffer();
  assert.ok(Number(second.headers.get('x-synth-seconds')) < 0.2);
});

test('GET /v1/tts works for <audio src>', async () => {
  const url = `${BASE}/v1/tts?text=${encodeURIComponent('查询串测试')}&voice=zf_002`;
  const response = await fetch(url, { headers: H });
  assert.equal(response.status, 200);
  const buffer = Buffer.from(await response.arrayBuffer());
  assert.ok(buffer.length > 1000);
});

test('empty text is rejected', async () => {
  const response = await post({ text: '   ' });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.ok(body.error?.message);
});

test('bad speed is rejected', async () => {
  const response = await post({ text: '测试', speed: 5 });
  assert.ok([400, 422].includes(response.status), `unexpected status ${response.status}`);
});

test('unknown voice is rejected', async () => {
  const response = await post({ text: '测试', voice: 'nope_999' });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error?.code, 'unknown_voice');
});
