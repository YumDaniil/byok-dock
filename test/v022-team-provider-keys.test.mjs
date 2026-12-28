import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TEAM_PROVIDER_KEYS_SCHEMA_VERSION,
  TEAM_PROVIDER_KEY_ENVELOPE_VERSION,
  TEAM_PROVIDER_KEY_CIPHER,
  generateTeamVaultKey,
  encryptProviderSecret,
  decryptProviderSecret,
  TeamProviderKeyStore,
  TeamProviderKeyError,
} from '../src/team-provider-keys.mjs';

const TEAM = 'team_0123456789abcdef';
const TEAM_OTHER = 'team_fedcba9876543210';
const KEY_A = 'key_aaaaaaaaaaaaaaaa';
const KEY_B = 'key_bbbbbbbbbbbbbbbb';
const ACTOR = 'dev_0123456789abcdef';

function makeHome(t, prefix = 'byokdock-tpk-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function expectError(code, pattern) {
  return (err) => {
    assert.ok(err instanceof TeamProviderKeyError, `ожидалась TeamProviderKeyError, получено: ${err && err.name}`);
    assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    return true;
  };
}

function bind(store, overrides = {}) {
  return store.bindProviderKey({
    teamId: TEAM,
    byokKeyId: KEY_A,
    alias: 'openai-main',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    secretKey: 'sk-test-default',
    teamVaultKey: store._testKey,
    actorId: ACTOR,
    ...overrides,
  });
}

/* ------------------------------ Криптография ------------------------------ */

test('generateTeamVaultKey: 32 случайных байта в base64url, ключи разные', () => {
  assert.equal(TEAM_PROVIDER_KEYS_SCHEMA_VERSION, 1);
  const first = generateTeamVaultKey();
  const second = generateTeamVaultKey();
  assert.equal(typeof first, 'string');
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(first, 'base64url').length, 32);
  assert.notEqual(first, second);
});

test('encryptProviderSecret/decryptProviderSecret: AES-256-GCM, случайный nonce, AAD по контексту', () => {
  const key = generateTeamVaultKey();
  const context = { teamId: TEAM, byokKeyId: KEY_A, alias: 'openai-main' };
  const secret = 'sk-test-secret-value-12345';

  const env1 = encryptProviderSecret(secret, key, context);
  const env2 = encryptProviderSecret(secret, key, context);
  assert.equal(env1.version, TEAM_PROVIDER_KEY_ENVELOPE_VERSION);
  assert.equal(env1.cipher, TEAM_PROVIDER_KEY_CIPHER);
  assert.equal(Buffer.from(env1.nonce, 'base64url').length, 12);
  assert.equal(Buffer.from(env1.tag, 'base64url').length, 16);
  assert.ok(Buffer.from(env1.ciphertext, 'base64url').length > 0);
  assert.notEqual(env1.nonce, env2.nonce);
  assert.notEqual(env1.ciphertext, env2.ciphertext);
  assert.ok(!JSON.stringify(env1).includes(secret));

  assert.equal(decryptProviderSecret(env1, key, context), secret);
  assert.equal(decryptProviderSecret(env2, key, context), secret);
  // В контексте можно назвать alias как label.
  assert.equal(decryptProviderSecret(env1, key, { teamId: TEAM, byokKeyId: KEY_A, label: 'openai-main' }), secret);

  assert.throws(() => decryptProviderSecret(env1, generateTeamVaultKey(), context), expectError('KEY_DECRYPT_FAILED'));
  assert.throws(
    () => decryptProviderSecret(env1, key, { ...context, teamId: TEAM_OTHER }),
    expectError('KEY_DECRYPT_FAILED'),
  );
  assert.throws(
    () => decryptProviderSecret(env1, key, { ...context, byokKeyId: KEY_B }),
    expectError('KEY_DECRYPT_FAILED'),
  );
  assert.throws(
    () => decryptProviderSecret(env1, key, { ...context, alias: 'anthropic-main' }),
    expectError('KEY_DECRYPT_FAILED'),
  );

  const badTag = Buffer.from(env1.tag, 'base64url');
  badTag[0] ^= 0x01;
  assert.throws(
    () => decryptProviderSecret({ ...env1, tag: badTag.toString('base64url') }, key, context),
    expectError('KEY_DECRYPT_FAILED'),
  );
  assert.throws(() => decryptProviderSecret({ ...env1, version: 2 }, key, context), expectError('KEY_INVALID'));
  assert.throws(() => decryptProviderSecret({ ...env1, cipher: 'aes-128-gcm' }, key, context), expectError('KEY_INVALID'));
  assert.throws(() => decryptProviderSecret({ ...env1, extra: true }, key, context), expectError('KEY_INVALID'));
  assert.throws(() => encryptProviderSecret('', key, context), expectError('KEY_BAD_VALUE'));
  assert.throws(() => encryptProviderSecret('   ', key, context), expectError('KEY_BAD_VALUE'));
  assert.throws(() => encryptProviderSecret(secret, 'not-a-key', context), expectError('KEY_BAD_VALUE'));
  assert.throws(() => encryptProviderSecret(secret, key, { teamId: TEAM, byokKeyId: KEY_A }), expectError('KEY_BAD_VALUE'));
});

