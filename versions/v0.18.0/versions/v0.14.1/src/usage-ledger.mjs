import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

/**
 * Usage-ledger шлюза (v0.10.0).
 *
 * Каждый запрос /v1/chat/completions (обычный и SSE) превращается в одну
 * строку JSONL: время, requestId, id/маска BYOK-ключа, команда/устройство
 * (если известны), alias/модель/провайдер, prompt/completion/total токены,
 * estimated (usage не пришёл от провайдера и токены оценены приближённо).
 *
 * Промпты и ответы НЕ сохраняются: в записи только числа и метаданные.
 * Файлы лежат отдельно от vault: $BYOKDOCK_HOME/usage/usage-YYYY-MM-DD.jsonl
 * (ротация по размеру — суффикс -1, -2, …; хранение по умолчанию 90 дней).
 * Сторонних зависимостей нет.
 */

export const USAGE_SCHEMA_VERSION = 1;
export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const HUB_KEY_ID = 'hub';
export const MAX_TOKENS = 1e15;

const STATUSES = Object.freeze([
  'ok',
  'error',
  'invalid',
  'timeout',
  'aborted',
  'upstream_error',
  'limit_exceeded',
]);
const KEY_TYPES = Object.freeze(['hub', 'team', 'personal', 'personal-outside', 'unknown']);
const KEY_ID_RE = /^(hub|key_[0-9a-f]{8,32}|local|unknown)$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const FILE_RE = /^usage-(\d{4}-\d{2}-\d{2})(?:-(\d+))?\.jsonl$/;

function toInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  const rounded = Math.floor(n);
  return rounded > MAX_TOKENS ? MAX_TOKENS : rounded;
}

function toIso(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return new Date().toISOString();
  return new Date(ms).toISOString();
}

function clip(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

/** Маска BYOK-ключа для ledger: byokdock_…abcd (сырой токен не хранится). */
export function maskByokKey(token) {
  if (typeof token !== 'string' || token.length === 0) return null;
  if (token.length <= 8) return '…';
  const head = token.startsWith('byokdock_') ? 'byokdock_' : token.slice(0, 4);
  return `${head}…${token.slice(-4)}`;
}

export function generateRequestId() {
  return `req_${crypto.randomBytes(8).toString('hex')}`;
}

/** Приближённая оценка токенов (без токенизатора): латиница ~4 симв./токен, прочие ~2. */
export function estimateTokensFromText(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let latin = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) < 128) latin += 1;
    else other += 1;
  }
  const estimate = Math.ceil(latin / 4 + other / 2);
  return estimate > 0 ? estimate : 1;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text);
    }
    return parts.join('\n');
  }
  return '';
}

/** Оценка prompt-токенов по телу запроса. Текст используется только в памяти. */
export function estimatePromptTokens(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 0;
  let text = '';
  if (typeof body.prompt === 'string') text += body.prompt;
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!message || typeof message !== 'object') continue;
      text += '\n';
      if (typeof message.role === 'string') text += `${message.role}: `;
      text += contentToText(message.content);
    }
  }
  return estimateTokensFromText(text);
}

