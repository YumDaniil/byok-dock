import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import {
  buildDisplayCatalog,
  humanizeModelName,
  parsePrefixedModel,
} from '../src/models.mjs';
import {
  MOCK_KEY,
  requestJson,
  startGateway,
  startMockProvider,
} from './helpers.mjs';

const HUB_KEY = generateHubKey();
const UPSTREAM_MODELS = ['deepseek/deepseek-v4.1-flash', 'alpha', 'org/alpha'];

let mock;
let prefixGateway;
let lazyGateway;
let plainGateway;
let authRecord;

function prefixConfig(extra = {}) {
  return {
    version: '0.2.0',
    modelDisplayMode: 'prefix',
    providers: {
      mock: { alias: 'mock', baseUrl: mock.url, models: null },
      dup: { alias: 'dup', baseUrl: mock.url, models: ['alpha', 'org/alpha'] },
      ...extra,
    },
  };
}

before(async () => {
  mock = await startMockProvider({
    models: UPSTREAM_MODELS,
    modelNames: { 'deepseek/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash' },
  });
  authRecord = createHubKeyRecord(HUB_KEY);
  const keys = { mock: MOCK_KEY, dup: MOCK_KEY };
  prefixGateway = await startGateway({ config: prefixConfig(), keys, authRecord });
  lazyGateway = await startGateway({
    config: {
      version: '0.2.0',
      modelDisplayMode: 'prefix',
      providers: { lazy: { alias: 'lazy', baseUrl: mock.url, models: null } },
    },
    keys: { lazy: MOCK_KEY },
    authRecord,
  });
  plainGateway = await startGateway({
    config: {
      version: '0.2.0',
      modelDisplayMode: 'plain',
      providers: { mock: { alias: 'mock', baseUrl: mock.url, models: null } },
    },
    keys: { mock: MOCK_KEY },
    authRecord,
  });
});

after(async () => {
  await prefixGateway?.close();
  await lazyGateway?.close();
  await plainGateway?.close();
  await mock?.close();
});

test('models: humanizeModelName, parsePrefixedModel, buildDisplayCatalog', () => {
  assert.equal(humanizeModelName('deepseek/deepseek-v4.1-flash'), 'DeepSeek V4.1 Flash');
  assert.equal(humanizeModelName('alpha'), 'Alpha');
  assert.equal(humanizeModelName('org/model_x'), 'Model X');
  assert.equal(humanizeModelName('gpt-4o'), 'GPT 4o');
  assert.equal(humanizeModelName('llama-3.1-70b'), 'Llama 3.1 70b');

  assert.deepEqual(parsePrefixedModel('[commandcode] DeepSeek V4.1 Flash'), {
    alias: 'commandcode',
    displayName: 'DeepSeek V4.1 Flash',
  });
  assert.equal(parsePrefixedModel('alias/model'), null);
  assert.equal(parsePrefixedModel('[mock]'), null);
  assert.equal(parsePrefixedModel('[mock]   '), null);

  const groups = [
    { alias: 'a', entries: [{ id: 'alpha', name: null }, { id: 'org/alpha', name: null }] },
    { alias: 'b', entries: [{ id: 'beta', name: 'Beta Custom' }] },
  ];
  assert.deepEqual(buildDisplayCatalog(groups, 'plain').map((e) => e.id), ['a/alpha', 'a/org/alpha', 'b/beta']);
  assert.deepEqual(
    buildDisplayCatalog(groups, 'prefix').map((e) => e.id),
    ['[a] Alpha', '[a] Alpha (2)', '[b] Beta Custom'],
  );
});

test('models: prefix /v1/models — human name из /models, иначе из ID, дубликаты с (2)', async () => {
  const res = await requestJson(`${prefixGateway.url}/v1/models`, { token: HUB_KEY });
  assert.equal(res.status, 200);
  assert.equal(res.json.object, 'list');
  assert.deepEqual(
    res.json.data.map((m) => m.id),
    [
      '[mock] DeepSeek V4.1 Flash',
      '[mock] Alpha',
      '[mock] Alpha (2)',
      '[dup] Alpha',
      '[dup] Alpha (2)',
    ],
  );
  assert.deepEqual(res.json.data.map((m) => m.owned_by), ['mock', 'mock', 'mock', 'dup', 'dup']);
  for (const item of res.json.data) {
    assert.equal(item.object, 'model');
  }
  assert.ok(!res.text.includes(MOCK_KEY));
});

