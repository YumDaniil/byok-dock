import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';
import {
  deviceIdFromPublicKey,
  fingerprint,
  generateDeviceKeys,
  isValidDeviceId,
  shortFingerprint,
} from './device-identity.mjs';
import { isPin } from './device-cert.mjs';

/**
 * Команда/связка и устройства (v0.8.0, LAN-MVP).
 *
 * «Связка» и «команда» — только подпись label; функционально модель одна.
 * Все проверки прав выполняются здесь, а не только в UI/мосте: агент
 * вызывает эти же методы перед действиями над сервером.
 */

export const TEAM_SCHEMA_VERSION = 1;

export const PERMISSIONS = Object.freeze([
  'server.control',
  'team.manage',
  'keys.view',
  'keys.edit',
  'keys.manage',
  'keys.sync',
  'vote.participate',
  'devices.manage',
]);

export const ROLES = Object.freeze(['owner', 'main', 'remote', 'member']);

export const ROLE_LABELS = Object.freeze({
  owner: 'Устройство владельца',
  main: 'Основное устройство',
  remote: 'Удалённое устройство',
  member: 'Устройство участника',
});

export const TEAM_LABELS = Object.freeze(['связка', 'команда']);

/**
 * Права по умолчанию: участник не управляет сервером, не видит ключи и не
 * голосует. Основное и удалённое устройства по умолчанию получают
 * синхронизацию vault (keys.sync), как требует v0.9.
 */
export const DEFAULT_PERMISSIONS = Object.freeze({
  owner: Object.freeze([...PERMISSIONS]),
  main: Object.freeze(['server.control', 'keys.sync']),
  remote: Object.freeze(['server.control', 'keys.sync']),
  member: Object.freeze([]),
});

/** Настройки команды v0.9: обязательность личного ключа и правила голосования. */
export const DEFAULT_TEAM_SETTINGS = Object.freeze({
  key: Object.freeze({
    personalRequired: true,
    personalOptionalFor: Object.freeze([]),
  }),
  vote: Object.freeze({
    membersAllowed: false,
    defaultDurationHours: 24,
  }),
});

export const MAX_VOTE_DURATION_HOURS = 100 * 365 * 24; // «даже 100 лет»

function defaultTeamSettings() {
  return {
    key: { personalRequired: true, personalOptionalFor: [] },
    vote: { membersAllowed: false, defaultDurationHours: 24 },
  };
}

function normalizeKeySettings(raw, deviceIds = null) {
  const base = defaultTeamSettings().key;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const personalRequired = typeof raw.personalRequired === 'boolean' ? raw.personalRequired : true;
  const list = [];
  if (Array.isArray(raw.personalOptionalFor)) {
    for (const id of raw.personalOptionalFor) {
      if (typeof id === 'string' && isValidDeviceId(id) && !list.includes(id)) {
        if (deviceIds && !deviceIds.has(id)) continue;
        list.push(id);
      }
      if (list.length >= 200) break;
    }
  }
  return { personalRequired, personalOptionalFor: list };
}

function normalizeVoteSettings(raw) {
  const base = defaultTeamSettings().vote;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const membersAllowed = raw.membersAllowed === true;
  let hours = Number(raw.defaultDurationHours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_VOTE_DURATION_HOURS) hours = base.defaultDurationHours;
  return { membersAllowed, defaultDurationHours: hours };
}

function normalizeTeamSettings(raw, deviceIds = null) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    key: normalizeKeySettings(source.key, deviceIds),
    vote: normalizeVoteSettings(source.vote),
  };
}

export class TeamError extends Error {
  constructor(message, code = 'TEAM_ERROR') {
    super(message);
    this.name = 'TeamError';
    this.code = code;
  }
}

