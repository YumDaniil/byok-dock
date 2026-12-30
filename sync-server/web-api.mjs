import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CloudError, SESSION_TTL_MS } from './validate.mjs';

/**
 * Веб-API рабочей веб-версии BYOK Dock (v0.23.0, work.byokdock.ru).
 *
 * Обслуживает:
 *   - /work-api/*  — аккаунт, команды, cookie-сессии и CSRF (double-submit);
 *   - /work, /work/* — статику веб-сборки с SPA-fallback, CSP и защитой от
 *     path traversal.
 *
 * Токен VPS-сессии можно передать двумя способами:
 *   - `Authorization: Bearer <token>` — для фронтенда на GitHub Pages
 *     (work.byokdock.ru) и SPA, хранящего токен в sessionStorage;
 *   - HttpOnly/Secure/SameSite=Lax cookie `byok_web_session` — для обратной
 *     совместимости с same-origin веб-версией.
 * login/register возвращают токен сессии и в JSON (`token`), и в cookie.
 * Для изменяющих запросов с Bearer CSRF не требуется; для cookie-запросов
 * остаётся double-submit: заголовок X-CSRF-Token, совпадающий с читаемой
 * cookie `byok_web_csrf`. Origin разрешён, если он входит в allowedOrigins
 * (CORS для work.byokdock.ru) или совпадает с хостом запроса.
 *
 * В лог пишутся только метод, путь, статус и длительность — без тел,
 * паролей, токенов, cookie и заголовка Authorization.
 */

export const WEB_API_PREFIX = '/work-api';
export const WEB_STATIC_PREFIX = '/work';
export const WEB_SESSION_COOKIE = 'byok_web_session';
export const WEB_CSRF_COOKIE = 'byok_web_csrf';
export const WEB_CSRF_HEADER = 'x-csrf-token';
export const WEB_COOKIE_MAX_AGE = Math.floor(SESSION_TTL_MS / 1000);
export const WEB_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";
export const WEB_MAX_BODY_BYTES = 64 * 1024;
export const WEB_AUTH_RATE_LIMIT = 10;
export const WEB_AUTH_RATE_WINDOW_MS = 60_000;
export const WEB_DEFAULT_ALLOWED_ORIGINS = Object.freeze(['https://work.byokdock.ru']);
export const WEB_CORS_ALLOW_HEADERS = 'Authorization, Content-Type, X-CSRF-Token';
export const WEB_CORS_ALLOW_METHODS = 'GET,POST,PUT,PATCH,DELETE,OPTIONS';
export const WEB_CORS_MAX_AGE = '600';

/** Командные BYOK-ключи веб-версии. Формат ключа и KDF — как в src/auth.mjs. */
export const WEB_TEAM_KEY_PREFIX = 'byokdock_';
export const WEB_TEAM_KEY_KDF = Object.freeze({ name: 'scrypt', N: 16384, r: 8, p: 1, keyLen: 64 });
export const WEB_TEAM_KEY_SECRET_FILE = 'web-key-secret';
const WEB_TEAM_KEY_SECRET_BYTES = 32;
const WEB_TEAM_KEY_SCRYPT_MAXMEM = 256 * 1024 * 1024;
const WEB_TEAM_KEY_VALUE_RE = /^byokdock_[A-Za-z0-9_-]{43}$/;
const WEB_TEAM_KEY_CIPHER_VERSION = 1;
const WEB_TEAM_KEY_CIPHER_ALG = 'aes-256-gcm';
const WEB_TEAM_KEY_AAD_PREFIX = 'byokdock:web-team-key:v1';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
};

function headerValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value.find((item) => typeof item === 'string');
    return typeof first === 'string' ? first : '';
  }
  return '';
}

function normalizeOrigin(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.origin.toLowerCase();
}

function parseCookies(header) {
  const out = Object.create(null);
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    try { value = decodeURIComponent(value); } catch { /* keep raw */ }
    if (!(name in out)) out[name] = value;
  }
  return out;
}

function cookieString(name, value, { httpOnly = false, maxAge = WEB_COOKIE_MAX_AGE, expires = null } = {}) {
  const parts = [`${name}=${value}`, 'Path=/', `Max-Age=${maxAge}`];
  if (expires) parts.push(`Expires=${expires}`);
  parts.push('SameSite=Lax', 'Secure');
  if (httpOnly) parts.push('HttpOnly');
  return parts.join('; ');
}

