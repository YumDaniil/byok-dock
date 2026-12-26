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
export const TEAM_STATE_SCHEMA_VERSION = 2;
export const GROUP_NAME_MAX = 40;

export const PERMISSIONS = Object.freeze([
  'server.control',
  'team.manage',
  'keys.view',
  'keys.edit',
  'keys.manage',
  'keys.sync',
  'vote.participate',
  'devices.manage',
  'limits.manage',
]);

/** Встроенные группы участников (v0.13.0): по ролям устройств команды. */
export const BUILTIN_MEMBER_GROUPS = Object.freeze([
  Object.freeze({ id: 'main', kind: 'main', name: 'Основные пользователи' }),
  Object.freeze({ id: 'members', kind: 'members', name: 'Участники' }),
]);
export const MEMBER_GROUP_ID_RE = /^(main|members|grp_[0-9a-f]{8,32})$/;
export const ACCOUNT_ID_RE = /^acc_[0-9a-f]{8,32}$/;

export const ROLES = Object.freeze(['owner', 'main', 'remote', 'member']);

export const ROLE_LABELS = Object.freeze({
  owner: 'Устройство владельца',
  main: 'Основное устройство',
  remote: 'Удалённое устройство',
  member: 'Устройство участника',
});

export const TEAM_LABELS = Object.freeze(['связка', 'команда']);
export const GROUP_KINDS = Object.freeze(['link', 'team']);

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

/** Пользовательские группы участников внутри одной команды/связки (v0.13.0). */
function normalizeMemberGroups(raw, team) {
  const members = Array.isArray(team && team.members) ? team.members : [];
  const deviceIds = new Set(members.filter((m) => m && !m.revokedAt).map((m) => m.deviceId));
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' && /^grp_[0-9a-f]{8,32}$/.test(item.id) ? item.id : null;
    if (!id || seen.has(id)) continue;
    let name;
    try {
      name = cleanGroupName(item.name);
    } catch {
      continue;
    }
    const devices = [];
    for (const deviceId of Array.isArray(item.devices) ? item.devices : []) {
      if (isValidDeviceId(deviceId) && deviceIds.has(deviceId) && !devices.includes(deviceId)) devices.push(deviceId);
      if (devices.length >= 500) break;
    }
    const accounts = [];
    for (const accountId of Array.isArray(item.accounts) ? item.accounts : []) {
      if (typeof accountId === 'string' && ACCOUNT_ID_RE.test(accountId) && !accounts.includes(accountId)) accounts.push(accountId);
      if (accounts.length >= 200) break;
    }
    seen.add(id);
    out.push({ id, name, devices, accounts });
    if (out.length >= 100) break;
  }
  return out;
}

function memberGroupId(kind) {
  return `grp_${crypto.randomBytes(8).toString('hex')}`;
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
  if (!isValidName(name)) throw new TeamError('Имя устройства: 1–48 печатных символов', 'TEAM_BAD_NAME');
  return name;
}

