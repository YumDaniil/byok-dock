#!/bin/bash
# Self-тесты оболочки v0.23.0:
#   1) структурные проверки исходников (локальный UI, мост, удаление нативной шапки/настроек);
#   2) NativeThemeSelfTest (палитры/контраст/геометрия/JS-мост темы);
#   3) AppBridgeSelfTest (команды моста, локальная схема, офлайн-состояния, пароль).
# Приложение НЕ запускается, окна не открываются, Keychain не используется.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC_DIR="$ROOT/macos/Sources/BYOKDock"
UI_DIR="$ROOT/public"
THEME_SRC="$SRC_DIR/NativeTheme.swift"
THEME_TEST="$ROOT/macos/Tests/NativeThemeSelfTest.swift"
BRIDGE_TEST="$ROOT/macos/Tests/AppBridgeSelfTest.swift"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS  $*"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL  $*"; }
check() {
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then pass "$label"; else fail "$label"; fi
}
contains() {
  local label="$1" file="$2" needle="$3"
  if grep -qF -- "$needle" "$file" 2>/dev/null; then pass "$label"; else fail "$label"; fi
}
not_contains_file() {
  local label="$1" file="$2" needle="$3"
  if grep -qF -- "$needle" "$file" 2>/dev/null; then fail "$label"; else pass "$label"; fi
}
not_contains() {
  local label="$1" pattern="$2"
  if grep -R -qE -- "$pattern" "$SRC_DIR" 2>/dev/null; then fail "$label"; else pass "$label"; fi
}

echo "Структурные проверки оболочки v0.23.0 (локальный UI + мост + интеграции + устройства + аналитика + команды)"

# --- Файлы оболочки ---
for file in LocalUISchemeHandler.swift AppBridge.swift WebView.swift RootView.swift AppState.swift MenuBarController.swift ThemeSync.swift NativeTheme.swift ServerController.swift RemoteServerController.swift WindowAccessor.swift ServerConfig.swift BYOKDockApp.swift IntegrationFormats.swift IntegrationWriter.swift IntegrationBuilders.swift DeviceAgentController.swift VaultAuto.swift; do
  check "есть Sources/BYOKDock/$file" test -f "$SRC_DIR/$file"
done
for file in AppHeaderView.swift SettingsView.swift NativeControls.swift RemoteSettingsView.swift RemoteStatusBadge.swift ToolbarView.swift; do
  check "удалён $file" test ! -e "$SRC_DIR/$file"
done

# --- LocalUISchemeHandler ---
LOCAL_SCHEME="$SRC_DIR/LocalUISchemeHandler.swift"
contains "LocalUIScheme: схема byokdock" "$LOCAL_SCHEME" 'static let scheme = "byokdock"'
contains "LocalUIScheme: host app" "$LOCAL_SCHEME" 'static let host = "app"'
contains "LocalUIScheme: entry index.html" "$LOCAL_SCHEME" 'byokdock://app/index.html'
contains "LocalUIScheme: белый список / index.html" "$LOCAL_SCHEME" '"/index.html": LocalUIResource'
contains "LocalUIScheme: белый список /ui.css" "$LOCAL_SCHEME" '"/ui.css": LocalUIResource'
contains "LocalUIScheme: белый список /ui.js" "$LOCAL_SCHEME" '"/ui.js": LocalUIResource'
contains "LocalUIScheme: percent-decode" "$LOCAL_SCHEME" 'removingPercentEncoding'
contains "LocalUIScheme: запрет .." "$LOCAL_SCHEME" 'decoded.contains("..")'
contains "LocalUIScheme: запрет обратного слэша" "$LOCAL_SCHEME" 'decoded.contains("\\")'
contains "LocalUIScheme: запрет NUL" "$LOCAL_SCHEME" 'decoded.contains("\0")'
contains "LocalUIScheme: MIME text/html" "$LOCAL_SCHEME" 'text/html; charset=utf-8'
contains "LocalUIScheme: MIME text/css" "$LOCAL_SCHEME" 'text/css; charset=utf-8'
contains "LocalUIScheme: MIME javascript" "$LOCAL_SCHEME" 'text/javascript; charset=utf-8'
contains "LocalUIScheme: CSP default-src 'self'" "$LOCAL_SCHEME" "default-src 'self'"
contains "LocalUIScheme: CSP connect-src 'self'" "$LOCAL_SCHEME" "connect-src 'self'"
contains "LocalUIScheme: CSP без frame-ancestors" "$LOCAL_SCHEME" "frame-ancestors 'none'"
contains "LocalUIScheme: WKURLSchemeHandler" "$LOCAL_SCHEME" 'WKURLSchemeHandler'
contains "LocalUIScheme: ответ 404" "$LOCAL_SCHEME" 'status: 404'
contains "LocalUIScheme: HTTPURLResponse" "$LOCAL_SCHEME" 'HTTPURLResponse('
contains "LocalUIScheme: fileURL внутри public" "$LOCAL_SCHEME" 'base.appendingPathComponent(resource.fileName).standardizedFileURL'
contains "LocalUIScheme: isAppURL" "$LOCAL_SCHEME" 'static func isAppURL'
not_contains_file "LocalUIScheme: не отдаёт package.json" "$LOCAL_SCHEME" 'package.json'

# --- AppBridge ---
BRIDGE="$SRC_DIR/AppBridge.swift"
contains "AppBridge: WKScriptMessageHandlerWithReply" "$BRIDGE" 'WKScriptMessageHandlerWithReply'
contains "AppBridge: имя моста byokdock" "$BRIDGE" 'static let handlerName = "byokdock"'
contains "AppBridge: проверка origin" "$BRIDGE" 'originProtocol: origin.`protocol`'
contains "AppBridge: isTrusted" "$BRIDGE" 'proto == LocalUIScheme.scheme'
contains "AppBridge: frame.isMainFrame" "$BRIDGE" 'frame.isMainFrame'
contains "AppBridge: команда status" "$BRIDGE" 'case "status":'
contains "AppBridge: server.start" "$BRIDGE" 'case "server.start":'
contains "AppBridge: server.stop" "$BRIDGE" 'case "server.stop":'
contains "AppBridge: server.restart" "$BRIDGE" 'case "server.restart":'
contains "AppBridge: settings.get" "$BRIDGE" 'case "settings.get":'
contains "AppBridge: settings.set" "$BRIDGE" 'case "settings.set":'
contains "AppBridge: mode.set" "$BRIDGE" 'case "mode.set":'
contains "AppBridge: password.submit" "$BRIDGE" 'case "password.submit":'
contains "AppBridge: password.forget" "$BRIDGE" 'case "password.forget":'
contains "AppBridge: api.request" "$BRIDGE" 'case "api.request":'
contains "AppBridge: remote.check" "$BRIDGE" 'case "remote.check":'
contains "AppBridge: remote.connect" "$BRIDGE" 'case "remote.connect":'
contains "AppBridge: remote.disconnect" "$BRIDGE" 'case "remote.disconnect":'
contains "AppBridge: remote.stop" "$BRIDGE" 'case "remote.stop":'
contains "AppBridge: open.browser" "$BRIDGE" 'case "open.browser":'
contains "AppBridge: log.get" "$BRIDGE" 'case "log.get":'
contains "AppBridge: integrations.list" "$BRIDGE" 'case "integrations.list":'
contains "AppBridge: integrations.preview" "$BRIDGE" 'case "integrations.preview":'
contains "AppBridge: integrations.apply" "$BRIDGE" 'case "integrations.apply":'
contains "AppBridge: integrations.restore" "$BRIDGE" 'case "integrations.restore":'
contains "AppBridge: integrations.status" "$BRIDGE" 'case "integrations.status":'
contains "AppBridge: allowlist интеграций" "$BRIDGE" 'static let allowedIDs = Set(IntegrationWriter.autoIDs)'
contains "AppBridge: file-origin только index.html local UI" "$BRIDGE" 'path == base + "index.html"'
contains "AppBridge: validateAPIPath" "$BRIDGE" 'static func validateAPIPath'
contains "AppBridge: только /api/* и /health" "$BRIDGE" 'pathPart.hasPrefix("/api/")'
contains "AppBridge: запрет %2e" "$BRIDGE" '!lowered.contains("%2e")'
contains "AppBridge: методы GET/POST/DELETE" "$BRIDGE" 'allowedMethods: Set<String> = ["GET", "POST", "DELETE"]'
contains "AppBridge: maxBodyBytes" "$BRIDGE" 'maxBodyBytes = 2_000_000'
contains "AppBridge: maxPasswordLength" "$BRIDGE" 'maxPasswordLength = 4096'
contains "AppBridge: пароль не пустой" "$BRIDGE" 'Пароль не может быть пустым.'
contains "AppBridge: пароль без перевода строки" "$BRIDGE" 'Пароль не может содержать перевод строки.'
contains "AppBridge: пароль только в backend" "$BRIDGE" 'return await backend.submitPassword(kind, password, save)'
contains "AppBridge: proxy loopback" "$BRIDGE" 'http://\(ServerConfig.loopbackHost):\(port)\(path)'
contains "AppBridge: Bearer только из аргумента" "$BRIDGE" 'urlRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")'
contains "AppBridge: offline ответ" "$BRIDGE" '"offline": true'
contains "AppBridge: status server state" "$BRIDGE" 'BridgeSnapshots.status(state: state)'
contains "AppBridge: remote profile dict" "$BRIDGE" 'static func profileDictionary'
contains "AppBridge: settings snapshot" "$BRIDGE" 'static func settings(state: AppState)'
contains "AppBridge: password.forget local/remote" "$BRIDGE" 'state.remote.forgetPassword(profile: state.settings.remoteProfile)'
contains "AppBridge: switchModeAsync" "$BRIDGE" 'await state.switchModeAsync(newMode)'
contains "AppBridge: open.browser только loopback" "$BRIDGE" 'ServerConfig.loopbackBaseURL(port:'
not_contains_file "AppBridge: не возвращает token в ответе" "$BRIDGE" '"token": token'
not_contains_file "AppBridge: не логирует пароль" "$BRIDGE" 'print('

