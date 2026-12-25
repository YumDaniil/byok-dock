import crypto from 'node:crypto';

/**
 * Идентичность устройства BYOK Dock (v0.8.0).
 *
 * Ключи — Ed25519 в формате JWK (raw 32 байта, base64url). Приватный ключ
 * хранится только в device.json (0600) и никогда не возвращается в статусах,
 * логах и по сети. deviceId — производная от публичного ключа.
 */

const ED25519 = { kty: 'OKP', crv: 'Ed25519' };

function rawFromPublic(publicKey) {
  if (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(publicKey)) {
    throw new Error('Некорректный публичный ключ устройства');
  }
  const buf = Buffer.from(publicKey, 'base64url');
  if (buf.length !== 32) throw new Error('Публичный ключ устройства должен быть 32 байта');
  return buf;
}

/** Сгенерировать пару Ed25519 (base64url raw). */
export function generateDeviceKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' });
  const sec = privateKey.export({ format: 'jwk' });
  return { publicKey: pub.x, privateKey: sec.d };
}

export function publicKeyObject(publicKey) {
  rawFromPublic(publicKey);
  return crypto.createPublicKey({ key: { ...ED25519, x: publicKey }, format: 'jwk' });
}

export function privateKeyObject(publicKey, privateKey) {
  rawFromPublic(publicKey);
  if (typeof privateKey !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(privateKey)) {
    throw new Error('Некорректный приватный ключ устройства');
  }
  const buf = Buffer.from(privateKey, 'base64url');
  if (buf.length !== 32) throw new Error('Приватный ключ устройства должен быть 32 байта');
  return crypto.createPrivateKey({ key: { ...ED25519, x: publicKey, d: privateKey }, format: 'jwk' });
}

/** Подпись Ed25519; возвращает base64url. */
export function signData(publicKey, privateKey, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const signature = crypto.sign(null, payload, privateKeyObject(publicKey, privateKey));
  return signature.toString('base64url');
}

/** Проверка подписи Ed25519 (base64url). Ошибки формата → false. */
export function verifyData(publicKey, data, signature) {
  try {
    if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{80,96}$/.test(signature)) return false;
    const sig = Buffer.from(signature, 'base64url');
    if (sig.length !== 64) return false;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    return crypto.verify(null, payload, publicKeyObject(publicKey), sig);
  } catch {
    return false;
  }
}

/** SHA-256 публичного ключа (hex, 64 символа). */
export function fingerprint(publicKey) {
  return crypto.createHash('sha256').update(rawFromPublic(publicKey)).digest('hex');
}

/** Короткий отпечаток для UI: XXXX-XXXX-XXXX-XXXX. */
export function shortFingerprint(hex) {
  const value = String(hex || '').toLowerCase();
  if (!/^[0-9a-f]{16,}$/.test(value)) return String(hex || '');
  return value.slice(0, 16).toUpperCase().replace(/(.{4})(?=.)/g, '$1-');
}

export function deviceIdFromPublicKey(publicKey) {
  return `dev_${fingerprint(publicKey).slice(0, 16)}`;
}

/** Проверка формата deviceId (используется в discovery/pairing). */
export function isValidDeviceId(value) {
  return typeof value === 'string' && /^dev_[0-9a-f]{16}$/.test(value);
}

export function isPrivateKeyField(key) {
  return typeof key === 'string' && /private|secret|password|token/i.test(key);
}
