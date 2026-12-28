import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NativeBridge } from '../src/bridge.mjs';
import { MemoryCredentials } from '../src/credentials.mjs';
import { SettingsStore, defaultSettings } from '../src/settings-store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const windowsDir = path.resolve(here, '..');
const root = path.resolve(windowsDir, '..');

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function initHome(home, password) {
  const configMod = await import(pathToFileURL(path.join(root, 'src', 'config.mjs')).href);
  const vaultMod = await import(pathToFileURL(path.join(root, 'src', 'vault.mjs')).href);
  const authMod = await import(pathToFileURL(path.join(root, 'src', 'auth.mjs')).href);
  fs.mkdirSync(home, { recursive: true });
  const hubKey = authMod.generateHubKey();
  const config = {
    version: '0.22.0',
    createdAt: new Date().toISOString(),
    ...authMod.createHubKeyRecord(hubKey),
    modelDisplayMode: 'plain',
    providers: {},
  };
  configMod.saveConfig(home, config);
  vaultMod.writeVaultFile(configMod.vaultPath(home), vaultMod.emptyVaultData(), password);
  return hubKey;
}

test('windows bridge: запуск встроенного Node-сервера, API, модуль устройств и ключи вне команды', { timeout: 90_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-home-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-user-'));
  const password = 'test-pass-12345';
  const hubKey = await initHome(home, password);
  const port = await freePort();
  const settingsStore = new SettingsStore(path.join(userData, 'settings.json'), {
    ...defaultSettings(),
    port,
    lan: false,
    mode: 'local',
  });
  const credentials = new MemoryCredentials(null);
  const opened = [];
  const bridge = new NativeBridge({
    nodeExe: process.execPath,
    appDir: root,
    scriptPath: path.join(root, 'bin', 'byokdock.mjs'),
    publicDir: path.join(root, 'public'),
    settingsStore,
    credentials,
    baseEnv: { ...process.env, BYOKDOCK_HOME: home },
    openExternal: async (url) => { opened.push(url); },
  });
  try {
    // Неверный пароль → needsPassword без падения.
    const wrong = await bridge.handle({ command: 'password.submit', kind: 'local', password: 'wrong-password' });
    assert.equal(wrong.ok, true);
    assert.equal(wrong.server.state, 'needsPassword');
    assert.match(wrong.server.message, /Неверный пароль/);

    // Верный пароль → сервер работает, пароль сохранён в (тестовом) хранилище.
    const started = await bridge.handle({ command: 'password.submit', kind: 'local', password });
    assert.equal(started.server.state, 'running', JSON.stringify(started));
    assert.equal(started.app.version, '0.22.0');
    assert.equal(started.app.build, '26');
    assert.equal(started.server.activePort, port);
    assert.equal(credentials.read(), password);

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.deepEqual(health, { ok: true, version: '0.22.0' });

    const settings = await bridge.handle({ command: 'settings.get' });
    assert.equal(settings.ok, true);
    assert.equal(settings.settings.version, '0.22.0');
    assert.equal(settings.settings.bundleVersion, '26');
    assert.equal(settings.settings.mode, 'local');
    assert.equal(settings.settings.keychainSaved, true);

    const summary = await bridge.handle({
      command: 'api.request', path: '/api/summary', method: 'GET', token: hubKey, body: null,
    });
    assert.equal(summary.ok, true);
    assert.equal(summary.status, 200);
    assert.match(summary.body, /"version":"0.22.0"/);
    const denied = await bridge.handle({ command: 'api.request', path: '/api/../secret', method: 'GET' });
    assert.equal(denied.ok, false);

    const zoomIn = await bridge.handle({ command: 'zoom.set', action: 'in' });
    assert.deepEqual(zoomIn, { ok: true, zoom: 1.1, percent: 110 });
    const zoomOut = await bridge.handle({ command: 'zoom.set', action: 'out' });
    assert.equal(zoomOut.zoom, 1);
    const zoomReset = await bridge.handle({ command: 'zoom.set', action: 'reset' });
    assert.equal(zoomReset.zoom, 1);
    const zoomBad = await bridge.handle({ command: 'zoom.set', action: 'huge' });
    assert.equal(zoomBad.ok, false);

    const status = await bridge.handle({ command: 'status' });
    assert.equal(status.isApp, true);
    assert.equal(status.mode, 'local');
    assert.equal(status.server.state, 'running');
    assert.equal(status.remote.state, 'disconnected');

    // Модуль устройств через тот же Node-runtime, что на macOS.
    const deviceStatus = await bridge.handle({ command: 'device.status' });
    assert.equal(deviceStatus.ok, true, JSON.stringify(deviceStatus));
    assert.match(deviceStatus.device.deviceId, /^dev_[0-9a-f]{16}$/);
    const created = await bridge.handle({ command: 'team.create', label: 'команда', name: 'Windows Команда' });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.team.name, 'Windows Команда');
    const outside = await bridge.handle({ command: 'keys.outside.create', label: 'Личный Windows' });
    assert.equal(outside.ok, true, JSON.stringify(outside));
    assert.equal(outside.key.type, 'personal-outside');
    assert.match(outside.secretKey, /^byokdock_/);
    const outsideList = await bridge.handle({ command: 'keys.outside.list' });
    assert.equal(outsideList.ok, true, JSON.stringify(outsideList));
    assert.ok(outsideList.keys.some((key) => key.id === outside.key.id));
    assert.equal(JSON.stringify(outsideList).includes(outside.secretKey), false);
    const keysList = await bridge.handle({ command: 'keys.list' });
    assert.equal(keysList.ok, true, JSON.stringify(keysList));
    assert.ok(keysList.personal.some((key) => key.id === outside.key.id));
    assert.equal(JSON.stringify(keysList).includes(outside.secretKey), false);
    const revokedOutside = await bridge.handle({ command: 'keys.outside.revoke', keyId: outside.key.id });
    assert.equal(revokedOutside.ok, true, JSON.stringify(revokedOutside));
    assert.equal(revokedOutside.key.revoked, true);
    const createdPersonal = await bridge.handle({ command: 'keys.create', type: 'personal', label: 'Личный командный' });
    assert.equal(createdPersonal.ok, true, JSON.stringify(createdPersonal));
    const revokedPersonal = await bridge.handle({ command: 'keys.personal.revoke', keyId: createdPersonal.key.id });
    assert.equal(revokedPersonal.ok, true, JSON.stringify(revokedPersonal));
    assert.equal(revokedPersonal.key.revoked, true);
    const badRevoke = await bridge.handle({ command: 'keys.outside.revoke', keyId: 'bad' });
    assert.equal(badRevoke.ok, false);
    const extraSecret = await bridge.handle({
      command: 'keys.personal.revoke',
      keyId: createdPersonal.key.id,
      value: 'byokdock_secret_0123456789abcdef',
    });
    assert.equal(extraSecret.ok, false);
    const group = await bridge.handle({ command: 'team.group.create', name: 'Группа', devices: [deviceStatus.device.deviceId] });
    assert.equal(group.ok, true, JSON.stringify(group));
    assert.match(group.group.id, /^grp_/);
    const unknown = await bridge.handle({ command: 'shell.exec', cmd: 'dir' });
    assert.equal(unknown.ok, false);

    const integrations = await bridge.handle({ command: 'integrations.list' });
    assert.equal(integrations.ok, true);
    assert.equal(integrations.integrations.length, 11);
    assert.equal(integrations.integrations[0].state, 'fallback');
    const preview = await bridge.handle({ command: 'integrations.preview', id: 'opencode', alias: 'mock', model: 'mock/alpha', apiKey: 'byokdock_test_0123456789abcdef' });
    assert.equal(preview.fallback, true);
    assert.equal(preview.supported, false);

    const browser = await bridge.handle({ command: 'open.browser' });
    assert.equal(browser.ok, true);
    assert.equal(opened[0], `http://127.0.0.1:${port}/`);

    const logs = await bridge.handle({ command: 'log.get', kind: 'local' });
    assert.equal(logs.ok, true);

    const stopped = await bridge.handle({ command: 'server.stop' });
    assert.equal(stopped.server.state, 'stopped');
  } finally {
    await bridge.shutdown();
    await new Promise((r) => setTimeout(r, 250));
    for (const dir of [home, userData]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows может держать файл пару секунд */ }
    }
  }
});
