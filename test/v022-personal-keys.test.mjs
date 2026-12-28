import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHubKeyRecord, generateHubKey, verifyHubKey } from '../src/auth.mjs';
import { TeamStore } from '../src/team.mjs';
import { PersonalKeyStore, PersonalKeyError, readPersonalKeyAuthRecords } from '../src/personal-keys.mjs';
import { makeTempHome, removeDir } from './helpers.mjs';

function makeStore(now = null) {
  const home = makeTempHome('byokdock-v022-');
  const teamStore = new TeamStore({ home });
  const local = teamStore.ensureIdentity();
  const personal = new PersonalKeyStore({ home, teamStore, ...(now ? { now } : {}) });
  return { home, teamStore, local, personal };
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof PersonalKeyError && err.code === code);
}

function fileKeys(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'personal-keys.json'), 'utf8'));
}

test('v0.22 personal-keys: несколько активных ключей одновременно, дубликат отклоняется', () => {
  const { home, local, personal } = makeStore();
  try {
    let tick = Date.parse('2026-12-28T12:00:00.000Z');
    personal.now = () => {
      tick += 1000;
      return tick;
    };

    const first = personal.createKey({ label: 'Первый', actorId: local.deviceId });
    const second = personal.createKey({ label: 'Второй', actorId: local.deviceId });
    const third = personal.createKey({ label: 'Третий', actorId: local.deviceId });

    const created = [first, second, third];
    assert.equal(new Set(created.map((item) => item.record.id)).size, 3);
    assert.equal(new Set(created.map((item) => item.secretKey)).size, 3);
    for (const item of created) {
      assert.equal(item.record.type, 'personal-outside');
      assert.equal(item.record.revoked, false);
      assert.equal(item.record.deviceId, local.deviceId);
      assert.match(item.secretKey, /^byokdock_/);
      assert.equal(JSON.stringify(item.record).includes(item.secretKey), false, 'сырой ключ не в публичной записи');
      assert.equal('hash' in item.record, false);
      const raw = personal.get(item.record.id);
      assert.equal(raw.revokedAt, null);
      assert.equal(raw.revokedReason, null);
      assert.equal(raw.replacedBy, null);
      assert.equal(raw.version, 1);
    }

    assert.equal(personal.activeRecords().length, 3, 'ни один ключ не отозван');
    assert.equal(personal.listActive().length, 3);
    assert.equal(personal.publicRecords().length, 3);
    assert.equal(personal.activeKey().id, third.record.id, 'activeKey возвращает самый свежий активный');

    const auth = readPersonalKeyAuthRecords(home);
    assert.equal(auth.length, 3);
    const byId = new Map(auth.map((record) => [record.keyId, record]));
    for (const item of created) {
      const record = byId.get(item.record.id);
      assert.ok(record, `ключ ${item.record.id} должен проверяться`);
      assert.equal(record.type, 'personal-outside');
      assert.equal(record.teamId, null);
      assert.equal(record.deviceId, local.deviceId);
      assert.equal(verifyHubKey(item.secretKey, record), true);
      assert.equal(verifyHubKey(generateHubKey(), record), false);
    }

    const rawFile = fs.readFileSync(path.join(home, 'personal-keys.json'), 'utf8');
    for (const item of created) {
      assert.equal(rawFile.includes(item.secretKey), false, 'открытые ключи не пишутся на диск');
    }

    expectCode(() => personal.createKey({ label: 'Дубликат', value: first.secretKey, actorId: local.deviceId }), 'KEY_DUPLICATE');
    const onDisk = fileKeys(home);
    assert.equal(Object.keys(onDisk.keys).length, 3, 'дубликат не создал запись');
    assert.equal(onDisk.schemaVersion, 1);

    const reloaded = new PersonalKeyStore({ home, teamStore: new TeamStore({ home }) });
    assert.equal(reloaded.activeRecords().length, 3);
    assert.equal(reloaded.activeKey().id, third.record.id);
  } finally {
    removeDir(home);
  }
});

