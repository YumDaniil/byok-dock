import SwiftUI
import AppKit

/// Цветовой токен нативной оболочки. Хранит sRGB-компоненты, чтобы:
/// - переводить цвет в SwiftUI (`Color`) и AppKit (`NSColor`) без хардкода по файлам;
/// - сравнивать темы (`Equatable`) и проверять контраст в self-тестах;
/// - принимать значения CSS-переменных из веб-UI (`#rrggbb`, `rgb()`, `rgba()`).
struct RGBAColor: Equatable {
    var r: Double
    var g: Double
    var b: Double
    var a: Double

    init(r: Double, g: Double, b: Double, a: Double = 1) {
        self.r = min(max(r, 0), 1)
        self.g = min(max(g, 0), 1)
        self.b = min(max(b, 0), 1)
        self.a = min(max(a, 0), 1)
    }

    static let clear = RGBAColor(r: 0, g: 0, b: 0, a: 0)
    static let white = RGBAColor(r: 1, g: 1, b: 1, a: 1)
    static let black = RGBAColor(r: 0, g: 0, b: 0, a: 1)

    /// Разбор CSS-цвета: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`, `transparent`.
    static func parse(_ raw: String) -> RGBAColor? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if text.isEmpty { return nil }
        if text == "transparent" { return .clear }

        if text.hasPrefix("#") {
            let hex = Array(text.dropFirst())
            func byte(_ pair: String) -> Double? {
                guard let value = Int(pair, radix: 16) else { return nil }
                return Double(value) / 255.0
            }
            switch hex.count {
            case 3, 4:
                let chars = hex.map { String($0) + String($0) }
                guard let r = byte(chars[0]), let g = byte(chars[1]), let b = byte(chars[2]) else { return nil }
                let a = hex.count == 4 ? (byte(chars[3]) ?? 1) : 1
                return RGBAColor(r: r, g: g, b: b, a: a)
            case 6, 8:
                guard let r = byte(String(hex[0...1])),
                      let g = byte(String(hex[2...3])),
                      let b = byte(String(hex[4...5])) else { return nil }
                let a = hex.count == 8 ? (byte(String(hex[6...7])) ?? 1) : 1
                return RGBAColor(r: r, g: g, b: b, a: a)
            default:
                return nil
            }
        }

        if text.hasPrefix("rgb(") || text.hasPrefix("rgba(") {
            guard let open = text.firstIndex(of: "("), let close = text.lastIndex(of: ")"), open < close else { return nil }
            let inner = text[text.index(after: open)..<close]
            let parts = inner.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
            guard parts.count == 3 || parts.count == 4 else { return nil }
            func channel(_ raw: String) -> Double? {
                guard let value = Double(raw), value >= 0, value <= 255 else { return nil }
                return value / 255.0
            }
            guard let r = channel(parts[0]), let g = channel(parts[1]), let b = channel(parts[2]) else { return nil }
            var a = 1.0
            if parts.count == 4 {
                guard let alpha = Double(parts[3]), alpha >= 0, alpha <= 1 else { return nil }
                a = alpha
            }
            return RGBAColor(r: r, g: g, b: b, a: a)
        }
        return nil
    }

    var color: Color {
        Color(.sRGB, red: r, green: g, blue: b, opacity: a)
    }

    var nsColor: NSColor {
        NSColor(srgbRed: CGFloat(r), green: CGFloat(g), blue: CGFloat(b), alpha: CGFloat(a))
    }

    /// `#rrggbb` без альфы (для проверок и отладки).
    var hex: String {
        String(
            format: "#%02x%02x%02x",
            Int((r * 255).rounded()),
            Int((g * 255).rounded()),
            Int((b * 255).rounded())
        )
    }

    var relativeLuminance: Double {
        func linear(_ c: Double) -> Double {
            c <= 0.03928 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }

    /// Коэффициент контраста WCAG (без учёта альфы; для непрозрачных токенов).
    static func contrastRatio(_ a: RGBAColor, _ b: RGBAColor) -> Double {
        let l1 = max(a.relativeLuminance, b.relativeLuminance)
        let l2 = min(a.relativeLuminance, b.relativeLuminance)
        return (l1 + 0.05) / (l2 + 0.05)
    }
}

