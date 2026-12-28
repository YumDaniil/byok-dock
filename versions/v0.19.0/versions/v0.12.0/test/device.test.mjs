import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { makeTempHome, removeDir, getClosedPort, sleep, BIN_PATH } from './helpers.mjs';
import {
  encodeAnnouncement,
  encodeQuery,
  parseDiscoveryPacket,
  DiscoveryService,
  browseDevices,
} from '../src/lan-discovery.mjs';
import { generateSelfSignedCert, certPinFromPem, isPin } from '../src/device-cert.mjs';
import {
  generateDeviceKeys,
  deviceIdFromPublicKey,
  signData,
  verifyData,
} from '../src/device-identity.mjs';
import {
  isLanAddress,
  verifyClientAuth,
  ChannelError,
  tlsConnectRaw,
} from '../src/device-channel.mjs';
import { DeviceAgent } from '../src/device-agent.mjs';
import { pairWithDevice } from '../src/device-pairing.mjs';
import { connectDevice, RemoteDeviceSession, LocalUiProxy } from '../src/device-client.mjs';
import { DeviceController } from '../src/device-controller.mjs';
import { TeamStore, PERMISSIONS } from '../src/team.mjs';
import { isAllowedProxyPath, isAllowedProxyMethod } from '../src/device-http-path.mjs';
import { ensureHome, saveConfig, configPath, vaultPath, VERSION } from '../src/config.mjs';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { emptyVaultData, writeVaultFile } from '../src/vault.mjs';

const PASSWORD = 'vault-test-password-42';

function fakeServerController(port = 8787) {
  let state = 'stopped';
  return {
    calls: [],
    async status() {
      return { state, port, running: state === 'running' };
    },
    async start() {
      this.calls.push('start');
      state = 'running';
      return { state, port, running: true };
    },
    async stop() {
      this.calls.push('stop');
      state = 'stopped';
      return { state, port, running: false };
    },
    async restart() {
      this.calls.push('restart');
      state = 'running';
      return { state, port, running: true };
    },
    getPort() {
      return port;
    },
    async dispose() {
      this.calls.push('dispose');
    },
  };
}

function fakeDevice(name) {
  const keys = generateDeviceKeys();
  return {
    deviceId: deviceIdFromPublicKey(keys.publicKey),
    name,
    publicKey: keys.publicKey,
    platform: 'Linux',
    pin: 'b'.repeat(64),
    address: { host: '127.0.0.1', port: 8788 },
  };
}

function makeMain(name = 'Основной Mac') {
  const home = makeTempHome('byokdock-main-');
  const store = new TeamStore({ home, deviceName: name });
  store.createTeam({ label: 'связка' });
  return { home, store };
}

function makeAgent(home, options = {}) {
  const controller = options.serverController || fakeServerController(options.servePort || 8787);
  return new DeviceAgent({
    home,
    version: VERSION,
    lanPort: 0,
    host: '127.0.0.1',
    discoveryPort: null,
    serverController: controller,
    ...options,
    ...(options.serverController ? {} : { serverController: controller }),
  });
}

async function autoConfirm(agent, accept = true, onPending = null) {
  const handler = (pending) => {
    if (!pending) return;
    if (onPending) onPending(pending);
    try {
      agent.confirmPairing(pending.requestId, accept);
    } catch {
      // уже завершено
    }
  };
  agent.on('pairingPending', handler);
  return () => agent.removeListener('pairingPending', handler);
}

async function pair(agent, mainStore, { code = null, role = 'remote', host = '127.0.0.1' } = {}) {
  let pairingCode = code;
  if (!pairingCode) {
    const status = await agent.getLocalStatus();
    pairingCode = status.control.pairing && status.control.pairing.code;
  }
  assert.ok(/^\d{6}$/.test(pairingCode || ''), 'код спаривания должен быть 6-значным');
  return pairWithDevice({ host, port: agent.agentPort, code: pairingCode, role, store: mainStore });
}

function initGatewayHome(home, password = PASSWORD) {
  ensureHome(home);
  saveConfig(home, {
    version: VERSION,
    createdAt: new Date().toISOString(),
    ...createHubKeyRecord(generateHubKey()),
    modelDisplayMode: 'plain',
    providers: {},
  });
  writeVaultFile(vaultPath(home), emptyVaultData(), password);
}

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

// MARK: - Discovery

test('device discovery: пакеты без секретов, строгая валидация, поиск по loopback', async () => {
  const keys = generateDeviceKeys();
  const deviceId = deviceIdFromPublicKey(keys.publicKey);
  const packet = encodeAnnouncement({ deviceId, name: 'Домашний сервер', version: '0.9.0', port: 8788, status: 'ready' });
  const parsed = parseDiscoveryPacket(packet);
  assert.deepEqual(parsed, { type: 'announce', deviceId, name: 'Домашний сервер', version: '0.9.0', port: 8788, status: 'ready' });
  assert.equal(packet.length <= 512, true);
  assert.equal(parseDiscoveryPacket(packet, { expectedDeviceId: deviceId }), null);
  assert.deepEqual(parseDiscoveryPacket(encodeQuery()), { type: 'query' });

  // Секреты/неизвестные поля, битые пакеты и неверные значения отклоняются.
  const raw = (obj) => Buffer.from(JSON.stringify(obj), 'utf8');
  const base = { v: 1, app: 'byokdock', type: 'announce', deviceId, name: 'X', version: '0.9.0', port: 8788, status: 'ready' };
  assert.equal(parseDiscoveryPacket(raw({ ...base, password: 'secret' })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, key: 'byokdock_secret' })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, app: 'other' })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, v: 2 })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, type: 'other' })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, port: 0 })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, port: 70000 })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, status: 'hacked' })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, deviceId: 'device-1' })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, name: 'bad\nname' })), null);
  assert.equal(parseDiscoveryPacket(raw({ ...base, name: 'x'.repeat(100) })), null);
  assert.equal(parseDiscoveryPacket(Buffer.from('not json')), null);
  assert.equal(parseDiscoveryPacket(Buffer.alloc(600, 0x61)), null);
  assert.equal(parseDiscoveryPacket(raw({ v: 1, app: 'byokdock', type: 'query', extra: 1 })), null);
  assert.throws(() => encodeAnnouncement({ deviceId: 'bad', name: 'X', version: '0.9.0', port: 8788, status: 'ready' }));
  assert.throws(() => encodeAnnouncement({ deviceId, name: 'X\n', version: '0.9.0', port: 8788, status: 'ready' }));

  const port = await freeUdpPort();
  const service = new DiscoveryService({
    deviceId,
    name: 'Домашний сервер',
    version: '0.9.0',
    port,
    host: '127.0.0.1',
    multicast: false,
    getPort: () => 8788,
    getStatus: () => 'ready',
  });
  await service.start();
  try {
    const devices = await browseDevices({ port, timeoutMs: 700, targets: [{ address: '127.0.0.1', port }], selfDeviceId: null });
    assert.equal(devices.length, 1);
    assert.equal(devices[0].deviceId, deviceId);
    assert.equal(devices[0].name, 'Домашний сервер');
    assert.equal(devices[0].version, '0.9.0');
    assert.equal(devices[0].port, 8788);
    assert.equal(devices[0].status, 'ready');
    assert.equal(devices[0].address, '127.0.0.1');
    // Свой deviceId в поиске не возвращается.
    const own = await browseDevices({ port, timeoutMs: 400, targets: [{ address: '127.0.0.1', port }], selfDeviceId: deviceId });
    assert.equal(own.length, 0);
  } finally {
    service.stop();
  }
});

