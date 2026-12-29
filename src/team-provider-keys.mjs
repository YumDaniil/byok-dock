import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';

/**
 * Изначальные ключи провайдеров, привязанные к обще-командным BYOK-ключам (v0.23.1).
 *
 * У каждого командного BYOK-ключа свой набор изначальных ключей провайдеров
 * (alias -> secret). Секреты шифруются на устройстве отдельным командным ключом
 * шифрования teamVaultKey (32 байта, base64url) алгоритмом AES-256-GCM.
 * В файле $BYOKDOCK_HOME/team-provider-keys.json (0600) и в payload синхронизации
 * хранятся только шифртекст и метаданные; открытых секретов и teamVaultKey там нет.
 *
 * AAD (associated data) привязан к версии формата и контексту привязки:
 * teamId + byokKeyId + alias. Поэтому шифртекст нельзя перенести на другую команду,
 * другой BYOK-ключ или другой alias, а также расшифровать чужим teamVaultKey.
 *
 * Модуль не проверяет права устройств (keys.sync/keys.manage) и не интегрирован
 * с сервером/синхронизацией — это ответственность вызывающего кода.
 */

export const TEAM_PROVIDER_KEYS_SCHEMA_VERSION = 1;
export const TEAM_PROVIDER_KEYS_FILE = 'team-provider-keys.json';
export const TEAM_PROVIDER_KEY_ENVELOPE_VERSION = 1;
export const TEAM_PROVIDER_KEY_CIPHER = 'aes-256-gcm';

const AAD_PREFIX = 'byokdock:team-provider-key:v1\n';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_SECRET_LENGTH = 16 * 1024;
const MAX_URL_LENGTH = 2048;
const MAX_RECORDS_PER_SYNC = 5000;

const BASE64URL_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL_ANY_RE = /^[A-Za-z0-9_-]+$/;
const RECORD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,79}$/;
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

const ENVELOPE_FIELDS = new Set(['version', 'cipher', 'nonce', 'tag', 'ciphertext']);
const SYNC_TOP_FIELDS = new Set(['schemaVersion', 'teamId', 'records']);
const SYNC_RECORD_FIELDS = new Set([
  'id',
  'teamId',
  'byokKeyId',
  'alias',
  'provider',
  'baseUrl',
  'label',
  'createdBy',
  'createdAt',
  'revokedAt',
  'cipher',
]);

export class TeamProviderKeyError extends Error {
  constructor(message, code = 'KEY_ERROR') {
    super(message);
    this.name = 'TeamProviderKeyError';
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyFields(object, allowed) {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isSafeId(value) {
  return typeof value === 'string' && RECORD_ID_RE.test(value) && !RESERVED_IDS.has(value);
}

/** Строка без управляющих символов, уже обрезанная по краям. */
function isText(value, max = 128) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > max) return false;
  if (value !== value.trim()) return false;
  if (CONTROL_CHARS_RE.test(value)) return false;
  return true;
}

function cleanText(value, field, max = 128) {
  if (typeof value !== 'string') {
    throw new TeamProviderKeyError(`Поле ${field}: ожидалась непустая строка`, 'KEY_BAD_VALUE');
  }
  const text = value.trim();
  if (!text || text.length > max || CONTROL_CHARS_RE.test(text)) {
    throw new TeamProviderKeyError(`Поле ${field}: непустая строка до ${max} символов`, 'KEY_BAD_VALUE');
  }
  return text;
}

function requireSecret(value) {
  if (typeof value !== 'string' || value.length === 0 || value.trim().length === 0 || value.length > MAX_SECRET_LENGTH) {
    throw new TeamProviderKeyError('secretKey: ожидалась непустая строка', 'KEY_BAD_VALUE');
  }
  return value;
}

function isTimestamp(value) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 40) return false;
  return !Number.isNaN(Date.parse(value));
}

function isValidBaseUrl(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) return false;
  if (value !== value.trim() || CONTROL_CHARS_RE.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function cleanBaseUrl(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new TeamProviderKeyError('baseUrl: ожидалась строка http(s) URL', 'KEY_BAD_VALUE');
  }
  const text = value.trim();
  if (!text) return null;
  if (!isValidBaseUrl(text)) {
    throw new TeamProviderKeyError('baseUrl: ожидался корректный http(s) URL', 'KEY_BAD_VALUE');
  }
  return text;
}

