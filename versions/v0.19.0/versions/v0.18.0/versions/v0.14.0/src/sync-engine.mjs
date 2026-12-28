import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  configPath,
  vaultPath,
  writeFileAtomic,
  loadConfig,
  saveConfig,
} from './config.mjs';
import {
  readVaultFile,
  writeVaultFile,
  vaultKeys,
} from './vault.mjs';
import { TeamError } from './team.mjs';

/**
 * Шифрованная синхронизация vault между спаренными устройствами (v0.9.0).
 *
 * По сети передаётся только версионируемый документ синхронизации:
 *  - шифрованные blob'ы ключей провайдеров (AES-256-GCM, ключ из пароля
 *    vault через scrypt с солью, выведенной из id команды);
 *  - метаданные записей (alias, baseUrl, models, версии, автор изменения);
 *  - tombstone'ы удалений (применяются только при прошедшем голосовании).
 * Пароль vault, открытые API-ключи и BYOK-значения в документ не попадают.
 *
 * Офлайн-добавления объединяются (union) по id записи. Конфликты (один alias,
 * разные ключи/версии без возможности однозначно выбрать) не перезаписывают
 * локальные данные молча, а сохраняются в списке конфликтов для показа.
 * Удаления применяются только при наличии прошедшего голосования (voteCheck).
 */

export const SYNC_SCHEMA_VERSION = 2;
export const SYNC_PURPOSE = 'byokdock-sync-vault';
export const SYNC_KDF = Object.freeze({ name: 'scrypt', N: 65536, r: 8, p: 1, keyLen: 32 });
export const SYNC_MAX_RECORDS = 500;
export const SYNC_MAX_BLOB_BYTES = 64 * 1024;
const MAX_SCRYPT_MEM = 256 * 1024 * 1024;
const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DEVICE_RE = /^dev_[0-9a-f]{16}$/;
const VOTE_RE = /^vote_[0-9a-f]{8,32}$/;

export class SyncError extends TeamError {
  constructor(message, code = 'SYNC_ERROR') {
    super(message, code);
    this.name = 'SyncError';
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function syncSalt(teamId) {
  return crypto.createHash('sha256').update(`byokdock-sync-salt-v2\n${teamId}`, 'utf8').digest().subarray(0, 16);
}

function deriveSyncKey(password, teamId) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new SyncError('Пароль vault не задан', 'SYNC_NEEDS_PASSWORD');
  }
  return crypto.scryptSync(Buffer.from(password, 'utf8'), syncSalt(teamId), SYNC_KDF.keyLen, {
    N: SYNC_KDF.N,
    r: SYNC_KDF.r,
    p: SYNC_KDF.p,
    maxmem: MAX_SCRYPT_MEM,
  });
}

function recordAad(teamId, recordId) {
  return Buffer.from(`byokdock:sync:record:v1\n${teamId}\n${recordId}`, 'utf8');
}

function verifyAad(teamId) {
  return Buffer.from(`byokdock:sync:verify:v1\n${teamId}`, 'utf8');
}

