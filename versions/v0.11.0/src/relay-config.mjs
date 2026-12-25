import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';
import { RELAY_MIN_KEY_LENGTH, RELAY_WARNING, isValidRelayChannel } from './relay.mjs';

/**
 * Настройки интернет-режима (relay) устройства: $BYOKDOCK_HOME/relay.json (0600).
 * Ключ relay не возвращается в API/UI (только hasKey). По умолчанию режим
 * выключен; изменения применяются после перезапуска `byokdock serve`.
 */

export const RELAY_CONFIG_SCHEMA_VERSION = 1;

export class RelayConfigError extends Error {
  constructor(message, code = 'RELAY_CONFIG_ERROR') {
    super(message);
    this.name = 'RelayConfigError';
    this.code = code;
  }
}

export function relayConfigPath(home) {
  return path.join(home, 'relay.json');
}

export function defaultRelayConfig() {
  return {
    schemaVersion: RELAY_CONFIG_SCHEMA_VERSION,
    enabled: false,
    relayUrl: null,
    channelId: null,
    relayKey: null,
    updatedAt: null,
  };
}

export function validateRelayUrl(raw) {
  if (typeof raw !== 'string') throw new RelayConfigError('URL relay должен быть строкой', 'RELAY_BAD_URL');
  const value = raw.trim();
  if (!value || value.length > 500) throw new RelayConfigError('URL relay: до 500 символов', 'RELAY_BAD_URL');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new RelayConfigError('URL relay: некорректный адрес (ws:// или wss://)', 'RELAY_BAD_URL');
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new RelayConfigError('URL relay: допустимы только ws:// и wss://', 'RELAY_BAD_URL');
  }
  if (!parsed.hostname) throw new RelayConfigError('URL relay: не указан хост', 'RELAY_BAD_URL');
  if (parsed.username || parsed.password) throw new RelayConfigError('URL relay не должен содержать логин/пароль', 'RELAY_BAD_URL');
  return value;
}

function validateRelayKey(raw) {
  if (typeof raw !== 'string') throw new RelayConfigError('Ключ relay должен быть строкой', 'RELAY_BAD_KEY');
  const value = raw.trim();
  if (value.length < RELAY_MIN_KEY_LENGTH || value.length > 512) {
    throw new RelayConfigError(`Ключ relay: от ${RELAY_MIN_KEY_LENGTH} до 512 символов`, 'RELAY_BAD_KEY');
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new RelayConfigError('Ключ relay содержит недопустимый символ', 'RELAY_BAD_KEY');
  return value;
}

function normalizeLoaded(parsed) {
  const base = defaultRelayConfig();
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== RELAY_CONFIG_SCHEMA_VERSION) {
    throw new RelayConfigError('Файл relay.json повреждён или неизвестная версия', 'RELAY_CONFIG_INVALID');
  }
  return {
    ...base,
    enabled: parsed.enabled === true,
    relayUrl: typeof parsed.relayUrl === 'string' && parsed.relayUrl ? parsed.relayUrl : null,
    channelId: typeof parsed.channelId === 'string' && parsed.channelId ? parsed.channelId : null,
    relayKey: typeof parsed.relayKey === 'string' && parsed.relayKey ? parsed.relayKey : null,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
  };
}

export function loadRelayConfig(home) {
  const file = relayConfigPath(home);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return defaultRelayConfig();
    throw new RelayConfigError('Не удалось прочитать relay.json', 'RELAY_CONFIG_IO');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RelayConfigError('Файл relay.json повреждён: некорректный JSON', 'RELAY_CONFIG_INVALID');
  }
  return normalizeLoaded(parsed);
}

export function saveRelayConfig(home, patch = {}, { now = () => Date.now() } = {}) {
  const current = (() => {
    try {
      return loadRelayConfig(home);
    } catch {
      return defaultRelayConfig();
    }
  })();
  const next = { ...current, schemaVersion: RELAY_CONFIG_SCHEMA_VERSION };
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw new RelayConfigError('enabled должен быть true или false', 'RELAY_BAD_SETTINGS');
    next.enabled = patch.enabled;
  }
  if (patch.relayUrl !== undefined) {
    next.relayUrl = patch.relayUrl === null || patch.relayUrl === '' ? null : validateRelayUrl(patch.relayUrl);
  }
  if (patch.channelId !== undefined) {
    if (patch.channelId === null || patch.channelId === '') {
      next.channelId = null;
    } else if (!isValidRelayChannel(patch.channelId)) {
      throw new RelayConfigError('Канал relay: 3–64 символа [A-Za-z0-9_-]', 'RELAY_BAD_CHANNEL');
    } else {
      next.channelId = patch.channelId;
    }
  }
  if (patch.relayKey !== undefined) {
    next.relayKey = patch.relayKey === null || patch.relayKey === '' ? null : validateRelayKey(patch.relayKey);
  }
  if (next.enabled) {
    if (!next.relayUrl) throw new RelayConfigError('Для интернет-режима укажите URL relay', 'RELAY_BAD_SETTINGS');
    if (!next.channelId) throw new RelayConfigError('Для интернет-режима укажите канал relay', 'RELAY_BAD_SETTINGS');
    if (!next.relayKey) throw new RelayConfigError('Для интернет-режима укажите ключ relay', 'RELAY_BAD_SETTINGS');
  }
  next.updatedAt = new Date(typeof now === 'function' ? now() : Date.now()).toISOString();
  writeFileAtomic(relayConfigPath(home), `${JSON.stringify(next, null, 2)}\n`, 0o600);
  return next;
}

/** Публичное представление без ключа relay. */
export function publicRelayConfig(config) {
  const value = config || defaultRelayConfig();
  return {
    enabled: value.enabled === true,
    relayUrl: value.relayUrl || null,
    channelId: value.channelId || null,
    hasKey: typeof value.relayKey === 'string' && value.relayKey.length >= RELAY_MIN_KEY_LENGTH,
    updatedAt: value.updatedAt || null,
    ready: Boolean(value.enabled && value.relayUrl && value.channelId && value.relayKey),
    warning: RELAY_WARNING,
    note: 'Изменения применяются после перезапуска сервера (byokdock serve).',
  };
}

/** Прочитать или создать файл ключа relay (0600); ключ не печатается. */
export function ensureRelayKeyFile(file, { now = () => Date.now() } = {}) {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= RELAY_MIN_KEY_LENGTH) return { key: existing, created: false };
    throw new RelayConfigError('Файл ключа relay повреждён: слишком короткий ключ', 'RELAY_BAD_KEY');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const key = crypto.randomBytes(32).toString('hex');
  writeFileAtomic(file, `${key}\n`, 0o600);
  return { key, created: true, createdAt: new Date(typeof now === 'function' ? now() : Date.now()).toISOString() };
}

export function readRelayKeyFile(file) {
  const key = fs.readFileSync(file, 'utf8').trim();
  return validateRelayKey(key);
}
