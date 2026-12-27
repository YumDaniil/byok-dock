import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';
import { deviceIdFromPublicKey, isValidDeviceId } from './device-identity.mjs';
import { PERMISSIONS, ROLES, TeamError } from './team.mjs';

/**
 * Аккаунты, профили, сессии, привязка устройств и подтверждение подключения
 * BYOK-ключа (v0.11.0).
 *
 * Всё хранится локально в $BYOKDOCK_HOME/accounts.json (0600): внешнего VPS и
 * оператора персональных данных в v0.11.0 нет. Пароли хранятся только как
 * scrypt-хеши с индивидуальной солью; сессионные токены и одноразовые коды —
 * только как хеши. Сырые пароли/токены/коды не пишутся в файл, логи и ответы
 * (кроме одного момента выдачи токена/кода владельцу).
 *
 * Тесты используют только временный HOME и фиктивные логины — реальные ПДн не
 * нужны и не предполагаются.
 */

export const ACCOUNT_SCHEMA_VERSION = 1;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const BYOK_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
export const BYOK_CONFIRM_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const BYOK_CODE_TTL_MS = 10 * 60 * 1000;
export const BYOK_CODE_MAX_ATTEMPTS = 5;
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MS = 60 * 1000;
export const MAX_ACCOUNTS = 20;
export const SESSION_PREFIX = 'byokacc_';
export const MAX_PASSWORD_LENGTH = 256;
export const MIN_PASSWORD_LENGTH = 8;

const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 });
const PUBLIC_SLUG_RE = /^pub_[0-9a-f]{16}$/;

export class AccountError extends Error {
  constructor(message, code = 'ACCOUNT_ERROR', status = 400) {
    super(message);
    this.name = 'AccountError';
    this.code = code;
    this.status = status;
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function newAccountId() {
  return `acc_${crypto.randomBytes(8).toString('hex')}`;
}

function newSessionId() {
  return `ses_${crypto.randomBytes(8).toString('hex')}`;
}

function newConnectionId() {
  return `conn_${crypto.randomBytes(8).toString('hex')}`;
}

function newPublicSlug() {
  return `pub_${crypto.randomBytes(8).toString('hex')}`;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/* ------------------------------ Пароли/коды ------------------------------ */

function scryptHash(secret, saltBuf) {
  return crypto.scryptSync(String(secret), saltBuf, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = scryptHash(password, salt);
  return {
    algo: 'scrypt',
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    keylen: SCRYPT.keylen,
    salt: salt.toString('hex'),
    hash: hash.toString('hex'),
  };
}

export function verifyPassword(password, record) {
  try {
    if (!record || record.algo !== 'scrypt') return false;
    if (typeof record.salt !== 'string' || typeof record.hash !== 'string') return false;
    const salt = Buffer.from(record.salt, 'hex');
    const expected = Buffer.from(record.hash, 'hex');
    if (salt.length < 8 || expected.length !== SCRYPT.keylen) return false;
    const actual = scryptHash(password, salt);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function normalizeLogin(raw) {
  if (typeof raw !== 'string') throw new AccountError('Логин: 3–64 символа (латиница, цифры, . _ @ + -)', 'ACCOUNT_BAD_LOGIN');
  const login = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._@+-]{2,63}$/.test(login)) {
    throw new AccountError('Логин: 3–64 символа (латиница, цифры, . _ @ + -)', 'ACCOUNT_BAD_LOGIN');
  }
  return login;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new AccountError(`Пароль: от ${MIN_PASSWORD_LENGTH} до ${MAX_PASSWORD_LENGTH} символов`, 'ACCOUNT_BAD_PASSWORD');
  }
  if (password.includes('\u0000')) throw new AccountError('Пароль содержит недопустимый символ', 'ACCOUNT_BAD_PASSWORD');
  return password;
}

function cleanDisplayName(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new AccountError('Имя профиля: до 48 печатных символов', 'ACCOUNT_BAD_PROFILE');
  const name = raw.trim();
  if (name.length > 48 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new AccountError('Имя профиля: до 48 печатных символов', 'ACCOUNT_BAD_PROFILE');
  }
  return name;
}

function cleanDevice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AccountError('Некорректные данные устройства', 'ACCOUNT_BAD_DEVICE');
  }
  const { deviceId, publicKey } = raw;
  if (!isValidDeviceId(deviceId)) throw new AccountError('Некорректный deviceId', 'ACCOUNT_BAD_DEVICE');
  if (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(publicKey)) {
    throw new AccountError('Некорректный публичный ключ устройства', 'ACCOUNT_BAD_DEVICE');
  }
  if (deviceIdFromPublicKey(publicKey) !== deviceId) {
    throw new AccountError('deviceId не соответствует публичному ключу', 'ACCOUNT_BAD_DEVICE');
  }
  let name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) name = 'Устройство';
  if (name.length > 48 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new AccountError('Имя устройства: до 48 печатных символов', 'ACCOUNT_BAD_DEVICE');
  }
  const platform = typeof raw.platform === 'string' && raw.platform.trim() ? raw.platform.trim().slice(0, 32) : 'unknown';
  return { deviceId, name, publicKey, platform };
}

