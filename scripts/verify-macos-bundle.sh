#!/bin/bash
# Проверка собранного бандла BYOK Dock.app. Приложение НЕ запускается.
# Использование: scripts/verify-macos-bundle.sh "/path/to/BYOK Dock.app"
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="${1:-$ROOT/macos/build/BYOK Dock.app}"
EXPECTED_VERSION="${BYOKDOCK_VERSION:-0.21.1}"
EXPECTED_BUILD="${BYOKDOCK_BUILD:-25}"
EXPECTED_BUNDLE_ID="ru.byokdock.app"
EXPECTED_DISPLAY_NAME="BYOK Dock"
EXPECTED_NODE_VERSION="v${BYOKDOCK_NODE_VERSION:-26.13.0}"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS  $*"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL  $*"; }
check() {
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then pass "$label"; else fail "$label"; fi
}

echo "Проверка бандла: $APP"
if [ ! -d "$APP" ]; then
  echo "  FAIL  бандл не найден: $APP"
  exit 1
fi

PLIST="$APP/Contents/Info.plist"
if [ ! -f "$PLIST" ]; then
  echo "  FAIL  нет Contents/Info.plist"
  exit 1
fi

if plutil -lint "$PLIST" >/dev/null 2>&1; then pass "Info.plist — корректный plist"; else fail "Info.plist — некорректный plist"; fi

plist_value() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST" 2>/dev/null || true
}

[ "$(plist_value CFBundleIdentifier)" = "$EXPECTED_BUNDLE_ID" ] \
  && pass "CFBundleIdentifier = $EXPECTED_BUNDLE_ID" \
  || fail "CFBundleIdentifier = $(plist_value CFBundleIdentifier) (ожидалось $EXPECTED_BUNDLE_ID)"

[ "$(plist_value CFBundleShortVersionString)" = "$EXPECTED_VERSION" ] \
  && pass "CFBundleShortVersionString = $EXPECTED_VERSION" \
  || fail "CFBundleShortVersionString = $(plist_value CFBundleShortVersionString) (ожидалось $EXPECTED_VERSION)"

[ "$(plist_value CFBundleVersion)" = "$EXPECTED_BUILD" ] \
  && pass "CFBundleVersion = $EXPECTED_BUILD" \
  || fail "CFBundleVersion = $(plist_value CFBundleVersion) (ожидалось $EXPECTED_BUILD)"

[ "$(plist_value CFBundleDisplayName)" = "$EXPECTED_DISPLAY_NAME" ] \
  && pass "CFBundleDisplayName = $EXPECTED_DISPLAY_NAME" \
  || fail "CFBundleDisplayName = $(plist_value CFBundleDisplayName) (ожидалось $EXPECTED_DISPLAY_NAME)"

[ "$(plist_value CFBundleIconFile)" = "AppIcon" ] \
  && pass "CFBundleIconFile = AppIcon" \
  || fail "CFBundleIconFile = $(plist_value CFBundleIconFile) (ожидалось AppIcon)"

EXECUTABLE="$(plist_value CFBundleExecutable)"
BIN="$APP/Contents/MacOS/$EXECUTABLE"
if [ -n "$EXECUTABLE" ] && [ -x "$BIN" ]; then
  pass "исполняемый файл Contents/MacOS/$EXECUTABLE"
else
  fail "нет исполняемого файла Contents/MacOS/$EXECUTABLE"
fi

if [ -x "$BIN" ]; then
  case "$(file "$BIN")" in
    *"Mach-O 64-bit executable arm64"*) pass "основной бинарник — arm64 Mach-O" ;;
    *) fail "основной бинарник не arm64 Mach-O" ;;
  esac
  ARCHS="$(lipo -archs "$BIN" 2>/dev/null || true)"
  if [ "$ARCHS" = "arm64" ]; then pass "lipo -archs основного бинарника: arm64"; else fail "lipo -archs основного бинарника: $ARCHS"; fi
  BAD_MAIN_LIBS="$(otool -L "$BIN" 2>/dev/null | awk 'NR > 1 { print $1 }' | grep -Ev '^(/System/Library/|/usr/lib/)' || true)"
  if [ -z "$BAD_MAIN_LIBS" ]; then pass "otool -L основного бинарника — только системные библиотеки"; else fail "основной бинарник зависит от внешних библиотек: $BAD_MAIN_LIBS"; fi
fi

