# BYOK Dock для macOS (v0.5.0)

Нативное macOS-приложение: **SwiftUI** + **WKWebView** с существующим веб-UI
v0.2 + **встроенный Node-сервер**. Это не Electron: оболочка лёгкая, а Node и
файлы сервера лежат внутри `.app`, поэтому установленный Node.js пользователю не
нужен.

- Bundle ID: `ru.byokdock.app`
- Display name: `BYOK Dock`
- Версия приложения: `0.5.0` (встроенный сервер не менялся — `0.3.0`)
- Минимальная ОС: macOS 14.0, только arm64
- Установка: `/Applications/BYOK Dock.app` (v0.5.0 собирается в `macos/build/BYOK Dock.app`)

## Состав

```text
macos/
  project.yml               # XcodeGen: target BYOKDock
  Info.plist                # версия, ATS, LSMultipleInstancesProhibited, иконка
  BYOKDock.entitlements     # пустой словарь: без App Sandbox (см. ниже)
  Sources/BYOKDock/
    BYOKDockApp.swift       # @main, сцена Window, команда «Настройки…»
    AppDelegate.swift       # жизненный цикл, single instance, автозапуск сервера
    AppState.swift          # общее состояние, окно, «Выйти полностью»
    AppSettings.swift       # порт и LAN (UserDefaults, без секретов)
    ServerConfig.swift      # пути, порт, argv, allowlist WKWebView, LAN IP
    ServerController.swift  # Process: старт/стоп/перезапуск, /health, журнал
    KeychainStore.swift     # Keychain: ru.byokdock.app / vault-password
    RootView.swift          # AppHeaderView + WKWebView + заглушки + ввод пароля + журнал
    AppHeaderView.swift     # единая верхняя панель 54 pt: traffic lights, бренд, статус, кнопки
    NativeTheme.swift       # токены темы/акцентов (ui.css), геометрия, JS-мост-спецификация
    ThemeSync.swift         # синхронизация темы/акцента с веб-UI (WKScriptMessageHandler)
    NativeControls.swift    # кнопки/переключатель/поля/карточки/логотип в стиле веб-UI
    SettingsView.swift      # порт, LAN, Keychain, «О приложении» в стиле веб-UI
    RemoteProfile.swift     # профиль SSH (alias/manual), ServerMode, UserDefaults
    SSHCommandBuilder.swift # argv ssh, валидация, экранирование, remote-скрипты, ошибки
    RemoteServerController.swift # удалённый сервер: проверка, serve в фоне, туннель, health
    RemoteSettingsView.swift # «Настройки → Удалённый сервер (SSH)»
    RemoteStatusBadge.swift # переключатель «Локальный/Удалённый» и SSH-бейдж
    WebView.swift           # WKWebView, запрет не-локальных переходов, JS-мост темы
    MenuBarController.swift # NSStatusItem и меню (режимы, действия активного сервера)
    WindowAccessor.swift    # доступ к NSWindow + область перетаскивания панели
  Tests/
    NativeThemeSelfTest.swift # Swift self-тесты палитры, контраста, геометрии, JS-моста
    RemoteSelfTest.swift    # Swift self-тесты SSH-режима с фейковым ssh
  Resources/
    AppIcon.icns            # иконка (генерируется scripts/make-macos-icon.swift)
scripts/
  stage-runtime.sh          # официальный Node tar + app files → macos/Resources
  build-macos.sh            # staging → xcodegen → xcodebuild → codesign → проверки → /Applications
  verify-macos-bundle.sh    # 44 проверки бандла (plutil/codesign/otool/ресурсы)
  test-macos-ui.sh          # Swift self-тесты темы/панели + структурные проверки оболочки
  test-macos-remote.sh      # структурные проверки SSH-режима + RemoteSelfTest (фейковый ssh)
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
   После установки проверяется и установленная копия.

Пропустить установку (только собрать и проверить): `BYOKDOCK_SKIP_INSTALL=1 bash
scripts/build-macos.sh`.

Проверить готовый бандл отдельно:

```bash
bash scripts/verify-macos-bundle.sh "/Applications/BYOK Dock.app"
```

Проверить оболочку (тема/панель) без запуска приложения:

```bash
bash scripts/test-macos-ui.sh
```

Скрипт компилирует `NativeTheme.swift` с `macos/Tests/NativeThemeSelfTest.swift`
и проверяет палитры/акценты/контраст/геометрию/JS-мост (129 проверок), а также
структуру исходников (57 проверок): `fullSizeContentView` + скрытый titlebar +
`toolbar = nil`, резерв 84 pt под `traffic lights`, отсутствие `ToolbarView` и
системных серых кнопок, наличие JS-моста темы.

**Приложение при сборке не запускается:** нет `open`, нет прямого запуска
`.app`, не открываются окна, не используется Keychain. Встроенный Node
запускается только для безопасных проверок (`--version`, `--check`), а в ручном
smoke-тесте — на эфемерном порту с временным `BYOKDOCK_HOME`.

### Иконка

`macos/Resources/AppIcon.icns` уже в репозитории. Пересоздать (необязательно):

```bash
swift scripts/make-macos-icon.swift /tmp/byokdock-icon/AppIcon-1024.png
# затем sips -z для 16…1024 и iconutil -c icns → macos/Resources/AppIcon.icns
```

Рисуется тёмный скруглённый квадрат с янтарным ключом (без внешних ассетов).

## Что делает приложение

### Запуск сервера

- При открытии приложения сервер стартует автоматически.
- Процесс: `Contents/Resources/node Contents/Resources/app/bin/byokdock.mjs serve
  --password-stdin --port <порт> [--lan]`, рабочая папка —
  `Contents/Resources/app`.
- Пароль передаётся **только через stdin** (одна строка + `\n`, затем pipe
  закрывается); в argv, логи, `UserDefaults`, HTML и сеть он не попадает.
- Готовность определяется опросом `GET http://127.0.0.1:<порт>/health` до 15 с.
- Статусы: «остановлен», «нужен пароль», «запуск…», «работает», «остановка…»,
  «ошибка». В окне — кнопки «Запустить», «Остановить», «Перезапустить»,
  «В браузере», «Журнал», «Настройки».
