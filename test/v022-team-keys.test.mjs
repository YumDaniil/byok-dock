import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { generateHubKey, createHubKeyRecord, verifyHubKey } from '../src/auth.mjs';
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

function expectCode(fn, code, messagePart = null) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof TeamError);
    assert.equal(err.code, code);
    if (messagePart) assert.ok(String(err.message).includes(messagePart));
    return true;
  });
}

/** Старая personal-запись (тип убран) — кладём напрямую в team-keys.json для тестов чтения/синка/отзыва. */
function seedLegacyPersonal(home, { teamId, deviceId, createdBy = deviceId, label = 'Старый личный', secret = generateHubKey(), createdAt = '2026-12-20T10:00:00.000Z', id = null }) {
  const keyId = id || `key_${crypto.randomBytes(8).toString('hex')}`;
  const record = {
    id: keyId,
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
  const file = path.join(home, 'team-keys.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    data = { schemaVersion: 2, keys: {} };
  }
  if (!data.keys) data.keys = {};
  data.schemaVersion = 2;
  data.keys[keyId] = record;
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  return { record, secretKey: secret };
}

function reload(keys) {
  return new TeamKeyStore({ home: keys.home, teamStore: keys.teamStore });
}

test('v0.22 personal-team keys: создание убранного типа отклоняется; team-ключ создаётся; старые записи читаются', () => {
  const { home, team, keys, owner, member } = setup('byokdock-v022-removed-');
  try {
    const teamKey = keys.createKey({ type: 'team', label: 'Общий', actorId: owner });
    assert.equal(teamKey.record.type, 'team');
    assert.equal(teamKey.record.teamId, team.id);
    assert.equal(teamKey.record.deviceId, null);
    assert.match(teamKey.secretKey, /^byokdock_/);

    expectCode(() => keys.createPersonalKey({ label: 'Ноут 1', actorId: owner }), 'KEY_TYPE_REMOVED', 'Личный-командный ключ убран');
    expectCode(() => keys.createPersonalKey({ deviceId: member.deviceId, label: 'Чужой', actorId: owner }), 'KEY_TYPE_REMOVED');
    expectCode(() => keys.createKey({ type: 'personal', label: 'Через createKey', actorId: owner }), 'KEY_TYPE_REMOVED');
    expectCode(() => keys.setPersonalKey({ value: generateHubKey(), label: 'Свой', actorId: owner }), 'KEY_TYPE_REMOVED');
    expectCode(() => keys.ensurePersonalKey(member.deviceId), 'KEY_TYPE_REMOVED');
    assert.equal(keys.activeKeys({ teamId: team.id }).length, 1);
    assert.equal(keys.publicRecords({ teamId: team.id }).some((r) => r.type === 'personal'), false);

    // Старая personal-запись в файле читается и доступна для миграции/отзыва.
    const legacy = seedLegacyPersonal(home, { teamId: team.id, deviceId: owner, label: 'Старый личный' });
    const fresh = reload(keys);
    assert.equal(fresh.get(legacy.record.id).type, 'personal');
    assert.equal(fresh.activePersonalFor(owner, team.id).id, legacy.record.id);
    assert.equal(fresh.activePersonalKeysFor(owner, team.id).length, 1);
    assert.ok(fresh.activeKeys({ teamId: team.id }).some((r) => r.id === legacy.record.id));
    assert.ok(fresh.localAuthRecords().some((r) => r.keyId === legacy.record.id));
    const pub = fresh.publicRecords({ teamId: team.id }).find((r) => r.id === legacy.record.id);
    assert.equal(pub.legacy, true);
    assert.equal(pub.revoked, false);
    const sync = fresh.buildSyncPayload(team.id);
    assert.ok(sync.records.some((r) => r.id === legacy.record.id), 'старая запись остаётся в снимке синхронизации');
    assert.equal(JSON.stringify(pub).includes(legacy.secretKey), false);
    assert.equal(JSON.stringify(pub).includes('keyHash'), false);
    assert.equal(JSON.stringify(sync).includes(legacy.secretKey), false);
  } finally {
    removeDir(home);
  }
});

test('v0.22 revokePersonalKey: старые personal-записи отзываются с правами, team-ключи не трогаются', () => {
  const { home, store, team, keys, owner, main, member } = setup('byokdock-v022-revoke-');
  try {
    const teamKey = keys.createKey({ type: 'team', label: 'Общий', actorId: owner });
    const ownerA = seedLegacyPersonal(home, { teamId: team.id, deviceId: owner, label: 'Владельца A' });
    const ownerB = seedLegacyPersonal(home, { teamId: team.id, deviceId: owner, label: 'Владельца B' });
    const mainKey = seedLegacyPersonal(home, { teamId: team.id, deviceId: main.deviceId, label: 'Основного', createdBy: owner });
    let fresh = reload(keys);

    // Командный ключ этим методом отозвать нельзя.
    expectCode(() => fresh.revokePersonalKey({ keyId: teamKey.record.id, actorId: owner }), 'KEY_BAD_TYPE');
    assert.equal(fresh.get(teamKey.record.id).revokedAt, null);

    // Без прав чужой личный ключ не отозвать.
    expectCode(() => fresh.revokePersonalKey({ keyId: ownerA.record.id, actorId: member.deviceId }), 'KEY_FORBIDDEN');
    expectCode(() => fresh.revokePersonalKey({ keyId: ownerA.record.id, actorId: main.deviceId }), 'KEY_FORBIDDEN');
    assert.equal(fresh.get(ownerA.record.id).revokedAt, null);

    // Владелец команды отзывает старый личный ключ.
    const revokedByOwner = fresh.revokePersonalKey({ keyId: ownerA.record.id, actorId: owner });
    assert.equal(revokedByOwner.id, ownerA.record.id);
    assert.equal(revokedByOwner.revoked, true);
    assert.equal(revokedByOwner.revokedReason, 'manual');
    assert.equal(revokedByOwner.revokedByVote, null);
    assert.ok(revokedByOwner.revokedAt);
    assert.equal(JSON.stringify(revokedByOwner).includes(ownerA.secretKey), false);
    assert.equal(JSON.stringify(revokedByOwner).includes('keyHash'), false);
    const storedA = fresh.get(ownerA.record.id);
    assert.equal(storedA.version, 2);
    assert.equal(storedA.revokedReason, 'manual');
    assert.deepEqual(fresh.activePersonalKeysFor(owner, team.id).map((r) => r.id), [ownerB.record.id]);
    assert.equal(fresh.localAuthRecords().some((r) => r.keyId === ownerA.record.id), false);
    const publicA = fresh.publicRecords({ teamId: team.id }).find((r) => r.id === ownerA.record.id);
    assert.equal(publicA.revoked, true);
    assert.equal(publicA.revokedReason, 'manual');

    // Устройство-владелец ключа отзывает свой ключ само, даже если создал его владелец команды.
    const revokedByDevice = fresh.revokePersonalKey({ keyId: mainKey.record.id, actorId: main.deviceId });
    assert.equal(revokedByDevice.revoked, true);
    assert.equal(revokedByDevice.revokedReason, 'manual');
    assert.equal(fresh.get(mainKey.record.id).version, 2);
    const revokedAgain = fresh.revokePersonalKey({ keyId: mainKey.record.id, actorId: main.deviceId });
    assert.equal(revokedAgain.revoked, true);
    assert.equal(fresh.get(mainKey.record.id).version, 2);

    // Устройство с keys.manage тоже может отозвать старый личный ключ.
    const mainSecond = seedLegacyPersonal(home, { teamId: team.id, deviceId: main.deviceId, label: 'Основного 2', createdBy: owner });
    fresh = reload(fresh);
    expectCode(() => fresh.revokePersonalKey({ keyId: mainSecond.record.id, actorId: member.deviceId }), 'KEY_FORBIDDEN');
    store.setPermission({ deviceId: member.deviceId, permission: 'keys.manage', enabled: true, actorId: owner });
    const revokedByManager = fresh.revokePersonalKey({ keyId: mainSecond.record.id, actorId: member.deviceId });
    assert.equal(revokedByManager.revoked, true);
    assert.equal(revokedByManager.revokedReason, 'manual');
    assert.equal(fresh.activePersonalKeysFor(main.deviceId, team.id).length, 0);

    expectCode(() => fresh.revokePersonalKey({ keyId: 'key_ffffffffffffffff', actorId: owner }), 'KEY_NOT_FOUND');

    // Командный ключ и личный ownerB не тронуты.
    assert.equal(fresh.get(teamKey.record.id).revokedAt, null);
    assert.equal(fresh.get(ownerB.record.id).revokedAt, null);
    assert.equal(fresh.activePersonalKeysFor(owner, team.id).length, 1);
    assert.ok(fresh.localAuthRecords().some((r) => r.keyId === teamKey.record.id));
  } finally {
    removeDir(home);
  }
});

test('v0.22 personal-team sync: старые personal-записи синхронизируются, ручной отзыв применяется, права соблюдаются', () => {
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
    const bLocal = bStore.ensureIdentity().deviceId;
    a.store.addPairedDevice({
      device: bStore.publicDevice(),
      role: 'main',
      pin: 'e'.repeat(64),
      address: { host: '127.0.0.1', port: 8788 },
    });

    const teamKey = a.keys.createKey({ type: 'team', label: 'Общий', actorId: a.owner });
    const pA1 = seedLegacyPersonal(a.home, { teamId: team.id, deviceId: a.owner, label: 'A первый' });
    const pA2 = seedLegacyPersonal(a.home, { teamId: team.id, deviceId: a.owner, label: 'A второй' });
    const aKeys = reload(a.keys);
    const bKeys = new TeamKeyStore({ home: bHome, teamStore: bStore });
    const bPersonal = seedLegacyPersonal(bHome, { teamId: team.id, deviceId: bLocal, label: 'B личный' });
    const bKeysFresh = reload(bKeys);

    // Создание новых личных-командных ключей всё ещё убрано на обеих сторонах.
    expectCode(() => aKeys.createPersonalKey({ label: 'Нельзя', actorId: a.owner }), 'KEY_TYPE_REMOVED');
    expectCode(() => bKeysFresh.createPersonalKey({ label: 'Нельзя', actorId: bLocal }), 'KEY_TYPE_REMOVED');

    const syncA = aKeys.buildSyncPayload(team.id);
    assert.ok(syncA.records.some((r) => r.id === pA1.record.id));
    assert.ok(syncA.records.some((r) => r.id === pA2.record.id));
    assert.ok(syncA.records.some((r) => r.id === teamKey.record.id));
    assert.equal(JSON.stringify(syncA).includes(pA1.secretKey), false);
    assert.equal(JSON.stringify(syncA.records.find((r) => r.id === pA1.record.id)).includes('keyHash'), true);

    // A → B: оба старых personal-ключа и командный ключ доезжают, сырых значений нет.
    const toB = bKeysFresh.applySync(syncA, { actorId: a.owner });
    assert.equal(toB.added, 3);
    assert.equal(bKeysFresh.activePersonalKeysFor(a.owner, team.id).length, 2);
    assert.ok(bKeysFresh.get(teamKey.record.id));
    assert.equal(bKeysFresh.get(pA1.record.id).revokedAt, null);
    assert.equal(JSON.stringify(bKeysFresh.buildSyncPayload()).includes(pA1.secretKey), false);

    // B → A: старый личный ключ B принимается (свой ключ — можно).
    const toA = aKeys.applySync(bKeysFresh.buildSyncPayload(team.id), { actorId: bLocal });
    assert.equal(toA.added, 1);
    assert.equal(aKeys.get(bPersonal.record.id).deviceId, bLocal);
    assert.equal(aKeys.activePersonalKeysFor(bLocal, team.id).length, 1);

    // Ручной отзыв на A применяется на B (actorId: null — как при облачной синхронизации).
    aKeys.revokePersonalKey({ keyId: pA1.record.id, actorId: a.owner });
    const revokeSync = bKeysFresh.applySync(aKeys.buildSyncPayload(), { actorId: null });
    assert.equal(revokeSync.updated, 1);
    assert.ok(bKeysFresh.get(pA1.record.id).revokedAt);
    assert.equal(bKeysFresh.get(pA1.record.id).revokedReason, 'manual');
    assert.equal(bKeysFresh.get(pA2.record.id).revokedAt, null, 'второй ключ остался активным');

    // Владелец A создаёт старому устройству B запись — B сам её отзывает без keys.manage.
    const forB = seedLegacyPersonal(a.home, { teamId: team.id, deviceId: bLocal, label: 'Для B', createdBy: a.owner });
    const aKeysFresh = reload(aKeys);
    bKeysFresh.applySync(aKeysFresh.buildSyncPayload(team.id), { actorId: a.owner });
    assert.equal(bKeysFresh.get(forB.record.id).revokedAt, null);
    const revokedByB = bKeysFresh.revokePersonalKey({ keyId: forB.record.id, actorId: bLocal });
    assert.equal(revokedByB.revoked, true);
    assert.equal(revokedByB.revokedReason, 'manual');
    assert.equal(bKeysFresh.get(forB.record.id).createdBy, a.owner);
    const backToA = aKeysFresh.applySync(bKeysFresh.buildSyncPayload(team.id), { actorId: bLocal });
    assert.equal(backToA.updated, 1);
    assert.ok(aKeysFresh.get(forB.record.id).revokedAt);
    assert.equal(aKeysFresh.get(forB.record.id).revokedReason, 'manual');
    assert.equal(aKeysFresh.get(teamKey.record.id).revokedAt, null, 'командный ключ не затронут');
    assert.equal(verifyHubKey(teamKey.secretKey, aKeysFresh.localAuthRecords().find((r) => r.keyId === teamKey.record.id)), true);
  } finally {
    removeDir(a.home);
    removeDir(bHome);
  }
});
