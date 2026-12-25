import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildPublicAnalytics } from '../src/public-analytics.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import {
  MOCK_KEY,
  makeTempHome,
  removeDir,
  requestJson,
  startGateway,
  startMockProvider,
} from './helpers.mjs';

const PASSWORD = 'public-analytics-pass-123';
const PROMPT_MARKER = 'SECRET_PROMPT_MARKER_should_never_be_public_12345';

test('v0.11 public analytics: по умолчанию выключена; только агрегаты за период, без промптов/ключей/лишних полей', () => {
  const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
  const records = [
    { ts: '2026-12-25T10:00:00.000Z', requestId: 'req_1', keyId: 'key_secret_1', keyMask: 'byokdock_…abcd', keyLabel: 'Team secret key', model: 'alpha', provider: 'mock', prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, status: 'ok', prompt: PROMPT_MARKER, response: PROMPT_MARKER },
    { ts: '2026-12-24T10:00:00.000Z', requestId: 'req_2', keyId: 'key_secret_2', model: 'beta', provider: 'mock', prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, status: 'ok', prompt: PROMPT_MARKER },
    { ts: '2026-12-20T10:00:00.000Z', requestId: 'req_3', keyId: 'key_secret_3', model: 'alpha', provider: 'other', prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, status: 'error' },
    { ts: '2025-01-01T10:00:00.000Z', requestId: 'req_old', keyId: 'key_secret_old', model: 'old', provider: 'old', total_tokens: 9999, status: 'ok' },
  ];
  assert.equal(buildPublicAnalytics({ records, account: { displayName: 'Профиль' }, settings: { enabled: false, slug: 'pub_0123456789abcdef' }, nowMs }), null);

  const snapshot = buildPublicAnalytics({
    records,
    account: { displayName: 'Профиль', login: 'secret@example.invalid' },
    settings: { enabled: true, slug: 'pub_0123456789abcdef', include: { models: true, providers: true, days: true } },
    nowMs,
  });
  assert.equal(snapshot.label, 'Профиль');
  assert.equal(snapshot.periodDays, 30);
  assert.deepEqual(snapshot.totals, { requests: 3, promptTokens: 30, completionTokens: 15, totalTokens: 45, errors: 1 });
  assert.deepEqual(snapshot.byModel, [
    { model: 'beta', requests: 1, totalTokens: 30 },
    { model: 'alpha', requests: 2, totalTokens: 15 },
  ]);
  assert.deepEqual(snapshot.byProvider, [
    { provider: 'mock', requests: 2, totalTokens: 45 },
    { provider: 'other', requests: 1, totalTokens: 0 },
  ]);
  assert.deepEqual(snapshot.byDay.map((d) => d.date), ['2026-12-20', '2026-12-24', '2026-12-25']);
  const json = JSON.stringify(snapshot);
  for (const forbidden of [PROMPT_MARKER, 'key_secret', 'keyMask', 'byokdock_…', 'Team secret key', 'secret@example.invalid', 'prompt_tokens_record']) {
    assert.ok(!json.includes(forbidden), `в публичной аналитике не должно быть: ${forbidden}`);
  }

  const partial = buildPublicAnalytics({
    records,
    account: {},
    settings: { enabled: true, slug: 'pub_0123456789abcdef', include: { models: false, providers: true, days: false } },
    nowMs,
  });
  assert.equal('byModel' in partial, false);
  assert.equal('byDay' in partial, false);
  assert.ok(Array.isArray(partial.byProvider));
  assert.equal(partial.label, 'BYOK Dock');
});

