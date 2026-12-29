import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startCloudServer } from '../sync-server/server.mjs';
import { CloudClient, CloudClientError } from '../src/cloud-client.mjs';
import { CloudGatewayAgent } from '../src/cloud-gateway-agent.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { acceptWebSocket } from '../src/relay-ws.mjs';
import { makeTempHome, removeDir, requestJson, sleep, startGateway } from './helpers.mjs';

const DEVICE_ID = `dev_${'a'.repeat(16)}`;
const TEAM_ID = `team_${'b'.repeat(16)}`;
const KDF = { name: 'scrypt', N: 16384, r: 8, p: 1, keyLen: 64 };

function fakeHash(seed) {
  return { keyHash: seed.repeat(64), keySalt: seed.repeat(16), keyKdf: { ...KDF } };
}

function writeGatewayKeysHome(home, hubRecord) {
  const t = '2026-12-28T12:00:00.000Z';
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    version: '0.23.1', createdAt: t,
    keyHash: hubRecord.keyHash, keySalt: hubRecord.keySalt, keyKdf: hubRecord.keyKdf,
    modelDisplayMode: 'plain', providers: {},
  }, null, 2), { mode: 0o600 });
  fs.writeFileSync(path.join(home, 'team-keys.json'), JSON.stringify({
    schemaVersion: 2,
    keys: {
      key_1111111111111111: {
        id: 'key_1111111111111111', teamId: TEAM_ID, type: 'team', label: 'Командный ключ',
        deviceId: null, createdBy: DEVICE_ID, createdAt: t, version: 1, revokedAt: null,
        hash: fakeHash('12'), secretKey: 'byokdock_secret_team_should_not_leak',
      },
    },
  }, null, 2), { mode: 0o600 });
  fs.writeFileSync(path.join(home, 'personal-keys.json'), JSON.stringify({
    schemaVersion: 1,
    keys: {
      key_2222222222222222: {
        id: 'key_2222222222222222', type: 'personal-outside', label: 'Личный ключ',
        deviceId: DEVICE_ID, createdBy: DEVICE_ID, createdAt: t, version: 1,
        revokedAt: null, revokedReason: null, replacedBy: null,
        hash: fakeHash('56'), secretKey: 'byokdock_secret_personal_should_not_leak',
      },
    },
  }, null, 2), { mode: 0o600 });
}

async function waitFor(fn, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await sleep(30);
  }
  throw new Error('timeout');
}

