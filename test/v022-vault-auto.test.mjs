import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUTO_VAULT_AAD,
  AUTO_VAULT_CIPHER,
  AUTO_VAULT_FORMAT_VERSION,
  KeychainAdapterError,
  commandKeychainAdapter,
  decryptVaultWithKey,
  defaultExecFileSync,
  encryptVaultWithKey,
  generateVaultMasterKey,
  openAutoVault,
  parseAutoVault,
  readAutoVaultFile,
  saveAutoVault,
  serializeAutoVault,
  validateAutoVaultEnvelope,
  validateVaultMasterKey,
  writeAutoVaultFile,
} from '../src/vault-auto.mjs';
import {
  VaultError,
  decryptVault,
  emptyVaultData,
  encryptVault,
  writeVaultFile,
} from '../src/vault.mjs';
import { makeTempHome, removeDir } from './helpers.mjs';

const LEGACY_PASSWORD = 'correct horse батарея staple';
const SECRET = '«redacted:sk-…»';
const OTHER_SECRET = '«redacted:sk-…»';

function sampleData() {
  return { version: 1, keys: { mock: SECRET, other: OTHER_SECRET } };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function flipByte(b64) {
  const buf = Buffer.from(b64, 'base64');
  buf[0] ^= 0x01;
  return buf.toString('base64');
}

function expectVaultError(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof VaultError, `ожидалась VaultError, получено: ${err && err.name}`);
    assert.equal(err.code, code);
    return true;
  });
}

function expectKeychainError(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof KeychainAdapterError, `ожидалась KeychainAdapterError, получено: ${err && err.name}`);
    assert.equal(err.code, code);
    return true;
  });
}

/** In-memory адаптер ОС-хранилища для тестов (без платформы). */
class MemoryKeychain {
  constructor(value = null) {
    this.value = value;
    this.getCalls = 0;
    this.setCalls = [];
    this.deleteCalls = 0;
    this.throwOnGet = null;
    this.throwOnSet = null;
  }

  get() {
    this.getCalls += 1;
    if (this.throwOnGet) throw this.throwOnGet;
    return this.value;
  }

  set(value) {
    if (this.throwOnSet) throw this.throwOnSet;
    this.setCalls.push(value);
    this.value = value;
  }

  delete() {
    this.deleteCalls += 1;
    this.value = null;
    return undefined;
  }
}

function backupFiles(home) {
  return fs.readdirSync(home).filter((name) => name.startsWith('vault.enc.pre-v2-')).sort();
}

function writeLegacyVault(home, data = sampleData(), password = LEGACY_PASSWORD) {
  const file = path.join(home, 'vault.enc');
  writeVaultFile(file, data, password);
  return fs.readFileSync(file);
}

function toolFailure(status, { stderr = '', stdout = '', code, command = '' } = {}) {
  const err = new Error(command ? `Command failed: ${command}` : 'Command failed');
  err.status = status;
  err.stderr = stderr;
  err.stdout = stdout;
  if (code) err.code = code;
  return err;
}

/* -------------------------------------------------------------------------- */
/* Мастер-ключ                                                                 */
/* -------------------------------------------------------------------------- */

test('vault-auto: генерация мастер-ключа — base64url 32 байта, ключи разные', () => {
  const first = generateVaultMasterKey();
  const second = generateVaultMasterKey();
  assert.equal(typeof first, 'string');
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, second);

  const buf = validateVaultMasterKey(first);
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.length, 32);
  assert.deepEqual(buf, Buffer.from(first, 'base64url'));
  // Buffer, Uint8Array и base64url с паддингом тоже принимаются
  assert.deepEqual(validateVaultMasterKey(buf), buf);
  assert.deepEqual(validateVaultMasterKey(new Uint8Array(buf)), buf);
  assert.deepEqual(validateVaultMasterKey(`${first}=`), buf);
  // Возвращается копия: изменение буфера не меняет исходный ключ
  buf[0] ^= 0xff;
  assert.notDeepEqual(validateVaultMasterKey(first), buf);
});

test('vault-auto: validateVaultMasterKey отклоняет неверные ключи без раскрытия значения', () => {
  const good = generateVaultMasterKey();
  const bad = [
    '',
    'short-secret-key-0123456789',
    `${good}A`,
    good.slice(0, 42),
    `${good}==`,
    `+${good.slice(1)}`,
    `/${good.slice(1)}`,
    `${good.slice(0, 20)} ${good.slice(21)}`,
    Buffer.alloc(31, 7),
    Buffer.alloc(33, 7),
    null,
    undefined,
    42,
    {},
    ['x'],
  ];
  for (const value of bad) {
    assert.throws(() => validateVaultMasterKey(value), (err) => {
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, 'VAULT_KEY_INVALID');
      if (typeof value === 'string' && value.length > 8) {
        assert.ok(!err.message.includes(value), 'ошибка не должна содержать значение ключа');
      }
      return true;
    });
  }
  // 43 'A' — валидный base64url из 32 байт
  assert.equal(validateVaultMasterKey('A'.repeat(43)).length, 32);
});

/* -------------------------------------------------------------------------- */
/* Шифрование v2                                                               */
/* -------------------------------------------------------------------------- */

test('vault-auto: шифрование и расшифровка ключом (roundtrip), конверт v2 без пароля/scrypt', () => {
  const key = generateVaultMasterKey();
  const data = { ...sampleData(), nested: { list: [1, 'два', { three: true }], flag: false } };
  const envelope = encryptVaultWithKey(data, key);

  assert.deepEqual(Object.keys(envelope), ['version', 'cipher', 'nonce', 'tag', 'ciphertext']);
  assert.equal(AUTO_VAULT_FORMAT_VERSION, 2);
  assert.equal(AUTO_VAULT_CIPHER, 'aes-256-gcm');
  assert.equal(AUTO_VAULT_AAD, 'byokdock:vault:v2');
  assert.equal(envelope.version, 2);
  assert.equal(envelope.cipher, 'aes-256-gcm');
  assert.equal(Buffer.from(envelope.nonce, 'base64').length, 12);
  assert.equal(Buffer.from(envelope.tag, 'base64').length, 16);
  assert.ok(Buffer.from(envelope.ciphertext, 'base64').length > 0);
  for (const field of ['kdf', 'salt', 'purpose', 'password']) {
    assert.equal(field in envelope, false, `в конверте v2 не должно быть поля ${field}`);
  }

  assert.deepEqual(decryptVaultWithKey(envelope, key), data);
  // Ключ в виде Buffer тоже подходит
  assert.deepEqual(decryptVaultWithKey(envelope, Buffer.from(key, 'base64url')), data);

  // Ключ и открытые данные не видны в сериализованном конверте
  const text = serializeAutoVault(envelope);
  assert.ok(!text.includes(key));
  assert.ok(!text.includes(SECRET));
  assert.ok(!text.includes('"keys"'));
});