function encryptRecordBlob(data, key, teamId, recordId) {
  const nonce = crypto.randomBytes(12);
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(recordAad(teamId, recordId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptRecordBlob(blob, key, teamId, recordId) {
  if (!blob || typeof blob !== 'object') throw new SyncError('Повреждён blob записи', 'SYNC_BAD_RECORD');
  try {
    const nonce = Buffer.from(String(blob.nonce || ''), 'base64');
    const tag = Buffer.from(String(blob.tag || ''), 'base64');
    const ciphertext = Buffer.from(String(blob.ciphertext || ''), 'base64');
    if (nonce.length !== 12 || tag.length !== 16) throw new Error('bad sizes');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    decipher.setAAD(recordAad(teamId, recordId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new SyncError('Не удалось расшифровать запись синхронизации (неверный пароль или повреждённый blob)', 'SYNC_DECRYPT_FAILED');
  }
}

function encryptVerifier(key, teamId) {
  const nonce = crypto.randomBytes(12);
  const plaintext = Buffer.from(JSON.stringify({ purpose: 'byokdock-sync-verify', teamId }), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(verifyAad(teamId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

function checkVerifier(verifier, key, teamId) {
  if (!verifier) return false;
  try {
    const nonce = Buffer.from(String(verifier.nonce || ''), 'base64');
    const tag = Buffer.from(String(verifier.tag || ''), 'base64');
    const ciphertext = Buffer.from(String(verifier.ciphertext || ''), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    decipher.setAAD(verifyAad(teamId));
    decipher.setAuthTag(tag);
    const data = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
    return data && data.purpose === 'byokdock-sync-verify' && data.teamId === teamId;
  } catch {
    return false;
  }
}

function validBlobShape(blob) {
  if (!blob || typeof blob !== 'object' || Array.isArray(blob)) return false;
  for (const field of ['nonce', 'tag', 'ciphertext']) {
    if (typeof blob[field] !== 'string' || blob[field].length === 0 || blob[field].length > SYNC_MAX_BLOB_BYTES * 2) return false;
  }
  const nonce = Buffer.from(blob.nonce, 'base64');
  const tag = Buffer.from(blob.tag, 'base64');
  const ciphertext = Buffer.from(blob.ciphertext, 'base64');
  return nonce.length === 12 && tag.length === 16 && ciphertext.length > 0 && ciphertext.length <= SYNC_MAX_BLOB_BYTES;
}

function validProviderMeta(meta, alias) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  if (meta.alias !== alias) return null;
  const baseUrl = typeof meta.baseUrl === 'string' && /^https?:\/\//.test(meta.baseUrl) && meta.baseUrl.length <= 512 ? meta.baseUrl : null;
  let models = null;
  if (Array.isArray(meta.models)) {
    models = meta.models.filter((m) => typeof m === 'string' && m.length > 0 && m.length <= 128).slice(0, 200);
  }
  const createdAt = typeof meta.createdAt === 'string' && !Number.isNaN(Date.parse(meta.createdAt)) ? meta.createdAt : null;
  return { alias, baseUrl, models, createdAt };
}

function validProviderRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (typeof record.id !== 'string' || !record.id.startsWith('provider:')) return null;
  const alias = record.id.slice('provider:'.length);
  if (!ALIAS_RE.test(alias)) return null;
  if (record.kind !== 'provider' || record.keyId !== alias) return null;
  if (!Number.isInteger(record.version) || record.version < 1) return null;
  if (typeof record.updatedAt !== 'string' || Number.isNaN(Date.parse(record.updatedAt))) return null;
  if (record.updatedBy !== null && record.updatedBy !== undefined && !DEVICE_RE.test(record.updatedBy)) return null;
  const meta = validProviderMeta(record.meta, alias);
  if (!meta) return null;
  if (!validBlobShape(record.blob)) return null;
  return {
    id: record.id,
    kind: 'provider',
    keyId: alias,
    version: record.version,
    updatedAt: record.updatedAt,
    updatedBy: record.updatedBy || null,
    meta,
    blob: { nonce: record.blob.nonce, tag: record.blob.tag, ciphertext: record.blob.ciphertext },
  };
}

function newDoc(teamId) {
  return {
    schemaVersion: SYNC_SCHEMA_VERSION,
    teamId,
    revision: 0,
    updatedAt: null,
    records: {},
    tombstones: {},
    conflicts: {},
    pendingDeletions: {},
    lastSyncAt: null,
    lastSyncSummary: null,
  };
}

export class SyncEngine {
  constructor({ home, teamStore, password = null, now = () => Date.now(), logger = () => {} } = {}) {
    if (!home) throw new SyncError('Не задан каталог данных устройства', 'SYNC_NO_HOME');
    if (!teamStore) throw new SyncError('Не задано хранилище команды', 'SYNC_NO_TEAM');
    this.home = home;
    this.teamStore = teamStore;
    this.now = now;
    this.logger = logger;
    this.file = path.join(home, 'sync-vault.json');
    this._password = typeof password === 'string' && password.length > 0 ? password : null;
    this._keyCache = null;
    this._doc = undefined;
    this.voteChecker = () => false;
  }

  setVoteChecker(fn) {
    this.voteChecker = typeof fn === 'function' ? fn : () => false;
  }

  hasPassword() {
    return Boolean(this._password);
  }

  setPassword(password) {
    const next = typeof password === 'string' && password.length > 0 ? password : null;
    if (next === this._password) return true;
    this._password = next;
    this._keyCache = null;
    if (next) {
      const team = this.teamStore.getTeam();
      if (team) {
        const doc = this._ensureDoc();
        const key = this._key();
        if (doc.verifier && !checkVerifier(doc.verifier, key, team.id)) {
          this._password = null;
          this._keyCache = null;
          throw new SyncError('Пароль vault не подходит к синхронизированному хранилищу', 'SYNC_WRONG_PASSWORD');
        }
        this.sweep();
      }
    }
    return true;
  }

  _key() {
    const team = this._requireTeam();
    if (!this._password) return null;
    if (this._keyCache && this._keyCache.password === this._password && this._keyCache.teamId === team.id) {
      return this._keyCache.key;
    }
    const key = deriveSyncKey(this._password, team.id);
    this._keyCache = { password: this._password, teamId: team.id, key };
    return key;
  }

  _requireTeam() {
    const team = this.teamStore.getTeam();
    if (!team) throw new SyncError('Команда ещё не создана', 'TEAM_NOT_FOUND');
    return team;
  }

  _ensureDoc() {
    if (this._doc) return this._doc;
    const team = this._requireTeam();
    let loaded = null;
    try {
      loaded = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        if (err instanceof SyncError) throw err;
        // JSON-ошибка: не затираем файл молча — это может быть повреждённое,
        // но ценное состояние синхронизации.
        if (err instanceof SyntaxError) throw new SyncError('Файл синхронизации повреждён', 'SYNC_INVALID');
        throw new SyncError('Не удалось прочитать sync-vault.json', 'SYNC_INVALID');
      }
    }
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)
      || loaded.schemaVersion !== SYNC_SCHEMA_VERSION || loaded.teamId !== team.id) {
      this._doc = newDoc(team.id);
      return this._doc;
    }
    const doc = newDoc(team.id);
    doc.revision = Number.isInteger(loaded.revision) && loaded.revision >= 0 ? loaded.revision : 0;
    doc.updatedAt = typeof loaded.updatedAt === 'string' ? loaded.updatedAt : null;
    doc.verifier = loaded.verifier && typeof loaded.verifier === 'object' ? loaded.verifier : null;
    doc.records = {};
    if (loaded.records && typeof loaded.records === 'object' && !Array.isArray(loaded.records)) {
      for (const [id, raw] of Object.entries(loaded.records)) {
        const record = validProviderRecord(raw);
        if (record && record.id === id) doc.records[id] = record;
      }
    }
    doc.tombstones = {};
    if (loaded.tombstones && typeof loaded.tombstones === 'object' && !Array.isArray(loaded.tombstones)) {
      for (const [id, raw] of Object.entries(loaded.tombstones)) {
        if (!id.startsWith('provider:') || !raw || typeof raw !== 'object') continue;
        if (typeof raw.voteId !== 'string' || !VOTE_RE.test(raw.voteId)) continue;
        doc.tombstones[id] = {
          voteId: raw.voteId,
          deletedAt: typeof raw.deletedAt === 'string' ? raw.deletedAt : null,
          deletedBy: typeof raw.deletedBy === 'string' && DEVICE_RE.test(raw.deletedBy) ? raw.deletedBy : null,
        };
      }
    }
    doc.conflicts = {};
    if (loaded.conflicts && typeof loaded.conflicts === 'object' && !Array.isArray(loaded.conflicts)) {
      for (const [id, raw] of Object.entries(loaded.conflicts)) {
        if (!raw || typeof raw !== 'object') continue;
        const remote = raw.remote ? validProviderRecord(raw.remote) : null;
        doc.conflicts[id] = {
          id,
          kind: 'provider',
          keyId: typeof raw.keyId === 'string' ? raw.keyId : id.replace(/^provider:/, ''),
          reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 64) : 'conflict',
          detectedAt: typeof raw.detectedAt === 'string' ? raw.detectedAt : null,
          localVersion: Number.isInteger(raw.localVersion) ? raw.localVersion : null,
          remoteVersion: Number.isInteger(raw.remoteVersion) ? raw.remoteVersion : null,
          localUpdatedBy: typeof raw.localUpdatedBy === 'string' ? raw.localUpdatedBy : null,
          remoteUpdatedBy: typeof raw.remoteUpdatedBy === 'string' ? raw.remoteUpdatedBy : null,
          remote,
        };
      }
    }
    doc.pendingDeletions = {};
    if (loaded.pendingDeletions && typeof loaded.pendingDeletions === 'object' && !Array.isArray(loaded.pendingDeletions)) {
      for (const [id, raw] of Object.entries(loaded.pendingDeletions)) {
        if (!id.startsWith('provider:') || !raw || typeof raw !== 'object') continue;
        if (typeof raw.voteId !== 'string' || !VOTE_RE.test(raw.voteId)) continue;
        doc.pendingDeletions[id] = {
          voteId: raw.voteId,
          deletedAt: typeof raw.deletedAt === 'string' ? raw.deletedAt : null,
          deletedBy: typeof raw.deletedBy === 'string' && DEVICE_RE.test(raw.deletedBy) ? raw.deletedBy : null,
        };
      }
    }
    doc.lastSyncAt = typeof loaded.lastSyncAt === 'string' ? loaded.lastSyncAt : null;
    doc.lastSyncSummary = loaded.lastSyncSummary && typeof loaded.lastSyncSummary === 'object' ? loaded.lastSyncSummary : null;
    this._doc = doc;
    return this._doc;
  }

  _saveDoc() {
    const doc = this._ensureDoc();
    doc.updatedAt = iso(this.now());
    writeFileAtomic(this.file, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  }

  _localId() {
    return this.teamStore.ensureIdentity().deviceId;
  }

  _readLocal() {
    const hasVault = fs.existsSync(vaultPath(this.home));
    const hasConfig = fs.existsSync(configPath(this.home));
    let vaultData = null;
    let keys = {};
    if (hasVault) {
      if (!this._password) throw new SyncError('Пароль vault не задан', 'SYNC_NEEDS_PASSWORD');
      vaultData = readVaultFile(vaultPath(this.home), this._password);
      keys = vaultKeys(vaultData);
    }
    let config = null;
    if (hasConfig) {
      config = loadConfig(this.home);
    }
    return { hasVault, hasConfig, vaultData, keys, config };
  }

  _writeLocal(state) {
    if (!this._password) throw new SyncError('Пароль vault не задан', 'SYNC_NEEDS_PASSWORD');
    if (state.hasVault) {
      writeVaultFile(vaultPath(this.home), state.vaultData, this._password);
    }
    if (state.hasConfig && state.config) {
      saveConfig(this.home, state.config);
    }
  }

  _addConflict(doc, record, remote, reason) {
    doc.conflicts[record.id] = {
      id: record.id,
      kind: 'provider',
      keyId: record.keyId,
      reason,
      detectedAt: iso(this.now()),
      localVersion: record.version,
      localUpdatedBy: record.updatedBy || null,
      remoteVersion: remote.version,
      remoteUpdatedBy: remote.updatedBy || null,
      remote: clone(remote),
    };
    doc.conflicts[record.id].localVersion = record.version;
  }

  /**
   * Перенести локальные ключи vault в документ синхронизации (union по
   * добавлениям; при совпадении alias с другим ключом — конфликт).
   */
  _syncLocalToDoc(doc, key, state) {
    const localId = this._localId();
    let changed = false;
    for (const [alias, apiKey] of Object.entries(state.keys)) {
      if (!ALIAS_RE.test(alias)) continue;
      const id = `provider:${alias}`;
      if (doc.tombstones[id]) {
        // Локальный ключ с alias, удалённый по голосованию: не воскрешаем молча.
        continue;
      }
      const provider = state.config && state.config.providers ? state.config.providers[alias] : null;
      const meta = {
        alias,
        baseUrl: provider && typeof provider.baseUrl === 'string' ? provider.baseUrl : null,
        models: provider && Array.isArray(provider.models) ? [...provider.models] : null,
        createdAt: provider && typeof provider.createdAt === 'string' ? provider.createdAt : null,
      };
      const existing = doc.records[id];
      if (!existing) {
        doc.records[id] = {
          id,
          kind: 'provider',
          keyId: alias,
          version: 1,
          updatedAt: iso(this.now()),
          updatedBy: localId,
          meta,
          blob: encryptRecordBlob({ apiKey }, key, doc.teamId, id),
        };
        delete doc.conflicts[id];
        changed = true;
        continue;
      }
      let existingSecret;
      try {
        existingSecret = decryptRecordBlob(existing.blob, key, doc.teamId, id).apiKey;
      } catch {
        this._addConflict(doc, existing, existing, 'local-decrypt-failed');
        changed = true;
        continue;
      }
      if (existingSecret === apiKey) {
        const metaChanged = existing.meta.baseUrl !== meta.baseUrl
          || existing.meta.createdAt !== meta.createdAt
          || JSON.stringify(existing.meta.models || []) !== JSON.stringify(meta.models || []);
        if (metaChanged) {
          existing.meta = meta;
          existing.version += 1;
          existing.updatedAt = iso(this.now());
          existing.updatedBy = localId;
          changed = true;
        }
      } else if (!doc.conflicts[id]) {
        // Локальный ключ изменён относительно документа: новая версия.
        existing.version += 1;
        existing.updatedAt = iso(this.now());
        existing.updatedBy = localId;
        existing.meta = meta;
        existing.blob = encryptRecordBlob({ apiKey }, key, doc.teamId, id);
        changed = true;
      }
    }
    return changed;
  }

  /** Применить записи документа к локальному vault (только отсутствующие; конфликты не перезаписываются). */
  _applyDocToLocal(doc, key, state) {
    let changed = false;
    for (const record of Object.values(doc.records)) {
      if (doc.tombstones[record.id]) continue;
      const alias = record.keyId;
      let secret;
      try {
        secret = decryptRecordBlob(record.blob, key, doc.teamId, record.id).apiKey;
      } catch {
        continue;
      }
      if (typeof secret !== 'string' || !secret) continue;
      if (Object.hasOwn(state.keys, alias)) {
        if (state.keys[alias] !== secret) {
          if (!doc.conflicts[record.id]) {
            this._addConflict(doc, { ...record, version: record.version }, record, 'differs-from-local');
          }
        }
        continue;
      }
      if (!state.hasVault) continue;
      state.keys[alias] = secret;
      if (state.config) {
        if (!state.config.providers || typeof state.config.providers !== 'object') state.config.providers = {};
        if (!Object.hasOwn(state.config.providers, alias) && record.meta && record.meta.baseUrl) {
          state.config.providers[alias] = {
            alias,
            baseUrl: record.meta.baseUrl,
            models: record.meta.models || null,
            createdAt: record.meta.createdAt || iso(this.now()),
          };
        }
      }
      changed = true;
    }
    return changed;
  }

  /** Обновить документ из локального vault (добавления) и применить новые записи. */
  refreshFromLocal() {
    const team = this._requireTeam();
    const doc = this._ensureDoc();
    if (!this._password) return doc;
    const key = this._key();
    if (doc.verifier && !checkVerifier(doc.verifier, key, team.id)) {
      throw new SyncError('Пароль vault не подходит к синхронизированному хранилищу', 'SYNC_WRONG_PASSWORD');
    }
    if (!doc.verifier) doc.verifier = encryptVerifier(key, team.id);
    if (!fs.existsSync(vaultPath(this.home))) {
      this._saveDoc();
      return doc;
    }
    const state = this._readLocal();
    let changed = this._syncLocalToDoc(doc, key, state);
    if (this._applyDocToLocal(doc, key, state)) changed = true;
    if (state.hasVault) {
      state.vaultData.keys = state.keys;
      this._writeLocal(state);
    }
    if (changed) {
      doc.revision += 1;
      this._saveDoc();
    } else if (!doc.updatedAt) {
      this._saveDoc();
    }
    return doc;
  }

  exportPackage() {
    const team = this._requireTeam();
    const doc = this.refreshFromLocal();
    return {
      schemaVersion: SYNC_SCHEMA_VERSION,
      purpose: SYNC_PURPOSE,
      teamId: team.id,
      senderDeviceId: this._localId(),
      revision: doc.revision,
      updatedAt: doc.updatedAt,
      doc: {
        kdf: { ...SYNC_KDF },
        verifier: doc.verifier || null,
        records: clone(doc.records),
        tombstones: clone(doc.tombstones),
      },
    };
  }

  _validateIncomingDoc(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SyncError('Некорректный пакет синхронизации', 'SYNC_INVALID');
    if (raw.kdf && (raw.kdf.name !== SYNC_KDF.name || raw.kdf.N !== SYNC_KDF.N || raw.kdf.r !== SYNC_KDF.r || raw.kdf.p !== SYNC_KDF.p || raw.kdf.keyLen !== SYNC_KDF.keyLen)) {
      throw new SyncError('Неподдерживаемые параметры KDF синхронизации', 'SYNC_INVALID');
    }
    if (!raw.records || typeof raw.records !== 'object' || Array.isArray(raw.records)) {
      throw new SyncError('Некорректный список записей синхронизации', 'SYNC_INVALID');
    }
    if (!raw.tombstones || typeof raw.tombstones !== 'object' || Array.isArray(raw.tombstones)) {
      throw new SyncError('Некорректный список удалений синхронизации', 'SYNC_INVALID');
    }
    if (Object.keys(raw.records).length > SYNC_MAX_RECORDS || Object.keys(raw.tombstones).length > SYNC_MAX_RECORDS) {
      throw new SyncError('Слишком много записей в пакете синхронизации', 'SYNC_INVALID');
    }
    return raw;
  }

  _applyDeletionLocally(state, alias) {
    let changed = false;
    if (Object.hasOwn(state.keys, alias)) {
      delete state.keys[alias];
      changed = true;
    }
    if (state.config && state.config.providers && Object.hasOwn(state.config.providers, alias)) {
      delete state.config.providers[alias];
      changed = true;
    }
    return changed;
  }

  /**
   * Объединить удалённый документ с локальным:
   * добавления — union; изменения/конфликты — без молчаливой перезаписи;
   * удаления — только с прошедшим голосованием.
   */
  mergeRemoteDoc(remoteRaw, { actorId = null } = {}) {
    const team = this._requireTeam();
    const doc = this._ensureDoc();
    const remote = this._validateIncomingDoc(remoteRaw);
    const key = this._password ? this._key() : null;
    if (remote.verifier && key && !checkVerifier(remote.verifier, key, team.id)) {
      throw new SyncError('Пароль vault не подходит к синхронизированному хранилищу другого устройства', 'SYNC_WRONG_PASSWORD');
    }
    if (key && !doc.verifier) {
      doc.verifier = encryptVerifier(key, team.id);
    }
    const summary = {
      added: [], updated: [], conflicts: [], deletions: [], ignoredDeletions: [], ignored: 0,
    };
    let changed = false;
    let localChanged = false;
    const state = key && fs.existsSync(vaultPath(this.home)) ? this._readLocal() : null;

    // 1. Tombstone'ы: только от прошедшего голосования.
    for (const [id, rawTomb] of Object.entries(remote.tombstones)) {
      if (!id.startsWith('provider:') || !rawTomb || typeof rawTomb !== 'object') continue;
      const alias = id.slice('provider:'.length);
      if (!ALIAS_RE.test(alias)) continue;
      const voteId = typeof rawTomb.voteId === 'string' ? rawTomb.voteId : '';
      if (!VOTE_RE.test(voteId) || !this.voteChecker(voteId, { keyKind: 'provider', keyId: alias })) {
        summary.ignoredDeletions.push(id);
        continue;
      }
      if (doc.tombstones[id]) continue;
      const deletedAt = typeof rawTomb.deletedAt === 'string' && !Number.isNaN(Date.parse(rawTomb.deletedAt)) ? rawTomb.deletedAt : iso(this.now());
      const deletedBy = typeof rawTomb.deletedBy === 'string' && DEVICE_RE.test(rawTomb.deletedBy) ? rawTomb.deletedBy : null;
      doc.tombstones[id] = { voteId, deletedAt, deletedBy: deletedBy || actorId || null };
      delete doc.records[id];
      delete doc.conflicts[id];
      delete doc.pendingDeletions[id];
      if (key && state && this._applyDeletionLocally(state, alias)) {
        localChanged = true;
      }
      summary.deletions.push(id);
      changed = true;
    }

    // 2. Записи: union добавлений, версии, конфликты.
    for (const [id, rawRecord] of Object.entries(remote.records)) {
      const incoming = validProviderRecord(rawRecord);
      if (!incoming || incoming.id !== id) {
        summary.ignored += 1;
        continue;
      }
      if (doc.tombstones[id]) continue;
      const local = doc.records[id];
      if (!local) {
        if (key) {
          let data;
          try {
            data = decryptRecordBlob(incoming.blob, key, team.id, id);
          } catch {
            this._addConflict(doc, { ...incoming, updatedBy: incoming.updatedBy || null }, incoming, 'decrypt-failed');
            summary.conflicts.push(id);
            changed = true;
            continue;
          }
          // Если локально уже есть другой ключ с тем же alias — это конфликт.
          if (state && Object.hasOwn(state.keys, incoming.keyId) && state.keys[incoming.keyId] !== data.apiKey) {
            this._addConflict(doc, { ...incoming, updatedBy: incoming.updatedBy || null }, incoming, 'differs-from-local');
            summary.conflicts.push(id);
            changed = true;
            continue;
          }
          doc.records[id] = incoming;
          if (state) {
            if (!Object.hasOwn(state.keys, incoming.keyId)) {
              state.keys[incoming.keyId] = data.apiKey;
              localChanged = true;
            }
            if (state.config) {
              if (!state.config.providers || typeof state.config.providers !== 'object') state.config.providers = {};
              if (!Object.hasOwn(state.config.providers, incoming.keyId) && incoming.meta.baseUrl) {
                state.config.providers[incoming.keyId] = {
                  alias: incoming.keyId,
                  baseUrl: incoming.meta.baseUrl,
                  models: incoming.meta.models || null,
                  createdAt: incoming.meta.createdAt || iso(this.now()),
                };
                localChanged = true;
              }
            }
          }
          summary.added.push(id);
          changed = true;
        } else {
          // Без пароля можно безопасно объединить только шифрованный blob.
          doc.records[id] = incoming;
          summary.added.push(id);
          changed = true;
        }
        continue;
      }
      if (local.version === incoming.version
        && local.blob.nonce === incoming.blob.nonce
        && local.blob.ciphertext === incoming.blob.ciphertext
        && local.blob.tag === incoming.blob.tag
        && JSON.stringify(local.meta) === JSON.stringify(incoming.meta)) {
        continue;
      }
      if (key && state) {
        let localData;
        let remoteData;
        try {
          localData = decryptRecordBlob(local.blob, key, team.id, id);
        } catch {
          this._addConflict(doc, local, incoming, 'local-decrypt-failed');
          summary.conflicts.push(id);
          changed = true;
          continue;
        }
        try {
          remoteData = decryptRecordBlob(incoming.blob, key, team.id, id);
        } catch {
          this._addConflict(doc, local, incoming, 'decrypt-failed');
          summary.conflicts.push(id);
          changed = true;
          continue;
        }
        if (localData.apiKey === remoteData.apiKey) {
          if (incoming.version > local.version) {
            doc.records[id] = incoming;
            delete doc.conflicts[id];
            summary.updated.push(id);
            changed = true;
          } else if (incoming.version === local.version && JSON.stringify(incoming.meta) !== JSON.stringify(local.meta)) {
            this._addConflict(doc, local, incoming, 'metadata-diverged');
            summary.conflicts.push(id);
            changed = true;
          }
          continue;
        }
        if (!doc.conflicts[id] || doc.conflicts[id].remoteVersion !== incoming.version) {
          this._addConflict(doc, local, incoming, 'different-secret');
          summary.conflicts.push(id);
          changed = true;
        }
        continue;
      }
      // Без пароля сравнить секреты нельзя: любое расхождение — конфликт.
      if (!doc.conflicts[id] || doc.conflicts[id].remoteVersion !== incoming.version) {
        this._addConflict(doc, local, incoming, this._password ? 'different-secret' : 'needs-password');
        summary.conflicts.push(id);
        changed = true;
      }
    }

    if (state && localChanged) {
      state.vaultData.keys = state.keys;
      this._writeLocal(state);
    }
    if (changed) {
      doc.revision += 1;
      doc.lastSyncAt = iso(this.now());
      doc.lastSyncSummary = {
        added: summary.added.length,
        updated: summary.updated.length,
        conflicts: summary.conflicts.length,
        deletions: summary.deletions.length,
        ignoredDeletions: summary.ignoredDeletions.length,
      };
      this._saveDoc();
    }
    return summary;
  }

  applyPackage(pkg, { actorId = null } = {}) {
    const team = this._requireTeam();
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new SyncError('Некорректный пакет синхронизации', 'SYNC_INVALID');
    if (pkg.schemaVersion !== SYNC_SCHEMA_VERSION || pkg.purpose !== SYNC_PURPOSE) {
      throw new SyncError('Неподдерживаемая версия пакета синхронизации', 'SYNC_UNSUPPORTED');
    }
    if (pkg.teamId !== team.id) throw new SyncError('Синхронизация от другой команды', 'SYNC_MISMATCH');
    if (pkg.senderDeviceId && typeof pkg.senderDeviceId === 'string' && pkg.senderDeviceId !== actorId) {
      throw new SyncError('Отправитель пакета не совпадает с устройством канала', 'SYNC_MISMATCH');
    }
    return this.mergeRemoteDoc(pkg.doc, { actorId });
  }

  /** Удалить ключ провайдера после прошедшего голосования (локальный vault + config + документ). */
  deleteProvider(alias, { voteId = null, deletedBy = null } = {}) {
    const team = this._requireTeam();
    if (!ALIAS_RE.test(String(alias || ''))) throw new SyncError('Некорректный alias', 'SYNC_BAD_ALIAS');
    const doc = this._ensureDoc();
    if (!this._password) throw new SyncError('Нужен разблокированный vault для удаления ключа', 'SYNC_NEEDS_PASSWORD');
    if (!voteId || !VOTE_RE.test(voteId)) throw new SyncError('Удаление без голосования запрещено', 'SYNC_VOTE_REQUIRED');
    const id = `provider:${alias}`;
    if (doc.tombstones[id]) return { deleted: false, alias, already: true };
    const key = this._key();
    if (doc.verifier && !checkVerifier(doc.verifier, key, team.id)) {
      throw new SyncError('Пароль vault не подходит к синхронизированному хранилищу', 'SYNC_WRONG_PASSWORD');
    }
    if (fs.existsSync(vaultPath(this.home))) {
      const state = this._readLocal();
      const changed = this._applyDeletionLocally(state, alias);
      if (changed) {
        state.vaultData.keys = state.keys;
        this._writeLocal(state);
      }
    }
    delete doc.records[id];
    delete doc.conflicts[id];
    delete doc.pendingDeletions[id];
    doc.tombstones[id] = {
      voteId,
      deletedAt: iso(this.now()),
      deletedBy: deletedBy && DEVICE_RE.test(deletedBy) ? deletedBy : (this._localId() || null),
    };
    doc.revision += 1;
    this._saveDoc();
    return { deleted: true, alias };
  }

  /** Доприменить удаления, пришедшие без пароля (после разблокировки vault). */
  sweep() {
    const doc = this._ensureDoc();
    if (!this._password) return 0;
    let applied = 0;
    for (const [id, pending] of Object.entries(doc.pendingDeletions)) {
      const alias = id.slice('provider:'.length);
      if (!this.voteChecker(pending.voteId, { keyKind: 'provider', keyId: alias })) continue;
      try {
        this.deleteProvider(alias, { voteId: pending.voteId, deletedBy: pending.deletedBy });
        applied += 1;
      } catch {
        // повторим позже
      }
    }
    return applied;
  }

  /** Разрешить конфликт вручную: оставить локальную версию или применить удалённую. */
  resolveConflict({ id, choice, actorId = null } = {}) {
    if (choice !== 'local' && choice !== 'remote') throw new SyncError('Выбор: local или remote', 'SYNC_BAD_CHOICE');
    const team = this._requireTeam();
    const doc = this._ensureDoc();
    const conflict = doc.conflicts[id];
    if (!conflict) throw new SyncError('Конфликт не найден', 'SYNC_NOT_FOUND');
    if (choice === 'local') {
      delete doc.conflicts[id];
      doc.revision += 1;
      this._saveDoc();
      return { resolved: id, choice };
    }
    if (!this._password) throw new SyncError('Нужен разблокированный vault для разрешения конфликта', 'SYNC_NEEDS_PASSWORD');
    const remote = conflict.remote ? validProviderRecord(conflict.remote) : null;
    if (!remote) throw new SyncError('Удалённая версия конфликта недоступна', 'SYNC_INVALID');
    const key = this._key();
    if (doc.verifier && !checkVerifier(doc.verifier, key, team.id)) {
      throw new SyncError('Пароль vault не подходит к синхронизированному хранилищу', 'SYNC_WRONG_PASSWORD');
    }
    let data;
    try {
      data = decryptRecordBlob(remote.blob, key, team.id, remote.id);
    } catch {
      throw new SyncError('Не удалось расшифровать удалённую версию', 'SYNC_DECRYPT_FAILED');
    }
    const state = this._readLocal();
    state.keys[remote.keyId] = data.apiKey;
    if (state.config.providers && state.config.providers[remote.keyId] && remote.meta.baseUrl) {
      state.config.providers[remote.keyId].baseUrl = remote.meta.baseUrl;
      if (remote.meta.models) state.config.providers[remote.keyId].models = remote.meta.models;
    } else if (state.config.providers && remote.meta.baseUrl) {
      state.config.providers[remote.keyId] = {
        alias: remote.keyId,
        baseUrl: remote.meta.baseUrl,
        models: remote.meta.models || null,
        createdAt: remote.meta.createdAt || iso(this.now()),
      };
    }
    state.vaultData.keys = state.keys;
    this._writeLocal(state);
    doc.records[remote.id] = remote;
    delete doc.conflicts[id];
    doc.revision += 1;
    this._saveDoc();
    return { resolved: id, choice };
  }

  /** Публичный статус без секретов и шифротекста. */
  publicStatus() {
    let team = null;
    try {
      team = this.teamStore.getTeam();
    } catch {
      team = null;
    }
    if (!team) {
      return {
        schemaVersion: SYNC_SCHEMA_VERSION,
        available: false,
        hasPassword: Boolean(this._password),
        records: [],
        tombstones: [],
        conflicts: [],
        pendingDeletions: [],
        revision: 0,
        lastSyncAt: null,
        lastSyncSummary: null,
      };
    }
    let doc = null;
    try {
      doc = this._ensureDoc();
    } catch {
      doc = null;
    }
    if (!doc) {
      return {
        schemaVersion: SYNC_SCHEMA_VERSION,
        available: false,
        hasPassword: Boolean(this._password),
        records: [],
        tombstones: [],
        conflicts: [],
        pendingDeletions: [],
        revision: 0,
        lastSyncAt: null,
        lastSyncSummary: null,
      };
    }
    return {
      schemaVersion: SYNC_SCHEMA_VERSION,
      available: true,
      hasPassword: Boolean(this._password),
      revision: doc.revision,
      updatedAt: doc.updatedAt || null,
      verifierReady: Boolean(doc.verifier),
      records: Object.values(doc.records).map((record) => ({
        id: record.id,
        alias: record.keyId,
        version: record.version,
        updatedAt: record.updatedAt,
        updatedBy: record.updatedBy || null,
        hasBlob: true,
        baseUrl: record.meta.baseUrl || null,
      })),
      tombstones: Object.entries(doc.tombstones).map(([id, tomb]) => ({
        id,
        alias: id.slice('provider:'.length),
        voteId: tomb.voteId,
        deletedAt: tomb.deletedAt || null,
      })),
      conflicts: Object.values(doc.conflicts).map((conflict) => ({
        id: conflict.id,
        alias: conflict.keyId,
        reason: conflict.reason,
        detectedAt: conflict.detectedAt,
        localVersion: conflict.localVersion,
        remoteVersion: conflict.remoteVersion,
        localUpdatedBy: conflict.localUpdatedBy,
        remoteUpdatedBy: conflict.remoteUpdatedBy,
      })),
      pendingDeletions: Object.keys(doc.pendingDeletions).map((id) => id.slice('provider:'.length)),
      lastSyncAt: doc.lastSyncAt || null,
      lastSyncSummary: doc.lastSyncSummary || null,
    };
  }
}
