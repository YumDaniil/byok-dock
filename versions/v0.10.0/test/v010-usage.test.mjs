import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import {
  MOCK_SSE_FULL,
  makeTempHome,
  parseLogLines,
  removeDir,
  requestJson,
  startGateway,
  startMockProvider,
} from './helpers.mjs';
import {
  UsageLedger,
  buildUsageRecord,
  createSseUsageParser,
  estimatePromptTokens,
  estimateTokensFromText,
  extractUsageFromResponse,
  maskByokKey,
  sanitizeUsageRecord,
} from '../src/usage-ledger.mjs';
import { buildUsageReport, buildSeries, parseUsageRange } from '../src/usage-report.mjs';

const HUB_KEY = generateHubKey();
const MOCK_KEY = 'sk-moc...in10';
const PROMPT_SECRET = 'СЕКРЕТНЫЙ_ПРОМПТ_НЕ_ДОЛЖЕН_БЫТЬ_В_LEDGER_4242';

function readLedgerFiles(home) {
  const dir = path.join(home, 'usage');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    out.push({ name, text: fs.readFileSync(path.join(dir, name), 'utf8') });
  }
  return out;
}

function readLedgerRecords(home) {
  return readLedgerFiles(home).flatMap((file) => file.text.split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

test('v0.10 usage: ledger пишет JSONL с id/маской ключа, без промптов и секретов; поля только из белого списка', () => {
  const home = makeTempHome('byokdock-usage-');
  const now = Date.parse('2026-12-25T10:00:00.000Z');
  try {
    const ledger = new UsageLedger({ home, now: () => now });
    const record = ledger.record({
      at: now,
      requestId: 'req_0123456789abcdef',
      keyId: 'key_0123456789abcdef',
      keyType: 'team',
      keyLabel: 'Общий ключ',
      keyMask: 'byokdock_…abcd',
      deviceId: null,
      deviceName: null,
      teamId: 'team_1234',
      alias: 'mock',
      model: 'alpha',
      promptTokens: 12,
      completionTokens: 8,
      totalTokens: 20,
      estimated: false,
      extra: 'ignored',
      prompt: PROMPT_SECRET,
      response: PROMPT_SECRET,
    });
    assert.equal(record.total_tokens, 20);
    assert.equal(record.estimated, false);
    assert.equal(record.prompt_tokens, 12);
    assert.equal(record.completion_tokens, 8);
    assert.equal('extra' in record, false);
    assert.equal('prompt' in record, false);
    assert.equal('response' in record, false);
    // Сумма поддерживается согласованной.
    const fixed = buildUsageRecord({
      at: now,
      requestId: 'req_aaaaaaaaaaaaaaaa',
      keyId: 'hub',
      keyType: 'hub',
      promptTokens: 5,
      completionTokens: 7,
      totalTokens: 3,
    });
    assert.equal(fixed.total_tokens, 12);

    const files = readLedgerFiles(home);
    assert.equal(files.length, 1);
    assert.match(files[0].name, /^usage-2026-12-25\.jsonl$/);
    assert.ok(!files[0].text.includes(PROMPT_SECRET), 'промпт не должен попадать в ledger');
    assert.ok(!files[0].text.includes(HUB_KEY), 'ключ хаба не должен попадать в ledger');
    assert.equal(files[0].text.includes('keyHash'), false);
    assert.equal(fs.statSync(path.join(home, 'usage')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(home, 'usage', files[0].name)).mode & 0o777, 0o600);

    // Перезапуск: новый экземпляр читает те же записи с диска.
    const reloaded = new UsageLedger({ home, now: () => now });
    assert.equal(reloaded.all().length, 1);
    assert.equal(reloaded.all()[0].requestId, 'req_0123456789abcdef');
    assert.equal(reloaded.totalTokens('key_0123456789abcdef', now - 1000, now + 1000), 20);

    // Повреждённая строка пропускается, остальные читаются.
    const file = path.join(home, 'usage', files[0].name);
    fs.appendFileSync(file, '{not json}\n');
    const again = new UsageLedger({ home, now: () => now });
    assert.equal(again.all().length, 1);
  } finally {
    removeDir(home);
  }
});

test('v0.10 usage: ротация по размеру, retention 90 дней, маска ключа и оценка токенов', () => {
  const home = makeTempHome('byokdock-usage-rot-');
  const now = Date.parse('2026-03-01T12:00:00.000Z');
  try {
    const ledger = new UsageLedger({ home, now: () => now, maxFileBytes: 350, retentionDays: 90 });
    ledger.record({
      at: Date.parse('2025-11-01T10:00:00.000Z'),
      requestId: 'req_oldoldoldoldold01',
      keyId: 'hub',
      keyType: 'hub',
      alias: 'mock',
      model: 'old',
      promptTokens: 1,
      completionTokens: 1,
    });
    for (let i = 0; i < 5; i += 1) {
      ledger.record({
        at: now,
        requestId: `req_newnewnewnewnew0${i}`,
        keyId: 'hub',
        keyType: 'hub',
        alias: 'mock',
        model: 'alpha',
        promptTokens: 10,
        completionTokens: 5,
      });
    }
    ledger.all(); // ленивый prune при чтении
    const files = readLedgerFiles(home);
    assert.ok(files.length >= 2, 'должна быть ротация по размеру');
    assert.ok(files.some((file) => /^usage-2026-03-01-\d+\.jsonl$/.test(file.name)));
    assert.equal(files.some((file) => file.name === 'usage-2025-11-01.jsonl'), false, 'старый файл удалён retention');
    const records = readLedgerRecords(home);
    assert.equal(records.length, 5);
    assert.equal(records.every((r) => r.ts.startsWith('2026-03-01')), true);

    assert.equal(maskByokKey('byokdock_abcdefghijklmnopqrstuvwxyz0123456789ABCD'), 'byokdock_…ABCD');
    assert.equal(maskByokKey('x'), '…');

    assert.equal(estimateTokensFromText(''), 0);
    assert.ok(estimateTokensFromText('hello world hello world') >= 4);
    assert.ok(estimateTokensFromText('Привет мир, это проверка оценки токенов') >= 4);
    const promptTokens = estimatePromptTokens({
      messages: [
        { role: 'system', content: 'Ты помощник' },
        { role: 'user', content: [{ type: 'text', text: PROMPT_SECRET }] },
      ],
    });
    assert.ok(promptTokens > 0);

    assert.deepEqual(
      extractUsageFromResponse({ usage: { prompt_tokens: 3, completion_tokens: 4 } }),
      { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    );
    assert.deepEqual(
      extractUsageFromResponse({ usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } }),
      { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    );
    assert.equal(extractUsageFromResponse({ id: 'x' }), null);
  } finally {
    removeDir(home);
  }
});

test('v0.10 usage: SSE-парсер читает финальный usage-chunk и текст для оценки; битые строки игнорирует', () => {
  const parser = createSseUsageParser();
  parser.feed('data: {"choices":[{"index":0,"delta":{"content":"При"}}]}\n\ndata: {"choices":[{"index":0,"delta":{"content":"вет"}}]}\n\n');
  parser.feed('data: not-json\n\n');
  parser.feed('data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":4,"total_tokens":13}}\n\ndata: [DONE]\n\n');
  const done = parser.end();
  assert.deepEqual(done.usage, { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 });
  assert.equal(done.completionText, 'Привет');

  const noUsage = createSseUsageParser();
  noUsage.feed('data: {"choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n');
  const finished = noUsage.end();
  assert.equal(finished.usage, null);
  assert.equal(finished.completionText, 'Hi');

  // Санитизация: неизвестный status/keyType/мусорные поля не проходят.
  const clean = sanitizeUsageRecord({
    ts: '2026-12-25T10:00:00.000Z',
    keyId: 'key_0123456789abcdef',
    keyType: 'team',
    status: 'ok',
    prompt_tokens: 2,
    completion_tokens: 3,
    total_tokens: 5,
    prompt: PROMPT_SECRET,
    messages: [{ role: 'user', content: PROMPT_SECRET }],
  });
  assert.equal(clean.total_tokens, 5);
  assert.equal(JSON.stringify(clean).includes(PROMPT_SECRET), false);
  assert.equal(sanitizeUsageRecord({ keyId: 'hub' }), null);
});

test('v0.10 usage: отчёт суммирует по ключам, устройствам, команде, моделям, провайдерам и времени; пустой период', () => {
  const from = Date.parse('2026-12-20T00:00:00.000Z');
  const to = Date.parse('2026-12-25T23:59:59.000Z');
  const records = [
    buildUsageRecord({
      at: Date.parse('2026-12-24T10:00:00.000Z'), requestId: 'req_0000000000000001',
      keyId: 'key_0123456789abcdef', keyType: 'personal', keyLabel: 'Ноутбук',
      deviceId: 'dev_0123456789abcdef', deviceName: 'Ноутбук', teamId: 'team_01',
      alias: 'mock', model: 'alpha', promptTokens: 10, completionTokens: 5,
    }),
    buildUsageRecord({
      at: Date.parse('2026-12-24T11:00:00.000Z'), requestId: 'req_0000000000000002',
      keyId: 'key_0123456789abcdef', keyType: 'personal', keyLabel: 'Ноутбук',
      deviceId: 'dev_0123456789abcdef', deviceName: 'Ноутбук', teamId: 'team_01',
      alias: 'mock', model: 'beta', promptTokens: 20, completionTokens: 10, estimated: true, status: 'ok',
    }),
    buildUsageRecord({
      at: Date.parse('2026-12-25T09:00:00.000Z'), requestId: 'req_0000000000000003',
      keyId: 'hub', keyType: 'hub', keyLabel: 'Ключ хаба', deviceId: 'dev_0123456789abcdef',
      deviceName: 'Ноутбук', teamId: 'team_01', alias: 'other', model: 'gamma',
      promptTokens: 1, completionTokens: 1, status: 'timeout',
    }),
  ];
  const range = parseUsageRange(new URLSearchParams('preset=7d'), Date.parse('2026-12-25T12:00:00.000Z'));
  assert.equal(range.preset, '7d');
  assert.equal(range.bucket, 'day');
  const report = buildUsageReport({
    records,
    range,
    bucket: 'day',
    nowMs: Date.parse('2026-12-25T12:00:00.000Z'),
    teamName: 'Дом',
    canManageLimits: true,
    keyMeta: {
      hub: { label: 'Ключ хаба', type: 'hub' },
      key_0123456789abcdef: { label: 'Ноутбук', type: 'personal' },
    },
    limits: [{ keyId: 'hub', tokenLimit: 100, used: 2, remaining: 98, period: 'day' }],
    availableKeys: [{ keyId: 'hub', label: 'Ключ хаба' }],
  });
  assert.equal(report.totals.requests, 3);
  assert.equal(report.totals.prompt_tokens, 31);
  assert.equal(report.totals.completion_tokens, 16);
  assert.equal(report.totals.total_tokens, 47);
  assert.equal(report.totals.estimated_requests, 1);
  assert.equal(report.totals.estimated_tokens, 30);
  assert.equal(report.totals.errors, 1);
  assert.equal(report.byKey.length, 2);
  assert.equal(report.byKey[0].keyId, 'key_0123456789abcdef');
  assert.equal(report.byKey[0].total_tokens, 45);
  assert.equal(report.byKey[0].keyLabel, 'Ноутбук');
  assert.equal(report.byDevice.length, 1);
  assert.equal(report.byDevice[0].deviceName, 'Ноутбук');
  assert.equal(report.byTeam[0].teamName, 'Дом');
  assert.equal(report.byModel.length, 3);
  assert.equal(report.byModel.find((m) => m.model === 'alpha').total_tokens, 15);
  assert.equal(report.byProvider.length, 2);
  assert.equal(report.byProvider.find((p) => p.provider === 'mock').total_tokens, 45);
  assert.equal(report.byStatus.find((s) => s.status === 'timeout').requests, 1);
  assert.equal(report.capabilities.canManageLimits, true);
  assert.equal(report.limits[0].remaining, 98);
  const seriesTotal = report.series.reduce((sum, item) => sum + item.total_tokens, 0);
  assert.equal(seriesTotal, 47);
  assert.ok(report.series.length >= 5);
  // Секретов в отчёте нет.
  const json = JSON.stringify(report);
  assert.equal(json.includes(HUB_KEY), false);
  assert.equal(json.includes(MOCK_KEY), false);
  assert.equal(json.includes('keyHash'), false);
  assert.equal(json.includes('keyMask'), false);

  const emptyRange = parseUsageRange(new URLSearchParams('preset=today'), Date.parse('2026-01-01T12:00:00.000Z'));
  const empty = buildUsageReport({ records: [], range: emptyRange, bucket: 'hour', nowMs: emptyRange.toMs });
  assert.equal(empty.totals.requests, 0);
  assert.equal(empty.totals.total_tokens, 0);
  assert.equal(empty.byKey.length, 0);
  assert.equal(empty.byModel.length, 0);
  assert.ok(empty.series.length > 0);
  assert.equal(empty.series.every((b) => b.total_tokens === 0), true);

  // Неверный диапазон.
  assert.throws(() => parseUsageRange(new URLSearchParams('from=bad&to=bad')), /ISO|период|диапазон/i);
  const series = buildSeries(records, from, to, 'day');
  assert.equal(series.reduce((sum, item) => sum + item.requests, 0), 3);
});

test('v0.10 usage: обычный запрос с usage → точные токены, estimated=false, без промпта/ключа в ledger и логах', async () => {
  const home = makeTempHome('byokdock-usage-gw-');
  const mock = await startMockProvider({ key: MOCK_KEY });
  const logs = [];
  const gateway = await startGateway({
    config: { version: '0.10.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    usageHome: home,
    log: (entry) => logs.push(entry),
  });
  try {
    const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      token: HUB_KEY,
      body: { model: 'mock/alpha', messages: [{ role: 'user', content: PROMPT_SECRET }] },
    });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('x-byokdock-request-id'));
    const records = readLedgerRecords(home);
    assert.equal(records.length, 1);
    const rec = records[0];
    assert.equal(rec.keyId, 'hub');
    assert.equal(rec.keyType, 'hub');
    assert.equal(rec.keyLabel, 'Ключ хаба');
    assert.equal(rec.alias, 'mock');
    assert.equal(rec.provider, 'mock');
    assert.equal(rec.model, 'alpha');
    assert.equal(rec.prompt_tokens, 1);
    assert.equal(rec.completion_tokens, 1);
    assert.equal(rec.total_tokens, 2);
    assert.equal(rec.estimated, false);
    assert.equal(rec.status, 'ok');
    assert.match(rec.requestId, /^req_[0-9a-f]{16}$/);
    assert.equal(rec.requestId, res.headers.get('x-byokdock-request-id'));
    assert.equal(rec.keyMask, `byokdock_…${HUB_KEY.slice(-4)}`);
    const fileText = readLedgerFiles(home).map((f) => f.text).join('');
    assert.equal(fileText.includes(PROMPT_SECRET), false);
    assert.equal(fileText.includes(HUB_KEY), false);
    assert.equal(fileText.includes(MOCK_KEY), false);
    // Логи: только белый список, без промпта/ключей.
    const logText = logs.map((entry) => JSON.stringify(entry)).join('\n');
    assert.equal(logText.includes(PROMPT_SECRET), false);
    assert.equal(logText.includes(HUB_KEY), false);
    assert.equal(logText.includes(MOCK_KEY), false);
    assert.equal(parseLogLines(JSON.stringify(logs[0])).length, 1);

    // API /api/usage отдаёт запись без масок/секретов.
    const usage = await requestJson(`${gateway.url}/api/usage?preset=today`, { token: HUB_KEY });
    assert.equal(usage.status, 200);
    assert.equal(usage.json.totals.total_tokens, 2);
    assert.equal(usage.json.byKey[0].keyId, 'hub');
    assert.equal(JSON.stringify(usage.json).includes(HUB_KEY), false);
    assert.equal(JSON.stringify(usage.json).includes('keyMask'), false);
    assert.equal(JSON.stringify(usage.json).includes(PROMPT_SECRET), false);
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});

test('v0.10 usage: провайдер без usage → оценка токенов и estimated=true', async () => {
  const home = makeTempHome('byokdock-usage-est-');
  const mock = await startMockProvider({ key: MOCK_KEY });
  const gateway = await startGateway({
    config: { version: '0.10.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['no-usage'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    usageHome: home,
  });
  try {
    const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      token: HUB_KEY,
      body: { model: 'mock/no-usage', messages: [{ role: 'user', content: PROMPT_SECRET }] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.usage, undefined);
    const rec = readLedgerRecords(home)[0];
    assert.equal(rec.estimated, true);
    assert.ok(rec.prompt_tokens > 0);
    assert.ok(rec.completion_tokens > 0);
    assert.equal(rec.total_tokens, rec.prompt_tokens + rec.completion_tokens);
    assert.equal(JSON.stringify(rec).includes(PROMPT_SECRET), false);
    assert.equal(JSON.stringify(rec).includes('Ответ без usage'), false, 'текст ответа не хранится');
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});

test('v0.10 usage: SSE запрашивает include_usage, читает финальный usage-chunk и учитывает точные токены', async () => {
  const home = makeTempHome('byokdock-usage-sse-');
  const mock = await startMockProvider({ key: MOCK_KEY });
  const gateway = await startGateway({
    config: { version: '0.10.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['stream-usage'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    usageHome: home,
  });
  try {
    const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      token: HUB_KEY,
      body: { model: 'mock/stream-usage', stream: true, messages: [{ role: 'user', content: PROMPT_SECRET }] },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    assert.ok(res.text.includes('"usage"'));
    assert.ok(res.text.includes('"total_tokens":18'));
    const upstream = mock.state.chatRequests.at(-1);
    assert.equal(upstream.body.stream_options.include_usage, true);
    assert.equal(upstream.body.stream, true);
    const rec = readLedgerRecords(home)[0];
    assert.equal(rec.prompt_tokens, 11);
    assert.equal(rec.completion_tokens, 7);
    assert.equal(rec.total_tokens, 18);
    assert.equal(rec.estimated, false);
    assert.equal(rec.status, 'ok');
    assert.equal(rec.model, 'stream-usage');
    assert.equal(JSON.stringify(rec).includes(PROMPT_SECRET), false);
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});

test('v0.10 usage: SSE без usage-chunk → estimated=true, поток не изменён', async () => {
  const home = makeTempHome('byokdock-usage-sse2-');
  const mock = await startMockProvider({ key: MOCK_KEY });
  const gateway = await startGateway({
    config: { version: '0.10.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    usageHome: home,
  });
  try {
    const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      token: HUB_KEY,
      body: { model: 'mock/alpha', stream: true, messages: [{ role: 'user', content: PROMPT_SECRET }] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.text, MOCK_SSE_FULL);
    const upstream = mock.state.chatRequests.at(-1);
    assert.equal(upstream.body.stream_options.include_usage, true);
    const rec = readLedgerRecords(home)[0];
    assert.equal(rec.estimated, true);
    assert.equal(rec.prompt_tokens > 0, true);
    assert.equal(rec.completion_tokens > 0, true);
    assert.equal(rec.total_tokens, rec.prompt_tokens + rec.completion_tokens);
    assert.equal(rec.status, 'ok');
    assert.equal(JSON.stringify(rec).includes('Hel'), false);
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});

test('v0.10 usage: таймаут upstream → 504 и запись status=timeout с нулевыми токенами', async () => {
  const home = makeTempHome('byokdock-usage-to-');
  const mock = await startMockProvider({ key: MOCK_KEY, slowMs: 1200 });
  const gateway = await startGateway({
    config: { version: '0.10.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['slow'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    usageHome: home,
    upstreamTimeoutMs: 120,
  });
  try {
    const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      token: HUB_KEY,
      body: { model: 'mock/slow', messages: [{ role: 'user', content: PROMPT_SECRET }] },
    });
    assert.equal(res.status, 504);
    const records = readLedgerRecords(home);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'timeout');
    assert.equal(records[0].total_tokens, 0);
    assert.equal(records[0].estimated, false);
    assert.equal(JSON.stringify(records[0]).includes(PROMPT_SECRET), false);
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});
