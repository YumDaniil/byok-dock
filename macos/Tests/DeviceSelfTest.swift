import Foundation

// Self-тесты v0.9.0: белый список и валидация команд устройств в JS-мосте,
// QR-код спаривания (CoreImage), маршрутизация device.* / team.* / remote.*
// в AppBridge. Сеть и реальный runtime не используются: backend — фейковый.

final class DeviceBridgeRecorder {
    var requests: [BridgeDeviceRequest] = []
    var calls: [String] = []
}

@main
struct DeviceSelfTest {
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

    static func makeBackend(_ recorder: DeviceBridgeRecorder) -> AppBridgeBackend {
        let reply: [String: Any] = ["ok": true]
        return AppBridgeBackend(
            status: { reply },
            start: { reply },
            stop: { reply },
            restart: { reply },
            submitPassword: { _, _, _ in reply },
            forgetPassword: { _ in reply },
            settingsGet: { reply },
            applySettings: { _ in reply },
            setMode: { _ in reply },
            remoteCheck: { reply },
            remoteConnect: { reply },
            remoteDisconnect: { reply },
            remoteStop: { reply },
            remoteRestartTunnel: { reply },
            apiRequest: { _ in reply },
            integrationsList: { reply },
            integrationsPreview: { _ in reply },
            integrationsApply: { _ in reply },
            integrationsRestore: { _ in reply },
            integrationsStatus: { _ in reply },
            openBrowser: { reply },
            logs: { _ in reply },
            deviceCommand: { request in
                recorder.requests.append(request)
                recorder.calls.append(request.command)
                return ["ok": true, "echo": request.command]
            }
        )
    }

    @MainActor
    static func main() async {
        print("Device (LAN) self-test")
        testAllowlist()
        testValidParsing()
        testInvalidParsing()
        testQR()
        await testBridgeRouting()
        print("Итого: PASS=\(passCount) FAIL=\(failCount)")
        if failCount > 0 { exit(1) }
    }

    static let deviceId = "dev_0123456789abcdef"

    static func testAllowlist() {
        print("BridgeDeviceParser allowlist")
        let required = [
            "device.status", "device.name.set", "device.control.set", "device.control.code",
            "device.discover", "device.pair", "device.pair.confirm", "device.pair.reject",
            "team.create", "team.activate", "team.rename", "team.role.set", "team.permission.set",
            "team.owner.transfer", "team.group.create", "team.group.update", "team.group.delete", "device.revoke",
            "remote.status", "remote.start", "remote.stop", "remote.restart", "remote.open",
            "keys.create", "keys.personal.set", "keys.personal.revoke", "keys.reveal", "keys.list",
            "keys.receive", "keys.settings.set",
            "keys.outside.create", "keys.outside.set", "keys.outside.reveal", "keys.outside.list", "keys.outside.revoke",
            "vote.start", "vote.cast", "vote.settings.set", "sync.now", "sync.resolve",
        ]
        for command in required {
            check(BridgeDeviceParser.allowedCommands.contains(command), "в allowlist: \(command)")
        }
        check(BridgeDeviceParser.allowedCommands.count == required.count, "allowlist без лишних команд")
        check(!BridgeDeviceParser.allowedCommands.contains("vault.setPassword"), "vault.setPassword недоступен из JS-моста")
        check(BridgeDeviceParser.timeout(for: "device.pair") == 180, "таймаут спаривания 180с")
        check(BridgeDeviceParser.timeout(for: "remote.start") == 75, "таймаут запуска 75с")
        check(BridgeDeviceParser.timeout(for: "sync.now") == 120, "таймаут синхронизации 120с")
        check(BridgeDeviceParser.timeout(for: "device.status") == 25, "обычный таймаут 25с")
        check(BridgeDeviceParser.validPermissions.count == 9, "9 прав v0.13")
    }