function cleanRole(role) {
  return ROLES.includes(role) ? role : 'owner';
}

function cleanPermissions(list) {
  if (!Array.isArray(list)) return [...PERMISSIONS];
  const out = [];
  for (const item of list) {
    if (typeof item === 'string' && PERMISSIONS.includes(item) && !out.includes(item)) out.push(item);
  }
  return out;
}

function normalizeInclude(raw) {
  const base = { models: true, providers: true, days: true };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  for (const key of Object.keys(base)) {
    if (typeof raw[key] === 'boolean') base[key] = raw[key];
  }
  return base;
}

function defaultPublicAnalytics() {
  return {
    enabled: false,
    slug: null,
    include: normalizeInclude(null),
    updatedAt: null,
  };
}

function normalizeAccount(account) {
  if (!account || typeof account !== 'object' || Array.isArray(account)) return account;
  if (!account.publicAnalytics || typeof account.publicAnalytics !== 'object') {
    account.publicAnalytics = defaultPublicAnalytics();
  } else {
    account.publicAnalytics.include = normalizeInclude(account.publicAnalytics.include);
    account.publicAnalytics.enabled = account.publicAnalytics.enabled === true;
    if (typeof account.publicAnalytics.slug !== 'string' || !PUBLIC_SLUG_RE.test(account.publicAnalytics.slug)) {
      account.publicAnalytics.slug = null;
    }
  }
  if (!account.devices || typeof account.devices !== 'object' || Array.isArray(account.devices)) account.devices = {};
  if (!account.byokConnections || typeof account.byokConnections !== 'object' || Array.isArray(account.byokConnections)) {
    account.byokConnections = {};
  }
  return account;
}

function publicDevice(binding) {
  return {
    deviceId: binding.deviceId,
    name: binding.name,
    publicKey: binding.publicKey,
    platform: binding.platform || 'unknown',
    role: binding.role || 'owner',
    permissions: Array.isArray(binding.permissions) ? [...binding.permissions] : [],
    teamId: binding.teamId || null,
    boundAt: binding.boundAt || null,
    lastSeenAt: binding.lastSeenAt || null,
    revokedAt: binding.revokedAt || null,
    revokedReason: binding.revokedReason || null,
    replacedBy: binding.replacedBy || null,
  };
}

function connectionStatus(conn, nowMs) {
  if (conn.confirmedAt) {
    if (conn.confirmExpiresAt && Date.parse(conn.confirmExpiresAt) > nowMs) return 'confirmed';
    return 'expired';
  }
  if (conn.expiresAt && Date.parse(conn.expiresAt) <= nowMs) return 'expired';
  return 'pending';
}

function publicConnection(conn, nowMs) {
  const status = connectionStatus(conn, nowMs);
  return {
    id: conn.id,
    client: conn.client,
    deviceId: conn.deviceId,
    keyId: conn.keyId || null,
    keyLabel: conn.keyLabel || null,
    status,
    createdAt: conn.createdAt,
    expiresAt: conn.confirmedAt ? conn.confirmExpiresAt : conn.expiresAt,
    confirmedAt: conn.confirmedAt || null,
    confirmedVia: conn.confirmedVia || null,
    codeReady: Boolean(conn.codeHash && conn.codeExpiresAt && Date.parse(conn.codeExpiresAt) > nowMs),
    codeExpiresAt: conn.codeHash && conn.codeExpiresAt && Date.parse(conn.codeExpiresAt) > nowMs ? conn.codeExpiresAt : null,
  };
}

function publicAnalyticsView(account) {
  const settings = account.publicAnalytics || defaultPublicAnalytics();
  return {
    enabled: settings.enabled === true,
    slug: settings.slug || null,
    include: normalizeInclude(settings.include),
    updatedAt: settings.updatedAt || null,
    path: settings.enabled && settings.slug ? `/api/public/analytics/${settings.slug}` : null,
  };
}

export class AccountStore {
  constructor({ home, now = () => Date.now() } = {}) {
    if (typeof home !== 'string' || !home) {
      throw new AccountError('Не задан каталог данных аккаунтов', 'ACCOUNT_NO_HOME', 500);
    }
    this.home = home;
    this.now = now;
  }

