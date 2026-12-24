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
import { createDockServer, HOST } from './server.mjs';
import { createRuntime } from './runtime.mjs';
import {
  HUB_KEY_ENV,
  readHermesEnvValue,
  resolveHermesHome,
  syncHermes,
} from './hermes-sync.mjs';

const USAGE = `BYOK Dock ${VERSION} — локальный OpenAI-совместимый шлюз для ваших API-ключей

Использование:
  byokdock init                       создать хранилище и ключ хаба
  byokdock provider add <alias> --base-url <url> [--models m1,m2]
  byokdock provider list              alias, baseUrl, маска ключа, модели
  byokdock provider remove <alias>    удалить провайдера и его ключ
  byokdock key reset                  выпустить новый ключ хаба
  byokdock serve [--port 8787]        запустить шлюз на 127.0.0.1
  byokdock hermes-sync [--prune]      добавить/обновить провайдеров в Hermes
  byokdock --version
  byokdock --help

Переменные окружения:
  BYOKDOCK_HOME                       каталог данных (по умолчанию ~/.config/byokdock)
  HERMES_HOME                         каталог Hermes (по умолчанию ~/.hermes)

Парольная фраза и ключи провайдеров вводятся скрыто с терминала и не попадают
в аргументы командной строки. Шлюз слушает только 127.0.0.1.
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

function parseFlags(args, allowed) {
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
      if (!allowed.includes(name)) throw new Error(`Неизвестный параметр --${name}`);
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
  let prune = false;
  const positional = [];
  for (const arg of args) {
    if (arg === '--prune') {
      prune = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Неизвестный параметр ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 0) {
    throw new Error('Использование: byokdock hermes-sync [--prune]');
  }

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

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(new Error(`Не удалось запустить сервер на ${HOST}:${port}${err && err.code ? ` (${err.code})` : ''}`));
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

async function cmdServe(args) {
  const { positional, flags } = parseFlags(args, ['port']);
  if (positional.length > 0) throw new Error('Использование: byokdock serve [--port 8787]');
  let port = DEFAULT_PORT;
  if (Object.hasOwn(flags, 'port')) {
    if (!/^\d+$/.test(String(flags.port))) {
      throw new Error('--port должен быть целым числом от 0 до 65535');
    }
    port = Number(flags.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('--port должен быть целым числом от 0 до 65535');
    }
  }

  const home = getHome();
  const config = loadConfig(home);
  for (const warning of permissionWarnings(home)) {
    process.stderr.write(`Предупреждение: ${warning}\n`);
  }
  const password = await getPassword(home);
  const vaultData = readVaultFile(vaultPath(home), password);
  const keys = vaultKeys(vaultData);
  for (const provider of Object.values(config.providers)) {
    if (provider && provider.alias && !Object.hasOwn(keys, provider.alias)) {
      process.stderr.write(`Предупреждение: для провайдера «${provider.alias}» нет ключа в хранилище.\n`);
    }
  }

  const log = createLogger();
  const runtime = createRuntime({ home, password, config, keys, vaultData });
  const server = createDockServer({
    runtime,
    log,
    // Ключ хаба перечитывается из config.json, поэтому key reset действует
    // сразу, без перезапуска сервера.
    getAuthRecord: () => loadConfig(home),
  });

  await listen(server, port);
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  process.stdout.write(`BYOK Dock ${VERSION} слушает http://${HOST}:${actualPort}\n`);

  await new Promise((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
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
  throw new Error(`Неизвестная команда «${command}». Запустите: byokdock --help`);
}
