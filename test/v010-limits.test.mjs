import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { TeamStore } from '../src/team.mjs';
import { TeamKeyStore, readTeamKeyAuthRecords } from '../src/team-keys.mjs';
import { generateDeviceKeys, deviceIdFromPublicKey } from '../src/device-identity.mjs';
import {
  LimitsStore,
  UsageLimitError,
  evaluateLimit,
  evaluateUsageLimit,
  limitsSnapshot,
  periodWindow,
} from '../src/usage-limits.mjs';
import { UsageLedger, buildUsageRecord } from '../src/usage-ledger.mjs';
import {
  makeTempHome,
  removeDir,
  requestJson,
  sleep,
  startGateway,
  startMockProvider,
} from './helpers.mjs';

const HUB_KEY = generateHubKey();
const MOCK_KEY = 'sk-moc...im10';

function readLedgerRecords(home) {
  const dir = path.join(home, 'usage');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // ignore
      }
    }
  }
  return out;
}

function fakeDevice(name) {
  const keys = generateDeviceKeys();
  return {
    deviceId: deviceIdFromPublicKey(keys.publicKey),
    name,
    publicKey: keys.publicKey,
    platform: 'Linux',
    pin: 'a'.repeat(64),
    address: { host: '127.0.0.1', port: 8788 },
  };
}

function localTime(year, month, day, hours, minutes = 0) {
  return new Date(year, month - 1, day, hours, minutes, 0, 0).getTime();
}

test('v0.10 limits: хранилище лимитов, период день/месяц, soft/hard, вкл/выкл; по умолчанию лимитов нет', () => {
  const home = makeTempHome('byokdock-limits-');
  const now = localTime(2026, 12, 25, 12, 0);
  try {
    const store = new LimitsStore({ home, now: () => now });
    assert.deepEqual(store.getAll(), {});
    assert.equal(store.get('hub'), null);
    assert.equal(evaluateUsageLimit({ limitsStore: store, ledger: new UsageLedger({ home, now: () => now }), keyId: 'hub', atMs: now }).action, 'allow');

    // День: граница — локальная полночь.
    const day = periodWindow('day', localTime(2026, 12, 25, 15, 30));
    assert.equal(new Date(day.startMs).getHours(), 0);
    assert.equal(new Date(day.endMs).getDate(), 26);
    assert.equal(day.resetAt, new Date(day.endMs).toISOString());
    // Месяц: с 1-го числа до 1-го следующего.
    const month = periodWindow('month', localTime(2026, 1, 31, 23, 0));
    assert.equal(new Date(month.startMs).getDate(), 1);
    assert.equal(new Date(month.startMs).getMonth(), 0);
    assert.equal(new Date(month.endMs).getMonth(), 1);
    assert.equal(new Date(month.endMs).getDate(), 1);

    // Валидация.
    assert.throws(() => store.set({ keyId: 'bad', period: 'day', tokenLimit: 10, behavior: 'hard' }), (err) => err instanceof UsageLimitError && err.code === 'LIMITS_BAD_KEY');
    assert.throws(() => store.set({ keyId: 'hub', period: 'week', tokenLimit: 10, behavior: 'hard' }), (err) => err.code === 'LIMITS_BAD_PERIOD');
    assert.throws(() => store.set({ keyId: 'hub', period: 'day', tokenLimit: 0, behavior: 'hard' }), (err) => err.code === 'LIMITS_BAD_VALUE');
    assert.throws(() => store.set({ keyId: 'hub', period: 'day', tokenLimit: 1.5, behavior: 'hard' }), (err) => err.code === 'LIMITS_BAD_VALUE');
    assert.throws(() => store.set({ keyId: 'hub', period: 'day', tokenLimit: 10, behavior: 'medium' }), (err) => err.code === 'LIMITS_BAD_BEHAVIOR');

    const saved = store.set({ keyId: 'key_0123456789abcdef', period: 'day', tokenLimit: 1000, behavior: 'soft', enabled: true }, { actor: 'hub' });
    assert.equal(saved.tokenLimit, 1000);
    assert.equal(saved.behavior, 'soft');
    assert.equal(saved.updatedBy, 'hub');
    assert.equal(fs.statSync(path.join(home, 'usage-limits.json')).mode & 0o777, 0o600);
    const reopened = new LimitsStore({ home, now: () => now });
    assert.equal(reopened.get('key_0123456789abcdef').tokenLimit, 1000);
    assert.equal(store.getAll().hub, undefined);

    // Оценка: allow → warn (soft) / block (hard).
    assert.equal(evaluateLimit(saved, 999, now).action, 'allow');
    const warn = evaluateLimit(saved, 1000, now);
    assert.equal(warn.action, 'warn');
    assert.equal(warn.remaining, 0);
    assert.equal(warn.exceeded, true);
    const hard = { ...saved, behavior: 'hard' };
    const block = evaluateLimit(hard, 1500, now);
    assert.equal(block.action, 'block');
    assert.equal(block.retryAfterSec > 0, true);
    assert.equal(block.resetAt, day.resetAt);
    // Выключенный лимит не действует.
    assert.equal(evaluateLimit({ ...hard, enabled: false }, 1e9, now).action, 'allow');

    // Снимок с остатком.
    const ledger = new UsageLedger({ home, now: () => now });
    ledger.record({ at: now, requestId: 'req_00000000000000aa', keyId: 'key_0123456789abcdef', keyType: 'team', alias: 'mock', model: 'alpha', promptTokens: 400, completionTokens: 100 });
    const snap = limitsSnapshot({ limitsStore: store, ledger, atMs: now, keyMeta: { key_0123456789abcdef: { label: 'Общий', type: 'team' } } });
    assert.equal(snap.length, 1);
    assert.equal(snap[0].used, 500);
    assert.equal(snap[0].remaining, 500);
    assert.equal(snap[0].keyLabel, 'Общий');
    assert.equal(JSON.stringify(snap).includes('keyHash'), false);

    assert.equal(store.remove('key_0123456789abcdef'), true);
    assert.equal(store.remove('key_0123456789abcdef'), false);
    assert.deepEqual(store.getAll(), {});
    assert.equal(fs.existsSync(home) && fs.readFileSync(path.join(home, 'usage-limits.json'), 'utf8').includes('key_0123456789abcdef'), false);
  } finally {
    removeDir(home);
  }
});