/// Токены темы нативной оболочки. Значения по умолчанию повторяют `public/ui.css`:
/// нейтральные тёмная/светлая темы и пять акцентов. После загрузки веб-UI значения
/// основных переменных переопределяются тем, что реально отдаёт `getComputedStyle`.
struct NativeTheme: Equatable {
    var themeName: String      // разрешённая тема: "dark" | "light"
    var accentName: String     // "neutral" | "amber" | "blue" | "mint" | "violet"

    var bg: RGBAColor
    var bgElevated: RGBAColor
    var sidebar: RGBAColor
    var surface: RGBAColor
    var surface2: RGBAColor
    var surface3: RGBAColor
    var inputBg: RGBAColor
    var border: RGBAColor
    var borderStrong: RGBAColor
    var text: RGBAColor
    var textSecondary: RGBAColor
    var muted: RGBAColor
    var faint: RGBAColor
    var overlay: RGBAColor

    var accent: RGBAColor
    var accentStrong: RGBAColor
    var accentSoft: RGBAColor
    var accentBorder: RGBAColor
    var accentContrast: RGBAColor

    var danger: RGBAColor
    var dangerSoft: RGBAColor
    var dangerBorder: RGBAColor
    var dangerHover: RGBAColor
    var dangerOnSolid: RGBAColor

    var success: RGBAColor
    var successSoft: RGBAColor
    var successBorder: RGBAColor

    var warning: RGBAColor
    var warningSoft: RGBAColor
    var warningBorder: RGBAColor

    var isDark: Bool { themeName == "dark" }
    /// Панель заголовка — тот же тон, что и сайдбар веб-UI, чтобы не было шва.
    var panel: RGBAColor { sidebar }

    static let validThemes = ["light", "dark", "system"]
    static let validAccents = ["neutral", "amber", "blue", "mint", "violet"]

    static func normalizedAccent(_ raw: String?) -> String {
        guard let raw, validAccents.contains(raw) else { return "neutral" }
        return raw
    }

    static func resolvedThemeName(pref: String?, systemIsDark: Bool) -> String {
        switch pref ?? "" {
        case "light": return "light"
        case "dark": return "dark"
        default: return systemIsDark ? "dark" : "light"
        }
    }

    private static func token(_ hex: String) -> RGBAColor {
        RGBAColor.parse(hex) ?? .black
    }