  get file() {
    return path.join(this.home, 'accounts.json');
  }

  _now() {
    const value = this.now();
    return Number.isFinite(value) ? value : Date.now();
  }

  _empty() {
    return { schemaVersion: ACCOUNT_SCHEMA_VERSION, accounts: {}, sessions: {} };
  }

  _load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return this._empty();
      throw new AccountError('Не удалось прочитать файл аккаунтов', 'ACCOUNT_IO', 500);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AccountError('Файл аккаунтов повреждён: некорректный JSON', 'ACCOUNT_INVALID', 500);
    }
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== ACCOUNT_SCHEMA_VERSION) {
      throw new AccountError('Файл аккаунтов повреждён или неизвестная версия', 'ACCOUNT_INVALID', 500);
    }
    if (!parsed.accounts || typeof parsed.accounts !== 'object' || Array.isArray(parsed.accounts)) parsed.accounts = {};
    if (!parsed.sessions || typeof parsed.sessions !== 'object' || Array.isArray(parsed.sessions)) parsed.sessions = {};
    for (const [id, account] of Object.entries(parsed.accounts)) {
      if (!account || typeof account !== 'object' || account.id !== id) {
        delete parsed.accounts[id];
        continue;
      }
      normalizeAccount(account);
    }
    return parsed;
  }

  _save(data) {
    writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`, 0o600);
  }

  _findByLogin(data, login) {
    const normalized = String(login || '').trim().toLowerCase();
    for (const account of Object.values(data.accounts)) {
      if (String(account.login || '').toLowerCase() === normalized) return account;
    }
    return null;
  }

  _createSession(data, account, deviceId = null) {
    const nowMs = this._now();
    const token = `${SESSION_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
    const record = {
      id: newSessionId(),
      accountId: account.id,
      deviceId: deviceId && isValidDeviceId(deviceId) ? deviceId : null,
      createdAt: iso(nowMs),
      expiresAt: iso(nowMs + SESSION_TTL_MS),
      lastSeenAt: iso(nowMs),
      revokedAt: null,
    };
    data.sessions[sha256Hex(token)] = record;
    // Ограничиваем число сессий на аккаунт: самые старые отзываются.
    const own = Object.values(data.sessions)
      .filter((s) => s.accountId === account.id && !s.revokedAt)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    while (own.length > 50) {
      own.shift().revokedAt = iso(nowMs);
    }
    return { token, session: { id: record.id, deviceId: record.deviceId, createdAt: record.createdAt, expiresAt: record.expiresAt } };
  }

  _touchSession(data, sessionRecord) {
    const nowMs = this._now();
    const last = Date.parse(sessionRecord.lastSeenAt || 0);
    if (!Number.isFinite(last) || nowMs - last > 60_000) {
      sessionRecord.lastSeenAt = iso(nowMs);
      return true;
    }
    return false;
  }

  _accountView(account) {
    const nowMs = this._now();
    return {
      id: account.id,
      login: account.login,
      displayName: account.displayName || '',
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      devices: Object.values(account.devices).map(publicDevice),
      publicAnalytics: publicAnalyticsView(account),
      byokConnections: Object.values(account.byokConnections)
        .map((conn) => publicConnection(conn, nowMs))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    };
  }

  _sessionAuth(data, token) {
    if (typeof token !== 'string' || !/^byokacc_[0-9a-f]{64}$/.test(token)) {
      throw new AccountError('Требуется вход в аккаунт', 'ACCOUNT_UNAUTHORIZED', 401);
    }
    const hash = sha256Hex(token);
    const session = data.sessions[hash];
    if (!session || session.revokedAt || Date.parse(session.expiresAt) <= this._now()) {
      throw new AccountError('Сессия недействительна или истекла. Войдите снова.', 'ACCOUNT_UNAUTHORIZED', 401);
    }
    const account = data.accounts[session.accountId];
    if (!account) throw new AccountError('Аккаунт не найден', 'ACCOUNT_UNAUTHORIZED', 401);
    return { session, account };
  }

  _checkLock(account) {
    const lockedUntil = account.lockedUntil ? Date.parse(account.lockedUntil) : 0;
    if (lockedUntil && lockedUntil > this._now()) {
      const seconds = Math.max(1, Math.ceil((lockedUntil - this._now()) / 1000));
      throw new AccountError(`Слишком много попыток входа. Повторите через ${seconds} с.`, 'ACCOUNT_LOCKED', 429);
    }
    if (lockedUntil && lockedUntil <= this._now()) {
      account.lockedUntil = null;
      account.failedAttempts = 0;
    }
  }

  _registerFailure(account) {
    account.failedAttempts = (account.failedAttempts || 0) + 1;
    if (account.failedAttempts >= MAX_FAILED_ATTEMPTS) {
      account.lockedUntil = iso(this._now() + LOCK_MS);
      account.failedAttempts = 0;
    }
  }

  /* ------------------------------- Аккаунты ------------------------------ */

  register({ login, password, displayName = '' } = {}) {
    const cleanLogin = normalizeLogin(login);
    validatePassword(password);
    const name = cleanDisplayName(displayName);
    const data = this._load();
    if (Object.keys(data.accounts).length >= MAX_ACCOUNTS) {
      throw new AccountError('Достигнут лимит аккаунтов на этом устройстве', 'ACCOUNT_LIMIT', 409);
    }
    if (this._findByLogin(data, cleanLogin)) {
      throw new AccountError('Логин уже занят', 'ACCOUNT_LOGIN_TAKEN', 409);
    }
    const nowMs = this._now();
    const account = {
      id: newAccountId(),
      login: cleanLogin,
      displayName: name,
      password: hashPassword(password),
      createdAt: iso(nowMs),
      updatedAt: iso(nowMs),
      failedAttempts: 0,
      lockedUntil: null,
      devices: {},
      publicAnalytics: defaultPublicAnalytics(),
      byokConnections: {},
    };
    data.accounts[account.id] = account;
    const session = this._createSession(data, account);
    this._save(data);
    return { account: this._accountView(account), session };
  }

  login({ login, password, deviceId = null } = {}) {
    const rawLogin = typeof login === 'string' ? login.trim() : '';
    const data = this._load();
    const account = this._findByLogin(data, rawLogin);
    if (!account) {
      // Не раскрываем, существует ли логин.
      throw new AccountError('Неверный логин или пароль', 'ACCOUNT_INVALID_CREDENTIALS', 401);
    }
    this._checkLock(account);
    const ok = typeof password === 'string' && verifyPassword(password, account.password);
    if (!ok) {
      this._registerFailure(account);
      this._save(data);
      throw new AccountError('Неверный логин или пароль', 'ACCOUNT_INVALID_CREDENTIALS', 401);
    }
    account.failedAttempts = 0;
    account.lockedUntil = null;
    const session = this._createSession(data, account, deviceId);
    if (deviceId && account.devices[deviceId] && !account.devices[deviceId].revokedAt) {
      account.devices[deviceId].lastSeenAt = iso(this._now());
    }
    this._save(data);
    return { account: this._accountView(account), session };
  }

  authenticate(token) {
    const data = this._load();
    const { session, account } = this._sessionAuth(data, token);
    if (this._touchSession(data, session)) this._save(data);
    return {
      account: this._accountView(account),
      session: {
        id: session.id,
        deviceId: session.deviceId,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
      },
    };
  }

  logout(token) {
    const data = this._load();
    const { session } = this._sessionAuth(data, token);
    session.revokedAt = iso(this._now());
    this._save(data);
    return { ok: true };
  }

  listSessions(token) {
    const data = this._load();
    const { session: current, account } = this._sessionAuth(data, token);
    const nowMs = this._now();
    const sessions = Object.values(data.sessions)
      .filter((s) => s.accountId === account.id)
      .map((s) => ({
        id: s.id,
        deviceId: s.deviceId || null,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt || null,
        expiresAt: s.expiresAt,
        current: s.id === current.id,
        active: !s.revokedAt && Date.parse(s.expiresAt) > nowMs,
      }))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return { sessions };
  }

  revokeSession(token, sessionId) {
    const data = this._load();
    const { session: current, account } = this._sessionAuth(data, token);
    const target = Object.values(data.sessions).find((s) => s.accountId === account.id && s.id === sessionId);
    if (!target) throw new AccountError('Сессия не найдена', 'ACCOUNT_SESSION_NOT_FOUND', 404);
    target.revokedAt = iso(this._now());
    this._save(data);
    return { revoked: sessionId, current: target.id === current.id };
  }

  updateProfile(token, { displayName } = {}) {
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    if (displayName !== undefined) account.displayName = cleanDisplayName(displayName);
    account.updatedAt = iso(this._now());
    this._save(data);
    return { account: this._accountView(account) };
  }

  changePassword(token, { currentPassword, newPassword } = {}) {
    const data = this._load();
    const { session: current, account } = this._sessionAuth(data, token);
    this._checkLock(account);
    if (typeof currentPassword !== 'string' || !verifyPassword(currentPassword, account.password)) {
      this._registerFailure(account);
      this._save(data);
      throw new AccountError('Текущий пароль неверен', 'ACCOUNT_INVALID_CREDENTIALS', 401);
    }
    validatePassword(newPassword);
    account.password = hashPassword(newPassword);
    account.updatedAt = iso(this._now());
    const nowMs = this._now();
    let revoked = 0;
    for (const s of Object.values(data.sessions)) {
      if (s.accountId === account.id && s.id !== current.id && !s.revokedAt) {
        s.revokedAt = iso(nowMs);
        revoked += 1;
      }
    }
    this._save(data);
    return { ok: true, revokedSessions: revoked };
  }

  /* ------------------------------- Устройства ---------------------------- */

  bindDevice(token, device, { team = null } = {}) {
    const clean = cleanDevice(device);
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    const nowMs = this._now();
    const member = team && Array.isArray(team.members)
      ? team.members.find((m) => m.deviceId === clean.deviceId && !m.revokedAt)
      : null;
    const role = member ? cleanRole(member.role) : 'owner';
    const permissions = member ? cleanPermissions(member.permissions) : [...PERMISSIONS];
    const existing = account.devices[clean.deviceId];
    const binding = {
      ...clean,
      role,
      permissions,
      teamId: team && typeof team.id === 'string' ? team.id : null,
      boundAt: existing && existing.boundAt ? existing.boundAt : iso(nowMs),
      lastSeenAt: iso(nowMs),
      revokedAt: null,
      revokedReason: null,
      replacedBy: null,
    };
    account.devices[clean.deviceId] = binding;
    const devices = Object.values(account.devices);
    if (devices.length > 50) {
      // Не даём файлу расти бесконечно: удаляем самые старые отозванные записи.
      const revoked = devices.filter((d) => d.revokedAt).sort((a, b) => Date.parse(a.boundAt) - Date.parse(b.boundAt));
      while (Object.keys(account.devices).length > 50 && revoked.length) {
        delete account.devices[revoked.shift().deviceId];
      }
    }
    account.updatedAt = iso(nowMs);
    this._save(data);
    return { device: publicDevice(binding), account: this._accountView(account) };
  }

  revokeBoundDevice(token, deviceId, { reason = 'revoked' } = {}) {
    if (!isValidDeviceId(deviceId)) throw new AccountError('Некорректный deviceId', 'ACCOUNT_BAD_DEVICE');
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    const binding = account.devices[deviceId];
    if (!binding) throw new AccountError('Устройство не привязано к аккаунту', 'ACCOUNT_DEVICE_NOT_FOUND', 404);
    const nowMs = this._now();
    if (!binding.revokedAt) {
      binding.revokedAt = iso(nowMs);
      binding.revokedReason = reason;
    }
    let revokedSessions = 0;
    for (const s of Object.values(data.sessions)) {
      if (s.accountId === account.id && s.deviceId === deviceId && !s.revokedAt) {
        s.revokedAt = iso(nowMs);
        revokedSessions += 1;
      }
    }
    account.updatedAt = iso(nowMs);
    this._save(data);
    return { device: publicDevice(binding), revokedSessions, account: this._accountView(account) };
  }

  /**
   * Восстановление потерянного устройства через аккаунт: вход по логину/паролю
   * с нового устройства. Старая привязка отзывается (reason: lost), новая
   * наследует роль/права/teamId; если потерянное устройство было в команде,
   * TeamStore заменяет его новым (владение сохраняется).
   */
  recoverDevice({ login, password, lostDeviceId, newDevice, teamStore = null } = {}) {
    const data = this._load();
    const account = this._findByLogin(data, login);
    if (!account) throw new AccountError('Неверный логин или пароль', 'ACCOUNT_INVALID_CREDENTIALS', 401);
    this._checkLock(account);
    const ok = typeof password === 'string' && verifyPassword(password, account.password);
    if (!ok) {
      this._registerFailure(account);
      this._save(data);
      throw new AccountError('Неверный логин или пароль', 'ACCOUNT_INVALID_CREDENTIALS', 401);
    }
    if (!isValidDeviceId(lostDeviceId)) throw new AccountError('Некорректный потерянный deviceId', 'ACCOUNT_BAD_DEVICE');
    const lost = account.devices[lostDeviceId];
    if (!lost) throw new AccountError('Потерянное устройство не привязано к аккаунту', 'ACCOUNT_DEVICE_NOT_FOUND', 404);
    const cleanNew = cleanDevice(newDevice);
    if (cleanNew.deviceId === lostDeviceId) {
      throw new AccountError('Новое устройство должно отличаться от потерянного', 'ACCOUNT_BAD_DEVICE');
    }
    const nowMs = this._now();
    const nowIso = iso(nowMs);
    lost.revokedAt = nowIso;
    lost.revokedReason = 'lost';
    lost.replacedBy = cleanNew.deviceId;
    let revokedSessions = 0;
    for (const s of Object.values(data.sessions)) {
      if (s.accountId === account.id && s.deviceId === lostDeviceId && !s.revokedAt) {
        s.revokedAt = nowIso;
        revokedSessions += 1;
      }
    }
    const replacement = {
      ...cleanNew,
      role: lost.role || 'owner',
      permissions: Array.isArray(lost.permissions) ? [...lost.permissions] : [...PERMISSIONS],
      teamId: lost.teamId || null,
      boundAt: nowIso,
      lastSeenAt: nowIso,
      revokedAt: null,
      revokedReason: null,
      replacedBy: null,
    };
    account.devices[cleanNew.deviceId] = replacement;
    account.failedAttempts = 0;
    account.lockedUntil = null;
    account.updatedAt = nowIso;

    let teamRestored = false;
    let teamError = null;
    if (teamStore && typeof teamStore.recoverDeviceFromAccount === 'function') {
      try {
        const result = teamStore.recoverDeviceFromAccount({ lostDeviceId, newDevice: cleanNew });
        teamRestored = Boolean(result && result.restored);
        if (teamRestored && result.team && typeof result.team.id === 'string') {
          replacement.teamId = result.team.id;
          replacement.role = result.member && result.member.role ? result.member.role : replacement.role;
          replacement.permissions = result.member && Array.isArray(result.member.permissions)
            ? cleanPermissions(result.member.permissions)
            : replacement.permissions;
        }
      } catch (err) {
        if (!(err instanceof TeamError)) throw err;
        teamError = err.code || 'TEAM_ERROR';
      }
    }
    const session = this._createSession(data, account, cleanNew.deviceId);
    this._save(data);
    return {
      account: this._accountView(account),
      session,
      recovered: {
        lostDeviceId,
        newDeviceId: cleanNew.deviceId,
        role: replacement.role,
        permissions: [...replacement.permissions],
        teamId: replacement.teamId || null,
        teamRestored,
        teamError,
        revokedSessions,
      },
    };
  }

  /* ----------------------------- BYOK-подтверждение ----------------------- */

  _findAccountForDevice(data, deviceId) {
    for (const account of Object.values(data.accounts)) {
      for (const binding of Object.values(account.devices)) {
        if (binding.deviceId === deviceId && !binding.revokedAt) return account;
      }
    }
    return null;
  }

  /**
   * Интеграция (Hermes и др.) просит подтвердить подключение BYOK-ключа к
   * аккаунту. Запрос создаётся без сессии (по ключу хаба/устройству), код
   * выдаёт только владелец в профиле (сессия), подтвердить можно кодом или
   * кнопкой в профиле.
   */
  requestByokConnection({ deviceId, client = 'other', keyId = null, keyLabel = null } = {}) {
    if (!isValidDeviceId(deviceId)) throw new AccountError('Некорректный deviceId', 'ACCOUNT_BAD_DEVICE');
    const cleanClient = String(client || 'other').trim().slice(0, 32) || 'other';
    const data = this._load();
    const account = this._findAccountForDevice(data, deviceId);
    if (!account) return { required: false, reason: 'no-account', status: 'unverified' };
    const nowMs = this._now();
    for (const conn of Object.values(account.byokConnections)) {
      if (conn.deviceId !== deviceId || conn.client !== cleanClient) continue;
      if ((conn.keyId || null) !== (keyId || null) && keyLabel && conn.keyLabel !== keyLabel) continue;
      const status = connectionStatus(conn, nowMs);
      if (status === 'confirmed' || status === 'pending') {
        if (status === 'pending') {
          conn.expiresAt = iso(nowMs + BYOK_REQUEST_TTL_MS);
          this._save(data);
        }
        return { required: true, connection: publicConnection(conn, nowMs), status };
      }
    }
    const conn = {
      id: newConnectionId(),
      accountId: account.id,
      deviceId,
      client: cleanClient,
      keyId: typeof keyId === 'string' ? keyId.slice(0, 80) : null,
      keyLabel: typeof keyLabel === 'string' ? keyLabel.trim().slice(0, 80) : null,
      status: 'pending',
      createdAt: iso(nowMs),
      expiresAt: iso(nowMs + BYOK_REQUEST_TTL_MS),
      codeHash: null,
      codeSalt: null,
      codeExpiresAt: null,
      codeUsedAt: null,
      codeAttempts: 0,
      confirmedAt: null,
      confirmExpiresAt: null,
      confirmedVia: null,
    };
    account.byokConnections[conn.id] = conn;
    account.updatedAt = iso(nowMs);
    this._save(data);
    return { required: true, connection: publicConnection(conn, nowMs), status: 'pending' };
  }

  listByokConnections(token) {
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    const nowMs = this._now();
    return {
      connections: Object.values(account.byokConnections)
        .map((conn) => publicConnection(conn, nowMs))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    };
  }

  _ownedConnection(data, account, requestId) {
    const conn = account.byokConnections[requestId];
    if (!conn) throw new AccountError('Запрос подтверждения не найден', 'ACCOUNT_CONFIRM_NOT_FOUND', 404);
    return conn;
  }

  issueByokCode(token, requestId) {
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    const conn = this._ownedConnection(data, account, requestId);
    const nowMs = this._now();
    const status = connectionStatus(conn, nowMs);
    if (status !== 'pending') {
      throw new AccountError(
        status === 'confirmed' ? 'Подключение уже подтверждено' : 'Запрос подтверждения истёк',
        status === 'confirmed' ? 'ACCOUNT_ALREADY_CONFIRMED' : 'ACCOUNT_CONFIRM_EXPIRED',
        409,
      );
    }
    const code = crypto.randomInt(0, 100_000_000).toString().padStart(8, '0');
    const salt = crypto.randomBytes(16);
    conn.codeSalt = salt.toString('hex');
    conn.codeHash = scryptHash(code, salt).toString('hex');
    conn.codeExpiresAt = iso(nowMs + BYOK_CODE_TTL_MS);
    conn.codeUsedAt = null;
    conn.codeAttempts = 0;
    conn.expiresAt = iso(nowMs + BYOK_REQUEST_TTL_MS);
    account.updatedAt = iso(nowMs);
    this._save(data);
    return { requestId: conn.id, code, expiresAt: conn.codeExpiresAt, connection: publicConnection(conn, nowMs) };
  }

  approveByokInProfile(token, requestId) {
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    const conn = this._ownedConnection(data, account, requestId);
    const nowMs = this._now();
    const status = connectionStatus(conn, nowMs);
    if (status === 'confirmed') return { connection: publicConnection(conn, nowMs) };
    if (status === 'expired') throw new AccountError('Запрос подтверждения истёк', 'ACCOUNT_CONFIRM_EXPIRED', 409);
    conn.confirmedAt = iso(nowMs);
    conn.confirmExpiresAt = iso(nowMs + BYOK_CONFIRM_TTL_MS);
    conn.confirmedVia = 'profile';
    conn.codeHash = null;
    conn.codeSalt = null;
    conn.codeExpiresAt = null;
    conn.codeAttempts = 0;
    account.updatedAt = iso(nowMs);
    this._save(data);
    return { connection: publicConnection(conn, nowMs) };
  }

  confirmByokCode({ requestId, code } = {}) {
    const data = this._load();
    const nowMs = this._now();
    if (typeof requestId !== 'string' || !/^conn_[0-9a-f]{16}$/.test(requestId)) {
      throw new AccountError('Некорректный id запроса', 'ACCOUNT_CONFIRM_NOT_FOUND', 404);
    }
    let found = null;
    for (const account of Object.values(data.accounts)) {
      if (account.byokConnections[requestId]) {
        found = { account, conn: account.byokConnections[requestId] };
        break;
      }
    }
    if (!found) throw new AccountError('Запрос подтверждения не найден', 'ACCOUNT_CONFIRM_NOT_FOUND', 404);
    const { account, conn } = found;
    const status = connectionStatus(conn, nowMs);
    if (status === 'confirmed') return { connection: publicConnection(conn, nowMs), account: { id: account.id, login: account.login, displayName: account.displayName } };
    if (status === 'expired') throw new AccountError('Запрос подтверждения истёк', 'ACCOUNT_CONFIRM_EXPIRED', 409);
    if (!conn.codeHash || !conn.codeSalt || !conn.codeExpiresAt || Date.parse(conn.codeExpiresAt) <= nowMs) {
      throw new AccountError('Код не выдан или истёк. Создайте новый код в профиле.', 'ACCOUNT_CODE_EXPIRED', 409);
    }
    if (typeof code !== 'string' || !/^\d{8}$/.test(code)) {
      throw new AccountError('Код подтверждения: 8 цифр', 'ACCOUNT_BAD_CODE', 400);
    }
    const salt = Buffer.from(conn.codeSalt, 'hex');
    const expected = Buffer.from(conn.codeHash, 'hex');
    const actual = scryptHash(code, salt);
    const ok = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    if (!ok) {
      conn.codeAttempts = (conn.codeAttempts || 0) + 1;
      if (conn.codeAttempts >= BYOK_CODE_MAX_ATTEMPTS) {
        conn.codeHash = null;
        conn.codeSalt = null;
        conn.codeExpiresAt = null;
        conn.codeAttempts = 0;
        this._save(data);
        throw new AccountError('Слишком много неверных кодов. Создайте новый код в профиле.', 'ACCOUNT_CODE_LOCKED', 429);
      }
      this._save(data);
      throw new AccountError('Неверный код подтверждения', 'ACCOUNT_BAD_CODE', 401);
    }
    conn.confirmedAt = iso(nowMs);
    conn.confirmExpiresAt = iso(nowMs + BYOK_CONFIRM_TTL_MS);
    conn.confirmedVia = 'code';
    conn.codeUsedAt = iso(nowMs);
    conn.codeHash = null;
    conn.codeSalt = null;
    conn.codeExpiresAt = null;
    conn.codeAttempts = 0;
    account.updatedAt = iso(nowMs);
    this._save(data);
    return { connection: publicConnection(conn, nowMs), account: { id: account.id, login: account.login, displayName: account.displayName } };
  }

  cancelByokConnection(token, requestId) {
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    const conn = this._ownedConnection(data, account, requestId);
    delete account.byokConnections[requestId];
    account.updatedAt = iso(this._now());
    this._save(data);
    return { removed: requestId };
  }

  /* --------------------------- Публичная аналитика ------------------------ */

  getPublicAnalytics(token) {
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    return { publicAnalytics: publicAnalyticsView(account) };
  }

  setPublicAnalytics(token, { enabled, include } = {}) {
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    const settings = account.publicAnalytics || defaultPublicAnalytics();
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') throw new AccountError('enabled должен быть true или false', 'ACCOUNT_BAD_SETTINGS');
      settings.enabled = enabled;
    }
    if (include !== undefined) {
      if (!include || typeof include !== 'object' || Array.isArray(include)) {
        throw new AccountError('include должен быть объектом', 'ACCOUNT_BAD_SETTINGS');
      }
      for (const key of ['models', 'providers', 'days']) {
        if (include[key] !== undefined && typeof include[key] !== 'boolean') {
          throw new AccountError(`include.${key} должен быть true или false`, 'ACCOUNT_BAD_SETTINGS');
        }
      }
      settings.include = normalizeInclude({ ...settings.include, ...include });
    }
    if (settings.enabled && !settings.slug) settings.slug = newPublicSlug();
    settings.updatedAt = iso(this._now());
    account.publicAnalytics = settings;
    account.updatedAt = settings.updatedAt;
    this._save(data);
    return { publicAnalytics: publicAnalyticsView(account) };
  }

  rotatePublicAnalyticsSlug(token) {
    const data = this._load();
    const { account } = this._sessionAuth(data, token);
    const settings = account.publicAnalytics || defaultPublicAnalytics();
    settings.slug = newPublicSlug();
    settings.updatedAt = iso(this._now());
    account.publicAnalytics = settings;
    this._save(data);
    return { publicAnalytics: publicAnalyticsView(account) };
  }

  findPublicAnalytics(slug) {
    if (typeof slug !== 'string' || !PUBLIC_SLUG_RE.test(slug)) return null;
    const data = this._load();
    for (const account of Object.values(data.accounts)) {
      const settings = account.publicAnalytics;
      if (settings && settings.enabled === true && settings.slug === slug) {
        return {
          account: { id: account.id, displayName: account.displayName || '' },
          settings: {
            enabled: true,
            slug: settings.slug,
            include: normalizeInclude(settings.include),
            updatedAt: settings.updatedAt || null,
          },
        };
      }
    }
    return null;
  }

  /** Безопасная сводка для CLI/диагностики (без секретов). */
  summary() {
    const data = this._load();
    const nowMs = this._now();
    return {
      accounts: Object.values(data.accounts).map((account) => ({
        id: account.id,
        login: account.login,
        displayName: account.displayName || '',
        devices: Object.values(account.devices).map(publicDevice),
        publicAnalytics: publicAnalyticsView(account),
        byokConnections: Object.values(account.byokConnections).map((conn) => publicConnection(conn, nowMs)),
      })),
      activeSessions: Object.values(data.sessions).filter((s) => !s.revokedAt && Date.parse(s.expiresAt) > nowMs).length,
    };
  }
}
