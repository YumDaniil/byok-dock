import Foundation

// Self-тесты v0.8.0: команда/роли/права/владелец на temp HOME через реальный
// Node-runtime (`byokdock device runtime --stdio`) — тот же путь, которым
// пользуется macOS-приложение. Роли нескольких устройств и спаривание канала
// проверяются Node-тестами (`npm test`: test/team.test.mjs, test/device.test.mjs).

final class ReplyBox {
    let semaphore = DispatchSemaphore(value: 0)
    var reply: [String: Any] = [:]
}

final class LineRuntimeClient {
    private let process: Process
    private let stdinHandle: FileHandle
    private let stdoutHandle: FileHandle
    private let lock = NSLock()
    private var nextID = 1
    private var waiters: [Int: ReplyBox] = [:]
    private var buffer = ""
    private var serverState: [String: Any] = ["state": "stopped", "port": 8787, "running": false]
    private(set) var stdoutAll = ""
    private(set) var serverActions: [String] = []
    private(set) var eventCount = 0

    init(home: String, node: String, script: String) throws {
        process = Process()
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = [script, "device", "runtime", "--stdio"]
        var env = ProcessInfo.processInfo.environment
        env["BYOKDOCK_HOME"] = home
        env.removeValue(forKey: "NODE_OPTIONS")
        env.removeValue(forKey: "NODE_PATH")
        process.environment = env
        let input = Pipe()
        let output = Pipe()
        let error = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = error
        stdinHandle = input.fileHandleForWriting
        stdoutHandle = output.fileHandleForReading
        try process.run()
        stdoutHandle.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            guard let text = String(data: data, encoding: .utf8) else { return }
            self?.ingest(text)
        }
    }

    private func ingest(_ text: String) {
        var lines: [String] = []
        lock.lock()
        buffer += text
        while let index = buffer.firstIndex(of: "\n") {
            let line = String(buffer[..<index]).trimmingCharacters(in: .whitespacesAndNewlines)
            buffer.removeSubrange(buffer.startIndex...index)
            if !line.isEmpty { lines.append(line) }
        }
        lock.unlock()
        for line in lines {
            guard let data = line.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            handle(object, raw: line)
        }
    }

    private func handle(_ object: [String: Any], raw: String) {
        lock.lock()
        stdoutAll += raw + "\n"
        lock.unlock()
        if let type = object["type"] as? String, type == "event" {
            lock.lock()
            eventCount += 1
            lock.unlock()
            if (object["event"] as? String) == "server.control" {
                let action = object["action"] as? String ?? "status"
                let requestId = object["requestId"] as? String ?? ""
                lock.lock()
                serverActions.append(action)
                let snapshot = serverState
                lock.unlock()
                var next = snapshot
                switch action {
                case "start":
                    next["state"] = "running"; next["running"] = true
                case "stop":
                    next["state"] = "stopped"; next["running"] = false
                case "restart":
                    next["state"] = "running"; next["running"] = true
                default:
                    break
                }
                lock.lock()
                serverState = next
                lock.unlock()
                writeJSON(["type": "server.result", "requestId": requestId, "ok": true, "result": next])
            }
            return
        }
        guard let number = object["id"] as? NSNumber else { return }
        let id = number.intValue
        lock.lock()
        let waiter = waiters.removeValue(forKey: id)
        lock.unlock()
        guard let waiter else { return }
        waiter.reply = object
        waiter.semaphore.signal()
    }

    private func writeJSON(_ object: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(object),
              var text = String(data: try! JSONSerialization.data(withJSONObject: object), encoding: .utf8) else { return }
        text += "\n"
        lock.lock()
        defer { lock.unlock() }
        try? stdinHandle.write(contentsOf: Data(text.utf8))
    }

    func send(_ command: String, _ payload: [String: Any] = [:], timeout: TimeInterval = 15) -> [String: Any] {
        lock.lock()
        let id = nextID
        nextID += 1
        let box = ReplyBox()
        waiters[id] = box
        lock.unlock()
        var object = payload
        object["id"] = id
        object["command"] = command
        writeJSON(object)
        let result = box.semaphore.wait(timeout: .now() + timeout)
        if result == .timedOut {
            lock.lock()
            waiters.removeValue(forKey: id)
            lock.unlock()
            return ["ok": false, "error": "timeout", "code": "SELFTEST_TIMEOUT"]
        }
        lock.lock()
        defer { lock.unlock() }
        return box.reply
    }

    func finish() -> Int32 {
        _ = send("shutdown", [:], timeout: 3)
        let deadline = Date().addingTimeInterval(3)
        while process.isRunning && Date() < deadline {
            usleep(50_000)
        }
        if process.isRunning { process.terminate() }
        return process.terminationStatus
    }
}

