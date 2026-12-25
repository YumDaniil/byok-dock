import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempHome, removeDir } from './helpers.mjs';
import { TeamStore } from '../src/team.mjs';
import { VoteStore } from '../src/vote-store.mjs';
import { SyncEngine } from '../src/sync-engine.mjs';
import { ensureHome, saveConfig, vaultPath, configPath } from '../src/config.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { writeVaultFile, readVaultFile, vaultKeys } from '../src/vault.mjs';

const PASSWORD = 'shared-vault-password-42';
const PASSWORD_B = 'other-vault-password-77';

function initHome(home, keys = {}) {
  ensureHome(home);
  saveConfig(home, {
    version: '0.9.0',
    createdAt: new Date().toISOString(),
    ...createHubKeyRecord(generateHubKey()),
    modelDisplayMode: 'plain',
    providers: Object.fromEntries(Object.keys(keys).map((alias) => [alias, {
      alias, baseUrl: 'https://example.com/v1', models: ['m1'], createdAt: new Date().toISOString(),
    }])),
  });
  writeVaultFile(vaultPath(home), { version: 1, keys }, PASSWORD);
  return new TeamStore({ home, deviceName: path.basename(home) });
}

function readKeys(home, password = PASSWORD) {
  return vaultKeys(readVaultFile(vaultPath(home), password));
}

function readProviders(home) {
  return Object.keys(JSON.parse(fs.readFileSync(configPath(home), 'utf8')).providers || {});
}

function writeKeys(home, keys, password = PASSWORD) {
  writeVaultFile(vaultPath(home), { version: 1, keys }, password);
}

function linkB(storeA, storeB) {
  const team = storeA.getTeam();
  const owner = storeA.publicDevice();
  storeB.acceptPairing({
    teamInfo: { id: team.id, label: team.label, name: team.name, ownerDeviceId: team.ownerDeviceId, createdAt: team.createdAt },
    main: { ...owner, platform: owner.platform },
    ownRole: 'main',
  });
  storeA.addPairedDevice({ device: storeB.publicDevice(), role: 'main', pin: 'e'.repeat(64), address: { host: '127.0.0.1', port: 8788 } });
}

test('v0.9 sync: union добавлений в обе стороны; пароль и открытые ключи не попадают в пакет/статус', () => {
  const homeA = makeTempHome('byokdock-sync-a-');
  const homeB = makeTempHome('byokdock-sync-b-');
  try {
    const storeA = initHome(homeA, { a: 'sk-aaa-secret-111' });
    storeA.createTeam({ label: 'команда', name: 'Дом' });
    const storeB = new TeamStore({ home: homeB, deviceName: 'B' });
    linkB(storeA, storeB);
    ensureHome(homeB);
    saveConfig(homeB, {
      version: '0.9.0', createdAt: new Date().toISOString(), ...createHubKeyRecord(generateHubKey()),
      modelDisplayMode: 'plain', providers: { b: { alias: 'b', baseUrl: 'https://example.com/v1', models: ['m2'], createdAt: new Date().toISOString() } },
    });
    writeVaultFile(vaultPath(homeB), { version: 1, keys: { b: 'sk-bbb-secret-222' } }, PASSWORD);
    const idA = storeA.ensureIdentity().deviceId;
    const idB = storeB.ensureIdentity().deviceId;
    const syncA = new SyncEngine({ home: homeA, teamStore: storeA, password: PASSWORD });
    const syncB = new SyncEngine({ home: homeB, teamStore: storeB, password: PASSWORD });
    syncA.setVoteChecker(() => false);
    syncB.setVoteChecker(() => false);

    const pkgA = syncA.exportPackage();
    const pkgJson = JSON.stringify(pkgA);
    assert.equal(pkgJson.includes(PASSWORD), false);
    assert.equal(pkgJson.includes('sk-aaa-secret-111'), false);
    assert.equal(pkgJson.includes('sk-bbb-secret-222'), false);
    assert.equal(JSON.stringify(syncA.publicStatus()).includes('sk-'), false);

    // A → B: B получает ключ a, сохраняет свой b.
    const sumB = syncB.applyPackage(pkgA, { actorId: idA });
    assert.deepEqual(sumB.added, ['provider:a']);
    assert.deepEqual(readKeys(homeB), { b: 'sk-bbb-secret-222', a: 'sk-aaa-secret-111' });
    assert.deepEqual(readProviders(homeB).sort(), ['a', 'b']);
    // B → A: A получает ключ b.
    const sumA = syncA.applyPackage(syncB.exportPackage(), { actorId: idB });
    assert.deepEqual(sumA.added, ['provider:b']);
    assert.deepEqual(readKeys(homeA), { a: 'sk-aaa-secret-111', b: 'sk-bbb-secret-222' });
    assert.deepEqual(readProviders(homeA).sort(), ['a', 'b']);
    assert.equal(syncA.publicStatus().conflicts.length, 0);

    // Повторный обмен тем же содержимым — без конфликтов и дублей.
    const again = syncA.applyPackage(syncB.exportPackage(), { actorId: idB });
    assert.equal(again.added.length + again.updated.length + again.conflicts.length, 0);
    // Файлы 0600, открытых секретов нет на диске синхронизации.
    const docFile = path.join(homeA, 'sync-vault.json');
    assert.equal(fs.statSync(docFile).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(docFile, 'utf8').includes('sk-aaa-secret-111'), false);
    assert.equal(fs.readFileSync(docFile, 'utf8').includes(PASSWORD), false);
  } finally {
    removeDir(homeA);
    removeDir(homeB);
  }
});

