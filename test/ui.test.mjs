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
  assert.equal(summary.json.version, '0.23.1');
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
    "bridgeCall('keys.receive'",
    "bridgeCall('vote.cast'",
    "bridgeCall('vote.start'",
    "bridgeCall('vote.settings.set'",
    "bridgeCall('sync.now'",
    'data-action="vote-cast"',
    'data-action="vote-request"',
    'data-action="sync-now"',
    'Вы не можете удалить ключ сами',
    'Голосование за удаление',
    'Синхронизация vault',
    'BYOK-ключи',
    'Показать ключ',
    'Задать свой byokdock_-ключ',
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

test('ui v0.23.1: облачный аккаунт — ник и пароль, без локальных аккаунтов, синхронизация', () => {
  const html = files.html;
  const js = files.js;
  for (const text of ['Аккаунт', 'data-action="nav" data-view="account"', 'id="view-account"', 'id="accountContent"', 'v0.23.1']) {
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

test('ui v0.23.1: облачные команды и честное покрытие синхронизации', () => {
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
    'Локальная команда',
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
    'v0.23.1 · облачный аккаунт',
    'Что синхронизируется',
    'Аккаунт и устройства',
    'Тема, акцент и масштаб',
    'Аналитика',
    'Команды:',
    'BYOK-метаданные',
    'Лимиты',
    'Голосования',
    'Каталог провайдеров',
    'Шаблоны интеграций',
    'Не отправляется:',
    'исходные API-ключи провайдеров, vault, пароль, hub-ключ, промпты и ответы',
  ]) {
    assert.ok(js.includes(text), `в ui.js нет строки: ${text}`);
  }
  for (const formId of ['cloudTeamCreateForm', 'cloudTeamJoinForm']) {
    assert.ok(js.includes(`form.id === '${formId}'`), `нет обработчика submit: ${formId}`);
  }
  for (const action of ['cloud-team-invite', 'cloud-copy-invite', 'cloud-invite-dismiss']) {
    assert.ok(js.includes(`action === '${action}'`), `нет обработчика data-action: ${action}`);
  }
  for (const needle of ['.cloud-teams-card', '.cloud-invite-card', '.cloud-invite-code', '.cloud-sync-coverage', '.cloud-not-synced']) {
    assert.ok(css.includes(needle), `в ui.css нет v0.23.1-стиля: ${needle}`);
  }
  // Покрытие синхронизации перечислено честно: исключения перечислены отдельной строкой.
  assert.ok(js.includes("calloutHtml('warning', '<strong>Не отправляется:</strong>"), 'исключения синхронизации выделены предупреждением');
});

test('ui v0.23.1: открытый визуал A+B, 12 колонок, меню команд без «Связок», экраны и названия', () => {
  const html = files.html;
  const css = files.css;
  const js = files.js;

  // В левом меню только команды; старые экраны связок и пункты меню удалены.
  for (const text of [
    'data-action="toggle-nav-group" data-group="teams"',
    'id="navGroupTeams"',
    'id="navTeamsItems"',
    'Команды',
  ]) assert.ok(html.includes(text), `в HTML нет: ${text}`);
  for (const id of ['view-team-create', 'view-team-join', 'view-team', 'teamCreateContent', 'teamJoinContent', 'teamContent']) {
    assert.ok(html.includes(`id="${id}"`), `в HTML нет id: ${id}`);
  }
  const linkForbiddenHtml = [
    'navGroupLinks', 'navLinksItems', 'data-group="links"', 'Связки', 'Создать связку',
    'view-link-create', 'view-link', 'linkCreateContent', 'linkContent',
  ];
  for (const forbidden of linkForbiddenHtml) {
    assert.ok(!html.includes(forbidden), `в index.html остался UI связок: ${forbidden}`);
  }
  assert.ok(!/[Сс]вязк/.test(html), 'в index.html не должно быть упоминаний связок');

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
    'function migrateActiveLinkGroup',
    "bridgeCall('team.activate'",
    "bridgeCall('team.create'",
    "bridgeCall('team.rename'",
    "action === 'toggle-nav-group'",
    'data-action="open-group"',
    'data-action="group-activate"',
    'Команда «',
    'Создать команду',
    'Вступить в команду',
    'Моя команда',
    'maxlength="40"',
    '1–40',
    'Аккаунт: ',
    'Локальный аккаунт не привязан',
    'groupCreateForm',
    'groupRenameForm',
    'function groupViewMeta',
  ]) assert.ok(js.includes(text), `в ui.js нет: ${text}`);
  assert.ok(!/[Сс]вязк/.test(js), 'в ui.js не должно быть видимых строк про связки');
  assert.ok(!js.includes("data-kind=\"link\""), 'в ui.js не должно быть открытия kind=link');
  assert.ok(!js.includes('option value="связка"'), 'создание команды не должно предлагать связку');
  assert.ok(js.includes("if (raw === 'link' || raw === 'link-create') return 'overview'"), 'старые hash-ссылки связок должны вести на обзор');
  assert.ok(js.includes("if (!teamId || kind === 'link') return"), 'открытие kind=link должно быть запрещено');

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

test('ui v0.23.1: три типа BYOK-ключей, группы команды, лимиты пользователей/групп, ключ вне команды', () => {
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
  assert.ok(html.includes('v0.23.1'));
});



test('ui v0.23.1: стиль Quiet Dock — спокойные панели, токены, типографика и доступность', () => {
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


test('ui v0.23.1: горячие клавиши — разделы 1–9, настройки, масштаб', () => {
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

test('ui v0.23.1: выбор удалённого устройства убран, данные remote не ломаются, есть заметка облачного шлюза', () => {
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

test('ui v0.23.1: облачный шлюз - подтверждения клиентов, выбор ключей, аудит и настройки Hermes', () => {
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

  // Выбор ключей: availableKeys, переключатели, подсказка про все активные ключи по умолчанию.
  for (const needle of [
    'availableKeys',
    'cloud-gateway-key-toggle',
    'cloud-gateway-key',
    'aria-pressed',
    'По умолчанию разрешены все активные BYOK-ключи. Снимите галочки с тех, которым облачный шлюз не нужен.',
    'key.label',
    'key.kind',
  ]) {
    assert.ok(gatewayBlock.includes(needle), `в блоке шлюза нет выбора ключей: ${needle}`);
  }
  assert.ok(!js.includes('По умолчанию разрешён только ключ хаба.'), 'старый текст про ключ хаба по умолчанию убран');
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
  const cssStart = css.indexOf('/* v0.23.1: облачный шлюз - подтверждения');
  assert.ok(cssStart > 0, 'нет блока стилей облачного шлюза');
  assert.ok(!/[—–]/.test(css.slice(cssStart)), 'в стилях шлюза не должно быть длинных тире');
});

test('ui v0.23.1: ключи облачного шлюза - при gatewayKeyIds null разрешены все активные', () => {
  const js = files.js;
  const start = js.indexOf('function cloudGatewayKeyAllowed(');
  const end = js.indexOf('function cloudGatewayKeyKindLabel(', start);
  assert.ok(start > 0 && end > start, 'не найдена cloudGatewayKeyAllowed');
  const source = js.slice(start, end);
  const cloudGatewayKeyAllowed = new Function(`${source}\nreturn cloudGatewayKeyAllowed;`)();
  const key = { keyId: 'key_1111111111111111' };

  // Поле отсутствует или null: разрешены все активные ключи.
  assert.equal(cloudGatewayKeyAllowed({ gatewayKeyIds: null }, key), true);
  assert.equal(cloudGatewayKeyAllowed({}, key), true);
  assert.equal(cloudGatewayKeyAllowed(null, key), true);

  // Пустой массив: не разрешён ни один ключ.
  assert.equal(cloudGatewayKeyAllowed({ gatewayKeyIds: [] }, key), false);

  // Явный список: строго перечисленные ключи.
  assert.equal(cloudGatewayKeyAllowed({ gatewayKeyIds: [key.keyId] }, key), true);
  assert.equal(cloudGatewayKeyAllowed({ gatewayKeyIds: ['key_2222222222222222'] }, key), false);

  // Флаг allowed с сервера важнее локального fallback.
  assert.equal(cloudGatewayKeyAllowed({ gatewayKeyIds: null }, { ...key, allowed: false }), false);
  assert.equal(cloudGatewayKeyAllowed({ gatewayKeyIds: [] }, { ...key, allowed: true }), true);
  assert.equal(cloudGatewayKeyAllowed({ gatewayKeyIds: null }, null), false);
});

test('ui v0.23.1: раздел «API-ключи» — две вкладки Личные и Командные, команды keys.outside/keys.create и заметные бейджи', () => {
  const html = files.html;
  const js = files.js;
  const css = files.css;

  // Отдельный пункт меню и экран с контейнером.
  for (const needle of [
    'data-action="nav" data-view="api-keys"',
    'id="view-api-keys"',
    'id="apiKeysContent"',
    'API-ключи',
    'id="view-team"',
  ]) {
    assert.ok(html.includes(needle), `в HTML нет раздела API-ключей: ${needle}`);
  }
  assert.ok(html.includes('v0.23.1'), 'index.html должен показывать версию v0.23.1');

  for (const needle of [
    'const KEYS_TABS = [',
    "label: 'Личные'",
    "label: 'Командные'",
    'function renderApiKeys',
    'function apiKeysPersonalPanelHtml',
    'function apiKeysTeamPanelHtml',
    'function loadApiKeysView',
    'function apiKeysDraft',
    'function keyIdTail',
    'function personalOutsideKeysList',
    'function teamKeysRecords',
    'function handleKeysOutsideCreateSubmit',
    'function handleKeysTeamCreateSubmit',
    'function revokeOutsideKeyFromUI',
    'data-action="keys-tab"',
    'data-tab="${tab.id}"',
    'keysOutsideCreateForm',
    'keysTeamCreateForm',
    'keysOutsideCreateLabel',
    'keysTeamCreateLabel',
    'keysTeamCreateTeam',
    'Создать личный ключ',
    'Личных ключей пока нет',
    'ОБЩЕ-КОМАНДНЫЙ',
    'keys-outside-revoke',
    'keys-outside-reveal',
    'personalKeys',
    'personalKey',
    'teamKeys',
    'keys.records',
  ]) {
    assert.ok(js.includes(needle), `в ui.js нет API-ключей: ${needle}`);
  }

  // Вкладка, панель, формы и команды лично-командных ключей полностью убраны из UI.
  for (const forbidden of [
    'Личные в командах',
    'ЛИЧНЫЙ-КОМАНДНЫЙ',
    'apiKeysPersonalTeamPanelHtml',
    'handleKeysPersonalTeamCreateSubmit',
    'revokePersonalTeamKeyFromUI',
    'keysPersonalTeamCreateForm',
    'keysPersonalTeamCreateLabel',
    'keysPersonalTeamCreateTeam',
    'keys-personal-team-revoke',
    'keysPersonalForm',
    'keysPersonalForForm',
    'keys-create-self',
    'keys-reveal',
    'keys.personal.set',
    'keys.personal.revoke',
    'keys.personal.',
    'personal-team',
    "type: 'personal'",
    "record.type === 'personal'",
    "filter((record) => record && record.type === 'personal')",
  ]) {
    assert.ok(!js.includes(forbidden), `в ui.js остался лично-командный ключ: ${forbidden}`);
  }
  assert.ok(!js.includes("label: 'Личные в командах'"), 'вкладки «Личные в командах» быть не должно');

  // Команды моста и передача секрета только через showSecretOnce.
  for (const command of [
    "bridgeCall('keys.outside.create'",
    "bridgeCall('keys.outside.revoke'",
    "bridgeCall('keys.outside.list'",
    "bridgeCall('keys.create'",
  ]) {
    assert.ok(js.includes(command), `в ui.js нет команды моста: ${command}`);
  }
  assert.ok(js.includes("type: 'team'"), 'создание обще-командного ключа должно передавать type: team');
  assert.ok(js.includes('label, teamId'), 'создание ключа должно передавать label и teamId');
  assert.ok(js.includes('showSecretOnce({ keyId:'), 'секрет показывается один раз через showSecretOnce');
  assert.match(js, /showSecretOnce\(\{ keyId: reply\.key \? reply\.key\.id : null, secretKey: reply\.secretKey/);
  // Для чужих личных ключей вне команды кнопка показа не выводится.
  assert.match(js, /const canReveal = !revoked && record\.isLocal !== false && pk\.revealAvailable === true/);
  // Отзыв team-ключа не подменяется несуществующим ключом: используется голосование.
  const panelBlock = js.slice(js.indexOf('function apiKeysDraft'), js.indexOf('function renderViewError'));
  assert.ok(panelBlock.includes('data-action="vote-request"'), 'удаление командного ключа должно переиспользовать голосование');
  assert.ok(panelBlock.includes('data-kind="byok"'), 'голосование за удаление BYOK-ключа должно передавать kind=byok');
  assert.ok(!panelBlock.includes('keys-personal-team-revoke'), 'в API-ключах нет отзыва личного-командного ключа');

  // Экран команды показывает только обще-командные ключи.
  const deviceKeysBlock = js.slice(js.indexOf('function deviceKeysCardHtml'), js.indexOf('function deviceMemberGroupsCardHtml'));
  assert.ok(deviceKeysBlock.includes('ОБЩЕ-КОМАНДНЫЙ'), 'на экране команды есть бейдж обще-командного ключа');
  assert.ok(deviceKeysBlock.includes("record.type === 'team'"), 'экран команды фильтрует только type team');
  assert.ok(deviceKeysBlock.includes('data-action="vote-request"'), 'удаление командного ключа идёт через голосование');
  for (const forbidden of [
    'ЛИЧНЫЙ-КОМАНДНЫЙ',
    'keys-personal-team-revoke',
    'keysPersonalForm',
    'keysPersonalForForm',
    'keysPersonalRequired',
    'keys-create-self',
    'keys-reveal',
    "type: 'personal'",
    'keys.personal.',
  ]) {
    assert.ok(!deviceKeysBlock.includes(forbidden), `на экране команды остался лично-командный ключ: ${forbidden}`);
  }

  // В разметке списков нет сырых ключей и хешей.
  for (const forbidden of ['keyHash', 'keySalt', 'record.hash', 'personalKey.secret', 'record.secretKey', 'rawKey']) {
    assert.ok(!js.includes(forbidden), `в ui.js не должно быть сырых полей ключей: ${forbidden}`);
  }
  for (const forbidden of ['keyHash', 'keySalt', 'secretKey', 'vault.enc', 'API_KEY=']) {
    assert.ok(!html.includes(forbidden), `в index.html не должно быть секретов: ${forbidden}`);
  }
  assert.ok(!panelBlock.includes('secretKey'), 'панели списков не должны содержать secretKey');

  // Список командных ключей фильтрует только type team; лично-командных записей в UI нет.
  assert.ok(js.includes("filter((record) => record && record.type === 'team')"), 'вкладка «Командные» фильтрует type team');

  // Заметное визуальное разделение личных и командных ключей.
  for (const needle of [
    '.keys-tabs {',
    '.keys-tab--personal.is-active',
    '.keys-tab--team.is-active',
    '.keys-panel--personal',
    '.keys-panel--team',
    '.key-type-badge--personal',
    '.key-type-badge--team',
    '.api-key-row--personal',
    '.api-key-row--team',
  ]) {
    assert.ok(css.includes(needle), `в ui.css нет стиля API-ключей: ${needle}`);
  }
  for (const forbidden of [
    '.keys-tab--personal-team',
    '.keys-panel--personal-team',
    '.key-type-badge--personal-team',
    '.api-key-row--personal-team',
    'personal-team',
  ]) {
    assert.ok(!css.includes(forbidden), `в ui.css остался стиль лично-командного ключа: ${forbidden}`);
  }

  // Карточка и показ ключа хаба убраны из «Аккаунта»/«Интеграций»; вместо них ссылка в API-ключи.
  for (const forbidden of [
    'hubKeyDisplay',
    'toggle-hub-key',
    'copy-hub-key',
    'updateHubKeyDisplay',
    'maskHubKey',
    'hubKeyRevealed',
    '<h3>Ключ хаба</h3>',
  ]) {
    assert.ok(!js.includes(forbidden), `в ui.js остался показ ключа хаба: ${forbidden}`);
  }
  assert.ok(!html.includes('hubKeyDisplay'), 'в HTML не должно быть контейнера ключа хаба');
  assert.ok(js.includes('Перейти в API-ключи'), 'интеграции должны вести в раздел API-ключи');
  assert.ok(js.includes('Открыть API-ключи'), 'аккаунт должен вести в раздел API-ключи');
  assert.ok(!js.includes("data-action=\"nav\" data-view=\"providers\">Ввести ключ</button></section>"), 'нет отдельной карточки создания ключа хаба');

  // Старая активная группа kind=link переключается на первую команду или обзор.
  assert.ok(js.includes('async function migrateActiveLinkGroup'), 'есть миграция активной группы link');
  assert.ok(js.includes("status.activeKind !== 'link'"), 'проверяется активная группа kind=link');
  assert.ok(js.includes("await bridgeCall('team.activate', { teamId: teams[0].id })"), 'активная группа link переключается на первую команду');
  assert.ok(js.includes("if (state.view === current && state.view !== 'overview') navigate('overview')"), 'без команд активная группа link уводит на обзор');
  assert.ok(js.includes("if (digit === 8) {\n      navigate('api-keys');"), '⌘8 открывает API-ключи');
});

test('ui v0.23.1: обязательный облачный аккаунт - гейт разделов, офлайн-режим и вход', () => {
  const html = files.html;
  const css = files.css;
  const js = files.js;

  // Чистый гейт проверяется отдельно: loading / logged-out / online / offline.
  const gateStart = js.indexOf('/* cloud-gate:start */');
  const gateEnd = js.indexOf('/* cloud-gate:end */');
  assert.ok(gateStart > 0 && gateEnd > gateStart, 'не найден блок cloud-gate');
  const gateSource = js.slice(gateStart + '/* cloud-gate:start */'.length, gateEnd);
  const gate = new Function(`${gateSource}\nreturn { CLOUD_OFFLINE_MESSAGE, cloudGatePhaseFor, cloudViewAllowedForPhase };`)();
  assert.equal(gate.CLOUD_OFFLINE_MESSAGE, 'Нет связи с облачным сервером. Доступны настройки и хранилище.');

  // Пока статус не получен - экран загрузки, чужие разделы не показываем.
  assert.equal(gate.cloudGatePhaseFor(null, {}), 'loading');
  assert.equal(gate.cloudViewAllowedForPhase('providers', 'loading'), false);
  assert.equal(gate.cloudViewAllowedForPhase('account', 'loading'), true);

  // Без аккаунта доступен только «Аккаунт» (вход/регистрация + настройки сервера).
  const loggedOut = { ok: true, loggedIn: false };
  assert.equal(gate.cloudGatePhaseFor(loggedOut, { loaded: true }), 'logged-out');
  for (const view of ['overview', 'providers', 'models', 'integrations', 'analytics', 'api-keys', 'settings', 'team', 'team-create', 'team-join']) {
    assert.equal(gate.cloudViewAllowedForPhase(view, 'logged-out'), false, `без входа раздел ${view} должен быть закрыт`);
  }
  assert.equal(gate.cloudViewAllowedForPhase('account', 'logged-out'), true);

  // После входа доступны все разделы.
  const online = { ok: true, loggedIn: true };
  assert.equal(gate.cloudGatePhaseFor(online, { loaded: true }), 'online');
  for (const view of ['overview', 'providers', 'models', 'integrations', 'analytics', 'api-keys', 'account', 'settings', 'team']) {
    assert.equal(gate.cloudViewAllowedForPhase(view, 'online'), true, `после входа раздел ${view} должен быть доступен`);
  }

  // Вход есть, но облако недоступно - офлайн: только аккаунт и настройки (включая vault).
  assert.equal(gate.cloudGatePhaseFor(online, { loaded: true, offline: true }), 'offline');
  assert.equal(gate.cloudGatePhaseFor({ loggedIn: true, ok: false }, { loaded: true }), 'offline');
  assert.equal(gate.cloudViewAllowedForPhase('account', 'offline'), true);
  assert.equal(gate.cloudViewAllowedForPhase('settings', 'offline'), true);
  for (const view of ['overview', 'providers', 'models', 'api-keys', 'analytics', 'integrations', 'team']) {
    assert.equal(gate.cloudViewAllowedForPhase(view, 'offline'), false, `офлайн раздел ${view} не должен раскрывать данные`);
  }
  // Статус не загрузился, но есть сохранённая сессия - офлайн; без признака входа - экран входа.
  assert.equal(gate.cloudGatePhaseFor(null, { failed: true, sessionHint: true }), 'offline');
  assert.equal(gate.cloudGatePhaseFor(null, { failed: true }), 'logged-out');

  // UI: стартовый экран загрузки, без мигания чужими разделами.
  assert.ok(html.includes('data-cloud-gate="loading"'), 'в html нет стартового cloud-gate');
  assert.ok(html.includes('id="view-account" data-view="account"'), 'аккаунт должен быть стартовым экраном');
  assert.ok(html.includes('Загружаем облачный аккаунт'), 'нет стартового экрана загрузки');
  assert.ok(css.includes('html[data-cloud-gate="logged-out"] .nav-item[data-view]:not([data-view="account"])'));
  assert.ok(css.includes('html[data-cloud-gate="offline"] .nav-groups'));
  assert.ok(css.includes('.cloud-offline-card'));
  assert.ok(css.includes('.cloud-gate-loading-card'));

  // Стражи навигации и загрузки разделов.
  for (const needle of [
    'function isCloudLoggedIn',
    'function applyCloudGate',
    'function cloudGatePhase',
    'function cloudViewAllowed',
    'function refreshCloudSession',
    'function renderCloudOffline',
    'function afterCloudAuth',
    'function cloudOfflineBannerHtml',
    'function retryCloudConnection',
    'CLOUD_OFFLINE_MESSAGE',
    'Нет связи с облачным сервером. Доступны настройки и хранилище.',
    'data-action="cloud-retry"',
    "if ((gatePhase === 'loading' || gatePhase === 'logged-out') && view !== 'account')",
    "if (gatePhase === 'offline' && view !== 'account' && view !== 'settings')",
    'renderCloudOffline(view)',
    "if (cloudGatePhase() !== 'online')",
    'button.hidden = !visible',
    'Настройки подключения к серверу',
    'Вход обязателен: без облачного аккаунта доступны только вход/регистрация и настройки подключения к серверу.',
  ]) {
    assert.ok(js.includes(needle), `в ui.js нет cloud-gate строки: ${needle}`);
  }

  // Навигация: без входа любой hash/клик ведёт в «Аккаунт».
  const navigateBlock = js.slice(js.indexOf('function navigate('), js.indexOf('/* v0.23.1: горячие клавиши'));
  assert.ok(navigateBlock.includes('const gatePhase = applyCloudGate();'));
  assert.ok(navigateBlock.includes("view = 'account';"));
  assert.ok(navigateBlock.includes('forceHash = true;'));
  // Загрузка данных: офлайн-заглушка стоит до обращения к данным разделов.
  const loadViewStart = js.indexOf('async function loadView(');
  const loadViewBlock = js.slice(loadViewStart, js.indexOf('async function loadIntegrations', loadViewStart));
  assert.ok(loadViewBlock.includes("if (gatePhase === 'offline' && view !== 'account' && view !== 'settings')"));
  assert.ok(loadViewBlock.indexOf("if (gatePhase === 'offline'") < loadViewBlock.indexOf("if (view === 'api-keys')"));
  assert.ok(loadViewBlock.indexOf("if (gatePhase === 'offline'") < loadViewBlock.indexOf("api('/api/summary')"));

  // После входа/регистрации открывается «Обзор», при отсутствии связи остаётся «Аккаунт».
  const afterAuthStart = js.indexOf('function afterCloudAuth');
  const afterAuthBlock = js.slice(afterAuthStart, js.indexOf('async function retryCloudConnection', afterAuthStart));
  assert.ok(afterAuthBlock.includes("navigate('overview', { updateHash: true, silent: true })"));
  assert.ok(afterAuthBlock.includes("navigate('account', { updateHash: true, silent: true })"));
  const handlersBlock = js.slice(js.indexOf('async function handleAccountLogin'), js.indexOf('async function handleAccountPassword'));
  assert.equal((handlersBlock.match(/afterCloudAuth\(\)/g) || []).length, 3, 'вход, регистрация и восстановление должны вызывать afterCloudAuth');
  assert.ok(js.includes('const recovery = cloudRecoveryHtml();'), 'коды восстановления показываются на обзоре после регистрации');
  // Во время входа/регистрации ключи хаба и BYOK не создаются.
  assert.ok(!/keys\.(create|outside\.create)|showSecretOnce|keys\.personal/.test(handlersBlock), 'вход/регистрация не должны создавать ключи');
  const authHtmlStart = js.indexOf('function cloudAuthHtml');
  const authHtmlBlock = js.slice(authHtmlStart, js.indexOf('function cloudProfileCardHtml', authHtmlStart));
  assert.ok(authHtmlBlock.includes('cloudServerCardHtml()'), 'на экране входа должна быть карточка настроек подключения');
  const serverCardBlock = js.slice(js.indexOf('function cloudServerCardHtml'), authHtmlStart);
  assert.ok(serverCardBlock.includes('Настройки подключения к серверу'));
  assert.ok(!/Создать ключ|keys\.create|Ключ хаба/.test(authHtmlBlock), 'на экране входа не должно быть создания ключа хаба');
  assert.ok(!/Создать ключ|keys\.create|Ключ хаба/.test(serverCardBlock), 'в настройках подключения не должно быть создания ключа хаба');
  // Стартовый экран загрузки показывает только «Аккаунт».
  const bootBlock = js.slice(js.indexOf('function boot()'), js.indexOf("if (document.readyState === 'loading')"));
  assert.ok(bootBlock.includes("navigate('account', { updateHash: false, silent: true })"));
  assert.ok(bootBlock.includes('finishCloudBoot'));
  assert.ok(bootBlock.includes('state.cloudBootPending = true'));
});
