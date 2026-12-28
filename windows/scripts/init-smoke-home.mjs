#!/usr/bin/env node
/**
 * Создаёт временный каталог BYOKDOCK_HOME с пустым хранилищем и ключом хаба
 * для smoke-теста собранного Windows-приложения (только CI/самотест).
 * Использование: node windows/scripts/init-smoke-home.mjs <home> <password>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const windowsDir = path.resolve(here, '..');
const appDir = path.join(windowsDir, 'runtime', 'app');
const home = process.argv[2];
const password = process.argv[3];
if (!home || !password) {
  console.error('Использование: init-smoke-home.mjs <home> <password>');
  process.exit(2);
}
if (password.length < 8) {
  console.error('Пароль smoke-хранилища должен быть не короче 8 символов');
  process.exit(2);
}
const configMod = await import(pathToFileURL(path.join(appDir, 'src', 'config.mjs')).href);
const vaultMod = await import(pathToFileURL(path.join(appDir, 'src', 'vault.mjs')).href);
const authMod = await import(pathToFileURL(path.join(appDir, 'src', 'auth.mjs')).href);

fs.mkdirSync(home, { recursive: true });
const hubKey = authMod.generateHubKey();
configMod.saveConfig(home, {
  version: '0.21.0',
  createdAt: new Date().toISOString(),
  ...authMod.createHubKeyRecord(hubKey),
  modelDisplayMode: 'plain',
  providers: {},
});
vaultMod.writeVaultFile(configMod.vaultPath(home), vaultMod.emptyVaultData(), password);
console.log(`smoke home готов: ${home}`);
