#!/bin/bash
# Сборка и упаковка BYOK Dock.app (v0.20.2) без запуска приложения.
#   1) staging официального Node + файлов сервера (scripts/stage-runtime.sh)
#   2) xcodegen generate
#   3) xcodebuild Release (arm64, без подписи Xcode)
#   4) ad-hoc codesign с минимальными entitlements (без App Sandbox)
#   5) проверки: plutil, codesign, otool, ресурсы, версия (scripts/verify-macos-bundle.sh)
#   6) копирование в /Applications/BYOK Dock.app (старая копия — в бэкап, не удаляется)
#   7) сброс кэша иконки macOS (scripts/refresh-macos-icon-cache.sh; не при BYOKDOCK_SKIP_INSTALL=1)
# Приложение НЕ запускается: ни open, ни прямое исполнение .app.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MACOS_DIR="$ROOT/macos"
BUILD_DIR="$MACOS_DIR/build"
APP_NAME="BYOK Dock"
APP_PATH="$BUILD_DIR/$APP_NAME.app"
INSTALL_PATH="/Applications/$APP_NAME.app"
BACKUP_DIR="$BUILD_DIR/backups"
PROJECT="$MACOS_DIR/BYOKDock.xcodeproj"
SCHEME="BYOKDock"
DERIVED="$BUILD_DIR/DerivedData"
LOG="$BUILD_DIR/xcodebuild.log"
VERSION="0.20.2"
XCODEGEN="${XCODEGEN:-/opt/homebrew/bin/xcodegen}"
SKIP_INSTALL="${BYOKDOCK_SKIP_INSTALL:-0}"

fail() {
  echo "Ошибка: $*" >&2
  exit 1
}

echo "== BYOK Dock macOS build v${VERSION} =="

# 0. Диск: порог 50 ГБ (в CI можно снизить через BYOKDOCK_MIN_FREE_GB).
MIN_FREE_GB="${BYOKDOCK_MIN_FREE_GB:-50}"
AVAIL_GB="$(df -g / | awk 'NR == 2 { print $4 }')"
if [ "${AVAIL_GB:-0}" -lt "$MIN_FREE_GB" ]; then
  fail "свободно ${AVAIL_GB} ГБ (< ${MIN_FREE_GB} ГБ). Сборка остановлена."
fi
echo "Свободно на диске: ${AVAIL_GB} ГБ"

[ -x "$XCODEGEN" ] || fail "xcodegen не найден: $XCODEGEN"
command -v xcodebuild >/dev/null 2>&1 || fail "xcodebuild не найден"

# 1. Staging runtime (официальный Node tar + app files).
bash "$ROOT/scripts/stage-runtime.sh"

# 2. XcodeGen.
echo "== xcodegen generate =="
( cd "$MACOS_DIR" && "$XCODEGEN" generate )
[ -d "$PROJECT" ] || fail "XcodeGen не создал $PROJECT"

# 3. Xcode Release build. Подпись — вручную ad-hoc после сборки.
echo "== xcodebuild Release =="
mkdir -p "$BUILD_DIR"
rm -rf "$APP_PATH"
set +e
xcodebuild \
  -project "$PROJECT" \
  -scheme "$SCHEME" \
  -configuration Release \
  -derivedDataPath "$DERIVED" \
  -destination 'platform=macOS,arch=arm64' \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  build > "$LOG" 2>&1
BUILD_STATUS=$?
set -e
if [ "$BUILD_STATUS" -ne 0 ] || ! grep -q "\*\* BUILD SUCCEEDED \*\*" "$LOG"; then
  echo "---- последние строки журнала xcodebuild ----" >&2
  tail -60 "$LOG" >&2 || true
  fail "xcodebuild не собрал приложение (код $BUILD_STATUS)"
fi
PRODUCT="$DERIVED/Build/Products/Release/$APP_NAME.app"
[ -d "$PRODUCT" ] || fail "продукт xcodebuild не найден: $PRODUCT"

# 4. Копия в build/ и ad-hoc подпись.
echo "== ad-hoc codesign =="
ditto --rsrc --extattr "$PRODUCT" "$APP_PATH"
codesign --force --sign - --entitlements "$MACOS_DIR/BYOKDock.entitlements" "$APP_PATH"
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

# 5. Проверки бандла.
echo "== проверка бандла =="
bash "$ROOT/scripts/verify-macos-bundle.sh" "$APP_PATH"

# 6. Установка в /Applications (без запуска).
if [ "$SKIP_INSTALL" = "1" ]; then
  echo "Установка пропущена (BYOKDOCK_SKIP_INSTALL=1). Собранный бандл: $APP_PATH"
  exit 0
fi

echo "== установка в $INSTALL_PATH =="
TMP_INSTALL="/Applications/.byokdock-new-$$.app"
ditto --rsrc --extattr "$APP_PATH" "$TMP_INSTALL"

if [ -e "$INSTALL_PATH" ]; then
  mkdir -p "$BACKUP_DIR"
  STAMP="$(date +%Y%m%d-%H%M%S)"
  BACKUP="$BACKUP_DIR/$APP_NAME-$STAMP.app"
  echo "Существующая копия сохраняется в бэкап: $BACKUP"
  ditto --rsrc --extattr "$INSTALL_PATH" "$BACKUP"
  OLD_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$BACKUP/Contents/Info.plist" 2>/dev/null || echo '?')"
  echo "Бэкап старой копии: версия $OLD_VERSION"
  rm -rf "$INSTALL_PATH"
fi
mv "$TMP_INSTALL" "$INSTALL_PATH"

echo "== проверка установленной копии =="
bash "$ROOT/scripts/verify-macos-bundle.sh" "$INSTALL_PATH"

# 7. Сброс кэша иконки после замены бандла в /Applications (Dock не перезапускаем:
# при необходимости пользователь запускает скрипт с --restart-dock).
echo "== сброс кэша иконки macOS =="
bash "$ROOT/scripts/refresh-macos-icon-cache.sh" "$INSTALL_PATH"

INSTALLED_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$INSTALL_PATH/Contents/Info.plist")"
echo "Готово: $INSTALL_PATH (версия $INSTALLED_VERSION)."
echo "Приложение НЕ запускалось: только сборка, подпись, проверка и копирование."
