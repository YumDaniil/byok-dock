import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { AccountStore } from '../src/accounts.mjs';
import { TeamStore, TeamError, PERMISSIONS } from '../src/team.mjs';
import { TeamKeyStore, readTeamKeyAuthRecords, KEYS_SCHEMA_VERSION } from '../src/team-keys.mjs';
import { PersonalKeyStore, readPersonalKeyAuthRecords } from '../src/personal-keys.mjs';
import { generateDeviceKeys, deviceIdFromPublicKey } from '../src/device-identity.mjs';
import {
  LimitsStore,
  UsageLimitError,
  evaluateRequestLimits,
  subjectLimitsSnapshot,
} from '../src/usage-limits.mjs';
import { UsageLedger } from '../src/usage-ledger.mjs';
import { limitTargetInfo, teamKeySubjectsForRequest } from '../src/usage-access.mjs';
import {
  makeTempHome,
  removeDir,
  requestJson,
  startGateway,
  startMockProvider,
} from './helpers.mjs';

const HUB_KEY = generateHubKey();
const MOCK_KEY = 'sk-mock-0123456789abcdef';

function fakeDevice(name) {
  const keys = generateDeviceKeys();
  return {
    deviceId: deviceIdFromPublicKey(keys.publicKey),
    name,
    publicKey: keys.publicKey,
    platform: 'Linux',
    pin: 'b'.repeat(64),
    address: { host: '127.0.0.1', port: 8788 },
  };
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof TeamError && err.code === code);
}

/** Старый личный-командный ключ (тип убран в v0.22) — кладём напрямую в team-keys.json. */
function addLegacyPersonalRecord(home, { teamId, deviceId, label, createdBy = deviceId, secret = generateHubKey() }) {
  const id = `key_${crypto.randomBytes(8).toString('hex')}`;
  const createdAt = '2026-12-20T10:00:00.000Z';
  const file = path.join(home, 'team-keys.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.keys[id] = {
    id,
    teamId,
    type: 'personal',
    label,
    deviceId,
    createdBy,
    createdAt,
    version: 1,
    revokedAt: null,
    revokedByVote: null,
    revokedReason: null,
    replacedBy: null,
    hash: createHubKeyRecord(secret),
  };
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  return {
    record: { id, teamId, type: 'personal', label, deviceId, createdBy, createdAt },
    secretKey: secret,
  };
}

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

test('v0.13 keys: миграция team-keys v1 → v2 к активной команде и изоляция ключей по командам', () => {
  const home = makeTempHome('byokdock-v013-migrate-');
  try {
    const store = new TeamStore({ home });
    const teamA = store.createTeam({ label: 'команда', name: 'Студия' });
    const local = store.ensureIdentity();
    const keys = new TeamKeyStore({ home, teamStore: store });
    const keyA = keys.createKey({ type: 'team', label: 'Общий А', actorId: local.deviceId });
    assert.equal(keyA.record.teamId, teamA.id);
    expectCode(() => keys.createKey({ type: 'personal', label: 'Личный А', actorId: local.deviceId }), 'KEY_TYPE_REMOVED');
    const personalA = addLegacyPersonalRecord(home, {
      teamId: teamA.id,
      deviceId: local.deviceId,
      createdBy: local.deviceId,
      label: 'Личный А',
    });
    assert.equal(personalA.record.teamId, teamA.id);
    keys._data = undefined;
    const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8'));
    assert.equal(onDisk.schemaVersion, KEYS_SCHEMA_VERSION);
    assert.equal(onDisk.schemaVersion, 2);
    assert.equal(onDisk.keys[keyA.record.id].teamId, teamA.id);

    // Вторая команда: её ключи не видны в первой и наоборот.
    const teamB = store.createTeam({ label: 'команда', name: 'Друзья' });
    const keyB = keys.createKey({ type: 'team', label: 'Общий Б', actorId: local.deviceId });
    assert.equal(keyB.record.teamId, teamB.id);
    assert.deepEqual(keys.publicRecords({ teamId: teamB.id }).map((r) => r.id), [keyB.record.id]);
    assert.equal(keys.publicRecords({ teamId: teamA.id }).some((r) => r.id === keyB.record.id), false);
    assert.equal(keys.activePersonalFor(local.deviceId, teamB.id), null, 'в новой команде свой личный ключ');
    assert.ok(keys.activePersonalFor(local.deviceId, teamA.id));
    const syncB = keys.buildSyncPayload(teamB.id);
    assert.deepEqual(syncB.records.map((r) => r.id), [keyB.record.id], 'синхронизация только своей команды');
    const syncA = keys.buildSyncPayload(teamA.id);
    assert.ok(syncA.records.some((r) => r.id === keyA.record.id));
    assert.equal(syncA.records.some((r) => r.id === keyB.record.id), false);

    // Файл v1 без teamId мигрирует к активной команде и переписывается в v2.
    const legacyRecord = {
      id: 'key_0123456789abcdef',
      type: 'team',
      label: 'Старый общий',
      deviceId: null,
      createdBy: local.deviceId,
      createdAt: new Date().toISOString(),
      version: 1,
      revokedAt: null,
      revokedByVote: null,
      revokedReason: null,
      replacedBy: null,
      hash: createHubKeyRecord(generateHubKey()),
    };
    fs.writeFileSync(path.join(home, 'team-keys.json'), JSON.stringify({ schemaVersion: 1, keys: { [legacyRecord.id]: legacyRecord } }), { mode: 0o600 });
    const migrated = new TeamKeyStore({ home, teamStore: store });
    const list = migrated.publicRecords({ teamId: store.getActiveId() });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, legacyRecord.id);
    assert.equal(list[0].teamId, store.getActiveId());
    const migratedFile = JSON.parse(fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8'));
    assert.equal(migratedFile.schemaVersion, 2);
    assert.equal(migratedFile.keys[legacyRecord.id].teamId, store.getActiveId());
    const authRecords = readTeamKeyAuthRecords(home);
    assert.equal(authRecords.length, 1);
    assert.equal(authRecords[0].teamId, store.getActiveId());
  } finally {
    removeDir(home);
  }
});

