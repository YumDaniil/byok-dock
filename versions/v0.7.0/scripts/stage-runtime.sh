#!/bin/bash
# Staging встроенного runtime для macOS-приложения BYOK Dock:
#   1) официальный Node.js для darwin-arm64 (tar с nodejs.org, проверка SHA-256 и otool -L);
#   2) bin/, src/, public/, package.json, LICENSE сервера — в macos/Resources/app.
# node_modules не копируется: у сервера нет runtime-зависимостей.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_VERSION="${BYOKDOCK_NODE_VERSION:-26.13.0}"
NODE_SHA256="${BYOKDOCK_NODE_SHA256:-d38bd5e5a2ddce6bbb5ce45e46e208337da4d51fffe611e567fd32073d6439f6}"
NODE_TARBALL="node-v${NODE_VERSION}-darwin-arm64.tar.gz"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}"
CACHE_DIR="$ROOT/macos/.cache"
RES_DIR="$ROOT/macos/Resources"
APP_DIR="$RES_DIR/app"

mkdir -p "$CACHE_DIR" "$RES_DIR"

TARBALL="$CACHE_DIR/$NODE_TARBALL"
if [ ! -f "$TARBALL" ]; then
  echo "Скачивание официального Node ${NODE_VERSION} (darwin-arm64)…"
  curl -fL --retry 3 --proto '=https' --tlsv1.2 -o "$TARBALL.part" "$NODE_URL"
  mv "$TARBALL.part" "$TARBALL"
fi

ACTUAL_SHA="$(shasum -a 256 "$TARBALL" | awk '{print $1}')"
if [ "$ACTUAL_SHA" != "$NODE_SHA256" ]; then
  echo "Ошибка: SHA-256 архива Node не совпадает." >&2
  echo "  ожидалось: $NODE_SHA256" >&2
  echo "  получено:  $ACTUAL_SHA" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/byokdock-node.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

EXTRACT_DIR="$WORK_DIR/node-v${NODE_VERSION}-darwin-arm64"
tar -xzf "$TARBALL" -C "$WORK_DIR" \
  "node-v${NODE_VERSION}-darwin-arm64/bin/node" \
  "node-v${NODE_VERSION}-darwin-arm64/LICENSE"

SRC_NODE="$EXTRACT_DIR/bin/node"
SRC_LICENSE="$EXTRACT_DIR/LICENSE"
[ -f "$SRC_NODE" ] || { echo "Ошибка: в архиве Node нет bin/node" >&2; exit 1; }
[ -f "$SRC_LICENSE" ] || { echo "Ошибка: в архиве Node нет LICENSE" >&2; exit 1; }

case "$(file "$SRC_NODE")" in
  *"Mach-O 64-bit executable arm64"*) ;;
  *)
    echo "Ошибка: бинарник Node не arm64 Mach-O:" >&2
    file "$SRC_NODE" >&2
    exit 1
    ;;
esac

# Node не должен зависеть от Homebrew/внешних dylib — только системные библиотеки.
SRC_NODE_LIBS="$(otool -L "$SRC_NODE")"
NON_SYSTEM_LIBS="$(printf '%s\n' "$SRC_NODE_LIBS" | awk 'NR > 1 { print $1 }' | grep -Ev '^(/System/Library/|/usr/lib/)' || true)"
if [ -n "$NON_SYSTEM_LIBS" ]; then
  echo "Ошибка: Node зависит от несистемных библиотек:" >&2
  echo "$NON_SYSTEM_LIBS" >&2
  printf '%s\n' "$SRC_NODE_LIBS" >&2
  exit 1
fi
case "$SRC_NODE_LIBS" in
  *"/opt/homebrew/"*|*"/usr/local/"*|*"@rpath"*|*"@executable_path"*)
    echo "Ошибка: otool -L показывает внешние зависимости Node." >&2
    printf '%s\n' "$SRC_NODE_LIBS" >&2
    exit 1
    ;;
esac

if [ -n "$(find "$ROOT/bin" "$ROOT/src" "$ROOT/public" -name node_modules -print -quit)" ]; then
  echo "Ошибка: в bin/src/public найден node_modules — он не должен попадать в бандл." >&2
  exit 1
fi

rm -rf "$APP_DIR"
mkdir -p "$APP_DIR"
cp -R "$ROOT/bin" "$APP_DIR/bin"
cp -R "$ROOT/src" "$APP_DIR/src"
cp -R "$ROOT/public" "$APP_DIR/public"
cp "$ROOT/package.json" "$APP_DIR/package.json"
cp "$ROOT/LICENSE" "$APP_DIR/LICENSE"
chmod -R u=rwX,go=rX "$APP_DIR"

cp "$SRC_NODE" "$RES_DIR/node"
chmod 755 "$RES_DIR/node"
cp "$SRC_LICENSE" "$RES_DIR/Node-LICENSE.txt"
chmod 644 "$RES_DIR/Node-LICENSE.txt"

if ! codesign --verify --strict "$RES_DIR/node" >/dev/null 2>&1; then
  echo "Предупреждение: официальная подпись Node не прошла проверку — подписываем ad-hoc." >&2
  codesign --force --sign - "$RES_DIR/node"
fi

STAGED_VERSION="$("$RES_DIR/node" --version)"
if [ "$STAGED_VERSION" != "v${NODE_VERSION}" ]; then
  echo "Ошибка: staged Node сообщает ${STAGED_VERSION}, ожидалось v${NODE_VERSION}." >&2
  exit 1
fi

if [ -e "$APP_DIR/node_modules" ]; then
  echo "Ошибка: node_modules попал в staging." >&2
  exit 1
fi

echo "OK: Node ${STAGED_VERSION} (официальный tar darwin-arm64, только системные dylib)"
echo "OK: app files -> macos/Resources/app (bin/, src/, public/, package.json, LICENSE; без node_modules)"
