import crypto from 'node:crypto';
import { acceptWebSocket } from '../src/relay-ws.mjs';
import { HUB_KEY_PREFIX, extractBearer, verifyHubKey } from '../src/auth.mjs';

/**
 * Облачный шлюз BYOK Dock (v0.21.1): VPS -> устройство -> провайдер.
 *
 * VPS не хранит API-ключи провайдеров и vault: устройство присылает только
 * scrypt-хеши BYOK-ключей и держит исходящий WebSocket-туннель. HTTP-запросы
 * `/v1/models` и `/v1/chat/completions` проверяются по этим хешам и
 * пересылаются онлайн-устройству, которое зарегистрировало ключ.
 *
 * В лог не попадают токены, заголовок Authorization, тела запросов и ответов.
 *
 * Дополнительные кадры протокола (v0.21.x):
 *   <- { type: 'approval-request', id, keyId, keyLabel, client: { ip, userAgent, fingerprint }, method, path }
 *   -> { type: 'approval-response', id, approved: boolean, rememberDays?: number }
 *   <- { type: 'approval-cancel', id }  -> { type: 'approval-cancel', id }
 *   <- { type: 'audit', entry: { at, keyId, keyLabel, fingerprint, ip, method, path, status, durationMs, bytes, approved } }
 *
 * Первый запрос с нового клиента (пара keyHash + fingerprint) требует
 * подтверждения на устройстве; без ответа за 60с — 403 approval_timeout.
 */

export const CLOUD_GATEWAY_WS_PATH = '/v1/gateway/ws';
export const GATEWAY_OFFLINE_MESSAGE = 'Устройство выключено или не в сети - включите его, чтобы облачный шлюз мог передать запрос локальному BYOK Dock.';
export const DEFAULT_HELLO_TIMEOUT_MS = 8_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_PENDING = 100;
export const DEFAULT_MAX_KEYS = 500;
export const DEFAULT_MAX_TUNNELS = 500;
export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;
export const DEFAULT_REMEMBER_DAYS = 30;
export const MIN_REMEMBER_DAYS = 1;
export const MAX_REMEMBER_DAYS = 90;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;
export const AUDIT_ENTRY_LIMIT = 100;

const DAY_MS = 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 60_000;
const MAX_CLIENT_IP_LENGTH = 64;
const MAX_USER_AGENT_LENGTH = 512;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

// Заголовки запроса, которые не нужно пересылать устройству: hop-by-hop,
// host (у локального шлюза свой) и content-length (его посчитает fetch).
const REQUEST_DROP_HEADERS = new Set([...HOP_BY_HOP_HEADERS, 'host', 'content-length', 'expect']);

// Тело пересылается как utf8-текст (JSON/SSE), поэтому content-encoding и
// content-length от устройства не подходят для потоковой отдачи.
const RESPONSE_DROP_HEADERS = new Set([...HOP_BY_HOP_HEADERS, 'content-length', 'content-encoding']);

const HEADER_NAME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
const MAX_HEADERS = 100;
const MAX_HEADER_VALUE = 16_384;

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxLength);
}

function headerString(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value.find((item) => typeof item === 'string');
    return typeof first === 'string' ? first : '';
  }
  return '';
}

/** IP клиента: первый адрес X-Forwarded-For, иначе адрес сокета. */
function clientIpOf(req) {
  const forwarded = headerString(req && req.headers ? req.headers['x-forwarded-for'] : '');
  if (forwarded.trim()) {
    const first = forwarded.split(',')[0].trim();
    if (first) return cleanText(first, MAX_CLIENT_IP_LENGTH);
  }
  const remote = req && req.socket && typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : '';
  return cleanText(remote, MAX_CLIENT_IP_LENGTH);
}

function clientUserAgentOf(req) {
  return cleanText(headerString(req && req.headers ? req.headers['user-agent'] : ''), MAX_USER_AGENT_LENGTH);
}

/** Fingerprint клиента для подтверждения на устройстве: sha256(ip|user-agent). */
function clientFingerprintOf(ip, userAgent) {
  return crypto.createHash('sha256').update(`${ip}|${userAgent}`, 'utf8').digest('hex');
}

function normalizeRememberDays(value) {
  if (value === undefined || value === null) return DEFAULT_REMEMBER_DAYS;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_REMEMBER_DAYS;
  return Math.min(MAX_REMEMBER_DAYS, Math.max(MIN_REMEMBER_DAYS, Math.floor(parsed)));
}

function normalizeHash(hash) {
  if (!hash || typeof hash !== 'object' || Array.isArray(hash)) return null;
  const { keyHash, keySalt, keyKdf } = hash;
  if (typeof keyHash !== 'string' || !/^[0-9a-f]{32,256}$/i.test(keyHash)) return null;
  if (typeof keySalt !== 'string' || !/^[0-9a-f]{16,128}$/i.test(keySalt)) return null;
  if (!keyKdf || typeof keyKdf !== 'object' || Array.isArray(keyKdf) || keyKdf.name !== 'scrypt') return null;
  const { N, r, p, keyLen } = keyKdf;
  if (!Number.isInteger(N) || N < 1024 || N > 262144 || (N & (N - 1)) !== 0) return null;
  if (!Number.isInteger(r) || r < 1 || r > 16) return null;
  if (!Number.isInteger(p) || p < 1 || p > 8) return null;
  if (!Number.isInteger(keyLen) || keyLen < 32 || keyLen > 128) return null;
  return {
    keyHash: keyHash.toLowerCase(),
    keySalt: keySalt.toLowerCase(),
    keyKdf: { name: 'scrypt', N, r, p, keyLen },
  };
}

function hashIdOf(hash) {
  return `${hash.keyHash}:${hash.keySalt}:${hash.keyKdf.N}:${hash.keyKdf.r}:${hash.keyKdf.p}:${hash.keyKdf.keyLen}`;
}

/**
 * Проверка и нормализация списка verifier-хешей от устройства.
 * Сырые ключи и посторонние поля не сохраняются. Возвращает null, если
 * поле keys не массив.
 */
