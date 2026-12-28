import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempHome, removeDir } from './helpers.mjs';
import { DeviceController } from '../src/device-controller.mjs';
import { pairWithDevice } from '../src/device-pairing.mjs';
import { generateSelfSignedCert } from '../src/device-cert.mjs';
import { ensureHome, saveConfig, vaultPath, configPath } from '../src/config.mjs';
import { createHubKeyRecord, generateHubKey, verifyHubKey } from '../src/auth.mjs';
import { writeVaultFile, readVaultFile, vaultKeys } from '../src/vault.mjs';

const PASSWORD = 'v09-device-vault-password';
const PROVIDER_SECRET = 'sk-shared-provider-secret-777';

function fakeServerController(port = 8787) {
  let state = 'stopped';
  return {
    calls: [],
    async status() { return { state, port, running: state === 'running' }; },
    async start() { this.calls.push('start'); state = 'running'; return { state, port, running: true }; },
    async stop() { this.calls.push('stop'); state = 'stopped'; return { state, port, running: false }; },
    async restart() { this.calls.push('restart'); state = 'running'; return { state, port, running: true }; },
    getPort() { return port; },
    async dispose() { this.calls.push('dispose'); },
  };
}

function initGateway(home, keys = {}) {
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
}

function vaultKeysOf(home) {
  return vaultKeys(readVaultFile(vaultPath(home), PASSWORD));
}

function providersOf(home) {
  return Object.keys(JSON.parse(fs.readFileSync(configPath(home), 'utf8')).providers || {});
}

async function autoConfirm(agent) {
  const handler = (pending) => {
    if (!pending) return;
    try { agent.confirmPairing(pending.requestId, true); } catch { /* already */ }
  };
  agent.on('pairingPending', handler);
  return () => agent.removeListener('pairingPending', handler);
}

async function pairMember(owner, remote, role = 'member') {
  await remote.agent.allowControl(true);
  const code = (await remote.agent.getLocalStatus()).control.pairing.code;
  const dispose = await autoConfirm(remote.agent);
  const paired = await pairWithDevice({ host: '127.0.0.1', port: remote.agent.agentPort, code, role, store: owner.store });
  dispose();
  return paired;
}

