# BYOK Dock для macOS (v0.23.2)

Нативное macOS-приложение: **минимальная SwiftUI-оболочка** + **WKWebView** с
локальным веб-UI из бандла (`index.html` из public; `byokdock://app/` как резерв; v0.7.0) + **встроенный
Node-сервер** и JS-мост `byokdock`. Это не Electron: оболочка лёгкая, а Node и
файлы сервера лежат внутри `.app`, поэтому установленный Node.js пользователю не
нужен. Нативной шапки и окна настроек больше нет: веб-UI — единственное рабочее
окно, сервер — отдельный процесс, которым управляет мост.

- Bundle ID: `ru.byokdock.app`
- Display name: `BYOK Dock`
- Версия приложения: `0.23.2` (build 29; встроенный сервер и CLI — `0.23.2`); горячие клавиши: `⌘1…7` разделы, `⌘8/9` связка/команда, `⌘,` настройки, `⌘+/−/0` масштаб
- Минимальная ОС: macOS 14.0, только arm64
- Установка: `/Applications/BYOK Dock.app` (v0.23.2 собирается в `macos/build/BYOK Dock.app`)

## Состав

```text
macos/
  project.yml               # XcodeGen: target BYOKDock
  Info.plist                # версия, ATS, LSMultipleInstancesProhibited, иконка
  BYOKDock.entitlements     # пустой словарь: без App Sandbox (см. ниже)
  Sources/BYOKDock/
    BYOKDockApp.swift       # @main, сцена Window (без команды «Настройки…»)
    AppDelegate.swift       # жизненный цикл, single instance, автозапуск сервера
    AppState.swift          # состояние, окно, chrome, switchModeAsync, «Выйти полностью»
    AppSettings.swift       # порт, LAN, режим, SSH-профиль (UserDefaults, без секретов)
    ServerConfig.swift      # пути, порт, argv, allowlist, LAN IP, localUIPublicDirectory
    ServerController.swift  # Process: старт/стоп/перезапуск, /health, журнал, startFromUI
    KeychainStore.swift     # Keychain: ru.byokdock.app / vault-password
    RootView.swift          # только WebContentView + WindowAccessor
    WebView.swift           # WKWebView: byokdock://app, мост, тема, drag-зона, навигация
    LocalUISchemeHandler.swift # WKURLSchemeHandler: белый список public, MIME, CSP, 404
    AppBridge.swift         # JS-мост byokdock: команды, валидация, снимки, прокси API, deviceCommand
    DeviceAgentController.swift # устройства v0.8.0/v0.9.0: BridgeDeviceParser (30 команд, включая team.activate и teamId), QR (CoreImage), stdio-runtime агента, server.control
    NativeTheme.swift       # токены темы/акцентов (ui.css), геометрия, JS-мост-спецификация
    ThemeSync.swift         # синхронизация темы/акцента с окном (WKScriptMessageHandler)
    MenuBarController.swift # минимальное меню: открыть, статус, выйти полностью
    RemoteProfile.swift     # профиль SSH (alias/manual), ServerMode, UserDefaults
    SSHCommandBuilder.swift # argv ssh, валидация, экранирование, remote-скрипты, ошибки
    RemoteServerController.swift # удалённый сервер: проверка, serve в фоне, туннель, health
    IntegrationFormats.swift # JSONC/YAML/Bash-хелперы, формат планов интеграций
    IntegrationWriter.swift # allowlist 11 auto, пути HOME, бэкапы 0600, атомарная запись, restore
    IntegrationBuilders.swift # writer-ы OpenCode/Aider/Goose/Crush/Qwen/Continue/Cline/Roo/Kilo/LibreChat
    WindowAccessor.swift    # доступ к NSWindow из SwiftUI
  Tests/
    NativeThemeSelfTest.swift # Swift self-тесты палитры, контраста, геометрии, JS-моста
    RemoteSelfTest.swift    # Swift self-тесты SSH-режима с фейковым ssh
    AppBridgeSelfTest.swift # Swift self-тесты моста, локальной схемы, офлайн-состояний, integrations.*
    IntegrationSelfTest.swift # Swift self-тесты 10 auto-писателей на временном HOME
    DeviceSelfTest.swift    # Swift self-тесты парсера/QR/маршрутизации команд устройств
    TeamSelfTest.swift      # Swift self-тесты ролей/прав через Node-runtime на временном HOME
  Resources/
    AppIcon.icns            # иконка (генерируется scripts/make-macos-icon.swift)
scripts/
  stage-runtime.sh          # официальный Node tar + app files → macos/Resources
  build-macos.sh            # staging → xcodegen → xcodebuild → codesign → проверки → /Applications
  verify-macos-bundle.sh    # проверки бандла (plutil/codesign/otool/ресурсы, sha256 AppIcon.icns)
  refresh-macos-icon-cache.sh # сброс кэша иконки macOS (touch + lsregister -f, --restart-dock)
  test-macos-ui.sh          # структурные проверки + NativeThemeSelfTest + AppBridgeSelfTest
  test-macos-integrations.sh # структурные проверки + IntegrationSelfTest (временный HOME)
  test-macos-remote.sh      # структурные проверки SSH-режима + RemoteSelfTest (фейковый ssh)
  test-macos-devices.sh     # структурные проверки устройств + DeviceSelfTest + TeamSelfTest (temp HOME)
  make-macos-icon.swift     # генератор иконки 1024×1024
```

Бандл:

```text
BYOK Dock.app/Contents/
  MacOS/BYOK Dock
  Resources/
    node                      # официальный Node v26.13.0 darwin-arm64
    Node-LICENSE.txt
    AppIcon.icns
    app/bin/byokdock.mjs
    app/src/...
    app/public/...
    app/package.json
    app/LICENSE
  Info.plist
  _CodeSignature/
```

`node_modules` в бандл не попадает: у сервера нет runtime-зависимостей.

## Требования к сборке

- macOS arm64 (14+), Xcode 27.x (`xcodebuild`), XcodeGen (`/opt/homebrew/bin/xcodegen`),
  `curl`, стандартные `plutil`, `codesign`, `otool`, `ditto`, `iconutil`.
- Свободно ≥ 50 ГБ на диске: `scripts/build-macos.sh` проверяет это через `df -g /`
  и останавливается при нехватке места.
- Node для сборки не требуется. Версия и SHA-256 официального tar зашиты в
  `stage-runtime.sh` (`v26.13.0`, sha256 `d38bd5e5…6439f6`); архив кэшируется в
  `macos/.cache/` и проверяется по контрольной сумме.

