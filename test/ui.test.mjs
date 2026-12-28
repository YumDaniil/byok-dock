import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHubKeyRecord, generateHubKey } from '../src/auth.mjs';
import { requestJson, startGateway } from './helpers.mjs';

const HUB_KEY = generateHubKey();
const SECRET = 'ui-test-provider-secret-12345';
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

let gateway;
let files;

before(async () => {
  files = {
    html: fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8'),
    css: fs.readFileSync(path.join(PUBLIC_DIR, 'ui.css'), 'utf8'),
    js: fs.readFileSync(path.join(PUBLIC_DIR, 'ui.js'), 'utf8'),
  };
  gateway = await startGateway({
    config: { version: '0.2.0', providers: {} },
    keys: {},
    authRecord: createHubKeyRecord(HUB_KEY),
  });
});

after(async () => {
  await gateway?.close();
});

test('ui: /, /ui.css, /ui.js отдаются без авторизации с правильными типами и CSP', async () => {
  const html = await requestJson(`${gateway.url}/`);
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /^text\/html/);
  assert.match(html.text, /<!doctype html>/i);
  assert.match(html.text, /BYOK Dock/);
  assert.ok(html.text.includes('href="ui.css"'));
  assert.ok(html.text.includes('src="ui.js"'));
  assert.ok(html.text.includes('sessionStorage'));
  const csp = html.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /style-src 'self'/);
  assert.match(csp, /connect-src 'self'/);
  assert.ok(!csp.includes('unsafe-inline'));
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(html.headers.get('cache-control'), 'no-cache');

  const css = await requestJson(`${gateway.url}/ui.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  assert.ok(css.text.includes('data-theme="dark"') || css.text.includes('html[data-theme="dark"]'));
  assert.ok(css.text.includes('data-accent="amber"'));
  assert.ok(css.text.includes('prefers-reduced-motion'));
  assert.ok(css.text.includes('@media (max-width: 940px)'));

  const js = await requestJson(`${gateway.url}/ui.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.ok(js.text.includes("SESSION_KEY = 'byokdock_hub_key'"));
  assert.ok(js.text.includes('sessionStorage'));
  assert.ok(js.text.includes('/api/summary'));
  assert.ok(js.text.includes('/api/providers'));
  assert.ok(js.text.includes('/api/models'));
  assert.ok(js.text.includes('/api/hermes/preview'));
  assert.ok(js.text.includes('/api/hermes/sync'));

  // index.html — тот же документ, /favicon.ico не является известным файлом
  const index = await requestJson(`${gateway.url}/index.html`);
  assert.equal(index.status, 200);
  assert.equal(index.text, html.text);

  const head = await fetch(`${gateway.url}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await head.text(), '');

  const post = await requestJson(`${gateway.url}/`, { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
});

test('ui: статика без секретов, внешних ресурсов и inline-обработчиков', () => {
  for (const [name, content] of Object.entries(files)) {
    for (const secret of [HUB_KEY, SECRET]) {
      assert.ok(!content.includes(secret), `${name}: найден секрет`);
    }
    // Внешние URL запрещены; допустим только loopback http://127.0.0.1 для подсказок.
    assert.ok(!/https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(content), `${name}: внешний URL`);
    assert.ok(!/@import\b/i.test(content), `${name}: @import`);
    assert.ok(!/url\(\s*['"]?\s*https?:/i.test(content), `${name}: внешний url()`);
    assert.ok(!/\son[a-z]+\s*=\s*['"]/i.test(content), `${name}: inline-обработчик`);
    assert.ok(!/\sstyle\s*=\s*['"]/i.test(content), `${name}: inline-стиль`);
  }
  assert.ok(!files.html.includes('keyHash'));
  assert.ok(!files.html.includes('keySalt'));
  assert.ok(!files.html.includes('vault.enc'));
  assert.ok(!files.html.includes('API_KEY='));
  assert.ok(!files.js.includes('keyHash'));
  assert.ok(!files.js.includes('vault.enc'));
  // Ключ хаба кладётся только в sessionStorage; localStorage — только тема/акцент.
  assert.ok(!/localStorage[\s\S]{0,80}SESSION_KEY/.test(files.js));
  assert.ok(files.js.includes('sessionSet(SESSION_KEY'));
  // Никаких внешних подключений из UI — только относительные /api и /health или мост.
  assert.ok(!/fetch\(\s*['"]https?:/i.test(files.js));
  assert.ok(files.js.includes("fetch('/api/summary'"));
  assert.ok(files.js.includes("fetch('/health'"));
  assert.ok(files.js.includes('window.webkit.messageHandlers.byokdock'));
  assert.ok(files.js.includes("bridgeCall('status'"));
  assert.ok(files.js.includes("bridgeCall('api.request'"));
});

test('ui: только известные файлы — path traversal и внутренности проекта недоступны', async () => {
  const paths = [
    '/../package.json',
    '/%2e%2e/package.json',
    '/..%2fpackage.json',
    '/public/index.html',
    '/public/../src/server.mjs',
    '/src/server.mjs',
    '/src/runtime.mjs',
    '/package.json',
    '/config.json',
    '/vault.enc',
    '/ui.css/../../package.json',
    '/ui.js/../../src/server.mjs',
    '/favicon.ico',
    '/public/ui.js',
  ];
  for (const item of paths) {
    const res = await requestJson(`${gateway.url}${item}`);
    assert.equal(res.status, 404, item);
    assert.ok(!res.text.includes('"name": "byokdock"'), item);
    assert.ok(!res.text.includes('createDockServer'), item);
    assert.ok(!res.text.includes('byokdock_hub_key'), item);
  }
});

test('ui: /api/* без ключа и с неверным ключом — 401, /health публичный', async () => {
  const getPaths = ['/api/summary', '/api/providers', '/api/models', '/api/settings', '/api/hermes/preview'];
  for (const item of getPaths) {
    const noAuth = await requestJson(`${gateway.url}${item}`);
    assert.equal(noAuth.status, 401, item);
    const wrong = await requestJson(`${gateway.url}${item}`, { token: 'byokdock_wrong_key' });
    assert.equal(wrong.status, 401, item);
    assert.equal(noAuth.json.error.type, 'authentication_error');
  }
  const posts = [
    ['/api/providers', { method: 'POST', body: { alias: 'mock', baseUrl: 'https://example.com/v1', apiKey: SECRET } }],
    ['/api/settings', { method: 'POST', body: { modelDisplayMode: 'prefix' } }],
    ['/api/hermes/sync', { method: 'POST', body: {} }],
  ];
  for (const [item, options] of posts) {
    const res = await requestJson(`${gateway.url}${item}`, options);
    assert.equal(res.status, 401, item);
    assert.ok(!res.text.includes(SECRET));
  }
  const del = await requestJson(`${gateway.url}/api/providers/mock`, { method: 'DELETE' });
  assert.equal(del.status, 401);

  const health = await requestJson(`${gateway.url}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const summary = await requestJson(`${gateway.url}/api/summary`, { token: HUB_KEY });
  assert.equal(summary.status, 200);
  assert.equal(summary.json.version, '0.21.1');
});