test('v0.13 personal-outside: отдельный личный ключ вне команды, несколько активных, reveal, без команды и синхронизации', () => {
  const home = makeTempHome('byokdock-v013-outside-');
  try {
    const store = new TeamStore({ home });
    const local = store.ensureIdentity();
    const personal = new PersonalKeyStore({ home, teamStore: store });
    const first = personal.createKey({ label: 'Мой личный', actorId: local.deviceId });
    assert.equal(first.record.type, 'personal-outside');
    assert.equal(first.record.teamId, undefined);
    assert.match(first.secretKey, /^byokdock_/);
    assert.equal(fs.existsSync(path.join(home, 'team-keys.json')), false, 'не пишется в командные ключи');
    const raw = fs.readFileSync(path.join(home, 'personal-keys.json'), 'utf8');
    assert.equal(raw.includes(first.secretKey), false, 'открытый ключ не хранится');
    assert.equal((fs.statSync(path.join(home, 'personal-keys.json')).mode & 0o777), 0o600);
    assert.equal(personal.activeKey().id, first.record.id);
    assert.equal(personal.publicState().active, true);
    assert.equal(personal.publicState().capabilities.limitAllowed, false);
    const reveal = personal.takeReveal(local.deviceId, first.record.id);
    assert.equal(reveal.secretKey, first.secretKey);
    assert.equal(personal.takeReveal(local.deviceId, first.record.id), null, 'показывается один раз');

    const second = personal.createKey({ label: 'Новый личный', actorId: local.deviceId });
    assert.equal(personal.activeKey().id, second.record.id);
    assert.equal(personal.activeRecords().length, 2, 'v0.22: активных личных ключей может быть несколько');
    const old = personal.get(first.record.id);
    assert.equal(old.revokedAt, null, 'прежний ключ не отзывается при создании нового');
    assert.equal(old.revokedReason, null);
    assert.equal(old.replacedBy, null);

    const custom = personal.setKey({ value: generateHubKey(), label: 'Свой', actorId: local.deviceId });
    assert.equal(personal.activeKey().id, custom.record.id);
    assert.equal(personal.activeRecords().length, 3, 'все три личных ключа активны');
    const auth = readPersonalKeyAuthRecords(home);
    assert.equal(auth.length, 3);
    assert.ok(auth.some((r) => r.keyId === first.record.id));
    assert.ok(auth.some((r) => r.keyId === second.record.id));
    assert.ok(auth.some((r) => r.keyId === custom.record.id));
    assert.equal(auth[0].type, 'personal-outside');
    assert.equal(auth[0].teamId, null);
    assert.equal(auth[0].deviceId, local.deviceId);
    assert.equal(JSON.stringify(personal.publicState()).includes(auth[0].keyHash), false, 'хеш не возвращается в UI');

    // На полностью личный ключ лимит поставить нельзя.
    const target = limitTargetInfo({ home, keyId: custom.record.id });
    assert.equal(target.allowed, false);
    assert.equal(target.type, 'personal-outside');
    assert.match(target.reason, /нельзя/);
  } finally {
    removeDir(home);
  }
});

