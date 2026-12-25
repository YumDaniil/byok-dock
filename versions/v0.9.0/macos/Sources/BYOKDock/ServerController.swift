import Foundation
import Combine

/// Управляет встроенным Node-сервером BYOK Dock: запуск, остановка, перезапуск, статус.
/// Пароль хранилища передаётся серверу только через stdin и никогда не пишется в журнал.
@MainActor
final class ServerController: NSObject, ObservableObject {
    enum State: Equatable {
        case stopped
        case needsPassword(message: String?)
        case starting
        case running
        case stopping
        case error(String)

        var isRunning: Bool {
            if case .running = self { return true }
            return false
        }

        var isStarting: Bool {
            if case .starting = self { return true }
            return false
        }

        var isStopping: Bool {
            if case .stopping = self { return true }
            return false
        }

        var isError: Bool {
            if case .error = self { return true }
            return false
        }
    }

    @Published private(set) var state: State = .stopped
    @Published private(set) var logLines: [String] = []
    @Published private(set) var passwordSavedInKeychain: Bool = false
    @Published private(set) var activePort: Int?
    @Published private(set) var activeLan: Bool = false

    let settings: AppSettings

    private let keychain: KeychainStore
    private let healthSession: URLSession
    private var process: Process?
    private var stdinPipe: Pipe?
    private var stdoutPipe: Pipe?
    private var stderrPipe: Pipe?
    private var launchID = UUID()
    private var isRestarting = false
    private var unlockedPassword: String?
    private var stdoutBuffer = ""
    private var stderrBuffer = ""
    private var recentStderr = ""
    private let maxLogLines = 400
    private let maxStderrChars = 16_000

    init(settings: AppSettings, keychain: KeychainStore = KeychainStore()) {
        self.settings = settings
        self.keychain = keychain
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 1.0
        configuration.timeoutIntervalForResource = 1.5
        configuration.waitsForConnectivity = false
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        self.healthSession = URLSession(configuration: configuration)
        super.init()
        self.passwordSavedInKeychain = keychain.hasPassword()
    }

    /// Есть ли разблокированный пароль в памяти (без раскрытия значения).
    var hasUnlockedPassword: Bool { unlockedPassword != nil }

    /// Пароль vault только для локального stdio-runtime устройств (sync):
    /// из памяти или Keychain. В LAN, веб-UI и журналы не передаётся.
    func deviceSyncPassword() -> String? {
        if let unlockedPassword { return unlockedPassword }
        if passwordSavedInKeychain, let saved = keychain.readPassword() { return saved }
        return nil
    }

    /// В удалённом режиме локальный сервер не запускается (активен один сервер).
    private var isLocalMode: Bool { settings.mode == .local }

    /// Можно ли перезапустить сервер без нового ввода пароля (в памяти или в Keychain).
    private var canRestartWithoutPrompt: Bool {
        unlockedPassword != nil || passwordSavedInKeychain
    }

    /// Перезапустит ли сервер применение настроек порта/LAN.
    var willRestartOnSettingsChange: Bool {
        guard isLocalMode, canRestartWithoutPrompt else { return false }
        switch state {
        case .running, .starting:
            return true
        case .error:
            return unlockedPassword != nil
        default:
            return false
        }
    }

    // MARK: Публичные действия

    /// Автозапуск при открытии приложения: пароль из Keychain или запрос пароля.
    func startOnLaunch() async {
        guard isLocalMode else { return }
        guard case .stopped = state else { return }
        refreshKeychainStatus()
        if let saved = keychain.readPassword() {
            appendLog("Пароль хранилища найден в Keychain — авто-разблокировка.")
            await start(password: saved, saveToKeychain: false, fromKeychain: true)
        } else {
            appendLog("Пароль хранилища не сохранён в Keychain — нужен ввод.")
            state = .needsPassword(message: nil)
        }
    }

    /// Ввод пароля пользователем. При успешном запуске пароль сохраняется в Keychain.
    func submitPassword(_ password: String) async {
        guard isLocalMode else { return }
        guard !password.isEmpty else { return }
        if state == .running || state == .starting { return }
        await start(password: password, saveToKeychain: true, fromKeychain: false)
    }

    /// Кнопка «Запустить» в окне/меню.
    func startRequested() {
        guard isLocalMode else { return }
        switch state {
        case .stopped, .error:
            Task { await self.startFromUI() }
        case .needsPassword:
            break
        default:
            break
        }
    }

