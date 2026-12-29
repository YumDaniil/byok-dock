import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureHome, vaultPath, writeFileAtomic } from './config.mjs';
import { VaultError, decryptVault, emptyVaultData } from './vault.mjs';

/**
 * Автоматический мастер-ключ хранилища (v0.23.0, формат vault v2).
 *
 * Пароль пользователю больше не нужен: 32-байтовый мастер-ключ лежит в
 * ОС-хранилище (Keychain macOS, keyring Linux, DPAPI/Electron safeStorage на
 * Windows), а vault.enc остаётся зашифрованным AES-256-GCM. Здесь только
 * крипто- и файловый слой плюс адаптеры командной строки; платформенную
 * интеграцию (Swift/Windows/сервер) подключает вызывающий код через адаптер
 * { get(): string|null, set(value): void, delete?(): void }.
 *
 * Формат v2 (конверт): { version: 2, cipher: 'aes-256-gcm', nonce, tag, ciphertext }.
 * nonce — 12 байт, tag — 16 байт, base64 стандартный с паддингом. AAD —
 * 'byokdock:vault:v2' (привязан к версии; пароль/scrypt внутри не используются).
 *
 * Мастер-ключ и расшифрованные данные никогда не пишутся в логи и не попадают
 * в тексты ошибок: адаптер отдаёт ключ только через get(), а ошибки содержат
 * лишь операцию и код возврата утилиты.
 *
 * Старый vault.enc (v1, пароль + scrypt) мигрирует в openAutoVault: сначала
 * расшифровка паролем (неверный пароль ничего не меняет), затем резервная
 * копия vault.enc.pre-v2-<время> (0600), ключ в ОС-хранилище и атомарная
 * замена vault.enc на v2. После миграции пароль не нужен.
 */

export const AUTO_VAULT_FORMAT_VERSION = 2;
export const AUTO_VAULT_CIPHER = 'aes-256-gcm';
/** AAD для AES-256-GCM: привязан к версии формата и назначению файла. */
export const AUTO_VAULT_AAD = 'byokdock:vault:v2';

const MASTER_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ENVELOPE_FIELDS = ['version', 'cipher', 'nonce', 'tag', 'ciphertext'];
const ENVELOPE_FIELD_SET = new Set(ENVELOPE_FIELDS);
const AAD_BUFFER = Buffer.from(AUTO_VAULT_AAD, 'utf8');
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const COMMAND_TIMEOUT_MS = 15_000;
const MAX_KEYCHAIN_VALUE_LENGTH = 4096;
const SECRET_TOOL_LABEL = 'BYOK Dock vault master key';
const SECRET_TOOL_UNAVAILABLE_RE =
  /cannot autolaunch dbus|d-bus|org\.freedesktop\.secret|secret service|no session bus/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function invalid(detail) {
  return new VaultError(`Файл хранилища повреждён: ${detail}`, 'VAULT_INVALID');
}

/* -------------------------------------------------------------------------- */
/* Мастер-ключ                                                                 */
/* -------------------------------------------------------------------------- */

/** Сгенерировать мастер-ключ: base64url-строка из 32 случайных байт. */
export function generateVaultMasterKey() {
  return crypto.randomBytes(MASTER_KEY_BYTES).toString('base64url');
}

/**
 * Проверить мастер-ключ и вернуть его копию в виде Buffer(32).
 * Принимает base64url-строку (43 символа, паддинг '=' допускается) или
 * Buffer/Uint8Array ровно из 32 байт. Значение никогда не попадает в ошибку.
 */
