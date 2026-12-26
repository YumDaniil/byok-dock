import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './config.mjs';

/**
 * Лимиты токенов на BYOK-ключ (v0.10.0).
 *
 * Файл отдельно от vault: $BYOKDOCK_HOME/usage-limits.json (0600).
 * По умолчанию лимитов нет. Период — календарный день или месяц (локальное
 * время устройства): на границе периода счётчик автоматически сбрасывается
 * (used считается по ledger за текущее окно). Поведение:
 *   soft — запросы разрешены, добавляется предупреждающий заголовок;
 *   hard — при used >= tokenLimit запрос отклоняется HTTP 429 до upstream.
 */

export const LIMITS_SCHEMA_VERSION = 2;
export const LIMIT_PERIODS = Object.freeze(['day', 'month']);
export const LIMIT_BEHAVIORS = Object.freeze(['soft', 'hard']);
export const MAX_TOKEN_LIMIT = 1e15;
export const SUBJECT_KINDS = Object.freeze(['group', 'device', 'account']);

const KEY_ID_RE = /^(hub|key_[0-9a-f]{8,32})$/;
const GROUP_ID_RE = /^(main|members|grp_[0-9a-f]{8,32})$/;
const DEVICE_ID_RE = /^dev_[0-9a-f]{16}$/;
const ACCOUNT_ID_RE = /^acc_[0-9a-f]{8,32}$/;
const TEAM_ID_RE = /^team_[0-9a-f]{8,32}$/;

export class UsageLimitError extends Error {
  constructor(message, code = 'LIMIT_ERROR') {
    super(message);
    this.name = 'UsageLimitError';
    this.code = code;
  }
}

export function isValidLimitKeyId(keyId) {
  return typeof keyId === 'string' && KEY_ID_RE.test(keyId);
}

/** Границы календарного периода в локальном времени. */
export function periodWindow(period, atMs = Date.now()) {
  const at = Number.isFinite(Number(atMs)) ? Number(atMs) : Date.now();
  const start = new Date(at);
  start.setHours(0, 0, 0, 0);
  if (period === 'month') {
    start.setDate(1);
  }
  const end = new Date(start.getTime());
  if (period === 'month') end.setMonth(end.getMonth() + 1);
  else end.setDate(end.getDate() + 1);
  return {
    period,
    startMs: start.getTime(),
    endMs: end.getTime(),
    start: start.toISOString(),
    end: end.toISOString(),
    resetAt: end.toISOString(),
  };
}

function normalizeLimit(raw, keyId = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = keyId || raw.keyId;
  if (!isValidLimitKeyId(id)) return null;
  if (!LIMIT_PERIODS.includes(raw.period)) return null;
  if (!LIMIT_BEHAVIORS.includes(raw.behavior)) return null;
  const tokenLimit = Number(raw.tokenLimit);
  if (!Number.isFinite(tokenLimit) || tokenLimit < 1 || tokenLimit > MAX_TOKEN_LIMIT) return null;
  return {
    keyId: id,
    period: raw.period,
    tokenLimit: Math.floor(tokenLimit),
    behavior: raw.behavior,
    enabled: raw.enabled !== false,
    updatedAt: typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt)) ? raw.updatedAt : null,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy.slice(0, 64) : null,
  };
}

/** Нормализовать лимит для пользователя/устройства/группы (v0.13.0). */
function normalizeSubjectLimit(raw, key = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.keyId !== 'string' || !/^key_[0-9a-f]{8,32}$/.test(raw.keyId)) return null;
  if (typeof raw.teamId !== 'string' || !TEAM_ID_RE.test(raw.teamId)) return null;
  if (!SUBJECT_KINDS.includes(raw.subjectKind)) return null;
  if (typeof raw.subjectId !== 'string') return null;
  if (raw.subjectKind === 'group' && !GROUP_ID_RE.test(raw.subjectId)) return null;
  if (raw.subjectKind === 'device' && !DEVICE_ID_RE.test(raw.subjectId)) return null;
  if (raw.subjectKind === 'account' && !ACCOUNT_ID_RE.test(raw.subjectId)) return null;
  if (!LIMIT_PERIODS.includes(raw.period)) return null;
  if (!LIMIT_BEHAVIORS.includes(raw.behavior)) return null;
  const tokenLimit = Number(raw.tokenLimit);
  if (!Number.isFinite(tokenLimit) || tokenLimit < 1 || tokenLimit > MAX_TOKEN_LIMIT) return null;
  const expectedKey = subjectLimitKey(raw.keyId, raw.subjectKind, raw.subjectId);
  if (key !== null && key !== expectedKey) return null;
  return {
    keyId: raw.keyId,
    teamId: raw.teamId,
    subjectKind: raw.subjectKind,
    subjectId: raw.subjectId,
    period: raw.period,
    tokenLimit: Math.floor(tokenLimit),
    behavior: raw.behavior,
    enabled: raw.enabled !== false,
    updatedAt: typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt)) ? raw.updatedAt : null,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy.slice(0, 64) : null,
  };
}

