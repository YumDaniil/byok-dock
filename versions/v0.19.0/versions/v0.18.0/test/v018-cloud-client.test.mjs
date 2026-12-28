import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startCloudServer } from '../sync-server/server.mjs';
import { CloudClient, validateCloudNick, CloudClientError } from '../src/cloud-client.mjs';

function tempDir(prefix = 'byokdock-cloud-client-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function start() {
  const dir = tempDir('byokdock-cloud-srv-');
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  return { server, url: `http://127.0.0.1:${port}` };
}

async function expectCloudError(fn) {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof CloudClientError, `ожидалась CloudClientError, получено ${err && err.name}: ${err && err.message}`);
    return err;
  }
  assert.fail('ожидалась ошибка CloudClientError');
}

test('cloud client v0.18: проверка ника и пароля до запроса', () => {
  for (const bad of ['test@example.com', 'a@b.c', 'mail@x', 'admin', 'ab', 'bad nick', '.nick', 'nick.', 'a..b']) {
    assert.throws(() => validateCloudNick(bad), CloudClientError, `ник ${bad}`);
  }
  assert.equal(validateCloudNick('  Daniil_01  '), 'Daniil_01');
  assert.equal(validateCloudNick('МойНик'), 'МойНик');
  assert.equal(validateCloudNick('a.b-c_d'), 'a.b-c_d');
});

test('cloud client v0.18: регистрация, привязка устройства, настройки и синхронизация на второе устройство', async () => {
  const { server, url } = await start();
  const homeA = tempDir();
  const homeB = tempDir();
  try {
    const a = new CloudClient({ home: homeA, serverUrl: url });
    const bad = await expectCloudError(() => a.register({ nick: 'user@mail.ru', password: 'password-one' }));
    assert.equal(bad.code, 'NICK_EMAIL_LIKE');
    const reg = await a.register({ nick: 'Daniil_01', password: 'password-one', passwordConfirm: 'password-one' });
    assert.equal(reg.loggedIn, true);
    assert.equal(reg.account.nick, 'Daniil_01');
    assert.equal(reg.recoveryCodes.length, 10);
    assert.equal(reg.bindWarning, null);
    assert.equal(reg.device.bound, true);
    assert.equal(reg.devices.length, 1);
    assert.equal(JSON.stringify(reg).includes('byokcloud_'), false);

    a.updatePreferences({ theme: 'light', accent: 'violet', zoom: 1.1 });
    await a.syncNow();
    const after = a.status();
    assert.equal(after.sync.lastVersion, 1);
    assert.equal(after.preferences.theme, 'light');

    const b = new CloudClient({ home: homeB, serverUrl: url });
    const login = await b.login({ nick: 'daniil_01', password: 'password-one' });
    assert.equal(login.loggedIn, true);
    assert.equal(login.bindWarning, null);
    assert.equal(login.device.bound, true);
    assert.equal(b.status().preferences.theme, 'light');
    assert.equal(b.status().preferences.accent, 'violet');
    assert.equal(b.status().preferences.zoom, 1.1);
    assert.equal(b.status().sync.lastVersion, 1);

    b.updatePreferences({ theme: 'dark' });
    await b.syncNow();
    assert.equal(b.status().sync.lastVersion, 2);
    await a.syncNow();
    assert.equal(a.status().preferences.theme, 'dark');
    assert.equal(a.status().preferences.accent, 'violet');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cloud client v0.18: смена пароля перешифровывает пакет, восстановление пересоздаёт', async () => {
  const { server, url } = await start();
  const homeA = tempDir();
  const homeB = tempDir();
  try {
    const a = new CloudClient({ home: homeA, serverUrl: url });
    const reg = await a.register({ nick: 'Nick_Change', password: 'password-one' });
    a.updatePreferences({ theme: 'light' });
    await a.syncNow();
    const changed = await a.changePassword({ currentPassword: 'password-one', newPassword: 'password-two' });
    assert.equal(changed.loggedIn, true);
    assert.equal(changed.sync.lastVersion, 2);

    const b = new CloudClient({ home: homeB, serverUrl: url });
    const wrong = await expectCloudError(() => b.login({ nick: 'Nick_Change', password: 'password-one' }));
    assert.equal(wrong.status, 401);
    await b.login({ nick: 'Nick_Change', password: 'password-two' });
    assert.equal(b.status().preferences.theme, 'light');

    const c = new CloudClient({ home: tempDir(), serverUrl: url });
    const recovered = await c.recover({ nick: 'Nick_Change', recoveryCode: reg.recoveryCodes[0], newPassword: 'password-three' });
    assert.equal(recovered.loggedIn, true);
    assert.equal(recovered.recoveryCodes.length, 10);
    assert.equal(recovered.cloudReset, true);
    const oldLogin = await expectCloudError(() => new CloudClient({ home: tempDir(), serverUrl: url }).login({ nick: 'Nick_Change', password: 'password-two' }));
    assert.equal(oldLogin.status, 401);
    const d = new CloudClient({ home: tempDir(), serverUrl: url });
    await d.login({ nick: 'Nick_Change', password: 'password-three' });
    assert.equal(d.status().preferences, null);
    assert.equal(d.status().sync.lastVersion, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cloud client v0.18: адрес сервера, выход и сохранение токена только локально с 0600', async () => {
  const { server, url } = await start();
  const home = tempDir();
  try {
    const a = new CloudClient({ home, serverUrl: url });
    await a.register({ nick: 'Nick_Local', password: 'password-one' });
    const file = path.join(home, 'cloud.json');
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);
    const raw = fs.readFileSync(file, 'utf8');
    assert.match(raw, /byokcloud_[0-9a-f]{64}/);
    assert.equal(raw.includes('password-one'), false);
    const changed = a.setServerUrl('https://example.com');
    assert.equal(changed.loggedIn, false);
    assert.equal(changed.serverUrl, 'https://example.com');
    assert.equal(fs.readFileSync(file, 'utf8').includes('byokcloud_'), false);
    assert.throws(() => a.setServerUrl('ftp://example.com'), CloudClientError);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
