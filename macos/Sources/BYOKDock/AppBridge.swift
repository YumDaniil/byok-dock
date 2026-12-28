import Foundation
import WebKit
import AppKit

/// Ошибка разбора аргументов моста (понятная строка для веб-UI).
struct BridgeCommandError: Error, Equatable {
    let message: String
    init(_ message: String) { self.message = message }
}

/// Чистые правила безопасности для команд моста и прокси API.
enum BridgePolicy {
    static let maxPathLength = 2048
    static let maxBodyBytes = 2_000_000
    static let maxPasswordLength = 4096
    static let allowedMethods: Set<String> = ["GET", "POST", "DELETE"]
    static let allowedKinds: Set<String> = ["local", "remote"]

    /// Мост-прокси разрешает только `/api/*` и `/health` (без схемы, хоста и `..`).
    static func validateAPIPath(_ raw: String) -> String? {
        guard !raw.isEmpty else { return "Пустой путь API." }
        guard raw.count <= maxPathLength else { return "Слишком длинный путь API." }
        guard raw.hasPrefix("/") else { return "Путь API должен начинаться с /." }
        let lowered = raw.lowercased()
        guard !raw.contains("://"), !raw.contains("\\"), !raw.contains(".."), !raw.contains("\0"),
              !raw.contains("#"),
              !lowered.contains("%2e"), !lowered.contains("%2f"), !lowered.contains("%5c"), !lowered.contains("%00") else {
            return "Недопустимый путь API."
        }
        let scalars = raw.unicodeScalars
        if scalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f || $0.value == 0x20 }) {
            return "Путь API содержит недопустимые символы."
        }
        let pathPart = raw.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? raw
        if pathPart == "/health" { return nil }
        guard pathPart.hasPrefix("/api/") else { return "Мост разрешает только /api/* и /health." }
        if pathPart.contains("//") { return "Недопустимый путь API." }
        return nil
    }

    static func normalizedMethod(_ raw: Any?) throws -> String {
        guard let raw, !(raw is NSNull) else { return "GET" }
        guard let value = raw as? String else {
            throw BridgeCommandError("Метод запроса должен быть строкой.")
        }
        let method = value.uppercased()
        guard allowedMethods.contains(method) else {
            throw BridgeCommandError("Метод не поддерживается мостом.")
        }
        return method
    }

    static func apiURL(port: Int, path: String) -> URL? {
        guard ServerConfig.validate(port: port), validateAPIPath(path) == nil else { return nil }
        return URL(string: "http://\(ServerConfig.loopbackHost):\(port)\(path)")
    }
}

/// Частичное изменение настроек из `settings.set`.
struct BridgeSettingsPatch {
    var port: Int?
    var lan: Bool?
    var remoteProfile: RemoteProfile?
    var remoteSavePassword: Bool?
    var theme: String?
    var accent: String?

    var isEmpty: Bool {
        port == nil && lan == nil && remoteProfile == nil && remoteSavePassword == nil && theme == nil && accent == nil
    }
}

/// Разбор и валидация `settings.set` (никаких строк-команд и путей из JS).
enum BridgeSettingsParser {
    static func parse(_ payload: [String: Any]) throws -> BridgeSettingsPatch {
        var patch = BridgeSettingsPatch()

        if let rawPort = payload["port"], !(rawPort is NSNull) {
            guard let number = rawPort as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
                throw BridgeCommandError("Порт должен быть целым числом от 1 до 65535.")
            }
            let value = number.intValue
            guard number.doubleValue == Double(value), ServerConfig.validate(port: value) else {
                throw BridgeCommandError("Порт должен быть целым числом от 1 до 65535.")
            }
            patch.port = value
        }

        if let rawLan = payload["lan"], !(rawLan is NSNull) {
            guard let value = rawLan as? Bool else {
                throw BridgeCommandError("Параметр lan должен быть true или false.")
            }
            patch.lan = value
        }

        if let rawSave = payload["remoteSavePassword"], !(rawSave is NSNull) {
            guard let value = rawSave as? Bool else {
                throw BridgeCommandError("Параметр remoteSavePassword должен быть true или false.")
            }
            patch.remoteSavePassword = value
        }

