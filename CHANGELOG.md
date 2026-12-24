# Changelog

## v0.4.0

**Новый визуал macOS-приложения:** единая верхняя панель с нативными
`traffic lights`, стиль веб-UI, синхронизация темы и акцента, редизайн экрана
пароля/ошибок и настроек. Логика сервера, `ServerController`, `KeychainStore`,
порта, LAN, Hermes-sync и меню-бара не менялась; встроенный сервер остался
`0.3.0` (`package.json` и `src/config.mjs` прежние, 78 Node-тестов не менялись).
Сборка `macos/build/BYOK Dock.app` (143 МБ) выполнена без установки в
`/Applications` и без запуска приложения. Полный отчёт:
[docs/v0.4.0.md](docs/v0.4.0.md).

### Добавлено

- `NativeTheme.swift`: токены нейтральной тёмной/светлой палитры из
  `public/ui.css`, пять акцентов (neutral/amber/blue/mint/violet), разбор
  CSS-цветов (`#rgb`, `#rrggbb`, `rgb()`, `rgba()`), проверка контраста,
  геометрия оболочки (`headerHeight = 54`, `trafficLightReserve = 84`) и
  спецификация JS-моста (`ThemeBridgeSpec`: `byokdock_theme`, `byokdock_accent`,
  `byokTheme`, список CSS-переменных, пользовательский скрипт).
- `ThemeSync.swift`: `ObservableObject` с текущей `NativeTheme`, синхронизация
  через `WKScriptMessageHandler`, сохранение последней темы/акцента в
  `UserDefaults`, системная тема до загрузки UI и реакция на
  `AppleInterfaceThemeChangedNotification`.
- `AppHeaderView.swift`: одна панель 54 pt вместо `ToolbarView` — резерв 84 pt
  под нативные `traffic lights`, логотип-ключ и «BYOK Dock / local key dock»,
  статус с точкой, LAN-бейдж «LAN · без шифрования», компактные кнопки
  «Запустить/Остановить/Перезапустить/В браузере/Журнал/Настройки»;
  адаптация под ширину < 1120 pt (скрывается подпись статуса и текст LAN-бейджа).
- `NativeControls.swift`: кнопки (`primary/secondary/ghost/danger/dangerGhost`),
  переключатель, поле ввода с акцентным фокусом, callout-предупреждения,
  карточки разделов и векторный логотип в стиле веб-UI; без системных серых
  кнопок и `roundedBorder`-полей.
- `WindowDragView` в `WindowAccessor.swift` — перетаскивание окна за свободную
  часть верхней панели; `window.isMovableByWindowBackground = true`.
- `macos/Tests/NativeThemeSelfTest.swift` и `scripts/test-macos-ui.sh`:
  129 Swift-проверок палитр/акцентов/контраста/геометрии/JS-моста и 57
  структурных проверок исходников плюс компиляция/запуск self-теста (всего 59
  проверок скрипта; приложение не запускается).
- `docs/v0.4.0.md` — отчёт о версии.

### Изменено

- `BYOKDockApp`/`AppState`: `styleMask.insert(.fullSizeContentView)`,
  `titleVisibility = .hidden`, `titlebarAppearsTransparent = true`,
  `titlebarSeparatorStyle = .none`, `toolbar = nil`; окно настроек получило тот
  же скрытый titlebar и полноразмерный контент; тема применяется к обоим окнам
  (`NSAppearance`, `backgroundColor`).
- `RootView.swift`: `AppHeaderView` + `WKWebView` под панелью; экран пароля,
  ошибок, остановки и запуска — карточки в стиле веб-UI с мягким акцентным
  свечением; журнал (`LogSheet`) переведён на токены темы.
- `WebView.swift`: `WKUserScript` на `.atDocumentEnd`, `ThemeMessageHandler`
  (`byokTheme`), повторный запрос темы в `didFinish`, фон `WKWebView` под цвет
  темы; ограничения навигации не менялись.
- `SettingsView.swift`: карточки, кастомный переключатель, поля и кнопки в стиле
  веб-UI; тексты и логика порта/LAN/Keychain/«О приложении» сохранены.
- `View`/`RootView`/`SettingsView` используют общий `EnvironmentValues.nativeTheme`;
  `ToolbarView.swift` удалён.
- Версия macOS-приложения: `project.yml` (`0.4.0`, build `4`), `Info.plist`
  (`0.4.0`, build `4`), fallback версии в настройках, `scripts/build-macos.sh`
  (`VERSION=0.4.0`), `scripts/verify-macos-bundle.sh` (ожидает `0.4.0`).
- Документация: `README.md`, `macos/README.md`, `CHANGELOG.md`, новый
  `docs/v0.4.0.md`.

### Проверено

- `xcodebuild Release` — `** BUILD SUCCEEDED **`, предупреждений Swift нет.
- `scripts/verify-macos-bundle.sh` — 44/44 PASS для
  `macos/build/BYOK Dock.app` (`0.4.0`, ad-hoc подпись, ресурсы, ATS, встроенный
  Node, совпадение файлов с проектом).
- `npm test` — 78/78 PASS; `npm run check` — OK (сервер не менялся).
- `scripts/test-macos-ui.sh` — PASS (129 Swift-проверок + 59 проверок скрипта).

### Не выполнялось

- Установка в `/Applications`: собрано в `macos/build/BYOK Dock.app`; старая
  v0.3.0 в `/Applications` (PID 54528) не трогалась.
- Запуск приложения, GUI-проверка окна/панели/тем/настроек, Keychain и LAN —
  по отдельной команде пользователя.

---

## v0.3.0

