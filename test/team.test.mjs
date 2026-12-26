import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempHome, removeDir } from './helpers.mjs';
import {
  TeamStore,
  TeamError,
  PERMISSIONS,
  DEFAULT_PERMISSIONS,
  ROLE_LABELS,
} from '../src/team.mjs';
import { generateDeviceKeys, deviceIdFromPublicKey, fingerprint } from '../src/device-identity.mjs';

function fakeDevice(name) {
  const keys = generateDeviceKeys();
  const deviceId = deviceIdFromPublicKey(keys.publicKey);
  return {
    deviceId,
    name,
    publicKey: keys.publicKey,
    platform: 'Linux',
    pin: 'a'.repeat(64),
    address: { host: '127.0.0.1', port: 8788 },
  };
}

function makeStore(prefix = 'byokdock-team-', name = 'Главный Mac') {
  const home = makeTempHome(prefix);
  const store = new TeamStore({ home, deviceName: name });
  return { home, store };
}

function add(store, device, role) {
  return store.addPairedDevice({ device, role, pin: device.pin, address: device.address });
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof TeamError && err.code === code);
}

test('team: идентичность устройства и создание связки/команды (v0.12: коллекция)', () => {
  const { home, store } = makeStore();
  try {
    const device = store.publicDevice();
    assert.match(device.deviceId, /^dev_[0-9a-f]{16}$/);
    assert.equal(device.deviceId, deviceIdFromPublicKey(device.publicKey));
    assert.equal(device.name, 'Главный Mac');
    assert.equal(JSON.stringify(device).includes('privateKey'), false);
    const identity = store.getIdentity();
    assert.ok(identity.privateKey.length >= 40);
    assert.equal(identity.deviceId, device.deviceId);

    // Файлы создаются с правами 0600, приватный ключ только в device.json.
    const mode = fs.statSync(path.join(home, 'device.json')).mode & 0o777;
    assert.equal(mode, 0o600);

    expectCode(() => store.createTeam({ label: 'неизвестно' }), 'TEAM_BAD_LABEL');
    const team = store.createTeam({ label: 'связка' });
    assert.equal(team.label, 'связка');
    assert.equal(team.name, 'Моя связка');
    assert.equal(team.ownerDeviceId, device.deviceId);
    assert.equal(team.remoteDeviceId, null);
    assert.equal(team.members.length, 1);
    assert.equal(team.members[0].role, 'owner');
    assert.deepEqual(team.members[0].permissions, [...PERMISSIONS]);
    assert.deepEqual(team.permissions, [...PERMISSIONS]);
    expectCode(() => store.createTeam({ label: 'связка' }), 'TEAM_LINK_EXISTS');
    // Команд может быть несколько; устройство остаётся в связке и в командах.
    const second = store.createTeam({ label: 'команда', name: 'Студия' });
    assert.equal(second.label, 'команда');
    assert.equal(second.name, 'Студия');
    assert.equal(store.listGroups().length, 2);
    store.setActiveTeam(team.id);

    const publicTeam = store.publicTeam();
    assert.equal(publicTeam.device.role, 'owner');
    assert.equal(publicTeam.device.isOwner, true);
    assert.deepEqual(publicTeam.device.permissions, [...PERMISSIONS]);
    assert.equal(publicTeam.team.members[0].isLocal, true);
    assert.equal(publicTeam.team.members[0].roleLabel, ROLE_LABELS.owner);
    assert.ok(publicTeam.capabilities.canManagePermissions);
    assert.equal(JSON.stringify(publicTeam).includes(identity.privateKey), false);
    assert.equal(JSON.stringify(publicTeam).includes('privateKey'), false);
  } finally {
    removeDir(home);
  }
});