    static func testValidParsing() {
        print("BridgeDeviceParser valid")
        let validPayloads: [[String: Any]] = [
            ["command": "device.status"],
            ["command": "device.name.set", "name": "Домашний сервер"],
            ["command": "device.control.set", "enabled": true],
            ["command": "device.control.code"],
            ["command": "device.discover"],
            ["command": "device.discover", "timeoutMs": 2000],
            ["command": "device.pair", "host": "192.168.1.10", "port": 8788, "code": "123456"],
            ["command": "device.pair", "host": "192.168.1.10", "port": 8788, "code": "012345", "role": "remote"],
            ["command": "device.pair.confirm", "requestId": "pairreq_abcdef01", "accept": true],
            ["command": "device.pair.reject", "requestId": "pairreq_abcdef01"],
            ["command": "team.create", "label": "связка", "name": "Дом"],
            ["command": "team.create", "label": "команда", "name": "Студия"],
            ["command": "team.activate", "teamId": "team_0123456789abcdef"],
            ["command": "team.rename", "teamId": "team_0123456789abcdef", "name": "Офис"],
            ["command": "team.rename", "name": "Офис"],
            ["command": "team.role.set", "deviceId": deviceId, "role": "remote"],
            ["command": "team.permission.set", "deviceId": deviceId, "permission": "keys.view", "enabled": true],
            ["command": "team.owner.transfer", "deviceId": deviceId],
            ["command": "device.revoke", "deviceId": deviceId],
            ["command": "team.group.create", "name": "Группа", "devices": [deviceId], "accounts": ["acc_0123456789abcdef"]],
            ["command": "team.group.update", "groupId": "grp_0123456789abcdef", "name": "Новое"],
            ["command": "team.group.delete", "groupId": "grp_0123456789abcdef"],
            ["command": "remote.status"],
            ["command": "remote.start"],
            ["command": "remote.stop"],
            ["command": "remote.restart"],
            ["command": "remote.open"],
            ["command": "keys.create", "type": "team", "label": "Общий"],
            ["command": "keys.create", "type": "personal", "deviceId": deviceId],
            ["command": "keys.create", "type": "personal"],
            ["command": "keys.personal.set", "value": "byokdock_my_own_key_0123456789abcdef", "label": "Свой"],
            ["command": "keys.personal.revoke", "keyId": "key_0123456789abcdef"],
            ["command": "keys.personal.revoke", "keyId": "key_0123456789abcdef", "teamId": "team_0123456789abcdef"],
            ["command": "keys.reveal"],
            ["command": "keys.reveal", "keyId": "key_0123456789abcdef"],
            ["command": "keys.list"],
            ["command": "keys.list", "teamId": "team_0123456789abcdef"],
            ["command": "keys.receive"],
            ["command": "keys.settings.set", "personalRequired": false],
            ["command": "keys.settings.set", "deviceId": deviceId, "exempt": true],
            ["command": "keys.outside.create", "label": "Мой личный"],
            ["command": "keys.outside.set", "value": "byokdock_my_own_key_0123456789abcdef", "label": "Свой"],
            ["command": "keys.outside.reveal", "keyId": "key_0123456789abcdef"],
            ["command": "keys.outside.list"],
            ["command": "keys.outside.list", "includeRevoked": true],
            ["command": "keys.outside.revoke", "keyId": "key_0123456789abcdef"],
            ["command": "keys.outside.revoke", "keyId": "key_0123456789abcdef", "reason": "compromised"],
            ["command": "vote.start", "keyKind": "provider", "keyId": "openai", "keyLabel": "OpenAI"],
            ["command": "vote.start", "keyKind": "byok", "keyId": "key_0123456789abcdef", "durationHours": 2],
            ["command": "vote.start", "keyKind": "provider", "keyId": "openai", "deadlineKind": "datetime", "deadlineAt": "2027-01-01T12:00:00.000Z"],
            ["command": "vote.cast", "proposalId": "vote_0123456789abcdef", "choice": "yes"],
            ["command": "vote.settings.set", "membersAllowed": true, "defaultDurationHours": 24],
            ["command": "sync.now"],
            ["command": "sync.resolve", "id": "provider:openai", "choice": "local"],
        ]
        for payload in validPayloads {
            do {
                let request = try BridgeDeviceParser.parse(payload)
                check(request.command == payload["command"] as? String, "разобран \(payload["command"] ?? "")")
            } catch {
                check(false, "разобран \(payload["command"] ?? ""): \(error)")
            }
        }
        if let request = try? BridgeDeviceParser.parse(["command": "device.pair", "host": "h", "port": 8788, "code": "123456", "role": "member"]) {
            check(request.params["role"] as? String == "member", "роль member передана")
        }
        if let request = try? BridgeDeviceParser.parse(["command": "device.discover", "timeoutMs": 500]) {
            check(request.params["timeoutMs"] as? Int == 500, "timeoutMs передан")
        }
        if let request = try? BridgeDeviceParser.parse(["command": "team.permission.set", "deviceId": deviceId, "permission": "server.control", "enabled": false]) {
            check(request.params["enabled"] as? Bool == false, "enabled=false передан")
        }
    }

