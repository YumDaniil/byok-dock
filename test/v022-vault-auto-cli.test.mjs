import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { configPath, saveConfig, vaultPath } from '../src/config.mjs';
import { VaultError, readVaultFile, writeVaultFile } from '../src/vault.mjs';
import {
  AUTO_VAULT_FORMAT_VERSION,
  KeychainAdapterError,
  generateVaultMasterKey,
  openAutoVault,
  readAutoVaultFile,
  saveAutoVault,
} from '../src/vault-auto.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { RuntimeError, createRuntime } from '../src/runtime.mjs';
import {
  createAutoVaultCodec,
  isVaultAutoEnvEnabled,
  main,
  openVaultForCli,
  parseInitArgs,
  parseServeArgs,
  resolveAutoVaultAdapter,
} from '../src/cli.mjs';
import { makeTempHome, removeDir, requestJson, sleep } from './helpers.mjs';

const PASSWORD = 'v022-cli-legacy-password-2026';
const SECRET = 'sk-v022-cli-secret-provider-key-0001';
const OTHER_SECRET = 'sk-v022-cli-secret-provider-key-0002';
const CLI_URL = new URL('../src/cli.mjs', import.meta.url).href;

/** In-memory адаптер ОС-хранилища для тестов. */
class MemoryKeychain {
  constructor(value = null) {
    this.value = value;
    this.getCalls = 0;
    this.setCalls = [];
  }

  get() {
    this.getCalls += 1;
    return this.value;
  }

  set(value) {
    this.setCalls.push(value);
    this.value = value;
  }
}

/** Файловый адаптер для CLI-subprocess-тестов (аналог ОС-хранилища в temp). */
function fileKeychain(keyFile) {
  return {
    get() {
      if (!fs.existsSync(keyFile)) return null;
      const value = fs.readFileSync(keyFile, 'utf8').trim();
      return value.length > 0 ? value : null;
    },
    set(value) {
      fs.writeFileSync(keyFile, value, { mode: 0o600 });
    },
  };
}

function baseConfig() {
  return {
    version: '0.22.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    keyHash: 'a'.repeat(64),
    keySalt: 'b'.repeat(32),
    keyKdf: { name: 'scrypt', N: 1024, r: 8, p: 1, keyLen: 32 },
    modelDisplayMode: 'plain',
    providers: {},
  };
}

function backupFiles(home) {
  return fs.readdirSync(home).filter((name) => name.startsWith('vault.enc.pre-v2-')).sort();
}

function writeLegacyVault(home, data = { version: 1, keys: { mock: SECRET } }, password = PASSWORD) {
  writeVaultFile(vaultPath(home), data, password);
  return fs.readFileSync(vaultPath(home));
}

function writeServeWrapper(home, keyFile) {
  const wrapper = path.join(home, 'serve-wrapper.mjs');
  const source = `import fs from 'node:fs';
import { main } from ${JSON.stringify(CLI_URL)};
const keyFile = ${JSON.stringify(keyFile)};
let stored = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : null;
if (stored === '') stored = null;
const adapter = {
  get: () => stored,
  set: (value) => {
    stored = value;
    fs.writeFileSync(keyFile, value, { mode: 0o600 });
  },
};
try {
  const code = await main(process.argv.slice(2), { vaultAdapter: adapter });
  if (typeof code === 'number' && code !== 0) process.exitCode = code;
} catch (err) {
  process.stderr.write('Ошибка: ' + (err && err.message ? err.message : 'неизвестная ошибка') + '\\n');
  process.exitCode = 1;
}
`;
  fs.writeFileSync(wrapper, source, { mode: 0o600 });
  return wrapper;
}

