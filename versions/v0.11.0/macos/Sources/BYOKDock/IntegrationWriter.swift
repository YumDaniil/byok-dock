import Foundation
import Darwin

/// Ошибка автоконфигурации интеграции (текст не содержит ключей).
struct IntegrationWriterError: Error, LocalizedError {
    let message: String
    var errorDescription: String? { message }
    init(_ message: String) { self.message = message }
}

/// Намеренное переключение экспериментальной интеграции в copy-режим.
struct IntegrationFallback: Error {
    let reason: String
}

/// Запрос на автоконфигурацию интеграции. Все поля проверяются в Swift.
struct IntegrationRequest: Equatable {
    let id: String
    let alias: String
    let model: String
    let apiKey: String
    let port: Int
}

/// Автоконфигуратор 11 auto-интеграций BYOK Dock v0.7.0.
/// Пишет только известные файлы в пределах home, с бэкапом 0600, маркером
/// BYOK_DOCK, атомарной записью, откатом при ошибке и восстановлением из бэкапа.
final class IntegrationWriter {
    static let version = "0.7.0"
    static let autoIDs: [String] = [
        "hermes", "opencode", "aider", "goose", "crush", "qwen",
        "continue", "cline", "roo", "kilo", "librechat",
    ]
    static let writableIDs: Set<String> = Set(autoIDs).subtracting(["hermes"])
    static let experimentalIDs: Set<String> = ["goose", "cline", "roo", "kilo"]

    let homeDirectory: URL
    let resolvedHome: URL
    let fm: FileManager
    let now: () -> Date

    init(
        homeDirectory: URL? = nil,
        fileManager: FileManager = .default,
        now: @escaping () -> Date = Date.init
    ) {
        let raw = homeDirectory ?? URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
        self.homeDirectory = raw.standardizedFileURL
        self.resolvedHome = raw.resolvingSymlinksInPath().standardizedFileURL
        self.fm = fileManager
        self.now = now
    }

    // MARK: - Публичные команды

    func list() -> [String: Any] {
        var items: [[String: Any]] = []
        for id in Self.autoIDs {
            var entry = statusEntry(id)
            entry["id"] = id
            entry["kind"] = "auto"
            entry["experimental"] = Self.experimentalIDs.contains(id)
            entry["delegated"] = id == "hermes"
            items.append(entry)
        }
        return [
            "ok": true,
            "integrationVersion": Self.version,
            "integrations": items,
        ]
    }

    func preview(_ request: IntegrationRequest) throws -> [String: Any] {
        try validate(request)
        let plan = try buildPlan(request)
        if !plan.supported {
            let reason = plan.fallbackReason ?? "Схема конфигурации не совпадает."
            return [
                "ok": true,
                "id": request.id,
                "supported": false,
                "fallback": true,
                "reason": reason,
                "changed": false,
                "files": [],
                "warnings": [reason],
            ]
        }
        let files = plan.files.map { file -> [String: Any] in
            var dict: [String: Any] = [
                "path": file.url.path,
                "displayPath": tildePath(file.url.path),
                "action": file.action,
                "backupWillBeCreated": file.action == "update",
                "summary": file.summary,
            ]
            if !file.warnings.isEmpty { dict["warnings"] = file.warnings }
            dict["preview"] = redactSecrets(String(file.content.prefix(2400)), key: request.apiKey)
            return dict
        }
        return [
            "ok": true,
            "id": request.id,
            "supported": true,
            "fallback": false,
            "changed": plan.changed,
            "files": files,
            "warnings": plan.warnings,
        ]
    }

