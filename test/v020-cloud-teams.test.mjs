import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { startCloudServer } from '../sync-server/server.mjs';
import { CloudClient } from '../src/cloud-client.mjs';
import { TeamStore } from '../src/team.mjs';
import { TeamKeyStore } from '../src/team-keys.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { VoteStore } from '../src/vote-store.mjs';
import { LimitsStore } from '../src/usage-limits.mjs';
import {
  CloudTeamSync,
  buildTeamPackage,
  applyTeamPackage,
  deriveTeamKey,
  encryptTeamPackage,
  decryptTeamPackage,
} from '../src/cloud-teams.mjs';
import { makeTempHome, removeDir } from './helpers.mjs';

const NOW_MS = Date.parse('2026-12-28T12:00:00.000Z');
const CLOUD_TEAM_ID = 'team_1234567890abcdef';
const SHARED_KEY = crypto.createHash('sha256').update('byokdock-test-shared-team-key').digest('base64');

function makeClock(start = NOW_MS) {
  let value = start;
  const fn = () => value;
  fn.advance = (ms) => { value += ms; };
  fn.set = (ms) => { value = ms; };
  return fn;
}

function pairTwoDevices(homeA, homeB, clockA, clockB, name = 'Семья') {
  const teamStoreA = new TeamStore({ home: homeA, now: clockA });
  const idA = teamStoreA.ensureIdentity();
  const team = teamStoreA.createTeam({ label: 'команда', name });
  const teamStoreB = new TeamStore({ home: homeB, now: clockB });
  const idB = teamStoreB.ensureIdentity();
  teamStoreB.acceptPairing({
    teamInfo: {
      id: team.id,
      label: 'команда',
      name,
      ownerDeviceId: idA.deviceId,
      remoteDeviceId: null,
      createdAt: team.createdAt,
    },
    main: {
      deviceId: idA.deviceId,
      name: idA.name,
      publicKey: idA.publicKey,
      platform: idA.platform,
    },
    ownRole: 'main',
  });
  teamStoreA.addPairedDevice({
    device: {
      deviceId: idB.deviceId,
      name: idB.name,
      publicKey: idB.publicKey,
      platform: idB.platform,
    },
    role: 'main',
    teamId: team.id,
  });
  return { teamStoreA, teamStoreB, idA, idB, teamId: team.id, team };
}

function storesFor(home, teamStore, clock) {
  return {
    teamKeys: new TeamKeyStore({ home, teamStore, now: clock }),
    voteStore: new VoteStore({ home, teamStore, now: clock }),
    limitsStore: new LimitsStore({ home, now: clock }),
  };
}

function readHomeText(home) {
  const parts = [];
  for (const name of fs.readdirSync(home)) {
    const file = path.join(home, name);
    if (fs.statSync(file).isFile()) {
      try { parts.push(fs.readFileSync(file, 'utf8')); } catch { /* ignore */ }
    }
  }
  return parts.join('\n');
}