test('ui: HTML содержит основные экраны и элементы управления (v0.10.0, 18 интеграций + устройства + аналитика)', () => {
  const html = files.html;
  for (const text of ['Обзор', 'Провайдеры', 'Модели', 'Интеграции', 'Аналитика', 'Настройки', 'Забыть ключ вкладки', 'app-top-safe']) {
    assert.ok(html.includes(text), `в HTML нет: ${text}`);
  }
  for (const id of ['app', 'sidebarKeyState', 'sidebarKeyText', 'logoutBtn', 'providerForm', 'providerAlias', 'providerBaseUrl', 'providerModels', 'providerKey', 'providerDrawer', 'modalBackdrop', 'overviewContent', 'providersContent', 'modelsContent', 'integrationsContent', 'analyticsContent', 'settingsContent']) {
    assert.ok(html.includes(`id="${id}"`), `в HTML нет id: ${id}`);
  }
  assert.ok(html.includes('data-action="nav" data-view="analytics"'), 'в HTML нет nav-кнопки аналитики');
  assert.ok(html.includes('id="view-analytics"'));
  assert.match(html, /type="password"[^>]*id="providerKey"|id="providerKey"[^>]*type="password"/);
  // Полноэкранного логина больше нет: разделы видны сразу.
  assert.ok(!html.includes('loginScreen'));
  assert.ok(!html.includes('loginForm'));
  assert.ok(!/id="app"[^>]*hidden/.test(html));

  for (const text of [
    'Добавьте первый API-ключ',
    'Янтарный',
    'Мятный',
    'Фиолетовый',
    'per-provider',
    'BYOK Dock —',
    '/p/<alias>/v1',
    'Удалить провайдера',
    'Синхронизировать с Hermes',
    'Первый запуск',
    'Введите byok-ключ',
    'Сервер остановлен',
    'Введите пароль хранилища',
    'Включить LAN',
    'byokdock://app/',
    'function renderIntegrations',
    'const INTEGRATIONS = [',
    'integration-filter',
    'integrationSearch',
    'integrationModelSelect',
    'data-action="integration-connect"',
    'data-action="integration-restore"',
    'data-action="integration-copy"',
    "bridgeCall('integrations.list'",
    "bridgeCall('integrations.preview'",
    "bridgeCall('integrations.apply'",
    "bridgeCall('integrations.restore'",
    'Устройства и команда',
    'Это устройство',
    'Разрешить управление',
    'Найти устройства',
    'Спарить',
    'Передать владение',
    'Отозвать',
    'Только локальная сеть',
    'function deviceSectionHtml',
    'function deviceControlCardHtml',
    'function deviceTeamCardHtml',
    'function deviceOverviewCardHtml',
    'function handleDevicePairSubmit',
    'data-action="device-control-toggle"',
    'data-action="device-discover"',
    'data-action="team-role-set"',
    'data-action="team-transfer"',
    'data-action="device-revoke"',
    "bridgeCall('device.status'",
    "bridgeCall('device.name.set'",
    "runDeviceCommand('device.control.set'",
    "bridgeCall('device.discover'",
    "bridgeCall('device.pair'",
    "runDeviceCommand(accept ? 'device.pair.confirm'",
    "bridgeCall('team.create'",
    "bridgeCall('team.rename'",
    "runDeviceCommand('team.role.set'",
    "runDeviceCommand('team.permission.set'",
    "runDeviceCommand('team.owner.transfer'",
    "runDeviceCommand('device.revoke'",
    'Ожидаем подтверждения',
    'LAN-MVP',
    /* v0.9.0: BYOK-ключи, голосование, оверлей, синхронизация */
    'function deviceKeysCardHtml',
    'function deviceVoteSettingsCardHtml',
    'function deviceSyncCardHtml',
    'function renderVoteOverlay',
    'function openVoteScreen',
    "bridgeCall('keys.create'",
    "bridgeCall('keys.personal.set'",
    "bridgeCall('keys.reveal'",
    "bridgeCall('keys.receive'",
    "bridgeCall('vote.cast'",
    "bridgeCall('vote.start'",
    "bridgeCall('vote.settings.set'",
    "bridgeCall('sync.now'",
    "bridgeCall('keys.settings.set'",
    'data-action="vote-cast"',
    'data-action="vote-request"',
    'data-action="sync-now"',
    'Вы не можете удалить ключ сами',
    'Голосование за удаление',
    'Синхронизация vault',
    'BYOK-ключи',
    'Показать ключ',
    'Заменить мой ключ',
    'Задать свой byokdock_-ключ',
    'Требовать личный ключ при вступлении',
    'Участники тоже голосуют',
    'Удаление ключа',
    /* v0.10.0: аналитика токенов и лимиты */
    'function loadAnalytics',
    'function renderAnalytics',
    'function renderAnalyticsLimitCard',
    'function handleAnalyticsLimitSubmit',
    "api(`/api/usage?preset=${encodeURIComponent(state.analyticsRange || '7d')}`)",
    '/api/usage/limits',
    "data-action=\"analytics-range\"",
    "data-action=\"analytics-limit-remove\"",
    'За этот период запросов не было',
    'Нет прав на аналитику',
    'Остаток',
    'Лимиты токенов',
    'По ключам',
    'По устройствам',
    'По моделям',
    'По провайдерам',
    'По команде',
    'По времени',
    'Оценка (estimated)',
    'Лимит токенов',
    'Жёсткий — 429 до запроса',
    'Мягкий — только предупреждение',
    'Промпты и ответы не сохраняются',
  ]) {
    assert.ok(files.js.includes(text), `в ui.js нет: ${text}`);
  }
  // Аналитика экранирует подписи/идентификаторы и не выводит маски/секреты ключей.
  assert.match(files.js, /esc\(limit\.keyLabel \|\| limit\.keyId\)/);
  assert.match(files.js, /esc\(item\.keyLabel \|\| item\.keyId\)/);
  assert.ok(!files.js.includes('limit.keyMask') && !files.js.includes('item.keyMask'), 'аналитика не выводит маски ключей');
  assert.ok(files.js.includes("ANALYTICS_KEY_TYPE_LABELS"));
  // Оверлей голосования — в index.html, кнопки Да/Нет/Пропустить строятся в ui.js.
  assert.ok(files.html.includes('id="voteOverlay"'));
  assert.ok(files.js.includes('data-choice="yes"') && files.js.includes('data-choice="no"') && files.js.includes('data-choice="skip"'));
  assert.ok(files.js.includes('>Да</button>') && files.js.includes('>Нет</button>') && files.js.includes('>Пропустить</button>'));
  // Нет утечек хешей/секретов в разметке и статике UI.
  assert.ok(!files.js.includes('keyHash'));
  assert.ok(!files.js.includes('keySalt'));
  assert.ok(!files.html.includes('secretKey'));
  // Вставляемые значения экранируются (оверлей и карточки используют esc()).
  assert.match(files.js, /esc\(vote\.keyLabel \|\| vote\.keyId\)/);
  assert.match(files.js, /esc\(record\.label\)/);
  assert.match(files.js, /esc\(secretKey\)/);
  assert.ok(!/innerHTML\s*=\s*[^;]*secretKey(?!\s*\))/.test(files.js));
  // 11 auto + 7 copy = 18 карточек; Hermes первая; Claude Code/Codex CLI вне v0.7.
  const autoCount = (files.js.match(/kind: 'auto'/g) || []).length;
  const copyCount = (files.js.match(/kind: 'copy'/g) || []).length;
  assert.equal(autoCount, 11, 'в каталоге должно быть 11 auto-карточек');
  assert.equal(copyCount, 7, 'в каталоге должно быть 7 copy-карточек');
  for (const name of [
    'Hermes Agent', 'OpenCode', 'Aider', 'Goose', 'Crush', 'Qwen Code', 'Continue',
    'Cline', 'Roo Code', 'Kilo Code', 'LibreChat',
    'OpenHands', 'Open WebUI', 'LobeChat', 'Msty', 'Jan', 'Chatbox', 'Cherry Studio',
  ]) {
    assert.ok(files.js.includes(`name: '${name}'`), `в каталоге нет карточки: ${name}`);
  }
  assert.ok(files.js.includes("id: 'hermes', name: 'Hermes Agent'"), 'Hermes Agent — первая карточка');
  assert.ok(!/Claude Code|Codex CLI/.test(files.js), 'Claude Code/Codex CLI не входят в v0.7.0');
  assert.ok(!/Claude Code|Codex CLI/.test(files.html), 'Claude Code/Codex CLI не упомянуты в HTML');
});