    /// Запуск из веб-UI/моста: пароль из памяти, затем из Keychain, иначе запрос пароля.
    func startFromUI() async {
        guard isLocalMode else { return }
        switch state {
        case .stopped, .error:
            if let password = unlockedPassword {
                await start(password: password, saveToKeychain: false, fromKeychain: false)
            } else if passwordSavedInKeychain, let saved = keychain.readPassword() {
                await start(password: saved, saveToKeychain: false, fromKeychain: true)
            } else {
                refreshKeychainStatus()
                state = .needsPassword(message: nil)
            }
        default:
            break
        }
    }

    /// Кнопка «Остановить».
    func stopRequested() {
        Task { await self.stop() }
    }

    /// Кнопка «Перезапустить».
    func restartRequested() {
        guard isLocalMode else { return }
        switch state {
        case .starting, .stopping, .needsPassword:
            return
        default:
            Task { await self.restart() }
        }
    }

    /// Применить изменённые порт/LAN: перезапустить сервер, если он работает (или был ошибкой запуска).
    func applySettingsChange() {
        guard isLocalMode else { return }
        guard canRestartWithoutPrompt else { return }
        switch state {
        case .running, .starting:
            Task { await self.restart() }
        case .error:
            if unlockedPassword != nil {
                Task { await self.restart() }
            }
        default:
            break
        }
    }

    /// «Забыть пароль»: удалить запись из Keychain и пароль из памяти приложения.
    /// Уже запущенный сервер продолжает работать; после остановки/перезапуска
    /// (и при следующем запуске приложения) пароль нужно ввести снова.
    func forgetPassword() {
        let ok = keychain.deletePassword()
        unlockedPassword = nil
        refreshKeychainStatus()
        if ok {
            appendLog("Пароль удалён из Keychain и из памяти приложения.")
        } else {
            appendLog("Не удалось удалить пароль из Keychain; пароль удалён только из памяти приложения.")
        }
    }

    func refreshKeychainStatus() {
        passwordSavedInKeychain = keychain.hasPassword()
    }

    /// Запись строки в журнал приложения (используется, в том числе, WKWebView-делегатом).
    func note(_ line: String) {
        appendLog(line)
    }

    /// Синхронная просьба завершить процесс при выходе из приложения.
    func terminateNow() {
        launchID = UUID()
        if let process, process.isRunning {
            process.terminate()
        }
    }

    // MARK: Запуск

