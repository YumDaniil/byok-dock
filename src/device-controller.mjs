import { EventEmitter } from 'node:events';
import { VERSION } from './config.mjs';
import { DeviceAgent } from './device-agent.mjs';
import { browseDevices, DISCOVERY_PORT } from './lan-discovery.mjs';
import { pairWithDevice, PairingError } from './device-pairing.mjs';
import { RemoteDeviceSession, LocalUiProxy } from './device-client.mjs';
import { ChannelError } from './device-channel.mjs';
import { TeamError, TeamStore, TEAM_LABELS } from './team.mjs';

/**
 * Локальный контроллер устройства и команды: объединяет агента, спаривание,
 * удалённые сессии и прокси. Используется stdio-runtime для macOS-приложения
 * и напрямую в Node-тестах/CLI.
 */
export class DeviceController extends EventEmitter {
  constructor({
    home,
    version = VERSION,
    store = null,
    agentOptions = {},
    serverController = null,
    now = () => Date.now(),
    logger = () => {},
  } = {}) {
    super();
    if (!home) throw new Error('DeviceController: не задан каталог данных');
    this.home = home;
    this.version = version;
    this.logger = logger;
    this.store = store || new TeamStore({ home, now });
    const opts = { ...agentOptions, home, store: this.store, version, now, logger };
    if (serverController) opts.serverController = serverController;
    this.agent = new DeviceAgent(opts);
    this.sessions = new Map();
    this.proxies = new Map();
    this.agent.on('pairingPending', (pending) => this.emit('pairingPending', pending));
    this.agent.on('paired', (info) => this.emit('paired', info));
    this.agent.on('teamCleared', () => this.emit('teamCleared'));
    for (const event of ['keysChanged', 'votesChanged', 'syncChanged', 'vaultChanged']) {
      this.agent.on(event, (info) => this.emit(event, info));
    }
  }

