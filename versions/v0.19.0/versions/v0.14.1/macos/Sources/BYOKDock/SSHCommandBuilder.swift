import Foundation

struct SSHCommandError: Error, LocalizedError, Equatable {
    let message: String

    var errorDescription: String? { message }
}

/// Чистые функции сборки аргументов системного OpenSSH и удалённых команд.
/// Приложение не использует sshpass и не отключает проверку known_hosts;
/// пароль удалённого vault передаётся только через stdin, никогда через argv.
enum SSHCommandBuilder {
    static let sshPath = "/usr/bin/ssh"

    /// Обязательные опции безопасности для всех вызовов ssh.
    static let baseOptions: [String] = [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=10",
        "-o", "ServerAliveInterval=30",
        "-o", "ServerAliveCountMax=3",
        "-o", "StrictHostKeyChecking=yes",
    ]

    static let maxFieldLength = 255

    // MARK: - Валидация

    static func validateAlias(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return "Укажите alias из ~/.ssh/config." }
        if value.count > maxFieldLength { return "Alias слишком длинный." }
        if value.hasPrefix("-") { return "Alias не может начинаться с «-»." }
        if !isAllowedHost(value) { return "Alias содержит недопустимые символы (пробелы, кавычки, спецсимволы)." }
        return nil
    }

    static func validateHost(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return "Укажите host удалённого устройства." }
        if value.count > maxFieldLength { return "Host слишком длинный." }
        if value.hasPrefix("-") { return "Host не может начинаться с «-»." }
        if !isAllowedHost(value) { return "Host содержит недопустимые символы." }
        return nil
    }

    static func validateUser(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return nil }
        if value.count > maxFieldLength { return "Имя пользователя слишком длинное." }
        if value.hasPrefix("-") { return "Имя пользователя не может начинаться с «-»." }
        let allowed = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
        if !value.allSatisfy({ $0.isASCII && allowed.contains($0) }) {
            return "Пользователь содержит недопустимые символы."
        }
        return nil
    }

    static func validatePort(_ port: Int, label: String = "Порт SSH") -> String? {
        guard (1...65535).contains(port) else {
            return "\(label) должен быть целым числом от 1 до 65535."
        }
        return nil
    }

    static func validateLocalPort(_ port: Int) -> String? {
        guard port == 0 || (1...65535).contains(port) else {
            return "Локальный порт туннеля: 0 (авто) или от 1 до 65535."
        }
        return nil
    }

    static func validateIdentityFile(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return nil }
        if value.count > 1024 { return "Путь к ключу слишком длинный." }
        if hasControlOrNewline(value) { return "Путь к ключу содержит недопустимые символы." }
        return nil
    }

    static func validateCommandPath(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return "Укажите команду или путь к byokdock (по умолчанию byokdock)." }
        if value.count > maxFieldLength { return "Команда/путь byokdock слишком длинный." }
        if value.hasPrefix("-") { return "Команда не может начинаться с «-»." }
        if value.hasPrefix("~/") {
            let rest = String(value.dropFirst(2))
            if rest.isEmpty || !isAllowedPath(rest) {
                return "Путь к byokdock содержит недопустимые символы (допустим абсолютный путь или ~/… без пробелов и кавычек)."
            }
            return nil
        }
        if value.hasPrefix("/") {
            if !isAllowedPath(value) {
                return "Путь к byokdock содержит недопустимые символы (допустим абсолютный путь без пробелов и кавычек)."
            }
            return nil
        }
        let allowed = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
        if !value.allSatisfy({ $0.isASCII && allowed.contains($0) }) {
            return "Укажите имя команды в PATH (например, byokdock) или абсолютный путь без пробелов и спецсимволов."
        }
        return nil
    }

    /// Первая ошибка профиля или nil, если профиль корректен.
    static func validate(profile: RemoteProfile) -> String? {
        switch profile.mode {
        case .sshConfigAlias:
            if let error = validateAlias(profile.alias) { return error }
        case .manual:
            if let error = validateHost(profile.host) { return error }
            if let error = validatePort(profile.port, label: "Порт SSH") { return error }
            if let error = validateUser(profile.user) { return error }
            if let error = validateIdentityFile(profile.identityFile) { return error }
        }
        if let error = validatePort(profile.remotePort, label: "Порт удалённого BYOK Dock") { return error }
        if let error = validateCommandPath(profile.command) { return error }
        if let error = validateLocalPort(profile.localPort) { return error }
        return nil
    }

    private static func isAllowedHost(_ value: String) -> Bool {
        if hasControlOrNewline(value) { return false }
        if value.contains(" ") || value.contains("\t") { return false }
        let allowed = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-@:[]%")
        return value.allSatisfy { $0.isASCII && allowed.contains($0) }
    }

    private static func isAllowedPath(_ value: String) -> Bool {
        let allowed = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._/~+-")
        return value.allSatisfy { $0.isASCII && allowed.contains($0) }
    }

    private static func hasControlOrNewline(_ value: String) -> Bool {
        value.unicodeScalars.contains { scalar in
            scalar.value < 0x20 || scalar.value == 0x7f
        }
    }

    static func expandTilde(_ path: String) -> String {
        if path == "~" {
            return FileManager.default.homeDirectoryForCurrentUser.path
        }
        if path.hasPrefix("~/") {
            return FileManager.default.homeDirectoryForCurrentUser.path + "/" + String(path.dropFirst(2))
        }
        return path
    }

    // MARK: - Аргументы ssh

    /// Полный argv (первый элемент — путь к ssh), удобно для тестов и Process.
    static func baseArguments(profile: RemoteProfile, sshPath: String = SSHCommandBuilder.sshPath) throws -> [String] {
        let resolved = try resolve(profile)
        return [sshPath] + baseOptions + resolved.options + [resolved.target]
    }

    static func checkArguments(profile: RemoteProfile, sshPath: String = SSHCommandBuilder.sshPath) throws -> [String] {
        let resolved = try resolve(profile)
        let script = try remoteCheckScript(profile: profile)
        return [sshPath] + baseOptions + resolved.options + [resolved.target, wrappedRemoteCommand(script)]
    }

    static func startArguments(profile: RemoteProfile, sshPath: String = SSHCommandBuilder.sshPath) throws -> [String] {
        let resolved = try resolve(profile)
        let script = try remoteStartScript(profile: profile)
        return [sshPath] + baseOptions + resolved.options + [resolved.target, wrappedRemoteCommand(script)]
    }

    static func stopArguments(profile: RemoteProfile, pid: Int, sshPath: String = SSHCommandBuilder.sshPath) throws -> [String] {
        let resolved = try resolve(profile)
        let script = try remoteStopScript(pid: pid)
        return [sshPath] + baseOptions + resolved.options + [resolved.target, wrappedRemoteCommand(script)]
    }

    static func tunnelArguments(profile: RemoteProfile, localPort: Int, sshPath: String = SSHCommandBuilder.sshPath) throws -> [String] {
        guard (1...65535).contains(localPort) else {
            throw SSHCommandError(message: "Локальный порт туннеля должен быть от 1 до 65535.")
        }
        let resolved = try resolve(profile)
        let forward = "127.0.0.1:\(localPort):127.0.0.1:\(resolved.remotePort)"
        return [sshPath] + baseOptions + resolved.options + [
            "-N",
            "-o", "ExitOnForwardFailure=yes",
            "-L", forward,
            resolved.target,
        ]
    }

    private struct Resolved {
        let target: String
        let options: [String]
        let remotePort: Int
        let command: String
    }

    private static func resolve(_ profile: RemoteProfile) throws -> Resolved {
        if let error = validate(profile: profile) {
            throw SSHCommandError(message: error)
        }
        let command = profile.command.trimmingCharacters(in: .whitespacesAndNewlines)
        switch profile.mode {
        case .sshConfigAlias:
            let alias = profile.alias.trimmingCharacters(in: .whitespacesAndNewlines)
            return Resolved(target: alias, options: [], remotePort: profile.remotePort, command: command)
        case .manual:
            let host = profile.host.trimmingCharacters(in: .whitespacesAndNewlines)
            var options: [String] = ["-p", String(profile.port)]
            let user = profile.user.trimmingCharacters(in: .whitespacesAndNewlines)
            if !user.isEmpty {
                options += ["-l", user]
            }
            let identity = profile.identityFile.trimmingCharacters(in: .whitespacesAndNewlines)
            if !identity.isEmpty {
                options += ["-i", expandTilde(identity)]
            }
            return Resolved(target: host, options: options, remotePort: profile.remotePort, command: command)
        }
    }

    // MARK: - Удалённые команды (без shell-инъекций)

    /// Экранирование для POSIX shell: '…' с заменой ' на '\''.
    static func shellSingleQuote(_ value: String) -> String {
        if value.isEmpty { return "''" }
        return "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    /// Команда, которую ssh передаст удалённому shell: `bash -lc '<script>'`.
    static func wrappedRemoteCommand(_ script: String) -> String {
        "bash -lc " + shellSingleQuote(script)
    }

    private static func commandToken(_ command: String) -> String {
        if command.hasPrefix("~/") {
            return "\"$HOME/" + String(command.dropFirst(2)) + "\""
        }
        if command.hasPrefix("/") {
            return "\"" + command + "\""
        }
        return command
    }

    /// Проверка: есть ли byokdock и отвечает ли remote /health (curl на удалённом хосте).
    static func remoteCheckScript(profile: RemoteProfile) throws -> String {
        let resolved = try resolve(profile)
        let token = commandToken(resolved.command)
        return """
        if ! command -v \(token) >/dev/null 2>&1; then
          echo BYOKDOCK_NOT_FOUND
          exit 127
        fi
        echo BYOKDOCK_COMMAND_OK
        if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 3 http://127.0.0.1:\(resolved.remotePort)/health >/dev/null 2>&1; then
          echo BYOKDOCK_HEALTH_OK
        else
          echo BYOKDOCK_HEALTH_DOWN
        fi
        """
    }

    /// Запуск serve в фоне: пароль читается из stdin ssh в переменную shell и
    /// попадает в stdin nohup-процесса через pipe. В argv/файлы/логи не пишется.
    static func remoteStartScript(profile: RemoteProfile) throws -> String {
        let resolved = try resolve(profile)
        let token = commandToken(resolved.command)
        return """
        IFS= read -r BYOKDOCK_REMOTE_PASSWORD
        if [ -z "${BYOKDOCK_REMOTE_PASSWORD:-}" ]; then
          echo BYOKDOCK_NO_PASSWORD
          exit 42
        fi
        printf '%s\\n' "$BYOKDOCK_REMOTE_PASSWORD" | nohup \(token) serve --password-stdin --port \(resolved.remotePort) >/dev/null 2>&1 &
        BYOKDOCK_REMOTE_PID=$!
        unset BYOKDOCK_REMOTE_PASSWORD
        sleep 0.5
        if kill -0 "$BYOKDOCK_REMOTE_PID" 2>/dev/null; then
          echo "BYOKDOCK_REMOTE_PID=$BYOKDOCK_REMOTE_PID"
        else
          echo BYOKDOCK_REMOTE_EXITED
          exit 1
        fi
        """
    }

    /// Остановка только того PID, который запустило приложение, и только если
    /// командная строка процесса всё ещё относится к byokdock.
    static func remoteStopScript(pid: Int) throws -> String {
        guard pid > 1, pid <= 9_999_999 else {
            throw SSHCommandError(message: "Некорректный PID удалённого сервера.")
        }
        return """
        BYOKDOCK_PID=\(pid)
        if ! ps -p "$BYOKDOCK_PID" -o command= 2>/dev/null | grep -q -i byokdock; then
          echo BYOKDOCK_STOP_NOT_OURS
          exit 3
        fi
        kill "$BYOKDOCK_PID" 2>/dev/null || true
        sleep 0.5
        if kill -0 "$BYOKDOCK_PID" 2>/dev/null; then
          kill -9 "$BYOKDOCK_PID" 2>/dev/null || true
          sleep 0.2
        fi
        if kill -0 "$BYOKDOCK_PID" 2>/dev/null; then
          echo BYOKDOCK_STOP_FAILED
          exit 1
        fi
        echo BYOKDOCK_STOPPED
        """
    }

    static func parseRemotePID(from output: String) -> Int? {
        for rawLine in output.split(whereSeparator: { $0 == "\n" || $0 == "\r" }) {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            guard line.hasPrefix("BYOKDOCK_REMOTE_PID=") else { continue }
            let value = String(line.dropFirst("BYOKDOCK_REMOTE_PID=".count))
            guard let pid = Int(value), pid > 1 else { continue }
            return pid
        }
        return nil
    }

    // MARK: - Понятные ошибки SSH (без отключения проверки)

    static func classifySSHError(exitCode: Int32, stderr: String, host: String) -> String {
        let text = stderr.lowercased()
        let tail = lastLine(stderr)

        let changedKey = text.contains("remote host identification has changed")
            || (text.contains("host key for") && (text.contains("has changed") || text.contains("differs")))
        if changedKey {
            return "Host key удалённого устройства изменился и не совпадает с ~/.ssh/known_hosts. Проверка не отключается автоматически. Если это то же устройство — удалите старую запись (ssh-keygen -R \(host)) и один раз подключитесь вручную: ssh \(host)."
        }
        let hostKeyProblem = text.contains("host key verification failed")
            || text.contains("strict checking")
            || text.contains("host key is known")
            || text.contains("no matching host key")
        if hostKeyProblem {
            return "Хост \(host) не прошёл проверку known_hosts. Один раз подключитесь вручную в терминале: ssh \(host) и подтвердите ключ хоста. Автоматически отключать StrictHostKeyChecking запрещено."
        }
        if text.contains("permission denied") || text.contains("publickey")
            || text.contains("too many authentication failures")
            || text.contains("no more authentication methods")
            || text.contains("sign_and_send_pubkey") {
            return "SSH не принял ключ (BatchMode=yes, ввод пароля SSH отключён). Добавьте ключ в ssh-agent: ssh-add --apple-use-keychain ~/.ssh/id_ed25519. Приложение пароль SSH не запрашивает и не хранит."
        }
        if text.contains("could not resolve hostname") || text.contains("name or service not known") {
            return "Не удалось найти хост \(host). Проверьте адрес или alias в ~/.ssh/config."
        }
        if text.contains("connection refused") {
            return "SSH: соединение с \(host) отклонено (sshd не запущен или порт закрыт)."
        }
        if text.contains("timed out") || text.contains("timeout") || text.contains("no route to host")
            || text.contains("network is unreachable") {
            return "SSH не дождался ответа от \(host) (ConnectTimeout=10 с). Проверьте сеть, VPN и файрвол."
        }
        if exitCode == 255 || !tail.isEmpty {
            let detail = tail.isEmpty ? "код \(exitCode)" : "код \(exitCode): \(tail)"
            return "SSH завершился с ошибкой (\(detail))."
        }
        return "SSH завершился с ошибкой (код \(exitCode))."
    }

    static func lastLine(_ text: String) -> String {
        let lines = text
            .split(whereSeparator: { $0 == "\n" || $0 == "\r" })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        var line = lines.last ?? ""
        if line.count > 240 {
            line = String(line.prefix(240)) + "…"
        }
        return line
    }
}
