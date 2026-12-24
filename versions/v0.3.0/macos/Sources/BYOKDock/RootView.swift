import SwiftUI
import AppKit

/// Корневое содержимое окна: нативная панель + WKWebView с веб-UI v0.2 + нативные заглушки/ввод пароля.
struct RootView: View {
    let state: AppState
    @ObservedObject var settings: AppSettings
    @ObservedObject var server: ServerController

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
        VStack(spacing: 0) {
            ToolbarView(
                settings: settings,
                server: server,
                onSettings: { state.openSettings() },
                onOpenBrowser: { openInBrowser() },
                onShowLog: { showLog = true }
            )
            Divider()
            ZStack {
                WebContentView(
                    url: webURL,
                    reloadID: webReloadID,
                    port: allowedPort,
                    allowedHosts: allowedHosts,
                    onLog: { message in server.note(message) }
                )
                if !server.state.isRunning {
                    placeholder
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(minWidth: 1000, minHeight: 720)
        .background(WindowAccessor { window in state.configureWindow(window) })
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
    }

    // MARK: Заглушка, пока сервер не запущен

    private var placeholder: some View {
        ZStack {
            Color(nsColor: .windowBackgroundColor)
            switch server.state {
            case .needsPassword(let message):
                passwordCard(message: message)
            case .stopped:
                statusCard(
                    icon: "stop.circle",
                    title: "Сервер остановлен",
                    subtitle: "Нажмите «Запустить», чтобы открыть локальный веб-UI.",
                    showStart: true,
                    error: nil
                )
            case .starting:
                VStack(spacing: 12) {
                    ProgressView()
                    Text("Запуск сервера…")
                        .font(.headline)
                    Text("http://\(ServerConfig.loopbackHost):\(settings.port)/")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
            case .stopping:
                VStack(spacing: 12) {
                    ProgressView()
                    Text("Остановка сервера…")
                        .font(.headline)
                }
            case .error(let message):
                statusCard(
                    icon: "exclamationmark.triangle.fill",
                    title: "Сервер не запущен",
                    subtitle: nil,
                    showStart: true,
                    error: message
                )
            case .running:
                EmptyView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func statusCard(icon: String, title: String, subtitle: String?, showStart: Bool, error: String?) -> some View {
        VStack(spacing: 14) {
            Image(systemName: icon)
                .font(.system(size: 36))
                .foregroundStyle(error == nil ? Color.secondary : Color.red)
            Text(title)
                .font(.title2.weight(.semibold))
            if let subtitle {
                Text(subtitle)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            if let error {
                Text(error)
                    .font(.callout)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 520)
                    .textSelection(.enabled)
            }
            if showStart {
                Button("Запустить") {
                    server.startRequested()
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(32)
        .frame(maxWidth: 640)
        .background(
            RoundedRectangle(cornerRadius: 16)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16)
                .stroke(Color.secondary.opacity(0.22))
        )
    }

    private func passwordCard(message: String?) -> some View {
        VStack(spacing: 14) {
            Image(systemName: "lock.fill")
                .font(.system(size: 36))
                .foregroundStyle(.orange)
            Text("Введите пароль хранилища")
                .font(.title2.weight(.semibold))
            Text("Пароль нужен для расшифровки локального хранилища ключей (vault.enc). Это не ключ хаба (byokdock_…) и не ключ провайдера.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 470)
            SecureField("Пароль хранилища", text: $passwordInput)
                .textFieldStyle(.roundedBorder)
                .frame(width: 340)
                .focused($passwordFocused)
                .onSubmit { submitPassword() }
            if let message {
                Label(message, systemImage: "exclamationmark.triangle.fill")
                    .font(.callout)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 470)
            }
            Button("Разблокировать") {
                submitPassword()
            }
            .buttonStyle(.borderedProminent)
            .disabled(passwordInput.isEmpty)
            Text("После успешного запуска пароль сохраняется в Keychain macOS (ru.byokdock.app).")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(32)
        .frame(maxWidth: 580)
        .background(
            RoundedRectangle(cornerRadius: 16)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16)
                .stroke(Color.secondary.opacity(0.22))
        )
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
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Журнал сервера")
                    .font(.headline)
                Spacer()
                Button("Закрыть") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    if lines.isEmpty {
                        Text("Записей пока нет.")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                            Text(line)
                                .font(.system(size: 11, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                .padding(8)
            }
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill(Color(nsColor: .textBackgroundColor))
            )
            Text("Пароль хранилища и ключи в журнал не пишутся.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(18)
        .frame(width: 760, height: 440)
    }
}