        if let rawTheme = payload["theme"], !(rawTheme is NSNull) {
            guard let value = rawTheme as? String, NativeTheme.validThemes.contains(value) else {
                throw BridgeCommandError("Тема должна быть light, dark или system.")
            }
            patch.theme = value
        }

        if let rawAccent = payload["accent"], !(rawAccent is NSNull) {
            guard let value = rawAccent as? String, NativeTheme.validAccents.contains(value) else {
                throw BridgeCommandError("Неизвестный акцент.")
            }
            patch.accent = value
        }

        if let rawProfile = payload["remoteProfile"], !(rawProfile is NSNull) {
            guard let dict = rawProfile as? [String: Any] else {
                throw BridgeCommandError("Профиль SSH должен быть объектом.")
            }
            let profile = try parseProfile(dict)
            if let error = SSHCommandBuilder.validate(profile: profile) {
                throw BridgeCommandError(error)
            }
            patch.remoteProfile = profile
        }

        return patch
    }

    static func parseProfile(_ dict: [String: Any]) throws -> RemoteProfile {
        var profile = RemoteProfile()
        if let rawMode = dict["mode"], !(rawMode is NSNull) {
            guard let value = rawMode as? String,
                  let mode = RemoteProfile.ConnectionMode(rawValue: value) else {
                throw BridgeCommandError("Режим SSH должен быть sshConfigAlias или manual.")
            }
            profile.mode = mode
        }
        profile.alias = try string(dict, "alias", fallback: profile.alias)
        profile.host = try string(dict, "host", fallback: profile.host)
        profile.user = try string(dict, "user", fallback: profile.user)
        profile.identityFile = try string(dict, "identityFile", fallback: profile.identityFile)
        profile.command = try string(dict, "command", fallback: profile.command)
        profile.port = try integer(dict, "port", fallback: profile.port, label: "Порт SSH")
        profile.remotePort = try integer(dict, "remotePort", fallback: profile.remotePort, label: "Порт удалённого BYOK Dock")
        profile.localPort = try integer(dict, "localPort", fallback: profile.localPort, label: "Локальный порт туннеля")
        return profile
    }

    private static func string(_ dict: [String: Any], _ key: String, fallback: String) throws -> String {
        guard let raw = dict[key], !(raw is NSNull) else { return fallback }
        guard let value = raw as? String else {
            throw BridgeCommandError("Поле \(key) должно быть строкой.")
        }
        if value.unicodeScalars.contains(where: { $0.value == 0 }) {
            throw BridgeCommandError("Поле \(key) содержит недопустимые символы.")
        }
        return value
    }

    private static func integer(_ dict: [String: Any], _ key: String, fallback: Int, label: String) throws -> Int {
        guard let raw = dict[key], !(raw is NSNull) else { return fallback }
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
            throw BridgeCommandError("\(label): ожидается целое число.")
        }
        let value = number.intValue
        guard number.doubleValue == Double(value) else {
            throw BridgeCommandError("\(label): ожидается целое число.")
        }
        return value
    }
}

/// Параметры прокси-запроса из веб-UI к локальному серверу.
struct BridgeAPIRequest {
    let path: String
    let method: String
    let body: Data?
    let token: String?
}

/// Разбор команд `integrations.*`: allowlist id, только известные поля, без путей от JS.
enum BridgeIntegrationParser {
    static let allowedIDs = Set(IntegrationWriter.autoIDs)

    static func parseID(_ payload: [String: Any], allowHermes: Bool = true) throws -> String {
        guard let id = payload["id"] as? String, !id.isEmpty else {
            throw BridgeCommandError("Не указана интеграция.")
        }
        guard allowedIDs.contains(id) else {
            throw BridgeCommandError("Неизвестная интеграция.")
        }
        if !allowHermes && id == "hermes" {
            throw BridgeCommandError("Hermes Agent настраивается через синхронизацию Hermes.")
        }
        return id
    }

