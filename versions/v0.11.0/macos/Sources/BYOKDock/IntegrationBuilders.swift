import Foundation

extension IntegrationWriter {
    func displayName(for model: String) -> String {
        guard let slash = model.lastIndex(of: "/") else { return model }
        return String(model[model.index(after: slash)...])
    }

    func readExistingText(_ relativePath: String) throws -> String? {
        let url = try safeURL(relativePath: relativePath)
        guard fm.fileExists(atPath: url.path) else { return nil }
        let data = try Data(contentsOf: url)
        guard data.count <= 4_000_000 else {
            throw IntegrationWriterError("Файл \(tildePath(url.path)) слишком большой.")
        }
        guard let text = String(data: data, encoding: .utf8) else {
            throw IntegrationWriterError("Файл \(tildePath(url.path)) не является текстом UTF-8.")
        }
        return text
    }

    func planSingle(
        id: String,
        relativePath: String,
        format: IntegrationFileFormat,
        content: String,
        summary: String,
        warnings: [String]
    ) throws -> IntegrationPlan {
        let file = try makeFilePlan(
            relativePath: relativePath,
            format: format,
            content: content,
            summary: summary,
            warnings: warnings
        )
        return IntegrationPlan(files: [file], warnings: warnings, supported: true, fallbackReason: nil)
    }

    static func intValue(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let intValue = number.intValue
        guard number.doubleValue == Double(intValue) else { return nil }
        return intValue
    }

    static func isDictionary(_ value: Any?) -> Bool {
        return value is [String: Any]
    }

    static func isString(_ value: Any?) -> Bool {
        return value is String
    }

    // MARK: - OpenCode

    func planOpenCode(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let relative = resolvedRelativePaths("opencode").first ?? ".config/opencode/opencode.json"
        let format: IntegrationFileFormat = relative.hasSuffix(".jsonc") ? .jsonc : .json
        let existing = try readExistingText(relative)
        var existingObject: [String: Any]? = nil
        if let existing {
            guard let parsed = IntegrationJSONC.parseObject(existing) else {
                throw IntegrationWriterError("Не удалось разобрать \(tildePath(relative)) как JSON/JSONC.")
            }
            existingObject = parsed
            if let providers = parsed["providers"], !Self.isDictionary(providers) {
                throw IntegrationWriterError("Поле providers в opencode.json не является объектом.")
            }
            if let provider = parsed["provider"], !Self.isDictionary(provider) {
                throw IntegrationWriterError("Поле provider в opencode.json не является объектом.")
            }
        }
        let useV1 = existingObject != nil && existingObject?["providers"] == nil && existingObject?["provider"] != nil
        let base = baseURL(port: request.port, id: "opencode")
        let modelName = displayName(for: request.model)
        let provider: [String: Any]
        if useV1 {
            provider = [
                "_byokdock": markerObject(id: "opencode"),
                "npm": "@ai-sdk/openai-compatible",
                "name": "BYOK Dock",
                "options": [
                    "baseURL": base,
                    "apiKey": request.apiKey,
                ],
                "models": [
                    request.model: ["name": modelName],
                ],
            ]
        } else {
            provider = [
                "_byokdock": markerObject(id: "opencode"),
                "name": "BYOK Dock",
                "env": ["BYOKDOCK_API_KEY"],
                "package": "@opencode/ai/providers/openai-compatible",
                "settings": [
                    "baseURL": base,
                    "apiKey": request.apiKey,
                ],
                "discovery": ["format": "openai"],
                "models": [
                    request.model: ["name": modelName],
                ],
            ]
        }
        let content: String
        do {
            guard let providerJSON = IntegrationJSONC.compact(provider) else {
                throw IntegrationWriterError("Не удалось сформировать провайдера OpenCode.")
            }
            let baseText = existing ?? "{\n}\n"
            guard let withModel = IntegrationJSONC.setMember(in: baseText, path: ["model"], valueJSON: IntegrationJSONC.stringLiteral("byokdock/\(request.model)")) else {
                throw IntegrationWriterError("Не удалось обновить model в opencode.json.")
            }
            let path = useV1 ? ["provider", "byokdock"] : ["providers", "byokdock"]
            guard let withProvider = IntegrationJSONC.setMember(in: withModel, path: path, valueJSON: providerJSON) else {
                throw IntegrationWriterError("Не удалось обновить провайдера byokdock в opencode.json.")
            }
            content = withProvider
        }
        let warnings = ["byokdock-ключ записывается в конфиг OpenCode открытым текстом."]
        return try planSingle(
            id: "opencode",
            relativePath: relative,
            format: format,
            content: content,
            summary: "Провайдер byokdock (OpenAI-compatible), baseURL \(base), model \(request.model)",
            warnings: warnings
        )
    }

    // MARK: - Aider