# ATS: только локальная сеть/localhost, без произвольного HTTP.
if [ "$(plist_value NSAppTransportSecurity:NSAllowsLocalNetworking)" = "true" ]; then pass "ATS: NSAllowsLocalNetworking = true"; else fail "ATS: NSAllowsLocalNetworking не true"; fi
if [ "$(plist_value NSAppTransportSecurity:NSAllowsArbitraryLoads)" = "true" ]; then fail "ATS: NSAllowsArbitraryLoads=true (недопустимо)"; else pass "ATS: NSAllowsArbitraryLoads не включён"; fi
if [ "$(plist_value NSAppTransportSecurity:NSAllowsArbitraryLoadsInWebContent)" = "true" ]; then fail "ATS: NSAllowsArbitraryLoadsInWebContent=true (недопустимо)"; else pass "ATS: NSAllowsArbitraryLoadsInWebContent не включён"; fi
if [ "$(plist_value NSAppTransportSecurity:NSExceptionDomains:localhost:NSExceptionAllowsInsecureHTTPLoads)" = "true" ]; then pass "ATS: исключение только для localhost"; else fail "ATS: нет исключения localhost"; fi
if [ "$(plist_value NSAppTransportSecurity:NSExceptionDomains:127.0.0.1:NSExceptionAllowsInsecureHTTPLoads)" = "true" ]; then pass "ATS: исключение для 127.0.0.1"; else fail "ATS: нет исключения 127.0.0.1"; fi
if [ "$(plist_value LSMultipleInstancesProhibited)" = "true" ]; then pass "LSMultipleInstancesProhibited = true"; else fail "LSMultipleInstancesProhibited не true"; fi

# Подпись (ad-hoc) и отсутствие App Sandbox.
if codesign --verify --deep --strict "$APP" >/dev/null 2>&1; then pass "codesign --verify --deep --strict"; else fail "codesign --verify --deep --strict"; fi
SIGN_INFO="$(codesign -dv "$APP" 2>&1 || true)"
case "$SIGN_INFO" in
  *"Signature=adhoc"*) pass "подпись ad-hoc" ;;
  *) fail "подпись не ad-hoc" ;;
esac
ENTITLEMENTS="$(codesign -d --entitlements :- "$APP" 2>/dev/null || true)"
case "$ENTITLEMENTS" in
  *"com.apple.security.app-sandbox"*)
    fail "entitlements содержат App Sandbox" ;;
  *)
    pass "App Sandbox отсутствует (нужен запуск встроенного Node и LAN)" ;;
esac

# Ресурсы.
RES="$APP/Contents/Resources"
NODE="$RES/node"
if [ -x "$NODE" ]; then pass "есть Contents/Resources/node (исполняемый)"; else fail "нет исполняемого Contents/Resources/node"; fi
for rel in \
  "AppIcon.icns" \
  "Node-LICENSE.txt" \
  "app/bin/byokdock.mjs" \
  "app/src/cli.mjs" \
  "app/src/server.mjs" \
  "app/src/runtime.mjs" \
  "app/src/vault.mjs" \
  "app/src/hermes-sync.mjs" \
  "app/src/team.mjs" \
  "app/src/personal-keys.mjs" \
  "app/src/device-identity.mjs" \
  "app/src/device-cert.mjs" \
  "app/src/device-channel.mjs" \
  "app/src/lan-discovery.mjs" \
  "app/src/device-pairing.mjs" \
  "app/src/device-client.mjs" \
  "app/src/device-agent.mjs" \
  "app/src/device-controller.mjs" \
  "app/src/device-runtime.mjs" \
  "app/src/device-cli.mjs" \
  "app/src/device-http-path.mjs" \
  "app/src/usage-ledger.mjs" \
  "app/src/usage-limits.mjs" \
  "app/src/usage-access.mjs" \
  "app/src/usage-report.mjs" \
  "app/src/accounts.mjs" \
  "app/src/public-analytics.mjs" \
  "app/src/cloud-client.mjs" \
  "app/src/analytics-sync.mjs" \
  "app/src/cloud-teams.mjs" \
  "app/src/cloud-personal.mjs" \
  "app/src/cloud-gateway-agent.mjs" \
  "app/src/relay-ws.mjs" \
  "app/src/relay.mjs" \
  "app/src/relay-config.mjs" \
  "app/public/index.html" \
  "app/public/ui.css" \
  "app/public/ui.js" \
  "app/package.json"; do
  if [ -f "$RES/$rel" ]; then pass "есть Resources/$rel"; else fail "нет Resources/$rel"; fi
done

if [ -s "$RES/AppIcon.icns" ]; then pass "AppIcon.icns не пустой ($(stat -f%z "$RES/AppIcon.icns") байт)"; else fail "AppIcon.icns пустой или отсутствует"; fi

# Иконка в бандле должна побайтно совпадать с эталоном из macos/Resources,
# иначе в сборку мог просочиться старый ключ.
ICON_BUNDLE="$RES/AppIcon.icns"
ICON_SOURCE="$ROOT/macos/Resources/AppIcon.icns"
if [ ! -f "$ICON_SOURCE" ]; then
  fail "эталон иконки не найден: macos/Resources/AppIcon.icns"
