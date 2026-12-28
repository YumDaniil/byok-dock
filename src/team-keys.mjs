import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';
import { createHubKeyRecord, generateHubKey, verifyHubKey } from './auth.mjs';
import { TeamError } from './team.mjs';

/**
 * Командные и личные BYOK-ключи (v0.9.0).
 *
 * Хранятся только записи-хеши (scrypt) и метаданные — открытые значения
 * ключей не сохраняются на диск и не возвращаются в статусе/синхронизации.
 * Созданный ключ показывается один раз в ответе на команду создания.
 * Удаление ключа (и командного, и личного) возможно только через голосование.
 */

export const KEYS_SCHEMA_VERSION = 2;
/** Типы ключей внутри команды: командный и личный в команде. Личный вне команды — в personal-keys.mjs. */
export const KEY_TYPES = Object.freeze(['team', 'personal']);

export class KeyError extends TeamError {
  constructor(message, code = 'KEY_ERROR') {
    super(message, code);
    this.name = 'KeyError';
  }
}

export function isValidByokKey(value) {
  return typeof value === 'string' && /^byokdock_[A-Za-z0-9_-]{24,128}$/.test(value);
}

function isoNow(now) {
  return new Date(typeof now === 'function' ? now() : Date.now()).toISOString();
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function cleanLabel(value, fallback) {
  const label = String(value === undefined || value === null || value === '' ? fallback : value).trim();
  if (!label || label.length > 48 || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new KeyError('Название ключа: 1–48 печатных символов', 'KEY_BAD_LABEL');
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
    && Number.isInteger(kdf.r) && kdf.r >= 1 && kdf.r <= 16
    && Number.isInteger(kdf.p) && kdf.p >= 1 && kdf.p <= 8
    && kdf.keyLen === 64;
}

function isValidGroupId(value) {
  return typeof value === 'string' && /^team_[0-9a-f]{8,32}$/.test(value);
}

function validateRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (typeof record.id !== 'string' || !/^key_[0-9a-f]{8,32}$/.test(record.id)) return false;
  if (!KEY_TYPES.includes(record.type)) return false;
  if (!isValidGroupId(record.teamId)) return false;
  if (typeof record.label !== 'string' || !record.label.trim() || record.label.length > 48) return false;
  if (record.type === 'personal' && (typeof record.deviceId !== 'string' || !/^dev_[0-9a-f]{16}$/.test(record.deviceId))) return false;
  if (record.type === 'team' && record.deviceId !== null && record.deviceId !== undefined) return false;
  if (typeof record.createdBy !== 'string' || !/^dev_[0-9a-f]{16}$/.test(record.createdBy)) return false;
  if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) return false;
  if (!Number.isInteger(record.version) || record.version < 1) return false;
  if (!validHashRecord(record.hash)) return false;
  return true;
}

function normalizeStoredRecord(raw, legacyTeamId = null) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)
    && typeof raw.id === 'string' && KEY_TYPES.includes(raw.type)
    && (!raw.teamId || !isValidGroupId(raw.teamId)) && isValidGroupId(legacyTeamId)) {
    raw = { ...raw, teamId: legacyTeamId };
  }
  if (!validateRecord(raw)) throw new KeyError('Файл BYOK-ключей повреждён', 'KEY_INVALID');
  return {
    id: raw.id,
    teamId: raw.teamId,
    type: raw.type,
    label: raw.label,
    deviceId: raw.type === 'personal' ? raw.deviceId : null,
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    version: raw.version,
    revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
    revokedByVote: typeof raw.revokedByVote === 'string' ? raw.revokedByVote : null,
    revokedReason: raw.revokedReason === 'vote' || raw.revokedReason === 'replaced' || raw.revokedReason === 'manual'
      ? raw.revokedReason
      : null,
    replacedBy: typeof raw.replacedBy === 'string' ? raw.replacedBy : null,
    hash: {
      keyHash: raw.hash.keyHash,
      keySalt: raw.hash.keySalt,
      keyKdf: { ...raw.hash.keyKdf },
    },
  };
}