test('team: роли, права по умолчанию и один remote', () => {
  const { home, store } = makeStore();
  try {
    store.createTeam({ label: 'команда', name: 'Дом' });
    const owner = store.getIdentity().deviceId;
    const main = fakeDevice('Ноутбук');
    const remote1 = fakeDevice('Сервер-1');
    const remote2 = fakeDevice('Сервер-2');
    const member = fakeDevice('Гость');

    const mainRec = add(store, main, 'main');
    assert.deepEqual(mainRec.permissions, [...DEFAULT_PERMISSIONS.main]);
    assert.equal(store.can(main.deviceId, 'server.control'), true);
    assert.equal(store.can(main.deviceId, 'keys.view'), false);

    const memberRec = add(store, member, 'member');
    assert.deepEqual(memberRec.permissions, []);
    assert.equal(store.can(member.deviceId, 'server.control'), false);
    assert.equal(store.can(member.deviceId, 'keys.view'), false);
    assert.equal(store.can(member.deviceId, 'vote.participate'), false);
    assert.equal(store.can(member.deviceId, 'team.manage'), false);

    const r1 = add(store, remote1, 'remote');
    assert.equal(store.getTeam().remoteDeviceId, r1.deviceId);
    assert.deepEqual(r1.permissions, [...DEFAULT_PERMISSIONS.remote]);
    assert.equal(store.can(r1.deviceId, 'server.control'), true);

    // Второе удалённое устройство запрещено.
    expectCode(() => add(store, remote2, 'remote'), 'TEAM_REMOTE_EXISTS');
    // Роль remote можно перенести: сначала снять с первого.
    store.setRole({ deviceId: r1.deviceId, role: 'main', actorId: owner });
    assert.equal(store.getTeam().remoteDeviceId, null);
    const r2 = add(store, remote2, 'remote');
    assert.equal(store.getTeam().remoteDeviceId, r2.deviceId);
    // И обратно назначить удалённым первого нельзя, пока второе удалённое занимает слот.
    expectCode(() => store.setRole({ deviceId: r1.deviceId, role: 'remote', actorId: owner }), 'TEAM_REMOTE_EXISTS');
    // Назначение роли через setRole тоже соблюдает единственность.
    store.setRole({ deviceId: r2.deviceId, role: 'member', actorId: owner });
    assert.equal(store.getTeam().remoteDeviceId, null);
    store.setRole({ deviceId: r1.deviceId, role: 'remote', actorId: owner });
    assert.equal(store.getTeam().remoteDeviceId, r1.deviceId);
  } finally {
    removeDir(home);
  }
});

test('team: владелец выдаёт/забирает любые права, включая повышение участника выше основного', () => {
  const { home, store } = makeStore();
  try {
    store.createTeam({ label: 'команда' });
    const owner = store.getIdentity().deviceId;
    const main = fakeDevice('Основной');
    const member = fakeDevice('Участник');
    add(store, main, 'main');
    add(store, member, 'member');

    // Участник по умолчанию не может управлять сервером.
    assert.equal(store.can(member.deviceId, 'server.control'), false);
    store.setPermission({ deviceId: member.deviceId, permission: 'server.control', enabled: true, actorId: owner });
    assert.equal(store.can(member.deviceId, 'server.control'), true);

    // Участник получает team.manage и devices.manage — выше основного (у main их нет).
    for (const permission of ['team.manage', 'devices.manage', 'keys.view', 'keys.edit', 'keys.manage', 'keys.sync', 'vote.participate', 'limits.manage']) {
      store.setPermission({ deviceId: member.deviceId, permission, enabled: true, actorId: owner });
    }
    assert.deepEqual(new Set(store.effectivePermissions(member.deviceId)), new Set(PERMISSIONS));
    assert.equal(store.can(main.deviceId, 'team.manage'), false);
    assert.equal(store.can(main.deviceId, 'vote.participate'), false);

    // Забрать право владелец тоже может.
    store.setPermission({ deviceId: member.deviceId, permission: 'keys.edit', enabled: false, actorId: owner });
    assert.equal(store.can(member.deviceId, 'keys.edit'), false);

    // Неизвестное право и объект-владелец отклоняются.
    expectCode(() => store.setPermission({ deviceId: member.deviceId, permission: 'root', enabled: true, actorId: owner }), 'TEAM_BAD_PERMISSION');
    expectCode(() => store.setPermission({ deviceId: owner, permission: 'keys.view', enabled: false, actorId: owner }), 'TEAM_OWNER_ALL');
    expectCode(() => store.setPermission({ deviceId: 'dev_0000000000000000', permission: 'keys.view', enabled: true, actorId: owner }), 'TEAM_MEMBER_NOT_FOUND');
  } finally {
    removeDir(home);
  }
});

