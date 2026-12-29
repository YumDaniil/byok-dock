import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MemoryCredentials,
  MemoryMasterKeyStore,
  SafeStorageCredentials,
  SafeStorageMasterKeyStore,
} from '../src/credentials.mjs';
import {
  ServerController,
  buildServeLaunch,
  looksLikeMigrationError,
  serveArguments,
} from '../src/server-controller.mjs';
import { NativeBridge } from '../src/bridge.mjs';
import { SettingsStore, defaultSettings } from '../src/settings-store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const windowsDir = path.resolve(here, '..');
const root = path.resolve(windowsDir, '..');

function fakeSafeStorage() {
  return {
    available: true,
    isEncryptionAvailable() { return this.available; },
    encryptString(s) { return Buffer.from([...Buffer.from(s, 'utf8')].map((b) => b ^ 0x5a)); },
    decryptString(buf) { return Buffer.from([...buf].map((b) => b ^ 0x5a)).toString('utf8'); },
  };
}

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

async function loadRootMod(name) {
  return await import(pathToFileURL(path.join(root, 'src', name)).href);
}

async function initHome(home, { password = null, masterKey = null } = {}) {
  const configMod = await loadRootMod('config.mjs');
  const vaultMod = await loadRootMod('vault.mjs');
  const vaultAutoMod = await loadRootMod('vault-auto.mjs');
  const authMod = await loadRootMod('auth.mjs');
  fs.mkdirSync(home, { recursive: true });
  const hubKey = authMod.generateHubKey();
  configMod.saveConfig(home, {
    version: '0.23.0',
    createdAt: new Date().toISOString(),
    ...authMod.createHubKeyRecord(hubKey),
    modelDisplayMode: 'plain',
    providers: {},
  });
  if (password) {
    vaultMod.writeVaultFile(configMod.vaultPath(home), vaultMod.emptyVaultData(), password);
  } else {
    const adapter = { get: () => masterKey, set: () => { throw new Error('read only'); } };
    vaultAutoMod.openAutoVault({ home, adapter, legacyPassword: null });
  }
  return hubKey;
}

function backupFiles(home) {
  return fs.readdirSync(home).filter((name) => name.startsWith('vault.enc.pre-v2-')).sort();
}

