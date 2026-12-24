/* BYOK Dock — локальный UI. Без внешних библиотек и сетевых запросов кроме 127.0.0.1. */
(() => {
  'use strict';

  const SESSION_KEY = 'byokdock_hub_key';
  const LS_THEME = 'byokdock_theme';
  const LS_ACCENT = 'byokdock_accent';
  const LS_FIRST_RUN = 'byokdock_first_run_hints';
  const THEMES = ['light', 'dark', 'system'];
  const ACCENTS = ['neutral', 'amber', 'blue', 'mint', 'violet'];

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
      subtitle: 'Оформление, формат моделей и локальная безопасность',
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

  async function fetchHealth() {
    try {
      const response = await fetch('/health', { cache: 'no-store' });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async function checkKey(key) {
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

  async function api(path, { method = 'GET', body } = {}) {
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
  /* Вход / выход                                                       */
  /* ------------------------------------------------------------------ */

  function setLoginChecking(checking) {
    const button = $('loginBtn');
    const input = $('loginKey');
    if (button) {
      button.disabled = checking;
      button.textContent = checking ? 'Проверяем…' : 'Войти';
    }
    if (input) input.disabled = checking;
  }

  function showLogin(message = '', { checking = false } = {}) {
    const screen = $('loginScreen');
    const app = $('app');
    if (screen) screen.hidden = false;
    if (app) app.hidden = true;
    const error = $('loginError');
    if (error) {
      if (message) {
        error.textContent = message;
        error.hidden = false;
      } else {
        error.textContent = '';
        error.hidden = true;
      }
    }
    setLoginChecking(checking);
    if (!checking) {
      setTimeout(() => {
        const input = $('loginKey');
        if (input && screen && !screen.hidden) input.focus();
      }, 30);
    }
  }

  function updateChrome() {
    const version = state.summary && state.summary.version ? state.summary.version : '0.2.0';
    const online = Boolean(state.summary) || Boolean(state.health && state.health.ok);
    const dots = [$('topDot'), $('sidebarDot')];
    for (const dot of dots) {
      if (!dot) continue;
      dot.classList.toggle('is-online', online);
      dot.classList.toggle('is-offline', !online);
    }
    const topText = $('topStatusText');
    if (topText) topText.textContent = online ? `Шлюз работает · v${version}` : 'Шлюз недоступен';
    const sideText = $('sidebarStatus');
    if (sideText) sideText.textContent = online ? 'Шлюз работает' : 'Шлюз недоступен';
    const sideVersion = $('sidebarVersion');
    if (sideVersion) sideVersion.textContent = `v${version} · 127.0.0.1`;
  }

  function clearDynamicContent() {
    for (const id of ['overviewContent', 'providersContent', 'modelsContent', 'hermesContent', 'settingsContent']) {
      const el = $(id);
      if (el) el.innerHTML = '';
    }
  }

  function resetState() {
    state.key = null;
    state.view = 'overview';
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
    clearDynamicContent();
    renderGlobalHint();
    closeProviderDrawer();
    closeModal();
  }

  function performLogout(message = '') {
    sessionRemove(SESSION_KEY);
    state.loggingIn = false;
    resetState();
    const input = $('loginKey');
    if (input) input.value = '';
    showLogin(message);
  }

  function handleUnauthorized() {
    if (!state.key && !state.loggingIn) return;
    performLogout('Сессия истекла или ключ больше не подходит. Введите ключ хаба снова.');
  }

  function completeLogin(key, data) {
    state.key = key;
    state.loggingIn = false;
    sessionSet(SESSION_KEY, key);
    state.summary = data.summary;
    state.health = data.health;
    state.lastError = null;
    setLoginChecking(false);
    const error = $('loginError');
    if (error) error.hidden = true;
    const login = $('loginScreen');
    const app = $('app');
    if (login) login.hidden = true;
    if (app) app.hidden = false;
    updateChrome();
    renderGlobalHint();
    const initialView = viewFromHash();
    navigate(initialView, { updateHash: false });
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    if (state.loggingIn) return;
    const input = $('loginKey');
    const error = $('loginError');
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
    setLoginChecking(true);
    try {
      const data = await checkKey(key);
      completeLogin(key, data);
    } catch (err) {
      state.loggingIn = false;
      setLoginChecking(false);
      if (error) {
        error.textContent = err && err.message ? err.message : 'Не удалось войти.';
        error.hidden = false;
      }
      if (input) {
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

  async function loadView(view, { silent = false } = {}) {
    const token = ++state.loadToken;
    const refreshButton = document.querySelector('[data-action="refresh"]');
    if (refreshButton) refreshButton.classList.add('is-busy');
    try {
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
      } else if (view === 'settings') {
        const [settings, summary] = await Promise.all([api('/api/settings'), api('/api/summary')]);
        if (token !== state.loadToken || state.view !== view) return;
        state.settings = { ...(state.settings || {}), ...(settings || {}) };
        state.summary = summary;
        state.lastError = null;
        updateChrome();
        renderSettings();
      }
    } catch (err) {
      if (token !== state.loadToken || state.view !== view) return;
      if (err && err.status === 401) return;
      const message = err && err.message ? err.message : 'Не удалось загрузить данные.';
      state.lastError = message;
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
    if (!state.summary) {
      renderOverviewError(state.lastError || 'Нет данных от шлюза.');
      return;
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

    el.innerHTML = `<div class="overview-stack">${parts.join('')}</div>`;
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

  function renderSettings() {
    const el = $('settingsContent');
    if (!el) return;
    const themePref = getThemePref();
    const accentPref = getAccentPref();
    const mode = (state.settings && state.settings.modelDisplayMode === 'prefix') || (state.summary && state.summary.modelDisplayMode === 'prefix')
      ? 'prefix'
      : 'plain';
    const pending = Boolean(state.modePending);
    const version = state.summary && state.summary.version ? state.summary.version : '0.2.0';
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
    const modeButtons = `
      <button type="button" class="${mode === 'plain' ? 'is-active' : ''}" data-action="set-mode" data-mode="plain" aria-pressed="${mode === 'plain'}" ${pending ? 'disabled' : ''}>alias/model</button>
      <button type="button" class="${mode === 'prefix' ? 'is-active' : ''}" data-action="set-mode" data-mode="prefix" aria-pressed="${mode === 'prefix'}" ${pending ? 'disabled' : ''}>[провайдер] название</button>`;

    el.innerHTML = `<div class="settings-grid">
      <div class="settings-col">
        <div class="card card-pad">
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
        </div>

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
        <div class="card card-pad">
          <div class="card-head"><h3>Первый запуск</h3><span class="badge">localStorage</span></div>
          <label class="checkbox-row">
            <input type="checkbox" id="firstRunHints" ${firstRunHintsEnabled() ? 'checked' : ''}>
            <span>Показывать карточку «Добавьте первый API-ключ», когда провайдеров ещё нет.</span>
          </label>
          <p class="field-hint">Карточка открывает drawer добавления провайдера. После первого ключа появится подсказка выбрать <code>model</code>.</p>
        </div>

        <div class="card card-pad">
          <div class="card-head"><h3>Локальность и безопасность</h3><span class="badge badge--success">только 127.0.0.1</span></div>
          <ul class="plain-list">
            <li>Страница и API обслуживаются локальным <code>byokdock serve</code>; внешние CDN, шрифты и аналитика не используются.</li>
            <li>Ключ хаба хранится только в <code>sessionStorage</code> этой вкладки, не в URL и не в <code>localStorage</code>.</li>
            <li>API key провайдеров шифруются на сервере и в UI показываются только маской.</li>
            <li>Все <code>/api/*</code> требуют <code>Authorization: Bearer</code> с ключом хаба; статика публична, но данных не содержит.</li>
            <li>Парольная фраза и vault в UI не участвуют — управление идёт только ключом хаба.</li>
          </ul>
          <p class="settings-note">Версия BYOK Dock: <strong>${esc(version)}</strong>. Тема и акцент хранятся в <code>localStorage</code> как обычные настройки интерфейса.</p>
        </div>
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

  function handleAction(actionEl, event) {
    const action = actionEl.dataset.action;
    if (!action) return;
    if (action === 'nav') {
      navigate(actionEl.dataset.view);
    } else if (action === 'logout') {
      performLogout();
    } else if (action === 'refresh') {
      if (state.key) loadView(state.view);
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
    const loginForm = $('loginForm');
    if (loginForm) loginForm.addEventListener('submit', handleLoginSubmit);
    const providerForm = $('providerForm');
    if (providerForm) providerForm.addEventListener('submit', handleProviderSubmit);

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
      }
    });

    document.addEventListener('input', (event) => {
      const target = event.target;
      if (!target || target.id !== 'modelSearch') return;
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
      if (!state.key) return;
      const view = viewFromHash();
      if (view !== state.view) navigate(view, { updateHash: false });
    });
  }

  function boot() {
    bindEvents();
    applyAppearance();
    const stored = sessionGet(SESSION_KEY);
    if (!stored) {
      showLogin();
      return;
    }
    showLogin('', { checking: true });
    checkKey(stored)
      .then((data) => {
        completeLogin(stored, data);
      })
      .catch((err) => {
        sessionRemove(SESSION_KEY);
        state.loggingIn = false;
        const message = err && err.status === 401
          ? 'Сохранённый ключ больше не подходит. Введите ключ хаба снова.'
          : (err && err.message ? err.message : 'Не удалось проверить ключ.');
        showLogin(message);
      });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
