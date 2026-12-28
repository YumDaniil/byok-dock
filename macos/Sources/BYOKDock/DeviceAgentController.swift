import Foundation
import AppKit
import Combine
import CoreImage

/// Запрос к модулю устройств (валидируется в BridgeDeviceParser, уходит
/// локальному Node-runtime по stdin; браузер/LAN к этому каналу доступа не имеют).
struct BridgeDeviceRequest {
    let command: String
    let params: [String: Any]
}

/// Белый список команд v0.8.0 и строгий разбор полей из JS.
/// Аналогично BridgeIntegrationParser: никаких путей/команд shell из JS,
/// только известные поля с проверкой типов, длины и диапазонов.
enum BridgeDeviceParser {
    static let allowedCommands: Set<String> = [
        "device.status",
        "device.name.set",
        "device.control.set",
        "device.control.code",
        "device.discover",
        "device.pair",
        "device.pair.confirm",
        "device.pair.reject",
        "team.create",
        "team.activate",
        "team.rename",
        "team.role.set",
        "team.permission.set",
        "team.owner.transfer",
        "team.group.create",
        "team.group.update",
        "team.group.delete",
        "device.revoke",
        "remote.status",
        "remote.start",
        "remote.stop",
        "remote.restart",
        "remote.open",
        "keys.create",
        "keys.personal.set",
        "keys.personal.revoke",
        "keys.reveal",
        "keys.list",
        "keys.receive",
        "keys.settings.set",
        "keys.outside.create",
        "keys.outside.set",
        "keys.outside.reveal",
        "keys.outside.list",
        "keys.outside.revoke",
        "vote.start",
        "vote.cast",
        "vote.settings.set",
        "sync.now",
        "sync.resolve",
    ]

    static let validRoles: Set<String> = ["main", "remote", "member"]
    static let allRoles: Set<String> = ["owner", "main", "remote", "member"]
    static let validLabels: Set<String> = ["связка", "команда"]
    static let validPermissions: Set<String> = [
        "server.control",
        "team.manage",
        "keys.view",
        "keys.edit",
        "keys.manage",
        "keys.sync",
        "vote.participate",
        "devices.manage",
        "limits.manage",
    ]

    static func timeout(for command: String) -> TimeInterval {
        switch command {
        case "device.pair": return 180
        case "remote.start", "remote.stop", "remote.restart": return 75
        case "sync.now": return 120
        case "keys.receive": return 60
        case "device.discover": return 20
        case "remote.open", "remote.status": return 20
        default: return 25
        }
    }

    static func parse(_ payload: [String: Any]) throws -> BridgeDeviceRequest {
        guard let command = payload["command"] as? String, allowedCommands.contains(command) else {
            throw BridgeCommandError("Неизвестная команда устройств.")
        }
        var params: [String: Any] = [:]

        func string(_ key: String, maxLength: Int = 255, required: Bool = true, allowSpaces: Bool = true) throws -> String? {
            guard let raw = payload[key], !(raw is NSNull) else {
                if required { throw BridgeCommandError("Не указано поле \(key).") }
                return nil
            }
            guard let value = raw as? String else {
                throw BridgeCommandError("Поле \(key) должно быть строкой.")
            }
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed.count <= maxLength else {
                throw BridgeCommandError("Поле \(key) пустое или слишком длинное.")
            }
            if trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) {
                throw BridgeCommandError("Поле \(key) содержит недопустимые символы.")
            }
            if !allowSpaces && trimmed.contains(where: { $0 == " " || $0 == "\t" }) {
                throw BridgeCommandError("Поле \(key) не должно содержать пробелы.")
            }
            return trimmed
        }

        func boolean(_ key: String, required: Bool = true) throws -> Bool? {
            guard let raw = payload[key], !(raw is NSNull) else {
                if required { throw BridgeCommandError("Не указано поле \(key).") }
                return nil
            }
            guard let value = raw as? Bool else {
                throw BridgeCommandError("Поле \(key) должно быть true или false.")
            }
            return value
        }

