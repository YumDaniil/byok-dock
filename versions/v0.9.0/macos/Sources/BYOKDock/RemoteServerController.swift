import Foundation
import Combine
import Darwin

/// Хранилище пароля удалённого vault: Keychain по аккаунту профиля.
/// Протокол позволяет подменить хранилище в self-тестах (без реального Keychain).
protocol RemotePasswordStore {
    func readPassword(account: String) -> String?
    func hasPassword(account: String) -> Bool
    @discardableResult func savePassword(_ password: String, account: String) -> Bool
    @discardableResult func deletePassword(account: String) -> Bool
}

struct KeychainRemotePasswordStore: RemotePasswordStore {
    let service: String

    init(service: String = ServerConfig.keychainService) {
        self.service = service
    }

    private func store(_ account: String) -> KeychainStore {
        KeychainStore(service: service, account: account)
    }

    func readPassword(account: String) -> String? { store(account).readPassword() }
    func hasPassword(account: String) -> Bool { store(account).hasPassword() }
    func savePassword(_ password: String, account: String) -> Bool { store(account).savePassword(password) }
    func deletePassword(account: String) -> Bool { store(account).deletePassword() }
}

struct SSHCommandResult: Equatable {
    var exitCode: Int32
    var stdout: String
    var stderr: String
    var timedOut: Bool
    var launchError: String?
}

/// Запуск коротких SSH-команд (проверка/старт/стоп) с таймаутом.
/// Пароль передаётся только в stdin процесса и никуда не логируется.
final class SSHCommandRunner {
    static func run(
        executable: URL,
        arguments: [String],
        stdin: String?,
        timeout: TimeInterval,
        environment: [String: String]?
    ) async -> SSHCommandResult {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let result = runSync(
                    executable: executable,
                    arguments: arguments,
                    stdin: stdin,
                    timeout: timeout,
                    environment: environment
                )
                continuation.resume(returning: result)
            }
        }
    }

    private static func runSync(
        executable: URL,
        arguments: [String],
        stdin: String?,
        timeout: TimeInterval,
        environment: [String: String]?
    ) -> SSHCommandResult {
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments
        var env = environment ?? ProcessInfo.processInfo.environment
        env["SSH_ASKPASS_REQUIRE"] = "never"
        env.removeValue(forKey: "SSH_ASKPASS")
        process.environment = env

        let inputPipe = Pipe()
        let outputPipe = Pipe()
        let errorPipe = Pipe()
        process.standardInput = inputPipe
        process.standardOutput = outputPipe
        process.standardError = errorPipe

        do {
            try process.run()
        } catch {
            try? inputPipe.fileHandleForReading.close()
            return SSHCommandResult(
                exitCode: -1,
                stdout: "",
                stderr: error.localizedDescription,
                timedOut: false,
                launchError: error.localizedDescription
            )
        }

        if let stdin, let data = stdin.data(using: .utf8) {
            try? inputPipe.fileHandleForWriting.write(contentsOf: data)
        }
        try? inputPipe.fileHandleForWriting.close()

        let dataLock = NSLock()
        var outData = Data()
        var errData = Data()
        let group = DispatchGroup()
        group.enter()
        DispatchQueue.global(qos: .utility).async {
            let data = outputPipe.fileHandleForReading.readDataToEndOfFile()
            dataLock.lock()
            outData = data
            dataLock.unlock()
            group.leave()
        }
        group.enter()
        DispatchQueue.global(qos: .utility).async {
            let data = errorPipe.fileHandleForReading.readDataToEndOfFile()
            dataLock.lock()
            errData = data
            dataLock.unlock()
            group.leave()
        }

        let timeoutLock = NSLock()
        var timedOut = false
        let timeoutWork = DispatchWorkItem {
            timeoutLock.lock()
            timedOut = true
            timeoutLock.unlock()
            if process.isRunning {
                process.terminate()
                DispatchQueue.global().asyncAfter(deadline: .now() + 1.0) {
                    if process.isRunning {
                        kill(process.processIdentifier, SIGKILL)
                    }
                }
            }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + max(0.05, timeout), execute: timeoutWork)
        process.waitUntilExit()
        timeoutWork.cancel()
        _ = group.wait(timeout: .now() + 2.0)

        dataLock.lock()
        let stdout = String(data: outData, encoding: .utf8) ?? ""
        let stderr = String(data: errData, encoding: .utf8) ?? ""
        dataLock.unlock()
        timeoutLock.lock()
        let didTimeOut = timedOut
        timeoutLock.unlock()

        return SSHCommandResult(
            exitCode: process.terminationStatus,
            stdout: stdout,
            stderr: stderr,
            timedOut: didTimeOut,
            launchError: nil
        )
    }
}

