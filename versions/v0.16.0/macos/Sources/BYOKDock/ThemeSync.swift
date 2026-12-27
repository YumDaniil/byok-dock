import Foundation
import SwiftUI
import AppKit
import Combine
import WebKit

/// Синхронизация темы и акцента нативной оболочки с веб-UI.
/// До загрузки веб-UI — системная светлая/тёмная тема с нейтральным акцентом
/// (или последняя синхронизированная тема, чтобы окно не мигало при старте).
@MainActor
final class ThemeSync: ObservableObject {
    static let shared = ThemeSync()

    static let storedThemeKey = "native.lastTheme"
    static let storedAccentKey = "native.lastAccent"
    static let storedPreferenceKey = "native.lastThemePreference"

    @Published private(set) var theme: NativeTheme
    /// Выбранная в веб-UI настройка: "light" | "dark" | "system" (nil — ещё не синхронизировано).
    @Published private(set) var preference: String?
    @Published private(set) var accentPreference: String

    private let defaults: UserDefaults
    private var systemObserver: NSObjectProtocol?
    private var cancellables = Set<AnyCancellable>()

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let systemDark = Self.systemIsDark()
        let storedTheme = defaults.string(forKey: Self.storedThemeKey)
        let storedAccent = NativeTheme.normalizedAccent(defaults.string(forKey: Self.storedAccentKey))
        let storedPref = defaults.string(forKey: Self.storedPreferenceKey)
        self.preference = storedPref.flatMap { NativeTheme.validThemes.contains($0) ? $0 : nil }
        self.accentPreference = storedAccent
        self.theme = ThemeBootstrap.initialTheme(
            storedTheme: storedTheme,
            storedAccent: storedAccent,
            systemIsDark: systemDark
        )

        let token = DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("AppleInterfaceThemeChangedNotification"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.systemAppearanceChanged()
            }
        }
        self.systemObserver = token
    }

    deinit {
        if let systemObserver {
            DistributedNotificationCenter.default().removeObserver(systemObserver)
        }
    }

    /// Текущая системная тема macOS (используется до загрузки UI и для префсета «системная»).
    static func systemIsDark() -> Bool {
        if let appearance = NSApp?.effectiveAppearance {
            return appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        }
        let fallback = NSAppearance(named: .aqua)?.bestMatch(from: [.darkAqua, .aqua])
        return fallback == .darkAqua
    }

    /// Сообщение из JS-моста: `resolved`, `accent`, `pref`, `accentPref`, `vars`.
    func handle(payload: [String: Any]) {
        guard let type = payload["type"] as? String, type == ThemeBridgeSpec.messageType else { return }
        guard let resolvedRaw = payload["resolved"] as? String else { return }
        let resolved = NativeTheme.resolvedThemeName(pref: resolvedRaw, systemIsDark: Self.systemIsDark())
        guard resolvedRaw == "dark" || resolvedRaw == "light" else { return }
        let accent = NativeTheme.normalizedAccent(payload["accent"] as? String)
        let rawVars = payload["vars"] as? [String: String] ?? [:]
        var cssVars: [String: String] = [:]
        for (key, value) in rawVars where !value.isEmpty {
            cssVars[key] = value
        }
        let next = NativeTheme.make(
            themeName: resolved,
            accentName: accent,
            cssVars: cssVars,
            systemIsDark: Self.systemIsDark()
        )

        let rawPref = payload["pref"] as? String
        let validPref = rawPref.flatMap { NativeTheme.validThemes.contains($0) ? $0 : nil }
        if preference != validPref { preference = validPref }
        if accentPreference != accent { accentPreference = accent }

        defaults.set(resolved, forKey: Self.storedThemeKey)
        defaults.set(accent, forKey: Self.storedAccentKey)
        if let validPref {
            defaults.set(validPref, forKey: Self.storedPreferenceKey)
        }
        if theme != next {
            theme = next
        }
    }

    /// Системная тема macOS изменилась: если выбрана «системная» (или UI ещё не загружен),
    /// обновляем нейтральную палитру; загруженный веб-UI пришлёт точные CSS-переменные сам.
    func systemAppearanceChanged() {
        guard preference == nil || preference == "system" else { return }
        let resolved = Self.systemIsDark() ? "dark" : "light"
        let next = NativeTheme.make(
            themeName: resolved,
            accentName: accentPreference,
            systemIsDark: Self.systemIsDark()
        )
        defaults.set(resolved, forKey: Self.storedThemeKey)
        if theme != next {
            theme = next
        }
    }

    /// Установка темы/акцента через мост `settings.set` (веб-UI обычно пишет их сам в
    /// localStorage и присылает через `byokTheme`; метод нужен для полноты моста).
    func setPreferences(themePreference: String?, accent: String?) {
        if let pref = themePreference, NativeTheme.validThemes.contains(pref) {
            preference = pref
            defaults.set(pref, forKey: Self.storedPreferenceKey)
        }
        if let accent, NativeTheme.validAccents.contains(accent) {
            accentPreference = accent
            defaults.set(accent, forKey: Self.storedAccentKey)
        }
        let resolved: String
        if let pref = preference, pref == "light" || pref == "dark" {
            resolved = pref
        } else {
            resolved = Self.systemIsDark() ? "dark" : "light"
        }
        let next = NativeTheme.make(
            themeName: resolved,
            accentName: accentPreference,
            systemIsDark: Self.systemIsDark()
        )
        defaults.set(resolved, forKey: Self.storedThemeKey)
        if theme != next {
            theme = next
        }
    }
}

/// Приёмник сообщений из `WKWebView` (имя — `ThemeBridgeSpec.handlerName`).
@MainActor
final class ThemeMessageHandler: NSObject, WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == ThemeBridgeSpec.handlerName,
              let payload = message.body as? [String: Any] else { return }
        ThemeSync.shared.handle(payload: payload)
    }
}