# --- Устройства, BYOK-ключи и голосование v0.9.0 ---
DEVICE_CTRL="$SRC_DIR/DeviceAgentController.swift"
STATE="$SRC_DIR/AppState.swift"
UIJS="$UI_DIR/ui.js"
UICSS="$UI_DIR/ui.css"
contains "AppBridge: deviceCommand в backend" "$BRIDGE" 'var deviceCommand: (BridgeDeviceRequest) async -> [String: Any]'
contains "AppBridge: маршрут команд устройств" "$BRIDGE" 'BridgeDeviceParser.allowedCommands.contains(command)'
contains "AppBridge: device.pair timeout" "$BRIDGE" 'BridgeDeviceParser.timeout(for: request.command)'
contains "AppBridge: remote.open только loopback" "$BRIDGE" 'url.host == "127.0.0.1"'
contains "AppBridge: QR в ответе моста" "$BRIDGE" 'updatedPairing["qrDataUrl"] = qr'
contains "DeviceAgentController: BridgeDeviceParser allowlist" "$DEVICE_CTRL" 'static let allowedCommands: Set<String> = ['
contains "DeviceAgentController: BridgeDeviceParser права" "$DEVICE_CTRL" 'static let validPermissions: Set<String> = ['
contains "DeviceAgentController: BridgeQR CoreImage" "$DEVICE_CTRL" 'CIFilter(name: "CIQRCodeGenerator")'
contains "DeviceAgentController: device.pair поля" "$DEVICE_CTRL" 'case "device.pair":'
contains "DeviceAgentController: team.role.set" "$DEVICE_CTRL" 'case "team.role.set":'
contains "DeviceAgentController: team.owner.transfer" "$DEVICE_CTRL" 'case "team.owner.transfer":'
contains "DeviceAgentController: remote.start/stop/restart/open + keys.receive/sync.now" "$DEVICE_CTRL" 'case "device.status", "device.control.code", "remote.status", "remote.start", "remote.stop", "remote.restart", "remote.open", "keys.receive", "sync.now":'
check "есть DeviceAgentController.swift" test -f "$DEVICE_CTRL"
contains "DeviceAgentController: runtime --stdio" "$DEVICE_CTRL" '"device", "runtime", "--stdio"'
contains "DeviceAgentController: stdin JSON" "$DEVICE_CTRL" 'stdinHandle.write(contentsOf:'
contains "DeviceAgentController: server.control события" "$DEVICE_CTRL" 'case "server.control":'
contains "DeviceAgentController: локальный ServerController" "$DEVICE_CTRL" 'await state.server.startFromUI()'
contains "DeviceAgentController: pairing.pending" "$DEVICE_CTRL" 'case "pairing.pending":'
contains "AppState: deviceAgent" "$STATE" 'let deviceAgent: DeviceAgentController'
contains "AppState: attach deviceAgent" "$STATE" 'deviceAgent.attach(state: self)'
contains "AppState: завершение deviceAgent" "$STATE" 'deviceAgent.terminateNow()'
contains "AppDelegate: завершение deviceAgent" "$SRC_DIR/AppDelegate.swift" 'AppState.shared.deviceAgent.terminateNow()'
not_contains "мост устройств не добавлен в браузерный UI как нативный API" 'window\.webkit\.messageHandlers\.byokdock.*deviceCommand'
contains "ui.js: раздел «Устройства и команда»" "$UIJS" 'function deviceSectionHtml'
contains "ui.js: предупреждение LAN-only" "$UIJS" 'Только локальная сеть.'
not_contains_file "ui.js: нет кнопки удалённого интерфейса" "$UIJS" 'data-action="remote-open"'
contains "ui.js: bridgeCall device.status" "$UIJS" "bridgeCall('device.status'"
contains "ui.js: bridgeCall device.discover" "$UIJS" "bridgeCall('device.discover'"
contains "ui.js: bridgeCall device.pair" "$UIJS" "bridgeCall('device.pair'"
not_contains_file "ui.js: нет удалённых команд remote.*" "$UIJS" '`remote.${verb}`'
not_contains_file "ui.js: нет переключателя data-mode=remote" "$UIJS" 'data-mode="remote"'
not_contains_file "ui.js: нет option value=remote" "$UIJS" 'option value="remote"'
not_contains_file "ui.js: нет «Удалённый (SSH)»" "$UIJS" 'Удалённый (SSH)'
not_contains_file "ui.js: нет «Удалённое устройство»" "$UIJS" 'Удалённое устройство'
not_contains_file "ui.js: нет карточки удалённого сервера" "$UIJS" 'function deviceRemoteServerCardHtml'
contains "ui.js: миграция remote в local" "$UIJS" "bridgeCall('mode.set', { mode: 'local' })"
contains "ui.js: заметка облачного шлюза" "$UIJS" 'Устройство должно быть включено и подключено к интернету'
contains "ui.css: .device-section" "$UICSS" '.device-section {'
contains "ui.css: .pair-code" "$UICSS" '.pair-code {'
# v0.9.0: BYOK-ключи, голосование, синхронизация vault
contains "ui.js: карточка BYOK-ключей" "$UIJS" 'function deviceKeysCardHtml'
contains "ui.js: карточка голосования" "$UIJS" 'function deviceVoteSettingsCardHtml'
contains "ui.js: карточка синхронизации vault" "$UIJS" 'function deviceSyncCardHtml'
contains "ui.js: оверлей голосования" "$UIJS" 'function renderVoteOverlay'
contains "ui.js: экран «не можете удалить сами»" "$UIJS" 'Вы не можете удалить ключ сами'
contains "ui.js: Да/Нет/Пропустить" "$UIJS" 'data-choice="skip"'
contains "ui.js: bridgeCall keys.create" "$UIJS" "bridgeCall('keys.create'"
contains "ui.js: bridgeCall vote.cast" "$UIJS" "bridgeCall('vote.cast'"
contains "ui.js: bridgeCall vote.start" "$UIJS" "bridgeCall('vote.start'"
contains "ui.js: bridgeCall sync.now" "$UIJS" "bridgeCall('sync.now'"
not_contains_file "ui.js: нет bridgeCall keys.settings.set" "$UIJS" "bridgeCall('keys.settings.set'"
not_contains_file "ui.js: не показывает keyHash" "$UIJS" 'keyHash'
contains "index.html: оверлей голосования" "$UI_DIR/index.html" 'id="voteOverlay"'
contains "index.html: версия 0.23.0" "$UI_DIR/index.html" 'v0.23.0'
contains "ui.css: .vote-overlay" "$UICSS" '.vote-overlay {'
contains "ui.css: .vote-panel" "$UICSS" '.vote-panel {'
contains "ui.css: .vote-actions" "$UICSS" '.vote-actions {'
contains "ui.css: .key-row" "$UICSS" '.key-row,'
contains "DeviceAgentController: keys.create поля" "$DEVICE_CTRL" 'case "keys.create":'
contains "DeviceAgentController: keys.personal.set" "$DEVICE_CTRL" 'case "keys.personal.set":'
contains "DeviceAgentController: keys.reveal" "$DEVICE_CTRL" 'case "keys.reveal":'
contains "DeviceAgentController: keys.settings.set" "$DEVICE_CTRL" 'case "keys.settings.set":'
contains "DeviceAgentController: vote.start" "$DEVICE_CTRL" 'case "vote.start":'
contains "DeviceAgentController: vote.cast" "$DEVICE_CTRL" 'case "vote.cast":'
contains "DeviceAgentController: vote.settings.set" "$DEVICE_CTRL" 'case "vote.settings.set":'
contains "DeviceAgentController: sync.resolve" "$DEVICE_CTRL" 'case "sync.resolve":'
contains "DeviceAgentController: sync.now timeout" "$DEVICE_CTRL" 'case "sync.now": return 120'
contains "ServerController: пароль vault только локальному агенту" "$SRC_DIR/ServerController.swift" 'func deviceSyncPassword() -> String?'
contains "DeviceAgentController: vault.setPassword в stdin runtime" "$DEVICE_CTRL" '"command": "vault.setPassword"'

