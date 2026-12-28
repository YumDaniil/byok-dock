import SwiftUI

/// Верхняя нативная панель: статус сервера, кнопки управления, порт и быстрые действия.
struct ToolbarView: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var server: ServerController
    let onSettings: () -> Void
    let onOpenBrowser: () -> Void
    let onShowLog: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 10, height: 10)
                VStack(alignment: .leading, spacing: 1) {
                    Text(statusTitle)
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                    Text(statusSubtitle)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer(minLength: 8)
                if server.state.isRunning && server.activeLan {
                    Label("LAN: без шифрования", systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.orange)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: 6)
                                .fill(Color.orange.opacity(0.14))
                        )
                        .help("Сервер доступен другим устройствам в локальной сети. Трафик не шифруется.")
                }
                Button("Запустить") { server.startRequested() }
                    .disabled(!canStart)
                Button("Остановить") { server.stopRequested() }
                    .disabled(!canStop)
                Button("Перезапустить") { server.restartRequested() }
                    .disabled(!canRestart)
                Divider().frame(height: 18)
                Button {
                    onOpenBrowser()
                } label: {
                    Label("В браузере", systemImage: "safari")
                }
                .disabled(!server.state.isRunning)
                .help("Открыть локальный веб-UI в браузере")
                Button {
                    onShowLog()
                } label: {
                    Label("Журнал", systemImage: "doc.text")
                }
                .help("Журнал встроенного сервера")
                Button {
                    onSettings()
                } label: {
                    Label("Настройки", systemImage: "gearshape")
                }
                .help("Настройки порта, LAN и Keychain")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)

            if server.state.isRunning && server.activeLan {
                lanBanner
            }
        }
        .background(.bar)
    }

    private var lanBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
            Text("LAN-доступ включён: сервер доступен другим устройствам в локальной сети. Трафик не шифруется — только доверенная сеть, доступ по ключу хаба.")
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(.orange)
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.10))
        .overlay(alignment: .top) {
            Divider()
        }
    }

    private var canStart: Bool {
        switch server.state {
        case .stopped, .error: return true
        default: return false
        }
    }

    private var canStop: Bool {
        server.state.isRunning || server.state.isStarting
    }

    private var canRestart: Bool {
        switch server.state {
        case .running, .error, .stopped: return true
        default: return false
        }
    }

    private var statusColor: Color {
        switch server.state {
        case .running: return .green
        case .starting, .stopping, .needsPassword: return .orange
        case .error: return .red
        case .stopped: return .secondary
        }
    }

    private var statusTitle: String {
        switch server.state {
        case .stopped: return "Сервер остановлен"
        case .needsPassword: return "Нужен пароль хранилища"
        case .starting: return "Запуск сервера…"
        case .running: return server.activeLan ? "Работает (LAN)" : "Работает"
        case .stopping: return "Остановка сервера…"
        case .error: return "Ошибка"
        }
    }

    private var statusSubtitle: String {
        switch server.state {
        case .stopped:
            return "Локальный шлюз не запущен · порт \(settings.port)"
        case .needsPassword(let message):
            return message ?? "Введите пароль хранилища в окне, чтобы разблокировать сервер"
        case .starting:
            return "http://\(ServerConfig.loopbackHost):\(settings.port)"
        case .running:
            let port = server.activePort ?? settings.port
            if server.activeLan {
                let addresses = ServerConfig.localIPv4Addresses()
                let lanPart = addresses.isEmpty
                    ? "0.0.0.0:\(port)"
                    : addresses.map { "\($0):\(port)" }.joined(separator: ", ")
                return "Локально: http://\(ServerConfig.loopbackHost):\(port) · LAN: http://\(lanPart)"
            }
            return "http://\(ServerConfig.loopbackHost):\(port)"
        case .stopping:
            return "Останавливаем процесс Node…"
        case .error(let message):
            return message
        }
    }
}