// MARK: - Cert / channel helpers

test('device cert/identity: подписи Ed25519, самоподписанный сертификат и pin, LAN-only прокси пути', async () => {
  const keys = generateDeviceKeys();
  const sig = signData(keys.publicKey, keys.privateKey, 'hello');
  assert.equal(verifyData(keys.publicKey, 'hello', sig), true);
  assert.equal(verifyData(keys.publicKey, 'hello2', sig), false);
  const other = generateDeviceKeys();
  assert.equal(verifyData(other.publicKey, 'hello', sig), false);
  assert.equal(verifyData(keys.publicKey, 'hello', 'AAAA'), false);

  const cert = generateSelfSignedCert({ commonName: 'Test Device' });
  assert.equal(isPin(cert.pin), true);
  assert.equal(certPinFromPem(cert.certPem), cert.pin);
  const x509 = new crypto.X509Certificate(cert.certPem);
  assert.equal(x509.subject.includes('Test Device'), true);
  assert.equal(x509.checkPrivateKey(crypto.createPrivateKey(cert.keyPem)), true);

  assert.equal(isLanAddress('127.0.0.1'), true);
  assert.equal(isLanAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLanAddress('192.168.1.20'), true);
  assert.equal(isLanAddress('10.0.0.5'), true);
  assert.equal(isLanAddress('172.16.0.1'), true);
  assert.equal(isLanAddress('172.31.255.1'), true);
  assert.equal(isLanAddress('172.32.0.1'), false);
  assert.equal(isLanAddress('8.8.8.8'), false);
  assert.equal(isLanAddress('203.0.113.5'), false);
  assert.equal(isLanAddress('::1'), true);
  assert.equal(isLanAddress('fe80::1'), true);
  assert.equal(isLanAddress('2001:db8::1'), false);
  assert.equal(isLanAddress(''), false);

  assert.equal(isAllowedProxyPath('/'), true);
  assert.equal(isAllowedProxyPath('/health'), true);
  assert.equal(isAllowedProxyPath('/ui.js'), true);
  assert.equal(isAllowedProxyPath('/api/summary'), true);
  assert.equal(isAllowedProxyPath('/api/providers?x=1'), true);
  assert.equal(isAllowedProxyPath('/v1/models'), false);
  assert.equal(isAllowedProxyPath('/p/test/v1/models'), false);
  assert.equal(isAllowedProxyPath('/api/../secret'), false);
  assert.equal(isAllowedProxyPath('/api//summary'), false);
  assert.equal(isAllowedProxyPath('http://evil/api/summary'), false);
  assert.equal(isAllowedProxyPath('/api/summary\n'), false);
  assert.equal(isAllowedProxyPath(''), false);
  assert.equal(isAllowedProxyMethod('GET'), true);
  assert.equal(isAllowedProxyMethod('POST'), true);
  assert.equal(isAllowedProxyMethod('PUT'), false);
});

// MARK: - Pairing

