import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { configPath, vaultPath } from '../src/config.mjs';
import { readVaultFile } from '../src/vault.mjs';
import { maskSecret } from '../src/providers.mjs';
import {
  MOCK_SSE_FULL,
  makeTempHome,
  parseLogLines,
  removeDir,
  requestJson,
  runCli,
  sleep,
  startCliServe,
  startMockProvider,
} from './helpers.mjs';

const PASSWORD = 'e2e-парольная-фраза-2026';
const PROVIDER_KEY = 'sk-e2e-provider-key-111111111111';
const SECOND_KEY = 'sk-e2e-provider-key-222222222222';
const PROMPT = 'E2E_СЕКРЕТНЫЙ_ПРОМПТ_98765';
const LOG_FIELDS = ['alias', 'level', 'method', 'model', 'ms', 'path', 'status', 'time'];

let home;
let mock;
let hubKey;
let envBase;
let activeServe = null;

function secrets() {
  return {
    hubKey: hubKey || '',
    providerKey: PROVIDER_KEY,
    secondKey: SECOND_KEY,
    password: PASSWORD,
    prompt: PROMPT,
    authorization: 'Authorization',
  };
}

function assertNoSecrets(text, label) {
  for (const [name, secret] of Object.entries(secrets())) {
    if (!secret) continue;
    assert.ok(!text.includes(secret), `${label}: найдено запрещённое значение (${name})`);
  }
}

function readConfig() {
  return JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
}

async function stopActive() {
  if (!activeServe) return;
  const current = activeServe;
  activeServe = null;
  await current.stop();
}

before(async () => {
  home = makeTempHome('byokdock-e2e-');
  mock = await startMockProvider({ key: PROVIDER_KEY, extraKeys: [SECOND_KEY] });
  envBase = {
    BYOKDOCK_HOME: home,
    BYOKDOCK_TEST_MODE: '1',
    BYOKDOCK_TEST_PASSWORD: PASSWORD,
    BYOKDOCK_TEST_PROVIDER_KEY: PROVIDER_KEY,
  };
});

after(async () => {
  await stopActive();
  if (mock) await mock.close();
  if (home) removeDir(home);
});

test('e2e: init без терминала и без тестовых переменных отказывает, файлы не создаются', async () => {
  const res = await runCli(['init'], {
    env: {
      BYOKDOCK_HOME: home,
      BYOKDOCK_TEST_MODE: '',
      BYOKDOCK_TEST_PASSWORD: '',
      BYOKDOCK_TEST_PROVIDER_KEY: '',
    },
  });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /Скрытый ввод недоступен/);
  assert.equal(fs.existsSync(configPath(home)), false);
  assert.equal(fs.existsSync(vaultPath(home)), false);
  assert.ok(!res.stdout.includes('byokdock_'));

  // Тестовый пароль из env работает для temp-home и без BYOKDOCK_TEST_MODE.
  const homeNoMode = makeTempHome('byokdock-e2e-nomode-');
  try {
    const ok = await runCli(['init'], {
      env: { BYOKDOCK_HOME: homeNoMode, BYOKDOCK_TEST_MODE: '', BYOKDOCK_TEST_PASSWORD: PASSWORD },
    });
    assert.equal(ok.code, 0, ok.stderr);
    assert.ok(fs.existsSync(configPath(homeNoMode)));
  } finally {
    removeDir(homeNoMode);
  }
  // Явный BYOKDOCK_TEST_MODE=0 отключает тестовый путь даже в temp-home.
  const homeDisabled = makeTempHome('byokdock-e2e-disabled-');
  try {
    const denied = await runCli(['init'], {
      env: { BYOKDOCK_HOME: homeDisabled, BYOKDOCK_TEST_MODE: '0', BYOKDOCK_TEST_PASSWORD: PASSWORD },
    });
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /Скрытый ввод недоступен/);
    assert.equal(fs.existsSync(configPath(homeDisabled)), false);
  } finally {
    removeDir(homeDisabled);
  }
});