    func planAider(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let relative = ".aider.conf.yml"
        let existing = try readExistingText(relative)
        var lines: [String] = []
        if let existing {
            var parsed = try IntegrationYAML.removeMarkedBlock(
                IntegrationYAML.lines(existing),
                begin: "# BYOK_DOCK_BEGIN aider",
                end: "# BYOK_DOCK_END aider"
            )
            let managedKeys: Set<String> = ["model", "openai-api-base", "openai-api-key"]
            parsed = parsed.filter { line in
                guard let key = IntegrationYAML.topLevelKey(line) else { return true }
                return !managedKeys.contains(key)
            }
            lines = parsed
            while let last = lines.last, IntegrationYAML.isBlank(last) { lines.removeLast() }
        }
        let base = baseURL(port: request.port, id: "aider")
        let block = [
            "# BYOK_DOCK_BEGIN aider",
            "model: \(IntegrationYAML.quote("openai/\(request.model)"))",
            "openai-api-base: \(IntegrationYAML.quote(base))",
            "openai-api-key: \(IntegrationYAML.quote(request.apiKey))",
            "# BYOK_DOCK_END aider",
        ]
        if !lines.isEmpty { lines.append("") }
        lines.append(contentsOf: block)
        let content = IntegrationYAML.join(lines)
        let warnings = ["byokdock-ключ записывается в .aider.conf.yml открытым текстом."]
        return try planSingle(
            id: "aider",
            relativePath: relative,
            format: .yaml,
            content: content,
            summary: "model openai/\(request.model), openai-api-base \(base), openai-api-key",
            warnings: warnings
        )
    }

    // MARK: - Goose

    static func gooseSchemaReason(_ text: String) -> String? {
        let lines = IntegrationYAML.lines(text)
        for (index, line) in lines.enumerated() {
            guard let key = IntegrationYAML.topLevelKey(line) else { continue }
            if key == "providers" {
                let value = IntegrationYAML.topLevelValue(line) ?? ""
                if !value.isEmpty {
                    return "Схема config.yaml Goose (providers) не поддерживается — используйте копирование."
                }
                if index + 1 < lines.count {
                    let next = lines[index + 1]
                    if !IntegrationYAML.isBlank(next), !IntegrationYAML.isComment(next), IntegrationYAML.indent(of: next) == 0 {
                        return "Пустой блок providers в config.yaml Goose — используйте копирование."
                    }
                }
                for child in lines.dropFirst(index + 1) {
                    if IntegrationYAML.isBlank(child) || IntegrationYAML.isComment(child) { continue }
                    if IntegrationYAML.indent(of: child) == 0 { break }
                    let trimmed = child.trimmingCharacters(in: .whitespaces)
                    if trimmed.hasPrefix("byokdock:") {
                        let rest = trimmed.dropFirst("byokdock:".count).trimmingCharacters(in: .whitespaces)
                        if !rest.isEmpty && !rest.hasPrefix("#") {
                            return "Запись providers.byokdock в config.yaml Goose имеет неожиданный формат."
                        }
                    }
                }
            }
        }
        return nil
    }

