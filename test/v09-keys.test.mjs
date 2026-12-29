import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempHome, removeDir } from './helpers.mjs';
import { TeamStore, TeamError } from '../src/team.mjs';
import { TeamKeyStore, isValidByokKey } from '../src/team-keys.mjs';
import { createHubKeyRecord, generateHubKey, verifyHubKey } from '../src/auth.mjs';
import { generateDeviceKeys, deviceIdFromPublicKey } from '../src/device-identity.mjs';

function fakeDevice(name) {
  const keys = generateDeviceKeys();
  return {
    deviceId: deviceIdFromPublicKey(keys.publicKey),
    name,
    publicKey: keys.publicKey,
    platform: 'Linux',
    pin: 'd'.repeat(64),
    address: { host: '127.0.0.1', port: 8788 },
  };
}

function setup() {
  const home = makeTempHome('byokdock-keys-');
  const store = new TeamStore({ home, deviceName: 'Владелец' });
  store.createTeam({ label: 'команда', name: 'Дом' });
  const owner = store.getIdentity().deviceId;
  const main = fakeDevice('Основной');
  const member = fakeDevice('Участник');
  store.addPairedDevice({ device: main, role: 'main', pin: main.pin, address: main.address });
  store.addPairedDevice({ device: member, role: 'member', pin: member.pin, address: member.address });
  const keys = new TeamKeyStore({ home, teamStore: store });
  return { home, store, keys, owner, main, member };
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof TeamError && err.code === code);
}

/** Старая personal-запись (тип убран в v0.22) в team-keys.json — для тестов чтения/синка. */
function seedLegacyPersonal(home, { teamId, deviceId, label, createdBy = deviceId }) {
  const secret = generateHubKey();
  const id = `key_${crypto.randomBytes(8).toString('hex')}`;
  const file = path.join(home, 'team-keys.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    data = { schemaVersion: 2, keys: {} };
  }
  if (!data.keys) data.keys = {};
  data.schemaVersion = 2;
  data.keys[id] = {
    id,
    teamId,
    type: 'personal',
    label,
    deviceId,
    createdBy,
    createdAt: '2026-12-20T10:00:00.000Z',
    version: 1,
    revokedAt: null,
    revokedByVote: null,
    revokedReason: null,
    replacedBy: null,
    hash: createHubKeyRecord(secret),
  };
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  return { record: { id, teamId, type: 'personal', label, deviceId, createdBy }, secretKey: secret };
}

