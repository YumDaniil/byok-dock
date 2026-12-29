import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { configPath, saveConfig, vaultPath } from '../src/config.mjs';
import { VaultError, readVaultFile, writeVaultFile } from '../src/vault.mjs';
import {
  AUTO_VAULT_FORMAT_VERSION,
  generateVaultMasterKey,
  openAutoVault,
  readAutoVaultFile,
} from '../src/vault-auto.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { openVaultForCli, parseInitArgs, parseServeArgs } from '../src/cli.mjs';
import { BIN_PATH, makeTempHome, removeDir, requestJson } from './helpers.mjs';

const PASSWORD = 'v022-win-legacy-password-2026';
const SECRET = 'sk-win-test-provider-secret-0123456789';
const OTHER_SECRET = 'sk-win-test-provider-secret-9876543210';

function baseConfig() {
  return {
    version: '0.23.0',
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

function initConfig(home) {
  const hubKey = generateHubKey();
  saveConfig(home, { ...baseConfig(), ...createHubKeyRecord(hubKey), providers: {} });
  return hubKey;
}

function writeLegacyVault(home, data = { version: 1, keys: { mock: SECRET } }, password = PASSWORD) {
  writeVaultFile(vaultPath(home), data, password);
  return fs.readFileSync(vaultPath(home));
}

function cliArgs(home, extra = []) {
  return [BIN_PATH, ...extra];
}

function cliEnv(home, extra = {}) {
  return { ...process.env, BYOKDOCK_HOME: home, BYOKDOCK_TEST_MODE: '1', ...extra };
}

function runCli(home, args, stdinData = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, cliArgs(home, args), {
      env: cliEnv(home),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`CLI не завершился за 20 с. stderr: ${stderr}`));
    }, 20_000);
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(stdinData);
  });
}