    /// Базовая палитра для темы и акцента (значения из `public/ui.css`).
    static func base(isDark: Bool, accent accentName: String) -> NativeTheme {
        let accent = normalizedAccent(accentName)

        var theme: NativeTheme
        if isDark {
            theme = NativeTheme(
                themeName: "dark",
                accentName: accent,
                bg: token("#090a0c"),
                bgElevated: token("#0c0e11"),
                sidebar: token("#0b0d10"),
                surface: token("#111317"),
                surface2: token("#16191e"),
                surface3: token("#1d2127"),
                inputBg: token("#0e1114"),
                border: token("#232830"),
                borderStrong: token("#343b47"),
                text: token("#f3f4f6"),
                textSecondary: token("#c6ccd5"),
                muted: token("#8c94a1"),
                faint: token("#657080"),
                overlay: RGBAColor(r: 0, g: 0, b: 0, a: 0.58),
                accent: token("#f4f4f5"),
                accentStrong: token("#ffffff"),
                accentSoft: RGBAColor(r: 1, g: 1, b: 1, a: 0.08),
                accentBorder: RGBAColor(r: 1, g: 1, b: 1, a: 0.24),
                accentContrast: token("#0a0b0d"),
                danger: token("#f87171"),
                dangerSoft: RGBAColor(r: 248.0 / 255.0, g: 113.0 / 255.0, b: 113.0 / 255.0, a: 0.12),
                dangerBorder: RGBAColor(r: 248.0 / 255.0, g: 113.0 / 255.0, b: 113.0 / 255.0, a: 0.32),
                dangerHover: token("#fca5a5"),
                dangerOnSolid: token("#1a0505"),
                success: token("#4ade80"),
                successSoft: RGBAColor(r: 74.0 / 255.0, g: 222.0 / 255.0, b: 128.0 / 255.0, a: 0.10),
                successBorder: RGBAColor(r: 74.0 / 255.0, g: 222.0 / 255.0, b: 128.0 / 255.0, a: 0.28),
                warning: token("#fbbf24"),
                warningSoft: RGBAColor(r: 251.0 / 255.0, g: 191.0 / 255.0, b: 36.0 / 255.0, a: 0.10),
                warningBorder: RGBAColor(r: 251.0 / 255.0, g: 191.0 / 255.0, b: 36.0 / 255.0, a: 0.28)
            )
        } else {
            // В светлой теме семантические цвета чуть темнее исходных root-переменных
            // веб-UI: так текст предупреждений и ошибок остаётся читаемым на белом.
            theme = NativeTheme(
                themeName: "light",
                accentName: accent,
                bg: token("#ffffff"),
                bgElevated: token("#fbfbfc"),
                sidebar: token("#f8f8f9"),
                surface: token("#ffffff"),
                surface2: token("#f6f6f7"),
                surface3: token("#efeff2"),
                inputBg: token("#ffffff"),
                border: token("#e4e4e7"),
                borderStrong: token("#d1d1d6"),
                text: token("#111113"),
                textSecondary: token("#3f3f46"),
                muted: token("#6b7280"),
                faint: token("#9ca3af"),
                overlay: RGBAColor(r: 17.0 / 255.0, g: 17.0 / 255.0, b: 19.0 / 255.0, a: 0.34),
                accent: token("#111113"),
                accentStrong: token("#000000"),
                accentSoft: RGBAColor(r: 17.0 / 255.0, g: 17.0 / 255.0, b: 19.0 / 255.0, a: 0.06),
                accentBorder: RGBAColor(r: 17.0 / 255.0, g: 17.0 / 255.0, b: 19.0 / 255.0, a: 0.22),
                accentContrast: token("#ffffff"),
                danger: token("#dc2626"),
                dangerSoft: RGBAColor(r: 220.0 / 255.0, g: 38.0 / 255.0, b: 38.0 / 255.0, a: 0.08),
                dangerBorder: RGBAColor(r: 220.0 / 255.0, g: 38.0 / 255.0, b: 38.0 / 255.0, a: 0.26),
                dangerHover: token("#fca5a5"),
                dangerOnSolid: token("#1a0505"),
                success: token("#15803d"),
                successSoft: RGBAColor(r: 21.0 / 255.0, g: 128.0 / 255.0, b: 61.0 / 255.0, a: 0.08),
                successBorder: RGBAColor(r: 21.0 / 255.0, g: 128.0 / 255.0, b: 61.0 / 255.0, a: 0.26),
                warning: token("#b45309"),
                warningSoft: RGBAColor(r: 180.0 / 255.0, g: 83.0 / 255.0, b: 9.0 / 255.0, a: 0.08),
                warningBorder: RGBAColor(r: 180.0 / 255.0, g: 83.0 / 255.0, b: 9.0 / 255.0, a: 0.26)
            )
        }

        // Акценты — точные значения из ui.css для каждой темы.
        switch (isDark, accent) {
        case (true, "amber"):
            theme.accent = token("#f59e0b")
            theme.accentStrong = token("#fbbf24")
            theme.accentSoft = RGBAColor(r: 245.0 / 255.0, g: 158.0 / 255.0, b: 11.0 / 255.0, a: 0.14)
            theme.accentBorder = RGBAColor(r: 245.0 / 255.0, g: 158.0 / 255.0, b: 11.0 / 255.0, a: 0.38)
            theme.accentContrast = token("#1b1303")
        case (true, "blue"):
            theme.accent = token("#5b9cf6")
            theme.accentStrong = token("#7bb0ff")
            theme.accentSoft = RGBAColor(r: 91.0 / 255.0, g: 156.0 / 255.0, b: 246.0 / 255.0, a: 0.15)
            theme.accentBorder = RGBAColor(r: 91.0 / 255.0, g: 156.0 / 255.0, b: 246.0 / 255.0, a: 0.40)
            theme.accentContrast = token("#06101e")
        case (true, "mint"):
            theme.accent = token("#2dd4bf")
            theme.accentStrong = token("#5eead4")
            theme.accentSoft = RGBAColor(r: 45.0 / 255.0, g: 212.0 / 255.0, b: 191.0 / 255.0, a: 0.13)
            theme.accentBorder = RGBAColor(r: 45.0 / 255.0, g: 212.0 / 255.0, b: 191.0 / 255.0, a: 0.36)
            theme.accentContrast = token("#042f2e")
        case (true, "violet"):
            theme.accent = token("#a78bfa")
            theme.accentStrong = token("#c4b5fd")
            theme.accentSoft = RGBAColor(r: 167.0 / 255.0, g: 139.0 / 255.0, b: 250.0 / 255.0, a: 0.15)
            theme.accentBorder = RGBAColor(r: 167.0 / 255.0, g: 139.0 / 255.0, b: 250.0 / 255.0, a: 0.40)
            theme.accentContrast = token("#1b1238")
        case (false, "amber"):
            theme.accent = token("#b45309")
            theme.accentStrong = token("#92400e")
            theme.accentSoft = RGBAColor(r: 180.0 / 255.0, g: 83.0 / 255.0, b: 9.0 / 255.0, a: 0.09)
            theme.accentBorder = RGBAColor(r: 180.0 / 255.0, g: 83.0 / 255.0, b: 9.0 / 255.0, a: 0.30)
            theme.accentContrast = token("#ffffff")
        case (false, "blue"):
            theme.accent = token("#2563eb")
            theme.accentStrong = token("#1d4ed8")
            theme.accentSoft = RGBAColor(r: 37.0 / 255.0, g: 99.0 / 255.0, b: 235.0 / 255.0, a: 0.08)
            theme.accentBorder = RGBAColor(r: 37.0 / 255.0, g: 99.0 / 255.0, b: 235.0 / 255.0, a: 0.28)
            theme.accentContrast = token("#ffffff")
        case (false, "mint"):
            theme.accent = token("#0f766e")
            theme.accentStrong = token("#115e59")
            theme.accentSoft = RGBAColor(r: 15.0 / 255.0, g: 118.0 / 255.0, b: 110.0 / 255.0, a: 0.08)
            theme.accentBorder = RGBAColor(r: 15.0 / 255.0, g: 118.0 / 255.0, b: 110.0 / 255.0, a: 0.28)
            theme.accentContrast = token("#ffffff")
        case (false, "violet"):
            theme.accent = token("#6d28d9")
            theme.accentStrong = token("#5b21b6")
            theme.accentSoft = RGBAColor(r: 109.0 / 255.0, g: 40.0 / 255.0, b: 217.0 / 255.0, a: 0.08)
            theme.accentBorder = RGBAColor(r: 109.0 / 255.0, g: 40.0 / 255.0, b: 217.0 / 255.0, a: 0.28)
            theme.accentContrast = token("#ffffff")
        default:
            break
        }
        return theme
    }