test('vault-auto: каждый раз новый nonce и шифротекст; nonce можно зафиксировать в options', () => {
  const key = generateVaultMasterKey();
  const data = sampleData();
  const first = encryptVaultWithKey(data, key);
  const second = encryptVaultWithKey(data, key);
  assert.notEqual(first.nonce, second.nonce);
  assert.notEqual(first.ciphertext, second.ciphertext);
  assert.notEqual(first.tag, second.tag);
  assert.deepEqual(decryptVaultWithKey(second, key), data);

  const fixed = Buffer.alloc(12, 9);
  const a = encryptVaultWithKey(data, key, { nonce: fixed });
  const b = encryptVaultWithKey(data, key, { nonce: fixed.toString('base64') });
  assert.equal(a.nonce, fixed.toString('base64'));
  assert.equal(a.nonce, b.nonce);
  assert.equal(a.ciphertext, b.ciphertext);
  assert.equal(a.tag, b.tag);

  expectVaultError(() => encryptVaultWithKey(data, key, { nonce: Buffer.alloc(11) }), 'VAULT_INVALID');
  expectVaultError(() => encryptVaultWithKey(data, key, { nonce: 'not-a-nonce' }), 'VAULT_INVALID');
  expectVaultError(() => encryptVaultWithKey(data, key, { nonce: 'AAAAAAAAAAAAAAA!' }), 'VAULT_INVALID');
});

test('vault-auto: неверный ключ и подмена полей отклоняются без раскрытия данных', () => {
  const key = generateVaultMasterKey();
  const wrong = generateVaultMasterKey();
  const envelope = encryptVaultWithKey(sampleData(), key);

  assert.throws(() => decryptVaultWithKey(envelope, wrong), (err) => {
    assert.ok(err instanceof VaultError);
    assert.equal(err.code, 'VAULT_DECRYPT_FAILED');
    assert.ok(!err.message.includes(wrong));
    assert.ok(!err.message.includes(key));
    assert.ok(!err.message.includes(SECRET));
    return true;
  });

  for (const field of ['ciphertext', 'tag', 'nonce']) {
    const tampered = clone(envelope);
    tampered[field] = flipByte(tampered[field]);
    expectVaultError(() => decryptVaultWithKey(tampered, key), 'VAULT_DECRYPT_FAILED');
  }

  const wrongVersion = clone(envelope);
  wrongVersion.version = 3;
  expectVaultError(() => decryptVaultWithKey(wrongVersion, key), 'VAULT_UNSUPPORTED_VERSION');

  const legacyVersion = clone(envelope);
  legacyVersion.version = 1;
  expectVaultError(() => decryptVaultWithKey(legacyVersion, key), 'VAULT_UNSUPPORTED_VERSION');

  const wrongCipher = clone(envelope);
  wrongCipher.cipher = 'aes-256-cbc';
  expectVaultError(() => decryptVaultWithKey(wrongCipher, key), 'VAULT_INVALID');

  // Лишние поля (в том числе legacy-поля kdf/salt) в v2 запрещены
  expectVaultError(() => decryptVaultWithKey({ ...clone(envelope), kdf: { name: 'scrypt' } }, key), 'VAULT_INVALID');
  expectVaultError(() => decryptVaultWithKey({ ...clone(envelope), purpose: 'byokdock-provider-keys' }, key), 'VAULT_INVALID');

  const shortTag = clone(envelope);
  shortTag.tag = Buffer.alloc(8, 1).toString('base64');
  expectVaultError(() => decryptVaultWithKey(shortTag, key), 'VAULT_INVALID');

  const missingNonce = clone(envelope);
  delete missingNonce.nonce;
  expectVaultError(() => decryptVaultWithKey(missingNonce, key), 'VAULT_INVALID');

  expectVaultError(() => decryptVaultWithKey(null, key), 'VAULT_INVALID');
  expectVaultError(() => decryptVaultWithKey([], key), 'VAULT_INVALID');

  expectVaultError(() => decryptVaultWithKey(envelope, 'bad-key'), 'VAULT_KEY_INVALID');
  expectVaultError(() => encryptVaultWithKey(sampleData(), 'bad-key'), 'VAULT_KEY_INVALID');
  expectVaultError(() => decryptVaultWithKey(envelope, Buffer.alloc(16)), 'VAULT_KEY_INVALID');
});

test('vault-auto: конверт v2 расшифровывается сырым AES-256-GCM с AAD byokdock:vault:v2', () => {
  const key = generateVaultMasterKey();
  const data = sampleData();
  const envelope = encryptVaultWithKey(data, key);
  const keyBuf = Buffer.from(key, 'base64url');
  assert.equal(keyBuf.length, 32);

  // Проверка формата для другой платформы (Swift/Windows): стандартный base64,
  // nonce 12 байт, tag 16 байт, AAD 'byokdock:vault:v2', без пароля/scrypt.
  const decipher = crypto.createDecipheriv(AUTO_VAULT_CIPHER, keyBuf, Buffer.from(envelope.nonce, 'base64'), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from('byokdock:vault:v2', 'utf8'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ]);
  assert.deepEqual(JSON.parse(plaintext.toString('utf8')), data);

  // Шифротекст с AAD другой версии не принимается
  const nonce = Buffer.alloc(12, 5);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from('byokdock:vault:v1', 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(data), 'utf8')), cipher.final()]);
  const wrongAad = {
    version: 2,
    cipher: 'aes-256-gcm',
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
  expectVaultError(() => decryptVaultWithKey(wrongAad, key), 'VAULT_DECRYPT_FAILED');
});

test('vault-auto: defaultExecFileSync — настоящий execFileSync с массивом аргументов (без shell)', () => {
  // Безопасная проверка: несуществующая утилита даёт ENOENT, runner не бросает
  // ничего постороннего и не запускает shell.
  assert.throws(
    () => defaultExecFileSync('byokdock-definitely-not-a-command', [], { encoding: 'utf8' }),
    (err) => err && err.code === 'ENOENT',
  );
});

test('vault-auto: v1 и v2 несовместимы по формату; пустые данные, null и undefined', () => {
  const key = generateVaultMasterKey();
  const auto = encryptVaultWithKey(emptyVaultData(), key);
  assert.deepEqual(decryptVaultWithKey(auto, key), emptyVaultData());

  const legacy = encryptVault(sampleData(), LEGACY_PASSWORD);
  expectVaultError(() => decryptVaultWithKey(legacy, key), 'VAULT_UNSUPPORTED_VERSION');
  assert.throws(
    () => decryptVault(auto, LEGACY_PASSWORD),
    (err) => err instanceof VaultError && err.code === 'VAULT_UNSUPPORTED_VERSION',
  );
  assert.equal(decryptVault(legacy, LEGACY_PASSWORD).keys.mock, SECRET);

  expectVaultError(() => encryptVaultWithKey(undefined, key), 'VAULT_INVALID');
  const circular = {};
  circular.self = circular;
  expectVaultError(() => encryptVaultWithKey(circular, key), 'VAULT_INVALID');
  assert.equal(decryptVaultWithKey(encryptVaultWithKey(null, key), key), null);
  assert.deepEqual(decryptVaultWithKey(encryptVaultWithKey('строка', key), key), 'строка');
});

/* -------------------------------------------------------------------------- */
/* Сериализация и строгий разбор                                               */
/* -------------------------------------------------------------------------- */

