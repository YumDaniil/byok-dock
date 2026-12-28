import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempHome, removeDir } from './helpers.mjs';
import { TeamStore, TeamError } from '../src/team.mjs';
import { TeamKeyStore, isValidByokKey } from '../src/team-keys.mjs';
import { verifyHubKey } from '../src/auth.mjs';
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

    // Участник без keys.manage не создаёт командный ключ и ключ другому.
    expectCode(() => keys.createKey({ type: 'team', label: 'Хак', actorId: member.deviceId }), 'KEY_FORBIDDEN');
    expectCode(() => keys.createKey({ type: 'personal', deviceId: main.deviceId, actorId: member.deviceId }), 'KEY_FORBIDDEN');
    // Но свой личный ключ участник может создать сам.
    const memberPersonal = keys.createKey({ type: 'personal', label: 'Мой', actorId: member.deviceId });
    assert.equal(memberPersonal.record.type, 'personal');
    assert.equal(memberPersonal.record.deviceId, member.deviceId);

    // Владелец выдаёт member keys.manage — тот может создавать ключи другим.
    store.setPermission({ deviceId: member.deviceId, permission: 'keys.manage', enabled: true, actorId: owner });
    const forMain = keys.createKey({ type: 'personal', label: 'Ноутбук', deviceId: main.deviceId, actorId: member.deviceId });
    assert.equal(forMain.record.deviceId, main.deviceId);
    const teamByMember = keys.createKey({ type: 'team', label: 'От участника', actorId: member.deviceId });
    assert.equal(teamByMember.record.type, 'team');

    // Замена своего личного ключа: старый помечается replaced, новый активен, работает только новый.
    const oldPersonal = keys.activePersonalFor(member.deviceId);
    const replaced = keys.createKey({ type: 'personal', label: 'Новый личный', actorId: member.deviceId });
    const oldRecord = keys.get(oldPersonal.id);
    assert.equal(oldRecord.revokedReason, 'replaced');
    assert.equal(oldRecord.replacedBy, replaced.record.id);
    assert.equal(keys.activePersonalFor(member.deviceId).id, replaced.record.id);
    assert.equal(keys.localAuthRecords().some((r) => r.keyId === oldPersonal.id), false);
    assert.equal(keys.localAuthRecords().some((r) => r.keyId === replaced.record.id), true);

    // Задать свой ключ вручную.
    const chosen = 'byokdock_my_own_key_0123456789abcdefghijklmnop';
    const set = keys.setPersonalKey({ value: chosen, label: 'Свой ключ', actorId: main.deviceId });
    assert.equal(set.secretKey, chosen);
    assert.equal(verifyHubKey(chosen, keys.localAuthRecords().find((r) => r.keyId === set.record.id)), true);
    expectCode(() => keys.setPersonalKey({ value: 'not-a-key', actorId: main.deviceId }), 'KEY_BAD_VALUE');
    // Дубликат ключа отклоняется.
    expectCode(() => keys.setPersonalKey({ value: chosen, actorId: member.deviceId }), 'KEY_DUPLICATE');

    // Публичное состояние не содержит хешей и открытых ключей.
    const pub = keys.publicState({ deviceId: member.deviceId });
    const pubJson = JSON.stringify(pub);
    assert.equal(pubJson.includes(teamKey.secretKey), false);
    assert.equal(pubJson.includes('keyHash'), false);
    assert.equal(pub.personal.active, true);
    assert.equal(pub.capabilities.canManageKeys, true);
  } finally {
    removeDir(home);
  }
});

test('v0.9 keys: обязательный личный ключ при вступлении и отключение для команды/участника', () => {
  const { home, store, keys, owner, main, member } = setup();
  try {
    // Участник при вступлении получает личный ключ (создаётся при ensurePersonalKey).
    const created = keys.ensurePersonalKey(member.deviceId);
    assert.equal(created.created, true);
    assert.equal(isValidByokKey(created.secretKey), true);
    assert.equal(keys.activePersonalFor(member.deviceId).id, created.record.id);
    // Повторно не создаётся.
    const again = keys.ensurePersonalKey(member.deviceId);
    assert.equal(again.created, false);
    // Владелец не получает автоматический личный ключ.
    const ownerAuto = keys.ensurePersonalKey(owner);
    assert.equal(ownerAuto.created, false);
    assert.equal(ownerAuto.skipped, true);
    // Основное устройство при вступлении тоже получает личный ключ.
    const mainCreated = keys.ensurePersonalKey(main.deviceId);
    assert.equal(mainCreated.created, true);

    // Отключение для всей команды: новый участник без личного ключа.
    const member2 = fakeDevice('Второй участник');
    store.addPairedDevice({ device: member2, role: 'member', pin: member2.pin, address: member2.address });
    store.updateKeySettings({ personalRequired: false, actorId: owner });
    const skipped = keys.ensurePersonalKey(member2.deviceId);
    assert.equal(skipped.created, false);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'optional');

    // Включаем обратно и отключаем только для выбранного участника.
    store.updateKeySettings({ personalRequired: true, actorId: owner });
    store.updateKeySettings({ deviceId: member2.deviceId, exempt: true, actorId: owner });
    const exempt = keys.ensurePersonalKey(member2.deviceId);
    assert.equal(exempt.created, false);
    assert.equal(store.getSettings().key.personalOptionalFor.includes(member2.deviceId), true);
    store.updateKeySettings({ deviceId: member2.deviceId, exempt: false, actorId: owner });
    const required = keys.ensurePersonalKey(member2.deviceId);
    assert.equal(required.created, true);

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
    const bKeys = new TeamKeyStore({ home: bHome, teamStore: bStore });
    const bLocal = bStore.ensureIdentity().deviceId;
    // B — реальное устройство команды A (main); добавляем его в состав A для проверки прав.
    a.store.addPairedDevice({ device: bStore.publicDevice(), role: 'main', pin: 'e'.repeat(64), address: { host: '127.0.0.1', port: 8788 } });

    // A создаёт командный ключ; B создаёт свой личный ключ офлайн.
    const teamKey = a.keys.createKey({ type: 'team', label: 'Общий', actorId: a.owner });
    const bPersonal = bKeys.createKey({ type: 'personal', label: 'B личный', actorId: bLocal });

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
