import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startCloudServer } from '../sync-server/server.mjs';
import { CloudClient } from '../src/cloud-client.mjs';
import { TeamStore } from '../src/team.mjs';
import { TeamKeyStore } from '../src/team-keys.mjs';
import { LimitsStore } from '../src/usage-limits.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { makeTempHome, removeDir, requestJson, startGateway } from './helpers.mjs';

function writeConfig(home, providers) {
  const config = {
    version: '0.23.1',
    createdAt: '2026-12-28T12:00:00.000Z',
    keyHash: 'a'.repeat(128),
    keySalt: 'b'.repeat(32),
    keyKdf: { name: 'scrypt', N: 16384, r: 8, p: 1, keyLen: 64 },
    modelDisplayMode: 'plain',
    providers,
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2), { mode: 0o600 });
}

test('cloud v0.20: персональные провайдеры синхронизируются без API-ключей и секретов', async () => {
  const cloudDir = makeTempHome('byokdock-v020-personal-cloud-');
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: cloudDir });
  const url = `http://127.0.0.1:${port}`;
  const homeA = makeTempHome('byokdock-v020-personal-a-');
  const homeB = makeTempHome('byokdock-v020-personal-b-');
  try {
    writeConfig(homeA, {
      openai: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-provider-secret-xyz', models: ['gpt-test'] },
    });
    writeConfig(homeB, {});
    const a = new CloudClient({ home: homeA, serverUrl: url });
    const b = new CloudClient({ home: homeB, serverUrl: url });
    await a.register({ nick: 'Personal_Sync', password: 'password-one', passwordConfirm: 'password-one' });
    await a.syncNow();
    assert.ok(a.status().sync.lastVersion >= 1);

    await b.login({ nick: 'Personal_Sync', password: 'password-one' });
    await b.syncNow();
    const cfgB = JSON.parse(fs.readFileSync(path.join(homeB, 'config.json'), 'utf8'));
    assert.ok(cfgB.providers.openai, 'провайдер появился на втором устройстве');
    assert.equal(cfgB.providers.openai.baseUrl, 'http://127.0.0.1:9/v1');
    assert.deepEqual(cfgB.providers.openai.models, ['gpt-test']);
    assert.equal('apiKey' in cfgB.providers.openai, false, 'API-ключ провайдера не синхронизируется');
    assert.equal(cfgB.keyHash, 'a'.repeat(128), 'ключ хаба второго устройства сохранён');
    assert.equal(fs.readFileSync(path.join(homeA, 'cloud.json'), 'utf8').includes('sk-provider-secret-xyz'), false);
    assert.equal(fs.readFileSync(path.join(homeB, 'cloud.json'), 'utf8').includes('sk-provider-secret-xyz'), false);
    // Повторная синхронизация не создаёт новых версий без изменений.
    const v = b.status().sync.lastVersion;
    await b.syncNow();
    assert.equal(b.status().sync.lastVersion, v);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(homeA); removeDir(homeB); removeDir(cloudDir);
  }
});

