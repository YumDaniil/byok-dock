import SwiftUI
import AppKit

/// Корневое содержимое окна: единая нативная панель в стиле веб-UI + WKWebView
/// с веб-UI + нативные экраны пароля/ошибок для локального и удалённого (SSH) режима.
struct RootView: View {
    let state: AppState
    @ObservedObject var settings: AppSettings
    @ObservedObject var server: ServerController
    @ObservedObject var remote: RemoteServerController
    @ObservedObject private var themeSync = ThemeSync.shared

    @State private var passwordInput = ""
    @State private var remotePasswordInput = ""
    @State private var showLog = false
    @State private var webReloadID = UUID()
    @FocusState private var passwordFocused: Bool
    @FocusState private var remotePasswordFocused: Bool

    init(state: AppState) {
        self.state = state
        self.settings = state.settings
        self.server = state.server
        self.remote = state.remote
    }

    private var isRemote: Bool { settings.mode == .remote }

    private var webReady: Bool {
        isRemote ? remote.state.isConnected : server.state.isRunning
    }

    private var webPort: Int {
        if isRemote {
            if let port = remote.activeLocalPort { return port }
            let preferred = settings.remoteProfile.localPort
            return preferred != 0 ? preferred : settings.remoteProfile.remotePort
        }
        return server.activePort ?? settings.port
    }

    private var webURL: URL? {
        guard webReady else { return nil }
        return ServerConfig.loopbackBaseURL(port: webPort)
    }

    private var allowedPort: Int { webPort }

    private var allowedHosts: Set<String> {
        isRemote ? ServerConfig.defaultAllowedHosts : ServerConfig.allowedWebHosts(lan: server.activeLan)
    }

    private var activeLogLines: [String] {
        isRemote ? remote.logLines : server.logLines
    }

