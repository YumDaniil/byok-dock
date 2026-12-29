#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Подготовка Windows-сборки: копирует серверные файлы проекта (bin, src,
 * public, package.json) в windows/runtime/app. Встроенный Node для Windows
 * (node.exe) скачивает workflow GitHub Actions в windows/runtime/node.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const windowsDir = path.resolve(here, '..');
const root = path.resolve(windowsDir, '..');
const runtimeApp = path.join(windowsDir, 'runtime', 'app');

fs.rmSync(runtimeApp, { recursive: true, force: true });
fs.mkdirSync(runtimeApp, { recursive: true });

for (const name of ['bin', 'src', 'public']) {
  const src = path.join(root, name);
  if (!fs.existsSync(src)) throw new Error(`Не найдена папка проекта: ${src}`);
  fs.cpSync(src, path.join(runtimeApp, name), { recursive: true });
}
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
// В бандле нужен только серверный package.json: без dev-скриптов и тестов.
const slim = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  type: pkg.type,
  license: pkg.license,
  private: true,
  engines: pkg.engines,
  bin: pkg.bin,
};
fs.writeFileSync(path.join(runtimeApp, 'package.json'), `${JSON.stringify(slim, null, 2)}\n`);

const required = [
  'bin/byokdock.mjs',
  'src/server.mjs',
  'src/config.mjs',
  'src/personal-keys.mjs',
  'public/index.html',
  'public/ui.css',
  'public/ui.js',
];
for (const rel of required) {
  if (!fs.existsSync(path.join(runtimeApp, rel))) {
    throw new Error(`В runtime/app не найден обязательный файл: ${rel}`);
  }
}
const version = pkg.version;
if (version !== '0.23.1') {
  throw new Error(`package.json версии ${version}, а Windows-сборка ожидает 0.23.1`);
}
console.log(`runtime/app готов: версия ${version}, файлов: ${fs.readdirSync(path.join(runtimeApp, 'src')).length} в src`);
