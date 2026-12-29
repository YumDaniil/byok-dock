import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  configPath,
  vaultPath,
  writeFileAtomic,
  VERSION,
} from './config.mjs';
import { generateSelfSignedCert, certPinFromPem } from './device-cert.mjs';
import {
  ChannelError,
  FramedSocket,
  RpcPeer,
  acceptChannelHello,
  isLanAddress,
  tlsServerOptions,
  verifyClientAuth,
  CHANNEL_PROTOCOL,
} from './device-channel.mjs';
import { DiscoveryService, DISCOVERY_PORT } from './lan-discovery.mjs';
import { PairingManager, PairingError } from './device-pairing.mjs';
import { TeamStore, TEAM_SCHEMA_VERSION, TeamError } from './team.mjs';
import { TeamKeyStore } from './team-keys.mjs';
import { PersonalKeyStore } from './personal-keys.mjs';
import { migrateLegacyHubKey, migrateLegacyLinks, migratePersonalTeamKeys } from './v022-migration.mjs';
import { VoteStore } from './vote-store.mjs';
import { SyncEngine } from './sync-engine.mjs';
import { isAllowedProxyMethod, isAllowedProxyPath } from './device-http-path.mjs';

const DEFAULT_BIN = fileURLToPath(new URL('../bin/byokdock.mjs', import.meta.url));

