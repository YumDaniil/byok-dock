import Foundation
import Security
import CoreFoundation

/// Автоматическое хранилище vault v2 без пароля (v0.22.0).
///
/// 32-байтовый мастер-ключ (base64url, 43 символа) хранится в Keychain macOS
/// под сервисом `byokdock-vault` и аккаунтом `master-key` — тот же элемент
/// читает Node (`commandKeychainAdapter`). Приложение создаёт ключ для нового
/// профиля, запускает `serve --vault-auto` без пароля, а старый vault v1
/// мигрирует однократной передачей старого пароля через stdin.
///
/// Значение мастер-ключа никогда не логируется и не попадает в ошибки.

// MARK: - Формат vault.enc

enum VaultFileKind: Equatable {
    case missing
    case legacyV1
    case autoV2
    case unknown
}

/// Определение версии vault.enc без расшифровки (version 1 / version 2).
enum VaultFileInspector {
    static func inspect(data: Data?) -> VaultFileKind {
        guard let data, !data.isEmpty else { return .missing }
        guard let object = try? JSONSerialization.jsonObject(with: data),
              let dict = object as? [String: Any] else {
            return .unknown
        }
        guard let number = dict["version"] as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID() else {
            return .unknown
        }
        let value = number.intValue
        guard number.doubleValue == Double(value) else { return .unknown }
        switch value {
        case 1: return .legacyV1
        case 2: return .autoV2
        default: return .unknown
        }
    }

    static func inspect(fileURL: URL) -> VaultFileKind {
        let fm = FileManager.default
        guard fm.fileExists(atPath: fileURL.path) else { return .missing }
        guard let data = try? Data(contentsOf: fileURL) else { return .unknown }
        return inspect(data: data)
    }
}

// MARK: - Мастер-ключ

enum VaultMasterKey {
    static let byteCount = 32
    static let encodedLength = 43

    /// Сгенерировать мастер-ключ: 32 случайных байта → base64url без паддинга.
    static func generate() -> String? {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        let status = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
        if status != errSecSuccess {
            var rng = SystemRandomNumberGenerator()
            for index in bytes.indices {
                bytes[index] = UInt8.random(in: 0...255, using: &rng)
            }
        }
        return base64URL(Data(bytes))
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Проверить каноническую base64url-строку из 32 байт (как Node validateVaultMasterKey).
    static func isValid(_ value: String) -> Bool {
        var encoded = value
        if encoded.count == encodedLength + 1 && encoded.hasSuffix("=") {
            encoded.removeLast()
        }
        guard encoded.count == encodedLength else { return false }
        guard encoded.unicodeScalars.allSatisfy({ scalar in
            (scalar.value >= 48 && scalar.value <= 57)
                || (scalar.value >= 65 && scalar.value <= 90)
                || (scalar.value >= 97 && scalar.value <= 122)
                || scalar == "-"
                || scalar == "_"
        }) else {
            return false
        }
        guard let data = decodeBase64URL(encoded), data.count == byteCount else { return false }
        return base64URL(data) == encoded
    }

    static func decodeBase64URL(_ value: String) -> Data? {
        var base64 = value
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder == 1 { return nil }
        if remainder > 0 {
            base64 += String(repeating: "=", count: 4 - remainder)
        }
        return Data(base64Encoded: base64)
    }
}

// MARK: - Keychain-адаптер

/// Абстракция Keychain для инъекции в тестах (без реального Keychain).
protocol VaultKeychainAdapter {
    func readMasterKey() -> String?
    func hasMasterKey() -> Bool
    func saveMasterKey(_ key: String) -> Bool
    func deleteMasterKey() -> Bool

    func readLegacyPassword() -> String?
    func hasLegacyPassword() -> Bool
    func saveLegacyPassword(_ password: String) -> Bool
    func deleteLegacyPassword() -> Bool
}

/// Реальный Keychain macOS: мастер-ключ v2 (`byokdock-vault` / `master-key`)
/// и старый пароль vault v1 (`ru.byokdock.app` / `vault-password`).
struct SystemVaultKeychain: VaultKeychainAdapter {
    private let masterStore: KeychainStore
    private let legacyStore: KeychainStore

    init(
        masterStore: KeychainStore = KeychainStore(
            service: ServerConfig.vaultKeychainService,
            account: ServerConfig.vaultKeychainAccount
        ),
        legacyStore: KeychainStore = KeychainStore(
            service: ServerConfig.keychainService,
            account: ServerConfig.keychainAccount
        )
    ) {
        self.masterStore = masterStore
        self.legacyStore = legacyStore
    }

    func readMasterKey() -> String? {
        guard let value = masterStore.readPassword()?.trimmingCharacters(in: .whitespacesAndNewlines),
              VaultMasterKey.isValid(value) else {
            return nil
        }
        return value
    }

    func hasMasterKey() -> Bool {
        masterStore.hasPassword()
    }

    @discardableResult
    func saveMasterKey(_ key: String) -> Bool {
        guard VaultMasterKey.isValid(key) else { return false }
        return masterStore.savePassword(key)
    }

    @discardableResult
    func deleteMasterKey() -> Bool {
        masterStore.deletePassword()
    }

    func readLegacyPassword() -> String? {
        legacyStore.readPassword()
    }

