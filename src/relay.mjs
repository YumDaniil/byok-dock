import crypto from 'node:crypto';
import http from 'node:http';
import { URL } from 'node:url';
import { acceptWebSocket, wsConnect, MAX_WS_FRAME_BYTES } from './relay-ws.mjs';

/**
 * Интернет-режим BYOK Dock (v0.11.0): минимальный relay + E2E-туннель.
 *
 * - Relay (Node, без runtime-зависимостей) не хранит данные и не пишет тела
 *   запросов: он только сводит агента устройства и клиента в одном канале и
 *   пересылает JSON-кадры.
 * - Между устройствами поверх relay устанавливается E2E-канал: X25519 +
 *   HKDF-SHA256 + AES-256-GCM. Relay видит только метаданные (канал, время,
 *   размеры, IP), но не содержимое запросов и не API-ключи.
 * - Relay не хранит изначальные API-ключи: ключи провайдеров остаются в vault
 *   устройства; ключ хаба/сессия передаются только внутри E2E-кадра.
 * - Честное ограничение: relay всегда видит метаданные соединения; если
 *   E2E не используется (другие реализации/режимы), relay видит трафик.
 */

export const RELAY_PATH = '/relay';
export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_MIN_KEY_LENGTH = 32;
export const RELAY_MAX_REQUEST_BODY = 4 * 1024 * 1024;
export const RELAY_MAX_RESPONSE_BODY = 8 * 1024 * 1024;
export const RELAY_ALLOWED_METHODS = Object.freeze(['GET', 'POST', 'DELETE', 'PUT', 'PATCH', 'HEAD']);

export const RELAY_WARNING = 'Relay видит метаданные соединения (IP, время, канал, размеры), но не содержимое: трафик между устройствами шифруется end-to-end (X25519 + AES-256-GCM). Relay не хранит API-ключи и не записывает тела запросов. Если E2E не используется, relay видит незашифрованный трафик. Потоковый SSE через туннель v0.11.0 не передаётся.';

export class RelayError extends Error {
  constructor(message, code = 'RELAY_ERROR', status = 400) {
    super(message);
    this.name = 'RelayError';
    this.code = code;
    this.status = status;
  }
}

function channelRegex() {
  return /^[A-Za-z0-9_-]{3,64}$/;
}

export function isValidRelayChannel(channel) {
  return typeof channel === 'string' && channelRegex().test(channel);
}

