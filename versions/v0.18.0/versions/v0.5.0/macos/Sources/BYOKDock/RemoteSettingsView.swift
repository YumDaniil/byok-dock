import SwiftUI

/// Раздел «Настройки → Удалённый сервер»: профиль SSH (alias из ~/.ssh/config
/// или ручные host/port/user/identityFile), порт BYOK Dock, команда/путь,
/// проверка подключения, пароль удалённого vault (Keychain по профилю),
/// состояние туннеля и остановка только запущенного приложением сервера.
struct RemoteSettingsView: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var remote: RemoteServerController
    let onSwitchMode: (ServerMode) -> Void
    let onRequestStopRemote: () -> Void

    @Environment(\.nativeTheme) private var theme

    private enum Field: Hashable {
        case alias, host, sshPort, user, identity, remotePort, command, localPort, password
    }

    @State private var draft = RemoteProfile()
    @State private var sshPortText = "22"
    @State private var remotePortText = "8787"
    @State private var localPortText = "0"
    @State private var remotePasswordInput = ""
    @State private var message: String?
    @State private var savedMessage: String?
    @FocusState private var focused: Field?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            profileCard
            statusCard
            passwordCard
        }
        .onAppear {
            loadDraft()
            remote.refreshKeychainStatus(profile: settings.remoteProfile)
        }
        .onChange(of: settings.remoteProfile) { _, newValue in
            if newValue != draft {
                draft = newValue
                sshPortText = String(newValue.port)
                remotePortText = String(newValue.remotePort)
                localPortText = String(newValue.localPort)
            }
            remote.refreshKeychainStatus(profile: newValue)
        }
    }

    // MARK: - Профиль SSH

    private var profileCard: some View {
        NativeCard(
            title: "Удалённый сервер (SSH)",
            systemImage: "network",
            badge: settings.mode == .remote ? "активен" : nil
        ) {
            Text("BYOK Dock на другом Mac/Linux, где он уже установлен (Node 22+, byokdock в PATH или укажите путь). Ключи провайдеров и vault остаются на удалённом устройстве.")
                .font(.system(size: 12))
                .foregroundStyle(theme.textSecondary.color)
                .fixedSize(horizontal: false, vertical: true)

            NativeCallout(
                tone: .warning,
                text: "SSH: только системный /usr/bin/ssh, BatchMode=yes, ConnectTimeout=10, ServerAliveInterval=30, StrictHostKeyChecking=yes. Приложение не спрашивает и не хранит пароли SSH и приватные ключи, sshpass не используется. Неизвестный host key: один раз подключитесь вручную ssh <host>; ключ без пароля добавьте в агент: ssh-add --apple-use-keychain <key>.",
                icon: "lock.shield.fill"
            )

            // Тип подключения
            HStack(spacing: 6) {
                profileModeButton("Alias из ~/.ssh/config", active: draft.mode == .sshConfigAlias) {
                    draft.mode = .sshConfigAlias
                    savedMessage = nil
                }
                profileModeButton("Host / порт / пользователь", active: draft.mode == .manual) {
                    draft.mode = .manual
                    savedMessage = nil
                }
            }

            if draft.mode == .sshConfigAlias {
                VStack(alignment: .leading, spacing: 6) {
                    fieldLabel("Alias (Host из ~/.ssh/config)")
                    TextField("например, my-server", text: $draft.alias)
                        .focused($focused, equals: .alias)
                        .nativeFieldChrome(focused: focused == .alias)
                        .onSubmit { saveProfile() }
                }
                Text("Порт, пользователь и ключ берутся из ~/.ssh/config и ssh-agent. Приложение читает только имя Host и не меняет ~/.ssh/config.")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.muted.color)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .bottom, spacing: 10) {
                        VStack(alignment: .leading, spacing: 6) {
                            fieldLabel("Host")
                            TextField("example.com или 192.168.1.10", text: $draft.host)
                                .focused($focused, equals: .host)
                                .nativeFieldChrome(focused: focused == .host)
                                .onSubmit { saveProfile() }
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            fieldLabel("Порт SSH")
                            TextField("22", text: $sshPortText)
                                .focused($focused, equals: .sshPort)
                                .nativeFieldChrome(focused: focused == .sshPort)
                                .frame(width: 84)
                                .onSubmit { saveProfile() }
                        }
                    }
                    HStack(alignment: .bottom, spacing: 10) {
                        VStack(alignment: .leading, spacing: 6) {
                            fieldLabel("Пользователь")
                            TextField("имя пользователя SSH", text: $draft.user)
                                .focused($focused, equals: .user)
                                .nativeFieldChrome(focused: focused == .user)
                                .onSubmit { saveProfile() }
                        }
                        .frame(maxWidth: 220)
                        VStack(alignment: .leading, spacing: 6) {
                            fieldLabel("Ключ (identityFile, необязательно)")
                            TextField("~/.ssh/id_ed25519", text: $draft.identityFile)
                                .focused($focused, equals: .identity)
                                .nativeFieldChrome(focused: focused == .identity)
                                .onSubmit { saveProfile() }
                        }
                    }
                }
                Text("Ключ передаётся ssh как путь (-i); приложение не читает и не копирует приватный ключ. Пароль SSH не запрашивается (BatchMode=yes).")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.muted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(alignment: .bottom, spacing: 10) {
                VStack(alignment: .leading, spacing: 6) {
                    fieldLabel("Порт BYOK Dock на удалённом устройстве")
                    TextField("8787", text: $remotePortText)
                        .focused($focused, equals: .remotePort)
                        .nativeFieldChrome(focused: focused == .remotePort)
                        .frame(width: 116)
                        .onSubmit { saveProfile() }
                }
                VStack(alignment: .leading, spacing: 6) {
                    fieldLabel("Команда или путь к byokdock")
                    TextField("byokdock или /abs/path/byokdock", text: $draft.command)
                        .focused($focused, equals: .command)
                        .nativeFieldChrome(focused: focused == .command)
                        .onSubmit { saveProfile() }
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                fieldLabel("Локальный порт туннеля (0 — выбрать свободный автоматически)")
                TextField("0", text: $localPortText)
                    .focused($focused, equals: .localPort)
                    .nativeFieldChrome(focused: focused == .localPort)
                    .frame(width: 116)
                    .onSubmit { saveProfile() }
            }

            NativeCallout(
                tone: .info,
                text: "Туннель: ssh -N -L 127.0.0.1:<локальный>:127.0.0.1:\(draft.remotePort) — слушает только loopback этого Mac, наружу ничего не открывается. Если удалённый /health уже отвечает, приложение переиспользует сервер и поднимает только туннель; иначе запустит serve --password-stdin в фоне через nohup (пароль — только stdin SSH, не argv/файлы/логи).",
                icon: "arrow.left.arrow.right"
            )

            if let validationMessage {
                NativeCallout(tone: .danger, text: validationMessage)
            }
            if let savedMessage {
                Text(savedMessage)
                    .font(.system(size: 11))
                    .foregroundStyle(theme.muted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let message {
                Text(message)
                    .font(.system(size: 11))
                    .foregroundStyle(theme.muted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if remote.isChecking {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small).tint(theme.accent.color)
                    Text("Проверка SSH-подключения…")
                        .font(.system(size: 12))
                        .foregroundStyle(theme.textSecondary.color)
                }
            }
            if case .success(let healthUp)? = remote.checkOutcome {
                NativeCallout(
                    tone: .success,
                    text: healthUp
                        ? "SSH работает, byokdock найден, удалённый /health уже отвечает — при подключении будет поднят только туннель."
                        : "SSH работает, byokdock найден. Удалённый сервер сейчас не запущен — для запуска понадобится пароль удалённого vault.",
                    icon: "checkmark.circle.fill"
                )
            }
            if case .failure(let checkError)? = remote.checkOutcome {
                NativeCallout(tone: .danger, text: checkError)
            }

            HStack(spacing: 8) {
                Button("Сохранить профиль") { saveProfile() }
                    .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
                Button("Проверить подключение") { checkConnection() }
                    .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
                    .disabled(!isValid || remote.isChecking)
                Button("Подключить") { connectRemote() }
                    .buttonStyle(NativeButtonStyle(kind: .primary, size: .small))
                    .disabled(!isValid || remote.state.isConnected || remote.state.isBusy)
            }
            Text("Один сохранённый профиль. Настройки хранятся в UserDefaults без паролей SSH и без приватных ключей. Проверка сохраняет корректный профиль.")
                .font(.system(size: 11))
                .foregroundStyle(theme.faint.color)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func profileModeButton(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .buttonStyle(NativeButtonStyle(kind: active ? .primary : .secondary, size: .small))
            .help(active ? "Выбранный способ подключения" : "Выбрать этот способ подключения")
    }

    private func fieldLabel(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(theme.muted.color)
    }

    // MARK: - Состояние

    private var statusCard: some View {
        NativeCard(title: "Состояние SSH-подключения", systemImage: "bolt.horizontal.circle", badge: statusBadge) {
            statusRow("Профиль", settings.remoteProfile.displayTarget)
            statusRow("SSH", remote.state.isConnected ? "туннель активен" : statusText)
            if let port = remote.activeLocalPort {
                statusRow("Туннель", "http://127.0.0.1:\(port)/ → 127.0.0.1:\(settings.remoteProfile.remotePort) на \(settings.remoteProfile.displayTarget)")
            } else {
                statusRow("Туннель", "не поднят")
            }
            statusRow("Удалённый сервер", remoteSummary)

            if remote.state.isConnected {
                if remote.remoteWasReused {
                    NativeCallout(
                        tone: .info,
                        text: "Удалённый сервер уже работал до подключения — приложение переиспользовало его и подняло только SSH-туннель. Чужой процесс не останавливается."
                    )
                } else if remote.ownsRemoteServer, let pid = remote.remotePID {
                    NativeCallout(
                        tone: .warning,
                        text: "Удалённый сервер запущен этим приложением (PID \(pid)). При отключении туннеля или выходе он может остаться работать. Остановить можно только его — кнопкой ниже."
                    )
                }
            } else if remote.ownsRemoteServer, let pid = remote.remotePID {
                NativeCallout(
                    tone: .warning,
                    text: "Удалённый сервер (PID \(pid)), запущенный этим приложением, остался работать после отключения туннеля."
                )
            }
            if let action = remote.actionMessage {
                Text(action)
                    .font(.system(size: 11))
                    .foregroundStyle(theme.muted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                if remote.state.isConnected {
                    Button("Отключить туннель") {
                        Task { await remote.disconnect() }
                    }
                    .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
                    Button("Переподнять туннель") {
                        let profile = settings.remoteProfile
                        Task { await remote.restartTunnel(profile: profile) }
                    }
                    .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
                }
                if remote.state.isBusy {
                    Button("Отменить подключение") {
                        Task { await remote.disconnect() }
                    }
                    .buttonStyle(NativeButtonStyle(kind: .secondary, size: .small))
                }
                Button("Остановить удалённый сервер") {
                    onRequestStopRemote()
                }
                .buttonStyle(NativeButtonStyle(kind: .dangerGhost, size: .small))
                .disabled(!remote.canStopRemoteServer)
                .help(remote.canStopRemoteServer
                    ? "Остановить только процесс BYOK Dock, запущенный этим приложением"
                    : "Доступно только для сервера, запущенного этим приложением")
            }
            Text("«Отключить» закрывает только SSH-туннель; удалённый сервер продолжает работать. «Остановить удалённый сервер» завершает только процесс с сохранённым PID, если он всё ещё byokdock.")
                .font(.system(size: 11))
                .foregroundStyle(theme.muted.color)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func statusRow(_ title: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(title)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(theme.muted.color)
                .frame(width: 130, alignment: .leading)
            Text(value)
                .font(.system(size: 12))
                .foregroundStyle(theme.textSecondary.color)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
    }

    private var statusBadge: String {
        switch remote.state {
        case .disconnected: return "отключён"
        case .needsPassword: return "нужен пароль"
        case .checking: return "проверка SSH…"
        case .startingRemote: return "запуск serve…"
        case .tunneling: return "поднимаем туннель…"
        case .connected: return "подключён"
        case .error: return "ошибка"
        }
    }

    private var statusText: String {
        switch remote.state {
        case .disconnected: return "не подключён"
        case .needsPassword: return "нужен пароль удалённого vault"
        case .checking: return "проверка SSH…"
        case .startingRemote: return "запуск удалённого сервера…"
        case .tunneling: return "поднимаем SSH-туннель…"
        case .connected: return "туннель активен"
        case .error(let text): return text
        }
    }

    private var remoteSummary: String {
        if remote.state.isConnected {
            if remote.remoteWasReused { return "переиспользован (уже работал)" }
            if remote.ownsRemoteServer, let pid = remote.remotePID { return "запущен приложением, PID \(pid)" }
            return "работает через туннель"
        }
        if remote.ownsRemoteServer, let pid = remote.remotePID {
            return "запущен приложением (PID \(pid)), туннель закрыт"
        }
        return "не подключён"
    }

    // MARK: - Пароль удалённого vault

    private var passwordCard: some View {
        NativeCard(title: "Пароль удалённого vault и Keychain", systemImage: "key.fill") {
            Text("Спрашивается только при запуске удалённого сервера (если /health ещё не отвечает). Передаётся исключительно через stdin SSH в serve --password-stdin и не пишется в argv, файлы и журнал. Можно сохранить в Keychain macOS отдельным item для этого профиля.")
                .font(.system(size: 12))
                .foregroundStyle(theme.textSecondary.color)
                .fixedSize(horizontal: false, vertical: true)

            HStack(alignment: .center, spacing: 10) {
                ZStack(alignment: .leading) {
                    SecureField("", text: $remotePasswordInput)
                        .focused($focused, equals: .password)
                        .nativeFieldChrome(focused: focused == .password)
                        .onSubmit { connectWithPassword() }
                    if remotePasswordInput.isEmpty {
                        Text("Пароль удалённого vault")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.faint.color)
                            .padding(.leading, 12)
                            .allowsHitTesting(false)
                    }
                }
                .frame(maxWidth: 280)

                Button("Подключить с паролем") { connectWithPassword() }
                    .buttonStyle(NativeButtonStyle(kind: .primary, size: .small))
                    .disabled(remotePasswordInput.isEmpty || !isValid || remote.state.isConnected || remote.state.isBusy)
            }

            HStack(alignment: .center, spacing: 10) {
                Toggle("", isOn: $remote.savePasswordToKeychain)
                    .labelsHidden()
                    .toggleStyle(NativeToggleStyle())
                    .accessibilityLabel("Сохранить пароль удалённого vault в Keychain")
                Text("Сохранить пароль в Keychain macOS (по профилю, аккаунт \(settings.remoteProfile.secretAccount))")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.textSecondary.color)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button("Забыть пароль") {
                    remote.forgetPassword(profile: settings.remoteProfile)
                }
                .buttonStyle(NativeButtonStyle(kind: .dangerGhost, size: .small))
                .disabled(!remote.passwordSavedInKeychain)
            }

            HStack(spacing: 8) {
                Image(systemName: remote.passwordSavedInKeychain ? "checkmark.circle.fill" : "circle.dashed")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(remote.passwordSavedInKeychain ? theme.success.color : theme.muted.color)
                Text(remote.passwordSavedInKeychain
                    ? "Пароль удалённого vault сохранён в Keychain для этого профиля"
                    : "Пароль удалённого vault не сохранён в Keychain")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.textSecondary.color)
                Spacer(minLength: 0)
            }

            Text("Кнопка «Подключить с паролем» работает в активном удалённом режиме. Если сейчас локальный режим — переключите «Активный сервер» выше: локальный сервер остановится, а удалённый подключится (с паролем из Keychain или запросит его в окне).")
                .font(.system(size: 11))
                .foregroundStyle(theme.muted.color)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: - Действия

    private var draftProfile: RemoteProfile {
        var profile = draft
        profile.alias = draft.alias.trimmingCharacters(in: .whitespacesAndNewlines)
        profile.host = draft.host.trimmingCharacters(in: .whitespacesAndNewlines)
        profile.user = draft.user.trimmingCharacters(in: .whitespacesAndNewlines)
        profile.identityFile = draft.identityFile.trimmingCharacters(in: .whitespacesAndNewlines)
        profile.command = draft.command.trimmingCharacters(in: .whitespacesAndNewlines)
        if let value = ServerConfig.parsePort(sshPortText) {
            profile.port = value
        } else {
            profile.port = 0
        }
        if let value = ServerConfig.parsePort(remotePortText) {
            profile.remotePort = value
        } else {
            profile.remotePort = 0
        }
        let localTrimmed = localPortText.trimmingCharacters(in: .whitespacesAndNewlines)
        if localTrimmed == "0" {
            profile.localPort = 0
        } else if let value = ServerConfig.parsePort(localTrimmed) {
            profile.localPort = value
        } else {
            profile.localPort = -1
        }
        return profile
    }

    private var validationMessage: String? {
        SSHCommandBuilder.validate(profile: draftProfile)
    }

    private var isValid: Bool {
        validationMessage == nil
    }

    private func loadDraft() {
        let profile = settings.remoteProfile
        draft = profile
        sshPortText = String(profile.port)
        remotePortText = String(profile.remotePort)
        localPortText = String(profile.localPort)
    }

    private func saveProfile() {
        let profile = draftProfile
        if let error = SSHCommandBuilder.validate(profile: profile) {
            message = nil
            savedMessage = nil
            self.errorText(error)
            return
        }
        settings.remoteProfile = profile
        draft = profile
        remote.refreshKeychainStatus(profile: profile)
        message = nil
        savedMessage = "Профиль сохранён: \(profile.displayTarget) · порт BYOK Dock \(profile.remotePort). Пароли SSH и ключи не хранятся."
    }

    private func errorText(_ text: String) {
        message = text
    }

    private func checkConnection() {
        let profile = draftProfile
        if let error = SSHCommandBuilder.validate(profile: profile) {
            message = error
            savedMessage = nil
            return
        }
        settings.remoteProfile = profile
        draft = profile
        message = nil
        savedMessage = nil
        remote.refreshKeychainStatus(profile: profile)
        Task { await remote.checkRemote(profile: profile) }
    }

    private func connectRemote() {
        let profile = draftProfile
        if let error = SSHCommandBuilder.validate(profile: profile) {
            message = error
            savedMessage = nil
            return
        }
        settings.remoteProfile = profile
        draft = profile
        message = nil
        savedMessage = nil
        remote.refreshKeychainStatus(profile: profile)
        if settings.mode != .remote {
            message = "Включён удалённый режим: локальный сервер остановлен. Если удалённый сервер не запущен, введите пароль vault ниже и нажмите «Подключить с паролем»."
            onSwitchMode(.remote)
            return
        }
        Task { await remote.connectUsingSavedPassword(profile: profile) }
    }

    private func connectWithPassword() {
        let profile = draftProfile
        if let error = SSHCommandBuilder.validate(profile: profile) {
            message = error
            return
        }
        guard !remotePasswordInput.isEmpty else { return }
        let rawPassword = remotePasswordInput
        remotePasswordInput = ""
        settings.remoteProfile = profile
        draft = profile
        message = nil
        savedMessage = nil
        remote.refreshKeychainStatus(profile: profile)
        if settings.mode != .remote {
            message = "Сначала включён удалённый режим. Введите пароль ещё раз после переключения."
            onSwitchMode(.remote)
            return
        }
        Task { await remote.connect(profile: profile, password: rawPassword) }
    }
}