test('pairing: код/подтверждение/пин, повтор кода, неверный код, отклонение, истечение и таймаут', async () => {
  const main = makeMain('Mac');
  const remoteHome = makeTempHome('byokdock-remote-');
  const agent = makeAgent(remoteHome, { servePassword: null });
  try {
    const initial = await agent.allowControl(true);
    const firstCode = initial.control.pairing.code;
    let pending = null;
    let dispose = await autoConfirm(agent, true, (p) => { pending = p; });
    const paired = await pair(agent, main.store, { code: firstCode });
    dispose();
    assert.equal(paired.role, 'remote');
    assert.ok(pending);
    assert.equal(pending.deviceId, main.store.getIdentity().deviceId);
    assert.equal(paired.device.role, 'remote');
    assert.equal(paired.device.deviceId, agent.identity.deviceId);
    assert.equal(isPin(paired.pin), true);

    const mainMember = main.store.getMember(paired.device.deviceId);
    assert.equal(mainMember.role, 'remote');
    assert.equal(mainMember.pin, paired.pin);
    assert.equal(mainMember.address.host, '127.0.0.1');
    assert.equal(mainMember.address.port, agent.agentPort);
    assert.equal(main.store.getTeam().remoteDeviceId, paired.device.deviceId);
    assert.deepEqual(main.store.effectivePermissions(main.store.getIdentity().deviceId), [...PERMISSIONS]);

    const remoteTeam = agent.store.getTeam();
    assert.equal(remoteTeam.members.find((m) => m.deviceId === main.store.getIdentity().deviceId).role, 'owner');
    assert.equal(remoteTeam.members.find((m) => m.deviceId === agent.identity.deviceId).role, 'remote');
    assert.equal(remoteTeam.remoteDeviceId, agent.identity.deviceId);
    // На удалённом нет pin сертификата основного (клиент аутентифицируется подписью Ed25519).
    assert.equal(remoteTeam.members.find((m) => m.deviceId === main.store.getIdentity().deviceId).pin, null);

    // Код одноразовый: повторное спаривание с тем же кодом отклоняется.
    const main2 = makeMain('Второй Mac');
    const reuse = await pairWithDevice({ host: '127.0.0.1', port: agent.agentPort, code: firstCode, role: 'main', store: main2.store })
      .then(() => null, (err) => err);
    assert.ok(reuse instanceof Error);
    assert.equal(reuse.code, 'PAIR_CODE_USED');

    // Новый код: неверный код расходует попытку, затем верный проходит проверку кода,
    // но удалённый уже в другой команде — TEAM_EXISTS (защита от перехвата команды).
    agent.rotatePairingCode();
    const code = (await agent.getLocalStatus()).control.pairing.code;
    const wrongCode = code === '000000' ? '111111' : '000000';
    const wrong = await pairWithDevice({ host: '127.0.0.1', port: agent.agentPort, code: wrongCode, role: 'main', store: main2.store })
      .then(() => null, (err) => err);
    assert.equal(wrong.code, 'PAIR_BAD_CODE');
    dispose = await autoConfirm(agent, true);
    const otherTeam = await pairWithDevice({ host: '127.0.0.1', port: agent.agentPort, code, role: 'main', store: main2.store })
      .then(() => null, (err) => err);
    dispose();
    assert.equal(otherTeam.code, 'TEAM_EXISTS');
    assert.equal(main2.store.getTeam().members.length, 1);
    assert.equal(agent.store.getTeam().ownerDeviceId, main.store.getIdentity().deviceId);

    // Отклонение на удалённом: пара не сохраняется, код расходуется.
    agent.rotatePairingCode();
    const rejectCode = (await agent.getLocalStatus()).control.pairing.code;
    dispose = await autoConfirm(agent, false);
    const main3 = makeMain('Третий Mac');
    const rejected = await pairWithDevice({ host: '127.0.0.1', port: agent.agentPort, code: rejectCode, role: 'member', store: main3.store })
      .then(() => null, (err) => err);
    dispose();
    assert.equal(rejected.code, 'PAIR_REJECTED');
    assert.equal(main3.store.getTeam().members.length, 1);
    const reuseRejected = await pairWithDevice({ host: '127.0.0.1', port: agent.agentPort, code: rejectCode, role: 'member', store: main3.store })
      .then(() => null, (err) => err);
    assert.equal(reuseRejected.code, 'PAIR_CODE_USED');

    // Свежий агент: спаривание как main и как member (роли сохраняются на обеих сторонах).
    for (const role of ['main', 'member']) {
      const h = makeTempHome('byokdock-role-');
      const a = makeAgent(h);
      try {
        await a.allowControl(true);
        const rm = makeMain(`Пульт-${role}`);
        const d = await autoConfirm(a, true);
        const p = await pair(a, rm.store, { role });
        d();
        assert.equal(p.role, role);
        const rt = a.store.getTeam();
        assert.equal(rt.members.find((m) => m.deviceId === a.identity.deviceId).role, role);
        assert.equal(rt.ownerDeviceId, rm.store.getIdentity().deviceId);
        assert.equal(rm.store.getMember(a.identity.deviceId).role, role);
      } finally {
        await a.close();
        removeDir(h);
      }
    }

    // Неверный код 5 раз → код аннулирован.
    agent.rotatePairingCode();
    const burnCode = (await agent.getLocalStatus()).control.pairing.code;
    const bad = burnCode === '123456' ? '654321' : '123456';
    for (let i = 0; i < 5; i += 1) {
      const err = await pairWithDevice({ host: '127.0.0.1', port: agent.agentPort, code: bad, role: 'member', store: main3.store })
        .then(() => null, (e) => e);
      assert.ok(err instanceof Error);
      assert.ok(['PAIR_BAD_CODE', 'PAIR_CODE_EXPIRED'].includes(err.code));
    }
    assert.equal((await agent.getLocalStatus()).control.pairing, null);

    // Таймаут ожидания подтверждения на удалённом.
    const slowHome = makeTempHome('byokdock-slow-');
    const slowAgent = makeAgent(slowHome, { pendingTtlMs: 150 });
    try {
      await slowAgent.allowControl(true);
      const slowCode = (await slowAgent.getLocalStatus()).control.pairing.code;
      const m4 = makeMain('Медленный');
      const timeoutErr = await pairWithDevice({ host: '127.0.0.1', port: slowAgent.agentPort, code: slowCode, role: 'remote', store: m4.store })
        .then(() => null, (err) => err);
      assert.equal(timeoutErr.code, 'PAIR_TIMEOUT');
      assert.equal(m4.store.getTeam().members.length, 1);
      assert.equal(slowAgent.store.getTeam(), null);
    } finally {
      await slowAgent.close();
      removeDir(slowHome);
    }
  } finally {
    await agent.close();
    removeDir(remoteHome);
    removeDir(main.home);
  }
});


test('pairing: истёкший код отклоняется (управляемые часы)', async () => {
  const main = makeMain('Mac');
  const remoteHome = makeTempHome('byokdock-expire-');
  let clock = 1_700_000_000_000;
  const agent = makeAgent(remoteHome, { now: () => clock, codeTtlMs: 1000 });
  try {
    await agent.allowControl(true);
    const code = (await agent.getLocalStatus()).control.pairing.code;
    clock += 2000;
    const err = await pairWithDevice({ host: '127.0.0.1', port: agent.agentPort, code, role: 'remote', store: main.store })
      .then(() => null, (e) => e);
    assert.equal(err.code, 'PAIR_CODE_EXPIRED');
    assert.equal((await agent.getLocalStatus()).control.pairing, null);
    assert.equal(main.store.getTeam().members.length, 1);
    // Явная ротация создаёт новый код, и спаривание проходит.
    const fresh = agent.rotatePairingCode();
    assert.equal(fresh.code.length, 6);
    const dispose = await autoConfirm(agent, true);
    const paired = await pairWithDevice({ host: '127.0.0.1', port: agent.agentPort, code: fresh.code, role: 'remote', store: main.store });
    dispose();
    assert.equal(paired.role, 'remote');
  } finally {
    await agent.close();
    removeDir(remoteHome);
    removeDir(main.home);
  }
});

