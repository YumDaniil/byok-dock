import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';
import { TeamStore } from './team.mjs';
import { TeamKeyStore, KEYS_SCHEMA_VERSION } from './team-keys.mjs';
import { VoteStore, VOTES_SCHEMA_VERSION } from './vote-store.mjs';
import {
  LimitsStore, LIMIT_PERIODS, LIMIT_BEHAVIORS, MAX_TOKEN_LIMIT, isValidSubjectId,
} from './usage-limits.mjs';

/**
 * Облачная синхронизация команд/связок и связанных метаданных (v0.20.0).
 *
 * В облако (на сервер `/v1/sync/team/:id`) уходит только один пакет на
 * команду, зашифрованный на устройстве AES-256-GCM. Сервер видит лишь
 * `{ iv, ciphertext }` и версию. В открытом виде в пакет попадают только
 * метаданные: состав/роли/права/настройки команды, хеши и метки BYOK-ключей,
 * лимиты, голосования. Сырые BYOK-ключи (`byokdock_...`), ключи провайдеров,
 * vault, пароль аккаунта, hub-ключ и промпты/ответы в пакет не попадают.
 *
 * Ключ пакета: по умолчанию из `syncKey` облачного аккаунта выводится
 * отдельный ключ команды (HMAC-SHA256 с domain separation по cloudTeamId).
 * Для команды из нескольких облачных аккаунтов можно явно задать общий
 * `teamKey` (32 байта, base64) — он хранится только на устройствах.
 */

export const CLOUD_TEAM_PACKAGE_SCHEMA_VERSION = 1;
export const CLOUD_TEAMS_STATE_SCHEMA_VERSION = 1;
export const CLOUD_TEAM_KIND = 'byokdock-cloud-team';
export const CLOUD_TEAMS_FILE = 'cloud-teams.json';

const TEAM_ID_RE = /^team_[0-9a-f]{8,32}$/;
const KEY_ID_RE = /^key_[0-9a-f]{8,32}$/;
const DEVICE_ID_RE = /^dev_[0-9a-f]{16}$/;
const ACCOUNT_ID_RE = /^acc_[0-9a-f]{8,32}$/;
const GROUP_ID_RE = /^(main|members|grp_[0-9a-f]{8,32})$/;

