import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createHubKeyRecord, generateHubKey, verifyHubKey } from '../src/auth.mjs';
import { TeamStore } from '../src/team.mjs';
import { TeamKeyStore } from '../src/team-keys.mjs';
import { PersonalKeyStore, readPersonalKeyAuthRecords } from '../src/personal-keys.mjs';
import { migrateLegacyHubKey, migrateLegacyLinks } from '../src/v022-migration.mjs';
import { makeTempHome, removeDir } from './helpers.mjs';

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Старая personal-запись (тип убран в v0.22) — добавляем напрямую в team-keys.json. */
function addLegacyPersonalRecord(home, { teamId, deviceId, label, createdBy = deviceId, secret = generateHubKey(), revoked = false }) {
  const id = `key_${crypto.randomBytes(8).toString('hex')}`;
  const createdAt = '2026-12-20T10:00:00.000Z';
  const file = path.join(home, 'team-keys.json');
  const data = readJson(file);
  data.keys[id] = {
    id,
    teamId,
    type: 'personal',
    label,
    deviceId,
    createdBy,
    createdAt,
    version: revoked ? 2 : 1,
    revokedAt: revoked ? '2026-12-21T10:00:00.000Z' : null,
    revokedByVote: null,
    revokedReason: revoked ? 'manual' : null,
    replacedBy: null,
    hash: createHubKeyRecord(secret),
  };
  writeJson(file, data);
  return {
    record: { id, teamId, type: 'personal', label, deviceId, createdBy, createdAt },
    secretKey: secret,
  };
}

test('v0.22 migration: ключ хаба переносится в личный «Основной» идемпотентно', () => {
  const home = makeTempHome('byokdock-v022-mig-hub-');
  try {
    const fixed = Date.parse('2026-12-28T12:00:00.000Z');
    const teamStore = new TeamStore({ home, deviceName: 'Владелец' });
    const local = teamStore.ensureIdentity();
    const secret = generateHubKey();
    const hubHash = createHubKeyRecord(secret);
    const configPath = path.join(home, 'config.json');
    writeJson(configPath, {
      schemaVersion: 1,
      keyHash: hubHash.keyHash,
      keySalt: hubHash.keySalt,
      keyKdf: hubHash.keyKdf,
      providers: {},
    });
    const configBefore = fs.readFileSync(configPath, 'utf8');

    const result = migrateLegacyHubKey({ home, teamStore, now: () => fixed });
    assert.equal(result.migrated, true);
    assert.match(result.keyId, /^key_[0-9a-f]{16}$/);
    assert.equal(result.skippedReason, undefined);
    assert.equal(result.existingId, undefined);

    const personal = new PersonalKeyStore({ home, teamStore });
    const record = personal.get(result.keyId);
    assert.equal(record.type, 'personal-outside');
    assert.equal(record.label, 'Основной');
    assert.equal(record.deviceId, local.deviceId);
    assert.equal(record.createdBy, local.deviceId);
    assert.equal(record.createdAt, new Date(fixed).toISOString());
    assert.equal(record.revokedAt, null);
    assert.equal(record.hash.keyHash, hubHash.keyHash);
    assert.equal(record.hash.keySalt, hubHash.keySalt);
    assert.deepEqual(record.hash.keyKdf, hubHash.keyKdf, 'keyKdf переносится как есть');

    const auth = readPersonalKeyAuthRecords(home);
    assert.equal(auth.length, 1);
    assert.equal(auth[0].keyId, result.keyId);
    assert.equal(verifyHubKey(secret, auth[0]), true, 'старый ключ хаба продолжает работать');
    assert.equal(verifyHubKey(generateHubKey(), auth[0]), false);

    const resultJson = JSON.stringify(result);
    assert.equal(resultJson.includes(secret), false);
    assert.equal(resultJson.includes(hubHash.keyHash), false);
    assert.equal(resultJson.includes(hubHash.keySalt), false);
    assert.equal(resultJson.includes('keyHash'), false);
    assert.equal(resultJson.includes('keySalt'), false);
    const personalRaw = fs.readFileSync(path.join(home, 'personal-keys.json'), 'utf8');
    assert.equal(personalRaw.includes(secret), false, 'открытый ключ не пишется на диск');
    assert.equal(fs.readFileSync(configPath, 'utf8'), configBefore, 'config.json не изменяется');

    const again = migrateLegacyHubKey({ home, teamStore, now: () => fixed });
    assert.equal(again.migrated, false);
    assert.equal(again.existingId, result.keyId);
    assert.equal(again.skippedReason, 'already-imported');
    assert.equal(again.keyId, undefined);
    assert.equal(Object.keys(readJson(path.join(home, 'personal-keys.json')).keys).length, 1, 'дубликат не создан');

    // Без переданного teamStore миграция тоже идемпотентна (идентичность читается из device.json).
    const noStore = migrateLegacyHubKey({ home });
    assert.equal(noStore.migrated, false);
    assert.equal(noStore.existingId, result.keyId);
    assert.equal(Object.keys(readJson(path.join(home, 'personal-keys.json')).keys).length, 1);
  } finally {
    removeDir(home);
  }
});