/* ------------------------------ Bind / list / getSecret ------------------------------ */

test('bindProviderKey/list: публичные записи без секрета и шифртекста, файл 0600', (t) => {
  const home = makeHome(t);
  const key = generateTeamVaultKey();
  const store = new TeamProviderKeyStore({ home, now: () => 1760000000000 });
  const secret = 'sk-openai-secret-value';

  const record = store.bindProviderKey({
    teamId: TEAM,
    byokKeyId: KEY_A,
    alias: 'openai-main',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    secretKey: secret,
    teamVaultKey: key,
    actorId: ACTOR,
    label: 'OpenAI основной',
  });

  assert.equal(record.teamId, TEAM);
  assert.equal(record.byokKeyId, KEY_A);
  assert.equal(record.alias, 'openai-main');
  assert.equal(record.provider, 'openai');
  assert.equal(record.baseUrl, 'https://api.openai.com/v1');
  assert.equal(record.label, 'OpenAI основной');
  assert.equal(record.createdBy, ACTOR);
  assert.equal(record.createdAt, new Date(1760000000000).toISOString());
  assert.equal(record.revokedAt, null);
  assert.equal(record.hasSecret, true);
  assert.equal(Object.hasOwn(record, 'secretKey'), false);
  assert.equal(Object.hasOwn(record, 'cipher'), false);
  assert.equal(Object.hasOwn(record, 'ciphertext'), false);
  assert.ok(!JSON.stringify(record).includes(secret));

  const listed = store.list({ teamId: TEAM });
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0], record);

  const file = path.join(home, 'team-provider-keys.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.schemaVersion, 1);
  assert.deepEqual(Object.keys(parsed.keys), [record.id]);
  assert.ok(parsed.keys[record.id].cipher);
  assert.ok(parsed.keys[record.id].cipher.ciphertext);
  assert.ok(!raw.includes(secret));
  assert.ok(!raw.includes(key));

  const got = store.getSecret(record.id, key);
  assert.equal(got.secretKey, secret);
  assert.deepEqual(got.record, record);

  // Новый экземпляр читает то же самое с диска.
  const reloaded = new TeamProviderKeyStore({ home });
  assert.equal(reloaded.getSecret(record.id, key).secretKey, secret);
});

test('bindProviderKey: проверяет обязательные поля; getSecret: KEY_NOT_FOUND/KEY_DECRYPT_FAILED', (t) => {
  const home = makeHome(t);
  const store = new TeamProviderKeyStore({ home });
  const key = generateTeamVaultKey();
  const base = {
    teamId: TEAM,
    byokKeyId: KEY_A,
    alias: 'openai-main',
    provider: 'openai',
    secretKey: 'sk-test',
    teamVaultKey: key,
    actorId: ACTOR,
  };

  for (const field of ['teamId', 'byokKeyId', 'alias', 'provider', 'secretKey']) {
    const missing = { ...base };
    delete missing[field];
    assert.throws(() => store.bindProviderKey(missing), expectError('KEY_BAD_VALUE'), `пустое поле ${field}`);
    assert.throws(() => store.bindProviderKey({ ...base, [field]: '   ' }), expectError('KEY_BAD_VALUE'), `пробелы ${field}`);
  }
  assert.throws(() => store.bindProviderKey({ ...base, teamVaultKey: 'broken' }), expectError('KEY_BAD_VALUE'));
  assert.throws(() => store.bindProviderKey({ ...base, baseUrl: 'ftp://example.com' }), expectError('KEY_BAD_VALUE'));

  const record = store.bindProviderKey({ ...base, label: 'OpenAI' });
  assert.equal(record.label, 'OpenAI');
  assert.equal(record.baseUrl, null);

  assert.throws(() => store.getSecret('tpk_missing000000', key), expectError('KEY_NOT_FOUND'));
  assert.throws(() => store.getSecret(record.id, generateTeamVaultKey()), expectError('KEY_DECRYPT_FAILED'));
  assert.throws(() => store.getSecret(record.id, 'broken-key'), expectError('KEY_BAD_VALUE'));
  assert.throws(() => store.list({}), expectError('KEY_BAD_VALUE'));
});

