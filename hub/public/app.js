'use strict';

/* ============================================================
   Voice Hub front-end
   所有请求都发到同源的 /api/*，由 server.mjs 转发给两个上游服务。
   ============================================================ */

const ASR_PARAMS = {
  max_seconds: { min: 3, max: 60, step: 1, default: 15, unitKey: 'unit.sec' },
  silence_ms: { min: 200, max: 3000, step: 50, default: 800, unitKey: 'unit.ms' },
  min_speech_ms: { min: 50, max: 1000, step: 50, default: 200, unitKey: 'unit.ms' },
  start_timeout: { min: 1, max: 30, step: 1, default: 8, unitKey: 'unit.sec' },
};

const TTS_TEXT_LIMIT = 2000;
const PREFS_KEY = 'voiceHub.prefs.v1';

const $ = (id) => document.getElementById(id);

const I18n = window.I18n;
const t = I18n.t;

const ui = {
  pillAsr: $('pill-asr'),
  pillTts: $('pill-tts'),
  refreshBtn: $('refreshBtn'),
  settingsBtn: $('settingsBtn'),
  langSwitch: $('langSwitch'),

  asrModel: $('asrModel'),
  engineSelect: $('engineSelect'),
  engineHint: $('engineHint'),
  switchEngineBtn: $('switchEngineBtn'),
  resetAsrParams: $('resetAsrParams'),
  listenBtn: $('listenBtn'),
  listenBtnText: $('listenBtnText'),
  listeningHud: $('listeningHud'),
  listenTimer: $('listenTimer'),
  cancelListenBtn: $('cancelListenBtn'),
  listenHint: $('listenHint'),
  asrResult: $('asrResult'),
  asrMeta: $('asrMeta'),
  copyAsrBtn: $('copyAsrBtn'),
  clearAsrBtn: $('clearAsrBtn'),
  speakAsrBtn: $('speakAsrBtn'),
  autoSpeakToggle: $('autoSpeakToggle'),
  autoSpeakHint: $('autoSpeakHint'),
  fileDrop: $('fileDrop'),
  audioFile: $('audioFile'),
  fileName: $('fileName'),
  pickFileBtn: $('pickFileBtn'),
  transcribeBtn: $('transcribeBtn'),

  ttsModel: $('ttsModel'),
  ttsPanel: $('ttsPanel'),
  ttsText: $('ttsText'),
  charCount: $('charCount'),
  voiceSelect: $('voiceSelect'),
  voiceHint: $('voiceHint'),
  randomVoiceBtn: $('randomVoiceBtn'),
  speedInput: $('p-speed'),
  speedOutput: $('o-speed'),
  speedPresets: $('speedPresets'),
  formatGroup: $('formatGroup'),
  sampleRateSelect: $('sampleRateSelect'),
  ttsBtn: $('ttsBtn'),
  ttsBtnText: $('ttsBtnText'),
  playerBlock: $('playerBlock'),
  player: $('player'),
  ttsMeta: $('ttsMeta'),
  downloadLink: $('downloadLink'),

  logList: $('logList'),
  copyLogBtn: $('copyLogBtn'),
  clearLogBtn: $('clearLogBtn'),

  settingsDialog: $('settingsDialog'),
  settingsForm: $('settingsForm'),
  closeSettingsBtn: $('closeSettingsBtn'),
  cancelSettingsBtn: $('cancelSettingsBtn'),
  saveSettingsBtn: $('saveSettingsBtn'),
  resetSettingsBtn: $('resetSettingsBtn'),
  asrBaseInput: $('asrBaseInput'),
  ttsBaseInput: $('ttsBaseInput'),
  asrBaseHint: $('asrBaseHint'),
  ttsBaseHint: $('ttsBaseHint'),
  ttsKeyInput: $('ttsKeyInput'),
  ttsKeyHint: $('ttsKeyHint'),
  toggleKeyBtn: $('toggleKeyBtn'),
  clearKeyBtn: $('clearKeyBtn'),
  timeoutInput: $('timeoutInput'),
  testResults: $('testResults'),
  settingsError: $('settingsError'),
  configPath: $('configPath'),

  toast: $('toast'),
};

const asrRanges = {};
const asrOutputs = {};
for (const key of Object.keys(ASR_PARAMS)) {
  asrRanges[key] = $('p-' + key);
  asrOutputs[key] = $('o-' + key);
}

const state = {
  status: null,
  config: null,
  configDetail: null,
  engines: [],
  activeEngine: null,
  voices: [],
  selectedFile: null,
  listening: false,
  transcribing: false,
  ttsBusy: false,
  refreshing: false,
  asrAbort: null,
  listenStartedAt: 0,
  listenTimerId: null,
  audioUrl: null,
  logs: [],
  prefs: loadPrefs(),
  clearKey: false,
  keyLocked: false,
  settingsBusy: false,
  toastTimer: null,
  saveTimer: null,
  bridgeTimer: null,
  lastAsrMeta: null,
  lastTtsMeta: null,
  voicesMeta: null,
};

class ApiError extends Error {
  constructor(message, { status = 0, code = '', payload = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

/* ------------------------------------------------------------ preferences */

function loadPrefs() {
  const base = {
    asr: Object.fromEntries(Object.entries(ASR_PARAMS).map(([k, v]) => [k, v.default])),
    voice: 'zf_001',
    speed: 1,
    format: 'wav',
    sampleRate: 24000,
    autoSpeak: false,
    lang: 'zh',
  };
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return base;
    const out = { ...base, asr: { ...base.asr } };
    for (const [key, def] of Object.entries(ASR_PARAMS)) {
      const value = Number(raw.asr?.[key]);
      if (Number.isFinite(value)) out.asr[key] = Math.min(def.max, Math.max(def.min, value));
    }
    if (typeof raw.voice === 'string' && raw.voice) out.voice = raw.voice;
    const speed = Number(raw.speed);
    if (Number.isFinite(speed)) out.speed = Math.min(2, Math.max(0.5, speed));
    if (raw.format === 'wav' || raw.format === 'mp3') out.format = raw.format;
    const sampleRate = Number(raw.sampleRate);
    if ([8000, 16000, 22050, 24000, 44100, 48000].includes(sampleRate)) out.sampleRate = sampleRate;
    if (typeof raw.autoSpeak === 'boolean') out.autoSpeak = raw.autoSpeak;
    if (raw.lang === 'zh' || raw.lang === 'en') out.lang = raw.lang;
    return out;
  } catch {
    return base;
  }
}

function savePrefsSoon() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
    } catch {
      /* 隐私模式下写不了，忽略 */
    }
  }, 220);
}

/* --------------------------------------------------------------- utilities */