## Сборка

```bash
cd "~/Documents/Проект BYOK Dock"
bash scripts/build-macos.sh
```

Шаги скрипта:

1. **Staging** (`scripts/stage-runtime.sh`): скачивает официальный
   `node-v26.13.0-darwin-arm64.tar.gz` с nodejs.org (если нет в кэше), сверяет
   SHA-256, извлекает `bin/node` и `LICENSE`, проверяет `file` (arm64 Mach-O) и
   `otool -L` (только `/System/Library` и `/usr/lib`, без Homebrew/@rpath),
   копирует `bin/`, `src/`, `public/`, `package.json`, `LICENSE` в
   `macos/Resources/app`, а Node и лицензию — в `macos/Resources/node` и
   `macos/Resources/Node-LICENSE.txt`. Проверяет, что `node_modules` нигде нет, и
   что staged Node запускается (`--version`).
2. **XcodeGen** (`xcodegen generate`) создаёт `macos/BYOKDock.xcodeproj`.
3. **Xcode Release**: `xcodebuild -project … -scheme BYOKDock -configuration Release
   -destination 'platform=macOS,arch=arm64' CODE_SIGNING_ALLOWED=NO … build`.
   Сборка пишется в `macos/build/DerivedData`, журнал — `macos/build/xcodebuild.log`.
4. **Ad-hoc подпись**: `codesign --force --sign - --entitlements
   BYOKDock.entitlements "BYOK Dock.app"`. Вложенный `Resources/node` сохраняет
   официальную подпись Node.js Foundation (проверяется `codesign --verify --strict`)
   и запечатывается внешней подписью.
5. **Проверки** (`scripts/verify-macos-bundle.sh`): 44 пункта — `plutil -lint`,
   `CFBundleIdentifier`/`CFBundleShortVersionString`/`CFBundleDisplayName`,
   `arm64`+`lipo`, `otool -L` основного бинарника и Node, ATS (только локальные
   исключения), `LSMultipleInstancesProhibited`, `codesign --verify --deep
   --strict`, ad-hoc, отсутствие App Sandbox, наличие всех ресурсов, отсутствие
   `node_modules`, побайтовое совпадение `bin`/`src`/`public`/`package.json` с
   проектом, запуск встроенного Node в чистом окружении (`env -i`) и
   `node --check`.
6. **Установка** в `/Applications/BYOK Dock.app`: новая копия копируется через
   `ditto --rsrc --extattr`; если старая копия уже есть, она сначала сохраняется
   в `macos/build/backups/BYOK Dock-<дата>.app` (не удаляется), затем заменяется.
   После установки проверяется и установленная копия, затем
   `scripts/refresh-macos-icon-cache.sh` сбрасывает кэш иконки macOS (без
   перезапуска Dock; см. «Иконка и кэш macOS»).

Пропустить установку (только собрать и проверить): `BYOKDOCK_SKIP_INSTALL=1 bash
scripts/build-macos.sh`.

Проверить готовый бандл отдельно:

```bash
bash scripts/verify-macos-bundle.sh "/Applications/BYOK Dock.app"
```

Проверить оболочку (локальный UI/мост) без запуска приложения:

```bash
bash scripts/test-macos-ui.sh
```

Скрипт проверяет структуру исходников (216 shell-проверок: локальная схема,
мост, удаление нативной шапки/настроек, веб-UI, версии), компилирует
`NativeTheme.swift` с `NativeThemeSelfTest.swift` (129 проверок палитры,
контраста, геометрии, JS-моста темы) и `AppBridgeSelfTest.swift` с
исходниками моста (185 проверок команд моста, белого списка/404 локальной
схемы, офлайн-состояний и отсутствия пароля в ответах).

**Приложение при сборке не запускается:** нет `open`, нет прямого запуска
`.app`, не открываются окна, не используется Keychain. Встроенный Node
запускается только для безопасных проверок (`--version`, `--check`), а в ручном
smoke-тесте — на эфемерном порту с временным `BYOKDOCK_HOME`.

### Иконка и кэш macOS

`macos/Resources/AppIcon.icns` уже в репозитории. `scripts/verify-macos-bundle.sh`
сверяет sha256 `Contents/Resources/AppIcon.icns` в бандле с
`macos/Resources/AppIcon.icns`, поэтому старая иконка-ключ не попадёт в сборку.
Пересоздать (необязательно):

```bash
swift scripts/make-macos-icon.swift /tmp/byokdock-icon/AppIcon-1024.png
# затем sips -z для 16…1024 и iconutil -c icns → macos/Resources/AppIcon.icns
```

Рисуется тёмный скруглённый квадрат с лаймовым квадратом, тремя полосами и точкой — как логотип сайта (без внешних ассетов).

**Кэш Finder/Dock/LaunchServices.** Даже если `AppIcon.icns` в бандле уже новый,
macOS может показывать старую иконку из кэша. Поэтому `scripts/build-macos.sh`
после установки в `/Applications` автоматически вызывает
`scripts/refresh-macos-icon-cache.sh` (не при `BYOKDOCK_SKIP_INSTALL=1`). Вручную:

```bash
bash scripts/refresh-macos-icon-cache.sh                          # /Applications/BYOK Dock.app
bash scripts/refresh-macos-icon-cache.sh --restart-dock           # + перезапуск Dock
bash scripts/refresh-macos-icon-cache.sh "/Applications/BYOK Dock.app"
```

Скрипт обновляет mtime бандла (`touch`), перерегистрирует его через
`lsregister -f`; с флагом `--restart-dock` дополнительно делает `killall Dock`.
Права администратора (sudo) не нужны. Если иконка всё ещё старая — перезапустите
Finder или выйдите и войдите в систему.

## Что делает приложение

### Запуск сервера

- При открытии приложения сервер стартует автоматически (если пароль есть в
  Keychain) или веб-UI показывает карточку ввода пароля.
- Процесс: `Contents/Resources/node Contents/Resources/app/bin/byokdock.mjs serve
  --password-stdin --port <порт> [--lan]`, рабочая папка —
  `Contents/Resources/app`.
- Пароль передаётся **только через stdin** (одна строка + `\n`, затем pipe
  закрывается); в argv, логи, `UserDefaults`, HTML и сеть он не попадает.
