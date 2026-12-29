import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startCloudServer } from '../sync-server/server.mjs';
import { CloudStore } from '../sync-server/store.mjs';
import { CloudError } from '../sync-server/validate.mjs';
import { createWebApi, WEB_TEAM_KEY_KDF } from '../sync-server/web-api.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function makeWebDir() {
  const dir = makeTempDir('byokdock-web-team-keys-static-');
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

async function registerAccount(port, nick) {
  const jar = new Jar();
  let res = await request(port, '/work-api/csrf');
  assert.equal(res.status, 200);
  jar.update(res.setCookies);
  res = await request(port, '/work-api/auth/register', {
    method: 'POST',
    headers: jar.csrfHeaders(),
    body: regBody(nick),
  });
  assert.equal(res.status, 201);
  jar.update(res.setCookies);
  return { jar, account: res.json.account };
}

function assertPublicKeyFields(key) {
  assert.deepEqual(Object.keys(key).sort(), ['createdAt', 'createdBy', 'id', 'label', 'revokedAt']);
}

function assertNoSecretMaterial(text, secrets) {
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, 'секрет не должен попадать в ответ');
  }
  for (const field of ['cipher', 'keyHash', 'keySalt', 'keyKdf']) {
    assert.equal(text.includes(field), false, `в ответе не должно быть поля ${field}`);
  }
}

function scryptVerifierHash(secretKey, verifier) {
  const kdf = verifier.keyKdf;
  return crypto.scryptSync(secretKey, Buffer.from(verifier.keySalt, 'hex'), kdf.keyLen, {
    N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024,
  }).toString('hex');
}

function withEnv(name, value) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
}

async function startWebApiOnly({ store, webOptions = {} }) {
  const webDir = makeWebDir();
  const webApi = createWebApi({ store, webDir, ...webOptions });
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
  return {
    port,
    close: async () => {
      webApi.close();
      await new Promise((resolve) => server.close(resolve));
      removeDir(webDir);
    },
  };
}

