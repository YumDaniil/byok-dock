#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CloudStore } from './store.mjs';
import { CloudError } from './validate.mjs';
import { createCloudGateway } from './gateway.mjs';
import { createWebApi } from './web-api.mjs';

/** Облачный сервер аккаунтов и синхронизации BYOK Dock (v0.23.2). */

export const CLOUD_SERVER_VERSION = '0.23.2';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_AUTH_BODY = 64 * 1024;

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        reject(new CloudError('Слишком большой запрос', 'BODY_TOO_LARGE', 413));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      if (!chunks.length) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          reject(new CloudError('Тело запроса должно быть JSON-объектом', 'BAD_JSON', 400));
          return;
        }
        resolve(value);
      } catch {
        reject(new CloudError('Некорректный JSON', 'BAD_JSON', 400));
      }
    });
    req.on('error', () => reject(new CloudError('Ошибка чтения запроса', 'BAD_REQUEST', 400)));
  });
}

function bearer(req) {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string' || !raw.startsWith('Bearer ')) return null;
  const token = raw.slice(7).trim();
  return token || null;
}

function makeRateLimiter() {
  const buckets = new Map();
  const limits = { auth: { max: 40, windowMs: 60_000 }, sync: { max: 240, windowMs: 60_000 }, general: { max: 600, windowMs: 60_000 } };
  return (key, kind = 'general') => {
    const rule = limits[kind] || limits.general;
    const now = Date.now();
    const k = `${kind}:${key}`;
    const entry = buckets.get(k);
    if (!entry || now - entry.start >= rule.windowMs) {
      buckets.set(k, { start: now, count: 1 });
      return;
    }
    entry.count += 1;
    if (entry.count > rule.max) {
      throw new CloudError('Слишком много запросов. Повторите позже.', 'RATE_LIMITED', 429);
    }
    if (buckets.size > 5000) {
      for (const [name, value] of buckets) {
        if (now - value.start > 120_000) buckets.delete(name);
      }
    }
  };
}