# --- WebView ---
WEBVIEW="$SRC_DIR/WebView.swift"
contains "WebView: setURLSchemeHandler" "$WEBVIEW" 'setURLSchemeHandler(schemeHandler, forURLScheme: LocalUIScheme.scheme)'
contains "WebView: LocalUISchemeHandler" "$WEBVIEW" 'LocalUISchemeHandler()'
contains "WebView: addScriptMessageHandler" "$WEBVIEW" 'addScriptMessageHandler('
contains "WebView: contentWorld .page" "$WEBVIEW" 'contentWorld: .page'
contains "WebView: AppBridge.handlerName" "$WEBVIEW" 'name: AppBridge.handlerName'
contains "WebView: маркер __BYOK_APP__" "$WEBVIEW" 'window.__BYOK_APP__ = true'
contains "WebView: тема-скрипт" "$WEBVIEW" 'ThemeBridgeSpec.userScript'
contains "WebView: загрузка byokdock://app" "$WEBVIEW" 'LocalUIScheme.entryURL'
contains "WebView: навигация только isAppURL" "$WEBVIEW" 'LocalUIScheme.isAppURL(url)'
contains "WebView: отмена внешних переходов" "$WEBVIEW" 'decisionHandler(.cancel)'
contains "WebView: запрет новых окон" "$WEBVIEW" 'createWebViewWith configuration'
contains "WebView: контейнер WebUIContainerView" "$WEBVIEW" 'WebUIContainerView'
contains "WebView: зона перетаскивания" "$WEBVIEW" 'WindowDragHandleView'
contains "WebView: performDrag" "$WEBVIEW" 'window?.performDrag(with: event)'
contains "WebView: резерв traffic lights" "$WEBVIEW" 'NativeLayout.trafficLightReserve'
contains "WebView: высота app-safe" "$WEBVIEW" 'NativeLayout.appTopSafeHeight'
contains "WebView: push __byokStatusChanged" "$WEBVIEW" 'window.__byokStatusChanged'
contains "WebView: подписка на состояние" "$WEBVIEW" 'AppState.shared.server.$state'
contains "WebView: перезагрузка после падения процесса" "$WEBVIEW" 'webViewWebContentProcessDidTerminate'
not_contains_file "WebView: не грузит localhost как UI" "$WEBVIEW" 'loopbackBaseURL'

# --- RootView ---
ROOTVIEW="$SRC_DIR/RootView.swift"
contains "RootView: WebContentView" "$ROOTVIEW" 'WebContentView('
contains "RootView: onLog" "$ROOTVIEW" 'onLog:'
contains "RootView: WindowAccessor" "$ROOTVIEW" 'WindowAccessor'
contains "RootView: минимум окна" "$ROOTVIEW" 'NativeLayout.windowMinWidth'
contains "RootView: тема синхронизируется" "$ROOTVIEW" 'themeSync.theme'
not_contains_file "RootView: без AppHeaderView" "$ROOTVIEW" 'AppHeaderView'
not_contains_file "RootView: без SettingsView" "$ROOTVIEW" 'SettingsView'
not_contains_file "RootView: без LogSheet" "$ROOTVIEW" 'LogSheet'
not_contains_file "RootView: без нативного пароля" "$ROOTVIEW" 'SecureField'

# --- AppState ---
STATE="$SRC_DIR/AppState.swift"
contains "AppState: fullSizeContentView" "$STATE" 'window.styleMask.insert(.fullSizeContentView)'
contains "AppState: скрытый заголовок" "$STATE" 'window.titleVisibility = .hidden'
contains "AppState: прозрачный titlebar" "$STATE" 'window.titlebarAppearsTransparent = true'
contains "AppState: toolbar = nil" "$STATE" 'window.toolbar = nil'
contains "AppState: без линии titlebar" "$STATE" 'window.titlebarSeparatorStyle = .none'
contains "AppState: окно тянется за фон" "$STATE" 'window.isMovableByWindowBackground = true'
contains "AppState: switchModeAsync" "$STATE" 'func switchModeAsync'
contains "AppState: switchMode запускает Task" "$STATE" 'func switchMode(_ newMode: ServerMode)'
contains "AppState: автозапуск активного режима" "$STATE" 'func startActiveServerOnLaunch'
contains "AppState: полный выход" "$STATE" 'func requestFullQuit'
not_contains_file "AppState: окно настроек удалено" "$STATE" 'settingsWindow'
not_contains_file "AppState: openSettings удалён" "$STATE" 'func openSettings'
not_contains_file "AppState: SettingsView удалён" "$STATE" 'SettingsView('

# --- MenuBarController ---
MENU="$SRC_DIR/MenuBarController.swift"
contains "MenuBar: «Открыть BYOK Dock»" "$MENU" 'Открыть BYOK Dock'
contains "MenuBar: строка статуса" "$MENU" 'Статус:'
contains "MenuBar: «Выйти полностью»" "$MENU" 'Выйти полностью'
contains "MenuBar: статус локального" "$MENU" 'func localStatusText'
contains "MenuBar: статус remote" "$MENU" 'func remoteStatusText'
not_contains_file "MenuBar: без пункта настроек" "$MENU" 'Настройки…'
not_contains_file "MenuBar: без пункта «Запустить»" "$MENU" 'title: "Запустить"'
not_contains_file "MenuBar: без openSettings" "$MENU" 'openSettings'

# --- ServerController / ServerConfig / ThemeSync ---
SERVER="$SRC_DIR/ServerController.swift"
contains "ServerController: startFromUI" "$SERVER" 'func startFromUI() async'
contains "ServerController: план запуска из Keychain" "$SERVER" 'VaultLaunchPreparer.prepare'
contains "ServerController: пароль только в stdin" "$SERVER" 'password + "\n"'
contains "ServerController: миграция удаляет старый пароль" "$SERVER" 'VaultLaunchCompletion.legacyMigrationSucceeded'
contains "ServerController: guard isLocalMode" "$SERVER" 'guard isLocalMode else { return }'
CONFIG="$SRC_DIR/ServerConfig.swift"
contains "ServerConfig: localUIPublicDirectory" "$CONFIG" 'static var localUIPublicDirectory'
contains "ServerConfig: dataDirectoryPath" "$CONFIG" 'static var dataDirectoryPath'
contains "ServerConfig: isAllowedLocalUIURL" "$CONFIG" 'static func isAllowedLocalUIURL'
contains "ServerConfig: --password-stdin" "$CONFIG" '"--password-stdin"'
contains "ServerConfig: --vault-auto" "$CONFIG" '"--vault-auto"'
contains "ServerConfig: Keychain мастер-ключа byokdock-vault" "$CONFIG" 'byokdock-vault'
contains "ServerConfig: аккаунт master-key" "$CONFIG" 'master-key'
contains "VaultAuto: генерация мастер-ключа" "$SRC_DIR/VaultAuto.swift" 'static func generate() -> String?'
contains "VaultAuto: keychain-адаптер протокол" "$SRC_DIR/VaultAuto.swift" 'protocol VaultKeychainAdapter'
contains "VaultAuto: план vault-auto" "$SRC_DIR/VaultAuto.swift" 'case vaultAuto(legacyPassword: String?)'
THEMESYNC="$SRC_DIR/ThemeSync.swift"
contains "ThemeSync: setPreferences" "$THEMESYNC" 'func setPreferences'
contains "ThemeSync: системная тема" "$THEMESYNC" 'AppleInterfaceThemeChangedNotification'
contains "ThemeSync: native.lastTheme" "$THEMESYNC" 'native.lastTheme'
THEME="$SRC_DIR/NativeTheme.swift"
contains "NativeTheme: appTopSafeHeight" "$THEME" 'static let appTopSafeHeight: CGFloat = 40'
contains "NativeTheme: ключ темы ui.js" "$THEME" 'byokdock_theme'
contains "NativeTheme: ключ акцента ui.js" "$THEME" 'byokdock_accent'
contains "NativeTheme: MutationObserver" "$THEME" 'MutationObserver'
contains "NativeTheme: окно 1000x720" "$THEME" 'windowMinWidth: CGFloat = 1000'

