/**
 * Настройки Windows-оболочки: только несекретные значения.
 * Пароль vault хранится отдельно, зашифрованным через безопасное хранилище ОС.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const APP_VERSION = '0.20.1';
export const APP_BUILD = '22';
export const DEFAULT_PORT = 8787;

export function defaultRemoteProfile() {
  return {
    mode: 'sshConfigAlias',
    alias: '',
    host: '',
    port: 22,
    user: '',
    identityFile: '',
    remotePort: DEFAULT_PORT,
    command: 'byokdock',
    localPort: 0,
  };
}

export function defaultSettings() {
  return {
    port: DEFAULT_PORT,
    lan: false,
    mode: 'local',
    theme: 'system',
    accent: 'neutral',
    zoom: 1,
    remoteSavePassword: false,
    remoteProfile: defaultRemoteProfile(),
  };
}

export function dataDirectory(env = process.env) {
  if (env.BYOKDOCK_HOME && String(env.BYOKDOCK_HOME).trim()) {
    return path.resolve(String(env.BYOKDOCK_HOME));
  }
  return path.join(os.homedir(), '.config', 'byokdock');
}

export function validPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function normalize(raw) {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const out = { ...base };
  if (validPort(raw.port)) out.port = raw.port;
  if (typeof raw.lan === 'boolean') out.lan = raw.lan;
  if (raw.mode === 'local' || raw.mode === 'remote') out.mode = raw.mode;
  if (['light', 'dark', 'system'].includes(raw.theme)) out.theme = raw.theme;
  if (['neutral', 'amber', 'blue', 'mint', 'violet'].includes(raw.accent)) out.accent = raw.accent;
  if (typeof raw.zoom === 'number' && Number.isFinite(raw.zoom)) {
    out.zoom = Math.round(Math.min(1.6, Math.max(0.8, raw.zoom)) * 10) / 10;
  }
  if (typeof raw.remoteSavePassword === 'boolean') out.remoteSavePassword = raw.remoteSavePassword;
  if (raw.remoteProfile && typeof raw.remoteProfile === 'object' && !Array.isArray(raw.remoteProfile)) {
    const p = raw.remoteProfile;
    const prof = defaultRemoteProfile();
    if (p.mode === 'sshConfigAlias' || p.mode === 'manual') prof.mode = p.mode;
    for (const key of ['alias', 'host', 'user', 'identityFile', 'command']) {
      if (typeof p[key] === 'string') prof[key] = p[key].slice(0, 500);
    }
    for (const key of ['port', 'remotePort', 'localPort']) {
      if (Number.isInteger(p[key]) && p[key] >= 0 && p[key] <= 65535) prof[key] = p[key];
    }
    out.remoteProfile = prof;
  }
  if (out.mode !== 'local') out.mode = 'local';
  return out;
}

export class SettingsStore {
  constructor(filePath, initial = null) {
    this.filePath = filePath;
    this.data = fs.existsSync(filePath) ? normalize(this._read()) : normalize(initial || {});
    if (!fs.existsSync(filePath)) this.save();
  }

  _read() {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      return {};
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
  }

  get() {
    return JSON.parse(JSON.stringify(this.data));
  }

  patch(patch) {
    const next = normalize({ ...this.data, ...patch, remoteProfile: patch.remoteProfile || this.data.remoteProfile });
    this.data = next;
    this.save();
    return this.get();
  }
}

export function profileTarget(profile) {
  const p = profile || defaultRemoteProfile();
  if (p.mode === 'sshConfigAlias') {
    const alias = String(p.alias || '').trim();
    return alias || 'alias не задан';
  }
  const host = String(p.host || '').trim();
  const user = String(p.user || '').trim();
  if (!host) return 'host не задан';
  const portPart = p.port && p.port !== 22 ? `:${p.port}` : '';
  return user ? `${user}@${host}${portPart}` : `${host}${portPart}`;
}