    func planGoose(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let configRelative = ".config/goose/config.yaml"
        let customRelative = ".config/goose/custom_providers/byokdock.json"
        let existingConfig = try readExistingText(configRelative)
        if let existingConfig, let reason = Self.gooseSchemaReason(existingConfig) {
            throw IntegrationFallback(reason: reason)
        }
        let existingCustomText = try readExistingText(customRelative)
        var custom: [String: Any] = [:]
        if let existingCustomText {
            guard let parsed = IntegrationJSONC.parseObject(existingCustomText) else {
                throw IntegrationFallback(reason: "Файл custom_providers/byokdock.json не разобран как JSON — используйте копирование.")
            }
            if let name = parsed["name"], !Self.isString(name) {
                throw IntegrationFallback(reason: "Поле name в custom provider Goose имеет неожиданный тип.")
            }
            if let name = parsed["name"] as? String, name != "byokdock" {
                throw IntegrationFallback(reason: "Custom provider Goose уже занят другим именем (\(name)).")
            }
            if let models = parsed["models"], !(models is [Any]) {
                throw IntegrationFallback(reason: "Поле models в custom provider Goose имеет неожиданный тип.")
            }
            custom = parsed
        }
        let base = baseURL(port: request.port, id: "goose")
        custom["_byokdock"] = markerObject(id: "goose")
        custom["name"] = "byokdock"
        custom["engine"] = "openai"
        custom["display_name"] = "BYOK Dock"
        custom["description"] = "Локальный шлюз BYOK Dock"
        custom["api_key_env"] = "BYOKDOCK_API_KEY"
        custom["base_url"] = base + "/chat/completions"
        custom["models"] = [["name": request.model, "context_limit": 128_000]]
        custom["supports_streaming"] = true
        custom["requires_auth"] = true
        let customContent = IntegrationJSONC.serialize(custom)

        var lines = existingConfig.map { IntegrationYAML.lines($0) } ?? []
        // Убираем старые управляемые блоки и прежнюю запись active_provider.
        lines = try IntegrationYAML.removeMarkedBlock(lines, begin: "# BYOK_DOCK_BEGIN goose-config", end: "# BYOK_DOCK_END goose-config")
        lines = try IntegrationYAML.removeMarkedBlock(lines, begin: "# BYOK_DOCK_BEGIN goose-provider", end: "# BYOK_DOCK_END goose-provider")
        lines = lines.filter { IntegrationYAML.topLevelKey($0) != "active_provider" }
        // Убираем старую запись providers.byokdock (даже без маркера).
        if let providersIndex = lines.firstIndex(where: { IntegrationYAML.topLevelKey($0) == "providers" }) {
            var i = providersIndex + 1
            while i < lines.count {
                let line = lines[i]
                if IntegrationYAML.isBlank(line) || IntegrationYAML.isComment(line) { i += 1; continue }
                let ind = IntegrationYAML.indent(of: line)
                if ind == 0 { break }
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.hasPrefix("byokdock:") {
                    let entryIndent = ind
                    lines.remove(at: i)
                    while i < lines.count {
                        let child = lines[i]
                        if IntegrationYAML.isBlank(child) { i += 1; continue }
                        let childIndent = IntegrationYAML.indent(of: child)
                        if childIndent > entryIndent { lines.remove(at: i); continue }
                        break
                    }
                    continue
                }
                i += 1
            }
        }
        while let last = lines.last, IntegrationYAML.isBlank(last) { lines.removeLast() }

        let providerBlock = [
            "  # BYOK_DOCK_BEGIN goose-provider",
            "  byokdock:",
            "    enabled: true",
            "    model: \(IntegrationYAML.quote(request.model))",
            "    configured: true",
            "  # BYOK_DOCK_END goose-provider",
        ]

        if let providersIndex = lines.firstIndex(where: { IntegrationYAML.topLevelKey($0) == "providers" }) {
            let end = IntegrationYAML.blockEnd(lines, start: providersIndex, baseIndent: 0)
            let lastContent = IntegrationYAML.lastContentIndex(lines, start: providersIndex, end: end, baseIndent: 0)
            let insertion = lastContent >= 0 ? lastContent + 1 : providersIndex + 1
            lines.insert(contentsOf: providerBlock, at: insertion)
        } else {
            lines.append("# BYOK_DOCK_BEGIN goose-config")
            lines.append("providers:")
            lines.append(contentsOf: providerBlock)
            lines.append("# BYOK_DOCK_END goose-config")
        }
        if let activeIndex = lines.firstIndex(where: { IntegrationYAML.topLevelKey($0) == "active_provider" }) {
            lines[activeIndex] = "active_provider: byokdock"
        } else {
            lines.append("active_provider: byokdock")
        }
        let configContent = IntegrationYAML.join(lines)

        let warnings = [
            "Ключ не записывается в конфиги Goose: используется переменная окружения BYOKDOCK_API_KEY (задайте её в окружении или через goose configure/keyring).",
        ]
        let configFile = try makeFilePlan(
            relativePath: configRelative,
            format: .yaml,
            content: configContent,
            summary: "active_provider byokdock, providers.byokdock (model \(request.model))",
            warnings: warnings
        )
        let customFile = try makeFilePlan(
            relativePath: customRelative,
            format: .json,
            content: customContent,
            summary: "custom provider byokdock, base_url \(base)/chat/completions, api_key_env BYOKDOCK_API_KEY",
            warnings: warnings
        )
        return IntegrationPlan(files: [configFile, customFile], warnings: warnings, supported: true, fallbackReason: nil)
    }

    // MARK: - Crush

    func planCrush(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let relative = ".config/crush/crushrc"
        let existing = try readExistingText(relative)
        var lines: [String] = []
        if let existing {
            lines = try IntegrationYAML.removeMarkedBlock(
                IntegrationYAML.lines(existing),
                begin: "# BYOK_DOCK_BEGIN crush",
                end: "# BYOK_DOCK_END crush"
            )
            while let last = lines.last, IntegrationYAML.isBlank(last) { lines.removeLast() }
        }
        let base = baseURL(port: request.port, id: "crush")
        let modelArg = "byokdock/\(request.model)"
        let block = [
            "# BYOK_DOCK_BEGIN crush",
            "provider add byokdock \\",
            "  --type completions \\",
            "  --base-url \(IntegrationShell.singleQuote(base)) \\",
            "  --api-key \(IntegrationShell.singleQuote(request.apiKey)) \\",
            "  --discover-models true",
            "model add \(IntegrationShell.singleQuote(modelArg)) \\",
            "  --name \(IntegrationShell.singleQuote(displayName(for: request.model)))",
            "# BYOK_DOCK_END crush",
        ]
        if !lines.isEmpty { lines.append("") }
        lines.append(contentsOf: block)
        let content = IntegrationYAML.join(lines)
        let warnings = ["byokdock-ключ записывается в исполняемый crushrc открытым текстом; блок проверяется через bash -n."]
        return try planSingle(
            id: "crush",
            relativePath: relative,
            format: .bash,
            content: content,
            summary: "provider add byokdock (type completions), model add \(modelArg)",
            warnings: warnings
        )
    }

    // MARK: - Qwen Code