test('team: запрет несанкционированных действий (не-владелец не выдаёт права и не повышает себя)', () => {
  const { home, store } = makeStore();
  try {
    store.createTeam({ label: 'команда' });
    const owner = store.getIdentity().deviceId;
    const main = fakeDevice('Основной');
    const member = fakeDevice('Участник');
    const other = fakeDevice('Другой');
    add(store, main, 'main');
    add(store, member, 'member');
    add(store, other, 'member');

    // Без team.manage нельзя менять роли.
    expectCode(() => store.setRole({ deviceId: other.deviceId, role: 'main', actorId: member.deviceId }), 'TEAM_FORBIDDEN');
    // Права выдаёт только владелец, даже main с server.control не может.
    expectCode(() => store.setPermission({ deviceId: member.deviceId, permission: 'keys.view', enabled: true, actorId: main.deviceId }), 'TEAM_OWNER_ONLY');
    // Повышение до owner через setRole запрещено даже владельцу.
    expectCode(() => store.setRole({ deviceId: main.deviceId, role: 'owner', actorId: owner }), 'TEAM_BAD_ROLE');
    // Сменить роль владельца нельзя.
    expectCode(() => store.setRole({ deviceId: owner, role: 'main', actorId: main.deviceId }), 'TEAM_FORBIDDEN');
    expectCode(() => store.setRole({ deviceId: owner, role: 'main', actorId: owner }), 'TEAM_OWNER_PROTECTED');

    // Участник с team.manage может менять роли других участников, но не владельца и не себя.
    store.setPermission({ deviceId: member.deviceId, permission: 'team.manage', enabled: true, actorId: owner });
    const promoted = store.setRole({ deviceId: other.deviceId, role: 'main', actorId: member.deviceId });
    assert.equal(promoted.role, 'main');
    expectCode(() => store.setRole({ deviceId: member.deviceId, role: 'remote', actorId: member.deviceId }), 'TEAM_FORBIDDEN');
    expectCode(() => store.setRole({ deviceId: owner, role: 'member', actorId: member.deviceId }), 'TEAM_OWNER_PROTECTED');
    // Но выдавать права участник с team.manage всё равно не может.
    expectCode(() => store.setPermission({ deviceId: other.deviceId, permission: 'keys.manage', enabled: true, actorId: member.deviceId }), 'TEAM_OWNER_ONLY');
  } finally {
    removeDir(home);
  }
});

test('team: передача владения — только владелец и только основному; старый владелец становится main', () => {
  const { home, store } = makeStore();
  try {
    store.createTeam({ label: 'связка' });
    const owner = store.getIdentity().deviceId;
    const main = fakeDevice('Основной');
    const member = fakeDevice('Участник');
    add(store, main, 'main');
    add(store, member, 'member');

    expectCode(() => store.transferOwnership({ deviceId: main.deviceId, actorId: main.deviceId }), 'TEAM_OWNER_ONLY');
    expectCode(() => store.transferOwnership({ deviceId: member.deviceId, actorId: owner }), 'TEAM_OWNER_TARGET_NOT_MAIN');
    expectCode(() => store.transferOwnership({ deviceId: owner, actorId: owner }), 'TEAM_BAD_ROLE');

    const team = store.transferOwnership({ deviceId: main.deviceId, actorId: owner });
    assert.equal(team.ownerDeviceId, main.deviceId);
    const newOwner = team.members.find((m) => m.deviceId === main.deviceId);
    const oldOwner = team.members.find((m) => m.deviceId === owner);
    assert.equal(newOwner.role, 'owner');
    assert.deepEqual(newOwner.permissions, [...PERMISSIONS]);
    assert.equal(oldOwner.role, 'main');
    assert.deepEqual(oldOwner.permissions, [...DEFAULT_PERMISSIONS.main]);
    assert.equal(store.can(main.deviceId, 'keys.manage'), true);
    assert.equal(store.can(owner, 'keys.manage'), false);
    assert.equal(store.publicTeam().device.role, 'main');
    assert.equal(store.publicTeam().device.isOwner, false);
    assert.equal(store.publicTeam().capabilities.canManagePermissions, false);

    // Старый владелец больше не может передать владение или выдать права.
    expectCode(() => store.transferOwnership({ deviceId: member.deviceId, actorId: owner }), 'TEAM_OWNER_ONLY');
    expectCode(() => store.setPermission({ deviceId: member.deviceId, permission: 'keys.view', enabled: true, actorId: owner }), 'TEAM_OWNER_ONLY');
    // Новый владелец может вернуть владение, если старый теперь main.
    const back = store.transferOwnership({ deviceId: owner, actorId: main.deviceId });
    assert.equal(back.ownerDeviceId, owner);
    assert.equal(back.members.find((m) => m.deviceId === main.deviceId).role, 'main');
  } finally {
    removeDir(home);
  }
});

