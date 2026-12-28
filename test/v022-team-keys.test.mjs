import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { generateHubKey } from '../src/auth.mjs';
import { TeamStore, TeamError } from '../src/team.mjs';
import { TeamKeyStore } from '../src/team-keys.mjs';
import { generateDeviceKeys, deviceIdFromPublicKey } from '../src/device-identity.mjs';
import { makeTempHome, removeDir } from './helpers.mjs';

function fakeDevice(name) {
  const keys = generateDeviceKeys();
  return {
    deviceId: deviceIdFromPublicKey(keys.publicKey),
    name,
    publicKey: keys.publicKey,
    platform: 'Linux',
    pin: 'c'.repeat(64),
    address: { host: '127.0.0.1', port: 8788 },
  };
}

function setup(prefix = 'byokdock-v022-') {
  const home = makeTempHome(prefix);
  const store = new TeamStore({ home, deviceName: 'Владелец' });
  const team = store.createTeam({ label: 'команда', name: 'Студия' });
  const owner = store.ensureIdentity().deviceId;
  const main = fakeDevice('Основной');
  const member = fakeDevice('Участник');
  store.addPairedDevice({ device: main, role: 'main', pin: main.pin, address: main.address });
  store.addPairedDevice({ device: member, role: 'member', pin: member.pin, address: member.address });
  const keys = new TeamKeyStore({ home, teamStore: store });
  return { home, store, team, keys, owner, main, member };
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof TeamError && err.code === code);
}

