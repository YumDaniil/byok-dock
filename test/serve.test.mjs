import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { formatLanWarning, parseHermesSyncArgs, parseServeArgs } from '../src/cli.mjs';
import {
  BIN_PATH,
  getClosedPort,
  makeTempHome,
  removeDir,
  requestJson,
  runCli,
  startCliServe,
} from './helpers.mjs';

const PASSWORD = 'serve-тест-парольная-фраза-2026';
const PROVIDER_KEY = 'serve-test-provider-key-123';
const HERMES_CONFIG = `model:
  provider: custom

providers:
  other:
    name: Other
    base_url: https://example.com/v1
    model: m
    key_env: OTHER_KEY
`;

let home;
let hubKey;
let envBase;
let activeServe = null;
const cleanupDirs = [];

function makeHermesDir() {
  const dir = makeTempHome('byokdock-serve-hermes-');
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'config.yaml'), HERMES_CONFIG, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, '.env'), '', { mode: 0o600 });
  return dir;
}

function hermesText(dir) {
  return fs.readFileSync(path.join(dir, 'config.yaml'), 'utf8');
}

function assertNoSecrets(text, label) {
  for (const secret of [PASSWORD, hubKey, PROVIDER_KEY]) {
    if (!secret) continue;
    assert.ok(!text.includes(secret), `${label}: найден секрет`);
  }
}

async function stopActive() {
  if (!activeServe) return;
  const current = activeServe;
  activeServe = null;
  await current.stop();
}

