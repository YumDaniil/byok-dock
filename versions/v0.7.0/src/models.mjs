import { VERSION } from './config.mjs';

/** Режимы отображения моделей в /v1/models. */
export const DISPLAY_MODES = ['plain', 'prefix'];
export const DEFAULT_DISPLAY_MODE = 'plain';

const DEFAULT_MODELS_TIMEOUT_MS = 5_000;
const DEFAULT_CATALOG_TTL_MS = 30_000;

const NAME_WORDS = new Map([
  ['deepseek', 'DeepSeek'],
  ['openai', 'OpenAI'],
  ['anthropic', 'Anthropic'],
  ['claude', 'Claude'],
  ['gemini', 'Gemini'],
  ['google', 'Google'],
  ['qwen', 'Qwen'],
  ['llama', 'Llama'],
  ['meta', 'Meta'],
  ['mistral', 'Mistral'],
  ['commandcode', 'CommandCode'],
  ['glm', 'GLM'],
  ['gpt', 'GPT'],
  ['kimi', 'Kimi'],
  ['minimax', 'MiniMax'],
  ['grok', 'Grok'],
]);

function joinUrl(baseUrl, suffix) {
  return `${String(baseUrl).replace(/\/+$/, '')}${suffix}`;
}

/**
 * Человеческое название модели из её ID:
 *   deepseek/deepseek-v4.1-flash → DeepSeek V4.1 Flash
 *   org/model-x                  → Model X
 * Нужно только для режима prefix, когда провайдер не прислал name.
 */
export function humanizeModelName(id) {
  const raw = typeof id === 'string' ? id.trim() : '';
  if (!raw) return '';
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  const tokens = tail.split(/[-_\s]+/).filter(Boolean);
  if (tokens.length === 0) return raw;
  const words = tokens.map((token) => {
    const lower = token.toLowerCase();
    if (NAME_WORDS.has(lower)) return NAME_WORDS.get(lower);
    if (/^\d/.test(token)) return lower;
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  });
  return words.join(' ');
}

/** Разобрать model вида «[alias] Название». Возвращает null, если формат не подходит. */
export function parsePrefixedModel(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^\[([^\[\]]+)\]\s+(.+)$/.exec(trimmed);
  if (!match) return null;
  const alias = match[1].trim();
  const displayName = match[2].trim();
  if (!alias || !displayName) return null;
  return { alias, displayName };
}

/**
 * Собрать плоский каталог отображаемых ID.
 * groups: [{ alias, entries: [{ id, name }] }]
 * mode: 'plain' → alias/model, 'prefix' → [alias] Название.
 * Одинаковые отображаемые ID получают различитель « (2)», « (3)» и т. д.
 */
export function buildDisplayCatalog(groups, mode = DEFAULT_DISPLAY_MODE) {
  const out = [];
  const used = new Set();
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!group || typeof group.alias !== 'string' || !Array.isArray(group.entries)) continue;
    for (const entry of group.entries) {
      if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : humanizeModelName(entry.id);
      const base = mode === 'prefix' ? `[${group.alias}] ${name}` : `${group.alias}/${entry.id}`;
      let id = base;
      let n = 2;
      while (used.has(id)) {
        id = `${base} (${n})`;
        n += 1;
      }
      used.add(id);
      out.push({
        alias: group.alias,
        upstreamModel: entry.id,
        name,
        id,
      });
    }
  }
  return out;
}

/** Сгруппированные модели с обоими ID (plain и prefix) — для /api/models. */
export function decorateModelGroups(groups) {
  const plain = buildDisplayCatalog(groups, 'plain');
  const prefix = buildDisplayCatalog(groups, 'prefix');
  const keyOf = (entry) => `${entry.alias}\u0000${entry.upstreamModel}`;
  const plainByKey = new Map(plain.map((entry) => [keyOf(entry), entry]));
  const prefixByKey = new Map(prefix.map((entry) => [keyOf(entry), entry]));
  return (Array.isArray(groups) ? groups : []).map((group) => ({
    alias: group.alias,
    models: (Array.isArray(group.entries) ? group.entries : []).map((entry) => {
      const key = `${group.alias}\u0000${entry.id}`;
      const p = plainByKey.get(key);
      const f = prefixByKey.get(key);
      return {
        upstreamModel: entry.id,
        name: f ? f.name : humanizeModelName(entry.id),
        id: p ? p.id : `${group.alias}/${entry.id}`,
        displayId: f ? f.id : `[${group.alias}] ${humanizeModelName(entry.id)}`,
      };
    }),
  }));
}

