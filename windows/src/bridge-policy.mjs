/**
 * Чистые правила безопасности моста Windows-оболочки.
 * Повторяют ограничения macOS-моста: только /api/* и /health, только
 * известные команды устройств, без путей и shell-строк из веб-UI.
 */

export class BridgeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BridgeError';
  }
}

export const MAX_PATH_LENGTH = 2048;
export const MAX_BODY_BYTES = 2_000_000;
export const MAX_PASSWORD_LENGTH = 4096;
export const ALLOWED_METHODS = ['GET', 'POST', 'DELETE'];
export const ALLOWED_KINDS = ['local', 'remote'];

export function validateApiPath(raw) {
  if (typeof raw !== 'string' || !raw) return 'Пустой путь API.';
  if (raw.length > MAX_PATH_LENGTH) return 'Слишком длинный путь API.';
  if (!raw.startsWith('/')) return 'Путь API должен начинаться с /.';
  const lowered = raw.toLowerCase();
  if (raw.includes('://') || raw.includes('\\') || raw.includes('..') || raw.includes('\x00')
    || raw.includes('#') || lowered.includes('%2e') || lowered.includes('%2f')
    || lowered.includes('%5c') || lowered.includes('%00')) {
    return 'Недопустимый путь API.';
  }
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x20) return 'Путь API содержит недопустимые символы.';
  }
  const pathPart = raw.split('?')[0] || raw;
  if (pathPart === '/health') return null;
  if (!pathPart.startsWith('/api/')) return 'Мост разрешает только /api/* и /health.';
  if (pathPart.includes('//')) return 'Недопустимый путь API.';
  return null;
}

export function normalizedMethod(raw) {
  if (raw === undefined || raw === null) return 'GET';
  if (typeof raw !== 'string') throw new BridgeError('Метод запроса должен быть строкой.');
  const method = raw.toUpperCase();
  if (!ALLOWED_METHODS.includes(method)) throw new BridgeError('Метод не поддерживается мостом.');
  return method;
}

export function parseSettingsPatch(payload) {
  const patch = {};
  if (payload.port !== undefined && payload.port !== null) {
    if (!Number.isInteger(payload.port) || payload.port < 1 || payload.port > 65535) {
      throw new BridgeError('Порт должен быть целым числом от 1 до 65535.');
    }
    patch.port = payload.port;
  }
  if (payload.lan !== undefined && payload.lan !== null) {
    if (typeof payload.lan !== 'boolean') throw new BridgeError('Параметр lan должен быть true или false.');
    patch.lan = payload.lan;
  }
  if (payload.remoteSavePassword !== undefined && payload.remoteSavePassword !== null) {
    if (typeof payload.remoteSavePassword !== 'boolean') throw new BridgeError('Параметр remoteSavePassword должен быть true или false.');
    patch.remoteSavePassword = payload.remoteSavePassword;
  }
  if (payload.theme !== undefined && payload.theme !== null) {
    if (typeof payload.theme !== 'string' || !['light', 'dark', 'system'].includes(payload.theme)) {
      throw new BridgeError('Тема должна быть light, dark или system.');
    }
    patch.theme = payload.theme;
  }
  if (payload.accent !== undefined && payload.accent !== null) {
    if (typeof payload.accent !== 'string' || !['neutral', 'amber', 'blue', 'mint', 'violet'].includes(payload.accent)) {
      throw new BridgeError('Неизвестный акцент.');
    }
    patch.accent = payload.accent;
  }
  if (payload.remoteProfile !== undefined && payload.remoteProfile !== null) {
    if (typeof payload.remoteProfile !== 'object' || Array.isArray(payload.remoteProfile)) {
      throw new BridgeError('Профиль SSH должен быть объектом.');
    }
    const p = payload.remoteProfile;
    const profile = {};
    if (p.mode !== undefined && p.mode !== null) {
      if (p.mode !== 'sshConfigAlias' && p.mode !== 'manual') throw new BridgeError('Режим SSH должен быть sshConfigAlias или manual.');
      profile.mode = p.mode;
    }
    for (const key of ['alias', 'host', 'user', 'identityFile', 'command']) {
      if (p[key] !== undefined && p[key] !== null) {
        if (typeof p[key] !== 'string' || p[key].length > 500 || p[key].includes('\x00')) {
          throw new BridgeError(`Поле ${key} должно быть строкой.`);
        }
        profile[key] = p[key];
      }
    }
    for (const key of ['port', 'remotePort', 'localPort']) {
      if (p[key] !== undefined && p[key] !== null) {
        if (!Number.isInteger(p[key]) || p[key] < 0 || p[key] > 65535) {
          throw new BridgeError(`Поле ${key}: ожидается целое число.`);
        }
        profile[key] = p[key];
      }
    }
    patch.remoteProfile = profile;
  }
  return patch;
}

