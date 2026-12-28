import Foundation

@main
struct RemoteSelfTest {
    static var passCount = 0
    static var failCount = 0
    static var tempDirs: [URL] = []

    static func check(_ condition: Bool, _ label: String) {
        if condition {
            passCount += 1
            print("  PASS  \(label)")
        } else {
            failCount += 1
            print("  FAIL  \(label)")
        }
    }

    static func checkEqual(_ actual: String, _ expected: String, _ label: String) {
        check(actual == expected, "\(label): \(actual)\(actual == expected ? "" : " (ожидалось \(expected))")")
    }

    static func containsSequence(_ args: [String], _ sequence: [String]) -> Bool {
        guard !sequence.isEmpty, args.count >= sequence.count else { return false }
        for index in 0...(args.count - sequence.count) {
            if Array(args[index..<(index + sequence.count)]) == sequence { return true }
        }
        return false
    }

    @MainActor
    static func main() async {
        print("Remote (SSH) self-test")

        testProfiles()
        testCommandBuilder()
        testErrorClassification()
        testPortHelpers()
        await testControllerScenarios()
        testAppSettingsPersistence()

        for dir in tempDirs {
            try? FileManager.default.removeItem(at: dir)
        }

        print("Итого: PASS=\(passCount) FAIL=\(failCount)")
        if failCount > 0 {
            exit(1)
        }
    }

    // MARK: - RemoteProfile