test('getSecret: подмена alias/teamId/byokKeyId в записи ломает проверку AAD', (t) => {
  const home = makeHome(t);
  const key = generateTeamVaultKey();
  const store = new TeamProviderKeyStore({ home });
  const record = bind(store, { teamVaultKey: key, secretKey: 'sk-aad' });
  const file = path.join(home, 'team-provider-keys.json');

  for (const [field, value] of [['alias', 'other-alias'], ['teamId', TEAM_OTHER], ['byokKeyId', KEY_B]]) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    parsed.keys[record.id][field] = value;
    fs.writeFileSync(file, JSON.stringify(parsed));
    const reloaded = new TeamProviderKeyStore({ home });
    assert.throws(() => reloaded.getSecret(record.id, key), expectError('KEY_DECRYPT_FAILED'), `подмена ${field}`);
  }
});

/* ------------------------------ Несколько ключей и изоляция ------------------------------ */

test('несколько провайдеров на один byokKeyId и изоляция byokKeyId/команд', (t) => {
  const home = makeHome(t);
  const key = generateTeamVaultKey();
  const store = new TeamProviderKeyStore({ home });
  store._testKey = key;
  let tick = 0;
  store.now = () => 1760000000000 + (tick += 1000);

  const openaiA = bind(store, { alias: 'openai', provider: 'openai', secretKey: 'sk-openai-a' });
  const anthropicA = bind(store, { alias: 'anthropic', provider: 'anthropic', secretKey: 'sk-anthropic-a' });
  const openaiB = bind(store, { byokKeyId: KEY_B, alias: 'openai', provider: 'openai', secretKey: 'sk-openai-b' });
  const otherTeam = bind(store, { teamId: TEAM_OTHER, alias: 'openai', provider: 'openai', secretKey: 'sk-openai-other' });

  assert.equal(store.list({ teamId: TEAM }).length, 3);
  const listA = store.list({ teamId: TEAM, byokKeyId: KEY_A });
  assert.equal(listA.length, 2);
  assert.deepEqual(listA.map((r) => r.alias), ['openai', 'anthropic']);
  const listB = store.list({ teamId: TEAM, byokKeyId: KEY_B });
  assert.equal(listB.length, 1);
  assert.equal(listB[0].id, openaiB.id);
  assert.equal(store.list({ teamId: TEAM_OTHER }).length, 1);
  assert.equal(store.list({ teamId: TEAM_OTHER })[0].id, otherTeam.id);

  assert.deepEqual(store.activeByokKeyIds({ teamId: TEAM }), [KEY_A, KEY_B]);
  assert.deepEqual(store.activeByokKeyIds({ teamId: TEAM_OTHER }), [KEY_A]);

  assert.equal(store.getSecret(openaiA.id, key).secretKey, 'sk-openai-a');
  assert.equal(store.getSecret(anthropicA.id, key).secretKey, 'sk-anthropic-a');
  assert.equal(store.getSecret(openaiB.id, key).secretKey, 'sk-openai-b');
  assert.equal(store.getSecret(otherTeam.id, key).secretKey, 'sk-openai-other');
});

