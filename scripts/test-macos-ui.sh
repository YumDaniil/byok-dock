#!/bin/bash
# Self-тесты визуальной оболочки v0.5.0: компилирует NativeTheme.swift с
# macos/Tests/NativeThemeSelfTest.swift и проверяет структуру панели/темы.
# Приложение НЕ запускается, окна не открываются.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC_DIR="$ROOT/macos/Sources/BYOKDock"
THEME_SRC="$SRC_DIR/NativeTheme.swift"
TEST_SRC="$ROOT/macos/Tests/NativeThemeSelfTest.swift"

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
not_contains() {
  local label="$1" pattern="$2"
  if grep -R -qE -- "$pattern" "$SRC_DIR" 2>/dev/null; then fail "$label"; else pass "$label"; fi
}

echo "Структурные проверки оболочки v0.5.0"
for file in AppHeaderView.swift ThemeSync.swift NativeTheme.swift NativeControls.swift RootView.swift SettingsView.swift WebView.swift AppState.swift WindowAccessor.swift; do
  check "есть Sources/BYOKDock/$file" test -f "$SRC_DIR/$file"
done
check "ToolbarView.swift удалён (нет мёртвого кода)" test ! -e "$SRC_DIR/ToolbarView.swift"

contains "AppState: fullSizeContentView" "$SRC_DIR/AppState.swift" "window.styleMask.insert(.fullSizeContentView)"
contains "AppState: скрытый заголовок" "$SRC_DIR/AppState.swift" "window.titleVisibility = .hidden"
contains "AppState: прозрачный titlebar" "$SRC_DIR/AppState.swift" "window.titlebarAppearsTransparent = true"
contains "AppState: toolbar = nil" "$SRC_DIR/AppState.swift" "window.toolbar = nil"
contains "AppState: без линии titlebar" "$SRC_DIR/AppState.swift" "window.titlebarSeparatorStyle = .none"
contains "AppState: окно тянется за фон/панель" "$SRC_DIR/AppState.swift" "window.isMovableByWindowBackground = true"
contains "AppState: окно настроек в том же стиле" "$SRC_DIR/AppState.swift" "window.styleMask = [.titled, .closable, .miniaturizable, .fullSizeContentView]"

contains "AppHeaderView: резерв под traffic lights" "$SRC_DIR/AppHeaderView.swift" "NativeLayout.trafficLightReserve"
contains "AppHeaderView: высота панели" "$SRC_DIR/AppHeaderView.swift" "NativeLayout.headerHeight"
contains "AppHeaderView: область перетаскивания" "$SRC_DIR/AppHeaderView.swift" "WindowDragView"
contains "AppHeaderView: кнопка «Запустить»" "$SRC_DIR/AppHeaderView.swift" "server.startRequested()"
contains "AppHeaderView: кнопка «Остановить»" "$SRC_DIR/AppHeaderView.swift" "server.stopRequested()"
contains "AppHeaderView: кнопка «Перезапустить»" "$SRC_DIR/AppHeaderView.swift" "server.restartRequested()"
contains "AppHeaderView: LAN-бейдж" "$SRC_DIR/AppHeaderView.swift" "LAN · без шифрования"
contains "AppHeaderView: кнопка настроек" "$SRC_DIR/AppHeaderView.swift" "onSettings()"
contains "AppHeaderView: одна панель с нижним бордером" "$SRC_DIR/AppHeaderView.swift" "theme.border.color"
contains "AppHeaderView: тема из окружения" "$SRC_DIR/AppHeaderView.swift" "@Environment(\\.nativeTheme)"

contains "RootView: AppHeaderView вместо ToolbarView" "$SRC_DIR/RootView.swift" "AppHeaderView("
contains "RootView: WKWebView под панелью" "$SRC_DIR/RootView.swift" "WebContentView("
contains "RootView: пароль в стиле веб-UI" "$SRC_DIR/RootView.swift" "nativeFieldChrome(focused: passwordFocused)"
contains "RootView: карточка пароля/ошибок" "$SRC_DIR/RootView.swift" "cardChrome("
contains "RootView: тема синхронизируется" "$SRC_DIR/RootView.swift" "themeSync.theme"
contains "RootView: настройки темы в окружении" "$SRC_DIR/RootView.swift" ".environment(\\.nativeTheme, theme)"

