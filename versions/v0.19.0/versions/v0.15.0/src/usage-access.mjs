import fs from 'node:fs';
import path from 'node:path';
import { HUB_KEY_ID } from './usage-ledger.mjs';

/**
 * Контекст и права для аналитики/лимитов (v0.10 → v0.13).
 *
 * Читает team.json / device.json / team-keys.json / personal-keys.json /
 * accounts.json напрямую (без создания device.json и без расшифровки vault).
 * Секреты и хеши ключей сюда не попадают — только id, подписи, роли и права.
 */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function accountDirectoryFromFile(home) {
  const dir = {};
  try {
    const parsed = readJson(path.join(home, 'accounts.json'));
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
    // ignore
  }
  return dir;
}

export function readUsageContext(home) {
  const context = {
    team: null,
    teams: [],
    link: null,
    localDevice: null,
    keys: [],
    personalKeys: [],
    accountDirectory: {},
  };
  if (typeof home !== 'string' || !home) return context;
  try {
    const teamRaw = readJson(path.join(home, 'team.json'));
    if (teamRaw && teamRaw.schemaVersion === 2) {
      // v0.12: коллекция команд + одна связка; аналитика/лимиты идут по активной.
      const records = [
        ...(Array.isArray(teamRaw.teams) ? teamRaw.teams : []),
        ...(teamRaw.link && typeof teamRaw.link === 'object' ? [teamRaw.link] : []),
      ].filter((r) => r && typeof r === 'object' && Array.isArray(r.members));
      context.teams = records;
      context.link = teamRaw.link && typeof teamRaw.link === 'object' ? teamRaw.link : null;
      const active = records.find((r) => r.id === teamRaw.activeId) || records[0] || null;
      if (active) context.team = active;
    } else if (teamRaw && teamRaw.team && typeof teamRaw.team === 'object' && Array.isArray(teamRaw.team.members)) {
      context.team = teamRaw.team;
      context.teams = [teamRaw.team];
    }
  } catch {
    // ignore
  }
  try {
    const deviceRaw = readJson(path.join(home, 'device.json'));
    if (deviceRaw && typeof deviceRaw.deviceId === 'string' && typeof deviceRaw.name === 'string') {
      context.localDevice = { deviceId: deviceRaw.deviceId, name: deviceRaw.name };
    }
  } catch {
    // ignore
  }
  try {
    const keysRaw = readJson(path.join(home, 'team-keys.json'));
    if (keysRaw && (keysRaw.schemaVersion === 1 || keysRaw.schemaVersion === 2)
      && keysRaw.keys && typeof keysRaw.keys === 'object' && !Array.isArray(keysRaw.keys)) {
      const legacyTeamId = keysRaw.schemaVersion === 1
        ? (context.team && context.team.id) || (context.teams[0] && context.teams[0].id) || null
        : null;
      for (const [id, raw] of Object.entries(keysRaw.keys)) {
        if (!raw || typeof raw !== 'object' || raw.id !== id) continue;
        if (typeof raw.type !== 'string' || typeof raw.label !== 'string') continue;
        context.keys.push({
          keyId: raw.id,
          type: raw.type,
          teamId: typeof raw.teamId === 'string' ? raw.teamId : legacyTeamId,
          label: raw.label,
          deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : null,
          createdBy: typeof raw.createdBy === 'string' ? raw.createdBy : null,
          revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
        });
      }
    }
  } catch {
    // ignore
  }
  try {
    const personalRaw = readJson(path.join(home, 'personal-keys.json'));
    if (personalRaw && personalRaw.schemaVersion === 1
      && personalRaw.keys && typeof personalRaw.keys === 'object' && !Array.isArray(personalRaw.keys)) {
      for (const [id, raw] of Object.entries(personalRaw.keys)) {
        if (!raw || typeof raw !== 'object' || raw.id !== id) continue;
        if (raw.type !== 'personal-outside' || typeof raw.label !== 'string') continue;
        context.personalKeys.push({
          keyId: raw.id,
          type: 'personal-outside',
          teamId: null,
          label: raw.label,
          deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : null,
          createdBy: typeof raw.createdBy === 'string' ? raw.createdBy : null,
          revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
        });
      }
    }
  } catch {
    // ignore
  }
  context.accountDirectory = accountDirectoryFromFile(home);
  return context;
}

export function findTeamRecord(ctx, teamId) {
  if (!ctx || !teamId) return null;
  const list = [
    ...(Array.isArray(ctx.teams) ? ctx.teams : []),
    ...(ctx.link ? [ctx.link] : []),
    ...(ctx.team ? [ctx.team] : []),
  ];
  return list.find((record) => record && record.id === teamId) || null;
}

