import fs from 'node:fs';
import path from 'node:path';

export const ICON_FILE = 'icon.png';

/**
 * Где искать icon.png для окна/трея/уведомлений:
 * 1) resources/icon.png — так electron-builder кладёт extraResources в упакованной сборке;
 * 2) assets/icon.png внутри app (asar/папка приложения) — dev и запасной путь;
 * 3) windows/assets/icon.png рядом с исходниками — ручной запуск Electron.
 */
export function iconCandidates({ resourcesPath = '', appPath = '', windowsDir = '' } = {}) {
  const candidates = [];
  if (resourcesPath) candidates.push(path.join(resourcesPath, ICON_FILE));
  if (appPath) candidates.push(path.join(appPath, 'assets', ICON_FILE));
  if (windowsDir) candidates.push(path.join(windowsDir, 'assets', ICON_FILE));
  return candidates;
}

export function findIconPath(options = {}, existsSync = fs.existsSync) {
  for (const candidate of iconCandidates(options)) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // пробуем следующий путь
    }
  }
  return null;
}