/** Название команды/связки: 1–40 печатных символов (v0.12.0). */
function cleanGroupName(value) {
  const name = String(value === undefined || value === null ? '' : value).trim();
  if (typeof name !== 'string' || name.length < 1 || name.length > GROUP_NAME_MAX
    || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new TeamError('Название: 1–40 печатных символов', 'TEAM_BAD_NAME');
  }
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

function isValidTeamId(value) {
  return typeof value === 'string' && /^team_[0-9a-f]{8,32}$/.test(value);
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
    this._state = undefined; // undefined = ещё не читали (v0.12: коллекция команд + одна связка)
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
    const state = this._getState();
    let changed = false;
    for (const record of this._allRecords(state)) {
      const local = record.members.find((m) => m.deviceId === device.deviceId);
      if (local) {
        local.name = next;
        changed = true;
      }
    }
    if (changed) this._writeState(state);
    return this.publicDevice();
  }

  // MARK: Чтение/запись коллекции команд и связки (v0.12)

  _emptyState() {
    return { teams: [], link: null, activeId: null };
  }

  _normalizeRecord(raw, label) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TeamError('Файл команды повреждён', 'TEAM_INVALID');
    }
    const record = raw;
    record.label = label;
    const ids = new Set(Array.isArray(record.members) ? record.members.map((m) => m.deviceId) : []);
    record.settings = normalizeTeamSettings(record.settings, ids);
    if (!Array.isArray(record.members)) record.members = [];
    if (!isValidDeviceId(record.ownerDeviceId) && record.members.length) {
      record.ownerDeviceId = (record.members.find((m) => m.role === 'owner') || record.members[0]).deviceId;
    }
    if (record.remoteDeviceId === undefined) record.remoteDeviceId = null;
    if (!Array.isArray(record.permissions)) record.permissions = [...PERMISSIONS];
    if (record.memberGroups === undefined) record.memberGroups = [];
    record.memberGroups = normalizeMemberGroups(record.memberGroups, record);
    return record;
  }

  _getState() {
    if (this._state !== undefined) return this._state;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.teamFile, 'utf8'));
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this._state = this._emptyState();
        return this._state;
      }
      if (err instanceof TeamError) throw err;
      throw new TeamError('Не удалось прочитать team.json', 'TEAM_INVALID');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TeamError('Файл команды повреждён', 'TEAM_INVALID');
    }
    if (parsed.schemaVersion === TEAM_SCHEMA_VERSION) {
      // v0.11: одна команда/связка → первая команда; название сохраняется; связки нет.
      const state = this._emptyState();
      if (parsed.team !== null && parsed.team !== undefined) {
        const legacy = this._normalizeRecord(parsed.team, 'команда');
        state.teams.push(legacy);
        state.activeId = legacy.id;
        this._state = state;
        this._writeState(state);
      } else {
        this._state = state;
      }
      return this._state;
    }
    if (parsed.schemaVersion !== TEAM_STATE_SCHEMA_VERSION) {
      throw new TeamError('Файл команды повреждён', 'TEAM_INVALID');
    }
    const state = this._emptyState();
    const teams = Array.isArray(parsed.teams) ? parsed.teams : [];
    for (const raw of teams) {
      const record = this._normalizeRecord(raw, 'команда');
      state.teams.push(record);
    }
    if (parsed.link !== null && parsed.link !== undefined) {
      state.link = this._normalizeRecord(parsed.link, 'связка');
    }
    state.activeId = typeof parsed.activeId === 'string' ? parsed.activeId : null;
    if (state.activeId && !this._allRecords(state).some((r) => r.id === state.activeId)) {
      state.activeId = null;
    }
    if (!state.activeId) state.activeId = this._defaultActiveId(state);
    this._state = state;
    return state;
  }

  _defaultActiveId(state) {
    if (state.teams.length) return state.teams[0].id;
    if (state.link) return state.link.id;
    return null;
  }

  _allRecords(state) {
    return [...state.teams, ...(state.link ? [state.link] : [])];
  }

  _findRecord(state, teamId) {
    if (!teamId) return null;
    if (state.link && state.link.id === teamId) return state.link;
    return state.teams.find((r) => r.id === teamId) || null;
  }

  _resolveRecord(state, teamId = null) {
    if (teamId !== null && teamId !== undefined) {
      const found = this._findRecord(state, teamId);
      if (!found) throw new TeamError('Команда не найдена', 'TEAM_NOT_FOUND');
      return found;
    }
    return this._findRecord(state, state.activeId) || this._allRecords(state)[0] || null;
  }

  _writeState(state) {
    this._state = state;
    writeFileAtomic(
      this.teamFile,
      `${JSON.stringify({
        schemaVersion: TEAM_STATE_SCHEMA_VERSION,
        activeId: state.activeId || null,
        teams: state.teams,
        link: state.link || null,
      }, null, 2)}\n`,
      0o600,
    );
  }

  _writeTeam(team) {
    const state = this._getState();
    if (team === null || team === undefined) return;
    const record = this._normalizeRecord(team, team.label === 'связка' ? 'связка' : 'команда');
    if (record.label === 'связка') {
      state.link = record;
    } else {
      const index = state.teams.findIndex((t) => t.id === record.id);
      if (index >= 0) state.teams[index] = record;
      else state.teams.push(record);
    }
    if (!state.activeId || !this._findRecord(state, state.activeId)) {
      state.activeId = record.id;
    }
    this._writeState(state);
  }

  /** Внутреннее представление активной команды (или команды teamId) — для агента и тестов. */
  getTeam(teamId = null) {
    const team = this._readTeam(teamId);
    return team ? clone(team) : null;
  }

  /** Коллекция: команды (неограниченно), одна связка, активный id. */
  getCollections() {
    const state = this._getState();
    return {
      schemaVersion: TEAM_STATE_SCHEMA_VERSION,
      activeId: state.activeId || null,
      teams: state.teams.map((t) => clone(t)),
      link: state.link ? clone(state.link) : null,
    };
  }

  listGroups() {
    const state = this._getState();
    return this._allRecords(state).map((record) => ({
      id: record.id,
      kind: record.label === 'связка' ? 'link' : 'team',
      label: record.label,
      name: record.name,
      ownerDeviceId: record.ownerDeviceId,
      active: record.id === state.activeId,
      members: record.members.filter((m) => !m.revokedAt).length,
    }));
  }

  getTeamById(teamId) {
    const state = this._getState();
    const record = this._findRecord(state, teamId);
    return record ? clone(record) : null;
  }

  getActiveId() {
    return this._getState().activeId || null;
  }

  getLink() {
    const state = this._getState();
    return state.link ? clone(state.link) : null;
  }

  getTeams() {
    return this._getState().teams.map((t) => clone(t));
  }

  /** Сделать команду/связку активной (ей пользуются ключи, голосования, синк и старый API). */
  setActiveTeam(teamId) {
    const state = this._getState();
    if (!isValidTeamId(teamId)) throw new TeamError('Некорректный id команды', 'TEAM_INVALID');
    const record = this._findRecord(state, teamId);
    if (!record) throw new TeamError('Команда не найдена', 'TEAM_NOT_FOUND');
    state.activeId = record.id;
    this._writeState(state);
    return clone(record);
  }

  _readTeam(teamId = null) {
    const state = this._getState();
    const record = this._resolveRecord(state, teamId);
    return record || null;
  }

  getMember(deviceId, teamId = null) {
    const team = this._readTeam(teamId);
    if (!team) return null;
    const member = team.members.find((m) => m.deviceId === deviceId);
    return member ? clone(member) : null;
  }

  getLocalMember(teamId = null) {
    const team = this._readTeam(teamId);
    if (!team) return null;
    const device = this.ensureIdentity();
    const member = team.members.find((m) => m.deviceId === device.deviceId) || null;
    return member ? clone(member) : null;
  }

  activeMembers(teamId = null) {
    const team = this._readTeam(teamId);
    if (!team) return [];
    return team.members.filter((m) => !m.revokedAt);
  }

  _effectiveIn(team, deviceId) {
    if (!team) return [];
    const member = team.members.find((m) => m.deviceId === deviceId);
    if (!member || member.revokedAt) return [];
    if (member.role === 'owner' || team.ownerDeviceId === member.deviceId) return [...PERMISSIONS];
    return validatePermissionsList(member.permissions || []);
  }

  // MARK: Права

  effectivePermissions(deviceId, teamId = null) {
    const team = this._readTeam(teamId);
    return this._effectiveIn(team, deviceId);
  }

  /** Может ли устройство выполнить действие с данным правом. */
  can(deviceId, permission, teamId = null) {
    if (!PERMISSIONS.includes(permission)) return false;
    const perms = this.effectivePermissions(deviceId, teamId);
    return perms.includes(permission);
  }

  // MARK: Настройки команды (v0.9)

  getSettings(teamId = null) {
    const team = this._readTeam(teamId);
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
  updateKeySettings({ personalRequired, personalOptionalFor, deviceId = null, exempt = null, actorId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._actor(team, actorId);
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!isOwner && !this._effectiveIn(team, actor.deviceId).includes('keys.manage')) {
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
  updateVoteSettings({ membersAllowed, defaultDurationHours, actorId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._actor(team, actorId);
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!isOwner && !this._effectiveIn(team, actor.deviceId).includes('team.manage')) {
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
    if (!isOwner && !this._effectiveIn(team, actor.deviceId).includes('team.manage')) {
      throw new TeamError('Недостаточно прав: требуется team.manage или владелец', 'TEAM_FORBIDDEN');
    }
    return isOwner;
  }

  // MARK: Команда

  createTeam({ label = 'связка', name = null, actorId = null } = {}) {
    if (!TEAM_LABELS.includes(label)) throw new TeamError('Режим команды: «связка» или «команда»', 'TEAM_BAD_LABEL');
    const state = this._getState();
    const isLink = label === 'связка';
    if (isLink && state.link) {
      throw new TeamError('Связка уже создана на этом устройстве (связка может быть только одна)', 'TEAM_LINK_EXISTS');
    }
    const device = this.ensureIdentity();
    const id = actorId || device.deviceId;
    if (id !== device.deviceId) throw new TeamError('Создать команду может только это устройство', 'TEAM_FORBIDDEN');
    const teamName = cleanGroupName(name === null || name === undefined || String(name).trim() === ''
      ? (label === 'команда' ? 'Моя команда' : 'Моя связка')
      : name);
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
      memberGroups: [],
      createdAt: now,
      members: [local],
    };
    if (isLink) state.link = team;
    else state.teams.push(team);
    state.activeId = team.id;
    this._writeState(state);
    return clone(team);
  }

  renameTeam({ label = null, name = null, actorId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._actor(team, actorId);
    this._requireManage(team, actor);
    if (label !== null && label !== undefined && label !== team.label) {
      throw new TeamError('Тип группы не меняется: переименование меняет только название', 'TEAM_BAD_LABEL');
    }
    if (name !== null && name !== undefined) team.name = cleanGroupName(name);
    if (name === null || name === undefined) throw new TeamError('Не указано новое название', 'TEAM_BAD_NAME');
    this._writeTeam(team);
    return clone(team);
  }

  _requireTeam(teamId = null) {
    const team = this._readTeam(teamId);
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
  setRole({ deviceId, role, actorId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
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
  setPermission({ deviceId, permission, enabled, actorId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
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

  setPermissions({ deviceId, permissions, actorId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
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
  transferOwnership({ deviceId, actorId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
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
  revokeDevice({ deviceId, actorId = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._actor(team, actorId);
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!isOwner && !this._effectiveIn(team, actor.deviceId).includes('devices.manage')) {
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
  recoverDeviceFromAccount({ lostDeviceId, newDevice, teamId = null } = {}) {
    if (!isValidDeviceId(lostDeviceId)) throw new TeamError('Некорректный deviceId', 'TEAM_BAD_DEVICE');
    if (!newDevice || typeof newDevice !== 'object') throw new TeamError('Некорректные данные нового устройства', 'TEAM_BAD_DEVICE');
    validatePublicKey(newDevice.publicKey);
    if (!isValidDeviceId(newDevice.deviceId) || deviceIdFromPublicKey(newDevice.publicKey) !== newDevice.deviceId) {
      throw new TeamError('deviceId не соответствует публичному ключу', 'TEAM_BAD_DEVICE');
    }
    if (newDevice.deviceId === lostDeviceId) throw new TeamError('Новое устройство должно отличаться от потерянного', 'TEAM_BAD_DEVICE');
    const state = this._getState();
    const records = teamId ? [this._findRecord(state, teamId)].filter(Boolean) : this._allRecords(state);
    const before = JSON.stringify(state);
    let first = null;
    let changed = false;
    for (const team of records) {
      if (!Array.isArray(team.members)) continue;
      const lost = team.members.find((m) => m.deviceId === lostDeviceId);
      if (!lost || lost.revokedAt) continue;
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
      if (!first) first = { team: clone(team), member: clone(member), lost: clone(lost) };
      changed = true;
    }
    if (!changed) {
      const active = this._readTeam(teamId);
      return { restored: false, team: active ? clone(active) : null, member: null, lost: null };
    }
    this._writeState(state);
    return { restored: true, ...first };
  }

  // MARK: Спаривание

  /**
   * Добавить спаренное устройство на стороне инициатора (основного).
   * pin — SHA-256(SPKI) TLS-сертификата удалённого агента; address — host/port.
   */
  addPairedDevice({ device, role = 'remote', pin, address = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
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
  repairPairedDevice({ device, pin, address = null, teamId = null } = {}) {
    const team = this._requireTeam(teamId);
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
    const teamName = cleanGroupName(teamInfo.name || (teamInfo.label === 'команда' ? 'Моя команда' : 'Моя связка'));
    if (!isValidDeviceId(teamInfo.id) && !/^team_[0-9a-f]{8,32}$/.test(String(teamInfo.id))) {
      throw new TeamError('Некорректный id команды', 'TEAM_INVALID');
    }
    if (!ROLES.includes(ownRole) || ownRole === 'owner') throw new TeamError('Недопустимая роль спаривания', 'TEAM_BAD_ROLE');
    if (!main || typeof main !== 'object') throw new TeamError('Некорректные данные основного устройства', 'TEAM_BAD_DEVICE');
    validateMemberRecord({ ...main, role: 'main', permissions: [] });
    const device = this.ensureIdentity();
    if (main.deviceId === device.deviceId) throw new TeamError('Нельзя спарить устройство с самим собой', 'TEAM_BAD_DEVICE');
    const state = this._getState();
    let team = this._findRecord(state, teamInfo.id);
    if (team) {
      // Команда уже есть локально (повторное спаривание или владелец передал её).
      const ownerId = isValidDeviceId(teamInfo.ownerDeviceId) ? teamInfo.ownerDeviceId : team.ownerDeviceId;
      team.ownerDeviceId = ownerId;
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
      for (const m of team.members) {
        if (m.deviceId !== ownerId && m.role === 'owner') {
          m.role = 'main';
          m.permissions = defaultPermissions('main');
        }
      }
      state.activeId = team.id;
      this._writeState(state);
      return clone(team);
    }

    if (teamInfo.label === 'связка' && state.link) {
      throw new TeamError('У этого устройства уже есть своя связка', 'TEAM_EXISTS');
    }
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
      memberGroups: [],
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
    if (teamInfo.label === 'связка') state.link = team;
    else state.teams.push(team);
    state.activeId = team.id;
    this._writeState(state);
    return clone(team);
  }

  // MARK: Синхронизация состава (v0.8: права/роли, без секретов)

  buildTeamSyncPayload(teamId = null) {
    const team = this._requireTeam(teamId);
    return {
      teamId: team.id,
      label: team.label,
      name: team.name,
      ownerDeviceId: team.ownerDeviceId,
      remoteDeviceId: team.remoteDeviceId,
      settings: normalizeTeamSettings(team.settings),
      memberGroups: normalizeMemberGroups(team.memberGroups, team).map((g) => ({ ...g, devices: [...g.devices], accounts: [...g.accounts] })),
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
  applyTeamSync(snapshot, { actorId = null, teamId = null } = {}) {
    let targetId = teamId;
    if (!targetId && snapshot && typeof snapshot.teamId === 'string') {
      const state = this._getState();
      if (this._findRecord(state, snapshot.teamId)) targetId = snapshot.teamId;
    }
    const team = this._requireTeam(targetId);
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
    if (snapshot.memberGroups !== undefined) {
      team.memberGroups = normalizeMemberGroups(snapshot.memberGroups, { members: incoming });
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
  clearTeam({ teamId = null } = {}) {
    const state = this._getState();
    if (teamId === null || teamId === undefined) {
      // v0.11-совместимость: полный выход — устройство покидает все группы.
      state.teams = [];
      state.link = null;
      state.activeId = null;
      this._writeState(state);
      return true;
    }
    if (state.link && state.link.id === teamId) state.link = null;
    state.teams = state.teams.filter((t) => t.id !== teamId);
    if (state.activeId === teamId) state.activeId = this._defaultActiveId(state);
    this._writeState(state);
    return true;
  }

  _resolveAnyRecordWithMember(deviceId) {
    const state = this._getState();
    return this._allRecords(state).find((t) => t.members.some((m) => m.deviceId === deviceId)) || null;
  }

  markLastSeen(deviceId, when = null, teamId = null) {
    const team = this._readTeam(teamId) || this._resolveAnyRecordWithMember(deviceId);
    if (!team) return null;
    const member = team.members.find((m) => m.deviceId === deviceId);
    if (!member) return null;
    member.lastSeen = when || isoNow(this.now);
    this._writeTeam(team);
    return clone(member);
  }

  updatePin(deviceId, pin, address = null, teamId = null) {
    const team = this._requireTeam(teamId);
    const member = this._findActive(team, deviceId);
    if (pin !== null && !isPin(pin)) throw new TeamError('Некорректный pin сертификата', 'TEAM_BAD_PIN');
    member.pin = pin;
    if (address) member.address = { host: address.host, port: address.port };
    this._writeTeam(team);
    return clone(member);
  }

  /** Локальные аккаунты (v0.11) → какому аккаунту принадлежит устройство (v0.12 UI). */
  accountDirectory() {
    const dir = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.home, 'accounts.json'), 'utf8'));
      const accounts = parsed && parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {};
      for (const account of Object.values(accounts)) {
        if (!account || typeof account !== 'object') continue;
        const devices = account.devices && typeof account.devices === 'object' ? account.devices : {};
        const label = account.displayName || account.login || 'Локальный аккаунт';
        for (const [deviceId, binding] of Object.entries(devices)) {
          if (!binding || binding.revokedAt) continue;
          if (dir[deviceId]) continue;
          dir[deviceId] = {
            accountId: account.id || null,
            login: account.login || null,
            displayName: account.displayName || '',
            label,
          };
        }
      }
    } catch {
      // accounts.json отсутствует/повреждён — UI покажет «локальный аккаунт не привязан».
    }
    return dir;
  }

  /** Пользовательские группы и встроенные группы участников (v0.13.0). */
  _publicMemberGroups(team, accountDir) {
    const active = (team.members || []).filter((m) => !m.revokedAt);
    const accounts = new Map();
    for (const info of Object.values(accountDir || {})) {
      if (info && info.accountId && !accounts.has(info.accountId)) {
        accounts.set(info.accountId, { accountId: info.accountId, label: info.label || 'Локальный аккаунт', login: info.login || null });
      }
    }
    const deviceView = (m) => ({
      deviceId: m.deviceId,
      name: m.name,
      role: m.role,
      roleLabel: ROLE_LABELS[m.role] || m.role,
      account: accountDir[m.deviceId] || null,
    });
    const out = [];
    for (const def of BUILTIN_MEMBER_GROUPS) {
      const members = def.id === 'main'
        ? active.filter((m) => m.role === 'main')
        : active.filter((m) => m.role === 'member');
      out.push({
        id: def.id,
        name: def.name,
        builtin: true,
        kind: def.kind,
        devices: members.map(deviceView),
        accounts: [],
        deviceIds: members.map((m) => m.deviceId),
        accountIds: [],
      });
    }
    for (const group of team.memberGroups || []) {
      const devices = group.devices.map((deviceId) => {
        const m = active.find((x) => x.deviceId === deviceId);
        return m ? deviceView(m) : null;
      }).filter(Boolean);
      const accountIds = [...group.accounts];
      // Аккаунт может быть связан с устройством — показываем и такие привязки.
      for (const m of active) {
        const acc = accountDir[m.deviceId];
        if (acc && acc.accountId && accountIds.includes(acc.accountId) && !devices.some((d) => d.deviceId === m.deviceId)) {
          devices.push(deviceView(m));
        }
      }
      out.push({
        id: group.id,
        name: group.name,
        builtin: false,
        kind: 'custom',
        devices,
        accounts: accountIds.map((accountId) => accounts.get(accountId) || { accountId, label: 'Локальный аккаунт', login: null }),
        deviceIds: [...new Set([...group.devices, ...devices.map((d) => d.deviceId)])],
        accountIds,
      });
    }
    return out;
  }

  listMemberGroups(teamId = null) {
    const team = this._requireTeam(teamId);
    return this._publicMemberGroups(team, this.accountDirectory());
  }

  _requireLimitsManage(team, actor) {
    const isOwner = actor.role === 'owner' || actor.deviceId === team.ownerDeviceId;
    if (!isOwner && !this._effectiveIn(team, actor.deviceId).includes('limits.manage')) {
      throw new TeamError('Недостаточно прав: требуется limits.manage или владелец', 'TEAM_FORBIDDEN');
    }
    return isOwner;
  }

  _knownAccountIds(accountDir) {
    const ids = new Set();
    for (const info of Object.values(accountDir || {})) {
      if (info && typeof info.accountId === 'string') ids.add(info.accountId);
    }
    return ids;
  }

  _cleanGroupPayload(team, { name, devices, accounts } = {}, accountDir = null) {
    const cleanName = cleanGroupName(name);
    const activeIds = new Set((team.members || []).filter((m) => !m.revokedAt).map((m) => m.deviceId));
    const outDevices = [];
    for (const id of Array.isArray(devices) ? devices : []) {
      if (typeof id !== 'string' || !isValidDeviceId(id) || !activeIds.has(id)) {
        throw new TeamError('В группу можно включить только активное устройство этой команды', 'TEAM_BAD_GROUP_DEVICE');
      }
      if (!outDevices.includes(id)) outDevices.push(id);
      if (outDevices.length >= 500) break;
    }
    const known = this._knownAccountIds(accountDir || this.accountDirectory());
    const outAccounts = [];
    for (const id of Array.isArray(accounts) ? accounts : []) {
      if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id) || !known.has(id)) {
        throw new TeamError('В группу можно включить только локальный аккаунт', 'TEAM_BAD_GROUP_ACCOUNT');
      }
      if (!outAccounts.includes(id)) outAccounts.push(id);
      if (outAccounts.length >= 200) break;
    }
    if (outDevices.length === 0 && outAccounts.length === 0) {
      throw new TeamError('Группа должна содержать хотя бы одно устройство или аккаунт', 'TEAM_BAD_GROUP_EMPTY');
    }
    return { name: cleanName, devices: outDevices, accounts: outAccounts };
  }

  createMemberGroup({ teamId = null, name, devices = [], accounts = [], actorId = null } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._actor(team, actorId);
    this._requireLimitsManage(team, actor);
    const clean = this._cleanGroupPayload(team, { name, devices, accounts });
    const groups = Array.isArray(team.memberGroups) ? team.memberGroups : [];
    if (groups.length >= 100) throw new TeamError('Слишком много групп в команде', 'TEAM_GROUP_LIMIT');
    const group = { id: memberGroupId(), ...clean };
    team.memberGroups = [...groups, group];
    this._writeTeam(team);
    return clone(group);
  }

  updateMemberGroup({ teamId = null, groupId, name, devices, accounts, actorId = null } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._actor(team, actorId);
    this._requireLimitsManage(team, actor);
    const groups = Array.isArray(team.memberGroups) ? team.memberGroups : [];
    const index = groups.findIndex((g) => g.id === groupId);
    if (index === -1) throw new TeamError('Группа не найдена', 'TEAM_GROUP_NOT_FOUND');
    const current = groups[index];
    const clean = this._cleanGroupPayload(team, {
      name: name === undefined || name === null ? current.name : name,
      devices: devices === undefined ? current.devices : devices,
      accounts: accounts === undefined ? current.accounts : accounts,
    });
    const next = { id: current.id, ...clean };
    const copy = [...groups];
    copy[index] = next;
    team.memberGroups = copy;
    this._writeTeam(team);
    return clone(next);
  }

  deleteMemberGroup({ teamId = null, groupId, actorId = null } = {}) {
    const team = this._requireTeam(teamId);
    const actor = this._actor(team, actorId);
    this._requireLimitsManage(team, actor);
    if (!/^grp_[0-9a-f]{8,32}$/.test(String(groupId || ''))) {
      throw new TeamError('Встроенную группу удалить нельзя', 'TEAM_GROUP_BUILTIN');
    }
    const groups = Array.isArray(team.memberGroups) ? team.memberGroups : [];
    const rest = groups.filter((g) => g.id !== groupId);
    if (rest.length === groups.length) throw new TeamError('Группа не найдена', 'TEAM_GROUP_NOT_FOUND');
    team.memberGroups = rest;
    this._writeTeam(team);
    return { id: groupId, removed: true };
  }

  /** Группы, в которые входит устройство (и его аккаунт), для лимитов. */
  memberGroupIdsForDevice(teamId, deviceId, accountId = null) {
    const team = this._readTeam(teamId);
    if (!team) return [];
    const member = (team.members || []).find((m) => m.deviceId === deviceId && !m.revokedAt);
    if (!member) return [];
    const out = [];
    if (member.role === 'main') out.push('main');
    if (member.role === 'member') out.push('members');
    for (const group of team.memberGroups || []) {
      if (group.devices.includes(deviceId) || (accountId && group.accounts.includes(accountId))) out.push(group.id);
    }
    return out;
  }

  _publicGroup(team, device, accountDir, activeId) {
    const local = team.members.find((m) => m.deviceId === device.deviceId) || null;
    const localPerms = this._effectiveIn(team, device.deviceId);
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
        account: accountDir[m.deviceId] || null,
        fingerprint: fingerprint(m.publicKey),
        fingerprintShort: shortFingerprint(fingerprint(m.publicKey)),
        certPinShort: m.pin ? shortFingerprint(m.pin) : null,
        hasPin: Boolean(m.pin),
      };
    });
    const localMember = members.find((m) => m.isLocal) || null;
    const kind = team.label === 'связка' ? 'link' : 'team';
    return {
      schemaVersion: TEAM_SCHEMA_VERSION,
      id: team.id,
      kind,
      label: team.label,
      name: team.name,
      ownerDeviceId: team.ownerDeviceId,
      remoteDeviceId: team.remoteDeviceId || null,
      createdAt: team.createdAt,
      permissions: [...PERMISSIONS],
      settings,
      members,
      memberGroups: this._publicMemberGroups(team, accountDir),
      active: team.id === activeId,
      localRole: localMember ? localMember.role : null,
      localRoleLabel: localMember ? localMember.roleLabel : null,
      isOwner,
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
        canManageGroups: isOwner || localPerms.includes('limits.manage'),
        canManageLimits: isOwner || localPerms.includes('limits.manage') || localPerms.includes('keys.manage'),
        canVote: this.isVoteEligible(device.deviceId, team, settings),
      },
    };
  }

  /** Полный снимок для локального UI/моста (без приватных ключей и pin целиком). */
  publicTeam(teamId = null) {
    const device = this.publicDevice();
    const state = this._getState();
    const activeId = state.activeId || null;
    const accountDir = this.accountDirectory();
    const group = this._resolveRecord(state, teamId);
    const emptyCaps = {
      canManageTeam: false,
      canManageDevices: false,
      canManagePermissions: false,
      canViewKeys: false,
      canEditKeys: false,
      canManageKeys: false,
      canSync: false,
      canManageVoteSettings: false,
      canManageGroups: false,
      canManageLimits: false,
      canVote: false,
    };
    const teams = state.teams.map((t) => this._publicGroup(t, device, accountDir, activeId));
    const link = state.link ? this._publicGroup(state.link, device, accountDir, activeId) : null;
    const teamsForDevice = teams.filter((t) => t.members.some((m) => m.isLocal && !m.revoked));
    if (!group) {
      return {
        schemaVersion: TEAM_STATE_SCHEMA_VERSION,
        device: { ...device, role: null, roleLabel: null, permissions: [], effectivePermissions: [], isOwner: false },
        team: null,
        teams: [],
        link: null,
        activeId: null,
        activeKind: null,
        groups: [],
        capabilities: { isOwner: false, ...emptyCaps },
      };
    }
    const active = this._publicGroup(group, device, accountDir, activeId);
    const localPerms = this._effectiveIn(group, device.deviceId);
    const isOwner = active.isOwner;
    return {
      schemaVersion: TEAM_STATE_SCHEMA_VERSION,
      device: {
        ...device,
        role: active.localRole,
        roleLabel: active.localRoleLabel,
        permissions: localPerms,
        effectivePermissions: localPerms,
        isOwner,
      },
      team: active,
      teams: teamsForDevice,
      link,
      activeId,
      activeKind: activeId ? (state.link && state.link.id === activeId ? 'link' : 'team') : (group.id === activeId ? active.kind : null),
      groups: [...(link ? [link] : []), ...teamsForDevice],
      capabilities: { isOwner, ...active.capabilities },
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