- Остановка: `SIGTERM`, ожидание до 5 с, затем `SIGKILL`; порт освобождается.
- Понятные ошибки: занятый порт («Порт N уже занят…»), неверный пароль,
  отсутствующее хранилище (`byokdock init`), отсутствующие файлы бандла.
- Журнал показывает stdout/stderr Node и служебные строки приложения (без
  секретов), последние 400 строк.

### Keychain

- Сервис `ru.byokdock.app`, аккаунт `vault-password`, класс generic password,
  `kSecAttrAccessibleWhenUnlocked`.
- Первый запуск без сохранённого пароля: нативное окно с `SecureField` (скрытый
  ввод). Пароль сохраняется в Keychain **только после успешного старта сервера**
  и ответа `/health`.
- Следующие запуски: пароль читается из Keychain и передаётся серверу; при
  успехе — авто-разблокировка без ввода.
- Если сервер отверг сохранённый пароль (изменился vault): запись удаляется из
  Keychain, показывается ошибка, пароль запрашивается снова.
- «Забыть пароль» в настройках удаляет запись из Keychain и пароль из памяти
  приложения. Уже запущенный сервер продолжает работать; после остановки или
  перезапуска сервера (и при следующем запуске приложения) пароль нужно ввести
  снова.
- Keychain не используется при сборке и в автотестах; пароль не логируется.
- **Ограничение ad-hoc подписи:** после пересборки приложения macOS может
  запросить доступ к созданной ранее записи Keychain или отказать в нём
  (ACL привязан к подписи). Тогда нажмите «Забыть пароль» и введите пароль
  заново. Это ожидаемое поведение ad-hoc/неподписанного Developer ID билда.

### Удалённый сервер по SSH (v0.5.0)

