import AppKit
import SwiftUI
import Combine

extension Notification.Name {
    static let byokDockShowWindow = Notification.Name("ru.byokdock.app.showWindow")
}

/// Делегат главного окна: красная кнопка не закрывает окно, а скрывает его.
/// Приложение, иконка в строке меню и сервер продолжают работать.
@MainActor
final class MainWindowDelegate: NSObject, NSWindowDelegate {
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }
}

/// Общее состояние приложения: настройки, контроллер сервера, главное окно и окно настроек.
@MainActor
final class AppState: NSObject {
    static let shared = AppState()

    let settings: AppSettings
    let server: ServerController
    let mainWindowDelegate = MainWindowDelegate()

    weak var mainWindow: NSWindow?
    private var settingsWindow: NSWindow?
    private var didConfigureWindow = false
    var isFullQuit = false
    var isQuitting = false

    override private init() {
        settings = AppSettings()
        server = ServerController(settings: settings)
        super.init()
    }

    func configureWindow(_ window: NSWindow) {
        mainWindow = window
        window.delegate = mainWindowDelegate
        window.title = ServerConfig.appName
        window.isReleasedWhenClosed = false
        let minimum = NSSize(width: 1000, height: 720)
        window.minSize = minimum
        if !didConfigureWindow {
            didConfigureWindow = true
            if window.frame.width < minimum.width || window.frame.height < minimum.height {
                window.setContentSize(NSSize(width: 1180, height: 800))
            }
            window.center()
        }
    }

    func showMainWindow() {
        if let window = mainWindow {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
        }
        NSApp.activate()
    }

    func hideMainWindow() {
        mainWindow?.orderOut(nil)
    }

    func openSettings() {
        if settingsWindow == nil {
            let view = SettingsView(settings: settings, server: server)
            let hosting = NSHostingController(rootView: view)
            let window = NSWindow(contentViewController: hosting)
            window.title = "Настройки BYOK Dock"
            window.styleMask = [.titled, .closable, .miniaturizable]
            window.isReleasedWhenClosed = false
            window.setContentSize(NSSize(width: 580, height: 680))
            window.center()
            settingsWindow = window
        }
        server.refreshKeychainStatus()
        settingsWindow?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    /// Пункт «Выйти полностью» из меню иконки — единственный путь полного выхода.
    func requestFullQuit() {
        guard !isQuitting else { return }
        if server.state.isRunning || server.state.isStarting {
            let alert = NSAlert()
            alert.messageText = "Сервер BYOK Dock ещё работает"
            alert.informativeText = "Выйти полностью? Сервер будет остановлен."
            alert.alertStyle = .warning
            alert.addButton(withTitle: "Выйти полностью")
            alert.addButton(withTitle: "Отмена")
            guard alert.runModal() == .alertFirstButtonReturn else { return }
        }
        performFullQuit()
    }

    func performFullQuit() {
        guard !isQuitting else { return }
        isQuitting = true
        Task { @MainActor in
            await server.stop()
            isFullQuit = true
            NSApp.terminate(nil)
        }
    }
}