# --- Веб-UI v0.7.0 ---
INDEX="$UI_DIR/index.html"
UIJS="$UI_DIR/ui.js"
UICSS="$UI_DIR/ui.css"
for needle in 'app-top-safe' 'sidebarKeyState' 'sidebarKeyText' 'logoutBtn' 'sessionStorage' 'data-action="nav" data-view="overview"' 'data-action="nav" data-view="providers"' 'data-action="nav" data-view="models"' 'data-action="nav" data-view="integrations"' 'data-action="nav" data-view="analytics"' 'data-action="nav" data-view="settings"' 'Интеграции' 'Аналитика' 'integrationsContent' 'analyticsContent'; do
  contains "index.html: $needle" "$INDEX" "$needle"
done
not_contains_file "index.html: нет старой вкладки Hermes" "$INDEX" 'data-view="hermes"'
not_contains_file "index.html: нет полноэкранного логина" "$INDEX" 'loginScreen'
not_contains_file "index.html: нет loginForm" "$INDEX" 'loginForm'
contains "ui.js: детектор __BYOK_APP__" "$UIJS" 'window.__BYOK_APP__'
contains "ui.js: мост byokdock" "$UIJS" 'window.webkit.messageHandlers.byokdock'
contains "ui.js: bridgeCall" "$UIJS" 'function bridgeCall('
contains "ui.js: api.request через мост" "$UIJS" "bridgeCall('api.request'"
contains "ui.js: status через мост" "$UIJS" "bridgeCall('status'"
contains "ui.js: isApp" "$UIJS" 'const isApp = Boolean('
contains "ui.js: разделы без ключа (keyGate)" "$UIJS" 'function keyGateHtml'
contains "ui.js: офлайн-карточка сервера" "$UIJS" 'function renderOffline'
contains "ui.js: «Сервер остановлен»" "$UIJS" 'Сервер остановлен'
contains "ui.js: карточка byok-ключа" "$UIJS" 'Введите byok-ключ'
contains "ui.js: пароль локального vault" "$UIJS" 'function localPasswordBodyHtml'
not_contains_file "ui.js: нет пароля удалённого vault" "$UIJS" 'function remotePasswordBodyHtml'
contains "ui.js: password.submit через мост" "$UIJS" "bridgeCall('password.submit'"
contains "ui.js: настройки через мост" "$UIJS" "bridgeCall('settings.get')"
contains "ui.js: settings.set через мост" "$UIJS" "bridgeCall('settings.set'"
contains "ui.js: mode.set через мост" "$UIJS" "bridgeCall('mode.set'"
contains "ui.js: LAN предупреждение" "$UIJS" 'Трафик не шифруется'
not_contains_file "ui.js: нет SSH-профиля" "$UIJS" 'function remoteSettingsCardHtml'
not_contains_file "ui.js: нет SSH alias/manual" "$UIJS" 'sshConfigAlias'
contains "ui.js: Keychain секция" "$UIJS" 'function keychainCardHtml'
contains "ui.js: «О приложении»" "$UIJS" 'function aboutCardHtml'
contains "ui.js: журнал через log.get" "$UIJS" "bridgeCall('log.get'"
contains "ui.js: polling статуса" "$UIJS" 'function startStatusPolling'
contains "ui.js: обработчик __byokStatusChanged" "$UIJS" 'window.__byokStatusChanged'
contains "ui.js: порт-форма ошибки" "$UIJS" 'function handlePortFixSubmit'
contains "ui.js: порт в настройках" "$UIJS" 'function handlePortSettingsSubmit'
contains "ui.js: офлайн-ошибка порта" "$UIJS" 'Порт должен быть целым числом от 1 до 65535.'
contains "ui.js: каталог INTEGRATIONS" "$UIJS" 'const INTEGRATIONS = ['
contains "ui.js: Hermes Agent первая" "$UIJS" "id: 'hermes', name: 'Hermes Agent'"
contains "ui.js: OpenCode" "$UIJS" "name: 'OpenCode'"
contains "ui.js: Open WebUI" "$UIJS" "name: 'Open WebUI'"
contains "ui.js: Cherry Studio" "$UIJS" "name: 'Cherry Studio'"
contains "ui.js: renderIntegrations" "$UIJS" 'function renderIntegrations'
contains "ui.js: фильтр интеграций" "$UIJS" 'integration-filter'
contains "ui.js: поиск интеграций" "$UIJS" 'integrationSearch'
contains "ui.js: выбор модели интеграции" "$UIJS" 'integrationModelSelect'
contains "ui.js: модалка подключения" "$UIJS" 'Подключить ${item.name}?'
contains "ui.js: восстановление из бэкапа" "$UIJS" 'integration-restore'
contains "ui.js: копирование полей" "$UIJS" 'integration-copy'
contains "ui.js: bridge integrations.list" "$UIJS" "bridgeCall('integrations.list'"
contains "ui.js: bridge integrations.preview" "$UIJS" "bridgeCall('integrations.preview'"
contains "ui.js: bridge integrations.apply" "$UIJS" "bridgeCall('integrations.apply'"
contains "ui.js: bridge integrations.restore" "$UIJS" "bridgeCall('integrations.restore'"
contains "ui.js: Hermes sync сохранён" "$UIJS" '/api/hermes/sync'
# v0.10.0: аналитика токенов и лимиты
contains "ui.js: loadAnalytics" "$UIJS" 'function loadAnalytics'
contains "ui.js: renderAnalytics" "$UIJS" 'function renderAnalytics'
contains "ui.js: лимиты BYOK-ключей" "$UIJS" 'function renderAnalyticsLimitCard'
contains "ui.js: /api/usage" "$UIJS" '/api/usage?preset='
contains "ui.js: /api/usage/limits" "$UIJS" '/api/usage/limits'
contains "ui.js: период аналитики" "$UIJS" 'data-action="analytics-range"'
contains "ui.js: пустой период" "$UIJS" 'За этот период запросов не было'
contains "ui.js: нет прав на аналитику" "$UIJS" 'Нет прав на аналитику'
contains "ui.js: лимит/остаток" "$UIJS" 'Остаток'
contains "ui.css: аналитика" "$UICSS" '.analytics-stack'
not_contains_file "ui.js: Claude Code не добавлен" "$UIJS" 'Claude Code'
not_contains_file "ui.js: Codex CLI не добавлен" "$UIJS" 'Codex CLI'
not_contains_file "ui.js: нет полноэкранного showLogin" "$UIJS" 'function showLogin'
not_contains_file "ui.js: нет completeLogin" "$UIJS" 'function completeLogin'
contains "ui.css: --app-top-safe" "$UICSS" '--app-top-safe: 0px'
contains "ui.css: app-top-safe 40px" "$UICSS" '--app-top-safe: 40px'
contains "ui.css: сдвиг сайдбара" "$UICSS" 'padding-top: calc(22px + var(--app-top-safe))'
contains "ui.css: сдвиг main" "$UICSS" 'padding-top: calc(28px + var(--app-top-safe))'
contains "ui.css: .app-top-safe fixed" "$UICSS" '.app-top-safe {'
contains "ui.css: .sidebar-key" "$UICSS" '.sidebar-key {'
contains "ui.css: .server-panel" "$UICSS" '.server-panel {'
contains "ui.css: .mode-switch" "$UICSS" '.mode-switch {'
contains "ui.css: .auth-title" "$UICSS" '.auth-title {'
contains "ui.css: .log-box" "$UICSS" '.log-box {'
contains "ui.css: reduced-motion" "$UICSS" 'prefers-reduced-motion'
contains "ui.css: адаптив 940px" "$UICSS" '@media (max-width: 940px)'