export function createCloudServer({ dataDir, now = () => Date.now(), log = null, webDir = null } = {}) {
  const store = new CloudStore({ dataDir, now });
  const gateway = createCloudGateway({ store, now, log });
  const webApi = createWebApi({ store, now, log, webDir: webDir || path.join(root, 'web') });
  const rateLimit = makeRateLimiter();

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';
    let status = 500;
    const reply = (code, payload) => { status = code; sendJson(res, code, payload); };

    try {
      // Веб-версия v0.23.2: /work-api/* и статика /work/* (cookie-сессия + CSRF,
      // без hub-key и Bearer). Обрабатывается до общей авторизации и rate-limit.
      if (webApi.handleHttp(req, res, { pathname, method, url: req.url })) {
        status = res.statusCode;
        return;
      }
      // Облачный шлюз v0.23.2: /v1/models и /v1/chat/completions (Bearer byokdock_...).
      // Обрабатывается до общей авторизации аккаунта и rate-limit синхронизации.
      if (gateway.handleHttp(req, res, { pathname, method, url: req.url })) {
        status = res.statusCode;
        return;
      }
      const ip = req.socket.remoteAddress || 'local';
      rateLimit(ip, pathname === '/v1/account/login' || pathname === '/v1/account/register' || pathname === '/v1/account/recover' ? 'auth' : pathname.startsWith('/v1/sync/') ? 'sync' : 'general');

      if (method === 'GET' && pathname === '/health') {
        reply(200, { ok: true, service: 'byok-dock-sync', version: CLOUD_SERVER_VERSION });
        return;
      }

      // v0.23.x: устройство получает только scrypt-хеши веб-командных ключей
      // своих команд (сырые ключи не передаются). Авторизация — облачный токен.
      if (pathname === '/api/cloud/team-keys' && method === 'GET') {
        const auth = store.auth(bearer(req));
        const teamsResult = store.listTeams(auth.account.id);
        const teams = teamsResult && Array.isArray(teamsResult.teams) ? teamsResult.teams : [];
        const keys = [];
        for (const team of teams) {
          if (!team || typeof team.id !== 'string') continue;
          try {
            for (const verifier of store.listTeamKeyVerifiers(team.id)) {
              keys.push({
                keyId: verifier.keyId,
                teamId: verifier.teamId,
                label: 'Командный ключ',
                hash: { keyHash: verifier.keyHash, keySalt: verifier.keySalt, keyKdf: verifier.keyKdf },
              });
            }
          } catch {
            // команду могли удалить/покинуть — пропускаем
          }
        }
        reply(200, { ok: true, keys });
        return;
      }

      if (pathname === '/v1/account/register' && method === 'POST') {
        const body = await readBody(req, MAX_AUTH_BODY);
        const result = store.register({ nick: body.nick, password: body.password });
        reply(201, { ok: true, ...result });
        return;
      }

      if (pathname === '/v1/account/login' && method === 'POST') {
        const body = await readBody(req, MAX_AUTH_BODY);
        const result = store.login({ nick: body.nick, password: body.password, deviceId: body.deviceId || null });
        reply(200, { ok: true, ...result });
        return;
      }

      if (pathname === '/v1/account/recover' && method === 'POST') {
        const body = await readBody(req, MAX_AUTH_BODY);
        const result = store.recover({ nick: body.nick, recoveryCode: body.recoveryCode, newPassword: body.newPassword });
        reply(200, { ok: true, ...result });
        return;
      }

      const token = bearer(req);
      const authRequired = pathname.startsWith('/v1/account') || pathname.startsWith('/v1/devices') || pathname.startsWith('/v1/sync') || pathname.startsWith('/v1/teams');
      if (authRequired && !token) throw new CloudError('Требуется вход в облачный аккаунт', 'AUTH_REQUIRED', 401);

      if (pathname === '/v1/account/me' && method === 'GET') {
        const auth = store.auth(token);
        const devices = store.listDevices(auth.account.id).devices;
        reply(200, { ok: true, account: auth.account, session: auth.session, devices });
        return;
      }

      if (pathname === '/v1/account/logout' && method === 'POST') {
        store.auth(token);
        reply(200, store.logout(token));
        return;
      }

      if (pathname === '/v1/account/password' && method === 'POST') {
        store.auth(token);
        const body = await readBody(req, MAX_AUTH_BODY);
        store.changePassword(token, { currentPassword: body.currentPassword, newPassword: body.newPassword });
        reply(200, { ok: true });
        return;
      }

      if (pathname === '/v1/account/sessions' && method === 'GET') {
        store.auth(token);
        reply(200, { ok: true, ...store.listSessions(token) });
        return;
      }

      let m = /^\/v1\/account\/sessions\/([^/]+)$/.exec(pathname);
      if (m && method === 'DELETE') {
        store.auth(token);
        reply(200, store.revokeSession(token, decodeURIComponent(m[1])));
        return;
      }

      if (pathname === '/v1/devices' && method === 'GET') {
        const auth = store.auth(token);
        reply(200, { ok: true, ...store.listDevices(auth.account.id) });
        return;
      }

      if (pathname === '/v1/devices/challenge' && method === 'POST') {
        const auth = store.auth(token);
        const body = await readBody(req, MAX_AUTH_BODY);
        reply(200, { ok: true, ...store.createChallenge(auth.account.id, { deviceId: body.deviceId, publicKey: body.publicKey }) });
        return;
      }

      if (pathname === '/v1/devices/bind' && method === 'POST') {
        const auth = store.auth(token);
        const body = await readBody(req, MAX_AUTH_BODY);
        const device = store.bindDevice(auth.account.id, {
          challengeId: body.challengeId, deviceId: body.deviceId, publicKey: body.publicKey,
          name: body.name, platform: body.platform, signature: body.signature,
        });
        reply(200, { ok: true, device });
        return;
      }

      m = /^\/v1\/devices\/([^/]+)$/.exec(pathname);
      if (m && method === 'DELETE') {
        const auth = store.auth(token);
        reply(200, { ok: true, ...store.revokeDevice(auth.account.id, decodeURIComponent(m[1])) });
        return;
      }
      if (m && method === 'PATCH') {
        const auth = store.auth(token);
        const body = await readBody(req, MAX_AUTH_BODY);
        reply(200, { ok: true, device: store.renameDevice(auth.account.id, decodeURIComponent(m[1]), body.name) });
        return;
      }

      if (pathname === '/v1/sync/account' && method === 'GET') {
        const auth = store.auth(token);
        reply(200, { ok: true, ...store.getBlob(auth.account.id, 'account', auth.account.id) });
        return;
      }
      if (pathname === '/v1/sync/account' && method === 'PUT') {
        const auth = store.auth(token);
        const body = await readBody(req, 12 * 1024 * 1024);
        reply(200, { ok: true, ...store.putBlob(auth.account.id, 'account', auth.account.id, body) });
        return;
      }

      if (pathname === '/v1/teams' && method === 'GET') {
        const auth = store.auth(token);
        reply(200, { ok: true, ...store.listTeams(auth.account.id) });
        return;
      }
      if (pathname === '/v1/teams' && method === 'POST') {
        const auth = store.auth(token);
        const body = await readBody(req, MAX_AUTH_BODY);
        reply(201, { ok: true, ...store.createTeam(auth.account.id, { name: body.name }) });
        return;
      }
      if (pathname === '/v1/teams/join' && method === 'POST') {
        const auth = store.auth(token);
        const body = await readBody(req, MAX_AUTH_BODY);
        reply(200, { ok: true, ...store.joinTeam(auth.account.id, { code: body.code }) });
        return;
      }
      m = /^\/v1\/teams\/([^/]+)\/invites$/.exec(pathname);
      if (m && method === 'POST') {
        const auth = store.auth(token);
        const body = await readBody(req, MAX_AUTH_BODY);
        reply(201, { ok: true, ...store.createInvite(auth.account.id, decodeURIComponent(m[1]), { expiresInMs: body.expiresInMs }) });
        return;
      }
      m = /^\/v1\/teams\/([^/]+)\/leave$/.exec(pathname);
      if (m && method === 'POST') {
        const auth = store.auth(token);
        reply(200, { ok: true, ...store.leaveTeam(auth.account.id, decodeURIComponent(m[1])) });
        return;
      }

      m = /^\/v1\/sync\/team\/([^/]+)$/.exec(pathname);
      if (m && method === 'GET') {
        const auth = store.auth(token);
        reply(200, { ok: true, ...store.getBlob(auth.account.id, 'team', decodeURIComponent(m[1])) });
        return;
      }
      if (m && method === 'PUT') {
        const auth = store.auth(token);
        const body = await readBody(req, 12 * 1024 * 1024);
        reply(200, { ok: true, ...store.putBlob(auth.account.id, 'team', decodeURIComponent(m[1]), body) });
        return;
      }

      throw new CloudError('Маршрут не найден', 'NOT_FOUND', 404);
    } catch (err) {
      if (err instanceof CloudError) {
        reply(err.status || 400, { ok: false, error: err.message, code: err.code });
      } else {
        reply(500, { ok: false, error: 'Внутренняя ошибка сервера синхронизации', code: 'INTERNAL' });
      }
    } finally {
      if (typeof log === 'function') {
        try { log({ method, path: pathname, status, ms: Date.now() - started }); } catch { /* ignore */ }
      }
    }
  });
  server.store = store;
  server.gateway = gateway;
  server.webApi = webApi;
  server.on('upgrade', (req, socket, head) => {
    let handled = false;
    try {
      handled = gateway.handleUpgrade(req, socket, head);
    } catch {
      handled = false;
    }
    if (!handled) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
  });
  server.on('close', () => {
    try { webApi.close(); } catch { /* ignore */ }
    try { gateway.close(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
  });
  return server;
}

export async function startCloudServer({ host = '127.0.0.1', port = 8791, dataDir, now, log, webDir } = {}) {
  if (!dataDir) throw new Error('Не задан каталог данных');
  const server = createCloudServer({ dataDir, now, log, webDir });
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const addr = server.address();
  return { server, port: addr && typeof addr === 'object' ? addr.port : port };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const host = getArg('--host', process.env.BYOKDOCK_SYNC_HOST || '127.0.0.1');
  const port = Number(getArg('--port', process.env.BYOKDOCK_SYNC_PORT || 8791));
  const dataDir = getArg('--data', process.env.BYOKDOCK_SYNC_DATA || '/home/byok-dock/data');
  const log = (line) => process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...line })}\n`);
  try {
    const { server, port: actual } = await startCloudServer({ host, port, dataDir, log });
    process.stdout.write(`BYOK Dock Cloud ${CLOUD_SERVER_VERSION} слушает http://${host}:${actual}\n`);
    const stop = () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } catch (err) {
    process.stderr.write(`Ошибка запуска облачного сервера: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
}
