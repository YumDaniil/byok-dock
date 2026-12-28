import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configPath, writeFileAtomic } from './config.mjs';
import { ALIAS_RE, normalizeBaseUrl, parseModels } from './providers.mjs';
import {
  LIMITS_SCHEMA_VERSION,
  LIMIT_PERIODS,
  LIMIT_BEHAVIORS,
  MAX_TOKEN_LIMIT,
  isValidLimitKeyId,
} from './usage-limits.mjs';
import { PERSONAL_KEYS_SCHEMA_VERSION, PERSONAL_OUTSIDE_TYPE } from './personal-keys.mjs';
import { DISPLAY_MODES } from './models.mjs';

/**
 * Персональные данные облачного аккаунта (v0.20.0).
 *
 * Снимок аккаунт-уровня: безопасный каталог провайдеров, метаданные
 * шаблонов интеграций, метаданные личных BYOK-ключей (хеши и статусы, но не
 * сырые значения), персональные лимиты и персональная настройка отображения
 * моделей. Секреты (API-ключи провайдеров, keyHash/keySalt/keyKdf хаба,
 * vault.enc, пароль, hub-ключ, сырые byokdock_…) в снимок не попадают.
 *
 * Функции:
 *   buildPersonalSnapshot({ home, now, deviceId }) — собрать локальный снимок;
 *   mergePersonalSnapshots(remote, local, { now, deviceId }) — слить снимки
 *     двух устройств по элементам (провайдеры/ключи/лимиты);
 *   applyPersonalSnapshot(snapshot, { home, now, dryRun }) — применить снимок
 *     к локальным файлам безопасно и идемпотентно, не трогая vault.enc и не
 *     удаляя существующих провайдеров/ключей/лимитов.
 */

export const PERSONAL_SYNC_SCHEMA = 1;
export const INTEGRATION_CATALOG_VERSION = 1;

export class CloudPersonalError extends Error {
  constructor(message, code = 'PERSONAL_ERROR') {
    super(message);
    this.name = 'CloudPersonalError';
    this.code = code;
  }
}

/**
 * Безопасный каталог 18 интеграций (id/название/тип/режим/пути). Дублирует
 * метаданные из public/ui.js (INTEGRATIONS) и allowlist
 * macos/Sources/BYOKDock/IntegrationWriter.swift, но не содержит сниппетов,
 * ключей и содержимого чужих конфигов.
 */