export function deriveRelayToken(key, role, channelId) {
  if (typeof key !== 'string' || key.length < RELAY_MIN_KEY_LENGTH) {
    throw new RelayError(`Ключ relay: не короче ${RELAY_MIN_KEY_LENGTH} символов`, 'RELAY_BAD_KEY');
  }
  if (role !== 'agent' && role !== 'client') throw new RelayError('Неизвестная роль relay', 'RELAY_BAD_ROLE');
  if (!isValidRelayChannel(channelId)) throw new RelayError('Канал relay: 3–64 символа [A-Za-z0-9_-]', 'RELAY_BAD_CHANNEL');
  return crypto.createHmac('sha256', key).update(`${role}:${channelId}`).digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function safeParse(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/* ------------------------------ E2E-канал ------------------------------- */

export class E2ESession {
  constructor({ channelId }) {
    if (!isValidRelayChannel(channelId)) throw new RelayError('Некорректный канал E2E', 'RELAY_BAD_CHANNEL');
    this.channelId = channelId;
    this.keypair = crypto.generateKeyPairSync('x25519');
    this.publicKey = this.keypair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    this.key = null;
  }

  hello() {
    return {
      type: 'e2e.hello',
      version: RELAY_PROTOCOL_VERSION,
      algorithm: 'x25519-hkdf-sha256-aes-256-gcm',
      publicKey: this.publicKey,
    };
  }

  acceptHello(publicKeyB64) {
    if (this.key) return true;
    if (typeof publicKeyB64 !== 'string' || publicKeyB64.length < 40 || publicKeyB64.length > 256) {
      throw new RelayError('Некорректный публичный ключ E2E', 'RELAY_E2E_BAD_KEY');
    }
    let peer;
    try {
      peer = crypto.createPublicKey({
        key: Buffer.from(publicKeyB64, 'base64'),
        format: 'der',
        type: 'spki',
      });
    } catch {
      throw new RelayError('Некорректный публичный ключ E2E', 'RELAY_E2E_BAD_KEY');
    }
    const shared = crypto.diffieHellman({ privateKey: this.keypair.privateKey, publicKey: peer });
    this.key = Buffer.from(
      crypto.hkdfSync(
        'sha256',
        shared,
        Buffer.from(this.channelId, 'utf8'),
        Buffer.from('byokdock-relay-e2e-v1', 'utf8'),
        32,
      ),
    );
    return true;
  }

  _aad() {
    return Buffer.from(`byokdock-relay-v1:${this.channelId}`, 'utf8');
  }

  encrypt(payload) {
    if (!this.key) throw new RelayError('E2E-канал ещё не установлен', 'RELAY_E2E_NOT_READY');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(this._aad());
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      type: 'e2e.data',
      iv: iv.toString('base64'),
      ct: Buffer.concat([encrypted, tag]).toString('base64'),
    };
  }

  decrypt(message) {
    if (!this.key) throw new RelayError('E2E-канал ещё не установлен', 'RELAY_E2E_NOT_READY');
    if (!message || typeof message.iv !== 'string' || typeof message.ct !== 'string') {
      throw new RelayError('Некорректный E2E-кадр', 'RELAY_E2E_BAD_FRAME');
    }
    const iv = Buffer.from(message.iv, 'base64');
    const data = Buffer.from(message.ct, 'base64');
    if (iv.length !== 12 || data.length < 17) throw new RelayError('Некорректный E2E-кадр', 'RELAY_E2E_BAD_FRAME');
    const body = data.subarray(0, data.length - 16);
    const tag = data.subarray(data.length - 16);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAAD(this._aad());
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      return JSON.parse(plaintext);
    } catch {
      throw new RelayError('E2E-кадр не прошёл проверку', 'RELAY_E2E_INVALID');
    }
  }
}

/* ------------------------------ Relay-сервер ----------------------------- */

