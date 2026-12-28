import Foundation
import Darwin

/// Неизменяемые параметры приложения и встроенного сервера.
/// Чистые функции без обращения к Keychain и сети — пригодны для проверки без запуска GUI.
enum ServerConfig {
    static let appName = "BYOK Dock"
    static let bundleIdentifier = "ru.byokdock.app"
    /// Старый пароль vault (v1) — только для однократной миграции и аварийного режима.
    static let keychainService = "ru.byokdock.app"
    static let keychainAccount = "vault-password"
    /// Мастер-ключ vault v2: сервис/аккаунт совпадают с commandKeychainAdapter в Node.
    static let vaultKeychainService = "byokdock-vault"
    static let vaultKeychainAccount = "master-key"
    static let defaultPort = 8787
    static let validPortRange = 1...65535
    static let loopbackHost = "127.0.0.1"
    static let lanBindHost = "0.0.0.0"

    // MARK: Пути внутри бандла

    static var resourcesURL: URL? {
        Bundle.main.resourceURL
    }

    static var appDirectoryURL: URL? {
        resourcesURL?.appendingPathComponent("app", isDirectory: true)
    }

    static var nodeURL: URL? {
        resourcesURL?.appendingPathComponent("node")
    }

    static var serverScriptURL: URL? {
        appDirectoryURL?
            .appendingPathComponent("bin", isDirectory: true)
            .appendingPathComponent("byokdock.mjs")
    }

    /// Локальный UI из бандла: `Contents/Resources/app/public/` (index.html, ui.css, ui.js).
    static var localUIPublicDirectory: URL? {
        appDirectoryURL?.appendingPathComponent("public", isDirectory: true)
    }

    /// Папка данных сервера (для «О приложении»); в тестах не создаётся и не читается.
    static var dataDirectoryPath: String {
        if let override = ProcessInfo.processInfo.environment["BYOKDOCK_HOME"], !override.isEmpty {
            return override
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config", isDirectory: true)
            .appendingPathComponent("byokdock", isDirectory: true)
            .path
    }

    /// Файл хранилища в каталоге данных (в тестах путь задаёт BYOKDOCK_HOME).
    static var vaultFileURL: URL {
        URL(fileURLWithPath: dataDirectoryPath, isDirectory: true)
            .appendingPathComponent("vault.enc")
    }

    // MARK: Аргументы запуска

    /// Запуск без пароля: мастер-ключ 32 байта (base64url) хранится в Keychain
    /// (`byokdock-vault` / `master-key`), поэтому `serve` открывает vault сам.
    /// `--password-stdin` добавляется только для однократной миграции старого v1
    /// или аварийного парольного режима; пароль идёт только через stdin, не argv.
    static func serveArguments(port: Int, lan: Bool, vaultAuto: Bool = true, passwordStdin: Bool = false) -> [String] {
        var args = ["serve"]
        if vaultAuto { args.append("--vault-auto") }
        if passwordStdin { args.append("--password-stdin") }
        args.append("--port")
        args.append(String(port))
        if lan { args.append("--lan") }
        return args
    }

    // MARK: Порт и адреса

    static func validate(port: Int) -> Bool {
        validPortRange.contains(port)
    }

    static func parsePort(_ raw: String) -> Int? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.allSatisfy({ $0.isASCII && $0.isNumber }), let value = Int(trimmed) else {
            return nil
        }
        return validate(port: value) ? value : nil
    }

    static func loopbackBaseURL(port: Int) -> URL? {
        URL(string: "http://\(loopbackHost):\(port)/")
    }

    static func healthURL(port: Int) -> URL? {
        URL(string: "http://\(loopbackHost):\(port)/health")
    }

    // MARK: Правила для WKWebView

    /// По умолчанию — только loopback. LAN-адреса добавляются только при включённом LAN-режиме.
    static let defaultAllowedHosts: Set<String> = ["127.0.0.1", "localhost"]

    static func allowedWebHosts(lan: Bool, extraAddresses: [String] = ServerConfig.localIPv4Addresses()) -> Set<String> {
        var hosts = defaultAllowedHosts
        if lan {
            for address in extraAddresses where !address.isEmpty {
                hosts.insert(address.lowercased())
            }
        }
        return hosts
    }

    /// WKWebView может открывать только локальный HTTP-UI на текущем порту.
    static func isAllowedWebURL(_ url: URL, port: Int, allowedHosts: Set<String>) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" else { return false }
        guard let host = url.host?.lowercased(), allowedHosts.contains(host) else { return false }
        return (url.port ?? 80) == port
    }

    /// Локальный UI приложения: схема `byokdock://app/…` (тесты/схема) или
    /// локальный файл `index.html`/ресурсы внутри `Resources/app/public/`.
    static func isAllowedLocalUIURL(_ url: URL) -> Bool {
        if let scheme = url.scheme?.lowercased(), scheme == "byokdock" {
            return url.host?.lowercased() == "app"
        }
        if url.isFileURL, let publicDir = localUIPublicDirectory?.standardizedFileURL {
            let path = url.standardizedFileURL.path
            let base = publicDir.path.hasSuffix("/") ? publicDir.path : publicDir.path + "/"
            return path == publicDir.path || path.hasPrefix(base)
        }
        return false
    }

    // MARK: Проверка ресурсов бандла

    static func missingResources() -> [String] {
        let fm = FileManager.default
        guard let res = resourcesURL, let app = appDirectoryURL else {
            return ["Contents/Resources"]
        }
        let checks: [(String, String)] = [
            ("node", res.appendingPathComponent("node").path),
            ("app/bin/byokdock.mjs", app.appendingPathComponent("bin/byokdock.mjs").path),
            ("app/src/server.mjs", app.appendingPathComponent("src/server.mjs").path),
            ("app/src/cli.mjs", app.appendingPathComponent("src/cli.mjs").path),
            ("app/public/index.html", app.appendingPathComponent("public/index.html").path),
            ("app/public/ui.css", app.appendingPathComponent("public/ui.css").path),
            ("app/public/ui.js", app.appendingPathComponent("public/ui.js").path),
            ("app/package.json", app.appendingPathComponent("package.json").path),
        ]
        var missing: [String] = []
        for (label, path) in checks where !fm.fileExists(atPath: path) {
            missing.append(label)
        }
        if !fm.isExecutableFile(atPath: res.appendingPathComponent("node").path) {
            missing.append("node (не исполняемый)")
        }
        return missing
    }

    // MARK: Сетевые адреса машины (для LAN-предупреждения и allowlist)

    static func localIPv4Addresses() -> [String] {
        var result: [String] = []
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return [] }
        defer { freeifaddrs(first) }
        var pointer: UnsafeMutablePointer<ifaddrs>? = first
        while let current = pointer {
            defer { pointer = current.pointee.ifa_next }
            let flags = Int32(bitPattern: current.pointee.ifa_flags)
            guard let address = current.pointee.ifa_addr else { continue }
            guard address.pointee.sa_family == UInt8(AF_INET) else { continue }
            guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0 else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let length = socklen_t(address.pointee.sa_len)
            if getnameinfo(address, length, &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
                let value = String(cString: host)
                if !value.isEmpty, !value.hasPrefix("169.254."), !result.contains(value) {
                    result.append(value)
                }
            }
        }
        return result
    }
}
