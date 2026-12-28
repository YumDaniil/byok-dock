import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { certPinFromDer } from './device-cert.mjs';
import { signData, verifyData } from './device-identity.mjs';

/**
 * Защищённый канал между спаренными устройствами (v0.8.0).
 *
 * Транспорт: TLS 1.3 (Node tls) с самоподписанным сертификатом устройства.
 * После спаривания основное устройство pin-ит SHA-256(SPKI) сертификата;
 * подмена сертификата → CHANNEL_PIN_MISMATCH. Клиент аутентифицируется
 * подписью Ed25519 поверх TLS (nonce сервера + nonce клиента), сервер
 * отвечает своей подписью — взаимная аутентификация без клиентских
 * сертификатов и без передачи каких-либо секретов vault.
 */

export const CHANNEL_PROTOCOL = 'byokdock-device/1';
export const TLS_MIN_VERSION = 'TLSv1.3';
export const MAX_FRAME_BYTES = 1024 * 1024;
export const HANDSHAKE_TIMEOUT_MS = 10_000;

export class ChannelError extends Error {
  constructor(message, code = 'CHANNEL_ERROR') {
    super(message);
    this.name = 'ChannelError';
    this.code = code;
  }
}

/** Разрешены только loopback и частные LAN-адреса (никакого интернета). */
export function isLanAddress(address) {
  let ip = String(address || '').trim().toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (!ip) return false;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::1') return true;
    const first = ip.split(':')[0];
    if (/^fe[89ab]/.test(first)) return true; // link-local
    if (/^f[cd]/.test(first)) return true; // unique local
    return false;
  }
  return false;
}

export function tlsServerOptions({ keyPem, certPem }) {
  return {
    key: keyPem,
    cert: certPem,
    minVersion: TLS_MIN_VERSION,
    maxVersion: TLS_MIN_VERSION,
    requestCert: false,
    rejectUnauthorized: false,
    handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
  };
}

/** Длина-префиксное JSON-сообщение поверх TLS-сокета. */
export class FramedSocket extends EventEmitter {
  constructor(socket, { maxFrameBytes = MAX_FRAME_BYTES } = {}) {
    super();
    this.socket = socket;
    this.maxFrameBytes = maxFrameBytes;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this._onData = (chunk) => this._ingest(chunk);
    this._onClose = () => this._handleClose();
    this._onError = (err) => this._handleError(err);
    socket.on('data', this._onData);
    socket.on('close', this._onClose);
    socket.on('error', this._onError);
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _handleError(err) {
    this.emit('error', new ChannelError(`Сокет канала: ${err && err.code ? err.code : 'ошибка'}`, 'CHANNEL_SOCKET'));
  }

  _ingest(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length <= 0 || length > this.maxFrameBytes) {
        this.destroy(new ChannelError('Недопустимый размер кадра канала', 'CHANNEL_BAD_FRAME'));
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const payload = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(payload.toString('utf8'));
      } catch {
        this.destroy(new ChannelError('Некорректный JSON в канале', 'CHANNEL_BAD_JSON'));
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        this.destroy(new ChannelError('Сообщение канала должно быть объектом', 'CHANNEL_BAD_MESSAGE'));
        return;
      }
      this.emit('message', message);
    }
  }

  send(message) {
    if (this.closed || this.socket.destroyed) {
      throw new ChannelError('Канал закрыт', 'CHANNEL_CLOSED');
    }
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    if (body.length > this.maxFrameBytes) {
      throw new ChannelError('Слишком большое сообщение канала', 'CHANNEL_TOO_LARGE');
    }
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    this.socket.write(Buffer.concat([header, body]));
  }

  destroy(error = null) {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    if (error) this.emit('error', error);
    this.emit('close');
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      // ignore
    }
    this.emit('close');
  }
}