export function createRelayServer({
  host = '127.0.0.1',
  port = 0,
  key,
  log = () => {},
  now = () => Date.now(),
} = {}) {
  if (typeof key !== 'string' || key.length < RELAY_MIN_KEY_LENGTH) {
    throw new RelayError(`Ключ relay: не короче ${RELAY_MIN_KEY_LENGTH} символов`, 'RELAY_BAD_KEY');
  }
  const channels = new Map();
  const sockets = new Set();
  const stats = {
    connections: 0,
    agentsRegistered: 0,
    clientsRegistered: 0,
    messagesForwarded: 0,
    bytesForwarded: 0,
    rejected: 0,
  };
  let closed = false;

  const peerOf = (state) => {
    const entry = channels.get(state.channel);
    if (!entry) return null;
    return state.role === 'agent' ? entry.client : entry.agent;
  };

  const removeState = (state) => {
    const entry = channels.get(state.channel);
    if (!entry) return null;
    let peer = null;
    if (state.role === 'agent' && entry.agent === state) {
      entry.agent = null;
      peer = entry.client;
    } else if (state.role === 'client' && entry.client === state) {
      entry.client = null;
      peer = entry.agent;
    }
    if (!entry.agent && !entry.client) channels.delete(state.channel);
    return peer;
  };

  const server = http.createServer((req, res) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = '/';
    }
    if (pathname === '/health' && req.method === 'GET') {
      const body = Buffer.from(JSON.stringify({
        ok: true,
        service: 'byok-dock-relay',
        version: RELAY_PROTOCOL_VERSION,
        channels: channels.size,
        connections: stats.connections,
      }));
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: 'Not found', type: 'not_found_error' } }));
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  const reject = (conn, code) => {
    stats.rejected += 1;
    conn.send(JSON.stringify({ type: 'error', code }));
    conn.close(code === 'UNAUTHORIZED' ? 1008 : 4000, code);
  };

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = '/';
    }
    if (pathname !== RELAY_PATH) {
      try {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      } catch {
        // ignore
      }
      socket.destroy();
      return;
    }
    const state = {
      id: `peer_${crypto.randomBytes(6).toString('hex')}`,
      role: null,
      channel: null,
      authenticated: false,
      closed: false,
      conn: null,
    };
    const conn = acceptWebSocket(req, socket, head, {
      maxPayload: Math.max(MAX_WS_FRAME_BYTES, RELAY_MAX_RESPONSE_BODY + 1024),
      onMessage: (text) => {
        if (state.closed) return;
        if (!state.authenticated) {
          const hello = safeParse(text);
          if (!hello || hello.type !== 'hello' || !['agent', 'client'].includes(hello.role) || !isValidRelayChannel(hello.channel)) {
            reject(conn, 'BAD_HELLO');
            state.closed = true;
            return;
          }
          let expected;
          try {
            expected = deriveRelayToken(key, hello.role, hello.channel);
          } catch {
            reject(conn, 'UNAUTHORIZED');
            state.closed = true;
            return;
          }
          if (typeof hello.token !== 'string' || !safeEqual(hello.token, expected)) {
            reject(conn, 'UNAUTHORIZED');
            state.closed = true;
            return;
          }
          state.authenticated = true;
          state.role = hello.role;
          state.channel = hello.channel;
          state.conn = conn;
          stats.connections += 1;
          let entry = channels.get(state.channel);
          if (!entry) {
            entry = { agent: null, client: null };
            channels.set(state.channel, entry);
          }
          if (state.role === 'agent') {
            if (entry.agent && entry.agent !== state) {
              const old = entry.agent;
              old.conn.send(JSON.stringify({ type: 'error', code: 'REPLACED' }));
              old.conn.close(4001, 'REPLACED');
              old.authenticated = false;
              entry.agent = null;
            }
            if (entry.client) {
              const oldClient = entry.client;
              oldClient.conn.send(JSON.stringify({ type: 'error', code: 'AGENT_RECONNECTED' }));
              oldClient.conn.close(4002, 'AGENT_RECONNECTED');
              oldClient.authenticated = false;
              entry.client = null;
            }
            entry.agent = state;
            stats.agentsRegistered += 1;
            conn.send(JSON.stringify({ type: 'welcome', role: 'agent', channel: state.channel }));
            return;
          }
          // client
          if (!entry.agent) {
            reject(conn, 'NO_AGENT');
            state.closed = true;
            removeState(state);
            return;
          }
          if (entry.client) {
            reject(conn, 'CHANNEL_BUSY');
            state.closed = true;
            return;
          }
          entry.client = state;
          stats.clientsRegistered += 1;
          conn.send(JSON.stringify({ type: 'peer.ready', peerId: state.id }));
          entry.agent.conn.send(JSON.stringify({ type: 'peer.joined', peerId: state.id }));
          return;
        }
        // authenticated: relay never parses or stores the payload — only forwards.
        const peer = peerOf(state);
        if (!peer || !peer.authenticated) {
          conn.send(JSON.stringify({ type: 'error', code: 'NO_PEER' }));
          return;
        }
        if (peer.conn.send(text)) {
          stats.messagesForwarded += 1;
          stats.bytesForwarded += Buffer.byteLength(text, 'utf8');
        }
      },
      onClose: () => {
        state.closed = true;
        if (!state.authenticated) return;
        state.authenticated = false;
        const peer = removeState(state);
        if (peer && peer.authenticated) {
          peer.conn.send(JSON.stringify({ type: 'peer.left', peerId: state.id }));
          if (state.role === 'agent') {
            peer.authenticated = false;
            peer.conn.close(4005, 'AGENT_LEFT');
            removeState(peer);
          }
        }
      },
    });
    if (conn) state.conn = conn;
  });

  const relay = {
    server,
    get port() {
      const address = server.address();
      return address && typeof address === 'object' ? address.port : port;
    },
    get url() {
      const address = server.address();
      const actualPort = address && typeof address === 'object' ? address.port : port;
      const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      return `ws://${shownHost}:${actualPort}${RELAY_PATH}`;
    },
    stats() {
      return {
        ...stats,
        channels: channels.size,
        activeConnections: [...channels.values()].reduce((sum, entry) => sum + (entry.agent ? 1 : 0) + (entry.client ? 1 : 0), 0),
      };
    },
    listen() {
      return new Promise((resolve, rejectListen) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          rejectListen(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve({ url: relay.url, port: relay.port, host });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      for (const entry of channels.values()) {
        for (const side of [entry.agent, entry.client]) {
          if (side && side.conn) {
            try {
              side.conn.close(1001, 'relay shutdown');
            } catch {
              // ignore
            }
          }
        }
      }
      channels.clear();
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
  return relay;
}

export function relayUrlFrom(host, port) {
  const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return `ws://${shownHost}:${port}${RELAY_PATH}`;
}

/* ------------------------------ Туннель: агент --------------------------- */

function normalizeTarget(target) {
  if (!target || typeof target !== 'object') throw new RelayError('Не задан локальный адрес для туннеля', 'RELAY_BAD_TARGET');
  const host = typeof target.host === 'string' && target.host ? target.host : '127.0.0.1';
  const port = Number(target.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RelayError('Некорректный порт локального сервера', 'RELAY_BAD_TARGET');
  return { host, port };
}

function validateTunnelPath(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return null;
  if (!raw.startsWith('/')) return null;
  if (raw.includes('://') || raw.includes('\\') || raw.includes('..') || raw.includes('\u0000') || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  const pathname = raw.split('?')[0];
  if (pathname === '/health') return raw;
  if (pathname.startsWith('/api/') || pathname.startsWith('/v1/') || pathname.startsWith('/p/')) return raw;
  return null;
}

function filterRequestHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const key of ['authorization', 'content-type', 'accept']) {
    const value = headers[key];
    if (typeof value === 'string' && value.length <= 8192 && !/[\r\n]/.test(value)) out[key] = value;
  }
  return out;
}

function filterResponseHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'content-type' || lower === 'cache-control' || lower === 'retry-after' || lower === 'www-authenticate' || lower === 'x-byokdock-request-id' || lower.startsWith('x-byokdock-limit-')) {
      out[lower] = Array.isArray(value) ? value.join(', ') : String(value);
    }
  }
  return out;
}

