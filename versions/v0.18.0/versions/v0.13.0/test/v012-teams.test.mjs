import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempHome, removeDir } from './helpers.mjs';
import {
  TeamStore,
  TeamError,
  PERMISSIONS,
  TEAM_STATE_SCHEMA_VERSION,
  GROUP_NAME_MAX,
} from '../src/team.mjs';
import { TeamKeyStore } from '../src/team-keys.mjs';
import { VoteStore } from '../src/vote-store.mjs';
import { DeviceController } from '../src/device-controller.mjs';
import { generateDeviceKeys, deviceIdFromPublicKey } from '../src/device-identity.mjs';

function fakeDevice(name) {
  const keys = generateDeviceKeys();
  return {
    deviceId: deviceIdFromPublicKey(keys.publicKey),
    name,
    publicKey: keys.publicKey,
    platform: 'Linux',
    pin: 'a'.repeat(64),
    address: { host: '127.0.0.1', port: 8788 },
  };
}

function makeStore(prefix = 'byokdock-v012-', name = 'Главный Mac') {
  const home = makeTempHome(prefix);
  const store = new TeamStore({ home, deviceName: name });
  return { home, store };
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof TeamError && err.code === code);
}

test('v0.12: миграция v0.11 team.json → первая команда, название сохраняется, связки нет', () => {
  const { home, store } = makeStore('byokdock-v012-migrate-');
  try {
    const owner = store.getIdentity();
    store.createTeam({ label: 'команда', name: 'Старая команда' });
    const legacy = store.getTeam();
    const main = fakeDevice('Ноутбук');
    store.addPairedDevice({ device: main, role: 'main', pin: main.pin, address: main.address });
    const migratedTeam = store.getTeam();
    const legacyFile = {
      schemaVersion: 1,
      team: {
        ...migratedTeam,
        label: 'связка',
        name: 'Дом',
      },
    };
    fs.writeFileSync(path.join(home, 'team.json'), `${JSON.stringify(legacyFile, null, 2)}\n`, { mode: 0o600 });

    const next = new TeamStore({ home });
    const team = next.getTeam();
    assert.ok(team);
    assert.equal(team.id, legacy.id);
    assert.equal(team.name, 'Дом', 'название v0.11 сохраняется');
    assert.equal(team.label, 'команда', 'старая команда становится первой командой');
    assert.equal(team.ownerDeviceId, owner.deviceId);
    assert.equal(team.members.length, 2);
    assert.ok(team.members.some((m) => m.deviceId === main.deviceId && m.role === 'main'));
    const collections = next.getCollections();
    assert.equal(collections.teams.length, 1);
    assert.equal(collections.link, null, 'связки после миграции нет');
    assert.equal(collections.activeId, legacy.id);
    const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'team.json'), 'utf8'));
    assert.equal(onDisk.schemaVersion, TEAM_STATE_SCHEMA_VERSION);
    assert.equal(onDisk.teams.length, 1);
    assert.equal(onDisk.link, null);
    assert.equal(onDisk.activeId, legacy.id);
    assert.equal((fs.statSync(path.join(home, 'team.json')).mode & 0o777), 0o600);
    const pub = next.publicTeam();
    assert.equal(pub.link, null);
    assert.equal(pub.teams.length, 1);
    assert.equal(pub.teams[0].name, 'Дом');
    assert.equal(pub.groups.length, 1);
  } finally {
    removeDir(home);
  }
});

test('v0.12: миграция пустого v0.11 team.json не создаёт лишних сущностей', () => {
  const { home, store } = makeStore('byokdock-v012-empty-');
  try {
    store.ensureIdentity();
    fs.writeFileSync(path.join(home, 'team.json'), JSON.stringify({ schemaVersion: 1, team: null }), { mode: 0o600 });
    const next = new TeamStore({ home });
    assert.equal(next.getTeam(), null);
    assert.deepEqual(next.getCollections().teams, []);
    assert.equal(next.getCollections().link, null);
  } finally {
    removeDir(home);
  }
});

