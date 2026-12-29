import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { collectGatewayKeyVerifiers, CloudGatewayAgent } from '../src/cloud-gateway-agent.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { TeamStore } from '../src/team.mjs';
import { makeTempHome, removeDir, getClosedPort, sleep } from './helpers.mjs';

const DEVICE_ID = `dev_${'a'.repeat(16)}`;
const TEAM_ID = `team_${'b'.repeat(16)}`;
const KDF = { name: 'scrypt', N: 16384, r: 8, p: 1, keyLen: 64 };

function fakeHash(seed) {
  return { keyHash: seed.repeat(64), keySalt: seed.repeat(16), keyKdf: { ...KDF } };
}

/** Файлы ключей в том же формате, что пишут TeamKeyStore/PersonalKeyStore. */
function writeKeyFiles(home) {
  const hub = createHubKeyRecord(generateHubKey());
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    version: '0.23.0',
    createdAt: '2026-12-28T10:00:00.000Z',
    keyHash: hub.keyHash,
    keySalt: hub.keySalt,
    keyKdf: hub.keyKdf,
    providers: {},
  }, null, 2));
  const t = '2026-12-28T10:00:00.000Z';
  fs.writeFileSync(path.join(home, 'team-keys.json'), JSON.stringify({
    schemaVersion: 2,
    keys: {
      key_1111111111111111: {
        id: 'key_1111111111111111', teamId: TEAM_ID, type: 'team', label: 'Командный ключ',
        deviceId: null, createdBy: DEVICE_ID, createdAt: t, version: 1, revokedAt: null,
        hash: fakeHash('12'),
      },
    },
  }, null, 2));
  fs.writeFileSync(path.join(home, 'personal-keys.json'), JSON.stringify({
    schemaVersion: 1,
    keys: {
      key_2222222222222222: {
        id: 'key_2222222222222222', type: 'personal-outside', label: 'Личный ключ',
        deviceId: DEVICE_ID, createdBy: DEVICE_ID, createdAt: t, version: 1,
        revokedAt: null, revokedReason: null, replacedBy: null,
        hash: fakeHash('56'),
      },
    },
  }, null, 2));
  return { hub };
}

function writeCloud(home, cloud) {
  fs.writeFileSync(path.join(home, 'cloud.json'), JSON.stringify(cloud, null, 2), { mode: 0o600 });
}

function makeAgentHome(cloud) {
  const home = makeTempHome('byokdock-v021-agent-');
  const store = new TeamStore({ home });
  const identity = store.ensureIdentity();
  const keys = writeKeyFiles(home);
  if (cloud) writeCloud(home, cloud);
  return { home, identity, keys };
}

async function waitFor(fn, timeout = 3000) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('waitFor: таймаут');
    await sleep(5);
  }
}

class FakeWebSocket {
  static instances = [];

  static reset() {
    FakeWebSocket.instances = [];
  }

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closedByAgent = false;
    this._listeners = new Map();
    FakeWebSocket.instances.push(this);
  }

  addEventListener(name, fn) {
    if (!this._listeners.has(name)) this._listeners.set(name, []);
    this._listeners.get(name).push(fn);
  }

  _emit(name, event) {
    for (const fn of this._listeners.get(name) || []) fn(event);
  }

  send(text) {
    if (this.readyState !== 1) throw new Error('FakeWebSocket: сокет не открыт');
    this.sent.push(JSON.parse(text));
  }

  close(code = 1000, reason = '') {
    this.closedByAgent = true;
    if (this.readyState === 3) return;
    this.readyState = 3;
    this._emit('close', { code, reason });
  }

  // Действия «сервера» в тесте.
  serverOpen() {
    this.readyState = 1;
    this._emit('open', {});
  }

  serverSend(frame) {
    this._emit('message', { data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }

  serverClose(code = 1006) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this._emit('close', { code });
  }
}

function framesFor(ws, id) {
  return ws.sent.filter((frame) => frame.id === id);
}

async function startLocalGateway() {
  const state = {
    requests: [],
    slowStarted: null,
    slowClosed: null,
  };
  let slowStartedResolve;
  let slowClosedResolve;
  state.slowStarted = new Promise((resolve) => { slowStartedResolve = resolve; });
  state.slowClosed = new Promise((resolve) => { slowClosedResolve = resolve; });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      state.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url === '/v1/slow') {
        slowStartedResolve();
        res.on('close', () => {
          if (!res.writableEnded) slowClosedResolve();
        });
        return; // ответ не отправляется, пока запрос не отменят
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-local-test': 'yes' });
        res.end(JSON.stringify({ echo: parsed, authorization: req.headers.authorization || null }));
        return;
      }
      if (req.url === '/v1/sse' && req.method === 'POST') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          'x-accel-buffering': 'no',
        });
        const parts = ['data: {"n":1}\n\n', 'data: {"n":2}\n\n', 'data: [DONE]\n\n'];
        (async () => {
          for (const part of parts) {
            if (res.destroyed) return;
            res.write(part);
            await sleep(20);
          }
          if (!res.destroyed) res.end();
        })();
        return;
      }
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model' }] }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    port,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// MARK: collectGatewayKeyVerifiers