@main
struct TeamSelfTest {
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

    static func code(_ reply: [String: Any]) -> String {
        reply["code"] as? String ?? ""
    }

    static func main() {
        print("Team (LAN) self-test: роли/права/владелец через Node-runtime")
        guard let node = ProcessInfo.processInfo.environment["NODE_BIN"], !node.isEmpty,
              let script = ProcessInfo.processInfo.environment["BYOKDOCK_BIN_PATH"], !script.isEmpty else {
            print("  FAIL  NODE_BIN/BYOKDOCK_BIN_PATH не заданы")
            exit(1)
        }
        let home = (NSTemporaryDirectory() as NSString).appendingPathComponent("byokdock-team-selftest-\(UUID().uuidString)")
        do {
            try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        } catch {
            print("  FAIL  temp HOME: \(error)")
            exit(1)
        }
        defer { try? FileManager.default.removeItem(atPath: home) }

        let client: LineRuntimeClient
        do {
            client = try LineRuntimeClient(home: home, node: node, script: script)
        } catch {
            print("  FAIL  запуск runtime: \(error)")
            exit(1)
        }

        let status0 = client.send("device.status")
        check(status0["ok"] as? Bool == true, "device.status: ok")
        checkEqual(status0["version"] as? String ?? "", "0.8.0", "версия runtime 0.8.0")
        check(status0["team"] is NSNull || status0["team"] == nil, "команды ещё нет")
        check(status0["control"] is [String: Any], "control в статусе")
        let device = status0["device"] as? [String: Any] ?? [:]
        let deviceId = device["deviceId"] as? String ?? ""
        check(deviceId.range(of: "^dev_[0-9a-f]{16}$", options: .regularExpression) != nil, "deviceId формата dev_…")
        check((device["name"] as? String ?? "").isEmpty == false, "имя устройства есть")
        check(!(status0["device"] as? [String: Any] ?? [:]).keys.contains("privateKey"), "в статусе нет privateKey")

        // До включения управления код недоступен.
        let codeBefore = client.send("device.control.code")
        check(codeBefore["ok"] as? Bool == false, "код без управления отклонён")
        checkEqual(code(codeBefore), "PAIR_DISABLED", "PAIR_DISABLED")

        let created = client.send("team.create", ["label": "команда", "name": "Дом"])
        check(created["ok"] as? Bool == true, "team.create: ok")
        let team = created["team"] as? [String: Any] ?? [:]
        checkEqual(team["label"] as? String ?? "", "команда", "label команды")
        checkEqual(team["name"] as? String ?? "", "Дом", "название команды")
        let members = team["members"] as? [[String: Any]] ?? []
        check(members.count == 1, "в команде один участник")
        checkEqual(members.first?["role"] as? String ?? "", "owner", "создатель — владелец")
        check((members.first?["permissions"] as? [String] ?? []).count == 8, "у владельца все 8 прав")
        let createdAgain = client.send("team.create", ["label": "связка"])
        check(createdAgain["ok"] as? Bool == false && code(createdAgain) == "TEAM_EXISTS", "повторное создание → TEAM_EXISTS")

        let renamedDevice = client.send("device.name.set", ["name": "Домашний сервер"])
        check(renamedDevice["ok"] as? Bool == true, "device.name.set: ok")
        checkEqual((renamedDevice["device"] as? [String: Any])?["name"] as? String ?? "", "Домашний сервер", "имя устройства изменено")
        let renamedTeam = client.send("team.rename", ["label": "связка", "name": "Офис"])
        check(renamedTeam["ok"] as? Bool == true, "team.rename: ok")
        checkEqual((renamedTeam["team"] as? [String: Any])?["label"] as? String ?? "", "связка", "label изменён")
        checkEqual((renamedTeam["team"] as? [String: Any])?["name"] as? String ?? "", "Офис", "название изменено")

        // Запреты: владелец не меняет себе роль/права; передача — только существующему main.
        let selfRole = client.send("team.role.set", ["deviceId": deviceId, "role": "main"])
        check(selfRole["ok"] as? Bool == false && code(selfRole) == "TEAM_OWNER_PROTECTED", "роль владельца не меняется через team.role.set")
        let ownerPerm = client.send("team.permission.set", ["deviceId": deviceId, "permission": "keys.view", "enabled": true])
        check(ownerPerm["ok"] as? Bool == false, "права владельца не меняются")
        checkEqual(code(ownerPerm), "TEAM_OWNER_ALL", "TEAM_OWNER_ALL")
        let transferUnknown = client.send("team.owner.transfer", ["deviceId": "dev_0000000000000000"])
        check(transferUnknown["ok"] as? Bool == false && code(transferUnknown) == "TEAM_MEMBER_NOT_FOUND", "передача неизвестному → TEAM_MEMBER_NOT_FOUND")
        let revokeOwner = client.send("device.revoke", ["deviceId": deviceId])
        check(revokeOwner["ok"] as? Bool == false, "владельца отозвать нельзя")
        checkEqual(code(revokeOwner), "TEAM_CANNOT_REVOKE_OWNER", "TEAM_CANNOT_REVOKE_OWNER")
        let badRole = client.send("team.role.set", ["deviceId": deviceId, "role": "owner"])
        check(badRole["ok"] as? Bool == false, "роль owner через team.role.set запрещена")

        // Управление: включение даёт код и LAN-порт, выключение закрывает.
        let enabled = client.send("device.control.set", ["enabled": true])
        check(enabled["ok"] as? Bool == true, "device.control.set true: ok")
        let control = enabled["control"] as? [String: Any] ?? [:]
        check(control["allowed"] as? Bool == true, "control.allowed = true")
        let pairing = control["pairing"] as? [String: Any] ?? [:]
        let code1 = pairing["code"] as? String ?? ""
        check(code1.range(of: "^[0-9]{6}$", options: .regularExpression) != nil, "код спаривания 6 цифр")
        check((pairing["qrPayload"] as? String ?? "").hasPrefix("byokdock://pair?v=1&device="), "QR payload")
        check((control["lanPort"] as? Int ?? 0) > 0, "LAN-порт агента")
        let rotated = client.send("device.control.code")
        check(rotated["ok"] as? Bool == true, "device.control.code: ok")
        let code2 = ((rotated["control"] as? [String: Any])?["pairing"] as? [String: Any])?["code"] as? String ?? ""
        check(code2.range(of: "^[0-9]{6}$", options: .regularExpression) != nil, "новый код 6 цифр")
        let disabled = client.send("device.control.set", ["enabled": false])
        check(disabled["ok"] as? Bool == true && (disabled["control"] as? [String: Any])?["allowed"] as? Bool == false, "управление выключено")
        let discover = client.send("device.discover", ["timeoutMs": 300])
        check(discover["ok"] as? Bool == true, "device.discover: ok")
        check(discover["devices"] is [Any], "device.discover возвращает список")

        // Runtime не печатает приватный ключ устройства и не отдаёт секреты.
        if let data = FileManager.default.contents(atPath: (home as NSString).appendingPathComponent("device.json")),
           let identity = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let privateKey = identity["privateKey"] as? String {
            check(!client.stdoutAll.contains(privateKey), "stdout runtime не содержит privateKey")
            check(!client.stdoutAll.contains("privateKey"), "stdout runtime не содержит поле privateKey")
        } else {
            check(false, "device.json создан runtime")
        }

        let exitCode = client.finish()
        check(exitCode == 0, "runtime завершился с кодом 0 (получено \(exitCode))")
        check(!client.serverActions.isEmpty, "server.control обработан (действия: \(client.serverActions.joined(separator: ",")))")

        print("Итого: PASS=\(passCount) FAIL=\(failCount)")
        if failCount > 0 { exit(1) }
    }
}