test('ui v0.21.1: облачный аккаунт — ник и пароль, без локальных аккаунтов, синхронизация', () => {
  const html = files.html;
  const js = files.js;
  for (const text of ['Аккаунт', 'data-action="nav" data-view="account"', 'id="view-account"', 'id="accountContent"', 'v0.21.1']) {
    assert.ok(html.includes(text), `в HTML нет: ${text}`);
  }
  assert.ok(html.includes('id="view-account" data-view="account"'));
  for (const text of [
    'function loadCloud',
    'function renderAccount',
    'function handleAccountLogin',
    'function handleAccountRegister',
    'function handleAccountRecover',
    'function handleAccountPassword',
    'function handleCloudServer',
    'function cloudSyncNow',
    'function loadCloudAnalytics',
    'function cloudAnalyticsCardHtml',
    '/api/cloud/analytics',
    'Облачная аналитика',
    'устройств:',
    'function cloudBindDevice',
    '/api/cloud/register',
    '/api/cloud/login',
    '/api/cloud/recover',
    '/api/cloud/status',
    '/api/cloud/refresh',
    '/api/cloud/devices/bind',
    '/api/cloud/sessions',
    '/api/cloud/password',
    '/api/cloud/sync',
    '/api/cloud/preferences',
    'data-action="account-logout"',
    'data-action="account-bind"',
    'data-action="account-device-revoke"',
    'data-action="account-session-revoke"',
    'accountLoginForm',
    'accountRegisterForm',
    'accountPasswordForm',
    'accountRecoverForm',
    'cloudServerForm',
    'Создать облачный аккаунт',
    'Символ <code>@</code> запрещён',
    'Коды восстановления',
    'cloud-recovery-codes',
    'Устройства аккаунта',
    'Привязать это устройство',
    'Восстановить аккаунт',
    'Синхронизировать сейчас',
    'Что синхронизируется',
    'function validateCloudNickUi',
  ]) {
    assert.ok(js.includes(text), `в ui.js нет: ${text}`);
  }
  // Локальные аккаунты убраны из интерфейса.
  assert.ok(!js.includes('/api/account/'), 'в UI не должно быть локальных account-маршрутов');
  assert.ok(!js.includes('accounts.json'), 'UI не должен упоминать accounts.json');
  assert.ok(!js.includes('ACCOUNT_SESSION_KEY'), 'старая сессия локального аккаунта убрана');
  assert.ok(!/localStorage[\s\S]{0,80}SESSION_KEY/.test(js));
  assert.ok(!/innerHTML\s*=\s*[^;]*password/.test(js), 'пароль не выводится в DOM');
  assert.ok(!/esc\(password\)/.test(js), 'пароль не выводится через esc()');
  assert.ok(!/state\.accountPassword\b/.test(js), 'пароль не хранится в состоянии');
  // Формы облачного аккаунта обрабатываются в submit-цепочке.
  for (const formId of ['accountLoginForm', 'accountRegisterForm', 'accountPasswordForm', 'accountRecoverForm', 'cloudServerForm']) {
    assert.ok(js.includes(`form.id === '${formId}'`), `нет обработчика submit: ${formId}`);
  }
  assert.ok(files.css.includes('.cloud-recovery-codes'));
});