export const INTEGRATION_TEMPLATES = Object.freeze([
  Object.freeze({ id: 'hermes', name: 'Hermes Agent', kind: 'auto', experimental: false, delegated: true, endpointMode: 'perProvider', configPaths: Object.freeze(['~/.hermes/config.yaml']) }),
  Object.freeze({ id: 'opencode', name: 'OpenCode', kind: 'auto', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.config/opencode/opencode.json(c)']) }),
  Object.freeze({ id: 'aider', name: 'Aider', kind: 'auto', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.aider.conf.yml']) }),
  Object.freeze({ id: 'goose', name: 'Goose', kind: 'auto', experimental: true, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.config/goose/config.yaml', '~/.config/goose/custom_providers/byokdock.json']) }),
  Object.freeze({ id: 'crush', name: 'Crush', kind: 'auto', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.config/crush/crushrc']) }),
  Object.freeze({ id: 'qwen', name: 'Qwen Code', kind: 'auto', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.qwen/settings.json']) }),
  Object.freeze({ id: 'continue', name: 'Continue', kind: 'auto', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.continue/config.yaml']) }),
  Object.freeze({ id: 'cline', name: 'Cline', kind: 'auto', experimental: true, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.cline/data/settings/providers.json']) }),
  Object.freeze({ id: 'roo', name: 'Roo Code', kind: 'auto', experimental: true, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.config/roo-code/roo-code-settings.json', '~/Library/Application Support/Code/User/settings.json']) }),
  Object.freeze({ id: 'kilo', name: 'Kilo Code', kind: 'auto', experimental: true, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.config/kilo/kilo.jsonc']) }),
  Object.freeze({ id: 'librechat', name: 'LibreChat', kind: 'auto', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze(['~/.config/librechat/librechat.yaml', '~/.config/librechat/.env']) }),
  Object.freeze({ id: 'openhands', name: 'OpenHands', kind: 'copy', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze([]) }),
  Object.freeze({ id: 'openwebui', name: 'Open WebUI', kind: 'copy', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze([]) }),
  Object.freeze({ id: 'lobechat', name: 'LobeChat', kind: 'copy', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze([]) }),
  Object.freeze({ id: 'msty', name: 'Msty', kind: 'copy', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze([]) }),
  Object.freeze({ id: 'jan', name: 'Jan', kind: 'copy', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze([]) }),
  Object.freeze({ id: 'chatbox', name: 'Chatbox', kind: 'copy', experimental: false, delegated: false, endpointMode: 'v1', configPaths: Object.freeze([]) }),
  Object.freeze({ id: 'cherry', name: 'Cherry Studio', kind: 'copy', experimental: false, delegated: false, endpointMode: 'root', configPaths: Object.freeze([]) }),
]);

const KEY_ID_RE = /^key_[0-9a-f]{8,32}$/;
const DEVICE_ID_RE = /^dev_[0-9a-f]{16}$/;
const KEY_HASH_RE = /^[0-9a-f]{32,256}$/;
const KEY_SALT_RE = /^[0-9a-f]{16,128}$/;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveNow(now) {
  const ms = typeof now === 'function' ? Number(now()) : Number(now);
  return Number.isFinite(ms) ? ms : Date.now();
}

function isoNow(ms) {
  return new Date(ms).toISOString();
}

function validIso(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function parseTime(value) {
  if (!validIso(value)) return 0;
  return Date.parse(value);
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(canonicalize(value));
}

function sameJson(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function sortedObject(map) {
  return Object.fromEntries(Object.keys(map).sort().map((key) => [key, map[key]]));
}

function readJsonWithStat(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const stat = fs.statSync(file);
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      return { exists: true, valid: false, value: null, mtimeMs: stat.mtimeMs, error: 'invalid-json' };
    }
    return { exists: true, valid: true, value, mtimeMs: stat.mtimeMs, error: null };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, valid: false, value: null, mtimeMs: null, error: 'missing' };
    }
    return { exists: true, valid: false, value: null, mtimeMs: null, error: err && err.code ? err.code : 'read-failed' };
  }
}

function templatesForSnapshot() {
  return INTEGRATION_TEMPLATES.map((template) => ({
    id: template.id,
    name: template.name,
    kind: template.kind,
    experimental: template.experimental,
    delegated: template.delegated,
    endpointMode: template.endpointMode,
    configPaths: [...template.configPaths],
  }));
}

function sanitizeProvider(raw, aliasHint = null) {
  if (!isObject(raw)) return null;
  let alias;
  if (aliasHint !== null) {
    if (typeof aliasHint !== 'string' || !ALIAS_RE.test(aliasHint)) return null;
    if (raw.alias !== undefined && raw.alias !== aliasHint) return null;
    alias = aliasHint;
  } else {
    if (typeof raw.alias !== 'string' || !ALIAS_RE.test(raw.alias)) return null;
    alias = raw.alias;
  }
  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl(raw.baseUrl);
  } catch {
    // Некорректный или содержащий логин/пароль baseUrl в снимок не попадает.
    return null;
  }
  const models = parseModels(raw.models);
  const createdAt = validIso(raw.createdAt) ? raw.createdAt : null;
  return { alias, baseUrl, models, createdAt };
}

function sanitizeProviderMap(raw) {
  if (!isObject(raw)) return {};
  const entries = [];
  for (const key of Object.keys(raw)) {
    const provider = sanitizeProvider(raw[key], key);
    if (provider) entries.push([provider.alias, provider]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return Object.fromEntries(entries);
}

function sanitizeHash(raw) {
  if (!isObject(raw)) return null;
  if (typeof raw.keyHash !== 'string' || !KEY_HASH_RE.test(raw.keyHash)) return null;
  if (typeof raw.keySalt !== 'string' || !KEY_SALT_RE.test(raw.keySalt)) return null;
  const kdf = raw.keyKdf;
  if (!isObject(kdf) || kdf.name !== 'scrypt') return null;
  if (!Number.isInteger(kdf.N) || kdf.N < 1024 || kdf.N > 262144) return null;
  if (!Number.isInteger(kdf.r) || kdf.r < 1 || kdf.r > 16) return null;
  if (!Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > 8) return null;
  if (kdf.keyLen !== 64) return null;
  return {
    keyHash: raw.keyHash,
    keySalt: raw.keySalt,
    keyKdf: { name: 'scrypt', N: kdf.N, r: kdf.r, p: kdf.p, keyLen: 64 },
  };
}

function sanitizePersonalKeyRecord(raw, idHint = null) {
  if (!isObject(raw)) return null;
  let id;
  if (idHint !== null) {
    if (typeof idHint !== 'string' || !KEY_ID_RE.test(idHint)) return null;
    if (raw.id !== undefined && raw.id !== idHint) return null;
    id = idHint;
  } else {
    if (typeof raw.id !== 'string' || !KEY_ID_RE.test(raw.id)) return null;
    id = raw.id;
  }
  if (raw.type !== PERSONAL_OUTSIDE_TYPE) return null;
  if (typeof raw.deviceId !== 'string' || !DEVICE_ID_RE.test(raw.deviceId)) return null;
  if (typeof raw.createdBy !== 'string' || !DEVICE_ID_RE.test(raw.createdBy)) return null;
  if (typeof raw.label !== 'string') return null;
  const label = raw.label.trim();
  if (!label || label.length > 48 || /[\u0000-\u001f\u007f]/.test(label)) return null;
  if (!validIso(raw.createdAt)) return null;
  if (!Number.isInteger(raw.version) || raw.version < 1) return null;
  const revokedAt = raw.revokedAt === null || raw.revokedAt === undefined
    ? null
    : (validIso(raw.revokedAt) ? raw.revokedAt : undefined);
  if (revokedAt === undefined) return null;
  const revokedReason = raw.revokedReason === null || raw.revokedReason === undefined
    ? null
    : (raw.revokedReason === 'replaced' ? 'replaced' : undefined);
  if (revokedReason === undefined) return null;
  const replacedBy = raw.replacedBy === null || raw.replacedBy === undefined
    ? null
    : (typeof raw.replacedBy === 'string' && KEY_ID_RE.test(raw.replacedBy) ? raw.replacedBy : undefined);
  if (replacedBy === undefined) return null;
  const hash = sanitizeHash(raw.hash);
  if (!hash) return null;
  return {
    id,
    type: PERSONAL_OUTSIDE_TYPE,
    label: raw.label,
    deviceId: raw.deviceId,
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    version: raw.version,
    revoked: Boolean(revokedAt),
    revokedAt,
    revokedReason,
    replacedBy,
    hash,
  };
}

function storedPersonalKeyRecord(record) {
  return {
    id: record.id,
    type: record.type,
    label: record.label,
    deviceId: record.deviceId,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    version: record.version,
    revokedAt: record.revokedAt || null,
    revokedReason: record.revokedReason || null,
    replacedBy: record.replacedBy || null,
    hash: {
      keyHash: record.hash.keyHash,
      keySalt: record.hash.keySalt,
      keyKdf: { ...record.hash.keyKdf },
    },
  };
}

function sanitizePersonalKeyMap(raw) {
  if (!isObject(raw)) return {};
  const entries = [];
  for (const key of Object.keys(raw)) {
    const record = sanitizePersonalKeyRecord(raw[key], key);
    if (record) entries.push([record.id, record]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return Object.fromEntries(entries);
}

function sanitizeLimitRecord(raw, idHint = null) {
  if (!isObject(raw)) return null;
  let keyId;
  if (idHint !== null) {
    if (!isValidLimitKeyId(idHint)) return null;
    if (raw.keyId !== undefined && raw.keyId !== idHint) return null;
    keyId = idHint;
  } else {
    if (!isValidLimitKeyId(raw.keyId)) return null;
    keyId = raw.keyId;
  }
  if (!LIMIT_PERIODS.includes(raw.period)) return null;
  if (!LIMIT_BEHAVIORS.includes(raw.behavior)) return null;
  const tokenLimit = Number(raw.tokenLimit);
  if (!Number.isFinite(tokenLimit) || tokenLimit < 1 || tokenLimit > MAX_TOKEN_LIMIT) return null;
  return {
    keyId,
    period: raw.period,
    tokenLimit: Math.floor(tokenLimit),
    behavior: raw.behavior,
    enabled: raw.enabled !== false,
    updatedAt: validIso(raw.updatedAt) ? raw.updatedAt : null,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy.slice(0, 64) : null,
  };
}

function sanitizeLimitMap(raw) {
  if (!isObject(raw)) return {};
  const entries = [];
  for (const key of Object.keys(raw)) {
    const limit = sanitizeLimitRecord(raw[key], key);
    if (limit) entries.push([limit.keyId, limit]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return Object.fromEntries(entries);
}

function sanitizeSettings(raw) {
  const mode = isObject(raw) && DISPLAY_MODES.includes(raw.modelDisplayMode) ? raw.modelDisplayMode : null;
  const updatedAt = isObject(raw) && validIso(raw.updatedAt) && mode ? raw.updatedAt : null;
  return { modelDisplayMode: mode, updatedAt };
}

function revisionContentOf(snapshot) {
  return {
    schemaVersion: PERSONAL_SYNC_SCHEMA,
    providers: snapshot.providers,
    integrations: snapshot.integrations,
    personalKeys: snapshot.personalKeys,
    limits: snapshot.limits,
    settings: { modelDisplayMode: snapshot.settings ? snapshot.settings.modelDisplayMode : null },
  };
}

function hashContent(content) {
  return crypto.createHash('sha256').update(stableStringify(content)).digest('hex');
}

function makeSnapshot({ providers, integrations, personalKeys, limits, settings, updatedAt, sourceDeviceId, revision = null }) {
  const content = {
    schemaVersion: PERSONAL_SYNC_SCHEMA,
    providers,
    integrations,
    personalKeys,
    limits,
    settings: {
      modelDisplayMode: settings ? settings.modelDisplayMode : null,
      updatedAt: settings ? settings.updatedAt : null,
    },
  };
  const snapshot = {
    schemaVersion: PERSONAL_SYNC_SCHEMA,
    sourceDeviceId: typeof sourceDeviceId === 'string' && sourceDeviceId ? sourceDeviceId : null,
    updatedAt,
    revision: revision || hashContent(revisionContentOf(content)),
    ...content,
  };
  return snapshot;
}

/** Пересчитать revision по содержимому снимка (без updatedAt и revision). */
export function personalSnapshotRevision(snapshot) {
  const normalized = normalizePersonalSnapshot(snapshot);
  if (!normalized) return null;
  return normalized.revision;
}

function normalizePersonalSnapshot(raw) {
  if (!isObject(raw) || raw.schemaVersion !== PERSONAL_SYNC_SCHEMA) return null;
  const providers = sanitizeProviderMap(raw.providers);
  const personalKeys = sanitizePersonalKeyMap(raw.personalKeys);
  const limits = sanitizeLimitMap(raw.limits);
  const settings = sanitizeSettings(raw.settings);
  const integrations = {
    catalogVersion: INTEGRATION_CATALOG_VERSION,
    templates: templatesForSnapshot(),
  };
  const content = {
    schemaVersion: PERSONAL_SYNC_SCHEMA,
    providers,
    integrations,
    personalKeys,
    limits,
    settings: {
      modelDisplayMode: settings.modelDisplayMode,
      updatedAt: settings.updatedAt,
    },
  };
  const revision = hashContent(revisionContentOf(content));
  return {
    schemaVersion: PERSONAL_SYNC_SCHEMA,
    sourceDeviceId: typeof raw.sourceDeviceId === 'string' && raw.sourceDeviceId ? raw.sourceDeviceId : null,
    updatedAt: validIso(raw.updatedAt) ? raw.updatedAt : null,
    revision,
    ...content,
  };
}

function readTeamKeyKinds(home) {
  const read = readJsonWithStat(path.join(home, 'team-keys.json'));
  const kinds = {};
  if (!read.exists || !read.valid || !isObject(read.value)) return kinds;
  if (read.value.schemaVersion !== 1 && read.value.schemaVersion !== 2) return kinds;
  if (!isObject(read.value.keys)) return kinds;
  for (const [id, raw] of Object.entries(read.value.keys)) {
    if (!isObject(raw)) continue;
    const keyId = typeof raw.id === 'string' && KEY_ID_RE.test(raw.id) ? raw.id : (KEY_ID_RE.test(id) ? id : null);
    if (!keyId) continue;
    if (raw.type === 'team') kinds[keyId] = 'team';
    else if (raw.type === 'personal') kinds[keyId] = 'personal';
  }
  return kinds;
}

/**
 * Собрать снимок персональных данных устройства из временного/реального
 * каталога BYOKDOCK_HOME. Секреты вычищаются по белым спискам полей.
 */
export function buildPersonalSnapshot({ home, now = () => Date.now(), deviceId = null } = {}) {
  if (!home || typeof home !== 'string') {
    throw new CloudPersonalError('Не задан каталог данных устройства', 'PERSONAL_NO_HOME');
  }
  const nowMs = resolveNow(now);
  const updatedAt = isoNow(nowMs);

  const cfgRead = readJsonWithStat(configPath(home));
  const config = cfgRead.exists && cfgRead.valid && isObject(cfgRead.value) ? cfgRead.value : null;
  const providers = sanitizeProviderMap(config && config.providers);
  let settings = { modelDisplayMode: null, updatedAt: null };
  if (config && DISPLAY_MODES.includes(config.modelDisplayMode)) {
    settings = {
      modelDisplayMode: config.modelDisplayMode,
      updatedAt: cfgRead.mtimeMs !== null ? isoNow(cfgRead.mtimeMs) : updatedAt,
    };
  }

  const pkRead = readJsonWithStat(path.join(home, 'personal-keys.json'));
  let personalKeys = {};
  if (pkRead.exists && pkRead.valid && isObject(pkRead.value)
    && pkRead.value.schemaVersion === PERSONAL_KEYS_SCHEMA_VERSION
    && isObject(pkRead.value.keys)) {
    personalKeys = sanitizePersonalKeyMap(pkRead.value.keys);
  }

  // Лимиты: только персональные ключи (hub, личные вне команды, личные
  // ключи в команде), без subjectLimits и лимитов командных ключей.
  const teamKinds = readTeamKeyKinds(home);
  const personalLimitIds = new Set(['hub', ...Object.keys(personalKeys)]);
  for (const [keyId, kind] of Object.entries(teamKinds)) {
    if (kind === 'personal') personalLimitIds.add(keyId);
  }
  const limRead = readJsonWithStat(path.join(home, 'usage-limits.json'));
  const limits = {};
  if (limRead.exists && limRead.valid && isObject(limRead.value)
    && (limRead.value.schemaVersion === 1 || limRead.value.schemaVersion === LIMITS_SCHEMA_VERSION)
    && isObject(limRead.value.limits)) {
    for (const [keyId, raw] of Object.entries(limRead.value.limits)) {
      if (!personalLimitIds.has(keyId)) continue;
      const limit = sanitizeLimitRecord(raw, keyId);
      if (limit) limits[keyId] = limit;
    }
  }

  const integrations = {
    catalogVersion: INTEGRATION_CATALOG_VERSION,
    templates: templatesForSnapshot(),
  };
  return makeSnapshot({
    providers,
    integrations,
    personalKeys,
    limits: sortedObject(limits),
    settings,
    updatedAt,
    sourceDeviceId: deviceId,
  });
}

function chooseProvider(a, b) {
  if (!a) return b;
  if (!b) return a;
  const diff = parseTime(a.createdAt) - parseTime(b.createdAt);
  if (diff !== 0) return diff > 0 ? a : b;
  return stableStringify(a) >= stableStringify(b) ? a : b;
}

function choosePersonalKey(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.version !== b.version) return a.version > b.version ? a : b;
  // Отзыв важнее активного состояния при равной версии.
  if (a.revoked !== b.revoked) return a.revoked ? a : b;
  const aTime = parseTime(a.revokedAt || a.createdAt);
  const bTime = parseTime(b.revokedAt || b.createdAt);
  if (aTime !== bTime) return aTime > bTime ? a : b;
  return stableStringify(a) >= stableStringify(b) ? a : b;
}

function chooseLimit(a, b) {
  if (!a) return b;
  if (!b) return a;
  const diff = parseTime(a.updatedAt) - parseTime(b.updatedAt);
  if (diff !== 0) return diff > 0 ? a : b;
  return stableStringify(a) >= stableStringify(b) ? a : b;
}

function chooseSettings(a, b) {
  if (!a || !a.modelDisplayMode) return b && b.modelDisplayMode ? b : (a || b || { modelDisplayMode: null, updatedAt: null });
  if (!b || !b.modelDisplayMode) return a;
  if (a.modelDisplayMode === b.modelDisplayMode) {
    const aTime = parseTime(a.updatedAt);
    const bTime = parseTime(b.updatedAt);
    return { modelDisplayMode: a.modelDisplayMode, updatedAt: aTime >= bTime ? a.updatedAt : b.updatedAt };
  }
  const aTime = parseTime(a.updatedAt);
  const bTime = parseTime(b.updatedAt);
  if (aTime !== bTime) return aTime > bTime ? a : b;
  return stableStringify(a) >= stableStringify(b) ? a : b;
}

function mergeMaps(aMap, bMap, choose) {
  const out = {};
  const keys = new Set([...Object.keys(aMap || {}), ...Object.keys(bMap || {})]);
  for (const key of [...keys].sort()) {
    const chosen = choose(aMap ? aMap[key] : null, bMap ? bMap[key] : null);
    if (chosen) out[key] = chosen;
  }
  return out;
}

function hasPersonalData(snapshot) {
  if (!snapshot) return false;
  return Object.keys(snapshot.providers || {}).length > 0
    || Object.keys(snapshot.personalKeys || {}).length > 0
    || Object.keys(snapshot.limits || {}).length > 0;
}

function emptyPersonalRevision() {
  const integrations = { catalogVersion: INTEGRATION_CATALOG_VERSION, templates: templatesForSnapshot() };
  return hashContent({
    schemaVersion: PERSONAL_SYNC_SCHEMA,
    providers: {},
    integrations,
    personalKeys: {},
    limits: {},
    settings: { modelDisplayMode: null },
  });
}

/**
 * Слить два снимка персональных данных (обычно remote из облака и local).
 * Слияние по элементам: провайдеры — по alias, личные ключи — по id с учётом
 * version/отзыва, лимиты — по keyId с учётом updatedAt. Шаблоны интеграций
 * всегда берутся из встроенного безопасного каталога.
 *
 * Возвращает:
 *   snapshot       — объединённый снимок с новым revision;
 *   changed        — результат отличается от remote (нужен push в облако);
 *   changedLocal   — результат отличается от local (нужно применить локально);
 *   localHasData / remoteHasData — были ли реальные данные (без шаблонов).
 */
export function mergePersonalSnapshots(remote, local, { now = () => Date.now(), deviceId = null } = {}) {
  const nowMs = resolveNow(now);
  const remoteNorm = normalizePersonalSnapshot(remote);
  const localNorm = normalizePersonalSnapshot(local);
  const remoteMap = remoteNorm || {
    providers: {},
    personalKeys: {},
    limits: {},
    settings: { modelDisplayMode: null, updatedAt: null },
    revision: null,
    updatedAt: null,
    sourceDeviceId: null,
  };
  const localMap = localNorm || {
    providers: {},
    personalKeys: {},
    limits: {},
    settings: { modelDisplayMode: null, updatedAt: null },
    revision: null,
    updatedAt: null,
    sourceDeviceId: null,
  };

  const providers = mergeMaps(remoteMap.providers, localMap.providers, chooseProvider);
  const personalKeys = mergeMaps(remoteMap.personalKeys, localMap.personalKeys, choosePersonalKey);
  const limits = mergeMaps(remoteMap.limits, localMap.limits, chooseLimit);
  const settings = chooseSettings(remoteMap.settings, localMap.settings);
  const integrations = {
    catalogVersion: INTEGRATION_CATALOG_VERSION,
    templates: templatesForSnapshot(),
  };
  const revision = hashContent(revisionContentOf({
    schemaVersion: PERSONAL_SYNC_SCHEMA,
    providers,
    integrations,
    personalKeys,
    limits,
    settings,
  }));
  const emptyRev = emptyPersonalRevision();
  const remoteRevision = remoteNorm ? remoteNorm.revision : emptyRev;
  const localRevision = localNorm ? localNorm.revision : emptyRev;
  const changed = revision !== remoteRevision;
  const changedLocal = revision !== localRevision;
  const candidates = [localNorm, remoteNorm]
    .filter(Boolean)
    .map((item) => item.updatedAt)
    .filter(validIso)
    .sort();
  const updatedAt = (changed || changedLocal)
    ? isoNow(nowMs)
    : (candidates[candidates.length - 1] || isoNow(nowMs));
  const sourceDeviceId = (typeof deviceId === 'string' && deviceId)
    ? deviceId
    : (localNorm && localNorm.sourceDeviceId) || (remoteNorm && remoteNorm.sourceDeviceId) || null;
  const snapshot = makeSnapshot({
    providers,
    integrations,
    personalKeys,
    limits,
    settings,
    updatedAt,
    sourceDeviceId,
    revision,
  });
  return {
    snapshot,
    changed,
    changedLocal,
    revision,
    remoteRevision,
    localRevision,
    localHasData: hasPersonalData(localNorm),
    remoteHasData: hasPersonalData(remoteNorm),
  };
}

function emptyApplyResult() {
  return {
    ok: true,
    changed: false,
    revision: null,
    applied: {
      providers: { added: [], updated: [], unchanged: [] },
      personalKeys: { added: [], updated: [], unchanged: [] },
      limits: { added: [], updated: [], unchanged: [] },
      settings: { changed: false, value: null },
      integrations: false,
    },
    skipped: [],
    written: { config: false, personalKeys: false, limits: false },
  };
}

/**
 * Применить снимок к локальным файлам. Безопасно:
 *   - config.json: добавляет только отсутствующих провайдеров (существующие
 *     не перезаписываются), сохраняет все прочие поля и vault.enc не трогает;
 *   - personal-keys.json: добавляет/обновляет записи по version, не удаляет
 *     локальные ключи и не перезаписывает повреждённый файл;
 *   - usage-limits.json: обновляет только персональные лимиты (hub/личные
 *     ключи), сохраняет чужие/командные лимиты и subjectLimits;
 *   - настройки: меняет modelDisplayMode только если снимок новее config.json.
 * Шаблоны интеграций — метаданные для чтения, локальных файлов не касаются.
 */
export function applyPersonalSnapshot(snapshot, { home, now = () => Date.now(), dryRun = false } = {}) {
  if (!home || typeof home !== 'string') {
    throw new CloudPersonalError('Не задан каталог данных устройства', 'PERSONAL_NO_HOME');
  }
  const result = emptyApplyResult();
  const normalized = normalizePersonalSnapshot(snapshot);
  if (!normalized) {
    result.ok = false;
    result.error = 'Некорректный снимок персональных данных';
    result.skipped.push({ section: 'snapshot', id: null, reason: 'invalid' });
    return result;
  }
  const nowMs = resolveNow(now);
  result.revision = normalized.revision;

  // 1. personal-keys.json — только метаданные/хеши, без сырых ключей.
  const pkFile = path.join(home, 'personal-keys.json');
  const pkRead = readJsonWithStat(pkFile);
  let pkReady = true;
  let keys = {};
  if (!pkRead.exists) {
    keys = {};
  } else if (!pkRead.valid || !isObject(pkRead.value)
    || pkRead.value.schemaVersion !== PERSONAL_KEYS_SCHEMA_VERSION
    || !isObject(pkRead.value.keys)) {
    pkReady = false;
    result.skipped.push({ section: 'personalKeys', id: null, reason: 'invalid-personal-keys-file' });
  } else {
    for (const [id, raw] of Object.entries(pkRead.value.keys)) {
      const record = sanitizePersonalKeyRecord(raw, id);
      if (!record) {
        pkReady = false;
        result.skipped.push({ section: 'personalKeys', id, reason: 'invalid-record' });
        break;
      }
      keys[id] = record;
    }
  }
  if (pkReady) {
    let pkChanged = false;
    for (const [id, incoming] of Object.entries(normalized.personalKeys)) {
      const existing = keys[id] || null;
      if (!existing) {
        keys[id] = incoming;
        pkChanged = true;
        result.applied.personalKeys.added.push(id);
        continue;
      }
      if (sameJson(existing, incoming)) {
        result.applied.personalKeys.unchanged.push(id);
        continue;
      }
      const chosen = choosePersonalKey(existing, incoming);
      if (sameJson(chosen, existing)) {
        result.applied.personalKeys.unchanged.push(id);
      } else {
        keys[id] = chosen;
        pkChanged = true;
        result.applied.personalKeys.updated.push(id);
      }
    }
    if (pkChanged && !dryRun) {
      const payload = {
        schemaVersion: PERSONAL_KEYS_SCHEMA_VERSION,
        keys: sortedObject(Object.fromEntries(Object.entries(keys).map(([id, record]) => [id, storedPersonalKeyRecord(record)]))),
      };
      writeFileAtomic(pkFile, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
      result.written.personalKeys = true;
    }
  }
  const personalKeyIds = new Set([
    ...Object.keys(keys),
    ...Object.keys(normalized.personalKeys),
  ]);

  // 2. usage-limits.json — только персональные лимиты, чужие/командные не трогаем.
  const limFile = path.join(home, 'usage-limits.json');
  const limRead = readJsonWithStat(limFile);
  let limReady = true;
  let limits = {};
  let subjectLimits = {};
  if (!limRead.exists) {
    limits = {};
    subjectLimits = {};
  } else if (!limRead.valid || !isObject(limRead.value)
    || (limRead.value.schemaVersion !== 1 && limRead.value.schemaVersion !== LIMITS_SCHEMA_VERSION)
    || !isObject(limRead.value.limits)) {
    limReady = false;
    result.skipped.push({ section: 'limits', id: null, reason: 'invalid-limits-file' });
  } else {
    for (const [id, raw] of Object.entries(limRead.value.limits)) {
      const record = sanitizeLimitRecord(raw, id);
      if (!record) {
        limReady = false;
        result.skipped.push({ section: 'limits', id, reason: 'invalid-record' });
        break;
      }
      limits[id] = record;
    }
    if (limReady && limRead.value.schemaVersion === LIMITS_SCHEMA_VERSION && limRead.value.subjectLimits !== undefined) {
      if (!isObject(limRead.value.subjectLimits)) {
        limReady = false;
        result.skipped.push({ section: 'limits', id: null, reason: 'invalid-subject-limits' });
      } else {
        subjectLimits = cloneJson(limRead.value.subjectLimits);
      }
    }
  }
  if (limReady) {
    const teamKinds = readTeamKeyKinds(home);
    let limChanged = false;
    for (const [keyId, incoming] of Object.entries(normalized.limits)) {
      if (teamKinds[keyId] === 'team') {
        result.skipped.push({ section: 'limits', id: keyId, reason: 'team-key' });
        continue;
      }
      const allowed = keyId === 'hub'
        || personalKeyIds.has(keyId)
        || teamKinds[keyId] === 'personal';
      if (!allowed) {
        result.skipped.push({ section: 'limits', id: keyId, reason: 'not-personal' });
        continue;
      }
      const existing = limits[keyId] || null;
      if (!existing) {
        limits[keyId] = incoming;
        limChanged = true;
        result.applied.limits.added.push(keyId);
        continue;
      }
      if (sameJson(existing, incoming)) {
        result.applied.limits.unchanged.push(keyId);
        continue;
      }
      if (parseTime(incoming.updatedAt) > parseTime(existing.updatedAt)) {
        limits[keyId] = incoming;
        limChanged = true;
        result.applied.limits.updated.push(keyId);
      } else {
        result.applied.limits.unchanged.push(keyId);
      }
    }
    if (limChanged && !dryRun) {
      const payload = {
        schemaVersion: LIMITS_SCHEMA_VERSION,
        limits: sortedObject(limits),
        subjectLimits,
      };
      writeFileAtomic(limFile, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
      result.written.limits = true;
    }
  }

  // 3. config.json — каталог провайдеров и персональная настройка режима.
  //    vault.enc не читается и не изменяется; существующие провайдеры и поля
  //    config.json (включая keyHash/keySalt/keyKdf) остаются на месте.
  const cfgFile = configPath(home);
  const cfgRead = readJsonWithStat(cfgFile);
  if (!cfgRead.exists) {
    result.skipped.push({ section: 'config', id: null, reason: 'missing' });
  } else if (!cfgRead.valid || !isObject(cfgRead.value)) {
    result.skipped.push({ section: 'config', id: null, reason: 'invalid-config-file' });
  } else {
    const cfg = cfgRead.value;
    let cfgChanged = false;
    if (!isObject(cfg.providers)) {
      result.skipped.push({ section: 'providers', id: null, reason: 'invalid-providers' });
    } else {
      for (const [alias, provider] of Object.entries(normalized.providers)) {
        if (Object.hasOwn(cfg.providers, alias)) {
          result.applied.providers.unchanged.push(alias);
          continue;
        }
        cfg.providers[alias] = {
          alias: provider.alias,
          baseUrl: provider.baseUrl,
          models: provider.models ? [...provider.models] : null,
          createdAt: provider.createdAt || isoNow(nowMs),
        };
        cfgChanged = true;
        result.applied.providers.added.push(alias);
      }
    }
    const incomingSettings = normalized.settings;
    if (incomingSettings && incomingSettings.modelDisplayMode) {
      if (cfg.modelDisplayMode === incomingSettings.modelDisplayMode) {
        result.applied.settings = { changed: false, value: cfg.modelDisplayMode };
      } else if (parseTime(incomingSettings.updatedAt) > (cfgRead.mtimeMs || 0)) {
        cfg.modelDisplayMode = incomingSettings.modelDisplayMode;
        cfgChanged = true;
        result.applied.settings = { changed: true, value: incomingSettings.modelDisplayMode };
      } else {
        result.applied.settings = { changed: false, value: cfg.modelDisplayMode || null };
        result.skipped.push({ section: 'settings', id: 'modelDisplayMode', reason: 'local-newer' });
      }
    } else {
      result.applied.settings = { changed: false, value: cfg.modelDisplayMode || null };
    }
    if (cfgChanged && !dryRun) {
      writeFileAtomic(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`, 0o600);
      result.written.config = true;
    }
  }

  result.changed = result.written.config || result.written.personalKeys || result.written.limits
    || (dryRun && (
      result.applied.providers.added.length > 0
      || result.applied.personalKeys.added.length + result.applied.personalKeys.updated.length > 0
      || result.applied.limits.added.length + result.applied.limits.updated.length > 0
      || result.applied.settings.changed
    ));
  // Шаблоны интеграций — только безопасные метаданные в снимке; локальные
  // конфиги сторонних приложений этот модуль не пишет.
  result.applied.integrations = false;
  return result;
}