test('v0.23 web team keys: создание, список, reveal, отзыв, шифрование и хранение', async () => {
  const restoreEnv = withEnv('BYOK_WEB_KEY_ENC_SECRET', undefined);
  const dataDir = makeTempDir('byokdock-web-team-keys-data-');
  const webDir = makeWebDir();
  const logs = [];
  let clock = Date.now();
  const { server, port } = await startCloudServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir,
    log: (line) => logs.push(line),
    now: () => clock,
  });

  try {
    const { jar: ownerJar, account: owner } = await registerAccount(port, 'key_owner');
    const { jar: memberJar, account: member } = await registerAccount(port, 'key_member');
    const { jar: outsiderJar } = await registerAccount(port, 'key_outsider');

    let res = await request(port, '/work-api/teams', {
      method: 'POST', headers: ownerJar.csrfHeaders(), body: { name: 'Key Team' },
    });
    assert.equal(res.status, 201);
    const teamId = res.json.team.id;

    res = await request(port, '/work-api/teams/invite', {
      method: 'POST', headers: ownerJar.csrfHeaders(), body: { teamId },
    });
    assert.equal(res.status, 200);
    const inviteCode = res.json.code;

    res = await request(port, '/work-api/teams/join', {
      method: 'POST', headers: memberJar.csrfHeaders(), body: { code: inviteCode },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.team.role, 'member');

    const keysUrl = `/work-api/teams/${teamId}/keys`;

    // --- 401 без сессии ---
    const anon = new Jar();
    res = await request(port, '/work-api/csrf');
    anon.update(res.setCookies);
    for (const [method, url] of [
      ['GET', keysUrl],
      ['POST', keysUrl],
      ['GET', `${keysUrl}/tkey_${'0'.repeat(32)}`],
      ['POST', `${keysUrl}/tkey_${'0'.repeat(32)}/reveal`],
      ['POST', `${keysUrl}/tkey_${'0'.repeat(32)}/revoke`],
    ]) {
      res = await request(port, url, {
        method,
        headers: anon.csrfHeaders(),
        ...(method === 'POST' ? { body: { label: 'Nope' } } : {}),
      });
      assert.equal(res.status, 401, `${method} ${url}: ожидали 401`);
      assert.equal(res.json.error.code, 'AUTH_REQUIRED');
    }

    // --- CSRF и Origin ---
    res = await request(port, keysUrl, { method: 'POST', headers: ownerJar.header(), body: { label: 'No CSRF' } });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'CSRF_INVALID');

    res = await request(port, keysUrl, {
      method: 'POST', headers: ownerJar.header({ 'X-CSRF-Token': 'wrong' }), body: { label: 'Wrong CSRF' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'CSRF_INVALID');

    res = await request(port, keysUrl, {
      method: 'POST', headers: ownerJar.csrfHeaders({ Origin: 'http://evil.example' }), body: { label: 'Bad Origin' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'ORIGIN_MISMATCH');

    // --- Пустой список и валидация ---
    res = await request(port, keysUrl, { headers: ownerJar.header() });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, keys: [] });

    res = await request(port, keysUrl, { headers: memberJar.header() });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.keys, []);

    res = await request(port, keysUrl, { headers: outsiderJar.header() });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'TEAM_FORBIDDEN');

    res = await request(port, '/work-api/teams/team_0000000000000000/keys', { headers: ownerJar.header() });
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, 'TEAM_NOT_FOUND');

    res = await request(port, '/work-api/teams/not-a-team/keys', { headers: ownerJar.header() });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'TEAM_INVALID');

    for (const label of ['', '   ', 'x'.repeat(61), 'bad\u0007label']) {
      res = await request(port, keysUrl, { method: 'POST', headers: ownerJar.csrfHeaders(), body: { label } });
      assert.equal(res.status, 400, `label=${JSON.stringify(label)}: ожидали 400`);
      assert.equal(res.json.error.code, 'TEAM_KEY_LABEL_INVALID');
    }
    assert.equal(fs.existsSync(path.join(dataDir, 'web-key-secret')), false, 'неудачные попытки не создают секрет');

    // Участник не может создать ключ — 403 до генерации.
    res = await request(port, keysUrl, { method: 'POST', headers: memberJar.csrfHeaders(), body: { label: 'Member key' } });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'TEAM_FORBIDDEN');
    res = await request(port, keysUrl, { method: 'POST', headers: outsiderJar.csrfHeaders(), body: { label: 'Outsider key' } });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'TEAM_FORBIDDEN');

    // --- Владелец создаёт первый ключ: секрет показывается один раз ---
    clock += 1000;
    res = await request(port, keysUrl, { method: 'POST', headers: ownerJar.csrfHeaders(), body: { label: 'Общак' } });
    assert.equal(res.status, 201);
    assert.equal(res.json.ok, true);
    assert.match(res.json.secretKey, /^byokdock_[A-Za-z0-9_-]{43}$/);
    assertPublicKeyFields(res.json.key);
    assert.match(res.json.key.id, /^tkey_[0-9a-f]{32}$/);
    assert.equal(res.json.key.label, 'Общак');
    assert.equal(res.json.key.createdBy, owner.id);
    assert.equal(res.json.key.revokedAt, null);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.text.includes('"cipher"'), false);
    assert.equal(res.text.includes('"keyHash"'), false);
    const keyId1 = res.json.key.id;
    const secretKey1 = res.json.secretKey;

    // --- Второй ключ, сортировка по createdAt ---
    clock += 1000;
    res = await request(port, keysUrl, { method: 'POST', headers: ownerJar.csrfHeaders(), body: { label: 'Второй' } });
    assert.equal(res.status, 201);
    assert.match(res.json.secretKey, /^byokdock_[A-Za-z0-9_-]{43}$/);
    const keyId2 = res.json.key.id;
    const secretKey2 = res.json.secretKey;
    assert.notEqual(keyId2, keyId1);
    assert.notEqual(secretKey2, secretKey1);
    const createdAt1 = (await request(port, `${keysUrl}/${keyId1}`, { headers: ownerJar.header() })).json.key.createdAt;
    const createdAt2 = res.json.key.createdAt;
    assert.ok(createdAt1 < createdAt2, 'createdAt второго ключа позже первого');

    // --- Участник видит метаданные, но не секрет/шифртекст/хеш ---
    res = await request(port, keysUrl, { headers: memberJar.header() });
    assert.equal(res.status, 200);
    assert.equal(res.json.keys.length, 2);
    assert.deepEqual(res.json.keys.map((k) => k.id), [keyId1, keyId2]);
    assert.deepEqual(res.json.keys.map((k) => k.label), ['Общак', 'Второй']);
    for (const key of res.json.keys) assertPublicKeyFields(key);
    assertNoSecretMaterial(res.text, [secretKey1, secretKey2]);
    assert.equal(res.json.keys[0].createdBy, owner.id);
    assert.equal(res.json.keys[0].revokedAt, null);

    res = await request(port, `${keysUrl}/${keyId1}`, { headers: memberJar.header() });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assertPublicKeyFields(res.json.key);
    assert.equal(res.json.key.id, keyId1);
    assertNoSecretMaterial(res.text, [secretKey1, secretKey2]);

    res = await request(port, `${keysUrl}/${keyId1}`, { headers: outsiderJar.header() });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'TEAM_FORBIDDEN');

    res = await request(port, `${keysUrl}/tkey_${'0'.repeat(32)}`, { headers: memberJar.header() });
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, 'TEAM_KEY_NOT_FOUND');

    res = await request(port, `${keysUrl}/not-a-key`, { headers: memberJar.header() });
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, 'TEAM_KEY_NOT_FOUND');

    // GET элемента не принимает POST.
    res = await request(port, `${keysUrl}/${keyId1}`, { method: 'POST', headers: ownerJar.csrfHeaders() });
    assert.equal(res.status, 405);

    // --- Reveal: владелец и участник получают тот же секрет ---
    res = await request(port, `${keysUrl}/${keyId1}/reveal`, { method: 'POST', headers: ownerJar.csrfHeaders() });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.secretKey, secretKey1);
    assert.equal(res.headers['cache-control'], 'no-store');
    assertNoSecretMaterial(res.text.replace(secretKey1, ''), [secretKey2]);

    res = await request(port, `${keysUrl}/${keyId1}/reveal`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.secretKey, secretKey1);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.text.includes('"cipher"'), false);
    assert.equal(res.text.includes('"keyHash"'), false);

    res = await request(port, `${keysUrl}/${keyId1}/reveal`, { method: 'POST', headers: ownerJar.header() });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'CSRF_INVALID');

    res = await request(port, `${keysUrl}/${keyId1}/reveal`, { method: 'POST', headers: outsiderJar.csrfHeaders() });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'TEAM_FORBIDDEN');

    // GET reveal/revoke не поддерживается.
    res = await request(port, `${keysUrl}/${keyId1}/reveal`, { headers: memberJar.header() });
    assert.equal(res.status, 405);

    // --- Внутренние методы store: верификаторы и шифртекст ---
    const verifiers = server.store.listTeamKeyVerifiers(teamId);
    assert.equal(verifiers.length, 2);
    assert.deepEqual(verifiers.map((v) => v.keyId), [keyId1, keyId2]);
    for (const verifier of verifiers) {
      assert.deepEqual(Object.keys(verifier).sort(), ['keyHash', 'keyId', 'keyKdf', 'keySalt', 'teamId']);
      assert.equal(verifier.teamId, teamId);
      assert.equal(verifier.keyHash.length, 128);
      assert.equal(verifier.keySalt.length, 32);
      assert.deepEqual(verifier.keyKdf, { ...WEB_TEAM_KEY_KDF });
      assert.equal(verifier.cipher, undefined);
    }
    assert.equal(JSON.stringify(verifiers).includes(secretKey1), false);
    assert.equal(JSON.stringify(verifiers).includes(secretKey2), false);
    assert.equal(JSON.stringify(verifiers).includes('aes-256-gcm'), false);
    assert.equal(scryptVerifierHash(secretKey1, verifiers[0]), verifiers[0].keyHash, 'хеш — scrypt с солью и KDF');
    assert.equal(scryptVerifierHash(secretKey2, verifiers[1]), verifiers[1].keyHash);

    const internal1 = server.store.getTeamByokKey(owner.id, teamId, keyId1);
    assert.equal(internal1.id, keyId1);
    assert.equal(internal1.teamId, teamId);
    assert.equal(internal1.label, 'Общак');
    assert.equal(internal1.createdBy, owner.id);
    assert.equal(internal1.revokedAt, null);
    assert.match(internal1.keyHash, /^[0-9a-f]{128}$/);
    assert.match(internal1.keySalt, /^[0-9a-f]{32}$/);
    assert.deepEqual(internal1.keyKdf, { ...WEB_TEAM_KEY_KDF });
    const cipher1 = JSON.parse(internal1.cipher);
    assert.equal(cipher1.v, 1);
    assert.equal(cipher1.alg, 'aes-256-gcm');
    assert.equal(cipher1.ct.includes(secretKey1), false);
    assert.equal(Buffer.from(cipher1.iv, 'base64url').length, 12);
    assert.equal(Buffer.from(cipher1.tag, 'base64url').length, 16);
    assert.equal(Buffer.from(cipher1.ct, 'base64url').length, Buffer.byteLength(secretKey1, 'utf8'));
    assert.equal(internal1.cipher.includes(secretKey1), false, 'в шифртексте нет открытого ключа');
    assert.equal(JSON.stringify(internal1).includes(secretKey1), false);
    const internal2 = server.store.getTeamByokKey(member.id, teamId, keyId2);
    const cipher2 = internal2.cipher;
    assert.equal(internal2.teamId, teamId);

    // Публичный список store не содержит хешей/шифртекста.
    const listed = server.store.listTeamByokKeys(member.id, teamId);
    assert.equal(listed.keys.length, 2);
    assertNoSecretMaterial(JSON.stringify(listed), [secretKey1, secretKey2]);

    // --- Файл секрета рядом с БД: 0600, 32 байта, не в БД и не в логах ---
    const secretFile = path.join(dataDir, 'web-key-secret');
    assert.equal(fs.existsSync(secretFile), true, 'web-key-secret создан при первом использовании');
    assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
    const secretFileText = fs.readFileSync(secretFile, 'utf8').trim();
    assert.match(secretFileText, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(secretFileText, 'base64url').length, 32);
    assert.notEqual(secretFileText, secretKey1);
    assert.equal(secretFileText.includes('byokdock_'), false);

    // Принудительно сбрасываем WAL, чтобы строки точно были в sync.db.
    server.store.db.exec('PRAGMA wal_checkpoint(FULL);');
    const dbFiles = fs.readdirSync(dataDir).filter((name) => name.startsWith('sync.db'));
    assert.ok(dbFiles.includes('sync.db'));
    const dbBytes = Buffer.concat(dbFiles.map((name) => fs.readFileSync(path.join(dataDir, name))));
    const syncDbBytes = fs.readFileSync(path.join(dataDir, 'sync.db'));
    assert.equal(dbBytes.includes(Buffer.from(secretKey1, 'utf8')), false, 'secretKey1 не хранится в БД');
    assert.equal(dbBytes.includes(Buffer.from(secretKey2, 'utf8')), false, 'secretKey2 не хранится в БД');
    assert.equal(syncDbBytes.includes(Buffer.from(secretKey1, 'utf8')), false);
    assert.equal(dbBytes.includes(Buffer.from(secretFileText, 'utf8')), false, 'ключ шифрования не хранится в БД');
    assert.equal(syncDbBytes.includes(Buffer.from('"alg":"aes-256-gcm"', 'utf8')), true, 'в sync.db лежит шифртекст');
    const storedRow = server.store.db.prepare('SELECT * FROM web_team_keys WHERE id = ?').get(keyId1);
    assert.ok(storedRow);
    assert.equal(storedRow.cipher.includes(secretKey1), false);
    assert.deepEqual(
      Object.keys(storedRow).sort(),
      ['cipher', 'created_at', 'created_by', 'id', 'key_hash', 'key_kdf', 'key_salt', 'label', 'revoked_at', 'team_id'],
    );

    // --- Участник не может отозвать; владелец отзывает ---
    res = await request(port, `${keysUrl}/${keyId1}/revoke`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'TEAM_FORBIDDEN');
    res = await request(port, `${keysUrl}/${keyId1}/revoke`, { method: 'POST', headers: outsiderJar.csrfHeaders() });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'TEAM_FORBIDDEN');

    clock += 1000;
    res = await request(port, `${keysUrl}/${keyId1}/revoke`, { method: 'POST', headers: ownerJar.csrfHeaders() });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assertPublicKeyFields(res.json.key);
    assert.equal(res.json.key.id, keyId1);
    assert.ok(res.json.key.revokedAt);
    const revokedAt1 = res.json.key.revokedAt;
    assertNoSecretMaterial(res.text, [secretKey1, secretKey2]);
    assert.equal(res.text.includes('"cipher"'), false);

    // Список по умолчанию без отозванного; includeRevoked=1 показывает оба.
    res = await request(port, keysUrl, { headers: memberJar.header() });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.keys.map((k) => k.id), [keyId2]);

    res = await request(port, `${keysUrl}?includeRevoked=1`, { headers: memberJar.header() });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.keys.map((k) => k.id), [keyId1, keyId2]);
    assert.equal(res.json.keys[0].revokedAt, revokedAt1);

    // Метаданные отозванного ключа доступны участнику.
    res = await request(port, `${keysUrl}/${keyId1}`, { headers: memberJar.header() });
    assert.equal(res.status, 200);
    assert.equal(res.json.key.revokedAt, revokedAt1);
    assertNoSecretMaterial(res.text, [secretKey1, secretKey2]);

    // Отозванный reveal/revoke — 410; участник всё равно не может отзывать.
    res = await request(port, `${keysUrl}/${keyId1}/reveal`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 410);
    assert.equal(res.json.error.code, 'TEAM_KEY_REVOKED');
    res = await request(port, `${keysUrl}/${keyId1}/reveal`, { method: 'POST', headers: ownerJar.csrfHeaders() });
    assert.equal(res.status, 410);
    assert.equal(res.json.error.code, 'TEAM_KEY_REVOKED');
    res = await request(port, `${keysUrl}/${keyId1}/revoke`, { method: 'POST', headers: ownerJar.csrfHeaders() });
    assert.equal(res.status, 410);
    assert.equal(res.json.error.code, 'TEAM_KEY_REVOKED');
    res = await request(port, `${keysUrl}/${keyId1}/revoke`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'TEAM_FORBIDDEN');

    // Store-уровень: отзыв идемпотентен и возвращает ту же публичную запись.
    const storeRevokedAgain = server.store.revokeTeamByokKey(owner.id, teamId, keyId1);
    assertPublicKeyFields(storeRevokedAgain);
    assert.equal(storeRevokedAgain.revokedAt, revokedAt1);

    // Верификаторы больше не содержат отозванный ключ.
    const activeVerifiers = server.store.listTeamKeyVerifiers(teamId);
    assert.equal(activeVerifiers.length, 1);
    assert.equal(activeVerifiers[0].keyId, keyId2);

    // Активный ключ по-прежнему расшифровывается участником.
    res = await request(port, `${keysUrl}/${keyId2}/reveal`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 200);
    assert.equal(res.json.secretKey, secretKey2);

    // --- Повреждённый файл секрета: понятная 500 без утечек ---
    fs.writeFileSync(secretFile, 'not-a-valid-secret\n', { mode: 0o600 });
    res = await request(port, keysUrl, { method: 'POST', headers: ownerJar.csrfHeaders(), body: { label: 'Broken' } });
    assert.equal(res.status, 500);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error.code, 'WEB_KEY_ENC_UNAVAILABLE');
    assert.equal(res.text.includes('not-a-valid-secret'), false);
    res = await request(port, `${keysUrl}/${keyId2}/reveal`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, 'WEB_KEY_ENC_UNAVAILABLE');
    assert.equal(res.text.includes('not-a-valid-secret'), false);
    assert.equal(res.text.includes(secretKey2), false);

    // Восстанавливаем файл — ключ снова расшифровывается.
    fs.writeFileSync(secretFile, `${secretFileText}\n`, { mode: 0o600 });
    res = await request(port, `${keysUrl}/${keyId2}/reveal`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 200);
    assert.equal(res.json.secretKey, secretKey2);

    // --- Битый секрет в окружении: 500 без секретов; чужой секрет не расшифрует ---
    process.env.BYOK_WEB_KEY_ENC_SECRET = 'too-short';
    res = await request(port, keysUrl, { method: 'POST', headers: ownerJar.csrfHeaders(), body: { label: 'Env broken' } });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, 'WEB_KEY_ENC_UNAVAILABLE');
    assert.equal(res.text.includes('too-short'), false);
    res = await request(port, `${keysUrl}/${keyId2}/reveal`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, 'WEB_KEY_ENC_UNAVAILABLE');

    process.env.BYOK_WEB_KEY_ENC_SECRET = crypto.randomBytes(32).toString('base64url');
    res = await request(port, `${keysUrl}/${keyId2}/reveal`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, 'WEB_KEY_DECRYPT_FAILED');
    assert.equal(res.text.includes(secretKey2), false);
    delete process.env.BYOK_WEB_KEY_ENC_SECRET;

    // --- AAD привязан к teamId|keyId: чужой шифртекст не расшифровывается ---
    server.store.db.prepare('UPDATE web_team_keys SET cipher = ? WHERE id = ?').run(internal1.cipher, keyId2);
    res = await request(port, `${keysUrl}/${keyId2}/reveal`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, 'WEB_KEY_DECRYPT_FAILED');
    assert.equal(res.text.includes(secretKey1), false);
    assert.equal(res.text.includes(secretKey2), false);
    server.store.db.prepare('UPDATE web_team_keys SET cipher = ? WHERE id = ?').run(cipher2, keyId2);
    res = await request(port, `${keysUrl}/${keyId2}/reveal`, { method: 'POST', headers: memberJar.csrfHeaders() });
    assert.equal(res.status, 200);
    assert.equal(res.json.secretKey, secretKey2);

    // --- Логи: только метод/путь/статус/длительность, без секретов ---
    assert.ok(logs.length > 0);
    for (const entry of logs) {
      assert.deepEqual(Object.keys(entry).sort(), ['method', 'ms', 'path', 'status']);
    }
    const logText = JSON.stringify(logs);
    assert.equal(logText.includes(secretKey1), false);
    assert.equal(logText.includes(secretKey2), false);
    assert.equal(logText.includes(secretFileText), false);
    assert.equal(logText.includes('byokdock_'), false);
    assert.equal(logText.includes('password-one'), false);
    assert.equal(logText.includes('Общак'), false);
    assert.equal(logText.includes('"cipher"'), false);
  } finally {
    restoreEnv();
    await closeServer(server);
    removeDir(dataDir);
    removeDir(webDir);
  }
});

