import crypto from 'node:crypto';
import { UsageLedger } from './usage-ledger.mjs';

/**
 * Аналитика для облачной синхронизации (v0.19.0).
 *
 * Наружу уходят только агрегаты: счётчики запросов/токенов/ошибок по дням,
 * ключам (id/метка/тип), моделям, провайдерам и устройствам. Промпты, ответы,
 * requestId и сырые ключи в снимок не попадают. Каждый снимок принадлежит
 * устройству-источнику; при слиянии снимок устройства заменяется целиком,
 * поэтому повторная синхронизация не удваивает числа.
 */

export const ANALYTICS_SYNC_SCHEMA = 1;
export const ANALYTICS_RETENTION_DAYS = 90;

const TOTALS_KEYS = [
  'requests', 'prompt_tokens', 'completion_tokens', 'total_tokens',
  'estimated_requests', 'estimated_tokens', 'errors',
];

function emptyTotals() {
  return { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, estimated_requests: 0, estimated_tokens: 0, errors: 0 };
}

function addTotals(target, source) {
  for (const key of TOTALS_KEYS) target[key] += Number(source && source[key]) || 0;
  return target;
}

function addRecord(target, record) {
  target.requests += 1;
  target.prompt_tokens += record.prompt_tokens || 0;
  target.completion_tokens += record.completion_tokens || 0;
  target.total_tokens += record.total_tokens || 0;
  if (record.estimated) {
    target.estimated_requests += 1;
    target.estimated_tokens += record.total_tokens || 0;
  }
  if (record.status !== 'ok') target.errors += 1;
}

function emptyDay() {
  return { totals: emptyTotals(), byKey: {}, byModel: {}, byProvider: {}, byDevice: {} };
}

function dayKeyOf(record) {
  const ts = Date.parse(record.ts);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts).toISOString().slice(0, 10);
}

function addToGroup(map, key, base, record) {
  if (!map[key]) map[key] = { ...base, ...emptyTotals() };
  addRecord(map[key], record);
}

function isoNow(nowMs) {
  return new Date(nowMs).toISOString();
}

function cutoffDay(nowMs, retentionDays = ANALYTICS_RETENTION_DAYS) {
  return new Date(nowMs - retentionDays * 86_400_000).toISOString().slice(0, 10);
}

function hashSnapshot(days) {
  return crypto.createHash('sha256').update(JSON.stringify(days)).digest('hex');
}

/** Собрать локальный снимок аналитики этого устройства из usage-ledger. */
export function buildLocalAnalyticsSnapshot({ home, deviceId, now = () => Date.now(), retentionDays = ANALYTICS_RETENTION_DAYS } = {}) {
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff = cutoffDay(safeNow, retentionDays);
  const ledger = new UsageLedger({ home, now: () => safeNow });
  const records = ledger.all();
  const days = {};
  for (const record of records) {
    const day = dayKeyOf(record);
    if (!day || day < cutoff) continue;
    if (!days[day]) days[day] = emptyDay();
    const bucket = days[day];
    addRecord(bucket.totals, record);
    const keyId = record.keyId || 'unknown';
    addToGroup(bucket.byKey, keyId, {
      keyId,
      keyLabel: record.keyLabel || null,
      keyType: record.keyType || 'unknown',
    }, record);
    const modelKey = `${record.provider || ''}::${record.model || ''}`;
    addToGroup(bucket.byModel, modelKey, {
      provider: record.provider || null,
      alias: record.alias || null,
      model: record.model || null,
    }, record);
    const providerKey = record.provider || '';
    addToGroup(bucket.byProvider, providerKey, { provider: record.provider || null }, record);
    const deviceKey = `${record.deviceId || ''}::${record.deviceName || ''}`;
    addToGroup(bucket.byDevice, deviceKey, {
      deviceId: record.deviceId || null,
      deviceName: record.deviceName || null,
      sharedKey: !record.deviceId,
    }, record);
  }
  const daysSorted = {};
  for (const day of Object.keys(days).sort()) daysSorted[day] = days[day];
  const totals = emptyTotals();
  for (const day of Object.values(daysSorted)) addTotals(totals, day.totals);
  return {
    schemaVersion: ANALYTICS_SYNC_SCHEMA,
    sourceDeviceId: deviceId || null,
    updatedAt: isoNow(safeNow),
    revision: hashSnapshot(daysSorted),
    totals,
    days: daysSorted,
  };
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pruneEntry(entry, cutoff) {
  if (!isObject(entry) || !isObject(entry.days)) return null;
  const days = {};
  for (const [day, value] of Object.entries(entry.days)) {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < cutoff || !isObject(value)) continue;
    days[day] = value;
  }
  const totals = emptyTotals();
  for (const day of Object.values(days)) {
    if (isObject(day.totals)) addTotals(totals, day.totals);
  }
  return {
    schemaVersion: ANALYTICS_SYNC_SCHEMA,
    sourceDeviceId: entry.sourceDeviceId || null,
    updatedAt: entry.updatedAt || null,
    revision: hashSnapshot(days),
    totals,
    days,
  };
}

/**
 * Слить облачные снимки устройств и локальный снимок.
 * Снимок localSnapshot заменяет запись только своего sourceDeviceId; чужие
 * устройства сохраняются. Пустой локальный снимок не затирает облачную историю.
 */
