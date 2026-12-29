import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TeamStore } from './team.mjs';
import { signData } from './device-identity.mjs';
import { parseUsageRange } from './usage-report.mjs';
import {
  buildLocalAnalyticsSnapshot, mergeAnalyticsDevices, aggregateAnalyticsDevices,
  ANALYTICS_SYNC_SCHEMA, emptyAnalyticsDevices,
} from './analytics-sync.mjs';
import { CloudTeamSync, deriveTeamKey } from './cloud-teams.mjs';
import { buildPersonalSnapshot, mergePersonalSnapshots, applyPersonalSnapshot } from './cloud-personal.mjs';

/** Облачный клиент BYOK Dock (v0.23.2): аккаунт, устройства и зашифрованная синхронизация. */

export const DEFAULT_CLOUD_URL = 'https://api.byokdock.ru';
export const CLOUD_CLIENT_VERSION = '0.23.2';
const CLOUD_FILE = 'cloud.json';
const REQUEST_TIMEOUT_MS = 15_000;
const PREFS_KEYS = ['theme', 'accent', 'zoom'];

export class CloudClientError extends Error {
  constructor(message, code = 'CLOUD_ERROR', status = 0) {
    super(message);
    this.name = 'CloudClientError';
    this.code = code;
    this.status = status;
  }
}

const RESERVED_NICKS = new Set([
  'admin', 'administrator', 'root', 'support', 'help', 'byokdock', 'byok-dock',
  'system', 'moderator', 'mod', 'owner', 'official', 'security', 'api', 'www',
  'mail', 'work', 'login', 'register', 'account', 'accounts', 'null', 'undefined',
]);

/** Быстрая проверка до запроса; окончательно ник проверяет сервер. */
export function validateCloudNick(raw) {
  if (typeof raw !== 'string') throw new CloudClientError('Ник: от 3 до 32 символов (буквы, цифры, . _ -)', 'NICK_INVALID', 400);
  const nick = raw.trim();
  if (nick.length < 3 || nick.length > 32) throw new CloudClientError('Ник: от 3 до 32 символов', 'NICK_INVALID', 400);
  if (/[\u0000-\u001f\u007f\s]/.test(nick)) throw new CloudClientError('Ник не может содержать пробелы и управляющие символы', 'NICK_INVALID', 400);
  if (nick.includes('@')) throw new CloudClientError('Ник не может быть похож на почту: символ @ запрещён', 'NICK_EMAIL_LIKE', 400);
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nick) || /\S+@\S+\.\S+/.test(nick)) throw new CloudClientError('Ник не может быть похож на почту', 'NICK_EMAIL_LIKE', 400);
  if (!/^[\p{L}\p{N}_.-]+$/u.test(nick)) throw new CloudClientError('Ник: только буквы, цифры, точка, дефис и подчёркивание', 'NICK_INVALID', 400);
  if (/^[._-]|[._-]$/.test(nick) || /[._-]{2,}/.test(nick)) throw new CloudClientError('Ник не может начинаться/заканчиваться на . _ - или содержать их подряд', 'NICK_INVALID', 400);
  if (RESERVED_NICKS.has(nick.toLowerCase())) throw new CloudClientError('Этот ник зарезервирован', 'NICK_RESERVED', 400);
  return nick;
}

export function validateCloudPassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
    throw new CloudClientError('Пароль: от 8 до 256 символов', 'PASSWORD_INVALID', 400);
  }
  return password;
}

function cleanServerUrl(raw) {
  let value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) throw new CloudClientError('Укажите адрес сервера синхронизации', 'CLOUD_URL_INVALID', 400);
  let url;
  try { url = new URL(value); } catch { throw new CloudClientError('Некорректный адрес сервера синхронизации', 'CLOUD_URL_INVALID', 400); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new CloudClientError('Адрес сервера должен начинаться с https://', 'CLOUD_URL_INVALID', 400);
  if (url.username || url.password) throw new CloudClientError('В адресе сервера не должно быть логина и пароля', 'CLOUD_URL_INVALID', 400);
  if (url.pathname !== '/' && url.pathname !== '') throw new CloudClientError('Адрес сервера — только схема, хост и порт', 'CLOUD_URL_INVALID', 400);
  if (url.search || url.hash) throw new CloudClientError('В адресе сервера не должно быть параметров', 'CLOUD_URL_INVALID', 400);
  return `${url.protocol}//${url.host}`;
}