test('v0.23 web team keys: лимит 100 активных ключей и права store', () => {
  const dataDir = makeTempDir('byokdock-web-team-keys-limit-');
  let clock = Date.now();
  const store = new CloudStore({ dataDir, now: () => (clock += 1000) });
  try {
    const owner = store.register({ nick: 'limit_owner', password: 'password-one' });
    const member = store.register({ nick: 'limit_member', password: 'password-one' });
    const outsider = store.register({ nick: 'limit_outsider', password: 'password-one' });
    const ownerId = owner.account.id;
    const memberId = member.account.id;
    const outsiderId = outsider.account.id;
    const { team } = store.createTeam(ownerId, { name: 'Limit Team' });
    const invite = store.createInvite(ownerId, team.id);
    store.joinTeam(memberId, { code: invite.code });

    const payload = (label) => ({
      label,
      keyHash: 'a'.repeat(128),
      keySalt: 'b'.repeat(32),
      keyKdf: { ...WEB_TEAM_KEY_KDF },
      cipher: 'fake-cipher',
    });

    // Валидация полей store.
    assert.throws(() => store.createTeamByokKey(ownerId, team.id, { ...payload('x'), label: '' }), (err) => err instanceof CloudError && err.code === 'TEAM_KEY_LABEL_INVALID' && err.status === 400);
    assert.throws(() => store.createTeamByokKey(ownerId, team.id, { ...payload('x'), label: 'x'.repeat(61) }), (err) => err instanceof CloudError && err.code === 'TEAM_KEY_LABEL_INVALID');
    assert.throws(() => store.createTeamByokKey(ownerId, team.id, { ...payload('x'), keyHash: '' }), (err) => err instanceof CloudError && err.code === 'TEAM_KEY_INVALID');
    assert.throws(() => store.createTeamByokKey(ownerId, team.id, { ...payload('x'), keyKdf: 'not-json' }), (err) => err instanceof CloudError && err.code === 'TEAM_KEY_INVALID');

    // Только владелец создаёт; участник и посторонний — 403.
    assert.throws(() => store.createTeamByokKey(memberId, team.id, payload('member')), (err) => err instanceof CloudError && err.code === 'TEAM_FORBIDDEN' && err.status === 403);
    assert.throws(() => store.createTeamByokKey(outsiderId, team.id, payload('outsider')), (err) => err instanceof CloudError && err.code === 'TEAM_FORBIDDEN');

    const created = [];
    for (let i = 0; i < 100; i += 1) {
      created.push(store.createTeamByokKey(ownerId, team.id, payload(`Key ${i + 1}`)));
    }
    assert.match(created[0].id, /^tkey_[0-9a-f]{32}$/);
    assertPublicKeyFields(created[0]);
    assert.equal(created[0].label, 'Key 1');
    assert.equal(created[0].revokedAt, null);
    assert.equal(new Set(created.map((k) => k.id)).size, 100);

    assert.throws(
      () => store.createTeamByokKey(ownerId, team.id, payload('Over limit')),
      (err) => err instanceof CloudError && err.code === 'TEAM_KEY_LIMIT' && err.status === 409,
    );

    const listed = store.listTeamByokKeys(memberId, team.id);
    assert.equal(listed.keys.length, 100);
    const times = listed.keys.map((k) => k.createdAt);
    assert.deepEqual(times, [...times].sort(), 'сортировка по createdAt');
    assert.equal(listed.keys[0].id, created[0].id);
    assert.equal(listed.keys[99].id, created[99].id);
    assert.throws(() => store.listTeamByokKeys(outsiderId, team.id), (err) => err instanceof CloudError && err.status === 403);

    // getTeamByokKey: участник получает внутреннюю запись, посторонний — 403, чужой id — 404.
    const internal = store.getTeamByokKey(memberId, team.id, created[0].id);
    assert.equal(internal.id, created[0].id);
    assert.equal(internal.teamId, team.id);
    assert.equal(internal.label, 'Key 1');
    assert.equal(internal.keyHash, 'a'.repeat(128));
    assert.equal(internal.keySalt, 'b'.repeat(32));
    assert.deepEqual(internal.keyKdf, { ...WEB_TEAM_KEY_KDF });
    assert.equal(internal.cipher, 'fake-cipher');
    assert.equal(internal.createdBy, ownerId);
    assert.equal(internal.revokedAt, null);
    assert.throws(() => store.getTeamByokKey(outsiderId, team.id, created[0].id), (err) => err instanceof CloudError && err.status === 403);
    assert.throws(() => store.getTeamByokKey(memberId, team.id, `tkey_${'f'.repeat(32)}`), (err) => err instanceof CloudError && err.code === 'TEAM_KEY_NOT_FOUND' && err.status === 404);
    assert.throws(() => store.getTeamByokKey(memberId, team.id, 'bad-id'), (err) => err instanceof CloudError && err.code === 'TEAM_KEY_NOT_FOUND');

    // Верификаторы: 100 активных, без cipher и без публичного HTTP-маршрута.
    const verifiers = store.listTeamKeyVerifiers(team.id);
    assert.equal(verifiers.length, 100);
    assert.deepEqual(verifiers[0], {
      keyId: created[0].id,
      teamId: team.id,
      keyHash: 'a'.repeat(128),
      keySalt: 'b'.repeat(32),
      keyKdf: { ...WEB_TEAM_KEY_KDF },
    });
    assert.equal(JSON.stringify(verifiers).includes('fake-cipher'), false);
    assert.throws(() => store.listTeamKeyVerifiers('team_0000000000000000'), (err) => err instanceof CloudError && err.code === 'TEAM_NOT_FOUND' && err.status === 404);
    assert.throws(() => store.listTeamKeyVerifiers('bad'), (err) => err instanceof CloudError && err.code === 'TEAM_INVALID' && err.status === 400);

    // Отзыв: только владелец, идемпотентен, освобождает слот лимита.
    assert.throws(() => store.revokeTeamByokKey(memberId, team.id, created[0].id), (err) => err instanceof CloudError && err.code === 'TEAM_FORBIDDEN' && err.status === 403);
    assert.throws(() => store.revokeTeamByokKey(outsiderId, team.id, created[0].id), (err) => err instanceof CloudError && err.code === 'TEAM_FORBIDDEN');
    const revoked = store.revokeTeamByokKey(ownerId, team.id, created[0].id);
    assertPublicKeyFields(revoked);
    assert.equal(revoked.id, created[0].id);
    assert.ok(revoked.revokedAt);
    const revokedAgain = store.revokeTeamByokKey(ownerId, team.id, created[0].id);
    assert.equal(revokedAgain.revokedAt, revoked.revokedAt, 'повторный отзыв идемпотентен');
    assert.equal(store.listTeamByokKeys(memberId, team.id).keys.length, 99);
    assert.equal(store.listTeamByokKeys(memberId, team.id, { includeRevoked: true }).keys.length, 100);
    assert.equal(store.listTeamByokKeys(memberId, team.id, { includeRevoked: true }).keys[0].revokedAt, revoked.revokedAt);
    assert.equal(store.listTeamKeyVerifiers(team.id).length, 99);
    assert.equal(store.listTeamKeyVerifiers(team.id).some((v) => v.keyId === created[0].id), false);

    const replacement = store.createTeamByokKey(ownerId, team.id, payload('Replacement'));
    assert.equal(store.listTeamByokKeys(memberId, team.id).keys.length, 100);
    assert.equal(store.listTeamByokKeys(memberId, team.id).keys[99].id, replacement.id);
  } finally {
    store.close();
    removeDir(dataDir);
  }
});