test('e2e: init — права 0700/0600, ключ хаба один раз, в файлах нет секретов', async () => {
  const res = await runCli(['init'], { env: envBase });
  assert.equal(res.code, 0, res.stderr);
  const found = [...res.stdout.matchAll(/byokdock_[A-Za-z0-9_-]{43}/g)].map((m) => m[0]);
  assert.equal(found.length, 1, 'ключ хаба должен быть показан ровно один раз');
  hubKey = found[0];

  assert.ok(fs.existsSync(configPath(home)));
  assert.ok(fs.existsSync(vaultPath(home)));
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.equal(fs.statSync(configPath(home)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(vaultPath(home)).mode & 0o777, 0o600);

  const cfgText = fs.readFileSync(configPath(home), 'utf8');
  const vaultText = fs.readFileSync(vaultPath(home), 'utf8');
  const cfg = JSON.parse(cfgText);
  assert.equal(cfg.version, '0.11.0');
  assert.equal(typeof cfg.keyHash, 'string');
  assert.ok(cfg.keyHash.length > 0);
  assert.equal(typeof cfg.keySalt, 'string');
  assert.equal(cfg.keyKdf.name, 'scrypt');
  assert.deepEqual(cfg.providers, {});
  for (const secret of [hubKey, PASSWORD]) {
    assert.ok(!cfgText.includes(secret));
    assert.ok(!vaultText.includes(secret));
  }
  assert.ok(!res.stdout.includes(PASSWORD));

  const again = await runCli(['init'], { env: envBase });
  assert.notEqual(again.code, 0);
  assert.match(again.stderr, /уже инициализирован/);
  assert.equal(readConfig().keyHash, cfg.keyHash);
  assert.ok(fs.readFileSync(configPath(home), 'utf8') === cfgText);

  const version = await runCli(['--version'], { env: envBase });
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), '0.11.0');
  const help = await runCli(['--help'], { env: envBase });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /byokdock serve/);
  const unknown = await runCli(['wat'], { env: envBase });
  assert.notEqual(unknown.code, 0);
});

test('e2e: provider add — валидация, шифрование ключей, list с маской', async () => {
  const cfgBefore = fs.readFileSync(configPath(home), 'utf8');
  const invalid = [
    ['provider', 'add'],
    ['provider', 'add', 'Bad!', '--base-url', mock.url],
    ['provider', 'add', 'mock', '--base-url', 'ftp://127.0.0.1/v1'],
    ['provider', 'add', 'mock', '--base-url', 'not a url'],
    ['provider', 'add', 'mock', '--base-url', 'http://user:pass@127.0.0.1:1/v1'],
    ['provider', 'add', 'mock', '--base-url', mock.url, '--api-key', 'sk-should-not-pass'],
    ['provider', 'add', 'mock', '--base-url', mock.url, '--key=sk-should-not-pass'],
  ];
  for (const args of invalid) {
    const res = await runCli(args, { env: envBase });
    assert.notEqual(res.code, 0, `должно упасть: ${args.join(' ')}`);
    assert.match(res.stderr, /Ошибка:/, args.join(' '));
  }
  assert.equal(fs.readFileSync(configPath(home), 'utf8'), cfgBefore, 'неудачные команды не должны менять config.json');

  // Хвостовой слэш в baseUrl нормализуется
  const add = await runCli(['provider', 'add', 'mock', '--base-url', `${mock.url}/`, '--models', 'alpha,beta'], { env: envBase });
  assert.equal(add.code, 0, add.stderr);
  assert.ok(!add.stdout.includes(PROVIDER_KEY));
  let cfg = readConfig();
  assert.deepEqual(Object.keys(cfg.providers), ['mock']);
  assert.equal(cfg.providers.mock.alias, 'mock');
  assert.equal(cfg.providers.mock.baseUrl, mock.url);
  assert.deepEqual(cfg.providers.mock.models, ['alpha', 'beta']);
  assert.equal(typeof cfg.providers.mock.createdAt, 'string');
  let fileText = fs.readFileSync(configPath(home), 'utf8') + fs.readFileSync(vaultPath(home), 'utf8');
  for (const secret of [PROVIDER_KEY, PASSWORD, hubKey]) {
    assert.ok(!fileText.includes(secret), 'секрет не должен лежать в config.json/vault.enc открытым текстом');
  }
  let keys = readVaultFile(vaultPath(home), PASSWORD).keys;
  assert.equal(keys.mock, PROVIDER_KEY);

  const dup = await runCli(['provider', 'add', 'mock', '--base-url', mock.url, '--models', 'alpha'], { env: envBase });
  assert.notEqual(dup.code, 0);
  assert.match(dup.stderr, /уже есть/);

  // Второй alias со своим ключом; models не заданы → список моделей берётся у провайдера
  const add2 = await runCli(['provider', 'add', 'mock2', '--base-url', mock.url], {
    env: { ...envBase, BYOKDOCK_TEST_PROVIDER_KEY: SECOND_KEY },
  });
  assert.equal(add2.code, 0, add2.stderr);
  assert.ok(!add2.stdout.includes(SECOND_KEY));
  cfg = readConfig();
  assert.deepEqual(Object.keys(cfg.providers), ['mock', 'mock2']);
  assert.equal(cfg.providers.mock2.models, null);
  keys = readVaultFile(vaultPath(home), PASSWORD).keys;
  assert.equal(keys.mock2, SECOND_KEY);
  fileText = fs.readFileSync(configPath(home), 'utf8') + fs.readFileSync(vaultPath(home), 'utf8');
  assert.ok(!fileText.includes(PROVIDER_KEY));
  assert.ok(!fileText.includes(SECOND_KEY));

  const list = await runCli(['provider', 'list'], { env: envBase });
  assert.equal(list.code, 0, list.stderr);
  assert.ok(list.stdout.includes('mock2'));
  assert.ok(list.stdout.includes(maskSecret(PROVIDER_KEY)));
  assert.ok(list.stdout.includes(maskSecret(SECOND_KEY)));
  assert.ok(!list.stdout.includes(PROVIDER_KEY));
  assert.ok(!list.stdout.includes(SECOND_KEY));
  assert.ok(!list.stdout.includes(PASSWORD));
});

