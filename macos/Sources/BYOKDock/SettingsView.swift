import SwiftUI
import AppKit

/// Настройки: порт (с предупреждением о Hermes-sync), LAN (большое предупреждение
/// о нешифрованном трафике), Keychain и информация о приложении.
struct SettingsView: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var server: ServerController

    @State private var portText = ""
    @State private var portMessage: String?
    @State private var lanMessage: String?
    @State private var keychainMessage: String?
    @State private var confirmLan = false

    var body: some View {
        ZStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    header
                    portSection
                    lanSection
                    keychainSection
                    infoSection
                }
                .padding(20)
            }
            if confirmLan {
                lanConfirmOverlay
            }
        }
        .frame(width: 580, height: 680)
        .onAppear {
            portText = String(settings.port)
            server.refreshKeychainStatus()
        }
        .onDisappear {
            confirmLan = false
        }
    }

    // MARK: Заголовок

    private var header: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "gearshape.fill")
                .font(.system(size: 22))
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text("Настройки BYOK Dock")
                    .font(.title2.weight(.semibold))
                Text("Порт и LAN применяются перезапуском встроенного сервера. Пароль хранилища хранится в Keychain macOS.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func sectionCard<Content: View>(
        title: String,
        systemImage: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(title, systemImage: systemImage)
                .font(.headline)
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color.secondary.opacity(0.18))
        )
    }

    // MARK: Порт

    private var parsedPort: Int? {
        ServerConfig.parsePort(portText)
    }

    private var portValidationMessage: String? {
        if portText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
        if parsedPort == nil { return "Порт должен быть целым числом от 1 до 65535." }
        return nil
    }

    private var canApplyPort: Bool {
        guard let parsedPort else { return false }
        return parsedPort != settings.port
    }

    private var portSection: some View {
        sectionCard(title: "Порт сервера", systemImage: "number") {
            Text("Порт локального сервера BYOK Dock. По умолчанию 8787.")
                .font(.callout)
                .foregroundStyle(.secondary)
            HStack(spacing: 10) {
                TextField("8787", text: $portText)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 90)
                    .onSubmit { applyPort() }
                Button("Применить") { applyPort() }
                    .disabled(!canApplyPort)
                Text("сейчас: \(settings.port)")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            if let portValidationMessage {
                Text(portValidationMessage)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
            if let parsedPort, parsedPort != settings.port {
                Label(
                    "После смены порта нужно повторить Hermes-sync: в записях Hermes останутся адреса со старым портом (http://127.0.0.1:\(settings.port)/…).",
                    systemImage: "exclamationmark.triangle.fill"
                )
                .font(.callout)
                .foregroundStyle(.orange)
                .fixedSize(horizontal: false, vertical: true)
            }
            if let portMessage {
                Text(portMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func applyPort() {
        guard let newPort = parsedPort, newPort != settings.port else { return }
        let willRestart = server.willRestartOnSettingsChange
        settings.port = newPort
        portText = String(newPort)
        portMessage = willRestart
            ? "Порт изменён на \(newPort). Сервер перезапускается с новым портом; после перезапуска повторите Hermes-sync."
            : "Порт изменён на \(newPort). Он будет использован при следующем запуске сервера; не забудьте повторить Hermes-sync."
        server.applySettingsChange()
    }

    // MARK: LAN

    private var lanSection: some View {
        sectionCard(title: "Доступ в локальной сети (LAN)", systemImage: "network") {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Разрешить подключения с других устройств")
                        .font(.body.weight(.medium))
                    Text("Выключено по умолчанию: сервер слушает только 127.0.0.1. При включении — 0.0.0.0:\(settings.port).")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Toggle("", isOn: Binding(
                    get: { settings.lan },
                    set: { handleLanToggle($0) }
                ))
                .labelsHidden()
                .toggleStyle(.switch)
                .accessibilityLabel("Доступ в локальной сети")
            }
            if settings.lan {
                Label(
                    "LAN-доступ включён. Трафик не шифруется — включайте только в доверенной домашней сети. Доступ по-прежнему требует ключ хаба byokdock_… (без ключа — 401).",
                    systemImage: "exclamationmark.triangle.fill"
                )
                .font(.callout.weight(.medium))
                .foregroundStyle(.red)
                .fixedSize(horizontal: false, vertical: true)
                Text(lanAddressesText)
                    .font(.callout.monospaced())
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let lanMessage {
                Text(lanMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var lanAddressesText: String {
        let addresses = ServerConfig.localIPv4Addresses()
        if addresses.isEmpty {
            return "Адрес для других устройств: http://<IP-этого-Mac>:\(settings.port)/"
        }
        return "Адрес для других устройств: " + addresses.map { "http://\($0):\(settings.port)/" }.joined(separator: ", ")
    }

    private func handleLanToggle(_ newValue: Bool) {
        if newValue {
            confirmLan = true
            return
        }
        let willRestart = server.willRestartOnSettingsChange
        settings.lan = false
        lanMessage = willRestart
            ? "LAN-доступ выключен. Сервер перезапускается на 127.0.0.1…"
            : "LAN-доступ выключен. При следующем запуске сервер снова будет слушать только 127.0.0.1."
        server.applySettingsChange()
    }

    private func enableLan() {
        confirmLan = false
        let willRestart = server.willRestartOnSettingsChange
        settings.lan = true
        lanMessage = willRestart
            ? "LAN-доступ включён. Сервер перезапускается с --lan…"
            : "LAN-доступ включён. Он будет использован при следующем запуске сервера."
        server.applySettingsChange()
    }

    private var lanConfirmOverlay: some View {
        ZStack {
            Color.black.opacity(0.45)
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .top, spacing: 12) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 32))
                        .foregroundStyle(.orange)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Включить доступ в локальной сети?")
                            .font(.title2.weight(.bold))
                        Text("Сервер станет доступен другим устройствам в вашей локальной сети.")
                            .font(.callout)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                VStack(alignment: .leading, spacing: 8) {
                    Text("Трафик не шифруется")
                        .font(.body.weight(.bold))
                        .foregroundStyle(.red)
                    Text("Сервер работает по обычному HTTP. Данные и ключ хаба может перехватить любое устройство в той же сети.")
                    Text("Включайте только в доверенной домашней сети.")
                    Text("Доступ по-прежнему требует ключ хаба byokdock_…: без ключа сервер отвечает 401. Это защищает API, но не шифрует трафик.")
                }
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
                Text(lanAddressesText)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                HStack {
                    Spacer()
                    Button("Отмена") { confirmLan = false }
                        .keyboardShortcut(.cancelAction)
                    Button("Включить LAN") { enableLan() }
                        .buttonStyle(.borderedProminent)
                        .tint(.red)
                }
            }
            .padding(24)
            .frame(width: 480)
            .background(
                RoundedRectangle(cornerRadius: 14)
                    .fill(Color(nsColor: .windowBackgroundColor))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14)
                    .stroke(Color.orange.opacity(0.7), lineWidth: 1.5)
            )
            .shadow(color: .black.opacity(0.35), radius: 24, y: 10)
            .padding(20)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Keychain

    private var keychainSection: some View {
        sectionCard(title: "Пароль хранилища и Keychain", systemImage: "key.fill") {
            HStack(spacing: 10) {
                Image(systemName: server.passwordSavedInKeychain ? "checkmark.circle.fill" : "circle.dashed")
                    .foregroundStyle(server.passwordSavedInKeychain ? Color.green : Color.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.passwordSavedInKeychain ? "Пароль сохранён в Keychain" : "Пароль не сохранён в Keychain")
                        .font(.body.weight(.medium))
                    Text("Keychain macOS · сервис ru.byokdock.app · аккаунт vault-password")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Button("Забыть пароль") {
                    let hadPassword = server.passwordSavedInKeychain
                    server.forgetPassword()
                    if !hadPassword {
                        keychainMessage = "В Keychain нет сохранённого пароля."
                    } else if server.passwordSavedInKeychain {
                        keychainMessage = "Не удалось удалить пароль из Keychain."
                    } else {
                        keychainMessage = "Пароль удалён из Keychain и памяти приложения. После остановки или перезапуска сервера пароль нужно будет ввести снова."
                    }
                }
                .disabled(!server.passwordSavedInKeychain)
            }
            Text("Пароль нужен только для расшифровки vault.enc. Он не пишется в логи, настройки, аргументы командной строки и веб-страницу; встроенный сервер получает его через stdin.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if let keychainMessage {
                Text(keychainMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: О приложении

    private var appVersion: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.3.0"
    }

    private var dataDirectoryFull: String {
        if let custom = ProcessInfo.processInfo.environment["BYOKDOCK_HOME"], !custom.isEmpty {
            return custom
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config", isDirectory: true)
            .appendingPathComponent("byokdock", isDirectory: true)
            .path
    }

    private var dataDirectoryDisplay: String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let full = dataDirectoryFull
        if full.hasPrefix(home) {
            return "~" + full.dropFirst(home.count)
        }
        return full
    }

    private var infoSection: some View {
        sectionCard(title: "О приложении", systemImage: "info.circle") {
            infoRow("Версия", value: appVersion)
            infoRow("Папка данных", value: dataDirectoryDisplay, mono: true, help: dataDirectoryFull)
            HStack {
                Text("Локальный веб-UI")
                    .font(.callout)
                Spacer()
                Button("Открыть в браузере") { openLocalUI() }
                    .disabled(!server.state.isRunning)
            }
            Text("Встроенный Node и файлы сервера лежат внутри приложения; данные остаются в \(dataDirectoryDisplay).")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func infoRow(_ title: String, value: String, mono: Bool = false, help: String? = nil) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title)
                .font(.callout)
            Spacer()
            Text(value)
                .font(mono ? .caption.monospaced() : .callout)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .help(help ?? value)
        }
    }

    private func openLocalUI() {
        guard server.state.isRunning,
              let port = server.activePort,
              let url = ServerConfig.loopbackBaseURL(port: port) else { return }
        NSWorkspace.shared.open(url)
    }
}