    func apply(_ request: IntegrationRequest) throws -> [String: Any] {
        try validate(request)
        let plan = try buildPlan(request)
        if !plan.supported {
            let reason = plan.fallbackReason ?? "Схема конфигурации не совпадает."
            return [
                "ok": false,
                "fallback": true,
                "reason": reason,
                "error": reason,
            ]
        }
        let outcome = try execute(plan)
        var files: [[String: Any]] = []
        for file in plan.files {
            var dict: [String: Any] = [
                "path": file.url.path,
                "displayPath": tildePath(file.url.path),
                "action": file.action,
                "summary": file.summary,
            ]
            if let backup = outcome.backups[file.url.path] {
                dict["backup"] = backup
            }
            files.append(dict)
        }
        var reply: [String: Any] = [
            "ok": true,
            "id": request.id,
            "changed": outcome.changed,
            "restartRequired": outcome.changed,
            "state": outcome.changed ? "restartRequired" : "connected",
            "files": files,
            "backups": Array(outcome.backups.values).sorted(),
            "warnings": plan.warnings,
        ]
        if !outcome.changed {
            reply["message"] = "Конфигурация уже соответствует BYOK Dock — файлы не изменялись."
        } else {
            reply["message"] = "Готово. Перезапустите приложение вручную."
        }
        return reply
    }

    func restore(id: String) throws -> [String: Any] {
        guard Self.autoIDs.contains(id) else {
            throw IntegrationWriterError("Неизвестная интеграция.")
        }
        guard id != "hermes" else {
            throw IntegrationWriterError("Hermes Agent восстанавливается из бэкапов синхронизации Hermes.")
        }
        let paths = resolvedRelativePaths(id)
        var restored: [[String: Any]] = []
        for relative in paths {
            let url = try safeURL(relativePath: relative)
            guard let backup = latestBackup(for: url) else { continue }
            let data = try Data(contentsOf: backup)
            let mode = originalMode(url) ?? 0o600
            try writeAtomic(data, to: url, mode: mode)
            restored.append([
                "path": url.path,
                "displayPath": tildePath(url.path),
                "backup": backup.path,
            ])
        }
        guard !restored.isEmpty else {
            throw IntegrationWriterError("Для этой интеграции ещё нет резервных копий BYOK Dock.")
        }
        return [
            "ok": true,
            "id": id,
            "changed": true,
            "state": "restored",
            "restored": restored,
            "warnings": ["Файлы восстановлены из последних резервных копий BYOK Dock. Перезапустите приложение."],
        ]
    }

    func status(id: String) throws -> [String: Any] {
        guard Self.autoIDs.contains(id) else {
            throw IntegrationWriterError("Неизвестная интеграция.")
        }
        var entry = statusEntry(id)
        entry["ok"] = true
        entry["id"] = id
        entry["kind"] = "auto"
        entry["experimental"] = Self.experimentalIDs.contains(id)
        entry["delegated"] = id == "hermes"
        return entry
    }

    // MARK: - Валидация запроса

    func validate(_ request: IntegrationRequest) throws {
        guard Self.autoIDs.contains(request.id) else {
            throw IntegrationWriterError("Неизвестная интеграция.")
        }
        guard request.id != "hermes" else {
            throw IntegrationWriterError("Hermes Agent настраивается через синхронизацию Hermes.")
        }
        let aliasScalars = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789_-")
        guard !request.alias.isEmpty, request.alias.count <= 32,
              let first = request.alias.unicodeScalars.first,
              CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789").contains(first),
              request.alias.unicodeScalars.allSatisfy({ aliasScalars.contains($0) }) else {
            throw IntegrationWriterError("Некорректный alias провайдера.")
        }
        let modelScalars = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._:/@+-")
        guard !request.model.isEmpty, request.model.count <= 200,
              request.model.unicodeScalars.allSatisfy({ modelScalars.contains($0) }),
              request.model.hasPrefix(request.alias + "/"),
              request.model.count > request.alias.count + 1 else {
            throw IntegrationWriterError("Некорректный ID модели. Ожидается alias/model из /api/models.")
        }
        let prefix = "byokdock_"
        guard request.apiKey.hasPrefix(prefix), request.apiKey.count >= 16, request.apiKey.count <= 512 else {
            throw IntegrationWriterError("Некорректный byok-ключ.")
        }
        let keyScalars = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._~-")
        guard request.apiKey.dropFirst(prefix.count).unicodeScalars.allSatisfy({ keyScalars.contains($0) }) else {
            throw IntegrationWriterError("Некорректный byok-ключ.")
        }
        guard (1...65535).contains(request.port) else {
            throw IntegrationWriterError("Порт должен быть целым числом от 1 до 65535.")
        }
    }

    // MARK: - Планирование