export const DEVICE_ALLOWED_COMMANDS = Object.freeze([
  'device.status',
  'device.name.set',
  'device.control.set',
  'device.control.code',
  'device.discover',
  'device.pair',
  'device.pair.confirm',
  'device.pair.reject',
  'team.create',
  'team.activate',
  'team.rename',
  'team.role.set',
  'team.permission.set',
  'team.owner.transfer',
  'team.group.create',
  'team.group.update',
  'team.group.delete',
  'device.revoke',
  'remote.status',
  'remote.start',
  'remote.stop',
  'remote.restart',
  'remote.open',
  'keys.create',
  'keys.personal.set',
  'keys.personal.revoke',
  'keys.reveal',
  'keys.list',
  'keys.receive',
  'keys.settings.set',
  'keys.outside.create',
  'keys.outside.set',
  'keys.outside.reveal',
  'keys.outside.list',
  'keys.outside.revoke',
  'vote.start',
  'vote.cast',
  'vote.settings.set',
  'sync.now',
  'sync.resolve',
]);

const DEVICE_COMMANDS = new Set(DEVICE_ALLOWED_COMMANDS);

export const VALID_PERMISSIONS = Object.freeze([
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

export function deviceTimeout(command) {
  if (command === 'device.pair') return 180_000;
  if (['remote.start', 'remote.stop', 'remote.restart'].includes(command)) return 75_000;
  if (command === 'sync.now') return 120_000;
  if (command === 'keys.receive') return 60_000;
  if (command === 'device.discover') return 20_000;
  if (['remote.open', 'remote.status'].includes(command)) return 20_000;
  return 25_000;
}

function cleanScalar(value, key) {
  if (typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    if (value.length > 4096 || value.includes('\x00')) throw new BridgeError(`Поле ${key} содержит недопустимые символы.`);
    return value;
  }
  throw new BridgeError(`Поле ${key} имеет недопустимый тип.`);
}

const KEY_ID_PATTERN = /^key_[0-9a-f]{8,32}$/;
const TEAM_ID_PATTERN = /^team_[0-9a-f]{8,32}$/;

const KEY_MANAGEMENT_COMMAND_FIELDS = Object.freeze({
  'keys.list': ['teamId'],
  'keys.outside.list': ['includeRevoked'],
  'keys.outside.revoke': ['keyId', 'reason'],
  'keys.personal.revoke': ['keyId', 'teamId'],
});

function parseKeyManagementPayload(command, payload) {
  const allowedFields = KEY_MANAGEMENT_COMMAND_FIELDS[command];
  for (const key of Object.keys(payload)) {
    if (key === 'command') continue;
    if (!allowedFields.includes(key)) {
      throw new BridgeError(`Лишнее поле запроса устройств: ${key.slice(0, 32)}.`);
    }
  }
  const params = {};
  if (command === 'keys.list') {
    if (payload.teamId !== undefined && payload.teamId !== null) {
      if (typeof payload.teamId !== 'string' || !TEAM_ID_PATTERN.test(payload.teamId)) {
        throw new BridgeError('Некорректный идентификатор команды.');
      }
      params.teamId = payload.teamId;
    }
    return { command, params };
  }
  if (command === 'keys.outside.list') {
    if (payload.includeRevoked !== undefined && payload.includeRevoked !== null) {
      if (typeof payload.includeRevoked !== 'boolean') {
        throw new BridgeError('Поле includeRevoked должно быть true или false.');
      }
      params.includeRevoked = payload.includeRevoked;
    }
    return { command, params };
  }
  if (typeof payload.keyId !== 'string' || !KEY_ID_PATTERN.test(payload.keyId)) {
    throw new BridgeError('Некорректный идентификатор BYOK-ключа.');
  }
  params.keyId = payload.keyId;
  if (command === 'keys.outside.revoke') {
    if (payload.reason !== undefined && payload.reason !== null) {
      if (typeof payload.reason !== 'string' || !payload.reason.trim() || payload.reason.length > 128) {
        throw new BridgeError('Поле reason должно быть строкой.');
      }
      params.reason = payload.reason.trim();
    }
    return { command, params };
  }
  if (payload.teamId !== undefined && payload.teamId !== null) {
    if (typeof payload.teamId !== 'string' || !TEAM_ID_PATTERN.test(payload.teamId)) {
      throw new BridgeError('Некорректный идентификатор команды.');
    }
    params.teamId = payload.teamId;
  }
  return { command, params };
}

/** Проверка команды устройств: allowlist и только простые значения (без вложенных объектов). */
export function parseDevicePayload(payload) {
  const command = payload && payload.command;
  if (typeof command !== 'string' || !DEVICE_COMMANDS.has(command)) {
    throw new BridgeError('Неизвестная команда устройств.');
  }
  if (KEY_MANAGEMENT_COMMAND_FIELDS[command]) {
    return parseKeyManagementPayload(command, payload);
  }
  const params = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'command') continue;
    if (key.length > 64) throw new BridgeError(`Лишнее поле запроса устройств: ${key.slice(0, 32)}.`);
    if (Array.isArray(value)) {
      if (value.length > 500) throw new BridgeError(`Слишком много элементов в поле ${key}.`);
      params[key] = value.map((item) => {
        if (typeof item !== 'string' || item.length > 500 || item.includes('\x00')) {
          throw new BridgeError(`Поле ${key} должно содержать строки.`);
        }
        return item.trim();
      });
    } else if (value !== undefined && value !== null) {
      params[key] = cleanScalar(value, key);
    }
  }
  if (command === 'device.pair') {
    const code = String(params.code || '');
    if (!/^[0-9]{6}$/.test(code)) throw new BridgeError('Код спаривания должен состоять из 6 цифр.');
    if (typeof params.host !== 'string' || !params.host.trim()) throw new BridgeError('Не указан адрес устройства.');
    if (!Number.isInteger(params.port) || params.port < 1 || params.port > 65535) throw new BridgeError('Порт устройства: 1–65535.');
  }
  if (command === 'team.permission.set' && params.permission !== undefined && !VALID_PERMISSIONS.includes(params.permission)) {
    throw new BridgeError('Неизвестное право.');
  }
  if (command === 'keys.create' && params.type !== undefined && !['team', 'personal'].includes(params.type)) {
    throw new BridgeError('Тип ключа: team или personal.');
  }
  if ((command === 'keys.personal.set' || command === 'keys.outside.set') && params.value !== undefined) {
    if (!/^byokdock_[A-Za-z0-9_-]{24,128}$/.test(String(params.value))) {
      throw new BridgeError('BYOK-ключ должен начинаться с byokdock_ и быть не короче 24 символов.');
    }
  }
  return { command, params };
}