test('v0.13 auth: шлюз принимает три типа ключей; личный вне команды не привязан к команде', async () => {
  const home = makeTempHome('byokdock-v013-auth-');
  const mock = await startMockProvider({ key: MOCK_KEY });
  try {
    const store = new TeamStore({ home, deviceName: 'Локальный Mac' });
    const teamA = store.createTeam({ label: 'команда', name: 'Первая' });
    const local = store.ensureIdentity();
    const keys = new TeamKeyStore({ home, teamStore: store });
    const teamKeyA = keys.createKey({ type: 'team', label: 'Общий A', actorId: local.deviceId });
    expectCode(() => keys.createKey({ type: 'personal', label: 'Личный A', actorId: local.deviceId }), 'KEY_TYPE_REMOVED');
    const personalA = addLegacyPersonalRecord(home, {
      teamId: teamA.id,
      deviceId: local.deviceId,
      createdBy: local.deviceId,
      label: 'Личный A',
    });
    keys._data = undefined;
    store.createTeam({ label: 'команда', name: 'Вторая' });
    const teamKeyB = keys.createKey({ type: 'team', label: 'Общий B', actorId: local.deviceId });
    const personal = new PersonalKeyStore({ home, teamStore: store });
    const outside = personal.createKey({ label: 'Вне команды', actorId: local.deviceId });

    const gateway = await startGateway({
      config: { version: '0.23.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha'] } } },
      keys: { mock: MOCK_KEY },
      authRecord: createHubKeyRecord(HUB_KEY),
      getExtraAuthRecords: () => [...readTeamKeyAuthRecords(home), ...readPersonalKeyAuthRecords(home)],
      usageHome: home,
    });
    try {
      for (const secret of [teamKeyA.secretKey, personalA.secretKey, teamKeyB.secretKey, outside.secretKey]) {
        const res = await requestJson(`${gateway.url}/v1/chat/completions`, {
          method: 'POST',
          token: secret,
          body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'привет' }] },
        });
        assert.equal(res.status, 200);
      }
      const records = readLedgerRecords(home);
      const byKey = (id) => records.find((r) => r.keyId === id);
      const recTeamA = byKey(teamKeyA.record.id);
      assert.equal(recTeamA.keyType, 'team');
      assert.equal(recTeamA.teamId, teamA.id);
      assert.equal(recTeamA.deviceId, null);
      const recPersonalA = byKey(personalA.record.id);
      assert.equal(recPersonalA.keyType, 'personal');
      assert.equal(recPersonalA.teamId, teamA.id);
      assert.equal(recPersonalA.deviceId, local.deviceId);
      const recTeamB = byKey(teamKeyB.record.id);
      assert.equal(recTeamB.teamId, store.getActiveId());
      assert.notEqual(recTeamB.teamId, teamA.id, 'ключ второй команды атрибутирован своей команде');
      const recOutside = byKey(outside.record.id);
      assert.equal(recOutside.keyType, 'personal-outside');
      assert.equal(recOutside.teamId, null, 'личный вне команды не относится к командам');
      assert.equal(recOutside.deviceId, local.deviceId);
      const rawLedger = fs.readdirSync(path.join(home, 'usage')).map((n) => fs.readFileSync(path.join(home, 'usage', n), 'utf8')).join('');
      assert.equal(rawLedger.includes(outside.secretKey), false);
    } finally {
      await gateway.close();
    }
  } finally {
    await mock.close();
    removeDir(home);
  }
});