    func buildPlan(_ request: IntegrationRequest) throws -> IntegrationPlan {
        do {
            switch request.id {
            case "opencode": return try planOpenCode(request)
            case "aider": return try planAider(request)
            case "goose": return try planGoose(request)
            case "crush": return try planCrush(request)
            case "qwen": return try planQwen(request)
            case "continue": return try planContinue(request)
            case "cline": return try planCline(request)
            case "roo": return try planRoo(request)
            case "kilo": return try planKilo(request)
            case "librechat": return try planLibreChat(request)
            case "hermes":
                throw IntegrationWriterError("Hermes Agent настраивается через синхронизацию Hermes.")
            default:
                throw IntegrationWriterError("Неизвестная интеграция.")
            }
        } catch let fallback as IntegrationFallback {
            return IntegrationPlan(files: [], warnings: [fallback.reason], supported: false, fallbackReason: fallback.reason)
        }
    }

    func baseURL(port: Int, id: String) -> String {
        return "http://127.0.0.1:\(port)/v1"
    }

    func markerObject(id: String) -> [String: Any] {
        [
            "managed": true,
            "managed_by": "BYOK_DOCK",
            "id": id,
            "version": Self.version,
        ]
    }

    // MARK: - Информация о файлах и статусы

    func resolvedRelativePaths(_ id: String) -> [String] {
        switch id {
        case "opencode":
            let jsonc = ".config/opencode/opencode.jsonc"
            let json = ".config/opencode/opencode.json"
            if safeExists(jsonc) { return [jsonc] }
            if safeExists(json) { return [json] }
            return [json]
        case "hermes": return [".hermes/config.yaml"]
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

    func statusEntry(_ id: String) -> [String: Any] {
        let paths = resolvedRelativePaths(id)
        var files: [[String: Any]] = []
        var configPath: String? = nil
        var latestBackupPath: String? = nil
        var allManaged = !paths.isEmpty
        var anyExists = false
        var errorMessage: String? = nil

        for relative in paths {
            do {
                let url = try safeURL(relativePath: relative)
                let exists = fm.fileExists(atPath: url.path)
                let backup = latestBackup(for: url)
                var managed = false
                if exists {
                    anyExists = true
                    let text = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
                    if id == "hermes" {
                        managed = text.contains("byok-dock-") || text.contains("BYOK Dock —")
                    } else if relative == "Library/Application Support/Code/User/settings.json" {
                        managed = text.contains("roo-cline.autoImportSettingsPath") && text.contains("byokdock")
                    } else {
                        managed = text.contains("BYOK_DOCK") || text.contains("_byokdock")
                    }
                }
                if !exists || !managed { allManaged = false }
                if configPath == nil { configPath = tildePath(url.path) }
                if let backup, latestBackupPath == nil { latestBackupPath = tildePath(backup.path) }
                files.append([
                    "path": url.path,
                    "displayPath": tildePath(url.path),
                    "exists": exists,
                    "managed": managed,
                    "hasBackup": backup != nil,
                    "latestBackup": backup.map { tildePath($0.path) } ?? NSNull(),
                ])
            } catch {
                errorMessage = (error as? IntegrationWriterError)?.message ?? "Некорректный путь конфигурации."
                allManaged = false
                files.append([
                    "path": relative,
                    "displayPath": "~/" + relative,
                    "exists": false,
                    "managed": false,
                    "hasBackup": false,
                    "latestBackup": NSNull(),
                ])
            }
        }

        var state = allManaged ? "connected" : "notConnected"
        var fallbackReason: String? = nil
        if let reason = probeFallback(id), !allManaged {
            state = "fallback"
            fallbackReason = reason
        }
        if let errorMessage {
            state = "error"
            fallbackReason = errorMessage
        }

        var dict: [String: Any] = [
            "configPaths": paths.map { "~/" + $0 },
            "configPath": configPath ?? (paths.first.map { "~/" + $0 } ?? ""),
            "exists": anyExists,
            "managed": allManaged,
            "hasBackup": latestBackupPath != nil,
            "latestBackup": latestBackupPath ?? NSNull(),
            "state": state,
            "restartRequired": allManaged,
            "files": files,
            "version": Self.version,
        ]
        if let fallbackReason {
            dict["reason"] = fallbackReason
            dict["fallback"] = state == "fallback"
        }
        return dict
    }

    private func probeFallback(_ id: String) -> String? {
        guard Self.experimentalIDs.contains(id) else { return nil }
        switch id {
        case "cline":
            guard let relative = resolvedRelativePaths(id).first,
                  let url = try? safeURL(relativePath: relative),
                  fm.fileExists(atPath: url.path),
                  let text = try? String(contentsOf: url, encoding: .utf8) else { return nil }
            guard let root = IntegrationJSONC.parseObject(text) else {
                return "Файл providers.json не разобран как JSON — используйте копирование."
            }
            return Self.clineSchemaReason(root)
        case "kilo":
            guard let relative = resolvedRelativePaths(id).first,
                  let url = try? safeURL(relativePath: relative),
                  fm.fileExists(atPath: url.path),
                  let text = try? String(contentsOf: url, encoding: .utf8) else { return nil }
            guard let root = IntegrationJSONC.parseObject(text) else {
                return "Файл kilo.jsonc не разобран как JSONC — используйте копирование."
            }
            return Self.kiloSchemaReason(root)
        case "roo":
            let paths = resolvedRelativePaths(id)
            guard let exportRelative = paths.first,
                  let exportURL = try? safeURL(relativePath: exportRelative),
                  fm.fileExists(atPath: exportURL.path),
                  let text = try? String(contentsOf: exportURL, encoding: .utf8) else { return nil }
            guard let root = IntegrationJSONC.parseObject(text) else {
                return "Файл roo-code-settings.json не разобран как JSON — используйте копирование."
            }
            return Self.rooSchemaReason(root)
        case "goose":
            let paths = resolvedRelativePaths(id)
            guard let configRelative = paths.first,
                  let configURL = try? safeURL(relativePath: configRelative),
                  fm.fileExists(atPath: configURL.path),
                  let text = try? String(contentsOf: configURL, encoding: .utf8) else { return nil }
            return Self.gooseSchemaReason(text)
        default:
            return nil
        }
    }

    // MARK: - Файловые операции

    func safeExists(_ relativePath: String) -> Bool {
        guard let url = try? safeURL(relativePath: relativePath) else { return false }
        return fm.fileExists(atPath: url.path)
    }

    func safeURL(relativePath: String) throws -> URL {
        guard !relativePath.isEmpty, !relativePath.hasPrefix("/"),
              !relativePath.contains("\\"), !relativePath.contains("\0") else {
            throw IntegrationWriterError("Некорректный путь конфигурации.")
        }
        let components = relativePath.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard !components.isEmpty, components.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else {
            throw IntegrationWriterError("Путь конфигурации выходит за пределы домашнего каталога.")
        }
        let base = resolvedHome
        var current = base
        for component in components {
            let next = current.appendingPathComponent(component)
            if isSymlink(next.path) {
                let resolved = next.resolvingSymlinksInPath().standardizedFileURL
                guard isInside(resolved, base) else {
                    throw IntegrationWriterError("Путь конфигурации выходит за пределы домашнего каталога (symlink).")
                }
                current = resolved
            } else {
                current = next
            }
        }
        let result = current.standardizedFileURL
        guard isInside(result, base) else {
            throw IntegrationWriterError("Путь конфигурации выходит за пределы домашнего каталога.")
        }
        return result
    }

    func isInside(_ url: URL, _ base: URL) -> Bool {
        let path = url.standardizedFileURL.path
        let basePath = base.standardizedFileURL.path
        return path == basePath || path.hasPrefix(basePath.hasSuffix("/") ? basePath : basePath + "/")
    }

    func isSymlink(_ path: String) -> Bool {
        var st = stat()
        guard lstat(path, &st) == 0 else { return false }
        return (st.st_mode & S_IFMT) == S_IFLNK
    }

    func ensureParentDirectory(for url: URL) throws {
        let dir = url.deletingLastPathComponent()
        guard isInside(dir.standardizedFileURL, resolvedHome) else {
            throw IntegrationWriterError("Родительский каталог вне домашнего каталога.")
        }
        let basePath = resolvedHome.path
        let dirPath = dir.standardizedFileURL.path
        guard dirPath.hasPrefix(basePath) else {
            throw IntegrationWriterError("Родительский каталог вне домашнего каталога.")
        }
        var relative = String(dirPath.dropFirst(basePath.count))
        if relative.hasPrefix("/") { relative.removeFirst() }
        var current = resolvedHome
        if relative.isEmpty { return }
        for component in relative.split(separator: "/").map(String.init) {
            current.appendPathComponent(component)
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: current.path, isDirectory: &isDir) {
                guard isDir.boolValue else {
                    throw IntegrationWriterError("Родительский путь не является каталогом: \(tildePath(current.path))")
                }
            } else {
                try fm.createDirectory(at: current, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: current.path)
            }
        }
    }

    func originalMode(_ url: URL) -> Int? {
        guard let attrs = try? fm.attributesOfItem(atPath: url.path),
              let number = attrs[.posixPermissions] as? NSNumber else { return nil }
        return number.intValue & 0o777
    }

    func tildePath(_ path: String) -> String {
        let home = homeDirectory.path
        if path == home { return "~" }
        if path.hasPrefix(home + "/") {
            return "~" + String(path.dropFirst(home.count))
        }
        return path
    }

    func makeFilePlan(
        relativePath: String,
        format: IntegrationFileFormat,
        content: String,
        summary: String,
        warnings: [String] = []
    ) throws -> IntegrationFilePlan {
        let url = try safeURL(relativePath: relativePath)
        let exists = fm.fileExists(atPath: url.path)
        var originalContent: String? = nil
        var originalModeValue: Int? = nil
        if exists {
            guard let data = try? Data(contentsOf: url) else {
                throw IntegrationWriterError("Не удалось прочитать \(tildePath(url.path)).")
            }
            guard data.count <= 4_000_000 else {
                throw IntegrationWriterError("Файл \(tildePath(url.path)) слишком большой.")
            }
            originalContent = String(data: data, encoding: .utf8)
            originalModeValue = originalMode(url)
        }
        switch format {
        case .json:
            guard IntegrationJSONC.parseObjectStrict(content) != nil else {
                throw IntegrationWriterError("Сформирован некорректный JSON для \(tildePath(url.path)).")
            }
        case .jsonc:
            guard IntegrationJSONC.parseObject(content) != nil else {
                throw IntegrationWriterError("Сформирован некорректный JSONC для \(tildePath(url.path)).")
            }
        case .yaml:
            if let error = IntegrationYAML.validate(content) {
                throw IntegrationWriterError("Сформирован некорректный YAML: \(error)")
            }
        case .bash:
            try validateBashSyntax(content)
        case .dotenv:
            guard !content.contains("\0") else {
                throw IntegrationWriterError("Сформирован некорректный .env.")
            }
        }
        let action: String
        if !exists {
            action = "create"
        } else if originalContent == content {
            action = "unchanged"
        } else {
            action = "update"
        }
        return IntegrationFilePlan(
            url: url,
            relativePath: relativePath,
            action: action,
            content: content,
            originalContent: originalContent,
            originalMode: originalModeValue,
            summary: summary,
            warnings: warnings
        )
    }

    func validateBashSyntax(_ content: String) throws {
        let tempDir = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let temp = tempDir.appendingPathComponent("byokdock-crush-\(UUID().uuidString).sh")
        defer { try? fm.removeItem(at: temp) }
        do {
            try Data(content.utf8).write(to: temp, options: [])
            try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: temp.path)
        } catch {
            throw IntegrationWriterError("Не удалось подготовить проверку синтаксиса Bash.")
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/bash")
        process.arguments = ["-n", temp.path]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        do {
            try process.run()
            process.waitUntilExit()
        } catch {
            throw IntegrationWriterError("Не удалось проверить синтаксис Bash.")
        }
        if process.terminationStatus != 0 {
            throw IntegrationWriterError("Сгенерированный блок crushrc не прошёл bash -n.")
        }
    }

    // MARK: - Бэкапы и атомарная запись

    func backupFiles(for url: URL) -> [URL] {
        let dir = url.deletingLastPathComponent()
        let prefix = url.lastPathComponent + ".byokdock.bak-"
        guard let entries = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return [] }
        return entries.filter { $0.lastPathComponent.hasPrefix(prefix) }
    }

