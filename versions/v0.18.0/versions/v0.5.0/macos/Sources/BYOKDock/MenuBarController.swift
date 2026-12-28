import AppKit
import Combine

/// Иконка в строке меню macOS. Видна всё время, пока приложение запущено.
/// Меню: открыть окно, статус, старт/стоп/перезапуск, настройки, «Выйти полностью».
@MainActor
final class MenuBarController: NSObject, NSMenuDelegate {
    private let state: AppState
    private let statusItem: NSStatusItem
    private let menu = NSMenu()
    private let openItem = NSMenuItem(title: "Открыть BYOK Dock", action: #selector(openWindow), keyEquivalent: "")
    private let statusMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let modeLocalItem = NSMenuItem(title: "Режим: Локальный", action: #selector(selectLocalMode), keyEquivalent: "")
    private let modeRemoteItem = NSMenuItem(title: "Режим: Удалённый (SSH)", action: #selector(selectRemoteMode), keyEquivalent: "")
    private let startItem = NSMenuItem(title: "Запустить", action: #selector(startServer), keyEquivalent: "")
    private let stopItem = NSMenuItem(title: "Остановить", action: #selector(stopServer), keyEquivalent: "")
    private let restartItem = NSMenuItem(title: "Перезапустить", action: #selector(restartServer), keyEquivalent: "")
    private let settingsItem = NSMenuItem(title: "Настройки…", action: #selector(openSettings), keyEquivalent: ",")
    private let quitItem = NSMenuItem(title: "Выйти полностью", action: #selector(quitFully), keyEquivalent: "")
    private var cancellables = Set<AnyCancellable>()

    init(state: AppState) {
        self.state = state
        self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        super.init()

        if let button = statusItem.button {
            button.image = Self.makeStatusIcon()
            button.image?.isTemplate = true
            button.toolTip = "BYOK Dock"
            button.setAccessibilityLabel("BYOK Dock")
        }

        menu.delegate = self
        buildMenu()
        statusItem.menu = menu

        state.server.$state
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateMenu() }
            .store(in: &cancellables)
        state.remote.$state
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateMenu() }
            .store(in: &cancellables)
        state.settings.$mode
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateMenu() }
            .store(in: &cancellables)
        state.settings.$remoteProfile
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateMenu() }
            .store(in: &cancellables)
        state.settings.$port
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateMenu() }
            .store(in: &cancellables)
        state.settings.$lan
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateMenu() }
            .store(in: &cancellables)
        updateMenu()
    }

    private static func makeStatusIcon() -> NSImage {
        let configuration = NSImage.SymbolConfiguration(pointSize: 14, weight: .semibold)
        if let image = NSImage(systemSymbolName: "key.fill", accessibilityDescription: "BYOK Dock")?
            .withSymbolConfiguration(configuration) {
            image.isTemplate = true
            return image
        }
        // Запасной вариант — простая template-иконка, если SF Symbol недоступен.
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size)
        image.lockFocus()
        NSColor.black.setFill()
        NSBezierPath(ovalIn: NSRect(x: 3, y: 3, width: 12, height: 12)).fill()
        image.unlockFocus()
        image.isTemplate = true
        return image
    }

    private func buildMenu() {
        openItem.target = self
        statusMenuItem.isEnabled = false
        modeLocalItem.target = self
        modeRemoteItem.target = self
        startItem.target = self
        stopItem.target = self
        restartItem.target = self
        settingsItem.target = self
        quitItem.target = self

        menu.addItem(openItem)
        menu.addItem(.separator())
        menu.addItem(statusMenuItem)
        menu.addItem(modeLocalItem)
        menu.addItem(modeRemoteItem)
        menu.addItem(.separator())
        menu.addItem(startItem)
        menu.addItem(stopItem)
        menu.addItem(restartItem)
        menu.addItem(.separator())
        menu.addItem(settingsItem)
        menu.addItem(.separator())
        menu.addItem(quitItem)
    }

    func menuWillOpen(_ menu: NSMenu) {
        updateMenu()
    }

    private func updateMenu() {
        let isRemote = state.settings.mode == .remote
        statusMenuItem.title = "Статус: \(statusText())"
        modeLocalItem.state = isRemote ? .off : .on
        modeRemoteItem.state = isRemote ? .on : .off
        if isRemote {
            startItem.title = "Подключить"
            stopItem.title = "Отключить"
            restartItem.title = "Переподнять туннель"
            switch state.remote.state {
            case .disconnected, .error:
                startItem.isEnabled = true
            default:
                startItem.isEnabled = false
            }
            stopItem.isEnabled = state.remote.state.isConnected || state.remote.state.isBusy
            restartItem.isEnabled = state.remote.state.isConnected || state.remote.state.isError
        } else {
            startItem.title = "Запустить"
            stopItem.title = "Остановить"
            restartItem.title = "Перезапустить"
            startItem.isEnabled = {
                switch state.server.state {
                case .stopped, .error: return true
                default: return false
                }
            }()
            stopItem.isEnabled = state.server.state.isRunning || state.server.state.isStarting
            restartItem.isEnabled = {
                switch state.server.state {
                case .running, .error, .stopped: return true
                default: return false
                }
            }()
        }
        quitItem.isEnabled = !state.isQuitting
        if isRemote {
            if case .needsPassword = state.remote.state {
                statusMenuItem.title = "Статус: нужен пароль удалённого vault — откройте окно"
            }
        } else if case .needsPassword = state.server.state {
            statusMenuItem.title = "Статус: нужен пароль хранилища — откройте окно"
        }
    }

    private func statusText() -> String {
        if state.settings.mode == .remote {
            return remoteStatusText()
        }
        switch state.server.state {
        case .stopped:
            return "остановлен"
        case .needsPassword:
            return "нужен пароль хранилища"
        case .starting:
            return "запуск…"
        case .running:
            let port = state.server.activePort ?? state.settings.port
            if state.server.activeLan {
                return "работает (LAN, без шифрования), порт \(port)"
            }
            return "работает, http://\(ServerConfig.loopbackHost):\(port)"
        case .stopping:
            return "остановка…"
        case .error(let message):
            let short = message.count > 60 ? String(message.prefix(60)) + "…" : message
            return "ошибка: \(short)"
        }
    }

    private func remoteStatusText() -> String {
        let target = state.settings.remoteProfile.displayTarget
        switch state.remote.state {
        case .disconnected:
            return "удалённый отключён · \(target)"
        case .needsPassword:
            return "нужен пароль удалённого vault · \(target)"
        case .checking:
            return "проверка SSH… · \(target)"
        case .startingRemote:
            return "запуск serve на \(target)…"
        case .tunneling:
            return "поднимаем SSH-туннель… · \(target)"
        case .connected:
            let port = state.remote.activeLocalPort ?? state.settings.remoteProfile.localPort
            return "удалённый работает, SSH-туннель 127.0.0.1:\(port) → \(target)"
        case .error(let message):
            let short = message.count > 60 ? String(message.prefix(60)) + "…" : message
            return "ошибка SSH: \(short)"
        }
    }

    // MARK: Действия меню

    @objc private func openWindow() {
        state.showMainWindow()
    }

    @objc private func selectLocalMode() {
        state.switchMode(.local)
    }

    @objc private func selectRemoteMode() {
        state.switchMode(.remote)
    }

    @objc private func startServer() {
        if state.settings.mode == .remote {
            if case .needsPassword = state.remote.state {
                state.showMainWindow()
                return
            }
            let profile = state.settings.remoteProfile
            Task { @MainActor in
                await state.remote.connectUsingSavedPassword(profile: profile)
            }
            return
        }
        switch state.server.state {
        case .needsPassword:
            state.showMainWindow()
        case .stopped, .error:
            if !state.server.hasUnlockedPassword {
                state.showMainWindow()
            }
            state.server.startRequested()
        default:
            break
        }
    }

    @objc private func stopServer() {
        if state.settings.mode == .remote {
            Task { @MainActor in
                await state.remote.disconnect()
            }
            return
        }
        state.server.stopRequested()
    }

    @objc private func restartServer() {
        if state.settings.mode == .remote {
            if case .needsPassword = state.remote.state {
                state.showMainWindow()
                return
            }
            let profile = state.settings.remoteProfile
            Task { @MainActor in
                await state.remote.restartTunnel(profile: profile)
            }
            return
        }
        if case .needsPassword = state.server.state {
            state.showMainWindow()
            return
        }
        state.server.restartRequested()
    }

    @objc private func openSettings() {
        state.openSettings()
    }

    @objc private func quitFully() {
        state.requestFullQuit()
    }
}