test('channel: pin-защита, подмена ключа/сертификата, взаимная аутентификация', async () => {
  const main = makeMain('Mac');
  const remoteHome = makeTempHome('byokdock-pin-');
  let agent = makeAgent(remoteHome);
  try {
    await agent.allowControl(true);
    const dispose = await autoConfirm(agent, true);
    const paired = await pair(agent, main.store);
    dispose();
    const remoteId = paired.device.deviceId;

    // 1) Успешный канал с pin.
    const conn = await connectDevice({ store: main.store, deviceId: remoteId });
    const status = await conn.peer.request('status');
    assert.equal(status.device.deviceId, remoteId);
    assert.equal(JSON.stringify(status).includes(agent.store.getIdentity().privateKey), false);
    conn.peer.close();

    // 2) Сертификат устройства сменился (перегенерация) → pin mismatch.
    const port = agent.agentPort;
    await agent.close();
    fs.unlinkSync(path.join(remoteHome, 'device-tls.json'));
    agent = makeAgent(remoteHome);
    await agent.allowControl(true);
    main.store.updatePin(remoteId, main.store.getMember(remoteId).pin, { host: '127.0.0.1', port: agent.agentPort });
    const pinErr = await connectDevice({ store: main.store, deviceId: remoteId }).then(() => null, (err) => err);
    assert.equal(pinErr.code, 'CHANNEL_PIN_MISMATCH');

    // 2b) Повторное спаривание после смены сертификата обновляет pin, устройство снова доступно.
    const reCode = agent.rotatePairingCode().code;
    const disposeRe = await autoConfirm(agent, true);
    const rePaired = await pairWithDevice({ host: '127.0.0.1', port: agent.agentPort, code: reCode, role: 'remote', store: main.store });
    disposeRe();
    assert.equal(rePaired.role, 'remote');
    assert.notEqual(rePaired.pin, paired.pin);
    assert.equal(main.store.getMember(remoteId).pin, rePaired.pin);
    const connAfterRepair = await connectDevice({ store: main.store, deviceId: remoteId });
    assert.equal((await connAfterRepair.peer.request('status')).device.deviceId, remoteId);
    connAfterRepair.peer.close();

    // 3) Подмена публичного ключа в hello / неверная подпись клиента.
    const member = fakeDevice('Member');
    const attacker = generateDeviceKeys();
    const serverIdentity = { deviceId: agent.identity.deviceId, publicKey: agent.identity.publicKey, privateKey: agent.identity.privateKey };
    const nonce = crypto.randomBytes(32).toString('base64url');
    const clientNonce = crypto.randomBytes(32).toString('base64url');
    const ctx = `byokdock-auth-v1\n${serverIdentity.deviceId}\n${member.deviceId}\n${nonce}\n${clientNonce}`;
    const wrongKeyMessage = {
      type: 'auth',
      deviceId: member.deviceId,
      publicKey: attacker.publicKey,
      nonce: clientNonce,
      signature: signData(attacker.publicKey, attacker.privateKey, `byokdock-auth-v1\n${serverIdentity.deviceId}\n${member.deviceId}\n${nonce}\n${clientNonce}`),
    };
    assert.throws(
      () => verifyClientAuth({ message: wrongKeyMessage, serverIdentity, serverNonce: nonce, member }),
      (err) => err instanceof ChannelError && err.code === 'CHANNEL_IDENTITY_MISMATCH',
    );
    const wrongSigMessage = {
      type: 'auth',
      deviceId: member.deviceId,
      publicKey: member.publicKey,
      nonce: clientNonce,
      signature: signData(attacker.publicKey, attacker.privateKey, ctx),
    };
    assert.throws(
      () => verifyClientAuth({ message: wrongSigMessage, serverIdentity, serverNonce: nonce, member }),
      (err) => err instanceof ChannelError && err.code === 'CHANNEL_AUTH_FAILED',
    );
    const revokedMember = { ...member, revokedAt: new Date().toISOString() };
    assert.throws(
      () => verifyClientAuth({ message: wrongSigMessage, serverIdentity, serverNonce: nonce, member: revokedMember }),
      (err) => err instanceof ChannelError && err.code === 'CHANNEL_NOT_PAIRED',
    );
    assert.throws(
      () => verifyClientAuth({ message: wrongSigMessage, serverIdentity, serverNonce: nonce, member: null }),
      (err) => err instanceof ChannelError && err.code === 'CHANNEL_NOT_PAIRED',
    );

    // 4) Tлайент не примет чужой публичный ключ в hello (проверка authenticateChannelClient).
    const { authenticateChannelClient } = await import('../src/device-channel.mjs');
    const fakeIdentity = generateDeviceKeys();
    let sent = null;
    const framedFake = {
      send: (m) => { sent = m; },
      on: () => {},
      removeListener: () => {},
    };
    const hello = { type: 'hello', protocol: 'byokdock-device/1', deviceId: remoteId, publicKey: attacker.publicKey, name: 'Evil', nonce };
    const err = await authenticateChannelClient({
      framed: framedFake,
      hello,
      identity: {
        deviceId: fakeIdentity.publicKey ? deviceIdFromPublicKey(fakeIdentity.publicKey) : '',
        publicKey: fakeIdentity.publicKey,
        privateKey: fakeIdentity.privateKey,
        expected: { deviceId: remoteId, publicKey: agent.identity.publicKey },
      },
    }).then(() => null, (e) => e);
    assert.equal(err.code, 'CHANNEL_IDENTITY_MISMATCH');
    assert.equal(sent, null);
  } finally {
    await agent.close();
    removeDir(remoteHome);
    removeDir(main.home);
  }
});

// MARK: - Permissions over channel

