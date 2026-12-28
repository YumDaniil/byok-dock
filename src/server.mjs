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
import { LimitsStore, UsageLimitError, limitsSnapshot, subjectLimitsSnapshot } from './usage-limits.mjs';
import {
  UsageReportError,
  buildUsageReport,
  parseUsageRange,
} from './usage-report.mjs';
import {
  availableKeys,
  buildKeyMeta,
  findTeamRecord,
  limitTargetInfo,
  readUsageContext,
  resolveUsageAccess,
  teamKeyInfo,
} from './usage-access.mjs';
import {
  HermesSyncError,
  hermesStatus,
  previewHermesSync,
  syncHermes,
} from './hermes-sync.mjs';
import { AccountError, AccountStore, SESSION_PREFIX } from './accounts.mjs';
import { CloudClient, CloudClientError } from './cloud-client.mjs';
import { CloudTeamsError } from './cloud-teams.mjs';
import { CloudPersonalError } from './cloud-personal.mjs';
import { CloudGatewayAgent } from './cloud-gateway-agent.mjs';
import { buildPublicAnalytics } from './public-analytics.mjs';
import { TeamStore } from './team.mjs';
import {
  RelayConfigError,
  loadRelayConfig,
  publicRelayConfig,
  saveRelayConfig,
} from './relay-config.mjs';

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
  accountStore = null,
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
  // v0.11.0: аккаунты/профили/подтверждение — локальный account-сервис в
  // $BYOKDOCK_HOME/accounts.json (без внешнего VPS). Без usageHome —
  // account-маршруты отвечают 503 not_configured.
  const accounts = accountStore || (usageHome ? new AccountStore({ home: usageHome, now }) : null);
  const teamStoreFor = () => (usageHome ? new TeamStore({ home: usageHome, now }) : null);
  // v0.18.0: облачный аккаунт и синхронизация через VPS. Без usageHome — 503.
  let cloudClient = null;
  let cloudGatewayAgent = null;
  const getCloudClient = () => {
    if (!usageHome) throw new HttpError(503, 'Облачный аккаунт недоступен: сервер запущен без каталога данных (BYOKDOCK_HOME).', 'not_configured');
    if (!cloudClient) cloudClient = new CloudClient({ home: usageHome, now });
    return cloudClient;
  };
  const localAgentPort = () => {
    try {
      const addr = server.address();
      if (addr && typeof addr === 'object' && Number.isInteger(addr.port) && addr.port > 0) return addr.port;
    } catch { /* сервер ещё не слушает */ }
    return gatewayPortFor();
  };
  const getGatewayAgent = () => {
    if (!usageHome) throw new HttpError(503, 'Облачный шлюз недоступен: сервер запущен без каталога данных (BYOKDOCK_HOME).', 'not_configured');
    if (!cloudGatewayAgent) cloudGatewayAgent = new CloudGatewayAgent({ home: usageHome, port: localAgentPort(), now, log: null });
    return cloudGatewayAgent;
  };
  function syncCloudGateway() {
    if (!usageHome) return null;
    let client = null;
    try { client = getCloudClient(); } catch { return null; }
    const enabled = Boolean(client && client.config && client.config.token && client.config.gatewayEnabled);
    try {
      if (!enabled) {
        if (cloudGatewayAgent) cloudGatewayAgent.stop();
        return cloudGatewayAgent ? cloudGatewayAgent.status() : null;
      }
      const port = localAgentPort();
      if (cloudGatewayAgent && cloudGatewayAgent.port !== port) {
        cloudGatewayAgent.stop();
        cloudGatewayAgent = null;
      }
      const agent = getGatewayAgent();
      agent.start();
      try { agent.refreshKeys(); } catch { /* ключи обновятся при следующем статусе/синхронизации */ }
      return agent.status();
    } catch {
      return cloudGatewayAgent ? cloudGatewayAgent.status() : null;
    }
  }
  const proxy = createProxy({
    runtime: rt,
    fetchImpl,
    upstreamTimeoutMs,
    modelsTimeoutMs,
    ledger,
    limits,
    usageHome,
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
      const rawHeaderDevice = req.headers['x-byokdock-device'];
      const headerDeviceId = typeof rawHeaderDevice === 'string' && /^dev_[0-9a-f]{16}$/.test(rawHeaderDevice.trim())
        ? rawHeaderDevice.trim()
        : null;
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
          const keyType = extra.type === 'personal' || extra.type === 'team' || extra.type === 'personal-outside'
            ? extra.type
            : 'unknown';
          const deviceId = (keyType === 'personal' || keyType === 'personal-outside') && typeof extra.deviceId === 'string'
            ? extra.deviceId
            : null;
          const extraTeamId = keyType === 'personal-outside'
            ? null
            : (typeof extra.teamId === 'string' && /^team_[0-9a-f]{8,32}$/.test(extra.teamId) ? extra.teamId : teamId);
          return {
            token,
            keyId: typeof extra.keyId === 'string' ? extra.keyId : 'unknown',
            keyType,
            keyLabel: typeof extra.label === 'string' ? extra.label : null,
            keyMask: maskByokKey(token),
            deviceId,
            deviceName: deviceId ? (deviceNameById.get(deviceId) || null) : null,
            teamId: extraTeamId,
            actorDeviceId: headerDeviceId,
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

    /* ------------------------- v0.11.0: аккаунты ------------------------- */

    const requireAccountStore = () => {
      if (!accounts) {
        throw new HttpError(
          503,
          'Аккаунты не настроены: сервер запущен без каталога данных (BYOKDOCK_HOME).',
          'not_configured',
        );
      }
      return accounts;
    };

    const requireAccountSession = () => {
      const token = extractBearer(req.headers.authorization);
      if (!token || !token.startsWith(SESSION_PREFIX)) {
        throw new AccountError('Требуется вход в аккаунт', 'ACCOUNT_UNAUTHORIZED', 401);
      }
      const auth = requireAccountStore().authenticate(token);
      return { ...auth, token };
    };

    const requireHubOrSession = () => {
      const token = extractBearer(req.headers.authorization);
      if (!token) throw new AccountError('Требуется ключ хаба или сессия аккаунта', 'ACCOUNT_UNAUTHORIZED', 401);
      if (token.startsWith(SESSION_PREFIX)) {
        requireAccountStore().authenticate(token);
        return { kind: 'account', token };
      }
      const hub = authenticate();
      if (!hub) throw new AccountError('Требуется ключ хаба или сессия аккаунта', 'ACCOUNT_UNAUTHORIZED', 401);
      return { kind: 'hub', auth: hub };
    };

    const readBodyObject = async (allowEmpty = false) => {
      const body = await readJsonBody(req, MAX_BODY_BYTES, { allowEmpty });
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, 'Тело запроса должно быть JSON-объектом', 'invalid_request_error');
      }
      return body;
    };

    const authPayload = (result) => ({
      account: result.account,
      token: result.session.token,
      session: result.session.session,
    });

    const localDeviceInfo = () => {
      const store = teamStoreFor();
      if (!store) return null;
      const device = store.ensureIdentity();
      return {
        store,
        team: store.getTeam(),
        device: {
          deviceId: device.deviceId,
          name: device.name,
          publicKey: device.publicKey,
          platform: device.platform,
        },
      };
    };

    const handleAccountApi = async () => {
      const store = requireAccountStore();
      const method = req.method || 'GET';

      if (pathname === '/api/account/register') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await readBodyObject();
        const result = store.register(body);
        sendJson(res, 201, authPayload(result));
        return;
      }

      if (pathname === '/api/account/login') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await readBodyObject();
        const local = usageHome ? readUsageContext(usageHome).localDevice : null;
        const result = store.login({
          login: body.login,
          password: body.password,
          deviceId: local ? local.deviceId : null,
        });
        sendJson(res, 200, authPayload(result));
        return;
      }

      if (pathname === '/api/account/recover') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await readBodyObject();
        const local = localDeviceInfo();
        if (!local) throw new HttpError(503, 'Восстановление недоступно: нет каталога устройства.', 'not_configured');
        const result = store.recoverDevice({
          login: body.login,
          password: body.password,
          lostDeviceId: body.lostDeviceId,
          newDevice: local.device,
          teamStore: local.store,
        });
        sendJson(res, 200, {
          ...authPayload(result),
          recovered: result.recovered,
        });
        return;
      }

      if (pathname === '/api/account/byok/confirm') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        requireHubOrSession();
        const body = await readBodyObject();
        const result = store.confirmByokCode({ requestId: body.requestId, code: body.code });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/account/byok/requests') {
        if (method === 'POST') {
          // Запрос от интеграции (Hermes и др.) — по ключу хаба, без сессии.
          const auth = authenticate();
          if (!auth) {
            sendError(res, 401, 'Неверный или отсутствующий ключ. Используйте: Authorization: Bearer <byokdock_...>', 'authentication_error', { 'WWW-Authenticate': 'Bearer' });
            return;
          }
          const body = await readBodyObject(true);
          const local = usageHome ? readUsageContext(usageHome).localDevice : null;
          const deviceId = typeof body.deviceId === 'string' && body.deviceId ? body.deviceId : (local ? local.deviceId : null);
          if (!deviceId) throw new HttpError(400, 'Не удалось определить устройство для подтверждения', 'invalid_request_error');
          const result = store.requestByokConnection({
            deviceId,
            client: body.client,
            keyId: body.keyId,
            keyLabel: body.keyLabel,
          });
          sendJson(res, 200, result);
          return;
        }
        if (method === 'GET') {
          const auth = requireAccountSession();
          sendJson(res, 200, store.listByokConnections(auth.token));
          return;
        }
        return methodNotAllowed(res, 'GET, POST');
      }

      const byokActionMatch = /^\/api\/account\/byok\/requests\/([^/]+)\/(code|approve)$/.exec(pathname);
      if (byokActionMatch) {
        const requestId = decodeURIComponent(byokActionMatch[1]);
        const action = byokActionMatch[2];
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const auth = requireAccountSession();
        if (action === 'code') {
          sendJson(res, 200, store.issueByokCode(auth.token, requestId));
          return;
        }
        sendJson(res, 200, store.approveByokInProfile(auth.token, requestId));
        return;
      }

      const byokRequestMatch = /^\/api\/account\/byok\/requests\/([^/]+)$/.exec(pathname);
      if (byokRequestMatch) {
        if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE');
        const requestId = decodeURIComponent(byokRequestMatch[1]);
        const auth = requireAccountSession();
        sendJson(res, 200, store.cancelByokConnection(auth.token, requestId));
        return;
      }

      if (pathname === '/api/account/profile') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const auth = requireAccountSession();
        const body = await readBodyObject();
        sendJson(res, 200, store.updateProfile(auth.token, { displayName: body.displayName }));
        return;
      }

      if (pathname === '/api/account/password') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const auth = requireAccountSession();
        const body = await readBodyObject();
        sendJson(res, 200, store.changePassword(auth.token, {
          currentPassword: body.currentPassword,
          newPassword: body.newPassword,
        }));
        return;
      }

      if (pathname === '/api/account/logout') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const auth = requireAccountSession();
        sendJson(res, 200, store.logout(auth.token));
        return;
      }

      if (pathname === '/api/account/sessions') {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const auth = requireAccountSession();
        sendJson(res, 200, store.listSessions(auth.token));
        return;
      }

      const sessionMatch = /^\/api\/account\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE');
        const auth = requireAccountSession();
        const sessionId = decodeURIComponent(sessionMatch[1]);
        sendJson(res, 200, store.revokeSession(auth.token, sessionId));
        return;
      }

      if (pathname === '/api/account/devices/bind') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const auth = requireAccountSession();
        const local = localDeviceInfo();
        if (!local) throw new HttpError(503, 'Привязка устройства недоступна: нет каталога устройства.', 'not_configured');
        const result = store.bindDevice(auth.token, local.device, { team: local.team });
        sendJson(res, 200, result);
        return;
      }

      const deviceMatch = /^\/api\/account\/devices\/([^/]+)$/.exec(pathname);
      if (deviceMatch) {
        if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE');
        const auth = requireAccountSession();
        const deviceId = decodeURIComponent(deviceMatch[1]);
        sendJson(res, 200, store.revokeBoundDevice(auth.token, deviceId));
        return;
      }

      if (pathname === '/api/account/public-analytics') {
        const auth = requireAccountSession();
        if (method === 'GET') {
          sendJson(res, 200, store.getPublicAnalytics(auth.token));
          return;
        }
        if (method === 'POST') {
          const body = await readBodyObject();
          sendJson(res, 200, store.setPublicAnalytics(auth.token, { enabled: body.enabled, include: body.include }));
          return;
        }
        return methodNotAllowed(res, 'GET, POST');
      }

      if (pathname === '/api/account/public-analytics/rotate') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const auth = requireAccountSession();
        sendJson(res, 200, store.rotatePublicAnalyticsSlug(auth.token));
        return;
      }

      if (pathname === '/api/account/relay') {
        const auth = requireAccountSession();
        if (!usageHome) throw new HttpError(503, 'Relay недоступен: нет каталога данных.', 'not_configured');
        if (method === 'GET') {
          let config;
          try {
            config = loadRelayConfig(usageHome);
          } catch (err) {
            if (err instanceof RelayConfigError) throw new HttpError(500, err.message, 'server_error');
            throw err;
          }
          sendJson(res, 200, { relay: publicRelayConfig(config) });
          return;
        }
        if (method === 'POST') {
          const body = await readBodyObject();
          let saved;
          try {
            saved = saveRelayConfig(usageHome, {
              enabled: body.enabled,
              relayUrl: body.relayUrl,
              channelId: body.channelId,
              relayKey: body.relayKey,
            }, { now });
          } catch (err) {
            if (err instanceof RelayConfigError) throw new HttpError(400, err.message, 'invalid_request_error');
            throw err;
          }
          sendJson(res, 200, { relay: publicRelayConfig(saved) });
          return;
        }
        return methodNotAllowed(res, 'GET, POST');
      }

      if (pathname === '/api/account') {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const auth = requireAccountSession();
        sendJson(res, 200, {
          account: auth.account,
          session: auth.session,
          relay: usageHome ? publicRelayConfig((() => {
            try {
              return loadRelayConfig(usageHome);
            } catch {
              return null;
            }
          })()) : null,
        });
        return;
      }

      sendError(res, 404, 'Не найдено', 'not_found_error');
    };

    const handleCloudApi = async () => {
      const method = req.method || 'GET';
      const client = getCloudClient();
      const mapCloudError = (err) => {
        if (err instanceof CloudClientError || err instanceof CloudTeamsError || err instanceof CloudPersonalError) {
          let status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
          // 401 от облака (неверный пароль/сессия) не должен разлогинивать локальный ключ хаба.
          if (status === 401) status = 400;
          throw new HttpError(status, err.message, (err.code || 'cloud_error').toLowerCase());
        }
        throw err;
      };
      try {
        if (pathname === '/api/cloud/status') {
          if (method !== 'GET') return methodNotAllowed(res, 'GET');
          if (usageHome && client.config.gatewayEnabled) {
            try { syncCloudGateway(); } catch { /* статус не должен падать из-за шлюза */ }
          }
          sendJson(res, 200, client.status());
          return;
        }
        const gatewayPayload = (agent) => ({
          ...agent.status(),
          enabled: Boolean(client.config.gatewayEnabled),
          approvals: agent.pendingApprovals(),
          audit: agent.audit(),
          availableKeys: agent.availableKeys(),
          gatewayKeyIds: client.config.gatewayKeyIds || null,
        });
        if (pathname === '/api/cloud/gateway') {
          if (!usageHome) throw new HttpError(503, 'Облачный шлюз недоступен: сервер запущен без каталога данных (BYOKDOCK_HOME).', 'not_configured');
          if (method === 'GET') {
            const agent = getGatewayAgent();
            sendJson(res, 200, gatewayPayload(agent));
            return;
          }
          if (method === 'POST') {
            const body = await readBodyObject();
            const enabled = Boolean(body.enabled);
            if (enabled && !(client.config.token && client.config.account)) {
              throw new CloudClientError('Сначала войдите в облачный аккаунт, чтобы включить облачный шлюз', 'AUTH_REQUIRED', 401);
            }
            client.setGatewayEnabled(enabled);
            if (enabled) syncCloudGateway();
            else if (cloudGatewayAgent) cloudGatewayAgent.stop();
            const agent = getGatewayAgent();
            sendJson(res, 200, gatewayPayload(agent));
            return;
          }
          return methodNotAllowed(res, 'GET, POST');
        }
        if (pathname === '/api/cloud/gateway/approvals') {
          if (!usageHome) throw new HttpError(503, 'Облачный шлюз недоступен: сервер запущен без каталога данных (BYOKDOCK_HOME).', 'not_configured');
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          const agent = getGatewayAgent();
          const id = typeof body.id === 'string' ? body.id : '';
          const options = body.rememberDays === undefined || body.rememberDays === null
            ? {}
            : { rememberDays: body.rememberDays };
          const answered = id ? agent.respondApproval(id, body.approved === true, options) : false;
          if (!answered) {
            throw new HttpError(400, 'Заявка на подтверждение не найдена или уже обработана', 'invalid_request_error');
          }
          sendJson(res, 200, gatewayPayload(agent));
          return;
        }
        if (pathname === '/api/cloud/gateway/keys') {
          if (!usageHome) throw new HttpError(503, 'Облачный шлюз недоступен: сервер запущен без каталога данных (BYOKDOCK_HOME).', 'not_configured');
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const agent = getGatewayAgent();
          const body = await readBodyObject(true);
          if (Object.hasOwn(body, 'keyIds') && body.keyIds !== undefined) {
            if (body.keyIds === null) {
              client.setGatewayKeyIds(null);
            } else {
              if (!Array.isArray(body.keyIds)) {
                throw new HttpError(400, 'Поле keyIds должно быть массивом идентификаторов ключей', 'invalid_request_error');
              }
              const available = new Set(agent.availableKeys().map((key) => key.keyId));
              const keyIds = [];
              for (const item of body.keyIds) {
                if (typeof item !== 'string' || !available.has(item)) {
                  throw new HttpError(400, 'Неизвестный ключ для облачного шлюза', 'invalid_request_error');
                }
                if (!keyIds.includes(item)) keyIds.push(item);
              }
              client.setGatewayKeyIds(keyIds);
            }
          }
          agent.refreshKeys();
          sendJson(res, 200, gatewayPayload(agent));
          return;
        }
        if (pathname === '/api/cloud/teams') {
          if (method === 'GET') {
            sendJson(res, 200, { ok: true, ...(await client.listCloudTeams()) });
            return;
          }
          if (method === 'POST') {
            const body = await readBodyObject();
            const result = await client.createCloudTeam({ name: body.name, localTeamId: body.localTeamId || null });
            sendJson(res, 201, { ok: true, ...result });
            return;
          }
          return methodNotAllowed(res, 'GET, POST');
        }
        if (pathname === '/api/cloud/teams/invite') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          const result = await client.inviteTeam(body.cloudTeamId);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (pathname === '/api/cloud/teams/join') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          const result = await client.joinCloudTeam(body.code);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (pathname === '/api/cloud/teams/sync') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          sendJson(res, 200, { ok: true, ...(await client.syncCloudTeams()) });
          return;
        }
        if (pathname === '/api/cloud/teams/leave') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          sendJson(res, 200, { ok: true, ...(await client.leaveCloudTeam({ cloudTeamId: body.cloudTeamId || null, localTeamId: body.localTeamId || null })) });
          return;
        }
        if (pathname === '/api/cloud/analytics') {
          if (method !== 'GET') return methodNotAllowed(res, 'GET');
          const preset = searchParams.get('preset') || '7d';
          const from = searchParams.get('from');
          const to = searchParams.get('to');
          const refresh = searchParams.get('refresh') !== '0';
          const result = await client.analyticsReport({ preset, from, to, refresh });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (pathname === '/api/cloud/server') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          sendJson(res, 200, client.setServerUrl(body.serverUrl));
          return;
        }
        if (pathname === '/api/cloud/register') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          sendJson(res, 201, await client.register({ nick: body.nick, password: body.password, passwordConfirm: body.passwordConfirm }));
          return;
        }
        if (pathname === '/api/cloud/login') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          sendJson(res, 200, await client.login({ nick: body.nick, password: body.password }));
          return;
        }
        if (pathname === '/api/cloud/recover') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          sendJson(res, 200, await client.recover({ nick: body.nick, recoveryCode: body.recoveryCode, newPassword: body.newPassword }));
          return;
        }
        if (pathname === '/api/cloud/logout') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          sendJson(res, 200, await client.logout());
          return;
        }
        if (pathname === '/api/cloud/refresh') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          sendJson(res, 200, await client.refresh());
          return;
        }
        if (pathname === '/api/cloud/preferences') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          sendJson(res, 200, client.updatePreferences(body));
          return;
        }
        if (pathname === '/api/cloud/sync') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          sendJson(res, 200, await client.syncNow());
          return;
        }
        if (pathname === '/api/cloud/password') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          const body = await readBodyObject();
          sendJson(res, 200, await client.changePassword({ currentPassword: body.currentPassword, newPassword: body.newPassword }));
          return;
        }
        if (pathname === '/api/cloud/sessions') {
          if (method !== 'GET') return methodNotAllowed(res, 'GET');
          sendJson(res, 200, await client.listSessions());
          return;
        }
        let m = /^\/api\/cloud\/sessions\/([^/]+)$/.exec(pathname);
        if (m) {
          if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE');
          sendJson(res, 200, await client.revokeSession(decodeURIComponent(m[1])));
          return;
        }
        if (pathname === '/api/cloud/devices') {
          if (method !== 'GET') return methodNotAllowed(res, 'GET');
          sendJson(res, 200, await client.listDevices());
          return;
        }
        if (pathname === '/api/cloud/devices/bind') {
          if (method !== 'POST') return methodNotAllowed(res, 'POST');
          sendJson(res, 200, await client.bindDevice());
          return;
        }
        m = /^\/api\/cloud\/devices\/([^/]+)$/.exec(pathname);
        if (m) {
          if (method === 'DELETE') {
            sendJson(res, 200, await client.revokeDevice(decodeURIComponent(m[1])));
            return;
          }
          if (method === 'PATCH') {
            const body = await readBodyObject();
            sendJson(res, 200, await client.renameDevice(decodeURIComponent(m[1]), body.name));
            return;
          }
          return methodNotAllowed(res, 'DELETE, PATCH');
        }
        sendError(res, 404, 'Облачный маршрут не найден', 'not_found_error');
      } catch (err) {
        mapCloudError(err);
      }
    };

    const handleApi = async (auth) => {
      /* ---------------- v0.18.0: облачный аккаунт и синхронизация ---------------- */
      if (pathname === '/api/cloud' || pathname.startsWith('/api/cloud/')) {
        if (!auth || auth.keyType !== 'hub') {
          throw new HttpError(403, 'Облачный аккаунт доступен только с ключом хаба этого устройства.', 'forbidden');
        }
        await handleCloudApi();
        return;
      }
      /* ---------------- v0.10.0: аналитика и лимиты ---------------- */
      const forbidden = (manage) => {
        sendError(
          res,
          403,
          manage
            ? 'Недостаточно прав для изменения лимитов: нужно право limits.manage (группы и лимиты) или keys.manage (лимиты ключей), либо владелец.'
            : 'Недостаточно прав для просмотра аналитики: нужно право keys.view (владелец, основное устройство или keys.manage).',
          'forbidden',
        );
      };
      const forbiddenGroups = () => {
        sendError(
          res,
          403,
          'Недостаточно прав для изменения групп и лимитов пользователей: нужно право limits.manage или владелец.',
          'forbidden',
        );
      };
      const limitGroupsState = () => {
        const ctx = usageContext();
        const teams = [...(Array.isArray(ctx.teams) ? ctx.teams : []), ...(ctx.link ? [ctx.link] : [])];
        const out = [];
        const seen = new Set();
        for (const team of teams) {
          if (!team || !team.id || seen.has(team.id)) continue;
          seen.add(team.id);
          out.push({ teamId: team.id, id: 'main', name: 'Основные пользователи', builtin: true });
          out.push({ teamId: team.id, id: 'members', name: 'Участники', builtin: true });
          for (const group of Array.isArray(team.memberGroups) ? team.memberGroups : []) {
            if (group && typeof group.id === 'string' && typeof group.name === 'string') {
              out.push({ teamId: team.id, id: group.id, name: group.name, builtin: false });
            }
          }
        }
        return out;
      };
      const limitMetaState = () => {
        const records = ledger.all();
        const meta = buildKeyMeta({ home: usageHome, records });
        const snapshot = limitsSnapshot({ limitsStore: limits, ledger, atMs: now(), keyMeta: meta });
        const subjectSnapshot = subjectLimitsSnapshot({ limitsStore: limits, ledger, atMs: now(), keyMeta: meta });
        const keys = availableKeys({ home: usageHome, ledgerRecords: records, limitsStore: limits });
        return { meta, snapshot, subjectSnapshot, keys, groups: limitGroupsState() };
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
        report.subjectLimits = subjectLimitsSnapshot({ limitsStore: limits, ledger, atMs: now(), keyMeta: meta });
        report.limitGroups = limitGroupsState();
        if (report.capabilities && typeof report.capabilities === 'object') {
          report.capabilities.canManageGroups = Boolean(manageAccess.canManageGroups);
        }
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
            subjectLimits: state.subjectSnapshot,
            keys: state.keys,
            groups: state.groups,
            capabilities: {
              canManageLimits: manageAccess.allowed,
              canManageGroups: Boolean(manageAccess.canManageGroups),
            },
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
          const wantsSubject = body.subjectKind !== undefined || body.subjectId !== undefined;
          let saved;
          if (wantsSubject) {
            if (!manageAccess.canManageGroups) {
              forbiddenGroups();
              return;
            }
            if (!usageHome) throw new HttpError(400, 'Лимиты субъектов требуют каталога данных', 'invalid_request_error');
            const keyInfo = teamKeyInfo({ home: usageHome, keyId: body.keyId });
            if (!keyInfo || keyInfo.type !== 'team') {
              throw new HttpError(400, 'Лимиты пользователей/групп — только для командного BYOK-ключа', 'invalid_request_error');
            }
            const teamId = typeof body.teamId === 'string' && body.teamId ? body.teamId : keyInfo.teamId;
            if (teamId !== keyInfo.teamId) {
              throw new HttpError(400, 'Командный ключ принадлежит другой команде', 'invalid_request_error');
            }
            const ctx = usageContext();
            const team = findTeamRecord(ctx, teamId);
            if (!team) throw new HttpError(400, 'Команда ключа не найдена', 'invalid_request_error');
            const kind = body.subjectKind;
            const subjectId = body.subjectId;
            if (kind === 'group') {
              const builtin = subjectId === 'main' || subjectId === 'members';
              const custom = Array.isArray(team.memberGroups) && team.memberGroups.some((g) => g && g.id === subjectId);
              if (!builtin && !custom) throw new HttpError(400, 'Группа не найдена в команде', 'invalid_request_error');
            } else if (kind === 'device') {
              const member = (team.members || []).find((m) => m.deviceId === subjectId && !m.revokedAt);
              if (!member) throw new HttpError(400, 'Устройство не входит в команду', 'invalid_request_error');
            } else if (kind === 'account') {
              const known = Object.values(ctx.accountDirectory || {}).some((a) => a && a.accountId === subjectId);
              if (!known) throw new HttpError(400, 'Локальный аккаунт не найден', 'invalid_request_error');
            }
            try {
              saved = limits.setSubjectLimit({ ...body, keyId: keyInfo.keyId, teamId }, { actor: auth.keyId });
            } catch (err) {
              if (err instanceof UsageLimitError) throw new HttpError(400, err.message, 'invalid_request_error');
              throw err;
            }
          } else {
            const target = limitTargetInfo({ home: usageHome, keyId: body.keyId });
            if (!target.allowed) {
              throw new HttpError(400, target.reason || 'На этот ключ нельзя поставить лимит', 'invalid_request_error');
            }
            try {
              saved = limits.set(body, { actor: auth.keyId });
            } catch (err) {
              if (err instanceof UsageLimitError) throw new HttpError(400, err.message, 'invalid_request_error');
              throw err;
            }
          }
          const state = limitMetaState();
          sendJson(res, 200, {
            limit: saved,
            limits: state.snapshot,
            subjectLimits: state.subjectSnapshot,
            keys: state.keys,
            groups: state.groups,
            capabilities: { canManageLimits: true, canManageGroups: Boolean(manageAccess.canManageGroups) },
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
        const subjectKind = searchParams.get('subjectKind');
        const subjectId = searchParams.get('subjectId');
        let existed;
        if (subjectKind || subjectId) {
          if (!manageAccess.canManageGroups) {
            forbiddenGroups();
            return;
          }
          try {
            existed = limits.removeSubjectLimit(keyId, subjectKind, subjectId);
          } catch (err) {
            if (err instanceof UsageLimitError) throw new HttpError(400, err.message, 'invalid_request_error');
            throw err;
          }
          const state = limitMetaState();
          sendJson(res, 200, {
            removed: keyId,
            subjectKind,
            subjectId,
            existed,
            limits: state.snapshot,
            subjectLimits: state.subjectSnapshot,
            keys: state.keys,
            groups: state.groups,
            capabilities: { canManageLimits: true, canManageGroups: true },
          });
          return;
        }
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
          subjectLimits: state.subjectSnapshot,
          keys: state.keys,
          groups: state.groups,
          capabilities: { canManageLimits: true, canManageGroups: Boolean(manageAccess.canManageGroups) },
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
        // v0.11.0: подключение BYOK-ключа в Hermes создаёт запрос на
        // подтверждение аккаунта (если это устройство привязано к аккаунту).
        // Код/подтверждение выдаются только в профиле аккаунта.
        if (accounts && usageHome) {
          try {
            const local = readUsageContext(usageHome).localDevice;
            if (local) {
              const confirmation = accounts.requestByokConnection({
                deviceId: local.deviceId,
                client: 'hermes',
                keyLabel: 'Hermes Agent',
              });
              if (confirmation && confirmation.required) result.accountConfirmation = confirmation;
            }
          } catch {
            // подтверждение аккаунта не должно ломать синхронизацию Hermes
          }
        }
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

      // v0.11.0: публичная аналитика профиля (opt-in, без авторизации).
      if (pathname.startsWith('/api/public/analytics/')) {
        if (method !== 'GET') {
          sendError(res, 405, 'Метод не поддерживается', 'method_not_allowed', { Allow: 'GET' });
          return;
        }
        let slug;
        try {
          slug = decodeURIComponent(pathname.slice('/api/public/analytics/'.length));
        } catch {
          throw new HttpError(400, 'Некорректный адрес публичной аналитики', 'invalid_request_error');
        }
        const found = accounts ? accounts.findPublicAnalytics(slug) : null;
        if (!found) {
          sendError(res, 404, 'Публичная аналитика не найдена или выключена', 'not_found_error');
          return;
        }
        const snapshot = buildPublicAnalytics({
          records: ledger.all(),
          account: found.account,
          settings: found.settings,
          nowMs: now(),
        });
        if (!snapshot) {
          sendError(res, 404, 'Публичная аналитика не найдена или выключена', 'not_found_error');
          return;
        }
        sendJson(res, 200, snapshot);
        return;
      }

      // v0.11.0: аккаунты, профили, сессии, привязка устройств, подтверждение
      // BYOK-ключа, настройки публичной аналитики и relay.
      if (pathname === '/api/account' || pathname.startsWith('/api/account/')) {
        await handleAccountApi();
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
      } else if (err instanceof AccountError) {
        sendJson(res, err.status || 400, { error: { message: err.message, type: err.code || 'account_error' } });
      } else if (err instanceof RelayConfigError) {
        sendError(res, 400, err.message, err.code || 'relay_config_error');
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

  server.once('listening', () => {
    try { syncCloudGateway(); } catch { /* шлюз не должен мешать запуску сервера */ }
  });
  server.on('close', () => {
    try { if (cloudGatewayAgent) cloudGatewayAgent.stop(); } catch { /* ignore */ }
  });

  return server;
}
