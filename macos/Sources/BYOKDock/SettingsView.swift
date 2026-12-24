import SwiftUI
import AppKit

/// Настройки в стиле веб-UI: карточки, поля и переключатели на токенах темы.
/// Логика порта, LAN, Keychain и «О приложении» сохранена как в v0.3.0.
struct SettingsView: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var server: ServerController
    @ObservedObject private var themeSync = ThemeSync.shared

    @State private var portText = ""
    @State private var portMessage: String?
    @State private var lanMessage: String?
    @State private var keychainMessage: String?
    @State private var confirmLan = false
    @FocusState private var portFocused: Bool

    var body: some View {
        let theme = themeSync.theme
        ZStack {
            theme.bg.color
                .ignoresSafeArea()

            VStack(spacing: 0) {
                header(theme)
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        portSection(theme)
                        lanSection(theme)
                        keychainSection(theme)
                        infoSection(theme)
                    }
                    .padding(.horizontal, 22)
                    .padding(.top, 18)
                    .padding(.bottom, 24)
                    .frame(maxWidth: 720, alignment: .leading)
                    .frame(maxWidth: .infinity)
                }
            }

            if confirmLan {
                lanConfirmOverlay(theme)
            }
        }
        .environment(\.nativeTheme, theme)
        .ignoresSafeArea(.container, edges: .top)
        .frame(minWidth: 560, minHeight: 640)
        .animation(.easeInOut(duration: 0.18), value: theme)
        .onAppear {
            portText = String(settings.port)
            server.refreshKeychainStatus()
        }
        .onDisappear {
            confirmLan = false
        }
    }

    // MARK: Заголовок окна

    private func header(_ theme: NativeTheme) -> some View {
        HStack(spacing: 10) {
            Text("Настройки")
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(theme.text.color)
            Text("BYOK Dock")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.faint.color)
            WindowDragView()
                .frame(maxWidth: .infinity, minHeight: NativeLayout.headerHeight)
            Text(appVersion)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(theme.muted.color)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Capsule().fill(theme.surface2.color))
                .overlay(Capsule().stroke(theme.border.color, lineWidth: 1))
        }
        .padding(.leading, NativeLayout.trafficLightReserve)
        .padding(.trailing, NativeLayout.headerHorizontalPadding)
        .frame(height: NativeLayout.headerHeight)
        .background(theme.panel.color)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(theme.border.color)
                .frame(height: 1)
        }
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

    private func portSection(_ theme: NativeTheme) -> some View {
        NativeCard(title: "Порт сервера", systemImage: "number") {
            Text("Порт локального сервера BYOK Dock. По умолчанию 8787.")
                .font(.system(size: 12))
                .foregroundStyle(theme.textSecondary.color)
            HStack(spacing: 10) {
                TextField("8787", text: $portText)
                    .focused($portFocused)
                    .nativeFieldChrome(focused: portFocused)
                    .frame(width: 96)
                    .onSubmit { applyPort() }
                Button("Применить") { applyPort() }
                    .buttonStyle(NativeButtonStyle(kind: .primary, size: .small))
                    .disabled(!canApplyPort)
                Text("сейчас: \(settings.port)")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.muted.color)
            }
            if let portValidationMessage {
                Text(portValidationMessage)
                    .font(.system(size: 11))
                    .foregroundStyle(theme.danger.color)
            }
            if let parsedPort, parsedPort != settings.port {
                NativeCallout(
                    tone: .warning,
                    text: "После смены порта нужно повторить Hermes-sync: в записях Hermes останутся адреса со старым портом (http://127.0.0.1:\(settings.port)/…)."
                )
            }
            if let portMessage {
                Text(portMessage)
                    .font(.system(size: 11))
                    .foregroundStyle(theme.muted.color)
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

    private func lanSection(_ theme: NativeTheme) -> some View {
        NativeCard(title: "Доступ в локальной сети (LAN)", systemImage: "network") {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Разрешить подключения с других устройств")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(theme.text.color)
                    Text("Выключено по умолчанию: сервер слушает только 127.0.0.1. При включении — 0.0.0.0:\(settings.port).")
                        .font(.system(size: 12))
                        .foregroundStyle(theme.textSecondary.color)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Toggle("", isOn: Binding(
                    get: { settings.lan },
                    set: { handleLanToggle($0) }
                ))
                .labelsHidden()
                .toggleStyle(NativeToggleStyle())
                .accessibilityLabel("Доступ в локальной сети")
            }
            if settings.lan {
                NativeCallout(
                    tone: .danger,
                    text: "LAN-доступ включён. Трафик не шифруется — включайте только в доверенной домашней сети. Доступ по-прежнему требует ключ хаба byokdock_… (без ключа — 401)."
                )
                Text(lanAddressesText)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(theme.textSecondary.color)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let lanMessage {
                Text(lanMessage)
                    .font(.system(size: 11))
                    .foregroundStyle(theme.muted.color)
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

    private func lanConfirmOverlay(_ theme: NativeTheme) -> some View {
        ZStack {
            theme.overlay.color
                .ignoresSafeArea()

            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .top, spacing: 12) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(theme.warningSoft.color)
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(theme.warningBorder.color, lineWidth: 1)
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 19, weight: .semibold))
                            .foregroundStyle(theme.warning.color)
                    }
                    .frame(width: 44, height: 44)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Включить доступ в локальной сети?")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(theme.text.color)
                        Text("Сервер станет доступен другим устройствам в вашей локальной сети.")
                            .font(.system(size: 12))
                            .foregroundStyle(theme.textSecondary.color)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                VStack(alignment: .leading, spacing: 8) {
                    Text("Трафик не шифруется")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(theme.danger.color)
                    Text("Сервер работает по обычному HTTP. Данные и ключ хаба может перехватить любое устройство в той же сети.")
                        .foregroundStyle(theme.textSecondary.color)
                    Text("Включайте только в доверенной домашней сети.")
                        .foregroundStyle(theme.text.color)
                    Text("Доступ по-прежнему требует ключ хаба byokdock_…: без ключа сервер отвечает 401. Это защищает API, но не шифрует трафик.")
                        .foregroundStyle(theme.textSecondary.color)
                }
                .font(.system(size: 12))
                .fixedSize(horizontal: false, vertical: true)
                Text(lanAddressesText)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(theme.muted.color)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    Spacer()
                    Button("Отмена") { confirmLan = false }
                        .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
                        .keyboardShortcut(.cancelAction)
                    Button("Включить LAN") { enableLan() }
                        .buttonStyle(NativeButtonStyle(kind: .danger, size: .small))
                        .keyboardShortcut(.defaultAction)
                }
            }
            .padding(24)
            .frame(width: 500)
            .background(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(theme.surface.color)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(theme.warningBorder.color, lineWidth: 1)
            )
            .shadow(color: .black.opacity(theme.isDark ? 0.45 : 0.18), radius: 30, x: 0, y: 14)
            .padding(20)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Keychain

    private func keychainSection(_ theme: NativeTheme) -> some View {
        NativeCard(title: "Пароль хранилища и Keychain", systemImage: "key.fill") {
            HStack(spacing: 10) {
                Image(systemName: server.passwordSavedInKeychain ? "checkmark.circle.fill" : "circle.dashed")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(server.passwordSavedInKeychain ? theme.success.color : theme.muted.color)
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.passwordSavedInKeychain ? "Пароль сохранён в Keychain" : "Пароль не сохранён в Keychain")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(theme.text.color)
                    Text("Keychain macOS · сервис ru.byokdock.app · аккаунт vault-password")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.muted.color)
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
                .buttonStyle(NativeButtonStyle(kind: .dangerGhost, size: .small))
                .disabled(!server.passwordSavedInKeychain)
            }
            Text("Пароль нужен только для расшифровки vault.enc. Он не пишется в логи, настройки, аргументы командной строки и веб-страницу; встроенный сервер получает его через stdin.")
                .font(.system(size: 11))
                .foregroundStyle(theme.muted.color)
                .fixedSize(horizontal: false, vertical: true)
            if let keychainMessage {
                Text(keychainMessage)
                    .font(.system(size: 11))
                    .foregroundStyle(theme.muted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: О приложении

    private var appVersion: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.4.0"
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

    private func infoSection(_ theme: NativeTheme) -> some View {
        NativeCard(title: "О приложении", systemImage: "info.circle") {
            infoRow(theme, "Версия", value: appVersion)
            infoRow(theme, "Папка данных", value: dataDirectoryDisplay, mono: true, help: dataDirectoryFull)
            HStack {
                Text("Локальный веб-UI")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.textSecondary.color)
                Spacer()
                Button("Открыть в браузере") { openLocalUI() }
                    .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
                    .disabled(!server.state.isRunning)
            }
            Text("Встроенный Node и файлы сервера лежат внутри приложения; данные остаются в \(dataDirectoryDisplay).")
                .font(.system(size: 11))
                .foregroundStyle(theme.muted.color)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func infoRow(_ theme: NativeTheme, _ title: String, value: String, mono: Bool = false, help: String? = nil) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title)
                .font(.system(size: 12))
                .foregroundStyle(theme.textSecondary.color)
            Spacer()
            Text(value)
                .font(mono ? .system(size: 11, design: .monospaced) : .system(size: 12))
                .foregroundStyle(theme.muted.color)
                .textSelection(.enabled)
                .lineLimit(1)
                .truncationMode(.middle)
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
