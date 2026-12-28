#!/bin/sh
# BYOK Dock Web — запуск локального сервера и веб-интерфейса.
# Нужен Node.js 22+ (рекомендуется 26.13.0).
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Не найден Node.js. Установите Node.js 22+ и повторите запуск."
  exit 1
fi
exec node bin/byokdock.mjs serve --port "${BYOKDOCK_PORT:-8787}" "$@"
