import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  protocol,
  nativeTheme,
  shell,
  safeStorage,
  nativeImage,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeBridge } from './bridge.mjs';
import { SafeStorageCredentials, MemoryCredentials, SafeStorageMasterKeyStore } from './credentials.mjs';
import { APP_BUILD, APP_VERSION, SettingsStore, defaultSettings, dataDirectory } from './settings-store.mjs';
import { findIconPath } from './app-icon.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const windowsDir = path.resolve(__dirname, '..');
const isSmoke = process.argv.includes('--smoke-test');

function smokeReport(line) {
  try {
    console.log(line);
  } catch { /* ignore */ }
  if (process.env.BYOKDOCK_SMOKE_RESULT) {
    try { fs.writeFileSync(process.env.BYOKDOCK_SMOKE_RESULT, `${line}\n`); } catch { /* ignore */ }
  }
}

app.setAppUserModelId('ru.byokdock.app');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock && !isSmoke) {
  app.quit();
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'byokdock',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

let bridge = null;
let mainWindow = null;
let tray = null;
let isQuitting = false;
let lastTrayState = '';
let trayAvailable = false;

function resolvePaths() {
  const packaged = app.isPackaged;
  const appDir = packaged ? path.join(process.resourcesPath, 'app') : path.resolve(windowsDir, '..');
  const nodeExe = process.env.BYOKDOCK_NODE_EXE
    || (packaged
      ? path.join(process.resourcesPath, 'node', process.platform === 'win32' ? 'node.exe' : 'node')
      : 'node');
  return {
    packaged,
    appDir,
    nodeExe,
    scriptPath: path.join(appDir, 'bin', 'byokdock.mjs'),
    publicDir: path.join(appDir, 'public'),
  };
}

function contentSecurityPolicy() {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function registerAppProtocol(publicDir, setupDir) {
  const files = new Map([
    ['/', { dir: publicDir, file: 'index.html', type: 'text/html; charset=utf-8' }],
    ['/index.html', { dir: publicDir, file: 'index.html', type: 'text/html; charset=utf-8' }],
    ['/ui.css', { dir: publicDir, file: 'ui.css', type: 'text/css; charset=utf-8' }],
    ['/ui.js', { dir: publicDir, file: 'ui.js', type: 'text/javascript; charset=utf-8' }],
    ['/setup.html', { dir: setupDir, file: 'setup.html', type: 'text/html; charset=utf-8' }],
    ['/setup.css', { dir: setupDir, file: 'setup.css', type: 'text/css; charset=utf-8' }],
    ['/setup.js', { dir: setupDir, file: 'setup.js', type: 'text/javascript; charset=utf-8' }],
  ]);
  protocol.handle('byokdock', async (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    if (url.host !== 'app') return new Response('Not found', { status: 404 });
    const entry = files.get(url.pathname);
    if (!entry) return new Response('Not found', { status: 404 });
    try {
      const body = fs.readFileSync(path.join(entry.dir, entry.file));
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': entry.type,
          'Cache-Control': 'no-store',
          'Content-Security-Policy': contentSecurityPolicy(),
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

function createBridge(userDataDir, smokePassword = null) {
  const { appDir, nodeExe, scriptPath, publicDir } = resolvePaths();
  const settingsFile = path.join(userDataDir, 'settings.json');
  const initial = isSmoke
    ? { ...defaultSettings(), port: Number(process.env.BYOKDOCK_SMOKE_PORT || 18787), lan: false, mode: 'local' }
    : null;
  const settingsStore = new SettingsStore(settingsFile, initial);
  const credentials = isSmoke
    ? new MemoryCredentials(smokePassword)
    : new SafeStorageCredentials({ safeStorage, filePath: path.join(userDataDir, 'vault-password.bin') });
  let masterKeyStore = null;
  if (!isSmoke) {
    masterKeyStore = new SafeStorageMasterKeyStore({
      safeStorage,
      filePath: path.join(userDataDir, 'vault-master-key.bin'),
    });
    try {
      // Мастер-ключ v2 (32 байта base64url) генерируется здесь, в main-процессе,
      // и хранится только зашифрованным через safeStorage (DPAPI). Для уже
      // существующего vault v2 без ключа новый ключ не создаём: иначе ошибка
      // «ключ не найден» превратилась бы в несовпадение ключа.
      let vaultVersion = null;
      try {
        const vaultFile = path.join(dataDirectory(process.env), 'vault.enc');
        if (fs.existsSync(vaultFile)) {
          const parsed = JSON.parse(fs.readFileSync(vaultFile, 'utf8'));
          if (parsed && typeof parsed === 'object') vaultVersion = parsed.version;
        }
      } catch { /* повреждённый файл разберёт Node-сервер */ }
      if (vaultVersion !== 2) masterKeyStore.ensureKey();
    } catch (err) {
      console.warn(`Мастер-ключ хранилища недоступен: ${err && err.message ? err.message : err}`);
    }
  }
  return new NativeBridge({
    nodeExe,
    appDir,
    scriptPath,
    publicDir,
    settingsStore,
    credentials,
    masterKeyStore,
    openExternal: (url) => shell.openExternal(url),
  });
}

async function runSmokeTest() {
  const userDataDir = process.env.BYOKDOCK_SMOKE_USERDATA || app.getPath('userData');
  const password = process.env.BYOKDOCK_SMOKE_PASSWORD || '';
  const port = Number(process.env.BYOKDOCK_SMOKE_PORT || 18787);
  const bridgeLocal = createBridge(userDataDir, password);
  try {
    if (!password) throw new Error('BYOKDOCK_SMOKE_PASSWORD не задан');
    await bridgeLocal.server.submitPassword(password);
    if (bridgeLocal.server.state !== 'running') {
      throw new Error(`Сервер не запустился: ${bridgeLocal.server.state} ${bridgeLocal.server.message || ''}`);
    }
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) });
    const health = await healthRes.json();
    if (!health || health.ok !== true || health.version !== APP_VERSION) {
      throw new Error(`Неожиданный /health: ${JSON.stringify(health)}`);
    }
    const status = await bridgeLocal.handle({ command: 'status' });
    if (!status.ok || status.app.version !== APP_VERSION || status.server.state !== 'running') {
      throw new Error(`Неожиданный статус моста: ${JSON.stringify(status)}`);
    }
    const deviceRes = await bridgeLocal.device.send('device.status', {}, 25_000);
    if (!deviceRes || deviceRes.ok !== true || !deviceRes.device || !deviceRes.device.deviceId) {
      throw new Error(`Модуль устройств не ответил: ${JSON.stringify(deviceRes)}`);
    }
    const settings = await bridgeLocal.handle({ command: 'settings.get' });
    if (!settings.ok || settings.settings.version !== APP_VERSION) {
      throw new Error('settings.get не вернул версию');
    }
    const setupStatus = await bridgeLocal.handle({ command: 'setup.status' });
    if (!setupStatus.ok || setupStatus.needsSetup !== false || !setupStatus.dataDir) {
      throw new Error(`setup.status неожиданный: ${JSON.stringify(setupStatus)}`);
    }
    if (!fs.existsSync(path.join(__dirname, 'setup', 'setup.html'))) {
      throw new Error('В бандле нет экрана первого запуска setup.html');
    }
    const origin = status.app;
    smokeReport(`SMOKE_OK ${JSON.stringify({
      version: health.version,
      build: origin.build,
      server: status.server.state,
      device: deviceRes.device.deviceId,
      resources: fs.existsSync(path.join(resolvePaths().publicDir, 'index.html')),
      setup: fs.existsSync(path.join(__dirname, 'setup', 'setup.html')),
    })}`);
    await bridgeLocal.shutdown();
    app.exit(0);
  } catch (err) {
    smokeReport(`SMOKE_FAIL ${err && err.message ? err.message : String(err)}`);
    try { await bridgeLocal.shutdown(); } catch { /* ignore */ }
    app.exit(1);
  }
}

function appIconPath() {
  return findIconPath({
    resourcesPath: process.resourcesPath || '',
    appPath: app.getAppPath(),
    windowsDir,
  }) || path.join(windowsDir, 'assets', 'icon.png');
}

function trayIcon() {
  try {
    const img = nativeImage.createFromPath(appIconPath());
    if (!img.isEmpty()) return img.resize({ width: 32, height: 32 });
  } catch {
    // ignore
  }
  return nativeImage.createEmpty();
}

function updateTray(force = false) {
  if (!tray || !bridge) return;
  const snap = bridge.statusSnapshot();
  const key = `${snap.server.state}:${snap.server.port}:${snap.server.activePort || ''}`;
  if (!force && key === lastTrayState) return;
  lastTrayState = key;
  const stateLabel = snap.server.state === 'running'
    ? `Сервер работает · порт ${snap.server.activePort || snap.server.port}`
    : snap.server.state === 'needsPassword'
      ? 'Нужен пароль хранилища'
      : snap.server.state === 'error'
        ? 'Ошибка запуска сервера'
        : `Сервер остановлен · порт ${snap.server.port}`;
  const menu = Menu.buildFromTemplate([
    { label: 'Открыть BYOK Dock', click: () => showWindow() },
    { label: stateLabel, enabled: false },
    { type: 'separator' },
    {
      label: 'Запустить сервер',
      enabled: snap.server.state === 'stopped' || snap.server.state === 'error',
      click: () => bridge.handle({ command: 'server.start' }).then(() => updateTray(true)),
    },
    {
      label: 'Остановить сервер',
      enabled: snap.server.state === 'running' || snap.server.state === 'starting',
      click: () => bridge.handle({ command: 'server.stop' }).then(() => updateTray(true)),
    },
    {
      label: 'Перезапустить сервер',
      enabled: snap.server.state === 'running',
      click: () => bridge.handle({ command: 'server.restart' }).then(() => updateTray(true)),
    },
    { type: 'separator' },
    { label: 'Выйти полностью', click: () => quitApp() },
  ]);
  tray.setToolTip(`BYOK Dock ${APP_VERSION} — ${stateLabel}`);
  tray.setContextMenu(menu);
}

function createTray() {
  try {
    tray = new Tray(trayIcon());
    tray.on('double-click', () => showWindow());
    trayAvailable = true;
    updateTray(true);
    setInterval(() => updateTray(false), 1500).unref();
  } catch (err) {
    trayAvailable = false;
    tray = null;
    console.warn(`Трей недоступен: ${err && err.message ? err.message : err}`);
  }
}

function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow(publicDir, startUrl) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: 'BYOK Dock',
    backgroundColor: '#0f1115',
    icon: appIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', (event) => {
    if (!isQuitting && (process.platform !== 'linux' || trayAvailable)) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://127.0.0.1:') || url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!String(url).startsWith('byokdock://app/')) event.preventDefault();
  });
  mainWindow.loadURL(startUrl || 'byokdock://app/index.html');
  try {
    const zoom = bridge && bridge.settingsStore ? Number(bridge.settingsStore.get().zoom) || 1 : 1;
    mainWindow.webContents.setZoomFactor(zoom);
  } catch { /* ignore */ }
  return mainWindow;
}