function fmtMs(ms) {
  if (!Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function hhmmss(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const KNOWN_REASONS = ['ok', 'no_speech', 'max_seconds', 'too_short'];

function reasonText(reason) {
  if (!reason) return t('reason.done');
  if (KNOWN_REASONS.includes(reason)) return t(`reason.${reason}`);
  return String(reason);
}

function mimeFromName(name) {
  const ext = String(name).split('.').pop().toLowerCase();
  return {
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    flac: 'audio/flac',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    webm: 'audio/webm',
  }[ext] || 'application/octet-stream';
}

function isAbortError(err) {
  return err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
}

function toast(message, kind = '') {
  ui.toast.textContent = message;
  ui.toast.className = `toast show${kind ? ` is-${kind}` : ''}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    ui.toast.className = 'toast';
  }, kind === 'error' ? 5200 : 3200);
}

async function copyText(text, okMessage = t('toast.copied')) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast(okMessage, 'ok');
    return;
  } catch {
    /* 非安全上下文（例如局域网 http）会失败，走兜底 */
  }
  const helper = document.createElement('textarea');
  helper.className = 'copy-helper';
  helper.value = text;
  helper.setAttribute('readonly', '');
  document.body.append(helper);
  helper.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  helper.remove();
  toast(ok ? okMessage : t('toast.copyFailed'), ok ? 'ok' : 'error');
}

/* ------------------------------------------------------------- http layer */

async function request(path, opts = {}) {
  const {
    method = 'GET',
    json,
    body,
    headers = {},
    signal,
    timeoutMs = 180000,
  } = opts;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onOuterAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) onOuterAbort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  const started = performance.now();
  try {
    const res = await fetch(path, {
      method,
      headers: json !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: json !== undefined ? JSON.stringify(json) : body,
      signal: controller.signal,
    });
    return { res, ms: performance.now() - started };
  } catch (err) {
    if (signal?.aborted) throw err;
    if (timedOut) {
      throw new ApiError(t('error.timeout', { seconds: Math.round(timeoutMs / 1000) }), { code: 'timeout' });
    }
    if (err?.name === 'AbortError') throw err;
    throw new ApiError(
      err?.message === 'Failed to fetch'
        ? t('error.hubDown')
        : (err?.message || t('error.network')),
      { code: 'network' },
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

async function jsonRequest(path, opts = {}) {
  const { res, ms } = await request(path, opts);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* 下面统一报错 */
  }
  if (!res.ok) {
    throw new ApiError(data?.error?.message || t('error.http', { status: res.status }), {
      status: res.status,
      code: data?.error?.code || '',
      payload: data,
    });
  }
  if (data === null) {
    throw new ApiError(t('error.notJson'), { status: res.status });
  }
  return { data, ms, res };
}

/* ---------------------------------------------------------------- status */

function setPill(pill, tone, label, title) {
  pill.classList.remove('is-ok', 'is-warn', 'is-error', 'is-off');
  pill.classList.add(`is-${tone}`);
  pill.querySelector('.pill-state').textContent = label;
  pill.title = title;
  const name = pill.querySelector('.pill-label').textContent.trim();
  pill.setAttribute('aria-label', t('pill.aria', { name, state: label, detail: title }));
}

function renderPills() {
  const asr = state.status?.asr;
  const tts = state.status?.tts;

  if (!asr) {
    setPill(ui.pillAsr, 'off', t('common.unknown'), t('status.noData'));
  } else if (!asr.online) {
    setPill(ui.pillAsr, 'error', t('status.offline'), asr.error || t('status.connectFailed'));
  } else {
    const h = asr.health || {};
    const detail = t('status.asrDetail', {
      base: asr.base,
      latency: asr.latencyMs,
      engine: h.engine || t('common.none'),
      model: h.model || t('common.none'),
    });
    setPill(ui.pillAsr, asr.ready ? 'ok' : 'warn', asr.ready ? t('status.ready') : t('status.warn'), detail);
  }

  if (!tts) {
    setPill(ui.pillTts, 'off', t('common.unknown'), t('status.noData'));
  } else if (!tts.online) {
    setPill(ui.pillTts, 'error', t('status.offline'), tts.error || t('status.connectFailed'));
  } else {
    const h = tts.health || {};
    const detail = t('status.ttsDetail', {
      base: tts.base,
      latency: tts.latencyMs,
      model: h.model || t('common.none'),
      device: h.device || t('common.none'),
    });
    if (tts.ready) setPill(ui.pillTts, 'ok', t('status.ready'), detail);
    else if (tts.loading) setPill(ui.pillTts, 'warn', t('status.loading'), t('status.ttsLoading', { seconds: h.uptime_seconds ?? 0 }));
    else setPill(ui.pillTts, 'error', t('status.error'), h.load_error || detail);
  }
}

function applyStatus(data) {
  state.status = data;
  state.config = data.config || state.config;
  renderPills();

  const asr = data.asr || {};
  if (asr.online) {
    if (asr.engines) fillEngines(asr.engines);
    else if (asr.enginesError) {
      ui.engineHint.textContent = t('asr.engineListFailed');
      ui.engineHint.title = asr.enginesError;
    }
    const h = asr.health || {};
    ui.asrModel.textContent = `${h.engine || 'ASR'}${h.model ? ' · ' + h.model : ''}`;
    ui.asrModel.title = t('status.asrModelTitle', { base: asr.base, latency: asr.latencyMs, rate: h.sample_rate || '?' });
  } else {
    ui.asrModel.textContent = t('common.disconnected');
    ui.asrModel.title = asr.error || '';
    ui.engineHint.textContent = t('asr.engineNoService');
    ui.engineHint.title = asr.error || '';
  }

  const tts = data.tts || {};
  if (tts.online) {
    if (tts.voices) fillVoices(tts.voices);
    else if (tts.voicesError) {
      ui.voiceHint.textContent = t('tts.voiceListFailed');
      ui.voiceHint.title = tts.voicesError;
    }
    const h = tts.health || {};
    const shortModel = String(h.model || 'Kokoro').split('/').pop();
    if (tts.ready) {
      ui.ttsModel.textContent = `${shortModel} · ${h.device || 'cpu'}`;
      ui.ttsModel.title = t('status.ttsModelTitle', {
        base: tts.base,
        latency: tts.latencyMs,
        voices: h.voices ?? '?',
        rate: h.sample_rate || '?',
      });
    } else if (tts.loading) {
      ui.ttsModel.textContent = t('status.ttsLoadingShort');
      ui.ttsModel.title = t('status.ttsLoadingTitle', { seconds: h.uptime_seconds ?? 0 });
    } else {
      ui.ttsModel.textContent = t('status.loadFailed');
      ui.ttsModel.title = h.load_error || t('tts.notReady');
    }
  } else {
    ui.ttsModel.textContent = t('common.disconnected');
    ui.ttsModel.title = tts.error || '';
    ui.voiceHint.textContent = t('tts.notConnected');
    ui.voiceHint.title = tts.error || '';
  }

  updateAvailability();
}

function applyHubOffline(message) {
  state.status = {
    asr: { online: false, error: message, base: state.status?.asr?.base || '' },
    tts: { online: false, error: message, base: state.status?.tts?.base || '' },
    config: state.config,
  };
  renderPills();
  ui.asrModel.textContent = t('common.disconnected');
  ui.ttsModel.textContent = t('common.disconnected');
  ui.asrModel.title = message;
  ui.ttsModel.title = message;
  ui.engineHint.textContent = t('hub.requestFailed');
  ui.voiceHint.textContent = t('hub.requestFailed');
  updateAvailability();
}

async function refreshStatus({ manual = false } = {}) {
  if (state.refreshing) return;
  state.refreshing = true;
  if (manual) ui.refreshBtn.classList.add('spinning');
  const started = performance.now();
  try {
    const { data } = await jsonRequest('/api/status?force=1', { timeoutMs: 20000 });
    applyStatus(data);
    if (manual) toast(t('toast.refreshed'), 'ok');
  } catch (err) {
    applyHubOffline(err.message);
    if (manual) {
      toast(err.message, 'error');
      logEvent({
        tag: 'HUB', labelKey: 'log.refresh', ok: false, status: err.status || 0,
        ms: performance.now() - started, detail: err.message,
      });
    }
  } finally {
    state.refreshing = false;
    ui.refreshBtn.classList.remove('spinning');
    updateAvailability();
  }
}

/* --------------------------------------------------------------- engines */

function fillEngines(data) {
  const list = Array.isArray(data?.engines) ? data.engines : [];
  const active = data?.active || state.activeEngine;
  const previous = ui.engineSelect.value;
  state.engines = list;
  state.activeEngine = active || null;

  ui.engineSelect.textContent = '';
  if (!list.length) {
    const option = document.createElement('option');
    option.textContent = t('asr.noEngines');
    option.disabled = true;
    ui.engineSelect.append(option);
  } else {
    for (const spec of list) {
      const option = document.createElement('option');
      option.value = spec.name;
      option.textContent = `${spec.name}${spec.name === active ? ` · ${t('asr.engineActive')}` : ''}${spec.ready ? '' : ` · ${t('asr.engineUnavailable')}`}`;
      option.disabled = !spec.ready && spec.name !== active;
      option.title = spec.note || spec.model || '';
      ui.engineSelect.append(option);
    }
    const usable = (name) => list.some((e) => e.name === name && (e.ready || e.name === active));
    const wanted = usable(previous) ? previous : (usable(active) ? active : list.find((e) => e.ready)?.name || list[0].name);
    ui.engineSelect.value = wanted;
  }

  ui.engineSelect.disabled = !state.status?.asr?.online || !list.length;
  updateEngineHint();
}

function selectedEngine() {
  return state.engines.find((e) => e.name === ui.engineSelect.value) || null;
}

function updateEngineHint() {
  const spec = selectedEngine();
  if (!spec) {
    ui.engineHint.textContent = t('common.none');
    ui.engineHint.title = '';
    return;
  }
  const parts = [];
  if (spec.name === state.activeEngine) parts.push(t('asr.engineActive'));
  if (!spec.ready) {
    const missing = Array.isArray(spec.missing) && spec.missing.length
      ? t('asr.engineMissing', { files: spec.missing.join('、') })
      : '';
    parts.push(`${t('asr.engineUnavailable')}${missing}`);
  }
  if (spec.note) parts.push(spec.note);
  ui.engineHint.textContent = parts.join(' · ') || t('common.none');
  ui.engineHint.title = [spec.model, spec.note].filter(Boolean).join(' · ');
}

async function switchEngine() {
  const name = ui.engineSelect.value;
  const spec = selectedEngine();
  if (!name || !spec) return;
  if (!spec.ready && name !== state.activeEngine) {
    toast(t('toast.engineMissing'), 'warn');
    return;
  }
  ui.switchEngineBtn.disabled = true;
  const started = performance.now();
  try {
    const { data, ms } = await jsonRequest('/api/asr/engine', {
      method: 'POST',
      json: { name },
      timeoutMs: 30000,
    });
    state.activeEngine = data.active || name;
    fillEngines({ active: state.activeEngine, engines: state.engines });
    ui.engineSelect.value = state.activeEngine;
    updateEngineHint();
    logEvent({ tag: 'ASR', labelKey: 'log.engine', labelVars: { name }, ok: true, status: 200, ms, detail: data });
    toast(t('toast.engineSwitched', { name }), 'ok');
    refreshStatus({ manual: false });
  } catch (err) {
    toast(err.message, 'error');
    logEvent({
      tag: 'ASR', labelKey: 'log.engine', labelVars: { name }, ok: false,
      status: err.status || 0, ms: performance.now() - started, detail: err.message,
    });
  } finally {
    updateAvailability();
  }
}

/* ---------------------------------------------------------------- voices */

const VOICE_GROUP_KEYS = ['tts.group.zhFemale', 'tts.group.zhMale', 'tts.group.enFemale', 'tts.group.enMale'];

function voiceGroupKey(voice) {
  if (voice.lang === 'en') return voice.gender === 'female' ? 'tts.group.enFemale' : 'tts.group.enMale';
  return voice.gender === 'female' ? 'tts.group.zhFemale' : 'tts.group.zhMale';
}

function fillVoices(data) {
  const voices = Array.isArray(data?.voices) ? data.voices : [];
  if (!voices.length) return;
  state.voices = voices;

  const previous = ui.voiceSelect.value;
  const ids = new Set(voices.map((v) => v.id));
  const groups = new Map();
  for (const voice of voices) {
    const group = voiceGroupKey(voice);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(voice);
  }

  ui.voiceSelect.textContent = '';
  for (const group of VOICE_GROUP_KEYS) {
    const list = groups.get(group);
    if (!list) continue;
    const optgroup = document.createElement('optgroup');
    optgroup.label = `${t(group)} · ${list.length}`;
    for (const voice of list) {
      const option = document.createElement('option');
      option.value = voice.id;
      option.textContent = voice.id;
      optgroup.append(option);
    }
    ui.voiceSelect.append(optgroup);
  }

  let pick = previous;
  if (!ids.has(pick)) pick = ids.has(state.prefs.voice) ? state.prefs.voice : '';
  if (!pick && data.default && ids.has(data.default)) pick = data.default;
  if (!pick) pick = voices[0].id;
  ui.voiceSelect.value = pick;
  if (state.prefs.voice !== pick) {
    state.prefs.voice = pick;
    savePrefsSoon();
  }

  const count = Number.isFinite(data.count) ? data.count : voices.length;
  ui.voiceHint.textContent = t('tts.voiceHint', { count, voice: data.default || t('common.none') });
  ui.voiceHint.title = data.model
    ? t('tts.voiceHintTitle', { model: data.model, rate: data.sample_rate || '?' })
    : '';
}

/* ----------------------------------------------------------- availability */

function updateAvailability() {
  const asrOnline = Boolean(state.status?.asr?.online);
  const ttsOnline = Boolean(state.status?.tts?.online);
  const ttsReady = Boolean(state.status?.tts?.ready);

  ui.listenBtn.disabled = !asrOnline || state.listening;
  ui.cancelListenBtn.disabled = !state.listening;
  ui.listenBtn.title = asrOnline ? '' : t('asr.engineNoService');

  const spec = selectedEngine();
  ui.switchEngineBtn.disabled =
    !asrOnline || state.listening || !ui.engineSelect.value ||
    ui.engineSelect.value === state.activeEngine ||
    !spec || (!spec.ready && ui.engineSelect.value !== state.activeEngine);

  ui.transcribeBtn.disabled = !asrOnline || state.transcribing || !state.selectedFile;
  ui.transcribeBtn.textContent = state.transcribing ? t('asr.transcribing') : t('asr.transcribe');

  ui.engineSelect.disabled = !asrOnline || state.engines.length === 0;

  ui.voiceSelect.disabled = !ttsOnline || state.voices.length === 0;
  ui.randomVoiceBtn.disabled = ui.voiceSelect.disabled;

  const textLen = ui.ttsText.value.trim().length;
  ui.ttsBtn.disabled = !ttsOnline || !ttsReady || state.ttsBusy || textLen === 0;
  ui.ttsBtn.title = !ttsOnline
    ? t('toast.ttsNotConnected')
    : (!ttsReady ? t('toast.ttsModelLoading') : '');

  const asrTextLen = ui.asrResult.value.trim().length;
  ui.speakAsrBtn.disabled = asrTextLen === 0 || state.ttsBusy;
  ui.speakAsrBtn.title = asrTextLen === 0
    ? t('asr.speakNoResult')
    : (ttsOnline ? t('asr.speakTitle') : t('asr.speakOfflineTitle'));
  ui.autoSpeakHint.textContent = ttsOnline ? t('asr.autoSpeakHint') : t('asr.autoSpeakHintOffline');
}

/* ---------------------------------------------------------------- listen */

function syncListenLabels() {
  ui.listenBtnText.textContent = state.listening ? t('asr.listening') : t('asr.listen');
  ui.listenHint.textContent = state.listening ? t('asr.listenHintActive') : t('asr.listenHint');
}

function setListeningUi(active) {
  state.listening = active;
  ui.listeningHud.hidden = !active;
  ui.listenBtn.classList.toggle('busy', active);
  syncListenLabels();

  clearInterval(state.listenTimerId);
  state.listenTimerId = null;
  if (active) {
    state.listenStartedAt = performance.now();
    ui.listenTimer.textContent = t('asr.timer', { seconds: '0.0' });
    state.listenTimerId = setInterval(() => {
      const seconds = (performance.now() - state.listenStartedAt) / 1000;
      ui.listenTimer.textContent = t('asr.timer', { seconds: seconds.toFixed(1) });
    }, 100);
  }
  updateAvailability();
}

function renderMeta(container, chips) {
  container.textContent = '';
  for (const chip of chips) {
    const value = chip.valueKey ? t(chip.valueKey, chip.valueVars) : chip.value;
    if (value === undefined || value === null || value === '') continue;
    const span = document.createElement('span');
    span.className = `meta-chip${chip.tone ? ` is-${chip.tone}` : ''}`;
    const label = chip.labelKey ? t(chip.labelKey, chip.labelVars) : chip.label;
    if (label) {
      const bold = document.createElement('b');
      bold.textContent = label;
      span.append(bold);
    }
    span.append(document.createTextNode(String(value)));
    container.append(span);
  }
}

function showAsrResult(data, extraChips = []) {
  const text = typeof data?.text === 'string' ? data.text : '';
  ui.asrResult.value = text;
  ui.asrResult.placeholder = text ? '' : t('asr.placeholderEmpty');
  ui.copyAsrBtn.disabled = !text;
  ui.speakAsrBtn.disabled = !text;

  const chips = [];
  if (data?.reason) {
    const known = KNOWN_REASONS.includes(data.reason);
    chips.push({
      labelKey: 'meta.result',
      ...(known ? { valueKey: `reason.${data.reason}` } : { value: String(data.reason) }),
      tone: data.reason === 'ok' ? 'ok' : 'warn',
    });
  }
  if (Number.isFinite(data?.speech_ms)) {
    chips.push({ labelKey: 'meta.speech', value: `${(data.speech_ms / 1000).toFixed(2)} s` });
  }
  if (Number.isFinite(data?.record_ms)) {
    chips.push({ labelKey: 'meta.record', value: `${(data.record_ms / 1000).toFixed(2)} s` });
  }
  if (Number.isFinite(data?.asr_ms)) {
    chips.push({ labelKey: 'meta.asr', value: `${data.asr_ms} ms` });
  }
  chips.push(...extraChips);
  state.lastAsrMeta = chips;
  renderMeta(ui.asrMeta, chips);
}

function clearAsrResult() {
  ui.asrResult.value = '';
  ui.asrResult.placeholder = t('asr.placeholder');
  ui.asrMeta.textContent = '';
  ui.copyAsrBtn.disabled = true;
  ui.speakAsrBtn.disabled = true;
  state.lastAsrMeta = null;
}

async function startListening() {
  if (state.listening || !state.status?.asr?.online) return;

  const controller = new AbortController();
  state.asrAbort = controller;
  setListeningUi(true);
  const started = performance.now();
  const params = state.prefs.asr;
  const clientTimeout = Math.max(90000, (params.max_seconds + params.start_timeout + 60) * 1000);

  try {
    const { data, ms } = await jsonRequest('/api/asr/listen', {
      method: 'POST',
      json: {
        max_seconds: params.max_seconds,
        silence_ms: params.silence_ms,
        min_speech_ms: params.min_speech_ms,
        start_timeout: params.start_timeout,
      },
      signal: controller.signal,
      timeoutMs: clientTimeout,
    });
    showAsrResult(data, [{ labelKey: 'meta.roundTrip', value: fmtMs(ms) }]);
    logEvent({ tag: 'ASR', labelKey: 'log.listen', ok: true, status: 200, ms, detail: data });
    autoSpeakAsrResult(data.text);
    if (data.text) toast(t('toast.listenDone'), 'ok');
    else toast(reasonText(data.reason), 'warn');
  } catch (err) {
    if (isAbortError(err)) {
      toast(t('toast.listenCancelled'), 'warn');
      logEvent({
        tag: 'ASR', labelKey: 'log.listenCancelled', ok: false, status: 0,
        ms: performance.now() - started, detail: t('log.cancelledByUser'),
      });
    } else {
      ui.asrResult.value = '';
      ui.asrResult.placeholder = err.message;
      ui.asrMeta.textContent = '';
      ui.copyAsrBtn.disabled = true;
      ui.speakAsrBtn.disabled = true;
      toast(err.message, 'error');
      logEvent({
        tag: 'ASR', labelKey: 'log.listen', ok: false, status: err.status || 0,
        ms: performance.now() - started, detail: err.message,
      });
    }
  } finally {
    state.asrAbort = null;
    setListeningUi(false);
  }
}

function cancelListening() {
  if (state.asrAbort) state.asrAbort.abort();
}

/* ------------------------------------------------------------ transcribe */

function setFile(file) {
  if (!file) return;
  state.selectedFile = file;
  ui.fileName.textContent = `${file.name} · ${fmtBytes(file.size)}`;
  ui.fileName.title = `${file.name} (${file.type || mimeFromName(file.name)})`;
  const ext = String(file.name).split('.').pop().toLowerCase();
  if (!['wav', 'mp3', 'flac'].includes(ext)) {
    toast(t('toast.fileExtWarn'), 'warn');
  }
  updateAvailability();
}

async function transcribeFile() {
  const file = state.selectedFile;
  if (!file || state.transcribing) return;
  if (file.size > 100 * 1024 * 1024) {
    toast(t('toast.fileTooBig'), 'error');
    return;
  }

  state.transcribing = true;
  updateAvailability();
  const started = performance.now();

  try {
    const { res, ms } = await request('/api/asr/transcribe', {
      method: 'POST',
      body: file,
      headers: { 'Content-Type': file.type || mimeFromName(file.name) },
      timeoutMs: 330000,
    });
    const raw = await res.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw new ApiError(data?.error?.message || t('asr.transcribeFailed', { status: res.status }), {
        status: res.status,
        code: data?.error?.code || '',
        payload: data,
      });
    }

    showAsrResult({ text: data?.text ?? '' }, [
      { labelKey: 'meta.file', value: file.name },
      { labelKey: 'meta.size', value: fmtBytes(file.size) },
      { labelKey: 'meta.roundTrip', value: fmtMs(ms) },
    ]);
    logEvent({
      tag: 'ASR', labelKey: 'log.transcribe', labelVars: { name: file.name }, ok: true, status: 200, ms,
      detail: { bytes: file.size, text: data?.text ?? '' },
    });
    autoSpeakAsrResult(data?.text);
    toast(data?.text ? t('toast.transcribeDone') : t('toast.transcribeEmpty'), data?.text ? 'ok' : 'warn');
  } catch (err) {
    ui.asrResult.value = '';
    ui.asrResult.placeholder = err.message;
    ui.asrMeta.textContent = '';
    ui.copyAsrBtn.disabled = true;
    ui.speakAsrBtn.disabled = true;
    toast(err.message, 'error');
    logEvent({
      tag: 'ASR', labelKey: 'log.transcribe', labelVars: { name: file.name }, ok: false, status: err.status || 0,
      ms: performance.now() - started, detail: err.message,
    });
  } finally {
    state.transcribing = false;
    updateAvailability();
  }
}

/* ------------------------------------------------------------------- tts */

function updateCharCount() {
  const length = ui.ttsText.value.length;
  ui.charCount.textContent = `${length} / ${TTS_TEXT_LIMIT}`;
  ui.charCount.classList.toggle('warn', length > TTS_TEXT_LIMIT * 0.9);
}

function updateSpeedUi() {
  const speed = Number(ui.speedInput.value);
  ui.speedOutput.textContent = `${speed.toFixed(2)}×`;
  syncRange(ui.speedInput);
  for (const button of ui.speedPresets.querySelectorAll('button')) {
    button.classList.toggle('active', Number(button.dataset.speed) === speed);
  }
}

function setFormat(format, persist = true) {
  state.prefs.format = format;
  for (const button of ui.formatGroup.querySelectorAll('button')) {
    const active = button.dataset.format === format;
    button.classList.toggle('active', active);
    button.setAttribute('aria-checked', String(active));
  }
  if (persist) savePrefsSoon();
}

function pickRandomVoice() {
  if (!state.voices.length) return;
  const current = ui.voiceSelect.value;
  const pool = state.voices.filter((v) => v.id !== current);
  const voice = (pool.length ? pool : state.voices)[Math.floor(Math.random() * (pool.length || state.voices.length))];
  ui.voiceSelect.value = voice.id;
  state.prefs.voice = voice.id;
  savePrefsSoon();
}

function showPlayer(blob, res, requestBody, roundTripMs) {
  if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
  state.audioUrl = URL.createObjectURL(blob);
  ui.playerBlock.hidden = false;
  ui.player.src = state.audioUrl;
  ui.player.load();
  ui.player.play().catch(() => {
    /* 浏览器可能拦截自动播放，用户点播放器即可 */
  });

  const format = (res.headers.get('x-audio-format') || requestBody.format || 'wav').toLowerCase();
  const voice = res.headers.get('x-voice') || requestBody.voice || '—';
  const duration = Number(res.headers.get('x-audio-duration'));
  const synth = Number(res.headers.get('x-synth-seconds'));
  const sampleRate = Number(res.headers.get('x-audio-sample-rate'));

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  ui.downloadLink.href = state.audioUrl;
  ui.downloadLink.download = `tts-${voice}-${stamp}.${format}`;

  const chips = [];
  if (Number.isFinite(duration)) chips.push({ labelKey: 'meta.duration', value: `${duration.toFixed(2)} s` });
  if (Number.isFinite(synth)) chips.push({ labelKey: 'meta.synth', value: `${synth.toFixed(2)} s` });
  chips.push({ labelKey: 'meta.voice', value: voice });
  chips.push({ labelKey: 'meta.format', value: format.toUpperCase() });
  if (Number.isFinite(sampleRate)) {
    chips.push({ labelKey: 'meta.rate', value: `${(sampleRate / 1000).toFixed(sampleRate % 1000 ? 1 : 0)} kHz` });
  }
  if (Number.isFinite(roundTripMs)) chips.push({ labelKey: 'meta.roundTrip', value: fmtMs(roundTripMs) });
  state.lastTtsMeta = chips;
  renderMeta(ui.ttsMeta, chips);
}

async function synthesize() {
  const text = ui.ttsText.value.trim();
  if (!text || state.ttsBusy) return false;
  if (!state.status?.tts?.online) {
    toast(t('toast.ttsNotConnected'), 'error');
    return false;
  }

  const requestBody = {
    text,
    voice: ui.voiceSelect.value || undefined,
    speed: Number(ui.speedInput.value),
    format: state.prefs.format,
    sample_rate: Number(ui.sampleRateSelect.value) || 24000,
  };

  state.ttsBusy = true;
  ui.ttsBtn.classList.add('busy');
  ui.ttsBtnText.textContent = t('tts.synthesizing');
  updateAvailability();
  const started = performance.now();
  let ok = false;

  try {
    const { res, ms } = await request('/api/tts', {
      method: 'POST',
      json: requestBody,
      timeoutMs: 600000,
    });

    if (!res.ok) {
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      throw new ApiError(data?.error?.message || t('error.ttsFailed', { status: res.status }), {
        status: res.status,
        code: data?.error?.code || '',
        payload: data,
      });
    }

    const blob = await res.blob();
    showPlayer(blob, res, requestBody, ms);
    logEvent({
      tag: 'TTS', labelKey: 'log.synth', ok: true, status: 200, ms,
      detail: {
        text: text.length > 120 ? `${text.slice(0, 120)}…` : text,
        voice: requestBody.voice,
        speed: requestBody.speed,
        format: requestBody.format,
        sample_rate: requestBody.sample_rate,
        bytes: blob.size,
        audio_duration: res.headers.get('x-audio-duration'),
        synth_seconds: res.headers.get('x-synth-seconds'),
        request_id: res.headers.get('x-request-id'),
      },
    });
    toast(t('toast.synthDone'), 'ok');
    ok = true;
  } catch (err) {
    toast(err.message, 'error');
    logEvent({
      tag: 'TTS', labelKey: 'log.synth', ok: false, status: err.status || 0,
      ms: performance.now() - started, detail: err.message,
    });
  } finally {
    state.ttsBusy = false;
    ui.ttsBtn.classList.remove('busy');
    ui.ttsBtnText.textContent = t('tts.synth');
    updateAvailability();
  }
  return ok;
}

/* --------------------------------------------------- asr → tts bridge */

/** 把一段文字填进 TTS 的输入框，并让右侧面板闪一下，告诉用户文字去哪了。 */
function fillTtsText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  const clipped = text.length > TTS_TEXT_LIMIT ? text.slice(0, TTS_TEXT_LIMIT) : text;

  ui.ttsText.value = clipped;
  updateCharCount();
  updateAvailability();

  if (clipped !== text) {
    toast(t('toast.textClipped', { limit: TTS_TEXT_LIMIT }), 'warn');
  }

  // 先摘掉 class、强制重排，再挂回去，动画才能连续触发
  ui.ttsPanel.classList.remove('is-receiving');
  void ui.ttsPanel.offsetWidth;
  ui.ttsPanel.classList.add('is-receiving');
  clearTimeout(state.bridgeTimer);
  state.bridgeTimer = setTimeout(() => ui.ttsPanel.classList.remove('is-receiving'), 1700);

  // 窄屏是上下两栏，把用户带到 TTS 面板
  if (window.matchMedia('(max-width: 1060px)').matches) {
    ui.ttsPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  return clipped;
}

/** 识别结果 → TTS：填入、可选直接合成。返回是否真的合成成功。 */
async function speakText(raw, { labelKey = 'log.speak' } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) {
    return false;
  }
  if (state.ttsBusy) {
    toast(t('toast.ttsBusy'), 'warn');
    return false;
  }

  const filled = fillTtsText(text);
  logEvent({
    tag: 'HUB',
    labelKey,
    ok: true,
    detail: {
      chars: filled.length,
      text: filled.length > 120 ? `${filled.slice(0, 120)}…` : filled,
    },
  });

  if (!state.status?.tts?.online) {
    toast(t('toast.bridgeFilledOffline'), 'warn');
    return false;
  }
  if (!state.status?.tts?.ready) {
    toast(t('toast.bridgeFilledLoading'), 'warn');
    return false;
  }
  return synthesize();
}

function speakAsrResult() {
  return speakText(ui.asrResult.value, { labelKey: 'log.speak' });
}

/** ASR 结束后调用：只有开关打开且有文字时才朗读。 */
function autoSpeakAsrResult(text) {
  if (!state.prefs.autoSpeak) return;
  const value = String(text ?? '').trim();
  if (!value) return;
  speakText(value, { labelKey: 'log.autoSpeak' });
}

/* ------------------------------------------------------------------- log */

function formatDetail(detail) {
  if (detail === undefined || detail === null) return '—';
  let text;
  if (typeof detail === 'string') text = detail;
  else {
    try {
      text = JSON.stringify(detail, null, 2);
    } catch {
      text = String(detail);
    }
  }
  if (text.length > 4000) text = `${text.slice(0, 4000)}\n${t('log.truncated')}`;
  return text;
}

function logEvent(event) {
  state.logs.unshift({ at: new Date(), ...event });
  if (state.logs.length > 100) state.logs.length = 100;
  renderLog();
}

function renderLog() {
  ui.logList.textContent = '';
  if (!state.logs.length) {
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = t('log.empty');
    ui.logList.append(empty);
    return;
  }

  for (const entry of state.logs) {
    const details = document.createElement('details');
    details.className = 'log-entry';

    const summary = document.createElement('summary');

    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = hhmmss(entry.at);

    const tag = document.createElement('span');
    tag.className = `log-tag tag-${String(entry.tag || 'HUB').toLowerCase()}`;
    tag.textContent = entry.tag || 'HUB';

    const label = document.createElement('span');
    label.className = 'log-label';
    label.textContent = entry.labelKey ? t(entry.labelKey, entry.labelVars) : (entry.label || '');

    const status = document.createElement('span');
    status.className = `log-status ${entry.ok ? 'is-ok' : 'is-error'}`;
    status.textContent = entry.status ? String(entry.status) : (entry.ok ? 'OK' : 'ERR');

    const ms = document.createElement('span');
    ms.className = 'log-ms';
    ms.textContent = Number.isFinite(entry.ms) ? fmtMs(entry.ms) : '';

    summary.append(time, tag, label, status, ms);

    const pre = document.createElement('pre');
    pre.textContent = formatDetail(entry.detail);
    details.append(summary, pre);
    ui.logList.append(details);
  }
}

/* --------------------------------------------------------------- settings */

const SETTINGS_HINTS = {
  asrBase: 'settings.asrBaseHint',
  ttsBase: 'settings.ttsBaseHint',
};

function showSettingsError(message) {
  ui.settingsError.textContent = message;
  ui.settingsError.hidden = false;
}

function applyConfigLocks(locked) {
  const map = [
    { key: 'asrBase', input: ui.asrBaseInput, hint: ui.asrBaseHint, env: 'HUB_ASR_BASE' },
    { key: 'ttsBase', input: ui.ttsBaseInput, hint: ui.ttsBaseHint, env: 'HUB_TTS_BASE' },
    { key: 'timeoutMs', input: ui.timeoutInput, hint: null, env: 'HUB_TIMEOUT_MS' },
  ];
  for (const item of map) {
    const isLocked = locked.includes(item.key);
    item.input.disabled = isLocked;
    item.input.title = isLocked ? t('settings.lockedTitle', { env: item.env }) : '';
    if (item.hint) {
      item.hint.textContent = isLocked
        ? t('settings.lockedHint', { env: item.env })
        : (SETTINGS_HINTS[item.key] ? t(SETTINGS_HINTS[item.key]) : '');
    }
  }
  state.keyLocked = locked.includes('ttsApiKey');
  ui.ttsKeyInput.disabled = state.keyLocked;
  ui.clearKeyBtn.disabled = state.keyLocked;
}

async function openSettings() {
  ui.settingsError.hidden = true;
  ui.testResults.hidden = true;
  ui.testResults.textContent = '';
  state.clearKey = false;
  ui.ttsKeyInput.value = '';
  ui.ttsKeyInput.placeholder = t('settings.keyPlaceholder');
  ui.ttsKeyInput.type = 'password';
  ui.toggleKeyBtn.textContent = t('settings.showKey');
  ui.clearKeyBtn.hidden = true;
  state.keyLocked = false;

  try {
    const { data } = await jsonRequest('/api/config', { timeoutMs: 10000 });
    state.configDetail = data;
    ui.asrBaseInput.value = data.effective?.asrBase || data.asrBase || '';
    ui.ttsBaseInput.value = data.effective?.ttsBase || data.ttsBase || '';
    ui.timeoutInput.value = Math.round((data.effective?.timeoutMs || data.timeoutMs || 300000) / 1000);
    ui.configPath.textContent = data.configFile || 'data/config.json';
    applyConfigLocks(Array.isArray(data.locked) ? data.locked : []);

    const hasKey = Boolean(data.effective?.hasTtsKey ?? data.hasTtsKey);
    if (state.keyLocked) {
      ui.ttsKeyHint.textContent = t('settings.keyHintLocked');
    } else if (hasKey) {
      ui.ttsKeyHint.textContent = t('settings.keyHintSaved');
      ui.clearKeyBtn.hidden = false;
    } else {
      ui.ttsKeyHint.textContent = t('settings.keyHintEmpty');
    }
  } catch (err) {
    showSettingsError(err.message);
  }

  ui.settingsDialog.showModal();
}

function resetSettings() {
  if (!ui.asrBaseInput.disabled) ui.asrBaseInput.value = 'http://127.0.0.1:8765';
  if (!ui.ttsBaseInput.disabled) ui.ttsBaseInput.value = 'http://127.0.0.1:8020';
  if (!ui.timeoutInput.disabled) ui.timeoutInput.value = 300;
  if (!state.keyLocked) {
    ui.ttsKeyInput.value = '';
    ui.ttsKeyInput.placeholder = t('settings.keyPlaceholder');
    state.clearKey = false;
  }
  ui.settingsError.hidden = true;
}

function renderTestResults(status) {
  ui.testResults.textContent = '';
  ui.testResults.hidden = false;

  const asrOk = Boolean(status.asr?.online);
  const asrRow = document.createElement('div');
  asrRow.className = `test-row ${asrOk ? 'is-ok' : 'is-error'}`;
  const asrDot = document.createElement('span');
  asrDot.className = 'dot';
  const asrText = document.createElement('span');
  asrText.textContent = asrOk
    ? t('settings.testAsrOk', {
      engine: status.asr.health?.engine || 'ASR',
      model: status.asr.health?.model || '',
      latency: status.asr.latencyMs,
    })
    : t('settings.testAsrFail', { error: status.asr?.error || t('common.unknownError') });
  asrRow.append(asrDot, asrText);

  const ttsOk = Boolean(status.tts?.online && status.tts?.ready);
  const ttsWarn = Boolean(status.tts?.online && !status.tts?.ready);
  const ttsRow = document.createElement('div');
  ttsRow.className = `test-row ${ttsOk ? 'is-ok' : (ttsWarn ? 'is-warn' : 'is-error')}`;
  const ttsDot = document.createElement('span');
  ttsDot.className = 'dot';
  const ttsText = document.createElement('span');
  if (ttsOk) {
    const shortModel = String(status.tts.health?.model || 'Kokoro').split('/').pop();
    ttsText.textContent = t('settings.testTtsOk', {
      model: shortModel,
      device: status.tts.health?.device || 'cpu',
      latency: status.tts.latencyMs,
    });
  } else if (ttsWarn) {
    ttsText.textContent = t('settings.testTtsLoading', { seconds: status.tts.health?.uptime_seconds ?? 0 });
  } else {
    ttsText.textContent = t('settings.testTtsFail', { error: status.tts?.error || t('common.unknownError') });
  }
  ttsRow.append(ttsDot, ttsText);

  ui.testResults.append(asrRow, ttsRow);
}

async function saveSettings() {
  if (state.settingsBusy) return;
  ui.settingsError.hidden = true;

  const asrBase = ui.asrBaseInput.value.trim();
  const ttsBase = ui.ttsBaseInput.value.trim();
  const timeoutSeconds = Number(ui.timeoutInput.value);

  if (!ui.asrBaseInput.disabled && !/^https?:\/\/\S+$/i.test(asrBase)) {
    showSettingsError(t('settings.errAsrUrl'));
    return;
  }
  if (!ui.ttsBaseInput.disabled && !/^https?:\/\/\S+$/i.test(ttsBase)) {
    showSettingsError(t('settings.errTtsUrl'));
    return;
  }
  if (!ui.timeoutInput.disabled && (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600)) {
    showSettingsError(t('settings.errTimeout'));
    return;
  }

  const patch = {};
  if (!ui.asrBaseInput.disabled) patch.asrBase = asrBase;
  if (!ui.ttsBaseInput.disabled) patch.ttsBase = ttsBase;
  if (!ui.timeoutInput.disabled) patch.timeoutMs = Math.round(timeoutSeconds * 1000);
  if (!state.keyLocked) {
    if (state.clearKey) patch.ttsApiKey = '';
    else if (ui.ttsKeyInput.value.trim()) patch.ttsApiKey = ui.ttsKeyInput.value.trim();
  }

  state.settingsBusy = true;
  ui.saveSettingsBtn.disabled = true;
  ui.saveSettingsBtn.textContent = t('settings.saving');

  try {
    await jsonRequest('/api/config', { method: 'POST', json: patch, timeoutMs: 15000 });
    toast(t('settings.saved'), 'ok');
    const { data: status } = await jsonRequest('/api/status?force=1', { timeoutMs: 20000 });
    applyStatus(status);
    renderTestResults(status);
    if (status.asr.online && status.tts.online) toast(t('settings.bothOnline'), 'ok');
    else toast(t('settings.someOffline'), 'warn');
    const hasKeyNow = Boolean(status.config?.hasTtsKey);
    ui.clearKeyBtn.hidden = !hasKeyNow;
    state.clearKey = false;
    ui.ttsKeyInput.value = '';
    ui.ttsKeyInput.placeholder = hasKeyNow ? t('settings.keyPlaceholderSaved') : t('settings.keyPlaceholder');
    ui.ttsKeyHint.textContent = hasKeyNow ? t('settings.keyHintSaved') : t('settings.keyHintEmpty');
  } catch (err) {
    showSettingsError(err.message);
    toast(err.message, 'error');
  } finally {
    state.settingsBusy = false;
    ui.saveSettingsBtn.disabled = false;
    ui.saveSettingsBtn.textContent = t('settings.save');
  }
}

/* -------------------------------------------------------------- language */

function syncLangButtons() {
  for (const button of ui.langSwitch.querySelectorAll('button[data-lang]')) {
    const active = button.dataset.lang === state.prefs.lang;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }
}

/** 切换语言后，把不是靠 data-i18n 生成的动态文案重新渲染一遍。 */
function rerenderForLanguage() {
  applyAsrPrefs();
  updateCharCount();
  updateSpeedUi();
  syncListenLabels();
  if (state.status) applyStatus(state.status);
  if (state.lastAsrMeta) renderMeta(ui.asrMeta, state.lastAsrMeta);
  if (state.lastTtsMeta) renderMeta(ui.ttsMeta, state.lastTtsMeta);
  if (state.selectedFile) {
    ui.fileName.textContent = `${state.selectedFile.name} · ${fmtBytes(state.selectedFile.size)}`;
  }
  renderLog();
  updateAvailability();
  if (ui.settingsDialog.open && state.configDetail) {
    applyConfigLocks(Array.isArray(state.configDetail.locked) ? state.configDetail.locked : []);
  }
}

function switchLanguage(lang) {
  const next = lang === 'en' ? 'en' : 'zh';
  if (state.prefs.lang === next) return;
  state.prefs.lang = next;
  savePrefsSoon();
  I18n.setLang(next);
  I18n.applyStatic();
  syncLangButtons();
  rerenderForLanguage();
  toast(t('toast.langSwitched'), 'ok');
}

/* ------------------------------------------------------------------ bind */

function syncRange(input) {
  const min = Number(input.min);
  const max = Number(input.max);
  const value = Number(input.value);
  const percent = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--fill', `${Math.max(0, Math.min(100, percent))}%`);
}

function applyAsrPrefs() {
  for (const [key, def] of Object.entries(ASR_PARAMS)) {
    const value = state.prefs.asr[key];
    asrRanges[key].value = value;
    asrOutputs[key].textContent = `${value}${t(def.unitKey)}`;
    syncRange(asrRanges[key]);
  }
}

function bindAsrParams() {
  for (const [key, def] of Object.entries(ASR_PARAMS)) {
    const input = asrRanges[key];
    input.addEventListener('input', () => {
      const value = Number(input.value);
      state.prefs.asr[key] = value;
      asrOutputs[key].textContent = `${value}${t(def.unitKey)}`;
      syncRange(input);
      savePrefsSoon();
    });
  }
  ui.resetAsrParams.addEventListener('click', () => {
    for (const [key, def] of Object.entries(ASR_PARAMS)) state.prefs.asr[key] = def.default;
    applyAsrPrefs();
    savePrefsSoon();
    toast(t('toast.paramsReset'), 'ok');
  });
}

function bindTtsControls() {
  ui.speedInput.addEventListener('input', () => {
    state.prefs.speed = Number(ui.speedInput.value);
    updateSpeedUi();
    savePrefsSoon();
  });

  for (const button of ui.speedPresets.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      ui.speedInput.value = button.dataset.speed;
      state.prefs.speed = Number(button.dataset.speed);
      updateSpeedUi();
      savePrefsSoon();
    });
  }

  for (const button of ui.formatGroup.querySelectorAll('button')) {
    button.addEventListener('click', () => setFormat(button.dataset.format));
  }

  ui.sampleRateSelect.addEventListener('change', () => {
    state.prefs.sampleRate = Number(ui.sampleRateSelect.value);
    savePrefsSoon();
  });

  ui.ttsText.addEventListener('input', () => {
    updateCharCount();
    updateAvailability();
  });

  ui.ttsText.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      synthesize();
    }
  });

  ui.voiceSelect.addEventListener('change', () => {
    state.prefs.voice = ui.voiceSelect.value;
    savePrefsSoon();
  });

  ui.randomVoiceBtn.addEventListener('click', pickRandomVoice);
  ui.ttsBtn.addEventListener('click', synthesize);
}

function bindActions() {
  ui.refreshBtn.addEventListener('click', () => refreshStatus({ manual: true }));
  ui.pillAsr.addEventListener('click', () => refreshStatus({ manual: true }));
  ui.pillTts.addEventListener('click', () => refreshStatus({ manual: true }));
  ui.settingsBtn.addEventListener('click', openSettings);

  ui.engineSelect.addEventListener('change', () => {
    updateEngineHint();
    updateAvailability();
  });
  ui.switchEngineBtn.addEventListener('click', switchEngine);

  ui.listenBtn.addEventListener('click', startListening);
  ui.cancelListenBtn.addEventListener('click', cancelListening);

  ui.copyAsrBtn.addEventListener('click', () => copyText(ui.asrResult.value, t('toast.resultCopied')));
  ui.clearAsrBtn.addEventListener('click', clearAsrResult);

  ui.speakAsrBtn.addEventListener('click', speakAsrResult);
  ui.autoSpeakToggle.addEventListener('change', () => {
    state.prefs.autoSpeak = ui.autoSpeakToggle.checked;
    savePrefsSoon();
    toast(state.prefs.autoSpeak ? t('toast.autoSpeakOn') : t('toast.autoSpeakOff'), 'ok');
  });

  ui.langSwitch.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-lang]');
    if (!button) return;
    switchLanguage(button.dataset.lang);
  });

  ui.pickFileBtn.addEventListener('click', () => ui.audioFile.click());
  ui.audioFile.addEventListener('change', () => {
    const file = ui.audioFile.files?.[0];
    ui.audioFile.value = '';
    setFile(file);
  });
  ui.transcribeBtn.addEventListener('click', transcribeFile);

  ui.fileDrop.addEventListener('dragover', (event) => {
    event.preventDefault();
    ui.fileDrop.classList.add('drag');
  });
  ui.fileDrop.addEventListener('dragleave', () => ui.fileDrop.classList.remove('drag'));
  ui.fileDrop.addEventListener('drop', (event) => {
    event.preventDefault();
    ui.fileDrop.classList.remove('drag');
    setFile(event.dataTransfer?.files?.[0]);
  });

  ui.copyLogBtn.addEventListener('click', () => {
    if (!state.logs.length) {
      toast(t('log.copyEmpty'), 'warn');
      return;
    }
    const text = state.logs.map((entry) => {
      const ms = Number.isFinite(entry.ms) ? ` ${fmtMs(entry.ms)}` : '';
      const label = entry.labelKey ? t(entry.labelKey, entry.labelVars) : (entry.label || '');
      return `[${hhmmss(entry.at)}] ${entry.tag} ${label} ${entry.status || ''}${ms}\n${formatDetail(entry.detail)}`;
    }).join('\n\n');
    copyText(text, t('log.copied'));
  });
  ui.clearLogBtn.addEventListener('click', () => {
    state.logs = [];
    renderLog();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.listening) cancelListening();
  });

  window.addEventListener('beforeunload', () => {
    if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshStatus({ manual: false });
  });

  window.setInterval(() => {
    if (!document.hidden && !state.listening) refreshStatus({ manual: false });
  }, 20000);
}

function bindSettings() {
  ui.settingsForm.addEventListener('submit', (event) => {
    event.preventDefault();
    saveSettings();
  });
  ui.closeSettingsBtn.addEventListener('click', () => ui.settingsDialog.close());
  ui.cancelSettingsBtn.addEventListener('click', () => ui.settingsDialog.close());
  ui.saveSettingsBtn.addEventListener('click', saveSettings);
  ui.resetSettingsBtn.addEventListener('click', resetSettings);

  ui.settingsDialog.addEventListener('click', (event) => {
    if (event.target === ui.settingsDialog) ui.settingsDialog.close();
  });

  ui.toggleKeyBtn.addEventListener('click', () => {
    const show = ui.ttsKeyInput.type === 'password';
    ui.ttsKeyInput.type = show ? 'text' : 'password';
    ui.toggleKeyBtn.textContent = show ? t('settings.hideKey') : t('settings.showKey');
  });

  ui.clearKeyBtn.addEventListener('click', () => {
    state.clearKey = true;
    ui.ttsKeyInput.value = '';
    ui.ttsKeyInput.placeholder = t('settings.keyPlaceholderClear');
    ui.ttsKeyHint.textContent = t('settings.keyHintWillClear');
    ui.clearKeyBtn.hidden = true;
  });

  ui.ttsKeyInput.addEventListener('input', () => {
    if (state.clearKey) {
      state.clearKey = false;
      ui.ttsKeyInput.placeholder = t('settings.keyPlaceholder');
      ui.ttsKeyHint.textContent = t('settings.keyHintUpdated');
    }
  });
}

/* ------------------------------------------------------------------- init */

function init() {
  I18n.setLang(state.prefs.lang);
  I18n.applyStatic();
  syncLangButtons();

  applyAsrPrefs();
  ui.autoSpeakToggle.checked = Boolean(state.prefs.autoSpeak);
  ui.speedInput.value = state.prefs.speed;
  updateSpeedUi();
  setFormat(state.prefs.format, false);
  if ([...ui.sampleRateSelect.options].some((o) => Number(o.value) === state.prefs.sampleRate)) {
    ui.sampleRateSelect.value = String(state.prefs.sampleRate);
  }
  updateCharCount();

  bindAsrParams();
  bindTtsControls();
  bindActions();
  bindSettings();

  renderLog();
  updateAvailability();
  refreshStatus({ manual: false });
}

init();
