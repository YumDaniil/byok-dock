#!/usr/bin/env node
/**
 * BYOK Dock — быстрая живая проверка на реальном провайдере.
 *
 * Запуск из папки проекта:
 *   node live-check.mjs
 *
 * Скрипт спрашивает парольную фразу и (если нужно) ключ провайдера скрыто,
 * поднимает шлюз только на 127.0.0.1 на случайном порту и проверяет:
 *   /health, 401 без ключа, /v1/models, обычный ответ, SSE-стрим.
 * Секреты не печатаются и не пишутся в файлы.
 *
 * Для автоматических проверок на временном BYOKDOCK_HOME поддерживаются
 * BYOKDOCK_TEST_PASSWORD, BYOKDOCK_TEST_PROVIDER_KEY, BYOKDOCK_TEST_PROVIDER_BASE_URL,
 * BYOKDOCK_TEST_PROVIDER_ALIAS, BYOKDOCK_TEST_PROVIDER_MODELS, BYOKDOCK_TEST_HUB_KEY
 * (только внутри временного каталога, см. src/config.mjs).
 */
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { VERSION, getHome, configPath, vaultPath, ensureHome, loadConfig, saveConfig, isTestHome } from './src/config.mjs';
import { generateHubKey, createHubKeyRecord, verifyHubKey } from './src/auth.mjs';
import { emptyVaultData, writeVaultFile, readVaultFile, vaultKeys } from './src/vault.mjs';
import { validateAlias, normalizeBaseUrl, parseModels } from './src/providers.mjs';
import { createDockServer } from './src/server.mjs';
import { readHidden } from './src/cli.mjs';

const HOME = getHome();
const TEST = isTestHome(HOME, process.env);
const ENV = process.env;

function line(text = '') {
  process.stdout.write(`${text}\n`);
}

function fail(message) {
  throw new Error(message);
}

function errorMessage(raw) {
  try {
    const data = JSON.parse(raw);
    const msg = data && data.error && data.error.message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 300);
  } catch {
    // ignore
  }
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 300) || 'без текста';
}

async function ask(question, fallback = '') {
  if (TEST) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim();
    return answer || fallback;
  } finally {
    rl.close();
  }
}

async function getPassword(confirm = false) {
  if (TEST && ENV.BYOKDOCK_TEST_PASSWORD) return ENV.BYOKDOCK_TEST_PASSWORD;
  const first = await readHidden('Парольная фраза: ');
  if (!first) fail('Парольная фраза не может быть пустой');
  if (confirm) {
    const second = await readHidden('Повторите парольную фразу: ');
    if (first !== second) fail('Парольные фразы не совпадают');
  }
  return first;
}

function createFresh(password) {
  if (fs.existsSync(configPath(HOME)) || fs.existsSync(vaultPath(HOME))) {
    fail(`В ${HOME} уже есть файлы BYOK Dock; ничего не перезаписываю.`);
  }
  ensureHome(HOME);
  const hubKey = generateHubKey();
  const record = createHubKeyRecord(hubKey);
  const config = {
    version: VERSION,
    createdAt: new Date().toISOString(),
    ...record,
    providers: {},
  };
  const vaultData = emptyVaultData();
  writeVaultFile(vaultPath(HOME), vaultData, password);
  try {
    saveConfig(HOME, config);
  } catch (err) {
    try { fs.unlinkSync(vaultPath(HOME)); } catch { /* ignore */ }
    throw new Error(`Не удалось сохранить config.json: ${err && err.code ? err.code : 'ошибка'}`);
  }
  return { config, vaultData, hubKey, fresh: true };
}

function saveProvider(config, vaultData, password, { alias, baseUrl, models, apiKey }) {
  const keys = vaultKeys(vaultData);
  keys[alias] = apiKey;
  writeVaultFile(vaultPath(HOME), { version: vaultData.version, keys }, password);
  config.providers[alias] = { alias, baseUrl, models, createdAt: new Date().toISOString() };
  saveConfig(HOME, config);
}