test('cloud v0.20: облачная команда через CloudClient, приглашение с ключом и API шлюза', async () => {
  const oldEnv = process.env.BYOKDOCK_CLOUD_URL;
  const cloudDir = makeTempHome('byokdock-v020-team-cloud-');
  const { server, port } = await startCloudServer({ host: '127.0.0.1', port: 0, dataDir: cloudDir });
  const url = `http://127.0.0.1:${port}`;
  const homeA = makeTempHome('byokdock-v020-team-a-');
  const homeB = makeTempHome('byokdock-v020-team-b-');
  const hubKey = generateHubKey();
  let gateway = null;
  try {
    process.env.BYOKDOCK_CLOUD_URL = url;
    writeConfig(homeA, {});
    writeConfig(homeB, {});
    const storeA = new TeamStore({ home: homeA });
    const teamA = storeA.createTeam({ label: 'команда', name: 'Семья A' });
    const idA = storeA.ensureIdentity();
    const keysA = new TeamKeyStore({ home: homeA, teamStore: storeA });
    const limitsA = new LimitsStore({ home: homeA });
    const teamKeyA = keysA.createKey({ type: 'team', label: 'Командный A', actorId: idA.deviceId });
    limitsA.set({ keyId: teamKeyA.record.id, period: 'day', tokenLimit: 4321, behavior: 'soft' }, { actor: idA.deviceId });

    const clientA = new CloudClient({ home: homeA, serverUrl: url });
    await clientA.register({ nick: 'Team_Owner_20', password: 'password-one', passwordConfirm: 'password-one' });
    const created = await clientA.createCloudTeam({ name: 'Облачная семья', localTeamId: teamA.id });
    assert.equal(created.team.role, 'owner');
    const cloudTeamId = created.team.id;
    assert.equal(created.mapping.localTeamId, teamA.id);
    assert.ok(created.sync && created.sync.ok, `команда синхронизирована: ${JSON.stringify(created.sync)}`);

    const invite = await clientA.inviteTeam(cloudTeamId);
    assert.match(invite.code, /^byokinv_[0-9a-f]{64}\./);
    assert.ok(invite.code.split('.')[1].length > 20);

    const storeB = new TeamStore({ home: homeB });
    const teamB = storeB.createTeam({ label: 'команда', name: 'Семья B' });
    const clientB = new CloudClient({ home: homeB, serverUrl: url });
    await clientB.register({ nick: 'Team_Guest_20', password: 'password-two', passwordConfirm: 'password-two' });
    const joined = await clientB.joinCloudTeam(invite.code);
    assert.equal(joined.team.id, cloudTeamId);
    assert.equal(joined.team.role, 'member');
    assert.equal(joined.mapping.localTeamId, teamB.id);
    const listed = await clientB.listCloudTeams();
    const listedTeam = listed.teams.find((team) => team.id === cloudTeamId);
    assert.ok(listedTeam && listedTeam.localTeamId === teamB.id);
    assert.ok(listedTeam.lastSyncAt);

    // Ключ и лимит команды доехали до второго аккаунта, сырой ключ не в файлах.
    const keysB = new TeamKeyStore({ home: homeB, teamStore: storeB });
    const limitsB = new LimitsStore({ home: homeB });
    const syncedKey = keysB.get(teamKeyA.record.id);
    assert.ok(syncedKey, 'командный BYOK-ключ появился у участника');
    assert.equal(syncedKey.hash.keyHash, keysA.get(teamKeyA.record.id).hash.keyHash);
    assert.equal(limitsB.get(teamKeyA.record.id).tokenLimit, 4321);
    const homeText = fs.readdirSync(homeB).filter((n) => n.endsWith('.json')).map((n) => fs.readFileSync(path.join(homeB, n), 'utf8')).join('\n');
    assert.equal(homeText.includes(teamKeyA.secretKey), false, 'сырой BYOK-ключ не синхронизируется');

    // API шлюза для UI.
    gateway = await startGateway({
      config: { version: '0.23.1', providers: {} }, keys: {}, authRecord: createHubKeyRecord(hubKey), usageHome: homeA,
    });
    const apiTeams = await requestJson(`${gateway.url}/api/cloud/teams`, { token: hubKey });
    assert.equal(apiTeams.status, 200);
    assert.ok(apiTeams.json.teams.some((team) => team.id === cloudTeamId && team.localTeamId === teamA.id));
    const apiInvite = await requestJson(`${gateway.url}/api/cloud/teams/invite`, { token: hubKey, method: 'POST', body: { cloudTeamId } });
    assert.equal(apiInvite.status, 200);
    assert.match(apiInvite.json.code, /^byokinv_[0-9a-f]{64}\./);
  } finally {
    if (oldEnv === undefined) delete process.env.BYOKDOCK_CLOUD_URL; else process.env.BYOKDOCK_CLOUD_URL = oldEnv;
    if (gateway) await gateway.close();
    await new Promise((resolve) => server.close(resolve));
    removeDir(homeA); removeDir(homeB); removeDir(cloudDir);
  }
});
