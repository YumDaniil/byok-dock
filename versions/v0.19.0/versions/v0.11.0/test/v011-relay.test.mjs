import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  E2ESession,
  RELAY_WARNING,
  RelayAgent,
  RelayClient,
  RelayError,
  createRelayServer,
  deriveRelayToken,
  isValidRelayChannel,
} from '../src/relay.mjs';
import {
  ensureRelayKeyFile,
  loadRelayConfig,
  publicRelayConfig,
  readRelayKeyFile,
  relayConfigPath,
  saveRelayConfig,
} from '../src/relay-config.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import {
  MOCK_KEY,
  makeTempHome,
  removeDir,
  requestJson,
  runCli,
  startGateway,
  startMockProvider,
} from './helpers.mjs';

const RELAY_KEY = 'relay-test-key-0123456789abcdef0123456789abcdef';
const PROMPT_MARKER = 'RELAY_PROMPT_MARKER_should_not_leak_98765';

test('v0.11 relay E2E: X25519 + AES-256-GCM, шифротекст без открытого текста, подмена и чужой ключ отклоняются', () => {
  const a = new E2ESession({ channelId: 'home-test' });
  const b = new E2ESession({ channelId: 'home-test' });
  const other = new E2ESession({ channelId: 'home-test' });
  assert.equal(a.acceptHello(b.publicKey), true);
  assert.equal(b.acceptHello(a.publicKey), true);
  other.acceptHello(a.publicKey);

  const frame = a.encrypt({ kind: 'http.request', id: 'r_1', path: '/health', token: 'secret-value-marker' });
  assert.equal(frame.type, 'e2e.data');
  assert.equal(JSON.stringify(frame).includes('secret-value-marker'), false);
  assert.equal(JSON.stringify(frame).includes('/health'), false);
  assert.deepEqual(b.decrypt(frame), { kind: 'http.request', id: 'r_1', path: '/health', token: 'secret-value-marker' });

  // Подмена шифротекста/тега/IV обнаруживается.
  const tampered = { ...frame, ct: Buffer.from(frame.ct, 'base64').subarray(0, -1).toString('base64') };
  assert.throws(() => b.decrypt(tampered), (err) => err instanceof RelayError && err.code === 'RELAY_E2E_INVALID');
  const badIv = { ...frame, iv: Buffer.alloc(12, 1).toString('base64') };
  assert.throws(() => b.decrypt(badIv), (err) => err instanceof RelayError);
  // Другой участник с другим эфемерным ключом не расшифрует.
  assert.throws(() => other.decrypt(frame), (err) => err instanceof RelayError && err.code === 'RELAY_E2E_INVALID');
  // До обмена hello шифровать нельзя.
  const fresh = new E2ESession({ channelId: 'home-test' });
  assert.throws(() => fresh.encrypt({ x: 1 }), (err) => err.code === 'RELAY_E2E_NOT_READY');
  assert.throws(() => fresh.acceptHello('not-a-key'), (err) => err.code === 'RELAY_E2E_BAD_KEY');

  assert.equal(isValidRelayChannel('home-test'), true);
  assert.equal(isValidRelayChannel('ab'), false);
  assert.equal(isValidRelayChannel('bad channel'), false);
  const agentToken = deriveRelayToken(RELAY_KEY, 'agent', 'home-test');
  const clientToken = deriveRelayToken(RELAY_KEY, 'client', 'home-test');
  assert.notEqual(agentToken, clientToken);
  assert.notEqual(agentToken, deriveRelayToken(RELAY_KEY, 'agent', 'other-channel'));
  assert.throws(() => deriveRelayToken('short', 'agent', 'home-test'), (err) => err.code === 'RELAY_BAD_KEY');
  assert.ok(RELAY_WARNING.includes('E2E') && RELAY_WARNING.includes('не хранит API-ключи'));
  assert.ok(RELAY_WARNING.includes('незашифрованный трафик'));
});

