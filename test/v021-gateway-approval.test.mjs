import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createCloudGateway, CLOUD_GATEWAY_WS_PATH, GATEWAY_OFFLINE_MESSAGE } from '../sync-server/gateway.mjs';
import { wsConnect } from '../src/relay-ws.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';

/* ------------------------------ Вспомогательное ------------------------------ */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition, { timeoutMs = 3000, interval = 15, label = 'условие' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(interval);
  }
  if (condition()) return;
  throw new Error(`Таймаут ожидания: ${label}`);
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Быстрый scrypt-рекорд (N=1024) для тестов, где важна скорость, а не стойкость. */
function makeFastKeyRecord(key) {
  const salt = crypto.randomBytes(16);
  const kdf = { name: 'scrypt', N: 1024, r: 8, p: 1, keyLen: 64 };
  const hash = crypto.scryptSync(String(key), salt, kdf.keyLen, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 128 * 1024 * 1024 });
  return { keyHash: hash.toString('hex'), keySalt: salt.toString('hex'), keyKdf: kdf };
}

function makeStore() {
  const sessions = new Map();
  const devices = new Map();
  return {
    sessions,
    devices,
    addDevice(accountId, deviceId, { revoked = false, name = 'Test Device', platform = 'darwin' } = {}) {
      const list = devices.get(accountId) || [];
      const existing = list.find((device) => device.deviceId === deviceId);
      const revokedAt = revoked ? '2026-01-01T00:00:00.000Z' : null;
      if (existing) {
        existing.revokedAt = revokedAt;
        existing.name = name;
        existing.platform = platform;
      } else {
        list.push({ deviceId, name, platform, revokedAt });
      }
      devices.set(accountId, list);
      return deviceId;
    },
    addSession(accountId, { deviceId = null } = {}) {
      const token = `byokcloud_${crypto.randomBytes(32).toString('hex')}`;
      sessions.set(token, {
        account: { id: accountId, nick: `user_${accountId}` },
        session: { id: `ses_${sessions.size + 1}`, deviceId },
      });
      return token;
    },
    auth(token) {
      const found = sessions.get(token);
      if (!found) {
        const err = new Error('Сессия недействительна или истекла. Войдите снова.');
        err.code = 'AUTH_INVALID';
        err.status = 401;
        throw err;
      }
      return {
        account: { ...found.account },
        session: { ...found.session },
      };
    },
    listDevices(accountId) {
      return { devices: (devices.get(accountId) || []).map((device) => ({ ...device })) };
    },
  };
}

function helloFrame(token, deviceId, keys, extra = {}) {
  return {
    type: 'hello',
    token,
    deviceId,
    deviceName: 'Test Device',
    platform: 'darwin',
    keys,
    ...extra,
  };
}

function keyEntry(keyId, record, { kind = 'hub', label = 'Test key', teamId = null } = {}) {
  return { keyId, kind, label, teamId, hash: record };
}

class TestDevice {
  constructor(ws) {
    this.ws = ws;
    this.messages = [];
    this.waiters = [];
    this.closeWaiters = [];
    this.closed = false;
    this.autoApproval = null;
    this.autoResponse = null;
    this.approvalRequests = [];
    ws.onMessage((text) => this._onMessage(text));
    ws.onClose(() => {
      this.closed = true;
      for (const resolve of this.closeWaiters.splice(0)) resolve();
    });
  }

  autoApprove({ approved = true, rememberDays = undefined } = {}) {
    this.autoApproval = { approved, rememberDays };
    return this;
  }

  setAutoResponse(body = '{"object":"list","data":[]}', { status = 200, contentType = 'application/json' } = {}) {
    this.autoResponse = { status, contentType, body };
    return this;
  }