    func planQwen(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let relative = ".qwen/settings.json"
        let existing = try readExistingText(relative)
        var root: [String: Any] = [:]
        var hadComments = false
        if let existing {
            hadComments = IntegrationJSONC.hasComments(existing)
            guard let parsed = IntegrationJSONC.parseObject(existing) else {
                throw IntegrationWriterError("Не удалось разобрать ~/.qwen/settings.json как JSON.")
            }
            root = parsed
        }
        var providers = root["modelProviders"] as? [String: Any] ?? [:]
        if let existingProviders = root["modelProviders"], !Self.isDictionary(existingProviders) {
            throw IntegrationWriterError("Поле modelProviders в settings.json не является объектом.")
        }
        var openai = providers["openai"] as? [Any] ?? []
        if let existingOpenAI = providers["openai"], !(existingOpenAI is [Any]) {
            throw IntegrationWriterError("Поле modelProviders.openai в settings.json не является массивом.")
        }
        openai = openai.filter { item in
            guard let dict = item as? [String: Any] else { return true }
            if dict["_byokdock"] != nil { return false }
            if let envKey = dict["envKey"] as? String, envKey == "BYOKDOCK_API_KEY" { return false }
            return true
        }
        openai.append([
            "_byokdock": markerObject(id: "qwen"),
            "id": request.model,
            "name": "\(displayName(for: request.model)) (BYOK Dock)",
            "baseUrl": baseURL(port: request.port, id: "qwen"),
            "envKey": "BYOKDOCK_API_KEY",
            "wireApi": "chat-completions",
        ])
        providers["openai"] = openai
        root["modelProviders"] = providers

        var env = root["env"] as? [String: Any] ?? [:]
        if let existingEnv = root["env"], !Self.isDictionary(existingEnv) {
            throw IntegrationWriterError("Поле env в settings.json не является объектом.")
        }
        env["BYOKDOCK_API_KEY"] = request.apiKey
        root["env"] = env

        var security = root["security"] as? [String: Any] ?? [:]
        if let existingSecurity = root["security"], !Self.isDictionary(existingSecurity) {
            throw IntegrationWriterError("Поле security в settings.json не является объектом.")
        }
        var auth = security["auth"] as? [String: Any] ?? [:]
        if let existingAuth = security["auth"], !Self.isDictionary(existingAuth) {
            throw IntegrationWriterError("Поле security.auth в settings.json не является объектом.")
        }
        auth["selectedType"] = "openai"
        security["auth"] = auth
        root["security"] = security

        var modelObj = root["model"] as? [String: Any] ?? [:]
        if let existingModel = root["model"], !Self.isDictionary(existingModel) {
            throw IntegrationWriterError("Поле model в settings.json не является объектом.")
        }
        modelObj["name"] = request.model
        root["model"] = modelObj
        root["_byokdock"] = markerObject(id: "qwen")

        let content = IntegrationJSONC.serialize(root)
        var warnings = ["byokdock-ключ записывается в settings.json (env.BYOKDOCK_API_KEY) открытым текстом."]
        if hadComments {
            warnings.append("Комментарии в исходном JSONC не сохранены: файл записан как обычный JSON (бэкап сохранён).")
        }
        return try planSingle(
            id: "qwen",
            relativePath: relative,
            format: .json,
            content: content,
            summary: "modelProviders.openai (baseUrl \(baseURL(port: request.port, id: "qwen"))), env.BYOKDOCK_API_KEY, model \(request.model)",
            warnings: warnings
        )
    }

    // MARK: - Continue

    static func usesResponsesByDefault(_ model: String) -> Bool {
        let tail = model.split(separator: "/").last.map(String.init) ?? model
        let lower = tail.lowercased()
        if lower.hasPrefix("gpt-5") { return true }
        guard lower.hasPrefix("o"), lower.count >= 2 else { return false }
        let second = lower[lower.index(after: lower.startIndex)]
        return second.isNumber
    }

