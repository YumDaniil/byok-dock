import fs from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, getHome } from './config.mjs';
import { TeamStore, ROLE_LABELS, PERMISSIONS } from './team.mjs';
import { browseDevices, DISCOVERY_PORT } from './lan-discovery.mjs';
import { DeviceAgent } from './device-agent.mjs';
import { DeviceController } from './device-controller.mjs';
import { pairWithDevice } from './device-pairing.mjs';
import { shortFingerprint } from './device-identity.mjs';

const DEVICE_USAGE = `byokdock device — удалённые устройства и команды BYOK Dock (LAN)

Использование:
  byokdock device status [--json]         это устройство: id, имя, роль, права, команда
  byokdock device name <имя>              переименовать устройство
  byokdock device team [--json]           состав команды и права
  byokdock device discover [--timeout 2000] [--discovery-port 8789] [--json]
                                          найти устройства BYOK Dock в локальной сети
  byokdock device pair <host> <port> <код> [--role remote|main|member] [--json]
                                          спарить это устройство (владелец) с удалённым агентом
  byokdock device remote status|start|stop|restart [--json]
                                          управлять сервером на удалённом устройстве
  byokdock device agent [--allow] [--lan-port 8788] [--port 8787]
                        [--discovery-port 8789] [--password-stdin]
                                          headless-агент устройства (Linux/macOS CLI):
                                          --allow включает приём LAN-соединений и код спаривания;
                                          пароль vault читается из stdin/скрыто и остаётся в памяти
  byokdock device runtime --stdio         внутренний режим для macOS-приложения (stdio JSON)
  byokdock device help

Только локальная сеть. Порт serve (8787) в LAN не открывается: агент слушает
отдельный порт (по умолчанию 8788) с TLS 1.3 и только для спаренных устройств.
`;

