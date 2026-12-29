import fs from 'node:fs';
import path from 'node:path';
import { TeamStore } from './team.mjs';
import { readTeamKeyAuthRecords } from './team-keys.mjs';
import { readPersonalKeyAuthRecords } from './personal-keys.mjs';
import { readCloudTeamKeyAuthRecords, writeCloudTeamKeyAuthRecords } from './cloud-team-keys.mjs';
import { DEFAULT_CLOUD_URL } from './cloud-client.mjs';

/**
 * Агент облачного шлюза на устройстве (v0.23.1).
 *
 * Держит исходящий WSS-туннель к VPS (`/v1/gateway/ws`), регистрирует только
 * scrypt-хеши BYOK-ключей (без сырых ключей и vault) и пересылает запросы
 * VPS -> локальный шлюз BYOK Dock (`http://127.0.0.1:<port>`).
 *
 * Протокол (JSON-кадры):
 *   -> { type: 'hello', token, deviceId, deviceName, platform, keys: [...] }
 *   <- { type: 'ready' }
 *   <- { type: 'request', id, method, path, headers, body }
 *   -> { type: 'response-start', id, status, headers }
 *   -> { type: 'response-chunk', id, data }
 *   -> { type: 'response-end', id }
 *   -> { type: 'error', id, status?, code, message }
 *   <- { type: 'cancel', id }
 *   <- { type: 'keys' }            -> { type: 'keys', keys: [...] }
 *   <- { type: 'approval-request', id, keyId, keyLabel, client, method, path }
 *   -> { type: 'approval-response', id, approved, rememberDays }
 *   <- { type: 'approval-cancel', id }
 *   <- { type: 'audit', entry }
 *   <- { type: 'ping' }            -> { type: 'pong' }
 *
 * Токен, тела запросов/ответов и сырые ключи никогда не пишутся в лог.
 */

const CLOUD_FILE = 'cloud.json';
const GATEWAY_WS_PATH = '/v1/gateway/ws';
const HUB_KEY_ID = 'hub';
const HUB_KEY_LABEL = 'Ключ хаба';
const MAX_PENDING_APPROVALS = 20;
const MAX_AUDIT_ENTRIES = 50;
const DEFAULT_APPROVAL_REMEMBER_DAYS = 30;
const DEFAULT_RECONNECT_BASE_MS = 2000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const REQUEST_HEADER_NAMES = ['authorization', 'content-type', 'accept'];
const SKIPPED_RESPONSE_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'trailer',
  'te',
  'proxy-authenticate',
  'proxy-authorization',
  // fetch сам распаковывает тело, поэтому исходный content-encoding неверен
  'content-encoding',
  'set-cookie',
  'date',
]);

/** Проверка и нормализация записи хеша ключа (scrypt). Лишние поля отбрасываются. */
function normalizeVerifierHash(hash) {
  if (!hash || typeof hash !== 'object' || Array.isArray(hash)) return null;
  const { keyHash, keySalt, keyKdf } = hash;
  if (typeof keyHash !== 'string' || !/^[0-9a-f]{32,256}$/i.test(keyHash)) return null;
  if (typeof keySalt !== 'string' || !/^[0-9a-f]{16,128}$/i.test(keySalt)) return null;
  if (!keyKdf || typeof keyKdf !== 'object' || Array.isArray(keyKdf) || keyKdf.name !== 'scrypt') return null;
  const { N, r, p, keyLen } = keyKdf;
  if (!Number.isInteger(N) || N < 1024 || N > 262144) return null;
  if (!Number.isInteger(r) || r < 1 || r > 16) return null;
  if (!Number.isInteger(p) || p < 1 || p > 8) return null;
  if (!Number.isInteger(keyLen) || keyLen < 32 || keyLen > 128) return null;
  return { keyHash, keySalt, keyKdf: { name: 'scrypt', N, r, p, keyLen } };
}

function safeLabel(value, fallback = 'BYOK-ключ') {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? text.slice(0, 96) : fallback;
}

