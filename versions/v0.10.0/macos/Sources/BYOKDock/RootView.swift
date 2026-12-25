import SwiftUI

/// Корневое содержимое окна: только локальный веб-UI в WKWebView.
/// Мост управления сервером/настройками подключается в `WebContentView`.
struct RootView: View {
    let state: AppState
    @ObservedObject private var themeSync = ThemeSync.shared

    var body: some View {
        WebContentView(onLog: { message in
            if state.settings.mode == .remote {
                state.remote.note(message)
            } else {
                state.server.note(message)
            }
        })
        .frame(minWidth: NativeLayout.windowMinWidth, minHeight: NativeLayout.windowMinHeight)
        .background(themeSync.theme.bg.color)
        .background(WindowAccessor { window in state.configureWindow(window) })
        .onAppear {
            remoteRefresh()
            DispatchQueue.main.async {
                if let window = NSApp.windows.first(where: { $0.title == ServerConfig.appName }) {
                    state.configureWindow(window)
                }
            }
        }
        .animation(.easeInOut(duration: 0.18), value: themeSync.theme)
    }

    private func remoteRefresh() {
        state.remote.refreshKeychainStatus(profile: state.settings.remoteProfile)
    }
}
