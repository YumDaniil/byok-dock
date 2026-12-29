import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempHome, removeDir } from './helpers.mjs';
import { createHubKeyRecord, generateHubKey, verifyHubKey } from '../src/auth.mjs';
import { TeamStore } from '../src/team.mjs';
import { TeamKeyStore } from '../src/team-keys.mjs';
import { readPersonalKeyAuthRecords } from '../src/personal-keys.mjs';
import { DeviceController } from '../src/device-controller.mjs';

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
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

function addLegacyPersonalRecord(home, { teamId, deviceId, label, createdBy = deviceId }) {
  const secret = generateHubKey();
  const id = `key_${crypto.randomBytes(8).toString('hex')}`;
  const file = path.join(home, 'team-keys.json');
  const data = readJson(file);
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
  writeJson(file, data);
  return { record: { id, teamId, type: 'personal', label, deviceId, createdBy }, secretKey: secret };
}

/** Старый home v0.21: config.json с ключом хаба, команда + связка, ключи в team-keys.json. */
function prepareLegacyHome(prefix) {
  const home = makeTempHome(prefix);
  const teamStore = new TeamStore({ home, deviceName: 'Владелец' });
  const ownerId = teamStore.ensureIdentity().deviceId;
  const link = teamStore.createTeam({ label: 'связка', name: 'Дом' });
  const team = teamStore.createTeam({ label: 'команда', name: 'Студия' });
  const keys = new TeamKeyStore({ home, teamStore });
  const linkKey = keys.createKey({ type: 'team', teamId: link.id, label: 'Ключ связки', actorId: ownerId });
  const teamKey = keys.createKey({ type: 'team', teamId: team.id, label: 'Рабочий', actorId: ownerId });
  // Старые личные-командные ключи (тип убран в v0.22): кладём напрямую в файл.
  const linkPersonal = addLegacyPersonalRecord(home, { teamId: link.id, deviceId: ownerId, label: 'Личный связки' });
  const teamPersonal = addLegacyPersonalRecord(home, { teamId: team.id, deviceId: ownerId, label: 'Личный команды' });

  const hubSecret = generateHubKey();
  const hubHash = createHubKeyRecord(hubSecret);
  const configFile = path.join(home, 'config.json');
  writeJson(configFile, {
    schemaVersion: 1,
    keyHash: hubHash.keyHash,
    keySalt: hubHash.keySalt,
    keyKdf: hubHash.keyKdf,
    providers: {},
  });

  const teamFile = path.join(home, 'team.json');
  const teamKeysFile = path.join(home, 'team-keys.json');
  return {
    home,
    ownerId,
    link,
    team,
    linkKey,
    linkPersonal,
    teamPersonal,
    teamKey,
    hubSecret,
    hubHash,
    configFile,
    teamFile,
    teamKeysFile,
    teamJsonBefore: fs.readFileSync(teamFile, 'utf8'),
    teamKeysBefore: readJson(teamKeysFile),
    teamKeysRawBefore: fs.readFileSync(teamKeysFile, 'utf8'),
    configRawBefore: fs.readFileSync(configFile, 'utf8'),
  };
}

