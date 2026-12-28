import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/check-brand-icons.mjs');

test('единый логотип: check-brand-icons.mjs завершается успешно', () => {
  assert.ok(fs.existsSync(script), 'нет scripts/check-brand-icons.mjs');
  const res = spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(
    res.status,
    0,
    `код ${res.status}\nstdout:\n${res.stdout ?? ''}\nstderr:\n${res.stderr ?? ''}`
  );
  assert.match(res.stdout ?? '', /Итог:/);
  assert.doesNotMatch(res.stdout ?? '', /Ошибки \(/);
});
