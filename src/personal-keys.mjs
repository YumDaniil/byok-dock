import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';
import { createHubKeyRecord, generateHubKey, verifyHubKey } from './auth.mjs';
import { TeamError } from './team.mjs';

/**
 * Личный BYOK-ключ вне команды (v0.13.0).
 *
 * Полностью личный ключ аккаунта/устройства: не относится к командам, не
 * синхронизируется с командой и не участвует в голосованиях. Хранится
 * отдельно от командных ключей — в $BYOKDOCK_HOME/personal-keys.json (0600),
 * только хеш (scrypt) и метаданные; открытое значение показывается один раз.
 * На этот ключ нельзя поставить лимит (см. usage-access/usage-limits).
 *
 * v0.22.0: активных личных ключей может быть сколько угодно одновременно;
 * createKey больше не отзывает прежние. Старый ключ хаба мигрирует сюда
 * через importLegacyHubKey с сохранением хеша (без открытого секрета).
 */

export const PERSONAL_KEYS_SCHEMA_VERSION = 1;
export const PERSONAL_OUTSIDE_TYPE = 'personal-outside';

export class PersonalKeyError extends TeamError {
  constructor(message, code = 'PERSONAL_KEY_ERROR') {
    super(message, code);
    this.name = 'PersonalKeyError';
  }
}

function isoNow(now) {
  return new Date(typeof now === 'function' ? now() : Date.now()).toISOString();
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isValidByokKey(value) {
  return typeof value === 'string' && /^byokdock_[A-Za-z0-9_-]{24,128}$/.test(value);
}

function isValidDeviceId(value) {
  return typeof value === 'string' && /^dev_[0-9a-f]{16}$/.test(value);
}

function cleanLabel(value, fallback = 'Личный ключ вне команды') {
  const label = String(value === undefined || value === null || value === '' ? fallback : value).trim();
  if (!label || label.length > 48 || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new PersonalKeyError('Название ключа: 1–48 печатных символов', 'KEY_BAD_LABEL');
  }
  return label;
}

function validHashRecord(hash) {
  if (!hash || typeof hash !== 'object' || Array.isArray(hash)) return false;
  if (typeof hash.keyHash !== 'string' || !/^[0-9a-f]{32,256}$/.test(hash.keyHash)) return false;
  if (typeof hash.keySalt !== 'string' || !/^[0-9a-f]{16,128}$/.test(hash.keySalt)) return false;
  const kdf = hash.keyKdf;
  if (!kdf || typeof kdf !== 'object' || kdf.name !== 'scrypt') return false;
  return Number.isInteger(kdf.N) && kdf.N >= 1024 && kdf.N <= 262144
    && (kdf.N & (kdf.N - 1)) === 0
    && Number.isInteger(kdf.r) && kdf.r >= 1 && kdf.r <= 16
    && Number.isInteger(kdf.p) && kdf.p >= 1 && kdf.p <= 8
    && kdf.keyLen === 64;
}

const SECRET_FIELDS = ['secretKey', 'secret', 'value', 'hubKey', 'rawSecret', 'key'];

function assertNoSecretFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  for (const field of SECRET_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) continue;
    const fieldValue = value[field];
    if (fieldValue !== undefined && fieldValue !== null && fieldValue !== '') {
      throw new PersonalKeyError('Импорт ключа хаба не принимает открытый секрет', 'KEY_SECRET_NOT_ALLOWED');
    }
  }
}

/** Достать и проверить готовый hash-объект старого ключа хаба (без секрета). */
function extractLegacyHubHash(hubRecord) {
  if (!hubRecord || typeof hubRecord !== 'object' || Array.isArray(hubRecord)) {
    throw new PersonalKeyError('Некорректная запись ключа хаба', 'KEY_BAD_HUB_RECORD');
  }
  assertNoSecretFields(hubRecord);
  const source = hubRecord.hash !== undefined ? hubRecord.hash : hubRecord;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new PersonalKeyError('Некорректная запись ключа хаба', 'KEY_BAD_HUB_RECORD');
  }
  assertNoSecretFields(source);
  if (!validHashRecord(source)) {
    throw new PersonalKeyError('Некорректная запись ключа хаба', 'KEY_BAD_HUB_RECORD');
  }
  return {
    keyHash: source.keyHash,
    keySalt: source.keySalt,
    keyKdf: { ...source.keyKdf },
  };
}

function cleanRevokeReason(value) {
  if (value === undefined || value === null) return 'revoked';
  const reason = String(value).trim();
  if (!reason) return 'revoked';
  if (reason.length > 48 || /[\u0000-\u001f\u007f]/.test(reason)) {
    throw new PersonalKeyError('Причина отзыва: 1–48 печатных символов', 'KEY_BAD_REASON');
  }
  return reason;
}

