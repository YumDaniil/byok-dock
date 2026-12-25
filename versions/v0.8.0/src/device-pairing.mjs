import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { deviceIdFromPublicKey, isValidDeviceId, signData, verifyData } from './device-identity.mjs';
import {
  ChannelError,
  FramedSocket,
  CHANNEL_PROTOCOL,
  HANDSHAKE_TIMEOUT_MS,
  tlsConnectRaw,
  waitForMessage,
} from './device-channel.mjs';
import { TEAM_LABELS } from './team.mjs';

/**
 * Спаривание устройств по одноразовому коду (v0.8.0, LAN-MVP).
 *
 * Код живёт ограниченное время, одноразовый, с лимитом попыток. Канал до
 * спаривания — TLS 1.3 без доверия цепочке; владение кодом доказывается
 * HMAC-SHA256 на ключе scrypt(code, nonce сервера || nonce клиента), поэтому
 * подмена сервера/клиента без кода невозможна. После подтверждения на
 * удалённом обе стороны сохраняют публичные ключи и pin сертификата; только
 * поле этого обычный канал проверяет pin и подпись Ed25519.
 */

export const PAIR_PROTOCOL = 'byokdock-pair/1';
export const PAIR_CODE_TTL_MS = 120_000;
export const PAIR_PENDING_TTL_MS = 60_000;
export const PAIR_MAX_ATTEMPTS = 5;

const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keyLen: 32, maxmem: 64 * 1024 * 1024 });

