import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createHubKeyRecord, generateHubKey, verifyHubKey } from '../src/auth.mjs';
import { TeamStore, TeamError } from '../src/team.mjs';
import { TeamKeyStore, KEY_TYPE_REMOVED_MESSAGE, KEYS_SCHEMA_VERSION } from '../src/team-keys.mjs';
import { PersonalKeyStore, readPersonalKeyAuthRecords } from '../src/personal-keys.mjs';
import { migratePersonalTeamKeys } from '../src/v022-migration.mjs';
import { DeviceController } from '../src/device-controller.mjs';
import { generateDeviceKeys, deviceIdFromPublicKey } from '../src/device-identity.mjs';
import { makeTempHome, removeDir } from './helpers.mjs';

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

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function legacyPersonalRecord({ teamId, deviceId, createdBy = deviceId, label = 'Старый личный', secret = generateHubKey(), createdAt = '2026-12-20T10:00:00.000Z', id = null, version = 1 }) {
  const keyId = id || `key_${crypto.randomBytes(8).toString('hex')}`;
  return {
    secretKey: secret,
    record: {
      id: keyId,
      teamId,
      type: 'personal',
      label,
      deviceId,
      createdBy,
      createdAt,
      version,
      revokedAt: null,
      revokedByVote: null,
      revokedReason: null,
      replacedBy: null,
      hash: createHubKeyRecord(secret),
    },
  };
}

function legacyTeamRecord({ teamId, createdBy, label = 'Общий', secret = generateHubKey(), createdAt = '2026-12-20T10:00:00.000Z', id = null }) {
  const keyId = id || `key_${crypto.randomBytes(8).toString('hex')}`;
  return {
    secretKey: secret,
    record: {
      id: keyId,
      teamId,
      type: 'team',
      label,
      deviceId: null,
      createdBy,
      createdAt,
      version: 1,
      revokedAt: null,
      revokedByVote: null,
      revokedReason: null,
      replacedBy: null,
      hash: createHubKeyRecord(secret),
    },
  };
}

function writeTeamKeys(home, keys) {
  const map = {};
  for (const key of keys) map[key.record.id] = key.record;
  writeJson(path.join(home, 'team-keys.json'), { schemaVersion: KEYS_SCHEMA_VERSION, keys: map });
}

function expectCode(fn, code, messagePart = null) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof TeamError, 'ошибка должна быть TeamError/KeyError');
    assert.equal(err.code, code);
    if (messagePart) assert.ok(String(err.message).includes(messagePart), `сообщение содержит «${messagePart}»`);
    return true;
  });
}

test('v0.22 remove personal-team: создание личного-командного ключа отклоняется с KEY_TYPE_REMOVED', () => {
  const home = makeTempHome('byokdock-v022-removed-create-');
  try {
    const store = new TeamStore({ home, deviceName: 'Владелец' });
    const team = store.createTeam({ label: 'команда', name: 'Студия' });
    const owner = store.ensureIdentity().deviceId;
    const member = fakeDevice('Участник');
    store.addPairedDevice({ device: member, role: 'member', pin: member.pin, address: member.address });
    const keys = new TeamKeyStore({ home, teamStore: store });

    const expectRemoved = (fn) => expectCode(fn, 'KEY_TYPE_REMOVED', 'Личный-командный ключ убран');

    expectRemoved(() => keys.createPersonalKey({ label: 'Личный', actorId: owner }));
    expectRemoved(() => keys.createPersonalKey({ label: 'Личный', deviceId: member.deviceId, actorId: owner }));
    expectRemoved(() => keys.createKey({ type: 'personal', label: 'Личный', actorId: owner }));
    expectRemoved(() => keys.createKey({ type: 'personal', label: 'Личный', actorId: member.deviceId }));
    expectRemoved(() => keys.setPersonalKey({ value: generateHubKey(), label: 'Свой', actorId: owner }));
    expectRemoved(() => keys.ensurePersonalKey(member.deviceId));
    assert.equal(KEY_TYPE_REMOVED_MESSAGE.includes('личный ключ или обще-командный'), true);

    // Новые personal-записи не появились на диске.
    assert.equal(fs.existsSync(path.join(home, 'team-keys.json')), false);
    assert.deepEqual(keys.activeKeys({ teamId: team.id }), []);
    assert.deepEqual(keys.publicRecords({ teamId: team.id }), []);

    // Обще-командный ключ создаётся как раньше.
    const teamKey = keys.createKey({ type: 'team', label: 'Общий', actorId: owner });
    assert.equal(teamKey.record.type, 'team');
    assert.equal(teamKey.record.teamId, team.id);
    assert.equal(teamKey.record.deviceId, null);
    assert.match(teamKey.secretKey, /^byokdock_/);
    assert.equal(keys.publicRecords({ teamId: team.id }).length, 1);
    assert.equal(keys.publicRecords({ teamId: team.id })[0].legacy, false);

    // Другие типы по-прежнему валидируются как неподдерживаемые.
    expectCode(() => keys.createKey({ type: 'bogus', label: 'x', actorId: owner }), 'KEY_BAD_TYPE');
  } finally {
    removeDir(home);
  }
});