- Готовность определяется опросом `GET http://127.0.0.1:<порт>/health` до 15 с.
- Статусы: «остановлен», «нужен пароль», «запуск…», «работает», «остановка…»,
  «ошибка». Управление и статусы — в веб-UI: панель «Сервер» на «Обзоре»
  (режим, статус, порт, LAN, «Запустить», «Остановить», «Перезапустить»,
  «В браузере», «Настройки»), офлайн-карточки в разделах, карточка пароля,
  карточка ошибки с полями «Порт»/«Повторить».
- Остановка: `SIGTERM`, ожидание до 5 с, затем `SIGKILL`; порт освобождается.
- Понятные ошибки: занятый порт («Порт N уже занят…»), неверный пароль,
  отсутствующее хранилище (`byokdock init`), отсутствующие файлы бандла.
- Журнал показывает stdout/stderr Node и служебные строки приложения (без
  секретов), последние 400 строк.

### Keychain

- Сервис `ru.byokdock.app`, аккаунт `vault-password`, класс generic password,
  `kSecAttrAccessibleWhenUnlocked`.
- Первый запуск без сохранённого пароля: веб-карточка «Введите пароль
  хранилища» (`type=password`, значение сразу очищается и уходит в Swift →
  stdin Node). Пароль сохраняется в Keychain **только после успешного старта
  сервера** и ответа `/health`.
- Следующие запуски: пароль читается из Keychain и передаётся серверу; при
  успехе — авто-разблокировка без ввода.
- Если сервер отверг сохранённый пароль (изменился vault): запись удаляется из
  Keychain, показывается ошибка, пароль запрашивается снова.
- «Забыть пароль» в веб-настройках («Keychain») удаляет запись из Keychain и
  пароль из памяти приложения. Уже запущенный сервер продолжает работать; после
  остановки или перезапуска сервера (и при следующем запуске приложения) пароль
  нужно ввести снова.
- Keychain не используется при сборке и в автотестах; пароль не логируется.
- **Ограничение ad-hoc подписи:** после пересборки приложения macOS может
  запросить доступ к созданной ранее записи Keychain или отказать в нём
  (ACL привязан к подписи). Тогда нажмите «Забыть пароль» и введите пароль
  заново. Это ожидаемое поведение ad-hoc/неподписанного Developer ID билда.

### Удалённый сервер по SSH (v0.5.0)

- **Режим:** `ServerMode` (`local`/`remote`) в `AppSettings` (`server.mode`);
  активен один сервер. Переключатель — в веб-UI («Обзор» и «Настройки →
  Активный сервер»), через мост `mode.set`. `AppState.switchModeAsync`:
  local → remote останавливает локальный сервер и подключает удалённый;
  remote → local закрывает туннель и запускает локальный заново. `ServerController`
  не стартует локальный сервер в удалённом режиме (`guard isLocalMode`).
  Локальные порт/LAN/Keychain не изменились.
- **Профиль:** один `RemoteProfile` в `UserDefaults` (`remote.profile`): alias из
  `~/.ssh/config` **или** ручные `host`/`port`/`user`/`identityFile`; `remotePort`
  (8787), `command`/`byokdockPath` (`byokdock`), `localPort` (0 = свободный
  авто). Секретов в профиле нет; `~/.ssh/config` приложение не читает и не
  меняет (alias передаётся ssh как цель).
- **SSH:** только системный `/usr/bin/ssh`, `Process` + массив аргументов (без
  shell-склейки), `-o BatchMode=yes`, `ConnectTimeout=10`,
  `ServerAliveInterval=30`, `ServerAliveCountMax=3`,
  `StrictHostKeyChecking=yes`. `sshpass` не используется; пароли SSH и ключи не
  запрашиваются и не хранятся. Неизвестный/изменённый host key → понятная
  ошибка с инструкцией `ssh <host>` / `ssh-keygen -R <host>`; нет ключа в
  агенте → подсказка `ssh-add --apple-use-keychain …`.
- **Проверка:** `ssh … bash -lc '…'` проверяет `command -v byokdock` и
  `curl http://127.0.0.1:<remotePort>/health`; ошибки: нет byokdock, host key,
  ключ, таймаут, refused, DNS. Remote command экранируется (`shellSingleQuote`),
  путь/команда валидируются.
- **Запуск/переиспользование:** если remote `/health` уже отвечает — второй
  `serve` не запускается, поднимается только туннель (`remoteWasReused`).
  Иначе пароль удалённого vault запрашивается в веб-карточке (`type=password`,
  только в памяти) и через stdin ssh выполняется
  `IFS= read -r BYOKDOCK_REMOTE_PASSWORD`, затем
  `printf '%s\n' "$BYOKDOCK_REMOTE_PASSWORD" | nohup <byokdock> serve
  --password-stdin --port <remotePort> >/dev/null 2>&1 &`; переменная
  очищается. Пароль не попадает в argv/файлы/логи; при пустом пароле — код 42.
  Готовность — remote `/health` по SSH до 20 с. Если не дождались — ошибка с
  просьбой запустить вручную, без «полузапуска».
- **Туннель:** `ssh -N -o ExitOnForwardFailure=yes -L
  127.0.0.1:<localPort>:127.0.0.1:<remotePort> <host>` — только loopback.
  Веб-UI в приложении загружается из бандла и ходит к удалённому API через
  мост-прокси на `http://127.0.0.1:<localPort>`; «В браузере» открывает
  `http://127.0.0.1:<localPort>/`, когда туннель активен. Готовность —
  `/health` через туннель до 20 с. Падение туннеля → `error` с классификацией
  stderr; `restartTunnel` переподнимает только туннель.
- **Отключение и остановка:** «Отключить» закрывает только туннель (удалённый
  сервер может остаться работать, это видно в статусе). «Остановить удалённый
  сервер» доступна только для процесса, запущенного этим приложением: по
  сохранённому PID, с проверкой `ps -p <pid> -o command=` на `byokdock`,
  `SIGTERM` → `SIGKILL`, с подтверждением. Чужой/переиспользованный сервер не
  останавливается.
- **Пароль удалённого vault:** Keychain macOS, сервис `ru.byokdock.app`, аккаунт
  `remote-vault-password.<alias|user@host.port>` (по профилю); сохраняется
  только после успешного подключения и при включённом переключателе (по
  умолчанию включён). «Забыть пароль» удаляет запись и пароль из памяти.
  Пароль не логируется.