test('team: отзыв устройства закрывает доступ (pin удаляется), владельца отозвать нельзя', () => {
  const { home, store } = makeStore();
  try {
    store.createTeam({ label: 'команда' });
    const owner = store.getIdentity().deviceId;
    const main = fakeDevice('Основной');
    const member = fakeDevice('Участник');
    const remote = fakeDevice('Сервер');
    add(store, main, 'main');
    add(store, member, 'member');
    add(store, remote, 'remote');

    expectCode(() => store.revokeDevice({ deviceId: member.deviceId, actorId: main.deviceId }), 'TEAM_FORBIDDEN');
    expectCode(() => store.revokeDevice({ deviceId: owner, actorId: owner }), 'TEAM_CANNOT_REVOKE_OWNER');
    expectCode(() => store.revokeDevice({ deviceId: main.deviceId, actorId: main.deviceId }), 'TEAM_FORBIDDEN');

    const result = store.revokeDevice({ deviceId: member.deviceId, actorId: owner });
    assert.equal(result.wasRemote, false);
    const revoked = store.getMember(member.deviceId);
    assert.ok(revoked.revokedAt);
    assert.equal(revoked.pin, null);
    assert.deepEqual(store.effectivePermissions(member.deviceId), []);
    assert.equal(store.can(member.deviceId, 'server.control'), false);
    // Отозванное устройство не может действовать и не может быть добавлено повторно.
    expectCode(() => store.setRole({ deviceId: main.deviceId, role: 'member', actorId: member.deviceId }), 'TEAM_REVOKED');
    expectCode(() => add(store, member, 'member'), 'TEAM_DEVICE_REVOKED');
    // Повторный отзыв тоже отклоняется.
    expectCode(() => store.revokeDevice({ deviceId: member.deviceId, actorId: owner }), 'TEAM_MEMBER_REVOKED');

    // devices.manage позволяет отзывать чужие устройства (не владельца).
    store.setPermission({ deviceId: main.deviceId, permission: 'devices.manage', enabled: true, actorId: owner });
    const r2 = store.revokeDevice({ deviceId: remote.deviceId, actorId: main.deviceId });
    assert.equal(r2.wasRemote, true);
    assert.equal(store.getTeam().remoteDeviceId, null);
    assert.equal(store.getMember(remote.deviceId).pin, null);
    assert.equal(store.publicTeam().team.members.find((m) => m.deviceId === remote.deviceId).revoked, true);

    // Отзыв себя с самого устройства запрещён.
    expectCode(() => store.revokeDevice({ deviceId: owner, actorId: owner }), 'TEAM_CANNOT_REVOKE_OWNER');
  } finally {
    removeDir(home);
  }
});

