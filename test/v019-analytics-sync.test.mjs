import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startCloudServer } from '../sync-server/server.mjs';
import { CloudClient } from '../src/cloud-client.mjs';
import { UsageLedger } from '../src/usage-ledger.mjs';
import { buildLocalAnalyticsSnapshot, mergeAnalyticsDevices, aggregateAnalyticsDevices } from '../src/analytics-sync.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { makeTempHome, removeDir, requestJson, startGateway } from './helpers.mjs';

const FIXED_NOW = '2026-12-28T12:00:00.000Z';
const NOW_MS = Date.parse(FIXED_NOW);

function recordUsage(home, entries, deviceId, deviceName) {
  const ledger = new UsageLedger({ home, now: () => NOW_MS });
  for (const entry of entries) {
    ledger.record({
      at: entry.at || '2026-12-28T10:00:00.000Z',
      requestId: entry.requestId || `req_${Math.random().toString(16).slice(2, 10)}`,
      keyId: entry.keyId || 'hub',
      keyType: entry.keyType || 'hub',
      keyLabel: entry.keyLabel || 'Ключ хаба',
      deviceId,
      deviceName,
      provider: entry.provider || 'openai',
      alias: entry.alias || 'openai',
      model: entry.model || 'gpt-test',
      promptTokens: entry.prompt ?? 100,
      completionTokens: entry.completion ?? 50,
      estimated: entry.estimated === true,
      status: entry.status || 'ok',
    });
  }
}

test('analytics sync v0.19: агрегаты без промптов, слияние по устройствам без двойного счёта', () => {
  const home = makeTempHome('byokdock-analytics-unit-');
  try {
    const deviceA = 'dev_aaaaaaaaaaaaaaaa';
    const deviceB = 'dev_bbbbbbbbbbbbbbbb';
    recordUsage(home, [
      { at: '2026-12-28T09:00:00.000Z', prompt: 100, completion: 50 },
      { at: '2026-12-28T10:00:00.000Z', prompt: 200, completion: 100, estimated: true, status: 'timeout', model: 'gpt-other' },
      { at: '2026-12-27T10:00:00.000Z', prompt: 10, completion: 5 },
    ], deviceA, 'Ноутбук');
    const snap = buildLocalAnalyticsSnapshot({ home, deviceId: deviceA, now: () => NOW_MS });
    assert.equal(snap.sourceDeviceId, deviceA);
    assert.equal(snap.totals.requests, 3);
    assert.equal(snap.totals.total_tokens, 465);
    assert.equal(snap.totals.errors, 1);
    assert.equal(snap.totals.estimated_requests, 1);
    assert.equal(Object.keys(snap.days).length, 2);
    const raw = JSON.stringify(snap);
    assert.ok(!raw.includes('messages'));
    assert.ok(!raw.includes('promptText'));
    assert.ok(!raw.includes('requestId'));
    assert.ok(!raw.includes('req_'));
    assert.ok(raw.includes('gpt-other'));
    assert.ok(raw.includes('Ноутбук'));

    const merged = mergeAnalyticsDevices({}, snap, { deviceId: deviceA, now: () => NOW_MS });
    assert.equal(merged.changed, true);
    assert.ok(merged.devices[deviceA]);
    // Повторное слияние того же снимка не считается изменением.
    const again = mergeAnalyticsDevices(merged.devices, snap, { deviceId: deviceA, now: () => NOW_MS });
    assert.equal(again.changed, false);

    const snapB = {
      schemaVersion: 1, sourceDeviceId: deviceB, updatedAt: FIXED_NOW, revision: 'b',
      totals: { requests: 1, prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, estimated_requests: 0, estimated_tokens: 0, errors: 0 },
      days: {
        '2026-12-28': {
          totals: { requests: 1, prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, estimated_requests: 0, estimated_tokens: 0, errors: 0 },
          byKey: { hub: { keyId: 'hub', keyLabel: 'Ключ хаба', keyType: 'hub', requests: 1, prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, estimated_requests: 0, estimated_tokens: 0, errors: 0 } },
          byModel: { 'openai::gpt-test': { provider: 'openai', alias: 'openai', model: 'gpt-test', requests: 1, prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, estimated_requests: 0, estimated_tokens: 0, errors: 0 } },
          byProvider: { openai: { provider: 'openai', requests: 1, prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, estimated_requests: 0, estimated_tokens: 0, errors: 0 } },
          byDevice: { [`${deviceB}::Второй`]: { deviceId: deviceB, deviceName: 'Второй', sharedKey: false, requests: 1, prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, estimated_requests: 0, estimated_tokens: 0, errors: 0 } },
        },
      },
    };
    const mergedBoth = mergeAnalyticsDevices(merged.devices, snapB, { deviceId: deviceB, now: () => NOW_MS });
    assert.equal(mergedBoth.changed, true);
    assert.equal(Object.keys(mergedBoth.devices).length, 2);
    const report = aggregateAnalyticsDevices(mergedBoth.devices, { fromMs: NOW_MS - 6 * 86400000, toMs: NOW_MS });
    assert.equal(report.totals.requests, 4);
    assert.equal(report.totals.total_tokens, 475);
    assert.equal(report.devices, 2);
    assert.ok(report.byDevice.length >= 2);
    assert.ok(report.series.length >= 7);
  } finally {
    removeDir(home);
  }
});