    func planContinue(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let relative = ".continue/config.yaml"
        let existing = try readExistingText(relative)
        var lines: [String] = []
        if let existing {
            lines = try IntegrationYAML.removeMarkedBlock(
                IntegrationYAML.lines(existing),
                begin: "# BYOK_DOCK_BEGIN continue",
                end: "# BYOK_DOCK_END continue"
            )
        } else {
            lines = ["name: BYOK Dock", "version: 1.0.0", "schema: v1"]
        }
        while let last = lines.last, IntegrationYAML.isBlank(last) { lines.removeLast() }

        let base = baseURL(port: request.port, id: "continue")
        var modelLines = [
            "name: \(IntegrationYAML.quote("BYOK Dock (\(request.model))"))",
            "provider: openai",
            "model: \(IntegrationYAML.quote(request.model))",
            "apiBase: \(IntegrationYAML.quote(base))",
            "apiKey: \(IntegrationYAML.quote(request.apiKey))",
            "roles: [chat, edit, apply]",
            "capabilities: [tool_use]",
        ]
        if Self.usesResponsesByDefault(request.model) {
            modelLines.append("useResponsesApi: false")
        }

        func blockLines(indent: Int) -> [String] {
            let pad = String(repeating: " ", count: indent)
            var out = ["\(pad)# BYOK_DOCK_BEGIN continue"]
            for (index, line) in modelLines.enumerated() {
                if index == 0 {
                    out.append("\(pad)- \(line)")
                } else {
                    out.append("\(pad)  \(line)")
                }
            }
            out.append("\(pad)# BYOK_DOCK_END continue")
            return out
        }

        if let modelsIndex = lines.firstIndex(where: { IntegrationYAML.topLevelKey($0) == "models" }) {
            let value = IntegrationYAML.topLevelValue(lines[modelsIndex]) ?? ""
            if !value.isEmpty {
                if value == "[]" {
                    lines[modelsIndex] = "models:"
                } else {
                    throw IntegrationWriterError("Неподдерживаемый формат models в ~/.continue/config.yaml.")
                }
            }
            let end = IntegrationYAML.blockEnd(lines, start: modelsIndex, baseIndent: 0)
            var indent = 2
            for line in lines[(modelsIndex + 1)..<end] {
                if IntegrationYAML.isBlank(line) || IntegrationYAML.isComment(line) { continue }
                indent = IntegrationYAML.indent(of: line)
                break
            }
            let lastContent = IntegrationYAML.lastContentIndex(lines, start: modelsIndex, end: end, baseIndent: 0)
            let insertion = lastContent >= 0 ? lastContent + 1 : modelsIndex + 1
            lines.insert(contentsOf: blockLines(indent: indent), at: insertion)
        } else {
            lines.append("models:")
            lines.append(contentsOf: blockLines(indent: 2))
        }
        if !lines.contains(where: { IntegrationYAML.topLevelKey($0) == "schema" }) {
            lines.insert("schema: v1", at: 0)
        }
        let content = IntegrationYAML.join(lines)
        let warnings = ["byokdock-ключ записывается в ~/.continue/config.yaml открытым текстом."]
        return try planSingle(
            id: "continue",
            relativePath: relative,
            format: .yaml,
            content: content,
            summary: "models[]: provider openai, apiBase \(base), apiKey, model \(request.model), roles [chat, edit, apply]",
            warnings: warnings
        )
    }

    // MARK: - Cline

    static func clineSchemaReason(_ root: [String: Any]) -> String? {
        if let versionValue = root["version"] {
            guard let version = intValue(versionValue) else {
                return "Поле version в providers.json Cline имеет неожиданный тип — используйте копирование."
            }
            if version != 1 {
                return "Версия схемы providers.json Cline (\(version)) не поддерживается — используйте копирование."
            }
        }
        if let providers = root["providers"], !isDictionary(providers) {
            return "Поле providers в providers.json Cline не является объектом — используйте копирование."
        }
        if let providers = root["providers"] as? [String: Any],
           let entry = providers["openai-compatible"] {
            guard isDictionary(entry) else {
                return "Запись providers[\"openai-compatible\"] в Cline имеет неожиданный тип — используйте копирование."
            }
            if let dict = entry as? [String: Any], let settings = dict["settings"], !isDictionary(settings) {
                return "Поле settings провайдера openai-compatible в Cline имеет неожиданный тип — используйте копирование."
            }
        }
        return nil
    }

    func planCline(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let relative = ".cline/data/settings/providers.json"
        let existing = try readExistingText(relative)
        var root: [String: Any] = [:]
        if let existing {
            guard let parsed = IntegrationJSONC.parseObject(existing) else {
                throw IntegrationFallback(reason: "Файл providers.json Cline не разобран как JSON — используйте копирование.")
            }
            if let reason = Self.clineSchemaReason(parsed) {
                throw IntegrationFallback(reason: reason)
            }
            root = parsed
        }
        let base = baseURL(port: request.port, id: "cline")
        var providers = root["providers"] as? [String: Any] ?? [:]
        var provider = providers["openai-compatible"] as? [String: Any] ?? [:]
        var settings = provider["settings"] as? [String: Any] ?? [:]
        let desiredSettings: [String: Any] = [
            "provider": "openai-compatible",
            "apiKey": request.apiKey,
            "model": request.model,
            "baseUrl": base,
        ]
        let settingsEqual = NSDictionary(dictionary: settings).isEqual(to: desiredSettings)
        settings = desiredSettings
        let marker = markerObject(id: "cline")
        let markerEqual = (provider["_byokdock"] as? NSDictionary)?.isEqual(to: marker) ?? false
        let tokenSource = (provider["tokenSource"] as? String) ?? "manual"
        let existingUpdated = provider["updatedAt"] as? String
        let updatedAt: String
        if settingsEqual, markerEqual, existingUpdated != nil {
            updatedAt = existingUpdated ?? ""
        } else {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            updatedAt = formatter.string(from: now())
        }
        provider["settings"] = settings
        provider["_byokdock"] = marker
        provider["tokenSource"] = tokenSource
        provider["updatedAt"] = updatedAt
        providers["openai-compatible"] = provider
        root["version"] = Self.intValue(root["version"]) ?? 1
        root["lastUsedProvider"] = "openai-compatible"
        root["modes"] = root["modes"] as? [String: Any] ?? [:]
        root["providers"] = providers
        let content = IntegrationJSONC.serialize(root)
        let warnings = [
            "Экспериментальная интеграция Cline: схема providers.json неофициальная; ключ хранится открытым текстом. Требуется перезапуск Cline.",
        ]
        return try planSingle(
            id: "cline",
            relativePath: relative,
            format: .json,
            content: content,
            summary: "providers[\"openai-compatible\"].settings (baseUrl \(base), model \(request.model), apiKey), lastUsedProvider",
            warnings: warnings
        )
    }