test('channel: права проверяются на агенте; участник не управляет сервером; sync/отзыв/реконнект', async () => {
  const main = makeMain('Mac');
  const remoteHome = makeTempHome('byokdock-perm-');
  const controller = fakeServerController();
  const agent = makeAgent(remoteHome, { serverController: controller });
  try {
    await agent.allowControl(true);
    const dispose = await autoConfirm(agent, true);
    const paired = await pair(agent, main.store);
    dispose();
    const remoteId = paired.device.deviceId;

    const ownerConn = await connectDevice({ store: main.store, deviceId: remoteId });
    assert.deepEqual(await ownerConn.peer.request('server.status'), { state: 'stopped', port: 8787, running: false });
    assert.equal((await ownerConn.peer.request('server.start')).running, true);
    assert.equal((await ownerConn.peer.request('server.status')).state, 'running');
    assert.equal((await ownerConn.peer.request('server.stop')).running, false);
    assert.equal((await ownerConn.peer.request('server.restart')).running, true);
    assert.deepEqual(controller.calls, ['start', 'stop', 'restart']);

    // Участник без прав: добавим его в команду и синхронизируем на агента.
    const memberHome = makeTempHome('byokdock-member-');
    const memberStore = new TeamStore({ home: memberHome, deviceName: 'Гость' });
    const memberDevice = memberStore.publicDevice();
    const mainTeam = main.store.getTeam();
    const mainIdentity = main.store.getIdentity();
    memberStore.acceptPairing({
      teamInfo: {
        id: mainTeam.id,
        label: mainTeam.label,
        name: mainTeam.name,
        ownerDeviceId: mainTeam.ownerDeviceId,
        createdAt: mainTeam.createdAt,
      },
      main: {
        deviceId: mainIdentity.deviceId,
        name: mainIdentity.name,
        publicKey: mainIdentity.publicKey,
        platform: mainIdentity.platform,
      },
      ownRole: 'member',
    });
    main.store.addPairedDevice({ device: memberDevice, role: 'member', pin: 'c'.repeat(64), address: { host: '127.0.0.1', port: 1 } });
    const snapshot = main.store.buildTeamSyncPayload();
    await ownerConn.peer.request('team.sync', { snapshot });
    memberStore.applyTeamSync(snapshot, { actorId: mainIdentity.deviceId });
    memberStore.updatePin(remoteId, main.store.getMember(remoteId).pin, { host: '127.0.0.1', port: agent.agentPort });
    assert.deepEqual(memberStore.effectivePermissions(memberDevice.deviceId), []);

    const memberConn = await connectDevice({ store: memberStore, deviceId: remoteId });
    const st = await memberConn.peer.request('status');
    assert.equal(st.device.deviceId, remoteId);
    for (const [method, params, expectedCodes] of [
      ['server.status', {}, ['FORBIDDEN']],
      ['server.start', {}, ['FORBIDDEN']],
      ['server.stop', {}, ['FORBIDDEN']],
      ['server.restart', {}, ['FORBIDDEN']],
      ['proxy.http', { method: 'GET', path: '/health' }, ['FORBIDDEN']],
      ['team.sync', { snapshot }, ['FORBIDDEN', 'TEAM_FORBIDDEN']],
    ]) {
      const err = await memberConn.peer.request(method, params).then(() => null, (e) => e);
      assert.ok(err, `${method} должен быть запрещён участнику`);
      assert.ok(expectedCodes.includes(err.code), `${method}: ${err.code}`);
    }
    assert.deepEqual(controller.calls, ['start', 'stop', 'restart']);

    // Владелец выдаёт участнику server.control и синхронизирует — доступ появляется.
    main.store.setPermission({ deviceId: memberDevice.deviceId, permission: 'server.control', enabled: true, actorId: main.store.getIdentity().deviceId });
    await ownerConn.peer.request('team.sync', { snapshot: main.store.buildTeamSyncPayload() });
    const started = await memberConn.peer.request('server.start');
    assert.equal(started.running, true);

    // Отзыв участника: доступ закрывается немедленно и при новом подключении.
    main.store.revokeDevice({ deviceId: memberDevice.deviceId, actorId: main.store.getIdentity().deviceId });
    await ownerConn.peer.request('team.sync', { snapshot: main.store.buildTeamSyncPayload() });
    const revokedErr = await memberConn.peer.request('status').then(() => null, (e) => e);
    assert.equal(revokedErr.code, 'FORBIDDEN');
    memberConn.peer.close();
    memberStore.updatePin(remoteId, main.store.getMember(remoteId).pin, { host: '127.0.0.1', port: agent.agentPort });
    const reconnectErr = await connectDevice({ store: memberStore, deviceId: remoteId }).then(() => null, (e) => e);
    assert.equal(reconnectErr.code, 'CHANNEL_NOT_PAIRED');

    // Обрыв связи: сессия переподключается по pin и снова отвечает.
    ownerConn.peer.close();
    const session = new RemoteDeviceSession({ store: main.store, deviceId: remoteId });
    assert.equal((await session.request('server.status')).running, true);
    await agent._dropConnections();
    await sleep(120);
    const afterDrop = await session.request('server.status', {}, { timeoutMs: 6000 });
    assert.equal(afterDrop.running, true);

    // Перезапуск агента с тем же сертификатом на новом порту: адрес обновлён — reconnect работает.
    const oldPort = agent.agentPort;
    const oldPin = main.store.getMember(remoteId).pin;
    await agent.close();
    const agent2 = makeAgent(remoteHome, { serverController: controller });
    await agent2.allowControl(true);
    main.store.updatePin(remoteId, oldPin, { host: '127.0.0.1', port: agent2.agentPort });
    session.close();
    const session2 = new RemoteDeviceSession({ store: main.store, deviceId: remoteId });
    assert.equal((await session2.request('server.status')).running, true);
    assert.notEqual(agent2.agentPort, oldPort);
    session2.close();
    await agent2.close();

    // После остановки агента — понятная ошибка подключения, а не зависание.
    const downErr = await connectDevice({ store: main.store, deviceId: remoteId }).then(() => null, (e) => e);
    assert.equal(downErr.code, 'CHANNEL_CONNECT_FAILED');

    // Уведомление об отзыве удалённого: агент сбрасывает команду и выключает управление.
    const remoteHome2 = makeTempHome('byokdock-revoke-');
    const main2 = makeMain('Mac2');
    const agent3 = makeAgent(remoteHome2);
    await agent3.allowControl(true);
    const dispose2 = await autoConfirm(agent3, true);
    const paired2 = await pair(agent3, main2.store);
    dispose2();
    const conn2 = await connectDevice({ store: main2.store, deviceId: paired2.device.deviceId });
    await conn2.peer.request('device.revoked', { teamId: main2.store.getTeam().id });
    await sleep(250);
    assert.equal(agent3.store.getTeam(), null);
    assert.equal(agent3.allowed, false);
    conn2.peer.close();
    main2.store.revokeDevice({ deviceId: paired2.device.deviceId, actorId: main2.store.getIdentity().deviceId });
    assert.equal(main2.store.getMember(paired2.device.deviceId).pin, null);
    await agent3.close();
    removeDir(remoteHome2);
    removeDir(main2.home);
    removeDir(memberHome);
  } finally {
    await agent.close().catch(() => {});
    removeDir(remoteHome);
    removeDir(main.home);
  }
});