test('v0.11 relay config: выключено по умолчанию, ключ relay не возвращается в API, файл 0600', () => {
  const home = makeTempHome();
  try {
    const initial = loadRelayConfig(home);
    assert.equal(initial.enabled, false);
    assert.equal(initial.relayKey, null);
    const view0 = publicRelayConfig(initial);
    assert.equal(view0.enabled, false);
    assert.equal(view0.hasKey, false);
    assert.equal('relayKey' in view0, false);
    assert.ok(view0.warning.includes('Relay'));

    assert.throws(() => saveRelayConfig(home, { enabled: true }), (err) => err.code === 'RELAY_BAD_SETTINGS');
    assert.throws(() => saveRelayConfig(home, { relayUrl: 'https://example.com/relay', channelId: 'home', relayKey: RELAY_KEY, enabled: true }), (err) => err.code === 'RELAY_BAD_URL');
    assert.throws(() => saveRelayConfig(home, { relayUrl: 'ws://127.0.0.1:8790/relay', channelId: 'x', relayKey: RELAY_KEY, enabled: true }), (err) => err.code === 'RELAY_BAD_CHANNEL');
    assert.throws(() => saveRelayConfig(home, { relayUrl: 'ws://127.0.0.1:8790/relay', channelId: 'home', relayKey: 'short', enabled: true }), (err) => err.code === 'RELAY_BAD_KEY');

    const saved = saveRelayConfig(home, {
      enabled: true,
      relayUrl: 'ws://127.0.0.1:8790/relay',
      channelId: 'home',
      relayKey: RELAY_KEY,
    });
    assert.equal(saved.enabled, true);
    assert.equal(saved.relayKey, RELAY_KEY);
    const file = relayConfigPath(home);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const view = publicRelayConfig(saved);
    assert.equal(view.enabled, true);
    assert.equal(view.hasKey, true);
    assert.equal(view.ready, true);
    assert.equal(JSON.stringify(view).includes(RELAY_KEY), false);
    assert.equal(JSON.stringify(loadRelayConfig(home)).includes('relayKey":"'), true);
    // Публичный view не содержит ключ даже косвенно.
    assert.ok(!JSON.stringify(view).includes('0123456789abcdef0123456789abcdef'));

    // Ключ можно не передавать при обновлении — он сохраняется.
    const updated = saveRelayConfig(home, { enabled: false });
    assert.equal(updated.enabled, false);
    assert.equal(updated.relayKey, RELAY_KEY);
    assert.ok(!JSON.stringify(publicRelayConfig(updated)).includes(RELAY_KEY));

    const keyFile = path.join(home, 'relay-key.txt');
    const first = ensureRelayKeyFile(keyFile);
    assert.equal(first.created, true);
    assert.ok(first.key.length >= 32);
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    const second = ensureRelayKeyFile(keyFile);
    assert.equal(second.created, false);
    assert.equal(second.key, first.key);
    assert.equal(readRelayKeyFile(keyFile), first.key);
  } finally {
    removeDir(home);
  }
});

test('v0.11 relay CLI: status показывает выключенный режим и предупреждение, ключ не печатается', async () => {
  const home = makeTempHome();
  try {
    const env = { BYOKDOCK_HOME: home, BYOKDOCK_TEST_MODE: '1' };
    const status = await runCli(['relay', 'status', '--json'], { env });
    assert.equal(status.code, 0);
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.enabled, false);
    assert.equal(parsed.hasKey, false);
    assert.equal('relayKey' in parsed, false);
    const human = await runCli(['relay', 'status'], { env });
    assert.equal(human.code, 0);
    assert.ok(human.stdout.includes('выключен'));
    const account = await runCli(['account', 'status'], { env });
    assert.equal(account.code, 0);
    assert.ok(account.stdout.includes('Аккаунтов нет'));
    const help = await runCli(['--help'], { env });
    assert.ok(help.stdout.includes('byokdock relay serve'));
    assert.ok(help.stdout.includes('byokdock account recover'));
  } finally {
    removeDir(home);
  }
});

