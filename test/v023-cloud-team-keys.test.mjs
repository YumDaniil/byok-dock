import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateHubKey, createHubKeyRecord, verifyHubKey } from '../src/auth.mjs';
import { readCloudTeamKeyAuthRecords, writeCloudTeamKeyAuthRecords } from '../src/cloud-team-keys.mjs';
import { CloudGatewayAgent } from '../src/cloud-gateway-agent.mjs';
import { startCloudServer } from '../sync-server/server.mjs';

const TEAM_ID = 'team_0123456789abcdef';

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'byok-cloud-team-keys-'));
}

test('cloud-team-keys: запись/чтение только хешей и проверка ключа', () => {
  const home = tempHome();
  try {
    const secret = generateHubKey();
    const key = createHubKeyRecord(secret);
    const saved = writeCloudTeamKeyAuthRecords(home, [{
      keyId: 'tkey_0123456789abcdef0123456789abcdef',
      teamId: TEAM_ID,
      label: 'Командный ключ',
      hash: { keyHash: key.keyHash, keySalt: key.keySalt, keyKdf: key.keyKdf },
    }]);
    assert.equal(saved.ok, true);
    assert.equal(saved.count, 1);
    const records = readCloudTeamKeyAuthRecords(home);
    assert.equal(records.length, 1);
    assert.equal(records[0].teamId, TEAM_ID);
    assert.equal(records[0].type, 'team');
    assert.equal(verifyHubKey(secret, records[0]), true);
    const raw = fs.readFileSync(path.join(home, 'cloud-team-keys.json'), 'utf8');
    assert.equal(raw.includes(secret), false);
    assert.equal(fs.statSync(path.join(home, 'cloud-team-keys.json')).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('cloud-team-keys: плохие записи и битый файл пропускаются', () => {
  const home = tempHome();
  try {
    writeCloudTeamKeyAuthRecords(home, [
      { keyId: 'bad1', teamId: 'nope', hash: {} },
      { keyId: 'bad2', teamId: TEAM_ID, hash: { keyHash: 'x', keySalt: 'y', keyKdf: {} } },
    ]);
    assert.deepEqual(readCloudTeamKeyAuthRecords(home), []);
    fs.writeFileSync(path.join(home, 'cloud-team-keys.json'), '{oops');
    assert.deepEqual(readCloudTeamKeyAuthRecords(home), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('cloud-gateway-agent: получает веб-командные ключи с VPS и отдаёт только хеши', async () => {
  const home = tempHome();
  try {
    const secret = generateHubKey();
    const key = createHubKeyRecord(secret);
    fs.writeFileSync(path.join(home, 'cloud.json'), JSON.stringify({
      token: 'cloud_session_test',
      serverUrl: 'https://api.byokdock.ru',
      account: { id: 'acc_test', nick: 'test' },
      gatewayKeyIds: ['hub'],
    }));
    const requests = [];
    const agent = new CloudGatewayAgent({
      home,
      fetchImpl: async (url, init) => {
        requests.push({ url, auth: init && init.headers && init.headers.Authorization });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            keys: [{
              keyId: 'tkey_0123456789abcdef0123456789abcdef',
              teamId: TEAM_ID,
              label: 'Командный ключ',
              hash: { keyHash: key.keyHash, keySalt: key.keySalt, keyKdf: key.keyKdf },
            }],
          }),
        };
      },
    });
    const result = await agent.refreshCloudTeamKeys();
    assert.equal(result.ok, true);
    assert.equal(result.count, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://api.byokdock.ru/api/cloud/team-keys');
    assert.equal(requests[0].auth, 'Bearer cloud_session_test');
    const records = readCloudTeamKeyAuthRecords(home);
    assert.equal(records.length, 1);
    assert.equal(verifyHubKey(secret, records[0]), true);
    const status = agent.status();
    assert.ok(status.keys >= 1);
    assert.equal(JSON.stringify(status).includes(secret), false);
    agent.stop();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('v0.23: VPS отдаёт устройству только хеши веб-командных ключей по облачному токену', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-cloud-team-route-'));
  let started = null;
  try {
    started = await startCloudServer({ dataDir, webDir: null });
    const base = `http://127.0.0.1:${started.port}`;
    const store = started.server.store;
    const reg = store.register({ nick: 'teamkeyroute', password: 'Passw0rd!12345' });
    const accountId = reg.account.id;
    const token = reg.session.token;
    const team = store.createTeam(accountId, { name: 'Моя команда' }).team;
    const secret = generateHubKey();
    const key = createHubKeyRecord(secret);
    store.createTeamByokKey(accountId, team.id, {
      label: 'Командный ключ',
      keyHash: key.keyHash,
      keySalt: key.keySalt,
      keyKdf: key.keyKdf,
      cipher: 'v1:test-cipher-text-0123456789abcdef',
    });
    const unauthorized = await fetch(`${base}/api/cloud/team-keys`);
    assert.equal(unauthorized.status, 401);
    const response = await fetch(`${base}/api/cloud/team-keys`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.keys.length, 1);
    assert.equal(body.keys[0].teamId, team.id);
    assert.equal(body.keys[0].hash.keyHash, key.keyHash);
    assert.equal(JSON.stringify(body).includes(secret), false);
    assert.equal(JSON.stringify(body).includes('cipher'), false);
    assert.equal(JSON.stringify(body).includes(key.keyHash), true);
  } finally {
    if (started && started.server) await new Promise((resolve) => started.server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