**Этапы A–D плана v0.3.0: серверные флаги для GUI, нативное macOS-приложение,
упаковка и установка `.app`.** Сборка, ad-hoc подпись, 44 проверки бандла и
установка в `/Applications/BYOK Dock.app` выполнены. Приложение при этом **не
запускалось**, Keychain не использовался, реальные `~/.hermes/config.yaml` и
`~/.config/byokdock` не затрагивались; ручной GUI-этап E — по отдельной команде.
Полный отчёт: [docs/v0.3.0.md](docs/v0.3.0.md), сборка: [macos/README.md](macos/README.md).

### Добавлено

- `serve --password-stdin`: чтение одной строки пароля из stdin (без эха, логов
  и argv); в TTY без флага — прежний скрытый ввод.
- `serve --lan`: явный доступ в локальной сети (`0.0.0.0:<port>`, HTTP без
  шифрования, предупреждение в stderr, доступ по ключу хаба). По умолчанию —
  только `127.0.0.1`; `--host` не поддерживается.
- Строка готовности в stdout `BYOK Dock 0.3.0 слушает http://<host>:<port>`,
  корректная остановка по `SIGTERM`/`SIGINT`, понятная ошибка занятого порта.
- `hermes-sync --port N` и использование фактического порта сервера в
  `/api/hermes/sync`; без `--port` — 8787, как раньше.
- **macOS-приложение** (`macos/`): SwiftUI-окно + `WKWebView` с веб-UI v0.2 +
  встроенный Node-сервер (не Electron).
  - автозапуск сервера при открытии приложения, статус и кнопки
    «Запустить / Остановить / Перезапустить», «В браузере», «Журнал»;
  - `KeychainStore`: пароль хранилища в Keychain macOS
    (`ru.byokdock.app` / `vault-password`), сохранение после успешного запуска,
    авто-разблокировка, повторный запрос при ошибке, «Забыть пароль»;
  - `MenuBarController`: постоянная иконка в строке меню, меню «Открыть BYOK
    Dock», статус, старт/стоп/перезапуск, «Настройки…», «Выйти полностью»;
  - жизненный цикл: закрытие окна и ⌘Q скрывают окно, сервер и иконка остаются;
    полный выход — только «Выйти полностью» (остановка сервера → `NSApp.terminate`);
  - single instance (`LSMultipleInstancesProhibited` + проверка в AppDelegate),
    повторный запуск показывает окно;
  - настройки: порт (8787 по умолчанию, предупреждение о повторном Hermes-sync),
    LAN (выключен по умолчанию, большое предупреждение о нешифрованном трафике),
    Keychain, «О приложении»;
  - `WKWebView` только для `http://127.0.0.1:<port>/`, внешние ссылки и окна
    заблокированы; ATS — только `NSAllowsLocalNetworking` и исключения
    `localhost`/`127.0.0.1`, без `NSAllowsArbitraryLoads`;
  - бандл: `Contents/Resources/node` (официальный Node v26.13.0 arm64),
    `app/bin`, `app/src`, `app/public`, `app/package.json` (без `node_modules`),
    `AppIcon.icns`, лицензия Node; `BYOKDock.entitlements` — без App Sandbox;
  - ad-hoc подпись (`Signature=adhoc`), вложенный Node сохраняет официальную
    подпись Node.js Foundation; Info.plist: bundle id `ru.byokdock.app`,
    display name `BYOK Dock`, версия `0.3.0`.
- Иконка приложения (`Resources/AppIcon.icns`) и генератор
  `scripts/make-macos-icon.swift`.
- Скрипты: `scripts/stage-runtime.sh` (официальный Node tar с проверкой SHA-256
  и `otool -L`, копирование файлов сервера), `scripts/build-macos.sh`
  (staging → xcodegen → xcodebuild Release → ad-hoc codesign → проверки →
  `/Applications/BYOK Dock.app` с бэкапом старой копии),
  `scripts/verify-macos-bundle.sh` (44 проверки бандла без запуска).
- Тесты `test/serve.test.mjs` (`--password-stdin`, `--port`/`--lan`, SIGTERM,
  занятый порт, `hermes-sync --port`); всего 78 тестов.
- Документация: `macos/README.md`, `docs/v0.3.0.md`, раздел о v0.3.0 в
  `docs/security.md`, обновлены `README.md` и `.gitignore`.

### Изменено

- `package.json`, `src/config.mjs` (`VERSION`), `Info.plist` — `0.3.0`.
- `byokdock serve` печатает фактический порт после `listen` (для диагностики и
  GUI); обработчики `SIGTERM`/`SIGINT` ставятся до строки готовности.

### Проверено

- `npm test` — 78/78 PASS; `npm run check` — OK.
- `xcodebuild Release` — `** BUILD SUCCEEDED **`, 0 предупреждений Swift.
- `verify-macos-bundle.sh` — 44/44 PASS для `macos/build/BYOK Dock.app` и
  `/Applications/BYOK Dock.app` (`plutil`, `codesign --verify --deep --strict`,
  ad-hoc, `otool -L` только системные dylib, ATS, ресурсы, отсутствие
  `node_modules`, совпадение файлов с проектом, запуск встроенного Node в
  `env -i`, `node --check`).
- 27 самотестов `ServerConfig` и 16 smoke-проверок встроенного Node/файлов
  бандла на временном `BYOKDOCK_HOME` и эфемерном порту — PASS (пароль не в
  argv/выводе, `/health`, веб-UI, SIGTERM, ошибки пароля/порта/хранилища).
- **Не проверено (этап E):** запуск GUI, окно/WKWebView, Keychain, меню-бар,
  ⌘Q/закрытие/полный выход, LAN на реальном интерфейсе.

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
