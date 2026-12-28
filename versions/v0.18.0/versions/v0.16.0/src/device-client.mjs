import crypto from 'node:crypto';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  ChannelError,
  FramedSocket,
  RpcPeer,
  authenticateChannelClient,
  tlsConnectRaw,
  waitForMessage,
  CHANNEL_PROTOCOL,
} from './device-channel.mjs';
import { deviceIdFromPublicKey } from './device-identity.mjs';
import { isAllowedProxyPath, isAllowedProxyMethod } from './device-http-path.mjs';

/**
 * Клиент защищённого канала к спаренному устройству (v0.8.0).
 * Pin сертификата и публичный ключ берутся из локальной команды; при
 * несовпадении подключение отклоняется до отправки команд.
 */
export async function connectDevice({
  store,
  deviceId,
  host = null,
  port = null,
  timeoutMs = 8000,
} = {}) {
  if (!store) throw new ChannelError('Не задано хранилище команды', 'CHANNEL_BAD_REQUEST');
  const team = store.getTeam();
  if (!team) throw new ChannelError('Команда не создана', 'TEAM_NOT_FOUND');
  const member = team.members.find((m) => m.deviceId === deviceId);
  if (!member) throw new ChannelError('Устройство не найдено в команде', 'TEAM_MEMBER_NOT_FOUND');
  if (member.revokedAt) throw new ChannelError('Устройство отозвано', 'TEAM_MEMBER_REVOKED');
  if (!member.pin) throw new ChannelError('Нет сохранённого pin — требуется спаривание', 'CHANNEL_NO_PIN');
  const targetHost = host || (member.address && member.address.host) || null;
  const targetPort = port || (member.address && member.address.port) || null;
  if (!targetHost || !targetPort) throw new ChannelError('Не сохранён адрес устройства — спарьте заново', 'CHANNEL_NO_ADDRESS');

  const identity = store.ensureIdentity();
  const { socket, pin } = await tlsConnectRaw({ host: targetHost, port: targetPort, expectedPin: member.pin, timeoutMs });
  const framed = new FramedSocket(socket);
  try {
    const hello = await waitForMessage(framed, { filter: (m) => m.type === 'hello', timeoutMs, label: 'приветствие устройства' });
    if (hello.protocol !== CHANNEL_PROTOCOL) throw new ChannelError('Неизвестный протокол устройства', 'CHANNEL_BAD_PROTOCOL');
    if (hello.deviceId !== deviceId || hello.publicKey !== member.publicKey) {
      throw new ChannelError('Публичный ключ устройства не совпадает с сохранённым — нужно повторное спаривание', 'CHANNEL_IDENTITY_MISMATCH');
    }
    try {
      if (deviceIdFromPublicKey(hello.publicKey) !== hello.deviceId) throw new Error('bad');
    } catch {
      throw new ChannelError('Некорректный публичный ключ устройства', 'CHANNEL_IDENTITY_MISMATCH');
    }
    const auth = await authenticateChannelClient({
      framed,
      hello,
      identity: {
        deviceId: identity.deviceId,
        publicKey: identity.publicKey,
        privateKey: identity.privateKey,
        expected: { deviceId: member.deviceId, publicKey: member.publicKey },
        timeoutMs,
      },
    });
    const peer = new RpcPeer(framed);
    store.markLastSeen(deviceId);
    return { peer, framed, socket, pin, member, host: targetHost, port: targetPort, server: auth.server };
  } catch (err) {
    try {
      framed.destroy();
    } catch {
      // ignore
    }
    throw err;
  }
}

/** Сессия с автоматическим переподключением по сохранённому pin. */
export class RemoteDeviceSession extends EventEmitter {
  constructor({ store, deviceId, host = null, port = null, requestTimeoutMs = 20_000 } = {}) {
    super();
    this.store = store;
    this.deviceId = deviceId;
    this.host = host;
    this.port = port;
    this.requestTimeoutMs = requestTimeoutMs;
    this.peer = null;
    this.connecting = null;
    this.lastError = null;
  }

