import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startCloudServer } from '../sync-server/server.mjs';
import { createWebApi } from '../sync-server/web-api.mjs';

const FRONTEND_ORIGIN = 'https://work.byokdock.ru';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function makeWebDir() {
  const dir = makeTempDir('byokdock-web-cors-static-');
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body>BYOK Dock Web</body></html>\n');
  return dir;
}

function request(port, requestPath, { method = 'GET', headers = {}, body, rawBody } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined
      ? Buffer.from(JSON.stringify(body))
      : rawBody !== undefined
        ? Buffer.from(String(rawBody))
        : null;
    const finalHeaders = { ...headers };
    if (payload && !finalHeaders['Content-Type'] && rawBody === undefined) finalHeaders['Content-Type'] = 'application/json';
    if (payload) finalHeaders['Content-Length'] = payload.length;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method,
      headers: finalHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          setCookies: res.headers['set-cookie'] || [],
          text,
          json,
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

class Jar {
  constructor() {
    this.cookies = new Map();
  }

  update(setCookies) {
    for (const line of setCookies || []) {
      const pair = String(line).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const maxAge = /Max-Age=(-?\d+)/i.exec(line);
      const expired = (maxAge && Number(maxAge[1]) <= 0) || value === '';
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  get(name) {
    return this.cookies.get(name);
  }

  header(extra = {}) {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const headers = { ...extra };
    if (cookie && !headers.Cookie && !headers.cookie) headers.Cookie = cookie;
    return headers;
  }

  csrfHeaders(extra = {}) {
    const token = this.get('byok_web_csrf');
    const headers = this.header(extra);
    if (token) headers['X-CSRF-Token'] = token;
    return headers;
  }
}

function regBody(nick, password = 'password-one') {
  return { nick, password, passwordConfirm: password };
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

function assertCorsHeaders(headers, origin = FRONTEND_ORIGIN) {
  assert.equal(headers['access-control-allow-origin'], origin);
  assert.match(String(headers.vary || ''), /Origin/i);
  assert.equal(headers['access-control-allow-headers'], 'Authorization, Content-Type, X-CSRF-Token');
  assert.equal(headers['access-control-allow-methods'], 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  assert.equal(headers['access-control-max-age'], '600');
}

test('v0.23 CORS+Bearer: preflight, token в JSON, Bearer без CSRF, cookie+CSRF по-прежнему работает', async () => {
  const dataDir = makeTempDir('byokdock-web-cors-data-');
  const webDir = makeWebDir();
  const logs = [];
  const { server, port } = await startCloudServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir,
    log: (line) => logs.push(line),
  });

  try {
    // --- Preflight OPTIONS с разрешённого Origin ---
    let res = await request(port, '/work-api/auth/login', {
      method: 'OPTIONS',
      headers: {
        Origin: FRONTEND_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    assert.equal(res.status, 204);
    assert.equal(res.text, '');
    assertCorsHeaders(res.headers);
    assert.equal(res.headers['set-cookie'], undefined, 'preflight не ставит cookie');
    assert.equal(res.headers['access-control-allow-credentials'], undefined);

    // Preflight не расходует rate limit auth (10/мин): 12 проверок до register.
    for (let i = 0; i < 12; i += 1) {
      res = await request(port, '/work-api/auth/login', {
        method: 'OPTIONS',
        headers: { Origin: FRONTEND_ORIGIN, 'Access-Control-Request-Method': 'POST' },
      });
      assert.equal(res.status, 204, `preflight ${i + 1}: ожидали 204`);
    }

    // Чужой Origin: не 2xx и без CORS-заголовков.
    res = await request(port, '/work-api/auth/login', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.json && res.json.error.code, 'ORIGIN_MISMATCH');

    // Похожий, но чужой Origin не проходит сравнение по origin string.
    res = await request(port, '/work-api/auth/login', {
      method: 'OPTIONS',
      headers: { Origin: `${FRONTEND_ORIGIN}.evil.example`, 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);

    // --- Register с разрешённого Origin без cookie/CSRF ---
    res = await request(port, '/work-api/auth/register', {
      method: 'POST',
      headers: { Origin: FRONTEND_ORIGIN },
      body: regBody('cors_user'),
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.account.nick, 'cors_user');
    assert.match(res.json.token, /^byokcloud_[0-9a-f]{64}$/);
    assertCorsHeaders(res.headers);
    assert.ok(res.setCookies.some((line) => line.startsWith('byok_web_session=')), 'cookie всё ещё ставится');
    const registerToken = res.json.token;

    // --- Login с разрешённого Origin без cookie/CSRF ---
    res = await request(port, '/work-api/auth/login', {
      method: 'POST',
      headers: { Origin: FRONTEND_ORIGIN },
      body: { nick: 'cors_user', password: 'password-one' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.account.nick, 'cors_user');
    assert.match(res.json.token, /^byokcloud_[0-9a-f]{64}$/);
    assertCorsHeaders(res.headers);
    const token = res.json.token;
    assert.notEqual(token, registerToken, 'login создаёт новую сессию');

    // --- GET /work-api/me с Bearer без cookie ---
    res = await request(port, '/work-api/me', {
      headers: { Origin: FRONTEND_ORIGIN, Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.account.nick, 'cors_user');
    assertCorsHeaders(res.headers);

    // Схема Bearer регистронезависима.
    res = await request(port, '/work-api/me', {
      headers: { Origin: FRONTEND_ORIGIN, Authorization: `bearer ${token}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.account.nick, 'cors_user');

    // --- GET /work-api/me без токена: 401, но CORS-заголовки есть для разрешённого Origin ---
    res = await request(port, '/work-api/me', { headers: { Origin: FRONTEND_ORIGIN } });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'AUTH_REQUIRED');
    assertCorsHeaders(res.headers);

    res = await request(port, '/work-api/me');
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'AUTH_REQUIRED');
    assert.equal(res.headers['access-control-allow-origin'], undefined);

    // --- POST /work-api/teams с Bearer без CSRF ---
    res = await request(port, '/work-api/teams', {
      method: 'POST',
      headers: { Origin: FRONTEND_ORIGIN, Authorization: `Bearer ${token}` },
      body: { name: 'GitHub Pages Team' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.team.name, 'GitHub Pages Team');
    assert.equal(res.json.team.role, 'owner');
    assertCorsHeaders(res.headers);

    // Bearer без Origin (curl/нативный клиент) тоже работает без CSRF.
    res = await request(port, '/work-api/teams', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { name: 'No Origin Team' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.team.name, 'No Origin Team');

    // Bearer с чужим Origin отклоняется до выполнения действия.
    res = await request(port, '/work-api/teams', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', Authorization: `Bearer ${token}` },
      body: { name: 'Evil Team' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'ORIGIN_MISMATCH');
    assert.equal(res.headers['access-control-allow-origin'], undefined);

    // Cookie-запрос без Bearer и без CSRF к обычному маршруту по-прежнему 403,
    // при этом CORS-заголовок на ошибке присутствует для разрешённого Origin.
    res = await request(port, '/work-api/teams', {
      method: 'POST',
      headers: { Origin: FRONTEND_ORIGIN },
      body: { name: 'No CSRF Team' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'CSRF_INVALID');
    assertCorsHeaders(res.headers);

    // --- Старый сценарий cookie+CSRF продолжает работать ---
    const jar = new Jar();
    res = await request(port, '/work-api/csrf');
    assert.equal(res.status, 200);
    jar.update(res.setCookies);
    assert.ok(jar.get('byok_web_csrf'));

    res = await request(port, '/work-api/auth/register', {
      method: 'POST',
      headers: jar.csrfHeaders(),
      body: regBody('legacy_user'),
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.account.nick, 'legacy_user');
    assert.match(res.json.token, /^byokcloud_[0-9a-f]{64}$/);
    assert.equal(res.headers['access-control-allow-origin'], undefined, 'без Origin CORS-заголовков нет');
    jar.update(res.setCookies);
    assert.equal(res.json.token, jar.get('byok_web_session'), 'JSON token совпадает с cookie-сессией');

    res = await request(port, '/work-api/teams', {
      method: 'POST',
      headers: jar.csrfHeaders(),
      body: { name: 'Legacy Cookie Team' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.team.name, 'Legacy Cookie Team');

    res = await request(port, '/work-api/me', { headers: jar.header() });
    assert.equal(res.status, 200);
    assert.equal(res.json.account.nick, 'legacy_user');

    res = await request(port, '/work-api/teams', {
      method: 'POST',
      headers: jar.header(),
      body: { name: 'Legacy No CSRF' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'CSRF_INVALID');

    // --- Logout по Bearer без CSRF отзывает сессию и чистит cookie ---
    res = await request(port, '/work-api/auth/logout', {
      method: 'POST',
      headers: { Origin: FRONTEND_ORIGIN, Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assertCorsHeaders(res.headers);
    const clearedLine = res.setCookies.find((line) => line.startsWith('byok_web_session='));
    assert.ok(clearedLine, 'logout очищает byok_web_session');
    assert.match(clearedLine, /Max-Age=0/i);

    res = await request(port, '/work-api/me', {
      headers: { Origin: FRONTEND_ORIGIN, Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'AUTH_INVALID');
    assertCorsHeaders(res.headers);

    // В логи не попадают токены и Authorization.
    const logText = JSON.stringify(logs);
    assert.equal(logText.includes(token), false);
    assert.equal(logText.includes(registerToken), false);
    assert.equal(logText.includes('Bearer'), false);
    assert.equal(logText.includes('password-one'), false);
  } finally {
    await closeServer(server);
    removeDir(dataDir);
    removeDir(webDir);
  }
});

test('v0.23 CORS: заголовки на 500, настраиваемый allowedOrigins и preflight без Origin', async () => {
  const webDir = makeWebDir();
  const store = {
    login() { throw new Error('boom'); },
  };
  const webApi = createWebApi({
    store,
    webDir,
    allowedOrigins: ['https://front.example'],
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (!webApi.handleHttp(req, res, { pathname: url.pathname, method: req.method || 'GET', url: req.url })) {
      res.statusCode = 404;
      res.end('not found');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;

  try {
    // Кастомный allowedOrigins: https://front.example разрешён, дефолтный — нет.
    let res = await request(port, '/work-api/auth/login', {
      method: 'OPTIONS',
      headers: { Origin: 'https://front.example', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(res.status, 204);
    assertCorsHeaders(res.headers, 'https://front.example');

    res = await request(port, '/work-api/auth/login', {
      method: 'OPTIONS',
      headers: { Origin: FRONTEND_ORIGIN, 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);

    // OPTIONS без Origin — 204 без CORS-заголовков (действие не выполняется).
    res = await request(port, '/work-api/auth/login', { method: 'OPTIONS' });
    assert.equal(res.status, 204);
    assert.equal(res.text, '');
    assert.equal(res.headers['access-control-allow-origin'], undefined);

    // 500 для разрешённого Origin тоже получает CORS-заголовки.
    res = await request(port, '/work-api/auth/login', {
      method: 'POST',
      headers: { Origin: 'https://front.example' },
      body: { nick: 'any_user', password: 'password-one' },
    });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, 'INTERNAL');
    assertCorsHeaders(res.headers, 'https://front.example');
  } finally {
    webApi.close();
    await closeServer(server);
    removeDir(webDir);
  }
});
