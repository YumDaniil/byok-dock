import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const VERSION = '0.11.0';
export const DEFAULT_PORT = 8787;

/** Каталог данных: $BYOKDOCK_HOME или ~/.config/byokdock. */
export function getHome(env = process.env) {
  if (env.BYOKDOCK_HOME && String(env.BYOKDOCK_HOME).trim()) {
    return path.resolve(String(env.BYOKDOCK_HOME));
  }
  return path.join(os.homedir(), '.config', 'byokdock');
}

export function configPath(home) {
  return path.join(home, 'config.json');
}

export function vaultPath(home) {
  return path.join(home, 'vault.enc');
}

/**
 * Неинтерактивные тестовые секреты (BYOKDOCK_TEST_*) разрешены только когда
 * BYOKDOCK_HOME находится внутри временного каталога системы (os.tmpdir(),
 * /tmp, /private/tmp, /var/tmp). Иначе CLI спрашивает секрет скрыто с
 * терминала. BYOKDOCK_TEST_MODE=0 явно запрещает тестовый путь.
 */
export function isTestHome(home, env = process.env) {
  if (!home) return false;
  if (env.BYOKDOCK_TEST_MODE === '0') return false;
  const homes = new Set([path.resolve(String(home))]);
  const tmps = new Set([path.resolve(os.tmpdir())]);
  for (const extra of ['/tmp', '/private/tmp', '/var/tmp']) {
    tmps.add(path.resolve(extra));
  }
  try {
    homes.add(fs.realpathSync(home));
  } catch {
    // каталог мог ещё не существовать
  }
  for (const tmp of [...tmps]) {
    try {
      tmps.add(fs.realpathSync(tmp));
    } catch {
      // ignore
    }
  }
  for (const h of homes) {
    for (const t of tmps) {
      if (h !== t && h.startsWith(t + path.sep)) return true;
    }
  }
  return false;
}

/** Создать каталог данных с правами 0700. */
export function ensureHome(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
}

/**
 * Атомарная запись: временный файл рядом, fsync, rename. Права всегда 0600.
 * При ошибке исходный файл не изменяется.
 */
export function writeFileAtomic(file, content, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
  try {
    fs.chmodSync(file, mode);
  } catch {
    // ignore
  }
}

export function loadConfig(home) {
  const file = configPath(home);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`Конфигурация не найдена в ${home}. Сначала выполните: byokdock init`);
    }
    throw new Error('Не удалось прочитать config.json');
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error('Файл config.json повреждён: некорректный JSON');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Файл config.json повреждён: ожидался объект');
  }
  if (typeof config.keyHash !== 'string' || typeof config.keySalt !== 'string' || !config.keyKdf || typeof config.keyKdf !== 'object') {
    throw new Error('Файл config.json повреждён: нет данных ключа хаба');
  }
  if (!config.providers || typeof config.providers !== 'object' || Array.isArray(config.providers)) {
    config.providers = {};
  }
  return config;
}

export function saveConfig(home, config) {
  writeFileAtomic(configPath(home), `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

/** Предупреждения о слишком широких правах (не меняем чужие файлы молча). */
export function permissionWarnings(home) {
  const warnings = [];
  const check = (target, label, recommended) => {
    try {
      const st = fs.statSync(target);
      const mode = st.mode & 0o777;
      if (mode & 0o077) {
        const actual = mode.toString(8).padStart(4, '0');
        warnings.push(`${label} ${target} имеет права ${actual}; рекомендуется chmod ${recommended} ${target}`);
      }
    } catch {
      // файла/каталога нет — предупреждать не о чем
    }
  };
  check(home, 'Каталог', '700');
  check(configPath(home), 'Файл', '600');
  check(vaultPath(home), 'Файл', '600');
  return warnings;
}