export function validateVaultMasterKey(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buf = Buffer.from(value);
    if (buf.length !== MASTER_KEY_BYTES) {
      throw new VaultError('Мастер-ключ хранилища должен быть длиной 32 байта', 'VAULT_KEY_INVALID');
    }
    return buf;
  }
  if (typeof value !== 'string') {
    throw new VaultError('Мастер-ключ хранилища: ожидалась строка base64url или 32 байта', 'VAULT_KEY_INVALID');
  }
  let encoded = value;
  if (encoded.length === 44 && encoded.endsWith('=')) encoded = encoded.slice(0, 43);
  if (encoded.length !== 43 || !BASE64URL_RE.test(encoded)) {
    throw new VaultError('Мастер-ключ хранилища должен быть строкой base64url из 32 байт', 'VAULT_KEY_INVALID');
  }
  const buf = Buffer.from(encoded, 'base64url');
  if (buf.length !== MASTER_KEY_BYTES || buf.toString('base64url') !== encoded) {
    throw new VaultError('Мастер-ключ хранилища должен быть строкой base64url из 32 байт', 'VAULT_KEY_INVALID');
  }
  return buf;
}

/* -------------------------------------------------------------------------- */
/* Конверт v2 и AES-256-GCM                                                    */
/* -------------------------------------------------------------------------- */

function decodeStrictBase64(value, expectedLength, field) {
  if (typeof value !== 'string') throw invalid(`нет поля ${field}`);
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    throw invalid(`некорректное поле ${field}`);
  }
  const buf = Buffer.from(value, 'base64');
  // Канонический base64: перекодирование даёт ту же строку (без лишних битов/паддинга).
  if (buf.length === 0 || buf.toString('base64') !== value) throw invalid(`некорректное поле ${field}`);
  if (expectedLength !== undefined && buf.length !== expectedLength) {
    throw invalid(`неверная длина ${field}`);
  }
  return buf;
}

/**
 * Строгая проверка конверта v2. Возвращает нормализованную копию только с
 * известными полями (порядок фиксирован) либо бросает VaultError.
 */
