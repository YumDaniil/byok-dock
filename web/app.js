'use strict';

(() => {
  const SITE_DOMAIN = 'byokdock.ru';
  const hostname = location.hostname || '';
  const isByokDockSite = hostname === SITE_DOMAIN || hostname.endsWith('.' + SITE_DOMAIN);
  const API_BASE = isByokDockSite ? 'https://api.byokdock.ru/work-api' : '/work-api';
  const TOKEN_KEY = 'byok_web_token';
  const DEFAULT_SECTION = 'overview';
  const PAGE_TITLE = 'BYOK Dock - рабочая веб-версия';
  const SECTIONS = [
    { id: 'overview', label: 'Обзор' },
    { id: 'teams', label: 'Команды' },
    { id: 'keys', label: 'API-ключи' },
    { id: 'analytics', label: 'Аналитика' },
    { id: 'gateway', label: 'Облачный шлюз' },
    { id: 'settings', label: 'Настройки' },
  ];
  const SECTION_MAP = new Map(SECTIONS.map((section) => [section.id, section]));

  const STATUS_MESSAGES = {
    400: 'Запрос содержит ошибку.',
    401: 'Нужно войти в аккаунт.',
    403: 'Доступ запрещён.',
    404: 'Не найдено.',
    409: 'Действие конфликтует с текущим состоянием.',
    429: 'Слишком много попыток. Попробуйте позже.',
    500: 'Ошибка сервера. Попробуйте позже.',
    502: 'Сервер временно недоступен. Попробуйте позже.',
    503: 'Сервер временно недоступен. Попробуйте позже.',
  };

  const state = {
    view: 'loading',
    token: readStoredToken(),
    account: null,
    teams: [],
    section: DEFAULT_SECTION,
    authMode: 'login',
    invite: null,
    pending: new Set(),
    teamsRequest: 0,
    teamsLoading: false,
    keysTeamId: '',
    keysItems: [],
    keysLoading: false,
    keysRequest: 0,
    secret: null,
    secretReturnFocus: null,
    loggingOut: false,
    sessionId: 0,
    toastTimer: null,
  };

  const el = {};

  class ApiError extends Error {
    constructor(message, status, code) {
      super(message);
      this.name = 'ApiError';
      this.status = status || 0;
      this.code = code || '';
    }
  }

  /* ------------------------------------------------------------------------
     DOM
     ------------------------------------------------------------------------ */

  function collectElements() {
    const idMap = {
      skipLink: 'skip-link',
      viewLoading: 'view-loading',
      loadingSpinner: 'loading-spinner',
      loadingText: 'loading-text',
      loadingError: 'loading-error',
      loadingRetry: 'loading-retry',
      viewAuth: 'view-auth',
      authStatus: 'auth-status',
      authTabs: 'auth-tabs',
      loginTab: 'login-tab',
      registerTab: 'register-tab',
      loginPanel: 'login-panel',
      registerPanel: 'register-panel',
      loginTitle: 'login-title',
      registerTitle: 'register-title',
      loginForm: 'login-form',
      loginNick: 'login-nick',
      loginPassword: 'login-password',
      loginError: 'login-error',
      loginSubmit: 'login-submit',
      registerForm: 'register-form',
      registerNick: 'register-nick',
      registerPassword: 'register-password',
      registerPasswordConfirm: 'register-password-confirm',
      registerError: 'register-error',
      registerSubmit: 'register-submit',
      viewApp: 'view-app',
      headerNick: 'header-nick',
      headerAvatar: 'header-avatar',
      logoutButton: 'logout-button',
      main: 'main',
      overviewTitle: 'overview-title',
      overviewTeamsCount: 'overview-teams-count',
      overviewTeams: 'overview-teams',
      overviewEmpty: 'overview-empty',
      teamsTitle: 'teams-title',
      teamsStatus: 'teams-status',
      teamsError: 'teams-error',
      invitePanel: 'invite-panel',
      inviteTeamName: 'invite-team-name',
      inviteClose: 'invite-close',
      inviteCode: 'invite-code',
      inviteCopy: 'invite-copy',
      inviteExpiry: 'invite-expiry',
      createTeamForm: 'create-team-form',
      createTeamName: 'create-team-name',
      createTeamError: 'create-team-error',
      createTeamSubmit: 'create-team-submit',
      joinTeamForm: 'join-team-form',
      joinTeamCode: 'join-team-code',
      joinTeamError: 'join-team-error',
      joinTeamSubmit: 'join-team-submit',
      teamsCount: 'teams-count',
      teamsRefresh: 'teams-refresh',
      teamsListErrorBox: 'teams-list-error-box',
      teamsListError: 'teams-list-error',
      teamsRetry: 'teams-retry',
      teamsListLoading: 'teams-list-loading',
      teamsList: 'teams-list',
      teamsEmpty: 'teams-empty',
      keysStatus: 'keys-status',
      keysError: 'keys-error',
      keysNoTeam: 'keys-no-team',
      keysNoTeamTitle: 'keys-no-team-title',
      keysNoTeamText: 'keys-no-team-text',
      keysContent: 'keys-content',
      keysTeamSelect: 'keys-team-select',
      keysRefresh: 'keys-refresh',
      keysRoleNote: 'keys-role-note',
      keyCreateForm: 'key-create-form',
      keyLabel: 'key-label',
      keyCreateError: 'key-create-error',
      keyCreateSubmit: 'key-create-submit',
      keysCount: 'keys-count',
      keysListErrorBox: 'keys-list-error-box',
      keysListError: 'keys-list-error',
      keysRetry: 'keys-retry',
      keysLoading: 'keys-loading',
      keysList: 'keys-list',
      keysEmpty: 'keys-empty',
      keysEmptyText: 'keys-empty-text',
      settingsNick: 'settings-nick',
      settingsLogout: 'settings-logout',
      confirmDialog: 'confirm-dialog',
      confirmTitle: 'confirm-title',
      confirmText: 'confirm-text',
      confirmAccept: 'confirm-accept',
      secretDialog: 'secret-dialog',
      secretTitle: 'secret-title',
      secretKeyLabel: 'secret-key-label',
      secretNote: 'secret-note',
      secretValue: 'secret-value',
      secretCopy: 'secret-copy',
      secretClose: 'secret-close',
      secretError: 'secret-error',
      secretStatus: 'secret-status',
      toast: 'toast',
    };

    for (const [key, id] of Object.entries(idMap)) {
      const node = document.getElementById(id);
      if (!node) throw new Error('Не найден элемент интерфейса: ' + id);
      el[key] = node;
    }

    el.navLinks = Array.from(document.querySelectorAll('.nav-link[data-section]'));
    el.sections = Array.from(document.querySelectorAll('.section[data-section]'));
  }

  function setAuthStatus(message) {
    const text = typeof message === 'string' ? message.trim() : '';
    el.authStatus.textContent = text;
    el.authStatus.hidden = !text;
  }

  function showToast(message, kind) {
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) return;
    el.toast.textContent = text;
    el.toast.classList.toggle('is-error', kind === 'error');
    el.toast.hidden = false;
    if (state.toastTimer) window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => {
      el.toast.hidden = true;
      state.toastTimer = null;
    }, kind === 'error' ? 6000 : 4000);
  }

  function errMessage(error) {
    if (error instanceof ApiError && error.message) return error.message;
    return 'Не удалось выполнить действие. Попробуйте ещё раз.';
  }

  /* ------------------------------------------------------------------------
     API
     ------------------------------------------------------------------------ */

  function readStoredToken() {
    try {
      const raw = sessionStorage.getItem(TOKEN_KEY);
      return typeof raw === 'string' ? raw.trim() : '';
    } catch (_) {
      return '';
    }
  }

  function setToken(token) {
    const value = typeof token === 'string' ? token.trim() : '';
    state.token = value;
    try {
      if (value) sessionStorage.setItem(TOKEN_KEY, value);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch (_) {
      // Хранилище недоступно: токен останется только в памяти вкладки.
    }
  }

  function clearToken() {
    setToken('');
  }

  function storeTokenFromResponse(data) {
    const token = data && typeof data.token === 'string' ? data.token.trim() : '';
    if (!token) {
      throw new ApiError('Сервер не вернул токен сессии.', 0, 'bad_response');
    }
    setToken(token);
    return token;
  }

  async function request(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = { Accept: 'application/json' };

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    if (state.token) {
      headers.Authorization = 'Bearer ' + state.token;
    }

    let response;
    try {
      response = await fetch(API_BASE + path, {
        method,
        credentials: 'omit',
        headers,
        cache: 'no-store',
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    } catch (_) {
      throw new ApiError('Не удалось связаться с сервером. Проверьте соединение и попробуйте снова.', 0, 'network_error');
    }

    let text = '';
    try {
      text = await response.text();
    } catch (_) {
      throw new ApiError('Не удалось прочитать ответ сервера.', response.status, 'network_error');
    }

    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        data = null;
      }
    }

    if (!response.ok) {
      if (response.status === 401) {
        clearToken();
        if (!path.startsWith('/auth/') && state.view === 'app') handleAuthLost();
      }
      const serverError = data && data.error && typeof data.error === 'object' ? data.error : null;
      const message = serverError && typeof serverError.message === 'string' && serverError.message.trim()
        ? serverError.message.trim()
        : (STATUS_MESSAGES[response.status] || 'Не удалось выполнить запрос.');
      const code = serverError && typeof serverError.code === 'string' ? serverError.code : '';
      throw new ApiError(message, response.status, code);
    }

    if (data && data.ok === false) {
      const serverError = data.error && typeof data.error === 'object' ? data.error : null;
      const message = serverError && typeof serverError.message === 'string' && serverError.message.trim()
        ? serverError.message.trim()
        : 'Не удалось выполнить запрос.';
      const code = serverError && typeof serverError.code === 'string' ? serverError.code : '';
      throw new ApiError(message, response.status, code);
    }

    if (data === null) {
      throw new ApiError('Сервер вернул неожиданный ответ.', response.status, 'bad_response');
    }

    return data;
  }

  const api = {
    async login(nick, password) {
      const data = await request('/auth/login', { method: 'POST', body: { nick, password } });
      storeTokenFromResponse(data);
      return data;
    },
    async register(nick, password, passwordConfirm) {
      const data = await request('/auth/register', { method: 'POST', body: { nick, password, passwordConfirm } });
      storeTokenFromResponse(data);
      return data;
    },
    async logout() {
      const data = await request('/auth/logout', { method: 'POST' });
      clearToken();
      return data;
    },
    me() {
      return request('/me');
    },
    teams() {
      return request('/teams');
    },
    createTeam(name) {
      return request('/teams', { method: 'POST', body: { name } });
    },
    inviteTeam(teamId) {
      return request('/teams/invite', { method: 'POST', body: { teamId } });
    },
    joinTeam(code) {
      return request('/teams/join', { method: 'POST', body: { code } });
    },
    leaveTeam(teamId) {
      return request('/teams/leave', { method: 'POST', body: { teamId } });
    },
    teamKeys(teamId) {
      return request('/teams/' + encodeURIComponent(teamId) + '/keys?includeRevoked=1');
    },
    createTeamKey(teamId, label) {
      return request('/teams/' + encodeURIComponent(teamId) + '/keys', {
        method: 'POST',
        body: { label },
      });
    },
    revealTeamKey(teamId, keyId) {
      return request(
        '/teams/' + encodeURIComponent(teamId) + '/keys/' + encodeURIComponent(keyId) + '/reveal',
        { method: 'POST', body: {} }
      );
    },
    revokeTeamKey(teamId, keyId) {
      return request(
        '/teams/' + encodeURIComponent(teamId) + '/keys/' + encodeURIComponent(keyId) + '/revoke',
        { method: 'POST', body: {} }
      );
    },
  };

  /* ------------------------------------------------------------------------
     Данные аккаунта и команд
     ------------------------------------------------------------------------ */

  function teamIdOf(raw) {
    if (!raw || typeof raw !== 'object') return '';
    const candidates = [raw.id, raw.teamId];
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim()) return value;
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return '';
  }

  function normalizeTeam(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Без названия';
    const role = typeof raw.role === 'string' ? raw.role.trim() : '';
    return { id: teamIdOf(raw), name, role };
  }

  function normalizeTeams(rawTeams) {
    if (!Array.isArray(rawTeams)) return [];
    const result = [];
    const seen = new Set();
    for (const raw of rawTeams) {
      const team = normalizeTeam(raw);
      if (!team) continue;
      if (team.id) {
        if (seen.has(team.id)) continue;
        seen.add(team.id);
      }
      result.push(team);
    }
    return result;
  }

  function keyIdOf(raw) {
    if (!raw || typeof raw !== 'object') return '';
    const candidates = [raw.id, raw.keyId];
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return '';
  }

  function scalarText(value) {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
  }

  function normalizeKey(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = keyIdOf(raw);
    if (!id) return null;
    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : 'Без названия';
    return {
      id,
      label,
      createdBy: scalarText(raw.createdBy),
      createdAt: raw.createdAt === undefined ? null : raw.createdAt,
      revokedAt: raw.revokedAt === undefined ? null : raw.revokedAt,
    };
  }

  function normalizeKeys(rawKeys) {
    if (!Array.isArray(rawKeys)) return [];
    const result = [];
    const seen = new Set();
    for (const raw of rawKeys) {
      const key = normalizeKey(raw);
      if (!key) continue;
      if (seen.has(key.id)) continue;
      seen.add(key.id);
      result.push(key);
    }
    return result;
  }

  function isRevokedKey(key) {
    return !!key && key.revokedAt !== null && key.revokedAt !== undefined && key.revokedAt !== '';
  }

  function rawNick() {
    if (!state.account || typeof state.account !== 'object') return '';
    return typeof state.account.nick === 'string' ? state.account.nick.trim() : '';
  }

  function applyMe(data) {
    const payload = data && typeof data === 'object' ? data : {};
    state.account = payload.account && typeof payload.account === 'object' ? payload.account : {};
    state.teams = normalizeTeams(payload.teams);
    renderAccount();
    renderTeamsViews();
    renderKeysView();
  }

  /* ------------------------------------------------------------------------
     Отрисовка
     ------------------------------------------------------------------------ */

  function renderAccount() {
    const nick = rawNick();
    const displayNick = nick || 'Аккаунт';
    el.headerNick.textContent = displayNick;
    el.headerNick.title = displayNick;
    el.settingsNick.textContent = displayNick;
    el.overviewTitle.textContent = nick ? 'Здравствуйте, ' + nick : 'Здравствуйте';
    const first = Array.from(nick || 'B')[0] || 'B';
    el.headerAvatar.textContent = first.toUpperCase();
  }

  function makeTeamDot() {
    const dot = document.createElement('span');
    dot.className = 'team-dot';
    dot.setAttribute('aria-hidden', 'true');
    return dot;
  }

  function countText(count) {
    return count === 0 ? 'Пока нет команд' : 'Команд: ' + count;
  }

  function countTextKeys(count) {
    return count === 0 ? 'Ключей пока нет' : 'Ключей: ' + count;
  }

  function buildTeamRow(team) {
    const item = document.createElement('li');
    item.className = 'team-row';

    const isOwner = team.role === 'owner';
    const isMember = team.role === 'member';

    const main = document.createElement('div');
    main.className = 'team-row__main';
    main.append(makeTeamDot());

    const name = document.createElement('span');
    name.className = 'team-row__name';
    name.textContent = team.name;
    main.append(name);

    if (isOwner) {
      const role = document.createElement('span');
      role.className = 'team-role';
      role.textContent = 'Владелец';
      main.append(role);
    }

    const actions = document.createElement('div');
    actions.className = 'team-row__actions';

    if (!isMember) {
      const inviteButton = document.createElement('button');
      inviteButton.type = 'button';
      inviteButton.className = 'btn btn-quiet btn-sm';
      inviteButton.textContent = 'Пригласить';
      inviteButton.setAttribute('aria-label', 'Пригласить участника в команду ' + team.name);
      inviteButton.addEventListener('click', () => {
        inviteToTeam(team, inviteButton);
      });
      actions.append(inviteButton);
    }

    if (!isOwner) {
      const leaveButton = document.createElement('button');
      leaveButton.type = 'button';
      leaveButton.className = 'btn btn-danger btn-sm';
      leaveButton.textContent = 'Покинуть';
      leaveButton.setAttribute('aria-label', 'Покинуть команду ' + team.name);
      leaveButton.addEventListener('click', () => {
        leaveTeam(team, leaveButton);
      });
      actions.append(leaveButton);
    }

    item.append(main);
    if (actions.childElementCount > 0) item.append(actions);
    return item;
  }

  function formatExpiry(value) {
    if (value === null || value === undefined || value === '') return '';
    let date;
    if (typeof value === 'number' && Number.isFinite(value)) {
      date = new Date(value);
    } else if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return '';
      date = new Date(trimmed);
      if (Number.isNaN(date.getTime())) return trimmed;
    } else {
      return '';
    }
    if (Number.isNaN(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('ru-RU', {
        day: 'numeric',
        month: 'long',
        hour: '2-digit',
        minute: '2-digit',
      }).format(date);
    } catch (_) {
      return date.toLocaleString('ru-RU');
    }
  }

  function formatDateTime(value) {
    if (value === null || value === undefined || value === '') return '';
    let date;
    if (typeof value === 'number' && Number.isFinite(value)) {
      date = new Date(value < 1e12 ? value * 1000 : value);
    } else if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return '';
      date = new Date(trimmed);
      if (Number.isNaN(date.getTime())) return trimmed;
    } else {
      return '';
    }
    if (Number.isNaN(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('ru-RU', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(date);
    } catch (_) {
      return date.toLocaleString('ru-RU');
    }
  }

  function renderInvitePanel() {
    const invite = state.invite;
    if (!invite) {
      el.invitePanel.hidden = true;
      el.inviteTeamName.textContent = '';
      el.inviteCode.textContent = '';
      el.inviteExpiry.textContent = '';
      el.inviteExpiry.hidden = true;
      return;
    }

    el.inviteTeamName.textContent = 'Команда «' + invite.teamName + '»';
    el.inviteCode.textContent = invite.code;

    const expiry = formatExpiry(invite.expiresAt);
    if (expiry) {
      el.inviteExpiry.textContent = 'Код действует до: ' + expiry;
      el.inviteExpiry.hidden = false;
    } else {
      el.inviteExpiry.textContent = '';
      el.inviteExpiry.hidden = true;
    }

    el.invitePanel.hidden = false;
  }

  function renderTeamsViews() {
    const teams = state.teams;
    const count = teams.length;
    const loading = state.teamsLoading;
    const hasError = !el.teamsListErrorBox.hidden;

    el.overviewTeamsCount.textContent = countText(count);
    el.overviewTeams.replaceChildren();
    for (const team of teams) {
      const pill = document.createElement('li');
      pill.className = 'team-pill';
      pill.append(makeTeamDot());
      const name = document.createElement('span');
      name.className = 'team-pill__name';
      name.textContent = team.name;
      pill.append(name);
      el.overviewTeams.append(pill);
    }
    el.overviewTeams.hidden = count === 0;
    el.overviewEmpty.hidden = count !== 0;

    if (loading && count === 0) el.teamsCount.textContent = 'Загружаем...';
    else el.teamsCount.textContent = countText(count);

    el.teamsList.replaceChildren();
    for (const team of teams) el.teamsList.append(buildTeamRow(team));

    el.teamsList.hidden = count === 0;
    el.teamsEmpty.hidden = !(count === 0 && !loading && !hasError);
    el.teamsListLoading.hidden = !loading;

    renderInvitePanel();
  }

  function buildKeyRow(team, key) {
    const revoked = isRevokedKey(key);
    const item = document.createElement('li');
    item.className = 'key-card' + (revoked ? ' is-revoked' : '');

    const main = document.createElement('div');
    main.className = 'key-card__main';

    const head = document.createElement('div');
    head.className = 'key-card__head';

    const label = document.createElement('h3');
    label.className = 'key-card__label';
    label.textContent = key.label;
    head.append(label);

    const status = document.createElement('span');
    status.className = 'key-status ' + (revoked ? 'key-status--revoked' : 'key-status--active');
    status.textContent = revoked ? 'Отозван' : 'Активен';
    head.append(status);
    main.append(head);

    const metaParts = [];
    const createdText = formatDateTime(key.createdAt);
    if (createdText) metaParts.push('Создан: ' + createdText);
    if (key.createdBy) metaParts.push('Создал: ' + key.createdBy);
    if (revoked) {
      const revokedText = formatDateTime(key.revokedAt);
      metaParts.push(revokedText ? 'Отозван: ' + revokedText : 'Отозван');
    }

    if (metaParts.length > 0) {
      const meta = document.createElement('p');
      meta.className = 'key-card__meta';
      meta.textContent = metaParts.join(' · ');
      main.append(meta);
    }

    item.append(main);

    const actions = document.createElement('div');
    actions.className = 'key-card__actions';

    if (!revoked) {
      const showButton = document.createElement('button');
      showButton.type = 'button';
      showButton.className = 'btn btn-quiet btn-sm';
      showButton.textContent = 'Показать';
      showButton.setAttribute('aria-label', 'Показать секрет ключа «' + key.label + '»');
      showButton.addEventListener('click', () => {
        revealKey(team, key, { copy: false, button: showButton });
      });
      actions.append(showButton);

      const copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.className = 'btn btn-quiet btn-sm';
      copyButton.textContent = 'Скопировать';
      copyButton.setAttribute('aria-label', 'Скопировать ключ «' + key.label + '»');
      copyButton.addEventListener('click', () => {
        revealKey(team, key, { copy: true, button: copyButton });
      });
      actions.append(copyButton);
    }

    if (!revoked && team.role === 'owner') {
      const revokeButton = document.createElement('button');
      revokeButton.type = 'button';
      revokeButton.className = 'btn btn-danger btn-sm';
      revokeButton.textContent = 'Отозвать';
      revokeButton.setAttribute('aria-label', 'Отозвать ключ «' + key.label + '»');
      revokeButton.addEventListener('click', () => {
        revokeKey(team, key, revokeButton);
      });
      actions.append(revokeButton);
    }

    if (actions.childElementCount > 0) item.append(actions);
    return item;
  }

  function renderKeysView() {
    ensureKeysSelection();

    const selectable = state.teams.filter((team) => team.id);
    const hasTeams = selectable.length > 0;

    el.keysNoTeam.hidden = hasTeams;
    el.keysContent.hidden = !hasTeams;

    if (!hasTeams) {
      el.keysTeamSelect.replaceChildren();
      el.keysList.replaceChildren();
      el.keysList.hidden = true;
      el.keysEmpty.hidden = true;
      el.keysLoading.hidden = true;
      el.keysListErrorBox.hidden = true;
      el.keysListError.textContent = '';
      el.keysCount.textContent = 'Ключей пока нет';
      el.keysRefresh.disabled = true;
      el.keysRoleNote.textContent = '';
      el.keysRoleNote.hidden = true;
      el.keyCreateForm.hidden = true;
      if (state.teams.length > 0) {
        el.keysNoTeamTitle.textContent = 'Не удалось определить команду';
        el.keysNoTeamText.textContent = 'Список команд пришёл без идентификаторов. Обновите страницу или откройте раздел «Команды».';
      } else {
        el.keysNoTeamTitle.textContent = 'Команд пока нет';
        el.keysNoTeamText.textContent = 'Чтобы создать командный ключ, сначала создайте команду или вступите в неё по коду приглашения.';
      }
      return;
    }

    el.keysTeamSelect.replaceChildren();
    for (const team of selectable) {
      const option = document.createElement('option');
      option.value = team.id;
      let suffix = '';
      if (team.role === 'owner') suffix = ' — владелец';
      else if (team.role === 'member') suffix = ' — участник';
      option.textContent = team.name + suffix;
      el.keysTeamSelect.append(option);
    }
    el.keysTeamSelect.value = state.keysTeamId;

    const team = selectedKeysTeam();
    const isOwner = !!team && team.role === 'owner';
    const loading = state.keysLoading;
    const count = state.keysItems.length;

    el.keyCreateForm.hidden = !isOwner;
    el.keysRoleNote.hidden = isOwner || !team;
    el.keysRoleNote.textContent = !isOwner && team
      ? 'Создавать и отзывать командные ключи может только владелец команды. Показать и скопировать секрет может любой участник.'
      : '';

    el.keysRefresh.disabled = loading;
    el.keysList.setAttribute('aria-busy', loading ? 'true' : 'false');
    el.keysLoading.hidden = !loading;
    el.keysCount.textContent = loading && count === 0 ? 'Загружаем...' : countTextKeys(count);

    el.keysList.replaceChildren();
    if (team) {
      for (const key of state.keysItems) el.keysList.append(buildKeyRow(team, key));
    }
    const hasListError = !el.keysListErrorBox.hidden;
    el.keysList.hidden = count === 0;
    el.keysEmpty.hidden = !(count === 0 && !loading && !hasListError);
    el.keysEmptyText.textContent = isOwner
      ? 'Создайте первый командный ключ в форме выше — его секрет увидят все участники команды.'
      : 'В команде пока нет ключей. Создать ключ может владелец команды.';
  }

  /* ------------------------------------------------------------------------
     Представления и маршрутизация
     ------------------------------------------------------------------------ */

  function showView(name) {
    state.view = name;
    el.viewLoading.hidden = name !== 'loading';
    el.viewAuth.hidden = name !== 'auth';
    el.viewApp.hidden = name !== 'app';
  }

  function showLoading(text) {
    el.loadingText.textContent = text || 'Проверяем сессию...';
    el.loadingError.textContent = '';
    el.loadingError.hidden = true;
    el.loadingRetry.hidden = true;
    el.loadingRetry.disabled = false;
    el.loadingSpinner.hidden = false;
    document.title = PAGE_TITLE;
    showView('loading');
  }

  function showLoadingError(message) {
    el.loadingText.textContent = 'Не удалось открыть рабочую версию';
    el.loadingError.textContent = message;
    el.loadingError.hidden = false;
    el.loadingSpinner.hidden = true;
    el.loadingRetry.hidden = false;
    el.loadingRetry.disabled = false;
    document.title = PAGE_TITLE;
    showView('loading');
    el.loadingRetry.focus({ preventScroll: true });
  }

  function setAuthMode(mode, options = {}) {
    const next = mode === 'register' ? 'register' : 'login';
    const isLogin = next === 'login';
    state.authMode = next;

    el.loginTab.setAttribute('aria-selected', isLogin ? 'true' : 'false');
    el.registerTab.setAttribute('aria-selected', isLogin ? 'false' : 'true');
    el.loginTab.tabIndex = isLogin ? 0 : -1;
    el.registerTab.tabIndex = isLogin ? -1 : 0;
    el.loginPanel.hidden = !isLogin;
    el.registerPanel.hidden = isLogin;
    document.title = (isLogin ? 'Вход' : 'Регистрация') + ' - BYOK Dock';

    if (options.preserveStatus !== true) setAuthStatus('');
    clearFormError(el.loginError, [el.loginNick, el.loginPassword]);
    clearFormError(el.registerError, [el.registerNick, el.registerPassword, el.registerPasswordConfirm]);

    if (options.focusTab) {
      (isLogin ? el.loginTab : el.registerTab).focus();
    }
  }

  function showAuth(mode, message) {
    showView('auth');
    setAuthMode(mode === 'register' ? 'register' : 'login');
    setAuthStatus(message || '');
    const activeTab = state.authMode === 'login' ? el.loginTab : el.registerTab;
    activeTab.focus({ preventScroll: true });
  }

  function routeFromHash() {
    const raw = location.hash.replace(/^#\/?/, '').trim();
    if (!raw) return '';
    let decoded;
    try {
      decoded = decodeURIComponent(raw);
    } catch (_) {
      return '';
    }
    return SECTION_MAP.has(decoded) ? decoded : '';
  }

  function onEnterSection(id) {
    if (id === 'overview') {
      renderAccount();
      renderTeamsViews();
      return;
    }
    if (id === 'teams') {
      clearTeamsActionMessages();
      renderTeamsViews();
      refreshTeams();
      return;
    }
    if (id === 'keys') {
      clearKeysActionMessages();
      ensureKeysSelection();
      renderKeysView();
      if (selectedKeysTeam()) refreshKeys();
    }
  }

  function handleRoute(options = {}) {
    if (state.view !== 'app') return;

    const fromHash = routeFromHash();
    const id = fromHash || DEFAULT_SECTION;

    if (!fromHash) {
      history.replaceState(null, '', location.pathname + location.search + '#/' + DEFAULT_SECTION);
    }

    state.section = id;

    if (id !== 'keys') closeSecretDialog({ silent: true });

    for (const link of el.navLinks) {
      if (link.getAttribute('data-section') === id) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }

    for (const section of el.sections) {
      section.hidden = section.getAttribute('data-section') !== id;
    }

    const meta = SECTION_MAP.get(id);
    document.title = (meta ? meta.label : 'Обзор') + ' - BYOK Dock';

    if (options.scroll !== false) window.scrollTo({ top: 0, behavior: 'auto' });
    if (options.focus) el.main.focus({ preventScroll: true });

    onEnterSection(id);
  }

  function handleHashChange() {
    if (state.view !== 'app') return;
    handleRoute({ focus: true, scroll: true });
  }

  function handleNavClick(event) {
    const link = event.currentTarget;
    const id = link.getAttribute('data-section');
    if (!SECTION_MAP.has(id)) return;
    if (routeFromHash() === id) {
      event.preventDefault();
      if (state.view === 'app') {
        state.section = id;
        window.scrollTo({ top: 0, behavior: 'auto' });
        el.main.focus({ preventScroll: true });
      }
    }
  }

  function handleSkipLink(event) {
    event.preventDefault();
    if (state.view === 'app') {
      el.main.focus();
      return;
    }
    if (state.view === 'auth') {
      (state.authMode === 'login' ? el.loginTab : el.registerTab).focus();
    }
  }

  /* ------------------------------------------------------------------------
     Сессия и формы входа
     ------------------------------------------------------------------------ */

  function showFormError(errorEl, message, inputs, focusInput) {
    errorEl.textContent = message;
    errorEl.hidden = false;
    for (const input of inputs) {
      if (input) input.setAttribute('aria-invalid', 'true');
    }
    if (focusInput) focusInput.focus();
  }

  function clearFormError(errorEl, inputs) {
    errorEl.textContent = '';
    errorEl.hidden = true;
    for (const input of inputs) {
      if (input) input.removeAttribute('aria-invalid');
    }
  }

  function setButtonBusy(button, busy, label) {
    button.disabled = busy;
    button.textContent = label;
    if (busy) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
  }

  function clearAuthForms() {
    el.loginForm.reset();
    el.registerForm.reset();
    clearFormError(el.loginError, [el.loginNick, el.loginPassword]);
    clearFormError(el.registerError, [el.registerNick, el.registerPassword, el.registerPasswordConfirm]);
    el.loginForm.removeAttribute('aria-busy');
    el.registerForm.removeAttribute('aria-busy');
    setButtonBusy(el.loginSubmit, false, 'Войти');
    setButtonBusy(el.registerSubmit, false, 'Создать аккаунт');
    setAuthStatus('');
    state.pending.delete('login');
    state.pending.delete('register');
  }

  function clearTeamForms() {
    el.createTeamForm.reset();
    el.joinTeamForm.reset();
    clearFormError(el.createTeamError, [el.createTeamName]);
    clearFormError(el.joinTeamError, [el.joinTeamCode]);
    el.createTeamForm.removeAttribute('aria-busy');
    el.joinTeamForm.removeAttribute('aria-busy');
    setButtonBusy(el.createTeamSubmit, false, 'Создать команду');
    setButtonBusy(el.joinTeamSubmit, false, 'Вступить');
  }

  function clearTeamsActionMessages() {
    el.teamsStatus.textContent = '';
    el.teamsStatus.hidden = true;
    el.teamsError.textContent = '';
    el.teamsError.hidden = true;
    el.teamsListError.textContent = '';
    el.teamsListErrorBox.hidden = true;
    el.teamsRetry.disabled = false;
  }

  function setTeamsStatus(message) {
    el.teamsError.textContent = '';
    el.teamsError.hidden = true;
    el.teamsStatus.textContent = message;
    el.teamsStatus.hidden = false;
  }

  function showTeamsActionError(message) {
    el.teamsStatus.textContent = '';
    el.teamsStatus.hidden = true;
    el.teamsError.textContent = message;
    el.teamsError.hidden = false;
  }

  function resetSessionData() {
    state.sessionId += 1;
    state.teamsRequest += 1;
    state.keysRequest += 1;
    clearToken();
    state.account = null;
    state.teams = [];
    state.invite = null;
    state.section = DEFAULT_SECTION;
    state.teamsLoading = false;
    state.keysTeamId = '';
    state.keysItems = [];
    state.keysLoading = false;
    state.loggingOut = false;
    state.pending.clear();

    if (el.confirmDialog.open) el.confirmDialog.close('cancel');
    closeSecretDialog({ silent: true });
    if (state.toastTimer) {
      window.clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    el.toast.hidden = true;

    clearAuthForms();
    clearTeamForms();
    clearKeyForms();
    clearTeamsActionMessages();
    clearKeysActionMessages();
    el.teamsRefresh.disabled = false;
    el.teamsList.setAttribute('aria-busy', 'false');
    el.keysRefresh.disabled = false;
    el.keysList.setAttribute('aria-busy', 'false');

    renderAccount();
    renderTeamsViews();
    renderKeysView();
  }

  function enterApp() {
    state.teamsLoading = false;
    state.keysLoading = false;
    state.invite = null;
    state.loggingOut = false;
    clearAuthForms();
    clearTeamForms();
    clearKeyForms();
    clearTeamsActionMessages();
    clearKeysActionMessages();
    renderAccount();
    renderTeamsViews();
    renderKeysView();
    showView('app');
    handleRoute({ focus: true, scroll: true });
  }

  function handleAuthLost() {
    if (state.view !== 'app') return;
    resetSessionData();
    history.replaceState(null, '', location.pathname + location.search);
    showAuth('login', 'Сессия истекла. Войдите снова.');
  }

  async function start() {
    if (!state.token) {
      resetSessionData();
      showAuth('login', '');
      return;
    }
    showLoading('Проверяем сессию...');
    try {
      const data = await api.me();
      applyMe(data);
      enterApp();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        resetSessionData();
        showAuth('login', '');
        return;
      }
      showLoadingError(errMessage(error));
    }
  }

  async function completeAuth() {
    el.loginForm.reset();
    el.registerForm.reset();
    clearFormError(el.loginError, [el.loginNick, el.loginPassword]);
    clearFormError(el.registerError, [el.registerNick, el.registerPassword, el.registerPasswordConfirm]);
    setAuthStatus('');
    showLoading('Загружаем аккаунт...');

    try {
      const data = await api.me();
      applyMe(data);
      enterApp();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        resetSessionData();
        showAuth('login', 'Не удалось подтвердить сессию. Войдите снова.');
        return;
      }
      showLoadingError(errMessage(error));
    }
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    if (state.pending.has('login')) return;

    const nick = el.loginNick.value.trim();
    const password = el.loginPassword.value;
    const inputs = [el.loginNick, el.loginPassword];
    clearFormError(el.loginError, inputs);
    setAuthStatus('');

    if (!nick) {
      showFormError(el.loginError, 'Введите ник.', inputs, el.loginNick);
      return;
    }
    if (!password) {
      showFormError(el.loginError, 'Введите пароль.', inputs, el.loginPassword);
      return;
    }

    state.pending.add('login');
    el.loginForm.setAttribute('aria-busy', 'true');
    setButtonBusy(el.loginSubmit, true, 'Входим...');

    try {
      await api.login(nick, password);
      await completeAuth();
    } catch (error) {
      showFormError(el.loginError, errMessage(error), inputs, null);
    } finally {
      state.pending.delete('login');
      setButtonBusy(el.loginSubmit, false, 'Войти');
      el.loginForm.removeAttribute('aria-busy');
    }
  }

  async function handleRegisterSubmit(event) {
    event.preventDefault();
    if (state.pending.has('register')) return;

    const nick = el.registerNick.value.trim();
    const password = el.registerPassword.value;
    const passwordConfirm = el.registerPasswordConfirm.value;
    const inputs = [el.registerNick, el.registerPassword, el.registerPasswordConfirm];
    clearFormError(el.registerError, inputs);
    setAuthStatus('');

    if (!nick) {
      showFormError(el.registerError, 'Введите ник.', inputs, el.registerNick);
      return;
    }
    if (!password) {
      showFormError(el.registerError, 'Введите пароль.', inputs, el.registerPassword);
      return;
    }
    if (!passwordConfirm) {
      showFormError(el.registerError, 'Подтвердите пароль.', inputs, el.registerPasswordConfirm);
      return;
    }
    if (password !== passwordConfirm) {
      showFormError(el.registerError, 'Пароли не совпадают.', inputs, el.registerPasswordConfirm);
      return;
    }

    state.pending.add('register');
    el.registerForm.setAttribute('aria-busy', 'true');
    setButtonBusy(el.registerSubmit, true, 'Создаём...');

    try {
      await api.register(nick, password, passwordConfirm);
      await completeAuth();
    } catch (error) {
      showFormError(el.registerError, errMessage(error), inputs, null);
    } finally {
      state.pending.delete('register');
      setButtonBusy(el.registerSubmit, false, 'Создать аккаунт');
      el.registerForm.removeAttribute('aria-busy');
    }
  }

  function setLogoutBusy(busy) {
    el.logoutButton.disabled = busy;
    el.settingsLogout.disabled = busy;
    el.logoutButton.textContent = busy ? 'Выходим...' : 'Выйти';
    if (busy) {
      el.logoutButton.setAttribute('aria-busy', 'true');
      el.settingsLogout.setAttribute('aria-busy', 'true');
    } else {
      el.logoutButton.removeAttribute('aria-busy');
      el.settingsLogout.removeAttribute('aria-busy');
    }
  }

  function finishLogout(message) {
    resetSessionData();
    history.replaceState(null, '', location.pathname + location.search);
    showAuth('login', message || '');
  }

  async function handleLogout() {
    if (state.loggingOut) return;
    state.loggingOut = true;
    setLogoutBusy(true);

    try {
      await api.logout();
      finishLogout('Вы вышли из аккаунта.');
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        finishLogout('Сессия уже завершена.');
        return;
      }
      showToast(errMessage(error), 'error');
    } finally {
      state.loggingOut = false;
      setLogoutBusy(false);
    }
  }

  function handleTabKeys(event) {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();

    let next = state.authMode === 'login' ? 'register' : 'login';
    if (event.key === 'Home') next = 'login';
    if (event.key === 'End') next = 'register';
    setAuthMode(next, { focusTab: true });
  }

  function bindClearOnInput(input, errorEl, inputs) {
    input.addEventListener('input', () => {
      if (!errorEl.hidden) clearFormError(errorEl, inputs);
    });
  }

  /* ------------------------------------------------------------------------
     Команды
     ------------------------------------------------------------------------ */

  function setTeamsLoading(loading) {
    state.teamsLoading = loading;
    el.teamsRefresh.disabled = loading;
    el.teamsList.setAttribute('aria-busy', loading ? 'true' : 'false');
    if (loading) {
      el.teamsListErrorBox.hidden = true;
      el.teamsListError.textContent = '';
      el.teamsRetry.disabled = false;
    }
    renderTeamsViews();
  }

  function showTeamsListError(message) {
    state.teamsLoading = false;
    el.teamsRefresh.disabled = false;
    el.teamsList.setAttribute('aria-busy', 'false');
    el.teamsListError.textContent = message;
    el.teamsListErrorBox.hidden = false;
    el.teamsRetry.disabled = false;
    renderTeamsViews();
  }

  async function refreshTeams() {
    const requestId = ++state.teamsRequest;
    const sessionId = state.sessionId;
    setTeamsLoading(true);

    try {
      const data = await api.teams();
      if (requestId !== state.teamsRequest || sessionId !== state.sessionId) return;
      state.teams = normalizeTeams(data && data.teams);
      setTeamsLoading(false);
    } catch (error) {
      if (requestId !== state.teamsRequest || sessionId !== state.sessionId) return;
      if (error instanceof ApiError && error.status === 401) {
        handleAuthLost();
        return;
      }
      showTeamsListError(errMessage(error));
    }
  }

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  async function inviteToTeam(team, button) {
    if (!team.id) {
      clearTeamsActionMessages();
      showTeamsActionError('Не удалось определить команду. Обновите список и попробуйте снова.');
      return;
    }
    const key = 'invite:' + team.id;
    if (state.pending.has(key)) return;

    const sessionId = state.sessionId;
    state.pending.add(key);
    clearTeamsActionMessages();
    button.disabled = true;

    try {
      const data = await api.inviteTeam(team.id);
      if (sessionId !== state.sessionId || state.view !== 'app') return;

      const rawCode = data && (typeof data.code === 'string' || typeof data.code === 'number')
        ? String(data.code)
        : '';
      const code = rawCode.trim();
      if (!code) throw new ApiError('Сервер не вернул код приглашения.', 0, 'bad_response');

      state.invite = {
        teamId: team.id,
        teamName: team.name,
        code,
        expiresAt: data.expiresAt,
      };
      renderInvitePanel();
      setTeamsStatus('Код приглашения для команды «' + team.name + '» готов.');
      el.invitePanel.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'nearest',
      });
      el.inviteCopy.focus({ preventScroll: true });
    } catch (error) {
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (error instanceof ApiError && error.status === 401) {
        handleAuthLost();
        return;
      }
      showTeamsActionError(errMessage(error));
    } finally {
      state.pending.delete(key);
      if (button.isConnected) button.disabled = false;
    }
  }

  async function leaveTeam(team, button) {
    if (!team.id) {
      clearTeamsActionMessages();
      showTeamsActionError('Не удалось определить команду. Обновите список и попробуйте снова.');
      return;
    }
    const key = 'leave:' + team.id;
    if (state.pending.has(key)) return;

    clearTeamsActionMessages();
    const confirmed = await confirmAction(
      'Покинуть команду?',
      'Команда «' + team.name + '» исчезнет из вашего списка. Продолжить?',
      'Покинуть'
    );
    if (!confirmed || state.view !== 'app') return;
    if (state.pending.has(key)) return;

    const sessionId = state.sessionId;
    state.pending.add(key);
    button.disabled = true;

    try {
      await api.leaveTeam(team.id);
      if (sessionId !== state.sessionId || state.view !== 'app') return;

      state.teams = state.teams.filter((item) => item.id !== team.id);
      if (state.invite && state.invite.teamId === team.id) state.invite = null;
      setTeamsStatus('Вы вышли из команды «' + team.name + '».');
      renderTeamsViews();
      await refreshTeams();
    } catch (error) {
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (error instanceof ApiError && error.status === 401) {
        handleAuthLost();
        return;
      }
      showTeamsActionError(errMessage(error));
    } finally {
      state.pending.delete(key);
      if (button.isConnected) button.disabled = false;
    }
  }

  async function handleCreateTeam(event) {
    event.preventDefault();
    if (state.pending.has('create')) return;

    const name = el.createTeamName.value.trim();
    const inputs = [el.createTeamName];
    clearFormError(el.createTeamError, inputs);
    clearTeamsActionMessages();

    if (!name) {
      showFormError(el.createTeamError, 'Введите название команды.', inputs, el.createTeamName);
      return;
    }

    const sessionId = state.sessionId;
    state.pending.add('create');
    el.createTeamForm.setAttribute('aria-busy', 'true');
    setButtonBusy(el.createTeamSubmit, true, 'Создаём...');

    try {
      const data = await api.createTeam(name);
      if (sessionId !== state.sessionId || state.view !== 'app') return;

      const created = data && data.team ? normalizeTeam(data.team) : null;
      const createdName = created && created.name !== 'Без названия' ? created.name : name;
      el.createTeamForm.reset();
      clearFormError(el.createTeamError, inputs);
      setTeamsStatus('Команда «' + createdName + '» создана.');

      if (created && created.id && !state.teams.some((item) => item.id === created.id)) {
        state.teams = state.teams.concat([created]);
        renderTeamsViews();
      }

      await refreshTeams();
    } catch (error) {
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (error instanceof ApiError && error.status === 401) {
        handleAuthLost();
        return;
      }
      showFormError(el.createTeamError, errMessage(error), inputs, null);
    } finally {
      state.pending.delete('create');
      setButtonBusy(el.createTeamSubmit, false, 'Создать команду');
      el.createTeamForm.removeAttribute('aria-busy');
    }
  }

  async function handleJoinTeam(event) {
    event.preventDefault();
    if (state.pending.has('join')) return;

    const code = el.joinTeamCode.value.trim();
    const inputs = [el.joinTeamCode];
    clearFormError(el.joinTeamError, inputs);
    clearTeamsActionMessages();

    if (!code) {
      showFormError(el.joinTeamError, 'Введите код приглашения.', inputs, el.joinTeamCode);
      return;
    }

    const sessionId = state.sessionId;
    state.pending.add('join');
    el.joinTeamForm.setAttribute('aria-busy', 'true');
    setButtonBusy(el.joinTeamSubmit, true, 'Вступаем...');

    try {
      const data = await api.joinTeam(code);
      if (sessionId !== state.sessionId || state.view !== 'app') return;

      const joined = data && data.team ? normalizeTeam(data.team) : null;
      const joinedName = joined && joined.name !== 'Без названия' ? joined.name : '';
      el.joinTeamForm.reset();
      clearFormError(el.joinTeamError, inputs);
      setTeamsStatus(joinedName ? 'Вы вступили в команду «' + joinedName + '».' : 'Вы вступили в команду.');

      if (joined && joined.id && !state.teams.some((item) => item.id === joined.id)) {
        state.teams = state.teams.concat([joined]);
        renderTeamsViews();
      }

      await refreshTeams();
    } catch (error) {
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (error instanceof ApiError && error.status === 401) {
        handleAuthLost();
        return;
      }
      showFormError(el.joinTeamError, errMessage(error), inputs, null);
    } finally {
      state.pending.delete('join');
      setButtonBusy(el.joinTeamSubmit, false, 'Вступить');
      el.joinTeamForm.removeAttribute('aria-busy');
    }
  }

  /* ------------------------------------------------------------------------
     Командные BYOK-ключи
     ------------------------------------------------------------------------ */

  function selectedKeysTeam() {
    return state.teams.find((team) => team.id && team.id === state.keysTeamId) || null;
  }

  function selectKeysTeam(teamId) {
    if (state.keysTeamId === teamId) return;
    state.keysTeamId = teamId;
    state.keysRequest += 1;
    state.keysItems = [];
    state.keysLoading = false;
    closeSecretDialog({ silent: true });
    clearKeysActionMessages();
    clearFormError(el.keyCreateError, [el.keyLabel]);
  }

  function ensureKeysSelection() {
    const selectable = state.teams.filter((team) => team.id);
    if (selectable.length === 0) {
      if (state.keysTeamId) selectKeysTeam('');
      return;
    }
    if (!selectable.some((team) => team.id === state.keysTeamId)) {
      selectKeysTeam(selectable[0].id);
    }
  }

  function clearKeysActionMessages() {
    el.keysStatus.textContent = '';
    el.keysStatus.hidden = true;
    el.keysError.textContent = '';
    el.keysError.hidden = true;
    el.keysListError.textContent = '';
    el.keysListErrorBox.hidden = true;
    el.keysRetry.disabled = false;
  }

  function setKeysStatus(message) {
    el.keysError.textContent = '';
    el.keysError.hidden = true;
    el.keysStatus.textContent = message;
    el.keysStatus.hidden = false;
  }

  function showKeysActionError(message) {
    el.keysStatus.textContent = '';
    el.keysStatus.hidden = true;
    el.keysError.textContent = message;
    el.keysError.hidden = false;
  }

  function clearKeyForms() {
    el.keyCreateForm.reset();
    clearFormError(el.keyCreateError, [el.keyLabel]);
    el.keyCreateForm.removeAttribute('aria-busy');
    setButtonBusy(el.keyCreateSubmit, false, 'Создать командный ключ');
    state.pending.delete('create-key');
  }

  async function refreshKeys() {
    const team = selectedKeysTeam();
    if (!team || !team.id) {
      state.keysLoading = false;
      renderKeysView();
      return;
    }

    const requestId = ++state.keysRequest;
    const sessionId = state.sessionId;
    state.keysLoading = true;
    el.keysListError.textContent = '';
    el.keysListErrorBox.hidden = true;
    el.keysRetry.disabled = false;
    renderKeysView();

    try {
      const data = await api.teamKeys(team.id);
      if (requestId !== state.keysRequest || sessionId !== state.sessionId) return;
      if (state.keysTeamId !== team.id) return;
      state.keysItems = normalizeKeys(data && data.keys);
      state.keysLoading = false;
      renderKeysView();
    } catch (error) {
      if (requestId !== state.keysRequest || sessionId !== state.sessionId) return;
      if (error instanceof ApiError && error.status === 401) {
        handleAuthLost();
        return;
      }
      state.keysLoading = false;
      el.keysListError.textContent = errMessage(error);
      el.keysListErrorBox.hidden = false;
      el.keysRetry.disabled = false;
      renderKeysView();
    }
  }

  async function revealKey(team, key, options) {
    if (!team || !team.id || !key || !key.id) {
      showKeysActionError('Не удалось определить ключ. Обновите список и попробуйте снова.');
      return;
    }
    const pendingKey = 'reveal:' + team.id + ':' + key.id;
    if (state.pending.has(pendingKey)) return;

    const sessionId = state.sessionId;
    const button = options && options.button ? options.button : null;
    const originalLabel = button ? button.textContent : '';
    const shouldCopy = !!(options && options.copy);

    state.pending.add(pendingKey);
    if (button) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = shouldCopy ? 'Копируем...' : 'Открываем...';
    }

    try {
      const data = await api.revealTeamKey(team.id, key.id);
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (state.keysTeamId !== team.id) return;

      const secretKey = data && typeof data.secretKey === 'string' ? data.secretKey.trim() : '';
      if (!secretKey) throw new ApiError('Сервер не вернул значение ключа.', 0, 'bad_response');

      openSecretDialog({
        title: 'Секрет ключа',
        keyLabel: key.label,
        secretKey,
        note: 'Секрет открыт по запросу. Закройте окно, когда скопируете ключ.',
        returnFocus: button,
      });

      if (shouldCopy) {
        const copied = await copyText(secretKey);
        if (!state.secret) return;
        if (copied) {
          setSecretStatus('Ключ скопирован в буфер обмена.');
        } else {
          setSecretError('Не удалось скопировать ключ автоматически. Выделите его и скопируйте вручную.');
        }
        el.secretCopy.focus({ preventScroll: true });
      }
    } catch (error) {
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (error instanceof ApiError && error.status === 401) {
        handleAuthLost();
        return;
      }
      showKeysActionError(errMessage(error));
    } finally {
      state.pending.delete(pendingKey);
      if (button && button.isConnected) {
        button.disabled = false;
        button.removeAttribute('aria-busy');
        button.textContent = originalLabel;
      }
    }
  }

  async function handleCreateKey(event) {
    event.preventDefault();
    if (state.pending.has('create-key')) return;

    const team = selectedKeysTeam();
    const label = el.keyLabel.value.trim();
    const inputs = [el.keyLabel];
    clearFormError(el.keyCreateError, inputs);
    clearKeysActionMessages();

    if (!team || !team.id) {
      showFormError(el.keyCreateError, 'Выберите команду.', inputs, null);
      return;
    }
    if (team.role !== 'owner') {
      showFormError(el.keyCreateError, 'Создавать командные ключи может только владелец команды.', inputs, null);
      return;
    }
    if (!label) {
      showFormError(el.keyCreateError, 'Введите название ключа.', inputs, el.keyLabel);
      return;
    }

    const teamId = team.id;
    const sessionId = state.sessionId;
    state.pending.add('create-key');
    el.keyCreateForm.setAttribute('aria-busy', 'true');
    setButtonBusy(el.keyCreateSubmit, true, 'Создаём...');

    try {
      const data = await api.createTeamKey(teamId, label);
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (state.keysTeamId !== teamId) return;

      const secretKey = data && typeof data.secretKey === 'string' ? data.secretKey.trim() : '';
      const createdKey = data && data.key ? normalizeKey(data.key) : null;
      const displayLabel = createdKey ? createdKey.label : label;

      el.keyCreateForm.reset();
      clearFormError(el.keyCreateError, inputs);

      if (createdKey && !state.keysItems.some((item) => item.id === createdKey.id)) {
        state.keysItems = state.keysItems.concat([createdKey]);
        renderKeysView();
      }

      if (secretKey) {
        openSecretDialog({
          title: 'Ключ создан',
          keyLabel: displayLabel,
          secretKey,
          note: 'Скопируйте секрет сейчас: при создании он показывается один раз. Позже ключ можно открыть кнопкой «Показать».',
          returnFocus: el.keyCreateSubmit,
        });
        setKeysStatus('Командный ключ «' + displayLabel + '» создан.');
      } else {
        showKeysActionError('Ключ создан, но сервер не вернул секрет. Обновите список и откройте ключ кнопкой «Показать».');
      }

      await refreshKeys();
    } catch (error) {
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (error instanceof ApiError && error.status === 401) {
        handleAuthLost();
        return;
      }
      showFormError(el.keyCreateError, errMessage(error), inputs, null);
    } finally {
      state.pending.delete('create-key');
      setButtonBusy(el.keyCreateSubmit, false, 'Создать командный ключ');
      el.keyCreateForm.removeAttribute('aria-busy');
    }
  }

  async function revokeKey(team, key, button) {
    if (!team || !team.id || !key || !key.id) {
      showKeysActionError('Не удалось определить ключ. Обновите список и попробуйте снова.');
      return;
    }
    if (team.role !== 'owner') {
      showKeysActionError('Отзывать командные ключи может только владелец команды.');
      return;
    }
    const pendingKey = 'revoke:' + team.id + ':' + key.id;
    if (state.pending.has(pendingKey)) return;

    clearKeysActionMessages();
    const confirmed = await confirmAction(
      'Отозвать ключ?',
      'Ключ «' + key.label + '» перестанет работать. Отменить отзыв нельзя.',
      'Отозвать'
    );
    if (!confirmed || state.view !== 'app' || state.section !== 'keys') return;
    if (state.keysTeamId !== team.id) return;
    if (state.pending.has(pendingKey)) return;

    const sessionId = state.sessionId;
    state.pending.add(pendingKey);
    if (button && button.isConnected) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
    }

    try {
      const data = await api.revokeTeamKey(team.id, key.id);
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (state.keysTeamId !== team.id) return;

      const updated = data && data.key ? normalizeKey(data.key) : null;
      if (updated) {
        state.keysItems = state.keysItems.map((item) => (item.id === key.id ? updated : item));
        renderKeysView();
      }
      setKeysStatus('Ключ «' + key.label + '» отозван.');
      await refreshKeys();
    } catch (error) {
      if (sessionId !== state.sessionId || state.view !== 'app') return;
      if (error instanceof ApiError && error.status === 401) {
        handleAuthLost();
        return;
      }
      showKeysActionError(errMessage(error));
    } finally {
      state.pending.delete(pendingKey);
      if (button && button.isConnected) {
        button.disabled = false;
        button.removeAttribute('aria-busy');
      }
    }
  }

  function clearSecretMessages() {
    el.secretError.textContent = '';
    el.secretError.hidden = true;
    el.secretStatus.textContent = '';
    el.secretStatus.hidden = true;
  }

  function setSecretStatus(message) {
    el.secretError.textContent = '';
    el.secretError.hidden = true;
    el.secretStatus.textContent = message;
    el.secretStatus.hidden = false;
  }

  function setSecretError(message) {
    el.secretStatus.textContent = '';
    el.secretStatus.hidden = true;
    el.secretError.textContent = message;
    el.secretError.hidden = false;
  }

  function clearSecretContents() {
    state.secret = null;
    el.secretValue.textContent = '';
    el.secretTitle.textContent = 'Секрет ключа';
    el.secretKeyLabel.textContent = '';
    el.secretKeyLabel.hidden = true;
    el.secretNote.textContent = '';
    el.secretNote.hidden = true;
    clearSecretMessages();
    el.secretCopy.disabled = false;
    el.secretCopy.textContent = 'Скопировать';
  }

  function openSecretDialog(options) {
    const secretKey = options && typeof options.secretKey === 'string' ? options.secretKey : '';
    if (!secretKey) return;

    state.secret = { secretKey };
    state.secretReturnFocus = options.returnFocus && options.returnFocus.isConnected
      ? options.returnFocus
      : null;

    el.secretTitle.textContent = options.title || 'Секрет ключа';
    const keyLabel = options.keyLabel ? 'Ключ «' + options.keyLabel + '»' : '';
    el.secretKeyLabel.textContent = keyLabel;
    el.secretKeyLabel.hidden = !keyLabel;
    const note = options.note || '';
    el.secretNote.textContent = note;
    el.secretNote.hidden = !note;
    el.secretValue.textContent = secretKey;
    clearSecretMessages();
    el.secretCopy.disabled = false;
    el.secretCopy.textContent = 'Скопировать';

    if (!el.secretDialog.open && !el.secretDialog.hasAttribute('open')) {
      if (typeof el.secretDialog.showModal === 'function') {
        el.secretDialog.showModal();
      } else {
        el.secretDialog.setAttribute('open', '');
        el.secretDialog.classList.add('is-fallback');
      }
    }

    el.secretCopy.focus({ preventScroll: true });
  }

  function closeSecretDialog(options = {}) {
    const dialog = el.secretDialog;
    const wasOpen = dialog.open || dialog.hasAttribute('open');
    const target = state.secretReturnFocus;
    state.secretReturnFocus = null;

    if (dialog.open) {
      if (typeof dialog.close === 'function') dialog.close('close');
      else dialog.removeAttribute('open');
    }
    dialog.classList.remove('is-fallback');
    clearSecretContents();

    if (!wasOpen) return;
    if (!options.silent && state.view === 'app' && target && target.isConnected && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  }

  async function handleCopySecret() {
    if (!state.secret || typeof state.secret.secretKey !== 'string' || !state.secret.secretKey) return;
    const copied = await copyText(state.secret.secretKey);
    if (!state.secret) return;
    if (copied) {
      setSecretStatus('Ключ скопирован в буфер обмена.');
    } else {
      setSecretError('Не удалось скопировать ключ. Выделите его и скопируйте вручную.');
      el.secretValue.focus({ preventScroll: true });
    }
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {
      // Переходим к запасному способу.
    }

    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'visually-hidden';
    document.body.appendChild(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch (_) {
      copied = false;
    }
    area.remove();
    return copied;
  }

  async function handleCopyInvite() {
    if (!state.invite) return;
    const copied = await copyText(state.invite.code);
    if (copied) {
      setTeamsStatus('Код приглашения скопирован.');
      return;
    }
    showToast('Не удалось скопировать код. Выделите его и скопируйте вручную.', 'error');
  }

  function closeInvite() {
    state.invite = null;
    renderInvitePanel();
    if (state.view === 'app') el.teamsTitle.focus();
  }

  function confirmAction(title, text, confirmLabel) {
    return new Promise((resolve) => {
      if (!el.confirmDialog || typeof el.confirmDialog.showModal !== 'function') {
        resolve(window.confirm(text));
        return;
      }
      if (el.confirmDialog.open) {
        resolve(false);
        return;
      }

      el.confirmTitle.textContent = title;
      el.confirmText.textContent = text;
      el.confirmAccept.textContent = confirmLabel || 'Подтвердить';
      el.confirmDialog.returnValue = '';

      const onClose = () => {
        el.confirmDialog.removeEventListener('close', onClose);
        resolve(el.confirmDialog.returnValue === 'confirm');
      };

      el.confirmDialog.addEventListener('close', onClose);
      el.confirmDialog.showModal();
    });
  }

  /* ------------------------------------------------------------------------
     События и запуск
     ------------------------------------------------------------------------ */

  function bindEvents() {
    el.skipLink.addEventListener('click', handleSkipLink);
    el.loadingRetry.addEventListener('click', () => {
      start();
    });

    el.loginTab.addEventListener('click', () => setAuthMode('login'));
    el.registerTab.addEventListener('click', () => setAuthMode('register'));
    el.authTabs.addEventListener('keydown', handleTabKeys);
    el.loginForm.addEventListener('submit', handleLoginSubmit);
    el.registerForm.addEventListener('submit', handleRegisterSubmit);

    for (const link of el.navLinks) link.addEventListener('click', handleNavClick);
    window.addEventListener('hashchange', handleHashChange);

    el.logoutButton.addEventListener('click', handleLogout);
    el.settingsLogout.addEventListener('click', handleLogout);

    el.createTeamForm.addEventListener('submit', handleCreateTeam);
    el.joinTeamForm.addEventListener('submit', handleJoinTeam);
    el.teamsRefresh.addEventListener('click', () => {
      clearTeamsActionMessages();
      refreshTeams();
    });
    el.teamsRetry.addEventListener('click', () => {
      refreshTeams();
    });
    el.inviteCopy.addEventListener('click', handleCopyInvite);
    el.inviteClose.addEventListener('click', closeInvite);

    el.keysTeamSelect.addEventListener('change', () => {
      const nextTeamId = el.keysTeamSelect.value;
      if (!nextTeamId || nextTeamId === state.keysTeamId) return;
      selectKeysTeam(nextTeamId);
      renderKeysView();
      refreshKeys();
    });
    el.keysRefresh.addEventListener('click', () => {
      clearKeysActionMessages();
      refreshKeys();
    });
    el.keysRetry.addEventListener('click', () => {
      refreshKeys();
    });
    el.keyCreateForm.addEventListener('submit', handleCreateKey);
    el.secretCopy.addEventListener('click', handleCopySecret);
    el.secretClose.addEventListener('click', () => {
      closeSecretDialog();
    });
    el.secretDialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      closeSecretDialog();
    });
    el.secretDialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeSecretDialog();
      }
    });
    el.secretDialog.addEventListener('close', () => {
      el.secretDialog.classList.remove('is-fallback');
      clearSecretContents();
    });

    bindClearOnInput(el.loginNick, el.loginError, [el.loginNick, el.loginPassword]);
    bindClearOnInput(el.loginPassword, el.loginError, [el.loginNick, el.loginPassword]);
    bindClearOnInput(el.registerNick, el.registerError, [el.registerNick, el.registerPassword, el.registerPasswordConfirm]);
    bindClearOnInput(el.registerPassword, el.registerError, [el.registerNick, el.registerPassword, el.registerPasswordConfirm]);
    bindClearOnInput(el.registerPasswordConfirm, el.registerError, [el.registerNick, el.registerPassword, el.registerPasswordConfirm]);
    bindClearOnInput(el.createTeamName, el.createTeamError, [el.createTeamName]);
    bindClearOnInput(el.joinTeamCode, el.joinTeamError, [el.joinTeamCode]);
    bindClearOnInput(el.keyLabel, el.keyCreateError, [el.keyLabel]);
  }

  function init() {
    collectElements();
    bindEvents();
    renderAccount();
    setAuthMode('login');
    start();
  }

  init();
})();
