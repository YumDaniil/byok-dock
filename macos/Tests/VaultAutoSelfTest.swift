import Foundation

// Self-тесты v0.22.0: vault без пароля на macOS.
//   - генерация/валидация мастер-ключа 32 байта base64url (без реального Keychain);
//   - Keychain-адаптер через инъекцию (фейковый адаптер);
//   - выбор аргументов serve: --vault-auto без пароля / --password-stdin для миграции v1;
//   - миграционный путь v1→v2: однократный пароль, затем запуск без пароля.
// Реальный Keychain, сеть и GUI не используются.

final class FakeVaultKeychain: VaultKeychainAdapter {
    var masterKey: String?
    var legacyPassword: String?
    var failMasterSave = false
    var failLegacySave = false
    var saveMasterCalls = 0
    var deleteLegacyCalls = 0

    func readMasterKey() -> String? {
        guard let masterKey, VaultMasterKey.isValid(masterKey) else { return nil }
        return masterKey
    }

    func hasMasterKey() -> Bool {
        masterKey != nil
    }

    func saveMasterKey(_ key: String) -> Bool {
        saveMasterCalls += 1
        guard !failMasterSave, VaultMasterKey.isValid(key) else { return false }
        masterKey = key
        return true
    }

    func deleteMasterKey() -> Bool {
        masterKey = nil
        return true
    }

    func readLegacyPassword() -> String? {
        legacyPassword
    }

    func hasLegacyPassword() -> Bool {
        legacyPassword != nil
    }

    func saveLegacyPassword(_ password: String) -> Bool {
        guard !failLegacySave, !password.isEmpty else { return false }
        legacyPassword = password
        return true
    }

    func deleteLegacyPassword() -> Bool {
        deleteLegacyCalls += 1
        legacyPassword = nil
        return true
    }
}

@main
struct VaultAutoSelfTest {
    static var passCount = 0
    static var failCount = 0

    static func check(_ condition: Bool, _ label: String) {
        if condition {
            passCount += 1
            print("  PASS  \(label)")
        } else {
            failCount += 1
            print("  FAIL  \(label)")
        }
    }