test('team: снимок состава team.sync применяется только владельцем/team.manage и сохраняет pin', () => {
  const { home, store } = makeStore();
  try {
    store.createTeam({ label: 'связка', name: 'Дом' });
    const owner = store.getIdentity().deviceId;
    const main = fakeDevice('Ноутбук');
    const member = fakeDevice('Гость');
    add(store, main, 'main');
    add(store, member, 'member');

    const snapshot = store.buildTeamSyncPayload();
    assert.equal(snapshot.teamId, store.getTeam().id);
    assert.equal(JSON.stringify(snapshot).includes(main.pin), false);

    // Участник без team.manage не может применять снимок.
    expectCode(() => store.applyTeamSync(snapshot, { actorId: member.deviceId }), 'TEAM_FORBIDDEN');
    // Чужой teamId отклоняется.
    expectCode(() => store.applyTeamSync({ ...snapshot, teamId: 'team_ffffffffffffffff' }, { actorId: owner }), 'TEAM_SYNC_MISMATCH');

    // Меняем снимок: member получает keys.view, main отозван.
    const changed = {
      ...snapshot,
      members: snapshot.members.map((m) => {
        if (m.deviceId === member.deviceId) return { ...m, permissions: ['keys.view'] };
        if (m.deviceId === main.deviceId) return { ...m, revokedAt: new Date().toISOString() };
        return m;
      }),
    };
    const synced = store.applyTeamSync(changed, { actorId: owner });
    assert.deepEqual(synced.members.find((m) => m.deviceId === member.deviceId).permissions, ['keys.view']);
    const mainAfter = synced.members.find((m) => m.deviceId === main.deviceId);
    assert.ok(mainAfter.revokedAt);
    assert.equal(mainAfter.pin, null);
    assert.equal(synced.members.find((m) => m.deviceId === member.deviceId).pin, member.pin);

    // Исчезнувший из снимка участник считается отозванным (fail-safe).
    const shrunk = {
      ...snapshot,
      members: snapshot.members.filter((m) => m.deviceId !== member.deviceId),
    };
    const synced2 = store.applyTeamSync(shrunk, { actorId: owner });
    const memberAfter = synced2.members.find((m) => m.deviceId === member.deviceId);
    assert.ok(memberAfter.revokedAt);
    assert.equal(memberAfter.pin, null);

    // Два remote в снимке — ошибка.
    const remoteA = fakeDevice('R-A');
    const remoteB = fakeDevice('R-B');
    const bad = {
      ...snapshot,
      remoteDeviceId: remoteA.deviceId,
      members: [
        ...snapshot.members,
        { deviceId: remoteA.deviceId, name: remoteA.name, publicKey: remoteA.publicKey, role: 'remote', permissions: ['server.control'], platform: 'Linux', revokedAt: null },
        { deviceId: remoteB.deviceId, name: remoteB.name, publicKey: remoteB.publicKey, role: 'remote', permissions: ['server.control'], platform: 'Linux', revokedAt: null },
      ],
    };
    expectCode(() => store.applyTeamSync(bad, { actorId: owner }), 'TEAM_REMOTE_EXISTS');
  } finally {
    removeDir(home);
  }
});

test('team: сохранение на диск, переименование, публичный снимок без секретов', () => {
  const { home, store } = makeStore();
  try {
    store.renameDevice('Рабочий Mac');
    store.createTeam({ label: 'команда', name: 'Офис' });
    const owner = store.getIdentity().deviceId;
    const main = fakeDevice('Ноутбук');
    add(store, main, 'main');
    store.renameTeam({ name: 'Дом' });
    assert.equal(store.getTeam().label, 'команда');
    assert.equal(store.getTeam().name, 'Дом');

    const reloaded = new TeamStore({ home });
    const team = reloaded.getTeam();
    assert.equal(team.name, 'Дом');
    assert.equal(team.label, 'команда');
    assert.equal(team.members.length, 2);
    assert.equal(reloaded.publicDevice().name, 'Рабочий Mac');
    assert.equal(reloaded.getMember(main.deviceId).pin, main.pin);

    const pub = reloaded.publicTeam();
    const json = JSON.stringify(pub);
    assert.equal(json.includes('privateKey'), false);
    assert.equal(json.includes(main.pin), false);
    assert.equal(pub.team.members.find((m) => m.deviceId === main.deviceId).certPinShort.length > 0, true);
    assert.equal(pub.team.members.find((m) => m.deviceId === main.deviceId).hasPin, true);
    assert.equal(fingerprint(main.publicKey), pub.team.members.find((m) => m.deviceId === main.deviceId).fingerprint);

    // team.json тоже не содержит приватного ключа устройства.
    const teamFile = fs.readFileSync(path.join(home, 'team.json'), 'utf8');
    assert.equal(teamFile.includes(reloaded.getIdentity().privateKey), false);
    assert.equal((fs.statSync(path.join(home, 'team.json')).mode & 0o777), 0o600);
  } finally {
    removeDir(home);
  }
});