test('v0.10 limits: hard limit → 429 до upstream; soft → предупреждение; запросы учитываются и видны в API', async () => {
  const home = makeTempHome('byokdock-limits-gw-');
  const mock = await startMockProvider({ key: MOCK_KEY });
  const gateway = await startGateway({
    config: { version: '0.10.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    usageHome: home,
  });
  try {
    // По умолчанию лимитов нет — запрос проходит.
    const first = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'раз' }] },
    });
    assert.equal(first.status, 200);
    assert.equal(mock.state.chatRequests.length, 1);
    // Ставим жёсткий лимит 2 токена — он уже израсходован (prompt=1, completion=1).
    const set = await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: HUB_KEY,
      body: { keyId: 'hub', period: 'day', tokenLimit: 2, behavior: 'hard', enabled: true },
    });
    assert.equal(set.status, 200);
    assert.equal(set.json.limit.tokenLimit, 2);
    assert.equal(set.json.limits[0].used, 2);
    assert.equal(set.json.limits[0].remaining, 0);
    assert.equal(set.json.limits[0].exceeded, true);
    assert.equal(JSON.stringify(set.json).includes(HUB_KEY), false);

    const blocked = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'два' }] },
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error.type, 'rate_limit_error');
    assert.match(blocked.json.error.message, /Лимит токенов исчерпан/);
    assert.ok(blocked.headers.get('retry-after'));
    assert.equal(blocked.headers.get('x-byokdock-limit'), 'hard');
    assert.equal(mock.state.chatRequests.length, 1, 'upstream не должен вызываться при 429');
    let records = readLedgerRecords(home);
    assert.equal(records.length, 2);
    assert.equal(records[1].status, 'limit_exceeded');
    assert.equal(records[1].total_tokens, 0);
    assert.equal(JSON.stringify(records[1]).includes(HUB_KEY), false);

    // Стрим при исчерпанном hard-лимите не начинается.
    const blockedStream = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/alpha', stream: true, messages: [{ role: 'user', content: 'три' }] },
    });
    assert.equal(blockedStream.status, 429);
    assert.equal(blockedStream.json.error.type, 'rate_limit_error');
    assert.equal(mock.state.chatRequests.length, 1);

    // Soft: запросы разрешены, добавляется предупреждающий заголовок.
    await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: HUB_KEY,
      body: { keyId: 'hub', period: 'day', tokenLimit: 1, behavior: 'soft', enabled: true },
    });
    const soft = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'четыре' }] },
    });
    assert.equal(soft.status, 200);
    assert.equal(soft.headers.get('x-byokdock-limit-warning'), 'soft');
    assert.equal(soft.headers.get('x-byokdock-limit-used'), '2');
    assert.equal(soft.headers.get('x-byokdock-limit-limit'), '1');
    assert.equal(mock.state.chatRequests.length, 2);
    assert.ok(soft.headers.get('x-byokdock-request-id'));

    // Soft для стрима: заголовок есть, поток идёт.
    const softStream = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/alpha', stream: true, messages: [{ role: 'user', content: 'пять' }] },
    });
    assert.equal(softStream.status, 200);
    assert.equal(softStream.headers.get('x-byokdock-limit-warning'), 'soft');
    assert.ok(softStream.text.includes('[DONE]'));
    assert.equal(mock.state.chatRequests.length, 3);

    // Выключенный лимит не блокирует.
    await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: HUB_KEY,
      body: { keyId: 'hub', period: 'day', tokenLimit: 1, behavior: 'hard', enabled: false },
    });
    const off = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'шесть' }] },
    });
    assert.equal(off.status, 200);
    assert.equal(off.headers.get('x-byokdock-limit-warning'), null);

    // API: список и удаление лимита, алиас /api/limits.
    const list = await requestJson(`${gateway.url}/api/usage/limits`, { token: HUB_KEY });
    assert.equal(list.status, 200);
    assert.equal(list.json.limits.length, 1);
    assert.equal(list.json.limits[0].used > 0, true);
    const aliasList = await requestJson(`${gateway.url}/api/limits`, { token: HUB_KEY });
    assert.equal(aliasList.status, 200);
    const del = await requestJson(`${gateway.url}/api/usage/limits/hub`, { method: 'DELETE', token: HUB_KEY });
    assert.equal(del.status, 200);
    assert.equal(del.json.existed, true);
    assert.deepEqual(del.json.limits, []);
    const after = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'семь' }] },
    });
    assert.equal(after.status, 200);
    records = readLedgerRecords(home);
    assert.equal(records.length >= 6, true);
    assert.equal(records.every((r) => typeof r.total_tokens === 'number'), true);
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});