test('повторный bind того же alias отзывает старую запись (replaced)', (t) => {
  const home = makeHome(t);
  const key = generateTeamVaultKey();
  const store = new TeamProviderKeyStore({ home });
  store._testKey = key;

  const first = bind(store, { alias: 'openai', secretKey: 'sk-old' });
  const second = bind(store, { alias: 'openai', secretKey: 'sk-new', provider: 'openai' });
  assert.notEqual(first.id, second.id);

  const active = store.list({ teamId: TEAM });
  assert.equal(active.length, 1);
  assert.equal(active[0].id, second.id);

  const all = store.list({ teamId: TEAM, includeRevoked: true });
  assert.equal(all.length, 2);
  const old = all.find((r) => r.id === first.id);
  assert.ok(old.revokedAt);
  assert.equal(old.hasSecret, true);
  assert.throws(() => store.getSecret(first.id, key), expectError('KEY_REVOKED'));
  assert.equal(store.getSecret(second.id, key).secretKey, 'sk-new');

  const raw = JSON.parse(fs.readFileSync(path.join(home, 'team-provider-keys.json'), 'utf8'));
  assert.ok(raw.keys[first.id].revokedAt);
  assert.equal(raw.keys[first.id].replacedBy, second.id);
  assert.deepEqual(store.activeByokKeyIds({ teamId: TEAM }), [KEY_A]);
});

test('revokeProviderKey: идемпотентный отзыв, список и activeByokKeyIds', (t) => {
  const home = makeHome(t);
  const key = generateTeamVaultKey();
  const store = new TeamProviderKeyStore({ home });
  store._testKey = key;
  let now = 1760000000000;
  store.now = () => (now += 1000);

  const first = bind(store, { alias: 'openai', secretKey: 'sk-1' });
  const second = bind(store, { alias: 'anthropic', provider: 'anthropic', secretKey: 'sk-2' });

  const revoked = store.revokeProviderKey({ recordId: first.id, actorId: ACTOR, reason: 'rotated' });
  assert.ok(revoked.revokedAt);
  assert.equal(revoked.hasSecret, true);
  assert.equal(Object.hasOwn(revoked, 'revokedReason'), false);
  assert.equal(Object.hasOwn(revoked, 'cipher'), false);

  const again = store.revokeProviderKey({ recordId: first.id, actorId: 'dev_ffffffffffffffff' });
  assert.equal(again.revokedAt, revoked.revokedAt);

  assert.equal(store.list({ teamId: TEAM }).length, 1);
  assert.equal(store.list({ teamId: TEAM })[0].id, second.id);
  assert.equal(store.list({ teamId: TEAM, includeRevoked: true }).length, 2);
  assert.deepEqual(store.activeByokKeyIds({ teamId: TEAM }), [KEY_A]);

  store.revokeProviderKey({ recordId: second.id });
  assert.deepEqual(store.activeByokKeyIds({ teamId: TEAM }), []);
  assert.throws(() => store.revokeProviderKey({ recordId: 'tpk_missing000000' }), expectError('KEY_NOT_FOUND'));
});

test('removeByByokKey удаляет все привязки ключа (включая отозванные), не затрагивая другие', (t) => {
  const home = makeHome(t);
  const key = generateTeamVaultKey();
  const store = new TeamProviderKeyStore({ home });
  store._testKey = key;

  const a1 = bind(store, { alias: 'openai', secretKey: 'sk-a1' });
  const a2 = bind(store, { alias: 'anthropic', provider: 'anthropic', secretKey: 'sk-a2' });
  const b1 = bind(store, { byokKeyId: KEY_B, alias: 'openai', provider: 'openai', secretKey: 'sk-b1' });
  const other = bind(store, { teamId: TEAM_OTHER, alias: 'openai', provider: 'openai', secretKey: 'sk-other' });
  store.revokeProviderKey({ recordId: a2.id, reason: 'manual' });

  assert.deepEqual(store.removeByByokKey({ teamId: TEAM, byokKeyId: KEY_A }), { removed: 2 });
  assert.equal(store.list({ teamId: TEAM, byokKeyId: KEY_A, includeRevoked: true }).length, 0);
  assert.equal(store.list({ teamId: TEAM }).length, 1);
  assert.equal(store.list({ teamId: TEAM })[0].id, b1.id);
  assert.deepEqual(store.activeByokKeyIds({ teamId: TEAM }), [KEY_B]);
  assert.equal(store.getSecret(b1.id, key).secretKey, 'sk-b1');
  // Другая команда не тронута.
  assert.equal(store.list({ teamId: TEAM_OTHER }).length, 1);
  assert.equal(store.list({ teamId: TEAM_OTHER })[0].id, other.id);

  assert.deepEqual(store.removeByByokKey({ teamId: TEAM, byokKeyId: KEY_A }), { removed: 0 });
  const raw = fs.readFileSync(path.join(home, 'team-provider-keys.json'), 'utf8');
  assert.ok(!raw.includes(a1.id));
  assert.ok(!raw.includes(a2.id));
  assert.ok(raw.includes(b1.id));
});