    static func parseRequest(_ payload: [String: Any]) throws -> IntegrationRequest {
        let id = try parseID(payload, allowHermes: false)
        guard let alias = payload["alias"] as? String else {
            throw BridgeCommandError("Не указан alias провайдера.")
        }
        guard let model = payload["model"] as? String else {
            throw BridgeCommandError("Не указана модель.")
        }
        guard let apiKey = payload["apiKey"] as? String, !apiKey.isEmpty else {
            throw BridgeCommandError("Не указан byok-ключ.")
        }
        var port = ServerConfig.defaultPort
        if let raw = payload["port"], !(raw is NSNull) {
            guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
                throw BridgeCommandError("Порт должен быть целым числом от 1 до 65535.")
            }
            let value = number.intValue
            guard number.doubleValue == Double(value), ServerConfig.validate(port: value) else {
                throw BridgeCommandError("Порт должен быть целым числом от 1 до 65535.")
            }
            port = value
        }
        return IntegrationRequest(id: id, alias: alias, model: model, apiKey: apiKey, port: port)
    }
}

/// Зависимости моста. Для self-тестов подменяются замыканиями без AppState/Keychain.
struct AppBridgeBackend {
    var status: () async -> [String: Any]
    var start: () async -> [String: Any]
    var stop: () async -> [String: Any]
    var restart: () async -> [String: Any]
    var submitPassword: (_ kind: String, _ password: String, _ saveToKeychain: Bool?) async -> [String: Any]
    var forgetPassword: (_ kind: String) async -> [String: Any]
    var settingsGet: () async -> [String: Any]
    var applySettings: (BridgeSettingsPatch) async -> [String: Any]
    var setMode: (_ mode: String) async -> [String: Any]
    var remoteCheck: () async -> [String: Any]
    var remoteConnect: () async -> [String: Any]
    var remoteDisconnect: () async -> [String: Any]
    var remoteStop: () async -> [String: Any]
    var remoteRestartTunnel: () async -> [String: Any]
    var apiRequest: (BridgeAPIRequest) async -> [String: Any]
    var integrationsList: () async throws -> [String: Any]
    var integrationsPreview: (IntegrationRequest) async throws -> [String: Any]
    var integrationsApply: (IntegrationRequest) async throws -> [String: Any]
    var integrationsRestore: (_ id: String) async throws -> [String: Any]
    var integrationsStatus: (_ id: String) async throws -> [String: Any]
    var openBrowser: () async -> [String: Any]
    var logs: (_ kind: String) async -> [String: Any]
    var deviceCommand: (BridgeDeviceRequest) async -> [String: Any]
}