test('v0.22 startup migration: при старте ключ хаба становится личным «Основной», ключи связки — личными', async () => {
  const fixture = prepareLegacyHome('byokdock-v022-start-');
  const logs = [];
  const ctl = makeController(fixture.home, { logger: (line) => logs.push(String(line)) });
  try {
    const migration = ctl.agent.startupMigration;
    assert.equal(migration.hubKey.migrated, true);
    assert.match(migration.hubKey.keyId, /^key_[0-9a-f]{16}$/);
    assert.equal(migration.links.links, 1);
    assert.equal(migration.links.migrated, 2);
    assert.equal(migration.links.migratedIds.length, 2);
    assert.equal(migration.links.skipped, 0);
    // Личный-командный ключ обычной команды переносится отдельной миграцией;
    // личный связки уже импортирован миграцией связок и помечается revoked.
    assert.equal(migration.personalTeam.migrated, 1);
    assert.equal(migration.personalTeam.migratedIds.length, 1);
    assert.equal(migration.personalTeam.skipped, 1);

    // Сводка и лог — без секретов и хешей.
    const summaryJson = JSON.stringify(migration);
    const logText = logs.join('\n');
    for (const text of [summaryJson, logText]) {
      assert.equal(text.includes(fixture.hubSecret), false);
      assert.equal(text.includes(fixture.hubHash.keyHash), false);
      assert.equal(text.includes(fixture.hubHash.keySalt), false);
      assert.equal(text.includes('keyHash'), false);
      assert.equal(text.includes('keySalt'), false);
    }
    assert.match(logText, /v0\.22 миграция ключей/);

    // В personal-keys.json: «Основной» с тем же хешем + ключи связки + личный команды.
    const personalPath = path.join(fixture.home, 'personal-keys.json');
    const personalRaw = fs.readFileSync(personalPath, 'utf8');
    const personal = JSON.parse(personalRaw);
    const records = Object.values(personal.keys);
    assert.equal(records.length, 4);
    assert.equal(personalRaw.includes(fixture.hubSecret), false);

    const hubRecord = records.find((record) => record.label === 'Основной');
    assert.ok(hubRecord, 'ключ хаба перенесён как «Основной»');
    assert.equal(hubRecord.type, 'personal-outside');
    assert.equal(hubRecord.deviceId, fixture.ownerId);
    assert.equal(hubRecord.revokedAt, null);
    assert.equal(hubRecord.hash.keyHash, fixture.hubHash.keyHash);
    assert.equal(hubRecord.hash.keySalt, fixture.hubHash.keySalt);
    assert.deepEqual(hubRecord.hash.keyKdf, fixture.hubHash.keyKdf);
    const hubAuth = readPersonalKeyAuthRecords(fixture.home).find((record) => record.keyId === hubRecord.id);
    assert.ok(hubAuth);
    assert.equal(verifyHubKey(fixture.hubSecret, hubAuth), true, 'старый ключ хаба продолжает работать');

    for (const source of [fixture.linkKey, fixture.linkPersonal, fixture.teamPersonal]) {
      const original = fixture.teamKeysBefore.keys[source.record.id];
      const migrated = records.find((record) => record.hash.keyHash === original.hash.keyHash);
      assert.ok(migrated, `ключ ${source.record.id} перенесён`);
      assert.equal(migrated.type, 'personal-outside');
      assert.equal(migrated.label, source.record.label);
      assert.equal(migrated.revokedAt, null);
      assert.equal(migrated.deviceId, fixture.ownerId);
    }

    // Ключ обычной команды не мигрирован.
    const teamKeyRaw = fixture.teamKeysBefore.keys[fixture.teamKey.record.id];
    assert.equal(records.some((record) => record.hash.keyHash === teamKeyRaw.hash.keyHash), false);

    // Старые файлы не удалены; config.json и team.json не изменены.
    assert.equal(fs.readFileSync(fixture.configFile, 'utf8'), fixture.configRawBefore);
    assert.equal(fs.readFileSync(fixture.teamFile, 'utf8'), fixture.teamJsonBefore);
    // team-keys.json: командные ключи не изменены, старые personal помечены revoked type-removed.
    const teamKeysAfter = readJson(fixture.teamKeysFile);
    for (const source of [fixture.linkKey, fixture.teamKey]) {
      assert.deepEqual(
        teamKeysAfter.keys[source.record.id],
        fixture.teamKeysBefore.keys[source.record.id],
        `team-ключ ${source.record.id} не изменён`,
      );
    }
    for (const source of [fixture.linkPersonal, fixture.teamPersonal]) {
      const record = teamKeysAfter.keys[source.record.id];
      assert.ok(record.revokedAt, `personal ${source.record.id} отозван`);
      assert.equal(record.revokedReason, 'type-removed');
      assert.equal(record.version, 2);
    }

    // keys.list и статус содержат перенесённые личные ключи без секретов/хешей.
    const listed = await ctl.handleCommand('keys.list', {});
    assert.equal(listed.ok, true);
    assert.equal(listed.personal.length, 4);
    assert.equal(listed.team.some((record) => record.type === 'personal'), false);
    assert.deepEqual(new Set(listed.personal.map((key) => key.id)), new Set(records.map((record) => record.id)));
    const listLabels = new Set(listed.personal.map((key) => key.label));
    for (const label of ['Основной', 'Ключ связки', 'Личный связки', 'Личный команды']) {
      assert.equal(listLabels.has(label), true, `keys.list содержит «${label}»`);
    }
    const listJson = JSON.stringify(listed);
    assert.equal(listJson.includes(fixture.hubSecret), false);
    assert.equal(listJson.includes('keyHash'), false);
    assert.equal(listJson.includes('keySalt'), false);

    const status = await ctl.handleCommand('device.status');
    assert.equal(status.ok, true);
    assert.deepEqual(new Set(status.personalKeys.map((key) => key.id)), new Set(records.map((record) => record.id)));
    assert.equal(status.personalKey.active, true);
    const statusJson = JSON.stringify(status);
    assert.equal(statusJson.includes(fixture.hubSecret), false);
    assert.equal(statusJson.includes('keyHash'), false);
    assert.equal(statusJson.includes('keySalt'), false);
  } finally {
    await ctl.agent.close({ disposeServer: false });
    removeDir(fixture.home);
  }
});