test('cloud teams v0.20: пакет команды содержит метаданные/хеши, шифруется AES-256-GCM и не несёт сырых ключей', () => {
  const homeA = makeTempHome('byokdock-ct-unit-a-');
  const homeB = makeTempHome('byokdock-ct-unit-b-');
  try {
    const clockA = makeClock();
    const clockB = makeClock();
    const { teamStoreA, teamStoreB, idA, idB, teamId } = pairTwoDevices(homeA, homeB, clockA, clockB);
    const a = storesFor(homeA, teamStoreA, clockA);
    const b = storesFor(homeB, teamStoreB, clockB);

    const teamKey = a.teamKeys.createKey({ type: 'team', label: 'Командный общий', actorId: idA.deviceId });
    // Старая personal-запись в team-keys.json (тип убран в v0.22; пакет читает её как раньше).
    const personalSecret = generateHubKey();
    const personalKeyId = 'key_bbbbbbbbbbbbbbbb';
    const keysFile = path.join(homeA, 'team-keys.json');
    const keysData = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
    keysData.keys[personalKeyId] = {
      id: personalKeyId,
      teamId,
      type: 'personal',
      label: 'Личный в команде',
      deviceId: idA.deviceId,
      createdBy: idA.deviceId,
      createdAt: '2026-12-20T10:00:00.000Z',
      version: 1,
      revokedAt: null,
      revokedByVote: null,
      revokedReason: null,
      replacedBy: null,
      hash: createHubKeyRecord(personalSecret),
    };
    fs.writeFileSync(keysFile, `${JSON.stringify(keysData, null, 2)}\n`, { mode: 0o600 });
    a.teamKeys._data = undefined;
    const personalKey = {
      record: {
        id: personalKeyId,
        teamId,
        type: 'personal',
        label: 'Личный в команде',
        deviceId: idA.deviceId,
        createdBy: idA.deviceId,
      },
      secretKey: personalSecret,
    };
    a.limitsStore.set({ keyId: teamKey.record.id, period: 'day', tokenLimit: 1000, behavior: 'soft' }, { actor: idA.deviceId });
    a.limitsStore.setSubjectLimit({
      keyId: teamKey.record.id, teamId, subjectKind: 'device', subjectId: idA.deviceId,
      period: 'month', tokenLimit: 5000, behavior: 'hard',
    });
    const proposal = a.voteStore.startProposal({
      keyKind: 'byok', keyId: teamKey.record.id, keyLabel: 'Командный общий',
      actorId: idA.deviceId, durationHours: 24,
    });

    const pkg = buildTeamPackage({
      teamStore: teamStoreA, teamKeys: a.teamKeys, voteStore: a.voteStore, limitsStore: a.limitsStore,
      localTeamId: teamId, cloudTeamId: CLOUD_TEAM_ID, now: clockA,
    });
    assert.equal(pkg.schemaVersion, 1);
    assert.equal(pkg.kind, 'byokdock-cloud-team');
    assert.match(pkg.revision, /^[0-9a-f]{64}$/);
    assert.equal(pkg.team.teamId, teamId);
    assert.equal(pkg.team.members.length, 2);
    assert.equal(pkg.keys.records.length, 2);
    for (const record of pkg.keys.records) {
      assert.ok(record.hash && record.hash.keyHash);
      assert.equal(record.secretKey, undefined);
      assert.equal(record.key, undefined);
    }
    assert.equal(pkg.limits.limits.length, 1);
    assert.equal(pkg.limits.limits[0].tokenLimit, 1000);
    assert.equal(pkg.limits.subjectLimits.length, 1);
    assert.equal(pkg.limits.subjectLimits[0].tokenLimit, 5000);
    assert.equal(pkg.votes.proposals.length, 1);
    assert.equal(pkg.votes.proposals[0].id, proposal.id);

    const raw = JSON.stringify(pkg);
    for (const secret of [teamKey.secretKey, personalKey.secretKey, idA.privateKey, idB.privateKey]) {
      assert.equal(raw.includes(secret), false, 'секрет не должен попадать в открытый пакет');
    }
    assert.equal(raw.includes('byokdock_'), false);
    assert.equal(raw.includes('password'), false);

    const key = deriveTeamKey(crypto.randomBytes(32), CLOUD_TEAM_ID);
    const blob = encryptTeamPackage(pkg, key, CLOUD_TEAM_ID);
    assert.equal(typeof blob.iv, 'string');
    assert.equal(typeof blob.ciphertext, 'string');
    assert.equal(JSON.stringify(blob).includes('keyHash'), false);
    assert.equal(JSON.stringify(blob).includes('Командный общий'), false);
    const decrypted = decryptTeamPackage(blob, key, CLOUD_TEAM_ID);
    assert.deepEqual(decrypted, pkg);

    const wrongKey = deriveTeamKey(crypto.randomBytes(32), CLOUD_TEAM_ID);
    assert.throws(() => decryptTeamPackage(blob, wrongKey, CLOUD_TEAM_ID), (err) => err.code === 'TEAM_DECRYPT_FAILED');
    assert.throws(() => decryptTeamPackage(blob, key, 'team_ffffffffffffffff'), (err) => err.code === 'TEAM_DECRYPT_FAILED');
    const tampered = { ...blob, ciphertext: `${blob.ciphertext.slice(0, 8)}${blob.ciphertext[8] === 'A' ? 'B' : 'A'}${blob.ciphertext.slice(9)}` };
    assert.throws(() => decryptTeamPackage(tampered, key, CLOUD_TEAM_ID), (err) => err.code === 'TEAM_DECRYPT_FAILED');

    const summary = applyTeamPackage({
      teamStore: teamStoreB, teamKeys: b.teamKeys, voteStore: b.voteStore, limitsStore: b.limitsStore,
      payload: pkg, localTeamId: teamId, now: clockB,
    });
    assert.equal(summary.team.applied, true);
    assert.equal(summary.votes.added, 1);
    assert.equal(summary.keys.added, 2);
    assert.equal(summary.limits.limitsSet, 1);
    assert.equal(summary.limits.subjectLimitsSet, 1);
    assert.ok(b.teamKeys.get(teamKey.record.id));
    assert.equal(b.teamKeys.get(teamKey.record.id).hash.keyHash, teamKey.record.id ? a.teamKeys.get(teamKey.record.id).hash.keyHash : null);
    assert.equal(b.teamKeys.get(personalKey.record.id).type, 'personal');
    assert.equal(b.limitsStore.get(teamKey.record.id).tokenLimit, 1000);
    assert.equal(b.limitsStore.getSubjectLimit(teamKey.record.id, 'device', idA.deviceId).tokenLimit, 5000);
    assert.ok(b.voteStore.getProposal(proposal.id));
    assert.equal(teamStoreB.getTeamById(teamId).members.length, 2);

    const bText = readHomeText(homeB);
    for (const secret of [teamKey.secretKey, personalKey.secretKey]) {
      assert.equal(bText.includes(secret), false, 'сырой BYOK-ключ не должен сохраняться на диске');
    }

    // Тот же состав/ключи/лимиты/голоса дают ту же ревизию (без timestamp-полей).
    const pkgB = buildTeamPackage({
      teamStore: teamStoreB, teamKeys: b.teamKeys, voteStore: b.voteStore, limitsStore: b.limitsStore,
      localTeamId: teamId, cloudTeamId: CLOUD_TEAM_ID, now: clockB,
    });
    assert.equal(pkgB.revision, pkg.revision);
  } finally {
    removeDir(homeA);
    removeDir(homeB);
  }
});

