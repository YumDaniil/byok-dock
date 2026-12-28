import readline from 'node:readline';
import { getHome, VERSION } from './config.mjs';
import { DeviceController } from './device-controller.mjs';
import { ChannelError } from './device-channel.mjs';

/**
 * Stdio-runtime агента устройства для macOS-приложения (v0.8.0).
 *
 * Приложение запускает `byokdock device runtime --stdio` дочерним процессом
 * и общается с ним JSON-строками по stdin/stdout (локальный pipe, не сеть).
 * Браузер и LAN к этому каналу доступа не имеют. Агент держит листенер LAN
 * только при включённом «Разрешить управление», а локальным сервером управляет
 * через события server.control → приложение.
 */

class StdioServerController {
  constructor(emitEvent) {
    this.emitEvent = emitEvent;
    this.pending = new Map();
    this.seq = 1;
    this.cache = { state: 'stopped', port: 8787, running: false };
  }

  getPort() {
    return Number.isInteger(this.cache.port) && this.cache.port > 0 ? this.cache.port : 8787;
  }

  _request(action, timeoutMs) {
    return new Promise((resolve, reject) => {
      const requestId = `srv_${this.seq}`;
      this.seq += 1;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new ChannelError('Приложение не ответило на запрос сервера', 'SERVER_CONTROL_TIMEOUT'));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this.emitEvent({ event: 'server.control', requestId, action });
    });
  }

  async status() {
    try {
      return await this._request('status', 5000);
    } catch {
      return { ...this.cache };
    }
  }

  async start() {
    const result = await this._request('start', 45_000);
    if (result && typeof result === 'object') this.cache = { ...this.cache, ...result };
    return result;
  }

  async stop() {
    const result = await this._request('stop', 45_000);
    if (result && typeof result === 'object') this.cache = { ...this.cache, ...result };
    return result;
  }

  async restart() {
    const result = await this._request('restart', 60_000);
    if (result && typeof result === 'object') this.cache = { ...this.cache, ...result };
    return result;
  }

  handleResult(message) {
    const entry = this.pending.get(message.requestId);
    if (!entry) return;
    this.pending.delete(message.requestId);
    clearTimeout(entry.timer);
    if (message.ok === false) {
      entry.reject(new ChannelError(String(message.error || 'Не удалось выполнить действие с сервером'), String(message.code || 'SERVER_CONTROL_FAILED')));
      return;
    }
    const result = message.result && typeof message.result === 'object' ? message.result : {};
    this.cache = { ...this.cache, ...pickServerFields(result) };
    entry.resolve(result);
  }

  handleState(message) {
    this.cache = { ...this.cache, ...pickServerFields(message) };
  }
}

function pickServerFields(value) {
  const out = {};
  for (const key of ['state', 'port', 'running', 'message', 'pid', 'activePort']) {
    if (value && value[key] !== undefined) out[key] = value[key];
  }
  if (typeof out.port === 'string' && /^\d+$/.test(out.port)) out.port = Number(out.port);
  return out;
}

export function startDeviceRuntime({ input = process.stdin, output = process.stdout, error = process.stderr, home = getHome() } = {}) {
  const writeLine = (obj) => {
    try {
      output.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // stdout закрыт — приложение завершилось
    }
  };
  const logger = (line) => {
    try {
      error.write(`${String(line).slice(0, 600)}\n`);
    } catch {
      // ignore
    }
  };
  const emitEvent = (event) => writeLine({ type: 'event', ...event });
  const serverController = new StdioServerController(emitEvent);

  const controller = new DeviceController({
    version: VERSION,
    home,
    serverController,
    agentOptions: {},
    logger,
  });

  controller.on('pairingPending', (pending) => {
    emitEvent(pending ? { event: 'pairing.pending', pending } : { event: 'pairing.cleared' });
  });
  controller.on('paired', (info) => emitEvent({ event: 'pairing.paired', ...info }));
  controller.on('teamCleared', () => emitEvent({ event: 'team.cleared' }));
  for (const [event, kind] of [['keysChanged', 'keys'], ['votesChanged', 'votes'], ['syncChanged', 'sync'], ['vaultChanged', 'vault']]) {
    controller.on(event, () => emitEvent({ event: 'device.updated', kind }));
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      rl.close();
    } catch {
      // ignore
    }
    try {
      await controller.close();
    } catch {
      // ignore
    }
    setTimeout(() => process.exit(0), 50).unref();
  };

  rl.on('line', (line) => {
    const text = String(line || '').trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      writeLine({ ok: false, error: 'Некорректный JSON в запросе runtime', code: 'BAD_JSON' });
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      writeLine({ ok: false, error: 'Запрос runtime должен быть объектом', code: 'BAD_JSON' });
      return;
    }
    if (message.type === 'server.result') {
      serverController.handleResult(message);
      return;
    }
    if (message.type === 'server.state') {
      serverController.handleState(message);
      return;
    }
    const id = message.id !== undefined ? message.id : null;
    const { id: _ignoredId, command, ...payload } = message;
    if (typeof command !== 'string' || !command) {
      writeLine({ id, ok: false, error: 'Не указана команда', code: 'BAD_COMMAND' });
      return;
    }
    if (command === 'shutdown') {
      writeLine({ id, ok: true });
      shutdown();
      return;
    }
    Promise.resolve()
      .then(() => controller.handleCommand(command, payload))
      .then((result) => {
        writeLine({ id, ok: true, ...(result && typeof result === 'object' ? result : {}) });
      })
      .catch((err) => {
        writeLine({
          id,
          ok: false,
          error: String(err && err.message ? err.message : 'Ошибка команды устройства'),
          code: String(err && err.code ? err.code : 'DEVICE_ERROR'),
        });
      });
  });
  rl.on('close', () => {
    shutdown();
  });
  process.once('SIGTERM', () => shutdown());
  process.once('SIGINT', () => shutdown());
  return { controller, serverController, shutdown, emitEvent };
}

// Прямой запуск: node src/device-runtime.mjs
if (process.argv[1] && process.argv[1].endsWith('device-runtime.mjs')) {
  startDeviceRuntime();
}