# v0.23.0: облачный аккаунт (ник + пароль), устройства, синхронизация
contains "ui.js: loadCloud" "$UIJS" 'function loadCloud'
contains "ui.js: renderAccount" "$UIJS" 'function renderAccount'
contains "ui.js: cloudAccountApi" "$UIJS" 'function cloudAccountApi'
contains "ui.js: вход в облачный аккаунт" "$UIJS" 'accountLoginForm'
contains "ui.js: регистрация" "$UIJS" 'accountRegisterForm'
contains "ui.js: смена пароля" "$UIJS" 'accountPasswordForm'
contains "ui.js: привязка устройства" "$UIJS" 'data-action="account-bind"'
contains "ui.js: восстановление аккаунта" "$UIJS" 'accountRecoverForm'
contains "ui.js: сервер синхронизации" "$UIJS" 'cloudServerForm'
contains "ui.js: синхронизировать" "$UIJS" 'data-action="cloud-sync"'
contains "ui.js: /api/cloud/register" "$UIJS" '/api/cloud/register'
contains "ui.js: /api/cloud/login" "$UIJS" '/api/cloud/login'
contains "ui.js: /api/cloud/sync" "$UIJS" '/api/cloud/sync'
contains "ui.js: /api/cloud/preferences" "$UIJS" '/api/cloud/preferences'
contains "ui.js: /api/cloud/analytics" "$UIJS" '/api/cloud/analytics'
contains "ui.js: облачная аналитика" "$UIJS" 'Облачная аналитика'
contains "Node: analytics-sync.mjs" "$ROOT/src/analytics-sync.mjs" 'buildLocalAnalyticsSnapshot'
contains "ui.js: ник не похож на почту" "$UIJS" 'Ник не может быть похож на почту'
contains "ui.js: коды восстановления" "$UIJS" 'Коды восстановления'
contains "Node: cloud-client.mjs" "$ROOT/src/cloud-client.mjs" 'export class CloudClient'
contains "index.html: раздел «Аккаунт»" "$UI_DIR/index.html" 'data-action="nav" data-view="account"'
contains "index.html: view-account" "$UI_DIR/index.html" 'id="view-account"'
not_contains_file "ui.js: токен аккаунта не в localStorage" "$UIJS" 'localStorage.setItem(ACCOUNT_SESSION_KEY'
contains "Node: accounts.mjs" "$ROOT/src/accounts.mjs" 'export class AccountStore'
contains "Node: public-analytics.mjs" "$ROOT/src/public-analytics.mjs" 'export function buildPublicAnalytics'
contains "Node: relay.mjs" "$ROOT/src/relay.mjs" 'export class RelayAgent'
contains "Node: relay-config.mjs" "$ROOT/src/relay-config.mjs" 'export function loadRelayConfig'
contains "Node: CLI account" "$ROOT/src/cli.mjs" "command === 'account'"
contains "Node: CLI relay" "$ROOT/src/cli.mjs" "command === 'relay'"
not_contains_file "ui.js: пароль не выводится" "$UIJS" 'esc(password)'
contains "AppBridge: fallback версии 0.23.0" "$SRC_DIR/AppBridge.swift" '"0.23.0"'

# v0.23.0: облачные команды, приглашения и честное покрытие синхронизации
contains "ui.js: облачные команды" "$UIJS" 'function cloudTeamsCardHtml'
contains "ui.js: приглашение в команду" "$UIJS" 'function cloudInviteHtml'
contains "ui.js: создание облачной команды" "$UIJS" 'cloudTeamCreateForm'
contains "ui.js: вступление по коду" "$UIJS" 'cloudTeamJoinForm'
contains "ui.js: обработчик создания команды" "$UIJS" 'function handleCloudTeamCreate'
contains "ui.js: обработчик вступления" "$UIJS" 'function handleCloudTeamJoin'
contains "ui.js: код приглашения" "$UIJS" 'function cloudCreateTeamInvite'
contains "ui.js: /api/cloud/teams" "$UIJS" '/api/cloud/teams'
contains "ui.js: /api/cloud/teams/invite" "$UIJS" '/api/cloud/teams/invite'
contains "ui.js: /api/cloud/teams/join" "$UIJS" '/api/cloud/teams/join'
contains "ui.js: кнопка пригласить" "$UIJS" 'data-action="cloud-team-invite"'
contains "ui.js: роли облачной команды" "$UIJS" 'CLOUD_TEAM_ROLE_LABELS'
contains "ui.js: покрытие синхронизации" "$UIJS" 'cloud-sync-coverage'
contains "ui.js: шаблоны интеграций" "$UIJS" 'Шаблоны интеграций'
contains "ui.js: не отправляется" "$UIJS" 'исходные API-ключи провайдеров, vault, пароль, hub-ключ, промпты и ответы'
contains "ui.css: облачные команды" "$UICSS" '.cloud-teams-card'
contains "ui.css: код приглашения" "$UICSS" '.cloud-invite-code'
contains "ui.css: покрытие синхронизации" "$UICSS" '.cloud-sync-coverage'

# v0.12.0: открытый визуал A+B, коллекция команд, сворачиваемые группы, названия
contains "ui.js: коллекция команд" "$UIJS" 'function renderSidebarGroups'
contains "ui.js: сворачивание групп" "$UIJS" 'function toggleNavGroup'
contains "ui.js: сохранение сворачивания" "$UIJS" 'LS_NAV_GROUPS'
contains "ui.js: экран команды" "$UIJS" 'function renderGroupView'
contains "ui.js: активация команды" "$UIJS" "bridgeCall('team.activate'"
contains "ui.js: создание команды" "$UIJS" 'function handleGroupCreateSubmit'
contains "ui.js: переименование" "$UIJS" 'function handleGroupRenameSubmit'
contains "ui.js: аккаунт устройства" "$UIJS" 'function teamAccountLabel'
contains "ui.js: локальный аккаунт не привязан" "$UIJS" 'Локальный аккаунт не привязан'
contains "ui.js: имя 1–40" "$UIJS" 'maxlength="40"'
not_contains_file "ui.js: нет связки по умолчанию" "$UIJS" 'Моя связка'
contains "ui.js: команда по умолчанию" "$UIJS" 'Моя команда'
not_contains_file "index.html: нет группы Связки" "$UI_DIR/index.html" 'id="navGroupLinks"'
contains "index.html: группа Команды" "$UI_DIR/index.html" 'id="navGroupTeams"'
not_contains_file "index.html: нет сворачивания Связок" "$UI_DIR/index.html" 'data-action="toggle-nav-group" data-group="links"'
contains "index.html: сворачивание Команд" "$UI_DIR/index.html" 'data-action="toggle-nav-group" data-group="teams"'
not_contains_file "index.html: нет view-link" "$UI_DIR/index.html" 'id="view-link"'
contains "index.html: view-team" "$UI_DIR/index.html" 'id="view-team"'
contains "index.html: view-team-create" "$UI_DIR/index.html" 'id="view-team-create"'
contains "index.html: view-team-join" "$UI_DIR/index.html" 'id="view-team-join"'
not_contains_file "index.html: нет view-link-create" "$UI_DIR/index.html" 'id="view-link-create"'
contains "ui.css: сетка 12 колонок" "$UICSS" 'repeat(12, minmax(0, 1fr))'
contains "ui.css: сpan 8" "$UICSS" 'grid-column: span 8;'
contains "ui.css: span 4" "$UICSS" 'grid-column: span 4;'
contains "ui.css: span 7" "$UICSS" 'grid-column: span 7;'
contains "ui.css: span 5" "$UICSS" 'grid-column: span 5;'
contains "ui.css: открытые секции" "$UICSS" '.view .card'
contains "ui.css: группы меню" "$UICSS" '.nav-group.is-closed .nav-group-items'
contains "ui.css: светлая тема" "$UICSS" 'html[data-theme="light"]'
contains "ui.css: акцент amber" "$UICSS" 'data-accent="amber"'
contains "ui.css: акцент blue" "$UICSS" 'data-accent="blue"'
contains "ui.css: акцент mint" "$UICSS" 'data-accent="mint"'
contains "ui.css: акцент violet" "$UICSS" 'data-accent="violet"'
contains "Node: TeamStore коллекция" "$ROOT/src/team.mjs" 'getCollections()'
contains "Node: одна связка" "$ROOT/src/team.mjs" 'TEAM_LINK_EXISTS'
contains "Node: активная команда" "$ROOT/src/team.mjs" 'setActiveTeam(teamId)'
contains "Node: миграция v0.11" "$ROOT/src/team.mjs" 'parsed.schemaVersion === TEAM_SCHEMA_VERSION'
contains "Node: имена 1–40" "$ROOT/src/team.mjs" 'GROUP_NAME_MAX = 40'
contains "Node: аккаунт устройства" "$ROOT/src/team.mjs" 'accountDirectory()'
contains "Node: usage активной команды" "$ROOT/src/usage-access.mjs" 'teamRaw.schemaVersion === 2'
contains "Node: контроллер team.activate" "$ROOT/src/device-controller.mjs" "case 'team.activate'"
contains "Node: тест v0.12" "$ROOT/test/v012-teams.test.mjs" 'миграция v0.11 team.json'
contains "Swift: allowlist team.activate" "$SRC_DIR/DeviceAgentController.swift" '"team.activate"'
contains "Swift: teamId в парсере" "$SRC_DIR/DeviceAgentController.swift" 'func teamId('
contains "Swift: имя команды до 40" "$SRC_DIR/DeviceAgentController.swift" 'maxLength: 40, required: false'

