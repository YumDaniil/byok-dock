import SwiftUI
import AppKit

/// Корневое содержимое окна: единая нативная панель в стиле веб-UI + WKWebView
/// с веб-UI v0.2 + нативные экраны пароля/ошибок в том же стиле.
struct RootView: View {
    let state: AppState
    @ObservedObject var settings: AppSettings
    @ObservedObject var server: ServerController
    @ObservedObject private var themeSync = ThemeSync.shared

    @State private var passwordInput = ""
    @State private var showLog = false
    @State private var webReloadID = UUID()
    @FocusState private var passwordFocused: Bool

    init(state: AppState) {
        self.state = state
        self.settings = state.settings
        self.server = state.server
    }

    private var webURL: URL? {
        guard server.state.isRunning, let port = server.activePort else { return nil }
        return ServerConfig.loopbackBaseURL(port: port)
    }

    private var allowedPort: Int {
        server.activePort ?? settings.port
    }

    private var allowedHosts: Set<String> {
        ServerConfig.allowedWebHosts(lan: server.activeLan)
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
                    onSettings: { state.openSettings() },
                    onOpenBrowser: { openInBrowser() },
                    onShowLog: { showLog = true }
                )
                ZStack {
                    // WKWebView остаётся в иерархии даже при остановленном сервере,
                    // чтобы не терять сессию веб-UI (localStorage/ключ хаба).
                    WebContentView(
                        url: webURL,
                        reloadID: webReloadID,
                        port: allowedPort,
                        allowedHosts: allowedHosts,
                        onLog: { message in server.note(message) }
                    )
                    if !server.state.isRunning {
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
            DispatchQueue.main.async {
                if let window = NSApp.windows.first(where: { $0.title == ServerConfig.appName }) {
                    state.configureWindow(window)
                }
            }
        }
        .sheet(isPresented: $showLog) {
            LogSheet(lines: server.logLines)
        }
        .onChange(of: server.state) { _, newValue in
            if newValue.isRunning {
                webReloadID = UUID()
            }
            if case .needsPassword = newValue {
                passwordInput = ""
            }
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
        .frame(maxWidth: .infinity, maxHeight: .infinity)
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

    private func progressCard(theme: NativeTheme, title: String, subtitle: String) -> some View {
        cardChrome(theme: theme, maxWidth: 400) {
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

    private func submitPassword() {
        let value = passwordInput
        passwordInput = ""
        guard !value.isEmpty else { return }
        Task { await server.submitPassword(value) }
    }

    private func openInBrowser() {
        guard server.state.isRunning, let port = server.activePort, let url = ServerConfig.loopbackBaseURL(port: port) else { return }
        NSWorkspace.shared.open(url)
    }
}

/// Лист с журналом встроенного сервера (без паролей и ключей).
struct LogSheet: View {
    let lines: [String]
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
                    Text("Журнал сервера")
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
