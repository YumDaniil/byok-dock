import Foundation
import WebKit

/// Описание файла локального UI: имя в `Resources/app/public` и MIME-тип.
struct LocalUIResource: Equatable {
    let fileName: String
    let mimeType: String
}

/// Локальная схема `byokdock://app/…`: только белый список файлов из бандла.
/// Любой неизвестный путь, `..`, обратный слэш, NUL или percent-encoding → 404.
enum LocalUIScheme {
    static let scheme = "byokdock"
    static let host = "app"
    static let entryPath = "/index.html"
    static let entryURL = URL(string: "byokdock://app/index.html")!

    static let resources: [String: LocalUIResource] = [
        "/": LocalUIResource(fileName: "index.html", mimeType: "text/html; charset=utf-8"),
        "/index.html": LocalUIResource(fileName: "index.html", mimeType: "text/html; charset=utf-8"),
        "/ui.css": LocalUIResource(fileName: "ui.css", mimeType: "text/css; charset=utf-8"),
        "/ui.js": LocalUIResource(fileName: "ui.js", mimeType: "text/javascript; charset=utf-8"),
    ]

    /// CSP локального UI: только свои файлы и мост; внешние подключения запрещены.
    static let contentSecurityPolicy = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ].joined(separator: "; ")

    /// Разрешает только известные файлы UI. Возвращает nil для 404.
    static func resolve(path: String) -> LocalUIResource? {
        guard !path.isEmpty else { return nil }
        guard let decoded = path.removingPercentEncoding else { return nil }
        guard decoded.hasPrefix("/") else { return nil }
        guard !decoded.contains(".."), !decoded.contains("\\"), !decoded.contains("\0") else { return nil }
        return resources[decoded]
    }

    /// URL локального UI: только `byokdock://app/…`.
    static func isAppURL(_ url: URL) -> Bool {
        ServerConfig.isAllowedLocalUIURL(url)
    }

    /// Итоговый путь файла внутри каталога public (защита от выхода за пределы).
    static func fileURL(for resource: LocalUIResource, publicDirectory: URL) -> URL? {
        let base = publicDirectory.standardizedFileURL
        let candidate = base.appendingPathComponent(resource.fileName).standardizedFileURL
        guard candidate.path == base.path + "/" + resource.fileName else { return nil }
        return candidate
    }
}

/// Отдаёт файлы локального UI в WKWebView по схеме `byokdock://app/`.
final class LocalUISchemeHandler: NSObject, WKURLSchemeHandler {
    private let publicDirectory: URL

    init(publicDirectory: URL? = nil) {
        self.publicDirectory = publicDirectory
            ?? ServerConfig.localUIPublicDirectory
            ?? URL(fileURLWithPath: "/nonexistent")
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url,
              url.scheme?.lowercased() == LocalUIScheme.scheme,
              url.host?.lowercased() == LocalUIScheme.host else {
            respond(urlSchemeTask, status: 404, resource: nil, body: Data("Не найдено".utf8))
            return
        }
        guard let resource = LocalUIScheme.resolve(path: url.path),
              let fileURL = LocalUIScheme.fileURL(for: resource, publicDirectory: publicDirectory),
              let body = try? Data(contentsOf: fileURL) else {
            respond(urlSchemeTask, status: 404, resource: nil, body: Data("Не найдено".utf8))
            return
        }
        respond(urlSchemeTask, status: 200, resource: resource, body: body)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        // Ответ формируется синхронно; отменять нечего.
    }

    private func respond(_ task: WKURLSchemeTask, status: Int, resource: LocalUIResource?, body: Data) {
        guard let url = task.request.url else { return }
        var headers: [String: String] = [
            "Content-Length": String(body.count),
            "Cache-Control": status == 200 ? "no-cache" : "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        ]
        if let resource, status == 200 {
            headers["Content-Type"] = resource.mimeType
            headers["Content-Security-Policy"] = LocalUIScheme.contentSecurityPolicy
        } else {
            headers["Content-Type"] = "text/plain; charset=utf-8"
        }
        guard let response = HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        ) else { return }
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }
}
