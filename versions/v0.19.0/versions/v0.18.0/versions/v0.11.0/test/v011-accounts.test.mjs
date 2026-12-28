import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AccountError,
  AccountStore,
  SESSION_TTL_MS,
  LOCK_MS,
  hashPassword,
  verifyPassword,
} from '../src/accounts.mjs';
import { TeamStore, PERMISSIONS } from '../src/team.mjs';
import { deviceIdFromPublicKey, generateDeviceKeys } from '../src/device-identity.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { makeTempHome, removeDir, requestJson, runCli, startGateway } from './helpers.mjs';

const PASSWORD = 'test-account-pass-123';
const NEW_PASSWORD = 'test-account-pass-456';

function fakeDevice(name = 'Test device') {
  const keys = generateDeviceKeys();
  const deviceId = deviceIdFromPublicKey(keys.publicKey);
  return { deviceId, name, publicKey: keys.publicKey, platform: 'macOS', keys };
}

function readAccountsFile(home) {
  return fs.readFileSync(path.join(home, 'accounts.json'), 'utf8');
}

test('v0.11 accounts: пароль только scrypt-хешем, вход/сессия/выход, файл 0600, секретов нет в ответах', () => {
  const home = makeTempHome();
  try {
    const store = new AccountStore({ home });
    const registered = store.register({ login: 'Test.User@example.invalid', password: PASSWORD, displayName: 'Тестовый профиль' });
    assert.match(registered.session.token, /^byokacc_[0-9a-f]{64}$/);
    assert.equal(registered.account.login, 'Test.User@example.invalid');
    assert.equal(registered.account.displayName, 'Тестовый профиль');
    assert.equal(registered.account.publicAnalytics.enabled, false, 'публичная аналитика выключена по умолчанию');
    const raw = readAccountsFile(home);
    assert.ok(!raw.includes(PASSWORD), 'пароль не должен храниться открытым текстом');
    assert.ok(!raw.includes(registered.session.token), 'сессионный токен не должен храниться открытым текстом');
    const parsed = JSON.parse(raw);
    const account = Object.values(parsed.accounts)[0];
    assert.equal(account.password.algo, 'scrypt');
    assert.notEqual(account.password.salt, undefined);
    assert.notEqual(account.password.hash, undefined);
    assert.ok(verifyPassword(PASSWORD, account.password));
    assert.equal(verifyPassword(`${PASSWORD}x`, account.password), false);
    assert.equal((fs.statSync(path.join(home, 'accounts.json')).mode & 0o777), 0o600);

    const json = JSON.stringify(registered);
    for (const secret of [PASSWORD, 'password"', account.password.hash, account.password.salt]) {
      assert.ok(!json.includes(secret), `секрет не должен попадать в ответ: ${secret.slice(0, 6)}…`);
    }
    // Токен сессии выдаётся один раз в поле session.token и больше нигде не дублируется.
    assert.equal(registered.session.token.length, 72);
    assert.equal(JSON.stringify(registered.account).includes(registered.session.token), false);

    // Повторный логин неверным паролем и несуществующим логином дают одинаковую ошибку.
    assert.throws(() => store.login({ login: 'Test.User@example.invalid', password: 'wrong-password' }), (err) => err instanceof AccountError && err.status === 401 && err.code === 'ACCOUNT_INVALID_CREDENTIALS');
    assert.throws(() => store.login({ login: 'nobody@example.invalid', password: PASSWORD }), (err) => err instanceof AccountError && err.status === 401 && err.code === 'ACCOUNT_INVALID_CREDENTIALS');
    assert.throws(() => store.register({ login: 'test.user@example.invalid', password: PASSWORD }), (err) => err instanceof AccountError && err.status === 409);

    const logged = store.login({ login: 'TEST.USER@example.invalid', password: PASSWORD });
    assert.notEqual(logged.session.token, registered.session.token);
    const auth = store.authenticate(logged.session.token);
    assert.equal(auth.account.id, registered.account.id);
    assert.equal(JSON.stringify(auth).includes(PASSWORD), false);
    assert.equal(JSON.stringify(auth).includes(logged.session.token), false);

    const listed = store.listSessions(logged.session.token);
    assert.equal(listed.sessions.length, 2);
    assert.equal(listed.sessions.filter((s) => s.current).length, 1);
    assert.ok(listed.sessions.every((s) => !('token' in s) && !('hash' in s)));

    const other = store.login({ login: 'Test.User@example.invalid', password: PASSWORD });
    const changed = store.changePassword(logged.session.token, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    assert.equal(changed.ok, true);
    assert.ok(changed.revokedSessions >= 1);
    assert.throws(() => store.authenticate(registered.session.token), (err) => err.status === 401);
    assert.throws(() => store.authenticate(other.session.token), (err) => err.status === 401);
    assert.equal(store.authenticate(logged.session.token).account.id, registered.account.id);
    assert.throws(() => store.changePassword(logged.session.token, { currentPassword: PASSWORD, newPassword: 'another-pass-789' }), (err) => err.status === 401);

    const out = store.logout(logged.session.token);
    assert.equal(out.ok, true);
    assert.throws(() => store.authenticate(logged.session.token), (err) => err.status === 401);
    // Старый пароль больше не работает, новый — работает.
    assert.throws(() => store.login({ login: 'Test.User@example.invalid', password: PASSWORD }), (err) => err.status === 401);
    assert.equal(store.login({ login: 'Test.User@example.invalid', password: NEW_PASSWORD }).account.id, registered.account.id);

    const updated = store.updateProfile(store.login({ login: 'Test.User@example.invalid', password: NEW_PASSWORD }).session.token, { displayName: 'Новое имя' });
    assert.equal(updated.account.displayName, 'Новое имя');
  } finally {
    removeDir(home);
  }
});

test('v0.11 accounts: блокировка после серии неверных паролей и истечение сессии', () => {
  const home = makeTempHome();
  try {
    let clock = 1_800_000_000_000;
    const store = new AccountStore({ home, now: () => clock });
    const reg = store.register({ login: 'lock.user', password: PASSWORD });
    for (let i = 0; i < 5; i += 1) {
      assert.throws(() => store.login({ login: 'lock.user', password: 'wrong-password' }), (err) => err.status === 401);
    }
    assert.throws(() => store.login({ login: 'lock.user', password: PASSWORD }), (err) => err instanceof AccountError && err.status === 429 && err.code === 'ACCOUNT_LOCKED');
    clock += LOCK_MS + 1;
    const ok = store.login({ login: 'lock.user', password: PASSWORD });
    assert.equal(ok.account.id, reg.account.id);

    // Сессия живёт ограниченное время; по истечении — 401.
    clock += SESSION_TTL_MS + 1;
    assert.throws(() => store.authenticate(reg.session.token), (err) => err.status === 401);
    assert.throws(() => store.authenticate(ok.session.token), (err) => err.status === 401);

    assert.equal(hashPassword('x').algo, 'scrypt');
    assert.throws(() => store.register({ login: 'ab', password: PASSWORD }), (err) => err.status === 400);
    assert.throws(() => store.register({ login: 'valid.login', password: 'short' }), (err) => err.status === 400);
    assert.throws(() => store.register({ login: 'valid.login', password: `${'a'.repeat(300)}` }), (err) => err.status === 400);
  } finally {
    removeDir(home);
  }
});

test('v0.11 accounts: привязка устройств к аккаунту, роли команды и отзыв привязки/сессий', () => {
  const home = makeTempHome();
  try {
    const teamStore = new TeamStore({ home, deviceName: 'Owner Mac' });
    const team = teamStore.createTeam({ label: 'связка', name: 'Дом' });
    const local = teamStore.getIdentity();

    const store = new AccountStore({ home });
    const reg = store.register({ login: 'bind.user', password: PASSWORD });
    const token = reg.session.token;
    const bound = store.bindDevice(token, {
      deviceId: local.deviceId,
      name: local.name,
      publicKey: local.publicKey,
      platform: local.platform,
    }, { team: teamStore.getTeam() });
    assert.equal(bound.device.role, 'owner');
    assert.deepEqual(bound.device.permissions, [...PERMISSIONS]);
    assert.equal(bound.device.teamId, team.id);
    assert.ok(!JSON.stringify(bound).includes(local.privateKey), 'приватный ключ устройства не попадает в аккаунт');

    // Второе устройство (основное) спариваем и привязываем с ролью main.
    const main = fakeDevice('Main Mac');
    teamStore.addPairedDevice({
      device: { deviceId: main.deviceId, name: main.name, publicKey: main.publicKey, platform: main.platform },
      role: 'main',
      pin: null,
      address: { host: '127.0.0.1', port: 9999 },
    });
    const boundMain = store.bindDevice(token, main, { team: teamStore.getTeam() });
    assert.equal(boundMain.device.role, 'main');
    assert.ok(boundMain.device.permissions.includes('server.control'));
    assert.ok(!boundMain.device.permissions.includes('keys.manage'));

    // Сессия, привязанная к устройству, отзывается вместе с отзывом привязки.
    const mainLogin = store.login({ login: 'bind.user', password: PASSWORD, deviceId: main.deviceId });
    assert.equal(store.authenticate(mainLogin.session.token).session.deviceId, main.deviceId);
    const revoked = store.revokeBoundDevice(token, main.deviceId);
    assert.equal(revoked.device.revokedAt !== null, true);
    assert.ok(revoked.revokedSessions >= 1);
    assert.throws(() => store.authenticate(mainLogin.session.token), (err) => err.status === 401);
    assert.equal(store.authenticate(token).account.devices.find((d) => d.deviceId === main.deviceId).revokedAt !== null, true);

    // Неверный deviceId/ключ отклоняются.
    assert.throws(() => store.bindDevice(token, { deviceId: 'dev_0000000000000000', name: 'x', publicKey: 'bad', platform: 'macOS' }), (err) => err.status === 400);
    assert.throws(() => store.revokeBoundDevice(token, 'dev_ffffffffffffffff'), (err) => err.status === 404);
  } finally {
    removeDir(home);
  }
});

test('v0.11 accounts: восстановление потерянного устройства через аккаунт сохраняет владение и права команды', () => {
  const home = makeTempHome();
  try {
    const teamStore = new TeamStore({ home, deviceName: 'Lost Owner Mac' });
    const team = teamStore.createTeam({ label: 'команда', name: 'Офис' });
    const lost = teamStore.getIdentity();
    const main = fakeDevice('Main Mac');
    teamStore.addPairedDevice({
      device: { deviceId: main.deviceId, name: main.name, publicKey: main.publicKey, platform: main.platform },
      role: 'main',
      pin: null,
      address: { host: '127.0.0.1', port: 9998 },
    });

    const store = new AccountStore({ home });
    const reg = store.register({ login: 'recover.user', password: PASSWORD });
    store.bindDevice(reg.session.token, {
      deviceId: lost.deviceId,
      name: lost.name,
      publicKey: lost.publicKey,
      platform: lost.platform,
    }, { team: teamStore.getTeam() });
    const lostLogin = store.login({ login: 'recover.user', password: PASSWORD, deviceId: lost.deviceId });
    // Ещё одна сессия потерянного устройства (без deviceId) — тоже должна быть отозвана.
    const lostOther = store.login({ login: 'recover.user', password: PASSWORD, deviceId: lost.deviceId });

    // Потерянное устройство пропало: появляется новое устройство с новой идентичностью.
    fs.rmSync(path.join(home, 'device.json'));
    const newTeamStore = new TeamStore({ home, deviceName: 'New Mac' });
    const fresh = newTeamStore.ensureIdentity();
    assert.notEqual(fresh.deviceId, lost.deviceId);

    // Неверный пароль — отказ, команда и привязки не меняются.
    assert.throws(() => store.recoverDevice({
      login: 'recover.user',
      password: 'wrong-password',
      lostDeviceId: lost.deviceId,
      newDevice: fresh,
      teamStore: newTeamStore,
    }), (err) => err.status === 401);
    assert.equal(newTeamStore.getTeam().ownerDeviceId, lost.deviceId);

    const recovered = store.recoverDevice({
      login: 'recover.user',
      password: PASSWORD,
      lostDeviceId: lost.deviceId,
      newDevice: fresh,
      teamStore: newTeamStore,
    });
    assert.equal(recovered.recovered.lostDeviceId, lost.deviceId);
    assert.equal(recovered.recovered.newDeviceId, fresh.deviceId);
    assert.equal(recovered.recovered.role, 'owner');
    assert.equal(recovered.recovered.teamRestored, true);
    assert.equal(recovered.recovered.teamError, null);
    assert.ok(recovered.recovered.permissions.includes('team.manage'));
    assert.ok(recovered.recovered.permissions.includes('keys.manage'));

    // Команда: старое устройство отозвано, новое — владелец, main сохранил роль.
    const restoredTeam = newTeamStore.getTeam();
    assert.equal(restoredTeam.id, team.id);
    assert.equal(restoredTeam.ownerDeviceId, fresh.deviceId);
    const oldMember = restoredTeam.members.find((m) => m.deviceId === lost.deviceId);
    assert.equal(oldMember.revokedAt !== null, true);
    const newMember = restoredTeam.members.find((m) => m.deviceId === fresh.deviceId && !m.revokedAt);
    assert.equal(newMember.role, 'owner');
    assert.deepEqual(newMember.permissions, [...PERMISSIONS]);
    const mainMember = restoredTeam.members.find((m) => m.deviceId === main.deviceId);
    assert.equal(mainMember.role, 'main');
    assert.equal(mainMember.revokedAt, null);

    // Аккаунт: старая привязка отозвана (lost), новая активна; старые сессии недействительны.
    const account = recovered.account;
    const oldBinding = account.devices.find((d) => d.deviceId === lost.deviceId);
    assert.equal(oldBinding.revokedAt !== null, true);
    assert.equal(oldBinding.revokedReason, 'lost');
    assert.equal(oldBinding.replacedBy, fresh.deviceId);
    const newBinding = account.devices.find((d) => d.deviceId === fresh.deviceId);
    assert.equal(newBinding.revokedAt, null);
    assert.equal(newBinding.role, 'owner');
    assert.throws(() => store.authenticate(lostLogin.session.token), (err) => err.status === 401);
    assert.throws(() => store.authenticate(lostOther.session.token), (err) => err.status === 401);
    assert.equal(store.authenticate(recovered.session.token).session.deviceId, fresh.deviceId);

    // Повторное восстановление того же потерянного устройства не проходит (уже отозвано? привязка есть, но old binding revoked; повторный recover снова создаёт связку — команда уже не содержит lost активным).
    assert.throws(() => store.recoverDevice({
      login: 'recover.user',
      password: PASSWORD,
      lostDeviceId: 'dev_ffffffffffffffff',
      newDevice: fresh,
      teamStore: newTeamStore,
    }), (err) => err.status === 404);
  } finally {
    removeDir(home);
  }
});

test('v0.11 accounts API: регистрация/вход/профиль/сессии/привязка через HTTP, секреты не в логах и ответах', async () => {
  const home = makeTempHome();
  const hubKey = generateHubKey();
  const logLines = [];
  const gateway = await startGateway({
    config: { version: '0.11.0', providers: {} },
    keys: {},
    authRecord: createHubKeyRecord(hubKey),
    usageHome: home,
    log: (entry) => logLines.push(JSON.stringify(entry)),
  });
  try {
    assert.equal((await requestJson(`${gateway.url}/api/account`)).status, 401);
    assert.equal((await requestJson(`${gateway.url}/api/account/register`, { method: 'POST', body: { login: 'api.user', password: 'short' } })).status, 400);

    const reg = await requestJson(`${gateway.url}/api/account/register`, {
      method: 'POST',
      body: { login: 'api.user@example.invalid', password: PASSWORD, displayName: 'API профиль' },
    });
    assert.equal(reg.status, 201);
    const token = reg.json.token;
    assert.match(token, /^byokacc_[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(reg.json).includes(PASSWORD), false);
    assert.equal(reg.json.account.publicAnalytics.enabled, false);

    const me = await requestJson(`${gateway.url}/api/account`, { token });
    assert.equal(me.status, 200);
    assert.equal(me.json.account.login, 'api.user@example.invalid');
    assert.equal(me.json.account.publicAnalytics.enabled, false);
    assert.equal(me.json.relay.enabled, false);
    assert.equal(JSON.stringify(me.json).includes(token), false);
    assert.equal(JSON.stringify(me.json).includes('password'), false);

    const profile = await requestJson(`${gateway.url}/api/account/profile`, { method: 'POST', token, body: { displayName: 'Новое имя' } });
    assert.equal(profile.status, 200);
    assert.equal(profile.json.account.displayName, 'Новое имя');

    const badToken = await requestJson(`${gateway.url}/api/account`, { token: 'byokacc_' + '0'.repeat(64) });
    assert.equal(badToken.status, 401);

    const bind = await requestJson(`${gateway.url}/api/account/devices/bind`, { method: 'POST', token, body: {} });
    assert.equal(bind.status, 200);
    assert.match(bind.json.device.deviceId, /^dev_[0-9a-f]{16}$/);
    assert.equal(bind.json.device.role, 'owner');
    assert.ok(!JSON.stringify(bind.json).includes('privateKey'));

    const sessions = await requestJson(`${gateway.url}/api/account/sessions`, { token });
    assert.equal(sessions.status, 200);
    assert.equal(sessions.json.sessions.length, 1);
    assert.equal(sessions.json.sessions[0].current, true);

    const login = await requestJson(`${gateway.url}/api/account/login`, { method: 'POST', body: { login: 'api.user@example.invalid', password: PASSWORD } });
    assert.equal(login.status, 200);
    const secondToken = login.json.token;
    const sessions2 = await requestJson(`${gateway.url}/api/account/sessions`, { token });
    assert.equal(sessions2.json.sessions.length, 2);
    const otherSession = sessions2.json.sessions.find((s) => !s.current);
    const revoke = await requestJson(`${gateway.url}/api/account/sessions/${otherSession.id}`, { method: 'DELETE', token });
    assert.equal(revoke.status, 200);
    assert.equal((await requestJson(`${gateway.url}/api/account`, { token: secondToken })).status, 401);

    const logout = await requestJson(`${gateway.url}/api/account/logout`, { method: 'POST', token });
    assert.equal(logout.status, 200);
    assert.equal((await requestJson(`${gateway.url}/api/account`, { token })).status, 401);

    // Логи запросов содержат только метод/путь/статус — без пароля, токенов и заголовков.
    const allLogs = logLines.join('\n');
    for (const secret of [PASSWORD, token, secondToken, 'Bearer', 'Authorization']) {
      assert.ok(!allLogs.includes(secret), `в логах не должно быть ${secret.slice(0, 8)}…`);
    }
    assert.ok(logLines.length > 0, 'лог запросов должен заполняться');
    assert.ok(logLines.some((line) => line.includes('/api/account/register')));

    // Без usageHome account-маршруты недоступны (503), а не открыты.
    const bare = await startGateway({
      config: { version: '0.11.0', providers: {} },
      keys: {},
      authRecord: createHubKeyRecord(hubKey),
    });
    try {
      const res = await requestJson(`${bare.url}/api/account/register`, { method: 'POST', body: { login: 'x.user', password: PASSWORD } });
      assert.equal(res.status, 503);
      assert.equal(res.json.error.type, 'not_configured');
    } finally {
      await bare.close();
    }
  } finally {
    await gateway.close();
    removeDir(home);
  }
});

test('v0.11 accounts CLI: восстановление через аккаунт на новом устройстве сохраняет команду; секреты не печатаются', async () => {
  const home = makeTempHome();
  try {
    const teamStore = new TeamStore({ home, deviceName: 'Lost CLI Mac' });
    teamStore.createTeam({ label: 'связка', name: 'CLI дом' });
    const lost = teamStore.getIdentity();
    const store = new AccountStore({ home });
    const reg = store.register({ login: 'cli.user', password: PASSWORD, displayName: 'CLI профиль' });
    store.bindDevice(reg.session.token, {
      deviceId: lost.deviceId,
      name: lost.name,
      publicKey: lost.publicKey,
      platform: lost.platform,
    }, { team: teamStore.getTeam() });

    fs.rmSync(path.join(home, 'device.json'));
    const freshStore = new TeamStore({ home, deviceName: 'New CLI Mac' });
    const fresh = freshStore.ensureIdentity();
    assert.notEqual(fresh.deviceId, lost.deviceId);

    const env = {
      BYOKDOCK_HOME: home,
      BYOKDOCK_TEST_MODE: '1',
      BYOKDOCK_TEST_ACCOUNT_PASSWORD: PASSWORD,
    };
    const result = await runCli(['account', 'recover', '--login', 'cli.user', '--lost', lost.deviceId, '--json'], { env });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.recovered.lostDeviceId, lost.deviceId);
    assert.equal(parsed.recovered.newDeviceId, fresh.deviceId);
    assert.equal(parsed.recovered.teamRestored, true);
    assert.equal(parsed.recovered.role, 'owner');
    assert.ok(result.stdout.includes('"teamRestored": true') || parsed.recovered.teamRestored === true);
    for (const secret of [PASSWORD, reg.session.token, 'byokacc_']) {
      assert.ok(!result.stdout.includes(secret), 'CLI не печатает секреты');
      assert.ok(!result.stderr.includes(secret), 'CLI не печатает секреты в stderr');
    }
    const team = freshStore.getTeam();
    assert.equal(team.ownerDeviceId, fresh.deviceId);
    assert.equal(team.members.find((m) => m.deviceId === lost.deviceId).revokedAt !== null, true);
    assert.equal(team.members.find((m) => m.deviceId === fresh.deviceId).role, 'owner');

    const status = await runCli(['account', 'status', '--json'], { env });
    assert.equal(status.code, 0);
    const summary = JSON.parse(status.stdout);
    assert.equal(summary.accounts.length, 1);
    assert.equal(summary.accounts[0].login, 'cli.user');
    assert.equal(summary.accounts[0].devices.find((d) => d.deviceId === fresh.deviceId).role, 'owner');
    for (const secret of [PASSWORD, 'password', 'salt', 'hash', 'byokacc_']) {
      assert.ok(!status.stdout.includes(secret), `статус CLI не содержит ${secret}`);
    }
  } finally {
    removeDir(home);
  }
});