test('e2e: serve — health, models, chat, SSE, key reset, логи без секретов', async () => {
  const serve = startCliServe({ home, password: PASSWORD });
  activeServe = serve;
  const info = await serve.ready;
  assert.ok(info.port > 0);
  const base = info.url;

  const health = await requestJson(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true, version: '0.11.0' });

  const noAuth = await requestJson(`${base}/v1/models`);
  assert.equal(noAuth.status, 401);
  const wrongAuth = await requestJson(`${base}/v1/models`, { token: 'byokdock_wrong' });
  assert.equal(wrongAuth.status, 401);

  const models = await requestJson(`${base}/v1/models`, { token: hubKey });
  assert.equal(models.status, 200);
  assert.deepEqual(
    models.json.data.map((m) => m.id),
    ['mock/alpha', 'mock/beta', 'mock2/alpha', 'mock2/beta'],
  );
  assert.ok(mock.state.modelAuths.includes(`Bearer ${SECOND_KEY}`), 'mock2 должен сходить за моделями со своим ключом');
  assert.ok(!models.text.includes(PROVIDER_KEY));
  assert.ok(!models.text.includes(SECOND_KEY));

  const chat = await requestJson(`${base}/v1/chat/completions`, {
    method: 'POST',
    token: hubKey,
    body: { model: 'mock/alpha', messages: [{ role: 'user', content: PROMPT }] },
  });
  assert.equal(chat.status, 200);
  assert.equal(chat.json.choices[0].message.content, 'Привет из мока');
  assert.equal(mock.state.chatRequests.at(-1).headers.authorization, `Bearer ${PROVIDER_KEY}`);

  const chat2 = await requestJson(`${base}/v1/chat/completions`, {
    method: 'POST',
    token: hubKey,
    body: { model: 'mock2/beta', messages: [{ role: 'user', content: PROMPT }] },
  });
  assert.equal(chat2.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).headers.authorization, `Bearer ${SECOND_KEY}`);

  const sseResponse = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hubKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mock/alpha', stream: true, messages: [{ role: 'user', content: PROMPT }] }),
  });
  assert.equal(sseResponse.status, 200);
  assert.equal(sseResponse.headers.get('content-type'), 'text/event-stream');
  assert.equal(sseResponse.headers.get('cache-control'), 'no-cache');
  assert.equal(await sseResponse.text(), MOCK_SSE_FULL);

  // key reset с неверной парольной фразой не меняет ключ
  const hashBefore = readConfig().keyHash;
  const badReset = await runCli(['key', 'reset'], { env: { ...envBase, BYOKDOCK_TEST_PASSWORD: 'неверная-фраза' } });
  assert.notEqual(badReset.code, 0);
  assert.equal(readConfig().keyHash, hashBefore);
  assert.equal((await requestJson(`${base}/v1/models`, { token: hubKey })).status, 200);

  // key reset на работающем сервере: старый ключ сразу перестаёт работать
  const oldKey = hubKey;
  const reset = await runCli(['key', 'reset'], { env: envBase });
  assert.equal(reset.code, 0, reset.stderr);
  const newKeys = [...reset.stdout.matchAll(/byokdock_[A-Za-z0-9_-]{43}/g)].map((m) => m[0]);
  assert.equal(newKeys.length, 1);
  hubKey = newKeys[0];
  assert.notEqual(hubKey, oldKey);
  assert.ok(!fs.readFileSync(configPath(home), 'utf8').includes(hubKey));
  assert.equal((await requestJson(`${base}/v1/models`, { token: oldKey })).status, 401);
  assert.equal((await requestJson(`${base}/v1/models`, { token: hubKey })).status, 200);

  // Дожидаемся, пока сервер запишет логи последних запросов
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const entries = parseLogLines(serve.stdout());
    if (entries.some((e) => e.alias === 'mock2' && e.model === 'beta' && e.status === 200)) break;
    await sleep(20);
  }
  const out = serve.stdout();
  const err = serve.stderr();
  assertNoSecrets(out, 'stdout serve');
  assertNoSecrets(err, 'stderr serve');
  const entries = parseLogLines(out);
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), LOG_FIELDS);
  }
  assert.ok(entries.some((e) => e.path === '/v1/chat/completions' && e.alias === 'mock' && e.model === 'alpha' && e.status === 200));
  assert.ok(entries.some((e) => e.path === '/v1/chat/completions' && e.alias === 'mock2' && e.model === 'beta' && e.status === 200));
  assert.ok(entries.some((e) => e.path === '/v1/models' && e.status === 401));

  await stopActive();
});