test('v0.9 keys: командные и личные BYOK-ключи, права и замена своего ключа', () => {
  const { home, store, keys, owner, main, member } = setup();
  try {
    // Командный ключ создаёт владелец; значение показывается один раз и не хранится на диске.
    const teamKey = keys.createKey({ type: 'team', label: 'Общий', actorId: owner });
    assert.equal(isValidByokKey(teamKey.secretKey), true);
    assert.equal(teamKey.record.type, 'team');
    assert.equal(teamKey.record.revoked, false);
    assert.equal(JSON.stringify(teamKey.record).includes(teamKey.secretKey), false);
    assert.equal(JSON.stringify(teamKey.record).includes('keyHash'), false);
    const rawFile = fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8');
    assert.equal(rawFile.includes(teamKey.secretKey), false);
    assert.equal(fs.statSync(path.join(home, 'team-keys.json')).mode & 0o777, 0o600);
    const auth = keys.localAuthRecords();
    assert.equal(verifyHubKey(teamKey.secretKey, auth.find((r) => r.keyId === teamKey.record.id)), true);
    assert.equal(verifyHubKey('byokdock_wrong_wrong_wrong_wrong_wrong', auth[0]), false);

    // Неограниченное число командных ключей.
    const second = keys.createKey({ type: 'team', label: 'Второй', actorId: owner });
    assert.notEqual(second.record.id, teamKey.record.id);
    assert.equal(keys.publicRecords().filter((r) => r.type === 'team').length, 2);

    // Участник без keys.manage не создаёт командный ключ.
    expectCode(() => keys.createKey({ type: 'team', label: 'Хак', actorId: member.deviceId }), 'KEY_FORBIDDEN');
    // Личный-командный тип убран: создание отклоняется с KEY_TYPE_REMOVED (и себе, и другому).
    expectCode(() => keys.createKey({ type: 'personal', deviceId: main.deviceId, actorId: member.deviceId }), 'KEY_TYPE_REMOVED');
    expectCode(() => keys.createKey({ type: 'personal', label: 'Мой', actorId: member.deviceId }), 'KEY_TYPE_REMOVED');

    // Владелец выдаёт member keys.manage — тот может создавать командные ключи.
    store.setPermission({ deviceId: member.deviceId, permission: 'keys.manage', enabled: true, actorId: owner });
    expectCode(() => keys.createKey({ type: 'personal', label: 'Ноутбук', deviceId: main.deviceId, actorId: member.deviceId }), 'KEY_TYPE_REMOVED');
    const teamByMember = keys.createKey({ type: 'team', label: 'От участника', actorId: member.deviceId });
    assert.equal(teamByMember.record.type, 'team');

    // Ручное задание/замена своего ключа тоже убраны.
    const chosen = 'byokdock_my_own_key_0123456789abcdefghijklmnop';
    expectCode(() => keys.setPersonalKey({ value: chosen, label: 'Свой ключ', actorId: main.deviceId }), 'KEY_TYPE_REMOVED');
    expectCode(() => keys.setPersonalKey({ value: 'not-a-key', actorId: main.deviceId }), 'KEY_TYPE_REMOVED');

    // Публичное состояние не содержит хешей и открытых ключей; личных-командных нет.
    const pub = keys.publicState({ deviceId: member.deviceId });
    const pubJson = JSON.stringify(pub);
    assert.equal(pubJson.includes(teamKey.secretKey), false);
    assert.equal(pubJson.includes('keyHash'), false);
    assert.equal(pub.personal.active, false);
    assert.equal(pub.personal.record, null);
    assert.equal(pub.records.every((record) => record.type === 'team'), true);
    assert.equal(pub.capabilities.canManageKeys, true);
  } finally {
    removeDir(home);
  }
});

test('v0.9 keys: авто-создание личного ключа убрано (KEY_TYPE_REMOVED), настройки personalRequired сохраняются', () => {
  const { home, store, keys, owner, main, member } = setup();
  try {
    // Участник при вступлении больше не получает личный-командный ключ.
    expectCode(() => keys.ensurePersonalKey(member.deviceId), 'KEY_TYPE_REMOVED');
    expectCode(() => keys.ensurePersonalKey(owner), 'KEY_TYPE_REMOVED');
    expectCode(() => keys.ensurePersonalKey(main.deviceId), 'KEY_TYPE_REMOVED');
    assert.equal(keys.activePersonalFor(member.deviceId), null);
    assert.equal(keys.activePersonalKeysFor(member.deviceId).length, 0);

    // Настройки personalRequired по-прежнему доступны и сохраняются (совместимость данных).
    const member2 = fakeDevice('Второй участник');
    store.addPairedDevice({ device: member2, role: 'member', pin: member2.pin, address: member2.address });
    store.updateKeySettings({ personalRequired: false, actorId: owner });
    expectCode(() => keys.ensurePersonalKey(member2.deviceId), 'KEY_TYPE_REMOVED');
    store.updateKeySettings({ personalRequired: true, actorId: owner });
    store.updateKeySettings({ deviceId: member2.deviceId, exempt: true, actorId: owner });
    expectCode(() => keys.ensurePersonalKey(member2.deviceId), 'KEY_TYPE_REMOVED');
    assert.equal(store.getSettings().key.personalOptionalFor.includes(member2.deviceId), true);
    store.updateKeySettings({ deviceId: member2.deviceId, exempt: false, actorId: owner });

    // Чужие права: участник без keys.manage не меняет настройки.
    expectCode(() => store.updateKeySettings({ personalRequired: false, actorId: member.deviceId }), 'TEAM_FORBIDDEN');
    // Владелец может выключить для команды; настройка сохраняется на диске.
    store.updateKeySettings({ personalRequired: false, actorId: owner });
    const reloaded = new TeamStore({ home });
    assert.equal(reloaded.getSettings().key.personalRequired, false);
    // Настройка публична в снимке команды (для UI), без секретов.
    const pub = reloaded.publicTeam();
    assert.equal(pub.team.settings.key.personalRequired, false);
    assert.equal(JSON.stringify(pub).includes('keyHash'), false);
  } finally {
    removeDir(home);
  }
});