/** Ждать одно сообщение, подходящее под фильтр, с таймаутом. */
export function waitForMessage(framed, { filter = () => true, timeoutMs = HANDSHAKE_TIMEOUT_MS, label = 'сообщение' } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      reject(new ChannelError(`Таймаут канала: не получено ${label}`, 'CHANNEL_TIMEOUT'));
    }, timeoutMs);
    const onMessage = (message) => {
      if (done) return;
      let ok = false;
      try {
        ok = filter(message);
      } catch {
        ok = false;
      }
      if (!ok) return;
      done = true;
      cleanup();
      resolve(message);
    };
    const onClose = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(new ChannelError(`Канал закрыт до получения: ${label}`, 'CHANNEL_CLOSED'));
    };
    const onError = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(new ChannelError('Ошибка канала при ожидании сообщения', 'CHANNEL_SOCKET'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      framed.removeListener('message', onMessage);
      framed.removeListener('close', onClose);
      framed.removeListener('error', onError);
    };
    framed.on('message', onMessage);
    framed.on('close', onClose);
    framed.on('error', onError);
  });
}

function authContext(serverDeviceId, clientDeviceId, serverNonce, clientNonce) {
  return `byokdock-auth-v1\n${serverDeviceId}\n${clientDeviceId}\n${serverNonce}\n${clientNonce}`;
}

function authOkContext(serverDeviceId, clientDeviceId, serverNonce, clientNonce) {
  return `byokdock-auth-ok-v1\n${serverDeviceId}\n${clientDeviceId}\n${serverNonce}\n${clientNonce}`;
}

/**
 * TLS-подключение без доверия по цепочке: проверяем TLS 1.3 и pin SPKI.
 * expectedPin=null используется только на этапе спаривания (pin сохранится
 * после подтверждения кода).
 */
export function tlsConnectRaw({ host, port, expectedPin = null, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!host || typeof host !== 'string') {
      reject(new ChannelError('Не указан адрес устройства', 'CHANNEL_BAD_HOST'));
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      reject(new ChannelError('Некорректный порт агента устройства', 'CHANNEL_BAD_PORT'));
      return;
    }
    let settled = false;
    const socket = tls.connect({
      host,
      port,
      rejectUnauthorized: false,
      minVersion: TLS_MIN_VERSION,
      maxVersion: TLS_MIN_VERSION,
      checkServerIdentity: () => undefined,
      timeout: timeoutMs,
    });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('secureConnect', onSecure);
      socket.removeListener('error', onError);
      socket.removeListener('timeout', onTimeout);
      if (err) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve({ ...value, socket });
      }
    };
    const onSecure = () => {
      try {
        if (socket.getProtocol() !== TLS_MIN_VERSION) {
          finish(new ChannelError('Требуется TLS 1.3', 'CHANNEL_TLS_VERSION'));
          return;
        }
        const peer = socket.getPeerCertificate(true);
        if (!peer || !peer.raw) {
          finish(new ChannelError('Сервер не предъявил сертификат устройства', 'CHANNEL_NO_CERT'));
          return;
        }
        const pin = certPinFromDer(peer.raw);
        if (expectedPin && pin !== expectedPin) {
          finish(new ChannelError('Сертификат устройства не совпадает с сохранённым pin. Возможно, устройство переспарено или подменено — нужно повторное спаривание.', 'CHANNEL_PIN_MISMATCH'));
          return;
        }
        finish(null, { pin });
      } catch {
        finish(new ChannelError('Не удалось проверить сертификат устройства', 'CHANNEL_BAD_CERT'));
      }
    };
    const onError = (err) => {
      const code = err && err.code ? err.code : 'ошибка';
      finish(new ChannelError(`Не удалось подключиться к устройству (${code})`, 'CHANNEL_CONNECT_FAILED'));
    };
    const onTimeout = () => finish(new ChannelError('Таймаут подключения к устройству', 'CHANNEL_TIMEOUT'));
    const timer = setTimeout(() => finish(new ChannelError('Таймаут подключения к устройству', 'CHANNEL_TIMEOUT')), timeoutMs + 500);
    socket.once('secureConnect', onSecure);
    socket.once('error', onError);
    socket.once('timeout', onTimeout);
  });
}