test('v0.12: несколько команд и одна связка; устройство одновременно в связке и командах', () => {
  const { home, store } = makeStore('byokdock-v012-multi-');
  try {
    const link = store.createTeam({ label: 'связка' });
    assert.equal(link.name, 'Моя связка');
    assert.equal(link.label, 'связка');
    expectCode(() => store.createTeam({ label: 'связка', name: 'Вторая' }), 'TEAM_LINK_EXISTS');

    const teamA = store.createTeam({ label: 'команда', name: 'Студия' });
    const teamB = store.createTeam({ label: 'команда', name: 'Друзья' });
    assert.equal(teamA.name, 'Студия');
    assert.equal(teamB.name, 'Друзья');
    assert.notEqual(teamA.id, teamB.id);
    assert.notEqual(link.id, teamA.id);
    assert.equal(store.getActiveId(), teamB.id, 'новая группа становится активной');
    assert.equal(store.getTeam().id, teamB.id);

    const mainA = fakeDevice('Ноут-А');
    const mainB = fakeDevice('Ноут-Б');
    store.addPairedDevice({ teamId: teamA.id, device: mainA, role: 'main', pin: mainA.pin, address: mainA.address });
    store.addPairedDevice({ teamId: teamB.id, device: mainB, role: 'member', pin: mainB.pin, address: mainB.address });
    // Связка не изменилась от действий в командах.
    assert.equal(store.getTeam(link.id).members.length, 1);
    assert.equal(store.getTeam(teamA.id).members.length, 2);
    assert.equal(store.getTeam(teamB.id).members.length, 2);

    // Активная переключается и сохраняется.
    store.setActiveTeam(link.id);
    assert.equal(store.getTeam().id, link.id);
    const reloaded = new TeamStore({ home });
    assert.equal(reloaded.getActiveId(), link.id);
    assert.equal(reloaded.getTeam().id, link.id);
    const collections = reloaded.getCollections();
    assert.equal(collections.teams.length, 2);
    assert.equal(collections.link.id, link.id);
    assert.equal(collections.teams[0].name, 'Студия');
    assert.equal(collections.teams[1].name, 'Друзья');

    const pub = reloaded.publicTeam();
    assert.equal(pub.link.id, link.id);
    assert.equal(pub.link.kind, 'link');
    assert.equal(pub.teams.length, 2);
    assert.equal(pub.groups.length, 3);
    assert.equal(pub.team.id, link.id);
    assert.equal(pub.activeKind, 'link');
    assert.ok(pub.teams.every((t) => t.kind === 'team'));
    assert.deepEqual(pub.teams.map((t) => t.name).sort(), ['Друзья', 'Студия']);
    // Публичный снимок не содержит секретов/приватных ключей/pin.
    const json = JSON.stringify(pub);
    assert.equal(json.includes('privateKey'), false);
    assert.equal(json.includes(mainA.pin), false);
  } finally {
    removeDir(home);
  }
});

test('v0.12: названия 1–40, значения по умолчанию, переименование владельцем и с правом', () => {
  const { home, store } = makeStore('byokdock-v012-names-');
  try {
    assert.equal(GROUP_NAME_MAX, 40);
    const team = store.createTeam({ label: 'команда' });
    assert.equal(team.name, 'Моя команда');
    assert.equal(store.createTeam({ label: 'команда', name: '   ' }).name, 'Моя команда');
    expectCode(() => store.createTeam({ label: 'команда', name: 'a'.repeat(41) }), 'TEAM_BAD_NAME');
    expectCode(() => store.createTeam({ label: 'команда', name: 'bad\nname' }), 'TEAM_BAD_NAME');
    const exact40 = 'я'.repeat(40);
    const team40 = store.createTeam({ label: 'команда', name: exact40 });
    assert.equal(team40.name, exact40);

    // Владелец переименовывает активную команду.
    store.setActiveTeam(team.id);
    const owner = store.getIdentity().deviceId;
    const renamed = store.renameTeam({ teamId: team.id, name: 'Новая студия', actorId: owner });
    assert.equal(renamed.name, 'Новая студия');
    expectCode(() => store.renameTeam({ teamId: team.id, name: 'x'.repeat(41), actorId: owner }), 'TEAM_BAD_NAME');
    expectCode(() => store.renameTeam({ teamId: team.id, name: '', actorId: owner }), 'TEAM_BAD_NAME');
    expectCode(() => store.renameTeam({ teamId: team.id, label: 'связка', name: 'Нельзя', actorId: owner }), 'TEAM_BAD_LABEL');

    const main = fakeDevice('Основное');
    const member = fakeDevice('Участник');
    store.addPairedDevice({ teamId: team.id, device: main, role: 'main', pin: main.pin, address: main.address });
    store.addPairedDevice({ teamId: team.id, device: member, role: 'member', pin: member.pin, address: member.address });
    // Основное без team.manage не переименовывает.
    expectCode(() => store.renameTeam({ teamId: team.id, name: 'Чужое имя', actorId: main.deviceId }), 'TEAM_FORBIDDEN');
    // Участник без права — тоже нет.
    expectCode(() => store.renameTeam({ teamId: team.id, name: 'Чужое имя', actorId: member.deviceId }), 'TEAM_FORBIDDEN');
    // Владелец выдаёт team.manage — теперь может.
    store.setPermission({ teamId: team.id, deviceId: main.deviceId, permission: 'team.manage', enabled: true, actorId: owner });
    const byMain = store.renameTeam({ teamId: team.id, name: 'Имя от основного', actorId: main.deviceId });
    assert.equal(byMain.name, 'Имя от основного');
    // Участник с team.manage тоже может.
    store.setPermission({ teamId: team.id, deviceId: member.deviceId, permission: 'team.manage', enabled: true, actorId: owner });
    const byMember = store.renameTeam({ teamId: team.id, name: 'Имя от участника', actorId: member.deviceId });
    assert.equal(byMember.name, 'Имя от участника');
    // Другая команда не переименовалась.
    assert.equal(store.getTeam(team40.id).name, exact40);
    // Имя устройства по-прежнему до 48 символов.
    assert.equal(store.renameDevice('у'.repeat(48)).name.length, 48);
  } finally {
    removeDir(home);
  }
});