// MARK: - Proxy

test('proxy: прокси UI/API через защищённый канал, только разрешённые пути, loopback', async () => {
  const main = makeMain('Mac');
  const remoteHome = makeTempHome('byokdock-proxy-');
  let lastAuth = null;
  const fakeUi = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '0.9.0' }));
      return;
    }
    if (req.url === '/api/summary') {
      const ok = req.headers.authorization === 'Bearer test-hub-key';
      lastAuth = req.headers.authorization || null;
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ok ? { version: '0.9.0' } : { error: { message: 'auth' } }));
      return;
    }
    if (req.url === '/ui.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end('console.log(1)');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolve) => fakeUi.listen(0, '127.0.0.1', resolve));
  const uiPort = fakeUi.address().port;
  const controller = fakeServerController(uiPort);
  await controller.start();
  const agent = makeAgent(remoteHome, { serverController: controller, servePort: uiPort });
  try {
    await agent.allowControl(true);
    const dispose = await autoConfirm(agent, true);
    const paired = await pair(agent, main.store);
    dispose();
    const remoteId = paired.device.deviceId;
    const conn = await connectDevice({ store: main.store, deviceId: remoteId });

    const health = await conn.peer.request('proxy.http', { method: 'GET', path: '/health' });
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(Buffer.from(health.bodyBase64, 'base64').toString()), { ok: true, version: '0.9.0' });

    const unauthorized = await conn.peer.request('proxy.http', { method: 'GET', path: '/api/summary' });
    assert.equal(unauthorized.status, 401);
    const authorized = await conn.peer.request('proxy.http', { method: 'GET', path: '/api/summary', headers: { authorization: 'Bearer test-hub-key' } });
    assert.equal(authorized.status, 200);
    assert.equal(lastAuth, 'Bearer test-hub-key');

    const js = await conn.peer.request('proxy.http', { method: 'GET', path: '/ui.js' });
    assert.equal(js.status, 200);
    assert.equal(Buffer.from(js.bodyBase64, 'base64').toString(), 'console.log(1)');
    assert.match(js.contentType, /javascript/);

    for (const badPath of ['/v1/models', '/p/x/v1/models', '/api/../secret', '/api/%2e%2e/secret', 'http://evil.test/health', '/etc/passwd']) {
      const err = await conn.peer.request('proxy.http', { method: 'GET', path: badPath }).then(() => null, (e) => e);
      assert.ok(err, `путь ${badPath} должен быть запрещён`);
      assert.equal(err.code, 'PROXY_BAD_PATH', badPath);
    }
    const badMethod = await conn.peer.request('proxy.http', { method: 'PUT', path: '/health' }).then(() => null, (e) => e);
    assert.equal(badMethod.code, 'PROXY_BAD_PATH');

    // Локальный прокси на 127.0.0.1:0 для «Открыть интерфейс».
    const session = new RemoteDeviceSession({ store: main.store, deviceId: remoteId });
    const proxy = new LocalUiProxy({ session });
    const url = await proxy.start();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const proxiedHealth = await fetch(`${url}health`);
    assert.equal(proxiedHealth.status, 200);
    assert.deepEqual(await proxiedHealth.json(), { ok: true, version: '0.9.0' });
    const proxiedJs = await fetch(`${url}ui.js`);
    assert.equal(proxiedJs.status, 200);
    assert.equal(await proxiedJs.text(), 'console.log(1)');
    const proxiedDenied = await fetch(`${url}v1/models`);
    assert.equal(proxiedDenied.status, 404);
    const proxiedAuth = await fetch(`${url}api/summary`, { headers: { Authorization: 'Bearer test-hub-key' } });
    assert.equal(proxiedAuth.status, 200);
    await proxy.stop();
    session.close();
    conn.peer.close();

    // Сервер не запущен — proxy.http возвращает offline, а не падает.
    await controller.stop();
    const deadPort = await getClosedPort();
    const originalGetPort = agent.server.getPort.bind(agent.server);
    agent.server.getPort = () => deadPort;
    const conn2 = await connectDevice({ store: main.store, deviceId: remoteId });
    const offline = await conn2.peer.request('proxy.http', { method: 'GET', path: '/health' });
    assert.equal(offline.offline, true);
    agent.server.getPort = originalGetPort;
    conn2.peer.close();
  } finally {
    await agent.close();
    if (typeof fakeUi.closeAllConnections === 'function') fakeUi.closeAllConnections();
    await new Promise((resolve) => fakeUi.close(() => resolve()));
    removeDir(remoteHome);
    removeDir(main.home);
  }
});

// MARK: - Real server process