test('v0.10 limits: период сбрасывается на границе дня; estimated-токены учитываются', async () => {
  const home = makeTempHome('byokdock-limits-reset-');
  const mock = await startMockProvider({ key: MOCK_KEY });
  const clock = { t: localTime(2026, 12, 25, 23, 58) };
  const gateway = await startGateway({
    config: { version: '0.10.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha', 'no-usage'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    usageHome: home,
    now: () => clock.t,
  });
  try {
    await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: HUB_KEY,
      body: { keyId: 'hub', period: 'month', tokenLimit: 1, behavior: 'hard', enabled: false },
    });
    // Сначала estimated: провайдер без usage.
    const est = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/no-usage', messages: [{ role: 'user', content: 'Оцени меня приблизительно' }] },
    });
    assert.equal(est.status, 200);
    const estRec = readLedgerRecords(home).at(-1);
    assert.equal(estRec.estimated, true);
    assert.ok(estRec.total_tokens > 0);
    // Жёсткий дневной лимит ровно на estimated-сумму: первый запрос прошёл, следующий — 429.
    await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: HUB_KEY,
      body: { keyId: 'hub', period: 'day', tokenLimit: estRec.total_tokens, behavior: 'hard', enabled: true },
    });
    const blocked = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'до полуночи' }] },
    });
    assert.equal(blocked.status, 429);
    assert.equal(mock.state.chatRequests.length, 1);

    // Переход через локальную полночь → дневной счётчик сбрасывается.
    clock.t = localTime(2026, 12, 26, 0, 1);
    const nextDay = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'после полуночи' }] },
    });
    assert.equal(nextDay.status, 200);
    assert.equal(mock.state.chatRequests.length, 2);
    const usage = await requestJson(`${gateway.url}/api/usage?preset=today`, { token: HUB_KEY });
    assert.equal(usage.status, 200);
    assert.equal(usage.json.totals.total_tokens, 2, 'в новом дне учтён только новый запрос');
    const limits = await requestJson(`${gateway.url}/api/usage/limits`, { token: HUB_KEY });
    assert.equal(limits.json.limits[0].used, 2);
    assert.equal(limits.json.limits[0].remaining, Math.max(0, estRec.total_tokens - 2));
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});

