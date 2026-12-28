# BYOK Dock v0.20.2

Иконка приложения с логотипом сайта на всех платформах.

- macOS: скрипт сброса кэша иконки (LaunchServices/Dock), автоматический вызов
  после установки, сверка sha256 `AppIcon.icns`.
- Windows: `windows/assets/icon.ico` (16–256 px), `win.icon` на `.ico`,
  общий путь иконки для окна и трея.
- Linux: `linux.icon` на `assets/icon.png`, запись `.desktop`.
- Проверки единого логотипа: `scripts/check-brand-icons.mjs`,
  `test/icons.test.mjs`.
- Версия 0.20.2, macOS build 23.