test('v0.12: права и роли прежние; один remote на команду; владелец защищён', () => {
  const { home, store } = makeStore('byokdock-v012-perms-');
  try {
    const teamA = store.createTeam({ label: 'команда', name: 'А' });
    const teamB = store.createTeam({ label: 'команда', name: 'Б' });
    const owner = store.getIdentity().deviceId;
    const mainA = fakeDevice('main-A');
    const remoteA = fakeDevice('remote-A');
    const remoteB = fakeDevice('remote-B');
    const memberA = fakeDevice('member-A');
    store.addPairedDevice({ teamId: teamA.id, device: mainA, role: 'main', pin: mainA.pin, address: mainA.address });
    store.addPairedDevice({ teamId: teamA.id, device: remoteA, role: 'remote', pin: remoteA.pin, address: remoteA.address });
    store.addPairedDevice({ teamId: teamB.id, device: remoteB, role: 'remote', pin: remoteB.pin, address: remoteB.address });
    store.addPairedDevice({ teamId: teamA.id, device: memberA, role: 'member', pin: memberA.pin, address: memberA.address });
    // В каждой команде свой remote — ограничение на команду, не на устройство.
    assert.equal(store.getTeam(teamA.id).remoteDeviceId, remoteA.deviceId);
    assert.equal(store.getTeam(teamB.id).remoteDeviceId, remoteB.deviceId);
    const remoteA2 = fakeDevice('remote-A2');
    expectCode(() => store.addPairedDevice({
      teamId: teamA.id, device: remoteA2, role: 'remote', pin: remoteA2.pin, address: remoteA2.address,
    }), 'TEAM_REMOTE_EXISTS');

    // Владелец получает все права и не понижается.
    assert.deepEqual(store.effectivePermissions(owner, teamA.id), [...PERMISSIONS]);
    expectCode(() => store.setRole({ teamId: teamA.id, deviceId: owner, role: 'main', actorId: owner }), 'TEAM_OWNER_PROTECTED');
    expectCode(() => store.setPermission({ teamId: teamA.id, deviceId: owner, permission: 'keys.view', enabled: false, actorId: owner }), 'TEAM_OWNER_ALL');
    expectCode(() => store.setRole({ teamId: teamA.id, deviceId: mainA.deviceId, role: 'owner', actorId: owner }), 'TEAM_BAD_ROLE');

    // Владелец может выдать любые права любому, кроме владельца.
    for (const permission of PERMISSIONS) {
      store.setPermission({ teamId: teamA.id, deviceId: memberA.deviceId, permission, enabled: true, actorId: owner });
    }
    assert.deepEqual(store.effectivePermissions(memberA.deviceId, teamA.id).sort(), [...PERMISSIONS].sort());
    // Основное устройство в команде Б осталось без прав команды А.
    assert.equal(store.can(mainA.deviceId, 'team.manage', teamA.id), false);
    assert.equal(store.getMember(mainA.deviceId, teamB.id), null);

    // Передача владения в А не меняет Б.
    store.transferOwnership({ teamId: teamA.id, deviceId: mainA.deviceId, actorId: owner });
    assert.equal(store.getTeam(teamA.id).ownerDeviceId, mainA.deviceId);
    assert.equal(store.getTeam(teamB.id).ownerDeviceId, owner);
    assert.equal(store.getTeam(teamB.id).members.length, 2);
    // Старый владелец стал основным в А и потерял право управлять.
    const oldInA = store.getMember(owner, teamA.id);
    assert.equal(oldInA.role, 'main');
    assert.equal(store.can(owner, 'team.manage', teamA.id), false);
    // Передать владение обратно может новый владелец.
    store.transferOwnership({ teamId: teamA.id, deviceId: owner, actorId: mainA.deviceId });
    assert.equal(store.getTeam(teamA.id).ownerDeviceId, owner);
  } finally {
    removeDir(home);
  }
});