function startServeProcess(wrapper, { home, env = {}, stdinData = null, extraArgs = [] }) {
  const child = spawn(process.execPath, [wrapper, 'serve', '--port', '0', ...extraArgs], {
    env: {
      ...process.env,
      BYOKDOCK_HOME: home,
      BYOKDOCK_TEST_MODE: '1',
      ...env,
    },
    stdio: [stdinData === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (stdinData !== null) {
    child.stdin.on('error', () => {});
    child.stdin.end(stdinData);
  }
  let stdout = '';
  let stderr = '';
  let settled = false;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`serve не начал слушать за 20 с. stderr: ${stderr}`));
    }, 20_000);
    const check = () => {
      if (settled) return;
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
      if (match) {
        settled = true;
        clearTimeout(timer);
        resolve({ port: Number(match[1]), url: `http://127.0.0.1:${match[1]}` });
      }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      check();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`serve завершился раньше времени (код ${code}, сигнал ${signal}). stderr: ${stderr}`));
    });
  });
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 5000);
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  return {
    child,
    ready,
    stop,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

test('v022-cli: parseServeArgs/parseInitArgs — --vault-auto и env, старый формат ответа сохранён', () => {
  assert.deepEqual(parseServeArgs([]), {
    port: 8787,
    lan: false,
    host: '127.0.0.1',
    passwordStdin: false,
  });
  assert.equal(Object.hasOwn(parseServeArgs([]), 'vaultAuto'), false);
  assert.deepEqual(parseServeArgs(['--vault-auto']), {
    port: 8787,
    lan: false,
    host: '127.0.0.1',
    passwordStdin: false,
    vaultAuto: true,
  });
  const combined = parseServeArgs(['--lan', '--port=9123', '--password-stdin', '--vault-auto']);
  assert.equal(combined.vaultAuto, true);
  assert.equal(combined.lan, true);
  assert.equal(combined.port, 9123);
  assert.equal(combined.passwordStdin, true);

  assert.deepEqual(parseInitArgs([]), { vaultAuto: false });
  assert.deepEqual(parseInitArgs(['--vault-auto']), { vaultAuto: true });

  for (const args of [['--vault-auto=1'], ['--vault-auto', '--vault-auto'], ['лишнее']]) {
    assert.throws(() => parseServeArgs(args), `serve должен отклонить: ${args.join(' ')}`);
  }
  for (const args of [['--vault-auto=1'], ['--vault-auto', '--vault-auto'], ['лишнее']]) {
    assert.throws(() => parseInitArgs(args), `init должен отклонить: ${args.join(' ')}`);
  }

  assert.equal(isVaultAutoEnvEnabled({ BYOKDOCK_VAULT_AUTO: '1' }), true);
  assert.equal(isVaultAutoEnvEnabled({ BYOKDOCK_VAULT_AUTO: 'true' }), true);
  assert.equal(isVaultAutoEnvEnabled({ BYOKDOCK_VAULT_AUTO: '0' }), false);
  assert.equal(isVaultAutoEnvEnabled({}), false);
  assert.equal(isVaultAutoEnvEnabled(null), false);
});

test('v022-cli: auto-vault v2 без пароля — openVaultForCli, createRuntime пишет и перечитывает v2', async () => {
  const home = makeTempHome('byokdock-v022-cli-auto-');
  try {
    const keychain = new MemoryKeychain();
    let passwordCalls = 0;
    const passwordReader = async () => {
      passwordCalls += 1;
      throw new Error('пароль не должен спрашиваться');
    };
    const opened = await openVaultForCli({ home, vaultAuto: true, adapter: keychain, passwordReader });
    assert.equal(opened.mode, 'auto');
    assert.equal(opened.migrated, false);
    assert.equal(opened.password, null);
    assert.equal(passwordCalls, 0);
    assert.deepEqual(opened.keys, {});
    assert.equal(typeof opened.vaultCodec.read, 'function');
    assert.equal(typeof opened.vaultCodec.write, 'function');
    assert.ok(keychain.value, 'мастер-ключ должен быть сохранён в адаптере');
    assert.match(keychain.value, /^[A-Za-z0-9_-]{43}$/);

    const vaultRaw = fs.readFileSync(vaultPath(home), 'utf8');
    const envelope = JSON.parse(vaultRaw);
    assert.equal(envelope.version, AUTO_VAULT_FORMAT_VERSION);
    assert.equal(envelope.version, 2);
    assert.ok(!vaultRaw.includes(keychain.value), 'мастер-ключ не должен лежать в vault.enc');
    assert.ok(!vaultRaw.includes(SECRET));
    assert.deepEqual(readAutoVaultFile(vaultPath(home), keychain.value), { version: 1, keys: {} });

    const config = baseConfig();
    saveConfig(home, config);
    const runtime = createRuntime({
      home,
      password: null,
      vaultCodec: opened.vaultCodec,
      config,
      keys: opened.keys,
      vaultData: opened.data,
    });
    assert.equal(runtime.canPersist, true);
    runtime.addProvider({
      alias: 'mock',
      baseUrl: 'http://127.0.0.1:9/v1',
      models: ['alpha'],
      apiKey: SECRET,
    });
    let persisted = readAutoVaultFile(vaultPath(home), keychain.value);
    assert.deepEqual(persisted.keys, { mock: SECRET });
    const configOnDisk = JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
    assert.equal(configOnDisk.providers.mock.alias, 'mock');
    const filesText = fs.readFileSync(configPath(home), 'utf8') + fs.readFileSync(vaultPath(home), 'utf8');
    assert.ok(!filesText.includes(SECRET));
    assert.ok(!filesText.includes(keychain.value));
    assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);

    // reload: внешнее изменение v2 читается кодеком (readAutoVaultFile)
    await sleep(5);
    const extData = { version: 1, keys: { mock: SECRET, ext: OTHER_SECRET } };
    saveAutoVault({ home, data: extData, adapter: keychain });
    const extConfig = {
      ...configOnDisk,
      providers: {
        ...configOnDisk.providers,
        ext: {
          alias: 'ext',
          baseUrl: 'http://127.0.0.1:9/v1',
          models: null,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    saveConfig(home, extConfig);
    assert.equal(runtime.refresh(), true);
    assert.equal(runtime.keys.ext, OTHER_SECRET);
    assert.equal(runtime.keys.mock, SECRET);
    assert.equal(runtime.config.providers.ext.alias, 'ext');

    runtime.removeProvider('ext');
    persisted = readAutoVaultFile(vaultPath(home), keychain.value);
    assert.equal(Object.hasOwn(persisted.keys, 'ext'), false);
    assert.equal(persisted.keys.mock, SECRET);

    // Повторное открытие без пароля тем же адаптером
    const reopened = await openVaultForCli({ home, vaultAuto: true, adapter: keychain, passwordReader });
    assert.equal(reopened.mode, 'auto');
    assert.equal(reopened.migrated, false);
    assert.deepEqual(reopened.keys, { mock: SECRET });
    assert.equal(passwordCalls, 0);
  } finally {
    removeDir(home);
  }
});

test('v022-cli: --vault-auto мигрирует legacy v1 с паролем, создаёт бэкап 0600 и дальше не спрашивает пароль', async () => {
  const home = makeTempHome('byokdock-v022-cli-migrate-');
  try {
    const data = { version: 1, keys: { mock: SECRET, other: OTHER_SECRET } };
    const before = writeLegacyVault(home, data);
    const keychain = new MemoryKeychain();
    let passwordCalls = 0;
    const opened = await openVaultForCli({
      home,
      vaultAuto: true,
      adapter: keychain,
      passwordReader: async () => {
        passwordCalls += 1;
        return PASSWORD;
      },
    });
    assert.equal(passwordCalls, 1);
    assert.equal(opened.mode, 'auto');
    assert.equal(opened.migrated, true);
    assert.equal(opened.password, null);
    assert.deepEqual(opened.keys, data.keys);

    const backups = backupFiles(home);
    assert.equal(backups.length, 1);
    const backupPath = path.join(home, backups[0]);
    const backupBytes = fs.readFileSync(backupPath);
    assert.ok(backupBytes.equals(before), 'резервная копия должна содержать точные байты v1');
    assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(vaultPath(home)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);
    assert.ok(keychain.value);
    assert.deepEqual(readAutoVaultFile(vaultPath(home), keychain.value), data);
    const vaultText = fs.readFileSync(vaultPath(home), 'utf8');
    assert.ok(!vaultText.includes(SECRET));
    assert.ok(!vaultText.includes(PASSWORD));
    assert.ok(!vaultText.includes(keychain.value));

    // Повторный запуск: пароль не спрашивается, новых бэкапов нет
    const again = await openVaultForCli({
      home,
      vaultAuto: true,
      adapter: keychain,
      passwordReader: async () => {
        throw new Error('пароль не должен спрашиваться');
      },
    });
    assert.equal(again.migrated, false);
    assert.deepEqual(again.keys, data.keys);
    assert.equal(backupFiles(home).length, 1);

    // Runtime после миграции сохраняет в v2
    const config = baseConfig();
    saveConfig(home, config);
    const runtime = createRuntime({
      home,
      password: null,
      vaultCodec: again.vaultCodec,
      config,
      keys: again.keys,
      vaultData: again.data,
    });
    runtime.addProvider({ alias: 'third', baseUrl: 'http://127.0.0.1:9/v1', apiKey: OTHER_SECRET });
    const after = readAutoVaultFile(vaultPath(home), keychain.value);
    assert.equal(after.keys.mock, SECRET);
    assert.equal(after.keys.other, OTHER_SECRET);
    assert.equal(after.keys.third, OTHER_SECRET);
    assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);
  } finally {
    removeDir(home);
  }
});

test('v022-cli: --vault-auto с неверным паролем legacy v1 не портит файл и не создаёт бэкап/ключ', async () => {
  const home = makeTempHome('byokdock-v022-cli-badpass-');
  try {
    const data = { version: 1, keys: { mock: SECRET } };
    const before = writeLegacyVault(home, data);
    const keychain = new MemoryKeychain();
    await assert.rejects(
      () =>
        openVaultForCli({
          home,
          vaultAuto: true,
          adapter: keychain,
          passwordReader: async () => 'wrong-legacy-password',
        }),
      (err) => {
        assert.ok(err instanceof VaultError);
        assert.equal(err.code, 'VAULT_DECRYPT_FAILED');
        assert.ok(!err.message.includes('wrong-legacy-password'));
        assert.ok(!err.message.includes(SECRET));
        return true;
      },
    );
    assert.ok(before.equals(fs.readFileSync(vaultPath(home))), 'vault.enc не должен меняться');
    assert.equal(backupFiles(home).length, 0);
    assert.equal(keychain.value, null);
    assert.deepEqual(keychain.setCalls, []);
  } finally {
    removeDir(home);
  }
});

test('v022-cli: обычный парольный режим без --vault-auto по-прежнему работает с v1', async () => {
  const home = makeTempHome('byokdock-v022-cli-password-');
  try {
    const data = { version: 1, keys: { mock: SECRET } };
    writeLegacyVault(home, data);
    let calls = 0;
    const opened = await openVaultForCli({
      home,
      vaultAuto: false,
      platform: 'win32', // для v1 адаптер не нужен
      passwordReader: async () => {
        calls += 1;
        return PASSWORD;
      },
    });
    assert.equal(opened.mode, 'password');
    assert.equal(opened.password, PASSWORD);
    assert.equal(opened.vaultCodec, null);
    assert.equal(opened.migrated, false);
    assert.equal(calls, 1);
    assert.deepEqual(opened.keys, data.keys);

    const config = baseConfig();
    saveConfig(home, config);
    const runtime = createRuntime({
      home,
      password: opened.password,
      vaultCodec: opened.vaultCodec,
      config,
      keys: opened.keys,
      vaultData: opened.data,
    });
    assert.equal(runtime.canPersist, true);
    runtime.addProvider({ alias: 'second', baseUrl: 'http://127.0.0.1:9/v1', apiKey: OTHER_SECRET });
    assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 1);
    assert.deepEqual(readVaultFile(vaultPath(home), PASSWORD).keys, {
      mock: SECRET,
      second: OTHER_SECRET,
    });
    assert.equal(backupFiles(home).length, 0);

    // Неверный пароль — ошибка, файл не меняется
    const before = fs.readFileSync(vaultPath(home));
    await assert.rejects(
      () =>
        openVaultForCli({
          home,
          vaultAuto: false,
          passwordReader: async () => 'bad-password',
        }),
      (err) => err instanceof VaultError && err.code === 'VAULT_DECRYPT_FAILED',
    );
    assert.ok(before.equals(fs.readFileSync(vaultPath(home))));
  } finally {
    removeDir(home);
  }
});

test('v022-cli: v2 без --vault-auto открывается через адаптер; без адаптера/ключа ошибки понятные', async () => {
  const home = makeTempHome('byokdock-v022-cli-v2-');
  try {
    const keychain = new MemoryKeychain();
    const data = { version: 1, keys: { mock: SECRET } };
    openAutoVault({ home, adapter: keychain, legacyPassword: null });
    saveAutoVault({ home, data, adapter: keychain });

    const opened = await openVaultForCli({
      home,
      vaultAuto: false,
      adapter: keychain,
      passwordReader: async () => {
        throw new Error('пароль не должен спрашиваться');
      },
    });
    assert.equal(opened.mode, 'auto');
    assert.equal(opened.password, null);
    assert.equal(opened.migrated, false);
    assert.deepEqual(opened.keys, data.keys);
    assert.equal(typeof opened.vaultCodec.read, 'function');

    // Без адаптера на win32 — понятная ошибка с подсказкой, без секретов.
    await assert.rejects(
      () =>
        openVaultForCli({
          home,
          vaultAuto: false,
          platform: 'win32',
          passwordReader: async () => PASSWORD,
        }),
      (err) => {
        assert.match(err.message, /формате v2/);
        assert.match(err.message, /--vault-auto/);
        assert.match(err.message, /Windows|win32/);
        assert.match(err.message, /пароль/);
        assert.ok(!err.message.includes(SECRET));
        assert.ok(!err.message.includes(PASSWORD));
        assert.ok(!err.message.includes(keychain.value));
        return true;
      },
    );

    // --vault-auto на win32 без адаптера — ошибка до создания файлов.
    const emptyHome = makeTempHome('byokdock-v022-cli-win-');
    try {
      await assert.rejects(
        () => openVaultForCli({ home: emptyHome, vaultAuto: true, platform: 'win32' }),
        (err) => {
          assert.match(err.message, /--vault-auto/);
          assert.match(err.message, /Windows|win32/);
          assert.match(err.message, /пароль/);
          assert.equal(fs.existsSync(vaultPath(emptyHome)), false);
          return true;
        },
      );
    } finally {
      removeDir(emptyHome);
    }

    // v2 без ключа: KEY_MISSING, set не вызывается, файл не меняется.
    const keyless = new MemoryKeychain();
    const fileBefore = fs.readFileSync(vaultPath(home));
    const keyBefore = keychain.value;
    await assert.rejects(
      () => openVaultForCli({ home, vaultAuto: true, adapter: keyless }),
      (err) => {
        assert.ok(err instanceof KeychainAdapterError);
        assert.equal(err.code, 'KEY_MISSING');
        assert.match(err.message, /Мастер-ключ/);
        assert.ok(!err.message.includes(keyBefore));
        assert.ok(!err.message.includes(SECRET));
        return true;
      },
    );
    assert.deepEqual(keyless.setCalls, []);
    assert.ok(fileBefore.equals(fs.readFileSync(vaultPath(home))));

    const codec = createAutoVaultCodec({ home, adapter: keyless });
    assert.throws(
      () => codec.read(),
      (err) => err instanceof KeychainAdapterError && err.code === 'KEY_MISSING',
    );
    assert.throws(
      () => codec.write(data),
      (err) => err instanceof KeychainAdapterError && err.code === 'KEY_MISSING',
    );
    assert.ok(fileBefore.equals(fs.readFileSync(vaultPath(home))));

    assert.throws(() => resolveAutoVaultAdapter({ platform: 'freebsd' }), /--vault-auto/);
  } finally {
    removeDir(home);
  }
});

test('v022-cli: runtime с vaultCodec — canPersist без пароля, ошибка записи откатывает память', () => {
  const home = makeTempHome('byokdock-v022-cli-runtime-');
  try {
    const config = baseConfig();
    saveConfig(home, config);
    const data = { version: 1, keys: { mock: SECRET } };
    const failing = {
      read() {
        return data;
      },
      write() {
        throw new Error('disk full');
      },
    };
    const runtime = createRuntime({
      home,
      password: null,
      vaultCodec: failing,
      config,
      keys: { mock: SECRET },
      vaultData: { ...data, keys: { mock: SECRET } },
    });
    assert.equal(runtime.canPersist, true);
    assert.throws(
      () => runtime.addProvider({ alias: 'nope', baseUrl: 'http://127.0.0.1:9/v1', apiKey: OTHER_SECRET }),
      (err) => err instanceof RuntimeError && err.status === 500 && /Не удалось сохранить/.test(err.message),
    );
    assert.equal(Object.hasOwn(runtime.config.providers, 'nope'), false);
    assert.equal(Object.hasOwn(runtime.keys, 'nope'), false);
    assert.equal(JSON.parse(fs.readFileSync(configPath(home), 'utf8')).providers.nope, undefined);

    // Без home/codec/password runtime только для чтения.
    const readonly = createRuntime({ config: baseConfig(), keys: {} });
    assert.equal(readonly.canPersist, false);
    assert.throws(
      () => readonly.addProvider({ alias: 'x', baseUrl: 'http://127.0.0.1:9/v1', apiKey: SECRET }),
      (err) => err instanceof RuntimeError && err.code === 'RUNTIME_READONLY',
    );
    // Некорректный vaultCodec отклоняется явно.
    assert.throws(() => createRuntime({ home, vaultCodec: { read: 1, write: 1 } }), /vaultCodec/);
  } finally {
    removeDir(home);
  }
});

test('v022-cli: init --vault-auto создаёт v2 без пароля; обычный init — прежний v1', async (t) => {
  const homeAuto = makeTempHome('byokdock-v022-init-auto-');
  const homeLegacy = makeTempHome('byokdock-v022-init-legacy-');
  const homeWin = makeTempHome('byokdock-v022-init-win-');
  const saved = {
    home: process.env.BYOKDOCK_HOME,
    testMode: process.env.BYOKDOCK_TEST_MODE,
    testPassword: process.env.BYOKDOCK_TEST_PASSWORD,
    vaultAuto: process.env.BYOKDOCK_VAULT_AUTO,
  };
  try {
    process.env.BYOKDOCK_HOME = homeAuto;
    process.env.BYOKDOCK_TEST_MODE = '1';
    delete process.env.BYOKDOCK_TEST_PASSWORD;
    delete process.env.BYOKDOCK_VAULT_AUTO;
    const out = [];
    t.mock.method(process.stdout, 'write', (chunk) => {
      out.push(String(chunk));
      return true;
    });
    const keychain = new MemoryKeychain();
    const code = await main(['init', '--vault-auto'], { vaultAdapter: keychain });
    assert.equal(code, 0);
    const hubKeys = [...out.join('').matchAll(/byokdock_[A-Za-z0-9_-]{43}/g)].map((m) => m[0]);
    assert.equal(hubKeys.length, 1);
    assert.ok(keychain.value);
    assert.equal(JSON.parse(fs.readFileSync(vaultPath(homeAuto), 'utf8')).version, 2);
    assert.deepEqual(readAutoVaultFile(vaultPath(homeAuto), keychain.value), { version: 1, keys: {} });
    assert.equal(fs.statSync(vaultPath(homeAuto)).mode & 0o777, 0o600);
    const cfg = JSON.parse(fs.readFileSync(configPath(homeAuto), 'utf8'));
    assert.equal(cfg.version, '0.22.0');
    assert.ok(!out.join('').includes(keychain.value));
    assert.ok(!fs.readFileSync(vaultPath(homeAuto), 'utf8').includes(PASSWORD));
    assert.ok(!fs.readFileSync(vaultPath(homeAuto), 'utf8').includes(keychain.value));

    // init --vault-auto без адаптера на win32 — ошибка, файлов нет.
    process.env.BYOKDOCK_HOME = homeWin;
    await assert.rejects(
      () => main(['init', '--vault-auto'], { platform: 'win32' }),
      (err) => /Windows|win32/.test(err.message) && /--vault-auto/.test(err.message),
    );
    assert.equal(fs.existsSync(configPath(homeWin)), false);
    assert.equal(fs.existsSync(vaultPath(homeWin)), false);

    // Обычный init без флага — старый парольный v1.
    process.env.BYOKDOCK_HOME = homeLegacy;
    process.env.BYOKDOCK_TEST_PASSWORD = PASSWORD;
    const codeLegacy = await main(['init']);
    assert.equal(codeLegacy, 0);
    assert.equal(JSON.parse(fs.readFileSync(vaultPath(homeLegacy), 'utf8')).version, 1);
    assert.deepEqual(readVaultFile(vaultPath(homeLegacy), PASSWORD), { version: 1, keys: {} });
  } finally {
    if (saved.home === undefined) delete process.env.BYOKDOCK_HOME;
    else process.env.BYOKDOCK_HOME = saved.home;
    if (saved.testMode === undefined) delete process.env.BYOKDOCK_TEST_MODE;
    else process.env.BYOKDOCK_TEST_MODE = saved.testMode;
    if (saved.testPassword === undefined) delete process.env.BYOKDOCK_TEST_PASSWORD;
    else process.env.BYOKDOCK_TEST_PASSWORD = saved.testPassword;
    if (saved.vaultAuto === undefined) delete process.env.BYOKDOCK_VAULT_AUTO;
    else process.env.BYOKDOCK_VAULT_AUTO = saved.vaultAuto;
    removeDir(homeAuto);
    removeDir(homeLegacy);
    removeDir(homeWin);
  }
});

test('v022-cli: provider add/list/remove и key reset работают с v2 через адаптер без пароля', async (t) => {
  const home = makeTempHome('byokdock-v022-provider-');
  const saved = {
    home: process.env.BYOKDOCK_HOME,
    testMode: process.env.BYOKDOCK_TEST_MODE,
    testPassword: process.env.BYOKDOCK_TEST_PASSWORD,
    testProviderKey: process.env.BYOKDOCK_TEST_PROVIDER_KEY,
    vaultAuto: process.env.BYOKDOCK_VAULT_AUTO,
  };
  try {
    process.env.BYOKDOCK_HOME = home;
    process.env.BYOKDOCK_TEST_MODE = '1';
    delete process.env.BYOKDOCK_TEST_PASSWORD;
    delete process.env.BYOKDOCK_VAULT_AUTO;
    process.env.BYOKDOCK_TEST_PROVIDER_KEY = OTHER_SECRET;
    const out = [];
    t.mock.method(process.stdout, 'write', (chunk) => {
      out.push(String(chunk));
      return true;
    });
    const keychain = new MemoryKeychain();
    const options = { vaultAdapter: keychain };

    assert.equal(await main(['init', '--vault-auto'], options), 0);
    assert.equal(
      await main(['provider', 'add', 'mock', '--base-url', 'http://127.0.0.1:9/v1', '--models', 'alpha'], options),
      0,
    );
    assert.deepEqual(readAutoVaultFile(vaultPath(home), keychain.value).keys, { mock: OTHER_SECRET });
    assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);

    assert.equal(await main(['provider', 'list'], options), 0);
    const listText = out.join('');
    assert.match(listText, /mock/);
    assert.ok(!listText.includes(OTHER_SECRET));
    assert.ok(!listText.includes(keychain.value));

    assert.equal(await main(['key', 'reset'], options), 0);
    assert.equal(await main(['provider', 'remove', 'mock'], options), 0);
    assert.deepEqual(readAutoVaultFile(vaultPath(home), keychain.value).keys, {});
    assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);
  } finally {
    if (saved.home === undefined) delete process.env.BYOKDOCK_HOME;
    else process.env.BYOKDOCK_HOME = saved.home;
    if (saved.testMode === undefined) delete process.env.BYOKDOCK_TEST_MODE;
    else process.env.BYOKDOCK_TEST_MODE = saved.testMode;
    if (saved.testPassword === undefined) delete process.env.BYOKDOCK_TEST_PASSWORD;
    else process.env.BYOKDOCK_TEST_PASSWORD = saved.testPassword;
    if (saved.testProviderKey === undefined) delete process.env.BYOKDOCK_TEST_PROVIDER_KEY;
    else process.env.BYOKDOCK_TEST_PROVIDER_KEY = saved.testProviderKey;
    if (saved.vaultAuto === undefined) delete process.env.BYOKDOCK_VAULT_AUTO;
    else process.env.BYOKDOCK_VAULT_AUTO = saved.vaultAuto;
    removeDir(home);
  }
});

