import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { verifyHubKey } from '../src/auth.mjs';
import {
  HUB_KEY_ENV,
  HermesSyncError,
  previewHermesSync,
  readHermesEnvValue,
  syncHermes,
} from '../src/hermes-sync.mjs';
import {
  MOCK_KEY,
  makeTempHome,
  removeDir,
  requestJson,
  runCli,
  startCliServe,
  startMockProvider,
} from './helpers.mjs';

const PASSWORD = 'hermes-sync-парольная-фраза-2026';
const KEY1 = MOCK_KEY;
const KEY2 = 'hermes-sync-provider-key-2-222';
const OTHER_SECRET = 'other-provider-secret-value-123';

const ORIGINAL_CONFIG = `# Тестовый конфиг Hermes
model:
  provider: byok-dock
  default: commandcode/deepseek/deepseek-v4.1-flash

providers:
  byok-dock:
    name: BYOK Dock (local test)
    base_url: http://127.0.0.1:8787/v1
    model: commandcode/deepseek/deepseek-v4.1-flash
    discover_models: true
    models:
      commandcode/deepseek/deepseek-v4.1-flash: {}
    key_env: HERMES_PROVIDER_BYOK_DOCK_FEF9C4AA_API_KEY

  # чужой провайдер — не трогать
  other-provider:
    name: Other
    base_url: https://example.com/v1
    model: other-model
    key_env: OTHER_API_KEY

terminal:
  backend: local
`;

let mock;
let byokHome;
let hubKey;
let mainHermes;
let activeServe = null;

const cleanupDirs = [];

function makeHermesDir({ configText = ORIGINAL_CONFIG, envText = `OTHER_API_KEY=${OTHER_SECRET}\n` } = {}) {
  const dir = makeTempHome('byokdock-hermes-');
  cleanupDirs.push(dir);
  if (configText !== null) fs.writeFileSync(path.join(dir, 'config.yaml'), configText, { mode: 0o600 });
  if (envText !== null) fs.writeFileSync(path.join(dir, '.env'), envText, { mode: 0o600 });
  return dir;
}

function configOf(dir) {
  return fs.readFileSync(path.join(dir, 'config.yaml'), 'utf8');
}

function envOf(dir) {
  return fs.readFileSync(path.join(dir, '.env'), 'utf8');
}

function backups(dir) {
  return fs.readdirSync(dir).filter((name) => name.startsWith('config.yaml.bak-'));
}

function baseEnv(hermesDir, extra = {}) {
  return {
    BYOKDOCK_HOME: byokHome,
    BYOKDOCK_TEST_MODE: '1',
    BYOKDOCK_TEST_PASSWORD: PASSWORD,
    BYOKDOCK_TEST_HUB_KEY: hubKey,
    HERMES_HOME: hermesDir,
    ...extra,
  };
}

function assertNoSecrets(text, label) {
  for (const secret of [hubKey, KEY1, KEY2, PASSWORD]) {
    if (!secret) continue;
    assert.ok(!text.includes(secret), `${label}: найден секрет`);
  }
}

async function stopServe() {
  if (!activeServe) return;
  const current = activeServe;
  activeServe = null;
  await current.stop();
}

before(async () => {
  mock = await startMockProvider({ key: KEY1, extraKeys: [KEY2] });
  byokHome = makeTempHome('byokdock-hermes-home-');
  const init = await runCli(['init'], {
    env: { BYOKDOCK_HOME: byokHome, BYOKDOCK_TEST_MODE: '1', BYOKDOCK_TEST_PASSWORD: PASSWORD },
  });
  assert.equal(init.code, 0, init.stderr);
  const found = [...init.stdout.matchAll(/byokdock_[A-Za-z0-9_-]{43}/g)].map((m) => m[0]);
  assert.equal(found.length, 1);
  hubKey = found[0];

  const add1 = await runCli(['provider', 'add', 'mock', '--base-url', mock.url, '--models', 'alpha,beta'], {
    env: {
      BYOKDOCK_HOME: byokHome,
      BYOKDOCK_TEST_MODE: '1',
      BYOKDOCK_TEST_PASSWORD: PASSWORD,
      BYOKDOCK_TEST_PROVIDER_KEY: KEY1,
    },
  });
  assert.equal(add1.code, 0, add1.stderr);
  const add2 = await runCli(['provider', 'add', 'mock2', '--base-url', mock.url, '--models', 'gamma,delta'], {
    env: {
      BYOKDOCK_HOME: byokHome,
      BYOKDOCK_TEST_MODE: '1',
      BYOKDOCK_TEST_PASSWORD: PASSWORD,
      BYOKDOCK_TEST_PROVIDER_KEY: KEY2,
    },
  });
  assert.equal(add2.code, 0, add2.stderr);

  mainHermes = makeHermesDir();
});