test('ui v0.21.1: облачные команды и честное покрытие синхронизации', () => {
  const js = files.js;
  const css = files.css;
  for (const text of [
    'function cloudTeamsCardHtml',
    'function cloudInviteHtml',
    'function cloudTeamRoleLabel',
    'function cloudLocalTeamLabel',
    'function handleCloudTeamCreate',
    'function handleCloudTeamJoin',
    'function cloudCreateTeamInvite',
    'CLOUD_TEAM_ROLE_LABELS',
    'Облачные команды',
    'Создать облачную команду',
    'Локальная команда или связка',
    'Название облачной команды',
    'Без привязки к локальной команде',
    'Вступить по коду',
    'Код приглашения',
    'Приглашение в облачную команду',
    'Пригласить',
    'cloudTeamCreateForm',
    'cloudTeamJoinForm',
    'cloudTeamLocal',
    'cloudTeamName',
    'cloudTeamJoinCode',
    'cloudInviteCode',
    'localTeamId',
    'cloudTeamId',
    'data-action="cloud-team-invite"',
    'data-action="cloud-copy-invite"',
    'data-action="cloud-invite-dismiss"',
    '/api/cloud/teams/invite',
    '/api/cloud/teams/join',
    '/api/cloud/teams',
    'облачные команды',
    'владелец',
    'участник',
    'cloudTeamsCardHtml()',
    'cloudInviteHtml()',
    'v0.21.1 · облачный аккаунт',
    'Что синхронизируется',
    'Аккаунт и устройства',
    'Тема, акцент и масштаб',
    'Аналитика',
    'Команды и связки',
    'BYOK-метаданные',
    'Лимиты',
    'Голосования',
    'Каталог провайдеров',
    'Шаблоны интеграций',
    'Не отправляется:',
    'исходные API-ключи провайдеров, vault, пароль, hub-ключ, промпты и ответы',
  ]) {
    assert.ok(js.includes(text), `в ui.js нет v0.21.1-строки: ${text}`);
  }
  for (const formId of ['cloudTeamCreateForm', 'cloudTeamJoinForm']) {
    assert.ok(js.includes(`form.id === '${formId}'`), `нет обработчика submit: ${formId}`);
  }
  for (const action of ['cloud-team-invite', 'cloud-copy-invite', 'cloud-invite-dismiss']) {
    assert.ok(js.includes(`action === '${action}'`), `нет обработчика data-action: ${action}`);
  }
  for (const needle of ['.cloud-teams-card', '.cloud-invite-card', '.cloud-invite-code', '.cloud-sync-coverage', '.cloud-not-synced']) {
    assert.ok(css.includes(needle), `в ui.css нет v0.21.1-стиля: ${needle}`);
  }
  // Покрытие синхронизации перечислено честно: исключения перечислены отдельной строкой.
  assert.ok(js.includes("calloutHtml('warning', '<strong>Не отправляется:</strong>"), 'исключения синхронизации выделены предупреждением');
});

