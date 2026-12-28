/**
 * Управление встроенным Node-сервером BYOK Dock в Windows-оболочке.
 * Повторяет поведение macOS ServerController: пароль только через stdin,
 * проверка /health, состояния stopped/needsPassword/starting/running/stopping/error.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { validPort } from './settings-store.mjs';

const MAX_LOG_LINES = 400;
const MAX_STDERR_CHARS = 16_000;

function cleanEnv(baseEnv) {
  const env = { ...baseEnv };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return env;
}

export function serveArguments(port, lan) {
  const args = ['serve', '--password-stdin', '--port', String(port)];
  if (lan) args.push('--lan');
  return args;
}

export function looksLikeSetupError(text) {
  return text.includes('Хранилище не найдено') || text.includes('Конфигурация не найдена');
}

export function looksLikePasswordError(text) {
  return text.includes('Не удалось расшифровать хранилище')
    || text.includes('Парольная фраза не может быть пустой')
    || text.includes('VAULT_DECRYPT_FAILED')
    || text.includes('VAULT_BAD_PASSWORD');
}

export function looksLikePortBusy(text) {
  return text.includes('уже занят') || text.includes('EADDRINUSE');
}

function lastLine(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] || '';
}

export function summarizeError(detail) {
  let line = lastLine(detail);
  if (line.startsWith('Ошибка: ')) line = line.slice('Ошибка: '.length);
  if (!line) line = 'Сервер не запустился. Проверьте журнал.';
  return line.length > 500 ? `${line.slice(0, 500)}…` : line;
}

export class ServerController {
  constructor({
    nodeExe,
    appDir,
    scriptPath,
    settingsStore,
    credentials,
    baseEnv = process.env,
    spawnImpl = nodeSpawn,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }) {
    this.nodeExe = nodeExe;
    this.appDir = appDir;
    this.scriptPath = scriptPath;
    this.settingsStore = settingsStore;
    this.credentials = credentials;
    this.baseEnv = baseEnv;
    this.spawnImpl = spawnImpl;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.sleep = sleep;

    this.state = 'stopped';
    this.message = null;
    this.logLines = [];
    this.activePort = null;
    this.activeLan = false;
    this.unlockedPassword = null;
    this.child = null;
    this.launchId = 0;
    this.stdoutBuffer = '';
    this.stderrBuffer = '';
    this.recentStderr = '';
  }

  get passwordSaved() {
    return this.credentials.has();
  }

  get hasUnlockedPassword() {
    return Boolean(this.unlockedPassword);
  }

  deviceSyncPassword() {
    if (this.unlockedPassword) return this.unlockedPassword;
    if (this.passwordSaved) return this.credentials.read();
    return null;
  }

  appendLog(line) {
    this.logLines.push(line);
    if (this.logLines.length > MAX_LOG_LINES) this.logLines = this.logLines.slice(-MAX_LOG_LINES);
  }

  logsTail() {
    return this.logLines.slice(-200).join('\n').slice(-60_000);
  }

  setState(state, message = null) {
    this.state = state;
    this.message = message;
  }

  missingResources() {
    const checks = [this.nodeExe, this.scriptPath, path.join(this.appDir, 'src', 'server.mjs'), path.join(this.appDir, 'public', 'index.html')];
    const missing = [];
    for (const p of checks) {
      if (p && path.isAbsolute(p) && !fs.existsSync(p)) missing.push(p);
    }
    return missing;
  }

  willRestartOnSettingsChange() {
    const settings = this.settingsStore.get();
    if (settings.mode !== 'local') return false;
    const canRestart = Boolean(this.unlockedPassword) || this.passwordSaved;
    if (!canRestart) return false;
    if (this.state === 'running' || this.state === 'starting') return true;
    if (this.state === 'error') return Boolean(this.unlockedPassword);
    return false;
  }

  async startOnLaunch() {
    const settings = this.settingsStore.get();
    if (settings.mode !== 'local') return;
    if (this.state !== 'stopped') return;
    if (this.passwordSaved) {
      const saved = this.credentials.read();
      if (saved) {
        this.appendLog('Пароль хранилища найден в системном хранилище — авто-разблокировка.');
        await this.start(saved, { save: false, fromSaved: true });
        return;
      }
    }
    this.appendLog('Пароль хранилища не сохранён — нужен ввод.');
    this.setState('needsPassword');
  }

  async startFromUI() {
    const settings = this.settingsStore.get();
    if (settings.mode !== 'local') return;
    if (this.state !== 'stopped' && this.state !== 'error') return;
    if (this.unlockedPassword) {
      await this.start(this.unlockedPassword, { save: false, fromSaved: false });
    } else if (this.passwordSaved) {
      const saved = this.credentials.read();
      if (saved) await this.start(saved, { save: false, fromSaved: true });
      else this.setState('needsPassword');
    } else {
      this.setState('needsPassword');
    }
  }

  async submitPassword(password) {
    if (typeof password !== 'string' || !password) return;
    if (this.state === 'running' || this.state === 'starting') return;
    await this.start(password, { save: true, fromSaved: false });
  }

  forgetPassword() {
    const ok = this.credentials.clear();
    this.unlockedPassword = null;
    if (ok) this.appendLog('Пароль удалён из системного хранилища и из памяти приложения.');
    else this.appendLog('Не удалось удалить пароль из системного хранилища; пароль удалён только из памяти.');
  }

  async isHealthy(port) {
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${port}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(1500),
      });
      if (!res || res.status !== 200) return false;
      const body = await res.json().catch(() => null);
      if (body && typeof body.ok === 'boolean') return body.ok;
      return true;
    } catch {
      return false;
    }
  }

  cleanupProcess() {
    if (this.child) {
      try {
        if (!this.child.killed) this.child.kill();
      } catch {
        // ignore
      }
    }
    this.child = null;
    this.stdoutBuffer = '';
    this.stderrBuffer = '';
  }

  async start(password, { save = false, fromSaved = false } = {}) {
    const settings = this.settingsStore.get();
    if (settings.mode !== 'local') return;
    if (this.state === 'running' || this.state === 'starting') return;

    const missing = this.missingResources();
    if (missing.length) {
      this.setState('error', `В бандле не найдены файлы сервера: ${missing.join(', ')}. Пересоберите приложение.`);
      return;
    }
    const port = settings.port;
    if (!validPort(port)) {
      this.setState('error', `Некорректный порт: ${port}. Допустимо от 1 до 65535.`);
      return;
    }
    const lan = settings.lan;
    const launchId = ++this.launchId;
    this.cleanupProcess();
    this.setState('starting');
    this.activePort = null;
    this.activeLan = false;
    this.recentStderr = '';
    this.appendLog(`Запуск сервера: http://127.0.0.1:${port}/${lan ? ' (LAN включён, 0.0.0.0)' : ''}`);

    let child;
    try {
      child = this.spawnImpl(this.nodeExe, [this.scriptPath, ...serveArguments(port, lan)], {
        cwd: this.appDir,
        env: cleanEnv(this.baseEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.setState('error', `Не удалось запустить встроенный Node: ${err && err.message ? err.message : 'ошибка'}`);
      return;
    }
    this.child = child;

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (launchId !== this.launchId) return;
      this.stdoutBuffer += chunk;
      let idx;
      while ((idx = this.stdoutBuffer.indexOf('\n')) !== -1) {
        const line = this.stdoutBuffer.slice(0, idx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        if (line) this.appendLog(`[node] ${line}`);
      }
      if (this.stdoutBuffer.length > 32_000) this.stdoutBuffer = this.stdoutBuffer.slice(-16_000);
    });
    child.stderr?.on('data', (chunk) => {
      if (launchId !== this.launchId) return;
      this.stderrBuffer += chunk;
      let idx;
      while ((idx = this.stderrBuffer.indexOf('\n')) !== -1) {
        const line = this.stderrBuffer.slice(0, idx).trim();
        this.stderrBuffer = this.stderrBuffer.slice(idx + 1);
        if (line) {
          this.appendLog(`⚠ ${line}`);
          this.recentStderr = `${this.recentStderr}${line}\n`.slice(-MAX_STDERR_CHARS);
        }
      }
      if (this.stderrBuffer.length > 32_000) this.stderrBuffer = this.stderrBuffer.slice(-16_000);
    });
    child.on('error', (err) => {
      if (launchId !== this.launchId) return;
      this.appendLog(`⚠ Ошибка процесса Node: ${err && err.message ? err.message : 'ошибка'}`);
      this.recentStderr += `${err && err.message ? err.message : 'process error'}\n`;
    });
    child.on('exit', (code) => {
      if (launchId !== this.launchId) return;
      try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* ignore */ }
      if (this.state === 'starting') {
        this.appendLog(`Процесс сервера завершился с кодом ${code}.`);
      } else if (this.state === 'running') {
        this.appendLog(`Процесс сервера завершился с кодом ${code}.`);
        this.setState('stopped');
        this.unlockedPassword = null;
        this.activePort = null;
        this.activeLan = false;
      }
    });

    // Пароль уходит только в stdin; после перевода строки pipe закрывается.
    try {
      if (password) child.stdin.write(`${password}\n`);
      child.stdin.end();
    } catch {
      if (launchId === this.launchId) {
        try { child.kill(); } catch { /* ignore */ }
        this.cleanupProcess();
        this.setState('error', 'Не удалось передать пароль серверу через stdin.');
      }
      return;
    }

    let ready = false;
    for (let i = 0; i < 75; i += 1) {
      if (launchId !== this.launchId) return;
      if (child.exitCode !== null || child.signalCode !== null) break;
      if (await this.isHealthy(port)) {
        ready = true;
        break;
      }
      await this.sleep(200);
    }
    if (launchId !== this.launchId) return;

    if (ready && child.exitCode === null) {
      this.unlockedPassword = password;
      this.activePort = port;
      this.activeLan = lan;
      if (save) {
        const saved = this.credentials.save(password);
        this.appendLog(saved
          ? 'Пароль хранилища сохранён в системном хранилище.'
          : 'Предупреждение: не удалось сохранить пароль в системном хранилище. Сервер работает; при следующем запуске пароль будет запрошен снова.');
      }
      this.setState('running');
      this.appendLog(`Сервер готов: http://127.0.0.1:${port}/`);
      return;
    }

    // Ошибка запуска: дожидаемся выхода процесса и читаем stderr.
    if (child.exitCode === null) {
      try { child.kill(); } catch { /* ignore */ }
      for (let i = 0; i < 20 && child.exitCode === null; i += 1) await this.sleep(100);
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    await this.sleep(150);
    const detail = `${this.recentStderr}${this.stderrBuffer}`;
    this.cleanupProcess();
    this.activePort = null;
    this.activeLan = false;
    if (launchId !== this.launchId) return;

    if (looksLikeSetupError(detail)) {
      this.setState('error', 'Хранилище ещё не создано. Один раз выполните в терминале в папке проекта: byokdock init, затем нажмите «Запустить».');
      return;
    }
    if (looksLikePasswordError(detail)) {
      this.unlockedPassword = null;
      if (fromSaved) {
        this.credentials.clear();
        this.appendLog('Сохранённый пароль не подошёл — запись удалена из системного хранилища.');
        this.setState('needsPassword', 'Сохранённый пароль не подошёл. Введите пароль хранилища снова.');
      } else {
        this.setState('needsPassword', 'Неверный пароль хранилища. Попробуйте снова.');
      }
      return;
    }
    if (looksLikePortBusy(detail)) {
      this.unlockedPassword = password;
      this.setState('error', `Порт ${port} уже занят. Закройте программу, которая его использует, или измените порт в настройках.`);
      return;
    }
    this.setState('error', summarizeError(detail));
  }

  async stop() {
    this.launchId += 1;
    if (this.state === 'stopped') {
      this.cleanupProcess();
      return;
    }
    if (this.state === 'needsPassword') {
      this.setState('stopped');
      return;
    }
    const child = this.child;
    if (!child) {
      this.cleanupProcess();
      this.activePort = null;
      this.activeLan = false;
      this.setState('stopped');
      return;
    }
    this.setState('stopping');
    try {
      if (child.exitCode === null) child.kill();
    } catch { /* ignore */ }
    for (let i = 0; i < 50 && child.exitCode === null; i += 1) await this.sleep(100);
    if (child.exitCode === null) {
      this.appendLog('Сервер не завершился за 5 секунд — принудительное завершение.');
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await this.sleep(100);
    }
    this.cleanupProcess();
    this.activePort = null;
    this.activeLan = false;
    this.setState('stopped');
    this.appendLog('Сервер остановлен.');
  }

  async restart() {
    if (['starting', 'stopping', 'needsPassword'].includes(this.state)) return;
    const password = this.unlockedPassword || (this.passwordSaved ? this.credentials.read() : null);
    if (!password) {
      this.setState('needsPassword');
      return;
    }
    await this.stop();
    await this.start(password, { save: false, fromSaved: this.passwordSaved });
  }

  applySettingsChange() {
    if (this.willRestartOnSettingsChange()) {
      this.restart().catch(() => {});
      return true;
    }
    return false;
  }

  snapshot() {
    const settings = this.settingsStore.get();
    const server = {
      state: this.state,
      port: settings.port,
      lan: settings.lan,
      activeLan: this.activeLan,
      keychainSaved: this.passwordSaved,
      hasUnlockedPassword: this.hasUnlockedPassword,
      restartOnSettingsChange: this.willRestartOnSettingsChange(),
    };
    if (this.message) server.message = this.message;
    if (this.activePort) server.activePort = this.activePort;
    return server;
  }
}