test('v0.22 revokeKey: отзывает только выбранный, повтор — ошибка, чужой ключ не трогает', () => {
  const { home, local, personal } = makeStore();
  try {
    const first = personal.createKey({ label: 'Первый', actorId: local.deviceId });
    const second = personal.createKey({ label: 'Второй', actorId: local.deviceId });
    const third = personal.createKey({ label: 'Третий', actorId: local.deviceId });

    const revoked = personal.revokeKey({ keyId: second.record.id });
    assert.equal(revoked.id, second.record.id);
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.revokedReason, 'revoked');
    assert.equal(typeof revoked.revokedAt, 'string');
    assert.equal(Number.isNaN(Date.parse(revoked.revokedAt)), false);
    assert.equal(revoked.version, 2);
    assert.equal('hash' in revoked, false);
    assert.equal(JSON.stringify(revoked).includes(second.secretKey), false);

    assert.equal(personal.activeRecords().length, 2);
    assert.deepEqual(new Set(personal.activeRecords().map((record) => record.id)), new Set([first.record.id, third.record.id]));
    assert.equal(personal.get(first.record.id).revokedAt, null);
    assert.equal(personal.get(third.record.id).revokedAt, null);
    assert.equal(personal.get(second.record.id).revokedAt, revoked.revokedAt);
    assert.equal(personal.get(second.record.id).version, 2);

    const auth = readPersonalKeyAuthRecords(home);
    assert.equal(auth.length, 2);
    assert.equal(auth.some((record) => record.keyId === second.record.id), false);
    assert.equal(verifyHubKey(second.secretKey, auth.find((record) => record.keyId === first.record.id)), false);
    assert.equal(verifyHubKey(first.secretKey, auth.find((record) => record.keyId === first.record.id)), true);
    assert.equal(verifyHubKey(third.secretKey, auth.find((record) => record.keyId === third.record.id)), true);

    expectCode(() => personal.revokeKey({ keyId: second.record.id }), 'KEY_ALREADY_REVOKED');
    expectCode(() => personal.revokeKey({ keyId: 'key_0000000000000000' }), 'KEY_NOT_FOUND');
    expectCode(() => personal.revokeKey({ keyId: first.record.id, actorId: 'dev_0000000000000000' }), 'KEY_FORBIDDEN');
    assert.equal(personal.get(first.record.id).revokedAt, null, 'чужой actorId не отозвал ключ');
    expectCode(() => personal.revokeKey({ keyId: third.record.id, reason: 'x'.repeat(49) }), 'KEY_BAD_REASON');

    // Ключ другого устройства в локальном файле отзывать нельзя.
    const foreign = personal.importLegacyHubKey({
      hubRecord: createHubKeyRecord(generateHubKey()),
      label: 'Чужой',
      deviceId: 'dev_abcdef0123456789',
    });
    assert.equal(foreign.deviceId, 'dev_abcdef0123456789');
    expectCode(() => personal.revokeKey({ keyId: foreign.id }), 'KEY_FORBIDDEN');
    assert.equal(personal.get(foreign.id).revokedAt, null);

    const customReason = personal.revokeKey({ keyId: third.record.id, reason: 'owner' });
    assert.equal(customReason.revokedReason, 'owner');
    assert.equal(customReason.version, 2);
  } finally {
    removeDir(home);
  }
});

test('v0.22 importLegacyHubKey: переносит хеш без секрета, идемпотентен и проверяется', () => {
  const fixedNow = Date.parse('2026-12-28T15:00:00.000Z');
  const { home, local, personal } = makeStore(() => fixedNow);
  try {
    const secret = generateHubKey();
    const hubHash = createHubKeyRecord(secret);

    const imported = personal.importLegacyHubKey({ hubRecord: hubHash });
    assert.match(imported.id, /^key_[0-9a-f]{16}$/);
    assert.equal(imported.type, 'personal-outside');
    assert.equal(imported.label, 'Основной');
    assert.equal(imported.deviceId, local.deviceId);
    assert.equal(imported.createdBy, local.deviceId);
    assert.equal(imported.createdAt, new Date(fixedNow).toISOString());
    assert.equal(imported.version, 1);
    assert.equal(imported.revoked, false);
    assert.equal(imported.revokedAt, null);
    assert.equal('hash' in imported, false);
    assert.equal('keyHash' in imported, false);
    assert.equal('keySalt' in imported, false);
    assert.equal('secretKey' in imported, false);

    const rawFile = fs.readFileSync(path.join(home, 'personal-keys.json'), 'utf8');
    assert.equal(rawFile.includes(secret), false, 'открытый ключ хаба не сохраняется');
    assert.equal((fs.statSync(path.join(home, 'personal-keys.json')).mode & 0o777), 0o600);
    const onDisk = fileKeys(home);
    assert.equal(onDisk.schemaVersion, 1);
    const stored = onDisk.keys[imported.id];
    assert.equal(stored.type, 'personal-outside');
    assert.equal(stored.label, 'Основной');
    assert.equal(stored.hash.keyHash, hubHash.keyHash);
    assert.equal(stored.hash.keySalt, hubHash.keySalt);
    assert.deepEqual(stored.hash.keyKdf, hubHash.keyKdf);
    assert.equal(JSON.stringify(imported).includes(hubHash.keyHash), false, 'хеш не в публичной записи');

    const auth = readPersonalKeyAuthRecords(home);
    assert.equal(auth.length, 1);
    assert.equal(auth[0].keyId, imported.id);
    assert.equal(auth[0].keyHash, hubHash.keyHash);
    assert.equal(auth[0].keySalt, hubHash.keySalt);
    assert.deepEqual(auth[0].keyKdf, hubHash.keyKdf);
    assert.equal(verifyHubKey(secret, auth[0]), true, 'старый ключ хаба продолжает работать');
    assert.equal(verifyHubKey(generateHubKey(), auth[0]), false);

    // Повторный импорт (в т.ч. с другим label/id) возвращает существующую запись.
    const again = personal.importLegacyHubKey({
      hubRecord: { keyHash: hubHash.keyHash, keySalt: hubHash.keySalt, keyKdf: { ...hubHash.keyKdf } },
      label: 'Другой',
      keyId: 'key_1111111111111111',
    });
    assert.equal(again.id, imported.id);
    assert.equal(again.label, 'Основной');
    assert.equal(Object.keys(fileKeys(home).keys).length, 1, 'дубликат не создан');

    // Явные keyId/createdAt/label/deviceId и вложенный hash-объект.
    const secondHash = createHubKeyRecord(generateHubKey());
    const second = personal.importLegacyHubKey({
      hubRecord: { hash: secondHash },
      label: 'Старый',
      keyId: 'key_0123456789abcdef',
      deviceId: local.deviceId,
      createdAt: '2026-12-27T10:00:00.000Z',
    });
    assert.equal(second.id, 'key_0123456789abcdef');
    assert.equal(second.label, 'Старый');
    assert.equal(second.createdAt, '2026-12-27T10:00:00.000Z');
    assert.equal(Object.keys(fileKeys(home).keys).length, 2);

    // Идемпотентность по keyHash сохраняется и для отозванной записи.
    personal.revokeKey({ keyId: second.id });
    const revokedAgain = personal.importLegacyHubKey({ hubRecord: secondHash });
    assert.equal(revokedAgain.id, second.id);
    assert.equal(revokedAgain.revoked, true);
    assert.equal(Object.keys(fileKeys(home).keys).length, 2);

    for (const bad of [null, {}, { keyHash: 'abc' }, { ...hubHash, keyKdf: { ...hubHash.keyKdf, N: 1000 } }]) {
      expectCode(() => personal.importLegacyHubKey({ hubRecord: bad }), 'KEY_BAD_HUB_RECORD');
    }
    expectCode(() => personal.importLegacyHubKey({ hubRecord: { ...hubHash, secretKey: secret } }), 'KEY_SECRET_NOT_ALLOWED');
    expectCode(() => personal.importLegacyHubKey({ hubRecord: { ...hubHash, rawSecret: secret } }), 'KEY_SECRET_NOT_ALLOWED');
    expectCode(() => personal.importLegacyHubKey({ hubRecord: secret }), 'KEY_BAD_HUB_RECORD');
    expectCode(() => personal.importLegacyHubKey({
      hubRecord: createHubKeyRecord(generateHubKey()),
      keyId: 'key_0123456789abcdef',
    }), 'KEY_ID_CONFLICT');
    assert.equal(Object.keys(fileKeys(home).keys).length, 2);
  } finally {
    removeDir(home);
  }
});