function isoNow(now) {
  return new Date(typeof now === 'function' ? now() : Date.now()).toISOString();
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isValidName(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 48
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function cleanName(value) {
  const name = String(value === undefined || value === null ? '' : value).trim();
  if (!isValidName(name)) throw new TeamError('Имя устройства/команды: 1–48 печатных символов', 'TEAM_BAD_NAME');
  return name;
}

function validatePublicKey(publicKey) {
  try {
    fingerprint(publicKey);
  } catch {
    throw new TeamError('Некорректный публичный ключ устройства', 'TEAM_BAD_DEVICE');
  }
}

function validatePermissionsList(list, code = 'TEAM_BAD_PERMISSION') {
  if (!Array.isArray(list)) throw new TeamError('Права должны быть списком', code);
  const out = [];
  for (const permission of list) {
    if (typeof permission !== 'string' || !PERMISSIONS.includes(permission)) {
      throw new TeamError(`Неизвестное право: ${String(permission).slice(0, 40)}`, code);
    }
    if (!out.includes(permission)) out.push(permission);
  }
  return out;
}

function defaultPermissions(role) {
  return role === 'owner' ? [...PERMISSIONS] : [...(DEFAULT_PERMISSIONS[role] || [])];
}

function defaultDeviceName() {
  const host = String(os.hostname() || '').replace(/[^A-Za-zА-Яа-я0-9 ._-]/g, '').trim();
  return host ? host.slice(0, 48) : 'BYOK Dock';
}

function platformName(platform = process.platform) {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  if (platform === 'win32') return 'Windows';
  return String(platform || 'unknown');
}

function newTeamId() {
  return `team_${crypto.randomBytes(8).toString('hex')}`;
}

function baseMember(now, fields) {
  return {
    deviceId: fields.deviceId,
    name: fields.name,
    publicKey: fields.publicKey,
    role: fields.role,
    permissions: fields.permissions ? validatePermissionsList(fields.permissions) : defaultPermissions(fields.role),
    platform: fields.platform || 'unknown',
    pairedAt: fields.pairedAt || isoNow(now),
    lastSeen: fields.lastSeen || null,
    revokedAt: null,
    pin: fields.pin || null,
    address: fields.address || null,
  };
}

function validateMemberRecord(member, label = 'участник') {
  if (!member || typeof member !== 'object') throw new TeamError(`Некорректная запись: ${label}`, 'TEAM_INVALID');
  if (!isValidDeviceId(member.deviceId)) throw new TeamError('Некорректный deviceId', 'TEAM_BAD_DEVICE');
  if (typeof member.name !== 'string' || !member.name.trim()) throw new TeamError('Некорректное имя устройства', 'TEAM_BAD_NAME');
  validatePublicKey(member.publicKey);
  if (deviceIdFromPublicKey(member.publicKey) !== member.deviceId) {
    throw new TeamError('deviceId не соответствует публичному ключу', 'TEAM_BAD_DEVICE');
  }
  if (!ROLES.includes(member.role)) throw new TeamError('Некорректная роль', 'TEAM_BAD_ROLE');
  validatePermissionsList(member.permissions || []);
  return true;
}

/**
 * Хранилище устройства и команды: BYOKDOCK_HOME/device.json + team.json.
 * Не читает и не изменяет config.json/vault.enc.
 */
export class TeamStore {
  constructor({ home, now = () => Date.now(), deviceName = null, platform = process.platform }) {
    if (!home) throw new TeamError('Не задан каталог данных устройства', 'TEAM_NO_HOME');
    this.home = home;
    this.now = now;
    this.platform = platform;
    this._deviceName = deviceName;
    this._device = null;
    this._team = undefined; // undefined = ещё не читали
  }

  get deviceFile() {
    return path.join(this.home, 'device.json');
  }

  get teamFile() {
    return path.join(this.home, 'team.json');
  }

  // MARK: Идентичность устройства

  ensureIdentity() {
    if (this._device) return this._device;
    try {
      const raw = fs.readFileSync(this.deviceFile, 'utf8');
      const parsed = JSON.parse(raw);
      validateMemberRecord({ ...parsed, role: 'member', permissions: [] });
      if (typeof parsed.privateKey !== 'string' || parsed.privateKey.length < 40) {
        throw new TeamError('Файл устройства повреждён: нет приватного ключа', 'TEAM_INVALID_DEVICE');
      }
      if (parsed.deviceId !== deviceIdFromPublicKey(parsed.publicKey)) {
        throw new TeamError('Файл устройства повреждён: deviceId не совпадает с ключом', 'TEAM_INVALID_DEVICE');
      }
      this._device = {
        schemaVersion: TEAM_SCHEMA_VERSION,
        deviceId: parsed.deviceId,
        name: parsed.name,
        publicKey: parsed.publicKey,
        privateKey: parsed.privateKey,
        platform: parsed.platform || platformName(this.platform),
        createdAt: parsed.createdAt || isoNow(this.now),
      };
      return this._device;
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        if (err instanceof TeamError) throw err;
        throw new TeamError('Не удалось прочитать device.json', 'TEAM_INVALID_DEVICE');
      }
    }
    const keys = generateDeviceKeys();
    const deviceId = deviceIdFromPublicKey(keys.publicKey);
    const name = cleanName(this._deviceName || defaultDeviceName());
    const device = {
      schemaVersion: TEAM_SCHEMA_VERSION,
      deviceId,
      name,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      platform: platformName(this.platform),
      createdAt: isoNow(this.now),
    };
    writeFileAtomic(this.deviceFile, `${JSON.stringify(device, null, 2)}\n`, 0o600);
    this._device = device;
    return device;
  }

  /** Публичные сведения об этом устройстве (без приватного ключа). */
  publicDevice() {
    const d = this.ensureIdentity();
    return {
      deviceId: d.deviceId,
      name: d.name,
      publicKey: d.publicKey,
      fingerprint: fingerprint(d.publicKey),
      fingerprintShort: shortFingerprint(fingerprint(d.publicKey)),
      platform: d.platform,
      createdAt: d.createdAt,
    };
  }

  getIdentity() {
    const d = this.ensureIdentity();
    return { ...d };
  }

  renameDevice(name) {
    const device = this.ensureIdentity();
    const next = cleanName(name);
    device.name = next;
    this._device = device;
    writeFileAtomic(this.deviceFile, `${JSON.stringify(device, null, 2)}\n`, 0o600);
    const team = this._readTeam();
    if (team) {
      const local = team.members.find((m) => m.deviceId === device.deviceId);
      if (local) {
        local.name = next;
        this._writeTeam(team);
      }
    }
    return this.publicDevice();
  }

  // MARK: Чтение/запись команды

  _readTeam() {
    if (this._team !== undefined) return this._team;
    try {
      const raw = fs.readFileSync(this.teamFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== TEAM_SCHEMA_VERSION) {
        throw new TeamError('Файл команды повреждён', 'TEAM_INVALID');
      }
      if (parsed.team === null || parsed.team === undefined) {
        this._team = null;
        return null;
      }
      const team = parsed.team;
      const ids = new Set(Array.isArray(team.members) ? team.members.map((m) => m.deviceId) : []);
      team.settings = normalizeTeamSettings(team.settings, ids);
      this._team = team;
      return this._team;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this._team = null;
        return null;
      }
      if (err instanceof TeamError) throw err;
      throw new TeamError('Не удалось прочитать team.json', 'TEAM_INVALID');
    }
  }

  _writeTeam(team) {
    this._team = team;
    writeFileAtomic(
      this.teamFile,
      `${JSON.stringify({ schemaVersion: TEAM_SCHEMA_VERSION, team }, null, 2)}\n`,
      0o600,
    );
  }

  /** Внутреннее представление (с pin/адресами) — для агента и тестов. */
  getTeam() {
    const team = this._readTeam();
    return team ? clone(team) : null;
  }

  getMember(deviceId) {
    const team = this._readTeam();
    if (!team) return null;
    const member = team.members.find((m) => m.deviceId === deviceId);
    return member ? clone(member) : null;
  }

  getLocalMember() {
    const team = this._readTeam();
    if (!team) return null;
    const device = this.ensureIdentity();
    const member = team.members.find((m) => m.deviceId === device.deviceId) || null;
    return member ? clone(member) : null;
  }

  activeMembers() {
    const team = this._readTeam();
    if (!team) return [];
    return team.members.filter((m) => !m.revokedAt);
  }

  // MARK: Права

  effectivePermissions(deviceId) {
    const team = this._readTeam();
    if (!team) return [];
    const member = team.members.find((m) => m.deviceId === deviceId);
    if (!member || member.revokedAt) return [];
    if (member.role === 'owner' || team.ownerDeviceId === member.deviceId) return [...PERMISSIONS];
    return validatePermissionsList(member.permissions || []);
  }

  /** Может ли устройство выполнить действие с данным правом. */
  can(deviceId, permission) {
    if (!PERMISSIONS.includes(permission)) return false;
    const perms = this.effectivePermissions(deviceId);
    return perms.includes(permission);
  }

  // MARK: Настройки команды (v0.9)

  getSettings() {
    const team = this._readTeam();
    return team ? normalizeTeamSettings(team.settings) : defaultTeamSettings();
  }

  /** Право голоса: владелец и основные всегда; участники — по настройке или vote.participate. */
  isVoteEligible(deviceId, team = null, settings = null) {
    const t = team || this._readTeam();
    if (!t) return false;
    const member = t.members.find((m) => m.deviceId === deviceId);
    if (!member || member.revokedAt) return false;
    if (member.role === 'owner' || member.deviceId === t.ownerDeviceId || member.role === 'main') return true;
    const s = settings || normalizeTeamSettings(t.settings);
    if (member.role === 'member' && s.vote.membersAllowed) return true;
    return validatePermissionsList(member.permissions || []).includes('vote.participate');
  }

  voteEligibleDeviceIds(team = null, settings = null) {
    const t = team || this._readTeam();
    if (!t) return [];
    const s = settings || normalizeTeamSettings(t.settings);
    return t.members.filter((m) => !m.revokedAt && this.isVoteEligible(m.deviceId, t, s)).map((m) => m.deviceId);
  }

  /** Обязательность личного ключа: для всей команды или для выбранных устройств. */
  updateKeySettings({ personalRequired, personalOptionalFor, deviceId = null, exempt = null, actorId = null } = {}) {
    const team = this._requireTeam();
    const actor = this._actor(team, actorId);
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!isOwner && !this.can(actor.deviceId, 'keys.manage')) {
      throw new TeamError('Недостаточно прав: требуется keys.manage или владелец', 'TEAM_FORBIDDEN');
    }
    const settings = normalizeTeamSettings(team.settings, new Set(team.members.map((m) => m.deviceId)));
    if (personalRequired !== undefined) {
      if (typeof personalRequired !== 'boolean') throw new TeamError('personalRequired должен быть true или false', 'TEAM_BAD_SETTINGS');
      settings.key.personalRequired = personalRequired;
    }
    if (personalOptionalFor !== undefined) {
      if (!Array.isArray(personalOptionalFor)) throw new TeamError('personalOptionalFor должен быть списком', 'TEAM_BAD_SETTINGS');
      settings.key.personalOptionalFor = normalizeKeySettings({ personalOptionalFor }, new Set(team.members.map((m) => m.deviceId))).personalOptionalFor;
    }
    if (deviceId !== null && deviceId !== undefined) {
      if (typeof exempt !== 'boolean') throw new TeamError('exempt должен быть true или false', 'TEAM_BAD_SETTINGS');
      const target = this._findActive(team, deviceId);
      const list = new Set(settings.key.personalOptionalFor);
      if (exempt) list.add(target.deviceId);
      else list.delete(target.deviceId);
      settings.key.personalOptionalFor = [...list];
    }
    team.settings = settings;
    this._writeTeam(team);
    return clone(settings);
  }

  /** Настройки голосования: участвуют ли участники и длительность по умолчанию. */
  updateVoteSettings({ membersAllowed, defaultDurationHours, actorId = null } = {}) {
    const team = this._requireTeam();
    const actor = this._actor(team, actorId);
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!isOwner && !(actor.permissions || []).includes('team.manage')) {
      throw new TeamError('Недостаточно прав: требуется team.manage или владелец', 'TEAM_FORBIDDEN');
    }
    const settings = normalizeTeamSettings(team.settings, new Set(team.members.map((m) => m.deviceId)));
    if (membersAllowed !== undefined) {
      if (typeof membersAllowed !== 'boolean') throw new TeamError('membersAllowed должен быть true или false', 'TEAM_BAD_SETTINGS');
      settings.vote.membersAllowed = membersAllowed;
    }
    if (defaultDurationHours !== undefined) {
      const hours = Number(defaultDurationHours);
      if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_VOTE_DURATION_HOURS) {
        throw new TeamError('Длительность голосования: от 1 минуты до 100 лет (в часах)', 'TEAM_BAD_SETTINGS');
      }
      settings.vote.defaultDurationHours = hours;
    }
    team.settings = settings;
    this._writeTeam(team);
    return clone(settings);
  }

  _actor(team, actorId) {
    const id = actorId || this.ensureIdentity().deviceId;
    const actor = team.members.find((m) => m.deviceId === id);
    if (!actor) throw new TeamError('Устройство не входит в команду', 'TEAM_FORBIDDEN');
    if (actor.revokedAt) throw new TeamError('Устройство отозвано', 'TEAM_REVOKED');
    return actor;
  }

  _requireManage(team, actor) {
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!isOwner && !this.can(actor.deviceId, 'team.manage')) {
      throw new TeamError('Недостаточно прав: требуется team.manage или владелец', 'TEAM_FORBIDDEN');
    }
    return isOwner;
  }

  // MARK: Команда

  createTeam({ label = 'связка', name = null, actorId = null } = {}) {
    if (!TEAM_LABELS.includes(label)) throw new TeamError('Режим команды: «связка» или «команда»', 'TEAM_BAD_LABEL');
    const existing = this._readTeam();
    if (existing) throw new TeamError('Команда уже создана на этом устройстве', 'TEAM_EXISTS');
    const device = this.ensureIdentity();
    const id = actorId || device.deviceId;
    if (id !== device.deviceId) throw new TeamError('Создать команду может только это устройство', 'TEAM_FORBIDDEN');
    const teamName = cleanName(name || (label === 'команда' ? 'Моя команда' : 'Моя связка'));
    const now = isoNow(this.now);
    const local = baseMember(this.now, {
      deviceId: device.deviceId,
      name: device.name,
      publicKey: device.publicKey,
      role: 'owner',
      permissions: [...PERMISSIONS],
      platform: device.platform,
      pairedAt: now,
      lastSeen: now,
    });
    const team = {
      schemaVersion: TEAM_SCHEMA_VERSION,
      id: newTeamId(),
      label,
      name: teamName,
      ownerDeviceId: device.deviceId,
      remoteDeviceId: null,
      permissions: [...PERMISSIONS],
      settings: defaultTeamSettings(),
      createdAt: now,
      members: [local],
    };
    this._writeTeam(team);
    return clone(team);
  }

  renameTeam({ label = null, name = null, actorId = null } = {}) {
    const team = this._requireTeam();
    const actor = this._actor(team, actorId);
    this._requireManage(team, actor);
    if (label !== null && label !== undefined) {
      if (!TEAM_LABELS.includes(label)) throw new TeamError('Режим команды: «связка» или «команда»', 'TEAM_BAD_LABEL');
      team.label = label;
    }
    if (name !== null && name !== undefined) team.name = cleanName(name);
    this._writeTeam(team);
    return clone(team);
  }

  _requireTeam() {
    const team = this._readTeam();
    if (!team) throw new TeamError('Команда ещё не создана', 'TEAM_NOT_FOUND');
    if (!Array.isArray(team.members) || team.members.length === 0) {
      throw new TeamError('Файл команды повреждён', 'TEAM_INVALID');
    }
    return team;
  }

  _findActive(team, deviceId) {
    const member = team.members.find((m) => m.deviceId === deviceId);
    if (!member) throw new TeamError('Устройство не найдено в команде', 'TEAM_MEMBER_NOT_FOUND');
    if (member.revokedAt) throw new TeamError('Устройство отозвано', 'TEAM_MEMBER_REVOKED');
    return member;
  }

  /**
   * Назначить роль. Владелец или устройство с team.manage.
   * Роль owner не назначается здесь — только transferOwnership.
   */
  setRole({ deviceId, role, actorId = null } = {}) {
    const team = this._requireTeam();
    const actor = this._actor(team, actorId);
    const isOwner = this._requireManage(team, actor);
    if (!ROLES.includes(role)) throw new TeamError('Неизвестная роль', 'TEAM_BAD_ROLE');
    if (role === 'owner') throw new TeamError('Владение передаётся только через «Передать владение»', 'TEAM_BAD_ROLE');
    const target = this._findActive(team, deviceId);
    if (target.role === 'owner' || target.deviceId === team.ownerDeviceId) {
      throw new TeamError('Нельзя менять роль владельца: сначала передайте владение', 'TEAM_OWNER_PROTECTED');
    }
    if (!isOwner && target.deviceId === actor.deviceId) {
      throw new TeamError('Нельзя менять роль самому себе без прав владельца', 'TEAM_FORBIDDEN');
    }
    if (role === 'remote' && team.remoteDeviceId && team.remoteDeviceId !== deviceId) {
      throw new TeamError('В команде уже есть удалённое устройство. Сначала смените его роль.', 'TEAM_REMOTE_EXISTS');
    }
    if (target.role === 'remote' && role !== 'remote') {
      team.remoteDeviceId = null;
      target.pin = null;
      target.address = null;
    }
    target.role = role;
    target.permissions = defaultPermissions(role);
    if (role === 'remote') team.remoteDeviceId = deviceId;
    this._writeTeam(team);
    return clone(target);
  }

  /**
   * Выдать/забрать право. Владелец может всё. С v0.9 право keys.sync может
   * выдавать также основное устройство, а права keys.* — устройство с keys.manage.
   */
  setPermission({ deviceId, permission, enabled, actorId = null } = {}) {
    const team = this._requireTeam();
    const actor = this._actor(team, actorId);
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!PERMISSIONS.includes(permission)) throw new TeamError('Неизвестное право', 'TEAM_BAD_PERMISSION');
    if (!isOwner) {
      const actorPerms = validatePermissionsList(actor.permissions || []);
      const hasKeysManage = actorPerms.includes('keys.manage');
      const canGrantKeysSync = permission === 'keys.sync' && (actor.role === 'main' || hasKeysManage);
      const canGrantKeys = hasKeysManage && permission.startsWith('keys.');
      if (!canGrantKeysSync && !canGrantKeys) {
        throw new TeamError('Права выдаёт и забирает только владелец (keys.sync — также основное устройство или keys.manage)', 'TEAM_OWNER_ONLY');
      }
    }
    const target = this._findActive(team, deviceId);
    if (target.role === 'owner' || target.deviceId === team.ownerDeviceId) {
      throw new TeamError('У владельца уже есть все права', 'TEAM_OWNER_ALL');
    }
    const enabledBool = Boolean(enabled);
    const current = new Set(target.permissions || []);
    if (enabledBool) current.add(permission);
    else current.delete(permission);
    target.permissions = validatePermissionsList([...current]);
    this._writeTeam(team);
    return clone(target);
  }

  setPermissions({ deviceId, permissions, actorId = null } = {}) {
    const team = this._requireTeam();
    const actor = this._actor(team, actorId);
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!isOwner) throw new TeamError('Права выдаёт и забирает только владелец', 'TEAM_OWNER_ONLY');
    const target = this._findActive(team, deviceId);
    if (target.role === 'owner' || target.deviceId === team.ownerDeviceId) {
      throw new TeamError('У владельца уже есть все права', 'TEAM_OWNER_ALL');
    }
    target.permissions = validatePermissionsList(permissions || []);
    this._writeTeam(team);
    return clone(target);
  }

  /** Передача владения: только текущий владелец → другому основному. */
  transferOwnership({ deviceId, actorId = null } = {}) {
    const team = this._requireTeam();
    const actor = this._actor(team, actorId);
    if (actor.role !== 'owner' && actor.deviceId !== team.ownerDeviceId) {
      throw new TeamError('Передать владение может только владелец', 'TEAM_OWNER_ONLY');
    }
    if (deviceId === actor.deviceId) throw new TeamError('Это устройство уже владелец', 'TEAM_BAD_ROLE');
    const target = this._findActive(team, deviceId);
    if (target.role !== 'main') {
      throw new TeamError('Владение можно передать только основному устройству (main)', 'TEAM_OWNER_TARGET_NOT_MAIN');
    }
    target.role = 'owner';
    target.permissions = [...PERMISSIONS];
    actor.role = 'main';
    actor.permissions = defaultPermissions('main');
    team.ownerDeviceId = target.deviceId;
    this._writeTeam(team);
    return clone(team);
  }

  /**
   * Отзыв устройства: владелец или devices.manage. Владельца отозвать нельзя,
   * пока владение не передано. Удалённый pin/адрес — доступ закрыт.
   */
  revokeDevice({ deviceId, actorId = null } = {}) {
    const team = this._requireTeam();
    const actor = this._actor(team, actorId);
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!isOwner && !this.can(actor.deviceId, 'devices.manage')) {
      throw new TeamError('Недостаточно прав: требуется devices.manage или владелец', 'TEAM_FORBIDDEN');
    }
    const target = this._findActive(team, deviceId);
    if (target.role === 'owner' || target.deviceId === team.ownerDeviceId) {
      throw new TeamError('Нельзя отозвать устройство владельца: сначала передайте владение', 'TEAM_CANNOT_REVOKE_OWNER');
    }
    if (target.deviceId === this.ensureIdentity().deviceId) {
      throw new TeamError('Нельзя отозвать это устройство с него самого', 'TEAM_CANNOT_REVOKE_SELF');
    }
    target.revokedAt = isoNow(this.now);
    target.pin = null;
    target.address = null;
    const wasRemote = team.remoteDeviceId === deviceId;
    if (wasRemote) team.remoteDeviceId = null;
    this._writeTeam(team);
    return { deviceId, wasRemote, member: clone(target) };
  }

  /**
   * Восстановление потерянного устройства через аккаунт (v0.11.0).
   *
   * Заменяет участника команды с deviceId = lostDeviceId новым устройством:
   * старая запись отзывается, новая получает ту же роль и права (для
   * владельца — все права и ownerDeviceId). Если команды нет или потерянное
   * устройство в ней не найдено, возвращает { restored: false }.
   */
  recoverDeviceFromAccount({ lostDeviceId, newDevice } = {}) {
    if (!isValidDeviceId(lostDeviceId)) throw new TeamError('Некорректный deviceId', 'TEAM_BAD_DEVICE');
    if (!newDevice || typeof newDevice !== 'object') throw new TeamError('Некорректные данные нового устройства', 'TEAM_BAD_DEVICE');
    validatePublicKey(newDevice.publicKey);
    if (!isValidDeviceId(newDevice.deviceId) || deviceIdFromPublicKey(newDevice.publicKey) !== newDevice.deviceId) {
      throw new TeamError('deviceId не соответствует публичному ключу', 'TEAM_BAD_DEVICE');
    }
    const team = this._readTeam();
    if (!team || !Array.isArray(team.members)) return { restored: false, team: null, member: null, lost: null };
    const lost = team.members.find((m) => m.deviceId === lostDeviceId);
    if (!lost) return { restored: false, team: clone(team), member: null, lost: null };
    if (newDevice.deviceId === lostDeviceId) throw new TeamError('Новое устройство должно отличаться от потерянного', 'TEAM_BAD_DEVICE');
    const clash = team.members.find((m) => m.deviceId === newDevice.deviceId && !m.revokedAt);
    if (clash) throw new TeamError('Новое устройство уже в команде', 'TEAM_ALREADY_PAIRED');
    const now = isoNow(this.now);
    const wasOwner = lost.role === 'owner' || team.ownerDeviceId === lostDeviceId;
    const wasRemote = lost.role === 'remote' || team.remoteDeviceId === lostDeviceId;
    lost.revokedAt = now;
    lost.pin = null;
    lost.address = null;
    const role = wasOwner ? 'owner' : (ROLES.includes(lost.role) ? lost.role : 'member');
    const permissions = wasOwner ? [...PERMISSIONS] : validatePermissionsList(lost.permissions || defaultPermissions(role));
    const member = {
      deviceId: newDevice.deviceId,
      name: typeof newDevice.name === 'string' && newDevice.name.trim() ? newDevice.name.trim().slice(0, 48) : 'Устройство',
      publicKey: newDevice.publicKey,
      role,
      permissions,
      platform: typeof newDevice.platform === 'string' && newDevice.platform ? newDevice.platform.slice(0, 32) : 'unknown',
      pairedAt: now,
      lastSeen: now,
      revokedAt: null,
      pin: null,
      address: null,
    };
    validateMemberRecord(member);
    team.members.push(member);
    if (wasOwner) team.ownerDeviceId = member.deviceId;
    if (wasRemote) team.remoteDeviceId = member.deviceId;
    this._writeTeam(team);
    return { restored: true, team: clone(team), member: clone(member), lost: clone(lost) };
  }

  // MARK: Спаривание

  /**
   * Добавить спаренное устройство на стороне инициатора (основного).
   * pin — SHA-256(SPKI) TLS-сертификата удалённого агента; address — host/port.
   */
  addPairedDevice({ device, role = 'remote', pin, address = null } = {}) {
    const team = this._requireTeam();
    if (!device || typeof device !== 'object') throw new TeamError('Некорректные данные устройства', 'TEAM_BAD_DEVICE');
    if (!ROLES.includes(role) || role === 'owner') throw new TeamError('Недопустимая роль для спаривания', 'TEAM_BAD_ROLE');
    const record = {
      deviceId: device.deviceId,
      name: device.name,
      publicKey: device.publicKey,
      role,
      permissions: defaultPermissions(role),
      platform: device.platform || 'unknown',
      pairedAt: isoNow(this.now),
      lastSeen: isoNow(this.now),
      revokedAt: null,
      pin: pin || null,
      address: address || null,
    };
    validateMemberRecord(record);
    if (record.pin !== null && !isPin(record.pin)) throw new TeamError('Некорректный pin сертификата', 'TEAM_BAD_PIN');
    if (record.deviceId === this.ensureIdentity().deviceId) {
      throw new TeamError('Нельзя спарить устройство с самим собой', 'TEAM_BAD_DEVICE');
    }
    const existing = team.members.find((m) => m.deviceId === record.deviceId);
    if (existing) {
      if (existing.revokedAt) throw new TeamError('Устройство отозвано: спаривание отклонено', 'TEAM_DEVICE_REVOKED');
      throw new TeamError('Устройство уже в команде', 'TEAM_ALREADY_PAIRED');
    }
    if (role === 'remote' && team.remoteDeviceId && team.remoteDeviceId !== record.deviceId) {
      throw new TeamError('В команде уже есть удалённое устройство', 'TEAM_REMOTE_EXISTS');
    }
    team.members.push(record);
    if (role === 'remote') team.remoteDeviceId = record.deviceId;
    this._writeTeam(team);
    return clone(record);
  }

  /**
   * Перепарить уже известное устройство (например, после смены его
   * TLS-сертификата): pin и адрес обновляются, роль и права сохраняются.
   * Отозванное устройство перепарить нельзя.
   */
  repairPairedDevice({ device, pin, address = null } = {}) {
    const team = this._requireTeam();
    if (!device || typeof device !== 'object') throw new TeamError('Некорректные данные устройства', 'TEAM_BAD_DEVICE');
    const existing = this._findActive(team, device.deviceId);
    if (device.deviceId === this.ensureIdentity().deviceId) {
      throw new TeamError('Нельзя спарить устройство с самим собой', 'TEAM_BAD_DEVICE');
    }
    validateMemberRecord({ ...device, role: existing.role, permissions: existing.permissions });
    if (pin !== null && !isPin(pin)) throw new TeamError('Некорректный pin сертификата', 'TEAM_BAD_PIN');
    existing.name = device.name;
    existing.publicKey = device.publicKey;
    existing.platform = device.platform || existing.platform;
    existing.pin = pin || null;
    if (address) existing.address = { host: address.host, port: address.port };
    existing.pairedAt = isoNow(this.now);
    existing.lastSeen = isoNow(this.now);
    this._writeTeam(team);
    return clone(existing);
  }

  /**
   * Принять спаривание на стороне удалённого/добавляемого устройства.
   * Создаёт локальную копию команды либо обновляет участника в своей команде.
   */
  acceptPairing({ teamInfo, main, ownRole = 'remote' } = {}) {
    if (!teamInfo || typeof teamInfo !== 'object') throw new TeamError('Некорректные данные команды', 'TEAM_INVALID');
    if (!TEAM_LABELS.includes(teamInfo.label)) throw new TeamError('Некорректный режим команды', 'TEAM_BAD_LABEL');
    const teamName = cleanName(teamInfo.name || (teamInfo.label === 'команда' ? 'Моя команда' : 'Моя связка'));
    if (!isValidDeviceId(teamInfo.id) && !/^team_[0-9a-f]{8,32}$/.test(String(teamInfo.id))) {
      throw new TeamError('Некорректный id команды', 'TEAM_INVALID');
    }
    if (!ROLES.includes(ownRole) || ownRole === 'owner') throw new TeamError('Недопустимая роль спаривания', 'TEAM_BAD_ROLE');
    if (!main || typeof main !== 'object') throw new TeamError('Некорректные данные основного устройства', 'TEAM_BAD_DEVICE');
    validateMemberRecord({ ...main, role: 'main', permissions: [] });
    const device = this.ensureIdentity();
    if (main.deviceId === device.deviceId) throw new TeamError('Нельзя спарить устройство с самим собой', 'TEAM_BAD_DEVICE');
    let team = this._readTeam();
    if (team && team.id !== teamInfo.id) {
      throw new TeamError('Это устройство уже состоит в другой команде', 'TEAM_EXISTS');
    }
    if (!team) {
      const ownerId = isValidDeviceId(teamInfo.ownerDeviceId) ? teamInfo.ownerDeviceId : main.deviceId;
      const now = isoNow(this.now);
      const remoteId = ownRole === 'remote' ? device.deviceId : (isValidDeviceId(teamInfo.remoteDeviceId) ? teamInfo.remoteDeviceId : null);
      const mainRole = ownerId === main.deviceId ? 'owner' : 'main';
      team = {
        schemaVersion: TEAM_SCHEMA_VERSION,
        id: teamInfo.id,
        label: teamInfo.label,
        name: teamName,
        ownerDeviceId: ownerId,
        remoteDeviceId: remoteId,
        permissions: [...PERMISSIONS],
        settings: defaultTeamSettings(),
        createdAt: teamInfo.createdAt || now,
        members: [
          baseMember(this.now, {
            deviceId: main.deviceId,
            name: main.name,
            publicKey: main.publicKey,
            role: mainRole,
            permissions: defaultPermissions(mainRole),
            platform: main.platform || 'unknown',
            pairedAt: now,
            lastSeen: now,
          }),
          baseMember(this.now, {
            deviceId: device.deviceId,
            name: device.name,
            publicKey: device.publicKey,
            role: ownRole,
            permissions: defaultPermissions(ownRole),
            platform: device.platform,
            pairedAt: now,
            lastSeen: now,
          }),
        ],
      };
      this._writeTeam(team);
      return clone(team);
    }

    // Команда уже есть (например, владелец передал её или это повторное спаривание).
    const ownerId = isValidDeviceId(teamInfo.ownerDeviceId) ? teamInfo.ownerDeviceId : team.ownerDeviceId;
    team.ownerDeviceId = ownerId;
    team.label = teamInfo.label;
    team.name = teamName;
    const local = team.members.find((m) => m.deviceId === device.deviceId);
    if (!local) throw new TeamError('Локальное устройство не найдено в команде', 'TEAM_INVALID');
    if (ownRole === 'remote' && team.remoteDeviceId && team.remoteDeviceId !== device.deviceId) {
      const otherRemote = team.members.find((m) => m.deviceId === team.remoteDeviceId && !m.revokedAt);
      if (otherRemote) throw new TeamError('В команде уже есть удалённое устройство', 'TEAM_REMOTE_EXISTS');
    }
    local.role = ownRole;
    local.permissions = defaultPermissions(ownRole);
    local.name = device.name;
    local.platform = device.platform;
    local.pairedAt = isoNow(this.now);
    local.lastSeen = isoNow(this.now);
    local.revokedAt = null;
    if (ownRole === 'remote') team.remoteDeviceId = device.deviceId;
    else if (team.remoteDeviceId === device.deviceId) team.remoteDeviceId = null;

    let mainMember = team.members.find((m) => m.deviceId === main.deviceId);
    const mainRole = ownerId === main.deviceId ? 'owner' : 'main';
    if (!mainMember) {
      team.members.push(baseMember(this.now, {
        deviceId: main.deviceId,
        name: main.name,
        publicKey: main.publicKey,
        role: mainRole,
        permissions: defaultPermissions(mainRole),
        platform: main.platform || 'unknown',
        pairedAt: isoNow(this.now),
        lastSeen: isoNow(this.now),
      }));
    } else {
      if (mainMember.revokedAt) throw new TeamError('Устройство отозвано: спаривание отклонено', 'TEAM_DEVICE_REVOKED');
      mainMember.name = main.name;
      mainMember.role = mainRole;
      mainMember.permissions = defaultPermissions(mainRole);
      mainMember.pairedAt = isoNow(this.now);
      mainMember.revokedAt = null;
    }
    // Владелец всегда один: у остальных владельческих записей роль понижается.
    for (const m of team.members) {
      if (m.deviceId !== ownerId && m.role === 'owner') {
        m.role = 'main';
        m.permissions = defaultPermissions('main');
      }
    }
    this._writeTeam(team);
    return clone(team);
  }

  // MARK: Синхронизация состава (v0.8: права/роли, без секретов)

  buildTeamSyncPayload() {
    const team = this._requireTeam();
    return {
      teamId: team.id,
      label: team.label,
      name: team.name,
      ownerDeviceId: team.ownerDeviceId,
      remoteDeviceId: team.remoteDeviceId,
      settings: normalizeTeamSettings(team.settings),
      members: team.members.map((m) => ({
        deviceId: m.deviceId,
        name: m.name,
        publicKey: m.publicKey,
        role: m.role,
        permissions: [...(m.permissions || [])],
        platform: m.platform || 'unknown',
        revokedAt: m.revokedAt || null,
      })),
    };
  }

  /**
   * Применить снимок состава от владельца/team.manage. Pin и адреса уже
   * спаренных устройств сохраняются локально; отозванным доступ закрывается.
   */
  applyTeamSync(snapshot, { actorId = null } = {}) {
    const team = this._requireTeam();
    const actor = this._actor(team, actorId);
    this._requireManage(team, actor);
    if (!snapshot || typeof snapshot !== 'object' || snapshot.teamId !== team.id) {
      throw new TeamError('Снимок команды не совпадает с локальной командой', 'TEAM_SYNC_MISMATCH');
    }
    if (!Array.isArray(snapshot.members) || snapshot.members.length === 0) {
      throw new TeamError('Пустой снимок команды', 'TEAM_SYNC_INVALID');
    }
    const device = this.ensureIdentity();
    const seen = new Set();
    const incoming = [];
    for (const raw of snapshot.members) {
      if (!raw || typeof raw !== 'object') throw new TeamError('Некорректный участник в снимке', 'TEAM_SYNC_INVALID');
      const member = {
        deviceId: raw.deviceId,
        name: raw.name,
        publicKey: raw.publicKey,
        role: raw.role,
        permissions: validatePermissionsList(raw.permissions || []),
        platform: raw.platform || 'unknown',
        revokedAt: raw.revokedAt || null,
      };
      if (member.deviceId === device.deviceId) {
        member.publicKey = device.publicKey;
        member.name = device.name;
        member.platform = device.platform;
      }
      validateMemberRecord(member);
      if (seen.has(member.deviceId)) throw new TeamError('Дубликат устройства в снимке', 'TEAM_SYNC_INVALID');
      seen.add(member.deviceId);
      incoming.push(member);
    }
    if (!seen.has(device.deviceId)) throw new TeamError('В снимке нет локального устройства', 'TEAM_SYNC_INVALID');
    if (!isValidDeviceId(snapshot.ownerDeviceId) || !seen.has(snapshot.ownerDeviceId)) {
      throw new TeamError('В снимке нет владельца', 'TEAM_SYNC_INVALID');
    }
    const remoteRoles = incoming.filter((m) => m.role === 'remote' && !m.revokedAt);
    if (remoteRoles.length > 1) throw new TeamError('В команде может быть только одно удалённое устройство', 'TEAM_REMOTE_EXISTS');
    if (snapshot.remoteDeviceId && remoteRoles.length === 1 && snapshot.remoteDeviceId !== remoteRoles[0].deviceId) {
      throw new TeamError('remoteDeviceId не совпадает с ролью remote', 'TEAM_SYNC_INVALID');
    }
    if (snapshot.remoteDeviceId && remoteRoles.length === 0) {
      throw new TeamError('remoteDeviceId указан без устройства с ролью remote', 'TEAM_SYNC_INVALID');
    }

    team.label = TEAM_LABELS.includes(snapshot.label) ? snapshot.label : team.label;
    if (typeof snapshot.name === 'string' && snapshot.name.trim()) team.name = cleanName(snapshot.name);
    team.ownerDeviceId = snapshot.ownerDeviceId;
    team.remoteDeviceId = snapshot.remoteDeviceId || null;
    if (snapshot.settings !== undefined) {
      team.settings = normalizeTeamSettings(snapshot.settings, seen);
    }
    const next = [];
    for (const m of incoming) {
      const existing = team.members.find((x) => x.deviceId === m.deviceId);
      if (existing) {
        existing.name = m.name;
        existing.publicKey = m.publicKey;
        existing.role = m.role;
        existing.permissions = m.permissions;
        existing.platform = m.platform;
        existing.revokedAt = m.revokedAt;
        if (m.revokedAt) {
          existing.pin = null;
          existing.address = null;
        }
        // Владелец получает все права явно.
        if (m.deviceId === team.ownerDeviceId) existing.permissions = [...PERMISSIONS];
        next.push(existing);
      } else {
        const created = baseMember(this.now, {
          deviceId: m.deviceId,
          name: m.name,
          publicKey: m.publicKey,
          role: m.role,
          permissions: m.deviceId === team.ownerDeviceId ? [...PERMISSIONS] : m.permissions,
          platform: m.platform,
          pairedAt: isoNow(this.now),
          lastSeen: null,
        });
        created.revokedAt = m.revokedAt || null;
        next.push(created);
      }
    }
    // Устройства, исчезнувшие из снимка, считаются отозванными (fail-safe).
    for (const old of team.members) {
      if (!seen.has(old.deviceId)) {
        old.revokedAt = old.revokedAt || isoNow(this.now);
        old.pin = null;
        old.address = null;
        next.push(old);
      }
    }
    team.members = next;
    this._writeTeam(team);
    return clone(team);
  }

  /** Выйти из команды (после авторизованного уведомления об отзыве). */
  clearTeam() {
    this._team = null;
    this._writeTeam(null);
    return true;
  }

  markLastSeen(deviceId, when = null) {
    const team = this._readTeam();
    if (!team) return null;
    const member = team.members.find((m) => m.deviceId === deviceId);
    if (!member) return null;
    member.lastSeen = when || isoNow(this.now);
    this._writeTeam(team);
    return clone(member);
  }

  updatePin(deviceId, pin, address = null) {
    const team = this._requireTeam();
    const member = this._findActive(team, deviceId);
    if (pin !== null && !isPin(pin)) throw new TeamError('Некорректный pin сертификата', 'TEAM_BAD_PIN');
    member.pin = pin;
    if (address) member.address = { host: address.host, port: address.port };
    this._writeTeam(team);
    return clone(member);
  }

  /** Полный снимок для локального UI/моста (без приватных ключей и pin целиком). */
  publicTeam() {
    const device = this.publicDevice();
    const team = this._readTeam();
    if (!team) {
      return {
        schemaVersion: TEAM_SCHEMA_VERSION,
        device: { ...device, role: null, roleLabel: null, permissions: [], effectivePermissions: [], isOwner: false },
        team: null,
        capabilities: {
          canManageTeam: false,
          canManageDevices: false,
          canManagePermissions: false,
          canViewKeys: false,
          canEditKeys: false,
          canManageKeys: false,
          canSync: false,
          canManageVoteSettings: false,
          canVote: false,
        },
      };
    }
    const local = team.members.find((m) => m.deviceId === device.deviceId) || null;
    const localPerms = this.effectivePermissions(device.deviceId);
    const isOwner = Boolean(local && (local.role === 'owner' || team.ownerDeviceId === device.deviceId));
    const settings = normalizeTeamSettings(team.settings, new Set(team.members.map((m) => m.deviceId)));
    const members = team.members.map((m) => {
      const revoked = Boolean(m.revokedAt);
      const effective = revoked ? [] : (m.role === 'owner' || m.deviceId === team.ownerDeviceId ? [...PERMISSIONS] : [...(m.permissions || [])]);
      return {
        deviceId: m.deviceId,
        name: m.name,
        role: m.role,
        roleLabel: ROLE_LABELS[m.role] || m.role,
        isOwner: m.deviceId === team.ownerDeviceId || m.role === 'owner',
        isLocal: m.deviceId === device.deviceId,
        revoked,
        revokedAt: m.revokedAt || null,
        permissions: effective,
        platform: m.platform || 'unknown',
        pairedAt: m.pairedAt || null,
        lastSeen: m.lastSeen || null,
        address: m.address ? { host: m.address.host, port: m.address.port } : null,
        fingerprint: fingerprint(m.publicKey),
        fingerprintShort: shortFingerprint(fingerprint(m.publicKey)),
        certPinShort: m.pin ? shortFingerprint(m.pin) : null,
        hasPin: Boolean(m.pin),
      };
    });
    const localMember = members.find((m) => m.isLocal) || null;
    return {
      schemaVersion: TEAM_SCHEMA_VERSION,
      device: {
        ...device,
        role: localMember ? localMember.role : null,
        roleLabel: localMember ? localMember.roleLabel : null,
        permissions: localPerms,
        effectivePermissions: localPerms,
        isOwner,
      },
      team: {
        id: team.id,
        label: team.label,
        name: team.name,
        ownerDeviceId: team.ownerDeviceId,
        remoteDeviceId: team.remoteDeviceId || null,
        createdAt: team.createdAt,
        permissions: [...PERMISSIONS],
        settings,
        members,
      },
      capabilities: {
        isOwner,
        canManageTeam: isOwner || localPerms.includes('team.manage'),
        canManageDevices: isOwner || localPerms.includes('devices.manage'),
        canManagePermissions: isOwner,
        canControlServer: localPerms.includes('server.control'),
        canViewKeys: isOwner || localPerms.includes('keys.view'),
        canEditKeys: isOwner || localPerms.includes('keys.edit'),
        canManageKeys: isOwner || localPerms.includes('keys.manage'),
        canSync: localPerms.includes('keys.sync'),
        canManageVoteSettings: isOwner || localPerms.includes('team.manage'),
        canVote: this.isVoteEligible(device.deviceId, team, settings),
      },
    };
  }
}

export {
  isValidDeviceId,
  validateMemberRecord,
  validatePermissionsList,
  defaultPermissions,
  platformName,
};
