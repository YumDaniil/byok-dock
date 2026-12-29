import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';
import { TeamStore } from './team.mjs';
import { PersonalKeyStore } from './personal-keys.mjs';

/**
 * Миграция данных BYOK Dock v0.23.1.
 *
 * 1. Старый ключ хаба из config.json (keyHash/keySalt/keyKdf) становится
 *    личным ключом «Основной» (personal-outside) с тем же хешем — открытый
 *    секрет нигде не читается и не нужен. Hermes продолжает работать.
 * 2. Активные BYOK-ключи из team-keys.json, принадлежащие связкам (team.json),
 *    переносятся в personal-keys.json как личные ключи с тем же хешем.
 *
 * Модуль только читает config.json/team.json/team-keys.json и пишет только
 * personal-keys.json (через PersonalKeyStore.importLegacyHubKey). Старые файлы
 * не изменяются и не удаляются — откат безопасен. Секреты не читаются и не
 * возвращаются: в сводках только id, названия и коды причин.
 */

const KEY_ID_RE = /^key_[0-9a-f]{8,32}$/;
const DEVICE_ID_RE = /^dev_[0-9a-f]{16}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const LINK_LABEL = 'связка';
const LINK_LABEL_PREFIX = 'Связка: ';
const MAX_LABEL = 48;
const MAX_GROUP_NAME = 40;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertHome(home) {
  if (typeof home !== 'string' || !home.trim()) {
    throw new TypeError('Не задан каталог данных устройства');
  }
}

/** Те же требования к хешу, что и в personal-keys.mjs/team-keys.mjs. */
function validHashRecord(hash) {
  if (!isPlainObject(hash)) return false;
  if (typeof hash.keyHash !== 'string' || !/^[0-9a-f]{32,256}$/.test(hash.keyHash)) return false;
  if (typeof hash.keySalt !== 'string' || !/^[0-9a-f]{16,128}$/.test(hash.keySalt)) return false;
  const kdf = hash.keyKdf;
  if (!isPlainObject(kdf) || kdf.name !== 'scrypt') return false;
  return Number.isInteger(kdf.N) && kdf.N >= 1024 && kdf.N <= 262144
    && (kdf.N & (kdf.N - 1)) === 0
    && Number.isInteger(kdf.r) && kdf.r >= 1 && kdf.r <= 16
    && Number.isInteger(kdf.p) && kdf.p >= 1 && kdf.p <= 8
    && kdf.keyLen === 64;
}

/** Код причины для сводки по ошибке хранилища (без текста ошибки и путей). */
function storeErrorReason(err) {
  const code = err && err.code;
  if (code === 'KEY_INVALID' || code === 'KEY_ERROR') return 'personal-keys-invalid';
  if (code === 'KEY_NO_DEVICE' || code === 'TEAM_NO_HOME') return 'no-device';
  if (code === 'KEY_BAD_HUB_RECORD' || code === 'KEY_BAD_DEVICE' || code === 'KEY_BAD_LABEL'
    || code === 'KEY_BAD_CREATED_AT' || code === 'KEY_BAD_ID' || code === 'KEY_SECRET_NOT_ALLOWED') return 'invalid-key';
  if (typeof code === 'string' && code.startsWith('TEAM_')) return 'identity-unavailable';
  return 'error';
}

/** Прочитать из config.json только hash-запись ключа хаба (без остальных полей). */
function readLegacyHubHash(home) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: false, reason: 'no-config' };
    return { ok: false, reason: 'config-invalid' };
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'config-invalid' };
  }
  if (!isPlainObject(config)) return { ok: false, reason: 'config-invalid' };
  const { keyHash, keySalt, keyKdf } = config;
  const empty = (value) => value === undefined || value === null || value === '';
  if (empty(keyHash) && empty(keySalt) && empty(keyKdf)) {
    return { ok: false, reason: 'no-key' };
  }
  if (typeof keyHash !== 'string' || !keyHash || typeof keySalt !== 'string' || !keySalt || !isPlainObject(keyKdf)) {
    return { ok: false, reason: 'invalid-key' };
  }
  const record = { keyHash, keySalt, keyKdf: { ...keyKdf } };
  if (!validHashRecord(record)) return { ok: false, reason: 'invalid-key' };
  return { ok: true, record };
}