    /// Тема из разрешённой темы/акцента и необязательных CSS-переменных веб-UI.
    static func make(
        themeName: String,
        accentName: String,
        cssVars: [String: String] = [:],
        systemIsDark: Bool = false
    ) -> NativeTheme {
        let resolved = resolvedThemeName(pref: themeName, systemIsDark: systemIsDark)
        let accent = normalizedAccent(accentName)
        var theme = base(isDark: resolved == "dark", accent: accent)

        func override(_ field: inout RGBAColor, _ key: String) {
            guard let raw = cssVars[key], let color = RGBAColor.parse(raw) else { return }
            field = color
        }

        // Основные переменные — как в ui.css; если веб-UI поменяет палитру,
        // оболочка подхватит новые значения без правок Swift-кода.
        override(&theme.bg, "bg")
        override(&theme.bgElevated, "bg-elevated")
        override(&theme.sidebar, "sidebar")
        override(&theme.surface, "surface")
        override(&theme.surface2, "surface-2")
        override(&theme.surface3, "surface-3")
        override(&theme.inputBg, "input-bg")
        override(&theme.border, "border")
        override(&theme.borderStrong, "border-strong")
        override(&theme.text, "text")
        override(&theme.textSecondary, "text-secondary")
        override(&theme.muted, "muted")
        override(&theme.faint, "faint")
        override(&theme.overlay, "overlay")
        override(&theme.accent, "accent")
        override(&theme.accentStrong, "accent-strong")
        override(&theme.accentSoft, "accent-soft")
        override(&theme.accentBorder, "accent-border")
        override(&theme.accentContrast, "accent-contrast")

        return theme
    }
}

/// Первичная тема до загрузки веб-UI: системная светлая/тёмная + нейтральный акцент.
/// Если в прошлом запуске веб-UI уже синхронизировал тему, используем её, чтобы
/// окно не мигало другим цветом при старте.
enum ThemeBootstrap {
    static func initialTheme(storedTheme: String?, storedAccent: String?, systemIsDark: Bool) -> NativeTheme {
        let stored = storedTheme.flatMap { ($0 == "dark" || $0 == "light") ? $0 : nil }
        let resolved = stored ?? (systemIsDark ? "dark" : "light")
        let accent = NativeTheme.normalizedAccent(storedAccent)
        return NativeTheme.make(themeName: resolved, accentName: accent, systemIsDark: systemIsDark)
    }
}

