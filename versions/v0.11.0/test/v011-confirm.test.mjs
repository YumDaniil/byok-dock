import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AccountStore } from '../src/accounts.mjs';
import { deviceIdFromPublicKey, generateDeviceKeys } from '../src/device-identity.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import {
  MOCK_KEY,
  makeTempHome,
  removeDir,
  requestJson,
  startGateway,
  startMockProvider,
} from './helpers.mjs';

const PASSWORD = 'confirm-account-pass-123';

function makeHermesDir() {
  const dir = makeTempHome('byokdock-hermes-');
  fs.writeFileSync(path.join(dir, 'config.yaml'), 'model:\n  provider: custom\n\nproviders: {}\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.env'), '# test env\n', 'utf8');
  return dir;
}

test('v0.11 confirm: одноразовый код/подтверждение в профиле, хеш кода, истечение и блокировка попыток', () => {
  const home = makeTempHome();
  try {
    let clock = 1_800_000_000_000;
    const store = new AccountStore({ home, now: () => clock });
    const reg = store.register({ login: 'confirm.user', password: PASSWORD });
    const token = reg.session.token;
    const deviceId = 'dev_0123456789abcdef';
    // Привязываем устройство с корректным ключом.
    const keys = generateDeviceKeys();
    const realId = deviceIdFromPublicKey(keys.publicKey);
    store.bindDevice(token, { deviceId: realId, name: 'Mac', publicKey: keys.publicKey, platform: 'macOS' });

    assert.deepEqual(store.requestByokConnection({ deviceId, client: 'hermes' }), { required: false, reason: 'no-account', status: 'unverified' });

    const created = store.requestByokConnection({ deviceId: realId, client: 'hermes', keyLabel: 'Hermes Agent' });
    assert.equal(created.required, true);
    assert.equal(created.connection.status, 'pending');
    assert.equal(created.connection.codeReady, false);
    assert.equal('code' in created, false, 'запрос подключения не возвращает код');
    const requestId = created.connection.id;

    // Код можно запросить только из профиля (сессия).
    assert.throws(() => store.issueByokCode('byokacc_' + '0'.repeat(64), requestId), (err) => err.status === 401);
    assert.throws(() => store.confirmByokCode({ requestId, code: '12345678' }), (err) => err.code === 'ACCOUNT_CODE_EXPIRED');

    const issued = store.issueByokCode(token, requestId);
    assert.match(issued.code, /^\d{8}$/);
    assert.equal(issued.requestId, requestId);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'accounts.json'), 'utf8')).accounts[reg.account.id].byokConnections[requestId].codeHash !== null, true);
    const raw = fs.readFileSync(path.join(home, 'accounts.json'), 'utf8');
    assert.ok(!raw.includes(issued.code), 'одноразовый код хранится только как хеш');
    assert.ok(!raw.includes(PASSWORD), 'пароль не хранится открытым текстом');

    // Неверный код: 401, после 5 попыток код сбрасывается (429).
    const wrong = issued.code === '00000000' ? '11111111' : '00000000';
    for (let i = 0; i < 4; i += 1) {
      assert.throws(() => store.confirmByokCode({ requestId, code: wrong }), (err) => err.status === 401 && err.code === 'ACCOUNT_BAD_CODE');
    }
    assert.throws(() => store.confirmByokCode({ requestId, code: wrong }), (err) => err.status === 429 && err.code === 'ACCOUNT_CODE_LOCKED');
    assert.throws(() => store.confirmByokCode({ requestId, code: issued.code }), (err) => err.code === 'ACCOUNT_CODE_EXPIRED' || err.code === 'ACCOUNT_CODE_EXPIRED');

    // Новый код, истечение по времени.
    const issued2 = store.issueByokCode(token, requestId);
    clock += 11 * 60 * 1000;
    assert.throws(() => store.confirmByokCode({ requestId, code: issued2.code }), (err) => err.code === 'ACCOUNT_CODE_EXPIRED');

    const issued3 = store.issueByokCode(token, requestId);
    const confirmed = store.confirmByokCode({ requestId, code: issued3.code });
    assert.equal(confirmed.connection.status, 'confirmed');
    assert.equal(confirmed.connection.confirmedVia, 'code');
    assert.equal(confirmed.account.login, 'confirm.user');
    assert.ok(!JSON.stringify(confirmed).includes(issued3.code));
    // Повторное применение того же кода/запроса идемпотентно и не меняет подтверждение.
    const again = store.confirmByokCode({ requestId, code: issued3.code });
    assert.equal(again.connection.status, 'confirmed');
    assert.equal(again.connection.confirmedVia, 'code');
    assert.throws(() => store.issueByokCode(token, requestId), (err) => err.code === 'ACCOUNT_ALREADY_CONFIRMED');

    // Подтверждение в профиле без кода (другой клиент).
    const second = store.requestByokConnection({ deviceId: realId, client: 'opencode', keyLabel: 'OpenCode' });
    assert.equal(second.required, true);
    const approved = store.approveByokInProfile(token, second.connection.id);
    assert.equal(approved.connection.status, 'confirmed');
    assert.equal(approved.connection.confirmedVia, 'profile');

    // Отмена запроса.
    const third = store.requestByokConnection({ deviceId: realId, client: 'other', keyLabel: 'Other' });
    const removed = store.cancelByokConnection(token, third.connection.id);
    assert.equal(removed.removed, third.connection.id);
    assert.equal(store.listByokConnections(token).connections.length, 2);

    // Повторный запрос от того же клиента возвращает уже подтверждённое подключение.
    const reused = store.requestByokConnection({ deviceId: realId, client: 'hermes', keyLabel: 'Hermes Agent' });
    assert.equal(reused.connection.id, requestId);
    assert.equal(reused.connection.status, 'confirmed');
  } finally {
    removeDir(home);
  }
});

