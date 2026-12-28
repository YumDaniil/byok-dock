#!/bin/bash
# Self-тесты v0.8.0 «Устройства и команда» (LAN-MVP):
#   1) DeviceSelfTest — парсер/маршрутизация команд моста, QR (CoreImage);
#   2) TeamSelfTest — реальный Node-runtime (`byokdock device runtime --stdio`)
#      на временном HOME: роли/права/владелец, запреты, код спаривания.
# Приложение НЕ запускается, окна не открываются, Keychain не используется,
# реальные ~/.config/byokdock и ~/.ssh не затрагиваются.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC_DIR="$ROOT/macos/Sources/BYOKDock"
DEVICE_TEST="$ROOT/macos/Tests/DeviceSelfTest.swift"
TEAM_TEST="$ROOT/macos/Tests/TeamSelfTest.swift"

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

echo "Структурные проверки v0.8.0 (устройства и команда)"
for file in DeviceAgentController.swift AppBridge.swift AppState.swift AppDelegate.swift ServerConfig.swift; do
  check "есть Sources/BYOKDock/$file" test -f "$SRC_DIR/$file"
done
contains "AppBridge: deviceCommand" "$SRC_DIR/AppBridge.swift" 'var deviceCommand: (BridgeDeviceRequest) async -> [String: Any]'
contains "DeviceAgentController: allowlist команд устройств" "$SRC_DIR/DeviceAgentController.swift" 'static let allowedCommands: Set<String> = ['
contains "DeviceAgentController: все 8 прав" "$SRC_DIR/DeviceAgentController.swift" '"devices.manage",'
contains "AppBridge: remote.open loopback" "$SRC_DIR/AppBridge.swift" 'url.host == "127.0.0.1"'
contains "DeviceAgentController: QR data URL" "$SRC_DIR/DeviceAgentController.swift" 'data:image/png;base64,'
contains "DeviceAgentController: runtime stdio" "$SRC_DIR/DeviceAgentController.swift" '"device", "runtime", "--stdio"'
contains "DeviceAgentController: server.control" "$SRC_DIR/DeviceAgentController.swift" 'await self?.handleServerControl('
contains "DeviceAgentController: только локальный ServerController" "$SRC_DIR/DeviceAgentController.swift" 'await state.server.startFromUI()'
contains "DeviceAgentController: не запускает GUI" "$SRC_DIR/DeviceAgentController.swift" 'proc.executableURL = nodeURL'
contains "AppState: deviceAgent" "$SRC_DIR/AppState.swift" 'let deviceAgent: DeviceAgentController'
contains "AppState: полный выход завершает агент" "$SRC_DIR/AppState.swift" 'deviceAgent.terminateNow()'
contains "AppDelegate: power off завершает агент" "$SRC_DIR/AppDelegate.swift" 'AppState.shared.deviceAgent.terminateNow()'
contains "Node: CLI device" "$ROOT/src/cli.mjs" "runDeviceCli(rest, { readHidden })"
contains "Node: device agent headless" "$ROOT/src/device-cli.mjs" 'byokdock device agent'
contains "Node: TLS 1.3 канал" "$ROOT/src/device-channel.mjs" "export const TLS_MIN_VERSION = 'TLSv1.3'"
contains "Node: pin сертификата" "$ROOT/src/device-channel.mjs" "CHANNEL_PIN_MISMATCH"
contains "Node: одноразовый код" "$ROOT/src/device-pairing.mjs" "PAIR_CODE_USED"
contains "Node: discovery без секретов" "$ROOT/src/lan-discovery.mjs" 'ANNOUNCE_KEYS'
contains "Node: агент не слушает 8787" "$ROOT/src/device-agent.mjs" 'Порт агента устройств не может совпадать с портом serve'
contains "Node: права проверяются на агенте" "$ROOT/src/device-agent.mjs" '_requirePermission(deviceId'
contains "Node: прокси только UI/API" "$ROOT/src/device-http-path.mjs" "isAllowedProxyPath"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/byokdock-devices-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Swift self-test моста устройств (парсер, QR, маршрутизация)"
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
  "$DEVICE_TEST" -o "$TMP_DIR/device-self-test" >"$TMP_DIR/device-compile.log" 2>&1; then
  pass "DeviceSelfTest компилируется"
  if "$TMP_DIR/device-self-test" >"$TMP_DIR/device.log" 2>&1; then
    pass "DeviceSelfTest выполнен"
    grep -c "  PASS  " "$TMP_DIR/device.log" | awk '{print "  INFO  Swift PASS-проверок устройств: " $1}'
    tail -1 "$TMP_DIR/device.log"
  else
    fail "DeviceSelfTest выполнен"
    grep "  FAIL  " "$TMP_DIR/device.log" | head -30
    tail -20 "$TMP_DIR/device.log"
  fi
else
  fail "DeviceSelfTest компилируется"
  sed -n '1,80p' "$TMP_DIR/device-compile.log"
fi

echo "Swift self-test команды через Node-runtime (temp HOME)"
if xcrun swiftc -parse-as-library -swift-version 5 -O -target arm64-apple-macos14.0 \
  "$TEAM_TEST" -o "$TMP_DIR/team-self-test" >"$TMP_DIR/team-compile.log" 2>&1; then
  pass "TeamSelfTest компилируется"
  NODE_BIN="$(command -v node || true)"
  if [ -z "$NODE_BIN" ]; then
    fail "node не найден в PATH для TeamSelfTest"
  else
    if NODE_BIN="$NODE_BIN" BYOKDOCK_BIN_PATH="$ROOT/bin/byokdock.mjs" "$TMP_DIR/team-self-test" >"$TMP_DIR/team.log" 2>&1; then
      pass "TeamSelfTest выполнен"
      grep -c "  PASS  " "$TMP_DIR/team.log" | awk '{print "  INFO  Swift PASS-проверок команды: " $1}'
      tail -1 "$TMP_DIR/team.log"
    else
      fail "TeamSelfTest выполнен"
      grep "  FAIL  " "$TMP_DIR/team.log" | head -30
      tail -30 "$TMP_DIR/team.log"
    fi
  fi
else
  fail "TeamSelfTest компилируется"
  sed -n '1,80p' "$TMP_DIR/team-compile.log"
fi

echo "Итого: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" -ne 0 ]; then
  echo "Self-тесты устройств НЕ ПРОЙДЕНЫ." >&2
  exit 1
fi
echo "Self-тесты устройств пройдены (приложение не запускалось)."