/** Запустить `serve --password-stdin` и дождаться завершения процесса. */
function runServeWithStdin({ port = 0, args = [], stdinData = '', env = {}, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [BIN_PATH, 'serve', '--port', String(port), '--password-stdin', ...args],
      {
        env: {
          ...process.env,
          BYOKDOCK_HOME: home,
          BYOKDOCK_TEST_MODE: '1',
          ...env,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`serve не завершился за ${timeoutMs} мс. stdout: ${stdout} stderr: ${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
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
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdinData);
  });
}

async function assertPortFree(port) {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', resolve);
  });
  await new Promise((resolve) => probe.close(resolve));
}

before(async () => {
  home = makeTempHome('byokdock-serve-');
  const init = await runCli(['init'], {
    env: { BYOKDOCK_HOME: home, BYOKDOCK_TEST_MODE: '1', BYOKDOCK_TEST_PASSWORD: PASSWORD },
  });
  assert.equal(init.code, 0, init.stderr);
  const found = [...init.stdout.matchAll(/byokdock_[A-Za-z0-9_-]{43}/g)].map((m) => m[0]);
  assert.equal(found.length, 1);
  hubKey = found[0];
  const add = await runCli(['provider', 'add', 'mock', '--base-url', 'http://127.0.0.1:9/v1', '--models', 'alpha,beta'], {
    env: {
      BYOKDOCK_HOME: home,
      BYOKDOCK_TEST_MODE: '1',
      BYOKDOCK_TEST_PASSWORD: PASSWORD,
      BYOKDOCK_TEST_PROVIDER_KEY: PROVIDER_KEY,
    },
  });
  assert.equal(add.code, 0, add.stderr);
  envBase = {
    BYOKDOCK_HOME: home,
    BYOKDOCK_TEST_MODE: '1',
    BYOKDOCK_TEST_PASSWORD: PASSWORD,
    BYOKDOCK_TEST_HUB_KEY: hubKey,
  };
});

after(async () => {
  await stopActive();
  if (home) removeDir(home);
  for (const dir of cleanupDirs) removeDir(dir);
});

test('serve: разбор --port/--lan/--password-stdin — по умолчанию только 127.0.0.1', () => {
  assert.deepEqual(parseServeArgs([]), {
    port: 8787,
    lan: false,
    host: '127.0.0.1',
    passwordStdin: false,
  });
  assert.deepEqual(parseServeArgs(['--port', '9000']), {
    port: 9000,
    lan: false,
    host: '127.0.0.1',
    passwordStdin: false,
  });
  assert.deepEqual(parseServeArgs(['--lan', '--port=9123', '--password-stdin']), {
    port: 9123,
    lan: true,
    host: '0.0.0.0',
    passwordStdin: true,
  });
  assert.equal(parseServeArgs(['--port', '0']).port, 0);
  assert.deepEqual(parseHermesSyncArgs([]), { prune: false, port: 8787 });
  assert.deepEqual(parseHermesSyncArgs(['--prune', '--port', '9123']), { prune: true, port: 9123 });

  const bad = [
    ['--host', '0.0.0.0'],
    ['--host=127.0.0.1'],
    ['--lan=1'],
    ['--password-stdin=1'],
    ['--lan', '--lan'],
    ['--port', 'abc'],
    ['--port', '70000'],
    ['--port', '-1'],
    ['--port'],
    ['лишнее'],
  ];
  for (const args of bad) {
    assert.throws(() => parseServeArgs(args), `serve: должно упасть: ${args.join(' ')}`);
  }
  for (const args of [['--port', '0'], ['--port', 'abc'], ['--port', '70000'], ['--prune=1'], ['лишнее']]) {
    assert.throws(() => parseHermesSyncArgs(args), `hermes-sync: должно упасть: ${args.join(' ')}`);
  }
});

test('serve: --lan только явным флагом, --host отвергается, предупреждение без секретов', async () => {
  const warning = formatLanWarning(8787);
  assert.match(warning, /0\.0\.0\.0:8787/);
  assert.match(warning, /не шифруется/);
  assert.match(warning, /ключ хаба/);
  assertNoSecrets(warning, 'LAN-предупреждение');

  const cases = [
    { args: ['serve', '--host', '0.0.0.0', '--port', '0'], pattern: /--host/ },
    { args: ['serve', '--lan=1'], pattern: /--lan/ },
    { args: ['serve', '--lan', '--port', '70000'], pattern: /--port/ },
    { args: ['serve', '--password-stdin=1'], pattern: /--password-stdin/ },
  ];
  for (const item of cases) {
    // Разбор/отказ проверяем до запуска сервера: реальный LAN-интерфейс не открывается.
    const res = await runCli(item.args, { env: envBase });
    assert.notEqual(res.code, 0, item.args.join(' '));
    assert.match(res.stderr, item.pattern, item.args.join(' '));
    assert.ok(!res.stdout.includes('слушает'));
  }
});

test('serve --password-stdin: пароль из stdin, --port работает, секретов нет в argv/логах', async () => {
  const wantedPort = await getClosedPort();
  const serve = startCliServe({ home, password: PASSWORD, port: wantedPort, passwordStdin: true });
  activeServe = serve;
  try {
    const info = await serve.ready;
    assert.equal(info.port, wantedPort);
    const health = await requestJson(`${info.url}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true, version: '0.10.0' });

    const out = serve.stdout();
    const err = serve.stderr();
    assert.ok(out.includes(`http://127.0.0.1:${wantedPort}`));
    assert.ok(!out.includes('0.0.0.0'));
    assert.ok(!err.includes('LAN-режим'));
    assertNoSecrets(out + err, 'stdout/stderr serve --password-stdin');

    let argv = '';
    try {
      argv = execFileSync('ps', ['-o', 'command=', '-p', String(serve.child.pid)], { encoding: 'utf8' });
    } catch {
      argv = '';
    }
    assert.ok(!argv.includes(PASSWORD), 'пароль не должен попадать в argv');
    assert.ok(argv === '' || argv.includes('serve'), 'в argv должен быть запуск serve');
  } finally {
    await stopActive();
  }
});

test('serve --password-stdin: неверный/пустой пароль — понятная ошибка, ненулевой код', async () => {
  // BYOKDOCK_TEST_PASSWORD задан верно, но --password-stdin имеет приоритет.
  const wrong = await runServeWithStdin({
    stdinData: 'неверный-пароль-000\n',
    env: { BYOKDOCK_TEST_PASSWORD: PASSWORD },
  });
  assert.notEqual(wrong.code, 0);
  assert.match(wrong.stderr, /Не удалось расшифровать хранилище|неверная парольная фраза/);
  assert.ok(!wrong.stdout.includes('слушает'));
  assert.ok(!wrong.stdout.includes('неверный-пароль-000'));
  assert.ok(!wrong.stderr.includes('неверный-пароль-000'));
  assertNoSecrets(wrong.stdout + wrong.stderr, 'stdin неверный пароль');

  const emptyLine = await runServeWithStdin({ stdinData: '\n' });
  assert.notEqual(emptyLine.code, 0);
  assert.match(emptyLine.stderr, /пуст/);
  assert.ok(!emptyLine.stdout.includes('слушает'));

  const emptyStdin = await runServeWithStdin({ stdinData: '' });
  assert.notEqual(emptyStdin.code, 0);
  assert.match(emptyStdin.stderr, /пуст/);
  assert.ok(!emptyStdin.stdout.includes('слушает'));
});