test('v0.22 personal-team keys: несколько активных личных-командных ключей создаются вручную без отзыва старых', () => {
  const { home, store, team, keys, owner, main, member } = setup('byokdock-v022-multi-');
  try {
    const first = keys.createPersonalKey({ label: 'Ноут 1', actorId: owner });
    assert.equal(first.record.type, 'personal');
    assert.equal(first.record.teamId, team.id);
    assert.equal(first.record.deviceId, owner);
    assert.equal(first.record.createdBy, owner);
    assert.equal(first.record.revoked, false);
    assert.match(first.secretKey, /^byokdock_/);

    // Reveal — тем же одноразовым механизмом, что и createKey.
    assert.equal(keys.hasReveal(owner, first.record.id), true);
    assert.equal(keys.hasReveal(main.deviceId, first.record.id), false);
    const reveal = keys.takeReveal(owner, first.record.id);
    assert.equal(reveal.keyId, first.record.id);
    assert.equal(reveal.secretKey, first.secretKey);
    assert.equal(keys.takeReveal(owner, first.record.id), null, 'показывается один раз');
    assert.equal(keys.hasReveal(owner, first.record.id), false);

    const second = keys.createPersonalKey({ label: 'Ноут 2', actorId: owner });
    assert.notEqual(second.record.id, first.record.id);
    assert.deepEqual(
      keys.activePersonalKeysFor(owner, team.id).map((r) => r.id),
      [second.record.id, first.record.id],
      'оба ключа активны, свежий первым',
    );
    const firstStored = keys.get(first.record.id);
    assert.equal(firstStored.revokedAt, null, 'старый ключ не отозван');
    assert.equal(firstStored.revokedReason, null);
    assert.equal(keys.activePersonalFor(owner, team.id).id, second.record.id, 'самый свежий — активный по умолчанию');
    assert.equal(keys.localAuthRecords().filter((r) => r.type === 'personal').length, 2);

    // Публичные записи содержат обе активные записи, но не сырые ключи и не хеши.
    const publics = keys.publicRecords({ teamId: team.id });
    assert.deepEqual(
      publics.filter((r) => r.type === 'personal' && !r.revoked).map((r) => r.id).sort(),
      [first.record.id, second.record.id].sort(),
    );
    const pubJson = JSON.stringify(publics);
    assert.equal(pubJson.includes(first.secretKey), false);
    assert.equal(pubJson.includes(second.secretKey), false);
    assert.equal(pubJson.includes('keyHash'), false);
    assert.equal(pubJson.includes('keySalt'), false);
    const rawFile = fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8');
    assert.equal(rawFile.includes(first.secretKey), false);
    assert.equal(rawFile.includes(second.secretKey), false);

    // Своё значение и валидация как в createKey; дубликат отклоняется.
    const chosen = generateHubKey();
    const custom = keys.createPersonalKey({ value: chosen, label: 'Свой', actorId: owner });
    assert.equal(custom.secretKey, chosen);
    assert.equal(keys.activePersonalKeysFor(owner, team.id).length, 3);
    expectCode(() => keys.createPersonalKey({ value: chosen, actorId: owner }), 'KEY_DUPLICATE');
    expectCode(() => keys.createPersonalKey({ value: 'not-a-key', actorId: owner }), 'KEY_BAD_VALUE');
    expectCode(() => keys.createPersonalKey({ label: 'x'.repeat(49), actorId: owner }), 'KEY_BAD_LABEL');

    // Себе — можно без keys.manage; другому устройству — только владелец/keys.manage.
    const memberSelf = keys.createPersonalKey({ label: 'Личный участника', actorId: member.deviceId });
    assert.equal(memberSelf.record.deviceId, member.deviceId);
    assert.equal(memberSelf.record.createdBy, member.deviceId);
    expectCode(() => keys.createPersonalKey({ deviceId: main.deviceId, actorId: member.deviceId }), 'KEY_FORBIDDEN');
    expectCode(() => keys.createPersonalKey({ deviceId: owner, actorId: main.deviceId }), 'KEY_FORBIDDEN');

    // Владелец создаёт ключ другому устройству; reveal локально не сохраняется.
    const mainKey = keys.createPersonalKey({ deviceId: main.deviceId, label: 'Для основного', actorId: owner });
    assert.equal(mainKey.record.deviceId, main.deviceId);
    assert.equal(mainKey.record.createdBy, owner);
    assert.match(mainKey.secretKey, /^byokdock_/);
    assert.equal(keys.hasReveal(owner, mainKey.record.id), false, 'чужой ключ не показывается на этом устройстве');
    assert.equal(keys.activePersonalKeysFor(main.deviceId, team.id).length, 1);

    // Устройство с keys.manage тоже создаёт ключ другому, не отзывая предыдущий.
    store.setPermission({ deviceId: member.deviceId, permission: 'keys.manage', enabled: true, actorId: owner });
    const mainSecond = keys.createPersonalKey({ deviceId: main.deviceId, label: 'Ещё основному', actorId: member.deviceId });
    assert.equal(mainSecond.record.deviceId, main.deviceId);
    assert.equal(mainSecond.record.createdBy, member.deviceId);
    assert.equal(keys.activePersonalKeysFor(main.deviceId, team.id).length, 2);
    assert.equal(keys.get(mainKey.record.id).revokedAt, null);
  } finally {
    removeDir(home);
  }
});

