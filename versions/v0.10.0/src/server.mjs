import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { VERSION, DEFAULT_PORT } from './config.mjs';
import { extractBearer, verifyHubKey } from './auth.mjs';
import { createProxy, HttpError, readJsonBody, MAX_BODY_BYTES } from './proxy.mjs';
import { createRuntime, RuntimeError } from './runtime.mjs';
import { decorateModelGroups } from './models.mjs';
import { HUB_KEY_ID, UsageLedger, maskByokKey } from './usage-ledger.mjs';
import { LimitsStore, UsageLimitError, limitsSnapshot } from './usage-limits.mjs';
import {
  UsageReportError,
  buildUsageReport,
  parseUsageRange,
} from './usage-report.mjs';
import {
  availableKeys,
  buildKeyMeta,
  readUsageContext,
  resolveUsageAccess,
} from './usage-access.mjs';
import {
  HermesSyncError,
  hermesStatus,
  previewHermesSync,
  syncHermes,
} from './hermes-sync.mjs';

/** Шлюз по умолчанию слушает только loopback; LAN-адрес — только при явном --lan. */
export const HOST = '127.0.0.1';
export const LAN_HOST = '0.0.0.0';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** Только известные файлы UI: никаких путей из запроса и никакого path traversal. */
const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/ui.css', { file: 'ui.css', type: 'text/css; charset=utf-8' }],
  ['/ui.js', { file: 'ui.js', type: 'text/javascript; charset=utf-8' }],
]);

const STATIC_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function sendStatic(res, entry, method = 'GET') {
  let body;
  try {
    body = fs.readFileSync(path.join(PUBLIC_DIR, entry.file));
  } catch {
    sendError(res, 404, 'Не найдено', 'not_found_error');
    return;
  }
  res.writeHead(200, {
    'Content-Type': entry.type,
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': STATIC_CSP,
  });
  if (method === 'HEAD') res.end();
  else res.end(body);
}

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

function methodNotAllowed(res, allow) {
  sendError(res, 405, 'Метод не поддерживается', 'method_not_allowed', { Allow: allow });
}

/**
 * HTTP-сервер BYOK Dock.
 * options:
 *   runtime                  — createRuntime(...) с живым config/keys (основной путь)
 *   config, keys             — для совместимости: обёртываются в read-only runtime
 *   log                      — функция логирования запросов (src/log.mjs)
 *   authRecord | getAuthRecord — запись ключа хаба (или функция, читающая её из config.json)
 *   upstreamTimeoutMs, modelsTimeoutMs, fetchImpl — для тестов
 *   hermesHome               — каталог Hermes (по умолчанию HERMES_HOME или ~/.hermes)
 *   gatewayPort              — порт в base_url для hermes-sync: число или функция,
 *                              возвращающая текущий порт сервера (по умолчанию 8787)
 */