export class RelayAgent {
  constructor({
    relayUrl,
    channelId,
    key,
    target = { host: '127.0.0.1', port: 8787 },
    log = () => {},
    reconnect = false,
    reconnectMs = 2000,
    connectImpl = wsConnect,
    maxBodyBytes = RELAY_MAX_REQUEST_BODY,
    maxResponseBytes = RELAY_MAX_RESPONSE_BODY,
  } = {}) {
    this.relayUrl = relayUrl;
    this.channelId = channelId;
    this.key = key;
    this.target = normalizeTarget(target);
    this.log = log;
    this.reconnect = reconnect;
    this.reconnectMs = reconnectMs;
    this.connectImpl = connectImpl;
    this.maxBodyBytes = maxBodyBytes;
    this.maxResponseBytes = maxResponseBytes;
    this.ws = null;
    this.e2e = null;
    this.connected = false;
    this.stopped = false;
    this._reconnectTimer = null;
  }

  async connect() {
    if (this.ws && !this.ws.closed) return { connected: true };
    const ws = await this.connectImpl(this.relayUrl);
    this.ws = ws;
    const token = deriveRelayToken(this.key, 'agent', this.channelId);
    const session = new E2ESession({ channelId: this.channelId });
    ws.onMessage((text) => this._onMessage(text));
    ws.onClose(() => this._onClose());
    ws.send(JSON.stringify({ type: 'hello', role: 'agent', channel: this.channelId, token }));
    this.e2e = session;
    this.connected = true;
    return { connected: true };
  }