test('vault-auto: serializeAutoVault / parseAutoVault — roundtrip и фиксированный порядок полей', () => {
  const key = generateVaultMasterKey();
  const envelope = encryptVaultWithKey(sampleData(), key);
  const text = serializeAutoVault(envelope);

  assert.ok(text.endsWith('\n'));
  assert.equal(text.split('\n')[0], '{');
  assert.ok(text.includes('  "version": 2,'));
  assert.deepEqual(Object.keys(JSON.parse(text)), ['version', 'cipher', 'nonce', 'tag', 'ciphertext']);
  assert.deepEqual(parseAutoVault(text), envelope);
  assert.deepEqual(parseAutoVault(Buffer.from(text, 'utf8')), envelope);
  assert.deepEqual(validateAutoVaultEnvelope(envelope), envelope);
  assert.deepEqual(parseAutoVault(serializeAutoVault(encryptVaultWithKey(emptyVaultData(), key))).cipher, 'aes-256-gcm');
});

test('vault-auto: parseAutoVault и serializeAutoVault строго отклоняют повреждённые конверты', () => {
  const key = generateVaultMasterKey();
  const envelope = encryptVaultWithKey(sampleData(), key);
  const bad = (mutate) => {
    const copy = clone(envelope);
    mutate(copy);
    return JSON.stringify(copy);
  };

  expectVaultError(() => parseAutoVault('not json'), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault('[]'), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault('"строка"'), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault('null'), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(null), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(42), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault({}), 'VAULT_INVALID');

  // legacy v1 через parseAutoVault не проходит по версии
  expectVaultError(() => parseAutoVault(JSON.stringify(encryptVault(sampleData(), LEGACY_PASSWORD))), 'VAULT_UNSUPPORTED_VERSION');

  expectVaultError(() => parseAutoVault(bad((e) => { delete e.version; })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { e.version = 3; })), 'VAULT_UNSUPPORTED_VERSION');
  expectVaultError(() => parseAutoVault(bad((e) => { e.version = '2'; })), 'VAULT_UNSUPPORTED_VERSION');
  expectVaultError(() => parseAutoVault(bad((e) => { delete e.cipher; })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { e.cipher = 'aes-256-cbc'; })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { delete e.nonce; })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { delete e.tag; })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { delete e.ciphertext; })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { e.nonce = Buffer.alloc(11).toString('base64'); })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { e.nonce = Buffer.alloc(33).toString('base64'); })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { e.tag = Buffer.alloc(8).toString('base64'); })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { e.ciphertext = ''; })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { e.extra = 'x'; })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { e.purpose = 'byokdock-provider-keys'; })), 'VAULT_INVALID');
  // Неканонический base64: младшие биты последнего символа не нулевые
  expectVaultError(() => parseAutoVault(bad((e) => { e.tag = `${'A'.repeat(21)}B==`; })), 'VAULT_INVALID');
  // Пробелы/переводы строк внутри base64
  expectVaultError(() => parseAutoVault(bad((e) => { e.nonce = `${e.nonce.slice(0, 15)} ${e.nonce.slice(16)}`; })), 'VAULT_INVALID');
  expectVaultError(() => parseAutoVault(bad((e) => { e.tag = `${e.tag.slice(0, 21)}\n${e.tag.slice(21)}`; })), 'VAULT_INVALID');

  expectVaultError(() => serializeAutoVault({ ...envelope, version: 3 }), 'VAULT_UNSUPPORTED_VERSION');
  expectVaultError(() => serializeAutoVault({ ...envelope, extra: 1 }), 'VAULT_INVALID');
  expectVaultError(() => serializeAutoVault(null), 'VAULT_INVALID');
  assert.throws(() => serializeAutoVault('строка'), VaultError);
});

/* -------------------------------------------------------------------------- */
/* Файл vault.enc                                                              */
/* -------------------------------------------------------------------------- */

test('vault-auto: запись/чтение файла 0600, без открытого текста, новый nonce при перезаписи', () => {
  const dir = makeTempHome('byokdock-vault-auto-');
  const file = path.join(dir, 'vault.enc');
  const key = generateVaultMasterKey();
  try {
    const envelope = writeAutoVaultFile(file, sampleData(), key);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readAutoVaultFile(file, key), sampleData());

    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(SECRET));
    assert.ok(!text.includes(OTHER_SECRET));
    assert.ok(!text.includes(key));
    assert.equal(JSON.parse(text).version, 2);
    assert.deepEqual(JSON.parse(text), envelope);
    assert.deepEqual(fs.readdirSync(dir), ['vault.enc'], 'временных файлов не осталось');

    const before = fs.readFileSync(file);
    writeAutoVaultFile(file, sampleData(), key);
    const after = fs.readFileSync(file);
    assert.ok(!before.equals(after), 'новый nonce даёт новый файл');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readAutoVaultFile(file, key), sampleData());
  } finally {
    removeDir(dir);
  }
});

test('vault-auto: неверный ключ/повреждение при чтении не меняют файл', () => {
  const dir = makeTempHome('byokdock-vault-auto-');
  const file = path.join(dir, 'vault.enc');
  const key = generateVaultMasterKey();
  try {
    writeAutoVaultFile(file, sampleData(), key);
    const before = fs.readFileSync(file);

    expectVaultError(() => readAutoVaultFile(file, generateVaultMasterKey()), 'VAULT_DECRYPT_FAILED');
    assert.ok(before.equals(fs.readFileSync(file)));

    fs.writeFileSync(file, '{"version":2,');
    expectVaultError(() => readAutoVaultFile(file, key), 'VAULT_INVALID');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"version":2,');

    const tampered = clone(JSON.parse(before.toString('utf8')));
    tampered.tag = flipByte(tampered.tag);
    fs.writeFileSync(file, JSON.stringify(tampered));
    expectVaultError(() => readAutoVaultFile(file, key), 'VAULT_DECRYPT_FAILED');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), tampered);

    fs.unlinkSync(file);
    expectVaultError(() => readAutoVaultFile(file, key), 'VAULT_NOT_FOUND');
  } finally {
    removeDir(dir);
  }
});

/* -------------------------------------------------------------------------- */
/* openAutoVault: новый vault и повторное открытие                             */
/* -------------------------------------------------------------------------- */

test('vault-auto: новый vault создаётся без пароля, ключ уходит в адаптер', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  try {
    const result = openAutoVault({ home, adapter });
    assert.deepEqual(Object.keys(result).sort(), ['data', 'masterKeyCreated', 'migrated', 'vaultFile']);
    assert.deepEqual(result.data, emptyVaultData());
    assert.equal(result.migrated, false);
    assert.equal(result.masterKeyCreated, true);
    assert.equal(result.vaultFile, path.join(home, 'vault.enc'));

    assert.equal(adapter.setCalls.length, 1);
    assert.equal(adapter.getCalls, 1);
    const storedKey = adapter.value;
    assert.equal(storedKey, adapter.setCalls[0]);
    assert.match(storedKey, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(validateVaultMasterKey(storedKey).length, 32);

    const file = path.join(home, 'vault.enc');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(home).mode & 0o777, 0o700);
    const text = fs.readFileSync(file, 'utf8');
    const envelope = JSON.parse(text);
    assert.equal(envelope.version, 2);
    assert.equal(envelope.cipher, 'aes-256-gcm');
    assert.ok(!text.includes(storedKey), 'мастер-ключ не пишется в vault.enc');
    assert.ok(!text.includes('"keys"'));
    assert.deepEqual(decryptVaultWithKey(envelope, storedKey), emptyVaultData());
    assert.ok(!JSON.stringify(result).includes(storedKey), 'мастер-ключ не возвращается в результате');
  } finally {
    removeDir(home);
  }
});