test('v0.22 personal-keys: старый файл schemaVersion 1 читается и дополняется без потери записей', () => {
  const { home, local, personal } = makeStore();
  try {
    const oldHash = createHubKeyRecord(generateHubKey());
    const activeHash = createHubKeyRecord(generateHubKey());
    const createdAt = '2026-12-20T10:00:00.000Z';
    const legacy = {
      key_0123456789abcdef: {
        id: 'key_0123456789abcdef',
        type: 'personal-outside',
        label: 'Старый заменённый',
        deviceId: local.deviceId,
        createdBy: local.deviceId,
        createdAt,
        version: 2,
        revokedAt: '2026-12-21T10:00:00.000Z',
        revokedReason: 'replaced',
        replacedBy: 'key_fedcba9876543210',
        hash: oldHash,
      },
      key_fedcba9876543210: {
        id: 'key_fedcba9876543210',
        type: 'personal-outside',
        label: 'Старый активный',
        deviceId: local.deviceId,
        createdBy: local.deviceId,
        createdAt,
        version: 1,
        revokedAt: null,
        revokedReason: null,
        replacedBy: null,
        hash: activeHash,
      },
    };
    fs.writeFileSync(
      path.join(home, 'personal-keys.json'),
      `${JSON.stringify({ schemaVersion: 1, keys: legacy }, null, 2)}\n`,
      { mode: 0o600 },
    );

    const store = new PersonalKeyStore({ home, teamStore: new TeamStore({ home }) });
    assert.equal(store.activeRecords().length, 1);
    assert.equal(store.activeKey().id, 'key_fedcba9876543210');
    assert.equal(store.get('key_0123456789abcdef').revokedReason, 'replaced');
    assert.equal(store.get('key_0123456789abcdef').replacedBy, 'key_fedcba9876543210');
    const auth = readPersonalKeyAuthRecords(home);
    assert.equal(auth.length, 1);
    assert.equal(auth[0].keyId, 'key_fedcba9876543210');

    const added = store.createKey({ label: 'Новый', actorId: local.deviceId });
    assert.equal(store.activeRecords().length, 2, 'старый активный ключ не отозван');
    const onDisk = fileKeys(home);
    assert.equal(onDisk.schemaVersion, 1);
    assert.equal(Object.keys(onDisk.keys).length, 3);
    assert.ok(onDisk.keys['key_0123456789abcdef']);
    assert.ok(onDisk.keys['key_fedcba9876543210']);
    assert.ok(onDisk.keys[added.record.id]);
  } finally {
    removeDir(home);
  }
});