function sanitizeKeys(rawKeys, maxKeys) {
  if (rawKeys === undefined || rawKeys === null) return [];
  if (!Array.isArray(rawKeys)) return null;
  const byId = new Map();
  for (const item of rawKeys) {
    if (byId.size >= maxKeys) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const keyId = cleanText(item.keyId, 128);
    if (!keyId) continue;
    const hash = normalizeHash(item.hash);
    if (!hash) continue;
    const key = {
      keyId,
      kind: cleanText(item.kind, 32) || 'unknown',
      label: cleanText(item.label, 120),
      teamId: typeof item.teamId === 'string' && item.teamId.trim() ? cleanText(item.teamId, 64) : null,
      hash,
      hashId: hashIdOf(hash),
    };
    if (byId.has(keyId)) byId.delete(keyId);
    byId.set(keyId, key);
  }
  return [...byId.values()];
}

function indexKeys(keys) {
  const index = new Map();
  for (const key of keys) {
    if (!index.has(key.hashId)) index.set(key.hashId, key);
  }
  return index;
}

/** Заголовки запроса для устройства: без hop-by-hop, host и content-length. */
function forwardHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  const connectionTokens = new Set();
  if (typeof rawHeaders.connection === 'string') {
    for (const item of rawHeaders.connection.toLowerCase().split(',')) {
      const name = item.trim();
      if (name) connectionTokens.add(name);
    }
  }
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    if (count >= MAX_HEADERS) break;
    const name = String(rawName).toLowerCase();
    if (!name || !HEADER_NAME_RE.test(name)) continue;
    if (REQUEST_DROP_HEADERS.has(name) || connectionTokens.has(name)) continue;
    let value;
    if (typeof rawValue === 'string') {
      value = rawValue;
    } else if (Array.isArray(rawValue)) {
      const parts = rawValue.filter((entry) => typeof entry === 'string');
      if (!parts.length) continue;
      value = parts.join(', ');
    } else {
      continue;
    }
    if (value.length > MAX_HEADER_VALUE || /[\r\n]/.test(value)) continue;
    out[name] = value;
    count += 1;
  }
  return out;
}

/** Заголовки ответа устройства: без hop-by-hop и несовместимых с utf8-потоком. */
function responseHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return out;
  const connectionTokens = new Set();
  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    if (String(rawName).toLowerCase() !== 'connection' || typeof rawValue !== 'string') continue;
    for (const item of rawValue.toLowerCase().split(',')) {
      const name = item.trim();
      if (name) connectionTokens.add(name);
    }
  }
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    if (count >= MAX_HEADERS) break;
    const name = String(rawName).toLowerCase();
    if (!name || !HEADER_NAME_RE.test(name)) continue;
    if (RESPONSE_DROP_HEADERS.has(name) || connectionTokens.has(name)) continue;
    if (rawValue === undefined || rawValue === null) continue;
    let value;
    if (Array.isArray(rawValue)) {
      value = rawValue.map((entry) => (typeof entry === 'string' ? entry : String(entry))).join(', ');
    } else {
      value = String(rawValue);
    }
    if (!value || value.length > MAX_HEADER_VALUE || /[\r\n]/.test(value)) continue;
    out[name] = value;
    count += 1;
  }
  return out;
}

function sendJson(res, status, payload, extraHeaders = null) {
  if (!res || res.destroyed || res.headersSent) return 0;
  try {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    if (extraHeaders && typeof extraHeaders === 'object') {
      for (const [name, value] of Object.entries(extraHeaders)) {
        if (typeof value !== 'string' || !/^[A-Za-z0-9-]+$/.test(name) || /[\r\n]/.test(value)) continue;
        headers[name] = value;
      }
    }
    res.writeHead(status, headers);
    res.end(body);
    return body.length;
  } catch {
    try {
      res.destroy();
    } catch {
      // ignore
    }
    return 0;
  }
}

function sendOpenAiError(res, status, message, type = 'gateway_error', extraHeaders = null) {
  return sendJson(res, status, { error: { message, type } }, extraHeaders);
}