function isoNow(now) {
  const raw = typeof now === 'function' ? now() : now;
  const date = raw instanceof Date ? raw : new Date(raw === undefined ? Date.now() : raw);
  if (Number.isNaN(date.getTime())) {
    throw new TeamProviderKeyError('Некорректное время для записи', 'KEY_BAD_VALUE');
  }
  return date.toISOString();
}

/* ------------------------------ Криптография ------------------------------ */

/** Сгенерировать командный ключ шифрования: 32 случайных байта в base64url. */
export function generateTeamVaultKey() {
  return crypto.randomBytes(KEY_BYTES).toString('base64url');
}

function decodeTeamVaultKey(value) {
  if (typeof value !== 'string' || !BASE64URL_KEY_RE.test(value)) {
    throw new TeamProviderKeyError('teamVaultKey должен быть base64url-строкой из 32 байт', 'KEY_BAD_VALUE');
  }
  const key = Buffer.from(value, 'base64url');
  if (key.length !== KEY_BYTES) {
    throw new TeamProviderKeyError('teamVaultKey должен быть base64url-строкой из 32 байт', 'KEY_BAD_VALUE');
  }
  return key;
}

function buildAad(context) {
  if (!isPlainObject(context)) {
    throw new TeamProviderKeyError('Контекст шифрования обязателен: teamId, byokKeyId, alias', 'KEY_BAD_VALUE');
  }
  const teamId = cleanText(context.teamId, 'teamId', 128);
  const byokKeyId = cleanText(context.byokKeyId, 'byokKeyId', 128);
  const aliasSource = context.alias !== undefined ? context.alias : context.label;
  const alias = cleanText(aliasSource, 'alias', 128);
  return Buffer.from(`${AAD_PREFIX}${JSON.stringify({ teamId, byokKeyId, alias })}`, 'utf8');
}

function decodeB64urlField(value, expectedLength, field) {
  if (typeof value !== 'string' || !BASE64URL_ANY_RE.test(value)) {
    throw new TeamProviderKeyError(`Шифртекст повреждён: поле ${field}`, 'KEY_INVALID');
  }
  const buf = Buffer.from(value, 'base64url');
  if (expectedLength !== undefined && buf.length !== expectedLength) {
    throw new TeamProviderKeyError(`Шифртекст повреждён: неверная длина ${field}`, 'KEY_INVALID');
  }
  if (expectedLength === undefined && buf.length === 0) {
    throw new TeamProviderKeyError(`Шифртекст повреждён: пустое поле ${field}`, 'KEY_INVALID');
  }
  return buf;
}

function parseEnvelope(envelope) {
  if (!isPlainObject(envelope) || !hasOnlyFields(envelope, ENVELOPE_FIELDS)) {
    throw new TeamProviderKeyError('Шифртекст повреждён: неожиданная структура', 'KEY_INVALID');
  }
  if (envelope.version !== TEAM_PROVIDER_KEY_ENVELOPE_VERSION) {
    throw new TeamProviderKeyError('Неподдерживаемая версия шифртекста', 'KEY_INVALID');
  }
  if (envelope.cipher !== TEAM_PROVIDER_KEY_CIPHER) {
    throw new TeamProviderKeyError('Шифртекст повреждён: неизвестный алгоритм', 'KEY_INVALID');
  }
  const nonce = decodeB64urlField(envelope.nonce, NONCE_BYTES, 'nonce');
  const tag = decodeB64urlField(envelope.tag, TAG_BYTES, 'tag');
  const ciphertext = decodeB64urlField(envelope.ciphertext, undefined, 'ciphertext');
  return { nonce, tag, ciphertext };
}

function isValidEnvelope(envelope) {
  try {
    parseEnvelope(envelope);
    return true;
  } catch {
    return false;
  }
}

function copyCipher(cipher) {
  return {
    version: cipher.version,
    cipher: cipher.cipher,
    nonce: cipher.nonce,
    tag: cipher.tag,
    ciphertext: cipher.ciphertext,
  };
}

/**
 * Зашифровать секрет провайдера. context: { teamId, byokKeyId, alias } (alias можно
 * передать как label). Возвращает версионированный конверт AES-256-GCM.
 */
export function encryptProviderSecret(secret, teamVaultKey, context) {
  const plaintext = requireSecret(secret);
  const key = decodeTeamVaultKey(teamVaultKey);
  const aad = buildAad(context);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv(TEAM_PROVIDER_KEY_CIPHER, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: TEAM_PROVIDER_KEY_ENVELOPE_VERSION,
    cipher: TEAM_PROVIDER_KEY_CIPHER,
    nonce: nonce.toString('base64url'),
    tag: tag.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  };
}