function clearCookieString(name, { httpOnly = true } = {}) {
  return cookieString(name, '', { httpOnly, maxAge: 0, expires: 'Thu, 01 Jan 1970 00:00:00 GMT' });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function rateLimitKeyOf(req) {
  const forwarded = headerValue(req.headers && req.headers['x-forwarded-for']);
  if (forwarded.trim()) {
    const first = forwarded.split(',')[0].trim();
    if (first) return first.slice(0, 64);
  }
  const remote = req.socket && typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : '';
  return (remote || 'local').slice(0, 64);
}

function makeRateLimiter(now, max, windowMs) {
  const buckets = new Map();
  const check = (key) => {
    const at = now();
    const entry = buckets.get(key);
    if (!entry || at - entry.start >= windowMs) {
      buckets.set(key, { start: at, count: 1 });
      return;
    }
    entry.count += 1;
    if (entry.count > max) {
      throw new CloudError('Слишком много запросов. Повторите позже.', 'RATE_LIMITED', 429);
    }
    if (buckets.size > 5000) {
      for (const [name, value] of buckets) {
        if (at - value.start > windowMs * 2) buckets.delete(name);
      }
    }
  };
  check.reset = () => buckets.clear();
  return check;
}

function readJsonObject(req, limit = WEB_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let finished = false;
    const fail = (err) => {
      if (finished) return;
      finished = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (finished) return;
      size += chunk.length;
      if (size > limit) {
        fail(new CloudError('Слишком большой запрос', 'BODY_TOO_LARGE', 413));
        try { req.resume(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (finished) return;
      finished = true;
      if (!chunks.length) {
        resolve({});
        return;
      }
      let value;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(new CloudError('Некорректный JSON', 'BAD_JSON', 400));
        return;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        reject(new CloudError('Тело запроса должно быть JSON-объектом', 'BAD_JSON', 400));
        return;
      }
      resolve(value);
    });
    req.on('error', () => fail(new CloudError('Ошибка чтения запроса', 'BAD_REQUEST', 400)));
  });
}

function webAccount(account) {
  return {
    id: account.id,
    nick: account.nick,
    createdAt: account.createdAt,
  };
}

function webTeamKeyEncUnavailable(message = 'Ключ шифрования веб-ключей недоступен или повреждён') {
  return new CloudError(message, 'WEB_KEY_ENC_UNAVAILABLE', 500);
}

function parseWebKeyEncSecret(raw) {
  let key = null;
  if (Buffer.isBuffer(raw)) {
    if (raw.length === WEB_TEAM_KEY_SECRET_BYTES) key = Buffer.from(raw);
  } else if (typeof raw === 'string') {
    const value = raw.trim();
    if (/^[A-Za-z0-9_-]{43}=?$/.test(value)) {
      const decoded = Buffer.from(value, 'base64url');
      if (decoded.length === WEB_TEAM_KEY_SECRET_BYTES) key = decoded;
    }
  }
  if (!key) {
    throw webTeamKeyEncUnavailable('Секрет шифрования веб-ключей некорректен: нужен base64url 32 байта');
  }
  return key;
}

function readExistingSecretFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw webTeamKeyEncUnavailable('Файл секрета шифрования веб-ключей недоступен');
  }
  try {
    return parseWebKeyEncSecret(text);
  } catch (err) {
    if (err instanceof CloudError) throw webTeamKeyEncUnavailable('Файл секрета шифрования веб-ключей повреждён');
    throw err;
  }
}