test('v0.11 confirm API: Hermes sync создаёт запрос, код из профиля подтверждает, ответы без секретов', async () => {
  const home = makeTempHome();
  const hermesHome = makeHermesDir();
  const hubKey = generateHubKey();
  const mock = await startMockProvider({ key: MOCK_KEY, models: ['alpha'] });
  const gateway = await startGateway({
    config: { version: '0.11.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(hubKey),
    usageHome: home,
    hermesHome,
    gatewayPort: 8787,
  });
  try {
    const reg = await requestJson(`${gateway.url}/api/account/register`, {
      method: 'POST',
      body: { login: 'hermes.user@example.invalid', password: PASSWORD, displayName: 'Hermes профиль' },
    });
    assert.equal(reg.status, 201);
    const token = reg.json.token;
    const bind = await requestJson(`${gateway.url}/api/account/devices/bind`, { method: 'POST', token, body: {} });
    assert.equal(bind.status, 200);

    // Hermes-sync подключает BYOK-ключ и создаёт запрос на подтверждение аккаунта.
    const sync = await requestJson(`${gateway.url}/api/hermes/sync`, { method: 'POST', token: hubKey, body: {} });
    assert.equal(sync.status, 200);
    assert.equal(sync.json.ok, true);
    assert.ok(sync.json.accountConfirmation, 'sync должен вернуть accountConfirmation');
    assert.equal(sync.json.accountConfirmation.required, true);
    assert.equal(sync.json.accountConfirmation.connection.status, 'pending');
    assert.equal(sync.json.accountConfirmation.connection.client, 'hermes');
    assert.equal('code' in sync.json.accountConfirmation, false);
    assert.ok(!sync.text.includes(PASSWORD));
    assert.ok(!sync.text.includes(hubKey));
    assert.ok(!sync.text.includes(MOCK_KEY));

    const list = await requestJson(`${gateway.url}/api/account/byok/requests`, { token });
    assert.equal(list.status, 200);
    assert.equal(list.json.connections.length, 1);
    const requestId = list.json.connections[0].id;
    assert.equal(list.json.connections[0].status, 'pending');

    // GET запросов без сессии — 401.
    assert.equal((await requestJson(`${gateway.url}/api/account/byok/requests`)).status, 401);

    // Подтверждение кодом: код выдаёт только профиль (сессия).
    assert.equal((await requestJson(`${gateway.url}/api/account/byok/requests/${requestId}/code`, { method: 'POST' })).status, 401);
    const issued = await requestJson(`${gateway.url}/api/account/byok/requests/${requestId}/code`, { method: 'POST', token });
    assert.equal(issued.status, 200);
    assert.match(issued.json.code, /^\d{8}$/);
    assert.equal(issued.json.connection.codeReady, true);
    assert.ok(!issued.text.includes(PASSWORD));

    // Код подтверждается ключом хаба (интеграция) или сессией; без авторизации — 401.
    const wrong = issued.json.code === '00000000' ? '11111111' : '00000000';
    assert.equal((await requestJson(`${gateway.url}/api/account/byok/confirm`, { method: 'POST', body: { requestId, code: wrong } })).status, 401);
    const badCode = await requestJson(`${gateway.url}/api/account/byok/confirm`, { method: 'POST', token: hubKey, body: { requestId, code: wrong } });
    assert.equal(badCode.status, 401);
    assert.equal(badCode.json.error.type, 'ACCOUNT_BAD_CODE');
    const confirmed = await requestJson(`${gateway.url}/api/account/byok/confirm`, { method: 'POST', token: hubKey, body: { requestId, code: issued.json.code } });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.connection.status, 'confirmed');
    assert.equal(confirmed.json.connection.confirmedVia, 'code');
    assert.equal(confirmed.json.account.login, 'hermes.user@example.invalid');
    assert.ok(!confirmed.text.includes(issued.json.code));
    assert.ok(!confirmed.text.includes(PASSWORD));
    assert.ok(!confirmed.text.includes(hubKey));

    // Повторный Hermes-sync видит уже подтверждённое подключение.
    const syncAgain = await requestJson(`${gateway.url}/api/hermes/sync`, { method: 'POST', token: hubKey, body: {} });
    assert.equal(syncAgain.status, 200);
    assert.equal(syncAgain.json.accountConfirmation.connection.id, requestId);
    assert.equal(syncAgain.json.accountConfirmation.connection.status, 'confirmed');
    assert.ok(!syncAgain.text.includes(issued.json.code));

    // Второй клиент подтверждается кнопкой в профиле (без кода).
    const req2 = await requestJson(`${gateway.url}/api/account/byok/requests`, {
      method: 'POST',
      token: hubKey,
      body: { client: 'opencode', keyLabel: 'OpenCode' },
    });
    assert.equal(req2.status, 200);
    const id2 = req2.json.connection.id;
    assert.equal(req2.json.connection.status, 'pending');
    const approved = await requestJson(`${gateway.url}/api/account/byok/requests/${id2}/approve`, { method: 'POST', token });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.connection.status, 'confirmed');
    assert.equal(approved.json.connection.confirmedVia, 'profile');

    // Отмена запроса через DELETE.
    const req3 = await requestJson(`${gateway.url}/api/account/byok/requests`, {
      method: 'POST',
      token: hubKey,
      body: { client: 'other', keyLabel: 'Other client' },
    });
    const cancelled = await requestJson(`${gateway.url}/api/account/byok/requests/${req3.json.connection.id}`, { method: 'DELETE', token });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.removed, req3.json.connection.id);

    const finalList = await requestJson(`${gateway.url}/api/account/byok/requests`, { token });
    assert.equal(finalList.json.connections.length, 2);
    assert.ok(finalList.json.connections.every((c) => c.status === 'confirmed'));

    // В файле аккаунтов нет открытых кодов/пароля/токена.
    const raw = fs.readFileSync(path.join(home, 'accounts.json'), 'utf8');
    assert.ok(!raw.includes(PASSWORD));
    assert.ok(!raw.includes(issued.json.code));
    assert.ok(!raw.includes(token));
    assert.ok(!raw.includes(hubKey));
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
    removeDir(hermesHome);
  }
});
