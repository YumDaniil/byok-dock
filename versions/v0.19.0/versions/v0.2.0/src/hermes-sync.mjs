import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DEFAULT_PORT, writeFileAtomic } from './config.mjs';
import { validateAlias } from './providers.mjs';

export const MANAGED_PREFIX = 'byok-dock-';
export const HUB_KEY_ENV = 'BYOKDOCK_HUB_KEY';

export class HermesSyncError extends Error {
  constructor(message, code = 'HERMES_ERROR', status = 400, extra = {}) {
    super(message);
    this.name = 'HermesSyncError';
    this.code = code;
    this.status = status;
    this.type = status >= 500 ? 'server_error' : 'invalid_request_error';
    this.fragment = typeof extra.fragment === 'string' ? extra.fragment : null;
  }
}

export function resolveHermesHome(hermesHome, env = process.env) {
  if (typeof hermesHome === 'string' && hermesHome.trim()) return path.resolve(hermesHome);
  if (env && env.HERMES_HOME && String(env.HERMES_HOME).trim()) {
    return path.resolve(String(env.HERMES_HOME));
  }
  return path.join(os.homedir(), '.hermes');
}

export function hermesConfigPath(hermesHome, env = process.env) {
  return path.join(resolveHermesHome(hermesHome, env), 'config.yaml');
}

export function hermesEnvPath(hermesHome, env = process.env) {
  return path.join(resolveHermesHome(hermesHome, env), '.env');
}

export function providerKeyForAlias(alias) {
  return `${MANAGED_PREFIX}${alias}`;
}

export function providerNameForAlias(alias) {
  return `BYOK Dock — ${alias}`;
}

/** Собрать запись провайдера Hermes для одного alias. */
export function buildProviderEntry({
  alias,
  models,
  port = DEFAULT_PORT,
  keyEnv = HUB_KEY_ENV,
} = {}) {
  let validAlias;
  try {
    validAlias = validateAlias(alias);
  } catch (err) {
    throw new HermesSyncError(err.message, 'HERMES_BAD_ALIAS', 400);
  }
  const list = [];
  for (const item of Array.isArray(models) ? models : []) {
    if (typeof item !== 'string') continue;
    const model = item.trim();
    if (!model) continue;
    if (/[\r\n\t\0]/.test(model)) {
      throw new HermesSyncError(`Некорректное имя модели для alias «${validAlias}»`, 'HERMES_BAD_MODELS', 400);
    }
    if (!list.includes(model)) list.push(model);
  }
  if (list.length === 0) {
    throw new HermesSyncError(
      `Для провайдера «${validAlias}» не удалось определить список моделей`,
      'HERMES_NO_MODELS',
      400,
    );
  }
  return {
    key: providerKeyForAlias(validAlias),
    alias: validAlias,
    name: providerNameForAlias(validAlias),
    baseUrl: `http://127.0.0.1:${port}/p/${validAlias}/v1`,
    model: list[0],
    models: list,
    keyEnv,
  };
}

function buildEntries(providers, { port, keyEnv } = {}) {
  const list = [];
  const seen = new Set();
  for (const item of Array.isArray(providers) ? providers : []) {
    if (!item || typeof item !== 'object') continue;
    const entry = buildProviderEntry({
      alias: item.alias,
      models: item.models,
      port: port ?? item.port,
      keyEnv,
    });
    if (seen.has(entry.key)) {
      throw new HermesSyncError(`Alias «${entry.alias}» указан дважды`, 'HERMES_DUPLICATE_ALIAS', 400);
    }
    seen.add(entry.key);
    list.push(entry);
  }
  return list;
}

const YAML_PLAIN_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_./-]*$/;
const YAML_RESERVED = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', '~']);
const YAML_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function yamlKey(value) {
  const text = String(value);
  if (YAML_PLAIN_KEY_RE.test(text) && !YAML_RESERVED.has(text.toLowerCase()) && !YAML_NUMBER_RE.test(text)) {
    return text;
  }
  return `'${text.replace(/'/g, "''")}'`;
}

function yamlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function renderProviderEntry(entry, indent = 2) {
  const pad = ' '.repeat(indent);
  const inner = `${pad}  `;
  const lines = [
    `${pad}${yamlKey(entry.key)}:`,
    `${inner}name: ${yamlString(entry.name)}`,
    `${inner}base_url: ${yamlString(entry.baseUrl)}`,
    `${inner}model: ${yamlString(entry.model)}`,
    `${inner}discover_models: true`,
    `${inner}models:`,
  ];
  for (const model of entry.models) {
    lines.push(`${inner}  ${yamlKey(model)}: {}`);
  }
  lines.push(`${inner}key_env: ${yamlString(entry.keyEnv)}`);
  return lines;
}

function renderFragment(entries) {
  const lines = ['providers:'];
  for (const entry of entries) lines.push(...renderProviderEntry(entry, 2));
  return `${lines.join('\n')}\n`;
}

function countIndent(line) {
  let n = 0;
  while (n < line.length && line[n] === ' ') n += 1;
  return n;
}

function isBlank(line) {
  return line.trim() === '';
}

function isComment(line) {
  return line.trim().startsWith('#');
}

/**
 * Разобрать только секцию providers: верхнего уровня. Полноценный YAML не
 * парсим; всё, что не похоже на обычную mapping-запись Hermes, отклоняем,
 * чтобы не испортить конфиг. Возвращает границы блоков провайдеров.
 */
function analyzeConfigText(rawText) {
  let text = rawText;
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  if (typeof text !== 'string' || !text.trim()) {
    throw new HermesSyncError('Файл config.yaml пуст или не является конфигурацией Hermes', 'HERMES_UNSUPPORTED', 400);
  }
  const lines = text.split('\n');
  const firstContent = lines.find((line) => !isBlank(line) && !isComment(line));
  if (firstContent === undefined) {
    throw new HermesSyncError('Файл config.yaml пуст или не является конфигурацией Hermes', 'HERMES_UNSUPPORTED', 400);
  }
  if (!/^(?:---\s*|[^\s#][^:]*\s*:)/.test(firstContent)) {
    throw new HermesSyncError(
      'Файл config.yaml не похож на конфигурацию Hermes: ожидалась mapping-структура верхнего уровня',
      'HERMES_UNSUPPORTED',
      400,
    );
  }

  const headerIndexes = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^providers\s*:/.test(lines[i])) headerIndexes.push(i);
  }
  if (headerIndexes.length > 1) {
    throw new HermesSyncError('Файл config.yaml содержит несколько секций providers — не рискую менять', 'HERMES_UNSUPPORTED', 400);
  }

  if (headerIndexes.length === 0) {
    return {
      text,
      lines,
      headerIndex: -1,
      blockEnd: lines.length,
      contentStart: lines.length,
      minIndent: 2,
      entries: [],
      inlineEmpty: false,
    };
  }

  const headerIndex = headerIndexes[0];
  const headerMatch = /^providers\s*:(.*)$/.exec(lines[headerIndex]);
  const headerRest = headerMatch ? headerMatch[1].replace(/#.*$/, '').trim() : '';
  let inlineEmpty = false;
  if (headerRest === '{}') inlineEmpty = true;
  else if (headerRest !== '') {
    throw new HermesSyncError(
      'Секция providers записана в нестандартном виде (ожидался YAML-блок) — не рискую менять',
      'HERMES_UNSUPPORTED',
      400,
    );
  }

  let blockEnd = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (isBlank(line) || isComment(line)) continue;
    if (!/^\s/.test(line)) {
      blockEnd = i;
      break;
    }
  }

  let minIndent = null;
  for (let i = headerIndex + 1; i < blockEnd; i += 1) {
    const line = lines[i];
    if (isBlank(line)) continue;
    if (line.startsWith('\t') || /^ +\t/.test(line)) {
      throw new HermesSyncError('Секция providers содержит табуляцию в отступах — YAML ненадёжен', 'HERMES_UNSUPPORTED', 400);
    }
    if (isComment(line)) continue;
    const indent = countIndent(line);
    if (indent === 0) continue;
    if (minIndent === null || indent < minIndent) minIndent = indent;
  }
  if (minIndent === null) minIndent = 2;

  const entries = [];
  const seenKeys = new Set();
  for (let i = headerIndex + 1; i < blockEnd; i += 1) {
    const line = lines[i];
    if (isBlank(line) || isComment(line)) continue;
    if (countIndent(line) !== minIndent) continue;
    const match = /^( +)(?:'((?:[^']|'')+)'|"((?:[^"\\]|\\.)+)"|([^\s:#][^:]*?))\s*:\s*(.*)$/.exec(line);
    if (!match) {
      throw new HermesSyncError(
        'Секция providers не является обычным mapping-блоком провайдеров — не рискую менять',
        'HERMES_UNSUPPORTED',
        400,
      );
    }
    let key;
    if (match[2] !== undefined) key = match[2].replace(/''/g, "'");
    else if (match[3] !== undefined) key = match[3];
    else key = match[4].trim();
    key = key.trim();
    if (!key) {
      throw new HermesSyncError('В секции providers найден ключ пустого провайдера', 'HERMES_UNSUPPORTED', 400);
    }
    if (seenKeys.has(key)) {
      throw new HermesSyncError(`В секции providers провайдер «${key}» указан дважды`, 'HERMES_UNSUPPORTED', 400);
    }
    seenKeys.add(key);

    let end = i + 1;
    while (end < blockEnd) {
      const next = lines[end];
      if (isBlank(next)) {
        end += 1;
        continue;
      }
      if (countIndent(next) <= minIndent) break;
      end += 1;
    }
    while (end > i + 1 && isBlank(lines[end - 1])) end -= 1;
    entries.push({
      key,
      start: i,
      end,
      text: lines.slice(i, end).join('\n'),
    });
    i = end - 1;
  }

  return {
    text,
    lines,
    headerIndex,
    blockEnd,
    contentStart: headerIndex + 1,
    minIndent,
    entries,
    inlineEmpty,
  };
}