async function quitApp() {
  if (isQuitting) return;
  isQuitting = true;
  try { await bridge.shutdown(); } catch { /* ignore */ }
  app.quit();
}

app.on('second-instance', () => {
  showWindow();
});

app.whenReady().then(async () => {
  if (isSmoke) {
    await runSmokeTest();
    return;
  }
  const { publicDir } = resolvePaths();
  Menu.setApplicationMenu(null);
  registerAppProtocol(publicDir, path.join(__dirname, 'setup'));
  const userDataDir = process.env.BYOKDOCK_USER_DATA || app.getPath('userData');
  bridge = createBridge(userDataDir);
  ipcMain.handle('byok-bridge', async (event, payload) => {
    const frameUrl = event && event.senderFrame ? String(event.senderFrame.url || '') : '';
    if (!frameUrl.startsWith('byokdock://app/')) {
      return { ok: false, error: 'Мост доступен только локальному UI приложения.' };
    }
    const reply = await bridge.handle(payload);
    if (reply && payload && payload.command === 'zoom.set' && reply.ok && mainWindow) {
      try { mainWindow.webContents.setZoomFactor(reply.zoom); } catch { /* ignore */ }
    }
    if (reply && (reply.server || payload === undefined || ['server.start', 'server.stop', 'server.restart', 'password.submit', 'password.forget', 'settings.set', 'mode.set', 'setup.create'].includes(payload && payload.command))) {
      updateTray(true);
    }
    return reply;
  });
  const needsSetup = bridge.needsSetup();
  createWindow(publicDir, needsSetup ? 'byokdock://app/setup.html' : 'byokdock://app/index.html');
  createTray();
  nativeTheme.themeSource = bridge.settingsStore.get().theme === 'system' ? 'system' : bridge.settingsStore.get().theme;
  if (!needsSetup) {
    bridge.startOnLaunch().then(() => updateTray(true)).catch(() => {});
  }
});

app.on('window-all-closed', () => {
  // Окно скрывается в трей; если трея нет (например, в Linux без индикатора),
  // закрытие окна завершает приложение, чтобы не оставить его без доступа.
  if (process.platform !== 'darwin' && !trayAvailable) app.quit();
});

app.on('before-quit', (event) => {
  if (!isQuitting) {
    event.preventDefault();
    quitApp();
  }
});
