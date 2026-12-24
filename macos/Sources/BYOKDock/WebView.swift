import SwiftUI
import WebKit

/// WKWebView с жёстким ограничением навигации: только локальный HTTP-UI на текущем порту.
/// Внешние ссылки и новые окна не открываются. Через JS-мост тема и акцент веб-UI
/// передаются нативной оболочке (см. `ThemeBridgeSpec`, `ThemeSync`).
struct WebContentView: NSViewRepresentable {
    let url: URL?
    let reloadID: UUID
    let port: Int
    let allowedHosts: Set<String>
    let onLog: (String) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.add(
            context.coordinator.messageHandler,
            name: ThemeBridgeSpec.handlerName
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
        context.coordinator.webView = webView
        if let url {
            context.coordinator.load(url: url, reloadID: reloadID, force: true)
        }
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.webView = webView
        webView.underPageBackgroundColor = ThemeSync.shared.theme.bg.nsColor
        if let url {
            context.coordinator.load(url: url, reloadID: reloadID, force: false)
        }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var parent: WebContentView
        weak var webView: WKWebView?
        let messageHandler = ThemeMessageHandler()
        private var lastReloadID: UUID?
        private var lastURL: URL?

        init(_ parent: WebContentView) {
            self.parent = parent
        }

        func load(url: URL, reloadID: UUID, force: Bool) {
            if !force, lastReloadID == reloadID, lastURL == url { return }
            lastReloadID = reloadID
            lastURL = url
            let request = URLRequest(
                url: url,
                cachePolicy: .reloadIgnoringLocalAndRemoteCacheData,
                timeoutInterval: 10
            )
            webView?.load(request)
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
            if ServerConfig.isAllowedWebURL(url, port: parent.port, allowedHosts: parent.allowedHosts) {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
                let scheme = url.scheme ?? "?"
                let host = url.host ?? "?"
                parent.onLog("Переход из веб-UI заблокирован (только локальный UI): \(scheme)://\(host)")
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
            // Страховочный запрос темы после загрузки: пользовательский скрипт
            // присылает её сам, но повтор не мешает (например, при кэшированной странице).
            webView.evaluateJavaScript("window.__byokThemeSend && window.__byokThemeSend();", completionHandler: nil)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            let nsError = error as NSError
            if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
            parent.onLog("Не удалось загрузить локальный веб-UI: \(nsError.localizedDescription)")
        }
    }
}