function rewriteProvidersSection(parsed, removeKeys, appendEntries) {
  const { lines, headerIndex, blockEnd, entries, minIndent, inlineEmpty } = parsed;
  const out = lines.slice(0, headerIndex);
  out.push(inlineEmpty ? 'providers:' : lines[headerIndex]);
  const contentStart = headerIndex + 1;
  let cursor = contentStart;
  for (const entry of entries) {
    if (entry.start < cursor) continue;
    out.push(...lines.slice(cursor, entry.start));
    if (!removeKeys.has(entry.key)) out.push(...lines.slice(entry.start, entry.end));
    cursor = entry.end;
  }
  out.push(...lines.slice(cursor, blockEnd));
  for (const entry of appendEntries) out.push(...renderProviderEntry(entry, minIndent));
  out.push(...lines.slice(blockEnd));
  return out.join('\n');
}

function appendProvidersSection(text, appendEntries) {
  const base = text.endsWith('\n') ? text : `${text}\n`;
  const lines = ['providers:'];
  for (const entry of appendEntries) lines.push(...renderProviderEntry(entry, 2));
  return `${base}${lines.join('\n')}\n`;
}

function providerMeta(entry, action) {
  return {
    alias: entry.alias,
    name: entry.name,
    key: entry.key,
    action,
    baseUrl: entry.baseUrl,
    model: entry.model,
    models: [...entry.models],
    keyEnv: entry.keyEnv,
  };
}

/**
 * Посчитать изменения для config.yaml, не записывая файл.
 * Возвращает { text, changed, actions, stale, entries, parsed }.
 */
