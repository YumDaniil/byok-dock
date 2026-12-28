import Foundation
import Combine

/// Управляет встроенным Node-сервером BYOK Dock: запуск, остановка, перезапуск, статус.
/// Хранилище открывается без пароля: мастер-ключ 32 байта (base64url) лежит в
/// Keychain (`byokdock-vault` / `master-key`), сервер запускается с `--vault-auto`.
/// Старый пароль vault (v1) передаётся только через stdin и только один раз —
/// для миграции v1→v2; аварийный пароль остаётся на случай недоступного Keychain.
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
    /// Мастер-ключ vault (или старый пароль для миграции) сохранён в Keychain.
    /// UI показывает это как «пароль сохранён»; для новых профилей это мастер-ключ.
    @Published private(set) var passwordSavedInKeychain: Bool = false
    @Published private(set) var activePort: Int?
    @Published private(set) var activeLan: Bool = false

    let settings: AppSettings

    private enum PasswordPurpose {
        /// Однократная миграция старого vault v1: пароль идёт в `--vault-auto --password-stdin`.
        case legacyMigration
        /// Keychain недоступен: аварийный старый парольный запуск.
        case emergency
    }

    private enum LaunchMode {
        case vaultAuto(legacyPassword: String?, fromKeychain: Bool)
        case password(String, saveToKeychain: Bool, fromKeychain: Bool)
    }

    private let keychain: VaultKeychainAdapter
    private let vaultKindProvider: () -> VaultFileKind
    private let healthSession: URLSession
    private var process: Process?
    private var stdinPipe: Pipe?
    private var stdoutPipe: Pipe?
    private var stderrPipe: Pipe?
    private var launchID = UUID()
    private var isRestarting = false
    private var unlockedPassword: String?
    private var pendingPurpose: PasswordPurpose?
    private var stdoutBuffer = ""
    private var stderrBuffer = ""
    private var recentStderr = ""
    private let maxLogLines = 400
    private let maxStderrChars = 16_000

    init(
        settings: AppSettings,
        keychain: VaultKeychainAdapter = SystemVaultKeychain(),
        vaultKindProvider: @escaping () -> VaultFileKind = { VaultFileInspector.inspect(fileURL: ServerConfig.vaultFileURL) }
    ) {
        self.settings = settings
        self.keychain = keychain
        self.vaultKindProvider = vaultKindProvider
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 1.0
        configuration.timeoutIntervalForResource = 1.5
        configuration.waitsForConnectivity = false
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        self.healthSession = URLSession(configuration: configuration)
        super.init()
        self.passwordSavedInKeychain = keychain.hasMasterKey() || keychain.hasLegacyPassword()
    }

    /// Есть ли разблокированный пароль в памяти (без раскрытия значения).
    var hasUnlockedPassword: Bool { unlockedPassword != nil }

    /// Старый пароль vault только для локального stdio-runtime устройств (sync):
    /// из памяти или старой записи Keychain. Для новых профилей (vault v2 без
    /// пароля) возвращает nil; в LAN, веб-UI и журналы не передаётся.
    func deviceSyncPassword() -> String? {
        if let unlockedPassword { return unlockedPassword }
        return keychain.readLegacyPassword()
    }

    /// В удалённом режиме локальный сервер не запускается (активен один сервер).
    private var isLocalMode: Bool { settings.mode == .local }

    /// Можно ли перезапустить сервер без нового ввода пароля (в памяти или в Keychain).
    private var canRestartWithoutPrompt: Bool {
        if unlockedPassword != nil { return true }
        if passwordSavedInKeychain { return true }
        return keychain.hasMasterKey() || keychain.hasLegacyPassword()
    }

    /// Перезапустит ли сервер применение настроек порта/LAN.
    var willRestartOnSettingsChange: Bool {
        guard isLocalMode, canRestartWithoutPrompt else { return false }
        switch state {
        case .running, .starting:
            return true
        case .error:
            return true
        default:
            return false
        }
    }

    // MARK: Публичные действия

    /// Автозапуск при открытии приложения: мастер-ключ из Keychain (без пароля),
    /// миграция старого v1 по сохранённому паролю или однократный запрос пароля.
    func startOnLaunch() async {
        guard isLocalMode else { return }
        guard case .stopped = state else { return }
        refreshKeychainStatus()
        await startPrepared()
    }

    /// Ввод пароля пользователем.
    /// Для старого vault v1 — однократная миграция v1→v2 (пароль не сохраняется).
    /// Если Keychain недоступен — аварийный парольный запуск с сохранением пароля.
    func submitPassword(_ password: String) async {
        guard isLocalMode else { return }
        guard !password.isEmpty else { return }
        if state == .running || state == .starting { return }
        let purpose = pendingPurpose ?? (keychain.hasMasterKey() ? .legacyMigration : .emergency)
        pendingPurpose = nil
        switch purpose {
        case .legacyMigration:
            await start(mode: .vaultAuto(legacyPassword: password, fromKeychain: false))
        case .emergency:
            await start(mode: .password(password, saveToKeychain: true, fromKeychain: false))
        }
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

    /// Запуск из веб-UI/моста: план по Keychain/vault, пароль только для миграции.
    func startFromUI() async {
        guard isLocalMode else { return }
        switch state {
        case .stopped, .error:
            refreshKeychainStatus()
            await startPrepared()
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
            Task { await self.restart() }
        default:
            break
        }
    }

    /// «Забыть пароль»: удалить старый пароль v1 из Keychain и памяти приложения.
    /// Мастер-ключ v2 не удаляется — иначе потеряется доступ к хранилищу без пароля.
    func forgetPassword() {
        let legacyDeleted = keychain.deleteLegacyPassword()
        unlockedPassword = nil
        pendingPurpose = nil
        refreshKeychainStatus()
        if keychain.hasMasterKey() {
            appendLog("Старый пароль удалён из памяти и Keychain; мастер-ключ хранилища сохранён — запуск остаётся без пароля.")
        } else if legacyDeleted {
            appendLog("Пароль удалён из Keychain и из памяти приложения.")
        } else {
            appendLog("Не удалось удалить пароль из Keychain; пароль удалён только из памяти приложения.")
        }
    }

    func refreshKeychainStatus() {
        passwordSavedInKeychain = keychain.hasMasterKey() || keychain.hasLegacyPassword()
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

    // MARK: Подготовка запуска

    /// Чистый план + создание мастер-ключа в Keychain для нового профиля/v1.
    private func startPrepared() async {
        guard isLocalMode else { return }
        let prep = VaultLaunchPreparer.prepare(
            vaultKind: vaultKindProvider(),
            keychain: keychain,
            memoryLegacyPassword: unlockedPassword
        )
        if prep.masterKeyGenerated {
            appendLog("Мастер-ключ хранилища создан и сохранён в Keychain (byokdock-vault / master-key).")
        }
        refreshKeychainStatus()
        switch prep.plan {
        case .vaultAuto(let legacyPassword):
            pendingPurpose = nil
            if legacyPassword == nil {
                appendLog("Запуск без пароля: мастер-ключ хранилища в Keychain.")
            } else {
                appendLog("Однократная миграция старого хранилища: пароль передаётся через stdin.")
            }
            await start(mode: .vaultAuto(legacyPassword: legacyPassword, fromKeychain: prep.legacyPasswordFromKeychain))
        case .emergencyPassword(let password):
            if let password, !password.isEmpty {
                pendingPurpose = nil
                await start(mode: .password(password, saveToKeychain: true, fromKeychain: prep.legacyPasswordFromKeychain))
            } else {
                pendingPurpose = .emergency
                appendLog("Keychain недоступен — нужен аварийный пароль хранилища.")
                state = .needsPassword(message: "Keychain macOS недоступен. Введите аварийный пароль хранилища.")
            }
        case .needsPassword(let message):
            pendingPurpose = .legacyMigration
            appendLog("Хранилище в старом формате: нужен однократный ввод пароля для перехода на новый формат.")
            state = .needsPassword(message: message)
        case .error(let message):
            pendingPurpose = nil
            state = .error(message)
        }
    }

    // MARK: Запуск

    private func start(mode: LaunchMode) async {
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
        let vaultAuto: Bool
        var password: String?
        switch mode {
        case .vaultAuto(let legacyPassword, _):
            vaultAuto = true
            password = legacyPassword
        case .password(let submitted, _, _):
            vaultAuto = false
            password = submitted
        }
        let usesPasswordStdin = password.map { !$0.isEmpty } ?? false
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
        proc.arguments = [scriptURL.path] + ServerConfig.serveArguments(
            port: port,
            lan: lan,
            vaultAuto: vaultAuto,
            passwordStdin: usesPasswordStdin
        )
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

        // Пароль (только для миграции/аварийного режима) уходит в stdin;
        // после перевода строки pipe закрывается. Для --vault-auto без пароля
        // stdin сразу закрывается пустым.
        do {
            if let password, !password.isEmpty, let data = (password + "\n").data(using: .utf8) {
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
            switch mode {
            case .vaultAuto(let legacyPassword, _):
                let migrated = legacyPassword != nil
                if migrated {
                    VaultLaunchCompletion.legacyMigrationSucceeded(keychain: keychain)
                    appendLog("Хранилище v1 мигрировано в формат v2 без пароля; резервная копия сохранена в каталоге данных.")
                }
                unlockedPassword = nil
                pendingPurpose = nil
                refreshKeychainStatus()
                state = .running
                appendLog("Сервер готов: http://\(ServerConfig.loopbackHost):\(port)/")
                return
            case .password(let submitted, let saveToKeychain, let fromKeychain):
                unlockedPassword = submitted
                pendingPurpose = nil
                if saveToKeychain {
                    let saved = keychain.saveLegacyPassword(submitted)
                    passwordSavedInKeychain = saved ? true : (keychain.hasMasterKey() || keychain.hasLegacyPassword())
                    if saved {
                        appendLog("Пароль хранилища сохранён в Keychain.")
                    } else {
                        appendLog("Предупреждение: не удалось сохранить пароль в Keychain. Сервер работает; при следующем запуске пароль будет запрошен снова.")
                    }
                } else if fromKeychain {
                    passwordSavedInKeychain = true
                } else {
                    refreshKeychainStatus()
                }
                state = .running
                appendLog("Сервер готов: http://\(ServerConfig.loopbackHost):\(port)/")
                return
            }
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
            state = .error("Хранилище ещё не создано. Один раз выполните в терминале в папке проекта: byokdock init --vault-auto, затем нажмите «Запустить».")
            return
        }
        if Self.looksLikePasswordError(detail) {
            unlockedPassword = nil
            switch mode {
            case .vaultAuto(let legacyPassword, let fromKeychain):
                if legacyPassword != nil {
                    pendingPurpose = .legacyMigration
                    if fromKeychain {
                        keychain.deleteLegacyPassword()
                        refreshKeychainStatus()
                        appendLog("Сохранённый в Keychain пароль не подошёл — запись удалена из Keychain.")
                        state = .needsPassword(message: "Сохранённый пароль не подошёл. Введите пароль хранилища снова.")
                    } else {
                        state = .needsPassword(message: "Неверный пароль хранилища. Попробуйте снова.")
                    }
                } else {
                    pendingPurpose = nil
                    state = .error(Self.summarizeError(detail))
                }
            case .password(_, _, let fromKeychain):
                pendingPurpose = .emergency
                if fromKeychain {
                    keychain.deleteLegacyPassword()
                    refreshKeychainStatus()
                    appendLog("Сохранённый в Keychain пароль не подошёл — запись удалена из Keychain.")
                    state = .needsPassword(message: "Сохранённый пароль не подошёл. Введите пароль хранилища снова.")
                } else {
                    state = .needsPassword(message: "Неверный пароль хранилища. Попробуйте снова.")
                }
            }
            return
        }
        if Self.looksLikePortBusy(detail) {
            // Пароль/ключ был принят (vault открыт), но порт занят.
            switch mode {
            case .vaultAuto(let legacyPassword, _):
                unlockedPassword = nil
                if legacyPassword != nil {
                    VaultLaunchCompletion.legacyMigrationSucceeded(keychain: keychain)
                    refreshKeychainStatus()
                }
            case .password(let submitted, _, _):
                unlockedPassword = submitted
            }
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
        await stop()
        guard isLocalMode else { return }
        await startPrepared()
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