test('remote server: реальный byokdock serve на temp HOME — старт/стоп/перезапуск, прокси, отзыв', async () => {
  const main = makeMain('Mac');
  const remoteHome = makeTempHome('byokdock-real-');
  const servePort = await getClosedPort();
  initGatewayHome(remoteHome);
  const realAgent = new DeviceAgent({
    home: remoteHome,
    version: VERSION,
    lanPort: 0,
    host: '127.0.0.1',
    discoveryPort: null,
    servePort,
    servePassword: PASSWORD,
    binPath: BIN_PATH,
  });
  try {
    await realAgent.allowControl(true);
    const dispose = await autoConfirm(realAgent, true);
    const paired = await pair(realAgent, main.store);
    dispose();
    const remoteId = paired.device.deviceId;

    // remote-команды через DeviceController (как в macOS-приложении/CLI).
    const ctl = new DeviceController({ home: main.home, version: VERSION, agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null } });
    try {
      const initial = await ctl.handleCommand('remote.status', {});
      assert.equal(initial.online, true);
      assert.equal(initial.server.running, false);

      const started = await ctl.handleCommand('remote.start', {});
      assert.equal(started.server.running, true);
      assert.equal(started.server.port, servePort);
      const health = await fetch(`http://127.0.0.1:${servePort}/health`);
      assert.equal(health.status, 200);
      const healthJson = await health.json();
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.version, VERSION);

      const opened = await ctl.handleCommand('remote.open', {});
      assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      const proxiedHealth = await fetch(`${opened.url}health`);
      assert.equal(proxiedHealth.status, 200);
      const proxiedSummary = await fetch(`${opened.url}api/summary`);
      assert.equal(proxiedSummary.status, 401);

      const conn = await connectDevice({ store: main.store, deviceId: remoteId });
      const proxyHealth = await conn.peer.request('proxy.http', { method: 'GET', path: '/health' });
      assert.equal(proxyHealth.status, 200);
      const summary = await conn.peer.request('proxy.http', { method: 'GET', path: '/api/summary' });
      assert.equal(summary.status, 401);
      const bad = await conn.peer.request('proxy.http', { method: 'GET', path: '/v1/models' }).then(() => null, (e) => e);
      assert.equal(bad.code, 'PROXY_BAD_PATH');

      const status = await conn.peer.request('status');
      assert.equal(JSON.stringify(status).includes(PASSWORD), false);
      const offlineSecretFree = JSON.stringify(status);
      assert.equal(offlineSecretFree.includes('vault-test-password'), false);

      const stopped = await ctl.handleCommand('remote.stop', {});
      assert.equal(stopped.server.running, false);
      const healthDown = await fetch(`http://127.0.0.1:${servePort}/health`).then(() => true, () => false);
      assert.equal(healthDown, false);

      const restarted = await ctl.handleCommand('remote.restart', {});
      assert.equal(restarted.server.running, true);
      const statusAfterRestart = await ctl.handleCommand('remote.status', {});
      assert.equal(statusAfterRestart.online, true);
      assert.equal(statusAfterRestart.server.running, true);

      await ctl.handleCommand('remote.stop', {});
      conn.peer.close();

      // Отзыв удалённого: pin удаляется, агент сбрасывает команду и выключает управление.
      const revoked = await ctl.handleCommand('device.revoke', { deviceId: remoteId });
      assert.equal(revoked.wasRemote, true);
      const freshMain = new TeamStore({ home: main.home });
      assert.equal(freshMain.getMember(remoteId).pin, null);
      assert.equal(freshMain.getTeam().remoteDeviceId, null);
      await sleep(350);
      assert.equal(realAgent.store.getTeam(), null);
      assert.equal(realAgent.allowed, false);
      const afterRevoke = await ctl.handleCommand('remote.status', {});
      assert.equal(afterRevoke.online, false);

      const freshMain2 = new TeamStore({ home: main.home });
      const denied = await connectDevice({ store: freshMain2, deviceId: remoteId }).then(() => null, (e) => e);
      assert.equal(denied.code, 'TEAM_MEMBER_REVOKED');
    } finally {
      await ctl.close();
    }
  } finally {
    await realAgent.close();
    removeDir(remoteHome);
    removeDir(main.home);
  }
});

// MARK: - Stdio runtime (путь macOS-приложения)

class RuntimeProc {
  constructor(home) {
    this.proc = spawn(process.execPath, [BIN_PATH, 'device', 'runtime', '--stdio'], {
      env: { ...process.env, BYOKDOCK_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.seq = 1;
    this.pending = new Map();
    this.events = [];
    this.eventWaiters = [];
    this.stdout = '';
    this.stderr = '';
    this.serverState = { state: 'stopped', port: 8787, running: false, pid: null };
    this.serverActions = [];
    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      this.stdout += `${line}\n`;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg && msg.type === 'event') {
        if (msg.event === 'server.control') {
          // Как macOS-приложение: отвечаем на server.control текущим состоянием сервера.
          this.serverActions.push(msg.action);
          if (msg.action === 'start') this.serverState = { ...this.serverState, state: 'running', running: true, pid: 4242 };
          else if (msg.action === 'stop') this.serverState = { ...this.serverState, state: 'stopped', running: false, pid: null };
          else if (msg.action === 'restart') this.serverState = { ...this.serverState, state: 'running', running: true, pid: 4243 };
          this.proc.stdin.write(`${JSON.stringify({ type: 'server.result', requestId: msg.requestId, ok: true, result: this.serverState })}\n`);
        }
        this.events.push(msg);
        for (const waiter of [...this.eventWaiters]) {
          if (waiter.predicate(msg)) {
            this.eventWaiters.splice(this.eventWaiters.indexOf(waiter), 1);
            waiter.resolve(msg);
          }
        }
        return;
      }
      if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    });
    this.proc.stderr.on('data', (chunk) => { this.stderr += String(chunk); });
    this.proc.on('exit', () => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.resolve({ ok: false, error: 'runtime exited', code: 'RUNTIME_EXIT' });
      }
      this.pending.clear();
    });
  }

  send(command, payload = {}, { timeoutMs = 15_000 } = {}) {
    const id = this.seq;
    this.seq += 1;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: 'timeout' });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      this.proc.stdin.write(`${JSON.stringify({ id, command, ...payload })}\n`);
    });
  }

  waitEvent(predicate, timeoutMs = 10_000) {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('event timeout')), timeoutMs);
      this.eventWaiters.push({ predicate, resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
    });
  }

  async finish() {
    this.send('shutdown', {}, { timeoutMs: 3000 });
    const code = await new Promise((resolve) => {
      if (this.proc.exitCode !== null) resolve(this.proc.exitCode);
      else this.proc.once('exit', resolve);
      setTimeout(() => { try { this.proc.kill('SIGKILL'); } catch {} }, 3000).unref();
    });
    return code;
  }
}

