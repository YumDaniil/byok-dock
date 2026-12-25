import Foundation

/// Формат конфигурационного файла интеграции.
enum IntegrationFileFormat {
    case json
    case jsonc
    case yaml
    case bash
    case dotenv
}

/// План изменения одного файла (dry-run и применение).
struct IntegrationFilePlan {
    let url: URL
    let relativePath: String
    let action: String // create | update | unchanged
    let content: String
    let originalContent: String?
    let originalMode: Int?
    let summary: String
    let warnings: [String]
}

/// План интеграции целиком.
struct IntegrationPlan {
    let files: [IntegrationFilePlan]
    let warnings: [String]
    let supported: Bool
    let fallbackReason: String?

    var changed: Bool {
        files.contains { $0.action != "unchanged" }
    }
}

enum IntegrationJSONC {
    /// Убирает комментарии и висячие запятые вне строк — для чтения JSONC как JSON.
    static func strip(_ text: String) -> String? {
        let source = text as NSString
        var out: [unichar] = []
        out.reserveCapacity(source.length)
        var i = 0
        let n = source.length
        var inString = false
        var escaped = false

        func nextSignificant(after start: Int) -> Int {
            var j = start
            while j < n {
                let c = source.character(at: j)
                if c == 32 || c == 9 || c == 10 || c == 13 { j += 1; continue }
                if c == 47, j + 1 < n {
                    let c2 = source.character(at: j + 1)
                    if c2 == 47 {
                        j += 2
                        while j < n && source.character(at: j) != 10 { j += 1 }
                        continue
                    }
                    if c2 == 42 {
                        j += 2
                        while j + 1 < n && !(source.character(at: j) == 42 && source.character(at: j + 1) == 47) { j += 1 }
                        j = min(n, j + 2)
                        continue
                    }
                }
                break
            }
            return j
        }

        while i < n {
            let c = source.character(at: i)
            if inString {
                out.append(c)
                if escaped {
                    escaped = false
                } else if c == 92 {
                    escaped = true
                } else if c == 34 {
                    inString = false
                }
                i += 1
                continue
            }
            if c == 34 {
                inString = true
                out.append(c)
                i += 1
                continue
            }
            if c == 47, i + 1 < n {
                let c2 = source.character(at: i + 1)
                if c2 == 47 {
                    i += 2
                    while i < n && source.character(at: i) != 10 { i += 1 }
                    continue
                }
                if c2 == 42 {
                    i += 2
                    while i + 1 < n && !(source.character(at: i) == 42 && source.character(at: i + 1) == 47) { i += 1 }
                    i = min(n, i + 2)
                    out.append(32)
                    continue
                }
            }
            if c == 44 {
                let next = nextSignificant(after: i + 1)
                if next < n {
                    let ch = source.character(at: next)
                    if ch == 125 || ch == 93 {
                        i += 1
                        continue
                    }
                }
            }
            out.append(c)
            i += 1
        }
        return String(utf16CodeUnits: out, count: out.count)
    }

    static func hasComments(_ text: String) -> Bool {
        let source = text as NSString
        let n = source.length
        var i = 0
        var inString = false
        var escaped = false
        while i < n {
            let c = source.character(at: i)
            if inString {
                if escaped { escaped = false }
                else if c == 92 { escaped = true }
                else if c == 34 { inString = false }
                i += 1
                continue
            }
            if c == 34 { inString = true; i += 1; continue }
            if c == 47, i + 1 < n {
                let c2 = source.character(at: i + 1)
                if c2 == 47 || c2 == 42 { return true }
            }
            i += 1
        }
        return false
    }

    static func parseObject(_ text: String) -> [String: Any]? {
        guard let stripped = strip(text), let data = stripped.data(using: .utf8) else { return nil }
        guard let value = try? JSONSerialization.jsonObject(with: data) else { return nil }
        return value as? [String: Any]
    }

    static func parseObjectStrict(_ text: String) -> [String: Any]? {
        guard let data = text.data(using: .utf8) else { return nil }
        guard let value = try? JSONSerialization.jsonObject(with: data) else { return nil }
        return value as? [String: Any]
    }