- **Тесты:** `scripts/test-macos-remote.sh` — 61 структурная проверка + 192
  Swift-проверки (`RemoteSelfTest`) с фейковым `ssh` во временных каталогах:
  health уже отвечает → только туннель; down + пароль → stdin/argv/лог;
  ошибки host key/нет byokdock/start_fail/туннель упал/таймаут; stop только
  своим PID; переиспользование; Keychain fake store; `switchMode`-хранилище.
  Реальный SSH, `~/.ssh/config`, ключи и Keychain в тестах не используются.
- **Не проверялось на реальном хосте:** см. `docs/v0.5.0.md` — главный
  непроверенный участок это доставка пароля в `nohup serve --password-stdin`
  через stdin ssh и переживание процессом закрытия SSH-сессии; перед
  использованием на реальном устройстве нужен ручной прогон.

### Визуал v0.6.0: локальный UI из бандла

- **Единственное окно** — `WKWebView` на всё окно с локальным веб-UI по схеме
  `byokdock://app/index.html`. Нативной панели `AppHeaderView`, окна настроек
  `SettingsView`, `NativeControls`, `RemoteSettingsView` и `RemoteStatusBadge`
  больше нет; нативные экраны пароля/ошибок/журнала удалены.
- **Локальная схема:** `LocalUISchemeHandler` (`WKURLSchemeHandler`) отдаёт
  только белый список файлов из `Contents/Resources/app/public/`: `/` и
  `/index.html`, `/ui.css`, `/ui.js`. Любой другой путь, `..`, percent-encoding,
  обратный слэш, NUL → 404. MIME-типы с `charset=utf-8`, CSP только `'self'`.
- **JS-мост `byokdock`:** `WKScriptMessageHandlerWithReply` через
  `addScriptMessageHandler(_:contentWorld:.page,name:)`, доступен только
  main frame с origin `byokdock://app`. Команды: `status`,
  `server.start/stop/restart`, `password.submit/forget`, `settings.get/set`,
  `mode.set`, `remote.check/connect/disconnect/stop/restart`, `api.request`
  (прокси к `/api/*` и `/health` на loopback), `open.browser`, `log.get`.
  Пароль/токен не возвращаются и не логируются; shell-строк из JS нет; CORS не
  открывается.
- **`traffic lights` и верхняя зона:** окно сохраняет `fullSizeContentView`,
  прозрачный titlebar, `toolbar = nil`; нативные `traffic lights` остаются
  поверх. В CSS приложения `--app-top-safe: 40px` (`html[data-app="1"]`):
  сайдбар и `.main` получают дополнительный верхний отступ, фиксированная
  полоса `.app-top-safe` закрывает верхнюю зону фоном. `WindowDragHandleView`
  (NSView над `WKWebView` от x = 84 pt, высота 40 pt) тянет окно за свободную
  часть верхней полосы, не перехватывая кнопки. `isMovableByWindowBackground`
  сохранён.
- **Тема:** нейтральная палитра из `public/ui.css`, акценты
  neutral/amber/blue/mint/violet. `byokTheme` (`MutationObserver` на
  `data-theme`/`data-accent`) шлёт resolved/accent/pref/accents и CSS-переменные;
  `ThemeSync` обновляет `NativeTheme` и `NSWindow.appearance`. Ключи —
  `byokdock_theme`, `byokdock_accent`. До загрузки UI — системная тема;
  последняя сохранена в `UserDefaults` (`native.lastTheme`,
  `native.lastAccent`, `native.lastThemePreference`). `ThemeSync.setPreferences`
  доступен из `settings.set`.

### Окно, меню-бар и жизненный цикл

- Обычное окно (минимум 1000×720) + иконка в строке меню в стиле логотипа сайта (три полосы и точка, template); иконка
  видна всё время, пока процесс запущен.
- Минимальное меню иконки: «Открыть BYOK Dock», строка статуса (локальный или
  удалённый), «Выйти полностью». Все действия сервера, режимы, настройки и
  журналы — в веб-UI.
- Красная кнопка окна и ⌘Q **не завершают** приложение: окно скрывается
  (`orderOut`), сервер и иконка продолжают работать. `applicationShouldTerminate`
  возвращает `.terminateCancel`, пока не запрошен полный выход.
- Полный выход — только пункт «Выйти полностью»: если сервер работает, сначала
  короткое подтверждение, затем остановка сервера (до 5 с) и `NSApp.terminate`.
- Повторный запуск приложения (single instance): `LSMultipleInstancesProhibited`
  в `Info.plist` + проверка в `applicationWillFinishLaunching`; второй процесс
  отправляет distributed notification, активирует существующий и выходит, а
  существующее окно показывается.
- При выключении/перезагрузке Mac (`willPowerOffNotification`) выход системы не
  блокируется; сервер получает SIGTERM.
- Клик по иконке в Dock при скрытом окне снова показывает окно
  (`applicationShouldHandleReopen`).

### Настройки (в веб-UI)

- **Доступ:** в локальном UI приложения настройки подключения доступны без
  ключа хаба (через мост); в браузере/LAN они требуют ключ, без ключа — только
  тема/акцент.
- **Оформление:** тема (светлая/тёмная/системная) и акцент — `localStorage`,
  без ключа.
- **Активный сервер:** переключатель «Локальный / Удалённый (SSH)», статусы
  обоих серверов; описание последствий переключения.
- **Локальный сервер:** порт (по умолчанию 8787, 1…65535; предупреждение, что
  нужно повторить Hermes-sync; применение перезапускает сервер, если он
  работает/в ошибке), LAN-доступ (по умолчанию выключен; большое подтверждение:
  только локальная сеть, HTTP без шифрования, доступ по ключу хаба; красное
  предупреждение и LAN-адреса при включении; выключение возвращает `127.0.0.1`),
  статус, «Запустить/Остановить/Перезапустить», «В браузере»; карточка пароля
  при `needsPassword`; при ошибке — текст и поле «Порт».
- **Удалённый сервер (SSH):** профиль (alias или ручные host/порт/пользователь/
  ключ), порт BYOK Dock, команда/путь, локальный порт туннеля; «Сохранить
  профиль», «Проверить подключение», «Подключить»; состояние туннеля,
  «Отключить туннель», «Переподнять туннель», «Остановить удалённый сервер» с
  подтверждением; чекбокс сохранения пароля удалённого vault в Keychain;
  предупреждения про SSH/known_hosts/ssh-agent, пароль только через stdin и
  loopback-туннель.
- **Keychain:** статус локального и удалённого пароля, «Забыть пароль» (мост
  `password.forget`).
- **Models:** формат ID в `/v1/models` (`alias/model` ↔ `[провайдер] название`) —
  требует запущенный сервер и ключ хаба.
