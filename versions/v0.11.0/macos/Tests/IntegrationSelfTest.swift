import Foundation

// Self-тесты v0.7.0: IntegrationWriter на временном HOME.
// Проверяют создание с нуля, обновление с сохранением чужих записей, бэкап 0600,
// идемпотентность, откат при ошибке, restore, JSON/JSONC/YAML, bash -n, fallback,
// отсутствие ключа в ответах, запрет выхода путей и симлинков за HOME.

@main
struct IntegrationSelfTest {
    static var passCount = 0
    static var failCount = 0
    static let testKey = "byokdock_test_key_1234567890abcdef"
    static let alias = "mock"
    static let modelA = "mock/model-one"
    static let modelB = "mock/model-two"
    static var rootBase: URL!
    static var tempRootToRemove: URL?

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
        check(actual == expected, "\(label): \(actual == expected ? "ok" : "получено \(actual), ожидалось \(expected)")")
    }

    static func jsonString(_ value: Any) -> String {
        guard JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value),
              let text = String(data: data, encoding: .utf8) else { return "" }
        return text
    }

    static func freshHome(_ name: String) -> URL {
        let url = rootBase.appendingPathComponent(name, isDirectory: true)
        try? FileManager.default.removeItem(at: url)
        try! FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    static func makeWriter(_ home: URL, date: Date = Date(timeIntervalSince1970: 1_800_000_000)) -> IntegrationWriter {
        return IntegrationWriter(homeDirectory: home, now: { date })
    }

    static func request(_ id: String, model: String = modelA, alias: String = alias, key: String = testKey, port: Int = 8787) -> IntegrationRequest {
        return IntegrationRequest(id: id, alias: alias, model: model, apiKey: key, port: port)
    }

    static func write(_ home: URL, _ relative: String, _ content: String, mode: Int = 0o644) {
        let url = home.appendingPathComponent(relative)
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? FileManager.default.removeItem(at: url)
        try! Data(content.utf8).write(to: url)
        try? FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }

    static func read(_ home: URL, _ relative: String) -> String? {
        let url = home.appendingPathComponent(relative)
        guard let data = try? Data(contentsOf: url) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func exists(_ home: URL, _ relative: String) -> Bool {
        return FileManager.default.fileExists(atPath: home.appendingPathComponent(relative).path)
    }

    static func backups(_ home: URL, _ relative: String) -> [URL] {
        let url = home.appendingPathComponent(relative)
        let dir = url.deletingLastPathComponent()
        let prefix = url.lastPathComponent + ".byokdock.bak-"
        let entries = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        return entries.filter { $0.lastPathComponent.hasPrefix(prefix) }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    static func mode(_ url: URL) -> Int? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let number = attrs[.posixPermissions] as? NSNumber else { return nil }
        return number.intValue & 0o777
    }

    static func bashSyntaxOK(_ path: String) -> Bool {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/bash")
        process.arguments = ["-n", path]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus == 0
        } catch {
            return false
        }
    }

    static func rubyYAMLValid(_ path: String) -> Bool {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/ruby")
        process.arguments = ["-ryaml", "-e", "YAML.load_file(ARGV[0])", path]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        do {
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus == 0
        } catch {
            return false
        }
    }

    static func filePaths(_ id: String) -> [String] {
        switch id {
        case "opencode": return [".config/opencode/opencode.json"]
        case "aider": return [".aider.conf.yml"]
        case "goose": return [".config/goose/config.yaml", ".config/goose/custom_providers/byokdock.json"]
        case "crush": return [".config/crush/crushrc"]
        case "qwen": return [".qwen/settings.json"]
        case "continue": return [".continue/config.yaml"]
        case "cline": return [".cline/data/settings/providers.json"]
        case "roo": return [".config/roo-code/roo-code-settings.json", "Library/Application Support/Code/User/settings.json"]
        case "kilo": return [".config/kilo/kilo.jsonc"]
        case "librechat": return [".config/librechat/librechat.yaml", ".config/librechat/.env"]
        default: return []
        }
    }

    static func foreignSeed(_ id: String, home: URL) {
        switch id {
        case "opencode":
            write(home, ".config/opencode/opencode.json", """
            {
              "providers": {
                "foreign": {
                  "name": "Foreign Provider",
                  "package": "@opencode/ai/providers/openai-compatible",
                  "settings": { "baseURL": "http://127.0.0.1:9/v1" }
                }
              },
              "theme": "dark"
            }
            """)
        case "aider":
            write(home, ".aider.conf.yml", """
            # foreign aider comment
            model: gpt-4o
            openai-api-key: foreign-old-key
            other-key: keep-me
            """)
        case "goose":
            write(home, ".config/goose/config.yaml", """
            # goose foreign comment
            active_provider: openai
            providers:
              openai:
                enabled: true
                model: gpt-4o
            """)
            write(home, ".config/goose/custom_providers/byokdock.json", """
            { "name": "byokdock", "foreign_field": "keep" }
            """)
        case "crush":
            write(home, ".config/crush/crushrc", """
            # foreign crush comment
            alias ll='ls -la'
            """)
        case "qwen":
            write(home, ".qwen/settings.json", """
            {
              "modelProviders": {
                "openai": [
                  { "id": "foreign", "baseUrl": "http://127.0.0.1:9/v1" }
                ]
              },
              "env": { "OTHER_KEY": "keep" },
              "model": { "name": "foreign" },
              "theme": "dark"
            }
            """)
        case "continue":
            write(home, ".continue/config.yaml", """
            name: Foreign Config
            version: 1.0.0
            schema: v1
            models:
              - name: Foreign Model
                provider: openai
                model: foreign
                apiBase: http://127.0.0.1:9/v1
            """)
        case "cline":
            write(home, ".cline/data/settings/providers.json", """
            {
              "version": 1,
              "lastUsedProvider": "other",
              "modes": { "chat": "foreign-mode" },
              "providers": {
                "other": { "settings": { "provider": "other", "apiKey": "foreign" } }
              }
            }
            """)
        case "roo":
            write(home, ".config/roo-code/roo-code-settings.json", """
            {
              "providerProfiles": {
                "currentApiConfigName": "Other",
                "apiConfigs": {
                  "Other": { "id": "other", "apiProvider": "openai" }
                },
                "modeApiConfigs": { "code": "Other", "architect": "Other" }
              }
            }
            """)
            write(home, "Library/Application Support/Code/User/settings.json", """
            {
              // user comment
              "editor.fontSize": 13,
              "files.autoSave": "on"
            }
            """)
        case "kilo":
            write(home, ".config/kilo/kilo.jsonc", """
            {
              // Kilo foreign comment
              "model": "foreign/model",
              "provider": {
                "foreign": { "options": { "baseURL": "http://127.0.0.1:9/v1" } }
              }
            }
            """)
        case "librechat":
            write(home, ".config/librechat/librechat.yaml", """
            version: 1.3.19
            endpoints:
              custom:
                - name: "Other"
                  baseURL: "http://127.0.0.1:9/v1"
            """)
            write(home, ".config/librechat/.env", "OTHER_KEY=keep\n")
        default:
            break
        }
    }

    static func foreignMarker(_ id: String, relative: String) -> String {
        switch id {
        case "opencode": return "Foreign Provider"
        case "aider": return "foreign aider comment"
        case "goose":
            return relative.hasSuffix("config.yaml") ? "goose foreign comment" : "foreign_field"
        case "crush": return "foreign crush comment"
        case "qwen": return "OTHER_KEY"
        case "continue": return "Foreign Model"
        case "cline": return "foreign-mode"
        case "roo":
            return relative.contains("Code/User/settings.json") ? "editor.fontSize" : "\"Other\""
        case "kilo": return "Kilo foreign comment"
        case "librechat":
            return relative.hasSuffix(".env") ? "OTHER_KEY=keep" : "\"Other\""
        default: return ""
        }
    }

    static func main() async {
        print("IntegrationWriter self-test (v0.7.0)")
        let env = ProcessInfo.processInfo.environment
        if let supplied = env["BYOKDOCK_TEST_HOME"], !supplied.isEmpty {
            rootBase = URL(fileURLWithPath: supplied, isDirectory: true)
            try? FileManager.default.createDirectory(at: rootBase, withIntermediateDirectories: true)
        } else {
            let tmp = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
                .appendingPathComponent("byokdock-integration-test-\(UUID().uuidString)", isDirectory: true)
            try? FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
            rootBase = tmp
            tempRootToRemove = tmp
        }
        defer {
            if let tempRootToRemove { try? FileManager.default.removeItem(at: tempRootToRemove) }
        }

        testCatalog()
        testCreateFromScratch()
        testUpdateForeignBackupRestore()
        testErrorRollback()
        testSecurityAndValidation()
        testFallback()
        testKeyNotLeaked()
        testSpecialCases()

        print("Итого: PASS=\(passCount) FAIL=\(failCount)")
        if failCount > 0 {
            exit(1)
        }
    }

    // MARK: - Каталог

    static func testCatalog() {
        print("Каталог auto-интеграций")
        let home = freshHome("catalog")
        let writer = makeWriter(home)
        let list = writer.list()
        check(list["ok"] as? Bool == true, "list: ok")
        checkEqual(list["integrationVersion"] as? String ?? "", "0.7.0", "list: версия")
        let items = list["integrations"] as? [[String: Any]] ?? []
        check(items.count == 11, "list: 11 auto-интеграций")
        let ids = items.compactMap { $0["id"] as? String }
        check(ids.first == "hermes", "list: Hermes первая")
        check(ids == IntegrationWriter.autoIDs, "list: порядок id совпадает с каталогом")
        let byID = Dictionary(uniqueKeysWithValues: items.compactMap { item -> (String, [String: Any])? in
            guard let id = item["id"] as? String else { return nil }
            return (id, item)
        })
        check(byID["hermes"]?["delegated"] as? Bool == true, "hermes: delegated")
        for exp in ["goose", "cline", "roo", "kilo"] {
            check(byID[exp]?["experimental"] as? Bool == true, "\(exp): experimental")
        }
        for normal in ["opencode", "aider", "crush", "qwen", "continue", "librechat"] {
            check(byID[normal]?["experimental"] as? Bool == false, "\(normal): не экспериментальная")
        }
        check(!ids.contains("claude"), "нет Claude Code")
        check(!ids.contains("codex"), "нет Codex CLI")
    }

    // MARK: - Создание с нуля и идемпотентность

    static func testCreateFromScratch() {
        print("Создание с нуля (10 auto)")
        for id in IntegrationWriter.autoIDs where id != "hermes" {
            let home = freshHome("scratch-\(id)")
            let writer = makeWriter(home)
            do {
                let preview = try writer.preview(request(id))
                check(preview["supported"] as? Bool == true, "\(id): preview supported")
                let okay = try writer.apply(request(id))
                check(okay["ok"] as? Bool == true && (okay["changed"] as? Bool == true), "\(id): apply создал")
                for relative in filePaths(id) {
                    check(exists(home, relative), "\(id): создан \(relative)")
                    let text = read(home, relative) ?? ""
                    check(text.contains("BYOK_DOCK"), "\(id): маркер BYOK_DOCK в \(relative)")
                }
                let status = try writer.status(id: id)
                checkEqual(status["state"] as? String ?? "", "connected", "\(id): status connected")
                let repeated = try writer.apply(request(id))
                check(repeated["changed"] as? Bool == false, "\(id): повторный apply без изменений")
                let backupsCount = filePaths(id).reduce(0) { $0 + backups(home, $1).count }
                check(backupsCount == 0, "\(id): при создании с нуля бэкапов нет")
                validateFormats(id, home: home)
                check(!jsonString(okay).contains(testKey), "\(id): ключ не в ответе apply")
            } catch {
                check(false, "\(id): создание с нуля: \(error)")
            }
        }
    }

    static func validateFormats(_ id: String, home: URL) {
        for relative in filePaths(id) {
            let path = home.appendingPathComponent(relative).path
            let text = read(home, relative) ?? ""
            if relative.hasSuffix("Code/User/settings.json") {
                check(IntegrationJSONC.parseObject(text) != nil, "\(id): \(relative) — валидный JSONC")
            } else if relative.hasSuffix(".json") {
                check(IntegrationJSONC.parseObjectStrict(text) != nil, "\(id): \(relative) — валидный JSON")
            } else if relative.hasSuffix(".jsonc") {
                check(IntegrationJSONC.parseObject(text) != nil, "\(id): \(relative) — валидный JSONC")
            } else if relative.hasSuffix(".yaml") || relative.hasSuffix(".yml") {
                check(rubyYAMLValid(path), "\(id): \(relative) — валидный YAML (ruby)")
                check(IntegrationYAML.validate(text) == nil, "\(id): \(relative) — YAML-проверка")
            } else if relative.hasSuffix("crushrc") {
                check(bashSyntaxOK(path), "\(id): crushrc — bash -n")
            }
        }
    }

    // MARK: - Обновление с чужими записями, бэкап 0600, restore

    static func testUpdateForeignBackupRestore() {
        print("Обновление существующего, бэкап 0600, restore")
        for id in IntegrationWriter.autoIDs where id != "hermes" {
            let home = freshHome("update-\(id)")
            foreignSeed(id, home: home)
            let writer = makeWriter(home)
            let originals: [String: String] = Dictionary(uniqueKeysWithValues: filePaths(id).compactMap { relative in
                guard let text = read(home, relative) else { return nil }
                return (relative, text)
            })
            do {
                let result = try writer.apply(request(id))
                check(result["ok"] as? Bool == true && result["changed"] as? Bool == true, "\(id): apply обновил")
                check((result["state"] as? String ?? "") == "restartRequired", "\(id): state restartRequired")
                check(!jsonString(result).contains(testKey), "\(id): ключ не в ответе apply")
                validateFormats(id, home: home)
                for relative in filePaths(id) {
                    let text = read(home, relative) ?? ""
                    if originals[relative] != nil {
                        let bfiles = backups(home, relative)
                        check(bfiles.count == 1, "\(id): бэкап создан для \(relative)")
                        if let bfile = bfiles.first {
                            check(bfile.lastPathComponent.contains(".byokdock.bak-"), "\(id): имя бэкапа \(bfile.lastPathComponent)")
                            check(mode(bfile) == 0o600, "\(id): права бэкапа 0600 (\(String(mode(bfile) ?? 0, radix: 8)))")
                            check(read(home, relative).map { _ in true } == true, "\(id): файл читается")
                            let backupText = (try? String(contentsOf: bfile, encoding: .utf8)) ?? ""
                            checkEqual(backupText, originals[relative] ?? "", "\(id): бэкап содержит оригинал")
                        }
                    }
                    let marker = foreignMarker(id, relative: relative)
                    if !marker.isEmpty {
                        check(text.contains(marker), "\(id): чужая запись сохранена в \(relative)")
                    }
                }
                // Повтор идемпотентен.
                let repeated = try writer.apply(request(id))
                check(repeated["changed"] as? Bool == false, "\(id): повторный apply идемпотентен")
                let backupCount = filePaths(id).reduce(0) { $0 + backups(home, $1).count }
                let originalCount = originals.count
                check(backupCount == originalCount, "\(id): повторный apply не создаёт новых бэкапов")
                // Restore возвращает оригиналы.
                let restored = try writer.restore(id: id)
                check(restored["ok"] as? Bool == true, "\(id): restore ok")
                for (relative, original) in originals {
                    checkEqual(read(home, relative) ?? "", original, "\(id): restore вернул \(relative)")
                }
                let status = try writer.status(id: id)
                checkEqual(status["state"] as? String ?? "", "notConnected", "\(id): после restore не подключено")
            } catch {
                check(false, "\(id): обновление/restore: \(error)")
            }
        }
    }

    // MARK: - Ошибка без частичной записи

    static func testErrorRollback() {
        print("Ошибка без частичной записи")
        // LibreChat: .env — каталог, запись второго файла падает; первый не должен остаться.
        let home = freshHome("rollback-librechat")
        let envDir = home.appendingPathComponent(".config/librechat/.env")
        try? FileManager.default.createDirectory(at: envDir, withIntermediateDirectories: true)
        let writer = makeWriter(home)
        do {
            _ = try writer.apply(request("librechat"))
            check(false, "librechat: ошибка записи .env не проявилась")
        } catch {
            check(true, "librechat: ошибка записи второго файла")
        }
        check(!exists(home, ".config/librechat/librechat.yaml"), "librechat: частичной записи librechat.yaml нет")
        check(backups(home, ".config/librechat/librechat.yaml").isEmpty, "librechat: бэкап не остался")

        // OpenCode: родительский путь — файл, а не каталог.
        let home2 = freshHome("rollback-opencode")
        write(home2, ".config/opencode", "not-a-directory")
        let writer2 = makeWriter(home2)
        do {
            _ = try writer2.apply(request("opencode"))
            check(false, "opencode: ошибка пути не проявилась")
        } catch {
            check(true, "opencode: ошибка родительского пути")
        }
        check(!exists(home2, ".config/opencode/opencode.json"), "opencode: файл не создан")
    }

    // MARK: - Безопасность путей и валидация

    static func testSecurityAndValidation() {
        print("Пути, symlink, валидация")
        let home = freshHome("security")
        let writer = makeWriter(home)
        do {
            _ = try writer.apply(IntegrationRequest(id: "opencode", alias: "../evil", model: "mock/model", apiKey: testKey, port: 8787))
            check(false, "alias с .. отклонён")
        } catch { check(true, "alias с .. отклонён") }
        do {
            _ = try writer.apply(IntegrationRequest(id: "opencode", alias: "mock", model: "other/model", apiKey: testKey, port: 8787))
            check(false, "модель чужого alias отклонена")
        } catch { check(true, "модель чужого alias отклонена") }
        do {
            _ = try writer.apply(IntegrationRequest(id: "opencode", alias: "mock", model: "mock/model\nX", apiKey: testKey, port: 8787))
            check(false, "модель с переводом строки отклонена")
        } catch { check(true, "модель с переводом строки отклонена") }
        do {
            _ = try writer.apply(IntegrationRequest(id: "opencode", alias: "mock", model: modelA, apiKey: "sk-not-byok", port: 8787))
            check(false, "ключ не byokdock_ отклонён")
        } catch { check(true, "ключ не byokdock_ отклонён") }
        do {
            _ = try writer.apply(IntegrationRequest(id: "opencode", alias: "mock", model: modelA, apiKey: testKey, port: 0))
            check(false, "порт 0 отклонён")
        } catch { check(true, "порт 0 отклонён") }
        do {
            _ = try writer.apply(IntegrationRequest(id: "../../etc/passwd", alias: "mock", model: modelA, apiKey: testKey, port: 8787))
            check(false, "неизвестный id отклонён")
        } catch { check(true, "неизвестный id отклонён") }
        do {
            _ = try writer.apply(request("hermes"))
            check(false, "hermes apply отклонён (делегирован)")
        } catch { check(true, "hermes apply отклонён (делегирован)") }

        // Symlink, ведущий за пределы HOME.
        let outside = freshHome("outside").appendingPathComponent("target", isDirectory: true)
        try? FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        let home2 = freshHome("symlink")
        try? FileManager.default.createDirectory(at: home2.appendingPathComponent(".config"), withIntermediateDirectories: true)
        let link = home2.appendingPathComponent(".config/opencode")
        try? FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
        let writer2 = makeWriter(home2)
        do {
            _ = try writer2.apply(request("opencode"))
            check(false, "symlink за пределы HOME отклонён")
        } catch { check(true, "symlink за пределы HOME отклонён") }
        let leaked = (try? FileManager.default.contentsOfDirectory(atPath: outside.path)) ?? []
        check(leaked.isEmpty, "через symlink ничего не записано")

        // Symlink внутри HOME разрешён и не выходит наружу.
        let home3 = freshHome("symlink-inside")
        let insideDir = home3.appendingPathComponent("real-config", isDirectory: true)
        try? FileManager.default.createDirectory(at: insideDir, withIntermediateDirectories: true)
        try? FileManager.default.createDirectory(at: home3.appendingPathComponent(".config"), withIntermediateDirectories: true)
        try? FileManager.default.createSymbolicLink(at: home3.appendingPathComponent(".config/opencode"), withDestinationURL: insideDir)
        let writer3 = makeWriter(home3)
        do {
            _ = try writer3.apply(request("opencode"))
            check(exists(home3, "real-config/opencode.json"), "symlink внутри HOME ведёт в разрешённый файл")
        } catch {
            check(false, "symlink внутри HOME: \(error)")
        }
    }

    // MARK: - Fallback экспериментальных интеграций

    static func testFallback() {
        print("Fallback Cline/Roo/Kilo/Goose")
        let cases: [(id: String, relative: String, content: String)] = [
            ("cline", ".cline/data/settings/providers.json", "{\"version\": 2, \"providers\": {}}"),
            ("roo", ".config/roo-code/roo-code-settings.json", "{\"providerProfiles\": \"bad\"}"),
            ("kilo", ".config/kilo/kilo.jsonc", "{\"provider\": 42}"),
            ("goose", ".config/goose/config.yaml", "providers: {}\n"),
        ]
        for item in cases {
            let home = freshHome("fallback-\(item.id)")
            write(home, item.relative, item.content)
            let writer = makeWriter(home)
            do {
                let preview = try writer.preview(request(item.id))
                check(preview["ok"] as? Bool == true && preview["supported"] as? Bool == false && preview["fallback"] as? Bool == true, "\(item.id): preview fallback")
                check((preview["reason"] as? String ?? "").count > 5, "\(item.id): причина fallback указана")
                let applied = try writer.apply(request(item.id))
                check(applied["ok"] as? Bool == false && applied["fallback"] as? Bool == true, "\(item.id): apply возвращает fallback")
                checkEqual(read(home, item.relative) ?? "", item.content, "\(item.id): файл не изменён при fallback")
                let status = try writer.status(id: item.id)
                checkEqual(status["state"] as? String ?? "", "fallback", "\(item.id): status fallback")
            } catch {
                check(false, "\(item.id): fallback: \(error)")
            }
        }
    }

    // MARK: - Ключ не утекает

    static func testKeyNotLeaked() {
        print("Ключ не в ответах/ошибках")
        let home = freshHome("nokey")
        let writer = makeWriter(home)
        var payloads: [[String: Any]] = []
        payloads.append(writer.list())
        for id in IntegrationWriter.autoIDs where id != "hermes" {
            do {
                payloads.append(try writer.preview(request(id)))
                payloads.append(try writer.apply(request(id)))
                payloads.append(try writer.status(id: id))
            } catch {
                check(false, "\(id): nokey apply: \(error)")
            }
        }
        do {
            _ = try writer.apply(IntegrationRequest(id: "opencode", alias: "bad alias", model: modelA, apiKey: testKey, port: 8787))
        } catch {
            let description = String(describing: error)
            check(!description.contains(testKey), "ошибка валидации не содержит ключ")
        }
        let joined = payloads.map { jsonString($0) }.joined(separator: "\n")
        check(!joined.contains(testKey), "ни один ответ IntegrationWriter не содержит ключ")
        check(joined.contains("byokdock_••••"), "preview маскирует ключ")
    }

    // MARK: - Особые случаи форматов

    static func testSpecialCases() {
        print("JSONC-комментарии, Continue gpt-5, два бэкапа")
        // OpenCode JSONC: комментарии и чужие providers сохраняются.
        let homeOC = freshHome("opencode-jsonc")
        write(homeOC, ".config/opencode/opencode.jsonc", """
        {
          // opencode user comment
          "provider": {
            "foreign": { "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "http://127.0.0.1:9/v1" } }
          }
        }
        """)
        let writerOC = makeWriter(homeOC)
        do {
            _ = try writerOC.apply(request("opencode"))
            let text = read(homeOC, ".config/opencode/opencode.jsonc") ?? ""
            check(text.contains("opencode user comment"), "opencode: JSONC-комментарий сохранён")
            check(text.contains("foreign"), "opencode: чужой provider сохранён")
            check(text.contains("\"npm\""), "opencode: V1-формат сохранён")
            check(IntegrationJSONC.parseObject(text) != nil, "opencode JSONC валиден")
        } catch {
            check(false, "opencode jsonc: \(error)")
        }

        // Continue gpt-5 → useResponsesApi: false.
        let homeC = freshHome("continue-gpt5")
        let writerC = makeWriter(homeC)
        do {
            var req = request("continue", model: "mock/gpt-5.1")
            req = IntegrationRequest(id: req.id, alias: req.alias, model: req.model, apiKey: req.apiKey, port: req.port)
            _ = try writerC.apply(req)
            let text = read(homeC, ".continue/config.yaml") ?? ""
            check(text.contains("useResponsesApi: false"), "continue: gpt-5 получает useResponsesApi: false")
        } catch {
            check(false, "continue gpt-5: \(error)")
        }

        // Два apply с разными моделями → restore возвращает последний бэкап (предыдущую managed-версию).
        let homeA = freshHome("aider-double")
        foreignSeed("aider", home: homeA)
        var date = Date(timeIntervalSince1970: 1_800_000_000)
        let writerA = IntegrationWriter(homeDirectory: homeA, now: { date })
        do {
            _ = try writerA.apply(request("aider", model: modelA))
            let afterFirst = read(homeA, ".aider.conf.yml") ?? ""
            date = date.addingTimeInterval(2)
            _ = try writerA.apply(request("aider", model: modelB))
            let afterSecond = read(homeA, ".aider.conf.yml") ?? ""
            check(afterFirst != afterSecond && afterSecond.contains(modelB), "aider: второй apply обновил model")
            check(backups(homeA, ".aider.conf.yml").count == 2, "aider: два бэкапа")
            _ = try writerA.restore(id: "aider")
            checkEqual(read(homeA, ".aider.conf.yml") ?? "", afterFirst, "aider: restore вернул последний бэкап (первый apply)")
            validateFormats("aider", home: homeA)
        } catch {
            check(false, "aider double: \(error)")
        }

        // Kilo: комментарии и чужие keys сохраняются.
        let homeK = freshHome("kilo-comments")
        foreignSeed("kilo", home: homeK)
        let writerK = makeWriter(homeK)
        do {
            _ = try writerK.apply(request("kilo"))
            let text = read(homeK, ".config/kilo/kilo.jsonc") ?? ""
            check(text.contains("Kilo foreign comment"), "kilo: комментарий сохранён")
            check(text.contains("\"foreign\""), "kilo: чужой provider сохранён")
            check(text.contains("BYOK_DOCK_BEGIN kilo"), "kilo: маркер-комментарий")
            check(IntegrationJSONC.parseObject(text) != nil, "kilo: JSONC валиден")
        } catch {
            check(false, "kilo comments: \(error)")
        }
    }
}
