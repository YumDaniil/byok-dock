import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempHome, removeDir } from './helpers.mjs';
import { generateHubKey, createHubKeyRecord } from '../src/auth.mjs';
import { TeamStore, TeamError } from '../src/team.mjs';
import { DeviceController } from '../src/device-controller.mjs';
import { generateDeviceKeys, deviceIdFromPublicKey } from '../src/device-identity.mjs';

function fakeDevice(name) {
  const keys = generateDeviceKeys();
  return {
    deviceId: deviceIdFromPublicKey(keys.publicKey),
    name,
    publicKey: keys.publicKey,
    platform: 'Linux',
    pin: 'f'.repeat(64),
    address: { host: '127.0.0.1', port: 8788 },
  };
}

function fakeServerController(port = 8787) {
  let state = 'stopped';
  return {
    async status() { return { state, port, running: state === 'running' }; },
    async start() { state = 'running'; return { state, port, running: true }; },
    async stop() { state = 'stopped'; return { state, port, running: false }; },
    async restart() { state = 'running'; return { state, port, running: true }; },
    getPort() { return port; },
    async dispose() {},
  };
}

function makeController(home, extra = {}) {
  return new DeviceController({
    home,
    serverController: fakeServerController(),
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null },
    ...extra,
  });
}

test('v0.22 device keys: личные вне команды — несколько активных, список, reveal и отзыв локальным владельцем', async () => {
  const home = makeTempHome('byokdock-v022-outside-');
  const ctl = makeController(home);
  try {
    const first = await ctl.handleCommand('keys.outside.create', { label: 'Первый' });
    const second = await ctl.handleCommand('keys.outside.create', { label: 'Второй' });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.notEqual(first.key.id, second.key.id);
    assert.notEqual(first.secretKey, second.secretKey);
    assert.equal(first.key.type, 'personal-outside');
    assert.equal(second.key.type, 'personal-outside');
    // Второй ключ не отзывает первый.
    assert.equal(ctl.agent.personalKeys.get(first.key.id).revokedAt, null);
    assert.equal(ctl.agent.personalKeys.get(second.key.id).revokedAt, null);
    assert.equal(ctl.agent.personalKeys.activeRecords().length, 2);

    // keys.outside.list отдаёт обе публичные записи без секретов и хешей.
    const listed = await ctl.handleCommand('keys.outside.list', {});
    assert.equal(listed.ok, true);
    assert.deepEqual(new Set(listed.keys.map((key) => key.id)), new Set([first.key.id, second.key.id]));
    assert.equal(listed.keys.every((key) => key.revoked === false && key.type === 'personal-outside'), true);
    const listJson = JSON.stringify(listed);
    for (const secret of [first.secretKey, second.secretKey]) {
      assert.equal(listJson.includes(secret), false, 'секрет не попадает в keys.outside.list');
    }
    assert.equal(listJson.includes('keyHash'), false);
    assert.equal(listJson.includes('keySalt'), false);

    // Статус: personalKeys (все активные) и совместимый personalKey (самый свежий).
    const status = await ctl.handleCommand('device.status');
    assert.deepEqual(new Set(status.personalKeys.map((key) => key.id)), new Set([first.key.id, second.key.id]));
    assert.equal(status.personalKey.active, true);
    assert.equal(status.personalKey.record.id, second.key.id);
    assert.equal(status.personalKey.records.length, 2);
    assert.equal(JSON.stringify(status).includes(first.secretKey), false);
    assert.equal(JSON.stringify(status).includes('keyHash'), false);

    // keys.outside.reveal по-прежнему показывает ключ один раз.
    const revealed = await ctl.handleCommand('keys.outside.reveal', { keyId: first.key.id });
    assert.equal(revealed.reveal.secretKey, first.secretKey);
    const revealAgain = await ctl.handleCommand('keys.outside.reveal', { keyId: first.key.id }).then(() => null, (err) => err);
    assert.equal(revealAgain.code, 'KEY_NO_REVEAL');

    // Отзыв выбранного ключа локальным владельцем.
    const revoked = await ctl.handleCommand('keys.outside.revoke', { keyId: first.key.id });
    assert.equal(revoked.ok, true);
    assert.equal(revoked.key.id, first.key.id);
    assert.equal(revoked.key.revoked, true);
    assert.equal(revoked.key.revokedReason, 'revoked');
    assert.equal(ctl.agent.personalKeys.get(first.key.id).revokedAt !== null, true);
    assert.equal(ctl.agent.personalKeys.get(second.key.id).revokedAt, null);
    assert.equal(ctl.agent.personalKeys.activeRecords().length, 1);
    assert.equal(JSON.stringify(revoked).includes(first.secretKey), false);
    assert.equal(JSON.stringify(revoked).includes('keyHash'), false);

    const listedAfter = await ctl.handleCommand('keys.outside.list', {});
    assert.deepEqual(listedAfter.keys.map((key) => key.id), [second.key.id]);
    const withRevoked = await ctl.handleCommand('keys.outside.list', { includeRevoked: true });
    assert.equal(withRevoked.keys.length, 2);
    assert.equal(withRevoked.keys.find((key) => key.id === first.key.id).revoked, true);
    assert.equal(withRevoked.status.personalKeys.length, 1);

    // Чужой (не локальный) ключ через команду отозвать нельзя.
    const foreign = ctl.agent.personalKeys.importLegacyHubKey({
      hubRecord: createHubKeyRecord(generateHubKey()),
      label: 'Чужой',
      deviceId: 'dev_abcdef0123456789',
    });
    const foreignError = await ctl.handleCommand('keys.outside.revoke', { keyId: foreign.id }).then(() => null, (err) => err);
    assert.equal(foreignError.code, 'KEY_FORBIDDEN');
    assert.equal(ctl.agent.personalKeys.get(foreign.id).revokedAt, null);
    const unknown = await ctl.handleCommand('keys.outside.revoke', { keyId: 'key_ffffffffffffffff' }).then(() => null, (err) => err);
    assert.equal(unknown.code, 'KEY_NOT_FOUND');
    const missing = await ctl.handleCommand('keys.outside.revoke', {}).then(() => null, (err) => err);
    assert.equal(missing.code, 'KEY_BAD_ID');
  } finally {
    await ctl.agent.close({ disposeServer: false });
    removeDir(home);
  }
});