/** Массив идентификаторов ключей без пустых/нестроковых/дублей. */
function normalizeKeyIdList(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

/** gatewayKeyIds из cloud.json; null — поле отсутствует или не массив. */
function readCloudGatewayKeyIds(home) {
  if (!home || typeof home !== 'string') return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, CLOUD_FILE), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.gatewayKeyIds)) {
      return normalizeKeyIdList(parsed.gatewayKeyIds) || [];
    }
  } catch {
    // нет или повреждён cloud.json — allowlist не задан (разрешены все активные ключи)
  }
  return null;
}

/**
 * Разрешённые для облачного шлюза keyId.
 * Явный массив важнее cloud.json; без него читаем gatewayKeyIds из cloud.json.
 * null — allowlist не задан (поле отсутствует, null или не массив): разрешены
 * все активные ключи (hub/team/personal/personal-outside).
 * Пустой массив означает «ни одного ключа».
 */
function resolveAllowedKeyIds(home, allowedKeyIds) {
  if (Array.isArray(allowedKeyIds)) return normalizeKeyIdList(allowedKeyIds) || [];
  return readCloudGatewayKeyIds(home);
}

/** Все доступные verifier-хеши с диска, без учёта allowlist. */
function collectAllGatewayKeyVerifiers(home) {
  const out = [];
  if (!home || typeof home !== 'string') return out;
  const seen = new Set();
  const push = (keyId, kind, label, teamId, hash, trusted = false) => {
    if (typeof keyId !== 'string' || !keyId) return;
    const cleanHash = normalizeVerifierHash(hash);
    if (!cleanHash) return;
    const dedupe = `${kind}:${keyId}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    const item = {
      keyId,
      kind,
      label: safeLabel(label),
      teamId: typeof teamId === 'string' && teamId ? teamId : null,
      hash: cleanHash,
    };
    if (trusted) item.trusted = true;
    out.push(item);
  };

  // Ключ хаба из config.json — читаем напрямую, чтобы битый файл не ронял сбор.
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      push(HUB_KEY_ID, 'hub', HUB_KEY_LABEL, null, {
        keyHash: parsed.keyHash,
        keySalt: parsed.keySalt,
        keyKdf: parsed.keyKdf,
      });
    }
  } catch {
    // нет или повреждён config.json — пропускаем
  }

  // Командные ключи и личные ключи внутри команды.
  try {
    const records = readTeamKeyAuthRecords(home);
    for (const record of Array.isArray(records) ? records : []) {
      if (!record || typeof record !== 'object') continue;
      push(record.keyId, record.type || 'team', record.label, record.teamId, {
        keyHash: record.keyHash,
        keySalt: record.keySalt,
        keyKdf: record.keyKdf,
      });
    }
  } catch {
    // повреждён team-keys.json — пропускаем
  }

  // Личные ключи вне команды.
  try {
    const records = readPersonalKeyAuthRecords(home);
    for (const record of Array.isArray(records) ? records : []) {
      if (!record || typeof record !== 'object') continue;
      push(record.keyId, 'personal', record.label, null, {
        keyHash: record.keyHash,
        keySalt: record.keySalt,
        keyKdf: record.keyKdf,
      });
    }
  } catch {
    // повреждён personal-keys.json — пропускаем
  }

  // Веб-командные ключи: VPS присылает только scrypt-хеши, сырой ключ не
  // покидает VPS. Локальный шлюз проверяет его через cloud-team-keys.json.
  try {
    const records = readCloudTeamKeyAuthRecords(home);
    for (const record of Array.isArray(records) ? records : []) {
      if (!record || typeof record !== 'object') continue;
      push(record.keyId, 'team', record.label, record.teamId, {
        keyHash: record.keyHash,
        keySalt: record.keySalt,
        keyKdf: record.keyKdf,
      }, true);
    }
  } catch {
    // повреждён cloud-team-keys.json — пропускаем
  }

  return out;
}

/**
 * Собрать verifier-хеши BYOK-ключей для регистрации на VPS.
 *
 * Источники: config.json (ключ хаба), team-keys.json (неотозванные командные
 * и личные-в-команде), personal-keys.json (неотозванные личные вне команды).
 * Возвращает только `{ keyId, kind, label, teamId, hash: { keyHash, keySalt,
 * keyKdf } }`. Сырые ключи и прочие поля файлов не попадают в результат.
 * Отсутствующий, битый или частично повреждённый файл просто пропускается.
 *
 * allowedKeyIds — явный allowlist; без него берётся gatewayKeyIds из
 * cloud.json. Если allowlist не задан (поля нет, null или не массив),
 * возвращаются все активные ключи. Пустой массив — ни одного ключа.
 */
export function collectGatewayKeyVerifiers({ home, teamStore = null, now = () => Date.now(), allowedKeyIds } = {}) {
  void teamStore;
  void now;
  const resolved = resolveAllowedKeyIds(home, allowedKeyIds);
  if (resolved === null) return collectAllGatewayKeyVerifiers(home);
  const allowed = new Set(resolved);
  if (allowed.size === 0) return [];
  return collectAllGatewayKeyVerifiers(home).filter((item) => allowed.has(item.keyId) || item.trusted === true);
}

/** Привести адрес облака к origin (http/https/ws/wss), без пути и слэша. */
function normalizeServerUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return null;
  if (url.username || url.password) return null;
  return `${url.protocol}//${url.host}`;
}

/** WS-адрес туннеля: http -> ws, https -> wss. */
function gatewayUrlFor(serverUrl) {
  const origin = normalizeServerUrl(serverUrl);
  if (!origin) return null;
  const url = new URL(origin);
  url.protocol = url.protocol === 'https:' || url.protocol === 'wss:' ? 'wss:' : 'ws:';
  return `${url.protocol}//${url.host}${GATEWAY_WS_PATH}`;
}

function headerValue(headers, wanted) {
  if (!headers || typeof headers !== 'object') return null;
  for (const [name, value] of Object.entries(headers)) {
    if (String(name).toLowerCase() !== wanted) continue;
    if (typeof value !== 'string') return null;
    const clean = value.trim();
    if (!clean || /[\r\n]/.test(clean)) return null;
    return clean;
  }
  return null;
}

function pickResponseHeaders(headers) {
  const out = {};
  if (!headers || typeof headers.forEach !== 'function') return out;
  headers.forEach((value, name) => {
    const key = String(name).toLowerCase();
    if (SKIPPED_RESPONSE_HEADERS.has(key)) return;
    if (typeof value !== 'string' || /[\r\n]/.test(value)) return;
    out[key] = value;
  });
  return out;
}

function bindSocketEvent(ws, name, handler) {
  if (ws && typeof ws.addEventListener === 'function') {
    ws.addEventListener(name, handler);
  } else if (ws && typeof ws.on === 'function') {
    ws.on(name, handler);
  } else if (ws) {
    ws[`on${name}`] = handler;
  }
}

function socketIsOpen(ws) {
  return Boolean(ws) && ws.readyState === 1;
}

function messageText(event) {
  const data = event && typeof event === 'object' && 'data' in event ? event.data : event;
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data && typeof data.text === 'function') return null; // Blob: неожиданный формат для JSON
  return null;
}