/**
 * Индекс keyHash (в нижнем регистре) → id существующей личной записи.
 * Учитываются и отозванные: повторно импортировать их хеш нельзя.
 */
function buildPersonalHashIndex(store) {
  const index = new Map();
  for (const pub of store.publicRecords({ includeRevoked: true })) {
    const raw = store.get(pub.id);
    if (raw && isPlainObject(raw.hash) && typeof raw.hash.keyHash === 'string') {
      const key = raw.hash.keyHash.toLowerCase();
      if (!index.has(key)) index.set(key, raw.id);
    }
  }
  return index;
}

/**
 * Перенести старый ключ хаба из config.json в personal-keys.json («Основной»).
 * Идемпотентно: если запись с тем же keyHash уже есть (в т.ч. отозванная),
 * возвращается { migrated: false, existingId, skippedReason: 'already-imported' }.
 * Ничего не пишет в config.json; при отсутствии/поломке файлов не падает.
 */
export function migrateLegacyHubKey({ home, teamStore = null, now = () => Date.now() } = {}) {
  assertHome(home);
  const config = readLegacyHubHash(home);
  if (!config.ok) return { migrated: false, skippedReason: config.reason };

  let store;
  try {
    const target = teamStore || new TeamStore({ home, now });
    store = new PersonalKeyStore({ home, teamStore: target, now });
  } catch (err) {
    return { migrated: false, skippedReason: storeErrorReason(err) };
  }

  try {
    const existingId = buildPersonalHashIndex(store).get(config.record.keyHash.toLowerCase());
    if (existingId) {
      return { migrated: false, existingId, skippedReason: 'already-imported' };
    }
    const record = store.importLegacyHubKey({ hubRecord: config.record, label: 'Основной' });
    return { migrated: true, keyId: record.id };
  } catch (err) {
    return { migrated: false, skippedReason: storeErrorReason(err) };
  }
}

/**
 * Связка в team.json: если есть поле kind — решает оно ('link'), иначе
 * label === 'связка'. Слот link в файле тоже считается связкой, если у записи
 * не указаны ни kind, ни label.
 */
function isLinkRecord(record, inLinkSlot = false) {
  if (!isPlainObject(record)) return false;
  if (record.kind !== undefined && record.kind !== null) {
    return record.kind === 'link' || record.kind === LINK_LABEL;
  }
  if (typeof record.label === 'string' && record.label === LINK_LABEL) return true;
  return Boolean(inLinkSlot) && (record.label === undefined || record.label === null || record.label === '');
}

/** id активной группы из team.json (для legacy team-keys schemaVersion 1). */
function activeGroupIdFromTeamFile(parsed, candidates) {
  const valid = (record) => isPlainObject(record) && typeof record.id === 'string' && record.id.length > 0;
  if (parsed.schemaVersion === 2) {
    const records = [
      ...(Array.isArray(parsed.teams) ? parsed.teams : []),
      ...(isPlainObject(parsed.link) ? [parsed.link] : []),
    ].filter(valid);
    const active = records.find((record) => record.id === parsed.activeId) || records[0] || null;
    return active ? active.id : null;
  }
  if (parsed.schemaVersion === 1) {
    return valid(parsed.team) ? parsed.team.id : null;
  }
  if (typeof parsed.activeId === 'string') {
    const active = candidates.find(({ rec }) => valid(rec) && rec.id === parsed.activeId);
    if (active) return active.rec.id;
  }
  const first = candidates.find(({ rec }) => valid(rec));
  return first ? first.rec.id : null;
}

