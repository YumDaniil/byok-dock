import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { configPath, vaultPath, loadConfig } from '../src/config.mjs';
import { readVaultFile, vaultKeys } from '../src/vault.mjs';
import { createRuntime, RuntimeError } from '../src/runtime.mjs';
import { maskSecret } from '../src/providers.mjs';
import {
  makeTempHome,
  removeDir,
  requestJson,
  runCli,
  startCliServe,
  startMockProvider,
} from './helpers.mjs';

const PASSWORD = 'runtime-парольная-фраза-2026';
const KEY1 = 'runtime-provider-key-one-111';
const KEY2 = 'runtime-provider-key-two-222';
const KEY3 = 'runtime-provider-key-three-333';

let mock;
let unitHome;
let unitHubKey;
let apiHome;
let apiHubKey;
let emptyHermes;
let activeServe = null;

async function initHome() {
  const home = makeTempHome('byokdock-runtime-');
  const res = await runCli(['init'], {
    env: {
      BYOKDOCK_HOME: home,
      BYOKDOCK_TEST_MODE: '1',
      BYOKDOCK_TEST_PASSWORD: PASSWORD,
    },
  });
  assert.equal(res.code, 0, res.stderr);
  const found = [...res.stdout.matchAll(/byokdock_[A-Za-z0-9_-]{43}/g)].map((m) => m[0]);
  assert.equal(found.length, 1);
  return { home, hubKey: found[0] };
}

function makeRuntime(home) {
  const config = loadConfig(home);
  const data = readVaultFile(vaultPath(home), PASSWORD);
  const keys = vaultKeys(data);
  return createRuntime({ home, password: PASSWORD, config, keys, vaultData: data });
}

function filesText(home) {
  return fs.readFileSync(configPath(home), 'utf8') + fs.readFileSync(vaultPath(home), 'utf8');
}

async function stopServe() {
  if (!activeServe) return;
  const current = activeServe;
  activeServe = null;
  await current.stop();
}

before(async () => {
  mock = await startMockProvider({ key: KEY1, extraKeys: [KEY2, KEY3] });
  const unit = await initHome();
  unitHome = unit.home;
  unitHubKey = unit.hubKey;
  const api = await initHome();
  apiHome = api.home;
  apiHubKey = api.hubKey;
  emptyHermes = makeTempHome('byokdock-hermes-empty-');
});

after(async () => {
  await stopServe();
  if (mock) await mock.close();
  for (const dir of [unitHome, apiHome, emptyHermes]) {
    if (dir) removeDir(dir);
  }
});

test('runtime: add/list/remove, маска ключа, шифрование и горячие keys/config', async () => {
  const runtime = makeRuntime(unitHome);
  assert.deepEqual(runtime.listProviders(), []);
  assert.equal(unitHubKey.startsWith('byokdock_'), true);

  const added = runtime.addProvider({
    alias: 'one',
    baseUrl: `${mock.url}/`,
    models: 'alpha, beta',
    apiKey: KEY1,
  });
  assert.equal(added.alias, 'one');
  assert.equal(added.baseUrl, mock.url);
  assert.deepEqual(added.models, ['alpha', 'beta']);
  assert.equal(added.hasKey, true);
  assert.equal(added.keyMask, maskSecret(KEY1));
  assert.ok(!JSON.stringify(added).includes(KEY1));
  assert.equal(typeof added.createdAt, 'string');

  assert.equal(runtime.config.providers.one.alias, 'one');
  assert.equal(runtime.keys.one, KEY1);
  assert.equal(runtime.vaultData.keys.one, KEY1);
  const onDisk = JSON.parse(fs.readFileSync(configPath(unitHome), 'utf8'));
  assert.equal(onDisk.providers.one.baseUrl, mock.url);
  assert.equal(readVaultFile(vaultPath(unitHome), PASSWORD).keys.one, KEY1);
  assert.ok(!filesText(unitHome).includes(KEY1), 'ключ не должен лежать открытым текстом');
  assert.ok(!filesText(unitHome).includes(PASSWORD));

  // Второй alias на того же провайдера — свой ключ; горячее добавление.
  const second = runtime.addProvider({ alias: 'two', baseUrl: mock.url, apiKey: KEY2 });
  assert.equal(second.models, null);
  assert.equal(runtime.keys.two, KEY2);
  const models = await runtime.providerModels('two');
  assert.deepEqual(models, ['alpha', 'beta']);
  assert.ok(mock.state.modelAuths.includes(`Bearer ${KEY2}`), 'должен сходить за моделями с ключом two');
  assert.deepEqual(await runtime.providerModels('one'), ['alpha', 'beta']);

  assert.throws(
    () => runtime.addProvider({ alias: 'one', baseUrl: mock.url, apiKey: KEY1 }),
    (err) => err instanceof RuntimeError && err.status === 409,
  );
  assert.throws(
    () => runtime.addProvider({ alias: 'Bad!', baseUrl: mock.url, apiKey: KEY1 }),
    (err) => err instanceof RuntimeError && err.status === 400,
  );
  assert.throws(
    () => runtime.addProvider({ alias: 'badurl', baseUrl: 'ftp://127.0.0.1/v1', apiKey: KEY1 }),
    (err) => err instanceof RuntimeError && err.status === 400,
  );
  assert.throws(
    () => runtime.addProvider({ alias: 'nokey', baseUrl: mock.url, apiKey: '   ' }),
    (err) => err instanceof RuntimeError && err.status === 400,
  );
  assert.deepEqual(runtime.listProviders().map((p) => p.alias), ['one', 'two']);

  const removed = runtime.removeProvider('one');
  assert.deepEqual(removed, { alias: 'one' });
  assert.equal(Object.hasOwn(runtime.keys, 'one'), false);
  assert.equal(Object.hasOwn(runtime.config.providers, 'one'), false);
  assert.equal(Object.hasOwn(readVaultFile(vaultPath(unitHome), PASSWORD).keys, 'one'), false);
  assert.ok(!filesText(unitHome).includes(KEY1));
  assert.throws(
    () => runtime.removeProvider('one'),
    (err) => err instanceof RuntimeError && err.status === 404,
  );
  await assert.rejects(() => runtime.providerModels('one'), (err) => err instanceof RuntimeError && err.status === 404);

  runtime.removeProvider('two');
  assert.deepEqual(runtime.listProviders(), []);
});