test('v0.13 groups: встроенные и свои группы из устройств и аккаунтов; право limits.manage', () => {
  const home = makeTempHome('byokdock-v013-groups-');
  try {
    const store = new TeamStore({ home, deviceName: 'Владелец' });
    const team = store.createTeam({ label: 'команда', name: 'Студия' });
    const owner = store.ensureIdentity().deviceId;
    const main = fakeDevice('Основной');
    const member = fakeDevice('Участник');
    store.addPairedDevice({ device: main, role: 'main', pin: main.pin, address: main.address });
    store.addPairedDevice({ device: member, role: 'member', pin: member.pin, address: member.address });

    // Локальный аккаунт и привязка к нему устройства участника.
    const accounts = new AccountStore({ home });
    const reg = accounts.register({ login: 'member@example.invalid', password: 'test-pass-12345', displayName: 'Участник Акк' });
    accounts.bindDevice(reg.session.token, {
      deviceId: member.deviceId,
      name: member.name,
      publicKey: member.publicKey,
      platform: 'Linux',
    }, { team });

    const builtins = store.listMemberGroups(team.id);
    assert.deepEqual(builtins.slice(0, 2).map((g) => g.id), ['main', 'members']);
    assert.deepEqual(builtins[0].deviceIds, [main.deviceId]);
    assert.deepEqual(builtins[1].deviceIds, [member.deviceId]);

    // Основное устройство без права limits.manage группу создать не может.
    expectCode(() => store.createMemberGroup({ name: 'Дизайнеры', devices: [member.deviceId], actorId: main.deviceId }), 'TEAM_FORBIDDEN');
    // Участник без права — тоже.
    expectCode(() => store.createMemberGroup({ name: 'Дизайнеры', devices: [member.deviceId], actorId: member.deviceId }), 'TEAM_FORBIDDEN');

    // Владелец выдаёт участнику право limits.manage (выше основного можно, выше владельца нельзя).
    store.setPermission({ deviceId: member.deviceId, permission: 'limits.manage', enabled: true, actorId: owner });
    assert.equal(store.can(member.deviceId, 'limits.manage'), true);
    assert.equal(store.can(main.deviceId, 'limits.manage'), false);
    expectCode(() => store.setPermission({ deviceId: owner, permission: 'limits.manage', enabled: false, actorId: owner }), 'TEAM_OWNER_ALL');
    assert.deepEqual(new Set(store.effectivePermissions(owner)), new Set(PERMISSIONS), 'у владельца все права');
    // Не-владелец не может выдать limits.manage другому.
    expectCode(() => store.setPermission({ deviceId: main.deviceId, permission: 'limits.manage', enabled: true, actorId: member.deviceId }), 'TEAM_OWNER_ONLY');

    const custom = store.createMemberGroup({
      name: 'Дизайнеры',
      devices: [member.deviceId],
      accounts: [reg.account.id],
      actorId: member.deviceId,
    });
    assert.match(custom.id, /^grp_[0-9a-f]{16}$/);
    assert.deepEqual(custom.devices, [member.deviceId]);
    assert.deepEqual(custom.accounts, [reg.account.id]);
    expectCode(() => store.createMemberGroup({ name: '', devices: [member.deviceId], actorId: owner }), 'TEAM_BAD_NAME');
    expectCode(() => store.createMemberGroup({ name: 'Пусто', devices: [], accounts: [], actorId: owner }), 'TEAM_BAD_GROUP_EMPTY');
    expectCode(() => store.createMemberGroup({ name: 'Чужое', devices: ['dev_0000000000000000'], actorId: owner }), 'TEAM_BAD_GROUP_DEVICE');
    expectCode(() => store.createMemberGroup({ name: 'Чужой акк', devices: [main.deviceId], accounts: ['acc_0000000000000000'], actorId: owner }), 'TEAM_BAD_GROUP_ACCOUNT');

    const listed = store.listMemberGroups(team.id);
    const found = listed.find((g) => g.id === custom.id);
    assert.ok(found);
    assert.equal(found.builtin, false);
    assert.ok(found.devices.some((d) => d.deviceId === member.deviceId));
    assert.ok(found.accounts.some((a) => a.accountId === reg.account.id));
    const memberAccount = accounts.accountDirectory ? null : null;
    void memberAccount;
    const accountIds = store.memberGroupIdsForDevice(team.id, member.deviceId, reg.account.id);
    assert.ok(accountIds.includes('members'), 'встроенная группа участников');
    assert.ok(accountIds.includes(custom.id), 'своя группа по устройству/аккаунту');
    assert.equal(store.memberGroupIdsForDevice(team.id, main.deviceId).includes('main'), true);

    // Группы сохраняются на диске и попадают в снимок синхронизации команды.
    const reloaded = new TeamStore({ home });
    assert.equal(reloaded.listMemberGroups(team.id).some((g) => g.id === custom.id), true);
    const snapshot = reloaded.buildTeamSyncPayload(team.id);
    assert.equal(snapshot.memberGroups.length, 1);
    assert.equal(snapshot.memberGroups[0].name, 'Дизайнеры');
    reloaded.applyTeamSync(snapshot, { actorId: owner, teamId: team.id });
    assert.equal(reloaded.listMemberGroups(team.id).some((g) => g.name === 'Дизайнеры'), true);

    // Удалять встроенные группы нельзя; свою — можно владельцем или с правом.
    expectCode(() => store.deleteMemberGroup({ groupId: 'main', actorId: owner }), 'TEAM_GROUP_BUILTIN');
    const updated = store.updateMemberGroup({ groupId: custom.id, name: 'Креатив', actorId: member.deviceId });
    assert.equal(updated.name, 'Креатив');
    const removed = store.deleteMemberGroup({ groupId: custom.id, actorId: owner });
    assert.equal(removed.removed, true);
    assert.equal(store.listMemberGroups(team.id).some((g) => g.id === custom.id), false);

    const pub = store.publicTeam(team.id);
    assert.equal(pub.capabilities.canManageGroups, true, 'владелец управляет группами');
    assert.equal(Array.isArray(pub.team.memberGroups), true);
  } finally {
    removeDir(home);
  }
});