export function subjectLimitKey(keyId, subjectKind, subjectId) {
  return `${keyId}|${subjectKind}|${subjectId}`;
}

export function isValidSubjectId(kind, value) {
  if (kind === 'group') return typeof value === 'string' && GROUP_ID_RE.test(value);
  if (kind === 'device') return typeof value === 'string' && DEVICE_ID_RE.test(value);
  if (kind === 'account') return typeof value === 'string' && ACCOUNT_ID_RE.test(value);
  return false;
}

/**
 * Решение по лимиту: allow | warn (soft) | block (hard).
 * used передаётся из ledger за текущее окно периода.
 */
export function evaluateLimit(limit, used, atMs = Date.now()) {
  if (!limit || limit.enabled === false) {
    return { action: 'allow', exceeded: false, used: Number(used) || 0, remaining: null, resetAt: null, retryAfterSec: 0 };
  }
  const window = periodWindow(limit.period, atMs);
  const usedTokens = Math.max(0, Math.floor(Number(used) || 0));
  const exceeded = usedTokens >= limit.tokenLimit;
  const remaining = Math.max(0, limit.tokenLimit - usedTokens);
  const retryAfterSec = Math.max(1, Math.ceil((window.endMs - atMs) / 1000));
  return {
    action: !exceeded ? 'allow' : (limit.behavior === 'hard' ? 'block' : 'warn'),
    exceeded,
    used: usedTokens,
    remaining,
    tokenLimit: limit.tokenLimit,
    period: limit.period,
    behavior: limit.behavior,
    resetAt: window.resetAt,
    windowStart: window.start,
    windowEnd: window.end,
    retryAfterSec,
  };
}

/** Решение по ключу с учётом ledger (сумма за текущий период). */
export function evaluateUsageLimit({ limitsStore, ledger, keyId, atMs = Date.now() }) {
  const limit = limitsStore ? limitsStore.get(keyId) : null;
  if (!limit || limit.enabled === false) {
    return { action: 'allow', exceeded: false, limit: null };
  }
  const window = periodWindow(limit.period, atMs);
  const used = ledger ? ledger.totalTokens(keyId, window.startMs, window.endMs) : 0;
  return { ...evaluateLimit(limit, used, atMs), limit };
}

/**
 * Лимиты для запроса с учётом пользователя/групп (v0.13.0).
 *
 * Ключевой лимит действует для hub, командного и личного в команде; на
 * personal-outside лимиты не действуют. Для командного ключа (keyType=team)
 * дополнительно проверяются лимиты субъектов (группа/устройство/аккаунт).
 * Если лимитов несколько — действует самый строгий: hard-превышение важнее
 * soft-предупреждения, среди них — с наименьшим остатком.
 */