/** usage из ответа провайдера (prompt/completion/total, включая input/output-варианты). */
export function extractUsageFromResponse(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const usage = obj.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const pick = (keys) => {
    for (const key of keys) {
      if (!Object.hasOwn(usage, key)) continue;
      const n = Number(usage[key]);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return null;
  };
  let prompt = pick(['prompt_tokens', 'input_tokens', 'promptTokens', 'inputTokens']);
  let completion = pick(['completion_tokens', 'output_tokens', 'completionTokens', 'outputTokens']);
  const totalRaw = pick(['total_tokens', 'totalTokens']);
  if (prompt === null && completion === null && totalRaw === null) return null;
  prompt = prompt ?? 0;
  completion = completion ?? 0;
  let total = totalRaw ?? prompt + completion;
  if (total < prompt + completion) total = prompt + completion;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}

/** Текст ответа (content/reasoning) — только для приближённой оценки, не сохраняется. */
export function extractCompletionFromResponse(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  const out = [];
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  for (const choice of choices) {
    const msg = (choice && (choice.message || choice.delta)) || null;
    if (!msg || typeof msg !== 'object') continue;
    if (typeof msg.content === 'string') out.push(msg.content);
    if (typeof msg.reasoning_content === 'string') out.push(msg.reasoning_content);
    if (typeof msg.reasoning === 'string') out.push(msg.reasoning);
  }
  return out.join('');
}

/**
 * Инкрементальный разбор SSE: копит финальный usage-chunk и текст ответа
 * (последний — только для оценки, если usage не пришёл).
 */
export function createSseUsageParser() {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let usage = null;
  let completionText = '';

  const handleLine = (rawLine) => {
    let line = rawLine;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      return;
    }
    const found = extractUsageFromResponse(obj);
    if (found) usage = found;
    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    for (const choice of choices) {
      const delta = choice && choice.delta;
      if (!delta || typeof delta !== 'object') continue;
      if (typeof delta.content === 'string') completionText += delta.content;
      if (typeof delta.reasoning_content === 'string') completionText += delta.reasoning_content;
      if (typeof delta.reasoning === 'string') completionText += delta.reasoning;
    }
  };

  return {
    feed(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buffer += decoder.write(buf);
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleLine(line);
        index = buffer.indexOf('\n');
      }
    },
    end() {
      buffer += decoder.end();
      if (buffer) {
        handleLine(buffer);
        buffer = '';
      }
      return { usage, completionText };
    },
    snapshot() {
      return { usage, completionText };
    },
  };
}

/** Белый список полей записи: всё остальное (включая возможные промпты) отбрасывается. */
export function sanitizeUsageRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ts = typeof raw.ts === 'string' && !Number.isNaN(Date.parse(raw.ts)) ? new Date(raw.ts).toISOString() : null;
  if (!ts) return null;
  const requestId = typeof raw.requestId === 'string' && REQUEST_ID_RE.test(raw.requestId) ? raw.requestId : null;
  const keyId = typeof raw.keyId === 'string' && KEY_ID_RE.test(raw.keyId) ? raw.keyId : 'unknown';
  const keyType = KEY_TYPES.includes(raw.keyType) ? raw.keyType : 'unknown';
  const status = STATUSES.includes(raw.status) ? raw.status : 'error';
  const prompt = toInt(raw.prompt_tokens, 0);
  const completion = toInt(raw.completion_tokens, 0);
  let total = toInt(raw.total_tokens, 0);
  if (total < prompt + completion) total = prompt + completion;
  return {
    ts,
    requestId,
    keyId,
    keyType,
    keyLabel: clip(raw.keyLabel, 64),
    keyMask: clip(raw.keyMask, 32),
    deviceId: clip(raw.deviceId, 64),
    deviceName: clip(raw.deviceName, 64),
    teamId: clip(raw.teamId, 64),
    provider: clip(raw.provider, 64),
    alias: clip(raw.alias, 64),
    model: clip(raw.model, 200),
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    estimated: raw.estimated === true,
    status,
    durationMs: toInt(raw.durationMs, 0),
  };
}

/** Собрать запись ledger из метаданных запроса (без промптов/ответов). */
export function buildUsageRecord(input = {}) {
  const prompt = toInt(input.promptTokens ?? input.prompt_tokens, 0);
  const completion = toInt(input.completionTokens ?? input.completion_tokens, 0);
  let total = toInt(input.totalTokens ?? input.total_tokens, 0);
  if (total < prompt + completion) total = prompt + completion;
  return sanitizeUsageRecord({
    ts: toIso(input.at ?? Date.now()),
    requestId: input.requestId || generateRequestId(),
    keyId: input.keyId || 'unknown',
    keyType: input.keyType || 'unknown',
    keyLabel: input.keyLabel ?? null,
    keyMask: input.keyMask ?? null,
    deviceId: input.deviceId ?? null,
    deviceName: input.deviceName ?? null,
    teamId: input.teamId ?? null,
    provider: input.provider ?? input.alias ?? null,
    alias: input.alias ?? null,
    model: input.model ?? null,
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    estimated: input.estimated === true,
    status: input.status || 'ok',
    durationMs: input.durationMs ?? 0,
  });
}

/**
 * Хранилище usage-записей (JSONL с ротацией). Без home работает в памяти —
 * удобно для тестов/старых вызовов createDockServer без каталога данных.
 */
