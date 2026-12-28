#!/usr/bin/env node
/**
 * Сборка веб-версии BYOK Dock: складывает bin/, src/, public/ и стартовые
 * скрипты в dist/web/BYOK Dock Web и упаковывает в
 * dist/BYOK Dock-<версия>-web.zip. Никаких зависимостей, кроме Node и zip.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const distDir = path.join(root, 'dist');
const stageRoot = path.join(distDir, 'web');
const stage = path.join(stageRoot, 'BYOK Dock Web');
const zipName = `BYOK Dock-${version}-web.zip`;
const zipPath = path.join(distDir, zipName);

fs.rmSync(stageRoot, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const name of ['bin', 'src', 'public']) {
  fs.cpSync(path.join(root, name), path.join(stage, name), { recursive: true });
}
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
fs.writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify(slim, null, 2)}\n`);
for (const name of ['README.md', 'start.sh', 'start.command', 'start.bat']) {
  fs.copyFileSync(path.join(root, 'web', name), path.join(stage, name));
}
for (const name of ['start.sh', 'start.command']) {
  fs.chmodSync(path.join(stage, name), 0o755);
}
const required = [
  'bin/byokdock.mjs',
  'src/server.mjs',
  'src/config.mjs',
  'public/index.html',
  'public/ui.css',
  'public/ui.js',
  'start.sh',
  'start.command',
  'start.bat',
  'README.md',
];
for (const rel of required) {
  if (!fs.existsSync(path.join(stage, rel))) throw new Error(`В веб-сборке нет: ${rel}`);
}
fs.rmSync(zipPath, { force: true });
const zip = spawnSync('zip', ['-r', '-y', zipPath, 'BYOK Dock Web'], { cwd: stageRoot, encoding: 'utf8' });
if (zip.status !== 0) {
  throw new Error(`zip завершился с кодом ${zip.status}: ${zip.stderr || zip.stdout}`);
}
console.log(`web-сборка готова: ${zipPath} (${fs.statSync(zipPath).size} байт, версия ${version})`);
