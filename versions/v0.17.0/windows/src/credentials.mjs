/**
 * Хранение пароля vault в безопасном хранилище ОС.
 * В Windows используется Electron safeStorage (DPAPI), файл — в каталоге
 * данных приложения. Открытый пароль на диск не пишется.
 */
import fs from 'node:fs';
import path from 'node:path';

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
