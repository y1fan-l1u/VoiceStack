/**
 * 端到端冒烟测试：
 *   假 ASR + 假 TTS → 真 hub → 用 HTTP 逐个验证 dashboard 用到的所有接口。
 * 运行：node test/smoke.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockUpstreams } from './mock-upstreams.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err.message}`);
    failed += 1;
  }
}

function section(title) {
  console.log(`\n${title}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(100);
  }
  throw new Error(`等待 ${url} 超时：${lastError?.message || 'unknown'}`);
}

const mocks = await startMockUpstreams();
const hubPort = await freePort();
const base = `http://127.0.0.1:${hubPort}`;
const tmpDir = path.join(HERE, '.tmp');
const configPath = path.join(tmpDir, 'config.json');

await rm(tmpDir, { recursive: true, force: true });
await mkdir(tmpDir, { recursive: true });
// 模拟 Windows 记事本保存的带 BOM 配置
await writeFile(configPath, '\uFEFF' + JSON.stringify({ timeoutMs: 111000 }), 'utf8');

const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    HUB_HOST: '127.0.0.1',
    HUB_PORT: String(hubPort),
    HUB_ASR_BASE: `${mocks.asrBase}/`,
    HUB_TTS_BASE: `${mocks.ttsBase}/`,
    HUB_CONFIG: configPath,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let hubLog = '';
child.stdout.on('data', (chunk) => { hubLog += chunk.toString(); });
child.stderr.on('data', (chunk) => { hubLog += chunk.toString(); });
const childExit = new Promise((resolve) => child.once('exit', (code) => resolve(code)));

function jsonPost(pathname, body) {
  return fetch(base + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getJson(pathname) {
  const res = await fetch(base + pathname);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* 保留 text */
  }
  return { res, data, text };
}