test('v0.22 remove personal-team: старые personal-записи читаются и отзываются, team-ключи не трогаются', () => {
  const home = makeTempHome('byokdock-v022-removed-read-');
  try {
    const store = new TeamStore({ home, deviceName: 'Владелец' });
    const team = store.createTeam({ label: 'команда', name: 'Студия' });
    const owner = store.ensureIdentity().deviceId;
    const oldPersonal = legacyPersonalRecord({ teamId: team.id, deviceId: owner, label: 'Старый личный' });
    const teamKey = legacyTeamRecord({ teamId: team.id, createdBy: owner, label: 'Общий' });
    writeTeamKeys(home, [oldPersonal, teamKey]);

    const keys = new TeamKeyStore({ home, teamStore: store });
    const stored = keys.get(oldPersonal.record.id);
    assert.equal(stored.type, 'personal');
    assert.equal(stored.deviceId, owner);
    assert.equal(keys.activePersonalFor(owner, team.id).id, oldPersonal.record.id);
    assert.equal(keys.activePersonalKeysFor(owner, team.id).length, 1);
    assert.ok(keys.activeKeys({ teamId: team.id }).some((r) => r.id === oldPersonal.record.id));
    assert.ok(keys.localAuthRecords().some((r) => r.keyId === oldPersonal.record.id));

    const publics = keys.publicRecords({ teamId: team.id });
    const pubPersonal = publics.find((r) => r.id === oldPersonal.record.id);
    assert.ok(pubPersonal);
    assert.equal(pubPersonal.legacy, true);
    assert.equal(pubPersonal.revoked, false);
    assert.equal(JSON.stringify(publics).includes(oldPersonal.secretKey), false);

    // Синхронизация старой записи продолжает работать (для миграции у других устройств).
    const sync = keys.buildSyncPayload(team.id);
    assert.ok(sync.records.some((r) => r.id === oldPersonal.record.id));
    assert.equal(JSON.stringify(sync).includes(oldPersonal.secretKey), false);

    // Отзыв старого personal-ключа остаётся доступным.
    const revoked = keys.revokePersonalKey({ keyId: oldPersonal.record.id, actorId: owner });
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.revokedReason, 'manual');
    assert.equal(keys.activePersonalFor(owner, team.id), null);
    assert.equal(keys.publicRecords({ teamId: team.id }).find((r) => r.id === oldPersonal.record.id).revoked, true);
    // Командный ключ не затронут.
    assert.equal(keys.get(teamKey.record.id).revokedAt, null);
    assert.ok(keys.activeKeys({ teamId: team.id }).some((r) => r.id === teamKey.record.id));
    assert.ok(keys.localAuthRecords().some((r) => r.keyId === teamKey.record.id));
  } finally {
    removeDir(home);
  }
});

