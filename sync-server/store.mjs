import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CloudError, hashPassword, verifyPassword, validateNick, validatePassword,
  generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode, hashToken,
  newId, newSessionToken, SESSION_TTL_MS, CHALLENGE_TTL_MS, MAX_FAILED_ATTEMPTS,
  LOCK_MS, isValidDeviceId, cleanDeviceName, cleanPlatform,
  deviceIdFromPublicKey, verifySignature,
} from './validate.mjs';

const MAX_BLOB_BYTES = 8 * 1024 * 1024;
const MAX_BASE64 = Math.ceil(MAX_BLOB_BYTES * 1.4);
const TEAM_ID_RE = /^team_[0-9a-f]{8,32}$/;
const TEAM_KEY_ID_RE = /^tkey_[0-9a-f]{16,32}$/;
const TEAM_KEY_LABEL_MAX = 60;
const TEAM_KEY_ACTIVE_LIMIT = 100;
const TEAM_KEY_SECRET_PART_MAX = 2048;
const TEAM_KEY_CIPHER_MAX = 8192;

function iso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

function parseJson(value, fallback = null) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function publicAccount(row) {
  return {
    id: row.id,
    nick: row.nick,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicSession(row) {
  return {
    id: row.id,
    deviceId: row.device_id || null,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at || null,
    expiresAt: row.expires_at,
    current: false,
    active: !row.revoked_at && Date.parse(row.expires_at) > Date.now(),
  };
}

function publicDevice(row) {
  return {
    deviceId: row.device_id,
    name: row.name,
    platform: row.platform || 'unknown',
    publicKey: row.public_key,
    boundAt: row.bound_at,
    lastSeenAt: row.last_seen_at || null,
    revokedAt: row.revoked_at || null,
  };
}

function publicBlob(row) {
  if (!row) return null;
  return {
    scope: row.scope,
    ownerId: row.owner_id,
    version: row.version,
    iv: row.iv,
    ciphertext: row.ciphertext,
    updatedBy: row.updated_by || null,
    updatedAt: row.updated_at,
  };
}

/** Публичные метаданные командного BYOK-ключа: без хеша, KDF и шифртекста. */
function publicTeamKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    label: row.label,
    createdBy: row.created_by,
    createdAt: row.created_at,
    revokedAt: row.revoked_at || null,
  };
}

/** Внутренняя запись ключа (с шифртекстом и хешем) — только для сервера. */
function internalTeamKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    teamId: row.team_id,
    label: row.label,
    keyHash: row.key_hash,
    keySalt: row.key_salt,
    keyKdf: parseJson(row.key_kdf, null),
    cipher: row.cipher,
    createdBy: row.created_by,
    createdAt: row.created_at,
    revokedAt: row.revoked_at || null,
  };
}

function cleanTeamKeyLabel(raw) {
  if (typeof raw !== 'string') throw new CloudError('Название ключа: от 1 до 60 символов', 'TEAM_KEY_LABEL_INVALID', 400);
  const label = raw.trim();
  if (!label || label.length > TEAM_KEY_LABEL_MAX || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new CloudError('Название ключа: от 1 до 60 печатных символов', 'TEAM_KEY_LABEL_INVALID', 400);
  }
  return label;
}

function cleanSecretPart(raw, field, max = TEAM_KEY_SECRET_PART_MAX) {
  if (typeof raw !== 'string') throw new CloudError(`Некорректное поле ${field}`, 'TEAM_KEY_INVALID', 400);
  const value = raw.trim();
  if (!value || value.length > max) throw new CloudError(`Некорректное поле ${field}`, 'TEAM_KEY_INVALID', 400);
  return value;
}

