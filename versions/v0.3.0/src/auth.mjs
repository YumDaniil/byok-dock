import crypto from 'node:crypto';

export const HUB_KEY_PREFIX = 'byokdock_';

/** Параметры scrypt для хеша ключа хаба (фиксируются в config.json). */
export const HUB_KEY_KDF = Object.freeze({
  name: 'scrypt',
  N: 16384,
  r: 8,
  p: 1,
  keyLen: 64,
});

const MAXMEM = 256 * 1024 * 1024;

function isValidKdf(kdf) {
  if (!kdf || typeof kdf !== 'object' || kdf.name !== 'scrypt') return false;
  const { N, r, p, keyLen } = kdf;
  return (
    Number.isInteger(N) &&
    N >= 1024 &&
    N <= 262144 &&
    (N & (N - 1)) === 0 &&
    Number.isInteger(r) &&
    r >= 1 &&
    r <= 16 &&
    Number.isInteger(p) &&
    p >= 1 &&
    p <= 8 &&
    Number.isInteger(keyLen) &&
    keyLen >= 32 &&
    keyLen <= 128
  );
}

/** Ключ хаба: byokdock_ + 32 случайных байта (base64url). */
export function generateHubKey() {
  return `${HUB_KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

/**
 * Запись для config.json: только хеш, соль и параметры KDF.
 * Открытый ключ хаба нигде не сохраняется.
 */
export function createHubKeyRecord(hubKey) {
  const salt = crypto.randomBytes(16);
  const kdf = { ...HUB_KEY_KDF };
  const hash = crypto.scryptSync(String(hubKey), salt, kdf.keyLen, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: MAXMEM,
  });
  return {
    keyHash: hash.toString('hex'),
    keySalt: salt.toString('hex'),
    keyKdf: kdf,
  };
}

/** Проверка ключа хаба по записи из config.json (сравнение через timingSafeEqual). */
export function verifyHubKey(hubKey, record) {
  if (typeof hubKey !== 'string' || !record || typeof record !== 'object') return false;
  if (typeof record.keyHash !== 'string' || typeof record.keySalt !== 'string') return false;
  try {
    if (!isValidKdf(record.keyKdf)) return false;
    const kdf = record.keyKdf;
    const salt = Buffer.from(record.keySalt, 'hex');
    const expected = Buffer.from(record.keyHash, 'hex');
    if (salt.length === 0 || expected.length === 0) return false;
    const actual = crypto.scryptSync(hubKey, salt, expected.length, {
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      maxmem: MAXMEM,
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Достать Bearer-токен из заголовка Authorization. */
export function extractBearer(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header.trim());
  return match ? match[1] : null;
}

/** Проверка заголовка Authorization по записи ключа хаба. */
export function isAuthorized(header, record) {
  const token = extractBearer(header);
  if (!token) return false;
  return verifyHubKey(token, record);
}

/** Заменить новый ключ хаба в конфиге (старый перестаёт работать). */
export function resetHubKey(config) {
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  config.keyHash = record.keyHash;
  config.keySalt = record.keySalt;
  config.keyKdf = record.keyKdf;
  return hubKey;
}