# v0.23.0: три типа BYOK-ключей, личный ключ вне команды, группы и лимиты
contains "Node: personal-keys.mjs" "$ROOT/src/personal-keys.mjs" 'export class PersonalKeyStore'
contains "Node: personal-outside тип" "$ROOT/src/personal-keys.mjs" "PERSONAL_OUTSIDE_TYPE = 'personal-outside'"
contains "ui.js: ключ вне команды" "$UIJS" 'function accountPersonalKeyCardHtml'
contains "ui.js: форма ключа вне команды" "$UIJS" 'keysOutsideSetForm'
contains "ui.js: группы команды" "$UIJS" 'function deviceMemberGroupsCardHtml'
contains "ui.js: создание группы" "$UIJS" 'function handleTeamGroupSubmit'
contains "ui.js: удаление группы" "$UIJS" 'function deleteTeamGroupConfirm'
contains "ui.js: лимиты субъектов" "$UIJS" 'function renderAnalyticsLimitCardV13'
contains "ui.js: удаление лимита субъекта" "$UIJS" 'function removeAnalyticsSubjectLimit'
contains "ui.js: выбор ограничения" "$UIJS" 'analyticsLimitSubject'
contains "ui.js: три типа ключей" "$UIJS" 'personal-outside'
contains "ui.js: право limits.manage" "$UIJS" "'limits.manage'"
contains "Swift: allowlist team.group.create" "$SRC_DIR/DeviceAgentController.swift" '"team.group.create"'
contains "Swift: allowlist keys.outside.create" "$SRC_DIR/DeviceAgentController.swift" '"keys.outside.create"'
contains "Swift: право limits.manage" "$SRC_DIR/DeviceAgentController.swift" '"limits.manage",'
contains "Swift: парсер groupId" "$SRC_DIR/DeviceAgentController.swift" 'func groupId('
contains "Swift: парсер stringList" "$SRC_DIR/DeviceAgentController.swift" 'func stringList('
contains "Node: TeamStore группы" "$ROOT/src/team.mjs" 'createMemberGroup('
contains "Node: TeamStore право limits.manage" "$ROOT/src/team.mjs" "'limits.manage'"
contains "Node: usage-limits strictest" "$ROOT/src/usage-limits.mjs" 'export function evaluateRequestLimits'
contains "Node: usage-limits субъектные" "$ROOT/src/usage-limits.mjs" 'setSubjectLimit('
contains "Node: usage-access personal-outside" "$ROOT/src/usage-access.mjs" 'limitTargetInfo'
contains "Node: тест v0.13" "$ROOT/test/v013-keys-limits.test.mjs" 'v0.13 personal-outside'

# v0.23.0: раздел API-ключи — две вкладки (Личные и Командные), без лично-командных ключей, связок и ключа хаба
contains "index.html: пункт меню API-ключи" "$UI_DIR/index.html" 'data-action="nav" data-view="api-keys"'
contains "index.html: экран API-ключи" "$UI_DIR/index.html" 'id="view-api-keys"'
contains "index.html: контент API-ключи" "$UI_DIR/index.html" 'id="apiKeysContent"'
contains "ui.js: вкладки API-ключей" "$UIJS" 'const KEYS_TABS = ['
contains "ui.js: вкладка Личные" "$UIJS" "label: 'Личные'"
contains "ui.js: вкладка Командные" "$UIJS" "label: 'Командные'"
not_contains_file "ui.js: нет вкладки Личные в командах" "$UIJS" 'Личные в командах'
not_contains_file "ui.js: нет id вкладки personal-team" "$UIJS" "id: 'personal-team'"
contains "ui.js: рендер API-ключей" "$UIJS" 'function renderApiKeys'
contains "ui.js: личная вкладка" "$UIJS" 'function apiKeysPersonalPanelHtml'
contains "ui.js: командная вкладка" "$UIJS" 'function apiKeysTeamPanelHtml'
not_contains_file "ui.js: нет панели личных в командах" "$UIJS" 'apiKeysPersonalTeamPanelHtml'
contains "ui.js: загрузка API-ключей" "$UIJS" 'function loadApiKeysView'
contains "ui.js: форма создания личного ключа" "$UIJS" 'keysOutsideCreateForm'
contains "ui.js: форма создания командного ключа" "$UIJS" 'keysTeamCreateForm'
not_contains_file "ui.js: нет формы лично-командного ключа" "$UIJS" 'keysPersonalTeamCreateForm'
contains "ui.js: выбор команды для командного ключа" "$UIJS" 'keysTeamCreateTeam'
not_contains_file "ui.js: нет выбора команды для лично-командного ключа" "$UIJS" 'keysPersonalTeamCreateTeam'
contains "ui.js: кнопка создать личный ключ" "$UIJS" 'Создать личный ключ'
contains "ui.js: пустое состояние личных ключей" "$UIJS" 'Личных ключей пока нет'
contains "ui.js: бейдж обще-командного ключа" "$UIJS" 'ОБЩЕ-КОМАНДНЫЙ'
not_contains_file "ui.js: нет бейджа лично-командного ключа" "$UIJS" 'ЛИЧНЫЙ-КОМАНДНЫЙ'
contains "ui.js: вкладки data-action keys-tab" "$UIJS" 'data-action="keys-tab"'
contains "ui.js: отзыв личного ключа" "$UIJS" 'data-action="keys-outside-revoke"'
not_contains_file "ui.js: нет отзыва лично-командного ключа" "$UIJS" 'data-action="keys-personal-team-revoke"'
contains "ui.js: показ личного ключа" "$UIJS" 'data-action="keys-outside-reveal"'
contains "ui.js: bridgeCall keys.outside.create" "$UIJS" "bridgeCall('keys.outside.create'"
contains "ui.js: bridgeCall keys.outside.revoke" "$UIJS" "bridgeCall('keys.outside.revoke'"
contains "ui.js: bridgeCall keys.outside.list" "$UIJS" "bridgeCall('keys.outside.list'"
not_contains_file "ui.js: нет bridgeCall keys.personal.revoke" "$UIJS" "keys.personal.revoke"
not_contains_file "ui.js: нет bridgeCall keys.personal.set" "$UIJS" "keys.personal.set"
not_contains_file "ui.js: нет вызовов keys.personal." "$UIJS" "keys.personal."
contains "ui.js: bridgeCall keys.create" "$UIJS" "bridgeCall('keys.create'"
contains "ui.js: keys.create type team" "$UIJS" "type: 'team'"
not_contains_file "ui.js: keys.create type personal" "$UIJS" "type: 'personal'"
contains "ui.js: showSecretOnce для новых ключей" "$UIJS" 'showSecretOnce({ keyId:'
contains "ui.js: чужие личные ключи без показа" "$UIJS" 'const canReveal = !revoked && record.isLocal'
contains "ui.js: фильтр командных ключей" "$UIJS" "record.type === 'team'"
not_contains_file "ui.js: нет фильтра лично-командных ключей" "$UIJS" "record.type === 'personal'"
contains "ui.js: карточка ключей на экране команды" "$UIJS" 'deviceKeysCardHtml(scopedDs)'
contains "ui.js: миграция активной группы link" "$UIJS" 'function migrateActiveLinkGroup'
contains "ui.js: проверка активной группы link" "$UIJS" "status.activeKind !== 'link'"
contains "ui.js: переход из link на обзор" "$UIJS" "navigate('overview')"
not_contains_file "ui.js: нет Создать связку" "$UIJS" 'Создать связку'
not_contains_file "ui.js: нет Связка по умолчанию" "$UIJS" 'Моя связка'
not_contains_file "ui.js: нет Связка «" "$UIJS" 'Связка «'
not_contains_file "ui.js: нет option связка" "$UIJS" 'option value="связка"'
not_contains_file "ui.js: нет data-kind link" "$UIJS" 'data-kind="link"'
not_contains_file "ui.js: нет скрытого меню Связки" "$UIJS" 'navLinksItems'
not_contains_file "index.html: нет текста Связки" "$UI_DIR/index.html" 'Связки'
not_contains_file "index.html: нет Создать связку" "$UI_DIR/index.html" 'Создать связку'
not_contains_file "ui.js: нет показа hub key" "$UIJS" 'hubKeyDisplay'
not_contains_file "ui.js: нет кнопки toggle-hub-key" "$UIJS" 'toggle-hub-key'
not_contains_file "ui.js: нет кнопки copy-hub-key" "$UIJS" 'copy-hub-key'
not_contains_file "ui.js: нет updateHubKeyDisplay" "$UIJS" 'updateHubKeyDisplay'
not_contains_file "ui.js: нет maskHubKey" "$UIJS" 'maskHubKey'
not_contains_file "ui.js: нет hubKeyRevealed" "$UIJS" 'hubKeyRevealed'
not_contains_file "ui.js: нет карточки Ключ хаба" "$UIJS" '<h3>Ключ хаба</h3>'
contains "ui.js: ссылка интеграций в API-ключи" "$UIJS" 'Перейти в API-ключи'
contains "ui.js: ссылка аккаунта в API-ключи" "$UIJS" 'Открыть API-ключи'
not_contains_file "ui.js: нет record.hash" "$UIJS" 'record.hash'
not_contains_file "ui.js: нет rawKey" "$UIJS" 'rawKey'
not_contains_file "index.html: нет secretKey" "$UI_DIR/index.html" 'secretKey'
contains "ui.css: вкладки API-ключей" "$UICSS" '.keys-tabs {'
contains "ui.css: личная панель ключей" "$UICSS" '.keys-panel--personal'
contains "ui.css: командная панель ключей" "$UICSS" '.keys-panel--team'
not_contains_file "ui.css: нет лично-командной панели ключей" "$UICSS" '.keys-panel--personal-team'
contains "ui.css: бейдж командного ключа" "$UICSS" '.key-type-badge--team'
not_contains_file "ui.css: нет бейджа лично-командного ключа" "$UICSS" '.key-type-badge--personal-team'
contains "ui.css: строка командного ключа" "$UICSS" '.api-key-row--team'
not_contains_file "ui.css: нет строки лично-командного ключа" "$UICSS" '.api-key-row--personal-team'
not_contains_file "ui.css: нет вкладки лично-командного ключа" "$UICSS" '.keys-tab--personal-team'