    static func testInvalidParsing() {
        print("BridgeDeviceParser invalid")
        let badPayloads: [[String: Any]] = [
            [:],
            ["command": "device.hack"],
            ["command": "shell.exec", "cmd": "rm -rf /"],
            ["command": "device.status", "extra": true],
            ["command": "device.name.set"],
            ["command": "device.name.set", "name": ""],
            ["command": "device.name.set", "name": "a\nb"],
            ["command": "device.name.set", "name": String(repeating: "a", count: 60)],
            ["command": "device.name.set", "name": 42],
            ["command": "device.control.set"],
            ["command": "device.control.set", "enabled": "yes"],
            ["command": "device.discover", "timeoutMs": 100],
            ["command": "device.discover", "timeoutMs": 20000],
            ["command": "device.discover", "timeoutMs": "2000"],
            ["command": "device.pair", "host": "192.168.1.10", "port": 8788],
            ["command": "device.pair", "host": "192.168.1.10", "port": 0, "code": "123456"],
            ["command": "device.pair", "host": "192.168.1.10", "port": 70000, "code": "123456"],
            ["command": "device.pair", "host": "192.168.1.10", "port": "8788", "code": "123456"],
            ["command": "device.pair", "host": "bad host", "port": 8788, "code": "123456"],
            ["command": "device.pair", "host": "192.168.1.10", "port": 8788, "code": "12345"],
            ["command": "device.pair", "host": "192.168.1.10", "port": 8788, "code": "abcdef"],
            ["command": "device.pair", "host": "192.168.1.10", "port": 8788, "code": "123456", "role": "owner"],
            ["command": "device.pair.confirm"],
            ["command": "device.pair.confirm", "requestId": "x", "accept": "yes"],
            ["command": "device.pair.reject", "requestId": ""],
            ["command": "team.create", "label": "хаос"],
            ["command": "team.create", "label": "команда", "name": String(repeating: "a", count: 41)],
            ["command": "team.activate"],
            ["command": "team.activate", "teamId": "bad"],
            ["command": "team.rename"],
            ["command": "team.rename", "teamId": "bad", "name": "Офис"],
            ["command": "team.rename", "label": "other"],
            ["command": "team.role.set", "deviceId": "not-a-device", "role": "main"],
            ["command": "team.role.set", "deviceId": deviceId, "role": "owner"],
            ["command": "team.role.set", "deviceId": deviceId],
            ["command": "team.permission.set", "deviceId": deviceId, "permission": "root", "enabled": true],
            ["command": "team.permission.set", "deviceId": deviceId, "permission": "keys.view"],
            ["command": "team.owner.transfer"],
            ["command": "team.owner.transfer", "deviceId": "dev_zzzz"],
            ["command": "device.revoke"],
            ["command": "device.revoke", "deviceId": deviceId, "force": true],
            ["command": "remote.start", "force": true],
            ["command": "remote.open", "url": "http://evil.test"],
            ["command": "keys.create", "type": "root"],
            ["command": "keys.create", "type": "team", "value": "byokdock_x"],
            ["command": "keys.personal.set", "value": "not-a-key"],
            ["command": "keys.personal.set", "value": "byokdock_short"],
            ["command": "keys.personal.revoke"],
            ["command": "keys.personal.revoke", "keyId": "bad"],
            ["command": "keys.personal.revoke", "keyId": 42],
            ["command": "keys.personal.revoke", "keyId": "key_0123456789abcdef", "teamId": "bad"],
            ["command": "keys.personal.revoke", "keyId": "key_0123456789abcdef", "value": "byokdock_secret_0123456789abcdef"],
            ["command": "keys.reveal", "keyId": "bad"],
            ["command": "keys.list", "teamId": "bad"],
            ["command": "keys.list", "value": "byokdock_secret_0123456789abcdef"],
            ["command": "keys.list", "secretKey": "secret"],
            ["command": "keys.outside.list", "includeRevoked": "yes"],
            ["command": "keys.outside.list", "value": "byokdock_secret_0123456789abcdef"],
            ["command": "keys.outside.revoke"],
            ["command": "keys.outside.revoke", "keyId": "bad"],
            ["command": "keys.outside.revoke", "keyId": 42],
            ["command": "keys.outside.revoke", "keyId": "key_0123456789abcdef", "secretKey": "secret"],
            ["command": "keys.outside.revoke", "keyId": "key_0123456789abcdef", "value": "byokdock_secret_0123456789abcdef"],
            ["command": "keys.settings.set"],
            ["command": "keys.settings.set", "deviceId": deviceId],
            ["command": "vote.start", "keyKind": "root", "keyId": "x"],
            ["command": "vote.start", "keyKind": "provider"],
            ["command": "vote.start", "keyKind": "provider", "keyId": "x", "durationHours": 0],
            ["command": "vote.cast", "proposalId": "bad", "choice": "yes"],
            ["command": "vote.cast", "proposalId": "vote_0123456789abcdef", "choice": "maybe"],
            ["command": "vote.settings.set"],
            ["command": "vote.settings.set", "membersAllowed": "yes"],
            ["command": "sync.resolve", "id": "provider:openai"],
            ["command": "sync.resolve", "id": "provider:openai", "choice": "other"],
            ["command": "vault.setPassword", "password": "secret"],
        ]
        for payload in badPayloads {
            do {
                _ = try BridgeDeviceParser.parse(payload)
                check(false, "отклонён \(payload["command"] ?? "—") \(payload)")
            } catch {
                check(true, "отклонён \(payload["command"] ?? "—")")
            }
        }
    }

