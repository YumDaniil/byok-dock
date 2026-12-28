import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  VaultError,
  decryptVault,
  emptyVaultData,
  encryptVault,
  readVaultFile,
  serializeVault,
  vaultKeys,
  writeVaultFile,
} from '../src/vault.mjs';
import { makeTempHome, removeDir } from './helpers.mjs';

const PASSWORD = 'correct horse батарея staple';
const SECRET = 'sk-test-SECRET-key-0123456789';

function sampleData() {
  return { version: 1, keys: { mock: SECRET, other: 'sk-other-secret-value' } };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function flipByte(b64) {
  const buf = Buffer.from(b64, 'base64');
  buf[0] ^= 0x01;
  return buf.toString('base64');
}

test('vault: шифрование и расшифровка (roundtrip)', () => {
  const data = sampleData();
  const envelope = encryptVault(data, PASSWORD);
  assert.equal(envelope.version, 1);
  assert.equal(envelope.cipher, 'aes-256-gcm');
  assert.equal(envelope.purpose, 'byokdock-provider-keys');
  assert.equal(envelope.kdf.name, 'scrypt');
  assert.equal(Buffer.from(envelope.salt, 'base64').length, 16);
  assert.equal(Buffer.from(envelope.nonce, 'base64').length, 12);
  assert.equal(Buffer.from(envelope.tag, 'base64').length, 16);
  const decoded = decryptVault(envelope, PASSWORD);
  assert.deepEqual(decoded, data);
  assert.deepEqual(vaultKeys(decoded), data.keys);
});

test('vault: в файле нет открытого текста ключей и пароля', () => {
  const data = sampleData();
  const envelope = encryptVault(data, PASSWORD);
  const serialized = serializeVault(envelope);
  assert.ok(!serialized.includes(SECRET));
  assert.ok(!serialized.includes('sk-other-secret-value'));
  assert.ok(!serialized.includes(PASSWORD));
  assert.ok(!serialized.includes('"keys"'));
});

test('vault: каждый раз новый nonce и новый шифротекст', () => {
  const data = sampleData();
  const first = encryptVault(data, PASSWORD);
  const second = encryptVault(data, PASSWORD);
  assert.notEqual(first.nonce, second.nonce);
  assert.notEqual(first.ciphertext, second.ciphertext);
  assert.notEqual(first.tag, second.tag);
  assert.deepEqual(decryptVault(second, PASSWORD), data);
});

test('vault: неверная парольная фраза — отказ без раскрытия данных', () => {
  const envelope = encryptVault(sampleData(), PASSWORD);
  assert.throws(
    () => decryptVault(envelope, 'wrong password'),
    (err) => {
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, 'VAULT_DECRYPT_FAILED');
      assert.ok(!err.message.includes('wrong password'));
      assert.ok(!err.message.includes(SECRET));
      return true;
    },
  );
});

test('vault: подмена ciphertext, tag, nonce и salt обнаруживается', () => {
  const envelope = encryptVault(sampleData(), PASSWORD);
  for (const field of ['ciphertext', 'tag', 'nonce', 'salt']) {
    const tampered = clone(envelope);
    tampered[field] = flipByte(tampered[field]);
    assert.throws(() => decryptVault(tampered, PASSWORD), VaultError, `поле ${field} должно ломать расшифровку`);
  }
  // Повреждённый base64/неверная длина
  const badTag = clone(envelope);
  badTag.tag = Buffer.alloc(8).toString('base64');
  assert.throws(() => decryptVault(badTag, PASSWORD), VaultError);
});

test('vault: подмена версии/назначения отклоняется (AAD и формат)', () => {
  const envelope = encryptVault(sampleData(), PASSWORD);

  const wrongPurpose = clone(envelope);
  wrongPurpose.purpose = 'something-else';
  assert.throws(() => decryptVault(wrongPurpose, PASSWORD), VaultError);

  const wrongVersion = clone(envelope);
  wrongVersion.version = 2;
  assert.throws(() => decryptVault(wrongVersion, PASSWORD), /Неподдерживаемая версия/);

  const wrongCipher = clone(envelope);
  wrongCipher.cipher = 'aes-256-cbc';
  assert.throws(() => decryptVault(wrongCipher, PASSWORD), VaultError);

  const garbage = clone(envelope);
  garbage.kdf = { name: 'scrypt', N: 1, r: 8, p: 1, keyLen: 32 };
  assert.throws(() => decryptVault(garbage, PASSWORD), VaultError);
});

test('vault: пустая парольная фраза и пустые данные', () => {
  assert.throws(() => encryptVault(emptyVaultData(), ''), VaultError);
  const envelope = encryptVault(emptyVaultData(), PASSWORD);
  assert.deepEqual(decryptVault(envelope, PASSWORD), emptyVaultData());
});

test('vault: файл 0600, ошибка расшифровки не меняет файл', () => {
  const dir = makeTempHome('byokdock-vault-');
  const file = path.join(dir, 'vault.enc');
  try {
    writeVaultFile(file, sampleData(), PASSWORD);
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.deepEqual(readVaultFile(file, PASSWORD), sampleData());

    const before = fs.readFileSync(file);
    assert.throws(() => readVaultFile(file, 'wrong password'), VaultError);
    const after = fs.readFileSync(file);
    assert.ok(before.equals(after), 'файл не должен меняться при ошибке расшифровки');
    assert.ok(!after.toString('utf8').includes(SECRET));

    // Перезапись тем же паролем даёт новый nonce
    writeVaultFile(file, sampleData(), PASSWORD);
    const rewritten = fs.readFileSync(file);
    assert.ok(!rewritten.equals(before));
    assert.deepEqual(readVaultFile(file, PASSWORD), sampleData());
  } finally {
    removeDir(dir);
  }
});

test('vault: повреждённый файл не перезаписывается', () => {
  const dir = makeTempHome('byokdock-vault-');
  const file = path.join(dir, 'vault.enc');
  try {
    writeVaultFile(file, sampleData(), PASSWORD);
    fs.writeFileSync(file, '{"version":1,"purpose":"broken"');
    const before = fs.readFileSync(file);
    assert.throws(() => readVaultFile(file, PASSWORD), VaultError);
    assert.ok(before.equals(fs.readFileSync(file)));
  } finally {
    removeDir(dir);
  }
});