test('v0.22 remove personal-team: миграция переносит активные personal в personal-keys и помечает revoked type-removed', () => {
  const home = makeTempHome('byokdock-v022-removed-migrate-');
  try {
    const fixed = Date.parse('2026-12-29T12:00:00.000Z');
    const store = new TeamStore({ home, deviceName: 'Владелец' });
    const team = store.createTeam({ label: 'команда', name: 'Студия' });
    const owner = store.ensureIdentity().deviceId;
    const activePersonal = legacyPersonalRecord({
      teamId: team.id,
      deviceId: owner,
      label: 'Личный в команде',
      createdAt: '2026-12-21T09:30:00.000Z',
    });
    const teamKey = legacyTeamRecord({ teamId: team.id, createdBy: owner, label: 'Общий' });
    const revokedPersonal = legacyPersonalRecord({ teamId: team.id, deviceId: owner, label: 'Уже отозван' });
    revokedPersonal.record.revokedAt = '2026-12-22T10:00:00.000Z';
    revokedPersonal.record.revokedReason = 'manual';
    revokedPersonal.record.version = 2;
    writeTeamKeys(home, [activePersonal, teamKey, revokedPersonal]);

    const teamJsonPath = path.join(home, 'team.json');
    const teamJsonBefore = fs.readFileSync(teamJsonPath, 'utf8');
    const teamKeyBefore = readJson(path.join(home, 'team-keys.json')).keys[teamKey.record.id];

    const result = migratePersonalTeamKeys({
      home,
      teamStore: store,
      personalKeyStore: new PersonalKeyStore({ home, teamStore: store, now: () => fixed }),
      now: () => fixed,
    });
    assert.equal(result.migratedKeys.length, 1);
    assert.equal(result.migratedKeys[0].fromKeyId, activePersonal.record.id);
    assert.equal(result.migratedKeys[0].label, 'Личный в команде');
    assert.match(result.migratedKeys[0].toKeyId, /^key_[0-9a-f]{16}$/);
    assert.deepEqual(result.skipped, [{ keyId: revokedPersonal.record.id, reason: 'revoked' }]);

    // В personal-keys.json: личный вне команды с тем же хешем/label/deviceId/createdAt.
    const personalOnDisk = readJson(path.join(home, 'personal-keys.json'));
    assert.equal(Object.keys(personalOnDisk.keys).length, 1);
    const migrated = personalOnDisk.keys[result.migratedKeys[0].toKeyId];
    assert.equal(migrated.type, 'personal-outside');
    assert.equal(migrated.label, activePersonal.record.label);
    assert.equal(migrated.deviceId, activePersonal.record.deviceId);
    assert.equal(migrated.createdAt, activePersonal.record.createdAt);
    assert.equal(migrated.revokedAt, null);
    assert.equal(migrated.hash.keyHash, activePersonal.record.hash.keyHash);
    assert.equal(migrated.hash.keySalt, activePersonal.record.hash.keySalt);
    assert.deepEqual(migrated.hash.keyKdf, activePersonal.record.hash.keyKdf);
    const personalRaw = fs.readFileSync(path.join(home, 'personal-keys.json'), 'utf8');
    assert.equal(personalRaw.includes(activePersonal.secretKey), false);
    const auth = readPersonalKeyAuthRecords(home);
    assert.equal(auth.length, 1);
    assert.equal(verifyHubKey(activePersonal.secretKey, auth[0]), true);
    assert.equal(auth[0].type, 'personal-outside');
    assert.equal(auth[0].teamId, null);

    // В team-keys.json: старый personal отозван type-removed, team-ключ не изменён.
    const teamKeysOnDisk = readJson(path.join(home, 'team-keys.json'));
    const oldPersonal = teamKeysOnDisk.keys[activePersonal.record.id];
    assert.ok(oldPersonal.revokedAt);
    assert.equal(oldPersonal.revokedAt, new Date(fixed).toISOString());
    assert.equal(oldPersonal.revokedReason, 'type-removed');
    assert.equal(oldPersonal.revokedByVote, null);
    assert.equal(oldPersonal.version, activePersonal.record.version + 1);
    assert.deepEqual(teamKeysOnDisk.keys[teamKey.record.id], teamKeyBefore, 'командный ключ не тронут');
    assert.deepEqual(teamKeysOnDisk.keys[revokedPersonal.record.id], revokedPersonal.record, 'уже отозванный не тронут');
    assert.equal(fs.readFileSync(teamJsonPath, 'utf8'), teamJsonBefore, 'team.json не изменён');
    assert.equal(fs.existsSync(path.join(home, 'team-keys.json')), true, 'файл не удалён');

    // Свежий store читает файл: активных личных-командных нет, team-ключ активен.
    const fresh = new TeamKeyStore({ home, teamStore: store });
    assert.equal(fresh.activePersonalFor(owner, team.id), null);
    assert.deepEqual(fresh.activeKeys({ teamId: team.id }).map((r) => r.id), [teamKey.record.id]);
    const freshPublic = fresh.publicRecords({ teamId: team.id });
    const migratedPublic = freshPublic.find((r) => r.id === activePersonal.record.id);
    assert.equal(migratedPublic.revoked, true);
    assert.equal(migratedPublic.revokedReason, 'type-removed');
    assert.equal(migratedPublic.legacy, true);

    // В сводке нет секретов и хешей.
    const resultJson = JSON.stringify(result);
    for (const key of [activePersonal, teamKey, revokedPersonal]) {
      assert.equal(resultJson.includes(key.secretKey), false);
      assert.equal(resultJson.includes(key.record.hash.keyHash), false);
    }
    assert.equal(resultJson.includes('keyHash'), false);
    assert.equal(resultJson.includes('keySalt'), false);

    // Повторная миграция идемпотентна.
    const teamKeysBeforeSecond = fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8');
    const personalBeforeSecond = fs.readFileSync(path.join(home, 'personal-keys.json'), 'utf8');
    const again = migratePersonalTeamKeys({ home, teamStore: store, now: () => fixed });
    assert.deepEqual(again.migratedKeys, []);
    assert.equal(again.skipped.length, 2);
    assert.equal(again.skipped.find((item) => item.keyId === activePersonal.record.id).reason, 'revoked');
    assert.equal(fs.readFileSync(path.join(home, 'personal-keys.json'), 'utf8'), personalBeforeSecond);
    assert.equal(fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8'), teamKeysBeforeSecond);
  } finally {
    removeDir(home);
  }
});

test('v0.22 remove personal-team: битый personal-keys не отзывает старые ключи, отсутствие файлов не роняет миграцию', () => {
  const dirs = [];
  const newHome = (prefix) => {
    const home = makeTempHome(prefix);
    dirs.push(home);
    return home;
  };
  try {
    // Пустой home.
    const empty = newHome('byokdock-v022-removed-empty-');
    const emptyResult = migratePersonalTeamKeys({ home: empty });
    assert.deepEqual(emptyResult.migratedKeys, []);
    assert.deepEqual(emptyResult.skipped, []);
    assert.equal(emptyResult.skippedReason, 'no-team-keys');

    // Битый personal-keys.json: старые записи остаются активными, team-keys не переписан.
    const home = newHome('byokdock-v022-removed-corrupt-');
    const store = new TeamStore({ home, deviceName: 'Владелец' });
    const team = store.createTeam({ label: 'команда', name: 'Студия' });
    const owner = store.ensureIdentity().deviceId;
    const activePersonal = legacyPersonalRecord({ teamId: team.id, deviceId: owner });
    const teamKey = legacyTeamRecord({ teamId: team.id, createdBy: owner });
    writeTeamKeys(home, [activePersonal, teamKey]);
    const teamKeysBefore = fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8');
    const personalPath = path.join(home, 'personal-keys.json');
    fs.writeFileSync(personalPath, '{broken', { mode: 0o600 });

    const result = migratePersonalTeamKeys({ home, teamStore: store });
    assert.deepEqual(result.migratedKeys, []);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].keyId, activePersonal.record.id);
    assert.equal(result.skipped[0].reason, 'personal-keys-invalid');
    assert.equal(fs.readFileSync(personalPath, 'utf8'), '{broken');
    assert.equal(fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8'), teamKeysBefore, 'старая запись не отозвана');
  } finally {
    for (const home of dirs) removeDir(home);
  }
});