test('v0.10 limits: лимит не влияет на уже начатый стрим; новый лимит действует со следующего запроса', async () => {
  const home = makeTempHome('byokdock-limits-inflight-');
  const mock = await startMockProvider({ key: MOCK_KEY, slowMs: 400 });
  const gateway = await startGateway({
    config: { version: '0.10.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['slow-stream'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    usageHome: home,
    upstreamTimeoutMs: 5000,
  });
  try {
    const responsePromise = fetch(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${HUB_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock/slow-stream', stream: true, messages: [{ role: 'user', content: 'долгий' }] }),
    });
    await sleep(120);
    // Пока запрос в полёте, ставим жёсткий лимит 1 токен.
    const set = await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: HUB_KEY,
      body: { keyId: 'hub', period: 'day', tokenLimit: 1, behavior: 'hard', enabled: true },
    });
    assert.equal(set.status, 200);
    const response = await responsePromise;
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(text.includes('first'));
    assert.ok(text.includes('[DONE]'));
    const rec = readLedgerRecords(home).at(-1);
    assert.equal(rec.status, 'ok');
    assert.ok(rec.total_tokens > 1);
    // Следующий запрос уже упирается в лимит.
    const blocked = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: HUB_KEY, body: { model: 'mock/slow-stream', stream: true, messages: [{ role: 'user', content: 'ещё' }] },
    });
    assert.equal(blocked.status, 429);
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});