function readOrCreateSecretFile(filePath) {
  const existing = readExistingSecretFile(filePath);
  if (existing) return existing;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  } catch { /* существующий каталог */ }
  const secret = crypto.randomBytes(WEB_TEAM_KEY_SECRET_BYTES);
  const encoded = `${secret.toString('base64url')}\n`;
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  const copyExisting = () => {
    const raced = readExistingSecretFile(filePath);
    if (raced) return raced;
    throw webTeamKeyEncUnavailable('Не удалось создать файл секрета шифрования веб-ключей');
  };
  try {
    fs.writeFileSync(tmp, encoded, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
    try {
      fs.linkSync(tmp, filePath);
    } catch (err) {
      if (err && err.code === 'EEXIST') return copyExisting();
      try {
        fs.copyFileSync(tmp, filePath, fs.constants.COPYFILE_EXCL);
      } catch (err2) {
        if (err2 && err2.code === 'EEXIST') return copyExisting();
        throw webTeamKeyEncUnavailable('Не удалось создать файл секрета шифрования веб-ключей');
      }
    }
    try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
    return secret;
  } catch (err) {
    if (err instanceof CloudError) throw err;
    throw webTeamKeyEncUnavailable('Не удалось создать файл секрета шифрования веб-ключей');
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function generateWebTeamSecretKey() {
  return `${WEB_TEAM_KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

function isValidWebTeamSecretKey(value) {
  return typeof value === 'string' && WEB_TEAM_KEY_VALUE_RE.test(value);
}

function createWebTeamKeyHash(secretKey) {
  const salt = crypto.randomBytes(16);
  const kdf = { ...WEB_TEAM_KEY_KDF };
  const hash = crypto.scryptSync(secretKey, salt, kdf.keyLen, {
    N: kdf.N, r: kdf.r, p: kdf.p, maxmem: WEB_TEAM_KEY_SCRYPT_MAXMEM,
  });
  return {
    keyHash: hash.toString('hex'),
    keySalt: salt.toString('hex'),
    keyKdf: kdf,
  };
}

function webTeamKeyAad(teamId, keyId) {
  return Buffer.from(`${WEB_TEAM_KEY_AAD_PREFIX}|${teamId}|${keyId}`, 'utf8');
}

function encryptWebTeamKey(secretKey, teamId, keyId, encKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(WEB_TEAM_KEY_CIPHER_ALG, encKey, iv, { authTagLength: 16 });
  cipher.setAAD(webTeamKeyAad(teamId, keyId));
  const ct = Buffer.concat([cipher.update(secretKey, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: WEB_TEAM_KEY_CIPHER_VERSION,
    alg: WEB_TEAM_KEY_CIPHER_ALG,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  });
}

function decryptWebTeamKey(cipherText, teamId, keyId, encKey) {
  const fail = () => new CloudError('Не удалось расшифровать командный ключ', 'WEB_KEY_DECRYPT_FAILED', 500);
  let record;
  try {
    record = JSON.parse(cipherText);
  } catch {
    throw fail();
  }
  if (
    !record || typeof record !== 'object' || Array.isArray(record)
    || record.v !== WEB_TEAM_KEY_CIPHER_VERSION
    || record.alg !== WEB_TEAM_KEY_CIPHER_ALG
    || typeof record.iv !== 'string' || typeof record.tag !== 'string' || typeof record.ct !== 'string'
  ) {
    throw fail();
  }
  const iv = Buffer.from(record.iv, 'base64url');
  const tag = Buffer.from(record.tag, 'base64url');
  const ct = Buffer.from(record.ct, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw fail();
  try {
    const decipher = crypto.createDecipheriv(WEB_TEAM_KEY_CIPHER_ALG, encKey, iv, { authTagLength: 16 });
    decipher.setAAD(webTeamKeyAad(teamId, keyId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    throw fail();
  }
}

function cleanWebTeamKeyLabel(raw) {
  if (typeof raw !== 'string') throw new CloudError('Название ключа: от 1 до 60 символов', 'TEAM_KEY_LABEL_INVALID', 400);
  const label = raw.trim();
  if (!label || label.length > 60 || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new CloudError('Название ключа: от 1 до 60 печатных символов', 'TEAM_KEY_LABEL_INVALID', 400);
  }
  return label;
}

function publicWebTeamKey(record) {
  return {
    id: record.id,
    label: record.label,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    revokedAt: record.revokedAt || null,
  };
}

function decodePathSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new CloudError('Некорректный путь', 'BAD_PATH', 400);
  }
}

function methodNotAllowed(allowed) {
  const err = new CloudError('Метод не поддерживается', 'METHOD_NOT_ALLOWED', 405);
  err.allow = allowed;
  return err;
}

function securityHeaders() {
  return {
    'Content-Security-Policy': WEB_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    // work.byokdock.ru всегда за HTTPS-прокси Caddy; локальные тесты тоже
    // переживают этот заголовок.
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  };
}

function writeJson(res, status, payload, { cookies = [], headers = {} } = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  const out = {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...headers,
  };
  if (cookies && cookies.length) out['Set-Cookie'] = cookies;
  res.writeHead(status, out);
  res.end(body);
  return status;
}

function sendError(res, status, message, code, options = {}) {
  return writeJson(res, status, { ok: false, error: { message, code } }, options);
}

export function createWebApi({
  store,
  now = () => Date.now(),
  log = null,
  webDir = null,
  authLimit = WEB_AUTH_RATE_LIMIT,
  authWindowMs = WEB_AUTH_RATE_WINDOW_MS,
  rootHosts = ['work.byokdock.ru'],
  allowedOrigins = WEB_DEFAULT_ALLOWED_ORIGINS,
  keyEncSecret = undefined,
  keySecretPath = null,
} = {}) {
  if (!store) throw new Error('Не задано хранилище облачных аккаунтов');
  if (!webDir) webDir = path.join(process.cwd(), 'web');

  const allowedOriginSet = new Set();
  for (const item of Array.isArray(allowedOrigins) ? allowedOrigins : [allowedOrigins]) {
    const normalized = normalizeOrigin(item);
    if (normalized) allowedOriginSet.add(normalized);
  }

  const time = typeof now === 'function' ? () => {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  } : () => Date.now();
  const rootDir = path.resolve(webDir);
  const authLimiter = makeRateLimiter(time, authLimit, authWindowMs);
  const dataDir = typeof store.dataDir === 'string' && store.dataDir
    ? store.dataDir
    : (typeof store.file === 'string' ? path.dirname(store.file) : null);
  let closed = false;

  function resolveWebKeyEncKey() {
    if (keyEncSecret !== undefined && keyEncSecret !== null) {
      return parseWebKeyEncSecret(keyEncSecret);
    }
    if (typeof keySecretPath === 'string' && keySecretPath) {
      return readOrCreateSecretFile(keySecretPath);
    }
    const envSecret = process.env.BYOK_WEB_KEY_ENC_SECRET;
    if (typeof envSecret === 'string' && envSecret.trim() !== '') {
      return parseWebKeyEncSecret(envSecret);
    }
    if (!dataDir) throw webTeamKeyEncUnavailable();
    return readOrCreateSecretFile(path.join(dataDir, WEB_TEAM_KEY_SECRET_FILE));
  }

  function csrfTokenFromRequest(req) {
    const cookies = parseCookies(req.headers && req.headers.cookie);
    const token = cookies[WEB_CSRF_COOKIE];
    return typeof token === 'string' && token ? token : null;
  }

  function ensureCsrfCookie(req, cookies) {
    let token = csrfTokenFromRequest(req);
    if (!token) {
      token = crypto.randomBytes(32).toString('hex');
      cookies.push(cookieString(WEB_CSRF_COOKIE, token, { httpOnly: false }));
    }
    return token;
  }

  function requestOrigin(req) {
    return normalizeOrigin(headerValue(req.headers && req.headers.origin));
  }

  function isAllowedOrigin(origin) {
    return typeof origin === 'string' && allowedOriginSet.has(origin);
  }

  function corsHeadersForRequest(req) {
    const origin = requestOrigin(req);
    if (!isAllowedOrigin(origin)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Headers': WEB_CORS_ALLOW_HEADERS,
      'Access-Control-Allow-Methods': WEB_CORS_ALLOW_METHODS,
      'Access-Control-Max-Age': WEB_CORS_MAX_AGE,
    };
  }

  function bearerTokenFromRequest(req) {
    const raw = headerValue(req.headers && req.headers.authorization);
    if (!raw) return null;
    const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(raw);
    if (!match) return null;
    return match[1] || null;
  }

  function checkOrigin(req) {
    const rawOrigin = headerValue(req.headers && req.headers.origin);
    if (!rawOrigin) return;
    const origin = normalizeOrigin(rawOrigin);
    if (!origin) {
      throw new CloudError('Запрос с недопустимого источника', 'ORIGIN_MISMATCH', 403);
    }
    // Фронтенд на GitHub Pages (work.byokdock.ru) обращается к api.byokdock.ru
    // с другого origin — он в списке разрешённых.
    if (isAllowedOrigin(origin)) return;
    const parsed = new URL(origin);
    const allowed = new Set();
    const host = headerValue(req.headers && req.headers.host).trim().toLowerCase();
    if (host) allowed.add(host);
    const forwardedHost = headerValue(req.headers && req.headers['x-forwarded-host']);
    if (forwardedHost) {
      for (const part of forwardedHost.split(',')) {
        const item = part.trim().toLowerCase();
        if (item) allowed.add(item);
      }
    }
    if (!allowed.has(parsed.host.toLowerCase())) {
      throw new CloudError('Origin не совпадает с хостом запроса', 'ORIGIN_MISMATCH', 403);
    }
  }

  function verifyCsrf(req) {
    const cookieToken = csrfTokenFromRequest(req);
    const headerToken = headerValue(req.headers && req.headers[WEB_CSRF_HEADER]);
    if (!cookieToken || !headerToken || !safeEqual(cookieToken, headerToken)) {
      throw new CloudError('Неверный или отсутствующий CSRF-токен', 'CSRF_INVALID', 403);
    }
  }

  function sessionTokenFromRequest(req) {
    const bearer = bearerTokenFromRequest(req);
    if (bearer) return bearer;
    const cookies = parseCookies(req.headers && req.headers.cookie);
    const token = cookies[WEB_SESSION_COOKIE];
    return typeof token === 'string' && token ? token : null;
  }

  function requireAuth(req) {
    const token = sessionTokenFromRequest(req);
    if (!token) throw new CloudError('Требуется вход в облачный аккаунт', 'AUTH_REQUIRED', 401);
    const auth = store.auth(token);
    return { token, auth };
  }

  async function handleApi(req, res, pathname, method, cors = {}) {
    // Локальная обёртка: CORS-заголовки добавляются к каждому JSON-ответу,
    // включая ошибки (их отправляет dispatch через sendError с теми же cors).
    const sendJson = (target, status, payload, options = {}) => writeJson(target, status, payload, {
      ...options,
      headers: { ...cors, ...((options && options.headers) || {}) },
    });

    if (method === 'OPTIONS') {
      const rawOrigin = headerValue(req.headers && req.headers.origin);
      if (rawOrigin) {
        const origin = normalizeOrigin(rawOrigin);
        if (!isAllowedOrigin(origin)) {
          throw new CloudError('Запрос с недопустимого источника', 'ORIGIN_MISMATCH', 403);
        }
        res.writeHead(204, { ...cors, 'Cache-Control': 'no-store' });
        res.end();
        return 204;
      }
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return 204;
    }

    const unsafe = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    const cookies = [];

    if (unsafe) {
      checkOrigin(req);
      const isAuthEndpoint = pathname === '/work-api/auth/register' || pathname === '/work-api/auth/login';
      if (isAuthEndpoint && method === 'POST') authLimiter(rateLimitKeyOf(req));
      // Bearer-запросы (фронтенд на GitHub Pages) не подвержены CSRF: браузер
      // не прикладывает Authorization автоматически. Cookie-запросы проходят
      // прежний double-submit, кроме login/register с разрешённого Origin:
      // кросс-доменный SPA не может прочитать CSRF-cookie api.byokdock.ru.
      if (!bearerTokenFromRequest(req)) {
        const allowedAuthOrigin = isAuthEndpoint && isAllowedOrigin(requestOrigin(req));
        if (!allowedAuthOrigin) verifyCsrf(req);
      }
    } else {
      // Любой безопасный GET/HEAD выдаёт читаемую CSRF-cookie, чтобы клиент
      // мог начать сессию (страница /work/, GET /work-api/csrf, /me и т.д.).
      ensureCsrfCookie(req, cookies);
    }

    if (pathname === '/work-api/csrf') {
      if (method !== 'GET' && method !== 'HEAD') throw methodNotAllowed('GET, HEAD');
      return sendJson(res, 200, { ok: true }, { cookies });
    }

    if (pathname === '/work-api/auth/register') {
      if (method !== 'POST') throw methodNotAllowed('POST');
      const body = await readJsonObject(req);
      if (body.password !== body.passwordConfirm) {
        throw new CloudError('Пароли не совпадают', 'PASSWORD_MISMATCH', 400);
      }
      const result = store.register({ nick: body.nick, password: body.password });
      const token = result && result.session ? result.session.token : null;
      if (typeof token !== 'string' || !token) {
        throw new CloudError('Не удалось создать сессию', 'SESSION_FAILED', 500);
      }
      const csrf = csrfTokenFromRequest(req) || crypto.randomBytes(32).toString('hex');
      cookies.push(cookieString(WEB_SESSION_COOKIE, token, { httpOnly: true }));
      cookies.push(cookieString(WEB_CSRF_COOKIE, csrf, { httpOnly: false }));
      return sendJson(res, 201, { ok: true, account: webAccount(result.account), token }, { cookies });
    }

    if (pathname === '/work-api/auth/login') {
      if (method !== 'POST') throw methodNotAllowed('POST');
      const body = await readJsonObject(req);
      const result = store.login({ nick: body.nick, password: body.password });
      const token = result && result.session ? result.session.token : null;
      if (typeof token !== 'string' || !token) {
        throw new CloudError('Не удалось создать сессию', 'SESSION_FAILED', 500);
      }
      const csrf = csrfTokenFromRequest(req) || crypto.randomBytes(32).toString('hex');
      cookies.push(cookieString(WEB_SESSION_COOKIE, token, { httpOnly: true }));
      cookies.push(cookieString(WEB_CSRF_COOKIE, csrf, { httpOnly: false }));
      return sendJson(res, 200, { ok: true, account: webAccount(result.account), token }, { cookies });
    }

    if (pathname === '/work-api/auth/logout') {
      if (method !== 'POST') throw methodNotAllowed('POST');
      const token = sessionTokenFromRequest(req);
      if (token) {
        try {
          store.logout(token);
        } catch (err) {
          // Выход идемпотентен: просроченная/отозванная сессия не мешает
          // очистить cookie.
          if (!(err instanceof CloudError) || err.status !== 401) throw err;
        }
      }
      cookies.push(clearCookieString(WEB_SESSION_COOKIE, { httpOnly: true }));
      const csrf = csrfTokenFromRequest(req);
      if (csrf) cookies.push(cookieString(WEB_CSRF_COOKIE, csrf, { httpOnly: false }));
      return sendJson(res, 200, { ok: true }, { cookies });
    }

    if (pathname === '/work-api/me') {
      if (method !== 'GET') throw methodNotAllowed('GET');
      const { auth } = requireAuth(req);
      const teams = store.listTeams(auth.account.id).teams;
      return sendJson(res, 200, { ok: true, account: webAccount(auth.account), teams }, { cookies });
    }

    if (pathname === '/work-api/teams') {
      if (method === 'GET') {
        const { auth } = requireAuth(req);
        const teams = store.listTeams(auth.account.id).teams;
        return sendJson(res, 200, { ok: true, teams }, { cookies });
      }
      if (method === 'POST') {
        const { auth } = requireAuth(req);
        const body = await readJsonObject(req);
        const result = store.createTeam(auth.account.id, { name: body.name });
        return sendJson(res, 201, { ok: true, team: result.team }, { cookies });
      }
      throw methodNotAllowed('GET, POST');
    }

    if (pathname === '/work-api/teams/invite') {
      if (method !== 'POST') throw methodNotAllowed('POST');
      const { auth } = requireAuth(req);
      const body = await readJsonObject(req);
      const invite = store.createInvite(auth.account.id, body.teamId);
      return sendJson(res, 200, {
        ok: true,
        code: invite.code,
        teamId: invite.teamId,
        expiresAt: invite.expiresAt,
      }, { cookies });
    }

    if (pathname === '/work-api/teams/join') {
      if (method !== 'POST') throw methodNotAllowed('POST');
      const { auth } = requireAuth(req);
      const body = await readJsonObject(req);
      const result = store.joinTeam(auth.account.id, { code: body.code });
      return sendJson(res, 200, { ok: true, team: result.team }, { cookies });
    }

    if (pathname === '/work-api/teams/leave') {
      if (method !== 'POST') throw methodNotAllowed('POST');
      const { auth } = requireAuth(req);
      const body = await readJsonObject(req);
      store.leaveTeam(auth.account.id, body.teamId);
      return sendJson(res, 200, { ok: true }, { cookies });
    }

    // --- Обще-командные BYOK-ключи (веб v0.23.0) ---
    // GET    /work-api/teams/:teamId/keys
    // POST   /work-api/teams/:teamId/keys {label}
    // GET    /work-api/teams/:teamId/keys/:keyId
    // POST   /work-api/teams/:teamId/keys/:keyId/reveal
    // POST   /work-api/teams/:teamId/keys/:keyId/revoke
    const teamKeysMatch = /^\/work-api\/teams\/([^/]+)\/keys(?:\/([^/]+)(?:\/(reveal|revoke))?)?$/.exec(pathname);
    if (teamKeysMatch) {
      const teamId = decodePathSegment(teamKeysMatch[1]);
      const keyId = teamKeysMatch[2] ? decodePathSegment(teamKeysMatch[2]) : null;
      const action = teamKeysMatch[3] || null;

      if (!keyId && !action) {
        if (method === 'GET') {
          const { auth } = requireAuth(req);
          let includeRevoked = false;
          try {
            const query = new URL(req.url || '', 'http://localhost').searchParams;
            const flag = query.get('includeRevoked');
            includeRevoked = flag === '1' || flag === 'true';
          } catch { /* ignore query */ }
          const result = store.listTeamByokKeys(auth.account.id, teamId, { includeRevoked });
          return sendJson(res, 200, { ok: true, keys: result.keys }, { cookies });
        }
        if (method === 'POST') {
          const { auth } = requireAuth(req);
          // Только владелец; проверяем до чтения тела и генерации ключа.
          const access = store._teamAccess(auth.account.id, teamId);
          if (access.team.owner_account_id !== auth.account.id) {
            throw new CloudError('Ключи команды создаёт только владелец', 'TEAM_FORBIDDEN', 403);
          }
          const body = await readJsonObject(req);
          const label = cleanWebTeamKeyLabel(body.label);
          const encKey = resolveWebKeyEncKey();
          const keyId = `tkey_${crypto.randomBytes(16).toString('hex')}`;
          const secretKey = generateWebTeamSecretKey();
          const { keyHash, keySalt, keyKdf } = createWebTeamKeyHash(secretKey);
          const cipher = encryptWebTeamKey(secretKey, teamId, keyId, encKey);
          const key = store.createTeamByokKey(auth.account.id, teamId, {
            id: keyId, label, keyHash, keySalt, keyKdf, cipher,
          });
          return sendJson(res, 201, { ok: true, key, secretKey }, { cookies });
        }
        throw methodNotAllowed('GET, POST');
      }

      if (keyId && !action) {
        if (method !== 'GET') throw methodNotAllowed('GET');
        const { auth } = requireAuth(req);
        const record = store.getTeamByokKey(auth.account.id, teamId, keyId);
        return sendJson(res, 200, { ok: true, key: publicWebTeamKey(record) }, { cookies });
      }

      if (keyId && action === 'reveal') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        const { auth } = requireAuth(req);
        const record = store.getTeamByokKey(auth.account.id, teamId, keyId);
        if (record.revokedAt) {
          throw new CloudError('Ключ команды отозван', 'TEAM_KEY_REVOKED', 410);
        }
        const encKey = resolveWebKeyEncKey();
        const secretKey = decryptWebTeamKey(record.cipher, teamId, keyId, encKey);
        if (!isValidWebTeamSecretKey(secretKey)) {
          throw new CloudError('Не удалось расшифровать командный ключ', 'WEB_KEY_DECRYPT_FAILED', 500);
        }
        return sendJson(res, 200, { ok: true, secretKey }, {
          cookies,
          headers: { 'Cache-Control': 'no-store' },
        });
      }

      if (keyId && action === 'revoke') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        const { auth } = requireAuth(req);
        const record = store.getTeamByokKey(auth.account.id, teamId, keyId);
        const access = store._teamAccess(auth.account.id, teamId);
        if (access.team.owner_account_id !== auth.account.id) {
          throw new CloudError('Отзывать ключи может только владелец команды', 'TEAM_FORBIDDEN', 403);
        }
        if (record.revokedAt) {
          throw new CloudError('Ключ команды уже отозван', 'TEAM_KEY_REVOKED', 410);
        }
        const key = store.revokeTeamByokKey(auth.account.id, teamId, keyId);
        return sendJson(res, 200, { ok: true, key }, { cookies });
      }
    }

    throw new CloudError('Маршрут не найден', 'NOT_FOUND', 404);
  }

  function notFoundStatic(res, cors = {}) {
    return sendError(res, 404, 'Файл не найден', 'NOT_FOUND', { headers: cors });
  }

  async function handleStatic(req, res, pathname, method, rootMode = false, cors = {}) {
    if (method !== 'GET' && method !== 'HEAD') throw methodNotAllowed('GET, HEAD');
    const cookies = [];
    ensureCsrfCookie(req, cookies);

    if (rootMode && (pathname === '/work' || pathname.startsWith('/work/'))) {
      const target = pathname.slice('/work'.length) || '/';
      const headers = {
        ...securityHeaders(),
        ...cors,
        Location: target,
        'Cache-Control': 'no-cache',
        'Content-Length': 0,
      };
      if (cookies.length) headers['Set-Cookie'] = cookies;
      res.writeHead(308, headers);
      res.end();
      return 308;
    }

    if (!rootMode && pathname === '/work') {
      const headers = {
        ...securityHeaders(),
        ...cors,
        Location: '/work/',
        'Cache-Control': 'no-cache',
        'Content-Length': 0,
      };
      if (cookies.length) headers['Set-Cookie'] = cookies;
      res.writeHead(308, headers);
      res.end();
      return 308;
    }

    const rawRest = rootMode
      ? (pathname === '/' ? '' : pathname.slice(1))
      : pathname.slice(WEB_STATIC_PREFIX.length + 1);
    let decoded;
    try {
      decoded = decodeURIComponent(rawRest);
    } catch {
      throw new CloudError('Некорректный путь', 'BAD_PATH', 400);
    }
    if (decoded.includes('\u0000') || decoded.includes('\\') || decoded.startsWith('/')) {
      throw new CloudError('Недопустимый путь', 'BAD_PATH', 400);
    }
    const segments = decoded.split('/');
    if (segments.some((segment) => segment === '..' || segment === '.')) {
      throw new CloudError('Недопустимый путь', 'BAD_PATH', 400);
    }
    const clean = segments.filter(Boolean).join('/');
    const hasExtension = path.extname(clean) !== '';
    const rel = clean && hasExtension ? clean : 'index.html';

    let rootReal;
    try {
      rootReal = await fs.promises.realpath(rootDir);
      const rootStat = await fs.promises.stat(rootReal);
      if (!rootStat.isDirectory()) return notFoundStatic(res, cors);
    } catch {
      return notFoundStatic(res, cors);
    }

    const candidate = path.resolve(rootDir, rel);
    if (candidate !== rootDir && !candidate.startsWith(rootDir + path.sep)) {
      throw new CloudError('Недопустимый путь', 'BAD_PATH', 400);
    }

    let real;
    let stat;
    try {
      real = await fs.promises.realpath(candidate);
      if (!real.startsWith(rootReal + path.sep)) {
        // Симлинк, ведущий за пределы webDir, не отдаём.
        return notFoundStatic(res, cors);
      }
      stat = await fs.promises.stat(real);
      if (!stat.isFile()) return notFoundStatic(res, cors);
    } catch {
      return notFoundStatic(res, cors);
    }

    let data;
    try {
      data = await fs.promises.readFile(real);
    } catch {
      return notFoundStatic(res, cors);
    }

    const ext = path.extname(rel).toLowerCase();
    const isHtml = ext === '.html' || ext === '.htm';
    const headers = {
      ...securityHeaders(),
      ...cors,
      'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=300',
    };
    if (isHtml) headers['X-Frame-Options'] = 'DENY';
    if (cookies.length) headers['Set-Cookie'] = cookies;
    res.writeHead(200, headers);
    if (method === 'HEAD') res.end();
    else res.end(data);
    return 200;
  }

  async function dispatch(req, res, { pathname, method, isApi, rootMode = false }) {
    const started = time();
    let status = 500;
    const cors = corsHeadersForRequest(req);
    const safeCookies = () => {
      const list = [];
      const safeMethod = method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE' && method !== 'OPTIONS';
      if (isApi && safeMethod) {
        ensureCsrfCookie(req, list);
      }
      return list;
    };
    try {
      if (closed) throw new CloudError('Веб-API остановлен', 'WEB_API_CLOSED', 503);
      if (isApi) status = await handleApi(req, res, pathname, method, cors);
      else status = await handleStatic(req, res, pathname, method, rootMode, cors);
    } catch (err) {
      if (res.headersSent || res.writableEnded) {
        status = res.statusCode || status;
      } else if (err instanceof CloudError) {
        status = err.status || 400;
        const headers = { ...cors };
        if (err.allow) headers.Allow = err.allow;
        sendError(res, status, err.message, err.code, { headers, cookies: safeCookies() });
      } else {
        status = 500;
        sendError(res, 500, 'Внутренняя ошибка сервера', 'INTERNAL', { headers: cors, cookies: safeCookies() });
      }
    } finally {
      if (typeof log === 'function') {
        try {
          log({ method, path: pathname, status, ms: time() - started });
        } catch { /* ignore */ }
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
    const isApi = pathname === WEB_API_PREFIX || pathname.startsWith(`${WEB_API_PREFIX}/`);
    const forwardedHost = headerValue(req.headers && req.headers['x-forwarded-host']).split(',')[0].trim().toLowerCase();
    const directHost = headerValue(req.headers && req.headers.host).trim().toLowerCase();
    const host = (forwardedHost || directHost).replace(/:\d+$/, '');
    const rootMode = Array.isArray(rootHosts) && rootHosts.some((item) => String(item).toLowerCase() === host);
    const isStatic = rootMode || pathname === WEB_STATIC_PREFIX || pathname.startsWith(`${WEB_STATIC_PREFIX}/`);
    if (!isApi && !isStatic) return false;
    void dispatch(req, res, { pathname, method, isApi, rootMode });
    return true;
  }

  function close() {
    closed = true;
    authLimiter.reset();
  }

  return { handleHttp, close };
}