test('v0.22 remove personal-team: DeviceController скрывает personal-командные из keys.list/status, старые можно отозвать', async () => {
  const home = makeTempHome('byokdock-v022-removed-ctl-');
  const ctl = makeController(home);
  try {
    const createdTeam = await ctl.handleCommand('team.create', { label: 'команда', name: 'Студия' });
    const teamId = createdTeam.team.id;
    const ownerId = ctl.store.ensureIdentity().deviceId;
    const member = fakeDevice('Участник');
    ctl.store.addPairedDevice({ device: member, role: 'member', teamId });

    // keys.create type:'personal' отклоняется, ключ не создаётся.
    const personalError = await ctl.handleCommand('keys.create', { type: 'personal', label: 'Личный' })
      .then(() => null, (err) => err);
    assert.equal(personalError instanceof TeamError, true);
    assert.equal(personalError.code, 'KEY_TYPE_REMOVED');
    assert.match(personalError.message, /Личный-командный ключ убран/);
    assert.equal(ctl.agent.keys.activeKeys({ teamId }).length, 0);

    // keys.personal.set тоже больше не создаёт личный-командный ключ.
    const setError = await ctl.handleCommand('keys.personal.set', { value: generateHubKey(), label: 'Свой' })
      .then(() => null, (err) => err);
    assert.equal(setError.code, 'KEY_TYPE_REMOVED');
    assert.equal(ctl.agent.keys.activeKeys({ teamId }).length, 0);

    // keys.create type:'team' работает как раньше.
    const teamKey = await ctl.handleCommand('keys.create', { type: 'team', label: 'Общий' });
    assert.equal(teamKey.key.type, 'team');
    assert.equal(teamKey.key.teamId, teamId);
    assert.equal(teamKey.key.deviceId, null);
    assert.match(teamKey.secretKey, /^byokdock_/);

    // keys.outside.create/list/revoke — личные вне команды работают как раньше.
    const outside = await ctl.handleCommand('keys.outside.create', { label: 'Вне команды' });
    assert.equal(outside.key.type, 'personal-outside');
    const outsideList = await ctl.handleCommand('keys.outside.list', {});
    assert.deepEqual(outsideList.keys.map((key) => key.id), [outside.key.id]);
    const outsideRevoked = await ctl.handleCommand('keys.outside.revoke', { keyId: outside.key.id });
    assert.equal(outsideRevoked.key.revoked, true);
    const outside2 = await ctl.handleCommand('keys.outside.create', { label: 'Второй личный' });

    // Добавляем старую активную personal-запись в team-keys.json (как после обновления
    // с v0.21): store перечитывает файл, но наружу она не предлагается.
    const legacy = legacyPersonalRecord({ teamId, deviceId: ownerId, createdBy: ownerId, label: 'Старый личный' });
    const file = path.join(home, 'team-keys.json');
    const onDisk = readJson(file);
    onDisk.keys[legacy.record.id] = legacy.record;
    writeJson(file, onDisk);
    ctl.agent.keys._data = undefined;

    const listed = await ctl.handleCommand('keys.list', {});
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.personal.map((key) => key.id), [outside2.key.id]);
    assert.equal(listed.team.some((key) => key.type === 'personal'), false, 'keys.list не показывает personal-командные');
    assert.deepEqual(listed.team.map((key) => key.id), [teamKey.key.id]);
    const listedJson = JSON.stringify(listed);
    assert.equal(listedJson.includes(legacy.secretKey), false);
    assert.equal(listedJson.includes('keyHash'), false);

    const status = await ctl.handleCommand('device.status');
    assert.equal(status.keys.records.some((record) => record.type === 'personal'), false);
    assert.equal(status.teamKeys.records.some((record) => record.type === 'personal'), false);
    assert.deepEqual(status.keys.records.map((record) => record.id), [teamKey.key.id]);
    assert.deepEqual(status.keys.personalRecords, []);
    assert.deepEqual(status.keys.personal.records, []);
    assert.equal(status.keys.personal.record, null);
    assert.equal(status.keys.personal.active, false);
    assert.deepEqual(status.personalKeys.map((key) => key.id), [outside2.key.id]);
    assert.equal(status.personalKey.active, true);

    // Отзыв старого personal-командного ключа совместимой командой остаётся.
    const revokedLegacy = await ctl.handleCommand('keys.personal.revoke', { keyId: legacy.record.id, teamId });
    assert.equal(revokedLegacy.ok, true);
    assert.equal(revokedLegacy.key.id, legacy.record.id);
    assert.equal(revokedLegacy.key.revoked, true);
    assert.equal(revokedLegacy.key.revokedReason, 'manual');
    assert.equal(ctl.agent.keys.activePersonalKeysFor(ownerId, teamId).length, 0);
    assert.equal(revokedLegacy.status.keys.records.some((record) => record.type === 'personal'), false);
  } finally {
    await ctl.agent.close({ disposeServer: false });
    removeDir(home);
  }
});