test('v0.22 revokePersonalKey: устройство-владелец, владелец команды, keys.manage; отказ без прав; team-ключи не трогаются', () => {
  const { home, store, team, keys, owner, main, member } = setup('byokdock-v022-revoke-');
  try {
    const teamKey = keys.createKey({ type: 'team', label: 'Общий', actorId: owner });
    const ownerA = keys.createPersonalKey({ label: 'Владельца A', actorId: owner });
    const ownerB = keys.createPersonalKey({ label: 'Владельца B', actorId: owner });
    const mainKey = keys.createPersonalKey({ deviceId: main.deviceId, label: 'Основного', actorId: owner });

    // Командный ключ этим методом отозвать нельзя.
    expectCode(() => keys.revokePersonalKey({ keyId: teamKey.record.id, actorId: owner }), 'KEY_BAD_TYPE');
    assert.equal(keys.get(teamKey.record.id).revokedAt, null);
    assert.ok(keys.activeKeys({ teamId: team.id }).some((r) => r.id === teamKey.record.id));

    // Без прав чужой личный ключ не отозвать.
    expectCode(() => keys.revokePersonalKey({ keyId: ownerA.record.id, actorId: member.deviceId }), 'KEY_FORBIDDEN');
    expectCode(() => keys.revokePersonalKey({ keyId: ownerA.record.id, actorId: main.deviceId }), 'KEY_FORBIDDEN');
    assert.equal(keys.get(ownerA.record.id).revokedAt, null);

    // Владелец команды отзывает личный ключ другого устройства (своего).
    const revokedByOwner = keys.revokePersonalKey({ keyId: ownerA.record.id, actorId: owner });
    assert.equal(revokedByOwner.id, ownerA.record.id);
    assert.equal(revokedByOwner.revoked, true);
    assert.equal(revokedByOwner.revokedReason, 'manual');
    assert.equal(revokedByOwner.revokedByVote, null);
    assert.ok(revokedByOwner.revokedAt);
    assert.equal(JSON.stringify(revokedByOwner).includes(ownerA.secretKey), false);
    assert.equal(JSON.stringify(revokedByOwner).includes('keyHash'), false);
    const storedA = keys.get(ownerA.record.id);
    assert.equal(storedA.version, 2);
    assert.equal(storedA.revokedReason, 'manual');
    assert.deepEqual(keys.activePersonalKeysFor(owner, team.id).map((r) => r.id), [ownerB.record.id]);
    assert.equal(keys.localAuthRecords().some((r) => r.keyId === ownerA.record.id), false);
    // Метаданные отозванного ключа остаются публичными.
    const publicA = keys.publicRecords({ teamId: team.id }).find((r) => r.id === ownerA.record.id);
    assert.equal(publicA.revoked, true);
    assert.equal(publicA.revokedReason, 'manual');

    // Устройство-владелец ключа отзывает свой ключ само, даже если создал его владелец команды.
    const revokedByDevice = keys.revokePersonalKey({ keyId: mainKey.record.id, actorId: main.deviceId });
    assert.equal(revokedByDevice.revoked, true);
    assert.equal(revokedByDevice.revokedReason, 'manual');
    assert.equal(keys.get(mainKey.record.id).version, 2);
    assert.equal(keys.activePersonalKeysFor(main.deviceId, team.id).length, 0);
    // Повторный отзыв не меняет запись.
    const revokedAgain = keys.revokePersonalKey({ keyId: mainKey.record.id, actorId: main.deviceId });
    assert.equal(revokedAgain.revoked, true);
    assert.equal(keys.get(mainKey.record.id).version, 2);

    // Устройство с keys.manage отзывает чужой личный ключ; без права — отказ.
    const mainSecond = keys.createPersonalKey({ deviceId: main.deviceId, label: 'Основного 2', actorId: owner });
    expectCode(() => keys.revokePersonalKey({ keyId: mainSecond.record.id, actorId: member.deviceId }), 'KEY_FORBIDDEN');
    store.setPermission({ deviceId: member.deviceId, permission: 'keys.manage', enabled: true, actorId: owner });
    const revokedByManager = keys.revokePersonalKey({ keyId: mainSecond.record.id, actorId: member.deviceId });
    assert.equal(revokedByManager.revoked, true);
    assert.equal(revokedByManager.revokedReason, 'manual');
    assert.equal(keys.activePersonalKeysFor(main.deviceId, team.id).length, 0);

    // Неизвестный ключ — ошибка.
    expectCode(() => keys.revokePersonalKey({ keyId: 'key_ffffffffffffffff', actorId: owner }), 'KEY_NOT_FOUND');

    // Командный ключ и личный ключ ownerB не тронуты отзывами личных.
    assert.equal(keys.get(teamKey.record.id).revokedAt, null);
    assert.equal(keys.get(ownerB.record.id).revokedAt, null);
    assert.equal(keys.activePersonalKeysFor(owner, team.id).length, 1);
    assert.equal(keys.publicRecords({ teamId: team.id }).find((r) => r.id === teamKey.record.id).revoked, false);
    assert.ok(keys.localAuthRecords().some((r) => r.keyId === teamKey.record.id));
  } finally {
    removeDir(home);
  }
});