export class UsageLedger {
  constructor({
    home = null,
    now = () => Date.now(),
    persist = true,
    retentionDays = DEFAULT_RETENTION_DAYS,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  } = {}) {
    this.home = typeof home === 'string' && home ? home : null;
    this.dir = this.home && persist ? path.join(this.home, 'usage') : null;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.retentionDays = Number.isInteger(retentionDays) && retentionDays > 0 ? retentionDays : DEFAULT_RETENTION_DAYS;
    this.maxFileBytes = Number.isInteger(maxFileBytes) && maxFileBytes > 256 ? maxFileBytes : DEFAULT_MAX_FILE_BYTES;
    this._records = null;
  }

  _ensureLoaded() {
    if (this._records !== null) return;
    const records = [];
    if (this.dir) {
      let names = [];
      try {
        names = fs.readdirSync(this.dir).filter((name) => FILE_RE.test(name)).sort();
      } catch {
        names = [];
      }
      for (const name of names) {
        let text = '';
        try {
          text = fs.readFileSync(path.join(this.dir, name), 'utf8');
        } catch {
          continue;
        }
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          const record = sanitizeUsageRecord(parsed);
          if (record) records.push(record);
        }
      }
      records.sort((a, b) => a.ts.localeCompare(b.ts));
    }
    this._records = records;
    this.prune();
  }

  _dateKey(ms) {
    return new Date(ms).toISOString().slice(0, 10);
  }

  _pickFile(ms, lineBytes) {
    const day = this._dateKey(ms);
    const base = `usage-${day}.jsonl`;
    const basePath = path.join(this.dir, base);
    const fits = (file) => {
      try {
        const st = fs.statSync(file);
        return st.size + lineBytes <= this.maxFileBytes;
      } catch {
        return true;
      }
    };
    if (fits(basePath)) return basePath;
    for (let n = 1; n < 10000; n += 1) {
      const candidate = path.join(this.dir, `usage-${day}-${n}.jsonl`);
      if (fits(candidate)) return candidate;
    }
    return path.join(this.dir, `usage-${day}-999999.jsonl`);
  }

  _append(record) {
    if (!this.dir) return;
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(this.dir, 0o700);
      } catch {
        // ignore
      }
    } catch {
      // не удалось создать каталог — запись останется в памяти
    }
    const file = this._pickFile(Date.parse(record.ts), bytes);
    fs.appendFileSync(file, line, { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // ignore
    }
  }

  /** Добавить запись. Ошибка записи на диск не должна ломать ответ шлюза. */
  record(input) {
    this._ensureLoaded();
    const record = buildUsageRecord(input);
    if (!record) return null;
    if (this.dir) {
      try {
        this._append(record);
      } catch {
        // память всё равно учитывает запрос (лимиты не зависят от диска)
      }
    }
    this._records.push(record);
    return record;
  }

  /** Удалить файлы и записи старше retentionDays. */
  prune() {
    const cutoffMs = this.now() - this.retentionDays * 86_400_000;
    const cutoffDay = this._dateKey(cutoffMs);
    if (this._records) {
      this._records = this._records.filter((record) => record.ts.slice(0, 10) >= cutoffDay);
    }
    if (!this.dir) return 0;
    let removed = 0;
    let names = [];
    try {
      names = fs.readdirSync(this.dir).filter((name) => FILE_RE.test(name));
    } catch {
      return 0;
    }
    for (const name of names) {
      const day = FILE_RE.exec(name)[1];
      if (day < cutoffDay) {
        try {
          fs.unlinkSync(path.join(this.dir, name));
          removed += 1;
        } catch {
          // ignore
        }
      }
    }
    return removed;
  }

  all() {
    this._ensureLoaded();
    this.prune();
    return this._records.slice();
  }

  between(fromMs, toMs) {
    const from = Number(fromMs);
    const to = Number(toMs);
    return this.all().filter((record) => {
      const ts = Date.parse(record.ts);
      return ts >= from && ts <= to;
    });
  }

  /** Сумма total_tokens по ключу за период [fromMs, toMs). */
  totalTokens(keyId, fromMs, toMs) {
    let sum = 0;
    for (const record of this.all()) {
      if (record.keyId !== keyId) continue;
      const ts = Date.parse(record.ts);
      if (ts >= fromMs && ts < toMs) sum += record.total_tokens;
    }
    return sum;
  }
}
