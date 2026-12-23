import { splitModel } from './providers.mjs';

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
 */
export function readJsonBody(req, limit = MAX_BODY_BYTES) {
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
        reject(new HttpError(400, 'Пустое тело запроса: ожидался JSON', 'invalid_request_error'));
        return;
      }
      try {
        resolve(JSON.parse(text));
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
 * OpenAI-совместимый прокси: /v1/models и /v1/chat/completions.
 * Ключи провайдеров приходят только из расшифрованного vault (аргумент keys).
 */
export function createProxy({
  config,
  keys = {},
  fetchImpl = globalThis.fetch,
  upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  modelsTimeoutMs = DEFAULT_MODELS_TIMEOUT_MS,
} = {}) {
  const providers = config && config.providers && typeof config.providers === 'object' ? config.providers : {};

  async function fetchProviderModels(provider, key) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), modelsTimeoutMs);
    try {
      const response = await fetchImpl(joinUrl(provider.baseUrl, '/models'), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
          'User-Agent': 'byokdock/0.1.0',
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
      const out = [];
      for (const item of list) {
        const id = typeof item === 'string' ? item : item && typeof item.id === 'string' ? item.id : null;
        if (id && !out.includes(id)) out.push(id);
      }
      return out;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** Собрать список моделей всех провайдеров; ошибка одного не роняет остальных. */
  async function handleModels() {
    const data = [];
    const seen = new Set();
    for (const provider of Object.values(providers)) {
      if (!provider || typeof provider !== 'object' || typeof provider.alias !== 'string' || typeof provider.baseUrl !== 'string') {
        continue;
      }
      try {
        let models = Array.isArray(provider.models) && provider.models.length > 0 ? provider.models : null;
        if (!models) {
          const key = Object.hasOwn(keys, provider.alias) ? keys[provider.alias] : null;
          if (typeof key !== 'string' || !key) continue;
          models = await fetchProviderModels(provider, key);
        }
        for (const model of models) {
          if (typeof model !== 'string' || !model) continue;
          const id = `${provider.alias}/${model}`;
          if (seen.has(id)) continue;
          seen.add(id);
          data.push({ id, object: 'model', owned_by: provider.alias });
        }
      } catch {
        // повреждённая запись провайдера не должна ломать /v1/models
      }
    }
    return { object: 'list', data };
  }

  async function handleChat(req, res, logCtx = {}) {
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Тело запроса должно быть JSON-объектом', 'invalid_request_error');
    }
    if (typeof body.model !== 'string' || !body.model.trim()) {
      throw new HttpError(400, 'Поле "model" обязательно. Формат: alias/model', 'invalid_request_error');
    }
    const route = splitModel(body.model);
    if (!route) {
      throw new HttpError(400, 'Модель должна быть в формате alias/model (например, deepseek/deepseek-chat)', 'invalid_request_error');
    }
    logCtx.alias = route.alias;
    logCtx.model = route.model;

    const provider = Object.hasOwn(providers, route.alias) ? providers[route.alias] : null;
    if (!provider || typeof provider !== 'object' || typeof provider.baseUrl !== 'string') {
      throw new HttpError(404, `Провайдер «${route.alias}» не найден. Формат модели: alias/model`, 'not_found_error');
    }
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
            'User-Agent': 'byokdock/0.1.0',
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

  return { handleModels, handleChat };
}