  start() {
    this.stopped = false;
    const attempt = () => {
      if (this.stopped) return;
      this.connect().catch((err) => {
        this.log(`relay: агент не подключился (${err && err.code ? err.code : 'network'})`);
        this._scheduleReconnect();
      });
    };
    attempt();
  }

  _scheduleReconnect() {
    if (!this.reconnect || this.stopped) return;
    if (this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this.stopped) return;
      this.connect().catch(() => this._scheduleReconnect());
    }, this.reconnectMs);
    this._reconnectTimer.unref?.();
  }

  _onClose() {
    this.connected = false;
    this.ws = null;
    this.e2e = null;
    if (this.reconnect && !this.stopped) this._scheduleReconnect();
  }

  _onMessage(text) {
    const message = safeParse(text);
    if (!message) return;
    if (message.type === 'peer.joined') {
      this.e2e = new E2ESession({ channelId: this.channelId });
      this._sendRaw(this.e2e.hello());
      return;
    }
    if (message.type === 'peer.left') {
      this.e2e = null;
      return;
    }
    if (message.type === 'e2e.hello') {
      try {
        if (!this.e2e) this.e2e = new E2ESession({ channelId: this.channelId });
        this.e2e.acceptHello(message.publicKey);
      } catch {
        this.log('relay: некорректный E2E-hello');
      }
      return;
    }
    if (message.type === 'e2e.data') {
      if (!this.e2e) return;
      let payload;
      try {
        payload = this.e2e.decrypt(message);
      } catch {
        this.log('relay: E2E-кадр отклонён');
        return;
      }
      if (payload && payload.kind === 'http.request') this._handleHttpRequest(payload);
      return;
    }
    if (message.type === 'error') {
      const code = typeof message.code === 'string' ? message.code.slice(0, 40) : 'ERROR';
      this.log(`relay: ошибка ${code}`);
    }
  }

  _sendRaw(obj) {
    if (!this.ws || this.ws.closed) return false;
    return this.ws.send(JSON.stringify(obj));
  }

  _sendEncrypted(payload) {
    if (!this.e2e || !this.e2e.key) return false;
    try {
      return this._sendRaw(this.e2e.encrypt(payload));
    } catch {
      return false;
    }
  }

  _handleHttpRequest(request) {
    const id = typeof request.id === 'string' ? request.id.slice(0, 64) : null;
    if (!id) return;
    const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET';
    const path = validateTunnelPath(request.path);
    if (!RELAY_ALLOWED_METHODS.includes(method) || !path) {
      this._sendEncrypted({ kind: 'http.error', id, status: 400, message: 'Недопустимый запрос через туннель' });
      return;
    }
    let body = Buffer.alloc(0);
    if (typeof request.bodyBase64 === 'string' && request.bodyBase64.length) {
      try {
        body = Buffer.from(request.bodyBase64, 'base64');
      } catch {
        body = null;
      }
      if (!body || body.length > this.maxBodyBytes) {
        this._sendEncrypted({ kind: 'http.error', id, status: 413, message: 'Тело запроса слишком большое' });
        return;
      }
    }
    const headers = filterRequestHeaders(request.headers);
    if (body.length > 0) headers['content-length'] = String(body.length);
    const req = http.request({
      host: this.target.host,
      port: this.target.port,
      method,
      path,
      headers,
    }, (res) => {
      const chunks = [];
      let total = 0;
      let aborted = false;
      res.on('data', (chunk) => {
        if (aborted) return;
        total += chunk.length;
        if (total > this.maxResponseBytes) {
          aborted = true;
          res.destroy();
          this._sendEncrypted({ kind: 'http.error', id, status: 502, message: 'Ответ локального сервера слишком большой' });
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (aborted) return;
        this._sendEncrypted({
          kind: 'http.response',
          id,
          status: res.statusCode || 502,
          headers: filterResponseHeaders(res.headers),
          bodyBase64: Buffer.concat(chunks).toString('base64'),
        });
      });
      res.on('error', () => {
        if (!aborted) this._sendEncrypted({ kind: 'http.error', id, status: 502, message: 'Ошибка ответа локального сервера' });
      });
    });
    req.setTimeout(120_000, () => {
      req.destroy(Object.assign(new Error('timeout'), { code: 'RELAY_TIMEOUT' }));
    });
    req.on('error', () => {
      this._sendEncrypted({ kind: 'http.error', id, status: 502, message: 'Локальный сервер не отвечает' });
    });
    if (body.length > 0) req.write(body);
    req.end();
  }

  close() {
    this.stopped = true;
    this.reconnect = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this.connected = false;
    const ws = this.ws;
    this.ws = null;
    this.e2e = null;
    if (ws) ws.close(1000, 'agent closed');
  }
}