export function evaluateRequestLimits({
  limitsStore,
  ledger,
  keyId,
  keyType = 'unknown',
  subjects = [],
  atMs = Date.now(),
} = {}) {
  const empty = {
    action: 'allow',
    exceeded: false,
    used: 0,
    remaining: null,
    resetAt: null,
    retryAfterSec: 0,
    limit: null,
    source: null,
    decisions: [],
  };
  if (!limitsStore || !keyId) return empty;
  if (keyType === 'personal-outside') return empty;
  const candidates = [];
  const keyLimit = limitsStore.get(keyId);
  if (keyLimit && keyLimit.enabled !== false) candidates.push({ limit: keyLimit, source: 'key' });
  if (keyType === 'team') {
    const seen = new Set();
    for (const subject of Array.isArray(subjects) ? subjects : []) {
      if (!subject || !SUBJECT_KINDS.includes(subject.kind)) continue;
      const compound = `${subject.kind}:${subject.id}`;
      if (seen.has(compound)) continue;
      seen.add(compound);
      const subjectLimit = limitsStore.getSubjectLimit(keyId, subject.kind, subject.id);
      if (subjectLimit && subjectLimit.enabled !== false) candidates.push({ limit: subjectLimit, source: compound });
    }
  }
  if (candidates.length === 0) return empty;
  const decisions = candidates.map(({ limit, source }) => {
    const window = periodWindow(limit.period, atMs);
    const used = ledger ? ledger.totalTokens(keyId, window.startMs, window.endMs) : 0;
    return { ...evaluateLimit(limit, used, atMs), limit, source };
  });
  const rank = { block: 2, warn: 1, allow: 0 };
  decisions.sort((a, b) => {
    const diff = (rank[b.action] || 0) - (rank[a.action] || 0);
    if (diff !== 0) return diff;
    const remDiff = (a.remaining ?? Number.MAX_SAFE_INTEGER) - (b.remaining ?? Number.MAX_SAFE_INTEGER);
    if (remDiff !== 0) return remDiff;
    return (b.used / Math.max(1, b.tokenLimit)) - (a.used / Math.max(1, a.tokenLimit));
  });
  const best = decisions[0];
  return {
    ...best,
    limit: best.limit,
    source: best.source,
    decisions,
  };
}

export class LimitsStore {
  constructor({ home = null, now = () => Date.now(), persist = true } = {}) {
    this.home = typeof home === 'string' && home ? home : null;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.file = this.home && persist ? path.join(this.home, 'usage-limits.json') : null;
    this._data = null;
  }

  _empty() {
    return { schemaVersion: LIMITS_SCHEMA_VERSION, limits: {}, subjectLimits: {} };
  }