  _onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      msg = { type: '__raw__', raw: text };
    }
    if (msg.type === 'approval-request') this.approvalRequests.push(msg);
    if (this.autoApproval && msg.type === 'approval-request') {
      const frame = { type: 'approval-response', id: msg.id, approved: this.autoApproval.approved };
      if (this.autoApproval.rememberDays !== undefined) frame.rememberDays = this.autoApproval.rememberDays;
      try {
        this.send(frame);
      } catch {
        // сокет закрыт — тест сам увидит ошибку ожидания
      }
    }
    if (this.autoResponse && msg.type === 'request') {
      try {
        this.send({
          type: 'response-start',
          id: msg.id,
          status: this.autoResponse.status,
          headers: { 'content-type': this.autoResponse.contentType },
        });
        if (this.autoResponse.body) {
          this.send({ type: 'response-chunk', id: msg.id, data: this.autoResponse.body });
        }
        this.send({ type: 'response-end', id: msg.id });
      } catch {
        // ignore
      }
    }
    const index = this.waiters.findIndex((waiter) => waiter.predicate(msg));
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
      return;
    }
    this.messages.push(msg);
  }

  send(frame) {
    assert.equal(this.ws.send(JSON.stringify(frame)), true, 'WebSocket устройства должен быть открыт');
  }

  waitFor(predicate, { timeoutMs = 3000, label = 'сообщение' } = {}) {
    const index = this.messages.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const position = this.waiters.indexOf(waiter);
        if (position >= 0) this.waiters.splice(position, 1);
        reject(new Error(`Таймаут ожидания: ${label}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  waitForType(type, options = {}) {
    return this.waitFor((msg) => msg.type === type, { label: type, ...options });
  }

  countType(type) {
    return this.messages.filter((msg) => msg.type === type).length;
  }

  waitClosed(timeoutMs = 3000) {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const position = this.closeWaiters.indexOf(done);
        if (position >= 0) this.closeWaiters.splice(position, 1);
        reject(new Error('Таймаут ожидания закрытия WebSocket'));
      }, timeoutMs);
      this.closeWaiters.push(done);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function openDevice(wsUrl) {
  const ws = await wsConnect(wsUrl, { timeoutMs: 3000 });
  return new TestDevice(ws);
}

async function startGatewayServer({ store, gatewayOptions = {} } = {}) {
  const logs = [];
  const gateway = createCloudGateway({
    store,
    log: (entry) => logs.push(entry),
    ...gatewayOptions,
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const handled = gateway.handleHttp(req, res, {
      pathname: url.pathname,
      method: req.method || 'GET',
      url,
    });
    if (handled) return;
    const body = Buffer.from(JSON.stringify({ error: { message: 'Маршрут не найден', type: 'not_found' } }));
    res.writeHead(404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
    });
    res.end(body);
  });
  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== CLOUD_GATEWAY_WS_PATH) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const handled = gateway.handleUpgrade(req, socket, head);
    if (!handled) socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    gateway,
    server,
    logs,
    store,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}${CLOUD_GATEWAY_WS_PATH}`,
    async close() {
      gateway.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function fetchJson(url, { method = 'GET', token, body, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    if (!finalHeaders['Content-Type']) finalHeaders['Content-Type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await fetch(url, { method, headers: finalHeaders, body: payload });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function connectReady(wsUrl, hello, { autoApprove = true } = {}) {
  const device = await openDevice(wsUrl);
  if (autoApprove) device.autoApprove();
  device.send(hello);
  const ready = await device.waitForType('ready');
  return { device, ready };
}

/* ---------------------------------- Тесты ---------------------------------- */

test('v0.21 approval: новый клиент подтверждается, запрос пересылается, разрешение запоминается на 30 дней', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)]), {
      autoApprove: false,
    }));

    const ip = '203.0.113.9';
    const userAgent = 'TestClient/1.0';
    const fingerprint = sha256(`${ip}|${userAgent}`);
    const requestHeaders = {
      'User-Agent': userAgent,
      'X-Forwarded-For': `${ip}, 10.0.0.1`,
    };

    const modelsPromise = fetchJson(`${env.url}/v1/models`, { token: hubKey, headers: requestHeaders });
    const approval = await device.waitForType('approval-request');
    assert.equal(typeof approval.id, 'string');
    assert.ok(approval.id.length > 0);
    assert.equal(approval.keyId, 'hub');
    assert.equal(approval.keyLabel, 'Test key');
    assert.equal(approval.method, 'GET');
    assert.equal(approval.path, '/v1/models');
    assert.deepEqual(approval.client, { ip, userAgent, fingerprint });
    assert.equal(approval.client.ip, ip, 'IP берётся из первого адреса X-Forwarded-For');
    assert.deepEqual(env.gateway.status(), {
      devices: 1, keys: 1, pending: 0, pendingApprovals: 1, approvedClients: 0,
    });

    device.send({ type: 'approval-response', id: approval.id, approved: true });

    const request = await device.waitForType('request');
    assert.equal(request.method, 'GET');
    assert.equal(request.path, '/v1/models');
    assert.equal(request.headers.authorization, `Bearer ${hubKey}`);
    const payload = JSON.stringify({ object: 'list', data: [{ id: 'alpha', object: 'model' }] });
    device.send({
      type: 'response-start',
      id: request.id,
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    device.send({ type: 'response-chunk', id: request.id, data: payload });
    device.send({ type: 'response-end', id: request.id });

    const response = await modelsPromise;
    assert.equal(response.status, 200);
    assert.equal(response.json.data[0].id, 'alpha');
    await waitFor(() => env.gateway.status().pending === 0);
    assert.deepEqual(env.gateway.status(), {
      devices: 1, keys: 1, pending: 0, pendingApprovals: 0, approvedClients: 1,
    });

    // Устройству уходит аудит завершённого запроса.
    const auditFrame = await device.waitForType('audit');
    assert.deepEqual(auditFrame.entry, env.gateway.audit().at(-1));

    // Повторный запрос с тем же fingerprint проходит без подтверждения.
    const secondPromise = fetchJson(`${env.url}/v1/models`, { token: hubKey, headers: requestHeaders });
    const secondRequest = await device.waitForType('request');
    assert.equal(device.approvalRequests.length, 1, 'второй запрос не требует approval');
    device.send({
      type: 'response-start',
      id: secondRequest.id,
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    device.send({ type: 'response-chunk', id: secondRequest.id, data: payload });
    device.send({ type: 'response-end', id: secondRequest.id });
    assert.equal((await secondPromise).status, 200);
    assert.equal(env.gateway.status().approvedClients, 1);

    // Другой fingerprint — новый запрос подтверждения; отказ даёт 403 approval_denied.
    const otherHeaders = { 'User-Agent': 'OtherClient/2.0', 'X-Forwarded-For': '198.51.100.5' };
    const deniedPromise = fetchJson(`${env.url}/v1/models`, { token: hubKey, headers: otherHeaders });
    const deniedApproval = await device.waitForType('approval-request');
    assert.notEqual(deniedApproval.id, approval.id);
    assert.deepEqual(deniedApproval.client, {
      ip: '198.51.100.5',
      userAgent: 'OtherClient/2.0',
      fingerprint: sha256('198.51.100.5|OtherClient/2.0'),
    });
    device.send({ type: 'approval-response', id: deniedApproval.id, approved: false });
    const denied = await deniedPromise;
    assert.equal(denied.status, 403);
    assert.deepEqual(denied.json, {
      error: { message: 'Запрос отклонён на устройстве пользователя', type: 'approval_denied' },
    });
    assert.equal(device.countType('request'), 0, 'отклонённый запрос не пересылается устройству');
    assert.equal(env.gateway.status().approvedClients, 1, 'отказ не запоминается');
    assert.equal(env.gateway.status().pendingApprovals, 0);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 approval: rememberDays ограничивается 90 днями и разрешение истекает', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  let fakeNow = 1_700_000_000_000;
  const env = await startGatewayServer({
    store,
    gatewayOptions: { now: () => fakeNow },
  });
  let device = null;
  try {
    device = await openDevice(env.wsUrl);
    device.autoApprove({ approved: true, rememberDays: 999 }).setAutoResponse();
    device.send(helloFrame(token, 'dev_1', [keyEntry('hub', record)]));
    await device.waitForType('ready');

    const headers = { 'User-Agent': 'ClampClient/1.0', 'X-Forwarded-For': '203.0.113.20' };
    const first = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
    assert.equal(first.status, 200);
    assert.equal(env.gateway.status().approvedClients, 1);
    assert.equal(device.approvalRequests.length, 1);
    assert.equal(device.approvalRequests[0].client.fingerprint, sha256('203.0.113.20|ClampClient/1.0'));

    // 89 дней: ещё действует (clamp от 999 до 90).
    fakeNow += 89 * 24 * 60 * 60 * 1000;
    const second = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
    assert.equal(second.status, 200);
    assert.equal(device.approvalRequests.length, 1, 'разрешение помнится в пределах 90 дней');

    // 91 день: истекло, нужен новый approval.
    fakeNow += 2 * 24 * 60 * 60 * 1000;
    const third = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
    assert.equal(third.status, 200);
    assert.equal(device.approvalRequests.length, 2, 'после истечения требуется повторное подтверждение');

    // rememberDays=0 ограничивается снизу одним днём.
    device.autoApproval.rememberDays = 0;
    const otherHeaders = { 'User-Agent': 'ShortClient/1.0', 'X-Forwarded-For': '203.0.113.20' };
    const shortApproval = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers: otherHeaders });
    assert.equal(shortApproval.status, 200);
    assert.equal(device.approvalRequests.length, 3);
    fakeNow += 12 * 60 * 60 * 1000; // 12 часов — ещё действует
    const stillValid = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers: otherHeaders });
    assert.equal(stillValid.status, 200);
    assert.equal(device.approvalRequests.length, 3);
    fakeNow += 13 * 60 * 60 * 1000; // 25 часов — истекло
    const expired = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers: otherHeaders });
    assert.equal(expired.status, 200);
    assert.equal(device.approvalRequests.length, 4);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 approval: таймаут 60с (тест 150мс) даёт 403 approval_timeout и approval-cancel устройству', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store, gatewayOptions: { approvalTimeoutMs: 150 } });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)]), {
      autoApprove: false,
    }));
    const headers = { 'User-Agent': 'TimeoutClient/1.0', 'X-Forwarded-For': '203.0.113.30' };
    const promise = fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
    const approval = await device.waitForType('approval-request');
    const response = await promise;
    assert.equal(response.status, 403);
    assert.deepEqual(response.json, {
      error: { message: 'Подтверждение на устройстве не получено', type: 'approval_timeout' },
    });
    const cancel = await device.waitForType('approval-cancel', { timeoutMs: 2000 });
    assert.equal(cancel.id, approval.id);
    assert.equal(device.countType('request'), 0, 'запрос не пересылается без подтверждения');
    assert.equal(env.gateway.status().pendingApprovals, 0);
    assert.equal(env.gateway.status().approvedClients, 0);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 approval: approval-cancel от устройства трактуется как отказ', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)]), {
      autoApprove: false,
    }));
    const headers = { 'User-Agent': 'CancelClient/1.0', 'X-Forwarded-For': '203.0.113.31' };
    const promise = fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
    const approval = await device.waitForType('approval-request');
    device.send({ type: 'approval-cancel', id: approval.id });
    const response = await promise;
    assert.equal(response.status, 403);
    assert.equal(response.json.error.type, 'approval_denied');
    assert.equal(env.gateway.status().pendingApprovals, 0);
    assert.equal(device.countType('request'), 0);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 approval: обрыв клиента во время ожидания отправляет approval-cancel и пишет 499 в аудит', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)]), {
      autoApprove: false,
    }));
    const clientReq = http.request(`${env.url}/v1/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${hubKey}`,
        'User-Agent': 'AbortClient/1.0',
        'X-Forwarded-For': '203.0.113.32',
      },
    }, (clientRes) => {
      clientRes.resume();
    });
    clientReq.on('error', () => {});
    clientReq.end();

    const approval = await device.waitForType('approval-request');
    assert.equal(env.gateway.status().pendingApprovals, 1);
    clientReq.destroy();

    const cancel = await device.waitForType('approval-cancel', { timeoutMs: 2000 });
    assert.equal(cancel.id, approval.id);
    await waitFor(() => env.gateway.status().pendingApprovals === 0);
    await waitFor(() => env.gateway.audit().length === 1, { label: 'запись аудита' });
    const entry = env.gateway.audit()[0];
    assert.equal(entry.status, 499);
    assert.equal(entry.approved, false);
    assert.equal(entry.keyId, 'hub');
    assert.equal(entry.fingerprint, sha256('203.0.113.32|AbortClient/1.0'));
    assert.equal(device.countType('request'), 0);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 approval: устройство ответило approved, но соединение умерло — 502', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)]), {
      autoApprove: false,
    }));
    const headers = { 'User-Agent': 'DeadTunnel/1.0', 'X-Forwarded-For': '203.0.113.33' };
    const promise = fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
    const approval = await device.waitForType('approval-request');
    device.send({ type: 'approval-response', id: approval.id, approved: true });
    device.close();
    const response = await promise;
    assert.equal(response.status, 502);
    assert.equal(response.json.error.type, 'gateway_disconnected');
    assert.equal(device.countType('request'), 0);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 rate limit: 429 и Retry-After при превышении лимита запросов по ключу', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = makeFastKeyRecord(hubKey);
  const env = await startGatewayServer({
    store,
    gatewayOptions: { rateLimitPerMinute: 2 },
  });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)])));
    device.setAutoResponse();

    const headers = { 'User-Agent': 'RateClient/1.0', 'X-Forwarded-For': '203.0.113.40' };
    const first = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
    assert.equal(first.status, 200);
    const second = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
    assert.equal(second.status, 200);

    const third = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
    assert.equal(third.status, 429);
    assert.deepEqual(third.json, {
      error: { message: 'Слишком много запросов по ключу, попробуйте позже', type: 'rate_limit_error' },
    });
    const retryAfter = Number(third.headers.get('retry-after'));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1, 'Retry-After в секундах');
    assert.equal(device.countType('request'), 2, 'сверх лимита запрос устройству не пересылается');

    // Лимит не ломает аудит: 429-запросы тоже попадают в буфер без секретов.
    const audit = env.gateway.audit();
    assert.equal(audit.length, 3);
    assert.equal(audit[2].status, 429);
    assert.equal(audit[2].approved, false);
    const auditText = JSON.stringify(audit);
    assert.equal(auditText.includes(hubKey), false);
    assert.equal(auditText.includes('Bearer'), false);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 audit: поля записи, отсутствие Authorization/тела и кольцевой буфер последних 100', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = makeFastKeyRecord(hubKey);
  const env = await startGatewayServer({
    store,
    gatewayOptions: { rateLimitPerMinute: 0 },
  });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)])));
    const marker = 'PROMPT_SECRET_MARKER_42';
    const completion = JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
    });
    device.setAutoResponse(completion);

    const headers = { 'User-Agent': 'AuditClient/1.0', 'X-Forwarded-For': '203.0.113.50' };
    const response = await fetchJson(`${env.url}/v1/chat/completions`, {
      method: 'POST',
      token: hubKey,
      headers,
      body: { model: 'alpha', messages: [{ role: 'user', content: marker }] },
    });
    assert.equal(response.status, 200);

    const audit = env.gateway.audit();
    assert.equal(audit.length, 1);
    const entry = audit[0];
    assert.deepEqual(
      Object.keys(entry).sort(),
      ['approved', 'at', 'bytes', 'durationMs', 'fingerprint', 'ip', 'keyId', 'keyLabel', 'method', 'path', 'status'].sort(),
    );
    assert.equal(entry.keyId, 'hub');
    assert.equal(entry.keyLabel, 'Test key');
    assert.equal(entry.fingerprint, sha256('203.0.113.50|AuditClient/1.0'));
    assert.equal(entry.ip, '203.0.113.50');
    assert.equal(entry.method, 'POST');
    assert.equal(entry.path, '/v1/chat/completions');
    assert.equal(entry.status, 200);
    assert.equal(entry.bytes, Buffer.byteLength(completion, 'utf8'));
    assert.equal(entry.approved, true);
    assert.ok(Number.isFinite(entry.at) && entry.at > 0);
    assert.ok(Number.isFinite(entry.durationMs) && entry.durationMs >= 0);

    const auditText = JSON.stringify(audit);
    assert.equal(auditText.includes(hubKey), false, 'BYOK-ключ не попадает в аудит');
    assert.equal(auditText.includes('Bearer'), false, 'Authorization не попадает в аудит');
    assert.equal(auditText.includes(marker), false, 'тело запроса не попадает в аудит');
    assert.equal(auditText.includes('authorization'), false);

    const auditFrame = await device.waitForType('audit');
    assert.deepEqual(auditFrame.entry, entry);

    // Кольцевой буфер хранит только последние 100 записей.
    for (let i = 0; i < 104; i += 1) {
      const res = await fetchJson(`${env.url}/v1/models`, { token: hubKey, headers });
      assert.equal(res.status, 200);
    }
    const capped = env.gateway.audit();
    assert.equal(capped.length, 100);
    assert.equal(capped.at(-1).path, '/v1/models');
    assert.equal(JSON.stringify(capped).includes(hubKey), false);
    assert.equal(JSON.stringify(capped).includes(marker), false);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 keys: отзыв ключа через keys даёт 401, офлайн-устройство с известным ключом — 503', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  store.addDevice('acc_1', 'dev_2');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const hubRecord = createHubKeyRecord(hubKey);
  const teamKey = generateHubKey();
  const teamRecord = createHubKeyRecord(teamKey);
  const personalKey = generateHubKey();
  const personalRecord = createHubKeyRecord(personalKey);
  const env = await startGatewayServer({ store });
  const devices = [];
  try {
    const first = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [
      keyEntry('hub', hubRecord),
      keyEntry('team_1', teamRecord, { kind: 'team', label: 'Команда', teamId: 'team_12345678' }),
    ]));
    devices.push(first.device);
    const second = await connectReady(env.wsUrl, helloFrame(token, 'dev_2', [
      keyEntry('team_1', teamRecord, { kind: 'team', label: 'Команда', teamId: 'team_12345678' }),
      keyEntry('personal_1', personalRecord, { kind: 'personal', label: 'Личный' }),
    ]), { autoApprove: false });
    devices.push(second.device);
    assert.deepEqual(env.gateway.status(), {
      devices: 2, keys: 3, pending: 0, pendingApprovals: 0, approvedClients: 0,
    });

    // Второе устройство уходит офлайн: его личный ключ остаётся известным (503, не 401).
    second.device.close();
    await waitFor(() => env.gateway.status().devices === 1);
    const offlinePersonal = await fetchJson(`${env.url}/v1/models`, { token: personalKey });
    assert.equal(offlinePersonal.status, 503);
    assert.equal(offlinePersonal.json.error.type, 'gateway_offline');

    // Первое устройство убирает командный ключ из keys — ключ отзывается целиком,
    // даже если офлайн-устройство раньше его знало: теперь 401.
    first.device.send({ type: 'keys', keys: [keyEntry('hub', hubRecord)] });
    first.device.send({ type: 'ping' });
    assert.equal((await first.device.waitForType('pong')).type, 'pong');
    assert.deepEqual(env.gateway.status(), {
      devices: 1, keys: 2, pending: 0, pendingApprovals: 0, approvedClients: 0,
    });
    const revoked = await fetchJson(`${env.url}/v1/models`, { token: teamKey });
    assert.equal(revoked.status, 401);
    assert.equal(revoked.json.error.type, 'authentication_error');

    // Оставшийся ключ работает (первый запрос — с подтверждением нового клиента).
    first.device.setAutoResponse();
    const hubResponse = await fetchJson(`${env.url}/v1/models`, {
      token: hubKey,
      headers: { 'User-Agent': 'KeysClient/1.0', 'X-Forwarded-For': '203.0.113.60' },
    });
    assert.equal(hubResponse.status, 200);

    // Первое устройство тоже уходит офлайн: известные ключи дают 503.
    first.device.close();
    await waitFor(() => env.gateway.status().devices === 0);
    const offlineHub = await fetchJson(`${env.url}/v1/models`, { token: hubKey });
    assert.equal(offlineHub.status, 503);
    assert.equal(offlineHub.json.error.type, 'gateway_offline');
    assert.equal(offlineHub.json.error.message, GATEWAY_OFFLINE_MESSAGE);
    const offlinePersonalAgain = await fetchJson(`${env.url}/v1/models`, { token: personalKey });
    assert.equal(offlinePersonalAgain.status, 503);
    const revokedAgain = await fetchJson(`${env.url}/v1/models`, { token: teamKey });
    assert.equal(revokedAgain.status, 401);
  } finally {
    for (const device of devices) device.close();
    await env.close();
  }
});
