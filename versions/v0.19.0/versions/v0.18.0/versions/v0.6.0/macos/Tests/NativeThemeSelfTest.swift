import Foundation
import SwiftUI

@main
struct NativeThemeSelfTest {
    static var passCount = 0
    static var failCount = 0

    static func check(_ condition: Bool, _ label: String) {
        if condition {
            passCount += 1
            print("  PASS  \(label)")
        } else {
            failCount += 1
            print("  FAIL  \(label)")
        }
    }

    static func checkEqual(_ actual: String, _ expected: String, _ label: String) {
        check(actual == expected, "\(label): \(actual)\(actual == expected ? "" : " (ожидалось \(expected))")")
    }

    static func checkClose(_ actual: Double, _ expected: Double, _ label: String) {
        check(abs(actual - expected) < 0.002, "\(label): \(String(format: "%.3f", actual))")
    }

    static func main() {
        print("NativeTheme self-test")

        testPalettes()
        testAccents()
        testColorParsing()
        testCSSOverrides()
        testBootstrap()
        testResolution()
        testContrast()
        testLayout()
        testBridgeSpec()

        print("Итого: PASS=\(passCount) FAIL=\(failCount)")
        if failCount > 0 {
            exit(1)
        }
    }

    static func testPalettes() {
        let dark = NativeTheme.make(themeName: "dark", accentName: "neutral")
        checkEqual(dark.themeName, "dark", "тёмная тема")
        checkEqual(dark.bg.hex, "#090a0c", "dark --bg")
        checkEqual(dark.sidebar.hex, "#0b0d10", "dark --sidebar")
        checkEqual(dark.panel.hex, "#0b0d10", "панель = sidebar (без шва с сайдбаром)")
        checkEqual(dark.surface.hex, "#111317", "dark --surface")
        checkEqual(dark.surface2.hex, "#16191e", "dark --surface-2")
        checkEqual(dark.surface3.hex, "#1d2127", "dark --surface-3")
        checkEqual(dark.inputBg.hex, "#0e1114", "dark --input-bg")
        checkEqual(dark.border.hex, "#232830", "dark --border")
        checkEqual(dark.borderStrong.hex, "#343b47", "dark --border-strong")
        checkEqual(dark.text.hex, "#f3f4f6", "dark --text")
        checkEqual(dark.muted.hex, "#8c94a1", "dark --muted")
        checkEqual(dark.faint.hex, "#657080", "dark --faint")
        checkEqual(dark.accent.hex, "#f4f4f5", "dark --accent (neutral)")
        checkEqual(dark.accentContrast.hex, "#0a0b0d", "dark --accent-contrast")
        checkClose(dark.overlay.a, 0.58, "dark --overlay alpha")

        let light = NativeTheme.make(themeName: "light", accentName: "neutral")
        checkEqual(light.themeName, "light", "светлая тема")
        checkEqual(light.bg.hex, "#ffffff", "light --bg")
        checkEqual(light.sidebar.hex, "#f8f8f9", "light --sidebar")
        checkEqual(light.surface.hex, "#ffffff", "light --surface")
        checkEqual(light.surface2.hex, "#f6f6f7", "light --surface-2")
        checkEqual(light.border.hex, "#e4e4e7", "light --border")
        checkEqual(light.borderStrong.hex, "#d1d1d6", "light --border-strong")
        checkEqual(light.text.hex, "#111113", "light --text")
        checkEqual(light.muted.hex, "#6b7280", "light --muted")
        checkEqual(light.faint.hex, "#9ca3af", "light --faint")
        checkEqual(light.accent.hex, "#111113", "light --accent (neutral)")
        checkEqual(light.accentContrast.hex, "#ffffff", "light --accent-contrast")
        checkClose(light.overlay.a, 0.34, "light --overlay alpha")
    }

    static func testAccents() {
        let expected: [(Bool, String, String, String, String)] = [
            (true, "amber", "#f59e0b", "#fbbf24", "#1b1303"),
            (true, "blue", "#5b9cf6", "#7bb0ff", "#06101e"),
            (true, "mint", "#2dd4bf", "#5eead4", "#042f2e"),
            (true, "violet", "#a78bfa", "#c4b5fd", "#1b1238"),
            (false, "amber", "#b45309", "#92400e", "#ffffff"),
            (false, "blue", "#2563eb", "#1d4ed8", "#ffffff"),
            (false, "mint", "#0f766e", "#115e59", "#ffffff"),
            (false, "violet", "#6d28d9", "#5b21b6", "#ffffff")
        ]
        for item in expected {
            let theme = NativeTheme.make(themeName: item.0 ? "dark" : "light", accentName: item.1)
            checkEqual(theme.accent.hex, item.2, "\(item.0 ? "dark" : "light") \(item.1) accent")
            checkEqual(theme.accentStrong.hex, item.3, "\(item.0 ? "dark" : "light") \(item.1) accent-strong")
            checkEqual(theme.accentContrast.hex, item.4, "\(item.0 ? "dark" : "light") \(item.1) accent-contrast")
        }
        checkEqual(NativeTheme.normalizedAccent("neon"), "neutral", "неизвестный акцент → neutral")
        checkEqual(NativeTheme.make(themeName: "dark", accentName: "nope").accentName, "neutral", "акцент по умолчанию")
    }

