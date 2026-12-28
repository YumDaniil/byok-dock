/**
 * JSON-строчный клиент к локальному Node-runtime устройств
 * (`byokdock device runtime --stdio`) — тот же канал, что у macOS-приложения.
 */
import { spawn as nodeSpawn } from 'node:child_process';

function cleanEnv(baseEnv) {
  const env = { ...baseEnv };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return env;
}

export class DeviceRuntime {
  constructor({
    nodeExe,
    appDir,
    scriptPath,
    baseEnv = process.env,
    spawnImpl = nodeSpawn,
    getVaultPassword = () => null,
  }) {
    this.nodeExe = nodeExe;
    this.appDir = appDir;
    this.scriptPath = scriptPath;
    this.baseEnv = baseEnv;
    this.spawnImpl = spawnImpl;
    this.getVaultPassword = getVaultPassword;
    this.child = null;
    this.nextId = 1;
    this.waiters = new Map();
    this.stdoutBuffer = '';
    this.lastError = null;
    this.onServerControl = null;
  }

  ensureStarted() {
    if (this.child && this.child.exitCode === null) return true;
    this.cleanup('Модуль устройств перезапущен.');
    let child;
    try {
      child = this.spawnImpl(this.nodeExe, [this.scriptPath, 'device', 'runtime', '--stdio'], {
        cwd: this.appDir,
        env: cleanEnv(this.baseEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.lastError = `Не удалось запустить модуль устройств: ${err && err.message ? err.message : 'ошибка'}`;
      return false;
    }
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => this._ingest(chunk));
    child.stderr?.on('data', () => { /* stderr runtime не содержит секретов и не показывается в UI */ });
    child.on('exit', () => {
      if (this.child === child) this.cleanup('Модуль устройств остановлен.');
    });
    this.lastError = null;
    const password = this.getVaultPassword();
    if (password) this.writeLine({ command: 'vault.setPassword', password });
    return true;
  }

  writeLine(object) {
    if (!this.child || this.child.exitCode !== null) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(object)}\n`);
      return true;
    } catch {
      this.lastError = 'Канал модуля устройств закрыт.';
      return false;
    }
  }

  setPassword(password) {
    if (typeof password === 'string' && password) {
      this.writeLine({ command: 'vault.setPassword', password });
    }
  }

  _ingest(text) {
    this.stdoutBuffer += text;
    let idx;
    while ((idx = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = this.stdoutBuffer.slice(0, idx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!message || typeof message !== 'object') continue;
      if (message.type === 'event') {
        this._handleEvent(message);
        continue;
      }
      const id = message.id;
      const waiter = this.waiters.get(id);
      if (!waiter) continue;
      this.waiters.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
    if (this.stdoutBuffer.length > 1_000_000) this.stdoutBuffer = this.stdoutBuffer.slice(-200_000);
  }

  async _handleEvent(event) {
    if (event.event !== 'server.control' || typeof this.onServerControl !== 'function') return;
    let reply;
    try {
      const result = await this.onServerControl(String(event.action || 'status'));
      reply = { type: 'server.result', requestId: event.requestId, ok: true, result };
    } catch (err) {
      reply = {
        type: 'server.result',
        requestId: event.requestId,
        ok: false,
        error: err && err.message ? err.message : 'Действие недоступно.',
        code: err && err.code ? err.code : 'SERVER_CONTROL_FAILED',
      };
    }
    this.writeLine(reply);
  }

  send(command, params = {}, timeoutMs = 25_000) {
    if (!this.ensureStarted()) {
      return Promise.resolve({
        ok: false,
        error: this.lastError || 'Модуль устройств недоступен.',
        code: 'DEVICE_RUNTIME_UNAVAILABLE',
      });
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = { ...params, id, command };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        resolve({ ok: false, error: 'Устройство не ответило вовремя.', code: 'DEVICE_TIMEOUT' });
      }, timeoutMs);
      this.waiters.set(id, { resolve, timer });
      if (!this.writeLine(payload)) {
        clearTimeout(timer);
        this.waiters.delete(id);
        resolve({ ok: false, error: this.lastError || 'Канал модуля устройств закрыт.', code: 'DEVICE_RUNTIME_EXITED' });
      }
    });
  }

  cleanup(error = null) {
    for (const [id, waiter] of this.waiters.entries()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: error || 'Модуль устройств остановлен.', code: 'DEVICE_RUNTIME_EXITED' });
      this.waiters.delete(id);
    }
    const child = this.child;
    this.child = null;
    this.stdoutBuffer = '';
    if (child && child.exitCode === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
  }

  terminateNow() {
    if (this.child && this.child.exitCode === null) {
      try { this.writeLine({ command: 'shutdown' }); } catch { /* ignore */ }
    }
    this.cleanup('Приложение завершается.');
  }
}