test('v0.9 devices: командный ключ и личный ключ другому устройству через канал; права', async () => {
  const ownerHome = makeTempHome('byokdock-v09-owner-');
  const memberHome = makeTempHome('byokdock-v09-member-');
  const logs = [];
  const owner = new DeviceController({
    home: ownerHome,
    serverController: fakeServerController(),
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null, vaultPassword: PASSWORD },
    logger: (line) => logs.push(String(line)),
  });
  const member = new DeviceController({
    home: memberHome,
    serverController: fakeServerController(),
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null, vaultPassword: PASSWORD },
    logger: (line) => logs.push(String(line)),
  });
  try {
    await owner.handleCommand('team.create', { label: 'команда', name: 'Дом' });
    const paired = await pairMember(owner, member, 'member');
    const memberId = member.store.ensureIdentity().deviceId;
    assert.equal(paired.device.deviceId, memberId);
    const ownerId = owner.store.ensureIdentity().deviceId;

    // Участник без keys.view/keys.sync/keys.manage не получает даже список записей ключей.
    const keysStateDenied = await member.agent.handleRemoteRequest(memberId, 'keys.state', {}).then(() => null, (e) => e);
    assert.ok(keysStateDenied && keysStateDenied.code === 'FORBIDDEN');

    // Командный ключ создаёт владелец; member получает запись через keys.sync.
    const created = await owner.handleCommand('keys.create', { type: 'team', label: 'Общий' });
    assert.equal(created.ok, true);
    assert.match(created.secretKey, /^byokdock_/);
    const teamKeyId = created.key.id;
    assert.equal(member.agent.keys.get(teamKeyId) !== null, true);
    assert.equal(
      verifyHubKey(created.secretKey, member.agent.keys.localAuthRecords().find((r) => r.keyId === teamKeyId)),
      true,
    );
    // В статусе нет секрета.
    const statusMember = await member.handleCommand('device.status');
    assert.equal(JSON.stringify(statusMember).includes(created.secretKey), false);
    assert.equal(JSON.stringify(statusMember).includes('keyHash'), false);

    // Участник не может создать командный ключ без keys.manage.
    const denied = await member.handleCommand('keys.create', { type: 'team', label: 'Нельзя' }).then(() => null, (e) => e);
    assert.equal(denied.code, 'KEY_FORBIDDEN');

    // Владелец создаёт личный ключ для member: доставка по каналу (keys.deliver.push),
    // запись ключа приходит через keys.sync, значение можно показать один раз.
    const forMember = await owner.handleCommand('keys.create', { type: 'personal', label: 'Личный member', deviceId: memberId });
    assert.equal(forMember.key.deviceId, memberId);
    assert.equal(forMember.key.type, 'personal');
    assert.equal(member.agent.keys.get(forMember.key.id) !== null, true);
    const memberStatusAfter = await member.handleCommand('device.status');
    assert.equal(memberStatusAfter.keys.personal.revealAvailable, true);
    const revealed = await member.handleCommand('keys.reveal', { keyId: forMember.key.id });
    assert.equal(revealed.reveal.secretKey, forMember.secretKey);
    const revealAgain = await member.handleCommand('keys.reveal', { keyId: forMember.key.id }).then(() => null, (e) => e);
    assert.equal(revealAgain.code, 'KEY_NO_REVEAL');
    assert.equal(verifyHubKey(forMember.secretKey, member.agent.keys.localAuthRecords().find((r) => r.keyId === forMember.key.id)), true);
    // keys.receive (если устройство само спрашивает) не ломается и не возвращает ключей дважды.
    const receive = await member.handleCommand('keys.receive', {});
    assert.equal(receive.ok, true);

    // Владелец выдаёт member keys.manage; после синхронизации member создаёт ключ сам и он доходит до владельца.
    owner.store.setPermission({ deviceId: memberId, permission: 'keys.manage', enabled: true, actorId: ownerId });
    await owner.syncTeamToAll();
    const memberKey = await member.handleCommand('keys.create', { type: 'team', label: 'От member' });
    assert.equal(memberKey.ok, true);
    // Канал инициирует владелец: его sync.now забирает запись ключа от member.
    await owner.handleCommand('sync.now');
    assert.equal(owner.agent.keys.get(memberKey.key.id) !== null, true);
    assert.equal(
      verifyHubKey(memberKey.secretKey, owner.agent.keys.localAuthRecords().find((r) => r.keyId === memberKey.key.id)),
      true,
    );

    // Заменить свой ключ (member → свой личный).
    const own = 'byokdock_member_chosen_key_0123456789abcdef';
    const setOwn = await member.handleCommand('keys.personal.set', { value: own, label: 'Свой' });
    assert.equal(setOwn.secretKey, own);
    await owner.handleCommand('sync.now');
    assert.equal(owner.agent.keys.get(setOwn.key.id) !== null, true);
    assert.equal(verifyHubKey(own, owner.agent.keys.localAuthRecords().find((r) => r.keyId === setOwn.key.id)), true);

    // В логах нет секретов и пароля.
    const logText = logs.join('\n');
    assert.equal(logText.includes(PASSWORD), false);
    assert.equal(logText.includes(created.secretKey), false);
    assert.equal(logText.includes(forMember.secretKey), false);
    assert.equal(logText.includes(own), false);
  } finally {
    await owner.close();
    await member.close();
    removeDir(ownerHome);
    removeDir(memberHome);
  }
});