/// JS-мост `byokdock` между локальным веб-UI (`byokdock://app`) и Swift.
/// Пароли и ключи не возвращаются в ответах и не пишутся в журнал.
@MainActor
final class AppBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "byokdock"

    private let backend: AppBridgeBackend

    init(state: AppState) {
        self.backend = AppBridgeBackend.live(state: state)
        super.init()
    }

    init(backend: AppBridgeBackend) {
        self.backend = backend
        super.init()
    }

    nonisolated static func isTrusted(
        originProtocol: String,
        originHost: String,
        fileURL: URL? = nil,
        localUIPublicDirectory: URL? = ServerConfig.localUIPublicDirectory
    ) -> Bool {
        let proto = originProtocol.lowercased()
        if proto == "file" {
            // file-origin разрешён только для index.html локального UI из бандла приложения.
            guard let fileURL, fileURL.isFileURL,
                  let dir = localUIPublicDirectory?.standardizedFileURL else { return false }
            let path = fileURL.standardizedFileURL.path
            let base = dir.path.hasSuffix("/") ? dir.path : dir.path + "/"
            return path == base + "index.html"
        }
        return proto == LocalUIScheme.scheme && originHost.lowercased() == LocalUIScheme.host
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        guard frame.isMainFrame, Self.isTrusted(originProtocol: origin.`protocol`, originHost: origin.host, fileURL: frame.request.url) else {
            replyHandler(["ok": false, "error": "Мост доступен только локальному UI приложения."], nil)
            return
        }
        guard let payload = message.body as? [String: Any] else {
            replyHandler(["ok": false, "error": "Некорректный запрос моста."], nil)
            return
        }
        Task { @MainActor in
            let reply = await self.handle(payload: payload)
            replyHandler(reply, nil)
        }
    }

    /// Диспетчер команд; используется и в self-тестах без WKWebView.
    func handle(payload: [String: Any]) async -> [String: Any] {
        guard let command = payload["command"] as? String, !command.isEmpty else {
            return failure("Не указана команда моста.")
        }
        do {
            switch command {
            case "status":
                return await backend.status()
            case "server.start":
                return await backend.start()
            case "server.stop":
                return await backend.stop()
            case "server.restart":
                return await backend.restart()
            case "settings.get":
                return await backend.settingsGet()
            case "settings.set":
                let patch = try BridgeSettingsParser.parse(payload)
                guard !patch.isEmpty else { return failure("Нет настроек для изменения.") }
                return await backend.applySettings(patch)
            case "mode.set":
                guard let raw = payload["mode"] as? String, let mode = ServerMode(rawValue: raw) else {
                    return failure("Режим должен быть local или remote.")
                }
                return await backend.setMode(mode.rawValue)
            case "password.submit":
                guard let password = payload["password"] as? String, !password.isEmpty else {
                    return failure("Пароль не может быть пустым.")
                }
                guard password.count <= BridgePolicy.maxPasswordLength else {
                    return failure("Слишком длинный пароль.")
                }
                if password.unicodeScalars.contains(where: { $0.value == 0x0A || $0.value == 0x0D || $0.value == 0 }) {
                    return failure("Пароль не может содержать перевод строки.")
                }
                let kind = (payload["kind"] as? String) ?? "local"
                guard BridgePolicy.allowedKinds.contains(kind) else {
                    return failure("Неизвестный тип пароля.")
                }
                var save: Bool?
                if let rawSave = payload["savePassword"], !(rawSave is NSNull) {
                    guard let value = rawSave as? Bool else {
                        return failure("Параметр savePassword должен быть true или false.")
                    }
                    save = value
                }
                return await backend.submitPassword(kind, password, save)
            case "password.forget":
                let kind = (payload["kind"] as? String) ?? "local"
                guard BridgePolicy.allowedKinds.contains(kind) else {
                    return failure("Неизвестный тип пароля.")
                }
                return await backend.forgetPassword(kind)
            case "api.request":
                guard let path = payload["path"] as? String else {
                    return failure("Не указан путь API.")
                }
                if let pathError = BridgePolicy.validateAPIPath(path) {
                    return failure(pathError)
                }
                let method = try BridgePolicy.normalizedMethod(payload["method"])
                var token: String?
                if let rawToken = payload["token"], !(rawToken is NSNull) {
                    guard let value = rawToken as? String else {
                        return failure("Некорректный ключ хаба.")
                    }
                    token = value
                }
                var bodyData: Data?
                if let rawBody = payload["body"], !(rawBody is NSNull) {
                    guard JSONSerialization.isValidJSONObject(rawBody) else {
                        return failure("Тело запроса должно быть JSON-объектом.")
                    }
                    let data = try JSONSerialization.data(withJSONObject: rawBody, options: [])
                    guard data.count <= BridgePolicy.maxBodyBytes else {
                        return failure("Слишком большое тело запроса.")
                    }
                    bodyData = data
                }
                return await backend.apiRequest(BridgeAPIRequest(path: path, method: method, body: bodyData, token: token))
            case "remote.check":
                return await backend.remoteCheck()
            case "remote.connect":
                return await backend.remoteConnect()
            case "remote.disconnect":
                return await backend.remoteDisconnect()
            case "remote.stop":
                return await backend.remoteStop()
            case "remote.restart":
                return await backend.remoteRestartTunnel()
            case "integrations.list":
                return try await backend.integrationsList()
            case "integrations.preview":
                let request = try BridgeIntegrationParser.parseRequest(payload)
                return try await backend.integrationsPreview(request)
            case "integrations.apply":
                let request = try BridgeIntegrationParser.parseRequest(payload)
                return try await backend.integrationsApply(request)
            case "integrations.restore":
                let id = try BridgeIntegrationParser.parseID(payload)
                return try await backend.integrationsRestore(id)
            case "integrations.status":
                let id = try BridgeIntegrationParser.parseID(payload)
                return try await backend.integrationsStatus(id)
            case "open.browser":
                return await backend.openBrowser()
            case "zoom.set":
                let action = (payload["action"] as? String) ?? ""
                return WebZoomController.shared.handle(action)
            case "log.get":
                let kind = (payload["kind"] as? String) ?? "local"
                guard BridgePolicy.allowedKinds.contains(kind) else {
                    return failure("Неизвестный тип журнала.")
                }
                return await backend.logs(kind)
            default:
                if BridgeDeviceParser.allowedCommands.contains(command) {
                    let request = try BridgeDeviceParser.parse(payload)
                    return await backend.deviceCommand(request)
                }
                return failure("Неизвестная команда моста: \(command.prefix(40))")
            }
        } catch let error as BridgeCommandError {
            return failure(error.message)
        } catch {
            return failure("Ошибка моста.")
        }
    }

    private func failure(_ message: String) -> [String: Any] {
        ["ok": false, "error": message]
    }
}