function applyPlan(text, desiredEntries, { prune = false } = {}) {
  const parsed = analyzeConfigText(text);
  const desiredByKey = new Map(desiredEntries.map((entry) => [entry.key, entry]));
  const existingByKey = new Map(parsed.entries.map((entry) => [entry.key, entry]));
  const removeKeys = new Set();
  const appendEntries = [];
  const actions = [];
  const stale = [];

  for (const desired of desiredEntries) {
    const existing = existingByKey.get(desired.key);
    const rendered = renderProviderEntry(desired, parsed.minIndent).join('\n');
    if (!existing) {
      appendEntries.push(desired);
      actions.push(providerMeta(desired, 'create'));
      continue;
    }
    if (existing.text.trim() === rendered.trim()) {
      actions.push(providerMeta(desired, 'unchanged'));
      continue;
    }
    removeKeys.add(desired.key);
    appendEntries.push(desired);
    actions.push(providerMeta(desired, 'update'));
  }

  for (const existing of parsed.entries) {
    if (!existing.key.startsWith(MANAGED_PREFIX)) continue;
    if (desiredByKey.has(existing.key)) continue;
    const alias = existing.key.slice(MANAGED_PREFIX.length);
    if (prune) {
      removeKeys.add(existing.key);
      stale.push({ alias, name: existing.key, action: 'prune' });
    } else {
      stale.push({ alias, name: existing.key, action: 'keep' });
    }
  }

  let nextText = parsed.text;
  if (parsed.headerIndex === -1) {
    if (appendEntries.length > 0) nextText = appendProvidersSection(parsed.text, appendEntries);
  } else if (removeKeys.size > 0 || appendEntries.length > 0) {
    nextText = rewriteProvidersSection(parsed, removeKeys, appendEntries);
  }

  return {
    text: nextText,
    changed: nextText !== parsed.text,
    actions,
    stale,
    parsed,
    entries: desiredEntries,
  };
}

function formatStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function backupConfigFile(configFile, now = new Date()) {
  const base = `${configFile}.bak-${formatStamp(now)}`;
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const candidate = attempt === 1 ? base : `${base}-${attempt}`;
    try {
      fs.copyFileSync(configFile, candidate, fs.constants.COPYFILE_EXCL);
      try {
        fs.chmodSync(candidate, 0o600);
      } catch {
        // не критично
      }
      return candidate;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error('слишком много резервных копий за одну секунду');
}

/** Прочитать значение переменной из .env Hermes (без побочных эффектов). */
export function readHermesEnvValue(hermesHome, name = HUB_KEY_ENV, env = process.env) {
  const file = hermesEnvPath(hermesHome, env);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  return readEnvTextValue(text, name);
}

function readEnvTextValue(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*(?:export\\s+)?${escaped}\\s*=\\s*(.*)$`);
  let value = null;
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const match = re.exec(line);
    if (!match) continue;
    let raw = match[1].trim();
    if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) {
      raw = raw.slice(1, -1);
    }
    value = raw;
  }
  return value;
}

function updateEnvText(text, name, value) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^(\\s*(?:export\\s+)?)${escaped}\\s*=`);
  const lines = String(text || '').split('\n');
  let replaced = false;
  const out = [];
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    const match = re.exec(line);
    if (match) {
      if (!replaced) {
        out.push(`${match[1]}${name}=${value}`);
        replaced = true;
      }
      continue;
    }
    out.push(line);
  }
  let next = out.join('\n');
  if (!replaced) {
    if (next.length > 0 && !next.endsWith('\n')) next += '\n';
    next += `${name}=${value}\n`;
  } else if (!next.endsWith('\n') && text.endsWith('\n')) {
    next += '\n';
  }
  return next;
}

function writeEnvFile(envFile, content) {
  let mode = 0o600;
  try {
    mode = fs.statSync(envFile).mode & 0o777;
  } catch {
    // нового файла будет 0600
  }
  if (mode & 0o077) mode = 0o600;
  writeFileAtomic(envFile, content, mode);
}

/**
 * Предпросмотр hermes-sync: что будет добавлено/обновлено/удалено.
 * Ничего не пишет.
 */