    private func start(password: String, saveToKeychain: Bool, fromKeychain: Bool) async {
        guard isLocalMode else { return }
        if case .running = state { return }
        if case .starting = state { return }

        let missing = ServerConfig.missingResources()
        guard missing.isEmpty else {
            state = .error("В бандле не найдены файлы сервера: \(missing.joined(separator: ", ")). Пересоберите приложение.")
            return
        }
        guard let nodeURL = ServerConfig.nodeURL,
              let scriptURL = ServerConfig.serverScriptURL,
              let appDirectory = ServerConfig.appDirectoryURL else {
            state = .error("Не удалось определить путь к ресурсам приложения.")
            return
        }
        let port = settings.port
        guard ServerConfig.validate(port: port) else {
            state = .error("Некорректный порт: \(port). Допустимо от 1 до 65535.")
            return
        }
        let lan = settings.lan
        let myID = UUID()
        launchID = myID
        cleanupProcess()
        state = .starting
        activePort = nil
        activeLan = false
        recentStderr = ""

        appendLog("Запуск сервера: http://\(ServerConfig.loopbackHost):\(port)/\(lan ? " (LAN включён, 0.0.0.0)" : "")")

        let proc = Process()
        proc.executableURL = nodeURL
        proc.arguments = [scriptURL.path] + ServerConfig.serveArguments(port: port, lan: lan)
        proc.currentDirectoryURL = appDirectory
        var environment = ProcessInfo.processInfo.environment
        environment.removeValue(forKey: "NODE_OPTIONS")
        environment.removeValue(forKey: "NODE_PATH")
        proc.environment = environment

        let inputPipe = Pipe()
        let outputPipe = Pipe()
        let errorPipe = Pipe()
        proc.standardInput = inputPipe
        proc.standardOutput = outputPipe
        proc.standardError = errorPipe

        outputPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            guard let text = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor [weak self] in
                self?.ingestStdout(text, runID: myID)
            }
        }
        errorPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            guard let text = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor [weak self] in
                self?.ingestStderr(text, runID: myID)
            }
        }
        proc.terminationHandler = { [weak self] finished in
            let code = finished.terminationStatus
            Task { @MainActor [weak self] in
                self?.processDidExit(code: code, runID: myID)
            }
        }

        self.process = proc
        self.stdinPipe = inputPipe
        self.stdoutPipe = outputPipe
        self.stderrPipe = errorPipe
        stdoutBuffer = ""
        stderrBuffer = ""

        do {
            try proc.run()
        } catch {
            if launchID == myID {
                cleanupProcess()
                state = .error("Не удалось запустить встроенный Node: \(error.localizedDescription)")
            }
            return
        }

        // Пароль уходит только в stdin; после перевода строки pipe закрывается.
        do {
            if let data = (password + "\n").data(using: .utf8) {
                try inputPipe.fileHandleForWriting.write(contentsOf: data)
            }
            try inputPipe.fileHandleForWriting.close()
        } catch {
            if launchID == myID {
                if proc.isRunning { proc.terminate() }
                cleanupProcess()
                state = .error("Не удалось передать пароль серверу через stdin.")
            }
            return
        }

        // Ждём готовности: GET /health до 15 секунд.
        var ready = false
        for _ in 0..<75 {
            if launchID != myID { return }
            if !proc.isRunning { break }
            if await isHealthy(port: port) {
                ready = true
                break
            }
            try? await Task.sleep(nanoseconds: 200_000_000)
        }
        guard launchID == myID else { return }

        if ready && proc.isRunning {
            unlockedPassword = password
            activePort = port
            activeLan = lan
            if saveToKeychain {
                let saved = keychain.savePassword(password)
                passwordSavedInKeychain = saved ? true : keychain.hasPassword()
                if saved {
                    appendLog("Пароль хранилища сохранён в Keychain.")
                } else {
                    appendLog("Предупреждение: не удалось сохранить пароль в Keychain. Сервер работает; при следующем запуске пароль будет запрошен снова.")
                }
            } else if fromKeychain {
                passwordSavedInKeychain = true
            }
            state = .running
            appendLog("Сервер готов: http://\(ServerConfig.loopbackHost):\(port)/")
            return
        }

        // Ошибка запуска: дожидаемся выхода процесса и читаем stderr.
        if proc.isRunning {
            proc.terminate()
            var waited = 0.0
            while proc.isRunning && waited < 2.0 {
                try? await Task.sleep(nanoseconds: 100_000_000)
                waited += 0.1
            }
            if proc.isRunning { kill(proc.processIdentifier, SIGKILL) }
        }
        try? await Task.sleep(nanoseconds: 150_000_000)
        flushPartialBuffers()
        let detail = recentStderr
        cleanupProcess()
        activePort = nil
        activeLan = false
        guard launchID == myID else { return }

        if Self.looksLikeSetupError(detail) {
            state = .error("Хранилище ещё не создано. Один раз выполните в терминале в папке проекта: byokdock init, затем нажмите «Запустить».")
            return
        }
        if Self.looksLikePasswordError(detail) {
            unlockedPassword = nil
            if fromKeychain {
                keychain.deletePassword()
                refreshKeychainStatus()
                appendLog("Сохранённый в Keychain пароль не подошёл — запись удалена из Keychain.")
                state = .needsPassword(message: "Сохранённый пароль не подошёл. Введите пароль хранилища снова.")
            } else {
                state = .needsPassword(message: "Неверный пароль хранилища. Попробуйте снова.")
            }
            return
        }
        if Self.looksLikePortBusy(detail) {
            // Пароль был принят (vault расшифрован), но порт занят.
            unlockedPassword = password
            state = .error("Порт \(port) уже занят. Закройте программу, которая его использует, или измените порт в настройках.")
            return
        }
        state = .error(Self.summarizeError(detail))
    }

    // MARK: Остановка и перезапуск

    func stop() async {
        launchID = UUID()
        if case .stopped = state {
            cleanupProcess()
            return
        }
        if case .needsPassword = state {
            state = .stopped
            return
        }
        guard let proc = process else {
            cleanupProcess()
            activePort = nil
            activeLan = false
            state = .stopped
            return
        }
        state = .stopping
        if proc.isRunning {
            proc.terminate()
        }
        var waited = 0.0
        while proc.isRunning && waited < 5.0 {
            try? await Task.sleep(nanoseconds: 100_000_000)
            waited += 0.1
        }
        if proc.isRunning {
            appendLog("Сервер не завершился за 5 секунд — принудительное завершение.")
            kill(proc.processIdentifier, SIGKILL)
            var hardWait = 0.0
            while proc.isRunning && hardWait < 1.0 {
                try? await Task.sleep(nanoseconds: 50_000_000)
                hardWait += 0.05
            }
        }
        cleanupProcess()
        activePort = nil
        activeLan = false
        state = .stopped
        appendLog("Сервер остановлен.")
    }

    func restart() async {
        guard !isRestarting else { return }
        isRestarting = true
        defer { isRestarting = false }
        let password = unlockedPassword
        await stop()
        if let password {
            await start(password: password, saveToKeychain: false, fromKeychain: false)
            return
        }
        if passwordSavedInKeychain, let saved = keychain.readPassword() {
            await start(password: saved, saveToKeychain: false, fromKeychain: true)
            return
        }
        state = .needsPassword(message: nil)
    }

    // MARK: Готовность и потоки

    private func isHealthy(port: Int) async -> Bool {
        guard let url = ServerConfig.healthURL(port: port) else { return false }
        do {
            let (data, response) = try await healthSession.data(from: url)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { return false }
            if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let ok = json["ok"] as? Bool { return ok }
            }
            return true
        } catch {
            return false
        }
    }

    private func ingestStdout(_ text: String, runID: UUID) {
        guard runID == launchID else { return }
        stdoutBuffer += text
        while let index = stdoutBuffer.firstIndex(of: "\n") {
            let line = String(stdoutBuffer[..<index]).trimmingCharacters(in: .whitespacesAndNewlines)
            stdoutBuffer.removeSubrange(stdoutBuffer.startIndex...index)
            if !line.isEmpty { appendLog("[node] \(line)") }
        }
        if stdoutBuffer.count > 32_000 {
            stdoutBuffer = String(stdoutBuffer.suffix(16_000))
        }
    }

    private func ingestStderr(_ text: String, runID: UUID) {
        guard runID == launchID else { return }
        stderrBuffer += text
        while let index = stderrBuffer.firstIndex(of: "\n") {
            let line = String(stderrBuffer[..<index]).trimmingCharacters(in: .whitespacesAndNewlines)
            stderrBuffer.removeSubrange(stderrBuffer.startIndex...index)
            if !line.isEmpty {
                appendLog("⚠ \(line)")
                recentStderr += line + "\n"
            }
        }
        if recentStderr.count > maxStderrChars {
            recentStderr = String(recentStderr.suffix(maxStderrChars))
        }
        if stderrBuffer.count > 32_000 {
            stderrBuffer = String(stderrBuffer.suffix(16_000))
        }
    }

    private func flushPartialBuffers() {
        let errTail = stderrBuffer.trimmingCharacters(in: .whitespacesAndNewlines)
        if !errTail.isEmpty {
            appendLog("⚠ \(errTail)")
            recentStderr += errTail + "\n"
        }
        let outTail = stdoutBuffer.trimmingCharacters(in: .whitespacesAndNewlines)
        if !outTail.isEmpty {
            appendLog("[node] \(outTail)")
        }
        stderrBuffer = ""
        stdoutBuffer = ""
    }

    private func processDidExit(code: Int32, runID: UUID) {
        guard runID == launchID, process != nil else { return }
        guard state.isRunning else { return }
        flushPartialBuffers()
        let detail = recentStderr
        appendLog("Сервер завершился (код \(code)).")
        cleanupProcess()
        activePort = nil
        activeLan = false
        let tail = Self.lastLine(detail)
        let message = tail.isEmpty
            ? "Сервер неожиданно остановился (код \(code))."
            : "Сервер неожиданно остановился (код \(code)): \(tail)"
        state = .error(message)
    }

    private func cleanupProcess() {
        stdoutPipe?.fileHandleForReading.readabilityHandler = nil
        stderrPipe?.fileHandleForReading.readabilityHandler = nil
        try? stdinPipe?.fileHandleForWriting.close()
        try? stdoutPipe?.fileHandleForReading.close()
        try? stderrPipe?.fileHandleForReading.close()
        process?.terminationHandler = nil
        stdinPipe = nil
        stdoutPipe = nil
        stderrPipe = nil
        process = nil
        stdoutBuffer = ""
        stderrBuffer = ""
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

    // MARK: Классификация ошибок сервера (без вывода секретов)

    private static func looksLikeSetupError(_ text: String) -> Bool {
        text.contains("Хранилище не найдено") || text.contains("Конфигурация не найдена")
    }

    private static func looksLikePasswordError(_ text: String) -> Bool {
        text.contains("Не удалось расшифровать хранилище")
            || text.contains("Парольная фраза не может быть пустой")
            || text.contains("VAULT_DECRYPT_FAILED")
    }

    private static func looksLikePortBusy(_ text: String) -> Bool {
        text.contains("уже занят") || text.contains("EADDRINUSE")
    }

    private static func lastLine(_ text: String) -> String {
        let lines = text
            .split(whereSeparator: { $0 == "\n" || $0 == "\r" })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return lines.last ?? ""
    }

    private static func summarizeError(_ detail: String) -> String {
        var line = lastLine(detail)
        if line.hasPrefix("Ошибка: ") {
            line.removeFirst("Ошибка: ".count)
        }
        guard !line.isEmpty else {
            return "Не удалось запустить сервер. Откройте «Журнал» для подробностей."
        }
        if line.count > 280 {
            line = String(line.prefix(280)) + "…"
        }
        return line
    }
}