after(async () => {
  await stopServe();
  if (mock) await mock.close();
  if (byokHome) removeDir(byokHome);
  for (const dir of cleanupDirs) removeDir(dir);
});

test('hermes-sync CLI: создаёт N провайдеров от одного ключа, бэкап, чужие записи целы', async () => {
  const beforeConfig = configOf(mainHermes);
  const res = await runCli(['hermes-sync'], { env: baseEnv(mainHermes) });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Добавлены: byok-dock-mock, byok-dock-mock2/);
  assert.match(res.stdout, /Активная модель Hermes не изменена/);
  assertNoSecrets(res.stdout + res.stderr, 'вывод hermes-sync');

  const config = configOf(mainHermes);
  for (const expected of [
    'byok-dock-mock:',
    'byok-dock-mock2:',
    "name: 'BYOK Dock — mock'",
    "name: 'BYOK Dock — mock2'",
    "base_url: 'http://127.0.0.1:8787/p/mock/v1'",
    "base_url: 'http://127.0.0.1:8787/p/mock2/v1'",
    "model: 'alpha'",
    "model: 'gamma'",
    'discover_models: true',
    'alpha: {}',
    'beta: {}',
    'gamma: {}',
    'delta: {}',
    "key_env: 'BYOKDOCK_HUB_KEY'",
  ]) {
    assert.ok(config.includes(expected), `в config.yaml нет: ${expected}`);
  }
  // Старый byok-dock и чужие записи не тронуты.
  assert.ok(config.includes('provider: byok-dock'));
  assert.ok(config.includes('name: BYOK Dock (local test)'));
  assert.ok(config.includes('key_env: HERMES_PROVIDER_BYOK_DOCK_FEF9C4AA_API_KEY'));
  assert.ok(config.includes('# чужой провайдер — не трогать'));
  assert.ok(config.includes('name: Other'));
  assert.ok(config.includes('base_url: https://example.com/v1'));
  assert.ok(config.includes('key_env: OTHER_API_KEY'));
  assert.ok(config.endsWith('terminal:\n  backend: local\n'));
  assert.ok(!config.includes(hubKey));
  assert.ok(!config.includes(KEY1));
  assert.ok(!config.includes(KEY2));

  const backupFiles = backups(mainHermes);
  assert.equal(backupFiles.length, 1);
  const backupPath = path.join(mainHermes, backupFiles[0]);
  assert.match(backupFiles[0], /^config\.yaml\.bak-\d{8}-\d{6}$/);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), beforeConfig);
  assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);

  const envText = envOf(mainHermes);
  assert.ok(envText.includes(`${HUB_KEY_ENV}=${hubKey}`));
  assert.ok(envText.includes(`OTHER_API_KEY=${OTHER_SECRET}`));
  assert.equal(readHermesEnvValue(mainHermes), hubKey);
  assert.ok(!configOf(mainHermes).includes(hubKey));
});

test('hermes-sync CLI: повторный запуск идемпотентен; ключ берётся из .env', async () => {
  const configBefore = configOf(mainHermes);
  const backupCountBefore = backups(mainHermes).length;
  const envBefore = envOf(mainHermes);
  // Без BYOKDOCK_TEST_HUB_KEY и BYOKDOCK_HUB_KEY: ключ должен прочитаться из .env.
  const env = baseEnv(mainHermes);
  delete env.BYOKDOCK_TEST_HUB_KEY;
  const res = await runCli(['hermes-sync'], { env });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Без изменений: byok-dock-mock, byok-dock-mock2/);
  assert.match(res.stdout, /Изменений нет/);
  assert.equal(configOf(mainHermes), configBefore);
  assert.equal(envOf(mainHermes), envBefore);
  assert.equal(backups(mainHermes).length, backupCountBefore);
  const config = configOf(mainHermes);
  assert.equal((config.match(/byok-dock-mock:/g) || []).length, 1);
  assert.equal((config.match(/byok-dock-mock2:/g) || []).length, 1);
  assertNoSecrets(res.stdout + res.stderr, 'вывод повторного hermes-sync');
});