export class CloudGatewayAgent {
  constructor({
    home,
    port = 8787,
    serverUrl = null,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    now = () => Date.now(),
    log = null,
    reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
    reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  } = {}) {
    if (!home) throw new Error('Не задан каталог данных устройства');
    this.home = home;
    this.port = Number.isInteger(port) && port > 0 && port < 65536 ? port : 8787;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.log = typeof log === 'function' ? log : null;
    this.reconnectBaseMs = Number.isFinite(reconnectBaseMs) && reconnectBaseMs >= 1 ? reconnectBaseMs : DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = Number.isFinite(reconnectMaxMs) && reconnectMaxMs >= 1 ? reconnectMaxMs : DEFAULT_RECONNECT_MAX_MS;

    let override = null;
    if (serverUrl !== null && serverUrl !== undefined && serverUrl !== '') {
      override = normalizeServerUrl(serverUrl);
      if (!override) throw new Error('Некорректный адрес облачного сервера');
    }
    this._serverUrlOverride = override;

    this._running = false;
    this._ready = false;
    this._state = 'idle';
    this._ws = null;
    this._socketSeq = 0;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._teamKeysTimer = null;
    this._teamKeysRefreshing = false;
    this._pending = new Map();
    this._approvals = new Map();
    this._audit = [];
    this._lastError = null;
  }

  // MARK: состояние