    // MARK: - Roo Code

    static func rooSchemaReason(_ root: [String: Any]) -> String? {
        if let profiles = root["providerProfiles"], !isDictionary(profiles) {
            return "Поле providerProfiles в roo-code-settings.json не является объектом — используйте копирование."
        }
        guard let profiles = root["providerProfiles"] as? [String: Any] else { return nil }
        if let apiConfigs = profiles["apiConfigs"], !isDictionary(apiConfigs) {
            return "Поле providerProfiles.apiConfigs в Roo Code имеет неожиданный тип — используйте копирование."
        }
        if let apiConfigs = profiles["apiConfigs"] as? [String: Any],
           let config = apiConfigs["BYOK Dock"], !isDictionary(config) {
            return "Профиль BYOK Dock в Roo Code имеет неожиданный тип — используйте копирование."
        }
        if let current = profiles["currentApiConfigName"], !isString(current) {
            return "Поле currentApiConfigName в Roo Code имеет неожиданный тип — используйте копирование."
        }
        return nil
    }

    func planRoo(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let exportRelative = ".config/roo-code/roo-code-settings.json"
        let settingsRelative = "Library/Application Support/Code/User/settings.json"
        let existingExport = try readExistingText(exportRelative)
        var root: [String: Any] = [:]
        if let existingExport {
            guard let parsed = IntegrationJSONC.parseObject(existingExport) else {
                throw IntegrationFallback(reason: "Файл roo-code-settings.json не разобран как JSON — используйте копирование.")
            }
            if let reason = Self.rooSchemaReason(parsed) {
                throw IntegrationFallback(reason: reason)
            }
            root = parsed
        }
        let base = baseURL(port: request.port, id: "roo")
        var profiles = root["providerProfiles"] as? [String: Any] ?? [:]
        var apiConfigs = profiles["apiConfigs"] as? [String: Any] ?? [:]
        var config = apiConfigs["BYOK Dock"] as? [String: Any] ?? [:]
        config["id"] = "byok-dock"
        config["apiProvider"] = "openai"
        config["openAiBaseUrl"] = base
        config["openAiApiKey"] = request.apiKey
        config["openAiModelId"] = request.model
        var info = config["openAiCustomModelInfo"] as? [String: Any] ?? [:]
        info["contextWindow"] = 128_000
        info["maxTokens"] = 8192
        info["supportsImages"] = false
        info["supportsComputerUse"] = false
        config["openAiCustomModelInfo"] = info
        config["_byokdock"] = markerObject(id: "roo")
        apiConfigs["BYOK Dock"] = config
        profiles["currentApiConfigName"] = "BYOK Dock"
        profiles["apiConfigs"] = apiConfigs
        var modeConfigs = profiles["modeApiConfigs"] as? [String: Any] ?? [:]
        modeConfigs["code"] = "BYOK Dock"
        profiles["modeApiConfigs"] = modeConfigs
        root["providerProfiles"] = profiles
        root["_byokdock"] = markerObject(id: "roo")
        let exportContent = IntegrationJSONC.serialize(root)

        let exportURL = try safeURL(relativePath: exportRelative)
        let settingsExisting = try readExistingText(settingsRelative)
        let settingsContent: String
        if let settingsExisting {
            let trimmed = settingsExisting.trimmingCharacters(in: .whitespacesAndNewlines)
            let baseText = trimmed.isEmpty ? "{}" : settingsExisting
            guard IntegrationJSONC.parseObject(baseText) != nil else {
                throw IntegrationFallback(reason: "Файл settings.json VS Code не разобран как JSONC — используйте копирование.")
            }
            guard let patched = IntegrationJSONC.setMember(
                in: baseText,
                path: ["roo-cline.autoImportSettingsPath"],
                valueJSON: IntegrationJSONC.stringLiteral(exportURL.path)
            ) else {
                throw IntegrationFallback(reason: "Не удалось обновить settings.json VS Code — используйте копирование.")
            }
            settingsContent = IntegrationJSONC.addHeaderMarker(patched, id: "roo")
        } else {
            let baseSettings = IntegrationJSONC.serialize([
                "roo-cline.autoImportSettingsPath": exportURL.path,
            ])
            settingsContent = IntegrationJSONC.addHeaderMarker(baseSettings, id: "roo")
        }
        let warnings = [
            "Экспериментальная интеграция Roo Code: профиль BYOK Dock записан в roo-code-settings.json (ключ открытым текстом), а в settings.json VS Code добавлен roo-cline.autoImportSettingsPath. Требуется перезапуск VS Code.",
        ]
        let exportFile = try makeFilePlan(
            relativePath: exportRelative,
            format: .json,
            content: exportContent,
            summary: "providerProfiles.apiConfigs[\"BYOK Dock\"] (baseUrl \(base), model \(request.model), apiKey)",
            warnings: warnings
        )
        let settingsFile = try makeFilePlan(
            relativePath: settingsRelative,
            format: .jsonc,
            content: settingsContent,
            summary: "roo-cline.autoImportSettingsPath → \(exportURL.path)",
            warnings: ["Изменяется settings.json VS Code (только ключ autoImportSettingsPath; остальные настройки и комментарии сохраняются)."]
        )
        return IntegrationPlan(files: [exportFile, settingsFile], warnings: warnings, supported: true, fallbackReason: nil)
    }

