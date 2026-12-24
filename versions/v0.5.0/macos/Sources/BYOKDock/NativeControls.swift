import SwiftUI

// MARK: - Кнопки

/// Кнопка в стиле веб-UI: скругление 9 pt, тонкий бордер, hover/pressed,
/// accent для основного действия. Никаких системных серых кнопок.
struct NativeButtonStyle: ButtonStyle {
    enum Kind {
        case primary
        case secondary
        case ghost
        case danger
        case dangerGhost
    }

    enum Size {
        case regular
        case small
        case icon
    }

    var kind: Kind = .secondary
    var size: Size = .small

    func makeBody(configuration: Configuration) -> some View {
        NativeButtonBody(configuration: configuration, kind: kind, size: size)
    }
}

private struct NativeButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let kind: NativeButtonStyle.Kind
    let size: NativeButtonStyle.Size

    @Environment(\.nativeTheme) private var theme
    @Environment(\.isEnabled) private var isEnabled
    @State private var hovering = false

    private var height: CGFloat {
        size == .regular ? 36 : NativeLayout.controlHeight
    }

    private var horizontalPadding: CGFloat {
        switch size {
        case .regular: return 14
        case .small: return 10
        case .icon: return 0
        }
    }

    private var fontSize: CGFloat {
        size == .regular ? 13 : 12
    }

    private var active: Bool { hovering && isEnabled }

    private var background: RGBAColor {
        guard isEnabled else {
            switch kind {
            case .primary: return theme.accent
            case .secondary, .danger: return theme.surface2
            case .ghost: return .clear
            case .dangerGhost: return .clear
            }
        }
        switch kind {
        case .primary:
            return configuration.isPressed ? theme.accent : (active ? theme.accentStrong : theme.accent)
        case .secondary:
            return configuration.isPressed ? theme.surface3 : (active ? theme.surface3 : theme.surface2)
        case .ghost:
            return active ? theme.surface2 : .clear
        case .danger:
            return configuration.isPressed ? theme.danger : (active ? theme.dangerHover : theme.danger)
        case .dangerGhost:
            return active ? theme.dangerSoft : .clear
        }
    }

    private var border: RGBAColor {
        guard isEnabled else {
            switch kind {
            case .primary, .danger: return .clear
            case .secondary: return theme.border
            case .ghost: return .clear
            case .dangerGhost: return theme.border
            }
        }
        switch kind {
        case .primary, .danger:
            return .clear
        case .secondary:
            return active ? theme.borderStrong : theme.border
        case .ghost:
            return active ? theme.border : .clear
        case .dangerGhost:
            return active ? theme.dangerBorder : theme.border
        }
    }

    private var foreground: RGBAColor {
        switch kind {
        case .primary:
            return theme.accentContrast
        case .secondary, .ghost:
            if kind == .ghost && !active {
                return theme.muted
            }
            return theme.text
        case .danger:
            return theme.dangerOnSolid
        case .dangerGhost:
            return theme.danger
        }
    }

    var body: some View {
        configuration.label
            .font(.system(size: fontSize, weight: .medium))
            .foregroundStyle(foreground.color)
            .lineLimit(1)
            .padding(.horizontal, horizontalPadding)
            .frame(width: size == .icon ? height : nil, height: height)
            .background(
                RoundedRectangle(cornerRadius: NativeLayout.controlRadius, style: .continuous)
                    .fill(background.color)
            )
            .overlay(
                RoundedRectangle(cornerRadius: NativeLayout.controlRadius, style: .continuous)
                    .stroke(border.color, lineWidth: 1)
            )
            .opacity(isEnabled ? (configuration.isPressed ? 0.86 : 1) : 0.42)
            .contentShape(RoundedRectangle(cornerRadius: NativeLayout.controlRadius, style: .continuous))
            .onHover { hovering = $0 }
            .animation(.easeOut(duration: 0.12), value: hovering)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

// MARK: - Переключатель

/// Переключатель в стиле веб-UI вместо системного серого switch.
struct NativeToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        NativeToggleBody(configuration: configuration)
    }
}

private struct NativeToggleBody: View {
    let configuration: ToggleStyleConfiguration
    @Environment(\.nativeTheme) private var theme
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        let on = configuration.isOn
        ZStack(alignment: on ? .trailing : .leading) {
            Capsule()
                .fill(on ? theme.accent.color : theme.surface3.color)
                .overlay(
                    Capsule().stroke(on ? RGBAColor.clear.color : theme.border.color, lineWidth: 1)
                )
            Circle()
                .fill(on ? theme.accentContrast.color : theme.muted.color)
                .frame(width: 18, height: 18)
                .padding(3)
                .shadow(color: .black.opacity(0.18), radius: 2, x: 0, y: 1)
        }
        .frame(width: 40, height: 24)
        .opacity(isEnabled ? 1 : 0.45)
        .contentShape(Capsule())
        .onTapGesture {
            guard isEnabled else { return }
            configuration.isOn.toggle()
        }
        .animation(.easeOut(duration: 0.16), value: on)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

// MARK: - Поля ввода

/// Оформление текстового поля/пароля в стиле веб-UI: input-bg, скругление 10,
/// тонкий бордер, акцентная рамка и мягкое свечение при фокусе.
struct NativeFieldChrome: ViewModifier {
    var focused: Bool = false
    @Environment(\.nativeTheme) private var theme