test('models: prefix chat — отображаемый ID доходит до нужной модели; alias/model тоже работает', async () => {
  const cases = [
    { id: '[mock] DeepSeek V4.1 Flash', upstream: 'deepseek/deepseek-v4.1-flash' },
    { id: '[mock] Alpha (2)', upstream: 'org/alpha' },
    { id: '[dup] Alpha', upstream: 'alpha' },
    { id: '[dup] Alpha (2)', upstream: 'org/alpha' },
    { id: 'mock/alpha', upstream: 'alpha' },
    { id: 'dup/org/alpha', upstream: 'org/alpha' },
  ];
  for (const item of cases) {
    const res = await requestJson(`${prefixGateway.url}/v1/chat/completions`, {
      method: 'POST',
      token: HUB_KEY,
      body: { model: item.id, messages: [{ role: 'user', content: 'привет' }] },
    });
    assert.equal(res.status, 200, item.id);
    assert.equal(res.json.choices[0].message.content, 'Привет из мока');
    assert.equal(mock.state.chatRequests.at(-1).body.model, item.upstream, item.id);
    assert.equal(mock.state.chatRequests.at(-1).headers.authorization, `Bearer ${MOCK_KEY}`);
  }
});

test('models: prefix chat — неизвестный/некорректный ID даёт понятную 400/404', async () => {
  const cases = [
    { model: '[mock] Нет такой', status: 404 },
    { model: '[ghost] Alpha', status: 404 },
    { model: '[mock', status: 400 },
    { model: '[mock]', status: 400 },
    { model: 'alpha', status: 400 },
  ];
  for (const item of cases) {
    const res = await requestJson(`${prefixGateway.url}/v1/chat/completions`, {
      method: 'POST',
      token: HUB_KEY,
      body: { model: item.model, messages: [{ role: 'user', content: 'привет' }] },
    });
    assert.equal(res.status, item.status, item.model);
    assert.equal(typeof res.json.error.message, 'string');
    assert.equal(typeof res.json.error.type, 'string');
  }
  assert.equal((await requestJson(`${prefixGateway.url}/v1/models`)).status, 401);
});

test('models: prefix chat без предварительного /v1/models строит каталог сам', async () => {
  const res = await requestJson(`${lazyGateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: '[lazy] DeepSeek V4.1 Flash', messages: [{ role: 'user', content: 'привет' }] },
  });
  assert.equal(res.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).body.model, 'deepseek/deepseek-v4.1-flash');
  const models = await requestJson(`${lazyGateway.url}/v1/models`, { token: HUB_KEY });
  assert.deepEqual(
    models.json.data.map((m) => m.id),
    ['[lazy] DeepSeek V4.1 Flash', '[lazy] Alpha', '[lazy] Alpha (2)'],
  );
});

test('models: plain — /v1/models как в v0.1; chat принимает и alias/model, и [alias] Название', async () => {
  const models = await requestJson(`${plainGateway.url}/v1/models`, { token: HUB_KEY });
  assert.equal(models.status, 200);
  assert.deepEqual(
    models.json.data.map((m) => m.id),
    ['mock/deepseek/deepseek-v4.1-flash', 'mock/alpha', 'mock/org/alpha'],
  );

  const plain = await requestJson(`${plainGateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'привет' }] },
  });
  assert.equal(plain.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).body.model, 'alpha');

  const prefixed = await requestJson(`${plainGateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: '[mock] DeepSeek V4.1 Flash', messages: [{ role: 'user', content: 'привет' }] },
  });
  assert.equal(prefixed.status, 200);
  assert.equal(mock.state.chatRequests.at(-1).body.model, 'deepseek/deepseek-v4.1-flash');
});