    static func testColorParsing() {
        checkEqual(RGBAColor.parse("#fff")?.hex ?? "nil", "#ffffff", "hex #fff")
        checkEqual(RGBAColor.parse("#123456")?.hex ?? "nil", "#123456", "hex #123456")
        checkEqual(RGBAColor.parse("RGB(17, 17, 19)")?.hex ?? "nil", "#111113", "rgb()")
        let rgba = RGBAColor.parse("rgba(255, 255, 255, .08)")
        checkEqual(rgba?.hex ?? "nil", "#ffffff", "rgba() цвет")
        checkClose(rgba?.a ?? -1, 0.08, "rgba() альфа")
        let hexAlpha = RGBAColor.parse("#11223380")
        checkClose(hexAlpha?.a ?? -1, 128.0 / 255.0, "hex8 альфа")
        check(RGBAColor.parse("not-a-color") == nil, "некорректный цвет → nil")
        check(RGBAColor.parse("rgba(999, 0, 0, 1)") == nil, "rgb вне диапазона → nil")
    }

    static func testCSSOverrides() {
        let theme = NativeTheme.make(
            themeName: "dark",
            accentName: "blue",
            cssVars: [
                "bg": "#010203",
                "sidebar": "#0a0b0c",
                "surface": "rgb(20, 21, 22)",
                "accent": "#336699",
                "accent-contrast": "#fefefe",
                "border": "rgba(255, 255, 255, .2)",
                "text": "bad-value"
            ]
        )
        checkEqual(theme.bg.hex, "#010203", "CSS override --bg")
        checkEqual(theme.sidebar.hex, "#0a0b0c", "CSS override --sidebar")
        checkEqual(theme.surface.hex, "#141516", "CSS override --surface (rgb)")
        checkEqual(theme.accent.hex, "#336699", "CSS override --accent")
        checkEqual(theme.accentContrast.hex, "#fefefe", "CSS override --accent-contrast")
        checkClose(theme.border.a, 0.2, "CSS override --border alpha")
        checkEqual(theme.text.hex, "#f3f4f6", "некорректный CSS override игнорируется")
    }

    static func testBootstrap() {
        let initialDark = ThemeBootstrap.initialTheme(storedTheme: nil, storedAccent: nil, systemIsDark: true)
        checkEqual(initialDark.themeName, "dark", "до загрузки UI: системная тёмная")
        checkEqual(initialDark.accentName, "neutral", "до загрузки UI: нейтральный акцент")
        let initialLight = ThemeBootstrap.initialTheme(storedTheme: nil, storedAccent: nil, systemIsDark: false)
        checkEqual(initialLight.themeName, "light", "до загрузки UI: системная светлая")
        let stored = ThemeBootstrap.initialTheme(storedTheme: "light", storedAccent: "mint", systemIsDark: true)
        checkEqual(stored.themeName, "light", "сохранённая тема важнее системной")
        checkEqual(stored.accentName, "mint", "сохранённый акцент")
        let invalid = ThemeBootstrap.initialTheme(storedTheme: "sepia", storedAccent: "bad", systemIsDark: false)
        checkEqual(invalid.themeName, "light", "некорректная тема → системная")
        checkEqual(invalid.accentName, "neutral", "некорректный акцент → neutral")
    }

    static func testResolution() {
        checkEqual(NativeTheme.resolvedThemeName(pref: "system", systemIsDark: true), "dark", "system + тёмная ОС")
        checkEqual(NativeTheme.resolvedThemeName(pref: "system", systemIsDark: false), "light", "system + светлая ОС")
        checkEqual(NativeTheme.resolvedThemeName(pref: "light", systemIsDark: true), "light", "light важнее ОС")
        checkEqual(NativeTheme.resolvedThemeName(pref: "dark", systemIsDark: false), "dark", "dark важнее ОС")
        checkEqual(NativeTheme.resolvedThemeName(pref: nil, systemIsDark: true), "dark", "nil → системная")
        check(NativeTheme.validThemes == ["light", "dark", "system"], "список тем как в ui.js")
        check(NativeTheme.validAccents == ["neutral", "amber", "blue", "mint", "violet"], "список акцентов как в ui.js")
    }