- **Режим:** `ServerMode` (`local`/`remote`) в `AppSettings` (`server.mode`);
  активен один сервер. Переключатель — в шапке, в «Настройки → Активный сервер»
  и в меню иконки. `AppState.switchMode`: local → remote останавливает локальный
  сервер и подключает удалённый; remote → local закрывает туннель и запускает
  локальный заново. `ServerController` не стартует локальный сервер в удалённом
  режиме (`guard isLocalMode`). Локальные порт/LAN/Keychain не изменились.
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
  Иначе спрашивается пароль удалённого vault (скрытый ввод) и через stdin ssh
  выполняется `IFS= read -r BYOKDOCK_REMOTE_PASSWORD`, затем
  `printf '%s\n' "$BYOKDOCK_REMOTE_PASSWORD" | nohup <byokdock> serve
  --password-stdin --port <remotePort> >/dev/null 2>&1 &`; переменная
  очищается. Пароль не попадает в argv/файлы/логи; при пустом пароле — код 42.
  Готовность — remote `/health` по SSH до 20 с. Если не дождались — ошибка с
  просьбой запустить вручную, без «полузапуска».
- **Туннель:** `ssh -N -o ExitOnForwardFailure=yes -L
  127.0.0.1:<localPort>:127.0.0.1:<remotePort> <host>` — только loopback.
  `WKWebView` и «В браузере» используют `http://127.0.0.1:<localPort>/`;
  готовность — `/health` через туннель до 20 с. Падение туннеля → `error` с
  классификацией stderr; `restartTunnel` переподнимает только туннель.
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
- **Тесты:** `scripts/test-macos-remote.sh` — 66 структурных проверок + 192
  Swift-проверки (`RemoteSelfTest`) с фейковым `ssh` во временных каталогах:
  health уже отвечает → только туннель; down + пароль → stdin/argv/лог;
  ошибки host key/нет byokdock/start_fail/туннель упал/таймаут; stop только
  своим PID; переиспользование; Keychain fake store; `switchMode`-хранилище.
  Реальный SSH, `~/.ssh/config`, ключи и Keychain в тестах не используются.
- **Не проверялось на реальном хосте:** см. `docs/v0.5.0.md` — главный
  непроверенный участок это доставка пароля в `nohup serve --password-stdin`
  через stdin ssh и переживание процессом закрытия SSH-сессии; перед
  использованием на реальном устройстве нужен ручной прогон.

### Визуал v0.4.0

- **Одна верхняя панель** высотой 54 pt вместо отдельной системной titlebar-строки:
  `fullSizeContentView`, `titleVisibility = .hidden`,
  `titlebarAppearsTransparent = true`, `toolbar = nil`, `titlebarSeparatorStyle = .none`.
  Нативные `traffic lights` остаются слева; под них зарезервировано 84 pt, затем
  логотип-ключ и «BYOK Dock / local key dock». Справа — точка и текст статуса,
  LAN-бейдж «LAN · без шифрования», компактные кнопки «Запустить», «Остановить»,
  «Перезапустить», «В браузере», «Журнал», «Настройки». Панель тянется за окно
  (`WindowDragView` + `isMovableByWindowBackground`); под кнопками нет отдельной линии.
- **Стиль веб-UI:** нейтральная палитра из `public/ui.css` (тёмная/светлая),
  акценты neutral/amber/blue/mint/violet, скругления 9–20 pt, тонкие бордеры,
  собственные кнопки/переключатель/поля/карточки (`NativeControls.swift`).
- **Синхронизация темы:** при загрузке веб-UI и при смене темы/акцента в нём
  (`MutationObserver` на `data-theme`/`data-accent`) JS-мост `byokTheme` шлёт
  `resolved`, `accent`, `pref`, `accentPref` и CSS-переменные; `ThemeSync`
  обновляет `NativeTheme`, панель, окно настроек и `NSWindow.appearance`.
  Ключи — `byokdock_theme` (`light`/`dark`/`system`) и `byokdock_accent`
  (`neutral`/`amber`/`blue`/`mint`/`violet`), как в `public/ui.js`.
  До загрузки UI — системная светлая/тёмная тема с нейтральным акцентом;
  последняя синхронизированная тема сохраняется в `UserDefaults`, чтобы окно не
  мигало при следующем запуске. Смена системной темы macOS при пресете
  «системная» подхватывается по `AppleInterfaceThemeChangedNotification`.
- **Экраны пароля/ошибок/запуска:** центрированная карточка на фоне с мягким
  акцентным свечением, иконка-плитка, кастомное поле пароля с видимым фокусом,
  одна акцентная кнопка. **Настройки** и **журнал** — карточки/поля того же стиля;
  большие предупреждения LAN и смены порта сохранены. Логика `ServerController`,
  `KeychainStore`, `ServerConfig`, меню-бара и порта не менялась.