- **О приложении:** версия/сборка, `byokdock://app/index.html`, адрес сервера,
  папка данных (`~/.config/byokdock`), журналы сервера/SSH (`log.get`), кнопка
  «Открыть в браузере» (только loopback, если сервер запущен).

### WKWebView и ATS

- `WKWebView` загружает только локальный UI из бандла: `byokdock://app/index.html`.
  Навигационный делегат разрешает только `byokdock://app/…`
  (`LocalUIScheme.isAppURL`), всё остальное (`http(s)`, `file:`, `javascript:`,
  другой host/схема) отменяет и пишет строкой в журнал. `WKUIDelegate` не
  создаёт новых окон; внешние ссылки не открываются.
- CORS не нужен: в приложении API-запросы идут через мост-прокси
  `api.request` к `http://127.0.0.1:<порт>` (локальный `URLSession`), в
  браузере/LAN — same-origin `fetch`. Заголовок `Access-Control-Allow-Origin`
  сервер не добавляет.
- `Info.plist`: `NSAppTransportSecurity` = `NSAllowsLocalNetworking: true` +
  `NSExceptionDomains` только для `localhost` и `127.0.0.1`
  (`NSExceptionAllowsInsecureHTTPLoads: true`). `NSAllowsArbitraryLoads` и
  `NSAllowsArbitraryLoadsInWebContent` **не** используются.
- Внешние ссылки из приложения не открываются. Кнопка «В браузере»/
  `open.browser` открывает только `http://127.0.0.1:<порт>/` активного сервера.
- При остановленном сервере `WKWebView` остаётся загруженным: веб-UI сам
  показывает офлайн-карточки (статус, пароль, ошибка с портом), а не нативную
  заглушку. `webViewWebContentProcessDidTerminate` перезагружает локальный UI.

### Подпись, entitlements, ограничения

- Подпись **ad-hoc** (`Signature=adhoc`), без Developer ID и без нотаризации:
  на этом Mac приложение запускается, на другом Mac Gatekeeper покажет
  предупреждение («Не удалось проверить разработчика»). Для распространения
  нужен Developer ID + notarization — вне рамок v0.3.0.
- **App Sandbox отключён** (entitlements — пустой словарь). Причина: приложению
  нужно запускать встроенный Node из `Contents/Resources`, слушать loopback (а
  при явном LAN — `0.0.0.0`) и обращаться к Keychain. Включать sandbox без
  отдельных проверенных entitlements (network server/client, файлы, Keychain)
  в v0.3.0 не стали, чтобы не сломать запуск сервера. Других entitlements нет.
- Вложенный Node — официальный бинарник Node.js Foundation с его подписью;
  внешняя ad-hoc подпись запечатывает бандл, не переподписывая Node.
- Нет HTTPS, DMG, автообновления, App Store, мобильного адаптива.

## Ручной чек-лист (этап E, НЕ выполнялся при сборке)

Запускать только по отдельной команде пользователя. При сборке приложение не
запускалось, Keychain не использовался, реальный `~/.config/byokdock` и
работающий сервер на 8787 не затрагивались.

1. Открыть `/Applications/BYOK Dock.app`: окно, иконка в строке меню, сервер
   стартует сам, веб-UI v0.2 загружается.
2. Первый запуск: ввести пароль хранилища → сервер запускается, пароль в
   Keychain. Перезапустить приложение — пароль не спрашивается. Ввести неверный
   пароль — ошибка и повторный запрос.
3. Закрыть окно → сервер и иконка живы. ⌘Q → окно скрыто, сервер и иконка живы.
   «Выйти полностью» в меню иконки → сервер остановлен, процесс завершён.
4. «Остановить / Запустить / Перезапустить» из окна и меню; статус корректен.
5. Сменить порт: предупреждение о Hermes-sync; сервер слушает новый порт;
   веб-UI открывается на новом порту; повторить Hermes-sync.
6. LAN: по умолчанию выключен; включение — большое предупреждение; доступ с
   другого устройства по ключу хаба; выключение возвращает `127.0.0.1`.
7. «Забыть пароль»; закрытие/повторный запуск.
8. Проверить, что `~/.config/byokdock` и `~/.hermes/config.yaml` не сломаны.
9. Внешние ссылки в веб-UI не открываются; при остановленном сервере —
   заглушка.

### Ручной чек-лист v0.6.0 (НЕ выполнялся)

GUI не запускался, `.app` не открывался, Keychain и реальный сервер не
использовались; установка в `/Applications` — на координаторе.

1. Запуск `macos/build/BYOK Dock.app`: окно с веб-UI из бандла, нативной
   шапки/окна настроек нет; `traffic lights` не перекрывают логотип/кнопки на
   1000 px и при увеличении; окно тянется за верхнюю полосу, кнопки работают.
2. Сервер остановлен: сайдбар и разделы видны; «Провайдеры»/«Модели»/Hermes
   показывают «Сервер остановлен» + «Запустить»; «Настройки» открываются;
   «Обзор» показывает панель сервера.
3. Ввод пароля vault в веб-карточке: сервер стартует, данные грузятся, пароль
   в Keychain; перезапуск приложения — автостарт без вопроса. Неверный пароль
   и занятый порт — сообщение, поля «Порт»/«Повторить».
4. Без byok-ключа: «Провайдеры»/«Модели»/Hermes показывают карточку «Введите
   byok-ключ»; после ввода данные загружаются; ключ в `sessionStorage`;
   «Забыть ключ вкладки» очищает.
5. «Настройки» в приложении: тема/акцент, порт (перезапуск/предупреждение),
   LAN (большое подтверждение), SSH-профиль, Keychain, «О приложении»,
   журналы — всё через мост, без ключа.
6. Браузер/LAN: настройки подключения требуют ключ; без ключа только тема и
   акцент; мост `byokdock` в браузере отсутствует.
7. Остановка сервера: UI остаётся, показывает офлайн; повторный запуск.
8. Remote-режим: переключение из веб-UI, пароль удалённого vault в карточке,
   туннель, remote-данные через мост, отключение/остановка, возврат local.
9. Закрытие окна/⌘Q/полный выход, меню-бар, single instance — как в v0.5.0;
   `~/.config/byokdock` и `~/.hermes/config.yaml` не сломаны.

### Ручной чек-лист v0.4.0 (не выполнялся)

1. Нет отдельной системной строки; `traffic lights` встроены в верхнюю панель;
   логотип, статус и кнопки не перекрыты на ширине 1000 px и при увеличении.