    static func testQR() {
        print("BridgeQR")
        let payload = "byokdock://pair?v=1&device=dev_0123456789abcdef&port=8788&code=123456"
        if let url = BridgeQR.dataURL(for: payload) {
            check(url.hasPrefix("data:image/png;base64,"), "QR — PNG data URL")
            check(url.count > 200, "QR не пустой")
            check(!url.contains(payload), "QR не содержит исходный payload открытым текстом")
        } else {
            check(false, "QR сгенерирован")
        }
        check(BridgeQR.dataURL(for: "") == nil, "пустой QR отклонён")
        check(BridgeQR.dataURL(for: String(repeating: "a", count: 3000)) == nil, "слишком длинный QR отклонён")
    }

    @MainActor
    static func testBridgeRouting() async {
        print("AppBridge device routing")
        let recorder = DeviceBridgeRecorder()
        let bridge = AppBridge(backend: makeBackend(recorder))

        let status = await bridge.handle(payload: ["command": "device.status"])
        check(status["ok"] as? Bool == true, "device.status: ok")
        check(recorder.calls == ["device.status"], "device.status дошёл до backend")

        let pair = await bridge.handle(payload: [
            "command": "device.pair",
            "host": "192.168.1.10",
            "port": 8788,
            "code": "123456",
            "role": "remote",
        ])
        check(pair["ok"] as? Bool == true, "device.pair: ok")
        check(recorder.requests.last?.params["host"] as? String == "192.168.1.10", "device.pair: host")
        check(recorder.requests.last?.params["port"] as? Int == 8788, "device.pair: port")
        check(recorder.requests.last?.params["code"] as? String == "123456", "device.pair: code")
        check(recorder.requests.last?.params["role"] as? String == "remote", "device.pair: role")

        let created = await bridge.handle(payload: ["command": "team.create", "label": "команда", "name": "Дом"])
        check(created["ok"] as? Bool == true, "team.create: ok")
        let before = recorder.calls.count
        let badPair = await bridge.handle(payload: ["command": "device.pair", "host": "h", "port": 0, "code": "123456"])
        check(badPair["ok"] as? Bool == false, "device.pair: порт 0 отклонён")
        let badExtra = await bridge.handle(payload: ["command": "device.status", "payload": "x"])
        check(badExtra["ok"] as? Bool == false, "device.status: лишнее поле отклонено")
        let unknown = await bridge.handle(payload: ["command": "device.evil"])
        check(unknown["ok"] as? Bool == false, "неизвестная команда устройств отклонена")
        let rawShell = await bridge.handle(payload: ["command": "shell.exec", "cmd": "id"])
        check(rawShell["ok"] as? Bool == false, "shell.exec отклонён")
        check(recorder.calls.count == before, "backend не вызван для плохих запросов")
        let pairWithoutCode = await bridge.handle(payload: ["command": "device.pair", "host": "h", "port": 8788])
        check(pairWithoutCode["ok"] as? Bool == false, "device.pair без кода отклонён")
        check(recorder.calls.count == before, "backend не вызван без кода")

        let remoteOpen = await bridge.handle(payload: ["command": "remote.open"])
        check(remoteOpen["ok"] as? Bool == true && recorder.calls.last == "remote.open", "remote.open дошёл до backend")

        let personalRevoke = await bridge.handle(payload: [
            "command": "keys.personal.revoke",
            "keyId": "key_0123456789abcdef",
            "teamId": "team_0123456789abcdef",
        ])
        check(personalRevoke["ok"] as? Bool == true, "keys.personal.revoke: ok")
        check(recorder.requests.last?.params["keyId"] as? String == "key_0123456789abcdef", "keys.personal.revoke: keyId передан")
        check(recorder.requests.last?.params["teamId"] as? String == "team_0123456789abcdef", "keys.personal.revoke: teamId передан")

        let outsideList = await bridge.handle(payload: ["command": "keys.outside.list", "includeRevoked": true])
        check(outsideList["ok"] as? Bool == true, "keys.outside.list: ok")
        check(recorder.requests.last?.params["includeRevoked"] as? Bool == true, "keys.outside.list: includeRevoked передан")

        let outsideRevoke = await bridge.handle(payload: ["command": "keys.outside.revoke", "keyId": "key_0123456789abcdef"])
        check(outsideRevoke["ok"] as? Bool == true, "keys.outside.revoke: ok")
        check(recorder.requests.last?.params["keyId"] as? String == "key_0123456789abcdef", "keys.outside.revoke: keyId передан")

        let keysList = await bridge.handle(payload: ["command": "keys.list"])
        check(keysList["ok"] as? Bool == true, "keys.list: ok")

        let badRevoke = await bridge.handle(payload: ["command": "keys.outside.revoke"])
        check(badRevoke["ok"] as? Bool == false, "keys.outside.revoke: без keyId отклонён")
        let badSecret = await bridge.handle(payload: [
            "command": "keys.personal.revoke",
            "keyId": "key_0123456789abcdef",
            "value": "byokdock_secret_0123456789abcdef",
        ])
        check(badSecret["ok"] as? Bool == false, "keys.personal.revoke: лишнее поле отклонено")

        // Пароль/ключи не подмешиваются в ответ моста устройств.
        let secret = "vault-secret-device-test"
        let echoed = await bridge.handle(payload: ["command": "device.name.set", "name": secret])
        check(echoed["ok"] as? Bool == true, "device.name.set: ok")
        check(!String(describing: echoed).contains("privateKey"), "в ответе нет privateKey")
    }
}
