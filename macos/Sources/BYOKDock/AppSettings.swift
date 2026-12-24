import Foundation
import Combine

/// Пользовательские настройки сервера. Секретов здесь нет и быть не должно:
/// только порт, флаг LAN-доступа, режим «локальный/удалённый» и профиль SSH
/// (alias/хост/порт/путь к ключу — сам ключ и пароли не хранятся).
@MainActor
final class AppSettings: ObservableObject {
    static let portKey = "server.port"
    static let lanKey = "server.lan"
    static let modeKey = "server.mode"

    @Published var port: Int {
        didSet { persist() }
    }

    @Published var lan: Bool {
        didSet { persist() }
    }

    /// Активный сервер: локальный или удалённый. Настройки обоих сохраняются.
    @Published var mode: ServerMode {
        didSet { persist() }
    }

    /// Один сохранённый профиль удалённого сервера.
    @Published var remoteProfile: RemoteProfile {
        didSet { persist() }
    }

    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if defaults.object(forKey: Self.portKey) != nil {
            let stored = defaults.integer(forKey: Self.portKey)
            self.port = ServerConfig.validate(port: stored) ? stored : ServerConfig.defaultPort
        } else {
            self.port = ServerConfig.defaultPort
        }
        self.lan = defaults.bool(forKey: Self.lanKey)
        if let rawMode = defaults.string(forKey: Self.modeKey), let storedMode = ServerMode(rawValue: rawMode) {
            self.mode = storedMode
        } else {
            self.mode = .local
        }
        self.remoteProfile = RemoteProfileStore.load(from: defaults)
    }

    private func persist() {
        defaults.set(port, forKey: Self.portKey)
        defaults.set(lan, forKey: Self.lanKey)
        defaults.set(mode.rawValue, forKey: Self.modeKey)
        RemoteProfileStore.save(remoteProfile, to: defaults)
    }
}
