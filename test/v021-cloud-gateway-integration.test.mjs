import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { startCloudServer } from '../sync-server/server.mjs';
import { CloudClient } from '../src/cloud-client.mjs';
import { CloudGatewayAgent } from '../src/cloud-gateway-agent.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { makeTempHome, removeDir, requestJson, sleep, startGateway } from './helpers.mjs';

async function waitFor(fn, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await sleep(30);
  }
  throw new Error('timeout');
}

test('cloud gateway v0.21: VPS-сервер + агент устройства + локальный шлюз (models, chat, SSE)', async () => {
  const cloudDir = makeTempHome('byokdock-v021-cloud-');
  const deviceHome = makeTempHome('byokdock-v021-device-');
  const hubKey = generateHubKey();
  const hub = createHubKeyRecord(hubKey);
  fs.writeFileSync(`${deviceHome}/config.json`, JSON.stringify({
    version: '0.21.0', createdAt: '2026-12-28T12:00:00.000Z',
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

    const modelsRes = await fetch(`${cloudUrl}/v1/models`, { headers: { Authorization: `Bearer ${hubKey}` } });
    assert.equal(modelsRes.status, 200);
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
    version: '0.21.0', createdAt: '2026-12-28T12:00:00.000Z',
    keyHash: hub.keyHash, keySalt: hub.keySalt, keyKdf: hub.keyKdf,
    modelDisplayMode: 'plain', providers: {},
  }, null, 2), { mode: 0o600 });
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: cloudDir, log: () => {} });
  const cloudUrl = `http://127.0.0.1:${port}`;
  let gateway = null;
  try {
    process.env.BYOKDOCK_CLOUD_URL = cloudUrl;
    gateway = await startGateway({
      config: { version: '0.21.0', providers: {} },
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