/** Активная группа локального устройства (для миграции v1 → v2 ключей). */
function activeGroupIdFromTeamFile(home) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'team.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.schemaVersion === 2) {
      const records = [
        ...(Array.isArray(parsed.teams) ? parsed.teams : []),
        ...(parsed.link && typeof parsed.link === 'object' ? [parsed.link] : []),
      ].filter((r) => r && isValidGroupId(r.id));
      const active = records.find((r) => r.id === parsed.activeId) || records[0] || null;
      return active ? active.id : null;
    }
    if (parsed.team && isValidGroupId(parsed.team.id)) return parsed.team.id;
  } catch {
    // ignore
  }
  return null;
}

/** Свежие записи для проверки ключа хаба на сервере (без кеша процесса). */
export function readTeamKeyAuthRecords(home) {
  try {
    const file = path.join(home, 'team-keys.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return [];
    const legacy = parsed.schemaVersion === 1;
    if (!legacy && parsed.schemaVersion !== KEYS_SCHEMA_VERSION) return [];
    const legacyTeamId = legacy ? activeGroupIdFromTeamFile(home) : null;
    const out = [];
    for (const raw of Object.values(parsed.keys || {})) {
      try {
        const record = normalizeStoredRecord(raw, legacyTeamId);
        if (record.revokedAt) continue;
        out.push({
          keyId: record.id,
          teamId: record.teamId,
          type: record.type,
          label: record.label,
          deviceId: record.deviceId,
          createdBy: record.createdBy,
          ...record.hash,
        });
      } catch {
        // повреждённая запись пропускается, остальные ключи продолжают работать
      }
    }
    return out;
  } catch {
    return [];
  }
}

export class TeamKeyStore {
  constructor({ home, teamStore, now = () => Date.now() } = {}) {
    if (!home) throw new KeyError('Не задан каталог данных устройства', 'KEY_NO_HOME');
    if (!teamStore) throw new KeyError('Не задано хранилище команды', 'KEY_NO_TEAM');
    this.home = home;
    this.teamStore = teamStore;
    this.now = now;
    this.file = path.join(home, 'team-keys.json');
    this._data = undefined;
    this._reveals = []; // только в памяти: показать ключ один раз
  }

  _legacyTeamId() {
    try {
      const active = this.teamStore.getActiveId ? this.teamStore.getActiveId() : null;
      if (typeof active === 'string' && /^team_[0-9a-f]{8,32}$/.test(active)) return active;
    } catch {
      // ignore
    }
    try {
      const collections = this.teamStore.getCollections ? this.teamStore.getCollections() : null;
      if (collections) {
        const candidates = [
          ...(Array.isArray(collections.teams) ? collections.teams : []),
          ...(collections.link ? [collections.link] : []),
        ].filter((r) => r && typeof r.id === 'string' && /^team_[0-9a-f]{8,32}$/.test(r.id));
        if (candidates.length) return candidates[0].id;
      }
    } catch {
      // ignore
    }
    return null;
  }

  _read() {
    if (this._data !== undefined) return this._data;
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new KeyError('Файл BYOK-ключей повреждён', 'KEY_INVALID');
      }
      const legacy = parsed.schemaVersion === 1;
      if (!legacy && parsed.schemaVersion !== KEYS_SCHEMA_VERSION) {
        throw new KeyError('Файл BYOK-ключей повреждён', 'KEY_INVALID');
      }
      if (!parsed.keys || typeof parsed.keys !== 'object' || Array.isArray(parsed.keys)) {
        throw new KeyError('Файл BYOK-ключей повреждён', 'KEY_INVALID');
      }
      const legacyTeamId = legacy ? this._legacyTeamId() : null;
      if (legacy && Object.keys(parsed.keys).length > 0 && !legacyTeamId) {
        throw new KeyError('Файл BYOK-ключей v1 не к чему привязать: нет команды', 'KEY_INVALID');
      }
      const keys = {};
      for (const [id, value] of Object.entries(parsed.keys)) {
        const record = normalizeStoredRecord(value, legacyTeamId);
        if (record.id !== id) throw new KeyError('Файл BYOK-ключей повреждён', 'KEY_INVALID');
        keys[id] = record;
      }
      this._data = { schemaVersion: KEYS_SCHEMA_VERSION, keys };
      if (legacy) this._write();
      return this._data;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this._data = { schemaVersion: KEYS_SCHEMA_VERSION, keys: {} };
        return this._data;
      }
      if (err instanceof KeyError) throw err;
      throw new KeyError('Не удалось прочитать team-keys.json', 'KEY_INVALID');
    }
  }

  _write() {
    writeFileAtomic(this.file, `${JSON.stringify(this._data, null, 2)}\n`, 0o600);
  }

  _team() {
    return this.teamStore.getTeam();
  }

  _requireTeam(teamId = null) {
    const team = this.teamStore.getTeam(teamId);
    if (!team) throw new KeyError('Команда ещё не создана', 'TEAM_NOT_FOUND');
    return team;
  }

  _activeMember(team, deviceId) {
    const member = team.members.find((m) => m.deviceId === deviceId);
    if (!member) throw new KeyError('Устройство не входит в команду', 'KEY_FORBIDDEN');
    if (member.revokedAt) throw new KeyError('Устройство отозвано', 'KEY_FORBIDDEN');
    return member;
  }

  _rememberReveal(record, secretKey, forDeviceId) {
    const localId = this.teamStore.ensureIdentity().deviceId;
    if (!forDeviceId) forDeviceId = localId;
    if (forDeviceId !== localId) return;
    this._reveals = this._reveals.filter((item) => item.keyId !== record.id);
    this._reveals.push({ keyId: record.id, secretKey, label: record.label, createdAt: isoNow(this.now) });
    if (this._reveals.length > 20) this._reveals = this._reveals.slice(-20);
  }

  /** Забрать одноразовое значение ключа, сохранённое в памяти этого процесса. */
  takeReveal(deviceId = null, keyId = null) {
    const localId = this.teamStore.ensureIdentity().deviceId;
    if (deviceId && deviceId !== localId) return null;
    const index = this._reveals.findIndex((item) => !keyId || item.keyId === keyId);
    if (index === -1) return null;
    const [item] = this._reveals.splice(index, 1);
    return { keyId: item.keyId, secretKey: item.secretKey, label: item.label };
  }

  hasReveal(deviceId = null, keyId = null) {
    const localId = this.teamStore.ensureIdentity().deviceId;
    if (deviceId && deviceId !== localId) return false;
    return this._reveals.some((item) => !keyId || item.keyId === keyId);
  }

  rememberDelivery(item, localDeviceId = null) {
    if (!item || typeof item !== 'object') return false;
    if (typeof item.keyId !== 'string' || !isValidByokKey(item.key)) return false;
    const data = this._read();
    const record = data.keys[item.keyId];
    if (!record || record.revokedAt) return false;
    if (record.type === 'personal' && record.deviceId !== (localDeviceId || this.teamStore.ensureIdentity().deviceId)) {
      return false;
    }
    if (!verifyHubKey(item.key, record.hash)) return false;
    this._rememberReveal(record, item.key, localDeviceId || this.teamStore.ensureIdentity().deviceId);
    return true;
  }

  get(keyId) {
    const data = this._read();
    return data.keys[keyId] ? clone(data.keys[keyId]) : null;
  }

  activeKeys({ teamId = null } = {}) {
    return Object.values(this._read().keys).filter((r) => !r.revokedAt && (!teamId || r.teamId === teamId));
  }

  /**
   * Все активные личные-командные ключи устройства (v0.22: их может быть
   * несколько). Порядок — от самого свежего к старым.
   */
  activePersonalKeysFor(deviceId, teamId = null) {
    return Object.values(this._read().keys)
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => record.type === 'personal' && record.deviceId === deviceId
        && !record.revokedAt && (!teamId || record.teamId === teamId))
      .sort((a, b) => String(b.record.createdAt).localeCompare(String(a.record.createdAt)) || b.index - a.index)
      .map(({ record }) => record);
  }

  /** Самый свежий активный личный ключ устройства (совместимость с v0.9–v0.21). */
  activePersonalFor(deviceId, teamId = null) {
    return this.activePersonalKeysFor(deviceId, teamId)[0] || null;
  }

  _publicRecord(record, team) {
    const localId = this.teamStore.ensureIdentity().deviceId;
    const device = record.deviceId ? team.members.find((m) => m.deviceId === record.deviceId) : null;
    const creator = team.members.find((m) => m.deviceId === record.createdBy) || null;
    return {
      id: record.id,
      teamId: record.teamId,
      type: record.type,
      label: record.label,
      deviceId: record.deviceId || null,
      deviceName: device ? device.name : null,
      createdBy: record.createdBy,
      createdByName: creator ? creator.name : null,
      createdAt: record.createdAt,
      version: record.version,
      revoked: Boolean(record.revokedAt),
      revokedAt: record.revokedAt || null,
      revokedByVote: record.revokedByVote || null,
      revokedReason: record.revokedReason || null,
      isLocal: record.type === 'personal' ? record.deviceId === localId : false,
    };
  }

  publicRecords({ deviceId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
    return Object.values(this._read().keys)
      .filter((record) => record.teamId === team.id)
      .map((record) => this._publicRecord(record, team))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  /**
   * Создать ключ: командный или личный (себе — можно без keys.manage,
   * другому устройству — только владелец или keys.manage).
   * Возвращает запись и ОДИН раз сгенерированное значение secretKey.
   */
  createKey(args = {}) {
    return this._createKey(args, { replacePersonal: true });
  }

  /**
   * Ручное создание личного-командного ключа (v0.22). В отличие от createKey
   * не отзывает уже активные personal-ключи этого устройства/команды: у
   * устройства может быть несколько активных личных-командных ключей.
   * Себе создать можно без keys.manage, другому устройству — только владелец
   * команды или устройство с keys.manage.
   */
  createPersonalKey({ teamId = null, deviceId = null, label = null, value = null, actorId = null } = {}) {
    return this._createKey(
      { type: 'personal', teamId, deviceId, label, value, actorId },
      { replacePersonal: false },
    );
  }

  _createKey({ type = 'team', label = null, deviceId = null, value = null, actorId = null, teamId = null } = {}, { replacePersonal = true } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._activeMember(team, actorId || this.teamStore.ensureIdentity().deviceId);
    if (!KEY_TYPES.includes(type)) throw new KeyError('Тип ключа: team или personal', 'KEY_BAD_TYPE');
    let targetDeviceId = null;
    if (type === 'personal') {
      targetDeviceId = deviceId || actor.deviceId;
      this._activeMember(team, targetDeviceId);
    }
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    const canManage = isOwner || this.teamStore.can(actor.deviceId, 'keys.manage', team.id);
    const isSelfPersonal = type === 'personal' && targetDeviceId === actor.deviceId;
    if (!isSelfPersonal && !canManage) {
      throw new KeyError('Недостаточно прав: создать ключ другому может владелец или устройство с keys.manage', 'KEY_FORBIDDEN');
    }
    const secret = value === null || value === undefined ? generateHubKey() : String(value);
    if (!isValidByokKey(secret)) throw new KeyError('BYOK-ключ должен начинаться с byokdock_ и содержать не менее 24 символов', 'KEY_BAD_VALUE');
    const data = this._read();
    for (const existing of Object.values(data.keys)) {
      if (existing.revokedAt) continue;
      if (verifyHubKey(secret, existing.hash)) {
        throw new KeyError('Такой ключ уже есть в команде', 'KEY_DUPLICATE');
      }
    }
    const fallback = type === 'team' ? 'Командный ключ' : `Личный ключ: ${team.members.find((m) => m.deviceId === targetDeviceId)?.name || 'устройство'}`;
    const clean = cleanLabel(label, fallback);
    const now = isoNow(this.now);
    const id = `key_${crypto.randomBytes(8).toString('hex')}`;
    // Замена личного ключа (createKey/setPersonalKey): старый активный личный
    // ключ этого устройства помечается replaced. Ручное создание
    // (createPersonalKey) этого не делает — активных ключей может быть много.
    if (type === 'personal' && replacePersonal) {
      for (const old of Object.values(data.keys)) {
        if (old.type === 'personal' && old.teamId === team.id && old.deviceId === targetDeviceId && !old.revokedAt) {
          old.revokedAt = now;
          old.revokedByVote = null;
          old.revokedReason = 'replaced';
          old.replacedBy = id;
          old.version += 1;
        }
      }
    }
    const record = {
      id,
      teamId: team.id,
      type,
      label: clean,
      deviceId: type === 'personal' ? targetDeviceId : null,
      createdBy: actor.deviceId,
      createdAt: now,
      version: 1,
      revokedAt: null,
      revokedByVote: null,
      revokedReason: null,
      replacedBy: null,
      hash: createHubKeyRecord(secret),
    };
    data.keys[id] = record;
    this._write();
    this._rememberReveal(record, secret, type === 'personal' ? targetDeviceId : actor.deviceId);
    return { record: this._publicRecord(record, team), secretKey: secret };
  }

  /** «Задать/заменить свой»: пользователь вводит свой byokdock_... ключ. */
  setPersonalKey({ value, label = null, actorId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._activeMember(team, actorId || this.teamStore.ensureIdentity().deviceId);
    if (!isValidByokKey(value)) {
      throw new KeyError('BYOK-ключ должен начинаться с byokdock_ и содержать не менее 24 символов', 'KEY_BAD_VALUE');
    }
    return this.createKey({ type: 'personal', deviceId: actor.deviceId, label, value, actorId: actor.deviceId, teamId: team.id });
  }

  /**
   * Ручной отзыв личного-командного ключа (v0.22). Разрешён устройству-владельцу
   * ключа, владельцу команды или устройству с keys.manage. Командные ключи этим
   * методом отозвать нельзя — они удаляются только голосованием.
   */
  revokePersonalKey({ teamId = null, keyId, actorId = null } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._activeMember(team, actorId || this.teamStore.ensureIdentity().deviceId);
    const data = this._read();
    const record = typeof keyId === 'string' ? data.keys[keyId] : null;
    if (!record || record.teamId !== team.id) {
      throw new KeyError('Ключ не найден в команде', 'KEY_NOT_FOUND');
    }
    if (record.type !== 'personal') {
      throw new KeyError('Этим методом можно отозвать только личный ключ: командный удаляется голосованием', 'KEY_BAD_TYPE');
    }
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    const canManage = isOwner || this.teamStore.can(actor.deviceId, 'keys.manage', team.id);
    if (actor.deviceId !== record.deviceId && !canManage) {
      throw new KeyError('Недостаточно прав: отозвать личный ключ может его устройство, владелец команды или устройство с keys.manage', 'KEY_FORBIDDEN');
    }
    if (record.revokedAt) return this._publicRecord(record, team);
    record.revokedAt = isoNow(this.now);
    record.revokedByVote = null;
    record.revokedReason = 'manual';
    record.replacedBy = null;
    record.version += 1;
    this._write();
    return this._publicRecord(record, team);
  }

  /**
   * При вступлении в команду создать личный ключ, если он обязателен для
   * этого устройства (не отключён для команды и не исключено устройство).
   */
  ensurePersonalKey(deviceId, { force = false, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
    const member = this._activeMember(team, deviceId);
    const existing = this.activePersonalFor(deviceId, team.id);
    if (existing) return { created: false, record: this._publicRecord(existing, team), skipped: false, reason: null };
    if (member.role === 'owner' || member.deviceId === team.ownerDeviceId) {
      return { created: false, record: null, skipped: true, reason: 'owner' };
    }
    const settings = this.teamStore.getSettings(team.id);
    if (!force && (!settings.key.personalRequired || settings.key.personalOptionalFor.includes(deviceId))) {
      return { created: false, record: null, skipped: true, reason: 'optional' };
    }
    const created = this.createPersonalKey({ deviceId, actorId: deviceId, teamId: team.id });
    return { created: true, record: created.record, secretKey: created.secretKey, skipped: false, reason: null };
  }

  /** Удаление BYOK-ключа применяется только после прошедшего голосования. */
  revokeByVote(keyId, voteId) {
    const data = this._read();
    const record = data.keys[keyId];
    if (!record) return null;
    if (record.revokedAt) return clone(record);
    if (typeof voteId !== 'string' || !voteId) throw new KeyError('Не указан id голосования', 'KEY_BAD_VOTE');
    record.revokedAt = isoNow(this.now);
    record.revokedByVote = voteId;
    record.revokedReason = 'vote';
    record.version += 1;
    this._write();
    return clone(record);
  }

  /** Полный снимок для синхронизации (хеши и метаданные; открытых ключей нет). */
  buildSyncPayload(teamId = null) {
    const data = this._read();
    let filter = null;
    try {
      filter = this._requireTeam(teamId).id;
    } catch {
      if (teamId) throw new KeyError('Команда ещё не создана', 'TEAM_NOT_FOUND');
    }
    return {
      schemaVersion: KEYS_SCHEMA_VERSION,
      records: Object.values(data.keys)
        .filter((record) => !filter || record.teamId === filter)
        .map((record) => clone(record)),
    };
  }

  _sanitizeIncoming(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const candidate = {
      id: raw.id,
      teamId: raw.teamId,
      type: raw.type,
      label: raw.label,
      deviceId: raw.type === 'personal' ? raw.deviceId : null,
      createdBy: raw.createdBy,
      createdAt: raw.createdAt,
      version: raw.version,
      revokedAt: null,
      revokedByVote: null,
      revokedReason: null,
      replacedBy: null,
      hash: raw.hash,
    };
    if (!validateRecord(candidate)) return null;
    // Метка времени и id проверяем отдельно, чтобы не принять мусор.
    if (typeof raw.createdAt !== 'string' || raw.createdAt.length > 40) return null;
    if (raw.revokedAt !== null && raw.revokedAt !== undefined) {
      if (typeof raw.revokedAt !== 'string' || raw.revokedAt.length > 40) return null;
      candidate.revokedAt = raw.revokedAt;
    }
    if (typeof raw.revokedByVote === 'string') candidate.revokedByVote = raw.revokedByVote;
    if (raw.revokedReason === 'vote' || raw.revokedReason === 'replaced' || raw.revokedReason === 'manual') candidate.revokedReason = raw.revokedReason;
    if (typeof raw.replacedBy === 'string') candidate.replacedBy = raw.replacedBy;
    return candidate;
  }

  /**
   * Объединение записей ключей (union): добавления принимаются, удаление —
   * только если оно подкреплено прошедшим голосованием (или заменой ключа).
   */
  applySyncRecord(raw, { actorId = null, isVotePassed = () => false, teamId = null } = {}) {
    const candidate = this._sanitizeIncoming(raw);
    if (!candidate) return { status: 'ignored', reason: 'invalid' };
    let team;
    try {
      team = this._requireTeam(teamId || candidate.teamId);
    } catch {
      return { status: 'ignored', reason: 'team-not-found' };
    }
    if (candidate.teamId !== team.id) return { status: 'ignored', reason: 'team-mismatch' };
    let canManage = true;
    let actor = null;
    if (actorId) {
      actor = team.members.find((m) => m.deviceId === actorId);
      if (!actor || actor.revokedAt) return { status: 'ignored', reason: 'forbidden' };
      canManage = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId || this.teamStore.can(actorId, 'keys.manage', team.id);
    }
    const revocationAllowed = (record) => {
      if (!record.revokedAt) return true;
      if (record.revokedByVote && isVotePassed(record.revokedByVote, { keyKind: 'byok', keyId: record.id })) return true;
      if (record.revokedReason === 'replaced' && record.replacedBy) return true;
      // Ручной отзыв личного-командного ключа (v0.22); командные так не отзываются.
      if (record.revokedReason === 'manual' && record.type === 'personal') return true;
      return false;
    };
    const revokedByVoteNow = Boolean(candidate.revokedByVote)
      && isVotePassed(candidate.revokedByVote, { keyKind: 'byok', keyId: candidate.id });
    if (candidate.revokedAt && !revocationAllowed(candidate)) {
      candidate.revokedAt = null;
      candidate.revokedByVote = null;
      candidate.revokedReason = null;
      candidate.replacedBy = null;
    }
    const data = this._read();
    const existing = data.keys[candidate.id];
    if (!existing) {
      if (actor && !canManage && candidate.createdBy !== actorId) return { status: 'ignored', reason: 'forbidden' };
      data.keys[candidate.id] = candidate;
      this._write();
      return { status: 'added', record: candidate };
    }
    const same = existing.teamId === candidate.teamId
      && existing.type === candidate.type
      && existing.label === candidate.label
      && existing.deviceId === candidate.deviceId
      && existing.version === candidate.version
      && existing.revokedAt === candidate.revokedAt
      && existing.revokedByVote === candidate.revokedByVote
      && existing.revokedReason === candidate.revokedReason
      && existing.replacedBy === candidate.replacedBy
      && existing.hash.keyHash === candidate.hash.keyHash
      && existing.hash.keySalt === candidate.hash.keySalt;
    if (same) return { status: 'same' };
    if (existing.hash.keyHash !== candidate.hash.keyHash || existing.hash.keySalt !== candidate.hash.keySalt) {
      return { status: 'conflict', reason: 'hash-mismatch' };
    }
    if (candidate.version <= existing.version) {
      if (candidate.version === existing.version && candidate.revokedAt && !existing.revokedAt && revocationAllowed(candidate)) {
        // Голосование прошло, даже если версия совпала.
      } else {
        return { status: 'conflict', reason: 'stale-or-different' };
      }
    }
    if (candidate.revokedAt && !existing.revokedAt && !revocationAllowed(candidate)) {
      return { status: 'conflict', reason: 'revocation-not-voted' };
    }
    if (actor && !canManage && existing.createdBy !== actorId) {
      const ownPersonalRevocation = candidate.type === 'personal'
        && candidate.deviceId === actorId
        && candidate.revokedAt
        && candidate.revokedReason === 'manual';
      if (candidate.revokedAt && !existing.revokedAt && !revokedByVoteNow && !ownPersonalRevocation) {
        return { status: 'ignored', reason: 'forbidden' };
      }
      if (!candidate.revokedAt && candidate.revokedAt !== existing.revokedAt) {
        return { status: 'ignored', reason: 'forbidden' };
      }
    }
    if (candidate.revokedAt === null && existing.revokedAt !== null) {
      // «Раскольдить» удалённый голосованием ключ нельзя.
      return { status: 'conflict', reason: 'revoked' };
    }
    data.keys[existing.id] = candidate;
    this._write();
    return { status: 'updated', record: candidate };
  }

  applySync(snapshot, options = {}) {
    const summary = { added: 0, updated: 0, conflicts: 0, ignored: 0 };
    if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.records)) {
      throw new KeyError('Некорректный снимок BYOK-ключей', 'KEY_SYNC_INVALID');
    }
    if (snapshot.records.length > 1000) throw new KeyError('Слишком много записей ключей', 'KEY_SYNC_INVALID');
    let teamId = options.teamId || null;
    if (!teamId) {
      try {
        teamId = this._requireTeam().id;
      } catch {
        teamId = null;
      }
    }
    for (const record of snapshot.records) {
      const result = this.applySyncRecord(record, { ...options, teamId });
      if (result.status === 'added') summary.added += 1;
      else if (result.status === 'updated') summary.updated += 1;
      else if (result.status === 'conflict') summary.conflicts += 1;
      else if (result.status === 'ignored') summary.ignored += 1;
    }
    return summary;
  }

  /** Записи для проверки Bearer-ключа на локальном сервере. */
  localAuthRecords(teamId = null) {
    const data = this._read();
    return Object.values(data.keys)
      .filter((record) => !record.revokedAt && (!teamId || record.teamId === teamId))
      .map((record) => ({ keyId: record.id, teamId: record.teamId, type: record.type, ...record.hash }));
  }

  publicState({ deviceId = null, teamId = null } = {}) {
    const localId = deviceId || this.teamStore.ensureIdentity().deviceId;
    const team = this.teamStore.getTeam(teamId);
    const caps = this.teamStore.publicTeam(teamId).capabilities;
    const data = this._read();
    const records = team
      ? Object.values(data.keys)
        .filter((r) => r.teamId === team.id)
        .map((r) => this._publicRecord(r, team))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      : [];
    const personalRecords = team ? this.activePersonalKeysFor(localId, team.id) : [];
    const personalRecord = personalRecords[0] || null;
    const settings = team ? this.teamStore.getSettings(team.id).key : { personalRequired: true, personalOptionalFor: [] };
    const exempt = settings.personalOptionalFor.includes(localId);
    const reveal = this._reveals.find((item) => item.keyId && personalRecords.some((r) => r.id === item.keyId)) || null;
    return {
      records,
      settings: {
        personalRequired: settings.personalRequired,
        personalOptionalFor: [...settings.personalOptionalFor],
      },
      personal: {
        record: personalRecord && team ? this._publicRecord(personalRecord, team) : null,
        required: Boolean(settings.personalRequired && !exempt),
        exempt,
        active: Boolean(personalRecord),
        revealAvailable: this.hasReveal(localId),
        revealKeyId: reveal ? reveal.keyId : null,
      },
      capabilities: {
        canViewKeys: caps.canViewKeys,
        canEditKeys: caps.canEditKeys,
        canManageKeys: caps.canManageKeys,
        canManageSettings: caps.canManageKeys,
        canCreateForOthers: caps.canManageKeys,
        canCreateSelf: Boolean(team),
      },
    };
  }
}