test('v0.12: активная команда используется старыми ключами/голосованием/синком; переключение активной', () => {
  const { home, store } = makeStore('byokdock-v012-active-');
  try {
    const link = store.createTeam({ label: 'связка', name: 'Дом' });
    const team = store.createTeam({ label: 'команда', name: 'Студия' });
    const owner = store.getIdentity().deviceId;
    const main = fakeDevice('Ноут');
    store.addPairedDevice({ teamId: team.id, device: main, role: 'main', pin: main.pin, address: main.address });
    const keys = new TeamKeyStore({ home, teamStore: store });
    const votes = new VoteStore({ home, teamStore: store });

    // Активная — команда «Студия»: ключ и голосование создаются в ней.
    store.setActiveTeam(team.id);
    const key = keys.createKey({ type: 'team', label: 'Общий', actorId: owner });
    assert.ok(key.secretKey.startsWith('byokdock_'));
    assert.equal(keys.publicState().records.length, 1);
    const proposal = votes.startProposal({
      keyKind: 'byok', keyId: key.record.id, keyLabel: key.record.label, actorId: owner, durationHours: 24,
    });
    assert.ok(proposal.id.startsWith('vote_'));
    assert.equal(store.publicTeam().team.id, team.id);
    assert.equal(store.getSettings(team.id).vote.membersAllowed, false);

    // Переключаем активную на связку: старые API видят связку, данные команды сохраняются.
    store.setActiveTeam(link.id);
    assert.equal(store.getTeam().id, link.id);
    assert.equal(store.publicTeam().team.id, link.id);
    assert.equal(store.getTeamById(team.id).name, 'Студия');
    // Голосование по-прежнему доступно в своей команде по id.
    assert.equal(votes.getProposal(proposal.id).id, proposal.id);
    // Возврат активной — ключ и голос на месте.
    store.setActiveTeam(team.id);
    assert.equal(keys.publicState().records.length, 1);
    assert.equal(keys.publicState().records[0].id, key.record.id);
    assert.equal(Array.isArray(votes.publicState({ deviceId: owner }).pending), true);
    // Переключение на несуществующую — ошибка.
    expectCode(() => store.setActiveTeam('team_ffffffffffffffff'), 'TEAM_NOT_FOUND');
    expectCode(() => store.setActiveTeam('bad'), 'TEAM_INVALID');
  } finally {
    removeDir(home);
  }
});