test('v0.22 device keys: личный-командный тип убран — keys.create personal отклоняется, старые скрыты, team и outside работают', async () => {
  const home = makeTempHome('byokdock-v022-personal-team-');
  const ctl = makeController(home);
  try {
    const createdTeam = await ctl.handleCommand('team.create', { label: 'команда', name: 'Студия' });
    const teamId = createdTeam.team.id;
    const ownerId = ctl.store.ensureIdentity().deviceId;
    const member = fakeDevice('Участник');
    ctl.store.addPairedDevice({ device: member, role: 'member', teamId });

    // keys.create type:'personal' больше не создаёт личный-командный ключ.
    const personalError = await ctl.handleCommand('keys.create', { type: 'personal', label: 'Первый' })
      .then(() => null, (err) => err);
    assert.equal(personalError instanceof TeamError, true);
    assert.equal(personalError.code, 'KEY_TYPE_REMOVED');
    assert.match(personalError.message, /Личный-командный ключ убран/);
    const forMemberError = await ctl.handleCommand('keys.create', { type: 'personal', label: 'Участнику', deviceId: member.deviceId })
      .then(() => null, (err) => err);
    assert.equal(forMemberError.code, 'KEY_TYPE_REMOVED');
    const setError = await ctl.handleCommand('keys.personal.set', { value: generateHubKey(), label: 'Свой' })
      .then(() => null, (err) => err);
    assert.equal(setError.code, 'KEY_TYPE_REMOVED');
    assert.equal(ctl.agent.keys.activePersonalKeysFor(ownerId, teamId).length, 0);
    assert.equal(ctl.agent.pendingKeyDeliveries.get(member.deviceId), undefined);

    // keys.create type:'team' не изменился: командный ключ без deviceId.
    const teamKey = await ctl.handleCommand('keys.create', { type: 'team', label: 'Общий' });
    assert.equal(teamKey.key.type, 'team');
    assert.equal(teamKey.key.teamId, teamId);
    assert.equal(teamKey.key.deviceId, null);
    assert.match(teamKey.secretKey, /^byokdock_/);
    assert.equal(ctl.agent.keys.get(teamKey.key.id).type, 'team');
    assert.equal(JSON.stringify(teamKey.key).includes(teamKey.secretKey), false);
    assert.equal(JSON.stringify(teamKey.key).includes('keyHash'), false);

    // Личный вне команды работает как раньше.
    const outside = await ctl.handleCommand('keys.outside.create', { label: 'Вне команды' });
    assert.equal(outside.key.type, 'personal-outside');
    const outsideList = await ctl.handleCommand('keys.outside.list', {});
    assert.deepEqual(outsideList.keys.map((key) => key.id), [outside.key.id]);

    // Старая активная personal-запись из team-keys.json читается store-ом,
    // но не предлагается наружу в keys.list/status.
    const legacyId = 'key_aaaaaaaaaaaaaaaa';
    const legacySecret = generateHubKey();
    const legacyRaw = {
      id: legacyId,
      teamId,
      type: 'personal',
      label: 'Старый личный',
      deviceId: ownerId,
      createdBy: ownerId,
      createdAt: '2026-12-20T10:00:00.000Z',
      version: 1,
      revokedAt: null,
      revokedByVote: null,
      revokedReason: null,
      replacedBy: null,
      hash: createHubKeyRecord(legacySecret),
    };
    const teamKeysFile = path.join(home, 'team-keys.json');
    const onDisk = JSON.parse(fs.readFileSync(teamKeysFile, 'utf8'));
    onDisk.keys[legacyId] = legacyRaw;
    fs.writeFileSync(teamKeysFile, `${JSON.stringify(onDisk, null, 2)}\n`, { mode: 0o600 });
    ctl.agent.keys._data = undefined;
    assert.equal(ctl.agent.keys.activePersonalFor(ownerId, teamId).id, legacyId);

    const status = await ctl.handleCommand('device.status');
    assert.equal(status.keys.records.some((record) => record.type === 'personal'), false);
    assert.equal(status.teamKeys.records.some((record) => record.type === 'personal'), false);
    assert.deepEqual(status.keys.records.map((record) => record.id), [teamKey.key.id]);
    assert.deepEqual(status.keys.personalRecords, []);
    assert.deepEqual(status.keys.personal.records, []);
    assert.equal(status.keys.personal.record, null);
    assert.equal(status.keys.personal.active, false);
    assert.equal(status.keys.personal.revealAvailable, false);
    // personal-вне-команды остаётся в personalKeys/personalKey.
    assert.deepEqual(status.personalKeys.map((key) => key.id), [outside.key.id]);
    assert.equal(status.personalKey.active, true);
    const statusJson = JSON.stringify(status);
    assert.equal(statusJson.includes(legacySecret), false);
    assert.equal(statusJson.includes(teamKey.secretKey), false);
    assert.equal(statusJson.includes(outside.secretKey), false);
    assert.equal(statusJson.includes('keyHash'), false);
    assert.equal(statusJson.includes('keySalt'), false);

    // keys.list: personal — вне команды, team — только обще-командные, без секретов/хешей.
    const listed = await ctl.handleCommand('keys.list', {});
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.personal.map((key) => key.id), [outside.key.id]);
    assert.deepEqual(listed.team.map((record) => record.id), [teamKey.key.id]);
    assert.equal(listed.team.some((record) => record.type === 'personal'), false);
    assert.ok(listed.status);
    const listJson = JSON.stringify(listed);
    for (const secret of [legacySecret, teamKey.secretKey, outside.secretKey]) {
      assert.equal(listJson.includes(secret), false);
    }
    assert.equal(listJson.includes('keyHash'), false);
    assert.equal(listJson.includes('keySalt'), false);
    assert.equal(listJson.includes('secretKey'), false);

    // Совместимый отзыв старого personal-командного ключа работает и скрывает его из статуса.
    const revoked = await ctl.handleCommand('keys.personal.revoke', { keyId: legacyId, teamId });
    assert.equal(revoked.ok, true);
    assert.equal(revoked.key.id, legacyId);
    assert.equal(revoked.key.revoked, true);
    assert.equal(revoked.key.revokedReason, 'manual');
    assert.equal(ctl.agent.keys.get(legacyId).revokedAt !== null, true);
    assert.equal(ctl.agent.keys.activePersonalKeysFor(ownerId, teamId).length, 0);
    assert.equal(revoked.status.keys.records.some((record) => record.type === 'personal'), false);
    assert.equal(revoked.status.keys.personal.active, false);
    assert.equal(revoked.status.keys.personal.record, null);
    assert.deepEqual(revoked.status.keys.personal.records, []);
    assert.equal(JSON.stringify(revoked).includes(legacySecret), false);
    assert.equal(JSON.stringify(revoked).includes('keyHash'), false);

    // keys.reveal для старого ключа недоступен (re-reveal не сохранён).
    const revealLegacy = await ctl.handleCommand('keys.reveal', { keyId: legacyId }).then(() => null, (err) => err);
    assert.equal(revealLegacy.code, 'KEY_NO_REVEAL');

    // keys.settings.set и keys.receive не сломаны.
    const settings = await ctl.handleCommand('keys.settings.set', { personalRequired: false });
    assert.equal(settings.ok, true);
    assert.equal(settings.status.keys.settings.personalRequired, false);
    await ctl.handleCommand('keys.settings.set', { personalRequired: true });
    const receive = await ctl.handleCommand('keys.receive', {});
    assert.equal(receive.ok, true);
  } finally {
    await ctl.agent.close({ disposeServer: false });
    removeDir(home);
  }
});