/* ------------------------------ Синхронизация ------------------------------ */

test('buildSyncPayload: только шифртекст и метаданные, без secretKey/teamVaultKey', (t) => {
  const home = makeHome(t);
  const key = generateTeamVaultKey();
  const store = new TeamProviderKeyStore({ home });
  store._testKey = key;

  const a1 = bind(store, { alias: 'openai', secretKey: 'sk-openai-a' });
  const a2 = bind(store, { alias: 'anthropic', provider: 'anthropic', secretKey: 'sk-anthropic-a' });
  const b1 = bind(store, { byokKeyId: KEY_B, alias: 'openai', provider: 'openai', secretKey: 'sk-openai-b' });
  bind(store, { teamId: TEAM_OTHER, alias: 'openai', provider: 'openai', secretKey: 'sk-openai-other' });
  store.revokeProviderKey({ recordId: a2.id });

  const payload = store.buildSyncPayload({ teamId: TEAM });
  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.teamId, TEAM);
  assert.equal(payload.records.length, 2);
  for (const record of payload.records) {
    assert.deepEqual(
      Object.keys(record).sort(),
      ['alias', 'baseUrl', 'byokKeyId', 'cipher', 'createdAt', 'createdBy', 'id', 'label', 'provider', 'revokedAt', 'teamId'].sort(),
    );
    assert.equal(Object.hasOwn(record, 'secretKey'), false);
    assert.equal(Object.hasOwn(record, 'hasSecret'), false);
    assert.equal(record.cipher.version, 1);
    assert.equal(record.cipher.cipher, 'aes-256-gcm');
  }

  const json = JSON.stringify(payload);
  for (const secret of ['sk-openai-a', 'sk-anthropic-a', 'sk-openai-b', 'sk-openai-other']) {
    assert.ok(!json.includes(secret), `payload не должен содержать ${secret}`);
  }
  assert.ok(!json.includes(key), 'payload не должен содержать teamVaultKey');

  const activeOpenai = payload.records.find((r) => r.id === a1.id);
  assert.equal(
    decryptProviderSecret(activeOpenai.cipher, key, { teamId: TEAM, byokKeyId: KEY_A, alias: 'openai' }),
    'sk-openai-a',
  );
  assert.ok(payload.records.find((r) => r.id === b1.id));

  const full = store.buildSyncPayload({ teamId: TEAM, includeRevoked: true });
  assert.equal(full.records.length, 3);
  assert.ok(full.records.find((r) => r.id === a2.id && r.revokedAt));
});

test('applySyncPayload восстанавливает записи на другом home и расшифровывается тем же teamVaultKey', (t) => {
  const homeA = makeHome(t, 'byokdock-tpk-a-');
  const homeB = makeHome(t, 'byokdock-tpk-b-');
  const key = generateTeamVaultKey();
  const storeA = new TeamProviderKeyStore({ home: homeA });
  storeA._testKey = key;

  const a1 = bind(storeA, { alias: 'openai', secretKey: 'sk-openai-a' });
  const a2 = bind(storeA, { alias: 'anthropic', provider: 'anthropic', secretKey: 'sk-anthropic-a' });
  const b1 = bind(storeA, { byokKeyId: KEY_B, alias: 'openai', provider: 'openai', secretKey: 'sk-openai-b' });
  storeA.revokeProviderKey({ recordId: a2.id });
  const payload = storeA.buildSyncPayload({ teamId: TEAM, includeRevoked: true });

  const storeB = new TeamProviderKeyStore({ home: homeB });
  assert.deepEqual(storeB.applySyncPayload(payload, { teamVaultKey: key }), { applied: 3, skipped: 0 });
  assert.equal(storeB.list({ teamId: TEAM, includeRevoked: true }).length, 3);
  assert.equal(storeB.list({ teamId: TEAM }).length, 2);
  assert.equal(storeB.getSecret(a1.id, key).secretKey, 'sk-openai-a');
  assert.equal(storeB.getSecret(b1.id, key).secretKey, 'sk-openai-b');
  assert.throws(() => storeB.getSecret(a2.id, key), expectError('KEY_REVOKED'));

  const raw = fs.readFileSync(path.join(homeB, 'team-provider-keys.json'), 'utf8');
  for (const secret of ['sk-openai-a', 'sk-anthropic-a', 'sk-openai-b']) {
    assert.ok(!raw.includes(secret));
  }
  assert.ok(!raw.includes(key));
  assert.equal(JSON.parse(raw).schemaVersion, 1);

  // Идемпотентность по id (с проверкой ключом и без неё).
  assert.deepEqual(storeB.applySyncPayload(payload, { teamVaultKey: key }), { applied: 0, skipped: 3 });
  assert.deepEqual(storeB.applySyncPayload(payload), { applied: 0, skipped: 3 });

  assert.deepEqual(
    storeB.list({ teamId: TEAM, includeRevoked: true }),
    storeA.list({ teamId: TEAM, includeRevoked: true }),
  );
});

