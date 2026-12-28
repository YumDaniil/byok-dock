import fs from 'node:fs';
import path from 'node:path';
import {
  VERSION,
  DEFAULT_PORT,
  getHome,
  configPath,
  vaultPath,
  isTestHome,
  ensureHome,
  loadConfig,
  saveConfig,
  permissionWarnings,
} from './config.mjs';
import { generateHubKey, createHubKeyRecord, resetHubKey, verifyHubKey } from './auth.mjs';
import { emptyVaultData, readVaultFile, vaultKeys, writeVaultFile } from './vault.mjs';
import { validateAlias, normalizeBaseUrl, parseModels, maskSecret } from './providers.mjs';
import { createLogger } from './log.mjs';
import { createDockServer, HOST, LAN_HOST } from './server.mjs';
import { createRuntime } from './runtime.mjs';
import {
  HUB_KEY_ENV,
  readHermesEnvValue,
  resolveHermesHome,
  syncHermes,
} from './hermes-sync.mjs';
import { runDeviceCli } from './device-cli.mjs';
import { TeamStore } from './team.mjs';
import { readTeamKeyAuthRecords } from './team-keys.mjs';
import { readPersonalKeyAuthRecords } from './personal-keys.mjs';
import { AccountStore } from './accounts.mjs';
import { RelayAgent, RELAY_WARNING, createRelayServer } from './relay.mjs';
import {
  ensureRelayKeyFile,
  loadRelayConfig,
  publicRelayConfig,
  readRelayKeyFile,
} from './relay-config.mjs';

const USAGE = `BYOK Dock ${VERSION} — локальный OpenAI-совместимый шлюз для ваших API-ключей

Использование:
  byokdock init                       создать хранилище и ключ хаба
  byokdock provider add <alias> --base-url <url> [--models m1,m2]
  byokdock provider list              alias, baseUrl, маска ключа, модели
  byokdock provider remove <alias>    удалить провайдера и его ключ
  byokdock key reset                  выпустить новый ключ хаба
  byokdock serve [--port 8787] [--lan] [--password-stdin]
                                      запустить шлюз (по умолчанию только 127.0.0.1;
                                      --lan — доступ в локальной сети по HTTP без шифрования;
                                      --password-stdin — прочитать пароль одной строкой из stdin)
  byokdock hermes-sync [--prune] [--port 8787]
                                      добавить/обновить провайдеров в Hermes
  byokdock device <команда>           удалённые устройства и команды (LAN-MVP):
                                      status, name, team, discover, pair, remote,
                                      agent (headless Linux/CLI), runtime --stdio
  byokdock account status [--json]    аккаунт, устройства, публичная аналитика
  byokdock account recover --login <login> --lost <deviceId>
                                      восстановить потерянное устройство через аккаунт
                                      (на новом устройстве; пароль вводится скрыто)
  byokdock relay serve [--host 127.0.0.1] [--port 8790] [--key-file <файл>]
                                      запустить минимальный relay (без хранения данных)
  byokdock relay agent [--relay-url ws://...] [--channel <канал>]
                       [--key-file <файл>] [--target http://127.0.0.1:8787]
                                      подключить это устройство к relay (E2E-туннель)
  byokdock --version
  byokdock --help

Переменные окружения:
  BYOKDOCK_HOME                       каталог данных (по умолчанию ~/.config/byokdock)
  HERMES_HOME                         каталог Hermes (по умолчанию ~/.hermes)

Парольная фраза и ключи провайдеров вводятся скрыто с терминала и не попадают
в аргументы командной строки. По умолчанию шлюз слушает только 127.0.0.1;
флаг --lan открывает доступ другим устройствам в локальной сети.
`;