# v0.23.0: обязательный облачный аккаунт - гейт разделов, офлайн-режим, без автосоздания ключей
contains "index.html: стартовый cloud-gate" "$UI_DIR/index.html" 'data-cloud-gate="loading"'
contains "index.html: аккаунт стартовый" "$UI_DIR/index.html" 'id="view-account" data-view="account"'
contains "index.html: экран загрузки аккаунта" "$UI_DIR/index.html" 'Загружаем облачный аккаунт'
contains "ui.js: isCloudLoggedIn" "$UIJS" 'function isCloudLoggedIn'
contains "ui.js: applyCloudGate" "$UIJS" 'function applyCloudGate'
contains "ui.js: cloudGatePhase" "$UIJS" 'function cloudGatePhase'
contains "ui.js: cloudViewAllowed" "$UIJS" 'function cloudViewAllowed'
contains "ui.js: refreshCloudSession" "$UIJS" 'function refreshCloudSession'
contains "ui.js: renderCloudOffline" "$UIJS" 'function renderCloudOffline'
contains "ui.js: afterCloudAuth" "$UIJS" 'function afterCloudAuth'
contains "ui.js: cloudOfflineBannerHtml" "$UIJS" 'function cloudOfflineBannerHtml'
contains "ui.js: retryCloudConnection" "$UIJS" 'function retryCloudConnection'
contains "ui.js: офлайн-сообщение" "$UIJS" 'Нет связи с облачным сервером. Доступны настройки и хранилище.'
contains "ui.js: настройки подключения к серверу" "$UIJS" 'Настройки подключения к серверу'
contains "ui.js: вход обязателен" "$UIJS" 'Вход обязателен: без облачного аккаунта доступны только вход/регистрация и настройки подключения к серверу.'
contains "ui.js: редирект без входа" "$UIJS" "if ((gatePhase === 'loading' || gatePhase === 'logged-out') && view !== 'account')"
contains "ui.js: офлайн-гейт разделов" "$UIJS" "if (gatePhase === 'offline' && view !== 'account' && view !== 'settings')"
contains "ui.js: кнопка повторить связь" "$UIJS" 'data-action="cloud-retry"'
contains "ui.js: после входа обзор" "$UIJS" "navigate('overview', { updateHash: true, silent: true })"
contains "ui.js: после входа аккаунт офлайн" "$UIJS" "navigate('account', { updateHash: true, silent: true })"
AUTH_CALLS=$(awk '/async function handleAccountLogin/,/async function handleAccountPassword/' "$UIJS" | grep -Fc 'afterCloudAuth();' || true)
check "ui.js: вход/регистрация/восстановление открывают обзор" test "$AUTH_CALLS" -eq 3
contains "ui.js: коды восстановления на обзоре" "$UIJS" 'const recovery = cloudRecoveryHtml();'
contains "ui.js: навигация скрывает пункты" "$UIJS" 'button.hidden = !visible'
contains "ui.css: гейт loading/logged-out" "$UICSS" 'html[data-cloud-gate="logged-out"] .nav-item[data-view]:not([data-view="account"])'
contains "ui.css: офлайн без групп" "$UICSS" 'html[data-cloud-gate="offline"] .nav-groups'
contains "ui.css: офлайн-карточка" "$UICSS" '.cloud-offline-card'
contains "ui.css: карточка загрузки" "$UICSS" '.cloud-gate-loading-card'
AUTH_BLOCK_KEYS=$(awk '/async function handleAccountLogin/,/async function handleAccountPassword/' "$UIJS" | grep -Ec 'keys\.(create|outside\.create)|showSecretOnce' || true)
check "ui.js: вход/регистрация не создают ключи" test "$AUTH_BLOCK_KEYS" -eq 0
AUTH_HTML_KEYS=$(awk '/function cloudAuthHtml/,/function cloudProfileCardHtml/' "$UIJS" | grep -Ec 'Создать ключ|keys\.create|Ключ хаба' || true)
check "ui.js: экран входа без создания ключа хаба" test "$AUTH_HTML_KEYS" -eq 0

# v0.23.0: облачный шлюз - подтверждения клиентов, выбор ключей, аудит, настройки Hermes
contains "ui.js: подтверждения клиентов шлюза" "$UIJS" 'cloudGatewayApprovals'
contains "ui.js: карточки подтверждения" "$UIJS" 'cloud-gateway-approval-actions'
contains "ui.js: кнопка Разрешить" "$UIJS" 'data-action="cloud-gateway-approve"'
contains "ui.js: кнопка Отклонить" "$UIJS" 'data-action="cloud-gateway-deny"'
contains "ui.js: API подтверждения" "$UIJS" '/api/cloud/gateway/approvals'
contains "ui.js: помнить клиента" "$UIJS" 'rememberDays'
contains "ui.js: выбор availableKeys" "$UIJS" 'availableKeys'
contains "ui.js: переключатель ключа" "$UIJS" 'data-action="cloud-gateway-key-toggle"'
contains "ui.js: подсказка про все активные ключи" "$UIJS" 'По умолчанию разрешены все активные BYOK-ключи. Снимите галочки с тех, которым облачный шлюз не нужен.'
contains "ui.js: последние запросы" "$UIJS" 'Запросов пока нет'
contains "ui.js: лимит аудита" "$UIJS" 'CLOUD_GATEWAY_AUDIT_LIMIT = 8'
contains "ui.js: копирование настроек Hermes" "$UIJS" 'data-action="cloud-gateway-copy"'
contains "ui.js: текст настроек Hermes" "$UIJS" 'API Key: ваш byokdock_...'
contains "ui.js: тост настроек" "$UIJS" 'Настройки скопированы'
contains "ui.js: опрос шлюза" "$UIJS" 'CLOUD_GATEWAY_POLL_MS = 2800'
contains "ui.js: подпись данных шлюза" "$UIJS" 'cloudGatewaySignature'
contains "ui.js: остановка опроса" "$UIJS" 'stopCloudGatewayPolling'
contains "ui.js: остановка опроса вне аккаунта" "$UIJS" "if (view !== 'account')"
contains "ui.css: подтверждения шлюза" "$UICSS" '.cloud-gateway-approvals'
contains "ui.css: действия подтверждения" "$UICSS" '.cloud-gateway-approval-actions'
contains "ui.css: ключи шлюза" "$UICSS" '.cloud-gateway-key.is-allowed'
contains "ui.css: аудит шлюза" "$UICSS" '.cloud-gateway-audit-row'
contains "ui.js: аудит шлюза" "$UIJS" 'cloud-gateway-audit'
GW_BLOCK_SECRETS=$(awk '/const CLOUD_GATEWAY_POLL_MS/,/function renderAccount/' "$UIJS" | grep -Ec 'secretKey|keyHash|keySalt|apiKey|rawKey|state\.key|Authorization' || true)
check "ui.js: в блоке шлюза нет сырых секретов" test "$GW_BLOCK_SECRETS" -eq 0
GW_BLOCK_DASHES=$(awk '/const CLOUD_GATEWAY_POLL_MS/,/function renderAccount/' "$UIJS" | grep -Ec '[—–]' || true)
check "ui.js: в блоке шлюза нет длинных тире" test "$GW_BLOCK_DASHES" -eq 0
not_contains_file "ui.js: шлюз без сырых хешей" "$UIJS" 'keyHash'
not_contains_file "ui.js: шлюз без соли ключей" "$UIJS" 'keySalt'
not_contains_file "ui.js: настройки Hermes без сырого ключа" "$UIJS" 'API Key: ${state.key}'