export function validateAutoVaultEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw invalid('ожидался объект');
  }
  if (!Object.prototype.hasOwnProperty.call(envelope, 'version')) throw invalid('нет поля version');
  if (envelope.version !== AUTO_VAULT_FORMAT_VERSION) {
    throw new VaultError('Неподдерживаемая версия хранилища', 'VAULT_UNSUPPORTED_VERSION');
  }
  for (const key of Object.keys(envelope)) {
    if (!ENVELOPE_FIELD_SET.has(key)) throw invalid('неожиданные поля');
  }
  if (envelope.cipher !== AUTO_VAULT_CIPHER) {
    throw invalid(envelope.cipher === undefined ? 'нет поля cipher' : 'неизвестный шифр');
  }
  const nonce = decodeStrictBase64(envelope.nonce, NONCE_BYTES, 'nonce');
  const tag = decodeStrictBase64(envelope.tag, TAG_BYTES, 'tag');
  const ciphertext = decodeStrictBase64(envelope.ciphertext, undefined, 'ciphertext');
  return {
    version: AUTO_VAULT_FORMAT_VERSION,
    cipher: AUTO_VAULT_CIPHER,
    nonce: nonce.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function resolveNonce(value) {
  if (value === undefined || value === null) return crypto.randomBytes(NONCE_BYTES);
  if (typeof value === 'string') {
    if (value.length === 16 && BASE64_RE.test(value)) {
      const decoded = Buffer.from(value, 'base64');
      if (decoded.length === NONCE_BYTES && decoded.toString('base64') === value) return decoded;
    }
    throw new VaultError('Nonce должен быть 12 байт', 'VAULT_INVALID');
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const nonce = Buffer.from(value);
    if (nonce.length === NONCE_BYTES) return nonce;
  }
  throw new VaultError('Nonce должен быть 12 байт', 'VAULT_INVALID');
}

/**
 * Зашифровать JSON-данные мастер-ключом: AES-256-GCM, случайный nonce 12 байт,
 * AAD 'byokdock:vault:v2'. options.nonce (12 байт) — только для тестов/векторов.
 */
export function encryptVaultWithKey(data, masterKey, options = {}) {
  const key = validateVaultMasterKey(masterKey);
  const nonce = resolveNonce(options ? options.nonce : undefined);
  let plaintext;
  try {
    const json = JSON.stringify(data);
    if (typeof json !== 'string') throw new TypeError('данные не сериализуются в JSON');
    plaintext = Buffer.from(json, 'utf8');
  } catch {
    throw new VaultError('Не удалось сериализовать данные хранилища', 'VAULT_INVALID');
  }
  const cipher = crypto.createCipheriv(AUTO_VAULT_CIPHER, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(AAD_BUFFER);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: AUTO_VAULT_FORMAT_VERSION,
    cipher: AUTO_VAULT_CIPHER,
    nonce: nonce.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

/**
 * Расшифровать конверт v2. Неверный ключ, подмена или повреждение — VaultError
 * с кодом VAULT_DECRYPT_FAILED / VAULT_INVALID без раскрытия данных и ключа.
 */
export function decryptVaultWithKey(envelope, masterKey) {
  const key = validateVaultMasterKey(masterKey);
  const valid = validateAutoVaultEnvelope(envelope);
  const nonce = Buffer.from(valid.nonce, 'base64');
  const tag = Buffer.from(valid.tag, 'base64');
  const ciphertext = Buffer.from(valid.ciphertext, 'base64');
  let plaintext;
  try {
    const decipher = crypto.createDecipheriv(AUTO_VAULT_CIPHER, key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(AAD_BUFFER);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new VaultError(
      'Не удалось расшифровать хранилище: неверный мастер-ключ или файл повреждён',
      'VAULT_DECRYPT_FAILED',
    );
  }
  try {
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw invalid('расшифрованные данные не являются JSON');
  }
}

/** Сериализовать проверенный конверт v2 в текст файла (стабильный порядок полей). */
export function serializeAutoVault(envelope) {
  return `${JSON.stringify(validateAutoVaultEnvelope(envelope), null, 2)}\n`;
}

/** Разобрать текст vault.enc v2 со строгой проверкой структуры и base64. */
export function parseAutoVault(text) {
  let raw;
  if (typeof text === 'string') raw = text;
  else if (Buffer.isBuffer(text) || text instanceof Uint8Array) raw = Buffer.from(text).toString('utf8');
  else throw invalid('некорректный JSON');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid('некорректный JSON');
  }
  return validateAutoVaultEnvelope(parsed);
}

/* -------------------------------------------------------------------------- */
/* Файл vault.enc                                                              */
/* -------------------------------------------------------------------------- */

function readVaultBytes(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new VaultError('Не удалось прочитать файл хранилища', 'VAULT_READ_FAILED');
  }
}

/** Зашифровать данные мастер-ключом и атомарно записать vault.enc с правами 0600. */
export function writeAutoVaultFile(file, data, masterKey) {
  const envelope = encryptVaultWithKey(data, masterKey);
  const text = serializeAutoVault(envelope);
  try {
    writeFileAtomic(file, text, 0o600);
  } catch {
    throw new VaultError('Не удалось записать файл хранилища', 'VAULT_WRITE_FAILED');
  }
  return envelope;
}

/** Прочитать и расшифровать vault.enc v2. При ошибке файл не меняется. */
export function readAutoVaultFile(file, masterKey) {
  const raw = readVaultBytes(file);
  if (raw === null) throw new VaultError('Хранилище не найдено', 'VAULT_NOT_FOUND');
  const envelope = parseAutoVault(raw.toString('utf8'));
  return decryptVaultWithKey(envelope, masterKey);
}

/* -------------------------------------------------------------------------- */
/* Адаптер ОС-хранилища                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Ошибка адаптера связки ключей. Наследует VaultError, чтобы вызывающий код
 * мог ловить ошибки хранилища одним типом; name остаётся KeychainAdapterError.
 * Тексты ошибок никогда не содержат значение ключа и командную строку.
 */
export class KeychainAdapterError extends VaultError {
  constructor(message, code = 'KEYCHAIN_ERROR') {
    super(message, code);
    this.name = 'KeychainAdapterError';
  }
}

function requireAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object' || typeof adapter.get !== 'function' || typeof adapter.set !== 'function') {
    throw new KeychainAdapterError(
      'Адаптер связки ключей не передан или не поддерживает get/set (для Windows нужен адаптер Electron safeStorage)',
      'KEYCHAIN_ADAPTER_INVALID',
    );
  }
  return adapter;
}