async function resolveProvider(config, vaultData, password) {
  let aliases = Object.keys(config.providers || {});
  if (aliases.length === 0) {
    let alias;
    let baseUrl;
    let models;
    let apiKey;
    if (TEST && ENV.BYOKDOCK_TEST_PROVIDER_KEY && ENV.BYOKDOCK_TEST_PROVIDER_BASE_URL) {
      alias = validateAlias(ENV.BYOKDOCK_TEST_PROVIDER_ALIAS || 'mock');
      baseUrl = normalizeBaseUrl(ENV.BYOKDOCK_TEST_PROVIDER_BASE_URL);
      models = parseModels(ENV.BYOKDOCK_TEST_PROVIDER_MODELS || 'mock-model');
      apiKey = ENV.BYOKDOCK_TEST_PROVIDER_KEY;
    } else {
      line('Провайдер ещё не добавлен.');
      const aliasDefault = 'deepseek';
      alias = validateAlias(await ask(`Имя провайдера (alias) [${aliasDefault}]: `, aliasDefault));
      const baseDefault = 'https://api.deepseek.com/v1';
      baseUrl = normalizeBaseUrl(await ask(`Base URL [${baseDefault}]: `, baseDefault));
      const modelsDefault = alias === 'deepseek' ? 'deepseek-chat,deepseek-reasoner' : '';
      models = parseModels(await ask('Модели через запятую (Enter — запросить у провайдера): ', modelsDefault));
      apiKey = (await readHidden('API-ключ провайдера (скрыто): ')).trim();
    }
    if (!apiKey) fail('API-ключ провайдера не может быть пустым');
    saveProvider(config, vaultData, password, { alias, baseUrl, models, apiKey });
    line(`  ✓ провайдер «${alias}» добавлен`);
    aliases = [alias];
  }
  let alias;
  if (aliases.length === 1 || TEST) {
    alias = aliases[0];
  } else {
    line(`Провайдеры: ${aliases.join(', ')}`);
    const chosen = await ask(`Какого провайдера проверить? [${aliases[0]}]: `, aliases[0]);
    alias = aliases.includes(chosen) ? chosen : aliases[0];
  }
  const provider = config.providers[alias];
  if (!provider) fail(`Провайдер «${alias}» не найден`);
  const keys = vaultKeys(vaultData);
  if (typeof keys[alias] !== 'string' || !keys[alias]) fail(`Для провайдера «${alias}» нет ключа в хранилище`);
  return { alias, provider, keys, vaultData };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address !== 'object') fail('Не удалось определить порт шлюза');
  return address.port;
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return '';
    })
    .join('');
}

function extractAssistantText(json) {
  const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
  const message = choice && choice.message && typeof choice.message === 'object' ? choice.message : null;
  if (!message) return { text: '', field: '', finish: choice && choice.finish_reason };
  const content = textFromContent(message.content).trim();
  if (content) return { text: content, field: 'content', finish: choice.finish_reason };
  for (const field of ['reasoning_content', 'reasoning']) {
    const raw = message[field];
    const text = (typeof raw === 'string' ? raw : textFromContent(raw)).trim();
    if (text) return { text, field, finish: choice.finish_reason };
  }
  return { text: '', field: '', finish: choice.finish_reason };
}