# --- Иконка и кэш macOS ---
ICON_SWIFT="$ROOT/scripts/make-macos-icon.swift"
ICON_REFRESH="$ROOT/scripts/refresh-macos-icon-cache.sh"
contains "make-macos-icon: тёмный #07090a" "$ICON_SWIFT" 'calibratedRed: 7.0 / 255.0, green: 9.0 / 255.0, blue: 10.0 / 255.0'
contains "make-macos-icon: лаймовый #d7ff73" "$ICON_SWIFT" 'calibratedRed: 215.0 / 255.0, green: 255.0 / 255.0, blue: 115.0 / 255.0'
contains "make-macos-icon: чернила #0b0e08" "$ICON_SWIFT" 'calibratedRed: 11.0 / 255.0, green: 14.0 / 255.0, blue: 8.0 / 255.0'
contains "make-macos-icon: три полосы и точка" "$ICON_SWIFT" 'Три вертикальные полосы разной высоты'
not_contains_file "make-macos-icon: без градиента" "$ICON_SWIFT" 'NSGradient'
not_contains_file "make-macos-icon: без янтарного градиента" "$ICON_SWIFT" 'amberGradient'
not_contains_file "make-macos-icon: без янтарного цвета" "$ICON_SWIFT" '0.96, green: 0.62, blue: 0.07'
not_contains_file "make-macos-icon: без старого ключа (tooth1)" "$ICON_SWIFT" 'tooth1'
check "есть scripts/refresh-macos-icon-cache.sh" test -f "$ICON_REFRESH"
check "scripts/refresh-macos-icon-cache.sh исполняемый" test -x "$ICON_REFRESH"
contains "refresh-macos-icon-cache: путь по умолчанию" "$ICON_REFRESH" 'DEFAULT_APP="/Applications/BYOK Dock.app"'
contains "refresh-macos-icon-cache: touch бандла" "$ICON_REFRESH" 'touch "$APP"'
contains "refresh-macos-icon-cache: lsregister -f" "$ICON_REFRESH" '"$LSREGISTER" -f "$APP"'
contains "refresh-macos-icon-cache: --restart-dock" "$ICON_REFRESH" '--restart-dock'
contains "refresh-macos-icon-cache: killall Dock" "$ICON_REFRESH" 'killall Dock'
not_contains_file "refresh-macos-icon-cache: без повышения прав" "$ICON_REFRESH" 'sudo'
contains "build-macos: вызывает refresh-macos-icon-cache.sh" "$ROOT/scripts/build-macos.sh" 'refresh-macos-icon-cache.sh'
contains "verify-macos-bundle: сверяет sha256 AppIcon.icns" "$ROOT/scripts/verify-macos-bundle.sh" 'shasum -a 256'

# --- Версии ---
check "Info.plist: версия 0.23.0" bash -c "/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' '$ROOT/macos/Info.plist' | grep -qx '0.23.0'"
check "Info.plist: build 27" bash -c "/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' '$ROOT/macos/Info.plist' | grep -qx '27'"
check "project.yml: MARKETING_VERSION 0.23.0" bash -c "grep -q 'MARKETING_VERSION: \"0.23.0\"' '$ROOT/macos/project.yml'"
check "project.yml: CURRENT_PROJECT_VERSION 27" bash -c "grep -q 'CURRENT_PROJECT_VERSION: \"27\"' '$ROOT/macos/project.yml'"
check "verify-macos-bundle.sh: ожидает 0.23.0" bash -c "grep -q 'BYOKDOCK_VERSION:-0.23.0' '$ROOT/scripts/verify-macos-bundle.sh'"
check "build-macos.sh: VERSION 0.23.0" bash -c "grep -q '^VERSION=\"0.23.0\"' '$ROOT/scripts/build-macos.sh'"
not_contains "нет ссылок на AppHeaderView" 'AppHeaderView'
not_contains "нет ссылок на SettingsView" 'SettingsView'
not_contains "нет ссылок на NativeControls" 'NativeControls'
not_contains "нет системных серых кнопок .borderedProminent" '\.buttonStyle\(\.borderedProminent\)|\.tint\(\.red\)'
not_contains "нет .background(.bar)" '\.background\(\.bar\)'

echo "Swift self-test темы/палитры/геометрии"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/byokdock-theme-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
if xcrun swiftc -parse-as-library -O -target arm64-apple-macos14.0 \
  "$THEME_SRC" "$THEME_TEST" -o "$TMP_DIR/native-theme-test" >"$TMP_DIR/compile.log" 2>&1; then
  pass "NativeThemeSelfTest компилируется"
  if "$TMP_DIR/native-theme-test" >"$TMP_DIR/theme.log" 2>&1; then
    pass "NativeThemeSelfTest выполнен"
    tail -1 "$TMP_DIR/theme.log"
  else
    fail "NativeThemeSelfTest выполнен"
    tail -30 "$TMP_DIR/theme.log"
  fi
else
  fail "NativeThemeSelfTest компилируется"
  sed -n '1,60p' "$TMP_DIR/compile.log"
fi

echo "Swift self-test vault без пароля (мастер-ключ, Keychain, аргументы, миграция)"
if xcrun swiftc -parse-as-library -swift-version 5 -O -target arm64-apple-macos14.0 \
  "$SRC_DIR/ServerConfig.swift" \
  "$SRC_DIR/KeychainStore.swift" \
  "$SRC_DIR/VaultAuto.swift" \
  "$ROOT/macos/Tests/VaultAutoSelfTest.swift" -o "$TMP_DIR/vault-auto-test" >"$TMP_DIR/vault-auto-compile.log" 2>&1; then
  pass "VaultAutoSelfTest компилируется"
  if "$TMP_DIR/vault-auto-test" >"$TMP_DIR/vault-auto.log" 2>&1; then
    pass "VaultAutoSelfTest выполнен"
    grep -c "  PASS  " "$TMP_DIR/vault-auto.log" | awk '{print "  INFO  Swift PASS-проверок vault-auto: " $1}'
    tail -1 "$TMP_DIR/vault-auto.log"
  else
    fail "VaultAutoSelfTest выполнен"
    grep "  FAIL  " "$TMP_DIR/vault-auto.log" | head -30
    tail -20 "$TMP_DIR/vault-auto.log"
  fi
else
  fail "VaultAutoSelfTest компилируется"
  sed -n '1,80p' "$TMP_DIR/vault-auto-compile.log"
fi

echo "Swift self-test моста/локальной схемы/офлайн-состояний"
if xcrun swiftc -parse-as-library -swift-version 5 -O -target arm64-apple-macos14.0 \
  "$SRC_DIR/ServerConfig.swift" \
  "$SRC_DIR/KeychainStore.swift" \
  "$SRC_DIR/VaultAuto.swift" \
  "$SRC_DIR/RemoteProfile.swift" \
  "$SRC_DIR/SSHCommandBuilder.swift" \
  "$SRC_DIR/RemoteServerController.swift" \
  "$SRC_DIR/AppSettings.swift" \
  "$SRC_DIR/ServerController.swift" \
  "$SRC_DIR/NativeTheme.swift" \
  "$SRC_DIR/ThemeSync.swift" \
  "$SRC_DIR/AppState.swift" \
  "$SRC_DIR/LocalUISchemeHandler.swift" \
  "$SRC_DIR/IntegrationFormats.swift" \
  "$SRC_DIR/IntegrationWriter.swift" \
  "$SRC_DIR/IntegrationBuilders.swift" \
  "$SRC_DIR/AppBridge.swift" \
  "$SRC_DIR/DeviceAgentController.swift" \
  "$BRIDGE_TEST" -o "$TMP_DIR/app-bridge-test" >"$TMP_DIR/bridge-compile.log" 2>&1; then
  pass "AppBridgeSelfTest компилируется"
  if "$TMP_DIR/app-bridge-test" >"$TMP_DIR/bridge.log" 2>&1; then
    pass "AppBridgeSelfTest выполнен"
    tail -1 "$TMP_DIR/bridge.log"
    grep -c "  PASS  " "$TMP_DIR/bridge.log" | awk '{print "  INFO  Swift PASS-проверок моста: " $1}'
  else
    fail "AppBridgeSelfTest выполнен"
    tail -40 "$TMP_DIR/bridge.log"
  fi
else
  fail "AppBridgeSelfTest компилируется"
  sed -n '1,80p' "$TMP_DIR/bridge-compile.log"
fi

echo "Итого: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" -ne 0 ]; then
  echo "Self-тесты оболочки НЕ ПРОЙДЕНЫ." >&2
  exit 1
fi
echo "Self-тесты оболочки пройдены (приложение не запускалось)."
