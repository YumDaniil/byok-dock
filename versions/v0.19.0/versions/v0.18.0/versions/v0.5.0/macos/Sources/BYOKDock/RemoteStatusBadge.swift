import SwiftUI

/// Компактный переключатель активного сервера «Локальный / Удалённый».
struct ModeSwitchView: View {
    let mode: ServerMode
    var disabled: Bool = false
    var compact: Bool = false
    let onChange: (ServerMode) -> Void

    @Environment(\.nativeTheme) private var theme

    var body: some View {
        HStack(spacing: 2) {
            ForEach(ServerMode.allCases, id: \.self) { item in
                Button {
                    guard item != mode, !disabled else { return }
                    onChange(item)
                } label: {
                    Text(label(for: item))
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(item == mode ? theme.accentContrast.color : theme.muted.color)
                        .padding(.horizontal, compact ? 8 : 10)
                        .frame(height: 26)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(item == mode ? theme.accent.color : RGBAColor.clear.color)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(disabled)
                .help(item == .local ? "Локальный сервер на этом Mac" : "Удалённый сервер по SSH на другом устройстве")
                .accessibilityLabel("Режим: \(item.title)")
                .accessibilityAddTraits(item == mode ? .isSelected : [])
            }
        }
        .padding(2)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(theme.surface2.color)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .stroke(theme.border.color, lineWidth: 1)
        )
        .opacity(disabled ? 0.5 : 1)
        .fixedSize(horizontal: true, vertical: false)
    }

    private func label(for item: ServerMode) -> String {
        if compact {
            return item == .local ? "Лок." : "Удал."
        }
        return item.title
    }
}

/// Бейдж режима SSH в шапке/настройках: хост удалённого профиля.
struct RemoteStatusBadge: View {
    let host: String
    var compact: Bool = false
    var warning: Bool = false

    @Environment(\.nativeTheme) private var theme

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "network")
                .font(.system(size: 10.5, weight: .semibold))
            if !compact {
                Text("SSH · \(host)")
                    .font(.system(size: 10.5, weight: .semibold))
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
        .foregroundStyle(warning ? theme.warning.color : theme.textSecondary.color)
        .padding(.horizontal, compact ? 8 : 9)
        .frame(height: 26)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(warning ? theme.warningSoft.color : theme.surface2.color)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(warning ? theme.warningBorder.color : theme.border.color, lineWidth: 1)
        )
        .help("Удалённый сервер по SSH: \(host)")
        .accessibilityLabel("Удалённый сервер по SSH: \(host)")
    }
}