function normalizeTeamKeyKdf(raw) {
  let kdf = raw;
  if (typeof raw === 'string') {
    try { kdf = JSON.parse(raw); } catch { kdf = null; }
  }
  if (!kdf || typeof kdf !== 'object' || Array.isArray(kdf)) {
    throw new CloudError('Некорректные параметры KDF ключа', 'TEAM_KEY_INVALID', 400);
  }
  const text = JSON.stringify(kdf);
  if (text.length > 1024) throw new CloudError('Слишком большие параметры KDF ключа', 'TEAM_KEY_INVALID', 400);
  return text;
}

export class CloudStore {
  constructor({ dataDir, now = () => Date.now() } = {}) {
    if (!dataDir) throw new Error('Не задан каталог данных облачной синхронизации');
    this.dataDir = dataDir;
    this.now = now;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = path.join(dataDir, 'sync.db');
    this.db = new DatabaseSync(this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* ignore */ }
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this._migrate();
  }

  _now() {
    const value = this.now();
    return Number.isFinite(value) ? value : Date.now();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        nick TEXT NOT NULL,
        nick_norm TEXT NOT NULL UNIQUE,
        password TEXT NOT NULL,
        recovery_codes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        device_id TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        public_key TEXT NOT NULL,
        bound_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_devices_account ON devices(account_id);
      CREATE TABLE IF NOT EXISTS challenges (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS sync_blobs (
        scope TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        updated_by TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, owner_id)
      );
      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY,
        owner_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_members (
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        joined_at TEXT NOT NULL,
        PRIMARY KEY (team_id, account_id)
      );
      CREATE TABLE IF NOT EXISTS team_invites (
        code_hash TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_by TEXT,
        used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS web_team_keys (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        key_salt TEXT NOT NULL,
        key_kdf TEXT NOT NULL,
        cipher TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_web_team_keys_team ON web_team_keys(team_id);
    `);
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }

  _transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  _createSession(accountId, deviceId = null) {
    const now = this._now();
    const id = newId('ses');
    const token = newSessionToken();
    this.db.prepare(`
      INSERT INTO sessions(token_hash, id, account_id, device_id, created_at, last_seen_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(hashToken(token), id, accountId, deviceId && isValidDeviceId(deviceId) ? deviceId : null, iso(now), iso(now), iso(now + SESSION_TTL_MS));
    // Ограничение активных сессий: старые отзываются.
    const rows = this.db.prepare(`
      SELECT id FROM sessions WHERE account_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at ASC
    `).all(accountId, iso(now));
    if (rows.length > 50) {
      const revoke = this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?');
      for (const row of rows.slice(0, rows.length - 50)) revoke.run(iso(now), row.id);
    }
    return {
      token,
      session: { id, deviceId: deviceId && isValidDeviceId(deviceId) ? deviceId : null, createdAt: iso(now), expiresAt: iso(now + SESSION_TTL_MS) },
    };
  }

  _getAccountByToken(token) {
    if (typeof token !== 'string' || !/^byokcloud_[0-9a-f]{64}$/.test(token)) {
      throw new CloudError('Требуется вход в облачный аккаунт', 'AUTH_REQUIRED', 401);
    }
    const now = this._now();
    const session = this.db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hashToken(token));
    if (!session || session.revoked_at || Date.parse(session.expires_at) <= now) {
      throw new CloudError('Сессия недействительна или истекла. Войдите снова.', 'AUTH_INVALID', 401);
    }
    const account = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(session.account_id);
    if (!account) throw new CloudError('Аккаунт не найден', 'AUTH_INVALID', 401);
    if (now - Date.parse(session.last_seen_at || 0) > 60_000) {
      this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(iso(now), session.id);
    }
    return { account, session };
  }

  auth(token) {
    const { account, session } = this._getAccountByToken(token);
    return {
      account: publicAccount(account),
      session: { id: session.id, deviceId: session.device_id || null, createdAt: session.created_at, expiresAt: session.expires_at },
    };
  }

  _makeRecoveryCodes() {
    const codes = generateRecoveryCodes();
    return {
      codes,
      stored: JSON.stringify(codes.map((code) => ({ hash: hashRecoveryCode(code), usedAt: null }))),
    };
  }

  register({ nick, password } = {}) {
    const clean = validateNick(nick);
    validatePassword(password);
    const now = this._now();
    const existing = this.db.prepare('SELECT id FROM accounts WHERE nick_norm = ?').get(clean.norm);
    if (existing) throw new CloudError('Ник уже занят', 'NICK_TAKEN', 409);
    const id = newId('acc');
    const recovery = this._makeRecoveryCodes();
    const passwordHash = hashPassword(password);
    return this._transaction(() => {
      this.db.prepare(`
        INSERT INTO accounts(id, nick, nick_norm, password, recovery_codes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, clean.nick, clean.norm, JSON.stringify(passwordHash), recovery.stored, iso(now), iso(now));
      const { token, session } = this._createSession(id);
      const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
      return { account: publicAccount(row), session: { ...session, token }, recoveryCodes: recovery.codes };
    });
  }

  login({ nick, password, deviceId = null } = {}) {
    let clean;
    try { clean = validateNick(nick); } catch { throw new CloudError('Неверный ник или пароль', 'INVALID_CREDENTIALS', 401); }
    const now = this._now();
    const account = this.db.prepare('SELECT * FROM accounts WHERE nick_norm = ?').get(clean.norm);
    if (!account) throw new CloudError('Неверный ник или пароль', 'INVALID_CREDENTIALS', 401);
    if (account.locked_until && Date.parse(account.locked_until) > now) {
      const seconds = Math.max(1, Math.ceil((Date.parse(account.locked_until) - now) / 1000));
      throw new CloudError(`Слишком много попыток входа. Повторите через ${seconds} с.`, 'ACCOUNT_LOCKED', 429);
    }
    let hash = null;
    try { hash = JSON.parse(account.password); } catch { /* invalid */ }
    const ok = typeof password === 'string' && verifyPassword(password, hash);
    if (!ok) {
      let attempts = account.failed_attempts + 1;
      let lockedUntil = null;
      if (attempts >= MAX_FAILED_ATTEMPTS) {
        lockedUntil = iso(now + LOCK_MS);
        attempts = 0;
      }
      this.db.prepare('UPDATE accounts SET failed_attempts = ?, locked_until = ? WHERE id = ?').run(attempts, lockedUntil, account.id);
      throw new CloudError('Неверный ник или пароль', 'INVALID_CREDENTIALS', 401);
    }
    return this._transaction(() => {
      this.db.prepare('UPDATE accounts SET failed_attempts = 0, locked_until = NULL WHERE id = ?').run(account.id);
      if (deviceId && isValidDeviceId(deviceId)) {
        const device = this.db.prepare('SELECT * FROM devices WHERE device_id = ? AND account_id = ?').get(deviceId, account.id);
        if (device && !device.revoked_at) this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE device_id = ?').run(iso(now), deviceId);
      }
      const { token, session } = this._createSession(account.id, deviceId);
      return { account: publicAccount(account), session: { ...session, token } };
    });
  }

  logout(token) {
    const { session } = this._getAccountByToken(token);
    this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(iso(this._now()), session.id);
    return { ok: true };
  }

  listSessions(token) {
    const { account, session: current } = this._getAccountByToken(token);
    const now = this._now();
    const rows = this.db.prepare('SELECT * FROM sessions WHERE account_id = ? ORDER BY created_at DESC').all(account.id);
    return {
      sessions: rows.map((row) => ({ ...publicSession(row), active: !row.revoked_at && Date.parse(row.expires_at) > now, current: row.id === current.id })),
    };
  }

  revokeSession(token, sessionId) {
    const { account } = this._getAccountByToken(token);
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ? AND account_id = ?').get(sessionId, account.id);
    if (!row) throw new CloudError('Сессия не найдена', 'SESSION_NOT_FOUND', 404);
    this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(iso(this._now()), sessionId);
    return { ok: true };
  }

  changePassword(token, { currentPassword, newPassword } = {}) {
    const { account, session } = this._getAccountByToken(token);
    validatePassword(newPassword);
    let hash = null;
    try { hash = JSON.parse(account.password); } catch { /* invalid */ }
    if (typeof currentPassword !== 'string' || !verifyPassword(currentPassword, hash)) {
      throw new CloudError('Текущий пароль неверен', 'INVALID_PASSWORD', 400);
    }
    if (currentPassword === newPassword) throw new CloudError('Новый пароль должен отличаться от текущего', 'PASSWORD_SAME', 400);
    const now = iso(this._now());
    this._transaction(() => {
      this.db.prepare('UPDATE accounts SET password = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(hashPassword(newPassword)), now, account.id);
      this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND id != ? AND revoked_at IS NULL').run(now, account.id, session.id);
    });
    return { ok: true };
  }

  recover({ nick, recoveryCode, newPassword } = {}) {
    validatePassword(newPassword);
    let clean;
    try { clean = validateNick(nick); } catch { throw new CloudError('Неверный ник или код восстановления', 'RECOVERY_INVALID', 400); }
    const account = this.db.prepare('SELECT * FROM accounts WHERE nick_norm = ?').get(clean.norm);
    if (!account) throw new CloudError('Неверный ник или код восстановления', 'RECOVERY_INVALID', 400);
    const given = hashRecoveryCode(recoveryCode);
    const codes = parseJson(account.recovery_codes, []);
    const item = codes.find((entry) => entry && entry.hash === given && !entry.usedAt);
    if (!item) throw new CloudError('Неверный или уже использованный код восстановления', 'RECOVERY_INVALID', 400);
    const now = iso(this._now());
    const recovery = this._makeRecoveryCodes();
    return this._transaction(() => {
      item.usedAt = now;
      this.db.prepare('UPDATE accounts SET password = ?, recovery_codes = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(hashPassword(newPassword)), recovery.stored, now, account.id,
      );
      this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL').run(now, account.id);
      const created = this._createSession(account.id);
      return { account: publicAccount(account), session: { ...created.session, token: created.token }, recoveryCodes: recovery.codes };
    });
  }

  /* --------------------------- Устройства --------------------------- */

  createChallenge(accountId, { deviceId, publicKey } = {}) {
    if (!isValidDeviceId(deviceId)) throw new CloudError('Некорректный deviceId', 'DEVICE_INVALID', 400);
    if (deviceIdFromPublicKey(publicKey) !== deviceId) {
      throw new CloudError('deviceId не соответствует публичному ключу', 'DEVICE_INVALID', 400);
    }
    const now = this._now();
    const id = newId('chl');
    const nonce = newSessionToken();
    const expiresAt = iso(now + CHALLENGE_TTL_MS);
    this.db.prepare('INSERT INTO challenges(id, account_id, device_id, nonce, expires_at) VALUES (?, ?, ?, ?, ?)').run(id, accountId, deviceId, nonce, expiresAt);
    return { challengeId: id, nonce, expiresAt, payload: `byokdock-cloud-bind:${id}:${nonce}:${deviceId}` };
  }

  bindDevice(accountId, { challengeId, deviceId, publicKey, name, platform, signature } = {}) {
    if (!challengeId || typeof challengeId !== 'string') throw new CloudError('Нет challengeId', 'CHALLENGE_INVALID', 400);
    if (!isValidDeviceId(deviceId)) throw new CloudError('Некорректный deviceId', 'DEVICE_INVALID', 400);
    if (deviceIdFromPublicKey(publicKey) !== deviceId) throw new CloudError('deviceId не соответствует ключу', 'DEVICE_INVALID', 400);
    const now = this._now();
    const challenge = this.db.prepare('SELECT * FROM challenges WHERE id = ?').get(challengeId);
    if (!challenge || challenge.account_id !== accountId || challenge.device_id !== deviceId || challenge.used_at || Date.parse(challenge.expires_at) <= now) {
      throw new CloudError('Запрос привязки недействителен или истёк', 'CHALLENGE_INVALID', 400);
    }
    const payload = `byokdock-cloud-bind:${challengeId}:${challenge.nonce}:${deviceId}`;
    if (!verifySignature(publicKey, payload, signature)) throw new CloudError('Подпись устройства неверна', 'DEVICE_SIGNATURE_INVALID', 400);
    const cleanName = cleanDeviceName(name);
    const cleanPlat = cleanPlatform(platform);
    const existing = this.db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
    if (existing && existing.account_id !== accountId) throw new CloudError('Устройство уже привязано к другому аккаунту', 'DEVICE_TAKEN', 409);
    return this._transaction(() => {
      this.db.prepare('UPDATE challenges SET used_at = ? WHERE id = ?').run(iso(now), challengeId);
      if (existing) {
        this.db.prepare('UPDATE devices SET name = ?, platform = ?, public_key = ?, revoked_at = NULL WHERE device_id = ?').run(cleanName, cleanPlat, publicKey, deviceId);
      } else {
        this.db.prepare('INSERT INTO devices(device_id, account_id, name, platform, public_key, bound_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          deviceId, accountId, cleanName, cleanPlat, publicKey, iso(now), iso(now),
        );
      }
      return publicDevice(this.db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId));
    });
  }

  listDevices(accountId) {
    return {
      devices: this.db.prepare('SELECT * FROM devices WHERE account_id = ? ORDER BY bound_at DESC').all(accountId).map(publicDevice),
    };
  }

  revokeDevice(accountId, deviceId) {
    const row = this.db.prepare('SELECT * FROM devices WHERE device_id = ? AND account_id = ?').get(deviceId, accountId);
    if (!row) throw new CloudError('Устройство не найдено', 'DEVICE_NOT_FOUND', 404);
    const now = iso(this._now());
    this._transaction(() => {
      this.db.prepare('UPDATE devices SET revoked_at = ? WHERE device_id = ?').run(now, deviceId);
      this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND device_id = ? AND revoked_at IS NULL').run(now, accountId, deviceId);
    });
    return { ok: true };
  }

  renameDevice(accountId, deviceId, name) {
    const row = this.db.prepare('SELECT * FROM devices WHERE device_id = ? AND account_id = ?').get(deviceId, accountId);
    if (!row) throw new CloudError('Устройство не найдено', 'DEVICE_NOT_FOUND', 404);
    const cleanName = cleanDeviceName(name);
    this.db.prepare('UPDATE devices SET name = ? WHERE device_id = ?').run(cleanName, deviceId);
    return publicDevice(this.db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId));
  }

  /* ------------------------ Команды и доступ ------------------------ */

  _teamAccess(accountId, teamId) {
    if (!TEAM_ID_RE.test(String(teamId || ''))) throw new CloudError('Некорректный teamId', 'TEAM_INVALID', 400);
    const team = this.db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId);
    if (!team) throw new CloudError('Команда не найдена', 'TEAM_NOT_FOUND', 404);
    const member = this.db.prepare('SELECT * FROM team_members WHERE team_id = ? AND account_id = ?').get(teamId, accountId);
    if (!member) throw new CloudError('Нет доступа к команде', 'TEAM_FORBIDDEN', 403);
    return { team, member };
  }

  createTeam(accountId, { name = 'Команда' } = {}) {
    const cleanName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 40) : 'Команда';
    if (/[\u0000-\u001f\u007f]/.test(cleanName)) throw new CloudError('Некорректное имя команды', 'TEAM_INVALID', 400);
    const now = iso(this._now());
    const id = newId('team', 16);
    this._transaction(() => {
      this.db.prepare('INSERT INTO teams(id, owner_account_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, accountId, cleanName, now, now);
      this.db.prepare('INSERT INTO team_members(team_id, account_id, role, joined_at) VALUES (?, ?, ?, ?)').run(id, accountId, 'owner', now);
    });
    return { team: { id, name: cleanName, ownerAccountId: accountId, role: 'owner', createdAt: now } };
  }

  listTeams(accountId) {
    const rows = this.db.prepare(`
      SELECT t.id, t.name, t.owner_account_id, t.created_at, m.role
      FROM teams t JOIN team_members m ON m.team_id = t.id
      WHERE m.account_id = ? ORDER BY t.created_at ASC
    `).all(accountId);
    return { teams: rows.map((row) => ({ id: row.id, name: row.name, ownerAccountId: row.owner_account_id, role: row.role, createdAt: row.created_at })) };
  }

  createInvite(accountId, teamId, { expiresInMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
    const { team } = this._teamAccess(accountId, teamId);
    if (team.owner_account_id !== accountId) throw new CloudError('Приглашения создаёт только владелец команды', 'TEAM_FORBIDDEN', 403);
    const ttl = Math.max(60_000, Math.min(30 * 24 * 60 * 60 * 1000, Number(expiresInMs) || 7 * 24 * 60 * 60 * 1000));
    const now = this._now();
    const code = `byokinv_${newSessionToken().slice('byokcloud_'.length)}`;
    this.db.prepare('INSERT INTO team_invites(code_hash, team_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
      hashToken(code), teamId, accountId, iso(now), iso(now + ttl),
    );
    return { code, teamId, expiresAt: iso(now + ttl) };
  }

  joinTeam(accountId, { code } = {}) {
    if (typeof code !== 'string' || !/^byokinv_[0-9a-f]{64}$/.test(code.trim())) {
      throw new CloudError('Некорректный код приглашения', 'INVITE_INVALID', 400);
    }
    const now = this._now();
    const invite = this.db.prepare('SELECT * FROM team_invites WHERE code_hash = ?').get(hashToken(code.trim()));
    if (!invite || invite.used_at || Date.parse(invite.expires_at) <= now) {
      throw new CloudError('Приглашение недействительно или уже использовано', 'INVITE_INVALID', 400);
    }
    const team = this.db.prepare('SELECT * FROM teams WHERE id = ?').get(invite.team_id);
    if (!team) throw new CloudError('Команда не найдена', 'TEAM_NOT_FOUND', 404);
    return this._transaction(() => {
      this.db.prepare('UPDATE team_invites SET used_by = ?, used_at = ? WHERE code_hash = ?').run(accountId, iso(now), invite.code_hash);
      const existing = this.db.prepare('SELECT role FROM team_members WHERE team_id = ? AND account_id = ?').get(team.id, accountId);
      if (!existing) this.db.prepare('INSERT INTO team_members(team_id, account_id, role, joined_at) VALUES (?, ?, ?, ?)').run(team.id, accountId, 'member', iso(now));
      return { team: { id: team.id, name: team.name, ownerAccountId: team.owner_account_id, role: existing ? existing.role : 'member' } };
    });
  }

  leaveTeam(accountId, teamId) {
    const { team } = this._teamAccess(accountId, teamId);
    if (team.owner_account_id === accountId) throw new CloudError('Владелец не может выйти из команды, пока она существует', 'TEAM_OWNER_CANNOT_LEAVE', 400);
    this.db.prepare('DELETE FROM team_members WHERE team_id = ? AND account_id = ?').run(teamId, accountId);
    return { ok: true };
  }

  /* ------------------- Обще-командные BYOK-ключи (веб) ------------------- */

  _teamKeyRow(teamId, keyId) {
    if (typeof keyId !== 'string' || !TEAM_KEY_ID_RE.test(keyId)) {
      throw new CloudError('Ключ команды не найден', 'TEAM_KEY_NOT_FOUND', 404);
    }
    const row = this.db.prepare('SELECT * FROM web_team_keys WHERE id = ? AND team_id = ?').get(keyId, teamId);
    if (!row) throw new CloudError('Ключ команды не найден', 'TEAM_KEY_NOT_FOUND', 404);
    return row;
  }

  createTeamByokKey(accountId, teamId, payload = {}) {
    const { team } = this._teamAccess(accountId, teamId);
    if (team.owner_account_id !== accountId) {
      throw new CloudError('Ключи команды создаёт только владелец', 'TEAM_FORBIDDEN', 403);
    }
    const label = cleanTeamKeyLabel(payload.label);
    const keyHash = cleanSecretPart(payload.keyHash, 'keyHash');
    const keySalt = cleanSecretPart(payload.keySalt, 'keySalt');
    const keyKdf = normalizeTeamKeyKdf(payload.keyKdf);
    const cipher = cleanSecretPart(payload.cipher, 'cipher', TEAM_KEY_CIPHER_MAX);
    let id;
    if (payload.id === undefined || payload.id === null) {
      id = newId('tkey', 16);
    } else if (typeof payload.id === 'string' && TEAM_KEY_ID_RE.test(payload.id)) {
      id = payload.id;
    } else {
      throw new CloudError('Некорректный id ключа', 'TEAM_KEY_INVALID', 400);
    }
    const now = iso(this._now());
    return this._transaction(() => {
      const active = this.db.prepare('SELECT COUNT(*) AS c FROM web_team_keys WHERE team_id = ? AND revoked_at IS NULL').get(teamId).c;
      if (active >= TEAM_KEY_ACTIVE_LIMIT) {
        throw new CloudError('Достигнут лимит активных ключей команды (100)', 'TEAM_KEY_LIMIT', 409);
      }
      if (this.db.prepare('SELECT id FROM web_team_keys WHERE id = ?').get(id)) {
        throw new CloudError('Ключ с таким id уже существует', 'TEAM_KEY_INVALID', 409);
      }
      this.db.prepare(`
        INSERT INTO web_team_keys(id, team_id, label, key_hash, key_salt, key_kdf, cipher, created_by, created_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(id, teamId, label, keyHash, keySalt, keyKdf, cipher, accountId, now);
      return publicTeamKey(this.db.prepare('SELECT * FROM web_team_keys WHERE id = ?').get(id));
    });
  }

  listTeamByokKeys(accountId, teamId, { includeRevoked = false } = {}) {
    this._teamAccess(accountId, teamId);
    const rows = includeRevoked
      ? this.db.prepare('SELECT * FROM web_team_keys WHERE team_id = ? ORDER BY created_at ASC, id ASC').all(teamId)
      : this.db.prepare('SELECT * FROM web_team_keys WHERE team_id = ? AND revoked_at IS NULL ORDER BY created_at ASC, id ASC').all(teamId);
    return { keys: rows.map(publicTeamKey) };
  }

  getTeamByokKey(accountId, teamId, keyId) {
    this._teamAccess(accountId, teamId);
    return internalTeamKey(this._teamKeyRow(teamId, keyId));
  }

  revokeTeamByokKey(accountId, teamId, keyId) {
    const { team } = this._teamAccess(accountId, teamId);
    if (team.owner_account_id !== accountId) {
      throw new CloudError('Отзывать ключи может только владелец команды', 'TEAM_FORBIDDEN', 403);
    }
    const row = this._teamKeyRow(teamId, keyId);
    if (!row.revoked_at) {
      this.db.prepare('UPDATE web_team_keys SET revoked_at = ? WHERE id = ? AND team_id = ? AND revoked_at IS NULL').run(iso(this._now()), keyId, teamId);
    }
    return publicTeamKey(this.db.prepare('SELECT * FROM web_team_keys WHERE id = ?').get(keyId));
  }

  listTeamKeyVerifiers(teamId) {
    if (!TEAM_ID_RE.test(String(teamId || ''))) throw new CloudError('Некорректный teamId', 'TEAM_INVALID', 400);
    const team = this.db.prepare('SELECT id FROM teams WHERE id = ?').get(teamId);
    if (!team) throw new CloudError('Команда не найдена', 'TEAM_NOT_FOUND', 404);
    const rows = this.db.prepare(`
      SELECT id, team_id, key_hash, key_salt, key_kdf FROM web_team_keys
      WHERE team_id = ? AND revoked_at IS NULL ORDER BY created_at ASC, id ASC
    `).all(teamId);
    return rows.map((row) => ({
      keyId: row.id,
      teamId: row.team_id,
      keyHash: row.key_hash,
      keySalt: row.key_salt,
      keyKdf: parseJson(row.key_kdf, null),
    }));
  }

  /* -------------------------- Синхронизация -------------------------- */

  _checkBlobPayload({ baseVersion, iv, ciphertext } = {}) {
    if (!Number.isInteger(baseVersion) || baseVersion < 0) throw new CloudError('Некорректная baseVersion', 'SYNC_INVALID', 400);
    if (typeof iv !== 'string' || !/^[A-Za-z0-9_-]{12,64}$/.test(iv)) throw new CloudError('Некорректный iv', 'SYNC_INVALID', 400);
    if (typeof ciphertext !== 'string' || !ciphertext || ciphertext.length > MAX_BASE64 || !/^[A-Za-z0-9+/=_-]+$/.test(ciphertext)) {
      throw new CloudError('Некорректный или слишком большой пакет синхронизации', 'SYNC_INVALID', 400);
    }
    return { baseVersion, iv, ciphertext };
  }

  getBlob(accountId, scope, ownerId) {
    if (scope === 'account') {
      if (ownerId !== accountId) throw new CloudError('Чужой аккаунт недоступен', 'SYNC_FORBIDDEN', 403);
    } else if (scope === 'team') {
      this._teamAccess(accountId, ownerId);
    } else {
      throw new CloudError('Неизвестный scope', 'SYNC_INVALID', 400);
    }
    const row = this.db.prepare('SELECT * FROM sync_blobs WHERE scope = ? AND owner_id = ?').get(scope, ownerId);
    return { blob: publicBlob(row) };
  }

  putBlob(accountId, scope, ownerId, payload) {
    if (scope === 'account') {
      if (ownerId !== accountId) throw new CloudError('Чужой аккаунт недоступен', 'SYNC_FORBIDDEN', 403);
    } else if (scope === 'team') {
      this._teamAccess(accountId, ownerId);
    } else {
      throw new CloudError('Неизвестный scope', 'SYNC_INVALID', 400);
    }
    const { baseVersion, iv, ciphertext } = this._checkBlobPayload(payload);
    const now = `${iso(this._now())}:${newId('upd', 4)}`;
    return this._transaction(() => {
      const current = this.db.prepare('SELECT * FROM sync_blobs WHERE scope = ? AND owner_id = ?').get(scope, ownerId);
      const currentVersion = current ? current.version : 0;
      if (baseVersion !== currentVersion) {
        throw new CloudError('Пакет уже изменён на другом устройстве', 'SYNC_VERSION_CONFLICT', 409);
      }
      const nextVersion = currentVersion + 1;
      if (current) {
        this.db.prepare('UPDATE sync_blobs SET version = ?, iv = ?, ciphertext = ?, updated_by = ?, updated_at = ? WHERE scope = ? AND owner_id = ?').run(
          nextVersion, iv, ciphertext, accountId, now, scope, ownerId,
        );
      } else {
        this.db.prepare('INSERT INTO sync_blobs(scope, owner_id, version, iv, ciphertext, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          scope, ownerId, nextVersion, iv, ciphertext, accountId, now,
        );
      }
      return { version: nextVersion, updatedAt: now, updatedBy: accountId };
    });
  }

  stats() {
    const count = (table) => this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
    return { accounts: count('accounts'), devices: count('devices'), teams: count('teams'), blobs: count('sync_blobs') };
  }
}