test('v0.13 limits: strictest из лимитов ключа и групп; personal-outside без лимитов; лимит субъекта только на командный ключ', () => {
  const home = makeTempHome('byokdock-v013-limits-');
  try {
    const now = new Date(2026, 11, 26, 12, 0, 0).getTime();
    const store = new LimitsStore({ home, now: () => now });
    const ledger = new UsageLedger({ home, now: () => now });
    const keyId = 'key_0123456789abcdef';
    const teamId = 'team_0123456789abcdef';
    const mainDevice = 'dev_00000000000000aa';

    // Ключевой лимит 100 (жёсткий), лимит группы «Основные» 50 (мягкий).
    store.set({ keyId, period: 'day', tokenLimit: 100, behavior: 'hard' }, { actor: 'owner' });
    const subject = store.setSubjectLimit({
      keyId, teamId, subjectKind: 'group', subjectId: 'main', period: 'day', tokenLimit: 50, behavior: 'soft',
    }, { actor: 'owner' });
    assert.equal(subject.subjectKind, 'group');
    assert.equal(fs.readFileSync(path.join(home, 'usage-limits.json'), 'utf8').includes('"schemaVersion": 2'), true);

    ledger.record({ at: now, requestId: 'req_00000000000000a1', keyId, keyType: 'team', teamId, alias: 'mock', model: 'alpha', promptTokens: 40, completionTokens: 20 });
    const subjects = [{ kind: 'group', id: 'main' }, { kind: 'device', id: mainDevice }];
    // 60 токенов: ключевой лимит 100 не превышен, групповой 50 (мягкий) превышен → warn.
    const warn = evaluateRequestLimits({ limitsStore: store, ledger, keyId, keyType: 'team', subjects, atMs: now });
    assert.equal(warn.action, 'warn');
    assert.equal(warn.source, 'group:main');
    assert.equal(warn.used, 60);

    // Добавляем жёсткий лимит устройства 30 → он строже мягкого warn.
    store.setSubjectLimit({ keyId, teamId, subjectKind: 'device', subjectId: mainDevice, period: 'day', tokenLimit: 30, behavior: 'hard' }, { actor: 'owner' });
    const blocked = evaluateRequestLimits({ limitsStore: store, ledger, keyId, keyType: 'team', subjects, atMs: now });
    assert.equal(blocked.action, 'block');
    assert.equal(blocked.source, `device:${mainDevice}`);

    // При 110 токенах ключевой жёсткий лимит тоже превышен — выбирается самый строгий (block).
    ledger.record({ at: now, requestId: 'req_00000000000000a2', keyId, keyType: 'team', teamId, alias: 'mock', model: 'alpha', promptTokens: 50, completionTokens: 0 });
    const stillBlocked = evaluateRequestLimits({ limitsStore: store, ledger, keyId, keyType: 'team', subjects, atMs: now });
    assert.equal(stillBlocked.action, 'block');
    assert.equal(stillBlocked.decisions.length, 3, 'ключ + группа + устройство');
    assert.ok(stillBlocked.decisions.some((d) => d.source === 'key' && d.action === 'block'));

    // Личный в команде: лимит ключа работает, субъектные лимиты не применяются.
    const personalId = 'key_0123456789abcdea';
    store.set({ keyId: personalId, period: 'day', tokenLimit: 10, behavior: 'hard' }, { actor: 'owner' });
    ledger.record({ at: now, requestId: 'req_00000000000000a3', keyId: personalId, keyType: 'personal', teamId, alias: 'mock', model: 'alpha', promptTokens: 11, completionTokens: 0 });
    const personalDecision = evaluateRequestLimits({ limitsStore: store, ledger, keyId: personalId, keyType: 'personal', subjects, atMs: now });
    assert.equal(personalDecision.action, 'block');
    assert.equal(personalDecision.source, 'key');

    // Личный вне команды: даже при наличии записи лимита не ограничивается.
    const outsideId = 'key_0123456789abcdefb';
    store.set({ keyId: outsideId, period: 'day', tokenLimit: 1, behavior: 'hard' }, { actor: 'owner' });
    const outsideDecision = evaluateRequestLimits({ limitsStore: store, ledger, keyId: outsideId, keyType: 'personal-outside', subjects: [{ kind: 'group', id: 'main' }], atMs: now });
    assert.equal(outsideDecision.action, 'allow');

    const snap = subjectLimitsSnapshot({ limitsStore: store, ledger, atMs: now, keyMeta: { [keyId]: { label: 'Общий', type: 'team' } } });
    assert.equal(snap.length, 2);
    assert.equal(snap[0].keyLabel, 'Общий');

    // Валидация субъектных лимитов.
    assert.throws(() => store.setSubjectLimit({ keyId: 'hub', teamId, subjectKind: 'group', subjectId: 'main', period: 'day', tokenLimit: 1, behavior: 'hard' }), (err) => err instanceof UsageLimitError && err.code === 'LIMITS_BAD_KEY');
    assert.throws(() => store.setSubjectLimit({ keyId, teamId, subjectKind: 'group', subjectId: 'bad', period: 'day', tokenLimit: 1, behavior: 'hard' }), (err) => err.code === 'LIMITS_BAD_SUBJECT');
    assert.throws(() => store.setSubjectLimit({ keyId, teamId: 'bad', subjectKind: 'group', subjectId: 'main', period: 'day', tokenLimit: 1, behavior: 'hard' }), (err) => err.code === 'LIMITS_BAD_TEAM');

    assert.equal(store.removeSubjectLimit(keyId, 'group', 'main'), true);
    assert.equal(store.removeSubjectLimit(keyId, 'group', 'main'), false);
    assert.equal(store.getSubjectLimits({ keyId }).length, 1);

    // Миграция файла лимитов v1 читается как v2.
    fs.writeFileSync(path.join(home, 'usage-limits.json'), JSON.stringify({ schemaVersion: 1, limits: { hub: { keyId: 'hub', period: 'day', tokenLimit: 5, behavior: 'soft', enabled: true } } }), { mode: 0o600 });
    const legacy = new LimitsStore({ home, now: () => now });
    assert.equal(legacy.get('hub').tokenLimit, 5);
    assert.deepEqual(legacy.getSubjectLimits(), []);
  } finally {
    removeDir(home);
  }
});

