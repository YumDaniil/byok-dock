import test from 'node:test';
import assert from 'node:assert/strict';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { requestJson, startGateway } from './helpers.mjs';

const HUB_KEY = generateHubKey();
const TEAM_KEY = generateHubKey();
const SECRET = 'sk-provider-secret-server-test';

test('v0.9 server: командный/личный BYOK-ключ принимается как Bearer; прямой DELETE ключа в команде → vote_required', async () => {
  const teamRecord = createHubKeyRecord(TEAM_KEY);
  const gateway = await startGateway({
    config: { version: '0.9.0', providers: { mock: { alias: 'mock', baseUrl: 'https://example.com/v1', models: ['m1'] } } },
    keys: { mock: SECRET },
    authRecord: createHubKeyRecord(HUB_KEY),
    getExtraAuthRecords: () => [teamRecord],
    canDeleteProviderDirectly: () => false,
  });
  try {
    // Обычный ключ хаба работает.
    const summary = await requestJson(`${gateway.url}/api/summary`, { token: HUB_KEY });
    assert.equal(summary.status, 200);
    // BYOK-ключ из team-keys.json тоже принимается сервером.
    const withTeam = await requestJson(`${gateway.url}/api/summary`, { token: TEAM_KEY });
    assert.equal(withTeam.status, 200);
    assert.equal(JSON.stringify(withTeam.json).includes(TEAM_KEY), false);
    assert.equal(JSON.stringify(withTeam.json).includes(SECRET), false);
    const wrong = await requestJson(`${gateway.url}/api/summary`, { token: 'byokdock_definitely_wrong_key_0000' });
    assert.equal(wrong.status, 401);
  } finally {
    await gateway.close();
  }

  const gateway2 = await startGateway({
    config: { version: '0.9.0', providers: { mock: { alias: 'mock', baseUrl: 'https://example.com/v1', models: ['m1'] } } },
    keys: { mock: SECRET },
    authRecord: createHubKeyRecord(HUB_KEY),
    getExtraAuthRecords: () => [],
    canDeleteProviderDirectly: () => false,
  });
  try {
    const del = await requestJson(`${gateway2.url}/api/providers/mock`, { method: 'DELETE', token: HUB_KEY });
    assert.equal(del.status, 409);
    assert.equal(del.json.error.type, 'vote_required');
    assert.match(del.json.error.message, /голосован/);
    assert.equal(del.text.includes(SECRET), false);
    // Ключ на месте в runtime.
    const providers = await requestJson(`${gateway2.url}/api/providers`, { token: HUB_KEY });
    assert.equal(providers.json.providers.length, 1);
  } finally {
    await gateway2.close();
  }
});
