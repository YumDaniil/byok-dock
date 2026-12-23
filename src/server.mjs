import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { VERSION } from './config.mjs';
import { extractBearer, verifyHubKey } from './auth.mjs';
import { createProxy, HttpError } from './proxy.mjs';

/** Шлюз слушает только loopback; другого адреса у v0.1 нет. */
export const HOST = '127.0.0.1';

function sendJson(res, status, payload, headers = {}) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

export function sendError(res, status, message, type = 'api_error', headers = {}) {
  sendJson(res, status, { error: { message, type } }, headers);
}

/**
 * HTTP-сервер BYOK Dock.
 * options:
 *   config, keys             — конфиг и расшифрованные ключи провайдеров
 *   log                      — функция логирования запросов (src/log.mjs)
 *   authRecord | getAuthRecord — запись ключа хаба (или функция, читающая её из config.json)
 *   upstreamTimeoutMs, modelsTimeoutMs, fetchImpl — для тестов
 */
export function createDockServer({
  config,
  keys = {},
  log = () => {},
  authRecord = null,
  getAuthRecord = null,
  upstreamTimeoutMs,
  modelsTimeoutMs,
  fetchImpl,
} = {}) {
  const proxy = createProxy({ config, keys, fetchImpl, upstreamTimeoutMs, modelsTimeoutMs });
  const readAuth = typeof getAuthRecord === 'function' ? getAuthRecord : () => authRecord;

  const server = http.createServer((req, res) => {
    const started = performance.now();
    const method = req.method || 'GET';
    let pathname = '/';
    let badUrl = false;
    try {
      const parsed = new URL(req.url || '/', `http://${HOST}`);
      pathname = parsed.pathname;
    } catch {
      badUrl = true;
    }

    const logCtx = { alias: null, model: null };
    let logged = false;
    const writeLog = (status) => {
      if (logged) return;
      logged = true;
      log({
        method,
        path: pathname,
        status,
        ms: performance.now() - started,
        alias: logCtx.alias,
        model: logCtx.model,
      });
    };
    res.on('finish', () => writeLog(res.statusCode));
    res.on('close', () => {
      if (!res.writableFinished) writeLog(499);
    });

    const run = async () => {
      if (badUrl) {
        sendError(res, 400, 'Некорректный URL', 'invalid_request_error');
        return;
      }

      if (pathname === '/health') {
        if (method !== 'GET') {
          sendError(res, 405, 'Метод не поддерживается', 'method_not_allowed', { Allow: 'GET' });
          return;
        }
        sendJson(res, 200, { ok: true, version: VERSION });
        return;
      }

      if (pathname === '/v1' || pathname.startsWith('/v1/')) {
        let record = null;
        try {
          record = readAuth();
        } catch {
          record = null;
        }
        const token = extractBearer(req.headers.authorization);
        if (!token || !record || !verifyHubKey(token, record)) {
          sendError(
            res,
            401,
            'Неверный или отсутствующий ключ. Используйте: Authorization: Bearer <byokdock_...>',
            'authentication_error',
            { 'WWW-Authenticate': 'Bearer' },
          );
          return;
        }

        if (pathname === '/v1/models') {
          if (method !== 'GET') {
            sendError(res, 405, 'Метод не поддерживается', 'method_not_allowed', { Allow: 'GET' });
            return;
          }
          const result = await proxy.handleModels();
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/v1/chat/completions') {
          if (method !== 'POST') {
            sendError(res, 405, 'Метод не поддерживается', 'method_not_allowed', { Allow: 'POST' });
            return;
          }
          await proxy.handleChat(req, res, logCtx);
          return;
        }

        sendError(res, 404, 'Не найдено', 'not_found_error');
        return;
      }

      sendError(res, 404, 'Не найдено', 'not_found_error');
    };

    run().catch((err) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof HttpError) {
        sendError(res, err.status, err.message, err.type, err.headers);
      } else {
        sendError(res, 500, 'Внутренняя ошибка шлюза', 'server_error');
      }
    });
  });

  server.on('clientError', (err, socket) => {
    if (socket && socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  return server;
}
