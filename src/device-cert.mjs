import crypto from 'node:crypto';

/**
 * Самоподписанный сертификат устройства (P-256 / ECDSA-SHA256) без внешних
 * зависимостей и без openssl. Сертификат нужен только для TLS 1.3-сервера
 * агента; доверие строится не на цепочке, а на pin = SHA-256(SPKI) после
 * спаривания. Клиент проверяет pin, сервер аутентифицирует клиента отдельной
 * подписью Ed25519 поверх TLS.
 */

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function derInteger(value) {
  let buf = Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value);
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start += 1;
  buf = buf.subarray(start);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return tlv(0x02, buf);
}

function derOid(oid) {
  const parts = oid.split('.').map((p) => Number(p));
  const out = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    if (part < 0x80) {
      out.push(part);
    } else {
      const stack = [];
      let n = part;
      while (n > 0) {
        stack.unshift(n & 0x7f);
        n >>= 7;
      }
      for (let i = 0; i < stack.length - 1; i += 1) stack[i] |= 0x80;
      out.push(...stack);
    }
  }
  return tlv(0x06, Buffer.from(out));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const text =
    pad(date.getUTCFullYear() % 100) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return tlv(0x17, Buffer.from(text, 'ascii'));
}

function derUtf8(text) {
  return tlv(0x0c, Buffer.from(String(text), 'utf8'));
}

function derName(commonName) {
  // SEQUENCE { SET { SEQUENCE { OID 2.5.4.3 (CN), UTF8String } } }
  return tlv(0x30, tlv(0x31, tlv(0x30, Buffer.concat([derOid('2.5.4.3'), derUtf8(commonName)]))));
}

function derExtension(oid, critical, valueDer) {
  const parts = [derOid(oid)];
  if (critical) parts.push(tlv(0x01, Buffer.from([0xff])));
  parts.push(tlv(0x04, valueDer));
  return tlv(0x30, Buffer.concat(parts));
}

function derBitString(content) {
  return tlv(0x03, Buffer.concat([Buffer.from([0x00]), content]));
}

const ECDSA_WITH_SHA256 = Buffer.concat([
  tlv(0x30, Buffer.concat([derOid('1.2.840.10045.4.3.2')])),
]);

/** Посчитать SPKI SHA-256 (hex) для PEM-сертификата. */
export function certPinFromPem(certPem) {
  const cert = new crypto.X509Certificate(certPem);
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('hex');
}

export function certPinFromDer(certDer) {
  const cert = new crypto.X509Certificate(certDer);
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('hex');
}

/**
 * Сгенерировать ключ P-256 и самоподписанный сертификат.
 * Возвращает PEM ключа/сертификата и pin (SHA-256 SPKI).
 */
export function generateSelfSignedCert({ commonName = 'BYOK Dock Device', days = 3650 } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const sanName = 'BYOK Dock Device';
  const subjectAltName = tlv(
    0x30,
    Buffer.concat([
      tlv(0x82, Buffer.from('localhost', 'ascii')),
      tlv(0x87, Buffer.from([127, 0, 0, 1])),
      tlv(0x82, Buffer.from(sanName.replace(/[^A-Za-z0-9.-]/g, '') || 'byokdock', 'ascii')),
    ]),
  );
  const extensions = tlv(
    0x30,
    Buffer.concat([
      derExtension('2.5.29.19', true, tlv(0x30, Buffer.alloc(0))), // basicConstraints CA:FALSE
      derExtension('2.5.29.15', true, tlv(0x03, Buffer.from([0x07, 0x80]))), // keyUsage digitalSignature
      derExtension(
        '2.5.29.37',
        false,
        tlv(0x30, Buffer.concat([derOid('1.3.6.1.5.5.7.3.1'), derOid('1.3.6.1.5.5.7.3.2')])),
      ), // serverAuth, clientAuth
      derExtension('2.5.29.17', false, subjectAltName),
    ]),
  );

  const tbs = tlv(
    0x30,
    Buffer.concat([
      tlv(0xa0, derInteger(Buffer.from([2]))), // version v3
      derInteger(serial),
      ECDSA_WITH_SHA256,
      derName(commonName),
      tlv(0x30, Buffer.concat([derUtcTime(notBefore), derUtcTime(notAfter)])),
      derName(commonName),
      spki,
      tlv(0xa3, extensions),
    ]),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = tlv(0x30, Buffer.concat([tbs, ECDSA_WITH_SHA256, derBitString(signature)]));
  const certPem = `-----BEGIN CERTIFICATE-----\n${certDer
    .toString('base64')
    .match(/.{1,64}/g)
    .join('\n')}\n-----END CERTIFICATE-----\n`;

  // Самопроверка сразу при генерации: сертификат и ключ обязаны совпадать.
  const parsed = new crypto.X509Certificate(certPem);
  if (!parsed.checkPrivateKey(privateKey)) throw new Error('Сертификат устройства не совпал с ключом');
  const pin = crypto.createHash('sha256').update(spki).digest('hex');

  return { keyPem, certPem, pin, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

export function isPin(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}