test('v0.22 remove personal-team: startup migration переносит старые personal и не падает', async () => {
  const home = makeTempHome('byokdock-v022-removed-start-');
  try {
    // Готовим fixture до старта агента.
    const store = new TeamStore({ home, deviceName: 'Владелец' });
    const team = store.createTeam({ label: 'команда', name: 'Студия' });
    const ownerId = store.ensureIdentity().deviceId;
    const legacy = legacyPersonalRecord({ teamId: team.id, deviceId: ownerId, label: 'Старый личный' });
    const teamKey = legacyTeamRecord({ teamId: team.id, createdBy: ownerId });
    writeTeamKeys(home, [legacy, teamKey]);

    const started = makeController(home, { store });
    try {
      const migration = started.agent.startupMigration;
      assert.equal(migration.personalTeam.migrated, 1);
      assert.equal(migration.personalTeam.migratedIds.length, 1);
      assert.equal(migration.personalTeam.skipped, 0);

      const personal = readJson(path.join(home, 'personal-keys.json'));
      const records = Object.values(personal.keys);
      assert.equal(records.length, 1);
      assert.equal(records[0].type, 'personal-outside');
      assert.equal(records[0].label, 'Старый личный');
      assert.equal(records[0].hash.keyHash, legacy.record.hash.keyHash);
      assert.equal(verifyHubKey(legacy.secretKey, records[0].hash), true);

      const teamKeys = readJson(path.join(home, 'team-keys.json'));
      assert.equal(teamKeys.keys[legacy.record.id].revokedReason, 'type-removed');
      assert.ok(teamKeys.keys[legacy.record.id].revokedAt);
      assert.equal(teamKeys.keys[teamKey.record.id].revokedAt, null);

      const status = await started.handleCommand('device.status');
      assert.equal(status.keys.records.some((record) => record.type === 'personal'), false);
      assert.deepEqual(status.keys.records.map((record) => record.id), [teamKey.record.id]);
      assert.deepEqual(status.keys.personal.records, []);
      assert.deepEqual(status.keys.personalRecords, []);
      assert.equal(status.personalKeys.length, 1);
      assert.equal(status.personalKey.active, true);
    } finally {
      await started.agent.close({ disposeServer: false });
    }
  } finally {
    removeDir(home);
  }
});