test('v0.9 sync: одинаковый ключ на двух устройствах не конфликт; разные — конфликт без перезаписи', () => {
  const homeA = makeTempHome('byokdock-sync-c-');
  const homeB = makeTempHome('byokdock-sync-d-');
  try {
    const storeA = initHome(homeA, { same: 'sk-same-000' });
    storeA.createTeam({ label: 'связка' });
    const storeB = new TeamStore({ home: homeB, deviceName: 'B' });
    linkB(storeA, storeB);
    ensureHome(homeB);
    saveConfig(homeB, {
      version: '0.9.0', createdAt: new Date().toISOString(), ...createHubKeyRecord(generateHubKey()),
      modelDisplayMode: 'plain', providers: { same: { alias: 'same', baseUrl: 'https://example.com/v1', models: ['m1'], createdAt: new Date().toISOString() } },
    });
    writeVaultFile(vaultPath(homeB), { version: 1, keys: { same: 'sk-same-000' } }, PASSWORD);
    const syncA = new SyncEngine({ home: homeA, teamStore: storeA, password: PASSWORD });
    const syncB = new SyncEngine({ home: homeB, teamStore: storeB, password: PASSWORD });
    syncA.setVoteChecker(() => false);
    syncB.setVoteChecker(() => false);

    // Одинаковое значение (разные nonce) → не конфликт.
    const same = syncB.applyPackage(syncA.exportPackage(), { actorId: storeA.ensureIdentity().deviceId });
    assert.equal(same.conflicts.length, 0);
    assert.equal(syncB.publicStatus().conflicts.length, 0);

    // Разные значения с тем же alias → конфликт, локальный ключ не перезаписан.
    const dataB = readVaultFile(vaultPath(homeB), PASSWORD);
    dataB.keys.same = 'sk-other-999';
    writeVaultFile(vaultPath(homeB), dataB, PASSWORD);
    // Локальное изменение фиксируется в документе синхронизации (новая версия).
    syncB.exportPackage();
    const conflict = syncB.applyPackage(syncA.exportPackage(), { actorId: storeA.ensureIdentity().deviceId });
    assert.deepEqual(conflict.conflicts, ['provider:same']);
    assert.equal(readKeys(homeB).same, 'sk-other-999');
    const status = syncB.publicStatus();
    assert.equal(status.conflicts.length, 1);
    assert.equal(status.conflicts[0].alias, 'same');
    assert.equal(status.conflicts[0].reason, 'different-secret');
    assert.equal(JSON.stringify(status).includes('sk-'), false);

    // Разрешение конфликта: оставить локальный — конфликт уходит.
    syncB.resolveConflict({ id: 'provider:same', choice: 'local' });
    assert.equal(syncB.publicStatus().conflicts.length, 0);

    // Снова конфликт и применение удалённой версии.
    syncB.applyPackage(syncA.exportPackage(), { actorId: storeA.ensureIdentity().deviceId });
    assert.equal(syncB.publicStatus().conflicts.length, 1);
    syncB.resolveConflict({ id: 'provider:same', choice: 'remote' });
    assert.equal(syncB.publicStatus().conflicts.length, 0);
    assert.equal(readKeys(homeB).same, 'sk-same-000');
    // После применения удалённой версии документ согласован (без конфликтов).
    assert.equal(syncB.publicStatus().conflicts.length, 0);
    assert.equal(syncB.exportPackage().doc.records['provider:same'].version >= 1, true);
  } finally {
    removeDir(homeA);
    removeDir(homeB);
  }
});