// MARK: - Снимки состояния и живой backend

enum BridgeSnapshots {
    static func appVersion() -> String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.22.0"
    }

    static func appBuild() -> String {
        Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? ""
    }

    static func serverStateName(_ state: ServerController.State) -> String {
        switch state {
        case .stopped: return "stopped"
        case .needsPassword: return "needsPassword"
        case .starting: return "starting"
        case .running: return "running"
        case .stopping: return "stopping"
        case .error: return "error"
        }
    }

    static func serverStateMessage(_ state: ServerController.State) -> String? {
        switch state {
        case .needsPassword(let message): return message
        case .error(let message): return message
        default: return nil
        }
    }

    static func remoteStateName(_ state: RemoteServerController.State) -> String {
        switch state {
        case .disconnected: return "disconnected"
        case .needsPassword: return "needsPassword"
        case .checking: return "checking"
        case .startingRemote: return "startingRemote"
        case .tunneling: return "tunneling"
        case .connected: return "connected"
        case .error: return "error"
        }
    }

    static func remoteStateMessage(_ state: RemoteServerController.State) -> String? {
        switch state {
        case .needsPassword(let message): return message
        case .error(let message): return message
        default: return nil
        }
    }

    static func remoteCheckOutcome(_ outcome: RemoteServerController.CheckOutcome) -> [String: Any] {
        switch outcome {
        case .success(let healthUp):
            return ["ok": true, "healthUp": healthUp]
        case .failure(let message):
            return ["ok": false, "message": message]
        }
    }

    @MainActor
    static func status(state: AppState) -> [String: Any] {
        let server = state.server
        let remote = state.remote
        let settings = state.settings

        var serverDict: [String: Any] = [
            "state": serverStateName(server.state),
            "port": settings.port,
            "lan": settings.lan,
            "activeLan": server.activeLan,
            "keychainSaved": server.passwordSavedInKeychain,
            "hasUnlockedPassword": server.hasUnlockedPassword,
            "restartOnSettingsChange": server.willRestartOnSettingsChange,
        ]
        if let message = serverStateMessage(server.state) {
            serverDict["message"] = message
        }
        if let activePort = server.activePort {
            serverDict["activePort"] = activePort
        }

        var remoteDict: [String: Any] = [
            "state": remoteStateName(remote.state),
            "target": settings.remoteProfile.displayTarget,
            "remotePort": settings.remoteProfile.remotePort,
            "localPort": settings.remoteProfile.localPort,
            "activeLocalPort": remote.activeLocalPort ?? 0,
            "passwordSaved": remote.passwordSavedInKeychain,
            "savePasswordToKeychain": remote.savePasswordToKeychain,
            "hasUnlockedPassword": remote.hasUnlockedPassword,
            "ownsRemoteServer": remote.ownsRemoteServer,
            "canStopRemoteServer": remote.canStopRemoteServer,
            "remoteWasReused": remote.remoteWasReused,
        ]
        if let message = remoteStateMessage(remote.state) {
            remoteDict["message"] = message
        }
        if let outcome = remote.checkOutcome {
            remoteDict["checkOutcome"] = remoteCheckOutcome(outcome)
        }
        if let action = remote.actionMessage {
            remoteDict["actionMessage"] = action
        }

        return [
            "ok": true,
            "isApp": true,
            "mode": settings.mode.rawValue,
            "app": [
                "name": ServerConfig.appName,
                "version": appVersion(),
                "build": appBuild(),
            ],
            "server": serverDict,
            "remote": remoteDict,
        ]
    }

    static func profileDictionary(_ profile: RemoteProfile) -> [String: Any] {
        [
            "mode": profile.mode.rawValue,
            "alias": profile.alias,
            "host": profile.host,
            "port": profile.port,
            "user": profile.user,
            "identityFile": profile.identityFile,
            "remotePort": profile.remotePort,
            "command": profile.command,
            "localPort": profile.localPort,
        ]
    }

    @MainActor
    static func settings(state: AppState) -> [String: Any] {
        let profile = state.settings.remoteProfile
        let themeSync = ThemeSync.shared
        return [
            "port": state.settings.port,
            "lan": state.settings.lan,
            "mode": state.settings.mode.rawValue,
            "theme": themeSync.preference ?? "system",
            "accent": themeSync.accentPreference,
            "keychainSaved": state.server.passwordSavedInKeychain,
            "remoteKeychainSaved": state.remote.passwordSavedInKeychain,
            "addresses": ServerConfig.localIPv4Addresses(),
            "dataDir": ServerConfig.dataDirectoryPath,
            "version": appVersion(),
            "bundleVersion": appBuild(),
            "remote": [
                "profile": profileDictionary(profile),
                "target": profile.displayTarget,
                "savePasswordToKeychain": state.remote.savePasswordToKeychain,
            ],
        ]
    }

    static func error(_ message: String) -> [String: Any] {
        ["ok": false, "error": message]
    }
}