  _read() {
    if (this._data !== null) return this._data;
    if (!this.file) {
      this._data = this._empty();
      return this._data;
    }
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this._data = this._empty();
        return this._data;
      }
      throw new UsageLimitError('Не удалось прочитать usage-limits.json', 'LIMITS_READ_FAILED');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UsageLimitError('Файл лимитов повреждён: некорректный JSON', 'LIMITS_INVALID');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new UsageLimitError('Файл лимитов повреждён', 'LIMITS_INVALID');
    }
    const legacy = parsed.schemaVersion === 1;
    if (!legacy && parsed.schemaVersion !== LIMITS_SCHEMA_VERSION) {
      throw new UsageLimitError('Файл лимитов повреждён', 'LIMITS_INVALID');
    }
    if (!parsed.limits || typeof parsed.limits !== 'object' || Array.isArray(parsed.limits)) {
      throw new UsageLimitError('Файл лимитов повреждён', 'LIMITS_INVALID');
    }
    const limits = {};
    for (const [keyId, value] of Object.entries(parsed.limits)) {
      const limit = normalizeLimit(value, keyId);
      if (!limit) throw new UsageLimitError('Файл лимитов повреждён: некорректная запись', 'LIMITS_INVALID');
      limits[keyId] = limit;
    }
    const subjectLimits = {};
    if (!legacy && parsed.subjectLimits !== undefined) {
      if (!parsed.subjectLimits || typeof parsed.subjectLimits !== 'object' || Array.isArray(parsed.subjectLimits)) {
        throw new UsageLimitError('Файл лимитов повреждён: некорректные лимиты субъектов', 'LIMITS_INVALID');
      }
      for (const [key, value] of Object.entries(parsed.subjectLimits)) {
        const limit = normalizeSubjectLimit(value, key);
        if (!limit) throw new UsageLimitError('Файл лимитов повреждён: некорректная запись субъекта', 'LIMITS_INVALID');
        subjectLimits[key] = limit;
      }
    }
    this._data = { schemaVersion: LIMITS_SCHEMA_VERSION, limits, subjectLimits };
    return this._data;
  }

  _write() {
    if (!this.file) return;
    const payload = { schemaVersion: LIMITS_SCHEMA_VERSION, limits: this._data.limits, subjectLimits: this._data.subjectLimits || {} };
    writeFileAtomic(this.file, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  }

  getAll() {
    const data = this._read();
    const out = {};
    for (const [keyId, limit] of Object.entries(data.limits)) out[keyId] = { ...limit };
    return out;
  }

  get(keyId) {
    const limit = this._read().limits[keyId];
    return limit ? { ...limit } : null;
  }

  has(keyId) {
    return Boolean(this._read().limits[keyId]);
  }

  /** Создать или изменить лимит ключа (upsert). */
  set(input = {}, { actor = null } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new UsageLimitError('Тело запроса должно быть JSON-объектом', 'LIMITS_BAD_REQUEST');
    }
    if (!isValidLimitKeyId(input.keyId)) {
      throw new UsageLimitError('Неверный keyId: ожидается hub или key_…', 'LIMITS_BAD_KEY');
    }
    if (!LIMIT_PERIODS.includes(input.period)) {
      throw new UsageLimitError('Период лимита: day или month', 'LIMITS_BAD_PERIOD');
    }
    if (!LIMIT_BEHAVIORS.includes(input.behavior)) {
      throw new UsageLimitError('Поведение лимита: soft или hard', 'LIMITS_BAD_BEHAVIOR');
    }
    const tokenLimit = Number(input.tokenLimit);
    if (!Number.isFinite(tokenLimit) || tokenLimit < 1 || tokenLimit > MAX_TOKEN_LIMIT || Math.floor(tokenLimit) !== tokenLimit) {
      throw new UsageLimitError('Лимит токенов: целое число от 1', 'LIMITS_BAD_VALUE');
    }
    const limit = {
      keyId: input.keyId,
      period: input.period,
      tokenLimit,
      behavior: input.behavior,
      enabled: input.enabled !== false,
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: typeof actor === 'string' ? actor.slice(0, 64) : null,
    };
    const data = this._read();
    data.limits[limit.keyId] = limit;
    this._write();
    return { ...limit };
  }

  remove(keyId) {
    if (!isValidLimitKeyId(keyId)) {
      throw new UsageLimitError('Неверный keyId: ожидается hub или key_…', 'LIMITS_BAD_KEY');
    }
    const data = this._read();
    if (!data.limits[keyId]) return false;
    delete data.limits[keyId];
    this._write();
    return true;
  }

  /** Лимиты пользователей/устройств/групп (v0.13.0). */
  getSubjectLimit(keyId, subjectKind, subjectId) {
    if (!isValidSubjectId(subjectKind, subjectId)) return null;
    const data = this._read();
    const limit = (data.subjectLimits || {})[subjectLimitKey(keyId, subjectKind, subjectId)];
    return limit ? { ...limit } : null;
  }

  getSubjectLimits({ keyId = null, teamId = null } = {}) {
    const data = this._read();
    return Object.values(data.subjectLimits || {})
      .filter((limit) => (!keyId || limit.keyId === keyId) && (!teamId || limit.teamId === teamId))
      .map((limit) => ({ ...limit }))
      .sort((a, b) => `${a.keyId}|${a.subjectKind}|${a.subjectId}`.localeCompare(`${b.keyId}|${b.subjectKind}|${b.subjectId}`));
  }

  hasSubjectLimits(keyId) {
    const data = this._read();
    return Object.values(data.subjectLimits || {}).some((limit) => limit.keyId === keyId);
  }

  /** Создать или изменить лимит субъекта для командного ключа (upsert). */
  setSubjectLimit(input = {}, { actor = null } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new UsageLimitError('Тело запроса должно быть JSON-объектом', 'LIMITS_BAD_REQUEST');
    }
    if (typeof input.keyId !== 'string' || !/^key_[0-9a-f]{8,32}$/.test(input.keyId)) {
      throw new UsageLimitError('Лимит субъекта — только для командного BYOK-ключа key_…', 'LIMITS_BAD_KEY');
    }
    if (typeof input.teamId !== 'string' || !TEAM_ID_RE.test(input.teamId)) {
      throw new UsageLimitError('Неверный id команды для лимита', 'LIMITS_BAD_TEAM');
    }
    if (!SUBJECT_KINDS.includes(input.subjectKind)) {
      throw new UsageLimitError('Тип субъекта: group, device или account', 'LIMITS_BAD_SUBJECT');
    }
    if (!isValidSubjectId(input.subjectKind, input.subjectId)) {
      throw new UsageLimitError('Некорректный id пользователя/устройства/группы', 'LIMITS_BAD_SUBJECT');
    }
    if (!LIMIT_PERIODS.includes(input.period)) {
      throw new UsageLimitError('Период лимита: day или month', 'LIMITS_BAD_PERIOD');
    }
    if (!LIMIT_BEHAVIORS.includes(input.behavior)) {
      throw new UsageLimitError('Поведение лимита: soft или hard', 'LIMITS_BAD_BEHAVIOR');
    }
    const tokenLimit = Number(input.tokenLimit);
    if (!Number.isFinite(tokenLimit) || tokenLimit < 1 || tokenLimit > MAX_TOKEN_LIMIT || Math.floor(tokenLimit) !== tokenLimit) {
      throw new UsageLimitError('Лимит токенов: целое число от 1', 'LIMITS_BAD_VALUE');
    }
    const limit = {
      keyId: input.keyId,
      teamId: input.teamId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      period: input.period,
      tokenLimit,
      behavior: input.behavior,
      enabled: input.enabled !== false,
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: typeof actor === 'string' ? actor.slice(0, 64) : null,
    };
    const data = this._read();
    if (!data.subjectLimits) data.subjectLimits = {};
    data.subjectLimits[subjectLimitKey(limit.keyId, limit.subjectKind, limit.subjectId)] = limit;
    this._write();
    return { ...limit };
  }

  removeSubjectLimit(keyId, subjectKind, subjectId) {
    if (typeof keyId !== 'string' || !/^key_[0-9a-f]{8,32}$/.test(keyId)) {
      throw new UsageLimitError('Неверный keyId', 'LIMITS_BAD_KEY');
    }
    if (!SUBJECT_KINDS.includes(subjectKind) || !isValidSubjectId(subjectKind, subjectId)) {
      throw new UsageLimitError('Некорректный субъект лимита', 'LIMITS_BAD_SUBJECT');
    }
    const data = this._read();
    const key = subjectLimitKey(keyId, subjectKind, subjectId);
    if (!data.subjectLimits || !data.subjectLimits[key]) return false;
    delete data.subjectLimits[key];
    this._write();
    return true;
  }
}

