import Foundation
import Combine

/// Пользовательские настройки сервера. Секретов здесь нет и быть не должно:
/// только порт и флаг LAN-доступа (хранятся в UserDefaults домена приложения).
@MainActor
final class AppSettings: ObservableObject {
    static let portKey = "server.port"
    static let lanKey = "server.lan"

    @Published var port: Int {
        didSet { persist() }
    }

    @Published var lan: Bool {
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
    }

    private func persist() {
        defaults.set(port, forKey: Self.portKey)
        defaults.set(lan, forKey: Self.lanKey)
    }
}