async function main() {
  line(`BYOK Dock ${VERSION} — живая проверка`);
  line(`Каталог данных: ${HOME}`);

  const hadConfig = fs.existsSync(configPath(HOME));
  const hadVault = fs.existsSync(vaultPath(HOME));
  if (hadConfig !== hadVault) fail('config.json и vault.enc должны существовать вместе. Ничего не перезаписываю.');
  const fresh = !hadConfig;

  let password;
  let config;
  let vaultData;
  let hubKey;

  if (fresh) {
    password = await getPassword(true);
    const created = createFresh(password);
    config = created.config;
    vaultData = created.vaultData;
    hubKey = created.hubKey;
    line('  ✓ хранилище создано');
    line('Ключ хаба (показывается один раз — сохраните его):');
    line(`  ${hubKey}`);
  } else {
    config = loadConfig(HOME);
    password = await getPassword(false);
    vaultData = readVaultFile(vaultPath(HOME), password); // проверяет пароль и целостность
    line('  ✓ хранилище открыто');
    if (TEST && ENV.BYOKDOCK_TEST_HUB_KEY) {
      hubKey = ENV.BYOKDOCK_TEST_HUB_KEY;
    } else {
      hubKey = (await readHidden('Ключ хаба (byokdock_...): ')).trim();
    }
    if (!hubKey) fail('Ключ хаба не введён');
    if (!verifyHubKey(hubKey, config)) fail('Ключ хаба не подошёл. Если потеряли — byokdock key reset (нужна парольная фраза).');
  }

  const { alias, provider, keys } = await resolveProvider(config, vaultData, password);

  let server;
  try {
    server = createDockServer({
      config,
      keys,
      log: () => {},
      getAuthRecord: () => config,
    });
    const port = await listen(server);
    const base = `http://127.0.0.1:${port}`;

    const api = (path, options = {}) => {
      const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}) };
      if (options.auth !== false) headers.Authorization = `Bearer ${hubKey}`;
      return fetch(`${base}${path}`, { ...options, headers: { ...headers, ...(options.headers || {}) } });
    };

    const health = await fetch(`${base}/health`);
    const healthJson = await health.json().catch(() => null);
    if (!health.ok || !healthJson || healthJson.ok !== true) fail(`/health вернул HTTP ${health.status}`);
    line(`  ✓ /health → ${JSON.stringify(healthJson)}`);

    const noAuth = await fetch(`${base}/v1/models`);
    if (noAuth.status !== 401) fail(`Без ключа ожидался 401, получен ${noAuth.status}`);
    line('  ✓ без ключа → 401');

    const modelsRes = await api('/v1/models');
    const modelsRaw = await modelsRes.text();
    if (!modelsRes.ok) fail(`/v1/models: HTTP ${modelsRes.status} — ${errorMessage(modelsRaw)}`);
    let modelsJson;
    try { modelsJson = JSON.parse(modelsRaw); } catch { fail('/v1/models вернул не JSON'); }
    const ids = (Array.isArray(modelsJson && modelsJson.data) ? modelsJson.data : [])
      .map((item) => item && item.id).filter((id) => typeof id === 'string' && id);
    if (!ids.length) fail('Список моделей пуст. Проверьте --models или доступ провайдера к GET /models.');
    line(`  ✓ /v1/models → ${ids.length} модел${ids.length === 1 ? 'ь' : 'и'}`);

    let defaultModel = provider.models && provider.models[0]
      ? `${alias}/${provider.models[0]}`
      : ids[0];
    let model = TEST && ENV.BYOKDOCK_TEST_MODEL
      ? ENV.BYOKDOCK_TEST_MODEL
      : await ask(`Модель для проверки [${defaultModel}]: `, defaultModel);
    if (!String(model).includes('/')) model = `${alias}/${model}`;
    if (!ids.includes(model)) line(`  ! модели «${model}» нет в /v1/models, пробую всё равно`);

    const chatBody = {
      model,
      messages: [{ role: 'user', content: 'Ответь одним словом: работает' }],
      max_tokens: 512,
    };
    const chatRes = await api('/v1/chat/completions', { method: 'POST', body: JSON.stringify(chatBody) });
    const chatRaw = await chatRes.text();
    if (!chatRes.ok) fail(`Обычный запрос: HTTP ${chatRes.status} — ${errorMessage(chatRaw)}`);
    let chatJson;
    try { chatJson = JSON.parse(chatRaw); } catch { fail('Обычный ответ не является JSON'); }
    const answerInfo = extractAssistantText(chatJson);
    if (!answerInfo.text) {
      const finish = answerInfo.finish ? ` (finish_reason: ${answerInfo.finish})` : '';
      fail(`Обычный ответ пустой${finish}: модель не вернула ни content, ни reasoning_content`);
    }
    const answerNote = answerInfo.field !== 'content' ? ` (${answerInfo.field})` : '';
    line(`  ✓ обычный ответ${answerNote}: ${answerInfo.text.replace(/\s+/g, ' ').trim().slice(0, 140)}`);

    const streamRes = await api('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ ...chatBody, stream: true }),
    });
    if (!streamRes.ok) {
      const raw = await streamRes.text();
      fail(`Потоковый запрос: HTTP ${streamRes.status} — ${errorMessage(raw)}`);
    }
    if (!streamRes.body) fail('Потоковый ответ без тела');
    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    let streamText = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      streamText += decoder.decode(value, { stream: true });
    }
    streamText += decoder.decode();
    const events = streamText.split(/\r?\n/).filter((l) => l.startsWith('data:')).length;
    if (!events) fail('SSE-ответ не содержит событий data:');
    line(`  ✓ SSE-стрим → ${events} событий`);

    const wrong = await fetch(`${base}/v1/models`, { headers: { Authorization: 'Bearer byokdock_wrong_key' } });
    if (wrong.status !== 401) fail(`Неверный ключ: ожидался 401, получен ${wrong.status}`);
    line('  ✓ неверный ключ → 401');

    line('');
    line(`Готово. Провайдер «${alias}», модель «${model}» отвечает через BYOK Dock.`);
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }
}

main().catch((err) => {
  process.stderr.write(`\nОшибка проверки: ${err && err.message ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