function readStoredKey(adapter) {
  let value;
  try {
    value = adapter.get();
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw new KeychainAdapterError('Не удалось прочитать мастер-ключ из связки ключей', 'KEYCHAIN_READ_FAILED');
  }
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new KeychainAdapterError('Адаптер связки ключей вернул некорректное значение', 'KEYCHAIN_READ_FAILED');
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function storeKey(adapter, value) {
  try {
    adapter.set(value);
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw new KeychainAdapterError('Не удалось сохранить мастер-ключ в связке ключей', 'KEYCHAIN_WRITE_FAILED');
  }
}

/**
 * Обёртка над execFileSync для адаптера: без shell, аргументы — массивом.
 * Ошибки runner'а наружу не пробрасываются как есть (см. runCommand).
 */
export function defaultExecFileSync(file, args, options) {
  return execFileSync(file, args, options);
}

function toText(value) {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
}

function runCommand(runner, file, args, options) {
  try {
    const stdout = runner(file, args, options);
    // runner может вернуть строку/Buffer (как execFileSync с encoding), null
    // «не найдено» или объект вида spawnSync ({ stdout }).
    const text = stdout && typeof stdout === 'object' && !Buffer.isBuffer(stdout) && !(stdout instanceof Uint8Array)
      ? toText(stdout.stdout)
      : toText(stdout);
    return { ok: true, status: 0, stdout: text, stderr: '', code: null };
  } catch (err) {
    // err.message не сохраняем: execFileSync вставляет туда командную строку,
    // а для macOS set в ней есть значение ключа (-w <key>).
    return {
      ok: false,
      status: Number.isInteger(err?.status) ? err.status : null,
      stdout: toText(err?.stdout),
      stderr: toText(err?.stderr),
      code: typeof err?.code === 'string' ? err.code : null,
    };
  }
}

function commandOptions(extra = {}) {
  return {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: COMMAND_TIMEOUT_MS,
    ...extra,
  };
}

function failureSuffix(result) {
  const details = [];
  if (result.code !== null) details.push(result.code);
  if (result.status !== null) details.push(`код ${result.status}`);
  return details.length > 0 ? ` (${details.join(', ')})` : '';
}

function securityToolError(label, code, result) {
  if (result.code === 'ENOENT') {
    return new KeychainAdapterError('Утилита security не найдена', 'KEYCHAIN_UNAVAILABLE');
  }
  if (result.code === 'ETIMEDOUT') {
    return new KeychainAdapterError('Связка ключей не отвечает: превышено время ожидания', 'KEYCHAIN_TIMEOUT');
  }
  return new KeychainAdapterError(`${label}${failureSuffix(result)}`, code);
}

function secretToolError(label, code, result) {
  if (result.code === 'ENOENT') {
    return new KeychainAdapterError('Утилита secret-tool не найдена (нужен пакет libsecret)', 'KEYCHAIN_UNAVAILABLE');
  }
  if (result.code === 'ETIMEDOUT') {
    return new KeychainAdapterError('Связка ключей не отвечает: превышено время ожидания', 'KEYCHAIN_TIMEOUT');
  }
  if (SECRET_TOOL_UNAVAILABLE_RE.test(result.stderr)) {
    return new KeychainAdapterError('Связка ключей Linux (secret-tool) недоступна', 'KEYCHAIN_UNAVAILABLE');
  }
  return new KeychainAdapterError(`${label}${failureSuffix(result)}`, code);
}

function assertKeychainValue(value) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_KEYCHAIN_VALUE_LENGTH
    || /[\u0000\r\n]/.test(value)
  ) {
    throw new KeychainAdapterError('Недопустимое значение для связки ключей', 'KEYCHAIN_BAD_VALUE');
  }
}