export class CloudTeamsError extends Error {
  constructor(message, code = 'TEAM_CLOUD_ERROR', status = 400) {
    super(message);
    this.name = 'CloudTeamsError';
    this.code = code;
    this.status = status;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isoNow(now) {
  const value = typeof now === 'function' ? Number(now()) : Number(now);
  return new Date(Number.isFinite(value) ? value : Date.now()).toISOString();
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

function isValidIsoDate(value) {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

function isValidTombstoneId(id) {
  if (typeof id !== 'string' || !id || id.length > 200) return false;
  if (id.startsWith('key:')) return KEY_ID_RE.test(id.slice(4));
  if (id.startsWith('subject:')) {
    const parts = id.slice('subject:'.length).split('|');
    if (parts.length !== 3) return false;
    const [keyId, kind, subjectId] = parts;
    return KEY_ID_RE.test(keyId) && isValidSubjectId(kind, subjectId);
  }
  return false;
}

function normalizeTombstones(raw) {
  const out = {};
  if (!isObject(raw)) return out;
  for (const [id, removedAt] of Object.entries(raw)) {
    if (!isValidTombstoneId(id) || !isValidIsoDate(removedAt)) continue;
    out[id] = new Date(Date.parse(removedAt)).toISOString();
  }
  return out;
}

function cleanTombstones(tombstones, limits) {
  const keyLimits = new Map();
  for (const limit of (limits && Array.isArray(limits.limits) ? limits.limits : [])) {
    if (isObject(limit) && typeof limit.keyId === 'string') keyLimits.set(`key:${limit.keyId}`, limit);
  }
  const subjectLimits = new Map();
  for (const limit of (limits && Array.isArray(limits.subjectLimits) ? limits.subjectLimits : [])) {
    if (!isObject(limit)) continue;
    subjectLimits.set(`subject:${limit.keyId}|${limit.subjectKind}|${limit.subjectId}`, limit);
  }
  const out = {};
  for (const [id, removedAt] of Object.entries(normalizeTombstones(tombstones))) {
    const record = keyLimits.get(id) || subjectLimits.get(id);
    if (record && isValidIsoDate(record.updatedAt) && Date.parse(record.updatedAt) >= Date.parse(removedAt)) {
      continue; // лимит создан/изменён позже удаления — tombstone устарел
    }
    out[id] = removedAt;
  }
  return out;
}

/* ------------------------------ Ключи и шифр ------------------------------ */

/** Принять 32-байтный ключ как Buffer/hex/base64/base64url. */
export function normalizeTeamKey(value) {
  if (Buffer.isBuffer(value)) {
    if (value.length === 32) return Buffer.from(value);
    throw new CloudTeamsError('Ключ команды должен быть 32 байта', 'TEAM_KEY_INVALID', 400);
  }
  if (value instanceof Uint8Array) {
    if (value.length === 32) return Buffer.from(value);
    throw new CloudTeamsError('Ключ команды должен быть 32 байта', 'TEAM_KEY_INVALID', 400);
  }
  if (typeof value === 'string') {
    const raw = value.trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      const buf = Buffer.from(raw, 'hex');
      if (buf.length === 32) return buf;
    }
    for (const encoding of ['base64', 'base64url']) {
      try {
        const buf = Buffer.from(raw, encoding);
        if (buf.length === 32) return buf;
      } catch {
        // пробуем следующий вариант
      }
    }
  }
  throw new CloudTeamsError('Некорректный ключ команды', 'TEAM_KEY_INVALID', 400);
}

/** Отдельный ключ команды из syncKey аккаунта (доменное разделение по teamId). */
export function deriveTeamKey(syncKey, cloudTeamId) {
  if (typeof cloudTeamId !== 'string' || !TEAM_ID_RE.test(cloudTeamId)) {
    throw new CloudTeamsError('Некорректный id облачной команды', 'TEAM_INVALID', 400);
  }
  const base = normalizeTeamKey(syncKey);
  return crypto.createHmac('sha256', base).update(`byokdock-cloud-team-v1:${cloudTeamId}`, 'utf8').digest();
}

/** Зашифровать пакет команды в формат сервера `{ iv, ciphertext }`. */
export function encryptTeamPackage(payload, key, cloudTeamId) {
  if (!isObject(payload)) throw new CloudTeamsError('Некорректный командный пакет', 'TEAM_PACKAGE_INVALID', 400);
  if (typeof cloudTeamId !== 'string' || !TEAM_ID_RE.test(cloudTeamId)) {
    throw new CloudTeamsError('Некорректный id облачной команды', 'TEAM_INVALID', 400);
  }
  const keyBuf = normalizeTeamKey(key);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(Buffer.from(`byokdock-cloud-team-v1:${cloudTeamId}`, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64url'),
    ciphertext: Buffer.concat([encrypted, tag]).toString('base64'),
  };
}

/** Расшифровать и проверить базовую оболочку пакета команды. */
export function decryptTeamPackage(blob, key, cloudTeamId) {
  if (!isObject(blob)) throw new CloudTeamsError('Нет облачного пакета команды', 'TEAM_PACKAGE_INVALID', 400);
  if (typeof cloudTeamId !== 'string' || !TEAM_ID_RE.test(cloudTeamId)) {
    throw new CloudTeamsError('Некорректный id облачной команды', 'TEAM_INVALID', 400);
  }
  const keyBuf = normalizeTeamKey(key);
  try {
    const iv = Buffer.from(String(blob.iv || ''), 'base64url');
    const raw = Buffer.from(String(blob.ciphertext || ''), 'base64');
    if (iv.length !== 12 || raw.length < 17) throw new Error('bad length');
    const data = raw.subarray(0, raw.length - 16);
    const tag = raw.subarray(raw.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    decipher.setAAD(Buffer.from(`byokdock-cloud-team-v1:${cloudTeamId}`, 'utf8'));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    const payload = JSON.parse(plain);
    if (!isObject(payload) || payload.schemaVersion !== CLOUD_TEAM_PACKAGE_SCHEMA_VERSION || payload.kind !== CLOUD_TEAM_KIND) {
      throw new CloudTeamsError('Неизвестный формат командного пакета', 'TEAM_PACKAGE_INVALID', 400);
    }
    return payload;
  } catch (err) {
    if (err instanceof CloudTeamsError) throw err;
    throw new CloudTeamsError('Не удалось расшифровать командный пакет: ключ не подходит или пакет повреждён', 'TEAM_DECRYPT_FAILED', 400);
  }
}

/* ------------------------------- Пакет -------------------------------- */

function sanitizeKeyRecord(raw) {
  if (!isObject(raw) || !isObject(raw.hash) || !isObject(raw.hash.keyKdf)) return null;
  if (typeof raw.id !== 'string' || !KEY_ID_RE.test(raw.id)) return null;
  const hash = raw.hash;
  return {
    id: raw.id,
    teamId: raw.teamId,
    type: raw.type,
    label: raw.label,
    deviceId: raw.deviceId === undefined ? null : raw.deviceId,
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    version: raw.version,
    revokedAt: raw.revokedAt || null,
    revokedByVote: raw.revokedByVote || null,
    revokedReason: raw.revokedReason || null,
    replacedBy: raw.replacedBy || null,
    hash: {
      keyHash: hash.keyHash,
      keySalt: hash.keySalt,
      keyKdf: {
        name: 'scrypt',
        N: hash.keyKdf.N,
        r: hash.keyKdf.r,
        p: hash.keyKdf.p,
        keyLen: hash.keyKdf.keyLen,
      },
    },
  };
}

function sanitizeVoteProposal(raw) {
  if (!isObject(raw)) return null;
  return {
    id: raw.id,
    keyKind: raw.keyKind,
    keyId: raw.keyId,
    keyLabel: raw.keyLabel,
    initiatedBy: raw.initiatedBy,
    createdAt: raw.createdAt,
    deadlineKind: raw.deadlineKind,
    durationHours: raw.durationHours === undefined ? null : raw.durationHours,
    deadlineAt: raw.deadlineAt,
    eligible: Array.isArray(raw.eligible) ? [...raw.eligible] : [],
    votes: isObject(raw.votes) ? clone(raw.votes) : {},
    status: raw.status,
    result: raw.result === undefined ? null : clone(raw.result),
    appliedAt: raw.appliedAt || null,
    applyError: raw.applyError || null,
    version: raw.version,
  };
}

function normalizeTeamForRevision(team) {
  if (!isObject(team)) return null;
  const members = (Array.isArray(team.members) ? team.members : [])
    .map((member) => ({
      ...member,
      permissions: Array.isArray(member.permissions) ? [...member.permissions].sort() : [],
    }))
    .sort((a, b) => String(a.deviceId).localeCompare(String(b.deviceId)));
  const memberGroups = (Array.isArray(team.memberGroups) ? team.memberGroups : [])
    .map((group) => ({
      id: group.id,
      name: group.name,
      devices: [...(Array.isArray(group.devices) ? group.devices : [])].sort(),
      accounts: [...(Array.isArray(group.accounts) ? group.accounts : [])].sort(),
    }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return {
    teamId: '@team',
    label: team.label,
    name: team.name,
    ownerDeviceId: team.ownerDeviceId,
    remoteDeviceId: team.remoteDeviceId || null,
    settings: team.settings || null,
    memberGroups,
    members,
  };
}

function normalizeKeysForRevision(keys) {
  if (!isObject(keys)) return { schemaVersion: KEYS_SCHEMA_VERSION, records: [] };
  const records = (Array.isArray(keys.records) ? keys.records : [])
    .map((record) => (isObject(record) ? {
      ...record,
      teamId: '@team',
      hash: isObject(record.hash) ? {
        keyHash: record.hash.keyHash,
        keySalt: record.hash.keySalt,
        keyKdf: record.hash.keyKdf,
      } : record.hash,
    } : record))
    .filter(isObject)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return { schemaVersion: keys.schemaVersion || KEYS_SCHEMA_VERSION, records };
}

function normalizeVotesForRevision(votes) {
  if (!isObject(votes)) return { schemaVersion: VOTES_SCHEMA_VERSION, proposals: [] };
  const proposals = (Array.isArray(votes.proposals) ? votes.proposals : [])
    .filter(isObject)
    .map((proposal) => {
      const votesMap = {};
      for (const key of Object.keys(isObject(proposal.votes) ? proposal.votes : {}).sort()) {
        const vote = proposal.votes[key];
        if (isObject(vote)) votesMap[key] = { choice: vote.choice };
      }
      return {
        id: proposal.id,
        keyKind: proposal.keyKind,
        keyId: proposal.keyId,
        keyLabel: proposal.keyLabel,
        initiatedBy: proposal.initiatedBy,
        createdAt: proposal.createdAt,
        deadlineKind: proposal.deadlineKind,
        durationHours: proposal.durationHours === undefined ? null : proposal.durationHours,
        deadlineAt: proposal.deadlineAt,
        eligible: [...(Array.isArray(proposal.eligible) ? proposal.eligible : [])].sort(),
        votes: votesMap,
        status: proposal.status,
      };
    })
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return { schemaVersion: votes.schemaVersion || VOTES_SCHEMA_VERSION, proposals };
}

function normalizeLimitValues(limit) {
  return {
    period: limit.period,
    tokenLimit: limit.tokenLimit,
    behavior: limit.behavior,
    enabled: limit.enabled !== false,
  };
}

function normalizeLimitsForRevision(limits) {
  if (!isObject(limits)) return { limits: [], subjectLimits: [], tombstones: [] };
  const keyLimits = (Array.isArray(limits.limits) ? limits.limits : [])
    .filter(isObject)
    .map((limit) => ({ keyId: limit.keyId, ...normalizeLimitValues(limit) }))
    .sort((a, b) => String(a.keyId).localeCompare(String(b.keyId)));
  const subjectLimits = (Array.isArray(limits.subjectLimits) ? limits.subjectLimits : [])
    .filter(isObject)
    .map((limit) => ({
      keyId: limit.keyId,
      teamId: '@team',
      subjectKind: limit.subjectKind,
      subjectId: limit.subjectId,
      ...normalizeLimitValues(limit),
    }))
    .sort((a, b) => `${a.keyId}|${a.subjectKind}|${a.subjectId}`.localeCompare(`${b.keyId}|${b.subjectKind}|${b.subjectId}`));
  const tombstones = normalizeTombstones(Object.fromEntries(
    (Array.isArray(limits.tombstones) ? limits.tombstones : [])
      .filter((item) => isObject(item) && typeof item.id === 'string' && isValidIsoDate(item.removedAt))
      .map((item) => [item.id, item.removedAt]),
  ));
  const tombstoneList = Object.entries(tombstones)
    .map(([id, removedAt]) => ({ id, removedAt }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { limits: keyLimits, subjectLimits, tombstones: tombstoneList };
}

/** Ревизия содержимого пакета (без volatile timestamp-полей). */
export function computeTeamPackageRevision(parts = {}) {
  return sha256Hex({
    schemaVersion: CLOUD_TEAM_PACKAGE_SCHEMA_VERSION,
    team: normalizeTeamForRevision(parts.team),
    keys: normalizeKeysForRevision(parts.keys),
    votes: normalizeVotesForRevision(parts.votes),
    limits: normalizeLimitsForRevision(parts.limits),
  });
}

function collectLimitState(limitsStore, localTeamId, keyIds) {
  const limits = [];
  const subjectLimits = [];
  if (!limitsStore || typeof limitsStore.getAll !== 'function') {
    return { limits, subjectLimits };
  }
  const all = limitsStore.getAll();
  for (const keyId of Object.keys(all).sort()) {
    if (!keyIds.has(keyId)) continue; // только ключи этой команды, не hub и не чужие
    const limit = all[keyId];
    if (!isObject(limit)) continue;
    limits.push({
      keyId: limit.keyId,
      period: limit.period,
      tokenLimit: limit.tokenLimit,
      behavior: limit.behavior,
      enabled: limit.enabled !== false,
      updatedAt: limit.updatedAt || null,
      updatedBy: limit.updatedBy || null,
    });
  }
  const subjects = typeof limitsStore.getSubjectLimits === 'function'
    ? limitsStore.getSubjectLimits({ teamId: localTeamId })
    : [];
  for (const raw of Array.isArray(subjects) ? subjects : []) {
    if (!isObject(raw) || !keyIds.has(raw.keyId)) continue;
    subjectLimits.push({
      keyId: raw.keyId,
      teamId: raw.teamId,
      subjectKind: raw.subjectKind,
      subjectId: raw.subjectId,
      period: raw.period,
      tokenLimit: raw.tokenLimit,
      behavior: raw.behavior,
      enabled: raw.enabled !== false,
      updatedAt: raw.updatedAt || null,
      updatedBy: raw.updatedBy || null,
    });
  }
  return { limits, subjectLimits };
}

function currentLimitIds(limitsStore, localTeamId, keyIds) {
  const ids = new Set();
  if (!limitsStore) return ids;
  if (typeof limitsStore.getAll === 'function') {
    for (const keyId of Object.keys(limitsStore.getAll())) {
      if (keyIds.has(keyId)) ids.add(`key:${keyId}`);
    }
  }
  if (typeof limitsStore.getSubjectLimits === 'function') {
    for (const limit of limitsStore.getSubjectLimits({ teamId: localTeamId })) {
      if (limit && keyIds.has(limit.keyId) && isValidSubjectId(limit.subjectKind, limit.subjectId)) {
        ids.add(`subject:${limit.keyId}|${limit.subjectKind}|${limit.subjectId}`);
      }
    }
  }
  return ids;
}

/**
 * Собрать открытый (до шифрования) пакет команды из локальных хранилищ.
 * Сырые BYOK-ключи и приватные ключи устройств сюда не попадают.
 */
export function buildTeamPackage({
  teamStore,
  teamKeys = null,
  voteStore = null,
  limitsStore = null,
  localTeamId = null,
  cloudTeamId = null,
  deviceId = null,
  accountId = null,
  now = () => Date.now(),
  tombstones = {},
} = {}) {
  if (!teamStore) throw new CloudTeamsError('Не задано хранилище команды', 'TEAM_STORE_REQUIRED', 400);
  const teamId = localTeamId || teamStore.getActiveId();
  if (!teamId) throw new CloudTeamsError('Команда ещё не создана', 'TEAM_NOT_FOUND', 404);
  const teamRecord = teamStore.getTeam(teamId);
  if (!teamRecord) throw new CloudTeamsError('Команда не найдена', 'TEAM_NOT_FOUND', 404);
  if (cloudTeamId !== null && cloudTeamId !== undefined && !TEAM_ID_RE.test(cloudTeamId)) {
    throw new CloudTeamsError('Некорректный id облачной команды', 'TEAM_INVALID', 400);
  }

  const team = teamStore.buildTeamSyncPayload(teamId);

  const keyRecords = [];
  if (teamKeys && typeof teamKeys.buildSyncPayload === 'function') {
    const snapshot = teamKeys.buildSyncPayload(teamId);
    for (const raw of Array.isArray(snapshot.records) ? snapshot.records : []) {
      const clean = sanitizeKeyRecord(raw);
      if (clean) keyRecords.push(clean);
    }
  }
  const keys = { schemaVersion: KEYS_SCHEMA_VERSION, records: keyRecords };
  const keyIds = new Set(keyRecords.map((record) => record.id));

  let votes = { schemaVersion: VOTES_SCHEMA_VERSION, proposals: [] };
  let activeId = null;
  try { activeId = teamStore.getActiveId(); } catch { activeId = null; }
  if (voteStore && typeof voteStore.buildSyncPayload === 'function' && activeId === teamId) {
    const snapshot = voteStore.buildSyncPayload();
    votes = {
      schemaVersion: VOTES_SCHEMA_VERSION,
      proposals: (Array.isArray(snapshot.proposals) ? snapshot.proposals : [])
        .map(sanitizeVoteProposal)
        .filter(Boolean),
    };
  }

  const collected = collectLimitState(limitsStore, teamId, keyIds);
  const cleanTombs = cleanTombstones(tombstones, collected);
  const limits = {
    schemaVersion: 1,
    limits: collected.limits,
    subjectLimits: collected.subjectLimits,
    tombstones: Object.entries(cleanTombs)
      .map(([id, removedAt]) => ({ id, removedAt }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };

  const revision = computeTeamPackageRevision({ team, keys, votes, limits });
  return {
    schemaVersion: CLOUD_TEAM_PACKAGE_SCHEMA_VERSION,
    kind: CLOUD_TEAM_KIND,
    cloudTeamId: cloudTeamId || null,
    localTeamId: teamId,
    updatedAt: isoNow(now),
    revision,
    source: {
      deviceId: deviceId || teamStore.ensureIdentity().deviceId,
      accountId: accountId || null,
    },
    team,
    keys,
    votes,
    limits,
  };
}

/* ------------------------------ Применение ------------------------------ */

function timestampMs(limit) {
  return limit && isValidIsoDate(limit.updatedAt) ? Date.parse(limit.updatedAt) : 0;
}

function sameLimitValues(a, b) {
  if (!a || !b) return false;
  return a.period === b.period
    && Number(a.tokenLimit) === Number(b.tokenLimit)
    && a.behavior === b.behavior
    && (a.enabled !== false) === (b.enabled !== false);
}

/** Детерминированный выбор более новой записи лимита (по updatedAt, затем по значению). */
function pickRemoteLimit(remote, local) {
  const rt = timestampMs(remote);
  const lt = timestampMs(local);
  if (rt !== lt) return rt > lt;
  return stableStringify(normalizeLimitValues(remote)) > stableStringify(normalizeLimitValues(local));
}

function sanitizeIncomingKeyLimit(raw) {
  if (!isObject(raw)) return null;
  if (typeof raw.keyId !== 'string' || !KEY_ID_RE.test(raw.keyId)) return null;
  if (!LIMIT_PERIODS.includes(raw.period) || !LIMIT_BEHAVIORS.includes(raw.behavior)) return null;
  const tokenLimit = Number(raw.tokenLimit);
  if (!Number.isFinite(tokenLimit) || tokenLimit < 1 || tokenLimit > MAX_TOKEN_LIMIT || Math.floor(tokenLimit) !== tokenLimit) return null;
  return {
    keyId: raw.keyId,
    period: raw.period,
    tokenLimit,
    behavior: raw.behavior,
    enabled: raw.enabled !== false,
    updatedAt: isValidIsoDate(raw.updatedAt) ? raw.updatedAt : null,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy.slice(0, 64) : null,
  };
}

function sanitizeIncomingSubjectLimit(raw, localTeamId) {
  if (!isObject(raw)) return null;
  if (typeof raw.keyId !== 'string' || !KEY_ID_RE.test(raw.keyId)) return null;
  if (typeof raw.teamId !== 'string' || !TEAM_ID_RE.test(raw.teamId)) return null;
  if (!isValidSubjectId(raw.subjectKind, raw.subjectId)) return null;
  if (!LIMIT_PERIODS.includes(raw.period) || !LIMIT_BEHAVIORS.includes(raw.behavior)) return null;
  const tokenLimit = Number(raw.tokenLimit);
  if (!Number.isFinite(tokenLimit) || tokenLimit < 1 || tokenLimit > MAX_TOKEN_LIMIT || Math.floor(tokenLimit) !== tokenLimit) return null;
  return {
    keyId: raw.keyId,
    teamId: localTeamId,
    subjectKind: raw.subjectKind,
    subjectId: raw.subjectId,
    period: raw.period,
    tokenLimit,
    behavior: raw.behavior,
    enabled: raw.enabled !== false,
    updatedAt: isValidIsoDate(raw.updatedAt) ? raw.updatedAt : null,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy.slice(0, 64) : null,
  };
}

function applyLimitsPayload({ limitsStore, localTeamId, limitsPayload, summary, extraTombstones = null }) {
  if (!limitsStore || !isObject(limitsPayload)) return;
  const remoteLimits = Array.isArray(limitsPayload.limits) ? limitsPayload.limits.slice(0, 2000) : [];
  const remoteSubjects = Array.isArray(limitsPayload.subjectLimits) ? limitsPayload.subjectLimits.slice(0, 5000) : [];
  const tombstones = new Map();
  for (const item of Array.isArray(limitsPayload.tombstones) ? limitsPayload.tombstones : []) {
    if (!isObject(item) || !isValidTombstoneId(item.id) || !isValidIsoDate(item.removedAt)) continue;
    const prev = tombstones.get(item.id);
    if (!prev || Date.parse(item.removedAt) > Date.parse(prev)) tombstones.set(item.id, new Date(Date.parse(item.removedAt)).toISOString());
  }
  for (const [id, removedAt] of Object.entries(normalizeTombstones(extraTombstones))) {
    if (!tombstones.has(id) || Date.parse(removedAt) > Date.parse(tombstones.get(id))) tombstones.set(id, removedAt);
  }
  const seen = new Set();

  const handleKeyLimit = (clean) => {
    if (!clean) return;
    const id = `key:${clean.keyId}`;
    seen.add(id);
    const local = limitsStore.get(clean.keyId);
    const tomb = tombstones.get(id);
    const tombMs = tomb ? Date.parse(tomb) : null;
    if (tombMs !== null && (!local || tombMs >= timestampMs(local)) && tombMs >= timestampMs(clean)) {
      if (local && limitsStore.remove(clean.keyId)) summary.limits.removed += 1;
      return;
    }
    if (local && sameLimitValues(clean, local)) return;
    if (local && !pickRemoteLimit(clean, local)) return;
    try {
      limitsStore.set({
        keyId: clean.keyId,
        period: clean.period,
        tokenLimit: clean.tokenLimit,
        behavior: clean.behavior,
        enabled: clean.enabled,
      }, { actor: clean.updatedBy || null });
      summary.limits.limitsSet += 1;
    } catch {
      // некорректная запись пропускается
    }
  };

  const handleSubjectLimit = (clean) => {
    if (!clean) return;
    const id = `subject:${clean.keyId}|${clean.subjectKind}|${clean.subjectId}`;
    seen.add(id);
    const local = limitsStore.getSubjectLimit(clean.keyId, clean.subjectKind, clean.subjectId);
    const tomb = tombstones.get(id);
    const tombMs = tomb ? Date.parse(tomb) : null;
    if (tombMs !== null && (!local || tombMs >= timestampMs(local)) && tombMs >= timestampMs(clean)) {
      if (local && limitsStore.removeSubjectLimit(clean.keyId, clean.subjectKind, clean.subjectId)) summary.limits.removed += 1;
      return;
    }
    if (local && sameLimitValues(clean, local)) return;
    if (local && !pickRemoteLimit(clean, local)) return;
    try {
      limitsStore.setSubjectLimit({
        keyId: clean.keyId,
        teamId: localTeamId,
        subjectKind: clean.subjectKind,
        subjectId: clean.subjectId,
        period: clean.period,
        tokenLimit: clean.tokenLimit,
        behavior: clean.behavior,
        enabled: clean.enabled,
      }, { actor: clean.updatedBy || null });
      summary.limits.subjectLimitsSet += 1;
    } catch {
      // некорректная запись пропускается
    }
  };

  const allowedCriteria = summary.allowedKeyIds;
  const allowed = (keyId) => !allowedCriteria || allowedCriteria.has(keyId);

  for (const raw of remoteLimits) {
    const clean = sanitizeIncomingKeyLimit(raw);
    if (!clean || !allowed(clean.keyId)) continue;
    handleKeyLimit(clean);
  }
  for (const raw of remoteSubjects) {
    const clean = sanitizeIncomingSubjectLimit(raw, localTeamId);
    if (!clean || !allowed(clean.keyId)) continue;
    handleSubjectLimit(clean);
  }
  // Tombstones без записи в пакете (удаление на другом устройстве).
  for (const [id, removedAt] of tombstones) {
    if (seen.has(id)) continue;
    const tombMs = Date.parse(removedAt);
    if (id.startsWith('key:')) {
      const keyId = id.slice(4);
      if (!allowed(keyId)) continue;
      const local = limitsStore.get(keyId);
      if (local && tombMs >= timestampMs(local) && limitsStore.remove(keyId)) summary.limits.removed += 1;
    } else if (id.startsWith('subject:')) {
      const [keyId, kind, subjectId] = id.slice('subject:'.length).split('|');
      if (!allowed(keyId)) continue;
      const local = limitsStore.getSubjectLimit(keyId, kind, subjectId);
      if (local && tombMs >= timestampMs(local) && limitsStore.removeSubjectLimit(keyId, kind, subjectId)) summary.limits.removed += 1;
    }
  }
}

/**
 * Применить удалённый пакет к локальным хранилищам.
 * `applyTeam: false` — не трогать состав команды (нужно при конфликте, когда
 * локальные изменения состава должны победить), но слить ключи/голоса/лимиты.
 */
export function applyTeamPackage({
  teamStore,
  teamKeys = null,
  voteStore = null,
  limitsStore = null,
  payload,
  localTeamId = null,
  now = () => Date.now(),
  applyTeam = true,
  tombstones = null,
} = {}) {
  if (!isObject(payload) || payload.schemaVersion !== CLOUD_TEAM_PACKAGE_SCHEMA_VERSION || payload.kind !== CLOUD_TEAM_KIND) {
    throw new CloudTeamsError('Некорректный командный пакет', 'TEAM_PACKAGE_INVALID', 400);
  }
  if (!teamStore) throw new CloudTeamsError('Не задано хранилище команды', 'TEAM_STORE_REQUIRED', 400);
  const teamId = localTeamId || payload.localTeamId;
  if (!teamId || !TEAM_ID_RE.test(teamId)) throw new CloudTeamsError('Некорректный id локальной команды', 'TEAM_INVALID', 400);
  if (!teamStore.getTeamById(teamId)) throw new CloudTeamsError('Локальная команда не найдена', 'TEAM_NOT_FOUND', 404);

  const summary = {
    team: { applied: false },
    votes: null,
    keys: null,
    limits: { limitsSet: 0, subjectLimitsSet: 0, removed: 0 },
  };

  if (applyTeam && isObject(payload.team)) {
    const snapshot = { ...payload.team, teamId };
    const localTeam = teamStore.getTeamById(teamId);
    const activeIds = new Set(localTeam.members.filter((m) => !m.revokedAt).map((m) => m.deviceId));
    const candidates = [];
    for (const id of [localTeam.ownerDeviceId, snapshot.ownerDeviceId, ...localTeam.members.map((m) => m.deviceId)]) {
      if (id && activeIds.has(id) && !candidates.includes(id)) candidates.push(id);
    }
    let applied = false;
    let lastError = null;
    for (const actorId of candidates) {
      try {
        teamStore.applyTeamSync(snapshot, { actorId, teamId });
        applied = true;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    summary.team = applied
      ? { applied: true }
      : { applied: false, error: lastError && lastError.code ? lastError.code : 'TEAM_SYNC_FAILED', message: lastError && lastError.message ? lastError.message : null };
  }

  // Голоса применяем раньше ключей: удаление BYOK-ключа проверяется по прошёдшему голосованию.
  if (voteStore && isObject(payload.votes)) {
    let activeId = null;
    try { activeId = teamStore.getActiveId(); } catch { activeId = null; }
    if (activeId === teamId) {
      try {
        summary.votes = voteStore.applySync(payload.votes, { actorId: null });
      } catch (err) {
        summary.votes = { error: err && err.code ? err.code : 'VOTE_SYNC_FAILED' };
      }
    } else {
      summary.votes = { skipped: 'not-active' };
    }
  }

  if (teamKeys && isObject(payload.keys)) {
    const records = (Array.isArray(payload.keys.records) ? payload.keys.records : [])
      .filter(isObject)
      .map((record) => ({ ...record, teamId }));
    try {
      summary.keys = teamKeys.applySync(
        { schemaVersion: payload.keys.schemaVersion || KEYS_SCHEMA_VERSION, records },
        {
          teamId,
          actorId: null,
          isVotePassed: (voteId, info) => (voteStore ? voteStore.isPassed(voteId, info) : false),
        },
      );
    } catch (err) {
      summary.keys = { error: err && err.code ? err.code : 'KEY_SYNC_FAILED' };
    }
  }

  summary.allowedKeyIds = new Set(
    (isObject(payload.keys) && Array.isArray(payload.keys.records) ? payload.keys.records : [])
      .filter((record) => isObject(record) && typeof record.id === 'string' && KEY_ID_RE.test(record.id))
      .map((record) => record.id),
  );
  if (limitsStore && isObject(payload.limits)) {
    applyLimitsPayload({ limitsStore, localTeamId: teamId, limitsPayload: payload.limits, summary, extraTombstones: tombstones });
  }
  delete summary.allowedKeyIds;
  return summary;
}

/* --------------------------- Клиент облачных команд --------------------------- */

function blankEntry(cloudTeamId) {
  return {
    cloudTeamId,
    localTeamId: null,
    cloudName: null,
    role: null,
    ownerAccountId: null,
    lastVersion: 0,
    lastSyncAt: null,
    lastError: null,
    lastRevision: null,
    lastLimitIds: null,
    tombstones: {},
    teamKey: null,
  };
}

function normalizeEntry(raw, fallbackId) {
  if (!isObject(raw)) return null;
  const cloudTeamId = typeof raw.cloudTeamId === 'string' && TEAM_ID_RE.test(raw.cloudTeamId) ? raw.cloudTeamId : fallbackId;
  if (!cloudTeamId || !TEAM_ID_RE.test(cloudTeamId)) return null;
  return {
    cloudTeamId,
    localTeamId: typeof raw.localTeamId === 'string' && TEAM_ID_RE.test(raw.localTeamId) ? raw.localTeamId : null,
    cloudName: typeof raw.cloudName === 'string' ? raw.cloudName : null,
    role: typeof raw.role === 'string' ? raw.role : null,
    ownerAccountId: typeof raw.ownerAccountId === 'string' ? raw.ownerAccountId : null,
    lastVersion: Number.isInteger(raw.lastVersion) && raw.lastVersion >= 0 ? raw.lastVersion : 0,
    lastSyncAt: isValidIsoDate(raw.lastSyncAt) ? raw.lastSyncAt : null,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    lastRevision: typeof raw.lastRevision === 'string' ? raw.lastRevision : null,
    lastLimitIds: Array.isArray(raw.lastLimitIds) ? raw.lastLimitIds.filter((id) => typeof id === 'string') : null,
    tombstones: normalizeTombstones(raw.tombstones),
    teamKey: typeof raw.teamKey === 'string' && raw.teamKey ? raw.teamKey : null,
  };
}

/** Публичное представление привязки: без самого общего teamKey. */
function publicEntry(entry) {
  if (!entry) return null;
  const out = clone(entry);
  out.hasTeamKey = Boolean(entry.teamKey);
  delete out.teamKey;
  return out;
}

export class CloudTeamSync {
  constructor({
    client,
    home = null,
    teamStore = null,
    teamKeys = null,
    voteStore = null,
    limitsStore = null,
    now = () => Date.now(),
    teamKey = null,
  } = {}) {
    if (!client || typeof client._request !== 'function') {
      throw new CloudTeamsError('Не задан облачный клиент с методом _request', 'TEAM_CLIENT_REQUIRED', 400);
    }
    const baseHome = home || client.home || null;
    if (!baseHome) throw new CloudTeamsError('Не задан каталог данных устройства', 'TEAM_NO_HOME', 400);
    this.client = client;
    this.home = baseHome;
    this.now = now;
    this.teamKey = teamKey || null;
    this.teamStore = teamStore || new TeamStore({ home: baseHome, now });
    this.teamKeys = teamKeys || new TeamKeyStore({ home: baseHome, teamStore: this.teamStore, now });
    this.voteStore = voteStore || new VoteStore({ home: baseHome, teamStore: this.teamStore, now });
    this.limitsStore = limitsStore || new LimitsStore({ home: baseHome, now });
    this.stateFile = path.join(baseHome, CLOUD_TEAMS_FILE);
    this._state = null;
  }

  _requireAuth() {
    if (this.client && this.client.config && !this.client.config.token) {
      throw new CloudTeamsError('Сначала войдите в облачный аккаунт', 'AUTH_REQUIRED', 401);
    }
  }

  _readState() {
    if (this._state) return this._state;
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw new CloudTeamsError('Не удалось прочитать cloud-teams.json', 'TEAM_STATE_INVALID', 400);
    }
    if (parsed === null) {
      this._state = { schemaVersion: CLOUD_TEAMS_STATE_SCHEMA_VERSION, teams: {} };
      return this._state;
    }
    if (!isObject(parsed) || parsed.schemaVersion !== CLOUD_TEAMS_STATE_SCHEMA_VERSION || !isObject(parsed.teams)) {
      throw new CloudTeamsError('Файл облачных команд повреждён', 'TEAM_STATE_INVALID', 400);
    }
    const teams = {};
    for (const [id, raw] of Object.entries(parsed.teams)) {
      const entry = normalizeEntry(raw, id);
      if (entry) teams[entry.cloudTeamId] = entry;
    }
    this._state = { schemaVersion: CLOUD_TEAMS_STATE_SCHEMA_VERSION, teams };
    return this._state;
  }

  _writeState() {
    if (!this._state) return;
    writeFileAtomic(
      this.stateFile,
      `${JSON.stringify({ schemaVersion: CLOUD_TEAMS_STATE_SCHEMA_VERSION, teams: this._state.teams }, null, 2)}\n`,
      0o600,
    );
  }

  _saveState() {
    this._writeState();
  }

  _findByLocal(teamId, state = null) {
    const data = state || this._readState();
    return Object.values(data.teams).find((entry) => entry.localTeamId === teamId) || null;
  }

  _resolveEntry({ localTeamId = null, cloudTeamId = null, create = false } = {}) {
    const state = this._readState();
    let entry = null;
    if (cloudTeamId !== null && cloudTeamId !== undefined) {
      if (typeof cloudTeamId !== 'string' || !TEAM_ID_RE.test(cloudTeamId)) {
        throw new CloudTeamsError('Некорректный id облачной команды', 'TEAM_INVALID', 400);
      }
      entry = state.teams[cloudTeamId] || null;
      if (!entry && create) {
        entry = blankEntry(cloudTeamId);
        state.teams[cloudTeamId] = entry;
      }
      if (entry && localTeamId && entry.localTeamId && entry.localTeamId !== localTeamId) {
        throw new CloudTeamsError('Облачная команда уже привязана к другой локальной команде', 'TEAM_LINK_MISMATCH', 409);
      }
      return { entry, state };
    }
    if (localTeamId !== null && localTeamId !== undefined) {
      if (typeof localTeamId !== 'string' || !TEAM_ID_RE.test(localTeamId)) {
        throw new CloudTeamsError('Некорректный id локальной команды', 'TEAM_INVALID', 400);
      }
      entry = this._findByLocal(localTeamId, state);
      if (!entry && create) {
        const active = this.teamStore.getActiveId();
        if (active !== localTeamId) entry = null;
      }
      return { entry, state };
    }
    const active = this.teamStore.getActiveId();
    if (active) entry = this._findByLocal(active, state);
    if (!entry) {
      const mapped = Object.values(state.teams).filter((item) => item.localTeamId);
      if (mapped.length === 1) entry = mapped[0];
    }
    return { entry, state };
  }

  _keyFor(entry, teamKeyOverride = null) {
    const raw = teamKeyOverride || (entry && entry.teamKey) || this.teamKey;
    if (raw) return normalizeTeamKey(raw);
    const syncKey = this.client && this.client.config ? this.client.config.syncKey : null;
    if (!syncKey) {
      throw new CloudTeamsError('Нет ключа синхронизации: войдите в облачный аккаунт заново', 'TEAM_KEY_MISSING', 401);
    }
    return deriveTeamKey(syncKey, entry.cloudTeamId);
  }

  listMappings() {
    const state = this._readState();
    return Object.values(state.teams)
      .map((entry) => publicEntry(entry))
      .sort((a, b) => a.cloudTeamId.localeCompare(b.cloudTeamId));
  }

  getMapping(cloudTeamId) {
    if (typeof cloudTeamId !== 'string' || !TEAM_ID_RE.test(cloudTeamId)) return null;
    const entry = this._readState().teams[cloudTeamId];
    return entry ? publicEntry(entry) : null;
  }

  getMappingByLocal(localTeamId) {
    if (typeof localTeamId !== 'string' || !TEAM_ID_RE.test(localTeamId)) return null;
    const entry = this._findByLocal(localTeamId);
    return entry ? publicEntry(entry) : null;
  }

  setTeamKey({ cloudTeamId = null, localTeamId = null, teamKey } = {}) {
    const { entry } = this._resolveEntry({ localTeamId, cloudTeamId });
    if (!entry) throw new CloudTeamsError('Команда не привязана к облачной команде', 'TEAM_NOT_LINKED', 400);
    entry.teamKey = normalizeTeamKey(teamKey).toString('base64');
    this._saveState();
    return publicEntry(entry);
  }

  linkTeam({ localTeamId, cloudTeamId, cloudName = null, role = null, teamKey = null } = {}) {
    if (typeof localTeamId !== 'string' || !TEAM_ID_RE.test(localTeamId)) {
      throw new CloudTeamsError('Некорректный id локальной команды', 'TEAM_INVALID', 400);
    }
    if (typeof cloudTeamId !== 'string' || !TEAM_ID_RE.test(cloudTeamId)) {
      throw new CloudTeamsError('Некорректный id облачной команды', 'TEAM_INVALID', 400);
    }
    if (!this.teamStore.getTeamById(localTeamId)) {
      throw new CloudTeamsError('Локальная команда не найдена', 'TEAM_NOT_FOUND', 404);
    }
    const state = this._readState();
    const existingForLocal = this._findByLocal(localTeamId, state);
    if (existingForLocal && existingForLocal.cloudTeamId !== cloudTeamId) {
      throw new CloudTeamsError('Локальная команда уже привязана к другой облачной команде', 'TEAM_ALREADY_LINKED', 409);
    }
    const entry = state.teams[cloudTeamId] || blankEntry(cloudTeamId);
    state.teams[cloudTeamId] = entry;
    entry.localTeamId = localTeamId;
    if (typeof cloudName === 'string') entry.cloudName = cloudName;
    if (typeof role === 'string') entry.role = role;
    if (teamKey) entry.teamKey = normalizeTeamKey(teamKey).toString('base64');
    this._saveState();
    return publicEntry(entry);
  }

  unlinkTeam({ localTeamId = null, cloudTeamId = null } = {}) {
    const { entry, state } = this._resolveEntry({ localTeamId, cloudTeamId });
    if (!entry) return false;
    delete state.teams[entry.cloudTeamId];
    this._saveState();
    return true;
  }

  async listCloudTeams() {
    this._requireAuth();
    const result = await this.client._request('/v1/teams');
    const teams = Array.isArray(result.teams) ? result.teams : [];
    const state = this._readState();
    let changed = false;
    for (const team of teams) {
      if (!isObject(team) || typeof team.id !== 'string' || !TEAM_ID_RE.test(team.id)) continue;
      const entry = state.teams[team.id];
      if (!entry) continue;
      if (typeof team.name === 'string' && entry.cloudName !== team.name) { entry.cloudName = team.name; changed = true; }
      if (typeof team.role === 'string' && entry.role !== team.role) { entry.role = team.role; changed = true; }
      if (typeof team.ownerAccountId === 'string' && entry.ownerAccountId !== team.ownerAccountId) { entry.ownerAccountId = team.ownerAccountId; changed = true; }
    }
    if (changed) this._saveState();
    return {
      teams: teams.map((team) => {
        const entry = isObject(team) ? state.teams[team.id] : null;
        return {
          ...team,
          mapped: Boolean(entry),
          localTeamId: entry ? entry.localTeamId : null,
        };
      }),
    };
  }

  async createCloudTeam({ name = 'Команда', localTeamId = null, createLocalTeam = false, label = 'команда' } = {}) {
    this._requireAuth();
    if (localTeamId) {
      if (typeof localTeamId !== 'string' || !TEAM_ID_RE.test(localTeamId) || !this.teamStore.getTeamById(localTeamId)) {
        throw new CloudTeamsError('Локальная команда не найдена', 'TEAM_NOT_FOUND', 404);
      }
      const existingForLocal = this._findByLocal(localTeamId);
      if (existingForLocal) {
        throw new CloudTeamsError('Локальная команда уже привязана к облачной команде', 'TEAM_ALREADY_LINKED', 409);
      }
    }
    const result = await this.client._request('/v1/teams', { method: 'POST', body: { name } });
    const team = isObject(result.team) ? result.team : null;
    if (!team || typeof team.id !== 'string' || !TEAM_ID_RE.test(team.id)) {
      throw new CloudTeamsError('Сервер не вернул облачную команду', 'TEAM_CLOUD_INVALID', 502);
    }
    let localId = localTeamId;
    if (!localId) {
      const active = this.teamStore.getActiveId();
      if (active && !this._findByLocal(active)) localId = active;
      else if (createLocalTeam) localId = this.teamStore.createTeam({ label, name: team.name || name }).id;
    }
    const state = this._readState();
    const entry = state.teams[team.id] || blankEntry(team.id);
    state.teams[team.id] = entry;
    if (localId) {
      const existingForLocal = this._findByLocal(localId, state);
      if (existingForLocal && existingForLocal.cloudTeamId !== team.id) {
        throw new CloudTeamsError('Локальная команда уже привязана к другой облачной команде', 'TEAM_ALREADY_LINKED', 409);
      }
      entry.localTeamId = localId;
    }
    entry.cloudName = typeof team.name === 'string' ? team.name : null;
    entry.role = typeof team.role === 'string' ? team.role : 'owner';
    entry.ownerAccountId = typeof team.ownerAccountId === 'string' ? team.ownerAccountId : (this.client.config && this.client.config.account ? this.client.config.account.id : null);
    this._saveState();
    return { team, mapping: publicEntry(entry) };
  }

  async invite({ cloudTeamId = null, localTeamId = null, expiresInMs } = {}) {
    this._requireAuth();
    const { entry } = this._resolveEntry({ localTeamId, cloudTeamId });
    if (!entry) throw new CloudTeamsError('Команда не привязана к облачной команде', 'TEAM_NOT_LINKED', 400);
    const body = expiresInMs === undefined ? {} : { expiresInMs };
    const result = await this.client._request(`/v1/teams/${encodeURIComponent(entry.cloudTeamId)}/invites`, { method: 'POST', body });
    return {
      code: result.code,
      teamId: result.teamId || entry.cloudTeamId,
      expiresAt: result.expiresAt || null,
    };
  }

  async joinCloudTeam({ code, localTeamId = null, teamKey = null } = {}) {
    this._requireAuth();
    if (localTeamId) {
      if (typeof localTeamId !== 'string' || !TEAM_ID_RE.test(localTeamId) || !this.teamStore.getTeamById(localTeamId)) {
        throw new CloudTeamsError('Локальная команда не найдена', 'TEAM_NOT_FOUND', 404);
      }
      const existingForLocal = this._findByLocal(localTeamId);
      if (existingForLocal) {
        throw new CloudTeamsError('Локальная команда уже привязана к облачной команде', 'TEAM_ALREADY_LINKED', 409);
      }
    }
    const result = await this.client._request('/v1/teams/join', { method: 'POST', body: { code: String(code || '').trim() } });
    const team = isObject(result.team) ? result.team : null;
    if (!team || typeof team.id !== 'string' || !TEAM_ID_RE.test(team.id)) {
      throw new CloudTeamsError('Сервер не вернул облачную команду', 'TEAM_CLOUD_INVALID', 502);
    }
    const state = this._readState();
    const entry = state.teams[team.id] || blankEntry(team.id);
    state.teams[team.id] = entry;
    if (localTeamId) {
      const existingForLocal = this._findByLocal(localTeamId, state);
      if (existingForLocal && existingForLocal.cloudTeamId !== team.id) {
        throw new CloudTeamsError('Локальная команда уже привязана к другой облачной команде', 'TEAM_ALREADY_LINKED', 409);
      }
      entry.localTeamId = localTeamId;
    }
    entry.cloudName = typeof team.name === 'string' ? team.name : null;
    entry.role = typeof team.role === 'string' ? team.role : 'member';
    entry.ownerAccountId = typeof team.ownerAccountId === 'string' ? team.ownerAccountId : null;
    if (teamKey) entry.teamKey = normalizeTeamKey(teamKey).toString('base64');
    this._saveState();
    return { team, mapping: publicEntry(entry) };
  }

  async leaveCloudTeam({ cloudTeamId = null, localTeamId = null, clearLocal = false } = {}) {
    this._requireAuth();
    const { entry, state } = this._resolveEntry({ localTeamId, cloudTeamId });
    if (!entry) throw new CloudTeamsError('Команда не привязана к облачной команде', 'TEAM_NOT_LINKED', 400);
    await this.client._request(`/v1/teams/${encodeURIComponent(entry.cloudTeamId)}/leave`, { method: 'POST' });
    const localId = entry.localTeamId;
    delete state.teams[entry.cloudTeamId];
    this._saveState();
    let clearedLocal = false;
    if (clearLocal && localId) {
      this.teamStore.clearTeam({ teamId: localId });
      clearedLocal = true;
    }
    return { ok: true, cloudTeamId: entry.cloudTeamId, localTeamId: localId, clearedLocal };
  }

  _currentLimitIds(localTeamId) {
    const snapshot = this.teamKeys.buildSyncPayload(localTeamId);
    const keyIds = new Set((Array.isArray(snapshot.records) ? snapshot.records : []).map((record) => record.id));
    return currentLimitIds(this.limitsStore, localTeamId, keyIds);
  }

  _cleanupTombstones(entry, localTeamId) {
    if (!entry || !isObject(entry.tombstones)) return;
    const snapshot = this.teamKeys.buildSyncPayload(localTeamId);
    const keyIds = new Set((Array.isArray(snapshot.records) ? snapshot.records : []).map((record) => record.id));
    for (const [id, removedAt] of Object.entries(entry.tombstones)) {
      let record = null;
      if (id.startsWith('key:')) {
        const keyId = id.slice(4);
        if (keyIds.has(keyId)) record = this.limitsStore.get(keyId);
      } else if (id.startsWith('subject:')) {
        const [keyId, kind, subjectId] = id.slice('subject:'.length).split('|');
        if (keyIds.has(keyId)) record = this.limitsStore.getSubjectLimit(keyId, kind, subjectId);
      }
      if (record && timestampMs(record) >= Date.parse(removedAt)) delete entry.tombstones[id];
    }
  }

  /** Собрать локальный пакет с учётом tombstone-меток лимитов. */
  buildLocalPackage({ localTeamId = null, cloudTeamId = null } = {}) {
    const { entry, state } = this._resolveEntry({ localTeamId, cloudTeamId });
    let localId = localTeamId || (entry ? entry.localTeamId : null) || this.teamStore.getActiveId();
    if (!localId) throw new CloudTeamsError('Команда ещё не создана', 'TEAM_NOT_FOUND', 404);
    let cloudId = cloudTeamId || (entry ? entry.cloudTeamId : null);
    if (!cloudId) throw new CloudTeamsError('Команда не привязана к облачной команде', 'TEAM_NOT_LINKED', 400);
    if (!entry) throw new CloudTeamsError('Облачная команда не найдена в локальных привязках', 'TEAM_NOT_LINKED', 400);
    if (!entry.localTeamId) {
      if (!localTeamId) throw new CloudTeamsError('Облачная команда не привязана к локальной команде', 'TEAM_NOT_LINKED', 400);
      const existingForLocal = this._findByLocal(localId, state);
      if (existingForLocal && existingForLocal.cloudTeamId !== cloudId) {
        throw new CloudTeamsError('Локальная команда уже привязана к другой облачной команде', 'TEAM_ALREADY_LINKED', 409);
      }
      entry.localTeamId = localId;
    }
    localId = entry.localTeamId;
    cloudId = entry.cloudTeamId;
    if (!isObject(entry.tombstones)) entry.tombstones = {};
    let tombstoneChanged = false;
    // Удаление лимита через LimitsStore (в обход модуля) ловим по прошлому снимку id.
    if (Array.isArray(entry.lastLimitIds)) {
      const currentIds = this._currentLimitIds(localId);
      for (const id of entry.lastLimitIds) {
        if (!currentIds.has(id) && !entry.tombstones[id]) {
          entry.tombstones[id] = isoNow(this.now);
          tombstoneChanged = true;
        }
      }
    }
    const pkg = buildTeamPackage({
      teamStore: this.teamStore,
      teamKeys: this.teamKeys,
      voteStore: this.voteStore,
      limitsStore: this.limitsStore,
      localTeamId: localId,
      cloudTeamId: cloudId,
      deviceId: this.teamStore.ensureIdentity().deviceId,
      accountId: this.client && this.client.config && this.client.config.account ? this.client.config.account.id : null,
      now: this.now,
      tombstones: entry.tombstones,
    });
    // Устаревшие tombstone'ы (лимит пересоздан) убираем из состояния.
    const before = Object.keys(entry.tombstones).length;
    this._cleanupTombstones(entry, localId);
    if (Object.keys(entry.tombstones).length !== before) tombstoneChanged = true;
    if (tombstoneChanged) this._saveState();
    return pkg;
  }

  async syncTeam({ localTeamId = null, cloudTeamId = null, teamKey = null, maxAttempts = 3 } = {}) {
    this._requireAuth();
    const { entry } = this._resolveEntry({ localTeamId, cloudTeamId });
    if (!entry || !entry.localTeamId) {
      throw new CloudTeamsError('Команда не привязана к локальной команде', 'TEAM_NOT_LINKED', 400);
    }
    const localId = entry.localTeamId;
    const cloudId = entry.cloudTeamId;
    if (!this.teamStore.getTeamById(localId)) throw new CloudTeamsError('Локальная команда не найдена', 'TEAM_NOT_FOUND', 404);
    const key = this._keyFor(entry, teamKey);
    const attempts = Math.max(1, Number(maxAttempts) || 1);
    let applied = false;
    let lastApply = null;

    try {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const localPkg = this.buildLocalPackage({ localTeamId: localId, cloudTeamId: cloudId });
        const remoteResult = await this.client._request(`/v1/sync/team/${encodeURIComponent(cloudId)}`);
        const blob = remoteResult && remoteResult.blob ? remoteResult.blob : null;
        let remotePkg = null;
        if (blob) {
          remotePkg = decryptTeamPackage(blob, key, cloudId);
          if (remotePkg.cloudTeamId && remotePkg.cloudTeamId !== cloudId) {
            throw new CloudTeamsError('Пакет относится к другой команде', 'TEAM_PACKAGE_MISMATCH', 400);
          }
          if (remotePkg.limits && Array.isArray(remotePkg.limits.tombstones)) {
            for (const item of remotePkg.limits.tombstones) {
              if (!isObject(item) || !isValidTombstoneId(item.id) || !isValidIsoDate(item.removedAt)) continue;
              const current = entry.tombstones[item.id];
              if (!current || Date.parse(item.removedAt) > Date.parse(current)) {
                entry.tombstones[item.id] = new Date(Date.parse(item.removedAt)).toISOString();
              }
            }
          }
        }

        if (blob && remotePkg && remotePkg.revision === localPkg.revision) {
          entry.lastVersion = Number(blob.version) || entry.lastVersion;
          entry.lastSyncAt = isoNow(this.now);
          entry.lastError = null;
          entry.lastRevision = localPkg.revision;
          entry.lastLimitIds = [...this._currentLimitIds(localId)];
          this._cleanupTombstones(entry, localId);
          this._saveState();
          return {
            ok: true,
            cloudTeamId: cloudId,
            localTeamId: localId,
            version: entry.lastVersion,
            revision: localPkg.revision,
            pushed: false,
            applied: false,
            attempt: attempt + 1,
          };
        }

        let nextPkg = localPkg;
        if (blob && remotePkg) {
          const lastRevision = entry.lastRevision || null;
          const localChanged = lastRevision !== null && localPkg.revision !== lastRevision;
          const remoteChanged = lastRevision !== null && remotePkg.revision !== lastRevision;
          let applyRemoteTeam;
          if (lastRevision === null) applyRemoteTeam = true;
          else if (!localChanged && remoteChanged) applyRemoteTeam = true;
          else if (localChanged && !remoteChanged) applyRemoteTeam = false;
          else if (!localChanged && !remoteChanged) applyRemoteTeam = true;
          else applyRemoteTeam = false; // конфликт изменений состава: локальные побеждают

          lastApply = applyTeamPackage({
            teamStore: this.teamStore,
            teamKeys: this.teamKeys,
            voteStore: this.voteStore,
            limitsStore: this.limitsStore,
            payload: remotePkg,
            localTeamId: localId,
            now: this.now,
            applyTeam: applyRemoteTeam,
            tombstones: entry.tombstones,
          });
          applied = true;
          nextPkg = this.buildLocalPackage({ localTeamId: localId, cloudTeamId: cloudId });
        }

        const shouldPush = !blob || !remotePkg || nextPkg.revision !== remotePkg.revision;
        if (!shouldPush) {
          entry.lastVersion = Number(blob.version) || entry.lastVersion;
          entry.lastSyncAt = isoNow(this.now);
          entry.lastError = null;
          entry.lastRevision = nextPkg.revision;
          entry.lastLimitIds = [...this._currentLimitIds(localId)];
          this._cleanupTombstones(entry, localId);
          this._saveState();
          return {
            ok: true,
            cloudTeamId: cloudId,
            localTeamId: localId,
            version: entry.lastVersion,
            revision: nextPkg.revision,
            pushed: false,
            applied,
            apply: lastApply,
            attempt: attempt + 1,
          };
        }

        const encrypted = encryptTeamPackage(nextPkg, key, cloudId);
        try {
          const put = await this.client._request(`/v1/sync/team/${encodeURIComponent(cloudId)}`, {
            method: 'PUT',
            body: { baseVersion: blob ? Number(blob.version) || 0 : 0, ...encrypted },
          });
          entry.lastVersion = Number(put && put.version) || (blob ? (Number(blob.version) || 0) + 1 : 1);
          entry.lastSyncAt = isoNow(this.now);
          entry.lastError = null;
          entry.lastRevision = nextPkg.revision;
          entry.lastLimitIds = [...this._currentLimitIds(localId)];
          this._cleanupTombstones(entry, localId);
          this._saveState();
          return {
            ok: true,
            cloudTeamId: cloudId,
            localTeamId: localId,
            version: entry.lastVersion,
            revision: nextPkg.revision,
            pushed: true,
            applied,
            apply: lastApply,
            attempt: attempt + 1,
          };
        } catch (err) {
          if (err && (err.status === 409 || err.code === 'SYNC_VERSION_CONFLICT') && attempt < attempts - 1) continue;
          throw err;
        }
      }
      throw new CloudTeamsError('Не удалось синхронизировать команду: конфликт версий', 'TEAM_SYNC_CONFLICT', 409);
    } catch (err) {
      entry.lastError = err && err.message ? err.message : 'Синхронизация команды не удалась';
      try { this._saveState(); } catch { /* ignore */ }
      throw err;
    }
  }

  async syncAll() {
    const mappings = this.listMappings().filter((entry) => entry.localTeamId);
    const results = [];
    for (const entry of mappings) {
      try {
        results.push(await this.syncTeam({ cloudTeamId: entry.cloudTeamId }));
      } catch (err) {
        results.push({
          ok: false,
          cloudTeamId: entry.cloudTeamId,
          localTeamId: entry.localTeamId,
          error: err && err.message ? err.message : 'Синхронизация команды не удалась',
          code: err && err.code ? err.code : 'TEAM_SYNC_FAILED',
        });
      }
    }
    return { results };
  }

  status() {
    return {
      ok: true,
      serverUrl: this.client && this.client.config ? this.client.config.serverUrl || null : null,
      loggedIn: Boolean(this.client && this.client.config && this.client.config.token),
      account: this.client && this.client.config && this.client.config.account ? this.client.config.account : null,
      deviceId: this.teamStore.ensureIdentity().deviceId,
      mappings: this.listMappings(),
    };
  }
}

export default CloudTeamSync;
