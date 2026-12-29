import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BridgeError,
  DEVICE_ALLOWED_COMMANDS,
  MAX_BODY_BYTES,
  VALID_PERMISSIONS,
  deviceTimeout,
  normalizedMethod,
  parseDevicePayload,
  parseIntegrationRequest,
  parseSettingsPatch,
  validateApiPath,
} from '../src/bridge-policy.mjs';
import { APP_BUILD, APP_VERSION, SettingsStore, dataDirectory, defaultSettings, profileTarget } from '../src/settings-store.mjs';
import { MemoryCredentials, SafeStorageCredentials } from '../src/credentials.mjs';

test('windows: версия и настройки 0.23.2', () => {
  assert.equal(APP_VERSION, '0.23.2');
  assert.equal(APP_BUILD, '29');
  const def = defaultSettings();
  assert.equal(def.port, 8787);
  assert.equal(def.mode, 'local');
  assert.equal(def.zoom, 1);
  assert.equal(def.remoteProfile.port, 22);
  assert.equal(profileTarget(def.remoteProfile), 'alias не задан');
  assert.equal(profileTarget({ mode: 'manual', host: '10.0.0.2', user: 'u', port: 2222 }), 'u@10.0.0.2:2222');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-settings-'));
  try {
    const file = path.join(home, 'user', 'settings.json');
    const store = new SettingsStore(file, null);
    store.patch({ port: 9000, lan: true, theme: 'dark' });
    const reopened = new SettingsStore(file, null);
    assert.equal(reopened.get().port, 9000);
    assert.equal(reopened.get().lan, true);
    assert.equal(reopened.get().theme, 'dark');
    assert.equal(dataDirectory({ BYOKDOCK_HOME: home }), path.resolve(home));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('windows: правила моста — пути API, методы, настройки, команды устройств', () => {
  assert.equal(validateApiPath('/health'), null);
  assert.equal(validateApiPath('/api/summary?x=1'), null);
  assert.match(validateApiPath('http://evil'), /начинаться/);
  assert.match(validateApiPath('/api/../secret'), /Недопустим/);
  assert.match(validateApiPath('/v1/models'), /только/);
  assert.equal(normalizedMethod(undefined), 'GET');
  assert.equal(normalizedMethod('post'), 'POST');
  assert.throws(() => normalizedMethod('PUT'), BridgeError);

  const patch = parseSettingsPatch({ port: 8788, lan: true, theme: 'light', accent: 'blue' });
  assert.deepEqual(patch, { port: 8788, lan: true, theme: 'light', accent: 'blue' });
  assert.throws(() => parseSettingsPatch({ port: 0 }), BridgeError);
  assert.throws(() => parseSettingsPatch({ theme: 'neon' }), BridgeError);
  assert.throws(() => parseSettingsPatch({ remoteProfile: { mode: 'bad' } }), BridgeError);

  assert.equal(DEVICE_ALLOWED_COMMANDS.length, 40);
  assert.equal(VALID_PERMISSIONS.length, 9);
  assert.ok(DEVICE_ALLOWED_COMMANDS.includes('keys.outside.create'));
  assert.ok(DEVICE_ALLOWED_COMMANDS.includes('team.group.create'));
  assert.equal(deviceTimeout('device.pair'), 180_000);
  assert.equal(deviceTimeout('sync.now'), 120_000);
  assert.equal(deviceTimeout('device.status'), 25_000);

  const parsed = parseDevicePayload({ command: 'team.group.create', name: 'Группа', devices: ['dev_0123456789abcdef'], accounts: ['acc_0123456789abcdef'] });
  assert.equal(parsed.params.name, 'Группа');
  assert.deepEqual(parsed.params.devices, ['dev_0123456789abcdef']);
  assert.throws(() => parseDevicePayload({ command: 'shell.exec', cmd: 'rm -rf /' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'device.pair', host: '1.2.3.4', port: 8788, code: '123' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.outside.set', value: 'bad' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'team.permission.set', deviceId: 'x', permission: 'root', enabled: true }), BridgeError);

  const req = parseIntegrationRequest({ id: 'opencode', alias: 'mock', model: 'mock/alpha', apiKey: 'byokdock_test_key_0123456789abcdef', port: 8787 });
  assert.equal(req.id, 'opencode');
  assert.throws(() => parseIntegrationRequest({ id: 'hermes', alias: 'm', model: 'm', apiKey: 'k' }), BridgeError);
  assert.equal(MAX_BODY_BYTES, 2_000_000);
});

test('windows: команды ключей v0.22 в политике моста — списки только для чтения, отзыв по keyId', () => {
  for (const command of ['keys.list', 'keys.outside.list', 'keys.outside.revoke', 'keys.personal.revoke']) {
    assert.ok(DEVICE_ALLOWED_COMMANDS.includes(command), `в allowlist: ${command}`);
  }

  assert.deepEqual(parseDevicePayload({ command: 'keys.list' }), { command: 'keys.list', params: {} });
  assert.deepEqual(parseDevicePayload({ command: 'keys.list', teamId: 'team_0123456789abcdef' }).params, {
    teamId: 'team_0123456789abcdef',
  });
  assert.throws(() => parseDevicePayload({ command: 'keys.list', teamId: 'bad' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.list', value: 'byokdock_my_own_key_0123456789abcdef' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.list', secretKey: 'secret' }), BridgeError);

  assert.deepEqual(parseDevicePayload({ command: 'keys.outside.list' }), { command: 'keys.outside.list', params: {} });
  assert.deepEqual(parseDevicePayload({ command: 'keys.outside.list', includeRevoked: true }).params, { includeRevoked: true });
  assert.throws(() => parseDevicePayload({ command: 'keys.outside.list', includeRevoked: 'yes' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.outside.list', value: 'byokdock_my_own_key_0123456789abcdef' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.outside.list', apiKey: 'secret' }), BridgeError);

  const outside = parseDevicePayload({ command: 'keys.outside.revoke', keyId: 'key_0123456789abcdef' });
  assert.equal(outside.params.keyId, 'key_0123456789abcdef');
  assert.equal(
    parseDevicePayload({ command: 'keys.outside.revoke', keyId: 'key_0123456789abcdef', reason: 'compromised' }).params.reason,
    'compromised',
  );
  assert.throws(() => parseDevicePayload({ command: 'keys.outside.revoke' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.outside.revoke', keyId: 42 }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.outside.revoke', keyId: 'bad' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.outside.revoke', keyId: 'key_0123456789abcdef', value: 'byokdock_secret_0123456789abcdef' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.outside.revoke', keyId: 'key_0123456789abcdef', secretKey: 'secret' }), BridgeError);

  const personal = parseDevicePayload({
    command: 'keys.personal.revoke',
    keyId: 'key_0123456789abcdef',
    teamId: 'team_0123456789abcdef',
  });
  assert.equal(personal.params.keyId, 'key_0123456789abcdef');
  assert.equal(personal.params.teamId, 'team_0123456789abcdef');
  assert.throws(() => parseDevicePayload({ command: 'keys.personal.revoke' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.personal.revoke', keyId: 'bad' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.personal.revoke', keyId: 'key_0123456789abcdef', teamId: 'bad' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.personal.revoke', keyId: 'key_0123456789abcdef', value: 'byokdock_secret_0123456789abcdef' }), BridgeError);
  assert.throws(() => parseDevicePayload({ command: 'keys.personal.revoke', keyId: 'key_0123456789abcdef', apiKey: 'secret' }), BridgeError);

  assert.equal(parseDevicePayload({ command: 'keys.create', type: 'personal' }).params.type, 'personal');
  assert.equal(parseDevicePayload({ command: 'keys.create', type: 'team' }).params.type, 'team');
  assert.throws(() => parseDevicePayload({ command: 'keys.create', type: 'root' }), BridgeError);
});

test('windows: хранилище пароля — safeStorage-обёртка и память', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-cred-'));
  try {
    const fakeSafe = {
      available: true,
      isEncryptionAvailable() { return this.available; },
      encryptString(s) { return Buffer.from([...Buffer.from(s, 'utf8')].map((b) => b ^ 0x5a)); },
      decryptString(buf) { return Buffer.from([...buf].map((b) => b ^ 0x5a)).toString('utf8'); },
    };
    const file = path.join(home, 'vault-password.bin');
    const creds = new SafeStorageCredentials({ safeStorage: fakeSafe, filePath: file });
    assert.equal(creds.has(), false);
    assert.equal(creds.save('secret-pass'), true);
    assert.equal(creds.has(), true);
    const raw = fs.readFileSync(file);
    assert.equal(raw.includes(Buffer.from('secret-pass')), false, 'пароль не лежит открытым текстом');
    const reopened = new SafeStorageCredentials({ safeStorage: fakeSafe, filePath: file });
    assert.equal(reopened.read(), 'secret-pass');
    assert.equal(reopened.clear(), true);
    assert.equal(reopened.has(), false);
    fakeSafe.available = false;
    assert.equal(reopened.save('x'), false);
    const mem = new MemoryCredentials('abc');
    assert.equal(mem.read(), 'abc');
    mem.clear();
    assert.equal(mem.has(), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
