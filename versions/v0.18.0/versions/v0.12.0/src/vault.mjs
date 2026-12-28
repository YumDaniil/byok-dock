import crypto from 'node:crypto';
import fs from 'node:fs';
import { writeFileAtomic } from './config.mjs';

export const VAULT_FORMAT_VERSION = 1;
export const VAULT_PURPOSE = 'byokdock-provider-keys';
export const VAULT_CIPHER = 'aes-256-gcm';

/**
 * AAD привязан к версии и назначению файла: подмена версии/назначения или
 * перенос зашифрованного блока в другой контекст ломает проверку тега.
 */
const VAULT_AAD = Buffer.from('byokdock:vault:v1', 'utf8');

const KDF_DEFAULTS = Object.freeze({
  name: 'scrypt',
  N: 65536,
  r: 8,
  p: 1,
  keyLen: 32,
});

const MAXMEM = 256 * 1024 * 1024;
const MAX_SCRYPT_N = 262144;
const MIN_SCRYPT_N = 1024;

export class VaultError extends Error {
  constructor(message, code = 'VAULT_ERROR') {
    super(message);
    this.name = 'VaultError';
    this.code = code;
  }
}

function validateKdf(kdf) {
  if (!kdf || typeof kdf !== 'object' || kdf.name !== 'scrypt') {
    throw new VaultError('Файл хранилища повреждён: неизвестный алгоритм KDF', 'VAULT_INVALID');
  }
  const { N, r, p, keyLen } = kdf;
  const ints = [N, r, p, keyLen];
  if (!ints.every(Number.isInteger)) {
    throw new VaultError('Файл хранилища повреждён: некорректные параметры KDF', 'VAULT_INVALID');
  }
  if (N < MIN_SCRYPT_N || N > MAX_SCRYPT_N || (N & (N - 1)) !== 0) {
    throw new VaultError('Файл хранилища повреждён: некорректный параметр N', 'VAULT_INVALID');
  }
  if (r < 1 || r > 16 || p < 1 || p > 8) {
    throw new VaultError('Файл хранилища повреждён: некорректные параметры r/p', 'VAULT_INVALID');
  }
  if (keyLen !== 32) {
    throw new VaultError('Файл хранилища повреждён: некорректная длина ключа', 'VAULT_INVALID');
  }
  return { name: 'scrypt', N, r, p, keyLen };
}

function deriveKey(password, salt, kdf) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new VaultError('Парольная фраза не может быть пустой', 'VAULT_BAD_PASSWORD');
  }
  const params = validateKdf(kdf);
  const needed = 128 * params.N * params.r;
  return crypto.scryptSync(Buffer.from(password, 'utf8'), salt, params.keyLen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: Math.max(MAXMEM, needed * 2),
  });
}

function b64(buf) {
  return Buffer.from(buf).toString('base64');
}

function unb64(value, expectedLength, field) {
  if (typeof value !== 'string') {
    throw new VaultError(`Файл хранилища повреждён: нет поля ${field}`, 'VAULT_INVALID');
  }
  const buf = Buffer.from(value, 'base64');
  if (expectedLength !== undefined && buf.length !== expectedLength) {
    throw new VaultError(`Файл хранилища повреждён: неверная длина ${field}`, 'VAULT_INVALID');
  }
  return buf;
}

/**
 * Зашифровать произвольные JSON-данные парольной фразой.
 * Возвращает конверт, пригодный для записи в vault.enc (без открытого текста).
 */