function assertOptionString(value, name) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 255 || CONTROL_CHARS_RE.test(value)) {
    throw new KeychainAdapterError(`Некорректный параметр адаптера связки ключей: ${name}`, 'KEYCHAIN_INVALID_ARGUMENT');
  }
  return value;
}

function securityNotFound(result) {
  return result.status === 44 || (result.status === 1 && /could not be found/i.test(result.stderr));
}

function secretToolNotFound(result) {
  if (result.status !== 1 || result.stdout.trim() !== '') return false;
  const stderr = result.stderr.trim();
  return stderr === '' || /no such secret/i.test(stderr);
}

function createMacKeychainAdapter({ service, account, runner }) {
  const tool = 'security';
  return {
    get() {
      const args = ['find-generic-password', '-s', service, '-a', account, '-w'];
      const result = runCommand(runner, tool, args, commandOptions());
      if (result.ok) {
        const value = result.stdout.trim();
        return value.length > 0 ? value : null;
      }
      if (securityNotFound(result)) return null;
      throw securityToolError('Не удалось прочитать мастер-ключ из связки ключей macOS', 'KEYCHAIN_READ_FAILED', result);
    },
    set(value) {
      assertKeychainValue(value);
      const args = ['add-generic-password', '-U', '-s', service, '-a', account, '-w', value];
      const result = runCommand(runner, tool, args, commandOptions());
      if (!result.ok) {
        throw securityToolError('Не удалось сохранить мастер-ключ в связке ключей macOS', 'KEYCHAIN_WRITE_FAILED', result);
      }
    },
    delete() {
      const args = ['delete-generic-password', '-s', service, '-a', account];
      const result = runCommand(runner, tool, args, commandOptions());
      if (result.ok || securityNotFound(result)) return;
      throw securityToolError('Не удалось удалить мастер-ключ из связки ключей macOS', 'KEYCHAIN_DELETE_FAILED', result);
    },
  };
}

function createLinuxKeychainAdapter({ service, account, runner }) {
  const tool = 'secret-tool';
  const attrs = ['service', service, 'account', account];
  return {
    get() {
      const result = runCommand(runner, tool, ['lookup', ...attrs], commandOptions());
      if (result.ok) {
        const value = result.stdout.trim();
        return value.length > 0 ? value : null;
      }
      if (secretToolNotFound(result)) return null;
      throw secretToolError('Не удалось прочитать мастер-ключ из связки ключей', 'KEYCHAIN_READ_FAILED', result);
    },
    set(value) {
      assertKeychainValue(value);
      // Значение передаётся через stdin (input), а не аргументом командной строки.
      const options = commandOptions({ input: value, stdio: ['pipe', 'pipe', 'pipe'] });
      const args = ['store', `--label=${SECRET_TOOL_LABEL}`, ...attrs];
      const result = runCommand(runner, tool, args, options);
      if (!result.ok) {
        throw secretToolError('Не удалось сохранить мастер-ключ в связке ключей', 'KEYCHAIN_WRITE_FAILED', result);
      }
    },
    delete() {
      const result = runCommand(runner, tool, ['clear', ...attrs], commandOptions());
      if (result.ok || secretToolNotFound(result)) return;
      throw secretToolError('Не удалось удалить мастер-ключ из связки ключей', 'KEYCHAIN_DELETE_FAILED', result);
    },
  };
}