test('hermes-sync CLI: без --prune лишний провайдер остаётся, с --prune удаляется', async () => {
  const removedAlias = await runCli(['provider', 'remove', 'mock2'], {
    env: { BYOKDOCK_HOME: byokHome, BYOKDOCK_TEST_MODE: '1', BYOKDOCK_TEST_PASSWORD: PASSWORD },
  });
  assert.equal(removedAlias.code, 0, removedAlias.stderr);

  const keepText = configOf(mainHermes);
  const keepRun = await runCli(['hermes-sync'], { env: baseEnv(mainHermes) });
  assert.equal(keepRun.code, 0, keepRun.stderr);
  assert.match(keepRun.stdout, /Оставлены без изменений.*byok-dock-mock2/);
  assert.equal(configOf(mainHermes), keepText, 'без --prune config.yaml не должен меняться');
  assert.equal(backups(mainHermes).length, 1);

  const pruneRun = await runCli(['hermes-sync', '--prune'], { env: baseEnv(mainHermes) });
  assert.equal(pruneRun.code, 0, pruneRun.stderr);
  assert.match(pruneRun.stdout, /Удалены \(--prune\): byok-dock-mock2/);
  const prunedText = configOf(mainHermes);
  assert.ok(!prunedText.includes('byok-dock-mock2'));
  assert.ok(prunedText.includes('byok-dock-mock:'));
  assert.ok(prunedText.includes('other-provider:'));
  assert.ok(prunedText.includes('byok-dock:'));
  assert.equal(backups(mainHermes).length, 2);
  assertNoSecrets(pruneRun.stdout + pruneRun.stderr, 'вывод prune');

  // Вернуть mock2 для следующих тестов.
  const addBack = await runCli(['provider', 'add', 'mock2', '--base-url', mock.url, '--models', 'gamma,delta'], {
    env: {
      BYOKDOCK_HOME: byokHome,
      BYOKDOCK_TEST_MODE: '1',
      BYOKDOCK_TEST_PASSWORD: PASSWORD,
      BYOKDOCK_TEST_PROVIDER_KEY: KEY2,
    },
  });
  assert.equal(addBack.code, 0, addBack.stderr);
});

test('hermes-sync CLI: нет Hermes — понятная ошибка и фрагмент, ничего не создаётся', async () => {
  const empty = makeHermesDir({ configText: null, envText: null });
  const res = await runCli(['hermes-sync'], { env: baseEnv(empty) });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /Hermes не найден/);
  assert.match(res.stderr, /providers:/);
  assert.match(res.stderr, /byok-dock-mock/);
  assert.match(res.stderr, /\/p\/mock\/v1/);
  assert.match(res.stderr, /--prune|BYOKDOCK_HUB_KEY/);
  assertNoSecrets(res.stdout + res.stderr, 'ошибка без Hermes');
  assert.deepEqual(fs.readdirSync(empty), [], 'в HERMES_HOME ничего не создано');
});

test('hermes-sync CLI: нестандартный providers отклоняется, файл не меняется', async () => {
  const unsafe = 'model:\n  provider: custom\n\nproviders:\n  - list-item\n  - another\n';
  const dir = makeHermesDir({ configText: unsafe });
  const beforeEnv = envOf(dir);
  const res = await runCli(['hermes-sync'], { env: baseEnv(dir) });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /providers|рискую|нестандарт/);
  assert.equal(configOf(dir), unsafe);
  assert.equal(envOf(dir), beforeEnv);
  assert.deepEqual(backups(dir), []);
  assertNoSecrets(res.stdout + res.stderr, 'ошибка нестандартного YAML');
});