        func integer(_ key: String, min: Int, max: Int, required: Bool = true) throws -> Int? {
            guard let raw = payload[key], !(raw is NSNull) else {
                if required { throw BridgeCommandError("Не указано поле \(key).") }
                return nil
            }
            guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
                throw BridgeCommandError("Поле \(key) должно быть целым числом.")
            }
            let value = number.intValue
            guard number.doubleValue == Double(value), value >= min, value <= max else {
                throw BridgeCommandError("Поле \(key): число от \(min) до \(max).")
            }
            return value
        }

        func deviceId(_ key: String = "deviceId", required: Bool = true) throws -> String? {
            guard let value = try string(key, maxLength: 64, required: required, allowSpaces: false) else { return nil }
            let pattern = "^dev_[0-9a-f]{16}$"
            guard value.range(of: pattern, options: .regularExpression) != nil else {
                throw BridgeCommandError("Некорректный идентификатор устройства.")
            }
            return value
        }

        func teamId(_ key: String = "teamId", required: Bool = false) throws -> String? {
            guard let value = try string(key, maxLength: 64, required: required, allowSpaces: false) else { return nil }
            guard value.range(of: "^team_[0-9a-f]{8,32}$", options: .regularExpression) != nil else {
                throw BridgeCommandError("Некорректный идентификатор команды.")
            }
            return value
        }

        func role(_ key: String, required: Bool = false) throws -> String? {
            guard let value = try string(key, maxLength: 16, required: required, allowSpaces: false) else { return nil }
            guard validRoles.contains(value) else {
                throw BridgeCommandError("Роль должна быть main, remote или member.")
            }
            return value
        }

        func number(_ key: String, min: Double, max: Double, required: Bool = true) throws -> Double? {
            guard let raw = payload[key], !(raw is NSNull) else {
                if required { throw BridgeCommandError("Не указано поле \(key).") }
                return nil
            }
            guard let value = raw as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else {
                throw BridgeCommandError("Поле \(key) должно быть числом.")
            }
            let valueDouble = value.doubleValue
            guard valueDouble.isFinite, valueDouble >= min, valueDouble <= max else {
                throw BridgeCommandError("Поле \(key): число от \(min) до \(max).")
            }
            return valueDouble
        }

        func byokKeyId(_ key: String, required: Bool = true) throws -> String? {
            guard let value = try string(key, maxLength: 64, required: required, allowSpaces: false) else { return nil }
            guard value.range(of: "^key_[0-9a-f]{8,32}$", options: .regularExpression) != nil else {
                throw BridgeCommandError("Некорректный идентификатор BYOK-ключа.")
            }
            return value
        }

        func groupId(_ key: String = "groupId", required: Bool = true) throws -> String? {
            guard let value = try string(key, maxLength: 64, required: required, allowSpaces: false) else { return nil }
            guard value.range(of: "^(main|members|grp_[0-9a-f]{8,32})$", options: .regularExpression) != nil else {
                throw BridgeCommandError("Некорректный идентификатор группы.")
            }
            return value
        }

        func stringList(_ key: String, maxItems: Int, validate: (String) throws -> Void) throws -> [String]? {
            guard let raw = payload[key], !(raw is NSNull) else { return nil }
            guard let list = raw as? [Any] else {
                throw BridgeCommandError("Поле \(key) должно быть списком.")
            }
            guard list.count <= maxItems else {
                throw BridgeCommandError("Слишком много элементов в поле \(key).")
            }
            var out: [String] = []
            for item in list {
                guard let text = item as? String else {
                    throw BridgeCommandError("Поле \(key) должно содержать строки.")
                }
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                try validate(trimmed)
                if !out.contains(trimmed) { out.append(trimmed) }
            }
            return out
        }

        switch command {
        case "device.status", "device.control.code", "remote.status", "remote.start", "remote.stop", "remote.restart", "remote.open", "keys.receive", "sync.now":
            break
        case "device.name.set":
            params["name"] = try string("name", maxLength: 48)
        case "device.control.set":
            params["enabled"] = try boolean("enabled")
        case "device.discover":
            if let timeout = try integer("timeoutMs", min: 300, max: 10_000, required: false) {
                params["timeoutMs"] = timeout
            }
        case "device.pair":
            params["host"] = try string("host", maxLength: 255, allowSpaces: false)
            params["port"] = try integer("port", min: 1, max: 65_535)
            let code = try string("code", maxLength: 6, allowSpaces: false) ?? ""
            guard code.range(of: "^[0-9]{6}$", options: .regularExpression) != nil else {
                throw BridgeCommandError("Код спаривания должен состоять из 6 цифр.")
            }
            params["code"] = code
            if let value = try role("role") { params["role"] = value }
        case "device.pair.confirm":
            params["requestId"] = try string("requestId", maxLength: 80, allowSpaces: false)
            if let accept = try boolean("accept", required: false) { params["accept"] = accept }
        case "device.pair.reject":
            params["requestId"] = try string("requestId", maxLength: 80, allowSpaces: false)
        case "team.create":
            if let label = try string("label", maxLength: 16, required: false, allowSpaces: false) {
                guard validLabels.contains(label) else { throw BridgeCommandError("Режим команды: «связка» или «команда».") }
                params["label"] = label
            }
            if let name = try string("name", maxLength: 40, required: false) { params["name"] = name }
        case "team.activate":
            params["teamId"] = try teamId("teamId", required: true)
        case "team.rename":
            var changed = false
            if let team = try teamId("teamId", required: false) {
                params["teamId"] = team
            }
            if let label = try string("label", maxLength: 16, required: false, allowSpaces: false) {
                guard validLabels.contains(label) else { throw BridgeCommandError("Режим команды: «связка» или «команда».") }
                params["label"] = label
                changed = true
            }
            if let name = try string("name", maxLength: 40, required: false) {
                params["name"] = name
                changed = true
            }
            guard changed else { throw BridgeCommandError("Не указано, что изменить в команде.") }
        case "team.role.set":
            params["deviceId"] = try deviceId()
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
            let value = try string("role", maxLength: 16, allowSpaces: false) ?? ""
            guard validRoles.contains(value) else {
                throw BridgeCommandError("Роль должна быть main, remote или member.")
            }
            params["role"] = value
        case "team.permission.set":
            params["deviceId"] = try deviceId()
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
            let permission = try string("permission", maxLength: 32, allowSpaces: false) ?? ""
            guard validPermissions.contains(permission) else {
                throw BridgeCommandError("Неизвестное право.")
            }
            params["permission"] = permission
            params["enabled"] = try boolean("enabled")
        case "team.owner.transfer":
            params["deviceId"] = try deviceId()
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
        case "device.revoke":
            params["deviceId"] = try deviceId()
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
        case "keys.create":
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
            let type = try string("type", maxLength: 16, allowSpaces: false) ?? ""
            guard type == "team" || type == "personal" else {
                throw BridgeCommandError("Тип ключа: team или personal.")
            }
            params["type"] = type
            if let label = try string("label", maxLength: 48, required: false) { params["label"] = label }
            if let target = try deviceId("deviceId", required: false) { params["deviceId"] = target }
        case "keys.personal.set":
            let value = try string("value", maxLength: 200, allowSpaces: false) ?? ""
            guard value.range(of: "^byokdock_[A-Za-z0-9_-]{24,128}$", options: .regularExpression) != nil else {
                throw BridgeCommandError("BYOK-ключ должен начинаться с byokdock_ и быть не короче 24 символов.")
            }
            params["value"] = value
            if let label = try string("label", maxLength: 48, required: false) { params["label"] = label }
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
        case "keys.personal.revoke":
            params["keyId"] = try byokKeyId("keyId", required: true)
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
        case "keys.reveal":
            if let keyId = try byokKeyId("keyId", required: false) { params["keyId"] = keyId }
        case "keys.list":
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
        case "keys.settings.set":
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
            var changed = false
            if let required = try boolean("personalRequired", required: false) {
                params["personalRequired"] = required
                changed = true
            }
            if let target = try deviceId("deviceId", required: false) {
                guard let exempt = try boolean("exempt", required: true) else {
                    throw BridgeCommandError("Не указано поле exempt.")
                }
                params["deviceId"] = target
                params["exempt"] = exempt
                changed = true
            }
            guard changed else { throw BridgeCommandError("Не указаны настройки личного ключа.") }
        case "team.group.create":
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
            params["name"] = try string("name", maxLength: 40)
            if let devices = try stringList("devices", maxItems: 500, validate: { value in
                guard value.range(of: "^dev_[0-9a-f]{16}$", options: .regularExpression) != nil else {
                    throw BridgeCommandError("Некорректный идентификатор устройства.")
                }
            }) { params["devices"] = devices }
            if let accounts = try stringList("accounts", maxItems: 200, validate: { value in
                guard value.range(of: "^acc_[0-9a-f]{8,32}$", options: .regularExpression) != nil else {
                    throw BridgeCommandError("Некорректный идентификатор аккаунта.")
                }
            }) { params["accounts"] = accounts }
        case "team.group.update":
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
            params["groupId"] = try groupId("groupId", required: true)
            if let name = try string("name", maxLength: 40, required: false) { params["name"] = name }
            if let devices = try stringList("devices", maxItems: 500, validate: { value in
                guard value.range(of: "^dev_[0-9a-f]{16}$", options: .regularExpression) != nil else {
                    throw BridgeCommandError("Некорректный идентификатор устройства.")
                }
            }) { params["devices"] = devices }
            if let accounts = try stringList("accounts", maxItems: 200, validate: { value in
                guard value.range(of: "^acc_[0-9a-f]{8,32}$", options: .regularExpression) != nil else {
                    throw BridgeCommandError("Некорректный идентификатор аккаунта.")
                }
            }) { params["accounts"] = accounts }
        case "team.group.delete":
            if let team = try teamId("teamId", required: false) { params["teamId"] = team }
            params["groupId"] = try groupId("groupId", required: true)
        case "keys.outside.create":
            if let label = try string("label", maxLength: 48, required: false) { params["label"] = label }
        case "keys.outside.set":
            let value = try string("value", maxLength: 200, allowSpaces: false) ?? ""
            guard value.range(of: "^byokdock_[A-Za-z0-9_-]{24,128}$", options: .regularExpression) != nil else {
                throw BridgeCommandError("BYOK-ключ должен начинаться с byokdock_ и быть не короче 24 символов.")
            }
            params["value"] = value
            if let label = try string("label", maxLength: 48, required: false) { params["label"] = label }
        case "keys.outside.reveal":
            if let keyId = try byokKeyId("keyId", required: false) { params["keyId"] = keyId }
        case "keys.outside.list":
            if let includeRevoked = try boolean("includeRevoked", required: false) {
                params["includeRevoked"] = includeRevoked
            }
        case "keys.outside.revoke":
            params["keyId"] = try byokKeyId("keyId", required: true)
            if let reason = try string("reason", maxLength: 128, required: false) { params["reason"] = reason }
        case "vote.start":
            let keyKind = try string("keyKind", maxLength: 16, allowSpaces: false) ?? ""
            guard keyKind == "provider" || keyKind == "byok" else {
                throw BridgeCommandError("Категория ключа: provider или byok.")
            }
            params["keyKind"] = keyKind
            params["keyId"] = try string("keyId", maxLength: 128, allowSpaces: false)
            if let label = try string("keyLabel", maxLength: 64, required: false) { params["keyLabel"] = label }
            if let kind = try string("deadlineKind", maxLength: 16, required: false, allowSpaces: false) {
                guard kind == "duration" || kind == "datetime" else {
                    throw BridgeCommandError("Тип окончания голосования: duration или datetime.")
                }
                params["deadlineKind"] = kind
            }
            if let hours = try number("durationHours", min: 0.001, max: 876_000, required: false) { params["durationHours"] = hours }
            if let at = try string("deadlineAt", maxLength: 40, required: false, allowSpaces: false) { params["deadlineAt"] = at }
        case "vote.cast":
            let proposalId = try string("proposalId", maxLength: 64, allowSpaces: false) ?? ""
            guard proposalId.range(of: "^vote_[0-9a-f]{8,32}$", options: .regularExpression) != nil else {
                throw BridgeCommandError("Некорректный идентификатор голосования.")
            }
            let choice = try string("choice", maxLength: 8, allowSpaces: false) ?? ""
            guard ["yes", "no", "skip"].contains(choice) else {
                throw BridgeCommandError("Голос: yes (Да), no (Нет) или skip (Пропустить).")
            }
            params["proposalId"] = proposalId
            params["choice"] = choice
        case "vote.settings.set":
            var changed = false
            if let members = try boolean("membersAllowed", required: false) {
                params["membersAllowed"] = members
                changed = true
            }
            if let hours = try number("defaultDurationHours", min: 0.001, max: 876_000, required: false) {
                params["defaultDurationHours"] = hours
                changed = true
            }
            guard changed else { throw BridgeCommandError("Не указаны настройки голосования.") }
        case "sync.resolve":
            let conflictId = try string("id", maxLength: 160, allowSpaces: false) ?? ""
            guard conflictId.range(of: "^provider:[a-z0-9][a-z0-9_-]{0,31}$", options: .regularExpression) != nil else {
                throw BridgeCommandError("Некорректный идентификатор конфликта.")
            }
            let choice = try string("choice", maxLength: 8, allowSpaces: false) ?? ""
            guard choice == "local" || choice == "remote" else {
                throw BridgeCommandError("Выбор конфликта: local или remote.")
            }
            params["id"] = conflictId
            params["choice"] = choice
        default:
            throw BridgeCommandError("Неизвестная команда устройств.")
        }

        // Неизвестные поля отклоняем: JS не может протащить лишние данные в runtime.
        let allowedFields = Set(params.keys).union(["command"])
        for key in payload.keys where !allowedFields.contains(key) {
            throw BridgeCommandError("Лишнее поле запроса устройств: \(key.prefix(32)).")
        }
        return BridgeDeviceRequest(command: command, params: params)
    }
}