test('ui v0.21.1: открытый визуал A+B, 12 колонок, сворачиваемые «Связки»/«Команды», экраны и названия', () => {
  const html = files.html;
  const css = files.css;
  const js = files.js;

  // Сворачиваемые группы в левом меню и постоянные пункты создания/вступления.
  for (const text of [
    'data-action="toggle-nav-group" data-group="links"',
    'data-action="toggle-nav-group" data-group="teams"',
    'id="navGroupLinks"',
    'id="navGroupTeams"',
    'id="navLinksItems"',
    'id="navTeamsItems"',
    'Связки',
    'Команды',
  ]) assert.ok(html.includes(text), `в HTML нет: ${text}`);
  for (const id of ['view-link-create', 'view-link', 'view-team-create', 'view-team-join', 'view-team', 'linkCreateContent', 'linkContent', 'teamCreateContent', 'teamJoinContent', 'teamContent']) {
    assert.ok(html.includes(`id="${id}"`), `в HTML нет id: ${id}`);
  }

  for (const text of [
    'LS_NAV_GROUPS',
    'function renderSidebarGroups',
    'function toggleNavGroup',
    'function applyNavGroupState',
    'function renderGroupView',
    'function openGroupFromUI',
    'function handleGroupCreateSubmit',
    'function handleGroupRenameSubmit',
    'function teamAccountLabel',
    'function groupCreateScreenHtml',
    'function teamJoinScreenHtml',
    'function groupRenameFormHtml',
    "bridgeCall('team.activate'",
    "bridgeCall('team.create'",
    "bridgeCall('team.rename'",
    "action === 'toggle-nav-group'",
    'data-action="open-group"',
    'data-action="group-activate"',
    'Связка «',
    'Команда «',
    'Создать связку',
    'Создать команду',
    'Вступить в команду',
    'Моя связка',
    'Моя команда',
    'maxlength="40"',
    '1–40',
    'Аккаунт: ',
    'Локальный аккаунт не привязан',
    'groupCreateForm',
    'groupRenameForm',
    'function groupViewMeta',
  ]) assert.ok(js.includes(text), `в ui.js нет: ${text}`);

  // Сворачивание сохраняется в localStorage (не секреты).
  assert.ok(js.includes("storageSet(LS_NAV_GROUPS"));
  assert.ok(js.includes("storageGet(LS_NAV_GROUPS"));
  assert.ok(/navGroupState/.test(js));
  // Внутри групп — полноценные разделы: карточки/компоненты команды переиспользуются.
  assert.ok(js.includes('deviceTeamCardHtml(scopedDs)'));
  assert.ok(js.includes('deviceKeysCardHtml(scopedDs)'));
  assert.ok(js.includes('deviceVoteSettingsCardHtml(scopedDs)'));
  assert.ok(js.includes('deviceSyncCardHtml(scopedDs)'));

  // Новый визуал: 12-колоночная сетка, разные спаны, открытые секции без коробок.
  assert.ok(css.includes('repeat(12, minmax(0, 1fr))'));
  assert.ok(css.includes('grid-column: span 8'));
  assert.ok(css.includes('grid-column: span 4'));
  assert.ok(css.includes('grid-column: span 7'));
  assert.ok(css.includes('grid-column: span 5'));
  assert.ok(css.includes('.view .card'));
  assert.ok(css.includes('border-radius: 0'));
  assert.ok(css.includes('--accent: #d7ff73'));
  assert.ok(css.includes('html[data-theme="light"][data-accent="amber"]'));
  assert.ok(css.includes('html[data-theme="dark"][data-accent="blue"]'));
  assert.ok(css.includes('.nav-group.is-closed .nav-group-items'));
  assert.ok(css.includes('.group-sections'));
});