test('v0.22 personal-team sync: payload содержит все активные personal-записи; ensurePersonalKey не дублирует; setPersonalKey заменяет', () => {
  const { home, team, keys, owner, main, member } = setup('byokdock-v022-sync-');
  try {
    const teamKey = keys.createKey({ type: 'team', label: 'Общий', actorId: owner });
    const p1 = keys.createPersonalKey({ label: 'Личный 1', actorId: owner });
    const p2 = keys.createPersonalKey({ label: 'Личный 2', actorId: owner });
    const pMain = keys.createPersonalKey({ deviceId: main.deviceId, label: 'Основного', actorId: owner });

    const sync = keys.buildSyncPayload(team.id);
    const ids = sync.records.map((r) => r.id);
    for (const id of [teamKey.record.id, p1.record.id, p2.record.id, pMain.record.id]) {
      assert.ok(ids.includes(id), `запись ${id} в снимке синхронизации`);
    }
    assert.equal(
      sync.records.filter((r) => r.type === 'personal' && r.deviceId === owner && !r.revokedAt).length,
      2,
      'все активные personal-записи устройства в снимке',
    );
    const syncJson = JSON.stringify(sync);
    assert.equal(syncJson.includes(p1.secretKey), false);
    assert.equal(syncJson.includes(p2.secretKey), false);
    assert.equal(syncJson.includes(pMain.secretKey), false);
    assert.equal(syncJson.includes(teamKey.secretKey), false);

    // publicRecords: все активные personal-записи, без сырых значений и хешей.
    const publics = keys.publicRecords({ teamId: team.id });
    assert.equal(publics.filter((r) => r.type === 'personal' && r.deviceId === owner && !r.revoked).length, 2);
    assert.equal(publics.filter((r) => r.type === 'personal' && r.deviceId === main.deviceId && !r.revoked).length, 1);
    const publicJson = JSON.stringify(publics);
    assert.equal(publicJson.includes(p1.secretKey), false);
    assert.equal(publicJson.includes(p2.secretKey), false);
    assert.equal(publicJson.includes(pMain.secretKey), false);
    assert.equal(publicJson.includes('keyHash'), false);

    // ensurePersonalKey не создаёт дубль, если уже есть активный personal-ключ.
    const auto = keys.ensurePersonalKey(member.deviceId);
    assert.equal(auto.created, true);
    assert.equal(keys.activePersonalKeysFor(member.deviceId, team.id).length, 1);
    const manualSecond = keys.createPersonalKey({ label: 'Второй участника', actorId: member.deviceId });
    assert.equal(keys.activePersonalKeysFor(member.deviceId, team.id).length, 2);
    assert.equal(keys.get(auto.record.id).revokedAt, null);
    const again = keys.ensurePersonalKey(member.deviceId);
    assert.equal(again.created, false);
    assert.equal(again.skipped, false);
    assert.equal(again.reason, null);
    assert.equal(again.record.id, manualSecond.record.id, 'возвращается самый свежий активный ключ');
    assert.equal(keys.activePersonalKeysFor(member.deviceId, team.id).length, 2, 'дубль не создан');

    // setPersonalKey (совместимость) по-прежнему заменяет активный personal-ключ устройства.
    const mainSecond = keys.createPersonalKey({ deviceId: main.deviceId, label: 'Второй основного', actorId: owner });
    assert.equal(keys.activePersonalKeysFor(main.deviceId, team.id).length, 2);
    const chosen = generateHubKey();
    const set = keys.setPersonalKey({ value: chosen, label: 'Свой ключ', actorId: main.deviceId });
    assert.equal(set.secretKey, chosen);
    assert.equal(keys.activePersonalKeysFor(main.deviceId, team.id).length, 1);
    assert.equal(keys.activePersonalFor(main.deviceId, team.id).id, set.record.id);
    assert.equal(keys.get(pMain.record.id).revokedReason, 'replaced');
    assert.equal(keys.get(mainSecond.record.id).revokedReason, 'replaced');
    assert.equal(keys.localAuthRecords().some((r) => r.keyId === pMain.record.id), false);
    assert.equal(keys.localAuthRecords().some((r) => r.keyId === mainSecond.record.id), false);
    assert.equal(keys.localAuthRecords().some((r) => r.keyId === set.record.id), true);
  } finally {
    removeDir(home);
  }
});

