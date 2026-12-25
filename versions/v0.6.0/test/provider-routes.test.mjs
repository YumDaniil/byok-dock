import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import {
  MOCK_KEY,
  MOCK_SSE_FULL,
  requestJson,
  startGateway,
  startMockProvider,
} from './helpers.mjs';

const HUB_KEY = generateHubKey();
const SECOND_KEY = 'provider-routes-second-key-222';

let mock;
let gateway;

before(async () => {
  mock = await startMockProvider({
    key: MOCK_KEY,
    extraKeys: [SECOND_KEY],
    models: ['alpha', 'beta', 'org/alpha'],
  });
  const config = {
    version: '0.2.0',
    modelDisplayMode: 'prefix',
    providers: {
      mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha', 'org/alpha'] },
      mock2: { alias: 'mock2', baseUrl: mock.url, models: null },
    },
  };
  gateway = await startGateway({
    config,
    keys: { mock: MOCK_KEY, mock2: SECOND_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
  });
});

after(async () => {
  await gateway?.close();
  await mock?.close();
});

test('/p/<alias>: авторизация та же, без ключа 401, неизвестный alias 404', async () => {
  for (const path of ['/p/mock/v1/models', '/p/mock2/v1/models']) {
    assert.equal((await requestJson(`${gateway.url}${path}`)).status, 401, path);
    assert.equal((await requestJson(`${gateway.url}${path}`, { token: 'byokdock_wrong' })).status, 401, path);
  }
  assert.equal((await requestJson(`${gateway.url}/p/ghost/v1/models`, { token: HUB_KEY })).status, 404);
  assert.equal((await requestJson(`${gateway.url}/p/ghost/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: 'alpha', messages: [] },
  })).status, 404);
  assert.equal((await requestJson(`${gateway.url}/p/Bad%21/v1/models`, { token: HUB_KEY })).status, 404);
  assert.equal((await requestJson(`${gateway.url}/p/mock/v1/unknown`, { token: HUB_KEY })).status, 404);
});

test('/p/<alias>/v1/models: чистые upstream-ID только этого alias', async () => {
  const res = await requestJson(`${gateway.url}/p/mock/v1/models`, { token: HUB_KEY });
  assert.equal(res.status, 200);
  assert.equal(res.json.object, 'list');
  assert.deepEqual(res.json.data.map((m) => m.id), ['alpha', 'org/alpha']);
  for (const item of res.json.data) {
    assert.equal(item.object, 'model');
    assert.equal(item.owned_by, 'mock');
  }
  assert.ok(!res.json.data.some((m) => m.id.startsWith('mock/')));
  assert.ok(!res.json.data.some((m) => m.id.includes('[')));
  assert.ok(!res.text.includes(MOCK_KEY));

  const second = await requestJson(`${gateway.url}/p/mock2/v1/models`, { token: HUB_KEY });
  assert.equal(second.status, 200);
  assert.deepEqual(second.json.data.map((m) => m.id), ['alpha', 'beta', 'org/alpha']);
  assert.ok(mock.state.modelAuths.includes(`Bearer ${SECOND_KEY}`), 'mock2 должен сходить за моделями со своим ключом');
  assert.ok(!second.text.includes(SECOND_KEY));
});

test('/p/<alias>/v1/chat/completions: force-alias, чистая модель в upstream, один ключ хаба', async () => {
  const cases = [
    { path: '/p/mock/v1/chat/completions', model: 'alpha', upstream: 'alpha', key: MOCK_KEY },
    { path: '/p/mock/v1/chat/completions', model: 'mock/org/alpha', upstream: 'org/alpha', key: MOCK_KEY },
    { path: '/p/mock/v1/chat/completions', model: '[mock] Alpha (2)', upstream: 'org/alpha', key: MOCK_KEY },
    { path: '/p/mock2/v1/chat/completions', model: 'beta', upstream: 'beta', key: SECOND_KEY },
    { path: '/p/mock2/v1/chat/completions', model: 'mock2/alpha', upstream: 'alpha', key: SECOND_KEY },
  ];
  for (const item of cases) {
    const res = await requestJson(`${gateway.url}${item.path}`, {
      method: 'POST',
      token: HUB_KEY,
      body: { model: item.model, messages: [{ role: 'user', content: 'привет' }] },
    });
    assert.equal(res.status, 200, `${item.path} ${item.model}`);
    assert.equal(res.json.choices[0].message.content, 'Привет из мока');
    const upstream = mock.state.chatRequests.at(-1);
    assert.equal(upstream.body.model, item.upstream, `${item.path} ${item.model}`);
    assert.equal(upstream.headers.authorization, `Bearer ${item.key}`);
    assert.ok(!JSON.stringify(upstream.headers).includes(HUB_KEY));
  }
  assert.equal((await requestJson(`${gateway.url}/p/mock/v1/models`)).status, 401);
});

test('/p/<alias>: ошибки модели — 400/404 и без утечки ключей', async () => {
  const wrongProvider = await requestJson(`${gateway.url}/p/mock/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: '[mock2] Beta', messages: [] },
  });
  assert.equal(wrongProvider.status, 400);
  const unknownPrefixed = await requestJson(`${gateway.url}/p/mock/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: '[mock] Нет такой', messages: [] },
  });
  assert.equal(unknownPrefixed.status, 404);
  const badJson = await requestJson(`${gateway.url}/p/mock/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    rawBody: '{not json',
  });
  assert.equal(badJson.status, 400);
  const noModel = await requestJson(`${gateway.url}/p/mock/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { messages: [] },
  });
  assert.equal(noModel.status, 400);
  const wrongMethod = await requestJson(`${gateway.url}/p/mock/v1/chat/completions`, { token: HUB_KEY });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
});

test('/p/<alias>: SSE-стрим работает так же, как /v1', async () => {
  const response = await fetch(`${gateway.url}/p/mock2/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${HUB_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'alpha', stream: true, messages: [{ role: 'user', content: 'привет' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  assert.equal(await response.text(), MOCK_SSE_FULL);
  const upstream = mock.state.chatRequests.at(-1);
  assert.equal(upstream.body.model, 'alpha');
  assert.equal(upstream.body.stream, true);
  assert.equal(upstream.headers.authorization, `Bearer ${SECOND_KEY}`);
});