/* ------------------------------ Туннель: клиент -------------------------- */

export class RelayClient {
  constructor({
    relayUrl,
    channelId,
    key,
    requestTimeoutMs = 30_000,
    connectImpl = wsConnect,
  } = {}) {
    this.relayUrl = relayUrl;
    this.channelId = channelId;
    this.key = key;
    this.requestTimeoutMs = requestTimeoutMs;
    this.connectImpl = connectImpl;
    this.ws = null;
    this.e2e = null;
    this.ready = false;
    this.seq = 1;
    this.pending = new Map();
    this._readyResolve = null;
    this._readyReject = null;
    this._closed = false;
  }

  connect({ timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, rejectConnect) => {
      const timer = setTimeout(() => {
        if (this.ready) return;
        rejectConnect(new RelayError('Relay не ответил вовремя', 'RELAY_TIMEOUT', 504));
      }, timeoutMs);
      timer.unref?.();
      const fail = (err) => {
        if (this.ready) return;
        clearTimeout(timer);
        rejectConnect(err);
      };
      const succeed = () => {
        if (this.ready) return;
        this.ready = true;
        clearTimeout(timer);
        resolve(this);
      };
      this._readyResolve = succeed;
      this._readyReject = fail;

      this.connectImpl(this.relayUrl).then((ws) => {
        this.ws = ws;
        ws.onMessage((text) => this._onMessage(text));
        ws.onClose(() => this._onClose());
        let token;
        try {
          token = deriveRelayToken(this.key, 'client', this.channelId);
        } catch (err) {
          fail(err);
          return;
        }
        ws.send(JSON.stringify({ type: 'hello', role: 'client', channel: this.channelId, token }));
      }).catch((err) => fail(new RelayError(err && err.message ? err.message : 'Relay недоступен', 'RELAY_UNAVAILABLE', 503)));
    });
  }

  _onClose() {
    this.ready = false;
    this._closed = true;
    const error = new RelayError('Соединение с relay закрыто', 'RELAY_CLOSED', 503);
    if (this._readyReject) this._readyReject(error);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  _onMessage(text) {
    const message = safeParse(text);
    if (!message) return;
    if (message.type === 'peer.ready') {
      this.e2e = new E2ESession({ channelId: this.channelId });
      if (!this.ws.send(JSON.stringify(this.e2e.hello()))) {
        this._failReady(new RelayError('Не удалось отправить E2E-hello', 'RELAY_CLOSED', 503));
      }
      return;
    }
    if (message.type === 'e2e.hello') {
      try {
        if (!this.e2e) this.e2e = new E2ESession({ channelId: this.channelId });
        this.e2e.acceptHello(message.publicKey);
        if (this._readyResolve) this._readyResolve();
      } catch (err) {
        this._failReady(err instanceof RelayError ? err : new RelayError('Ошибка E2E', 'RELAY_E2E_FAILED', 502));
      }
      return;
    }
    if (message.type === 'e2e.data') {
      if (!this.e2e) return;
      let payload;
      try {
        payload = this.e2e.decrypt(message);
      } catch {
        return;
      }
      if (!payload || typeof payload.id !== 'string') return;
      const entry = this.pending.get(payload.id);
      if (!entry) return;
      this.pending.delete(payload.id);
      clearTimeout(entry.timer);
      if (payload.kind === 'http.response') {
        entry.resolve({
          status: Number(payload.status) || 502,
          headers: payload.headers && typeof payload.headers === 'object' ? payload.headers : {},
          body: Buffer.from(typeof payload.bodyBase64 === 'string' ? payload.bodyBase64 : '', 'base64'),
        });
      } else if (payload.kind === 'http.error') {
        entry.resolve({
          status: Number(payload.status) || 502,
          headers: {},
          body: Buffer.from(typeof payload.message === 'string' ? payload.message : 'Ошибка туннеля', 'utf8'),
          error: 'tunnel_error',
        });
      } else {
        entry.reject(new RelayError('Неизвестный ответ туннеля', 'RELAY_BAD_RESPONSE', 502));
      }
      return;
    }
    if (message.type === 'peer.left' || message.type === 'error') {
      const code = message.type === 'error' && typeof message.code === 'string' ? message.code : 'PEER_LEFT';
      const err = new RelayError(
        code === 'NO_AGENT' ? 'Устройство не в сети (relay не нашёл агента)' : 'Relay-соединение прервано',
        code,
        503,
      );
      this._failReady(err);
      if (this.ready) {
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(err);
        }
        this.pending.clear();
      }
      if (message.type === 'peer.left') this.close();
      return;
    }
  }

  _failReady(err) {
    if (this._readyReject) this._readyReject(err);
    this.ready = false;
  }

  request({ method = 'GET', path, headers = {}, body } = {}) {
    if (!this.ready || !this.ws || this.ws.closed || !this.e2e || !this.e2e.key) {
      return Promise.reject(new RelayError('Туннель не подключён', 'RELAY_NOT_CONNECTED', 503));
    }
    if (!validateTunnelPath(path)) {
      return Promise.reject(new RelayError('Недопустимый путь запроса', 'RELAY_BAD_PATH', 400));
    }
    let bodyBuf = body === undefined || body === null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    if (bodyBuf.length > RELAY_MAX_REQUEST_BODY) {
      return Promise.reject(new RelayError('Тело запроса слишком большое', 'RELAY_BODY_TOO_LARGE', 413));
    }
    const id = `r_${this.seq}_${crypto.randomBytes(4).toString('hex')}`;
    this.seq += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RelayError('Таймаут ответа через relay', 'RELAY_TIMEOUT', 504));
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      const headersOut = {};
      if (headers && typeof headers === 'object') {
        for (const [key, value] of Object.entries(headers)) {
          if (typeof value === 'string') headersOut[key.toLowerCase()] = value;
        }
      }
      let sent = false;
      try {
        sent = this.ws.send(JSON.stringify(this.e2e.encrypt({
          kind: 'http.request',
          id,
          method: String(method || 'GET').toUpperCase(),
          path,
          headers: headersOut,
          bodyBase64: bodyBuf.toString('base64'),
        })));
      } catch {
        sent = false;
      }
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new RelayError('Не удалось отправить запрос через relay', 'RELAY_SEND_FAILED', 503));
      }
    });
  }

  async requestJson(options) {
    const response = await this.request(options);
    let json = null;
    try {
      json = JSON.parse(response.body.toString('utf8'));
    } catch {
      json = null;
    }
    return { ...response, json };
  }

  close() {
    this._closed = true;
    this.ready = false;
    if (this.e2e) this.e2e.key = null;
    this.e2e = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.close(1000, 'client closed');
    }
  }
}