2. Тёмная/светлая/системная тема и пять акцентов: панель, экран пароля,
   настройки и веб-UI выглядят единообразно; переключение темы/акцента в веб-UI
   меняет нативную панель.
3. Окно тянется за панель; кнопки `traffic lights` работают; закрытие/скрытие
   окна и возврат из меню-бара работают как раньше.
4. Сервер запускается/останавливается/перезапускается; статус, LAN-предупреждение,
   настройки порта и Keychain работают как в v0.3.0.
5. Минимальный размер 1000×720, длинный статус/alias и LAN-бейдж не ломают панель.

### Ручной чек-лист v0.5.0 (не выполнялся)

Нужен второй Mac/Linux с заранее установленным BYOK Dock и настроенным SSH
(ключ в ssh-agent, хост в `~/.ssh/config` или вручную). Приложение не должно
менять `~/.ssh/config`, ключи и чужие сервисы.

1. Профиль alias: «Настройки → Удалённый сервер» → alias → «Проверить
   подключение» → «SSH работает, byokdock найден…». То же для ручных
   host/port/user/identityFile.
2. Неизвестный host key → понятная ошибка с `known_hosts` и `ssh <host>`;
   ключ не в агенте → подсказка `ssh-add --apple-use-keychain`; нет byokdock →
   ошибка про команду/путь. Проверка `known_hosts` не отключается.
3. Удалённый сервер уже работает → «Подключить» поднимает только туннель,
   второй `serve` не появляется (`ps` на удалённом хосте), веб-UI открывается
   через `http://127.0.0.1:<local>/`.
4. Удалённый сервер не запущен → запрос пароля удалённого vault → сервер
   стартует в фоне, туннель поднимается, UI открывается. В `ps`/логах/истории
   пароля нет; после успеха он в Keychain (если включено).
5. «Отключить» закрывает туннель, удалённый сервер остаётся; повторное
   «Подключить» переиспользует его. «Остановить удалённый сервер» останавливает
   только запущенный приложением PID (проверить чужой сервис — не тронут).
6. Переключатель «Локальный / Удалённый»: активен один сервер; локальный
   останавливается/запускается; настройки порта/LAN/профиля сохраняются после
   перезапуска приложения; Hermes-sync локального режима не сломан.
7. Ошибка SSH (host key / нет byokdock) → кнопка «Вернуться в локальный режим»
   возвращает локальный сервер.
8. «Забыть пароль» удаляет запись Keychain; после перезапуска пароль
   спрашивается снова. Пароль не появляется в «Журнале SSH» и консоли.

## Если сборка/подпись/ATS упирается в ограничение

- Если `xcodebuild` падает с ошибкой подписи — проверить, что сборка идёт с
  `CODE_SIGNING_ALLOWED=NO` (скрипт делает это сам), а ad-hoc подпись — отдельным
  `codesign --force --sign -`.
- Если ATS блокирует локальный HTTP — проверить `NSAllowsLocalNetworking` и
  исключения `localhost`/`127.0.0.1` в `Info.plist` (verify-скрипт проверяет их
  наличие). Не добавлять `NSAllowsArbitraryLoads`.
- Если встроенный Node не запускается из-за подписи — проверить
  `codesign --verify --strict Contents/Resources/node`; при необходимости
  пересобрать staging (`stage-runtime.sh` подпишет Node ad-hoc только если
  официальная подпись недействительна).
- Blocker’ов сборки/подписи/ATS не возникло: 58 проверок бандла пройдены для
  `macos/build/BYOK Dock.app` (v0.8.0, build 8; `xcodebuild Release` — 0
  Swift-предупреждений); установка в `/Applications` не выполнялась
  (координатор).

## Интеграции v0.7.0

В разделе «Интеграции» 18 карточек: 11 auto (Hermes Agent, OpenCode, Aider,
Goose, Crush, Qwen Code, Continue, Cline, Roo Code, Kilo Code, LibreChat) и 7
copy (OpenHands, Open WebUI, LobeChat, Msty, Jan, Chatbox, Cherry Studio).
Auto пишут конфиги через `IntegrationWriter` с бэкапом `*.byokdock.bak-…`
(0600), маркером `BYOK_DOCK`, идемпотентностью, откатом при ошибке и
восстановлением из последнего бэкапа; Cline/Roo/Kilo/Goose — экспериментальные
с fallback в копирование при несовпадении схемы. Пути только от HOME по
allowlist id, symlink за пределы HOME запрещён. Мост дополнен командами
`integrations.list/preview/apply/restore/status` (только локальный UI:
`byokdock://app` или `file`-origin `index.html` из public бандла); браузер/LAN
их не имеют. Ключ не логируется и не возвращается в ответах. Подробности:
`docs/v0.7.0.md`, `docs/security.md`. Проверки: `scripts/test-macos-integrations.sh`
(349 проверок на временном HOME), `scripts/test-macos-ui.sh` (281 PASS),
`scripts/test-macos-devices.sh` (DeviceSelfTest — 110 PASS, TeamSelfTest —
42 PASS, структурные — 30 PASS), `xcodebuild Release` без
Swift-предупреждений, `verify-macos-bundle.sh` (58 PASS для v0.8.0).

## Устройства и команда v0.8.0 (LAN-MVP)

В приложении появился раздел «Настройки → Устройства и команда» и карточка
статуса в «Обзоре». Удалённое устройство BYOK Dock (macOS/Linux, headless-агент
`byokdock device agent --allow`) спаривается по одноразовому 6-значному коду
(120 с, 5 попыток), QR (`byokdock://pair?...`, PNG генерируется CoreImage) и
подтверждению на удалённом. Канал — TLS 1.3 с самоподписанным сертификатом
устройства, pin = SHA-256(SPKI), взаимная подпись Ed25519; отдельный LAN-порт
агента (по умолчанию 8788, не 8787), только loopback/частные адреса. В открытом
пакете discovery (UDP 8789) нет секретов. Мост `byokdock` дополнен командами
`device.*`, `team.*`, `remote.*` с белым списком и строгой валидацией
(`BridgeDeviceParser`); они доступны только локальному UI приложения, браузер и
LAN мост не получают. `DeviceAgentController` запускает Node-runtime
`byokdock device runtime --stdio` (JSON по pipe) и обрабатывает события
`server.control` через локальный `ServerController` (пароль vault в Node не
попадает) и `pairing.pending` (подтверждение в UI). `remote.open` открывает
только `http://127.0.0.1:<порт>/`.