test('v0.22 sync между устройствами: активные personal-записи и ручной отзыв применяются, права при sync соблюдаются', () => {
  const a = setup('byokdock-v022-sync-a-');
  const bHome = makeTempHome('byokdock-v022-sync-b-');
  try {
    const bStore = new TeamStore({ home: bHome, deviceName: 'Второй' });
    const team = a.store.getTeam();
    const ownerInfo = a.store.publicDevice();
    bStore.acceptPairing({
      teamInfo: {
        id: team.id,
        label: team.label,
        name: team.name,
        ownerDeviceId: team.ownerDeviceId,
        createdAt: team.createdAt,
      },
      main: { ...ownerInfo, platform: ownerInfo.platform },
      ownRole: 'main',
    });
    const bKeys = new TeamKeyStore({ home: bHome, teamStore: bStore });
    const bLocal = bStore.ensureIdentity().deviceId;
    a.store.addPairedDevice({
      device: bStore.publicDevice(),
      role: 'main',
      pin: 'e'.repeat(64),
      address: { host: '127.0.0.1', port: 8788 },
    });

    const pA1 = a.keys.createPersonalKey({ label: 'A первый', actorId: a.owner });
    const pA2 = a.keys.createPersonalKey({ label: 'A второй', actorId: a.owner });
    const teamKey = a.keys.createKey({ type: 'team', label: 'Общий', actorId: a.owner });
    const bPersonal = bKeys.createPersonalKey({ label: 'B личный', actorId: bLocal });

    // A → B: оба активных personal-ключа и командный ключ доезжают, сырых значений нет.
    const toB = bKeys.applySync(a.keys.buildSyncPayload(), { actorId: a.owner });
    assert.equal(toB.added, 3);
    assert.equal(bKeys.activePersonalKeysFor(a.owner, team.id).length, 2);
    assert.ok(bKeys.get(teamKey.record.id));
    assert.equal(bKeys.get(pA1.record.id).revokedAt, null);
    assert.equal(JSON.stringify(bKeys.buildSyncPayload()).includes(pA1.secretKey), false);

    // B → A: личный ключ B принимается (свой ключ — можно).
    const toA = a.keys.applySync(bKeys.buildSyncPayload(), { actorId: bLocal });
    assert.equal(toA.added, 1);
    assert.equal(a.keys.get(bPersonal.record.id).deviceId, bLocal);
    assert.equal(a.keys.activePersonalKeysFor(bLocal, team.id).length, 1);

    // Ручной отзыв на A применяется на B (actorId: null — как при облачной синхронизации).
    a.keys.revokePersonalKey({ keyId: pA1.record.id, actorId: a.owner });
    const revokeSync = bKeys.applySync(a.keys.buildSyncPayload(), { actorId: null });
    assert.equal(revokeSync.updated, 1);
    assert.ok(bKeys.get(pA1.record.id).revokedAt);
    assert.equal(bKeys.get(pA1.record.id).revokedReason, 'manual');
    assert.equal(bKeys.get(pA2.record.id).revokedAt, null, 'второй ключ остался активным');

    // Владелец A создаёт личный ключ для устройства B; B сам его отзывает без keys.manage.
    const forB = a.keys.createPersonalKey({ deviceId: bLocal, label: 'Для B', actorId: a.owner });
    bKeys.applySync(a.keys.buildSyncPayload(), { actorId: a.owner });
    assert.equal(bKeys.get(forB.record.id).revokedAt, null);
    const revokedByB = bKeys.revokePersonalKey({ keyId: forB.record.id, actorId: bLocal });
    assert.equal(revokedByB.revoked, true);
    assert.equal(revokedByB.revokedReason, 'manual');
    assert.equal(bKeys.get(forB.record.id).createdBy, a.owner);
    // Синхронизация отзыва обратно на A: устройство-владелец ключа может отозвать свой ключ.
    const backToA = a.keys.applySync(bKeys.buildSyncPayload(), { actorId: bLocal });
    assert.equal(backToA.updated, 1);
    assert.ok(a.keys.get(forB.record.id).revokedAt);
    assert.equal(a.keys.get(forB.record.id).revokedReason, 'manual');
    assert.equal(a.keys.get(teamKey.record.id).revokedAt, null, 'командный ключ не затронут');
  } finally {
    removeDir(a.home);
    removeDir(bHome);
  }
});