/** Минимальный фейковый WSS-шлюз: hello -> ready, шлёт approval/audit, собирает кадры устройства. */
async function startFakeGateway() {
  const state = { frames: [], conn: null };
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url || !req.url.startsWith('/v1/gateway/ws')) {
      socket.destroy();
      return;
    }
    let conn = null;
    conn = acceptWebSocket(req, socket, head, {
      onMessage: (text) => {
        let msg;
        try { msg = JSON.parse(text); } catch { return; }
        state.frames.push(msg);
        if (msg.type === 'hello' && conn) conn.send(JSON.stringify({ type: 'ready' }));
      },
      onClose: () => {
        if (state.conn === conn) state.conn = null;
      },
    });
    if (conn) state.conn = conn;
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    frames: state.frames,
    send(frame) {
      return state.conn ? state.conn.send(JSON.stringify(frame)) : false;
    },
    async close() {
      try { state.conn?.close(); } catch { /* ignore */ }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test('cloud gateway v0.21: VPS-сервер + агент устройства + локальный шлюз (models, chat, SSE)', async () => {
  const cloudDir = makeTempHome('byokdock-v021-cloud-');
  const deviceHome = makeTempHome('byokdock-v021-device-');
  const hubKey = generateHubKey();
  const hub = createHubKeyRecord(hubKey);
  fs.writeFileSync(`${deviceHome}/config.json`, JSON.stringify({
    version: '0.23.1', createdAt: '2026-12-28T12:00:00.000Z',
    keyHash: hub.keyHash, keySalt: hub.keySalt, keyKdf: hub.keyKdf,
    modelDisplayMode: 'plain', providers: {},
  }, null, 2), { mode: 0o600 });

  let authSeen = null;
  let sseMode = false;
  const local = http.createServer((req, res) => {
    authSeen = req.headers.authorization || null;
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions' && sseMode) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.write('data: {"choices":[{"delta":{"content":"Привет"}}]}\n\n');
      setTimeout(() => { res.write('data: {"choices":[{"delta":{"content":", мир"}}]}\n\n'); res.write('data: [DONE]\n\n'); res.end(); }, 30);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
  const localPort = local.address().port;
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: cloudDir, log: () => {} });
  const cloudUrl = `http://127.0.0.1:${port}`;
  let agent = null;
  try {
    const client = new CloudClient({ home: deviceHome, serverUrl: cloudUrl });
    await client.register({ nick: 'Gateway_Test_21', password: 'password-one', passwordConfirm: 'password-one' });
    const deviceId = client.status().device.deviceId;
    assert.ok(deviceId);
    agent = new CloudGatewayAgent({ home: deviceHome, port: localPort, serverUrl: cloudUrl });
    agent.start();
    await waitFor(() => agent.status().connected, 6000);
    assert.equal(agent.status().keys >= 1, true);

    const modelsPromise = fetch(`${cloudUrl}/v1/models`, { headers: { Authorization: `Bearer ${hubKey}` } });
    // Новый клиент требует подтверждения на устройстве: заявка приходит агенту.
    const approval = await waitFor(() => agent.pendingApprovals()[0] || null, 3000);
    assert.equal(approval.keyId, 'hub');
    assert.equal(approval.keyLabel, 'Ключ хаба');
    assert.equal(approval.method, 'GET');
    assert.equal(approval.path, '/v1/models');
    assert.equal(typeof approval.client.ip, 'string');
    assert.equal(approval.client.fingerprint.length, 64);
    assert.equal(agent.respondApproval(approval.id, true, { rememberDays: 7 }), true);
    const modelsRes = await modelsPromise;
    assert.equal(modelsRes.status, 200);
    assert.equal(agent.pendingApprovals().length, 0);
    const models = await modelsRes.json();
    assert.equal(models.data[0].id, 'mock-model');
    assert.equal(authSeen, `Bearer ${hubKey}`, 'BYOK-ключ передан локальному шлюзу');

    sseMode = true;
    const chatRes = await fetch(`${cloudUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hubKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'Привет' }], stream: true }),
    });
    assert.equal(chatRes.status, 200);
    const sse = await chatRes.text();
    assert.match(sse, /Привет/);
    assert.match(sse, /\[DONE\]/);

    // Аудит запросов приходит устройству и не содержит сырых ключей.
    await waitFor(() => agent.audit().some((entry) => entry.path === '/v1/models' && entry.status === 200), 3000);
    const auditEntry = agent.audit().find((entry) => entry.path === '/v1/models');
    assert.equal(auditEntry.keyId, 'hub');
    assert.equal(auditEntry.approved, true);
    assert.equal(JSON.stringify(agent.audit()).includes(hubKey), false, 'сырой ключ не в аудите');

    assert.equal(server.gateway.status().devices, 1);
    assert.equal(server.gateway.status().pending, 0);
    const cloudRaw = fs.existsSync(`${cloudDir}/sync.db`) ? fs.readFileSync(`${cloudDir}/sync.db`) : Buffer.alloc(0);
    assert.equal(cloudRaw.includes(Buffer.from(hubKey)), false, 'сырой BYOK-ключ не сохранён в облачной БД');
  } finally {
    if (agent) agent.stop();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => local.close(resolve));
    removeDir(deviceHome);
    removeDir(cloudDir);
  }
});

test('cloud gateway v0.21: локальный API /api/cloud/gateway включает и выключает агент', async () => {
  const old = process.env.BYOKDOCK_CLOUD_URL;
  const cloudDir = makeTempHome('byokdock-v021-cloud-api-');
  const home = makeTempHome('byokdock-v021-api-home-');
  const hubKey = generateHubKey();
  const hub = createHubKeyRecord(hubKey);
  fs.writeFileSync(`${home}/config.json`, JSON.stringify({
    version: '0.23.1', createdAt: '2026-12-28T12:00:00.000Z',
    keyHash: hub.keyHash, keySalt: hub.keySalt, keyKdf: hub.keyKdf,
    modelDisplayMode: 'plain', providers: {},
  }, null, 2), { mode: 0o600 });
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: cloudDir, log: () => {} });
  const cloudUrl = `http://127.0.0.1:${port}`;
  let gateway = null;
  try {
    process.env.BYOKDOCK_CLOUD_URL = cloudUrl;
    gateway = await startGateway({
      config: { version: '0.23.1', providers: {} },
      keys: {},
      authRecord: hub,
      usageHome: home,
    });
    const reg = await requestJson(`${gateway.url}/api/cloud/register`, {
      token: hubKey, method: 'POST', body: { nick: 'Gateway_Local_21', password: 'password-one', passwordConfirm: 'password-one' },
    });
    assert.equal(reg.status, 201);
    const initial = await requestJson(`${gateway.url}/api/cloud/gateway`, { token: hubKey });
    assert.equal(initial.status, 200);
    assert.equal(initial.json.enabled, false);
    assert.equal(initial.json.connected, false);

    const on = await requestJson(`${gateway.url}/api/cloud/gateway`, { token: hubKey, method: 'POST', body: { enabled: true } });
    assert.equal(on.status, 200);
    assert.equal(on.json.enabled, true);
    let status = on.json;
    const started = Date.now();
    while (!status.connected && Date.now() - started < 5000) {
      await sleep(40);
      status = (await requestJson(`${gateway.url}/api/cloud/gateway`, { token: hubKey })).json;
    }
    assert.equal(status.connected, true, 'агент подключился к VPS-шлюзу');
    assert.ok(status.keys >= 1);

    const off = await requestJson(`${gateway.url}/api/cloud/gateway`, { token: hubKey, method: 'POST', body: { enabled: false } });
    assert.equal(off.status, 200);
    assert.equal(off.json.enabled, false);
  } finally {
    if (old === undefined) delete process.env.BYOKDOCK_CLOUD_URL; else process.env.BYOKDOCK_CLOUD_URL = old;
    if (gateway) await gateway.close();
    await new Promise((resolve) => server.close(resolve));
    removeDir(home);
    removeDir(cloudDir);
  }
});

test('cloud gateway v0.21: локальный API — approvals, audit и выбор ключей (allowlist)', async () => {
  const home = makeTempHome('byokdock-v021-gateway-api-');
  const hubKey = generateHubKey();
  const hub = createHubKeyRecord(hubKey);
  writeGatewayKeysHome(home, hub);
  const fake = await startFakeGateway();
  fs.writeFileSync(path.join(home, 'cloud.json'), JSON.stringify({
    schemaVersion: 1,
    serverUrl: fake.url,
    token: 'cloud-session-token-local',
    account: { id: 'acc_local_21', nick: 'Local_Gateway' },
    gatewayEnabled: true,
    gatewayKeyIds: null,
  }, null, 2), { mode: 0o600 });
  let gateway = null;
  try {
    gateway = await startGateway({
      config: { version: '0.23.1', providers: {} },
      keys: {},
      authRecord: hub,
      usageHome: home,
    });
    // Агент стартует сам (gatewayEnabled:true) и подключается к шлюзу.
    await waitFor(() => fake.frames.some((frame) => frame.type === 'hello'), 5000);
    const hello = fake.frames.find((frame) => frame.type === 'hello');
    assert.deepEqual(
      hello.keys.map((key) => key.keyId).sort(),
      ['hub', 'key_1111111111111111', 'key_2222222222222222'].sort(),
      'без gatewayKeyIds разрешены все активные ключи',
    );

    let status = null;
    await waitFor(async () => {
      status = (await requestJson(`${gateway.url}/api/cloud/gateway`, { token: hubKey })).json;
      return Boolean(status && status.connected);
    }, 5000);

    assert.equal(status.enabled, true);
    assert.deepEqual(status.approvals, []);
    assert.deepEqual(status.audit, []);
    assert.equal(status.gatewayKeyIds, null);
    assert.equal(status.keys, 3);
    assert.equal(status.availableKeys.length, 3);
    assert.equal(status.availableKeys.every((key) => key.allowed), true, 'без allowlist разрешены все активные ключи');
    assert.deepEqual(status.availableKeys.find((key) => key.keyId === 'hub'), {
      keyId: 'hub', label: 'Ключ хаба', kind: 'hub', teamId: null, allowed: true,
    });
    for (const key of status.availableKeys) {
      assert.deepEqual(Object.keys(key).sort(), ['allowed', 'keyId', 'kind', 'label', 'teamId']);
    }

    // approval-request от шлюза виден в локальном API.
    fake.send({
      type: 'approval-request',
      id: 'ap-local-1',
      keyId: 'hub',
      keyLabel: 'Ключ хаба',
      client: { ip: '198.51.100.7', userAgent: 'curl/8.0', fingerprint: 'fp-local-1' },
      method: 'POST',
      path: '/v1/chat/completions',
    });
    await waitFor(async () => {
      status = (await requestJson(`${gateway.url}/api/cloud/gateway`, { token: hubKey })).json;
      return status.approvals.length === 1;
    });
    assert.equal(status.approvals[0].id, 'ap-local-1');
    assert.equal(status.approvals[0].keyId, 'hub');
    assert.equal(status.approvals[0].keyLabel, 'Ключ хаба');
    assert.equal(status.approvals[0].method, 'POST');
    assert.equal(status.approvals[0].path, '/v1/chat/completions');
    assert.deepEqual(status.approvals[0].client, {
      ip: '198.51.100.7', userAgent: 'curl/8.0', fingerprint: 'fp-local-1',
    });
    assert.equal(typeof status.approvals[0].at, 'number');

    // Аудит от шлюза хранится и отдаётся локальным API.
    fake.send({
      type: 'audit',
      entry: {
        at: Date.now(), keyId: 'hub', keyLabel: 'Ключ хаба', fingerprint: 'fp-local-1',
        ip: '198.51.100.7', method: 'POST', path: '/v1/chat/completions', status: 200,
        durationMs: 12, bytes: 64, approved: true,
      },
    });
    await waitFor(async () => {
      status = (await requestJson(`${gateway.url}/api/cloud/gateway`, { token: hubKey })).json;
      return status.audit.length === 1;
    });
    assert.equal(status.audit[0].path, '/v1/chat/completions');
    assert.equal(status.audit[0].status, 200);

    // Подтверждение: 400 для неизвестного id, 200 — approval-response уходит шлюзу.
    const unknown = await requestJson(`${gateway.url}/api/cloud/gateway/approvals`, {
      token: hubKey, method: 'POST', body: { id: 'ap-missing', approved: true },
    });
    assert.equal(unknown.status, 400);
    const approved = await requestJson(`${gateway.url}/api/cloud/gateway/approvals`, {
      token: hubKey, method: 'POST', body: { id: 'ap-local-1', approved: true, rememberDays: 14 },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.ok, true);
    assert.deepEqual(approved.json.approvals, []);
    const responseFrame = await waitFor(
      () => fake.frames.find((frame) => frame.type === 'approval-response' && frame.id === 'ap-local-1'),
      3000,
    );
    assert.deepEqual(responseFrame, {
      type: 'approval-response', id: 'ap-local-1', approved: true, rememberDays: 14,
    });

    // POST /keys без keyIds — обновление ключей, allowlist не меняется.
    const refreshed = await requestJson(`${gateway.url}/api/cloud/gateway/keys`, {
      token: hubKey, method: 'POST', body: {},
    });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.gatewayKeyIds, null);
    assert.equal(refreshed.json.keys, 3);
    await waitFor(() => fake.frames.filter((frame) => frame.type === 'keys').length >= 1, 3000);
    assert.deepEqual(
      fake.frames.filter((frame) => frame.type === 'keys').at(-1).keys.map((key) => key.keyId).sort(),
      ['hub', 'key_1111111111111111', 'key_2222222222222222'].sort(),
    );

    // Нельзя разрешить неизвестный ключ.
    const invalid = await requestJson(`${gateway.url}/api/cloud/gateway/keys`, {
      token: hubKey, method: 'POST', body: { keyIds: ['hub', 'key_unknown'] },
    });
    assert.equal(invalid.status, 400);
    const unchanged = await requestJson(`${gateway.url}/api/cloud/gateway`, { token: hubKey });
    assert.equal(unchanged.json.gatewayKeyIds, null);

    // Выбор разрешённых ключей сохраняется в cloud.json и уходит шлюзу.
    const chosen = await requestJson(`${gateway.url}/api/cloud/gateway/keys`, {
      token: hubKey, method: 'POST', body: { keyIds: ['hub', 'key_1111111111111111'] },
    });
    assert.equal(chosen.status, 200);
    assert.deepEqual(chosen.json.gatewayKeyIds, ['hub', 'key_1111111111111111']);
    assert.equal(chosen.json.keys, 2);
    const allowedById = new Map(chosen.json.availableKeys.map((key) => [key.keyId, key.allowed]));
    assert.equal(allowedById.get('hub'), true);
    assert.equal(allowedById.get('key_1111111111111111'), true);
    assert.equal(allowedById.get('key_2222222222222222'), false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(home, 'cloud.json'), 'utf8')).gatewayKeyIds,
      ['hub', 'key_1111111111111111'],
    );
    const chosenFrame = await waitFor(() => {
      const frame = fake.frames.filter((item) => item.type === 'keys').at(-1);
      return frame && frame.keys.length === 2 ? frame : null;
    }, 3000);
    assert.deepEqual(
      chosenFrame.keys.map((key) => key.keyId).sort(),
      ['hub', 'key_1111111111111111'].sort(),
    );
    assert.equal(JSON.stringify(chosenFrame).includes('byokdock_secret'), false, 'сырые ключи не уходят шлюзу');
    assert.equal(JSON.stringify(chosen.json).includes('keyHash'), false, 'хешей в API нет');

    // Пустой массив — ни одного ключа.
    const none = await requestJson(`${gateway.url}/api/cloud/gateway/keys`, {
      token: hubKey, method: 'POST', body: { keyIds: [] },
    });
    assert.equal(none.status, 200);
    assert.deepEqual(none.json.gatewayKeyIds, []);
    assert.equal(none.json.keys, 0);
    assert.equal(none.json.availableKeys.some((key) => key.allowed), false);
    await waitFor(() => {
      const frame = fake.frames.filter((item) => item.type === 'keys').at(-1);
      return frame && frame.keys.length === 0 ? frame : null;
    }, 3000);

    // Ответы API не содержат сырых секретов.
    const payloadText = JSON.stringify(chosen.json) + JSON.stringify(none.json);
    assert.equal(payloadText.includes(hubKey), false);
    assert.equal(payloadText.includes('byokdock_secret'), false);
  } finally {
    if (gateway) await gateway.close();
    await fake.close();
    removeDir(home);
  }
});

test('cloud client v0.21: gatewayKeyIds в status, сохранение и сброс в cloud.json', () => {
  const home = makeTempHome('byokdock-v021-client-gwkeys-');
  try {
    const client = new CloudClient({ home, serverUrl: 'https://cloud.example.test' });
    assert.equal(client.status().gatewayKeyIds, null);
    const set = client.setGatewayKeyIds(['hub', 'key_1', 'hub', ' ', 42]);
    assert.deepEqual(set.gatewayKeyIds, ['hub', 'key_1']);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(home, 'cloud.json'), 'utf8')).gatewayKeyIds,
      ['hub', 'key_1'],
    );

    const again = new CloudClient({ home });
    assert.deepEqual(again.status().gatewayKeyIds, ['hub', 'key_1']);
    assert.deepEqual(again.setGatewayKeyIds([]).gatewayKeyIds, []);
    assert.equal(again.setGatewayKeyIds(null).gatewayKeyIds, null);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(home, 'cloud.json'), 'utf8')).gatewayKeyIds,
      null,
    );
    assert.throws(() => again.setGatewayKeyIds('hub'), CloudClientError);
  } finally {
    removeDir(home);
  }
});