export function previewHermesSync({
  providers = [],
  hermesHome,
  prune = false,
  port = DEFAULT_PORT,
  keyEnv = HUB_KEY_ENV,
} = {}) {
  const home = resolveHermesHome(hermesHome);
  const configFile = path.join(home, 'config.yaml');
  let entries;
  try {
    entries = buildEntries(providers, { port, keyEnv });
  } catch (err) {
    if (err instanceof HermesSyncError) throw err;
    throw new HermesSyncError(err.message || 'Не удалось собрать провайдеров Hermes', 'HERMES_ERROR', 400);
  }
  const fragment = renderFragment(entries);
  if (!fs.existsSync(configFile)) {
    return {
      available: false,
      configPath: configFile,
      changed: false,
      prune: Boolean(prune),
      providers: entries.map((entry) => providerMeta(entry, 'create')),
      stale: [],
      fragment,
      error: `Файл Hermes не найден: ${configFile}`,
    };
  }
  let text;
  try {
    text = fs.readFileSync(configFile, 'utf8');
  } catch {
    throw new HermesSyncError('Не удалось прочитать config.yaml Hermes', 'HERMES_READ_FAILED', 500);
  }
  try {
    const plan = applyPlan(text, entries, { prune });
    return {
      available: true,
      configPath: configFile,
      changed: plan.changed,
      prune: Boolean(prune),
      providers: plan.actions,
      stale: plan.stale,
      fragment: plan.changed ? fragment : null,
    };
  } catch (err) {
    if (err instanceof HermesSyncError) {
      return {
        available: true,
        configPath: configFile,
        changed: false,
        prune: Boolean(prune),
        providers: entries.map((entry) => providerMeta(entry, 'create')),
        stale: [],
        fragment,
        error: err.message,
      };
    }
    throw err;
  }
}

/**
 * Синхронизировать провайдеров Hermes. Перед изменением config.yaml делает
 * резервную копию; при любой ошибке config.yaml остаётся прежним (или
 * восстанавливается из снимка в памяти). Ключи провайдеров в Hermes не
 * попадают — только имя переменной key_env и ключ хаба в .env.
 */