/**
 * Расшифровать секрет провайдера. Неверный teamVaultKey, контекст или
 * повреждённый конверт дают TeamProviderKeyError (KEY_DECRYPT_FAILED/KEY_INVALID).
 */
export function decryptProviderSecret(envelope, teamVaultKey, context) {
  const key = decodeTeamVaultKey(teamVaultKey);
  const aad = buildAad(context);
  const { nonce, tag, ciphertext } = parseEnvelope(envelope);
  let plaintext;
  try {
    const decipher = crypto.createDecipheriv(TEAM_PROVIDER_KEY_CIPHER, key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new TeamProviderKeyError(
      'Не удалось расшифровать ключ провайдера: неверный teamVaultKey или контекст',
      'KEY_DECRYPT_FAILED',
    );
  }
  return plaintext.toString('utf8');
}

/* ------------------------------ Записи ------------------------------ */

function publicRecord(record) {
  return {
    id: record.id,
    teamId: record.teamId,
    byokKeyId: record.byokKeyId,
    alias: record.alias,
    provider: record.provider,
    baseUrl: record.baseUrl,
    label: record.label,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    revokedAt: record.revokedAt,
    hasSecret: Boolean(record.cipher),
  };
}

function syncRecord(record) {
  return {
    id: record.id,
    teamId: record.teamId,
    byokKeyId: record.byokKeyId,
    alias: record.alias,
    provider: record.provider,
    baseUrl: record.baseUrl,
    label: record.label,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    revokedAt: record.revokedAt,
    cipher: copyCipher(record.cipher),
  };
}

function sameCipher(a, b) {
  return a.version === b.version
    && a.cipher === b.cipher
    && a.nonce === b.nonce
    && a.tag === b.tag
    && a.ciphertext === b.ciphertext;
}

function sameBinding(existing, incoming) {
  return existing.teamId === incoming.teamId
    && existing.byokKeyId === incoming.byokKeyId
    && existing.alias === incoming.alias
    && existing.provider === incoming.provider
    && existing.baseUrl === incoming.baseUrl
    && existing.label === incoming.label
    && existing.createdBy === incoming.createdBy
    && existing.createdAt === incoming.createdAt
    && sameCipher(existing.cipher, incoming.cipher);
}

function sameRecord(existing, incoming) {
  return sameBinding(existing, incoming) && existing.revokedAt === incoming.revokedAt;
}

function normalizeStoredRecord(raw) {
  if (!isPlainObject(raw)) {
    throw new TeamProviderKeyError('Файл ключей провайдеров повреждён', 'KEY_INVALID');
  }
  const valid = isSafeId(raw.id)
    && isText(raw.teamId, 128)
    && isText(raw.byokKeyId, 128)
    && isText(raw.alias, 128)
    && isText(raw.provider, 64)
    && isText(raw.label, 128)
    && isText(raw.createdBy, 128)
    && (raw.baseUrl === undefined || isValidBaseUrl(raw.baseUrl))
    && isTimestamp(raw.createdAt)
    && (raw.revokedAt === null || raw.revokedAt === undefined || isTimestamp(raw.revokedAt))
    && isValidEnvelope(raw.cipher)
    && Number.isInteger(raw.version)
    && raw.version >= 1
    && (raw.revokedBy === null || raw.revokedBy === undefined || isText(raw.revokedBy, 128))
    && (raw.revokedReason === null || raw.revokedReason === undefined || isText(raw.revokedReason, 200))
    && (raw.replacedBy === null || raw.replacedBy === undefined || isSafeId(raw.replacedBy));
  if (!valid) {
    throw new TeamProviderKeyError('Файл ключей провайдеров повреждён', 'KEY_INVALID');
  }
  return {
    id: raw.id,
    teamId: raw.teamId,
    byokKeyId: raw.byokKeyId,
    alias: raw.alias,
    provider: raw.provider,
    baseUrl: raw.baseUrl === undefined ? null : raw.baseUrl,
    label: raw.label,
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    revokedAt: raw.revokedAt === undefined ? null : raw.revokedAt,
    revokedBy: raw.revokedBy === undefined ? null : raw.revokedBy,
    revokedReason: raw.revokedReason === undefined ? null : raw.revokedReason,
    replacedBy: raw.replacedBy === undefined ? null : raw.replacedBy,
    version: raw.version,
    cipher: copyCipher(raw.cipher),
  };
}

function sanitizeIncomingRecord(raw, teamId) {
  if (!isPlainObject(raw) || !hasOnlyFields(raw, SYNC_RECORD_FIELDS)) return null;
  if (!isSafeId(raw.id)) return null;
  if (raw.teamId !== teamId || !isText(raw.teamId, 128)) return null;
  if (!isText(raw.byokKeyId, 128) || !isText(raw.alias, 128) || !isText(raw.provider, 64)) return null;
  if (!isText(raw.label, 128) || !isText(raw.createdBy, 128)) return null;
  const baseUrl = raw.baseUrl === undefined ? null : raw.baseUrl;
  if (!isValidBaseUrl(baseUrl)) return null;
  if (!isTimestamp(raw.createdAt)) return null;
  const revokedAt = raw.revokedAt === undefined ? null : raw.revokedAt;
  if (revokedAt !== null && !isTimestamp(revokedAt)) return null;
  if (revokedAt !== null && Date.parse(revokedAt) < Date.parse(raw.createdAt)) return null;
  if (!isValidEnvelope(raw.cipher)) return null;
  return {
    id: raw.id,
    teamId: raw.teamId,
    byokKeyId: raw.byokKeyId,
    alias: raw.alias,
    provider: raw.provider,
    baseUrl,
    label: raw.label,
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    revokedAt,
    cipher: copyCipher(raw.cipher),
  };
}

/**
 * Хранилище изначальных ключей провайдеров командных BYOK-ключей.
 * Файл: $home/team-provider-keys.json (0600, атомарная запись).
 * Схема: { schemaVersion: 1, keys: { [id]: record } }.
 */
export class TeamProviderKeyStore {
  constructor({ home, now = () => Date.now() } = {}) {
    if (typeof home !== 'string' || !home.trim()) {
      throw new TeamProviderKeyError('Не задан каталог данных устройства', 'KEY_BAD_VALUE');
    }
    this.home = home;
    this.now = now;
    this.file = path.join(home, TEAM_PROVIDER_KEYS_FILE);
  }

  _read() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { schemaVersion: TEAM_PROVIDER_KEYS_SCHEMA_VERSION, keys: {} };
      }
      throw new TeamProviderKeyError('Не удалось прочитать team-provider-keys.json', 'KEY_INVALID');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new TeamProviderKeyError('Файл ключей провайдеров повреждён: некорректный JSON', 'KEY_INVALID');
    }
    if (!isPlainObject(parsed)
      || parsed.schemaVersion !== TEAM_PROVIDER_KEYS_SCHEMA_VERSION
      || !isPlainObject(parsed.keys)) {
      throw new TeamProviderKeyError('Файл ключей провайдеров повреждён', 'KEY_INVALID');
    }
    const keys = {};
    for (const [id, value] of Object.entries(parsed.keys)) {
      const record = normalizeStoredRecord(value);
      if (record.id !== id) {
        throw new TeamProviderKeyError('Файл ключей провайдеров повреждён', 'KEY_INVALID');
      }
      keys[id] = record;
    }
    return { schemaVersion: TEAM_PROVIDER_KEYS_SCHEMA_VERSION, keys };
  }

  _write(data) {
    const payload = {
      schemaVersion: TEAM_PROVIDER_KEYS_SCHEMA_VERSION,
      keys: data.keys,
    };
    writeFileAtomic(this.file, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  }

  /**
   * Привязать изначальный ключ провайдера к командному BYOK-ключу.
   * Активная запись с тем же teamId + byokKeyId + alias отзывается (replaced).
   * Возвращает публичную запись без секрета и шифртекста.
   */
  bindProviderKey({
    teamId,
    byokKeyId,
    alias,
    provider,
    baseUrl = null,
    secretKey,
    teamVaultKey,
    actorId = null,
    label = null,
  } = {}) {
    const cleanTeamId = cleanText(teamId, 'teamId', 128);
    const cleanByokKeyId = cleanText(byokKeyId, 'byokKeyId', 128);
    const cleanAlias = cleanText(alias, 'alias', 128);
    const cleanProvider = cleanText(provider, 'provider', 64);
    const cleanUrl = cleanBaseUrl(baseUrl);
    const secret = requireSecret(secretKey);
    const createdBy = actorId === undefined || actorId === null
      ? 'local'
      : cleanText(actorId, 'actorId', 128);
    const cleanLabel = label === undefined || label === null || label === ''
      ? cleanAlias
      : cleanText(label, 'label', 128);

    const cipher = encryptProviderSecret(secret, teamVaultKey, {
      teamId: cleanTeamId,
      byokKeyId: cleanByokKeyId,
      alias: cleanAlias,
    });

    const data = this._read();
    const timestamp = isoNow(this.now);
    let id;
    do {
      id = `tpk_${crypto.randomBytes(8).toString('hex')}`;
    } while (Object.hasOwn(data.keys, id));

    for (const old of Object.values(data.keys)) {
      if (old.teamId === cleanTeamId
        && old.byokKeyId === cleanByokKeyId
        && old.alias === cleanAlias
        && !old.revokedAt) {
        old.revokedAt = timestamp;
        old.revokedBy = createdBy;
        old.revokedReason = 'replaced';
        old.replacedBy = id;
        old.version += 1;
      }
    }

    const record = {
      id,
      teamId: cleanTeamId,
      byokKeyId: cleanByokKeyId,
      alias: cleanAlias,
      provider: cleanProvider,
      baseUrl: cleanUrl,
      label: cleanLabel,
      createdBy,
      createdAt: timestamp,
      revokedAt: null,
      revokedBy: null,
      revokedReason: null,
      replacedBy: null,
      version: 1,
      cipher,
    };
    data.keys[id] = record;
    this._write(data);
    return publicRecord(record);
  }

  /** Публичные записи команды (по умолчанию только активные). */
  list({ teamId, byokKeyId = null, includeRevoked = false } = {}) {
    const cleanTeamId = cleanText(teamId, 'teamId', 128);
    const cleanByokKeyId = byokKeyId === undefined || byokKeyId === null
      ? null
      : cleanText(byokKeyId, 'byokKeyId', 128);
    const data = this._read();
    return Object.values(data.keys)
      .filter((record) => record.teamId === cleanTeamId
        && (!cleanByokKeyId || record.byokKeyId === cleanByokKeyId)
        && (includeRevoked || !record.revokedAt))
      .map(publicRecord);
  }

  /** Расшифровать секрет записи. Отозванные записи секрет не отдают. */
  getSecret(recordId, teamVaultKey) {
    const cleanId = cleanText(recordId, 'recordId', 80);
    const data = this._read();
    const record = data.keys[cleanId];
    if (!record) {
      throw new TeamProviderKeyError('Привязка ключа провайдера не найдена', 'KEY_NOT_FOUND');
    }
    if (record.revokedAt) {
      throw new TeamProviderKeyError('Привязка ключа провайдера отозвана', 'KEY_REVOKED');
    }
    const secretKey = decryptProviderSecret(record.cipher, teamVaultKey, {
      teamId: record.teamId,
      byokKeyId: record.byokKeyId,
      alias: record.alias,
    });
    return { secretKey, record: publicRecord(record) };
  }

  /** Отозвать одну привязку (мягко: запись остаётся для синхронизации). */
  revokeProviderKey({ recordId, actorId = null, reason = null } = {}) {
    const cleanId = cleanText(recordId, 'recordId', 80);
    const cleanActor = actorId === undefined || actorId === null
      ? null
      : cleanText(actorId, 'actorId', 128);
    const cleanReason = reason === undefined || reason === null
      ? null
      : cleanText(reason, 'reason', 200);
    const data = this._read();
    const record = data.keys[cleanId];
    if (!record) {
      throw new TeamProviderKeyError('Привязка ключа провайдера не найдена', 'KEY_NOT_FOUND');
    }
    if (!record.revokedAt) {
      record.revokedAt = isoNow(this.now);
      record.revokedBy = cleanActor;
      record.revokedReason = cleanReason || 'revoked';
      record.version += 1;
      this._write(data);
    }
    return publicRecord(record);
  }

  /**
   * Удалить все привязки (включая отозванные) командного BYOK-ключа.
   * Другие byokKeyId и другие команды не затрагиваются.
   */
  removeByByokKey({ teamId, byokKeyId } = {}) {
    const cleanTeamId = cleanText(teamId, 'teamId', 128);
    const cleanByokKeyId = cleanText(byokKeyId, 'byokKeyId', 128);
    const data = this._read();
    let removed = 0;
    for (const id of Object.keys(data.keys)) {
      const record = data.keys[id];
      if (record.teamId === cleanTeamId && record.byokKeyId === cleanByokKeyId) {
        delete data.keys[id];
        removed += 1;
      }
    }
    if (removed > 0) this._write(data);
    return { removed };
  }

  /** Уникальные byokKeyId, у которых в команде есть активные привязки. */
  activeByokKeyIds({ teamId } = {}) {
    const cleanTeamId = cleanText(teamId, 'teamId', 128);
    const data = this._read();
    const ids = new Set();
    for (const record of Object.values(data.keys)) {
      if (record.teamId === cleanTeamId && !record.revokedAt) ids.add(record.byokKeyId);
    }
    return [...ids];
  }

  /** Снимок для синхронизации: только метаданные и шифртекст, без секретов и teamVaultKey. */
  buildSyncPayload({ teamId, includeRevoked = false } = {}) {
    const cleanTeamId = cleanText(teamId, 'teamId', 128);
    const data = this._read();
    return {
      schemaVersion: TEAM_PROVIDER_KEYS_SCHEMA_VERSION,
      teamId: cleanTeamId,
      records: Object.values(data.keys)
        .filter((record) => record.teamId === cleanTeamId && (includeRevoked || !record.revokedAt))
        .map(syncRecord),
    };
  }

  /**
   * Применить снимок синхронизации. Сохраняются только поля из белого списка
   * (метаданные + cipher); неизвестные поля, включая secretKey/teamVaultKey,
   * не принимаются. Если передан teamVaultKey, шифртекст дополнительно
   * проверяется расшифровкой (неверный ключ не роняет apply — запись пропускается).
   * Существующие записи не перезаписываются более старыми/противоречивыми
   * данными; поддерживается только переход active -> revoked.
   */
  applySyncPayload(payload, { teamVaultKey = null } = {}) {
    if (!isPlainObject(payload) || !hasOnlyFields(payload, SYNC_TOP_FIELDS)) {
      throw new TeamProviderKeyError('Некорректный снимок ключей провайдеров', 'KEY_INVALID');
    }
    if (payload.schemaVersion !== TEAM_PROVIDER_KEYS_SCHEMA_VERSION) {
      throw new TeamProviderKeyError('Неподдерживаемая версия снимка ключей провайдеров', 'KEY_INVALID');
    }
    if (!Array.isArray(payload.records)) {
      throw new TeamProviderKeyError('Некорректный снимок ключей провайдеров: records', 'KEY_INVALID');
    }
    if (payload.records.length > MAX_RECORDS_PER_SYNC) {
      throw new TeamProviderKeyError('Слишком много записей в снимке ключей провайдеров', 'KEY_INVALID');
    }
    if (!isText(payload.teamId, 128)) {
      throw new TeamProviderKeyError('Некорректный идентификатор команды в снимке', 'KEY_INVALID');
    }
    const teamId = payload.teamId;

    // Проверка расшифровкой необязательна. Неверный или повреждённый teamVaultKey
    // не роняет apply: все записи считаются пропущенными, в хранилище ничего не пишется.
    let verifyRequested = false;
    let verifyKeyValid = false;
    if (teamVaultKey !== undefined && teamVaultKey !== null) {
      verifyRequested = true;
      try {
        decodeTeamVaultKey(teamVaultKey);
        verifyKeyValid = true;
      } catch {
        verifyKeyValid = false;
      }
    }

    const data = this._read();
    let applied = 0;
    let skipped = 0;
    let changed = false;

    for (const raw of payload.records) {
      const incoming = sanitizeIncomingRecord(raw, teamId);
      if (!incoming) {
        skipped += 1;
        continue;
      }
      if (verifyRequested) {
        if (!verifyKeyValid) {
          skipped += 1;
          continue;
        }
        try {
          decryptProviderSecret(incoming.cipher, teamVaultKey, {
            teamId: incoming.teamId,
            byokKeyId: incoming.byokKeyId,
            alias: incoming.alias,
          });
        } catch {
          skipped += 1;
          continue;
        }
      }

      const existing = Object.hasOwn(data.keys, incoming.id) ? data.keys[incoming.id] : null;
      if (!existing) {
        data.keys[incoming.id] = {
          ...incoming,
          revokedBy: null,
          revokedReason: incoming.revokedAt ? 'sync' : null,
          replacedBy: null,
          version: 1,
        };
        applied += 1;
        changed = true;
        continue;
      }

      if (sameRecord(existing, incoming)) {
        skipped += 1;
        continue;
      }

      if (!existing.revokedAt && incoming.revokedAt && sameBinding(existing, incoming)) {
        existing.revokedAt = incoming.revokedAt;
        existing.revokedReason = 'sync';
        existing.version += 1;
        applied += 1;
        changed = true;
        continue;
      }

      skipped += 1;
    }

    if (changed) this._write(data);
    return { applied, skipped };
  }
}