### Окно, меню-бар и жизненный цикл

- Обычное окно (минимум 1000×720) + иконка `key.fill` в строке меню; иконка
  видна всё время, пока процесс запущен.
- Меню иконки: «Открыть BYOK Dock», строка статуса, «Режим: Локальный»,
  «Режим: Удалённый (SSH)», «Запустить/Остановить/Перезапустить» (в удалённом
  режиме — «Подключить/Отключить/Переподнять туннель»), «Настройки…»,
  «Выйти полностью».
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

### Настройки

- **Активный сервер:** переключатель «Локальный / Удалённый», статусы обоих
  серверов; описание последствий переключения.
- **Удалённый сервер (SSH):** профиль (alias или ручные host/порт/пользователь/
  ключ), порт BYOK Dock, команда/путь, локальный порт туннеля; «Сохранить
  профиль», «Проверить подключение», «Подключить»; состояние туннеля,
  «Отключить туннель», «Переподнять туннель», «Остановить удалённый сервер» с
  подтверждением; пароль удалённого vault, переключатель Keychain, «Забыть
  пароль»; предупреждения про SSH/known_hosts/ssh-agent и loopback-туннель.
  В удалённом режиме порт и LAN локального сервера помечены как неактивные.
- **Порт** (по умолчанию 8787, допустимо 1…65535). При изменении показывается
  предупреждение: нужно повторить Hermes-sync, потому что в записях Hermes
  остались адреса со старым портом. Применение перезапускает сервер, если он
  работает (или был в ошибке запуска); веб-UI перезагружается с новым портом.
  Автоматически записи Hermes не меняются: `byokdock hermes-sync --port N` или
  синхронизация из веб-UI (сервер сам передаёт актуальный порт).
- **LAN-доступ** (по умолчанию выключен). При включении — большое модальное
  предупреждение: сервер станет доступен другим устройствам в локальной сети;
  трафик идёт по HTTP и **не шифруется**; включать только в доверенной домашней
  сети; доступ по-прежнему требует ключ хаба `byokdock_…` (без него 401), но это
  не защищает трафик от перехвата. Кнопка «Включить LAN» — только после
  подтверждения. При включённом LAN в окне и настройках висит красное
  предупреждение, показываются LAN-адреса. Выключение возвращает `127.0.0.1`.
  Применение перезапускает сервер с `--lan` / без него.
- **Keychain:** статус «пароль сохранён / не сохранён», кнопка «Забыть пароль».
- **О приложении:** версия, папка данных (`~/.config/byokdock`), кнопка
  «Открыть в браузере» для локального UI, пояснения.

### WKWebView и ATS

- `WKWebView` загружает только `http://127.0.0.1:<порт>/` (loopback). Даже при
  включённом LAN веб-UI в приложении открывается с loopback; LAN-адреса
  добавляются в allowlist только при активном LAN.
- `WKNavigationDelegate` отменяет любой переход, кроме `http` на разрешённый хост
  и текущий порт (внешние сайты, `https`, `file:`, `javascript:`, другой порт —
  блокируются и пишутся строкой в журнал). `WKUIDelegate` не создаёт новых окон.
- `Info.plist`: `NSAppTransportSecurity` = `NSAllowsLocalNetworking: true` +
  `NSExceptionDomains` только для `localhost` и `127.0.0.1`
  (`NSExceptionAllowsInsecureHTTPLoads: true`). `NSAllowsArbitraryLoads` и
  `NSAllowsArbitraryLoadsInWebContent` **не** используются.
- Внешние ссылки из приложения не открываются. Кнопка «В браузере» открывает
  только локальный `http://127.0.0.1:<порт>/`.
- При остановленном сервере вместо веб-UI показывается нативная заглушка
  (статус, ошибка или ввод пароля); `WKWebView` остаётся в иерархии, чтобы не
  терять сессию UI.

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
- Blocker’ов сборки/подписи/ATS на этапе D не возникло: все 44 проверки бандла
  пройдены для `macos/build/BYOK Dock.app` и `/Applications/BYOK Dock.app`.
