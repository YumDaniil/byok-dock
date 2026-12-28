import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { isValidDeviceId } from './device-identity.mjs';

/**
 * LAN-обнаружение устройств BYOK Dock (v0.8.0).
 *
 * UDP query/response (multicast 239.255.42.99 + broadcast + unicast в тестах).
 * В пакете объявления только: deviceId, имя, версия, порт агента и статус.
 * Никаких ключей, pin, кодов спаривания и данных vault — парсер отклоняет
 * неизвестные поля и слишком большие/битые пакеты.
 */

export const DISCOVERY_PORT = 8789;
export const MULTICAST_ADDRESS = '239.255.42.99';
export const DISCOVERY_APP = 'byokdock';
export const DISCOVERY_VERSION = 1;
export const MAX_PACKET_BYTES = 512;
export const DISCOVERY_STATUSES = Object.freeze(['ready', 'disabled', 'starting']);

const ANNOUNCE_KEYS = ['v', 'app', 'type', 'deviceId', 'name', 'version', 'port', 'status'];
const QUERY_KEYS = ['v', 'app', 'type'];

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const text = value.trim();
  if (!text || text.length > maxLength) return null;
  return text;
}

/** Собрать пакет объявления; бросает ошибку на недопустимых полях. */
export function encodeAnnouncement({ deviceId, name, version, port, status = 'ready' }) {
  if (!isValidDeviceId(deviceId)) throw new Error('Некорректный deviceId для объявления');
  const clean = cleanText(name, 64);
  if (!clean) throw new Error('Некорректное имя устройства для объявления');
  const ver = cleanText(version, 24);
  if (!ver) throw new Error('Некорректная версия для объявления');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Некорректный порт агента для объявления');
  if (!DISCOVERY_STATUSES.includes(status)) throw new Error('Некорректный статус для объявления');
  const packet = {
    v: DISCOVERY_VERSION,
    app: DISCOVERY_APP,
    type: 'announce',
    deviceId,
    name: clean,
    version: ver,
    port,
    status,
  };
  const buffer = Buffer.from(JSON.stringify(packet), 'utf8');
  if (buffer.length > MAX_PACKET_BYTES) throw new Error('Пакет объявления слишком большой');
  return buffer;
}

export function encodeQuery() {
  return Buffer.from(JSON.stringify({ v: DISCOVERY_VERSION, app: DISCOVERY_APP, type: 'query' }), 'utf8');
}

/** Строгий разбор и валидация пакета (объявление или запрос). */
export function parseDiscoveryPacket(buffer, { expectedDeviceId = null } = {}) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) return null;
  if (buffer.length === 0 || buffer.length > MAX_PACKET_BYTES) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(buffer).toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.v !== DISCOVERY_VERSION || parsed.app !== DISCOVERY_APP) return null;
  if (parsed.type === 'query') {
    const keys = Object.keys(parsed);
    if (keys.some((key) => !QUERY_KEYS.includes(key))) return null;
    return { type: 'query' };
  }
  if (parsed.type !== 'announce') return null;
  const keys = Object.keys(parsed);
  if (keys.some((key) => !ANNOUNCE_KEYS.includes(key))) return null;
  if (!isValidDeviceId(parsed.deviceId)) return null;
  if (expectedDeviceId && parsed.deviceId === expectedDeviceId) return null;
  const name = cleanText(parsed.name, 64);
  const version = cleanText(parsed.version, 24);
  if (!name || !version) return null;
  if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) return null;
  if (!DISCOVERY_STATUSES.includes(parsed.status)) return null;
  return {
    type: 'announce',
    deviceId: parsed.deviceId,
    name,
    version,
    port: parsed.port,
    status: parsed.status,
  };
}

/** Сервис объявления/ответа на запросы (работает только при включённом управлении). */
export class DiscoveryService extends EventEmitter {
  constructor({
    deviceId,
    name = 'BYOK Dock',
    getPort,
    getStatus = () => 'ready',
    version,
    port = DISCOVERY_PORT,
    host = '0.0.0.0',
    multicastAddress = MULTICAST_ADDRESS,
    multicast = true,
    logger = () => {},
  } = {}) {
    super();
    if (!isValidDeviceId(deviceId)) throw new Error('Некорректный deviceId discovery');
    if (typeof getPort !== 'function') throw new Error('Не задан getPort для discovery');
    this.deviceId = deviceId;
    this.name = name;
    this.getPort = getPort;
    this.getStatus = typeof getStatus === 'function' ? getStatus : () => 'ready';
    this.version = version;
    this.port = port;
    this.host = host;
    this.multicastAddress = multicastAddress;
    this.multicast = multicast;
    this.logger = logger;
    this.socket = null;
    this.started = false;
  }