function deriveSyncKey(password, accountId) {
  return crypto.scryptSync(String(password), `byokdock-cloud-v1:${accountId}`, 32, {
    N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024,
  });
}

function encryptBundle(bundle, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(bundle), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString('base64url'), ciphertext: Buffer.concat([encrypted, tag]).toString('base64') };
}

function decryptBundle(blob, key) {
  try {
    const iv = Buffer.from(String(blob.iv || ''), 'base64url');
    const raw = Buffer.from(String(blob.ciphertext || ''), 'base64');
    if (iv.length !== 12 || raw.length < 17) throw new Error('bad length');
    const data = raw.subarray(0, raw.length - 16);
    const tag = raw.subarray(raw.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    const value = JSON.parse(plain);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('bad payload');
    return value;
  } catch {
    throw new CloudClientError('Не удалось расшифровать облачный пакет: пароль не подходит или пакет повреждён', 'SYNC_DECRYPT_FAILED', 400);
  }
}

function cleanPreferences(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new CloudClientError('Некорректные настройки', 'PREFS_INVALID', 400);
  const out = {};
  if (Object.hasOwn(patch, 'theme')) {
    if (!['light', 'dark', 'system'].includes(patch.theme)) throw new CloudClientError('Некорректная тема', 'PREFS_INVALID', 400);
    out.theme = patch.theme;
  }
  if (Object.hasOwn(patch, 'accent')) {
    if (!['neutral', 'amber', 'blue', 'mint', 'violet'].includes(patch.accent)) throw new CloudClientError('Некорректный акцент', 'PREFS_INVALID', 400);
    out.accent = patch.accent;
  }
  if (Object.hasOwn(patch, 'zoom')) {
    const zoom = Number(patch.zoom);
    if (!Number.isFinite(zoom) || zoom < 0.8 || zoom > 1.6) throw new CloudClientError('Некорректный масштаб', 'PREFS_INVALID', 400);
    out.zoom = Math.round(zoom * 10) / 10;
  }
  return out;
}

function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function defaultConfig(serverUrl) {
  return {
    schemaVersion: 1,
    serverUrl: serverUrl || DEFAULT_CLOUD_URL,
    token: null,
    account: null,
    session: null,
    devices: [],
    syncKey: null,
    lastVersion: 0,
    lastSyncAt: null,
    lastError: null,
    preferences: null,
    analytics: null,
    gatewayEnabled: false,
    gatewayKeyIds: null,
  };
}

function normalizeGatewayKeyIds(ids) {
  if (!Array.isArray(ids)) return null;
  const out = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

export class CloudClient {
  constructor({ home, now = () => Date.now(), fetchImpl = globalThis.fetch, serverUrl = null } = {}) {
    if (!home) throw new Error('Не задан каталог данных для облачного аккаунта');
    this.home = home;
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.file = path.join(home, CLOUD_FILE);
    this.teamStore = new TeamStore({ home, now });
    this._cloudTeamSync = null;
    this._syncPromise = null;
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* новый файл */ }
    const envUrl = serverUrl || process.env.BYOKDOCK_CLOUD_URL || null;
    this.config = { ...defaultConfig(envUrl), ...(parsed && typeof parsed === 'object' ? parsed : {}) };
    if (envUrl) this.config.serverUrl = cleanServerUrl(envUrl);
    try { this.config.serverUrl = cleanServerUrl(this.config.serverUrl); } catch { this.config.serverUrl = DEFAULT_CLOUD_URL; }
    for (const key of PREFS_KEYS) {
      if (this.config.preferences && !Object.hasOwn(this.config.preferences, key)) delete this.config.preferences[key];
    }
    if (this.config.preferences && typeof this.config.preferences !== 'object') this.config.preferences = null;
    this.config.gatewayKeyIds = normalizeGatewayKeyIds(this.config.gatewayKeyIds);
  }

  _save() {
    writeJsonAtomic(this.file, this.config);
  }

  _teams() {
    if (!this._cloudTeamSync) {
      this._cloudTeamSync = new CloudTeamSync({ client: this, home: this.home, teamStore: this.teamStore, now: this.now });
    }
    return this._cloudTeamSync;
  }

  _device() {
    const identity = this.teamStore.ensureIdentity();
    return {
      deviceId: identity.deviceId,
      publicKey: identity.publicKey,
      privateKey: identity.privateKey,
      name: identity.name,
      platform: identity.platform,
    };
  }

  async _request(pathname, { method = 'GET', body, token = this.config.token, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const base = cleanServerUrl(this.config.serverUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      const headers = { Accept: 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      response = await this.fetchImpl(`${base}${pathname}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') throw new CloudClientError('Сервер синхронизации не ответил вовремя', 'CLOUD_TIMEOUT', 504);
      throw new CloudClientError('Сервер синхронизации недоступен. Проверьте интернет и адрес сервера.', 'CLOUD_UNREACHABLE', 503);
    }
    clearTimeout(timer);
    let payload = null;
    try { payload = await response.json(); } catch { /* ignore */ }
    if (!response.ok) {
      const message = payload && typeof payload.error === 'string' ? payload.error : `Ошибка сервера синхронизации (HTTP ${response.status})`;
      const code = payload && typeof payload.code === 'string' ? payload.code : 'CLOUD_ERROR';
      throw new CloudClientError(message, code, response.status);
    }
    return payload || {};
  }

  _clearSession() {
    this.config.token = null;
    this.config.account = null;
    this.config.session = null;
    this.config.devices = [];
    this.config.syncKey = null;
    this.config.lastVersion = 0;
    this.config.lastSyncAt = null;
    this.config.lastError = null;
    this.config.analytics = null;
  }

  status() {
    const device = this._device();
    const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
    const bound = devices.some((d) => d && d.deviceId === device.deviceId && !d.revokedAt);
    return {
      ok: true,
      serverUrl: this.config.serverUrl,
      defaultServerUrl: DEFAULT_CLOUD_URL,
      platform: 'cloud',
      loggedIn: Boolean(this.config.token && this.config.account),
      account: this.config.account || null,
      session: this.config.session || null,
      devices,
      device: { deviceId: device.deviceId, name: device.name, platform: device.platform, bound },
      sync: {
        lastSyncAt: this.config.lastSyncAt || null,
        lastVersion: Number(this.config.lastVersion) || 0,
        lastError: this.config.lastError || null,
        preferencesUpdatedAt: this.config.preferences && this.config.preferences.updatedAt ? this.config.preferences.updatedAt : null,
      },
      preferences: this.config.preferences || null,
      gatewayEnabled: Boolean(this.config.gatewayEnabled),
      gatewayKeyIds: Array.isArray(this.config.gatewayKeyIds) ? [...this.config.gatewayKeyIds] : null,
    };
  }

  setGatewayEnabled(enabled) {
    this.config.gatewayEnabled = Boolean(enabled);
    this._save();
    return this.status();
  }

  setGatewayKeyIds(ids) {
    if (ids === null || ids === undefined) {
      this.config.gatewayKeyIds = null;
    } else if (Array.isArray(ids)) {
      this.config.gatewayKeyIds = normalizeGatewayKeyIds(ids);
    } else {
      throw new CloudClientError('Список ключей облачного шлюза должен быть массивом строк', 'GATEWAY_KEYS_INVALID', 400);
    }
    this._save();
    return this.status();
  }

  setServerUrl(raw) {
    const url = cleanServerUrl(raw);
    if (url !== this.config.serverUrl) {
      if (this.config.token) {
        this.config.serverUrl = url;
        this._clearSession();
      } else {
        this.config.serverUrl = url;
      }
      this._save();
    }
    return this.status();
  }

  async _bindCurrentDevice() {
    const device = this._device();
    const challenge = await this._request('/v1/devices/challenge', {
      method: 'POST',
      body: { deviceId: device.deviceId, publicKey: device.publicKey },
    });
    const signature = signData(device.publicKey, device.privateKey, challenge.payload);
    const result = await this._request('/v1/devices/bind', {
      method: 'POST',
      body: {
        challengeId: challenge.challengeId,
        deviceId: device.deviceId,
        publicKey: device.publicKey,
        name: device.name,
        platform: device.platform,
        signature,
      },
    });
    const devices = await this._request('/v1/devices');
    this.config.devices = Array.isArray(devices.devices) ? devices.devices : this.config.devices;
    this._save();
    return result.device;
  }

  async register({ nick, password, passwordConfirm } = {}) {
    const cleanNick = validateCloudNick(nick);
    validateCloudPassword(password);
    if (passwordConfirm !== undefined && password !== passwordConfirm) {
      throw new CloudClientError('Пароли не совпадают', 'PASSWORD_MISMATCH', 400);
    }
    const result = await this._request('/v1/account/register', { method: 'POST', token: null, body: { nick: cleanNick, password } });
    this.config.token = result.session.token;
    this.config.account = result.account;
    this.config.session = { id: result.session.session?.id || null, createdAt: result.session.session?.createdAt || null, expiresAt: result.session.session?.expiresAt || null };
    this.config.syncKey = deriveSyncKey(password, result.account.id).toString('base64');
    this.config.lastVersion = 0;
    this.config.lastSyncAt = null;
    this.config.lastError = null;
    this._save();
    let bindWarning = null;
    try { await this._bindCurrentDevice(); } catch (err) { bindWarning = err && err.message ? err.message : 'Не удалось привязать устройство'; }
    return { ...this.status(), recoveryCodes: result.recoveryCodes || [], bindWarning };
  }

  async login({ nick, password } = {}) {
    const nickValue = typeof nick === 'string' ? nick.trim() : '';
    if (!nickValue || typeof password !== 'string' || !password) throw new CloudClientError('Введите ник и пароль', 'LOGIN_REQUIRED', 400);
    const device = this._device();
    const result = await this._request('/v1/account/login', {
      method: 'POST', token: null, body: { nick: nickValue, password, deviceId: device.deviceId },
    });
    this.config.token = result.session.token;
    this.config.account = result.account;
    this.config.session = { id: result.session.session?.id || null, createdAt: result.session.session?.createdAt || null, expiresAt: result.session.session?.expiresAt || null };
    this.config.syncKey = deriveSyncKey(password, result.account.id).toString('base64');
    this.config.lastVersion = 0;
    this.config.lastError = null;
    this._save();
    let bindWarning = null;
    try { await this._bindCurrentDevice(); } catch (err) { bindWarning = err && err.message ? err.message : 'Не удалось привязать устройство'; }
    try { await this.syncNow(); } catch (err) { this.config.lastError = err && err.message ? err.message : 'Синхронизация не удалась'; this._save(); }
    return { ...this.status(), bindWarning };
  }

  async recover({ nick, recoveryCode, newPassword } = {}) {
    validateCloudPassword(newPassword);
    const result = await this._request('/v1/account/recover', {
      method: 'POST', token: null, body: { nick: String(nick || '').trim(), recoveryCode: String(recoveryCode || '').trim(), newPassword },
    });
    this.config.token = result.session.token;
    this.config.account = result.account;
    this.config.session = { id: result.session.session?.id || null, createdAt: result.session.session?.createdAt || null, expiresAt: result.session.session?.expiresAt || null };
    this.config.syncKey = deriveSyncKey(newPassword, result.account.id).toString('base64');
    this.config.lastVersion = 0;
    this.config.lastError = null;
    this._save();
    let bindWarning = null;
    try { await this._bindCurrentDevice(); } catch (err) { bindWarning = err && err.message ? err.message : null; }
    let cloudReset = false;
    try {
      const remote = await this._request('/v1/sync/account');
      const baseVersion = remote.blob ? remote.blob.version : 0;
      const deviceId = this._device().deviceId;
      const localSnapshot = buildLocalAnalyticsSnapshot({ home: this.home, deviceId, now: this.now });
      const localDevices = mergeAnalyticsDevices({}, localSnapshot, { deviceId, now: this.now }).devices;
      const personal = buildPersonalSnapshot({ home: this.home, now: this.now, deviceId });
      const bundle = this._buildBundle({ analyticsDevices: localDevices, personal });
      if (localSnapshot && localSnapshot.totals && localSnapshot.totals.requests > 0) {
        this.config.analytics = { schemaVersion: ANALYTICS_SYNC_SCHEMA, devices: localDevices };
      }
      const encrypted = encryptBundle(bundle, Buffer.from(this.config.syncKey, 'base64'));
      const put = await this._request('/v1/sync/account', { method: 'PUT', body: { baseVersion, ...encrypted } });
      this.config.lastVersion = put.version;
      this.config.lastSyncAt = new Date(this.now()).toISOString();
      cloudReset = Boolean(remote.blob);
      this._save();
    } catch (err) {
      this.config.lastError = err && err.message ? err.message : 'Не удалось создать облачный пакет';
      this._save();
    }
    return { ...this.status(), recoveryCodes: result.recoveryCodes || [], bindWarning, cloudReset };
  }

  async refresh() {
    if (!this.config.token) return this.status();
    try {
      const me = await this._request('/v1/account/me');
      if (me.account) this.config.account = me.account;
      if (me.session) this.config.session = me.session;
      if (Array.isArray(me.devices)) this.config.devices = me.devices;
      this.config.lastError = null;
      this._save();
    } catch (err) {
      if (err && (err.status === 401 || err.code === 'AUTH_INVALID')) {
        this._clearSession();
        this._save();
        return { ...this.status(), authExpired: true, error: err.message };
      }
      this.config.lastError = err && err.message ? err.message : 'Не удалось обновить аккаунт';
      this._save();
      throw err;
    }
    return this.status();
  }

  async logout() {
    if (this.config.token) {
      try { await this._request('/v1/account/logout', { method: 'POST' }); } catch { /* сессию всё равно забываем локально */ }
    }
    this._clearSession();
    this._save();
    return this.status();
  }

  async listSessions() {
    const result = await this._request('/v1/account/sessions');
    return { sessions: Array.isArray(result.sessions) ? result.sessions : [] };
  }

  async revokeSession(sessionId) {
    await this._request(`/v1/account/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    return this.status();
  }

  async listDevices() {
    const result = await this._request('/v1/devices');
    this.config.devices = Array.isArray(result.devices) ? result.devices : [];
    this._save();
    return { devices: this.config.devices };
  }

  async bindDevice() {
    const device = await this._bindCurrentDevice();
    return { ...this.status(), device };
  }

  async revokeDevice(deviceId) {
    await this._request(`/v1/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
    await this.listDevices().catch(() => {});
    return this.status();
  }

  async renameDevice(deviceId, name) {
    await this._request(`/v1/devices/${encodeURIComponent(deviceId)}`, { method: 'PATCH', body: { name } });
    await this.listDevices().catch(() => {});
    return this.status();
  }

  async changePassword({ currentPassword, newPassword } = {}) {
    if (!currentPassword || !newPassword) throw new CloudClientError('Введите текущий и новый пароль', 'PASSWORD_REQUIRED', 400);
    validateCloudPassword(newPassword);
    if (!this.config.token || !this.config.syncKey) throw new CloudClientError('Сначала войдите в аккаунт', 'AUTH_REQUIRED', 401);
    const oldKey = Buffer.from(this.config.syncKey, 'base64');
    let remote = null;
    let oldBundle = null;
    try {
      const res = await this._request('/v1/sync/account');
      remote = res.blob || null;
      if (remote) oldBundle = decryptBundle(remote, oldKey);
    } catch (err) {
      if (err && err.code === 'SYNC_DECRYPT_FAILED') throw new CloudClientError('Не удалось перешифровать облачный пакет: сначала синхронизируйте его на этом устройстве.', 'SYNC_REENCRYPT_FAILED', 400);
      throw err;
    }
    await this._request('/v1/account/password', { method: 'POST', body: { currentPassword, newPassword } });
    const newKey = deriveSyncKey(newPassword, this.config.account.id);
    this.config.syncKey = newKey.toString('base64');
    if (remote && oldBundle) {
      const encrypted = encryptBundle({ ...oldBundle, updatedAt: new Date(this.now()).toISOString() }, newKey);
      try {
        const put = await this._request('/v1/sync/account', { method: 'PUT', body: { baseVersion: remote.version, ...encrypted } });
        this.config.lastVersion = put.version;
        this.config.lastSyncAt = new Date(this.now()).toISOString();
      } catch (err) {
        this.config.lastError = err && err.message ? err.message : 'Не удалось перешифровать облачный пакет';
      }
    }
    this._save();
    return this.status();
  }

  _buildBundle({ preferences = this.config.preferences, analyticsDevices = null, personal = null } = {}) {
    const prefs = preferences && typeof preferences === 'object' ? preferences : null;
    const devices = analyticsDevices && typeof analyticsDevices === 'object' && !Array.isArray(analyticsDevices)
      ? analyticsDevices
      : (this.config.analytics && typeof this.config.analytics === 'object' && this.config.analytics.devices && typeof this.config.analytics.devices === 'object'
        ? this.config.analytics.devices : {});
    return {
      schemaVersion: 1,
      updatedAt: new Date(this.now()).toISOString(),
      preferences: prefs ? { theme: prefs.theme || null, accent: prefs.accent || null, zoom: typeof prefs.zoom === 'number' ? prefs.zoom : null, updatedAt: prefs.updatedAt || null } : null,
      analytics: { schemaVersion: ANALYTICS_SYNC_SCHEMA, devices },
      personal: personal && typeof personal === 'object' && !Array.isArray(personal) ? personal : null,
    };
  }

  updatePreferences(patch = {}) {
    const clean = cleanPreferences(patch);
    const prev = this.config.preferences && typeof this.config.preferences === 'object' ? this.config.preferences : {};
    this.config.preferences = { ...prev, ...clean, updatedAt: new Date(this.now()).toISOString() };
    this._save();
    if (this.config.token && this.config.syncKey) {
      this.syncNow().catch(() => { /* ошибка уже сохранена в lastError */ });
    }
    return this.status();
  }

  syncNow() {
    if (this._syncPromise) return this._syncPromise;
    this._syncPromise = (async () => {
      const status = await this._doSync();
      await this._syncTeamsQuiet();
      return status;
    })().finally(() => { this._syncPromise = null; });
    return this._syncPromise;
  }

  async _syncTeamsQuiet() {
    if (!this.config.token || !this.config.syncKey) return;
    try {
      const result = await this._teams().syncAll();
      const failed = (result.results || []).filter((item) => item && item.ok === false);
      this.config.lastTeamsSyncAt = new Date(this.now()).toISOString();
      this.config.lastTeamsError = failed.length ? (failed[0].error || 'Не удалось синхронизировать облачную команду') : null;
    } catch (err) {
      this.config.lastTeamsSyncAt = new Date(this.now()).toISOString();
      this.config.lastTeamsError = err && err.message ? err.message : 'Не удалось синхронизировать облачные команды';
    }
    this._save();
  }

  async _doSync() {
    if (!this.config.token || !this.config.account) throw new CloudClientError('Сначала войдите в облачный аккаунт', 'AUTH_REQUIRED', 401);
    if (!this.config.syncKey) throw new CloudClientError('Нет ключа синхронизации: войдите в аккаунт заново', 'SYNC_KEY_MISSING', 401);
    const key = Buffer.from(this.config.syncKey, 'base64');
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const remoteRes = await this._request('/v1/sync/account');
        const remote = remoteRes.blob || null;
        const remoteVersion = remote ? remote.version : 0;
        let remoteBundle = null;
        if (remote) remoteBundle = decryptBundle(remote, key);
        const localPrefs = this.config.preferences && typeof this.config.preferences === 'object' ? this.config.preferences : null;
        const remotePrefs = remoteBundle && remoteBundle.preferences && typeof remoteBundle.preferences === 'object' ? remoteBundle.preferences : null;
        const localAt = localPrefs ? Date.parse(localPrefs.updatedAt || 0) || 0 : 0;
        const remoteAt = remotePrefs ? Date.parse(remotePrefs.updatedAt || 0) || 0 : 0;
        const useLocal = localPrefs && localAt >= remoteAt;
        if (remotePrefs && remoteAt > localAt) {
          this.config.preferences = { ...remotePrefs };
        }
        const chosen = useLocal ? localPrefs : remotePrefs;
        const prefsChanged = Boolean(localPrefs && (!remotePrefs || localAt > remoteAt));

        const deviceId = this._device().deviceId;
        const localSnapshot = buildLocalAnalyticsSnapshot({ home: this.home, deviceId, now: this.now });
        const remoteAnalyticsDevices = remoteBundle && remoteBundle.analytics && typeof remoteBundle.analytics === 'object' && remoteBundle.analytics.devices && typeof remoteBundle.analytics.devices === 'object'
          ? remoteBundle.analytics.devices : {};
        const mergedAnalytics = mergeAnalyticsDevices(remoteAnalyticsDevices, localSnapshot, { deviceId, now: this.now });
        this.config.analytics = { schemaVersion: ANALYTICS_SYNC_SCHEMA, devices: mergedAnalytics.devices };

        const localPersonal = buildPersonalSnapshot({ home: this.home, now: this.now, deviceId });
        const remotePersonal = remoteBundle && remoteBundle.personal && typeof remoteBundle.personal === 'object' ? remoteBundle.personal : null;
        const mergedPersonal = mergePersonalSnapshots(remotePersonal, localPersonal, { now: this.now, deviceId });
        if (mergedPersonal.changedLocal) {
          try {
            applyPersonalSnapshot(mergedPersonal.snapshot, { home: this.home, now: this.now });
          } catch (err) {
            this.config.lastPersonalApplyError = err && err.message ? err.message : 'Не удалось применить персональные данные из облака';
          }
        }
        const personalChanged = Boolean(mergedPersonal.changed);

        const hasLocalAnalytics = mergedAnalytics.localHasData;
        const needsPush = prefsChanged || mergedAnalytics.changed || personalChanged || (!remote && hasLocalAnalytics);
        if (needsPush) {
          const bundle = this._buildBundle({
            preferences: chosen || this.config.preferences,
            analyticsDevices: mergedAnalytics.devices,
            personal: mergedPersonal.snapshot,
          });
          const encrypted = encryptBundle(bundle, key);
          try {
            const put = await this._request('/v1/sync/account', { method: 'PUT', body: { baseVersion: remoteVersion, ...encrypted } });
            this.config.lastVersion = put.version;
            this.config.lastSyncAt = new Date(this.now()).toISOString();
            this.config.lastError = null;
            this._save();
            return this.status();
          } catch (err) {
            if (err && err.code === 'SYNC_VERSION_CONFLICT' && attempt === 0) continue;
            throw err;
          }
        }
        this.config.lastVersion = remoteVersion;
        this.config.lastSyncAt = new Date(this.now()).toISOString();
        this.config.lastError = null;
        this._save();
        return this.status();
      }
      return this.status();
    } catch (err) {
      this.config.lastError = err && err.message ? err.message : 'Синхронизация не удалась';
      this._save();
      throw err;
    }
  }

  async listCloudTeams() {
    if (!this.config.token || !this.config.account) return { loggedIn: false, teams: [] };
    const result = await this._teams().listCloudTeams();
    const teams = (Array.isArray(result.teams) ? result.teams : []).map((team) => {
      const mapping = team && team.id ? this._teams().getMapping(team.id) : null;
      return {
        ...team,
        localTeamId: mapping && mapping.localTeamId ? mapping.localTeamId : (team.localTeamId || null),
        lastSyncAt: mapping && mapping.lastSyncAt ? mapping.lastSyncAt : null,
        lastError: mapping && mapping.lastError ? mapping.lastError : null,
      };
    });
    return { loggedIn: true, teams };
  }

  async createCloudTeam({ name = 'Команда', localTeamId = null } = {}) {
    if (!this.config.token || !this.config.account) throw new CloudClientError('Сначала войдите в облачный аккаунт', 'AUTH_REQUIRED', 401);
    const created = await this._teams().createCloudTeam({ name, localTeamId: localTeamId || null });
    let sync = null;
    try {
      if (created.mapping && created.mapping.localTeamId) sync = await this._teams().syncTeam({ cloudTeamId: created.team.id });
    } catch (err) {
      sync = { ok: false, error: err && err.message ? err.message : 'Не удалось синхронизировать команду' };
    }
    return { ...created, sync };
  }

  async inviteTeam(cloudTeamId) {
    if (!this.config.token || !this.config.account) throw new CloudClientError('Сначала войдите в облачный аккаунт', 'AUTH_REQUIRED', 401);
    if (!cloudTeamId) throw new CloudClientError('Не указана облачная команда', 'TEAM_ID_REQUIRED', 400);
    const result = await this._teams().invite({ cloudTeamId });
    if (!this.config.syncKey) throw new CloudClientError('Нет ключа синхронизации: войдите в аккаунт заново', 'SYNC_KEY_MISSING', 401);
    // К серверному одноразовому коду добавлен ключ команды: участник другого
    // аккаунта сможет расшифровать командный пакет.
    const teamKey = deriveTeamKey(this.config.syncKey, cloudTeamId).toString('base64');
    return { ...result, code: `${result.code}.${teamKey}` };
  }

  async joinCloudTeam(code) {
    if (!this.config.token || !this.config.account) throw new CloudClientError('Сначала войдите в облачный аккаунт', 'AUTH_REQUIRED', 401);
    let raw = String(code || '').trim();
    let teamKey = null;
    const dot = raw.indexOf('.');
    if (dot > 0) {
      teamKey = raw.slice(dot + 1);
      raw = raw.slice(0, dot);
    }
    let localTeamId = null;
    try {
      const active = this._teams().teamStore.getActiveId();
      if (active && !this._teams().getMappingByLocal(active)) localTeamId = active;
    } catch { /* привязка к активной команде необязательна */ }
    const joined = await this._teams().joinCloudTeam({ code: raw, localTeamId, teamKey });
    let sync = null;
    try {
      if (joined.mapping && joined.mapping.localTeamId) sync = await this._teams().syncTeam({ cloudTeamId: joined.team.id, teamKey });
    } catch (err) {
      sync = { ok: false, error: err && err.message ? err.message : 'Не удалось синхронизировать команду' };
    }
    return { ...joined, sync };
  }

  async syncCloudTeams() {
    if (!this.config.token || !this.config.account) return { loggedIn: false, results: [] };
    const result = await this._teams().syncAll();
    return { loggedIn: true, ...result };
  }

  async leaveCloudTeam({ cloudTeamId = null, localTeamId = null } = {}) {
    if (!this.config.token || !this.config.account) throw new CloudClientError('Сначала войдите в облачный аккаунт', 'AUTH_REQUIRED', 401);
    return this._teams().leaveCloudTeam({ cloudTeamId, localTeamId });
  }

  /** Отчёт по синхронизированной облачной аналитике (все устройства аккаунта). */
  async analyticsReport({ preset = '7d', from = null, to = null, refresh = true } = {}) {
    if (!this.config.token || !this.config.account) return { loggedIn: false, report: null };
    let syncError = null;
    if (refresh) {
      try { await this.syncNow(); } catch (err) {
        syncError = err && err.message ? err.message : 'Синхронизация не удалась';
        if (!this.config.analytics) throw err;
      }
    }
    const query = new URLSearchParams();
    if (from && to) { query.set('from', from); query.set('to', to); } else query.set('preset', preset || '7d');
    let range;
    try {
      range = parseUsageRange(query, Number(this.now()));
    } catch (err) {
      throw new CloudClientError(err && err.message ? err.message : 'Некорректный период аналитики', 'ANALYTICS_RANGE_INVALID', 400);
    }
    const devices = this.config.analytics && this.config.analytics.devices && typeof this.config.analytics.devices === 'object'
      ? this.config.analytics.devices : {};
    const report = aggregateAnalyticsDevices(devices, { fromMs: range.fromMs, toMs: range.toMs, now: this.now, bucket: 'day' });
    report.range = { preset: range.preset, from: range.from, to: range.to, bucket: 'day' };
    report.loggedIn = true;
    report.syncError = syncError;
    return { loggedIn: true, report };
  }
}