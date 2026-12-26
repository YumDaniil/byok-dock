import { VERSION } from './config.mjs';
import { splitModel } from './providers.mjs';
import {
  buildDisplayCatalog,
  createModelCatalog,
  parsePrefixedModel,
} from './models.mjs';
import {
  createSseUsageParser,
  estimatePromptTokens,
  estimateTokensFromText,
  extractCompletionFromResponse,
  extractUsageFromResponse,
  generateRequestId,
} from './usage-ledger.mjs';
import { evaluateRequestLimits } from './usage-limits.mjs';
import { teamKeySubjectsForRequest } from './usage-access.mjs';

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000;
export const DEFAULT_MODELS_TIMEOUT_MS = 5_000;

export class HttpError extends Error {
  constructor(status, message, type = 'invalid_request_error', headers = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.type = type;
    this.headers = headers;
  }
}

/**
 * Прочитать JSON-тело запроса не больше limit байт.
 * Слишком большое тело не буферизуется: байты отбрасываются, клиент получает 413.
 * allowEmpty: пустое тело считается {} (нужно для POST /api/hermes/sync).
 */
export function readJsonBody(req, limit = MAX_BODY_BYTES, { allowEmpty = false } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let finished = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };

    const onData = (chunk) => {
      if (finished) return;
      size += chunk.length;
      if (tooLarge) return;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (finished) return;
      finished = true;
      cleanup();
      if (tooLarge) {
        reject(new HttpError(413, 'Тело запроса больше 2 МБ', 'payload_too_large'));
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        if (allowEmpty) {
          resolve({});
          return;
        }
        reject(new HttpError(400, 'Пустое тело запроса: ожидался JSON', 'invalid_request_error'));
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (allowEmpty && (parsed === null || parsed === undefined)) {
          resolve({});
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Некорректный JSON в теле запроса', 'invalid_request_error'));
      }
    };

    const onError = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new HttpError(400, 'Не удалось прочитать тело запроса', 'invalid_request_error'));
    };

    const onAborted = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new HttpError(400, 'Клиент прервал запрос', 'invalid_request_error'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function joinUrl(baseUrl, suffix) {
  return `${String(baseUrl).replace(/\/+$/, '')}${suffix}`;
}

function redact(text, secret) {
  if (typeof text !== 'string' || typeof secret !== 'string' || secret.length < 4) return text;
  return text.split(secret).join('[REDACTED]');
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function waitForDrainOrClose(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
    res.once('error', done);
  });
}

function limitHeaders(decision) {
  if (!decision || decision.action !== 'warn') return {};
  return {
    'X-BYOKDock-Limit-Warning': 'soft',
    'X-BYOKDock-Limit-Used': String(decision.used),
    'X-BYOKDock-Limit-Limit': String(decision.tokenLimit),
    'X-BYOKDock-Limit-Reset': decision.resetAt || '',
  };
}

function estimateFields(body, completionText) {
  const prompt = estimatePromptTokens(body);
  const completion = estimateTokensFromText(completionText || '');
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    estimated: true,
  };
}

/**
 * OpenAI-совместимый прокси: /v1/models и /v1/chat/completions,
 * а также /p/<alias>/v1/... (force-alias). Ключи провайдеров приходят
 * только из расшифрованного vault (runtime.keys или аргумент keys).
 *
 * v0.10.0: каждый /v1/chat/completions пишет запись в usage-ledger
 * (без промптов/ответов) и проверяет лимит токенов BYOK-ключа до upstream.
 */