test('v0.9 devices: голосование за удаление BYOK-ключа (member офлайн → sync.now), настройки и оверлей-данные', async () => {
  const ownerHome = makeTempHome('byokdock-v09-vote-owner-');
  const memberHome = makeTempHome('byokdock-v09-vote-member-');
  const owner = new DeviceController({
    home: ownerHome,
    serverController: fakeServerController(),
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null, vaultPassword: PASSWORD },
  });
  const member = new DeviceController({
    home: memberHome,
    serverController: fakeServerController(),
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null, vaultPassword: PASSWORD },
  });
  try {
    await owner.handleCommand('team.create', { label: 'команда', name: 'Дом' });
    await pairMember(owner, member, 'member');
    const memberId = member.store.ensureIdentity().deviceId;
    const ownerId = owner.store.ensureIdentity().deviceId;

    const key = await owner.handleCommand('keys.create', { type: 'team', label: 'Удаляемый' });
    const keyId = key.key.id;

    // Владелец начинает голосование; member по умолчанию не голосует.
    const started = await owner.handleCommand('vote.start', { keyKind: 'byok', keyId, keyLabel: 'Удаляемый' });
    assert.equal(started.ok, true);
    assert.equal(started.proposal.eligible.includes(memberId), false);
    // Синхронизация доставляет голосование member (офлайн-очередь при открытии).
    await owner.syncTeamToAll();
    let memberStatus = await member.handleCommand('device.status');
    assert.equal(memberStatus.votes.pending.length, 0);
    const notEligible = await member.handleCommand('vote.cast', { proposalId: started.proposal.id, choice: 'yes' }).then(() => null, (e) => e);
    assert.equal(notEligible.code, 'VOTE_NOT_ELIGIBLE');

    // Включаем участие участников в настройках голосования.
    const settings = await owner.handleCommand('vote.settings.set', { membersAllowed: true });
    assert.equal(settings.team.settings.vote.membersAllowed, true);
    await owner.syncTeamToAll();
    memberStatus = await member.handleCommand('device.status');
    assert.equal(memberStatus.votes.pending.length, 1);
    assert.equal(memberStatus.votes.pending[0].id, started.proposal.id);
    assert.equal(memberStatus.votes.pending[0].canVote, true);
    const pending = memberStatus.votes.pending[0];
    assert.equal(pending.keyKind, 'byok');
    assert.equal(pending.keyLabel, 'Удаляемый');
    assert.equal(pending.initiatedBy, ownerId);
    const ownerName = (await owner.handleCommand('device.status')).device.name;
    assert.equal(pending.initiatedByName, ownerName);
    // В данных для оверлея нет секретов.
    assert.equal(JSON.stringify(memberStatus.votes).includes(key.secretKey), false);

    // Member голосует «Да» (локально; канал к владельцу инициирует владелец).
    const memberVote = await member.handleCommand('vote.cast', { proposalId: started.proposal.id, choice: 'yes' });
    assert.equal(memberVote.proposal.votes.yes, 1);
    assert.equal(memberVote.proposal.status, 'open');
    // Повторный голос идемпотентен.
    const repeat = await member.handleCommand('vote.cast', { proposalId: started.proposal.id, choice: 'yes' });
    assert.equal(repeat.proposal.votes.yes, 1);
    // Владелец синхронизируется: забирает голос member и голосует «Да» → passed → ключ отозван у обоих.
    await owner.handleCommand('sync.now');
    const afterPull = await owner.handleCommand('device.status');
    const open = afterPull.votes.open.find((p) => p.id === started.proposal.id);
    assert.ok(open);
    assert.equal(open.votes.yes, 1);
    const ownerVote = await owner.handleCommand('vote.cast', { proposalId: started.proposal.id, choice: 'yes' });
    assert.equal(ownerVote.proposal.status, 'passed');
    assert.equal(ownerVote.proposal.applied, true);
    assert.equal(owner.agent.keys.get(keyId).revokedAt !== null, true);
    // Member получает итог при синхронизации и тоже отзывает ключ.
    await owner.handleCommand('sync.now');
    assert.equal(member.agent.keys.get(keyId).revokedAt !== null, true);
    const memberAfter = await member.handleCommand('device.status');
    assert.equal(memberAfter.votes.pending.length, 0);
    assert.equal(memberAfter.votes.history.some((p) => p.id === started.proposal.id && p.status === 'passed'), true);
    // Отозванный ключ больше не принимается сервером.
    assert.equal(member.agent.keys.localAuthRecords().some((r) => r.keyId === keyId), false);

    // Голосование с равенством не удаляет ключ.
    const key2 = await owner.handleCommand('keys.create', { type: 'team', label: 'Равенство' });
    const p2 = await owner.handleCommand('vote.start', { keyKind: 'byok', keyId: key2.key.id, keyLabel: 'Равенство' });
    await owner.handleCommand('sync.now');
    await member.handleCommand('vote.cast', { proposalId: p2.proposal.id, choice: 'no' });
    await owner.handleCommand('sync.now');
    const tieVote = await owner.handleCommand('vote.cast', { proposalId: p2.proposal.id, choice: 'yes' });
    assert.equal(tieVote.proposal.status, 'rejected');
    assert.equal(owner.agent.keys.get(key2.key.id).revokedAt, null);
  } finally {
    await owner.close();
    await member.close();
    removeDir(ownerHome);
    removeDir(memberHome);
  }
});