  _field(value, max = 48) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, max);
  }

  _teamId(value, { required = true } = {}) {
    if (value === undefined || value === null || value === '') {
      if (required) throw new TeamError('Не указан id команды', 'TEAM_INVALID');
      return null;
    }
    if (typeof value !== 'string' || !/^team_[0-9a-f]{8,32}$/.test(value)) {
      throw new TeamError('Некорректный id команды', 'TEAM_INVALID');
    }
    return value;
  }

  _teamOrThrow() {
    const team = this.store.getTeam();
    if (!team) throw new TeamError('Команда ещё не создана. Создайте связку или команду.', 'TEAM_NOT_FOUND');
    return team;
  }

  _remoteMember() {
    const team = this.store.getTeam();
    if (!team || !team.remoteDeviceId) return null;
    const member = team.members.find((m) => m.deviceId === team.remoteDeviceId);
    if (!member || member.revokedAt) return null;
    return member;
  }

  _session(deviceId) {
    let session = this.sessions.get(deviceId);
    if (!session) {
      session = new RemoteDeviceSession({ store: this.store, deviceId });
      this.sessions.set(deviceId, session);
    }
    return session;
  }

  async syncTeamToRemote(deviceId, { bestEffort = true } = {}) {
    if (!deviceId) return false;
    const member = this.store.getMember(deviceId);
    if (!member || member.revokedAt || !member.pin || !member.address) return false;
    try {
      const session = this._session(deviceId);
      await session.request('team.sync', { snapshot: this.agent.buildTeamSyncSnapshot() }, { timeoutMs: 8000 });
      return true;
    } catch (err) {
      this.logger(`team.sync ${deviceId}: ${err && err.code ? err.code : 'ошибка'}`);
      if (!bestEffort) throw err;
      return false;
    }
  }

  async syncTeamToAll() {
    const result = {};
    for (const member of this.store.activeMembers()) {
      if (member.deviceId === this.store.ensureIdentity().deviceId) continue;
      if (!member.pin || !member.address) continue;
      result[member.deviceId] = await this.syncTeamToRemote(member.deviceId, { bestEffort: true });
    }
    return result;
  }

  async _pushToPeers(method, params, { timeoutMs = 8000 } = {}) {
    const result = {};
    const localId = this.store.ensureIdentity().deviceId;
    for (const member of this.store.activeMembers()) {
      if (member.deviceId === localId || !member.pin || !member.address) continue;
      try {
        const reply = await this._session(member.deviceId).request(method, params, { timeoutMs });
        result[member.deviceId] = { ok: true, ...(reply && typeof reply === 'object' ? reply : {}) };
      } catch (err) {
        result[member.deviceId] = { ok: false, error: err && err.code ? err.code : 'ERROR' };
      }
    }
    return result;
  }

  async syncKeysToAll() {
    return this._pushToPeers('keys.sync', { snapshot: this.agent.keys.buildSyncPayload() });
  }

  /** Доставить ожидающие ключи конкретному устройству по каналу (владелец/keys.manage). */
  async flushDeliveriesTo(deviceId) {
    const items = this.agent.takeKeyDeliveries(deviceId);
    if (!items.length) return 0;
    try {
      const res = await this._session(deviceId).request('keys.deliver.push', { deliveries: items }, { timeoutMs: 8000 });
      return res && Number.isInteger(res.accepted) ? res.accepted : 0;
    } catch {
      for (const item of items) this.agent.queueKeyDelivery(deviceId, item);
      return 0;
    }
  }

  async syncVotesToAll() {
    this.agent.sweep();
    return this._pushToPeers('votes.sync', { snapshot: this.agent.votes.buildSyncPayload() });
  }

  async receiveKeysFromPeers() {
    const localId = this.store.ensureIdentity().deviceId;
    const errors = [];
    let received = 0;
    for (const member of this.store.activeMembers()) {
      if (member.deviceId === localId || !member.pin || !member.address) continue;
      const session = this._session(member.deviceId);
      try {
        const state = await session.request('keys.state', {}, { timeoutMs: 8000 });
        this.agent.keys.applySync(state.snapshot, {
          actorId: member.deviceId,
          isVotePassed: (voteId, info) => this.agent.votes.isPassed(voteId, info),
        });
      } catch (err) {
        errors.push(err && err.code ? err.code : 'KEYS_PULL_FAILED');
      }
      try {
        const deliveries = await session.request('keys.deliver', {}, { timeoutMs: 8000 });
        for (const item of Array.isArray(deliveries.deliveries) ? deliveries.deliveries : []) {
          if (this.agent.keys.rememberDelivery(item, localId)) received += 1;
        }
      } catch (err) {
        errors.push(err && err.code ? err.code : 'KEY_DELIVERY_FAILED');
      }
    }
    return { received, errors };
  }

  /**
   * Полная сверка с устройствами команды: состав/настройки, голосования,
   * BYOK-ключи, доставка ключей и (при разблокированном vault) шифрованный sync.
   */
  async reconcileAll() {
    const localId = this.store.ensureIdentity().deviceId;
    const canManageTeam = Boolean(this.store.publicTeam().capabilities.canManageTeam);
    const summary = { devices: {}, deliveries: 0 };
    for (const member of this.store.activeMembers()) {
      if (member.deviceId === localId || !member.pin || !member.address) continue;
      const session = this._session(member.deviceId);
      const peer = { deviceId: member.deviceId };
      if (canManageTeam) {
        try {
          await session.request('team.sync', { snapshot: this.agent.buildTeamSyncSnapshot() }, { timeoutMs: 12_000 });
          peer.team = true;
        } catch (err) {
          peer.teamError = err && err.code ? err.code : 'ERROR';
        }
      }
      try {
        const res = await session.request('votes.state', {}, { timeoutMs: 8000 });
        this.agent.votes.applySync(res.snapshot, { actorId: member.deviceId });
        this.agent.sweep();
        peer.votesPulled = true;
      } catch (err) {
        peer.votesPullError = err && err.code ? err.code : 'ERROR';
      }
      try {
        await session.request('votes.sync', { snapshot: this.agent.votes.buildSyncPayload() }, { timeoutMs: 8000 });
        peer.votesPushed = true;
      } catch (err) {
        peer.votesPushError = err && err.code ? err.code : 'ERROR';
      }
      try {
        const res = await session.request('keys.state', {}, { timeoutMs: 8000 });
        this.agent.keys.applySync(res.snapshot, {
          actorId: member.deviceId,
          isVotePassed: (voteId, info) => this.agent.votes.isPassed(voteId, info),
        });
        peer.keysPulled = true;
      } catch (err) {
        peer.keysPullError = err && err.code ? err.code : 'ERROR';
      }
      try {
        await session.request('keys.sync', { snapshot: this.agent.keys.buildSyncPayload() }, { timeoutMs: 8000 });
        peer.keysPushed = true;
      } catch (err) {
        peer.keysPushError = err && err.code ? err.code : 'ERROR';
      }
      try {
        peer.deliveriesPushed = await this.flushDeliveriesTo(member.deviceId);
      } catch {
        peer.deliveriesPushed = 0;
      }
      try {
        const res = await session.request('keys.deliver', {}, { timeoutMs: 8000 });
        const deliveries = Array.isArray(res.deliveries) ? res.deliveries : [];
        for (const item of deliveries) {
          if (this.agent.keys.rememberDelivery(item, localId)) summary.deliveries += 1;
        }
        peer.deliveries = deliveries.length;
      } catch (err) {
        peer.deliverError = err && err.code ? err.code : 'ERROR';
      }
      if (this.agent.sync.hasPassword()) {
        try {
          const res = await session.request('sync.pull', {}, { timeoutMs: 25_000 });
          const sum = this.agent.sync.applyPackage(res.package, { actorId: member.deviceId });
          peer.syncPulled = true;
          peer.syncPull = {
            added: sum.added.length,
            updated: sum.updated.length,
            conflicts: sum.conflicts.length,
            deletions: sum.deletions.length,
            ignoredDeletions: sum.ignoredDeletions.length,
          };
        } catch (err) {
          peer.syncPullError = err && err.code ? err.code : 'ERROR';
        }
        try {
          await session.request('sync.push', { package: this.agent.sync.exportPackage() }, { timeoutMs: 25_000 });
          peer.syncPushed = true;
        } catch (err) {
          peer.syncPushError = err && err.code ? err.code : 'ERROR';
        }
      } else {
        peer.syncSkipped = 'no-password';
      }
      summary.devices[member.deviceId] = peer;
    }
    this.agent.sweep();
    return summary;
  }

  /** Обработка команды локального UI/моста (валидация — здесь и в TeamStore). */
  async handleCommand(command, payload = {}) {
    if (typeof command !== 'string' || !command) throw new TeamError('Не указана команда', 'BAD_COMMAND');
    switch (command) {
      case 'device.status':
        return this.agent.getLocalStatus();

      case 'device.name.set': {
        const name = this._field(payload.name, 48);
        if (!name) throw new TeamError('Укажите имя устройства (1–48 символов)', 'TEAM_BAD_NAME');
        this.agent.renameDevice(name);
        return this.agent.getLocalStatus();
      }

      case 'device.control.set': {
        if (typeof payload.enabled !== 'boolean') throw new TeamError('Параметр enabled должен быть true или false', 'BAD_COMMAND');
        await this.agent.allowControl(payload.enabled);
        return this.agent.getLocalStatus();
      }

      case 'device.control.code': {
        this.agent.rotatePairingCode();
        return this.agent.getLocalStatus();
      }

      case 'device.discover': {
        const requested = Number(payload.timeoutMs);
        const timeoutMs = Number.isInteger(requested) ? Math.min(10_000, Math.max(300, requested)) : 1800;
        const port = this.agent.discoveryPort === null || this.agent.discoveryPort === undefined
          ? DISCOVERY_PORT
          : this.agent.discoveryPort;
        const devices = await browseDevices({
          port,
          timeoutMs,
          selfDeviceId: this.store.ensureIdentity().deviceId,
        });
        return { devices };
      }

      case 'device.pair': {
        const host = this._field(payload.host, 255);
        const port = Number(payload.port);
        const code = typeof payload.code === 'string' ? payload.code.trim() : '';
        const role = typeof payload.role === 'string' ? payload.role : 'remote';
        if (!host) throw new PairingError('Укажите адрес устройства', 'PAIR_BAD_REQUEST');
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PairingError('Укажите порт агента (1–65535)', 'PAIR_BAD_REQUEST');
        if (!/^\d{6}$/.test(code)) throw new PairingError('Код спаривания — 6 цифр', 'PAIR_BAD_CODE');
        const result = await pairWithDevice({ host, port, code, role, store: this.store });
        // Досылаем актуальный состав команды (если на основном уже есть другие участники).
        await this.syncTeamToRemote(result.device.deviceId, { bestEffort: true });
        return {
          paired: true,
          device: result.device,
          role: result.role,
          address: result.address,
          team: this.store.publicTeam().team,
          status: await this.agent.getLocalStatus(),
        };
      }

      case 'device.pair.confirm':
      case 'device.pair.reject': {
        const requestId = this._field(payload.requestId, 80);
        if (!requestId) throw new PairingError('Не указан запрос спаривания', 'PAIR_NO_PENDING');
        const accept = command === 'device.pair.confirm' ? payload.accept !== false : false;
        this.agent.confirmPairing(requestId, accept);
        return { ok: true, pending: this.agent.pairing.getPending(), status: await this.agent.getLocalStatus() };
      }

      case 'team.create': {
        const label = payload.label === undefined ? 'связка' : payload.label;
        if (!TEAM_LABELS.includes(label)) throw new TeamError('Режим команды: «связка» или «команда»', 'TEAM_BAD_LABEL');
        const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name : null;
        const created = this.store.createTeam({ label, name });
        return { team: this.store.publicTeam(created.id).team, status: await this.agent.getLocalStatus() };
      }

      case 'team.activate': {
        const teamId = this._teamId(payload.teamId);
        const activated = this.store.setActiveTeam(teamId);
        return {
          team: this.store.publicTeam(activated.id).team,
          activeId: this.store.getActiveId(),
          status: await this.agent.getLocalStatus(),
        };
      }

      case 'team.rename': {
        const label = payload.label === undefined ? null : payload.label;
        if (label !== null && !TEAM_LABELS.includes(label)) throw new TeamError('Режим команды: «связка» или «команда»', 'TEAM_BAD_LABEL');
        const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name : null;
        if (label === null && name === null) throw new TeamError('Не указано, что изменить', 'BAD_COMMAND');
        const teamId = this._teamId(payload.teamId, { required: false });
        this.store.renameTeam({ label, name, teamId });
        await this.syncTeamToAll();
        return { team: this.store.publicTeam(teamId || undefined).team, status: await this.agent.getLocalStatus() };
      }

      case 'team.role.set': {
        const deviceId = this._field(payload.deviceId, 64);
        const role = String(payload.role || '');
        const teamId = this._teamId(payload.teamId, { required: false });
        const member = this.store.setRole({ deviceId, role, teamId });
        await this.syncTeamToAll();
        return { member: this.store.getMember(member.deviceId, teamId || undefined), team: this.store.publicTeam(teamId || undefined).team };
      }

      case 'team.permission.set': {
        const deviceId = this._field(payload.deviceId, 64);
        const permission = String(payload.permission || '');
        const enabled = Boolean(payload.enabled);
        const teamId = this._teamId(payload.teamId, { required: false });
        this.store.setPermission({ deviceId, permission, enabled, teamId });
        await this.syncTeamToAll();
        return { team: this.store.publicTeam(teamId || undefined).team };
      }

      case 'team.owner.transfer': {
        const deviceId = this._field(payload.deviceId, 64);
        const teamId = this._teamId(payload.teamId, { required: false });
        this.store.transferOwnership({ deviceId, teamId });
        await this.syncTeamToAll();
        return { team: this.store.publicTeam(teamId || undefined).team };
      }

      case 'device.revoke': {
        const deviceId = this._field(payload.deviceId, 64);
        const teamId = this._teamId(payload.teamId, { required: false });
        const team = this.store.getTeam(teamId) || this._teamOrThrow();
        const target = team.members.find((m) => m.deviceId === deviceId);
        if (!target) throw new TeamError('Устройство не найдено в команде', 'TEAM_MEMBER_NOT_FOUND');
        const wasRemote = team.remoteDeviceId === deviceId;
        if (wasRemote) {
          // Уведомить отзываемое удалённое устройство, чтобы оно сбросило команду.
          try {
            const session = this._session(deviceId);
            await session.request('device.revoked', { teamId: team.id }, { timeoutMs: 5000 });
          } catch {
            // офлайн — отзываем локально, доступ всё равно закрыт pin-ом
          }
          sessionClose(this.sessions.get(deviceId));
          this.sessions.delete(deviceId);
          const proxy = this.proxies.get(deviceId);
          if (proxy) {
            this.proxies.delete(deviceId);
            await proxy.stop().catch(() => {});
          }
        }
        const result = this.store.revokeDevice({ deviceId, teamId: team.id });
        if (!wasRemote) await this.syncTeamToAll();
        return { revoked: result.deviceId, wasRemote: result.wasRemote, team: this.store.publicTeam(team.id).team };
      }

      // MARK: v0.13 — группы участников команды

      case 'team.group.create': {
        const localId = this.store.ensureIdentity().deviceId;
        const teamId = this._teamId(payload.teamId, { required: false });
        const name = this._field(payload.name, 40);
        const devices = Array.isArray(payload.devices) ? payload.devices.filter((v) => typeof v === 'string').slice(0, 500) : [];
        const accounts = Array.isArray(payload.accounts) ? payload.accounts.filter((v) => typeof v === 'string').slice(0, 200) : [];
        const group = this.store.createMemberGroup({ teamId, name, devices, accounts, actorId: localId });
        await this.syncTeamToAll();
        return {
          ok: true,
          group,
          team: this.store.publicTeam(teamId || undefined).team,
          status: await this.agent.getLocalStatus(),
        };
      }

      case 'team.group.update': {
        const localId = this.store.ensureIdentity().deviceId;
        const teamId = this._teamId(payload.teamId, { required: false });
        const groupId = this._field(payload.groupId, 64);
        if (!groupId) throw new TeamError('Не указана группа', 'TEAM_GROUP_NOT_FOUND');
        const patch = {};
        if (typeof payload.name === 'string') patch.name = this._field(payload.name, 40);
        if (Array.isArray(payload.devices)) patch.devices = payload.devices.filter((v) => typeof v === 'string').slice(0, 500);
        if (Array.isArray(payload.accounts)) patch.accounts = payload.accounts.filter((v) => typeof v === 'string').slice(0, 200);
        const group = this.store.updateMemberGroup({ teamId, groupId, ...patch, actorId: localId });
        await this.syncTeamToAll();
        return {
          ok: true,
          group,
          team: this.store.publicTeam(teamId || undefined).team,
          status: await this.agent.getLocalStatus(),
        };
      }

      case 'team.group.delete': {
        const localId = this.store.ensureIdentity().deviceId;
        const teamId = this._teamId(payload.teamId, { required: false });
        const groupId = this._field(payload.groupId, 64);
        const result = this.store.deleteMemberGroup({ teamId, groupId, actorId: localId });
        await this.syncTeamToAll();
        return {
          ok: true,
          removed: result.id,
          team: this.store.publicTeam(teamId || undefined).team,
          status: await this.agent.getLocalStatus(),
        };
      }

      // MARK: v0.9 — BYOK-ключи, голосование, синхронизация

      case 'keys.create': {
        const localId = this.store.ensureIdentity().deviceId;
        const type = payload.type === 'personal' ? 'personal' : 'team';
        const label = typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : null;
        const deviceId = this._field(payload.deviceId, 64) || null;
        const teamId = this._teamId(payload.teamId, { required: false });
        // v0.22: ручное создание личного-командного ключа не отзывает прежние —
        // активных личных-командных ключей у устройства может быть несколько.
        const result = type === 'personal'
          ? this.agent.keys.createPersonalKey({
            label,
            deviceId: deviceId || null,
            actorId: localId,
            teamId,
          })
          : this.agent.keys.createKey({
            type: 'team',
            label,
            deviceId: null,
            actorId: localId,
            teamId,
          });
        if (type === 'personal' && deviceId && deviceId !== localId) {
          this.agent.queueKeyDelivery(deviceId, {
            keyId: result.record.id,
            key: result.secretKey,
            label: result.record.label,
          });
        }
        await this.syncKeysToAll();
        if (type === 'personal' && deviceId && deviceId !== localId) {
          await this.flushDeliveriesTo(deviceId);
        }
        return { ok: true, key: result.record, secretKey: result.secretKey, status: await this.agent.getLocalStatus() };
      }

      case 'keys.personal.set': {
        const localId = this.store.ensureIdentity().deviceId;
        const value = typeof payload.value === 'string' ? payload.value.trim() : '';
        const label = typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : null;
        const teamId = this._teamId(payload.teamId, { required: false });
        const result = this.agent.keys.setPersonalKey({ value, label, actorId: localId, teamId });
        await this.syncKeysToAll();
        return { ok: true, key: result.record, secretKey: result.secretKey, status: await this.agent.getLocalStatus() };
      }

      case 'keys.personal.revoke': {
        const localId = this.store.ensureIdentity().deviceId;
        const keyId = this._field(payload.keyId, 64);
        if (!keyId) throw new TeamError('Не указан ключ для отзыва', 'KEY_BAD_ID');
        const teamId = this._teamId(payload.teamId, { required: false });
        const record = this.agent.keys.revokePersonalKey({ keyId, actorId: localId, teamId });
        await this.syncKeysToAll();
        return { ok: true, key: record, status: await this.agent.getLocalStatus() };
      }

      case 'keys.reveal': {
        const localId = this.store.ensureIdentity().deviceId;
        const keyId = this._field(payload.keyId, 64) || null;
        const reveal = this.agent.keys.takeReveal(localId, keyId);
        if (!reveal) throw new TeamError('Ключ уже показан или недоступен — задайте или замените свой ключ', 'KEY_NO_REVEAL');
        return { ok: true, reveal };
      }

      case 'keys.outside.create': {
        const localId = this.store.ensureIdentity().deviceId;
        const label = typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : null;
        const result = this.agent.personalKeys.createKey({ label, actorId: localId });
        return { ok: true, key: result.record, secretKey: result.secretKey, status: await this.agent.getLocalStatus() };
      }

      case 'keys.outside.set': {
        const localId = this.store.ensureIdentity().deviceId;
        const value = typeof payload.value === 'string' ? payload.value.trim() : '';
        const label = typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : null;
        const result = this.agent.personalKeys.setKey({ value, label, actorId: localId });
        return { ok: true, key: result.record, secretKey: result.secretKey, status: await this.agent.getLocalStatus() };
      }

      case 'keys.outside.reveal': {
        const localId = this.store.ensureIdentity().deviceId;
        const keyId = this._field(payload.keyId, 64) || null;
        const reveal = this.agent.personalKeys.takeReveal(localId, keyId);
        if (!reveal) throw new TeamError('Ключ уже показан или недоступен — задайте или замените свой ключ', 'KEY_NO_REVEAL');
        return { ok: true, reveal };
      }

      case 'keys.outside.list': {
        const includeRevoked = payload.includeRevoked === true;
        const keys = this.agent.personalKeys.publicRecords({ includeRevoked });
        return { ok: true, keys, status: await this.agent.getLocalStatus() };
      }

      case 'keys.outside.revoke': {
        const localId = this.store.ensureIdentity().deviceId;
        const keyId = this._field(payload.keyId, 64);
        if (!keyId) throw new TeamError('Не указан ключ для отзыва', 'KEY_BAD_ID');
        const reason = typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : 'revoked';
        const record = this.agent.personalKeys.revokeKey({ keyId, actorId: localId, reason });
        return { ok: true, key: record, status: await this.agent.getLocalStatus() };
      }

      case 'keys.receive': {
        const received = await this.receiveKeysFromPeers();
        return { ok: true, ...received, status: await this.agent.getLocalStatus() };
      }

      case 'keys.list': {
        const teamId = this._teamId(payload.teamId, { required: false });
        const personal = this.agent.personalKeys.publicRecords();
        let team = [];
        if (teamId) {
          team = this.agent.keys.publicRecords({ teamId });
        } else if (this.store.getTeam()) {
          team = this.agent.keys.publicRecords();
        }
        return { ok: true, personal, team, status: await this.agent.getLocalStatus() };
      }

      case 'keys.settings.set': {
        const localId = this.store.ensureIdentity().deviceId;
        const personalRequired = typeof payload.personalRequired === 'boolean' ? payload.personalRequired : undefined;
        const deviceId = this._field(payload.deviceId, 64) || null;
        const exempt = typeof payload.exempt === 'boolean' ? payload.exempt : undefined;
        if (personalRequired === undefined && !deviceId) {
          throw new TeamError('Укажите personalRequired или deviceId+exempt', 'BAD_COMMAND');
        }
        const teamId = this._teamId(payload.teamId, { required: false });
        this.store.updateKeySettings({ personalRequired, deviceId, exempt, actorId: localId, teamId });
        await this.syncTeamToAll();
        return { ok: true, team: this.store.publicTeam(teamId || undefined).team, status: await this.agent.getLocalStatus() };
      }

      case 'vote.start': {
        const localId = this.store.ensureIdentity().deviceId;
        const proposal = this.agent.votes.startProposal({
          keyKind: payload.keyKind,
          keyId: payload.keyId,
          keyLabel: typeof payload.keyLabel === 'string' ? payload.keyLabel : null,
          deadlineKind: payload.deadlineKind === 'datetime' ? 'datetime' : 'duration',
          durationHours: typeof payload.durationHours === 'number' ? payload.durationHours : null,
          deadlineAt: typeof payload.deadlineAt === 'string' ? payload.deadlineAt : null,
          actorId: localId,
        });
        await this.syncVotesToAll();
        return { ok: true, proposal, status: await this.agent.getLocalStatus() };
      }

      case 'vote.cast': {
        const localId = this.store.ensureIdentity().deviceId;
        const proposal = this.agent.votes.vote({
          proposalId: String(payload.proposalId || ''),
          choice: String(payload.choice || ''),
          actorId: localId,
        });
        this.agent.sweep();
        await this.syncVotesToAll();
        return { ok: true, proposal, status: await this.agent.getLocalStatus() };
      }

      case 'vote.settings.set': {
        const localId = this.store.ensureIdentity().deviceId;
        const membersAllowed = typeof payload.membersAllowed === 'boolean' ? payload.membersAllowed : undefined;
        const defaultDurationHours = typeof payload.defaultDurationHours === 'number' ? payload.defaultDurationHours : undefined;
        if (membersAllowed === undefined && defaultDurationHours === undefined) {
          throw new TeamError('Не указаны настройки голосования', 'BAD_COMMAND');
        }
        this.store.updateVoteSettings({ membersAllowed, defaultDurationHours, actorId: localId });
        await this.syncTeamToAll();
        return { ok: true, team: this.store.publicTeam().team, status: await this.agent.getLocalStatus() };
      }

      case 'sync.now': {
        const summary = await this.reconcileAll();
        return { ok: true, summary, status: await this.agent.getLocalStatus() };
      }

      case 'sync.resolve': {
        const localId = this.store.ensureIdentity().deviceId;
        const caps = this.store.publicTeam().capabilities;
        if (!caps.isOwner && !caps.canManageKeys) {
          throw new TeamError('Недостаточно прав: требуется keys.manage или владелец', 'TEAM_FORBIDDEN');
        }
        const id = this._field(payload.id, 160);
        const choice = payload.choice === 'remote' ? 'remote' : 'local';
        if (!id) throw new TeamError('Не указан конфликт', 'BAD_COMMAND');
        this.agent.sync.resolveConflict({ id, choice, actorId: localId });
        return { ok: true, status: await this.agent.getLocalStatus() };
      }

      case 'vault.setPassword': {
        // Служебная команда локального stdio-runtime (не входит в мост JS):
        // приложение передаёт пароль vault из Keychain/памяти для sync.
        if (typeof payload.password !== 'string' || !payload.password) {
          throw new TeamError('Пароль не может быть пустым', 'BAD_COMMAND');
        }
        if (payload.password.length > 4096 || /[\r\n\0]/.test(payload.password)) {
          throw new TeamError('Некорректный пароль', 'BAD_COMMAND');
        }
        this.agent.setVaultPassword(payload.password);
        return { ok: true };
      }

      case 'remote.status': {
        const member = this._remoteMember();
        if (!member) return { online: false, message: 'Удалённое устройство не назначено' };
        const identity = this.store.ensureIdentity();
        if (member.deviceId === identity.deviceId) {
          return { online: true, local: true, deviceId: member.deviceId, name: member.name, server: await this.agent.server.status() };
        }
        const session = this._session(member.deviceId);
        try {
          const server = await session.request('server.status', {}, { timeoutMs: 4500 });
          return { online: true, deviceId: member.deviceId, name: member.name, server };
        } catch (err) {
          return { online: false, deviceId: member.deviceId, name: member.name, message: err && err.message ? err.message : 'Удалённое устройство недоступно' };
        }
      }

      case 'remote.start':
      case 'remote.stop':
      case 'remote.restart': {
        const member = this._remoteMember();
        if (!member) throw new TeamError('Удалённое устройство не назначено', 'TEAM_NO_REMOTE');
        if (member.deviceId === this.store.ensureIdentity().deviceId) {
          throw new TeamError('Удалённое устройство — это этот компьютер; управляйте локальным сервером в настройках', 'REMOTE_IS_LOCAL');
        }
        const action = command.split('.')[1];
        const session = this._session(member.deviceId);
        const server = await session.request(`server.${action}`, {}, { timeoutMs: 45_000 });
        return { server, deviceId: member.deviceId, name: member.name };
      }

      case 'remote.open': {
        const member = this._remoteMember();
        if (!member) throw new TeamError('Удалённое устройство не назначено', 'TEAM_NO_REMOTE');
        if (member.deviceId === this.store.ensureIdentity().deviceId) {
          throw new TeamError('Удалённое устройство — это этот компьютер', 'REMOTE_IS_LOCAL');
        }
        const session = this._session(member.deviceId);
        const server = await session.request('server.status', {}, { timeoutMs: 6000 });
        if (!server || !server.running) {
          throw new TeamError('Сервер на удалённом устройстве не запущен. Сначала запустите его.', 'REMOTE_SERVER_STOPPED');
        }
        let proxy = this.proxies.get(member.deviceId);
        if (!proxy) {
          proxy = new LocalUiProxy({ session });
          this.proxies.set(member.deviceId, proxy);
        }
        const url = await proxy.start();
        return { url, port: proxy.port, deviceId: member.deviceId, name: member.name };
      }

      default:
        throw new TeamError(`Неизвестная команда устройства: ${String(command).slice(0, 40)}`, 'BAD_COMMAND');
    }
  }

  async close() {
    for (const proxy of this.proxies.values()) {
      await proxy.stop().catch(() => {});
    }
    this.proxies.clear();
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    await this.agent.close();
  }
}

function sessionClose(session) {
  if (session) {
    try {
      session.close();
    } catch {
      // ignore
    }
  }
}
