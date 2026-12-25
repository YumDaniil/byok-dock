#!/usr/bin/env node
import { main } from '../src/cli.mjs';

try {
  const code = await main(process.argv.slice(2));
  if (typeof code === 'number' && code !== 0) process.exitCode = code;
} catch (err) {
  const message = err && err.message ? err.message : 'неизвестная ошибка';
  process.stderr.write(`Ошибка: ${message}\n`);
  process.exitCode = 1;
}