/// Геометрия нативной оболочки (в точках).
enum NativeLayout {
    static let headerHeight: CGFloat = 54
    /// Верхняя зона веб-UI, зарезервированная под нативные traffic lights (CSS --app-top-safe).
    static let appTopSafeHeight: CGFloat = 40
    /// Зона слева под нативные traffic lights (x ≈ 14…70) + воздух до логотипа.
    static let trafficLightReserve: CGFloat = 84
    static let headerHorizontalPadding: CGFloat = 14
    static let controlHeight: CGFloat = 30
    static let controlRadius: CGFloat = 9
    static let cardRadius: CGFloat = 16
    static let windowMinWidth: CGFloat = 1000
    static let windowMinHeight: CGFloat = 720
    static let settingsWidth: CGFloat = 620
    static let settingsHeight: CGFloat = 720
}

/// Ключи и JS-мост темы: совпадают с `public/ui.js` (`byokdock_theme`, `byokdock_accent`).
enum ThemeBridgeSpec {
    static let handlerName = "byokTheme"
    static let themeStorageKey = "byokdock_theme"
    static let accentStorageKey = "byokdock_accent"
    static let messageType = "theme"

    static let cssVariableNames = [
        "bg", "bg-elevated", "sidebar", "surface", "surface-2", "surface-3", "input-bg",
        "border", "border-strong", "text", "text-secondary", "muted", "faint", "overlay",
        "accent", "accent-strong", "accent-soft", "accent-border", "accent-contrast"
    ]

    /// Внедряется в веб-UI: читает dataset.theme/dataset.accent и CSS-переменные
    /// и присылает их в нативный `WKScriptMessageHandler` при загрузке и изменениях.
    static let userScript: String = """
    (function () {
      if (window.__byokThemeBridge) { return; }
      window.__byokThemeBridge = true;
      var THEME_KEY = '\(themeStorageKey)';
      var ACCENT_KEY = '\(accentStorageKey)';
      var NAMES = \(cssVariableNamesJSON);
      function readVar(name) {
        try {
          var value = getComputedStyle(document.documentElement).getPropertyValue('--' + name);
          return value ? value.trim() : '';
        } catch (e) { return ''; }
      }
      function readStorage(key) {
        try { return localStorage.getItem(key); } catch (e) { return null; }
      }
      function payload() {
        var root = document.documentElement;
        var vars = {};
        for (var i = 0; i < NAMES.length; i++) { vars[NAMES[i]] = readVar(NAMES[i]); }
        return {
          type: '\(messageType)',
          resolved: root.dataset.theme || 'dark',
          accent: root.dataset.accent || 'neutral',
          pref: readStorage(THEME_KEY),
          accentPref: readStorage(ACCENT_KEY),
          vars: vars
        };
      }
      function send() {
        try {
          var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(handlerName);
          if (handler) { handler.postMessage(payload()); }
        } catch (e) {}
      }
      window.__byokThemeSend = send;
      var scheduled = false;
      function schedule() {
        if (scheduled) { return; }
        scheduled = true;
        if (window.requestAnimationFrame) {
          window.requestAnimationFrame(function () { scheduled = false; send(); });
        } else {
          scheduled = false;
          send();
        }
      }
      var root = document.documentElement;
      if (root && window.MutationObserver) {
        new MutationObserver(schedule).observe(root, {
          attributes: true,
          attributeFilter: ['data-theme', 'data-accent']
        });
      }
      send();
      window.addEventListener('load', send);
      window.addEventListener('pageshow', send);
    })();
    """

    private static var cssVariableNamesJSON: String {
        let quoted = cssVariableNames.map { "'\($0)'" }.joined(separator: ", ")
        return "[\(quoted)]"
    }
}

private struct NativeThemeKey: EnvironmentKey {
    static let defaultValue = NativeTheme.make(themeName: "dark", accentName: "neutral")
}

extension EnvironmentValues {
    var nativeTheme: NativeTheme {
        get { self[NativeThemeKey.self] }
        set { self[NativeThemeKey.self] = newValue }
    }
}
