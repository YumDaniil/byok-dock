import fs from 'node:fs';
import {
  configPath,
  vaultPath,
  loadConfig,
  saveConfig,
  writeFileAtomic,
} from './config.mjs';
import {
  VAULT_FORMAT_VERSION,
  readVaultFile,
  vaultKeys,
  writeVaultFile,
} from './vault.mjs';
import {
  validateAlias,
  normalizeBaseUrl,
  parseModels,
  maskSecret,
} from './providers.mjs';
import {
  DISPLAY_MODES,
  DEFAULT_DISPLAY_MODE,
  createModelCatalog,
} from './models.mjs';

const TYPE_BY_STATUS = {
  400: 'invalid_request_error',
  404: 'not_found_error',
  409: 'conflict_error',
  500: 'server_error',
  503: 'server_error',
};

export class RuntimeError extends Error {
  constructor(message, code = 'RUNTIME_ERROR', status = 400, type = null) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
    this.status = status;
    this.type = type || TYPE_BY_STATUS[status] || 'api_error';
  }
}

function readFileSnapshot(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function restoreSnapshot(file, snapshot) {
  try {
    if (snapshot === null) {
      try {
        fs.unlinkSync(file);
      } catch {
        // файла уже нет
      }
      return;
    }
    writeFileAtomic(file, snapshot, 0o600);
  } catch {
    // откат — последняя попытка; исходная ошибка важнее
  }
}

function fileStamp(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function isProviderRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.alias === 'string' && typeof value.baseUrl === 'string';
}

function validateModelsInput(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return parseModels(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== 'string') {
        throw new RuntimeError('Поле "models" должно быть списком строк или строкой через запятую', 'RUNTIME_BAD_MODELS', 400);
      }
    }
    return parseModels(value);
  }
  throw new RuntimeError('Поле "models" должно быть списком строк или строкой через запятую', 'RUNTIME_BAD_MODELS', 400);
}

/**
 * Runtime-состояние процесса serve: config, keys, vaultData и парольная
 * фраза в памяти (или vaultCodec для автоматического хранилища v2 без
 * пароля). Мутации пишут vault.enc и config.json атомарно и сразу видны
 * прокси (объекты config и keys остаются теми же ссылками).
 *
 * vaultCodec — опциональный объект { read(): data, write(data): void } для
 * автоматического хранилища (v2, мастер-ключ в ОС-хранилище): при его
 * наличии password не требуется, persist пишет через write(data), reload
 * читает через read(). Старый парольный режим (writeVaultFile/readVaultFile)
 * остаётся без изменений, если vaultCodec не передан.
 *
 * Если home и (password или vaultCodec) не переданы (например, в тестах с
 * готовым config/keys), runtime работает только на чтение: мутации
 * отклоняются с 503.
 */