test('v0.13 API/шлюз: лимиты групп и ключей, запрет лимита на personal-outside, права limits.manage', async () => {
  const home = makeTempHome('byokdock-v013-gateway-');
  const mock = await startMockProvider({ key: MOCK_KEY });
  try {
    const store = new TeamStore({ home, deviceName: 'Владелец' });
    const team = store.createTeam({ label: 'команда', name: 'Команда' });
    const owner = store.ensureIdentity().deviceId;
    const main = fakeDevice('Основной');
    store.addPairedDevice({ device: main, role: 'main', pin: main.pin, address: main.address });
    const keys = new TeamKeyStore({ home, teamStore: store });
    const teamKey = keys.createKey({ type: 'team', label: 'Общий', actorId: owner });
    const personalKey = addLegacyPersonalRecord(home, {
      teamId: team.id,
      deviceId: main.deviceId,
      createdBy: main.deviceId,
      label: 'Личный',
    });
    keys._data = undefined;
    const personal = new PersonalKeyStore({ home, teamStore: store });
    const outside = personal.createKey({ label: 'Вне команды', actorId: owner });
    const group = store.createMemberGroup({ name: 'Своя', devices: [owner], actorId: owner });

    const gateway = await startGateway({
      config: { version: '0.23.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha'] } } },
      keys: { mock: MOCK_KEY },
      authRecord: createHubKeyRecord(HUB_KEY),
      getExtraAuthRecords: () => [...readTeamKeyAuthRecords(home), ...readPersonalKeyAuthRecords(home)],
      usageHome: home,
    });
    try {
      // На personal-outside лимит нельзя.
      const deniedOutside = await requestJson(`${gateway.url}/api/usage/limits`, {
        method: 'POST', token: HUB_KEY,
        body: { keyId: outside.record.id, period: 'day', tokenLimit: 100, behavior: 'hard' },
      });
      assert.equal(deniedOutside.status, 400);
      assert.match(deniedOutside.json.error.message, /нельзя/i);

      // На командный ключ общий лимит можно.
      const teamLimit = await requestJson(`${gateway.url}/api/usage/limits`, {
        method: 'POST', token: HUB_KEY,
        body: { keyId: teamKey.record.id, period: 'day', tokenLimit: 100000, behavior: 'soft' },
      });
      assert.equal(teamLimit.status, 200);
      assert.equal(teamLimit.json.capabilities.canManageGroups, true);

      // На личный в команде — можно.
      const personalLimit = await requestJson(`${gateway.url}/api/usage/limits`, {
        method: 'POST', token: HUB_KEY,
        body: { keyId: personalKey.record.id, period: 'day', tokenLimit: 100000, behavior: 'hard' },
      });
      assert.equal(personalLimit.status, 200);

      // Субъектный лимит на личный ключ — нельзя (только командный).
      const badSubject = await requestJson(`${gateway.url}/api/usage/limits`, {
        method: 'POST', token: HUB_KEY,
        body: { keyId: personalKey.record.id, teamId: team.id, subjectKind: 'group', subjectId: 'main', period: 'day', tokenLimit: 10, behavior: 'hard' },
      });
      assert.equal(badSubject.status, 400);
      assert.match(badSubject.json.error.message, /командн/i);

      // Лимит группы на командный ключ: жёсткий, 1 токен.
      const groupLimit = await requestJson(`${gateway.url}/api/usage/limits`, {
        method: 'POST', token: HUB_KEY,
        body: { keyId: teamKey.record.id, teamId: team.id, subjectKind: 'group', subjectId: group.id, period: 'day', tokenLimit: 1, behavior: 'hard' },
      });
      assert.equal(groupLimit.status, 200);
      assert.equal(groupLimit.json.subjectLimits.length, 1);
      assert.equal(groupLimit.json.subjectLimits[0].subjectId, group.id);
      assert.ok(groupLimit.json.groups.some((g) => g.id === group.id && g.teamId === team.id));

      // Локальное устройство владельца входит в свою группу → запрос командным ключом учитывается.
      const subjects = teamKeySubjectsForRequest({ home, auth: { keyType: 'team', keyId: teamKey.record.id, teamId: team.id } });
      assert.ok(subjects.some((s) => s.kind === 'group' && s.id === group.id));
      const first = await requestJson(`${gateway.url}/v1/chat/completions`, {
        method: 'POST', token: teamKey.secretKey,
        body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'первый' }] },
      });
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('x-byokdock-limit-warning'), null);
      const second = await requestJson(`${gateway.url}/v1/chat/completions`, {
        method: 'POST', token: teamKey.secretKey,
        body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'второй' }] },
      });
      assert.equal(second.status, 429, 'жёсткий лимит группы срабатывает до провайдера');
      const records = readLedgerRecords(home).filter((r) => r.keyId === teamKey.record.id);
      assert.equal(records.some((r) => r.status === 'limit_exceeded'), true);

      // Личный вне команды не ограничен даже при лимите команды.
      const outsideRes = await requestJson(`${gateway.url}/v1/chat/completions`, {
        method: 'POST', token: outside.secretKey,
        body: { model: 'mock/alpha', messages: [{ role: 'user', content: 'личный' }] },
      });
      assert.equal(outsideRes.status, 200);

      // Member без права limits.manage не может менять субъектные лимиты; после выдачи права — может.
      const memberKey = addLegacyPersonalRecord(home, {
        teamId: team.id,
        deviceId: main.deviceId,
        createdBy: owner,
        label: 'Личный участника',
      });
      store.setPermission({ deviceId: main.deviceId, permission: 'keys.view', enabled: true, actorId: owner });
      const deniedSubject = await requestJson(`${gateway.url}/api/usage/limits`, {
        method: 'POST', token: memberKey.secretKey,
        body: { keyId: teamKey.record.id, teamId: team.id, subjectKind: 'group', subjectId: 'main', period: 'day', tokenLimit: 5, behavior: 'soft' },
      });
      assert.equal(deniedSubject.status, 403);
      store.setPermission({ deviceId: main.deviceId, permission: 'limits.manage', enabled: true, actorId: owner });
      const allowedSubject = await requestJson(`${gateway.url}/api/usage/limits`, {
        method: 'POST', token: memberKey.secretKey,
        body: { keyId: teamKey.record.id, teamId: team.id, subjectKind: 'group', subjectId: 'main', period: 'day', tokenLimit: 5, behavior: 'soft' },
      });
      assert.equal(allowedSubject.status, 200);

      // Удаление субъектного лимита через query и возврат списка.
      const removed = await requestJson(`${gateway.url}/api/usage/limits/${teamKey.record.id}?subjectKind=group&subjectId=${encodeURIComponent(group.id)}`, {
        method: 'DELETE', token: HUB_KEY,
      });
      assert.equal(removed.status, 200);
      assert.equal(removed.json.existed, true);
      const list = await requestJson(`${gateway.url}/api/usage/limits`, { token: HUB_KEY });
      assert.equal(list.status, 200);
      assert.equal(list.json.subjectLimits.some((s) => s.subjectId === group.id), false);
      assert.equal(list.json.keys.some((k) => k.keyId === outside.record.id && k.limitAllowed === false), true);
    } finally {
      await gateway.close();
    }
  } finally {
    await mock.close();
    removeDir(home);
  }
});