    func latestBackup(for url: URL) -> URL? {
        let candidates = backupFiles(for: url)
        guard !candidates.isEmpty else { return nil }
        let sorted = candidates.sorted { lhs, rhs in
            let lDate = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? Date.distantPast
            let rDate = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? Date.distantPast
            if lDate != rDate { return lDate < rDate }
            return lhs.lastPathComponent < rhs.lastPathComponent
        }
        return sorted.last
    }

    func createBackup(for url: URL) throws -> URL {
        let data = try Data(contentsOf: url)
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone.current
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let stamp = formatter.string(from: now())
        let dir = url.deletingLastPathComponent()
        let baseName = "\(url.lastPathComponent).byokdock.bak-\(stamp)"
        var candidate = dir.appendingPathComponent(baseName)
        var counter = 2
        while fm.fileExists(atPath: candidate.path) {
            candidate = dir.appendingPathComponent("\(baseName)-\(counter)")
            counter += 1
            if counter > 1000 {
                throw IntegrationWriterError("Не удалось подобрать имя резервной копии.")
            }
        }
        try data.write(to: candidate, options: [])
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: candidate.path)
        return candidate
    }

    func writeAtomic(_ data: Data, to url: URL, mode: Int) throws {
        try ensureParentDirectory(for: url)
        let dir = url.deletingLastPathComponent()
        let temp = dir.appendingPathComponent(".\(url.lastPathComponent).byokdock-tmp-\(UUID().uuidString)")
        do {
            try data.write(to: temp, options: [])
            try fm.setAttributes([.posixPermissions: mode], ofItemAtPath: temp.path)
            if rename(temp.path, url.path) != 0 {
                throw IntegrationWriterError("Не удалось атомарно записать \(tildePath(url.path)).")
            }
        } catch {
            try? fm.removeItem(at: temp)
            throw error
        }
    }

    private struct ApplyOutcome {
        let changed: Bool
        let backups: [String: String]
    }

    private func execute(_ plan: IntegrationPlan) throws -> ApplyOutcome {
        let changedPlans = plan.files.filter { $0.action != "unchanged" }
        guard !changedPlans.isEmpty else {
            return ApplyOutcome(changed: false, backups: [:])
        }
        var backups: [String: String] = [:]
        var written: [(file: IntegrationFilePlan, backup: URL?)] = []
        do {
            for file in changedPlans {
                var backupURL: URL? = nil
                if file.action == "update" {
                    backupURL = try createBackup(for: file.url)
                    backups[file.url.path] = backupURL?.path
                }
                let mode = file.originalMode ?? 0o600
                try writeAtomic(Data(file.content.utf8), to: file.url, mode: mode)
                written.append((file, backupURL))
            }
            return ApplyOutcome(changed: true, backups: backups)
        } catch {
            // Откат: восстанавливаем уже записанные файлы и убираем созданные бэкапы.
            for item in written.reversed() {
                if let original = item.file.originalContent {
                    let mode = item.file.originalMode ?? 0o600
                    try? writeAtomic(Data(original.utf8), to: item.file.url, mode: mode)
                } else {
                    try? fm.removeItem(at: item.file.url)
                }
                if let backup = item.backup {
                    try? fm.removeItem(at: backup)
                    backups.removeValue(forKey: item.file.url.path)
                }
            }
            if let writerError = error as? IntegrationWriterError {
                throw writerError
            }
            throw IntegrationWriterError("Не удалось записать конфигурацию. Изменения отменены.")
        }
    }

    func redactSecrets(_ text: String, key: String) -> String {
        var result = text
        if key.count >= 8 {
            result = result.replacingOccurrences(of: key, with: "byokdock_••••••••")
        }
        if let regex = try? NSRegularExpression(pattern: "byokdock_[A-Za-z0-9._~-]{8,}") {
            let range = NSRange(result.startIndex..<result.endIndex, in: result)
            result = regex.stringByReplacingMatches(in: result, options: [], range: range, withTemplate: "byokdock_••••••••")
        }
        return result
    }
}