export class PairingError extends ChannelError {
  constructor(message, code = 'PAIR_ERROR') {
    super(message, code);
    this.name = 'PairingError';
  }
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function hmacHex(key, text) {
  return crypto.createHmac('sha256', key).update(text).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function derivePairKey(code, serverNonce, clientNonce) {
  const salt = Buffer.concat([Buffer.from(serverNonce, 'base64url'), Buffer.from(clientNonce, 'base64url')]);
  return crypto.scryptSync(String(code), salt, SCRYPT.keyLen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
}

function proofContext({ clientId, serverId, clientNonce, serverNonce, role, teamId }) {
  return `byokdock-pair-proof-v1\n${clientId}\n${serverId}\n${clientNonce}\n${serverNonce}\n${role}\n${teamId}`;
}

function resultContext({ clientId, serverId, clientNonce, serverNonce, role, teamId }) {
  return `byokdock-pair-result-v1\n${clientId}\n${serverId}\n${clientNonce}\n${serverNonce}\n${role}\n${teamId}`;
}

function ackContext({ clientId, serverId, clientNonce, serverNonce, role, teamId }) {
  return `byokdock-pair-ack-v1\n${clientId}\n${serverId}\n${clientNonce}\n${serverNonce}\n${role}\n${teamId}`;
}

function validateTeamInfoForPairing(team) {
  if (!team || typeof team !== 'object') return false;
  if (typeof team.id !== 'string' || !/^team_[0-9a-f]{8,32}$/.test(team.id)) return false;
  if (!TEAM_LABELS.includes(team.label)) return false;
  if (typeof team.name !== 'string' || !team.name.trim() || team.name.trim().length > 48) return false;
  if (!isValidDeviceId(team.ownerDeviceId)) return false;
  return true;
}

/**
 * Серверная часть спаривания: коды, ожидание подтверждения, выдача pin.
 */
export class PairingManager extends EventEmitter {
  constructor({
    store,
    identity,
    getLanPort,
    now = () => Date.now(),
    codeTtlMs = PAIR_CODE_TTL_MS,
    pendingTtlMs = PAIR_PENDING_TTL_MS,
    maxAttempts = PAIR_MAX_ATTEMPTS,
    logger = () => {},
  }) {
    super();
    this.store = store;
    this.identity = identity;
    this.getLanPort = getLanPort;
    this.now = now;
    this.codeTtlMs = codeTtlMs;
    this.pendingTtlMs = pendingTtlMs;
    this.maxAttempts = maxAttempts;
    this.logger = logger;
    this._code = null;
    this._pending = null;
    this._pendingWaiters = new Map();
  }

  // MARK: Коды

  /** Новый одноразовый код (старый аннулируется). */
  createCode() {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = this.now() + this.codeTtlMs;
    this._code = {
      code,
      expiresAt,
      attemptsLeft: this.maxAttempts,
      consumed: false,
      createdAt: this.now(),
    };
    return this.getCodeInfo();
  }

  rotateCode() {
    return this.createCode();
  }

  clearCode() {
    this._code = null;
  }

  /** Локальная информация о коде (только для этого устройства/UI). */
  getCodeInfo() {
    const c = this._code;
    if (!c || c.consumed || c.expiresAt <= this.now()) return null;
    const port = Number.isInteger(this.getLanPort()) ? this.getLanPort() : 0;
    const payload = `byokdock://pair?v=1&device=${this.identity.deviceId}&port=${port}&code=${c.code}`;
    return {
      code: c.code,
      expiresAt: new Date(c.expiresAt).toISOString(),
      ttlMs: Math.max(0, c.expiresAt - this.now()),
      qrPayload: payload,
      deviceId: this.identity.deviceId,
      name: this.identity.name,
      port,
    };
  }

  getPending() {
    const p = this._pending;
    if (!p) return null;
    return {
      requestId: p.requestId,
      deviceId: p.main.deviceId,
      name: p.main.name,
      platform: p.main.platform || 'unknown',
      role: p.role,
      requestedAt: new Date(p.createdAt).toISOString(),
      expiresAt: new Date(p.expiresAt).toISOString(),
      teamName: p.team.name,
    };
  }

  /** Подтвердить/отклонить ожидающий запрос (локальный UI/CLI/тест). */
  confirm(requestId, accept) {
    const pending = this._pending;
    if (!pending || pending.requestId !== requestId) {
      throw new PairingError('Запрос спаривания не найден или уже завершён', 'PAIR_NO_PENDING');
    }
    const waiter = this._pendingWaiters.get(requestId);
    if (!waiter) {
      throw new PairingError('Запрос спаривания уже завершён', 'PAIR_NO_PENDING');
    }
    waiter.resolve({ accept: Boolean(accept) });
    return this.getPending();
  }

  reject(requestId) {
    return this.confirm(requestId, false);
  }

  _waitForDecision(requestId, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this._pendingWaiters.delete(requestId);
        resolve({ accept: false, timeout: true });
      }, timeoutMs);
      this._pendingWaiters.set(requestId, {
        resolve: (value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this._pendingWaiters.delete(requestId);
          resolve(value);
        },
      });
    });
  }

  _sendError(framed, code, message) {
    try {
      framed.send({ type: 'pair-error', code, message });
    } catch {
      // канал уже закрыт
    }
  }

  /**
   * Обработать pair-init на уже установленном TLS-соединении.
   * serverNonce — nonce из hello, который сервер отправил первым.
   */
  async handleServerInit({ framed, serverNonce, message }) {
    if (!message || message.type !== 'pair-init') {
      this._sendError(framed, 'PAIR_BAD_PROTOCOL', 'Ожидался pair-init');
      framed.close();
      return { paired: false };
    }
    try {
      if (message.protocol !== PAIR_PROTOCOL) throw new PairingError('Неизвестная версия протокола спаривания', 'PAIR_BAD_PROTOCOL');
      const main = message.main;
      if (!main || typeof main !== 'object') throw new PairingError('Некорректные данные основного устройства', 'PAIR_BAD_REQUEST');
      if (!isValidDeviceId(main.deviceId)) throw new PairingError('Некорректный deviceId', 'PAIR_BAD_REQUEST');
      if (main.deviceId === this.identity.deviceId) throw new PairingError('Нельзя спарить устройство с самим собой', 'PAIR_BAD_REQUEST');
      try {
        if (deviceIdFromPublicKey(main.publicKey) !== main.deviceId) throw new Error('bad');
      } catch {
        throw new PairingError('Публичный ключ устройства не совпадает с deviceId', 'PAIR_BAD_REQUEST');
      }
      const role = message.role;
      if (!['remote', 'main', 'member'].includes(role)) throw new PairingError('Недопустимая роль спаривания', 'PAIR_BAD_ROLE');
      const team = message.team;
      if (!validateTeamInfoForPairing(team) || team.ownerDeviceId !== main.deviceId) {
        throw new PairingError('Спаривание инициирует только владелец команды', 'PAIR_BAD_REQUEST');
      }
      if (typeof message.clientNonce !== 'string' || Buffer.from(message.clientNonce, 'base64url').length !== 32) {
        throw new PairingError('Некорректный nonce клиента', 'PAIR_BAD_REQUEST');
      }

      // Проверка кода: истечение/повтор/лимит попыток.
      const stored = this._code;
      if (!stored) throw new PairingError('Код спаривания не создан. Включите «Разрешить управление» на устройстве.', 'PAIR_NO_CODE');
      if (stored.expiresAt <= this.now()) {
        this._code = null;
        throw new PairingError('Срок действия кода истёк. Создайте новый код на устройстве.', 'PAIR_CODE_EXPIRED');
      }
      if (stored.consumed) throw new PairingError('Код уже использован. Создайте новый код.', 'PAIR_CODE_USED');
      if (typeof message.code !== 'string' || !/^\d{6}$/.test(message.code)) {
        throw new PairingError('Код должен состоять из 6 цифр', 'PAIR_BAD_CODE');
      }
      if (!crypto.timingSafeEqual(Buffer.from(stored.code), Buffer.from(message.code))) {
        stored.attemptsLeft -= 1;
        const left = stored.attemptsLeft;
        if (left <= 0) {
          this._code = null;
          throw new PairingError('Код неверный. Попытки исчерпаны — создайте новый код.', 'PAIR_CODE_EXPIRED');
        }
        throw new PairingError(`Код неверный. Осталось попыток: ${left}`, 'PAIR_BAD_CODE');
      }

      // Код верный: он одноразовый, поэтому сразу помечаем использованным.
      stored.consumed = true;
      const pairKey = derivePairKey(message.code, serverNonce, message.clientNonce);
      const ctx = {
        clientId: main.deviceId,
        serverId: this.identity.deviceId,
        clientNonce: message.clientNonce,
        serverNonce,
        role,
        teamId: team.id,
      };
      const expectedProof = hmacHex(pairKey, proofContext(ctx));
      if (!safeEqualHex(message.proof, expectedProof)) {
        throw new PairingError('Подтверждение владения кодом не сошлось', 'PAIR_BAD_PROOF');
      }

      // Локальное подтверждение на этом устройстве.
      const requestId = `pairreq_${crypto.randomBytes(8).toString('hex')}`;
      const createdAt = this.now();
      this._pending = {
        requestId,
        main: { deviceId: main.deviceId, name: String(main.name || 'Устройство').slice(0, 48), publicKey: main.publicKey, platform: main.platform || 'unknown' },
        role,
        team: { id: team.id, label: team.label, name: team.name, ownerDeviceId: team.ownerDeviceId, createdAt: team.createdAt || null },
        createdAt,
        expiresAt: createdAt + this.pendingTtlMs,
        pairKey,
        ctx,
      };
      framed.send({ type: 'pair-pending', requestId });
      const decisionPromise = this._waitForDecision(requestId, this.pendingTtlMs);
      this.emit('pending', this.getPending());
      this.logger(`спаривание: запрос от ${this._pending.main.name} (${this._pending.main.deviceId}) ожидает подтверждения`);

      const decision = await decisionPromise;
      const pending = this._pending;
      this._pending = null;
      if (!decision.accept) {
        this._sendError(framed, decision.timeout ? 'PAIR_TIMEOUT' : 'PAIR_REJECTED', decision.timeout ? 'Истекло время подтверждения на устройстве' : 'Спаривание отклонено на устройстве');
        framed.close();
        this.emit('pending', null);
        return { paired: false };
      }
      if (framed.closed) return { paired: false };

      // Сохраняем участника на этом устройстве (роль remote/main/member).
      try {
        this.store.acceptPairing({ teamInfo: pending.team, main: pending.main, ownRole: role });
      } catch (err) {
        this._sendError(framed, err && err.code ? err.code : 'PAIR_STORE_FAILED', err && err.message ? err.message : 'Не удалось сохранить команду');
        framed.close();
        this.emit('pending', null);
        return { paired: false };
      }

      const serverDevice = this.store.publicDevice();
      const acceptMac = hmacHex(pairKey, resultContext(ctx));
      const signature = signData(this.identity.publicKey, this.identity.privateKey, resultContext(ctx));
      const teamNow = this.store.getTeam();
      framed.send({
        type: 'pair-result',
        decision: 'accepted',
        server: {
          deviceId: serverDevice.deviceId,
          name: serverDevice.name,
          publicKey: serverDevice.publicKey,
          platform: serverDevice.platform,
          fingerprint: serverDevice.fingerprint,
        },
        team: {
          id: teamNow.id,
          label: teamNow.label,
          name: teamNow.name,
          ownerDeviceId: teamNow.ownerDeviceId,
          remoteDeviceId: teamNow.remoteDeviceId || null,
          createdAt: teamNow.createdAt,
        },
        signature,
        mac: acceptMac,
      });

      let ack;
      try {
        ack = await waitForMessage(framed, {
          filter: (m) => m.type === 'pair-ack' || m.type === 'pair-error',
          timeoutMs: 15_000,
          label: 'подтверждение спаривания',
        });
      } catch {
        this.emit('pending', null);
        framed.close();
        return { paired: false };
      }
      if (ack.type !== 'pair-ack') {
        this.emit('pending', null);
        framed.close();
        return { paired: false };
      }
      const expectedAckMac = hmacHex(pairKey, ackContext(ctx));
      const ackSignatureOk = verifyData(main.publicKey, ackContext(ctx), ack.signature);
      if (!safeEqualHex(ack.mac, expectedAckMac) || !ackSignatureOk) {
        this._sendError(framed, 'PAIR_BAD_ACK', 'Подтверждение клиента не сошлось');
        framed.close();
        this.emit('pending', null);
        return { paired: false };
      }

      this.store.markLastSeen(main.deviceId);
      framed.send({ type: 'pair-done', ok: true });
      this.emit('paired', { deviceId: main.deviceId, role });
      this.emit('pending', null);
      framed.close();
      return { paired: true, deviceId: main.deviceId, role };
    } catch (err) {
      const code = err && err.code ? err.code : 'PAIR_ERROR';
      const messageText = err && err.message ? err.message : 'Ошибка спаривания';
      this._sendError(framed, code, messageText);
      framed.close();
      this._pending = null;
      this.emit('pending', null);
      return { paired: false, error: code };
    }
  }
}