test('analytics sync v0.19: два устройства через облако, повторный sync не удваивает, API отдаёт отчёт', async () => {
  const oldEnv = process.env.BYOKDOCK_CLOUD_URL;
  const cloudDir = makeTempHome('byokdock-analytics-cloud-');
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: cloudDir });
  const cloudUrl = `http://127.0.0.1:${port}`;
  const homeA = makeTempHome('byokdock-analytics-a-');
  const homeB = makeTempHome('byokdock-analytics-b-');
  const hubKey = generateHubKey();
  let gateway = null;
  try {
    process.env.BYOKDOCK_CLOUD_URL = cloudUrl;
    const a = new CloudClient({ home: homeA, serverUrl: cloudUrl, now: () => NOW_MS });
    const reg = await a.register({ nick: 'Analytics_A', password: 'password-one', passwordConfirm: 'password-one' });
    const deviceA = a.status().device.deviceId;
    recordUsage(homeA, [
      { prompt: 100, completion: 50, model: 'gpt-a' },
      { prompt: 200, completion: 100, model: 'gpt-a', estimated: true, status: 'timeout' },
    ], deviceA, 'Ноутбук');
    await a.syncNow();
    assert.equal(a.status().sync.lastVersion, 1);
    assert.equal(a.config.analytics.devices[deviceA].totals.requests, 2);
    assert.equal(a.config.analytics.devices[deviceA].totals.total_tokens, 450);

    const b = new CloudClient({ home: homeB, serverUrl: cloudUrl, now: () => NOW_MS });
    await b.login({ nick: 'Analytics_A', password: 'password-one' });
    const deviceB = b.status().device.deviceId;
    assert.notEqual(deviceA, deviceB);
    // Сразу после входа у B ещё нет своих записей — облачный снимок A должен быть доступен.
    assert.equal(b.config.analytics.devices[deviceA].totals.requests, 2);
    recordUsage(homeB, [{ prompt: 7, completion: 3, model: 'gpt-b' }], deviceB, 'Второй');
    await b.syncNow();
    assert.equal(Object.keys(b.config.analytics.devices).length, 2);
    const versionAfterB = b.status().sync.lastVersion;
    assert.ok(versionAfterB >= 2);
    await b.syncNow();
    assert.equal(b.status().sync.lastVersion, versionAfterB, 'повторный sync без изменений не должен создавать версию');

    await a.syncNow();
    assert.equal(Object.keys(a.config.analytics.devices).length, 2);
    assert.equal(a.status().sync.lastVersion, versionAfterB);
    const reportA = await a.analyticsReport({ preset: '7d' });
    assert.equal(reportA.loggedIn, true);
    assert.equal(reportA.report.totals.requests, 3);
    assert.equal(reportA.report.totals.total_tokens, 460);
    assert.equal(reportA.report.devices, 2);
    const reportRaw = JSON.stringify(reportA.report);
    assert.ok(!reportRaw.includes('messages'));
    assert.ok(!reportRaw.includes('promptText'));
    assert.ok(!reportRaw.includes('password-one'));

    // Локальный API шлюза: /api/cloud/analytics.
    gateway = await startGateway({
      config: { version: '0.22.0', providers: {} }, keys: {}, authRecord: createHubKeyRecord(hubKey), usageHome: homeA,
    });
    const apiReport = await requestJson(`${gateway.url}/api/cloud/analytics?preset=7d`, { token: hubKey });
    assert.equal(apiReport.status, 200);
    assert.equal(apiReport.json.loggedIn, true);
    assert.equal(apiReport.json.report.totals.requests, 3);
    assert.equal(apiReport.json.report.totals.total_tokens, 460);
    assert.equal(apiReport.json.report.devices, 2);

    // На VPS — только шифртекст: ни имён моделей, ни чисел агрегатов в открытом виде.
    const dbFile = path.join(cloudDir, 'sync.db');
    assert.ok(fs.existsSync(dbFile));
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const stored = db.prepare('SELECT ciphertext FROM sync_blobs WHERE scope = ? AND owner_id = ?').get('account', reg.account.id);
      assert.ok(stored && stored.ciphertext.length > 50);
      assert.ok(!stored.ciphertext.includes('gpt-a'));
      assert.ok(!stored.ciphertext.includes('gpt-b'));
      assert.ok(!stored.ciphertext.includes('Ноутбук'));
      assert.ok(db.prepare('SELECT COUNT(*) AS c FROM accounts WHERE nick_norm = ?').get('analytics_a').c === 1);
    } finally {
      db.close();
    }
    // Зарегистрированный аккаунт сохранён, cloud.json без пароля.
    assert.ok(reg.account.id.startsWith('acc_'));
    const cloudJson = fs.readFileSync(path.join(homeA, 'cloud.json'), 'utf8');
    assert.ok(!cloudJson.includes('password-one'));
  } finally {
    if (oldEnv === undefined) delete process.env.BYOKDOCK_CLOUD_URL; else process.env.BYOKDOCK_CLOUD_URL = oldEnv;
    if (gateway) await gateway.close();
    await new Promise((resolve) => server.close(resolve));
    removeDir(homeA); removeDir(homeB); removeDir(cloudDir);
  }
});
