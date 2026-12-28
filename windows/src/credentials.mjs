/**
 * Хранение пароля vault в безопасном хранилище ОС.
 * В Windows используется Electron safeStorage (DPAPI), файл — в каталоге
 * данных приложения. Открытый пароль на диск не пишется.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MASTER_KEY_BYTES = 32;
const MASTER_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

function generateMasterKey() {
  return crypto.randomBytes(MASTER_KEY_BYTES).toString('base64url');
}

export class SafeStorageCredentials {
  constructor({ safeStorage, filePath }) {
    this.safeStorage = safeStorage;
    this.filePath = filePath;
  }

  available() {
    try {
      return Boolean(this.safeStorage && this.safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  has() {
    return this.available() && fs.existsSync(this.filePath);
  }

  read() {
    if (!this.has()) return null;
    try {
      const buf = fs.readFileSync(this.filePath);
      if (!buf.length) return null;
      const value = this.safeStorage.decryptString(buf);
      return typeof value === 'string' && value.length ? value : null;
    } catch {
      return null;
    }
  }

  save(password) {
    if (!this.available() || typeof password !== 'string' || !password) return false;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const buf = this.safeStorage.encryptString(password);
      fs.writeFileSync(this.filePath, buf, { mode: 0o600 });
      return fs.existsSync(this.filePath);
    } catch {
      return false;
    }
  }

  clear() {
    try {
      if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Мастер-ключ vault v2 в Electron main: 32 случайных байта (base64url)
 * генерируются здесь и хранятся только зашифрованными через safeStorage
 * (Windows DPAPI), открытый ключ на диск не пишется.
 */
export class SafeStorageMasterKeyStore {
  constructor({ safeStorage, filePath }) {
    this.safeStorage = safeStorage;
    this.filePath = filePath;
  }

  available() {
    try {
      return Boolean(this.safeStorage && this.safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  has() {
    return this.available() && fs.existsSync(this.filePath);
  }

  read() {
    if (!this.available() || !fs.existsSync(this.filePath)) return null;
    try {
      const buf = fs.readFileSync(this.filePath);
      if (!buf.length) return null;
      const value = this.safeStorage.decryptString(buf);
      if (typeof value !== 'string') return null;
      const trimmed = value.trim();
      if (!trimmed) return null;
      if (!MASTER_KEY_RE.test(trimmed)) {
        throw new Error('Мастер-ключ хранилища повреждён');
      }
      return trimmed;
    } catch {
      return null;
    }
  }

  save(key) {
    if (!this.available() || typeof key !== 'string' || !MASTER_KEY_RE.test(key)) return false;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const buf = this.safeStorage.encryptString(key);
      fs.writeFileSync(this.filePath, buf, { mode: 0o600 });
      return fs.existsSync(this.filePath);
    } catch {
      return false;
    }
  }

  /** Вернуть ключ из safeStorage или сгенерировать 32 байта и сохранить. */
  ensureKey() {
    if (!this.available()) {
      throw new Error('Защищённое хранилище Windows (safeStorage/DPAPI) недоступно');
    }
    const existingFile = fs.existsSync(this.filePath);
    if (existingFile) {
      let raw;
      try {
        raw = fs.readFileSync(this.filePath);
      } catch {
        throw new Error('Не удалось прочитать мастер-ключ хранилища');
      }
      if (raw.length > 0) {
        const value = this.read();
        if (!value) throw new Error('Не удалось расшифровать мастер-ключ хранилища');
        return value;
      }
    }
    const key = generateMasterKey();
    if (!this.save(key)) throw new Error('Не удалось сохранить мастер-ключ хранилища');
    return key;
  }

  clear() {
    try {
      if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
      return true;
    } catch {
      return false;
    }
  }
}

/** Мастер-ключ только в памяти — для самотестов и smoke-режима. */
export class MemoryMasterKeyStore {
  constructor(initial = null) {
    this.value = initial;
  }

  available() { return true; }
  has() { return Boolean(this.value); }
  read() { return this.value; }
  save(key) {
    if (typeof key !== 'string' || !MASTER_KEY_RE.test(key)) return false;
    this.value = key;
    return true;
  }
  ensureKey() {
    if (this.value) return this.value;
    const key = generateMasterKey();
    this.value = key;
    return key;
  }
  clear() { this.value = null; return true; }
}

/** Хранилище только в памяти — для самотестов и smoke-режима. */
export class MemoryCredentials {
  constructor(initial = null) {
    this.value = initial;
  }

  available() { return true; }
  has() { return Boolean(this.value); }
  read() { return this.value; }
  save(password) { this.value = password; return true; }
  clear() { this.value = null; return true; }
}