test('v0.11 public analytics API: opt-in, slug, ротация, выключение, без утечек ключей/промптов/логина', async () => {
  const home = makeTempHome();
  const hubKey = generateHubKey();
  const mock = await startMockProvider({ key: MOCK_KEY, models: ['alpha'] });
  const gateway = await startGateway({
    config: { version: '0.11.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(hubKey),
    usageHome: home,
  });
  try {
    // Два запроса в ledger (обычный ответ mock-провайдера).
    for (let i = 0; i < 2; i += 1) {
      const chat = await requestJson(`${gateway.url}/v1/chat/completions`, {
        method: 'POST',
        token: hubKey,
        body: { model: 'mock/alpha', messages: [{ role: 'user', content: `${PROMPT_MARKER} ${i}` }] },
      });
      assert.equal(chat.status, 200);
    }

    const reg = await requestJson(`${gateway.url}/api/account/register`, {
      method: 'POST',
      body: { login: 'public.user@example.invalid', password: PASSWORD, displayName: 'Публичный профиль' },
    });
    assert.equal(reg.status, 201);
    const token = reg.json.token;

    // По умолчанию — выключено, пути нет.
    const initial = await requestJson(`${gateway.url}/api/account/public-analytics`, { token });
    assert.equal(initial.status, 200);
    assert.equal(initial.json.publicAnalytics.enabled, false);
    assert.equal(initial.json.publicAnalytics.slug, null);
    assert.equal(initial.json.publicAnalytics.path, null);
    assert.equal((await requestJson(`${gateway.url}/api/public/analytics/pub_0000000000000000`)).status, 404);

    // Включение только с сессией аккаунта; ключ хаба не подходит.
    assert.equal((await requestJson(`${gateway.url}/api/account/public-analytics`, { method: 'POST', token: hubKey, body: { enabled: true } })).status, 401);
    assert.equal((await requestJson(`${gateway.url}/api/account/public-analytics`, { method: 'POST', body: { enabled: true } })).status, 401);
    assert.equal((await requestJson(`${gateway.url}/api/account/public-analytics`, { method: 'POST', token, body: { enabled: 'yes' } })).status, 400);

    const enabled = await requestJson(`${gateway.url}/api/account/public-analytics`, { method: 'POST', token, body: { enabled: true } });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.json.publicAnalytics.enabled, true);
    assert.match(enabled.json.publicAnalytics.slug, /^pub_[0-9a-f]{16}$/);
    const slug = enabled.json.publicAnalytics.slug;
    assert.equal(enabled.json.publicAnalytics.path, `/api/public/analytics/${slug}`);

    // Публичный ответ без авторизации: только агрегаты.
    const pub = await requestJson(`${gateway.url}/api/public/analytics/${slug}`);
    assert.equal(pub.status, 200);
    assert.equal(pub.json.slug, slug);
    assert.equal(pub.json.label, 'Публичный профиль');
    assert.equal(pub.json.totals.requests, 2);
    assert.ok(pub.json.totals.totalTokens > 0);
    assert.equal(pub.json.totals.errors, 0);
    const alpha = pub.json.byModel.find((m) => m.model === 'alpha');
    assert.ok(alpha && alpha.requests === 2);
    const mockProvider = pub.json.byProvider.find((p) => p.provider === 'mock');
    assert.ok(mockProvider && mockProvider.requests === 2);
    assert.equal(pub.json.byDay.length, 1);
    for (const forbidden of [PROMPT_MARKER, hubKey, MOCK_KEY, PASSWORD, token, 'public.user@example.invalid', 'keyId', 'keyMask', 'keyLabel', 'deviceId', '"prompt"', '"response"', 'messages']) {
      assert.ok(!pub.text.includes(forbidden), `публичная аналитика не должна содержать: ${forbidden}`);
    }

    // Частичный opt-in: отключаем модели и дни — полей нет.
    const partial = await requestJson(`${gateway.url}/api/account/public-analytics`, { method: 'POST', token, body: { include: { models: false, days: false } } });
    assert.equal(partial.status, 200);
    assert.equal(partial.json.publicAnalytics.include.models, false);
    const pubPartial = await requestJson(`${gateway.url}/api/public/analytics/${slug}`);
    assert.equal('byModel' in pubPartial.json, false);
    assert.equal('byDay' in pubPartial.json, false);
    assert.ok(Array.isArray(pubPartial.json.byProvider));

    // Ротация slug: старый адрес больше не работает.
    const rotated = await requestJson(`${gateway.url}/api/account/public-analytics/rotate`, { method: 'POST', token });
    assert.equal(rotated.status, 200);
    const newSlug = rotated.json.publicAnalytics.slug;
    assert.notEqual(newSlug, slug);
    assert.equal((await requestJson(`${gateway.url}/api/public/analytics/${slug}`)).status, 404);
    assert.equal((await requestJson(`${gateway.url}/api/public/analytics/${newSlug}`)).status, 200);

    // Выключение — публичный адрес снова 404.
    const disabled = await requestJson(`${gateway.url}/api/account/public-analytics`, { method: 'POST', token, body: { enabled: false } });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.json.publicAnalytics.enabled, false);
    assert.equal(disabled.json.publicAnalytics.path, null);
    assert.equal((await requestJson(`${gateway.url}/api/public/analytics/${newSlug}`)).status, 404);

    // В файле аккаунтов нет пароля/токена; в ledger нет промпта.
    const accountsRaw = fs.readFileSync(`${home}/accounts.json`, 'utf8');
    assert.ok(!accountsRaw.includes(PASSWORD));
    assert.ok(!accountsRaw.includes(token));
    const ledgerDir = `${home}/usage`;
    for (const file of fs.readdirSync(ledgerDir)) {
      const content = fs.readFileSync(`${ledgerDir}/${file}`, 'utf8');
      assert.ok(!content.includes(PROMPT_MARKER), 'промпт не должен попадать в ledger');
      assert.ok(!content.includes(MOCK_KEY));
      assert.ok(!content.includes(hubKey));
    }
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});
