#!/bin/bash
# Self-тесты удалённого SSH-режима v0.5.0.
# 1) структурные проверки исходников;
# 2) компиляция и запуск macos/Tests/RemoteSelfTest.swift с фейковым ssh
#    во временном каталоге (реальный ~/.ssh/config, ключи и хосты не трогаются).
# Приложение НЕ запускается, окна не открываются, Keychain не используется.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC_DIR="$ROOT/macos/Sources/BYOKDock"
TEST_SRC="$ROOT/macos/Tests/RemoteSelfTest.swift"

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

echo "Структурные проверки SSH-режима v0.5.0"
for file in RemoteProfile.swift SSHCommandBuilder.swift RemoteServerController.swift RemoteSettingsView.swift RemoteStatusBadge.swift; do
  check "есть Sources/BYOKDock/$file" test -f "$SRC_DIR/$file"
done

contains "RemoteProfile: alias-режим" "$SRC_DIR/RemoteProfile.swift" "case sshConfigAlias"
contains "RemoteProfile: ручной режим" "$SRC_DIR/RemoteProfile.swift" "case manual"
contains "RemoteProfile: remotePort" "$SRC_DIR/RemoteProfile.swift" "var remotePort: Int = RemoteProfile.defaultRemotePort"
contains "RemoteProfile: identityFile" "$SRC_DIR/RemoteProfile.swift" "var identityFile: String"
contains "RemoteProfile: UserDefaults-хранилище" "$SRC_DIR/RemoteProfile.swift" "enum RemoteProfileStore"
contains "RemoteProfile: аккаунт Keychain по профилю" "$SRC_DIR/RemoteProfile.swift" "secretAccount"

contains "SSHCommandBuilder: системный /usr/bin/ssh" "$SRC_DIR/SSHCommandBuilder.swift" 'static let sshPath = "/usr/bin/ssh"'
contains "SSHCommandBuilder: BatchMode=yes" "$SRC_DIR/SSHCommandBuilder.swift" '"-o", "BatchMode=yes"'
contains "SSHCommandBuilder: ConnectTimeout=10" "$SRC_DIR/SSHCommandBuilder.swift" '"-o", "ConnectTimeout=10"'
contains "SSHCommandBuilder: ServerAliveInterval=30" "$SRC_DIR/SSHCommandBuilder.swift" '"-o", "ServerAliveInterval=30"'
contains "SSHCommandBuilder: ServerAliveCountMax=3" "$SRC_DIR/SSHCommandBuilder.swift" '"-o", "ServerAliveCountMax=3"'
contains "SSHCommandBuilder: StrictHostKeyChecking=yes" "$SRC_DIR/SSHCommandBuilder.swift" '"-o", "StrictHostKeyChecking=yes"'
contains "SSHCommandBuilder: туннель только loopback" "$SRC_DIR/SSHCommandBuilder.swift" '127.0.0.1:\(localPort):127.0.0.1:\(resolved.remotePort)'
contains "SSHCommandBuilder: ExitOnForwardFailure" "$SRC_DIR/SSHCommandBuilder.swift" '"ExitOnForwardFailure=yes"'
contains "SSHCommandBuilder: serve --password-stdin" "$SRC_DIR/SSHCommandBuilder.swift" "serve --password-stdin --port"
contains "SSHCommandBuilder: nohup" "$SRC_DIR/SSHCommandBuilder.swift" "nohup"
contains "SSHCommandBuilder: bash -lc" "$SRC_DIR/SSHCommandBuilder.swift" '"bash -lc "'
contains "SSHCommandBuilder: экранирование shell" "$SRC_DIR/SSHCommandBuilder.swift" "static func shellSingleQuote"
contains "SSHCommandBuilder: подсказка ssh-add --apple-use-keychain" "$SRC_DIR/SSHCommandBuilder.swift" "ssh-add --apple-use-keychain"
contains "SSHCommandBuilder: понятная ошибка known_hosts" "$SRC_DIR/SSHCommandBuilder.swift" "known_hosts"
contains "SSHCommandBuilder: ssh-keygen -R" "$SRC_DIR/SSHCommandBuilder.swift" "ssh-keygen -R"
contains "SSHCommandBuilder: остановка только по PID byokdock" "$SRC_DIR/SSHCommandBuilder.swift" "grep -q -i byokdock"

contains "RemoteServerController: @MainActor ObservableObject" "$SRC_DIR/RemoteServerController.swift" "@MainActor"
contains "RemoteServerController: состояния" "$SRC_DIR/RemoteServerController.swift" "case startingRemote"
contains "RemoteServerController: checkRemote" "$SRC_DIR/RemoteServerController.swift" "func checkRemote(profile:"
contains "RemoteServerController: connect" "$SRC_DIR/RemoteServerController.swift" "func connect(profile:"
contains "RemoteServerController: disconnect" "$SRC_DIR/RemoteServerController.swift" "func disconnect()"
contains "RemoteServerController: stopRemoteServer" "$SRC_DIR/RemoteServerController.swift" "func stopRemoteServer(profile:"
contains "RemoteServerController: restartTunnel" "$SRC_DIR/RemoteServerController.swift" "func restartTunnel(profile:"
contains "RemoteServerController: Keychain по профилю" "$SRC_DIR/RemoteServerController.swift" "passwordStore.readPassword(account: profile.secretAccount)"
contains "RemoteServerController: «Забыть пароль»" "$SRC_DIR/RemoteServerController.swift" "func forgetPassword(profile:"
contains "RemoteServerController: health через туннель" "$SRC_DIR/RemoteServerController.swift" "ServerConfig.healthURL(port: port)"
contains "RemoteServerController: пароль только в stdin" "$SRC_DIR/RemoteServerController.swift" "stdin: password"
contains "RemoteServerController: SSH-туннель только loopback" "$SRC_DIR/RemoteServerController.swift" "SSHCommandBuilder.tunnelArguments"