extension AppBridgeBackend {
    @MainActor
    static func live(state: AppState) -> AppBridgeBackend {
        let status: () async -> [String: Any] = {
            await MainActor.run { BridgeSnapshots.status(state: state) }
        }
        let apiBasePort: () -> Int? = {
            let settings = state.settings
            if settings.mode == .remote {
                guard state.remote.state.isConnected else { return nil }
                return state.remote.activeLocalPort
            }
            guard state.server.state.isRunning else { return nil }
            return state.server.activePort ?? settings.port
        }
        return AppBridgeBackend(
            status: status,
            start: {
                if state.settings.mode == .remote {
                    await state.remote.connectUsingSavedPassword(profile: state.settings.remoteProfile)
                } else {
                    await state.server.startFromUI()
                }
                return BridgeSnapshots.status(state: state)
            },
            stop: {
                if state.settings.mode == .remote {
                    await state.remote.disconnect()
                } else {
                    await state.server.stop()
                }
                return BridgeSnapshots.status(state: state)
            },
            restart: {
                if state.settings.mode == .remote {
                    await state.remote.restartTunnel(profile: state.settings.remoteProfile)
                } else {
                    await state.server.restart()
                }
                return BridgeSnapshots.status(state: state)
            },
            submitPassword: { kind, password, saveToKeychain in
                if kind == "remote" {
                    if let saveToKeychain {
                        state.remote.savePasswordToKeychain = saveToKeychain
                    }
                    let profile = state.settings.remoteProfile
                    if let error = SSHCommandBuilder.validate(profile: profile) {
                        return BridgeSnapshots.error(error)
                    }
                    await state.remote.submitPassword(profile: profile, password: password)
                } else {
                    if state.settings.mode == .remote {
                        return BridgeSnapshots.error("Локальный сервер неактивен в удалённом режиме.")
                    }
                    await state.server.submitPassword(password)
                }
                return BridgeSnapshots.status(state: state)
            },
            forgetPassword: { kind in
                if kind == "remote" {
                    state.remote.forgetPassword(profile: state.settings.remoteProfile)
                } else {
                    state.server.forgetPassword()
                }
                return BridgeSnapshots.status(state: state)
            },
            settingsGet: {
                [
                    "ok": true,
                    "settings": BridgeSnapshots.settings(state: state),
                    "status": BridgeSnapshots.status(state: state),
                ]
            },
            applySettings: { patch in
                let server = state.server
                let willRestart = server.willRestartOnSettingsChange
                var appliedPortOrLan = false
                if let port = patch.port {
                    state.settings.port = port
                    appliedPortOrLan = true
                }
                if let lan = patch.lan {
                    state.settings.lan = lan
                    appliedPortOrLan = true
                }
                if let profile = patch.remoteProfile {
                    state.settings.remoteProfile = profile
                    state.remote.refreshKeychainStatus(profile: profile)
                }
                if let save = patch.remoteSavePassword {
                    state.remote.savePasswordToKeychain = save
                }
                if patch.theme != nil || patch.accent != nil {
                    ThemeSync.shared.setPreferences(themePreference: patch.theme, accent: patch.accent)
                }
                if appliedPortOrLan {
                    server.applySettingsChange()
                }
                return [
                    "ok": true,
                    "settings": BridgeSnapshots.settings(state: state),
                    "status": BridgeSnapshots.status(state: state),
                    "restarting": willRestart && appliedPortOrLan,
                ]
            },
            setMode: { mode in
                guard let newMode = ServerMode(rawValue: mode) else {
                    return BridgeSnapshots.error("Режим должен быть local или remote.")
                }
                await state.switchModeAsync(newMode)
                return BridgeSnapshots.status(state: state)
            },
            remoteCheck: {
                let profile = state.settings.remoteProfile
                if let error = SSHCommandBuilder.validate(profile: profile) {
                    return BridgeSnapshots.error(error)
                }
                await state.remote.checkRemote(profile: profile)
                return BridgeSnapshots.status(state: state)
            },
            remoteConnect: {
                let profile = state.settings.remoteProfile
                if let error = SSHCommandBuilder.validate(profile: profile) {
                    return BridgeSnapshots.error(error)
                }
                await state.remote.connectUsingSavedPassword(profile: profile)
                return BridgeSnapshots.status(state: state)
            },
            remoteDisconnect: {
                await state.remote.disconnect()
                return BridgeSnapshots.status(state: state)
            },
            remoteStop: {
                await state.remote.stopRemoteServer(profile: state.settings.remoteProfile)
                return BridgeSnapshots.status(state: state)
            },
            remoteRestartTunnel: {
                let profile = state.settings.remoteProfile
                if let error = SSHCommandBuilder.validate(profile: profile) {
                    return BridgeSnapshots.error(error)
                }
                await state.remote.restartTunnel(profile: profile)
                return BridgeSnapshots.status(state: state)
            },
            apiRequest: { request in
                guard let port = apiBasePort() else {
                    return [
                        "ok": true,
                        "status": 0,
                        "offline": true,
                        "error": "Сервер остановлен. Запустите сервер, чтобы загрузить данные.",
                    ]
                }
                return await AppBridgeBackend.performAPIRequest(request, port: port)
            },
            integrationsList: {
                IntegrationWriter().list()
            },
            integrationsPreview: { request in
                try IntegrationWriter().preview(request)
            },
            integrationsApply: { request in
                try IntegrationWriter().apply(request)
            },
            integrationsRestore: { id in
                try IntegrationWriter().restore(id: id)
            },
            integrationsStatus: { id in
                try IntegrationWriter().status(id: id)
            },
            openBrowser: {
                let url: URL?
                if state.settings.mode == .remote {
                    if state.remote.state.isConnected, let port = state.remote.activeLocalPort {
                        url = ServerConfig.loopbackBaseURL(port: port)
                    } else {
                        url = nil
                    }
                } else if state.server.state.isRunning {
                    url = ServerConfig.loopbackBaseURL(port: state.server.activePort ?? state.settings.port)
                } else {
                    url = nil
                }
                guard let url else {
                    return BridgeSnapshots.error("Сервер не запущен — открывать в браузере нечего.")
                }
                NSWorkspace.shared.open(url)
                return ["ok": true, "url": url.absoluteString]
            },
            logs: { kind in
                let lines = kind == "remote" ? state.remote.logLines : state.server.logLines
                let tail = Array(lines.suffix(200))
                let joined = tail.joined(separator: "\n")
                let bounded = joined.count > 60_000 ? String(joined.suffix(60_000)) : joined
                return ["ok": true, "lines": bounded]
            },
            deviceCommand: { request in
                let reply = await state.deviceAgent.send(
                    request.command,
                    params: request.params,
                    timeout: BridgeDeviceParser.timeout(for: request.command)
                )
                if reply["ok"] as? Bool == false { return reply }
                var out = reply
                if let control = out["control"] as? [String: Any],
                   let pairing = control["pairing"] as? [String: Any],
                   let payload = pairing["qrPayload"] as? String,
                   let qr = BridgeQR.dataURL(for: payload) {
                    var updatedPairing = pairing
                    updatedPairing["qrDataUrl"] = qr
                    var updatedControl = control
                    updatedControl["pairing"] = updatedPairing
                    out["control"] = updatedControl
                }
                if request.command == "remote.open" {
                    guard let urlString = out["url"] as? String,
                          let url = URL(string: urlString),
                          url.scheme == "http",
                          url.host == "127.0.0.1",
                          let port = url.port,
                          ServerConfig.validate(port: port) else {
                        return BridgeSnapshots.error("Прокси удалённого устройства вернул недопустимый адрес.")
                    }
                    NSWorkspace.shared.open(url)
                    out["opened"] = true
                }
                return out
            }
        )
    }