test('v0.12: локальные аккаунты — устройство показывает свой аккаунт, у аккаунта может быть несколько устройств', () => {
  const { home, store } = makeStore('byokdock-v012-accounts-');
  try {
    const team = store.createTeam({ label: 'команда', name: 'Семья' });
    const owner = store.getIdentity().deviceId;
    const main = fakeDevice('Телефон');
    const member = fakeDevice('Планшет');
    store.addPairedDevice({ teamId: team.id, device: main, role: 'main', pin: main.pin, address: main.address });
    store.addPairedDevice({ teamId: team.id, device: member, role: 'member', pin: member.pin, address: member.address });
    const accounts = {
      schemaVersion: 1,
      accounts: {
        acc_1: {
          id: 'acc_1',
          login: 'alice',
          displayName: 'Алиса',
          devices: {
            [owner]: { deviceId: owner, revokedAt: null },
            [main.deviceId]: { deviceId: main.deviceId, revokedAt: null },
          },
        },
        acc_2: {
          id: 'acc_2',
          login: 'bob',
          displayName: '',
          devices: {
            [member.deviceId]: { deviceId: member.deviceId, revokedAt: null },
          },
        },
      },
      sessions: {},
    };
    fs.writeFileSync(path.join(home, 'accounts.json'), `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600 });
    const pub = store.publicTeam();
    const pubOwner = pub.team.members.find((m) => m.deviceId === owner);
    const pubMain = pub.team.members.find((m) => m.deviceId === main.deviceId);
    const pubMember = pub.team.members.find((m) => m.deviceId === member.deviceId);
    assert.equal(pubOwner.account.label, 'Алиса');
    assert.equal(pubMain.account.accountId, 'acc_1', 'два устройства принадлежат одному аккаунту');
    assert.equal(pubMain.account.label, 'Алиса');
    assert.equal(pubMember.account.label, 'bob', 'displayName пустой — берётся логин');
    assert.equal(pubMember.account.accountId, 'acc_2');
    const json = JSON.stringify(pub);
    assert.equal(json.includes('password'), false);
    assert.equal(json.includes('hash'), false);
  } finally {
    removeDir(home);
  }
});

test('v0.12: снимок команды применяется к выбранной команде по teamId, другие не меняются', () => {
  const { home, store } = makeStore('byokdock-v012-sync-');
  try {
    const teamA = store.createTeam({ label: 'команда', name: 'А' });
    const teamB = store.createTeam({ label: 'команда', name: 'Б' });
    const owner = store.getIdentity().deviceId;
    const snapshot = store.buildTeamSyncPayload(teamA.id);
    assert.equal(snapshot.teamId, teamA.id);
    assert.equal(snapshot.name, 'А');
    const applied = store.applyTeamSync({ ...snapshot, name: 'А-обновлено' }, { actorId: owner, teamId: teamA.id });
    assert.equal(applied.name, 'А-обновлено');
    assert.equal(store.getTeam(teamB.id).name, 'Б');
    // Снимок другой команды без teamId определяется по teamId внутри снимка.
    const snapB = store.buildTeamSyncPayload(teamB.id);
    store.applyTeamSync({ ...snapB, name: 'Б-обновлено' }, { actorId: owner });
    assert.equal(store.getTeam(teamB.id).name, 'Б-обновлено');
    assert.equal(store.getTeam(teamA.id).name, 'А-обновлено');
  } finally {
    removeDir(home);
  }
});


test('v0.12: команды моста/контроллера — создать команду и связку, активировать, переименовать по teamId', async () => {
  const home = makeTempHome('byokdock-v012-bridge-');
  const controller = new DeviceController({
    home,
    agentOptions: { lanPort: 0, host: '127.0.0.1', discoveryPort: null },
  });
  try {
    const link = await controller.handleCommand('team.create', { label: 'связка', name: 'Дом' });
    assert.equal(link.team.label, 'связка');
    assert.equal(link.team.name, 'Дом');
    assert.equal(link.status.link.name, 'Дом');
    assert.equal(link.status.link.kind, 'link');

    const team = await controller.handleCommand('team.create', { label: 'команда', name: 'Студия' });
    assert.equal(team.team.label, 'команда');
    assert.equal(team.team.id !== link.team.id, true);
    assert.equal(team.status.teams.length, 1);
    assert.equal(team.status.link.name, 'Дом', 'связка сохраняется при создании команды');
    assert.equal(team.status.activeId, team.team.id);

    const activated = await controller.handleCommand('team.activate', { teamId: link.team.id });
    assert.equal(activated.activeId, link.team.id);
    assert.equal(activated.team.name, 'Дом');
    assert.equal(activated.status.activeKind, 'link');

    const renamed = await controller.handleCommand('team.rename', { teamId: team.team.id, name: 'Студия 2' });
    assert.equal(renamed.team.name, 'Студия 2');
    // Активная не изменилась от переименования другой команды.
    const status = await controller.handleCommand('device.status');
    assert.equal(status.activeId, link.team.id);
    assert.equal(status.link.name, 'Дом');
    assert.equal(status.teams[0].name, 'Студия 2');

    const bad = await controller.handleCommand('team.activate', { teamId: 'bad' }).then(() => null, (e) => e);
    assert.ok(bad && bad.code === 'TEAM_INVALID');
    const dupLink = await controller.handleCommand('team.create', { label: 'связка' }).then(() => null, (e) => e);
    assert.ok(dupLink && dupLink.code === 'TEAM_LINK_EXISTS');
    const tooLong = await controller.handleCommand('team.create', { label: 'команда', name: 'x'.repeat(41) }).then(() => null, (e) => e);
    assert.ok(tooLong && tooLong.code === 'TEAM_BAD_NAME');
  } finally {
    await controller.close().catch(() => {});
    removeDir(home);
  }
});