/// Управляет удалённым сервером BYOK Dock по OpenSSH:
/// проверка доступа, запуск `serve --password-stdin` в фоне, SSH-туннель
/// только на loopback и health-проверка через туннель.
/// Пароли не пишутся в журнал, argv, UserDefaults и на диск.
@MainActor
final class RemoteServerController: NSObject, ObservableObject {
    enum State: Equatable {
        case disconnected
        case needsPassword(message: String?)
        case checking
        case startingRemote
        case tunneling
        case connected
        case error(String)

        var isConnected: Bool {
            if case .connected = self { return true }
            return false
        }

        var isBusy: Bool {
            switch self {
            case .checking, .startingRemote, .tunneling: return true
            default: return false
            }
        }

        var isError: Bool {
            if case .error = self { return true }
            return false
        }
    }

    enum CheckOutcome: Equatable {
        case success(healthUp: Bool)
        case failure(String)
    }

    static let savePasswordKey = "remote.savePassword"

    @Published private(set) var state: State = .disconnected
    @Published private(set) var logLines: [String] = []
    @Published private(set) var passwordSavedInKeychain = false
    @Published private(set) var activeLocalPort: Int?
    @Published private(set) var remoteWasReused = false
    @Published private(set) var ownsRemoteServer = false
    @Published private(set) var remotePID: Int?
    @Published private(set) var isChecking = false
    @Published private(set) var checkOutcome: CheckOutcome?
    @Published private(set) var actionMessage: String?
    @Published var savePasswordToKeychain: Bool {
        didSet { defaults.set(savePasswordToKeychain, forKey: Self.savePasswordKey) }
    }

    private let defaults: UserDefaults
    private let sshURL: URL
    private let passwordStore: RemotePasswordStore
    private let processEnvironment: [String: String]?
    private let healthChecker: (URL) async -> (ok: Bool, version: String?)
    private let commandTimeout: TimeInterval
    private let healthWaitSeconds: TimeInterval
    private let pollInterval: TimeInterval

    private var memoryPassword: String?
    private var tunnelProcess: Process?
    private var tunnelErrPipe: Pipe?
    private var tunnelErrBuffer = ""
    private var tunnelIntentional = false
    private var tunnelRunID = UUID()
    private var operationID = UUID()
    private var activeProfile: RemoteProfile?
    private let maxLogLines = 400

    init(
        defaults: UserDefaults = .standard,
        sshURL: URL = URL(fileURLWithPath: SSHCommandBuilder.sshPath),
        passwordStore: RemotePasswordStore = KeychainRemotePasswordStore(),
        processEnvironment: [String: String]? = nil,
        healthChecker: @escaping (URL) async -> (ok: Bool, version: String?) = RemoteServerController.urlSessionHealthCheck,
        commandTimeout: TimeInterval = 25,
        healthWaitSeconds: TimeInterval = 20,
        pollInterval: TimeInterval = 0.5
    ) {
        self.defaults = defaults
        self.sshURL = sshURL
        self.passwordStore = passwordStore
        self.processEnvironment = processEnvironment
        self.healthChecker = healthChecker
        self.commandTimeout = commandTimeout
        self.healthWaitSeconds = healthWaitSeconds
        self.pollInterval = pollInterval
        self.savePasswordToKeychain = defaults.object(forKey: Self.savePasswordKey) as? Bool ?? true
        super.init()
    }

    // MARK: Публичные свойства

    var hasUnlockedPassword: Bool { memoryPassword != nil }

    /// Можно ли сейчас остановить удалённый сервер, запущенный этим приложением.
    var canStopRemoteServer: Bool {
        ownsRemoteServer && remotePID != nil
    }

    // MARK: Keychain

    func refreshKeychainStatus(profile: RemoteProfile) {
        passwordSavedInKeychain = passwordStore.hasPassword(account: profile.secretAccount)
    }