    /// Прокси API к `http://127.0.0.1:<port>`; токен не логируется и не возвращается.
    @MainActor
    static func performAPIRequest(_ request: BridgeAPIRequest, port: Int) async -> [String: Any] {
        guard let url = BridgePolicy.apiURL(port: port, path: request.path) else {
            return BridgeSnapshots.error("Некорректный путь API.")
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 20
        configuration.waitsForConnectivity = false
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }

        var urlRequest = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
        urlRequest.httpMethod = request.method
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token = request.token, !token.isEmpty {
            urlRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body = request.body {
            urlRequest.httpBody = body
            urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        do {
            let (data, response) = try await session.data(for: urlRequest)
            let http = response as? HTTPURLResponse
            let status = http?.statusCode ?? 0
            let body = data.count <= 4_000_000 ? (String(data: data, encoding: .utf8) ?? "") : ""
            var reply: [String: Any] = [
                "ok": true,
                "status": status,
                "body": body,
            ]
            if let contentType = http?.value(forHTTPHeaderField: "Content-Type") {
                reply["contentType"] = contentType
            }
            return reply
        } catch {
            return [
                "ok": true,
                "status": 0,
                "offline": true,
                "error": "Сервер не отвечает: \(error.localizedDescription)",
            ]
        }
    }
}

/// Масштаб локального веб-UI (⌘+ / ⌘− / ⌘0). Хранится в UserDefaults и
/// применяется через WKWebView.pageZoom; доступен только локальному UI.
@MainActor
final class WebZoomController {
    static let shared = WebZoomController()
    static let defaultsKey = "ui.zoom"
    static let minZoom: CGFloat = 0.8
    static let maxZoom: CGFloat = 1.6
    static let step: CGFloat = 0.1

    private weak var webView: WKWebView?
    private(set) var zoom: CGFloat

    private init() {
        let saved = UserDefaults.standard.double(forKey: Self.defaultsKey)
        zoom = Self.clamp(saved > 0 ? CGFloat(saved) : 1)
    }

    static func clamp(_ value: CGFloat) -> CGFloat {
        min(max(value, minZoom), maxZoom)
    }

    func attach(_ webView: WKWebView) {
        self.webView = webView
        apply()
    }

    func apply() {
        webView?.pageZoom = zoom
    }

    func handle(_ action: String) -> [String: Any] {
        var next = zoom
        switch action {
        case "in": next = zoom + Self.step
        case "out": next = zoom - Self.step
        case "reset": next = 1
        default: return ["ok": false, "error": "Неизвестное действие масштаба."]
        }
        next = (Self.clamp(next) * 10).rounded() / 10
        zoom = next
        UserDefaults.standard.set(Double(next), forKey: Self.defaultsKey)
        apply()
        return ["ok": true, "zoom": Double(next), "percent": Int((next * 100).rounded())]
    }
}
