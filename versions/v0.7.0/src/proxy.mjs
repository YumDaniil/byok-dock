import { VERSION } from './config.mjs';
import { splitModel } from './providers.mjs';
import {
  buildDisplayCatalog,
  createModelCatalog,
  parsePrefixedModel,
} from './models.mjs';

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

/**
 * OpenAI-совместимый прокси: /v1/models и /v1/chat/completions,
 * а также /p/<alias>/v1/... (force-alias). Ключи провайдеров приходят
 * только из расшифрованного vault (runtime.keys или аргумент keys).
 */
export function createProxy({
  runtime = null,
  config = null,
  keys = {},
  fetchImpl = globalThis.fetch,
  upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  modelsTimeoutMs = DEFAULT_MODELS_TIMEOUT_MS,
  catalog = null,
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
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Тело запроса должно быть JSON-объектом', 'invalid_request_error');
    }
    if (typeof body.model !== 'string' || !body.model.trim()) {
      throw new HttpError(400, 'Поле "model" обязательно. Формат: alias/model или [alias] Название', 'invalid_request_error');
    }
    const route = await resolveChatRoute(body.model, forceAlias);
    logCtx.alias = route.alias;
    logCtx.model = route.model;

    const provider = findProvider(route.alias);
    if (!provider) {
      throw new HttpError(404, `Провайдер «${route.alias}» не найден. Формат модели: alias/model`, 'not_found_error');
    }
    const keys = currentKeys();
    const key = Object.hasOwn(keys, route.alias) ? keys[route.alias] : null;
    if (typeof key !== 'string' || key.length === 0) {
      throw new HttpError(502, `Для провайдера «${route.alias}» нет ключа в хранилище`, 'upstream_error');
    }

    const upstreamPayload = { ...body, model: route.model };
    let payloadText;
    try {
      payloadText = JSON.stringify(upstreamPayload);
    } catch {
      throw new HttpError(400, 'Не удалось сериализовать тело запроса', 'invalid_request_error');
    }
    const isStream = body.stream === true;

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
        if (clientGone || res.destroyed) return;
        if (timedOut) throw timeoutError();
        throw networkError();
      }

      if (clientGone || res.destroyed) {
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
          if (clientGone || res.destroyed) return;
          if (timedOut) throw timeoutError();
          throw brokenError();
        }
        const safeText = redact(text, key);

        if (!upstream.ok) {
          // 4xx JSON-ошибку провайдера (например, 429) отдаём с его статусом,
          // ключ уже вырезан. 5xx и не-JSON ошибки — 502 без подробностей.
          const parsed = tryParseJson(safeText);
          if (upstream.status < 500 && parsed !== undefined && parsed !== null && typeof parsed === 'object') {
            const buf = Buffer.from(JSON.stringify(parsed), 'utf8');
            res.writeHead(upstream.status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Length': buf.length,
              'Cache-Control': 'no-store',
            });
            res.end(buf);
            return;
          }
          throw new HttpError(502, `Провайдер вернул ошибку HTTP ${upstream.status}`, 'upstream_error');
        }

        if (upstream.status === 204 || upstream.status === 304) {
          res.writeHead(upstream.status);
          res.end();
          return;
        }
        const contentType = upstream.headers.get('content-type') || 'application/json; charset=utf-8';
        const buf = Buffer.from(safeText, 'utf8');
        res.writeHead(upstream.status, {
          'Content-Type': contentType,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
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
          if (clientGone || res.destroyed) return;
          if (timedOut) throw timeoutError();
          throw brokenError();
        }
        const parsed = tryParseJson(redact(text, key));
        if (upstream.status < 500 && parsed !== undefined && parsed !== null && typeof parsed === 'object') {
          if (res.headersSent) return;
          const buf = Buffer.from(JSON.stringify(parsed), 'utf8');
          res.writeHead(upstream.status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': buf.length,
            'Cache-Control': 'no-store',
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
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      if (!upstream.body) {
        res.end();
        return;
      }
      try {
        for await (const chunk of upstream.body) {
          if (res.destroyed) break;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (!buf.length) continue;
          if (!res.write(buf)) {
            await waitForDrainOrClose(res);
          }
        }
      } catch {
        // таймаут/обрыв upstream или отмена клиента — закрываем поток
      }
      if (!res.writableEnded) res.end();
    } finally {
      clearTimeout(timer);
      res.removeListener('close', onClose);
    }
  }

  return { handleModels, handleProviderModels, handleChat };
}