function storedRevokeReason(value) {
  if (typeof value !== 'string') return null;
  const reason = value.trim();
  if (!reason || reason.length > 48 || /[\u0000-\u001f\u007f]/.test(reason)) return null;
  return reason;
}

function cleanCreatedAt(value, now) {
  if (value === null || value === undefined) return isoNow(now);
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new PersonalKeyError('Некорректная дата создания ключа', 'KEY_BAD_CREATED_AT');
  }
  return date.toISOString();
}

function validateRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (typeof record.id !== 'string' || !/^key_[0-9a-f]{8,32}$/.test(record.id)) return false;
  if (record.type !== PERSONAL_OUTSIDE_TYPE) return false;
  if (!isValidDeviceId(record.deviceId)) return false;
  if (!isValidDeviceId(record.createdBy)) return false;
  if (typeof record.label !== 'string' || !record.label.trim() || record.label.length > 48) return false;
  if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) return false;
  if (!Number.isInteger(record.version) || record.version < 1) return false;
  if (!validHashRecord(record.hash)) return false;
  return true;
}

function normalizeRecord(raw) {
  if (!validateRecord(raw)) throw new PersonalKeyError('Файл личных BYOK-ключей повреждён', 'KEY_INVALID');
  return {
    id: raw.id,
    type: PERSONAL_OUTSIDE_TYPE,
    label: raw.label,
    deviceId: raw.deviceId,
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    version: raw.version,
    revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
    revokedReason: storedRevokeReason(raw.revokedReason),
    replacedBy: typeof raw.replacedBy === 'string' ? raw.replacedBy : null,
    hash: {
      keyHash: raw.hash.keyHash,
      keySalt: raw.hash.keySalt,
      keyKdf: { ...raw.hash.keyKdf },
    },
  };
}