    var body: some View {
        let theme = themeSync.theme
        ZStack {
            theme.bg.color
                .ignoresSafeArea()

            VStack(spacing: 0) {
                AppHeaderView(
                    settings: settings,
                    server: server,
                    remote: remote,
                    onSettings: { state.openSettings() },
                    onOpenBrowser: { openInBrowser() },
                    onShowLog: { showLog = true },
                    onSwitchMode: { mode in state.switchMode(mode) }
                )
                ZStack {
                    // WKWebView остаётся в иерархии даже при остановленном сервере,
                    // чтобы не терять сессию веб-UI (localStorage/ключ хаба).
                    WebContentView(
                        url: webURL,
                        reloadID: webReloadID,
                        port: allowedPort,
                        allowedHosts: allowedHosts,
                        onLog: { message in
                            if settings.mode == .remote {
                                remote.note(message)
                            } else {
                                server.note(message)
                            }
                        }
                    )
                    if !webReady {
                        placeholder(theme: theme)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .environment(\.nativeTheme, theme)
        .frame(minWidth: NativeLayout.windowMinWidth, minHeight: NativeLayout.windowMinHeight)
        .background(WindowAccessor { window in state.configureWindow(window) })
        .onAppear {
            remote.refreshKeychainStatus(profile: settings.remoteProfile)
            DispatchQueue.main.async {
                if let window = NSApp.windows.first(where: { $0.title == ServerConfig.appName }) {
                    state.configureWindow(window)
                }
            }
        }
        .sheet(isPresented: $showLog) {
            LogSheet(
                lines: activeLogLines,
                title: isRemote ? "Журнал SSH" : "Журнал сервера"
            )
        }
        .onChange(of: server.state) { _, newValue in
            if newValue.isRunning {
                webReloadID = UUID()
            }
            if case .needsPassword = newValue {
                passwordInput = ""
            }
        }
        .onChange(of: remote.state) { _, newValue in
            if newValue.isConnected {
                webReloadID = UUID()
            }
            if case .needsPassword = newValue {
                remotePasswordInput = ""
            }
        }
        .onChange(of: settings.mode) { _, _ in
            webReloadID = UUID()
        }
        .animation(.easeInOut(duration: 0.18), value: theme)
    }

    // MARK: Экраны до загрузки веб-UI

    private func placeholder(theme: NativeTheme) -> some View {
        ZStack {
            theme.bg.color
            RadialGradient(
                colors: [theme.accentSoft.color, Color.clear],
                center: UnitPoint(x: 0.5, y: 0.04),
                startRadius: 10,
                endRadius: 560
            )
            .allowsHitTesting(false)

            if isRemote {
                remotePlaceholder(theme: theme)
            } else {
                localPlaceholder(theme: theme)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder
    private func localPlaceholder(theme: NativeTheme) -> some View {
        switch server.state {
        case .needsPassword(let message):
            passwordCard(theme: theme, message: message)
        case .stopped:
            statusCard(
                theme: theme,
                icon: "power",
                tint: theme.muted,
                tintSoft: theme.surface2,
                tintBorder: theme.border,
                title: "Сервер остановлен",
                subtitle: "Нажмите «Запустить», чтобы открыть локальный веб-UI.",
                error: nil,
                showStart: true
            )
        case .starting:
            progressCard(
                theme: theme,
                title: "Запуск сервера…",
                subtitle: "http://\(ServerConfig.loopbackHost):\(settings.port)/"
            )
        case .stopping:
            progressCard(theme: theme, title: "Остановка сервера…", subtitle: "Останавливаем процесс Node…")
        case .error(let message):
            statusCard(
                theme: theme,
                icon: "exclamationmark.triangle.fill",
                tint: theme.danger,
                tintSoft: theme.dangerSoft,
                tintBorder: theme.dangerBorder,
                title: "Сервер не запущен",
                subtitle: nil,
                error: message,
                showStart: true
            )
        case .running:
            EmptyView()
        }
    }

    @ViewBuilder
    private func remotePlaceholder(theme: NativeTheme) -> some View {
        switch remote.state {
        case .needsPassword(let message):
            remotePasswordCard(theme: theme, message: message)
        case .disconnected:
            remoteDisconnectedCard(theme: theme)
        case .checking:
            progressCard(
                theme: theme,
                title: "Проверка SSH-подключения…",
                subtitle: "\(settings.remoteProfile.displayTarget) · BatchMode=yes · StrictHostKeyChecking=yes"
            )
        case .startingRemote:
            progressCard(
                theme: theme,
                title: "Запуск удалённого сервера…",
                subtitle: "serve --password-stdin в фоне · пароль передаётся только через stdin SSH"
            )
        case .tunneling:
            let port = remote.activeLocalPort ?? settings.remoteProfile.localPort
            progressCard(
                theme: theme,
                title: "Поднимаем SSH-туннель…",
                subtitle: "127.0.0.1:\(port) → 127.0.0.1:\(settings.remoteProfile.remotePort) через \(settings.remoteProfile.displayTarget)"
            )
        case .connected:
            EmptyView()
        case .error(let message):
            remoteErrorCard(theme: theme, message: message)
        }
    }

    private func cardChrome<Content: View>(
        theme: NativeTheme,
        maxWidth: CGFloat,
        @ViewBuilder content: () -> Content
    ) -> some View {
        content()
            .padding(30)
            .frame(maxWidth: maxWidth)
            .background(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(theme.surface.color)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(theme.border.color, lineWidth: 1)
            )
            .shadow(color: .black.opacity(theme.isDark ? 0.38 : 0.10), radius: 30, x: 0, y: 14)
            .padding(24)
    }

    private func iconTile(icon: String, tint: RGBAColor, fill: RGBAColor, border: RGBAColor, size: CGFloat = 48) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.29, style: .continuous)
                .fill(fill.color)
            RoundedRectangle(cornerRadius: size * 0.29, style: .continuous)
                .stroke(border.color, lineWidth: 1)
            Image(systemName: icon)
                .font(.system(size: size * 0.44, weight: .semibold))
                .foregroundStyle(tint.color)
        }
        .frame(width: size, height: size)
    }

    private func statusCard(
        theme: NativeTheme,
        icon: String,
        tint: RGBAColor,
        tintSoft: RGBAColor,
        tintBorder: RGBAColor,
        title: String,
        subtitle: String?,
        error: String?,
        showStart: Bool
    ) -> some View {
        cardChrome(theme: theme, maxWidth: 560) {
            VStack(spacing: 16) {
                iconTile(icon: icon, tint: tint, fill: tintSoft, border: tintBorder)
                VStack(spacing: 6) {
                    Text(title)
                        .font(.system(size: 19, weight: .semibold))
                        .foregroundStyle(theme.text.color)
                    if let subtitle {
                        Text(subtitle)
                            .font(.system(size: 13))
                            .foregroundStyle(theme.textSecondary.color)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                if let error {
                    NativeCallout(tone: .danger, text: error, icon: "exclamationmark.triangle.fill")
                        .frame(maxWidth: 460)
                }
                if showStart {
                    Button("Запустить") {
                        server.startRequested()
                    }
                    .buttonStyle(NativeButtonStyle(kind: .primary, size: .regular))
                    .frame(minWidth: 160)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }

    private func remoteDisconnectedCard(theme: NativeTheme) -> some View {
        let profile = settings.remoteProfile
        let configured = SSHCommandBuilder.validate(profile: profile) == nil
        return cardChrome(theme: theme, maxWidth: 600) {
            VStack(spacing: 16) {
                iconTile(icon: "network", tint: theme.muted, fill: theme.surface2, border: theme.border)
                VStack(spacing: 6) {
                    Text("Удалённый сервер не подключён")
                        .font(.system(size: 19, weight: .semibold))
                        .foregroundStyle(theme.text.color)
                    Text(configured
                        ? "Профиль SSH: \(profile.displayTarget) · порт BYOK Dock \(profile.remotePort). В режиме «Удалённый» локальный сервер остановлен — активен один сервер."
                        : "Профиль SSH не настроен. Укажите alias из ~/.ssh/config или host/порт/пользователя в «Настройках → Удалённый сервер».")
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textSecondary.color)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: 480)
                }
                VStack(alignment: .leading, spacing: 8) {
                    remoteFactRow(theme, "SSH", "/usr/bin/ssh · BatchMode=yes · StrictHostKeyChecking=yes")
                    remoteFactRow(theme, "Туннель", "127.0.0.1:<локальный порт> → 127.0.0.1:\(profile.remotePort)")
                    remoteFactRow(theme, "Сервер", "если /health уже отвечает — только туннель; иначе запуск serve --password-stdin в фоне")
                }
                .padding(12)
                .frame(maxWidth: 480, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(theme.inputBg.color)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(theme.border.color, lineWidth: 1)
                )
                HStack(spacing: 8) {
                    if configured {
                        Button("Подключиться") { connectRemote() }
                            .buttonStyle(NativeButtonStyle(kind: .primary, size: .regular))
                    }
                    Button(configured ? "Настройки SSH" : "Настроить профиль") { state.openSettings() }
                        .buttonStyle(NativeButtonStyle(kind: .secondary, size: .regular))
                    Button("Локальный режим") { state.switchMode(.local) }
                        .buttonStyle(NativeButtonStyle(kind: .ghost, size: .regular))
                }
                Text("Пароль SSH приложение не запрашивает и не хранит: работает ssh-agent/Keychain и ~/.ssh/config.")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.faint.color)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private func remoteErrorCard(theme: NativeTheme, message: String) -> some View {
        cardChrome(theme: theme, maxWidth: 600) {
            VStack(spacing: 16) {
                iconTile(icon: "exclamationmark.triangle.fill", tint: theme.danger, fill: theme.dangerSoft, border: theme.dangerBorder)
                VStack(spacing: 6) {
                    Text("Удалённое подключение не удалось")
                        .font(.system(size: 19, weight: .semibold))
                        .foregroundStyle(theme.text.color)
                    Text("Профиль: \(settings.remoteProfile.displayTarget) · порт \(settings.remoteProfile.remotePort)")
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textSecondary.color)
                }
                NativeCallout(tone: .danger, text: message, icon: "exclamationmark.triangle.fill")
                    .frame(maxWidth: 500)
                HStack(spacing: 8) {
                    Button("Повторить") { connectRemote() }
                        .buttonStyle(NativeButtonStyle(kind: .primary, size: .regular))
                    Button("Настройки SSH") { state.openSettings() }
                        .buttonStyle(NativeButtonStyle(kind: .secondary, size: .regular))
                    Button("Вернуться в локальный режим") { state.switchMode(.local) }
                        .buttonStyle(NativeButtonStyle(kind: .ghost, size: .regular))
                }
                Text("Проверка known_hosts не отключается автоматически. Неизвестный хост добавьте один раз вручную: ssh <host>. Ключ без пароля добавьте в агент: ssh-add --apple-use-keychain <key>.")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.faint.color)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 500)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private func remoteFactRow(_ theme: NativeTheme, _ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(theme.muted.color)
                .frame(width: 54, alignment: .leading)
            Text(value)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(theme.textSecondary.color)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func progressCard(theme: NativeTheme, title: String, subtitle: String) -> some View {
        cardChrome(theme: theme, maxWidth: 460) {
            VStack(spacing: 14) {
                ProgressView()
                    .controlSize(.small)
                    .tint(theme.accent.color)
                Text(title)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(theme.text.color)
                Text(subtitle)
                    .font(.system(size: 12))
                    .foregroundStyle(theme.muted.color)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private func passwordCard(theme: NativeTheme, message: String?) -> some View {
        cardChrome(theme: theme, maxWidth: 540) {
            VStack(spacing: 16) {
                BrandMark(size: 46)
                VStack(spacing: 6) {
                    Text("Введите пароль хранилища")
                        .font(.system(size: 19, weight: .semibold))
                        .foregroundStyle(theme.text.color)
                    Text("Пароль нужен для расшифровки локального хранилища ключей (vault.enc). Это не ключ хаба (byokdock_…) и не ключ провайдера.")
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textSecondary.color)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: 430)
                }

                VStack(spacing: 10) {
                    ZStack(alignment: .leading) {
                        SecureField("", text: $passwordInput)
                            .focused($passwordFocused)
                            .nativeFieldChrome(focused: passwordFocused)
                            .onSubmit { submitPassword() }
                        if passwordInput.isEmpty {
                            Text("Пароль хранилища")
                                .font(.system(size: 13))
                                .foregroundStyle(theme.faint.color)
                                .padding(.leading, 12)
                                .allowsHitTesting(false)
                        }
                    }
                    .frame(width: 340)

                    if let message {
                        NativeCallout(tone: .danger, text: message, icon: "exclamationmark.triangle.fill")
                            .frame(width: 340)
                    }

                    Button("Разблокировать") {
                        submitPassword()
                    }
                    .buttonStyle(NativeButtonStyle(kind: .primary, size: .regular))
                    .frame(width: 340)
                    .disabled(passwordInput.isEmpty)
                }

                Text("После успешного запуска пароль сохраняется в Keychain macOS (ru.byokdock.app).")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.faint.color)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
        }
        .task {
            try? await Task.sleep(nanoseconds: 150_000_000)
            passwordFocused = true
        }
    }

    private func remotePasswordCard(theme: NativeTheme, message: String?) -> some View {
        let profile = settings.remoteProfile
        return cardChrome(theme: theme, maxWidth: 580) {
            VStack(spacing: 16) {
                BrandMark(size: 46)
                VStack(spacing: 6) {
                    Text("Пароль удалённого vault")
                        .font(.system(size: 19, weight: .semibold))
                        .foregroundStyle(theme.text.color)
                    Text("Удалённый сервер на \(profile.displayTarget) не отвечает. Пароль нужен, чтобы запустить там serve --password-stdin. Он передаётся только через stdin SSH и не пишется в argv, файлы и журнал.")
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textSecondary.color)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: 470)
                }

                VStack(spacing: 10) {
                    ZStack(alignment: .leading) {
                        SecureField("", text: $remotePasswordInput)
                            .focused($remotePasswordFocused)
                            .nativeFieldChrome(focused: remotePasswordFocused)
                            .onSubmit { submitRemotePassword() }
                        if remotePasswordInput.isEmpty {
                            Text("Пароль удалённого vault")
                                .font(.system(size: 13))
                                .foregroundStyle(theme.faint.color)
                                .padding(.leading, 12)
                                .allowsHitTesting(false)
                        }
                    }
                    .frame(width: 340)

                    if let message {
                        NativeCallout(tone: .danger, text: message, icon: "exclamationmark.triangle.fill")
                            .frame(width: 420)
                    }

                    HStack(spacing: 10) {
                        Toggle("", isOn: $remote.savePasswordToKeychain)
                            .labelsHidden()
                            .toggleStyle(NativeToggleStyle())
                            .accessibilityLabel("Сохранить пароль удалённого vault в Keychain")
                        Text("Сохранить в Keychain macOS (по профилю)")
                            .font(.system(size: 12))
                            .foregroundStyle(theme.textSecondary.color)
                        Spacer(minLength: 0)
                    }
                    .frame(width: 340)

                    Button("Подключиться") {
                        submitRemotePassword()
                    }
                    .buttonStyle(NativeButtonStyle(kind: .primary, size: .regular))
                    .frame(width: 340)
                    .disabled(remotePasswordInput.isEmpty)
                }

                HStack(spacing: 8) {
                    Button("Настройки SSH") { state.openSettings() }
                        .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
                    Button("Вернуться в локальный режим") { state.switchMode(.local) }
                        .buttonStyle(NativeButtonStyle(kind: .ghost, size: .small))
                }
                Text("Пароль SSH приложение не запрашивает и не хранит. «Забыть пароль» — в настройках.")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.faint.color)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
        }
        .task {
            try? await Task.sleep(nanoseconds: 150_000_000)
            remotePasswordFocused = true
        }
    }

    private func submitPassword() {
        let value = passwordInput
        passwordInput = ""
        guard !value.isEmpty else { return }
        Task { await server.submitPassword(value) }
    }

    private func submitRemotePassword() {
        let value = remotePasswordInput
        remotePasswordInput = ""
        guard !value.isEmpty else { return }
        let profile = settings.remoteProfile
        Task { await remote.submitPassword(profile: profile, password: value) }
    }

    private func connectRemote() {
        let profile = settings.remoteProfile
        Task { await remote.connectUsingSavedPassword(profile: profile) }
    }

    private func openInBrowser() {
        guard webReady, let url = ServerConfig.loopbackBaseURL(port: webPort) else { return }
        NSWorkspace.shared.open(url)
    }
}

/// Лист с журналом встроенного сервера или SSH (без паролей и ключей).
struct LogSheet: View {
    let lines: [String]
    var title: String = "Журнал сервера"
    @ObservedObject private var themeSync = ThemeSync.shared
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let theme = themeSync.theme
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(theme.accentSoft.color)
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(theme.accentBorder.color, lineWidth: 1)
                    Image(systemName: "doc.text")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(theme.accent.color)
                }
                .frame(width: 30, height: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(theme.text.color)
                    Text("Последние \(lines.count) строк · без паролей и ключей")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.muted.color)
                }
                Spacer()
                Button("Закрыть") { dismiss() }
                    .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
                    .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 18)
            .padding(.top, 16)
            .padding(.bottom, 12)

            Rectangle()
                .fill(theme.border.color)
                .frame(height: 1)

            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    if lines.isEmpty {
                        Text("Записей пока нет.")
                            .font(.system(size: 12))
                            .foregroundStyle(theme.muted.color)
                    } else {
                        ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                            Text(line)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(theme.textSecondary.color)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                .padding(12)
            }
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(theme.inputBg.color)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(theme.border.color, lineWidth: 1)
            )
            .padding(.horizontal, 18)
            .padding(.top, 14)

            Text("Пароль хранилища и ключи в журнал не пишутся.")
                .font(.system(size: 11))
                .foregroundStyle(theme.faint.color)
                .padding(.horizontal, 18)
                .padding(.top, 10)
                .padding(.bottom, 14)
        }
        .frame(width: 780, height: 480)
        .background(theme.bg.color)
        .environment(\.nativeTheme, theme)
    }
}