Локально проверено: `scripts/test-macos-devices.sh` (DeviceSelfTest — 110 PASS,
TeamSelfTest — 42 PASS, структурные — 30 PASS), `scripts/test-macos-ui.sh`
(281 PASS), `scripts/test-macos-remote.sh` (192 PASS),
`scripts/test-macos-integrations.sh` (22 PASS). Реальная пара устройств в LAN,
живое GUI и Linux-агент не проверялись; установка в `/Applications` — на
координаторе. Подробности и ограничения: `docs/v0.8.0.md`, `docs/security.md`.

## Синхронизация, BYOK-ключи и голосование v0.9.0

Раздел «Настройки → Устройства и команда» дополнен карточками «BYOK-ключи»,
«Голосование за удаление» и «Синхронизация vault». Мост `byokdock` дополнен 10
командами (`keys.create`, `keys.personal.set`, `keys.reveal`, `keys.receive`,
`keys.settings.set`, `vote.start`, `vote.cast`, `vote.settings.set`, `sync.now`,
`sync.resolve`) — всего 29 команд в `BridgeDeviceParser` с проверкой типов,
длин, форматов id (`key_…`, `vote_…`, `provider:<alias>`), `choice`
(`yes/no/skip`), `keyKind` (`provider/byok`), `deadlineKind`
(`duration/datetime`) и числовых диапазонов. Таймауты: `sync.now` — 120 с,
`keys.receive` — 60 с. `vault.setPassword` в allowlist JS-моста **не входит**:
пароль vault для шифрованной синхронизации `DeviceAgentController` передаёт
только в stdin собственного процесса runtime (строка не логируется; в UI и LAN
не отдаётся). Если пароль не разблокирован и не сохранён в Keychain, sync
переносит только шифртекст.

При открытом приложении активное голосование показывается оверлеем почти на всё
окно приложения (внутри WKWebView, не системное окно) с текстом «Устройство …
собирается удалить …» и кнопками «Да / Нет / Пропустить»; опрос статуса идёт на
любом экране. При попытке удалить изначальный ключ в команде — экран «Вы не
можете удалить ключ сами» с настройками голосования и выбором срока. При
создании/показе BYOK-ключа значение показывается один раз (модалка очищается
при закрытии), в DOM/статусе нет хешей и сырых секретов.

Проверено без запуска GUI: `scripts/test-macos-devices.sh` (DeviceSelfTest —
155 PASS, TeamSelfTest — 68 PASS, структурные — 30 PASS),
`scripts/test-macos-ui.sh` (310 PASS: структура UI/моста + NativeThemeSelfTest
129 + AppBridgeSelfTest 208), `scripts/test-macos-remote.sh` (192 PASS),
`scripts/test-macos-integrations.sh` (349 + 22 PASS), `npm test` (114/114),
`xcodebuild Release` — успешно, Swift-компилятор без предупреждений,
`verify-macos-bundle.sh` — 59 PASS для `macos/build/BYOK Dock.app`
(v0.9.0, build 9). Установка в `/Applications` не выполнялась; ручной GUI-прогон
на 2–3 устройствах и системные уведомления macOS не проверялись/не
реализованы (только in-app оверлей). Подробности: `docs/v0.9.0.md`,
`docs/security.md`.


## Usage-ledger, лимиты и аналитика v0.10.0

Веб-UI получил раздел **«Аналитика»** (пункт в сайдбаре и `view-analytics`):
периоды «Сегодня / 7 / 30 / 90 дней», карточки токенов/запросов/доли
`estimated`, график по времени, таблицы по ключам, устройствам, команде,
моделям и провайдерам, таблица лимитов с использовано/остатком/сбросом и
форма настройки лимита (период, лимит, soft/hard, включён). Пустой период и
«Нет прав на аналитику» показываются текстом. Маски и сырые ключи в DOM не
выводятся.

Новых команд Swift/JS-моста не добавлено: UI ходит в `GET /api/usage`,
`GET|POST /api/usage/limits`, `DELETE /api/usage/limits/<keyId>` через
существующий `api.request` моста `byokdock` (в браузере — `fetch`), а права
проверяются на Node-сервере. `AppBridge.validateAPIPath` уже разрешает любой
`/api/*`; `api.request` возвращает JSON без секретов. Встроенный Node-runtime
бандла получает `usageHome` из `$BYOKDOCK_HOME` (`--password-stdin`), поэтому
ledger (`usage/*.jsonl`) и `usage-limits.json` лежат рядом с `config.json` и
`vault.enc`, но отдельно от vault. В `project.yml` добавлено
`EXTRACT_APP_INTENTS_METADATA: NO` (у приложения нет AppIntents; убирает
служебное предупреждение `appintentsmetadataprocessor`, сборка — 0 warnings).

Проверено без запуска GUI: `npm test` — 128/128, `npm run check` — без ошибок,
`scripts/test-macos-ui.sh` — 323 PASS (структура UI/моста + NativeTheme 129 +
AppBridgeSelfTest 208), `scripts/test-macos-devices.sh` — DeviceSelfTest 155,
TeamSelfTest 68, структурные 30, `scripts/test-macos-remote.sh` — 192 PASS,
`scripts/test-macos-integrations.sh` — 349 + 22 PASS, `xcodebuild Release` —
успешно, 0 предупреждений, `verify-macos-bundle.sh` — 63 PASS для
`macos/build/BYOK Dock.app` (0.10.0, build 10). Установка в `/Applications`,
GUI-прогон и снимок `versions/v0.10.0` — за координатором. Подробности:
`docs/v0.10.0.md`, `docs/security.md`.

## Аккаунты, подтверждение ключа, публичная аналитика и relay v0.11.0

Веб-UI получил раздел **«Аккаунт»** (пункт в сайдбаре, `view-account`,
`accountContent`): вход/регистрация (логин + пароль, поля `type="password"`),
профиль и сессии, привязка этого устройства и восстановление потерянного
устройства, подтверждение подключения BYOK-ключа (одноразовый код
показывается один раз; «Подтвердить в профиле»; отмена), настройки публичной
аналитики (по умолчанию выключена, только агрегаты, без промптов/ответов),
интернет-режим (relay: URL/канал/ключ, предупреждение о метаданных и
незашифрованном трафике без E2E, ключ не возвращается в UI). Сессионный токен
аккаунта хранится только в `sessionStorage` вкладки; пароль не хранится в
состоянии и не выводится.