/** Скрытый ввод строки с терминала (без эха). */
export function readHidden(label) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    if (!stdin.isTTY) {
      reject(
        new Error(
          'Скрытый ввод недоступен: stdin не является терминалом. В автоматических тестах используйте BYOKDOCK_TEST_MODE=1, временный BYOKDOCK_HOME и BYOKDOCK_TEST_PASSWORD/BYOKDOCK_TEST_PROVIDER_KEY.',
        ),
      );
      return;
    }
    let value = '';
    let done = false;
    const wasRaw = Boolean(stdin.isRaw);
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // ignore
      }
      stdin.pause();
    };
    const finish = (err) => {
      if (done) return;
      done = true;
      cleanup();
      stdout.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk) => {
      if (done) return;
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          finish();
          return;
        }
        if (ch === '\u0003') {
          finish(new Error('Ввод отменён'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = Array.from(value).slice(0, -1).join('');
          continue;
        }
        if (ch < ' ') continue; // прочие управляющие символы игнорируем
        value += ch;
      }
    };
    const onEnd = () => finish(new Error('Ввод прерван'));

    stdout.write(label);
    try {
      stdin.setRawMode(true);
    } catch (err) {
      done = true;
      reject(new Error('Не удалось включить скрытый ввод'));
      return;
    }
    stdin.resume();
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.on('end', onEnd);
  });
}

/**
 * Прочитать одну строку пароля из stdin (для --password-stdin, запуск из GUI).
 * Без эха, без логов и без argv; лишние данные после перевода строки не читаются.
 */
export function readStdinLine({ maxBytes = 8192, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin) {
      reject(new Error('Не удалось прочитать пароль из stdin: stdin недоступен'));
      return;
    }
    const chunks = [];
    let total = 0;
    let done = false;
    let timer = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onError);
      try {
        stdin.pause();
      } catch {
        // ignore
      }
      try {
        stdin.unref?.();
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
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const nl = buf.indexOf(0x0a);
      if (nl !== -1) {
        if (total + nl > maxBytes) {
          finish(new Error('Строка пароля из stdin слишком длинная'));
          return;
        }
        chunks.push(buf.subarray(0, nl));
        total += nl;
        finish();
        return;
      }
      total += buf.length;
      if (total > maxBytes) {
        finish(new Error('Строка пароля из stdin слишком длинная'));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(); // EOF без перевода строки — берём то, что пришло
    const onError = () => finish(new Error('Не удалось прочитать пароль из stdin'));

    timer = setTimeout(() => finish(new Error('Пароль не получен из stdin за отведённое время')), timeoutMs);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    stdin.resume();
  });
}

