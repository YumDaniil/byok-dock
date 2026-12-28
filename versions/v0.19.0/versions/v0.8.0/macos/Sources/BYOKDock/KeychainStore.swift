import Foundation
import Security

/// Хранение пароля хранилища в Keychain macOS.
/// Сервис `ru.byokdock.app`, аккаунт `vault-password`, доступность `kSecAttrAccessibleWhenUnlocked`.
/// Пароль никогда не логируется и не пишется в UserDefaults; ошибки возвращаются как Bool/OSStatus.
struct KeychainStore {
    let service: String
    let account: String

    init(service: String = ServerConfig.keychainService, account: String = ServerConfig.keychainAccount) {
        self.service = service
        self.account = account
    }

    private var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    /// Прочитать пароль из Keychain. nil — записи нет или её не удалось прочитать.
    func readPassword() -> String? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess,
              let data = item as? Data,
              let value = String(data: data, encoding: .utf8),
              !value.isEmpty else {
            return nil
        }
        return value
    }

    /// Есть ли запись (без чтения самого пароля).
    func hasPassword() -> Bool {
        var query = baseQuery
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        return SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess
    }

    /// Сохранить (перезаписать) пароль. true — запись создана.
    @discardableResult
    func savePassword(_ password: String) -> Bool {
        guard !password.isEmpty, let data = password.data(using: .utf8) else { return false }
        SecItemDelete(baseQuery as CFDictionary)
        var query = baseQuery
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlocked
        let status = SecItemAdd(query as CFDictionary, nil)
        return status == errSecSuccess
    }

    /// Удалить запись. true — записи больше нет (удалена или её не было).
    @discardableResult
    func deletePassword() -> Bool {
        let status = SecItemDelete(baseQuery as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}