test('collectGatewayKeyVerifiers: собирает hub/team/personal хеши и не отдаёт сырые ключи', () => {
  const home = makeTempHome('byokdock-v021-collect-');
  try {
    const hubKey = generateHubKey();
    const hubRecord = createHubKeyRecord(hubKey);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      keyHash: hubRecord.keyHash,
      keySalt: hubRecord.keySalt,
      keyKdf: hubRecord.keyKdf,
      secretKey: hubKey,
      hubKey,
      providers: {},
    }));
    const t = '2026-12-28T10:00:00.000Z';
    const teamHash = fakeHash('ab');
    const personalInTeamHash = fakeHash('cd');
    const personalHash = fakeHash('ef');
    const secretTeam = generateHubKey();
    const secretPersonal = generateHubKey();
    fs.writeFileSync(path.join(home, 'team-keys.json'), JSON.stringify({
      schemaVersion: 2,
      keys: {
        key_aaaaaaaaaaaaaaaa: {
          id: 'key_aaaaaaaaaaaaaaaa', teamId: TEAM_ID, type: 'team', label: 'Командный ключ',
          deviceId: null, createdBy: DEVICE_ID, createdAt: t, version: 1, revokedAt: null,
          hash: teamHash, secretKey: secretTeam,
        },
        key_bbbbbbbbbbbbbbbb: {
          id: 'key_bbbbbbbbbbbbbbbb', teamId: TEAM_ID, type: 'personal', label: 'Личный в команде',
          deviceId: DEVICE_ID, createdBy: DEVICE_ID, createdAt: t, version: 1, revokedAt: null,
          hash: personalInTeamHash, key: secretTeam,
        },
        key_cccccccccccccccc: {
          id: 'key_cccccccccccccccc', teamId: TEAM_ID, type: 'team', label: 'Отозванный',
          deviceId: null, createdBy: DEVICE_ID, createdAt: t, version: 2,
          revokedAt: '2026-12-28T11:00:00.000Z', hash: fakeHash('99'),
        },
      },
    }));
    fs.writeFileSync(path.join(home, 'personal-keys.json'), JSON.stringify({
      schemaVersion: 1,
      keys: {
        key_dddddddddddddddd: {
          id: 'key_dddddddddddddddd', type: 'personal-outside', label: 'Личный ключ',
          deviceId: DEVICE_ID, createdBy: DEVICE_ID, createdAt: t, version: 1,
          revokedAt: null, revokedReason: null, replacedBy: null,
          hash: personalHash, secretKey: secretPersonal,
        },
        key_eeeeeeeeeeeeeeee: {
          id: 'key_eeeeeeeeeeeeeeee', type: 'personal-outside', label: 'Старый личный',
          deviceId: DEVICE_ID, createdBy: DEVICE_ID, createdAt: t, version: 2,
          revokedAt: t, revokedReason: 'replaced', replacedBy: 'key_dddddddddddddddd',
          hash: fakeHash('77'),
        },
      },
    }));

    const keys = collectGatewayKeyVerifiers({
      home,
      teamStore: null,
      now: () => Date.parse(t),
      allowedKeyIds: ['hub', 'key_aaaaaaaaaaaaaaaa', 'key_bbbbbbbbbbbbbbbb', 'key_dddddddddddddddd'],
    });
    assert.equal(keys.length, 4, 'hub + team + personal в команде + personal вне команды');

    const hub = keys.find((item) => item.keyId === 'hub');
    assert.deepEqual(hub, {
      keyId: 'hub',
      kind: 'hub',
      label: 'Ключ хаба',
      teamId: null,
      hash: { keyHash: hubRecord.keyHash, keySalt: hubRecord.keySalt, keyKdf: hubRecord.keyKdf },
    });
    const team = keys.find((item) => item.keyId === 'key_aaaaaaaaaaaaaaaa');
    assert.equal(team.kind, 'team');
    assert.equal(team.teamId, TEAM_ID);
    assert.equal(team.label, 'Командный ключ');
    assert.deepEqual(team.hash, teamHash);
    const personalInTeam = keys.find((item) => item.keyId === 'key_bbbbbbbbbbbbbbbb');
    assert.equal(personalInTeam.kind, 'personal');
    assert.equal(personalInTeam.teamId, TEAM_ID);
    assert.deepEqual(personalInTeam.hash, personalInTeamHash);
    const personal = keys.find((item) => item.keyId === 'key_dddddddddddddddd');
    assert.equal(personal.kind, 'personal');
    assert.equal(personal.teamId, null);
    assert.equal(personal.label, 'Личный ключ');
    assert.deepEqual(personal.hash, personalHash);

    assert.equal(keys.some((item) => item.keyId === 'key_cccccccccccccccc'), false, 'отозванный командный пропущен');
    assert.equal(keys.some((item) => item.keyId === 'key_eeeeeeeeeeeeeeee'), false, 'отозванный личный пропущен');

    const serialized = JSON.stringify(keys);
    assert.equal(serialized.includes('byokdock_'), false, 'сырых BYOK-ключей нет');
    assert.equal(serialized.includes(hubKey), false, 'ключа хаба нет');
    assert.equal(serialized.includes(secretTeam), false);
    assert.equal(serialized.includes(secretPersonal), false);
    assert.equal(serialized.includes('secretKey'), false);
    assert.equal(serialized.includes('"key"'), false);
    for (const item of keys) {
      assert.deepEqual(Object.keys(item).sort(), ['hash', 'keyId', 'kind', 'label', 'teamId']);
      assert.deepEqual(Object.keys(item.hash).sort(), ['keyHash', 'keyKdf', 'keySalt']);
    }
  } finally {
    removeDir(home);
  }
});