export function createRuntime({
  home = null,
  password = null,
  vaultCodec = null,
  config = null,
  keys = null,
  vaultData = null,
  fetchImpl = globalThis.fetch,
  modelsTimeoutMs,
  catalogTtlMs,
  ttlMs,
} = {}) {
  const cfg = config && typeof config === 'object' && !Array.isArray(config)
    ? config
    : { providers: {} };
  if (!cfg.providers || typeof cfg.providers !== 'object' || Array.isArray(cfg.providers)) {
    cfg.providers = {};
  }
  const keyMap = keys && typeof keys === 'object' && !Array.isArray(keys) ? keys : {};
  const vd = vaultData && typeof vaultData === 'object' && !Array.isArray(vaultData)
    ? vaultData
    : { version: VAULT_FORMAT_VERSION, keys: keyMap };
  if (!vd.keys || typeof vd.keys !== 'object' || Array.isArray(vd.keys)) vd.keys = keyMap;
  // keys и vaultData.keys должны быть одним объектом, иначе мутации разойдутся.
  if (vd.keys !== keyMap) {
    for (const [alias, value] of Object.entries(vd.keys)) {
      if (!Object.hasOwn(keyMap, alias)) keyMap[alias] = value;
    }
    vd.keys = keyMap;
  }

  const hasVaultCodec = vaultCodec !== null && vaultCodec !== undefined;
  if (
    hasVaultCodec
    && (
      typeof vaultCodec !== 'object'
      || Array.isArray(vaultCodec)
      || typeof vaultCodec.read !== 'function'
      || typeof vaultCodec.write !== 'function'
    )
  ) {
    throw new TypeError('vaultCodec должен быть объектом с методами read() и write(data)');
  }
  const vaultCodecRead = hasVaultCodec ? vaultCodec.read.bind(vaultCodec) : null;
  const vaultCodecWrite = hasVaultCodec ? vaultCodec.write.bind(vaultCodec) : null;
  const canPersist = Boolean(
    typeof home === 'string'
    && home.length > 0
    && (hasVaultCodec || (typeof password === 'string' && password.length > 0)),
  );
  const catalog = createModelCatalog({
    getConfig: () => cfg,
    getKeys: () => keyMap,
    fetchImpl,
    modelsTimeoutMs,
    ttlMs: catalogTtlMs ?? ttlMs,
  });

  let lastStamp = canPersist
    ? `${fileStamp(configPath(home))}|${fileStamp(vaultPath(home))}`
    : 'memory';
  let revision = 0;

  function currentStamp() {
    return `${fileStamp(configPath(home))}|${fileStamp(vaultPath(home))}`;
  }

  function settings() {
    const mode = cfg.modelDisplayMode;
    return { modelDisplayMode: DISPLAY_MODES.includes(mode) ? mode : DEFAULT_DISPLAY_MODE };
  }

  function publicProvider(provider) {
    const alias = provider.alias;
    const hasKey = Object.hasOwn(keyMap, alias) && typeof keyMap[alias] === 'string' && keyMap[alias].length > 0;
    return {
      alias,
      baseUrl: provider.baseUrl,
      models: Array.isArray(provider.models) ? [...provider.models] : null,
      createdAt: typeof provider.createdAt === 'string' ? provider.createdAt : null,
      hasKey,
      keyMask: hasKey ? maskSecret(keyMap[alias]) : '—',
    };
  }

  function listProviders() {
    return Object.values(cfg.providers)
      .filter(isProviderRecord)
      .map(publicProvider);
  }

  function getProvider(alias) {
    const provider = Object.hasOwn(cfg.providers, alias) ? cfg.providers[alias] : null;
    return isProviderRecord(provider) ? publicProvider(provider) : null;
  }

  function persistBoth(nextConfig, nextVaultData) {
    if (!canPersist) {
      throw new RuntimeError(
        'Управление провайдерами недоступно: сервер запущен без каталога данных. Запустите byokdock serve.',
        'RUNTIME_READONLY',
        503,
      );
    }
    const cfgFile = configPath(home);
    const vaultFile = vaultPath(home);
    let oldConfig;
    let oldVault;
    try {
      oldConfig = readFileSnapshot(cfgFile);
      oldVault = readFileSnapshot(vaultFile);
    } catch {
      throw new RuntimeError('Не удалось прочитать файлы хранилища для сохранения', 'RUNTIME_WRITE_FAILED', 500);
    }
    try {
      if (hasVaultCodec) vaultCodecWrite(nextVaultData);
      else writeVaultFile(vaultFile, nextVaultData, password);
      saveConfig(home, nextConfig);
    } catch (err) {
      restoreSnapshot(vaultFile, oldVault);
      restoreSnapshot(cfgFile, oldConfig);
      throw new RuntimeError(
        `Не удалось сохранить изменения: ${err && err.code ? err.code : 'ошибка записи'}`,
        'RUNTIME_WRITE_FAILED',
        500,
      );
    }
    lastStamp = currentStamp();
  }

  function persistConfig(nextConfig) {
    if (!canPersist) {
      throw new RuntimeError(
        'Управление настройками недоступно: сервер запущен без каталога данных. Запустите byokdock serve.',
        'RUNTIME_READONLY',
        503,
      );
    }
    const cfgFile = configPath(home);
    let oldConfig;
    try {
      oldConfig = readFileSnapshot(cfgFile);
    } catch {
      throw new RuntimeError('Не удалось прочитать config.json для сохранения', 'RUNTIME_WRITE_FAILED', 500);
    }
    try {
      saveConfig(home, nextConfig);
    } catch (err) {
      restoreSnapshot(cfgFile, oldConfig);
      throw new RuntimeError(
        `Не удалось сохранить настройки: ${err && err.code ? err.code : 'ошибка записи'}`,
        'RUNTIME_WRITE_FAILED',
        500,
      );
    }
    lastStamp = currentStamp();
  }

  function addProvider(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new RuntimeError('Тело запроса должно быть JSON-объектом', 'RUNTIME_BAD_REQUEST', 400);
    }
    let alias;
    let baseUrl;
    try {
      alias = validateAlias(input.alias);
    } catch (err) {
      throw new RuntimeError(err.message, 'RUNTIME_BAD_ALIAS', 400);
    }
    if (typeof input.baseUrl !== 'string' || !input.baseUrl.trim()) {
      throw new RuntimeError('Не указан baseUrl', 'RUNTIME_BAD_BASE_URL', 400);
    }
    try {
      baseUrl = normalizeBaseUrl(input.baseUrl);
    } catch (err) {
      throw new RuntimeError(err.message, 'RUNTIME_BAD_BASE_URL', 400);
    }
    const models = validateModelsInput(input.models);
    const rawKey = input.apiKey;
    if (typeof rawKey !== 'string' || !rawKey.trim()) {
      throw new RuntimeError('API key не может быть пустым', 'RUNTIME_BAD_KEY', 400);
    }
    const apiKey = rawKey.trim();
    if (Object.hasOwn(cfg.providers, alias)) {
      throw new RuntimeError(
        `Провайдер «${alias}» уже есть. Сначала удалите его.`,
        'RUNTIME_CONFLICT',
        409,
      );
    }

    const provider = {
      alias,
      baseUrl,
      models,
      createdAt: new Date().toISOString(),
    };
    const nextKeys = { ...keyMap, [alias]: apiKey };
    const nextVaultData = {
      ...vd,
      version: vd.version || VAULT_FORMAT_VERSION,
      keys: nextKeys,
    };
    const nextConfig = {
      ...cfg,
      providers: { ...cfg.providers, [alias]: provider },
    };
    persistBoth(nextConfig, nextVaultData);

    // Память меняем только после успешной записи обоих файлов.
    cfg.providers[alias] = provider;
    keyMap[alias] = apiKey;
    vd.keys = keyMap;
    revision += 1;
    catalog.invalidate();
    return publicProvider(provider);
  }

  function removeProvider(aliasInput) {
    let alias;
    try {
      alias = validateAlias(aliasInput);
    } catch (err) {
      throw new RuntimeError(err.message, 'RUNTIME_BAD_ALIAS', 400);
    }
    if (!Object.hasOwn(cfg.providers, alias)) {
      throw new RuntimeError(`Провайдер «${alias}» не найден`, 'RUNTIME_NOT_FOUND', 404);
    }
    const nextProviders = { ...cfg.providers };
    delete nextProviders[alias];
    const nextKeys = { ...keyMap };
    delete nextKeys[alias];
    const nextVaultData = {
      ...vd,
      version: vd.version || VAULT_FORMAT_VERSION,
      keys: nextKeys,
    };
    const nextConfig = { ...cfg, providers: nextProviders };
    persistBoth(nextConfig, nextVaultData);

    delete cfg.providers[alias];
    delete keyMap[alias];
    vd.keys = keyMap;
    revision += 1;
    catalog.invalidate();
    return { alias };
  }

  function setSettings(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new RuntimeError('Тело запроса должно быть JSON-объектом', 'RUNTIME_BAD_REQUEST', 400);
    }
    if (!Object.hasOwn(patch, 'modelDisplayMode')) {
      throw new RuntimeError('Не указана настройка modelDisplayMode (plain или prefix)', 'RUNTIME_BAD_SETTINGS', 400);
    }
    const mode = patch.modelDisplayMode;
    if (!DISPLAY_MODES.includes(mode)) {
      throw new RuntimeError('modelDisplayMode должен быть "plain" или "prefix"', 'RUNTIME_BAD_SETTINGS', 400);
    }
    if (settings().modelDisplayMode === mode && cfg.modelDisplayMode === mode) {
      return settings();
    }
    const nextConfig = { ...cfg, modelDisplayMode: mode };
    persistConfig(nextConfig);
    cfg.modelDisplayMode = mode;
    revision += 1;
    catalog.invalidate();
    return settings();
  }

  async function providerModelEntries(aliasInput) {
    let alias;
    try {
      alias = validateAlias(aliasInput);
    } catch (err) {
      throw new RuntimeError(err.message, 'RUNTIME_BAD_ALIAS', 400);
    }
    if (!Object.hasOwn(cfg.providers, alias)) {
      throw new RuntimeError(`Провайдер «${alias}» не найден`, 'RUNTIME_NOT_FOUND', 404);
    }
    const groups = await catalog.get();
    const group = groups.find((item) => item.alias === alias);
    return group ? group.entries.map((entry) => ({ ...entry })) : [];
  }

  /** Список ID моделей alias (из config или upstream). */
  async function providerModels(aliasInput) {
    const entries = await providerModelEntries(aliasInput);
    return entries.map((entry) => entry.id);
  }

  /** Кандидаты для hermes-sync: провайдеры с ключом и их модели. */
  async function hermesProviders() {
    const out = [];
    for (const provider of listProviders()) {
      if (!provider.hasKey) continue;
      let models = [];
      try {
        models = await providerModels(provider.alias);
      } catch {
        models = [];
      }
      out.push({ alias: provider.alias, models });
    }
    return out;
  }

  /**
   * Подхватить изменения config.json/vault.enc, сделанные извне (CLI
   * provider add/remove при запущенном serve). Ошибки чтения не ломают
   * текущее состояние — остаёмся на прежней памяти.
   */
  function refresh() {
    if (!canPersist) return false;
    let stamp;
    try {
      stamp = currentStamp();
    } catch {
      return false;
    }
    if (stamp === lastStamp) return false;
    try {
      const freshConfig = loadConfig(home);
      const freshData = hasVaultCodec
        ? vaultCodecRead()
        : readVaultFile(vaultPath(home), password);
      const freshKeys = vaultKeys(freshData);
      for (const key of Object.keys(cfg)) delete cfg[key];
      Object.assign(cfg, freshConfig);
      if (!cfg.providers || typeof cfg.providers !== 'object' || Array.isArray(cfg.providers)) cfg.providers = {};
      for (const key of Object.keys(keyMap)) delete keyMap[key];
      Object.assign(keyMap, freshKeys);
      for (const key of Object.keys(vd)) delete vd[key];
      Object.assign(vd, freshData, { keys: keyMap });
      lastStamp = stamp;
      revision += 1;
      catalog.invalidate();
      return true;
    } catch {
      return false;
    }
  }

  return {
    get config() {
      return cfg;
    },
    get keys() {
      return keyMap;
    },
    get vaultData() {
      return vd;
    },
    get revision() {
      return revision;
    },
    get canPersist() {
      return canPersist;
    },
    catalog,
    listProviders,
    getProvider,
    addProvider,
    removeProvider,
    setSettings,
    getSettings: settings,
    providerModels,
    providerModelEntries,
    hermesProviders,
    refresh,
  };
}
