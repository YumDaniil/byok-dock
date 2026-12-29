import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

test('windows first-run: создание хранилища с нуля, ключ хаба и повторный запуск', { timeout: 90_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-setup-home-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-setup-user-'));
  const port = await freePort();
  const settingsStore = new SettingsStore(path.join(userData, 'settings.json'), {
    ...defaultSettings(),
    port,
    lan: false,
    mode: 'local',
  });
  const credentials = new MemoryCredentials(null);
  const makeBridge = () => new NativeBridge({
    nodeExe: process.execPath,
    appDir: root,
    scriptPath: path.join(root, 'bin', 'byokdock.mjs'),
    publicDir: path.join(root, 'public'),
    settingsStore,
    credentials,
    baseEnv: { ...process.env, BYOKDOCK_HOME: home },
    openExternal: async () => {},
  });
  const bridge = makeBridge();
  try {
    assert.equal(bridge.needsSetup(), true, 'пустой каталог — нужен первый запуск');
    const state = await bridge.handle({ command: 'setup.status' });
    assert.equal(state.ok, true);
    assert.equal(state.needsSetup, true);
    assert.equal(state.configExists, false);
    assert.equal(state.vaultExists, false);
    assert.equal(state.dataDir, path.resolve(home));
    assert.equal(state.app.version, '0.23.2');

    const short = await bridge.handle({ command: 'setup.create', password: 'short', passwordConfirm: 'short' });
    assert.equal(short.ok, false);
    assert.match(short.error, /8 символов/);
    const mismatch = await bridge.handle({ command: 'setup.create', password: 'test-pass-0141', passwordConfirm: 'other-pass' });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.error, /не совпадают/);
    assert.equal(fs.existsSync(path.join(home, 'config.json')), false);

    const created = await bridge.handle({ command: 'setup.create', password: 'test-pass-0141', passwordConfirm: 'test-pass-0141' });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.match(created.hubKey, /^byokdock_[A-Za-z0-9_-]{24,}$/);
    assert.equal(created.dataDir, path.resolve(home));
    assert.equal(created.passwordSaved, true);
    assert.equal(created.status.server.state, 'running');
    assert.equal(created.status.server.activePort, port);
    assert.equal(fs.existsSync(path.join(home, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(home, 'vault.enc')), true);
    const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(config.version, '0.23.2');
    assert.equal(JSON.stringify(config).includes(created.hubKey), false, 'открытый ключ хаба не хранится в config.json');
    assert.equal(credentials.read(), 'test-pass-0141');
    assert.equal(bridge.needsSetup(), false);

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.deepEqual(health, { ok: true, version: '0.23.2' });
    const summary = await bridge.handle({
      command: 'api.request', path: '/api/summary', method: 'GET', token: created.hubKey, body: null,
    });
    assert.equal(summary.ok, true);
    assert.equal(summary.status, 200);
    assert.match(summary.body, /"version":"0.23.2"/);

    const again = await bridge.handle({ command: 'setup.create', password: 'test-pass-0141', passwordConfirm: 'test-pass-0141' });
    assert.equal(again.ok, false);
    assert.match(again.error, /уже существует/);

    // «Второй запуск»: файлы на месте, экран первого запуска не нужен.
    assert.equal(makeBridge().needsSetup(), false);

    const stopped = await bridge.handle({ command: 'server.stop' });
    assert.equal(stopped.server.state, 'stopped');
  } finally {
    await bridge.shutdown();
    await new Promise((r) => setTimeout(r, 250));
    for (const dir of [home, userData]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
});

test('windows first-run: частично существующие файлы не перезаписываются', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-partial-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-partial-user-'));
  fs.writeFileSync(path.join(home, 'config.json'), '{"broken":true}');
  const settingsStore = new SettingsStore(path.join(userData, 'settings.json'), { ...defaultSettings(), port: 18789 });
  const bridge = new NativeBridge({
    nodeExe: process.execPath,
    appDir: root,
    scriptPath: path.join(root, 'bin', 'byokdock.mjs'),
    publicDir: path.join(root, 'public'),
    settingsStore,
    credentials: new MemoryCredentials(null),
    baseEnv: { ...process.env, BYOKDOCK_HOME: home },
  });
  try {
    const state = await bridge.handle({ command: 'setup.status' });
    assert.equal(state.needsSetup, true);
    assert.equal(state.configExists, true);
    assert.equal(state.vaultExists, false);
    const res = await bridge.handle({ command: 'setup.create', password: 'test-pass-0141', passwordConfirm: 'test-pass-0141' });
    assert.equal(res.ok, false);
    assert.match(res.error, /уже существует/);
    assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), '{"broken":true}');
    assert.equal(fs.existsSync(path.join(home, 'vault.enc')), false);
  } finally {
    await bridge.shutdown();
    for (const dir of [home, userData]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
});

test('windows first-run: файлы экрана первого запуска на месте', () => {
  const dir = path.join(windowsDir, 'src', 'setup');
  const html = fs.readFileSync(path.join(dir, 'setup.html'), 'utf8');
  const js = fs.readFileSync(path.join(dir, 'setup.js'), 'utf8');
  const css = fs.readFileSync(path.join(dir, 'setup.css'), 'utf8');
  assert.match(html, /id="setupForm"/);
  assert.match(html, /id="setupPassword"/);
  assert.match(html, /id="setupPasswordConfirm"/);
  assert.match(html, /id="resultPanel"/);
  assert.match(html, /id="hubKeyValue"/);
  assert.match(html, /id="copyHubKey"/);
  assert.match(js, /setup\.status/);
  assert.match(js, /setup\.create/);
  assert.match(js, /byokdock_hub_key/);
  assert.match(js, /location\.href = 'index\.html'/);
  assert.ok(css.includes('.card'));
  assert.ok(css.length > 500);
});