/**
 * Клиентская часть аутентификации после TLS.
 * expected = { deviceId, publicKey } из локальной команды (sparено ранее).
 */
export async function authenticateChannelClient({ framed, identity, hello, signNonce = null }) {
  if (!hello || hello.type !== 'hello' || hello.protocol !== CHANNEL_PROTOCOL) {
    throw new ChannelError('Неизвестный протокол устройства', 'CHANNEL_BAD_PROTOCOL');
  }
  const expected = identity.expected || null;
  if (expected) {
    if (expected.deviceId && hello.deviceId !== expected.deviceId) {
      throw new ChannelError('Устройство представилось другим deviceId', 'CHANNEL_IDENTITY_MISMATCH');
    }
    if (expected.publicKey && hello.publicKey !== expected.publicKey) {
      throw new ChannelError('Публичный ключ устройства не совпадает с сохранённым — нужно повторное спаривание', 'CHANNEL_IDENTITY_MISMATCH');
    }
  }
  if (typeof hello.nonce !== 'string' || hello.nonce.length < 32) {
    throw new ChannelError('Некорректный nonce сервера', 'CHANNEL_BAD_HELLO');
  }
  const clientNonce = crypto.randomBytes(32).toString('base64url');
  const context = authContext(hello.deviceId, identity.deviceId, hello.nonce, clientNonce);
  const signature = signData(identity.publicKey, identity.privateKey, context);
  framed.send({
    type: 'auth',
    deviceId: identity.deviceId,
    publicKey: identity.publicKey,
    nonce: clientNonce,
    signature,
  });
  const reply = await waitForMessage(framed, {
    filter: (m) => m.type === 'auth-ok' || m.type === 'auth-error',
    timeoutMs: identity.timeoutMs || HANDSHAKE_TIMEOUT_MS,
    label: 'ответ аутентификации',
  });
  if (reply.type === 'auth-error') {
    throw new ChannelError(String(reply.message || 'Аутентификация отклонена'), String(reply.code || 'CHANNEL_AUTH_FAILED'));
  }
  if (reply.nonce !== clientNonce) {
    throw new ChannelError('Ответ сервера относится к другому nonce', 'CHANNEL_BAD_AUTH');
  }
  const serverContext = authOkContext(hello.deviceId, identity.deviceId, hello.nonce, clientNonce);
  if (!verifyData(hello.publicKey, serverContext, reply.signature)) {
    throw new ChannelError('Сервер не подтвердил владение ключом устройства', 'CHANNEL_AUTH_FAILED');
  }
  return { server: { deviceId: hello.deviceId, name: hello.name, publicKey: hello.publicKey }, clientNonce };
}

/**
 * Серверная часть: шлёт hello и ждёт auth (или другое сообщение, если
 * передан onOtherMessage для спаривания).
 */
export async function acceptChannelHello({ framed, identity, onOtherMessage = null, timeoutMs = HANDSHAKE_TIMEOUT_MS }) {
  const nonce = crypto.randomBytes(32).toString('base64url');
  framed.send({
    type: 'hello',
    protocol: CHANNEL_PROTOCOL,
    deviceId: identity.deviceId,
    name: identity.name,
    publicKey: identity.publicKey,
    platform: identity.platform || 'unknown',
    nonce,
  });
  const first = await waitForMessage(framed, {
    filter: (m) => m.type === 'auth' || (onOtherMessage ? m.type !== 'hello' : false),
    timeoutMs,
    label: 'аутентификацию клиента',
  });
  if (first.type !== 'auth') {
    return { kind: 'other', message: first, nonce };
  }
  return { kind: 'auth', message: first, nonce };
}

