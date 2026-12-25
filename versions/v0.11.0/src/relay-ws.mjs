import crypto from 'node:crypto';

/**
 * Минимальный WebSocket (RFC 6455) без сторонних зависимостей (v0.11.0).
 * Серверная часть — только текстовые JSON-кадры, ping/pong/close; клиент —
 * глобальный WebSocket Node.js 22+.
 */

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_WS_FRAME_BYTES = 8 * 1024 * 1024;

function buildFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

function closePayload(code, reason) {
  const text = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
  const buf = Buffer.alloc(2 + text.length);
  buf.writeUInt16BE(code, 0);
  text.copy(buf, 2);
  return buf;
}

/**
 * Принять WebSocket-апгрейд на уже полученном http-сервере.
 * Возвращает объект соединения или null (если handshake отклонён).
 */
export function acceptWebSocket(req, socket, head, { onMessage = () => {}, onClose = () => {}, maxPayload = MAX_WS_FRAME_BYTES } = {}) {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !key) {
    try {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } catch {
      // ignore
    }
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(`${key}${GUID}`).digest('base64');
  try {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  } catch {
    socket.destroy();
    return null;
  }

  const conn = {
    socket,
    closed: false,
    send(text) {
      if (conn.closed || socket.destroyed) return false;
      try {
        socket.write(buildFrame(0x1, Buffer.from(String(text), 'utf8')));
        return true;
      } catch {
        return false;
      }
    },
    close(code = 1000, reason = '') {
      if (conn.closed) return;
      conn.closed = true;
      try {
        socket.write(buildFrame(0x8, closePayload(code, reason)));
      } catch {
        // ignore
      }
      try {
        socket.end();
      } catch {
        // ignore
      }
    },
  };

  let buffer = Buffer.alloc(0);
  let fragmentOpcode = null;
  let fragments = [];
  let finished = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    conn.closed = true;
    try {
      onClose();
    } catch {
      // ignore
    }
  };

  const fail = (code, reason) => {
    conn.close(code, reason);
    setTimeout(() => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }, 50).unref();
  };

  const handleFrame = (fin, opcode, payload) => {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      conn.close(code === 1005 ? 1000 : code, '');
      setTimeout(finish, 10).unref();
      return;
    }
    if (opcode === 0x9) {
      if (!conn.closed) {
        try {
          socket.write(buildFrame(0xA, payload));
        } catch {
          // ignore
        }
      }
      return;
    }
    if (opcode === 0xA) return;
    if (opcode === 0x0) {
      if (!fragmentOpcode) {
        fail(1002, 'unexpected continuation');
        return;
      }
      fragments.push(payload);
      const total = fragments.reduce((sum, item) => sum + item.length, 0);
      if (total > maxPayload) {
        fail(1009, 'message too big');
        return;
      }
      if (!fin) return;
      const full = Buffer.concat(fragments);
      const fullOpcode = fragmentOpcode;
      fragmentOpcode = null;
      fragments = [];
      handleFrame(true, fullOpcode, full);
      return;
    }
    if (opcode !== 0x1 && opcode !== 0x2) {
      fail(1003, 'unsupported opcode');
      return;
    }
    if (payload.length > maxPayload) {
      fail(1009, 'message too big');
      return;
    }
    if (!fin) {
      fragmentOpcode = opcode;
      fragments = [payload];
      return;
    }
    if (opcode !== 0x1) {
      fail(1003, 'binary frames are not supported');
      return;
    }
    try {
      onMessage(payload.toString('utf8'));
    } catch {
      // ошибка обработчика не должна ронять сокет
    }
  };

  const parse = () => {
    while (!conn.closed) {
      if (buffer.length < 2) return;
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(maxPayload)) {
          fail(1009, 'message too big');
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (!masked) {
        fail(1002, 'client frames must be masked');
        return;
      }
      if (length > maxPayload) {
        fail(1009, 'message too big');
        return;
      }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const raw = buffer.subarray(offset + 4, offset + 4 + length);
      const payload = Buffer.alloc(length);
      for (let i = 0; i < length; i += 1) payload[i] = raw[i] ^ mask[i % 4];
      buffer = buffer.subarray(offset + 4 + length);
      handleFrame(fin, opcode, payload);
    }
  };

  socket.on('data', (chunk) => {
    if (conn.closed) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    if (buffer.length > maxPayload * 2) {
      fail(1009, 'buffer too big');
      return;
    }
    parse();
  });
  socket.on('close', finish);
  socket.on('error', finish);
  if (head && head.length) {
    buffer = Buffer.from(head);
    parse();
  }
  return conn;
}

/** Клиент WebSocket на глобальном WebSocket Node.js 22+. */
export class WsClient {
  constructor(ws) {
    this.ws = ws;
    this.closed = false;
    this._messageHandlers = [];
    this._closeHandlers = [];
    ws.addEventListener('message', (event) => {
      let data = event.data;
      if (typeof data === 'string') {
        for (const handler of this._messageHandlers) handler(data);
        return;
      }
      if (data && typeof data.text === 'function') {
        Promise.resolve(data.text()).then((text) => {
          for (const handler of this._messageHandlers) handler(text);
        }).catch(() => {});
        return;
      }
      if (data instanceof ArrayBuffer) {
        const text = Buffer.from(data).toString('utf8');
        for (const handler of this._messageHandlers) handler(text);
      } else if (Buffer.isBuffer(data)) {
        const text = data.toString('utf8');
        for (const handler of this._messageHandlers) handler(text);
      }
    });
    ws.addEventListener('close', () => {
      if (this.closed) return;
      this.closed = true;
      for (const handler of this._closeHandlers) handler();
    });
    ws.addEventListener('error', () => {
      // close последует за ошибкой; обработчики close получат управление
    });
  }

  onMessage(handler) {
    this._messageHandlers.push(handler);
  }

  onClose(handler) {
    this._closeHandlers.push(handler);
  }

  send(text) {
    if (this.closed) return false;
    try {
      this.ws.send(String(text));
      return true;
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    try {
      this.ws.close(code, reason);
    } catch {
      // ignore
    }
  }
}

export function wsConnect(url, { timeoutMs = 10_000 } = {}) {
  if (typeof WebSocket !== 'function') {
    return Promise.reject(new Error('WebSocket недоступен в этом Node.js (нужен Node.js 22+)'));
  }
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      reject(err);
      return;
    }
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error('Не удалось подключиться к relay: таймаут'));
    }, timeoutMs);
    timer.unref?.();
    ws.addEventListener('open', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(new WsClient(ws));
    });
    ws.addEventListener('error', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error('Не удалось подключиться к relay'));
    });
  });
}