  _readCloud() {
    let file = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.home, CLOUD_FILE), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) file = parsed;
    } catch {
      // нет или повреждён cloud.json — считаем, что вход не выполнен
    }
    const token = file && typeof file.token === 'string' && file.token.trim() ? file.token.trim() : null;
    const account = file && file.account && typeof file.account === 'object' && !Array.isArray(file.account) ? file.account : null;
    const serverUrl = this._serverUrlOverride || normalizeServerUrl(file && file.serverUrl) || DEFAULT_CLOUD_URL;
    return { token, account, serverUrl };
  }

  /** Только чтение device.json, без создания файла (для status). */
  _deviceInfoReadOnly() {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.home, 'device.json'), 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.deviceId === 'string') {
        return {
          deviceId: parsed.deviceId,
          deviceName: typeof parsed.name === 'string' ? parsed.name : '',
          platform: typeof parsed.platform === 'string' ? parsed.platform : '',
        };
      }
    } catch {
      // ignore
    }
    return null;
  }

  _identityForConnect() {
    const store = new TeamStore({ home: this.home, now: this.now });
    const identity = store.ensureIdentity();
    return {
      deviceId: identity.deviceId,
      deviceName: identity.name,
      platform: identity.platform,
    };
  }

  status() {
    const cloud = this._readCloud();
    const device = this._deviceInfoReadOnly();
    const gatewayUrl = gatewayUrlFor(cloud.serverUrl);
    const keys = collectGatewayKeyVerifiers({ home: this.home, now: this.now });
    const accountNick = cloud.account && typeof cloud.account.nick === 'string' ? cloud.account.nick : null;
    return {
      ok: true,
      running: this._running,
      loggedIn: Boolean(cloud.token),
      connected: Boolean(this._ready && socketIsOpen(this._ws)),
      state: this._state,
      serverUrl: cloud.serverUrl,
      gatewayUrl,
      accountNick,
      port: this.port,
      deviceId: device ? device.deviceId : null,
      deviceName: device ? device.deviceName : null,
      platform: device ? device.platform : null,
      pendingRequests: this._pending.size,
      keys: keys.length,
      reconnectAttempt: this._reconnectAttempt,
      lastError: this._lastError,
    };
  }

  // MARK: управление

  start() {
    if (this._running) return this.status();
    this._running = true;
    this._lastError = null;
    this._reconnectAttempt = 0;
    this._ready = false;
    const cloud = this._readCloud();
    if (!cloud.token) {
      this._state = 'logged-out';
      return this.status();
    }
    this._connectNow();
    if (!this._teamKeysTimer) {
      this._teamKeysTimer = setInterval(() => {
        if (this._ready) void this.refreshCloudTeamKeys();
      }, 30_000);
      this._teamKeysTimer.unref?.();
    }
    return this.status();
  }

  stop() {
    this._running = false;
    this._ready = false;
    this._state = 'stopped';
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._teamKeysTimer) {
      clearInterval(this._teamKeysTimer);
      this._teamKeysTimer = null;
    }
    this._socketSeq += 1;
    const ws = this._ws;
    this._ws = null;
    this._abortPending();
    this._approvals.clear();
    if (ws) {
      try {
        ws.close(1000, 'stopped');
      } catch {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    }
    return this.status();
  }

  /**
   * Пересобрать хеши ключей с диска и отправить их на VPS, если туннель готов.
   * Возвращает { ok, sent, count, keys } (только хеши, без секретов).
   */
  refreshKeys() {
    const keys = collectGatewayKeyVerifiers({ home: this.home, now: this.now });
    let sent = false;
    if (this._ready) {
      sent = this._send({ type: 'keys', keys });
    }
    return { ok: true, sent, count: keys.length, keys };
  }

  /**
   * Получить с VPS хеши командных ключей, созданных в веб-версии, записать их
   * в cloud-team-keys.json и переотправить список ключей облачному шлюзу.
   * Сырые ключи не передаются; ошибки сети не ломают туннель.
   */
  async refreshCloudTeamKeys() {
    if (this._teamKeysRefreshing) return { ok: false, skipped: true };
    const cloud = this._readCloud();
    if (!cloud.token) return { ok: false, count: 0 };
    this._teamKeysRefreshing = true;
    try {
      const base = String(cloud.serverUrl || DEFAULT_CLOUD_URL).replace(/\/+$/, '');
      const response = await this.fetchImpl(`${base}/api/cloud/team-keys`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${cloud.token}`, Accept: 'application/json' },
      });
      if (!response || !response.ok) return { ok: false, status: response ? response.status : 0 };
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      const records = body && Array.isArray(body.keys) ? body.keys : [];
      const saved = writeCloudTeamKeyAuthRecords(this.home, records, { now: this.now });
      const keys = collectGatewayKeyVerifiers({ home: this.home, now: this.now });
      let sent = false;
      if (this._ready) sent = this._send({ type: 'keys', keys });
      return { ok: Boolean(saved.ok), count: saved.count, sent };
    } catch {
      return { ok: false, count: 0 };
    } finally {
      this._teamKeysRefreshing = false;
    }
  }

  // MARK: подтверждения клиентов и аудит

  /** Копия текущих заявок на подтверждение (до 20, старые вытесняются). */
  pendingApprovals() {
    return [...this._approvals.values()].map((item) => ({
      ...item,
      client: item.client && typeof item.client === 'object' ? { ...item.client } : item.client,
    }));
  }

  /**
   * Ответить на заявку подтверждения клиента: отправить approval-response
   * и убрать её из списка. false — если заявки с таким id нет.
   */
  respondApproval(id, approved, options = {}) {
    const key = typeof id === 'string' ? id : '';
    if (!key || !this._approvals.has(key)) return false;
    const opts = options && typeof options === 'object' ? options : {};
    const days = opts.rememberDays === undefined || opts.rememberDays === null
      ? DEFAULT_APPROVAL_REMEMBER_DAYS
      : Number(opts.rememberDays);
    const cleanDays = Number.isFinite(days) && days >= 0 ? Math.min(Math.floor(days), 3650) : DEFAULT_APPROVAL_REMEMBER_DAYS;
    this._approvals.delete(key);
    this._send({
      type: 'approval-response',
      id: key,
      approved: Boolean(approved),
      rememberDays: cleanDays,
    });
    return true;
  }

  /** Последние записи аудита шлюза (до 50), копия. */
  audit() {
    return this._audit.map((entry) => (entry && typeof entry === 'object' && !Array.isArray(entry) ? { ...entry } : entry));
  }

  /**
   * Все доступные ключи с флагом allowed по allowlist из cloud.json. Без хешей.
   * Если allowlist не задан (null), разрешены все активные ключи.
   */
  availableKeys() {
    const resolved = resolveAllowedKeyIds(this.home);
    const allowed = resolved === null ? null : new Set(resolved);
    return collectAllGatewayKeyVerifiers(this.home).map((item) => ({
      keyId: item.keyId,
      label: item.label,
      kind: item.kind,
      teamId: item.teamId,
      allowed: allowed === null ? true : allowed.has(item.keyId),
    }));
  }

  _handleApprovalRequest(msg) {
    const id = typeof msg.id === 'string' ? msg.id : '';
    if (!id) return;
    if (this._approvals.has(id)) this._approvals.delete(id);
    while (this._approvals.size >= MAX_PENDING_APPROVALS) {
      const oldest = this._approvals.keys().next().value;
      if (oldest === undefined) break;
      this._approvals.delete(oldest);
    }
    const rawClient = msg.client && typeof msg.client === 'object' && !Array.isArray(msg.client) ? msg.client : {};
    const client = {
      ip: typeof rawClient.ip === 'string' ? rawClient.ip.slice(0, 128) : null,
      userAgent: typeof rawClient.userAgent === 'string' ? rawClient.userAgent.slice(0, 512) : null,
      fingerprint: typeof rawClient.fingerprint === 'string' ? rawClient.fingerprint.slice(0, 256) : null,
    };
    this._approvals.set(id, {
      id,
      keyId: typeof msg.keyId === 'string' && msg.keyId ? msg.keyId.slice(0, 128) : null,
      keyLabel: safeLabel(msg.keyLabel, ''),
      client,
      method: typeof msg.method === 'string' && msg.method ? msg.method.slice(0, 16) : null,
      path: typeof msg.path === 'string' ? msg.path.slice(0, 512) : null,
      at: this.now(),
    });
  }

  _handleAudit(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    this._audit.push({ ...entry });
    while (this._audit.length > MAX_AUDIT_ENTRIES) this._audit.shift();
  }

  // MARK: сокет

  _log(entry) {
    if (!this.log) return;
    try {
      this.log(entry);
    } catch {
      // лог не должен ломать агента
    }
  }

  _send(frame) {
    const ws = this._ws;
    if (!socketIsOpen(ws)) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  _abortPending() {
    for (const entry of this._pending.values()) {
      entry.cancelled = true;
      try {
        entry.controller.abort();
      } catch {
        // ignore
      }
    }
    this._pending.clear();
  }

  _connectNow() {
    if (!this._running) return;
    const cloud = this._readCloud();
    if (!cloud.token) {
      this._state = 'logged-out';
      return;
    }
    const gatewayUrl = gatewayUrlFor(cloud.serverUrl);
    if (!gatewayUrl) {
      this._lastError = 'Некорректный адрес облачного сервера';
      this._state = 'error';
      this._scheduleReconnect();
      return;
    }
    if (typeof this.WebSocketImpl !== 'function') {
      this._lastError = 'WebSocket недоступен в этой среде';
      this._state = 'error';
      return;
    }
    let identity;
    try {
      identity = this._identityForConnect();
    } catch {
      this._lastError = 'Не удалось определить устройство';
      this._state = 'error';
      this._scheduleReconnect();
      return;
    }
    let ws;
    try {
      ws = new this.WebSocketImpl(gatewayUrl);
    } catch {
      this._lastError = 'Не удалось подключиться к облачному шлюзу';
      this._scheduleReconnect();
      return;
    }
    this._socketSeq += 1;
    const seq = this._socketSeq;
    this._ws = ws;
    this._ready = false;
    this._state = 'connecting';

    bindSocketEvent(ws, 'open', () => {
      if (seq !== this._socketSeq) return;
      const keys = collectGatewayKeyVerifiers({ home: this.home, now: this.now });
      const frame = {
        type: 'hello',
        token: cloud.token,
        deviceId: identity.deviceId,
        deviceName: identity.deviceName,
        platform: identity.platform,
        keys,
      };
      if (!this._send(frame)) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    });
    bindSocketEvent(ws, 'message', (event) => {
      if (seq !== this._socketSeq) return;
      const text = messageText(event);
      if (!text) return;
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      this._onMessage(msg, ws, seq);
    });
    bindSocketEvent(ws, 'error', () => {
      if (seq !== this._socketSeq) return;
      this._lastError = 'Ошибка соединения с облачным шлюзом';
      if (ws && ws.readyState === 3) this._onSocketClosed(ws, seq);
    });
    bindSocketEvent(ws, 'close', () => {
      this._onSocketClosed(ws, seq);
    });
  }

  _onSocketClosed(ws, seq) {
    if (seq !== this._socketSeq) return;
    this._socketSeq += 1;
    this._ready = false;
    if (this._ws === ws) this._ws = null;
    this._abortPending();
    this._approvals.clear();
    if (!this._running) {
      this._state = 'stopped';
      return;
    }
    const cloud = this._readCloud();
    if (!cloud.token) {
      this._state = 'logged-out';
      return;
    }
    this._state = 'reconnecting';
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this._running) return;
    if (this._reconnectTimer) return;
    const cloud = this._readCloud();
    if (!cloud.token) {
      this._state = 'logged-out';
      return;
    }
    this._state = 'reconnecting';
    this._reconnectAttempt += 1;
    const base = this.reconnectBaseMs;
    const max = Math.max(base, this.reconnectMaxMs);
    const delay = Math.min(max, base * 2 ** Math.min(this._reconnectAttempt - 1, 10));
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._running) return;
      this._connectNow();
    }, delay);
    this._reconnectTimer.unref?.();
  }

  _onMessage(msg, ws, seq) {
    switch (msg.type) {
      case 'ready': {
        if (!this._ready) {
          this._ready = true;
          this._reconnectAttempt = 0;
          this._state = 'online';
          this._lastError = null;
          this._log({ level: 'info', alias: 'cloud-gateway', path: GATEWAY_WS_PATH, status: 101 });
          void this.refreshCloudTeamKeys();
        }
        break;
      }
      case 'request': {
        this._handleRequest(msg).catch(() => {});
        break;
      }
      case 'cancel': {
        const id = typeof msg.id === 'string' ? msg.id : null;
        if (!id) break;
        const entry = this._pending.get(id);
        if (!entry) break;
        entry.cancelled = true;
        try {
          entry.controller.abort();
        } catch {
          // ignore
        }
        break;
      }
      case 'keys': {
        void this.refreshCloudTeamKeys();
        const keys = collectGatewayKeyVerifiers({ home: this.home, now: this.now });
        this._send({ type: 'keys', keys });
        break;
      }
      case 'approval-request': {
        this._handleApprovalRequest(msg);
        break;
      }
      case 'approval-cancel': {
        const id = typeof msg.id === 'string' ? msg.id : null;
        if (id) this._approvals.delete(id);
        break;
      }
      case 'audit': {
        this._handleAudit(msg.entry);
        break;
      }
      case 'ping': {
        this._send({ type: 'pong' });
        break;
      }
      case 'error': {
        if (typeof msg.id === 'string' && msg.id) break; // ошибка конкретного запроса — не наша
        this._lastError = typeof msg.message === 'string' && msg.message ? msg.message.slice(0, 200) : 'Облачный шлюз сообщил об ошибке';
        this._log({ level: 'error', alias: 'cloud-gateway', path: GATEWAY_WS_PATH, status: 0 });
        if (seq === this._socketSeq && ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
        break;
      }
      default:
        break;
    }
  }

  // MARK: пересылка запросов

  async _handleRequest(msg) {
    const id = typeof msg.id === 'string' && msg.id ? msg.id : null;
    if (!id) return;
    if (this._pending.has(id)) return;
    const method = typeof msg.method === 'string' && /^[A-Za-z]+$/.test(msg.method) ? msg.method.toUpperCase() : 'GET';
    const reqPath = typeof msg.path === 'string' ? msg.path : '';
    if (!reqPath.startsWith('/') || reqPath.startsWith('//') || /[\r\n]/.test(reqPath)) {
      this._send({ type: 'error', id, code: 'BAD_PATH', message: 'Некорректный путь запроса' });
      return;
    }
    const controller = new AbortController();
    const entry = { controller, cancelled: false };
    this._pending.set(id, entry);
    let started = false;
    try {
      const headers = {};
      for (const name of REQUEST_HEADER_NAMES) {
        const value = headerValue(msg.headers, name);
        if (value) headers[name] = value;
      }
      const init = { method, headers, signal: controller.signal };
      if (msg.body !== undefined && msg.body !== null && method !== 'GET' && method !== 'HEAD') {
        init.body = typeof msg.body === 'string' ? msg.body : JSON.stringify(msg.body);
      }

      let res;
      try {
        res = await this.fetchImpl(`http://127.0.0.1:${this.port}${reqPath}`, init);
      } catch {
        if (entry.cancelled || controller.signal.aborted) return;
        this._send({
          type: 'error',
          id,
          code: 'LOCAL_GATEWAY_UNAVAILABLE',
          message: 'Локальный шлюз BYOK Dock недоступен',
        });
        return;
      }

      if (entry.cancelled) {
        await this._discardBody(res);
        return;
      }

      started = true;
      this._send({
        type: 'response-start',
        id,
        status: res.status,
        headers: pickResponseHeaders(res.headers),
      });

      if (!res.body) {
        this._send({ type: 'response-end', id });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (entry.cancelled) {
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            break;
          }
          const text = decoder.decode(value, { stream: true });
          if (text) this._send({ type: 'response-chunk', id, data: text });
        }
        const tail = decoder.decode();
        if (!entry.cancelled && tail) this._send({ type: 'response-chunk', id, data: tail });
      } catch {
        // обрыв чтения: закрываем поток response-end, если запрос не отменён
      }
      if (!entry.cancelled) this._send({ type: 'response-end', id });
    } catch {
      if (entry.cancelled) return;
      if (started) {
        this._send({ type: 'response-end', id });
      } else {
        this._send({ type: 'error', id, code: 'GATEWAY_AGENT_ERROR', message: 'Не удалось выполнить запрос' });
      }
    } finally {
      this._pending.delete(id);
    }
  }

  async _discardBody(res) {
    try {
      if (res && res.body && typeof res.body.cancel === 'function') await res.body.cancel();
    } catch {
      // ignore
    }
  }
}