test('v022-cli: serve --vault-auto без пароля для v2 сохраняет провайдера в v2 (subprocess)', async () => {
  const home = makeTempHome('byokdock-v022-serve-');
  const keyFile = path.join(home, 'test-keychain.txt');
  try {
    const hubKey = generateHubKey();
    saveConfig(home, { ...baseConfig(), ...createHubKeyRecord(hubKey), providers: {} });
    const adapter = fileKeychain(keyFile);
    openAutoVault({ home, adapter, legacyPassword: null });
    const wrapper = writeServeWrapper(home, keyFile);

    const serve = startServeProcess(wrapper, { home, extraArgs: ['--vault-auto'] });
    try {
      const info = await serve.ready;
      const health = await requestJson(`${info.url}/health`);
      assert.equal(health.status, 200);

      const created = await requestJson(`${info.url}/api/providers`, {
        method: 'POST',
        token: hubKey,
        body: { alias: 'mock', baseUrl: 'http://127.0.0.1:9/v1', models: ['alpha'], apiKey: SECRET },
      });
      assert.equal(created.status, 201, created.text);
      const masterKey = fs.readFileSync(keyFile, 'utf8').trim();
      assert.ok(masterKey.length >= 43);
      const persisted = readAutoVaultFile(vaultPath(home), masterKey);
      assert.equal(persisted.keys.mock, SECRET);
      assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);
      const cfg = JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
      assert.equal(cfg.providers.mock.alias, 'mock');

      const logged = serve.stdout() + serve.stderr();
      assert.match(logged, /слушает/);
      assert.ok(!logged.includes(SECRET));
      assert.ok(!logged.includes(masterKey));
      assert.ok(!logged.includes(hubKey));
    } finally {
      await serve.stop();
    }

    // BYOKDOCK_VAULT_AUTO=1 действует как --vault-auto (без пароля для v2).
    const serveEnv = startServeProcess(wrapper, { home, env: { BYOKDOCK_VAULT_AUTO: '1' } });
    try {
      const info = await serveEnv.ready;
      const health = await requestJson(`${info.url}/health`);
      assert.equal(health.status, 200);
      const logged = serveEnv.stdout() + serveEnv.stderr();
      assert.ok(!logged.includes(fs.readFileSync(keyFile, 'utf8').trim()));
    } finally {
      await serveEnv.stop();
    }
  } finally {
    removeDir(home);
  }
});