    static func serialize(_ object: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]),
              var text = String(data: data, encoding: .utf8) else {
            return "{}\n"
        }
        if !text.hasSuffix("\n") { text += "\n" }
        return text
    }

    static func compact(_ value: Any) -> String? {
        guard JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8) else { return nil }
        return text
    }

    static func stringLiteral(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value], options: []),
              let text = String(data: data, encoding: .utf8),
              text.count >= 2 else {
            return "\"\""
        }
        return String(text.dropFirst().dropLast())
    }

    static func escapeKey(_ key: String) -> String {
        stringLiteral(key)
    }

    static func addHeaderMarker(_ text: String, id: String) -> String {
        if text.contains("BYOK_DOCK") { return text }
        var result = "// BYOK_DOCK_BEGIN \(id)\n" + text
        if !result.hasSuffix("\n") { result += "\n" }
        result += "// BYOK_DOCK_END \(id)\n"
        return result
    }

    private struct Member {
        let key: String
        let keyStart: Int
        let valueStart: Int
        let valueEnd: Int
    }

    private struct Scanner {
        let s: NSString
        let n: Int

        init(_ text: String) {
            self.s = text as NSString
            self.n = s.length
        }

        func isSpace(_ c: unichar) -> Bool {
            c == 32 || c == 9 || c == 10 || c == 13
        }

        func skipTrivia(_ start: Int) -> Int {
            var i = start
            while i < n {
                let c = s.character(at: i)
                if isSpace(c) { i += 1; continue }
                if c == 47, i + 1 < n {
                    let c2 = s.character(at: i + 1)
                    if c2 == 47 {
                        i += 2
                        while i < n && s.character(at: i) != 10 { i += 1 }
                        continue
                    }
                    if c2 == 42 {
                        i += 2
                        while i + 1 < n && !(s.character(at: i) == 42 && s.character(at: i + 1) == 47) { i += 1 }
                        i = min(n, i + 2)
                        continue
                    }
                }
                break
            }
            return i
        }

        func scanString(_ start: Int) -> Int? {
            guard start < n, s.character(at: start) == 34 else { return nil }
            var i = start + 1
            while i < n {
                let c = s.character(at: i)
                if c == 92 { i += 2; continue }
                if c == 34 { return i + 1 }
                i += 1
            }
            return nil
        }

        func scanValue(_ start: Int) -> Int? {
            let i = skipTrivia(start)
            guard i < n else { return nil }
            let c = s.character(at: i)
            if c == 34 { return scanString(i) }
            if c == 123 || c == 91 {
                var depth = 0
                var j = i
                while j < n {
                    let ch = s.character(at: j)
                    if ch == 34 {
                        guard let end = scanString(j) else { return nil }
                        j = end
                        continue
                    }
                    if ch == 47, j + 1 < n {
                        let c2 = s.character(at: j + 1)
                        if c2 == 47 {
                            j += 2
                            while j < n && s.character(at: j) != 10 { j += 1 }
                            continue
                        }
                        if c2 == 42 {
                            j += 2
                            while j + 1 < n && !(s.character(at: j) == 42 && s.character(at: j + 1) == 47) { j += 1 }
                            j = min(n, j + 2)
                            continue
                        }
                    }
                    if ch == 123 || ch == 91 { depth += 1 }
                    else if ch == 125 || ch == 93 {
                        depth -= 1
                        if depth == 0 { return j + 1 }
                    }
                    j += 1
                }
                return nil
            }
            var j = i
            while j < n {
                let ch = s.character(at: j)
                if isSpace(ch) || ch == 44 || ch == 125 || ch == 93 { break }
                if ch == 47, j + 1 < n {
                    let c2 = s.character(at: j + 1)
                    if c2 == 47 || c2 == 42 { break }
                }
                j += 1
            }
            return j > i ? j : nil
        }

        func members(inObject range: Range<Int>) -> [Member]? {
            guard range.lowerBound < range.upperBound,
                  s.character(at: range.lowerBound) == 123,
                  s.character(at: range.upperBound - 1) == 125 else { return nil }
            var result: [Member] = []
            var i = skipTrivia(range.lowerBound + 1)
            let end = range.upperBound - 1
            while i < end {
                let c = s.character(at: i)
                if c == 125 { break }
                guard c == 34, let keyEnd = scanString(i) else { return nil }
                let rawKey = s.substring(with: NSRange(location: i, length: keyEnd - i))
                guard let data = rawKey.data(using: .utf8),
                      let key = (try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])) as? String else { return nil }
                var j = skipTrivia(keyEnd)
                guard j < end, s.character(at: j) == 58 else { return nil }
                j = skipTrivia(j + 1)
                guard let valueEnd = scanValue(j) else { return nil }
                result.append(Member(key: key, keyStart: i, valueStart: j, valueEnd: valueEnd))
                i = skipTrivia(valueEnd)
                if i < end, s.character(at: i) == 44 {
                    i = skipTrivia(i + 1)
                    continue
                }
                if i < end, s.character(at: i) == 125 { break }
                if i < end { return nil }
            }
            return result
        }

        func memberIndent(inObject range: Range<Int>, keyStart: Int) -> String {
            let ns = s as NSString
            var lineStart = keyStart
            while lineStart > range.lowerBound, ns.character(at: lineStart - 1) != 10 { lineStart -= 1 }
            if lineStart >= keyStart { return "  " }
            let prefix = ns.substring(with: NSRange(location: lineStart, length: keyStart - lineStart))
            if !prefix.isEmpty, prefix.allSatisfy({ $0 == " " || $0 == "\t" }) {
                return prefix
            }
            return "  "
        }
    }

    private static func nestedJSON(path: [String], valueJSON: String) -> String {
        var result = valueJSON
        for key in path.reversed() {
            result = "{\(escapeKey(key)): \(result)}"
        }
        return result
    }

    /// Устанавливает (или добавляет) член объекта по пути ключей, сохраняя комментарии и форматирование.
    static func setMember(in text: String, path: [String], valueJSON: String, markerComment: String? = nil) -> String? {
        guard !path.isEmpty else { return nil }
        let scanner = Scanner(text)
        let rootStart = scanner.skipTrivia(0)
        guard let rootEnd = scanner.scanValue(rootStart) else { return nil }
        guard rootStart < rootEnd, scanner.s.character(at: rootStart) == 123 else { return nil }
        return setMemberInObject(text: text, objectRange: rootStart..<rootEnd, path: path, valueJSON: valueJSON, markerComment: markerComment)
    }

    private static func setMemberInObject(
        text: String,
        objectRange: Range<Int>,
        path: [String],
        valueJSON: String,
        markerComment: String?
    ) -> String? {
        let scanner = Scanner(text)
        guard let members = scanner.members(inObject: objectRange) else { return nil }
        let key = path[0]
        let existing = members.first { $0.key == key }
        if path.count == 1 {
            if let member = existing {
                let ns = text as NSString
                guard member.valueStart >= 0, member.valueEnd <= ns.length else { return nil }
                return ns.replacingCharacters(in: NSRange(location: member.valueStart, length: member.valueEnd - member.valueStart), with: valueJSON)
            }
            let indent: String
            if let first = members.first {
                indent = scanner.memberIndent(inObject: objectRange, keyStart: first.keyStart)
            } else {
                indent = "  "
            }
            let comment = markerComment.map { "\(indent)\($0)\n" } ?? ""
            let memberText = "\(comment)\(indent)\(escapeKey(key)): \(valueJSON)"
            let ns = text as NSString
            if let last = members.last {
                let insertion = ",\n" + memberText
                return ns.replacingCharacters(in: NSRange(location: last.valueEnd, length: 0), with: insertion)
            }
            let insertion = "\n" + memberText + "\n"
            return ns.replacingCharacters(in: NSRange(location: objectRange.lowerBound + 1, length: 0), with: insertion)
        }
        let tail = Array(path.dropFirst())
        if let member = existing {
            let start = scanner.skipTrivia(member.valueStart)
            guard start < member.valueEnd, scanner.s.character(at: start) == 123 else { return nil }
            let ns = text as NSString
            let subRange = NSRange(location: member.valueStart, length: member.valueEnd - member.valueStart)
            let sub = ns.substring(with: subRange)
            guard let updatedSub = setMember(in: sub, path: tail, valueJSON: valueJSON, markerComment: markerComment) else { return nil }
            return ns.replacingCharacters(in: subRange, with: updatedSub)
        }
        // Вставляем вложенный объект целиком.
        let nested = nestedJSON(path: tail, valueJSON: valueJSON)
        let indent: String
        if let first = members.first {
            indent = scanner.memberIndent(inObject: objectRange, keyStart: first.keyStart)
        } else {
            indent = "  "
        }
        let comment = markerComment.map { "\(indent)\($0)\n" } ?? ""
        let memberText = "\(comment)\(indent)\(escapeKey(key)): \(nested)"
        let ns = text as NSString
        if let last = members.last {
            return ns.replacingCharacters(in: NSRange(location: last.valueEnd, length: 0), with: ",\n" + memberText)
        }
        return ns.replacingCharacters(in: NSRange(location: objectRange.lowerBound + 1, length: 0), with: "\n" + memberText + "\n")
    }
}

