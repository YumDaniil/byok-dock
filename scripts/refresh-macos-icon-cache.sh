#!/bin/bash
# Сброс кэша иконки macOS для бандла BYOK Dock.app (Finder / Dock / LaunchServices).
# Использование:
#   scripts/refresh-macos-icon-cache.sh [--restart-dock] [path-to-app]
# По умолчанию: /Applications/BYOK Dock.app
# Без повышения прав: touch бандла, lsregister -f и (по флагу) killall Dock.
set -uo pipefail

DEFAULT_APP="/Applications/BYOK Dock.app"
APP=""
RESTART_DOCK=0

usage() {
  cat <<EOF
Использование: $(basename "$0") [--restart-dock] [path-to-app]
  path-to-app      путь к .app (по умолчанию: $DEFAULT_APP)
  --restart-dock   после сброса перезапустить Dock (killall Dock)
  -h, --help       показать эту справку
Скрипт обновляет mtime бандла и перерегистрирует его в LaunchServices (lsregister -f).
Права администратора не требуются.
EOF
}

fail() {
  echo "Ошибка: $*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --restart-dock)
      RESTART_DOCK=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      while [ "$#" -gt 0 ]; do
        [ -z "$APP" ] || fail "указано больше одного пути к приложению"
        APP="$1"
        shift
      done
      break
      ;;
    -*)
      echo "Ошибка: неизвестный флаг: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      [ -z "$APP" ] || fail "указано больше одного пути к приложению"
      APP="$1"
      ;;
  esac
  shift
done

APP="${APP:-$DEFAULT_APP}"
while [[ "$APP" == */ && "$APP" != "/" ]]; do
  APP="${APP%/}"
done

[ -d "$APP" ] || fail "бандл не найден: $APP"
[ -f "$APP/Contents/Info.plist" ] || fail "это не .app-бандл (нет Contents/Info.plist): $APP"

APP_DIR="$(cd "$(dirname "$APP")" 2>/dev/null && pwd)" || fail "не удалось определить каталог: $(dirname "$APP")"
APP="$APP_DIR/$(basename "$APP")"

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [ ! -x "$LSREGISTER" ]; then
  LSREGISTER="$(command -v lsregister 2>/dev/null || true)"
fi
[ -n "$LSREGISTER" ] && [ -x "$LSREGISTER" ] || fail "lsregister не найден (ожидался системный путь LaunchServices)"

echo "== Сброс кэша иконки macOS =="
echo "Приложение: $APP"

if touch "$APP" 2>/dev/null; then
  echo "  OK    touch приложения: mtime бандла обновлён"
else
  fail "не удалось обновить mtime (touch): $APP — проверьте владельца и права"
fi

if LSREG_OUT="$("$LSREGISTER" -f "$APP" 2>&1)"; then
  echo "  OK    lsregister -f: бандл перерегистрирован в LaunchServices"
else
  fail "lsregister -f завершился с ошибкой для $APP${LSREG_OUT:+: $LSREG_OUT}"
fi

if [ "$RESTART_DOCK" = "1" ]; then
  if killall Dock 2>/dev/null; then
    echo "  OK    killall Dock: Dock перезапущен"
  else
    echo "  WARN  Dock не перезапущен (возможно, он не запущен); попробуйте выйти и войти в систему" >&2
  fi
fi

echo "Готово. Если Finder или Dock всё ещё показывает старую иконку:"
if [ "$RESTART_DOCK" != "1" ]; then
  echo "  - перезапустите Dock: $(basename "$0") --restart-dock \"$APP\""
fi
echo "  - перезапустите Finder или выйдите и войдите в систему."