test('v0.22 migration: ключи связки переносятся в личные, обычная команда и старые файлы не меняются', () => {
  const home = makeTempHome('byokdock-v022-mig-links-');
  try {
    const teamStore = new TeamStore({ home, deviceName: 'Владелец' });
    const owner = teamStore.ensureIdentity().deviceId;
    const link = teamStore.createTeam({ label: 'связка', name: 'Дом' });
    const team = teamStore.createTeam({ label: 'команда', name: 'Студия' });
    const keys = new TeamKeyStore({ home, teamStore });

    const linkTeam = keys.createKey({ type: 'team', teamId: link.id, label: 'Семейный общий', actorId: owner });
    const teamKey = keys.createKey({ type: 'team', teamId: team.id, label: 'Рабочий', actorId: owner });
    // Старые личные-командные ключи (создание типа убрано в v0.22).
    const linkPersonal = addLegacyPersonalRecord(home, { teamId: link.id, deviceId: owner, label: 'Личный связки' });
    const linkRevoked = addLegacyPersonalRecord(home, { teamId: link.id, deviceId: owner, label: 'Отозванный', revoked: true });
    const teamPersonal = addLegacyPersonalRecord(home, { teamId: team.id, deviceId: owner, label: 'Личный команды' });
    const linkKeys = [linkTeam, linkPersonal];
    const teamKeys = [teamKey, teamPersonal];
    keys._data = undefined;

    const teamPath = path.join(home, 'team.json');
    const teamKeysPath = path.join(home, 'team-keys.json');
    const teamJsonBefore = fs.readFileSync(teamPath, 'utf8');
    const teamKeysBefore = fs.readFileSync(teamKeysPath, 'utf8');
    const teamKeysBeforeObj = JSON.parse(teamKeysBefore);

    const result = migrateLegacyLinks({ home, teamStore });
    assert.deepEqual(result.links, [{ id: link.id, name: 'Дом' }]);
    assert.deepEqual(result.linkIds, [link.id]);
    assert.equal(result.migratedKeys.length, 2);
    assert.deepEqual(result.skipped, [{ keyId: linkRevoked.record.id, reason: 'revoked' }]);

    const byFrom = new Map(result.migratedKeys.map((item) => [item.fromKeyId, item]));
    const onDisk = readJson(path.join(home, 'personal-keys.json'));
    assert.equal(onDisk.schemaVersion, 1);
    assert.equal(Object.keys(onDisk.keys).length, 2);
    for (const source of linkKeys) {
      const migrated = byFrom.get(source.record.id);
      assert.ok(migrated, `ключ ${source.record.id} должен быть перенесён`);
      assert.match(migrated.toKeyId, /^key_[0-9a-f]{16}$/);
      assert.equal(migrated.label, source.record.label, 'label сохраняется');

      const original = keys.get(source.record.id);
      const stored = onDisk.keys[migrated.toKeyId];
      assert.ok(stored);
      assert.equal(stored.type, 'personal-outside');
      assert.equal(stored.label, source.record.label);
      assert.equal(stored.deviceId, owner);
      assert.equal(stored.createdAt, original.createdAt, 'createdAt сохраняется');
      assert.equal(stored.revokedAt, null);
      assert.equal(stored.revokedReason, null);
      assert.equal(stored.hash.keyHash, original.hash.keyHash, 'хеш перенесён без изменений');
      assert.equal(stored.hash.keySalt, original.hash.keySalt);
      assert.deepEqual(stored.hash.keyKdf, original.hash.keyKdf);
    }

    // Ключи связки активны и проверяются штатными средствами personal-keys.
    const personal = new PersonalKeyStore({ home, teamStore });
    assert.equal(personal.activeRecords().length, 2);
    assert.equal(personal.get(byFrom.get(linkTeam.record.id).toKeyId).hash.keyHash, keys.get(linkTeam.record.id).hash.keyHash);
    const auth = readPersonalKeyAuthRecords(home);
    assert.equal(auth.length, 2);
    const authById = new Map(auth.map((item) => [item.keyId, item]));
    for (const source of linkKeys) {
      const migrated = byFrom.get(source.record.id);
      const record = authById.get(migrated.toKeyId);
      assert.ok(record, `ключ ${migrated.toKeyId} должен проверяться`);
      assert.equal(record.type, 'personal-outside');
      assert.equal(record.teamId, null);
      assert.equal(verifyHubKey(source.secretKey, record), true);
      assert.equal(verifyHubKey(generateHubKey(), record), false);
    }

    // Ключи обычной команды не перенесены и не упомянуты как перенесённые.
    for (const source of teamKeys) {
      assert.equal(byFrom.has(source.record.id), false);
      assert.equal(result.skipped.some((item) => item.keyId === source.record.id), false);
      const originalHash = keys.get(source.record.id).hash.keyHash;
      assert.equal(Object.values(onDisk.keys).some((r) => r.hash.keyHash === originalHash), false);
    }

    // team.json и team-keys.json не изменены и не удалены.
    assert.equal(fs.readFileSync(teamPath, 'utf8'), teamJsonBefore, 'team.json не изменяется');
    assert.equal(fs.readFileSync(teamKeysPath, 'utf8'), teamKeysBefore, 'team-keys.json не изменяется');
    assert.deepEqual(readJson(teamKeysPath), teamKeysBeforeObj);

    // В сводке нет секретов и хешей.
    const resultJson = JSON.stringify(result);
    for (const source of [...linkKeys, ...teamKeys]) {
      assert.equal(resultJson.includes(source.secretKey), false);
    }
    assert.equal(resultJson.includes('keyHash'), false);
    assert.equal(resultJson.includes('keySalt'), false);
    const personalRaw = fs.readFileSync(path.join(home, 'personal-keys.json'), 'utf8');
    for (const source of [...linkKeys, ...teamKeys]) {
      assert.equal(personalRaw.includes(source.secretKey), false);
    }

    // Повторная миграция идемпотентна: дублей нет, уже перенесённые — skipped.
    const reloadedTeam = new TeamStore({ home });
    const freshPersonal = new PersonalKeyStore({ home, teamStore: reloadedTeam });
    const second = migrateLegacyLinks({ home, teamStore: reloadedTeam, personalKeyStore: freshPersonal });
    assert.deepEqual(second.links, result.links);
    assert.deepEqual(second.linkIds, [link.id]);
    assert.deepEqual(second.migratedKeys, []);
    assert.equal(second.skipped.length, 3);
    const skippedBy = new Map(second.skipped.map((item) => [item.keyId, item]));
    for (const source of linkKeys) {
      const item = skippedBy.get(source.record.id);
      assert.equal(item.reason, 'already-imported');
      assert.equal(item.existingId, byFrom.get(source.record.id).toKeyId);
    }
    assert.equal(skippedBy.get(linkRevoked.record.id).reason, 'revoked');
    assert.equal(Object.keys(readJson(path.join(home, 'personal-keys.json')).keys).length, 2, 'дубликаты не созданы');
    assert.equal(fs.readFileSync(teamPath, 'utf8'), teamJsonBefore);
    assert.equal(fs.readFileSync(teamKeysPath, 'utf8'), teamKeysBefore);
    assert.equal(freshPersonal.activeRecords().length, 2);
  } finally {
    removeDir(home);
  }
});