    static func testContrast() {
        for isDark in [true, false] {
            let theme = NativeTheme.make(themeName: isDark ? "dark" : "light", accentName: "neutral")
            let name = isDark ? "dark" : "light"
            check(RGBAColor.contrastRatio(theme.text, theme.bg) >= 7.0, "\(name): text на bg ≥ 7")
            check(RGBAColor.contrastRatio(theme.textSecondary, theme.bg) >= 4.5, "\(name): text-secondary на bg ≥ 4.5")
            check(RGBAColor.contrastRatio(theme.muted, theme.bg) >= 4.5, "\(name): muted на bg ≥ 4.5")
            check(RGBAColor.contrastRatio(theme.danger, theme.bg) >= 4.5, "\(name): danger на bg ≥ 4.5")
            check(RGBAColor.contrastRatio(theme.warning, theme.bg) >= 4.5, "\(name): warning на bg ≥ 4.5")
            check(RGBAColor.contrastRatio(theme.success, theme.bg) >= 4.5, "\(name): success на bg ≥ 4.5")
        }
        for isDark in [true, false] {
            let name = isDark ? "dark" : "light"
            for accent in NativeTheme.validAccents {
                let theme = NativeTheme.make(themeName: name, accentName: accent)
                check(
                    RGBAColor.contrastRatio(theme.accentContrast, theme.accent) >= 4.5,
                    "\(name)/\(accent): accent-contrast на accent ≥ 4.5"
                )
            }
        }
    }

    static func testLayout() {
        check(NativeLayout.headerHeight >= 52 && NativeLayout.headerHeight <= 56, "высота панели 52…56 pt (\(NativeLayout.headerHeight))")
        check(NativeLayout.trafficLightReserve >= 78 && NativeLayout.trafficLightReserve <= 84, "резерв под traffic lights 78…84 pt (\(NativeLayout.trafficLightReserve))")
        check(NativeLayout.trafficLightReserve >= 78, "traffic lights не перекрывают логотип")
        check(NativeLayout.headerHeight >= NativeLayout.controlHeight, "кнопки помещаются в панель")
        check(NativeLayout.windowMinWidth >= 1000, "минимальная ширина окна ≥ 1000")
        check(NativeLayout.windowMinHeight >= 720, "минимальная высота окна ≥ 720")
        check(NativeLayout.settingsWidth >= 580, "окно настроек не уже 580")
        check(NativeLayout.windowMinWidth - NativeLayout.trafficLightReserve > 800, "после резерва остаётся место под панель")
    }

    static func testBridgeSpec() {
        checkEqual(ThemeBridgeSpec.handlerName, "byokTheme", "имя JS-моста")
        checkEqual(ThemeBridgeSpec.themeStorageKey, "byokdock_theme", "ключ темы = ui.js LS_THEME")
        checkEqual(ThemeBridgeSpec.accentStorageKey, "byokdock_accent", "ключ акцента = ui.js LS_ACCENT")
        check(ThemeBridgeSpec.cssVariableNames.contains("bg"), "список CSS-переменных: bg")
        check(ThemeBridgeSpec.cssVariableNames.contains("sidebar"), "список CSS-переменных: sidebar")
        check(ThemeBridgeSpec.cssVariableNames.contains("accent-contrast"), "список CSS-переменных: accent-contrast")
        let script = ThemeBridgeSpec.userScript
        check(script.contains("byokdock_theme"), "JS-мост читает ключ темы")
        check(script.contains("byokdock_accent"), "JS-мост читает ключ акцента")
        check(script.contains("data-theme"), "JS-мост читает dataset.theme")
        check(script.contains("data-accent"), "JS-мост читает dataset.accent")
        check(script.contains("MutationObserver"), "JS-мост слушает смену темы/акцента")
        check(script.contains("messageHandlers.byokTheme"), "JS-мост шлёт сообщения в byokTheme")
        check(script.contains("__byokThemeSend"), "JS-мост отдаёт функцию повторного запроса")
        check(script.contains("--' + name"), "JS-мост читает getComputedStyle переменные")
        check(script.contains("'sidebar'") && script.contains("'accent'"), "JS-мост передаёт CSS-переменные")
    }
}