test('v0.9 devices: синхронизация vault только при keys.sync у обоих; union; удаление ключа провайдера голосованием', async () => {
  const ownerHome = makeTempHome('byokdock-v09-sync-owner-');
  const memberHome = makeTempHome('byokdock-v09-sync-member-');
  initGateway(ownerHome, { shared: PROVIDER_SECRET });
  initGateway(memberHome, { own: 'sk-own-member-111' });
  const owner = new DeviceController({
    home: ownerHome,
    serverController: fakeServerController(),
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null, vaultPassword: PASSWORD },
  });
  const member = new DeviceController({
    home: memberHome,
    serverController: fakeServerController(),
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null, vaultPassword: PASSWORD },
  });
  try {
    await owner.handleCommand('team.create', { label: 'команда', name: 'Дом' });
    await pairMember(owner, member, 'member');
    const memberId = member.store.ensureIdentity().deviceId;
    const ownerId = owner.store.ensureIdentity().deviceId;

    // По умолчанию у member нет keys.sync: синхронизация не проходит.
    assert.equal(owner.agent._syncEnabledLocal(), true);
    assert.equal(member.agent._syncEnabledLocal(), false);
    let summary = await owner.handleCommand('sync.now');
    const peer1 = summary.summary.devices[memberId];
    assert.ok(peer1);
    assert.equal(peer1.syncPulled, undefined);
    assert.equal(peer1.syncPushError, 'SYNC_DISABLED');
    assert.deepEqual(Object.keys(vaultKeysOf(ownerHome)), ['shared']);
    assert.deepEqual(Object.keys(vaultKeysOf(memberHome)), ['own']);

    // Владелец выдаёт member keys.sync — синхронизация включается на обоих.
    owner.store.setPermission({ deviceId: memberId, permission: 'keys.sync', enabled: true, actorId: ownerId });
    await owner.syncTeamToAll();
    assert.equal(member.agent._syncEnabledLocal(), true);
    summary = await owner.handleCommand('sync.now');
    const peer2 = summary.summary.devices[memberId];
    assert.equal(peer2.syncPulled, true);
    assert.equal(peer2.syncPushed, true);
    // Union: member получил shared, owner получил own.
    assert.deepEqual(Object.keys(vaultKeysOf(memberHome)).sort(), ['own', 'shared']);
    assert.deepEqual(Object.keys(vaultKeysOf(ownerHome)).sort(), ['own', 'shared']);
    assert.equal(vaultKeysOf(memberHome).shared, PROVIDER_SECRET);
    assert.deepEqual(providersOf(memberHome).sort(), ['own', 'shared']);
    // В статусах и логах нет секретов/пароля.
    const statusOwner = await owner.handleCommand('device.status');
    const statusMember = await member.handleCommand('device.status');
    for (const status of [statusOwner, statusMember]) {
      const text = JSON.stringify(status);
      assert.equal(text.includes(PASSWORD), false);
      assert.equal(text.includes(PROVIDER_SECRET), false);
      assert.equal(text.includes('sk-own-member-111'), false);
    }

    // Отзыв member: владелец больше не синхронизируется с ним, pin удалён, доступ закрыт.
    owner.store.revokeDevice({ deviceId: memberId, actorId: ownerId });
    await owner.syncTeamToAll();
    summary = await owner.handleCommand('sync.now');
    assert.equal(summary.summary.devices[memberId], undefined);
    assert.ok(owner.store.getMember(memberId).revokedAt);
    assert.equal(owner.store.getMember(memberId).pin, null);
    // Повторный запрос member о синхронизации к владельцу отклоняется (устройство отозвано на агенте владельца).
    const revokedErr = await owner.agent.handleRemoteRequest(memberId, 'sync.pull', {}).then(() => null, (e) => e);
    assert.ok(revokedErr && revokedErr.code === 'FORBIDDEN');

    // Голосование за удаление ключа провайдера: включаем member голос и синхронизацию заново.
    // (Отозванный member не голосует — используем нового member2? Проще: не отзывать в этом сценарии.)
  } finally {
    await owner.close();
    await member.close();
    removeDir(ownerHome);
    removeDir(memberHome);
  }
});

