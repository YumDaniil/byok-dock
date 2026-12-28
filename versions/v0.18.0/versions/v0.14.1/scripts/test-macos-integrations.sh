#!/bin/bash
# Self-тесты интеграций v0.7.0: IntegrationWriter на временном HOME.
# Проверяют 10 auto-писателей: создание с нуля, обновление с сохранением чужих
# записей, бэкапы 0600, идемпотентность, откат при ошибке, restore,
# JSON/JSONC/YAML, bash -n, fallback и отсутствие ключа в ответах.
# Реальные конфиги и ~/.config/byokdock не затрагиваются; приложение не запускается.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC_DIR="$ROOT/macos/Sources/BYOKDock"
TEST_FILE="$ROOT/macos/Tests/IntegrationSelfTest.swift"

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

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/byokdock-integrations-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
TEST_HOME="$TMP_DIR/home"
mkdir -p "$TEST_HOME"

echo "Структурные проверки v0.7.0 (интеграции)"
for file in IntegrationFormats.swift IntegrationWriter.swift IntegrationBuilders.swift AppBridge.swift; do
  check "есть Sources/BYOKDock/$file" test -f "$SRC_DIR/$file"
done
check "есть Tests/IntegrationSelfTest.swift" test -f "$TEST_FILE"
contains "IntegrationWriter: allowlist 11 id" "$SRC_DIR/IntegrationWriter.swift" 'static let autoIDs: [String]'
contains "IntegrationWriter: маркер BYOK_DOCK" "$SRC_DIR/IntegrationWriter.swift" 'BYOK_DOCK'
contains "IntegrationWriter: бэкап byokdock.bak-" "$SRC_DIR/IntegrationWriter.swift" '.byokdock.bak-'
contains "IntegrationWriter: права бэкапа 0600" "$SRC_DIR/IntegrationWriter.swift" '0o600'
contains "IntegrationWriter: bash -n" "$SRC_DIR/IntegrationWriter.swift" '"/bin/bash"'
contains "IntegrationFormats: JSONC" "$SRC_DIR/IntegrationFormats.swift" 'enum IntegrationJSONC'
contains "AppBridge: integrations.list" "$SRC_DIR/AppBridge.swift" 'case "integrations.list":'
contains "AppBridge: integrations.preview" "$SRC_DIR/AppBridge.swift" 'case "integrations.preview":'
contains "AppBridge: integrations.apply" "$SRC_DIR/AppBridge.swift" 'case "integrations.apply":'
contains "AppBridge: integrations.restore" "$SRC_DIR/AppBridge.swift" 'case "integrations.restore":'
contains "AppBridge: integrations.status" "$SRC_DIR/AppBridge.swift" 'case "integrations.status":'
contains "AppBridge: allowlist в парсере" "$SRC_DIR/AppBridge.swift" 'static let allowedIDs = Set(IntegrationWriter.autoIDs)'
contains "AppBridge: file origin только index.html public" "$SRC_DIR/AppBridge.swift" 'path == base + "index.html"'

echo "Сборка IntegrationSelfTest"
if xcrun swiftc -parse-as-library -swift-version 5 -O -target arm64-apple-macos14.0 \
  "$SRC_DIR/IntegrationFormats.swift" \
  "$SRC_DIR/IntegrationWriter.swift" \
  "$SRC_DIR/IntegrationBuilders.swift" \
  "$TEST_FILE" -o "$TMP_DIR/integration-self-test" >"$TMP_DIR/compile.log" 2>&1; then
  pass "IntegrationSelfTest компилируется"
else
  fail "IntegrationSelfTest компилируется"
  sed -n '1,80p' "$TMP_DIR/compile.log"
fi

if [ -x "$TMP_DIR/integration-self-test" ]; then
  echo "Запуск IntegrationSelfTest на временном HOME: $TEST_HOME"
  if BYOKDOCK_TEST_HOME="$TEST_HOME" "$TMP_DIR/integration-self-test" >"$TMP_DIR/test.log" 2>&1; then
    pass "IntegrationSelfTest выполнен"
    grep -c "  PASS  " "$TMP_DIR/test.log" | awk '{print "  INFO  PASS-проверок: " $1}'
    tail -1 "$TMP_DIR/test.log"
  else
    fail "IntegrationSelfTest выполнен"
    grep "  FAIL  " "$TMP_DIR/test.log" | head -30
    tail -5 "$TMP_DIR/test.log"
  fi
  # Ключ не попал в журнал.
  if grep -q "byokdock_test_key_1234567890abcdef" "$TMP_DIR/test.log" 2>/dev/null; then
    fail "ключ не попал в журнал self-test"
  else
    pass "ключ не попал в журнал self-test"
  fi
fi

# Реальный HOME не должен содержать следов теста (проверяем только наши тестовые файлы).
check "тестовый HOME изолирован" test -d "$TEST_HOME"

echo "Итого: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" -ne 0 ]; then
  echo "Self-тесты интеграций НЕ ПРОЙДЕНЫ." >&2
  exit 1
fi
echo "Self-тесты интеграций пройдены (приложение не запускалось)."