/**
 * Клиентская часть спаривания (на основном устройстве).
 * Создаёт FramedSocket, доказывает знание кода, ждёт подтверждения на
 * удалённом, проверяет подписи и сохраняет pin сертификата + публичный ключ.
 */
export async function pairWithDevice({
  host,
  port,
  code,
  role = 'remote',
  store,
  address = null,
  pendingTimeoutMs = PAIR_PENDING_TTL_MS + 20_000,
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
} = {}) {
  if (!store) throw new PairingError('Не задано хранилище команды', 'PAIR_BAD_REQUEST');
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new PairingError('Код должен состоять из 6 цифр', 'PAIR_BAD_CODE');
  if (!['remote', 'main', 'member'].includes(role)) throw new PairingError('Недопустимая роль спаривания', 'PAIR_BAD_ROLE');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PairingError('Некорректный порт агента', 'PAIR_BAD_REQUEST');
  const identity = store.ensureIdentity();
  let team = store.getTeam();
  if (!team) {
    team = store.createTeam({ label: 'связка' });
  }
  if (team.ownerDeviceId !== identity.deviceId) {
    throw new PairingError('Добавлять устройства может только владелец команды', 'TEAM_OWNER_ONLY');
  }
  const { socket, pin } = await tlsConnectRaw({ host, port, expectedPin: null, timeoutMs });
  const framed = new FramedSocket(socket);
  try {
    const hello = await waitForMessage(framed, {
      filter: (m) => m.type === 'hello',
      timeoutMs,
      label: 'приветствие устройства',
    });
    if (hello.protocol !== CHANNEL_PROTOCOL) throw new PairingError('Неизвестный протокол устройства', 'CHANNEL_BAD_PROTOCOL');
    if (hello.deviceId === identity.deviceId) throw new PairingError('Нельзя спарить устройство с самим собой', 'PAIR_BAD_REQUEST');
    if (!isValidDeviceId(hello.deviceId)) throw new PairingError('Некорректный deviceId устройства', 'PAIR_BAD_PROTOCOL');
    try {
      if (deviceIdFromPublicKey(hello.publicKey) !== hello.deviceId) throw new Error('bad');
    } catch {
      throw new PairingError('Публичный ключ устройства не совпадает с deviceId', 'PAIR_BAD_PROTOCOL');
    }
    const existing = team.members.find((m) => m.deviceId === hello.deviceId);
    let rePair = false;
    let effectiveRole = role;
    if (existing) {
      if (existing.revokedAt) throw new PairingError('Устройство отозвано: повторное спаривание отклонено', 'TEAM_DEVICE_REVOKED');
      // Уже известное устройство перепаривается (например, после смены сертификата):
      // роль и права сохраняются, pin/адрес обновляются после подтверждения кода.
      rePair = true;
      effectiveRole = existing.role;
    } else if (role === 'remote' && team.remoteDeviceId) {
      throw new PairingError('В команде уже есть удалённое устройство. Сначала отзовите или смените его роль.', 'TEAM_REMOTE_EXISTS');
    }
    if (typeof hello.nonce !== 'string' || Buffer.from(hello.nonce, 'base64url').length !== 32) {
      throw new PairingError('Некорректный nonce устройства', 'PAIR_BAD_PROTOCOL');
    }

    const clientNonce = b64url(crypto.randomBytes(32));
    const ctx = {
      clientId: identity.deviceId,
      serverId: hello.deviceId,
      clientNonce,
      serverNonce: hello.nonce,
      role: effectiveRole,
      teamId: team.id,
    };
    const pairKey = derivePairKey(code, hello.nonce, clientNonce);
    const proof = hmacHex(pairKey, proofContext(ctx));
    framed.send({
      type: 'pair-init',
      protocol: PAIR_PROTOCOL,
      code,
      clientNonce,
      proof,
      role: effectiveRole,
      main: {
        deviceId: identity.deviceId,
        name: identity.name,
        publicKey: identity.publicKey,
        platform: identity.platform,
      },
      team: {
        id: team.id,
        label: team.label,
        name: team.name,
        ownerDeviceId: team.ownerDeviceId,
        createdAt: team.createdAt,
      },
    });

    const pending = await waitForMessage(framed, {
      filter: (m) => m.type === 'pair-pending' || m.type === 'pair-error',
      timeoutMs: 15_000,
      label: 'подтверждение кода устройством',
    });
    if (pending.type === 'pair-error') throw new PairingError(String(pending.message || 'Спаривание отклонено'), String(pending.code || 'PAIR_ERROR'));

    const result = await waitForMessage(framed, {
      filter: (m) => m.type === 'pair-result' || m.type === 'pair-error',
      timeoutMs: pendingTimeoutMs,
      label: 'подтверждение на устройстве',
    });
    if (result.type === 'pair-error') throw new PairingError(String(result.message || 'Спаривание отклонено'), String(result.code || 'PAIR_REJECTED'));
    if (result.decision !== 'accepted') throw new PairingError('Спаривание не подтверждено на устройстве', 'PAIR_REJECTED');

    const expectedMac = hmacHex(pairKey, resultContext(ctx));
    if (!safeEqualHex(result.mac, expectedMac)) {
      throw new PairingError('Ответ устройства не подтверждает владение кодом', 'PAIR_BAD_MAC');
    }
    if (!verifyData(hello.publicKey, resultContext(ctx), result.signature)) {
      throw new PairingError('Устройство не подтвердило владение ключом', 'PAIR_BAD_SIGNATURE');
    }
    if (!result.server || result.server.deviceId !== hello.deviceId || result.server.publicKey !== hello.publicKey) {
      throw new PairingError('Устройство подменило публичный ключ в ответе', 'PAIR_BAD_SIGNATURE');
    }

    const targetAddress = address && address.host ? { host: address.host, port: address.port || port } : { host, port };
    const deviceInfo = {
      deviceId: result.server.deviceId,
      name: result.server.name || hello.name,
      publicKey: result.server.publicKey,
      platform: result.server.platform || 'unknown',
    };
    const member = rePair
      ? store.repairPairedDevice({ device: deviceInfo, pin, address: targetAddress })
      : store.addPairedDevice({ device: deviceInfo, role: effectiveRole, pin, address: targetAddress });

    const ackMac = hmacHex(pairKey, ackContext(ctx));
    const ackSignature = signData(identity.publicKey, identity.privateKey, ackContext(ctx));
    framed.send({ type: 'pair-ack', mac: ackMac, signature: ackSignature });
    try {
      await waitForMessage(framed, { filter: (m) => m.type === 'pair-done' || m.type === 'pair-error', timeoutMs: 5000, label: 'завершение спаривания' });
    } catch {
      // Сторона устройства уже сохранила участника; не считаем это ошибкой спаривания.
    }
    framed.close();
    return {
      device: {
        deviceId: member.deviceId,
        name: member.name,
        role: member.role,
        platform: member.platform,
        platformLabel: member.platform,
        fingerprint: result.server.fingerprint || null,
      },
      role: member.role,
      pin,
      address: targetAddress,
      team: store.publicTeam(),
    };
  } catch (err) {
    try {
      framed.destroy();
    } catch {
      // ignore
    }
    throw err;
  }
}