test('collectGatewayKeyVerifiers: битые и отсутствующие файлы пропускаются без исключений', () => {
  const home = makeTempHome('byokdock-v021-collect-broken-');
  try {
    fs.writeFileSync(path.join(home, 'config.json'), '{не json');
    fs.writeFileSync(path.join(home, 'team-keys.json'), '{"schemaVersion":2,"keys":{"key_bad":{');
    fs.writeFileSync(path.join(home, 'personal-keys.json'), JSON.stringify({ schemaVersion: 99, keys: {} }));
    assert.deepEqual(collectGatewayKeyVerifiers({ home }), []);
    assert.deepEqual(collectGatewayKeyVerifiers({ home: path.join(home, 'нет-такого') }), []);
    assert.deepEqual(collectGatewayKeyVerifiers({}), []);

    // Валидный config рядом с битым team-keys.json: ключ хаба всё равно собирается.
    const hub = createHubKeyRecord(generateHubKey());
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      keyHash: hub.keyHash, keySalt: hub.keySalt, keyKdf: hub.keyKdf,
    }));
    const keys = collectGatewayKeyVerifiers({ home });
    assert.equal(keys.length, 1);
    assert.equal(keys[0].keyId, 'hub');
    assert.equal(keys[0].kind, 'hub');
  } finally {
    removeDir(home);
  }
});

test('collectGatewayKeyVerifiers: allowlist — по умолчанию все активные ключи, фильтр из cloud.json, пустой список', () => {
  const home = makeTempHome('byokdock-v021-allowlist-');
  const TEAM_KEY = 'key_1111111111111111';
  const PERSONAL_KEY = 'key_2222222222222222';
  const ALL_ACTIVE = ['hub', TEAM_KEY, PERSONAL_KEY].sort();
  try {
    writeKeyFiles(home);

    // Без cloud.json разрешены все активные ключи.
    assert.deepEqual(
      collectGatewayKeyVerifiers({ home }).map((item) => item.keyId).sort(),
      ALL_ACTIVE,
    );

    // gatewayKeyIds: null или не массив — тоже все активные ключи.
    writeCloud(home, { schemaVersion: 1, gatewayKeyIds: null });
    assert.deepEqual(
      collectGatewayKeyVerifiers({ home }).map((item) => item.keyId).sort(),
      ALL_ACTIVE,
    );
    writeCloud(home, { schemaVersion: 1, gatewayKeyIds: 'hub' });
    assert.deepEqual(
      collectGatewayKeyVerifiers({ home }).map((item) => item.keyId).sort(),
      ALL_ACTIVE,
    );

    // Фильтр по массиву из cloud.json: строго только перечисленные keyId.
    writeCloud(home, { schemaVersion: 1, gatewayKeyIds: [TEAM_KEY, PERSONAL_KEY] });
    assert.deepEqual(
      collectGatewayKeyVerifiers({ home }).map((item) => item.keyId).sort(),
      [PERSONAL_KEY, TEAM_KEY].sort(),
    );

    // Явный allowedKeyIds важнее cloud.json.
    writeCloud(home, { schemaVersion: 1, gatewayKeyIds: ['hub'] });
    assert.deepEqual(
      collectGatewayKeyVerifiers({ home, allowedKeyIds: [PERSONAL_KEY] }).map((item) => item.keyId),
      [PERSONAL_KEY],
    );
    assert.deepEqual(
      collectGatewayKeyVerifiers({ home, allowedKeyIds: ['hub', TEAM_KEY] }).map((item) => item.keyId).sort(),
      ['hub', TEAM_KEY].sort(),
    );

    // Пустой массив (явный или в cloud.json) — ни одного ключа.
    assert.deepEqual(collectGatewayKeyVerifiers({ home, allowedKeyIds: [] }), []);
    writeCloud(home, { schemaVersion: 1, gatewayKeyIds: [] });
    assert.deepEqual(collectGatewayKeyVerifiers({ home }), []);
  } finally {
    removeDir(home);
  }
});

