/**
 * Ядро моста BYOK Dock для Windows: те же команды, что у macOS AppBridge.
 * Работает без Electron-зависимостей (для самотестов), внешние действия
 * (открыть браузер) передаются колбэком openExternal.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DeviceRuntime } from './device-runtime.mjs';
import { ServerController } from './server-controller.mjs';
import {
  APP_BUILD,
  APP_VERSION,
  DEFAULT_PORT,
  dataDirectory,
  profileTarget,
} from './settings-store.mjs';
import {
  AUTO_INTEGRATION_IDS,
  BridgeError,
  DEVICE_ALLOWED_COMMANDS,
  EXPERIMENTAL_INTEGRATION_IDS,
  MAX_BODY_BYTES,
  MAX_PASSWORD_LENGTH,
  deviceTimeout,
  normalizedMethod,
  parseDevicePayload,
  parseIntegrationRequest,
  parseSettingsPatch,
  validateApiPath,
} from './bridge-policy.mjs';

function localAddresses() {
  const out = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (!entry || entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address && !entry.address.startsWith('169.254.') && !out.includes(entry.address)) {
        out.push(entry.address);
      }
    }
  }
  return out;
}

export class NativeBridge {
  constructor({
    nodeExe,
    appDir,
    scriptPath,
    publicDir,
    settingsStore,
    credentials,
    masterKeyStore = null,
    baseEnv = process.env,
    spawnImpl = undefined,
    fetchImpl = globalThis.fetch,
    openExternal = null,
    now = () => Date.now(),
  }) {
    this.nodeExe = nodeExe;
    this.appDir = appDir;
    this.scriptPath = scriptPath;
    this.publicDir = publicDir;
    this.settingsStore = settingsStore;
    this.credentials = credentials;
    this.masterKeyStore = masterKeyStore;
    this.baseEnv = baseEnv;
    this.fetchImpl = fetchImpl;
    this.openExternal = openExternal;
    this.now = now;

    this.server = new ServerController({
      nodeExe,
      appDir,
      scriptPath,
      settingsStore,
      credentials,
      masterKeyStore,
      baseEnv,
      spawnImpl,
      fetchImpl,
      now,
    });
    this.device = new DeviceRuntime({
      nodeExe,
      appDir,
      scriptPath,
      baseEnv,
      spawnImpl,
      getVaultPassword: () => this.server.deviceSyncPassword(),
    });
    this.device.onServerControl = async (action) => {
      if (this.settingsStore.get().mode === 'remote' && action !== 'status') {
        const err = new Error('Локальный сервер неактивен в SSH-режиме.');
        err.code = 'SERVER_LOCAL_MODE_OFF';
        throw err;
      }
      if (action === 'start') await this.server.startFromUI();
      else if (action === 'stop') await this.server.stop();
      else if (action === 'restart') await this.server.restart();
      this._syncDevicePassword();
      const snap = this.server.snapshot();
      const out = { state: snap.state, port: snap.activePort || snap.port, running: snap.state === 'running' };
      if (snap.message) out.message = snap.message;
      return out;
    };
  }

  _syncDevicePassword() {
    const password = this.server.deviceSyncPassword();
    if (password) this.device.setPassword(password);
  }

  appInfo() {
    return { name: 'BYOK Dock', version: APP_VERSION, build: APP_BUILD };
  }

  _vaultFiles() {
    const home = dataDirectory(this.baseEnv);
    const configFile = path.join(home, 'config.json');
    const vaultFile = path.join(home, 'vault.enc');
    return { home, configFile, vaultFile, configExists: fs.existsSync(configFile), vaultExists: fs.existsSync(vaultFile) };
  }

  needsSetup() {
    const files = this._vaultFiles();
    return !files.configExists || !files.vaultExists;
  }

  setupStatus() {
    const files = this._vaultFiles();
    return {
      ok: true,
      needsSetup: !files.configExists || !files.vaultExists,
      dataDir: files.home,
      configExists: files.configExists,
      vaultExists: files.vaultExists,
      app: this.appInfo(),
    };
  }

  /** Первый запуск: создать config.json и vault.enc, показать ключ хаба один раз. */
  async createVault({ password, passwordConfirm } = {}) {
    const autoMode = Boolean(this.masterKeyStore);
    if (!autoMode) {
      if (typeof password !== 'string' || !password) throw new BridgeError('Введите пароль хранилища.');
      if (password.length < 8) throw new BridgeError('Пароль хранилища должен быть не короче 8 символов.');
      if (password.length > MAX_PASSWORD_LENGTH) throw new BridgeError('Слишком длинный пароль.');
      if (/[\r\n\x00]/.test(password)) throw new BridgeError('Пароль не может содержать перевод строки.');
      if (passwordConfirm !== undefined && passwordConfirm !== null && password !== passwordConfirm) {
        throw new BridgeError('Пароли не совпадают.');
      }
    }
    const files = this._vaultFiles();
    if (files.configExists || files.vaultExists) {
      throw new BridgeError('Хранилище уже существует. Закройте окно первого запуска и откройте приложение снова.');
    }
    let configMod;
    let vaultMod;
    let authMod;
    let vaultAutoMod;
    try {
      const modUrl = (name) => pathToFileURL(path.join(this.appDir, 'src', name)).href;
      [configMod, vaultMod, authMod] = await Promise.all([
        import(modUrl('config.mjs')),
        import(modUrl('vault.mjs')),
        import(modUrl('auth.mjs')),
      ]);
      if (autoMode) vaultAutoMod = await import(modUrl('vault-auto.mjs'));
    } catch {
      throw new BridgeError('Не удалось загрузить модули хранилища из бандла приложения.');
    }
    const hubKey = authMod.generateHubKey();
    const hadMasterKey = autoMode ? this.masterKeyStore.has() : false;
    let masterKey = null;
    if (autoMode) {
      try {
        masterKey = this.masterKeyStore.ensureKey();
      } catch (err) {
        throw new BridgeError(`Не удалось подготовить мастер-ключ хранилища: ${err && err.message ? err.message : 'ошибка'}`);
      }
    }
    try {
      fs.mkdirSync(files.home, { recursive: true });
      if (autoMode) {
        const adapter = {
          get: () => masterKey,
          set: () => {
            throw new Error('Мастер-ключ уже задан в системном хранилище');
          },
        };
        vaultAutoMod.openAutoVault({ home: files.home, adapter, legacyPassword: null });
      } else {
        vaultMod.writeVaultFile(files.vaultFile, vaultMod.emptyVaultData(), password);
      }
      configMod.saveConfig(files.home, {
        version: APP_VERSION,
        createdAt: new Date().toISOString(),
        ...authMod.createHubKeyRecord(hubKey),
        modelDisplayMode: 'plain',
        providers: {},
      });
    } catch (err) {
      try { if (fs.existsSync(files.vaultFile)) fs.unlinkSync(files.vaultFile); } catch { /* ignore */ }
      try { if (fs.existsSync(files.configFile)) fs.unlinkSync(files.configFile); } catch { /* ignore */ }
      if (autoMode && !hadMasterKey) {
        try { this.masterKeyStore.clear(); } catch { /* ignore */ }
      }
      throw new BridgeError(`Не удалось создать хранилище: ${err && err.message ? err.message : 'ошибка записи'}`);
    }
    if (autoMode) {
      await this.server.startFromUI();
      this._syncDevicePassword();
      return {
        ok: true,
        hubKey,
        dataDir: files.home,
        passwordSaved: false,
        masterKeySaved: this.masterKeyStore.has(),
        status: this.statusSnapshot(),
      };
    }
    const passwordSaved = this.credentials.save(password);
    await this.server.submitPassword(password);
    this._syncDevicePassword();
    return {
      ok: true,
      hubKey,
      dataDir: files.home,
      passwordSaved,
      status: this.statusSnapshot(),
    };
  }

  statusSnapshot() {
    const settings = this.settingsStore.get();
    return {
      ok: true,
      isApp: true,
      mode: 'local',
      app: this.appInfo(),
      server: this.server.snapshot(),
      remote: {
        state: 'disconnected',
        target: profileTarget(settings.remoteProfile),
        remotePort: settings.remoteProfile.remotePort || DEFAULT_PORT,
        localPort: settings.remoteProfile.localPort || 0,
        activeLocalPort: 0,
        passwordSaved: false,
        savePasswordToKeychain: false,
        hasUnlockedPassword: false,
        ownsRemoteServer: false,
        canStopRemoteServer: false,
        remoteWasReused: false,
      },
    };
  }

  settingsSnapshot() {
    const settings = this.settingsStore.get();
    return {
      port: settings.port,
      lan: settings.lan,
      mode: 'local',
      theme: settings.theme,
      accent: settings.accent,
      keychainSaved: this.masterKeyStore ? this.masterKeyStore.has() : this.credentials.has(),
      masterKeySaved: Boolean(this.masterKeyStore && this.masterKeyStore.has()),
      vaultAuto: Boolean(this.masterKeyStore),
      remoteKeychainSaved: false,
      addresses: localAddresses(),
      dataDir: this.baseEnv.BYOKDOCK_HOME && String(this.baseEnv.BYOKDOCK_HOME).trim()
        ? String(this.baseEnv.BYOKDOCK_HOME)
        : os.homedir() + (process.platform === 'win32' ? '\\.config\\byokdock' : '/.config/byokdock'),
      version: APP_VERSION,
      bundleVersion: APP_BUILD,
      remote: {
        profile: settings.remoteProfile,
        target: profileTarget(settings.remoteProfile),
        savePasswordToKeychain: false,
      },
    };
  }

  async startOnLaunch() {
    await this.server.startOnLaunch();
    this._syncDevicePassword();
    return this.statusSnapshot();
  }

  async startFromUI() {
    await this.server.startFromUI();
    this._syncDevicePassword();
    return this.statusSnapshot();
  }

  async performApiRequest({ path, method, body, token }) {
    if (validateApiPath(path)) throw new BridgeError(validateApiPath(path));
    const normalized = normalizedMethod(method);
    const port = this.server.state === 'running'
      ? (this.server.activePort || this.settingsStore.get().port)
      : null;
    if (!port) {
      return { ok: true, status: 0, offline: true, error: 'Сервер остановлен. Запустите сервер, чтобы загрузить данные.' };
    }
    let bodyText = null;
    if (body !== undefined && body !== null) {
      if (typeof body !== 'object' || Array.isArray(body)) throw new BridgeError('Тело запроса должно быть JSON-объектом.');
      bodyText = JSON.stringify(body);
      if (Buffer.byteLength(bodyText, 'utf8') > MAX_BODY_BYTES) throw new BridgeError('Слишком большое тело запроса.');
    }
    const headers = { Accept: 'application/json' };
    if (typeof token === 'string' && token) headers.Authorization = `Bearer ${token}`;
    if (bodyText !== null) headers['Content-Type'] = 'application/json';
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${port}${path}`, {
        method: normalized,
        headers,
        body: bodyText === null ? undefined : bodyText,
        signal: AbortSignal.timeout(20_000),
        cache: 'no-store',
      });
      const text = await res.text();
      const reply = {
        ok: true,
        status: res.status,
        body: text.length <= 4_000_000 ? text : '',
      };
      const contentType = res.headers.get('content-type');
      if (contentType) reply.contentType = contentType;
      return reply;
    } catch (err) {
      return {
        ok: true,
        status: 0,
        offline: true,
        error: `Сервер не отвечает: ${err && err.message ? err.message : 'ошибка'}`,
      };
    }
  }

  integrationList() {
    const reason = 'На Windows автоконфигурация пока недоступна — используйте готовый сниппет копирования.';
    return {
      ok: true,
      integrationVersion: APP_VERSION,
      integrations: AUTO_INTEGRATION_IDS.map((id) => ({
        id,
        kind: 'auto',
        experimental: EXPERIMENTAL_INTEGRATION_IDS.includes(id),
        delegated: id === 'hermes',
        state: 'fallback',
        fallback: true,
        reason,
        managed: false,
        exists: false,
        hasBackup: false,
        latestBackup: null,
        files: [],
        version: APP_VERSION,
      })),
    };
  }

  async deviceCommand(command, payload) {
    const parsed = parseDevicePayload(payload);
    const reply = await this.device.send(command, parsed.params, deviceTimeout(command));
    if (reply.ok === false) return reply;
    const out = { ...reply };
    if (command === 'remote.open') {
      const url = typeof out.url === 'string' ? out.url : '';
      let parsedUrl = null;
      try { parsedUrl = new URL(url); } catch { /* ignore */ }
      if (!parsedUrl || parsedUrl.protocol !== 'http:' || parsedUrl.hostname !== '127.0.0.1'
        || !parsedUrl.port || Number(parsedUrl.port) < 1 || Number(parsedUrl.port) > 65535) {
        return { ok: false, error: 'Прокси удалённого устройства вернул недопустимый адрес.' };
      }
      if (this.openExternal) await this.openExternal(parsedUrl.toString());
      out.opened = true;
    }
    return out;
  }

  async handle(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, error: 'Некорректный запрос моста.' };
    }
    const command = payload.command;
    if (typeof command !== 'string' || !command) return { ok: false, error: 'Не указана команда моста.' };
    try {
      switch (command) {
        case 'status':
          return this.statusSnapshot();
        case 'zoom.set': {
          const action = payload.action;
          const current = Number(this.settingsStore.get().zoom) || 1;
          let next = null;
          if (action === 'in') next = current + 0.1;
          else if (action === 'out') next = current - 0.1;
          else if (action === 'reset') next = 1;
          if (next === null) return { ok: false, error: 'Неизвестное действие масштаба.' };
          next = Math.round(Math.min(1.6, Math.max(0.8, next)) * 10) / 10;
          this.settingsStore.patch({ zoom: next });
          return { ok: true, zoom: next, percent: Math.round(next * 100) };
        }
        case 'setup.status':
          return this.setupStatus();
        case 'setup.create':
          return await this.createVault({ password: payload.password, passwordConfirm: payload.passwordConfirm });
        case 'server.start':
          await this.server.startFromUI();
          this._syncDevicePassword();
          return this.statusSnapshot();
        case 'server.stop':
          await this.server.stop();
          return this.statusSnapshot();
        case 'server.restart':
          await this.server.restart();
          this._syncDevicePassword();
          return this.statusSnapshot();
        case 'settings.get':
          return { ok: true, settings: this.settingsSnapshot(), status: this.statusSnapshot() };
        case 'settings.set': {
          const patch = parseSettingsPatch(payload);
          if (Object.keys(patch).length === 0) return { ok: false, error: 'Нет настроек для изменения.' };
          const willRestart = this.server.willRestartOnSettingsChange();
          const appliedPortOrLan = patch.port !== undefined || patch.lan !== undefined;
          this.settingsStore.patch(patch);
          const restarting = appliedPortOrLan ? this.server.applySettingsChange() : false;
          return {
            ok: true,
            settings: this.settingsSnapshot(),
            status: this.statusSnapshot(),
            restarting: Boolean(willRestart && restarting),
          };
        }
        case 'mode.set':
          if (payload.mode !== 'local') {
            return { ok: false, error: 'Удалённый SSH-режим пока не поддерживается в Windows-версии.' };
          }
          return this.statusSnapshot();
        case 'password.submit': {
          const password = payload.password;
          if (typeof password !== 'string' || !password) return { ok: false, error: 'Пароль не может быть пустым.' };
          if (password.length > MAX_PASSWORD_LENGTH) return { ok: false, error: 'Слишком длинный пароль.' };
          if (/[\r\n\x00]/.test(password)) return { ok: false, error: 'Пароль не может содержать перевод строки.' };
          const kind = payload.kind === 'remote' ? 'remote' : 'local';
          if (kind === 'remote') return { ok: false, error: 'Удалённый SSH-режим пока не поддерживается в Windows-версии.' };
          await this.server.submitPassword(password);
          this._syncDevicePassword();
          return this.statusSnapshot();
        }
        case 'password.forget': {
          const kind = payload.kind === 'remote' ? 'remote' : 'local';
          if (kind === 'local') this.server.forgetPassword();
          return this.statusSnapshot();
        }
        case 'api.request': {
          const path = payload.path;
          if (typeof path !== 'string') return { ok: false, error: 'Не указан путь API.' };
          const pathError = validateApiPath(path);
          if (pathError) return { ok: false, error: pathError };
          const method = normalizedMethod(payload.method);
          let token = null;
          if (payload.token !== undefined && payload.token !== null) {
            if (typeof payload.token !== 'string') return { ok: false, error: 'Некорректный ключ хаба.' };
            token = payload.token;
          }
          return await this.performApiRequest({ path, method, body: payload.body, token });
        }
        case 'remote.check':
        case 'remote.connect':
        case 'remote.stop':
        case 'remote.restart':
          return { ok: false, error: 'Удалённый SSH-режим пока не поддерживается в Windows-версии.' };
        case 'remote.disconnect':
          return this.statusSnapshot();
        case 'integrations.list':
          return this.integrationList();
        case 'integrations.preview': {
          const req = parseIntegrationRequest(payload);
          const reason = 'На Windows автоконфигурация пока недоступна — используйте готовый сниппет копирования.';
          return {
            ok: true,
            id: req.id,
            supported: false,
            fallback: true,
            reason,
            changed: false,
            files: [],
            warnings: [reason],
          };
        }
        case 'integrations.apply': {
          const req = parseIntegrationRequest(payload);
          const reason = 'На Windows автоконфигурация пока недоступна — используйте готовый сниппет копирования.';
          return { ok: false, id: req.id, fallback: true, reason, error: reason };
        }
        case 'integrations.restore':
        case 'integrations.status': {
          if (typeof payload.id !== 'string' || !AUTO_INTEGRATION_IDS.includes(payload.id)) {
            return { ok: false, error: 'Неизвестная интеграция.' };
          }
          return { ok: false, id: payload.id, error: 'На Windows автоконфигурация пока недоступна.' };
        }
        case 'open.browser': {
          const port = this.server.state === 'running' ? (this.server.activePort || this.settingsStore.get().port) : null;
          if (!port) return { ok: false, error: 'Сервер не запущен — открывать в браузере нечего.' };
          const url = `http://127.0.0.1:${port}/`;
          if (this.openExternal) await this.openExternal(url);
          return { ok: true, url };
        }
        case 'log.get': {
          const kind = payload.kind === 'remote' ? 'remote' : 'local';
          return { ok: true, lines: kind === 'local' ? this.server.logsTail() : '' };
        }
        default:
          if (DEVICE_ALLOWED_COMMANDS.includes(command)) {
            const parsed = parseDevicePayload(payload);
            return await this.deviceCommand(parsed.command, payload);
          }
          return { ok: false, error: `Неизвестная команда моста: ${command.slice(0, 40)}` };
      }
    } catch (err) {
      if (err instanceof BridgeError) return { ok: false, error: err.message };
      return { ok: false, error: 'Ошибка моста.' };
    }
  }

  async shutdown() {
    try { await this.server.stop(); } catch { /* ignore */ }
    this.device.terminateNow();
  }
}