test('applySyncPayload: без teamVaultKey сохраняет, с неверным — не падает и пропускает', (t) => {
  const homeA = makeHome(t, 'byokdock-tpk-a-');
  const homeB = makeHome(t, 'byokdock-tpk-b-');
  const homeC = makeHome(t, 'byokdock-tpk-c-');
  const key = generateTeamVaultKey();
  const wrongKey = generateTeamVaultKey();
  const storeA = new TeamProviderKeyStore({ home: homeA });
  storeA._testKey = key;

  const a1 = bind(storeA, { alias: 'openai', secretKey: 'sk-openai-a' });
  const a2 = bind(storeA, { alias: 'anthropic', provider: 'anthropic', secretKey: 'sk-anthropic-a' });
  const payload = storeA.buildSyncPayload({ teamId: TEAM });

  // Без teamVaultKey шифртекст принимается как есть и потом расшифровывается.
  const storeB = new TeamProviderKeyStore({ home: homeB });
  assert.deepEqual(storeB.applySyncPayload(payload), { applied: 2, skipped: 0 });
  assert.equal(storeB.getSecret(a1.id, key).secretKey, 'sk-openai-a');
  assert.equal(storeB.getSecret(a2.id, key).secretKey, 'sk-anthropic-a');

  // Неверный валидный ключ: не падает, записи пропущены, файл не создан.
  const storeC = new TeamProviderKeyStore({ home: homeC });
  assert.deepEqual(storeC.applySyncPayload(payload, { teamVaultKey: wrongKey }), { applied: 0, skipped: 2 });
  assert.equal(storeC.list({ teamId: TEAM }).length, 0);
  assert.equal(fs.existsSync(path.join(homeC, 'team-provider-keys.json')), false);

  // Неверный формат ключа тоже не роняет apply.
  assert.deepEqual(storeC.applySyncPayload(payload, { teamVaultKey: 'not-a-key' }), { applied: 0, skipped: 2 });
  assert.equal(storeC.list({ teamId: TEAM }).length, 0);

  // С правильным ключом на том же устройстве всё применяется.
  assert.deepEqual(storeC.applySyncPayload(payload, { teamVaultKey: key }), { applied: 2, skipped: 0 });
  assert.equal(storeC.getSecret(a1.id, key).secretKey, 'sk-openai-a');
});

test('applySyncPayload не принимает неизвестные поля с секретами и валидирует схему', (t) => {
  const homeA = makeHome(t, 'byokdock-tpk-a-');
  const homeB = makeHome(t, 'byokdock-tpk-b-');
  const key = generateTeamVaultKey();
  const storeA = new TeamProviderKeyStore({ home: homeA });
  storeA._testKey = key;
  bind(storeA, { alias: 'openai', secretKey: 'sk-openai-a' });
  bind(storeA, { alias: 'anthropic', provider: 'anthropic', secretKey: 'sk-anthropic-a' });
  const payload = storeA.buildSyncPayload({ teamId: TEAM });

  const storeB = new TeamProviderKeyStore({ home: homeB });
  const withSecret = structuredClone(payload);
  withSecret.records[0].secretKey = 'sk-evil-injected';
  assert.deepEqual(storeB.applySyncPayload(withSecret, { teamVaultKey: key }), { applied: 1, skipped: 1 });
  assert.equal(storeB.list({ teamId: TEAM }).length, 1);
  assert.ok(!fs.readFileSync(path.join(homeB, 'team-provider-keys.json'), 'utf8').includes('sk-evil-injected'));

  assert.throws(() => storeB.applySyncPayload({ ...payload, teamVaultKey: key }), expectError('KEY_INVALID'));
  assert.throws(() => storeB.applySyncPayload({ ...payload, secretKey: 'sk-top' }), expectError('KEY_INVALID'));
  assert.throws(() => storeB.applySyncPayload({ ...payload, schemaVersion: 2 }), expectError('KEY_INVALID'));
  assert.throws(() => storeB.applySyncPayload(null), expectError('KEY_INVALID'));
  assert.throws(() => storeB.applySyncPayload({ ...payload, records: 'nope' }), expectError('KEY_INVALID'));

  // Чужие teamId в записях и битый cipher пропускаются, а не сохраняются.
  const foreign = structuredClone(payload);
  foreign.records[0].teamId = TEAM_OTHER;
  assert.deepEqual(storeB.applySyncPayload(foreign), { applied: 0, skipped: 2 });

  const badCipher = structuredClone(payload);
  badCipher.records[0].cipher.tag = 'AAAA';
  assert.deepEqual(storeB.applySyncPayload(badCipher), { applied: 0, skipped: 2 });
});

