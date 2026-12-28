import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HUB_KEY_KDF,
  HUB_KEY_PREFIX,
  createHubKeyRecord,
  extractBearer,
  generateHubKey,
  resetHubKey,
  verifyHubKey,
} from '../src/auth.mjs';
import { createLogger } from '../src/log.mjs';
import { requestJson, startGateway } from './helpers.mjs';

test('auth: генерация ключа хаба — префикс и достаточная длина', () => {
  const first = generateHubKey();
  const second = generateHubKey();
  assert.ok(first.startsWith(HUB_KEY_PREFIX));
  assert.match(first, /^byokdock_[A-Za-z0-9_-]{43}$/);
  assert.equal(first.length, HUB_KEY_PREFIX.length + 43);
  assert.notEqual(first, second);
  assert.equal(Buffer.from(first.slice(HUB_KEY_PREFIX.length), 'base64url').length, 32);
});

test('auth: в записи только хеш, соль и параметры KDF', () => {
  const key = generateHubKey();
  const record = createHubKeyRecord(key);
  assert.deepEqual(Object.keys(record).sort(), ['keyHash', 'keyKdf', 'keySalt']);
  assert.equal(record.keyKdf.name, 'scrypt');
  assert.equal(record.keyKdf.N, HUB_KEY_KDF.N);
  assert.notEqual(record.keyHash, key);
  assert.ok(!JSON.stringify(record).includes(key));
  assert.ok(!JSON.stringify(record).includes(key.slice(HUB_KEY_PREFIX.length)));
  assert.equal(Buffer.from(record.keySalt, 'hex').length, 16);
  assert.equal(Buffer.from(record.keyHash, 'hex').length, HUB_KEY_KDF.keyLen);
});

test('auth: проверка правильного и неправильного ключа', () => {
  const key = generateHubKey();
  const record = createHubKeyRecord(key);
  assert.equal(verifyHubKey(key, record), true);
  assert.equal(verifyHubKey(generateHubKey(), record), false);
  assert.equal(verifyHubKey(`${key}x`, record), false);
  assert.equal(verifyHubKey(key.slice(0, -1), record), false);
  assert.equal(verifyHubKey('', record), false);
  assert.equal(verifyHubKey(null, record), false);
  assert.equal(verifyHubKey(key, null), false);
  assert.equal(verifyHubKey(key, {}), false);
  // повреждённый хеш
  const tampered = { ...record, keyHash: record.keyHash.replace(/^./, record.keyHash[0] === 'a' ? 'b' : 'a') };
  assert.equal(verifyHubKey(key, tampered), false);
});

test('auth: разбор заголовка Authorization', () => {
  assert.equal(extractBearer('Bearer abc'), 'abc');
  assert.equal(extractBearer('bearer abc'), 'abc');
  assert.equal(extractBearer('Bearer   abc  '), 'abc');
  assert.equal(extractBearer(' Basic abc'), null);
  assert.equal(extractBearer('Bearer'), null);
  assert.equal(extractBearer('Bearer '), null);
  assert.equal(extractBearer('Token abc'), null);
  assert.equal(extractBearer(undefined), null);
  assert.equal(extractBearer(''), null);
});

test('auth: reset выпускает новый ключ, старый перестаёт работать', () => {
  const oldKey = generateHubKey();
  const config = { ...createHubKeyRecord(oldKey), providers: {} };
  const newKey = resetHubKey(config);
  assert.notEqual(newKey, oldKey);
  assert.ok(newKey.startsWith(HUB_KEY_PREFIX));
  assert.equal(verifyHubKey(oldKey, config), false);
  assert.equal(verifyHubKey(newKey, config), true);
  assert.ok(!JSON.stringify(config).includes(newKey));
  assert.ok(!JSON.stringify(config).includes(oldKey));
});

test('auth: HTTP 401 без ключа/с неверным ключом, 200 с верным; /health без ключа', async () => {
  const key = generateHubKey();
  const record = createHubKeyRecord(key);
  const logLines = [];
  const gateway = await startGateway({
    config: { version: '0.2.0', providers: {} },
    keys: {},
    authRecord: record,
    log: createLogger({ write: (line) => logLines.push(line) }),
  });
  try {
    const health = await requestJson(`${gateway.url}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true, version: '0.3.0' });

    for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Authorization: 'Basic abc' }]) {
      const res = await requestJson(`${gateway.url}/v1/models`, { headers });
      assert.equal(res.status, 401);
      assert.equal(res.json.error.type, 'authentication_error');
      assert.equal(typeof res.json.error.message, 'string');
      assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    }

    const ok = await requestJson(`${gateway.url}/v1/models`, { token: key });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { object: 'list', data: [] });

    const method = await requestJson(`${gateway.url}/v1/models`, { method: 'POST', token: key });
    assert.equal(method.status, 405);
    assert.equal(method.headers.get('allow'), 'GET');

    const unknown = await requestJson(`${gateway.url}/v1/unknown`, { token: key });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.type, 'not_found_error');

    // health не логирует ключ; в логах нет самого ключа
    const rawLogs = logLines.join('\n');
    assert.ok(!rawLogs.includes(key));
    const entries = logLines.map((line) => JSON.parse(line));
    const byPath = entries.filter((e) => e.path === '/v1/models');
    assert.ok(byPath.some((e) => e.status === 401));
  } finally {
    await gateway.close();
  }
});

test('auth: key reset действует на работающем сервере (перечитывание config.json)', async () => {
  const oldKey = generateHubKey();
  const config = { ...createHubKeyRecord(oldKey), providers: {} };
  const gateway = await startGateway({
    config,
    keys: {},
    getAuthRecord: () => config,
  });
  try {
    assert.equal((await requestJson(`${gateway.url}/v1/models`, { token: oldKey })).status, 200);
    const newKey = resetHubKey(config);
    assert.equal((await requestJson(`${gateway.url}/v1/models`, { token: oldKey })).status, 401);
    assert.equal((await requestJson(`${gateway.url}/v1/models`, { token: newKey })).status, 200);
  } finally {
    await gateway.close();
  }
});