test('windows: мастер-ключ v2 хранится только зашифрованным через safeStorage (мок DPAPI)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-mkey-'));
  try {
    const fakeSafe = fakeSafeStorage();
    const file = path.join(home, 'vault-master-key.bin');
    const store = new SafeStorageMasterKeyStore({ safeStorage: fakeSafe, filePath: file });
    assert.equal(store.has(), false);
    const key = store.ensureKey();
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(key, 'base64url').length, 32);
    assert.equal(store.has(), true);
    const raw = fs.readFileSync(file);
    assert.equal(raw.includes(Buffer.from(key, 'utf8')), false, 'мастер-ключ не лежит открытым текстом');
    assert.equal(store.read(), key);
    assert.equal(store.ensureKey(), key, 'повторный вызов возвращает тот же ключ');

    const reopened = new SafeStorageMasterKeyStore({ safeStorage: fakeSafe, filePath: file });
    assert.equal(reopened.ensureKey(), key);

    // Повреждённый файл не перезаписывается молча новым ключом.
    fs.writeFileSync(file, Buffer.from('corrupted'));
    assert.throws(
      () => reopened.ensureKey(),
      (err) => /расшифровать|повреждён/i.test(err.message),
    );

    assert.equal(reopened.clear(), true);
    assert.equal(reopened.has(), false);
    fakeSafe.available = false;
    assert.throws(() => reopened.ensureKey(), /DPAPI|safeStorage/);

    const mem = new MemoryMasterKeyStore();
    const memKey = mem.ensureKey();
    assert.match(memKey, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(mem.ensureKey(), memKey);
    assert.equal(mem.has(), true);
    mem.clear();
    assert.equal(mem.has(), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('windows: аргументы запуска — мастер-ключ и пароль только в stdin, не в argv', () => {
  assert.deepEqual(serveArguments(8787, false), ['serve', '--password-stdin', '--port', '8787']);
  assert.deepEqual(serveArguments(9000, true), ['serve', '--password-stdin', '--port', '9000', '--lan']);

  const auto = serveArguments(8787, false, { vaultAuto: true, masterKeyStdin: true, passwordStdin: false });
  assert.ok(auto.includes('--vault-auto'));
  assert.ok(auto.includes('--vault-master-key-stdin'));
  assert.equal(auto.includes('--password-stdin'), false);

  const masterKey = 'A'.repeat(43);
  const legacyPassword = 'legacy-pass-12345';
  const plan = buildServeLaunch({ port: 8787, lan: true, masterKey });
  assert.deepEqual(plan.stdinLines, [masterKey]);
  assert.ok(plan.args.includes('--vault-master-key-stdin'));
  assert.equal(plan.args.includes('--password-stdin'), false);
  assert.equal(JSON.stringify(plan.args).includes(masterKey), false);

  const migrate = buildServeLaunch({ port: 8787, masterKey, legacyPassword });
  assert.deepEqual(migrate.stdinLines, [masterKey, legacyPassword]);
  assert.ok(migrate.args.includes('--password-stdin'));
  assert.equal(JSON.stringify(migrate.args).includes(masterKey), false);
  assert.equal(JSON.stringify(migrate.args).includes(legacyPassword), false);

  const passwordPlan = buildServeLaunch({ port: 8787, password: legacyPassword });
  assert.deepEqual(passwordPlan.args, ['serve', '--password-stdin', '--port', '8787']);
  assert.deepEqual(passwordPlan.stdinLines, [legacyPassword]);

  assert.equal(looksLikeMigrationError('Ошибка: Хранилище создано в старом формате (v1): для однократной миграции нужен пароль хранилища'), true);
  assert.equal(looksLikeMigrationError('MIGRATION_PASSWORD_REQUIRED'), true);
  assert.equal(looksLikeMigrationError('другое'), false);

  assert.throws(() => buildServeLaunch({ port: 1, masterKey: 'bad\nkey' }), /недопустимые/);
  assert.throws(() => buildServeLaunch({ port: 1, masterKey, legacyPassword: 'bad\npass' }), /недопустимые/);
});

function fakeChild(captured) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stdout.destroy = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.stderr.destroy = () => {};
  child.stdin = {
    write(chunk) { captured.stdinWrites.push(String(chunk)); },
    end() { captured.stdinEnded = true; },
  };
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

test('windows: ServerController передаёт мастер-ключ через stdin, не в argv/env', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-ctrl-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-ctrl-user-'));
  try {
    const vaultAutoMod = await loadRootMod('vault-auto.mjs');
    const masterKey = vaultAutoMod.generateVaultMasterKey();
    await initHome(home, { masterKey });
    const settingsStore = new SettingsStore(path.join(userData, 'settings.json'), {
      ...defaultSettings(),
      port: 18777,
      lan: false,
      mode: 'local',
    });
    const captured = { args: null, env: null, stdinWrites: [], stdinEnded: false };
    const credentials = new MemoryCredentials(null);
    const controller = new ServerController({
      nodeExe: process.execPath,
      appDir: root,
      scriptPath: path.join(root, 'bin', 'byokdock.mjs'),
      settingsStore,
      credentials,
      masterKeyStore: new MemoryMasterKeyStore(masterKey),
      baseEnv: { ...process.env, BYOKDOCK_HOME: home },
      spawnImpl: (exe, args, options) => {
        captured.args = args;
        captured.env = options.env;
        return fakeChild(captured);
      },
      fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true }) }),
      sleep: async () => {},
    });

    await controller.start(null, { save: false });
    assert.equal(controller.state, 'running', controller.message || '');
    assert.ok(captured.args.includes('--vault-auto'));
    assert.ok(captured.args.includes('--vault-master-key-stdin'));
    assert.equal(captured.args.includes('--password-stdin'), false);
    assert.equal(JSON.stringify(captured.args).includes(masterKey), false, 'ключ не должен быть в argv');
    assert.equal(JSON.stringify(captured.env).includes(masterKey), false, 'ключ не должен быть в env');
    assert.deepEqual(captured.stdinWrites, [`${masterKey}\n`]);
    assert.equal(captured.stdinEnded, true);
    assert.ok(!controller.logsTail().includes(masterKey));
    assert.equal(controller.deviceSyncPassword(), null, 'в auto-режиме пароль vault не держится в памяти');
    assert.equal(controller.snapshot().vaultAuto, true);
    assert.equal(controller.snapshot().masterKeySaved, true);
  } finally {
    for (const dir of [home, userData]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('windows: legacy v1 с сохранённым паролем передаёт ключ+пароль в stdin, затем пароль удаляется', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-legacy-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-legacy-user-'));
  try {
    const vaultAutoMod = await loadRootMod('vault-auto.mjs');
    const masterKey = vaultAutoMod.generateVaultMasterKey();
    const password = 'legacy-pass-2026';
    await initHome(home, { password });
    const settingsStore = new SettingsStore(path.join(userData, 'settings.json'), {
      ...defaultSettings(),
      port: 18778,
      lan: false,
      mode: 'local',
    });
    const captured = { args: null, env: null, stdinWrites: [], stdinEnded: false };
    const credentials = new MemoryCredentials(password);
    const controller = new ServerController({
      nodeExe: process.execPath,
      appDir: root,
      scriptPath: path.join(root, 'bin', 'byokdock.mjs'),
      settingsStore,
      credentials,
      masterKeyStore: new MemoryMasterKeyStore(masterKey),
      baseEnv: { ...process.env, BYOKDOCK_HOME: home },
      spawnImpl: (exe, args, options) => {
        captured.args = args;
        captured.env = options.env;
        return fakeChild(captured);
      },
      fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true }) }),
      sleep: async () => {},
    });

    await controller.startOnLaunch();
    assert.equal(controller.state, 'running', controller.message || '');
    assert.ok(captured.args.includes('--vault-auto'));
    assert.ok(captured.args.includes('--vault-master-key-stdin'));
    assert.ok(captured.args.includes('--password-stdin'));
    assert.equal(JSON.stringify(captured.args).includes(masterKey), false);
    assert.equal(JSON.stringify(captured.args).includes(password), false);
    assert.deepEqual(captured.stdinWrites, [`${masterKey}\n${password}\n`]);
    assert.equal(captured.stdinEnded, true);
    assert.equal(credentials.has(), false, 'старый пароль удалён после успешной миграции');
    assert.equal(controller.deviceSyncPassword(), null);
    assert.ok(!controller.logsTail().includes(masterKey));
    assert.ok(!controller.logsTail().includes(password));
  } finally {
    for (const dir of [home, userData]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('windows first-run без пароля: мастер-ключ v2, сервер запускается без экрана пароля', { timeout: 90_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-auto-home-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-auto-user-'));
  const port = await freePort();
  const settingsStore = new SettingsStore(path.join(userData, 'settings.json'), {
    ...defaultSettings(),
    port,
    lan: false,
    mode: 'local',
  });
  const credentials = new MemoryCredentials(null);
  const masterKeyStore = new MemoryMasterKeyStore(null);
  const bridge = new NativeBridge({
    nodeExe: process.execPath,
    appDir: root,
    scriptPath: path.join(root, 'bin', 'byokdock.mjs'),
    publicDir: path.join(root, 'public'),
    settingsStore,
    credentials,
    masterKeyStore,
    baseEnv: { ...process.env, BYOKDOCK_HOME: home },
    openExternal: async () => {},
  });
  try {
    assert.equal(bridge.needsSetup(), true);
    const created = await bridge.handle({ command: 'setup.create' });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.match(created.hubKey, /^byokdock_[A-Za-z0-9_-]{24,}$/);
    assert.equal(created.passwordSaved, false);
    assert.equal(created.masterKeySaved, true);
    assert.equal(created.status.server.state, 'running', JSON.stringify(created.status.server));
    assert.equal(created.status.server.activePort, port);
    assert.equal(credentials.has(), false, 'пароль не создаётся и не сохраняется');
    assert.equal(masterKeyStore.has(), true);
    const masterKey = masterKeyStore.read();
    assert.match(masterKey, /^[A-Za-z0-9_-]{43}$/);
    const vaultRaw = fs.readFileSync(path.join(home, 'vault.enc'), 'utf8');
    assert.equal(JSON.parse(vaultRaw).version, 2);
    assert.equal(vaultRaw.includes(masterKey), false);
    const vaultAutoMod = await loadRootMod('vault-auto.mjs');
    assert.deepEqual(vaultAutoMod.readAutoVaultFile(path.join(home, 'vault.enc'), masterKey), { version: 1, keys: {} });
    assert.equal(fs.existsSync(path.join(userData, 'vault-password.bin')), false);

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.deepEqual(health, { ok: true, version: '0.23.0' });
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

test('windows: legacy v1 без сохранённого пароля — однократный ввод, затем v2 без пароля', { timeout: 90_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-legacy-once-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-legacy-once-user-'));
  const port = await freePort();
  const password = 'windows-once-pass-2026';
  const hubKey = await initHome(home, { password });
  const v1Before = fs.readFileSync(path.join(home, 'vault.enc'));
  const settingsStore = new SettingsStore(path.join(userData, 'settings.json'), {
    ...defaultSettings(),
    port,
    lan: false,
    mode: 'local',
  });
  const credentials = new MemoryCredentials(null);
  const masterKeyStore = new MemoryMasterKeyStore(null);
  const bridge = new NativeBridge({
    nodeExe: process.execPath,
    appDir: root,
    scriptPath: path.join(root, 'bin', 'byokdock.mjs'),
    publicDir: path.join(root, 'public'),
    settingsStore,
    credentials,
    masterKeyStore,
    baseEnv: { ...process.env, BYOKDOCK_HOME: home },
    openExternal: async () => {},
  });
  try {
    const first = await bridge.startOnLaunch();
    assert.equal(first.server.state, 'needsPassword');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'vault.enc'), 'utf8')).version, 1);
    assert.equal(masterKeyStore.has(), true, 'мастер-ключ уже подготовлен для миграции');

    const submitted = await bridge.handle({ command: 'password.submit', kind: 'local', password });
    assert.equal(submitted.server.state, 'running', JSON.stringify(submitted.server));
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'vault.enc'), 'utf8')).version, 2);
    assert.equal(credentials.has(), false, 'введённый пароль не сохраняется после миграции');
    assert.equal(backupFiles(home).length, 1);
    assert.ok(fs.readFileSync(path.join(home, backupFiles(home)[0])).equals(v1Before));
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.ok, true);
    const vaultAutoMod = await loadRootMod('vault-auto.mjs');
    assert.deepEqual(
      vaultAutoMod.readAutoVaultFile(path.join(home, 'vault.enc'), masterKeyStore.read()),
      { version: 1, keys: {} },
    );
    assert.ok(!bridge.server.logsTail().includes(password));
    assert.ok(!bridge.server.logsTail().includes(masterKeyStore.read()));
    assert.ok(!bridge.server.logsTail().includes(hubKey));
  } finally {
    await bridge.shutdown();
    await new Promise((r) => setTimeout(r, 250));
    for (const dir of [home, userData]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
});