test('cloud teams v0.20: синхронизация через облако, слияние голосов/лимитов, удаление лимита и повтор при 409', async () => {
  const cloudDir = makeTempHome('byokdock-ct-cloud-');
  const homeA = makeTempHome('byokdock-ct-a-');
  const homeB = makeTempHome('byokdock-ct-b-');
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: cloudDir });
  const cloudUrl = `http://127.0.0.1:${port}`;
  let aSync = null;
  let bSync = null;
  try {
    const clockA = makeClock();
    const clockB = makeClock();
    const { teamStoreA, teamStoreB, idA, idB, teamId } = pairTwoDevices(homeA, homeB, clockA, clockB);
    const a = storesFor(homeA, teamStoreA, clockA);
    const b = storesFor(homeB, teamStoreB, clockB);

    const clientA = new CloudClient({ home: homeA, serverUrl: cloudUrl, now: clockA });
    const clientB = new CloudClient({ home: homeB, serverUrl: cloudUrl, now: clockB });
    await clientA.register({ nick: 'Team_Owner_A', password: 'password-one', passwordConfirm: 'password-one' });
    await clientB.login({ nick: 'Team_Owner_A', password: 'password-one' });
    assert.ok(clientA.config.syncKey && clientB.config.syncKey);

    aSync = new CloudTeamSync({
      client: clientA, home: homeA, teamStore: teamStoreA, teamKeys: a.teamKeys, voteStore: a.voteStore, limitsStore: a.limitsStore, now: clockA,
    });
    bSync = new CloudTeamSync({
      client: clientB, home: homeB, teamStore: teamStoreB, teamKeys: b.teamKeys, voteStore: b.voteStore, limitsStore: b.limitsStore, now: clockB,
    });

    const created = await aSync.createCloudTeam({ name: 'Семья', localTeamId: teamId });
    const cloudTeamId = created.team.id;
    assert.match(cloudTeamId, /^team_[0-9a-f]{8,32}$/);
    assert.equal(created.mapping.localTeamId, teamId);
    const listedA = await aSync.listCloudTeams();
    assert.ok(listedA.teams.some((team) => team.id === cloudTeamId && team.mapped && team.localTeamId === teamId));

    const teamKey = a.teamKeys.createKey({ type: 'team', label: 'Командный общий', actorId: idA.deviceId });
    a.limitsStore.set({ keyId: teamKey.record.id, period: 'day', tokenLimit: 1000, behavior: 'soft' }, { actor: idA.deviceId });
    a.limitsStore.setSubjectLimit({
      keyId: teamKey.record.id, teamId, subjectKind: 'device', subjectId: idA.deviceId,
      period: 'month', tokenLimit: 5000, behavior: 'hard',
    });
    const proposal = a.voteStore.startProposal({
      keyKind: 'byok', keyId: teamKey.record.id, actorId: idA.deviceId, durationHours: 24,
    });

    const pushA1 = await aSync.syncTeam({ localTeamId: teamId });
    assert.equal(pushA1.ok, true);
    assert.equal(pushA1.pushed, true);
    assert.equal(pushA1.version, 1);
    assert.equal(aSync.getMapping(cloudTeamId).lastVersion, 1);

    const dbFile = path.join(cloudDir, 'sync.db');
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const stored = db.prepare('SELECT version, iv, ciphertext FROM sync_blobs WHERE scope = ? AND owner_id = ?').get('team', cloudTeamId);
      assert.ok(stored);
      assert.equal(stored.version, 1);
      assert.ok(stored.ciphertext.length > 100);
      assert.equal(stored.ciphertext.includes(teamKey.secretKey), false);
      assert.equal(stored.ciphertext.includes('Командный'), false);
      assert.equal(stored.ciphertext.includes('keyHash'), false);
      assert.equal(stored.iv.includes('keyHash'), false);
    } finally {
      db.close();
    }
    for (const home of [homeA, homeB]) {
      const text = readHomeText(home);
      assert.equal(text.includes(teamKey.secretKey), false);
      assert.equal(text.includes('password-one'), false);
    }

    // Второе устройство того же аккаунта подтягивает пакет (ключи — только хеши/метаданные).
    bSync.linkTeam({ localTeamId: teamId, cloudTeamId });
    const pullB1 = await bSync.syncTeam({ localTeamId: teamId });
    assert.equal(pullB1.ok, true);
    assert.equal(pullB1.version, 1);
    assert.equal(pullB1.applied, true);
    assert.equal(pullB1.pushed, false);
    assert.ok(b.teamKeys.get(teamKey.record.id));
    assert.equal(b.limitsStore.get(teamKey.record.id).tokenLimit, 1000);
    assert.equal(b.limitsStore.getSubjectLimit(teamKey.record.id, 'device', idA.deviceId).tokenLimit, 5000);
    assert.ok(b.voteStore.getProposal(proposal.id));
    const bText = readHomeText(homeB);
    assert.equal(bText.includes(teamKey.secretKey), false);

    // B голосует → устройство B отправляет версию 2, A её принимает.
    b.voteStore.vote({ proposalId: proposal.id, choice: 'yes', actorId: idB.deviceId });
    clockB.advance(1000);
    const pushB2 = await bSync.syncTeam({ localTeamId: teamId });
    assert.equal(pushB2.pushed, true);
    assert.equal(pushB2.version, 2);
    const pullA2 = await aSync.syncTeam({ localTeamId: teamId });
    assert.equal(pullA2.version, 2);
    assert.equal(pullA2.pushed, false);
    assert.equal(a.voteStore.getProposal(proposal.id).votes[idB.deviceId].choice, 'yes');
    assert.equal(a.voteStore.getProposal(proposal.id).status, 'open');
    const repeatB = await bSync.syncTeam({ localTeamId: teamId });
    assert.equal(repeatB.version, 2);
    assert.equal(repeatB.pushed, false);

    // B меняет лимит субъекта → A получает новое значение.
    clockB.advance(1000);
    b.limitsStore.setSubjectLimit({
      keyId: teamKey.record.id, teamId, subjectKind: 'device', subjectId: idA.deviceId,
      period: 'month', tokenLimit: 7777, behavior: 'hard',
    });
    const pushB3 = await bSync.syncTeam({ localTeamId: teamId });
    assert.equal(pushB3.pushed, true);
    assert.equal(pushB3.version, 3);
    const pullA3 = await aSync.syncTeam({ localTeamId: teamId });
    assert.equal(pullA3.version, 3);
    assert.equal(pullA3.pushed, false);
    assert.equal(a.limitsStore.getSubjectLimit(teamKey.record.id, 'device', idA.deviceId).tokenLimit, 7777);

    // Удаление лимита (tombstone) синхронизируется на A.
    clockB.advance(2000);
    assert.equal(b.limitsStore.removeSubjectLimit(teamKey.record.id, 'device', idA.deviceId), true);
    const pushB4 = await bSync.syncTeam({ localTeamId: teamId });
    assert.equal(pushB4.pushed, true);
    const pullA4 = await aSync.syncTeam({ localTeamId: teamId });
    assert.equal(pullA4.version, pushB4.version);
    assert.equal(a.limitsStore.getSubjectLimit(teamKey.record.id, 'device', idA.deviceId), null);

    // Конфликт версий на PUT (409) — модуль перечитывает пакет и повторяет отправку.
    clockA.advance(2000);
    a.limitsStore.set({ keyId: teamKey.record.id, period: 'day', tokenLimit: 2500, behavior: 'soft' }, { actor: idA.deviceId });
    const originalRequest = clientA._request.bind(clientA);
    let injected = false;
    clientA._request = async (pathname, options = {}) => {
      if (!injected && options.method === 'PUT' && pathname.startsWith('/v1/sync/team/')) {
        injected = true;
        const current = await originalRequest(pathname);
        const blob = current.blob;
        await originalRequest(pathname, { method: 'PUT', body: { baseVersion: blob.version, iv: blob.iv, ciphertext: blob.ciphertext } });
      }
      return originalRequest(pathname, options);
    };
    const retried = await aSync.syncTeam({ localTeamId: teamId, maxAttempts: 3 });
    assert.equal(injected, true);
    assert.equal(retried.pushed, true);
    assert.ok(retried.attempt >= 2);
    assert.equal(retried.version, pushB4.version + 2);
    const pullB5 = await bSync.syncTeam({ localTeamId: teamId });
    assert.equal(pullB5.version, retried.version);
    assert.equal(pullB5.pushed, false);
    assert.equal(b.limitsStore.get(teamKey.record.id).tokenLimit, 2500);
  } finally {
    if (bSync) bSync = null;
    if (aSync) aSync = null;
    await new Promise((resolve) => server.close(resolve));
    removeDir(homeA);
    removeDir(homeB);
    removeDir(cloudDir);
  }
});