test('v0.11 relay туннель на loopback: агент ↔ relay ↔ клиент, E2E, HTTP-запросы, без утечек в relay', async () => {
  const home = makeTempHome();
  const hubKey = generateHubKey();
  const mock = await startMockProvider({ key: MOCK_KEY, models: ['alpha'] });
  const gateway = await startGateway({
    config: { version: '0.11.0', providers: { mock: { alias: 'mock', baseUrl: mock.url, models: ['alpha'] } } },
    keys: { mock: MOCK_KEY },
    authRecord: createHubKeyRecord(hubKey),
    usageHome: home,
  });
  const relayLogs = [];
  const relay = createRelayServer({ host: '127.0.0.1', port: 0, key: RELAY_KEY, log: (line) => relayLogs.push(String(line)) });
  let agent = null;
  let client = null;
  try {
    const info = await relay.listen();
    assert.match(info.url, /^ws:\/\/127\.0\.0\.1:\d+\/relay$/);
    const health = await requestJson(`http://127.0.0.1:${info.port}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.service, 'byok-dock-relay');
    assert.equal(JSON.stringify(health.json).includes(RELAY_KEY), false);

    // Без агента клиент получает NO_AGENT.
    const early = new RelayClient({ relayUrl: info.url, channelId: 'home-test', key: RELAY_KEY });
    await assert.rejects(early.connect({ timeoutMs: 3000 }), (err) => err instanceof RelayError && (err.code === 'NO_AGENT' || err.code === 'RELAY_CLOSED'));

    // Неверный ключ relay — отказ.
    const wrongKey = new RelayClient({ relayUrl: info.url, channelId: 'home-test', key: 'wrong-relay-key-0123456789abcdef0123456789abcdef' });
    await assert.rejects(wrongKey.connect({ timeoutMs: 3000 }), (err) => err instanceof RelayError);

    // Агент устройства смотрит на локальный шлюз.
    agent = new RelayAgent({
      relayUrl: info.url,
      channelId: 'home-test',
      key: RELAY_KEY,
      target: { host: '127.0.0.1', port: gateway.port },
    });
    await agent.connect();

    client = new RelayClient({ relayUrl: info.url, channelId: 'home-test', key: RELAY_KEY });
    await client.connect({ timeoutMs: 5000 });

    // GET /health через E2E-туннель.
    const tunnelHealth = await client.requestJson({ method: 'GET', path: '/health' });
    assert.equal(tunnelHealth.status, 200);
    assert.equal(tunnelHealth.json.ok, true);
    assert.equal(tunnelHealth.json.version, '0.11.0');

    // GET /api/summary с ключом хаба (ключ идёт только внутри E2E-кадра).
    const summary = await client.requestJson({ method: 'GET', path: '/api/summary', headers: { Authorization: `Bearer ${hubKey}` } });
    assert.equal(summary.status, 200);
    assert.equal(summary.json.version, '0.11.0');
    assert.equal(summary.body.toString('utf8').includes(hubKey), false);

    // POST /v1/chat/completions через туннель (обычный ответ, без SSE).
    const chat = await client.requestJson({
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { Authorization: `Bearer ${hubKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock/alpha', messages: [{ role: 'user', content: PROMPT_MARKER }] }),
    });
    assert.equal(chat.status, 200);
    assert.equal(chat.json.object, 'chat.completion');
    assert.equal(mock.state.chatRequests.length, 1);
    assert.equal(mock.state.chatRequests[0].raw.includes(PROMPT_MARKER), true);
    // ledger записал запрос, но не промпт.
    const usageDir = path.join(home, 'usage');
    const ledgerFiles = fs.readdirSync(usageDir);
    assert.ok(ledgerFiles.length >= 1);
    const ledgerText = ledgerFiles.map((f) => fs.readFileSync(path.join(usageDir, f), 'utf8')).join('\n');
    assert.equal(ledgerText.includes(PROMPT_MARKER), false);
    assert.equal(ledgerText.includes(hubKey), false);

    // Недопустимые пути отклоняются клиентом и агентом.
    await assert.rejects(client.request({ method: 'GET', path: '/etc/passwd' }), (err) => err instanceof RelayError && err.code === 'RELAY_BAD_PATH');
    await assert.rejects(client.request({ method: 'GET', path: '/api/../secret' }), (err) => err instanceof RelayError && err.code === 'RELAY_BAD_PATH');
    await assert.rejects(client.request({ method: 'GET', path: 'http://evil.example/' }), (err) => err instanceof RelayError && err.code === 'RELAY_BAD_PATH');

    // Второй клиент в том же канале получает CHANNEL_BUSY, в другом канале — NO_AGENT.
    const busy = new RelayClient({ relayUrl: info.url, channelId: 'home-test', key: RELAY_KEY });
    await assert.rejects(busy.connect({ timeoutMs: 3000 }), (err) => err instanceof RelayError && (err.code === 'CHANNEL_BUSY' || err.code === 'RELAY_CLOSED'));
    const otherChannel = new RelayClient({ relayUrl: info.url, channelId: 'other-test', key: RELAY_KEY });
    await assert.rejects(otherChannel.connect({ timeoutMs: 3000 }), (err) => err instanceof RelayError && (err.code === 'NO_AGENT' || err.code === 'RELAY_CLOSED'));

    // Relay не хранит ключи/тела: статистика и логи без секретов.
    const statsText = JSON.stringify(relay.stats());
    for (const secret of [hubKey, MOCK_KEY, PROMPT_MARKER, RELAY_KEY, 'Authorization']) {
      assert.equal(statsText.includes(secret), false, `статистика relay не должна содержать ${secret}`);
      assert.equal(relayLogs.join('\n').includes(secret), false, `логи relay не должны содержать ${secret}`);
    }
    assert.ok(relay.stats().messagesForwarded >= 6);
    assert.ok(relay.stats().bytesForwarded > 0);
    assert.equal('storage' in relay, false);
    assert.equal(fs.existsSync(path.join(home, 'relay-state.json')), false);

    // Закрытие агента разрывает клиентское соединение.
    agent.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await assert.rejects(client.request({ method: 'GET', path: '/health' }), (err) => err instanceof RelayError);
  } finally {
    try {
      if (client) client.close();
    } catch {
      // ignore
    }
    try {
      if (agent) agent.close();
    } catch {
      // ignore
    }
    await relay.close();
    await gateway.close();
    await mock.close();
    removeDir(home);
  }
});