test('runtime: ошибка записи откатывает память и файлы', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('под root chmod не запрещает запись');
    return;
  }
  const runtime = makeRuntime(unitHome);
  assert.deepEqual(runtime.listProviders(), []);
  const configBefore = fs.readFileSync(configPath(unitHome));
  const vaultBefore = fs.readFileSync(vaultPath(unitHome));
  fs.chmodSync(unitHome, 0o500);
  try {
    assert.throws(
      () => runtime.addProvider({ alias: 'locked', baseUrl: mock.url, models: ['alpha'], apiKey: KEY1 }),
      (err) => err instanceof RuntimeError && err.status === 500 && /Не удалось сохранить/.test(err.message),
    );
    assert.deepEqual(runtime.listProviders(), []);
    assert.equal(Object.hasOwn(runtime.keys, 'locked'), false);
    assert.equal(Object.hasOwn(runtime.config.providers, 'locked'), false);
    assert.ok(configBefore.equals(fs.readFileSync(configPath(unitHome))), 'config.json не должен измениться');
    assert.ok(vaultBefore.equals(fs.readFileSync(vaultPath(unitHome))), 'vault.enc не должен измениться');
  } finally {
    fs.chmodSync(unitHome, 0o700);
  }
});

test('api: /api/* требует ключ хаба, summary/providers/settings/models работают', async () => {
  const serve = startCliServe({ home: apiHome, password: PASSWORD, extraEnv: { HERMES_HOME: emptyHermes } });
  activeServe = serve;
  const info = await serve.ready;
  const base = info.url;

  for (const path of ['/api/summary', '/api/providers', '/api/models', '/api/settings', '/api/hermes/preview']) {
    const noAuth = await requestJson(`${base}${path}`);
    assert.equal(noAuth.status, 401, path);
    const wrong = await requestJson(`${base}${path}`, { token: 'byokdock_wrong' });
    assert.equal(wrong.status, 401, path);
  }

  const summary = await requestJson(`${base}/api/summary`, { token: apiHubKey });
  assert.equal(summary.status, 200);
  assert.equal(summary.json.version, '0.10.0');
  assert.equal(summary.json.providers, 0);
  assert.equal(summary.json.models, 0);
  assert.equal(summary.json.modelDisplayMode, 'plain');
  assert.equal(summary.json.hermes.available, false);
  assert.equal(summary.json.hermes.synced, false);
  assert.ok(!summary.text.includes(apiHubKey));

  const initial = await requestJson(`${base}/api/providers`, { token: apiHubKey });
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json, { providers: [] });

  const configBefore = fs.readFileSync(configPath(apiHome));
  const vaultBefore = fs.readFileSync(vaultPath(apiHome));
  const invalid = [
    { alias: 'Bad!', baseUrl: mock.url, apiKey: KEY1 },
    { alias: 'mock', baseUrl: 'ftp://127.0.0.1/v1', apiKey: KEY1 },
    { alias: 'mock', baseUrl: mock.url, apiKey: '' },
    { alias: 'mock', baseUrl: mock.url, models: [1, 2], apiKey: KEY1 },
  ];
  for (const body of invalid) {
    const res = await requestJson(`${base}/api/providers`, { method: 'POST', token: apiHubKey, body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(typeof res.json.error.message, 'string');
  }
  const arrayBody = await requestJson(`${base}/api/providers`, { method: 'POST', token: apiHubKey, body: [1, 2] });
  assert.equal(arrayBody.status, 400);
  assert.ok(configBefore.equals(fs.readFileSync(configPath(apiHome))), 'неудачный POST не меняет config.json');
  assert.ok(vaultBefore.equals(fs.readFileSync(vaultPath(apiHome))), 'неудачный POST не меняет vault.enc');

  const created = await requestJson(`${base}/api/providers`, {
    method: 'POST',
    token: apiHubKey,
    body: { alias: 'mock', baseUrl: mock.url, models: ['alpha', 'beta'], apiKey: KEY1 },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.provider.alias, 'mock');
  assert.equal(created.json.provider.keyMask, maskSecret(KEY1));
  assert.equal(created.json.provider.hasKey, true);
  assert.ok(!created.text.includes(KEY1));
  assert.ok(!created.text.includes(apiHubKey));
  assert.ok(!filesText(apiHome).includes(KEY1));

  // Горячее применение: /v1/models и чат видят провайдера без перезапуска.
  const models1 = await requestJson(`${base}/v1/models`, { token: apiHubKey });
  assert.equal(models1.status, 200);
  assert.deepEqual(models1.json.data.map((m) => m.id), ['mock/alpha', 'mock/beta']);
  const chat1 = await requestJson(`${base}/v1/chat/completions`, {
    method: 'POST',
    token: apiHubKey,
    body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'привет' }] },
  });
  assert.equal(chat1.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).headers.authorization, `Bearer ${KEY1}`);

  const created2 = await requestJson(`${base}/api/providers`, {
    method: 'POST',
    token: apiHubKey,
    body: { alias: 'mock2', baseUrl: mock.url, apiKey: KEY2 },
  });
  assert.equal(created2.status, 201);
  assert.equal(created2.json.provider.models, null);
  const models2 = await requestJson(`${base}/v1/models`, { token: apiHubKey });
  assert.deepEqual(
    models2.json.data.map((m) => m.id),
    ['mock/alpha', 'mock/beta', 'mock2/alpha', 'mock2/beta'],
  );
  const chat2 = await requestJson(`${base}/v1/chat/completions`, {
    method: 'POST',
    token: apiHubKey,
    body: { model: 'mock2/beta', messages: [{ role: 'user', content: 'привет' }] },
  });
  assert.equal(chat2.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).headers.authorization, `Bearer ${KEY2}`);

  const dup = await requestJson(`${base}/api/providers`, {
    method: 'POST',
    token: apiHubKey,
    body: { alias: 'mock', baseUrl: mock.url, apiKey: KEY1 },
  });
  assert.equal(dup.status, 409);

  const list = await requestJson(`${base}/api/providers`, { token: apiHubKey });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.providers.map((p) => p.alias), ['mock', 'mock2']);
  for (const provider of list.json.providers) {
    assert.ok(provider.keyMask);
    assert.notEqual(provider.keyMask, KEY1);
    assert.notEqual(provider.keyMask, KEY2);
  }
  assert.ok(!list.text.includes(KEY1));
  assert.ok(!list.text.includes(KEY2));

  const apiModels = await requestJson(`${base}/api/models`, { token: apiHubKey });
  assert.equal(apiModels.status, 200);
  assert.equal(apiModels.json.modelDisplayMode, 'plain');
  assert.deepEqual(apiModels.json.groups.map((g) => g.alias), ['mock', 'mock2']);
  const mockGroup = apiModels.json.groups.find((g) => g.alias === 'mock');
  assert.deepEqual(mockGroup.models[0], {
    upstreamModel: 'alpha',
    name: 'Alpha',
    id: 'mock/alpha',
    displayId: '[mock] Alpha',
  });

  const summary2 = await requestJson(`${base}/api/summary`, { token: apiHubKey });
  assert.equal(summary2.json.providers, 2);
  assert.equal(summary2.json.models, 4);

  const settings = await requestJson(`${base}/api/settings`, { token: apiHubKey });
  assert.equal(settings.status, 200);
  assert.deepEqual(settings.json, { modelDisplayMode: 'plain' });
  const badSettings = await requestJson(`${base}/api/settings`, {
    method: 'POST',
    token: apiHubKey,
    body: { modelDisplayMode: 'fancy' },
  });
  assert.equal(badSettings.status, 400);
  const noSetting = await requestJson(`${base}/api/settings`, {
    method: 'POST',
    token: apiHubKey,
    body: { theme: 'dark' },
  });
  assert.equal(noSetting.status, 400);
  const prefix = await requestJson(`${base}/api/settings`, {
    method: 'POST',
    token: apiHubKey,
    body: { modelDisplayMode: 'prefix' },
  });
  assert.equal(prefix.status, 200);
  assert.deepEqual(prefix.json, { modelDisplayMode: 'prefix' });
  assert.equal(JSON.parse(fs.readFileSync(configPath(apiHome), 'utf8')).modelDisplayMode, 'prefix');

  const prefixedModels = await requestJson(`${base}/v1/models`, { token: apiHubKey });
  assert.deepEqual(
    prefixedModels.json.data.map((m) => m.id),
    ['[mock] Alpha', '[mock] Beta', '[mock2] Alpha', '[mock2] Beta'],
  );
  const prefixedChat = await requestJson(`${base}/v1/chat/completions`, {
    method: 'POST',
    token: apiHubKey,
    body: { model: '[mock] Alpha', messages: [{ role: 'user', content: 'привет' }] },
  });
  assert.equal(prefixedChat.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).body.model, 'alpha');
  const plainChat = await requestJson(`${base}/v1/chat/completions`, {
    method: 'POST',
    token: apiHubKey,
    body: { model: 'mock/beta', messages: [{ role: 'user', content: 'привет' }] },
  });
  assert.equal(plainChat.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).body.model, 'beta');

  const back = await requestJson(`${base}/api/settings`, {
    method: 'POST',
    token: apiHubKey,
    body: { modelDisplayMode: 'plain' },
  });
  assert.equal(back.status, 200);
  const plainModels = await requestJson(`${base}/v1/models`, { token: apiHubKey });
  assert.deepEqual(
    plainModels.json.data.map((m) => m.id),
    ['mock/alpha', 'mock/beta', 'mock2/alpha', 'mock2/beta'],
  );

  const wrongMethod = await requestJson(`${base}/api/providers`, { method: 'DELETE', token: apiHubKey });
  assert.equal(wrongMethod.status, 405);
});

