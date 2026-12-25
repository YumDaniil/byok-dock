import SwiftUI
import AppKit

/// Единственное окно приложения: локальный веб-UI из бандла в WKWebView.
/// Нативной шапки и окна настроек больше нет — всё в веб-UI и JS-мосте `byokdock`.
@main
struct BYOKDockApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        Window(ServerConfig.appName, id: "main") {
            RootView(state: AppState.shared)
        }
        .defaultSize(width: 1180, height: 800)
    }
}
