import Foundation

// Self-тесты v0.6.0: JS-мост `byokdock`, локальная схема `byokdock://app`,
// офлайн-состояния статуса, валидация аргументов и отсутствие пароля в ответах.
// AppState/Keychain не создаются: мост тестируется с фейковым backend.

final class BridgeRecorder {
    var calls: [String] = []
    var password: String?
    var passwordKind: String?
    var savePassword: Bool?
    var lastPatch: BridgeSettingsPatch?
    var applyCount = 0
    var setModeValue: String?
    var apiCount = 0
    var lastRequest: BridgeAPIRequest?
    var logKind: String?
    var openBrowserCount = 0
    var integrationListCount = 0
    var integrationPreviewRequest: IntegrationRequest?
    var integrationApplyRequest: IntegrationRequest?
    var integrationRestoreID: String?
    var integrationStatusID: String?
}

@main
struct AppBridgeSelfTest {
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

    static func checkEqual(_ actual: String, _ expected: String, _ label: String) {
        check(actual == expected, "\(label): \(actual)\(actual == expected ? "" : " (ожидалось \(expected))")")
    }

    static func jsonString(_ value: Any) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value), let text = String(data: data, encoding: .utf8) else {
            return ""
        }
        return text
    }

    static func makeSnapshot(mode: String = "local", serverState: String = "stopped", message: String? = nil) -> [String: Any] {
        var server: [String: Any] = [
            "state": serverState,
            "port": 8787,
            "lan": false,
            "activeLan": false,
            "keychainSaved": false,
            "hasUnlockedPassword": false,
            "restartOnSettingsChange": false,
        ]
        if let message { server["message"] = message }
        return [
            "ok": true,
            "isApp": true,
            "mode": mode,
            "app": ["name": "BYOK Dock", "version": "0.7.0", "build": "7"],
            "server": server,
            "remote": [
                "state": "disconnected",
                "target": "alias не задан",
                "remotePort": 8787,
                "localPort": 0,
                "activeLocalPort": 0,
                "passwordSaved": false,
                "savePasswordToKeychain": true,
                "canStopRemoteServer": false,
            ],
        ]
    }

    static func makeBackend(_ recorder: BridgeRecorder, snapshot: [String: Any]) -> AppBridgeBackend {
        let settingsResponse: [String: Any] = [
            "ok": true,
            "settings": [
                "port": 8787,
                "lan": false,
                "mode": "local",
                "theme": "system",
                "accent": "neutral",
                "keychainSaved": false,
                "remoteKeychainSaved": false,
                "addresses": [],
                "dataDir": "/tmp/byokdock-test-config",
                "version": "0.7.0",
                "bundleVersion": "7",
                "remote": ["profile": [:], "target": "alias не задан", "savePasswordToKeychain": true],
            ],
            "status": snapshot,
        ]
        return AppBridgeBackend(
            status: {
                recorder.calls.append("status")
                return snapshot
            },
            start: {
                recorder.calls.append("start")
                return snapshot
            },
            stop: {
                recorder.calls.append("stop")
                return snapshot
            },
            restart: {
                recorder.calls.append("restart")
                return snapshot
            },
            submitPassword: { kind, password, save in
                recorder.calls.append("password:\(kind)")
                recorder.passwordKind = kind
                recorder.password = password
                recorder.savePassword = save
                return snapshot
            },
            forgetPassword: { kind in
                recorder.calls.append("forget:\(kind)")
                return snapshot
            },
            settingsGet: {
                recorder.calls.append("settings.get")
                return settingsResponse
            },
            applySettings: { patch in
                recorder.calls.append("settings.set")
                recorder.applyCount += 1
                recorder.lastPatch = patch
                return ["ok": true, "settings": settingsResponse["settings"] as Any, "status": snapshot, "restarting": false]
            },
            setMode: { mode in
                recorder.calls.append("mode.set")
                recorder.setModeValue = mode
                return snapshot
            },
            remoteCheck: {
                recorder.calls.append("remote.check")
                return snapshot
            },
            remoteConnect: {
                recorder.calls.append("remote.connect")
                return snapshot
            },
            remoteDisconnect: {
                recorder.calls.append("remote.disconnect")
                return snapshot
            },
            remoteStop: {
                recorder.calls.append("remote.stop")
                return snapshot
            },
            remoteRestartTunnel: {
                recorder.calls.append("remote.restart")
                return snapshot
            },
            apiRequest: { request in
                recorder.calls.append("api.request")
                recorder.apiCount += 1
                recorder.lastRequest = request
                if request.path == "/api/offline" {
                    return ["ok": true, "status": 0, "offline": true, "error": "Сервер остановлен. Запустите сервер."]
                }
                return ["ok": true, "status": 200, "body": "{\"ok\":true}", "contentType": "application/json"]
            },
            integrationsList: {
                recorder.calls.append("integrations.list")
                recorder.integrationListCount += 1
                return ["ok": true, "integrations": [["id": "opencode", "state": "notConnected"]]]
            },
            integrationsPreview: { request in
                recorder.calls.append("integrations.preview")
                recorder.integrationPreviewRequest = request
                return ["ok": true, "id": request.id, "supported": true, "changed": true, "files": [], "warnings": []]
            },
            integrationsApply: { request in
                recorder.calls.append("integrations.apply")
                recorder.integrationApplyRequest = request
                return ["ok": true, "id": request.id, "changed": true, "state": "restartRequired", "files": [], "backups": [], "warnings": []]
            },
            integrationsRestore: { id in
                recorder.calls.append("integrations.restore")
                recorder.integrationRestoreID = id
                return ["ok": true, "id": id, "changed": true, "restored": [], "warnings": []]
            },
            integrationsStatus: { id in
                recorder.calls.append("integrations.status")
                recorder.integrationStatusID = id
                return ["ok": true, "id": id, "state": "connected"]
            },
            openBrowser: {
                recorder.calls.append("open.browser")
                recorder.openBrowserCount += 1
                return ["ok": true]
            },
            logs: { kind in
                recorder.calls.append("logs:\(kind)")
                recorder.logKind = kind
                return ["ok": true, "lines": "line 1\nline 2"]
            },
            deviceCommand: { request in
                recorder.calls.append("device.\(request.command)")
                return ["ok": true, "device": ["name": "Test"], "team": NSNull()]
            }
        )
    }

    @MainActor
    static func main() async {
        print("AppBridge / LocalUIScheme self-test")
        testLocalUIScheme()
        testBridgePolicy()
        testSettingsParser()
        testTrustedOrigin()
        testStateMapping()
        await testBridgeCommands()

        print("Итого: PASS=\(passCount) FAIL=\(failCount)")
        if failCount > 0 {
            exit(1)
        }
    }

    // MARK: - Локальная схема

    static func testLocalUIScheme() {
        print("LocalUIScheme")
        checkEqual(LocalUIScheme.scheme, "byokdock", "схема")
        checkEqual(LocalUIScheme.host, "app", "host")
        checkEqual(LocalUIScheme.entryURL.absoluteString, "byokdock://app/index.html", "entryURL")
        check(LocalUIScheme.resolve(path: "/")?.fileName == "index.html", "/ → index.html")
        check(LocalUIScheme.resolve(path: "/index.html")?.fileName == "index.html", "/index.html")
        check(LocalUIScheme.resolve(path: "/ui.css")?.mimeType.hasPrefix("text/css") == true, "/ui.css MIME text/css")
        check(LocalUIScheme.resolve(path: "/ui.js")?.mimeType.contains("javascript") == true, "/ui.js MIME javascript")
        check(LocalUIScheme.resolve(path: "/ui.js")?.mimeType == "text/javascript; charset=utf-8", "MIME с charset")

        let rejected = [
            "/../package.json",
            "/%2e%2e/package.json",
            "/..%2fpackage.json",
            "/public/index.html",
            "/public/../src/server.mjs",
            "/src/server.mjs",
            "/package.json",
            "/favicon.ico",
            "/ui.js/../../src/server.mjs",
            "/ui.css/",
            "/index.html\0",
            "/index.html/",
            "\\index.html",
            "",
        ]
        for path in rejected {
            check(LocalUIScheme.resolve(path: path) == nil, "404 для \(path.debugDescription)")
        }
        check(LocalUIScheme.resolve(path: "/index%2ehtml")?.fileName == "index.html", "index.html после percent-decode")
        check(LocalUIScheme.resolve(path: "/%2e%2e/index.html") == nil, "percent-encoded .. запрещён")

        check(LocalUIScheme.isAppURL(URL(string: "byokdock://app/index.html")!), "byokdock://app разрешён")
        check(LocalUIScheme.isAppURL(URL(string: "byokdock://app/ui.js")!), "byokdock://app/ui.js разрешён")
        check(!LocalUIScheme.isAppURL(URL(string: "byokdock://evil/index.html")!), "другой host запрещён")
        check(!LocalUIScheme.isAppURL(URL(string: "http://127.0.0.1:8787/")!), "http loopback не является UI-схемой")
        check(!LocalUIScheme.isAppURL(URL(string: "file:///etc/passwd")!), "file:// запрещён")
        check(!LocalUIScheme.isAppURL(URL(string: "https://example.com/")!), "https запрещён")

        let publicDir = URL(fileURLWithPath: "/tmp/byokdock-public-test", isDirectory: true)
        let resource = LocalUIResource(fileName: "ui.js", mimeType: "text/javascript; charset=utf-8")
        checkEqual(LocalUIScheme.fileURL(for: resource, publicDirectory: publicDir)?.path ?? "", "/tmp/byokdock-public-test/ui.js", "fileURL внутри public")
        let traversal = LocalUIResource(fileName: "../package.json", mimeType: "text/plain")
        check(LocalUIScheme.fileURL(for: traversal, publicDirectory: publicDir) == nil, "fileURL не выпускает за public")
        check(LocalUIScheme.contentSecurityPolicy.contains("default-src 'self'"), "CSP default-src 'self'")
        check(LocalUIScheme.contentSecurityPolicy.contains("connect-src 'self'"), "CSP connect-src 'self'")
        check(!LocalUIScheme.contentSecurityPolicy.contains("*"), "CSP без *")
        check(!LocalUIScheme.contentSecurityPolicy.contains("unsafe-inline"), "CSP без unsafe-inline")
    }

    // MARK: - Политика моста

    static func testBridgePolicy() {
        print("BridgePolicy")
        let allowed = [
            "/api/summary",
            "/api/providers",
            "/api/providers/commandcode",
            "/api/models",
            "/api/settings",
            "/api/hermes/preview",
            "/api/hermes/preview?prune=1",
            "/health",
        ]
        for path in allowed {
            check(BridgePolicy.validateAPIPath(path) == nil, "разрешён путь \(path)")
        }
        let denied = [
            "",
            "api/summary",
            "/api/../etc/passwd",
            "/api/%2e%2e/etc",
            "/api/%2E%2E/etc",
            "/api/..%2fsummary",
            "/api/%2fsummary",
            "/api/%5csummary",
            "/api/summary%00",
            "/api/summary#frag",
            "/api//summary",
            "/api/summary with space",
            "/api/summary\nX",
            "/v1/models",
            "/p/test/v1/models",
            "/etc/passwd",
            "http://127.0.0.1:8787/api/summary",
            "/api\\summary",
            "/" + String(repeating: "a", count: 2100),
        ]
        for path in denied {
            check(BridgePolicy.validateAPIPath(path) != nil, "запрещён путь \(path.debugDescription)")
        }

        check((try? BridgePolicy.normalizedMethod(nil)) == "GET", "метод по умолчанию GET")
        check((try? BridgePolicy.normalizedMethod("get")) == "GET", "метод нормализуется в верхний регистр")
        check((try? BridgePolicy.normalizedMethod("POST")) == "POST", "POST разрешён")
        check((try? BridgePolicy.normalizedMethod("DELETE")) == "DELETE", "DELETE разрешён")
        check((try? BridgePolicy.normalizedMethod("PUT")) == nil, "PUT запрещён")
        check((try? BridgePolicy.normalizedMethod("TRACE")) == nil, "TRACE запрещён")
        check((try? BridgePolicy.normalizedMethod(42)) == nil, "числовой метод запрещён")

        checkEqual(BridgePolicy.apiURL(port: 8787, path: "/api/summary")?.absoluteString ?? "", "http://127.0.0.1:8787/api/summary", "apiURL loopback")
        check(BridgePolicy.apiURL(port: 0, path: "/api/summary") == nil, "apiURL: порт 0 запрещён")
        check(BridgePolicy.apiURL(port: 8787, path: "/api/../x") == nil, "apiURL: плохой путь запрещён")
    }

    // MARK: - Разбор settings.set

    static func testSettingsParser() {
        print("BridgeSettingsParser")
        do {
            let patch = try BridgeSettingsParser.parse(["port": 9000, "lan": true, "remoteSavePassword": false, "theme": "dark", "accent": "blue"])
            check(patch.port == 9000, "port 9000")
            check(patch.lan == true, "lan true")
            check(patch.remoteSavePassword == false, "remoteSavePassword false")
            checkEqual(patch.theme ?? "", "dark", "theme dark")
            checkEqual(patch.accent ?? "", "blue", "accent blue")
            check(!patch.isEmpty, "patch не пустой")
        } catch {
            check(false, "валидный patch разобран: \(error)")
        }

        let invalidPorts: [Any] = [0, 70000, -1, "9000", true, 1.5]
        for value in invalidPorts {
            do {
                _ = try BridgeSettingsParser.parse(["port": value])
                check(false, "неверный порт отклонён: \(value)")
            } catch {
                check(true, "неверный порт отклонён: \(value)")
            }
        }
        do {
            _ = try BridgeSettingsParser.parse(["lan": "yes"])
            check(false, "lan не bool отклонён")
        } catch {
            check(true, "lan не bool отклонён")
        }
        do {
            _ = try BridgeSettingsParser.parse(["theme": "neon"])
            check(false, "неизвестная тема отклонена")
        } catch {
            check(true, "неизвестная тема отклонена")
        }
        do {
            _ = try BridgeSettingsParser.parse(["accent": "red"])
            check(false, "неизвестный акцент отклонён")
        } catch {
            check(true, "неизвестный акцент отклонён")
        }
        do {
            let empty = try BridgeSettingsParser.parse([:])
            check(empty.isEmpty, "пустой patch распознан")
        } catch {
            check(false, "пустой patch не бросает")
        }

        let manual: [String: Any] = [
            "mode": "manual",
            "host": "example.com",
            "port": 2222,
            "user": "alice",
            "identityFile": "~/.ssh/id_ed25519",
            "remotePort": 8788,
            "command": "/usr/local/bin/byokdock",
            "localPort": 18787,
        ]
        if let patch = try? BridgeSettingsParser.parse(["remoteProfile": manual]), let profile = patch.remoteProfile {
            check(profile.mode == .manual, "профиль: manual")
            checkEqual(profile.host, "example.com", "профиль: host")
            check(profile.port == 2222, "профиль: порт SSH")
            checkEqual(profile.user, "alice", "профиль: user")
            checkEqual(profile.identityFile, "~/.ssh/id_ed25519", "профиль: identityFile")
            check(profile.remotePort == 8788, "профиль: remotePort")
            checkEqual(profile.command, "/usr/local/bin/byokdock", "профиль: command")
            check(profile.localPort == 18787, "профиль: localPort")
            checkEqual(profile.displayTarget, "alice@example.com:2222", "профиль: displayTarget")
        } else {
            check(false, "manual-профиль разобран")
        }
        if let patch = try? BridgeSettingsParser.parse(["remoteProfile": ["mode": "sshConfigAlias", "alias": "prod-server"]]), let profile = patch.remoteProfile {
            checkEqual(profile.alias, "prod-server", "alias-профиль: alias")
            check(profile.port == 22 && profile.remotePort == 8787 && profile.command == "byokdock", "alias-профиль: значения по умолчанию")
        } else {
            check(false, "alias-профиль разобран")
        }
        do {
            _ = try BridgeSettingsParser.parse(["remoteProfile": ["mode": "sshConfigAlias", "alias": "bad host"]])
            check(false, "alias с пробелом отклонён")
        } catch {
            check(true, "alias с пробелом отклонён")
        }
        do {
            _ = try BridgeSettingsParser.parse(["remoteProfile": ["mode": "unknown"]])
            check(false, "неизвестный режим SSH отклонён")
        } catch {
            check(true, "неизвестный режим SSH отклонён")
        }
        do {
            _ = try BridgeSettingsParser.parse(["remoteProfile": "alias"])
            check(false, "профиль не объект отклонён")
        } catch {
            check(true, "профиль не объект отклонён")
        }
    }

    static func testTrustedOrigin() {
        print("AppBridge origin")
        check(AppBridge.isTrusted(originProtocol: "byokdock", originHost: "app"), "byokdock://app доверенный")
        check(AppBridge.isTrusted(originProtocol: "BYOKDOCK", originHost: "APP"), "регистр не важен")
        check(!AppBridge.isTrusted(originProtocol: "byokdock", originHost: "evil"), "чужой host недоверенный")
        check(!AppBridge.isTrusted(originProtocol: "http", originHost: "127.0.0.1"), "http origin недоверенный")
        check(!AppBridge.isTrusted(originProtocol: "https", originHost: "app"), "https origin недоверенный")
        check(!AppBridge.isTrusted(originProtocol: "file", originHost: ""), "file origin без URL недоверенный")
        let publicDir = URL(fileURLWithPath: "/tmp/byokdock-ui-public-test", isDirectory: true)
        check(AppBridge.isTrusted(originProtocol: "file", originHost: "", fileURL: URL(fileURLWithPath: "/tmp/byokdock-ui-public-test/index.html"), localUIPublicDirectory: publicDir), "file index.html внутри public доверенный")
        check(!AppBridge.isTrusted(originProtocol: "file", originHost: "", fileURL: URL(fileURLWithPath: "/tmp/byokdock-ui-public-test/ui.js"), localUIPublicDirectory: publicDir), "file другой файл в public недоверенный")
        check(!AppBridge.isTrusted(originProtocol: "file", originHost: "", fileURL: URL(fileURLWithPath: "/etc/passwd"), localUIPublicDirectory: publicDir), "file вне public недоверенный")
        check(!AppBridge.isTrusted(originProtocol: "file", originHost: "", fileURL: URL(fileURLWithPath: "/tmp/byokdock-ui-public-test/../index.html"), localUIPublicDirectory: publicDir), "file traversal недоверенный")
        check(!AppBridge.isTrusted(originProtocol: "file", originHost: "", fileURL: URL(fileURLWithPath: "/tmp/byokdock-ui-public-test/index.html"), localUIPublicDirectory: nil), "file без настроенного public недоверенный")
    }

    static func testStateMapping() {
        print("BridgeSnapshots: состояния/офлайн")
        checkEqual(BridgeSnapshots.serverStateName(.stopped), "stopped", "local stopped")
        checkEqual(BridgeSnapshots.serverStateName(.needsPassword(message: nil)), "needsPassword", "local needsPassword")
        checkEqual(BridgeSnapshots.serverStateName(.starting), "starting", "local starting")
        checkEqual(BridgeSnapshots.serverStateName(.running), "running", "local running")
        checkEqual(BridgeSnapshots.serverStateName(.stopping), "stopping", "local stopping")
        checkEqual(BridgeSnapshots.serverStateName(.error("x")), "error", "local error")
        checkEqual(BridgeSnapshots.serverStateMessage(.needsPassword(message: "Неверный пароль")) ?? "", "Неверный пароль", "local needsPassword message")
        checkEqual(BridgeSnapshots.serverStateMessage(.error("Порт занят")) ?? "", "Порт занят", "local error message")
        check(BridgeSnapshots.serverStateMessage(.running) == nil, "running без message")
        checkEqual(BridgeSnapshots.remoteStateName(.disconnected), "disconnected", "remote disconnected")
        checkEqual(BridgeSnapshots.remoteStateName(.needsPassword(message: nil)), "needsPassword", "remote needsPassword")
        checkEqual(BridgeSnapshots.remoteStateName(.checking), "checking", "remote checking")
        checkEqual(BridgeSnapshots.remoteStateName(.startingRemote), "startingRemote", "remote startingRemote")
        checkEqual(BridgeSnapshots.remoteStateName(.tunneling), "tunneling", "remote tunneling")
        checkEqual(BridgeSnapshots.remoteStateName(.connected), "connected", "remote connected")
        checkEqual(BridgeSnapshots.remoteStateName(.error("x")), "error", "remote error")
        checkEqual(BridgeSnapshots.remoteStateMessage(.needsPassword(message: "Нужен пароль")) ?? "", "Нужен пароль", "remote needsPassword message")
        checkEqual(BridgeSnapshots.remoteStateMessage(.error("SSH упал")) ?? "", "SSH упал", "remote error message")
        if case .success(let up) = RemoteServerController.CheckOutcome.success(healthUp: true) {
            let dict = BridgeSnapshots.remoteCheckOutcome(.success(healthUp: up))
            check(dict["ok"] as? Bool == true && dict["healthUp"] as? Bool == true, "checkOutcome success")
        }
        if case .failure(let message) = RemoteServerController.CheckOutcome.failure("нет byokdock") {
            let dict = BridgeSnapshots.remoteCheckOutcome(.failure(message))
            check(dict["ok"] as? Bool == false && (dict["message"] as? String) == "нет byokdock", "checkOutcome failure")
        }
    }

    // MARK: - Команды моста

    @MainActor
    static func testBridgeCommands() async {
        print("AppBridge commands")
        let recorder = BridgeRecorder()
        let snapshot = makeSnapshot()
        let bridge = AppBridge(backend: makeBackend(recorder, snapshot: snapshot))

        let status = await bridge.handle(payload: ["command": "status"])
        check(status["ok"] as? Bool == true, "status: ok")
        check(status["isApp"] as? Bool == true, "status: isApp")
        checkEqual(status["mode"] as? String ?? "", "local", "status: mode")
        check(recorder.calls.contains("status"), "status вызван")

        _ = await bridge.handle(payload: ["command": "server.start"])
        _ = await bridge.handle(payload: ["command": "server.stop"])
        _ = await bridge.handle(payload: ["command": "server.restart"])
        check(recorder.calls.contains("start") && recorder.calls.contains("stop") && recorder.calls.contains("restart"), "server.start/stop/restart")

        let settings = await bridge.handle(payload: ["command": "settings.get"])
        check(settings["ok"] as? Bool == true, "settings.get: ok")
        check((settings["settings"] as? [String: Any])?["port"] as? Int == 8787, "settings.get: port")

        let setReply = await bridge.handle(payload: ["command": "settings.set", "port": 9000, "lan": true])
        check(setReply["ok"] as? Bool == true, "settings.set: ok")
        check(recorder.applyCount == 1, "settings.set вызвал backend")
        check(recorder.lastPatch?.port == 9000, "settings.set: port 9000")
        check(recorder.lastPatch?.lan == true, "settings.set: lan true")

        let badSet = await bridge.handle(payload: ["command": "settings.set", "port": 70000])
        check(badSet["ok"] as? Bool == false, "settings.set: неверный порт отклонён")
        check(recorder.applyCount == 1, "settings.set: backend не вызван при ошибке")

        let emptySet = await bridge.handle(payload: ["command": "settings.set"])
        check(emptySet["ok"] as? Bool == false, "settings.set: пустой запрос отклонён")

        let profileReply = await bridge.handle(payload: [
            "command": "settings.set",
            "remoteProfile": ["mode": "sshConfigAlias", "alias": "prod-server"],
        ])
        check(profileReply["ok"] as? Bool == true, "settings.set: профиль SSH сохранён")
        checkEqual(recorder.lastPatch?.remoteProfile?.alias ?? "", "prod-server", "settings.set: alias")
        let badProfile = await bridge.handle(payload: [
            "command": "settings.set",
            "remoteProfile": ["mode": "sshConfigAlias", "alias": ""],
        ])
        check(badProfile["ok"] as? Bool == false, "settings.set: пустой alias отклонён")

        let modeReply = await bridge.handle(payload: ["command": "mode.set", "mode": "remote"])
        check(modeReply["ok"] as? Bool == true && recorder.setModeValue == "remote", "mode.set: remote")
        let badMode = await bridge.handle(payload: ["command": "mode.set", "mode": "cloud"])
        check(badMode["ok"] as? Bool == false, "mode.set: неизвестный режим отклонён")

        for command in ["remote.check", "remote.connect", "remote.disconnect", "remote.stop", "remote.restart"] {
            _ = await bridge.handle(payload: ["command": command])
        }
        check(recorder.calls.contains("remote.check") && recorder.calls.contains("remote.connect") && recorder.calls.contains("remote.disconnect") && recorder.calls.contains("remote.stop") && recorder.calls.contains("remote.restart"), "remote.check/connect/disconnect/stop/restart")

        _ = await bridge.handle(payload: ["command": "open.browser"])
        check(recorder.openBrowserCount == 1, "open.browser")
        let logs = await bridge.handle(payload: ["command": "log.get", "kind": "remote"])
        check(logs["ok"] as? Bool == true && (logs["lines"] as? String)?.contains("line 1") == true && recorder.logKind == "remote", "log.get: remote")
        let badLogs = await bridge.handle(payload: ["command": "log.get", "kind": "system"])
        check(badLogs["ok"] as? Bool == false, "log.get: неизвестный журнал отклонён")

        // Пароль: уходит в backend, но не возвращается в ответе.
        let secret = "vault-secret-pass-42"
        let passwordReply = await bridge.handle(payload: ["command": "password.submit", "kind": "local", "password": secret])
        check(passwordReply["ok"] as? Bool == true, "password.submit: ok")
        check(recorder.password == secret && recorder.passwordKind == "local", "password.submit: пароль дошёл до backend")
        check(!jsonString(passwordReply).contains(secret), "password.submit: пароль не возвращается в JSON")
        check(!String(describing: passwordReply).contains(secret), "password.submit: пароль не возвращается в ответе")
        let badEmpty = await bridge.handle(payload: ["command": "password.submit", "kind": "local", "password": ""])
        check(badEmpty["ok"] as? Bool == false, "password.submit: пустой пароль отклонён")
        let badNewline = await bridge.handle(payload: ["command": "password.submit", "kind": "local", "password": "a\nb"])
        check(badNewline["ok"] as? Bool == false, "password.submit: перевод строки отклонён")
        let badKind = await bridge.handle(payload: ["command": "password.submit", "kind": "other", "password": secret])
        check(badKind["ok"] as? Bool == false, "password.submit: неизвестный kind отклонён")
        let remoteReply = await bridge.handle(payload: ["command": "password.submit", "kind": "remote", "password": secret, "savePassword": false])
        check(remoteReply["ok"] as? Bool == true && recorder.passwordKind == "remote" && recorder.savePassword == false, "password.submit: remote + savePassword")
        check(!jsonString(remoteReply).contains(secret), "password.submit remote: пароль не возвращается")
        _ = await bridge.handle(payload: ["command": "password.forget", "kind": "local"])
        _ = await bridge.handle(payload: ["command": "password.forget", "kind": "remote"])
        check(recorder.calls.contains("forget:local") && recorder.calls.contains("forget:remote"), "password.forget: local/remote")
        let badForget = await bridge.handle(payload: ["command": "password.forget", "kind": "other"])
        check(badForget["ok"] as? Bool == false, "password.forget: неизвестный kind отклонён")

        // Прокси API.
        let apiReply = await bridge.handle(payload: [
            "command": "api.request",
            "path": "/api/summary",
            "method": "POST",
            "token": "byokdock_test_token",
            "body": ["modelDisplayMode": "prefix"],
        ])
        check(apiReply["ok"] as? Bool == true && apiReply["status"] as? Int == 200, "api.request: ответ 200")
        checkEqual(recorder.lastRequest?.method ?? "", "POST", "api.request: метод POST")
        checkEqual(recorder.lastRequest?.path ?? "", "/api/summary", "api.request: путь")
        checkEqual(recorder.lastRequest?.token ?? "", "byokdock_test_token", "api.request: токен передан")
        check(recorder.lastRequest?.body != nil, "api.request: тело передано")
        check(!jsonString(apiReply).contains("byokdock_test_token"), "api.request: токен не возвращается")

        let defaultMethod = await bridge.handle(payload: ["command": "api.request", "path": "/health"])
        check(defaultMethod["ok"] as? Bool == true && recorder.lastRequest?.method == "GET" && recorder.lastRequest?.token == nil, "api.request: /health без токена, GET по умолчанию")

        let offline = await bridge.handle(payload: ["command": "api.request", "path": "/api/offline"])
        check(offline["ok"] as? Bool == true && offline["offline"] as? Bool == true && offline["status"] as? Int == 0, "api.request: offline-состояние проброшено")
        check((offline["error"] as? String)?.contains("Сервер остановлен") == true, "api.request: offline текст ошибки")

        let apiBefore = recorder.apiCount
        let badPaths: [[String: Any]] = [
            ["command": "api.request", "path": "/api/../etc/passwd"],
            ["command": "api.request", "path": "/api/%2e%2e/etc"],
            ["command": "api.request", "path": "/v1/models"],
            ["command": "api.request", "path": "/api/summary", "method": "PUT"],
            ["command": "api.request", "path": "/api/summary", "body": "not-an-object"],
            ["command": "api.request"],
        ]
        for payload in badPaths {
            let reply = await bridge.handle(payload: payload)
            check(reply["ok"] as? Bool == false, "api.request: отклонён \(payload["path"] ?? "без пути")")
        }
        check(recorder.apiCount == apiBefore, "api.request: backend не вызван для плохих запросов")

        // Интеграции: allowlist, валидация, ключ не возвращается.
        let listReply = await bridge.handle(payload: ["command": "integrations.list"])
        check(listReply["ok"] as? Bool == true && recorder.integrationListCount == 1, "integrations.list вызван")
        let previewReply = await bridge.handle(payload: [
            "command": "integrations.preview",
            "id": "opencode",
            "alias": "mock",
            "model": "mock/model-one",
            "apiKey": "byokdock_test_key_1234567890abcdef",
            "port": 8787,
        ])
        check(previewReply["ok"] as? Bool == true && recorder.integrationPreviewRequest?.id == "opencode", "integrations.preview разобран")
        checkEqual(recorder.integrationPreviewRequest?.model ?? "", "mock/model-one", "integrations.preview: model")
        check(recorder.integrationPreviewRequest?.port == 8787, "integrations.preview: порт")
        check(!jsonString(previewReply).contains("byokdock_test_key_1234567890abcdef"), "integrations.preview: ключ не в ответе")
        let applyReply = await bridge.handle(payload: [
            "command": "integrations.apply",
            "id": "aider",
            "alias": "mock",
            "model": "mock/model-two",
            "apiKey": "byokdock_test_key_1234567890abcdef",
            "port": 9000,
        ])
        check(applyReply["ok"] as? Bool == true && recorder.integrationApplyRequest?.id == "aider" && recorder.integrationApplyRequest?.port == 9000, "integrations.apply разобран")
        let restoreReply = await bridge.handle(payload: ["command": "integrations.restore", "id": "kilo"])
        check(restoreReply["ok"] as? Bool == true && recorder.integrationRestoreID == "kilo", "integrations.restore: id")
        let statusReply = await bridge.handle(payload: ["command": "integrations.status", "id": "cline"])
        check(statusReply["ok"] as? Bool == true && recorder.integrationStatusID == "cline", "integrations.status: id")
        let beforeIntegrations = recorder.calls.filter { $0.hasPrefix("integrations.") }.count
        let badIntegrationPayloads: [[String: Any]] = [
            ["command": "integrations.apply", "id": "copycard", "alias": "mock", "model": "mock/model", "apiKey": "byokdock_test_key_1234567890abcdef"],
            ["command": "integrations.apply", "id": "opencode", "alias": "mock", "model": "mock/model"],
            ["command": "integrations.apply", "id": "opencode", "alias": "mock", "model": "mock/model", "apiKey": 42],
            ["command": "integrations.apply", "id": "opencode", "alias": "mock", "model": "mock/model", "apiKey": "byokdock_test_key_1234567890abcdef", "port": 70000],
            ["command": "integrations.preview", "id": "hermes", "alias": "mock", "model": "mock/model", "apiKey": "byokdock_test_key_1234567890abcdef"],
            ["command": "integrations.restore", "id": "../evil"],
            ["command": "integrations.status", "id": "unknown"],
            ["command": "integrations.status"],
        ]
        for payload in badIntegrationPayloads {
            let reply = await bridge.handle(payload: payload)
            check(reply["ok"] as? Bool == false, "integrations: отклонён \(payload["command"] ?? "") id=\(payload["id"] ?? "—")")
        }
        check(recorder.calls.filter { $0.hasPrefix("integrations.") }.count == beforeIntegrations, "integrations: backend не вызван для плохих запросов")
        let badApply = await bridge.handle(payload: ["command": "integrations.apply", "id": "opencode", "alias": "mock", "model": "mock/model", "apiKey": "byokdock_test_key_1234567890abcdef", "port": 70000])
        check(!jsonString(badApply).contains("byokdock_test_key_1234567890abcdef"), "integrations: ошибка не содержит ключ")

        let unknown = await bridge.handle(payload: ["command": "shell.exec", "cmd": "rm -rf /"])
        check(unknown["ok"] as? Bool == false, "неизвестная команда отклонена")
        let missing = await bridge.handle(payload: [:])
        check(missing["ok"] as? Bool == false, "пустой payload отклонён")

        // Офлайн-снимки: needsPassword/error текст доходит до UI без потерь.
        let recorder2 = BridgeRecorder()
        let needs = makeSnapshot(serverState: "needsPassword", message: "Неверный пароль хранилища. Попробуйте снова.")
        let bridge2 = AppBridge(backend: makeBackend(recorder2, snapshot: needs))
        let needsReply = await bridge2.handle(payload: ["command": "status"])
        let server = needsReply["server"] as? [String: Any]
        checkEqual(server?["state"] as? String ?? "", "needsPassword", "offline: needsPassword state")
        checkEqual(server?["message"] as? String ?? "", "Неверный пароль хранилища. Попробуйте снова.", "offline: needsPassword message")
        let recorder3 = BridgeRecorder()
        let errorSnapshot = makeSnapshot(serverState: "error", message: "Порт 8787 уже занят.")
        let bridge3 = AppBridge(backend: makeBackend(recorder3, snapshot: errorSnapshot))
        let errorReply = await bridge3.handle(payload: ["command": "status"])
        let errorServer = errorReply["server"] as? [String: Any]
        checkEqual(errorServer?["state"] as? String ?? "", "error", "offline: error state")
        checkEqual(errorServer?["message"] as? String ?? "", "Порт 8787 уже занят.", "offline: error message")
    }
}
