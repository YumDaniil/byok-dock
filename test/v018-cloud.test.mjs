import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startCloudServer } from '../sync-server/server.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'byokdock-cloud-test-'));
}

async function api(base, method, pathname, { token = null, body = undefined } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

function deviceKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' }).x;
  const sec = privateKey.export({ format: 'jwk' }).d;
  const raw = Buffer.from(pub, 'base64url');
  const deviceId = `dev_${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)}`;
  return { publicKey: pub, privateKey: sec, deviceId };
}

function sign(publicKey, privateKey, data) {
  const key = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey, d: privateKey }, format: 'jwk' });
  return crypto.sign(null, Buffer.from(String(data), 'utf8'), key).toString('base64url');
}

async function start() {
  const dir = tempDir();
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  return { server, base: `http://127.0.0.1:${port}`, dir };
}

test('cloud v0.18: ник и пароль — запрет почтоподобных ников и регистрация', async () => {
  const { server, base } = await start();
  try {
    const health = await api(base, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.service, 'byok-dock-sync');
    assert.equal(health.data.version, '0.22.0');

    for (const bad of ['test@example.com', 'a@b.c', 'mail@x', 'user@mail.ru', 'admin', 'byokdock', 'ab', 'a'.repeat(33), 'bad nick', '.nick', 'nick.', 'a..b']) {
      const res = await api(base, 'POST', '/v1/account/register', { body: { nick: bad, password: 'correct-horse-1' } });
      assert.equal(res.status, 400, `ник ${bad} должен быть отклонён`);
      assert.equal(res.data.ok, false);
    }
    const short = await api(base, 'POST', '/v1/account/register', { body: { nick: 'Good_Nick', password: '123' } });
    assert.equal(short.status, 400);

    const ok = await api(base, 'POST', '/v1/account/register', { body: { nick: 'Daniil_01', password: 'correct-horse-1' } });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.ok, true);
    assert.equal(ok.data.account.nick, 'Daniil_01');
    assert.match(ok.data.session.token, /^byokcloud_[0-9a-f]{64}$/);
    assert.equal(ok.data.recoveryCodes.length, 10);
    assert.equal(JSON.stringify(ok.data).includes('correct-horse-1'), false);
    assert.equal(JSON.stringify(ok.data).includes('password'), false);

    const dup = await api(base, 'POST', '/v1/account/register', { body: { nick: 'daniil_01', password: 'correct-horse-1' } });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.code, 'NICK_TAKEN');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cloud v0.18: вход, сессии, смена пароля и восстановление по коду', async () => {
  const { server, base } = await start();
  try {
    const reg = await api(base, 'POST', '/v1/account/register', { body: { nick: 'Nick_Test', password: 'password-one' } });
    const token = reg.data.session.token;
    const me = await api(base, 'GET', '/v1/account/me', { token });
    assert.equal(me.status, 200);
    assert.equal(me.data.account.nick, 'Nick_Test');
    assert.equal(JSON.stringify(me.data).includes('recovery'), false);

    const wrong = await api(base, 'POST', '/v1/account/login', { body: { nick: 'Nick_Test', password: 'wrong-password' } });
    assert.equal(wrong.status, 401);
    const login = await api(base, 'POST', '/v1/account/login', { body: { nick: 'nick_test', password: 'password-one' } });
    assert.equal(login.status, 200);
    const token2 = login.data.session.token;

    const sessions = await api(base, 'GET', '/v1/account/sessions', { token: token2 });
    assert.equal(sessions.data.sessions.length, 2);
    const first = sessions.data.sessions.find((s) => !s.current);
    const revoke = await api(base, 'DELETE', `/v1/account/sessions/${first.id}`, { token: token2 });
    assert.equal(revoke.status, 200);
    const badAuth = await api(base, 'GET', '/v1/account/me', { token: token });
    assert.equal(badAuth.status, 401);

    const changed = await api(base, 'POST', '/v1/account/password', { token: token2, body: { currentPassword: 'password-one', newPassword: 'password-two' } });
    assert.equal(changed.status, 200);
    const oldLogin = await api(base, 'POST', '/v1/account/login', { body: { nick: 'Nick_Test', password: 'password-one' } });
    assert.equal(oldLogin.status, 401);
    const newLogin = await api(base, 'POST', '/v1/account/login', { body: { nick: 'Nick_Test', password: 'password-two' } });
    assert.equal(newLogin.status, 200);

    const code = reg.data.recoveryCodes[0];
    const recovered = await api(base, 'POST', '/v1/account/recover', { body: { nick: 'Nick_Test', recoveryCode: code, newPassword: 'password-three' } });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.data.recoveryCodes.length, 10);
    const reused = await api(base, 'POST', '/v1/account/recover', { body: { nick: 'Nick_Test', recoveryCode: code, newPassword: 'password-four' } });
    assert.equal(reused.status, 400);
    const after = await api(base, 'POST', '/v1/account/login', { body: { nick: 'Nick_Test', password: 'password-three' } });
    assert.equal(after.status, 200);
    const oldSession = await api(base, 'GET', '/v1/account/me', { token: newLogin.data.session.token });
    assert.equal(oldSession.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cloud v0.18: привязка устройства по Ed25519 и отзыв', async () => {
  const { server, base } = await start();
  try {
    const reg = await api(base, 'POST', '/v1/account/register', { body: { nick: 'Device_Nick', password: 'password-one' } });
    const token = reg.data.session.token;
    const keys = deviceKeys();
    const ch = await api(base, 'POST', '/v1/devices/challenge', { token, body: { deviceId: keys.deviceId, publicKey: keys.publicKey } });
    assert.equal(ch.status, 200);
    const signature = sign(keys.publicKey, keys.privateKey, ch.data.payload);
    const bind = await api(base, 'POST', '/v1/devices/bind', {
      token,
      body: { challengeId: ch.data.challengeId, deviceId: keys.deviceId, publicKey: keys.publicKey, name: 'Макбук', platform: 'macOS', signature },
    });
    assert.equal(bind.status, 200);
    assert.equal(bind.data.device.deviceId, keys.deviceId);
    assert.equal(bind.data.device.name, 'Макбук');

    const reused = await api(base, 'POST', '/v1/devices/bind', {
      token,
      body: { challengeId: ch.data.challengeId, deviceId: keys.deviceId, publicKey: keys.publicKey, name: 'X', platform: 'macOS', signature },
    });
    assert.equal(reused.status, 400);

    const devices = await api(base, 'GET', '/v1/devices', { token });
    assert.equal(devices.data.devices.length, 1);
    const revoked = await api(base, 'DELETE', `/v1/devices/${keys.deviceId}`, { token });
    assert.equal(revoked.status, 200);
    const after = await api(base, 'GET', '/v1/devices', { token });
    assert.ok(after.data.devices[0].revokedAt);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cloud v0.18: синхронизация личного и командного пакетов, версии и доступ', async () => {
  const { server, base } = await start();
  try {
    const a = await api(base, 'POST', '/v1/account/register', { body: { nick: 'Alpha_One', password: 'password-one' } });
    const b = await api(base, 'POST', '/v1/account/register', { body: { nick: 'Beta_Two', password: 'password-two' } });
    const tokenA = a.data.session.token;
    const tokenB = b.data.session.token;

    const empty = await api(base, 'GET', '/v1/sync/account', { token: tokenA });
    assert.equal(empty.status, 200);
    assert.equal(empty.data.blob, null);

    const put1 = await api(base, 'PUT', '/v1/sync/account', { token: tokenA, body: { baseVersion: 0, iv: 'abcdabcdabcd', ciphertext: Buffer.from('secret-package').toString('base64') } });
    assert.equal(put1.status, 200);
    assert.equal(put1.data.version, 1);
    const get1 = await api(base, 'GET', '/v1/sync/account', { token: tokenA });
    assert.equal(get1.data.blob.version, 1);
    assert.equal(get1.data.blob.ciphertext, Buffer.from('secret-package').toString('base64'));

    const conflict = await api(base, 'PUT', '/v1/sync/account', { token: tokenA, body: { baseVersion: 0, iv: 'abcdabcdabcd', ciphertext: Buffer.from('x').toString('base64') } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, 'SYNC_VERSION_CONFLICT');
    const put2 = await api(base, 'PUT', '/v1/sync/account', { token: tokenA, body: { baseVersion: 1, iv: 'abcdabcdabcd', ciphertext: Buffer.from('second').toString('base64') } });
    assert.equal(put2.data.version, 2);

    const other = await api(base, 'GET', '/v1/sync/account', { token: tokenB });
    assert.equal(other.status, 200);
    assert.equal(other.data.blob, null);

    const team = await api(base, 'POST', '/v1/teams', { token: tokenA, body: { name: 'Семья' } });
    assert.equal(team.status, 201);
    const teamId = team.data.team.id;
    const forbidden = await api(base, 'GET', `/v1/sync/team/${teamId}`, { token: tokenB });
    assert.equal(forbidden.status, 403);

    const invite = await api(base, 'POST', `/v1/teams/${teamId}/invites`, { token: tokenA, body: {} });
    assert.equal(invite.status, 201);
    const joined = await api(base, 'POST', '/v1/teams/join', { token: tokenB, body: { code: invite.data.code } });
    assert.equal(joined.status, 200);
    const teamPut = await api(base, 'PUT', `/v1/sync/team/${teamId}`, { token: tokenA, body: { baseVersion: 0, iv: 'abcdabcdabcd', ciphertext: Buffer.from('team-secret').toString('base64') } });
    assert.equal(teamPut.status, 200);
    const teamGet = await api(base, 'GET', `/v1/sync/team/${teamId}`, { token: tokenB });
    assert.equal(teamGet.status, 200);
    assert.equal(teamGet.data.blob.version, 1);
    const badIv = await api(base, 'PUT', `/v1/sync/team/${teamId}`, { token: tokenB, body: { baseVersion: 1, iv: 'x', ciphertext: 'abc' } });
    assert.equal(badIv.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