test('ui v0.21.1: три типа BYOK-ключей, группы команды, лимиты пользователей/групп, ключ вне команды', () => {
  const html = files.html;
  const js = files.js;
  for (const text of [
    'function accountPersonalKeyCardHtml',
    'function deviceMemberGroupsCardHtml',
    'function handleTeamGroupSubmit',
    'function deleteTeamGroupConfirm',
    'function createOutsideKeyFromUI',
    'function revealOutsideKeyFromUI',
    'function handleKeysOutsideSubmit',
    'function renderAnalyticsLimitCardV13',
    'function removeAnalyticsSubjectLimit',
    'function analyticsSubjectLabel',
    'function analyticsTeamInfo',
    "bridgeCall('keys.outside.create'",
    "bridgeCall('keys.outside.set'",
    "bridgeCall('keys.outside.reveal'",
    "bridgeCall('team.group.create'",
    "bridgeCall('team.group.delete'",
    'keysOutsideSetForm',
    'teamGroupForm',
    'analyticsLimitForm',
    'analyticsLimitSubject',
    'analytics-subject-limit-remove',
    'keys-outside-create',
    'keys-outside-reveal',
    'team-group-delete',
    'Личный BYOK-ключ вне команды',
    'Группы команды',
    'Лимиты пользователей и групп',
    'Основные пользователи',
    'Участники',
    'limits.manage',
    'Группы и лимиты',
    'personal-outside',
    'subjectKind',
    'subjectId',
    'нельзя',
    'deviceMemberGroupsCardHtml(scopedDs)',
    'accountPersonalKeyCardHtml()',
  ]) {
    assert.ok(js.includes(text), `в ui.js нет v0.13-строки: ${text}`);
  }
  assert.ok(!/innerHTML\s*=\s*[^;]*personalKey\.secret/.test(js), 'личный ключ не выводится без esc()');
  assert.ok(html.includes('v0.21.1'));
});



test('ui v0.21.1: стиль Quiet Dock — спокойные панели, токены, типографика и доступность', () => {
  const html = files.html;
  const css = files.css;
  assert.ok(html.includes('private key dock'));
  for (const needle of [
    '--panel: #11151b',
    '--panel-2: #161b22',
    '--radius-lg: 14px',
    '--accent: #d7ff73',
    '.main::before { display: none; }',
    'box-shadow: inset 2px 0 0 var(--accent)',
    '.view .card',
    'font-variant-numeric: tabular-nums',
    'prefers-reduced-motion',
    '@media (max-width: 1050px)',
    '.first-run-icon',
    '.accent-picker',
  ]) assert.ok(css.includes(needle), `в ui.css нет: ${needle}`);
  // Старые тестовые маркеры и 12-колоночная сетка сохранены.
  assert.ok(css.includes('repeat(12, minmax(0, 1fr))'));
  assert.ok(css.includes('border-radius: 0'));
});


test('ui v0.21.1: горячие клавиши — разделы 1–9, настройки, масштаб', () => {
  const html = files.html;
  const css = files.css;
  const js = files.js;
  for (const [view, digit] of [['overview', '1'], ['providers', '2'], ['models', '3'], ['integrations', '4'], ['analytics', '5'], ['account', '6'], ['settings', '7']]) {
    assert.ok(html.includes(`data-view="${view}" title=`), `нет title у ${view}`);
    assert.ok(html.includes(`aria-keyshortcuts="Meta+${digit} Control+${digit}"`), `нет aria-keyshortcuts у ${view}`);
  }
  for (const needle of [
    'function handleGlobalHotkey',
    "const HOTKEY_VIEWS = ['overview', 'providers', 'models', 'integrations', 'analytics', 'account', 'settings']",
    "code === 'Comma'",
    "code === 'Equal' || code === 'NumpadAdd'",
    "code === 'Minus' || code === 'NumpadSubtract'",
    "code === 'Digit0' || code === 'Numpad0'",
    "bridgeCall('zoom.set'",
    'function hotkeyNavigateDigit',
    'function changeUiZoom',
    '⌘1',
    'Горячие клавиши:',
  ]) assert.ok(js.includes(needle), `в ui.js нет: ${needle}`);
  assert.ok(css.includes('.hotkey-hint'));
});