test('v0.22 migration: без связок ключи обычной команды не мигрируют и personal-keys.json не создаётся', () => {
  const home = makeTempHome('byokdock-v022-mig-nolinks-');
  try {
    const teamStore = new TeamStore({ home, deviceName: 'Владелец' });
    const owner = teamStore.ensureIdentity().deviceId;
    const team = teamStore.createTeam({ label: 'команда', name: 'Студия' });
    const keys = new TeamKeyStore({ home, teamStore });
    keys.createKey({ type: 'team', teamId: team.id, label: 'Рабочий', actorId: owner });
    addLegacyPersonalRecord(home, { teamId: team.id, deviceId: owner, label: 'Личный команды' });
    const teamKeysBefore = fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8');

    const result = migrateLegacyLinks({ home, teamStore });
    assert.deepEqual(result, { links: [], linkIds: [], migratedKeys: [], skipped: [] });
    assert.equal(fs.existsSync(path.join(home, 'personal-keys.json')), false);
    assert.equal(fs.readFileSync(path.join(home, 'team-keys.json'), 'utf8'), teamKeysBefore);
  } finally {
    removeDir(home);
  }
});

test('v0.22 migration: связка определяется по kind, label и слоту link; label по умолчанию — «Связка: <имя>»', () => {
  const home = makeTempHome('byokdock-v022-mig-fallback-');
  try {
    const linkKindId = 'team_aaaaaaaaaaaaaaaa';
    const linkLabelId = 'team_dddddddddddddddd';
    const linkSlotId = 'team_bbbbbbbbbbbbbbbb';
    const teamId = 'team_cccccccccccccccc';
    const notLinkId = 'team_eeeeeeeeeeeeeeee';
    const teamPath = path.join(home, 'team.json');
    writeJson(teamPath, {
      schemaVersion: 2,
      activeId: teamId,
      teams: [
        { id: teamId, label: 'команда', name: 'Обычная' },
        { id: linkKindId, kind: 'link', label: 'команда', name: 'Дача' },
        { id: linkLabelId, label: 'связка', name: 'Баня' },
        { id: notLinkId, kind: 'team', label: 'связка', name: 'Не связка' },
      ],
      link: { id: linkSlotId, name: 'Поездки' },
    });
    const hashKind = createHubKeyRecord(generateHubKey());
    const hashSlot = createHubKeyRecord(generateHubKey());
    const hashNotLink = createHubKeyRecord(generateHubKey());
    const teamKeysPath = path.join(home, 'team-keys.json');
    writeJson(teamKeysPath, {
      schemaVersion: 2,
      keys: {
        key_1111111111111111: {
          id: 'key_1111111111111111',
          teamId: linkKindId,
          type: 'team',
          deviceId: null,
          label: '',
          createdBy: 'dev_0000000000000000',
          createdAt: '2026-12-20T10:00:00.000Z',
          version: 1,
          revokedAt: null,
          hash: hashKind,
        },
        key_2222222222222222: {
          id: 'key_2222222222222222',
          teamId: linkSlotId,
          type: 'personal',
          deviceId: 'dev_abcdef0123456789',
          label: 'Личный',
          createdBy: 'dev_abcdef0123456789',
          createdAt: '2026-12-20T10:00:00.000Z',
          version: 1,
          revokedAt: null,
          hash: hashSlot,
        },
        key_3333333333333333: {
          id: 'key_3333333333333333',
          teamId: notLinkId,
          type: 'team',
          deviceId: null,
          label: 'Не должен мигрировать',
          createdBy: 'dev_0000000000000000',
          createdAt: '2026-12-20T10:00:00.000Z',
          version: 1,
          revokedAt: null,
          hash: hashNotLink,
        },
      },
    });
    const teamBefore = fs.readFileSync(teamPath, 'utf8');
    const teamKeysBefore = fs.readFileSync(teamKeysPath, 'utf8');

    // teamStore не передан — миграция сама создаёт идентичность при необходимости.
    const result = migrateLegacyLinks({ home, now: () => Date.parse('2026-12-28T12:00:00.000Z') });
    assert.deepEqual(result.links, [
      { id: linkKindId, name: 'Дача' },
      { id: linkLabelId, name: 'Баня' },
      { id: linkSlotId, name: 'Поездки' },
    ]);
    assert.deepEqual(result.linkIds, [linkKindId, linkLabelId, linkSlotId]);
    assert.equal(result.migratedKeys.length, 2);
    const byFrom = new Map(result.migratedKeys.map((item) => [item.fromKeyId, item]));

    const first = byFrom.get('key_1111111111111111');
    assert.equal(first.label, 'Связка: Дача', 'пустой label заменяется на «Связка: <имя>»');
    const second = byFrom.get('key_2222222222222222');
    assert.equal(second.label, 'Личный');
    assert.equal(byFrom.has('key_3333333333333333'), false, 'kind: team важнее label: связка');

    const onDisk = readJson(path.join(home, 'personal-keys.json'));
    assert.equal(Object.keys(onDisk.keys).length, 2);
    assert.equal(onDisk.keys[first.toKeyId].hash.keyHash, hashKind.keyHash);
    assert.equal(onDisk.keys[second.toKeyId].hash.keyHash, hashSlot.keyHash);
    assert.equal(onDisk.keys[second.toKeyId].deviceId, 'dev_abcdef0123456789', 'deviceId личного ключа сохраняется');
    assert.match(onDisk.keys[first.toKeyId].deviceId, /^dev_[0-9a-f]{16}$/);

    assert.equal(fs.readFileSync(teamPath, 'utf8'), teamBefore);
    assert.equal(fs.readFileSync(teamKeysPath, 'utf8'), teamKeysBefore);
  } finally {
    removeDir(home);
  }
});