test('v0.10 limits: права на аналитику и лимиты — владелец/основной/keys.manage; атрибуция по ключу и устройству', async () => {
  const home = makeTempHome('byokdock-limits-team-');
  const mock = await startMockProvider({ key: MOCK_KEY });
  const store = new TeamStore({ home, deviceName: 'Владелец' });
  store.createTeam({ label: 'команда', name: 'Дом' });
  const owner = store.getIdentity().deviceId;
  const member = fakeDevice('Участник');
  store.addPairedDevice({ device: member, role: 'member', pin: member.pin, address: member.address });
  const keys = new TeamKeyStore({ home, teamStore: store });
  const teamKey = keys.createKey({ type: 'team', label: 'Общий', actorId: owner });
  // Старая personal-запись в team-keys.json (тип убран в v0.22; читается для атрибуции/лимитов).
  const memberSecret = generateHubKey();
  const memberKeyId = 'key_bbbbbbbbbbbbbbbb';
  const teamKeysFile = path.join(home, 'team-keys.json');
  const teamKeysData = JSON.parse(fs.readFileSync(teamKeysFile, 'utf8'));
  teamKeysData.keys[memberKeyId] = {
    id: memberKeyId,
    teamId: store.getTeam().id,
    type: 'personal',
    label: 'Личный участника',
    deviceId: member.deviceId,
    createdBy: owner,
    createdAt: '2026-12-20T10:00:00.000Z',
    version: 1,
    revokedAt: null,
    revokedByVote: null,
    revokedReason: null,
    replacedBy: null,
    hash: createHubKeyRecord(memberSecret),
  };
  fs.writeFileSync(teamKeysFile, `${JSON.stringify(teamKeysData, null, 2)}\n`, { mode: 0o600 });
  keys._data = undefined;
  const memberKey = {
    record: {
      id: memberKeyId,
      teamId: store.getTeam().id,
      type: 'personal',
      label: 'Личный участника',
      deviceId: member.deviceId,
      createdBy: owner,
    },
    secretKey: memberSecret,
  };
  const gateway = await startGateway({
    config: { version: '0.10.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(HUB_KEY),
    getExtraAuthRecords: () => readTeamKeyAuthRecords(home),
    usageHome: home,
  });
  try {
    // Запросы командным (общим) и личным ключом участника.
    const teamRes = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: teamKey.secretKey, body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'общий' }] },
    });
    assert.equal(teamRes.status, 200);
    const personalRes = await requestJson(`${gateway.url}/v1/chat/completions`, {
      method: 'POST', token: memberKey.secretKey, body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'личный' }] },
    });
    assert.equal(personalRes.status, 200);
    const records = readLedgerRecords(home);
    const teamRec = records.find((r) => r.keyId === teamKey.record.id);
    const personalRec = records.find((r) => r.keyId === memberKey.record.id);
    assert.ok(teamRec);
    assert.ok(personalRec);
    assert.equal(teamRec.keyType, 'team');
    assert.equal(teamRec.keyLabel, 'Общий');
    assert.equal(teamRec.deviceId, null, 'общий ключ — только уровень ключа');
    assert.equal(teamRec.teamId, store.getTeam().id);
    assert.equal(personalRec.keyType, 'personal');
    assert.equal(personalRec.deviceId, member.deviceId);
    assert.equal(personalRec.deviceName, 'Участник');
    assert.equal(personalRec.teamId, store.getTeam().id);
    // Сырых ключей в ledger нет.
    const raw = fs.readdirSync(path.join(home, 'usage')).map((n) => fs.readFileSync(path.join(home, 'usage', n), 'utf8')).join('');
    assert.equal(raw.includes(teamKey.secretKey), false);
    assert.equal(raw.includes(memberKey.secretKey), false);

    // Владелец (ключ хаба на устройстве владельца) видит аналитику и управляет лимитами.
    const ownerUsage = await requestJson(`${gateway.url}/api/usage?preset=today`, { token: HUB_KEY });
    assert.equal(ownerUsage.status, 200);
    assert.equal(ownerUsage.json.byKey.length, 2);
    const teamRow = ownerUsage.json.byKey.find((row) => row.keyId === teamKey.record.id);
    assert.equal(teamRow.keyLabel, 'Общий');
    assert.equal(teamRow.keyType, 'team');
    assert.equal(JSON.stringify(ownerUsage.json).includes(teamKey.secretKey), false);
    assert.equal(JSON.stringify(ownerUsage.json).includes(memberKey.secretKey), false);
    const ownerLimit = await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: HUB_KEY,
      body: { keyId: teamKey.record.id, period: 'day', tokenLimit: 5000, behavior: 'soft' },
    });
    assert.equal(ownerLimit.status, 200);
    assert.equal(ownerLimit.json.limits[0].keyLabel, 'Общий');

    // Командный ключ создан владельцем → права есть.
    const teamUsage = await requestJson(`${gateway.url}/api/usage?preset=today`, { token: teamKey.secretKey });
    assert.equal(teamUsage.status, 200);
    assert.equal(teamUsage.json.capabilities.canManageLimits, true);

    // Личный ключ участника без прав: аналитика и лимиты запрещены.
    const memberUsage = await requestJson(`${gateway.url}/api/usage?preset=today`, { token: memberKey.secretKey });
    assert.equal(memberUsage.status, 403);
    assert.equal(memberUsage.json.error.type, 'forbidden');
    const memberPost = await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: memberKey.secretKey,
      body: { keyId: 'hub', period: 'day', tokenLimit: 10, behavior: 'hard' },
    });
    assert.equal(memberPost.status, 403);
    const memberList = await requestJson(`${gateway.url}/api/usage/limits`, { token: memberKey.secretKey });
    assert.equal(memberList.status, 403);
    const memberDel = await requestJson(`${gateway.url}/api/usage/limits/${teamKey.record.id}`, { method: 'DELETE', token: memberKey.secretKey });
    assert.equal(memberDel.status, 403);

    // keys.view: просмотр можно, управление нельзя.
    store.setPermission({ deviceId: member.deviceId, permission: 'keys.view', enabled: true, actorId: owner });
    const viewOnly = await requestJson(`${gateway.url}/api/usage?preset=today`, { token: memberKey.secretKey });
    assert.equal(viewOnly.status, 200);
    assert.equal(viewOnly.json.capabilities.canManageLimits, false);
    const viewOnlyPost = await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: memberKey.secretKey,
      body: { keyId: 'hub', period: 'day', tokenLimit: 10, behavior: 'hard' },
    });
    assert.equal(viewOnlyPost.status, 403);

    // keys.manage: можно управлять лимитами.
    store.setPermission({ deviceId: member.deviceId, permission: 'keys.manage', enabled: true, actorId: owner });
    const manage = await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: memberKey.secretKey,
      body: { keyId: 'hub', period: 'day', tokenLimit: 10, behavior: 'hard' },
    });
    assert.equal(manage.status, 200);
    assert.equal(manage.json.capabilities.canManageLimits, true);

    // Без ключа — 401; мусор в теле — 400.
    assert.equal((await requestJson(`${gateway.url}/api/usage`)).status, 401);
    const bad = await requestJson(`${gateway.url}/api/usage/limits`, {
      method: 'POST', token: HUB_KEY, body: { keyId: 'nope', period: 'day', tokenLimit: 1, behavior: 'hard' },
    });
    assert.equal(bad.status, 400);
    const badRange = await requestJson(`${gateway.url}/api/usage?from=nope&to=nope`, { token: HUB_KEY });
    assert.equal(badRange.status, 400);
  } finally {
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});