test('ui v0.21.1: выбор удалённого устройства убран, данные remote не ломаются, есть заметка облачного шлюза', () => {
  const js = files.js;
  const html = files.html;
  const css = files.css;
  // В интерфейсе больше нет переключателя режима, SSH-настроек и удалённого устройства.
  for (const forbidden of [
    'data-action="mode-set"',
    'data-mode="remote"',
    'option value="remote"',
    'Удалённый (SSH)',
    'Удалённое устройство',
    'Удалённый сервер',
    'Пароль удалённого vault',
    'Журнал SSH',
    'data-action="remote-',
    'data-kind="remote"',
    '`remote.${verb}`',
    'function remotePasswordBodyHtml',
    'function remoteSettingsCardHtml',
    'function deviceRemoteServerCardHtml',
    'function remotePanelHtml',
    'function modeSwitchHtml',
    'sshConfigAlias',
    'remoteSavePasswordSetting',
  ]) {
    assert.ok(!js.includes(forbidden), `в ui.js остался remote-UI: ${forbidden}`);
  }
  for (const forbidden of ['data-mode="remote"', 'Удалённый (SSH)', 'option value="remote"']) {
    assert.ok(!html.includes(forbidden), `в index.html остался remote-UI: ${forbidden}`);
  }
  assert.ok(!css.includes('.remote-grid'), 'в ui.css остались стили удалённого профиля');
  // Backend-совместимость: старый режим remote мигрирует в локальный через мост, роль remote показывается как участник.
  assert.ok(js.includes("bridgeCall('mode.set', { mode: 'local' })"), 'нет миграции remote -> local через mode.set');
  assert.ok(js.includes("status.mode !== 'remote'"), 'нет проверки старого режима remote');
  assert.ok(js.includes("if (role === 'remote') return DEVICE_ROLE_LABELS.member"), 'роль remote не маскируется под участника');
  assert.ok(js.includes("role: 'member'"), 'роль спаривания по умолчанию должна быть member');
  assert.ok(js.includes('function handleDevicePairSubmit'));
  assert.ok(!js.includes("['remote', 'Удалённое']"), 'в редакторе ролей осталась кнопка remote');
  assert.ok(js.includes("if (role !== 'main' && role !== 'member') return"), 'team-role-set должен отклонять remote');
  // Заметка про облачный шлюз и включённое устройство.
  for (const needle of [
    'function cloudGatewayNoteHtml',
    'Облачный шлюз',
    'Устройство должно быть включено и подключено к интернету, чтобы облачный шлюз мог передать запрос вашему локальному BYOK Dock.',
    'Ключи провайдеров остаются на устройстве и используются только вашим шлюзом.',
  ]) {
    assert.ok(js.includes(needle), `в ui.js нет заметки облачного шлюза: ${needle}`);
  }
  assert.ok(!js.includes('доступ к изначальным API-адресам'), 'запрещённая формулировка про доступ к API-адресам');
  assert.ok(css.includes('.cloud-gateway-note'), 'нет стиля заметки облачного шлюза');
  for (const needle of ['function cloudGatewayCardHtml', 'data-action="cloud-gateway-toggle"', 'Выключить облачный шлюз', 'Обновить ключи', 'выбрать другое устройство нельзя']) {
    assert.ok(js.includes(needle), `в ui.js нет карточки облачного шлюза: ${needle}`);
  }
  assert.ok(css.includes('.cloud-gateway-card'), 'нет стиля карточки облачного шлюза');
});