    func hasLegacyPassword() -> Bool {
        legacyStore.hasPassword()
    }

    @discardableResult
    func saveLegacyPassword(_ password: String) -> Bool {
        legacyStore.savePassword(password)
    }

    @discardableResult
    func deleteLegacyPassword() -> Bool {
        legacyStore.deletePassword()
    }
}

// MARK: - План запуска

enum VaultLaunchPlan: Equatable {
    /// `serve --vault-auto`; legacyPassword != nil → ещё и `--password-stdin` для миграции v1→v2.
    case vaultAuto(legacyPassword: String?)
    /// Аварийный старый парольный запуск (`serve --password-stdin` без `--vault-auto`).
    /// password == nil → нужен ввод пароля.
    case emergencyPassword(password: String?)
    /// Нужен однократный ввод пароля для миграции старого v1.
    case needsPassword(message: String?)
    case error(String)

    var usesVaultAuto: Bool {
        if case .vaultAuto = self { return true }
        return false
    }

    var stdinPassword: String? {
        switch self {
        case .vaultAuto(let password): return password
        case .emergencyPassword(let password): return password
        case .needsPassword, .error: return nil
        }
    }

    var needsPasswordPrompt: Bool {
        switch self {
        case .needsPassword: return true
        case .emergencyPassword(let password): return password == nil
        case .vaultAuto, .error: return false
        }
    }
}

struct VaultLaunchPreparation: Equatable {
    let plan: VaultLaunchPlan
    let masterKeyAvailable: Bool
    let masterKeyGenerated: Bool
    let keychainAvailable: Bool
    let legacyPasswordFromKeychain: Bool
}

enum VaultLaunchPlanner {
    /// Чистое решение о режиме запуска без обращения к Keychain/процессам.
    static func plan(
        vaultKind: VaultFileKind,
        hasMasterKey: Bool,
        legacyPassword: String?,
        keychainAvailable: Bool
    ) -> VaultLaunchPlan {
        switch vaultKind {
        case .autoV2:
            if !keychainAvailable {
                return .error("Keychain macOS недоступен: хранилище без пароля открыть нельзя. Проверьте связку ключей и повторите запуск.")
            }
            guard hasMasterKey else {
                return .error("Мастер-ключ хранилища не найден в Keychain (byokdock-vault / master-key) или Keychain недоступен. Без него хранилище не открыть.")
            }
            return .vaultAuto(legacyPassword: nil)

        case .legacyV1:
            guard keychainAvailable else {
                return .emergencyPassword(password: legacyPassword)
            }
            if let legacyPassword, !legacyPassword.isEmpty {
                return .vaultAuto(legacyPassword: legacyPassword)
            }
            return .needsPassword(
                message: "Хранилище создано в старом формате (v1). Один раз введите пароль хранилища — после перехода на новый формат он больше не понадобится."
            )

        case .missing, .unknown:
            guard keychainAvailable else {
                return .emergencyPassword(password: legacyPassword)
            }
            return .vaultAuto(legacyPassword: nil)
        }
    }
}

enum VaultLaunchPreparer {
    /// Подготовить запуск: для нового vault и старого v1 создать/сохранить
    /// мастер-ключ в Keychain; для существующего v2 ключ только читается.
    /// Если Keychain недоступен — вернуть аварийный парольный план (минимально).
    static func prepare(
        vaultKind: VaultFileKind,
        keychain: VaultKeychainAdapter,
        memoryLegacyPassword: String? = nil
    ) -> VaultLaunchPreparation {
        let storedMaster = keychain.readMasterKey()
        let hasValidMasterKey = storedMaster.map { VaultMasterKey.isValid($0) } ?? false

        var masterKeyAvailable = hasValidMasterKey
        var masterKeyGenerated = false
        var keychainAvailable = true

        // Для v2 новый ключ не генерируем: он не подойдёт к существующему файлу.
        if !hasValidMasterKey && vaultKind != .autoV2 {
            if let generated = VaultMasterKey.generate(), keychain.saveMasterKey(generated) {
                masterKeyAvailable = true
                masterKeyGenerated = true
            } else {
                masterKeyAvailable = false
                keychainAvailable = false
            }
        }

        var legacyPassword: String?
        var legacyFromKeychain = false
        if let memoryLegacyPassword, !memoryLegacyPassword.isEmpty {
            legacyPassword = memoryLegacyPassword
        } else if let saved = keychain.readLegacyPassword(), !saved.isEmpty {
            legacyPassword = saved
            legacyFromKeychain = true
        }

        let plan = VaultLaunchPlanner.plan(
            vaultKind: vaultKind,
            hasMasterKey: masterKeyAvailable,
            legacyPassword: legacyPassword,
            keychainAvailable: keychainAvailable
        )
        return VaultLaunchPreparation(
            plan: plan,
            masterKeyAvailable: masterKeyAvailable,
            masterKeyGenerated: masterKeyGenerated,
            keychainAvailable: keychainAvailable,
            legacyPasswordFromKeychain: legacyFromKeychain
        )
    }
}

enum VaultLaunchCompletion {
    /// После успешной миграции v1→v2 старый пароль больше не нужен.
    @discardableResult
    static func legacyMigrationSucceeded(keychain: VaultKeychainAdapter) -> Bool {
        keychain.deleteLegacyPassword()
    }
}
