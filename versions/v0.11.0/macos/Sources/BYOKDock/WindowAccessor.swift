import SwiftUI
import AppKit

/// Пробрасывает NSWindow из SwiftUI-иерархии в AppState для настройки делегата и показа окна.
struct WindowAccessor: NSViewRepresentable {
    let onWindow: (NSWindow) -> Void

    func makeNSView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.onWindow = onWindow
        return view
    }

    func updateNSView(_ nsView: ProbeView, context: Context) {
        nsView.onWindow = onWindow
        if let window = nsView.window {
            onWindow(window)
        }
    }

    final class ProbeView: NSView {
        var onWindow: ((NSWindow) -> Void)?
        private var delivered = false

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard let window, !delivered else { return }
            delivered = true
            onWindow?(window)
        }
    }
}