/** Найти в team.json все связки. Файл только читается. */
function readTeamLinks(home) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(home, 'team.json'), 'utf8');
  } catch (err) {
    return {
      links: [],
      issue: err && err.code === 'ENOENT' ? 'no-team-file' : 'team-json-invalid',
      activeGroupId: null,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { links: [], issue: 'team-json-invalid', activeGroupId: null };
  }
  if (!isPlainObject(parsed)) return { links: [], issue: 'team-json-invalid', activeGroupId: null };

  const candidates = [];
  if (Array.isArray(parsed.teams)) {
    for (const rec of parsed.teams) {
      if (isPlainObject(rec)) candidates.push({ rec, inLinkSlot: false });
    }
  }
  if (isPlainObject(parsed.link)) candidates.push({ rec: parsed.link, inLinkSlot: true });
  if (isPlainObject(parsed.team)) candidates.push({ rec: parsed.team, inLinkSlot: false });

  const hasStructure = Array.isArray(parsed.teams) || parsed.link !== undefined || parsed.team !== undefined;
  if (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2 && !hasStructure) {
    return { links: [], issue: 'team-json-invalid', activeGroupId: null };
  }

  const links = [];
  const seen = new Set();
  for (const { rec, inLinkSlot } of candidates) {
    if (!isLinkRecord(rec, inLinkSlot)) continue;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || seen.has(id)) continue;
    const rawName = typeof rec.name === 'string' ? rec.name.replace(CONTROL_RE, ' ').trim() : '';
    const name = rawName ? rawName.slice(0, MAX_GROUP_NAME) : 'Связка';
    seen.add(id);
    links.push({ id, name });
  }
  return { links, issue: null, activeGroupId: activeGroupIdFromTeamFile(parsed, candidates) };
}

/** Прочитать team-keys.json (schemaVersion 1 и 2), не изменяя файл. */
function readTeamKeys(home, activeGroupId) {
  const fail = (issue) => ({ ok: false, issue, records: [], legacy: false, legacyTeamId: null, parsed: null });
  let raw;
  try {
    raw = fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8');
  } catch (err) {
    return fail(err && err.code === 'ENOENT' ? 'no-team-keys' : 'team-keys-invalid');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail('team-keys-invalid');
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.keys)) return fail('team-keys-invalid');
  const schema = parsed.schemaVersion;
  if (schema !== undefined && schema !== 1 && schema !== 2) return fail('team-keys-invalid');
  const legacy = schema === 1;
  const records = Object.entries(parsed.keys).map(([mapId, value]) => ({ mapId, raw: value }));
  return { ok: true, issue: null, records, legacy, legacyTeamId: legacy ? activeGroupId : null, parsed };
}

/** Название личного ключа: сохранить исходное, иначе «Связка: <имя>». */
function linkKeyLabel(record, link) {
  const raw = typeof record.label === 'string' ? record.label.trim() : '';
  if (raw && raw.length <= MAX_LABEL && !CONTROL_RE.test(raw)) return raw;
  const rawName = typeof link.name === 'string' ? link.name.replace(CONTROL_RE, ' ').trim() : '';
  if (!rawName) return 'Связка';
  const maxName = MAX_LABEL - LINK_LABEL_PREFIX.length;
  return `${LINK_LABEL_PREFIX}${rawName.slice(0, maxName)}`;
}

/**
 * Перенести активные BYOK-ключи связок из team-keys.json в personal-keys.json.
 *
 * Кандидаты — записи team/personal с teamId связки и без revokedAt. Хеш
 * переносится без изменений и без открытого секрета; team.json и
 * team-keys.json не изменяются. Повторный вызов ничего не дублирует: уже
 * существующие по keyHash записи попадают в skipped с reason 'already-imported'.
 *
 * skipped: [{ keyId, reason, existingId? }], где reason — 'revoked',
 * 'invalid', 'already-imported', 'personal-keys-invalid', 'no-device',
 * 'identity-unavailable', 'invalid-key' или 'error'.
 */
