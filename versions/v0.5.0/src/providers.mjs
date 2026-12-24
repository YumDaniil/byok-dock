export const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const ALIAS_HINT = 'Имя alias: строчные латинские буквы, цифры, «_» и «-», от 1 до 32 символов, первый символ — буква или цифра.';

export function validateAlias(alias) {
  if (typeof alias !== 'string' || !ALIAS_RE.test(alias)) {
    throw new Error(`Некорректное имя провайдера «${String(alias)}». ${ALIAS_HINT}`);
  }
  return alias;
}

/**
 * Проверить и нормализовать baseUrl: только http(s), без логина/пароля,
 * query и hash; хвостовые слэши убираются.
 */
export function normalizeBaseUrl(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('Не указан --base-url');
  }
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('baseUrl должен быть корректным http(s)-адресом, например https://api.deepseek.com/v1');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('baseUrl должен начинаться с http:// или https://');
  }
  if (url.username || url.password) {
    throw new Error('baseUrl не должен содержать логин или пароль');
  }
  if (url.search || url.hash) {
    throw new Error('baseUrl не должен содержать query-параметры или якорь');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

/** Список моделей из строки "m1,m2" или массива; пустой → null. */
export function parseModels(value) {
  if (value === undefined || value === null) return null;
  const parts = Array.isArray(value) ? value : String(value).split(',');
  const out = [];
  for (const part of parts) {
    const model = String(part).trim();
    if (!model) continue;
    if (!out.includes(model)) out.push(model);
  }
  return out.length > 0 ? out : null;
}

/** Маска ключа для вывода: никогда не показывает ключ целиком. */
export function maskSecret(secret) {
  if (typeof secret !== 'string' || secret.length === 0) return '—';
  if (secret.length <= 8) return '••••••••';
  return `${secret.slice(0, 3)}…${secret.slice(-3)}`;
}

/**
 * Разделить model на alias и модель по первому «/».
 * Модель может содержать вложенные «/» (например, alias/org/model).
 */
export function splitModel(value) {
  if (typeof value !== 'string') return null;
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) return null;
  return { alias: value.slice(0, slash), model: value.slice(slash + 1) };
}

/** Описание провайдера из конфига (без ключа). */
export function providerModelList(provider) {
  return Array.isArray(provider?.models) && provider.models.length > 0 ? provider.models : null;
}