enum IntegrationYAML {
    static func quote(_ value: String) -> String {
        var out = "\""
        for scalar in value.unicodeScalars {
            switch scalar {
            case "\\": out += "\\\\"
            case "\"": out += "\\\""
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if scalar.value < 0x20 {
                    out += String(format: "\\u%04x", scalar.value)
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        return out + "\""
    }

    static func lines(_ text: String) -> [String] {
        if text.isEmpty { return [] }
        var parts = text.components(separatedBy: "\n")
        if parts.last == "" { parts.removeLast() }
        return parts
    }

    static func join(_ lines: [String]) -> String {
        if lines.isEmpty { return "" }
        return lines.joined(separator: "\n") + "\n"
    }

    static func indent(of line: String) -> Int {
        var count = 0
        for ch in line {
            if ch == " " { count += 1 }
            else if ch == "\t" { count += 4 }
            else { break }
        }
        return count
    }

    static func isBlank(_ line: String) -> Bool {
        line.trimmingCharacters(in: .whitespaces).isEmpty
    }

    static func isComment(_ line: String) -> Bool {
        line.trimmingCharacters(in: .whitespaces).hasPrefix("#")
    }

    static func topLevelKey(_ line: String) -> String? {
        guard !line.isEmpty, !line.hasPrefix(" "), !line.hasPrefix("\t"), !line.hasPrefix("#") else { return nil }
        guard let colon = line.firstIndex(of: ":") else { return nil }
        let key = line[..<colon].trimmingCharacters(in: .whitespaces)
        return key.isEmpty ? nil : key
    }

    static func topLevelValue(_ line: String) -> String? {
        guard let colon = line.firstIndex(of: ":") else { return nil }
        return String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
    }

    /// Индекс первой строки после блока с отступом `baseIndent` (верхнеуровневый ключ на baseIndent).
    static func blockEnd(_ lines: [String], start: Int, baseIndent: Int) -> Int {
        var i = start + 1
        while i < lines.count {
            let line = lines[i]
            if isBlank(line) { i += 1; continue }
            let ind = indent(of: line)
            if ind > baseIndent { i += 1; continue }
            if isComment(line) {
                // Комментарий на том же уровне может быть внутри блока; смотрим на следующую значимую строку.
                var j = i + 1
                while j < lines.count, isBlank(lines[j]) || isComment(lines[j]) { j += 1 }
                if j < lines.count, indent(of: lines[j]) > baseIndent {
                    i += 1
                    continue
                }
            }
            break
        }
        return i
    }

    /// Последняя значимая строка блока (для вставки перед ней/после неё).
    static func lastContentIndex(_ lines: [String], start: Int, end: Int, baseIndent: Int) -> Int {
        var last = -1
        var i = start + 1
        while i < end {
            let line = lines[i]
            if !isBlank(line), !isComment(line), indent(of: line) > baseIndent {
                last = i
            }
            i += 1
        }
        return last
    }

    static func removeMarkedBlock(_ lines: [String], begin: String, end: String) throws -> [String] {
        var out: [String] = []
        var i = 0
        while i < lines.count {
            if lines[i].contains(begin) {
                var j = i + 1
                var found = false
                while j < lines.count {
                    if lines[j].contains(end) {
                        found = true
                        break
                    }
                    j += 1
                }
                guard found else {
                    throw IntegrationWriterError("Повреждённый блок BYOK_DOCK в конфигурации (нет \(end)).")
                }
                i = j + 1
                continue
            }
            out.append(lines[i])
            i += 1
        }
        return out
    }

    /// Простая проверка YAML: без табуляции в отступах, верхнеуровневые ключи уникальны.
    static func validate(_ text: String) -> String? {
        let lines = lines(text)
        var topKeys = Set<String>()
        for (index, line) in lines.enumerated() {
            if line.contains("\t") {
                return "Строка \(index + 1): табуляция в YAML недопустима."
            }
            if let key = topLevelKey(line) {
                if topKeys.contains(key) {
                    return "Дублирующийся ключ \(key) на верхнем уровне YAML."
                }
                topKeys.insert(key)
            }
        }
        return nil
    }
}

enum IntegrationShell {
    static func singleQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