/// QR-код для кода/ссылки спаривания (CoreImage, без внешних библиотек).
enum BridgeQR {
    static func dataURL(for text: String) -> String? {
        guard !text.isEmpty, text.utf8.count <= 2048 else { return nil }
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(Data(text.utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        let context = CIContext()
        guard let cgImage = context.createCGImage(scaled, from: scaled.extent) else { return nil }
        let rep = NSBitmapImageRep(cgImage: cgImage)
        guard let png = rep.representation(using: .png, properties: [:]) else { return nil }
        return "data:image/png;base64,\(png.base64EncodedString())"
    }
}

/// Управляет локальным Node-runtime устройств (`byokdock device runtime --stdio`).
/// Runtime держит identity/команду, discovery, TLS-листенер, спаривание и канал;
/// сервером на этом Mac управляет приложение через события `server.control`.
@MainActor
final class DeviceAgentController: NSObject, ObservableObject {
    @Published private(set) var isRunning = false
    @Published private(set) var pendingPairing: [String: Any]?
    private(set) var lastError: String?

    private weak var state: AppState?
    private var process: Process?
    private var stdinHandle: FileHandle?
    private var stdoutHandle: FileHandle?
    private var stderrHandle: FileHandle?
    private var stdoutBuffer = ""
    private var nextID = 1
    private var waiters: [Int: CheckedContinuation<[String: Any], Never>] = [:]
    private var timeouts: [Int: DispatchWorkItem] = [:]

    func attach(state: AppState) {
        self.state = state
    }

    // MARK: Запуск runtime

    @discardableResult
    private func ensureStarted() -> Bool {
        if let process, process.isRunning { return true }
        cleanupProcess(error: "Модуль устройств перезапущен.")
        guard let nodeURL = ServerConfig.nodeURL,
              let scriptURL = ServerConfig.serverScriptURL,
              let appDirectory = ServerConfig.appDirectoryURL,
              FileManager.default.isExecutableFile(atPath: nodeURL.path),
              FileManager.default.fileExists(atPath: scriptURL.path) else {
            lastError = "В бандле не найдены Node или скрипт сервера — модуль устройств недоступен."
            return false
        }
        let proc = Process()
        proc.executableURL = nodeURL
        proc.arguments = [scriptURL.path, "device", "runtime", "--stdio"]
        proc.currentDirectoryURL = appDirectory
        var environment = ProcessInfo.processInfo.environment
        environment.removeValue(forKey: "NODE_OPTIONS")
        environment.removeValue(forKey: "NODE_PATH")
        proc.environment = environment

        let input = Pipe()
        let output = Pipe()
        let error = Pipe()
        proc.standardInput = input
        proc.standardOutput = output
        proc.standardError = error

        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            guard let text = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor [weak self] in
                self?.ingestStdout(text)
            }
        }
        error.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
            }
            // stderr runtime не содержит секретов и не показывается в UI.
        }
        proc.terminationHandler = { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleTermination()
            }
        }

        do {
            try proc.run()
        } catch {
            lastError = "Не удалось запустить модуль устройств: \(error.localizedDescription)"
            return false
        }
        self.process = proc
        self.stdinHandle = input.fileHandleForWriting
        self.stdoutHandle = output.fileHandleForReading
        self.stderrHandle = error.fileHandleForReading
        stdoutBuffer = ""
        isRunning = true
        lastError = nil
        // Локальный агент получает пароль vault для шифрованной синхронизации
        // (только stdin-канал своего процесса; пароль не логируется и не отдаётся в UI).
        if let password = state?.server.deviceSyncPassword() {
            writeLine(["command": "vault.setPassword", "password": password])
        }
        return true
    }

    private func writeLine(_ object: [String: Any]) {
        guard let stdinHandle else { return }
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object),
              var text = String(data: data, encoding: .utf8) else { return }
        text += "\n"
        do {
            try stdinHandle.write(contentsOf: Data(text.utf8))
        } catch {
            lastError = "Канал модуля устройств закрыт."
        }
    }

    /// Отправить команду runtime и дождаться ответа (с таймаутом).
    func send(_ command: String, params: [String: Any] = [:], timeout: TimeInterval = 25) async -> [String: Any] {
        guard ensureStarted() else {
            return ["ok": false, "error": lastError ?? "Модуль устройств недоступен.", "code": "DEVICE_RUNTIME_UNAVAILABLE"]
        }
        let id = nextID
        nextID += 1
        var payload: [String: Any] = params
        payload["id"] = id
        payload["command"] = command
        return await withCheckedContinuation { (continuation: CheckedContinuation<[String: Any], Never>) in
            waiters[id] = continuation
            let work = DispatchWorkItem { [weak self] in
                Task { @MainActor [weak self] in
                    self?.timeout(id)
                }
            }
            timeouts[id] = work
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout, execute: work)
            writeLine(payload)
        }
    }

    private func timeout(_ id: Int) {
        guard let continuation = waiters.removeValue(forKey: id) else { return }
        timeouts.removeValue(forKey: id)?.cancel()
        continuation.resume(returning: ["ok": false, "error": "Устройство не ответило вовремя.", "code": "DEVICE_TIMEOUT"])
    }

    private func ingestStdout(_ text: String) {
        stdoutBuffer += text
        while let index = stdoutBuffer.firstIndex(of: "\n") {
            let line = String(stdoutBuffer[..<index]).trimmingCharacters(in: .whitespacesAndNewlines)
            stdoutBuffer.removeSubrange(stdoutBuffer.startIndex...index)
            guard !line.isEmpty, let data = line.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            handleMessage(object)
        }
        if stdoutBuffer.count > 1_000_000 {
            stdoutBuffer = String(stdoutBuffer.suffix(200_000))
        }
    }

    private func handleMessage(_ message: [String: Any]) {
        if let type = message["type"] as? String {
            if type == "event" {
                handleEvent(message)
            }
            return
        }
        guard let id = (message["id"] as? NSNumber)?.intValue,
              let continuation = waiters.removeValue(forKey: id) else { return }
        timeouts.removeValue(forKey: id)?.cancel()
        continuation.resume(returning: message)
    }

    private func handleEvent(_ event: [String: Any]) {
        switch event["event"] as? String {
        case "server.control":
            let requestId = event["requestId"] as? String ?? ""
            let action = event["action"] as? String ?? "status"
            Task { @MainActor [weak self] in
                await self?.handleServerControl(action: action, requestId: requestId)
            }
        case "pairing.pending":
            pendingPairing = event["pending"] as? [String: Any]
            objectWillChange.send()
        case "pairing.cleared", "pairing.paired", "team.cleared":
            pendingPairing = nil
            objectWillChange.send()
        default:
            break
        }
    }

    /// Запрос сервера от удалённого устройства: выполняем локальным ServerController.
    private func handleServerControl(action: String, requestId: String) async {
        var ok = true
        var failure: String?
        var code: String?
        if let state {
            if state.settings.mode == .remote && action != "status" {
                ok = false
                failure = "Локальный сервер неактивен в SSH-режиме."
                code = "SERVER_LOCAL_MODE_OFF"
            } else {
                switch action {
                case "start":
                    await state.server.startFromUI()
                case "stop":
                    await state.server.stop()
                case "restart":
                    await state.server.restart()
                default:
                    break
                }
            }
        }
        var reply: [String: Any] = ["type": "server.result", "requestId": requestId]
        if ok {
            reply["ok"] = true
            reply["result"] = serverSnapshot()
        } else {
            reply["ok"] = false
            reply["error"] = failure ?? "Действие недоступно."
            reply["code"] = code ?? "SERVER_CONTROL_FAILED"
        }
        writeLine(reply)
    }

    private func serverSnapshot() -> [String: Any] {
        guard let state else {
            return ["state": "stopped", "port": ServerConfig.defaultPort, "running": false]
        }
        let server = state.server
        var dict: [String: Any] = [
            "state": BridgeSnapshots.serverStateName(server.state),
            "port": server.activePort ?? state.settings.port,
            "running": server.state.isRunning,
        ]
        if let message = BridgeSnapshots.serverStateMessage(server.state) {
            dict["message"] = message
        }
        return dict
    }

    private func handleTermination() {
        isRunning = false
        pendingPairing = nil
        failWaiters(error: "Модуль устройств остановлен.")
        cleanupProcess(error: nil)
    }

    private func failWaiters(error: String) {
        for (id, continuation) in waiters {
            timeouts.removeValue(forKey: id)?.cancel()
            continuation.resume(returning: ["ok": false, "error": error, "code": "DEVICE_RUNTIME_EXITED"])
        }
        waiters.removeAll()
        for (_, work) in timeouts { work.cancel() }
        timeouts.removeAll()
    }

    private func cleanupProcess(error: String?) {
        stdoutHandle?.readabilityHandler = nil
        stderrHandle?.readabilityHandler = nil
        try? stdinHandle?.close()
        try? stdoutHandle?.close()
        try? stderrHandle?.close()
        if let process, process.isRunning {
            process.terminationHandler = nil
            process.terminate()
        }
        process = nil
        stdinHandle = nil
        stdoutHandle = nil
        stderrHandle = nil
        stdoutBuffer = ""
        isRunning = false
        if let error { failWaiters(error: error) }
    }

    /// Полный выход из приложения: завершаем runtime (его stdin закрывается).
    func terminateNow() {
        if let stdinHandle {
            let shutdown = "{\"command\":\"shutdown\"}\n"
            try? stdinHandle.write(contentsOf: Data(shutdown.utf8))
        }
        cleanupProcess(error: "Приложение завершается.")
    }
}
