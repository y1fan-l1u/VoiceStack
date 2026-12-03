/**
 * 浏览器端到端检查（可选开发工具）：
 *   假上游 + 真 hub + 无头 Chrome，通过 CDP 操作页面并截图。
 * 运行：node test/visual.mjs
 * 产物：docs/dashboard.png、docs/dashboard-active.png、docs/dashboard-settings.png
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockUpstreams } from './mock-upstreams.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

if (typeof WebSocket !== 'function') {
  console.error('界面测试需要 Node.js 22 或更新版本（脚本用内置 WebSocket 连接 Chrome DevTools）。');
  console.error('Hub 本身仍支持 Node.js 18+；只是这个可选的界面测试需要更新的 Node。');
  process.exit(1);
}

const ROOT = path.resolve(HERE, '..');
const DOCS = path.join(ROOT, 'docs');
const TMP = path.join(HERE, '.visual');
const PROFILE = path.join(TMP, 'chrome-profile');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function waitFor(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = new Error(`HTTP ${res.status}`);
    } catch (err) {
      last = err;
    }
    await sleep(120);
  }
  throw new Error(`等待 ${url} 超时：${last?.message || 'unknown'}`);
}

function findChrome() {
  // Windows 上自动查找 Chrome / Edge；CI 或非默认安装位置可用 CHROME_PATH 覆盖。
  const programFiles = process.env['PROGRAMFILES'] || 'C:\\Program Files';
  const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    process.env.CHROME_PATH,
    path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    localAppData && path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  return candidates.find((file) => existsSync(file)) || null;
}

class CDP {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
        return;
      }
      const handlers = this.events.get(message.method) || [];
      for (const handler of handlers) handler(message.params);
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, handler) {
    if (!this.events.has(method)) this.events.set(method, []);
    this.events.get(method).push(handler);
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

const mocks = await startMockUpstreams();
const hubPort = await freePort();
const base = `http://127.0.0.1:${hubPort}`;
const chromePath = findChrome();

await rm(TMP, { recursive: true, force: true });
await mkdir(PROFILE, { recursive: true });
await mkdir(DOCS, { recursive: true });

const hub = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    HUB_HOST: '127.0.0.1',
    HUB_PORT: String(hubPort),
    HUB_ASR_BASE: mocks.asrBase,
    HUB_TTS_BASE: mocks.ttsBase,
    HUB_CONFIG: path.join(TMP, 'config.json'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let hubLog = '';
hub.stdout.on('data', (chunk) => { hubLog += chunk.toString(); });
hub.stderr.on('data', (chunk) => { hubLog += chunk.toString(); });

let chrome = null;
let chromeLog = '';
let cdp = null;
const pageErrors = [];

async function evaluate(expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description || exceptionDetails.text || '页面脚本异常');
  }
  return result.value;
}

async function waitForExpression(expression, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await sleep(120);
  }
  throw new Error(`等待页面条件超时：${expression}`);
}

async function screenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  await writeFile(path.join(DOCS, name), Buffer.from(shot.data, 'base64'));
  console.log(`  · 截图已保存 docs/${name}`);
}

try {
  await waitFor(`${base}/api/health`);
  console.log(`Hub：${base}`);

  if (!chromePath) throw new Error('没有找到 Chrome 或 Edge，可通过 CHROME_PATH 指定');

  const cdpPort = await freePort();
  chrome = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--disable-crash-reporter',
    '--disable-breakpad',
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
    '--window-size=1440,1400',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  chrome.stdout.on('data', (chunk) => { chromeLog += chunk.toString(); });
  chrome.stderr.on('data', (chunk) => { chromeLog += chunk.toString(); });

  console.log('  启动 Chrome…');
  await waitFor(`http://127.0.0.1:${cdpPort}/json/version`, 20000);
  console.log('  Chrome 已就绪，连接 CDP…');
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  assert.ok(page?.webSocketDebuggerUrl, '没有找到可调试的页面');

  cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();

  const pageErrorsSeen = pageErrors;
  cdp.on('Runtime.exceptionThrown', (params) => {
    pageErrorsSeen.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || '未知异常');
  });
  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params.type === 'error') {
      pageErrorsSeen.push(params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
  });

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1400,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url: base }, 20000);
  console.log('  页面加载中…');
  await waitForExpression(`document.readyState === 'complete'`, 20000);
  await waitForExpression(
    `document.querySelector('#pill-asr')?.classList.contains('is-ok') &&
     document.querySelector('#pill-tts')?.classList.contains('is-ok')`,
    20000,
  );
  await sleep(500);

  const metrics = await evaluate(`(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    panels: document.querySelectorAll('.panel').length,
    voiceOptions: document.querySelectorAll('#voiceSelect option').length,
    engineOptions: document.querySelectorAll('#engineSelect option').length,
    asrModel: document.getElementById('asrModel').textContent,
    ttsModel: document.getElementById('ttsModel').textContent,
  }))()`);
  assert.equal(metrics.panels, 3, '应该有 ASR / TTS / 日志 3 个 panel');
  assert.equal(metrics.voiceOptions, 3, '应该渲染 3 个 mock 音色');
  assert.equal(metrics.engineOptions, 2, '应该渲染 2 个 mock 引擎');
  assert.ok(metrics.scrollWidth <= metrics.innerWidth + 1, `页面出现横向溢出：${metrics.scrollWidth} > ${metrics.innerWidth}`);
  assert.match(metrics.asrModel, /Mock ASR/);
  assert.match(metrics.ttsModel, /Kokoro/);

  await screenshot('dashboard.png');

  // 中英文切换：静态文案和动态状态都要跟着变
  await evaluate(`document.querySelector('#langSwitch button[data-lang="en"]').click(); true`);
  await waitForExpression(`document.documentElement.lang === 'en'`);
  const english = await evaluate(`({
    title: document.title,
    asr: document.getElementById('asrTitle').textContent,
    tts: document.getElementById('ttsTitle').textContent,
    listen: document.getElementById('listenBtnText').textContent,
    log: document.getElementById('logTitle').textContent,
    pill: document.getElementById('pill-asr-state').textContent,
    voiceHint: document.getElementById('voiceHint').textContent,
  })`);
  assert.equal(english.title, 'Voice Hub · Speech Console');
  assert.equal(english.asr, 'Speech recognition');
  assert.equal(english.tts, 'Speech synthesis');
  assert.equal(english.listen, 'Start listening');
  assert.equal(english.log, 'Activity log');
  assert.equal(english.pill, 'Ready', '状态胶囊也要跟着切换成英文');
  assert.match(english.voiceHint, /voices/);
  await sleep(300);
  await screenshot('dashboard-en.png');

  // 英文文案更长，窄屏也不能横向溢出
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await sleep(350);
  const enMobile = await evaluate(`({ w: window.innerWidth, sw: document.documentElement.scrollWidth })`);
  assert.ok(enMobile.sw <= enMobile.w + 1, `英文窄屏横向溢出：${enMobile.sw} > ${enMobile.w}`);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1400,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(350);

  await evaluate(`document.querySelector('#langSwitch button[data-lang="zh"]').click(); true`);
  await waitForExpression(`document.documentElement.lang === 'zh-CN'`);
  await sleep(350);
  const chinese = await evaluate(`({
    asr: document.getElementById('asrTitle').textContent,
    pill: document.getElementById('pill-asr-state').textContent,
    stored: JSON.parse(localStorage.getItem('voiceHub.prefs.v1') || '{}').lang,
  })`);
  assert.equal(chinese.asr, '语音识别');
  assert.equal(chinese.pill, '就绪');
  assert.equal(chinese.stored, 'zh', '语言选择应该写进偏好');

  // ASR：点一下聆听，mock 立即返回一句话
  await evaluate(`document.getElementById('listenBtn').click(); true`);
  await waitForExpression(`document.getElementById('asrResult').value.length > 0`);
  const asrText = await evaluate(`document.getElementById('asrResult').value`);
  assert.equal(asrText, '今天天气不错');

  // 识别结果 → TTS：点喇叭按钮，文字应填进右侧并直接合成
  assert.equal(await evaluate(`document.getElementById('speakAsrBtn').disabled`), false, '有识别结果时应该能朗读');
  await evaluate(`document.getElementById('speakAsrBtn').click(); true`);
  await waitForExpression(`document.getElementById('ttsText').value === '今天天气不错'`);
  await waitForExpression(`!document.getElementById('playerBlock').hidden`, 20000);
  const bridged = await evaluate(`({
    text: document.getElementById('ttsText').value,
    labels: Array.from(document.querySelectorAll('.log-label')).map((el) => el.textContent),
  })`);
  assert.equal(bridged.text, asrText, '识别结果应该原样进入 TTS 输入框');
  assert.ok(
    bridged.labels.some((label) => label.includes('朗读识别结果')),
    '日志里应该有「朗读识别结果」这条',
  );

  // 打开「识别后自动朗读」，再听一次，这次不需要点按钮
  await evaluate(`document.getElementById('autoSpeakToggle').click(); true`);
  assert.equal(await evaluate(`document.getElementById('autoSpeakToggle').checked`), true);
  await sleep(300);
  await waitForExpression(`!document.getElementById('ttsBtn').classList.contains('busy')`, 20000);
  await evaluate(`document.getElementById('listenBtn').click(); true`);
  await waitForExpression(
    `Array.from(document.querySelectorAll('.log-label')).some((el) => el.textContent.includes('自动朗读识别结果'))`,
    20000,
  );
  await sleep(300);
  await waitForExpression(`!document.getElementById('ttsBtn').classList.contains('busy')`, 20000);

  // TTS：填文字、换音色/语速/格式，再点合成
  await evaluate(`(() => {
    const text = document.getElementById('ttsText');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(text, '你好，这是 Voice Hub 的界面测试。');
    text.dispatchEvent(new Event('input', { bubbles: true }));

    const voice = document.getElementById('voiceSelect');
    voice.value = 'zm_010';
    voice.dispatchEvent(new Event('change', { bubbles: true }));

    const speed = document.getElementById('p-speed');
    speed.value = '1.2';
    speed.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector('[data-format="mp3"]').click();
    return true;
  })()`);
  await waitForExpression(`!document.getElementById('ttsBtn').disabled`);
  await evaluate(`document.getElementById('ttsBtn').click(); true`);
  // 等这次合成自己的结果（上面「朗读识别结果」已经播放过一段，不能只看 playerBlock 是否可见）
  await waitForExpression(
    `!document.getElementById('playerBlock').hidden &&
     document.getElementById('downloadLink').href.startsWith('blob:') &&
     /^tts-zm_010-.*\.mp3$/.test(document.getElementById('downloadLink').download)`,
    20000,
  );

  const active = await evaluate(`(() => ({
    ttsMeta: document.getElementById('ttsMeta').textContent,
    charCount: document.getElementById('charCount').textContent,
    logCount: document.querySelectorAll('.log-entry').length,
    downloadName: document.getElementById('downloadLink').download,
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  }))()`);
  assert.match(active.ttsMeta, /zm_010/);
  assert.match(active.ttsMeta, /MP3/);
  assert.ok(active.logCount >= 2, '日志应该记录 ASR 与 TTS 两条请求');
  assert.match(active.downloadName, /^tts-zm_010-.*\.mp3$/);
  assert.equal(active.overflow, false);

  await sleep(400);
  await screenshot('dashboard-active.png');

  // 设置弹窗
  await evaluate(`document.getElementById('settingsBtn').click(); true`);
  await waitForExpression(`document.getElementById('settingsDialog').open`);
  await sleep(300);
  const settings = await evaluate(`(() => ({
    asrBase: document.getElementById('asrBaseInput').value,
    ttsBase: document.getElementById('ttsBaseInput').value,
    asrHint: document.getElementById('asrBaseHint').textContent,
    asrDisabled: document.getElementById('asrBaseInput').disabled,
  }))()`);
  assert.equal(settings.asrBase, mocks.asrBase);
  assert.equal(settings.asrDisabled, true);
  assert.match(settings.asrHint, /HUB_ASR_BASE/);
  // 改超时并保存，验证设置弹窗的保存 / 测试流程
  await evaluate(`(() => {
    const timeout = document.getElementById('timeoutInput');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(timeout, '180');
    timeout.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('saveSettingsBtn').click();
    return true;
  })()`);
  await waitForExpression(`document.querySelectorAll('#testResults .test-row').length === 2`, 20000);
  const testRows = await evaluate(`Array.from(document.querySelectorAll('#testResults .test-row')).map((row) => ({ cls: row.className, text: row.textContent }))`);
  assert.equal(testRows.length, 2);
  assert.ok(testRows.every((row) => row.cls.includes('is-ok')), '两个服务都应该测试通过');
  assert.match(testRows[0].text, /ASR 已连接/);
  assert.match(testRows[1].text, /TTS 已连接/);
  await sleep(350);
  await screenshot('dashboard-settings.png');
  await evaluate(`document.getElementById('settingsDialog').close(); true`);

  // 窄屏布局检查
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await cdp.send('Page.reload', { ignoreCache: true });
  await waitForExpression(`document.readyState === 'complete'`, 20000);
  await waitForExpression(`document.querySelector('#pill-asr')?.classList.contains('is-ok')`, 20000);
  await sleep(500);
  const mobile = await evaluate(`(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    gridColumns: getComputedStyle(document.querySelector('.grid')).gridTemplateColumns,
    paramsColumns: getComputedStyle(document.querySelector('.params')).gridTemplateColumns,
  }))()`);
  assert.ok(mobile.scrollWidth <= mobile.innerWidth + 1, `窄屏横向溢出：${mobile.scrollWidth} > ${mobile.innerWidth}`);
  assert.equal(mobile.gridColumns.split(' ').length, 1, '窄屏应该单列布局');
  await screenshot('dashboard-mobile.png');

  const errors = pageErrors.filter((line) => !/favicon|AudioContext|play\(\) failed/i.test(line));
  if (errors.length) throw new Error(`页面出现 ${errors.length} 个错误：\n${errors.join('\n')}`);

  console.log('\n浏览器检查通过：');
  console.log(`  · ASR 结果：${asrText}`);
  console.log(`  · TTS meta：${active.ttsMeta}`);
  console.log(`  · 日志条数：${active.logCount}`);
  console.log('  · 无横向溢出、无页面脚本错误');
} catch (err) {
  console.error(`\n浏览器检查失败：${err.message}`);
  if (pageErrors.length) console.error(`\n页面错误：\n${pageErrors.join('\n')}`);
  if (hubLog) console.error('\nHub 日志：\n' + hubLog);
  if (chromeLog) console.error('\nChrome 日志（尾部）：\n' + chromeLog.slice(-3000));
  process.exitCode = 1;
} finally {
  cdp?.close();
  chrome?.kill('SIGTERM');
  hub.kill('SIGTERM');
  await sleep(400);
  if (chrome && chrome.exitCode === null) chrome.kill('SIGKILL');
  if (hub.exitCode === null) hub.kill('SIGKILL');
  await Promise.race([mocks.close(), sleep(3000)]);

  // Windows 上 Chrome 退出后可能短暂占用 profile 目录，多试几次；清不掉也不影响结果。
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(TMP, { recursive: true, force: true });
      break;
    } catch {
      await sleep(400);
    }
  }
}