    // MARK: - Kilo Code

    static func kiloSchemaReason(_ root: [String: Any]) -> String? {
        if let model = root["model"], !isString(model) {
            return "Поле model в kilo.jsonc имеет неожиданный тип — используйте копирование."
        }
        if let provider = root["provider"] {
            guard isDictionary(provider) else {
                return "Поле provider в kilo.jsonc не является объектом — используйте копирование."
            }
            if let dict = provider as? [String: Any],
               let entry = dict["openai-compatible"] {
                guard isDictionary(entry) else {
                    return "Запись provider.openai-compatible в kilo.jsonc имеет неожиданный тип — используйте копирование."
                }
                if let entryDict = entry as? [String: Any] {
                    if let options = entryDict["options"], !isDictionary(options) {
                        return "Поле options в kilo.jsonc имеет неожиданный тип — используйте копирование."
                    }
                    if let models = entryDict["models"], !isDictionary(models) {
                        return "Поле models в kilo.jsonc имеет неожиданный тип — используйте копирование."
                    }
                }
            }
        }
        return nil
    }

    func planKilo(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let relative = ".config/kilo/kilo.jsonc"
        let existing = try readExistingText(relative)
        if let existing {
            guard let parsed = IntegrationJSONC.parseObject(existing) else {
                throw IntegrationFallback(reason: "Файл kilo.jsonc не разобран как JSONC — используйте копирование.")
            }
            if let reason = Self.kiloSchemaReason(parsed) {
                throw IntegrationFallback(reason: reason)
            }
        }
        let base = baseURL(port: request.port, id: "kilo")
        let modelKey = request.model
        let modelValue = "openai-compatible/\(request.model)"
        let modelInfo: [String: Any] = [
            "name": displayName(for: request.model),
            "limit": ["context": 128_000, "output": 8192],
        ]
        let content: String
        do {
            var text = existing ?? "{\n}\n"
            let modelJSON = IntegrationJSONC.stringLiteral(modelValue)
            let keyJSON = IntegrationJSONC.stringLiteral(request.apiKey)
            let baseJSON = IntegrationJSONC.stringLiteral(base)
            guard let infoJSON = IntegrationJSONC.compact(modelInfo) else {
                throw IntegrationWriterError("Не удалось сформировать настройки Kilo Code.")
            }
            guard let step1 = IntegrationJSONC.setMember(in: text, path: ["model"], valueJSON: modelJSON) else {
                throw IntegrationWriterError("Не удалось обновить model в kilo.jsonc.")
            }
            text = step1
            guard let step2 = IntegrationJSONC.setMember(in: text, path: ["provider", "openai-compatible", "options", "baseURL"], valueJSON: baseJSON) else {
                throw IntegrationWriterError("Не удалось обновить baseURL в kilo.jsonc.")
            }
            text = step2
            guard let step3 = IntegrationJSONC.setMember(in: text, path: ["provider", "openai-compatible", "options", "apiKey"], valueJSON: keyJSON) else {
                throw IntegrationWriterError("Не удалось обновить apiKey в kilo.jsonc.")
            }
            text = step3
            guard let step4 = IntegrationJSONC.setMember(in: text, path: ["provider", "openai-compatible", "models", modelKey], valueJSON: infoJSON) else {
                throw IntegrationWriterError("Не удалось обновить models в kilo.jsonc.")
            }
            text = step4
            content = IntegrationJSONC.addHeaderMarker(text, id: "kilo")
        }
        let warnings = [
            "Экспериментальная интеграция Kilo Code: комментарии JSONC сохраняются; ключ хранится открытым текстом. Требуется перезапуск Kilo Code.",
        ]
        return try planSingle(
            id: "kilo",
            relativePath: relative,
            format: .jsonc,
            content: content,
            summary: "model \(modelValue), provider.openai-compatible.options.baseURL/apiKey, models.\(modelKey)",
            warnings: warnings
        )
    }

    // MARK: - LibreChat