test('e2e: неверный пароль не пускает serve и не трогает vault; перезапуск сохраняет ключи', async () => {
  const vaultBefore = fs.readFileSync(vaultPath(home));
  const bad = await runCli(['serve', '--port', '0'], {
    env: { ...envBase, BYOKDOCK_TEST_PASSWORD: 'неверная-фраза' },
  });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /Ошибка:.*(расшифровать|хранилищ)/);
  assert.ok(vaultBefore.equals(fs.readFileSync(vaultPath(home))), 'vault.enc не должен меняться при ошибке');

  const serve = startCliServe({ home, password: PASSWORD });
  activeServe = serve;
  const info = await serve.ready;
  const models = await requestJson(`${info.url}/v1/models`, { token: hubKey });
  assert.equal(models.status, 200);
  assert.deepEqual(
    models.json.data.map((m) => m.id),
    ['mock/alpha', 'mock/beta', 'mock2/alpha', 'mock2/beta'],
  );
  const chat = await requestJson(`${info.url}/v1/chat/completions`, {
    method: 'POST',
    token: hubKey,
    body: { model: 'mock2/beta', messages: [{ role: 'user', content: 'после перезапуска' }] },
  });
  assert.equal(chat.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).headers.authorization, `Bearer ${SECOND_KEY}`);
  assertNoSecrets(serve.stdout() + serve.stderr(), 'serve после перезапуска');
  await stopActive();
});