export function mergeAnalyticsDevices(remoteDevices, localSnapshot, { deviceId, now = () => Date.now(), retentionDays = ANALYTICS_RETENTION_DAYS } = {}) {
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff = cutoffDay(safeNow, retentionDays);
  const devices = {};
  if (isObject(remoteDevices)) {
    for (const [id, entry] of Object.entries(remoteDevices)) {
      const pruned = pruneEntry(entry, cutoff);
      if (pruned) devices[id] = { ...pruned, sourceDeviceId: id };
    }
  }
  const previous = devices[deviceId] || null;
  const localHasData = Boolean(localSnapshot && isObject(localSnapshot.days) && Object.keys(localSnapshot.days).length > 0);
  let changed = false;
  if (localHasData && localSnapshot) {
    const pruned = pruneEntry({ ...localSnapshot, sourceDeviceId: deviceId }, cutoff);
    if (pruned) {
      const prevRevision = previous ? previous.revision : null;
      if (prevRevision !== pruned.revision) {
        devices[deviceId] = { ...pruned, updatedAt: isoNow(safeNow) };
        changed = true;
      }
    }
  }
  return { devices, changed, localHasData };
}

function sortedRows(map, fieldNames = null) {
  const rows = Object.values(map || {});
  if (fieldNames) {
    for (const row of rows) {
      // Поля уже сохранены в агрегатах; ничего не добавляем.
    }
  }
  return rows.sort((a, b) => {
    if ((b.total_tokens || 0) !== (a.total_tokens || 0)) return (b.total_tokens || 0) - (a.total_tokens || 0);
    if ((b.requests || 0) !== (a.requests || 0)) return (b.requests || 0) - (a.requests || 0);
    return 0;
  });
}

/** Свести облачные агрегаты всех устройств за диапазон в отчёт для UI/API. */
export function aggregateAnalyticsDevices(devices, { fromMs, toMs, now = () => Date.now(), bucket = 'day' } = {}) {
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const from = Number.isFinite(fromMs) ? fromMs : safeNow - 6 * 86_400_000;
  const to = Number.isFinite(toMs) ? toMs : safeNow;
  const fromDay = new Date(from).toISOString().slice(0, 10);
  const toDay = new Date(to).toISOString().slice(0, 10);
  const totals = emptyTotals();
  const byKey = {};
  const byModel = {};
  const byProvider = {};
  const byDevice = {};
  const dayTotals = new Map();
  const deviceList = isObject(devices) ? Object.keys(devices) : [];
  for (const [entryId, entry] of Object.entries(isObject(devices) ? devices : {})) {
    if (!isObject(entry) || !isObject(entry.days)) continue;
    for (const [day, bucketValue] of Object.entries(entry.days)) {
      if (day < fromDay || day > toDay || !isObject(bucketValue)) continue;
      const t = isObject(bucketValue.totals) ? bucketValue.totals : {};
      addTotals(totals, t);
      if (!dayTotals.has(day)) dayTotals.set(day, emptyTotals());
      addTotals(dayTotals.get(day), t);
      for (const [key, value] of Object.entries(isObject(bucketValue.byKey) ? bucketValue.byKey : {})) {
        if (!byKey[key]) byKey[key] = { keyId: key, keyLabel: value.keyLabel || null, keyType: value.keyType || 'unknown', ...emptyTotals() };
        addTotals(byKey[key], value);
      }
      for (const [key, value] of Object.entries(isObject(bucketValue.byModel) ? bucketValue.byModel : {})) {
        if (!byModel[key]) byModel[key] = { provider: value.provider || null, alias: value.alias || null, model: value.model || null, ...emptyTotals() };
        addTotals(byModel[key], value);
      }
      for (const [key, value] of Object.entries(isObject(bucketValue.byProvider) ? bucketValue.byProvider : {})) {
        if (!byProvider[key]) byProvider[key] = { provider: value.provider || null, ...emptyTotals() };
        addTotals(byProvider[key], value);
      }
      for (const [key, value] of Object.entries(isObject(bucketValue.byDevice) ? bucketValue.byDevice : {})) {
        if (!byDevice[key]) byDevice[key] = { deviceId: value.deviceId || null, deviceName: value.deviceName || null, sharedKey: Boolean(value.sharedKey), ...emptyTotals() };
        addTotals(byDevice[key], value);
      }
      // Если в снимке нет разбивки по устройствам, но запись есть — не теряем счётчики.
      if (!isObject(bucketValue.byDevice) || !Object.keys(bucketValue.byDevice).length) {
        const fallbackKey = `${entryId}::${entryId}`;
        if (!byDevice[fallbackKey]) byDevice[fallbackKey] = { deviceId: entryId, deviceName: null, sharedKey: false, ...emptyTotals() };
        addTotals(byDevice[fallbackKey], t);
      }
    }
  }
  // Серия по дням: все дни диапазона, чтобы графики были ровными.
  const series = [];
  const cursor = new Date(`${fromDay}T00:00:00.000Z`);
  const end = new Date(`${toDay}T00:00:00.000Z`);
  let guard = 0;
  while (cursor <= end && guard < 370) {
    const day = cursor.toISOString().slice(0, 10);
    const val = dayTotals.get(day) || emptyTotals();
    series.push({ bucket: `${day}T00:00:00.000Z`, label: day, ...val });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    guard += 1;
  }
  return {
    source: 'cloud',
    schemaVersion: ANALYTICS_SYNC_SCHEMA,
    period: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), bucket },
    totals,
    series,
    byKey: sortedRows(byKey),
    byModel: sortedRows(byModel),
    byProvider: sortedRows(byProvider),
    byDevice: sortedRows(byDevice),
    devices: deviceList.length,
    devicesList: deviceList.map((id) => {
      const entry = devices[id];
      return { deviceId: id, updatedAt: entry && entry.updatedAt ? entry.updatedAt : null, totals: entry && isObject(entry.totals) ? entry.totals : emptyTotals() };
    }),
  };
}

export function emptyAnalyticsDevices() {
  return { schemaVersion: ANALYTICS_SYNC_SCHEMA, devices: {} };
}