  async start() {
    if (this.started) return;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', (err) => {
      this.logger(`discovery: ошибка сокета ${err && err.code ? err.code : ''}`);
      try {
        socket.close();
      } catch {
        // ignore
      }
      if (this.socket === socket) {
        this.socket = null;
        this.started = false;
      }
    });
    socket.on('message', (message, rinfo) => this._onMessage(socket, message, rinfo));
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(this.port, this.host, () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
    try {
      socket.setBroadcast(true);
    } catch {
      // ignore
    }
    if (this.multicast && this.host !== '127.0.0.1') {
      try {
        socket.addMembership(this.multicastAddress);
        socket.setMulticastTTL(1);
        socket.setMulticastLoopback(true);
      } catch {
        // multicast может быть недоступен в сети — остаёмся на broadcast
      }
    }
    this.socket = socket;
    this.started = true;
  }

  _announcement() {
    let name = 'BYOK Dock';
    try {
      const status = this.getStatus();
      const port = this.getPort();
      name = String(this.name || name);
      return encodeAnnouncement({
        deviceId: this.deviceId,
        name,
        version: this.version || '0.9.0',
        port: Number.isInteger(port) ? port : DISCOVERY_PORT + 1,
        status: DISCOVERY_STATUSES.includes(status) ? status : 'disabled',
      });
    } catch {
      return null;
    }
  }

  _onMessage(socket, message, rinfo) {
    const packet = parseDiscoveryPacket(message, { expectedDeviceId: this.deviceId });
    if (!packet || packet.type !== 'query') return;
    const announcement = this._announcement();
    if (!announcement) return;
    // Отвечаем unicast на адрес/порт запросившего (без отражения на broadcast).
    try {
      socket.send(announcement, rinfo.port, rinfo.address, () => {});
    } catch {
      // ignore
    }
  }

  async sendAnnouncement({ address = this.multicastAddress, port = this.port } = {}) {
    if (!this.socket) return;
    const announcement = this._announcement();
    if (!announcement) return;
    await new Promise((resolve) => {
      try {
        this.socket.send(announcement, port, address, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  stop() {
    const socket = this.socket;
    this.socket = null;
    this.started = false;
    if (socket) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Найти устройства в LAN: шлёт query на multicast/broadcast (или на
 * заданные адреса в тестах) и собирает объявления до таймаута.
 */
export function browseDevices({
  port = DISCOVERY_PORT,
  timeoutMs = 1500,
  targets = null,
  selfDeviceId = null,
  bindAddress = '0.0.0.0',
} = {}) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Map();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve([...found.values()]);
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on('error', () => finish());
    socket.on('message', (message, rinfo) => {
      const packet = parseDiscoveryPacket(message, { expectedDeviceId: selfDeviceId });
      if (!packet || packet.type !== 'announce') return;
      const entry = {
        deviceId: packet.deviceId,
        name: packet.name,
        version: packet.version,
        port: packet.port,
        status: packet.status,
        address: rinfo.address,
        lastSeen: new Date().toISOString(),
      };
      const existing = found.get(packet.deviceId);
      if (!existing || existing.lastSeen <= entry.lastSeen) found.set(packet.deviceId, entry);
    });
    socket.bind(0, bindAddress, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // ignore
      }
      const query = encodeQuery();
      const destinations = Array.isArray(targets) && targets.length
        ? targets
        : [
            { address: MULTICAST_ADDRESS, port },
            { address: '255.255.255.255', port },
          ];
      for (const target of destinations) {
        try {
          socket.send(query, target.port || port, target.address, () => {});
        } catch {
          // ignore
        }
      }
      // Повтор запроса при потере первого UDP-пакета.
      setTimeout(() => {
        if (finished) return;
        for (const target of destinations) {
          try {
            socket.send(query, target.port || port, target.address, () => {});
          } catch {
            // ignore
          }
        }
      }, Math.min(300, Math.max(80, Math.floor(timeoutMs / 3))));
    });
  });
}
