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

/** Fake-хранилище аккаунтов: auth() бросает ошибку для неизвестного токена, как CloudStore. */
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
    this.approvalRequests = [];
    ws.onMessage((text) => this._onMessage(text));
    ws.onClose(() => {
      this.closed = true;
      for (const resolve of this.closeWaiters.splice(0)) resolve();
    });
  }

  /** Автоматически подтверждать approval-request (для старых сценариев). */
  autoApprove({ approved = true, rememberDays = 30 } = {}) {
    this.autoApproval = { approved, rememberDays };
    return this;
  }

  _onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      msg = { type: '__raw__', raw: text };
    }
    if (this.autoApproval && msg.type === 'approval-request') {
      this.approvalRequests.push(msg);
      try {
        this.send({
          type: 'approval-response',
          id: msg.id,
          approved: this.autoApproval.approved,
          rememberDays: this.autoApproval.rememberDays,
        });
      } catch {
        // сокет уже закрыт — тест сам сообщит об ошибке ожидания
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

  hasType(type) {
    return this.messages.some((msg) => msg.type === type);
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

/** Подключить устройство, отправить hello и дождаться ready. */
async function connectReady(wsUrl, hello, { autoApprove = true } = {}) {
  const device = await openDevice(wsUrl);
  if (autoApprove) device.autoApprove();
  device.send(hello);
  const ready = await device.waitForType('ready');
  return { device, ready };
}

function statusWith(devices, keys, pending, { pendingApprovals = 0, approvedClients = 0 } = {}) {
  return { devices, keys, pending, pendingApprovals, approvedClients };
}

/* ---------------------------------- Тесты ---------------------------------- */

test('v0.21 cloud gateway: hello проверяет токен и устройство, status без секретов, keys обновляют хеши', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const hubRecord = createHubKeyRecord(hubKey);
  const teamKey = generateHubKey();
  const teamRecord = createHubKeyRecord(teamKey);
  const env = await startGatewayServer({ store });
  const devices = [];
  try {
    const d1 = await openDevice(env.wsUrl);
    devices.push(d1);
    d1.send(helloFrame(token, 'dev_1', [
      keyEntry('hub', hubRecord, { label: 'Ключ хаба' }),
      keyEntry('team_1', teamRecord, { kind: 'team', label: 'Команда', teamId: 'team_12345678' }),
    ], { deviceName: 'MacBook', platform: 'darwin' }));
    const ready1 = await d1.waitForType('ready');
    assert.deepEqual(ready1, { type: 'ready', accountId: 'acc_1', deviceId: 'dev_1' });
    assert.deepEqual(env.gateway.status(), statusWith(1, 2, 0));
    assert.equal(JSON.stringify(env.gateway.status()).includes(hubKey), false, 'status без секретов');

    // Сессия, привязанная к deviceId, допускается даже без записи в списке устройств.
    const boundToken = store.addSession('acc_2', { deviceId: 'dev_bound' });
    const d2 = await openDevice(env.wsUrl);
    devices.push(d2);
    d2.send(helloFrame(boundToken, 'dev_bound', [keyEntry('hub', hubRecord)]));
    const ready2 = await d2.waitForType('ready');
    assert.equal(ready2.accountId, 'acc_2');
    assert.equal(ready2.deviceId, 'dev_bound');
    assert.deepEqual(env.gateway.status(), statusWith(2, 2, 0));

    // keys обновляет набор хешей: командный ключ снимается.
    d1.send({ type: 'keys', keys: [keyEntry('hub', hubRecord)] });
    d1.send({ type: 'ping' });
    assert.equal((await d1.waitForType('pong')).type, 'pong');
    assert.deepEqual(env.gateway.status(), statusWith(2, 1, 0));
    const removedKey = await fetchJson(`${env.url}/v1/models`, { token: teamKey });
    assert.equal(removedKey.status, 401);
    assert.equal(removedKey.json.error.type, 'authentication_error');

    // Отозванное устройство не допускается.
    store.addDevice('acc_1', 'dev_revoked', { revoked: true });
    const d3 = await openDevice(env.wsUrl);
    devices.push(d3);
    d3.send(helloFrame(token, 'dev_revoked', []));
    const revokedError = await d3.waitForType('error');
    assert.equal(revokedError.code, 'DEVICE_FORBIDDEN');
    await d3.waitClosed();

    // Чужое устройство не допускается.
    const d4 = await openDevice(env.wsUrl);
    devices.push(d4);
    d4.send(helloFrame(boundToken, 'dev_1', []));
    const foreignError = await d4.waitForType('error');
    assert.equal(foreignError.code, 'DEVICE_FORBIDDEN');
    await d4.waitClosed();
  } finally {
    for (const device of devices) device.close();
    await env.close();
  }
});

test('v0.21 cloud gateway: неавторизованный hello и таймаут hello закрывают туннель', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const env = await startGatewayServer({ store, gatewayOptions: { helloTimeoutMs: 150 } });
  const devices = [];
  try {
    const badToken = `byokcloud_${'0'.repeat(64)}`;
    const bad = await openDevice(env.wsUrl);
    devices.push(bad);
    bad.send(helloFrame(badToken, 'dev_1', []));
    const authError = await bad.waitForType('error');
    assert.equal(authError.code, 'AUTH_INVALID');
    assert.equal(JSON.stringify(authError).includes(badToken), false, 'токен не возвращается в ошибке');
    await bad.waitClosed();
    assert.equal(JSON.stringify(env.logs).includes(badToken), false, 'токен не попадает в лог');

    const silent = await openDevice(env.wsUrl);
    devices.push(silent);
    const timeoutError = await silent.waitForType('error', { timeoutMs: 2000 });
    assert.equal(timeoutError.code, 'HELLO_TIMEOUT');
    await silent.waitClosed();
    assert.deepEqual(env.gateway.status(), statusWith(0, 0, 0));

    // hello первым кадром обязателен.
    const wrongFirst = await openDevice(env.wsUrl);
    devices.push(wrongFirst);
    wrongFirst.send({ type: 'ping' });
    const firstError = await wrongFirst.waitForType('error');
    assert.equal(firstError.code, 'HELLO_REQUIRED');
    await wrongFirst.waitClosed();
  } finally {
    for (const device of devices) device.close();
    await env.close();
  }
});

test('v0.21 cloud gateway: /v1/models и /v1/chat/completions пересылаются устройству, ответы и ошибки OpenAI-формата', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)])));

    // GET /v1/models
    const modelsPromise = fetchJson(`${env.url}/v1/models?limit=5`, {
      token: hubKey,
      headers: { 'X-Client': 'test' },
    });
    const modelsRequest = await device.waitForType('request');
    assert.equal(modelsRequest.method, 'GET');
    assert.equal(modelsRequest.path, '/v1/models?limit=5');
    assert.equal(modelsRequest.headers.authorization, `Bearer ${hubKey}`);
    assert.equal(modelsRequest.headers['x-client'], 'test');
    assert.equal('connection' in modelsRequest.headers, false, 'hop-by-hop заголовок отброшен');
    assert.equal('host' in modelsRequest.headers, false, 'host отброшен');
    assert.equal('content-length' in modelsRequest.headers, false, 'content-length отброшен');
    assert.equal(modelsRequest.body, '');

    const modelsPayload = JSON.stringify({
      object: 'list',
      data: [{ id: 'alpha', object: 'model', owned_by: 'mock' }],
    });
    device.send({
      type: 'response-start',
      id: modelsRequest.id,
      status: 200,
      headers: {
        'content-type': 'application/json',
        'content-length': '9999',
        connection: 'close',
        'x-custom': 'yes',
      },
    });
    device.send({ type: 'response-chunk', id: modelsRequest.id, data: modelsPayload.slice(0, 22) });
    device.send({ type: 'response-chunk', id: modelsRequest.id, data: modelsPayload.slice(22) });
    device.send({ type: 'response-end', id: modelsRequest.id });

    const modelsResponse = await modelsPromise;
    assert.equal(modelsResponse.status, 200);
    assert.equal(modelsResponse.headers.get('content-type'), 'application/json');
    assert.equal(modelsResponse.headers.get('content-length'), null, 'ложный content-length не пересылается');
    assert.equal(modelsResponse.json.object, 'list');
    assert.equal(modelsResponse.json.data[0].id, 'alpha');

    // POST /v1/chat/completions (не-stream)
    const promptMarker = 'PROMPT_MARKER_секретный_текст_12345';
    const chatPromise = fetchJson(`${env.url}/v1/chat/completions`, {
      method: 'POST',
      token: hubKey,
      body: { model: 'alpha', stream: false, messages: [{ role: 'user', content: promptMarker }] },
    });
    const chatRequest = await device.waitForType('request');
    assert.equal(chatRequest.method, 'POST');
    assert.equal(chatRequest.path, '/v1/chat/completions');
    assert.equal(chatRequest.headers.authorization, `Bearer ${hubKey}`);
    assert.ok(String(chatRequest.headers['content-type']).includes('application/json'));
    const parsedBody = JSON.parse(chatRequest.body);
    assert.equal(parsedBody.model, 'alpha');
    assert.equal(parsedBody.stream, false);
    assert.equal(parsedBody.messages[0].content, promptMarker);

    const completionPayload = JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: 'alpha',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Привет из устройства' }, finish_reason: 'stop' }],
    });
    device.send({ type: 'response-start', id: chatRequest.id, status: 200, headers: { 'content-type': 'application/json' } });
    device.send({ type: 'response-chunk', id: chatRequest.id, data: completionPayload });
    device.send({ type: 'response-end', id: chatRequest.id });
    const chatResponse = await chatPromise;
    assert.equal(chatResponse.status, 200);
    assert.equal(chatResponse.json.choices[0].message.content, 'Привет из устройства');

    // Ошибка устройства -> статус и JSON OpenAI-формата.
    const errorPromise = fetchJson(`${env.url}/v1/chat/completions`, {
      method: 'POST',
      token: hubKey,
      body: { model: 'alpha', stream: false, messages: [] },
    });
    const errorRequest = await device.waitForType('request');
    device.send({
      type: 'error',
      id: errorRequest.id,
      status: 429,
      code: 'rate_limit_error',
      message: 'Лимит провайдера',
    });
    const errorResponse = await errorPromise;
    assert.equal(errorResponse.status, 429);
    assert.equal(errorResponse.json.error.type, 'rate_limit_error');
    assert.equal(errorResponse.json.error.message, 'Лимит провайдера');

    await waitFor(() => env.gateway.status().pending === 0);
    assert.deepEqual(env.gateway.status(), statusWith(1, 1, 0, { approvedClients: 1 }));

    // В лог не попадают ключ, облачный токен, тело запроса и Authorization.
    const logText = JSON.stringify(env.logs);
    assert.equal(logText.includes(hubKey), false, 'BYOK-ключ не попадает в лог');
    assert.equal(logText.includes(token), false, 'облачный токен не попадает в лог');
    assert.equal(logText.includes(promptMarker), false, 'тело запроса не попадает в лог');
    assert.equal(logText.includes('Bearer'), false, 'заголовок Authorization не попадает в лог');
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 cloud gateway: SSE-ответ стримится чанками без буферизации', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)])));

    const chatPromise = fetch(`${env.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hubKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'alpha', stream: true, messages: [{ role: 'user', content: 'привет' }] }),
    });
    const request = await device.waitForType('request');
    const chunk1 = 'data: {"id":"cmpl","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n';
    const chunk2 = 'data: {"id":"cmpl","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n';
    const doneChunk = 'data: [DONE]\n\n';

    device.send({
      type: 'response-start',
      id: request.id,
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
    });
    device.send({ type: 'response-chunk', id: request.id, data: chunk1 });

    const response = await chatPromise;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    const first = await Promise.race([
      reader.read(),
      sleep(1500).then(() => ({ timeout: true })),
    ]);
    assert.ok(!first.timeout, 'первый SSE-чанк должен прийти до завершения ответа');
    let text = decoder.decode(first.value, { stream: true });
    assert.ok(text.includes('"Hel"'));

    // Остаток отправляем только после того, как клиент получил первый чанк:
    // так тест доказывает отсутствие буферизации до response-end.
    device.send({ type: 'response-chunk', id: request.id, data: chunk2 });
    device.send({ type: 'response-chunk', id: request.id, data: doneChunk });
    device.send({ type: 'response-end', id: request.id });

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    assert.equal(text, chunk1 + chunk2 + doneChunk);
    await waitFor(() => env.gateway.status().pending === 0);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 cloud gateway: 401 для неизвестного ключа, 503 для офлайн-устройства, 404/405 для чужих путей', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)])));

    const unknownKey = `byokdock_${crypto.randomBytes(32).toString('base64url')}`;
    let response = await fetchJson(`${env.url}/v1/models`, { token: unknownKey });
    assert.equal(response.status, 401);
    assert.equal(response.json.error.type, 'authentication_error');
    assert.equal(typeof response.json.error.message, 'string');

    response = await fetchJson(`${env.url}/v1/models`);
    assert.equal(response.status, 401);
    assert.equal(response.json.error.type, 'authentication_error');

    for (const path of ['/v1/unknown', '/health', '/v1/gateway/ws']) {
      const foreign = await fetch(`${env.url}${path}`);
      assert.equal(foreign.status, 404, `чужой путь ${path} -> 404`);
      await foreign.text();
    }

    response = await fetchJson(`${env.url}/v1/models`, { method: 'POST', body: {} });
    assert.equal(response.status, 405);
    assert.equal(response.json.error.type, 'invalid_request_error');

    response = await fetchJson(`${env.url}/v1/chat/completions`, { method: 'GET' });
    assert.equal(response.status, 405);

    // Устройство уходит офлайн: хеш остаётся известен, поэтому 503, а не 401.
    device.close();
    await waitFor(() => env.gateway.status().devices === 0);
    assert.deepEqual(env.gateway.status(), statusWith(0, 1, 0));

    response = await fetchJson(`${env.url}/v1/models`, { token: hubKey });
    assert.equal(response.status, 503);
    assert.equal(response.json.error.type, 'gateway_offline');
    assert.equal(response.json.error.message, GATEWAY_OFFLINE_MESSAGE);
    assert.equal(
      response.json.error.message,
      'Устройство выключено или не в сети - включите его, чтобы облачный шлюз мог передать запрос локальному BYOK Dock.',
    );

    // Неизвестный ключ по-прежнему 401.
    response = await fetchJson(`${env.url}/v1/models`, { token: unknownKey });
    assert.equal(response.status, 401);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 cloud gateway: обрыв клиента отправляет cancel устройству и очищает pending', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)])));

    const requestPromise = device.waitForType('request');
    let gotFirstChunk;
    const firstChunk = new Promise((resolve) => {
      gotFirstChunk = resolve;
    });
    const clientReq = http.request(`${env.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hubKey}`,
        'Content-Type': 'application/json',
      },
    }, (clientRes) => {
      clientRes.on('error', () => {});
      clientRes.once('data', () => {
        gotFirstChunk();
        // Клиент получил первый чанк и оборвал соединение.
        clientReq.destroy();
      });
    });
    clientReq.on('error', () => {});
    clientReq.end(JSON.stringify({ model: 'alpha', stream: true, messages: [] }));

    const request = await requestPromise;
    device.send({
      type: 'response-start',
      id: request.id,
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    device.send({
      type: 'response-chunk',
      id: request.id,
      data: 'data: {"id":"c","choices":[{"index":0,"delta":{"content":"x"}}]}\n\n',
    });
    await Promise.race([
      firstChunk,
      sleep(2000).then(() => {
        throw new Error('Клиент не получил первый SSE-чанк');
      }),
    ]);

    const cancel = await device.waitForType('cancel', { timeoutMs: 2000 });
    assert.equal(cancel.id, request.id);
    await waitFor(() => env.gateway.status().pending === 0);
    assert.deepEqual(env.gateway.status(), statusWith(1, 1, 0, { approvedClients: 1 }));

    // Отмена не рвёт туннель: следующий запрос обслуживается.
    const nextPromise = fetchJson(`${env.url}/v1/models`, { token: hubKey });
    const nextRequest = await device.waitForType('request');
    device.send({
      type: 'response-start',
      id: nextRequest.id,
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    device.send({ type: 'response-chunk', id: nextRequest.id, data: '{"object":"list","data":[]}' });
    device.send({ type: 'response-end', id: nextRequest.id });
    assert.equal((await nextPromise).status, 200);
  } finally {
    device?.close();
    await env.close();
  }
});

test('v0.21 cloud gateway: при нескольких онлайн-туннелях с одним ключом выбирается самый свежий', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  store.addDevice('acc_1', 'dev_2');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({ store });
  const devices = [];
  try {
    const first = await openDevice(env.wsUrl);
    first.autoApprove();
    devices.push(first);
    first.send(helloFrame(token, 'dev_1', [keyEntry('hub', record)]));
    await first.waitForType('ready');

    const second = await openDevice(env.wsUrl);
    second.autoApprove();
    devices.push(second);
    second.send(helloFrame(token, 'dev_2', [keyEntry('hub', record)]));
    await second.waitForType('ready');
    assert.deepEqual(env.gateway.status(), statusWith(2, 1, 0));

    const firstCall = fetchJson(`${env.url}/v1/models`, { token: hubKey });
    const requestSecond = await second.waitForType('request');
    assert.equal(first.hasType('request'), false, 'свежий туннель получает запрос первым');
    second.send({
      type: 'response-start',
      id: requestSecond.id,
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    second.send({ type: 'response-chunk', id: requestSecond.id, data: '{"object":"list","data":[]}' });
    second.send({ type: 'response-end', id: requestSecond.id });
    assert.equal((await firstCall).status, 200);

    second.close();
    await waitFor(() => env.gateway.status().devices === 1);

    const secondCall = fetchJson(`${env.url}/v1/models`, { token: hubKey });
    const requestFirst = await first.waitForType('request');
    first.send({
      type: 'response-start',
      id: requestFirst.id,
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    first.send({ type: 'response-chunk', id: requestFirst.id, data: '{"object":"list","data":[]}' });
    first.send({ type: 'response-end', id: requestFirst.id });
    assert.equal((await secondCall).status, 200);
  } finally {
    for (const device of devices) device.close();
    await env.close();
  }
});

test('v0.21 cloud gateway: лимит тела, лимит pending и таймаут запроса с cancel устройству', async () => {
  const store = makeStore();
  store.addDevice('acc_1', 'dev_1');
  const token = store.addSession('acc_1');
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const env = await startGatewayServer({
    store,
    gatewayOptions: { maxBodyBytes: 120, maxPending: 1, requestTimeoutMs: 800 },
  });
  let device = null;
  try {
    ({ device } = await connectReady(env.wsUrl, helloFrame(token, 'dev_1', [keyEntry('hub', record)])));

    const tooLarge = await fetchJson(`${env.url}/v1/chat/completions`, {
      method: 'POST',
      token: hubKey,
      body: { model: 'alpha', messages: [{ role: 'user', content: 'x'.repeat(500) }] },
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.error.type, 'invalid_request_error');
    assert.equal(device.hasType('request'), false, 'слишком большой запрос не пересылается устройству');

    // Первый запрос занимает единственный pending-слот.
    const firstPromise = fetchJson(`${env.url}/v1/models`, { token: hubKey });
    const firstRequest = await device.waitForType('request');

    const second = await fetchJson(`${env.url}/v1/models`, { token: hubKey });
    assert.equal(second.status, 429);
    assert.equal(second.json.error.type, 'rate_limit_error');

    // Устройство молчит -> таймаут 504 и cancel устройству.
    const timedOut = await firstPromise;
    assert.equal(timedOut.status, 504);
    assert.equal(timedOut.json.error.type, 'gateway_timeout');
    const cancel = await device.waitForType('cancel', { timeoutMs: 2000 });
    assert.equal(cancel.id, firstRequest.id);
    await waitFor(() => env.gateway.status().pending === 0);
    assert.deepEqual(env.gateway.status(), statusWith(1, 1, 0, { approvedClients: 1 }));
  } finally {
    device?.close();
    await env.close();
  }
});
