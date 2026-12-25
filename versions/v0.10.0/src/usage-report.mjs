/**
 * Аналитика usage-ledger (v0.10.0): диапазон, агрегация, отчёт для API/UI.
 * Только числа и подписи (id/метка ключа, устройство, модель); секретов нет.
 */

export const MAX_RANGE_DAYS = 366;

export class UsageReportError extends Error {
  constructor(message, code = 'USAGE_BAD_REQUEST', status = 400) {
    super(message);
    this.name = 'UsageReportError';
    this.code = code;
    this.status = status;
  }
}

function startOfLocalDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function addLocalDays(ms, days) {
  const d = new Date(ms);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

/**
 * Разобрать параметры /api/usage: preset=today|7d|30d|90d (по умолчанию 7d)
 * либо from/to (ISO). bucket=hour|day (по умолчанию: hour для диапазона ≤ 48 ч).
 */
export function parseUsageRange(searchParams, nowMs = Date.now()) {
  const get = (name) => {
    if (!searchParams) return null;
    if (typeof searchParams.get === 'function') return searchParams.get(name);
    return Object.hasOwn(searchParams, name) ? searchParams[name] : null;
  };
  const rawFrom = get('from');
  const rawTo = get('to');
  let preset = '7d';
  let fromMs;
  let toMs = nowMs;
  if (rawFrom || rawTo) {
    preset = 'custom';
    if (!rawFrom || !rawTo) {
      throw new UsageReportError('Для произвольного периода нужны оба параметра from и to (ISO)', 'USAGE_BAD_RANGE');
    }
    fromMs = Date.parse(rawFrom);
    toMs = Date.parse(rawTo);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
      throw new UsageReportError('Параметры from/to должны быть датами ISO', 'USAGE_BAD_RANGE');
    }
    if (fromMs > toMs) {
      throw new UsageReportError('Начало периода позже конца', 'USAGE_BAD_RANGE');
    }
    if (toMs - fromMs > MAX_RANGE_DAYS * 86_400_000) {
      throw new UsageReportError(`Период не больше ${MAX_RANGE_DAYS} дней`, 'USAGE_BAD_RANGE');
    }
  } else {
    const rawPreset = get('preset');
    preset = rawPreset && ['today', '7d', '30d', '90d'].includes(rawPreset) ? rawPreset : '7d';
    const todayStart = startOfLocalDay(nowMs);
    if (preset === 'today') fromMs = todayStart;
    else if (preset === '30d') fromMs = addLocalDays(todayStart, -29);
    else if (preset === '90d') fromMs = addLocalDays(todayStart, -89);
    else fromMs = addLocalDays(todayStart, -6);
  }
  const span = toMs - fromMs;
  const rawBucket = get('bucket');
  let bucket;
  if (rawBucket === 'hour' || rawBucket === 'day') bucket = rawBucket;
  else bucket = span <= 48 * 3_600_000 ? 'hour' : 'day';
  // Почасовые бакеты — только для коротких периодов (иначе ответ/серии огромны).
  if (bucket === 'hour' && span > 7 * 86_400_000) bucket = 'day';
  return {
    preset,
    fromMs,
    toMs,
    bucket,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
  };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function bucketStart(ms, bucket) {
  const d = new Date(ms);
  if (bucket === 'hour') d.setMinutes(0, 0, 0);
  else d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function nextBucketStart(startMs, bucket) {
  const d = new Date(startMs);
  if (bucket === 'hour') d.setHours(d.getHours() + 1);
  else d.setDate(d.getDate() + 1);
  return d.getTime();
}

function bucketLabel(startMs, bucket) {
  const d = new Date(startMs);
  const day = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  if (bucket === 'hour') return `${day} ${pad2(d.getHours())}:00`;
  return day;
}

function emptyTotals() {
  return {
    requests: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    estimated_requests: 0,
    estimated_tokens: 0,
    errors: 0,
  };
}

function addTo(agg, record) {
  agg.requests += 1;
  agg.prompt_tokens += record.prompt_tokens || 0;
  agg.completion_tokens += record.completion_tokens || 0;
  agg.total_tokens += record.total_tokens || 0;
  if (record.estimated) {
    agg.estimated_requests += 1;
    agg.estimated_tokens += record.total_tokens || 0;
  }
  if (record.status !== 'ok') agg.errors += 1;
}

function mergeTotals(target, source) {
  for (const key of Object.keys(target)) target[key] += source[key] || 0;
  return target;
}

function groupBy(records, keyOf, init) {
  const map = new Map();
  for (const record of records) {
    const key = keyOf(record);
    if (!map.has(key)) map.set(key, { ...init(record), ...emptyTotals(), lastUsedAt: null });
    const entry = map.get(key);
    addTo(entry, record);
    if (!entry.lastUsedAt || record.ts > entry.lastUsedAt) entry.lastUsedAt = record.ts;
  }
  return [...map.values()];
}

function byTotalDesc(a, b) {
  if (b.total_tokens !== a.total_tokens) return b.total_tokens - a.total_tokens;
  if (b.requests !== a.requests) return b.requests - a.requests;
  return String(a.keyId || a.model || a.provider || a.deviceId || '').localeCompare(String(b.keyId || b.model || b.provider || b.deviceId || ''));
}

export function buildSeries(records, fromMs, toMs, bucket) {
  const series = [];
  const index = new Map();
  let start = bucketStart(fromMs, bucket);
  let guard = 0;
  while (start <= toMs && guard < 1000) {
    const entry = { bucket: new Date(start).toISOString(), label: bucketLabel(start, bucket), ...emptyTotals() };
    index.set(start, entry);
    series.push(entry);
    start = nextBucketStart(start, bucket);
    guard += 1;
  }
  if (series.length === 0) return series;
  const firstStart = Date.parse(series[0].bucket);
  const lastStart = Date.parse(series[series.length - 1].bucket);
  for (const record of records) {
    const ts = Date.parse(record.ts);
    let key = bucketStart(ts, bucket);
    if (!index.has(key)) {
      // запись на границе/в будущем — кладём в ближайший существующий бакет
      key = ts < firstStart ? firstStart : lastStart;
    }
    const entry = index.get(key);
    if (entry) addTo(entry, record);
  }
  return series;
}

/**
 * Собрать отчёт /api/usage. records — уже отфильтрованные по диапазону.
 * keyMeta: { [keyId]: { label, type, deviceName, revoked } }
 */
export function buildUsageReport({
  records = [],
  keyMeta = {},
  limits = [],
  availableKeys = [],
  range,
  bucket = 'day',
  nowMs = Date.now(),
  teamName = null,
  canManageLimits = false,
} = {}) {
  const totals = emptyTotals();
  for (const record of records) addTo(totals, record);

  const series = buildSeries(records, range.fromMs, range.toMs, bucket);

  const byKey = groupBy(
    records,
    (record) => record.keyId || 'unknown',
    (record) => {
      const meta = keyMeta[record.keyId] || {};
      return {
        keyId: record.keyId || 'unknown',
        keyLabel: meta.label || record.keyLabel || null,
        keyType: meta.type || record.keyType || 'unknown',
        deviceName: meta.deviceName || record.deviceName || null,
      };
    },
  ).map((entry) => ({ ...entry, keyType: entry.keyType })).sort(byTotalDesc);

  const byDevice = groupBy(
    records,
    (record) => record.deviceId || '__none__',
    (record) => ({
      deviceId: record.deviceId || null,
      deviceName: record.deviceName || null,
      sharedKey: !record.deviceId,
    }),
  ).sort(byTotalDesc);

  const byTeam = groupBy(
    records,
    (record) => record.teamId || '__none__',
    (record) => ({ teamId: record.teamId || null, teamName: record.teamId ? teamName : null }),
  ).sort(byTotalDesc);

  const byModel = groupBy(
    records,
    (record) => `${record.provider || ''}::${record.model || ''}`,
    (record) => ({ provider: record.provider || null, alias: record.alias || null, model: record.model || null }),
  ).sort(byTotalDesc);

  const byProvider = groupBy(
    records,
    (record) => record.provider || '__none__',
    (record) => ({ provider: record.provider || null, alias: record.alias || null }),
  ).sort(byTotalDesc);

  const byStatus = groupBy(
    records,
    (record) => record.status || 'unknown',
    (record) => ({ status: record.status || 'unknown' }),
  ).sort((a, b) => b.requests - a.requests);

  return {
    generatedAt: new Date(nowMs).toISOString(),
    range: {
      preset: range.preset || 'custom',
      from: new Date(range.fromMs).toISOString(),
      to: new Date(range.toMs).toISOString(),
      bucket,
    },
    totals,
    series,
    byKey,
    byDevice,
    byTeam,
    byModel,
    byProvider,
    byStatus,
    limits,
    keys: availableKeys,
    capabilities: { canManageLimits: Boolean(canManageLimits) },
  };
}

export { mergeTotals };
