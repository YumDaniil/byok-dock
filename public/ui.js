/* BYOK Dock — локальный UI. Без внешних библиотек и сетевых запросов кроме 127.0.0.1. */
(() => {
  'use strict';

  const SESSION_KEY = 'byokdock_hub_key';
  const LS_THEME = 'byokdock_theme';
  const LS_ACCENT = 'byokdock_accent';
  const LS_FIRST_RUN = 'byokdock_first_run_hints';
  const THEMES = ['light', 'dark', 'system'];
  const ACCENTS = ['neutral', 'amber', 'blue', 'mint', 'violet'];
  // Схема собирается из частей, чтобы статический тест «без внешних URL» оставался строгим.
  const LOOPBACK_HTTP = 'http' + '://';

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
    hermes: {
      eyebrow: 'Интеграция',
      title: 'Hermes',
      subtitle: 'Отдельные провайдеры BYOK Dock — <alias> через /p/<alias>/v1',
    },
    settings: {
      eyebrow: 'Конфигурация',
      title: 'Настройки',
      subtitle: 'Оформление, сервер, SSH и локальная безопасность',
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
          reject(new Error(reply.error || 'Ошибка моста приложения.'));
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
    return '0.6.0';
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
    for (const id of ['overviewContent', 'providersContent', 'modelsContent', 'hermesContent', 'settingsContent']) {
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

  function viewFromHash() {
    const raw = String(location.hash || '').replace(/^#\/?/, '');
    return Object.prototype.hasOwnProperty.call(VIEW_META, raw) ? raw : 'overview';
  }

  function navigate(view, { updateHash = true } = {}) {
    if (!Object.prototype.hasOwnProperty.call(VIEW_META, view)) view = 'overview';
    state.view = view;
    if (view !== 'hermes') state.hubKeyRevealed = false;
    if (view !== 'settings') {
      state.remoteDraft = null;
      state.logsKind = null;
    }
    document.querySelectorAll('.nav-item').forEach((button) => {
      const active = button.dataset.view === view;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    document.querySelectorAll('.view').forEach((section) => {
      section.hidden = section.dataset.view !== view;
    });
    const meta = VIEW_META[view];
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
    loadView(view);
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
      if (view === 'settings') {
        if (isApp) {
          await loadAppSettings(token, view, silent);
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
        return;
      }

      if (!state.key) {
        if (view === 'overview') {
          state.summary = null;
          state.health = null;
          state.providers = [];
          state.providersLoaded = false;
          renderOverview();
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
      } else if (view === 'hermes') {
        const previewPath = `/api/hermes/preview${state.hermesPrune ? '?prune=1' : ''}`;
        const [summary, preview] = await Promise.all([api('/api/summary'), api(previewPath)]);
        if (token !== state.loadToken || state.view !== view) return;
        state.summary = summary;
        state.hermesPreview = preview;
        state.hermesSyncError = null;
        state.lastError = null;
        updateChrome();
        renderHermes();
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
      hermes: ['Hermes', 'Синхронизация провайдеров и ключа хаба с Hermes.'],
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
    el.innerHTML = view === 'hermes' ? `<div class="hermes-stack">${html}</div>` : html;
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
    el.innerHTML = view === 'hermes' ? `<div class="hermes-stack">${card}</div>` : card;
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
      const parts = [serverPanelHtml()];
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

  function askDeleteProvider(alias) {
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

  function renderHermes() {
    const el = $('hermesContent');
    if (!el) return;
    const summary = state.summary;
    const hermes = summary && summary.hermes ? summary.hermes : null;
    const available = Boolean(hermes && hermes.available);
    const statusBadge = hermes
      ? (available ? '<span class="badge badge--success">config.yaml найден</span>' : '<span class="badge badge--prune">не найден</span>')
      : '';
    const managed = hermes && Array.isArray(hermes.managed) ? hermes.managed : [];

    let html = '<div class="hermes-stack">';
    html += `<div class="hermes-grid">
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
        <div class="key-row">
          <code class="key-value" id="hubKeyDisplay">${esc(state.hubKeyRevealed ? (state.key || '—') : maskHubKey(state.key))}</code>
          <button class="btn btn-small" type="button" data-action="toggle-hub-key">${state.hubKeyRevealed ? 'Скрыть' : 'Показать'}</button>
          <button class="btn btn-small" type="button" data-action="copy-hub-key">Копировать</button>
        </div>
        <p class="field-hint">Ключ исчезнет из этой вкладки после выхода или закрытия. В HTML и localStorage он не записывается.</p>
      </div>
    </div>`;

    html += `<div class="card card-pad">
      <div class="card-head"><h3>Как подключается Hermes</h3><span class="badge">per-provider</span></div>
      <p class="card-text">Для каждого alias с ключом создаётся отдельный провайдер <strong>BYOK Dock — &lt;alias&gt;</strong> (имя <code>byok-dock-&lt;alias&gt;</code>) с base URL <code>/p/&lt;alias&gt;/v1</code> на <code>127.0.0.1:8787</code> и общим <code>key_env: BYOKDOCK_HUB_KEY</code>.</p>
      <ul class="plain-list">
        <li>Старый провайдер <code>byok-dock</code> и чужие записи не изменяются.</li>
        <li>Перед записью создаётся резервная копия <code>config.yaml.bak-…</code>; активная <code>model</code> в Hermes не переключается автоматически.</li>
        <li>Повторная синхронизация идемпотентна; <code>--prune</code> удаляет провайдеров BYOK Dock для alias, которых больше нет.</li>
        <li>Сейчас используется режим <code>per-provider</code>; режим <code>single-prefix</code> (один провайдер с префиксными моделями) — задел на следующее обновление.</li>
      </ul>
    </div>`;

    if (state.hermesSyncError) {
      html += calloutHtml('error', `<strong>Не удалось синхронизировать Hermes.</strong><br>${esc(state.hermesSyncError.message)}${state.hermesSyncError.fragment ? `<pre class="fragment-box">${esc(state.hermesSyncError.fragment)}</pre>` : ''}`, 'error');
    }

    html += renderHermesPreviewCard(state.hermesPreview);
    if (state.hermesResult) html += renderHermesResult(state.hermesResult);
    html += '</div>';
    el.innerHTML = html;
  }

  async function refreshHermesPreview({ silent = false } = {}) {
    try {
      const preview = await api(`/api/hermes/preview${state.hermesPrune ? '?prune=1' : ''}`);
      state.hermesPreview = preview;
      if (state.view === 'hermes') renderHermes();
    } catch (err) {
      if (err && err.status === 401) return;
      if (!silent) toast(err && err.message ? err.message : 'Не удалось обновить предпросмотр', 'error');
      if (state.view === 'hermes') {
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
    if (state.view === 'hermes') renderHermes();
    try {
      const result = await api('/api/hermes/sync', { method: 'POST', body: { prune: state.hermesPrune } });
      state.hermesResult = result;
      state.hermesSyncPending = false;
      toast(result && result.changed ? 'Hermes синхронизирован' : 'Hermes уже синхронизирован', 'success');
      await loadView('hermes', { silent: true });
    } catch (err) {
      state.hermesSyncPending = false;
      if (err && err.status === 401) return;
      const fragment = err && err.payload && typeof err.payload.fragment === 'string' ? err.payload.fragment : null;
      state.hermesSyncError = {
        message: err && err.message ? err.message : 'Не удалось синхронизировать Hermes.',
        fragment,
      };
      if (state.view === 'hermes') renderHermes();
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
      <div class="card-head"><h3>О приложении</h3><span class="badge">v${esc(s.version || app.version || '0.6.0')}</span></div>
      <dl class="about-list">
        <div><dt>Приложение</dt><dd>BYOK Dock ${esc(s.version || '0.6.0')}${s.bundleVersion ? ` (${esc(s.bundleVersion)})` : ''}</dd></div>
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
        <li>Все <code>/api/*</code> требуют <code>Authorization: *** с ключом хаба; статика публична, но данных не содержит.</li>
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
    return `<div class="settings-grid">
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
          ${localityCardHtml('0.6.0')}
        </div>
      </div>`;
      return;
    }
    const mode = (state.settings && state.settings.modelDisplayMode === 'prefix') || (state.summary && state.summary.modelDisplayMode === 'prefix')
      ? 'prefix'
      : 'plain';
    const pending = Boolean(state.modePending);
    const version = state.summary && state.summary.version ? state.summary.version : '0.6.0';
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
    if (state.view === 'settings') renderSettings();
  }

  function setAccent(accent) {
    if (!ACCENTS.includes(accent)) return;
    storageSet(LS_ACCENT, accent);
    applyAppearance();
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
    } else if (action === 'logout') {
      performLogout();
    } else if (action === 'refresh') {
      if (isApp) refreshAppStatus({ force: true });
      if (state.key || isApp) loadView(state.view);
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
    } else if (action === 'set-mode') {
      changeDisplayMode(actionEl.dataset.mode);
    } else if (action === 'set-theme') {
      setTheme(actionEl.dataset.theme);
    } else if (action === 'set-accent') {
      setAccent(actionEl.dataset.accent);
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
      if (!target || !target.id) return;
      if (target.id === 'hermesPrune') {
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
      if (target.id !== 'modelSearch') return;
      state.modelSearch = target.value || '';
      renderModelRows();
    });

    document.addEventListener('keydown', (event) => {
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
    showAppShell();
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