function startServe(home, args, stdinData = '') {
  const child = spawn(process.execPath, cliArgs(home, ['serve', '--port', '0', ...args]), {
    env: cliEnv(home),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  child.stdin.end(stdinData);
  let stdout = '';
  let stderr = '';
  let settled = false;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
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
  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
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

test('v022-win: parseServeArgs/parseInitArgs — --vault-master-key-stdin и старый формат', () => {
  assert.deepEqual(parseServeArgs([]), {
    port: 8787,
    lan: false,
    host: '127.0.0.1',
    passwordStdin: false,
  });
  const parsed = parseServeArgs(['--vault-auto', '--vault-master-key-stdin', '--password-stdin', '--port', '9123']);
  assert.equal(parsed.vaultAuto, true);
  assert.equal(parsed.vaultMasterKeyStdin, true);
  assert.equal(parsed.passwordStdin, true);
  assert.equal(parsed.port, 9123);
  assert.equal(Object.hasOwn(parseServeArgs(['--vault-auto']), 'vaultMasterKeyStdin'), false);
  assert.equal(parseServeArgs(['--vault-master-key-stdin']).vaultMasterKeyStdin, true);

  assert.deepEqual(parseInitArgs([]), { vaultAuto: false });
  assert.deepEqual(parseInitArgs(['--vault-auto']), { vaultAuto: true });
  assert.deepEqual(parseInitArgs(['--vault-master-key-stdin']), { vaultAuto: false, vaultMasterKeyStdin: true });

  for (const args of [['--vault-master-key-stdin=1'], ['--vault-master-key-stdin', '--vault-master-key-stdin']]) {
    assert.throws(() => parseServeArgs(args));
    assert.throws(() => parseInitArgs(args));
  }
});

test('v022-win: openVaultForCli с мастер-ключом из stdin создаёт v2 без адаптера ОС (win32) и без пароля', async () => {
  const home = makeTempHome('byokdock-v022-win-open-');
  try {
    const masterKey = generateVaultMasterKey();
    let passwordCalls = 0;
    const opened = await openVaultForCli({
      home,
      platform: 'win32',
      masterKey,
      passwordReader: async () => {
        passwordCalls += 1;
        throw new Error('пароль не должен спрашиваться');
      },
    });
    assert.equal(opened.mode, 'auto');
    assert.equal(opened.password, null);
    assert.equal(opened.migrated, false);
    assert.equal(passwordCalls, 0);
    assert.deepEqual(opened.keys, {});

    const raw = fs.readFileSync(vaultPath(home), 'utf8');
    const envelope = JSON.parse(raw);
    assert.equal(envelope.version, AUTO_VAULT_FORMAT_VERSION);
    assert.equal(raw.includes(masterKey), false, 'мастер-ключ не должен лежать в vault.enc');
    assert.deepEqual(readAutoVaultFile(vaultPath(home), masterKey), { version: 1, keys: {} });

    // Повторное открытие тем же ключом — без пароля и без адаптера.
    const again = await openVaultForCli({
      home,
      platform: 'win32',
      masterKey,
      passwordReader: async () => {
        throw new Error('пароль не должен спрашиваться');
      },
    });
    assert.deepEqual(again.keys, {});

    // Другой ключ — понятная ошибка VAULT_DECRYPT_FAILED, файл не меняется.
    const before = fs.readFileSync(vaultPath(home));
    await assert.rejects(
      () => openVaultForCli({
        home,
        platform: 'win32',
        masterKey: generateVaultMasterKey(),
        passwordReader: async () => {
          throw new Error('пароль не должен спрашиваться');
        },
      }),
      (err) => err instanceof VaultError && err.code === 'VAULT_DECRYPT_FAILED',
    );
    assert.ok(before.equals(fs.readFileSync(vaultPath(home))));

    // Битый или пустой ключ — понятная ошибка без значения ключа.
    const badKey = 'not-a-valid-master-key';
    await assert.rejects(
      () => openVaultForCli({ home, platform: 'win32', masterKey: badKey }),
      (err) => {
        assert.equal(err.code, 'VAULT_KEY_INVALID');
        assert.match(err.message, /Мастер-ключ/);
        assert.match(err.message, /stdin/);
        assert.equal(err.message.includes(badKey), false);
        return true;
      },
    );
    await assert.rejects(
      () => openVaultForCli({ home, platform: 'win32', masterKey: '   ' }),
      (err) => err instanceof VaultError && err.code === 'VAULT_KEY_INVALID',
    );
  } finally {
    removeDir(home);
  }
});

test('v022-win: serve --vault-master-key-stdin запускает v2 без пароля, ключ только в stdin, не в argv/логах', async () => {
  const home = makeTempHome('byokdock-v022-win-serve-');
  try {
    const masterKey = generateVaultMasterKey();
    const init = await runCli(home, ['init', '--vault-master-key-stdin'], `${masterKey}\n`);
    assert.equal(init.code, 0, init.stderr);
    const hubKeys = [...init.stdout.matchAll(/byokdock_[A-Za-z0-9_-]{43}/g)].map((m) => m[0]);
    assert.equal(hubKeys.length, 1);
    const hubKey = hubKeys[0];
    assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);
    assert.deepEqual(readAutoVaultFile(vaultPath(home), masterKey), { version: 1, keys: {} });
    assert.ok(!init.stdout.includes(masterKey));
    assert.ok(!init.stderr.includes(masterKey));

    const serve = startServe(home, ['--vault-auto', '--vault-master-key-stdin'], `${masterKey}\n`);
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
      const persisted = readAutoVaultFile(vaultPath(home), masterKey);
      assert.equal(persisted.keys.mock, SECRET);
      assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);

      const logged = serve.stdout() + serve.stderr();
      assert.ok(!logged.includes(masterKey), 'мастер-ключ не должен попадать в логи');
      assert.ok(!logged.includes(SECRET), 'секрет провайдера не должен попадать в логи');
      assert.ok(!logged.includes(hubKey), 'ключ хаба не должен попадать в логи');
    } finally {
      await serve.stop();
    }

    // Без --vault-auto флаг мастера всё равно включает auto-режим.
    const serve2 = startServe(home, ['--vault-master-key-stdin'], `${masterKey}\n`);
    try {
      const info2 = await serve2.ready;
      const health2 = await requestJson(`${info2.url}/health`);
      assert.equal(health2.status, 200);
      const logged2 = serve2.stdout() + serve2.stderr();
      assert.ok(!logged2.includes(masterKey));
    } finally {
      await serve2.stop();
    }
  } finally {
    removeDir(home);
  }
});