test('v0.13 controller: команды групп и личного ключа вне команды доступны мосту', async () => {
  const home = makeTempHome('byokdock-v013-ctl-');
  try {
    const { DeviceController } = await import('../src/device-controller.mjs');
    const ctl = new DeviceController({ home, agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null } });
    const created = await ctl.handleCommand('team.create', { label: 'команда', name: 'Моя' });
    const teamId = created.team.id;
    const outsider = await ctl.handleCommand('keys.outside.create', { label: 'Мой личный' });
    assert.equal(outsider.key.type, 'personal-outside');
    assert.equal(outsider.status.personalKey.active, true);
    assert.match(outsider.secretKey, /^byokdock_/);
    const setOutside = await ctl.handleCommand('keys.outside.set', { value: generateHubKey(), label: 'Свой' });
    assert.equal(setOutside.key.label, 'Свой');
    const revealOutside = await ctl.handleCommand('keys.outside.reveal', { keyId: setOutside.key.id });
    assert.equal(revealOutside.reveal.secretKey, setOutside.secretKey);

    const memberKey = await ctl.handleCommand('keys.create', { type: 'team', label: 'Общий' });
    assert.equal(memberKey.key.teamId, teamId);
    const group = await ctl.handleCommand('team.group.create', { name: 'Группа', devices: [ctl.store.ensureIdentity().deviceId] });
    assert.match(group.group.id, /^grp_/);
    const renamed = await ctl.handleCommand('team.group.update', { groupId: group.group.id, name: 'Новое имя' });
    assert.equal(renamed.group.name, 'Новое имя');
    const deleted = await ctl.handleCommand('team.group.delete', { groupId: group.group.id });
    assert.equal(deleted.removed, group.group.id);
    await ctl.agent.close({ disposeServer: false });
  } finally {
    removeDir(home);
  }
});