test('v022-cli: serve --vault-auto --password-stdin мигрирует v1, создаёт бэкап, затем работает без пароля', async () => {
  const home = makeTempHome('byokdock-v022-serve-migrate-');
  const keyFile = path.join(home, 'test-keychain.txt');
  try {
    const data = { version: 1, keys: { mock: SECRET } };
    const before = writeLegacyVault(home, data, PASSWORD);
    const hubKey = generateHubKey();
    saveConfig(home, { ...baseConfig(), ...createHubKeyRecord(hubKey), providers: {} });
    const wrapper = writeServeWrapper(home, keyFile);

    const serve = startServeProcess(wrapper, {
      home,
      stdinData: `${PASSWORD}\n`,
      extraArgs: ['--vault-auto', '--password-stdin'],
    });
    let masterKey = null;
    try {
      const info = await serve.ready;
      const health = await requestJson(`${info.url}/health`);
      assert.equal(health.status, 200);

      const backups = backupFiles(home);
      assert.equal(backups.length, 1);
      const backupPath = path.join(home, backups[0]);
      assert.ok(fs.readFileSync(backupPath).equals(before));
      assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
      assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);

      masterKey = fs.readFileSync(keyFile, 'utf8').trim();
      assert.ok(masterKey.length >= 43);
      assert.deepEqual(readAutoVaultFile(vaultPath(home), masterKey), data);

      const created = await requestJson(`${info.url}/api/providers`, {
        method: 'POST',
        token: hubKey,
        body: { alias: 'second', baseUrl: 'http://127.0.0.1:9/v1', apiKey: OTHER_SECRET },
      });
      assert.equal(created.status, 201, created.text);
      const after = readAutoVaultFile(vaultPath(home), masterKey);
      assert.equal(after.keys.mock, SECRET);
      assert.equal(after.keys.second, OTHER_SECRET);

      const logged = serve.stdout() + serve.stderr();
      assert.match(logged, /мигрировано/);
      assert.ok(!logged.includes(PASSWORD));
      assert.ok(!logged.includes(masterKey));
      assert.ok(!logged.includes(SECRET));
    } finally {
      await serve.stop();
    }

    // Второй запуск: пароль уже не нужен, новых бэкапов нет.
    const serve2 = startServeProcess(wrapper, { home, extraArgs: ['--vault-auto'] });
    try {
      const info2 = await serve2.ready;
      const health2 = await requestJson(`${info2.url}/health`);
      assert.equal(health2.status, 200);
      const models = await requestJson(`${info2.url}/v1/models`, { token: hubKey });
      assert.equal(models.status, 200);
      assert.equal(backupFiles(home).length, 1);
      const logged = serve2.stdout() + serve2.stderr();
      assert.ok(!logged.includes(PASSWORD));
      assert.ok(!logged.includes(masterKey));
      assert.ok(!logged.includes(SECRET));
    } finally {
      await serve2.stop();
    }
  } finally {
    removeDir(home);
  }
});