/**
 * Адаптер ОС-хранилища через системные утилиты.
 *
 * - macOS (`darwin`): `security find-generic-password` / `add-generic-password -U` /
 *   `delete-generic-password`, сервис и аккаунт — опции service/account.
 *   Ограничение: `security add-generic-password` принимает значение только
 *   аргументом `-w` (оно на мгновение видно в списке процессов). Для продакшена
 *   предпочтителен нативный адаптер (Keychain из Swift/Electron).
 * - Linux: `secret-tool lookup/store/clear` с атрибутами
 *   `service <service> account <account>`; значение сохраняется через stdin.
 * - Windows (`win32`) и остальные платформы: возвращается null — DPAPI не
 *   эмулируется через PowerShell; нужен адаптер на Electron safeStorage.
 *
 * runner(file, args, options) подменяется в тестах; по умолчанию execFileSync.
 * Значение ключа никогда не логируется и не попадает в текст ошибок.
 */
export function commandKeychainAdapter({
  platform = process.platform,
  service = 'byokdock-vault',
  account = 'master-key',
  runner = defaultExecFileSync,
} = {}) {
  if (platform !== 'darwin' && platform !== 'linux') return null;
  assertOptionString(service, 'service');
  assertOptionString(account, 'account');
  if (typeof runner !== 'function') {
    throw new KeychainAdapterError('Некорректный параметр адаптера связки ключей: runner', 'KEYCHAIN_INVALID_ARGUMENT');
  }
  return platform === 'darwin'
    ? createMacKeychainAdapter({ service, account, runner })
    : createLinuxKeychainAdapter({ service, account, runner });
}

/* -------------------------------------------------------------------------- */
/* Открытие, миграция и сохранение                                             */
/* -------------------------------------------------------------------------- */