test('vault-auto: повторное открытие v2 без пароля не создаёт новый ключ', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  try {
    const first = openAutoVault({ home, adapter });
    const storedKey = adapter.value;
    const file = path.join(home, 'vault.enc');
    const before = fs.readFileSync(file);

    const second = openAutoVault({ home, adapter });
    assert.deepEqual(second.data, first.data);
    assert.equal(second.migrated, false);
    assert.equal(second.masterKeyCreated, false);
    assert.equal(second.vaultFile, file);
    assert.equal(adapter.value, storedKey);
    assert.equal(adapter.setCalls.length, 1);
    assert.equal(adapter.getCalls, 2);
    assert.ok(before.equals(fs.readFileSync(file)), 'открытие не меняет файл');

    const data = sampleData();
    const saved = saveAutoVault({ home, data, adapter });
    assert.equal(saved.vaultFile, file);
    assert.ok(!JSON.stringify(saved).includes(storedKey));
    const third = openAutoVault({ home, adapter });
    assert.deepEqual(third.data, data);
    assert.equal(third.masterKeyCreated, false);
    assert.equal(third.migrated, false);
  } finally {
    removeDir(home);
  }
});

test('vault-auto: ключ уже в адаптере, а vault.enc нет — пустое хранилище с этим ключом', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const existingKey = generateVaultMasterKey();
  const adapter = new MemoryKeychain(existingKey);
  try {
    const result = openAutoVault({ home, adapter });
    assert.deepEqual(result.data, emptyVaultData());
    assert.equal(result.masterKeyCreated, false);
    assert.equal(result.migrated, false);
    assert.equal(adapter.setCalls.length, 0, 'существующий ключ не перезаписывается');
    assert.equal(adapter.value, existingKey);
    const envelope = JSON.parse(fs.readFileSync(path.join(home, 'vault.enc'), 'utf8'));
    assert.deepEqual(decryptVaultWithKey(envelope, existingKey), emptyVaultData());
  } finally {
    removeDir(home);
  }
});

test('vault-auto: v2 без ключа в адаптере — KEY_MISSING; чужой/битый ключ не открывает', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  try {
    openAutoVault({ home, adapter });
    const file = path.join(home, 'vault.enc');
    const before = fs.readFileSync(file);
    const goodKey = adapter.value;

    const empty = new MemoryKeychain();
    assert.throws(() => openAutoVault({ home, adapter: empty }), (err) => {
      assert.ok(err instanceof KeychainAdapterError);
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, 'KEY_MISSING');
      assert.ok(!err.message.includes(goodKey));
      return true;
    });
    assert.equal(empty.getCalls, 1);
    assert.equal(empty.setCalls.length, 0);
    assert.ok(before.equals(fs.readFileSync(file)));

    const foreign = new MemoryKeychain(generateVaultMasterKey());
    assert.throws(() => openAutoVault({ home, adapter: foreign }), (err) => {
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, 'VAULT_DECRYPT_FAILED');
      assert.ok(!err.message.includes(foreign.value));
      return true;
    });
    assert.ok(before.equals(fs.readFileSync(file)));

    const broken = new MemoryKeychain('not-a-master-key');
    expectVaultError(() => openAutoVault({ home, adapter: broken }), 'VAULT_KEY_INVALID');
    assert.ok(before.equals(fs.readFileSync(file)));

    expectVaultError(() => saveAutoVault({ home, data: sampleData(), adapter: empty }), 'KEY_MISSING');
    assert.ok(before.equals(fs.readFileSync(file)));
  } finally {
    removeDir(home);
  }
});

test('vault-auto: без адаптера или с неполным адаптером — KeychainAdapterError, файлы не создаются', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  try {
    expectKeychainError(() => openAutoVault({ home }), 'KEYCHAIN_ADAPTER_INVALID');
    expectKeychainError(() => openAutoVault({ home, adapter: {} }), 'KEYCHAIN_ADAPTER_INVALID');
    expectKeychainError(() => openAutoVault({ home, adapter: { get() { return null; } } }), 'KEYCHAIN_ADAPTER_INVALID');
    expectKeychainError(() => saveAutoVault({ home, data: sampleData(), adapter: null }), 'KEYCHAIN_ADAPTER_INVALID');
    assert.equal(fs.existsSync(path.join(home, 'vault.enc')), false);

    const failing = new MemoryKeychain();
    failing.throwOnGet = new Error('сырой текст ошибки с секретом');
    assert.throws(() => openAutoVault({ home, adapter: failing }), (err) => {
      assert.ok(err instanceof KeychainAdapterError);
      assert.equal(err.code, 'KEYCHAIN_READ_FAILED');
      assert.ok(!err.message.includes('сырой текст'));
      return true;
    });
    assert.equal(fs.existsSync(path.join(home, 'vault.enc')), false);
    assert.equal(failing.setCalls.length, 0);

    // Адаптер вернул не строку
    expectKeychainError(() => openAutoVault({ home, adapter: { get: () => 123, set() {} } }), 'KEYCHAIN_READ_FAILED');

    const leaky = {
      get: () => null,
      set: (value) => {
        throw new Error(`не удалось сохранить ${value}`);
      },
    };
    assert.throws(() => openAutoVault({ home, adapter: leaky }), (err) => {
      assert.ok(err instanceof KeychainAdapterError);
      assert.equal(err.code, 'KEYCHAIN_WRITE_FAILED');
      assert.ok(!err.message.includes('не удалось сохранить'));
      return true;
    });
    assert.equal(fs.existsSync(path.join(home, 'vault.enc')), false);

    expectVaultError(() => openAutoVault({ adapter: new MemoryKeychain() }), 'VAULT_INVALID');
    expectVaultError(() => openAutoVault({ home: '   ', adapter: new MemoryKeychain() }), 'VAULT_INVALID');
  } finally {
    removeDir(home);
  }
});

/* -------------------------------------------------------------------------- */
/* saveAutoVault                                                               */
/* -------------------------------------------------------------------------- */