    static func testMasterKey() {
        print("Мастер-ключ vault")
        check(ServerConfig.vaultKeychainService == "byokdock-vault", "сервис Keychain byokdock-vault")
        check(ServerConfig.vaultKeychainAccount == "master-key", "аккаунт Keychain master-key")
        check(ServerConfig.keychainService == "ru.byokdock.app", "старый сервис пароля сохранён")
        check(ServerConfig.keychainAccount == "vault-password", "старый аккаунт пароля сохранён")

        guard let key = VaultMasterKey.generate() else {
            check(false, "ключ сгенерирован")
            return
        }
        check(key.count == 43, "длина ключа 43 символа base64url")
        check(VaultMasterKey.isValid(key), "сгенерированный ключ валиден")
        check(key.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 48 && scalar.value <= 57)
                || (scalar.value >= 65 && scalar.value <= 90)
                || (scalar.value >= 97 && scalar.value <= 122)
                || scalar == "-"
                || scalar == "_"
        }, "ключ только из алфавита base64url")
        if let data = VaultMasterKey.decodeBase64URL(key) {
            check(data.count == 32, "ключ декодируется ровно в 32 байта")
            check(VaultMasterKey.base64URL(data) == key, "base64url канонический без паддинга")
        } else {
            check(false, "ключ декодируется из base64url")
        }

        let second = VaultMasterKey.generate() ?? ""
        check(second != key && VaultMasterKey.isValid(second), "новый ключ отличается и валиден")

        check(!VaultMasterKey.isValid(""), "пустая строка отклонена")
        check(!VaultMasterKey.isValid(String(repeating: "a", count: 42)), "короткая строка отклонена")
        check(!VaultMasterKey.isValid(String(repeating: "a", count: 44)), "44 символа без '=' отклонены")
        check(!VaultMasterKey.isValid(key + "+"), "символ + недопустим")
        check(!VaultMasterKey.isValid(String(repeating: "=", count: 43)), "паддинг недопустим")
    }

    static func testVaultFileInspector() {
        print("Определение формата vault.enc")
        check(VaultFileInspector.inspect(data: nil) == .missing, "нет файла — missing")
        check(VaultFileInspector.inspect(data: Data()) == .missing, "пустые данные — missing")
        check(VaultFileInspector.inspect(data: Data(#"{"version":1,"salt":"x"}"#.utf8)) == .legacyV1, "version 1 — legacyV1")
        check(VaultFileInspector.inspect(data: Data(#"{"version":2,"cipher":"aes-256-gcm"}"#.utf8)) == .autoV2, "version 2 — autoV2")
        check(VaultFileInspector.inspect(data: Data(#"{"version":3}"#.utf8)) == .unknown, "version 3 — unknown")
        check(VaultFileInspector.inspect(data: Data("not json".utf8)) == .unknown, "не JSON — unknown")
        check(VaultFileInspector.inspect(data: Data(#"{"version":true}"#.utf8)) == .unknown, "bool version — unknown")
    }

    static func testServeArguments() {
        print("Аргументы serve --vault-auto")
        let auto = ServerConfig.serveArguments(port: 8787, lan: false)
        check(auto == ["serve", "--vault-auto", "--port", "8787"], "по умолчанию: serve --vault-auto --port 8787")
        check(!auto.contains("--password-stdin"), "без пароля нет --password-stdin")
        check(auto.first == "serve", "первый аргумент serve")

        let autoLan = ServerConfig.serveArguments(port: 9123, lan: true, vaultAuto: true, passwordStdin: false)
        check(autoLan == ["serve", "--vault-auto", "--port", "9123", "--lan"], "vault-auto + LAN без пароля")

        let legacy = ServerConfig.serveArguments(port: 8787, lan: false, vaultAuto: true, passwordStdin: true)
        check(legacy == ["serve", "--vault-auto", "--password-stdin", "--port", "8787"], "миграция: vault-auto + password-stdin")

        let emergency = ServerConfig.serveArguments(port: 8787, lan: false, vaultAuto: false, passwordStdin: true)
        check(emergency == ["serve", "--password-stdin", "--port", "8787"], "аварийный режим: password-stdin без vault-auto")
        check(!emergency.contains("--vault-auto"), "аварийный режим без --vault-auto")
    }

    static func testNewProfile() {
        print("Новый профиль: ключ в Keychain, запуск без пароля")
        let keychain = FakeVaultKeychain()
        let prep = VaultLaunchPreparer.prepare(vaultKind: .missing, keychain: keychain)
        check(prep.plan == .vaultAuto(legacyPassword: nil), "новый vault: план vault-auto без пароля")
        check(prep.masterKeyGenerated, "мастер-ключ создан")
        check(prep.masterKeyAvailable, "мастер-ключ доступен")
        check(prep.keychainAvailable, "Keychain доступен")
        check(prep.legacyPasswordFromKeychain == false, "старого пароля нет")
        check(keychain.saveMasterCalls == 1, "ключ сохранён один раз")
        check(keychain.masterKey != nil && VaultMasterKey.isValid(keychain.masterKey ?? ""), "в Keychain лежит валидный ключ")
        check(!prep.plan.needsPasswordPrompt, "экран пароля не требуется")
        check(prep.plan.usesVaultAuto, "используется --vault-auto")
        check(prep.plan.stdinPassword == nil, "stdin-пароль не нужен")

        let args = ServerConfig.serveArguments(
            port: 8787,
            lan: false,
            vaultAuto: prep.plan.usesVaultAuto,
            passwordStdin: prep.plan.stdinPassword != nil
        )
        check(args == ["serve", "--vault-auto", "--port", "8787"], "аргументы запуска нового профиля без пароля")
        check(!args.contains("--password-stdin"), "в argv нового профиля нет пароля")

        // Повторный запуск: ключ уже есть, новый не генерируется.
        let firstKey = keychain.masterKey
        let again = VaultLaunchPreparer.prepare(vaultKind: .missing, keychain: keychain)
        check(!again.masterKeyGenerated, "повторно ключ не генерируется")
        check(keychain.saveMasterCalls == 1, "повторной записи в Keychain нет")
        check(again.plan == .vaultAuto(legacyPassword: nil), "повторный план — vault-auto без пароля")
        check(keychain.masterKey == firstKey, "ключ сохраняется тем же")
    }

    static func testLegacyMigration() {
        print("Старый vault v1: однократная миграция")
        let keychain = FakeVaultKeychain()
        keychain.legacyPassword = "old-vault-password"
        let prep = VaultLaunchPreparer.prepare(vaultKind: .legacyV1, keychain: keychain)
        check(prep.plan == .vaultAuto(legacyPassword: "old-vault-password"), "v1 + пароль в Keychain: vault-auto + пароль")
        check(prep.masterKeyGenerated, "для миграции создан мастер-ключ")
        check(prep.masterKeyAvailable, "мастер-ключ доступен")
        check(prep.legacyPasswordFromKeychain, "пароль взят из Keychain")
        check(prep.plan.usesVaultAuto, "миграция идёт через --vault-auto")
        check(prep.plan.stdinPassword == "old-vault-password", "пароль передаётся через stdin")
        check(!prep.plan.needsPasswordPrompt, "пароль не запрашивается у пользователя")

        let args = ServerConfig.serveArguments(
            port: 8787,
            lan: false,
            vaultAuto: prep.plan.usesVaultAuto,
            passwordStdin: prep.plan.stdinPassword != nil
        )
        check(args == ["serve", "--vault-auto", "--password-stdin", "--port", "8787"], "аргументы миграции")
        check(!args.contains("old-vault-password"), "пароль не попадает в argv")

        // v1 без сохранённого пароля: однократный запрос, ключ уже подготовлен.
        let empty = FakeVaultKeychain()
        let prompt = VaultLaunchPreparer.prepare(vaultKind: .legacyV1, keychain: empty)
        if case .needsPassword(let message) = prompt.plan {
            check(true, "v1 без пароля: план needsPassword")
            check(!(message ?? "").isEmpty, "есть понятное сообщение для UI")
        } else {
            check(false, "v1 без пароля: план needsPassword")
        }
        check(prompt.plan.needsPasswordPrompt, "UI должен запросить пароль один раз")
        check(empty.masterKey != nil, "мастер-ключ подготовлен заранее")
        check(empty.masterKey.map { VaultMasterKey.isValid($0) } ?? false, "подготовленный ключ валиден")

        // Ввод пароля пользователем для миграции.
        let submitted = VaultLaunchPreparer.prepare(
            vaultKind: .legacyV1,
            keychain: empty,
            memoryLegacyPassword: "typed-password"
        )
        check(submitted.plan == .vaultAuto(legacyPassword: "typed-password"), "введённый пароль уходит в миграцию")
        check(!submitted.legacyPasswordFromKeychain, "введённый пароль не считается сохранённым")
        check(!submitted.masterKeyGenerated, "мастер-ключ уже есть")

        // Миграция завершена: vault v2, старый пароль удалён, запуск без пароля.
        keychain.legacyPassword = "old-vault-password"
        check(VaultLaunchCompletion.legacyMigrationSucceeded(keychain: keychain), "после миграции старый пароль удалён")
        check(keychain.legacyPassword == nil, "старый пароль больше не хранится")
        let migrated = VaultLaunchPreparer.prepare(vaultKind: .autoV2, keychain: keychain)
        check(migrated.plan == .vaultAuto(legacyPassword: nil), "v2 после миграции: запуск без пароля")
        check(!migrated.masterKeyGenerated, "мигрированный v2 не создаёт новый ключ")
        check(migrated.plan.stdinPassword == nil, "после миграции пароль не спрашивается")
        let secondArgs = ServerConfig.serveArguments(
            port: 8787,
            lan: false,
            vaultAuto: migrated.plan.usesVaultAuto,
            passwordStdin: migrated.plan.stdinPassword != nil
        )
        check(secondArgs == ["serve", "--vault-auto", "--port", "8787"], "повторный запуск без пароля")

        // Повторный prepare v2 игнорирует оставшийся legacy-пароль.
        keychain.legacyPassword = "stale-password"
        let v2WithStale = VaultLaunchPreparer.prepare(vaultKind: .autoV2, keychain: keychain)
        check(v2WithStale.plan == .vaultAuto(legacyPassword: nil), "v2 не использует старый пароль")
    }

    static func testV2AndErrors() {
        print("Vault v2 и ошибки Keychain")
        let keychain = FakeVaultKeychain()
        let created = VaultLaunchPreparer.prepare(vaultKind: .missing, keychain: keychain)
        let key = keychain.masterKey ?? ""
        check(created.masterKeyAvailable, "ключ создан для нового профиля")

        let v2 = VaultLaunchPreparer.prepare(vaultKind: .autoV2, keychain: keychain)
        check(v2.plan == .vaultAuto(legacyPassword: nil), "v2 с ключом: vault-auto без пароля")
        check(!v2.masterKeyGenerated, "v2 не генерирует новый ключ")
        check(keychain.masterKey == key, "ключ v2 не изменился")

        // v2 без мастер-ключа: ошибка, новый ключ не генерируется.
        let noKey = FakeVaultKeychain()
        let missingKey = VaultLaunchPreparer.prepare(vaultKind: .autoV2, keychain: noKey)
        if case .error(let message) = missingKey.plan {
            check(true, "v2 без ключа: ошибка")
            check(message.contains("Мастер-ключ"), "ошибка объясняет отсутствие мастер-ключа")
        } else {
            check(false, "v2 без ключа: ошибка")
        }
        check(noKey.masterKey == nil && noKey.saveMasterCalls == 0, "v2 без ключа: новый ключ не создаётся")
        check(!missingKey.plan.usesVaultAuto, "v2 без ключа: запуск не выполняется")
        check(!missingKey.plan.needsPasswordPrompt, "v2 без ключа: пароль не предлагается")

        // Keychain недоступен: аварийный парольный режим.
        let failing = FakeVaultKeychain()
        failing.failMasterSave = true
        let fallback = VaultLaunchPreparer.prepare(vaultKind: .missing, keychain: failing)
        check(fallback.plan == .emergencyPassword(password: nil), "Keychain недоступен: аварийный режим без пароля")
        check(!fallback.keychainAvailable, "Keychain помечен недоступным")
        check(!fallback.masterKeyAvailable, "мастер-ключ не сохранён")
        check(fallback.plan.needsPasswordPrompt, "нужен ввод аварийного пароля")
        check(!fallback.plan.usesVaultAuto, "аварийный запуск без --vault-auto")

        let failingLegacy = FakeVaultKeychain()
        failingLegacy.failMasterSave = true
        failingLegacy.legacyPassword = "saved-legacy"
        let legacyFallback = VaultLaunchPreparer.prepare(vaultKind: .legacyV1, keychain: failingLegacy)
        check(
            legacyFallback.plan == .emergencyPassword(password: "saved-legacy"),
            "Keychain недоступен + v1: аварийный пароль из старой записи"
        )
        let emergencyArgs = ServerConfig.serveArguments(
            port: 8787,
            lan: false,
            vaultAuto: legacyFallback.plan.usesVaultAuto,
            passwordStdin: legacyFallback.plan.stdinPassword != nil
        )
        check(emergencyArgs == ["serve", "--password-stdin", "--port", "8787"], "аварийные аргументы — старый парольный запуск")

        // Чистый планировщик: недоступный Keychain и v2 — ошибка.
        let planError = VaultLaunchPlanner.plan(
            vaultKind: .autoV2,
            hasMasterKey: false,
            legacyPassword: nil,
            keychainAvailable: false
        )
        if case .error = planError {
            check(true, "планировщик: v2 + Keychain недоступен — ошибка")
        } else {
            check(false, "планировщик: v2 + Keychain недоступен — ошибка")
        }
        let planNeeds = VaultLaunchPlanner.plan(
            vaultKind: .legacyV1,
            hasMasterKey: true,
            legacyPassword: nil,
            keychainAvailable: true
        )
        check(planNeeds.needsPasswordPrompt, "планировщик: v1 без пароля — запрос пароля")
        let planAuto = VaultLaunchPlanner.plan(
            vaultKind: .unknown,
            hasMasterKey: true,
            legacyPassword: nil,
            keychainAvailable: true
        )
        check(planAuto == .vaultAuto(legacyPassword: nil), "планировщик: неизвестный формат — решает Node")
    }

    @MainActor
    static func main() async {
        print("Vault auto (macOS, без пароля) self-test")
        testMasterKey()
        testVaultFileInspector()
        testServeArguments()
        testNewProfile()
        testLegacyMigration()
        testV2AndErrors()
        print("Итого: PASS=\(passCount) FAIL=\(failCount)")
        if failCount > 0 {
            exit(1)
        }
    }
}