test('v0.9 sync: удаление только через прошедшее голосование; поддельный tombstone игнорируется', () => {
  const homeA = makeTempHome('byokdock-sync-e-');
  const homeB = makeTempHome('byokdock-sync-f-');
  try {
    const storeA = initHome(homeA, { dead: 'sk-dead-000', alive: 'sk-alive-111' });
    storeA.createTeam({ label: 'команда', name: 'Дом' });
    const idA = storeA.ensureIdentity().deviceId;
    const storeB = new TeamStore({ home: homeB, deviceName: 'B' });
    linkB(storeA, storeB);
    // B — второе устройство; отзываем фиктивное main? Его нет: linkB добавил B как main.
    const idB = storeB.ensureIdentity().deviceId;
    ensureHome(homeB);
    saveConfig(homeB, {
      version: '0.9.0', createdAt: new Date().toISOString(), ...createHubKeyRecord(generateHubKey()),
      modelDisplayMode: 'plain', providers: {},
    });
    writeVaultFile(vaultPath(homeB), { version: 1, keys: {} }, PASSWORD);

    const votesA = new VoteStore({ home: homeA, teamStore: storeA });
    const votesB = new VoteStore({ home: homeB, teamStore: storeB });
    const syncA = new SyncEngine({ home: homeA, teamStore: storeA, password: PASSWORD });
    const syncB = new SyncEngine({ home: homeB, teamStore: storeB, password: PASSWORD });
    syncA.setVoteChecker((voteId, info) => votesA.isPassed(voteId, info));
    syncB.setVoteChecker((voteId, info) => votesB.isPassed(voteId, info));
    votesA.setDeletionHandler((p) => {
      syncA.deleteProvider(p.keyId, { voteId: p.id, deletedBy: idA });
      return true;
    });

    // Сначала union: B получает оба ключа.
    syncB.applyPackage(syncA.exportPackage(), { actorId: idA });
    assert.deepEqual(readKeys(homeB), { dead: 'sk-dead-000', alive: 'sk-alive-111' });

    // Поддельный tombstone без голосования игнорируется.
    const fakeTomb = {
      schemaVersion: 2, purpose: 'byokdock-sync-vault', teamId: storeA.getTeam().id, senderDeviceId: null,
      doc: { kdf: { name: 'scrypt', N: 65536, r: 8, p: 1, keyLen: 32 }, verifier: syncB.exportPackage().doc.verifier, records: {}, tombstones: { 'provider:dead': { voteId: 'vote_00000000deadbeef', deletedAt: new Date().toISOString(), deletedBy: idA } } },
    };
    const fakeSum = syncB.applyPackage(fakeTomb, { actorId: null });
    assert.deepEqual(fakeSum.ignoredDeletions, ['provider:dead']);
    assert.equal(Object.hasOwn(readKeys(homeB), 'dead'), true);

    // Голосование: владелец начинает, B голосует «Да» (через снимок), владелец «Да» → passed → удаление на A.
    const proposal = votesA.startProposal({ keyKind: 'provider', keyId: 'dead', keyLabel: 'dead', actorId: idA });
    votesB.applySync(votesA.buildSyncPayload(), { actorId: idA });
    votesB.vote({ proposalId: proposal.id, choice: 'yes', actorId: idB });
    votesA.applySync(votesB.buildSyncPayload(), { actorId: idB });
    assert.equal(votesA.publicProposal(proposal.id).status, 'open');
    const final = votesA.vote({ proposalId: proposal.id, choice: 'yes', actorId: idA });
    assert.equal(final.status, 'passed');
    assert.equal(final.applied, true);
    assert.equal(Object.hasOwn(readKeys(homeA), 'dead'), false);
    assert.deepEqual(readProviders(homeA), ['alive']);
    const statusA = syncA.publicStatus();
    assert.equal(statusA.tombstones.length, 1);
    assert.equal(statusA.tombstones[0].alias, 'dead');

    // B получает пакет с tombstone + голоса уже passed → удаляет и у себя.
    // Сначала голосование (B ещё не знает, что итог passed у A).
    votesB.applySync(votesA.buildSyncPayload(), { actorId: idA });
    assert.equal(votesB.isPassed(proposal.id, { keyKind: 'provider', keyId: 'dead' }), true);
    const sum = syncB.applyPackage(syncA.exportPackage(), { actorId: idA });
    assert.deepEqual(sum.deletions, ['provider:dead']);
    assert.equal(Object.hasOwn(readKeys(homeB), 'dead'), false);
    assert.equal(Object.hasOwn(readKeys(homeB), 'alive'), true);
    assert.deepEqual(readProviders(homeB), ['alive']);

    // Живой ключ не тронут.
    assert.equal(readKeys(homeA).alive, 'sk-alive-111');
  } finally {
    removeDir(homeA);
    removeDir(homeB);
  }
});