test('v0.22 startup migration: повторный запуск не дублирует ключи', async () => {
  const fixture = prepareLegacyHome('byokdock-v022-start-again-');
  const first = makeController(fixture.home);
  let firstKeyId;
  let personalAfterFirst;
  try {
    firstKeyId = first.agent.startupMigration.hubKey.keyId;
    assert.equal(first.agent.startupMigration.hubKey.migrated, true);
    assert.equal(first.agent.startupMigration.links.migrated, 2);
    assert.equal(first.agent.startupMigration.personalTeam.migrated, 1);
    personalAfterFirst = fs.readFileSync(path.join(fixture.home, 'personal-keys.json'), 'utf8');
    assert.equal(Object.keys(JSON.parse(personalAfterFirst).keys).length, 4);
  } finally {
    await first.agent.close({ disposeServer: false });
  }

  const second = makeController(fixture.home);
  try {
    const migration = second.agent.startupMigration;
    assert.equal(migration.hubKey.migrated, false);
    assert.equal(migration.hubKey.skippedReason, 'already-imported');
    assert.equal(migration.hubKey.existingId, firstKeyId);
    assert.equal(migration.hubKey.keyId, undefined);
    assert.equal(migration.links.migrated, 0);
    assert.deepEqual(migration.links.migratedIds, []);
    assert.equal(migration.links.skipped, 2);
    assert.equal(migration.personalTeam.migrated, 0);
    assert.deepEqual(migration.personalTeam.migratedIds, []);
    assert.equal(migration.personalTeam.skipped, 2);

    const personalRaw = fs.readFileSync(path.join(fixture.home, 'personal-keys.json'), 'utf8');
    assert.equal(personalRaw, personalAfterFirst, 'файл личных ключей не изменён');
    assert.equal(Object.keys(JSON.parse(personalRaw).keys).length, 4, 'дубликаты не созданы');

    const status = await second.handleCommand('device.status');
    assert.equal(status.ok, true);
    assert.equal(status.personalKeys.length, 4);
    const listed = await second.handleCommand('keys.list', {});
    assert.equal(listed.ok, true);
    assert.equal(listed.personal.length, 4);
  } finally {
    await second.agent.close({ disposeServer: false });
    removeDir(fixture.home);
  }
});

test('v0.22 startup migration: отсутствующие и битые файлы не роняют старт', async () => {
  // Пустой home: контроллер стартует, статус работает, personal-keys.json не создаётся.
  const emptyHome = makeTempHome('byokdock-v022-start-empty-');
  const empty = makeController(emptyHome);
  try {
    assert.equal(empty.agent.startupMigration.hubKey.migrated, false);
    assert.equal(empty.agent.startupMigration.hubKey.skippedReason, 'no-config');
    assert.equal(empty.agent.startupMigration.links.migrated, 0);
    assert.equal(empty.agent.startupMigration.links.skippedReason, 'no-team-file');
    const status = await empty.handleCommand('device.status');
    assert.equal(status.ok, true);
    assert.deepEqual(status.personalKeys, []);
    assert.equal(fs.existsSync(path.join(emptyHome, 'personal-keys.json')), false);
  } finally {
    await empty.agent.close({ disposeServer: false });
    removeDir(emptyHome);
  }

  // Битые config.json / team.json / team-keys.json: конструктор не бросает, старые файлы целы.
  const brokenHome = makeTempHome('byokdock-v022-start-broken-');
  const brokenFiles = ['config.json', 'team.json', 'team-keys.json'];
  for (const name of brokenFiles) {
    fs.writeFileSync(path.join(brokenHome, name), '{broken', { mode: 0o600 });
  }
  const broken = makeController(brokenHome);
  try {
    assert.equal(broken.agent.startupMigration.hubKey.migrated, false);
    assert.equal(broken.agent.startupMigration.hubKey.skippedReason, 'config-invalid');
    assert.equal(broken.agent.startupMigration.links.migrated, 0);
    assert.equal(broken.agent.startupMigration.links.skippedReason, 'team-json-invalid');
    assert.equal(fs.existsSync(path.join(brokenHome, 'personal-keys.json')), false);
    for (const name of brokenFiles) {
      assert.equal(fs.readFileSync(path.join(brokenHome, name), 'utf8'), '{broken');
    }
  } finally {
    await broken.agent.close({ disposeServer: false });
    removeDir(brokenHome);
  }

  // Битый personal-keys.json: старт не падает, кандидаты пропущены, файл не перезаписан.
  const corruptFixture = prepareLegacyHome('byokdock-v022-start-corrupt-');
  const personalPath = path.join(corruptFixture.home, 'personal-keys.json');
  fs.writeFileSync(personalPath, '{broken', { mode: 0o600 });
  const corrupt = makeController(corruptFixture.home);
  try {
    assert.equal(corrupt.agent.startupMigration.hubKey.migrated, false);
    assert.equal(corrupt.agent.startupMigration.hubKey.skippedReason, 'personal-keys-invalid');
    assert.equal(corrupt.agent.startupMigration.links.migrated, 0);
    assert.equal(corrupt.agent.startupMigration.links.skipped, 2);
    assert.equal(fs.readFileSync(personalPath, 'utf8'), '{broken', 'битый personal-keys.json не перезаписан');
    assert.equal(fs.readFileSync(corruptFixture.teamFile, 'utf8'), corruptFixture.teamJsonBefore);
    assert.equal(fs.readFileSync(corruptFixture.teamKeysFile, 'utf8'), corruptFixture.teamKeysRawBefore);
  } finally {
    await corrupt.agent.close({ disposeServer: false });
    removeDir(corruptFixture.home);
  }
});