test('api: CLI provider add при запущенном serve применяется без перезапуска; DELETE удаляет', async () => {
  const serve = activeServe;
  assert.ok(serve, 'serve должен быть запущен предыдущим тестом');
  const info = await serve.ready;
  const base = info.url;

  const added = await runCli(
    ['provider', 'add', 'cliadd', '--base-url', mock.url, '--models', 'alpha'],
    {
      env: {
        BYOKDOCK_HOME: apiHome,
        BYOKDOCK_TEST_MODE: '1',
        BYOKDOCK_TEST_PASSWORD: PASSWORD,
        BYOKDOCK_TEST_PROVIDER_KEY: KEY3,
      },
    },
  );
  assert.equal(added.code, 0, added.stderr);

  const list = await requestJson(`${base}/api/providers`, { token: apiHubKey });
  assert.deepEqual(list.json.providers.map((p) => p.alias), ['mock', 'mock2', 'cliadd']);
  const models = await requestJson(`${base}/v1/models`, { token: apiHubKey });
  assert.ok(models.json.data.some((m) => m.id === 'cliadd/alpha'), 'CLI add должен быть виден без перезапуска');
  const chat = await requestJson(`${base}/v1/chat/completions`, {
    method: 'POST',
    token: apiHubKey,
    body: { model: 'cliadd/alpha', messages: [{ role: 'user', content: 'привет' }] },
  });
  assert.equal(chat.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).headers.authorization, `Bearer ${KEY3}`);

  const removed = await requestJson(`${base}/api/providers/mock2`, { method: 'DELETE', token: apiHubKey });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json, { removed: 'mock2' });
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(configPath(apiHome), 'utf8')).providers, 'mock2'), false);
  assert.equal(Object.hasOwn(readVaultFile(vaultPath(apiHome), PASSWORD).keys, 'mock2'), false);
  assert.ok(!filesText(apiHome).includes(KEY2));
  const modelsAfter = await requestJson(`${base}/v1/models`, { token: apiHubKey });
  assert.deepEqual(modelsAfter.json.data.map((m) => m.id), ['mock/alpha', 'mock/beta', 'cliadd/alpha']);
  const removedAgain = await requestJson(`${base}/api/providers/mock2`, { method: 'DELETE', token: apiHubKey });
  assert.equal(removedAgain.status, 404);
  const badDelete = await requestJson(`${base}/api/providers/Bad%21`, { method: 'DELETE', token: apiHubKey });
  assert.equal(badDelete.status, 400);

  const summary = await requestJson(`${base}/api/summary`, { token: apiHubKey });
  assert.equal(summary.json.providers, 2);
  assert.equal(summary.json.models, 3);

  await stopServe();
  const output = serve.stdout() + serve.stderr();
  for (const secret of [apiHubKey, unitHubKey, KEY1, KEY2, KEY3, PASSWORD]) {
    assert.ok(!output.includes(secret), 'в логах сервера не должно быть секретов');
  }
});