test('v0.9 sync: неверный пароль отклоняется без перезаписи; устройство без пароля объединяет blob и применяет после ввода', () => {
  const homeA = makeTempHome('byokdock-sync-g-');
  const homeB = makeTempHome('byokdock-sync-h-');
  try {
    const storeA = initHome(homeA, { a: 'sk-aaa-000' });
    storeA.createTeam({ label: 'связка' });
    const storeB = new TeamStore({ home: homeB, deviceName: 'B' });
    linkB(storeA, storeB);
    ensureHome(homeB);
    saveConfig(homeB, {
      version: '0.9.0', createdAt: new Date().toISOString(), ...createHubKeyRecord(generateHubKey()),
      modelDisplayMode: 'plain', providers: {},
    });
    writeVaultFile(vaultPath(homeB), { version: 1, keys: { own: 'sk-own-222' } }, PASSWORD_B);

    const syncA = new SyncEngine({ home: homeA, teamStore: storeA, password: PASSWORD });
    const syncB = new SyncEngine({ home: homeB, teamStore: storeB, password: PASSWORD_B });
    syncA.setVoteChecker(() => false);
    syncB.setVoteChecker(() => false);
    const err = (() => {
      try {
        syncB.applyPackage(syncA.exportPackage(), { actorId: storeA.ensureIdentity().deviceId });
        return null;
      } catch (e) {
        return e;
      }
    })();
    assert.equal(err.code, 'SYNC_WRONG_PASSWORD');
    assert.deepEqual(readKeys(homeB, PASSWORD_B), { own: 'sk-own-222' });
    assert.equal(syncB.publicStatus().conflicts.length, 0);

    // Устройство без пароля: пакет A (parser разбирает шифрованный blob) добавляет запись в документ.
    const homeC = makeTempHome('byokdock-sync-i-');
    try {
      const storeC = new TeamStore({ home: homeC, deviceName: 'C' });
      storeC.acceptPairing({
        teamInfo: { id: storeA.getTeam().id, label: storeA.getTeam().label, name: storeA.getTeam().name, ownerDeviceId: storeA.getTeam().ownerDeviceId, createdAt: storeA.getTeam().createdAt },
        main: { ...storeA.publicDevice(), platform: storeA.publicDevice().platform },
        ownRole: 'main',
      });
      const syncC = new SyncEngine({ home: homeC, teamStore: storeC, password: null });
      syncC.setVoteChecker(() => false);
      const sum = syncC.applyPackage(syncA.exportPackage(), { actorId: storeA.ensureIdentity().deviceId });
      assert.deepEqual(sum.added, ['provider:a']);
      assert.equal(syncC.publicStatus().records.length, 1);
      assert.equal(syncC.publicStatus().hasPassword, false);
      // Ввести пароль (vault ещё не создан у C) → запись применится при наличии vault.
      ensureHome(homeC);
      saveConfig(homeC, {
        version: '0.9.0', createdAt: new Date().toISOString(), ...createHubKeyRecord(generateHubKey()),
        modelDisplayMode: 'plain', providers: {},
      });
      writeVaultFile(vaultPath(homeC), { version: 1, keys: {} }, PASSWORD);
      syncC.setPassword(PASSWORD);
      syncC.refreshFromLocal();
      assert.deepEqual(readKeys(homeC), { a: 'sk-aaa-000' });
    } finally {
      removeDir(homeC);
    }
  } finally {
    removeDir(homeA);
    removeDir(homeB);
  }
});

test('v0.9 sync: пакет от другой команды и повреждённые данные отклоняются', () => {
  const homeA = makeTempHome('byokdock-sync-j-');
  const homeB = makeTempHome('byokdock-sync-k-');
  try {
    const storeA = initHome(homeA, { a: 'sk-aaa-000' });
    storeA.createTeam({ label: 'связка' });
    const storeB = new TeamStore({ home: homeB, deviceName: 'B' });
    linkB(storeA, storeB);
    const syncA = new SyncEngine({ home: homeA, teamStore: storeA, password: PASSWORD });
    const syncB = new SyncEngine({ home: homeB, teamStore: storeB, password: PASSWORD });
    syncA.setVoteChecker(() => false);
    syncB.setVoteChecker(() => false);
    const pkg = syncA.exportPackage();
    assert.throws(() => syncB.applyPackage({ ...pkg, teamId: 'team_ffffffffffffffff' }, { actorId: null }), (e) => e.code === 'SYNC_MISMATCH');
    assert.throws(() => syncB.applyPackage({ ...pkg, schemaVersion: 99 }, { actorId: null }), (e) => e.code === 'SYNC_UNSUPPORTED');
    assert.throws(() => syncB.applyPackage({ ...pkg, senderDeviceId: 'dev_ffffffffffffffff' }, { actorId: storeA.ensureIdentity().deviceId }), (e) => e.code === 'SYNC_MISMATCH');
    assert.throws(() => syncB.applyPackage(null, { actorId: null }), (e) => e.code === 'SYNC_INVALID');
  } finally {
    removeDir(homeA);
    removeDir(homeB);
  }
});