try {
  await waitFor(`${base}/api/health`);
  console.log(`\nHub 已启动：${base}`);
  console.log(`Mock ASR：${mocks.asrBase}   Mock TTS：${mocks.ttsBase}`);

  section('基础与状态');

  await test('GET /api/health 返回 hub 自身信息', async () => {
    const { res, data } = await getJson('/api/health');
    assert.equal(res.status, 200);
    assert.equal(data.status, 'ok');
    assert.equal(data.name, 'voice-hub');
    assert.match(data.node, /^v\d+/);
  });

  await test('GET /api/status 同时探测 ASR 与 TTS', async () => {
    const { res, data } = await getJson('/api/status?force=1');
    assert.equal(res.status, 200);
    assert.equal(data.asr.online, true);
    assert.equal(data.asr.health.engine, 'Mock ASR');
    assert.equal(data.asr.engines.active, 'mock');
    assert.equal(data.asr.engines.engines.length, 2);
    assert.equal(data.tts.online, true);
    assert.equal(data.tts.ready, true);
    assert.equal(data.tts.voices.count, 3);
    assert.equal(data.config.asrBase, mocks.asrBase);
    assert.ok(data.config.locked.includes('asrBase'));
  });

  section('静态页面');

  await test('GET / 返回 dashboard，且资源都能加载', async () => {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const html = await page.text();
    assert.ok(html.includes('语音中控台'));
    assert.ok(html.includes('/app.js'));
    assert.ok(html.includes('id="speakAsrBtn"'), '识别结果旁边应该有「朗读」按钮');
    assert.ok(html.includes('id="autoSpeakToggle"'), '应该有「识别后自动朗读」开关');
    assert.ok(html.includes('id="langSwitch"'), '应该有中英文切换控件');
    assert.ok(html.includes('data-i18n="asr.title"'), '静态文案应该带 data-i18n 标记');
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);

    for (const asset of ['/styles.css', '/app.js', '/i18n.js', '/favicon.svg']) {
      const res = await fetch(base + asset);
      assert.equal(res.status, 200, `${asset} 应该可访问`);
    }
  });

  await test('HEAD / 只返回响应头', async () => {
    const res = await fetch(`${base}/`, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');
  });

  await test('路径穿越被拒绝', async () => {
    const res = await fetch(`${base}/..%2Fserver.mjs`);
    assert.ok([403, 404].includes(res.status), `实际状态 ${res.status}`);
  });

  section('ASR 转发');

  await test('GET /api/asr/engines 透传引擎列表', async () => {
    const { res, data } = await getJson('/api/asr/engines');
    assert.equal(res.status, 200);
    assert.equal(data.active, 'mock');
    assert.equal(data.engines.length, 2);
    assert.equal(data.engines[1].ready, false);
  });

  await test('POST /api/asr/listen 透传四个调参项', async () => {
    const payload = { max_seconds: 5, silence_ms: 900, min_speech_ms: 250, start_timeout: 4 };
    const res = await jsonPost('/api/asr/listen', payload);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.text, '今天天气不错');
    assert.equal(data.reason, 'ok');
    assert.deepEqual(mocks.asrState.lastListen, payload);
    assert.equal(data.received.max_seconds, 5);
  });

  await test('POST /api/asr/listen 会把越界参数夹到合法范围', async () => {
    const res = await jsonPost('/api/asr/listen', {
      max_seconds: 9999,
      silence_ms: 1,
      min_speech_ms: -5,
      start_timeout: 999,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(mocks.asrState.lastListen, {
      max_seconds: 300,
      silence_ms: 100,
      min_speech_ms: 0,
      start_timeout: 120,
    });
  });

  await test('POST /api/asr/engine 热切换引擎', async () => {
    const res = await jsonPost('/api/asr/engine', { name: 'other' });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.active, 'other');
    assert.equal(mocks.asrState.lastEngine, 'other');
  });

  await test('POST /api/asr/transcribe 原样转发音频字节', async () => {
    const audio = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(100, 1)]);
    const res = await fetch(`${base}/api/asr/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: audio,
    });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.match(data.text, /收到 104 字节/);
    assert.equal(mocks.asrState.lastTranscribe.bytes, 104);
    assert.equal(mocks.asrState.lastTranscribe.contentType, 'audio/wav');
    assert.equal(mocks.asrState.lastTranscribe.head, 'RIFF');
  });

  section('TTS 转发');

  await test('GET /api/tts/voices 透传音色列表', async () => {
    const { res, data } = await getJson('/api/tts/voices');
    assert.equal(res.status, 200);
    assert.equal(data.count, 3);
    assert.deepEqual(data.voices.map((v) => v.id), ['zf_001', 'zm_010', 'af_maple']);
  });

  await test('POST /api/tts 返回音频并透传 X-* 响应头', async () => {
    const res = await fetch(`${base}/api/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: '你好',
        voice: 'zf_002',
        speed: 1.2,
        format: 'mp3',
        sample_rate: 16000,
      }),
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /audio\/mpeg/);
    assert.equal(res.headers.get('x-audio-duration'), '0.100');
    assert.equal(res.headers.get('x-audio-sample-rate'), '16000');
    assert.equal(res.headers.get('x-voice'), 'zf_002');
    assert.equal(buffer.subarray(0, 3).toString(), 'ID3');
    assert.deepEqual(mocks.ttsState.lastTts, {
      text: '你好',
      voice: 'zf_002',
      speed: 1.2,
      format: 'mp3',
      sample_rate: 16000,
    });
  });

  await test('空白文本在 hub 层就被拒绝', async () => {
    const res = await jsonPost('/api/tts', { text: '   ' });
    const data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.error.code, 'empty_text');
  });

  section('配置');

  await test('GET /api/config 不泄露 API Key', async () => {
    const { res, data } = await getJson('/api/config');
    assert.equal(res.status, 200);
    assert.equal(data.configFile, configPath);
    assert.equal(Object.hasOwn(data, 'ttsApiKey'), false);
    assert.equal(data.effective.asrBase, mocks.asrBase);
    assert.equal(data.timeoutMs, 111000, '带 BOM 的配置也应该能读出来');
  });

  await test('非法超时被拒绝', async () => {
    const res = await jsonPost('/api/config', { timeoutMs: 10 });
    const data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.error.code, 'invalid_config');
  });

  await test('保存配置：环境变量锁定的字段会被忽略', async () => {
    const res = await jsonPost('/api/config', {
      asrBase: 'http://127.0.0.1:1',
      timeoutMs: 123000,
    });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.ok(data.ignored.includes('asrBase'));
    assert.equal(data.effective.asrBase, mocks.asrBase);
    assert.equal(data.timeoutMs, 123000);

    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(saved.timeoutMs, 123000);
  });

  await test('设置 TTS API Key 后，所有 TTS 请求都会带上', async () => {
    let res = await jsonPost('/api/config', { ttsApiKey: 'secret123' });
    assert.equal(res.status, 200);

    const status = await getJson('/api/status?force=1');
    assert.equal(status.data.config.hasTtsKey, true);
    assert.equal(mocks.ttsState.lastVoicesKey, 'secret123');

    res = await jsonPost('/api/tts', { text: '带鉴权的合成' });
    assert.equal(res.status, 200);
    assert.equal(mocks.ttsState.lastTtsKey, 'secret123');
  });

  await test('清空 Key 后不再发送鉴权头', async () => {
    const res = await jsonPost('/api/config', { ttsApiKey: '' });
    assert.equal(res.status, 200);
    await getJson('/api/status?force=1');
    assert.equal(mocks.ttsState.lastVoicesKey, null);
  });

  section('错误处理');

  await test('未知 API 返回 404 和接口清单', async () => {
    const { res, data } = await getJson('/api/nope');
    assert.equal(res.status, 404);
    assert.equal(data.error.code, 'not_found');
    assert.ok(Array.isArray(data.error.endpoints));
  });

  await test('上游挂掉时返回 502 和可读的中文错误', async () => {
    await mocks.closeAsr();

    const res = await jsonPost('/api/asr/listen', {});
    const data = await res.json();
    assert.equal(res.status, 502);
    assert.equal(data.error.code, 'upstream_unreachable');
    assert.match(data.error.message, /ASR/);
    assert.match(data.error.message, /连不上/);

    const status = await getJson('/api/status?force=1');
    assert.equal(status.data.asr.online, false);
    assert.equal(status.data.tts.online, true);
  });
} finally {
  child.kill('SIGTERM');
  await Promise.race([childExit, sleep(3000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
  await mocks.close();
  await rm(tmpDir, { recursive: true, force: true });

  console.log(`\n${'─'.repeat(46)}`);
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  if (failed > 0) {
    console.log('\nHub 日志：\n' + hubLog);
    process.exitCode = 1;
  } else {
    console.log('全部通过 ✅');
  }
}