test('ui v0.21.1: облачный шлюз - подтверждения клиентов, выбор ключей, аудит и настройки Hermes', () => {
  const js = files.js;
  const css = files.css;
  const start = js.indexOf('const CLOUD_GATEWAY_POLL_MS');
  const end = js.indexOf('function renderAccount', start);
  assert.ok(start > 0 && end > start, 'не найден блок облачного шлюза');
  const gatewayBlock = js.slice(start, end);

  // Подтверждения новых клиентов: список с кнопками и data-id, пустой список не выводится.
  assert.ok(js.includes('cloudGatewayApprovals'));
  for (const needle of [
    'function cloudGatewayApprovalsHtml',
    'cloud-gateway-approvals',
    'cloud-gateway-approval-actions',
    'data-action="cloud-gateway-approve"',
    'data-action="cloud-gateway-deny"',
    'data-id="${esc(item.id)}"',
    'Разрешить',
    'Отклонить',
    'item.keyLabel',
    'client.ip',
    'client.userAgent',
    "if (!rows || !count) return '';",
  ]) {
    assert.ok(gatewayBlock.includes(needle), `в блоке шлюза нет подтверждений: ${needle}`);
  }
  assert.ok(js.includes("'/api/cloud/gateway/approvals'"));
  assert.ok(js.includes('rememberDays'));

  // Выбор ключей: availableKeys, переключатели, предупреждение про ключ хаба по умолчанию.
  for (const needle of [
    'availableKeys',
    'cloud-gateway-key-toggle',
    'cloud-gateway-key',
    'aria-pressed',
    'По умолчанию разрешён только ключ хаба.',
    'key.label',
    'key.kind',
  ]) {
    assert.ok(gatewayBlock.includes(needle), `в блоке шлюза нет выбора ключей: ${needle}`);
  }
  assert.ok(js.includes("'/api/cloud/gateway/keys'"));
  assert.ok(js.includes('body: { keyIds }'));

  // Аудит: последние 8 записей, поля без тел, пустое состояние.
  for (const needle of [
    'CLOUD_GATEWAY_AUDIT_LIMIT = 8',
    'function cloudGatewayAuditHtml',
    'cloud-gateway-audit',
    'entry.status',
    'entry.durationMs',
    'entry.method',
    'entry.path',
    'entry.ip',
    'Запросов пока нет',
  ]) {
    assert.ok(gatewayBlock.includes(needle), `в блоке шлюза нет аудита: ${needle}`);
  }
  for (const forbidden of ['entry.body', 'entry.requestBody', 'entry.responseBody', 'entry.headers']) {
    assert.ok(!gatewayBlock.includes(forbidden), `аудит не должен выводить тела/заголовки: ${forbidden}`);
  }

  // Копирование настроек для Hermes.
  for (const needle of [
    'data-action="cloud-gateway-copy"',
    'Скопировать настройки для Hermes',
    'Base URL:',
    'API Key: ваш byokdock_...',
    'Model:',
    'alias/model',
    "copyText(cloudGatewayCopyText(), 'Настройки скопированы')",
    'navigator.clipboard',
  ]) {
    assert.ok(js.includes(needle), `нет копирования настроек Hermes: ${needle}`);
  }

  // Автообновление: опрос раз в 2.8 с, перерисовка только при изменении данных, остановка вне раздела.
  for (const needle of [
    'CLOUD_GATEWAY_POLL_MS = 2800',
    'cloudGatewaySignature',
    'pollCloudGateway',
    'function stopCloudGatewayPolling',
    'clearInterval(state.cloudGatewayTimer)',
    'syncCloudGatewayPolling',
    "if (view !== 'account')",
    "document.addEventListener('visibilitychange'",
    "window.addEventListener('pagehide'",
  ]) {
    assert.ok(js.includes(needle), `нет автообновления шлюза: ${needle}`);
  }
  assert.ok(gatewayBlock.includes('started === after'), 'опрос должен сравнивать подпись данных');
  assert.ok(gatewayBlock.includes('cloudGatewaySignature(state.cloudGateway) !== started'), 'опрос не должен затирать свежие данные');
  assert.ok(gatewayBlock.includes('renderCloudGatewayCardOnly'), 'опрос обновляет карточку');
  assert.ok(/state\.cloudGatewayTimer\s*=\s*setInterval/.test(gatewayBlock));
  assert.ok(/catch\s*\{[^}]*Ошибки фонового опроса не показываем/.test(gatewayBlock));

  // Нет сырых секретов и хешей в разметке шлюза.
  for (const forbidden of ['secretKey', 'keyHash', 'keySalt', 'apiKey', 'rawKey', 'state.key', 'Authorization']) {
    assert.ok(!gatewayBlock.includes(forbidden), `в блоке шлюза не должно быть сырых секретов: ${forbidden}`);
  }
  assert.ok(!/[—–]/.test(gatewayBlock), 'в блоке шлюза не должно быть длинных тире');

  // Стили Quiet Dock: карточки подтверждений, ключи, mono-аудит, мобильная адаптация.
  for (const needle of [
    '.cloud-gateway-approvals',
    '.cloud-gateway-approval-actions',
    '.cloud-gateway-key',
    '.cloud-gateway-key.is-allowed',
    '.cloud-gateway-audit',
    '.cloud-gateway-audit-list',
    '.cloud-gateway-audit-row',
    '@media (max-width: 760px)',
  ]) {
    assert.ok(css.includes(needle), `в ui.css нет стиля шлюза: ${needle}`);
  }
  const cssStart = css.indexOf('/* v0.21.1: облачный шлюз - подтверждения');
  assert.ok(cssStart > 0, 'нет блока стилей облачного шлюза');
  assert.ok(!/[—–]/.test(css.slice(cssStart)), 'в стилях шлюза не должно быть длинных тире');
});