function entryFromItem(item) {
  if (typeof item === 'string') {
    const id = item.trim();
    return id ? { id, name: null } : null;
  }
  if (!item || typeof item !== 'object') return null;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (!id) return null;
  const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : null;
  return { id, name };
}

function normalizeEntries(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const entry = entryFromItem(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

/**
 * Запросить GET /models у провайдера. Ошибки не бросаются: возвращается [],
 * как и в v0.1 (ошибка одного провайдера не должна ронять каталог).
 */
export async function fetchProviderModelEntries({
  baseUrl,
  key,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_MODELS_TIMEOUT_MS,
} = {}) {
  if (typeof baseUrl !== 'string' || !baseUrl || typeof key !== 'string' || !key) return [];
  if (typeof fetchImpl !== 'function') return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(joinUrl(baseUrl, '/models'), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        'User-Agent': `byokdock/${VERSION}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      try {
        await response.body?.cancel?.();
      } catch {
        // ignore
      }
      return [];
    }
    const json = await response.json();
    const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    return normalizeEntries(list);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Каталог моделей всех провайдеров с кэшем.
 * getConfig/getKeys читаются динамически — горячее добавление/удаление
 * провайдеров и смена режима видны без пересоздания прокси.
 */
export function createModelCatalog({
  getConfig,
  getKeys,
  fetchImpl = globalThis.fetch,
  modelsTimeoutMs = DEFAULT_MODELS_TIMEOUT_MS,
  ttlMs = DEFAULT_CATALOG_TTL_MS,
  now = () => Date.now(),
} = {}) {
  let cache = null;
  let builtAt = 0;
  let building = null;
  let buildingGeneration = -1;
  let generation = 0;

  async function build() {
    const config = typeof getConfig === 'function' ? getConfig() : null;
    const keys = typeof getKeys === 'function' ? getKeys() : {};
    const providers = config && config.providers && typeof config.providers === 'object' && !Array.isArray(config.providers)
      ? config.providers
      : {};
    const groups = [];
    for (const provider of Object.values(providers)) {
      if (!provider || typeof provider !== 'object') continue;
      if (typeof provider.alias !== 'string' || typeof provider.baseUrl !== 'string') continue;
      try {
        let entries;
        if (Array.isArray(provider.models) && provider.models.length > 0) {
          entries = normalizeEntries(provider.models);
          // В prefix-режиме человеческие названия берём из /models провайдера,
          // если он ответил; список моделей остаётся из config.
          if (config.modelDisplayMode === 'prefix') {
            const key = keys && Object.hasOwn(keys, provider.alias) ? keys[provider.alias] : null;
            if (typeof key === 'string' && key) {
              const upstream = await fetchProviderModelEntries({
                baseUrl: provider.baseUrl,
                key,
                fetchImpl,
                timeoutMs: modelsTimeoutMs,
              });
              const names = new Map(upstream.filter((entry) => entry.name).map((entry) => [entry.id, entry.name]));
              if (names.size > 0) {
                entries = entries.map((entry) => (names.has(entry.id) ? { ...entry, name: names.get(entry.id) } : entry));
              }
            }
          }
        } else {
          const key = keys && Object.hasOwn(keys, provider.alias) ? keys[provider.alias] : null;
          entries = typeof key === 'string' && key
            ? await fetchProviderModelEntries({
              baseUrl: provider.baseUrl,
              key,
              fetchImpl,
              timeoutMs: modelsTimeoutMs,
            })
            : [];
        }
        groups.push({ alias: provider.alias, entries });
      } catch {
        // повреждённая запись провайдера не должна ломать каталог
      }
    }
    return groups;
  }

  async function get({ fresh = false } = {}) {
    if (!fresh && cache && now() - builtAt < ttlMs) return cache;
    if (!building || buildingGeneration !== generation) {
      const startedGeneration = generation;
      const promise = build()
        .then((result) => {
          if (startedGeneration === generation) {
            cache = result;
            builtAt = now();
          }
          return result;
        })
        .finally(() => {
          if (building === promise) {
            building = null;
            buildingGeneration = -1;
          }
        });
      building = promise;
      buildingGeneration = startedGeneration;
    }
    return building;
  }

  function invalidate() {
    generation += 1;
    cache = null;
    builtAt = 0;
  }

  return { get, invalidate };
}