export function migrateLegacyLinks({ home, teamStore = null, personalKeyStore = null, now = () => Date.now() } = {}) {
  assertHome(home);
  const { links, issue, activeGroupId } = readTeamLinks(home);
  const linkIds = links.map((link) => link.id);
  if (!links.length) {
    const empty = { links: [], linkIds: [], migratedKeys: [], skipped: [] };
    return issue ? { ...empty, skippedReason: issue } : empty;
  }

  const keysInfo = readTeamKeys(home, activeGroupId);
  if (!keysInfo.ok) {
    return { links, linkIds, migratedKeys: [], skipped: [], skippedReason: keysInfo.issue };
  }

  const linksById = new Map(links.map((link) => [link.id, link]));
  const linkIdSet = new Set(linkIds);
  const skipped = [];
  const pending = [];

  for (const entry of keysInfo.records) {
    const raw = entry.raw;
    const keyId = entry.mapId;
    if (!isPlainObject(raw)) {
      if (keysInfo.legacy && keysInfo.legacyTeamId && linkIdSet.has(keysInfo.legacyTeamId)) {
        skipped.push({ keyId, reason: 'invalid' });
      }
      continue;
    }
    const teamId = keysInfo.legacy ? keysInfo.legacyTeamId : raw.teamId;
    if (typeof teamId !== 'string' || !linkIdSet.has(teamId)) continue;

    if (raw.revokedAt) {
      skipped.push({ keyId, reason: 'revoked' });
      continue;
    }
    if (typeof raw.id !== 'string' || raw.id !== keyId || !KEY_ID_RE.test(keyId)) {
      skipped.push({ keyId, reason: 'invalid' });
      continue;
    }
    if (raw.type !== 'team' && raw.type !== 'personal') {
      skipped.push({ keyId, reason: 'invalid' });
      continue;
    }
    if (raw.type === 'personal' && (typeof raw.deviceId !== 'string' || !DEVICE_ID_RE.test(raw.deviceId))) {
      skipped.push({ keyId, reason: 'invalid' });
      continue;
    }
    if (!validHashRecord(raw.hash)) {
      skipped.push({ keyId, reason: 'invalid' });
      continue;
    }

    const link = linksById.get(teamId);
    pending.push({
      fromKeyId: keyId,
      hashRecord: { keyHash: raw.hash.keyHash, keySalt: raw.hash.keySalt, keyKdf: { ...raw.hash.keyKdf } },
      label: linkKeyLabel(raw, link),
      deviceId: raw.type === 'personal' ? raw.deviceId : null,
      createdAt: typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
        ? raw.createdAt
        : null,
    });
  }

  if (!pending.length) {
    return { links, linkIds, migratedKeys: [], skipped };
  }

  let store = personalKeyStore;
  let index;
  try {
    if (!store) {
      const target = teamStore || new TeamStore({ home, now });
      store = new PersonalKeyStore({ home, teamStore: target, now });
    }
    index = buildPersonalHashIndex(store);
  } catch (err) {
    const reason = storeErrorReason(err);
    for (const item of pending) skipped.push({ keyId: item.fromKeyId, reason });
    return { links, linkIds, migratedKeys: [], skipped };
  }

  const migratedKeys = [];
  for (const item of pending) {
    const hashKey = item.hashRecord.keyHash.toLowerCase();
    const existingId = index.get(hashKey);
    if (existingId) {
      skipped.push({ keyId: item.fromKeyId, reason: 'already-imported', existingId });
      continue;
    }
    try {
      const record = store.importLegacyHubKey({
        hubRecord: item.hashRecord,
        label: item.label,
        deviceId: item.deviceId,
        createdAt: item.createdAt,
      });
      index.set(hashKey, record.id);
      migratedKeys.push({ fromKeyId: item.fromKeyId, toKeyId: record.id, label: record.label });
    } catch (err) {
      skipped.push({ keyId: item.fromKeyId, reason: storeErrorReason(err) });
    }
  }
  return { links, linkIds, migratedKeys, skipped };
}

/**
 * v0.22: убрать старый личный-командный тип ключа.
 *
 * Активные personal-записи из team-keys.json переносятся в personal-keys.json
 * как личные ключи вне команды (тот же хеш, label, deviceId, createdAt; без
 * открытого секрета). После успешного импорта/обнаружения того же хеша в
 * personal-keys.json старая запись в team-keys.json помечается revoked с
 * revokedReason='type-removed'. Командные (type='team') записи не изменяются;
 * team.json не читается и не изменяется; файлы не удаляются.
 *
 * Идемпотентно: повторный вызов не создаёт дублей; уже отозванные записи
 * попадают в skipped с reason 'revoked', уже импортированные — с
 * 'already-imported' и existingId. Если personal-keys.json недоступен/битый,
 * старые записи не отзываются (миграция повторится позже).
 *
 * Возвращает { migratedKeys: [{ fromKeyId, toKeyId, label }],
 *            skipped: [{ keyId, reason, existingId? }] }.
 * При отсутствии/поломке team-keys.json добавляется skippedReason, а списки
 * пусты. Секреты и хеши не возвращаются и не логируются.
 */