test('vault-auto: saveAutoVault перешифровывает с новым nonce, без ключа — ошибка и файл не меняется', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  const empty = new MemoryKeychain();
  try {
    openAutoVault({ home, adapter });
    const file = path.join(home, 'vault.enc');
    const before = fs.readFileSync(file);
    const data = { version: 1, keys: { mock: SECRET }, extra: { note: 'необязательное поле' } };

    const saved = saveAutoVault({ home, data, adapter });
    assert.equal(saved.vaultFile, file);
    assert.equal(saved.envelope.version, 2);
    assert.deepEqual(Object.keys(saved).sort(), ['envelope', 'vaultFile']);
    const after = fs.readFileSync(file);
    assert.ok(!before.equals(after));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!after.toString('utf8').includes(SECRET));
    assert.deepEqual(openAutoVault({ home, adapter }).data, data);
    assert.equal(adapter.setCalls.length, 1, 'save не создаёт новый ключ');

    expectVaultError(() => saveAutoVault({ home, data: sampleData(), adapter: empty }), 'KEY_MISSING');
    assert.ok(after.equals(fs.readFileSync(file)));

    // Несериализуемые данные не доходят до записи
    expectVaultError(() => saveAutoVault({ home, data: undefined, adapter }), 'VAULT_INVALID');
    assert.ok(after.equals(fs.readFileSync(file)));

    // Новый каталог: с ключом в адаптере файл создаётся, без ключа — нет
    const fresh = path.join(home, 'fresh');
    expectVaultError(() => saveAutoVault({ home: fresh, data, adapter: empty }), 'KEY_MISSING');
    assert.equal(fs.existsSync(path.join(fresh, 'vault.enc')), false);
    const fresh2 = path.join(home, 'fresh2');
    saveAutoVault({ home: fresh2, data, adapter });
    assert.equal(fs.statSync(path.join(fresh2, 'vault.enc')).mode & 0o777, 0o600);
    assert.deepEqual(openAutoVault({ home: fresh2, adapter }).data, data);
  } finally {
    removeDir(home);
  }
});

/* -------------------------------------------------------------------------- */
/* Миграция legacy v1 -> v2                                                    */
/* -------------------------------------------------------------------------- */

test('vault-auto: миграция legacy v1 с паролем — v2, резервная копия 0600, пароль больше не нужен', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  const file = path.join(home, 'vault.enc');
  const data = { version: 1, keys: { mock: SECRET, other: OTHER_SECRET } };
  try {
    const legacyBytes = writeLegacyVault(home, data);
    assert.equal(JSON.parse(legacyBytes.toString('utf8')).version, 1);

    const fixedNow = Date.parse('2026-12-28T22:30:45.123Z');
    const result = openAutoVault({
      home,
      adapter,
      legacyPassword: LEGACY_PASSWORD,
      now: () => fixedNow,
    });
    assert.deepEqual(Object.keys(result).sort(), ['data', 'masterKeyCreated', 'migrated', 'vaultFile']);
    assert.deepEqual(result.data, data);
    assert.equal(result.migrated, true);
    assert.equal(result.masterKeyCreated, true);
    assert.equal(result.vaultFile, file);

    // Ключ создан и лежит в адаптере; в результате его нет
    assert.equal(adapter.setCalls.length, 1);
    const storedKey = adapter.value;
    assert.equal(storedKey, adapter.setCalls[0]);
    assert.match(storedKey, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(validateVaultMasterKey(storedKey).length, 32);
    assert.ok(!JSON.stringify(result).includes(storedKey));

    // Новый файл — v2, 0600, без открытого текста, пароля и ключа
    const newText = fs.readFileSync(file, 'utf8');
    const envelope = JSON.parse(newText);
    assert.equal(envelope.version, 2);
    assert.equal(envelope.cipher, 'aes-256-gcm');
    assert.deepEqual(Object.keys(envelope), ['version', 'cipher', 'nonce', 'tag', 'ciphertext']);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!newText.includes(SECRET));
    assert.ok(!newText.includes(OTHER_SECRET));
    assert.ok(!newText.includes(storedKey));
    assert.ok(!newText.includes(LEGACY_PASSWORD));
    assert.deepEqual(decryptVaultWithKey(envelope, storedKey), data);

    // Резервная копия: имя с timestamp, 0600, точные байты старого v1
    const backups = backupFiles(home);
    assert.deepEqual(backups, ['vault.enc.pre-v2-2026-12-28T22-30-45-123Z']);
    const backupFile = path.join(home, backups[0]);
    assert.equal(fs.statSync(backupFile).mode & 0o777, 0o600);
    const backupBytes = fs.readFileSync(backupFile);
    assert.ok(backupBytes.equals(legacyBytes), 'резервная копия — точные байты старого файла');
    const backupEnvelope = JSON.parse(backupBytes.toString('utf8'));
    assert.equal(backupEnvelope.version, 1);
    assert.deepEqual(decryptVault(backupEnvelope, LEGACY_PASSWORD), data);
    assert.ok(!backupBytes.toString('utf8').includes(storedKey));

    // Новую версию старым паролем не открыть
    assert.throws(
      () => decryptVault(envelope, LEGACY_PASSWORD),
      (err) => err instanceof VaultError && err.code === 'VAULT_UNSUPPORTED_VERSION',
    );

    // Повторное открытие без пароля
    const reopened = openAutoVault({ home, adapter });
    assert.deepEqual(reopened.data, data);
    assert.equal(reopened.migrated, false);
    assert.equal(reopened.masterKeyCreated, false);
    assert.equal(adapter.setCalls.length, 1);
    assert.deepEqual(backupFiles(home), backups, 'повторное открытие не плодит резервные копии');

    // Сохранение после миграции работает без пароля
    const updated = { version: 1, keys: { mock: SECRET, other: OTHER_SECRET, added: '«redacted:sk-…»' } };
    saveAutoVault({ home, data: updated, adapter });
    assert.deepEqual(openAutoVault({ home, adapter }).data, updated);
  } finally {
    removeDir(home);
  }
});

test('vault-auto: миграция без пароля — MIGRATION_PASSWORD_REQUIRED, файл и адаптер не тронуты', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  const file = path.join(home, 'vault.enc');
  try {
    const legacyBytes = writeLegacyVault(home);
    for (const legacyPassword of [undefined, null, '', 0, {}]) {
      assert.throws(() => openAutoVault({ home, adapter, legacyPassword }), (err) => {
        assert.ok(err instanceof VaultError);
        assert.equal(err.code, 'MIGRATION_PASSWORD_REQUIRED');
        return true;
      });
    }
    assert.ok(legacyBytes.equals(fs.readFileSync(file)));
    assert.deepEqual(backupFiles(home), []);
    assert.equal(adapter.getCalls, 0);
    assert.equal(adapter.setCalls.length, 0);
    assert.equal(adapter.value, null);
  } finally {
    removeDir(home);
  }
});

test('vault-auto: неверный legacyPassword не портит файл и не создаёт ключ', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  const file = path.join(home, 'vault.enc');
  try {
    const legacyBytes = writeLegacyVault(home);
    assert.throws(() => openAutoVault({ home, adapter, legacyPassword: 'wrong password' }), (err) => {
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, 'VAULT_DECRYPT_FAILED');
      assert.ok(!err.message.includes('wrong password'));
      return true;
    });
    assert.ok(legacyBytes.equals(fs.readFileSync(file)), 'файл не изменился');
    assert.deepEqual(backupFiles(home), []);
    assert.equal(adapter.getCalls, 0);
    assert.equal(adapter.setCalls.length, 0);
    assert.equal(adapter.value, null);
    // Старый пароль по-прежнему открывает файл
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.version, 1);
    assert.deepEqual(decryptVault(raw, LEGACY_PASSWORD).keys, sampleData().keys);
  } finally {
    removeDir(home);
  }
});