test('windows: legacy v1 с сохранённым паролем мигрирует в v2 через реальный Node и больше не просит пароль', { timeout: 90_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-migrate-home-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-win-migrate-user-'));
  const port = await freePort();
  const password = 'windows-legacy-pass-2026';
  const hubKey = await initHome(home, { password });
  const v1Before = fs.readFileSync(path.join(home, 'vault.enc'));
  const settingsStore = new SettingsStore(path.join(userData, 'settings.json'), {
    ...defaultSettings(),
    port,
    lan: false,
    mode: 'local',
  });
  const credentials = new MemoryCredentials(password);
  const masterKeyStore = new MemoryMasterKeyStore(null);
  const makeBridge = () => new NativeBridge({
    nodeExe: process.execPath,
    appDir: root,
    scriptPath: path.join(root, 'bin', 'byokdock.mjs'),
    publicDir: path.join(root, 'public'),
    settingsStore,
    credentials,
    masterKeyStore,
    baseEnv: { ...process.env, BYOKDOCK_HOME: home },
    openExternal: async () => {},
  });
  const bridge = makeBridge();
  try {
    const started = await bridge.startOnLaunch();
    assert.equal(started.server.state, 'running', JSON.stringify(started.server));
    assert.equal(started.server.activePort, port);
    assert.equal(credentials.has(), false, 'старый пароль удалён из safeStorage после миграции');
    assert.equal(masterKeyStore.has(), true);
    const masterKey = masterKeyStore.read();
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'vault.enc'), 'utf8')).version, 2);
    const backups = backupFiles(home);
    assert.equal(backups.length, 1);
    assert.ok(fs.readFileSync(path.join(home, backups[0])).equals(v1Before));
    const vaultAutoMod = await loadRootMod('vault-auto.mjs');
    assert.deepEqual(vaultAutoMod.readAutoVaultFile(path.join(home, 'vault.enc'), masterKey), { version: 1, keys: {} });
    assert.equal(JSON.stringify(vaultAutoMod.readAutoVaultFile(path.join(home, 'vault.enc'), masterKey)).includes(masterKey), false);
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.ok, true);

    const stopped = await bridge.handle({ command: 'server.stop' });
    assert.equal(stopped.server.state, 'stopped');
    const restartedBridge = makeBridge();
    try {
      const restarted = await restartedBridge.handle({ command: 'server.start' });
      assert.equal(restarted.server.state, 'running', JSON.stringify(restarted.server));
      assert.equal(backupFiles(home).length, 1);
      assert.equal(credentials.has(), false);
      assert.ok(!restartedBridge.server.logsTail().includes(password));
      assert.ok(!restartedBridge.server.logsTail().includes(masterKey));
      assert.ok(!restartedBridge.server.logsTail().includes(hubKey));
    } finally {
      await restartedBridge.shutdown();
    }
  } finally {
    await bridge.shutdown();
    await new Promise((r) => setTimeout(r, 250));
    for (const dir of [home, userData]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
});