contains "SettingsView: раздел удалённого сервера" "$SRC_DIR/SettingsView.swift" "RemoteSettingsView("
contains "SettingsView: подтверждение остановки remote" "$SRC_DIR/SettingsView.swift" "stopRemoteConfirmOverlay"
contains "SettingsView: переключатель режима" "$SRC_DIR/SettingsView.swift" "ModeSwitchView("
contains "RemoteSettingsView: alias и ручной режим" "$SRC_DIR/RemoteSettingsView.swift" "Host / порт / пользователь"
contains "RemoteSettingsView: проверка подключения" "$SRC_DIR/RemoteSettingsView.swift" "Проверить подключение"
contains "RemoteSettingsView: пароль скрытый" "$SRC_DIR/RemoteSettingsView.swift" "SecureField("
contains "RemoteSettingsView: предупреждение про SSH" "$SRC_DIR/RemoteSettingsView.swift" "StrictHostKeyChecking=yes"
contains "RemoteSettingsView: забыть пароль" "$SRC_DIR/RemoteSettingsView.swift" "Забыть пароль"

contains "RootView: удалённый placeholder" "$SRC_DIR/RootView.swift" "remotePlaceholder"
contains "RootView: пароль удалённого vault" "$SRC_DIR/RootView.swift" "Пароль удалённого vault"
contains "RootView: переключатель режима в шапке" "$SRC_DIR/RootView.swift" "onSwitchMode"
contains "RootView: возврат в локальный режим при ошибке" "$SRC_DIR/RootView.swift" "Вернуться в локальный режим"
contains "AppHeaderView: переключатель Локальный/Удалённый" "$SRC_DIR/AppHeaderView.swift" "ModeSwitchView("
contains "AppHeaderView: SSH-бейдж" "$SRC_DIR/AppHeaderView.swift" "RemoteStatusBadge("
contains "AppHeaderView: статус remote" "$SRC_DIR/AppHeaderView.swift" "Работает (удалённо)"
contains "AppState: переключение режима" "$SRC_DIR/AppState.swift" "func switchMode("
contains "ServerController: запрет локального запуска в remote" "$SRC_DIR/ServerController.swift" "guard isLocalMode else { return }"
contains "AppDelegate: автозапуск активного режима" "$SRC_DIR/AppDelegate.swift" "startActiveServerOnLaunch()"
contains "MenuBarController: переключение режима" "$SRC_DIR/MenuBarController.swift" "selectRemoteMode"
contains "AppSettings: режим сохраняется" "$SRC_DIR/AppSettings.swift" "server.mode"

not_contains "нет StrictHostKeyChecking=no" "StrictHostKeyChecking=no"
not_contains "нет sshpass в аргументах" '"sshpass"'
not_contains "нет туннеля на 0.0.0.0" "-L[^\"]*0\.0\.0\.0"
not_contains "пароль не пишется в appendLog" "appendLog\([^)]*(password|Password|secret)"

if grep -R -nE 'appendLog\(.*\\\(' "$SRC_DIR"/Remote*.swift 2>/dev/null | grep -qiE 'password|secret'; then
  fail "пароль не интерполируется в журнал"
else
  pass "пароль не интерполируется в журнал"
fi

echo "Swift self-test SSH-режима (фейковый ssh, временные каталоги)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/byokdock-remote-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
if xcrun swiftc -parse-as-library -O -target arm64-apple-macos14.0 \
  "$SRC_DIR/ServerConfig.swift" \
  "$SRC_DIR/KeychainStore.swift" \
  "$SRC_DIR/RemoteProfile.swift" \
  "$SRC_DIR/SSHCommandBuilder.swift" \
  "$SRC_DIR/RemoteServerController.swift" \
  "$SRC_DIR/AppSettings.swift" \
  "$TEST_SRC" -o "$TMP_DIR/remote-test" >"$TMP_DIR/compile.log" 2>&1; then
  pass "RemoteSelfTest компилируется"
  if "$TMP_DIR/remote-test" > "$TMP_DIR/test.log" 2>&1; then
    pass "RemoteSelfTest выполнен"
    tail -1 "$TMP_DIR/test.log"
    grep -E "FAIL" "$TMP_DIR/test.log" || true
  else
    fail "RemoteSelfTest выполнен"
    tail -30 "$TMP_DIR/test.log"
  fi
else
  fail "RemoteSelfTest компилируется"
  sed -n '1,60p' "$TMP_DIR/compile.log"
fi

echo "Итого: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" -ne 0 ]; then
  echo "Self-тесты SSH-режима НЕ ПРОЙДЕНЫ." >&2
  exit 1
fi
echo "Self-тесты SSH-режима пройдены (реальный SSH, ~/.ssh/config и Keychain не использовались)."