test('vault-auto: миграция переиспользует ключ, уже лежащий в адаптере (прерванная миграция)', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const existingKey = generateVaultMasterKey();
  const adapter = new MemoryKeychain(existingKey);
  const file = path.join(home, 'vault.enc');
  try {
    writeLegacyVault(home, sampleData());
    const result = openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD });
    assert.equal(result.migrated, true);
    assert.equal(result.masterKeyCreated, false);
    assert.equal(adapter.value, existingKey);
    assert.equal(adapter.setCalls.length, 0, 'существующий ключ не перезаписывается');
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(envelope.version, 2);
    assert.deepEqual(decryptVaultWithKey(envelope, existingKey), result.data);
    assert.equal(backupFiles(home).length, 1);
    assert.deepEqual(openAutoVault({ home, adapter }).data, sampleData());
  } finally {
    removeDir(home);
  }
});

test('vault-auto: сбой adapter.set при миграции оставляет legacy vault.enc нетронутым', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  adapter.throwOnSet = new KeychainAdapterError('Тестовая ошибка записи в связку', 'KEYCHAIN_WRITE_FAILED');
  const file = path.join(home, 'vault.enc');
  try {
    const legacyBytes = writeLegacyVault(home);
    expectKeychainError(() => openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD }), 'KEYCHAIN_WRITE_FAILED');
    assert.ok(legacyBytes.equals(fs.readFileSync(file)), 'vault.enc всё ещё старый v1');
    assert.equal(adapter.value, null);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1);

    // После сбоя миграцию можно повторить тем же паролем
    adapter.throwOnSet = null;
    const retried = openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD });
    assert.equal(retried.migrated, true);
    assert.equal(retried.masterKeyCreated, true);
    assert.deepEqual(retried.data, sampleData());
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
    assert.deepEqual(openAutoVault({ home, adapter }).data, sampleData());
  } finally {
    removeDir(home);
  }
});

test('vault-auto: резервная копия не перезаписывает существующий файл с тем же именем', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  const now = () => Date.parse('2026-12-28T22:30:45.123Z');
  try {
    const legacyBytes = writeLegacyVault(home);
    const taken = path.join(home, 'vault.enc.pre-v2-2026-12-28T22-30-45-123Z');
    fs.writeFileSync(taken, 'прежняя копия', { mode: 0o600 });

    const result = openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD, now });
    assert.equal(result.migrated, true);
    assert.equal(fs.readFileSync(taken, 'utf8'), 'прежняя копия', 'старая копия не перезаписана');
    const backups = backupFiles(home);
    assert.deepEqual(backups, [
      'vault.enc.pre-v2-2026-12-28T22-30-45-123Z',
      'vault.enc.pre-v2-2026-12-28T22-30-45-123Z-1',
    ]);
    const fresh = path.join(home, backups[1]);
    assert.ok(fs.readFileSync(fresh).equals(legacyBytes));
    assert.equal(fs.statSync(fresh).mode & 0o777, 0o600);
  } finally {
    removeDir(home);
  }
});

test('vault-auto: now принимает функцию, Date, число и ISO-строку', () => {
  const stamp = '2026-12-28T22-30-45-123Z';
  const variants = [
    () => Date.parse('2026-12-28T22:30:45.123Z'),
    new Date('2026-12-28T22:30:45.123Z'),
    Date.parse('2026-12-28T22:30:45.123Z'),
    '2026-12-28T22:30:45.123Z',
  ];
  for (const now of variants) {
    const home = makeTempHome('byokdock-vault-auto-');
    try {
      writeLegacyVault(home);
      const result = openAutoVault({ home, adapter: new MemoryKeychain(), legacyPassword: LEGACY_PASSWORD, now });
      assert.equal(result.migrated, true);
      assert.deepEqual(backupFiles(home), [`vault.enc.pre-v2-${stamp}`]);
    } finally {
      removeDir(home);
    }
  }
});

test('vault-auto: повреждённый/неподдерживаемый vault.enc не трогается и не мигрирует', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  const file = path.join(home, 'vault.enc');
  try {
    // Битый JSON
    fs.writeFileSync(file, '{"version":1,');
    expectVaultError(() => openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD }), 'VAULT_INVALID');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"version":1,');
    assert.equal(adapter.getCalls, 0);

    // Версия 3
    fs.writeFileSync(file, JSON.stringify({ version: 3, ciphertext: 'AAAA' }));
    expectVaultError(() => openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD }), 'VAULT_UNSUPPORTED_VERSION');
    assert.deepEqual(backupFiles(home), []);
    assert.equal(adapter.setCalls.length, 0);

    // Массив вместо объекта
    fs.writeFileSync(file, '[]');
    expectVaultError(() => openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD }), 'VAULT_INVALID');
    assert.equal(fs.readFileSync(file, 'utf8'), '[]');

    // Похоже на v1, но структура не legacy-конверта
    fs.writeFileSync(file, JSON.stringify({ version: 1, purpose: 'wrong', cipher: 'aes-256-gcm' }));
    const broken = fs.readFileSync(file);
    expectVaultError(() => openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD }), 'VAULT_INVALID');
    assert.ok(broken.equals(fs.readFileSync(file)));
    assert.deepEqual(backupFiles(home), []);
    assert.equal(adapter.setCalls.length, 0);
  } finally {
    removeDir(home);
  }
});

test('vault-auto: неверный ключ в адаптере при legacy-vault — VAULT_KEY_INVALID, файл не тронут', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain('мусор-вместо-ключа');
  const file = path.join(home, 'vault.enc');
  try {
    const legacyBytes = writeLegacyVault(home);
    expectVaultError(() => openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD }), 'VAULT_KEY_INVALID');
    assert.ok(legacyBytes.equals(fs.readFileSync(file)));
    assert.deepEqual(backupFiles(home), []);
    assert.equal(adapter.setCalls.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1);
  } finally {
    removeDir(home);
  }
});

test('vault-auto: мастер-ключ не возвращается в публичных результатах и не попадает в ошибки', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  const adapter = new MemoryKeychain();
  try {
    const opened = openAutoVault({ home, adapter });
    const masterKey = adapter.value;
    assert.ok(!JSON.stringify(opened).includes(masterKey));

    const saved = saveAutoVault({ home, data: { version: 1, keys: { mock: SECRET } }, adapter });
    assert.ok(!JSON.stringify(saved).includes(masterKey));
    assert.ok(!fs.readFileSync(path.join(home, 'vault.enc'), 'utf8').includes(masterKey));

    const other = new MemoryKeychain();
    try {
      openAutoVault({ home, adapter: other });
      assert.fail('должна быть ошибка KEY_MISSING');
    } catch (err) {
      assert.equal(err.code, 'KEY_MISSING');
      assert.ok(!err.message.includes(masterKey));
      assert.ok(!String(err.stack).includes(masterKey));
    }

    const foreign = new MemoryKeychain(generateVaultMasterKey());
    try {
      openAutoVault({ home, adapter: foreign });
      assert.fail('должна быть ошибка расшифровки');
    } catch (err) {
      assert.equal(err.code, 'VAULT_DECRYPT_FAILED');
      assert.ok(!err.message.includes(masterKey));
      assert.ok(!err.message.includes(foreign.value));
    }
  } finally {
    removeDir(home);
  }
});