/** Загрузить или создать TLS-сертификат устройства (device-tls.json, 0600). */
export function loadOrCreateDeviceCert(home, { logger = () => {} } = {}) {
  const file = path.join(home, 'device-tls.json');
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed.keyPem === 'string' && typeof parsed.certPem === 'string') {
      const pin = certPinFromPem(parsed.certPem);
      if (parsed.pin && parsed.pin !== pin) throw new Error('pin mismatch');
      const cert = new crypto.X509Certificate(parsed.certPem);
      if (!cert.checkPrivateKey(crypto.createPrivateKey(parsed.keyPem))) throw new Error('key mismatch');
      return { keyPem: parsed.keyPem, certPem: parsed.certPem, pin, createdAt: parsed.createdAt || null };
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') logger('device-tls.json повреждён — создаём новый сертификат устройства');
  }
  const generated = generateSelfSignedCert({ commonName: 'BYOK Dock Device' });
  const record = {
    schemaVersion: TEAM_SCHEMA_VERSION,
    keyPem: generated.keyPem,
    certPem: generated.certPem,
    pin: generated.pin,
    createdAt: new Date().toISOString(),
  };
  writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`, 0o600);
  return { keyPem: generated.keyPem, certPem: generated.certPem, pin: generated.pin, createdAt: record.createdAt };
}

function httpHealth(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Контроллер локального `byokdock serve` для headless-агента (Linux/CLI).
 * Пароль vault хранится только в памяти агента и передаётся только в stdin
 * дочернего процесса; в argv/логах/ответах его нет.
 */
export function createProcessServerController({
  home,
  servePort = 8787,
  password = null,
  binPath = DEFAULT_BIN,
  logger = () => {},
  startTimeoutMs = 20_000,
} = {}) {
  let child = null;
  let stopping = false;
  let lastError = null;
  let stderrTail = '';

  const status = async () => {
    const running = Boolean(child && child.exitCode === null && !child.killed);
    return {
      state: running ? 'running' : (lastError ? 'error' : 'stopped'),
      port: servePort,
      running,
      pid: running ? child.pid : null,
      ...(lastError ? { message: lastError } : {}),
    };
  };

  const start = async () => {
    if (child && child.exitCode === null) return status();
    lastError = null;
    stderrTail = '';
    if (!password) throw new ChannelError('Пароль хранилища не передан агенту устройства', 'SERVER_NEEDS_PASSWORD');
    if (!fs.existsSync(configPath(home)) || !fs.existsSync(vaultPath(home))) {
      throw new ChannelError('Хранилище не создано: выполните byokdock init на устройстве', 'SERVER_NOT_INITIALIZED');
    }
    const env = { ...process.env, BYOKDOCK_HOME: home };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    try {
      delete env.BYOKDOCK_TEST_PASSWORD;
    } catch {
      // ignore
    }
    const proc = spawn(process.execPath, [binPath, 'serve', '--port', String(servePort), '--password-stdin'], {
      env,
      cwd: path.dirname(binPath),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    stopping = false;
    child = proc;
    proc.stdout.on('data', (chunk) => {
      const text = String(chunk);
      for (const line of text.split('\n')) {
        if (line.trim()) logger(`serve: ${line.trim().slice(0, 200)}`);
      }
    });
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-4000);
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) logger(`serve(stderr): ${line.trim().slice(0, 200)}`);
      }
    });
    proc.on('exit', (code) => {
      if (child === proc) child = null;
      if (!stopping) {
        const tail = stderrTail.trim().split('\n').filter(Boolean).pop() || '';
        lastError = `Сервер неожиданно остановился (код ${code})${tail ? `: ${tail.slice(0, 200)}` : ''}`;
        logger(lastError);
      }
    });
    proc.stdin.write(`${password}\n`);
    proc.stdin.end();

    const startedAt = Date.now();
    while (Date.now() - startedAt < startTimeoutMs) {
      if (child !== proc || proc.exitCode !== null) {
        const tail = stderrTail.trim().split('\n').filter(Boolean).pop() || 'не удалось запустить сервер';
        lastError = tail.slice(0, 240);
        throw new ChannelError(lastError, 'SERVER_START_FAILED');
      }
      if (await httpHealth(servePort)) {
        return status();
      }
      await sleep(150);
    }
    stopping = true;
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    child = null;
    lastError = 'Сервер не ответил на /health вовремя';
    throw new ChannelError(lastError, 'SERVER_START_TIMEOUT');
  };

  const stop = async () => {
    const proc = child;
    stopping = true;
    if (!proc) {
      lastError = null;
      return status();
    }
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    const startedAt = Date.now();
    while (proc.exitCode === null && Date.now() - startedAt < 5000) await sleep(80);
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    child = null;
    lastError = null;
    return status();
  };

  const restart = async () => {
    await stop();
    return start();
  };

  const dispose = async () => {
    await stop();
  };

  return { status, start, stop, restart, dispose, getPort: () => servePort, setPassword: (value) => { password = value; } };
}

/**
 * Агент устройства: TLS 1.3-листенер только LAN + discovery + спаривание +
 * управление сервером + защищённый прокси UI/API. Слушает только когда
 * явно включено «Разрешить управление»; 8787 (serve) не открывает.
 */
export class DeviceAgent extends EventEmitter {
  constructor({
    home,
    store = null,
    version = VERSION,
    lanPort = 8788,
    host = '0.0.0.0',
    discoveryPort = DISCOVERY_PORT,
    discoveryHost = '0.0.0.0',
    multicast = true,
    allowControl = false,
    serverController = null,
    servePort = 8787,
    servePassword = null,
    binPath = DEFAULT_BIN,
    codeTtlMs,
    pendingTtlMs,
    now = () => Date.now(),
    logger = () => {},
    keys = null,
    personalKeys = null,
    votes = null,
    sync = null,
    vaultPassword = null,
  } = {}) {
    if (!home) throw new Error('DeviceAgent: не задан каталог данных');
    super();
    if (lanPort === servePort) throw new Error('Порт агента устройств не может совпадать с портом serve (8787)');
    this.home = home;
    this.store = store || new TeamStore({ home, now });
    this.identity = this.store.ensureIdentity();
    this.version = version;
    this.host = host;
    this.lanPort = lanPort;
    this.boundLanPort = null;
    this.discoveryPort = discoveryPort;
    this.discoveryHost = discoveryHost;
    this.multicast = multicast;
    this.servePort = servePort;
    this.now = now;
    this.logger = logger;
    this.server = serverController || createProcessServerController({
      home,
      servePort,
      password: servePassword,
      binPath,
      logger,
    });
    this.cert = loadOrCreateDeviceCert(home, { logger });
    this.pairing = new PairingManager({
      store: this.store,
      identity: { ...this.identity, platform: this.identity.platform },
      getLanPort: () => this.boundLanPort || this.lanPort,
      now,
      codeTtlMs,
      pendingTtlMs,
      logger,
    });
    this.pairing.on('pending', (pending) => this.emit('pairingPending', pending));
    this.pairing.on('paired', (info) => this.emit('paired', info));
    this.keys = keys || new TeamKeyStore({ home, teamStore: this.store, now });
    this.personalKeys = personalKeys || new PersonalKeyStore({ home, teamStore: this.store, now });
    // v0.22: перенос старого ключа хаба и ключей связок в личные — до первого
    // чтения статуса/ключей. Идемпотентно и безопасно при отсутствии файлов.
    this.startupMigration = this._migrateLegacyKeys();
    this.votes = votes || new VoteStore({ home, teamStore: this.store, now, logger });
    this.sync = sync || new SyncEngine({
      home,
      teamStore: this.store,
      password: vaultPassword || servePassword || null,
      now,
      logger,
    });
    this.votes.setDeletionHandler((proposal) => this._applyVoteDeletion(proposal));
    this.sync.setVoteChecker((voteId, info) => this.votes.isPassed(voteId, info));
    this.pendingKeyDeliveries = new Map();
    this.tlsServer = null;
    this.discovery = null;
    this._allowed = false;
    this.connections = new Set();
  }

  /**
   * v0.22: однократный перенос старого ключа хаба (config.json → личный
   * «Основной») и активных ключей связок (team-keys.json → личные). Старые
   * файлы не изменяются. Ошибки/битые файлы не роняют старт; сводка содержит
   * только counts/ids/коды причин — без секретов и хешей.
   */
  _migrateLegacyKeys() {
    const errorCode = (err) => {
      const code = err && err.code;
      return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'startup-migration-error';
    };
    const summary = {
      hubKey: { migrated: false },
      links: { links: 0, migrated: 0, migratedIds: [], skipped: 0 },
      personalTeam: { migrated: 0, migratedIds: [], skipped: 0 },
    };
    try {
      const hub = migrateLegacyHubKey({ home: this.home, teamStore: this.store, now: this.now });
      summary.hubKey = {
        migrated: Boolean(hub && hub.migrated),
        ...(hub && typeof hub.keyId === 'string' ? { keyId: hub.keyId } : {}),
        ...(hub && typeof hub.existingId === 'string' ? { existingId: hub.existingId } : {}),
        ...(hub && typeof hub.skippedReason === 'string' ? { skippedReason: hub.skippedReason } : {}),
      };
    } catch (err) {
      summary.hubKey = { migrated: false, skippedReason: errorCode(err) };
    }
    try {
      const links = migrateLegacyLinks({
        home: this.home,
        teamStore: this.store,
        personalKeyStore: this.personalKeys,
        now: this.now,
      });
      const migratedKeys = Array.isArray(links && links.migratedKeys) ? links.migratedKeys : [];
      summary.links = {
        links: Array.isArray(links && links.linkIds) ? links.linkIds.length : 0,
        migrated: migratedKeys.length,
        migratedIds: migratedKeys.map((item) => item.toKeyId).filter((id) => typeof id === 'string'),
        skipped: Array.isArray(links && links.skipped) ? links.skipped.length : 0,
        ...(links && typeof links.skippedReason === 'string' ? { skippedReason: links.skippedReason } : {}),
      };
    } catch (err) {
      summary.links = { links: 0, migrated: 0, migratedIds: [], skipped: 0, skippedReason: errorCode(err) };
    }
    try {
      const personalTeam = migratePersonalTeamKeys({
        home: this.home,
        teamStore: this.store,
        personalKeyStore: this.personalKeys,
        now: this.now,
      });
      const migratedKeys = Array.isArray(personalTeam && personalTeam.migratedKeys) ? personalTeam.migratedKeys : [];
      summary.personalTeam = {
        migrated: migratedKeys.length,
        migratedIds: migratedKeys.map((item) => item.toKeyId).filter((id) => typeof id === 'string'),
        skipped: Array.isArray(personalTeam && personalTeam.skipped) ? personalTeam.skipped.length : 0,
        ...(personalTeam && typeof personalTeam.skippedReason === 'string' ? { skippedReason: personalTeam.skippedReason } : {}),
      };
    } catch (err) {
      summary.personalTeam = { migrated: 0, migratedIds: [], skipped: 0, skippedReason: errorCode(err) };
    }
    if (summary.hubKey.migrated || summary.links.migrated > 0 || summary.personalTeam.migrated > 0) {
      this.logger(`v0.22 миграция ключей: хаб ${summary.hubKey.migrated ? 'перенесён' : 'не изменён'}, ключей связок перенесено: ${summary.links.migrated}, личных-командных перенесено: ${summary.personalTeam.migrated}`);
    }
    return summary;
  }

  get allowed() {
    return this._allowed;
  }

  get agentPort() {
    return this.boundLanPort || this.lanPort;
  }

  /** Включить/выключить приём LAN-соединений (по умолчанию выключено). */
  async allowControl(enabled, { generateCode = true } = {}) {
    const want = Boolean(enabled);
    if (want === this._allowed && (want ? this.tlsServer : !this.tlsServer)) {
      if (want && generateCode && !this.pairing.getCodeInfo()) this.pairing.createCode();
      return this.getLocalStatus();
    }
    if (want) {
      if (!this.tlsServer) {
        const server = tls.createServer(
          tlsServerOptions({ keyPem: this.cert.keyPem, certPem: this.cert.certPem }),
          (socket) => this._onTlsConnection(socket),
        );
        server.on('tlsClientError', () => {
          // Не логируем детали TLS-ошибок (без сертификатов/данных клиента).
        });
        server.on('error', (err) => this.logger(`agent: ошибка TLS-сервера ${err && err.code ? err.code : ''}`));
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(this.lanPort, this.host, () => {
            server.removeListener('error', reject);
            resolve();
          });
        });
        this.tlsServer = server;
        const address = server.address();
        this.boundLanPort = address && typeof address === 'object' ? address.port : this.lanPort;
      }
      this._allowed = true;
      if (this.discoveryPort !== null && this.discoveryPort !== undefined && !this.discovery) {
        const discovery = new DiscoveryService({
          deviceId: this.identity.deviceId,
          name: this.identity.name,
          version: this.version,
          getPort: () => this.agentPort,
          getStatus: () => 'ready',
          port: this.discoveryPort,
          host: this.discoveryHost,
          multicast: this.multicast,
          logger: this.logger,
        });
        try {
          await discovery.start();
          this.discovery = discovery;
        } catch (err) {
          this.logger(`discovery не запущен: ${err && err.code ? err.code : 'ошибка'}`);
        }
      }
      if (generateCode) this.pairing.createCode();
      else if (!this.pairing.getCodeInfo()) this.pairing.createCode();
      return this.getLocalStatus();
    }
    // Выключение: закрываем листенер, discovery, соединения и код.
    await this._dropConnections();
    if (this.discovery) {
      this.discovery.stop();
      this.discovery = null;
    }
    if (this.tlsServer) {
      const server = this.tlsServer;
      this.tlsServer = null;
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    this.boundLanPort = null;
    this._allowed = false;
    this.pairing.clearCode();
    this.pairing._pending = null;
    return this.getLocalStatus();
  }

  rotatePairingCode() {
    if (!this._allowed) throw new PairingError('Сначала включите «Разрешить управление»', 'PAIR_DISABLED');
    return this.pairing.createCode();
  }

  confirmPairing(requestId, accept) {
    return this.pairing.confirm(requestId, accept);
  }

  renameDevice(name) {
    const device = this.store.renameDevice(name);
    this.identity = this.store.ensureIdentity();
    if (this.discovery) this.discovery.name = device.name;
    return device;
  }

  async _dropConnections() {
    for (const conn of [...this.connections]) {
      try {
        conn.rpc.close();
      } catch {
        // ignore
      }
      try {
        conn.framed.destroy();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
  }

  _onTlsConnection(socket) {
    if (!isLanAddress(socket.remoteAddress)) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      return;
    }
    if (!this._allowed) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      return;
    }
    this._handleTlsSocket(socket).catch((err) => {
      this.logger(`agent: соединение отклонено (${err && err.code ? err.code : 'ошибка'})`);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
  }

  async _handleTlsSocket(socket) {
    const screened = { ...this.identity, platform: this.identity.platform };
    const framed = new FramedSocket(socket);
    framed.on('error', () => {});
    let helloResult;
    try {
      helloResult = await acceptChannelHello({ framed, identity: screened, onOtherMessage: true });
    } catch (err) {
      framed.destroy();
      return;
    }
    if (helloResult.kind === 'other') {
      const message = helloResult.message;
      if (message && message.type === 'pair-init') {
        await this.pairing.handleServerInit({ framed, serverNonce: helloResult.nonce, message });
        return;
      }
      try {
        framed.send({ type: 'auth-error', code: 'CHANNEL_BAD_PROTOCOL', message: 'Ожидалась аутентификация или спаривание' });
      } catch {
        // ignore
      }
      framed.close();
      return;
    }
    const message = helloResult.message;
    let member = null;
    try {
      member = typeof message.deviceId === 'string' ? this.store.getMember(message.deviceId) : null;
    } catch {
      member = null;
    }
    try {
      const verified = verifyClientAuth({
        message,
        serverIdentity: screened,
        serverNonce: helloResult.nonce,
        member,
      });
      framed.send({ type: 'auth-ok', nonce: message.nonce, signature: verified.serverSignature });
      const rpc = new RpcPeer(framed);
      const conn = { rpc, framed, socket, deviceId: verified.deviceId };
      this.connections.add(conn);
      rpc.on('close', () => this.connections.delete(conn));
      framed.on('close', () => this.connections.delete(conn));
      rpc.setRequestHandler((method, params) => this.handleRemoteRequest(verified.deviceId, method, params));
      this.store.markLastSeen(verified.deviceId);
    } catch (err) {
      try {
        framed.send({
          type: 'auth-error',
          code: err && err.code ? err.code : 'CHANNEL_AUTH_FAILED',
          message: err && err.message ? err.message : 'Аутентификация отклонена',
        });
      } catch {
        // ignore
      }
      framed.close();
    }
  }

  _requirePermission(deviceId, permission) {
    const member = this.store.getMember(deviceId);
    if (!member) throw new ChannelError('Устройство не входит в команду', 'FORBIDDEN');
    if (member.revokedAt) throw new ChannelError('Устройство отозвано', 'FORBIDDEN');
    if (!this.store.can(deviceId, permission)) {
      throw new ChannelError(`Недостаточно прав: требуется ${permission}`, 'FORBIDDEN');
    }
    return member;
  }

  _requireAnyPermission(deviceId, permissions) {
    const member = this.store.getMember(deviceId);
    if (!member) throw new ChannelError('Устройство не входит в команду', 'FORBIDDEN');
    if (member.revokedAt) throw new ChannelError('Устройство отозвано', 'FORBIDDEN');
    if (!permissions.some((permission) => this.store.can(deviceId, permission))) {
      throw new ChannelError(`Недостаточно прав: требуется одно из ${permissions.join(', ')}`, 'FORBIDDEN');
    }
    return member;
  }

  // MARK: v0.9 — ключи, голосование, синхронизация

  _localDeviceId() {
    return this.store.ensureIdentity().deviceId;
  }

  /** Удаление ключа применяется только после прошедшего голосования. */
  _applyVoteDeletion(proposal) {
    if (proposal.keyKind === 'byok') {
      const record = this.keys.revokeByVote(proposal.keyId, proposal.id);
      if (!record) throw new ChannelError('BYOK-ключ не найден', 'KEY_NOT_FOUND');
      this.emit('keysChanged', { keyId: proposal.keyId });
      return true;
    }
    if (proposal.keyKind === 'provider') {
      this.sync.deleteProvider(proposal.keyId, { voteId: proposal.id, deletedBy: this._localDeviceId() });
      this.emit('vaultChanged', { alias: proposal.keyId });
      return true;
    }
    throw new ChannelError('Неизвестная категория ключа', 'VOTE_BAD_KIND');
  }

  setVaultPassword(password) {
    const changed = this.sync.setPassword(password);
    try {
      this.sweep();
    } catch {
      // sweep требует команду — если её нет, просто ждём
    }
    return changed;
  }

  sweep() {
    if (!this.store.getTeam()) return [];
    const results = [];
    try {
      results.push(...this.votes.sweep());
    } catch {
      // ошибки отдельного голосования не должны ломать статус
    }
    try {
      this.sync.sweep();
    } catch {
      // отложенные удаления повторим позже
    }
    return results;
  }

  _syncEnabledLocal() {
    const team = this.store.getTeam();
    if (!team) return false;
    const localId = this._localDeviceId();
    const local = team.members.find((m) => m.deviceId === localId);
    if (!local || local.revokedAt) return false;
    return this.store.can(localId, 'keys.sync');
  }

  /** Синхронизация разрешена только если она включена на обоих устройствах и у инициатора есть keys.sync. */
  _requireSyncAllowed(actorId) {
    const team = this.store.getTeam();
    if (!team) throw new ChannelError('Команда ещё не создана', 'TEAM_NOT_FOUND');
    if (!this._syncEnabledLocal()) {
      throw new ChannelError('Синхронизация vault выключена на этом устройстве — нужно право keys.sync', 'SYNC_DISABLED');
    }
    this._requirePermission(actorId, 'keys.sync');
    return team;
  }

  buildTeamSyncSnapshot() {
    const snapshot = this.store.buildTeamSyncPayload();
    snapshot.keys = this.keys.buildSyncPayload(snapshot.teamId);
    snapshot.votes = this.votes.buildSyncPayload();
    return snapshot;
  }

  queueKeyDelivery(targetDeviceId, item) {
    if (!targetDeviceId || !item || typeof item.keyId !== 'string' || typeof item.key !== 'string') return 0;
    const list = this.pendingKeyDeliveries.get(targetDeviceId) || [];
    list.push({ keyId: item.keyId, key: item.key, label: item.label || '' });
    this.pendingKeyDeliveries.set(targetDeviceId, list.slice(-50));
    return this.pendingKeyDeliveries.get(targetDeviceId).length;
  }

  takeKeyDeliveries(deviceId) {
    const list = this.pendingKeyDeliveries.get(deviceId) || [];
    this.pendingKeyDeliveries.delete(deviceId);
    return list;
  }

  _applyTeamSyncParams(actorId, params) {
    this.store.applyTeamSync(params.snapshot, { actorId });
    let keysSummary = null;
    let votesSummary = null;
    if (params.keys) {
      keysSummary = this.keys.applySync(params.keys, {
        actorId,
        teamId: params.snapshot && params.snapshot.teamId ? params.snapshot.teamId : null,
        isVotePassed: (voteId, info) => this.votes.isPassed(voteId, info),
      });
    }
    if (params.votes) {
      votesSummary = this.votes.applySync(params.votes, { actorId });
    }
    return { keysSummary, votesSummary };
  }

  /**
   * Обработчик методов от аутентифицированного устройства. Права проверяются
   * здесь, на агенте, а не только в UI основного устройства.
   */
  async handleRemoteRequest(deviceId, method, params = {}) {
    const member = this.store.getMember(deviceId);
    if (!member) throw new ChannelError('Устройство не входит в команду', 'FORBIDDEN');
    if (member.revokedAt) throw new ChannelError('Устройство отозвано', 'FORBIDDEN');
    switch (method) {
      case 'status':
        return this.getNetworkStatus();
      case 'server.status':
        this._requirePermission(deviceId, 'server.control');
        return this.server.status();
      case 'server.start':
        this._requirePermission(deviceId, 'server.control');
        return this.server.start();
      case 'server.stop':
        this._requirePermission(deviceId, 'server.control');
        return this.server.stop();
      case 'server.restart':
        this._requirePermission(deviceId, 'server.control');
        return this.server.restart();
      case 'team.sync': {
        const team = this.store.getTeam();
        if (!team) throw new ChannelError('Локальная команда не создана', 'TEAM_NOT_FOUND');
        // Права team.manage/owner проверяет applyTeamSync по актору.
        this._applyTeamSyncParams(deviceId, params);
        this.emit('teamSynced', { by: deviceId });
        return { ok: true };
      }
      case 'votes.state':
        return { snapshot: this.votes.buildSyncPayload() };
      case 'votes.sync': {
        const summary = this.votes.applySync(params.snapshot, { actorId: deviceId });
        this.emit('votesChanged');
        return { summary };
      }
      case 'vote.cast': {
        const proposal = this.votes.vote({
          proposalId: params.proposalId,
          choice: params.choice,
          actorId: deviceId,
        });
        this.emit('votesChanged');
        return { proposal };
      }
      case 'vote.start': {
        const proposal = this.votes.startProposal({
          keyKind: params.keyKind,
          keyId: params.keyId,
          keyLabel: params.keyLabel,
          deadlineKind: params.deadlineKind,
          durationHours: params.durationHours,
          deadlineAt: params.deadlineAt,
          actorId: deviceId,
        });
        this.emit('votesChanged');
        return { proposal };
      }
      case 'keys.state': {
        // Список записей (хеши/метаданные) — только при keys.view/keys.sync/keys.manage.
        if (this.store.getTeam()) this._requireAnyPermission(deviceId, ['keys.view', 'keys.sync', 'keys.manage']);
        return { snapshot: this.keys.buildSyncPayload() };
      }
      case 'keys.sync': {
        const summary = this.keys.applySync(params.snapshot, {
          actorId: deviceId,
          teamId: params.teamId || null,
          isVotePassed: (voteId, info) => this.votes.isPassed(voteId, info),
        });
        this.emit('keysChanged');
        return { summary };
      }
      case 'keys.deliver': {
        const deliveries = this.takeKeyDeliveries(deviceId);
        return { deliveries };
      }
      case 'keys.deliver.push': {
        // Доставку ключа другому устройству выполняет владелец/keys.manage.
        this._requirePermission(deviceId, 'keys.manage');
        const items = Array.isArray(params.deliveries) ? params.deliveries : [];
        const localId = this._localDeviceId();
        let accepted = 0;
        for (const item of items.slice(0, 50)) {
          if (this.keys.rememberDelivery(item, localId)) accepted += 1;
        }
        if (accepted > 0) this.emit('keysChanged', { delivered: accepted });
        return { accepted };
      }
      case 'sync.pull': {
        this._requireSyncAllowed(deviceId);
        return { package: this.sync.exportPackage() };
      }
      case 'sync.push': {
        this._requireSyncAllowed(deviceId);
        const summary = this.sync.applyPackage(params.package, { actorId: deviceId });
        this.emit('syncChanged');
        return { summary };
      }
      case 'device.revoked': {
        const team = this.store.getTeam();
        if (!team) return { ok: true };
        const actorPerms = this.store.effectivePermissions(deviceId);
        const isOwner = team.ownerDeviceId === deviceId || this.store.getMember(deviceId)?.role === 'owner';
        if (!isOwner && !actorPerms.includes('team.manage')) {
          throw new ChannelError('Недостаточно прав для отзыва', 'FORBIDDEN');
        }
        if (params.teamId && params.teamId !== team.id) {
          throw new ChannelError('teamId не совпадает', 'TEAM_SYNC_MISMATCH');
        }
        setTimeout(() => {
          this.leaveTeamAndDisable().catch(() => {});
        }, 60);
        return { ok: true };
      }
      case 'proxy.http':
        this._requirePermission(deviceId, 'server.control');
        return this._proxyHttp(params);
      default:
        throw new ChannelError(`Метод не поддерживается: ${String(method).slice(0, 40)}`, 'METHOD_NOT_FOUND');
    }
  }

  async leaveTeamAndDisable() {
    await this._dropConnections();
    this.store.clearTeam();
    try {
      await this.allowControl(false);
    } catch {
      // ignore
    }
    this.emit('teamCleared');
  }

  async _currentServePort() {
    if (typeof this.server.getPort === 'function') {
      try {
        const port = await this.server.getPort();
        if (Number.isInteger(port) && port > 0) return port;
      } catch {
        // ignore
      }
    }
    const status = await this.server.status().catch(() => null);
    if (status && Number.isInteger(status.port)) return status.port;
    return this.servePort;
  }

  async _proxyHttp(params) {
    const method = String(params.method || 'GET').toUpperCase();
    const requestPath = String(params.path || '');
    if (!isAllowedProxyMethod(method) || !isAllowedProxyPath(requestPath)) {
      throw new ChannelError('Путь или метод недоступны через прокси устройств', 'PROXY_BAD_PATH');
    }
    const allowedHeaders = {};
    const sourceHeaders = params.headers && typeof params.headers === 'object' ? params.headers : {};
    for (const name of ['authorization', 'content-type', 'accept']) {
      const value = sourceHeaders[name] ?? sourceHeaders[name.toUpperCase()] ?? sourceHeaders[name[0].toUpperCase() + name.slice(1)];
      if (typeof value === 'string' && value.length <= 8192 && !/[\r\n]/.test(value)) allowedHeaders[name] = value;
    }
    let body = null;
    if (typeof params.bodyBase64 === 'string' && params.bodyBase64.length > 0) {
      body = Buffer.from(params.bodyBase64, 'base64');
      if (body.length > 2_000_000) throw new ChannelError('Слишком большое тело запроса прокси', 'PROXY_TOO_LARGE');
    }
    const port = await this._currentServePort();
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: requestPath,
        method,
        headers: allowedHeaders,
        timeout: 15_000,
      }, (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > 4_000_000) {
            req.destroy();
            reject(new ChannelError('Ответ сервера слишком большой для прокси', 'PROXY_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            contentType: res.headers['content-type'] || 'application/octet-stream',
            bodyBase64: Buffer.concat(chunks).toString('base64'),
          });
        });
        res.on('error', () => reject(new ChannelError('Ошибка чтения ответа сервера', 'PROXY_FAILED')));
      });
      req.on('timeout', () => {
        req.destroy(new Error('timeout'));
      });
      req.on('error', (err) => {
        if (err && err.code === 'ECONNREFUSED') {
          resolve({ offline: true, message: 'Сервер на удалённом устройстве не запущен' });
          return;
        }
        reject(new ChannelError('Сервер на устройстве недоступен', 'PROXY_FAILED'));
      });
      if (body) req.write(body);
      req.end();
    });
  }

  async getNetworkStatus() {
    return {
      device: {
        deviceId: this.identity.deviceId,
        name: this.identity.name,
        platform: this.identity.platform,
        version: this.version,
      },
      server: await this.server.status(),
    };
  }

  async refreshPairing() {
    // Код не создаётся автоматически: только при включении управления,
    // явном запросе нового кода или повторном включении.
    return this.pairing.getCodeInfo();
  }

  async getLocalStatus() {
    const info = await this.refreshPairing();
    const publicTeam = this.store.publicTeam();
    const localId = this._localDeviceId();
    if (publicTeam.team) {
      this.sweep();
    }
    const keysState = publicTeam.team
      ? this.keys.publicState({ deviceId: localId, teamId: publicTeam.team.id })
      : {
        records: [],
        personalRecords: [],
        settings: { personalRequired: true, personalOptionalFor: [] },
        personal: {
          record: null,
          records: [],
          required: false,
          exempt: false,
          active: false,
          revealAvailable: false,
          revealKeyId: null,
        },
        capabilities: { canViewKeys: false, canEditKeys: false, canManageKeys: false, canManageSettings: false, canCreateForOthers: false, canCreateSelf: false },
      };
    if (publicTeam.team) {
      // v0.22: личный-командный тип убран. В keys.records/teamKeys — только
      // обще-командные ключи; старые personal-записи читаются store-ом для
      // миграции, но здесь не предлагаются как рабочий тип.
      keysState.records = (Array.isArray(keysState.records) ? keysState.records : [])
        .filter((record) => record.type === 'team');
      keysState.personalRecords = [];
      keysState.personal = {
        ...keysState.personal,
        record: null,
        records: [],
        required: false,
        active: false,
        revealAvailable: false,
        revealKeyId: null,
      };
    }
    const votesState = publicTeam.team
      ? this.votes.publicState({ deviceId: localId })
      : { settings: { membersAllowed: false, defaultDurationHours: 24 }, pending: [], open: [], history: [] };
    const syncStatus = this.sync.publicStatus();
    return {
      ok: true,
      version: this.version,
      device: {
        ...publicTeam.device,
        version: this.version,
        platformLabel: publicTeam.device.platform,
      },
      team: publicTeam.team,
      teams: Array.isArray(publicTeam.teams) ? publicTeam.teams : [],
      link: publicTeam.link || null,
      groups: Array.isArray(publicTeam.groups) ? publicTeam.groups : [],
      activeId: publicTeam.activeId || null,
      activeKind: publicTeam.activeKind || null,
      capabilities: publicTeam.capabilities,
      keys: keysState,
      teamKeys: keysState,
      personalKey: this.personalKeys.publicState({ deviceId: localId }),
      personalKeys: this.personalKeys.publicRecords(),
      votes: votesState,
      sync: {
        enabled: this._syncEnabledLocal(),
        hasPassword: this.sync.hasPassword(),
        status: syncStatus,
      },
      control: {
        allowed: this._allowed,
        lanPort: this._allowed ? this.agentPort : this.lanPort,
        host: this.host,
        lanOnly: true,
        discovery: {
          enabled: Boolean(this.discovery),
          port: this.discoveryPort,
        },
        pairing: info,
        pending: this.pairing.getPending(),
        warning: 'Только локальная сеть. Не используйте в недоверенной сети; ключи и vault остаются на своих устройствах.',
      },
      server: await this.server.status(),
    };
  }

  async close({ disposeServer = true } = {}) {
    await this._dropConnections();
    if (this.discovery) {
      this.discovery.stop();
      this.discovery = null;
    }
    if (this.tlsServer) {
      const server = this.tlsServer;
      this.tlsServer = null;
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    this.boundLanPort = null;
    this._allowed = false;
    this.pairing.clearCode();
    if (disposeServer && typeof this.server.dispose === 'function') {
      await this.server.dispose();
    }
  }
}

export { DISCOVERY_PORT };