test('v0.9 keys: union по id, удаление BYOK-ключа только с прошедшим голосованием, права при sync', () => {
  const a = setup();
  const bHome = makeTempHome('byokdock-keys-b-');
  try {
    const bStore = new TeamStore({ home: bHome, deviceName: 'Другой' });
    const team = a.store.getTeam();
    const ownerInfo = a.store.publicDevice();
    bStore.acceptPairing({
      teamInfo: { id: team.id, label: team.label, name: team.name, ownerDeviceId: team.ownerDeviceId, createdAt: team.createdAt },
      main: { ...ownerInfo, platform: ownerInfo.platform },
      ownRole: 'main',
    });
    const bLocal = bStore.ensureIdentity().deviceId;
    // B — реальное устройство команды A (main); добавляем его в состав A для проверки прав.
    a.store.addPairedDevice({ device: bStore.publicDevice(), role: 'main', pin: 'e'.repeat(64), address: { host: '127.0.0.1', port: 8788 } });

    // A создаёт командный ключ; у B — старая personal-запись (тип убран, читается для sync).
    const teamKey = a.keys.createKey({ type: 'team', label: 'Общий', actorId: a.owner });
    const bPersonal = seedLegacyPersonal(bHome, { teamId: team.id, deviceId: bLocal, label: 'B личный' });
    const bKeys = new TeamKeyStore({ home: bHome, teamStore: bStore });
    expectCode(() => bKeys.createKey({ type: 'personal', label: 'Нельзя', actorId: bLocal }), 'KEY_TYPE_REMOVED');

    // Union: B получает запись A (createdBy — владелец; actorId — владелец).
    const sum1 = bKeys.applySync(a.keys.buildSyncPayload(), { actorId: a.owner, isVotePassed: () => false });
    assert.equal(sum1.added, 1);
    assert.equal(bKeys.get(teamKey.record.id).label, 'Общий');
    // A получает запись B (createdBy — B; actorId — B, свой ключ — можно).
    const sum2 = a.keys.applySync(bKeys.buildSyncPayload(), { actorId: bLocal, isVotePassed: () => false });
    assert.equal(sum2.added, 1);
    assert.equal(a.keys.get(bPersonal.record.id).deviceId, bLocal);

    // Чужую новую запись участник без keys.manage подсунуть не может.
    const foreign = { ...teamKey.record, id: 'key_ffffffffffffffff', label: 'Подмена' };
    const foreignRaw = a.keys.buildSyncPayload().records[0];
    const forged = { ...foreignRaw, id: 'key_eeeeeeeeeeeeeeee', createdBy: a.main.deviceId, label: 'Форж' };
    const sum3 = a.keys.applySync({ records: [forged] }, { actorId: a.member.deviceId, isVotePassed: () => false });
    assert.equal(sum3.added, 0);
    assert.equal(a.keys.get('key_eeeeeeeeeeeeeeee'), null);
    assert.ok(foreign);

    // Удалённый без голосования (revokedAt с фейковым voteId) не принимается: ключ остаётся активным.
    const revokedRaw = { ...a.keys.get(teamKey.record.id), revokedAt: new Date().toISOString(), revokedByVote: 'vote_00000000deadbeef', revokedReason: 'vote', version: 2 };
    const sum4 = bKeys.applySync({ records: [revokedRaw] }, { actorId: a.owner, isVotePassed: () => false });
    assert.ok(sum4.updated <= 1);
    assert.equal(bKeys.get(teamKey.record.id).revokedAt, null);

    // С прошедшим голосованием — применяется.
    const sum5 = bKeys.applySync({ records: [revokedRaw] }, { actorId: a.owner, isVotePassed: (voteId) => voteId === 'vote_00000000deadbeef' });
    assert.equal(sum5.updated, 1);
    assert.ok(bKeys.get(teamKey.record.id).revokedAt);

    // Открытые значения ключей отсутствуют в снимке синхронизации.
    const json = JSON.stringify(a.keys.buildSyncPayload());
    assert.equal(json.includes(a.owner), true);
    assert.equal(json.includes(teamKey.secretKey), false);
    assert.equal(json.includes(bPersonal.secretKey), false);
  } finally {
    removeDir(a.home);
    removeDir(bHome);
  }
});