/* -------------------------------------------------------------------------- */
/* commandKeychainAdapter (моки runner'а)                                      */
/* -------------------------------------------------------------------------- */

test('vault-auto: commandKeychainAdapter macOS — security find/add/delete без shell', () => {
  const calls = [];
  const runner = (file, args, options) => {
    calls.push({ file, args, options });
    if (args[0] === 'find-generic-password') return 'MOCK-SECRET\n';
    return '';
  };
  const adapter = commandKeychainAdapter({ platform: 'darwin', runner });
  assert.equal(typeof adapter.get, 'function');
  assert.equal(typeof adapter.set, 'function');
  assert.equal(typeof adapter.delete, 'function');

  assert.equal(adapter.get(), 'MOCK-SECRET');
  assert.equal(calls[0].file, 'security');
  assert.ok(Array.isArray(calls[0].args));
  assert.deepEqual(calls[0].args, ['find-generic-password', '-s', 'byokdock-vault', '-a', 'master-key', '-w']);
  assert.equal(calls[0].options.encoding, 'utf8');
  assert.equal(calls[0].options.shell, undefined);
  assert.ok(calls[0].options.timeout > 0);

  assert.equal(adapter.set('MOCK-SECRET'), undefined);
  assert.equal(calls[1].file, 'security');
  assert.deepEqual(calls[1].args, [
    'add-generic-password',
    '-U',
    '-s',
    'byokdock-vault',
    '-a',
    'master-key',
    '-w',
    'MOCK-SECRET',
  ]);

  adapter.delete();
  assert.equal(calls[2].file, 'security');
  assert.deepEqual(calls[2].args, ['delete-generic-password', '-s', 'byokdock-vault', '-a', 'master-key']);

  // Свои сервис и аккаунт
  const customCalls = [];
  const custom = commandKeychainAdapter({
    platform: 'darwin',
    service: 'ru.byokdock.app',
    account: 'vault-master-key',
    runner: (file, args, options) => {
      customCalls.push({ file, args, options });
      return '';
    },
  });
  custom.get();
  assert.deepEqual(customCalls[0].args, [
    'find-generic-password',
    '-s',
    'ru.byokdock.app',
    '-a',
    'vault-master-key',
    '-w',
  ]);

  // Пустой вывод find — ключа нет
  const emptyGet = commandKeychainAdapter({ platform: 'darwin', runner: () => '\n' });
  assert.equal(emptyGet.get(), null);

  // runner вида spawnSync ({ stdout })
  const objectRunner = commandKeychainAdapter({ platform: 'darwin', runner: () => ({ stdout: 'OBJ-SECRET\n' }) });
  assert.equal(objectRunner.get(), 'OBJ-SECRET');
});

test('vault-auto: commandKeychainAdapter macOS — «не найдено» даёт null, сбои не раскрывают значение', () => {
  const notFound = toolFailure(44, {
    stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
  });
  const missing = commandKeychainAdapter({ platform: 'darwin', runner: () => { throw notFound; } });
  assert.equal(missing.get(), null);
  assert.equal(missing.delete(), undefined, 'удаление отсутствующего элемента — не ошибка');

  const legacyNotFound = commandKeychainAdapter({
    platform: 'darwin',
    runner: () => { throw toolFailure(1, { stderr: 'The specified item could not be found in the keychain.' }); },
  });
  assert.equal(legacyNotFound.get(), null);

  // Ошибка runner'а содержит командную строку со значением — наружу не попадает
  const secret = 'SUPER-SECRET-MASTER-KEY';
  const setFail = commandKeychainAdapter({
    platform: 'darwin',
    runner: () => {
      throw toolFailure(36, {
        stderr: 'errSecInteractionNotAllowed',
        command: `security add-generic-password -U -s byokdock-vault -a master-key -w ${secret}`,
      });
    },
  });
  assert.throws(() => setFail.set(secret), (err) => {
    assert.ok(err instanceof KeychainAdapterError);
    assert.equal(err.code, 'KEYCHAIN_WRITE_FAILED');
    assert.ok(!err.message.includes(secret));
    assert.ok(!err.message.includes('Command failed'));
    assert.ok(!err.message.includes('errSecInteractionNotAllowed'));
    return true;
  });

  const readFail = commandKeychainAdapter({ platform: 'darwin', runner: () => { throw toolFailure(36); } });
  expectKeychainError(() => readFail.get(), 'KEYCHAIN_READ_FAILED');
  const deleteFail = commandKeychainAdapter({ platform: 'darwin', runner: () => { throw toolFailure(36); } });
  expectKeychainError(() => deleteFail.delete(), 'KEYCHAIN_DELETE_FAILED');

  const noTool = commandKeychainAdapter({
    platform: 'darwin',
    runner: () => { throw toolFailure(null, { code: 'ENOENT' }); },
  });
  assert.throws(() => noTool.get(), (err) => {
    assert.ok(err instanceof KeychainAdapterError);
    assert.equal(err.code, 'KEYCHAIN_UNAVAILABLE');
    assert.match(err.message, /security/);
    return true;
  });

  const slow = commandKeychainAdapter({
    platform: 'darwin',
    runner: () => { throw toolFailure(null, { code: 'ETIMEDOUT' }); },
  });
  expectKeychainError(() => slow.get(), 'KEYCHAIN_TIMEOUT');
});

test('vault-auto: адаптер не принимает пустые/многострочные значения и не вызывает runner', () => {
  let calls = 0;
  const runner = () => {
    calls += 1;
    return '';
  };
  for (const platform of ['darwin', 'linux']) {
    const adapter = commandKeychainAdapter({ platform, runner });
    for (const value of ['', 'a\nb', 'a\rb', 'a\0b', null, undefined, 42, 'x'.repeat(5000)]) {
      expectKeychainError(() => adapter.set(value), 'KEYCHAIN_BAD_VALUE');
    }
  }
  assert.equal(calls, 0);

  expectKeychainError(() => commandKeychainAdapter({ platform: 'darwin', service: '', runner }), 'KEYCHAIN_INVALID_ARGUMENT');
  expectKeychainError(() => commandKeychainAdapter({ platform: 'linux', account: 'a\nb', runner }), 'KEYCHAIN_INVALID_ARGUMENT');
  expectKeychainError(() => commandKeychainAdapter({ platform: 'darwin', runner: 'not-a-function' }), 'KEYCHAIN_INVALID_ARGUMENT');
  assert.equal(calls, 0);
});