test('v0.9 devices: удаление ключа провайдера только голосованием (owner+member), синхронизируется на member', async () => {
  const ownerHome = makeTempHome('byokdock-v09-del-owner-');
  const memberHome = makeTempHome('byokdock-v09-del-member-');
  initGateway(ownerHome, { dead: 'sk-dead-000', keep: 'sk-keep-111' });
  initGateway(memberHome, { own: 'sk-own-222' });
  const owner = new DeviceController({
    home: ownerHome,
    serverController: fakeServerController(),
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null, vaultPassword: PASSWORD },
  });
  const member = new DeviceController({
    home: memberHome,
    serverController: fakeServerController(),
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null, vaultPassword: PASSWORD },
  });
  try {
    await owner.handleCommand('team.create', { label: 'команда', name: 'Дом' });
    await pairMember(owner, member, 'member');
    const memberId = member.store.ensureIdentity().deviceId;
    const ownerId = owner.store.ensureIdentity().deviceId;
    owner.store.setPermission({ deviceId: memberId, permission: 'keys.sync', enabled: true, actorId: ownerId });
    owner.store.updateVoteSettings({ membersAllowed: true, actorId: ownerId });
    await owner.syncTeamToAll();
    await owner.handleCommand('sync.now');
    assert.equal(vaultKeysOf(memberHome).dead, 'sk-dead-000');

    // Прямое удаление без голосования недоступно (команда/сервер).
    const start = await owner.handleCommand('vote.start', { keyKind: 'provider', keyId: 'dead', keyLabel: 'dead' });
    assert.equal(start.proposal.eligible.includes(memberId), true);
    await owner.syncTeamToAll();
    await member.handleCommand('sync.now');
    const memberPending = await member.handleCommand('device.status');
    assert.equal(memberPending.votes.pending.length, 1);
    // Member «Нет», владелец пока не голосовал → по сроку/равенству: проверим равенство.
    await member.handleCommand('vote.cast', { proposalId: start.proposal.id, choice: 'no' });
    await owner.handleCommand('sync.now');
    const ownerAfterPull = await owner.handleCommand('device.status');
    assert.equal(ownerAfterPull.votes.open.find((p) => p.id === start.proposal.id).votes.no, 1);
    // Пока равенство 0:1 — ещё open; владелец «Да» → 1:1 → ключ остаётся.
    const tie = await owner.handleCommand('vote.cast', { proposalId: start.proposal.id, choice: 'yes' });
    assert.equal(tie.proposal.status, 'rejected');
    assert.equal(vaultKeysOf(ownerHome).dead, 'sk-dead-000');

    // Второе голосование: владелец «Да», member «Да» → passed → удаление у обоих.
    const start2 = await owner.handleCommand('vote.start', { keyKind: 'provider', keyId: 'dead', keyLabel: 'dead' });
    await owner.syncTeamToAll();
    await member.handleCommand('sync.now');
    await member.handleCommand('vote.cast', { proposalId: start2.proposal.id, choice: 'yes' });
    await owner.handleCommand('sync.now');
    const final = await owner.handleCommand('vote.cast', { proposalId: start2.proposal.id, choice: 'yes' });
    assert.equal(final.proposal.status, 'passed');
    assert.equal(final.proposal.applied, true);
    assert.equal(Object.hasOwn(vaultKeysOf(ownerHome), 'dead'), false);
    assert.equal(vaultKeysOf(ownerHome).keep, 'sk-keep-111');
    assert.equal(providersOf(ownerHome).includes('dead'), false);
    // Синхронизируем итог и tombstone → member тоже удалил dead, остальные ключи целы.
    await owner.handleCommand('sync.now');
    await owner.handleCommand('sync.now');
    await member.handleCommand('sync.now');
    const memberKeys = vaultKeysOf(memberHome);
    assert.equal(Object.hasOwn(memberKeys, 'dead'), false);
    assert.equal(Object.hasOwn(memberKeys, 'own'), true);
    assert.equal(Object.hasOwn(memberKeys, 'keep'), true);
    assert.equal(readVaultFile(vaultPath(ownerHome), PASSWORD).keys.keep, 'sk-keep-111');
  } finally {
    await owner.close();
    await member.close();
    removeDir(ownerHome);
    removeDir(memberHome);
  }
});