test('cloud teams v0.20: приглашение, вступление другим аккаунтом с общим teamKey, выход из команды', async () => {
  const cloudDir = makeTempHome('byokdock-ct-cross-cloud-');
  const homeA = makeTempHome('byokdock-ct-cross-a-');
  const homeB = makeTempHome('byokdock-ct-cross-b-');
  const homeC = makeTempHome('byokdock-ct-cross-c-');
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: cloudDir });
  const cloudUrl = `http://127.0.0.1:${port}`;
  try {
    const clockA = makeClock();
    const clockB = makeClock();
    const clockC = makeClock();
    const { teamStoreA, teamStoreB, idA, idB, teamId, team } = pairTwoDevices(homeA, homeB, clockA, clockB, 'Семья');
    const teamStoreC = new TeamStore({ home: homeC, now: clockC });
    const idC = teamStoreC.ensureIdentity();
    teamStoreC.acceptPairing({
      teamInfo: {
        id: teamId, label: 'команда', name: 'Семья',
        ownerDeviceId: idA.deviceId, remoteDeviceId: null, createdAt: team.createdAt,
      },
      main: { deviceId: idA.deviceId, name: idA.name, publicKey: idA.publicKey, platform: idA.platform },
      ownRole: 'main',
    });
    teamStoreA.addPairedDevice({
      device: { deviceId: idC.deviceId, name: idC.name, publicKey: idC.publicKey, platform: idC.platform },
      role: 'main',
      teamId,
    });
    const a = storesFor(homeA, teamStoreA, clockA);
    const c = storesFor(homeC, teamStoreC, clockC);

    const clientA = new CloudClient({ home: homeA, serverUrl: cloudUrl, now: clockA });
    const clientC = new CloudClient({ home: homeC, serverUrl: cloudUrl, now: clockC });
    await clientA.register({ nick: 'Cross_Owner_A', password: 'password-one', passwordConfirm: 'password-one' });
    await clientC.register({ nick: 'Cross_Guest_C', password: 'password-two', passwordConfirm: 'password-two' });
    assert.notEqual(clientA.config.syncKey, clientC.config.syncKey);

    const syncA = new CloudTeamSync({
      client: clientA, home: homeA, teamStore: teamStoreA, teamKeys: a.teamKeys, voteStore: a.voteStore,
      limitsStore: a.limitsStore, now: clockA, teamKey: SHARED_KEY,
    });
    const syncC = new CloudTeamSync({
      client: clientC, home: homeC, teamStore: teamStoreC, teamKeys: c.teamKeys, voteStore: c.voteStore,
      limitsStore: c.limitsStore, now: clockC, teamKey: SHARED_KEY,
    });

    const created = await syncA.createCloudTeam({ name: 'Общая семья', localTeamId: teamId });
    const cloudTeamId = created.team.id;
    const teamKey = a.teamKeys.createKey({ type: 'team', label: 'Общий кросс', actorId: idA.deviceId });
    a.limitsStore.set({ keyId: teamKey.record.id, period: 'day', tokenLimit: 3333, behavior: 'soft' }, { actor: idA.deviceId });
    const push = await syncA.syncTeam({ localTeamId: teamId });
    assert.equal(push.pushed, true);

    const invite = await syncA.invite({ cloudTeamId });
    assert.match(invite.code, /^byokinv_[0-9a-f]{64}$/);
    const joined = await syncC.joinCloudTeam({ code: invite.code, localTeamId: teamId });
    assert.equal(joined.team.id, cloudTeamId);
    assert.equal(joined.team.role, 'member');
    assert.equal(joined.mapping.localTeamId, teamId);
    const listedC = await syncC.listCloudTeams();
    assert.ok(listedC.teams.some((item) => item.id === cloudTeamId && item.mapped && item.localTeamId === teamId));

    const pulledC = await syncC.syncTeam({ localTeamId: teamId });
    assert.equal(pulledC.ok, true);
    assert.equal(pulledC.version, 1);
    assert.equal(pulledC.pushed, false);
    assert.ok(c.teamKeys.get(teamKey.record.id));
    assert.equal(c.teamKeys.get(teamKey.record.id).hash.keyHash, a.teamKeys.get(teamKey.record.id).hash.keyHash);
    assert.equal(c.limitsStore.get(teamKey.record.id).tokenLimit, 3333);
    assert.equal(teamStoreC.getTeamById(teamId).members.length, 3, 'C принимает состав из облака (A, B, C)');
    assert.equal(readHomeText(homeC).includes(teamKey.secretKey), false);

    // У другого аккаунта без общего teamKey ключ аккаунта не расшифровывает командный пакет.
    const remoteBlob = await clientC._request(`/v1/sync/team/${cloudTeamId}`);
    assert.ok(remoteBlob.blob);
    assert.throws(
      () => decryptTeamPackage(remoteBlob.blob, deriveTeamKey(clientC.config.syncKey, cloudTeamId), cloudTeamId),
      (err) => err.code === 'TEAM_DECRYPT_FAILED',
    );

    // Владельцу сервер не даёт выйти; участник выходит и теряет доступ к пакету.
    await assert.rejects(
      () => syncA.leaveCloudTeam({ cloudTeamId }),
      (err) => err && (err.status === 400 || err.code === 'TEAM_OWNER_CANNOT_LEAVE'),
    );
    assert.ok(syncA.getMapping(cloudTeamId));
    const left = await syncC.leaveCloudTeam({ cloudTeamId, clearLocal: true });
    assert.equal(left.ok, true);
    assert.equal(left.clearedLocal, true);
    assert.equal(syncC.getMapping(cloudTeamId), null);
    assert.equal(teamStoreC.getTeamById(teamId), null);
    await assert.rejects(
      () => clientC._request(`/v1/sync/team/${cloudTeamId}`),
      (err) => err && (err.status === 403 || err.code === 'TEAM_FORBIDDEN'),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(homeA);
    removeDir(homeB);
    removeDir(homeC);
    removeDir(cloudDir);
  }
});