Новых команд Swift/JS-моста не добавлено: аккаунт-UI ходит в `/api/account/*`
и `/api/public/analytics/<slug>` через существующий `api.request` моста
`byokdock` (в браузере — `fetch`); `BridgePolicy.validateAPIPath` уже разрешает
`/api/*`, а `api.request` принимает token (ключ хаба или сессию аккаунта).
`AppBridge` только обновлён fallback-версией `0.11.0`. Встроенный Node-runtime
бандла получил новые модули: `src/accounts.mjs`, `src/public-analytics.mjs`,
`src/relay-ws.mjs`, `src/relay.mjs`, `src/relay-config.mjs`; `byokdock serve`
поднимает relay-агент только при явно включённом `relay.json`. Приложение
по-прежнему не запускает GUI/агент само по себе; установка в `/Applications`
не выполнялась (сборка с `BYOKDOCK_SKIP_INSTALL=1`).

Проверено без запуска GUI: `npm test` — 144/144, `npm run check` — без ошибок,
`scripts/test-macos-ui.sh` — 353 PASS (структура UI/моста + NativeTheme +
AppBridgeSelfTest 208), `scripts/test-macos-devices.sh` — DeviceSelfTest 155,
TeamSelfTest 68, структурные 30, `scripts/test-macos-remote.sh` — 192 PASS,
`scripts/test-macos-integrations.sh` — 349 + 22 PASS, `xcodebuild Release` —
успешно, Swift-компилятор без предупреждений (в журнале только системные
сообщения Xcode о CoreSimulator/AppIntents), `verify-macos-bundle.sh` — 68
PASS для `macos/build/BYOK Dock.app` (0.11.0, build 11). Установка в
`/Applications`, GUI-прогон и снимок `versions/v0.11.0` — за координатором.
Windows-версия и мобильный пульт не реализованы. Подробности:
`docs/v0.11.0.md`, `docs/security.md`.


## Команды, связки и визуал v0.12.0

- `team.json` — schemaVersion 2: коллекция команд (`teams[]`) и одна связка
  (`link`), активная группа (`activeId`); миграция v0.11 автоматически делает
  старую команду первой (название сохраняется), связки после миграции нет.
- Левый сайдбар — сворачиваемые группы «Связки»/«Команды» (состояние в
  `localStorage`), пункты создания/вступления и «Связка/Команда "Название"»;
  отдельные экраны `view-link-create`, `view-link`, `view-team-create`,
  `view-team-join`, `view-team` с полноценными разделами активной группы.
- Названия 1–40 символов, по умолчанию «Моя связка»/«Моя команда»;
  переименование владельцем или с правом `team.manage`.
- Локальные аккаунты: у участников показывается «Аккаунт: …» (или «Локальный
  аккаунт не привязан»); облачных аккаунтов нет.
- Мост: `team.activate`, необязательный `teamId` у команд команды, название до
  40; allowlist `BridgeDeviceParser` расширен до 30 команд.
- Открытый визуал A+B: 12-колоночная сетка с разными спанами, открытые секции,
  обновлённые палитра/типографика; тёмная/светлая темы и акценты сохранены.
- Проверено без запуска GUI: `npm test` — 154/154, `npm run check` — без ошибок,
  `scripts/test-macos-ui.sh` — 398 PASS, `scripts/test-macos-devices.sh` —
  DeviceSelfTest 163, TeamSelfTest 70, структурные 30,
  `scripts/test-macos-remote.sh` — 192 PASS,
  `scripts/test-macos-integrations.sh` — 349 + 22 PASS, `xcodebuild Release` —
  успешно, без предупреждений компилятора (в журнале только системное
  сообщение Xcode окружения), `verify-macos-bundle.sh` — 68 PASS для
  `macos/build/BYOK Dock.app` (0.12.0, build 12). Установка в `/Applications`,
  GUI-прогон и снимок `versions/v0.12.0` — за координатором. Подробности:
  `docs/v0.12.0.md`, `docs/security.md`.

## Ключи, группы и лимиты v0.13.0

- Три типа BYOK-ключей: командный (`team`), личный в команде (`personal`) —
  оба привязаны к команде (`team-keys.json` schemaVersion 2, `teamId`), и
  полностью личный вне команды (`personal-outside`, отдельный
  `personal-keys.json`, не синхронизируется и не голосуется).
- Лимиты только на командный и личный в команде BYOK-ключи; на изначальные
  ключи провайдеров и на `personal-outside` лимит поставить нельзя. Для
  командного ключа — общий лимит + лимиты групп/устройств/аккаунтов, действует
  самый строгий (block > warn > allow).
- Группы внутри каждой команды: встроенные «Основные пользователи»/«Участники»
  и свои из устройств/аккаунтов; право `limits.manage` (по умолчанию только
  владелец, владелец может выдать любому, но не выше владельца).
- UI: карточка «Личный BYOK-ключ вне команды» в «Аккаунте», «Группы команды» на
  экране команды/связки, лимиты пользователей/групп в «Аналитике».
- Мост/Swift: `team.group.create/update/delete`, `keys.outside.create/set/reveal`;
  `BridgeDeviceParser` — 9 прав (добавлено `limits.manage`), строгий разбор
  `groupId`, списков устройств/аккаунтов.
- Проверено без запуска GUI: `npm test` — 162/162, `npm run check` — без ошибок,
  `scripts/test-macos-ui.sh` — 421 PASS, `scripts/test-macos-devices.sh` —
  DeviceSelfTest 175, TeamSelfTest 70, структурные 30,
  `scripts/test-macos-remote.sh` — 192 PASS,
  `scripts/test-macos-integrations.sh` — 349 + 22 PASS, `xcodebuild Release` —
  успешно, `verify-macos-bundle.sh` — 69 PASS для `macos/build/BYOK Dock.app`
  (0.13.0, build 13). Установка в `/Applications`, GUI-прогон и снимок
  `versions/v0.13.0` — за координатором. Подробности: `docs/v0.13.0.md`,
  `docs/security.md`.

## v0.14.0

- macOS-версия 0.14.0 — то же, что 0.13.0 по функциям, без изменений логики;
  изменены только номер версии и build (14). Пересобрана и проверена в GitHub
  Actions (`macos-15`); архив `BYOK Dock-0.14.0-macos-arm64.zip` приложен к
  релизу **BYOK Dock v0.14.0**.
- В релиз также входит Windows-версия 0.14.0 (Electron-оболочка в `windows/`).
  Подробности: `docs/v0.14.0.md`, `windows/README.md`.