    /// «Забыть пароль»: удалить запись Keychain текущего профиля и пароль из памяти.
    func forgetPassword(profile: RemoteProfile) {
        let deleted = passwordStore.deletePassword(account: profile.secretAccount)
        memoryPassword = nil
        refreshKeychainStatus(profile: profile)
        if deleted {
            appendLog("Пароль удалённого vault удалён из Keychain и памяти приложения.")
        } else {
            appendLog("Не удалось удалить пароль удалённого vault из Keychain; пароль удалён только из памяти.")
        }
        actionMessage = "Пароль удалённого vault удалён."
    }

    // MARK: Проверка подключения

    func checkRemote(profile: RemoteProfile) async {
        guard !isChecking else { return }
        isChecking = true
        checkOutcome = nil
        actionMessage = nil
        defer { isChecking = false }

        guard let arguments = try? SSHCommandBuilder.checkArguments(profile: profile, sshPath: sshURL.path) else {
            let message = SSHCommandBuilder.validate(profile: profile) ?? "Профиль SSH не настроен."
            checkOutcome = .failure(message)
            return
        }
        let wasDisconnected = state == .disconnected
        if wasDisconnected { state = .checking }
        appendLog("Проверка SSH-подключения: \(profile.displayTarget)…")
        let result = await runCommand(arguments: arguments, stdin: nil, timeout: commandTimeout)
        if wasDisconnected, state == .checking {
            state = .disconnected
        }
        let outcome = evaluateCheck(result: result, profile: profile)
        checkOutcome = outcome
        switch outcome {
        case .success(let healthUp):
            appendLog(healthUp
                ? "Проверка пройдена: byokdock найден, удалённый /health отвечает."
                : "Проверка пройдена: byokdock найден, удалённый сервер сейчас не запущен.")
        case .failure(let message):
            appendLog("Проверка не пройдена: \(message)")
        }
    }

    // MARK: Запуск / подключение

    /// Автозапуск в удалённом режиме: переиспользовать работающий сервер или
    /// запустить с паролем из Keychain; иначе — попросить пароль.
    func startOnLaunch(profile: RemoteProfile) async {
        guard state == .disconnected else { return }
        guard SSHCommandBuilder.validate(profile: profile) == nil else {
            appendLog("Удалённый профиль SSH не настроен — откройте «Настройки → Удалённый сервер».")
            return
        }
        await connectUsingSavedPassword(profile: profile)
    }

    /// Подключение с паролем из Keychain (если он сохранён для профиля).
    /// Если удалённый сервер уже отвечает — пароль не нужен, поднимается только туннель.
    func connectUsingSavedPassword(profile: RemoteProfile) async {
        refreshKeychainStatus(profile: profile)
        let saved = passwordStore.readPassword(account: profile.secretAccount)
        await connect(profile: profile, password: saved)
    }

