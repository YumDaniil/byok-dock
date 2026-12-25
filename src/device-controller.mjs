import { EventEmitter } from 'node:events';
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
    version = '0.8.0',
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
  }

  _field(value, max = 48) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, max);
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
      await session.request('team.sync', { snapshot: this.store.buildTeamSyncPayload() }, { timeoutMs: 8000 });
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
        this.store.createTeam({ label, name });
        return { team: this.store.publicTeam().team, status: await this.agent.getLocalStatus() };
      }

      case 'team.rename': {
        const label = payload.label === undefined ? null : payload.label;
        if (label !== null && !TEAM_LABELS.includes(label)) throw new TeamError('Режим команды: «связка» или «команда»', 'TEAM_BAD_LABEL');
        const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name : null;
        if (label === null && name === null) throw new TeamError('Не указано, что изменить', 'BAD_COMMAND');
        this.store.renameTeam({ label, name });
        await this.syncTeamToAll();
        return { team: this.store.publicTeam().team };
      }

      case 'team.role.set': {
        const deviceId = this._field(payload.deviceId, 64);
        const role = String(payload.role || '');
        const member = this.store.setRole({ deviceId, role });
        await this.syncTeamToAll();
        return { member: this.store.getMember(member.deviceId), team: this.store.publicTeam().team };
      }

      case 'team.permission.set': {
        const deviceId = this._field(payload.deviceId, 64);
        const permission = String(payload.permission || '');
        const enabled = Boolean(payload.enabled);
        this.store.setPermission({ deviceId, permission, enabled });
        await this.syncTeamToAll();
        return { team: this.store.publicTeam().team };
      }

      case 'team.owner.transfer': {
        const deviceId = this._field(payload.deviceId, 64);
        this.store.transferOwnership({ deviceId });
        await this.syncTeamToAll();
        return { team: this.store.publicTeam().team };
      }

      case 'device.revoke': {
        const deviceId = this._field(payload.deviceId, 64);
        const team = this._teamOrThrow();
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
        const result = this.store.revokeDevice({ deviceId });
        if (!wasRemote) await this.syncTeamToAll();
        return { revoked: result.deviceId, wasRemote: result.wasRemote, team: this.store.publicTeam().team };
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