function backupStamp(now) {
  let value = now;
  if (typeof value === 'function') value = value();
  if (value instanceof Date) value = value.getTime();
  if (typeof value === 'string' && value.trim() !== '') value = Date.parse(value);
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
  // Время в UTC и без ':'/'.' — имя пригодно и на Windows.
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

function writeMigrationBackup({ home, vaultFile, raw, now }) {
  const base = path.join(home, `${path.basename(vaultFile)}.pre-v2-${backupStamp(now)}`);
  let backupFile = base;
  for (let attempt = 1; fs.existsSync(backupFile); attempt += 1) {
    backupFile = `${base}-${attempt}`;
  }
  try {
    writeFileAtomic(backupFile, raw, 0o600);
  } catch {
    throw new VaultError('Не удалось сохранить резервную копию хранилища', 'VAULT_BACKUP_FAILED');
  }
  return backupFile;
}

function createAutoVault({ home, adapter, vaultFile }) {
  const stored = readStoredKey(adapter);
  let masterKey;
  let masterKeyCreated = false;
  if (stored === null) {
    masterKey = validateVaultMasterKey(generateVaultMasterKey());
    masterKeyCreated = true;
    // Ключ сохраняется до записи файла: иначе v2-vault остался бы без ключа.
    storeKey(adapter, masterKey.toString('base64url'));
  } else {
    masterKey = validateVaultMasterKey(stored);
  }
  ensureHome(home);
  const data = emptyVaultData();
  writeAutoVaultFile(vaultFile, data, masterKey);
  return { data, migrated: false, masterKeyCreated, vaultFile };
}

function migrateLegacyVault({ home, adapter, vaultFile, raw, envelope, legacyPassword, now }) {
  if (typeof legacyPassword !== 'string' || legacyPassword.length === 0) {
    throw new VaultError(
      'Хранилище создано в старом формате (v1): для однократной миграции нужен пароль хранилища',
      'MIGRATION_PASSWORD_REQUIRED',
    );
  }
  // Сначала расшифровка: неверный пароль не меняет ни файл, ни связку ключей.
  const data = decryptVault(envelope, legacyPassword);

  const stored = readStoredKey(adapter);
  let masterKey;
  let masterKeyCreated = false;
  if (stored === null) {
    masterKey = validateVaultMasterKey(generateVaultMasterKey());
    masterKeyCreated = true;
  } else {
    // Ключ мог остаться в связке после прерванной миграции — переиспользуем его.
    masterKey = validateVaultMasterKey(stored);
  }

  // Резервная копия v1 (0600, точные байты) строго до замены vault.enc.
  writeMigrationBackup({ home, vaultFile, raw, now });
  // Ключ в связке — до записи v2, чтобы v2-vault не остался без ключа.
  if (masterKeyCreated) storeKey(adapter, masterKey.toString('base64url'));
  writeAutoVaultFile(vaultFile, data, masterKey);
  return { data, migrated: true, masterKeyCreated, vaultFile };
}

/**
 * Открыть хранилище без пароля (или создать/мигрировать).
 *
 * 1. vault.enc нет: ключ из adapter (или новый + adapter.set) и пустое
 *    хранилище — { data: emptyVaultData(), migrated: false, masterKeyCreated, vaultFile }.
 * 2. vault.enc v2: ключ из adapter (нет — ошибка KEY_MISSING), расшифровка.
 * 3. vault.enc v1: legacyPassword обязателен (иначе MIGRATION_PASSWORD_REQUIRED),
 *    расшифровка, резервная копия vault.enc.pre-v2-<timestamp> (0600), ключ из
 *    adapter (или новый + adapter.set), атомарная замена vault.enc на v2.
 *
 * Возвращает { data, migrated, masterKeyCreated, vaultFile }; мастер-ключ не
 * возвращается и не логируется. now (функция/Date/число/ISO-строка) — только
 * для имени резервной копии, по умолчанию текущее время.
 */
export function openAutoVault({ home, adapter, legacyPassword = null, now } = {}) {
  if (typeof home !== 'string' || home.trim() === '') {
    throw new VaultError('Не указан каталог хранилища', 'VAULT_INVALID');
  }
  const keychain = requireAdapter(adapter);
  const vaultFile = vaultPath(home);
  const raw = readVaultBytes(vaultFile);

  if (raw === null) {
    return createAutoVault({ home, adapter: keychain, vaultFile });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new VaultError('Файл хранилища повреждён: некорректный JSON', 'VAULT_INVALID');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VaultError('Файл хранилища повреждён: ожидался объект', 'VAULT_INVALID');
  }

  if (parsed.version === AUTO_VAULT_FORMAT_VERSION) {
    const envelope = validateAutoVaultEnvelope(parsed);
    const stored = readStoredKey(keychain);
    if (stored === null) {
      throw new KeychainAdapterError(
        'Мастер-ключ хранилища не найден в связке ключей; хранилище нельзя открыть без него',
        'KEY_MISSING',
      );
    }
    const masterKey = validateVaultMasterKey(stored);
    const data = decryptVaultWithKey(envelope, masterKey);
    return { data, migrated: false, masterKeyCreated: false, vaultFile };
  }

  if (parsed.version === 1) {
    return migrateLegacyVault({
      home,
      adapter: keychain,
      vaultFile,
      raw,
      envelope: parsed,
      legacyPassword,
      now,
    });
  }

  throw new VaultError('Неподдерживаемая версия хранилища', 'VAULT_UNSUPPORTED_VERSION');
}

/**
 * Перешифровать и атомарно записать хранилище ключом из adapter.
 * Ключа нет — ошибка KEY_MISSING (файл не меняется). Миграцию v1 выполняет
 * только openAutoVault. Возвращает { vaultFile, envelope } (без секретов).
 */
export function saveAutoVault({ home, data, adapter } = {}) {
  if (typeof home !== 'string' || home.trim() === '') {
    throw new VaultError('Не указан каталог хранилища', 'VAULT_INVALID');
  }
  const keychain = requireAdapter(adapter);
  const stored = readStoredKey(keychain);
  if (stored === null) {
    throw new KeychainAdapterError(
      'Мастер-ключ хранилища не найден в связке ключей; сохранить хранилище нельзя',
      'KEY_MISSING',
    );
  }
  const masterKey = validateVaultMasterKey(stored);
  ensureHome(home);
  const vaultFile = vaultPath(home);
  const envelope = writeAutoVaultFile(vaultFile, data, masterKey);
  return { vaultFile, envelope };
}