test('hermes-sync: нет секции providers — добавляет её в конец, сохраняя остальное', () => {
  const dir = makeHermesDir({ configText: 'model:\n  provider: custom\n', envText: null });
  const config = loadConfig(byokHome);
  const result = syncHermes({
    providers: [{ alias: 'solo', models: ['m1', 'm2'] }],
    hermesHome: dir,
    hubKey,
    verifyHubKey: (key) => verifyHubKey(key, config),
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.deepEqual(result.added, ['byok-dock-solo']);
  const text = configOf(dir);
  assert.ok(text.startsWith('model:\n  provider: custom\n'));
  assert.ok(text.includes('providers:\n  byok-dock-solo:'));
  assert.ok(text.includes("/p/solo/v1"));
  assert.ok(!text.includes(hubKey));
  assert.ok(envOf(dir).includes(`${HUB_KEY_ENV}=${hubKey}`));
});

test('hermes-sync: неверный ключ хаба — ошибка до записи, config и .env не тронуты', () => {
  const dir = makeHermesDir({ envText: null });
  const config = loadConfig(byokHome);
  const before = configOf(dir);
  assert.throws(
    () => syncHermes({
      providers: [{ alias: 'mock', models: ['alpha'] }],
      hermesHome: dir,
      hubKey: 'byokdock_wrong_key_value',
      verifyHubKey: (key) => verifyHubKey(key, config),
    }),
    (err) => err instanceof HermesSyncError && err.code === 'HERMES_BAD_KEY',
  );
  assert.equal(configOf(dir), before);
  assert.equal(fs.existsSync(path.join(dir, '.env')), false);
  assert.deepEqual(backups(dir), []);
});

test('hermes-sync: preview ничего не пишет и показывает create/update', () => {
  const dir = makeHermesDir();
  const before = configOf(dir);
  const preview = previewHermesSync({
    providers: [
      { alias: 'mock', models: ['alpha', 'beta'] },
      { alias: 'mock2', models: ['gamma'] },
    ],
    hermesHome: dir,
  });
  assert.equal(preview.available, true);
  assert.equal(preview.changed, true);
  assert.deepEqual(preview.providers.map((p) => [p.alias, p.action]), [['mock', 'create'], ['mock2', 'create']]);
  assert.equal(preview.providers[0].key, 'byok-dock-mock');
  assert.equal(preview.providers[0].baseUrl, 'http://127.0.0.1:8787/p/mock/v1');
  assert.deepEqual(preview.providers[0].models, ['alpha', 'beta']);
  assert.ok(preview.fragment.includes('providers:'));
  assert.equal(configOf(dir), before);
  assert.deepEqual(backups(dir), []);

  const missing = previewHermesSync({
    providers: [{ alias: 'mock', models: ['alpha'] }],
    hermesHome: makeHermesDir({ configText: null, envText: null }),
  });
  assert.equal(missing.available, false);
  assert.equal(missing.error.includes('не найден'), true);
  assert.ok(missing.fragment.includes('byok-dock-mock'));
});

test('/api/hermes: preview и sync с общим ключом хаба, бэкап, идемпотентность, prune', async () => {
  const apiHermes = makeHermesDir();
  const serve = startCliServe({
    home: byokHome,
    password: PASSWORD,
    extraEnv: { HERMES_HOME: apiHermes },
  });
  activeServe = serve;
  const info = await serve.ready;
  const base = info.url;
  const beforeConfig = configOf(apiHermes);
  const beforeBackups = backups(apiHermes).length;

  assert.equal((await requestJson(`${base}/api/hermes/preview`)).status, 401);
  assert.equal((await requestJson(`${base}/api/hermes/sync`, { method: 'POST' })).status, 401);

  const preview = await requestJson(`${base}/api/hermes/preview`, { token: hubKey });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.available, true);
  assert.equal(preview.json.changed, true);
  assert.deepEqual(
    preview.json.providers.map((p) => [p.alias, p.action]),
    [['mock', 'create'], ['mock2', 'create']],
  );
  assert.ok(!preview.text.includes(hubKey));
  assert.equal(configOf(apiHermes), beforeConfig, 'preview не меняет config.yaml');
  assert.equal(backups(apiHermes).length, beforeBackups);

  const sync = await requestJson(`${base}/api/hermes/sync`, { method: 'POST', token: hubKey });
  assert.equal(sync.status, 200);
  assert.equal(sync.json.ok, true);
  assert.equal(sync.json.changed, true);
  assert.equal(sync.json.envUpdated, true);
  assert.deepEqual(sync.json.added, ['byok-dock-mock', 'byok-dock-mock2']);
  assert.equal(typeof sync.json.backup, 'string');
  assert.ok(fs.existsSync(sync.json.backup));
  assert.ok(!sync.text.includes(hubKey));
  assert.ok(!sync.text.includes(KEY1));
  assert.ok(!sync.text.includes(KEY2));
  assert.equal(fs.readFileSync(sync.json.backup, 'utf8'), beforeConfig);

  const synced = configOf(apiHermes);
  assert.ok(synced.includes('byok-dock-mock:'));
  assert.ok(synced.includes('byok-dock-mock2:'));
  assert.ok(synced.includes(`base_url: 'http://127.0.0.1:${info.port}/p/mock2/v1'`));
  assert.ok(synced.includes('other-provider:'));
  assert.ok(synced.includes('provider: byok-dock'));
  assert.ok(envOf(apiHermes).includes(`${HUB_KEY_ENV}=${hubKey}`));
  assert.equal(backups(apiHermes).length, beforeBackups + 1);

  const again = await requestJson(`${base}/api/hermes/sync`, { method: 'POST', token: hubKey });
  assert.equal(again.status, 200);
  assert.equal(again.json.changed, false);
  assert.equal(again.json.backup, null);
  assert.equal(again.json.envUpdated, false);
  assert.deepEqual(again.json.unchanged, ['byok-dock-mock', 'byok-dock-mock2']);
  assert.equal(configOf(apiHermes), synced);
  assert.equal(backups(apiHermes).length, beforeBackups + 1);

  const del = await requestJson(`${base}/api/providers/mock2`, { method: 'DELETE', token: hubKey });
  assert.equal(del.status, 200);

  const previewPrune = await requestJson(`${base}/api/hermes/preview?prune=1`, { token: hubKey });
  assert.equal(previewPrune.status, 200);
  assert.deepEqual(previewPrune.json.stale, [{ alias: 'mock2', name: 'byok-dock-mock2', action: 'prune' }]);
  assert.deepEqual(previewPrune.json.providers.map((p) => p.action), ['unchanged']);

  const prune = await requestJson(`${base}/api/hermes/sync`, {
    method: 'POST',
    token: hubKey,
    body: { prune: true },
  });
  assert.equal(prune.status, 200);
  assert.equal(prune.json.changed, true);
  assert.deepEqual(prune.json.pruned, ['byok-dock-mock2']);
  assert.ok(!configOf(apiHermes).includes('byok-dock-mock2'));
  assert.ok(configOf(apiHermes).includes('byok-dock-mock:'));
  assert.equal(backups(apiHermes).length, beforeBackups + 2);
  assert.ok(!prune.text.includes(hubKey));

  await stopServe();
  const output = serve.stdout() + serve.stderr();
  for (const secret of [hubKey, KEY1, KEY2, PASSWORD]) {
    assert.ok(!output.includes(secret), 'в логах сервера не должно быть секретов');
  }
});

test('/api/hermes/sync без Hermes: 400, конфиг не создан, фрагмент в ответе', async () => {
  await stopServe();
  const empty = makeHermesDir({ configText: null, envText: null });
  const serve = startCliServe({
    home: byokHome,
    password: PASSWORD,
    extraEnv: { HERMES_HOME: empty },
  });
  activeServe = serve;
  const info = await serve.ready;
  const base = info.url;

  const preview = await requestJson(`${base}/api/hermes/preview`, { token: hubKey });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.available, false);
  assert.ok(preview.json.fragment.includes('providers:'));

  const sync = await requestJson(`${base}/api/hermes/sync`, { method: 'POST', token: hubKey });
  assert.equal(sync.status, 400);
  assert.match(sync.json.error.message, /Hermes не найден/);
  assert.ok(sync.json.fragment.includes('byok-dock-mock'));
  assert.deepEqual(fs.readdirSync(empty), [], 'в HERMES_HOME ничего не создано');
  assert.ok(!sync.text.includes(hubKey));

  await stopServe();
});
