import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PERSONAL_SYNC_SCHEMA,
  INTEGRATION_CATALOG_VERSION,
  INTEGRATION_TEMPLATES,
  CloudPersonalError,
  buildPersonalSnapshot,
  mergePersonalSnapshots,
  applyPersonalSnapshot,
  personalSnapshotRevision,
} from '../src/cloud-personal.mjs';
import { readPersonalKeyAuthRecords } from '../src/personal-keys.mjs';
import { makeTempHome, removeDir } from './helpers.mjs';

const FIXED_NOW = '2026-12-28T12:00:00.000Z';
const NOW_MS = Date.parse(FIXED_NOW);
const DEVICE_A = 'dev_aaaaaaaaaaaaaaaa';
const DEVICE_B = 'dev_bbbbbbbbbbbbbbbb';
const KEY_LOCAL = 'key_aaaaaaaaaaaaaaaa';
const KEY_REMOTE = 'key_bbbbbbbbbbbbbbbb';
const KEY_TEAM = 'key_cccccccccccccccc';
const TEAM_ID = 'team_aaaaaaaaaaaaaaaa';

function hashRecord(keyHash, keySalt) {
  return {
    keyHash,
    keySalt,
    keyKdf: { name: 'scrypt', N: 16384, r: 8, p: 1, keyLen: 64 },
  };
}

function personalKey({ id, label = 'Личный ключ', deviceId = DEVICE_A, createdBy = deviceId, version = 1, revokedAt = null, revokedReason = null, replacedBy = null, keyHash = 'a'.repeat(64), keySalt = 'b'.repeat(32) }) {
  return {
    id,
    type: 'personal-outside',
    label,
    deviceId,
    createdBy,
    createdAt: '2026-12-28T08:00:00.000Z',
    version,
    revokedAt,
    revokedReason,
    replacedBy,
    hash: hashRecord(keyHash, keySalt),
  };
}

function limitRecord({ keyId = 'hub', period = 'month', tokenLimit = 100000, behavior = 'hard', enabled = true, updatedAt = FIXED_NOW, updatedBy = null }) {
  return { keyId, period, tokenLimit, behavior, enabled, updatedAt, updatedBy };
}

