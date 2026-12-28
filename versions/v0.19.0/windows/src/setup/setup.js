/* Первый запуск Windows-приложения BYOK Dock: создание хранилища и ключ хаба. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  function bridgeCall(command, payload = {}) {
    const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.byokdock;
    if (!handler || typeof handler.postMessage !== 'function') {
      return Promise.reject(new Error('Мост приложения недоступен.'));
    }
    return Promise.resolve(handler.postMessage(Object.assign({ command }, payload))).then((reply) => {
      if (!reply || typeof reply !== 'object') throw new Error('Некорректный ответ моста.');
      if (reply.ok === false) throw new Error(reply.error || 'Ошибка моста приложения.');
      return reply;
    });
  }

  function showPanel(name) {
    for (const id of ['createPanel', 'resultPanel', 'blockedPanel']) {
      const el = $(id);
      if (el) el.hidden = id !== name;
    }
  }

  function showError(message) {
    const el = $('setupError');
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
  }

  let createdHubKey = '';
  let busy = false;

  async function showResult(reply) {
    createdHubKey = reply.hubKey || '';
    $('hubKeyValue').textContent = createdHubKey;
    $('copyStatus').hidden = true;
    const stateEl = $('serverState');
    const server = reply.status && reply.status.server ? reply.status.server : null;
    if (server && server.state === 'running') {
      stateEl.textContent = `Сервер запущен: http://127.0.0.1:${server.activePort || server.port}/`;
      stateEl.classList.remove('is-error');
    } else {
      const msg = server && server.message ? server.message : 'Сервер ещё не запущен.';
      stateEl.textContent = `Хранилище создано, но сервер не запустился: ${msg} Откройте BYOK Dock и нажмите «Запустить» в настройках.`;
      stateEl.classList.add('is-error');
    }
    showPanel('resultPanel');
  }

  async function onContinue() {
    try {
      if (createdHubKey) sessionStorage.setItem('byokdock_hub_key', createdHubKey);
      sessionStorage.setItem('byokdock_first_run_hints', '1');
    } catch {
      // ignore
    }
    location.href = 'index.html';
  }

  async function copyKey() {
    if (!createdHubKey) return;
    try {
      await navigator.clipboard.writeText(createdHubKey);
      $('copyStatus').hidden = false;
    } catch {
      const box = $('hubKeyValue');
      const range = document.createRange();
      range.selectNodeContents(box);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      $('copyStatus').textContent = 'Ключ выделен — нажмите Ctrl+C.';
      $('copyStatus').hidden = false;
    }
  }

  async function checkState() {
    try {
      const status = await bridgeCall('setup.status');
      const info = $('setupStorageInfo');
      if (info) info.textContent = `Каталог данных: ${status.dataDir || '—'}`;
      if (status.app && status.app.version) {
        const v = $('setupVersion');
        if (v) v.textContent = `v${status.app.version}`;
      }
      if (!status.needsSetup) {
        location.replace('index.html');
        return;
      }
      if (status.configExists && !status.vaultExists) {
        const text = `В каталоге данных уже есть config.json, но нет vault.enc (${status.dataDir}). Чтобы не повредить данные, создание нового хранилища остановлено. Восстановите vault.enc или освободите каталог вручную.`;
        $('blockedText').textContent = text;
        showPanel('blockedPanel');
        return;
      }
      if (!status.configExists && status.vaultExists) {
        $('blockedText').textContent = `В каталоге данных уже есть vault.enc, но нет config.json (${status.dataDir}). Создание нового хранилища остановлено, чтобы не перезаписать ключи.`;
        showPanel('blockedPanel');
        return;
      }
      showPanel('createPanel');
    } catch (err) {
      $('blockedText').textContent = err && err.message ? err.message : 'Не удалось проверить состояние хранилища.';
      showPanel('blockedPanel');
    }
  }

  async function onSubmit(event) {
    event.preventDefault();
    if (busy) return;
    showError('');
    const password = $('setupPassword').value;
    const confirm = $('setupPasswordConfirm').value;
    if (password.length < 8) {
      showError('Пароль хранилища должен быть не короче 8 символов.');
      $('setupPassword').focus();
      return;
    }
    if (password !== confirm) {
      showError('Пароли не совпадают.');
      $('setupPasswordConfirm').focus();
      return;
    }
    busy = true;
    const btn = $('setupSubmit');
    btn.disabled = true;
    btn.textContent = 'Создаём хранилище…';
    try {
      const reply = await bridgeCall('setup.create', { password, passwordConfirm: confirm });
      $('setupPassword').value = '';
      $('setupPasswordConfirm').value = '';
      await showResult(reply);
    } catch (err) {
      showError(err && err.message ? err.message : 'Не удалось создать хранилище.');
    }
    busy = false;
    btn.disabled = false;
    btn.textContent = 'Создать хранилище';
  }

  document.addEventListener('DOMContentLoaded', () => {
    const form = $('setupForm');
    if (form) form.addEventListener('submit', onSubmit);
    const copy = $('copyHubKey');
    if (copy) copy.addEventListener('click', copyKey);
    const cont = $('continueBtn');
    if (cont) cont.addEventListener('click', onContinue);
    const retry = $('retryBtn');
    if (retry) retry.addEventListener('click', checkState);
    checkState();
  });
})();