    func planLibreChat(_ request: IntegrationRequest) throws -> IntegrationPlan {
        let yamlRelative = ".config/librechat/librechat.yaml"
        let envRelative = ".config/librechat/.env"
        let existingYaml = try readExistingText(yamlRelative)
        var lines: [String] = []
        if let existingYaml {
            lines = try IntegrationYAML.removeMarkedBlock(
                IntegrationYAML.lines(existingYaml),
                begin: "# BYOK_DOCK_BEGIN librechat-endpoint",
                end: "# BYOK_DOCK_END librechat-endpoint"
            )
        } else {
            lines = ["version: 1.3.19"]
        }
        while let last = lines.last, IntegrationYAML.isBlank(last) { lines.removeLast() }

        let base = baseURL(port: request.port, id: "librechat")
        let endpointLines = [
            "    # BYOK_DOCK_BEGIN librechat-endpoint",
            "    - name: \"BYOK Dock\"",
            "      apiKey: \"${BYOKDOCK_KEY}\"",
            "      baseURL: \(IntegrationYAML.quote(base))",
            "      models:",
            "        default: [\(IntegrationYAML.quote(request.model))]",
            "        fetch: true",
            "      titleConvo: true",
            "      titleModel: \"current_model\"",
            "      modelDisplayLabel: \"BYOK Dock\"",
            "    # BYOK_DOCK_END librechat-endpoint",
        ]

        if let endpointsIndex = lines.firstIndex(where: { IntegrationYAML.topLevelKey($0) == "endpoints" }) {
            let endpointsValue = IntegrationYAML.topLevelValue(lines[endpointsIndex]) ?? ""
            if !endpointsValue.isEmpty {
                throw IntegrationWriterError("Поле endpoints в librechat.yaml имеет неподдерживаемый формат.")
            }
            let endpointsEnd = IntegrationYAML.blockEnd(lines, start: endpointsIndex, baseIndent: 0)
            // Ищем custom: внутри endpoints (отступ > 0).
            var customIndex: Int? = nil
            var i = endpointsIndex + 1
            while i < endpointsEnd {
                let line = lines[i]
                if !IntegrationYAML.isBlank(line), !IntegrationYAML.isComment(line), IntegrationYAML.indent(of: line) > 0 {
                    let trimmed = line.trimmingCharacters(in: .whitespaces)
                    if trimmed == "custom:" || trimmed.hasPrefix("custom:") {
                        customIndex = i
                        break
                    }
                }
                i += 1
            }
            if let customIndex {
                let customValue = IntegrationYAML.topLevelValue(lines[customIndex]) ?? ""
                if !customValue.isEmpty {
                    if customValue == "[]" {
                        lines[customIndex] = "  custom:"
                    } else {
                        throw IntegrationWriterError("Поле endpoints.custom в librechat.yaml имеет неподдерживаемый формат.")
                    }
                }
                let customIndent = IntegrationYAML.indent(of: lines[customIndex])
                let customEnd = IntegrationYAML.blockEnd(lines, start: customIndex, baseIndent: customIndent)
                let lastContent = IntegrationYAML.lastContentIndex(lines, start: customIndex, end: customEnd, baseIndent: customIndent)
                let insertion = lastContent >= 0 ? lastContent + 1 : customIndex + 1
                lines.insert(contentsOf: endpointLines, at: insertion)
            } else {
                let lastContent = IntegrationYAML.lastContentIndex(lines, start: endpointsIndex, end: endpointsEnd, baseIndent: 0)
                let insertion = lastContent >= 0 ? lastContent + 1 : endpointsIndex + 1
                var addition = ["  custom:"]
                addition.append(contentsOf: endpointLines)
                lines.insert(contentsOf: addition, at: insertion)
            }
        } else {
            lines.append("endpoints:")
            lines.append("  custom:")
            lines.append(contentsOf: endpointLines)
        }
        let yamlContent = IntegrationYAML.join(lines)

        let existingEnv = try readExistingText(envRelative)
        var envLines: [String] = []
        if let existingEnv {
            envLines = try IntegrationYAML.removeMarkedBlock(
                IntegrationYAML.lines(existingEnv),
                begin: "# BYOK_DOCK_BEGIN librechat-env",
                end: "# BYOK_DOCK_END librechat-env"
            )
            envLines = envLines.filter { line in
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                return !trimmed.hasPrefix("BYOKDOCK_KEY=")
            }
            while let last = envLines.last, IntegrationYAML.isBlank(last) { envLines.removeLast() }
        }
        let envBlock = [
            "# BYOK_DOCK_BEGIN librechat-env",
            "BYOKDOCK_KEY=\(request.apiKey)",
            "# BYOK_DOCK_END librechat-env",
        ]
        if !envLines.isEmpty { envLines.append("") }
        envLines.append(contentsOf: envBlock)
        let envContent = IntegrationYAML.join(envLines)

        let warnings = [
            "LibreChat читает librechat.yaml и .env из каталога установки: файлы записаны в ~/.config/librechat (для Docker смонтируйте их в контейнер). Требуется перезапуск LibreChat.",
            "В Docker 127.0.0.1 — это контейнер: используйте host.docker.internal:\(request.port) и включённый LAN-режим BYOK Dock (трафик без шифрования).",
            "byokdock-ключ хранится в .env (BYOKDOCK_KEY) открытым текстом.",
        ]
        let yamlFile = try makeFilePlan(
            relativePath: yamlRelative,
            format: .yaml,
            content: yamlContent,
            summary: "endpoints.custom[]: name BYOK Dock, apiKey ${BYOKDOCK_KEY}, baseURL \(base), models.default [\(request.model)]",
            warnings: warnings
        )
        let envFile = try makeFilePlan(
            relativePath: envRelative,
            format: .dotenv,
            content: envContent,
            summary: "BYOKDOCK_KEY=<byok-ключ> (переменная для librechat.yaml)",
            warnings: ["byokdock-ключ хранится в .env открытым текстом; не публикуйте файл."]
        )
        return IntegrationPlan(files: [yamlFile, envFile], warnings: warnings, supported: true, fallbackReason: nil)
    }
}