test('v0.22 device keys: после team.activate / вступления / sync личный-командный ключ не создаётся сам', async () => {
  const ownerHome = makeTempHome('byokdock-v022-noauto-owner-');
  const memberHome = makeTempHome('byokdock-v022-noauto-member-');
  const ownerStore = new TeamStore({ home: ownerHome, deviceName: 'Владелец' });
  const team = ownerStore.createTeam({ label: 'команда', name: 'Команда' });
  const ownerId = ownerStore.ensureIdentity().deviceId;
  const memberStore = new TeamStore({ home: memberHome, deviceName: 'Участник' });
  const ownerInfo = ownerStore.publicDevice();
  memberStore.acceptPairing({
    teamInfo: {
      id: team.id,
      label: team.label,
      name: team.name,
      ownerDeviceId: team.ownerDeviceId,
      createdAt: team.createdAt,
    },
    main: { ...ownerInfo, platform: ownerInfo.platform },
    ownRole: 'member',
  });
  const memberId = memberStore.ensureIdentity().deviceId;
  ownerStore.addPairedDevice({ device: memberStore.publicDevice(), role: 'member', teamId: team.id });

  const owner = makeController(ownerHome, { store: ownerStore });
  const member = makeController(memberHome, { store: memberStore });
  try {
    assert.equal(member.store.getTeam().members.find((m) => m.deviceId === memberId).role, 'member');
    assert.notEqual(memberId, team.ownerDeviceId);
    // Раньше getLocalStatus/ensureLocalPersonalKey создавал ключ участнику при первом статусе.
    const statusAfterJoin = await member.handleCommand('device.status');
    assert.equal(member.agent.keys.activePersonalKeysFor(memberId, team.id).length, 0);
    assert.equal(statusAfterJoin.keys.personal.active, false);
    assert.equal(statusAfterJoin.keys.personal.record, null);
    assert.deepEqual(statusAfterJoin.keys.personal.records, []);
    assert.deepEqual(statusAfterJoin.keys.personalRecords, []);
    assert.deepEqual(member.agent.keys.localAuthRecords().filter((r) => r.type === 'personal'), []);

    // team.activate больше не создаёт личный-командный ключ.
    const activated = await member.handleCommand('team.activate', { teamId: team.id });
    assert.equal(activated.activeId, team.id);
    assert.equal(member.agent.keys.activePersonalKeysFor(memberId, team.id).length, 0);
    assert.equal(activated.status.keys.personal.active, false);

    // Входящий team.sync (раньше _applyTeamSyncParams вызывал ensureLocalPersonalKey) тоже не создаёт ключ.
    const snapshot = owner.agent.buildTeamSyncSnapshot();
    const syncResult = await member.agent.handleRemoteRequest(ownerId, 'team.sync', { snapshot });
    assert.equal(syncResult.ok, true);
    assert.equal(member.agent.keys.activePersonalKeysFor(memberId, team.id).length, 0);
    const statusAfterSync = await member.handleCommand('device.status');
    assert.equal(statusAfterSync.keys.personal.active, false);
    assert.equal(statusAfterSync.keys.personal.record, null);
    assert.deepEqual(statusAfterSync.keys.personal.records, []);
    assert.deepEqual(statusAfterSync.keys.personalRecords, []);

    // sync.now / keys.list на участнике также не содержат самосозданного личного ключа.
    const synced = await member.handleCommand('sync.now');
    assert.equal(synced.ok, true);
    assert.equal(member.agent.keys.activePersonalKeysFor(memberId, team.id).length, 0);
    const listed = await member.handleCommand('keys.list', {});
    assert.deepEqual(listed.personal, []);
    assert.equal(listed.team.some((record) => record.type === 'personal'), false);
    const rawKeys = member.agent.keys.activeKeys({ teamId: team.id });
    assert.equal(rawKeys.some((record) => record.type === 'personal'), false);
  } finally {
    await owner.agent.close({ disposeServer: false });
    await member.agent.close({ disposeServer: false });
    removeDir(ownerHome);
    removeDir(memberHome);
  }
});
