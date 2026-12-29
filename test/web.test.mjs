import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('web-версия v0.23.0: стартовые скрипты, README и сборка', () => {
  for (const rel of ['web/README.md', 'web/start.sh', 'web/start.command', 'web/start.bat', 'scripts/build-web.mjs']) {
    assert.ok(fs.existsSync(path.join(root, rel)), `нет ${rel}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['build:web'], 'node scripts/build-web.mjs');
  const sh = fs.readFileSync(path.join(root, 'web/start.sh'), 'utf8');
  const cmd = fs.readFileSync(path.join(root, 'web/start.command'), 'utf8');
  const bat = fs.readFileSync(path.join(root, 'web/start.bat'), 'utf8');
  for (const text of [sh, cmd]) {
    assert.ok(text.includes('node bin/byokdock.mjs serve'));
    assert.ok(text.includes('BYOKDOCK_PORT'));
  }
  assert.ok(bat.includes('node bin\\byokdock.mjs serve'));
  const build = fs.readFileSync(path.join(root, 'scripts/build-web.mjs'), 'utf8');
  assert.ok(build.includes("'bin', 'src', 'public'"));
  assert.ok(build.includes('start.command'));
  assert.ok(build.includes('-web.zip'));
  const readme = fs.readFileSync(path.join(root, 'web/README.md'), 'utf8');
  assert.ok(readme.includes('work.byokdock.ru'));
  assert.ok(readme.includes('/work-api'));
  assert.ok(readme.includes('командные BYOK-ключи') || readme.includes('Командные BYOK-ключи') || readme.includes('Командные'));
});

test('Electron-оболочка v0.23.0: цель Linux и запуск без трея', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'windows/package.json'), 'utf8'));
  assert.equal(pkg.scripts['dist:linux'], 'electron-builder --linux dir --x64');
  assert.equal(pkg.build.linux.executableName, 'byok-dock');
  assert.equal(pkg.build.linux.category, 'Utility');
  const main = fs.readFileSync(path.join(root, 'windows/src/main.mjs'), 'utf8');
  assert.ok(main.includes('trayAvailable'));
  assert.ok(main.includes("process.platform !== 'linux' || trayAvailable"));
  assert.ok(main.includes("process.platform !== 'darwin' && !trayAvailable"));
});