/** Проверить auth-сообщение клиента по записи участника команды. */
export function verifyClientAuth({ message, serverIdentity, serverNonce, member }) {
  if (!member || member.revokedAt) {
    throw new ChannelError('Устройство не спарено с этим агентом или отозвано', 'CHANNEL_NOT_PAIRED');
  }
  if (!message || typeof message.deviceId !== 'string' || typeof message.nonce !== 'string' || typeof message.signature !== 'string') {
    throw new ChannelError('Некорректное сообщение аутентификации', 'CHANNEL_BAD_AUTH');
  }
  if (message.deviceId !== member.deviceId) {
    throw new ChannelError('deviceId не совпадает с участником', 'CHANNEL_IDENTITY_MISMATCH');
  }
  if (message.publicKey !== member.publicKey) {
    throw new ChannelError('Публичный ключ устройства не совпадает с сохранённым', 'CHANNEL_IDENTITY_MISMATCH');
  }
  if (Buffer.from(message.nonce, 'base64url').length !== 32) {
    throw new ChannelError('Некорректный nonce клиента', 'CHANNEL_BAD_AUTH');
  }
  const context = authContext(serverIdentity.deviceId, message.deviceId, serverNonce, message.nonce);
  if (!verifyData(member.publicKey, context, message.signature)) {
    throw new ChannelError('Подпись устройства не подтверждена', 'CHANNEL_AUTH_FAILED');
  }
  const serverContext = authOkContext(serverIdentity.deviceId, message.deviceId, serverNonce, message.nonce);
  return {
    deviceId: message.deviceId,
    serverSignature: signData(serverIdentity.publicKey, serverIdentity.privateKey, serverContext),
  };
}

/** RPC поверх FramedSocket: request/response с id, ошибки с кодом. */
export class RpcPeer extends EventEmitter {
  constructor(framed) {
    super();
    this.framed = framed;
    this.pending = new Map();
    this.requestHandler = null;
    this.closed = false;
    this.nextId = 1;
    framed.on('message', (message) => this._onMessage(message));
    framed.on('close', () => this._onClose());
    framed.on('error', (err) => this.emit('channelError', err));
  }

  setRequestHandler(handler) {
    this.requestHandler = handler;
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new ChannelError('Соединение с устройством закрыто', 'CHANNEL_CLOSED'));
    }
    this.pending.clear();
    this.emit('close');
  }

  async _onMessage(message) {
    if (message.type === 'res') {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok === true) entry.resolve(message.result);
      else entry.reject(new ChannelError(String(message.error && message.error.message ? message.error.message : 'Ошибка устройства'), String(message.error && message.error.code ? message.error.code : 'REMOTE_ERROR')));
      return;
    }
    if (message.type === 'req') {
      const id = message.id;
      if (!this.requestHandler) {
        this.framed.send({ type: 'res', id, ok: false, error: { code: 'METHOD_NOT_FOUND', message: 'Метод не поддерживается' } });
        return;
      }
      try {
        const result = await this.requestHandler(String(message.method || ''), message.params && typeof message.params === 'object' ? message.params : {});
        this.framed.send({ type: 'res', id, ok: true, result: result === undefined ? null : result });
      } catch (err) {
        this.framed.send({
          type: 'res',
          id,
          ok: false,
          error: {
            code: String(err && err.code ? err.code : 'REMOTE_ERROR'),
            message: String(err && err.message ? err.message : 'Ошибка выполнения'),
          },
        });
      }
    }
  }

  request(method, params = {}, { timeoutMs = 20_000 } = {}) {
    if (this.closed) return Promise.reject(new ChannelError('Соединение с устройством закрыто', 'CHANNEL_CLOSED'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new ChannelError(`Устройство не ответило на ${method}`, 'CHANNEL_TIMEOUT'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.framed.send({ type: 'req', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  close() {
    this.framed.close();
  }
}