test('v0.22 migration: отсутствующие и битые файлы не роняют миграцию', () => {
  const dirs = [];
  const newHome = (prefix) => {
    const home = makeTempHome(prefix);
    dirs.push(home);
    return home;
  };
  try {
    // Пустой каталог: ничего не создаётся, возвращаются skipped/пустые списки.
    const emptyHome = newHome('byokdock-v022-mig-empty-');
    assert.deepEqual(migrateLegacyHubKey({ home: emptyHome }), { migrated: false, skippedReason: 'no-config' });
    assert.deepEqual(migrateLegacyLinks({ home: emptyHome }), {
      links: [],
      linkIds: [],
      migratedKeys: [],
      skipped: [],
      skippedReason: 'no-team-file',
    });
    assert.deepEqual(fs.readdirSync(emptyHome), []);

    // config.json без ключа / битый / с неполным или некорректным ключом.
    const configHome = newHome('byokdock-v022-mig-config-');
    const configPath = path.join(configHome, 'config.json');
    writeJson(configPath, { providers: {} });
    assert.deepEqual(migrateLegacyHubKey({ home: configHome }), { migrated: false, skippedReason: 'no-key' });
    fs.writeFileSync(configPath, '{broken', { mode: 0o600 });
    assert.deepEqual(migrateLegacyHubKey({ home: configHome }), { migrated: false, skippedReason: 'config-invalid' });
    writeJson(configPath, {
      keyHash: 'abc',
      keySalt: 'abcdef0123456789',
      keyKdf: { name: 'scrypt', N: 1024, r: 1, p: 1, keyLen: 64 },
    });
    assert.deepEqual(migrateLegacyHubKey({ home: configHome }), { migrated: false, skippedReason: 'invalid-key' });
    const badKdf = createHubKeyRecord(generateHubKey());
    writeJson(configPath, {
      keyHash: badKdf.keyHash,
      keySalt: badKdf.keySalt,
      keyKdf: { ...badKdf.keyKdf, N: 1000 },
    });
    assert.deepEqual(migrateLegacyHubKey({ home: configHome }), { migrated: false, skippedReason: 'invalid-key' });
    assert.equal(fs.existsSync(path.join(configHome, 'personal-keys.json')), false);

    // Битый team.json и битый team-keys.json.
    const brokenHome = newHome('byokdock-v022-mig-broken-');
    new TeamStore({ home: brokenHome }).ensureIdentity();
    fs.writeFileSync(path.join(brokenHome, 'team.json'), '{broken', { mode: 0o600 });
    fs.writeFileSync(path.join(brokenHome, 'team-keys.json'), '{broken', { mode: 0o600 });
    const broken = migrateLegacyLinks({ home: brokenHome });
    assert.deepEqual(broken.links, []);
    assert.deepEqual(broken.migratedKeys, []);
    assert.deepEqual(broken.skipped, []);
    assert.equal(broken.skippedReason, 'team-json-invalid');
    assert.equal(fs.existsSync(path.join(brokenHome, 'personal-keys.json')), false);

    const brokenKeysHome = newHome('byokdock-v022-mig-broken-keys-');
    new TeamStore({ home: brokenKeysHome }).ensureIdentity();
    const linkId = 'team_aaaaaaaaaaaaaaaa';
    writeJson(path.join(brokenKeysHome, 'team.json'), {
      schemaVersion: 2,
      activeId: linkId,
      teams: [],
      link: { id: linkId, label: 'связка', name: 'Дом' },
    });
    const brokenTeamKeysPath = path.join(brokenKeysHome, 'team-keys.json');
    fs.writeFileSync(brokenTeamKeysPath, '{broken', { mode: 0o600 });
    const brokenKeys = migrateLegacyLinks({ home: brokenKeysHome });
    assert.deepEqual(brokenKeys.links, [{ id: linkId, name: 'Дом' }]);
    assert.deepEqual(brokenKeys.migratedKeys, []);
    assert.deepEqual(brokenKeys.skipped, []);
    assert.equal(brokenKeys.skippedReason, 'team-keys-invalid');
    assert.equal(fs.readFileSync(brokenTeamKeysPath, 'utf8'), '{broken');

    // Битый personal-keys.json: кандидаты попадают в skipped, старые файлы не тронуты.
    const corruptHome = newHome('byokdock-v022-mig-corrupt-personal-');
    const localId = new TeamStore({ home: corruptHome }).ensureIdentity().deviceId;
    const teamPath = path.join(corruptHome, 'team.json');
    const teamKeysPath = path.join(corruptHome, 'team-keys.json');
    writeJson(teamPath, {
      schemaVersion: 2,
      activeId: linkId,
      teams: [],
      link: { id: linkId, label: 'связка', name: 'Дом' },
    });
    const validHash = createHubKeyRecord(generateHubKey());
    writeJson(teamKeysPath, {
      schemaVersion: 2,
      keys: {
        key_aaaaaaaaaaaaaaaa: {
          id: 'key_aaaaaaaaaaaaaaaa',
          teamId: linkId,
          type: 'team',
          deviceId: null,
          label: 'Ключ связки',
          createdBy: localId,
          createdAt: '2026-12-20T10:00:00.000Z',
          version: 1,
          revokedAt: null,
          hash: validHash,
        },
        key_bbbbbbbbbbbbbbbb: {
          id: 'key_bbbbbbbbbbbbbbbb',
          teamId: linkId,
          type: 'team',
          deviceId: null,
          label: 'Битый хеш',
          createdBy: localId,
          createdAt: '2026-12-20T10:00:00.000Z',
          version: 1,
          revokedAt: null,
          hash: { ...validHash, keyHash: 'not-a-hash' },
        },
      },
    });
    const personalPath = path.join(corruptHome, 'personal-keys.json');
    fs.writeFileSync(personalPath, '{broken', { mode: 0o600 });
    const corruptBefore = fs.readFileSync(personalPath, 'utf8');
    const teamBefore = fs.readFileSync(teamPath, 'utf8');
    const teamKeysBefore = fs.readFileSync(teamKeysPath, 'utf8');
    const corrupt = migrateLegacyLinks({ home: corruptHome });
    assert.deepEqual(corrupt.links, [{ id: linkId, name: 'Дом' }]);
    assert.deepEqual(corrupt.migratedKeys, []);
    assert.equal(corrupt.skipped.length, 2);
    const corruptSkippedBy = new Map(corrupt.skipped.map((item) => [item.keyId, item]));
    assert.deepEqual(corruptSkippedBy.get('key_aaaaaaaaaaaaaaaa'), {
      keyId: 'key_aaaaaaaaaaaaaaaa',
      reason: 'personal-keys-invalid',
    });
    assert.deepEqual(corruptSkippedBy.get('key_bbbbbbbbbbbbbbbb'), {
      keyId: 'key_bbbbbbbbbbbbbbbb',
      reason: 'invalid',
    });
    assert.equal(fs.readFileSync(personalPath, 'utf8'), corruptBefore, 'битый personal-keys.json не перезаписан');
    assert.equal(fs.readFileSync(teamPath, 'utf8'), teamBefore);
    assert.equal(fs.readFileSync(teamKeysPath, 'utf8'), teamKeysBefore);
  } finally {
    for (const dir of dirs) removeDir(dir);
  }
});