test('collectGatewayKeyVerifiers: без gatewayKeyIds разрешены все типы ключей (hub/team/personal/personal-outside)', () => {
  const home = makeTempHome('byokdock-v021-all-kinds-');
  const TEAM_KEY = 'key_1111111111111111';
  const PERSONAL_OUTSIDE_KEY = 'key_2222222222222222';
  const PERSONAL_IN_TEAM_KEY = 'key_3333333333333333';
  try {
    const hub = createHubKeyRecord(generateHubKey());
    const t = '2026-12-28T10:00:00.000Z';
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      version: '0.23.0',
      createdAt: t,
      keyHash: hub.keyHash,
      keySalt: hub.keySalt,
      keyKdf: hub.keyKdf,
      providers: {},
    }, null, 2));
    fs.writeFileSync(path.join(home, 'team-keys.json'), JSON.stringify({
      schemaVersion: 2,
      keys: {
        [TEAM_KEY]: {
          id: TEAM_KEY, teamId: TEAM_ID, type: 'team', label: 'Командный ключ',
          deviceId: null, createdBy: DEVICE_ID, createdAt: t, version: 1, revokedAt: null,
          hash: fakeHash('12'),
        },
        [PERSONAL_IN_TEAM_KEY]: {
          id: PERSONAL_IN_TEAM_KEY, teamId: TEAM_ID, type: 'personal', label: 'Личный в команде',
          deviceId: DEVICE_ID, createdBy: DEVICE_ID, createdAt: t, version: 1, revokedAt: null,
          hash: fakeHash('34'),
        },
      },
    }, null, 2));
    fs.writeFileSync(path.join(home, 'personal-keys.json'), JSON.stringify({
      schemaVersion: 1,
      keys: {
        [PERSONAL_OUTSIDE_KEY]: {
          id: PERSONAL_OUTSIDE_KEY, type: 'personal-outside', label: 'Личный ключ',
          deviceId: DEVICE_ID, createdBy: DEVICE_ID, createdAt: t, version: 1,
          revokedAt: null, revokedReason: null, replacedBy: null,
          hash: fakeHash('56'),
        },
      },
    }, null, 2));

    const allIds = ['hub', TEAM_KEY, PERSONAL_IN_TEAM_KEY, PERSONAL_OUTSIDE_KEY].sort();

    // cloud.json без gatewayKeyIds: разрешены все активные ключи всех типов.
    writeCloud(home, { schemaVersion: 1, token: 'cloud-token' });
    const all = collectGatewayKeyVerifiers({ home });
    assert.deepEqual(all.map((item) => item.keyId).sort(), allIds);
    assert.equal(all.find((item) => item.keyId === 'hub').kind, 'hub');
    assert.equal(all.find((item) => item.keyId === TEAM_KEY).kind, 'team');
    assert.equal(all.find((item) => item.keyId === PERSONAL_IN_TEAM_KEY).kind, 'personal');
    assert.equal(all.find((item) => item.keyId === PERSONAL_OUTSIDE_KEY).kind, 'personal');

    // Нет cloud.json: тоже разрешены все активные ключи.
    fs.rmSync(path.join(home, 'cloud.json'));
    assert.deepEqual(collectGatewayKeyVerifiers({ home }).map((item) => item.keyId).sort(), allIds);

    // gatewayKeyIds: [] — ни одного ключа.
    writeCloud(home, { schemaVersion: 1, token: 'cloud-token', gatewayKeyIds: [] });
    assert.deepEqual(collectGatewayKeyVerifiers({ home }), []);

    // gatewayKeyIds: [key] — строго только он.
    writeCloud(home, { schemaVersion: 1, token: 'cloud-token', gatewayKeyIds: [PERSONAL_OUTSIDE_KEY] });
    assert.deepEqual(
      collectGatewayKeyVerifiers({ home }).map((item) => item.keyId),
      [PERSONAL_OUTSIDE_KEY],
    );
  } finally {
    removeDir(home);
  }
});

// MARK: CloudGatewayAgent

