import fs from 'node:fs';
import path from 'node:path';
import { HUB_KEY_ID } from './usage-ledger.mjs';

/**
 * Контекст и права для аналитики/лимитов (v0.10.0).
 *
 * Читает team.json / device.json / team-keys.json напрямую (без создания
 * device.json и без расшифровки vault). Секреты и хеши ключей сюда не
 * попадают — только id, подписи, роли и права.
 */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function readUsageContext(home) {
  const context = { team: null, localDevice: null, keys: [] };
  if (typeof home !== 'string' || !home) return context;
  try {
    const teamRaw = readJson(path.join(home, 'team.json'));
    if (teamRaw && teamRaw.schemaVersion === 2) {
      // v0.12: коллекция команд + одна связка; аналитика/лимиты идут по активной.
      const records = [
        ...(Array.isArray(teamRaw.teams) ? teamRaw.teams : []),
        ...(teamRaw.link && typeof teamRaw.link === 'object' ? [teamRaw.link] : []),
      ].filter((r) => r && typeof r === 'object' && Array.isArray(r.members));
      const active = records.find((r) => r.id === teamRaw.activeId) || records[0] || null;
      if (active) context.team = active;
    } else if (teamRaw && teamRaw.team && typeof teamRaw.team === 'object' && Array.isArray(teamRaw.team.members)) {
      context.team = teamRaw.team;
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
    if (keysRaw && keysRaw.schemaVersion === 1 && keysRaw.keys && typeof keysRaw.keys === 'object' && !Array.isArray(keysRaw.keys)) {
      for (const [id, raw] of Object.entries(keysRaw.keys)) {
        if (!raw || typeof raw !== 'object' || raw.id !== id) continue;
        if (typeof raw.type !== 'string' || typeof raw.label !== 'string') continue;
        context.keys.push({
          keyId: raw.id,
          type: raw.type,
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
  return context;
}

/**
 * Права на аналитику:
 *   view   — владелец, основное устройство, keys.view, keys.manage;
 *   manage — владелец, основное устройство, keys.manage.
 * Без команды (одиночное использование) доступ есть у любого принятого ключа.
 * Для личного ключа действует устройство-владелец ключа; для командного —
 * устройство, создавшее ключ; для ключа хаба — это устройство.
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
    };
  }
  const team = ctx.team;
  let actorId = null;
  if (auth.keyType === 'hub') actorId = local ? local.deviceId : null;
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
  });
  if (!actorId) return denied('unknown-device');
  const member = (team.members || []).find((item) => item.deviceId === actorId && !item.revokedAt);
  if (!member) return denied('not-a-member');
  const isOwner = member.role === 'owner' || team.ownerDeviceId === actorId;
  const isMain = member.role === 'main';
  const perms = Array.isArray(member.permissions) ? member.permissions : [];
  const allowed = isOwner || isMain
    || (manage ? perms.includes('keys.manage') : (perms.includes('keys.view') || perms.includes('keys.manage')));
  return {
    allowed,
    reason: allowed ? null : 'forbidden',
    role: member.role || null,
    teamId: team.id || null,
    teamName: team.name || null,
    localDevice: local,
    context: ctx,
  };
}

/** Подписи ключей (id → label/type/deviceName) без секретов. */
export function buildKeyMeta({ home, records = [] } = {}) {
  const ctx = readUsageContext(home);
  const meta = {};
  const deviceNames = new Map();
  if (ctx.localDevice) deviceNames.set(ctx.localDevice.deviceId, ctx.localDevice.name);
  if (ctx.team) {
    for (const member of ctx.team.members || []) {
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
  };
  for (const record of ctx.keys) {
    meta[record.keyId] = {
      label: record.label,
      type: record.type,
      deviceId: record.deviceId || null,
      deviceName: record.deviceId ? (deviceNames.get(record.deviceId) || null) : null,
      revoked: Boolean(record.revokedAt),
    };
  }
  for (const record of records) {
    if (!record || !record.keyId || meta[record.keyId]) continue;
    meta[record.keyId] = {
      label: record.keyLabel || (record.keyId === HUB_KEY_ID ? 'Ключ хаба' : record.keyId),
      type: record.keyType || 'unknown',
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
    out.push({
      keyId,
      label: info.label,
      type: info.type,
      deviceId: info.deviceId,
      deviceName: info.deviceName,
      revoked: Boolean(info.revoked),
      hasLimit: Boolean(withLimit[keyId]),
    });
  }
  out.sort((a, b) => {
    if (a.keyId === HUB_KEY_ID) return -1;
    if (b.keyId === HUB_KEY_ID) return 1;
    return `${a.label}`.localeCompare(`${b.label}`);
  });
  return out;
}