test('applySyncPayload не перезаписывает отозванную/более новую запись', (t) => {
  const homeA = makeHome(t, 'byokdock-tpk-a-');
  const homeB = makeHome(t, 'byokdock-tpk-b-');
  const key = generateTeamVaultKey();
  const storeA = new TeamProviderKeyStore({ home: homeA });
  storeA._testKey = key;

  const a1 = bind(storeA, { alias: 'openai', secretKey: 'sk-openai-a' });
  const a2 = bind(storeA, { alias: 'anthropic', provider: 'anthropic', secretKey: 'sk-anthropic-a' });
  const activePayload = storeA.buildSyncPayload({ teamId: TEAM });

  const storeB = new TeamProviderKeyStore({ home: homeB });
  assert.deepEqual(storeB.applySyncPayload(activePayload, { teamVaultKey: key }), { applied: 2, skipped: 0 });

  storeA.revokeProviderKey({ recordId: a1.id });
  const revokedPayload = storeA.buildSyncPayload({ teamId: TEAM, includeRevoked: true });
  assert.deepEqual(storeB.applySyncPayload(revokedPayload, { teamVaultKey: key }), { applied: 1, skipped: 1 });
  const revokedInB = storeB.list({ teamId: TEAM, includeRevoked: true }).find((r) => r.id === a1.id);
  assert.ok(revokedInB.revokedAt);

  // Старый активный снимок не «воскрешает» отозванную запись.
  assert.deepEqual(storeB.applySyncPayload(activePayload, { teamVaultKey: key }), { applied: 0, skipped: 2 });
  assert.ok(storeB.list({ teamId: TEAM, includeRevoked: true }).find((r) => r.id === a1.id).revokedAt);

  // Тот же id с другими метаданными/cipher не перезаписывается.
  const conflicting = structuredClone(activePayload);
  const changed = conflicting.records.find((r) => r.id === a2.id);
  changed.alias = 'changed-alias';
  assert.deepEqual(storeB.applySyncPayload(conflicting), { applied: 0, skipped: 2 });
  assert.equal(storeB.list({ teamId: TEAM }).find((r) => r.id === a2.id).alias, 'anthropic');
});

/* ------------------------------ Файл и ошибки ------------------------------ */

test('TeamProviderKeyStore: конструктор без home и повреждённый файл дают TeamProviderKeyError', (t) => {
  assert.throws(() => new TeamProviderKeyStore({}), expectError('KEY_BAD_VALUE'));
  assert.throws(() => new TeamProviderKeyStore(), expectError('KEY_BAD_VALUE'));

  const home = makeHome(t);
  const store = new TeamProviderKeyStore({ home });
  assert.deepEqual(store.list({ teamId: TEAM }), []);
  assert.deepEqual(store.buildSyncPayload({ teamId: TEAM }), {
    schemaVersion: 1,
    teamId: TEAM,
    records: [],
  });

  const file = path.join(home, 'team-provider-keys.json');
  fs.writeFileSync(file, '{not json');
  assert.throws(() => store.list({ teamId: TEAM }), expectError('KEY_INVALID'));

  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, keys: {} }));
  assert.throws(() => store.list({ teamId: TEAM }), expectError('KEY_INVALID'));

  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, keys: { [KEY_A]: { id: KEY_A } } }));
  assert.throws(() => store.list({ teamId: TEAM }), expectError('KEY_INVALID'));
});
