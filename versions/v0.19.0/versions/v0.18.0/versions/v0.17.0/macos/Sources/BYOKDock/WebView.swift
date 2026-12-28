import SwiftUI
import WebKit
import Combine

/// WKWebView с локальным UI из бандла (`byokdock://app/index.html`).
/// Навигация разрешена только внутри `byokdock://app`; внешние переходы и окна
/// блокируются. JS-мост `byokdock` управляет сервером и настройками, `byokTheme` —
/// синхронизирует тему/акцент с нативной оболочкой.
struct WebContentView: NSViewRepresentable {
    var onLog: (String) -> Void = { _ in }

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeNSView(context: Context) -> NSView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false

        let schemeHandler = LocalUISchemeHandler()
        configuration.setURLSchemeHandler(schemeHandler, forURLScheme: LocalUIScheme.scheme)

        let bridge = context.coordinator.bridge ?? AppBridge(state: AppState.shared)
        context.coordinator.bridge = bridge
        configuration.userContentController.addScriptMessageHandler(
            bridge,
            contentWorld: .page,
            name: AppBridge.handlerName
        )
        configuration.userContentController.add(
            context.coordinator.messageHandler,
            name: ThemeBridgeSpec.handlerName
        )
        configuration.userContentController.addUserScript(
            WKUserScript(
                source: "window.__BYOK_APP__ = true;",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        configuration.userContentController.addUserScript(
            WKUserScript(
                source: ThemeBridgeSpec.userScript,
                injectionTime: .atDocumentEnd,
                forMainFrameOnly: true
            )
        )

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsMagnification = false
        webView.underPageBackgroundColor = ThemeSync.shared.theme.bg.nsColor
        WebZoomController.shared.attach(webView)

        let container = WebUIContainerView(webView: webView)
        context.coordinator.webView = webView
        context.coordinator.container = container
        context.coordinator.schemeHandler = schemeHandler
        context.coordinator.startObservers()

        let request = URLRequest(
            url: LocalUIScheme.entryURL,
            cachePolicy: .reloadIgnoringLocalAndRemoteCacheData,
            timeoutInterval: 10
        )
        if let publicDir = ServerConfig.localUIPublicDirectory,
           let entryFile = LocalUIScheme.fileURL(for: LocalUIResource(fileName: "index.html", mimeType: "text/html; charset=utf-8"), publicDirectory: publicDir) {
            DispatchQueue.main.async {
                webView.loadFileURL(entryFile, allowingReadAccessTo: publicDir)
            }
        } else {
            DispatchQueue.main.async {
                webView.load(request)
            }
        }
        return container
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.webView?.underPageBackgroundColor = ThemeSync.shared.theme.bg.nsColor
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var parent: WebContentView
        weak var webView: WKWebView?
        weak var container: NSView?
        var bridge: AppBridge?
        var schemeHandler: LocalUISchemeHandler?
        let messageHandler = ThemeMessageHandler()
        private var cancellables = Set<AnyCancellable>()

        init(_ parent: WebContentView) {
            self.parent = parent
        }

        func startObservers() {
            guard cancellables.isEmpty else { return }
            let notify: () -> Void = { [weak self] in self?.notifyStatusChanged() }
            AppState.shared.server.$state
                .receive(on: RunLoop.main)
                .sink { _ in notify() }
                .store(in: &cancellables)
            AppState.shared.remote.$state
                .receive(on: RunLoop.main)
                .sink { _ in notify() }
                .store(in: &cancellables)
            AppState.shared.settings.$port
                .receive(on: RunLoop.main)
                .sink { _ in notify() }
                .store(in: &cancellables)
            AppState.shared.settings.$lan
                .receive(on: RunLoop.main)
                .sink { _ in notify() }
                .store(in: &cancellables)
            AppState.shared.settings.$mode
                .receive(on: RunLoop.main)
                .sink { _ in notify() }
                .store(in: &cancellables)
            AppState.shared.settings.$remoteProfile
                .receive(on: RunLoop.main)
                .sink { _ in notify() }
                .store(in: &cancellables)
        }

        func notifyStatusChanged() {
            webView?.evaluateJavaScript(
                "window.__byokStatusChanged && window.__byokStatusChanged();",
                completionHandler: nil
            )
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if LocalUIScheme.isAppURL(url) {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
                let scheme = url.scheme ?? "?"
                let host = url.host ?? "?"
                parent.onLog("Переход из веб-UI заблокирован (только локальный UI приложения): \(scheme)://\(host)")
            }
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            parent.onLog("Всплывающее окно из веб-UI заблокировано.")
            return nil
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            // Страховочный запрос темы и статуса после загрузки.
            WebZoomController.shared.apply()
            webView.evaluateJavaScript("window.__byokThemeSend && window.__byokThemeSend();", completionHandler: nil)
            webView.evaluateJavaScript(
                "window.__byokStatusChanged && window.__byokStatusChanged();",
                completionHandler: nil
            )
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            let nsError = error as NSError
            if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
            parent.onLog("Не удалось загрузить локальный веб-UI: \(nsError.localizedDescription)")
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            parent.onLog("Процесс веб-UI завершился — перезагружаем локальный интерфейс.")
            webView.load(URLRequest(url: LocalUIScheme.entryURL))
        }
    }
}

/// Контейнер окна: WKWebView на всё окно + прозрачная зона перетаскивания
/// в верхней полосе (после traffic lights), чтобы окно тянулось за свободную часть UI.
final class WebUIContainerView: NSView {
    let webView: WKWebView
    let dragHandle = WindowDragHandleView()

    init(webView: WKWebView) {
        self.webView = webView
        super.init(frame: .zero)
        webView.translatesAutoresizingMaskIntoConstraints = false
        dragHandle.translatesAutoresizingMaskIntoConstraints = false
        addSubview(webView)
        addSubview(dragHandle)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: trailingAnchor),
            webView.topAnchor.constraint(equalTo: topAnchor),
            webView.bottomAnchor.constraint(equalTo: bottomAnchor),
            dragHandle.leadingAnchor.constraint(equalTo: leadingAnchor, constant: NativeLayout.trafficLightReserve),
            dragHandle.trailingAnchor.constraint(equalTo: trailingAnchor),
            dragHandle.topAnchor.constraint(equalTo: topAnchor),
            dragHandle.heightAnchor.constraint(equalToConstant: NativeLayout.appTopSafeHeight),
        ])
    }

    required init?(coder: NSCoder) {
        nil
    }
}

/// Прозрачная зона перетаскивания окна в зарезервированной верхней полосе.
final class WindowDragHandleView: NSView {
    override var acceptsFirstResponder: Bool { false }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}