test('v0.23 web team keys: секрет через опции createWebApi (keyEncSecret / keySecretPath)', async () => {
  const restoreEnv = withEnv('BYOK_WEB_KEY_ENC_SECRET', undefined);
  const dirs = [];
  try {
    // 1) Явный keyEncSecret: файл рядом с БД не создаётся.
    const dataDirA = makeTempDir('byokdock-web-team-keys-opt-a-');
    dirs.push(dataDirA);
    const storeA = new CloudStore({ dataDir: dataDirA });
    const encSecret = crypto.randomBytes(32).toString('base64url');
    const apiA = await startWebApiOnly({ store: storeA, webOptions: { keyEncSecret: encSecret } });
    try {
      const { jar, account } = await registerAccount(apiA.port, 'opt_owner');
      let res = await request(apiA.port, '/work-api/teams', {
        method: 'POST', headers: jar.csrfHeaders(), body: { name: 'Opt Team' },
      });
      assert.equal(res.status, 201);
      const teamId = res.json.team.id;
      const keysUrl = `/work-api/teams/${teamId}/keys`;
      res = await request(apiA.port, keysUrl, { method: 'POST', headers: jar.csrfHeaders(), body: { label: 'Opt key' } });
      assert.equal(res.status, 201);
      assert.match(res.json.secretKey, /^byokdock_/);
      const keyId = res.json.key.id;
      const secretKey = res.json.secretKey;
      assert.equal(res.json.key.createdBy, account.id);
      assert.equal(fs.existsSync(path.join(dataDirA, 'web-key-secret')), false, 'при явном секрете файл не создаётся');
      res = await request(apiA.port, `${keysUrl}/${keyId}/reveal`, { method: 'POST', headers: jar.csrfHeaders() });
      assert.equal(res.status, 200);
      assert.equal(res.json.secretKey, secretKey);

      // Битый явный секрет даёт 500 без утечки.
      const badApi = await startWebApiOnly({
        store: storeA,
        webOptions: { keyEncSecret: 'broken-secret-value' },
      });
      try {
        res = await request(badApi.port, keysUrl, { method: 'POST', headers: jar.csrfHeaders(), body: { label: 'Bad secret' } });
        assert.equal(res.status, 500);
        assert.equal(res.json.error.code, 'WEB_KEY_ENC_UNAVAILABLE');
        assert.equal(res.text.includes('broken-secret-value'), false);
        res = await request(badApi.port, `${keysUrl}/${keyId}/reveal`, { method: 'POST', headers: jar.csrfHeaders() });
        assert.equal(res.status, 500);
        assert.equal(res.json.error.code, 'WEB_KEY_ENC_UNAVAILABLE');
        assert.equal(res.text.includes(secretKey), false);
      } finally {
        await badApi.close();
      }
    } finally {
      await apiA.close();
      storeA.close();
    }

    // 2) Явный keySecretPath: файл создаётся в указанном месте с 0600.
    const dataDirB = makeTempDir('byokdock-web-team-keys-opt-b-');
    const customDir = makeTempDir('byokdock-web-team-keys-secret-dir-');
    dirs.push(dataDirB, customDir);
    const customSecretPath = path.join(customDir, 'nested', 'custom-web-key-secret');
    const storeB = new CloudStore({ dataDir: dataDirB });
    const apiB = await startWebApiOnly({ store: storeB, webOptions: { keySecretPath: customSecretPath } });
    try {
      const { jar } = await registerAccount(apiB.port, 'opt_path_owner');
      let res = await request(apiB.port, '/work-api/teams', {
        method: 'POST', headers: jar.csrfHeaders(), body: { name: 'Opt Path Team' },
      });
      assert.equal(res.status, 201);
      const teamId = res.json.team.id;
      const keysUrl = `/work-api/teams/${teamId}/keys`;
      res = await request(apiB.port, keysUrl, { method: 'POST', headers: jar.csrfHeaders(), body: { label: 'Path key' } });
      assert.equal(res.status, 201);
      assert.equal(fs.existsSync(customSecretPath), true, 'секрет создан по keySecretPath');
      assert.equal(fs.statSync(customSecretPath).mode & 0o777, 0o600);
      assert.equal(fs.existsSync(path.join(dataDirB, 'web-key-secret')), false, 'файл рядом с БД не создан');
      res = await request(apiB.port, `${keysUrl}/${res.json.key.id}/reveal`, { method: 'POST', headers: jar.csrfHeaders() });
      assert.equal(res.status, 200);
      assert.match(res.json.secretKey, /^byokdock_[A-Za-z0-9_-]{43}$/);
    } finally {
      await apiB.close();
      storeB.close();
    }
  } finally {
    restoreEnv();
    for (const dir of dirs) removeDir(dir);
  }
});