elif [ -f "$ICON_BUNDLE" ]; then
  ICON_HASH="$(shasum -a 256 "$ICON_BUNDLE" 2>/dev/null | awk '{ print $1 }')"
  ICON_SOURCE_HASH="$(shasum -a 256 "$ICON_SOURCE" 2>/dev/null | awk '{ print $1 }')"
  if [ -n "$ICON_HASH" ] && [ "$ICON_HASH" = "$ICON_SOURCE_HASH" ]; then
    pass "AppIcon.icns совпадает с macos/Resources/AppIcon.icns (sha256 ${ICON_HASH:0:12}…)"
  else
    fail "AppIcon.icns не совпадает с macos/Resources/AppIcon.icns (в бандле ${ICON_HASH:0:12}…, эталон ${ICON_SOURCE_HASH:0:12}…)"
  fi
else
  fail "AppIcon.icns отсутствует в бандле: $ICON_BUNDLE"
fi

if [ -n "$(find "$RES/app" -name node_modules -print -quit 2>/dev/null)" ]; then fail "в бандле есть node_modules"; else pass "в Resources/app нет node_modules"; fi
if [ -d "$RES/Resources" ]; then fail "лишняя вложенная папка Resources/Resources"; else pass "структура Resources плоская (без вложенной Resources)"; fi

if cmp -s "$ROOT/package.json" "$RES/app/package.json"; then pass "package.json в бандле совпадает с проектом"; else fail "package.json в бандле отличается"; fi
for dir in bin src public; do
  if diff -rq "$ROOT/$dir" "$RES/app/$dir" >/dev/null 2>&1; then pass "$dir/ в бандле совпадает с проектом"; else fail "$dir/ в бандле отличается от проекта"; fi
done

# Встроенный Node: архитектура, только системные dylib, работоспособность без Homebrew.
if [ -x "$NODE" ]; then
  case "$(file "$NODE")" in
    *"Mach-O 64-bit executable arm64"*) pass "Node — arm64 Mach-O" ;;
    *) fail "Node не arm64 Mach-O" ;;
  esac
  NODE_LIBS="$(otool -L "$NODE" 2>/dev/null | awk 'NR > 1 { print $1 }')"
  BAD_LIBS="$(printf '%s\n' "$NODE_LIBS" | grep -Ev '^(/System/Library/|/usr/lib/)' || true)"
  if [ -z "$BAD_LIBS" ]; then pass "otool -L Node — только системные dylib"; else fail "Node зависит от внешних dylib: $BAD_LIBS"; fi
  case "$NODE_LIBS" in
    *"/opt/homebrew/"*|*"/usr/local/"*|*"@rpath"*|*"@executable_path"*)
      fail "otool -L Node содержит Homebrew/@rpath пути" ;;
    *)
      pass "otool -L Node без Homebrew/@rpath" ;;
  esac
  if codesign --verify --strict "$NODE" >/dev/null 2>&1; then pass "подпись встроенного Node валидна"; else fail "подпись встроенного Node недействительна"; fi
  NODE_VER="$(env -i HOME="$HOME" PATH=/usr/bin:/bin "$NODE" --version 2>/dev/null || true)"
  if [ "$NODE_VER" = "$EXPECTED_NODE_VERSION" ]; then pass "встроенный Node запускается без Homebrew окружения: $NODE_VER"; else fail "встроенный Node: '$NODE_VER' (ожидалось $EXPECTED_NODE_VERSION)"; fi
  if env -i HOME="$HOME" PATH=/usr/bin:/bin "$NODE" --check "$RES/app/bin/byokdock.mjs" >/dev/null 2>&1; then pass "node --check app/bin/byokdock.mjs"; else fail "node --check app/bin/byokdock.mjs"; fi
  if env -i HOME="$HOME" PATH=/usr/bin:/bin "$NODE" --check "$RES/app/src/server.mjs" >/dev/null 2>&1; then pass "node --check app/src/server.mjs"; else fail "node --check app/src/server.mjs"; fi
  if env -i HOME="$HOME" PATH=/usr/bin:/bin "$NODE" --check "$RES/app/src/device-agent.mjs" >/dev/null 2>&1; then pass "node --check app/src/device-agent.mjs"; else fail "node --check app/src/device-agent.mjs"; fi
  if env -i HOME="$HOME" PATH=/usr/bin:/bin "$NODE" --check "$RES/app/src/device-runtime.mjs" >/dev/null 2>&1; then pass "node --check app/src/device-runtime.mjs"; else fail "node --check app/src/device-runtime.mjs"; fi
fi

SIZE="$(du -sh "$APP" | awk '{print $1}')"
echo "  INFO  размер бандла: $SIZE"
echo "Итого: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" -ne 0 ]; then
  echo "Проверка бандла НЕ ПРОЙДЕНА." >&2
  exit 1
fi
echo "Проверка бандла пройдена (приложение не запускалось)."