export function syncHermes({
  providers = [],
  hermesHome,
  prune = false,
  hubKey,
  verifyHubKey,
  port = DEFAULT_PORT,
  keyEnv = HUB_KEY_ENV,
  now = new Date(),
} = {}) {
  const home = resolveHermesHome(hermesHome);
  const configFile = path.join(home, 'config.yaml');
  const entries = buildEntries(providers, { port, keyEnv });
  const fragment = renderFragment(entries);
  if (!fs.existsSync(configFile)) {
    throw new HermesSyncError(
      `Hermes не найден: нет файла ${configFile}. Ничего не изменено. Добавьте провайдеров вручную:\n${fragment}`,
      'HERMES_NOT_FOUND',
      400,
      { fragment },
    );
  }
  let oldText;
  try {
    oldText = fs.readFileSync(configFile, 'utf8');
  } catch {
    throw new HermesSyncError('Не удалось прочитать config.yaml Hermes. Ничего не изменено.', 'HERMES_READ_FAILED', 500, { fragment });
  }
  let plan;
  try {
    plan = applyPlan(oldText, entries, { prune });
  } catch (err) {
    if (err instanceof HermesSyncError) {
      err.fragment = fragment;
      err.message = `${err.message}. Ничего не изменено. Готовый фрагмент для ручного добавления:\n${fragment}`;
    }
    throw err;
  }

  const needsHubKey = entries.length > 0;
  let cleanHubKey = null;
  if (needsHubKey) {
    if (typeof hubKey !== 'string' || !hubKey.trim()) {
      throw new HermesSyncError('Не передан ключ хаба для .env Hermes. Ничего не изменено.', 'HERMES_BAD_KEY', 400, { fragment });
    }
    cleanHubKey = hubKey.trim();
    if (typeof verifyHubKey === 'function' && !verifyHubKey(cleanHubKey)) {
      throw new HermesSyncError('Ключ хаба не подходит к текущему config.json. Ничего не изменено.', 'HERMES_BAD_KEY', 400, { fragment });
    }
    if (/[\r\n\0]/.test(cleanHubKey)) {
      throw new HermesSyncError('Ключ хаба содержит недопустимые символы', 'HERMES_BAD_KEY', 400, { fragment });
    }
  }

  const envFile = path.join(home, '.env');
  let oldEnvText = '';
  let envExists = false;
  try {
    oldEnvText = fs.readFileSync(envFile, 'utf8');
    envExists = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw new HermesSyncError('Не удалось прочитать .env Hermes. Ничего не изменено.', 'HERMES_READ_FAILED', 500, { fragment });
    }
  }
  const nextEnvText = needsHubKey ? updateEnvText(oldEnvText, keyEnv, cleanHubKey) : oldEnvText;
  const envNeedsWrite = needsHubKey && nextEnvText !== oldEnvText;

  let backupPath = null;
  let configWritten = false;
  let envWritten = false;
  let configMode = 0o600;
  try {
    configMode = fs.statSync(configFile).mode & 0o777;
  } catch {
    // оставим 0600
  }
  if (configMode & 0o077) configMode = 0o600;

  if (plan.changed) {
    try {
      backupPath = backupConfigFile(configFile, now);
    } catch {
      throw new HermesSyncError('Не удалось создать резервную копию config.yaml. Ничего не изменено.', 'HERMES_BACKUP_FAILED', 500, { fragment });
    }
  }

  if (envNeedsWrite) {
    try {
      writeEnvFile(envFile, nextEnvText);
      envWritten = true;
    } catch {
      throw new HermesSyncError('Не удалось записать .env Hermes. config.yaml не изменён.', 'HERMES_WRITE_FAILED', 500, { fragment });
    }
  }

  if (plan.changed) {
    try {
      writeFileAtomic(configFile, plan.text, configMode);
      configWritten = true;
    } catch {
      if (envWritten) {
        try {
          if (envExists) writeEnvFile(envFile, oldEnvText);
          else fs.unlinkSync(envFile);
        } catch {
          // не смогли откатить .env — config.yaml всё равно не изменён
        }
      }
      throw new HermesSyncError('Не удалось записать config.yaml Hermes. Конфиг не изменён.', 'HERMES_WRITE_FAILED', 500, { fragment });
    }
  }

  const added = plan.actions.filter((item) => item.action === 'create').map((item) => item.key);
  const updated = plan.actions.filter((item) => item.action === 'update').map((item) => item.key);
  const unchanged = plan.actions.filter((item) => item.action === 'unchanged').map((item) => item.key);
  const pruned = plan.stale.filter((item) => item.action === 'prune').map((item) => item.name);
  const kept = plan.stale.filter((item) => item.action === 'keep').map((item) => item.name);

  return {
    ok: true,
    changed: configWritten,
    backup: backupPath,
    configPath: configFile,
    envPath: envFile,
    envUpdated: envWritten,
    prune: Boolean(prune),
    added,
    updated,
    unchanged,
    pruned,
    kept,
    providers: plan.actions.map((item) => ({
      alias: item.alias,
      name: item.name,
      key: item.key,
      action: item.action,
      baseUrl: item.baseUrl,
      model: item.model,
      models: item.models,
      keyEnv: item.keyEnv,
    })),
  };
}

/** Короткий статус Hermes для /api/summary. */
export function hermesStatus({ aliases = [], hermesHome } = {}) {
  const home = resolveHermesHome(hermesHome);
  const configFile = path.join(home, 'config.yaml');
  let available = false;
  let managed = [];
  try {
    const text = fs.readFileSync(configFile, 'utf8');
    available = true;
    try {
      const parsed = analyzeConfigText(text);
      managed = parsed.entries.filter((entry) => entry.key.startsWith(MANAGED_PREFIX)).map((entry) => entry.key);
    } catch {
      managed = [];
    }
  } catch {
    available = false;
  }
  const desired = aliases.map(providerKeyForAlias);
  const synced = available && desired.length > 0 && desired.every((name) => managed.includes(name));
  return { available, configPath: configFile, managed, synced };
}

export { readEnvTextValue };