contains "WebView: пользовательский скрипт темы" "$SRC_DIR/WebView.swift" "WKUserScript("
contains "WebView: ThemeBridgeSpec.userScript" "$SRC_DIR/WebView.swift" "ThemeBridgeSpec.userScript"
contains "WebView: обработчик сообщений" "$SRC_DIR/WebView.swift" "context.coordinator.messageHandler"
contains "WebView: имя моста" "$SRC_DIR/WebView.swift" "ThemeBridgeSpec.handlerName"
contains "WebView: повторный запрос темы после загрузки" "$SRC_DIR/WebView.swift" "didFinish navigation"

contains "ThemeSync: ключ темы из ui.js" "$SRC_DIR/NativeTheme.swift" "byokdock_theme"
contains "ThemeSync: ключ акцента из ui.js" "$SRC_DIR/NativeTheme.swift" "byokdock_accent"
contains "ThemeSync: MutationObserver" "$SRC_DIR/NativeTheme.swift" "MutationObserver"
contains "ThemeSync: системная тема по умолчанию" "$SRC_DIR/ThemeSync.swift" "ThemeBootstrap.initialTheme"
contains "ThemeSync: реакция на смену темы macOS" "$SRC_DIR/ThemeSync.swift" "AppleInterfaceThemeChangedNotification"
contains "ThemeSync: сохранение последней темы" "$SRC_DIR/ThemeSync.swift" "native.lastTheme"

contains "SettingsView: карточки веб-UI" "$SRC_DIR/SettingsView.swift" "NativeCard("
contains "SettingsView: кастомный переключатель" "$SRC_DIR/SettingsView.swift" "NativeToggleStyle()"
contains "SettingsView: поля в стиле веб-UI" "$SRC_DIR/SettingsView.swift" "nativeFieldChrome(focused: portFocused)"
contains "SettingsView: заголовок окна с резервом" "$SRC_DIR/SettingsView.swift" "NativeLayout.trafficLightReserve"
contains "SettingsView: версия 0.5.0" "$SRC_DIR/SettingsView.swift" "0.5.0"

not_contains "нет системных серых кнопок .borderedProminent" "\\.buttonStyle\\(\\.borderedProminent\\)|\\.tint\\(\\.red\\)"
not_contains "нет системных roundedBorder-полей" "\\.textFieldStyle\\(\\.roundedBorder\\)"
not_contains "нет .background(.bar)" "\\.background\\(\\.bar\\)"
not_contains "нет ссылок на ToolbarView" "ToolbarView"

check "Info.plist: версия 0.5.0" bash -c "/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' '$ROOT/macos/Info.plist' | grep -qx '0.5.0'"
check "Info.plist: build 5" bash -c "/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' '$ROOT/macos/Info.plist' | grep -qx '5'"
check "project.yml: MARKETING_VERSION 0.5.0" bash -c "grep -q 'MARKETING_VERSION: \"0.5.0\"' '$ROOT/macos/project.yml'"
check "verify-macos-bundle.sh: ожидает 0.5.0" bash -c "grep -q 'BYOKDOCK_VERSION:-0.5.0' '$ROOT/scripts/verify-macos-bundle.sh'"

echo "Swift self-test темы/палитры/геометрии"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/byokdock-theme-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
if xcrun swiftc -parse-as-library -O -target arm64-apple-macos14.0 \
  "$THEME_SRC" "$TEST_SRC" -o "$TMP_DIR/native-theme-test" >"$TMP_DIR/compile.log" 2>&1; then
  pass "NativeThemeSelfTest компилируется"
  if "$TMP_DIR/native-theme-test"; then
    pass "NativeThemeSelfTest выполнен"
  else
    fail "NativeThemeSelfTest выполнен"
  fi
else
  fail "NativeThemeSelfTest компилируется"
  sed -n '1,60p' "$TMP_DIR/compile.log"
fi

echo "Итого: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" -ne 0 ]; then
  echo "Self-тесты оболочки НЕ ПРОЙДЕНЫ." >&2
  exit 1
fi
echo "Self-тесты оболочки пройдены (приложение не запускалось)."