test('vault-auto: commandKeychainAdapter Linux — secret-tool, значение через stdin, не в аргументах', () => {
  const calls = [];
  const runner = (file, args, options) => {
    calls.push({ file, args, options });
    if (args[0] === 'lookup') return 'LINUX-SECRET\n';
    return '';
  };
  const adapter = commandKeychainAdapter({ platform: 'linux', runner });

  assert.equal(adapter.get(), 'LINUX-SECRET');
  assert.equal(calls[0].file, 'secret-tool');
  assert.ok(Array.isArray(calls[0].args));
  assert.deepEqual(calls[0].args, ['lookup', 'service', 'byokdock-vault', 'account', 'master-key']);
  assert.equal(calls[0].options.shell, undefined);
  assert.equal(calls[0].options.encoding, 'utf8');

  assert.equal(adapter.set('LINUX-SECRET'), undefined);
  assert.equal(calls[1].file, 'secret-tool');
  assert.deepEqual(calls[1].args, [
    'store',
    '--label=BYOK Dock vault master key',
    'service',
    'byokdock-vault',
    'account',
    'master-key',
  ]);
  assert.equal(calls[1].options.input, 'LINUX-SECRET');
  assert.ok(!calls[1].args.includes('LINUX-SECRET'), 'значение не попадает в аргументы командной строки');
  assert.ok(!JSON.stringify(calls[1].args).includes('LINUX-SECRET'));
  assert.deepEqual(calls[1].options.stdio, ['pipe', 'pipe', 'pipe']);

  adapter.delete();
  assert.deepEqual(calls[2].args, ['clear', 'service', 'byokdock-vault', 'account', 'master-key']);
});

test('vault-auto: commandKeychainAdapter Linux — отсутствие секрета, недоступный keyring и сбои', () => {
  const empty = commandKeychainAdapter({ platform: 'linux', runner: () => { throw toolFailure(1, {}); } });
  assert.equal(empty.get(), null);
  assert.equal(empty.delete(), undefined);

  const noSecret = commandKeychainAdapter({
    platform: 'linux',
    runner: () => { throw toolFailure(1, { stderr: 'No such secret' }); },
  });
  assert.equal(noSecret.get(), null);

  // D-Bus/keyring недоступен — KEYCHAIN_UNAVAILABLE (вызывающий код уходит на пароль)
  const noKeyring = commandKeychainAdapter({
    platform: 'linux',
    runner: () => { throw toolFailure(1, { stderr: 'Cannot autolaunch D-Bus without X11 $DISPLAY' }); },
  });
  assert.throws(() => noKeyring.get(), (err) => {
    assert.ok(err instanceof KeychainAdapterError);
    assert.equal(err.code, 'KEYCHAIN_UNAVAILABLE');
    return true;
  });

  const secret = 'LINUX-SECRET-VALUE';
  const setFail = commandKeychainAdapter({
    platform: 'linux',
    runner: () => {
      throw toolFailure(1, { stderr: 'some failure', command: `secret-tool store ... input ${secret}` });
    },
  });
  assert.throws(() => setFail.set(secret), (err) => {
    assert.ok(err instanceof KeychainAdapterError);
    assert.equal(err.code, 'KEYCHAIN_WRITE_FAILED');
    assert.ok(!err.message.includes(secret));
    return true;
  });

  const noTool = commandKeychainAdapter({
    platform: 'linux',
    runner: () => { throw toolFailure(null, { code: 'ENOENT' }); },
  });
  assert.throws(() => noTool.get(), (err) => {
    assert.ok(err instanceof KeychainAdapterError);
    assert.equal(err.code, 'KEYCHAIN_UNAVAILABLE');
    assert.match(err.message, /secret-tool/);
    return true;
  });

  const otherFailure = commandKeychainAdapter({
    platform: 'linux',
    runner: () => { throw toolFailure(1, { stderr: 'something broke' }); },
  });
  expectKeychainError(() => otherFailure.get(), 'KEYCHAIN_READ_FAILED');
});

test('vault-auto: commandKeychainAdapter для win32 и других платформ возвращает null', () => {
  let calls = 0;
  const runner = () => {
    calls += 1;
    return '';
  };
  for (const platform of ['win32', 'freebsd', 'aix', 'sunos', 'android', 'cygwin']) {
    assert.equal(commandKeychainAdapter({ platform, runner }), null);
  }
  assert.equal(calls, 0);
  // Без runner тоже не падает и не трогает систему
  assert.equal(commandKeychainAdapter({ platform: 'win32' }), null);
});

test('vault-auto: openAutoVault + commandKeychainAdapter(darwin, мок security) — миграция и повторное открытие', () => {
  const home = makeTempHome('byokdock-vault-auto-');
  let stored = null;
  const calls = [];
  const runner = (file, args, options) => {
    calls.push({ file, args, options });
    if (args[0] === 'find-generic-password') {
      if (stored === null) throw toolFailure(44, { stderr: 'The specified item could not be found in the keychain.' });
      return `${stored}\n`;
    }
    if (args[0] === 'add-generic-password') {
      stored = args[args.length - 1];
      return '';
    }
    if (args[0] === 'delete-generic-password') {
      if (stored === null) throw toolFailure(44, {});
      stored = null;
      return '';
    }
    throw new Error('unexpected command');
  };
  const adapter = commandKeychainAdapter({ platform: 'darwin', runner });
  try {
    writeLegacyVault(home, sampleData());
    const migrated = openAutoVault({ home, adapter, legacyPassword: LEGACY_PASSWORD });
    assert.equal(migrated.migrated, true);
    assert.equal(migrated.masterKeyCreated, true);
    assert.ok(stored, 'ключ сохранён в мок-связку');
    assert.match(stored, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(fs.readdirSync(home).filter((name) => name.startsWith('vault.enc.pre-v2-')).length, 1);

    const reopened = openAutoVault({ home, adapter });
    assert.deepEqual(reopened.data, sampleData());
    assert.equal(reopened.migrated, false);
    assert.equal(reopened.masterKeyCreated, false);

    const saved = saveAutoVault({ home, data: emptyVaultData(), adapter });
    assert.equal(saved.envelope.version, 2);
    assert.deepEqual(openAutoVault({ home, adapter }).data, emptyVaultData());

    // Значение мастера передаётся только в -w у security (ограничение macOS);
    // в find/delete и в текст ошибок оно не попадает.
    const setCalls = calls.filter((call) => call.args[0] === 'add-generic-password');
    assert.equal(setCalls.length, 1);
    assert.equal(setCalls[0].args[setCalls[0].args.length - 1], stored);
    for (const call of calls.filter((item) => item.args[0] !== 'add-generic-password')) {
      assert.ok(!call.args.includes(stored));
    }
  } finally {
    removeDir(home);
  }
});

test('vault-auto: адаптер и openAutoVault ничего не пишут в консоль', () => {
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const logged = [];
  for (const name of Object.keys(original)) {
    console[name] = (...args) => {
      logged.push([name, ...args]);
    };
  }
  const home = makeTempHome('byokdock-vault-auto-');
  try {
    const runner = (file, args, options) => {
      if (args[0] === 'find-generic-password' || args[0] === 'lookup') throw toolFailure(44, {});
      return '';
    };
    const keychain = commandKeychainAdapter({ platform: 'darwin', runner });
    assert.equal(keychain.get(), null);
    keychain.set('NO-LOG-SECRET');
    keychain.delete();

    const mem = new MemoryKeychain();
    openAutoVault({ home, adapter: mem });
    saveAutoVault({ home, data: sampleData(), adapter: mem });

    assert.equal(logged.length, 0);
    assert.ok(!JSON.stringify(logged).includes('NO-LOG-SECRET'));
    assert.ok(!JSON.stringify(logged).includes(mem.value));
  } finally {
    Object.assign(console, original);
    removeDir(home);
  }
});