test('e2e: provider remove удаляет ключ и запись; после перезапуска остаётся только нужное', async () => {
  const removed = await runCli(['provider', 'remove', 'mock2'], { env: envBase });
  assert.equal(removed.code, 0, removed.stderr);
  assert.deepEqual(Object.keys(readConfig().providers), ['mock']);
  let keys = readVaultFile(vaultPath(home), PASSWORD).keys;
  assert.deepEqual(Object.keys(keys), ['mock']);
  assert.equal(keys.mock, PROVIDER_KEY);
  let fileText = fs.readFileSync(configPath(home), 'utf8') + fs.readFileSync(vaultPath(home), 'utf8');
  assert.ok(!fileText.includes(SECOND_KEY));

  const again = await runCli(['provider', 'remove', 'mock2'], { env: envBase });
  assert.notEqual(again.code, 0);

  const list = await runCli(['provider', 'list'], { env: envBase });
  assert.equal(list.code, 0, list.stderr);
  assert.ok(list.stdout.includes('mock'));
  assert.ok(!list.stdout.includes('mock2'));
  assert.ok(list.stdout.includes(maskSecret(PROVIDER_KEY)));
  assert.ok(!list.stdout.includes(PROVIDER_KEY));
  assert.ok(!list.stdout.includes(SECOND_KEY));

  const serve = startCliServe({ home, password: PASSWORD });
  activeServe = serve;
  const info = await serve.ready;
  const models = await requestJson(`${info.url}/v1/models`, { token: hubKey });
  assert.equal(models.status, 200);
  assert.deepEqual(models.json.data.map((m) => m.id), ['mock/alpha', 'mock/beta']);
  const chat = await requestJson(`${info.url}/v1/chat/completions`, {
    method: 'POST',
    token: hubKey,
    body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'привет' }] },
  });
  assert.equal(chat.status, 200);
  assertNoSecrets(serve.stdout() + serve.stderr(), 'serve после удаления mock2');
  await stopActive();
});

test('e2e: удаление последнего провайдера — пустой список моделей', async () => {
  const removed = await runCli(['provider', 'remove', 'mock'], { env: envBase });
  assert.equal(removed.code, 0, removed.stderr);
  assert.deepEqual(readConfig().providers, {});
  const keys = readVaultFile(vaultPath(home), PASSWORD).keys;
  assert.deepEqual(keys, {});
  const fileText = fs.readFileSync(configPath(home), 'utf8') + fs.readFileSync(vaultPath(home), 'utf8');
  assert.ok(!fileText.includes(PROVIDER_KEY));
  assert.ok(!fileText.includes(SECOND_KEY));

  const list = await runCli(['provider', 'list'], { env: envBase });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /Провайдеры не добавлены/);

  const serve = startCliServe({ home, password: PASSWORD });
  activeServe = serve;
  const info = await serve.ready;
  const models = await requestJson(`${info.url}/v1/models`, { token: hubKey });
  assert.equal(models.status, 200);
  assert.deepEqual(models.json, { object: 'list', data: [] });
  assertNoSecrets(serve.stdout() + serve.stderr(), 'serve без провайдеров');
  await stopActive();
});

test('e2e: serve не принимает --host/0.0.0.0 и некорректный порт', async () => {
  const cases = [
    { args: ['serve', '--host', '0.0.0.0', '--port', '0'], pattern: /--host/ },
    { args: ['serve', '--host=0.0.0.0'], pattern: /--host/ },
    { args: ['serve', '--port', '70000'], pattern: /--port/ },
    { args: ['serve', '--port', 'abc'], pattern: /--port/ },
    { args: ['serve', '--port', '-1'], pattern: /--port/ },
    { args: ['serve', 'лишнее'], pattern: /Использование/ },
  ];
  for (const item of cases) {
    const res = await runCli(item.args, { env: envBase });
    assert.notEqual(res.code, 0, item.args.join(' '));
    assert.match(res.stderr, item.pattern, item.args.join(' '));
    assert.ok(!res.stdout.includes('слушает'));
  }
});

test('e2e: serve предупреждает о слишком широких правах файлов и каталога', async () => {
  fs.chmodSync(home, 0o755);
  fs.chmodSync(configPath(home), 0o644);
  try {
    const serve = startCliServe({ home, password: PASSWORD });
    activeServe = serve;
    const info = await serve.ready;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !serve.stderr().includes('0755')) await sleep(20);
    const err = serve.stderr();
    assert.match(err, /Каталог .* имеет права 0755/);
    assert.match(err, /config\.json имеет права 0644/);
    assert.match(err, /рекомендуется chmod 700/);
    assert.match(err, /рекомендуется chmod 600/);
    assertNoSecrets(err, 'stderr предупреждения');
    const health = await requestJson(`${info.url}/health`);
    assert.equal(health.status, 200);
    await stopActive();
  } finally {
    fs.chmodSync(home, 0o700);
    fs.chmodSync(configPath(home), 0o600);
  }
});