/**
 * Снимок лимитов с остатком: для /api/usage и /api/usage/limits.
 * keyMeta: { [keyId]: { label, type, deviceName } } — только подписи, без секретов.
 */
export function limitsSnapshot({ limitsStore, ledger, atMs = Date.now(), keyMeta = {} }) {
  const out = [];
  if (!limitsStore) return out;
  const all = limitsStore.getAll();
  for (const keyId of Object.keys(all).sort()) {
    const limit = all[keyId];
    const window = periodWindow(limit.period, atMs);
    const used = ledger ? ledger.totalTokens(keyId, window.startMs, window.endMs) : 0;
    const evaluation = evaluateLimit(limit, used, atMs);
    const meta = keyMeta[keyId] || {};
    out.push({
      keyId,
      keyLabel: meta.label || null,
      keyType: meta.type || null,
      deviceName: meta.deviceName || null,
      period: limit.period,
      tokenLimit: limit.tokenLimit,
      behavior: limit.behavior,
      enabled: limit.enabled,
      used,
      remaining: evaluation.remaining,
      exceeded: evaluation.exceeded,
      resetAt: window.resetAt,
      windowStart: window.start,
      updatedAt: limit.updatedAt,
    });
  }
  return out;
}

/**
 * Снимок лимитов пользователей/устройств/групп (v0.13.0).
 * Used считается по ledger для командного ключа в окне периода.
 */
export function subjectLimitsSnapshot({ limitsStore, ledger, atMs = Date.now(), keyMeta = {} } = {}) {
  const out = [];
  if (!limitsStore) return out;
  const all = limitsStore.getSubjectLimits();
  for (const limit of all) {
    const window = periodWindow(limit.period, atMs);
    const used = ledger ? ledger.totalTokens(limit.keyId, window.startMs, window.endMs) : 0;
    const evaluation = evaluateLimit(limit, used, atMs);
    const meta = keyMeta[limit.keyId] || {};
    out.push({
      keyId: limit.keyId,
      keyLabel: meta.label || null,
      keyType: meta.type || null,
      teamId: limit.teamId,
      subjectKind: limit.subjectKind,
      subjectId: limit.subjectId,
      period: limit.period,
      tokenLimit: limit.tokenLimit,
      behavior: limit.behavior,
      enabled: limit.enabled,
      used,
      remaining: evaluation.remaining,
      exceeded: evaluation.exceeded,
      resetAt: window.resetAt,
      windowStart: window.start,
      updatedAt: limit.updatedAt,
    });
  }
  return out;
}