test('stdio runtime: device.status, team.create, control.enable, спаривание с подтверждением через событие, без утечек', async () => {
  const runtimeHome = makeTempHome('byokdock-runtime-');
  const main = makeMain('Mac-пульт');
  const runtime = new RuntimeProc(runtimeHome);
  try {
    const status0 = await runtime.send('device.status');
    assert.equal(status0.ok, true);
    assert.equal(status0.version, VERSION);
    assert.equal(status0.control.allowed, false);
    assert.equal(status0.team, null);
    const runtimeDeviceId = status0.device.deviceId;
    assert.match(runtimeDeviceId, /^dev_[0-9a-f]{16}$/);

    const created = await runtime.send('team.create', { label: 'команда', name: 'Дом' });
    assert.equal(created.ok, true);
    assert.equal(created.team.label, 'команда');
    assert.equal(created.team.name, 'Дом');
    assert.equal(created.team.members.length, 1);

    const renamed = await runtime.send('device.name.set', { name: 'Домашний сервер' });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.device.name, 'Домашний сервер');

    // Управление включается только явно; до этого ничего не слушается.
    const enabled = await runtime.send('device.control.set', { enabled: true });
    assert.equal(enabled.ok, true);
    assert.equal(enabled.control.allowed, true);
    assert.match(enabled.control.pairing.code, /^\d{6}$/);
    assert.match(enabled.control.pairing.qrPayload, /^byokdock:\/\/pair\?v=1&device=/);
    const lanPort = enabled.control.lanPort;
    assert.ok(Number.isInteger(lanPort) && lanPort > 0);

    // Спаривание с основного: запускаем pairWithDevice параллельно, runtime должен прислать pairing.pending.
    // v0.12.0: устройство может состоять в нескольких командах — своя команда «Дом» остаётся,
    // а спаривание добавляет ещё одну команду основного устройства.
    const pairAttempt = pairWithDevice({
      host: '127.0.0.1',
      port: lanPort,
      code: enabled.control.pairing.code,
      role: 'remote',
      store: main.store,
    }).then(() => null, (e) => e);
    const pendingEvent = await runtime.waitEvent((e) => e.event === 'pairing.pending');
    assert.equal(pendingEvent.pending.deviceId, main.store.getIdentity().deviceId);
    // Подтверждаем на «удалённом» — но локальная команда уже другая: агент должен вернуть ошибку TEAM_EXISTS.
    const confirmed = await runtime.send('device.pair.confirm', { requestId: pendingEvent.pending.requestId, accept: true });
    assert.equal(confirmed.ok, true);
    const attemptResult = await pairAttempt;
    assert.equal(attemptResult, null);
    const afterPair = await runtime.send('device.status');
    assert.equal(afterPair.teams.length + (afterPair.link ? 1 : 0), 2);
    assert.ok(afterPair.groups.some((g) => g.name === 'Дом'));
    assert.ok(afterPair.groups.some((g) => g.name === main.store.getTeam().name));
    // Освобождаем LAN-порт перед вторым runtime.
    const disabled = await runtime.send('device.control.set', { enabled: false });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.control.allowed, false);

    // Освобождаем роль remote на основном: первое устройство переводим в main.
    const firstRemoteId = main.store.getTeam().remoteDeviceId;
    assert.ok(firstRemoteId);
    main.store.setRole({ deviceId: firstRemoteId, role: 'main' });

    // Чистый runtime без своей команды: полный путь спаривания через событие.
    const runtimeHome2 = makeTempHome('byokdock-runtime2-');
    const runtime2 = new RuntimeProc(runtimeHome2);
    try {
      const st = await runtime2.send('device.status');
      assert.equal(st.ok, true);
      const en = await runtime2.send('device.control.set', { enabled: true });
      assert.equal(en.ok, true);
      const code = en.control.pairing.code;
      const pairPromise = pairWithDevice({
        host: '127.0.0.1',
        port: en.control.lanPort,
        code,
        role: 'remote',
        store: main.store,
      });
      const ev = await runtime2.waitEvent((e) => e.event === 'pairing.pending');
      assert.equal(ev.pending.deviceId, main.store.getIdentity().deviceId);
      assert.equal(ev.pending.role, 'remote');
      const conf = await runtime2.send('device.pair.confirm', { requestId: ev.pending.requestId, accept: true });
      assert.equal(conf.ok, true);
      const paired = await pairPromise;
      assert.equal(paired.role, 'remote');
      const st2 = await runtime2.send('device.status');
      assert.equal(st2.ok, true);
      assert.ok(st2.team);
      assert.equal(st2.team.members.length, 2);
      assert.equal(st2.team.members.find((m) => m.deviceId === st.device.deviceId).role, 'remote');
      assert.equal(main.store.getTeam().remoteDeviceId, paired.device.deviceId);
      // Внутренний device.json содержит приватный ключ, но в stdout runtime его быть не должно.
      const deviceFile = JSON.parse(fs.readFileSync(path.join(runtimeHome2, 'device.json'), 'utf8'));
      assert.equal(runtime2.stdout.includes(deviceFile.privateKey), false);
      assert.equal(runtime2.stdout.includes(PASSWORD), false);
      assert.equal(runtime2.stderr.includes(deviceFile.privateKey), false);
      assert.equal(await runtime2.finish(), 0);
    } finally {
      await runtime2.finish().catch(() => {});
      removeDir(runtimeHome2);
    }

    // У runtime не должно быть секретов в выводе.
    const deviceFile1 = JSON.parse(fs.readFileSync(path.join(runtimeHome, 'device.json'), 'utf8'));
    assert.equal(runtime.stdout.includes(deviceFile1.privateKey), false);
    assert.equal(runtime.stdout.includes('pair-init'), false);
    assert.equal(await runtime.finish(), 0);
  } finally {
    await runtime.finish().catch(() => {});
    removeDir(runtimeHome);
    removeDir(main.home);
  }
});
