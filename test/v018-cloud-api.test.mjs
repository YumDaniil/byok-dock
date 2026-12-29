import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startCloudServer } from '../sync-server/server.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { makeTempHome, removeDir, requestJson, startGateway } from './helpers.mjs';

async function startCloud() {
  const dataDir = makeTempHome('byokdock-cloud-api-data-');
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir });
  return { server, url: `http://127.0.0.1:${port}`, dataDir };
}

async function startDock(home, hubKey) {
  return startGateway({
    config: { version: '0.23.1', providers: {} },
    keys: {},
    authRecord: createHubKeyRecord(hubKey),
    usageHome: home,
  });
}

test('v0.18 cloud API: облачный аккаунт через локальный шлюз, секреты и синхронизация', async () => {
  const old = process.env.BYOKDOCK_CLOUD_URL;
  const cloud = await startCloud();
  const homeA = makeTempHome();
  const homeB = makeTempHome();
  const hubA = generateHubKey();
  const hubB = generateHubKey();
  let gatewayA = null;
  let gatewayB = null;
  try {
    process.env.BYOKDOCK_CLOUD_URL = cloud.url;
    gatewayA = await startDock(homeA, hubA);
    gatewayB = await startDock(homeB, hubB);

    assert.equal((await requestJson(`${gatewayA.url}/api/cloud/status`)).status, 401, 'без ключа хаба облако недоступно');
    const status = await requestJson(`${gatewayA.url}/api/cloud/status`, { token: hubA });
    assert.equal(status.status, 200);
    assert.equal(status.json.loggedIn, false);
    assert.equal(status.json.serverUrl, cloud.url);

    const bad = await requestJson(`${gatewayA.url}/api/cloud/register`, {
      token: hubA, method: 'POST', body: { nick: 'test@example.com', password: 'password-one', passwordConfirm: 'password-one' },
    });
    assert.equal(bad.status, 400);
    assert.ok(String(bad.json.error.message || bad.json.error).includes('@') || String(bad.json.code).includes('nick'));

    const reg = await requestJson(`${gatewayA.url}/api/cloud/register`, {
      token: hubA, method: 'POST', body: { nick: 'Gateway_User', password: 'password-one', passwordConfirm: 'password-one' },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.loggedIn, true);
    assert.equal(reg.json.account.nick, 'Gateway_User');
    assert.equal(reg.json.recoveryCodes.length, 10);
    assert.equal(reg.json.device.bound, true);
    assert.equal(JSON.stringify(reg.json).includes(hubA), false);
    assert.equal(JSON.stringify(reg.json).includes('password-one'), false);
    assert.equal(JSON.stringify(reg.json).includes('byokcloud_'), false);

    const prefs = await requestJson(`${gatewayA.url}/api/cloud/preferences`, {
      token: hubA, method: 'POST', body: { theme: 'light', accent: 'violet' },
    });
    assert.equal(prefs.status, 200);
    assert.equal(prefs.json.preferences.theme, 'light');
    // Фоновая синхронизация после смены настроек; ждём коротко и синхронизируем явно.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const sync = await requestJson(`${gatewayA.url}/api/cloud/sync`, { token: hubA, method: 'POST', body: {} });
    assert.equal(sync.status, 200);
    assert.ok(sync.json.sync.lastVersion >= 1);
    assert.equal(sync.json.sync.lastError, null);

    const cloudRaw = fs.readFileSync(path.join(homeA, 'cloud.json'), 'utf8');
    assert.ok(!cloudRaw.includes('password-one'));
    assert.equal(fs.statSync(path.join(homeA, 'cloud.json')).mode & 0o777, 0o600);

    const login = await requestJson(`${gatewayB.url}/api/cloud/login`, {
      token: hubB, method: 'POST', body: { nick: 'gateway_user', password: 'password-one' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.json.loggedIn, true);
    assert.equal(login.json.device.bound, true);
    assert.equal(login.json.preferences.theme, 'light');
    assert.equal(login.json.preferences.accent, 'violet');

    const out = await requestJson(`${gatewayB.url}/api/cloud/logout`, { token: hubB, method: 'POST', body: {} });
    assert.equal(out.status, 200);
    assert.equal(out.json.loggedIn, false);
  } finally {
    if (old === undefined) delete process.env.BYOKDOCK_CLOUD_URL;
    else process.env.BYOKDOCK_CLOUD_URL = old;
    if (gatewayA) await gatewayA.close();
    if (gatewayB) await gatewayB.close();
    await new Promise((resolve) => cloud.server.close(resolve));
    removeDir(homeA);
    removeDir(homeB);
    removeDir(cloud.dataDir);
  }
});