    /// Полный цикл: проверка SSH → (запуск serve в фоне, если нужно) → туннель → health.
    func connect(profile: RemoteProfile, password: String? = nil, savePassword: Bool? = nil) async {
        if state.isConnected || state.isBusy { return }
        operationID = UUID()
        let myID = operationID
        activeProfile = profile
        actionMessage = nil
        checkOutcome = nil

        if let error = SSHCommandBuilder.validate(profile: profile) {
            fail("Профиль SSH не настроен: \(error)")
            return
        }
        let shouldSavePassword = savePassword ?? savePasswordToKeychain

        // 1. Проверка доступа и remote /health.
        state = .checking
        appendLog("SSH-проверка \(profile.displayTarget)…")
        guard let checkArguments = try? SSHCommandBuilder.checkArguments(profile: profile, sshPath: sshURL.path) else {
            fail("Не удалось собрать команду SSH-проверки.")
            return
        }
        let checkResult = await runCommand(arguments: checkArguments, stdin: nil, timeout: commandTimeout)
        guard myID == operationID else { return }
        switch evaluateCheck(result: checkResult, profile: profile) {
        case .failure(let message):
            fail(message)
            return
        case .success(let healthUp):
            appendLog(healthUp ? "Удалённый сервер уже отвечает на 127.0.0.1:\(profile.remotePort)." : "Удалённый сервер не запущен.")

            var usedPassword: String?
            if healthUp {
                remoteWasReused = true
                if !(ownsRemoteServer && remotePID != nil) {
                    ownsRemoteServer = false
                    remotePID = nil
                }
                appendLog("Переиспользуем работающий удалённый сервер — второй процесс не запускаем.")
            } else {
                guard let password, !password.isEmpty else {
                    state = .needsPassword(message: "Удалённый сервер на \(profile.displayTarget) не отвечает. Введите пароль удалённого vault, чтобы запустить его.")
                    appendLog("Нужен пароль удалённого vault.")
                    return
                }
                state = .startingRemote
                appendLog("Запуск удалённого сервера на \(profile.displayTarget) (порт \(profile.remotePort))…")
                guard let startArguments = try? SSHCommandBuilder.startArguments(profile: profile, sshPath: sshURL.path) else {
                    fail("Не удалось собрать команду запуска удалённого сервера.")
                    return
                }
                // Пароль уходит только в stdin ssh; в argv его нет.
                let startResult = await runCommand(arguments: startArguments, stdin: password + "\n", timeout: commandTimeout)
                guard myID == operationID else { return }
                if startResult.timedOut {
                    fail("SSH-команда запуска удалённого сервера не завершилась за \(Int(commandTimeout)) с.")
                    return
                }
                if let launchError = startResult.launchError {
                    fail("Не удалось запустить системный ssh (\(SSHCommandBuilder.sshPath)): \(launchError)")
                    return
                }
                if startResult.exitCode == 42 || startResult.stdout.contains("BYOKDOCK_NO_PASSWORD") {
                    fail("Пароль удалённого vault не был передан через stdin SSH.")
                    return
                }
                guard let pid = SSHCommandBuilder.parseRemotePID(from: startResult.stdout) else {
                    if startResult.exitCode == 0 {
                        fail("Удалённый сервер не подтвердил запуск (нет PID в ответе). Запустите вручную: \(profile.command) serve --password-stdin --port \(profile.remotePort).")
                    } else {
                        fail("Не удалось запустить удалённый сервер: \(SSHCommandBuilder.classifySSHError(exitCode: startResult.exitCode, stderr: startResult.stderr, host: profile.displayTarget))")
                    }
                    return
                }
                remotePID = pid
                ownsRemoteServer = true
                remoteWasReused = false
                appendLog("Удалённый сервер запущен в фоне (PID \(pid)).")
                let healthy = await waitRemoteHealthy(profile: profile, operationID: myID)
                guard myID == operationID else { return }
                if !healthy {
                    fail("Удалённый сервер не ответил на /health за \(Int(healthWaitSeconds)) с. Проверьте пароль удалённого vault и запустите вручную: \(profile.command) serve --password-stdin --port \(profile.remotePort).")
                    return
                }
                usedPassword = password
            }

            // 2. SSH-туннель только на loopback.
            state = .tunneling
            guard let localPort = allocateLocalPort(preferred: profile.localPort) else {
                let message = profile.localPort == 0
                    ? "Не удалось выбрать свободный локальный порт для SSH-туннеля."
                    : "Локальный порт \(profile.localPort) уже занят. Укажите другой в настройках (или 0 — авто)."
                fail(message)
                return
            }
            guard let tunnelArguments = try? SSHCommandBuilder.tunnelArguments(profile: profile, localPort: localPort, sshPath: sshURL.path) else {
                fail("Не удалось собрать команду SSH-туннеля.")
                return
            }
            guard startTunnel(arguments: tunnelArguments, runID: myID) else {
                fail("Не удалось запустить SSH-туннель: системный ssh недоступен.")
                return
            }
            appendLog("SSH-туннель: 127.0.0.1:\(localPort) → 127.0.0.1:\(profile.remotePort) через \(profile.displayTarget).")
            let tunnelHealthy = await waitTunnelHealthy(port: localPort, operationID: myID)
            guard myID == operationID else { return }
            if !tunnelHealthy {
                stopTunnelProcess()
                if case .error = state { return }
                let detail = lastTunnelError()
                fail(detail.isEmpty
                    ? "SSH-туннель не поднялся за \(Int(healthWaitSeconds)) с."
                    : "SSH-туннель не поднялся: \(detail)")
                return
            }

            state = .connected
            activeLocalPort = localPort
            if let usedPassword {
                memoryPassword = usedPassword
                if shouldSavePassword {
                    let saved = passwordStore.savePassword(usedPassword, account: profile.secretAccount)
                    passwordSavedInKeychain = saved || passwordStore.hasPassword(account: profile.secretAccount)
                    if saved {
                        appendLog("Пароль удалённого vault сохранён в Keychain.")
                    } else {
                        appendLog("Предупреждение: не удалось сохранить пароль удалённого vault в Keychain.")
                    }
                }
            }
            appendLog("Удалённый сервер подключён: http://127.0.0.1:\(localPort)/")
        }
    }