test('CloudGatewayAgent: hello, JSON/SSE, cancel, refreshKeys, реконнект и stop', async () => {
  const { home, identity } = makeAgentHome({
    schemaVersion: 1,
    serverUrl: 'https://cloud.example.test/',
    token: 'cloud-session-token-abc',
    account: { id: 'acc_1', nick: 'Tester' },
    gatewayKeyIds: ['hub', 'key_1111111111111111', 'key_2222222222222222'],
  });
  const local = await startLocalGateway();
  FakeWebSocket.reset();
  const agent = new CloudGatewayAgent({
    home,
    port: local.port,
    WebSocketImpl: FakeWebSocket,
    now: () => Date.now(),
    reconnectBaseMs: 15,
    reconnectMaxMs: 30,
  });
  try {
    const started = agent.start();
    assert.equal(started.loggedIn, true);
    assert.equal(FakeWebSocket.instances.length, 1);
    const ws = FakeWebSocket.instances[0];
    assert.equal(ws.url, 'wss://cloud.example.test/v1/gateway/ws', 'https -> wss, слэш убран');

    ws.serverOpen();
    assert.equal(ws.sent.length, 1);
    const hello = ws.sent[0];
    assert.equal(hello.type, 'hello');
    assert.equal(hello.token, 'cloud-session-token-abc');
    assert.equal(hello.deviceId, identity.deviceId);
    assert.equal(hello.deviceName, identity.name);
    assert.equal(hello.platform, identity.platform);
    assert.equal(hello.keys.length, 3, 'hub, командный и личный ключи');
    const helloSerialized = JSON.stringify(hello.keys);
    assert.equal(helloSerialized.includes('byokdock_'), false, 'в hello только хеши');
    assert.equal(helloSerialized.includes('secretKey'), false);
    assert.equal(agent.status().connected, false, 'до ready ещё не online');

    ws.serverSend({ type: 'ready' });
    assert.equal(agent.status().connected, true);
    assert.equal(agent.status().state, 'online');
    assert.equal(agent.status().deviceId, identity.deviceId);
    assert.equal(agent.status().accountNick, 'Tester');
    assert.equal(JSON.stringify(agent.status()).includes('cloud-session-token-abc'), false, 'токен не в статусе');

    // JSON-запрос.
    ws.serverSend({
      type: 'request',
      id: 'req-json',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer byokdock_testkey',
        'content-type': 'application/json',
        accept: 'application/json',
        'x-not-forwarded': 'nope',
      },
      body: JSON.stringify({ model: 'test-model', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await waitFor(() => framesFor(ws, 'req-json').some((frame) => frame.type === 'response-end'));
    const jsonFrames = framesFor(ws, 'req-json');
    const jsonStart = jsonFrames[0];
    assert.equal(jsonStart.type, 'response-start');
    assert.equal(jsonStart.id, 'req-json');
    assert.equal(jsonStart.status, 200);
    assert.equal(jsonStart.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(jsonStart.headers['x-local-test'], 'yes');
    assert.equal('content-length' in jsonStart.headers, false);
    assert.equal('transfer-encoding' in jsonStart.headers, false);
    assert.equal('connection' in jsonStart.headers, false);
    assert.equal('set-cookie' in jsonStart.headers, false);
    const jsonBody = jsonFrames.filter((frame) => frame.type === 'response-chunk').map((frame) => frame.data).join('');
    const jsonParsed = JSON.parse(jsonBody);
    assert.equal(jsonParsed.echo.model, 'test-model');
    assert.equal(jsonParsed.echo.messages[0].content, 'hi');
    assert.equal(jsonParsed.authorization, 'Bearer byokdock_testkey');
    assert.equal(jsonFrames.at(-1).type, 'response-end');
    const jsonAtLocal = local.state.requests.find((item) => item.url === '/v1/chat/completions');
    assert.ok(jsonAtLocal, 'запрос дошёл до локального шлюза');
    assert.equal(jsonAtLocal.headers.authorization, 'Bearer byokdock_testkey');
    assert.equal(jsonAtLocal.headers.accept, 'application/json');
    assert.equal(jsonAtLocal.headers['x-not-forwarded'], undefined, 'лишние заголовки не пересылаются');
    assert.equal(JSON.parse(jsonAtLocal.body).model, 'test-model');

    // SSE-стрим.
    ws.serverSend({
      type: 'request',
      id: 'req-sse',
      method: 'POST',
      path: '/v1/sse',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ model: 'test-model', stream: true }),
    });
    await waitFor(() => framesFor(ws, 'req-sse').some((frame) => frame.type === 'response-end'));
    const sseFrames = framesFor(ws, 'req-sse');
    const sseStart = sseFrames[0];
    assert.equal(sseStart.type, 'response-start');
    assert.equal(sseStart.status, 200);
    assert.equal(sseStart.headers['content-type'], 'text/event-stream');
    assert.equal(sseStart.headers['cache-control'], 'no-cache');
    assert.equal('content-length' in sseStart.headers, false);
    const sseChunks = sseFrames.filter((frame) => frame.type === 'response-chunk');
    assert.ok(sseChunks.length >= 2, 'ответ пришёл несколькими chunks');
    assert.equal(
      sseChunks.map((frame) => frame.data).join(''),
      'data: {"n":1}\n\ndata: {"n":2}\n\ndata: [DONE]\n\n',
    );
    assert.equal(sseFrames.at(-1).type, 'response-end');

    // cancel прерывает локальный запрос и не шлёт ответ.
    ws.serverSend({
      type: 'request',
      id: 'req-cancel',
      method: 'GET',
      path: '/v1/slow',
      headers: { accept: 'application/json' },
    });
    await Promise.race([
      local.state.slowStarted,
      sleep(1000).then(() => { throw new Error('медленный запрос не дошёл до локального шлюза'); }),
    ]);
    assert.equal(agent.status().pendingRequests, 1);
    ws.serverSend({ type: 'cancel', id: 'req-cancel' });
    await Promise.race([
      local.state.slowClosed,
      sleep(1000).then(() => { throw new Error('cancel не оборвал локальный запрос'); }),
    ]);
    await waitFor(() => agent.status().pendingRequests === 0);
    await sleep(30);
    assert.equal(framesFor(ws, 'req-cancel').length, 0, 'по отменённому запросу кадров нет');

    // refreshKeys и запрос keys от сервера.
    const refreshed = agent.refreshKeys();
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.sent, true);
    assert.equal(refreshed.count, 3);
    assert.equal(refreshed.keys.length, 3);
    assert.equal(JSON.stringify(refreshed.keys).includes('byokdock_'), false);
    const keysFrame = ws.sent.filter((frame) => frame.type === 'keys').at(-1);
    assert.equal(keysFrame.keys.length, 3);
    ws.serverSend({ type: 'keys' });
    assert.equal(ws.sent.filter((frame) => frame.type === 'keys').length, 2);

    // Реконнект после обрыва соединения.
    ws.serverClose();
    assert.equal(agent.status().connected, false);
    assert.equal(agent.status().state, 'reconnecting');
    await waitFor(() => FakeWebSocket.instances.length === 2, 1500);
    const ws2 = FakeWebSocket.instances[1];
    assert.equal(ws2.url, 'wss://cloud.example.test/v1/gateway/ws');
    ws2.serverOpen();
    assert.equal(ws2.sent.length, 1);
    assert.equal(ws2.sent[0].type, 'hello');
    assert.equal(ws2.sent[0].deviceId, identity.deviceId);
    ws2.serverSend({ type: 'ready' });
    assert.equal(agent.status().connected, true);
    assert.equal(agent.status().state, 'online');

    // stop закрывает сокет и больше не реконнектит.
    const beforeStop = FakeWebSocket.instances.length;
    const stopped = agent.stop();
    assert.equal(stopped.running, false);
    assert.equal(stopped.connected, false);
    assert.equal(ws2.readyState, 3);
    await sleep(90);
    assert.equal(FakeWebSocket.instances.length, beforeStop, 'после stop новых сокетов нет');
    assert.equal(agent.status().running, false);
    assert.equal(agent.status().state, 'stopped');
  } finally {
    agent.stop();
    await local.close();
    removeDir(home);
  }
});

test('CloudGatewayAgent: ошибка локального шлюза, плохой путь и http -> ws', async () => {
  const { home } = makeAgentHome({
    schemaVersion: 1,
    serverUrl: 'http://127.0.0.1:9/',
    token: 'cloud-token-http',
  });
  const closedPort = await getClosedPort();
  FakeWebSocket.reset();
  const agent = new CloudGatewayAgent({
    home,
    port: closedPort,
    WebSocketImpl: FakeWebSocket,
    now: () => Date.now(),
    reconnectBaseMs: 1000,
    reconnectMaxMs: 1000,
  });
  try {
    agent.start();
    const ws = FakeWebSocket.instances[0];
    assert.equal(ws.url, 'ws://127.0.0.1:9/v1/gateway/ws', 'http -> ws, слэш убран');
    ws.serverOpen();
    assert.equal(ws.sent[0].type, 'hello');
    ws.serverSend({ type: 'ready' });

    ws.serverSend({ type: 'request', id: 'req-err', method: 'GET', path: '/v1/models', headers: {} });
    await waitFor(() => framesFor(ws, 'req-err').some((frame) => frame.type === 'error'));
    const err = framesFor(ws, 'req-err')[0];
    assert.equal(err.type, 'error');
    assert.equal(err.id, 'req-err');
    assert.equal(err.code, 'LOCAL_GATEWAY_UNAVAILABLE');
    assert.equal(typeof err.message, 'string');

    ws.serverSend({ type: 'request', id: 'req-bad', method: 'GET', path: 'http://evil.example/v1/models' });
    await waitFor(() => framesFor(ws, 'req-bad').some((frame) => frame.type === 'error'));
    const bad = framesFor(ws, 'req-bad')[0];
    assert.equal(bad.code, 'BAD_PATH');

    await waitFor(() => agent.status().pendingRequests === 0);
  } finally {
    agent.stop();
    removeDir(home);
  }
});

test('CloudGatewayAgent: status без токена — loggedIn:false, подключения нет', () => {
  FakeWebSocket.reset();
  const home = makeTempHome('byokdock-v021-notoken-');
  try {
    const agent = new CloudGatewayAgent({ home, WebSocketImpl: FakeWebSocket });
    let status = agent.status();
    assert.equal(status.loggedIn, false);
    assert.equal(status.connected, false);
    assert.equal(status.state, 'idle');
    assert.equal(status.deviceId, null);
    assert.equal(status.keys, 0);
    assert.equal(fs.existsSync(path.join(home, 'device.json')), false, 'status не создаёт device.json');

    status = agent.start();
    assert.equal(status.loggedIn, false);
    assert.equal(status.running, true);
    assert.equal(status.connected, false);
    assert.equal(status.state, 'logged-out');
    assert.equal(FakeWebSocket.instances.length, 0, 'без токена сокет не открывается');
    agent.stop();

    writeCloud(home, { schemaVersion: 1, serverUrl: 'https://cloud.example.test', token: null });
    const agent2 = new CloudGatewayAgent({ home, WebSocketImpl: FakeWebSocket });
    agent2.start();
    assert.equal(agent2.status().loggedIn, false);
    assert.equal(agent2.status().gatewayUrl, 'wss://cloud.example.test/v1/gateway/ws');
    assert.equal(FakeWebSocket.instances.length, 0);
    agent2.stop();

    // serverUrl из аргумента важнее cloud.json.
    const agent3 = new CloudGatewayAgent({
      home,
      serverUrl: 'https://override.example/',
      WebSocketImpl: FakeWebSocket,
    });
    assert.equal(agent3.status().gatewayUrl, 'wss://override.example/v1/gateway/ws');
  } finally {
    removeDir(home);
  }
});

test('CloudGatewayAgent: availableKeys отдаёт ключи с allowed и без хешей', () => {
  const { home } = makeAgentHome({
    schemaVersion: 1,
    token: 'cloud-token',
    gatewayKeyIds: ['hub', 'key_1111111111111111'],
  });
  try {
    const agent = new CloudGatewayAgent({ home, WebSocketImpl: FakeWebSocket });
    const list = agent.availableKeys();
    assert.equal(list.length, 3);
    assert.deepEqual(list.find((item) => item.keyId === 'hub'), {
      keyId: 'hub', label: 'Ключ хаба', kind: 'hub', teamId: null, allowed: true,
    });
    assert.deepEqual(list.find((item) => item.keyId === 'key_1111111111111111'), {
      keyId: 'key_1111111111111111', label: 'Командный ключ', kind: 'team', teamId: TEAM_ID, allowed: true,
    });
    assert.deepEqual(list.find((item) => item.keyId === 'key_2222222222222222'), {
      keyId: 'key_2222222222222222', label: 'Личный ключ', kind: 'personal', teamId: null, allowed: false,
    });
    for (const item of list) {
      assert.deepEqual(Object.keys(item).sort(), ['allowed', 'keyId', 'kind', 'label', 'teamId']);
    }
    const text = JSON.stringify(list);
    assert.equal(text.includes('keyHash'), false, 'хешей в availableKeys нет');
    assert.equal(text.includes('keySalt'), false);
    assert.equal(text.includes('keyKdf'), false);
    assert.equal(agent.status().keys, 2);

    // Без gatewayKeyIds разрешены все активные ключи.
    writeCloud(home, { schemaVersion: 1, token: 'cloud-token' });
    assert.deepEqual(
      agent.availableKeys().filter((item) => item.allowed).map((item) => item.keyId).sort(),
      ['hub', 'key_1111111111111111', 'key_2222222222222222'].sort(),
    );
    assert.equal(agent.status().keys, 3);

    // Пустой allowlist — не разрешён и не зарегистрирован ни один ключ.
    writeCloud(home, { schemaVersion: 1, token: 'cloud-token', gatewayKeyIds: [] });
    assert.equal(agent.availableKeys().some((item) => item.allowed), false);
    assert.equal(agent.status().keys, 0);
  } finally {
    removeDir(home);
  }
});

test('CloudGatewayAgent: approval-request, respondApproval, approval-cancel, лимит 20 и аудит 50', async () => {
  const NOW = 1_800_000_000_000;
  const { home } = makeAgentHome({
    schemaVersion: 1,
    serverUrl: 'https://cloud.example.test',
    token: 'cloud-token',
    gatewayKeyIds: ['hub'],
  });
  FakeWebSocket.reset();
  const agent = new CloudGatewayAgent({
    home,
    WebSocketImpl: FakeWebSocket,
    now: () => NOW,
    reconnectBaseMs: 60_000,
    reconnectMaxMs: 60_000,
  });
  try {
    agent.start();
    const ws = FakeWebSocket.instances[0];
    ws.serverOpen();
    ws.serverSend({ type: 'ready' });
    assert.equal(agent.status().connected, true);
    assert.deepEqual(agent.pendingApprovals(), []);
    assert.deepEqual(agent.audit(), []);

    const client = { ip: '203.0.113.10', userAgent: 'Hermes/1.0', fingerprint: 'fp-abc123' };
    ws.serverSend({
      type: 'approval-request',
      id: 'ap-1',
      keyId: 'key_1111111111111111',
      keyLabel: 'Командный ключ',
      client,
      method: 'POST',
      path: '/v1/chat/completions',
    });
    let pending = agent.pendingApprovals();
    assert.equal(pending.length, 1);
    assert.deepEqual(pending[0], {
      id: 'ap-1',
      keyId: 'key_1111111111111111',
      keyLabel: 'Командный ключ',
      client,
      method: 'POST',
      path: '/v1/chat/completions',
      at: NOW,
    });
    // pendingApprovals возвращает копию.
    pending[0].id = 'changed';
    pending[0].client.ip = '0.0.0.0';
    pending.push({ id: 'fake' });
    assert.equal(agent.pendingApprovals().length, 1);
    assert.equal(agent.pendingApprovals()[0].id, 'ap-1');
    assert.equal(agent.pendingApprovals()[0].client.ip, '203.0.113.10');

    ws.serverSend({
      type: 'approval-request',
      id: 'ap-2',
      keyId: 'hub',
      keyLabel: 'Ключ хаба',
      client: { ip: '198.51.100.7', userAgent: 'curl/8.0', fingerprint: 'fp-def456' },
      method: 'GET',
      path: '/v1/models',
    });
    assert.equal(agent.pendingApprovals().length, 2);

    // Ответ на заявку: кадр approval-response и удаление из списка.
    assert.equal(agent.respondApproval('missing', true), false);
    assert.equal(agent.respondApproval('ap-1', true, { rememberDays: 7 }), true);
    assert.deepEqual(framesFor(ws, 'ap-1'), [{
      type: 'approval-response',
      id: 'ap-1',
      approved: true,
      rememberDays: 7,
    }]);
    assert.equal(agent.respondApproval('ap-1', true), false, 'повторный ответ невозможен');
    assert.equal(framesFor(ws, 'ap-1').length, 1);
    assert.equal(agent.pendingApprovals().length, 1);

    assert.equal(agent.respondApproval('ap-2', false), true);
    assert.deepEqual(framesFor(ws, 'ap-2'), [{
      type: 'approval-response',
      id: 'ap-2',
      approved: false,
      rememberDays: 30,
    }]);
    assert.deepEqual(agent.pendingApprovals(), []);

    // approval-cancel убирает заявку без ответа.
    ws.serverSend({
      type: 'approval-request',
      id: 'ap-3',
      keyId: 'hub',
      keyLabel: 'Ключ хаба',
      client: { ip: '1.1.1.1', userAgent: 'x', fingerprint: 'fp-3' },
      method: 'GET',
      path: '/v1/models',
    });
    assert.equal(agent.pendingApprovals().length, 1);
    ws.serverSend({ type: 'approval-cancel', id: 'ap-3' });
    assert.deepEqual(agent.pendingApprovals(), []);
    assert.equal(agent.respondApproval('ap-3', true), false);
    assert.equal(framesFor(ws, 'ap-3').length, 0);

    // Не больше 20 pending: старые вытесняются.
    for (let i = 0; i < 25; i += 1) {
      ws.serverSend({
        type: 'approval-request',
        id: `ap-cap-${i}`,
        keyId: 'hub',
        keyLabel: 'Ключ хаба',
        client: { ip: '1.2.3.4', userAgent: 'ua', fingerprint: `fp-${i}` },
        method: 'GET',
        path: '/v1/models',
      });
    }
    pending = agent.pendingApprovals();
    assert.equal(pending.length, 20);
    assert.equal(pending[0].id, 'ap-cap-5');
    assert.equal(pending.at(-1).id, 'ap-cap-24');

    // Аудит: последние 50 записей, audit() возвращает копию.
    for (let i = 0; i < 55; i += 1) {
      ws.serverSend({
        type: 'audit',
        entry: {
          at: NOW + i, keyId: 'hub', keyLabel: 'Ключ хаба', fingerprint: 'fp', ip: '1.2.3.4',
          method: 'GET', path: `/v1/models?i=${i}`, status: 200, durationMs: 5, bytes: 10, approved: true,
        },
      });
    }
    const audit = agent.audit();
    assert.equal(audit.length, 50);
    assert.equal(audit[0].at, NOW + 5);
    assert.equal(audit.at(-1).at, NOW + 54);
    audit[0].status = 500;
    assert.equal(agent.audit()[0].status, 200, 'audit() возвращает копию');
    ws.serverSend({ type: 'audit', entry: null });
    assert.equal(agent.audit().length, 50, 'некорректная запись аудита пропускается');

    // stop очищает pending, аудит остаётся.
    agent.stop();
    assert.deepEqual(agent.pendingApprovals(), []);
    assert.equal(agent.audit().length, 50);

    // Обрыв сокета тоже очищает pending.
    FakeWebSocket.reset();
    const agent2 = new CloudGatewayAgent({
      home,
      WebSocketImpl: FakeWebSocket,
      now: () => NOW,
      reconnectBaseMs: 60_000,
      reconnectMaxMs: 60_000,
    });
    agent2.start();
    const ws2 = FakeWebSocket.instances[0];
    ws2.serverOpen();
    ws2.serverSend({ type: 'ready' });
    ws2.serverSend({
      type: 'approval-request',
      id: 'ap-close',
      keyId: 'hub',
      keyLabel: 'Ключ хаба',
      client: { ip: '1.2.3.4', userAgent: 'ua', fingerprint: 'fp-close' },
      method: 'GET',
      path: '/v1/models',
    });
    assert.equal(agent2.pendingApprovals().length, 1);
    ws2.serverClose();
    assert.deepEqual(agent2.pendingApprovals(), []);
    agent2.stop();
  } finally {
    agent.stop();
    removeDir(home);
  }
});