function parseFlags(args, valueFlags = [], boolFlags = []) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      let name = arg.slice(2);
      let value;
      const eq = name.indexOf('=');
      if (eq !== -1) {
        value = name.slice(eq + 1);
        name = name.slice(0, eq);
      }
      if (boolFlags.includes(name)) {
        if (value !== undefined) throw new Error(`Флаг --${name} не принимает значение`);
        flags[name] = true;
        continue;
      }
      if (!valueFlags.includes(name)) throw new Error(`Неизвестный параметр --${name}`);
      if (value === undefined) {
        if (i + 1 >= args.length) throw new Error(`Не указано значение для --${name}`);
        i += 1;
        value = args[i];
      }
      flags[name] = value;
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Неизвестный параметр ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function parsePort(value, label, min = 1, max = 65535) {
  if (!/^\d+$/.test(String(value))) throw new Error(`${label}: нужно целое число от ${min} до ${max}`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < min || port > max) throw new Error(`${label}: нужно целое число от ${min} до ${max}`);
  return port;
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function roleLabel(role) {
  return ROLE_LABELS[role] || '—';
}

function printPublicTeam(publicTeam) {
  const d = publicTeam.device;
  process.stdout.write(`Устройство: ${d.name} (${d.deviceId})\n`);
  process.stdout.write(`  платформа: ${d.platform} · отпечаток: ${d.fingerprintShort || shortFingerprint(d.fingerprint)}\n`);
  if (!publicTeam.team) {
    process.stdout.write('Команда не создана. Создайте её в приложении или спарьте устройство.\n');
    return;
  }
  const t = publicTeam.team;
  process.stdout.write(`Команда: ${t.name} · ${t.label} · id ${t.id}\n`);
  process.stdout.write(`  роль этого устройства: ${roleLabel(d.role)} · права: ${d.permissions.length ? d.permissions.join(', ') : 'нет'}\n`);
  process.stdout.write('  участники:\n');
  for (const m of t.members) {
    const flags = [];
    if (m.isLocal) flags.push('это устройство');
    if (m.revoked) flags.push('отозвано');
    process.stdout.write(
      `  - ${m.name} [${roleLabel(m.role)}] ${m.deviceId}${flags.length ? ` (${flags.join(', ')})` : ''}` +
      ` · права: ${m.permissions.length ? m.permissions.join(', ') : 'нет'}\n`,
    );
  }
  const remote = t.remoteDeviceId ? t.members.find((m) => m.deviceId === t.remoteDeviceId) : null;
  process.stdout.write(`  удалённое устройство: ${remote ? `${remote.name} (${remote.deviceId})` : 'не назначено'}\n`);
}

/** Прочитать одну строку из stdin (для --password-stdin в headless-агенте). */
function readFirstLine(input, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    if (input !== process.stdin) {
      resolve(null);
      return;
    }
    const chunks = [];
    let total = 0;
    let done = false;
    const timer = setTimeout(() => finish(new Error('Пароль не получен из stdin вовремя')), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      try {
        input.pause();
      } catch {
        // ignore
      }
    };
    const finish = (err) => {
      if (done) return;
      done = true;
      cleanup();
      if (err) {
        reject(err);
        return;
      }
      let line = Buffer.concat(chunks).toString('utf8');
      if (line.endsWith('\r')) line = line.slice(0, -1);
      resolve(line);
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const nl = buf.indexOf(0x0a);
      if (nl !== -1) {
        chunks.push(buf.subarray(0, nl));
        finish();
        return;
      }
      total += buf.length;
      if (total > 8192) {
        finish(new Error('Строка пароля слишком длинная'));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish();
    const onError = () => finish(new Error('Не удалось прочитать пароль из stdin'));
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    input.resume();
  });
}

async function cmdAgent(args, deps) {
  const { positional, flags } = parseFlags(
    args,
    ['lan-port', 'port', 'discovery-port'],
    ['allow', 'password-stdin', 'json', 'no-discovery'],
  );
  if (positional.length > 0) throw new Error('Использование: byokdock device agent [--allow] [--lan-port 8788] [--port 8787]');
  const home = getHome();
  const lanPort = flags['lan-port'] !== undefined ? parsePort(flags['lan-port'], '--lan-port') : 8788;
  const servePort = flags.port !== undefined ? parsePort(flags.port, '--port') : 8787;
  if (lanPort === servePort) throw new Error('Порт агента устройств не может совпадать с портом serve');
  const discoveryPort = flags['no-discovery'] ? null : (flags['discovery-port'] !== undefined ? parsePort(flags['discovery-port'], '--discovery-port') : DISCOVERY_PORT);

  let password = null;
  if (flags['password-stdin']) {
    password = process.stdin.isTTY ? await deps.readHidden('Парольная фраза (vault): ') : await readFirstLine(process.stdin);
    if (!password) throw new Error('Парольная фраза не может быть пустой');
  }
  if (!flags.allow) {
    process.stderr.write('Агент запускается только с --allow (включает приём LAN-соединений). Без флага ничего не слушается.\n');
    return 1;
  }
  if (!fs.existsSync(path.join(home, 'config.json')) || !fs.existsSync(path.join(home, 'vault.enc'))) {
    process.stderr.write(`Предупреждение: хранилище в ${home} ещё не создано (byokdock init). Агент запустится, но serves стартовать не сможет.\n`);
  }
  const agent = new DeviceAgent({
    home,
    version: VERSION,
    lanPort,
    servePort,
    discoveryPort: discoveryPort === null ? null : discoveryPort,
    allowControl: false,
    servePassword: password,
    logger: (line) => process.stderr.write(`${line}\n`),
  });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const buffered = [];
  const waiters = [];
  rl.on('line', (line) => {
    if (waiters.length) waiters.shift()(line.trim());
    else buffered.push(line.trim());
  });
  const nextLine = () => (buffered.length ? Promise.resolve(buffered.shift()) : new Promise((resolve) => waiters.push(resolve)));

  agent.on('pairingPending', async (pending) => {
    if (!pending) return;
    process.stdout.write(`\nЗапрос спаривания: «${pending.name}» (${pending.deviceId}) просит роль «${roleLabel(pending.role)}» в команде «${pending.teamName}».\n`);
    process.stdout.write('Подтвердить? [y/N]: ');
    const answer = await nextLine();
    try {
      agent.confirmPairing(pending.requestId, /^(y|yes|д|да)$/i.test(answer));
      process.stdout.write(answer ? 'Ответ отправлен.\n' : 'Спаривание отклонено.\n');
    } catch (err) {
      process.stderr.write(`Ошибка подтверждения: ${err.message}\n`);
    }
  });

  await agent.allowControl(true);
  const status = await agent.getLocalStatus();
  if (flags.json) {
    printJson({ device: status.device, control: status.control, server: status.server });
  } else {
    process.stdout.write(`BYOK Dock device agent ${VERSION}\n`);
    process.stdout.write(`Устройство: ${status.device.name} (${status.device.deviceId}), роль: ${roleLabel(status.device.role)}\n`);
    process.stdout.write(`Агент слушает LAN-порт ${status.control.lanPort} (TLS 1.3, только спаренные устройства).\n`);
    process.stdout.write(`Discovery UDP ${discoveryPort === null ? 'выключен' : discoveryPort}.\n`);
    if (status.control.pairing) {
      process.stdout.write(`Код спаривания: ${status.control.pairing.code} (действует до ${status.control.pairing.expiresAt})\n`);
      process.stdout.write(`QR/ссылка: ${status.control.pairing.qrPayload}\n`);
    }
    process.stdout.write('Ожидание подключений. Ctrl+C — остановить агента.\n');
  }

  await new Promise((resolve) => {
    let closing = false;
    const stop = () => {
      if (closing) return;
      closing = true;
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    rl.once('close', stop);
  });
  rl.close();
  await agent.close();
  return 0;
}

/**
 * Выполнить подкоманду `byokdock device ...`.
 * deps: { readHidden } из cli.mjs (для скрытого ввода пароля в TTY).
 */
export async function runDeviceCli(args = [], deps = {}) {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    process.stdout.write(DEVICE_USAGE);
    return 0;
  }
  if (sub === 'status') {
    const { flags } = parseFlags(rest, [], ['json']);
    const home = getHome();
    const store = new TeamStore({ home });
    const publicTeam = store.publicTeam();
    if (flags.json) {
      printJson(publicTeam);
    } else {
      printPublicTeam(publicTeam);
    }
    return 0;
  }
  if (sub === 'team') {
    const { flags } = parseFlags(rest, [], ['json']);
    const store = new TeamStore({ home: getHome() });
    const publicTeam = store.publicTeam();
    if (flags.json) printJson(publicTeam);
    else printPublicTeam(publicTeam);
    return 0;
  }
  if (sub === 'name') {
    const { positional } = parseFlags(rest, []);
    if (positional.length !== 1) throw new Error('Использование: byokdock device name <имя>');
    const store = new TeamStore({ home: getHome() });
    const device = store.renameDevice(positional[0]);
    process.stdout.write(`Устройство переименовано: ${device.name}\n`);
    return 0;
  }
  if (sub === 'discover') {
    const { positional, flags } = parseFlags(rest, ['timeout', 'discovery-port'], ['json']);
    if (positional.length > 0) throw new Error('Использование: byokdock device discover [--timeout 2000] [--discovery-port 8789]');
    const timeoutMs = flags.timeout !== undefined ? Math.min(10_000, Math.max(300, parsePort(flags.timeout, '--timeout', 300, 10000))) : 2000;
    const port = flags['discovery-port'] !== undefined ? parsePort(flags['discovery-port'], '--discovery-port') : DISCOVERY_PORT;
    const self = new TeamStore({ home: getHome() }).publicDevice();
    const devices = await browseDevices({ port, timeoutMs, selfDeviceId: self.deviceId });
    if (flags.json) {
      printJson({ devices });
    } else if (!devices.length) {
      process.stdout.write('Устройства BYOK Dock в локальной сети не найдены.\n');
    } else {
      for (const d of devices) {
        process.stdout.write(`${d.name} (${d.deviceId}) · ${d.address}:${d.port} · v${d.version} · ${d.status}\n`);
      }
    }
    return 0;
  }
  if (sub === 'pair') {
    const { positional, flags } = parseFlags(rest, ['role'], ['json']);
    if (positional.length !== 3) throw new Error('Использование: byokdock device pair <host> <port> <код> [--role remote|main|member]');
    const host = positional[0];
    const port = parsePort(positional[1], 'Порт агента');
    const code = positional[2];
    const role = flags.role || 'remote';
    const store = new TeamStore({ home: getHome() });
    const result = await pairWithDevice({ host, port, code, role, store });
    if (flags.json) printJson({ device: result.device, role: result.role, pin: result.pin, address: result.address });
    else {
      process.stdout.write(`Устройство спарено: ${result.device.name} (${result.device.deviceId}), роль: ${roleLabel(result.role)}\n`);
      process.stdout.write(`Адрес: ${result.address.host}:${result.address.port} · pin сохранён\n`);
    }
    return 0;
  }
  if (sub === 'remote') {
    const [action, ...args2] = rest;
    if (!['status', 'start', 'stop', 'restart'].includes(action)) {
      throw new Error('Использование: byokdock device remote status|start|stop|restart [--json]');
    }
    const { flags } = parseFlags(args2, [], ['json']);
    const controller = new DeviceController({ home: getHome(), version: VERSION });
    try {
      const result = await controller.handleCommand(`remote.${action}`, {});
      if (flags.json) printJson(result);
      else if (action === 'status') {
        if (result.online) {
          const s = result.server || {};
          process.stdout.write(`Удалённое устройство ${result.name || ''}: online, сервер ${s.running ? 'работает' : s.state || 'остановлен'} на порту ${s.port || '—'}\n`);
        } else {
          process.stdout.write(`Удалённое устройство offline${result.message ? `: ${result.message}` : ''}\n`);
        }
      } else {
        const s = result.server || {};
        process.stdout.write(`Команда ${action} выполнена: ${s.state || (s.running ? 'работает' : 'готово')}${s.port ? `, порт ${s.port}` : ''}\n`);
      }
    } finally {
      await controller.close();
    }
    return 0;
  }
  if (sub === 'agent') {
    return cmdAgent(rest, deps);
  }
  if (sub === 'runtime') {
    const { flags } = parseFlags(rest, [], ['stdio']);
    if (!flags.stdio) throw new Error('Использование: byokdock device runtime --stdio');
    const { startDeviceRuntime } = await import('./device-runtime.mjs');
    startDeviceRuntime();
    return new Promise(() => {}); // работает до закрытия stdin/сигнала
  }
  throw new Error(`Неизвестная подкоманда device «${sub}». Запустите: byokdock device help`);
}