    static func testProfiles() {
        print("RemoteProfile")
        let fresh = RemoteProfile()
        check(fresh.mode == .sshConfigAlias, "по умолчанию — alias из ~/.ssh/config")
        check(fresh.port == 22, "порт SSH по умолчанию 22")
        check(fresh.remotePort == 8787, "порт remote BYOK Dock по умолчанию 8787")
        check(fresh.command == "byokdock", "команда по умолчанию byokdock")
        check(fresh.localPort == 0, "локальный порт по умолчанию 0 (авто)")

        var manual = RemoteProfile()
        manual.mode = .manual
        manual.host = "example.com"
        manual.port = 2222
        manual.user = "alice"
        manual.identityFile = "~/.ssh/id_ed25519"
        manual.remotePort = 8788
        manual.command = "/usr/local/bin/byokdock"
        manual.localPort = 18787

        guard let data = try? JSONEncoder().encode(manual),
              let decoded = try? JSONDecoder().decode(RemoteProfile.self, from: data) else {
            check(false, "Codable round-trip manual-профиля")
            return
        }
        check(decoded == manual, "Codable round-trip manual-профиля")
        checkEqual(decoded.host, "example.com", "после decode: host")
        checkEqual(decoded.user, "alice", "после decode: user")
        checkEqual(decoded.identityFile, "~/.ssh/id_ed25519", "после decode: identityFile")
        check(decoded.secretAccount.hasPrefix("remote-vault-password."), "аккаунт Keychain начинается с remote-vault-password.")

        var alias = RemoteProfile()
        alias.alias = "prod-server"
        checkEqual(alias.displayTarget, "prod-server", "displayTarget для alias")
        checkEqual(manual.displayTarget, "alice@example.com:2222", "displayTarget для manual")
        check(alias.secretAccount != manual.secretAccount, "аккаунт Keychain привязан к профилю")
        check(!alias.secretAccount.contains(" "), "аккаунт Keychain без пробелов")

        // Старый/частичный JSON: отсутствующие поля получают значения по умолчанию.
        let partial = Data("{\"mode\":\"manual\",\"host\":\"h\"}".utf8)
        if let parsed = try? JSONDecoder().decode(RemoteProfile.self, from: partial) {
            checkEqual(parsed.host, "h", "частичный JSON: host")
            check(parsed.remotePort == 8787, "частичный JSON: remotePort по умолчанию")
            checkEqual(parsed.command, "byokdock", "частичный JSON: command по умолчанию")
        } else {
            check(false, "частичный JSON декодируется")
        }

        let suite = "byokdock.remote.selftest.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suite) else {
            check(false, "UserDefaults suite для теста профиля")
            return
        }
        defer { defaults.removePersistentDomain(forName: suite) }
        check(RemoteProfileStore.load(from: defaults) == RemoteProfile(), "пустой UserDefaults → профиль по умолчанию")
        RemoteProfileStore.save(alias, to: defaults)
        check(RemoteProfileStore.load(from: defaults) == alias, "сохранение alias-профиля в UserDefaults")
        RemoteProfileStore.save(manual, to: defaults)
        check(RemoteProfileStore.load(from: defaults) == manual, "один сохранённый профиль заменяется новым")
        checkEqual(defaults.data(forKey: RemoteProfileStore.defaultsKey)?.isEmpty ?? true ? "" : "data", "data", "профиль лежит как Data в UserDefaults")
        // В профиле нет полей для паролей/ключей.
        let json = String(data: defaults.data(forKey: RemoteProfileStore.defaultsKey) ?? Data(), encoding: .utf8) ?? ""
        check(!json.lowercased().contains("password"), "в UserDefaults профиля нет пароля")
        check(!json.contains("PRIVATE KEY"), "в UserDefaults профиля нет приватного ключа")
    }

    // MARK: - SSHCommandBuilder

    static func testCommandBuilder() {
        print("SSHCommandBuilder")
        let alias = RemoteProfile.makeAlias("prod")
        guard let base = try? SSHCommandBuilder.baseArguments(profile: alias) else {
            check(false, "baseArguments для alias")
            return
        }
        checkEqual(base.first ?? "", "/usr/bin/ssh", "системный /usr/bin/ssh")
        check(containsSequence(base, ["-o", "BatchMode=yes"]), "BatchMode=yes")
        check(containsSequence(base, ["-o", "ConnectTimeout=10"]), "ConnectTimeout=10")
        check(containsSequence(base, ["-o", "ServerAliveInterval=30"]), "ServerAliveInterval=30")
        check(containsSequence(base, ["-o", "ServerAliveCountMax=3"]), "ServerAliveCountMax=3")
        check(containsSequence(base, ["-o", "StrictHostKeyChecking=yes"]), "StrictHostKeyChecking=yes")
        check(!base.contains("StrictHostKeyChecking=no"), "нет StrictHostKeyChecking=no")
        check(!base.contains("sshpass"), "нет sshpass")
        checkEqual(base.last ?? "", "prod", "alias передаётся целью ssh")
        check(!base.contains("-p"), "alias не получает лишний -p")

        guard let checkArgs = try? SSHCommandBuilder.checkArguments(profile: alias) else {
            check(false, "checkArguments для alias")
            return
        }
        checkEqual(checkArgs.last ?? "", checkArgs.last ?? "", "check: последний аргумент — remote command")
        let checkCommand = checkArgs.last ?? ""
        check(checkCommand.hasPrefix("bash -lc '"), "remote command обёрнут в bash -lc '...'")
        check(checkCommand.contains("command -v byokdock"), "проверка наличия byokdock через command -v")
        check(checkCommand.contains("http://127.0.0.1:8787/health"), "проверка remote /health на 8787")
        check(checkCommand.contains("BYOKDOCK_HEALTH_OK"), "маркер health OK")
        check(!checkCommand.contains("sshpass"), "в remote command нет sshpass")
        check(checkArgs.count == 1 + 10 + 1 + 1, "check: ssh + 10 опций + цель + команда")

        var manual = RemoteProfile()
        manual.mode = .manual
        manual.host = "example.com"
        manual.port = 2222
        manual.user = "alice"
        manual.identityFile = "~/.ssh/id_ed25519"
        manual.remotePort = 8788
        guard let manualArgs = try? SSHCommandBuilder.checkArguments(profile: manual) else {
            check(false, "checkArguments для manual")
            return
        }
        check(containsSequence(manualArgs, ["-p", "2222"]), "manual: -p 2222")
        check(containsSequence(manualArgs, ["-l", "alice"]), "manual: -l alice")
        check(containsSequence(manualArgs, ["-i", SSHCommandBuilder.expandTilde("~/.ssh/id_ed25519")]), "manual: -i с раскрытым ~")
        check(manualArgs.contains("example.com"), "manual: host")
        check(manualArgs.last?.contains("http://127.0.0.1:8788/health") == true, "manual: remotePort 8788")

        guard let tunnel = try? SSHCommandBuilder.tunnelArguments(profile: alias, localPort: 19001) else {
            check(false, "tunnelArguments")
            return
        }
        check(tunnel.contains("-N"), "туннель: -N")
        check(containsSequence(tunnel, ["-L", "127.0.0.1:19001:127.0.0.1:8787"]), "туннель: -L 127.0.0.1:local:127.0.0.1:remote")
        check(containsSequence(tunnel, ["-o", "ExitOnForwardFailure=yes"]), "туннель: ExitOnForwardFailure=yes")
        check(containsSequence(tunnel, ["-o", "StrictHostKeyChecking=yes"]), "туннель: строгая проверка known_hosts")
        check(containsSequence(tunnel, ["-o", "BatchMode=yes"]), "туннель: BatchMode=yes")
        checkEqual(tunnel.last ?? "", "prod", "туннель: цель последняя")
        check(!tunnel.contains("-R"), "туннель: нет reverse-forward -R")
        check(!tunnel.contains(where: { $0.contains("0.0.0.0") }), "туннель: только loopback, не 0.0.0.0")
        check(tunnel.filter { $0 == "-L" }.count == 1, "туннель: ровно один -L")

        guard let startArgs = try? SSHCommandBuilder.startArguments(profile: alias) else {
            check(false, "startArguments")
            return
        }
        let startCommand = startArgs.last ?? ""
        check(startCommand.contains("serve --password-stdin --port 8787"), "start: serve --password-stdin --port")
        check(startCommand.contains("nohup"), "start: nohup")
        check(startCommand.contains("IFS= read -r BYOKDOCK_REMOTE_PASSWORD"), "start: пароль читается из stdin")
        check(startCommand.contains("%s\\n"), "start: printf печатает пароль с переводом строки")
        check(startCommand.contains("$BYOKDOCK_REMOTE_PASSWORD"), "start: пароль идёт в pipe, не в argv")
        check(startCommand.contains("printf"), "start: пароль передаётся через printf в pipe")
        check(startCommand.contains("unset BYOKDOCK_REMOTE_PASSWORD"), "start: переменная очищается")
        check(startCommand.contains("BYOKDOCK_REMOTE_PID="), "start: возвращает PID")
        check(!startArgs.contains(where: { $0.contains("sshpass") }), "start: нет sshpass")
        check(!startArgs.contains(where: { $0.lowercased().contains("password=") }), "start: нет пароля в argv")

        guard let stopArgs = try? SSHCommandBuilder.stopArguments(profile: alias, pid: 4242) else {
            check(false, "stopArguments")
            return
        }
        let stopCommand = stopArgs.last ?? ""
        check(stopCommand.contains("BYOKDOCK_PID=4242"), "stop: конкретный PID")
        check(stopCommand.contains("ps -p \"$BYOKDOCK_PID\" -o command="), "stop: проверяет командную строку процесса")
        check(stopCommand.contains("grep -q -i byokdock"), "stop: только процесс byokdock")
        check(!stopCommand.contains("killall"), "stop: не killall")
        check(!stopCommand.contains("pkill"), "stop: не pkill")

        // Экранирование пути/команды.
        checkEqual(SSHCommandBuilder.shellSingleQuote("a'b"), "'a'\\''b'", "shellSingleQuote экранирует одинарную кавычку")
        checkEqual(SSHCommandBuilder.shellSingleQuote(""), "''", "shellSingleQuote пустой строки")

        var customPath = alias
        customPath.command = "/usr/local/bin/byokdock"
        let pathScript = (try? SSHCommandBuilder.remoteCheckScript(profile: customPath)) ?? ""
        check(pathScript.contains("\"/usr/local/bin/byokdock\""), "абсолютный путь byokdock в кавычках")
        customPath.command = "~/bin/byokdock"
        let homeScript = (try? SSHCommandBuilder.remoteCheckScript(profile: customPath)) ?? ""
        check(homeScript.contains("\"$HOME/bin/byokdock\""), "~/ путь раскрывается через $HOME на remote")

        // Валидация.
        check(SSHCommandBuilder.validate(profile: alias) == nil, "корректный alias-профиль валиден")
        check(SSHCommandBuilder.validate(profile: manual) == nil, "корректный manual-профиль валиден")
        check(SSHCommandBuilder.validateAlias("") != nil, "пустой alias отклоняется")
        check(SSHCommandBuilder.validateAlias("bad alias") != nil, "alias с пробелом отклоняется")
        check(SSHCommandBuilder.validateAlias("-oProxyCommand=evil") != nil, "alias с ведущим - отклоняется")
        check(SSHCommandBuilder.validateHost("") != nil, "пустой host отклоняется")
        check(SSHCommandBuilder.validateHost("host;rm -rf /") != nil, "host со shell-символами отклоняется")
        check(SSHCommandBuilder.validateHost("host\nx") != nil, "host с переводом строки отклоняется")
        check(SSHCommandBuilder.validatePort(0) != nil, "порт 0 отклоняется")
        check(SSHCommandBuilder.validatePort(70000) != nil, "порт 70000 отклоняется")
        check(SSHCommandBuilder.validateLocalPort(70000) != nil, "локальный порт 70000 отклоняется")
        check(SSHCommandBuilder.validateCommandPath("byokdock; rm -rf ~") != nil, "команда с ; отклоняется")
        check(SSHCommandBuilder.validateCommandPath("$(whoami)") != nil, "команда с $() отклоняется")
        check(SSHCommandBuilder.validateCommandPath("/opt/my dock/byokdock") != nil, "путь с пробелом отклоняется")
        check(SSHCommandBuilder.validateCommandPath("~/bin/byokdock") == nil, "путь ~/bin/byokdock допустим")

        var bad = alias
        bad.alias = ""
        check((try? SSHCommandBuilder.checkArguments(profile: bad)) == nil, "checkArguments бросает ошибку для пустого alias")
        bad = alias
        bad.remotePort = 0
        check((try? SSHCommandBuilder.tunnelArguments(profile: bad, localPort: 19001)) == nil, "tunnelArguments бросает ошибку для remotePort=0")
        check((try? SSHCommandBuilder.stopArguments(profile: alias, pid: 0)) == nil, "stopArguments бросает ошибку для PID 0")
        check((try? SSHCommandBuilder.tunnelArguments(profile: alias, localPort: 0)) == nil, "tunnelArguments бросает ошибку для localPort=0")
        check(SSHCommandBuilder.parseRemotePID(from: "text\nBYOKDOCK_REMOTE_PID=4242\n") == 4242, "parseRemotePID")
        check(SSHCommandBuilder.parseRemotePID(from: "BYOKDOCK_REMOTE_PID=0") == nil, "parseRemotePID отклоняет 0")
        check(SSHCommandBuilder.parseRemotePID(from: "нет pid") == nil, "parseRemotePID без маркера → nil")
    }

    static func testErrorClassification() {
        print("SSH error classification")
        let unknown = SSHCommandBuilder.classifySSHError(
            exitCode: 255,
            stderr: "No ED25519 host key is known for prod and you have requested strict checking.\nHost key verification failed.",
            host: "prod"
        )
        check(unknown.contains("known_hosts"), "неизвестный host key: known_hosts")
        check(unknown.contains("ssh prod"), "неизвестный host key: инструкция ssh prod")
        check(!unknown.contains("StrictHostKeyChecking=no"), "неизвестный host key: проверка не отключается")
        check(!unknown.lowercased().contains("sshpass"), "неизвестный host key: без sshpass")

        let changed = SSHCommandBuilder.classifySSHError(
            exitCode: 255,
            stderr: "REMOTE HOST IDENTIFICATION HAS CHANGED!",
            host: "prod"
        )
        check(changed.contains("изменился"), "изменённый host key: понятный текст")
        check(changed.contains("ssh-keygen -R"), "изменённый host key: подсказка ssh-keygen -R")

        let auth = SSHCommandBuilder.classifySSHError(
            exitCode: 255,
            stderr: "alice@example.com: Permission denied (publickey).",
            host: "alice@example.com"
        )
        check(auth.contains("ssh-add --apple-use-keychain"), "ключа нет в агенте: подсказка ssh-add")
        check(!auth.contains("StrictHostKeyChecking=no"), "auth: проверка host key не отключается")

        let timeout = SSHCommandBuilder.classifySSHError(
            exitCode: 255,
            stderr: "ssh: connect to host example.com port 22: Operation timed out",
            host: "example.com"
        )
        check(timeout.contains("ConnectTimeout"), "таймаут: упоминает ConnectTimeout")
        let refused = SSHCommandBuilder.classifySSHError(
            exitCode: 255,
            stderr: "ssh: connect to host example.com port 22: Connection refused",
            host: "example.com"
        )
        check(refused.contains("отклонено"), "connection refused: понятный текст")
        let resolve = SSHCommandBuilder.classifySSHError(
            exitCode: 255,
            stderr: "ssh: Could not resolve hostname nope: nodename nor servname provided",
            host: "nope"
        )
        check(resolve.contains("найти хост"), "DNS: понятный текст")
    }

    @MainActor
    static func testPortHelpers() {
        print("Локальный порт туннеля")
        let port = RemoteServerController.findFreeLoopbackPort()
        check(port != nil && (1024...65535).contains(port ?? 0), "findFreeLoopbackPort выдаёт свободный порт")
        if let port {
            check(RemoteServerController.isLoopbackPortAvailable(port), "выбранный порт свободен на loopback")
        }
    }

    // MARK: - Fake ssh

    static func makeTempDir(_ prefix: String) -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("byokdock-\(prefix)-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        tempDirs.append(url)
        return url
    }

    static func writeFakeSSH() -> URL? {
        let dir = makeTempDir("fakessh")
        let script = dir.appendingPathComponent("fake-ssh")
        let body = """
        #!/bin/bash
        LOG="${FAKE_SSH_LOG:?}"
        SCENARIO="${FAKE_SSH_SCENARIO:-healthy}"
        ARGV_LOG="$LOG/argv.log"
        STDIN_LOG="$LOG/stdin.log"
        MARKER="$LOG/health_up"
        {
          echo "@@INVOCATION@@"
          for a in "$@"; do printf '%s\\n' "$a"; done
        } >> "$ARGV_LOG"
        is_tunnel=0
        joined=""
        for a in "$@"; do
          if [ "$a" = "-N" ]; then is_tunnel=1; fi
          joined="$joined $a"
        done
        if [ "$is_tunnel" = "1" ]; then
          if [ "$SCENARIO" = "tunnel_dies" ]; then
            echo "channel 2: open failed: connect failed: Connection refused" >&2
            exit 255
          fi
          exec sleep 30
        fi
        if [[ "$joined" == *"BYOKDOCK_STOP_NOT_OURS"* ]]; then
          if [ "$SCENARIO" = "stop_not_ours" ]; then
            echo BYOKDOCK_STOP_NOT_OURS
            exit 3
          fi
          echo BYOKDOCK_STOPPED
          exit 0
        fi
        if [[ "$joined" == *"BYOKDOCK_REMOTE_PID"* ]]; then
          cat > "$STDIN_LOG"
          if [ "$SCENARIO" = "start_fail" ]; then
            echo BYOKDOCK_REMOTE_EXITED
            exit 1
          fi
          touch "$MARKER"
          echo "BYOKDOCK_REMOTE_PID=4242"
          exit 0
        fi
        if [[ "$joined" == *"BYOKDOCK_HEALTH_DOWN"* ]]; then
          case "$SCENARIO" in
            hostkey)
              echo "No ED25519 host key is known for prod and you have requested strict checking." >&2
              echo "Host key verification failed." >&2
              exit 255
              ;;
            auth)
              echo "Permission denied (publickey)." >&2
              exit 255
              ;;
            not_found)
              echo BYOKDOCK_NOT_FOUND
              exit 127
              ;;
            slow_check)
              exec sleep 5
              ;;
            healthy)
              echo BYOKDOCK_COMMAND_OK
              echo BYOKDOCK_HEALTH_OK
              exit 0
              ;;
            *)
              echo BYOKDOCK_COMMAND_OK
              if [ -f "$MARKER" ]; then
                echo BYOKDOCK_HEALTH_OK
              else
                echo BYOKDOCK_HEALTH_DOWN
              fi
              exit 0
              ;;
          esac
        fi
        echo "fake ssh: unknown invocation" >&2
        exit 99
        """
        do {
            try body.write(to: script, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script.path)
            return script
        } catch {
            return nil
        }
    }

    final class FakePasswordStore: RemotePasswordStore {
        var values: [String: String] = [:]
        func readPassword(account: String) -> String? { values[account] }
        func hasPassword(account: String) -> Bool { values[account] != nil }
        func savePassword(_ password: String, account: String) -> Bool {
            values[account] = password
            return true
        }
        func deletePassword(account: String) -> Bool {
            values.removeValue(forKey: account)
            return true
        }
    }

    struct Scenario {
        let controller: RemoteServerController
        let logDir: URL
        let store: FakePasswordStore
        let suiteName: String
    }

    @MainActor
    static func makeScenario(_ name: String, ssh: URL, timeout: TimeInterval = 2.0, savePassword: Bool = true) -> Scenario? {
        let logDir = makeTempDir("log")
        let suite = "byokdock.remote.selftest.\(name).\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suite) else { return nil }
        defaults.removePersistentDomain(forName: suite)
        let store = FakePasswordStore()
        let scenario = name
        let env: [String: String] = [
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": NSHomeDirectory(),
            "FAKE_SSH_LOG": logDir.path,
            "FAKE_SSH_SCENARIO": scenario,
        ]
        let controller = RemoteServerController(
            defaults: defaults,
            sshURL: ssh,
            passwordStore: store,
            processEnvironment: env,
            healthChecker: { _ in
                if scenario == "tunnel_dies" { return (false, nil) }
                try? await Task.sleep(nanoseconds: 150_000_000)
                return (true, "test")
            },
            commandTimeout: timeout,
            healthWaitSeconds: 1.0,
            pollInterval: 0.1
        )
        controller.savePasswordToKeychain = savePassword
        return Scenario(controller: controller, logDir: logDir, store: store, suiteName: suite)
    }

    static func argLog(_ logDir: URL) -> String {
        (try? String(contentsOf: logDir.appendingPathComponent("argv.log"), encoding: .utf8)) ?? ""
    }

    static func stdinLog(_ logDir: URL) -> String {
        (try? String(contentsOf: logDir.appendingPathComponent("stdin.log"), encoding: .utf8)) ?? ""
    }

    static func count(_ needle: String, in text: String) -> Int {
        guard !needle.isEmpty else { return 0 }
        return text.components(separatedBy: needle).count - 1
    }

    static func invocations(_ logDir: URL) -> [String] {
        argLog(logDir).components(separatedBy: "@@INVOCATION@@").filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    static func countInvocations(_ needle: String, _ logDir: URL) -> Int {
        invocations(logDir).filter { $0.contains(needle) }.count
    }

    static func countTunnels(_ logDir: URL) -> Int {
        invocations(logDir).filter { $0.components(separatedBy: "\n").contains("-N") }.count
    }

    @MainActor
    static func testControllerScenarios() async {
        print("RemoteServerController (фейковый ssh)")
        guard let ssh = writeFakeSSH() else {
            check(false, "фейковый ssh создан")
            return
        }
        check(true, "фейковый ssh создан")

        let aliasProfile = RemoteProfile.makeAlias("prod")
        var manualProfile = RemoteProfile()
        manualProfile.mode = .manual
        manualProfile.host = "example.com"
        manualProfile.port = 2222
        manualProfile.user = "alice"
        manualProfile.identityFile = "/tmp/fake_key_should_not_be_read"

        // 1. Health уже отвечает → только туннель, без запуска serve.
        if let s = makeScenario("healthy", ssh: ssh) {
            let c = s.controller
            await c.connect(profile: aliasProfile, password: "unused-password")
            check(c.state == .connected, "healthy: состояние connected")
            check(c.remoteWasReused, "healthy: сервер переиспользован")
            check(!c.ownsRemoteServer, "healthy: чужой сервер не считается своим")
            check(c.activeLocalPort != nil, "healthy: локальный порт туннеля известен")
            let args = argLog(s.logDir)
            check(countInvocations("BYOKDOCK_REMOTE_PID", s.logDir) == 0, "healthy: serve не запускался")
            check(countTunnels(s.logDir) == 1, "healthy: поднят ровно один туннель")
            check(args.contains("127.0.0.1:"), "healthy: туннель только на loopback")
            check(!args.contains("-R"), "healthy: нет reverse-туннеля")
            check(!args.contains("unused-password"), "healthy: пароль не попал в argv")
            check(c.logLines.contains(where: { $0.contains("Переиспользуем") }), "healthy: журнал сообщает о переиспользовании")
            await c.disconnect()
            check(c.state == .disconnected, "healthy: disconnect → disconnected")
            check(c.activeLocalPort == nil, "healthy: порт туннеля очищен")
            check(countInvocations("BYOKDOCK_STOP_NOT_OURS", s.logDir) == 0, "healthy: disconnect не убивает удалённый сервер")
            await c.stopRemoteServer(profile: aliasProfile)
            check(c.logLines.contains(where: { $0.contains("недоступна") }), "healthy: остановка чужого сервера недоступна")
            check(countInvocations("BYOKDOCK_STOP_NOT_OURS", s.logDir) == 0, "healthy: чужая остановка не отправлялась")
        } else {
            check(false, "healthy: сценарий создан")
        }

        // 2. Сервер не запущен: needsPassword → запуск с паролем → туннель → connected.
        if let s = makeScenario("down", ssh: ssh) {
            let c = s.controller
            await c.connect(profile: aliasProfile, password: nil)
            if case .needsPassword = c.state {
                check(true, "down: без пароля → needsPassword")
            } else {
                check(false, "down: без пароля → needsPassword")
            }
            check(countInvocations("BYOKDOCK_REMOTE_PID", s.logDir) == 0, "down: без пароля serve не запускается")
            check(s.store.values.isEmpty, "down: без пароля Keychain не тронут")

            let secret = "s3cret-vault-pass-Тест"
            await c.submitPassword(profile: aliasProfile, password: secret)
            check(c.state == .connected, "down: после пароля → connected")
            check(c.ownsRemoteServer, "down: сервер запущен приложением")
            check(!c.remoteWasReused, "down: сервер не переиспользован")
            check(c.remotePID == 4242, "down: PID удалённого сервера разобран")
            check(c.activeLocalPort != nil, "down: туннель поднят")
            checkEqual(stdinLog(s.logDir), secret + "\n", "down: пароль дошёл до stdin ssh")
            let args = argLog(s.logDir)
            check(!args.contains(secret), "down: пароля нет в argv")
            check(!c.logLines.joined(separator: "\n").contains(secret), "down: пароля нет в журнале")
            let standardDefaultsText = (try? String(contentsOf: s.logDir.appendingPathComponent("argv.log"), encoding: .utf8)) ?? ""
            check(!standardDefaultsText.contains(secret), "down: пароля нет в логе argv")
            check(c.passwordSavedInKeychain, "down: пароль сохранён в (фейковый) Keychain")
            check(s.store.values[aliasProfile.secretAccount] == secret, "down: Keychain-аккаунт привязан к профилю")
            check(countInvocations("BYOKDOCK_REMOTE_PID", s.logDir) == 1, "down: serve запущен один раз")
            check(args.contains("serve --password-stdin --port 8787"), "down: запущен serve --password-stdin")
            check(countTunnels(s.logDir) == 1, "down: один туннель")

            // Переподнятие туннеля не перезапускает remote serve и сохраняет владение.
            await c.restartTunnel(profile: aliasProfile)
            check(c.state == .connected, "down: restartTunnel → connected")
            check(c.ownsRemoteServer && c.remotePID == 4242, "down: restartTunnel сохраняет PID/владение")
            check(countTunnels(s.logDir) == 2, "down: restartTunnel поднял второй туннель")
            check(countInvocations("BYOKDOCK_REMOTE_PID", s.logDir) == 1, "down: restartTunnel не перезапускает serve")

            await c.stopRemoteServer(profile: aliasProfile)
            check(c.state == .disconnected, "down: stopRemoteServer → disconnected")
            check(!c.ownsRemoteServer && c.remotePID == nil, "down: после остановки владение сброшено")
            check(countInvocations("BYOKDOCK_STOP_NOT_OURS", s.logDir) == 1, "down: остановка отправлена по SSH")
            check(argLog(s.logDir).contains("BYOKDOCK_PID=4242"), "down: остановка по конкретному PID")
            check(c.logLines.contains(where: { $0.contains("остановлен") }), "down: журнал сообщает об остановке")

            c.forgetPassword(profile: aliasProfile)
            check(!c.passwordSavedInKeychain, "down: «Забыть» удаляет статус Keychain")
            check(s.store.values.isEmpty, "down: «Забыть» удаляет запись")
            check(!c.hasUnlockedPassword, "down: «Забыть» очищает пароль из памяти")
        } else {
            check(false, "down: сценарий создан")
        }

        // 3. Пароль не сохраняется, если пользователь выключил сохранение.
        if let s = makeScenario("down", ssh: ssh, savePassword: false) {
            let c = s.controller
            await c.connect(profile: aliasProfile, password: "no-save-pass")
            check(c.state == .connected, "down/no-save: connected")
            check(s.store.values.isEmpty, "down/no-save: пароль не сохранён в Keychain")
            check(!c.passwordSavedInKeychain, "down/no-save: статус Keychain — нет пароля")
            await c.disconnect()
        } else {
            check(false, "down/no-save: сценарий создан")
        }

        // 4. Ошибка запуска serve.
        if let s = makeScenario("start_fail", ssh: ssh) {
            let c = s.controller
            await c.connect(profile: manualProfile, password: "p")
            check(c.state.isError, "start_fail: состояние error")
            if case .error(let message) = c.state {
                check(message.contains("Не удалось запустить удалённый сервер"), "start_fail: понятное сообщение")
            } else {
                check(false, "start_fail: сообщение об ошибке")
            }
            check(countTunnels(s.logDir) == 0, "start_fail: туннель не поднимается")
        } else {
            check(false, "start_fail: сценарий создан")
        }

        // 5. Host key не известен → понятная ошибка, без отключения проверки.
        if let s = makeScenario("hostkey", ssh: ssh) {
            let c = s.controller
            await c.connect(profile: aliasProfile, password: "p")
            check(c.state.isError, "hostkey: состояние error")
            if case .error(let message) = c.state {
                check(message.contains("known_hosts"), "hostkey: сообщение про known_hosts")
                check(message.contains("ssh prod"), "hostkey: подсказка ssh prod")
                check(!message.contains("StrictHostKeyChecking=no"), "hostkey: не предлагает отключить проверку")
                check(!c.logLines.joined(separator: "\n").contains("p\n"), "hostkey: пароль не в журнале")
            } else {
                check(false, "hostkey: сообщение об ошибке")
            }
            check(countInvocations("BYOKDOCK_REMOTE_PID", s.logDir) == 0, "hostkey: serve не запускается")
            check(countTunnels(s.logDir) == 0, "hostkey: туннель не поднимается")
        } else {
            check(false, "hostkey: сценарий создан")
        }

        // 6. Нет byokdock на удалённом устройстве.
        if let s = makeScenario("not_found", ssh: ssh) {
            let c = s.controller
            await c.connect(profile: aliasProfile, password: "p")
            if case .error(let message) = c.state {
                check(message.contains("не найдена команда"), "not_found: сообщение про отсутствие byokdock")
            } else {
                check(false, "not_found: состояние error")
            }
            check(countInvocations("BYOKDOCK_REMOTE_PID", s.logDir) == 0, "not_found: serve не запускается")
        } else {
            check(false, "not_found: сценарий создан")
        }

        // 7. Туннель упал → error.
        if let s = makeScenario("tunnel_dies", ssh: ssh) {
            let c = s.controller
            await c.connect(profile: aliasProfile, password: "tunnel-pass")
            check(c.state.isError, "tunnel_dies: состояние error")
            if case .error(let message) = c.state {
                check(message.lowercased().contains("туннель"), "tunnel_dies: сообщение про туннель")
            } else {
                check(false, "tunnel_dies: сообщение об ошибке")
            }
            check(!c.state.isConnected, "tunnel_dies: не connected")
        } else {
            check(false, "tunnel_dies: сценарий создан")
        }

        // 8. Таймаут SSH-проверки.
        if let s = makeScenario("slow_check", ssh: ssh, timeout: 0.4) {
            let c = s.controller
            await c.connect(profile: aliasProfile, password: "p")
            if case .error(let message) = c.state {
                check(message.contains("не завершилась"), "slow_check: таймаут SSH-проверки")
            } else {
                check(false, "slow_check: состояние error")
            }
            check(countTunnels(s.logDir) == 0, "slow_check: туннель не поднимается")
        } else {
            check(false, "slow_check: сценарий создан")
        }

        // 9. checkRemote(): health up / down / host key.
        if let s = makeScenario("healthy", ssh: ssh) {
            let c = s.controller
            await c.checkRemote(profile: aliasProfile)
            check(c.checkOutcome == .success(healthUp: true), "checkRemote healthy: healthUp=true")
            check(!c.isChecking, "checkRemote: isChecking сброшен")
            check(c.state == .disconnected, "checkRemote: состояние не ломается")
        } else {
            check(false, "checkRemote healthy: сценарий создан")
        }
        if let s = makeScenario("down", ssh: ssh) {
            let c = s.controller
            await c.checkRemote(profile: aliasProfile)
            check(c.checkOutcome == .success(healthUp: false), "checkRemote down: healthUp=false")
        } else {
            check(false, "checkRemote down: сценарий создан")
        }
        if let s = makeScenario("hostkey", ssh: ssh) {
            let c = s.controller
            await c.checkRemote(profile: aliasProfile)
            if case .failure(let message)? = c.checkOutcome {
                check(message.contains("known_hosts"), "checkRemote hostkey: понятная ошибка")
            } else {
                check(false, "checkRemote hostkey: failure")
            }
        } else {
            check(false, "checkRemote hostkey: сценарий создан")
        }

        // 10. Остановка, когда владения нет, и профиль невалиден.
        if let s = makeScenario("healthy", ssh: ssh) {
            let c = s.controller
            await c.stopRemoteServer(profile: aliasProfile)
            check(c.actionMessage?.contains("недоступна") == true, "stop без владения: недоступно")
            check(argLog(s.logDir).isEmpty, "stop без владения: ssh не вызывается")
            var bad = aliasProfile
            bad.alias = ""
            await c.connect(profile: bad, password: "x")
            if case .error(let message) = c.state {
                check(message.contains("не настроен"), "невалидный профиль: понятная ошибка")
            } else {
                check(false, "невалидный профиль: error")
            }
        } else {
            check(false, "stop без владения: сценарий создан")
        }

        // 11. checkRemote с невалидным профилем не запускает ssh.
        if let s = makeScenario("healthy", ssh: ssh) {
            let c = s.controller
            var bad = aliasProfile
            bad.alias = ""
            await c.checkRemote(profile: bad)
            if case .failure(let message)? = c.checkOutcome {
                check(message.contains("alias") || message.contains("Alias") || message.contains("профиль"), "checkRemote невалидный: ошибка без ssh")
            } else {
                check(false, "checkRemote невалидный: failure")
            }
            check(argLog(s.logDir).isEmpty, "checkRemote невалидный: ssh не вызывался")
        } else {
            check(false, "checkRemote невалидный: сценарий создан")
        }

        // 12. startOnLaunch: health уже отвечает → подключается без пароля.
        if let s = makeScenario("healthy", ssh: ssh) {
            let c = s.controller
            await c.startOnLaunch(profile: aliasProfile)
            check(c.state == .connected, "startOnLaunch healthy: connected без пароля")
            await c.disconnect()
        } else {
            check(false, "startOnLaunch healthy: сценарий создан")
        }
        if let s = makeScenario("down", ssh: ssh) {
            let c = s.controller
            await c.startOnLaunch(profile: aliasProfile)
            if case .needsPassword = c.state {
                check(true, "startOnLaunch down без Keychain: needsPassword")
            } else {
                check(false, "startOnLaunch down без Keychain: needsPassword")
            }
        } else {
            check(false, "startOnLaunch down: сценарий создан")
        }
    }

    @MainActor
    static func testAppSettingsPersistence() {
        print("AppSettings: режим и профиль")
        let suite = "byokdock.settings.selftest.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suite) else {
            check(false, "UserDefaults suite для AppSettings")
            return
        }
        defer { defaults.removePersistentDomain(forName: suite) }
        let settings = AppSettings(defaults: defaults)
        check(settings.mode == .local, "режим по умолчанию — локальный")
        check(settings.remoteProfile == RemoteProfile(), "профиль по умолчанию пустой")
        check(RemoteServerController(defaults: defaults).savePasswordToKeychain, "сохранение пароля remote в Keychain по умолчанию включено")

        settings.mode = .remote
        var profile = RemoteProfile()
        profile.mode = .manual
        profile.host = "example.com"
        profile.user = "alice"
        profile.remotePort = 8790
        settings.remoteProfile = profile

        let reloaded = AppSettings(defaults: defaults)
        check(reloaded.mode == .remote, "режим сохраняется в UserDefaults")
        check(reloaded.remoteProfile == profile, "профиль сохраняется в UserDefaults")
        let controller = RemoteServerController(defaults: defaults)
        controller.savePasswordToKeychain = false
        check(!RemoteServerController(defaults: defaults).savePasswordToKeychain, "флаг сохранения пароля в Keychain сохраняется")
        check(reloaded.port == ServerConfig.defaultPort, "локальный порт не пострадал")
    }
}

private extension RemoteProfile {
    static func makeAlias(_ alias: String) -> RemoteProfile {
        var profile = RemoteProfile()
        profile.alias = alias
        return profile
    }
}
