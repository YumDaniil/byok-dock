# Changelog

## v0.2.0

Этапы A–D плана v0.2.0: runtime/CRUD провайдеров, режимы моделей, `/p/<alias>`,
`/api/*`, Hermes-sync и локальный веб-интерфейс. Релизные артефакты (этап E) —
отдельно.

### Добавлено

- `src/runtime.mjs`: горячее добавление/удаление провайдеров без перезапуска
  `serve`; атомарная запись `vault.enc` + `config.json` с откатом файлов и
  памяти при ошибке; список провайдеров только с маской ключа; подхват
  изменений от CLI при запущенном `serve`.
- `src/models.mjs`: каталог моделей, `modelDisplayMode` `plain`/`prefix`
  (`[alias] Название`), человеческие названия из `name` ответа `/models` или
  из ID, различитель ` (2)` для дубликатов.
- `/v1/chat/completions` принимает `alias/model` и `[alias] Название` в обоих
  режимах; `alias/model` работает всегда.
- Маршруты `/p/<alias>/v1/models` и `/p/<alias>/v1/chat/completions`: чистые
  upstream-ID, force-alias, та же авторизация ключом хаба.
- HTTP API `/api/*` (Bearer ключ хаба): `summary`, `providers` GET/POST,
  `providers/:alias` DELETE, `models`, `settings` GET/POST, `hermes/preview`,
  `hermes/sync`. Полные ключи в ответы не попадают.
- `src/hermes-sync.mjs` и `byokdock hermes-sync [--prune]`: провайдеры
  `byok-dock-<alias>` с `name: BYOK Dock — <alias>`, `base_url`
  `http://127.0.0.1:8787/p/<alias>/v1`, `key_env: BYOKDOCK_HUB_KEY`; ключ
  хаба в `$HERMES_HOME/.env`; бэкап `config.yaml.bak-YYYYMMDD-HHMMSS`;
  сохранение чужих провайдеров и старого `byok-dock`; идемпотентность;
  `--prune`; при отсутствии/нестандартном Hermes — ошибка с готовым фрагментом
  и без изменения файлов.
- **Веб-интерфейс v0.2.0** (`public/index.html`, `public/ui.css`,
  `public/ui.js`): статика `/`, `/ui.css`, `/ui.js` без авторизации и только
  по белому списку файлов (CSP, `nosniff`, `Referrer-Policy`); вход по ключу
  хаба с проверкой через `/api/summary`, хранение только в `sessionStorage`,
  выход; разделы «Обзор», «Провайдеры» (drawer добавления, удаление с
  подтверждением), «Модели» (переключатель `plain`/`prefix`, поиск),
  «Hermes» (статус, предпросмотр, синхронизация с подтверждением, ключ хаба
  маской/копированием), «Настройки»; темы светлая/тёмная/системная, пять
  акцентов, выбор в `localStorage`; карточка первого запуска; без CDN и
  внешних запросов.
- Тесты: `test/runtime.test.mjs`, `test/models.test.mjs`,
  `test/provider-routes.test.mjs`, `test/hermes-sync.test.mjs`,
  `test/ui.test.mjs` — всего 69 тестов (39 прежних + 25 backend + 5 UI).
- `docs/v0.2.0.md`: состав backend и UI, API, безопасность и ограничения.

### Изменено

- Версия `0.2.0` (`package.json`, `src/config.mjs`); в новый `config.json`
  пишется `modelDisplayMode: "plain"`.
- `provider add/remove` из CLI используют общий runtime (та же атомарная
  запись с откатом).
- `docs/security.md`: разделы про `/api/*`, маски ключей, hermes-sync и UI
  (`sessionStorage`, CSP, статика без секретов).

## Unreleased

- `live-check.mjs` — одна команда для живой проверки BYOK Dock на реальном
  провайдере: сама поднимает шлюз на localhost, проверяет `/health`, `/v1/models`,
  обычный ответ и SSE, затем останавливает шлюз. Секреты вводятся скрыто.
  Лимит ответа увеличен до 512 токенов; если `content` пустой, проверка
  принимает `reasoning_content` (reasoning-модели вроде DeepSeek V4.1 Flash).
- `README.md`: раздел «Быстрая живая проверка».

## v0.1.0 — первый локальный шлюз

23.12.2026

Первый рабочий прототип BYOK Dock: CLI + локальный OpenAI-совместимый
HTTP-шлюз + шифрованное хранилище ключей.

### Добавлено

- CLI `byokdock` (ESM, Node.js 22+, без runtime-зависимостей):
  - `init` — каталог `0700`, `config.json`/`vault.enc` `0600`, скрытый ввод
    парольной фразы дважды, показ ключа хаба `byokdock_...` один раз;
  - `provider add <alias> --base-url <url> [--models m1,m2]` — скрытый ввод
    ключа провайдера, шифрование в vault;
  - `provider list` — alias, baseUrl, маска ключа, модели;
  - `provider remove <alias>` — удаление записи и ключа;
  - `key reset` — новый ключ хаба (старый перестаёт работать);
  - `serve [--port 8787]` — сервер только на `127.0.0.1`.
- Vault: scrypt (salt 16 байт, параметры в файле) + AES-256-GCM (nonce 12 байт,
  tag 16 байт, AAD с версией/назначением). Ошибка расшифровки/подмена не
  перезаписывает файл.
- Ключ хаба: CSPRNG 32 байта с префиксом `byokdock_`; в `config.json` только
  хеш + соль; проверка через `timingSafeEqual`.
- HTTP API: `GET /health`, `GET /v1/models`, `POST /v1/chat/completions`
  (обычный JSON и SSE-стрим), Bearer-авторизация для `/v1/*`.
- Маршрут `alias/model` с несколькими alias; модель передаётся upstream как
  остаток после первого `/`.
- Ошибки `400/401/404/405/413/502/504`, лимит тела 2 МБ, таймаут upstream 120 с,
  таймаут `/models` 5 с, отмена upstream при обрыве клиента.
- Безопасные логи: метод, путь, статус, время, alias, модель; без заголовков,
  тел, промптов и ключей.
- Тесты `node:test` на мок-провайдере и временном `BYOKDOCK_HOME`: vault, auth,
  proxy (включая SSE, таймауты, отмену и проверку логов), e2e (init → add →
  serve → перезапуск → reset → remove).
- Документация: `README.md`, `docs/v0.1.0.md`, `docs/security.md`, `LICENSE` (MIT).

### Известные ограничения

- Нет UI, нативных адаптеров Anthropic/Gemini, эмбеддингов, изображений/аудио,
  Responses API, Docker/сервисов, аккаунтов, синхронизации, хостинга и npm.
- Нет fallback/ротации/лимитов/статистики расходов.
- OpenCode Go не поддерживается: требуется отдельная поддержка его заголовков.
- `provider add`/`provider remove` применяются после перезапуска `serve`;
  `key reset` действует сразу.
- Автотесты не ходят в реальные API; живой провайдер проверяется вручную.
