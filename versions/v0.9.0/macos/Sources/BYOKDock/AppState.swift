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

/// Общее состояние приложения: настройки, контроллер сервера, главное окно.
/// Нативное окно настроек удалено (v0.6.0): всё содержимое — в веб-UI.
@MainActor
final class AppState: NSObject {
    static let shared = AppState()

    let settings: AppSettings
    let server: ServerController
    let remote: RemoteServerController
    let deviceAgent: DeviceAgentController
    let themeSync: ThemeSync
    let mainWindowDelegate = MainWindowDelegate()

    weak var mainWindow: NSWindow?
    private var didConfigureWindow = false
    private var cancellables = Set<AnyCancellable>()
    var isFullQuit = false
    var isQuitting = false

    override private init() {
        settings = AppSettings()
        server = ServerController(settings: settings)
        remote = RemoteServerController()
        deviceAgent = DeviceAgentController()
        themeSync = ThemeSync.shared
        super.init()
        deviceAgent.attach(state: self)

        themeSync.$theme
            .receive(on: RunLoop.main)
            .sink { [weak self] theme in
                self?.applyTheme(theme)
            }
            .store(in: &cancellables)
    }

    func configureWindow(_ window: NSWindow) {
        mainWindow = window
        window.delegate = mainWindowDelegate
        window.title = ServerConfig.appName
        window.isReleasedWhenClosed = false

        // Content уходит под прозрачный titlebar; нативные traffic lights остаются
        // поверх веб-UI, а верхняя зона под них зарезервирована в CSS.
        applyWindowChrome(window)
        // SwiftUI Window может повторно применить свой titlebar после первого
        // viewDidMoveToWindow — закрепляем прозрачный full-size chrome ещё раз.
        DispatchQueue.main.async { [weak window] in
            guard let window else { return }
            self.applyWindowChrome(window)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak window] in
            guard let window else { return }
            self.applyWindowChrome(window)
        }
        window.isMovableByWindowBackground = true
        window.tabbingMode = .disallowed
        applyTheme(themeSync.theme)

        let minimum = NSSize(width: NativeLayout.windowMinWidth, height: NativeLayout.windowMinHeight)
        window.minSize = minimum
        if !didConfigureWindow {
            didConfigureWindow = true
            if window.frame.width < minimum.width || window.frame.height < minimum.height {
                window.setContentSize(NSSize(width: 1180, height: 800))
            }
            window.center()
        }
    }

    /// Закрепляет прозрачный полноразмерный chrome окна: контент уходит под
    /// titlebar, а нативные traffic lights остаются поверх веб-UI.
    private func applyWindowChrome(_ window: NSWindow) {
        window.styleMask.insert(.fullSizeContentView)
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.toolbar = nil
    }

    /// Тема/акцент нативной оболочки применяются к окну (traffic lights, фон).
    private func applyTheme(_ theme: NativeTheme) {
        guard let window = mainWindow else { return }
        window.appearance = NSAppearance(named: theme.isDark ? .darkAqua : .aqua)
        window.backgroundColor = theme.bg.nsColor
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

    /// Активен всегда один сервер: при переходе на удалённый локальный
    /// останавливается, при возврате — запускается снова (из Keychain/пароля).
    func switchMode(_ newMode: ServerMode) {
        guard settings.mode != newMode else { return }
        Task { @MainActor in
            await self.switchModeAsync(newMode)
        }
    }

    /// Переключение режима с ожиданием результата (используется мостом `mode.set`).
    func switchModeAsync(_ newMode: ServerMode) async {
        guard settings.mode != newMode else { return }
        settings.mode = newMode
        if newMode == .remote {
            await server.stop()
            await remote.connectUsingSavedPassword(profile: settings.remoteProfile)
        } else {
            await remote.disconnect()
            await server.startOnLaunch()
        }
    }

    /// Автозапуск при открытии приложения с учётом сохранённого режима.
    func startActiveServerOnLaunch() async {
        if settings.mode == .remote {
            await remote.startOnLaunch(profile: settings.remoteProfile)
        } else {
            await server.startOnLaunch()
        }
    }

    /// Пункт «Выйти полностью» из меню иконки — единственный путь полного выхода.
    func requestFullQuit() {
        guard !isQuitting else { return }
        if server.state.isRunning || server.state.isStarting || remote.state.isConnected || remote.state.isBusy {
            let alert = NSAlert()
            alert.messageText = "Сервер BYOK Dock ещё работает"
            alert.informativeText = "Выйти полностью? Локальный сервер и SSH-туннель будут остановлены. Удалённый сервер на другом устройстве может остаться работать."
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
            await remote.disconnect()
            remote.terminateNow()
            deviceAgent.terminateNow()
            isFullQuit = true
            NSApp.terminate(nil)
        }
    }
}