function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    const settle = (fn, value) => {
      if (done) return;
      done = true;
      cleanup();
      fn(value);
    };

    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const err = new Error('Слишком большой запрос');
        err.code = 'BODY_TOO_LARGE';
        err.status = 413;
        chunks.length = 0;
        settle(reject, err);
        try {
          req.resume();
        } catch {
          // ignore
        }
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => settle(resolve, Buffer.concat(chunks).toString('utf8'));

    const onError = () => {
      const err = new Error('Ошибка чтения запроса');
      err.code = 'REQUEST_ERROR';
      settle(reject, err);
    };

    const onAborted = () => {
      const err = new Error('Клиент прервал запрос');
      err.code = 'ABORTED';
      settle(reject, err);
    };

    const onClose = () => {
      if (req.complete) return;
      const err = new Error('Клиент прервал запрос');
      err.code = 'ABORTED';
      settle(reject, err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

function rejectUpgrade(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

export function createCloudGateway({
  store,
  now = () => Date.now(),
  log = null,
  helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
  rateLimitPerMinute = DEFAULT_RATE_LIMIT_PER_MINUTE,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  maxPending = DEFAULT_MAX_PENDING,
  maxKeys = DEFAULT_MAX_KEYS,
  maxTunnels = DEFAULT_MAX_TUNNELS,
} = {}) {
  if (!store || typeof store.auth !== 'function' || typeof store.listDevices !== 'function') {
    throw new Error('createCloudGateway: нужен store с методами auth() и listDevices()');
  }

  const helloTimeout = Number.isFinite(helloTimeoutMs) && helloTimeoutMs > 0 ? helloTimeoutMs : DEFAULT_HELLO_TIMEOUT_MS;
  const requestTimeout = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
  const approvalTimeout = Number.isFinite(approvalTimeoutMs) && approvalTimeoutMs > 0
    ? approvalTimeoutMs
    : DEFAULT_APPROVAL_TIMEOUT_MS;
  // 0 отключает лимит (например, для внутренних/тестовых сценариев).
  const rateLimit = Number.isFinite(rateLimitPerMinute) && rateLimitPerMinute >= 0
    ? Math.floor(rateLimitPerMinute)
    : DEFAULT_RATE_LIMIT_PER_MINUTE;
  const bodyLimit = Number.isInteger(maxBodyBytes) && maxBodyBytes > 0 ? maxBodyBytes : DEFAULT_MAX_BODY_BYTES;
  const pendingLimit = Number.isInteger(maxPending) && maxPending > 0 ? maxPending : DEFAULT_MAX_PENDING;
  const keyLimit = Number.isInteger(maxKeys) && maxKeys > 0 ? maxKeys : DEFAULT_MAX_KEYS;
  const tunnelLimit = Number.isInteger(maxTunnels) && maxTunnels > 0 ? maxTunnels : DEFAULT_MAX_TUNNELS;

  /** Все открытые WebSocket-соединения (включая ещё не прошедшие hello). */
  const connections = new Set();
  /** id запроса -> pending-описание HTTP-ответа. */
  const pending = new Map();
  /** id approval-request -> ожидание ответа устройства. */
  const pendingApprovals = new Map();
  /** keyHash+fingerprint -> { expiresAt, rememberDays } для подтверждённых клиентов. */
  const approvals = new Map();
  /** hashId -> [timestamps] для rate limit по ключу (скользящее окно 60с). */
  const rateBuckets = new Map();
  /** Кольцевой буфер последних AUDIT_ENTRY_LIMIT записей (без тел и секретов). */
  const auditLog = [];
  /** Известные verifier-хеши (переживают отключение устройства, чтобы отвечать 503, а не 401). */
  const registry = new Map();
  /** accountId+deviceId -> Set id записей registry, чтобы обновлять ключи устройства. */
  const deviceRegistry = new Map();

  let seq = 0;
  let connSeq = 0;
  let closed = false;

  const time = () => {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  };

  const safeLog = (entry) => {
    if (typeof log !== 'function') return;
    try {
      log(entry);
    } catch {
      // лог не должен ломать шлюз
    }
  };

  /* --------------------------- Реестр ключей --------------------------- */

  function deviceRegistryKey(accountId, deviceId) {
    return `${accountId}\u0000${deviceId}`;
  }

  function unregisterDeviceKeys(accountId, deviceId) {
    const deviceKey = deviceRegistryKey(accountId, deviceId);
    const ids = deviceRegistry.get(deviceKey);
    if (!ids) return;
    for (const id of ids) registry.delete(id);
    deviceRegistry.delete(deviceKey);
  }

  function removeRegistryEntry(id) {
    const entry = registry.get(id);
    if (!entry) return;
    registry.delete(id);
    const deviceKey = deviceRegistryKey(entry.accountId, entry.deviceId);
    const ids = deviceRegistry.get(deviceKey);
    if (!ids) return;
    ids.delete(id);
    if (!ids.size) deviceRegistry.delete(deviceKey);
  }

  function onlineTunnelHasHash(hashId) {
    for (const tunnel of connections) {
      if (tunnel.removed || !tunnel.ready || tunnel.conn.closed) continue;
      if (tunnel.keyIndex.has(hashId)) return true;
    }
    return false;
  }

  /** Удалить отозванный хеш из живого реестра, если его не держит ни один онлайн-туннель. */
  function purgeRevokedHash(hashId) {
    if (onlineTunnelHasHash(hashId)) return;
    for (const [id, entry] of [...registry]) {
      if (entry.hashId === hashId) removeRegistryEntry(id);
    }
    // Разрешения отозванного ключа больше не действуют.
    const prefix = `${hashId}\u0000`;
    for (const key of [...approvals.keys()]) {
      if (key.startsWith(prefix)) approvals.delete(key);
    }
  }

  function registerDeviceKeys(tunnel) {
    const deviceKey = deviceRegistryKey(tunnel.accountId, tunnel.deviceId);
    const previous = deviceRegistry.get(deviceKey);
    const previousHashIds = new Set();
    if (previous) {
      for (const id of previous) {
        const entry = registry.get(id);
        if (entry) previousHashIds.add(entry.hashId);
      }
    }
    unregisterDeviceKeys(tunnel.accountId, tunnel.deviceId);
    const ids = new Set();
    const nextHashIds = new Set();
    for (const key of tunnel.keys) {
      const id = `${deviceKey}\u0000${key.keyId}`;
      registry.set(id, {
        accountId: tunnel.accountId,
        deviceId: tunnel.deviceId,
        keyId: key.keyId,
        kind: key.kind,
        label: key.label,
        teamId: key.teamId,
        hash: key.hash,
        hashId: key.hashId,
      });
      ids.add(id);
      nextHashIds.add(key.hashId);
    }
    if (ids.size) deviceRegistry.set(deviceKey, ids);

    // Ключи, пропавшие из keys устройства, отзываются: если их больше нет ни
    // на одном онлайн-туннеле, они удаляются из реестра (401, а не 503).
    for (const hashId of previousHashIds) {
      if (nextHashIds.has(hashId)) continue;
      purgeRevokedHash(hashId);
    }
  }

  /** Найти известный хеш, который принимает предъявленный BYOK-ключ. */
  function findKnownKey(token) {
    if (typeof token !== 'string' || !token.startsWith(HUB_KEY_PREFIX) || token.length > 256) return null;
    const checked = new Set();
    for (const entry of registry.values()) {
      if (checked.has(entry.hashId)) continue;
      checked.add(entry.hashId);
      if (verifyHubKey(token, entry.hash)) return entry;
    }
    return null;
  }

  /** Самый свежий онлайн-туннель, зарегистрировавший данный хеш. */
  function pickTunnel(hashId) {
    let best = null;
    for (const tunnel of connections) {
      if (tunnel.removed || !tunnel.ready || tunnel.conn.closed) continue;
      if (!tunnel.keyIndex.has(hashId)) continue;
      if (!best || tunnel.readySeq > best.readySeq) best = tunnel;
    }
    return best;
  }

  /* ------------------- Подтверждение клиента и лимиты ------------------- */

  function approvalStorageKey(hashId, fingerprint) {
    return `${hashId}\u0000${fingerprint}`;
  }

  function hasValidApproval(hashId, fingerprint) {
    const key = approvalStorageKey(hashId, fingerprint);
    const item = approvals.get(key);
    if (!item) return false;
    if (item.expiresAt <= time()) {
      approvals.delete(key);
      return false;
    }
    return true;
  }

  function rememberApproval(hashId, fingerprint, rememberDays) {
    const at = time();
    const days = normalizeRememberDays(rememberDays);
    approvals.set(approvalStorageKey(hashId, fingerprint), {
      approvedAt: at,
      expiresAt: at + days * DAY_MS,
      rememberDays: days,
    });
  }

  function pruneApprovals() {
    const at = time();
    for (const [key, item] of approvals) {
      if (item.expiresAt <= at) approvals.delete(key);
    }
  }

  /** Проверка rate limit по ключу; возвращает { ok, retryAfterSec }. */
  function checkKeyRateLimit(hashId) {
    if (rateLimit <= 0) return { ok: true };
    const at = time();
    let stamps = rateBuckets.get(hashId);
    if (!stamps) {
      stamps = [];
      rateBuckets.set(hashId, stamps);
    }
    while (stamps.length && at - stamps[0] >= RATE_WINDOW_MS) stamps.shift();
    if (stamps.length >= rateLimit) {
      const retryMs = stamps[0] + RATE_WINDOW_MS - at;
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)) };
    }
    stamps.push(at);
    if (rateBuckets.size > 5000) {
      for (const [key, list] of rateBuckets) {
        if (!list.length || at - list[list.length - 1] >= RATE_WINDOW_MS) rateBuckets.delete(key);
      }
    }
    return { ok: true };
  }

  function pushAudit(entry) {
    auditLog.push(entry);
    if (auditLog.length > AUDIT_ENTRY_LIMIT) auditLog.splice(0, auditLog.length - AUDIT_ENTRY_LIMIT);
  }

  /**
   * Отправить устройству approval-request и ждать approval-response до
   * approvalTimeout. Возвращает { id, outcome } где outcome:
   * approved | denied | timeout | aborted | disconnected | closed.
   */
  function waitForApproval({ tunnel, res, keyInfo, hashId, fingerprint, client, method, path }) {
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      let done = false;
      const pa = {
        id,
        tunnel,
        res,
        removed: false,
        timer: null,
        onClose: null,
        settle: null,
      };
      const settle = (outcome, extra = {}) => {
        if (done) return;
        done = true;
        pa.removed = true;
        if (pa.timer) {
          clearTimeout(pa.timer);
          pa.timer = null;
        }
        if (pa.onClose && res && typeof res.off === 'function') {
          res.off('close', pa.onClose);
          res.off('error', pa.onClose);
        }
        if (pendingApprovals.get(id) === pa) pendingApprovals.delete(id);
        resolve({ id, outcome, ...extra });
      };
      pa.settle = settle;
      pendingApprovals.set(id, pa);

      pa.onClose = () => {
        if (done) return;
        // Клиент оборвал соединение, не дождавшись подтверждения.
        if (tunnel && !tunnel.removed) sendFrame(tunnel, { type: 'approval-cancel', id });
        settle('aborted');
      };
      if (res && typeof res.on === 'function') {
        res.on('close', pa.onClose);
        res.on('error', pa.onClose);
      }
      pa.timer = setTimeout(() => {
        if (done) return;
        if (tunnel && !tunnel.removed) sendFrame(tunnel, { type: 'approval-cancel', id });
        settle('timeout');
      }, approvalTimeout);
      pa.timer.unref?.();

      const sent = sendFrame(tunnel, {
        type: 'approval-request',
        id,
        keyId: keyInfo.keyId,
        keyLabel: keyInfo.label,
        client: { ip: client.ip, userAgent: client.userAgent, fingerprint },
        method,
        path,
      });
      if (!sent) settle('disconnected');
    });
  }

  function handleApprovalResponse(tunnel, msg) {
    if (typeof msg.id !== 'string' || !msg.id) return;
    const pa = pendingApprovals.get(msg.id);
    if (!pa || pa.removed || pa.tunnel !== tunnel) return;
    if (msg.approved === true) {
      pa.settle('approved', { rememberDays: normalizeRememberDays(msg.rememberDays) });
    } else {
      pa.settle('denied');
    }
  }

  function handleApprovalCancel(tunnel, msg) {
    if (typeof msg.id !== 'string' || !msg.id) return;
    const pa = pendingApprovals.get(msg.id);
    if (!pa || pa.removed || pa.tunnel !== tunnel) return;
    // Устройство отменило запрос подтверждения (пользователь закрыл его) —
    // считаем это отказом, чтобы клиент не ждал таймаута.
    pa.settle('denied');
  }

  /* ------------------------------ Кадры WS ------------------------------ */

  function sendFrame(tunnel, frame) {
    if (!tunnel || tunnel.removed || !tunnel.conn || tunnel.conn.closed) return false;
    try {
      return tunnel.conn.send(JSON.stringify(frame));
    } catch {
      return false;
    }
  }

  function cleanupPending(p) {
    if (!p || p.removed) return;
    p.removed = true;
    if (p.timer) {
      clearTimeout(p.timer);
      p.timer = null;
    }
    if (pending.get(p.id) === p) pending.delete(p.id);
  }

  function cleanupTunnel(tunnel, { closeCode = 1000, closeReason = '', notify = true } = {}) {
    if (!tunnel || tunnel.removed) return;
    tunnel.removed = true;
    tunnel.closed = true;
    if (tunnel.helloTimer) {
      clearTimeout(tunnel.helloTimer);
      tunnel.helloTimer = null;
    }
    connections.delete(tunnel);

    if (tunnel.ready) {
      for (const pa of [...pendingApprovals.values()]) {
        if (pa.tunnel !== tunnel) continue;
        pa.settle('disconnected');
      }
      for (const p of [...pending.values()]) {
        if (p.tunnel !== tunnel) continue;
        const res = p.res;
        const started = p.started;
        cleanupPending(p);
        p.status = 502;
        if (!res || res.destroyed) continue;
        if (!started && !res.headersSent) {
          sendOpenAiError(res, 502, 'Устройство отключилось во время запроса', 'gateway_disconnected');
        } else if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      }
      safeLog({
        scope: 'gateway',
        event: 'closed',
        accountId: tunnel.accountId,
        deviceId: tunnel.deviceId,
      });
    }

    if (notify && tunnel.conn && !tunnel.conn.closed) {
      try {
        tunnel.conn.close(closeCode, closeReason);
      } catch {
        // ignore
      }
    }
  }

  function failHello(tunnel, code, message) {
    if (tunnel.removed) return;
    sendFrame(tunnel, { type: 'error', code, message });
    cleanupTunnel(tunnel, { closeCode: 1008 });
  }

  function protocolFail(tunnel, code, message) {
    if (tunnel.removed) return;
    sendFrame(tunnel, { type: 'error', code, message });
    cleanupTunnel(tunnel, { closeCode: 1008 });
  }

  function handleHello(tunnel, msg) {
    if (tunnel.removed || tunnel.ready) return;
    const token = typeof msg.token === 'string' ? msg.token : '';
    if (!token) {
      failHello(tunnel, 'AUTH_REQUIRED', 'Не указан токен облачного аккаунта');
      return;
    }
    let auth = null;
    try {
      auth = store.auth(token);
    } catch {
      auth = null;
    }
    if (!auth || !auth.account || typeof auth.account.id !== 'string' || !auth.account.id) {
      failHello(tunnel, 'AUTH_INVALID', 'Сессия недействительна или истекла. Войдите снова.');
      return;
    }
    const accountId = auth.account.id;
    const deviceId = typeof msg.deviceId === 'string' ? msg.deviceId.trim() : '';
    if (!deviceId || deviceId.length > 128 || /[\u0000-\u001f\u007f]/.test(deviceId)) {
      failHello(tunnel, 'HELLO_INVALID', 'Не указан или некорректен deviceId');
      return;
    }

    let allowed = Boolean(auth.session && auth.session.deviceId === deviceId);
    if (!allowed) {
      try {
        const listed = store.listDevices(accountId);
        const devices = Array.isArray(listed) ? listed : listed && Array.isArray(listed.devices) ? listed.devices : [];
        allowed = devices.some((device) => device && device.deviceId === deviceId && !device.revokedAt);
      } catch {
        allowed = false;
      }
    }
    if (!allowed) {
      failHello(tunnel, 'DEVICE_FORBIDDEN', 'Устройство не привязано к аккаунту или отозвано');
      return;
    }

    const keys = sanitizeKeys(msg.keys, keyLimit);
    if (keys === null) {
      failHello(tunnel, 'HELLO_INVALID', 'Поле keys должно быть массивом');
      return;
    }

    // Переподключение того же устройства заменяет старое соединение.
    for (const old of [...connections]) {
      if (old === tunnel || old.removed || old.accountId !== accountId || old.deviceId !== deviceId) continue;
      sendFrame(old, { type: 'error', code: 'REPLACED', message: 'Подключение устройства заменено новым' });
      cleanupTunnel(old, { closeCode: 1000, closeReason: 'replaced' });
    }

    tunnel.accountId = accountId;
    tunnel.deviceId = deviceId;
    tunnel.deviceName = cleanText(msg.deviceName, 80) || deviceId.slice(0, 80);
    tunnel.platform = cleanText(msg.platform, 40) || 'unknown';
    tunnel.keys = keys;
    tunnel.keyIndex = indexKeys(keys);
    tunnel.ready = true;
    tunnel.readySeq = ++seq;
    tunnel.connectedAt = time();
    tunnel.lastSeenAt = tunnel.connectedAt;
    if (tunnel.helloTimer) {
      clearTimeout(tunnel.helloTimer);
      tunnel.helloTimer = null;
    }

    registerDeviceKeys(tunnel);
    const sent = sendFrame(tunnel, { type: 'ready', accountId, deviceId });
    if (!sent) {
      cleanupTunnel(tunnel, { notify: false });
      return;
    }
    safeLog({
      scope: 'gateway',
      event: 'ready',
      accountId,
      deviceId,
      deviceName: tunnel.deviceName,
      platform: tunnel.platform,
      keys: tunnel.keys.length,
    });
  }

  function handleKeysUpdate(tunnel, msg) {
    const keys = sanitizeKeys(msg.keys, keyLimit);
    if (keys === null) {
      sendFrame(tunnel, { type: 'error', code: 'KEYS_INVALID', message: 'Поле keys должно быть массивом' });
      return;
    }
    tunnel.keys = keys;
    tunnel.keyIndex = indexKeys(keys);
    registerDeviceKeys(tunnel);
    safeLog({
      scope: 'gateway',
      event: 'keys',
      accountId: tunnel.accountId,
      deviceId: tunnel.deviceId,
      keys: keys.length,
    });
  }

  function pendingFor(tunnel, id) {
    if (typeof id !== 'string' || !id) return null;
    const p = pending.get(id);
    if (!p || p.removed || p.tunnel !== tunnel) return null;
    return p;
  }

  function handleClientClose(p) {
    if (p.removed) return;
    const tunnel = p.tunnel;
    const res = p.res;
    cleanupPending(p);
    if (!p.status) p.status = 499;
    // Клиент оборвал соединение до завершения ответа — отменяем работу устройства.
    if (tunnel && !tunnel.removed) sendFrame(tunnel, { type: 'cancel', id: p.id });
    if (res && !res.destroyed) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
  }

  function handleTimeout(p) {
    if (p.removed) return;
    const tunnel = p.tunnel;
    const res = p.res;
    const started = p.started;
    cleanupPending(p);
    p.status = 504;
    if (tunnel && !tunnel.removed) sendFrame(tunnel, { type: 'cancel', id: p.id });
    if (!res || res.destroyed) return;
    if (!started && !res.headersSent) {
      sendOpenAiError(res, 504, 'Устройство не ответило вовремя', 'gateway_timeout');
    } else if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }

  function failPendingWithError(p, status, message, type) {
    if (p.removed) return;
    const res = p.res;
    const started = p.started;
    cleanupPending(p);
    p.status = status;
    if (!res || res.destroyed) return;
    if (!started && !res.headersSent) sendOpenAiError(res, status, message, type);
    else if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }

  function handleResponseStart(p, msg) {
    if (p.removed || p.started) return;
    const rawStatus = Number(msg.status);
    const status = Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599 ? rawStatus : 502;
    const headers = responseHeaders(msg.headers);
    const contentType = String(headers['content-type'] || '').toLowerCase();
    if (contentType.includes('text/event-stream') && !headers['x-accel-buffering']) {
      headers['x-accel-buffering'] = 'no';
    }
    p.status = status;
    p.started = true;
    try {
      p.res.writeHead(status, headers);
      if (typeof p.res.flushHeaders === 'function') p.res.flushHeaders();
      if (p.res.socket && typeof p.res.socket.setNoDelay === 'function') p.res.socket.setNoDelay(true);
    } catch {
      p.started = false;
      const tunnel = p.tunnel;
      failPendingWithError(p, 502, 'Некорректный ответ устройства', 'gateway_error');
      if (tunnel && !tunnel.removed) sendFrame(tunnel, { type: 'cancel', id: p.id });
    }
  }

  function handleResponseChunk(p, msg) {
    if (p.removed || !p.started) return;
    if (typeof msg.data !== 'string' || !msg.data) return;
    const res = p.res;
    if (!res || res.destroyed || res.writableEnded) return;
    try {
      res.write(msg.data, 'utf8');
      p.bytes = (p.bytes || 0) + Buffer.byteLength(msg.data, 'utf8');
    } catch {
      // обрыв заметит обработчик close и отправит cancel
    }
  }

  function handleResponseEnd(p) {
    if (p.removed) return;
    if (!p.started) {
      failPendingWithError(p, 502, 'Устройство завершило ответ без заголовков', 'gateway_error');
      return;
    }
    const res = p.res;
    cleanupPending(p);
    if (res && !res.destroyed && !res.writableEnded) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }

  function handleDeviceError(p, msg) {
    if (p.removed) return;
    const rawStatus = Number(msg.status);
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 502;
    const message = typeof msg.message === 'string' && msg.message.trim()
      ? msg.message.trim().slice(0, 4000)
      : 'Ошибка на устройстве';
    const type = typeof msg.code === 'string' && cleanText(msg.code, 64)
      ? cleanText(msg.code, 64).replace(/\s+/g, '_')
      : 'gateway_error';
    failPendingWithError(p, status, message, type);
  }

  function handleTunnelMessage(tunnel, text) {
    if (!tunnel || tunnel.removed) return;
    tunnel.lastSeenAt = time();
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      protocolFail(tunnel, 'BAD_JSON', 'Некорректный JSON-кадр');
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
      protocolFail(tunnel, 'BAD_FRAME', 'Некорректный кадр протокола');
      return;
    }

    if (!tunnel.ready) {
      if (msg.type === 'hello') {
        handleHello(tunnel, msg);
        return;
      }
      protocolFail(tunnel, 'HELLO_REQUIRED', 'Первым кадром должен быть hello');
      return;
    }

    switch (msg.type) {
      case 'keys':
        handleKeysUpdate(tunnel, msg);
        break;
      case 'ping':
        sendFrame(tunnel, { type: 'pong' });
        break;
      case 'pong':
        break;
      case 'approval-response':
        handleApprovalResponse(tunnel, msg);
        break;
      case 'approval-cancel':
        handleApprovalCancel(tunnel, msg);
        break;
      case 'response-start': {
        const p = pendingFor(tunnel, msg.id);
        if (p) handleResponseStart(p, msg);
        break;
      }
      case 'response-chunk': {
        const p = pendingFor(tunnel, msg.id);
        if (p) handleResponseChunk(p, msg);
        break;
      }
      case 'response-end': {
        const p = pendingFor(tunnel, msg.id);
        if (p) handleResponseEnd(p);
        break;
      }
      case 'error': {
        if (typeof msg.id === 'string' && msg.id) {
          const p = pendingFor(tunnel, msg.id);
          if (p) handleDeviceError(p, msg);
        } else {
          safeLog({
            scope: 'gateway',
            event: 'device-error',
            accountId: tunnel.accountId,
            deviceId: tunnel.deviceId,
            code: typeof msg.code === 'string' ? cleanText(msg.code, 64) : 'unknown',
          });
        }
        break;
      }
      default:
        // Неизвестные типы кадров игнорируем для совместимости.
        break;
    }
  }

  function dispatchTunnelMessage(tunnel, text) {
    try {
      handleTunnelMessage(tunnel, text);
    } catch {
      protocolFail(tunnel, 'INTERNAL', 'Внутренняя ошибка обработки кадра');
    }
  }

  /* -------------------------------- HTTP -------------------------------- */

  function targetPathFor(req, info, pathname) {
    let search = '';
    const urlInfo = info && info.url;
    if (urlInfo) {
      if (typeof urlInfo === 'string') {
        try {
          search = new URL(urlInfo, 'http://localhost').search || '';
        } catch {
          search = '';
        }
      } else if (typeof urlInfo.search === 'string') {
        search = urlInfo.search;
      }
    }
    if (!search) {
      try {
        search = new URL(req.url || '/', 'http://localhost').search || '';
      } catch {
        search = '';
      }
    }
    return `${pathname}${search}`;
  }

  async function serveProxyRequest({ req, res, method, pathname, targetPath, startedAt }) {
    let activePending = null;
    let directStatus = 0;
    let directBytes = 0;
    let logged = false;
    let approvedFlag = false;
    let keyInfo = null;
    let auditTunnel = null;
    const ip = clientIpOf(req);
    const userAgent = clientUserAgentOf(req);
    const fingerprint = clientFingerprintOf(ip, userAgent);

    const logOnce = () => {
      if (logged) return;
      logged = true;
      const tunnel = activePending ? activePending.tunnel : auditTunnel;
      let status = activePending && activePending.status ? activePending.status : directStatus;
      if (!status) {
        if (res.writableEnded) status = res.statusCode || 0;
        else status = 499;
      }
      const bytes = activePending ? activePending.bytes || 0 : directBytes;
      const entry = {
        at: time(),
        keyId: keyInfo ? keyInfo.keyId : null,
        keyLabel: keyInfo ? keyInfo.label : null,
        fingerprint,
        ip,
        method,
        path: pathname,
        status,
        durationMs: Math.max(0, time() - startedAt),
        bytes,
        approved: Boolean(approvedFlag),
      };
      pushAudit(entry);
      // Аудит уходит устройству после завершения запроса; доставку не ждём.
      if (auditTunnel && !auditTunnel.removed) {
        sendFrame(auditTunnel, { type: 'audit', entry });
      }
      safeLog({
        scope: 'gateway',
        event: 'request',
        method,
        path: pathname,
        status,
        ms: Math.max(0, time() - startedAt),
        deviceId: tunnel ? tunnel.deviceId : null,
        accountId: tunnel ? tunnel.accountId : null,
      });
    };
    res.once('finish', logOnce);
    res.once('close', logOnce);

    const fail = (status, message, type, extraHeaders = null) => {
      directStatus = status;
      directBytes = sendOpenAiError(res, status, message, type, extraHeaders) || 0;
    };

    try {
      if (res.destroyed || res.writableEnded) return;

      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const token = extractBearer(authHeader);
      if (!token || !token.startsWith(HUB_KEY_PREFIX)) {
        fail(401, 'Неверный или отсутствующий ключ BYOK Dock', 'authentication_error');
        return;
      }
      keyInfo = findKnownKey(token);
      if (!keyInfo) {
        fail(401, 'Неверный или неизвестный ключ BYOK Dock', 'authentication_error');
        return;
      }
      const matchedHashId = keyInfo.hashId;

      // Лимит запросов по ключу (по умолчанию 60/мин).
      const rate = checkKeyRateLimit(matchedHashId);
      if (!rate.ok) {
        fail(
          429,
          'Слишком много запросов по ключу, попробуйте позже',
          'rate_limit_error',
          { 'Retry-After': String(rate.retryAfterSec) },
        );
        return;
      }

      let tunnel = pickTunnel(matchedHashId);
      if (!tunnel) {
        fail(503, GATEWAY_OFFLINE_MESSAGE, 'gateway_offline');
        return;
      }
      auditTunnel = tunnel;
      if (pending.size >= pendingLimit) {
        fail(429, 'Слишком много одновременных запросов через облачный шлюз', 'rate_limit_error');
        return;
      }

      let body = '';
      if (method !== 'GET' && method !== 'HEAD') {
        try {
          body = await readRequestBody(req, bodyLimit);
        } catch (err) {
          if (err && err.code === 'BODY_TOO_LARGE') {
            fail(413, `Слишком большой запрос (лимит ${bodyLimit} байт)`, 'invalid_request_error');
            return;
          }
          if (!res.destroyed && !res.writableEnded) {
            fail(400, 'Не удалось прочитать тело запроса', 'invalid_request_error');
          }
          return;
        }
      }
      if (res.destroyed || res.writableEnded) return;

      // Пока читали тело, туннель мог отключиться или появиться новый.
      tunnel = pickTunnel(matchedHashId);
      if (!tunnel) {
        fail(503, GATEWAY_OFFLINE_MESSAGE, 'gateway_offline');
        return;
      }
      auditTunnel = tunnel;
      if (pending.size >= pendingLimit) {
        fail(429, 'Слишком много одновременных запросов через облачный шлюз', 'rate_limit_error');
        return;
      }

      // Новый клиент (пара keyHash + fingerprint) должен быть подтверждён на устройстве.
      if (hasValidApproval(matchedHashId, fingerprint)) {
        approvedFlag = true;
      } else {
        const result = await waitForApproval({
          tunnel,
          res,
          keyInfo,
          hashId: matchedHashId,
          fingerprint,
          client: { ip, userAgent, fingerprint },
          method,
          path: targetPath,
        });
        if (result.outcome === 'approved') {
          // Устройство ответило, но соединение уже умерло — 502.
          if (tunnel.removed || !tunnel.conn || tunnel.conn.closed) {
            fail(502, 'Устройство отключилось во время запроса', 'gateway_disconnected');
            return;
          }
          rememberApproval(matchedHashId, fingerprint, result.rememberDays);
          approvedFlag = true;
        } else if (result.outcome === 'denied') {
          fail(403, 'Запрос отклонён на устройстве пользователя', 'approval_denied');
          return;
        } else if (result.outcome === 'timeout') {
          fail(403, 'Подтверждение на устройстве не получено', 'approval_timeout');
          return;
        } else if (result.outcome === 'disconnected') {
          fail(502, 'Устройство отключилось во время запроса', 'gateway_disconnected');
          return;
        } else if (result.outcome === 'closed') {
          directStatus = 503;
          return;
        } else {
          // aborted: клиент оборвал соединение, ответ уже не нужен.
          if (!directStatus) directStatus = 499;
          return;
        }
        if (res.destroyed || res.writableEnded) return;
        if (pending.size >= pendingLimit) {
          fail(429, 'Слишком много одновременных запросов через облачный шлюз', 'rate_limit_error');
          return;
        }
        if (tunnel.removed || !tunnel.conn || tunnel.conn.closed) {
          fail(502, 'Устройство отключилось во время запроса', 'gateway_disconnected');
          return;
        }
      }

      const id = crypto.randomUUID();
      const p = {
        id,
        tunnel,
        res,
        method,
        pathname,
        started: false,
        status: 0,
        bytes: 0,
        removed: false,
        timer: null,
        startedAt,
        onClose: null,
      };
      activePending = p;
      pending.set(id, p);
      p.onClose = () => {
        if (!p.removed) handleClientClose(p);
      };
      res.on('close', p.onClose);
      res.on('error', p.onClose);
      p.timer = setTimeout(() => handleTimeout(p), requestTimeout);
      p.timer.unref?.();

      const frame = {
        type: 'request',
        id,
        method,
        path: targetPath,
        headers: forwardHeaders(req.headers),
        body,
      };
      if (!sendFrame(tunnel, frame)) {
        cleanupPending(p);
        p.status = 502;
        if (!res.destroyed && !res.writableEnded) {
          sendOpenAiError(res, 502, 'Устройство отключилось во время запроса', 'gateway_disconnected');
        }
      }
    } catch {
      if (activePending && !activePending.removed) cleanupPending(activePending);
      if (!res.destroyed && !res.writableEnded && !res.headersSent) {
        directStatus = 500;
        sendOpenAiError(res, 500, 'Внутренняя ошибка облачного шлюза', 'server_error');
      } else if (!res.destroyed && !res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
  }

  function handleHttp(req, res, info = {}) {
    let pathname = info && typeof info.pathname === 'string' ? info.pathname : null;
    let method = info && typeof info.method === 'string' ? info.method.toUpperCase() : null;
    if (!pathname || !method) {
      try {
        const parsed = new URL(req.url || '/', 'http://localhost');
        if (!pathname) pathname = parsed.pathname;
        if (!method) method = (req.method || 'GET').toUpperCase();
      } catch {
        return false;
      }
    }
    if (pathname !== '/v1/models' && pathname !== '/v1/chat/completions') return false;

    if (closed) {
      sendOpenAiError(res, 503, 'Облачный шлюз остановлен', 'gateway_unavailable');
      return true;
    }

    const allowedMethod = pathname === '/v1/models' ? 'GET' : 'POST';
    if (method !== allowedMethod) {
      sendOpenAiError(res, 405, 'Метод не поддерживается', 'invalid_request_error');
      return true;
    }

    const startedAt = time();
    const targetPath = targetPathFor(req, info, pathname);
    void serveProxyRequest({ req, res, method, pathname, targetPath, startedAt });
    return true;
  }

  /* ------------------------------ Upgrade ------------------------------ */

  function handleUpgrade(req, socket, head) {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      return false;
    }
    if (pathname !== CLOUD_GATEWAY_WS_PATH) return false;
    if (closed) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return true;
    }
    if (connections.size >= tunnelLimit) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return true;
    }

    let tunnel = null;
    let earlyClosed = false;
    const queued = [];

    const conn = acceptWebSocket(req, socket, head, {
      onMessage: (text) => {
        if (!tunnel) {
          if (queued.length < 16) queued.push(text);
          return;
        }
        dispatchTunnelMessage(tunnel, text);
      },
      onClose: () => {
        if (!tunnel) {
          earlyClosed = true;
          return;
        }
        cleanupTunnel(tunnel, { notify: false });
      },
    });
    if (!conn) return true;

    connSeq += 1;
    tunnel = {
      id: `conn_${connSeq}`,
      conn,
      accountId: null,
      deviceId: null,
      deviceName: '',
      platform: '',
      keys: [],
      keyIndex: new Map(),
      ready: false,
      readySeq: 0,
      removed: false,
      closed: false,
      createdAt: time(),
      lastSeenAt: time(),
      connectedAt: 0,
      helloTimer: null,
    };
    connections.add(tunnel);
    tunnel.helloTimer = setTimeout(() => {
      if (tunnel.removed || tunnel.ready) return;
      sendFrame(tunnel, { type: 'error', code: 'HELLO_TIMEOUT', message: 'Истекло время ожидания кадра hello' });
      cleanupTunnel(tunnel, { closeCode: 1008 });
    }, helloTimeout);
    tunnel.helloTimer.unref?.();

    if (queued.length) {
      const early = queued.splice(0, queued.length);
      for (const text of early) dispatchTunnelMessage(tunnel, text);
    }
    if (earlyClosed) cleanupTunnel(tunnel, { notify: false });
    return true;
  }

  /* ------------------------------ Публичное ------------------------------ */

  function status() {
    let devices = 0;
    for (const tunnel of connections) {
      if (tunnel.ready && !tunnel.removed) devices += 1;
    }
    const hashes = new Set();
    for (const entry of registry.values()) hashes.add(entry.hashId);
    pruneApprovals();
    return {
      devices,
      keys: hashes.size,
      pending: pending.size,
      pendingApprovals: pendingApprovals.size,
      approvedClients: approvals.size,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const pa of [...pendingApprovals.values()]) {
      const res = pa.res;
      if (res && !res.destroyed && !res.writableEnded) {
        sendOpenAiError(res, 503, 'Облачный шлюз остановлен', 'gateway_unavailable');
      }
      pa.settle('closed');
    }
    pendingApprovals.clear();
    for (const p of [...pending.values()]) {
      const res = p.res;
      const started = p.started;
      cleanupPending(p);
      p.status = 503;
      if (!res || res.destroyed) continue;
      if (!started && !res.headersSent) {
        sendOpenAiError(res, 503, 'Облачный шлюз остановлен', 'gateway_unavailable');
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
    pending.clear();
    for (const tunnel of [...connections]) {
      cleanupTunnel(tunnel, { closeCode: 1001, closeReason: 'shutdown' });
    }
    connections.clear();
    registry.clear();
    deviceRegistry.clear();
    approvals.clear();
    rateBuckets.clear();
  }

  /** Копия кольцевого буфера аудита (последние 100 запросов, без тел и секретов). */
  function audit() {
    return auditLog.map((entry) => ({ ...entry }));
  }

  return { handleUpgrade, handleHttp, status, audit, close };
}
