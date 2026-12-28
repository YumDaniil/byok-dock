/**
 * Публичная аналитика профиля (v0.11.0) — только opt-in.
 *
 * Строится из usage-ledger и содержит только агрегаты: число запросов,
 * токены, модели, провайдеры и даты. Ни промптов/ответов, ни ключей, ни
 * keyId/масок, ни логина аккаунта сюда не попадают.
 */

export const PUBLIC_ANALYTICS_PERIOD_DAYS = 30;

function number(value) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function recordTime(record) {
  const ms = Date.parse(record && record.ts ? record.ts : '');
  return Number.isFinite(ms) ? ms : null;
}

function topList(map, keyName, limit = 20) {
  return [...map.values()]
    .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.requests - a.requests) || String(a[keyName]).localeCompare(String(b[keyName])))
    .slice(0, limit);
}

export function buildPublicAnalytics({
  records = [],
  account = {},
  settings = {},
  nowMs = Date.now(),
  periodDays = PUBLIC_ANALYTICS_PERIOD_DAYS,
} = {}) {
  if (!settings || settings.enabled !== true) return null;
  const days = Number.isInteger(periodDays) && periodDays >= 1 && periodDays <= 366
    ? periodDays
    : PUBLIC_ANALYTICS_PERIOD_DAYS;
  const toMs = nowMs;
  const fromMs = nowMs - days * 24 * 60 * 60 * 1000;
  const include = settings.include && typeof settings.include === 'object' ? settings.include : {};
  const totals = { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0 };
  const models = new Map();
  const providers = new Map();
  const byDay = new Map();

  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== 'object') continue;
    const ts = recordTime(record);
    if (ts === null || ts < fromMs || ts > toMs) continue;
    const total = number(record.total_tokens);
    totals.requests += 1;
    totals.promptTokens += number(record.prompt_tokens);
    totals.completionTokens += number(record.completion_tokens);
    totals.totalTokens += total;
    if (record.status && record.status !== 'ok') totals.errors += 1;

    const model = typeof record.model === 'string' && record.model.trim() ? record.model.trim().slice(0, 120) : 'unknown';
    const modelEntry = models.get(model) || { model, requests: 0, totalTokens: 0 };
    modelEntry.requests += 1;
    modelEntry.totalTokens += total;
    models.set(model, modelEntry);

    const provider = typeof record.provider === 'string' && record.provider.trim() ? record.provider.trim().slice(0, 64) : 'unknown';
    const providerEntry = providers.get(provider) || { provider, requests: 0, totalTokens: 0 };
    providerEntry.requests += 1;
    providerEntry.totalTokens += total;
    providers.set(provider, providerEntry);

    const date = new Date(ts).toISOString().slice(0, 10);
    const dayEntry = byDay.get(date) || { date, requests: 0, totalTokens: 0 };
    dayEntry.requests += 1;
    dayEntry.totalTokens += total;
    byDay.set(date, dayEntry);
  }

  const name = typeof account.displayName === 'string' ? account.displayName.trim().slice(0, 48) : '';
  const snapshot = {
    slug: settings.slug || null,
    label: name || 'BYOK Dock',
    generatedAt: new Date(nowMs).toISOString(),
    periodDays: days,
    include: {
      models: include.models !== false,
      providers: include.providers !== false,
      days: include.days !== false,
    },
    totals,
  };
  if (include.models !== false) snapshot.byModel = topList(models, 'model');
  if (include.providers !== false) snapshot.byProvider = topList(providers, 'provider');
  if (include.days !== false) {
    snapshot.byDay = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
  }
  return snapshot;
}