export function createDockServer({
  runtime = null,
  config = null,
  keys = null,
  log = () => {},
  authRecord = null,
  getAuthRecord = null,
  upstreamTimeoutMs,
  modelsTimeoutMs,
  fetchImpl,
  hermesHome = null,
  gatewayPort = DEFAULT_PORT,
  getExtraAuthRecords = null,
  canDeleteProviderDirectly = null,
  usageHome = null,
  usageLedger = null,
  limitsStore = null,
  now = () => Date.now(),
} = {}) {
  const rt = runtime || createRuntime({
    config: config || { providers: {} },
    keys: keys || {},
    fetchImpl,
    modelsTimeoutMs,
  });
  // Usage-ledger и лимиты живут отдельно от vault: $BYOKDOCK_HOME/usage/ и
  // $BYOKDOCK_HOME/usage-limits.json. Без usageHome — только в памяти процесса.
  const ledger = usageLedger || new UsageLedger({ home: usageHome, now });
  const limits = limitsStore || new LimitsStore({ home: usageHome, now });
  const proxy = createProxy({
    runtime: rt,
    fetchImpl,
    upstreamTimeoutMs,
    modelsTimeoutMs,
    ledger,
    limits,
    now,
  });
  const readAuth = typeof getAuthRecord === 'function' ? getAuthRecord : () => authRecord;
  const readExtraAuth = () => {
    if (typeof getExtraAuthRecords !== 'function') return [];
    try {
      const list = getExtraAuthRecords();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  const hermesHomeFor = () => (typeof hermesHome === 'function' ? hermesHome() : hermesHome);
  const gatewayPortFor = () => {
    let value = gatewayPort;
    if (typeof value === 'function') {
      try {
        value = value();
      } catch {
        value = null;
      }
    }
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : DEFAULT_PORT;
  };

  const server = http.createServer((req, res) => {
    const started = performance.now();
    const method = req.method || 'GET';
    let pathname = '/';
    let searchParams = new URLSearchParams();
    let badUrl = false;
    try {
      const parsed = new URL(req.url || '/', `http://${HOST}`);
      pathname = parsed.pathname;
      searchParams = parsed.searchParams;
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

    let record = null;
    try {
      record = readAuth();
    } catch {
      record = null;
    }

    let contextCache = null;
    const usageContext = () => {
      if (contextCache === null) {
        try {
          contextCache = usageHome ? readUsageContext(usageHome) : { team: null, localDevice: null, keys: [] };
        } catch {
          contextCache = { team: null, localDevice: null, keys: [] };
        }
      }
      return contextCache;
    };

    /**
     * Проверить Bearer-ключ хаба (или командный/личный BYOK-ключ).
     * Возвращает объект с атрибуцией (keyId/keyType/маска/устройство/команда)
     * или null. Сырой токен нигде, кроме памяти запроса, не сохраняется.
     */
    const authenticate = () => {
      const token = extractBearer(req.headers.authorization);
      if (!token) return null;
      const ctx = usageContext();
      const teamId = ctx.team && typeof ctx.team.id === 'string' ? ctx.team.id : null;
      const deviceNameById = new Map();
      if (ctx.localDevice) deviceNameById.set(ctx.localDevice.deviceId, ctx.localDevice.name);
      if (ctx.team && Array.isArray(ctx.team.members)) {
        for (const member of ctx.team.members) {
          if (member && typeof member.deviceId === 'string' && typeof member.name === 'string') {
            deviceNameById.set(member.deviceId, member.name);
          }
        }
      }
      if (record && verifyHubKey(token, record)) {
        const local = ctx.localDevice;
        return {
          token,
          keyId: HUB_KEY_ID,
          keyType: 'hub',
          keyLabel: 'Ключ хаба',
          keyMask: maskByokKey(token),
          deviceId: local ? local.deviceId : null,
          deviceName: local ? local.name : null,
          teamId,
        };
      }
      for (const extra of readExtraAuth()) {
        if (extra && verifyHubKey(token, extra)) {
          const keyType = extra.type === 'personal' || extra.type === 'team' ? extra.type : 'unknown';
          const deviceId = keyType === 'personal' && typeof extra.deviceId === 'string' ? extra.deviceId : null;
          return {
            token,
            keyId: typeof extra.keyId === 'string' ? extra.keyId : 'unknown',
            keyType,
            keyLabel: typeof extra.label === 'string' ? extra.label : null,
            keyMask: maskByokKey(token),
            deviceId,
            deviceName: deviceId ? (deviceNameById.get(deviceId) || null) : null,
            teamId,
          };
        }
      }
      return null;
    };

    const requireAuth = () => {
      const auth = authenticate();
      if (!auth) {
        sendError(
          res,
          401,
          'Неверный или отсутствующий ключ. Используйте: Authorization: Bearer <byokdock_...>',
          'authentication_error',
          { 'WWW-Authenticate': 'Bearer' },
        );
        return null;
      }
      return auth;
    };

    const handleApi = async (auth) => {
      /* ---------------- v0.10.0: аналитика и лимиты ---------------- */
      const forbidden = (manage) => {
        sendError(
          res,
          403,
          manage
            ? 'Недостаточно прав для изменения лимитов: нужно право keys.manage (владелец или основное устройство).'
            : 'Недостаточно прав для просмотра аналитики: нужно право keys.view (владелец, основное устройство или keys.manage).',
          'forbidden',
        );
      };
      const limitMetaState = () => {
        const records = ledger.all();
        const meta = buildKeyMeta({ home: usageHome, records });
        const snapshot = limitsSnapshot({ limitsStore: limits, ledger, atMs: now(), keyMeta: meta });
        const keys = availableKeys({ home: usageHome, ledgerRecords: records, limitsStore: limits });
        return { meta, snapshot, keys };
      };

      if (pathname === '/api/usage') {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const access = resolveUsageAccess({ home: usageHome, auth, manage: false });
        if (!access.allowed) {
          forbidden(false);
          return;
        }
        let range;
        try {
          range = parseUsageRange(searchParams, now());
        } catch (err) {
          if (err instanceof UsageReportError) {
            throw new HttpError(err.status, err.message, 'invalid_request_error');
          }
          throw err;
        }
        const manageAccess = resolveUsageAccess({ home: usageHome, auth, manage: true });
        const records = ledger.between(range.fromMs, range.toMs);
        const meta = buildKeyMeta({ home: usageHome, records: ledger.all() });
        const report = buildUsageReport({
          records,
          keyMeta: meta,
          limits: limitsSnapshot({ limitsStore: limits, ledger, atMs: now(), keyMeta: meta }),
          availableKeys: availableKeys({ home: usageHome, ledgerRecords: ledger.all(), limitsStore: limits }),
          range,
          bucket: range.bucket,
          nowMs: now(),
          teamName: access.teamName || null,
          canManageLimits: manageAccess.allowed,
        });
        sendJson(res, 200, report);
        return;
      }

      const isLimitsList = pathname === '/api/usage/limits' || pathname === '/api/limits';
      if (isLimitsList) {
        const access = resolveUsageAccess({ home: usageHome, auth, manage: false });
        if (!access.allowed) {
          forbidden(false);
          return;
        }
        if (method === 'GET') {
          const manageAccess = resolveUsageAccess({ home: usageHome, auth, manage: true });
          const state = limitMetaState();
          sendJson(res, 200, {
            generatedAt: new Date(now()).toISOString(),
            limits: state.snapshot,
            keys: state.keys,
            capabilities: { canManageLimits: manageAccess.allowed },
          });
          return;
        }
        if (method === 'POST' || method === 'PUT') {
          const manageAccess = resolveUsageAccess({ home: usageHome, auth, manage: true });
          if (!manageAccess.allowed) {
            forbidden(true);
            return;
          }
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new HttpError(400, 'Тело запроса должно быть JSON-объектом', 'invalid_request_error');
          }
          let saved;
          try {
            saved = limits.set(body, { actor: auth.keyId });
          } catch (err) {
            if (err instanceof UsageLimitError) throw new HttpError(400, err.message, 'invalid_request_error');
            throw err;
          }
          const state = limitMetaState();
          sendJson(res, 200, {
            limit: saved,
            limits: state.snapshot,
            keys: state.keys,
            capabilities: { canManageLimits: true },
          });
          return;
        }
        return methodNotAllowed(res, 'GET, POST, PUT');
      }

      const limitsKeyMatch = /^\/api\/usage\/limits\/([^/]+)$/.exec(pathname)
        || /^\/api\/limits\/([^/]+)$/.exec(pathname);
      if (limitsKeyMatch) {
        if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE');
        const manageAccess = resolveUsageAccess({ home: usageHome, auth, manage: true });
        if (!manageAccess.allowed) {
          forbidden(true);
          return;
        }
        let keyId;
        try {
          keyId = decodeURIComponent(limitsKeyMatch[1]);
        } catch {
          throw new HttpError(400, 'Некорректный keyId в пути', 'invalid_request_error');
        }
        let existed;
        try {
          existed = limits.remove(keyId);
        } catch (err) {
          if (err instanceof UsageLimitError) throw new HttpError(400, err.message, 'invalid_request_error');
          throw err;
        }
        const state = limitMetaState();
        sendJson(res, 200, {
          removed: keyId,
          existed,
          limits: state.snapshot,
          keys: state.keys,
          capabilities: { canManageLimits: true },
        });
        return;
      }

      if (pathname === '/api/summary') {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const providers = rt.listProviders();
        const groups = await rt.catalog.get();
        const mode = rt.getSettings().modelDisplayMode;
        let models = 0;
        for (const group of groups) models += Array.isArray(group.entries) ? group.entries.length : 0;
        const status = hermesStatus({
          aliases: providers.filter((provider) => provider.hasKey).map((provider) => provider.alias),
          hermesHome: hermesHomeFor(),
        });
        sendJson(res, 200, {
          version: VERSION,
          providers: providers.length,
          models,
          modelDisplayMode: mode,
          hermes: status,
        });
        return;
      }

      if (pathname === '/api/providers') {
        if (method === 'GET') {
          sendJson(res, 200, { providers: rt.listProviders() });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new HttpError(400, 'Тело запроса должно быть JSON-объектом', 'invalid_request_error');
          }
          const provider = rt.addProvider(body);
          logCtx.alias = provider.alias;
          sendJson(res, 201, { provider });
          return;
        }
        return methodNotAllowed(res, 'GET, POST');
      }

      const providerMatch = /^\/api\/providers\/([^/]+)$/.exec(pathname);
      if (providerMatch) {
        if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE');
        let alias;
        try {
          alias = decodeURIComponent(providerMatch[1]);
        } catch {
          throw new HttpError(400, 'Некорректный alias в пути', 'invalid_request_error');
        }
        const directAllowed = typeof canDeleteProviderDirectly === 'function' ? Boolean(canDeleteProviderDirectly()) : true;
        if (!directAllowed) {
          throw new HttpError(
            409,
            'Удалить ключ без голосования нельзя: в команде удаление выполняется только через голосование устройств.',
            'vote_required',
          );
        }
        const result = rt.removeProvider(alias);
        logCtx.alias = result.alias;
        sendJson(res, 200, { removed: result.alias });
        return;
      }

      if (pathname === '/api/models') {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const groups = await rt.catalog.get();
        sendJson(res, 200, {
          modelDisplayMode: rt.getSettings().modelDisplayMode,
          groups: decorateModelGroups(groups),
        });
        return;
      }

      if (pathname === '/api/settings') {
        if (method === 'GET') {
          sendJson(res, 200, rt.getSettings());
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new HttpError(400, 'Тело запроса должно быть JSON-объектом', 'invalid_request_error');
          }
          sendJson(res, 200, rt.setSettings(body));
          return;
        }
        return methodNotAllowed(res, 'GET, POST');
      }

      if (pathname === '/api/hermes/preview') {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const providers = (await rt.hermesProviders()).filter((item) => item.models.length > 0);
        const prune = searchParams.get('prune') === '1' || searchParams.get('prune') === 'true';
        const preview = previewHermesSync({
          providers,
          hermesHome: hermesHomeFor(),
          prune,
          port: gatewayPortFor(),
        });
        sendJson(res, 200, preview);
        return;
      }

      if (pathname === '/api/hermes/sync') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await readJsonBody(req, MAX_BODY_BYTES, { allowEmpty: true });
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpError(400, 'Тело запроса должно быть JSON-объектом', 'invalid_request_error');
        }
        const providers = (await rt.hermesProviders()).filter((item) => item.models.length > 0);
        const result = syncHermes({
          providers,
          hermesHome: hermesHomeFor(),
          prune: body.prune === true,
          hubKey: auth.token,
          verifyHubKey: (key) => (record && verifyHubKey(key, record)) || readExtraAuth().some((extra) => extra && verifyHubKey(key, extra)),
          port: gatewayPortFor(),
        });
        sendJson(res, 200, result);
        return;
      }

      sendError(res, 404, 'Не найдено', 'not_found_error');
    };

    const run = async () => {
      if (badUrl) {
        sendError(res, 400, 'Некорректный URL', 'invalid_request_error');
        return;
      }

      // Подхватить изменения config.json/vault.enc, сделанные из CLI при
      // запущенном serve (provider add/remove, key reset).
      try {
        rt.refresh();
      } catch {
        // refresh сам не бросает; на всякий случай не роняем запрос
      }

      if (pathname === '/health') {
        if (method !== 'GET') {
          sendError(res, 405, 'Метод не поддерживается', 'method_not_allowed', { Allow: 'GET' });
          return;
        }
        sendJson(res, 200, { ok: true, version: VERSION });
        return;
      }

      const staticEntry = STATIC_FILES.get(pathname);
      if (staticEntry) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendError(res, 405, 'Метод не поддерживается', 'method_not_allowed', { Allow: 'GET, HEAD' });
          return;
        }
        sendStatic(res, staticEntry, method);
        return;
      }

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        const auth = requireAuth();
        if (!auth) return;
        await handleApi(auth);
        return;
      }

      if (pathname === '/v1' || pathname.startsWith('/v1/')) {
        const auth = requireAuth();
        if (!auth) return;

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
          await proxy.handleChat(req, res, logCtx, { auth });
          return;
        }

        sendError(res, 404, 'Не найдено', 'not_found_error');
        return;
      }

      if (pathname.startsWith('/p/')) {
        const auth = requireAuth();
        if (!auth) return;
        const segments = pathname.split('/');
        const rawAlias = segments[2] || '';
        let alias;
        try {
          alias = decodeURIComponent(rawAlias);
        } catch {
          throw new HttpError(400, 'Некорректный alias в пути', 'invalid_request_error');
        }
        if (!alias || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(alias)) {
          sendError(res, 404, `Провайдер «${alias}» не найден`, 'not_found_error');
          return;
        }
        const subPath = `/${segments.slice(3).join('/')}`;
        if (subPath === '/v1/models') {
          if (method !== 'GET') {
            sendError(res, 405, 'Метод не поддерживается', 'method_not_allowed', { Allow: 'GET' });
            return;
          }
          const result = await proxy.handleProviderModels(alias);
          sendJson(res, 200, result);
          return;
        }
        if (subPath === '/v1/chat/completions') {
          if (method !== 'POST') {
            sendError(res, 405, 'Метод не поддерживается', 'method_not_allowed', { Allow: 'POST' });
            return;
          }
          await proxy.handleChat(req, res, logCtx, { forceAlias: alias, auth });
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
      } else if (err instanceof RuntimeError) {
        sendError(res, err.status, err.message, err.type);
      } else if (err instanceof HermesSyncError) {
        const payload = { error: { message: err.message, type: err.type } };
        if (err.fragment) payload.fragment = err.fragment;
        sendJson(res, err.status, payload);
      } else if (err instanceof UsageLimitError) {
        sendError(res, 500, err.message, 'server_error');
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
