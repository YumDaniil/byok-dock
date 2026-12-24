import SwiftUI
import AppKit

@main
struct BYOKDockApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        Window(ServerConfig.appName, id: "main") {
            RootView(state: AppState.shared)
        }
        .defaultSize(width: 1180, height: 800)
        .commands {
            CommandGroup(replacing: .appSettings) {
                Button("Настройки…") {
                    AppState.shared.openSettings()
                }
                .keyboardShortcut(",", modifiers: .command)
            }
        }
    }
}
