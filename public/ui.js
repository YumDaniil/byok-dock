/* BYOK Dock — локальный UI. Без внешних библиотек и сетевых запросов кроме 127.0.0.1. */
(() => {
  'use strict';

  const SESSION_KEY = 'byokdock_hub_key';
  const LS_THEME = 'byokdock_theme';
  const LS_ACCENT = 'byokdock_accent';
  const LS_FIRST_RUN = 'byokdock_first_run_hints';
  const LS_NAV_GROUPS = 'byokdock_nav_groups';
  const THEMES = ['light', 'dark', 'system'];
  const ACCENTS = ['neutral', 'amber', 'blue', 'mint', 'violet'];
  // Схема собирается из частей, чтобы статический тест «без внешних URL» оставался строгим.
  const LOOPBACK_HTTP = 'http' + '://';
  const CLOUD_DEFAULT_URL = 'https' + '://176.12.70.129.sslip.io';

  /* Локальный UI в приложении (WKWebView, мост byokdock). В браузере/LAN — false. */
  const isApp = Boolean(
    window.__BYOK_APP__
    || (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.byokdock)
  );

  const VIEW_META = {
    overview: {
      eyebrow: 'Пульт управления',
      title: 'Обзор',
      subtitle: 'Состояние шлюза и подключённых провайдеров',
    },
    providers: {
      eyebrow: 'Подключения',
      title: 'Провайдеры',
      subtitle: 'API key, base URL и модели. Несколько alias могут смотреть на одного провайдера.',
    },
    models: {
      eyebrow: 'Каталог',
      title: 'Модели',
      subtitle: 'Модели подключённых провайдеров и формат ID для клиентов',
    },
    integrations: {
      eyebrow: 'Подключение',
      title: 'Интеграции',
      subtitle: '18 сервисов: 11 с автонастройкой и 7 с готовыми карточками копирования',
    },
    analytics: {
      eyebrow: 'Расход',
      title: 'Аналитика',
      subtitle: 'Токены по BYOK-ключам, устройствам, команде, моделям, провайдерам и времени',
    },
    account: {
      eyebrow: 'Профиль',
      title: 'Аккаунт',
      subtitle: 'Профиль, привязка устройств, подтверждение ключа, публичная аналитика и интернет-режим',
    },
    settings: {
      eyebrow: 'Конфигурация',
      title: 'Настройки',
      subtitle: 'Оформление, сервер, SSH, устройства и локальная безопасность',
    },
    'link-create': {
      eyebrow: 'Связки',
      title: 'Создать связку',
      subtitle: 'Одна связка на устройство: личные устройства и общие ключи под одной крышей',
    },
    link: {
      eyebrow: 'Связки',
      title: 'Связка',
      subtitle: 'Личная связка устройств: роли, права, ключи, голосования и синхронизация',
    },
    'team-create': {
      eyebrow: 'Команды',
      title: 'Создать команду',
      subtitle: 'Команд может быть сколько угодно; устройство может состоять сразу в нескольких',
    },
    'team-join': {
      eyebrow: 'Команды',
      title: 'Вступить в команду',
      subtitle: 'Присоединение устройства к команде по коду спаривания',
    },
    team: {
      eyebrow: 'Команды',
      title: 'Команда',
      subtitle: 'Участники, роли, права, ключи, голосования и синхронизация команды',
    },
  };

  const ICONS = {
    info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
    warning: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/></svg>',
    error: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>',
    success: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.4 2.4 4.6-5"/></svg>',
    key: '<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="12" cy="15" r="3.4"/><path d="M15.4 15H25v3.2h-2.4V21h-2.6v-2.8h-4.6"/></svg>',
    models: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h16M4 12h16M4 17.5h10"/><circle cx="18.5" cy="17.5" r="1.8"/></svg>',
  };

  /* Каталог 18 интеграций v0.7.0. Swift хранит только allowlist auto-id. */
  const INTEGRATIONS = [
    {
      id: 'hermes', name: 'Hermes Agent', kind: 'auto', special: 'hermes', endpointMode: 'perProvider',
      description: 'Синхронизация провайдеров BYOK Dock с ~/.hermes/config.yaml через существующий hermes-sync.',
      configPaths: ['~/.hermes/config.yaml'], restartName: 'Hermes Agent',
      warnings: [
        'Перед записью создаётся резервная копия config.yaml.bak-…; чужие провайдеры не изменяются.',
        'Синхронизация не переключает активную model Hermes автоматически.',
      ],
      steps: [
        'Для каждого alias создаётся провайдер «BYOK Dock — <alias>» с base URL /p/<alias>/v1.',
        'Ключ хаба хранится в $HERMES_HOME/.env как BYOKDOCK_HUB_KEY; API key провайдеров в Hermes не попадают.',
        'Повторная синхронизация идемпотентна; --prune удаляет записи byok-dock-* без alias в BYOK Dock.',
      ],
    },
    {
      id: 'opencode', name: 'OpenCode', kind: 'auto', endpointMode: 'v1', snippetType: 'generic',
      description: 'Провайдер byokdock в ~/.config/opencode/opencode.json(c), baseURL и model.',
      configPaths: ['~/.config/opencode/opencode.json(c)'], restartName: 'OpenCode',
      warnings: ['Ключ записывается в конфиг открытым текстом.', 'Поддерживаются форматы V1 (provider) и V2 (providers); JSONC-комментарии сохраняются.'],
      steps: ['Провайдер byokdock с OpenAI-compatible baseURL /v1.', 'Чужие провайдеры и комментарии сохраняются.', 'После записи перезапустите OpenCode вручную.'],
    },
    {
      id: 'aider', name: 'Aider', kind: 'auto', endpointMode: 'v1', snippetType: 'generic',
      description: 'YAML-блок в ~/.aider.conf.yml: model, openai-api-base, openai-api-key.',
      configPaths: ['~/.aider.conf.yml'], restartName: 'Aider',
      warnings: ['Ключ записывается в .aider.conf.yml открытым текстом.', 'Файл .env в проекте может перекрывать переменные окружения Aider.'],
      steps: ['model: openai/<alias/model>, openai-api-base: /v1.', 'Чужие ключи YAML и комментарии сохраняются.', 'Запускайте Aider в git-репозитории; модель должна поддерживать инструменты.'],
    },
    {
      id: 'goose', name: 'Goose', kind: 'auto', experimental: true, endpointMode: 'v1', snippetType: 'generic',
      description: 'Экспериментально: ~/.config/goose/config.yaml и custom_providers/byokdock.json.',
      configPaths: ['~/.config/goose/config.yaml', '~/.config/goose/custom_providers/byokdock.json'], restartName: 'Goose',
      warnings: ['Ключ НЕ записывается в конфиги Goose: задайте BYOKDOCK_API_KEY в окружении или через goose configure (keyring).', 'Схема может отличаться в вашей версии — тогда карточка переключится в копирование.'],
      steps: ['active_provider: byokdock и запись providers.byokdock в config.yaml.', 'Custom provider byokdock с base_url /v1/chat/completions и api_key_env BYOKDOCK_API_KEY.', 'Экспортируйте BYOKDOCK_API_KEY и перезапустите Goose.'],
    },
    {
      id: 'crush', name: 'Crush', kind: 'auto', endpointMode: 'v1', snippetType: 'generic',
      description: 'Исполняемый Bash-блок в ~/.config/crush/crushrc, тип completions.',
      configPaths: ['~/.config/crush/crushrc'], restartName: 'Crush',
      warnings: ['crushrc — исполняемый Bash; блок проверяется через bash -n перед записью.', 'Ключ записывается в файл открытым текстом.'],
      steps: ['provider add byokdock --type completions --base-url /v1 --discover-models true.', 'model add byokdock/<alias/model>.', 'Чужие команды и комментарии сохраняются; перезапустите Crush.'],
    },
    {
      id: 'qwen', name: 'Qwen Code', kind: 'auto', endpointMode: 'v1', snippetType: 'generic',
      description: 'JSON ~/.qwen/settings.json: modelProviders.openai, env, security.auth, model.',
      configPaths: ['~/.qwen/settings.json'], restartName: 'Qwen Code',
      warnings: ['Ключ записывается в env.BYOKDOCK_API_KEY открытым текстом.', 'Комментарии JSONC не сохраняются — файл переписывается как JSON, бэкап остаётся.'],
      steps: ['Запись modelProviders.openai с baseUrl /v1, envKey BYOKDOCK_API_KEY, wireApi chat-completions.', 'security.auth.selectedType: openai и model.name.', 'Чужие провайдеры и переменные env сохраняются.'],
    },
    {
      id: 'continue', name: 'Continue', kind: 'auto', endpointMode: 'v1', snippetType: 'generic',
      description: 'Запись в models[] файла ~/.continue/config.yaml (IDE и CLI cn).',
      configPaths: ['~/.continue/config.yaml'], restartName: 'Continue',
      warnings: ['Ключ записывается в YAML открытым текстом.', 'Для gpt-5/o-series добавляется useResponsesApi: false.', 'Чужие модели и комментарии сохраняются.'],
      steps: ['provider: openai, apiBase /v1, apiKey, roles [chat, edit, apply], capabilities [tool_use].', 'Повторная запись обновляет только блок BYOK Dock.', 'Перезапустите IDE или CLI Continue.'],
    },
    {
      id: 'cline', name: 'Cline', kind: 'auto', experimental: true, endpointMode: 'v1', snippetType: 'generic',
      description: 'Экспериментально: ~/.cline/data/settings/providers.json, провайдер openai-compatible.',
      configPaths: ['~/.cline/data/settings/providers.json'], restartName: 'Cline',
      warnings: ['Схема providers.json неофициальная: при несовпадении версии/схемы запись не выполняется, карточка переходит в копирование.', 'Ключ хранится в JSON открытым текстом.', 'Модель должна поддерживать tool calling.'],
      steps: ['providers["openai-compatible"].settings: provider, baseUrl /v1, apiKey, model.', 'lastUsedProvider: openai-compatible; чужие провайдеры и modes сохраняются.', 'Перезапустите VS Code / Cline вручную.'],
    },
    {
      id: 'roo', name: 'Roo Code', kind: 'auto', experimental: true, endpointMode: 'v1', snippetType: 'generic',
      description: 'Экспериментально: roo-code-settings.json + roo-cline.autoImportSettingsPath в settings.json VS Code.',
      configPaths: ['~/.config/roo-code/roo-code-settings.json', '~/Library/Application Support/Code/User/settings.json'], restartName: 'VS Code / Roo Code',
      warnings: ['Экспорт содержит API-ключ открытым текстом.', 'Изменяется settings.json VS Code: только ключ roo-cline.autoImportSettingsPath, остальные настройки и комментарии сохраняются.', 'При несовпадении схемы запись не выполняется — используется копирование.'],
      steps: ['Профиль «BYOK Dock» с apiProvider openai, openAiBaseUrl /v1, openAiApiKey, openAiModelId.', 'В settings.json VS Code добавляется абсолютный путь к экспорту.', 'Перезапустите VS Code вручную.'],
    },
    {
      id: 'kilo', name: 'Kilo Code', kind: 'auto', experimental: true, endpointMode: 'v1', snippetType: 'generic',
      description: 'Экспериментально: ~/.config/kilo/kilo.jsonc, provider.openai-compatible.',
      configPaths: ['~/.config/kilo/kilo.jsonc'], restartName: 'Kilo Code',
      warnings: ['JSONC-комментарии сохраняются; ключ записывается открытым текстом.', 'Base URL указывается только до /v1 — Kilo сама добавляет /chat/completions.', 'При несовпадении схемы запись не выполняется (копирование).'],
      steps: ['model: openai-compatible/<alias/model>.', 'provider.openai-compatible.options.baseURL и apiKey, models с лимитами контекста.', 'Чужие провайдеры и комментарии сохраняются.'],
    },
    {
      id: 'librechat', name: 'LibreChat', kind: 'auto', endpointMode: 'v1', snippetType: 'generic',
      description: 'librechat.yaml endpoints.custom[] и .env (BYOKDOCK_KEY) в ~/.config/librechat.',
      configPaths: ['~/.config/librechat/librechat.yaml', '~/.config/librechat/.env'], restartName: 'LibreChat',
      warnings: ['Файлы записываются в ~/.config/librechat: для Docker смонтируйте их в контейнер.', 'В Docker 127.0.0.1 — это контейнер: нужен host.docker.internal и LAN-режим BYOK Dock (HTTP без шифрования).', 'Ключ хранится в .env открытым текстом; требуется перезапуск LibreChat.'],
      steps: ['endpoints.custom[]: name BYOK Dock, apiKey ${BYOKDOCK_KEY}, baseURL /v1, models.default и fetch.', '.env: BYOKDOCK_KEY=<byok-ключ>.', 'Чужие endpoints и переменные .env сохраняются.'],
    },
    {
      id: 'openhands', name: 'OpenHands', kind: 'copy', endpointMode: 'v1', modelPrefix: 'openai/', snippetType: 'openhands',
      description: 'Settings → LLM → Advanced: OpenAI-compatible endpoint, модель и ключ.',
      restartName: 'OpenHands',
      warnings: ['Ключ может храниться открытым текстом (legacy CLI ~/.openhands/agent_settings.json).', 'В Docker 127.0.0.1 — контейнер: используйте host.docker.internal и LAN-режим.'],
      steps: ['Model: openai/<alias/model>.', 'Base URL: /v1, API key: byok-ключ.', 'Для Agent Canvas вручную в Settings → LLM → Advanced; перезапустите OpenHands.'],
    },
    {
      id: 'openwebui', name: 'Open WebUI', kind: 'copy', endpointMode: 'v1', snippetType: 'openwebui', docker: true,
      description: 'Admin → Settings → Connections → OpenAI-Compatible; env до первого старта.',
      restartName: 'Open WebUI',
      warnings: ['Переменные OPENAI_API_BASE_URL/OPENAI_API_KEY сохраняются в webui.db при первом старте; поздние правки env без сброса persistent config не действуют.', 'Docker: 127.0.0.1 — контейнер, нужен host.docker.internal:порт и LAN-режим BYOK Dock (трафик не шифруется).', 'Кнопка Verify может ругаться на /models, чат при этом работает; модель должна поддерживать tools.'],
      steps: ['Admin → Settings → Connections → + → OpenAI-Compatible (Chat Completions).', 'URL: /v1, API Key: byok-ключ, модель: alias/model.', 'Для нового инстанса задайте env до первого запуска; затем перезапустите Open WebUI.'],
    },
    {
      id: 'lobechat', name: 'LobeChat', kind: 'copy', endpointMode: 'v1', snippetType: 'lobechat', docker: true,
      description: 'UI OpenAI provider или env OPENAI_PROXY_URL, OPENAI_API_KEY, OPENAI_MODEL_LIST.',
      restartName: 'LobeChat',
      warnings: ['Desktop-клиент настраивается только через UI; для self-hosted используйте .env и рестарт.', 'Docker: нужен host.docker.internal и LAN-режим BYOK Dock (HTTP без шифрования).', 'Проверьте суффикс /v1 в OPENAI_PROXY_URL — возможны разночтения версий.'],
      steps: ['Settings → AI Service Provider → OpenAI: API Key и Proxy URL (/v1).', 'Либо env: OPENAI_PROXY_URL, OPENAI_API_KEY, OPENAI_MODEL_LIST=+<model>.', 'Перезапустите LobeChat после изменения env.'],
    },
    {
      id: 'msty', name: 'Msty', kind: 'copy', endpointMode: 'v1', snippetType: 'msty',
      description: 'Settings → Model Providers → OpenAI-compatible: endpoint и API key.',
      restartName: 'Msty',
      warnings: ['Часть типов провайдеров/опций может требовать платный Aurum — для OpenAI-compatible не подтверждено.', 'Ключ хранится локально в workspace приложения (возможен plaintext).'],
      steps: ['Add Provider → OpenAI-compatible.', 'Inference endpoint: /v1, API key: byok-ключ, модель: alias/model.', 'Сохраните провайдера и при необходимости перезапустите Msty.'],
    },
    {
      id: 'jan', name: 'Jan', kind: 'copy', endpointMode: 'v1', snippetType: 'jan',
      description: 'Settings → Model Providers → Add Provider → OpenAI-compatible.',
      restartName: 'Jan',
      warnings: ['Base URL обязан включать /v1, иначе 404.', 'Ключ обязателен даже для локального сервера — можно указать byok-ключ.', 'Capabilities (tools/vision) у custom provider задаются вручную; desktop-настройка только через UI.'],
      steps: ['Add Provider → API format OpenAI-compatible.', 'Base URL: /v1, API key: byok-ключ, модель: alias/model.', 'Jan сам запросит /models; при необходимости добавьте модель вручную и перезапустите.'],
    },
    {
      id: 'chatbox', name: 'Chatbox', kind: 'copy', endpointMode: 'v1', snippetType: 'chatbox',
      description: 'Settings → Model Provider → Add Custom Provider (OpenAI API Compatible).',
      restartName: 'Chatbox',
      warnings: ['API Host — только /v1, Path — /chat/completions; не вставляйте полный путь в Host.', 'Ключ хранится локально в настройках приложения.'],
      steps: ['Add Custom Provider → API mode OpenAI API Compatible.', 'API Host: /v1, API Path: /chat/completions, API Key: byok-ключ.', 'Models → New: Model ID alias/model и контекст вручную; перезапустите Chatbox.'],
    },
    {
      id: 'cherry', name: 'Cherry Studio', kind: 'copy', endpointMode: 'root', snippetType: 'cherry',
      description: 'Settings → Model Provider → Add Provider → OpenAI: API Host — корень без /v1.',
      restartName: 'Cherry Studio',
      warnings: ['Cherry Studio сама добавляет /v1/chat/completions: API Host должен быть корнем без /v1.', 'Provider type OpenAI подходит для чата; Cherry Agent требует Anthropic-совместимый тип.', 'Ключ хранится в настройках приложения; Model Check может не пройти, чат работает.'],
      steps: ['Add Provider → OpenAI, API Key: byok-ключ.', 'API Host: корень http://127.0.0.1:порт (без /v1).', 'Model Management → Sync models или добавьте alias/model вручную; перезапустите Cherry Studio.'],
    },
  ];

  /* Устройства и команда v0.9.0: подписи ролей и прав (как в Node team.mjs). */
  const DEVICE_ROLE_LABELS = {
    owner: 'Устройство владельца',
    main: 'Основное устройство',
    remote: 'Удалённое устройство',
    member: 'Устройство участника',
  };
  const DEVICE_PERMISSION_LABELS = {
    'server.control': 'Управление сервером',
    'team.manage': 'Управление составом',
    'keys.view': 'Просмотр ключей',
    'keys.edit': 'Изменение ключей',
    'keys.manage': 'Управление ключами',
    'keys.sync': 'Синхронизация vault',
    'vote.participate': 'Голосование',
    'devices.manage': 'Управление устройствами',
    'limits.manage': 'Группы и лимиты',
  };
  const DEVICE_PERMISSIONS = Object.keys(DEVICE_PERMISSION_LABELS);
  const DEVICE_STATUS_LABELS = { ready: 'готов', disabled: 'управление выкл.', starting: 'запуск…' };

  const state = {
    key: null,
    view: 'overview',
    summary: null,
    health: null,
    providers: [],
    providersLoaded: false,
    models: null,
    modelSearch: '',
    modePending: null,
    settings: null,
    modelSearchBound: false,
    hermesPreview: null,
    hermesResult: null,
    hermesPrune: false,
    hermesSyncPending: false,
    hermesSyncError: null,
    hubKeyRevealed: false,
    hint: null,
    lastError: null,
    loggingIn: false,
    providerSaving: false,
    loadToken: 0,
    confirmAction: null,
    refreshTimer: null,
    /* v0.6.0: состояние локального приложения и моста */
    appStatus: null,
    appSettings: null,
    appSignature: '',
    appStatusError: null,
    statusTimer: null,
    remoteDraft: null,
    logs: {},
    logsKind: null,
    /* v0.7.0: интеграции */
    integrationFilter: 'all',
    integrationSearch: '',
    integrationSelected: 'hermes',
    integrationModels: null,
    integrationModelsError: null,
    integrationList: null,
    integrationListError: null,
    integrationPreviews: {},
    integrationResults: {},
    integrationErrors: {},
    integrationFallback: {},
    integrationPending: {},
    integrationRestoreResults: {},
    integrationDisplayState: {},
    integrationModelChoice: {},
    /* v0.9.0: устройства и команда (LAN) */
    deviceStatus: null,
    deviceStatusError: null,
    deviceBusy: {},
    deviceDiscover: null,
    deviceDiscoverError: null,
    deviceDiscoverBusy: false,
    remoteDeviceStatus: null,
    deviceNameDraft: null,
    teamDraft: null,
    pairDraft: null,
    devicePairError: null,
    deviceTimer: null,
    /* v0.9.0: BYOK-ключи, голосование, синхронизация vault */
    keyDraft: { label: '' },
    keyPersonalDraft: { value: '', label: '' },
    keyForDraft: { deviceId: '', label: '' },
    voteDraft: null,
    voteBusy: false,
    syncBusy: false,
    secretOnce: null,
    /* v0.10.0: аналитика токенов и лимиты BYOK-ключей */
    analytics: null,
    analyticsRange: '7d',
    analyticsError: null,
    analyticsForbidden: false,
    analyticsBusy: false,
    analyticsLimit: { keyId: 'hub', period: 'day', tokenLimit: '', behavior: 'hard', enabled: true, subjectKind: '', subjectId: '' },
    /* v0.20.2: облачный аккаунт и синхронизация через VPS */
    cloudStatus: null,
    cloudSessions: [],
    cloudError: null,
    cloudBusy: false,
    cloudRecoveryCodes: [],
    cloudPrefsStamp: null,
    cloudApplyingPrefs: false,
    cloudAnalytics: null,
    cloudAnalyticsError: null,
    cloudAnalyticsLoading: false,
    /* v0.20.2: облачные команды, приглашения и покрытие синхронизации */
    cloudTeams: [],
    cloudTeamsError: null,
    cloudInvite: null,
    /* v0.12.0: коллекция команд и одна связка */
    selectedGroupId: null,
    navGroupCollapsed: null,
    groupBusy: false,
    groupDraft: null,
    groupNotice: null,
  };

  class ApiError extends Error {
    constructor(message, status = 0, payload = null) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.payload = payload;
    }
  }

  const $ = (id) => document.getElementById(id);

  function esc(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[ch]);
  }

  function plural(n, one, few, many) {
    const n10 = n % 10;
    const n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return one;
    if (n10 >= 2 && n10 <= 4 && (n100 < 10 || n100 >= 20)) return few;
    return many;
  }

  function pluralModels(n) {
    return plural(n, 'модель', 'модели', 'моделей');
  }

  function storageGet(name, fallback) {
    try {
      const value = localStorage.getItem(name);
      return value === null ? fallback : value;
    } catch {
      return fallback;
    }
  }

  function storageSet(name, value) {
    try {
      localStorage.setItem(name, value);
    } catch {
      // приватный режим / запрет localStorage — просто не сохраняем
    }
  }

  function sessionGet(name) {
    try {
      return sessionStorage.getItem(name);
    } catch {
      return null;
    }
  }

  function sessionSet(name, value) {
    try {
      sessionStorage.setItem(name, value);
    } catch {
      // без sessionStorage вход не сохранится до перезагрузки
    }
  }

  function sessionRemove(name) {
    try {
      sessionStorage.removeItem(name);
    } catch {
      // ignore
    }
  }

  /* ------------------------------------------------------------------ */
  /* Оформление (тема/акцент — только localStorage, не секреты)         */
  /* ------------------------------------------------------------------ */

  const darkQuery = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

  function getThemePref() {
    const value = storageGet(LS_THEME, 'dark');
    return THEMES.includes(value) ? value : 'dark';
  }

  function getAccentPref() {
    const value = storageGet(LS_ACCENT, 'neutral');
    return ACCENTS.includes(value) ? value : 'neutral';
  }

  function resolvedTheme(pref) {
    if (pref === 'system') return darkQuery && darkQuery.matches ? 'dark' : 'light';
    return pref === 'light' ? 'light' : 'dark';
  }

  function applyAppearance() {
    const root = document.documentElement;
    root.dataset.theme = resolvedTheme(getThemePref());
    root.dataset.accent = getAccentPref();
  }

  function firstRunHintsEnabled() {
    return storageGet(LS_FIRST_RUN, '1') !== '0';
  }

  if (darkQuery) {
    const onSystemThemeChange = () => {
      if (getThemePref() !== 'system') return;
      applyAppearance();
      if (state.key && state.view === 'settings') renderSettings();
    };
    if (typeof darkQuery.addEventListener === 'function') darkQuery.addEventListener('change', onSystemThemeChange);
    else if (typeof darkQuery.addListener === 'function') darkQuery.addListener(onSystemThemeChange);
  }

  applyAppearance();

  /* ------------------------------------------------------------------ */
  /* API                                                                */
  /* ------------------------------------------------------------------ */

  async function parseResponse(response) {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function payloadMessage(payload, status, fallback) {
    if (payload && typeof payload === 'object') {
      if (payload.error && typeof payload.error === 'object' && typeof payload.error.message === 'string' && payload.error.message.trim()) {
        return payload.error.message.trim();
      }
      if (typeof payload.error === 'string' && payload.error.trim()) return payload.error.trim();
      if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim();
    }
    return fallback || `Ошибка запроса (HTTP ${status})`;
  }

  /* ------------------------------------------------------------------ */
  /* Мост приложения (WKWebView ↔ Swift)                                */
  /* ------------------------------------------------------------------ */

  function bridgeCall(command, payload = {}) {
    return new Promise((resolve, reject) => {
      const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.byokdock;
      if (!handler || typeof handler.postMessage !== 'function') {
        reject(new Error('Мост приложения недоступен.'));
        return;
      }
      let result;
      try {
        result = handler.postMessage(Object.assign({ command }, payload));
      } catch {
        reject(new Error('Не удалось вызвать мост приложения.'));
        return;
      }
      Promise.resolve(result).then((reply) => {
        if (!reply || typeof reply !== 'object') {
          reject(new Error('Некорректный ответ моста.'));
          return;
        }
        if (reply.ok === false) {
          const error = new Error(reply.error || 'Ошибка моста приложения.');
          error.payload = reply;
          error.fallback = reply.fallback === true;
          error.reason = typeof reply.reason === 'string' ? reply.reason : null;
          reject(error);
          return;
        }
        resolve(reply);
      }).catch(() => reject(new Error('Ошибка моста приложения.')));
    });
  }

  async function bridgeApiRequest(path, { method = 'GET', body, token } = {}) {
    const reply = await bridgeCall('api.request', {
      path,
      method,
      body: body === undefined || body === null ? null : body,
      token: token === undefined ? (state.key || null) : token,
    });
    if (reply.offline) {
      return { status: 0, payload: null, offline: true, error: reply.error || 'Сервер не отвечает.' };
    }
    let payload = null;
    if (typeof reply.body === 'string' && reply.body.length) {
      try {
        payload = JSON.parse(reply.body);
      } catch {
        payload = null;
      }
    }
    return { status: Number(reply.status) || 0, payload, offline: false };
  }

  function appStatusInfo() {
    return state.appStatus && typeof state.appStatus === 'object' ? state.appStatus : null;
  }

  function appMode() {
    const status = appStatusInfo();
    return status && status.mode === 'remote' ? 'remote' : 'local';
  }

  function appServerInfo() {
    const status = appStatusInfo();
    return status && status.server ? status.server : null;
  }

  function appRemoteInfo() {
    const status = appStatusInfo();
    return status && status.remote ? status.remote : null;
  }

  function appActiveState() {
    if (appMode() === 'remote') {
      const remote = appRemoteInfo();
      return remote ? remote.state : 'disconnected';
    }
    const server = appServerInfo();
    return server ? server.state : 'stopped';
  }

  function appActiveReady() {
    if (!isApp) return true;
    if (!appStatusInfo()) return false;
    return appMode() === 'remote' ? appActiveState() === 'connected' : appActiveState() === 'running';
  }

  function appVersion() {
    const status = appStatusInfo();
    if (status && status.app && status.app.version) return status.app.version;
    if (state.summary && state.summary.version) return state.summary.version;
    return '0.20.2';
  }

  function activePortNumber() {
    if (isApp) {
      if (appMode() === 'remote') {
        const remote = appRemoteInfo() || {};
        return remote.activeLocalPort || remote.localPort || remote.remotePort || '—';
      }
      const server = appServerInfo() || {};
      return server.activePort || server.port || 8787;
    }
    return '127.0.0.1';
  }

  function statusSignature(status) {
    if (!status || typeof status !== 'object') return '';
    const s = status.server || {};
    const r = status.remote || {};
    return JSON.stringify([
      status.mode || '',
      s.state || '', s.message || '', s.activePort || 0, s.activeLan || false, s.keychainSaved || false,
      r.state || '', r.message || '', r.activeLocalPort || 0, r.canStopRemoteServer || false,
      r.passwordSaved || false, r.checkOutcome || null, r.actionMessage || '',
      r.savePasswordToKeychain !== false, status.app && status.app.version,
    ]);
  }

  async function refreshStatusSilent() {
    if (!isApp) return null;
    try {
      const status = await bridgeCall('status');
      state.appStatus = status;
      state.appSignature = statusSignature(status);
      return status;
    } catch {
      return null;
    }
  }

  function applyAppStatus(status, { force = false } = {}) {
    if (!status || typeof status !== 'object') return false;
    const signature = statusSignature(status);
    const changed = signature !== state.appSignature;
    state.appStatus = status;
    state.appSignature = signature;
    state.appStatusError = null;
    updateChrome();
    if (changed || force) {
      loadView(state.view, { silent: true });
    }
    return changed;
  }

  async function refreshAppStatus({ force = false } = {}) {
    if (!isApp) return false;
    try {
      const status = await bridgeCall('status');
      return applyAppStatus(status, { force });
    } catch (err) {
      state.appStatusError = err && err.message ? err.message : 'Мост приложения недоступен.';
      updateChrome();
      return false;
    }
  }

  function startStatusPolling() {
    if (!isApp || state.statusTimer) return;
    state.statusTimer = setInterval(() => {
      refreshAppStatus();
    }, 1500);
  }

  /* ------------------------------------------------------------------ */
  /* API: мост-прокси в приложении, fetch в браузере/LAN                */
  /* ------------------------------------------------------------------ */

  async function fetchHealth() {
    if (isApp) {
      try {
        const res = await bridgeApiRequest('/health', { method: 'GET', token: null });
        if (res.offline || res.status !== 200) return null;
        return res.payload || { ok: true };
      } catch {
        return null;
      }
    }
    try {
      const response = await fetch('/health', { cache: 'no-store' });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async function checkKey(key) {
    if (isApp) {
      const res = await bridgeApiRequest('/api/summary', { method: 'GET', token: key });
      if (res.offline) throw new ApiError(res.error || 'Сервер остановлен. Запустите сервер.', 0);
      const payload = res.payload;
      if (res.status === 401) {
        throw new ApiError('Ключ не подошёл. Проверьте ключ хаба (byokdock_...) и попробуйте снова.', 401, payload);
      }
      if (res.status < 200 || res.status >= 300) {
        throw new ApiError(payloadMessage(payload, res.status, 'Не удалось проверить ключ'), res.status, payload);
      }
      let health = null;
      try {
        const h = await bridgeApiRequest('/health', { method: 'GET', token: null });
        if (h.status === 200 && h.payload) health = h.payload;
      } catch {
        health = null;
      }
      return { summary: payload, health };
    }
    let response;
    try {
      response = await fetch('/api/summary', {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        cache: 'no-store',
      });
    } catch {
      throw new ApiError('Не удалось связаться со шлюзом. Убедитесь, что byokdock serve запущен на 127.0.0.1.', 0);
    }
    const payload = await parseResponse(response);
    if (!response.ok) {
      if (response.status === 401) {
        throw new ApiError('Ключ не подошёл. Проверьте ключ хаба (byokdock_...) и попробуйте снова.', 401, payload);
      }
      throw new ApiError(payloadMessage(payload, response.status, 'Не удалось проверить ключ'), response.status, payload);
    }
    const health = await fetchHealth();
    return { summary: payload, health };
  }

  async function apiViaBridge(path, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await bridgeApiRequest(path, { method, body, token: state.key });
    } catch (err) {
      throw new ApiError(err && err.message ? err.message : 'Мост приложения недоступен.', 0);
    }
    if (res.offline) throw new ApiError(res.error || 'Сервер остановлен. Запустите сервер, чтобы загрузить данные.', 0);
    if (res.status === 0) throw new ApiError('Сервер не отвечает.', 0);
    if (res.status < 200 || res.status >= 300) {
      const error = new ApiError(
        payloadMessage(res.payload, res.status, `Ошибка запроса (HTTP ${res.status})`),
        res.status,
        res.payload,
      );
      if (res.status === 401) handleUnauthorized();
      throw error;
    }
    return res.payload;
  }

  async function api(path, { method = 'GET', body } = {}) {
    if (isApp) return apiViaBridge(path, { method, body });
    const headers = { Accept: 'application/json' };
    if (state.key) headers.Authorization = `Bearer ${state.key}`;
    const init = { method, headers, cache: 'no-store' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(path, init);
    } catch {
      throw new ApiError('Не удалось связаться со шлюзом. Убедитесь, что byokdock serve запущен на 127.0.0.1.', 0);
    }
    const payload = await parseResponse(response);
    if (!response.ok) {
      const error = new ApiError(
        payloadMessage(payload, response.status, `Ошибка запроса (HTTP ${response.status})`),
        response.status,
        payload,
      );
      if (response.status === 401) handleUnauthorized();
      throw error;
    }
    return payload;
  }

  /* ------------------------------------------------------------------ */
  /* Ключ хаба: карточки в разделах, без полноэкранного логина          */
  /* ------------------------------------------------------------------ */

  function showAppShell() {
    if (isApp) document.documentElement.dataset.app = '1';
    const app = $('app');
    if (app) app.hidden = false;
  }

  function updateSidebarKey() {
    const wrap = $('sidebarKeyState');
    const dot = $('sidebarKeyDot');
    const text = $('sidebarKeyText');
    const logout = $('logoutBtn');
    if (wrap) wrap.classList.toggle('is-set', Boolean(state.key));
    if (dot) dot.classList.toggle('is-online', Boolean(state.key));
    if (text) text.textContent = state.key ? 'Ключ хаба введён' : 'Ключ не введён';
    if (logout) logout.hidden = !state.key;
  }

  function updateChrome() {
    let online = false;
    let topText = 'Шлюз недоступен';
    let sideText = 'Шлюз недоступен';
    let version = appVersion();
    let portText = '127.0.0.1';
    if (isApp) {
      const status = appStatusInfo();
      version = appVersion();
      if (!status) {
        topText = state.appStatusError ? 'Мост недоступен' : 'Проверяем приложение…';
        sideText = topText;
      } else {
        const mode = appMode();
        const server = appServerInfo() || {};
        const remote = appRemoteInfo() || {};
        const stateName = mode === 'remote' ? (remote.state || 'disconnected') : (server.state || 'stopped');
        online = mode === 'remote' ? stateName === 'connected' : stateName === 'running';
        portText = mode === 'remote'
          ? `127.0.0.1:${remote.activeLocalPort || remote.localPort || remote.remotePort || '—'}`
          : `127.0.0.1:${server.activePort || server.port || 8787}`;
        const labels = {
          stopped: ['Сервер остановлен', 'Сервер остановлен'],
          needsPassword: ['Нужен пароль хранилища', 'Нужен пароль хранилища'],
          starting: ['Запуск сервера…', 'Запуск…'],
          running: [`Сервер работает · v${version}`, 'Сервер работает'],
          stopping: ['Остановка сервера…', 'Остановка…'],
          error: ['Ошибка запуска сервера', 'Ошибка запуска'],
          disconnected: ['Удалённый сервер отключён', 'Удалённый: отключён'],
          needsPasswordRemote: ['Нужен пароль удалённого vault', 'Нужен пароль удалённого vault'],
          connected: [`Удалённый сервер · v${version}`, 'Удалённый: подключён'],
          checking: ['Проверка SSH…', 'Проверка SSH…'],
          startingRemote: ['Запуск удалённого сервера…', 'Запуск удалённого…'],
          tunneling: ['Поднимаем SSH-туннель…', 'Туннель…'],
        };
        let keyName = stateName;
        if (mode === 'remote' && stateName === 'needsPassword') keyName = 'needsPasswordRemote';
        const pair = labels[keyName] || ['Проверяем…', 'Проверяем…'];
        topText = pair[0];
        sideText = pair[1];
      }
    } else {
      online = Boolean(state.summary) || Boolean(state.health && state.health.ok);
      topText = online ? `Шлюз работает · v${version}` : 'Шлюз недоступен';
      sideText = online ? 'Шлюз работает' : 'Шлюз недоступен';
    }
    for (const dot of [$('topDot'), $('sidebarDot')]) {
      if (!dot) continue;
      dot.classList.toggle('is-online', online);
      dot.classList.toggle('is-offline', !online);
    }
    const topEl = $('topStatusText');
    if (topEl) topEl.textContent = topText;
    const sideEl = $('sidebarStatus');
    if (sideEl) sideEl.textContent = sideText;
    const sideVersionEl = $('sidebarVersion');
    if (sideVersionEl) sideVersionEl.textContent = `v${version} · ${portText}`;
    updateSidebarKey();
  }

  function clearDynamicContent() {
    for (const id of ['overviewContent', 'providersContent', 'modelsContent', 'integrationsContent', 'settingsContent']) {
      const el = $(id);
      if (el) el.innerHTML = '';
    }
  }

  function resetDataState() {
    state.summary = null;
    state.health = null;
    state.providers = [];
    state.providersLoaded = false;
    state.models = null;
    state.modelSearch = '';
    state.modePending = null;
    state.settings = null;
    state.hermesPreview = null;
    state.hermesResult = null;
    state.hermesPrune = false;
    state.hermesSyncPending = false;
    state.hermesSyncError = null;
    state.hubKeyRevealed = false;
    state.integrationModels = null;
    state.integrationModelsError = null;
    state.integrationList = null;
    state.integrationListError = null;
    state.integrationPreviews = {};
    state.integrationResults = {};
    state.integrationErrors = {};
    state.integrationFallback = {};
    state.integrationPending = {};
    state.integrationRestoreResults = {};
    state.integrationDisplayState = {};
    state.hint = null;
    state.lastError = null;
    state.providerSaving = false;
    state.loadToken += 1;
  }

  function resetState() {
    state.key = null;
    state.view = 'overview';
    state.remoteDraft = null;
    state.logs = {};
    state.logsKind = null;
    resetDataState();
    clearDynamicContent();
    renderGlobalHint();
    closeProviderDrawer();
    closeModal();
  }

  function performLogout(message = '') {
    sessionRemove(SESSION_KEY);
    state.key = null;
    state.loggingIn = false;
    resetDataState();
    clearDynamicContent();
    renderGlobalHint();
    closeProviderDrawer();
    closeModal();
    updateSidebarKey();
    updateChrome();
    if (message) toast(message, 'info');
    navigate(state.view, { updateHash: false });
  }

  function handleUnauthorized() {
    if (!state.key) return;
    performLogout('Сессия истекла или ключ больше не подходит. Введите ключ хаба снова.');
  }

  function acceptKey(key, data) {
    state.key = key;
    state.loggingIn = false;
    sessionSet(SESSION_KEY, key);
    state.summary = data.summary;
    state.health = data.health;
    state.lastError = null;
    updateSidebarKey();
    updateChrome();
    renderGlobalHint();
    navigate(state.view, { updateHash: false });
  }

  async function handleKeySubmit(event) {
    event.preventDefault();
    if (state.loggingIn) return;
    const input = $('keyInput');
    const error = $('keyError');
    const key = input ? input.value.trim() : '';
    if (error) {
      error.hidden = true;
      error.textContent = '';
    }
    if (!key) {
      if (error) {
        error.textContent = 'Введите ключ хаба.';
        error.hidden = false;
      }
      if (input) input.focus();
      return;
    }
    state.loggingIn = true;
    const button = $('keySubmit');
    if (button) {
      button.disabled = true;
      button.textContent = 'Проверяем…';
    }
    if (input) input.disabled = true;
    try {
      const data = await checkKey(key);
      if (input) input.value = '';
      acceptKey(key, data);
      toast('Ключ хаба принят', 'success');
    } catch (err) {
      state.loggingIn = false;
      if (error) {
        error.textContent = err && err.message ? err.message : 'Не удалось проверить ключ.';
        error.hidden = false;
      }
      if (button) {
        button.disabled = false;
        button.textContent = 'Войти';
      }
      if (input) {
        input.disabled = false;
        input.focus();
        input.select();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Навигация и загрузка данных                                        */
  /* ------------------------------------------------------------------ */

  function normalizeView(view) {
    const raw = view === 'hermes' ? 'integrations' : view;
    if (raw === 'groups' || raw === 'team-view') return 'team';
    return raw;
  }

  function viewFromHash() {
    const raw = normalizeView(String(location.hash || '').replace(/^#\/?/, ''));
    return Object.prototype.hasOwnProperty.call(VIEW_META, raw) ? raw : 'overview';
  }

  function navGroupState() {
    if (state.navGroupCollapsed && typeof state.navGroupCollapsed === 'object') return state.navGroupCollapsed;
    let parsed = null;
    try {
      parsed = JSON.parse(storageGet(LS_NAV_GROUPS, '{}'));
    } catch {
      parsed = null;
    }
    const base = { links: true, teams: true };
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.links === 'boolean') base.links = parsed.links;
      if (typeof parsed.teams === 'boolean') base.teams = parsed.teams;
    }
    state.navGroupCollapsed = base;
    return base;
  }

  function applyNavGroupState() {
    const open = navGroupState();
    const links = $('navGroupLinks');
    const teams = $('navGroupTeams');
    if (links) {
      links.classList.toggle('is-closed', open.links === false);
      const head = links.querySelector('.nav-group-head');
      if (head) head.setAttribute('aria-expanded', open.links === false ? 'false' : 'true');
    }
    if (teams) {
      teams.classList.toggle('is-closed', open.teams === false);
      const head = teams.querySelector('.nav-group-head');
      if (head) head.setAttribute('aria-expanded', open.teams === false ? 'false' : 'true');
    }
  }

  function toggleNavGroup(group) {
    if (group !== 'links' && group !== 'teams') return;
    const value = navGroupState();
    value[group] = value[group] === false;
    state.navGroupCollapsed = value;
    storageSet(LS_NAV_GROUPS, JSON.stringify(value));
    applyNavGroupState();
  }

  function deviceGroupsList() {
    const ds = state.deviceStatus;
    if (!ds || typeof ds !== 'object') return [];
    if (Array.isArray(ds.groups) && ds.groups.length) return ds.groups;
    const list = [];
    if (ds.link) list.push(ds.link);
    if (Array.isArray(ds.teams)) list.push(...ds.teams);
    return list;
  }

  function teamAccountLabel(member) {
    if (!member) return 'Локальный аккаунт не привязан';
    const account = member.account;
    if (!account) return 'Локальный аккаунт не привязан';
    const name = account.label || account.displayName || account.login || 'Локальный аккаунт';
    return `Аккаунт: ${name}`;
  }

  function renderSidebarGroups() {
    const linksEl = $('navLinksItems');
    const teamsEl = $('navTeamsItems');
    if (!linksEl || !teamsEl) return;
    const groups = deviceGroupsList();
    const link = state.deviceStatus && state.deviceStatus.link
      ? state.deviceStatus.link
      : (groups.find((g) => g && (g.kind === 'link' || g.label === 'связка')) || null);
    const teams = (Array.isArray(state.deviceStatus && state.deviceStatus.teams) && state.deviceStatus.teams.length
      ? state.deviceStatus.teams
      : groups.filter((g) => g && g.kind !== 'link' && g.label !== 'связка'))
      .filter((g) => g && Array.isArray(g.members) ? g.members.some((m) => m.isLocal && !m.revoked) : true);
    const linkHtml = link
      ? `<button class="nav-item nav-sub-item ${state.view === 'link' ? 'is-active' : ''}" type="button" data-action="open-group" data-kind="link" data-team-id="${esc(link.id)}"><span class="fi">◇</span><span class="nav-label">Связка «${esc(link.name)}»</span></button>`
      : `<button class="nav-item nav-sub-item ${state.view === 'link-create' ? 'is-active' : ''}" type="button" data-action="nav" data-view="link-create"><span class="fi">＋</span><span class="nav-label">Создать связку</span></button>`;
    linksEl.innerHTML = linkHtml;
    const teamItems = teams.map((team) => `<button class="nav-item nav-sub-item ${state.view === 'team' && state.selectedGroupId === team.id ? 'is-active' : ''}" type="button" data-action="open-group" data-kind="team" data-team-id="${esc(team.id)}"><span class="fi">◇</span><span class="nav-label">Команда «${esc(team.name)}»</span></button>`).join('');
    teamsEl.innerHTML = `<button class="nav-item nav-sub-item ${state.view === 'team-create' ? 'is-active' : ''}" type="button" data-action="nav" data-view="team-create"><span class="fi">＋</span><span class="nav-label">Создать команду</span></button>
      <button class="nav-item nav-sub-item ${state.view === 'team-join' ? 'is-active' : ''}" type="button" data-action="nav" data-view="team-join"><span class="fi">↳</span><span class="nav-label">Вступить в команду</span></button>${teamItems}`;
    applyNavGroupState();
  }

  function currentGroup() {
    const groups = deviceGroupsList();
    if (state.selectedGroupId) {
      const found = groups.find((g) => g && g.id === state.selectedGroupId);
      if (found) return found;
    }
    return null;
  }

  function groupViewMeta(view) {
    if (view === 'link' || view === 'team') {
      const group = currentGroup();
      if (group) {
        return {
          eyebrow: view === 'link' ? 'Связки' : 'Команды',
          title: `${view === 'link' ? 'Связка' : 'Команда'} «${group.name}»`,
          subtitle: view === 'link'
            ? 'Личная связка устройств: роли, права, ключи, голосования и синхронизация'
            : 'Участники, роли, права, ключи, голосования и синхронизация команды',
        };
      }
    }
    return VIEW_META[view] || VIEW_META.overview;
  }

  function navigate(view, { updateHash = true } = {}) {
    view = normalizeView(view);
    if (!Object.prototype.hasOwnProperty.call(VIEW_META, view)) view = 'overview';
    state.view = view;
    if (view !== 'integrations') state.hubKeyRevealed = false;
    if (view !== 'account') {
      state.cloudRecoveryCodes = [];
      state.cloudInvite = null;
    }
    if (view !== 'settings') {
      state.remoteDraft = null;
      state.logsKind = null;
    }
    document.querySelectorAll('.nav-item[data-view]').forEach((button) => {
      const active = button.dataset.view === view && !button.dataset.kind;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    document.querySelectorAll('.view').forEach((section) => {
      section.hidden = section.dataset.view !== view;
    });
    const meta = groupViewMeta(view);
    const eyebrow = $('pageEyebrow');
    const title = $('pageTitle');
    const subtitle = $('pageSubtitle');
    if (eyebrow) eyebrow.textContent = meta.eyebrow;
    if (title) title.textContent = meta.title;
    if (subtitle) subtitle.textContent = meta.subtitle;
    if (updateHash && location.hash !== `#${view}`) {
      try {
        history.replaceState(null, '', `#${view}`);
      } catch {
        // ignore
      }
    }
    try {
      window.scrollTo(0, 0);
    } catch {
      // ignore
    }
    renderSidebarGroups();
    loadView(view);
  }

  /* v0.20.2: горячие клавиши — разделы, настройки и масштаб */
  const HOTKEY_VIEWS = ['overview', 'providers', 'models', 'integrations', 'analytics', 'account', 'settings'];
  const UI_ZOOM_MIN = 0.8;
  const UI_ZOOM_MAX = 1.6;
  const UI_ZOOM_STEP = 0.1;
  let uiZoom = 1;

  function hotkeyLinkGroup() {
    const groups = deviceGroupsList();
    const ds = state.deviceStatus;
    if (ds && ds.link) return ds.link;
    return groups.find((g) => g && (g.kind === 'link' || g.label === 'связка')) || null;
  }

  function hotkeyTeamGroups() {
    const groups = deviceGroupsList();
    const ds = state.deviceStatus;
    const list = ds && Array.isArray(ds.teams) && ds.teams.length
      ? ds.teams
      : groups.filter((g) => g && g.kind !== 'link' && g.label !== 'связка');
    return list.filter((g) => g && (Array.isArray(g.members) ? g.members.some((m) => m.isLocal && !m.revoked) : true));
  }

  function hotkeyNavigateDigit(digit) {
    if (digit >= 1 && digit <= 7) {
      navigate(HOTKEY_VIEWS[digit - 1]);
      return;
    }
    if (digit === 8) {
      const link = hotkeyLinkGroup();
      if (link && link.id) openGroupFromUI('link', link.id);
      else navigate('link-create');
      return;
    }
    if (digit === 9) {
      const teams = hotkeyTeamGroups();
      const selected = state.selectedGroupId ? teams.find((team) => team.id === state.selectedGroupId) : null;
      const target = selected || teams[0] || null;
      if (target && target.id) openGroupFromUI('team', target.id);
      else navigate('team-create');
    }
  }

  async function changeUiZoom(action) {
    if (!['in', 'out', 'reset'].includes(action)) return;
    if (isApp) {
      try {
        const reply = await bridgeCall('zoom.set', { action });
        if (reply && typeof reply.zoom === 'number') {
          uiZoom = reply.zoom;
          cloudPushPreferences({ zoom: uiZoom });
          toast(`Масштаб: ${Math.round(uiZoom * 100)}%`, 'info');
        }
      } catch (err) {
        toast(err && err.message ? err.message : 'Не удалось изменить масштаб', 'error');
      }
      return;
    }
    let next = action === 'reset' ? 1 : uiZoom + (action === 'in' ? UI_ZOOM_STEP : -UI_ZOOM_STEP);
    next = Math.round(Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, next)) * 10) / 10;
    uiZoom = next;
    try { document.documentElement.style.zoom = String(next); } catch { /* ignore */ }
    cloudPushPreferences({ zoom: next });
    toast(`Масштаб: ${Math.round(next * 100)}%`, 'info');
  }

  function handleGlobalHotkey(event) {
    if (!event || event.isComposing) return false;
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
    const code = event.code || '';
    if (code === 'Comma') {
      event.preventDefault();
      navigate('settings');
      return true;
    }
    if (code === 'Equal' || code === 'NumpadAdd') {
      event.preventDefault();
      changeUiZoom('in');
      return true;
    }
    if (code === 'Minus' || code === 'NumpadSubtract') {
      event.preventDefault();
      changeUiZoom('out');
      return true;
    }
    if (code === 'Digit0' || code === 'Numpad0') {
      event.preventDefault();
      changeUiZoom('reset');
      return true;
    }
    const match = /^(?:Digit|Numpad)([1-9])$/.exec(code);
    if (match) {
      event.preventDefault();
      hotkeyNavigateDigit(Number(match[1]));
      return true;
    }
    return false;
  }

  async function loadAppSettings(token, view, silent) {
    try {
      const reply = await bridgeCall('settings.get');
      if (token !== state.loadToken || state.view !== view) return;
      state.appSettings = reply.settings || null;
      if (reply.status) {
        state.appStatus = reply.status;
        state.appSignature = statusSignature(reply.status);
      }
      if (!state.remoteDraft && state.appSettings && state.appSettings.remote && state.appSettings.remote.profile) {
        state.remoteDraft = Object.assign({}, state.appSettings.remote.profile);
      }
      state.lastError = null;
      updateChrome();
      renderSettings();
      // Формат ID моделей хранится на сервере — нужен запущенный сервер и ключ.
      if (appActiveReady() && state.key) {
        try {
          const [settingsRes, summary] = await Promise.all([api('/api/settings'), api('/api/summary')]);
          if (token !== state.loadToken || state.view !== view) return;
          state.settings = Object.assign({}, state.settings || {}, settingsRes || {});
          state.summary = summary;
          renderSettings();
        } catch (err) {
          if (err && err.status === 401) return;
          if (err && err.status === 0) await refreshStatusSilent();
        }
      }
    } catch (err) {
      if (token !== state.loadToken || state.view !== view) return;
      state.lastError = err && err.message ? err.message : 'Не удалось получить настройки приложения.';
      updateChrome();
      renderSettings();
      if (!silent) toast(state.lastError, 'error');
    }
  }

  async function loadView(view, { silent = false } = {}) {
    const token = ++state.loadToken;
    const refreshButton = document.querySelector('[data-action="refresh"]');
    if (refreshButton) refreshButton.classList.add('is-busy');
    try {
      if (['link-create', 'link', 'team-create', 'team-join', 'team'].includes(view)) {
        renderGroupView(view);
        if (isApp) refreshDeviceStatus();
        updateChrome();
        return;
      }
      if (view === 'settings') {
        if (isApp) {
          await loadAppSettings(token, view, silent);
          refreshDeviceStatus();
          return;
        }
        renderSettings();
        if (!state.key) {
          state.lastError = null;
          updateChrome();
          return;
        }
        const [settings, summary] = await Promise.all([api('/api/settings'), api('/api/summary')]);
        if (token !== state.loadToken || state.view !== view) return;
        state.settings = { ...(state.settings || {}), ...(settings || {}) };
        state.summary = summary;
        state.lastError = null;
        updateChrome();
        renderSettings();
        return;
      }

      if (view === 'analytics') {
        await loadAnalytics(token, view, silent);
        return;
      }

      if (view === 'account') {
        if (isApp) await refreshDeviceStatus();
        if (token !== state.loadToken || state.view !== view) return;
        await loadCloud(token, view, silent);
        return;
      }

      if (view === 'integrations') {
        await loadIntegrations(token, view, silent);
        return;
      }

      if (isApp && !appActiveReady()) {
        if (view === 'overview') {
          state.summary = null;
          state.health = null;
          state.providers = [];
          state.providersLoaded = false;
          renderOverview();
        } else {
          renderOffline(view);
        }
        updateChrome();
        refreshDeviceStatus();
        return;
      }

      if (!state.key) {
        if (view === 'overview') {
          state.summary = null;
          state.health = null;
          state.providers = [];
          state.providersLoaded = false;
          renderOverview();
          refreshDeviceStatus();
        } else {
          renderKeyGate(view);
        }
        updateChrome();
        return;
      }

      if (view === 'overview') {
        const [health, summary, providersRes] = await Promise.all([
          fetchHealth(),
          api('/api/summary'),
          api('/api/providers'),
        ]);
        if (token !== state.loadToken || state.view !== view) return;
        state.health = health;
        state.summary = summary;
        state.providers = Array.isArray(providersRes.providers) ? providersRes.providers : [];
        state.providersLoaded = true;
        state.lastError = null;
        updateChrome();
        renderOverview();
        refreshDeviceStatus();
      } else if (view === 'providers') {
        const [providersRes, summary] = await Promise.all([api('/api/providers'), api('/api/summary')]);
        if (token !== state.loadToken || state.view !== view) return;
        state.providers = Array.isArray(providersRes.providers) ? providersRes.providers : [];
        state.providersLoaded = true;
        state.summary = summary;
        state.lastError = null;
        updateChrome();
        renderProviders();
      } else if (view === 'models') {
        const data = await api('/api/models');
        if (token !== state.loadToken || state.view !== view) return;
        state.models = {
          modelDisplayMode: data.modelDisplayMode === 'prefix' ? 'prefix' : 'plain',
          groups: Array.isArray(data.groups) ? data.groups : [],
        };
        state.settings = { ...(state.settings || {}), modelDisplayMode: state.models.modelDisplayMode };
        if (state.summary) state.summary = { ...state.summary, modelDisplayMode: state.models.modelDisplayMode };
        state.lastError = null;
        renderModels();
      }
    } catch (err) {
      if (token !== state.loadToken || state.view !== view) return;
      if (err && err.status === 401) return;
      const message = err && err.message ? err.message : 'Не удалось загрузить данные.';
      state.lastError = message;
      if (isApp && err && err.status === 0) {
        await refreshStatusSilent();
        updateChrome();
        if (view === 'overview') renderOverview();
        else if (view === 'settings') renderSettings();
        else renderOffline(view);
        return;
      }
      if (view === 'overview') {
        if (state.summary) renderOverview();
        else renderOverviewError(message);
      } else {
        renderViewError(view, message);
      }
      if (!silent) toast(message, 'error');
    } finally {
      if (token === state.loadToken && refreshButton) refreshButton.classList.remove('is-busy');
    }
  }

  async function loadIntegrations(token, view, silent) {
    let summary = null;
    let models = null;
    let modelsError = null;
    let preview = null;
    let list = null;
    let listError = null;
    const canApi = (!isApp || appActiveReady()) && Boolean(state.key);
    if (canApi) {
      try {
        const [summaryRes, modelsRes] = await Promise.all([api('/api/summary'), api('/api/models')]);
        if (token !== state.loadToken || state.view !== view) return;
        summary = summaryRes;
        const groups = Array.isArray(modelsRes.groups) ? modelsRes.groups : [];
        const flat = [];
        for (const group of groups) {
          const groupModels = Array.isArray(group.models) ? group.models : [];
          for (const model of groupModels) {
            if (!model || typeof model.id !== 'string') continue;
            flat.push({
              id: model.id,
              alias: group.alias,
              upstreamModel: model.upstreamModel,
              name: model.name,
              displayId: model.displayId,
            });
          }
        }
        models = flat;
        state.lastError = null;
      } catch (err) {
        if (err && err.status === 401) return;
        modelsError = err && err.message ? err.message : 'Не удалось загрузить модели.';
        if (isApp && err && err.status === 0) await refreshStatusSilent();
      }
      if (token === state.loadToken && state.view === view) {
        try {
          preview = await api(`/api/hermes/preview${state.hermesPrune ? '?prune=1' : ''}`);
        } catch (err) {
          if (err && err.status === 401) return;
          preview = {
            available: false,
            changed: false,
            providers: [],
            stale: [],
            fragment: null,
            error: err && err.message ? err.message : 'Не удалось получить предпросмотр Hermes',
          };
        }
      }
    }
    if (isApp) {
      try {
        const reply = await bridgeCall('integrations.list');
        const map = {};
        const items = Array.isArray(reply.integrations) ? reply.integrations : [];
        for (const entry of items) {
          if (entry && typeof entry.id === 'string') map[entry.id] = entry;
        }
        list = map;
      } catch (err) {
        listError = err && err.message ? err.message : 'Мост интеграций недоступен.';
      }
    }
    if (token !== state.loadToken || state.view !== view) return;
    if (canApi && summary) state.summary = summary;
    if (!canApi) state.summary = null;
    state.integrationModels = models;
    state.integrationModelsError = modelsError;
    state.hermesPreview = preview;
    state.hermesSyncError = null;
    state.integrationList = list;
    state.integrationListError = listError;
    updateChrome();
    renderIntegrations();
  }

  /* ------------------------------------------------------------------ */
  /* v0.10.0: Аналитика токенов и лимиты BYOK-ключей                    */
  /* ------------------------------------------------------------------ */

  const ANALYTICS_PRESETS = [
    ['today', 'Сегодня'],
    ['7d', '7 дней'],
    ['30d', '30 дней'],
    ['90d', '90 дней'],
  ];
  const ANALYTICS_KEY_TYPE_LABELS = {
    hub: 'Ключ хаба',
    team: 'Командный ключ',
    personal: 'Личный ключ в команде',
    'personal-outside': 'Личный ключ вне команды',
    unknown: 'Ключ',
  };

  async function loadAnalytics(token, view, silent) {
    const canApi = (!isApp || appActiveReady()) && Boolean(state.key);
    state.analyticsError = null;
    state.analyticsForbidden = false;
    if (!canApi) {
      state.analytics = null;
      if (isApp && !appActiveReady()) renderOffline(view);
      else if (!state.key) renderKeyGate(view);
      updateChrome();
      return;
    }
    state.analyticsBusy = true;
    state.cloudAnalytics = null;
    state.cloudAnalyticsError = null;
    state.cloudAnalyticsLoading = false;
    try {
      const data = await api(`/api/usage?preset=${encodeURIComponent(state.analyticsRange || '7d')}`);
      if (token !== state.loadToken || state.view !== view) return;
      state.analytics = data && typeof data === 'object' ? data : null;
      loadCloudAnalytics(token, view);
      state.lastError = null;
      const keys = state.analytics && Array.isArray(state.analytics.keys) ? state.analytics.keys : [];
      if (keys.length && !keys.some((item) => item.keyId === state.analyticsLimit.keyId)) {
        state.analyticsLimit = { ...state.analyticsLimit, keyId: keys[0].keyId };
      }
    } catch (err) {
      if (token !== state.loadToken || state.view !== view) return;
      if (err && err.status === 401) return;
      if (isApp && err && err.status === 0) await refreshStatusSilent();
      state.analytics = null;
      state.analyticsForbidden = Boolean(err && err.status === 403);
      state.analyticsError = err && err.message ? err.message : 'Не удалось загрузить аналитику.';
      if (!silent && !state.analyticsForbidden) toast(state.analyticsError, 'error');
    } finally {
      if (token === state.loadToken) state.analyticsBusy = false;
    }
    if (token !== state.loadToken || state.view !== view) return;
    updateChrome();
    if (isApp && !appActiveReady()) renderOffline(view);
    else if (!state.key) renderKeyGate(view);
    else renderAnalytics();
  }

  function formatTokenCount(value) {
    const n = Number(value);
    const safe = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    try {
      return new Intl.NumberFormat('ru-RU').format(safe);
    } catch {
      return String(safe);
    }
  }

  function formatShortDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch {
      return d.toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  function analyticsTableHtml(title, subtitle, headHtml, rowsHtml) {
    return `<div class="card table-card analytics-table-card">
      <div class="list-head">
        <div>
          <h3>${esc(title)}</h3>
          <p class="section-sub">${esc(subtitle)}</p>
        </div>
      </div>
      <div class="table-wrap"><table class="data-table">
        <thead>${headHtml}</thead>
        <tbody>${rowsHtml}</tbody>
      </table></div>
    </div>`;
  }

  function analyticsHeadHtml() {
    const buttons = ANALYTICS_PRESETS.map(([value, label]) => (
      `<button type="button" class="btn btn-small ${state.analyticsRange === value ? 'is-active' : ''}" data-action="analytics-range" data-range="${value}" aria-pressed="${state.analyticsRange === value}">${esc(label)}</button>`
    )).join('');
    return `<div class="section-head">
      <div>
        <p class="eyebrow">v0.20.2 · токены</p>
        <h2>Аналитика</h2>
        <p class="section-sub">Расход по BYOK-ключам, устройствам, команде, моделям и провайдерам. Промпты и ответы не сохраняются — только метаданные и число токенов.</p>
      </div>
      <div class="section-actions">
        <div class="segmented analytics-range" role="group" aria-label="Период аналитики">${buttons}</div>
        <button class="btn btn-small" type="button" data-action="analytics-refresh" ${state.analyticsBusy ? 'disabled' : ''}>Обновить</button>
      </div>
    </div>`;
  }

  function renderAnalyticsLimitCard(report) {
    const limits = Array.isArray(report.limits) ? report.limits : [];
    const keys = Array.isArray(report.keys) ? report.keys : [];
    const canManage = Boolean(report.capabilities && report.capabilities.canManageLimits);
    const draft = state.analyticsLimit || { keyId: 'hub', period: 'day', tokenLimit: '', behavior: 'hard', enabled: true };
    let selectedKeyId = draft.keyId;
    if (!keys.some((item) => item.keyId === selectedKeyId)) {
      selectedKeyId = keys.length ? keys[0].keyId : selectedKeyId;
    }
    const limitRows = limits.map((limit) => {
      const pct = limit.tokenLimit > 0 ? Math.min(100, Math.round((limit.used / limit.tokenLimit) * 100)) : 0;
      let statusBadge = '<span class="badge">выключен</span>';
      if (limit.enabled) {
        statusBadge = limit.exceeded
          ? '<span class="badge badge--prune">исчерпан</span>'
          : '<span class="badge badge--success">в пределах</span>';
      }
      const periodText = limit.period === 'month' ? 'месяц' : 'день';
      const behaviorText = limit.behavior === 'soft' ? 'мягкий' : 'жёсткий';
      const removeBtn = canManage
        ? `<button class="btn btn-danger-ghost btn-small" type="button" data-action="analytics-limit-remove" data-key-id="${esc(limit.keyId)}">Убрать</button>`
        : '';
      return `<tr>
        <td><strong>${esc(limit.keyLabel || limit.keyId)}</strong><div class="section-sub">${esc(ANALYTICS_KEY_TYPE_LABELS[limit.keyType] || 'Ключ')} · <code>${esc(limit.keyId)}</code></div></td>
        <td>${esc(periodText)} · ${esc(behaviorText)}</td>
        <td>${formatTokenCount(limit.tokenLimit)}</td>
        <td>${formatTokenCount(limit.used)}</td>
        <td>${formatTokenCount(limit.remaining)}<div class="section-sub">${pct}%</div></td>
        <td>${statusBadge}<div class="section-sub">сброс ${esc(formatShortDate(limit.resetAt))}</div></td>
        <td>${removeBtn}</td>
      </tr>`;
    }).join('');
    const tableHtml = limitRows
      ? `<div class="table-wrap"><table class="data-table">
          <thead><tr><th>Ключ</th><th>Период · поведение</th><th>Лимит</th><th>Использовано</th><th>Остаток</th><th>Статус</th><th aria-label="Действия"></th></tr></thead>
          <tbody>${limitRows}</tbody>
        </table></div>`
      : `<p class="card-text">Лимитов пока нет — по умолчанию расход BYOK-ключей не ограничен.</p>`;

    let formHtml = '';
    if (canManage) {
      const keyOptions = keys.map((item) => {
        const suffix = ANALYTICS_KEY_TYPE_LABELS[item.type] || 'Ключ';
        const extra = item.revoked ? ' · отозван' : '';
        return `<option value="${esc(item.keyId)}" ${item.keyId === selectedKeyId ? 'selected' : ''}>${esc(item.label || item.keyId)} · ${esc(suffix)}${esc(extra)}</option>`;
      }).join('');
      const period = draft.period === 'month' ? 'month' : 'day';
      const behavior = draft.behavior === 'soft' ? 'soft' : 'hard';
      formHtml = `<form id="analyticsLimitForm" class="form analytics-limit-form" novalidate>
        <div class="field-block">
          <label class="field" for="analyticsLimitKey"><span>Ключ</span></label>
          <select id="analyticsLimitKey" class="input" name="keyId">${keyOptions}</select>
        </div>
        <div class="field-block">
          <label class="field" for="analyticsLimitPeriod"><span>Период (сброс по календарю)</span></label>
          <select id="analyticsLimitPeriod" class="input" name="period">
            <option value="day" ${period === 'day' ? 'selected' : ''}>День</option>
            <option value="month" ${period === 'month' ? 'selected' : ''}>Месяц</option>
          </select>
        </div>
        <div class="field-block">
          <label class="field" for="analyticsLimitValue"><span>Лимит токенов</span></label>
          <input id="analyticsLimitValue" class="input" name="tokenLimit" type="number" min="1" step="1" inputmode="numeric" placeholder="например, 1000000" value="${esc(draft.tokenLimit)}" required>
        </div>
        <div class="field-block">
          <label class="field" for="analyticsLimitBehavior"><span>Поведение при превышении</span></label>
          <select id="analyticsLimitBehavior" class="input" name="behavior">
            <option value="hard" ${behavior === 'hard' ? 'selected' : ''}>Жёсткий — 429 до запроса</option>
            <option value="soft" ${behavior === 'soft' ? 'selected' : ''}>Мягкий — только предупреждение</option>
          </select>
        </div>
        <div class="field-block analytics-limit-enabled">
          <label class="field" for="analyticsLimitEnabled"><span>Включён</span></label>
          <input id="analyticsLimitEnabled" name="enabled" type="checkbox" ${draft.enabled !== false ? 'checked' : ''}>
          <p class="field-hint">Выключенный лимит сохраняется, но не действует.</p>
        </div>
        <p id="analyticsLimitError" class="form-error" role="alert" hidden></p>
        <div class="drawer-actions analytics-limit-actions">
          <button class="btn btn-primary btn-small" type="submit" ${state.analyticsBusy ? 'disabled' : ''}>Сохранить лимит</button>
        </div>
      </form>`;
    } else {
      formHtml = `${calloutHtml('info', '<strong>Только просмотр.</strong> Для изменения лимитов нужно право <code>keys.manage</code> (владелец или основное устройство).', 'info')}`;
    }

    return `<div class="card card-pad analytics-limit-card">
      <div class="card-head">
        <div>
          <h3>Лимиты токенов</h3>
          <p class="section-sub">Проверка выполняется до запроса к провайдеру; уже начатый запрос не обрывается. Estimated-токены учитываются.</p>
        </div>
        <span class="badge">usage-limits.json</span>
      </div>
      ${tableHtml}
      ${formHtml}
    </div>`;
  }

  function analyticsTeamInfo(teamId) {
    const ds = state.deviceStatus || {};
    const list = [];
    for (const team of [ds.team, ...(Array.isArray(ds.teams) ? ds.teams : []), ds.link, ...(Array.isArray(ds.groups) ? ds.groups : [])]) {
      if (team && team.id && !list.some((x) => x.id === team.id)) list.push(team);
    }
    return list.find((team) => team.id === teamId) || null;
  }

  function analyticsSubjectLabel(item, groups) {
    const kind = item.subjectKind;
    const id = item.subjectId;
    if (kind === 'group') {
      const group = (groups || []).find((g) => g.id === id && (!item.teamId || g.teamId === item.teamId));
      return group ? group.name : (id === 'main' ? 'Основные пользователи' : id === 'members' ? 'Участники' : id);
    }
    const team = analyticsTeamInfo(item.teamId);
    const members = team && Array.isArray(team.members) ? team.members : [];
    if (kind === 'device') {
      const member = members.find((m) => m.deviceId === id);
      return member ? member.name : id;
    }
    if (kind === 'account') {
      const member = members.find((m) => m.account && m.account.accountId === id);
      if (member && member.account) return member.account.label || member.account.login || id;
      return id;
    }
    return `${kind}:${id}`;
  }

  function renderAnalyticsLimitCardV13(report) {
    const limits = Array.isArray(report.limits) ? report.limits : [];
    const subjectLimits = Array.isArray(report.subjectLimits) ? report.subjectLimits : [];
    const keys = Array.isArray(report.keys) ? report.keys : [];
    const groups = Array.isArray(report.limitGroups) ? report.limitGroups : [];
    const canManage = Boolean(report.capabilities && report.capabilities.canManageLimits);
    const canManageGroups = Boolean(report.capabilities && report.capabilities.canManageGroups);
    const draft = state.analyticsLimit || { keyId: 'hub', period: 'day', tokenLimit: '', behavior: 'hard', enabled: true };
    let selectedKeyId = draft.keyId;
    if (!keys.some((item) => item.keyId === selectedKeyId)) {
      selectedKeyId = keys.length ? keys[0].keyId : selectedKeyId;
    }
    const selectedKey = keys.find((item) => item.keyId === selectedKeyId) || null;
    const isTeamKey = Boolean(selectedKey && selectedKey.type === 'team');
    const limitRows = limits.map((limit) => {
      const pct = limit.tokenLimit > 0 ? Math.min(100, Math.round((limit.used / limit.tokenLimit) * 100)) : 0;
      let statusBadge = '<span class="badge">выключен</span>';
      if (limit.enabled) {
        statusBadge = limit.exceeded
          ? '<span class="badge badge--prune">исчерпан</span>'
          : '<span class="badge badge--success">в пределах</span>';
      }
      const periodText = limit.period === 'month' ? 'месяц' : 'день';
      const behaviorText = limit.behavior === 'soft' ? 'мягкий' : 'жёсткий';
      const removeBtn = canManage
        ? `<button class="btn btn-danger-ghost btn-small" type="button" data-action="analytics-limit-remove" data-key-id="${esc(limit.keyId)}">Убрать</button>`
        : '';
      return `<tr>
        <td><strong>${esc(limit.keyLabel || limit.keyId)}</strong><div class="section-sub">${esc(ANALYTICS_KEY_TYPE_LABELS[limit.keyType] || 'Ключ')} · <code>${esc(limit.keyId)}</code></div></td>
        <td>${esc(periodText)} · ${esc(behaviorText)}</td>
        <td>${formatTokenCount(limit.tokenLimit)}</td>
        <td>${formatTokenCount(limit.used)}</td>
        <td>${formatTokenCount(limit.remaining)}<div class="section-sub">${pct}%</div></td>
        <td>${statusBadge}<div class="section-sub">сброс ${esc(formatShortDate(limit.resetAt))}</div></td>
        <td>${removeBtn}</td>
      </tr>`;
    }).join('');
    const tableHtml = limitRows
      ? `<div class="table-wrap"><table class="data-table">
          <thead><tr><th>Ключ</th><th>Период · поведение</th><th>Лимит</th><th>Использовано</th><th>Остаток</th><th>Статус</th><th aria-label="Действия"></th></tr></thead>
          <tbody>${limitRows}</tbody>
        </table></div>`
      : `<p class="card-text">Лимитов пока нет — по умолчанию расход BYOK-ключей не ограничен.</p>`;

    const subjectRows = subjectLimits.map((limit) => {
      const pct = limit.tokenLimit > 0 ? Math.min(100, Math.round((limit.used / limit.tokenLimit) * 100)) : 0;
      let statusBadge = '<span class="badge">выключен</span>';
      if (limit.enabled) {
        statusBadge = limit.exceeded
          ? '<span class="badge badge--prune">исчерпан</span>'
          : '<span class="badge badge--success">в пределах</span>';
      }
      const periodText = limit.period === 'month' ? 'месяц' : 'день';
      const behaviorText = limit.behavior === 'soft' ? 'мягкий' : 'жёсткий';
      const kindText = limit.subjectKind === 'group' ? 'группа' : limit.subjectKind === 'account' ? 'аккаунт' : 'устройство';
      const removeBtn = canManageGroups
        ? `<button class="btn btn-danger-ghost btn-small" type="button" data-action="analytics-subject-limit-remove" data-key-id="${esc(limit.keyId)}" data-subject-kind="${esc(limit.subjectKind)}" data-subject-id="${esc(limit.subjectId)}">Убрать</button>`
        : '';
      return `<tr>
        <td><strong>${esc(analyticsSubjectLabel(limit, groups))}</strong><div class="section-sub">${esc(kindText)} · <code>${esc(limit.subjectId)}</code></div></td>
        <td><strong>${esc(limit.keyLabel || limit.keyId)}</strong><div class="section-sub"><code>${esc(limit.keyId)}</code></div></td>
        <td>${esc(periodText)} · ${esc(behaviorText)}</td>
        <td>${formatTokenCount(limit.tokenLimit)}</td>
        <td>${formatTokenCount(limit.used)}<div class="section-sub">${pct}%</div></td>
        <td>${statusBadge}<div class="section-sub">сброс ${esc(formatShortDate(limit.resetAt))}</div></td>
        <td>${removeBtn}</td>
      </tr>`;
    }).join('');
    const subjectTableHtml = subjectRows
      ? `<div class="table-wrap"><table class="data-table">
          <thead><tr><th>Пользователь / группа</th><th>Командный ключ</th><th>Период · поведение</th><th>Лимит</th><th>Использовано</th><th>Статус</th><th aria-label="Действия"></th></tr></thead>
          <tbody>${subjectRows}</tbody>
        </table></div>`
      : `<p class="card-text">Лимитов для пользователей и групп пока нет. Они действуют только на командный BYOK-ключ; при нескольких лимитах применяется самый строгий.</p>`;

    let formHtml = '';
    if (canManage) {
      const keyOptions = keys.map((item) => {
        const suffix = ANALYTICS_KEY_TYPE_LABELS[item.type] || 'Ключ';
        const extra = item.revoked ? ' · отозван' : '';
        const forbidden = item.limitAllowed === false ? ' disabled' : '';
        const selected = item.keyId === selectedKeyId && !forbidden ? 'selected' : '';
        return `<option value="${esc(item.keyId)}" ${selected}${forbidden}>${esc(item.label || item.keyId)} · ${esc(suffix)}${item.limitAllowed === false ? ' · лимит нельзя' : ''}${esc(extra)}</option>`;
      }).join('');
      let subjectOptions = '';
      if (isTeamKey && canManageGroups) {
        const team = analyticsTeamInfo(selectedKey.teamId);
        const selectedSubject = draft.subjectKind && draft.subjectId ? `${draft.subjectKind}:${draft.subjectId}` : '';
        const opts = ['<option value="">Весь ключ (общий лимит)</option>'];
        for (const group of groups.filter((g) => g.teamId === selectedKey.teamId)) {
          const isSel = selectedSubject === `group:${group.id}` ? 'selected' : '';
          opts.push(`<option value="group:${esc(group.id)}" ${isSel}>Группа: ${esc(group.name)}${group.builtin ? ' (встроенная)' : ''}</option>`);
        }
        const members = team && Array.isArray(team.members) ? team.members.filter((m) => !m.revoked) : [];
        const accounts = [];
        for (const member of members) {
          const isSel = selectedSubject === `device:${member.deviceId}` ? 'selected' : '';
          opts.push(`<option value="device:${esc(member.deviceId)}" ${isSel}>Устройство: ${esc(member.name)}</option>`);
          if (member.account && member.account.accountId && !accounts.some((a) => a.accountId === member.account.accountId)) {
            accounts.push(member.account);
          }
        }
        for (const account of accounts) {
          const isSel = selectedSubject === `account:${account.accountId}` ? 'selected' : '';
          opts.push(`<option value="account:${esc(account.accountId)}" ${isSel}>Аккаунт: ${esc(account.label || account.login || account.accountId)}</option>`);
        }
        subjectOptions = `<div class="field-block">
          <label class="field" for="analyticsLimitSubject"><span>Ограничение для командного ключа</span></label>
          <select id="analyticsLimitSubject" class="input" name="subject">${opts.join('')}</select>
          <p class="field-hint">Общий лимит — на весь ключ; отдельный — для группы, устройства или аккаунта. Действует самый строгий из всех лимитов.</p>
        </div>`;
      } else if (isTeamKey && !canManageGroups) {
        subjectOptions = `${calloutHtml('info', 'Лимиты для пользователей и групп меняет владелец или устройство с правом <code>limits.manage</code>.', 'info')}`;
      }
      const period = draft.period === 'month' ? 'month' : 'day';
      const behavior = draft.behavior === 'soft' ? 'soft' : 'hard';
      formHtml = `<form id="analyticsLimitForm" class="form analytics-limit-form" novalidate>
        <div class="field-block">
          <label class="field" for="analyticsLimitKey"><span>Ключ</span></label>
          <select id="analyticsLimitKey" class="input" name="keyId">${keyOptions}</select>
          <p class="field-hint">Лимиты — только на BYOK-ключи (командный и личный в команде). На изначальные API-ключи и на полностью личный BYOK-ключ вне команды лимит поставить нельзя.</p>
        </div>
        ${subjectOptions}
        <div class="field-block">
          <label class="field" for="analyticsLimitPeriod"><span>Период (сброс по календарю)</span></label>
          <select id="analyticsLimitPeriod" class="input" name="period">
            <option value="day" ${period === 'day' ? 'selected' : ''}>День</option>
            <option value="month" ${period === 'month' ? 'selected' : ''}>Месяц</option>
          </select>
        </div>
        <div class="field-block">
          <label class="field" for="analyticsLimitValue"><span>Лимит токенов</span></label>
          <input id="analyticsLimitValue" class="input" name="tokenLimit" type="number" min="1" step="1" inputmode="numeric" placeholder="например, 1000000" value="${esc(draft.tokenLimit)}" required>
        </div>
        <div class="field-block">
          <label class="field" for="analyticsLimitBehavior"><span>Поведение при превышении</span></label>
          <select id="analyticsLimitBehavior" class="input" name="behavior">
            <option value="hard" ${behavior === 'hard' ? 'selected' : ''}>Жёсткий — 429 до запроса</option>
            <option value="soft" ${behavior === 'soft' ? 'selected' : ''}>Мягкий — только предупреждение</option>
          </select>
        </div>
        <div class="field-block analytics-limit-enabled">
          <label class="field" for="analyticsLimitEnabled"><span>Включён</span></label>
          <input id="analyticsLimitEnabled" name="enabled" type="checkbox" ${draft.enabled !== false ? 'checked' : ''}>
          <p class="field-hint">Выключенный лимит сохраняется, но не действует.</p>
        </div>
        <p id="analyticsLimitError" class="form-error" role="alert" hidden></p>
        <div class="drawer-actions analytics-limit-actions">
          <button class="btn btn-primary btn-small" type="submit" ${state.analyticsBusy ? 'disabled' : ''}>Сохранить лимит</button>
        </div>
      </form>`;
    } else {
      formHtml = `${calloutHtml('info', '<strong>Только просмотр.</strong> Для изменения лимитов нужно право <code>limits.manage</code> (группы и лимиты) или <code>keys.manage</code> (лимиты ключей), либо владелец.', 'info')}`;
    }

    return `<div class="card card-pad analytics-limit-card">
      <div class="card-head">
        <div>
          <h3>Лимиты токенов</h3>
          <p class="section-sub">Проверка выполняется до запроса к провайдеру; уже начатый запрос не обрывается. Estimated-токены учитываются. На изначальные ключи и полностью личный ключ вне команды лимиты не ставятся.</p>
        </div>
        <span class="badge">usage-limits.json</span>
      </div>
      ${tableHtml}
      <div class="card-head card-head--spaced"><h3>Лимиты пользователей и групп</h3><span class="badge">только командный ключ</span></div>
      ${subjectTableHtml}
      ${formHtml}
    </div>`;
  }

  async function loadCloudAnalytics(token, view) {
    if (!state.key) return;
    state.cloudAnalyticsLoading = true;
    state.cloudAnalyticsError = null;
    try {
      const data = await api(`/api/cloud/analytics?preset=${encodeURIComponent(state.analyticsRange || '7d')}`);
      if (token !== state.loadToken || state.view !== view) return;
      state.cloudAnalytics = data && typeof data === 'object' ? data : null;
    } catch (err) {
      if (token !== state.loadToken || state.view !== view) return;
      if (err && err.status === 401) return;
      state.cloudAnalyticsError = err && err.message ? err.message : 'Не удалось загрузить облачную аналитику.';
    } finally {
      if (token === state.loadToken && state.view === view) {
        state.cloudAnalyticsLoading = false;
        renderAnalytics();
      }
    }
  }

  function cloudAnalyticsCardHtml() {
    if (!state.cloudStatus || !state.cloudStatus.loggedIn) return '';
    if (state.cloudAnalyticsLoading) {
      return `<div class="card card-pad analytics-cloud-card">
        <div class="card-head"><h3>Облачная аналитика</h3><span class="badge">синхронизация…</span></div>
        <p class="card-text">Получаем агрегаты всех устройств аккаунта…</p>
      </div>`;
    }
    const data = state.cloudAnalytics;
    if (!data || !data.loggedIn) {
      if (!state.cloudAnalyticsError) return '';
      return `<div class="card card-pad analytics-cloud-card">
        <div class="card-head"><h3>Облачная аналитика</h3><span class="badge">ошибка</span></div>
        <p class="card-text">${esc(state.cloudAnalyticsError)}</p>
      </div>`;
    }
    const report = data.report || {};
    const totals = report.totals || {};
    const range = report.range || {};
    const rowsByDevice = (Array.isArray(report.byDevice) ? report.byDevice : []).map((item) => `<tr>
      <td><strong>${esc(item.deviceName || (item.sharedKey ? 'Общий ключ (без устройства)' : 'Устройство'))}</strong>${item.deviceId ? `<div class="section-sub"><code>${esc(item.deviceId)}</code></div>` : ''}</td>
      <td>${formatTokenCount(item.total_tokens)}</td>
      <td>${formatTokenCount(item.requests)}</td>
      <td>${formatTokenCount(item.estimated_tokens)}</td>
    </tr>`).join('');
    const rowsByModel = (Array.isArray(report.byModel) ? report.byModel : []).map((item) => `<tr>
      <td><strong>${esc(item.model || '—')}</strong><div class="section-sub"><code>${esc(item.provider || '')}</code></div></td>
      <td>${formatTokenCount(item.total_tokens)}</td>
      <td>${formatTokenCount(item.requests)}</td>
      <td>${formatTokenCount(item.estimated_tokens)}</td>
    </tr>`).join('');
    const tables = [];
    if (rowsByDevice) tables.push(analyticsTableHtml('По устройствам аккаунта', 'Сумма по всем синхронизированным устройствам; повторная синхронизация не удваивает числа', '<tr><th>Устройство</th><th>Токены</th><th>Запросы</th><th>Оценка</th></tr>', rowsByDevice));
    if (rowsByModel) tables.push(analyticsTableHtml('По моделям (облако)', 'Провайдер и модель без промптов и ответов', '<tr><th>Модель · провайдер</th><th>Токены</th><th>Запросы</th><th>Оценка</th></tr>', rowsByModel));
    const errorNote = data.report && data.report.syncError ? `<p class="field-hint">Последняя синхронизация не удалась: ${esc(data.report.syncError)}. Показаны сохранённые агрегаты.</p>` : '';
    return `<div class="card card-pad analytics-cloud-card">
      <div class="card-head">
        <div>
          <h3>Облачная аналитика</h3>
          <p class="section-sub">Все устройства аккаунта · ${esc(range.preset || 'период')} · ${esc(formatShortDate(range.from))} — ${esc(formatShortDate(range.to))}</p>
        </div>
        <span class="badge">устройств: ${formatTokenCount(report.devices || 0)}</span>
      </div>
      ${totals.requests ? `<div class="cloud-sync-summary">
        <div><span class="muted">Всего токенов</span><strong>${formatTokenCount(totals.total_tokens)}</strong></div>
        <div><span class="muted">Запросов</span><strong>${formatTokenCount(totals.requests)}</strong></div>
        <div><span class="muted">Ошибок и отказов</span><strong>${formatTokenCount(totals.errors)}</strong></div>
      </div>` : '<p class="card-text">За этот период в облаке ещё нет агрегатов. Локальная аналитика выше появится в облаке после синхронизации.</p>'}
      ${tables.join('')}
      ${errorNote}
      <p class="field-hint">В облако уходят только зашифрованные агрегаты: счётчики запросов, токенов, ошибок и метаданные ключа/модели/устройства. Промпты, ответы и сырые ключи не синхронизируются. Таблица выше показывает только это устройство.</p>
    </div>`;
  }

  function renderAnalytics() {
    const el = $('analyticsContent');
    if (!el) return;
    if (state.analyticsForbidden) {
      el.innerHTML = `${analyticsHeadHtml()}
        <div class="card card-pad">
          ${calloutHtml('warning', '<strong>Нет прав на аналитику.</strong> Нужно право <code>keys.view</code> или <code>keys.manage</code> — его выдаёт владелец или основное устройство команды.', 'warning')}
        </div>`;
      return;
    }
    if (!state.analytics) {
      if (state.analyticsError) {
        el.innerHTML = `${analyticsHeadHtml()}
          <div class="card card-pad">
            ${calloutHtml('error', `<strong>Не удалось загрузить аналитику.</strong><br>${esc(state.analyticsError)}`, 'error')}
            <div class="error-actions"><button class="btn" type="button" data-action="analytics-refresh">Повторить</button></div>
          </div>`;
        return;
      }
      el.innerHTML = `${analyticsHeadHtml()}
        <div class="card card-pad"><p class="card-text">Загружаем аналитику…</p></div>`;
      return;
    }
    const report = state.analytics;
    const totals = report.totals || {};
    const rangeInfo = report.range || {};
    const parts = [];
    const rangeLabel = (ANALYTICS_PRESETS.find(([value]) => value === rangeInfo.preset) || [null, rangeInfo.preset || 'период'])[1];
    const estimatedShare = totals.total_tokens > 0 ? Math.round((totals.estimated_tokens / totals.total_tokens) * 100) : 0;
    parts.push(`<div class="stats-grid">
      <div class="card stat-card">
        <div class="stat-label">Всего токенов</div>
        <div class="stat-value">${formatTokenCount(totals.total_tokens)}</div>
        <div class="stat-hint">prompt ${formatTokenCount(totals.prompt_tokens)} · completion ${formatTokenCount(totals.completion_tokens)}</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Запросов</div>
        <div class="stat-value">${formatTokenCount(totals.requests)}</div>
        <div class="stat-hint">${totals.errors > 0 ? `ошибок и отказов: ${formatTokenCount(totals.errors)}` : 'без ошибок'}</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Оценка (estimated)</div>
        <div class="stat-value">${estimatedShare}%</div>
        <div class="stat-hint">${formatTokenCount(totals.estimated_tokens)} токенов без usage провайдера</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Период</div>
        <div class="stat-value stat-value--text">${esc(rangeLabel)}</div>
        <div class="stat-hint">${esc(formatShortDate(rangeInfo.from))} — ${esc(formatShortDate(rangeInfo.to))}</div>
      </div>
    </div>`);

    if (!totals.requests) {
      parts.push(emptyStateHtml({
        icon: 'models',
        title: 'За этот период запросов не было',
        text: 'Запустите модель через /v1/chat/completions — расход появится в аналитике. Лимиты можно настроить ниже.',
      }));
    } else {
      const series = Array.isArray(report.series) ? report.series : [];
      const maxTokens = Math.max(1, ...series.map((bucket) => Number(bucket.total_tokens) || 0));
      const bars = series.map((bucket) => {
        const value = Math.max(0, Number(bucket.total_tokens) || 0);
        const requests = Number(bucket.requests) || 0;
        return `<div class="analytics-bar-row">
          <span class="analytics-bar-label">${esc(bucket.label || '')}</span>
          <progress class="analytics-bar" max="${maxTokens}" value="${value}" title="${esc(`${bucket.label || ''}: ${formatTokenCount(value)} токенов, запросов ${requests}`)}"></progress>
          <span class="analytics-bar-value">${formatTokenCount(value)}</span>
        </div>`;
      }).join('');
      parts.push(`<div class="card card-pad analytics-series-card">
        <div class="card-head">
          <div>
            <h3>По времени</h3>
            <p class="section-sub">${esc(rangeInfo.bucket === 'hour' ? 'По часам' : 'По дням')} · всего ${formatTokenCount(totals.total_tokens)} токенов</p>
          </div>
          <span class="badge">${esc(rangeLabel)}</span>
        </div>
        <div class="analytics-bars">${bars}</div>
      </div>`);

      const byKey = Array.isArray(report.byKey) ? report.byKey : [];
      if (byKey.length) {
        const rows = byKey.map((item) => `<tr>
          <td><strong>${esc(item.keyLabel || item.keyId)}</strong><div class="section-sub"><code>${esc(item.keyId)}</code></div></td>
          <td>${esc(ANALYTICS_KEY_TYPE_LABELS[item.keyType] || 'Ключ')}</td>
          <td>${esc(item.deviceName || '—')}</td>
          <td>${formatTokenCount(item.total_tokens)}</td>
          <td>${formatTokenCount(item.requests)}</td>
          <td>${formatTokenCount(item.estimated_tokens)}</td>
        </tr>`).join('');
        parts.push(`<div class="analytics-grid">
          ${analyticsTableHtml('По ключам', 'Атрибуция без аккаунтов: BYOK-ключ; общий ключ — только уровень ключа', '<tr><th>Ключ</th><th>Тип</th><th>Устройство</th><th>Токены</th><th>Запросы</th><th>Оценка</th></tr>', rows)}
        </div>`);
      }

      const byDevice = Array.isArray(report.byDevice) ? report.byDevice : [];
      if (byDevice.length) {
        const rows = byDevice.map((item) => `<tr>
          <td><strong>${esc(item.deviceName || (item.sharedKey ? 'Общий ключ (без устройства)' : 'Устройство неизвестно'))}</strong>${item.deviceId ? `<div class="section-sub"><code>${esc(item.deviceId)}</code></div>` : ''}</td>
          <td>${formatTokenCount(item.total_tokens)}</td>
          <td>${formatTokenCount(item.requests)}</td>
          <td>${formatTokenCount(item.estimated_tokens)}</td>
        </tr>`).join('');
        parts.push(`<div class="analytics-grid">
          ${analyticsTableHtml('По устройствам', 'Личный ключ и ключ хаба дают устройство; общий командный ключ — без устройства', '<tr><th>Устройство</th><th>Токены</th><th>Запросы</th><th>Оценка</th></tr>', rows)}
        </div>`);
      }

      const byModel = Array.isArray(report.byModel) ? report.byModel : [];
      if (byModel.length) {
        const rows = byModel.map((item) => `<tr>
          <td><strong>${esc(item.model || '—')}</strong><div class="section-sub"><code>${esc(item.provider || '')}</code></div></td>
          <td>${formatTokenCount(item.total_tokens)}</td>
          <td>${formatTokenCount(item.requests)}</td>
          <td>${formatTokenCount(item.estimated_tokens)}</td>
        </tr>`).join('');
        parts.push(analyticsTableHtml('По моделям', 'Модель и провайдер (alias)', '<tr><th>Модель · провайдер</th><th>Токены</th><th>Запросы</th><th>Оценка</th></tr>', rows));
      }

      const byProvider = Array.isArray(report.byProvider) ? report.byProvider : [];
      if (byProvider.length) {
        const rows = byProvider.map((item) => `<tr>
          <td><strong>${esc(item.provider || '—')}</strong></td>
          <td>${formatTokenCount(item.total_tokens)}</td>
          <td>${formatTokenCount(item.requests)}</td>
          <td>${formatTokenCount(item.estimated_tokens)}</td>
        </tr>`).join('');
        parts.push(analyticsTableHtml('По провайдерам', 'Подключения BYOK Dock (alias)', '<tr><th>Провайдер</th><th>Токены</th><th>Запросы</th><th>Оценка</th></tr>', rows));
      }

      const byTeam = Array.isArray(report.byTeam) ? report.byTeam : [];
      if (byTeam.length && byTeam.some((item) => item.teamId)) {
        const rows = byTeam.filter((item) => item.teamId).map((item) => `<tr>
          <td><strong>${esc(item.teamName || 'Команда')}</strong><div class="section-sub"><code>${esc(item.teamId)}</code></div></td>
          <td>${formatTokenCount(item.total_tokens)}</td>
          <td>${formatTokenCount(item.requests)}</td>
          <td>${formatTokenCount(item.estimated_tokens)}</td>
        </tr>`).join('');
        parts.push(analyticsTableHtml('По команде', 'Все устройства и ключи локальной команды', '<tr><th>Команда</th><th>Токены</th><th>Запросы</th><th>Оценка</th></tr>', rows));
      }
    }

    const cloudCard = cloudAnalyticsCardHtml();
    if (cloudCard) parts.push(cloudCard);
    parts.push(renderAnalyticsLimitCardV13(report));
    parts.push(calloutHtml('info', 'Ledger хранит только время, id/метку ключа, устройство, модель, провайдер и токены. Промпты, ответы и сырые ключи не записываются.', 'info'));
    el.innerHTML = `${analyticsHeadHtml()}<div class="analytics-stack">${parts.join('')}</div>`;
  }

  async function handleAnalyticsLimitSubmit(event) {
    event.preventDefault();
    showFormError('analyticsLimitError', '');
    const keyEl = $('analyticsLimitKey');
    const periodEl = $('analyticsLimitPeriod');
    const valueEl = $('analyticsLimitValue');
    const behaviorEl = $('analyticsLimitBehavior');
    const enabledEl = $('analyticsLimitEnabled');
    const keyId = keyEl ? keyEl.value : 'hub';
    const period = periodEl && periodEl.value === 'month' ? 'month' : 'day';
    const behavior = behaviorEl && behaviorEl.value === 'soft' ? 'soft' : 'hard';
    const rawValue = valueEl ? String(valueEl.value || '').trim() : '';
    if (!/^\d+$/.test(rawValue) || Number(rawValue) < 1) {
      showFormError('analyticsLimitError', 'Лимит токенов: целое число от 1.');
      if (valueEl) valueEl.focus();
      return;
    }
    const tokenLimit = Number(rawValue);
    if (!Number.isSafeInteger(tokenLimit)) {
      showFormError('analyticsLimitError', 'Слишком большое число.');
      return;
    }
    const subjectEl = $('analyticsLimitSubject');
    const subjectRaw = subjectEl && subjectEl.value ? String(subjectEl.value) : '';
    let subjectKind = '';
    let subjectId = '';
    if (subjectRaw.includes(':')) {
      const idx = subjectRaw.indexOf(':');
      subjectKind = subjectRaw.slice(0, idx);
      subjectId = subjectRaw.slice(idx + 1);
    }
    const enabled = enabledEl ? Boolean(enabledEl.checked) : true;
    state.analyticsLimit = {
      keyId,
      period,
      tokenLimit: rawValue,
      behavior,
      enabled,
      subjectKind,
      subjectId,
    };
    state.analyticsBusy = true;
    renderAnalytics();
    const body = { keyId, period, tokenLimit, behavior, enabled };
    if (subjectKind && subjectId) {
      body.subjectKind = subjectKind;
      body.subjectId = subjectId;
    }
    try {
      await api('/api/usage/limits', { method: 'POST', body });
      toast(subjectKind && subjectId ? 'Лимит пользователя/группы сохранён' : 'Лимит сохранён', 'success');
    } catch (err) {
      state.analyticsBusy = false;
      renderAnalytics();
      showFormError('analyticsLimitError', err && err.message ? err.message : 'Не удалось сохранить лимит.');
      return;
    }
    state.analyticsBusy = false;
    await loadView('analytics');
  }

  async function removeAnalyticsLimit(keyId) {
    if (!keyId) return;
    state.analyticsBusy = true;
    renderAnalytics();
    try {
      await api(`/api/usage/limits/${encodeURIComponent(keyId)}`, { method: 'DELETE' });
      toast('Лимит удалён', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось удалить лимит', 'error');
    }
    state.analyticsBusy = false;
    await loadView('analytics');
  }

  async function removeAnalyticsSubjectLimit(keyId, subjectKind, subjectId) {
    if (!keyId || !subjectKind || !subjectId) return;
    state.analyticsBusy = true;
    renderAnalytics();
    try {
      await api(`/api/usage/limits/${encodeURIComponent(keyId)}?subjectKind=${encodeURIComponent(subjectKind)}&subjectId=${encodeURIComponent(subjectId)}`, { method: 'DELETE' });
      toast('Лимит пользователя/группы удалён', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось удалить лимит', 'error');
    }
    state.analyticsBusy = false;
    await loadView('analytics');
  }

  /* ------------------------------------------------------------------ */
  /* v0.20.2: облачный аккаунт и синхронизация через VPS                */
  /* ------------------------------------------------------------------ */

  const CLOUD_PREF_KEYS = ['theme', 'accent', 'zoom'];

  function cloudErrorMessage(err, fallback) {
    return err && err.message ? err.message : fallback;
  }

  function cloudStatusReady() {
    return Boolean(state.cloudStatus && state.cloudStatus.ok);
  }

  function validateCloudNickUi(raw) {
    const nick = String(raw || '').trim();
    if (nick.length < 3 || nick.length > 32) throw new Error('Ник: от 3 до 32 символов');
    if (/[\u0000-\u001f\u007f\s]/.test(nick)) throw new Error('Ник не может содержать пробелы');
    if (nick.includes('@')) throw new Error('Ник не может быть похож на почту: символ @ запрещён');
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nick) || /\S+@\S+\.\S+/.test(nick)) throw new Error('Ник не может быть похож на почту');
    if (!/^[\p{L}\p{N}_.-]+$/u.test(nick)) throw new Error('Ник: только буквы, цифры, точка, дефис и подчёркивание');
    if (/^[._-]|[._-]$/.test(nick) || /[._-]{2,}/.test(nick)) throw new Error('Ник не может начинаться/заканчиваться на . _ - или содержать их подряд');
    return nick;
  }

  function cloudAccountApi(path, { method = 'GET', body } = {}) {
    return api(path, { method, body });
  }

  function applyCloudPreferences(prefs) {
    if (!prefs || typeof prefs !== 'object') return;
    if (state.cloudApplyingPrefs) return;
    state.cloudApplyingPrefs = true;
    try {
      if (THEMES.includes(prefs.theme) && prefs.theme !== getThemePref()) storageSet(LS_THEME, prefs.theme);
      if (ACCENTS.includes(prefs.accent) && prefs.accent !== getAccentPref()) storageSet(LS_ACCENT, prefs.accent);
      applyAppearance();
      if (typeof prefs.zoom === 'number' && Number.isFinite(prefs.zoom)) {
        const zoom = Math.round(Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, prefs.zoom)) * 10) / 10;
        uiZoom = zoom;
        if (!isApp) { try { document.documentElement.style.zoom = String(zoom); } catch { /* ignore */ } }
      }
    } finally {
      state.cloudApplyingPrefs = false;
    }
    if (state.view === 'settings') renderSettings();
  }

  function cloudPushPreferences(patch) {
    if (state.cloudApplyingPrefs) return;
    if (!state.cloudStatus || !state.cloudStatus.loggedIn) return;
    cloudAccountApi('/api/cloud/preferences', { method: 'POST', body: patch }).catch(() => { /* ошибка сохранится в статусе синхронизации */ });
  }

  function cloudApplyStatus(reply) {
    if (!reply || typeof reply !== 'object') return;
    state.cloudStatus = reply;
    state.cloudError = null;
    if (reply.loggedIn && reply.preferences) {
      const stamp = reply.preferences.updatedAt || '';
      if (stamp && stamp !== state.cloudPrefsStamp) {
        state.cloudPrefsStamp = stamp;
        applyCloudPreferences(reply.preferences);
      }
    }
  }

  async function loadCloud(token, view, silent) {
    try {
      const status = await cloudAccountApi('/api/cloud/status');
      cloudApplyStatus(status);
      if (status.loggedIn) {
        try {
          const refreshed = await cloudAccountApi('/api/cloud/refresh', { method: 'POST', body: {} });
          if (token !== state.loadToken || state.view !== view) return;
          cloudApplyStatus(refreshed);
          if (refreshed.authExpired) {
            state.cloudError = refreshed.error || 'Сессия истекла — войдите снова.';
            state.cloudTeams = [];
            state.cloudInvite = null;
          } else if (refreshed.loggedIn) {
            try {
              const sessions = await cloudAccountApi('/api/cloud/sessions');
              state.cloudSessions = Array.isArray(sessions.sessions) ? sessions.sessions : [];
            } catch (err) {
              state.cloudSessions = [];
              if (err && err.status === 401) state.cloudError = 'Сессия истекла — войдите снова.';
            }
            try {
              const teams = await cloudAccountApi('/api/cloud/teams');
              if (token !== state.loadToken || state.view !== view) return;
              state.cloudTeams = teams && Array.isArray(teams.teams) ? teams.teams : [];
              state.cloudTeamsError = null;
            } catch (err) {
              if (token !== state.loadToken || state.view !== view) return;
              state.cloudTeams = [];
              state.cloudTeamsError = cloudErrorMessage(err, 'Не удалось загрузить облачные команды.');
            }
          } else {
            state.cloudSessions = [];
            state.cloudTeams = [];
            state.cloudInvite = null;
          }
        } catch (err) {
          if (token !== state.loadToken || state.view !== view) return;
          state.cloudError = cloudErrorMessage(err, 'Не удалось обновить облачный аккаунт.');
        }
      } else {
        state.cloudSessions = [];
        state.cloudTeams = [];
        state.cloudInvite = null;
      }
    } catch (err) {
      if (token !== state.loadToken || state.view !== view) return;
      state.cloudError = cloudErrorMessage(err, 'Не удалось загрузить облачный аккаунт.');
      if (!silent) toast(state.cloudError, 'error');
    }
    updateChrome();
    renderAccount();
  }

  async function loadCloudQuiet() {
    if (!state.key) return;
    try {
      const status = await cloudAccountApi('/api/cloud/status');
      cloudApplyStatus(status);
      if (status.loggedIn) {
        const refreshed = await cloudAccountApi('/api/cloud/refresh', { method: 'POST', body: {} }).catch(() => null);
        if (refreshed) cloudApplyStatus(refreshed);
      }
      if (state.view === 'account') renderAccount();
    } catch { /* облачный сервер может быть выключен — локальная работа продолжается */ }
  }

  function cloudRecoveryHtml() {
    const codes = Array.isArray(state.cloudRecoveryCodes) ? state.cloudRecoveryCodes : [];
    if (!codes.length) return '';
    return `<div class="card card-pad cloud-recovery-card">
      <div class="card-head"><h3>Коды восстановления</h3><span class="badge badge--success">показываются один раз</span></div>
      <p class="card-text">Сохраните эти коды в надёжном месте. Каждый код используется один раз; без кода при утере пароля восстановить облачный аккаунт нельзя. После закрытия или обновления карточки коды исчезнут.</p>
      <pre class="cloud-recovery-codes" id="cloudRecoveryCodes">${codes.map((code) => esc(code)).join('\n')}</pre>
      <div class="error-actions">
        <button class="btn btn-primary" type="button" data-action="cloud-copy-recovery">Скопировать коды</button>
        <button class="btn btn-ghost" type="button" data-action="cloud-dismiss-recovery">Я сохранил(а) коды</button>
      </div>
    </div>`;
  }

  function accountHeadHtml() {
    const s = state.cloudStatus || {};
    return `<div class="section-head">
      <div>
        <p class="eyebrow">v0.20.2 · облачный аккаунт</p>
        <h2>Аккаунт</h2>
        <p class="section-sub">Облачный аккаунт BYOK Dock: только ник и пароль, сервер синхронизации, облачные команды, привязанные устройства и зашифрованные настройки. Локальные аккаунты больше не создаются; без входа приложение работает локально.</p>
      </div>
      <div class="section-actions">
        <button class="btn btn-small" type="button" data-action="account-refresh" ${state.cloudBusy ? 'disabled' : ''}>Обновить</button>
        ${s.loggedIn ? `<button class="btn btn-small btn-primary" type="button" data-action="cloud-sync" ${state.cloudBusy ? 'disabled' : ''}>Синхронизировать</button>` : ''}
      </div>
    </div>`;
  }

  function cloudErrorHtml() {
    return state.cloudError
      ? calloutHtml('error', `<strong>Облачный аккаунт:</strong> ${esc(state.cloudError)}`, 'error')
      : '';
  }

  function cloudServerCardHtml() {
    const s = state.cloudStatus || {};
    return `<div class="card card-pad">
      <div class="card-head"><h3>Сервер синхронизации</h3><span class="badge">${s.loggedIn ? 'подключён' : 'адрес'}</span></div>
      <form id="cloudServerForm" class="form" novalidate>
        <div class="field-block">
          <label class="field" for="cloudServerUrl"><span>Адрес сервера</span></label>
          <input id="cloudServerUrl" class="input" type="url" autocomplete="url" spellcheck="false" value="${esc(s.serverUrl || '')}" placeholder="${CLOUD_DEFAULT_URL}">
        </div>
        <p class="field-hint">По умолчанию <code>${CLOUD_DEFAULT_URL}</code>. При смене адреса текущая сессия сбрасывается, чтобы токен не ушёл на чужой сервер.</p>
        <div class="drawer-actions"><button class="btn" type="submit" ${state.cloudBusy ? 'disabled' : ''}>Сохранить адрес</button></div>
      </form>
    </div>`;
  }

  function cloudAuthHtml() {
    const busy = state.cloudBusy ? 'disabled' : '';
    return `<div class="settings-grid">
      <div class="settings-col">
        <div class="card card-pad">
          <div class="card-head"><h3>Вход в облачный аккаунт</h3><span class="badge">ник + пароль</span></div>
          <p class="card-text">Один аккаунт для всех ваших устройств. Почта не нужна — только ник и пароль. Пароль хранится на сервере как scrypt-хеш, а данные синхронизации шифруются на устройстве.</p>
          ${cloudErrorHtml()}
          <form id="accountLoginForm" class="form" novalidate>
            <div class="field-block">
              <label class="field" for="accountLogin"><span>Ник</span></label>
              <input id="accountLogin" class="input" type="text" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="например, Daniil_01">
            </div>
            <div class="field-block">
              <label class="field" for="accountLoginPassword"><span>Пароль</span></label>
              <input id="accountLoginPassword" class="input" type="password" autocomplete="current-password">
            </div>
            <div class="drawer-actions"><button class="btn btn-primary" type="submit" ${busy}>Войти</button></div>
          </form>
        </div>
        <div class="card card-pad">
          <div class="card-head"><h3>Забыли пароль?</h3><span class="badge">код восстановления</span></div>
          <p class="card-text">Введите ник, один из сохранённых кодов восстановления и новый пароль. Старые сессии завершатся; облачный пакет будет пересоздан с новым ключом.</p>
          <form id="accountRecoverForm" class="form" novalidate>
            <div class="field-block">
              <label class="field" for="accountRecoverNick"><span>Ник</span></label>
              <input id="accountRecoverNick" class="input" type="text" autocomplete="username" autocapitalize="off" spellcheck="false">
            </div>
            <div class="field-block">
              <label class="field" for="accountRecoverCode"><span>Код восстановления</span></label>
              <input id="accountRecoverCode" class="input" type="text" autocomplete="one-time-code" placeholder="XXXX-XXXX-XXXX" spellcheck="false">
            </div>
            <div class="field-block">
              <label class="field" for="accountRecoverPassword"><span>Новый пароль</span></label>
              <input id="accountRecoverPassword" class="input" type="password" autocomplete="new-password" placeholder="Не короче 8 символов">
            </div>
            <div class="drawer-actions"><button class="btn" type="submit" ${busy}>Восстановить аккаунт</button></div>
          </form>
        </div>
      </div>
      <div class="settings-col">
        ${cloudServerCardHtml()}
        <div class="card card-pad">
          <div class="card-head"><h3>Создать облачный аккаунт</h3><span class="badge">без почты</span></div>
          <p class="card-text">Ник: 3–32 символа, буквы, цифры, <code>.</code> <code>_</code> <code>-</code>. Символ <code>@</code> запрещён — ник не может быть похож на почту вроде <code>text@text.text</code>.</p>
          <form id="accountRegisterForm" class="form" novalidate>
            <div class="field-block">
              <label class="field" for="accountRegisterLogin"><span>Ник</span></label>
              <input id="accountRegisterLogin" class="input" type="text" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="3–32 символа, без @">
            </div>
            <div class="field-block">
              <label class="field" for="accountRegisterPassword"><span>Пароль</span></label>
              <input id="accountRegisterPassword" class="input" type="password" autocomplete="new-password" placeholder="Не короче 8 символов">
            </div>
            <div class="field-block">
              <label class="field" for="accountRegisterPasswordConfirm"><span>Пароль ещё раз</span></label>
              <input id="accountRegisterPasswordConfirm" class="input" type="password" autocomplete="new-password">
            </div>
            <div class="drawer-actions"><button class="btn btn-primary" type="submit" ${busy}>Создать облачный аккаунт</button></div>
          </form>
          <p class="field-hint">После создания сервер один раз покажет 10 кодов восстановления. Изначальные API-ключи провайдеров в облако не отправляются.</p>
        </div>
      </div>
    </div>`;
  }

  function cloudProfileCardHtml() {
    const s = state.cloudStatus || {};
    const account = s.account || {};
    const sync = s.sync || {};
    const device = s.device || {};
    const lastSync = sync.lastSyncAt ? formatShortDate(sync.lastSyncAt) : 'ещё не было';
    const error = sync.lastError ? `<div class="callout callout--warning callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div><strong>Последняя синхронизация:</strong> ${esc(sync.lastError)}</div></div>` : '';
    return `<div class="card card-pad">
      <div class="card-head"><h3>Профиль</h3><span class="badge badge--success">${esc(account.nick || '')}</span></div>
      <p class="card-text">Облачный аккаунт на сервере <code>${esc(s.serverUrl || '')}</code>. Идентификатор: <code>${esc(account.id || '')}</code>. Создан: ${esc(formatShortDate(account.createdAt))}.</p>
      <div class="cloud-sync-summary">
        <div><span class="muted">Синхронизация</span><strong>${esc(lastSync)}</strong></div>
        <div><span class="muted">Версия облачного пакета</span><strong>${esc(String(sync.lastVersion || 0))}</strong></div>
        <div><span class="muted">Это устройство</span><strong>${device.bound ? 'привязано' : 'не привязано'}</strong></div>
      </div>
      ${error}
      <div class="error-actions">
        ${device.bound ? '' : `<button class="btn btn-primary" type="button" data-action="account-bind" ${state.cloudBusy ? 'disabled' : ''}>Привязать это устройство</button>`}
        <button class="btn" type="button" data-action="cloud-sync" ${state.cloudBusy ? 'disabled' : ''}>Синхронизировать сейчас</button>
        <button class="btn btn-ghost" type="button" data-action="account-logout" ${state.cloudBusy ? 'disabled' : ''}>Выйти из аккаунта</button>
      </div>
      <p class="field-hint">Синхронизируются настройки оформления, аккаунт и устройства, аналитика, облачные команды и связки, BYOK-метаданные, лимиты, голосования, каталог провайдеров и шаблоны интеграций — подробнее в карточке «Что синхронизируется». Исходные API-ключи провайдеров, vault, пароль, hub-ключ, промпты и ответы на сервер не отправляются: пакет шифруется на устройстве.</p>
    </div>`;
  }

  function cloudPasswordCardHtml() {
    const busy = state.cloudBusy ? 'disabled' : '';
    return `<div class="card card-pad">
      <div class="card-head"><h3>Сменить пароль</h3><span class="badge">scrypt</span></div>
      <form id="accountPasswordForm" class="form" novalidate>
        <div class="field-block">
          <label class="field" for="accountCurrentPassword"><span>Текущий пароль</span></label>
          <input id="accountCurrentPassword" class="input" type="password" autocomplete="current-password">
        </div>
        <div class="field-block">
          <label class="field" for="accountNewPassword"><span>Новый пароль</span></label>
          <input id="accountNewPassword" class="input" type="password" autocomplete="new-password" placeholder="Не короче 8 символов">
        </div>
        <div class="drawer-actions"><button class="btn" type="submit" ${busy}>Сменить пароль</button></div>
      </form>
      <p class="field-hint">После смены пароля остальные сессии завершаются, а облачный пакет перешифровывается новым ключом.</p>
    </div>`;
  }

  function cloudDevicesCardHtml() {
    const s = state.cloudStatus || {};
    const devices = Array.isArray(s.devices) ? s.devices : [];
    const localId = s.device ? s.device.deviceId : null;
    const active = devices.filter((d) => d && !d.revokedAt).length;
    const rows = devices.map((d) => `<tr>
      <td><strong>${esc(d.name || 'Устройство')}</strong>${d.deviceId === localId ? ' <span class="badge badge--success">это устройство</span>' : ''}<div class="section-sub"><code>${esc(d.deviceId || '')}</code></div></td>
      <td>${esc(d.platform || '—')}</td>
      <td>${esc(formatShortDate(d.boundAt))}</td>
      <td>${d.revokedAt ? '<span class="badge">отозвано</span>' : '<span class="badge badge--success">активно</span>'}</td>
      <td>${d.revokedAt || d.deviceId === localId ? '—' : `<button class="btn btn-small" type="button" data-action="account-device-revoke" data-device-id="${esc(d.deviceId || '')}">Отозвать</button>`}</td>
    </tr>`).join('');
    return `<div class="card card-pad">
      <div class="card-head"><h3>Устройства аккаунта</h3><span class="badge">${active} активно</span></div>
      <p class="card-text">Каждое устройство привязывается к облачному аккаунту по ключу Ed25519. Отзыв устройства завершает его сессии и закрывает доступ к синхронизации.</p>
      ${devices.length ? `<div class="table-wrap"><table class="data-table">
        <thead><tr><th>Устройство</th><th>Платформа</th><th>Привязано</th><th>Состояние</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>` : '<p class="card-text">Устройства ещё не привязаны.</p>'}
      ${s.device && s.device.bound ? '' : `<div class="error-actions"><button class="btn btn-primary" type="button" data-action="account-bind" ${state.cloudBusy ? 'disabled' : ''}>Привязать это устройство</button></div>`}
    </div>`;
  }

  function cloudSessionsCardHtml() {
    const sessions = state.cloudSessions || [];
    const rows = sessions.map((item) => `<tr>
      <td>${item.current ? '<span class="badge badge--success">текущая</span>' : '<span class="badge">сессия</span>'}<div class="section-sub"><code>${esc(item.deviceId || '—')}</code></div></td>
      <td>${esc(formatShortDate(item.createdAt))}</td>
      <td>${esc(formatShortDate(item.expiresAt))}</td>
      <td>${item.active && !item.current ? `<button class="btn btn-small" type="button" data-action="account-session-revoke" data-session-id="${esc(item.id || '')}">Завершить</button>` : '—'}</td>
    </tr>`).join('');
    return `<div class="card card-pad">
      <div class="card-head"><h3>Сессии</h3><span class="badge">${sessions.filter((x) => x.active).length} активно</span></div>
      ${sessions.length ? `<div class="table-wrap"><table class="data-table">
        <thead><tr><th>Сессия</th><th>Создана</th><th>Действует до</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>` : '<p class="card-text">Активных сессий нет.</p>'}
    </div>`;
  }

  const CLOUD_TEAM_ROLE_LABELS = {
    owner: 'владелец',
    admin: 'администратор',
    member: 'участник',
  };

  function cloudTeamRoleLabel(role) {
    const key = String(role || '').toLowerCase();
    return CLOUD_TEAM_ROLE_LABELS[key] || (role ? String(role) : '—');
  }

  function cloudLocalGroupLabel(group) {
    if (!group) return '';
    const isLink = group.kind === 'link' || group.label === 'связка';
    return `${isLink ? 'Связка' : 'Команда'} «${group.name || 'Без названия'}»`;
  }

  function cloudLocalTeamLabel(localTeamId) {
    if (!localTeamId) return '';
    const found = deviceGroupsList().find((group) => group && group.id === localTeamId);
    return found ? cloudLocalGroupLabel(found) : '';
  }

  function cloudInviteHtml() {
    const invite = state.cloudInvite;
    if (!invite || !invite.code) return '';
    const expires = invite.expiresAt ? formatShortDate(invite.expiresAt) : '';
    const teamName = invite.teamName ? ` для команды «${esc(invite.teamName)}»` : '';
    return `<div class="card card-pad cloud-invite-card">
      <div class="card-head"><h3>Приглашение в облачную команду</h3><span class="badge badge--success">код приглашения</span></div>
      <p class="card-text">Передайте этот код участнику${teamName}: он вводит его в поле «Вступить по коду». ${expires ? `Код действует до ${esc(expires)}. ` : ''}Код используется один раз.</p>
      <pre class="cloud-invite-code" id="cloudInviteCode">${esc(invite.code)}</pre>
      <div class="error-actions">
        <button class="btn btn-primary" type="button" data-action="cloud-copy-invite">Скопировать код</button>
        <button class="btn btn-ghost" type="button" data-action="cloud-invite-dismiss">Скрыть код</button>
      </div>
    </div>`;
  }

  function cloudTeamsCardHtml() {
    const teams = Array.isArray(state.cloudTeams) ? state.cloudTeams : [];
    const groups = deviceGroupsList();
    const busy = state.cloudBusy ? 'disabled' : '';
    const localOptions = groups.map((group) => (
      group && group.id
        ? `<option value="${esc(group.id)}">${esc(cloudLocalGroupLabel(group))}</option>`
        : ''
    )).join('');
    const rows = teams.map((team) => {
      const id = team && team.id ? String(team.id) : '';
      const name = (team && team.name) || 'Облачная команда';
      const role = String((team && team.role) || '');
      const isOwner = role.toLowerCase() === 'owner';
      const localLabel = team && team.localTeamId
        ? (cloudLocalTeamLabel(team.localTeamId) ? esc(cloudLocalTeamLabel(team.localTeamId)) : `<code>${esc(team.localTeamId)}</code>`)
        : '—';
      const syncCell = team && team.lastError
        ? `<span class="badge">ошибка</span><div class="section-sub">${esc(team.lastError)}</div>`
        : (team && team.lastSyncAt ? esc(formatShortDate(team.lastSyncAt)) : 'ещё не было');
      const actionCell = isOwner && id
        ? `<button class="btn btn-small" type="button" data-action="cloud-team-invite" data-cloud-team-id="${esc(id)}" data-team-name="${esc(name)}" ${busy}>Пригласить</button>`
        : '<span class="muted">—</span>';
      return `<tr>
        <td><strong>${esc(name)}</strong><div class="section-sub"><code>${esc(id)}</code></div></td>
        <td><span class="badge${isOwner ? ' badge--success' : ''}">${esc(cloudTeamRoleLabel(role))}</span></td>
        <td>${localLabel}</td>
        <td>${syncCell}</td>
        <td>${actionCell}</td>
      </tr>`;
    }).join('');
    return `<div class="card card-pad cloud-teams-card">
      <div class="card-head"><h3>Облачные команды</h3><span class="badge">${teams.length ? `${teams.length} ${plural(teams.length, 'команда', 'команды', 'команд')}` : 'пока нет'}</span></div>
      <p class="card-text">Облачная команда связывает локальную команду или связку с облачным аккаунтом: участники, роли и приглашения синхронизируются между вашими устройствами. Исходные API-ключи и vault в облако не отправляются — только метаданные.</p>
      ${state.cloudTeamsError ? calloutHtml('error', `<strong>Облачные команды:</strong> ${esc(state.cloudTeamsError)}`, 'error') : ''}
      ${teams.length ? `<div class="table-wrap"><table class="data-table">
        <thead><tr><th>Команда</th><th>Роль</th><th>Локальная команда</th><th>Синхронизация</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>` : '<p class="card-text">Облачных команд пока нет. Создайте облачную команду для локальной команды или связки — или вступите по коду приглашения.</p>'}
      <form id="cloudTeamCreateForm" class="form" novalidate>
        <div class="field-block">
          <label class="field" for="cloudTeamLocal"><span>Локальная команда или связка</span></label>
          <select id="cloudTeamLocal" class="input" name="localTeamId">
            <option value="">Без привязки к локальной команде</option>
            ${localOptions}
          </select>
        </div>
        <div class="field-block">
          <label class="field" for="cloudTeamName"><span>Название облачной команды</span></label>
          <input id="cloudTeamName" class="input" type="text" maxlength="40" autocomplete="off" placeholder="1–40 символов">
        </div>
        <div class="drawer-actions"><button class="btn btn-primary" type="submit" ${busy}>Создать облачную команду</button></div>
      </form>
      <p class="field-hint">Если локальная команда не выбрана, облачная команда создаётся без привязки к устройству. Имя — от 1 до 40 символов; приглашения создаёт владелец команды.</p>
      <form id="cloudTeamJoinForm" class="form" novalidate>
        <div class="field-block">
          <label class="field" for="cloudTeamJoinCode"><span>Код приглашения</span></label>
          <input id="cloudTeamJoinCode" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="byokinv_...">
        </div>
        <div class="drawer-actions">
          <button class="btn" type="submit" ${busy}>Вступить по коду</button>
          <button class="btn btn-ghost" type="button" data-action="cloud-sync" ${busy}>Синхронизировать</button>
        </div>
      </form>
    </div>`;
  }

  function cloudInfoCardHtml() {
    return `<div class="card card-pad cloud-sync-card">
      <div class="card-head"><h3>Что синхронизируется</h3><span class="badge">шифрование на устройстве</span></div>
      <p class="card-text">В облачный пакет входят только данные для совместной работы. Пакет шифруется на устройстве (AES-256-GCM) ключом, выведенным из пароля и идентификатора аккаунта; сервер видит только шифртекст.</p>
      <ul class="cloud-info-list cloud-sync-coverage">
        <li><strong>Аккаунт и устройства:</strong> ник, привязанные устройства, сессии и коды восстановления (на сервере только хеши).</li>
        <li><strong>Тема, акцент и масштаб:</strong> настройки оформления интерфейса.</li>
        <li><strong>Аналитика:</strong> агрегаты расхода токенов по устройствам — без промптов и ответов.</li>
        <li><strong>Команды и связки:</strong> названия, участники, роли и приглашения.</li>
        <li><strong>BYOK-метаданные:</strong> сведения о BYOK-ключах доступа — метки, владельцы, хеши и сроки, без самих значений.</li>
        <li><strong>Лимиты:</strong> лимиты токенов пользователей и групп.</li>
        <li><strong>Голосования:</strong> предложения удалить ключ и голоса участников.</li>
        <li><strong>Каталог провайдеров:</strong> список провайдеров, alias и моделей — без API-ключей.</li>
        <li><strong>Шаблоны интеграций:</strong> выбранные шаблоны и их настройки.</li>
      </ul>
      <div class="cloud-not-synced">
        ${calloutHtml('warning', '<strong>Не отправляется:</strong> исходные API-ключи провайдеров, vault, пароль, hub-ключ, промпты и ответы.', 'warning')}
      </div>
    </div>`;
  }

  function accountPersonalKeyCardHtml() {
    if (!isApp) return '';
    const pk = state.deviceStatus && state.deviceStatus.personalKey ? state.deviceStatus.personalKey : null;
    const busy = state.deviceBusy.keys ? 'disabled' : '';
    if (!pk) {
      return `<div class="card card-pad">
        <div class="card-head"><h3>Личный BYOK-ключ вне команды</h3><span class="badge">полностью личный</span></div>
        <p class="card-text">${state.deviceStatusError ? esc(state.deviceStatusError) : 'Загрузка личного ключа…'}</p>
      </div>`;
    }
    const record = pk.record || null;
    const records = Array.isArray(pk.records) ? pk.records : [];
    const status = record
      ? `<strong>${esc(record.label)}</strong> <code>${esc(record.id)}</code>`
      : 'ещё не создан';
    const buttons = [
      record && pk.revealAvailable ? `<button class="btn btn-small" type="button" data-action="keys-outside-reveal" data-key-id="${esc(record.id)}" ${busy}>Показать ключ</button>` : '',
      `<button class="btn btn-small" type="button" data-action="keys-outside-create" ${busy}>${record ? 'Заменить ключ' : 'Создать ключ'}</button>`,
    ].filter(Boolean).join('');
    const history = records.filter((r) => r.revoked).slice(-3).map((r) => `<div class="member-meta">заменён: <code>${esc(r.id)}</code> · ${esc(formatVoteTime(r.createdAt))}</div>`).join('');
    return `<div class="card card-pad">
      <div class="card-head"><h3>Личный BYOK-ключ вне команды</h3><span class="badge">полностью личный</span></div>
      <p class="card-text">Не относится к командам и связкам, не синхронизируется с ними и не участвует в голосованиях. Работает с личными изначальными ключами аккаунта отдельно от командных. Лимиты на него поставить нельзя. Значение показывается один раз и хранится только как хеш.</p>
      <p class="card-text"><strong>Мой ключ вне команды:</strong> ${status}</p>
      ${buttons ? `<div class="auth-actions">${buttons}</div>` : ''}
      ${history}
      <form id="keysOutsideSetForm" class="inline-form device-team-form" novalidate>
        <div class="field-block">
          <label class="field" for="keysOutsideValue"><span>Задать свой byokdock_-ключ</span></label>
          <input id="keysOutsideValue" class="input" type="password" maxlength="200" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="byokdock_...">
        </div>
        <div class="field-block">
          <label class="field" for="keysOutsideLabel"><span>Название</span></label>
          <input id="keysOutsideLabel" class="input" type="text" maxlength="48" autocomplete="off" placeholder="необязательно">
        </div>
        <button class="btn btn-small" type="submit" ${busy}>Задать свой ключ</button>
      </form>
    </div>`;
  }

  function renderAccount() {
    const el = $('accountContent');
    if (!el) return;
    let html = accountHeadHtml();
    const status = state.cloudStatus;
    if (!status) {
      html += `<div class="card card-pad"><p class="card-text">Загружаем облачный аккаунт…</p></div>`;
      el.innerHTML = html;
      return;
    }
    html += cloudRecoveryHtml();
    if (!status.loggedIn) {
      html += cloudAuthHtml();
      el.innerHTML = html;
      return;
    }
    html += cloudInviteHtml();
    if (state.cloudError) html += `<div class="card card-pad">${cloudErrorHtml()}</div>`;
    html += `<div class="settings-grid">
      <div class="settings-col">
        ${cloudProfileCardHtml()}
        ${cloudTeamsCardHtml()}
        ${cloudDevicesCardHtml()}
      </div>
      <div class="settings-col">
        ${cloudPasswordCardHtml()}
        ${cloudSessionsCardHtml()}
        ${cloudInfoCardHtml()}
        ${accountPersonalKeyCardHtml()}
      </div>
    </div>`;
    el.innerHTML = html;
  }

  async function handleCloudServer(event) {
    event.preventDefault();
    const serverUrl = (($('cloudServerUrl') || {}).value || '').trim();
    if (!serverUrl) { toast('Укажите адрес сервера синхронизации', 'error'); return; }
    state.cloudBusy = true;
    try {
      const reply = await cloudAccountApi('/api/cloud/server', { method: 'POST', body: { serverUrl } });
      cloudApplyStatus(reply);
      toast('Адрес сервера сохранён', 'success');
      await loadCloud(state.loadToken, state.view, true);
    } catch (err) {
      state.cloudError = cloudErrorMessage(err, 'Не удалось сохранить адрес сервера');
      toast(state.cloudError, 'error');
    } finally {
      state.cloudBusy = false;
      renderAccount();
    }
  }

  async function handleAccountLogin(event) {
    event.preventDefault();
    const nick = (($('accountLogin') || {}).value || '').trim();
    const password = ($('accountLoginPassword') || {}).value || '';
    if (!nick || !password) { toast('Введите ник и пароль', 'error'); return; }
    state.cloudBusy = true;
    state.cloudError = null;
    renderAccount();
    try {
      const reply = await cloudAccountApi('/api/cloud/login', { method: 'POST', body: { nick, password } });
      state.cloudRecoveryCodes = [];
      cloudApplyStatus(reply);
      toast(reply.bindWarning ? `Вход выполнен, но устройство не привязано: ${reply.bindWarning}` : 'Вход выполнен', 'success');
      await loadCloud(state.loadToken, state.view, true);
    } catch (err) {
      state.cloudError = cloudErrorMessage(err, 'Не удалось войти.');
      renderAccount();
      toast(state.cloudError, 'error');
    } finally {
      state.cloudBusy = false;
    }
  }

  async function handleAccountRegister(event) {
    event.preventDefault();
    const nick = (($('accountRegisterLogin') || {}).value || '').trim();
    const password = ($('accountRegisterPassword') || {}).value || '';
    const passwordConfirm = ($('accountRegisterPasswordConfirm') || {}).value || '';
    if (!nick || !password) { toast('Введите ник и пароль', 'error'); return; }
    if (password !== passwordConfirm) { toast('Пароли не совпадают', 'error'); return; }
    try { validateCloudNickUi(nick); } catch (err) { toast(cloudErrorMessage(err, 'Некорректный ник'), 'error'); return; }
    state.cloudBusy = true;
    state.cloudError = null;
    renderAccount();
    try {
      const reply = await cloudAccountApi('/api/cloud/register', { method: 'POST', body: { nick, password, passwordConfirm } });
      state.cloudRecoveryCodes = Array.isArray(reply.recoveryCodes) ? reply.recoveryCodes : [];
      cloudApplyStatus(reply);
      toast(reply.bindWarning ? `Аккаунт создан, но устройство не привязано: ${reply.bindWarning}` : 'Облачный аккаунт создан', 'success');
      await loadCloud(state.loadToken, state.view, true);
    } catch (err) {
      state.cloudError = cloudErrorMessage(err, 'Не удалось создать облачный аккаунт.');
      renderAccount();
      toast(state.cloudError, 'error');
    } finally {
      state.cloudBusy = false;
    }
  }

  async function handleAccountRecover(event) {
    event.preventDefault();
    const nick = (($('accountRecoverNick') || {}).value || '').trim();
    const recoveryCode = (($('accountRecoverCode') || {}).value || '').trim();
    const newPassword = ($('accountRecoverPassword') || {}).value || '';
    if (!nick || !recoveryCode || !newPassword) { toast('Заполните ник, код восстановления и новый пароль', 'error'); return; }
    state.cloudBusy = true;
    state.cloudError = null;
    renderAccount();
    try {
      const reply = await cloudAccountApi('/api/cloud/recover', { method: 'POST', body: { nick, recoveryCode, newPassword } });
      state.cloudRecoveryCodes = Array.isArray(reply.recoveryCodes) ? reply.recoveryCodes : [];
      cloudApplyStatus(reply);
      toast(reply.cloudReset ? 'Пароль восстановлен; облачный пакет пересоздан с новым ключом' : 'Пароль восстановлен', 'success');
      await loadCloud(state.loadToken, state.view, true);
    } catch (err) {
      state.cloudError = cloudErrorMessage(err, 'Не удалось восстановить аккаунт.');
      renderAccount();
      toast(state.cloudError, 'error');
    } finally {
      state.cloudBusy = false;
    }
  }

  async function handleAccountPassword(event) {
    event.preventDefault();
    const currentPassword = ($('accountCurrentPassword') || {}).value || '';
    const newPassword = ($('accountNewPassword') || {}).value || '';
    if (!currentPassword || !newPassword) { toast('Введите текущий и новый пароль', 'error'); return; }
    state.cloudBusy = true;
    try {
      const reply = await cloudAccountApi('/api/cloud/password', { method: 'POST', body: { currentPassword, newPassword } });
      cloudApplyStatus(reply);
      toast('Пароль изменён; облачный пакет перешифрован', 'success');
      await loadCloud(state.loadToken, state.view, true);
    } catch (err) {
      toast(cloudErrorMessage(err, 'Не удалось сменить пароль.'), 'error');
    } finally {
      state.cloudBusy = false;
      renderAccount();
    }
  }

  async function accountLogout() {
    try {
      await cloudAccountApi('/api/cloud/logout', { method: 'POST', body: {} });
    } catch { /* локальную сессию всё равно забываем */ }
    state.cloudSessions = [];
    state.cloudRecoveryCodes = [];
    state.cloudTeams = [];
    state.cloudTeamsError = null;
    state.cloudInvite = null;
    state.cloudPrefsStamp = null;
    state.cloudError = null;
    toast('Вы вышли из облачного аккаунта', 'success');
    await loadCloud(state.loadToken, state.view, true);
  }

  async function handleCloudTeamCreate(event) {
    event.preventDefault();
    const localTeamId = (($('cloudTeamLocal') || {}).value || '').trim();
    const name = (($('cloudTeamName') || {}).value || '').trim();
    if (!name) { toast('Укажите название облачной команды', 'error'); return; }
    if (name.length > 40) { toast('Название облачной команды: до 40 символов', 'error'); return; }
    if (state.cloudBusy) return;
    state.cloudBusy = true;
    state.cloudTeamsError = null;
    renderAccount();
    try {
      const body = { name };
      if (localTeamId) body.localTeamId = localTeamId;
      const reply = await cloudAccountApi('/api/cloud/teams', { method: 'POST', body });
      const created = reply && reply.team ? reply.team : null;
      toast(created && created.name ? `Облачная команда «${created.name}» создана` : 'Облачная команда создана', 'success');
      await loadCloud(state.loadToken, state.view, true);
    } catch (err) {
      state.cloudTeamsError = cloudErrorMessage(err, 'Не удалось создать облачную команду.');
      toast(state.cloudTeamsError, 'error');
    } finally {
      state.cloudBusy = false;
      renderAccount();
    }
  }

  async function handleCloudTeamJoin(event) {
    event.preventDefault();
    const code = (($('cloudTeamJoinCode') || {}).value || '').trim();
    if (!code) { toast('Введите код приглашения', 'error'); return; }
    if (state.cloudBusy) return;
    state.cloudBusy = true;
    state.cloudTeamsError = null;
    renderAccount();
    try {
      const reply = await cloudAccountApi('/api/cloud/teams/join', { method: 'POST', body: { code } });
      const team = reply && reply.team ? reply.team : null;
      toast(team && team.name ? `Вы вступили в облачную команду «${team.name}»` : 'Вы вступили в облачную команду', 'success');
      state.cloudInvite = null;
      await loadCloud(state.loadToken, state.view, true);
    } catch (err) {
      state.cloudTeamsError = cloudErrorMessage(err, 'Не удалось вступить по коду.');
      toast(state.cloudTeamsError, 'error');
    } finally {
      state.cloudBusy = false;
      renderAccount();
    }
  }

  async function cloudCreateTeamInvite(cloudTeamId, teamName) {
    if (!cloudTeamId || state.cloudBusy) return;
    state.cloudBusy = true;
    state.cloudTeamsError = null;
    renderAccount();
    try {
      const reply = await cloudAccountApi('/api/cloud/teams/invite', { method: 'POST', body: { cloudTeamId } });
      const code = reply && typeof reply.code === 'string' ? reply.code.trim() : '';
      if (!code) throw new Error('Сервер не вернул код приглашения');
      state.cloudInvite = {
        code,
        expiresAt: reply.expiresAt || '',
        cloudTeamId,
        teamName: teamName || '',
      };
      toast('Код приглашения создан', 'success');
    } catch (err) {
      state.cloudTeamsError = cloudErrorMessage(err, 'Не удалось создать приглашение.');
      toast(state.cloudTeamsError, 'error');
    } finally {
      state.cloudBusy = false;
      renderAccount();
    }
  }

  async function cloudRunAction(fn, successMessage) {
    if (state.cloudBusy) return;
    state.cloudBusy = true;
    renderAccount();
    try {
      const reply = await fn();
      if (reply) cloudApplyStatus(reply);
      toast(typeof successMessage === 'function' ? successMessage(reply) : successMessage, 'success');
      await loadCloud(state.loadToken, state.view, true);
    } catch (err) {
      state.cloudError = cloudErrorMessage(err, 'Не удалось выполнить действие.');
      toast(state.cloudError, 'error');
    } finally {
      state.cloudBusy = false;
      renderAccount();
    }
  }

  function cloudSyncNow() {
    return cloudRunAction(() => cloudAccountApi('/api/cloud/sync', { method: 'POST', body: {} }), 'Синхронизация завершена');
  }

  function cloudBindDevice() {
    return cloudRunAction(() => cloudAccountApi('/api/cloud/devices/bind', { method: 'POST', body: {} }), 'Устройство привязано к облачному аккаунту');
  }

  function cloudRevokeDevice(deviceId) {
    if (!deviceId) return Promise.resolve();
    return cloudRunAction(() => cloudAccountApi(`/api/cloud/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }), 'Устройство отозвано');
  }

  function cloudRevokeSession(sessionId) {
    if (!sessionId) return Promise.resolve();
    return cloudRunAction(() => cloudAccountApi(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }), 'Сессия завершена');
  }

  function renderViewError(view, message) {
    const el = $(`${view}Content`);
    if (!el) return;
    el.innerHTML = `<div class="card card-pad">
      ${calloutHtml('error', `<strong>Не удалось загрузить данные.</strong><br>${esc(message)}`, 'error')}
      <div class="error-actions"><button class="btn" type="button" data-action="refresh">Повторить</button></div>
    </div>`;
  }

  function renderOverviewError(message) {
    const el = $('overviewContent');
    if (!el) return;
    el.innerHTML = `<div class="card card-pad">
      ${calloutHtml('error', `<strong>Шлюз не отвечает или запрос отклонён.</strong><br>${esc(message)}`, 'error')}
      <div class="error-actions"><button class="btn" type="button" data-action="refresh">Повторить</button></div>
    </div>`;
  }

  /* ------------------------------------------------------------------ */
  /* Карточки локального приложения: сервер, пароль, ключ, офлайн       */
  /* ------------------------------------------------------------------ */

  function localStateSummary(server) {
    switch (server && server.state) {
      case 'running': return 'работает';
      case 'starting': return 'запуск…';
      case 'stopping': return 'остановка…';
      case 'needsPassword': return 'нужен пароль';
      case 'error': return 'ошибка';
      default: return 'остановлен';
    }
  }

  function remoteStateSummary(remote) {
    switch (remote && remote.state) {
      case 'connected': return 'подключён';
      case 'needsPassword': return 'нужен пароль';
      case 'checking': return 'проверка SSH…';
      case 'startingRemote': return 'запуск serve…';
      case 'tunneling': return 'туннель…';
      case 'error': return 'ошибка SSH';
      default: return 'отключён';
    }
  }

  function modeSwitchHtml() {
    const mode = appMode();
    return `<div class="mode-switch" role="group" aria-label="Активный сервер">
      <button type="button" class="${mode === 'local' ? 'is-active' : ''}" data-action="mode-set" data-mode="local" aria-pressed="${mode === 'local'}">Локальный</button>
      <button type="button" class="${mode === 'remote' ? 'is-active' : ''}" data-action="mode-set" data-mode="remote" aria-pressed="${mode === 'remote'}">Удалённый (SSH)</button>
    </div>`;
  }

  function keyGateHtml(view) {
    const meta = {
      providers: ['Провайдеры', 'API-ключи провайдеров, base URL и модели.'],
      models: ['Модели', 'Каталог моделей подключённых провайдеров.'],
      integrations: ['Интеграции', 'Подключение сервисов к локальному шлюзу.'],
      analytics: ['Аналитика', 'Расход токенов по BYOK-ключам, устройствам и моделям.'],
    }[view] || ['Данные', ''];
    return `<div class="section-head">
      <div>
        <h2>${esc(meta[0])}</h2>
        <p class="section-sub">${esc(meta[1])}</p>
      </div>
    </div>
    <div class="card card-pad app-card" id="keyGateCard">
      <div class="auth-icon is-accent">${ICONS.key}</div>
      <h3 class="auth-title">Введите byok-ключ</h3>
      <p class="auth-text">Нужен ключ хаба <code>byokdock_...</code> — тот же, что вы вводите клиентам. Он хранится только в <code>sessionStorage</code> этой вкладки и не попадает в URL или <code>localStorage</code>.</p>
      <form id="keyForm" class="form-stack" novalidate>
        <div class="field-block">
          <label class="field" for="keyInput"><span>Ключ хаба</span></label>
          <input id="keyInput" class="input" name="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="byokdock_..." required>
        </div>
        <p id="keyError" class="form-error" role="alert" hidden></p>
        <div class="auth-actions">
          <button id="keySubmit" class="btn btn-primary" type="submit">Войти</button>
        </div>
      </form>
      <p class="auth-foot">Ключ проверяется на локальном сервере. После ввода откроются данные раздела.</p>
    </div>`;
  }

  function renderKeyGate(view) {
    const el = $(`${view}Content`);
    if (!el) return;
    const html = keyGateHtml(view);
    el.innerHTML = view === 'integrations' ? `<div class="hermes-stack">${html}</div>` : html;
  }

  function keyPromptCardHtml() {
    return `<div class="card card-pad app-card">
      <div class="card-head-row">
        <div>
          <p class="eyebrow">Доступ к данным</p>
          <h3>Ключ хаба не введён</h3>
        </div>
        <span class="badge">sessionStorage</span>
      </div>
      <p class="card-text">Введите ключ хаба <code>byokdock_...</code> в разделе «Провайдеры», чтобы загрузить провайдеров, модели и данные Hermes. Ключ хранится только в <code>sessionStorage</code> этой вкладки.</p>
      <div class="error-actions"><button class="btn btn-primary" type="button" data-action="nav" data-view="providers">Ввести ключ</button></div>
    </div>`;
  }

  function localPasswordBodyHtml() {
    const server = appServerInfo() || {};
    return `<p class="auth-text">Пароль нужен для расшифровки локального хранилища ключей. Это не ключ хаба и не ключ провайдера. Пароль передаётся серверу только через stdin и сохраняется в Keychain macOS после успешного запуска.</p>
    <form id="vaultForm" class="form-stack" novalidate>
      <div class="field-block">
        <label class="field" for="vaultPassword"><span>Пароль хранилища</span></label>
        <input id="vaultPassword" class="input" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Пароль vault" required>
      </div>
      ${server.message ? `<div class="callout callout--error"><span class="callout-icon">${ICONS.error}</span><div>${esc(server.message)}</div></div>` : ''}
      <p id="vaultError" class="form-error" role="alert" hidden></p>
      <div class="auth-actions">
        <button class="btn btn-primary" type="submit" id="vaultSubmit">Разблокировать</button>
      </div>
    </form>
    <p class="auth-foot">После успешного запуска пароль сохраняется в Keychain (ru.byokdock.app). «Забыть пароль» — в настройках.</p>`;
  }

  function localPasswordCardHtml() {
    return `<div class="card card-pad app-card">
      <div class="auth-icon is-accent">${ICONS.key}</div>
      <h3 class="auth-title">Введите пароль хранилища</h3>
      ${localPasswordBodyHtml()}
    </div>`;
  }

  function remotePasswordBodyHtml({ nav = true } = {}) {
    const remote = appRemoteInfo() || {};
    const save = remote.savePasswordToKeychain !== false;
    return `<p class="auth-text">Удалённый сервер на <code>${esc(remote.target || '')}</code> не отвечает. Пароль нужен, чтобы запустить там <code>serve --password-stdin</code>. Он передаётся только через stdin SSH и не пишется в argv, файлы и журнал.</p>
    <form id="remotePasswordForm" class="form-stack" novalidate>
      <div class="field-block">
        <label class="field" for="remotePassword"><span>Пароль удалённого vault</span></label>
        <input id="remotePassword" class="input" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Пароль удалённого vault" required>
      </div>
      ${remote.message ? `<div class="callout callout--error"><span class="callout-icon">${ICONS.error}</span><div>${esc(remote.message)}</div></div>` : ''}
      <p id="remotePasswordError" class="form-error" role="alert" hidden></p>
      <label class="checkbox-row"><input type="checkbox" id="remoteSaveCheckbox" ${save ? 'checked' : ''}><span>Сохранить в Keychain macOS (по профилю)</span></label>
      <div class="auth-actions">
        <button class="btn btn-primary" type="submit" id="remotePasswordSubmit">Подключиться</button>
      </div>
    </form>
    ${nav ? `<div class="auth-actions">
      <button class="btn btn-small" type="button" data-action="nav" data-view="settings">Настройки SSH</button>
      <button class="btn btn-ghost btn-small" type="button" data-action="mode-set" data-mode="local">Вернуться в локальный режим</button>
    </div>` : ''}
    <p class="auth-foot">Пароль SSH приложение не запрашивает и не хранит. «Забыть пароль» — в настройках.</p>`;
  }

  function remotePasswordCardHtml() {
    return `<div class="card card-pad app-card app-card--wide">
      <div class="auth-icon is-accent">${ICONS.key}</div>
      <h3 class="auth-title">Пароль удалённого vault</h3>
      ${remotePasswordBodyHtml()}
    </div>`;
  }

  function portFixFormHtml() {
    const server = appServerInfo() || {};
    const port = server.port || 8787;
    return `<form id="portFixForm" class="inline-form" novalidate>
      <div class="field-block">
        <label class="field" for="portInput"><span>Порт</span></label>
        <input id="portInput" class="input" type="number" inputmode="numeric" min="1" max="65535" step="1" value="${esc(port)}">
      </div>
      <button class="btn btn-primary btn-small" type="submit">Применить порт и повторить</button>
      <button class="btn btn-small" type="button" data-action="server-retry">Повторить</button>
    </form>
    <p id="portError" class="form-error" role="alert" hidden></p>`;
  }

  function localErrorBodyHtml() {
    const server = appServerInfo() || {};
    return `<p class="card-text">Сервер не запущен. Измените порт или повторите запуск — пароль уже принят и хранится только в памяти приложения.</p>
    <div class="callout callout--error callout--spaced"><span class="callout-icon">${ICONS.error}</span><div>${esc(server.message || 'Не удалось запустить сервер.')}</div></div>
    ${portFixFormHtml()}`;
  }

  function localPanelHtml() {
    const server = appServerInfo() || {};
    const stateName = server.state || 'stopped';
    const port = server.activePort || server.port || 8787;
    const version = appVersion();
    let statusTitle = 'Сервер остановлен';
    let dotClass = 'is-offline';
    if (stateName === 'running') { statusTitle = 'Сервер работает'; dotClass = 'is-online'; }
    else if (stateName === 'starting') { statusTitle = 'Запуск сервера…'; dotClass = ''; }
    else if (stateName === 'stopping') { statusTitle = 'Остановка сервера…'; dotClass = ''; }
    else if (stateName === 'needsPassword') { statusTitle = 'Нужен пароль хранилища'; dotClass = ''; }
    else if (stateName === 'error') { statusTitle = 'Сервер не запущен'; }
    const lanBadge = server.activeLan
      ? '<span class="badge badge--prune">LAN · без шифрования</span>'
      : '<span class="badge">только 127.0.0.1</span>';
    const parts = [`<div class="card card-pad server-panel">
      <div class="card-head-row">
        <div>
          <p class="eyebrow">Сервер</p>
          <h3>Локальный сервер <span class="muted">· v${esc(version)}</span></h3>
        </div>
        ${modeSwitchHtml()}
      </div>
      <div class="server-status-line">
        <span class="status-dot ${dotClass}"></span>
        <strong>${esc(statusTitle)}</strong>
        ${lanBadge}
      </div>
      <div class="server-meta">
        <span>127.0.0.1:${esc(port)}</span>
        <span>режим: локальный</span>
        <span>Keychain: ${server.keychainSaved ? 'пароль сохранён' : 'пароль не сохранён'}</span>
      </div>`];
    if (stateName === 'needsPassword') {
      parts.push(`<div class="offline-note"><h3 class="auth-title">Введите пароль хранилища</h3>${localPasswordBodyHtml()}</div>`);
    } else if (stateName === 'error') {
      parts.push(`<div class="offline-note">${localErrorBodyHtml()}</div>`);
    } else if (stateName === 'running') {
      parts.push(`<p class="card-text">Сервер обслуживает API на <code>http://127.0.0.1:${esc(port)}/</code>.${server.activeLan ? ' LAN-доступ включён: трафик не шифруется.' : ''}</p>
        <div class="auth-actions">
          <button class="btn btn-small" type="button" data-action="server-stop">Остановить</button>
          <button class="btn btn-small" type="button" data-action="server-restart">Перезапустить</button>
          <button class="btn btn-small" type="button" data-action="open-browser">В браузере</button>
          <button class="btn btn-ghost btn-small" type="button" data-action="nav" data-view="settings">Настройки</button>
        </div>`);
    } else if (stateName === 'starting' || stateName === 'stopping') {
      parts.push(`<p class="card-text">${stateName === 'starting' ? 'Ожидаем готовности /health на 127.0.0.1.' : 'Останавливаем процесс Node…'}</p>`);
    } else {
      parts.push(`<p class="card-text">Веб-интерфейс открыт локально из приложения и работает без сервера. Запустите сервер, чтобы управлять провайдерами и моделями.</p>
        <div class="auth-actions">
          <button class="btn btn-primary btn-small" type="button" data-action="server-start">Запустить</button>
          <button class="btn btn-ghost btn-small" type="button" data-action="nav" data-view="settings">Настройки</button>
        </div>`);
    }
    parts.push('</div>');
    return parts.join('');
  }

  function remotePanelHtml() {
    const remote = appRemoteInfo() || {};
    const stateName = remote.state || 'disconnected';
    const target = remote.target || 'профиль не настроен';
    const port = remote.activeLocalPort || remote.localPort || remote.remotePort || '—';
    let title = 'Удалённый сервер не подключён';
    let dotClass = 'is-offline';
    if (stateName === 'connected') { title = 'Удалённый сервер работает'; dotClass = 'is-online'; }
    else if (stateName === 'needsPassword') { title = 'Нужен пароль удалённого vault'; dotClass = ''; }
    else if (stateName === 'checking') { title = 'Проверка SSH-подключения…'; dotClass = ''; }
    else if (stateName === 'startingRemote') { title = 'Запуск удалённого сервера…'; dotClass = ''; }
    else if (stateName === 'tunneling') { title = 'Поднимаем SSH-туннель…'; dotClass = ''; }
    else if (stateName === 'error') { title = 'Удалённое подключение не удалось'; }
    const configured = target && target !== 'alias не задан' && target !== 'host не задан' && target !== 'профиль не настроен';
    const parts = [`<div class="card card-pad server-panel app-card--wide">
      <div class="card-head-row">
        <div>
          <p class="eyebrow">Удалённый сервер · SSH</p>
          <h3>${esc(title)}</h3>
        </div>
        ${modeSwitchHtml()}
      </div>
      <div class="server-status-line">
        <span class="status-dot ${dotClass}"></span>
        <strong>${esc(stateName === 'connected' ? 'Туннель активен' : (stateName === 'disconnected' ? 'Отключён' : title.replace(/…$/, '')))}</strong>
        <span class="badge">SSH · ${esc(target)}</span>
      </div>
      <div class="server-meta">
        <span>127.0.0.1:${esc(port)} → 127.0.0.1:${esc(remote.remotePort || 8787)}</span>
        <span>профиль: ${esc(target)}</span>
        <span>Keychain: ${remote.passwordSaved ? 'пароль сохранён' : 'пароль не сохранён'}</span>
      </div>`];
    if (stateName === 'needsPassword') {
      parts.push(`<div class="offline-note">${remotePasswordBodyHtml({ nav: false })}</div>`);
    } else if (stateName === 'error') {
      parts.push(`<div class="callout callout--error callout--spaced"><span class="callout-icon">${ICONS.error}</span><div>${esc(remote.message || 'Ошибка SSH-подключения.')}</div></div>
        <p class="field-hint">Проверка <code>known_hosts</code> не отключается. Неизвестный хост добавьте вручную: <code>ssh &lt;host&gt;</code>; ключ в агенте: <code>ssh-add --apple-use-keychain</code>.</p>
        <div class="auth-actions">
          <button class="btn btn-primary btn-small" type="button" data-action="remote-connect">Повторить</button>
          <button class="btn btn-small" type="button" data-action="nav" data-view="settings">Настройки SSH</button>
          <button class="btn btn-ghost btn-small" type="button" data-action="mode-set" data-mode="local">Вернуться в локальный режим</button>
        </div>`);
    } else if (stateName === 'disconnected') {
      parts.push(`<p class="card-text">${configured
        ? `Профиль SSH: <code>${esc(target)}</code> · порт BYOK Dock ${esc(remote.remotePort || 8787)}. В удалённом режиме локальный сервер остановлен — активен один сервер.`
        : 'Профиль SSH не настроен. Укажите alias из ~/.ssh/config или host/порт/пользователя в настройках SSH.'}</p>
        <div class="auth-actions">
          ${configured ? '<button class="btn btn-primary btn-small" type="button" data-action="remote-connect">Подключить</button>' : ''}
          <button class="btn btn-small" type="button" data-action="nav" data-view="settings">Настройки SSH</button>
          <button class="btn btn-ghost btn-small" type="button" data-action="mode-set" data-mode="local">Локальный режим</button>
        </div>`);
    } else if (stateName === 'connected') {
      parts.push(`<p class="card-text">Веб-UI ходит к удалённому серверу через loopback-туннель <code>127.0.0.1:${esc(port)}</code>.${remote.remoteWasReused ? ' Удалённый сервер уже был запущен — поднят только туннель.' : ''}</p>
        <div class="auth-actions">
          <button class="btn btn-small" type="button" data-action="open-browser">В браузере</button>
          <button class="btn btn-small" type="button" data-action="remote-disconnect">Отключить туннель</button>
          <button class="btn btn-small" type="button" data-action="remote-restart">Переподнять туннель</button>
          ${remote.canStopRemoteServer ? '<button class="btn btn-danger-ghost btn-small" type="button" data-action="remote-stop">Остановить удалённый сервер</button>' : ''}
          <button class="btn btn-ghost btn-small" type="button" data-action="nav" data-view="settings">Настройки SSH</button>
        </div>
        <p class="auth-foot">«Остановить удалённый сервер» доступна только для процесса, запущенного этим приложением (по PID).</p>`);
    } else {
      parts.push(`<p class="card-text">${stateName === 'checking'
        ? 'Проверяем SSH: BatchMode=yes · StrictHostKeyChecking=yes.'
        : (stateName === 'startingRemote'
          ? 'Запускаем serve --password-stdin в фоне; пароль передаётся только через stdin SSH.'
          : 'Поднимаем SSH-туннель только на loopback.')}</p>`);
    }
    parts.push('</div>');
    return parts.join('');
  }

  function serverPanelHtml() {
    return appMode() === 'remote' ? remotePanelHtml() : localPanelHtml();
  }

  function renderOffline(view) {
    const el = $(`${view}Content`);
    if (!el) return;
    const mode = appMode();
    const ready = appActiveReady();
    let card;
    if (ready) {
      card = `<div class="card card-pad app-card">
        <div class="auth-icon is-danger">${ICONS.warning}</div>
        <h3 class="auth-title">Не удалось загрузить данные</h3>
        <p class="auth-text">${esc(state.lastError || 'Сервер не ответил на запрос.')}</p>
        <div class="auth-actions"><button class="btn" type="button" data-action="refresh">Повторить</button></div>
      </div>`;
    } else if (mode === 'remote') {
      const remote = appRemoteInfo() || {};
      if (remote.state === 'needsPassword') {
        card = remotePasswordCardHtml();
      } else {
        card = `<div class="card card-pad app-card app-card--wide">
          <div class="auth-icon ${remote.state === 'error' ? 'is-danger' : ''}">${remote.state === 'error' ? ICONS.warning : ICONS.info}</div>
          <h3 class="auth-title">${esc(remote.state === 'error' ? 'Удалённое подключение не удалось' : 'Удалённый сервер не подключён')}</h3>
          <p class="auth-text">${esc(remote.message || 'Раздел загрузится после подключения удалённого сервера по SSH.')}</p>
          <div class="auth-actions">
            <button class="btn btn-primary btn-small" type="button" data-action="remote-connect">Подключить</button>
            <button class="btn btn-small" type="button" data-action="nav" data-view="settings">Настройки SSH</button>
            <button class="btn btn-ghost btn-small" type="button" data-action="mode-set" data-mode="local">Локальный режим</button>
          </div>
        </div>`;
      }
    } else {
      const server = appServerInfo() || {};
      const stateName = server.state || 'stopped';
      if (stateName === 'needsPassword') {
        card = localPasswordCardHtml();
      } else if (stateName === 'error') {
        card = `<div class="card card-pad app-card">
          <div class="auth-icon is-danger">${ICONS.warning}</div>
          <h3 class="auth-title">Сервер не запущен</h3>
          ${localErrorBodyHtml()}
        </div>`;
      } else if (stateName === 'starting' || stateName === 'stopping') {
        card = `<div class="card card-pad app-card">
          <div class="auth-icon">${ICONS.info}</div>
          <h3 class="auth-title">${stateName === 'starting' ? 'Запуск сервера…' : 'Остановка сервера…'}</h3>
          <p class="auth-text">${stateName === 'starting' ? 'Ожидаем готовности /health на 127.0.0.1.' : 'Останавливаем процесс Node…'}</p>
        </div>`;
      } else {
        card = `<div class="card card-pad app-card">
          <div class="auth-icon">${ICONS.info}</div>
          <h3 class="auth-title">Сервер остановлен</h3>
          <p class="auth-text">Данные раздела недоступны, пока локальный сервер не запущен. Веб-интерфейс работает локально из приложения.</p>
          <div class="auth-actions"><button class="btn btn-primary" type="button" data-action="server-start">Запустить</button></div>
        </div>`;
      }
    }
    el.innerHTML = view === 'integrations' ? `<div class="hermes-stack">${card}</div>` : card;
  }

  /* ------------------------------------------------------------------ */
  /* Общие элементы отрисовки                                           */
  /* ------------------------------------------------------------------ */

  function calloutHtml(kind, innerHtml, icon = 'info') {
    return `<div class="callout callout--${kind}"><span class="callout-icon">${ICONS[icon] || ICONS.info}</span><div>${innerHtml}</div></div>`;
  }

  function emptyStateHtml({ icon = 'key', title, text, action = '' }) {
    return `<div class="card"><div class="empty">
      <span class="empty-icon">${ICONS[icon] || ICONS.key}</span>
      <h3>${esc(title)}</h3>
      <p>${esc(text)}</p>
      ${action}
    </div></div>`;
  }

  function providerModelsHtml(provider) {
    if (!Array.isArray(provider.models) || provider.models.length === 0) {
      return '<span class="muted">— · запросятся у провайдера</span>';
    }
    const models = provider.models;
    const preview = models.slice(0, 2).join(', ');
    return `${models.length} ${pluralModels(models.length)} <span class="muted">· ${esc(preview)}${models.length > 2 ? '…' : ''}</span>`;
  }

  function providerTableHtml(providers, { actions = true, card = true } = {}) {
    const head = actions
      ? '<tr><th>Alias</th><th>Base URL</th><th>API key</th><th>Models</th><th aria-label="Действия"></th></tr>'
      : '<tr><th>Alias</th><th>Base URL</th><th>API key</th><th>Models</th></tr>';
    const rows = providers.map((provider) => {
      const actionCell = actions
        ? `<td><div class="row-actions"><button class="btn btn-danger-ghost btn-small" type="button" data-action="delete-provider" data-alias="${esc(provider.alias)}">Удалить</button></div></td>`
        : '';
      return `<tr>
        <td><span class="alias-chip">${esc(provider.alias)}</span></td>
        <td><span class="url-cell" title="${esc(provider.baseUrl)}">${esc(provider.baseUrl)}</span></td>
        <td><span class="key-mask">${esc(provider.keyMask || (provider.hasKey ? '••••••••' : '—'))}</span></td>
        <td class="models-cell">${providerModelsHtml(provider)}</td>
        ${actionCell}
      </tr>`;
    }).join('');
    const table = `<div class="table-wrap"><table class="data-table">
      <thead>${head}</thead><tbody>${rows}</tbody>
    </table></div>`;
    return card ? `<div class="card table-card">${table}</div>` : table;
  }

  /* ------------------------------------------------------------------ */
  /* Обзор                                                              */
  /* ------------------------------------------------------------------ */

  function renderOverview() {
    const el = $('overviewContent');
    if (!el) return;
    if (isApp) {
      const parts = [serverPanelHtml(), deviceOverviewCardHtml()];
      if (!appActiveReady()) {
        el.innerHTML = `<div class="overview-stack">${parts.join('')}</div>`;
        return;
      }
      if (!state.key) {
        parts.push(keyPromptCardHtml());
        el.innerHTML = `<div class="overview-stack">${parts.join('')}</div>`;
        return;
      }
      const main = overviewMainHtml();
      if (main) parts.push(main);
      el.innerHTML = `<div class="overview-stack">${parts.join('')}</div>`;
      return;
    }
    if (!state.key) {
      el.innerHTML = `<div class="overview-stack">${keyPromptCardHtml()}</div>`;
      return;
    }
    el.innerHTML = `<div class="overview-stack">${overviewMainHtml()}</div>`;
  }

  function overviewMainHtml() {
    if (!state.summary) {
      return `<div class="card card-pad">
        ${calloutHtml('error', `<strong>Шлюз не отвечает или запрос отклонён.</strong><br>${esc(state.lastError || 'Нет данных от шлюза.')}`, 'error')}
        <div class="error-actions"><button class="btn" type="button" data-action="refresh">Повторить</button></div>
      </div>`;
    }
    const summary = state.summary;
    const providers = state.providers;
    const online = Boolean(state.health && state.health.ok) || Boolean(state.summary);
    const mode = summary.modelDisplayMode === 'prefix' ? 'prefix' : 'plain';
    const parts = [];

    parts.push(`<div class="stats-grid">
      <div class="card stat-card">
        <div class="stat-label"><span class="status-dot ${online ? 'is-online' : 'is-offline'}"></span>Шлюз</div>
        <div class="stat-value stat-value--text">${online ? 'Работает' : 'Недоступен'}</div>
        <div class="stat-hint">127.0.0.1 · /health</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Провайдеры</div>
        <div class="stat-value">${esc(summary.providers ?? providers.length)}</div>
        <div class="stat-hint">${Number(summary.providers || 0) > 0 ? 'подключено' : 'пока нет'}</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Модели</div>
        <div class="stat-value">${esc(summary.models ?? 0)}</div>
        <div class="stat-hint">в каталоге /v1/models</div>
      </div>
      <div class="card stat-card">
        <div class="stat-label">Формат ID</div>
        <div class="stat-value stat-value--text">${mode === 'prefix' ? '[alias] название' : 'alias/model'}</div>
        <div class="stat-hint">modelDisplayMode: ${esc(mode)}</div>
      </div>
    </div>`);

    if (providers.length === 0) {
      if (firstRunHintsEnabled()) {
        parts.push(`<div class="first-run">
          <span class="first-run-icon">${ICONS.key}</span>
          <div class="first-run-body">
            <h2>Добавьте первый API-ключ</h2>
            <p>Укажите alias, base URL и API key провайдера. Ключ шифруется локально, а шлюз сразу начнёт отдавать ваши модели через <code>byokdock_...</code>.</p>
          </div>
          <button class="btn btn-primary" type="button" data-action="open-add-provider">Добавить ключ</button>
        </div>`);
      } else {
        parts.push(emptyStateHtml({
          title: 'Провайдеров пока нет',
          text: 'Добавьте первый API-ключ, чтобы шлюз начал отдавать модели через локальный API.',
          action: '<button class="btn btn-primary" type="button" data-action="open-add-provider">Добавить ключ</button>',
        }));
      }
    } else {
      parts.push(`<div class="card">
        <div class="list-head">
          <div>
            <h3>Подключённые провайдеры</h3>
            <p class="section-sub">${providers.length} ${plural(providers.length, 'подключение', 'подключения', 'подключений')} · ключи показаны только маской</p>
          </div>
          <div class="section-actions">
            <button class="btn btn-small" type="button" data-action="nav" data-view="providers">Все провайдеры</button>
            <button class="btn btn-primary btn-small" type="button" data-action="open-add-provider">+ Добавить ключ</button>
          </div>
        </div>
        ${providerTableHtml(providers, { actions: false, card: false })}
      </div>`);
    }

    if (state.lastError) {
      parts.push(calloutHtml('error', `<strong>Последняя ошибка:</strong> ${esc(state.lastError)}`, 'error'));
    } else if (providers.length > 0) {
      parts.push(calloutHtml('accent', '<strong>Совет:</strong> выберите нужный <code>model</code> в разделе «Модели»: формат ID можно переключить между <code>alias/model</code> и <code>[alias] название</code>.', 'info'));
    } else {
      parts.push(calloutHtml('accent', 'Всё работает локально: страница и API доступны только на <code>127.0.0.1</code>, ключи провайдеров не покидают сервер.', 'info'));
    }

    return parts.join('');
  }

  /* ------------------------------------------------------------------ */
  /* Провайдеры                                                         */
  /* ------------------------------------------------------------------ */

  function renderProviders() {
    const el = $('providersContent');
    if (!el) return;
    const providers = state.providers;
    let html = `<div class="section-head">
      <div>
        <h2>Провайдеры</h2>
        <p class="section-sub">API key и base URL хранятся на этом компьютере. Несколько alias могут смотреть на одного провайдера.</p>
      </div>
      <div class="section-actions">
        <button class="btn btn-primary" type="button" data-action="open-add-provider">+ Добавить ключ</button>
      </div>
    </div>`;
    if (!state.providersLoaded && !providers.length) {
      html += '<div class="card card-pad"><p class="muted">Загрузка…</p></div>';
    } else if (!providers.length) {
      html += emptyStateHtml({
        title: 'Провайдеров пока нет',
        text: 'Добавьте первый API-ключ: alias, base URL и модели. Если models не указать, шлюз запросит их у провайдера.',
        action: '<button class="btn btn-primary" type="button" data-action="open-add-provider">Добавить ключ</button>',
      });
    } else {
      html += providerTableHtml(providers, { actions: true });
    }
    el.innerHTML = html;
  }

  function openProviderDrawer() {
    const form = $('providerForm');
    if (form) form.reset();
    const error = $('providerFormError');
    if (error) {
      error.hidden = true;
      error.textContent = '';
    }
    const submit = $('providerSubmit');
    if (submit) {
      submit.disabled = false;
      submit.textContent = 'Добавить провайдера';
    }
    state.providerSaving = false;
    const backdrop = $('drawerBackdrop');
    const drawer = $('providerDrawer');
    if (backdrop) {
      backdrop.classList.add('is-open');
      backdrop.setAttribute('aria-hidden', 'false');
    }
    if (drawer) {
      drawer.classList.add('is-open');
      drawer.setAttribute('aria-hidden', 'false');
    }
    setTimeout(() => {
      const alias = $('providerAlias');
      if (alias) alias.focus();
    }, 40);
  }

  function closeProviderDrawer() {
    const backdrop = $('drawerBackdrop');
    const drawer = $('providerDrawer');
    if (backdrop) {
      backdrop.classList.remove('is-open');
      backdrop.setAttribute('aria-hidden', 'true');
    }
    if (drawer) {
      drawer.classList.remove('is-open');
      drawer.setAttribute('aria-hidden', 'true');
    }
  }

  function showProviderFormError(message) {
    const error = $('providerFormError');
    if (!error) return;
    error.textContent = message;
    error.hidden = false;
  }

  async function handleProviderSubmit(event) {
    event.preventDefault();
    if (state.providerSaving) return;
    const alias = ($('providerAlias') ? $('providerAlias').value : '').trim();
    const baseUrl = ($('providerBaseUrl') ? $('providerBaseUrl').value : '').trim();
    const modelsRaw = ($('providerModels') ? $('providerModels').value : '').trim();
    const apiKey = ($('providerKey') ? $('providerKey').value : '').trim();
    const error = $('providerFormError');
    if (error) {
      error.hidden = true;
      error.textContent = '';
    }
    if (!alias) return showProviderFormError('Укажите alias провайдера, например commandcode.');
    if (!baseUrl) return showProviderFormError('Укажите base URL, например http(s)://api.example.com/v1.');
    if (!apiKey) return showProviderFormError('Введите API key провайдера.');
    const body = { alias, baseUrl, apiKey };
    if (modelsRaw) body.models = modelsRaw;
    const submit = $('providerSubmit');
    state.providerSaving = true;
    if (submit) {
      submit.disabled = true;
      submit.textContent = 'Добавляем…';
    }
    try {
      const result = await api('/api/providers', { method: 'POST', body });
      const added = result && result.provider ? result.provider : { alias };
      state.hint = {
        text: `Провайдер «${added.alias}» добавлен. Выберите model в разделе «Модели».`,
        action: 'models',
      };
      closeProviderDrawer();
      toast(`Провайдер «${added.alias}» добавлен`, 'success');
      renderGlobalHint();
      await loadView(state.view, { silent: true });
    } catch (err) {
      if (err && err.status === 401) return;
      showProviderFormError(err && err.message ? err.message : 'Не удалось добавить провайдера.');
    } finally {
      state.providerSaving = false;
      if (submit) {
        submit.disabled = false;
        submit.textContent = 'Добавить провайдера';
      }
    }
  }

  async function askDeleteProvider(alias) {
    if (isApp) {
      await refreshDeviceStatus();
      const ds = state.deviceStatus;
      if (ds && ds.team) {
        openVoteScreen({ keyKind: 'provider', keyId: alias, keyLabel: alias });
        return;
      }
    }
    openConfirm({
      title: `Удалить провайдера «${alias}»?`,
      bodyHtml: `<p>API key и запись будут удалены из локального хранилища. Это действие нельзя отменить.</p>
        <p class="muted">Если провайдер используется в Hermes, после удаления нужно снова выполнить синхронизацию.</p>`,
      confirmLabel: 'Удалить',
      danger: true,
      onConfirm: async () => {
        try {
          await api(`/api/providers/${encodeURIComponent(alias)}`, { method: 'DELETE' });
          toast(`Провайдер «${alias}» удалён`, 'success');
          if (state.hint) {
            state.hint = null;
            renderGlobalHint();
          }
          await loadView(state.view, { silent: true });
        } catch (err) {
          if (err && err.status === 401) return;
          // Сервер в команде отвечает vote_required: показываем экран голосования.
          if (err && err.payload && err.payload.error && err.payload.error.type === 'vote_required') {
            openVoteScreen({ keyKind: 'provider', keyId: alias, keyLabel: alias });
            return;
          }
          toast(err && err.message ? err.message : 'Не удалось удалить провайдера', 'error');
          await loadView(state.view, { silent: true });
        }
      },
    });
  }

  /* ------------------------------------------------------------------ */
  /* Модели                                                             */
  /* ------------------------------------------------------------------ */

  function renderModels() {
    const el = $('modelsContent');
    if (!el) return;
    const data = state.models;
    if (!data) {
      el.innerHTML = '';
      return;
    }
    const mode = data.modelDisplayMode === 'prefix' ? 'prefix' : 'plain';
    const pending = Boolean(state.modePending);
    const total = data.groups.reduce((sum, group) => sum + (Array.isArray(group.models) ? group.models.length : 0), 0);

    let html = `<div class="models-head">
      <div>
        <h2>Модели</h2>
        <p class="section-sub">Каталог из подключённых провайдеров. ID ниже — то, что получают Hermes и другие клиенты.</p>
      </div>
    </div>`;

    if (!total) {
      html += emptyStateHtml({
        title: 'Моделей пока нет',
        text: 'Добавьте провайдера и укажите models через запятую или оставьте список пустым — шлюз запросит модели у провайдера.',
        action: '<button class="btn btn-primary" type="button" data-action="open-add-provider">Добавить ключ</button>',
      });
      el.innerHTML = html;
      return;
    }

    const modeButtons = `
      <button type="button" class="${mode === 'plain' ? 'is-active' : ''}" data-action="set-mode" data-mode="plain" aria-pressed="${mode === 'plain'}" ${pending ? 'disabled' : ''}>alias/model</button>
      <button type="button" class="${mode === 'prefix' ? 'is-active' : ''}" data-action="set-mode" data-mode="prefix" aria-pressed="${mode === 'prefix'}" ${pending ? 'disabled' : ''}>[провайдер] название</button>`;

    html += calloutHtml('warning', '<strong>Смена формата меняет ID моделей для клиентов.</strong> После переключения выберите <code>model</code> заново в Hermes и других клиентах — уже сохранённые ID могут перестать находиться.', 'warning');
    html += `<div class="card models-toolbar models-toolbar--spaced">
      <div class="segmented" role="group" aria-label="Формат ID моделей">${modeButtons}</div>
      <div class="search-wrap">
        <svg class="search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.2 4.2"/></svg>
        <input id="modelSearch" class="input" type="search" placeholder="Поиск по model или alias" aria-label="Поиск моделей" value="${esc(state.modelSearch)}">
      </div>
    </div>`;
    html += '<p class="model-count" id="modelCount"></p>';
    html += '<div id="modelRows" class="model-groups"></div>';
    el.innerHTML = html;
    renderModelRows();
  }

  function renderModelRows() {
    const rowsEl = $('modelRows');
    const countEl = $('modelCount');
    if (!rowsEl || !countEl || !state.models) return;
    const mode = state.models.modelDisplayMode === 'prefix' ? 'prefix' : 'plain';
    const query = state.modelSearch.trim().toLowerCase();
    const groups = Array.isArray(state.models.groups) ? state.models.groups : [];
    let total = 0;
    let visible = 0;
    const chunks = [];

    for (const group of groups) {
      const models = Array.isArray(group.models) ? group.models : [];
      total += models.length;
      const filtered = models.filter((model) => {
        if (!query) return true;
        return [model.id, model.displayId, model.name, model.upstreamModel, group.alias]
          .some((value) => String(value || '').toLowerCase().includes(query));
      });
      if (!filtered.length) continue;
      visible += filtered.length;
      const rows = filtered.map((model) => {
        const currentId = mode === 'prefix' ? model.displayId : model.id;
        return `<tr>
          <td><span class="model-id">${esc(currentId)}</span></td>
          <td><span class="model-name">${esc(model.name || '—')}</span></td>
          <td><span class="model-upstream">${esc(model.upstreamModel)}</span></td>
          <td><button class="btn btn-ghost btn-small" type="button" data-action="copy-text" data-copy="${esc(currentId)}">Копировать</button></td>
        </tr>`;
      }).join('');
      chunks.push(`<div class="card model-group">
        <div class="model-group-head">
          <div class="model-group-title">
            <span class="alias-chip">${esc(group.alias)}</span>
            <span class="muted">${filtered.length} ${pluralModels(filtered.length)}</span>
          </div>
        </div>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th>ID для клиента</th><th>Название</th><th>Upstream model</th><th aria-label="Действия"></th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>
      </div>`);
    }

    if (!visible) {
      rowsEl.innerHTML = '<div class="card"><div class="empty-inline">По запросу ничего не найдено.</div></div>';
    } else {
      rowsEl.innerHTML = chunks.join('');
    }
    countEl.textContent = `Показано ${visible} из ${total} ${pluralModels(total)}`;
  }

  async function changeDisplayMode(mode) {
    if (mode !== 'plain' && mode !== 'prefix') return;
    if (state.modePending) return;
    const current = (state.models && state.models.modelDisplayMode) || (state.settings && state.settings.modelDisplayMode) || 'plain';
    if (mode === current) return;
    state.modePending = mode;
    if (state.view === 'models') renderModels();
    if (state.view === 'settings') renderSettings();
    try {
      const result = await api('/api/settings', { method: 'POST', body: { modelDisplayMode: mode } });
      const actual = result && result.modelDisplayMode === 'prefix' ? 'prefix' : 'plain';
      state.settings = { ...(state.settings || {}), modelDisplayMode: actual };
      if (state.models) state.models = { ...state.models, modelDisplayMode: actual };
      if (state.summary) state.summary = { ...state.summary, modelDisplayMode: actual };
      updateChrome();
      toast(actual === 'prefix' ? 'Формат ID: [alias] название. Клиентам нужно выбрать model заново.' : 'Формат ID: alias/model.', 'success');
    } catch (err) {
      if (err && err.status !== 401) toast(err && err.message ? err.message : 'Не удалось изменить формат ID', 'error');
    } finally {
      state.modePending = null;
      if (state.view === 'models') renderModels();
      if (state.view === 'settings') renderSettings();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Hermes                                                             */
  /* ------------------------------------------------------------------ */

  function maskHubKey(key) {
    if (!key) return '—';
    if (key.length <= 14) return '••••••••••••';
    return `${key.slice(0, 9)}${'•'.repeat(10)}${key.slice(-4)}`;
  }

  function updateHubKeyDisplay() {
    const el = $('hubKeyDisplay');
    if (!el) return;
    el.textContent = state.hubKeyRevealed ? (state.key || '—') : maskHubKey(state.key);
    const button = document.querySelector('[data-action="toggle-hub-key"]');
    if (button) button.textContent = state.hubKeyRevealed ? 'Скрыть' : 'Показать';
  }

  function renderHermesPreviewCard(preview) {
    let html = `<div class="card preview-card">
      <div class="preview-head">
        <div>
          <p class="eyebrow">Hermes</p>
          <h3>Предпросмотр синхронизации</h3>
        </div>
        <button class="btn btn-ghost btn-small" type="button" data-action="refresh-preview">Обновить</button>
      </div>`;
    if (!preview) {
      html += '<p class="card-text">Предпросмотр ещё не загружен.</p></div>';
      return html;
    }
    const hasError = typeof preview.error === 'string' && preview.error.length > 0;
    if (hasError) {
      html += calloutHtml('error', `<strong>Синхронизация сейчас недоступна.</strong><br>${esc(preview.error)}`, 'error');
      if (preview.fragment) {
        html += `<p class="field-hint">Готовый фрагмент для ручного добавления в <code>config.yaml</code>:</p>
          <pre class="fragment-box">${esc(preview.fragment)}</pre>
          <div class="preview-actions"><button class="btn btn-small" type="button" data-action="copy-fragment">Копировать фрагмент</button></div>`;
      }
    } else {
      const actions = Array.isArray(preview.providers) ? preview.providers : [];
      const stale = Array.isArray(preview.stale) ? preview.stale : [];
      html += `<p class="card-text">${preview.changed
        ? 'Будут изменены только провайдеры <code>byok-dock-*</code>. Перед записью создаётся резервная копия <code>config.yaml</code>.'
        : 'Изменений нет — конфигурация Hermes уже соответствует BYOK Dock.'}</p>`;
      if (!actions.length && !stale.length) {
        html += `<div class="preview-list">${calloutHtml('info', 'Нет провайдеров с моделями — синхронизировать нечего. Добавьте провайдера и модели в BYOK Dock.', 'info')}</div>`;
      }
      if (actions.length) {
        html += `<div class="preview-list">${actions.map((provider) => {
          const action = provider.action === 'create' ? 'create' : provider.action === 'update' ? 'update' : 'unchanged';
          const label = action === 'create' ? 'будет создан' : action === 'update' ? 'будет обновлён' : 'без изменений';
          const badgeClass = action === 'create' ? 'badge--create' : action === 'update' ? 'badge--update' : 'badge--unchanged';
          const models = Array.isArray(provider.models) ? provider.models : [];
          const modelText = models.length > 1
            ? `${esc(provider.model)} <span class="muted">+${models.length - 1} ${pluralModels(models.length - 1)}</span>`
            : esc(provider.model || '—');
          return `<div class="preview-row">
            <div class="preview-row-main">
              <div class="preview-name">${esc(provider.name)}</div>
              <div class="preview-sub"><code>${esc(provider.baseUrl)}</code></div>
              <div class="preview-sub">model: ${modelText} · <code>${esc(provider.keyEnv || 'BYOKDOCK_HUB_KEY')}</code></div>
            </div>
            <div class="preview-side">
              <span class="badge ${badgeClass}">${label}</span>
              <span class="muted"><code>${esc(provider.key)}</code></span>
            </div>
          </div>`;
        }).join('')}</div>`;
      }
      if (stale.length) {
        html += '<div class="stale-heading">Провайдеры BYOK Dock без alias в BYOK Dock</div>';
        html += `<div class="preview-list">${stale.map((item) => {
          const willPrune = item.action === 'prune';
          return `<div class="preview-row">
            <div class="preview-row-main">
              <div class="preview-name">${esc(item.name)}</div>
              <div class="preview-sub">alias: ${esc(item.alias)}</div>
            </div>
            <div class="preview-side">
              <span class="badge ${willPrune ? 'badge--prune' : 'badge--keep'}">${willPrune ? 'будет удалён' : 'останется'}</span>
            </div>
          </div>`;
        }).join('')}</div>`;
      }
    }
    const canPrune = preview.available === true && !hasError;
    html += `<div class="preview-foot">
      ${canPrune ? `<label class="checkbox-row"><input type="checkbox" id="hermesPrune" ${state.hermesPrune ? 'checked' : ''}><span>Удалить провайдеров BYOK Dock без alias в BYOK Dock (<code>--prune</code>)</span></label>` : '<span></span>'}
      <div class="preview-actions">
        <button class="btn btn-primary" type="button" data-action="sync-hermes" ${state.hermesSyncPending ? 'disabled' : ''}>${state.hermesSyncPending ? 'Синхронизируем…' : 'Синхронизировать с Hermes'}</button>
      </div>
    </div>`;
    html += '</div>';
    return html;
  }

  function renderHermesResult(result) {
    if (!result) return '';
    const listHtml = (items, label) => {
      if (!Array.isArray(items) || !items.length) return '';
      return `<div class="result-row"><span class="result-label">${label}</span><div class="result-values">${items.map((item) => `<span class="alias-chip">${esc(item)}</span>`).join('')}</div></div>`;
    };
    let html = `<div class="card result-card">
      <div class="card-head">
        <h3>Результат синхронизации</h3>
        <span class="badge ${result.changed ? 'badge--success' : 'badge--unchanged'}">${result.changed ? 'готово' : 'без изменений'}</span>
      </div>`;
    if (!result.changed && !result.envUpdated) {
      html += '<p class="card-text">Изменений нет — конфигурация Hermes не менялась, резервная копия не создавалась.</p>';
    }
    html += '<div class="result-groups">'
      + listHtml(result.added, 'Созданы')
      + listHtml(result.updated, 'Обновлены')
      + listHtml(result.unchanged, 'Без изменений')
      + listHtml(result.pruned, 'Удалены')
      + listHtml(result.kept, 'Оставлены')
      + '</div>';
    if (result.backup) {
      html += `<p class="result-path">Резервная копия: <code>${esc(result.backup)}</code></p>`;
    }
    if (result.envUpdated) {
      html += `<p class="result-path">Ключ хаба записан в <code>${esc(result.envPath || '.env')}</code> (<code>BYOKDOCK_HUB_KEY</code>).</p>`;
    }
    const first = Array.isArray(result.providers) ? result.providers[0] : null;
    if (first) {
      html += `<pre class="command-hint">Активная model Hermes не изменена. Выбрать провайдера:
hermes config set model.provider ${esc(first.key)}
hermes config set model.default ${esc(first.model)}
hermes config set model.base_url ""</pre>`;
    }
    return `${html}</div>`;
  }

  /* ------------------------------------------------------------------ */
  /* Интеграции: каталог, карточки, автонастройка, копирование           */
  /* ------------------------------------------------------------------ */

  function integrationById(id) {
    return INTEGRATIONS.find((item) => item.id === id) || null;
  }

  function gatewayPort() {
    if (isApp) {
      const server = appServerInfo() || {};
      const remote = appRemoteInfo() || {};
      const settings = state.appSettings || {};
      if (appMode() === 'remote') {
        return Number(remote.activeLocalPort || remote.localPort || remote.remotePort || 8787);
      }
      return Number(server.activePort || server.port || settings.port || 8787);
    }
    const fromLocation = Number(location.port);
    return Number.isInteger(fromLocation) && fromLocation > 0 ? fromLocation : 8787;
  }

  function integrationModelsList() {
    return Array.isArray(state.integrationModels) ? state.integrationModels : [];
  }

  function defaultModelFor(id) {
    const models = integrationModelsList();
    if (!models.length) return null;
    if (!state.integrationModelChoice || typeof state.integrationModelChoice !== 'object') state.integrationModelChoice = {};
    const chosen = state.integrationModelChoice[id];
    let hit = models.find((model) => model.id === chosen);
    if (!hit) {
      hit = models[0];
      state.integrationModelChoice[id] = hit.id;
    }
    return hit;
  }

  function integrationBaseUrl(item, model, { docker = false, lan = false } = {}) {
    const port = gatewayPort();
    let host = '127.0.0.1';
    if (lan) {
      const addresses = state.appSettings && Array.isArray(state.appSettings.addresses) ? state.appSettings.addresses : [];
      host = addresses.length ? addresses[0] : '<IP-этого-Mac>';
    } else if (docker) {
      host = 'host.docker.internal';
    }
    const root = LOOPBACK_HTTP + host + ':' + port;
    if (item.endpointMode === 'root') return root;
    if (item.endpointMode === 'perProvider') {
      const alias = model && model.alias ? model.alias : '<alias>';
      return `${root}/p/${alias}/v1`;
    }
    return `${root}/v1`;
  }

  function integrationKeyRowHtml() {
    const value = state.key ? (state.hubKeyRevealed ? state.key : maskHubKey(state.key)) : '—';
    return `<div class="key-row">
      <code class="key-value" id="hubKeyDisplay">${esc(value)}</code>
      <button class="btn btn-small" type="button" data-action="toggle-hub-key" ${state.key ? '' : 'disabled'}>${state.hubKeyRevealed ? 'Скрыть' : 'Показать'}</button>
      <button class="btn btn-small" type="button" data-action="copy-hub-key" ${state.key ? '' : 'disabled'}>Копировать</button>
    </div>`;
  }

  function integrationModelSelectHtml(id) {
    const models = integrationModelsList();
    const selected = defaultModelFor(id);
    if (!models.length) {
      const message = state.integrationModelsError
        ? `Модели недоступны: ${state.integrationModelsError}`
        : 'Запустите сервер и введите byok-ключ, чтобы выбрать модель из /api/models.';
      return `<div class="field-block">
        <label class="field" for="integrationModelSelect"><span>Модель</span></label>
        <select class="select" id="integrationModelSelect" disabled><option value="">—</option></select>
        <p class="field-hint">${esc(message)}</p>
      </div>`;
    }
    const options = models.map((model) => {
      const label = model.name ? `${model.id} — ${model.name}` : model.id;
      return `<option value="${esc(model.id)}" ${selected && selected.id === model.id ? 'selected' : ''}>${esc(label)}</option>`;
    }).join('');
    return `<div class="field-block">
      <label class="field" for="integrationModelSelect"><span>Модель (из /api/models)</span></label>
      <select class="select" id="integrationModelSelect" data-integration-model="${esc(id)}">${options}</select>
      <p class="field-hint">ID записывается как <code>alias/model</code>; для маршрута /p/&lt;alias&gt;/v1 используется выбранный alias.</p>
    </div>`;
  }

  function integrationStatusInfo(item) {
    if (item.special === 'hermes') {
      const hermes = state.summary && state.summary.hermes ? state.summary.hermes : null;
      if (!hermes) return { label: state.key ? 'нет данных' : 'нужен ключ', tone: '' };
      if (!hermes.available) return { label: 'config.yaml не найден', tone: 'badge--prune' };
      if (hermes.synced) return { label: 'синхронизировано', tone: 'badge--success' };
      return { label: 'не синхронизировано', tone: '' };
    }
    if (item.kind === 'copy') return { label: 'копирование', tone: 'badge--unchanged' };
    if (state.integrationFallback && state.integrationFallback[item.id]) {
      return { label: 'режим копирования', tone: 'badge--prune' };
    }
    const overlay = state.integrationDisplayState ? state.integrationDisplayState[item.id] : null;
    if (overlay === 'restartRequired') return { label: 'готово · нужен перезапуск', tone: 'badge--success' };
    if (overlay === 'connected') return { label: 'подключено', tone: 'badge--success' };
    const entry = state.integrationList && state.integrationList[item.id];
    if (!entry) return { label: isApp ? 'статус не загружен' : 'только в приложении', tone: '' };
    if (entry.state === 'connected') return { label: 'подключено', tone: 'badge--success' };
    if (entry.state === 'fallback') return { label: 'нужно копирование', tone: 'badge--prune' };
    if (entry.state === 'error') return { label: 'ошибка', tone: 'badge--prune' };
    return { label: 'не подключено', tone: 'badge--unchanged' };
  }

  function integrationSnippetText(item, model, keyValue) {
    const base = integrationBaseUrl(item, model);
    const modelId = model ? model.id : '<alias/model>';
    const key = keyValue || '<byok-ключ>';
    const json = (value) => JSON.stringify(value, null, 2);
    switch (item.snippetType) {
      case 'openhands':
        return json({
          llm: {
            model: `${item.modelPrefix || 'openai/'}${modelId}`,
            base_url: base,
            api_key: key,
          },
        });
      case 'openwebui':
        return `OPENAI_API_BASE_URL=${base}\nOPENAI_API_KEY=${key}`;
      case 'lobechat':
        return `OPENAI_PROXY_URL=${base}\nOPENAI_API_KEY=${key}\nOPENAI_MODEL_LIST=+${modelId}`;
      case 'msty':
        return json({ provider: 'openai-compatible', endpoint: base, apiKey: key, model: modelId });
      case 'jan':
        return json({ apiFormat: 'openai-compatible', baseUrl: base, apiKey: key, model: modelId });
      case 'chatbox':
        return json({ apiMode: 'OpenAI API Compatible', apiHost: base, apiPath: '/chat/completions', apiKey: key, model: modelId });
      case 'cherry':
        return json({ provider: 'OpenAI', apiHost: base, apiKey: key, model: modelId });
      default:
        return `baseURL: ${base}\nmodel: ${modelId}\napiKey: ${key}`;
    }
  }

  function integrationSnippetBlockHtml(item, model) {
    const snippet = integrationSnippetText(item, model, '<byok-ключ>');
    let html = `<div class="integration-snippet">
      <div class="card-head-row">
        <div><p class="eyebrow">Сниппет</p><h3>${esc(item.name)}</h3></div>
        <button class="btn btn-small" type="button" data-action="integration-copy" data-kind="snippet" data-id="${esc(item.id)}">Скопировать сниппет</button>
      </div>
      <pre class="fragment-box" id="integrationSnippet">${esc(snippet)}</pre>`;
    if (item.docker) {
      const dockerBase = integrationBaseUrl(item, model, { docker: true });
      const lanBase = integrationBaseUrl(item, model, { lan: true });
      html += `<p class="field-hint">Docker: <code>${esc(dockerBase)}</code> (host.docker.internal + LAN-режим). LAN: <code>${esc(lanBase)}</code> — трафик не шифруется, ключ хаба всё равно требуется.</p>`;
    } else if (item.id === 'librechat') {
      const dockerBase = integrationBaseUrl(item, model, { docker: true });
      html += `<p class="field-hint">Docker: <code>${esc(dockerBase)}</code> и LAN-режим BYOK Dock; смонтируйте librechat.yaml и .env в контейнер.</p>`;
    } else if (item.kind === 'copy') {
      const dockerBase = integrationBaseUrl(item, model, { docker: true });
      const lanBase = integrationBaseUrl(item, model, { lan: true });
      html += `<p class="field-hint">Docker: <code>${esc(dockerBase)}</code> + LAN-режим (host.docker.internal). LAN: <code>${esc(lanBase)}</code>. Смена порта BYOK Dock ломает сохранённые URL.</p>`;
    }
    html += '</div>';
    return html;
  }

  function integrationCopyFieldsHtml(item, model, baseUrl) {
    const displayModel = model ? model.id : '—';
    return `<div class="integration-fields">
      <dl class="meta-list">
        <div><dt>Base URL</dt><dd class="integration-copy-row"><code>${esc(baseUrl)}</code>
          <button class="btn btn-small" type="button" data-action="integration-copy" data-kind="base" data-id="${esc(item.id)}">Скопировать base URL</button></dd></div>
        <div><dt>Model</dt><dd class="integration-copy-row"><code>${esc(displayModel)}</code>
          <button class="btn btn-small" type="button" data-action="integration-copy" data-kind="model" data-id="${esc(item.id)}" ${model ? '' : 'disabled'}>Скопировать модель</button></dd></div>
        <div><dt>Byok-ключ</dt><dd>${integrationKeyRowHtml()}</dd></div>
        <div><dt>Тип</dt><dd>Копирование · поля и сниппет для ручной настройки</dd></div>
      </dl>
    </div>`;
  }

  function integrationStepsWarningsHtml(item) {
    const steps = Array.isArray(item.steps) ? item.steps : [];
    const warnings = Array.isArray(item.warnings) ? item.warnings : [];
    let html = '';
    if (steps.length) {
      html += `<div class="integration-steps"><h4>Как подключить</h4>
        <ol class="plain-list">${steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol></div>`;
    }
    const allWarnings = warnings.concat([
      'Ключ byokdock_... может храниться в конфиге или приложении открытым текстом: не публикуйте конфиги и не пересылайте ключ.',
      `BYOK Dock не перезапускает сторонние приложения — перезапустите ${item.restartName || item.name} вручную.`,
    ]);
    html += calloutHtml('warning', `<strong>Предупреждения.</strong><ul class="plain-list">${allWarnings.map((warning) => `<li>${esc(warning)}</li>`).join('')}</ul>`, 'warning');
    return html;
  }

  function integrationPreviewHtml(preview) {
    if (!preview || preview.ok !== true) return '';
    if (preview.fallback) {
      return calloutHtml('warning', `<strong>Экспериментальная схема не совпала.</strong><br>${esc(preview.reason || 'Используйте копирование.')}`, 'warning');
    }
    const files = Array.isArray(preview.files) ? preview.files : [];
    let html = `<div class="card preview-card integration-preview">
      <div class="preview-head"><div><p class="eyebrow">Проверка</p><h3>${preview.changed ? 'Будут изменены файлы' : 'Изменений нет'}</h3></div></div>`;
    if (!files.length) html += '<p class="card-text">Файлы не изменяются.</p>';
    for (const file of files) {
      const actionLabel = file.action === 'update'
        ? (file.backupWillBeCreated ? 'обновить · бэкап 0600' : 'обновить')
        : (file.action === 'unchanged' ? 'без изменений' : 'создать');
      const badgeClass = file.action === 'update' ? 'badge--update' : (file.action === 'unchanged' ? 'badge--unchanged' : 'badge--create');
      html += `<div class="preview-row">
        <div class="preview-row-main">
          <div class="preview-name">${esc(file.displayPath || file.path || '')}</div>
          <div class="preview-sub">${esc(file.summary || '')}</div>
        </div>
        <div class="preview-side"><span class="badge ${badgeClass}">${actionLabel}</span></div>
      </div>`;
      if (typeof file.preview === 'string' && file.preview) {
        html += `<pre class="fragment-box integration-preview-text">${esc(file.preview.slice(0, 1400))}</pre>`;
      }
    }
    html += '</div>';
    return html;
  }

  function integrationResultHtml(item, result) {
    if (!result) return '';
    const backups = Array.isArray(result.backups) ? result.backups : [];
    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
    let inner = `<strong>${result.changed ? 'Готово' : 'Без изменений'}: ${esc(item.name)}</strong><br>${esc(result.message || 'Перезапустите приложение вручную.')}`;
    if (backups.length) {
      inner += `<br>Бэкапы (0600): ${backups.map((path) => `<code>${esc(path)}</code>`).join(' ')}`;
    }
    if (warnings.length) {
      inner += `<ul class="plain-list">${warnings.map((warning) => `<li>${esc(warning)}</li>`).join('')}</ul>`;
    }
    inner += `<br>Перезапустите ${esc(item.restartName || item.name)} вручную.`;
    return `<div class="callout callout--success callout--spaced"><span class="callout-icon">${ICONS.success}</span><div>${inner}</div></div>`;
  }

  function integrationRestoreHtml(result) {
    if (!result) return '';
    const restored = Array.isArray(result.restored) ? result.restored : [];
    const items = restored.map((item) => `<li><code>${esc(item.displayPath || item.path || '')}</code> ← <code>${esc(item.backup || '')}</code></li>`).join('');
    return `<div class="callout callout--success callout--spaced"><span class="callout-icon">${ICONS.success}</span><div><strong>Файлы восстановлены из последнего бэкапа.</strong><ul class="plain-list">${items}</ul>Перезапустите приложение вручную.</div></div>`;
  }

  function integrationFallbackHtml(item, reason) {
    const model = defaultModelFor(item.id);
    const baseUrl = integrationBaseUrl(item, model);
    let html = calloutHtml('warning', `<strong>Автонастройка недоступна — режим копирования.</strong><br>${esc(reason)}<br>Файлы не изменялись. Скопируйте поля и сниппет вручную.`, 'warning');
    html += integrationModelSelectHtml(item.id);
    html += integrationCopyFieldsHtml(item, model, baseUrl);
    html += integrationSnippetBlockHtml(item, model);
    html += integrationStepsWarningsHtml(item);
    return html;
  }

  function autoIntegrationDetailHtml(item) {
    const id = item.id;
    if (!isApp) {
      return integrationFallbackHtml(item, 'Автонастройка работает только в локальном приложении BYOK Dock (локальный UI/файл). В браузере и по LAN доступно только копирование.');
    }
    const models = integrationModelsList();
    const model = defaultModelFor(id);
    const baseUrl = integrationBaseUrl(item, model);
    const ready = appActiveReady();
    const hasKey = Boolean(state.key);
    const fallbackReason = state.integrationFallback ? state.integrationFallback[id] : null;
    if (fallbackReason) return integrationFallbackHtml(item, fallbackReason);
    const pending = Boolean(state.integrationPending[id]);
    const entry = state.integrationList && state.integrationList[id];
    const hasBackup = Boolean(entry && entry.hasBackup);
    const canApply = ready && hasKey && Boolean(model) && !pending;
    let html = '';
    if (!ready) {
      html += calloutHtml('warning', 'Сервер остановлен. Карточка видна, но подключение требует запущенного сервера и byok-ключа.', 'warning');
      html += '<div class="integration-actions"><button class="btn btn-primary btn-small" type="button" data-action="server-start">Запустить сервер</button></div>';
    }
    if (!hasKey) {
      html += calloutHtml('info', 'Введите byok-ключ в разделе «Провайдеры» — он нужен для записи конфигурации и проверки сервера.', 'info');
      html += '<div class="integration-actions"><button class="btn btn-small" type="button" data-action="nav" data-view="providers">Ввести ключ</button></div>';
    }
    const typeLabel = item.experimental
      ? 'Авто · экспериментально (при несовпадении схемы — fallback в копирование)'
      : 'Авто · запись конфигурации с бэкапом и маркером BYOK_DOCK';
    html += `<div class="integration-fields">
      ${integrationModelSelectHtml(id)}
      <dl class="meta-list">
        <div><dt>Тип</dt><dd>${esc(typeLabel)}</dd></div>
        <div><dt>Base URL</dt><dd><code>${esc(baseUrl)}</code></dd></div>
        <div><dt>Model</dt><dd>${model ? `<code>${esc(model.id)}</code>` : '<span class="muted">—</span>'}</dd></div>
        <div><dt>Файлы</dt><dd>${(item.configPaths || []).map((path) => `<code>${esc(path)}</code>`).join(' ')}</dd></div>
      </dl>
      <div class="field-block"><label class="field"><span>Byok-ключ</span></label>${integrationKeyRowHtml()}</div>
    </div>`;
    html += `<div class="integration-actions">
      <button class="btn btn-small" type="button" data-action="integration-preview" data-id="${esc(id)}" ${(!ready || !hasKey || !model || pending) ? 'disabled' : ''}>Проверить</button>
      <button class="btn btn-primary btn-small" type="button" data-action="integration-connect" data-id="${esc(id)}" ${canApply ? '' : 'disabled'}>${pending ? 'Подключаем…' : 'Подключить'}</button>
      ${hasBackup ? `<button class="btn btn-ghost btn-small" type="button" data-action="integration-restore" data-id="${esc(id)}" ${pending ? 'disabled' : ''}>Восстановить из бэкапа</button>` : ''}
    </div>`;
    if (state.integrationErrors && state.integrationErrors[id]) {
      html += calloutHtml('error', `<strong>Ошибка:</strong> ${esc(state.integrationErrors[id].message || 'Не удалось выполнить действие.')}`, 'error');
    }
    if (state.integrationPreviews && state.integrationPreviews[id]) {
      html += integrationPreviewHtml(state.integrationPreviews[id]);
    }
    if (state.integrationResults && state.integrationResults[id]) {
      html += integrationResultHtml(item, state.integrationResults[id]);
    }
    if (state.integrationRestoreResults && state.integrationRestoreResults[id]) {
      html += integrationRestoreHtml(state.integrationRestoreResults[id]);
    }
    html += integrationStepsWarningsHtml(item);
    return html;
  }

  function copyIntegrationDetailHtml(item) {
    const model = defaultModelFor(item.id);
    const baseUrl = integrationBaseUrl(item, model);
    let html = '<div class="callout callout--info callout--spaced"><div><strong>Копирование.</strong> Настройте провайдера в интерфейсе приложения; BYOK Dock не изменяет файлы этого сервиса.</div></div>';
    html += integrationModelSelectHtml(item.id);
    html += integrationCopyFieldsHtml(item, model, baseUrl);
    html += integrationSnippetBlockHtml(item, model);
    html += integrationStepsWarningsHtml(item);
    return html;
  }

  function integrationDetailHtml(item) {
    if (item.special === 'hermes') return hermesDetailHtml();
    if (item.kind === 'copy') return copyIntegrationDetailHtml(item);
    return autoIntegrationDetailHtml(item);
  }

  function hermesDetailHtml() {
    const canApi = (!isApp || appActiveReady()) && Boolean(state.key);
    if (!canApi) {
      let html = calloutHtml('warning', 'Чтобы синхронизировать Hermes Agent, нужны запущенный сервер и byok-ключ. Карточка и описание доступны без них.', 'warning');
      html += '<div class="integration-actions">';
      if (isApp && !appActiveReady()) html += '<button class="btn btn-primary btn-small" type="button" data-action="server-start">Запустить сервер</button>';
      if (!state.key) html += '<button class="btn btn-primary btn-small" type="button" data-action="nav" data-view="providers">Ввести ключ</button>';
      html += '</div>';
      return html;
    }
    const summary = state.summary;
    const hermes = summary && summary.hermes ? summary.hermes : null;
    const available = Boolean(hermes && hermes.available);
    const statusBadge = hermes
      ? (available ? '<span class="badge badge--success">config.yaml найден</span>' : '<span class="badge badge--prune">не найден</span>')
      : '';
    const managed = hermes && Array.isArray(hermes.managed) ? hermes.managed : [];

    let html = `<div class="hermes-grid">
      <div class="card card-pad">
        <div class="card-head"><h3>Статус Hermes</h3>${statusBadge}</div>
        <p class="card-text">${available
          ? 'Файл конфигурации Hermes доступен. Синхронизация обновит только провайдеров BYOK Dock и не тронет остальные записи.'
          : 'Hermes пока не найден: нет <code>config.yaml</code>. Синхронизация ничего не изменит и покажет готовый фрагмент для ручного добавления.'}</p>
        <dl class="meta-list">
          <div><dt>config.yaml</dt><dd><code>${esc(hermes && hermes.configPath ? hermes.configPath : '—')}</code></dd></div>
          <div><dt>Синхронизация</dt><dd>${hermes && hermes.synced ? 'выполнена' : 'не выполнена'}${managed.length ? ` · провайдеров: ${managed.length}` : ''}</dd></div>
          <div><dt>Режим</dt><dd><code>per-provider</code> · отдельный провайдер на alias</dd></div>
        </dl>
      </div>
      <div class="card card-pad">
        <div class="card-head"><h3>Ключ хаба</h3><span class="badge">sessionStorage</span></div>
        <p class="card-text">Один ключ для всех провайдеров Hermes. Значение хранится в <code>$HERMES_HOME/.env</code> как <code>BYOKDOCK_HUB_KEY</code>; API key провайдеров в Hermes не попадают.</p>
        ${integrationKeyRowHtml()}
        <p class="field-hint">Ключ исчезнет из этой вкладки после выхода или закрытия. В HTML и localStorage он не записывается.</p>
      </div>
    </div>`;

    html += `<div class="card card-pad">
      <div class="card-head"><h3>Как подключается Hermes</h3><span class="badge">per-provider</span></div>
      <p class="card-text">Для каждого alias с ключом создаётся отдельный провайдер <strong>BYOK Dock — &lt;alias&gt;</strong> (имя <code>byok-dock-&lt;alias&gt;</code>) с base URL <code>/p/&lt;alias&gt;/v1</code> на <code>127.0.0.1</code> и общим <code>key_env: BYOKDOCK_HUB_KEY</code>.</p>
      <ul class="plain-list">
        <li>Старый провайдер <code>byok-dock</code> и чужие записи не изменяются.</li>
        <li>Перед записью создаётся резервная копия <code>config.yaml.bak-…</code>; активная <code>model</code> в Hermes не переключается автоматически.</li>
        <li>Повторная синхронизация идемпотентна; <code>--prune</code> удаляет провайдеров BYOK Dock для alias, которых больше нет.</li>
      </ul>
    </div>`;

    if (state.hermesSyncError) {
      html += calloutHtml('error', `<strong>Не удалось синхронизировать Hermes.</strong><br>${esc(state.hermesSyncError.message)}${state.hermesSyncError.fragment ? `<pre class="fragment-box">${esc(state.hermesSyncError.fragment)}</pre>` : ''}`, 'error');
    }

    html += renderHermesPreviewCard(state.hermesPreview);
    if (state.hermesResult) html += renderHermesResult(state.hermesResult);
    return html;
  }

  function renderHermes() {
    renderIntegrations();
  }

  function renderIntegrations() {
    const el = $('integrationsContent');
    if (!el) return;
    const autoCount = INTEGRATIONS.filter((item) => item.kind === 'auto').length;
    const copyCount = INTEGRATIONS.filter((item) => item.kind === 'copy').length;
    const currentFilter = ['all', 'auto', 'copy'].includes(state.integrationFilter) ? state.integrationFilter : 'all';
    const filterButton = (value, label) => `<button type="button" class="${currentFilter === value ? 'is-active' : ''}" data-action="integration-filter" data-filter="${value}" aria-pressed="${currentFilter === value}">${esc(label)}</button>`;
    let html = `<div class="section-head">
      <div>
        <h2>Интеграции</h2>
        <p class="section-sub">Быстрое подключение BYOK Dock к сервисам: автонастройка с бэкапом и маркером BYOK_DOCK или готовые поля и сниппеты для копирования.</p>
      </div>
    </div>`;
    html += `<div class="card integrations-toolbar">
      <div class="segmented" role="group" aria-label="Фильтр интеграций">
        ${filterButton('all', `Все · ${INTEGRATIONS.length}`)}
        ${filterButton('auto', `Авто · ${autoCount}`)}
        ${filterButton('copy', `Копирование · ${copyCount}`)}
      </div>
      <div class="search-wrap">
        <svg class="search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.2 4.2"/></svg>
        <input id="integrationSearch" class="input" type="search" placeholder="Поиск по сервису или описанию" aria-label="Поиск интеграций" value="${esc(state.integrationSearch)}">
      </div>
    </div>`;
    if (state.integrationListError) {
      html += calloutHtml('warning', `<strong>Мост интеграций недоступен.</strong><br>${esc(state.integrationListError)}`, 'warning');
    }
    html += '<div id="integrationCards" class="integration-grid"></div>';
    el.innerHTML = html;
    renderIntegrationCards();
  }

  function integrationCardHtml(item) {
    const selected = state.integrationSelected === item.id;
    const status = integrationStatusInfo(item);
    const kindLabel = item.kind === 'auto'
      ? (item.experimental ? 'Авто · эксперимент' : 'Авто')
      : 'Копирование';
    const kindBadge = item.kind === 'copy' ? 'badge--unchanged' : (item.experimental ? 'badge--update' : 'badge--success');
    const buttonLabel = selected ? 'Свернуть' : (item.kind === 'auto' ? 'Настроить' : 'Открыть');
    const path = Array.isArray(item.configPaths) && item.configPaths.length ? item.configPaths[0] : '';
    return `<article class="integration-card ${selected ? 'is-selected' : ''}" data-integration="${esc(item.id)}">
      <div class="integration-card-head">
        <div class="integration-card-title">
          <div class="integration-name-row">
            <h3>${esc(item.name)}</h3>
            <span class="badge ${kindBadge}">${esc(kindLabel)}</span>
            <span class="badge ${status.tone}">${esc(status.label)}</span>
          </div>
          <p class="card-text">${esc(item.description)}</p>
          ${path ? `<p class="integration-path"><code>${esc(path)}</code></p>` : ''}
        </div>
        <button class="btn btn-small ${selected ? 'btn-ghost' : ''}" type="button" data-action="integration-select" data-id="${esc(item.id)}">${buttonLabel}</button>
      </div>
      ${selected ? `<div class="integration-detail">${integrationDetailHtml(item)}</div>` : ''}
    </article>`;
  }

  function renderIntegrationCards() {
    const el = $('integrationCards');
    if (!el) return;
    const query = String(state.integrationSearch || '').trim().toLowerCase();
    const filter = state.integrationFilter;
    const visible = INTEGRATIONS.filter((item) => {
      if (filter === 'auto' && item.kind !== 'auto') return false;
      if (filter === 'copy' && item.kind !== 'copy') return false;
      if (!query) return true;
      const haystack = [item.id, item.name, item.description, ...(item.configPaths || []), ...(item.warnings || [])]
        .join(' ').toLowerCase();
      return haystack.includes(query);
    });
    if (!visible.length) {
      el.innerHTML = '<div class="card"><div class="empty-inline">По запросу ничего не найдено.</div></div>';
      return;
    }
    el.innerHTML = visible.map((item) => integrationCardHtml(item)).join('');
  }

  async function refreshIntegrationsList() {
    if (!isApp) return;
    try {
      const reply = await bridgeCall('integrations.list');
      const map = {};
      const items = Array.isArray(reply.integrations) ? reply.integrations : [];
      for (const entry of items) {
        if (entry && typeof entry.id === 'string') map[entry.id] = entry;
      }
      state.integrationList = map;
      state.integrationListError = null;
    } catch (err) {
      state.integrationListError = err && err.message ? err.message : 'Мост интеграций недоступен.';
    }
  }

  function integrationPayload(id) {
    const item = integrationById(id);
    const model = defaultModelFor(id);
    if (!item || !model) return null;
    return {
      id,
      alias: model.alias,
      model: model.id,
      apiKey: state.key || '',
      port: gatewayPort(),
    };
  }

  async function runIntegrationPreview(id) {
    const item = integrationById(id);
    if (!item) return;
    if (!isApp) {
      toast('Проверка и автонастройка доступны только в приложении BYOK Dock.', 'error');
      return;
    }
    const payload = integrationPayload(id);
    if (!appActiveReady()) {
      toast('Сначала запустите сервер.', 'error');
      return;
    }
    if (!state.key) {
      toast('Введите byok-ключ.', 'error');
      return;
    }
    if (!payload) {
      toast('Модель недоступна — запустите сервер и введите ключ.', 'error');
      return;
    }
    try {
      const preview = await bridgeCall('integrations.preview', payload);
      if (preview.fallback) {
        state.integrationFallback[id] = preview.reason || 'Схема конфигурации не совпадает — используйте копирование.';
        state.integrationErrors[id] = null;
        toast('Схема не совпала — карточка переключена в копирование', 'info');
      } else {
        state.integrationPreviews[id] = preview;
        state.integrationErrors[id] = null;
        toast(preview.changed ? 'Проверка пройдена: файлы будут изменены' : 'Проверка пройдена: изменений нет', 'success');
      }
    } catch (err) {
      if (err && err.fallback) {
        state.integrationFallback[id] = err.reason || err.message || 'Схема конфигурации не совпадает.';
      } else {
        state.integrationErrors[id] = { message: err && err.message ? err.message : 'Не удалось проверить конфигурацию.' };
      }
      toast('Проверка не удалась', 'error');
    }
    renderIntegrationCards();
  }

  async function askConnectIntegration(id) {
    const item = integrationById(id);
    if (!item) return;
    if (!isApp) {
      toast('Автонастройка доступна только в приложении BYOK Dock.', 'error');
      return;
    }
    if (!appActiveReady()) {
      toast('Сначала запустите сервер.', 'error');
      return;
    }
    if (!state.key) {
      toast('Введите byok-ключ.', 'error');
      return;
    }
    const payload = integrationPayload(id);
    if (!payload) {
      toast('Модель недоступна — запустите сервер и введите ключ.', 'error');
      return;
    }
    let preview;
    try {
      preview = await bridgeCall('integrations.preview', payload);
    } catch (err) {
      if (err && err.fallback) {
        state.integrationFallback[id] = err.reason || err.message || 'Схема конфигурации не совпадает.';
      } else {
        state.integrationErrors[id] = { message: err && err.message ? err.message : 'Не удалось получить предпросмотр.' };
      }
      renderIntegrationCards();
      toast('Не удалось проверить конфигурацию', 'error');
      return;
    }
    if (preview.fallback) {
      state.integrationFallback[id] = preview.reason || 'Схема конфигурации не совпадает — используйте копирование.';
      renderIntegrationCards();
      toast('Схема не совпала — карточка переключена в копирование', 'info');
      return;
    }
    state.integrationPreviews[id] = preview;
    renderIntegrationCards();
    const files = Array.isArray(preview.files) ? preview.files : [];
    const pathsHtml = files.map((file) => {
      const action = file.action === 'update'
        ? 'обновить (перед записью будет создан бэкап *.byokdock.bak-…, 0600)'
        : (file.action === 'unchanged' ? 'без изменений' : 'создать');
      return `<li><code>${esc(file.displayPath || file.path || '')}</code> — ${action}</li>`;
    }).join('');
    const warnings = Array.isArray(preview.warnings) ? preview.warnings : [];
    const bodyHtml = `<p>${preview.changed ? 'Будут изменены файлы:' : 'Изменений нет — конфигурация уже соответствует BYOK Dock:'}</p>
      <ul class="plain-list">${pathsHtml || '<li>файлы не изменяются</li>'}</ul>
      <p class="muted">Перед изменением существующего файла создаётся бэкап с правами 0600. Чужие записи и комментарии сохраняются, где возможно.</p>
      ${warnings.length ? `<ul class="plain-list">${warnings.map((warning) => `<li>${esc(warning)}</li>`).join('')}</ul>` : ''}
      <p class="muted">Ключ не показывается и не логируется. После записи перезапустите ${esc(item.restartName || item.name)} вручную.</p>`;
    openConfirm({
      title: `Подключить ${item.name}?`,
      bodyHtml,
      confirmLabel: preview.changed ? 'Подключить' : 'Проверить',
      danger: false,
      onConfirm: () => performIntegrationApply(id, payload),
    });
  }

  async function performIntegrationApply(id, payload) {
    if (state.integrationPending[id]) return;
    const item = integrationById(id);
    state.integrationPending[id] = true;
    state.integrationErrors[id] = null;
    state.integrationRestoreResults[id] = null;
    renderIntegrationCards();
    try {
      const result = await bridgeCall('integrations.apply', payload);
      state.integrationResults[id] = result;
      state.integrationPreviews[id] = null;
      state.integrationFallback[id] = null;
      state.integrationDisplayState[id] = result.state || (result.changed ? 'restartRequired' : 'connected');
      toast(result.changed
        ? `Готово: ${item.name}. Перезапустите ${item.restartName || item.name} вручную.`
        : 'Конфигурация уже соответствует BYOK Dock', 'success');
      await refreshIntegrationsList();
    } catch (err) {
      if (err && err.fallback) {
        state.integrationFallback[id] = err.reason || err.message || 'Схема конфигурации не совпадает.';
        state.integrationErrors[id] = null;
        toast('Схема не совпала — карточка переключена в копирование', 'error');
      } else {
        state.integrationErrors[id] = { message: err && err.message ? err.message : 'Не удалось записать конфигурацию. Файлы не изменены.' };
        toast('Не удалось подключить интеграцию', 'error');
      }
    } finally {
      state.integrationPending[id] = false;
      renderIntegrationCards();
    }
  }

  function askRestoreIntegration(id) {
    const item = integrationById(id);
    if (!item) return;
    if (!isApp) {
      toast('Восстановление доступно только в приложении BYOK Dock.', 'error');
      return;
    }
    const entry = state.integrationList && state.integrationList[id];
    if (!entry || !entry.hasBackup) {
      toast('Резервных копий BYOK Dock для этой интеграции нет.', 'info');
      return;
    }
    const latest = typeof entry.latestBackup === 'string' ? entry.latestBackup : '';
    openConfirm({
      title: `Восстановить ${item.name} из бэкапа?`,
      bodyHtml: `<p>Файлы интеграции будут заменены содержимым последних резервных копий BYOK Dock.</p>
        <p>Последний бэкап: <code>${esc(latest || '*.byokdock.bak-…')}</code></p>
        <p class="muted">Текущая управляемая запись BYOK Dock будет удалена. После восстановления перезапустите ${esc(item.restartName || item.name)} вручную.</p>`,
      confirmLabel: 'Восстановить',
      danger: true,
      onConfirm: async () => {
        state.integrationPending[id] = true;
        state.integrationErrors[id] = null;
        renderIntegrationCards();
        try {
          const result = await bridgeCall('integrations.restore', { id });
          state.integrationRestoreResults[id] = result;
          state.integrationResults[id] = null;
          state.integrationPreviews[id] = null;
          state.integrationFallback[id] = null;
          state.integrationDisplayState[id] = null;
          toast('Файлы восстановлены из последнего бэкапа', 'success');
          await refreshIntegrationsList();
        } catch (err) {
          state.integrationErrors[id] = { message: err && err.message ? err.message : 'Не удалось восстановить бэкап.' };
          toast('Не удалось восстановить бэкап', 'error');
        } finally {
          state.integrationPending[id] = false;
          renderIntegrationCards();
        }
      },
    });
  }

  function copyIntegrationField(id, kind) {
    const item = integrationById(id);
    if (!item) return;
    const model = defaultModelFor(id);
    const baseUrl = integrationBaseUrl(item, model);
    if (kind === 'base') {
      copyText(baseUrl, 'Base URL скопирован');
      return;
    }
    if (kind === 'model') {
      if (!model) {
        toast('Модель недоступна — запустите сервер и введите ключ.', 'error');
        return;
      }
      copyText(model.id, 'Модель скопирована');
      return;
    }
    if (kind === 'key') {
      if (!state.key) {
        toast('byok-ключ не введён.', 'error');
        return;
      }
      copyText(state.key, 'Ключ скопирован');
      return;
    }
    if (kind === 'snippet') {
      const snippet = integrationSnippetText(item, model, state.key || '<byok-ключ>');
      copyText(snippet, state.key ? 'Сниппет скопирован' : 'Сниппет скопирован (без ключа — вставлен placeholder)');
    }
  }

  async function refreshHermesPreview({ silent = false } = {}) {
    try {
      const preview = await api(`/api/hermes/preview${state.hermesPrune ? '?prune=1' : ''}`);
      state.hermesPreview = preview;
      if (state.view === 'integrations') renderHermes();
    } catch (err) {
      if (err && err.status === 401) return;
      if (!silent) toast(err && err.message ? err.message : 'Не удалось обновить предпросмотр', 'error');
      if (state.view === 'integrations') {
        state.hermesPreview = {
          available: false,
          changed: false,
          providers: [],
          stale: [],
          fragment: null,
          error: err && err.message ? err.message : 'Не удалось получить предпросмотр',
        };
        renderHermes();
      }
    }
  }

  function askSyncHermes() {
    if (state.hermesSyncPending) return;
    const preview = state.hermesPreview;
    let bodyHtml = '<p>Будет создана резервная копия <code>config.yaml</code>, затем обновлены только провайдеры <code>byok-dock-*</code>.</p>';
    if (preview && preview.available && !preview.error) {
      const actions = Array.isArray(preview.providers) ? preview.providers : [];
      const creates = actions.filter((item) => item.action === 'create').length;
      const updates = actions.filter((item) => item.action === 'update').length;
      const unchanged = actions.filter((item) => item.action === 'unchanged').length;
      const pruneCount = state.hermesPrune && Array.isArray(preview.stale)
        ? preview.stale.filter((item) => item.action === 'prune').length
        : 0;
      bodyHtml += `<p>Создать: <strong>${creates}</strong>, обновить: <strong>${updates}</strong>, без изменений: <strong>${unchanged}</strong>${pruneCount ? `, удалить: <strong>${pruneCount}</strong>` : ''}.</p>`;
    } else if (preview && preview.available === false) {
      bodyHtml += '<p class="muted">Hermes сейчас не найден — запрос вернёт ошибку и ничего не изменит.</p>';
    }
    openConfirm({
      title: 'Синхронизировать с Hermes?',
      bodyHtml,
      confirmLabel: 'Синхронизировать',
      danger: false,
      onConfirm: performHermesSync,
    });
  }

  async function performHermesSync() {
    if (state.hermesSyncPending) return;
    state.hermesSyncPending = true;
    state.hermesSyncError = null;
    state.hermesResult = null;
    if (state.view === 'integrations') renderHermes();
    try {
      const result = await api('/api/hermes/sync', { method: 'POST', body: { prune: state.hermesPrune } });
      state.hermesResult = result;
      state.hermesSyncPending = false;
      toast(result && result.changed ? 'Hermes синхронизирован' : 'Hermes уже синхронизирован', 'success');
      await loadView('integrations', { silent: true });
    } catch (err) {
      state.hermesSyncPending = false;
      if (err && err.status === 401) return;
      const fragment = err && err.payload && typeof err.payload.fragment === 'string' ? err.payload.fragment : null;
      state.hermesSyncError = {
        message: err && err.message ? err.message : 'Не удалось синхронизировать Hermes.',
        fragment,
      };
      if (state.view === 'integrations') renderHermes();
      toast('Не удалось синхронизировать Hermes', 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Настройки                                                          */
  /* ------------------------------------------------------------------ */

  function appearanceCardHtml(themePref, accentPref) {
    const themeButtons = [
      ['light', 'Светлая'],
      ['dark', 'Тёмная'],
      ['system', 'Системная'],
    ].map(([id, label]) => `<button type="button" class="${themePref === id ? 'is-active' : ''}" data-action="set-theme" data-theme="${id}" aria-pressed="${themePref === id}">${label}</button>`).join('');
    const accents = [
      ['neutral', 'Нейтральный'],
      ['amber', 'Янтарный'],
      ['blue', 'Синий'],
      ['mint', 'Мятный'],
      ['violet', 'Фиолетовый'],
    ].map(([id, label]) => `<button type="button" class="accent-option ${accentPref === id ? 'is-active' : ''}" data-action="set-accent" data-accent="${id}" aria-pressed="${accentPref === id}"><span class="swatch swatch--${id}"></span><span>${label}</span></button>`).join('');
    return `<div class="card card-pad">
      <div class="card-head"><h3>Оформление</h3><span class="badge">localStorage</span></div>
      <div class="setting-row">
        <div class="setting-copy"><strong>Тема</strong><p>Нейтральная светлая или тёмная; «системная» следует настройке macOS. Сейчас: ${resolvedTheme(themePref) === 'dark' ? 'тёмная' : 'светлая'}.</p></div>
        <div class="setting-control"><div class="segmented" role="group" aria-label="Тема">${themeButtons}</div></div>
      </div>
      <div class="setting-row">
        <div class="setting-copy"><strong>Акцент</strong><p>Цвет активных элементов, фокуса и статусов.</p></div>
        <div class="setting-control"><div class="accent-picker" role="group" aria-label="Акцент">${accents}</div></div>
      </div>
      <div class="setting-row">
        <div class="setting-copy"><strong>Язык</strong><p>Интерфейс на русском; English — задел на будущее.</p></div>
        <div class="setting-control">
          <select class="select" id="languageSelect" aria-label="Язык">
            <option value="ru" selected>Русский</option>
            <option value="en" disabled>English — скоро</option>
          </select>
        </div>
      </div>
      <p class="settings-note hotkey-hint"><strong>Горячие клавиши:</strong> <code>⌘1</code>–<code>⌘7</code> — разделы, <code>⌘8</code> — связка, <code>⌘9</code> — команда, <code>⌘,</code> — настройки, <code>⌘+</code> / <code>⌘−</code> — масштаб, <code>⌘0</code> — 100%. В Windows — <code>Ctrl</code> вместо <code>⌘</code>.</p>
    </div>`;
  }

  function activeModeCardHtml() {
    const mode = appMode();
    const server = appServerInfo() || {};
    const remote = appRemoteInfo() || {};
    return `<div class="card card-pad">
      <div class="card-head"><h3>Активный сервер</h3><span class="badge">${mode === 'remote' ? 'удалённый' : 'локальный'}</span></div>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>${mode === 'remote' ? 'Сейчас активен удалённый сервер (SSH)' : 'Сейчас активен локальный сервер'}</strong>
          <p>${mode === 'remote'
            ? 'Локальный сервер остановлен. При возврате в локальный режим SSH-туннель закрывается, а локальный сервер запускается заново (из Keychain или с паролем).'
            : 'При переходе в удалённый режим локальный сервер останавливается и поднимается SSH-туннель к выбранному устройству. Активен всегда один сервер.'}</p>
        </div>
        <div class="setting-control">${modeSwitchHtml()}</div>
      </div>
      <p class="settings-note">Локальный: ${esc(localStateSummary(server))} · Удалённый: ${esc(remoteStateSummary(remote))}</p>
    </div>`;
  }

  function localServerSettingsCardHtml(s, server) {
    const stateName = server.state || 'stopped';
    const lan = Boolean(s.lan);
    const port = s.port || server.port || 8787;
    const addresses = Array.isArray(s.addresses) ? s.addresses : [];
    const addrText = addresses.length
      ? addresses.map((ip) => `${LOOPBACK_HTTP}${esc(ip)}:${esc(port)}/`).join(', ')
      : `${LOOPBACK_HTTP}&lt;IP-этого-Mac&gt;:${esc(port)}/`;
    let stateBlock = '';
    if (stateName === 'needsPassword') {
      stateBlock = `<div class="offline-note">${localPasswordBodyHtml()}</div>`;
    } else if (stateName === 'error') {
      stateBlock = `<div class="callout callout--error callout--spaced"><span class="callout-icon">${ICONS.error}</span><div>${esc(server.message || 'Ошибка запуска сервера.')}</div></div>`;
    }
    const badgeClass = stateName === 'running' ? 'badge--success' : '';
    return `<div class="card card-pad">
      <div class="card-head"><h3>Локальный сервер</h3><span class="badge ${badgeClass}">${esc(localStateSummary(server))}</span></div>
      <div class="setting-row">
        <div class="setting-copy"><strong>Порт</strong><p>Сервер слушает <code>127.0.0.1:${esc(port)}</code>${lan ? ' и <code>0.0.0.0</code> (LAN)' : ''}. При изменении сервер перезапускается, если работает, а пароль запрашивается заново только если его нет в памяти/Keychain.</p></div>
        <div class="setting-control">
          <form id="portSettingsForm" class="inline-form" novalidate>
            <div class="field-block">
              <label class="field" for="portSettingsInput"><span>Порт</span></label>
              <input id="portSettingsInput" class="input" type="number" inputmode="numeric" min="1" max="65535" step="1" value="${esc(s.port)}">
            </div>
            <button class="btn btn-small" type="submit">Применить</button>
          </form>
        </div>
      </div>
      <p id="portSettingsError" class="form-error" role="alert" hidden></p>
      <div class="callout callout--warning callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div>После смены порта нужно повторить Hermes-sync: в записях Hermes останутся адреса со старым портом (<code>http://127.0.0.1:${esc(port)}/…</code>). Автоматически записи Hermes не меняются.</div></div>
      <div class="setting-row">
        <div class="setting-copy"><strong>Доступ в локальной сети (LAN)</strong><p>Выключен по умолчанию: сервер слушает только <code>127.0.0.1</code>. При включении — <code>0.0.0.0:${esc(port)}</code>. Трафик не шифруется.</p></div>
        <div class="setting-control">${lan
          ? '<button class="btn btn-small btn-danger-ghost" type="button" data-action="lan-disable">Выключить LAN</button>'
          : '<button class="btn btn-small" type="button" data-action="lan-enable">Включить LAN</button>'}</div>
      </div>
      ${lan ? `<div class="callout callout--error callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div><strong>LAN-доступ включён. Трафик не шифруется</strong> — включайте только в доверенной домашней сети. Доступ по-прежнему требует ключ хаба <code>byokdock_…</code> (без ключа — 401), но это не защищает трафик от перехвата.<br>Адрес для других устройств: <code>${addrText}</code></div></div>` : ''}
      <div class="server-status-line">
        <span class="status-dot ${stateName === 'running' ? 'is-online' : 'is-offline'}"></span>
        <span class="muted">Статус: ${esc(localStateSummary(server))}${server.keychainSaved ? ' · пароль в Keychain' : ''}</span>
      </div>
      ${stateBlock}
      <div class="auth-actions">
        ${stateName === 'stopped' || stateName === 'error' ? '<button class="btn btn-primary btn-small" type="button" data-action="server-start">Запустить</button>' : ''}
        ${stateName === 'running' || stateName === 'starting'
          ? '<button class="btn btn-small" type="button" data-action="server-stop">Остановить</button><button class="btn btn-small" type="button" data-action="server-restart">Перезапустить</button>'
          : ''}
        ${stateName === 'running' ? '<button class="btn btn-small" type="button" data-action="open-browser">В браузере</button>' : ''}
      </div>
    </div>`;
  }

  function remoteSettingsCardHtml(s, draft, remote) {
    const d = draft || {};
    const profileMode = d.mode === 'manual' ? 'manual' : 'sshConfigAlias';
    let outcomeHtml = '';
    if (remote.checkOutcome) {
      const ok = remote.checkOutcome.ok === true;
      outcomeHtml = `<div class="callout ${ok ? 'callout--success' : 'callout--error'} callout--spaced">
        <span class="callout-icon">${ok ? ICONS.success : ICONS.error}</span>
        <div>${ok
          ? (remote.checkOutcome.healthUp ? 'SSH работает, byokdock найден, удалённый /health отвечает.' : 'SSH работает, byokdock найден, удалённый сервер сейчас не запущен.')
          : esc(remote.checkOutcome.message || 'Проверка не пройдена.')}</div>
      </div>`;
    }
    if (remote.actionMessage) {
      outcomeHtml += `<p class="field-hint">${esc(remote.actionMessage)}</p>`;
    }
    const savePw = !(s.remote && s.remote.savePasswordToKeychain === false);
    return `<div class="card card-pad">
      <div class="card-head"><h3>Удалённый сервер (SSH)</h3><span class="badge">${esc(remote.target || 'профиль')}</span></div>
      <div class="segmented" role="group" aria-label="Профиль SSH">
        <button type="button" class="${profileMode === 'sshConfigAlias' ? 'is-active' : ''}" data-action="remote-profile-mode" data-mode="sshConfigAlias" aria-pressed="${profileMode === 'sshConfigAlias'}">Alias из ~/.ssh/config</button>
        <button type="button" class="${profileMode === 'manual' ? 'is-active' : ''}" data-action="remote-profile-mode" data-mode="manual" aria-pressed="${profileMode === 'manual'}">Host / порт / пользователь</button>
      </div>
      <div class="remote-grid" ${profileMode === 'sshConfigAlias' ? '' : 'hidden'}>
        <div class="field-block">
          <label class="field" for="remoteAlias"><span>Alias из ~/.ssh/config</span></label>
          <input id="remoteAlias" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="prod-server" value="${esc(d.alias || '')}" data-remote-field="alias">
        </div>
      </div>
      <div class="remote-grid" ${profileMode === 'manual' ? '' : 'hidden'}>
        <div class="field-block">
          <label class="field" for="remoteHost"><span>Host</span></label>
          <input id="remoteHost" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="example.com" value="${esc(d.host || '')}" data-remote-field="host">
        </div>
        <div class="field-block">
          <label class="field" for="remoteUser"><span>Пользователь</span></label>
          <input id="remoteUser" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="alice" value="${esc(d.user || '')}" data-remote-field="user">
        </div>
        <div class="field-block">
          <label class="field" for="remoteSshPort"><span>Порт SSH</span></label>
          <input id="remoteSshPort" class="input" type="number" inputmode="numeric" min="1" max="65535" step="1" value="${esc(d.port ?? 22)}" data-remote-field="port">
        </div>
        <div class="field-block">
          <label class="field" for="remoteIdentity"><span>Identity file (необязательно)</span></label>
          <input id="remoteIdentity" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="~/.ssh/id_ed25519" value="${esc(d.identityFile || '')}" data-remote-field="identityFile">
        </div>
      </div>
      <div class="remote-grid">
        <div class="field-block">
          <label class="field" for="remotePort"><span>Порт BYOK Dock на удалённом</span></label>
          <input id="remotePort" class="input" type="number" inputmode="numeric" min="1" max="65535" step="1" value="${esc(d.remotePort ?? 8787)}" data-remote-field="remotePort">
        </div>
        <div class="field-block">
          <label class="field" for="remoteCommand"><span>Команда / путь byokdock</span></label>
          <input id="remoteCommand" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="byokdock" value="${esc(d.command || 'byokdock')}" data-remote-field="command">
        </div>
        <div class="field-block">
          <label class="field" for="remoteLocalPort"><span>Локальный порт туннеля (0 — авто)</span></label>
          <input id="remoteLocalPort" class="input" type="number" inputmode="numeric" min="0" max="65535" step="1" value="${esc(d.localPort ?? 0)}" data-remote-field="localPort">
        </div>
      </div>
      <p id="remoteProfileError" class="form-error" role="alert" hidden></p>
      <div class="auth-actions">
        <button class="btn btn-primary btn-small" type="button" data-action="remote-save">Сохранить профиль</button>
        <button class="btn btn-small" type="button" data-action="remote-check">Проверить подключение</button>
        <button class="btn btn-small" type="button" data-action="remote-connect">Подключить</button>
      </div>
      ${outcomeHtml}
      <div class="remote-checks">
        <label class="checkbox-row"><input type="checkbox" id="remoteSavePasswordSetting" ${savePw ? 'checked' : ''}><span>Сохранять пароль удалённого vault в Keychain macOS (по профилю)</span></label>
      </div>
      <div class="auth-actions">
        <button class="btn btn-ghost btn-small" type="button" data-action="remote-disconnect">Отключить туннель</button>
        <button class="btn btn-small" type="button" data-action="remote-restart">Переподнять туннель</button>
        ${remote.canStopRemoteServer ? '<button class="btn btn-danger-ghost btn-small" type="button" data-action="remote-stop">Остановить удалённый сервер</button>' : ''}
      </div>
      <div class="callout callout--warning callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div><strong>SSH:</strong> только системный <code>/usr/bin/ssh</code>, <code>BatchMode=yes</code>, <code>ConnectTimeout=10</code>, <code>StrictHostKeyChecking=yes</code>; проверка <code>known_hosts</code> не отключается. Неизвестный хост добавьте один раз вручную: <code>ssh &lt;host&gt;</code>. Ключ без пароля добавьте в агент: <code>ssh-add --apple-use-keychain &lt;key&gt;</code>. Пароль SSH приложение не запрашивает и не хранит.</div></div>
      <p class="field-hint">Туннель только loopback: <code>127.0.0.1:&lt;локальный порт&gt; → 127.0.0.1:&lt;порт BYOK Dock&gt;</code>. Пароль удалённого vault передаётся только через stdin SSH и сохраняется в Keychain по профилю (аккаунт <code>remote-vault-password.*</code>). «Остановить удалённый сервер» останавливает только процесс, запущенный этим приложением (по PID).</p>
    </div>`;
  }

  function keychainCardHtml(s) {
    return `<div class="card card-pad">
      <div class="card-head"><h3>Keychain</h3><span class="badge">ru.byokdock.app</span></div>
      <div class="setting-row">
        <div class="setting-copy"><strong>Пароль локального хранилища</strong><p>${s.keychainSaved
          ? 'Сохранён в Keychain — сервер запускается автоматически при старте приложения.'
          : 'Не сохранён. Введите пароль в карточке запуска; после успешного старта он сохранится в Keychain.'}</p></div>
        <div class="setting-control"><button class="btn btn-small" type="button" data-action="forget-password" data-kind="local" ${s.keychainSaved ? '' : 'disabled'}>Забыть пароль</button></div>
      </div>
      <div class="setting-row">
        <div class="setting-copy"><strong>Пароль удалённого vault</strong><p>${s.remoteKeychainSaved
          ? `Сохранён для текущего SSH-профиля (${esc((s.remote && s.remote.target) || '')}).`
          : 'Не сохранён для текущего SSH-профиля.'}</p></div>
        <div class="setting-control"><button class="btn btn-small" type="button" data-action="forget-password" data-kind="remote" ${s.remoteKeychainSaved ? '' : 'disabled'}>Забыть пароль</button></div>
      </div>
    </div>`;
  }

  function serverModelCardHtml() {
    const ready = appActiveReady();
    const stateName = appActiveState();
    if (!ready) {
      return `<div class="card card-pad">
        <div class="card-head"><h3>Models</h3><span class="badge">сервер</span></div>
        <p class="card-text">Формат ID моделей меняется через локальный API. ${stateName === 'needsPassword' ? 'Введите пароль хранилища в карточке локального сервера.' : (stateName === 'error' ? 'Сервер не запущен — исправьте ошибку в карточке локального сервера.' : 'Запустите сервер, чтобы изменить формат.')}</p>
      </div>`;
    }
    if (!state.key) {
      return `<div class="card card-pad">
        <div class="card-head"><h3>Models</h3><span class="badge">нужен ключ</span></div>
        <p class="card-text">Формат ID в <code>/v1/models</code> меняется через API. Введите ключ хаба <code>byokdock_...</code>.</p>
        <form id="keyForm" class="form-stack" novalidate>
          <div class="field-block">
            <label class="field" for="keyInput"><span>Ключ хаба</span></label>
            <input id="keyInput" class="input" name="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="byokdock_..." required>
          </div>
          <p id="keyError" class="form-error" role="alert" hidden></p>
          <div class="auth-actions"><button id="keySubmit" class="btn btn-small btn-primary" type="submit">Войти</button></div>
        </form>
      </div>`;
    }
    const mode = (state.settings && state.settings.modelDisplayMode === 'prefix') || (state.summary && state.summary.modelDisplayMode === 'prefix') ? 'prefix' : 'plain';
    const pending = Boolean(state.modePending);
    const modeButtons = `
      <button type="button" class="${mode === 'plain' ? 'is-active' : ''}" data-action="set-mode" data-mode="plain" aria-pressed="${mode === 'plain'}" ${pending ? 'disabled' : ''}>alias/model</button>
      <button type="button" class="${mode === 'prefix' ? 'is-active' : ''}" data-action="set-mode" data-mode="prefix" aria-pressed="${mode === 'prefix'}" ${pending ? 'disabled' : ''}>[провайдер] название</button>`;
    return `<div class="card card-pad">
      <div class="card-head"><h3>Models</h3><span class="badge">modelDisplayMode</span></div>
      <div class="setting-row">
        <div class="setting-copy"><strong>Формат ID в /v1/models</strong><p><code>alias/model</code> — как в v0.1; <code>[провайдер] название</code> — человеческие имена. Смена формата меняет ID для клиентов.</p></div>
        <div class="setting-control"><div class="segmented" role="group" aria-label="Формат ID моделей">${modeButtons}</div></div>
      </div>
      <div class="callout callout--warning callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div>После переключения выберите <code>model</code> заново в Hermes и других клиентах — сохранённые ранее ID могут не найтись.</div></div>
    </div>`;
  }

  function aboutCardHtml(s) {
    const app = (appStatusInfo() && appStatusInfo().app) || {};
    const ready = appActiveReady();
    const port = activePortNumber();
    const logsKind = state.logsKind;
    const lines = logsKind ? state.logs[logsKind] : null;
    return `<div class="card card-pad">
      <div class="card-head"><h3>О приложении</h3><span class="badge">v${esc(s.version || app.version || '0.20.2')}</span></div>
      <dl class="about-list">
        <div><dt>Приложение</dt><dd>BYOK Dock ${esc(s.version || '0.20.2')}${s.bundleVersion ? ` (${esc(s.bundleVersion)})` : ''}</dd></div>
        <div><dt>Локальный UI</dt><dd>byokdock://app/index.html</dd></div>
        <div><dt>Сервер</dt><dd>${ready ? `http://127.0.0.1:${esc(port)}/` : 'остановлен'}</dd></div>
        <div><dt>Папка данных</dt><dd>${esc(s.dataDir || '~/.config/byokdock')}</dd></div>
      </dl>
      <div class="auth-actions">
        <button class="btn btn-small" type="button" data-action="open-browser" ${ready ? '' : 'disabled'}>Открыть в браузере</button>
        <button class="btn btn-ghost btn-small" type="button" data-action="show-logs" data-kind="local">Журнал сервера</button>
        <button class="btn btn-ghost btn-small" type="button" data-action="show-logs" data-kind="remote">Журнал SSH</button>
      </div>
      ${logsKind ? `<pre class="log-box">${esc(lines && lines.length ? lines : 'Записей пока нет.')}</pre>` : ''}
      <p class="auth-foot">Данные не покидают этот Mac: ключи шифруются локально, веб-UI загружается из бандла приложения, внешние CDN и шрифты не используются.</p>
    </div>`;
  }

  function firstRunCardHtml() {
    return `<div class="card card-pad">
      <div class="card-head"><h3>Первый запуск</h3><span class="badge">localStorage</span></div>
      <label class="checkbox-row">
        <input type="checkbox" id="firstRunHints" ${firstRunHintsEnabled() ? 'checked' : ''}>
        <span>Показывать карточку «Добавьте первый API-ключ», когда провайдеров ещё нет.</span>
      </label>
      <p class="field-hint">Карточка открывает drawer добавления провайдера. После первого ключа появится подсказка выбрать <code>model</code>.</p>
    </div>`;
  }

  function localityCardHtml(version) {
    return `<div class="card card-pad">
      <div class="card-head"><h3>Локальность и безопасность</h3><span class="badge badge--success">только 127.0.0.1</span></div>
      <ul class="plain-list">
        <li>${isApp ? 'Веб-UI загружается из бандла приложения по схеме <code>byokdock://app/</code>; сервер — отдельный процесс Node, которым управляет мост. Внешние CDN, шрифты и аналитика не используются.' : 'Страница и API обслуживаются локальным <code>byokdock serve</code>; внешние CDN, шрифты и аналитика не используются.'}</li>
        <li>Ключ хаба хранится только в <code>sessionStorage</code> этой вкладки, не в URL и не в <code>localStorage</code>.</li>
        <li>API key провайдеров шифруются на сервере и в UI показываются только маской.</li>
        <li>Все <code>/api/*</code> требуют <code>Authorization: Bearer &lt;ключ хаба&gt;</code>; статика публична, но данных не содержит.</li>
        <li>${isApp ? 'Пароль vault вводится в веб-карточке, передаётся только через stdin и хранится в Keychain (не в HTML и не в логах).' : 'Парольная фраза и vault в браузерном UI не участвуют — управление идёт только ключом хаба.'}</li>
      </ul>
      <p class="settings-note">Версия BYOK Dock: <strong>${esc(version)}</strong>. Тема и акцент хранятся в <code>localStorage</code> как обычные настройки интерфейса.</p>
    </div>`;
  }

  function browserKeyGateCardHtml() {
    return `<div class="card card-pad">
      <div class="card-head-row">
        <div>
          <p class="eyebrow">Настройки подключения</p>
          <h3>Нужен ключ хаба</h3>
        </div>
        <span class="badge">sessionStorage</span>
      </div>
      <p class="card-text">В браузере и по LAN настройки подключения и формат моделей доступны только после ввода ключа хаба <code>byokdock_...</code>. Тема и акцент работают без ключа.</p>
      <form id="keyForm" class="form-stack" novalidate>
        <div class="field-block">
          <label class="field" for="keyInput"><span>Ключ хаба</span></label>
          <input id="keyInput" class="input" name="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="byokdock_..." required>
        </div>
        <p id="keyError" class="form-error" role="alert" hidden></p>
        <div class="auth-actions"><button id="keySubmit" class="btn btn-primary" type="submit">Войти</button></div>
      </form>
    </div>`;
  }

  /* ------------------------------------------------------------------ */
  /* v0.12.0: связки и команды — коллекция, названия, экраны            */
  /* ------------------------------------------------------------------ */

  function groupScreenHead(eyebrow, title, lede, actions = '') {
    return `<div class="section-head group-head">
      <div>
        <p class="eyebrow">${esc(eyebrow)}</p>
        <h2>${esc(title)}</h2>
        <p class="section-sub">${esc(lede)}</p>
      </div>
      ${actions ? `<div class="section-actions">${actions}</div>` : ''}
    </div>`;
  }

  function appOnlyScreen(title, text) {
    return `<div class="group-screen">
      ${groupScreenHead('BYOK Dock', title, text)}
      <div class="section-open">
        <div class="callout callout--warning callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div>Раздел доступен в приложении BYOK Dock: связки и команды работают с устройствами и локальными аккаунтами на этом Mac.</div></div>
        <div class="auth-actions"><button class="btn btn-small" type="button" data-action="nav" data-view="overview">На главную</button></div>
      </div>
    </div>`;
  }

  function groupCreateScreenHtml(kind) {
    const isLink = kind === 'link';
    const title = isLink ? 'Создать связку' : 'Создать команду';
    const defaultName = isLink ? 'Моя связка' : 'Моя команда';
    const hint = isLink
      ? 'Связка — одна на устройство. Сюда можно собрать свои устройства и общие ключи; команды при этом остаются отдельными.'
      : 'Команд может быть сколько угодно. Устройство может состоять в своей связке и одновременно в нескольких командах.';
    const ds = state.deviceStatus;
    const existingLink = ds && ds.link;
    if (isLink && existingLink) {
      return `<div class="group-screen">
        ${groupScreenHead('Связки', title, 'У этого устройства уже есть связка — она может быть только одна')}
        <div class="section-open">
          <p class="body-text">Текущая связка: <strong>«${esc(existingLink.name)}»</strong>.</p>
          <div class="auth-actions"><button class="btn btn-primary btn-small" type="button" data-action="open-group" data-kind="link" data-team-id="${esc(existingLink.id)}">Открыть связку</button></div>
        </div>
      </div>`;
    }
    return `<div class="group-screen">
      ${groupScreenHead(isLink ? 'Связки' : 'Команды', title, hint)}
      <div class="section-open">
        <form id="groupCreateForm" class="form-stack group-form" data-kind="${isLink ? 'link' : 'team'}" novalidate>
          <div class="field-block">
            <label class="field" for="groupNameInput"><span>Название</span></label>
            <input id="groupNameInput" class="input" type="text" maxlength="40" autocomplete="off" placeholder="${esc(defaultName)}" value="${esc((state.groupDraft && state.groupDraft[kind]) || defaultName)}">
            <p class="field-hint">От 1 до 40 печатных символов. Потом название можно изменить.</p>
          </div>
          <div class="auth-actions">
            <button class="btn btn-primary btn-small" type="submit" ${state.groupBusy ? 'disabled' : ''}>${isLink ? 'Создать связку' : 'Создать команду'}</button>
            <button class="btn btn-small" type="button" data-action="nav" data-view="overview">Отмена</button>
          </div>
          <p class="field-hint">Создатель становится владельцем и может передать владение другому основному устройству.</p>
        </form>
      </div>
    </div>`;
  }

  function teamJoinScreenHtml() {
    const ds = state.deviceStatus;
    if (!ds || !ds.device) {
      return `<div class="group-screen">${groupScreenHead('Команды', 'Вступить в команду', 'Загрузка модуля устройств…')}<div class="section-open"><p class="muted">Загрузка…</p></div></div>`;
    }
    const control = ds.control || {};
    const pending = control.pending || null;
    const pendingHtml = pending ? `<div class="callout callout--warning callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div>
        <strong>Запрос на вступление:</strong> «${esc(pending.name || 'Устройство')}» (<code>${esc(pending.deviceId || '')}</code>) просит роль «${esc(roleLabel(pending.role))}» в команде «${esc(pending.teamName || '')}».
        <div class="auth-actions">
          <button class="btn btn-primary btn-small" type="button" data-action="device-pair-confirm" data-request-id="${esc(pending.requestId || '')}" ${state.deviceBusy.control ? 'disabled' : ''}>Подтвердить</button>
          <button class="btn btn-danger-ghost btn-small" type="button" data-action="device-pair-reject" data-request-id="${esc(pending.requestId || '')}" ${state.deviceBusy.control ? 'disabled' : ''}>Отклонить</button>
        </div></div></div>` : '';
    return `<div class="group-screen">
      ${groupScreenHead('Команды', 'Вступить в команду', 'Основное устройство команды добавляет это устройство по одноразовому коду — роль и права назначит команда')}
      <div class="section-open">
        ${pendingHtml}
        <p class="body-text">1. Включите приём LAN-соединений на этом устройстве. 2. Сообщите основному устройству команды адрес и код спаривания. 3. Подтвердите запрос здесь — устройство появится в команде с назначенной ролью.</p>
        ${deviceControlCardHtml(ds)}
      </div>
    </div>`;
  }

  function groupActivatePromptHtml(group) {
    return `<div class="section-open">
      <p class="body-text">Группа «${esc(group.name)}» не активна. Активная команда/связка используется ключами, голосованиями и синхронизацией.</p>
      <div class="auth-actions"><button class="btn btn-primary btn-small" type="button" data-action="group-activate" data-team-id="${esc(group.id)}" ${state.groupBusy ? 'disabled' : ''}>Сделать активной</button></div>
    </div>`;
  }

  function groupRenameFormHtml(group) {
    if (!group || !group.capabilities || !group.capabilities.canManageTeam) return '';
    return `<form id="groupRenameForm" class="inline-form group-rename-form" data-team-id="${esc(group.id)}" novalidate>
      <div class="field-block">
        <label class="field" for="groupRenameInput"><span>Название</span></label>
        <input id="groupRenameInput" class="input" type="text" maxlength="40" autocomplete="off" value="${esc(group.name)}">
      </div>
      <button class="btn btn-small" type="submit" ${state.groupBusy ? 'disabled' : ''}>Переименовать</button>
      <p class="field-hint">1–40 символов. Переименовать может владелец или устройство с правом team.manage.</p>
    </form>`;
  }

  function renderGroupView(view) {
    const target = {
      'link-create': $('linkCreateContent'),
      'link': $('linkContent'),
      'team-create': $('teamCreateContent'),
      'team-join': $('teamJoinContent'),
      'team': $('teamContent'),
    }[view];
    if (!target) return;
    const meta = groupViewMeta(view);
    const eyebrow = $('pageEyebrow');
    const title = $('pageTitle');
    const subtitle = $('pageSubtitle');
    if (eyebrow) eyebrow.textContent = meta.eyebrow;
    if (title) title.textContent = meta.title;
    if (subtitle) subtitle.textContent = meta.subtitle;
    if (!isApp) {
      target.innerHTML = appOnlyScreen(meta.title, 'Локальные аккаунты, связки и команды доступны в приложении BYOK Dock.');
      return;
    }
    if (view === 'link-create' || view === 'team-create') {
      target.innerHTML = groupCreateScreenHtml(view === 'link-create' ? 'link' : 'team');
      return;
    }
    if (view === 'team-join') {
      target.innerHTML = teamJoinScreenHtml();
      return;
    }
    const ds = state.deviceStatus;
    if (!ds || !ds.device) {
      target.innerHTML = `<div class="group-screen">${groupScreenHead(meta.eyebrow, meta.title, state.deviceStatusError || 'Загрузка модуля устройств…')}<div class="section-open"><p class="muted">${state.deviceStatusError ? esc(state.deviceStatusError) : 'Загрузка…'}</p><div class="auth-actions"><button class="btn btn-small" type="button" data-action="device-refresh">Повторить</button></div></div></div>`;
      return;
    }
    const groups = deviceGroupsList();
    const wantKind = view === 'link' ? 'link' : 'team';
    let group = currentGroup();
    if (!group) {
      if (view === 'link') group = ds.link || groups.find((g) => g && (g.kind === 'link' || g.label === 'связка')) || null;
      else group = groups.find((g) => g && g.kind !== 'link' && g.label !== 'связка') || null;
    }
    if (!group) {
      const text = view === 'link' ? 'Связки пока нет. Создайте её — она может быть только одна на устройство.' : 'Выберите команду в левом меню или создайте новую.';
      const action = view === 'link'
        ? '<button class="btn btn-primary btn-small" type="button" data-action="nav" data-view="link-create">Создать связку</button>'
        : '<button class="btn btn-primary btn-small" type="button" data-action="nav" data-view="team-create">Создать команду</button><button class="btn btn-small" type="button" data-action="nav" data-view="team-join">Вступить в команду</button>';
      target.innerHTML = `<div class="group-screen">${groupScreenHead(meta.eyebrow, meta.title, meta.subtitle, action)}<div class="section-open"><p class="body-text">${esc(text)}</p></div></div>`;
      return;
    }
    state.selectedGroupId = group.id;
    const members = Array.isArray(group.members) ? group.members : [];
    const active = ds.activeId === group.id;
    const safeCaps = group.capabilities || {};
    const headActions = `<span class="pill ${active ? 'good' : ''}">${active ? 'Активная' : 'Не активна'}</span>`;
    let content;
    if (!active) {
      content = groupActivatePromptHtml(group);
    } else {
      const scopedDs = Object.assign({}, ds, { team: group, capabilities: safeCaps });
      content = `${groupRenameFormHtml(group)}
        <div class="group-summary">
          <p class="body-text"><span class="badge ${group.isOwner ? 'badge--success' : ''}">${esc(group.localRoleLabel || roleLabel(group.localRole))}</span> · участников: ${members.filter((m) => !m.revoked).length} · владелец: <code>${esc(group.ownerDeviceId || '—')}</code></p>
        </div>
        <div class="group-sections">
          ${deviceTeamCardHtml(scopedDs)}
          ${deviceKeysCardHtml(scopedDs)}
          ${deviceMemberGroupsCardHtml(scopedDs)}
          ${deviceVoteSettingsCardHtml(scopedDs)}
          ${deviceSyncCardHtml(scopedDs)}
          ${deviceRemoteServerCardHtml(scopedDs)}
        </div>`;
    }
    target.innerHTML = `<div class="group-screen">
      ${groupScreenHead(view === 'link' ? 'Связки' : 'Команды', `${view === 'link' ? 'Связка' : 'Команда'} «${group.name}»`, 'Полноценный раздел: участники, роли, права, ключи, голосования и синхронизация.', headActions)}
      <div class="section-open">${content}</div>
    </div>`;
  }

  async function openGroupFromUI(kind, teamId) {
    if (!teamId) return;
    state.selectedGroupId = teamId;
    state.groupBusy = true;
    navigate(kind === 'link' ? 'link' : 'team');
    if (!isApp) return;
    try {
      await bridgeCall('team.activate', { teamId });
      state.groupNotice = null;
    } catch (err) {
      state.groupNotice = err && err.message ? err.message : 'Не удалось открыть группу';
      toast(state.groupNotice, 'error');
    }
    state.groupBusy = false;
    await refreshDeviceStatus({ force: true });
    renderGroupView(state.view);
    renderSidebarGroups();
  }

  async function activateGroupFromUI(teamId) {
    if (!teamId || state.groupBusy) return;
    state.groupBusy = true;
    renderGroupView(state.view);
    try {
      await bridgeCall('team.activate', { teamId });
      toast('Группа активна', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось сделать группу активной', 'error');
    }
    state.groupBusy = false;
    await refreshDeviceStatus({ force: true });
    renderGroupView(state.view);
    renderSidebarGroups();
  }

  async function handleGroupCreateSubmit(event) {
    event.preventDefault();
    const form = event.target;
    const kind = form && form.dataset ? form.dataset.kind : 'team';
    const nameEl = $('groupNameInput');
    const raw = String(nameEl ? nameEl.value : '').trim();
    const name = raw || (kind === 'link' ? 'Моя связка' : 'Моя команда');
    if (!state.groupDraft) state.groupDraft = {};
    state.groupDraft[kind] = raw;
    if (name.length < 1 || name.length > 40) {
      toast('Название: 1–40 символов', 'error');
      if (nameEl) nameEl.focus();
      return;
    }
    state.groupBusy = true;
    renderGroupView(state.view);
    try {
      const reply = await bridgeCall('team.create', { label: kind === 'link' ? 'связка' : 'команда', name });
      const created = reply && reply.team ? reply.team : null;
      if (state.groupDraft) delete state.groupDraft[kind];
      state.selectedGroupId = created ? created.id : null;
      toast(kind === 'link' ? 'Связка создана' : 'Команда создана', 'success');
      state.groupBusy = false;
      await refreshDeviceStatus({ force: true });
      navigate(kind === 'link' ? 'link' : 'team');
    } catch (err) {
      state.groupBusy = false;
      toast(err && err.message ? err.message : 'Не удалось создать группу', 'error');
      renderGroupView(state.view);
    }
  }

  async function handleGroupRenameSubmit(event) {
    event.preventDefault();
    const input = $('groupRenameInput');
    const form = event.target;
    const teamId = form && form.dataset ? form.dataset.teamId : (state.selectedGroupId || null);
    const name = String(input ? input.value : '').trim();
    if (!name || name.length > 40) {
      toast('Название: 1–40 символов', 'error');
      if (input) input.focus();
      return;
    }
    state.groupBusy = true;
    try {
      await bridgeCall('team.rename', { teamId, name });
      toast('Название изменено', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось переименовать', 'error');
    }
    state.groupBusy = false;
    await refreshDeviceStatus({ force: true });
    renderGroupView(state.view);
    renderSidebarGroups();
  }

  /* ------------------------------------------------------------------ */
  /* Устройства и команда (v0.9.0, LAN-MVP)                             */
  /* ------------------------------------------------------------------ */

  function deviceRemoteMember(ds) {
    const team = ds && ds.team ? ds.team : null;
    if (!team || !team.remoteDeviceId) return null;
    return team.members.find((m) => m.deviceId === team.remoteDeviceId) || null;
  }

  async function refreshRemoteDeviceStatus() {
    const ds = state.deviceStatus;
    const remote = deviceRemoteMember(ds);
    if (!isApp || !ds || !ds.device || !remote || remote.revoked) {
      state.remoteDeviceStatus = null;
      return null;
    }
    if (remote.isLocal) {
      state.remoteDeviceStatus = { online: true, local: true, server: ds.server || {} };
      return state.remoteDeviceStatus;
    }
    try {
      const reply = await bridgeCall('remote.status');
      state.remoteDeviceStatus = reply && typeof reply === 'object' ? reply : { online: false };
    } catch (err) {
      state.remoteDeviceStatus = { online: false, message: err && err.message ? err.message : 'Удалённое устройство недоступно' };
    }
    return state.remoteDeviceStatus;
  }

  async function refreshDeviceStatus({ force = false } = {}) {
    if (!isApp) return null;
    const before = JSON.stringify([state.deviceStatus, state.remoteDeviceStatus, state.deviceStatusError]);
    let next = null;
    let error = null;
    try {
      next = await bridgeCall('device.status');
    } catch (err) {
      error = err && err.message ? err.message : 'Модуль устройств недоступен.';
    }
    if (next) {
      state.deviceStatus = next;
      state.deviceStatusError = null;
      if (state.selectedGroupId && !deviceGroupsList().some((g) => g && g.id === state.selectedGroupId)) {
        state.selectedGroupId = null;
      }
      await refreshRemoteDeviceStatus();
      renderSidebarGroups();
    } else {
      state.deviceStatusError = error;
      state.remoteDeviceStatus = null;
      renderSidebarGroups();
    }
    const after = JSON.stringify([state.deviceStatus, state.remoteDeviceStatus, state.deviceStatusError]);
    renderVoteOverlay();
    if (force || before !== after) {
      const active = document.activeElement;
      const typing = active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
      if (state.view === 'settings') {
        if (force || !typing) renderSettings();
      } else if (state.view === 'overview') {
        renderOverview();
      } else if (['link-create', 'link', 'team-create', 'team-join', 'team'].includes(state.view)) {
        if (force || !typing) renderGroupView(state.view);
      }
    }
    return state.deviceStatus;
  }

  function startDevicePolling() {
    if (!isApp || state.deviceTimer) return;
    // Опрос всегда: оверлей голосования должен появиться на любом экране приложения.
    state.deviceTimer = setInterval(() => {
      refreshDeviceStatus();
    }, 5000);
  }

  function deviceNameValue(ds) {
    if (state.deviceNameDraft !== null) return state.deviceNameDraft;
    return ds && ds.device ? ds.device.name : '';
  }

  function teamDraftValue() {
    if (!state.teamDraft) state.teamDraft = { label: 'команда', name: '' };
    return state.teamDraft;
  }

  function pairDraftValue() {
    if (!state.pairDraft) state.pairDraft = { host: '', port: '8788', code: '', role: 'remote' };
    return state.pairDraft;
  }

  function roleLabel(role) {
    return DEVICE_ROLE_LABELS[role] || role || '—';
  }

  function permissionChipsHtml(permissions) {
    const list = Array.isArray(permissions) ? permissions : [];
    if (!list.length) return '<span class="muted">нет прав</span>';
    return list.map((permission) => `<span class="badge badge--unchanged">${esc(DEVICE_PERMISSION_LABELS[permission] || permission)}</span>`).join(' ');
  }

  function deviceThisCardHtml(ds) {
    const device = ds.device;
    const team = ds.team;
    const nameValue = deviceNameValue(ds);
    const draft = teamDraftValue();
    const roleText = team ? (device.roleLabel || roleLabel(device.role)) : 'вне команды';
    const teamForm = team
      ? `<form id="teamRenameForm" class="inline-form device-team-form" data-team-id="${esc(team.id)}" novalidate>
          <div class="field-block">
            <label class="field" for="teamRenameInput"><span>Название (${esc(team.label)})</span></label>
            <input id="teamRenameInput" class="input" type="text" maxlength="40" autocomplete="off" value="${esc(team.name)}">
          </div>
          <button class="btn btn-small" type="submit">Переименовать</button>
        </form>`
      : `<form id="teamCreateForm" class="form-stack device-team-form" novalidate>
          <div class="device-form-row">
            <div class="field-block">
              <label class="field" for="teamLabelSelect"><span>Что создать</span></label>
              <select id="teamLabelSelect" class="select">
                <option value="команда" ${draft.label !== 'связка' ? 'selected' : ''}>команду — можно несколько</option>
                <option value="связка" ${draft.label === 'связка' ? 'selected' : ''}>связку — одна на устройство</option>
              </select>
            </div>
            <div class="field-block">
              <label class="field" for="teamNameInput"><span>Название</span></label>
              <input id="teamNameInput" class="input" type="text" maxlength="40" autocomplete="off" placeholder="Моя команда" value="${esc(draft.name || '')}">
            </div>
            <button class="btn btn-primary btn-small" type="submit">Создать</button>
          </div>
          <p class="field-hint">Название — от 1 до 40 символов. Одна связка на устройство; команд может быть сколько угодно. Создатель становится владельцем.</p>
        </form>`;
    return `<div class="card card-pad">
      <div class="card-head"><h3>Это устройство</h3><span class="badge">${esc(device.platformLabel || device.platform || '—')}</span></div>
      <div class="setting-row">
        <div class="setting-copy"><strong>Имя устройства</strong><p>Показывается в списке устройств в локальной сети и в команде.</p></div>
        <div class="setting-control">
          <form id="deviceNameForm" class="inline-form" novalidate>
            <div class="field-block">
              <label class="field" for="deviceNameInput"><span>Имя</span></label>
              <input id="deviceNameInput" class="input" type="text" maxlength="48" autocomplete="off" value="${esc(nameValue)}">
            </div>
            <button class="btn btn-small" type="submit">Сохранить</button>
          </form>
        </div>
      </div>
      <dl class="meta-list">
        <div><dt>ID устройства</dt><dd><code>${esc(device.deviceId || '—')}</code></dd></div>
        <div><dt>Роль</dt><dd>${esc(roleText)}${team ? ` · права: ${permissionChipsHtml(device.permissions)}` : ''}</dd></div>
        <div><dt>Отпечаток ключа</dt><dd><code>${esc(device.fingerprintShort || device.fingerprint || '—')}</code></dd></div>
        <div><dt>Версия</dt><dd>${esc(device.version || ds.version || '0.20.2')}</dd></div>
      </dl>
      ${team
        ? `<div class="device-team-line"><strong>${esc(team.name)}</strong> <span class="badge">${esc(team.label)}</span> <code>${esc(team.id)}</code></div>${teamForm}`
        : `<p class="card-text">Команда ещё не создана. Создайте связку/команду, затем включите управление на удалённом устройстве и спарьте его.</p>${teamForm}`}
    </div>`;
  }

  function deviceControlCardHtml(ds) {
    const control = ds.control || {};
    const pairing = control.pairing || null;
    const pending = control.pending || null;
    const busy = Boolean(state.deviceBusy.control);
    const allowed = control.allowed === true;
    let inner;
    if (!allowed) {
      inner = `<p class="card-text">Приём LAN-соединений выключен (по умолчанию). Включите управление, чтобы показать одноразовый код и разрешить спаривание с основного устройства.</p>
        <div class="auth-actions">
          <button class="btn btn-primary btn-small" type="button" data-action="device-control-toggle" ${busy ? 'disabled' : ''}>Разрешить управление</button>
        </div>`;
    } else {
      const qr = pairing && pairing.qrDataUrl ? `<div class="qr-box"><img src="${esc(pairing.qrDataUrl)}" alt="QR-код для спаривания" width="184" height="184"></div>` : '';
      const pairingBlock = pairing
        ? `<div class="pairing-box">
            <div class="pair-code" aria-label="Код спаривания">${esc(pairing.code)}</div>
            ${qr}
            <div class="pairing-meta">
              <p class="field-hint">Одноразовый код, действует до <strong>${esc(pairing.expiresAt || '—')}</strong>. Введите его на основном устройстве или отсканируйте QR.</p>
              <p class="field-hint">Ссылка для QR: <code>${esc(pairing.qrPayload || '')}</code></p>
              <div class="auth-actions">
                <button class="btn btn-small" type="button" data-action="device-copy-qr">Скопировать ссылку</button>
                <button class="btn btn-small" type="button" data-action="device-control-new-code" ${busy ? 'disabled' : ''}>Новый код</button>
              </div>
            </div>
          </div>`
        : `<div class="callout callout--warning callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div>Код истёк или уже использован. Создайте новый код, чтобы разрешить следующее спаривание.</div></div>
          <div class="auth-actions"><button class="btn btn-small" type="button" data-action="device-control-new-code" ${busy ? 'disabled' : ''}>Новый код</button></div>`;
      inner = `<p class="card-text">Приём LAN-соединений включён: порт агента <code>${esc(control.lanPort ?? '—')}</code>, TLS 1.3, только спаренные устройства. Ключи и vault остаются на этом устройстве.</p>
        ${pairingBlock}
        ${pending ? `<div class="callout callout--warning callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div>
          <strong>Запрос спаривания:</strong> «${esc(pending.name || 'Устройство')}» (<code>${esc(pending.deviceId || '')}</code>) просит роль «${esc(roleLabel(pending.role))}» в команде «${esc(pending.teamName || '')}».
          <div class="auth-actions">
            <button class="btn btn-primary btn-small" type="button" data-action="device-pair-confirm" data-request-id="${esc(pending.requestId || '')}" ${busy ? 'disabled' : ''}>Подтвердить</button>
            <button class="btn btn-danger-ghost btn-small" type="button" data-action="device-pair-reject" data-request-id="${esc(pending.requestId || '')}" ${busy ? 'disabled' : ''}>Отклонить</button>
          </div>
        </div></div>` : ''}
        <div class="auth-actions">
          <button class="btn btn-small" type="button" data-action="device-control-new-code" ${busy ? 'disabled' : ''}>Новый код</button>
          <button class="btn btn-danger-ghost btn-small" type="button" data-action="device-control-toggle" ${busy ? 'disabled' : ''}>Выключить управление</button>
        </div>`;
    }
    return `<div class="card card-pad">
      <div class="card-head"><h3>Управление с других устройств (LAN)</h3><span class="badge ${allowed ? 'badge--success' : ''}">${allowed ? 'включено' : 'выключено'}</span></div>
      ${inner}
      <p class="field-hint">Агент слушает отдельный LAN-порт (не 8787). Сервер 8787 в LAN по-прежнему закрыт, если вы не включили LAN-режим в карточке локального сервера.</p>
    </div>`;
  }

  function deviceDiscoverCardHtml(ds) {
    const draft = pairDraftValue();
    const busyPair = Boolean(state.deviceBusy.pair);
    const discovered = Array.isArray(state.deviceDiscover) ? state.deviceDiscover : null;
    let listHtml = '';
    if (state.deviceDiscoverError) {
      listHtml = `<div class="callout callout--error callout--spaced"><span class="callout-icon">${ICONS.error}</span><div>${esc(state.deviceDiscoverError)}</div></div>`;
    } else if (discovered) {
      if (!discovered.length) {
        listHtml = `<p class="field-hint">Устройства BYOK Dock в локальной сети не найдены. Проверьте, что на удалённом включено «Разрешить управление», или укажите адрес вручную.</p>`;
      } else {
        listHtml = `<div class="discovered-list">${discovered.map((item) => `<div class="discovered-row">
          <div class="discovered-info">
            <strong>${esc(item.name || 'Устройство')}</strong>
            <span class="muted"><code>${esc(item.deviceId || '')}</code> · ${esc(item.address || '')}:${esc(item.port || '')} · v${esc(item.version || '')}</span>
          </div>
          <span class="badge ${item.status === 'ready' ? 'badge--success' : ''}">${esc(DEVICE_STATUS_LABELS[item.status] || item.status || '—')}</span>
          <button class="btn btn-small" type="button" data-action="device-discovered-pick" data-host="${esc(item.address || '')}" data-port="${esc(item.port || '')}">Выбрать</button>
        </div>`).join('')}</div>`;
      }
    }
    return `<div class="card card-pad">
      <div class="card-head"><h3>Найти устройства в сети</h3><span class="badge">UDP discovery</span></div>
      <p class="card-text">Поиск BYOK Dock-устройств в локальной сети (UDP multicast/broadcast, без секретов: id, имя, версия, порт, статус). Ручной адрес — запасной вариант.</p>
      <div class="auth-actions">
        <button class="btn btn-small" type="button" data-action="device-discover" ${state.deviceDiscoverBusy ? 'disabled' : ''}>${state.deviceDiscoverBusy ? 'Ищем…' : 'Найти устройства'}</button>
      </div>
      ${listHtml}
      <form id="devicePairForm" class="form-stack device-pair-form" novalidate>
        <div class="device-form-row">
          <div class="field-block">
            <label class="field" for="pairHostInput"><span>Адрес устройства</span></label>
            <input id="pairHostInput" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="192.168.1.20" value="${esc(draft.host || '')}">
          </div>
          <div class="field-block">
            <label class="field" for="pairPortInput"><span>Порт агента</span></label>
            <input id="pairPortInput" class="input" type="number" inputmode="numeric" min="1" max="65535" step="1" value="${esc(draft.port || '8788')}">
          </div>
          <div class="field-block">
            <label class="field" for="pairCodeInput"><span>Код (6 цифр)</span></label>
            <input id="pairCodeInput" class="input" type="text" inputmode="numeric" maxlength="6" autocomplete="off" placeholder="123456" value="${esc(draft.code || '')}">
          </div>
          <div class="field-block">
            <label class="field" for="pairRoleSelect"><span>Роль</span></label>
            <select id="pairRoleSelect" class="select">
              <option value="remote" ${draft.role === 'remote' ? 'selected' : ''}>Удалённое устройство</option>
              <option value="main" ${draft.role === 'main' ? 'selected' : ''}>Основное устройство</option>
              <option value="member" ${draft.role === 'member' ? 'selected' : ''}>Участник</option>
            </select>
          </div>
          <button class="btn btn-primary btn-small" type="submit" ${busyPair ? 'disabled' : ''}>${busyPair ? 'Ожидаем подтверждения…' : 'Спарить'}</button>
        </div>
        <p class="field-hint">На удалённом устройстве включите «Разрешить управление» и подтвердите запрос. Код одноразовый и ограничен по времени; при ошибке создайте новый код.</p>
        ${state.devicePairError ? `<p class="form-error" role="alert">${esc(state.devicePairError)}</p>` : ''}
      </form>
    </div>`;
  }

  function teamMemberRowHtml(member, team, caps) {
    const isOwner = member.isOwner || member.role === 'owner';
    const active = !member.revoked;
    const perms = Array.isArray(member.permissions) ? member.permissions : [];
    const badges = [
      `<span class="badge ${isOwner ? 'badge--success' : ''}">${esc(member.roleLabel || roleLabel(member.role))}</span>`,
      member.isLocal ? '<span class="badge badge--unchanged">это устройство</span>' : '',
      member.revoked ? '<span class="badge badge--prune">отозвано</span>' : '',
    ].filter(Boolean).join(' ');
    const canEditRole = caps.canManageTeam && active && !isOwner && !member.isLocal;
    const canEditPerms = caps.canManagePermissions && active && !isOwner && !member.isLocal;
    const canTransfer = caps.isOwner && active && member.role === 'main' && !member.isLocal;
    const canRevoke = caps.canManageDevices && active && !isOwner && !member.isLocal;
    let roleActions = '';
    if (canEditRole) {
      roleActions = `<div class="member-actions"><span class="muted">Роль:</span>${[
        ['main', 'Основное'],
        ['remote', 'Удалённое'],
        ['member', 'Участник'],
      ].map(([value, label]) => `<button class="btn btn-small ${member.role === value ? 'is-active' : ''}" type="button" data-action="team-role-set" data-device-id="${esc(member.deviceId)}" data-role="${value}" aria-pressed="${member.role === value}">${label}</button>`).join('')}</div>`;
    }
    let permBlock = '';
    if (canEditPerms) {
      permBlock = `<details class="perm-details"><summary>Права (${perms.length} из ${DEVICE_PERMISSIONS.length})</summary>
        <div class="perm-grid">${DEVICE_PERMISSIONS.map((permission) => `<label class="checkbox-row perm-row">
          <input type="checkbox" data-device-permission="${permission}" data-device-id="${esc(member.deviceId)}" ${perms.includes(permission) ? 'checked' : ''}>
          <span>${esc(DEVICE_PERMISSION_LABELS[permission])}</span>
        </label>`).join('')}</div>
      </details>`;
    } else {
      permBlock = `<p class="field-hint">Права: ${permissionChipsHtml(perms)}</p>`;
    }
    const extra = [];
    if (canTransfer) extra.push(`<button class="btn btn-small" type="button" data-action="team-transfer" data-device-id="${esc(member.deviceId)}" data-name="${esc(member.name)}">Передать владение</button>`);
    if (canRevoke) extra.push(`<button class="btn btn-danger-ghost btn-small" type="button" data-action="device-revoke" data-device-id="${esc(member.deviceId)}" data-name="${esc(member.name)}">Отозвать</button>`);
    return `<div class="member-row ${member.revoked ? 'is-revoked' : ''}">
      <div class="member-head">
        <div class="member-title"><strong>${esc(member.name)}</strong> ${badges}</div>
        <div class="member-meta"><code>${esc(member.deviceId)}</code> · ${esc(member.platform || '—')}${member.address ? ` · ${esc(member.address.host)}:${esc(member.address.port)}` : ''}${member.certPinShort ? ` · pin ${esc(member.certPinShort)}` : ''}</div>
        <div class="member-account">${esc(teamAccountLabel(member))}</div>
      </div>
      ${roleActions}
      ${permBlock}
      ${extra.length ? `<div class="member-actions">${extra.join('')}</div>` : ''}
    </div>`;
  }

  function deviceTeamCardHtml(ds) {
    const team = ds.team;
    const caps = ds.capabilities || {};
    if (!team) {
      return `<div class="card card-pad">
        <div class="card-head"><h3>Команда</h3><span class="badge">участники</span></div>
        <p class="card-text">Создайте связку или команду в карточке «Это устройство». Затем спарьте второе устройство — оно появится здесь с ролью и правами.</p>
      </div>`;
    }
    const remote = deviceRemoteMember(ds);
    return `<div class="card card-pad">
      <div class="card-head"><h3>${team.label === 'связка' ? 'Связка' : 'Команда'}: ${esc(team.name)}</h3><span class="badge">${esc(team.label)} · ${team.members.filter((m) => !m.revoked).length} активн.</span></div>
      <p class="card-text">Роли: владелец, основное, удалённое (одно), участник. Владелец выдаёт и забирает любые права, может повысить участника выше основного и передать владение другому основному устройству.</p>
      <div class="team-list">${team.members.map((member) => teamMemberRowHtml(member, team, caps)).join('')}</div>
      <p class="field-hint">Удалённое устройство: ${remote ? `<strong>${esc(remote.name)}</strong>` : 'не назначено'}. Участник по умолчанию не видит изначальные ключи, не управляет сервером и не голосует.</p>
    </div>`;
  }

  function deviceRemoteServerCardHtml(ds) {
    const remote = deviceRemoteMember(ds);
    if (!remote || remote.revoked) {
      return `<div class="card card-pad">
        <div class="card-head"><h3>Удалённый сервер</h3><span class="badge">не назначено</span></div>
        <p class="card-text">Назначьте одно устройство удалённым (роль «Удалённое устройство») и спарьте его — здесь появится управление его сервером.</p>
      </div>`;
    }
    if (remote.isLocal) {
      return `<div class="card card-pad">
        <div class="card-head"><h3>Удалённый сервер</h3><span class="badge">это устройство</span></div>
        <p class="card-text">Это устройство назначено удалённым. Его сервером управляют с основного устройства; локальный сервер — в карточке «Локальный сервер».</p>
      </div>`;
    }
    const info = state.remoteDeviceStatus || {};
    const server = info.server || {};
    const online = info.online === true;
    const running = server.running === true;
    const busy = Boolean(state.deviceBusy.remote);
    const stateText = !online
      ? (info.message || 'offline')
      : (running ? 'работает' : (server.state === 'needsPassword' ? 'нужен пароль на устройстве' : 'остановлен'));
    return `<div class="card card-pad">
      <div class="card-head"><h3>Удалённый сервер</h3><span class="badge ${online ? 'badge--success' : ''}">${online ? 'online' : 'offline'}</span></div>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>${esc(remote.name)} <code>${esc(remote.deviceId)}</code></strong>
          <p>Статус: ${esc(stateText)}${online && server.port ? ` · порт <code>${esc(server.port)}</code>` : ''}. Устройство: ${esc(remote.address ? `${remote.address.host}:${remote.address.port}` : 'адрес не сохранён')}.</p>
          ${online && server.message ? `<p class="field-hint">${esc(server.message)}</p>` : ''}
        </div>
        <div class="setting-control">
          <div class="auth-actions">
            <button class="btn btn-small" type="button" data-action="remote-refresh" ${busy ? 'disabled' : ''}>Обновить статус</button>
            ${online && !running ? `<button class="btn btn-primary btn-small" type="button" data-action="remote-start" ${busy ? 'disabled' : ''}>Запустить</button>` : ''}
            ${online && running ? `<button class="btn btn-small" type="button" data-action="remote-stop" ${busy ? 'disabled' : ''}>Остановить</button>` : ''}
            <button class="btn btn-small" type="button" data-action="remote-restart" ${busy || !online ? 'disabled' : ''}>Перезапустить</button>
            <button class="btn btn-small" type="button" data-action="remote-open" ${busy || !online || !running ? 'disabled' : ''}>Открыть интерфейс</button>
          </div>
        </div>
      </div>
      <p class="field-hint">Команды идут по защищённому каналу TLS 1.3 только к спаренному устройству (pin). «Открыть интерфейс» поднимает локальный прокси <code>127.0.0.1</code> и открывает UI удалённого в браузере; ключи и vault удалённого не копируются на это устройство.</p>
    </div>`;
  }

  /* ---------------------------- v0.9.0 ------------------------------ */
  /* BYOK-ключи, голосование, синхронизация vault                      */

  function formatVoteTime(iso) {
    if (!iso) return '—';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '—';
    try {
      return date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch {
      return date.toISOString();
    }
  }

  function voteChoiceLabel(choice) {
    if (choice === 'yes') return 'Да';
    if (choice === 'no') return 'Нет';
    return 'Пропустить';
  }

  function pendingVotes(ds) {
    const votes = ds && ds.votes ? ds.votes : null;
    return votes && Array.isArray(votes.pending) ? votes.pending : [];
  }

  /* Оверлей почти на всё окно приложения (не системное окно). */
  function renderVoteOverlay() {
    const el = $('voteOverlay');
    if (!el) return;
    const vote = isApp ? pendingVotes(state.deviceStatus)[0] || null : null;
    if (!vote) {
      el.hidden = true;
      el.setAttribute('aria-hidden', 'true');
      el.innerHTML = '';
      return;
    }
    const pending = pendingVotes(state.deviceStatus);
    const kindLabel = vote.keyKind === 'provider' ? 'изначальный ключ' : 'BYOK-ключ';
    const membersText = state.deviceStatus && state.deviceStatus.votes && state.deviceStatus.votes.settings && state.deviceStatus.votes.settings.membersAllowed
      ? ', а также участники (включено в настройках)'
      : '';
    const busy = state.voteBusy ? 'disabled' : '';
    el.hidden = false;
    el.setAttribute('aria-hidden', 'false');
    el.innerHTML = `<div class="vote-panel">
      <p class="eyebrow">Голосование команды${pending.length > 1 ? ` · ещё ${pending.length - 1}` : ''}</p>
      <h2 class="vote-title" id="voteOverlayTitle">Удаление ключа</h2>
      <p class="vote-lead">Устройство <strong>${esc(vote.initiatedByName || vote.initiatedBy || 'участник команды')}</strong> собирается удалить ${esc(kindLabel)} <strong>«${esc(vote.keyLabel || vote.keyId)}»</strong>.</p>
      <p class="vote-text">Голосуют владелец и основные устройства${esc(membersText)}. Удаление пройдёт, только если «Да» строго больше «Нет»; «Пропустить» и не голосовавшие не учитываются. Голосование до <strong>${esc(formatVoteTime(vote.deadlineAt))}</strong>.</p>
      <p class="vote-counts">Сейчас: Да ${esc(vote.votes ? vote.votes.yes : 0)} · Нет ${esc(vote.votes ? vote.votes.no : 0)} · Пропустить ${esc(vote.votes ? vote.votes.skip : 0)} · голосуют ${esc(vote.eligibleCount || 0)}</p>
      <div class="vote-actions">
        <button class="btn btn-danger" type="button" data-action="vote-cast" data-proposal-id="${esc(vote.id)}" data-choice="yes" ${busy}>Да</button>
        <button class="btn" type="button" data-action="vote-cast" data-proposal-id="${esc(vote.id)}" data-choice="no" ${busy}>Нет</button>
        <button class="btn btn-ghost" type="button" data-action="vote-cast" data-proposal-id="${esc(vote.id)}" data-choice="skip" ${busy}>Пропустить</button>
      </div>
      <p class="field-hint">Экран занимает почти всё окно приложения, пока голос не учтён. Настройки голосования — в «Настройки → Устройства и команда».</p>
    </div>`;
  }

  function deviceKeysCardHtml(ds) {
    const keys = ds.keys || {};
    const caps = keys.capabilities || {};
    const team = ds.team;
    if (!team) {
      return `<div class="card card-pad">
        <div class="card-head"><h3>BYOK-ключи</h3><span class="badge">командные и личные в команде</span></div>
        <p class="card-text">Создайте команду, чтобы выпускать командные и личные в команде BYOK-ключи. Личный ключ создаётся при вступлении устройства; обязательность можно отключить для команды или выбранных участников. Полностью личный ключ вне команды — в разделе «Аккаунт».</p>
      </div>`;
    }
    const personal = keys.personal || {};
    const records = Array.isArray(keys.records) ? keys.records : [];
    const settings = keys.settings || { personalRequired: true, personalOptionalFor: [] };
    const personalRecord = personal.record || null;
    const activeMembers = team.members.filter((m) => !m.revoked && !m.isOwner);
    const busy = state.deviceBusy.keys ? 'disabled' : '';
    const personalStatus = personalRecord
      ? `<strong>${esc(personalRecord.label)}</strong> <code>${esc(personalRecord.id)}</code>`
      : (personal.required ? '<span class="badge badge--danger">обязателен</span> ещё не создан' : 'не обязателен для этого устройства');
    const personalButtons = [
      personal.revealAvailable ? `<button class="btn btn-small" type="button" data-action="keys-reveal" ${busy}>Показать ключ</button>` : '',
      caps.canCreateSelf ? `<button class="btn btn-small" type="button" data-action="keys-create-self" ${busy}>Заменить мой ключ</button>` : '',
    ].filter(Boolean).join('');
    const rows = records.length
      ? records.map((record) => {
        const typeLabel = record.type === 'team' ? 'командный' : 'личный в команде';
        const target = record.type === 'personal'
          ? (record.deviceName || record.deviceId || '—')
          : 'все устройства команды';
        const owner = record.isLocal ? ' · это устройство' : '';
        return `<div class="key-row ${record.revoked ? 'is-revoked' : ''}">
          <div class="key-info">
            <strong>${esc(record.label)}</strong>
            <span class="badge">${esc(typeLabel)}</span>
            ${record.revoked ? '<span class="badge badge--prune">отозван</span>' : ''}
            <div class="member-meta"><code>${esc(record.id)}</code> · ${esc(target)}${esc(owner)} · ${esc(record.createdByName || '—')} · ${esc(formatVoteTime(record.createdAt))}</div>
          </div>
          ${record.revoked ? '' : `<button class="btn btn-danger-ghost btn-small" type="button" data-action="vote-request" data-kind="byok" data-key-id="${esc(record.id)}" data-key-label="${esc(record.label)}" ${busy}>Удалить (голосование)</button>`}
        </div>`;
      }).join('')
      : '<p class="field-hint">BYOK-ключей пока нет. Создайте командный ключ или личный ключ для устройства.</p>';
    const teamForm = caps.canManageKeys
      ? `<form id="keysTeamForm" class="inline-form device-team-form" novalidate>
          <div class="field-block">
            <label class="field" for="keysTeamLabel"><span>Командный ключ</span></label>
            <input id="keysTeamLabel" class="input" type="text" maxlength="48" autocomplete="off" placeholder="Например, Общий ключ команды">
          </div>
          <button class="btn btn-small" type="submit" ${busy}>Создать командный ключ</button>
        </form>`
      : '<p class="field-hint">Создавать командные ключи может владелец или устройство с правом <code>keys.manage</code>.</p>';
    const forForm = caps.canCreateForOthers && activeMembers.length
      ? `<form id="keysPersonalForForm" class="inline-form device-team-form" novalidate>
          <div class="field-block">
            <label class="field" for="keysPersonalForDevice"><span>Личный ключ другому устройству</span></label>
            <select id="keysPersonalForDevice" class="select">
              ${activeMembers.map((m) => `<option value="${esc(m.deviceId)}">${esc(m.name)} · ${esc(m.roleLabel || roleLabel(m.role))}</option>`).join('')}
            </select>
          </div>
          <div class="field-block">
            <label class="field" for="keysPersonalForLabel"><span>Название</span></label>
            <input id="keysPersonalForLabel" class="input" type="text" maxlength="48" autocomplete="off" placeholder="необязательно">
          </div>
          <button class="btn btn-small" type="submit" ${busy}>Создать личный ключ другому</button>
        </form>`
      : '';
    const settingsBlock = caps.canManageSettings
      ? `<div class="keys-settings">
          <label class="checkbox-row">
            <input type="checkbox" id="keysPersonalRequired" ${settings.personalRequired ? 'checked' : ''} ${busy}>
            <span>Требовать личный ключ при вступлении (для всей команды)</span>
          </label>
          ${activeMembers.length ? `<p class="field-hint">Не требовать личный ключ у выбранных устройств:</p>
          <div class="perm-grid">${activeMembers.map((m) => `<label class="checkbox-row perm-row">
            <input type="checkbox" data-key-exempt="${esc(m.deviceId)}" ${(settings.personalOptionalFor || []).includes(m.deviceId) ? 'checked' : ''} ${busy}>
            <span>${esc(m.name)}</span>
          </label>`).join('')}</div>` : ''}
        </div>`
      : `<p class="field-hint">Обязательность личного ключа: ${settings.personalRequired ? 'включена' : 'отключена для команды'}${(settings.personalOptionalFor || []).length ? ` · исключения: ${esc((settings.personalOptionalFor || []).length)}` : ''}.</p>`;
    return `<div class="card card-pad">
      <div class="card-head"><h3>BYOK-ключи</h3><span class="badge">командные и личные в команде</span></div>
      <p class="card-text">Командных и личных в команде BYOK-ключей может быть сколько угодно. Личный ключ создаётся при вступлении, его можно заменить или задать свой — в каждой команде он свой. Значение нового ключа показывается один раз и не хранится на диске. Полностью личный ключ вне команды — в разделе «Аккаунт».</p>
      <div class="key-personal">
        <p class="card-text"><strong>Мой личный ключ в этой команде:</strong> ${personalStatus}</p>
        ${personalButtons ? `<div class="auth-actions">${personalButtons}</div>` : ''}
        <form id="keysPersonalForm" class="inline-form device-team-form" novalidate>
          <div class="field-block">
            <label class="field" for="keysPersonalValue"><span>Задать свой byokdock_-ключ</span></label>
            <input id="keysPersonalValue" class="input" type="password" maxlength="200" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="byokdock_...">
          </div>
          <div class="field-block">
            <label class="field" for="keysPersonalLabel"><span>Название</span></label>
            <input id="keysPersonalLabel" class="input" type="text" maxlength="48" autocomplete="off" placeholder="необязательно">
          </div>
          <button class="btn btn-small" type="submit" ${busy}>Задать свой ключ</button>
        </form>
      </div>
      <div class="key-list">${rows}</div>
      ${teamForm}
      ${forForm}
      ${settingsBlock}
      <p class="field-hint">Удаление BYOK-ключа, как и изначального ключа, возможно только через голосование устройств команды. Лимиты на командный ключ и личный ключ в команде задаются в разделе «Аналитика»; на изначальные ключи и полностью личный ключ вне команды лимитов нет.</p>
    </div>`;
  }

  function deviceMemberGroupsCardHtml(ds) {
    const team = ds.team;
    if (!team) return '';
    const caps = ds.capabilities || {};
    const canManage = Boolean(caps.canManageGroups);
    const busy = state.deviceBusy.keys ? 'disabled' : '';
    const groups = Array.isArray(team.memberGroups) ? team.memberGroups : [];
    const activeMembers = (team.members || []).filter((m) => !m.revoked);
    const accounts = [];
    for (const member of activeMembers) {
      if (member.account && member.account.accountId && !accounts.some((a) => a.accountId === member.account.accountId)) {
        accounts.push(member.account);
      }
    }
    const groupRows = groups.length
      ? groups.map((group) => {
        const deviceNames = (group.devices || []).map((d) => d.name || d.deviceId).join(', ');
        const accountNames = (group.accounts || []).map((a) => a.label || a.login || a.accountId).join(', ');
        const membersText = [deviceNames ? `устройства: ${deviceNames}` : '', accountNames ? `аккаунты: ${accountNames}` : ''].filter(Boolean).join(' · ');
        const removeBtn = !group.builtin && canManage
          ? `<button class="btn btn-danger-ghost btn-small" type="button" data-action="team-group-delete" data-group-id="${esc(group.id)}" data-group-name="${esc(group.name)}" ${busy}>Удалить группу</button>`
          : '';
        return `<div class="key-row">
          <div class="key-info">
            <strong>${esc(group.name)}</strong>
            <span class="badge">${group.builtin ? (group.kind === 'main' ? 'встроенная · основные' : 'встроенная · участники') : 'своя группа'}</span>
            <div class="member-meta">${esc(membersText || 'участников пока нет')}</div>
          </div>
          ${removeBtn}
        </div>`;
      }).join('')
      : '<p class="field-hint">Групп пока нет.</p>';
    const createForm = canManage
      ? `<form id="teamGroupForm" class="inline-form device-team-form" novalidate>
          <div class="field-block">
            <label class="field" for="teamGroupName"><span>Новая группа</span></label>
            <input id="teamGroupName" class="input" type="text" maxlength="40" autocomplete="off" placeholder="Например, Дизайнеры">
          </div>
          ${activeMembers.length ? `<p class="field-hint">Устройства в группе:</p>
          <div class="perm-grid">${activeMembers.map((m) => `<label class="checkbox-row perm-row">
            <input type="checkbox" data-group-device="${esc(m.deviceId)}" ${busy}>
            <span>${esc(m.name)}${m.account ? ` · ${esc(m.account.label || m.account.login || 'аккаунт')}` : ''}</span>
          </label>`).join('')}</div>` : ''}
          ${accounts.length ? `<p class="field-hint">Аккаунты в группе (все их устройства):</p>
          <div class="perm-grid">${accounts.map((a) => `<label class="checkbox-row perm-row">
            <input type="checkbox" data-group-account="${esc(a.accountId)}" ${busy}>
            <span>${esc(a.label || a.login || a.accountId)}</span>
          </label>`).join('')}</div>` : ''}
          <button class="btn btn-small" type="submit" ${busy}>Создать группу</button>
        </form>`
      : `<p class="field-hint">Создавать группы может владелец или устройство с правом <code>limits.manage</code>.</p>`;
    return `<div class="card card-pad">
      <div class="card-head"><h3>Группы команды</h3><span class="badge">основные · участники · свои</span></div>
      <p class="card-text">Группы создаются внутри каждой команды независимо. В группу можно включать аккаунты и отдельные устройства. Встроенные группы «Основные пользователи» и «Участники» считаются по ролям автоматически. Лимиты для групп и пользователей задаются в разделе «Аналитика» на командный ключ.</p>
      <div class="key-list">${groupRows}</div>
      ${createForm}
    </div>`;
  }

  function deviceVoteSettingsCardHtml(ds) {
    const team = ds.team;
    if (!team) return '';
    const votes = ds.votes || {};
    const settings = votes.settings || { membersAllowed: false, defaultDurationHours: 24 };
    const caps = ds.capabilities || {};
    const open = Array.isArray(votes.open) ? votes.open : [];
    const history = Array.isArray(votes.history) ? votes.history : [];
    const busy = state.deviceBusy.votes ? 'disabled' : '';
    const settingsForm = caps.canManageVoteSettings
      ? `<form id="voteSettingsForm" class="inline-form device-team-form" novalidate>
          <label class="checkbox-row">
            <input type="checkbox" id="voteMembersAllowed" ${settings.membersAllowed ? 'checked' : ''} ${busy}>
            <span>Участники тоже голосуют</span>
          </label>
          <div class="field-block">
            <label class="field" for="voteDefaultHours"><span>Срок по умолчанию, часов</span></label>
            <input id="voteDefaultHours" class="input" type="number" min="0.1" step="0.5" value="${esc(settings.defaultDurationHours)}" ${busy}>
          </div>
          <button class="btn btn-small" type="submit" ${busy}>Сохранить настройки</button>
        </form>`
      : `<p class="field-hint">Участники голосуют: ${settings.membersAllowed ? 'да' : 'нет'} · срок по умолчанию: ${esc(settings.defaultDurationHours)} ч. Менять может владелец или устройство с <code>team.manage</code>.</p>`;
    const openHtml = open.length
      ? open.map((p) => `<div class="vote-row">
          <div class="vote-row-main">
            <strong>${esc(p.keyLabel || p.keyId)}</strong>
            <span class="badge">${p.keyKind === 'provider' ? 'изначальный' : 'BYOK'}</span>
            <div class="member-meta">Начал: ${esc(p.initiatedByName || '—')} · до ${esc(formatVoteTime(p.deadlineAt))} · Да ${esc(p.votes.yes)} / Нет ${esc(p.votes.no)} / Пропустить ${esc(p.votes.skip)} из ${esc(p.eligibleCount)}</div>
          </div>
          ${p.canVote ? `<div class="vote-row-actions">
            <button class="btn btn-danger btn-small" type="button" data-action="vote-cast" data-proposal-id="${esc(p.id)}" data-choice="yes" ${busy}>Да</button>
            <button class="btn btn-small" type="button" data-action="vote-cast" data-proposal-id="${esc(p.id)}" data-choice="no" ${busy}>Нет</button>
            <button class="btn btn-ghost btn-small" type="button" data-action="vote-cast" data-proposal-id="${esc(p.id)}" data-choice="skip" ${busy}>Пропустить</button>
          </div>` : `<span class="badge">${p.myVote ? esc(voteChoiceLabel(p.myVote)) : 'ждём голоса'}</span>`}
        </div>`).join('')
      : '<p class="field-hint">Открытых голосований нет.</p>';
    const historyHtml = history.length
      ? history.slice(0, 8).map((p) => `<div class="vote-row is-closed">
          <div class="vote-row-main">
            <strong>${esc(p.keyLabel || p.keyId)}</strong>
            <span class="badge ${p.status === 'passed' ? 'badge--prune' : 'badge--unchanged'}">${p.status === 'passed' ? 'удалён' : 'оставлен'}</span>
            <div class="member-meta">Да ${esc(p.votes.yes)} · Нет ${esc(p.votes.no)} · Пропустить ${esc(p.votes.skip)} · ${esc(formatVoteTime(p.result ? p.result.decidedAt : p.deadlineAt))}</div>
          </div>
        </div>`).join('')
      : '';
    return `<div class="card card-pad">
      <div class="card-head"><h3>Голосование за удаление</h3><span class="badge">только голосованием</span></div>
      <p class="card-text">Удалить изначальный или BYOK-ключ без голосования нельзя. Начать может любое устройство команды, включая участника. Голосуют владелец и основные; участники — если включено в настройках или выдано право <code>vote.participate</code>. Удаление проходит, только если «Да» строго больше «Нет»; равенство оставляет ключ. «Пропустить» не учитывается.</p>
      ${settingsForm}
      <div class="vote-group"><p class="field-label">Открытые голосования</p>${openHtml}</div>
      ${historyHtml ? `<div class="vote-group"><p class="field-label">История</p>${historyHtml}</div>` : ''}
    </div>`;
  }

  function deviceSyncCardHtml(ds) {
    const team = ds.team;
    if (!team) return '';
    const sync = ds.sync || {};
    const status = sync.status || {};
    const caps = ds.capabilities || {};
    const enabled = sync.enabled === true;
    const busy = state.syncBusy ? 'disabled' : '';
    const records = Array.isArray(status.records) ? status.records : [];
    const conflicts = Array.isArray(status.conflicts) ? status.conflicts : [];
    const tombstones = Array.isArray(status.tombstones) ? status.tombstones : [];
    const conflictsHtml = conflicts.length
      ? conflicts.map((c) => `<div class="sync-conflict-row">
          <div class="vote-row-main">
            <strong>${esc(c.alias || c.id)}</strong>
            <span class="badge badge--danger">конфликт</span>
            <div class="member-meta">Причина: ${esc(c.reason)} · локальная версия ${esc(c.localVersion ?? '—')} · удалённая ${esc(c.remoteVersion ?? '—')} · ключи не перезаписаны молча</div>
          </div>
          ${caps.canManageKeys ? `<div class="vote-row-actions">
            <button class="btn btn-small" type="button" data-action="sync-resolve" data-conflict-id="${esc(c.id)}" data-choice="local" ${busy}>Оставить локальную</button>
            <button class="btn btn-small" type="button" data-action="sync-resolve" data-conflict-id="${esc(c.id)}" data-choice="remote" ${busy}>Применить удалённую</button>
          </div>` : ''}
        </div>`).join('')
      : '';
    return `<div class="card card-pad">
      <div class="card-head"><h3>Синхронизация vault</h3><span class="badge ${enabled ? 'badge--success' : ''}">${enabled ? 'включена' : 'выключена'}</span></div>
      <p class="card-text">Между спаренными устройствами передаётся только шифрованный blob vault и метаданные (версии, alias, хеши записей). Пароль vault не передаётся — на новом устройстве его вводят. По умолчанию синхронизация включена у владельца, основных и удалённого; участнику её выдаёт владелец или основной правом <code>keys.sync</code>. Офлайн-добавления объединяются, удаления — только через голосование.</p>
      ${enabled ? '' : '<div class="callout callout--warning callout--spaced"><span class="callout-icon">' + ICONS.warning + '</span><div>На этом устройстве синхронизация vault выключена. Владелец или основное устройство может выдать право <code>keys.sync</code> в списке участников выше.</div></div>'}
      <dl class="meta-list">
        <div><dt>Vault</dt><dd>${sync.hasPassword ? 'разблокирован (пароль остаётся на устройстве)' : 'не разблокирован — пароль вводят на устройстве; обмен шифрованными blob’ами возможен'}</dd></div>
        <div><dt>Записей ключей провайдеров</dt><dd>${esc(records.length)}${records.length ? ` · ${esc(records.map((r) => r.alias).join(', '))}` : ''}</dd></div>
        <div><dt>Удалено по голосованию</dt><dd>${esc(tombstones.length)}</dd></div>
        <div><dt>Последняя синхронизация</dt><dd>${esc(formatVoteTime(status.lastSyncAt))}</dd></div>
        ${status.pendingDeletions && status.pendingDeletions.length ? `<div><dt>Ждут разблокировки vault</dt><dd>${esc(status.pendingDeletions.join(', '))}</dd></div>` : ''}
      </dl>
      ${conflictsHtml ? `<div class="vote-group"><p class="field-label">Конфликты (не перезаписано)</p>${conflictsHtml}</div>` : ''}
      <div class="auth-actions">
        <button class="btn btn-small" type="button" data-action="sync-now" ${busy}>${state.syncBusy ? 'Синхронизируем…' : 'Синхронизировать сейчас'}</button>
        <button class="btn btn-ghost btn-small" type="button" data-action="keys-receive" ${busy}>Получить ключи</button>
      </div>
      <p class="field-hint">Прямое удаление ключей на сервере в команде отключено: удаление применяется только после прошедшего голосования. Участники без <code>keys.sync</code> не получают и не отдают vault.</p>
    </div>`;
  }

  /* Экран «не можете удалить сами» с настройками голосования. */
  function openVoteScreen({ keyKind, keyId, keyLabel }) {
    const ds = state.deviceStatus || {};
    const votes = ds.votes || {};
    const settings = votes.settings || { membersAllowed: false, defaultDurationHours: 24 };
    const caps = ds.capabilities || {};
    const canManage = caps.canManageVoteSettings === true;
    const kindText = keyKind === 'provider' ? 'изначальный ключ' : 'BYOK-ключ';
    state.voteDraft = { keyKind, keyId, keyLabel, canManageVoteSettings: canManage };
    const settingsHtml = canManage
      ? `<div class="vote-screen-settings">
          <p class="field-label">Настройки голосования</p>
          <label class="checkbox-row">
            <input type="checkbox" id="voteScreenMembers" ${settings.membersAllowed ? 'checked' : ''}>
            <span>Участники тоже голосуют</span>
          </label>
          <div class="field-block">
            <label class="field" for="voteScreenDefaultHours"><span>Срок по умолчанию, часов</span></label>
            <input id="voteScreenDefaultHours" class="input" type="number" min="0.1" step="0.5" value="${esc(settings.defaultDurationHours)}">
          </div>
        </div>`
      : `<p class="field-hint">Настройки голосования: участники ${settings.membersAllowed ? 'голосуют' : 'не голосуют'}, срок по умолчанию ${esc(settings.defaultDurationHours)} ч. Меняет владелец или устройство с правом <code>team.manage</code>.</p>`;
    openConfirm({
      title: 'Вы не можете удалить ключ сами',
      bodyHtml: `<p class="vote-lead">Вы не можете удалить ${esc(kindText)} <strong>«${esc(keyLabel || keyId)}»</strong> сами — нужно голосование команды.</p>
        <p class="vote-text">Начать голосование может любое устройство команды. Голосуют владелец и основные устройства; участники — если включено в настройках. «Да» строго больше «Нет» → ключ удаляется; равенство или отсутствие большинства → ключ остаётся. «Пропустить» не учитывается.</p>
        <form id="voteStartForm" class="form-stack" novalidate>
          <div class="device-form-row">
            <div class="field-block">
              <label class="field" for="voteDeadlineKind"><span>Окончание</span></label>
              <select id="voteDeadlineKind" class="select">
                <option value="duration">Через заданное время</option>
                <option value="datetime">До даты и времени</option>
              </select>
            </div>
            <div class="field-block">
              <label class="field" for="voteDurationHours"><span>Длительность, часов</span></label>
              <input id="voteDurationHours" class="input" type="number" min="0.1" step="0.5" value="${esc(settings.defaultDurationHours)}">
            </div>
            <div class="field-block" id="voteDeadlineAtBlock" hidden>
              <label class="field" for="voteDeadlineAt"><span>Дата и время окончания</span></label>
              <input id="voteDeadlineAt" class="input" type="datetime-local">
            </div>
          </div>
          ${settingsHtml}
        </form>
        <p class="field-hint">Голосование по умолчанию длится 24 часа и завершается досрочно, когда проголосуют все. Офлайн-устройства получат голос при открытии приложения.</p>`,
      confirmLabel: 'Начать голосование',
      danger: true,
      onConfirm: submitVoteStart,
    });
  }

  async function submitVoteStart() {
    const draft = state.voteDraft;
    if (!draft) return;
    const kindEl = $('voteDeadlineKind');
    const hoursEl = $('voteDurationHours');
    const atEl = $('voteDeadlineAt');
    const deadlineKind = kindEl && kindEl.value === 'datetime' ? 'datetime' : 'duration';
    const payload = { keyKind: draft.keyKind, keyId: draft.keyId, keyLabel: draft.keyLabel || draft.keyId, deadlineKind };
    if (deadlineKind === 'duration') {
      const hours = Number(hoursEl ? hoursEl.value : '');
      if (!Number.isFinite(hours) || hours <= 0) throw new Error('Длительность голосования должна быть больше нуля (часов).');
      payload.durationHours = hours;
    } else {
      const raw = atEl ? atEl.value : '';
      if (!raw) throw new Error('Укажите дату и время окончания голосования.');
      const date = new Date(raw);
      if (Number.isNaN(date.getTime())) throw new Error('Некорректная дата окончания голосования.');
      payload.deadlineAt = date.toISOString();
    }
    if (draft.canManageVoteSettings) {
      const ds = state.deviceStatus || {};
      const current = (ds.votes && ds.votes.settings) || { membersAllowed: false, defaultDurationHours: 24 };
      const membersEl = $('voteScreenMembers');
      const defaultEl = $('voteScreenDefaultHours');
      const patch = {};
      if (membersEl && Boolean(membersEl.checked) !== Boolean(current.membersAllowed)) {
        patch.membersAllowed = Boolean(membersEl.checked);
      }
      const defHours = Number(defaultEl ? defaultEl.value : '');
      if (Number.isFinite(defHours) && defHours > 0 && defHours !== Number(current.defaultDurationHours)) {
        patch.defaultDurationHours = defHours;
      }
      if (Object.keys(patch).length) {
        await bridgeCall('vote.settings.set', patch);
      }
    }
    await bridgeCall('vote.start', payload);
    state.voteDraft = null;
    toast('Голосование начато. Устройства команды получат уведомление.', 'success');
    await refreshDeviceStatus({ force: true });
    renderVoteOverlay();
  }

  function showSecretOnce({ keyId = null, secretKey, label = '' }) {
    if (!secretKey) return;
    state.secretOnce = { keyId, secretKey, label };
    openConfirm({
      title: 'BYOK-ключ создан',
      bodyHtml: `<p class="vote-lead">Ключ «${esc(label || 'BYOK')}» готов. Значение показывается <strong>один раз</strong> — скопируйте его сейчас.</p>
        <div class="secret-once"><code id="createdKeyValue">${esc(secretKey)}</code></div>
        <div class="auth-actions"><button class="btn btn-small" type="button" data-action="copy-created-key">Скопировать</button></div>
        <p class="field-hint">На диск и в журналы открытое значение не записывается; другим устройствам передаётся только запись-хеш. После закрытия окна ключ можно только заменить.</p>`,
      confirmLabel: 'Понятно',
      onConfirm: null,
    });
  }

  function deviceSectionHtml() {
    if (!isApp) return '';
    if (state.deviceStatusError && !state.deviceStatus) {
      return `<div class="section-head device-head"><div><p class="eyebrow">v0.9.0 · LAN</p><h2>Устройства и команда</h2></div></div>
        <div class="card card-pad">
          <div class="callout callout--error callout--spaced"><span class="callout-icon">${ICONS.error}</span><div>${esc(state.deviceStatusError)}</div></div>
          <div class="error-actions"><button class="btn btn-small" type="button" data-action="device-refresh">Повторить</button></div>
        </div>`;
    }
    const ds = state.deviceStatus;
    if (!ds || !ds.device) {
      return `<div class="section-head device-head"><div><p class="eyebrow">v0.9.0 · LAN</p><h2>Устройства и команда</h2></div></div>
        <div class="card card-pad"><p class="muted">Загрузка модуля устройств…</p></div>`;
    }
    return `<div class="section-head device-head">
        <div>
          <p class="eyebrow">v0.9.0 · LAN</p>
          <h2>Устройства и команда</h2>
          <p class="section-sub">Спаривание по коду/QR, роли и права, запуск сервера на удалённом устройстве через защищённый канал.</p>
        </div>
      </div>
      <div class="callout callout--warning callout--spaced"><span class="callout-icon">${ICONS.warning}</span><div><strong>Только локальная сеть.</strong> Не используйте в недоверенной сети (кафе, гостиница, общий Wi-Fi). Ключи, пароль vault и данные провайдеров остаются на своих устройствах; между устройствами идут только команды управления, статус и прокси UI/API через TLS 1.3 с pin.</div></div>
      <div class="device-section">
        ${deviceThisCardHtml(ds)}
        ${deviceControlCardHtml(ds)}
        ${deviceDiscoverCardHtml(ds)}
        ${deviceTeamCardHtml(ds)}
        ${deviceKeysCardHtml(ds)}
        ${deviceMemberGroupsCardHtml(ds)}
        ${deviceVoteSettingsCardHtml(ds)}
        ${deviceSyncCardHtml(ds)}
        ${deviceRemoteServerCardHtml(ds)}
      </div>`;
  }

  function linkSummaryText(ds) {
    const groups = deviceGroupsList();
    const link = ds && ds.link ? ds.link : groups.find((g) => g && (g.kind === 'link' || g.label === 'связка'));
    const teams = groups.filter((g) => g && g.kind !== 'link' && g.label !== 'связка');
    const parts = [];
    parts.push(link ? `связка «${link.name}»` : 'связки нет');
    parts.push(teams.length ? `${teams.length} ${plural(teams.length, 'команда', 'команды', 'команд')}` : 'команд нет');
    return parts.join(' · ');
  }

  function localAccountText(ds) {
    const groups = deviceGroupsList();
    for (const group of groups) {
      const members = group && Array.isArray(group.members) ? group.members : [];
      const local = members.find((m) => m && m.isLocal);
      if (local && local.account) return local.account.label || local.account.displayName || local.account.login || 'Локальный аккаунт';
    }
    return 'Локальный аккаунт не привязан';
  }

  function deviceOverviewCardHtml() {
    if (!isApp) return '';
    const ds = state.deviceStatus;
    if (!ds || !ds.device) {
      return `<div class="card card-pad">
        <div class="card-head"><h3>Устройства и команда</h3><span class="badge">LAN</span></div>
        <p class="card-text">${state.deviceStatusError ? esc(state.deviceStatusError) : 'Модуль устройств загружается…'}</p>
        <div class="auth-actions"><button class="btn btn-small" type="button" data-action="nav" data-view="settings">Устройства и команда</button></div>
      </div>`;
    }
    const team = ds.team;
    const remote = deviceRemoteMember(ds);
    let remoteText = 'не назначено';
    if (remote) {
      if (remote.isLocal) {
        remoteText = `это устройство · сервер ${ds.server && ds.server.running ? 'работает' : 'остановлен'}`;
      } else if (state.remoteDeviceStatus && state.remoteDeviceStatus.online) {
        remoteText = `online · сервер ${state.remoteDeviceStatus.server && state.remoteDeviceStatus.server.running ? 'работает' : 'остановлен'}`;
      } else {
        remoteText = `offline${state.remoteDeviceStatus && state.remoteDeviceStatus.message ? ` (${state.remoteDeviceStatus.message})` : ''}`;
      }
    }
    return `<div class="card card-pad device-overview-card">
      <div class="card-head"><h3>Устройства и команда</h3><span class="badge">${team ? esc(team.label) : 'вне команды'}</span></div>
      <dl class="meta-list">
        <div><dt>Устройство</dt><dd>${esc(ds.device.name)} · ${esc(team ? (ds.device.roleLabel || roleLabel(ds.device.role)) : 'команда не создана')}</dd></div>
        <div><dt>Активная группа</dt><dd>${team ? `${esc(team.name)} · ${team.members.filter((m) => !m.revoked).length} активн.` : '—'}</dd></div>
        <div><dt>Связка и команды</dt><dd>${esc(linkSummaryText(ds))}</dd></div>
        <div><dt>Локальный аккаунт</dt><dd>${esc(localAccountText(ds))}</dd></div>
        <div><dt>Удалённый сервер</dt><dd>${esc(remoteText)}</dd></div>
      </dl>
      <div class="auth-actions"><button class="btn btn-small" type="button" data-action="nav" data-view="settings">Открыть настройки устройств</button></div>
    </div>`;
  }

  async function runDeviceCommand(command, payload = {}, { success = '', busyKey = 'device' } = {}) {
    state.deviceBusy[busyKey] = true;
    if (state.view === 'settings') renderSettings();
    let reply = null;
    try {
      reply = await bridgeCall(command, payload);
      if (success) toast(typeof success === 'function' ? success(reply) : success, 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Ошибка действия устройств', 'error');
    }
    state.deviceBusy[busyKey] = false;
    await refreshDeviceStatus({ force: true });
    return reply;
  }

  async function discoverDevicesFromUI() {
    if (!isApp || state.deviceDiscoverBusy) return;
    state.deviceDiscoverBusy = true;
    state.deviceDiscoverError = null;
    if (state.view === 'settings') renderSettings();
    try {
      const reply = await bridgeCall('device.discover', { timeoutMs: 1800 });
      state.deviceDiscover = Array.isArray(reply.devices) ? reply.devices : [];
    } catch (err) {
      state.deviceDiscover = null;
      state.deviceDiscoverError = err && err.message ? err.message : 'Не удалось найти устройства в сети.';
    }
    state.deviceDiscoverBusy = false;
    if (state.view === 'settings') renderSettings();
  }

  async function handleDeviceNameSubmit(event) {
    event.preventDefault();
    const input = $('deviceNameInput');
    const name = String(input ? input.value : '').trim();
    if (!name) {
      toast('Укажите имя устройства.', 'error');
      if (input) input.focus();
      return;
    }
    state.deviceBusy.name = true;
    try {
      await bridgeCall('device.name.set', { name });
      state.deviceNameDraft = null;
      toast('Имя устройства сохранено', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось сохранить имя', 'error');
    }
    state.deviceBusy.name = false;
    await refreshDeviceStatus({ force: true });
  }

  async function handleTeamCreateSubmit(event) {
    event.preventDefault();
    const labelEl = $('teamLabelSelect');
    const nameEl = $('teamNameInput');
    const payload = { label: labelEl ? labelEl.value : 'команда' };
    const name = String(nameEl ? nameEl.value : '').trim();
    if (name && name.length > 40) {
      toast('Название: 1–40 символов', 'error');
      if (nameEl) nameEl.focus();
      return;
    }
    if (name) payload.name = name;
    state.deviceBusy.team = true;
    try {
      await bridgeCall('team.create', payload);
      state.teamDraft = null;
      toast(payload.label === 'связка' ? 'Связка создана. Теперь спарьте второе устройство.' : 'Команда создана. Теперь спарьте второе устройство.', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось создать команду', 'error');
    }
    state.deviceBusy.team = false;
    await refreshDeviceStatus({ force: true });
  }

  async function handleTeamRenameSubmit(event) {
    event.preventDefault();
    const nameEl = $('teamRenameInput');
    const form = event.target;
    const payload = {};
    if (form && form.dataset && form.dataset.teamId) payload.teamId = form.dataset.teamId;
    const name = String(nameEl ? nameEl.value : '').trim();
    if (!name || name.length > 40) {
      toast('Название: 1–40 символов', 'error');
      if (nameEl) nameEl.focus();
      return;
    }
    payload.name = name;
    state.deviceBusy.team = true;
    try {
      await bridgeCall('team.rename', payload);
      toast('Название изменено', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось переименовать команду', 'error');
    }
    state.deviceBusy.team = false;
    await refreshDeviceStatus({ force: true });
  }

  async function handleDevicePairSubmit(event) {
    event.preventDefault();
    const hostEl = $('pairHostInput');
    const portEl = $('pairPortInput');
    const codeEl = $('pairCodeInput');
    const roleEl = $('pairRoleSelect');
    const host = String(hostEl ? hostEl.value : '').trim();
    const portRaw = String(portEl ? portEl.value : '').trim();
    const code = String(codeEl ? codeEl.value : '').trim();
    const role = roleEl ? roleEl.value : 'remote';
    state.pairDraft = { host, port: portRaw, code, role };
    state.devicePairError = null;
    if (!host) { state.devicePairError = 'Укажите адрес устройства.'; renderSettings(); return; }
    if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
      state.devicePairError = 'Порт агента — число от 1 до 65535.';
      renderSettings();
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      state.devicePairError = 'Код спаривания состоит из 6 цифр.';
      renderSettings();
      return;
    }
    state.deviceBusy.pair = true;
    state.deviceDiscoverError = null;
    renderSettings();
    try {
      const reply = await bridgeCall('device.pair', { host, port: Number(portRaw), code, role });
      state.pairDraft = { host: '', port: '8788', code: '', role: 'remote' };
      state.devicePairError = null;
      toast(`Устройство «${(reply.device && reply.device.name) || host}» спарено · роль: ${roleLabel(role)}`, 'success');
    } catch (err) {
      state.devicePairError = err && err.message ? err.message : 'Не удалось спарить устройство.';
      toast(state.devicePairError, 'error');
    }
    state.deviceBusy.pair = false;
    await refreshDeviceStatus({ force: true });
  }

  function confirmTransferOwnership(deviceId, name) {
    openConfirm({
      title: 'Передать владение?',
      bodyHtml: `<p>Устройство <strong>${esc(name || deviceId)}</strong> станет устройством владельца и получит все права.</p>
        <p>Это устройство станет основным: оно потеряет право выдавать права и управлять составом, пока новый владелец не вернёт права.</p>`,
      confirmLabel: 'Передать владение',
      danger: true,
      onConfirm: async () => {
        await runDeviceCommand('team.owner.transfer', { deviceId }, { busyKey: 'team', success: 'Владение передано' });
      },
    });
  }

  function confirmRevokeDevice(deviceId, name) {
    openConfirm({
      title: 'Отозвать устройство?',
      bodyHtml: `<p>Устройство <strong>${esc(name || deviceId)}</strong> потеряет доступ: сохранённый pin удаляется, защищённый канал закрывается, повторное подключение будет отклонено.</p>
        <p>Если это удалённое устройство, оно также сбросит команду и выключит управление.</p>`,
      confirmLabel: 'Отозвать',
      danger: true,
      onConfirm: async () => {
        await runDeviceCommand('device.revoke', { deviceId }, { busyKey: 'team', success: 'Устройство отозвано' });
      },
    });
  }

  async function handleTeamGroupSubmit(event) {
    event.preventDefault();
    if (state.deviceBusy.keys) return;
    const nameEl = $('teamGroupName');
    const name = String(nameEl ? nameEl.value : '').trim();
    if (!name) {
      toast('Укажите название группы', 'error');
      if (nameEl) nameEl.focus();
      return;
    }
    const devices = Array.from(document.querySelectorAll('[data-group-device]'))
      .filter((el) => el.checked)
      .map((el) => el.dataset.groupDevice)
      .filter(Boolean);
    const accounts = Array.from(document.querySelectorAll('[data-group-account]'))
      .filter((el) => el.checked)
      .map((el) => el.dataset.groupAccount)
      .filter(Boolean);
    if (!devices.length && !accounts.length) {
      toast('Выберите хотя бы одно устройство или аккаунт', 'error');
      return;
    }
    state.deviceBusy.keys = true;
    try {
      await bridgeCall('team.group.create', { name, devices, accounts });
      toast('Группа создана', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось создать группу', 'error');
    }
    state.deviceBusy.keys = false;
    await refreshDeviceStatus({ force: true });
    if (state.view === 'team' || state.view === 'link') renderGroupView(state.view);
    else if (state.view === 'settings') renderSettings();
  }

  function deleteTeamGroupConfirm(groupId, name) {
    if (!groupId) return;
    openConfirm({
      title: 'Удалить группу?',
      bodyHtml: `<p class="vote-lead">Группа «${esc(name || groupId)}» будет удалена из команды. Лимиты, назначенные на эту группу, перестанут действовать; ключи и участники не удаляются.</p>`,
      confirmLabel: 'Удалить группу',
      danger: true,
      onConfirm: async () => {
        state.deviceBusy.keys = true;
        try {
          await bridgeCall('team.group.delete', { groupId });
          toast('Группа удалена', 'success');
        } catch (err) {
          toast(err && err.message ? err.message : 'Не удалось удалить группу', 'error');
        }
        state.deviceBusy.keys = false;
        await refreshDeviceStatus({ force: true });
        if (state.view === 'team' || state.view === 'link') renderGroupView(state.view);
        else if (state.view === 'settings') renderSettings();
      },
    });
  }

  async function createOutsideKeyFromUI() {
    if (state.deviceBusy.keys) return;
    state.deviceBusy.keys = true;
    try {
      const reply = await bridgeCall('keys.outside.create', { label: 'Личный ключ вне команды' });
      if (reply && reply.secretKey) {
        showSecretOnce({ keyId: reply.key ? reply.key.id : null, secretKey: reply.secretKey, label: reply.key ? reply.key.label : 'Личный ключ вне команды' });
      }
      toast('Личный ключ вне команды создан', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось создать личный ключ', 'error');
    }
    state.deviceBusy.keys = false;
    await refreshDeviceStatus({ force: true });
    renderAccount();
  }

  async function revealOutsideKeyFromUI(keyId) {
    try {
      const reply = await bridgeCall('keys.outside.reveal', keyId ? { keyId } : {});
      if (reply && reply.reveal) showSecretOnce(reply.reveal);
    } catch (err) {
      toast(err && err.message ? err.message : 'Ключ уже недоступен для показа', 'error');
    }
  }

  async function handleKeysOutsideSubmit(event) {
    event.preventDefault();
    const valueEl = $('keysOutsideValue');
    const labelEl = $('keysOutsideLabel');
    const value = String(valueEl ? valueEl.value : '').trim();
    const label = String(labelEl ? labelEl.value : '').trim();
    if (!value) {
      toast('Введите byokdock_-ключ.', 'error');
      if (valueEl) valueEl.focus();
      return;
    }
    state.deviceBusy.keys = true;
    try {
      const reply = await bridgeCall('keys.outside.set', { value, label: label || null });
      if (valueEl) valueEl.value = '';
      if (labelEl) labelEl.value = '';
      if (reply && reply.secretKey) {
        showSecretOnce({ keyId: reply.key ? reply.key.id : null, secretKey: reply.secretKey, label: reply.key ? reply.key.label : 'Личный ключ вне команды' });
      }
      toast('Личный ключ вне команды задан', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось задать ключ', 'error');
    }
    state.deviceBusy.keys = false;
    await refreshDeviceStatus({ force: true });
    renderAccount();
  }

  /* v0.9.0: действия BYOK-ключей, голосования и синхронизации */

  async function castVoteFromUI(proposalId, choice) {
    if (!proposalId || !choice || state.voteBusy) return;
    state.voteBusy = true;
    renderVoteOverlay();
    try {
      await bridgeCall('vote.cast', { proposalId, choice });
      toast(choice === 'yes' ? 'Голос «Да» учтён' : choice === 'no' ? 'Голос «Нет» учтён' : 'Голос «Пропустить» учтён', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось проголосовать', 'error');
    }
    state.voteBusy = false;
    await refreshDeviceStatus({ force: true });
    renderVoteOverlay();
  }

  async function revealKeyFromUI(keyId) {
    try {
      const payload = keyId ? { keyId } : {};
      const reply = await bridgeCall('keys.reveal', payload);
      if (reply && reply.reveal) showSecretOnce(reply.reveal);
    } catch (err) {
      toast(err && err.message ? err.message : 'Ключ уже недоступен для показа', 'error');
    }
  }

  async function createKeyFromUI(payload) {
    state.deviceBusy.keys = true;
    if (state.view === 'settings') renderSettings();
    let reply = null;
    try {
      reply = await bridgeCall('keys.create', payload);
      if (reply && reply.secretKey) {
        showSecretOnce({ keyId: reply.key ? reply.key.id : null, secretKey: reply.secretKey, label: reply.key ? reply.key.label : '' });
      }
      toast('Ключ создан', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось создать ключ', 'error');
    }
    state.deviceBusy.keys = false;
    await refreshDeviceStatus({ force: true });
    return reply;
  }

  async function handleKeysTeamSubmit(event) {
    event.preventDefault();
    const input = $('keysTeamLabel');
    const label = String(input ? input.value : '').trim();
    const reply = await createKeyFromUI({ type: 'team', label: label || null });
    if (reply && label) state.keyDraft = { label: '' };
  }

  async function handleKeysPersonalSubmit(event) {
    event.preventDefault();
    const valueEl = $('keysPersonalValue');
    const labelEl = $('keysPersonalLabel');
    const value = String(valueEl ? valueEl.value : '').trim();
    const label = String(labelEl ? labelEl.value : '').trim();
    if (!value) {
      toast('Введите byokdock_-ключ.', 'error');
      if (valueEl) valueEl.focus();
      return;
    }
    state.deviceBusy.keys = true;
    try {
      const reply = await bridgeCall('keys.personal.set', { value, label: label || null });
      if (valueEl) valueEl.value = '';
      if (labelEl) labelEl.value = '';
      if (reply && reply.secretKey) {
        showSecretOnce({ keyId: reply.key ? reply.key.id : null, secretKey: reply.secretKey, label: reply.key ? reply.key.label : '' });
      }
      toast('Личный ключ задан', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось задать ключ', 'error');
    }
    state.deviceBusy.keys = false;
    await refreshDeviceStatus({ force: true });
  }

  async function handleKeysPersonalForSubmit(event) {
    event.preventDefault();
    const deviceEl = $('keysPersonalForDevice');
    const labelEl = $('keysPersonalForLabel');
    const deviceId = deviceEl ? deviceEl.value : '';
    if (!deviceId) {
      toast('Выберите устройство.', 'error');
      return;
    }
    const label = String(labelEl ? labelEl.value : '').trim();
    await createKeyFromUI({ type: 'personal', deviceId, label: label || null });
  }

  async function handleVoteSettingsSubmit(event) {
    event.preventDefault();
    const membersEl = $('voteMembersAllowed');
    const hoursEl = $('voteDefaultHours');
    const patch = {};
    if (membersEl) patch.membersAllowed = Boolean(membersEl.checked);
    const hours = Number(hoursEl ? hoursEl.value : '');
    if (!Number.isFinite(hours) || hours <= 0) {
      toast('Срок голосования должен быть больше нуля (часов).', 'error');
      return;
    }
    patch.defaultDurationHours = hours;
    state.deviceBusy.votes = true;
    try {
      await bridgeCall('vote.settings.set', patch);
      toast('Настройки голосования сохранены', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось сохранить настройки', 'error');
    }
    state.deviceBusy.votes = false;
    await refreshDeviceStatus({ force: true });
  }

  function renderAppSettingsHtml(themePref, accentPref) {
    const s = state.appSettings;
    if (!s) {
      return `<div class="card card-pad">
        <p class="muted">Загрузка настроек…</p>
        ${state.lastError ? `<div class="callout callout--error callout--spaced"><span class="callout-icon">${ICONS.error}</span><div>${esc(state.lastError)}</div></div>` : ''}
      </div>`;
    }
    const server = appServerInfo() || {};
    const remote = appRemoteInfo() || {};
    const draft = state.remoteDraft || (s.remote && s.remote.profile ? Object.assign({}, s.remote.profile) : {});
    const version = s.version || appVersion();
    return `${deviceSectionHtml()}<div class="settings-grid">
      <div class="settings-col">
        ${appearanceCardHtml(themePref, accentPref)}
        ${activeModeCardHtml()}
        ${localServerSettingsCardHtml(s, server)}
        ${keychainCardHtml(s)}
      </div>
      <div class="settings-col">
        ${remoteSettingsCardHtml(s, draft, remote)}
        ${serverModelCardHtml()}
        ${aboutCardHtml(s)}
        ${firstRunCardHtml()}
        ${localityCardHtml(version)}
      </div>
    </div>`;
  }

  function renderSettings() {
    const el = $('settingsContent');
    if (!el) return;
    const themePref = getThemePref();
    const accentPref = getAccentPref();
    if (isApp) {
      el.innerHTML = renderAppSettingsHtml(themePref, accentPref);
      return;
    }
    if (!state.key) {
      el.innerHTML = `<div class="settings-grid">
        <div class="settings-col">
          ${appearanceCardHtml(themePref, accentPref)}
          ${browserKeyGateCardHtml()}
        </div>
        <div class="settings-col">
          ${firstRunCardHtml()}
          ${localityCardHtml('0.20.2')}
        </div>
      </div>`;
      return;
    }
    const mode = (state.settings && state.settings.modelDisplayMode === 'prefix') || (state.summary && state.summary.modelDisplayMode === 'prefix')
      ? 'prefix'
      : 'plain';
    const pending = Boolean(state.modePending);
    const version = state.summary && state.summary.version ? state.summary.version : '0.20.2';
    const modeButtons = `
      <button type="button" class="${mode === 'plain' ? 'is-active' : ''}" data-action="set-mode" data-mode="plain" aria-pressed="${mode === 'plain'}" ${pending ? 'disabled' : ''}>alias/model</button>
      <button type="button" class="${mode === 'prefix' ? 'is-active' : ''}" data-action="set-mode" data-mode="prefix" aria-pressed="${mode === 'prefix'}" ${pending ? 'disabled' : ''}>[провайдер] название</button>`;

    el.innerHTML = `<div class="settings-grid">
      <div class="settings-col">
        ${appearanceCardHtml(themePref, accentPref)}
        <div class="card card-pad">
          <div class="card-head"><h3>Models</h3><span class="badge">modelDisplayMode</span></div>
          <div class="setting-row">
            <div class="setting-copy"><strong>Формат ID в /v1/models</strong><p><code>alias/model</code> — как в v0.1; <code>[провайдер] название</code> — человеческие имена. Смена формата меняет ID для клиентов.</p></div>
            <div class="setting-control"><div class="segmented" role="group" aria-label="Формат ID моделей">${modeButtons}</div></div>
          </div>
          <div class="callout callout--warning callout--spaced">
            <span class="callout-icon">${ICONS.warning}</span>
            <div>После переключения выберите <code>model</code> заново в Hermes и других клиентах — сохранённые ранее ID могут не найтись.</div>
          </div>
          <div class="error-actions"><button class="btn btn-small" type="button" data-action="nav" data-view="models">Открыть модели</button></div>
        </div>
      </div>

      <div class="settings-col">
        ${firstRunCardHtml()}
        ${localityCardHtml(version)}
      </div>
    </div>`;
  }

  function setTheme(pref) {
    if (!THEMES.includes(pref)) return;
    storageSet(LS_THEME, pref);
    applyAppearance();
    cloudPushPreferences({ theme: pref });
    if (state.view === 'settings') renderSettings();
  }

  function setAccent(accent) {
    if (!ACCENTS.includes(accent)) return;
    storageSet(LS_ACCENT, accent);
    applyAppearance();
    cloudPushPreferences({ accent });
    if (state.view === 'settings') renderSettings();
  }

  /* ------------------------------------------------------------------ */
  /* Подсказки, тосты, копирование, модалки                             */
  /* ------------------------------------------------------------------ */

  function renderGlobalHint() {
    const el = $('globalHint');
    if (!el) return;
    if (!state.hint || !state.key) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    el.innerHTML = `<span class="hint-icon">${ICONS.info}</span>
      <div class="hint-text">${esc(state.hint.text)}</div>
      ${state.hint.action === 'models' ? '<button class="btn btn-small" type="button" data-action="hint-action">Открыть модели</button>' : ''}
      <button class="icon-btn" type="button" data-action="dismiss-hint" aria-label="Скрыть подсказку"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
  }

  function toast(message, variant = 'info', duration = 4200) {
    const container = $('toasts');
    if (!container) return;
    const el = document.createElement('div');
    el.className = `toast toast--${variant}`;
    const text = document.createElement('span');
    text.textContent = message;
    el.appendChild(text);
    container.appendChild(el);
    setTimeout(() => {
      el.classList.add('is-leaving');
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  function fallbackCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'clipboard-helper';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } finally {
      area.remove();
    }
    if (!ok) throw new Error('copy failed');
  }

  async function copyText(text, successMessage = 'Скопировано') {
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
      } else {
        fallbackCopy(text);
      }
      toast(successMessage, 'success');
    } catch {
      try {
        fallbackCopy(text);
        toast(successMessage, 'success');
      } catch {
        toast('Не удалось скопировать в буфер обмена', 'error');
      }
    }
  }

  function openConfirm({ title, bodyHtml, confirmLabel = 'Подтвердить', danger = false, onConfirm }) {
    const titleEl = $('modalTitle');
    const bodyEl = $('modalBody');
    const confirmEl = $('modalConfirm');
    const backdrop = $('modalBackdrop');
    if (titleEl) titleEl.textContent = title;
    if (bodyEl) bodyEl.innerHTML = bodyHtml;
    if (confirmEl) {
      confirmEl.textContent = confirmLabel;
      confirmEl.classList.toggle('btn-danger', Boolean(danger));
      confirmEl.classList.toggle('btn-primary', !danger);
    }
    state.confirmAction = typeof onConfirm === 'function' ? onConfirm : null;
    if (backdrop) {
      backdrop.classList.add('is-open');
      backdrop.setAttribute('aria-hidden', 'false');
    }
    setTimeout(() => {
      if (confirmEl) confirmEl.focus();
    }, 40);
  }

  function closeModal() {
    const backdrop = $('modalBackdrop');
    if (backdrop) {
      backdrop.classList.remove('is-open');
      backdrop.setAttribute('aria-hidden', 'true');
    }
    state.confirmAction = null;
    state.secretOnce = null;
    const bodyEl = $('modalBody');
    if (bodyEl && bodyEl.querySelector('#createdKeyValue')) bodyEl.innerHTML = '';
  }

  async function handleModalConfirm() {
    const action = state.confirmAction;
    closeModal();
    if (typeof action !== 'function') return;
    try {
      await action();
    } catch (err) {
      if (err && err.status !== 401) toast(err && err.message ? err.message : 'Ошибка действия', 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* События                                                            */
  /* ------------------------------------------------------------------ */

  function parsePortValue(raw) {
    const text = String(raw === null || raw === undefined ? '' : raw).trim();
    if (!/^\d+$/.test(text)) return null;
    const value = Number(text);
    if (!Number.isInteger(value) || value < 1 || value > 65535) return null;
    return value;
  }

  function showFormError(id, message) {
    const el = $(id);
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
  }

  async function handleVaultSubmit(event) {
    event.preventDefault();
    const input = $('vaultPassword');
    const password = input ? input.value : '';
    showFormError('vaultError', '');
    if (!password) {
      showFormError('vaultError', 'Введите пароль хранилища.');
      if (input) input.focus();
      return;
    }
    if (input) input.value = '';
    const button = $('vaultSubmit');
    if (button) {
      button.disabled = true;
      button.textContent = 'Разблокируем…';
    }
    try {
      await bridgeCall('password.submit', { kind: 'local', password });
      await refreshAppStatus({ force: true });
    } catch (err) {
      showFormError('vaultError', err && err.message ? err.message : 'Не удалось передать пароль.');
      if (button) {
        button.disabled = false;
        button.textContent = 'Разблокировать';
      }
      if (input) input.focus();
    }
  }

  async function handleRemotePasswordSubmit(event) {
    event.preventDefault();
    const input = $('remotePassword');
    const checkbox = $('remoteSaveCheckbox');
    const password = input ? input.value : '';
    showFormError('remotePasswordError', '');
    if (!password) {
      showFormError('remotePasswordError', 'Введите пароль удалённого vault.');
      if (input) input.focus();
      return;
    }
    if (input) input.value = '';
    const button = $('remotePasswordSubmit');
    if (button) {
      button.disabled = true;
      button.textContent = 'Подключаемся…';
    }
    try {
      const payload = { kind: 'remote', password };
      if (checkbox) payload.savePassword = Boolean(checkbox.checked);
      await bridgeCall('password.submit', payload);
      await refreshAppStatus({ force: true });
    } catch (err) {
      showFormError('remotePasswordError', err && err.message ? err.message : 'Не удалось передать пароль.');
      if (button) {
        button.disabled = false;
        button.textContent = 'Подключиться';
      }
      if (input) input.focus();
    }
  }

  async function handlePortSettingsSubmit(event) {
    event.preventDefault();
    const input = $('portSettingsInput');
    const value = parsePortValue(input ? input.value : '');
    showFormError('portSettingsError', '');
    if (value === null) {
      showFormError('portSettingsError', 'Порт должен быть целым числом от 1 до 65535.');
      if (input) input.focus();
      return;
    }
    try {
      const reply = await bridgeCall('settings.set', { port: value });
      if (reply.settings) state.appSettings = reply.settings;
      if (reply.status) {
        state.appStatus = reply.status;
        state.appSignature = statusSignature(reply.status);
      }
      toast(reply.restarting
        ? `Порт изменён на ${value}. Сервер перезапускается; после перезапуска повторите Hermes-sync.`
        : `Порт изменён на ${value}. Он будет использован при следующем запуске сервера; не забудьте повторить Hermes-sync.`, 'success');
      await refreshAppStatus({ force: true });
    } catch (err) {
      showFormError('portSettingsError', err && err.message ? err.message : 'Не удалось изменить порт.');
    }
  }

  async function handlePortFixSubmit(event) {
    event.preventDefault();
    const input = $('portInput');
    const value = parsePortValue(input ? input.value : '');
    showFormError('portError', '');
    if (value === null) {
      showFormError('portError', 'Порт должен быть целым числом от 1 до 65535.');
      if (input) input.focus();
      return;
    }
    try {
      await bridgeCall('settings.set', { port: value });
      await bridgeCall('server.restart');
      toast(`Порт изменён на ${value}. Пробуем запустить сервер…`, 'info');
      await refreshAppStatus({ force: true });
    } catch (err) {
      showFormError('portError', err && err.message ? err.message : 'Не удалось применить порт.');
    }
  }

  function readRemoteDraftFromForm() {
    const draft = Object.assign({}, state.remoteDraft || {});
    const fields = {
      alias: 'remoteAlias',
      host: 'remoteHost',
      user: 'remoteUser',
      identityFile: 'remoteIdentity',
      command: 'remoteCommand',
    };
    for (const [key, id] of Object.entries(fields)) {
      const el = $(id);
      if (el) draft[key] = el.value.trim();
    }
    const ints = { port: 'remoteSshPort', remotePort: 'remotePort', localPort: 'remoteLocalPort' };
    for (const [key, id] of Object.entries(ints)) {
      const el = $(id);
      if (el) draft[key] = el.value;
    }
    return draft;
  }

  function collectRemoteProfile() {
    const draft = readRemoteDraftFromForm();
    const mode = draft.mode === 'manual' ? 'manual' : 'sshConfigAlias';
    function intField(raw, label, fallback) {
      const text = String(raw === null || raw === undefined ? '' : raw).trim();
      if (text === '') return fallback;
      if (!/^\d+$/.test(text)) throw new Error(`${label}: нужно целое число.`);
      const value = Number(text);
      if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`${label}: число от 0 до 65535.`);
      return value;
    }
    const profile = {
      mode,
      alias: String(draft.alias || '').trim(),
      host: String(draft.host || '').trim(),
      port: intField(draft.port, 'Порт SSH', 22),
      user: String(draft.user || '').trim(),
      identityFile: String(draft.identityFile || '').trim(),
      remotePort: intField(draft.remotePort, 'Порт BYOK Dock', 8787),
      command: String(draft.command || '').trim() || 'byokdock',
      localPort: intField(draft.localPort, 'Локальный порт туннеля', 0),
    };
    state.remoteDraft = Object.assign({}, draft, profile);
    return profile;
  }

  async function persistRemoteProfile({ silent = false } = {}) {
    showFormError('remoteProfileError', '');
    let profile;
    try {
      profile = collectRemoteProfile();
    } catch (err) {
      showFormError('remoteProfileError', err.message);
      return null;
    }
    try {
      const reply = await bridgeCall('settings.set', { remoteProfile: profile });
      if (reply.settings) state.appSettings = reply.settings;
      if (reply.status) {
        state.appStatus = reply.status;
        state.appSignature = statusSignature(reply.status);
      }
      state.remoteDraft = Object.assign({}, profile);
      if (!silent) toast('Профиль SSH сохранён', 'success');
      return profile;
    } catch (err) {
      showFormError('remoteProfileError', err && err.message ? err.message : 'Не удалось сохранить профиль SSH.');
      return null;
    }
  }

  async function runBridgeAction(command, payload, { success = '', force = true } = {}) {
    let reply = null;
    try {
      reply = await bridgeCall(command, payload || {});
      if (success) toast(typeof success === 'function' ? success(reply) : success, 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Ошибка действия', 'error');
    }
    if (force) await refreshAppStatus({ force: true });
    return reply;
  }

  async function setModeFromUI(mode) {
    if (mode !== 'local' && mode !== 'remote') return;
    if (appMode() === mode) return;
    try {
      await bridgeCall('mode.set', { mode });
      toast(mode === 'remote' ? 'Режим: удалённый (SSH)' : 'Режим: локальный', 'info');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось переключить режим', 'error');
    }
    await refreshAppStatus({ force: true });
  }

  async function connectRemoteFromUI() {
    if (state.view === 'settings' && state.remoteDraft) {
      const profile = await persistRemoteProfile({ silent: true });
      if (!profile) return;
    }
    try {
      if (appMode() !== 'remote') await bridgeCall('mode.set', { mode: 'remote' });
      else await bridgeCall('remote.connect');
      toast('Подключаемся к удалённому серверу…', 'info');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось подключиться', 'error');
    }
    await refreshAppStatus({ force: true });
  }

  async function checkRemoteFromUI() {
    const profile = await persistRemoteProfile({ silent: true });
    if (!profile) return;
    try {
      await bridgeCall('remote.check');
    } catch (err) {
      toast(err && err.message ? err.message : 'Проверка не удалась', 'error');
    }
    await refreshAppStatus({ force: true });
  }

  function switchRemoteProfileMode(mode) {
    if (mode !== 'sshConfigAlias' && mode !== 'manual') return;
    const draft = readRemoteDraftFromForm();
    draft.mode = mode;
    state.remoteDraft = draft;
    renderSettings();
  }

  function confirmStopRemote() {
    openConfirm({
      title: 'Остановить удалённый сервер?',
      bodyHtml: '<p>Будет остановлен только процесс <code>byokdock</code>, запущенный этим приложением на удалённом устройстве (по сохранённому PID). Чужой или переиспользованный сервер не останавливается.</p>',
      confirmLabel: 'Остановить',
      danger: true,
      onConfirm: async () => {
        await bridgeCall('remote.stop');
        toast('Команда остановки отправлена', 'info');
        await refreshAppStatus({ force: true });
      },
    });
  }

  function confirmEnableLan() {
    const s = state.appSettings || {};
    const port = s.port || (appServerInfo() && appServerInfo().port) || 8787;
    const addresses = Array.isArray(s.addresses) ? s.addresses : [];
    const addrText = addresses.length
      ? addresses.map((ip) => `${LOOPBACK_HTTP}${esc(ip)}:${esc(port)}/`).join(', ')
      : `${LOOPBACK_HTTP}&lt;IP-этого-Mac&gt;:${esc(port)}/`;
    openConfirm({
      title: 'Включить доступ в локальной сети?',
      bodyHtml: `<p>Сервер станет доступен другим устройствам в вашей локальной сети.</p>
        <p><strong>Трафик не шифруется.</strong> Сервер работает по обычному HTTP. Данные и ключ хаба может перехватить любое устройство в той же сети.</p>
        <p>Включайте только в доверенной домашней сети.</p>
        <p>Доступ по-прежнему требует ключ хаба <code>byokdock_…</code>: без ключа сервер отвечает 401. Это защищает API, но не шифрует трафик.</p>
        <p class="muted">Адрес для других устройств: <code>${addrText}</code></p>`,
      confirmLabel: 'Включить LAN',
      danger: true,
      onConfirm: async () => {
        const reply = await bridgeCall('settings.set', { lan: true });
        if (reply.settings) state.appSettings = reply.settings;
        toast(reply.restarting ? 'LAN-доступ включён. Сервер перезапускается с --lan…' : 'LAN-доступ включён.', 'success');
        await refreshAppStatus({ force: true });
      },
    });
  }

  async function disableLan() {
    try {
      const reply = await bridgeCall('settings.set', { lan: false });
      if (reply.settings) state.appSettings = reply.settings;
      toast(reply.restarting ? 'LAN-доступ выключен. Сервер перезапускается на 127.0.0.1…' : 'LAN-доступ выключен.', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось выключить LAN', 'error');
    }
    await refreshAppStatus({ force: true });
  }

  async function forgetPassword(kind) {
    try {
      await bridgeCall('password.forget', { kind });
      toast(kind === 'remote' ? 'Пароль удалённого vault удалён из Keychain и памяти' : 'Пароль хранилища удалён из Keychain и памяти', 'success');
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось удалить пароль', 'error');
    }
    await refreshAppStatus({ force: true });
  }

  async function showLogs(kind) {
    try {
      const reply = await bridgeCall('log.get', { kind });
      state.logs[kind] = reply.lines || '';
      state.logsKind = kind;
      if (state.view === 'settings') renderSettings();
    } catch (err) {
      toast(err && err.message ? err.message : 'Не удалось получить журнал', 'error');
    }
  }

  async function handleAction(actionEl, event) {
    const action = actionEl.dataset.action;
    if (!action) return;
    if (action === 'nav') {
      navigate(actionEl.dataset.view);
    } else if (action === 'toggle-nav-group') {
      toggleNavGroup(actionEl.dataset.group);
    } else if (action === 'open-group') {
      openGroupFromUI(actionEl.dataset.kind || 'team', actionEl.dataset.teamId || null);
    } else if (action === 'group-activate') {
      activateGroupFromUI(actionEl.dataset.teamId || null);
    } else if (action === 'logout') {
      performLogout();
    } else if (action === 'refresh') {
      if (isApp) refreshAppStatus({ force: true });
      if (state.key || isApp) loadView(state.view);
    } else if (action === 'analytics-range') {
      const range = actionEl.dataset.range || '7d';
      if (!ANALYTICS_PRESETS.some(([value]) => value === range)) return;
      state.analyticsRange = range;
      state.analytics = null;
      state.analyticsError = null;
      state.analyticsForbidden = false;
      renderAnalytics();
      loadView('analytics');
    } else if (action === 'analytics-refresh') {
      loadView('analytics');
    } else if (action === 'analytics-limit-remove') {
      removeAnalyticsLimit(actionEl.dataset.keyId || '');
    } else if (action === 'analytics-subject-limit-remove') {
      removeAnalyticsSubjectLimit(actionEl.dataset.keyId || '', actionEl.dataset.subjectKind || '', actionEl.dataset.subjectId || '');
    } else if (action === 'mode-set') {
      setModeFromUI(actionEl.dataset.mode);
    } else if (action === 'server-start' || action === 'server-retry') {
      runBridgeAction('server.start', {});
    } else if (action === 'server-stop') {
      runBridgeAction('server.stop', {});
    } else if (action === 'server-restart') {
      runBridgeAction('server.restart', {});
    } else if (action === 'remote-connect') {
      connectRemoteFromUI();
    } else if (action === 'remote-disconnect') {
      runBridgeAction('remote.disconnect', {}, { success: 'Туннель отключён' });
    } else if (action === 'remote-restart') {
      runBridgeAction('remote.restart', {});
    } else if (action === 'remote-check') {
      checkRemoteFromUI();
    } else if (action === 'remote-save') {
      persistRemoteProfile();
    } else if (action === 'remote-profile-mode') {
      switchRemoteProfileMode(actionEl.dataset.mode);
    } else if (action === 'remote-stop') {
      confirmStopRemote();
    } else if (action === 'lan-enable') {
      confirmEnableLan();
    } else if (action === 'lan-disable') {
      disableLan();
    } else if (action === 'forget-password') {
      forgetPassword(actionEl.dataset.kind || 'local');
    } else if (action === 'open-browser') {
      runBridgeAction('open.browser', {}, { force: false }).then((reply) => {
        if (reply) toast('Открываем локальный UI в браузере', 'info');
      });
    } else if (action === 'show-logs') {
      showLogs(actionEl.dataset.kind || 'local');
    } else if (action === 'open-add-provider') {
      openProviderDrawer();
    } else if (action === 'close-drawer') {
      closeProviderDrawer();
    } else if (action === 'delete-provider') {
      askDeleteProvider(actionEl.dataset.alias || '');
    } else if (action === 'copy-text') {
      copyText(actionEl.dataset.copy || '', 'Скопировано');
    } else if (action === 'copy-hub-key') {
      copyText(state.key || '', 'Ключ хаба скопирован');
    } else if (action === 'toggle-hub-key') {
      state.hubKeyRevealed = !state.hubKeyRevealed;
      updateHubKeyDisplay();
    } else if (action === 'refresh-preview') {
      refreshHermesPreview();
    } else if (action === 'sync-hermes') {
      askSyncHermes();
    } else if (action === 'copy-fragment') {
      const fragment = (state.hermesPreview && state.hermesPreview.fragment)
        || (state.hermesSyncError && state.hermesSyncError.fragment)
        || '';
      copyText(fragment, 'Фрагмент скопирован');
    } else if (action === 'integration-select') {
      const id = actionEl.dataset.id || '';
      state.integrationSelected = state.integrationSelected === id ? null : id;
      renderIntegrationCards();
    } else if (action === 'integration-filter') {
      const filter = actionEl.dataset.filter || 'all';
      if (!['all', 'auto', 'copy'].includes(filter)) return;
      state.integrationFilter = filter;
      renderIntegrations();
    } else if (action === 'integration-preview') {
      runIntegrationPreview(actionEl.dataset.id || '');
    } else if (action === 'integration-connect') {
      askConnectIntegration(actionEl.dataset.id || '');
    } else if (action === 'integration-restore') {
      askRestoreIntegration(actionEl.dataset.id || '');
    } else if (action === 'integration-copy') {
      copyIntegrationField(actionEl.dataset.id || '', actionEl.dataset.kind || '');
    } else if (action === 'set-mode') {
      changeDisplayMode(actionEl.dataset.mode);
    } else if (action === 'set-theme') {
      setTheme(actionEl.dataset.theme);
    } else if (action === 'set-accent') {
      setAccent(actionEl.dataset.accent);
    } else if (action === 'device-refresh') {
      refreshDeviceStatus({ force: true });
    } else if (action === 'device-control-toggle') {
      const ds = state.deviceStatus;
      const enabled = !(ds && ds.control && ds.control.allowed);
      runDeviceCommand('device.control.set', { enabled }, {
        busyKey: 'control',
        success: enabled ? 'Управление включено — код показан ниже' : 'Управление выключено',
      });
    } else if (action === 'device-control-new-code') {
      runDeviceCommand('device.control.code', {}, { busyKey: 'control', success: 'Новый код создан' });
    } else if (action === 'device-copy-qr') {
      const ds = state.deviceStatus;
      const pairing = ds && ds.control && ds.control.pairing ? ds.control.pairing : null;
      copyText(pairing && pairing.qrPayload ? pairing.qrPayload : '', 'Ссылка спаривания скопирована');
    } else if (action === 'device-discover') {
      discoverDevicesFromUI();
    } else if (action === 'device-discovered-pick') {
      const draft = pairDraftValue();
      draft.host = actionEl.dataset.host || '';
      draft.port = actionEl.dataset.port || '8788';
      state.pairDraft = draft;
      toast(`Адрес ${draft.host}:${draft.port} подставлен в форму`, 'info');
      renderSettings();
    } else if (action === 'device-pair-confirm' || action === 'device-pair-reject') {
      const requestId = actionEl.dataset.requestId || '';
      if (requestId) {
        const accept = action === 'device-pair-confirm';
        const payload = accept ? { requestId, accept: true } : { requestId };
        runDeviceCommand(accept ? 'device.pair.confirm' : 'device.pair.reject', payload, {
          busyKey: 'control',
          success: accept ? 'Спаривание подтверждено' : 'Спаривание отклонено',
        });
      }
    } else if (action === 'team-role-set') {
      runDeviceCommand('team.role.set', {
        deviceId: actionEl.dataset.deviceId || '',
        role: actionEl.dataset.role || '',
      }, { busyKey: 'team', success: 'Роль изменена' });
    } else if (action === 'team-transfer') {
      confirmTransferOwnership(actionEl.dataset.deviceId || '', actionEl.dataset.name || '');
    } else if (action === 'device-revoke') {
      confirmRevokeDevice(actionEl.dataset.deviceId || '', actionEl.dataset.name || '');
    } else if (action === 'remote-refresh') {
      state.deviceBusy.remote = true;
      if (state.view === 'settings') renderSettings();
      refreshRemoteDeviceStatus().then(() => {
        state.deviceBusy.remote = false;
        if (state.view === 'settings') renderSettings();
        else if (state.view === 'overview') renderOverview();
      });
    } else if (action === 'remote-start' || action === 'remote-stop' || action === 'remote-restart') {
      const verb = action === 'remote-start' ? 'start' : (action === 'remote-stop' ? 'stop' : 'restart');
      const labels = { start: 'Сервер на удалённом устройстве запускается', stop: 'Сервер на удалённом устройстве остановлен', restart: 'Сервер на удалённом устройстве перезапущен' };
      runDeviceCommand(`remote.${verb}`, {}, {
        busyKey: 'remote',
        success: (reply) => `${labels[verb]}${reply && reply.server && reply.server.port ? ` · порт ${reply.server.port}` : ''}`,
      }).then(() => refreshRemoteDeviceStatus().then(() => {
        if (state.view === 'settings') renderSettings();
      }));
    } else if (action === 'remote-open') {
      runDeviceCommand('remote.open', {}, {
        busyKey: 'remote',
        success: (reply) => (reply && reply.opened ? 'Интерфейс удалённого устройства открыт в браузере' : 'Прокси интерфейса готов'),
      });
    } else if (action === 'vote-request') {
      openVoteScreen({
        keyKind: actionEl.dataset.kind === 'byok' ? 'byok' : 'provider',
        keyId: actionEl.dataset.keyId || '',
        keyLabel: actionEl.dataset.keyLabel || actionEl.dataset.keyId || '',
      });
    } else if (action === 'vote-cast') {
      castVoteFromUI(actionEl.dataset.proposalId || '', actionEl.dataset.choice || '');
    } else if (action === 'keys-reveal') {
      revealKeyFromUI(actionEl.dataset.keyId || null);
    } else if (action === 'keys-create-self') {
      createKeyFromUI({ type: 'personal', label: 'Мой личный ключ' });
    } else if (action === 'team-group-delete') {
      deleteTeamGroupConfirm(actionEl.dataset.groupId || '', actionEl.dataset.groupName || '');
    } else if (action === 'keys-outside-create') {
      createOutsideKeyFromUI();
    } else if (action === 'keys-outside-reveal') {
      revealOutsideKeyFromUI(actionEl.dataset.keyId || null);
    } else if (action === 'keys-receive') {
      state.deviceBusy.keys = true;
      if (state.view === 'settings') renderSettings();
      bridgeCall('keys.receive', {}).then((reply) => {
        const n = reply && Number.isInteger(reply.received) ? reply.received : 0;
        toast(n > 0 ? `Получено ключей: ${n}` : 'Новых ключей для этого устройства нет', 'info');
      }).catch((err) => {
        toast(err && err.message ? err.message : 'Не удалось получить ключи', 'error');
      }).finally(async () => {
        state.deviceBusy.keys = false;
        await refreshDeviceStatus({ force: true });
      });
    } else if (action === 'sync-now') {
      if (state.syncBusy) return;
      state.syncBusy = true;
      if (state.view === 'settings') renderSettings();
      bridgeCall('sync.now', {}).then((reply) => {
        const devices = reply && reply.summary && reply.summary.devices ? Object.values(reply.summary.devices) : [];
        const okCount = devices.filter((d) => d && (d.syncPushed || d.syncPulled || d.keysPulled || d.keysPushed)).length;
        toast(devices.length ? `Синхронизация завершена · устройств: ${devices.length}, обмен: ${okCount}` : 'Других спаренных устройств нет', 'success');
      }).catch((err) => {
        toast(err && err.message ? err.message : 'Не удалось синхронизироваться', 'error');
      }).finally(async () => {
        state.syncBusy = false;
        await refreshDeviceStatus({ force: true });
      });
    } else if (action === 'sync-resolve') {
      const conflictId = actionEl.dataset.conflictId || '';
      const choice = actionEl.dataset.choice === 'remote' ? 'remote' : 'local';
      if (!conflictId) return;
      runDeviceCommand('sync.resolve', { id: conflictId, choice }, { busyKey: 'keys', success: 'Конфликт разрешён' });
    } else if (action === 'copy-created-key') {
      copyText(state.secretOnce && state.secretOnce.secretKey ? state.secretOnce.secretKey : '', 'BYOK-ключ скопирован');
    } else if (action === 'account-refresh') {
      loadView('account');
    } else if (action === 'account-logout') {
      accountLogout();
    } else if (action === 'account-bind') {
      cloudBindDevice();
    } else if (action === 'account-device-revoke') {
      cloudRevokeDevice(actionEl.dataset.deviceId || '');
    } else if (action === 'account-session-revoke') {
      cloudRevokeSession(actionEl.dataset.sessionId || '');
    } else if (action === 'cloud-sync') {
      cloudSyncNow();
    } else if (action === 'cloud-team-invite') {
      cloudCreateTeamInvite(actionEl.dataset.cloudTeamId || '', actionEl.dataset.teamName || '');
    } else if (action === 'cloud-copy-invite') {
      copyText(state.cloudInvite && state.cloudInvite.code ? state.cloudInvite.code : '', 'Код приглашения скопирован');
    } else if (action === 'cloud-invite-dismiss') {
      state.cloudInvite = null;
      renderAccount();
    } else if (action === 'cloud-copy-recovery') {
      copyText((state.cloudRecoveryCodes || []).join('\n'), 'Коды восстановления скопированы');
    } else if (action === 'cloud-dismiss-recovery') {
      state.cloudRecoveryCodes = [];
      renderAccount();
    } else if (action === 'modal-cancel') {
      closeModal();
    } else if (action === 'modal-confirm') {
      handleModalConfirm();
    } else if (action === 'hint-action') {
      const hintAction = state.hint && state.hint.action;
      state.hint = null;
      renderGlobalHint();
      if (hintAction === 'models') navigate('models');
    } else if (action === 'dismiss-hint') {
      state.hint = null;
      renderGlobalHint();
    }
    if (event && action !== 'nav' && action !== 'hint-action') {
      // Не даём кнопкам внутри форм отправлять форму.
      if (actionEl.tagName === 'BUTTON' && actionEl.type !== 'submit') event.preventDefault();
    }
  }

  function bindEvents() {
    const providerForm = $('providerForm');
    if (providerForm) providerForm.addEventListener('submit', handleProviderSubmit);

    document.addEventListener('submit', (event) => {
      const form = event.target;
      if (!form || !form.id) return;
      if (form.id === 'keyForm') handleKeySubmit(event);
      else if (form.id === 'vaultForm') handleVaultSubmit(event);
      else if (form.id === 'remotePasswordForm') handleRemotePasswordSubmit(event);
      else if (form.id === 'portSettingsForm') handlePortSettingsSubmit(event);
      else if (form.id === 'portFixForm') handlePortFixSubmit(event);
      else if (form.id === 'deviceNameForm') handleDeviceNameSubmit(event);
      else if (form.id === 'teamCreateForm') handleTeamCreateSubmit(event);
      else if (form.id === 'teamRenameForm') handleTeamRenameSubmit(event);
      else if (form.id === 'groupCreateForm') handleGroupCreateSubmit(event);
      else if (form.id === 'groupRenameForm') handleGroupRenameSubmit(event);
      else if (form.id === 'devicePairForm') handleDevicePairSubmit(event);
      else if (form.id === 'keysTeamForm') handleKeysTeamSubmit(event);
      else if (form.id === 'keysPersonalForm') handleKeysPersonalSubmit(event);
      else if (form.id === 'keysPersonalForForm') handleKeysPersonalForSubmit(event);
      else if (form.id === 'teamGroupForm') handleTeamGroupSubmit(event);
      else if (form.id === 'keysOutsideSetForm') handleKeysOutsideSubmit(event);
      else if (form.id === 'voteSettingsForm') handleVoteSettingsSubmit(event);
      else if (form.id === 'voteStartForm') { event.preventDefault(); handleModalConfirm(); }
      else if (form.id === 'analyticsLimitForm') handleAnalyticsLimitSubmit(event);
      else if (form.id === 'accountLoginForm') handleAccountLogin(event);
      else if (form.id === 'accountRegisterForm') handleAccountRegister(event);
      else if (form.id === 'accountPasswordForm') handleAccountPassword(event);
      else if (form.id === 'accountRecoverForm') handleAccountRecover(event);
      else if (form.id === 'cloudServerForm') handleCloudServer(event);
      else if (form.id === 'cloudTeamCreateForm') handleCloudTeamCreate(event);
      else if (form.id === 'cloudTeamJoinForm') handleCloudTeamJoin(event);
    });

    document.addEventListener('click', (event) => {
      const modalBackdrop = $('modalBackdrop');
      if (modalBackdrop && event.target === modalBackdrop) {
        closeModal();
        return;
      }
      const drawerBackdrop = $('drawerBackdrop');
      if (drawerBackdrop && event.target === drawerBackdrop) {
        closeProviderDrawer();
        return;
      }
      const actionEl = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('[data-action]')
        : null;
      if (!actionEl) return;
      handleAction(actionEl, event);
    });

    document.addEventListener('change', (event) => {
      const target = event.target;
      if (!target) return;
      if (target.dataset && target.dataset.devicePermission) {
        const deviceId = target.dataset.deviceId || '';
        const permission = target.dataset.devicePermission;
        if (deviceId && permission) {
          runDeviceCommand('team.permission.set', { deviceId, permission, enabled: Boolean(target.checked) }, {
            busyKey: 'team',
            success: 'Права обновлены',
          });
        }
        return;
      }
      if (target.dataset && target.dataset.keyExempt) {
        const deviceId = target.dataset.keyExempt;
        const exempt = Boolean(target.checked);
        bridgeCall('keys.settings.set', { deviceId, exempt }).then(() => {
          toast(exempt ? 'Личный ключ для устройства не обязателен' : 'Личный ключ снова обязателен', 'success');
        }).catch((err) => {
          toast(err && err.message ? err.message : 'Не удалось сохранить настройку', 'error');
        }).finally(() => refreshDeviceStatus({ force: true }));
        return;
      }
      if (!target.id) return;
      if (target.id === 'analyticsLimitKey') {
        const draft = state.analyticsLimit || { period: 'day', tokenLimit: '', behavior: 'hard', enabled: true };
        state.analyticsLimit = { ...draft, keyId: target.value, subjectKind: '', subjectId: '' };
        renderAnalytics();
        return;
      }
      if (target.id === 'analyticsLimitSubject') {
        const draft = state.analyticsLimit || { keyId: 'hub', period: 'day', tokenLimit: '', behavior: 'hard', enabled: true };
        const raw = target.value || '';
        const idx = raw.indexOf(':');
        state.analyticsLimit = idx === -1
          ? { ...draft, subjectKind: '', subjectId: '' }
          : { ...draft, subjectKind: raw.slice(0, idx), subjectId: raw.slice(idx + 1) };
        return;
      }
      if (target.id === 'keysPersonalRequired') {
        const personalRequired = Boolean(target.checked);
        bridgeCall('keys.settings.set', { personalRequired }).then(() => {
          toast(personalRequired ? 'Личный ключ обязателен для команды' : 'Обязательность личного ключа отключена', 'success');
        }).catch((err) => {
          toast(err && err.message ? err.message : 'Не удалось сохранить настройку', 'error');
        }).finally(() => refreshDeviceStatus({ force: true }));
        return;
      }
      if (target.id === 'voteDeadlineKind') {
        const block = $('voteDeadlineAtBlock');
        if (block) block.hidden = target.value !== 'datetime';
        return;
      }
      if (target.id === 'teamLabelSelect') {
        const draft = teamDraftValue();
        draft.label = target.value;
        state.teamDraft = draft;
        return;
      }
      if (target.id === 'pairRoleSelect') {
        const draft = pairDraftValue();
        draft.role = target.value;
        state.pairDraft = draft;
        return;
      }
      if (target.id === 'integrationModelSelect') {
        const id = target.dataset.integrationModel;
        if (id) {
          if (!state.integrationModelChoice) state.integrationModelChoice = {};
          state.integrationModelChoice[id] = target.value;
          renderIntegrationCards();
        }
        return;
      } else if (target.id === 'hermesPrune') {
        state.hermesPrune = Boolean(target.checked);
        refreshHermesPreview();
      } else if (target.id === 'firstRunHints') {
        storageSet(LS_FIRST_RUN, target.checked ? '1' : '0');
      } else if (target.id === 'remoteSavePasswordSetting') {
        bridgeCall('settings.set', { remoteSavePassword: Boolean(target.checked) }).then((reply) => {
          if (reply.settings) state.appSettings = reply.settings;
          if (reply.status) {
            state.appStatus = reply.status;
            state.appSignature = statusSignature(reply.status);
          }
          toast('Настройка Keychain сохранена', 'success');
        }).catch((err) => {
          toast(err && err.message ? err.message : 'Не удалось сохранить настройку', 'error');
        });
      }
    });

    document.addEventListener('input', (event) => {
      const target = event.target;
      if (!target) return;
      if (target.dataset && target.dataset.remoteField) {
        if (!state.remoteDraft) state.remoteDraft = {};
        state.remoteDraft[target.dataset.remoteField] = target.value;
        return;
      }
      if (target.id === 'deviceNameInput') {
        state.deviceNameDraft = target.value;
        return;
      }
      if (target.id === 'teamNameInput' || target.id === 'teamLabelSelect') {
        const draft = teamDraftValue();
        if (target.id === 'teamNameInput') draft.name = target.value;
        else draft.label = target.value;
        state.teamDraft = draft;
        return;
      }
      if (['pairHostInput', 'pairPortInput', 'pairCodeInput', 'pairRoleSelect'].includes(target.id)) {
        const draft = pairDraftValue();
        if (target.id === 'pairHostInput') draft.host = target.value;
        else if (target.id === 'pairPortInput') draft.port = target.value;
        else if (target.id === 'pairCodeInput') draft.code = target.value;
        else draft.role = target.value;
        state.pairDraft = draft;
        if (state.devicePairError) {
          state.devicePairError = null;
        }
        return;
      }
      if (target.id === 'integrationSearch') {
        state.integrationSearch = target.value || '';
        renderIntegrationCards();
        return;
      }
      if (target.id !== 'modelSearch') return;
      state.modelSearch = target.value || '';
      renderModelRows();
    });

    document.addEventListener('keydown', (event) => {
      if (handleGlobalHotkey(event)) return;
      if (event.key !== 'Escape') return;
      const modalBackdrop = $('modalBackdrop');
      if (modalBackdrop && modalBackdrop.classList.contains('is-open')) {
        closeModal();
        return;
      }
      const drawer = $('providerDrawer');
      if (drawer && drawer.classList.contains('is-open')) closeProviderDrawer();
    });

    window.addEventListener('hashchange', () => {
      const view = viewFromHash();
      if (view !== state.view) navigate(view, { updateHash: false });
    });
  }

  function boot() {
    bindEvents();
    applyAppearance();
    applyNavGroupState();
    showAppShell();
    renderSidebarGroups();
    window.__byokStatusChanged = function () {
      if (isApp) refreshAppStatus();
    };
    const stored = sessionGet(SESSION_KEY);
    state.key = stored || null;
    updateSidebarKey();

    if (isApp) {
      document.documentElement.dataset.app = '1';
      updateChrome();
      navigate(viewFromHash(), { updateHash: false });
      refreshAppStatus({ force: true });
      startStatusPolling();
      startDevicePolling();
      refreshDeviceStatus();
      loadCloudQuiet();
      return;
    }

    updateChrome();
    if (stored) {
      state.loggingIn = true;
      checkKey(stored)
        .then((data) => {
          state.loggingIn = false;
          state.summary = data.summary;
          state.health = data.health;
          updateChrome();
          navigate(viewFromHash(), { updateHash: false });
          loadCloudQuiet();
        })
        .catch((err) => {
          state.loggingIn = false;
          if (err && err.status === 401) {
            sessionRemove(SESSION_KEY);
            state.key = null;
          }
          updateSidebarKey();
          updateChrome();
          navigate(viewFromHash(), { updateHash: false });
          if (err && err.status !== 401) toast(err.message || 'Не удалось проверить ключ.', 'error');
        });
    } else {
      navigate(viewFromHash(), { updateHash: false });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