export function encryptVault(data, password, options = {}) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new VaultError('Парольная фраза не может быть пустой', 'VAULT_BAD_PASSWORD');
  }
  const kdf = validateKdf({ ...KDF_DEFAULTS, ...(options.kdf || {}) });
  const salt = options.salt ? Buffer.from(options.salt) : crypto.randomBytes(16);
  const nonce = options.nonce ? Buffer.from(options.nonce) : crypto.randomBytes(12);
  if (salt.length !== 16) throw new VaultError('Соль должна быть 16 байт', 'VAULT_INVALID');
  if (nonce.length !== 12) throw new VaultError('Nonce должен быть 12 байт', 'VAULT_INVALID');

  const key = deriveKey(password, salt, kdf);
  let plaintext;
  try {
    plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  } catch {
    throw new VaultError('Не удалось сериализовать данные хранилища', 'VAULT_INVALID');
  }
  const cipher = crypto.createCipheriv(VAULT_CIPHER, key, nonce, { authTagLength: 16 });
  cipher.setAAD(VAULT_AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    version: VAULT_FORMAT_VERSION,
    purpose: VAULT_PURPOSE,
    cipher: VAULT_CIPHER,
    kdf,
    salt: b64(salt),
    nonce: b64(nonce),
    tag: b64(tag),
    ciphertext: b64(ciphertext),
  };
}

/**
 * Расшифровать конверт. При неверном пароле, подмене или повреждении —
 * VaultError без раскрытия данных и без изменения файла.
 */
export function decryptVault(envelope, password) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new VaultError('Файл хранилища повреждён: ожидался объект', 'VAULT_INVALID');
  }
  if (envelope.version !== VAULT_FORMAT_VERSION) {
    throw new VaultError('Неподдерживаемая версия хранилища', 'VAULT_UNSUPPORTED_VERSION');
  }
  if (envelope.purpose !== VAULT_PURPOSE) {
    throw new VaultError('Файл хранилища повреждён: неверное назначение', 'VAULT_INVALID');
  }
  if (envelope.cipher !== VAULT_CIPHER) {
    throw new VaultError('Файл хранилища повреждён: неизвестный шифр', 'VAULT_INVALID');
  }
  const kdf = validateKdf(envelope.kdf);
  const salt = unb64(envelope.salt, 16, 'salt');
  const nonce = unb64(envelope.nonce, 12, 'nonce');
  const tag = unb64(envelope.tag, 16, 'tag');
  const ciphertext = unb64(envelope.ciphertext, undefined, 'ciphertext');

  let key;
  try {
    key = deriveKey(password, salt, kdf);
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw new VaultError('Не удалось расшифровать хранилище', 'VAULT_DECRYPT_FAILED');
  }

  let plaintext;
  try {
    const decipher = crypto.createDecipheriv(VAULT_CIPHER, key, nonce, { authTagLength: 16 });
    decipher.setAAD(VAULT_AAD);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new VaultError(
      'Не удалось расшифровать хранилище: неверная парольная фраза или файл повреждён',
      'VAULT_DECRYPT_FAILED',
    );
  }

  try {
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new VaultError('Файл хранилища повреждён: расшифрованные данные не являются JSON', 'VAULT_INVALID');
  }
}

export function serializeVault(envelope) {
  return `${JSON.stringify(envelope, null, 2)}\n`;
}

/** Записать хранилище атомарно с правами 0600 (новый nonce каждый раз). */
export function writeVaultFile(file, data, password) {
  const envelope = encryptVault(data, password);
  writeFileAtomic(file, serializeVault(envelope), 0o600);
  return envelope;
}

/** Прочитать и расшифровать vault.enc. При ошибке файл не трогается. */
export function readVaultFile(file, password) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new VaultError('Хранилище не найдено. Сначала выполните: byokdock init', 'VAULT_NOT_FOUND');
    }
    throw new VaultError('Не удалось прочитать файл хранилища', 'VAULT_READ_FAILED');
  }
  let envelope;
  try {
    envelope = JSON.parse(raw);
  } catch {
    throw new VaultError('Файл хранилища повреждён: некорректный JSON', 'VAULT_INVALID');
  }
  return decryptVault(envelope, password);
}

/** Пустые данные хранилища (ключи провайдеров по alias). */
export function emptyVaultData() {
  return { version: VAULT_FORMAT_VERSION, keys: {} };
}

/** Проверить и вернуть объект ключей из расшифрованных данных. */
export function vaultKeys(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !data.keys || typeof data.keys !== 'object' || Array.isArray(data.keys)) {
    throw new VaultError('Файл хранилища повреждён: неожиданная структура данных', 'VAULT_INVALID');
  }
  return data.keys;
}
