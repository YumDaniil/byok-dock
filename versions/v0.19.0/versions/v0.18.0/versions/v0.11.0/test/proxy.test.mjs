import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { createLogger } from '../src/log.mjs';
import {
  MOCK_KEY,
  MOCK_SSE_CHUNKS,
  MOCK_SSE_FULL,
  getClosedPort,
  requestJson,
  sleep,
  startGateway,
  startMockProvider,
} from './helpers.mjs';

const HUB_KEY = generateHubKey();
const FIXED_KEY = 'sk-fixed-key-should-not-leak';
const PROMPT = 'СЕКРЕТНЫЙ_ПРОМПТ_12345';

let mock;
let slowModelsMock;
let errorModelsMock;
let gateway;
let logLines;

before(async () => {
  mock = await startMockProvider();
  slowModelsMock = await startMockProvider({ modelsDelayMs: 500 });
  errorModelsMock = await startMockProvider({ modelsError: true });
  const closedPort = await getClosedPort();

  const config = {
    version: '0.2.0',
    providers: {
      mock: { alias: 'mock', baseUrl: mock.url, models: null },
      fixed: { alias: 'fixed', baseUrl: 'http://127.0.0.1:1/v1', models: ['fix-1', 'fix-2'] },
      down: { alias: 'down', baseUrl: `http://127.0.0.1:${closedPort}/v1`, models: null },
      err: { alias: 'err', baseUrl: errorModelsMock.url, models: null },
      slowmodels: { alias: 'slowmodels', baseUrl: slowModelsMock.url, models: null },
    },
  };
  logLines = [];
  gateway = await startGateway({
    config,
    keys: { mock: MOCK_KEY, fixed: FIXED_KEY, err: MOCK_KEY, slowmodels: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    log: createLogger({ write: (line) => logLines.push(line) }),
    upstreamTimeoutMs: 800,
    modelsTimeoutMs: 250,
  });
});

after(async () => {
  await gateway?.close();
  await mock?.close();
  await slowModelsMock?.close();
  await errorModelsMock?.close();
});

test('proxy: /health без ключа и привязка только к 127.0.0.1', async () => {
  assert.equal(gateway.server.address().address, '127.0.0.1');
  const res = await requestJson(`${gateway.url}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true, version: '0.11.0' });
});

test('proxy: /v1/models — configured + upstream, ошибки провайдеров не роняют ответ', async () => {
  const res = await requestJson(`${gateway.url}/v1/models`, { token: HUB_KEY });
  assert.equal(res.status, 200);
  assert.equal(res.json.object, 'list');
  assert.deepEqual(
    res.json.data.map((m) => m.id),
    ['mock/alpha', 'mock/beta', 'fixed/fix-1', 'fixed/fix-2'],
  );
  for (const item of res.json.data) {
    assert.equal(item.object, 'model');
    assert.equal(item.owned_by, item.id.split('/')[0]);
  }
  assert.ok(mock.state.modelCalls >= 1, 'должен быть запрос к /models мока');
  assert.equal(mock.state.modelAuths.at(-1), `Bearer ${MOCK_KEY}`);
  assert.ok(!res.text.includes(MOCK_KEY));
  assert.ok(!res.text.includes(HUB_KEY));
  assert.ok(!res.text.includes(FIXED_KEY));
  // Неизвестный путь
  const unknown = await requestJson(`${gateway.url}/v1/nope`, { token: HUB_KEY });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.type, 'not_found_error');
  const rootUnknown = await requestJson(`${gateway.url}/nope`);
  assert.equal(rootUnknown.status, 404);
});

test('proxy: non-stream chat — модель, поля и ключ провайдера доходят как надо', async () => {
  const payload = {
    model: 'mock/alpha',
    messages: [{ role: 'user', content: PROMPT }],
    temperature: 0.2,
    extra: { keep: true },
    stream: false,
  };
  const res = await requestJson(`${gateway.url}/v1/chat/completions`, { method: 'POST', token: HUB_KEY, body: payload });
  assert.equal(res.status, 200);
  assert.equal(res.json.object, 'chat.completion');
  assert.equal(res.json.model, 'alpha');
  assert.equal(res.json.choices[0].message.content, 'Привет из мока');
  assert.ok(!res.text.includes(MOCK_KEY));

  const upstream = mock.state.chatRequests.at(-1);
  assert.ok(upstream);
  assert.equal(upstream.body.model, 'alpha');
  assert.equal(upstream.body.stream, false);
  assert.deepEqual(upstream.body.messages, payload.messages);
  assert.equal(upstream.body.temperature, 0.2);
  assert.deepEqual(upstream.body.extra, { keep: true });
  assert.equal(upstream.headers.authorization, `Bearer ${MOCK_KEY}`);
  assert.ok(!JSON.stringify(upstream.headers).includes(HUB_KEY));
});

test('proxy: вложенные «/» в модели передаются upstream как остаток после первого «/»', async () => {
  const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: 'mock/org/model-x', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.model, 'org/model-x');
  assert.equal(mock.state.chatRequests.at(-1).body.model, 'org/model-x');
});

test('proxy: ошибки валидации — 400/404 и понятный JSON', async () => {
  const cases = [
    { name: 'нет model', body: { messages: [] }, status: 400 },
    { name: 'без слэша', body: { model: 'alpha' }, status: 400 },
    { name: 'пустая модель после слэша', body: { model: 'mock/' }, status: 400 },
    { name: 'пустой alias', body: { model: '/alpha' }, status: 400 },
    { name: 'неизвестный alias', body: { model: 'ghost/alpha' }, status: 404 },
    { name: 'массив вместо объекта', body: [1, 2, 3], status: 400 },
  ];
  for (const item of cases) {
    const res = await requestJson(`${gateway.url}/v1/chat/completions`, { method: 'POST', token: HUB_KEY, body: item.body });
    assert.equal(res.status, item.status, item.name);
    assert.equal(typeof res.json.error.message, 'string', item.name);
    assert.equal(typeof res.json.error.type, 'string', item.name);
  }

  const badJson = await requestJson(`${gateway.url}/v1/chat/completions`, { method: 'POST', token: HUB_KEY, rawBody: '{not json' });
  assert.equal(badJson.status, 400);

  const empty = await requestJson(`${gateway.url}/v1/chat/completions`, { method: 'POST', token: HUB_KEY });
  assert.equal(empty.status, 400);

  const wrongMethod = await requestJson(`${gateway.url}/v1/chat/completions`, { method: 'GET', token: HUB_KEY });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
});

test('proxy: тело больше 2 МБ → 413, upstream не вызывается', async () => {
  const beforeCount = mock.state.chatRequests.length;
  const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024 + 100) }] },
  });
  assert.equal(res.status, 413);
  assert.equal(res.json.error.type, 'payload_too_large');
  assert.equal(mock.state.chatRequests.length, beforeCount);
});

test('proxy: ошибка upstream 429 — статус и JSON провайдера, ключ вырезан', async () => {
  const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: 'mock/http-429', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 429);
  assert.equal(res.json.error.type, 'rate_limit_error');
  assert.ok(res.json.error.message.includes('[REDACTED]'));
  assert.ok(!res.text.includes(MOCK_KEY));

  const streamErr = await requestJson(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: 'mock/http-429', stream: true, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(streamErr.status, 429);
  assert.equal(streamErr.json.error.type, 'rate_limit_error');
  assert.match(streamErr.headers.get('content-type'), /^application\/json/);
  assert.ok(!streamErr.text.includes(MOCK_KEY));
});

test('proxy: не-JSON ошибка upstream → 502 без HTML и ключа', async () => {
  const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: 'mock/html-500', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 502);
  assert.equal(res.json.error.type, 'upstream_error');
  assert.ok(!res.text.includes(MOCK_KEY));
  assert.ok(!res.text.includes('<html>'));
});

test('proxy: 5xx ошибка upstream → 502 с понятным JSON, ключ не раскрыт', async () => {
  for (const stream of [false, true]) {
    const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      token: HUB_KEY,
      body: { model: 'mock/http-500', stream, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(res.status, 502, `stream=${stream}`);
    assert.equal(res.json.error.type, 'upstream_error');
    assert.ok(!res.text.includes(MOCK_KEY));
  }
});

test('proxy: обрыв соединения с upstream → 502', async () => {
  const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: 'mock/network-error', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 502);
  assert.equal(res.json.error.type, 'upstream_error');
  assert.ok(!res.text.includes(MOCK_KEY));
});

test('proxy: таймаут upstream → 504 раньше, чем отвечает медленный провайдер', async () => {
  const started = Date.now();
  const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    token: HUB_KEY,
    body: { model: 'mock/slow', messages: [{ role: 'user', content: 'hi' }] },
  });
  const elapsed = Date.now() - started;
  assert.equal(res.status, 504);
  assert.equal(res.json.error.type, 'gateway_timeout');
  assert.ok(elapsed >= 650, `слишком быстро: ${elapsed} мс`);
  assert.ok(elapsed < 1400, `таймаут не сработал вовремя: ${elapsed} мс`);
});

test('proxy: SSE-стрим — заголовки, порядок и содержимое чанков, без полной буферизации', async () => {
  mock.state.streamFinished = false;
  mock.state.chatRequests.length = 0;
  const response = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${HUB_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mock/alpha', stream: true, messages: [{ role: 'user', content: PROMPT }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(response.headers.get('cache-control'), 'no-cache');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let all = '';
  let firstChunk = null;
  let finishedWhenFirstRead = null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    if (firstChunk === null) {
      firstChunk = text;
      finishedWhenFirstRead = mock.state.streamFinished;
    }
    all += text;
  }
  all += decoder.decode();

  assert.equal(all, MOCK_SSE_FULL);
  assert.ok(firstChunk.includes('"Hel"'));
  assert.equal(finishedWhenFirstRead, false, 'первый чанк должен прийти до завершения ответа upstream');
  assert.equal(mock.state.streamFinished, true);
  const upstream = mock.state.chatRequests.at(-1);
  assert.equal(upstream.body.stream, true);
  assert.equal(upstream.body.model, 'alpha');
});

test('proxy: обрыв клиента прерывает upstream-запрос', async () => {
  mock.state.aborted = 0;
  mock.state.slowFinished = false;
  const controller = new AbortController();
  const response = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${HUB_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mock/slow-stream', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.ok(new TextDecoder().decode(first.value).includes('first'));

  controller.abort();
  try {
    await reader.read();
  } catch {
    // ожидаемый AbortError
  }

  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && mock.state.aborted === 0) {
    await sleep(20);
  }
  assert.equal(mock.state.aborted, 1);
  assert.equal(mock.state.slowFinished, false);
  // Сервер продолжает работать
  assert.equal((await requestJson(`${gateway.url}/health`)).status, 200);
});

test('proxy: логи — только безопасные поля, без ключей и промптов', () => {
  const raw = logLines.join('\n');
  assert.ok(logLines.length >= 10);
  for (const secret of [HUB_KEY, MOCK_KEY, FIXED_KEY, PROMPT, 'Authorization', 'messages']) {
    assert.ok(!raw.includes(secret), `в логах найдено запрещённое значение: ${secret.slice(0, 12)}...`);
  }
  const allowed = ['alias', 'level', 'method', 'model', 'ms', 'path', 'status', 'time'];
  const entries = logLines.map((line) => JSON.parse(line));
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), allowed);
    assert.equal(typeof entry.time, 'string');
    assert.equal(typeof entry.method, 'string');
    assert.equal(typeof entry.path, 'string');
    assert.equal(typeof entry.status, 'number');
    assert.equal(typeof entry.ms, 'number');
    assert.ok(!entry.path.includes('?'), 'query-строка не должна попадать в лог');
  }
  const chatOk = entries.find(
    (e) => e.path === '/v1/chat/completions' && e.alias === 'mock' && e.model === 'alpha' && e.status === 200 && e.method === 'POST',
  );
  assert.ok(chatOk, 'должна быть запись об успешном chat-запросе с alias и моделью');
  assert.ok(entries.some((e) => e.path === '/v1/chat/completions' && e.status === 413));
  assert.ok(entries.some((e) => e.path === '/v1/chat/completions' && e.status === 504));
  assert.ok(entries.some((e) => e.path === '/v1/models' && e.status === 200));
});