/** Свежие записи личного ключа вне команды для проверки Bearer-ключа на сервере. */
export function readPersonalKeyAuthRecords(home) {
  try {
    const file = path.join(home, 'personal-keys.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== PERSONAL_KEYS_SCHEMA_VERSION) return [];
    const out = [];
    for (const raw of Object.values(parsed.keys || {})) {
      try {
        const record = normalizeRecord(raw);
        if (record.revokedAt) continue;
        out.push({
          keyId: record.id,
          type: PERSONAL_OUTSIDE_TYPE,
          label: record.label,
          deviceId: record.deviceId,
          createdBy: record.createdBy,
          teamId: null,
          ...record.hash,
        });
      } catch {
        // повреждённая запись пропускается
      }
    }
    return out;
  } catch {
    return [];
  }
}

export class PersonalKeyStore {
  constructor({ home, teamStore = null, now = () => Date.now() } = {}) {
    if (!home) throw new PersonalKeyError('Не задан каталог данных устройства', 'KEY_NO_HOME');
    this.home = home;
    this.teamStore = teamStore;
    this.now = now;
    this.file = path.join(home, 'personal-keys.json');
    this._data = undefined;
    this._reveals = [];
  }

  _localId() {
    if (this.teamStore && typeof this.teamStore.ensureIdentity === 'function') {
      return this.teamStore.ensureIdentity().deviceId;
    }
    throw new PersonalKeyError('Не задана идентичность устройства', 'KEY_NO_DEVICE');
  }

  _read() {
    if (this._data !== undefined) return this._data;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== PERSONAL_KEYS_SCHEMA_VERSION) {
        throw new PersonalKeyError('Файл личных BYOK-ключей повреждён', 'KEY_INVALID');
      }
      if (!parsed.keys || typeof parsed.keys !== 'object' || Array.isArray(parsed.keys)) {
        throw new PersonalKeyError('Файл личных BYOK-ключей повреждён', 'KEY_INVALID');
      }
      const keys = {};
      for (const [id, value] of Object.entries(parsed.keys)) {
        const record = normalizeRecord(value);
        if (record.id !== id) throw new PersonalKeyError('Файл личных BYOK-ключей повреждён', 'KEY_INVALID');
        keys[id] = record;
      }
      this._data = { schemaVersion: PERSONAL_KEYS_SCHEMA_VERSION, keys };
      return this._data;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this._data = { schemaVersion: PERSONAL_KEYS_SCHEMA_VERSION, keys: {} };
        return this._data;
      }
      if (err instanceof PersonalKeyError) throw err;
      throw new PersonalKeyError('Не удалось прочитать personal-keys.json', 'KEY_INVALID');
    }
  }

  _write() {
    writeFileAtomic(this.file, `${JSON.stringify(this._data, null, 2)}\n`, 0o600);
  }

  _rememberReveal(record, secretKey) {
    const localId = this._localId();
    if (record.deviceId !== localId) return;
    this._reveals = this._reveals.filter((item) => item.keyId !== record.id);
    this._reveals.push({ keyId: record.id, secretKey, label: record.label, createdAt: isoNow(this.now) });
    if (this._reveals.length > 20) this._reveals = this._reveals.slice(-20);
  }

  takeReveal(deviceId = null, keyId = null) {
    const localId = this._localId();
    if (deviceId && deviceId !== localId) return null;
    const index = this._reveals.findIndex((item) => !keyId || item.keyId === keyId);
    if (index === -1) return null;
    const [item] = this._reveals.splice(index, 1);
    return { keyId: item.keyId, secretKey: item.secretKey, label: item.label };
  }

  hasReveal(deviceId = null, keyId = null) {
    const localId = this._localId();
    if (deviceId && deviceId !== localId) return false;
    return this._reveals.some((item) => !keyId || item.keyId === keyId);
  }

  get(keyId) {
    const data = this._read();
    return data.keys[keyId] ? clone(data.keys[keyId]) : null;
  }

  activeKey(deviceId = null) {
    const target = deviceId || this._localId();
    const active = Object.values(this._read().keys)
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => record.type === PERSONAL_OUTSIDE_TYPE
        && record.deviceId === target && !record.revokedAt);
    active.sort((a, b) => {
      const byDate = String(b.record.createdAt).localeCompare(String(a.record.createdAt));
      return byDate !== 0 ? byDate : b.index - a.index;
    });
    return active.length ? active[0].record : null;
  }

  activeRecords() {
    return Object.values(this._read().keys).filter((record) => !record.revokedAt);
  }

  /** Активные личные ключи (публичные записи), по умолчанию все устройства. */
  listActive({ deviceId = null } = {}) {
    const target = deviceId || null;
    return Object.values(this._read().keys)
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => !record.revokedAt && (!target || record.deviceId === target))
      .sort((a, b) => {
        const byDate = String(b.record.createdAt).localeCompare(String(a.record.createdAt));
        return byDate !== 0 ? byDate : b.index - a.index;
      })
      .map(({ record }) => this._publicRecord(record));
  }

  /** Публичные записи ключей (без хешей и секретов). */
  publicRecords({ deviceId = null, includeRevoked = false } = {}) {
    const target = deviceId || null;
    return Object.values(this._read().keys)
      .filter((record) => (includeRevoked || !record.revokedAt) && (!target || record.deviceId === target))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map((record) => this._publicRecord(record));
  }

  _publicRecord(record) {
    const localId = this._localId();
    return {
      id: record.id,
      type: record.type,
      label: record.label,
      deviceId: record.deviceId,
      createdBy: record.createdBy,
      createdAt: record.createdAt,
      version: record.version,
      revoked: Boolean(record.revokedAt),
      revokedAt: record.revokedAt || null,
      revokedReason: record.revokedReason || null,
      isLocal: record.deviceId === localId,
    };
  }

  createKey({ label = null, value = null, actorId = null } = {}) {
    const localId = actorId || this._localId();
    if (localId !== this._localId()) {
      throw new PersonalKeyError('Личный ключ вне команды создаёт только это устройство', 'KEY_FORBIDDEN');
    }
    const secret = value === null || value === undefined ? generateHubKey() : String(value);
    if (!isValidByokKey(secret)) {
      throw new PersonalKeyError('BYOK-ключ должен начинаться с byokdock_ и содержать не менее 24 символов', 'KEY_BAD_VALUE');
    }
    const data = this._read();
    for (const existing of Object.values(data.keys)) {
      if (existing.revokedAt) continue;
      if (verifyHubKey(secret, existing.hash)) {
        throw new PersonalKeyError('Такой ключ уже есть', 'KEY_DUPLICATE');
      }
    }
    const clean = cleanLabel(label, 'Личный ключ вне команды');
    const now = isoNow(this.now);
    const id = `key_${crypto.randomBytes(8).toString('hex')}`;
    const record = {
      id,
      type: PERSONAL_OUTSIDE_TYPE,
      label: clean,
      deviceId: localId,
      createdBy: localId,
      createdAt: now,
      version: 1,
      revokedAt: null,
      revokedReason: null,
      replacedBy: null,
      hash: createHubKeyRecord(secret),
    };
    data.keys[id] = record;
    this._write();
    this._rememberReveal(record, secret);
    return { record: this._publicRecord(record), secretKey: secret };
  }

  /** Отозвать личный ключ (только локальное устройство/владелец). */
  revokeKey({ keyId, actorId = null, reason = 'revoked' } = {}) {
    const localId = this._localId();
    if (actorId !== null && actorId !== undefined && actorId !== localId) {
      throw new PersonalKeyError('Личный ключ вне команды отзывает только это устройство', 'KEY_FORBIDDEN');
    }
    if (typeof keyId !== 'string' || !keyId) {
      throw new PersonalKeyError('Не указан ключ для отзыва', 'KEY_BAD_ID');
    }
    const data = this._read();
    const record = Object.prototype.hasOwnProperty.call(data.keys, keyId) ? data.keys[keyId] : null;
    if (!record) {
      throw new PersonalKeyError('Ключ не найден', 'KEY_NOT_FOUND');
    }
    if (record.deviceId !== localId) {
      throw new PersonalKeyError('Нельзя отозвать чужой ключ', 'KEY_FORBIDDEN');
    }
    if (record.revokedAt) {
      throw new PersonalKeyError('Ключ уже отозван', 'KEY_ALREADY_REVOKED');
    }
    const cleanReason = cleanRevokeReason(reason);
    record.revokedAt = isoNow(this.now);
    record.revokedReason = cleanReason;
    record.version += 1;
    this._write();
    this._reveals = this._reveals.filter((item) => item.keyId !== record.id);
    return this._publicRecord(record);
  }

  /**
   * Импортировать старый ключ хаба как личный ключ «Основной» без открытого
   * секрета — переносится только готовый хеш (keyHash/keySalt/keyKdf).
   * Идемпотентно: запись с таким keyHash уже есть — возвращается она же.
   */
  importLegacyHubKey({ hubRecord, label = 'Основной', deviceId = null, keyId = null, createdAt = null } = {}) {
    const hash = extractLegacyHubHash(hubRecord);
    const data = this._read();
    for (const existing of Object.values(data.keys)) {
      if (existing.hash.keyHash.toLowerCase() === hash.keyHash.toLowerCase()) {
        return this._publicRecord(existing);
      }
    }
    const localId = this._localId();
    let targetDevice = localId;
    if (deviceId !== null && deviceId !== undefined) {
      if (!isValidDeviceId(deviceId)) {
        throw new PersonalKeyError('Некорректный id устройства', 'KEY_BAD_DEVICE');
      }
      targetDevice = deviceId;
    }
    let id = null;
    if (keyId !== null && keyId !== undefined) {
      if (typeof keyId !== 'string' || !/^key_[0-9a-f]{8,32}$/.test(keyId)) {
        throw new PersonalKeyError('Некорректный id ключа', 'KEY_BAD_ID');
      }
      if (Object.prototype.hasOwnProperty.call(data.keys, keyId)) {
        throw new PersonalKeyError('Ключ с таким id уже есть', 'KEY_ID_CONFLICT');
      }
      id = keyId;
    } else {
      do {
        id = `key_${crypto.randomBytes(8).toString('hex')}`;
      } while (Object.prototype.hasOwnProperty.call(data.keys, id));
    }
    const clean = cleanLabel(label, 'Основной');
    const created = cleanCreatedAt(createdAt, this.now);
    const record = {
      id,
      type: PERSONAL_OUTSIDE_TYPE,
      label: clean,
      deviceId: targetDevice,
      createdBy: localId,
      createdAt: created,
      version: 1,
      revokedAt: null,
      revokedReason: null,
      replacedBy: null,
      hash,
    };
    data.keys[id] = record;
    this._write();
    return this._publicRecord(record);
  }

  setKey({ value, label = null, actorId = null } = {}) {
    if (!isValidByokKey(value)) {
      throw new PersonalKeyError('BYOK-ключ должен начинаться с byokdock_ и содержать не менее 24 символов', 'KEY_BAD_VALUE');
    }
    return this.createKey({ label, value, actorId });
  }

  localAuthRecords() {
    return this.activeRecords().map((record) => ({
      keyId: record.id,
      teamId: null,
      type: PERSONAL_OUTSIDE_TYPE,
      deviceId: record.deviceId,
      ...record.hash,
    }));
  }

  publicState({ deviceId = null } = {}) {
    const localId = deviceId || this._localId();
    const record = this.activeKey(localId);
    const activeLocalIds = new Set(Object.values(this._read().keys)
      .filter((item) => item.deviceId === localId && !item.revokedAt)
      .map((item) => item.id));
    const reveal = [...this._reveals].reverse()
      .find((item) => item.keyId && activeLocalIds.has(item.keyId)) || null;
    return {
      records: Object.values(this._read().keys)
        .filter((r) => r.deviceId === localId)
        .map((r) => this._publicRecord(r))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))),
      record: record ? this._publicRecord(record) : null,
      active: Boolean(record),
      revealAvailable: this.hasReveal(localId),
      revealKeyId: reveal ? reveal.keyId : null,
      capabilities: {
        canCreate: true,
        canSet: true,
        limitAllowed: false,
      },
    };
  }
}
