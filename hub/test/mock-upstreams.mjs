/**
 * 测试用的假上游：模拟 ASR API (:8765 那套) 和 Kokoro TTS API (:8020 那套)。
 * 只实现 hub 会调用到的接口，用来做不依赖真实模型的联调测试。
 */
import http from 'node:http';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function wavBuffer(seconds = 0.1, sampleRate = 24000) {
  const samples = Math.max(1, Math.floor(sampleRate * seconds));
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

const asrState = {
  lastListen: null,
  lastEngine: null,
  lastTranscribe: null,
};

const ttsState = {
  lastTts: null,
  lastTtsKey: null,
  lastVoicesKey: null,
  requests: 0,
};

const VOICES = {
  model: 'hexgrad/Kokoro-82M-v1.1-zh',
  sample_rate: 24000,
  default: 'zf_001',
  count: 3,
  voices: [
    { id: 'zf_001', gender: 'female', lang: 'zh' },
    { id: 'zm_010', gender: 'male', lang: 'zh' },
    { id: 'af_maple', gender: 'female', lang: 'en' },
  ],
};

async function asrHandler(req, res) {
  const path = (req.url || '/').split('?')[0];

  if (path === '/health' && req.method === 'GET') {
    sendJson(res, 200, {
      status: 'ok',
      engine: 'Mock ASR',
      model: 'mock-sensevoice.gguf',
      sample_rate: 16000,
    });
    return;
  }

  if (path === '/engines' && req.method === 'GET') {
    sendJson(res, 200, {
      active: 'mock',
      engines: [
        { name: 'mock', type: 'cmd', model: 'mock.gguf', ready: true, missing: [], note: 'Mock 引擎 · 测试用' },
        { name: 'broken', type: 'cmd', model: 'missing.gguf', ready: false, missing: ['missing.gguf'], note: '缺文件' },
      ],
    });
    return;
  }

  if (path === '/listen' && req.method === 'POST') {
    const body = await readBody(req);
    asrState.lastListen = JSON.parse(body.toString('utf8') || '{}');
    sendJson(res, 200, {
      text: '今天天气不错',
      reason: 'ok',
      speech_ms: 1840,
      record_ms: 2650,
      asr_ms: 410,
      received: asrState.lastListen,
    });
    return;
  }

  if (path === '/transcribe' && req.method === 'POST') {
    const body = await readBody(req);
    asrState.lastTranscribe = {
      bytes: body.length,
      contentType: req.headers['content-type'],
      head: body.subarray(0, 4).toString('utf8'),
    };
    sendJson(res, 200, { text: `收到 ${body.length} 字节` });
    return;
  }

  if (path === '/engine' && req.method === 'POST') {
    const body = await readBody(req);
    const parsed = JSON.parse(body.toString('utf8') || '{}');
    asrState.lastEngine = parsed.name;
    sendJson(res, 200, {
      ok: true,
      active: parsed.name,
      engine: { name: parsed.name, ready: true, missing: [], note: 'Mock 切换成功' },
    });
    return;
  }

  sendJson(res, 404, { error: `mock ASR 没有这个接口：${req.method} ${path}` });
}

async function ttsHandler(req, res) {
  const path = (req.url || '/').split('?')[0];

  if (path === '/health' && req.method === 'GET') {
    sendJson(res, 200, {
      status: 'ok',
      ready: true,
      model: VOICES.model,
      device: 'cpu',
      sample_rate: 24000,
      voices: VOICES.count,
      default_voice: VOICES.default,
      load_seconds: 1.23,
      load_error: null,
      uptime_seconds: 42,
      requests: ttsState.requests,
      audio_seconds: 12.5,
    });
    return;
  }

  if (path === '/v1/voices' && req.method === 'GET') {
    ttsState.lastVoicesKey = req.headers['x-api-key'] || null;
    sendJson(res, 200, VOICES);
    return;
  }

  if (path === '/v1/tts' && req.method === 'POST') {
    const body = await readBody(req);
    const parsed = JSON.parse(body.toString('utf8') || '{}');
    ttsState.lastTts = parsed;
    ttsState.lastTtsKey = req.headers['x-api-key'] || null;
    ttsState.requests += 1;

    const format = parsed.format || 'wav';
    const sampleRate = Number(parsed.sample_rate) || 24000;
    const voice = parsed.voice || VOICES.default;
    const payload = format === 'mp3' ? Buffer.from('ID3mock-mp3-payload') : wavBuffer(0.1, sampleRate);

    res.writeHead(200, {
      'Content-Type': format === 'mp3' ? 'audio/mpeg' : 'audio/wav',
      'Content-Length': String(payload.length),
      'X-Request-Id': 'mock0001',
      'X-Audio-Duration': '0.100',
      'X-Audio-Sample-Rate': String(sampleRate),
      'X-Audio-Format': format,
      'X-Voice': voice,
      'X-Synth-Seconds': '0.05',
    });
    res.end(payload);
    return;
  }

  sendJson(res, 404, { error: { code: 'not_found', message: `mock TTS 没有这个接口：${req.method} ${path}` } });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve(port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

export async function startMockUpstreams() {
  const asrServer = http.createServer((req, res) => {
    asrHandler(req, res).catch((err) => sendJson(res, 500, { error: String(err) }));
  });
  const ttsServer = http.createServer((req, res) => {
    ttsHandler(req, res).catch((err) => sendJson(res, 500, { error: String(err) }));
  });

  const [asrPort, ttsPort] = await Promise.all([listen(asrServer), listen(ttsServer)]);

  return {
    asrBase: `http://127.0.0.1:${asrPort}`,
    ttsBase: `http://127.0.0.1:${ttsPort}`,
    asrPort,
    ttsPort,
    asrState,
    ttsState,
    async closeAsr() {
      await closeServer(asrServer);
    },
    async closeTts() {
      await closeServer(ttsServer);
    },
    async close() {
      await Promise.all([closeServer(asrServer), closeServer(ttsServer)]);
    },
  };
}