/**
 * Права на аналитику:
 *   view   — владелец, основное устройство, keys.view, keys.manage, limits.manage;
 *   manage — владелец, limits.manage (группы/лимиты) или keys.manage (совместимость v0.10).
 * Без команды (одиночное использование) доступ есть у любого принятого ключа.
 * Для личного ключа действует устройство-владелец ключа; для командного —
 * устройство, создавшее ключ; для ключа хаба и личного вне команды — это устройство.
 */
export function resolveUsageAccess({ home, auth = {}, manage = false } = {}) {
  const ctx = readUsageContext(home);
  const local = ctx.localDevice;
  if (!ctx.team) {
    return {
      allowed: true,
      reason: null,
      role: null,
      teamId: null,
      teamName: null,
      localDevice: local,
      context: ctx,
      canManageGroups: true,
    };
  }
  const team = ctx.team;
  let actorId = null;
  if (auth.keyType === 'hub' || auth.keyType === 'personal-outside') actorId = local ? local.deviceId : null;
  else if (auth.keyType === 'personal') actorId = auth.deviceId || null;
  else if (auth.keyType === 'team') {
    const record = ctx.keys.find((item) => item.keyId === auth.keyId);
    actorId = record ? record.createdBy : null;
  }
  const denied = (reason) => ({
    allowed: false,
    reason,
    role: null,
    teamId: team.id || null,
    teamName: team.name || null,
    localDevice: local,
    context: ctx,
    canManageGroups: false,
  });
  if (!actorId) return denied('unknown-device');
  const member = (team.members || []).find((item) => item.deviceId === actorId && !item.revokedAt);
  if (!member) return denied('not-a-member');
  const isOwner = member.role === 'owner' || team.ownerDeviceId === actorId;
  const isMain = member.role === 'main';
  const perms = Array.isArray(member.permissions) ? member.permissions : [];
  const canManageGroups = isOwner || perms.includes('limits.manage');
  const allowed = manage
    ? (isOwner || perms.includes('limits.manage') || perms.includes('keys.manage'))
    : (isOwner || isMain || perms.includes('keys.view') || perms.includes('keys.manage') || perms.includes('limits.manage'));
  return {
    allowed,
    reason: allowed ? null : 'forbidden',
    role: member.role || null,
    teamId: team.id || null,
    teamName: team.name || null,
    localDevice: local,
    context: ctx,
    canManageGroups,
  };
}

/** Кто выполняет запрос командным ключом: устройство и его локальный аккаунт. */
export function teamKeySubjectsForRequest({ home, auth = {}, headerDeviceId = null } = {}) {
  if (!auth || auth.keyType !== 'team') return [];
  const ctx = readUsageContext(home);
  const team = findTeamRecord(ctx, auth.teamId || (ctx.team && ctx.team.id)) || ctx.team;
  if (!team) return [];
  const localId = ctx.localDevice ? ctx.localDevice.deviceId : null;
  const activeIds = new Set((team.members || []).filter((m) => !m.revokedAt).map((m) => m.deviceId));
  let actorId = null;
  if (typeof headerDeviceId === 'string' && activeIds.has(headerDeviceId)) actorId = headerDeviceId;
  else if (localId && activeIds.has(localId)) actorId = localId;
  if (!actorId) return [];
  const member = team.members.find((m) => m.deviceId === actorId);
  const subjects = [{ kind: 'device', id: actorId }];
  const account = ctx.accountDirectory[actorId];
  if (account && account.accountId) subjects.push({ kind: 'account', id: account.accountId });
  if (member.role === 'main') subjects.push({ kind: 'group', id: 'main' });
  if (member.role === 'member') subjects.push({ kind: 'group', id: 'members' });
  for (const group of Array.isArray(team.memberGroups) ? team.memberGroups : []) {
    if (!group || typeof group !== 'object') continue;
    const devices = Array.isArray(group.devices) ? group.devices : [];
    const accounts = Array.isArray(group.accounts) ? group.accounts : [];
    if (devices.includes(actorId) || (account && account.accountId && accounts.includes(account.accountId))) {
      subjects.push({ kind: 'group', id: group.id });
    }
  }
  return subjects;
}

/**
 * Можно ли ставить лимит на этот ключ (v0.13.0).
 * hub — совместимость v0.10; team/personal в команде — можно;
 * personal-outside — нельзя; неизвестный key_… — оставляем как раньше (legacy).
 */
