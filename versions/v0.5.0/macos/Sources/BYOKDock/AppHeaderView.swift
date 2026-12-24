import SwiftUI
import AppKit

/// Единая верхняя панель окна в стиле веб-UI: нативные traffic lights встроены
/// в зарезервированную зону слева, затем логотип и название, переключатель
/// «Локальный / Удалённый», статус, LAN/SSH-бейдж и компактные кнопки.
/// Панель же служит областью перетаскивания окна (свободная часть и фон).
struct AppHeaderView: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var server: ServerController
    @ObservedObject var remote: RemoteServerController
    let onSettings: () -> Void
    let onOpenBrowser: () -> Void
    let onShowLog: () -> Void
    let onSwitchMode: (ServerMode) -> Void

    @Environment(\.nativeTheme) private var theme

    private var isRemote: Bool { settings.mode == .remote }

    var body: some View {
        GeometryReader { proxy in
            let compact = proxy.size.width < 1280
            HStack(spacing: 8) {
                brand
                ModeSwitchView(
                    mode: settings.mode,
                    disabled: server.state.isStarting || server.state.isStopping,
                    compact: compact,
                    onChange: onSwitchMode
                )
                if isRemote {
                    RemoteStatusBadge(
                        host: settings.remoteProfile.displayTarget,
                        compact: compact,
                        warning: remote.state.isError
                    )
                }
                WindowDragView()
                    .frame(maxWidth: .infinity, minHeight: NativeLayout.headerHeight)
                statusArea(compact: compact)
                if !isRemote && server.state.isRunning && server.activeLan {
                    lanBadge(compact: compact)
                }
                actions
            }
            .padding(.leading, NativeLayout.trafficLightReserve)
            .padding(.trailing, NativeLayout.headerHorizontalPadding)
            .frame(width: proxy.size.width, height: NativeLayout.headerHeight)
            .background(theme.panel.color)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(theme.border.color)
                    .frame(height: 1)
            }
        }
        .frame(height: NativeLayout.headerHeight)
    }

    // MARK: Бренд

    private var brand: some View {
        HStack(spacing: 10) {
            BrandMark(size: 30)
            VStack(alignment: .leading, spacing: 1) {
                Text("BYOK Dock")
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(theme.text.color)
                    .lineLimit(1)
                Text(isRemote ? "ssh remote dock" : "local key dock")
                    .font(.system(size: 9.5, weight: .regular, design: .monospaced))
                    .foregroundStyle(theme.faint.color)
                    .lineLimit(1)
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    // MARK: Статус

    private func statusArea(compact: Bool) -> some View {
        HStack(spacing: 8) {
            ZStack {
                Circle()
                    .fill(statusColor.color.opacity(0.16))
                    .frame(width: 16, height: 16)
                Circle()
                    .fill(statusColor.color)
                    .frame(width: 8, height: 8)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(statusTitle)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(theme.text.color)
                    .lineLimit(1)
                if !compact {
                    Text(statusSubtitle)
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.muted.color)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .frame(maxWidth: compact ? 150 : 320, alignment: .leading)
        }
        .help(statusSubtitle)
        .animation(.easeOut(duration: 0.15), value: server.state)
        .animation(.easeOut(duration: 0.15), value: remote.state)
        .animation(.easeOut(duration: 0.15), value: settings.mode)
    }

    private func lanBadge(compact: Bool) -> some View {
        HStack(spacing: 5) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10.5, weight: .semibold))
            if !compact {
                Text("LAN · без шифрования")
                    .font(.system(size: 10.5, weight: .semibold))
                    .lineLimit(1)
            }
        }
        .foregroundStyle(theme.warning.color)
        .padding(.horizontal, compact ? 8 : 9)
        .frame(height: 26)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(theme.warningSoft.color)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(theme.warningBorder.color, lineWidth: 1)
        )
        .help("Сервер доступен другим устройствам в локальной сети. Трафик не шифруется — только доверенная сеть, доступ по ключу хаба.")
        .accessibilityLabel("LAN-доступ включён, трафик не шифруется")
    }

    // MARK: Кнопки

    private var actions: some View {
        HStack(spacing: 6) {
            Button {
                startActive()
            } label: {
                Label(isRemote ? "Подключить" : "Запустить", systemImage: isRemote ? "link" : "play.fill")
            }
            .buttonStyle(NativeButtonStyle(kind: .primary, size: .small))
            .disabled(!canStart)
            .help(isRemote ? "Подключиться к удалённому серверу по SSH" : "Запустить локальный сервер")

            Button {
                stopActive()
            } label: {
                Label(isRemote ? "Отключить" : "Остановить", systemImage: "stop.fill")
            }
            .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
            .disabled(!canStop)
            .help(isRemote ? "Закрыть SSH-туннель (удалённый сервер может остаться работать)" : "Остановить локальный сервер")

            iconButton("arrow.clockwise", help: isRemote ? "Переподнять SSH-туннель" : "Перезапустить сервер", disabled: !canRestart) {
                restartActive()
            }
            iconButton("safari", help: "Открыть веб-UI в браузере", disabled: !webReady) {
                onOpenBrowser()
            }
            iconButton("doc.text", help: isRemote ? "Журнал SSH" : "Журнал встроенного сервера") {
                onShowLog()
            }
            iconButton("gearshape", help: "Настройки порта, LAN, SSH и Keychain") {
                onSettings()
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    private func iconButton(
        _ systemName: String,
        help: String,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 12.5, weight: .medium))
        }
        .buttonStyle(NativeButtonStyle(kind: .ghost, size: .icon))
        .disabled(disabled)
        .help(help)
        .accessibilityLabel(help)
    }

    private func startActive() {
        if isRemote {
            let profile = settings.remoteProfile
            Task { @MainActor in
                await remote.connectUsingSavedPassword(profile: profile)
            }
        } else {
            server.startRequested()
        }
    }

    private func stopActive() {
        if isRemote {
            Task { @MainActor in
                await remote.disconnect()
            }
        } else {
            server.stopRequested()
        }
    }

    private func restartActive() {
        if isRemote {
            let profile = settings.remoteProfile
            Task { @MainActor in
                await remote.restartTunnel(profile: profile)
            }
        } else {
            server.restartRequested()
        }
    }

    // MARK: Состояние

    private var canStart: Bool {
        if isRemote {
            switch remote.state {
            case .disconnected, .error: return true
            default: return false
            }
        }
        switch server.state {
        case .stopped, .error: return true
        default: return false
        }
    }

    private var canStop: Bool {
        if isRemote {
            return remote.state.isConnected || remote.state.isBusy
        }
        return server.state.isRunning || server.state.isStarting
    }

    private var canRestart: Bool {
        if isRemote {
            return remote.state.isConnected || remote.state.isError
        }
        switch server.state {
        case .running, .error, .stopped: return true
        default: return false
        }
    }

    private var webReady: Bool {
        isRemote ? remote.state.isConnected : server.state.isRunning
    }

    private var statusColor: RGBAColor {
        if isRemote {
            switch remote.state {
            case .connected: return theme.success
            case .checking, .startingRemote, .tunneling, .needsPassword: return theme.warning
            case .error: return theme.danger
            case .disconnected: return theme.faint
            }
        }
        switch server.state {
        case .running: return theme.success
        case .starting, .stopping, .needsPassword: return theme.warning
        case .error: return theme.danger
        case .stopped: return theme.faint
        }
    }

    private var statusTitle: String {
        if isRemote {
            switch remote.state {
            case .disconnected: return "Удалённый сервер отключён"
            case .needsPassword: return "Нужен пароль удалённого vault"
            case .checking: return "Проверка SSH…"
            case .startingRemote: return "Запуск удалённого сервера…"
            case .tunneling: return "Поднимаем SSH-туннель…"
            case .connected: return "Работает (удалённо)"
            case .error: return "Ошибка SSH"
            }
        }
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
        if isRemote {
            let profile = settings.remoteProfile
            switch remote.state {
            case .disconnected:
                return "SSH: \(profile.displayTarget) · порт \(profile.remotePort) · режим «Удалённый»"
            case .needsPassword(let message):
                return message ?? "Введите пароль удалённого vault в окне"
            case .checking:
                return "ssh \(profile.displayTarget) · BatchMode=yes · StrictHostKeyChecking=yes"
            case .startingRemote:
                return "\(profile.displayTarget) · serve --password-stdin в фоне"
            case .tunneling:
                let port = remote.activeLocalPort ?? profile.localPort
                return "127.0.0.1:\(port) → 127.0.0.1:\(profile.remotePort) через \(profile.displayTarget)"
            case .connected:
                let port = remote.activeLocalPort ?? profile.localPort
                return "\(profile.displayTarget) · http://\(ServerConfig.loopbackHost):\(port)/ · SSH-туннель"
            case .error(let message):
                return message
            }
        }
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
