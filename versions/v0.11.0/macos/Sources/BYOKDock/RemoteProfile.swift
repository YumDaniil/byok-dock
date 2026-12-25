import Foundation

/// Режим активного сервера: одновременно работает только один.
enum ServerMode: String, Codable, CaseIterable, Equatable {
    case local
    case remote

    var title: String {
        switch self {
        case .local: return "Локальный"
        case .remote: return "Удалённый"
        }
    }
}

/// Один сохранённый профиль удалённого сервера (без секретов: ни паролей SSH,
/// ни приватных ключей здесь нет и хранить их нельзя).
struct RemoteProfile: Codable, Equatable {
    enum ConnectionMode: String, Codable, Equatable {
        case sshConfigAlias
        case manual
    }

    static let defaultSSHPort = 22
    static let defaultRemotePort = 8787
    static let defaultCommand = "byokdock"

    var mode: ConnectionMode = .sshConfigAlias
    /// Имя хоста из ~/.ssh/config (Host <alias>).
    var alias: String = ""
    /// Ручные параметры подключения.
    var host: String = ""
    var port: Int = RemoteProfile.defaultSSHPort
    var user: String = ""
    /// Путь к приватному ключу для `ssh -i` (сам ключ приложение не читает).
    var identityFile: String = ""
    /// Порт BYOK Dock на удалённом устройстве (loopback удалённого хоста).
    var remotePort: Int = RemoteProfile.defaultRemotePort
    /// Команда или абсолютный путь к byokdock на удалённом устройстве.
    var command: String = RemoteProfile.defaultCommand
    /// Локальный порт туннеля; 0 — выбрать свободный автоматически.
    var localPort: Int = 0

    init() {}

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        mode = try container.decodeIfPresent(ConnectionMode.self, forKey: .mode) ?? .sshConfigAlias
        alias = try container.decodeIfPresent(String.self, forKey: .alias) ?? ""
        host = try container.decodeIfPresent(String.self, forKey: .host) ?? ""
        port = try container.decodeIfPresent(Int.self, forKey: .port) ?? RemoteProfile.defaultSSHPort
        user = try container.decodeIfPresent(String.self, forKey: .user) ?? ""
        identityFile = try container.decodeIfPresent(String.self, forKey: .identityFile) ?? ""
        remotePort = try container.decodeIfPresent(Int.self, forKey: .remotePort) ?? RemoteProfile.defaultRemotePort
        command = try container.decodeIfPresent(String.self, forKey: .command) ?? RemoteProfile.defaultCommand
        localPort = try container.decodeIfPresent(Int.self, forKey: .localPort) ?? 0
    }

    /// Человекочитаемое описание цели (без пути к ключу).
    var displayTarget: String {
        switch mode {
        case .sshConfigAlias:
            let value = alias.trimmingCharacters(in: .whitespacesAndNewlines)
            return value.isEmpty ? "alias не задан" : value
        case .manual:
            let hostValue = host.trimmingCharacters(in: .whitespacesAndNewlines)
            let userValue = user.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !hostValue.isEmpty else { return "host не задан" }
            if userValue.isEmpty {
                return port == RemoteProfile.defaultSSHPort ? hostValue : "\(hostValue):\(port)"
            }
            return port == RemoteProfile.defaultSSHPort ? "\(userValue)@\(hostValue)" : "\(userValue)@\(hostValue):\(port)"
        }
    }

    /// Ключ аккаунта Keychain для пароля удалённого vault — привязан к профилю.
    var secretAccount: String {
        switch mode {
        case .sshConfigAlias:
            return "remote-vault-password." + Self.sanitize(alias)
        case .manual:
            let base = user.isEmpty ? host : "\(user)@\(host)"
            return "remote-vault-password." + Self.sanitize(base) + ".\(port)"
        }
    }

    private static func sanitize(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let allowed = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-@:")
        let cleaned = trimmed.map { allowed.contains($0) ? String($0) : "_" }.joined()
        return cleaned.isEmpty ? "profile" : String(cleaned.prefix(120))
    }
}

/// Хранение единственного профиля в UserDefaults (JSON, без секретов).
enum RemoteProfileStore {
    static let defaultsKey = "remote.profile"

    static func load(from defaults: UserDefaults) -> RemoteProfile {
        guard let data = defaults.data(forKey: defaultsKey),
              let profile = try? JSONDecoder().decode(RemoteProfile.self, from: data) else {
            return RemoteProfile()
        }
        return profile
    }

    static func save(_ profile: RemoteProfile, to defaults: UserDefaults) {
        guard let data = try? JSONEncoder().encode(profile) else { return }
        defaults.set(data, forKey: defaultsKey)
    }
}