export function limitTargetInfo({ home, keyId } = {}) {
  if (keyId === HUB_KEY_ID) return { allowed: true, type: 'hub', teamId: null, label: 'Ключ хаба', reason: null };
  if (typeof keyId !== 'string' || !/^key_[0-9a-f]{8,32}$/.test(keyId)) {
    return { allowed: false, type: null, teamId: null, label: null, reason: 'Неверный keyId' };
  }
  const ctx = readUsageContext(home);
  const inTeam = ctx.keys.find((item) => item.keyId === keyId);
  if (inTeam) {
    return {
      allowed: true,
      type: inTeam.type,
      teamId: inTeam.teamId || null,
      label: inTeam.label,
      deviceId: inTeam.deviceId || null,
      reason: null,
    };
  }
  const outside = ctx.personalKeys.find((item) => item.keyId === keyId);
  if (outside) {
    return {
      allowed: false,
      type: 'personal-outside',
      teamId: null,
      label: outside.label,
      reason: 'На полностью личный BYOK-ключ вне команды лимит поставить нельзя',
    };
  }
  return { allowed: true, type: 'unknown', teamId: null, label: null, reason: null };
}

/** Запись командного/личного ключа в команде для проверки лимитов. */
export function teamKeyInfo({ home, keyId } = {}) {
  const ctx = readUsageContext(home);
  const record = ctx.keys.find((item) => item.keyId === keyId && !item.revokedAt);
  if (!record) return null;
  return { ...record };
}

/** Подписи ключей (id → label/type/deviceName) без секретов. */
export function buildKeyMeta({ home, records = [] } = {}) {
  const ctx = readUsageContext(home);
  const meta = {};
  const deviceNames = new Map();
  if (ctx.localDevice) deviceNames.set(ctx.localDevice.deviceId, ctx.localDevice.name);
  for (const team of [...(ctx.teams || []), ...(ctx.team ? [ctx.team] : [])]) {
    for (const member of team.members || []) {
      if (member && typeof member.deviceId === 'string' && typeof member.name === 'string') {
        deviceNames.set(member.deviceId, member.name);
      }
    }
  }
  meta[HUB_KEY_ID] = {
    label: 'Ключ хаба',
    type: 'hub',
    deviceId: ctx.localDevice ? ctx.localDevice.deviceId : null,
    deviceName: ctx.localDevice ? ctx.localDevice.name : null,
    revoked: false,
    teamId: ctx.team ? ctx.team.id : null,
  };
  for (const record of ctx.keys) {
    meta[record.keyId] = {
      label: record.label,
      type: record.type,
      teamId: record.teamId || null,
      deviceId: record.deviceId || null,
      deviceName: record.deviceId ? (deviceNames.get(record.deviceId) || null) : null,
      revoked: Boolean(record.revokedAt),
    };
  }
  for (const record of ctx.personalKeys) {
    meta[record.keyId] = {
      label: record.label,
      type: 'personal-outside',
      teamId: null,
      deviceId: record.deviceId || null,
      deviceName: record.deviceId
        ? (deviceNames.get(record.deviceId) || (ctx.localDevice && ctx.localDevice.deviceId === record.deviceId ? ctx.localDevice.name : null))
        : null,
      revoked: Boolean(record.revokedAt),
    };
  }
  for (const record of records) {
    if (!record || !record.keyId || meta[record.keyId]) continue;
    meta[record.keyId] = {
      label: record.keyLabel || (record.keyId === HUB_KEY_ID ? 'Ключ хаба' : record.keyId),
      type: record.keyType || 'unknown',
      teamId: record.teamId || null,
      deviceId: record.deviceId || null,
      deviceName: record.deviceName || null,
      revoked: false,
    };
  }
  return meta;
}

/** Список ключей для выбора лимита: хаб + активные BYOK-ключи + встреченные в ledger. */
export function availableKeys({ home, ledgerRecords = [], limitsStore = null } = {}) {
  const meta = buildKeyMeta({ home, records: ledgerRecords });
  const withLimit = limitsStore ? limitsStore.getAll() : {};
  const out = [];
  for (const [keyId, info] of Object.entries(meta)) {
    const limitAllowed = keyId === HUB_KEY_ID || info.type === 'team' || info.type === 'personal' || info.type === 'unknown';
    out.push({
      keyId,
      label: info.label,
      type: info.type,
      teamId: info.teamId || null,
      deviceId: info.deviceId,
      deviceName: info.deviceName,
      revoked: Boolean(info.revoked),
      hasLimit: Boolean(withLimit[keyId]),
      limitAllowed,
    });
  }
  out.sort((a, b) => {
    if (a.keyId === HUB_KEY_ID) return -1;
    if (b.keyId === HUB_KEY_ID) return 1;
    return `${a.label}`.localeCompare(`${b.label}`);
  });
  return out;
}