    func body(content: Content) -> some View {
        content
            .textFieldStyle(.plain)
            .font(.system(size: 13))
            .foregroundStyle(theme.text.color)
            .padding(.horizontal, 11)
            .frame(height: 34)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(theme.inputBg.color)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(focused ? theme.accentBorder.color : theme.border.color, lineWidth: focused ? 1.5 : 1)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .stroke(theme.accentSoft.color, lineWidth: 3)
                    .padding(-3)
                    .opacity(focused ? 1 : 0)
            )
            .animation(.easeOut(duration: 0.14), value: focused)
    }
}

extension View {
    func nativeFieldChrome(focused: Bool = false) -> some View {
        modifier(NativeFieldChrome(focused: focused))
    }
}

// MARK: - Плашка-предупреждение

/// Callout в стиле веб-UI: тонированный фон, тонкий бордер, иконка и текст.
struct NativeCallout: View {
    enum Tone {
        case warning
        case danger
        case info
        case success
    }

    let tone: Tone
    let text: String
    var icon: String? = nil

    @Environment(\.nativeTheme) private var theme

    private var tint: RGBAColor {
        switch tone {
        case .warning: return theme.warning
        case .danger: return theme.danger
        case .info: return theme.textSecondary
        case .success: return theme.success
        }
    }

    private var fill: RGBAColor {
        switch tone {
        case .warning: return theme.warningSoft
        case .danger: return theme.dangerSoft
        case .info: return theme.surface2
        case .success: return theme.successSoft
        }
    }

    private var stroke: RGBAColor {
        switch tone {
        case .warning: return theme.warningBorder
        case .danger: return theme.dangerBorder
        case .info: return theme.border
        case .success: return theme.successBorder
        }
    }

    private var symbol: String {
        if let icon { return icon }
        switch tone {
        case .warning, .danger: return "exclamationmark.triangle.fill"
        case .info: return "info.circle.fill"
        case .success: return "checkmark.circle.fill"
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: symbol)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(tint.color)
                .padding(.top, 1)
            Text(text)
                .font(.system(size: 12))
                .foregroundStyle(tint.color)
                .fixedSize(horizontal: false, vertical: true)
                .multilineTextAlignment(.leading)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(fill.color)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(stroke.color, lineWidth: 1)
        )
    }
}

// MARK: - Карточка раздела

/// Карточка в стиле веб-UI: surface, скругление 16, тонкий бордер.
struct NativeCard<Content: View>: View {
    let title: String
    let systemImage: String
    let badge: String?
    let content: () -> Content

    @Environment(\.nativeTheme) private var theme

    init(
        title: String,
        systemImage: String,
        badge: String? = nil,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.systemImage = systemImage
        self.badge = badge
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: systemImage)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(theme.muted.color)
                Text(title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(theme.text.color)
                Spacer(minLength: 8)
                if let badge {
                    Text(badge)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(theme.muted.color)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(theme.surface2.color))
                        .overlay(Capsule().stroke(theme.border.color, lineWidth: 1))
                }
            }
            content()
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: NativeLayout.cardRadius, style: .continuous)
                .fill(theme.surface.color)
        )
        .overlay(
            RoundedRectangle(cornerRadius: NativeLayout.cardRadius, style: .continuous)
                .stroke(theme.border.color, lineWidth: 1)
        )
    }
}

// MARK: - Логотип

/// Знак BYOK Dock, повторяющий SVG из веб-UI (рамка + ключ) без внешних ассетов.
struct BrandGlyph: Shape {
    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let scale = side / 32.0
        let originX = rect.minX + (rect.width - side) / 2
        let originY = rect.minY + (rect.height - side) / 2
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: originX + x * scale, y: originY + y * scale)
        }

        var path = Path()
        path.addRoundedRect(
            in: CGRect(origin: point(2.5, 2.5), size: CGSize(width: 27 * scale, height: 27 * scale)),
            cornerSize: CGSize(width: 8 * scale, height: 8 * scale)
        )
        path.addEllipse(
            in: CGRect(
                x: originX + (12 - 3.4) * scale,
                y: originY + (15 - 3.4) * scale,
                width: 6.8 * scale,
                height: 6.8 * scale
            )
        )
        path.move(to: point(15.4, 15))
        path.addLine(to: point(25, 15))
        path.addLine(to: point(25, 18.2))
        path.addLine(to: point(22.6, 18.2))
        path.addLine(to: point(22.6, 21))
        path.addLine(to: point(20, 21))
        path.addLine(to: point(20, 18.2))
        path.addLine(to: point(15.4, 18.2))
        return path
    }
}

struct BrandMark: View {
    var size: CGFloat = 30
    @Environment(\.nativeTheme) private var theme

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.31, style: .continuous)
                .fill(theme.accentSoft.color)
            RoundedRectangle(cornerRadius: size * 0.31, style: .continuous)
                .stroke(theme.accentBorder.color, lineWidth: 1)
            BrandGlyph()
                .stroke(
                    theme.accent.color,
                    style: StrokeStyle(lineWidth: 1.7 * size / 32, lineCap: .round, lineJoin: .round)
                )
                .frame(width: size * 0.72, height: size * 0.72)
        }
        .frame(width: size, height: size)
    }
}
