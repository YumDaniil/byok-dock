import AppKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var menuBarController: MenuBarController?
    private var notificationObservers: [NSObjectProtocol] = []

    // MARK: Жизненный цикл

    func applicationWillFinishLaunching(_ notification: Notification) {
        // Single instance: второй запуск показывает окно уже работающего приложения и выходит.
        if let other = Self.otherInstance() {
            DistributedNotificationCenter.default().postNotificationName(
                .byokDockShowWindow,
                object: nil,
                userInfo: nil,
                deliverImmediately: true
            )
            other.activate(options: [])
            exit(EXIT_SUCCESS)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let state = AppState.shared
        menuBarController = MenuBarController(state: state)

        let center = DistributedNotificationCenter.default()
        let showToken = center.addObserver(forName: .byokDockShowWindow, object: nil, queue: .main) { _ in
            Task { @MainActor in
                AppState.shared.showMainWindow()
            }
        }
        notificationObservers.append(showToken)

        // При выключении/перезагрузке Mac не блокируем выход системы.
        let workspaceToken = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.willPowerOffNotification,
            object: nil,
            queue: .main
        ) { _ in
            Task { @MainActor in
                AppState.shared.isFullQuit = true
                AppState.shared.server.terminateNow()
                AppState.shared.remote.terminateNow()
                AppState.shared.deviceAgent.terminateNow()
            }
        }
        notificationObservers.append(workspaceToken)

        // Сервер стартует автоматически при открытии приложения (режим из настроек).
        Task { @MainActor in
            await state.startActiveServerOnLaunch()
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    /// ⌘Q и системный Quit не завершают приложение: окно скрывается, сервер и иконка остаются.
    /// Полный выход — только через пункт «Выйти полностью» (см. AppState.performFullQuit).
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if AppState.shared.isFullQuit {
            return .terminateNow
        }
        AppState.shared.hideMainWindow()
        return .terminateCancel
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            AppState.shared.showMainWindow()
        }
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        AppState.shared.server.terminateNow()
        AppState.shared.remote.terminateNow()
        AppState.shared.deviceAgent.terminateNow()
    }

    // MARK: Single instance

    private static func otherInstance() -> NSRunningApplication? {
        let bundleID = Bundle.main.bundleIdentifier ?? ServerConfig.bundleIdentifier
        let current = ProcessInfo.processInfo.processIdentifier
        return NSWorkspace.shared.runningApplications.first { app in
            app.bundleIdentifier == bundleID && app.processIdentifier != current && !app.isTerminated
        }
    }
}
