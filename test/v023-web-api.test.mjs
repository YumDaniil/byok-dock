import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startCloudServer } from '../sync-server/server.mjs';

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function makeWebDir() {
  const dir = makeTempDir('byokdock-web-static-');
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/work/style.css"></head><body><div id="app">BYOK Dock Web</div><script src="/work/app.js"></script></body></html>\n');
  fs.writeFileSync(path.join(dir, 'app.js'), "console.log('byok web app');\n");
  fs.writeFileSync(path.join(dir, 'style.css'), 'body { color: #111; }\n');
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

test('v0.23 web-api: cookie-сессии, CSRF, аккаунт, команды, статика и защита', async () => {
  const dataDir = makeTempDir('byokdock-web-api-data-');
  const webDir = makeWebDir();
  const logs = [];
  const { server, port } = await startCloudServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir,
    log: (line) => logs.push(line),
  });
  const origin = `http://127.0.0.1:${port}`;

  try {
    // Существующие /health и /v1/* не сломаны и не требуют веб-сессии.
    let res = await request(port, '/health');
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.service, 'byok-dock-sync');

    res = await request(port, '/v1/models');
    assert.equal(res.status, 401, '/v1/models без Bearer по-прежнему 401');

    res = await request(port, '/v1/account/me');
    assert.equal(res.status, 401, '/v1/account/me без Bearer по-прежнему 401');

    // --- Статика веб-версии ---
    res = await request(port, '/work');
    assert.equal(res.status, 308);
    assert.equal(res.headers.location, '/work/');

    const jar = new Jar();
    res = await request(port, '/work/');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /^text\/html/);
    assert.equal(res.headers['content-security-policy'], CSP);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.match(res.headers['strict-transport-security'], /max-age=31536000/);
    assert.equal(res.headers['cache-control'], 'no-cache');
    assert.ok(res.text.includes('BYOK Dock Web'));
    jar.update(res.setCookies);
    assert.ok(jar.get('byok_web_csrf'), 'GET /work/ выдаёт CSRF-cookie');
    const csrfLine = res.setCookies.find((line) => line.startsWith('byok_web_csrf='));
    assert.ok(csrfLine, 'Set-Cookie byok_web_csrf');
    assert.equal(/HttpOnly/i.test(csrfLine), false, 'CSRF-cookie должна быть читаемой');
    assert.match(csrfLine, /Secure/i);
    assert.match(csrfLine, /SameSite=Lax/i);
    assert.match(csrfLine, /Path=\//);

    res = await request(port, '/work/app.js');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /^text\/javascript/);
    assert.match(res.headers['cache-control'], /max-age=\d+/);
    assert.ok(res.text.includes('byok web app'));

    res = await request(port, '/work/style.css');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /^text\/css/);

    res = await request(port, '/work/app.js', { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(res.text, '');
    assert.ok(Number(res.headers['content-length']) > 0);

    res = await request(port, '/work/settings/profile');
    assert.equal(res.status, 200, 'SPA-fallback без расширения отдаёт index.html');
    assert.match(res.headers['content-type'], /^text\/html/);
    assert.ok(res.text.includes('BYOK Dock Web'));

    res = await request(port, '/work/missing.js');
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, 'NOT_FOUND');

    res = await request(port, '/work/', { method: 'POST' });
    assert.equal(res.status, 405);
    assert.equal(res.json.error.code, 'METHOD_NOT_ALLOWED');

    // Path traversal: обычные, percent-encoded и с обратным слешем.
    for (const evil of [
      '/work/../server.mjs',
      '/work/%2e%2e/server.mjs',
      '/work/..%2fserver.mjs',
      '/work/%2e%2e%2fserver.mjs',
      '/work/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/work/..%5cserver.mjs',
      '/work/%2fetc%2fpasswd',
    ]) {
      res = await request(port, evil);
      assert.ok([400, 404].includes(res.status), `${evil}: ожидали 400/404, получили ${res.status}`);
      assert.equal(res.text.includes('createCloudServer'), false, `${evil}: утечка server.mjs`);
      assert.equal(res.text.includes('root:'), false, `${evil}: утечка passwd`);
    }

    // --- CSRF и Origin ---
    res = await request(port, '/work-api/auth/register', { method: 'POST', headers: jar.header(), body: regBody('web_user') });
    assert.equal(res.status, 403);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error.code, 'CSRF_INVALID');
    assert.ok(res.json.error.message);

    res = await request(port, '/work-api/auth/register', {
      method: 'POST', headers: jar.header({ 'X-CSRF-Token': 'wrong-token' }), body: regBody('web_user'),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'CSRF_INVALID');

    res = await request(port, '/work-api/auth/register', {
      method: 'POST', headers: jar.csrfHeaders({ Origin: 'http://evil.example' }), body: regBody('web_user'),
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'ORIGIN_MISMATCH');

    // --- Register: cookie-сессия и токен сессии в JSON (для Bearer-клиента) ---
    res = await request(port, '/work-api/auth/register', {
      method: 'POST', headers: jar.csrfHeaders({ Origin: origin }), body: regBody('web_user'),
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.account.nick, 'web_user');
    assert.ok(res.json.account.id);
    assert.ok(res.json.account.createdAt);
    assert.equal(res.json.account.updatedAt, undefined);
    assert.equal(res.json.session, undefined);
    assert.match(res.json.token, /^byokcloud_[0-9a-f]{64}$/, 'register возвращает session token в JSON');
    assert.equal(JSON.stringify(res.json).includes('password-one'), false);
    assert.equal(JSON.stringify(res.json).includes('recoveryCodes'), false);

    const sessionLine = res.setCookies.find((line) => line.startsWith('byok_web_session='));
    assert.ok(sessionLine, 'Set-Cookie byok_web_session');
    assert.match(sessionLine, /HttpOnly/i);
    assert.match(sessionLine, /Secure/i);
    assert.match(sessionLine, /SameSite=Lax/i);
    assert.match(sessionLine, /Path=\//);
    assert.match(sessionLine, /Max-Age=2592000/);
    assert.ok(res.setCookies.some((line) => line.startsWith('byok_web_csrf=')), 'register возвращает CSRF-cookie');
    jar.update(res.setCookies);
    assert.match(jar.get('byok_web_session'), /^byokcloud_[0-9a-f]{64}$/);

    res = await request(port, '/work-api/auth/register', { method: 'POST', headers: jar.csrfHeaders(), body: regBody('web_user') });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, 'NICK_TAKEN');

    res = await request(port, '/work-api/auth/register', {
      method: 'POST',
      headers: jar.csrfHeaders(),
      body: { nick: 'other_user', password: 'password-one', passwordConfirm: 'password-two' },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'PASSWORD_MISMATCH');

    // --- me / 401 без сессии ---
    res = await request(port, '/work-api/me', { headers: jar.header() });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.deepEqual(Object.keys(res.json.account).sort(), ['createdAt', 'id', 'nick']);
    assert.equal(res.json.account.nick, 'web_user');
    assert.deepEqual(res.json.teams, []);

    const anon = new Jar();
    res = await request(port, '/work-api/csrf');
    assert.equal(res.status, 200);
    anon.update(res.setCookies);
    assert.ok(anon.get('byok_web_csrf'));

    res = await request(port, '/work-api/me', { headers: anon.header() });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'AUTH_REQUIRED');

    res = await request(port, '/work-api/teams', { headers: anon.header() });
    assert.equal(res.status, 401);

    res = await request(port, '/work-api/teams', { method: 'POST', headers: anon.csrfHeaders(), body: { name: 'Nope' } });
    assert.equal(res.status, 401);

    // --- Команды: create/list/invite/join/leave ---
    res = await request(port, '/work-api/teams', { headers: jar.header() });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.teams, []);

    res = await request(port, '/work-api/teams', { method: 'POST', headers: jar.csrfHeaders(), body: { name: 'Web Team' } });
    assert.equal(res.status, 201);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.team.name, 'Web Team');
    assert.equal(res.json.team.role, 'owner');
    const teamId = res.json.team.id;

    res = await request(port, '/work-api/teams', { headers: jar.header() });
    assert.equal(res.status, 200);
    assert.equal(res.json.teams.length, 1);
    assert.equal(res.json.teams[0].id, teamId);

    res = await request(port, '/work-api/teams/invite', { method: 'POST', headers: jar.csrfHeaders(), body: { teamId } });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.teamId, teamId);
    assert.match(res.json.code, /^byokinv_[0-9a-f]{64}$/);
    assert.ok(res.json.expiresAt);
    const inviteCode = res.json.code;

    const jarB = new Jar();
    res = await request(port, '/work-api/csrf');
    jarB.update(res.setCookies);
    res = await request(port, '/work-api/auth/register', { method: 'POST', headers: jarB.csrfHeaders(), body: regBody('web_other') });
    assert.equal(res.status, 201);
    jarB.update(res.setCookies);

    // Приглашает только владелец: участник/посторонний получает 403 от store.
    res = await request(port, '/work-api/teams/invite', { method: 'POST', headers: jarB.csrfHeaders(), body: { teamId } });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'TEAM_FORBIDDEN');

    res = await request(port, '/work-api/teams/join', { method: 'POST', headers: jarB.csrfHeaders(), body: { code: inviteCode } });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.team.id, teamId);
    assert.equal(res.json.team.role, 'member');

    res = await request(port, '/work-api/teams', { headers: jarB.header() });
    assert.equal(res.status, 200);
    assert.equal(res.json.teams.length, 1);
    assert.equal(res.json.teams[0].role, 'member');

    res = await request(port, '/work-api/teams/join', { method: 'POST', headers: jarB.csrfHeaders(), body: { code: inviteCode } });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'INVITE_INVALID');

    res = await request(port, '/work-api/teams/leave', { method: 'POST', headers: jar.csrfHeaders(), body: { teamId } });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'TEAM_OWNER_CANNOT_LEAVE');

    res = await request(port, '/work-api/teams/leave', { method: 'POST', headers: jarB.csrfHeaders(), body: { teamId } });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);

    res = await request(port, '/work-api/teams', { headers: jarB.header() });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.teams, []);

    // --- Logout и login ---
    const oldSession = jar.get('byok_web_session');
    res = await request(port, '/work-api/auth/logout', { method: 'POST', headers: jar.csrfHeaders() });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    const clearedLine = res.setCookies.find((line) => line.startsWith('byok_web_session='));
    assert.ok(clearedLine, 'logout очищает byok_web_session');
    assert.match(clearedLine, /^byok_web_session=;/);
    assert.match(clearedLine, /Max-Age=0/i);
    assert.match(clearedLine, /HttpOnly/i);
    jar.update(res.setCookies);
    assert.equal(jar.get('byok_web_session'), undefined);

    res = await request(port, '/work-api/me', {
      headers: { Cookie: `byok_web_session=${oldSession}; byok_web_csrf=${jar.get('byok_web_csrf')}` },
    });
    assert.equal(res.status, 401, 'старая сессия отозвана logout');
    assert.equal(res.json.error.code, 'AUTH_INVALID');

    res = await request(port, '/work-api/auth/login', {
      method: 'POST', headers: jar.csrfHeaders(), body: { nick: 'web_user', password: 'wrong-password' },
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'INVALID_CREDENTIALS');

    res = await request(port, '/work-api/auth/login', {
      method: 'POST', headers: jar.csrfHeaders({ Origin: origin }), body: { nick: 'web_user', password: 'password-one' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.account.nick, 'web_user');
    assert.match(res.json.token, /^byokcloud_[0-9a-f]{64}$/);
    const loginSessionLine = res.setCookies.find((line) => line.startsWith('byok_web_session='));
    assert.ok(loginSessionLine);
    assert.match(loginSessionLine, /HttpOnly/i);
    assert.match(loginSessionLine, /Secure/i);
    assert.match(loginSessionLine, /SameSite=Lax/i);
    jar.update(res.setCookies);
    assert.match(jar.get('byok_web_session'), /^byokcloud_[0-9a-f]{64}$/);

    res = await request(port, '/work-api/me', { headers: jar.header() });
    assert.equal(res.status, 200);
    assert.equal(res.json.account.nick, 'web_user');

    // Битые тела и неизвестные маршруты дают единый JSON-формат ошибок.
    res = await request(port, '/work-api/teams', { method: 'POST', headers: jar.csrfHeaders(), rawBody: '{bad json' });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'BAD_JSON');

    res = await request(port, '/work-api/teams', {
      method: 'POST',
      headers: jar.csrfHeaders(),
      rawBody: JSON.stringify({ name: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(res.status, 413);
    assert.equal(res.json.error.code, 'BODY_TOO_LARGE');

    res = await request(port, '/work-api/unknown');
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, 'NOT_FOUND');
    jar.update(res.setCookies);

    // В логах нет секретов и тел запросов.
    const logText = JSON.stringify(logs);
    assert.equal(logText.includes('password-one'), false);
    assert.equal(logText.includes('wrong-password'), false);
    assert.equal(logText.includes('byokcloud_'), false);
    assert.equal(logText.includes('byokinv_'), false);
    assert.equal(logText.includes(inviteCode), false);
    assert.equal(logText.includes(jar.get('byok_web_csrf')), false);
    assert.equal(logText.includes('X-CSRF-Token'), false);
  } finally {
    await closeServer(server);
    removeDir(dataDir);
    removeDir(webDir);
  }
});

test('v0.23 web-api: отсутствующий webDir, 404 без падения и rate limit auth 10/мин', async () => {
  const dataDir = makeTempDir('byokdock-web-api-rate-');
  const missingWebDir = path.join(dataDir, 'no-such-web');
  const { server, port } = await startCloudServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir: missingWebDir,
  });

  try {
    let res = await request(port, '/work/');
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, 'NOT_FOUND');

    res = await request(port, '/work');
    assert.equal(res.status, 308);
    assert.equal(res.headers.location, '/work/');

    res = await request(port, '/work/app.js');
    assert.equal(res.status, 404);

    res = await request(port, '/health');
    assert.equal(res.status, 200);

    const jar = new Jar();
    res = await request(port, '/work-api/csrf');
    assert.equal(res.status, 200);
    jar.update(res.setCookies);
    assert.ok(jar.get('byok_web_csrf'));

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      res = await request(port, '/work-api/auth/login', {
        method: 'POST',
        headers: jar.csrfHeaders(),
        body: { nick: 'no_such_user', password: 'password-one' },
      });
      assert.equal(res.status, 401, `попытка ${attempt}: ожидали 401`);
      assert.equal(res.json.error.code, 'INVALID_CREDENTIALS');
      jar.update(res.setCookies);
    }

    res = await request(port, '/work-api/auth/login', {
      method: 'POST',
      headers: jar.csrfHeaders(),
      body: { nick: 'no_such_user', password: 'password-one' },
    });
    assert.equal(res.status, 429, '11-я попытка входа за минуту ограничена');
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error.code, 'RATE_LIMITED');

    res = await request(port, '/work-api/me', { headers: jar.header() });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'AUTH_REQUIRED');
  } finally {
    await closeServer(server);
    removeDir(dataDir);
  }
});