    /// Пароль из экрана блокировки (state == .needsPassword).
    func submitPassword(profile: RemoteProfile, password: String) async {
        guard !password.isEmpty else { return }
        guard case .needsPassword = state else { return }
        await connect(profile: profile, password: password)
    }

    // MARK: Отключение / остановка

    /// Закрыть туннель. Удалённый сервер не останавливается и может работать дальше.
    func disconnect() async {
        operationID = UUID()
        let previous = state
        stopTunnelProcess()
        activeLocalPort = nil
        if case .needsPassword = previous { return }
        state = .disconnected
        if previous == .connected {
            appendLog("SSH-туннель закрыт. Удалённый сервер не останавливался и может продолжать работать.")
        } else if previous.isBusy {
            appendLog("Подключение отменено, SSH-туннель закрыт.")
        }
    }

    /// Остановить только тот удалённый процесс BYOK Dock, который запустило приложение.
    func stopRemoteServer(profile: RemoteProfile) async {
        guard ownsRemoteServer, let pid = remotePID else {
            let message = "Удалённый сервер запущен не этим приложением (или уже переиспользован) — остановка недоступна, чтобы не затронуть чужой процесс."
            actionMessage = message
            appendLog(message)
            return
        }
        guard let arguments = try? SSHCommandBuilder.stopArguments(profile: profile, pid: pid, sshPath: sshURL.path) else {
            actionMessage = "Не удалось собрать безопасную команду остановки."
            appendLog(actionMessage ?? "")
            return
        }
        appendLog("Остановка удалённого сервера (PID \(pid))…")
        let result = await runCommand(arguments: arguments, stdin: nil, timeout: commandTimeout)
        if result.timedOut {
            actionMessage = "SSH-команда остановки удалённого сервера не завершилась вовремя."
            appendLog(actionMessage ?? "")
            return
        }
        if result.exitCode == 0 && result.stdout.contains("BYOKDOCK_STOPPED") {
            appendLog("Удалённый сервер остановлен (PID \(pid)).")
            remotePID = nil
            ownsRemoteServer = false
            memoryPassword = nil
            await disconnect()
            actionMessage = "Удалённый сервер остановлен."
            return
        }
        if result.exitCode == 3 || result.stdout.contains("BYOKDOCK_STOP_NOT_OURS") {
            remotePID = nil
            ownsRemoteServer = false
            actionMessage = "Процесс с PID \(pid) больше не является BYOK Dock — не останавливаем."
            appendLog(actionMessage ?? "")
            return
        }
        actionMessage = "Не удалось остановить удалённый сервер: \(SSHCommandBuilder.classifySSHError(exitCode: result.exitCode, stderr: result.stderr, host: profile.displayTarget))"
        appendLog(actionMessage ?? "")
    }

    /// Переподнять только туннель (удалённый сервер не перезапускается).
    func restartTunnel(profile: RemoteProfile) async {
        guard state == .connected || state.isError else { return }
        let saved = memoryPassword ?? passwordStore.readPassword(account: profile.secretAccount)
        await disconnect()
        await connect(profile: profile, password: saved)
    }

    // MARK: Служебное

    /// Синхронно завершить туннель при выходе из приложения (удалённый сервер остаётся).
    func terminateNow() {
        operationID = UUID()
        tunnelIntentional = true
        guard let process = tunnelProcess, process.isRunning else {
            cleanupTunnel()
            return
        }
        process.terminate()
        var waited = 0.0
        while process.isRunning && waited < 0.4 {
            usleep(50_000)
            waited += 0.05
        }
        if process.isRunning {
            kill(process.processIdentifier, SIGKILL)
        }
        cleanupTunnel()
    }

    func note(_ line: String) {
        appendLog(line)
    }

    // MARK: Внутреннее: проверка

