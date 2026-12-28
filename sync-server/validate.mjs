import crypto from 'node:crypto';

/** Общие проверки облачного сервера BYOK Dock (v0.18.0). */

export const NICK_MIN = 3;
export const NICK_MAX = 32;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 256;
export const RECOVERY_CODE_COUNT = 10;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CHALLENGE_TTL_MS = 2 * 60 * 1000;
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MS = 60 * 1000;

const RESERVED_NICKS = new Set([
  'admin', 'administrator', 'root', 'support', 'help', 'byokdock', 'byok-dock',
  'system', 'moderator', 'mod', 'owner', 'official', 'security', 'api', 'www',
  'mail', 'work', 'login', 'register', 'account', 'accounts', 'null', 'undefined',
]);

const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 });
const ED25519 = { kty: 'OKP', crv: 'Ed25519' };

export class CloudError extends Error {
  constructor(message, code = 'CLOUD_ERROR', status = 400) {
    super(message);
    this.name = 'CloudError';
    this.code = code;
    this.status = status;
  }
}

function scryptHash(secret, salt) {
  return crypto.scryptSync(String(secret), salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem,
  });
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = scryptHash(password, salt);
  return {
    algo: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen,
    salt: salt.toString('hex'), hash: hash.toString('hex'),
  };
}

export function verifyPassword(password, record) {
  try {
    if (!record || record.algo !== 'scrypt' || typeof record.salt !== 'string' || typeof record.hash !== 'string') return false;
    const salt = Buffer.from(record.salt, 'hex');
    const expected = Buffer.from(record.hash, 'hex');
    if (salt.length < 8 || expected.length !== SCRYPT.keylen) return false;
    const actual = scryptHash(password, salt);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Ник: только буквы/цифры/._-, без @ и без почтоподобных шаблонов. */
export function validateNick(raw) {
  if (typeof raw !== 'string') {
    throw new CloudError('Ник: от 3 до 32 символов (буквы, цифры, . _ -)', 'NICK_INVALID');
  }
  const nick = raw.trim();
  if (nick.length < NICK_MIN || nick.length > NICK_MAX) {
    throw new CloudError(`Ник: от ${NICK_MIN} до ${NICK_MAX} символов`, 'NICK_INVALID');
  }
  if (/[\u0000-\u001f\u007f\s]/.test(nick)) {
    throw new CloudError('Ник не может содержать пробелы и управляющие символы', 'NICK_INVALID');
  }
  // Главный запрет: @ и любые почтоподобные ники.
  if (nick.includes('@')) {
    throw new CloudError('Ник не может быть похож на почту: символ @ запрещён', 'NICK_EMAIL_LIKE');
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nick) || /\S+@\S+\.\S+/.test(nick)) {
    throw new CloudError('Ник не может быть похож на почту', 'NICK_EMAIL_LIKE');
  }
  if (!/^[\p{L}\p{N}_.-]+$/u.test(nick)) {
    throw new CloudError('Ник: только буквы, цифры, точка, дефис и подчёркивание', 'NICK_INVALID');
  }
  if (/^[._-]|[._-]$/.test(nick) || /[._-]{2,}/.test(nick)) {
    throw new CloudError('Ник не может начинаться/заканчиваться на . _ - или содержать их подряд', 'NICK_INVALID');
  }
  const norm = nick.toLowerCase();
  if (RESERVED_NICKS.has(norm)) {
    throw new CloudError('Этот ник зарезервирован', 'NICK_RESERVED');
  }
  return { nick, norm };
}

export function validatePassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw new CloudError(`Пароль: от ${PASSWORD_MIN} до ${PASSWORD_MAX} символов`, 'PASSWORD_INVALID');
  }
  if (password.includes('\u0000')) throw new CloudError('Пароль содержит недопустимый символ', 'PASSWORD_INVALID');
  return password;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const codes = [];
  for (let i = 0; i < count; i += 1) {
    const groups = [];
    for (let g = 0; g < 3; g += 1) {
      let part = '';
      for (let j = 0; j < 4; j += 1) part += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      groups.push(part);
    }
    codes.push(groups.join('-'));
  }
  return codes;
}

export function normalizeRecoveryCode(code) {
  return String(code || '').trim().toUpperCase().replace(/\s+/g, '');
}

export function hashRecoveryCode(code) {
  return crypto.createHash('sha256').update(normalizeRecoveryCode(code), 'utf8').digest('hex');
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

export function newId(prefix, bytes = 8) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

export function newSessionToken() {
  return `byokcloud_${crypto.randomBytes(32).toString('hex')}`;
}

export function publicKeyObject(publicKey) {
  if (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(publicKey)) {
    throw new CloudError('Некорректный публичный ключ устройства', 'DEVICE_KEY_INVALID');
  }
  const raw = Buffer.from(publicKey, 'base64url');
  if (raw.length !== 32) throw new CloudError('Публичный ключ устройства должен быть 32 байта', 'DEVICE_KEY_INVALID');
  return crypto.createPublicKey({ key: { ...ED25519, x: publicKey }, format: 'jwk' });
}

export function verifySignature(publicKey, data, signature) {
  try {
    if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{80,96}$/.test(signature)) return false;
    const sig = Buffer.from(signature, 'base64url');
    if (sig.length !== 64) return false;
    return crypto.verify(null, Buffer.from(String(data), 'utf8'), publicKeyObject(publicKey), sig);
  } catch {
    return false;
  }
}

export function deviceIdFromPublicKey(publicKey) {
  publicKeyObject(publicKey);
  const raw = Buffer.from(publicKey, 'base64url');
  return `dev_${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)}`;
}

export function isValidDeviceId(value) {
  return typeof value === 'string' && /^dev_[0-9a-f]{16}$/.test(value);
}

export function cleanDeviceName(raw) {
  if (raw === undefined || raw === null || raw === '') return 'Устройство';
  if (typeof raw !== 'string') throw new CloudError('Имя устройства: до 48 символов', 'DEVICE_NAME_INVALID');
  const name = raw.trim();
  if (!name || name.length > 48 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new CloudError('Имя устройства: до 48 печатных символов', 'DEVICE_NAME_INVALID');
  }
  return name;
}

export function cleanPlatform(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const value = raw.trim().slice(0, 32);
  return /^[A-Za-z0-9_.-]+$/.test(value) ? value : 'unknown';
}
