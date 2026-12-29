import fs from 'node:fs';
import path from 'node:path';

/**
 * Хеши командных BYOK-ключей, созданных в веб-версии (v0.23.x).
 *
 * VPS присылает устройству только scrypt-хеши; сырой ключ на устройство не
 * попадает. Локальный шлюз принимает такой ключ, потому что `cli.mjs` добавляет
 * эти записи в `getExtraAuthRecords` вместе с team-keys.json/personal-keys.json.
 */
export const CLOUD_TEAM_KEYS_FILE = 'cloud-team-keys.json';
const MAX_RECORDS = 500;
const HEX_HASH_RE = /^[0-9a-f]{32,256}$/i;
const HEX_SALT_RE = /^[0-9a-f]{16,128}$/i;
const TEAM_ID_RE = /^team_[0-9a-f]{8,32}$/;

function normalizeHash(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { keyHash, keySalt, keyKdf } = raw;
  if (typeof keyHash !== 'string' || !HEX_HASH_RE.test(keyHash)) return null;
  if (typeof keySalt !== 'string' || !HEX_SALT_RE.test(keySalt)) return null;
  if (!keyKdf || typeof keyKdf !== 'object' || Array.isArray(keyKdf) || keyKdf.name !== 'scrypt') return null;
  const { N, r, p, keyLen } = keyKdf;
  if (!Number.isInteger(N) || N < 1024 || N > 262144 || (N & (N - 1)) !== 0) return null;
  if (!Number.isInteger(r) || r < 1 || r > 16) return null;
  if (!Number.isInteger(p) || p < 1 || p > 8) return null;
  if (!Number.isInteger(keyLen) || keyLen < 32 || keyLen > 128) return null;
  return {
    keyHash: keyHash.toLowerCase(),
    keySalt: keySalt.toLowerCase(),
    keyKdf: { name: 'scrypt', N, r, p, keyLen },
  };
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keyId = typeof raw.keyId === 'string' ? raw.keyId.trim().slice(0, 128) : '';
  if (!keyId) return null;
  const teamId = typeof raw.teamId === 'string' ? raw.teamId.trim() : '';
  if (!TEAM_ID_RE.test(teamId)) return null;
  const hash = normalizeHash(raw.hash || raw);
  if (!hash) return null;
  return {
    keyId,
    type: 'team',
    teamId,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 96) : 'Командный ключ',
    ...hash,
  };
}

/** Прочитать активные веб-командные ключи с диска. Битый/отсутствующий файл = []. */
export function readCloudTeamKeyAuthRecords(home) {
  if (!home || typeof home !== 'string') return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, CLOUD_TEAM_KEYS_FILE), 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.keys) ? parsed.keys : []);
    const out = [];
    const seen = new Set();
    for (const raw of list) {
      if (out.length >= MAX_RECORDS) break;
      const record = normalizeRecord(raw);
      if (!record) continue;
      const id = `${record.teamId}:${record.keyId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(record);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Атомарно записать список веб-командных ключей (только хеши/метаданные).
 * Возвращает { ok, count }. Ошибки не выходят наружу: синхронизация ключей
 * не должна ронять агента облачного шлюза.
 */
export function writeCloudTeamKeyAuthRecords(home, records, { now = () => Date.now() } = {}) {
  if (!home || typeof home !== 'string') return { ok: false, count: 0 };
  try {
    const list = [];
    const seen = new Set();
    for (const raw of Array.isArray(records) ? records : []) {
      if (list.length >= MAX_RECORDS) break;
      const record = normalizeRecord(raw);
      if (!record) continue;
      const id = `${record.teamId}:${record.keyId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      list.push(record);
    }
    const file = path.join(home, CLOUD_TEAM_KEYS_FILE);
    const tmp = `${file}.${process.pid}.${Math.floor(now())}.tmp`;
    const payload = JSON.stringify({ version: 1, updatedAt: new Date(now()).toISOString(), keys: list }, null, 2) + '\n';
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // ignore
    }
    return { ok: true, count: list.length };
  } catch {
    return { ok: false, count: 0 };
  }
}