export const AUTO_INTEGRATION_IDS = Object.freeze([
  'hermes', 'opencode', 'aider', 'goose', 'crush', 'qwen',
  'continue', 'cline', 'roo', 'kilo', 'librechat',
]);

export const EXPERIMENTAL_INTEGRATION_IDS = Object.freeze(['goose', 'cline', 'roo', 'kilo']);

export function parseIntegrationRequest(payload) {
  const id = payload && payload.id;
  if (typeof id !== 'string' || !AUTO_INTEGRATION_IDS.includes(id)) {
    throw new BridgeError('Неизвестная интеграция.');
  }
  if (id === 'hermes') throw new BridgeError('Hermes Agent настраивается через синхронизацию Hermes.');
  if (typeof payload.alias !== 'string' || !payload.alias) throw new BridgeError('Не указан alias провайдера.');
  if (typeof payload.model !== 'string' || !payload.model) throw new BridgeError('Не указана модель.');
  if (typeof payload.apiKey !== 'string' || !payload.apiKey) throw new BridgeError('Не указан byok-ключ.');
  let port = 8787;
  if (payload.port !== undefined && payload.port !== null) {
    if (!Number.isInteger(payload.port) || payload.port < 1 || payload.port > 65535) {
      throw new BridgeError('Порт должен быть целым числом от 1 до 65535.');
    }
    port = payload.port;
  }
  return { id, alias: payload.alias, model: payload.model, apiKey: payload.apiKey, port };
}