function testPassword(home) {
  if (!isTestHome(home, process.env)) return null;
  const value = process.env.BYOKDOCK_TEST_PASSWORD;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

async function getPassword(home, { confirm = false } = {}) {
  const fromEnv = testPassword(home);
  if (fromEnv) return fromEnv;
  const first = await readHidden('Парольная фраза: ');
  if (!first) throw new Error('Парольная фраза не может быть пустой');
  if (confirm) {
    const second = await readHidden('Повторите парольную фразу: ');
    if (first !== second) throw new Error('Парольные фразы не совпадают');
  }
  return first;
}

async function getProviderApiKey(home, alias) {
  let value = null;
  if (isTestHome(home, process.env)) {
    const fromEnv = process.env.BYOKDOCK_TEST_PROVIDER_KEY;
    if (typeof fromEnv === 'string' && fromEnv.length > 0) value = fromEnv;
  }
  if (value === null) value = await readHidden(`API-ключ провайдера «${alias}»: `);
  value = String(value).trim();
  if (!value) throw new Error('API-ключ провайдера не может быть пустым');
  return value;
}

function parseFlags(args, allowed, { booleans = [] } = {}) {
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
      if (!allowed.includes(name) && !booleans.includes(name)) throw new Error(`Неизвестный параметр --${name}`);
      if (booleans.includes(name)) {
        if (value !== undefined) throw new Error(`Флаг --${name} не принимает значение`);
        if (Object.hasOwn(flags, name)) throw new Error(`Параметр --${name} указан дважды`);
        flags[name] = true;
        continue;
      }
      if (value === undefined) {
        if (i + 1 >= args.length) throw new Error(`Не указано значение для --${name}`);
        i += 1;
        value = args[i];
      }
      if (Object.hasOwn(flags, name)) throw new Error(`Параметр --${name} указан дважды`);
      flags[name] = value;
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Неизвестный параметр ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function parsePortFlag(value, min, max) {
  if (!/^\d+$/.test(String(value))) {
    throw new Error(`--port должен быть целым числом от ${min} до ${max}`);
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < min || port > max) {
    throw new Error(`--port должен быть целым числом от ${min} до ${max}`);
  }
  return port;
}

/** Разобрать аргументы `serve` без запуска сервера (удобно для тестов и GUI-обвязки). */
export function parseServeArgs(args) {
  const { positional, flags } = parseFlags(args, ['port'], { booleans: ['lan', 'password-stdin'] });
  if (positional.length > 0) {
    throw new Error('Использование: byokdock serve [--port 8787] [--lan] [--password-stdin]');
  }
  const port = Object.hasOwn(flags, 'port') ? parsePortFlag(flags.port, 0, 65535) : DEFAULT_PORT;
  const lan = flags.lan === true;
  return {
    port,
    lan,
    host: lan ? LAN_HOST : HOST,
    passwordStdin: flags['password-stdin'] === true,
  };
}

/** Разобрать аргументы `hermes-sync`. */
export function parseHermesSyncArgs(args) {
  const { positional, flags } = parseFlags(args, ['port'], { booleans: ['prune'] });
  if (positional.length > 0) {
    throw new Error('Использование: byokdock hermes-sync [--prune] [--port 8787]');
  }
  return {
    prune: flags.prune === true,
    port: Object.hasOwn(flags, 'port') ? parsePortFlag(flags.port, 1, 65535) : DEFAULT_PORT,
  };
}

/** Предупреждение в лог при явном LAN-режиме; секретов не содержит. */
export function formatLanWarning(port) {
  return (
    `Предупреждение: LAN-режим включён (--lan): сервер слушает ${LAN_HOST}:${port} и доступен ` +
    'другим устройствам в локальной сети. Трафик не шифруется; доступ по-прежнему требует ключ хаба.\n'
  );
}

async function cmdInit() {
  const home = getHome();
  if (fs.existsSync(configPath(home)) || fs.existsSync(vaultPath(home))) {
    throw new Error(`BYOK Dock уже инициализирован в ${home}: config.json или vault.enc уже существует. Ничего не перезаписано.`);
  }
  ensureHome(home);
  const password = await getPassword(home, { confirm: true });
  if (password.length < 8) {
    process.stderr.write('Предупреждение: парольная фраза короче 8 символов — лучше выбрать длиннее.\n');
  }
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const config = {
    version: VERSION,
    createdAt: new Date().toISOString(),
    ...record,
    modelDisplayMode: 'plain',
    providers: {},
  };

  const vaultFile = vaultPath(home);
  writeVaultFile(vaultFile, emptyVaultData(), password);
  try {
    saveConfig(home, config);
  } catch (err) {
    // Не оставляем полусозданное хранилище, если config.json записать не удалось.
    try {
      fs.unlinkSync(vaultFile);
    } catch {
      // ignore
    }
    throw new Error(`Не удалось сохранить config.json: ${err && err.code ? err.code : 'ошибка'}`);
  }

  process.stdout.write(`\nBYOK Dock ${VERSION} инициализирован.\n`);
  process.stdout.write(`Каталог данных: ${home}\n`);
  process.stdout.write('Ключ хаба (показывается один раз — сохраните его сейчас):\n');
  process.stdout.write(`${hubKey}\n\n`);
  process.stdout.write('Дальше: byokdock provider add <alias> --base-url <url> --models <m1,m2>\n');
}

async function cmdProviderAdd(args) {
  const { positional, flags } = parseFlags(args, ['base-url', 'models']);
  if (positional.length !== 1) {
    throw new Error('Использование: byokdock provider add <alias> --base-url <url> [--models m1,m2]');
  }
  const alias = validateAlias(positional[0]);
  if (!Object.hasOwn(flags, 'base-url')) throw new Error('Не указан --base-url');
  const baseUrl = normalizeBaseUrl(flags['base-url']);
  const models = parseModels(flags.models);

  const home = getHome();
  const config = loadConfig(home);
  if (Object.hasOwn(config.providers, alias)) {
    throw new Error(`Провайдер «${alias}» уже есть. Сначала удалите его: byokdock provider remove ${alias}`);
  }

  const password = await getPassword(home);
  const data = readVaultFile(vaultPath(home), password);
  const keys = vaultKeys(data);
  const apiKey = await getProviderApiKey(home, alias);
  const runtime = createRuntime({ home, password, config, keys, vaultData: data });
  runtime.addProvider({ alias, baseUrl, models, apiKey });

  process.stdout.write(`Провайдер «${alias}» добавлен.\n`);
  process.stdout.write(`  baseUrl: ${baseUrl}\n`);
  process.stdout.write(`  модели: ${models ? models.join(', ') : 'не заданы (будут запрошены у провайдера: GET /models)'}\n`);
}

async function cmdProviderList(args) {
  if (args.length > 0) throw new Error('Использование: byokdock provider list');
  const home = getHome();
  const config = loadConfig(home);
  const providers = Object.values(config.providers).filter((p) => p && typeof p === 'object');
  if (providers.length === 0) {
    process.stdout.write('Провайдеры не добавлены.\n');
    return;
  }
  const password = await getPassword(home);
  const keys = vaultKeys(readVaultFile(vaultPath(home), password));
  const width = Math.max(5, ...providers.map((p) => String(p.alias || '').length));
  process.stdout.write(`${'alias'.padEnd(width)}  ${'baseUrl'.padEnd(4)}  ключ      модели\n`);
  for (const p of providers) {
    const alias = String(p.alias || '');
    const masked = Object.hasOwn(keys, alias) ? maskSecret(keys[alias]) : 'нет ключа';
    const models = Array.isArray(p.models) && p.models.length > 0 ? p.models.join(', ') : '(запрос GET /models)';
    process.stdout.write(`${alias.padEnd(width)}  ${p.baseUrl}  ${masked}  ${models}\n`);
  }
}

async function cmdProviderRemove(args) {
  const { positional, flags } = parseFlags(args, []);
  if (Object.keys(flags).length > 0 || positional.length !== 1) {
    throw new Error('Использование: byokdock provider remove <alias>');
  }
  const alias = validateAlias(positional[0]);
  const home = getHome();
  const config = loadConfig(home);
  if (!Object.hasOwn(config.providers, alias)) {
    throw new Error(`Провайдер «${alias}» не найден`);
  }
  let activeTeam = null;
  try {
    activeTeam = new TeamStore({ home }).getTeam();
  } catch {
    activeTeam = null;
  }
  if (activeTeam && activeTeam.members && activeTeam.members.length > 0) {
    throw new Error('Ключ провайдера в команде удаляется только через голосование устройств (раздел «Устройства и команда» в приложении).');
  }

  const password = await getPassword(home);
  const data = readVaultFile(vaultPath(home), password);
  const keys = vaultKeys(data);
  const runtime = createRuntime({ home, password, config, keys, vaultData: data });
  runtime.removeProvider(alias);

  process.stdout.write(`Провайдер «${alias}» удалён.\n`);
}

async function cmdKeyReset(args) {
  if (args.length > 0) throw new Error('Использование: byokdock key reset');
  const home = getHome();
  const config = loadConfig(home);
  const password = await getPassword(home);
  // Проверяем парольную фразу: без неё ключ хаба не меняем.
  readVaultFile(vaultPath(home), password);
  const hubKey = resetHubKey(config);
  saveConfig(home, config);

  process.stdout.write('Ключ хаба заменён. Старый ключ больше не работает.\n');
  process.stdout.write('Новый ключ хаба (показывается один раз — сохраните его сейчас):\n');
  process.stdout.write(`${hubKey}\n`);
}

async function resolveHubKeyForSync(home, config, hermesHome) {
  const candidates = [];
  if (isTestHome(home, process.env) && process.env.BYOKDOCK_TEST_HUB_KEY) {
    candidates.push(process.env.BYOKDOCK_TEST_HUB_KEY);
  }
  if (process.env.BYOKDOCK_HUB_KEY) candidates.push(process.env.BYOKDOCK_HUB_KEY);
  const fromEnvFile = readHermesEnvValue(hermesHome, HUB_KEY_ENV);
  if (fromEnvFile) candidates.push(fromEnvFile);
  for (const candidate of candidates) {
    const key = String(candidate || '').trim();
    if (key && verifyHubKey(key, config)) return key;
  }
  if (!process.stdin.isTTY) {
    throw new Error(
      `Не удалось получить ключ хаба для .env Hermes. Задайте ${HUB_KEY_ENV} в окружении или добавьте строку ${HUB_KEY_ENV}=byokdock_... в .env вручную.`,
    );
  }
  const entered = (await readHidden(`Ключ хаба (byokdock_...) для ${path.join(hermesHome, '.env')}: `)).trim();
  if (!entered) throw new Error('Ключ хаба не введён');
  if (!verifyHubKey(entered, config)) {
    throw new Error('Ключ хаба не подходит. Если потеряли — byokdock key reset (нужна парольная фраза).');
  }
  return entered;
}

async function cmdHermesSync(args) {
  const { prune, port } = parseHermesSyncArgs(args);

  const home = getHome();
  const config = loadConfig(home);
  const password = await getPassword(home);
  const vaultData = readVaultFile(vaultPath(home), password);
  const keys = vaultKeys(vaultData);
  const runtime = createRuntime({ home, password, config, keys, vaultData });
  const candidates = await runtime.hermesProviders();
  const providers = candidates.filter((item) => item.models.length > 0);
  const skipped = candidates.filter((item) => item.models.length === 0).map((item) => item.alias);
  const hermesHome = resolveHermesHome(undefined, process.env);
  let hubKey = null;
  if (providers.length > 0) {
    hubKey = await resolveHubKeyForSync(home, config, hermesHome);
  }
  const result = syncHermes({
    providers,
    hermesHome,
    prune,
    hubKey,
    verifyHubKey: (key) => verifyHubKey(key, config),
    port,
  });

  process.stdout.write(`Hermes: ${result.configPath}\n`);
  if (result.changed) {
    process.stdout.write(`Резервная копия: ${result.backup}\n`);
  }
  if (result.added.length > 0) process.stdout.write(`Добавлены: ${result.added.join(', ')}\n`);
  if (result.updated.length > 0) process.stdout.write(`Обновлены: ${result.updated.join(', ')}\n`);
  if (result.pruned.length > 0) process.stdout.write(`Удалены (--prune): ${result.pruned.join(', ')}\n`);
  if (result.kept.length > 0) {
    process.stdout.write(`Оставлены без изменений (нет alias в BYOK Dock; для удаления: --prune): ${result.kept.join(', ')}\n`);
  }
  if (result.unchanged.length > 0) process.stdout.write(`Без изменений: ${result.unchanged.join(', ')}\n`);
  if (result.envUpdated) process.stdout.write(`Ключ хаба записан в ${result.envPath} (${HUB_KEY_ENV}).\n`);
  if (skipped.length > 0) {
    process.stdout.write(`Пропущены (не удалось получить список моделей): ${skipped.join(', ')}\n`);
  }
  if (!result.changed && !result.envUpdated) {
    process.stdout.write('Изменений нет.\n');
  }
  if (result.providers.length > 0) {
    const first = result.providers[0];
    process.stdout.write('Активная модель Hermes не изменена. Выбрать провайдера:\n');
    process.stdout.write(`  hermes config set model.provider ${first.key}\n`);
    process.stdout.write(`  hermes config set model.default ${first.model}\n`);
    process.stdout.write('  hermes config set model.base_url ""\n');
  }
}

function listen(server, port, host = HOST) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      const code = err && err.code ? err.code : '';
      let reason = `Не удалось запустить сервер на ${host}:${port}`;
      if (code === 'EADDRINUSE') reason = `Не удалось запустить сервер: порт ${port} на ${host} уже занят`;
      else if (code === 'EACCES') reason = `Не удалось запустить сервер: нет прав на порт ${port} на ${host}`;
      reject(new Error(`${reason}${code ? ` (${code})` : ''}`));
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function cmdServe(args) {
  const { port, lan, host, passwordStdin } = parseServeArgs(args);

  const home = getHome();
  const config = loadConfig(home);
  for (const warning of permissionWarnings(home)) {
    process.stderr.write(`Предупреждение: ${warning}\n`);
  }
  let password;
  if (passwordStdin) {
    // В терминале скрываем ввод (в консоли он не эхится); из pipe читаем одну строку.
    password = process.stdin.isTTY ? await readHidden('Парольная фраза: ') : await readStdinLine();
    if (!password) throw new Error('Парольная фраза не может быть пустой');
  } else {
    password = await getPassword(home);
  }
  const vaultData = readVaultFile(vaultPath(home), password);
  const keys = vaultKeys(vaultData);
  for (const provider of Object.values(config.providers)) {
    if (provider && provider.alias && !Object.hasOwn(keys, provider.alias)) {
      process.stderr.write(`Предупреждение: для провайдера «${provider.alias}» нет ключа в хранилище.\n`);
    }
  }

  const log = createLogger();
  const runtime = createRuntime({ home, password, config, keys, vaultData });
  let actualPort = port;
  const server = createDockServer({
    runtime,
    log,
    // Ключ хаба перечитывается из config.json, поэтому key reset действует
    // сразу, без перезапуска сервера. Командные/личные BYOK-ключи читаются из
    // team-keys.json при каждом запросе и принимаются наравне с ключом хаба.
    getAuthRecord: () => loadConfig(home),
    getExtraAuthRecords: () => [...readTeamKeyAuthRecords(home), ...readPersonalKeyAuthRecords(home)],
    // v0.10.0: usage-ledger и лимиты — отдельно от vault, в $BYOKDOCK_HOME/usage/.
    usageHome: home,
    canDeleteProviderDirectly: () => {
      try {
        const team = new TeamStore({ home }).getTeam();
        return !(team && team.members && team.members.length > 0);
      } catch {
        return true;
      }
    },
    // Hermes-sync из веб-UI пишет base_url с текущим (фактическим) портом сервера.
    gatewayPort: () => actualPort,
  });

  await listen(server, port, host);
  const address = server.address();
  actualPort = address && typeof address === 'object' ? address.port : port;
  if (lan) process.stderr.write(formatLanWarning(actualPort));

  // v0.11.0: интернет-режим (relay) — только если явно включён в relay.json.
  // Туннель поднимает исходящее WSS/WS-соединение к relay; тела запросов
  // шифруются E2E, relay не хранит ключи. Ошибки relay не роняют serve.
  let relayAgent = null;
  try {
    const relayConfig = loadRelayConfig(home);
    if (relayConfig.enabled && relayConfig.relayUrl && relayConfig.channelId && relayConfig.relayKey) {
      relayAgent = new RelayAgent({
        relayUrl: relayConfig.relayUrl,
        channelId: relayConfig.channelId,
        key: relayConfig.relayKey,
        target: { host: '127.0.0.1', port: actualPort },
        reconnect: true,
        log: (line) => process.stderr.write(`${line}\n`),
      });
      relayAgent.start();
      process.stderr.write(
        `Интернет-режим (relay): ${relayConfig.relayUrl}, канал ${relayConfig.channelId}.\n${RELAY_WARNING}\n`,
      );
    }
  } catch (err) {
    process.stderr.write(`Предупреждение: интернет-режим не запущен (${err && err.message ? err.message : 'ошибка relay.json'})\n`);
  }

  // Обработчики сигналов ставим до строки готовности, чтобы приложение,
  // увидевшее «слушает», могло сразу безопасно остановить процесс.
  const stopped = new Promise((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      if (relayAgent) {
        try {
          relayAgent.close();
        } catch {
          // ignore
        }
      }
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  process.stdout.write(`BYOK Dock ${VERSION} слушает http://${host}:${actualPort}\n`);
  await stopped;
}

async function cmdAccount(args) {
  const [sub, ...rest] = args;
  const home = getHome();
  if (sub === 'status') {
    const { flags, positional } = parseFlags(rest, [], { booleans: ['json'] });
    if (positional.length > 0) throw new Error('Использование: byokdock account status [--json]');
    const summary = new AccountStore({ home }).summary();
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      return 0;
    }
    if (summary.accounts.length === 0) {
      process.stdout.write('Аккаунтов нет. Создайте аккаунт в веб-UI в разделе «Аккаунт».\n');
      return 0;
    }
    for (const account of summary.accounts) {
      process.stdout.write(`Аккаунт ${account.login}${account.displayName ? ` (${account.displayName})` : ''} · устройств: ${account.devices.length} · сессий: ${summary.activeSessions}\n`);
      for (const device of account.devices) {
        const state = device.revokedAt ? 'отозвано' : 'активно';
        process.stdout.write(`  устройство ${device.deviceId} · ${device.name} · роль ${device.role} · ${state}\n`);
      }
      process.stdout.write(`  публичная аналитика: ${account.publicAnalytics.enabled ? `вкл (${account.publicAnalytics.path})` : 'выкл (по умолчанию)'}\n`);
    }
    return 0;
  }
  if (sub === 'recover') {
    const { flags, positional } = parseFlags(rest, ['login', 'lost'], { booleans: ['json', 'password-stdin'] });
    if (positional.length > 0) throw new Error('Использование: byokdock account recover --login <login> --lost <deviceId>');
    if (!flags.login || !flags.lost) throw new Error('Использование: byokdock account recover --login <login> --lost <deviceId>');
    let password;
    if (flags['password-stdin']) {
      password = process.stdin.isTTY ? await readHidden('Пароль аккаунта: ') : await readStdinLine();
    } else if (isTestHome(home, process.env) && process.env.BYOKDOCK_TEST_ACCOUNT_PASSWORD) {
      password = process.env.BYOKDOCK_TEST_ACCOUNT_PASSWORD;
    } else {
      password = await readHidden('Пароль аккаунта: ');
    }
    if (!password) throw new Error('Пароль аккаунта не может быть пустым');
    const store = new AccountStore({ home });
    const teamStore = new TeamStore({ home });
    const device = teamStore.ensureIdentity();
    const result = store.recoverDevice({
      login: flags.login,
      password,
      lostDeviceId: flags.lost,
      newDevice: {
        deviceId: device.deviceId,
        name: device.name,
        publicKey: device.publicKey,
        platform: device.platform,
      },
      teamStore,
    });
    if (flags.json) {
      // Токен сессии не печатаем: CLI-восстановление только фиксирует результат.
      process.stdout.write(`${JSON.stringify({ recovered: result.recovered, account: { login: result.account.login, displayName: result.account.displayName } }, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(`Устройство восстановлено: ${result.recovered.lostDeviceId} → ${result.recovered.newDeviceId}\n`);
    process.stdout.write(`Роль: ${result.recovered.role}; права: ${result.recovered.permissions.join(', ') || 'нет'}\n`);
    process.stdout.write(`Команда восстановлена: ${result.recovered.teamRestored ? 'да' : 'нет'}\n`);
    process.stdout.write('Отзовите старые сессии в профиле аккаунта, если устройство действительно потеряно.\n');
    return 0;
  }
  throw new Error('Использование: byokdock account status [--json] | byokdock account recover --login <login> --lost <deviceId>');
}

function parseRelayTarget(raw) {
  const value = typeof raw === 'string' && raw.trim() ? raw.trim() : 'http://127.0.0.1:8787';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('--target должен быть http://host:port');
  }
  if (parsed.protocol !== 'http:') throw new Error('--target должен быть http://host:port');
  const targetPort = Number(parsed.port || 80);
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new Error('--target: некорректный порт');
  return { host: parsed.hostname || '127.0.0.1', port: targetPort };
}

async function waitForSignal() {
  return new Promise((resolve) => {
    const stop = () => {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

async function cmdRelay(args) {
  const [sub, ...rest] = args;
  const home = getHome();

  if (sub === 'serve') {
    const { flags, positional } = parseFlags(rest, ['host', 'port', 'key-file']);
    if (positional.length > 0) throw new Error('Использование: byokdock relay serve [--host 127.0.0.1] [--port 8790] [--key-file <файл>]');
    const host = flags.host || '127.0.0.1';
    const port = Object.hasOwn(flags, 'port') ? parsePortFlag(flags.port, 0, 65535) : 8790;
    const keyFile = flags['key-file'] || path.join(home, 'relay-key.txt');
    const { key, created } = ensureRelayKeyFile(keyFile);
    const relay = createRelayServer({ host, port, key });
    const info = await relay.listen();
    process.stdout.write(`Relay BYOK Dock слушает ${info.url}\n`);
    if (created) process.stdout.write(`Ключ relay создан: ${keyFile} (права 0600; значение не печатается).\n`);
    else process.stdout.write(`Ключ relay: ${keyFile}\n`);
    process.stdout.write(`${RELAY_WARNING}\n`);
    process.stdout.write('Остановить: Ctrl+C. Режим только для доверенной сети/за TLS-прокси (wss://).\n');
    await waitForSignal();
    await relay.close();
    return 0;
  }

  if (sub === 'agent') {
    const { flags, positional } = parseFlags(rest, ['relay-url', 'channel', 'key-file', 'target']);
    if (positional.length > 0) throw new Error('Использование: byokdock relay agent [--relay-url ws://...] [--channel <канал>] [--key-file <файл>] [--target http://127.0.0.1:8787]');
    let config = null;
    try {
      config = loadRelayConfig(home);
    } catch {
      config = null;
    }
    const relayUrl = flags['relay-url'] || (config && config.relayUrl) || null;
    const channelId = flags.channel || (config && config.channelId) || null;
    let key = (config && config.relayKey) || null;
    if (flags['key-file']) key = readRelayKeyFile(flags['key-file']);
    if (!relayUrl || !channelId || !key) {
      throw new Error('Нужны --relay-url, --channel и ключ (--key-file или relay.json). Пример: byokdock relay agent --relay-url ws://127.0.0.1:8790/relay --channel home --key-file ~/.config/byokdock/relay-key.txt');
    }
    const target = parseRelayTarget(flags.target);
    const agent = new RelayAgent({
      relayUrl,
      channelId,
      key,
      target,
      reconnect: true,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    await agent.connect().catch((err) => {
      throw new Error(`Не удалось подключиться к relay: ${err && err.message ? err.message : 'ошибка сети'}`);
    });
    process.stdout.write(`Агент relay подключён: ${relayUrl}, канал ${channelId} → локальный ${target.host}:${target.port}\n`);
    process.stdout.write(`${RELAY_WARNING}\n`);
    await waitForSignal();
    agent.close();
    return 0;
  }

  if (sub === 'status') {
    const { flags, positional } = parseFlags(rest, [], { booleans: ['json'] });
    if (positional.length > 0) throw new Error('Использование: byokdock relay status [--json]');
    const config = loadRelayConfig(home);
    const view = publicRelayConfig(config);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(`Интернет-режим: ${view.enabled ? 'включён' : 'выключен'}\n`);
    process.stdout.write(`Relay URL: ${view.relayUrl || 'не задан'}; канал: ${view.channelId || 'не задан'}; ключ: ${view.hasKey ? 'задан' : 'не задан'}\n`);
    process.stdout.write(`${view.warning}\n`);
    return 0;
  }

  throw new Error('Использование: byokdock relay serve|agent|status ...');
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (!command) {
    process.stdout.write(USAGE);
    return 1;
  }
  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (command === 'init') {
    if (rest.length > 0) throw new Error('Использование: byokdock init');
    await cmdInit();
    return 0;
  }
  if (command === 'provider') {
    const [sub, ...args] = rest;
    if (sub === 'add') {
      await cmdProviderAdd(args);
      return 0;
    }
    if (sub === 'list') {
      await cmdProviderList(args);
      return 0;
    }
    if (sub === 'remove') {
      await cmdProviderRemove(args);
      return 0;
    }
    throw new Error('Использование: byokdock provider add|list|remove ...');
  }
  if (command === 'key') {
    const [sub, ...args] = rest;
    if (sub === 'reset') {
      await cmdKeyReset(args);
      return 0;
    }
    throw new Error('Использование: byokdock key reset');
  }
  if (command === 'serve') {
    await cmdServe(rest);
    return 0;
  }
  if (command === 'hermes-sync') {
    await cmdHermesSync(rest);
    return 0;
  }
  if (command === 'device') {
    return runDeviceCli(rest, { readHidden });
  }
  if (command === 'account') {
    return cmdAccount(rest);
  }
  if (command === 'relay') {
    return cmdRelay(rest);
  }
  throw new Error(`Неизвестная команда «${command}». Запустите: byokdock --help`);
}
