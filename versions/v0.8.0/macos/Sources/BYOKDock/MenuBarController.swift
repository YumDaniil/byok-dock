import AppKit
import Combine

/// Минимальное меню иконки в строке меню macOS (v0.6.0):
/// «Открыть BYOK Dock», строка статуса и «Выйти полностью».
/// Все действия сервера и настройки — в веб-UI.
@MainActor
final class MenuBarController: NSObject, NSMenuDelegate {
    private let state: AppState
    private let statusItem: NSStatusItem
    private let menu = NSMenu()
    private let openItem = NSMenuItem(title: "Открыть BYOK Dock", action: #selector(openWindow), keyEquivalent: "")
    private let statusMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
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
        state.settings.$port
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
        quitItem.target = self

        menu.addItem(openItem)
        menu.addItem(.separator())
        menu.addItem(statusMenuItem)
        menu.addItem(.separator())
        menu.addItem(quitItem)
    }

    func menuWillOpen(_ menu: NSMenu) {
        updateMenu()
    }

    private func updateMenu() {
        if state.settings.mode == .remote {
            statusMenuItem.title = "Статус: \(remoteStatusText())"
        } else {
            statusMenuItem.title = "Статус: \(localStatusText())"
        }
        quitItem.isEnabled = !state.isQuitting
    }

    private func localStatusText() -> String {
        switch state.server.state {
        case .stopped:
            return "сервер остановлен"
        case .needsPassword:
            return "нужен пароль хранилища — откройте окно"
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

    @objc private func openWindow() {
        state.showMainWindow()
    }

    @objc private func quitFully() {
        state.requestFullQuit()
    }
}