  async _connect() {
    const conn = await connectDevice({ store: this.store, deviceId: this.deviceId, host: this.host, port: this.port });
    this.host = conn.host;
    this.port = conn.port;
    const peer = conn.peer;
    this.peer = peer;
    peer.on('close', () => {
      if (this.peer === peer) this.peer = null;
      this.emit('close');
    });
    this.lastError = null;
    return peer;
  }

  async ensureConnected() {
    if (this.peer && !this.peer.closed) return this.peer;
    if (!this.connecting) {
      this.connecting = this._connect().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  async request(method, params = {}, { timeoutMs = this.requestTimeoutMs, retry = true } = {}) {
    const peer = await this.ensureConnected();
    try {
      return await peer.request(method, params, { timeoutMs });
    } catch (err) {
      this.lastError = err;
      if (retry && err && err.code === 'CHANNEL_CLOSED') {
        const fresh = await this.ensureConnected();
        return fresh.request(method, params, { timeoutMs });
      }
      throw err;
    }
  }

  close() {
    if (this.peer) {
      try {
        this.peer.close();
      } catch {
        // ignore
      }
      this.peer = null;
    }
  }
}

/**
 * Локальный HTTP-прокси на 127.0.0.1 для «Открыть интерфейс» удалённого
 * устройства. Каждый запрос уходит через защищённый канал (proxy.http);
 * наружу (LAN) прокси не слушает.
 */
export class LocalUiProxy extends EventEmitter {
  constructor({ session, requestTimeoutMs = 30_000, maxBodyBytes = 2_000_000 } = {}) {
    super();
    this.session = session;
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxBodyBytes = maxBodyBytes;
    this.server = null;
    this.port = null;
  }

  async start() {
    if (this.server) return this.url;
    const server = http.createServer((req, res) => {
      this._handle(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        }
        if (!res.writableEnded) res.end(JSON.stringify({ error: { message: 'Прокси удалённого устройства недоступен', type: 'proxy_error' } }));
      });
    });
    server.on('clientError', (err, socket) => {
      if (socket && socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.port = server.address().port;
    return this.url;
  }

  get url() {
    return this.port ? `http://127.0.0.1:${this.port}/` : null;
  }

  async _readBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > this.maxBodyBytes) {
        throw new ChannelError('Тело запроса прокси слишком большое', 'PROXY_TOO_LARGE');
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async _handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    const rawUrl = String(req.url || '/');
    if (!isAllowedProxyMethod(method) || !isAllowedProxyPath(rawUrl)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: { message: 'Путь недоступен через прокси устройств', type: 'not_found_error' } }));
      return;
    }
    let body = Buffer.alloc(0);
    if (method === 'POST' || method === 'DELETE') body = await this._readBody(req);
    const headers = {};
    if (typeof req.headers.authorization === 'string') headers.authorization = req.headers.authorization;
    if (typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type'];
    if (typeof req.headers.accept === 'string') headers.accept = req.headers.accept;
    let reply;
    try {
      reply = await this.session.request('proxy.http', {
        method,
        path: rawUrl,
        headers,
        bodyBase64: body.length ? body.toString('base64') : null,
      }, { timeoutMs: this.requestTimeoutMs, retry: method === 'GET' });
    } catch (err) {
      const status = err && err.code === 'FORBIDDEN' ? 403 : 502;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: { message: err && err.message ? err.message : 'Удалённое устройство недоступно', type: 'proxy_error' } }));
      return;
    }
    if (!reply || reply.offline) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: { message: (reply && reply.message) || 'Сервер на удалённом устройстве не запущен', type: 'proxy_error' } }));
      return;
    }
    const bodyOut = Buffer.from(String(reply.bodyBase64 || ''), 'base64');
    const headersOut = {
      'Content-Type': reply.contentType || 'application/octet-stream',
      'Content-Length': bodyOut.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    res.writeHead(Number(reply.status) || 502, headersOut);
    res.end(bodyOut);
  }

  async stop() {
    const server = this.server;
    this.server = null;
    this.port = null;
    if (server) {
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        } catch {
          resolve();
        }
      });
    }
  }
}