    private func evaluateCheck(result: SSHCommandResult, profile: RemoteProfile) -> CheckOutcome {
        if result.timedOut {
            return .failure("SSH-проверка не завершилась за \(Int(commandTimeout)) с. Проверьте доступность \(profile.displayTarget).")
        }
        if let launchError = result.launchError {
            return .failure("Не удалось запустить системный ssh (\(SSHCommandBuilder.sshPath)): \(launchError)")
        }
        let output = result.stdout
        if result.exitCode == 127 || output.contains("BYOKDOCK_NOT_FOUND") {
            return .failure("На удалённом устройстве не найдена команда «\(profile.command)». Установите BYOK Dock (Node 22+) и убедитесь, что byokdock в PATH, или укажите полный путь в профиле.")
        }
        if result.exitCode == 255 {
            return .failure(SSHCommandBuilder.classifySSHError(exitCode: result.exitCode, stderr: result.stderr, host: profile.displayTarget))
        }
        if result.exitCode != 0 || !output.contains("BYOKDOCK_COMMAND_OK") {
            let classified = SSHCommandBuilder.classifySSHError(exitCode: result.exitCode, stderr: result.stderr, host: profile.displayTarget)
            if !result.stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return .failure(classified)
            }
            return .failure("SSH-проверка завершилась с кодом \(result.exitCode).")
        }
        return .success(healthUp: output.contains("BYOKDOCK_HEALTH_OK"))
    }

    private func waitRemoteHealthy(profile: RemoteProfile, operationID myID: UUID) async -> Bool {
        guard let arguments = try? SSHCommandBuilder.checkArguments(profile: profile, sshPath: sshURL.path) else {
            return false
        }
        let deadline = Date().addingTimeInterval(healthWaitSeconds)
        while Date() < deadline {
            if myID != operationID { return false }
            let result = await runCommand(arguments: arguments, stdin: nil, timeout: min(commandTimeout, 8))
            if myID != operationID { return false }
            if !result.timedOut, result.launchError == nil, result.exitCode == 0,
               result.stdout.contains("BYOKDOCK_HEALTH_OK") {
                return true
            }
            try? await Task.sleep(nanoseconds: UInt64(max(0.05, pollInterval) * 1_000_000_000))
        }
        return false
    }

    // MARK: Внутреннее: туннель

    private func allocateLocalPort(preferred: Int) -> Int? {
        if preferred != 0 {
            guard ServerConfig.validate(port: preferred) else { return nil }
            return Self.isLoopbackPortAvailable(preferred) ? preferred : nil
        }
        return Self.findFreeLoopbackPort()
    }

    static func findFreeLoopbackPort() -> Int? {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = 0
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bindResult = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0 else { return nil }
        return Self.port(of: fd)
    }

    static func isLoopbackPortAvailable(_ port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = in_port_t(UInt16(port).bigEndian)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bindResult = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return bindResult == 0
    }

    private static func port(of fd: Int32) -> Int? {
        var bound = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let result = withUnsafeMutablePointer(to: &bound) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &length)
            }
        }
        guard result == 0 else { return nil }
        let port = Int(UInt16(bigEndian: bound.sin_port))
        return port > 0 ? port : nil
    }

    private func startTunnel(arguments: [String], runID: UUID) -> Bool {
        stopTunnelProcess()
        tunnelIntentional = false
        tunnelErrBuffer = ""
        tunnelRunID = runID

        let process = Process()
        process.executableURL = sshURL
        process.arguments = Array(arguments.dropFirst())
        var env = processEnvironment ?? ProcessInfo.processInfo.environment
        env["SSH_ASKPASS_REQUIRE"] = "never"
        env.removeValue(forKey: "SSH_ASKPASS")
        process.environment = env
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        let errorPipe = Pipe()
        process.standardError = errorPipe

        errorPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            guard let text = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor [weak self] in
                self?.appendTunnelError(text, runID: runID)
            }
        }
        process.terminationHandler = { [weak self] finished in
            let code = finished.terminationStatus
            Task { @MainActor [weak self] in
                self?.tunnelDidExit(code: code, runID: runID)
            }
        }
        do {
            try process.run()
        } catch {
            errorPipe.fileHandleForReading.readabilityHandler = nil
            appendLog("Не удалось запустить ssh для туннеля: \(error.localizedDescription)")
            return false
        }
        tunnelProcess = process
        tunnelErrPipe = errorPipe
        return true
    }

    private func waitTunnelHealthy(port: Int, operationID myID: UUID) async -> Bool {
        guard let url = ServerConfig.healthURL(port: port) else { return false }
        let deadline = Date().addingTimeInterval(healthWaitSeconds)
        while Date() < deadline {
            if myID != operationID { return false }
            if let process = tunnelProcess, !process.isRunning {
                return false
            }
            let health = await healthChecker(url)
            if myID != operationID { return false }
            if health.ok {
                return tunnelProcess?.isRunning == true
            }
            try? await Task.sleep(nanoseconds: UInt64(max(0.05, pollInterval) * 1_000_000_000))
        }
        return false
    }

    private func appendTunnelError(_ text: String, runID: UUID) {
        guard runID == tunnelRunID else { return }
        tunnelErrBuffer += text
        if tunnelErrBuffer.count > 16_000 {
            tunnelErrBuffer = String(tunnelErrBuffer.suffix(8_000))
        }
    }

    private func lastTunnelError() -> String {
        SSHCommandBuilder.lastLine(tunnelErrBuffer)
    }

    private func tunnelDidExit(code: Int32, runID: UUID) {
        guard runID == tunnelRunID, tunnelProcess != nil else { return }
        guard !tunnelIntentional else { return }
        let detail = tunnelErrBuffer
        appendLog("SSH-туннель завершился (код \(code)).")
        cleanupTunnel()
        activeLocalPort = nil
        if state == .connected || state == .tunneling {
            let host = activeProfile?.displayTarget ?? "удалённому хосту"
            let classified = SSHCommandBuilder.classifySSHError(exitCode: code, stderr: detail, host: host)
            fail("SSH-туннель закрыт: \(classified)")
        }
    }

    private func stopTunnelProcess() {
        tunnelIntentional = true
        tunnelRunID = UUID()
        guard let process = tunnelProcess else {
            cleanupTunnel()
            return
        }
        if process.isRunning {
            process.terminate()
        }
        var waited = 0.0
        while process.isRunning && waited < 1.5 {
            usleep(50_000)
            waited += 0.05
        }
        if process.isRunning {
            kill(process.processIdentifier, SIGKILL)
        }
        cleanupTunnel()
        activeLocalPort = nil
    }

    private func cleanupTunnel() {
        tunnelErrPipe?.fileHandleForReading.readabilityHandler = nil
        try? tunnelErrPipe?.fileHandleForReading.close()
        tunnelProcess?.terminationHandler = nil
        tunnelErrPipe = nil
        tunnelProcess = nil
        tunnelErrBuffer = ""
    }

    // MARK: Внутреннее: запуск команд и журнал

    private func runCommand(arguments: [String], stdin: String?, timeout: TimeInterval) async -> SSHCommandResult {
        guard let executable = arguments.first else {
            return SSHCommandResult(exitCode: -1, stdout: "", stderr: "Пустой argv", timedOut: false, launchError: "Пустой argv")
        }
        return await SSHCommandRunner.run(
            executable: URL(fileURLWithPath: executable),
            arguments: Array(arguments.dropFirst()),
            stdin: stdin,
            timeout: timeout,
            environment: processEnvironment
        )
    }

    private func fail(_ message: String) {
        appendLog("Ошибка: \(message)")
        actionMessage = message
        state = .error(message)
    }

    private func appendLog(_ line: String) {
        let formatter = Self.timeFormatter
        let stamp = formatter.string(from: Date())
        logLines.append("[\(stamp)] \(line)")
        if logLines.count > maxLogLines {
            logLines.removeFirst(logLines.count - maxLogLines)
        }
    }

    private static let timeFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "HH:mm:ss"
        return formatter
    }()

    static func urlSessionHealthCheck(_ url: URL) async -> (ok: Bool, version: String?) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 1.0
        configuration.timeoutIntervalForResource = 1.5
        configuration.waitsForConnectivity = false
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        let session = URLSession(configuration: configuration)
        do {
            let (data, response) = try await session.data(from: url)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                return (false, nil)
            }
            var version: String?
            if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let ok = json["ok"] as? Bool, !ok { return (false, nil) }
                version = json["version"] as? String
            }
            return (true, version)
        } catch {
            return (false, nil)
        }
    }
}