test('v0.11 relay API: настройки интернет-режима только с сессией аккаунта, ключ relay не возвращается', async () => {
  const home = makeTempHome();
  const hubKey = generateHubKey();
  const gateway = await startGateway({
    config: { version: '0.11.0', providers: {} },
    keys: {},
    authRecord: createHubKeyRecord(hubKey),
    usageHome: home,
  });
  try {
    const reg = await requestJson(`${gateway.url}/api/account/register`, {
      method: 'POST',
      body: { login: 'relay.user@example.invalid', password: 'relay-account-pass-123' },
    });
    assert.equal(reg.status, 201);
    const token = reg.json.token;

    assert.equal((await requestJson(`${gateway.url}/api/account/relay`, { token: hubKey })).status, 401);
    const initial = await requestJson(`${gateway.url}/api/account/relay`, { token });
    assert.equal(initial.status, 200);
    assert.equal(initial.json.relay.enabled, false);
    assert.equal(initial.json.relay.hasKey, false);
    assert.equal('relayKey' in initial.json.relay, false);
    assert.ok(initial.json.relay.warning.includes('Relay'));

    const badUrl = await requestJson(`${gateway.url}/api/account/relay`, {
      method: 'POST',
      token,
      body: { enabled: true, relayUrl: 'http://example.com/relay', channelId: 'home', relayKey: RELAY_KEY },
    });
    assert.equal(badUrl.status, 400);
    const missingKey = await requestJson(`${gateway.url}/api/account/relay`, {
      method: 'POST',
      token,
      body: { enabled: true, relayUrl: 'ws://127.0.0.1:8790/relay', channelId: 'home' },
    });
    assert.equal(missingKey.status, 400);

    const saved = await requestJson(`${gateway.url}/api/account/relay`, {
      method: 'POST',
      token,
      body: { enabled: true, relayUrl: 'ws://127.0.0.1:8790/relay', channelId: 'home', relayKey: RELAY_KEY },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.relay.enabled, true);
    assert.equal(saved.json.relay.hasKey, true);
    assert.equal(saved.json.relay.ready, true);
    assert.equal(saved.json.relay.channelId, 'home');
    for (const secret of [RELAY_KEY, 'relay-account-pass-123']) {
      assert.ok(!saved.text.includes(secret), `ответ API не должен содержать ${secret.slice(0, 8)}…`);
    }
    assert.equal(fs.statSync(path.join(home, 'relay.json')).mode & 0o777, 0o600);

    // Обновление без ключа сохраняет прежний ключ; в /api/account ключа тоже нет.
    const updated = await requestJson(`${gateway.url}/api/account/relay`, {
      method: 'POST',
      token,
      body: { enabled: true, relayUrl: 'ws://127.0.0.1:8791/relay', channelId: 'home-2' },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.relay.hasKey, true);
    assert.equal(updated.json.relay.channelId, 'home-2');
    const me = await requestJson(`${gateway.url}/api/account`, { token });
    assert.equal(me.status, 200);
    assert.equal(me.json.relay.enabled, true);
    assert.ok(!me.text.includes(RELAY_KEY));

    // В файле relay.json ключ хранится (0600) только локально.
    assert.equal(loadRelayConfig(home).relayKey, RELAY_KEY);
  } finally {
    await gateway.close();
    removeDir(home);
  }
});