test('serve --password-stdin: строка без завершающего перевода строки (EOF) принимается', async () => {
  const serve = startCliServe({ home, password: PASSWORD, passwordStdin: true, stdinData: PASSWORD });
  activeServe = serve;
  try {
    const info = await serve.ready;
    const health = await requestJson(`${info.url}/health`);
    assert.equal(health.status, 200);
  } finally {
    await stopActive();
  }
});

test('serve: SIGTERM/SIGINT — корректный выход с кодом 0 и освобождение порта', async () => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const serve = startCliServe({ home, password: PASSWORD });
    const info = await serve.ready;
    const exited = new Promise((resolve) => {
      serve.child.once('close', (code, sig) => resolve({ code, sig }));
    });
    serve.child.kill(signal);
    const result = await exited;
    assert.equal(result.code, 0, `${signal}: ожидался код 0`);
    assert.equal(result.sig, null, `${signal}: процесс не должен завершаться сигналом`);
    await assertPortFree(info.port);
    const status = await requestJson(`${info.url}/health`).then((r) => r.status).catch(() => 'closed');
    assert.equal(status, 'closed');
  }
});

test('serve: занятый порт — понятная ошибка и ненулевой код', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  try {
    const res = await runCli(['serve', '--port', String(busyPort)], { env: envBase });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, new RegExp(`порт ${busyPort}.*занят|EADDRINUSE`));
    assert.ok(!res.stdout.includes('слушает'));
    assertNoSecrets(res.stdout + res.stderr, 'занятый порт');
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('hermes-sync --port: base URL с указанным портом; без --port — 8787', async () => {
  const dir1 = makeHermesDir();
  const res = await runCli(['hermes-sync', '--port', '9123'], {
    env: { ...envBase, HERMES_HOME: dir1 },
  });
  assert.equal(res.code, 0, res.stderr);
  const text = hermesText(dir1);
  assert.ok(text.includes("base_url: 'http://127.0.0.1:9123/p/mock/v1'"));
  assert.ok(!text.includes(hubKey));
  assertNoSecrets(res.stdout + res.stderr + text, 'hermes-sync --port');

  const dir2 = makeHermesDir();
  const res2 = await runCli(['hermes-sync'], { env: { ...envBase, HERMES_HOME: dir2 } });
  assert.equal(res2.code, 0, res2.stderr);
  assert.ok(hermesText(dir2).includes("base_url: 'http://127.0.0.1:8787/p/mock/v1'"));

  for (const args of [
    ['hermes-sync', '--port', 'abc'],
    ['hermes-sync', '--port', '0'],
    ['hermes-sync', '--port', '70000'],
    ['hermes-sync', '--port'],
    ['hermes-sync', 'лишнее'],
  ]) {
    const bad = await runCli(args, { env: { ...envBase, HERMES_HOME: dir1 } });
    assert.notEqual(bad.code, 0, args.join(' '));
    assert.match(bad.stderr, /--port|Использование/);
  }
});

test('/api/hermes/preview и /api/hermes/sync используют текущий порт сервера', async () => {
  const dir = makeHermesDir();
  const serve = startCliServe({
    home,
    password: PASSWORD,
    passwordStdin: true,
    extraEnv: { HERMES_HOME: dir },
  });
  activeServe = serve;
  try {
    const info = await serve.ready;
    const expectedUrl = `http://127.0.0.1:${info.port}/p/mock/v1`;

    const preview = await requestJson(`${info.url}/api/hermes/preview`, { token: hubKey });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.providers[0].baseUrl, expectedUrl);

    const sync = await requestJson(`${info.url}/api/hermes/sync`, { method: 'POST', token: hubKey });
    assert.equal(sync.status, 200);
    assert.equal(sync.json.ok, true);
    const text = hermesText(dir);
    assert.ok(text.includes(`base_url: '${expectedUrl}'`));
    assert.ok(!text.includes(hubKey));
    assertNoSecrets(serve.stdout() + serve.stderr(), 'api/hermes/sync stdout/stderr');
  } finally {
    await stopActive();
  }
});