export function createProxy({
  runtime = null,
  config = null,
  keys = {},
  fetchImpl = globalThis.fetch,
  upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  modelsTimeoutMs = DEFAULT_MODELS_TIMEOUT_MS,
  catalog = null,
  ledger = null,
  limits = null,
  usageHome = null,
  now = () => Date.now(),
} = {}) {
  const getConfig = runtime ? () => runtime.config : () => config;
  const getKeys = runtime ? () => runtime.keys : () => keys;
  const modelCatalog = catalog || runtime?.catalog || createModelCatalog({
    getConfig,
    getKeys,
    fetchImpl,
    modelsTimeoutMs,
  });

  function currentProviders() {
    const cfg = getConfig();
    return cfg && cfg.providers && typeof cfg.providers === 'object' && !Array.isArray(cfg.providers)
      ? cfg.providers
      : {};
  }

  function currentKeys() {
    const map = getKeys();
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  }

  function currentMode() {
    const cfg = getConfig();
    return cfg && cfg.modelDisplayMode === 'prefix' ? 'prefix' : 'plain';
  }

  function findProvider(alias) {
    const providers = currentProviders();
    const provider = Object.hasOwn(providers, alias) ? providers[alias] : null;
    if (!provider || typeof provider !== 'object' || typeof provider.baseUrl !== 'string') return null;
    return provider;
  }

  /** /v1/models: plain → alias/model, prefix → [alias] Название. */
  async function handleModels() {
    const groups = await modelCatalog.get();
    const entries = buildDisplayCatalog(groups, currentMode());
    return {
      object: 'list',
      data: entries.map((entry) => ({ id: entry.id, object: 'model', owned_by: entry.alias })),
    };
  }

  /** /p/<alias>/v1/models: только чистые upstream-ID этого alias. */
  async function handleProviderModels(alias) {
    const provider = findProvider(alias);
    if (!provider) {
      throw new HttpError(404, `Провайдер «${alias}» не найден`, 'not_found_error');
    }
    const groups = await modelCatalog.get();
    const group = groups.find((item) => item.alias === alias);
    const entries = group ? group.entries : [];
    return {
      object: 'list',
      data: entries.map((entry) => ({ id: entry.id, object: 'model', owned_by: alias })),
    };
  }

  async function findPrefixedRoute(alias, displayName) {
    const groups = await modelCatalog.get();
    const wanted = `[${alias}] ${displayName}`;
    const hit = buildDisplayCatalog(groups, 'prefix').find((entry) => entry.id === wanted);
    if (!hit) return null;
    return { alias: hit.alias, model: hit.upstreamModel };
  }

  async function resolveChatRoute(rawModel, forceAlias) {
    if (typeof rawModel !== 'string' || !rawModel.trim()) {
      throw new HttpError(400, 'Поле "model" обязательно. Формат: alias/model или [alias] Название', 'invalid_request_error');
    }
    const model = rawModel.trim();
    if (forceAlias) {
      if (model.startsWith('[')) {
        const parsed = parsePrefixedModel(model);
        if (!parsed) {
          throw new HttpError(400, 'Модель должна быть в формате alias/model или [alias] Название', 'invalid_request_error');
        }
        if (parsed.alias !== forceAlias) {
          throw new HttpError(
            400,
            `Модель «${model}» относится к другому провайдеру; на /p/${forceAlias} используйте модель «${forceAlias}»`,
            'invalid_request_error',
          );
        }
        const hit = await findPrefixedRoute(parsed.alias, parsed.displayName);
        if (!hit) {
          throw new HttpError(
            404,
            `Модель «${model}» не найдена у провайдера «${forceAlias}». Используйте ID из /p/${forceAlias}/v1/models`,
            'not_found_error',
          );
        }
        return hit;
      }
      const prefix = `${forceAlias}/`;
      if (model.startsWith(prefix)) {
        const rest = model.slice(prefix.length);
        if (!rest) {
          throw new HttpError(400, 'Модель должна быть в формате alias/model или [alias] Название', 'invalid_request_error');
        }
        return { alias: forceAlias, model: rest };
      }
      return { alias: forceAlias, model };
    }

    if (model.startsWith('[')) {
      const parsed = parsePrefixedModel(model);
      if (!parsed) {
        throw new HttpError(400, 'Модель должна быть в формате alias/model или [alias] Название', 'invalid_request_error');
      }
      const hit = await findPrefixedRoute(parsed.alias, parsed.displayName);
      if (!hit) {
        throw new HttpError(
          404,
          `Модель «${model}» не найдена. Используйте ID из /v1/models или формат alias/model`,
          'not_found_error',
        );
      }
      return hit;
    }

    const route = splitModel(model);
    if (!route) {
      throw new HttpError(
        400,
        'Модель должна быть в формате alias/model (например, deepseek/deepseek-chat) или [alias] Название',
        'invalid_request_error',
      );
    }
    return route;
  }

  async function handleChat(req, res, logCtx = {}, options = {}) {
    const forceAlias = typeof options.forceAlias === 'string' && options.forceAlias ? options.forceAlias : null;
    const auth = options.auth && typeof options.auth === 'object' ? options.auth : {};
    const requestId = generateRequestId();
    const startedMs = now();
    const meta = {
      requestId,
      keyId: auth.keyId || 'unknown',
      keyType: auth.keyType || 'unknown',
      keyLabel: auth.keyLabel || null,
      keyMask: auth.keyMask || null,
      deviceId: auth.deviceId || null,
      deviceName: auth.deviceName || null,
      teamId: auth.teamId || null,
      alias: null,
      provider: null,
      model: null,
    };
    let recorded = false;
    const recordOnce = (fields = {}) => {
      if (recorded || !ledger) return;
      recorded = true;
      try {
        ledger.record({
          at: startedMs,
          ...meta,
          ...fields,
          durationMs: Math.max(0, now() - startedMs),
        });
      } catch {
        // ledger не должен ломать ответ шлюза
      }
    };

    let body;
    let route;
    try {
      body = await readJsonBody(req, MAX_BODY_BYTES);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, 'Тело запроса должно быть JSON-объектом', 'invalid_request_error');
      }
      if (typeof body.model !== 'string' || !body.model.trim()) {
        throw new HttpError(400, 'Поле "model" обязательно. Формат: alias/model или [alias] Название', 'invalid_request_error');
      }
      try {
        route = await resolveChatRoute(body.model, forceAlias);
      } catch (err) {
        if (err instanceof HttpError && (err.status === 400 || err.status === 404)) {
          recordOnce({ status: 'invalid' });
        } else {
          recordOnce({ status: 'error' });
        }
        throw err;
      }
    } catch (err) {
      recordOnce({ status: 'invalid' });
      throw err;
    }
    logCtx.alias = route.alias;
    logCtx.model = route.model;
    meta.alias = route.alias;
    meta.provider = route.alias;
    meta.model = route.model;

    const provider = findProvider(route.alias);
    if (!provider) {
      recordOnce({ status: 'error' });
      throw new HttpError(404, `Провайдер «${route.alias}» не найден. Формат модели: alias/model`, 'not_found_error');
    }
    const keys = currentKeys();
    const key = Object.hasOwn(keys, route.alias) ? keys[route.alias] : null;
    if (typeof key !== 'string' || key.length === 0) {
      recordOnce({ status: 'error' });
      throw new HttpError(502, `Для провайдера «${route.alias}» нет ключа в хранилище`, 'upstream_error');
    }

    const isStream = body.stream === true;
    const upstreamPayload = { ...body, model: route.model };
    if (isStream) {
      // Финальный usage-chunk у OpenAI-совместимых провайдеров приходит только
      // при stream_options.include_usage; клиентский объект настроек сохраняем.
      const existingOptions = body.stream_options && typeof body.stream_options === 'object' && !Array.isArray(body.stream_options)
        ? body.stream_options
        : {};
      upstreamPayload.stream_options = { ...existingOptions, include_usage: true };
    }
    let payloadText;
    try {
      payloadText = JSON.stringify(upstreamPayload);
    } catch {
      recordOnce({ status: 'invalid' });
      throw new HttpError(400, 'Не удалось сериализовать тело запроса', 'invalid_request_error');
    }

    // Лимит токенов BYOK-ключа проверяется ДО запроса к провайдеру.
    // Уже начатый запрос не обрывается: учёт идёт после завершения.
    let softDecision = null;
    if (limits) {
      let decision;
      try {
        const subjects = usageHome
          ? teamKeySubjectsForRequest({ home: usageHome, auth, headerDeviceId: auth.actorDeviceId || null })
          : [];
        decision = evaluateRequestLimits({
          limitsStore: limits,
          ledger,
          keyId: meta.keyId,
          keyType: meta.keyType,
          subjects,
          atMs: startedMs,
        });
      } catch {
        recordOnce({ status: 'error' });
        throw new HttpError(500, 'Файл лимитов повреждён: запросы остановлены до исправления', 'server_error');
      }
      if (decision && decision.action === 'block') {
        recordOnce({ status: 'limit_exceeded' });
        throw new HttpError(
          429,
          `Лимит токенов исчерпан: использовано ${decision.used} из ${decision.tokenLimit} за период «${decision.period === 'month' ? 'месяц' : 'день'}». Сброс: ${decision.resetAt}.`,
          'rate_limit_error',
          {
            'Retry-After': String(decision.retryAfterSec),
            'X-BYOKDock-Limit': 'hard',
            'X-BYOKDock-Limit-Used': String(decision.used),
            'X-BYOKDock-Limit-Limit': String(decision.tokenLimit),
            'X-BYOKDock-Limit-Reset': decision.resetAt,
          },
        );
      }
      if (decision && decision.action === 'warn') softDecision = decision;
    }

    const commonHeaders = {
      'X-BYOKDock-Request-Id': requestId,
      ...limitHeaders(softDecision),
    };

    const controller = new AbortController();
    let timedOut = false;
    let clientGone = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }, upstreamTimeoutMs);

    const onClose = () => {
      if (!res.writableEnded) {
        clientGone = true;
        try {
          controller.abort();
        } catch {
          // ignore
        }
      }
    };
    res.on('close', onClose);

    const timeoutError = () => new HttpError(504, 'Превышено время ожидания ответа провайдера', 'gateway_timeout');
    const networkError = () => new HttpError(502, `Не удалось связаться с провайдером «${route.alias}»`, 'upstream_error');
    const brokenError = () => new HttpError(502, `Провайдер «${route.alias}» оборвал ответ`, 'upstream_error');

    try {
      let upstream;
      try {
        upstream = await fetchImpl(joinUrl(provider.baseUrl, '/chat/completions'), {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            Accept: isStream ? 'text/event-stream' : 'application/json',
            'User-Agent': `byokdock/${VERSION}`,
          },
          body: payloadText,
          signal: controller.signal,
        });
      } catch {
        if (clientGone || res.destroyed) {
          recordOnce({ status: 'aborted' });
          return;
        }
        if (timedOut) {
          recordOnce({ status: 'timeout' });
          throw timeoutError();
        }
        recordOnce({ status: 'error' });
        throw networkError();
      }

      if (clientGone || res.destroyed) {
        recordOnce({ status: 'aborted' });
        try {
          await upstream.body?.cancel?.();
        } catch {
          // ignore
        }
        return;
      }

      if (!isStream) {
        let text;
        try {
          text = await upstream.text();
        } catch {
          if (clientGone || res.destroyed) {
            recordOnce({ status: 'aborted' });
            return;
          }
          if (timedOut) {
            recordOnce({ status: 'timeout' });
            throw timeoutError();
          }
          recordOnce({ status: 'upstream_error' });
          throw brokenError();
        }
        const safeText = redact(text, key);

        if (!upstream.ok) {
          recordOnce({ status: 'error' });
          // 4xx JSON-ошибку провайдера (например, 429) отдаём с его статусом,
          // ключ уже вырезан. 5xx и не-JSON ошибки — 502 без подробностей.
          const parsed = tryParseJson(safeText);
          if (upstream.status < 500 && parsed !== undefined && parsed !== null && typeof parsed === 'object') {
            const buf = Buffer.from(JSON.stringify(parsed), 'utf8');
            res.writeHead(upstream.status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Length': buf.length,
              'Cache-Control': 'no-store',
              ...commonHeaders,
            });
            res.end(buf);
            return;
          }
          throw new HttpError(502, `Провайдер вернул ошибку HTTP ${upstream.status}`, 'upstream_error');
        }

        if (upstream.status === 204 || upstream.status === 304) {
          recordOnce({ status: 'ok', ...estimateFields(body, '') });
          res.writeHead(upstream.status, commonHeaders);
          res.end();
          return;
        }
        const parsedResponse = tryParseJson(text);
        const usage = extractUsageFromResponse(parsedResponse);
        if (usage) {
          recordOnce({ ...usage, estimated: false, status: 'ok' });
        } else {
          recordOnce({ ...estimateFields(body, extractCompletionFromResponse(parsedResponse)), status: 'ok' });
        }
        const contentType = upstream.headers.get('content-type') || 'application/json; charset=utf-8';
        const buf = Buffer.from(safeText, 'utf8');
        res.writeHead(upstream.status, {
          'Content-Type': contentType,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
          ...commonHeaders,
        });
        res.end(buf);
        return;
      }

      // stream: true
      if (!upstream.ok) {
        let text;
        try {
          text = await upstream.text();
        } catch {
          if (clientGone || res.destroyed) {
            recordOnce({ status: 'aborted' });
            return;
          }
          if (timedOut) {
            recordOnce({ status: 'timeout' });
            throw timeoutError();
          }
          recordOnce({ status: 'upstream_error' });
          throw brokenError();
        }
        recordOnce({ status: 'error' });
        const parsed = tryParseJson(redact(text, key));
        if (upstream.status < 500 && parsed !== undefined && parsed !== null && typeof parsed === 'object') {
          if (res.headersSent) return;
          const buf = Buffer.from(JSON.stringify(parsed), 'utf8');
          res.writeHead(upstream.status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': buf.length,
            'Cache-Control': 'no-store',
            ...commonHeaders,
          });
          res.end(buf);
          return;
        }
        throw new HttpError(502, `Провайдер вернул ошибку HTTP ${upstream.status}`, 'upstream_error');
      }

      res.writeHead(upstream.status || 200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...commonHeaders,
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      if (!upstream.body) {
        recordOnce({ ...estimateFields(body, ''), status: 'ok' });
        res.end();
        return;
      }

      const parser = createSseUsageParser();
      let streamStatus = 'ok';
      try {
        for await (const chunk of upstream.body) {
          if (res.destroyed) {
            streamStatus = 'aborted';
            break;
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (!buf.length) continue;
          parser.feed(buf);
          if (!res.write(buf)) {
            await waitForDrainOrClose(res);
          }
        }
        if (timedOut) streamStatus = 'timeout';
        else if (clientGone || res.destroyed) streamStatus = 'aborted';
      } catch {
        streamStatus = timedOut ? 'timeout' : ((clientGone || res.destroyed) ? 'aborted' : 'upstream_error');
      }
      const parsedSse = parser.end();
      if (parsedSse.usage) {
        recordOnce({ ...parsedSse.usage, estimated: false, status: streamStatus });
      } else {
        recordOnce({ ...estimateFields(body, parsedSse.completionText), status: streamStatus });
      }
      if (!res.writableEnded) res.end();
    } finally {
      clearTimeout(timer);
      res.removeListener('close', onClose);
      // Если исключение вылетело до recordOnce (например, ошибка сети/таймаут
      // после fetch), фиксируем запрос как ошибку.
      if (!recorded) recordOnce({ status: 'error' });
    }
  }

  return { handleModels, handleProviderModels, handleChat };
}