test('v022-win: serve --vault-master-key-stdin --password-stdin мигрирует v1 с бэкапом и больше не спрашивает пароль', async () => {
  const home = makeTempHome('byokdock-v022-win-migrate-');
  try {
    const data = { version: 1, keys: { mock: SECRET, other: OTHER_SECRET } };
    const before = writeLegacyVault(home, data, PASSWORD);
    const hubKey = initConfig(home);
    const masterKey = generateVaultMasterKey();

    const serve = startServe(
      home,
      ['--vault-auto', '--vault-master-key-stdin', '--password-stdin'],
      `${masterKey}\n${PASSWORD}\n`,
    );
    try {
      const info = await serve.ready;
      const health = await requestJson(`${info.url}/health`);
      assert.equal(health.status, 200);

      const backups = backupFiles(home);
      assert.equal(backups.length, 1);
      const backupPath = path.join(home, backups[0]);
      assert.ok(fs.readFileSync(backupPath).equals(before), 'бэкап v1 должен быть побайтовым');
      assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(vaultPath(home)).mode & 0o777, 0o600);
      assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 2);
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

    // Второй запуск: только мастер-ключ, без пароля; новых бэкапов нет.
    const serve2 = startServe(home, ['--vault-auto', '--vault-master-key-stdin'], `${masterKey}\n`);
    try {
      const info2 = await serve2.ready;
      const models = await requestJson(`${info2.url}/v1/models`, { token: hubKey });
      assert.equal(models.status, 200);
      assert.equal(backupFiles(home).length, 1);
      const logged2 = serve2.stdout() + serve2.stderr();
      assert.ok(!logged2.includes(PASSWORD));
      assert.ok(!logged2.includes(masterKey));
    } finally {
      await serve2.stop();
    }
  } finally {
    removeDir(home);
  }
});

test('v022-win: legacy v1 без пароля/битый ключ — понятная ошибка, файлы не портятся', async () => {
  const home = makeTempHome('byokdock-v022-win-errors-');
  try {
    const data = { version: 1, keys: { mock: SECRET } };
    const before = writeLegacyVault(home, data, PASSWORD);
    const hubKey = initConfig(home);
    assert.ok(hubKey);
    const masterKey = generateVaultMasterKey();

    // Только мастер-ключ, без пароля: миграция невозможна, ошибка понятная.
    const noPass = await runCli(
      home,
      ['serve', '--port', '0', '--vault-master-key-stdin'],
      `${masterKey}\n`,
    );
    assert.notEqual(noPass.code, 0);
    assert.match(noPass.stderr, /старом формате|пароль/i);
    assert.ok(!noPass.stderr.includes(masterKey));
    assert.ok(before.equals(fs.readFileSync(vaultPath(home))));
    assert.equal(backupFiles(home).length, 0);

    // Неверный старый пароль: exit ≠ 0, файл и бэкапы не меняются, ключ не печатается.
    const badPass = await runCli(
      home,
      ['serve', '--port', '0', '--vault-auto', '--vault-master-key-stdin', '--password-stdin'],
      `${masterKey}\nwrong-legacy-password\n`,
    );
    assert.notEqual(badPass.code, 0);
    assert.match(badPass.stderr, /расшифровать|пароль/i);
    assert.ok(!badPass.stderr.includes(masterKey));
    assert.ok(!badPass.stderr.includes('wrong-legacy-password'));
    assert.ok(before.equals(fs.readFileSync(vaultPath(home))));
    assert.equal(backupFiles(home).length, 0);

    // Битый ключ: понятная ошибка про мастер-ключ из stdin.
    const badKey = await runCli(home, ['serve', '--port', '0', '--vault-master-key-stdin'], 'broken-key\n');
    assert.notEqual(badKey.code, 0);
    assert.match(badKey.stderr, /Мастер-ключ хранилища из stdin/);
    assert.ok(!badKey.stderr.includes('broken-key'));

    // Пустой stdin: понятная ошибка, без зависания.
    const noKey = await runCli(home, ['serve', '--port', '0', '--vault-master-key-stdin'], '');
    assert.notEqual(noKey.code, 0);
    assert.match(noKey.stderr, /Мастер-ключ хранилища не получен из stdin/);
  } finally {
    removeDir(home);
  }
});

test('v022-win: старый парольный режим serve --password-stdin не сломан', async () => {
  const home = makeTempHome('byokdock-v022-win-old-');
  try {
    const data = { version: 1, keys: { mock: SECRET } };
    writeLegacyVault(home, data, PASSWORD);
    const hubKey = initConfig(home);
    const serve = startServe(home, ['--password-stdin'], `${PASSWORD}\n`);
    try {
      const info = await serve.ready;
      const health = await requestJson(`${info.url}/health`);
      assert.equal(health.status, 200);
      const models = await requestJson(`${info.url}/v1/models`, { token: hubKey });
      assert.equal(models.status, 200);
      assert.equal(JSON.parse(fs.readFileSync(vaultPath(home), 'utf8')).version, 1);
      assert.equal(backupFiles(home).length, 0);
    } finally {
      await serve.stop();
    }
  } finally {
    removeDir(home);
  }
});