function writeJson(file, value, { mtimeMs = null, mode = 0o600, raw = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, raw !== null ? raw : `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.chmodSync(file, mode);
  if (mtimeMs !== null) {
    const date = new Date(mtimeMs);
    fs.utimesSync(file, date, date);
  }
}

function baseConfig({ providers = {}, modelDisplayMode = 'plain' } = {}) {
  return {
    version: '0.23.0',
    createdAt: '2026-12-28T07:00:00.000Z',
    // Секреты хаба: не должны попадать в снимок.
    keyHash: '9'.repeat(64),
    keySalt: '8'.repeat(32),
    keyKdf: { name: 'scrypt', N: 16384, r: 8, p: 1, keyLen: 64 },
    modelDisplayMode,
    providers,
  };
}

function providerRecord(alias, baseUrl, models, extra = {}) {
  return {
    alias,
    baseUrl,
    models,
    createdAt: '2026-12-28T09:00:00.000Z',
    ...extra,
  };
}

test('cloud-personal v0.20: buildPersonalSnapshot — безопасный снимок без секретов, с шаблонами и revision', () => {
  const home = makeTempHome('byokdock-personal-build-');
  const emptyHome = makeTempHome('byokdock-personal-empty-');
  try {
    const vaultBytes = Buffer.from('ENCRYPTED-VAULT-CONTENT-DO-NOT-TOUCH');
    fs.writeFileSync(path.join(home, 'vault.enc'), vaultBytes, { mode: 0o600 });
    writeJson(path.join(home, 'config.json'), baseConfig({
      modelDisplayMode: 'prefix',
      providers: {
        openai: providerRecord('openai', 'https://api.openai.com/v1', ['gpt-4o', 'gpt-4o-mini'], {
          apiKey: 'sk-PROVIDER-SECRET-123',
          headers: { Authorization: 'Bearer sk-PROVIDER-SECRET-123' },
        }),
        gemini: providerRecord('gemini', 'https://generativelanguage.googleapis.com/v1beta/openai/', null, {
          apiKey: 'AIza-SECRET-456',
        }),
      },
    }), { mtimeMs: NOW_MS });

    const pk = personalKey({
      id: KEY_LOCAL,
      label: 'Мой личный',
      deviceId: DEVICE_A,
      keyHash: 'a'.repeat(64),
      keySalt: 'b'.repeat(32),
    });
    pk.rawSecret = 'byokdock_RAW_SECRET_SHOULD_NOT_SYNC';
    writeJson(path.join(home, 'personal-keys.json'), { schemaVersion: 1, keys: { [KEY_LOCAL]: pk } });

    writeJson(path.join(home, 'team-keys.json'), {
      schemaVersion: 2,
      keys: {
        [KEY_TEAM]: { id: KEY_TEAM, type: 'team', teamId: TEAM_ID, label: 'Командный', deviceId: DEVICE_A, createdBy: DEVICE_A, createdAt: FIXED_NOW, revokedAt: null, hash: hashRecord('c'.repeat(64), 'd'.repeat(32)) },
      },
    });

    const subjectLimit = {
      keyId: KEY_TEAM, teamId: TEAM_ID, subjectKind: 'group', subjectId: 'main',
      period: 'month', tokenLimit: 500, behavior: 'hard', enabled: true,
      updatedAt: '2026-12-27T00:00:00.000Z', updatedBy: null,
    };
    writeJson(path.join(home, 'usage-limits.json'), {
      schemaVersion: 2,
      limits: {
        hub: limitRecord({ keyId: 'hub', period: 'month', tokenLimit: 100000, updatedAt: FIXED_NOW }),
        [KEY_TEAM]: limitRecord({ keyId: KEY_TEAM, period: 'day', tokenLimit: 7777, updatedAt: FIXED_NOW }),
      },
      subjectLimits: { [`${KEY_TEAM}|group|main`]: subjectLimit },
    });

    const snap = buildPersonalSnapshot({ home, now: () => NOW_MS, deviceId: DEVICE_A });
    assert.equal(snap.schemaVersion, PERSONAL_SYNC_SCHEMA);
    assert.equal(snap.updatedAt, FIXED_NOW);
    assert.equal(snap.sourceDeviceId, DEVICE_A);
    assert.match(snap.revision, /^[0-9a-f]{64}$/);
    assert.equal(personalSnapshotRevision(snap), snap.revision);

    assert.deepEqual(Object.keys(snap.providers), ['gemini', 'openai']);
    assert.deepEqual(snap.providers.openai, {
      alias: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-4o', 'gpt-4o-mini'],
      createdAt: '2026-12-28T09:00:00.000Z',
    });
    assert.equal(snap.providers.gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
    assert.equal(snap.providers.gemini.models, null);

    assert.ok(snap.personalKeys[KEY_LOCAL]);
    assert.equal(snap.personalKeys[KEY_LOCAL].label, 'Мой личный');
    assert.equal(snap.personalKeys[KEY_LOCAL].revoked, false);
    assert.equal(snap.personalKeys[KEY_LOCAL].hash.keyHash, 'a'.repeat(64));
    assert.equal(snap.personalKeys[KEY_LOCAL].hash.keySalt, 'b'.repeat(32));
    assert.equal(Object.hasOwn(snap.personalKeys[KEY_LOCAL], 'rawSecret'), false);

    assert.ok(snap.limits.hub);
    assert.equal(snap.limits.hub.tokenLimit, 100000);
    assert.equal(snap.limits[KEY_TEAM], undefined, 'лимит командного ключа не синхронизируется');

    assert.equal(snap.integrations.catalogVersion, INTEGRATION_CATALOG_VERSION);
    assert.equal(snap.integrations.templates.length, 18);
    assert.equal(INTEGRATION_TEMPLATES.length, 18);
    const ids = new Set(snap.integrations.templates.map((item) => item.id));
    for (const expected of ['hermes', 'opencode', 'aider', 'goose', 'crush', 'qwen', 'continue', 'cline', 'roo', 'kilo', 'librechat', 'openhands', 'openwebui', 'lobechat', 'msty', 'jan', 'chatbox', 'cherry']) {
      assert.ok(ids.has(expected), `нет шаблона ${expected}`);
    }
    const cherry = snap.integrations.templates.find((item) => item.id === 'cherry');
    assert.equal(cherry.endpointMode, 'root');
    assert.equal(cherry.kind, 'copy');
    const hermes = snap.integrations.templates.find((item) => item.id === 'hermes');
    assert.equal(hermes.delegated, true);
    assert.deepEqual(hermes.configPaths, ['~/.hermes/config.yaml']);

    assert.equal(snap.settings.modelDisplayMode, 'prefix');
    assert.equal(Date.parse(snap.settings.updatedAt), NOW_MS);

    const raw = JSON.stringify(snap);
    assert.ok(!raw.includes('sk-PROVIDER-SECRET-123'), 'ключ провайдера не должен попасть в снимок');
    assert.ok(!raw.includes('AIza-SECRET-456'), 'второй ключ провайдера не должен попасть в снимок');
    assert.ok(!raw.includes('byokdock_RAW_SECRET_SHOULD_NOT_SYNC'), 'сырой BYOK-ключ не должен попасть в снимок');
    assert.ok(!raw.includes('9'.repeat(64)), 'keyHash хаба не должен попасть в снимок');
    assert.ok(!raw.includes('8'.repeat(32)), 'keySalt хаба не должен попасть в снимок');
    assert.ok(!raw.includes('subjectLimits'), 'командные subjectLimits не должны попасть в снимок');
    assert.ok(!raw.includes('rawSecret'));

    // Revision зависит только от содержимого, не от updatedAt.
    const snapSame = buildPersonalSnapshot({ home, now: () => NOW_MS, deviceId: DEVICE_A });
    assert.equal(snapSame.revision, snap.revision);
    const snapLater = buildPersonalSnapshot({ home, now: () => NOW_MS + 60000, deviceId: DEVICE_A });
    assert.equal(snapLater.revision, snap.revision);
    assert.notEqual(snapLater.updatedAt, snap.updatedAt);

    // Пустой каталог: снимок валиден, только безопасные шаблоны.
    const empty = buildPersonalSnapshot({ home: emptyHome, now: () => NOW_MS });
    assert.deepEqual(empty.providers, {});
    assert.deepEqual(empty.personalKeys, {});
    assert.deepEqual(empty.limits, {});
    assert.equal(empty.settings.modelDisplayMode, null);
    assert.equal(empty.integrations.templates.length, 18);
    assert.equal(empty.revision, personalSnapshotRevision(empty));

    assert.deepEqual(fs.readFileSync(path.join(home, 'vault.enc')), vaultBytes, 'vault.enc не изменён');
    assert.throws(() => buildPersonalSnapshot({ now: () => NOW_MS }), (err) => err instanceof CloudPersonalError && err.code === 'PERSONAL_NO_HOME');
  } finally {
    removeDir(home);
    removeDir(emptyHome);
  }
});

function writeDeviceHome(home, {
  deviceId,
  providers = {},
  modelDisplayMode = 'plain',
  configMtimeMs = NOW_MS - 10000,
  personalKeys = {},
  limits = {},
  subjectLimits = {},
  teamKeys = null,
} = {}) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  writeJson(path.join(home, 'config.json'), baseConfig({ providers, modelDisplayMode }), { mtimeMs: configMtimeMs });
  fs.writeFileSync(path.join(home, 'vault.enc'), Buffer.from(`VAULT-${deviceId}`), { mode: 0o600 });
  writeJson(path.join(home, 'personal-keys.json'), { schemaVersion: 1, keys: personalKeys });
  writeJson(path.join(home, 'team-keys.json'), teamKeys || { schemaVersion: 2, keys: {} });
  writeJson(path.join(home, 'usage-limits.json'), { schemaVersion: 2, limits, subjectLimits });
}

test('cloud-personal v0.20: mergePersonalSnapshots — объединение по элементам, отзыв ключа важнее, идемпотентность', () => {
  const homeA = makeTempHome('byokdock-personal-merge-a-');
  const homeB = makeTempHome('byokdock-personal-merge-b-');
  try {
    const keyA1 = personalKey({ id: KEY_REMOTE, deviceId: DEVICE_A, version: 1, keyHash: 'a'.repeat(64), keySalt: 'b'.repeat(32) });
    const keyA1Revoked = personalKey({
      id: KEY_REMOTE, deviceId: DEVICE_A, version: 2,
      revokedAt: '2026-12-28T10:00:00.000Z', revokedReason: 'replaced', replacedBy: KEY_LOCAL,
      keyHash: 'a'.repeat(64), keySalt: 'b'.repeat(32),
    });
    const keyB = personalKey({ id: KEY_LOCAL, deviceId: DEVICE_B, version: 1, keyHash: 'c'.repeat(64), keySalt: 'd'.repeat(32) });

    writeDeviceHome(homeA, {
      deviceId: DEVICE_A,
      providers: { openai: providerRecord('openai', 'https://api.openai.com/v1', ['gpt-4o']) },
      modelDisplayMode: 'plain',
      configMtimeMs: NOW_MS - 20000,
      personalKeys: { [KEY_REMOTE]: keyA1 },
      limits: { hub: limitRecord({ keyId: 'hub', period: 'day', tokenLimit: 1000, updatedAt: '2026-12-28T08:00:00.000Z' }) },
    });
    writeDeviceHome(homeB, {
      deviceId: DEVICE_B,
      providers: { gemini: providerRecord('gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', ['gemini-test']) },
      modelDisplayMode: 'prefix',
      configMtimeMs: NOW_MS,
      personalKeys: { [KEY_REMOTE]: keyA1Revoked, [KEY_LOCAL]: keyB },
      limits: { hub: limitRecord({ keyId: 'hub', period: 'month', tokenLimit: 2000, updatedAt: '2026-12-28T11:00:00.000Z' }) },
    });

    const snapA = buildPersonalSnapshot({ home: homeA, now: () => NOW_MS, deviceId: DEVICE_A });
    const snapB = buildPersonalSnapshot({ home: homeB, now: () => NOW_MS, deviceId: DEVICE_B });

    const merged = mergePersonalSnapshots(snapA, snapB, { now: () => NOW_MS + 1000, deviceId: DEVICE_B });
    assert.equal(merged.snapshot.schemaVersion, PERSONAL_SYNC_SCHEMA);
    assert.equal(merged.snapshot.revision, merged.revision);
    assert.equal(merged.revision, personalSnapshotRevision(merged.snapshot));
    assert.equal(merged.changed, true, 'объединённый снимок отличается от remote A');
    assert.equal(merged.changedLocal, true, 'объединённый снимок отличается от local B');
    assert.equal(merged.localHasData, true);
    assert.equal(merged.remoteHasData, true);
    assert.equal(merged.snapshot.updatedAt, new Date(NOW_MS + 1000).toISOString());
    assert.equal(merged.snapshot.sourceDeviceId, DEVICE_B);

    assert.deepEqual(Object.keys(merged.snapshot.providers), ['gemini', 'openai']);
    assert.equal(merged.snapshot.providers.openai.baseUrl, 'https://api.openai.com/v1');
    assert.equal(merged.snapshot.providers.gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');

    assert.deepEqual(Object.keys(merged.snapshot.personalKeys), [KEY_LOCAL, KEY_REMOTE]);
    assert.equal(merged.snapshot.personalKeys[KEY_REMOTE].version, 2);
    assert.equal(merged.snapshot.personalKeys[KEY_REMOTE].revoked, true, 'отзыв ключа не должен теряться');
    assert.equal(merged.snapshot.personalKeys[KEY_REMOTE].revokedAt, '2026-12-28T10:00:00.000Z');
    assert.equal(merged.snapshot.personalKeys[KEY_LOCAL].label, 'Личный ключ');

    assert.equal(merged.snapshot.limits.hub.tokenLimit, 2000);
    assert.equal(merged.snapshot.limits.hub.period, 'month');
    assert.equal(merged.snapshot.settings.modelDisplayMode, 'prefix');

    // Слияние коммутативно по содержимому.
    const reverse = mergePersonalSnapshots(snapB, snapA, { now: () => NOW_MS + 1000, deviceId: DEVICE_B });
    assert.equal(reverse.revision, merged.revision);
    assert.deepEqual(reverse.snapshot.providers, merged.snapshot.providers);
    assert.deepEqual(reverse.snapshot.personalKeys, merged.snapshot.personalKeys);
    assert.deepEqual(reverse.snapshot.limits, merged.snapshot.limits);
    assert.equal(reverse.snapshot.settings.modelDisplayMode, 'prefix');

    // Повторное слияние уже объединённого снимка ничего не меняет.
    const again = mergePersonalSnapshots(merged.snapshot, merged.snapshot, { now: () => NOW_MS + 5000, deviceId: DEVICE_B });
    assert.equal(again.changed, false);
    assert.equal(again.changedLocal, false);
    assert.equal(again.revision, merged.revision);
    assert.equal(again.snapshot.updatedAt, merged.snapshot.updatedAt);

    // Пустой/испорченный remote не ломает локальный снимок.
    const withBrokenRemote = mergePersonalSnapshots({ schemaVersion: 999, providers: 'bad' }, snapA, { now: () => NOW_MS + 2000, deviceId: DEVICE_A });
    assert.equal(withBrokenRemote.changed, true);
    assert.equal(withBrokenRemote.changedLocal, false);
    assert.equal(withBrokenRemote.revision, snapA.revision);
    assert.deepEqual(withBrokenRemote.snapshot.providers, snapA.providers);

    const allEmpty = mergePersonalSnapshots(null, null, { now: () => NOW_MS });
    assert.equal(allEmpty.changed, false);
    assert.equal(allEmpty.changedLocal, false);
    assert.equal(allEmpty.localHasData, false);
    assert.equal(allEmpty.remoteHasData, false);

    // Прототип-загрязнение и мусорные поля отбрасываются.
    const hostile = {
      schemaVersion: 1,
      updatedAt: FIXED_NOW,
      providers: {
        ['__proto__']: { alias: '__proto__', baseUrl: 'https://evil.example/v1', models: ['x'] },
        bad: { alias: 'bad', baseUrl: 'https://user:pass@evil.example/v1', models: ['x'] },
      },
      personalKeys: { [KEY_LOCAL]: { ...keyB, secret: 'raw-secret' } },
      limits: { hub: limitRecord({ keyId: 'hub', tokenLimit: 999 }) },
      settings: { modelDisplayMode: 'prefix', updatedAt: FIXED_NOW },
    };
    const sanitized = mergePersonalSnapshots(hostile, null, { now: () => NOW_MS });
    assert.deepEqual(sanitized.snapshot.providers, {});
    assert.equal({}.polluted, undefined);
    assert.equal(Object.hasOwn(sanitized.snapshot.personalKeys[KEY_LOCAL], 'secret'), false);
  } finally {
    removeDir(homeA);
    removeDir(homeB);
  }
});

test('cloud-personal v0.20: applyPersonalSnapshot — сохраняет vault, провайдеров, личные ключи и командные лимиты; идемпотентен', () => {
  const homeA = makeTempHome('byokdock-personal-apply-a-');
  const homeB = makeTempHome('byokdock-personal-apply-b-');
  try {
    writeDeviceHome(homeA, {
      deviceId: DEVICE_A,
      providers: { openai: providerRecord('openai', 'https://api.openai.com/v1', ['gpt-4o']) },
      modelDisplayMode: 'prefix',
      configMtimeMs: NOW_MS,
      personalKeys: {
        [KEY_REMOTE]: personalKey({ id: KEY_REMOTE, label: 'Ключ с ноутбука', deviceId: DEVICE_A, keyHash: 'a'.repeat(64), keySalt: 'b'.repeat(32) }),
      },
      limits: {
        hub: limitRecord({ keyId: 'hub', period: 'month', tokenLimit: 300000, updatedAt: '2026-12-28T11:30:00.000Z' }),
      },
    });
    const snapA = buildPersonalSnapshot({ home: homeA, now: () => NOW_MS, deviceId: DEVICE_A });

    const localKey = personalKey({ id: KEY_LOCAL, label: 'Ключ этого устройства', deviceId: DEVICE_B, keyHash: 'c'.repeat(64), keySalt: 'd'.repeat(32) });
    const teamLimit = limitRecord({ keyId: KEY_TEAM, period: 'day', tokenLimit: 999, updatedAt: '2026-12-27T00:00:00.000Z' });
    const subjectLimits = {
      [`${KEY_TEAM}|group|main`]: {
        keyId: KEY_TEAM, teamId: TEAM_ID, subjectKind: 'group', subjectId: 'main',
        period: 'month', tokenLimit: 500, behavior: 'hard', enabled: true,
        updatedAt: '2026-12-27T00:00:00.000Z', updatedBy: null,
      },
    };
    const homeBConfig = baseConfig({
      modelDisplayMode: 'plain',
      providers: {
        localonly: providerRecord('localonly', 'https://local.example/v1', ['local-model'], {
          apiKey: 'sk-LOCAL-PRESERVE',
        }),
      },
    });
    writeJson(path.join(homeB, 'config.json'), homeBConfig, { mtimeMs: NOW_MS - 5000 });
    const vaultBytesB = Buffer.from('VAULT-B-DO-NOT-TOUCH');
    fs.writeFileSync(path.join(homeB, 'vault.enc'), vaultBytesB, { mode: 0o600 });
    writeJson(path.join(homeB, 'personal-keys.json'), { schemaVersion: 1, keys: { [KEY_LOCAL]: localKey } });
    writeJson(path.join(homeB, 'team-keys.json'), {
      schemaVersion: 2,
      keys: {
        [KEY_TEAM]: { id: KEY_TEAM, type: 'team', teamId: TEAM_ID, label: 'Командный', deviceId: DEVICE_B, createdBy: DEVICE_B, createdAt: FIXED_NOW, revokedAt: null, hash: hashRecord('e'.repeat(64), 'f'.repeat(32)) },
      },
    });
    writeJson(path.join(homeB, 'usage-limits.json'), {
      schemaVersion: 2,
      limits: {
        hub: limitRecord({ keyId: 'hub', period: 'day', tokenLimit: 50000, updatedAt: '2026-12-28T08:00:00.000Z' }),
        [KEY_TEAM]: teamLimit,
      },
      subjectLimits,
    });
    const vaultHashBefore = crypto.createHash('sha256').update(fs.readFileSync(path.join(homeB, 'vault.enc'))).digest('hex');

    const first = applyPersonalSnapshot(snapA, { home: homeB, now: () => NOW_MS + 1000 });
    assert.equal(first.ok, true);
    assert.equal(first.changed, true);
    assert.equal(first.revision, snapA.revision);
    assert.deepEqual(first.applied.providers.added, ['openai']);
    assert.deepEqual(first.applied.personalKeys.added, [KEY_REMOTE]);
    assert.deepEqual(first.applied.limits.updated, ['hub']);
    assert.equal(first.applied.settings.changed, true);
    assert.equal(first.applied.settings.value, 'prefix');
    assert.equal(first.applied.integrations, false);
    assert.deepEqual(first.written, { config: true, personalKeys: true, limits: true });

    const cfgAfter = JSON.parse(fs.readFileSync(path.join(homeB, 'config.json'), 'utf8'));
    assert.equal(cfgAfter.keyHash, '9'.repeat(64), 'keyHash хаба сохранён');
    assert.equal(cfgAfter.keySalt, '8'.repeat(32), 'keySalt хаба сохранён');
    assert.equal(cfgAfter.modelDisplayMode, 'prefix');
    assert.equal(cfgAfter.providers.localonly.baseUrl, 'https://local.example/v1');
    assert.equal(cfgAfter.providers.localonly.apiKey, 'sk-LOCAL-PRESERVE', 'локальный провайдер не перезаписан');
    assert.deepEqual(cfgAfter.providers.openai, {
      alias: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-4o'],
      createdAt: '2026-12-28T09:00:00.000Z',
    });
    assert.equal(Object.hasOwn(cfgAfter.providers.openai, 'apiKey'), false);
    assert.equal((fs.statSync(path.join(homeB, 'config.json')).mode & 0o777), 0o600);

    const vaultAfter = fs.readFileSync(path.join(homeB, 'vault.enc'));
    assert.equal(crypto.createHash('sha256').update(vaultAfter).digest('hex'), vaultHashBefore, 'vault.enc не изменён');
    assert.deepEqual(vaultAfter, vaultBytesB);

    const pkAfter = JSON.parse(fs.readFileSync(path.join(homeB, 'personal-keys.json'), 'utf8'));
    assert.deepEqual(Object.keys(pkAfter.keys), [KEY_LOCAL, KEY_REMOTE]);
    assert.deepEqual(pkAfter.keys[KEY_LOCAL].hash, localKey.hash);
    assert.deepEqual(pkAfter.keys[KEY_REMOTE].hash, hashRecord('a'.repeat(64), 'b'.repeat(32)));
    assert.equal(Object.hasOwn(pkAfter.keys[KEY_REMOTE], 'revoked'), false, 'в файле хранится каноническая запись без лишнего revoked');
    assert.equal((fs.statSync(path.join(homeB, 'personal-keys.json')).mode & 0o777), 0o600);
    const authRecords = readPersonalKeyAuthRecords(homeB);
    assert.ok(authRecords.some((item) => item.keyId === KEY_REMOTE && !item.teamId), 'импортированный личный ключ доступен для проверки Bearer');
    assert.ok(authRecords.some((item) => item.keyId === KEY_LOCAL));

    const limAfter = JSON.parse(fs.readFileSync(path.join(homeB, 'usage-limits.json'), 'utf8'));
    assert.equal(limAfter.schemaVersion, 2);
    assert.equal(limAfter.limits.hub.tokenLimit, 300000);
    assert.equal(limAfter.limits.hub.period, 'month');
    assert.deepEqual(limAfter.limits[KEY_TEAM], teamLimit, 'командный лимит не затронут');
    assert.deepEqual(limAfter.subjectLimits, subjectLimits, 'subjectLimits не затронуты');
    assert.equal((fs.statSync(path.join(homeB, 'usage-limits.json')).mode & 0o777), 0o600);

    const cfgRaw = fs.readFileSync(path.join(homeB, 'config.json'), 'utf8');
    assert.ok(!cfgRaw.includes('sk-SECRET') && !cfgRaw.includes('VAULT-B-DO-NOT-TOUCH'));

    // Повторное применение того же снимка ничего не меняет и не пишет файлы.
    const beforeSecond = {
      cfg: fs.readFileSync(path.join(homeB, 'config.json'), 'utf8'),
      pk: fs.readFileSync(path.join(homeB, 'personal-keys.json'), 'utf8'),
      lim: fs.readFileSync(path.join(homeB, 'usage-limits.json'), 'utf8'),
      vault: fs.readFileSync(path.join(homeB, 'vault.enc')),
    };
    const second = applyPersonalSnapshot(snapA, { home: homeB, now: () => NOW_MS + 9000 });
    assert.equal(second.ok, true);
    assert.equal(second.changed, false);
    assert.deepEqual(second.written, { config: false, personalKeys: false, limits: false });
    assert.deepEqual(second.applied.providers.added, []);
    assert.deepEqual(second.applied.providers.unchanged, ['openai']);
    assert.deepEqual(second.applied.personalKeys.added, []);
    assert.deepEqual(second.applied.personalKeys.unchanged, [KEY_REMOTE]);
    assert.ok(pkAfter.keys[KEY_LOCAL], 'локальный ключ остаётся на месте');
    assert.deepEqual(second.applied.limits.unchanged, ['hub']);
    assert.equal(second.applied.settings.changed, false);
    assert.equal(fs.readFileSync(path.join(homeB, 'config.json'), 'utf8'), beforeSecond.cfg);
    assert.equal(fs.readFileSync(path.join(homeB, 'personal-keys.json'), 'utf8'), beforeSecond.pk);
    assert.equal(fs.readFileSync(path.join(homeB, 'usage-limits.json'), 'utf8'), beforeSecond.lim);
    assert.deepEqual(fs.readFileSync(path.join(homeB, 'vault.enc')), beforeSecond.vault);
  } finally {
    removeDir(homeA);
    removeDir(homeB);
  }
});

test('cloud-personal v0.20: applyPersonalSnapshot — создаёт отсутствующие файлы (0600), dryRun не пишет', () => {
  const home = makeTempHome('byokdock-personal-create-');
  try {
    fs.writeFileSync(path.join(home, 'config.json'), `${JSON.stringify(baseConfig({ providers: {} }), null, 2)}\n`, { mode: 0o600 });
    fs.utimesSync(path.join(home, 'config.json'), new Date(NOW_MS), new Date(NOW_MS));
    const vaultBytes = Buffer.from('VAULT-CREATE-DO-NOT-TOUCH');
    fs.writeFileSync(path.join(home, 'vault.enc'), vaultBytes, { mode: 0o600 });
    const snapshot = {
      schemaVersion: 1,
      updatedAt: FIXED_NOW,
      providers: { openai: providerRecord('openai', 'https://api.openai.com/v1', ['gpt-4o']) },
      personalKeys: { [KEY_REMOTE]: personalKey({ id: KEY_REMOTE, deviceId: DEVICE_A }) },
      limits: { hub: limitRecord({ keyId: 'hub', tokenLimit: 777 }) },
    };
    const dry = applyPersonalSnapshot(snapshot, { home, now: () => NOW_MS, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.changed, true);
    assert.deepEqual(dry.written, { config: false, personalKeys: false, limits: false });
    assert.deepEqual(dry.applied.providers.added, ['openai']);
    assert.equal(fs.existsSync(path.join(home, 'personal-keys.json')), false);
    assert.equal(fs.existsSync(path.join(home, 'usage-limits.json')), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).providers.openai, undefined);

    const real = applyPersonalSnapshot(snapshot, { home, now: () => NOW_MS });
    assert.equal(real.ok, true);
    assert.equal(real.changed, true);
    assert.deepEqual(real.written, { config: true, personalKeys: true, limits: true });
    assert.equal((fs.statSync(path.join(home, 'personal-keys.json')).mode & 0o777), 0o600);
    assert.equal((fs.statSync(path.join(home, 'usage-limits.json')).mode & 0o777), 0o600);
    const lim = JSON.parse(fs.readFileSync(path.join(home, 'usage-limits.json'), 'utf8'));
    assert.equal(lim.schemaVersion, 2);
    assert.deepEqual(lim.subjectLimits, {});
    assert.equal(lim.limits.hub.tokenLimit, 777);
    assert.deepEqual(fs.readFileSync(path.join(home, 'vault.enc')), vaultBytes);

    const again = applyPersonalSnapshot(snapshot, { home, now: () => NOW_MS });
    assert.equal(again.changed, false);
    assert.deepEqual(again.written, { config: false, personalKeys: false, limits: false });
  } finally {
    removeDir(home);
  }
});

test('cloud-personal v0.20: applyPersonalSnapshot — не перезаписывает повреждённые файлы и не трогает командные/чужие лимиты', () => {
  const brokenHome = makeTempHome('byokdock-personal-broken-');
  const guardHome = makeTempHome('byokdock-personal-guard-');
  try {
    // Повреждённые локальные файлы: ничего не перезаписываем, vault не создаём.
    fs.writeFileSync(path.join(brokenHome, 'config.json'), '{broken config', { mode: 0o600 });
    fs.writeFileSync(path.join(brokenHome, 'personal-keys.json'), '{broken keys', { mode: 0o600 });
    fs.writeFileSync(path.join(brokenHome, 'usage-limits.json'), '{broken limits', { mode: 0o600 });
    const snapshot = {
      schemaVersion: 1,
      updatedAt: FIXED_NOW,
      providers: { openai: providerRecord('openai', 'https://api.openai.com/v1', ['gpt-4o']) },
      personalKeys: { [KEY_REMOTE]: personalKey({ id: KEY_REMOTE, deviceId: DEVICE_A }) },
      limits: { hub: limitRecord({ keyId: 'hub', tokenLimit: 12345 }) },
      settings: { modelDisplayMode: 'prefix', updatedAt: FIXED_NOW },
    };
    const result = applyPersonalSnapshot(snapshot, { home: brokenHome, now: () => NOW_MS });
    assert.equal(result.ok, true);
    assert.equal(result.changed, false);
    assert.deepEqual(result.written, { config: false, personalKeys: false, limits: false });
    assert.ok(result.skipped.some((item) => item.section === 'personalKeys' && item.reason === 'invalid-personal-keys-file'));
    assert.ok(result.skipped.some((item) => item.section === 'limits' && item.reason === 'invalid-limits-file'));
    assert.ok(result.skipped.some((item) => item.section === 'config' && item.reason === 'invalid-config-file'));
    assert.equal(fs.readFileSync(path.join(brokenHome, 'config.json'), 'utf8'), '{broken config');
    assert.equal(fs.readFileSync(path.join(brokenHome, 'personal-keys.json'), 'utf8'), '{broken keys');
    assert.equal(fs.readFileSync(path.join(brokenHome, 'usage-limits.json'), 'utf8'), '{broken limits');
    assert.equal(fs.existsSync(path.join(brokenHome, 'vault.enc')), false, 'vault.enc не должен создаваться');

    // Командный и неизвестный лимиты из снимка не перезаписывают локальные.
    const teamLimit = limitRecord({ keyId: KEY_TEAM, period: 'day', tokenLimit: 555, updatedAt: '2026-12-20T00:00:00.000Z' });
    writeDeviceHome(guardHome, {
      deviceId: DEVICE_B,
      personalKeys: { [KEY_LOCAL]: personalKey({ id: KEY_LOCAL, deviceId: DEVICE_B }) },
      limits: {
        [KEY_TEAM]: teamLimit,
        hub: limitRecord({ keyId: 'hub', period: 'day', tokenLimit: 111, updatedAt: '2026-12-20T00:00:00.000Z' }),
      },
      teamKeys: {
        schemaVersion: 2,
        keys: { [KEY_TEAM]: { id: KEY_TEAM, type: 'team', teamId: TEAM_ID, label: 'Командный' } },
      },
    });
    const unknownKeyId = 'key_dddddddddddddddd';
    const injected = {
      schemaVersion: 1,
      updatedAt: FIXED_NOW,
      providers: {},
      personalKeys: {},
      limits: {
        [KEY_TEAM]: limitRecord({ keyId: KEY_TEAM, period: 'month', tokenLimit: 1, updatedAt: FIXED_NOW }),
        [unknownKeyId]: limitRecord({ keyId: unknownKeyId, period: 'month', tokenLimit: 2, updatedAt: FIXED_NOW }),
        hub: limitRecord({ keyId: 'hub', period: 'month', tokenLimit: 222, updatedAt: FIXED_NOW }),
      },
    };
    const guarded = applyPersonalSnapshot(injected, { home: guardHome, now: () => NOW_MS });
    assert.equal(guarded.ok, true);
    assert.equal(guarded.changed, true);
    assert.ok(guarded.skipped.some((item) => item.section === 'limits' && item.id === KEY_TEAM && item.reason === 'team-key'));
    assert.ok(guarded.skipped.some((item) => item.section === 'limits' && item.id === unknownKeyId && item.reason === 'not-personal'));
    assert.deepEqual(guarded.applied.limits.updated, ['hub']);
    const limAfter = JSON.parse(fs.readFileSync(path.join(guardHome, 'usage-limits.json'), 'utf8'));
    assert.deepEqual(limAfter.limits[KEY_TEAM], teamLimit, 'командный лимит сохранён');
    assert.equal(limAfter.limits[unknownKeyId], undefined, 'чужой неизвестный лимит не импортирован');
    assert.equal(limAfter.limits.hub.tokenLimit, 222);

    // Некорректный снимок — безопасный отказ.
    const bad = applyPersonalSnapshot({ schemaVersion: 999 }, { home: guardHome, now: () => NOW_MS });
    assert.equal(bad.ok, false);
    assert.equal(bad.changed, false);
    assert.ok(bad.skipped.some((item) => item.section === 'snapshot'));
    assert.throws(() => applyPersonalSnapshot(injected, {}), (err) => err instanceof CloudPersonalError && err.code === 'PERSONAL_NO_HOME');
  } finally {
    removeDir(brokenHome);
    removeDir(guardHome);
  }
});