export function migratePersonalTeamKeys({ home, teamStore = null, personalKeyStore = null, now = () => Date.now() } = {}) {
  assertHome(home);
  const keysInfo = readTeamKeys(home, null);
  if (!keysInfo.ok) {
    return { migratedKeys: [], skipped: [], skippedReason: keysInfo.issue };
  }

  const skipped = [];
  const pending = [];

  for (const entry of keysInfo.records) {
    const raw = entry.raw;
    const keyId = entry.mapId;
    if (!isPlainObject(raw)) continue;
    // Командные и любые другие записи не трогаем.
    if (raw.type !== 'personal') continue;

    if (raw.revokedAt) {
      skipped.push({ keyId, reason: 'revoked' });
      continue;
    }
    if (typeof raw.id !== 'string' || raw.id !== keyId || !KEY_ID_RE.test(keyId)) {
      skipped.push({ keyId, reason: 'invalid' });
      continue;
    }
    if (typeof raw.deviceId !== 'string' || !DEVICE_ID_RE.test(raw.deviceId)) {
      skipped.push({ keyId, reason: 'invalid' });
      continue;
    }
    if (!validHashRecord(raw.hash)) {
      skipped.push({ keyId, reason: 'invalid' });
      continue;
    }
    const rawLabel = typeof raw.label === 'string' ? raw.label.trim() : '';
    if (!rawLabel || rawLabel.length > MAX_LABEL || CONTROL_RE.test(rawLabel)) {
      skipped.push({ keyId, reason: 'invalid' });
      continue;
    }
    pending.push({
      keyId,
      raw,
      hashRecord: { keyHash: raw.hash.keyHash, keySalt: raw.hash.keySalt, keyKdf: { ...raw.hash.keyKdf } },
      label: rawLabel,
      deviceId: raw.deviceId,
      createdAt: typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
        ? raw.createdAt
        : null,
    });
  }

  if (!pending.length) return { migratedKeys: [], skipped };

  let store = personalKeyStore;
  let index;
  try {
    if (!store) {
      const target = teamStore || new TeamStore({ home, now });
      store = new PersonalKeyStore({ home, teamStore: target, now });
    }
    index = buildPersonalHashIndex(store);
  } catch (err) {
    const reason = storeErrorReason(err);
    for (const item of pending) skipped.push({ keyId: item.keyId, reason });
    return { migratedKeys: [], skipped };
  }

  const migratedKeys = [];
  let changed = false;
  const iso = new Date(typeof now === 'function' ? now() : Date.now()).toISOString();
  for (const item of pending) {
    const hashKey = item.hashRecord.keyHash.toLowerCase();
    let existingId = index.get(hashKey);
    if (existingId) {
      skipped.push({ keyId: item.keyId, reason: 'already-imported', existingId });
    } else {
      try {
        const record = store.importLegacyHubKey({
          hubRecord: item.hashRecord,
          label: item.label,
          deviceId: item.deviceId,
          createdAt: item.createdAt,
        });
        index.set(hashKey, record.id);
        existingId = record.id;
        migratedKeys.push({ fromKeyId: item.keyId, toKeyId: record.id, label: record.label });
      } catch (err) {
        skipped.push({ keyId: item.keyId, reason: storeErrorReason(err) });
        continue;
      }
    }
    // Хеш уже есть в personal-keys.json — старую запись больше не считаем активной.
    item.raw.revokedAt = iso;
    item.raw.revokedByVote = null;
    item.raw.revokedReason = 'type-removed';
    item.raw.replacedBy = null;
    item.raw.version = Number.isInteger(item.raw.version) ? item.raw.version + 1 : 1;
    changed = true;
  }

  if (changed) {
    try {
      writeFileAtomic(path.join(home, 'team-keys.json'), `${JSON.stringify(keysInfo.parsed, null, 2)}\n`, 0o600);
    } catch {
      return { migratedKeys, skipped, skippedReason: 'team-keys-write-failed' };
    }
  }
  return { migratedKeys, skipped };
}
