# Changelog

## v1.0.0

- Версия 1.0.0: функционально это последняя версия 0.23.2, без изменений
  поведения.
- Обновлён номер версии в приложении, сборках, облачном сервере и на сайте.
- macOS build 30.

## v0.23.2

- Веб-командные ключи снова работают в облачном шлюзе при заданном
  `gatewayKeyIds`: их scrypt-хеши не отфильтровываются allowlist.
- Страница «Аккаунт»: при потерянной сессии показывается поле ввода ключа
  хаба.
- Всё из 0.23.1 включено в релиз.
- Версия 0.23.2, macOS build 29.

## v0.23.1

- Веб-командные ключи доходят до облачного шлюза: VPS отдаёт устройству только
  scrypt-хеши, устройство регистрирует их и локальный шлюз принимает ключ.
- Сайт: `CLOUD AI GATEWAY`, блок веб-версии beta ведёт на `work.byokdock.ru`.
- Версия 0.23.1, macOS build 28.

## v0.23.0

**Веб-версия beta и два типа ключей.**

- `work.byokdock.ru` открывается в корне; `/work/` редиректит на `/`.
- Веб-кабинет: аккаунт, команды, командные BYOK-ключи (создание, показ,
  копирование, отзыв), бейдж beta.
- Лично-командный ключ убран из backend/device/UI; старые мигрируют в личные.
- Обязательный вход в аккаунт; vault без пароля; облачный шлюз разрешает все
  активные ключи по умолчанию.
- Версия 0.23.0, macOS build 27.

## v0.22.0

**Аккаунт, три типа ключей, команды без связок, vault без пароля.**

- UI: обязательный вход в облачный аккаунт; без входа только вход/регистрация
  и настройки подключения; офлайн после входа - настройки и vault.
- Раздел «API-ключи» с вкладками «Личные», «Командные», «Личные в командах»;
  заметное разделение типов.
- Личных ключей - неограниченно; личные-командные создаются вручную;
  автосоздание отключено; отзыв с проверкой прав.
- Старый ключ хаба мигрирует в личный «Основной»; ключи связок - в личные.
- Связки и ключ хаба убраны из UI; старые данные сохраняются.
- Облачный шлюз: по умолчанию разрешены все активные BYOK-ключи.
- Vault без пароля: macOS Keychain, Windows safeStorage/DPAPI, Node CLI
  `--vault-auto`; миграция v1->v2 с бэкапом.
- Модуль E2E-шифрования командных изначальных ключей провайдеров (без
  облачной синхронизации/UI пока).
- Версия 0.22.0, macOS build 26.

## v0.21.1

**Безопасность облачного шлюза и `api.byokdock.ru`.**

- Домен `api.byokdock.ru` (A -> 176.12.70.129) и HTTPS Caddy; API на `/v1`.
- Подтверждение нового клиента на устройстве, разрешение на 30 дней,
  отказ/таймаут 60 с -> 403, офлайн -> 503.
- Rate limit 60 запросов/мин на ключ (429 + Retry-After).
- Аудит без тел и секретов (100 записей на VPS, 8 в UI).
- Отзыв ключей через `keys` -> 401; офлайн-устройство -> 503.
- `gatewayKeyIds`: по умолчанию только ключ хаба, остальные включаются в UI.
- Кнопка «Скопировать настройки для Hermes»; адрес по умолчанию
  `https://api.byokdock.ru`.
- Версия 0.21.1, macOS build 25.

## v0.21.0

**Облачный шлюз: VPS -> устройство -> провайдер.**

- `sync-server/gateway.mjs`: WebSocket-туннель `/v1/gateway/ws`,
  `/v1/models`, `/v1/chat/completions`, SSE, проверка BYOK-ключей по
  scrypt-хешам, лимиты и отмена; на VPS нет ключей провайдеров и vault.
- `src/cloud-gateway-agent.mjs`: агент устройства, исходящий WSS, пересылка
  в локальный шлюз, verifier-хеши hub/team/personal без сырых ключей.
- Приложение: карточка «Облачный шлюз» (тумблер, статус, ключи, адрес входа)
  и API `/api/cloud/gateway*`; текст про включённое устройство.
- UI: убран выбор удалённого устройства (SSH-режим, роль remote в
  спаривании, связках и командах); backend-совместимость сохранена.
- Версия 0.21.0, macOS build 24.

## v0.20.2

**Иконка приложения с логотипом сайта на всех платформах.**

- macOS: `scripts/refresh-macos-icon-cache.sh` (touch, lsregister, `--restart-dock`),
  вызов после установки, сверка sha256 `AppIcon.icns` в проверке бандла.
- Windows: многоразмерный `windows/assets/icon.ico`, `win.icon` → `.ico`,
  окно и трей используют общий `appIconPath()`.
- Linux: `linux.icon` → `assets/icon.png`, запись `.desktop`.
- Проверки логотипа: `scripts/check-brand-icons.mjs`, `test/icons.test.mjs`.
- Версия 0.20.2, macOS build 23.

## v0.20.1

**Единый логотип приложения и сайта.**

- Иконка macOS, строка меню macOS, иконка Windows/Linux, favicon и знак в
  веб-UI переведены на логотип сайта: тёмный и лаймовый скруглённые квадраты,
  три вертикальные полосы и точка; янтарный ключ убран.
- `scripts/make-macos-icon.swift` рисует логотип сайта.
- Версия 0.20.1, macOS build 22; функции не менялись.
- Проверки: Node 188/188, macOS UI 440 PASS, бандл 69 PASS, Windows 7/7.

## v0.20.0

**Команды, связки, BYOK-метаданные, лимиты, голосования и персональные данные.**

- Командный зашифрованный пакет: состав, роли, права, группы, BYOK-метаданные и
  хеши, лимиты, голосования; AES-256-GCM с AAD по `cloudTeamId`.
- Приглашение с ключом команды для участника другого аккаунта; привязки
  `cloud-teams.json` (0600).
- Персональный пакет: каталог провайдеров без API-ключей, шаблоны интеграций
  (метаданные), метаданные личных BYOK-ключей, персональные лимиты,
  `modelDisplayMode`.
- UI: «Облачные команды» и обновлённое покрытие синхронизации.
- Сервер 0.20.0; macOS 0.20.0 (build 21), Windows/Linux/веб 0.20.0.
- Тесты: Node 188/188, Windows 7/7, macOS UI 440 PASS.

## v0.19.0

**Синхронизация аналитики.** Облачный пакет аккаунта теперь несёт
зашифрованные агрегаты usage-ledger между устройствами.

- Счётчики по дням (запросы, токены, estimated, ошибки) и разбивка по ключам,
  моделям, провайдерам и устройствам; период 90 дней.
- Снимок каждого устройства заменяется целиком — повторный sync не удваивает
  числа; пустой снимок не затирает облачную историю.
- Промпты, ответы, requestId и сырые ключи в облако не уходят.
- В «Аналитике» — карточка «Облачная аналитика» по всем устройствам аккаунта;
  API `GET /api/cloud/analytics?preset=7d|30d|90d`.
- macOS 0.19.0 (build 20), Windows/Linux/веб — 0.19.0; сервер 0.19.0.
- Тесты: Node 177/177, включая `test/v019-analytics-sync.test.mjs`.

## v0.18.0

**Облачные аккаунты и сервер синхронизации.** Локальные аккаунты убраны из
интерфейса; аккаунт создаётся только по нику и паролю на VPS.

- **Ник + пароль.** Ник 3–32 символа (буквы, цифры, `. _ -`), `@` запрещён,
  почтоподобные ники (`text@text.text`) отклоняются в UI и на сервере;
  зарезервированные ники запрещены. Пароль — scrypt-хеш с солью.
- **Коды восстановления:** 10 одноразовых кодов, показываются один раз.
- **Устройства и сессии:** привязка по Ed25519, отзыв устройства, завершение
  сессий, смена пароля с перешифровкой облачного пакета.
- **Синхронизация:** зашифрованный пакет аккаунта (AES-256-GCM на устройстве)
  синхронизирует тему, акцент и масштаб; версии с конфликтом 409. Пароль,
  vault и изначальные API-ключи на сервер не отправляются.
- **Сервер:** `sync-server/` (Node 26, встроенный SQLite, без зависимостей),
  развёрнут в `/home/byok-dock/` на VPS; systemd-службы и Caddy HTTPS
  (`https://176.12.70.129.sslip.io`, до A-записи `sync.byokdock.ru`).
- **API команд** готово: команды, приглашения, членство, `/v1/sync/team/:id`;
  подключение команд/связок в UI — следующий шаг.
- **macOS 0.18.0 (build 19)**, Windows/Linux/веб — 0.18.0.
- Тесты: Node 175/175, Windows 7/7, macOS UI 419 PASS, бандл собирается.

## v0.17.0

**Windows, Linux и веб-версия.** Функции ядра не менялись; macOS и Windows
пересобраны с новым номером.

- **Linux 0.17.0** — Electron-оболочка `windows/` теперь общая для Windows и
  Linux (`npm run dist:linux`, цель `dir`, `byok-dock`). Сборка в GitHub
  Actions на Ubuntu, ZIP с `start-linux.sh`, smoke-тест под Xvfb. Трей — при
  поддержке окружения; без трея закрытие окна завершает приложение.
- **Веб-версия 0.17.0** — `BYOK Dock-0.17.0-web.zip` (`npm run build:web`):
  `bin/`, `src/`, `public/`, `start.sh`, `start.command`, `start.bat`,
  `README.md`. Нужен Node.js 22+; открывается на `http://127.0.0.1:8787`.
  Это не SaaS; устройства LAN, связки и команды — только в настольных
  приложениях.
- **Windows 0.17.0** — пересборка 0.16.0 с новым номером.
- **macOS 0.17.0 (build 18)** — пересборка без изменений функций.
- Тесты: Node 166/166 (новый `test/web.test.mjs`), Windows 7/7, UI 421 PASS,
  устройства 175+70+30, macOS-бандл 69 PASS; веб-ZIP распакован и проверен
  запуском (`/health` → 0.17.0).
- Релиз **BYOK Dock v0.17.0** — только четыре ZIP: macOS, Windows, Linux, веб.

## v0.16.0

**Базовые горячие клавиши (macOS и Windows).** Функции, API и данные не менялись.

- `⌘1…7` / `Ctrl+1…7` — Обзор, Провайдеры, Модели, Интеграции, Аналитика,
  Аккаунт, Настройки; `⌘8`/`⌘9` — активная связка/команда (или экран создания);
  `⌘,` — Настройки.
- `⌘+` / `⌘−` — масштаб интерфейса 80–160 % с шагом 10 %; `⌘0` — сброс к 100 %.
  macOS: `WKWebView.pageZoom` + `UserDefaults`; Windows:
  `webContents.setZoomFactor` + `zoom` в настройках; браузер: CSS `zoom`.
- Подсказки сочетаний в `title`/`aria-keyshortcuts` меню и строка в
  «Настройках → Оформление».
- Версия 0.16.0 (macOS build 17); релиз **BYOK Dock v0.16.0** только с двумя
  ZIP-архивами; тесты: Node 164/164, Windows 7/7, UI 421 PASS, устройства
  175+70+30, macOS-бандл 69 PASS; горячие клавиши проверены в headless Chrome.

## v0.15.0

**Новый стиль Quiet Dock (macOS и Windows).** Только визуальный редизайн; функции,
API, ключи, лимиты, команды и данные не менялись.

- Проведены исследования `research/09-стили-сервисов-исследование.md` (~30
  приложений и сервисов) и `research/10-идеальный-стиль-byok-dock.md`
  (спецификация стиля).
- Палитра: графитовая тёмная и тёплая бумажная светлая, 5 пересчитанных
  акцентов; лайм — только сигнал (действие/статус), а не фон.
- Типографика: h1 26–32px вместо 54px, ясная шкала, табличные числа,
  моноширинный для ключей/ID/портов.
- Панели с фоном `--panel`, рамкой 1px и радиусом 14px; сетки gap 16/20px;
  убран декоративный радиальный градиент.
- Сайдбар 252px: нейтральный активный пункт с 2px лаймовой полосой, аккуратные
  иконки подпунктов, статус-карточка внизу; подпись «private key dock».
- Единые кнопки/поля 34–36px, focus-ring, `prefers-reduced-motion`, адаптив
  1050/940/720px, равноправные тёмная и светлая темы.
- Исправлен незакрытый `<code>` в карточке «Локальность и безопасность».
- Версия 0.15.0 (macOS build 16); релиз **BYOK Dock v0.15.0** только с двумя
  ZIP-архивами; тесты: Node 163/163, UI 421 PASS, устройства 175+70+30,
  macOS-бандл 69 PASS.

## v0.14.1

**Экран первого запуска Windows + macOS 0.14.1 (пересборка).** Только ZIP-архивы.

- **Windows 0.14.1**: при первом запуске, если хранилища нет, открывается экран
  «Создайте хранилище»: пользователь придумывает пароль (не короче 8 символов),
  приложение создаёт `config.json` и `vault.enc` в `%USERPROFILE%\.config\byokdock`
  (или `BYOKDOCK_HOME`), сохраняет пароль через `safeStorage` (DPAPI), запускает
  сервер, создаёт ключ хаба `byokdock_...` и показывает его один раз с кнопкой
  «Скопировать»; при переходе в приложение ключ подставляется автоматически.
  Частично существующие файлы не перезаписываются — показывается сообщение.
  Мост: `setup.status`, `setup.create`; экран — `windows/src/setup/`.
- **macOS 0.14.1**: функционально та же версия 0.13.0/0.14.0; изменены только
  номер версии и build (15); пересобрана и проверена в GitHub Actions.
- **GitHub Actions**: сборка только ZIP-архивов (Windows и macOS), без
  установщика `.exe` и без файла сумм; релиз **BYOK Dock v0.14.1**.
- Тесты: root `npm test` — 162/162; `windows/tests` — 7/7 (добавлены тесты
  создания хранилища с нуля, защиты существующих файлов и проверка экрана); `test-macos-ui.sh` —
  421 PASS; сборка macOS 0.14.1 — 69 PASS.

## v0.14.0

**Windows-версия 0.14.0 и macOS 0.14.0.** Linux в этот выпуск не входит.

- **macOS 0.14.0** — функционально та же версия 0.13.0, без изменений функций;
  изменены только номер версии и build (14). Пересобрана и проверена.
- **Windows 0.14.0 (x64)** — новая оболочка на Electron (`windows/`): окно с
  локальным веб-UI по схеме `byokdock://app/`, встроенный Node.js 26.13.0
  (`node.exe`), запуск/остановка/перезапуск сервера с паролем через stdin,
  значок в трее и сворачивание окна, пароль vault в системном хранилище
  Windows (DPAPI через Electron safeStorage), мост команд как у macOS
  (провайдеры, три типа BYOK-ключей, команды/связки, группы/лимиты,
  голосования, аналитика, аккаунты, синхронизация vault, модуль устройств LAN).
  Чего пока нет: автозапись 11 интеграций (есть готовые карточки копирования) и
  удалённый SSH-режим; сборка без подписи Windows.
- **GitHub Actions** (`.github/workflows/release.yml`): тесты Node на
  `ubuntu-latest`; на `windows-latest` — подготовка runtime, официальный Node
  26.13.0 win-x64, тесты оболочки, сборка только портативного ZIP
  (electron-builder), проверка PE-сигнатуры и smoke-тест собранного exe
  (`/health`, `status`, `device.status`); на `macos-15` — Swift/структурные
  тесты и сборка macOS 0.14.0; релиз **BYOK Dock v0.14.0** с вложениями
  (только ZIP Windows и ZIP macOS; установщик `.exe` и файл сумм не публикуются). В описании релиза
  указано, что macOS 0.14.0 — это 0.13.0 под новым номером.
- Тесты локально: `npm test` — 162/162; `windows/tests` — 4/4;
  `test-macos-ui.sh` — 421 PASS; сборка macOS 0.14.0 — 69 PASS;
  `verify-macos-bundle.sh` — 69 PASS.

## v0.13.0

**Три типа BYOK-ключей, группы команд и лимиты пользователей/групп.** v0.14+
не входила.

**Ключи:** командный BYOK-ключ (`team`) — общий ключ команды, неограниченно;
личный в команде (`personal`) — свой в каждой команде, создаётся при
вступлении, заменяется, обязательность отключается для команды/устройств;
личный вне команды (`personal-outside`) — полностью личный, отдельный файл
`personal-keys.json` (0600), не синхронизируется и не голосуется. Командные и
личные в команде ключи привязаны к команде: `team-keys.json` →
`schemaVersion: 2` с `teamId`, миграция v1 привязывает старые ключи к активной
команде, синхронизация ключей идёт только в пределах своей команды. Личный
ключ вне команды один активный на устройство, создаётся/заменяется, значение
показывается один раз.

**Лимиты:** только на BYOK-ключи — командный (общий лимит ключа + лимиты
групп/устройств/аккаунтов) и личный в команде (лимит ключа); на изначальные
API-ключи и на полностью личный ключ вне команды лимит поставить нельзя (400).
При нескольких лимитах действует самый строгий (block > warn > allow, затем
меньший остаток). `usage-limits.json` → `schemaVersion: 2` с `subjectLimits`,
старые ключевые лимиты сохранены. Hard → 429 до upstream, soft → заголовки.

**Группы и права:** внутри каждой команды — встроенные «Основные пользователи»
(`main`) и «Участники» (`member`) + свои группы из устройств и локальных
аккаунтов; группы в `team.json` (`memberGroups`) и в снимке синхронизации
команды. Новое право `limits.manage` (группы и субъектные лимиты): по
умолчанию только владелец, владелец может выдать любому устройству/участнику,
понизить владельца или выдать выше владельца нельзя; ключевые лимиты
по-прежнему доступны владельцу, `limits.manage` и `keys.manage`.

**API/шлюз:** `/v1` и `/api/usage`/`/api/usage/limits` сохранены; добавлены
`subjectLimits`, `groups`, `capabilities.canManageGroups`, `limitAllowed`;
POST/DELETE лимитов субъектов; шлюз принимает `personal-outside`
(`teamId: null`), атрибуция командных ключей — по `teamId` записи; для лимитов
групп субъект определяется локальным устройством или заголовком
`X-BYOKDock-Device`.

**UI/мост:** в «Аккаунте» — карточка «Личный BYOK-ключ вне команды»; на экране
команды — «Группы команды»; в «Аналитике» — субъектные лимиты и выбор
ограничения; новые команды моста `keys.outside.create/set/reveal`,
`team.group.create/update/delete`, право `limits.manage`, строгий парсер Swift.
Визуал v0.12.0 сохранён. Версия 0.13.0, build 13.

**Тесты:** `test/v013-keys-limits.test.mjs` (7 тестов); всего `npm test` —
162/162. `scripts/test-macos-ui.sh` — PASS=421 FAIL=0; устройства — 175+70+30;
сборка 0.13.0, `verify-macos-bundle.sh` — PASS=69 FAIL=0. Подробности:
[docs/v0.13.0.md](docs/v0.13.0.md).


## v0.12.0

**Открытый визуал A+B, несколько команд и одна связка, сворачиваемые группы
«Связки»/«Команды», названия и миграция v0.11.** v0.13.0 (три типа ключей и
лимиты) не входила.

**Визуал:** убраны одинаковые прямоугольные карточки и жёсткая сетка «2 в
строку»; открытые секции с тонкими линиями, 12-колоночная сетка с разными
спанами (8/12, 4/12, 5/7, 12), новая палитра/типографика; сохранены тёмная и
светлая темы и акценты neutral/amber/blue/mint/violet. Перенесено на все
разделы; CSS-слой v0.12 — в конце `public/ui.css`.

**Команды и связки** (`src/team.mjs`, `team.json` schemaVersion 2): коллекция
команд (неограниченно) + одна связка на устройство; устройство может быть в
своей связке и одновременно в нескольких командах; `activeId` — активная
команда/связка для прежних API ключей/голосований/синка/аналитики. Миграция
v0.11: существующая команда становится первой командой, название/состав/роли/
права/настройки/владелец сохраняются, связки нет. `TeamStore`: `getCollections`,
`getTeams`, `getLink`, `getTeamById`, `getActiveId`, `setActiveTeam`,
`listGroups`, `accountDirectory`; `createTeam` (вторая связка →
`TEAM_LINK_EXISTS`), `renameTeam({ teamId, name })` (1–40, только владелец или
`team.manage`), `teamId` в мутациях, `applyTeamSync` по `snapshot.teamId`,
`publicTeam` с `teams/link/groups/activeId/activeKind` и полем `account` у
участников. Локальные аккаунты без облака: видно, какому аккаунту принадлежит
устройство; у аккаунта может быть несколько устройств. Права/роли прежние:
владелец все права и не понижается, один `remote` на команду (в каждой свой),
много `main`/`member`, передача владения.

**Меню и экраны:** сворачиваемые группы «Связки» и «Команды» в сайдбаре
(состояние в `localStorage`), пункты «Создать связку» / «Связка "…"»,
«Создать команду» / «Вступить в команду» / «Команда "…"»; отдельные экраны
`view-link-create`, `view-link`, `view-team-create`, `view-team-join`,
`view-team` с полноценными разделами активной группы (переименование,
участники/роли/права, ключи, голосования, синк, удалённый сервер); названия по
умолчанию «Моя связка»/«Моя команда», 1–40 символов; в браузере — понятная
заглушка «доступно в приложении».

**Мост/Swift:** `team.activate`, необязательный `teamId` у команд команды,
название до 40 символов, allowlist и строгий парсер `BridgeDeviceParser`;
`device.status` возвращает коллекцию. Версия 0.12.0, build 12.

**Тесты:** `test/v012-teams.test.mjs` (9 тестов: миграция v0.11, несколько
команд/одна связка, активная, названия/переименование, права/роли, один remote
на команду, старые ключи/голосование, локальные аккаунты, снимок по teamId,
команды контроллера); всего `npm test` — 154/154. `scripts/test-macos-ui.sh` —
PASS=398, devices/remote/integrations — PASS. Подробности:
[docs/v0.12.0.md](docs/v0.12.0.md).


## v0.11.0

**Аккаунты, подтверждение подключения BYOK-ключа, opt-in публичная аналитика и
интернет-режим (relay).** Windows-версия и мобильный пульт в эту версию не
вошли.

**Аккаунты и профили** (`src/accounts.mjs`, `$BYOKDOCK_HOME/accounts.json`,
`0600`): локальная регистрация/вход/профиль/смена пароля/выход, сессии
(`byokacc_…` — токен выдаётся один раз, хранится только SHA-256 хеш; TTL 30
дней, до 50 сессий, отзыв), пароли — только scrypt-хеши с индивидуальной
солью, блокировка на 60 с после 5 неверных попыток. Внешний VPS/оператор ПДн не
подключён; реальные ПДн не требуются. Привязка устройств к аккаунту
(`POST /api/account/devices/bind`, `DELETE /api/account/devices/<id>`) с ролью
и правами из `team.json`; восстановление потерянного устройства через аккаунт
(`POST /api/account/recover`, `byokdock account recover --login … --lost …`,
`TeamStore.recoverDeviceFromAccount`) — старая привязка/участник отзываются
(`revokedReason: 'lost'`), новая запись наследует роль/права/`teamId`, при
потере владельца владение и все права переходят новому устройству; старые
сессии потерянного устройства отзываются. **API:** `/api/account/*` (регистрация,
вход, восстановление, профиль, пароль, сессии, устройства, подтверждение,
публичная аналитика, relay); без каталога данных — `503 not_configured`.

**Подтверждение аккаунта при подключении BYOK-ключа в Hermes и др.:**
`POST /api/hermes/sync` создаёт запрос (`client: 'hermes'`) и возвращает
`accountConfirmation` без кода; другие клиенты — `POST
/api/account/byok/requests` (ключ хаба). В профиле — «Создать код» (8 цифр, TTL
10 минут, в файле только scrypt-хеш, показывается один раз), «Подтвердить в
профиле», «Отменить»; подтверждение кодом — `POST /api/account/byok/confirm
{ requestId, code }` (ключ хаба или сессия), 5 неверных попыток сбрасывают
код; подтверждение действует 30 дней. Пароли/токены/коды не попадают в логи,
ответы и DOM.

**Публичная аналитика профиля (opt-in):** по умолчанию выключена
(`publicAnalytics.enabled: false`), включается только сессией аккаунта
(`GET/POST /api/account/public-analytics`, `POST …/rotate`). Публичный адрес
`GET /api/public/analytics/<slug>` (`pub_` + 16 hex, без авторизации) отдаёт
только агрегаты за 30 дней: `totals` (requests/promptTokens/completionTokens/
totalTokens/errors), `byModel`, `byProvider`, `byDay` по флагам `include`;
промпты, ответы, ключи, `keyId`/маски, логин и устройства не публикуются; при
выключении — `404`.

**Интернет-режим (relay):** `src/relay-ws.mjs` (минимальный WebSocket RFC
6455 без зависимостей), `src/relay.mjs` (`createRelayServer`, `E2ESession`,
`RelayAgent`, `RelayClient`, `RELAY_WARNING`), `src/relay-config.mjs`
(`relay.json`, `0600`). Relay не хранит данные и не пишет тела сообщений;
канал аутентифицируется `HMAC(relayKey, '<role>:<channel>')`; после
X25519-обмена трафик шифруется AES-256-GCM (E2E), внутри — HTTP-туннель к
локальному шлюзу (`/health`, `/api/*`, `/v1/*`, `/p/*`; обычные JSON-ответы,
без SSE; лимиты 4 МБ запрос / 8 МБ ответ). Relay видит метаданные, но не
содержимое; изначальные API-ключи остаются в vault и через relay не
передаются; предупреждение о метаданных и о незашифрованном трафике без E2E —
в UI, CLI и документации. **CLI:** `byokdock relay serve|agent|status`;
`byokdock serve` сам поднимает агента при включённом `relay.json`. **API:**
`GET/POST /api/account/relay` (ключ relay не возвращается, только `hasKey`).

**UI:** раздел «Аккаунт» — вход/регистрация, профиль и сессии, устройства и
восстановление, подтверждение ключа (код показывается один раз), публичная
аналитика (переключатель по умолчанию выключен), интернет-режим с
предупреждением; сессионный токен — только в `sessionStorage`, новых команд
Swift не потребовалось. **CLI:** `byokdock account status|recover`.
**Хранение:** `accounts.json` `0600`, `relay.json` `0600`, `relay-key.txt`
`0600`; существующие форматы vault/config/team/usage не менялись.
Версия API-ответа `/health` — `0.11.0`; macOS-приложение — `0.11.0` (build 11).

Новые файлы: `src/accounts.mjs`, `src/public-analytics.mjs`,
`src/relay-ws.mjs`, `src/relay.mjs`, `src/relay-config.mjs`,
`test/v011-accounts.test.mjs` (6), `test/v011-confirm.test.mjs` (2),
`test/v011-analytics.test.mjs` (2), `test/v011-relay.test.mjs` (5),
`docs/v0.11.0.md`. Изменены: `src/server.mjs`, `src/team.mjs`, `src/cli.mjs`,
`src/config.mjs`, `public/index.html`, `public/ui.js`, `package.json`,
`macos/project.yml`, `macos/Info.plist`, `macos/Sources/BYOKDock/AppBridge.swift`,
`macos/Tests/TeamSelfTest.swift`, `scripts/build-macos.sh`,
`scripts/verify-macos-bundle.sh`, `scripts/test-macos-ui.sh`, `test/ui.test.mjs`,
`test/{auth,runtime,proxy,e2e,serve}.test.mjs`, `README.md`,
`docs/security.md`, `macos/README.md`. Тесты: `npm test` — 144/144, `npm run
check` — OK; macOS self-тесты — UI 353, devices 155+68, remote 192,
integrations 349+22; `xcodebuild Release` — BUILD SUCCEEDED (без
предупреждений Swift-компилятора), `verify-macos-bundle.sh` — 68 PASS.
`macos/build/BYOK Dock.app` — 0.11.0 (build 11). Установка в `/Applications` и
GUI-прогон — за координатором. Windows и мобильный пульт не реализованы.

## v0.10.0

**Usage-ledger, лимиты токенов на BYOK-ключ и раздел «Аналитика».**
Каждый `POST /v1/chat/completions` (обычный и SSE) пишет запись в
`$BYOKDOCK_HOME/usage/usage-YYYY-MM-DD.jsonl` (`0600`, каталог `0700`, ротация
по 4 МБ, retention 90 дней): время, `requestId`, id/маска BYOK-ключа,
устройство/команда (если известны), alias/модель/провайдер, `prompt_tokens`,
`completion_tokens`, `total_tokens`, `estimated`, статус, длительность.
`usage` берётся из ответа провайдера; для SSE шлюз добавляет
`stream_options.include_usage: true` и читает финальный usage-chunk; если
`usage` нет — токены оцениваются приближённо и помечаются `estimated`.
**Промпты и ответы не сохраняются, сырые ключи в ledger не пишутся.**

**Лимиты на BYOK-ключ** (`usage-limits.json`, `0600`, отдельно от vault):
период `day`/`month` (календарный, локальное время, автоматический сброс на
границе), `tokenLimit`, поведение `soft`/`hard`, `enabled`; по умолчанию
лимитов нет. Проверка до запроса: `hard` → HTTP 429 `rate_limit_error` до
upstream (обычный и стрим), `soft` → запрос проходит с заголовками
`X-BYOKDock-Limit-Warning: soft` / `X-BYOKDock-Limit-Used/Limit/Reset`;
учёт после запроса, `estimated` учитывается; уже начатый запрос не
обрывается. Повреждённый файл лимитов — fail closed (500). Права: просмотр —
владелец / `main` / `keys.view` / `keys.manage`; изменение — владелец / `main`
/ `keys.manage`; без команды — любой принятый ключ.

**API:** `GET /api/usage` (`preset=today|7d|30d|90d` или `from`/`to`, отчёт:
`totals`, `series`, `byKey`, `byDevice`, `byTeam`, `byModel`, `byProvider`,
`byStatus`, `limits`, `keys`, `capabilities`), `GET|POST /api/usage/limits`
(алиас `/api/limits`), `DELETE /api/usage/limits/<keyId>`; всё с auth хаба и
проверкой прав; в ответах нет секретов, хешей и `keyMask`. Атрибуция без
аккаунтов: ключ хаба/личный ключ → устройство, общий командный ключ → только
уровень ключа. **UI:** раздел «Аналитика» (периоды, карточки, график по
времени, таблицы по ключам/устройствам/команде/моделям/провайдерам, лимиты
с остатком/сбросом/формой, пустой период, «Нет прав на аналитику»); JS-мост
`byokdock` использует существующий `api.request` — новых команд Swift нет.
Версия API-ответа `/health` — `0.10.0`.

Новые файлы: `src/usage-ledger.mjs`, `src/usage-limits.mjs`,
`src/usage-access.mjs`, `src/usage-report.mjs`, `test/v010-usage.test.mjs`,
`test/v010-limits.test.mjs`, `docs/v0.10.0.md`. Изменены `src/proxy.mjs`
(запись ledger, лимиты, SSE usage), `src/server.mjs` (атрибуция ключа,
`/api/usage*`, права), `src/cli.mjs` (`usageHome`), `src/team-keys.mjs`
(метаданные в auth-записях), `src/device-*.mjs` (версия из `config.mjs`),
`public/index.html`, `public/ui.js`, `public/ui.css`, `test/helpers.mjs`
(mock `no-usage`, `stream-usage`), тесты, скрипты сборки/проверок, README,
`docs/security.md`, `macos/README.md`, `macos/project.yml` (`0.10.0`, build 10,
`EXTRACT_APP_INTENTS_METADATA: NO`), `macos/Info.plist`,
`AppBridge.swift`, `TeamSelfTest.swift`.

Тесты: `npm test` — 128/128 (114 прежних + 14 новых v0.10); `npm run check` —
без ошибок; `test-macos-ui.sh` — 323 PASS (`NativeThemeSelfTest` 129,
`AppBridgeSelfTest` 208); `test-macos-devices.sh` — `DeviceSelfTest` 155,
`TeamSelfTest` 68; `test-macos-remote.sh` — 192 PASS;
`test-macos-integrations.sh` — 349 + 22 PASS; `xcodebuild Release` — успешно,
0 предупреждений; `verify-macos-bundle.sh` — 63 PASS для
`macos/build/BYOK Dock.app` (0.10.0, build 10). Установка в `/Applications`,
GUI-прогон, commit/push и снимок `versions/v0.10.0` — за координатором.

## v0.9.0

**Синхронизация vault, командные/личные BYOK-ключи и голосование за удаление.**
Шифрованная синхронизация vault между спаренными устройствами по LAN-каналу
v0.8 (TLS 1.3 + pin + Ed25519), без интернета: `sync-vault.json` хранит только
версионируемые AES-256-GCM-blob’ы ключей провайдеров и метаданные; пароль vault
не передаётся. По умолчанию sync включена у владельца, основных (`main`) и
удалённого (`remote`), участнику выдаётся правом `keys.sync` (выдаёт владелец,
а также `main`/`keys.manage`); без права RPC `sync.pull/push` отклоняются на
агенте (`SYNC_DISABLED`). Офлайн-добавления объединяются (union), удаления без
голосования не применяются, конфликты показываются и не перезаписывают
локальный ключ молча (`sync.resolve`: local/remote). Отзыв устройства
прекращает sync.

**BYOK-ключи** (`team-keys.json`, scrypt-хеш+соль, открытое значение — один раз):
неограниченно командных и личных; личный создаётся при вступлении, можно
задать/заменить свой; обязательность личного ключа отключается для команды
(`personalRequired:false`) или участников (`personalOptionalFor`); владелец /
`main` / участник с `keys.manage` может создать ключ другому (доставка
`keys.deliver.push`, показ `keys.reveal` один раз). Командные/личные ключи
принимаются `serve` как Bearer наравне с ключом хаба. Число ключей не
ограничено (лимиты — v0.10).

**Голосование за удаление** изначальных ключей провайдеров и BYOK-ключей
(`team-votes.json`): начать может любое устройство, включая участника;
голосуют владелец и `main`, участники — при `vote.membersAllowed` или праве
`vote.participate`; «Да/Нет/Пропустить», пропуск и неголосовавшие не
учитываются; удаление только при `Да > Нет`, равенство/нет большинства → ключ
остаётся. Окончание — таймер, дата/время или все проголосовали; по умолчанию
24 ч с досрочным завершением. Офлайн-устройства получают голос при
открытии/синхронизации, если срок не истёк. Голоса идемпотентны, права
проверяются на агенте. Прямой `DELETE /api/providers/<alias>` в команде → HTTP
409 `vote_required`. UI: оверлей голосования почти на всё окно приложения
(не системное окно) с текстом и кнопками «Да / Нет / Пропустить»; экран «Вы не
можете удалить ключ сами» с настройками голосования; карточки «BYOK-ключи»,
«Голосование за удаление», «Синхронизация vault».

**Права:** `keys.view`, `keys.edit`, `keys.manage`, `keys.sync`, `team.manage`,
`vote.participate`; дефолт участника — без просмотра/редактирования изначальных
ключей и без управления; владелец выдаёт/забирает любые права. **Мост:** +10
команд (`keys.create`, `keys.personal.set`, `keys.reveal`, `keys.receive`,
`keys.settings.set`, `vote.start`, `vote.cast`, `vote.settings.set`,
`sync.now`, `sync.resolve`); `vault.setPassword` из JS-моста недоступен —
пароль передаёт только `DeviceAgentController` в stdin runtime. Пароль и ключи
не логируются, не возвращаются в статусах и не попадают в DOM/синхронизацию.

Новые файлы: `src/team-keys.mjs`, `src/vote-store.mjs`, `src/sync-engine.mjs`,
`test/v09-keys.test.mjs`, `test/v09-votes.test.mjs`, `test/v09-sync.test.mjs`,
`test/v09-devices.test.mjs`, `test/v09-server.test.mjs`, `docs/v0.9.0.md`.
Изменены `src/team.mjs`, `src/device-agent.mjs`, `src/device-controller.mjs`,
`src/device-runtime.mjs`, `src/server.mjs`, `src/cli.mjs`, `public/ui.js`,
`public/index.html`, `public/ui.css`, Swift (`DeviceAgentController`,
`ServerController`, `AppBridge`), тесты, скрипты сборки. Версия — **0.9.0**
(build 9). Тесты: `npm test` 114/114; `test-macos-devices.sh` 155+68 PASS;
`test-macos-ui.sh` 310 PASS; `test-macos-remote.sh` 192 PASS;
`test-macos-integrations.sh` 349+22 PASS; `xcodebuild Release` — успешно,
Swift-компилятор без предупреждений; `verify-macos-bundle.sh` — 59 PASS для
`macos/build/BYOK Dock.app` (0.9.0, build 9). Установка в `/Applications` не
выполнялась. Ограничения: системные уведомления macOS не реализованы (только
in-app оверлей), групп устройств нет, GUI-прогон на 2–3 устройствах не
проводился. Подробности: [docs/v0.9.0.md](docs/v0.9.0.md).

## v0.8.0

**Устройства и команда (LAN-MVP).** Удалённые устройства BYOK Dock в
локальной сети: роли `owner`/`main`/`remote`/`member`, права `server.control`,
`team.manage`, `keys.view/edit/manage/sync`, `vote.participate`,
`devices.manage`; владелец выдаёт/забирает любые права, может повысить
участника выше основного, передаёт владение только основному; «связка» и
«команда» — только подпись; одно `remote`, много `main`/`member`; участник по
умолчанию без прав (не видит/не меняет изначальные ключи, не управляет
сервером, не голосует). Синхронизация состава `team.sync` только от владельца,
pin сохраняется; отзыв удаляет pin и сбрасывает команду у удалённого.

**LAN-обнаружение** (UDP multicast/broadcast `239.255.42.99:8789`, без
внешних зависимостей; пакет ≤ 512 байт — только id, имя, версия, порт
агента, статус; строгая валидация) + ручной адрес. **Спаривание:** одноразовый
6-значный код (TTL 120 с, 5 попыток), QR `byokdock://pair?...` (PNG через
CoreImage в macOS-приложении), подтверждение на удалённом (событие/UI),
scrypt+HMAC+подписи Ed25519, обмен ключами и pin сертификата; повтор кода,
неверный код, отклонение, истечение, таймаут отклоняются; повторное спаривание
после смены сертификата обновляет pin и сохраняет роль/права.

**Защищённый канал** только между спаренными устройствами: TLS 1.3 (Node
`tls`) с самоподписанным P-256 сертификатом, pin = SHA-256(SPKI), взаимная
аутентификация подписью Ed25519; отдельный LAN-порт агента (8788, не 8787),
только loopback/частные адреса; кадры JSON ≤ 1 МиБ. RPC: `status`,
`server.status/start/stop/restart`, `proxy.http`, `team.sync`; права
проверяются на агенте (`TEAM_FORBIDDEN`/`FORBIDDEN`). Прокси — только UI/API
(`/`, `/health`, `/index.html`, `/ui.css`, `/ui.js`, `/api/*`) на
`127.0.0.1` удалённого; `/v1` и опасные пути запрещены; ключи/vault по сети не
передаются.

**Агент устройства:** `byokdock device agent --allow [--password-stdin]` для
Linux/CLI (пароль vault только в памяти, `serve` — дочерний процесс на
loopback) и `byokdock device runtime --stdio` для macOS-приложения (JSON по
pipe; события `server.control` → локальный `ServerController`, пароль в Node
не попадает; `pairing.pending` → подтверждение в UI). CLI: `byokdock device
status|name|team|discover|pair|remote`. Из основного: список устройств, роли, права,
запуск/стоп/перезапуск удалённого сервера, «Открыть интерфейс» (локальный
прокси + браузер), отзыв, передача владения.

**UI:** «Настройки → Устройства и команда» (это устройство, имя, ID, роль,
отпечаток; создание/переименование связки/команды; разрешить управление +
код/QR/подтверждение; поиск устройств/ручной адрес/спаривание; участники,
роли, права, передача владения, отзыв; удалённый сервер; предупреждение
LAN-only) и карточка в «Обзоре». SSH-вкладка сохранена. Браузер/LAN нативный
мост не получают.

**Мост `byokdock`:** `device.status`, `device.name.set`,
`device.control.set`, `device.control.code`, `device.discover`, `device.pair`,
`device.pair.confirm/reject`, `team.create/rename`, `team.role.set`,
`team.permission.set`, `team.owner.transfer`, `device.revoke`,
`remote.status|start|stop|restart|open` — белый список и строгая валидация полей
(`BridgeDeviceParser`), только локальный UI; `remote.open` открывает только
`http://127.0.0.1:<порт>/`.

Новые файлы: `src/team.mjs`, `src/device-identity.mjs`, `src/device-cert.mjs`,
`src/device-channel.mjs`, `src/lan-discovery.mjs`, `src/device-pairing.mjs`,
`src/device-http-path.mjs`, `src/device-client.mjs`, `src/device-agent.mjs`,
`src/device-controller.mjs`, `src/device-runtime.mjs`, `src/device-cli.mjs`,
`macos/Sources/BYOKDock/DeviceAgentController.swift`,
`macos/Tests/DeviceSelfTest.swift`, `macos/Tests/TeamSelfTest.swift`,
`scripts/test-macos-devices.sh`, `test/team.test.mjs`, `test/device.test.mjs`,
`docs/v0.8.0.md`. Изменены `src/cli.mjs`, `src/config.mjs`, `package.json`,
`public/index.html`, `public/ui.js`, `public/ui.css`, `AppBridge.swift`
(`deviceCommand`, версия), `AppState.swift`, `AppDelegate.swift`,
`AppBridgeSelfTest.swift`, скрипты сборки/проверок, `test/ui.test.mjs` и
ожидания версии в `test/*.test.mjs`, README, CHANGELOG, `macos/README.md`,
`docs/security.md`. Версия — **0.8.0** (build 8).

Проверки: `npm test` — **95/95 pass** (78 прежних + 8 team + 9 device),
`test/ui.test.mjs` — pass, `bash scripts/test-macos-devices.sh` —
`DeviceSelfTest` 110 PASS и `TeamSelfTest` 42 PASS (структурные 30 PASS),
`bash scripts/test-macos-ui.sh` — 281 PASS, `bash scripts/test-macos-remote.sh`
— 192 PASS, `bash scripts/test-macos-integrations.sh` — 22 PASS,
`xcodebuild Release` — 0 warnings, `verify-macos-bundle.sh` на
`macos/build/BYOK Dock.app` — **58 PASS** (0.8.0, build 8). Установка в
`/Applications` и живое GUI не выполнялись; реальная пара устройств в LAN и
Linux-агент не проверялись. Полный отчёт и ограничения:
[docs/v0.8.0.md](docs/v0.8.0.md).

## v0.7.0

**Раздел «Интеграции»: 18 сервисов.** Вкладка «Hermes» заменена на
**«Интеграции»** (hash `#hermes` перенаправляется на `#integrations`); Hermes
Agent — первая карточка, существующий `hermes-sync` и `/api/hermes/*`
сохранены. Добавлены **11 auto-карточек** (Hermes Agent, OpenCode, Aider,
Goose, Crush, Qwen Code, Continue, Cline, Roo Code, Kilo Code, LibreChat) и
**7 copy-карточек** (OpenHands, Open WebUI, LobeChat, Msty, Jan, Chatbox,
Cherry Studio). Claude Code и Codex CLI в v0.7.0 не входят. API `/v1`,
провайдеры/модели/настройки и SSH не менялись.

Автонастройка вынесена в Swift `IntegrationWriter` (`IntegrationFormats.swift`,
`IntegrationWriter.swift`, `IntegrationBuilders.swift`): пути только от HOME по
allowlist id, проверка `..`/symlink (выход за HOME запрещён), бэкап
`*.byokdock.bak-YYYYMMDD-HHMMSS` с правами `0600`, маркер `BYOK_DOCK`
(`# BYOK_DOCK_BEGIN/END` или JSON `_byokdock`), идемпотентность, атомарная
запись с откатом транзакции, `restore` из последнего бэкапа, сохранение чужих
записей и комментариев (JSONC surgical-патч, YAML/Bash/env-блоки). Crush
проверяется `bash -n` на временной копии; для Goose ключ не пишется в YAML/JSON
(используется `BYOKDOCK_API_KEY`); Cline/Roo/Kilo/Goose — экспериментальные auto
с fallback в копирование при несовпадении версии/схемы (файл не изменяется).
Ключ не логируется и не возвращается в ответах/ошибках, в preview маскируется.

JS-мост `byokdock` дополнен командами `integrations.list`, `preview`, `apply`,
`restore`, `status` (только локальный UI: `byokdock://app` или `file`-origin
`index.html` из `Contents/Resources/app/public`; браузер/LAN — недоступны).
Валидируются allowlist id, строки `id/alias/model/apiKey` и целый `port`;
пути и shell-строки из JS не принимаются.

Веб-UI: фильтры «Все/Авто/Копирование», поиск, сетка 18 карточек, выбор
модели из `/api/models`, маска/показать/копировать byok-ключ, модалка
подтверждения с путями/бэкапом/предупреждениями, статусы
готово/нужен перезапуск/ошибка, восстановление из бэкапа; copy-карточки с base
URL (включая корень для Cherry Studio и Host `/v1` + Path для Chatbox),
моделью, ключом, JSON/env-сниппетами и предупреждениями Docker/LAN/plaintext/
перезапуска. Без ключа/при остановленном сервере карточки видны, подключение
требует сервер и ключ.

Новые файлы: `macos/Sources/BYOKDock/IntegrationFormats.swift`,
`IntegrationWriter.swift`, `IntegrationBuilders.swift`,
`macos/Tests/IntegrationSelfTest.swift`, `scripts/test-macos-integrations.sh`,
`docs/v0.7.0.md`. Изменены `AppBridge.swift` (команды, file-origin, версия),
`AppBridgeSelfTest.swift`, `public/index.html`, `public/ui.js`, `public/ui.css`,
`macos/project.yml`, `macos/Info.plist`, скрипты сборки/тестов,
`test/ui.test.mjs`, README, `macos/README.md`, `docs/security.md`.
Версия приложения — **0.7.0** (build 7); серверная часть не менялась
(`0.3.0`, 78 Node-тестов). Проверки: `IntegrationSelfTest` — 349 PASS,
`test-macos-ui.sh` — 248 PASS, `test-macos-remote.sh` — 192 PASS,
`verify-macos-bundle.sh` — 44 PASS, `xcodebuild Release` — 0 Swift-warnings;
GUI не запускался, реальные конфиги не затрагивались. Полный отчёт:
[docs/v0.7.0.md](docs/v0.7.0.md).

## v0.6.0

**Интерфейс отдельно от сервера, веб-UI — единственное рабочее окно
(macOS-приложение).** Локальный UI (`public/index.html`, `ui.css`, `ui.js`)
лежит в бандле (`Contents/Resources/app/public/`) и открывается в `WKWebView`
по схеме `byokdock://app/index.html` через `WKURLSchemeHandler` — без
Node-сервера. Белый список файлов (`/`, `/index.html`, `/ui.css`, `/ui.js`),
path traversal/percent-encoding/обратный слэш → 404, CSP без внешних
источников. JS-мост `byokdock` (`WKScriptMessageHandlerWithReply`, только
origin `byokdock://app`) управляет сервером и настройками: `status`,
`server.start/stop/restart`, `password.submit/forget`, `settings.get/set`
(порт, LAN, SSH-профиль, тема/акцент, Keychain), `mode.set`,
`remote.check/connect/disconnect/stop/restart`, `open.browser`, `log.get` и
`api.request` — мост-прокси к `127.0.0.1` (`/api/*`, `/health`), поэтому CORS
не нужен и не открывается. Пароль vault вводится в веб-карточке и уходит в
Swift → stdin Node; Keychain/автостарт сохранены; ошибка/занятый порт — поля
«Порт»/«Повторить» в UI. Удалены нативная шапка `AppHeaderView`, окно настроек
`SettingsView`, `NativeControls`, `RemoteSettingsView`, `RemoteStatusBadge` и
нативные экраны пароля/ошибок/журнала; остались окно с `WKWebView`, мост,
`AppState` и минимальный `MenuBarController` («Открыть BYOK Dock», статус,
«Выйти полностью»). `traffic lights` остаются нативными, в CSS зарезервирована
верхняя зона 40 px (`--app-top-safe`), окно тянется за свободную часть верхней
полосы. Веб-UI: сайдбар и разделы «Обзор/Провайдеры/Модели/Hermes/Настройки»
видны сразу, без полноэкранного логина; «Провайдеры»/«Модели»/Hermes без ключа
показывают карточку ввода `byokdock_...` (ключ в `sessionStorage`); при
остановленном сервере — офлайн-карточка с «Запустить»; «Настройки» в локальном
UI доступны без ключа (тема/акцент, порт, LAN, SSH, Keychain, «О приложении»),
в браузере/LAN настройки подключения требуют ключ. Темы/акценты
синхронизируются с окном (`byokTheme`). Remote SSH-режим v0.5 сохранён и
подключён к мосту. Встроенный сервер не менялся (`0.3.0`, 78 Node-тестов).
Сборка `macos/build/BYOK Dock.app` (`0.6.0`, ad-hoc) — без установки в
`/Applications` и без запуска приложения. Полный отчёт:
[docs/v0.6.0.md](docs/v0.6.0.md).

### Добавлено

- `macos/Sources/BYOKDock/LocalUISchemeHandler.swift`: `LocalUIScheme`
  (белый список, MIME, CSP, `isAppURL`, проверка пути внутри public) и
  `LocalUISchemeHandler` (`WKURLSchemeHandler`, 200/404).
- `macos/Sources/BYOKDock/AppBridge.swift`: `BridgePolicy`
  (валидация `/api/*`/`/health`, методы GET/POST/DELETE, запрет `..`/`%2e`),
  `BridgeSettingsParser` (порт/LAN/SSH-профиль/тема/акцент/Keychain),
  `AppBridge` (`WKScriptMessageHandlerWithReply`, команды, проверка origin и
  main frame), `AppBridgeBackend` (живой backend на `AppState` и фейковый для
  тестов), `BridgeSnapshots` (status/settings-снимки без секретов),
  `performAPIRequest` (URLSession-прокси на `127.0.0.1`).
- `macos/Tests/AppBridgeSelfTest.swift` и секция в `scripts/test-macos-ui.sh`:
  185 Swift-проверок моста/локальной схемы/офлайн-состояний.
- `public/ui.js`: детектор приложения `window.__BYOK_APP__`/мост `byokdock`,
  `bridgeCall`, мост-прокси API, карточки ключа/пароля/офлайн/ошибки порта,
  настройки подключения в веб-UI, `startStatusPolling`,
  `window.__byokStatusChanged`.
- Поля в `docs/v0.6.0.md`, раздел v0.6.0 в `docs/security.md` и README.

### Изменено

- `WebView.swift`: загрузка `byokdock://app/index.html`, `LocalUISchemeHandler`,
  мост `byokdock` + тема `byokTheme`, маркер `__BYOK_APP__`, навигация только
  `byokdock://app`, зона перетаскивания `WindowDragHandleView` в верхней полосе,
  push статуса через `__byokStatusChanged`, перезагрузка после падения процесса.
- `RootView.swift`: только `WebContentView` (без шапки, заглушек, пароля, лога).
- `AppState.swift`: удалены окно настроек и `openSettings`; добавлен
  `switchModeAsync`; chrome окна и full-size `WKWebView` сохранены.
- `MenuBarController.swift`: минимальное меню (открыть, статус, выйти).
- `BYOKDockApp.swift`: удалена команда «Настройки…».
- `ServerController.swift`: `startFromUI()` — запуск из веб-UI (пароль из
  памяти → Keychain → запрос пароля); `startRequested` использует его.
- `ThemeSync.swift`: `setPreferences` для `settings.set`.
- `ServerConfig.swift`: `localUIPublicDirectory`, `dataDirectoryPath`,
  `isAllowedLocalUIURL`.
- `NativeTheme.swift`: `NativeLayout.appTopSafeHeight = 40`.
- `public/index.html`, `public/ui.css`, `public/ui.js`: полноэкранный логин
  удалён; сайдбар/разделы видны сразу; добавлены app-safe зона, карточки
  ключа/пароля/офлайн, настройки сервера/LAN/SSH/Keychain, «О приложении»,
  журналы; кнопка «Забыть ключ вкладки».
- Тесты: `test/ui.test.mjs` обновлён под v0.6.0 (78 Node-тестов),
  `scripts/test-macos-ui.sh` (216 shell-проверок + 129 NativeThemeSelfTest +
  185 AppBridgeSelfTest), `scripts/test-macos-remote.sh`, `verify-macos-bundle.sh`
  (ожидает `0.6.0`), `scripts/build-macos.sh` (`VERSION=0.6.0`).
- `macos/Info.plist` / `macos/project.yml`: версия `0.6.0`, build `6`.

### Удалено

- `macos/Sources/BYOKDock/AppHeaderView.swift`, `SettingsView.swift`,
  `NativeControls.swift`, `RemoteSettingsView.swift`, `RemoteStatusBadge.swift`.
- Нативные экраны пароля/ошибок/журнала (`RootView`), команда «Настройки…».

## v0.5.0

**Удалённый сервер BYOK Dock по OpenSSH (macOS-приложение).** Режим
«Локальный / Удалённый»: активен один сервер; локальный останавливается при
переходе в удалённый и запускается при возврате. Системный `/usr/bin/ssh` с
`BatchMode=yes`, `ConnectTimeout=10`, `ServerAliveInterval=30`,
`StrictHostKeyChecking=yes`; `sshpass` не используется, проверка known_hosts не
отключается. Один профиль (alias из `~/.ssh/config` или ручные
host/port/user/identityFile), `remotePort` 8787, команда/путь `byokdock`,
локальный порт туннеля (0 = авто); хранение в `UserDefaults` без паролей SSH и
ключей. Проверка remote `/health` → только туннель; иначе запуск
`serve --password-stdin` в фоне (`read` из stdin ssh → `printf | nohup`), пароль
не пишется в argv/файлы/логи; health-ожидание до 20 с. Туннель
`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`, WKWebView открывает UI через
loopback-туннель. Пароль удалённого vault — Keychain отдельным item по профилю,
«Забыть пароль». Остановка только процесса, запущенного приложением (PID +
проверка `byokdock`, подтверждение). Визуал v0.4 сохранён (единая панель,
traffic lights, темы); в шапке/настройках — переключатель режима, SSH-бейдж,
статусы и форма профиля. Встроенный сервер не менялся (`0.3.0`, 78 Node-тестов
без изменений). Сборка `macos/build/BYOK Dock.app` (144 МБ, `0.5.0`) — без
установки в `/Applications` и без запуска приложения. Полный отчёт:
[docs/v0.5.0.md](docs/v0.5.0.md).

### Добавлено

- `RemoteProfile.swift`: `ServerMode`, `RemoteProfile` (alias/manual, remotePort,
  command, localPort), `RemoteProfileStore` (JSON в `UserDefaults`), аккаунт
  Keychain по профилю.
- `SSHCommandBuilder.swift`: чистые функции argv для проверки/запуска/остановки/
  туннеля, валидация полей, shell-экранирование remote command (`bash -lc`),
  скрипты запуска (`serve --password-stdin`, `nohup`, stdin-пароль) и остановки
  (только PID byokdock), классификация ошибок SSH (known_hosts, изменённый host
  key, ssh-agent, таймаут, refused, DNS).
- `RemoteServerController.swift`: `@MainActor ObservableObject` — состояния
  `disconnected/needsPassword/checking/startingRemote/tunneling/connected/error`,
  `checkRemote`, `connect`, `connectUsingSavedPassword`, `submitPassword`,
  `disconnect`, `stopRemoteServer`, `restartTunnel`, `startOnLaunch`,
  `forgetPassword`; `SSHCommandRunner` с таймаутом; health-проверка через
  туннель; выбор свободного loopback-порта; журнал без паролей.
- `RemoteSettingsView.swift`: форма профиля SSH, проверка, статус, подключение,
  остановка с подтверждением, пароль удалённого vault и Keychain, предупреждения.
- `RemoteStatusBadge.swift`: переключатель «Локальный / Удалённый» и SSH-бейдж.
- `macos/Tests/RemoteSelfTest.swift` и `scripts/test-macos-remote.sh`: 192
  Swift-проверки с фейковым `ssh` + 66 структурных проверок.
- `docs/v0.5.0.md`.

### Изменено

- `AppSettings.swift`: `mode` (`server.mode`) и `remoteProfile` (`remote.profile`)
  в `UserDefaults`; локальный порт/LAN не изменились.
- `ServerController.swift`: запрет запуска локального сервера в удалённом режиме
  (`guard isLocalMode`), локальная логика/Keychain/порт/LAN сохранены.
- `AppState.swift`, `AppDelegate.swift`: `switchMode`, автозапуск активного
  режима, остановка туннеля при полном выходе/выключении Mac, настройки с
  удалённым разделом.
- `RootView.swift`, `AppHeaderView.swift`, `SettingsView.swift`: удалённые
  заглушки/карточка пароля/статусы, переключатель режима, раздел «Активный
  сервер», предупреждения о LAN/порте в удалённом режиме.
- `MenuBarController.swift`: переключение режима и действия активного сервера.
- Версия: `Info.plist`, `project.yml` (`0.5.0`, build `5`), `build-macos.sh`,
  `verify-macos-bundle.sh`, `test-macos-ui.sh`; fallback версии в настройках.
- Документация: `README.md`, `macos/README.md`, `docs/security.md`,
  `CHANGELOG.md`.

### Проверено

- `scripts/test-macos-remote.sh` — PASS (66 структурных + 192 Swift-проверки,
  фейковый ssh, временные каталоги; реальный SSH/Keychain не использовались).
- `scripts/test-macos-ui.sh` — PASS (129 Swift-проверок + 59 проверок скрипта).
- `npm test` — 78/78 PASS; `npm run check` — OK.
- `xcodebuild Release` — `** BUILD SUCCEEDED **`.
- `scripts/build-macos.sh` (`BYOKDOCK_SKIP_INSTALL=1`) — 44/44 PASS,
  `macos/build/BYOK Dock.app` версии `0.5.0` (144 МБ, ad-hoc).

### Не выполнялось

- Реальный SSH-хост, реальные ключи/`~/.ssh/config`/`known_hosts`, реальный
  запуск `nohup serve --password-stdin` на удалённом устройстве, реальный
  Keychain, запуск GUI и WKWebView через туннель — только ручной этап.
- Установка в `/Applications`, `versions/v0.5.0/`, коммит/тег/GitHub Release.

## v0.4.0

**Новый визуал macOS-приложения:** единая верхняя панель с нативными
`traffic lights`, стиль веб-UI, синхронизация темы и акцента, редизайн экрана
пароля/ошибок и настроек. Логика сервера, `ServerController`, `KeychainStore`,
порта, LAN, Hermes-sync и меню-бара не менялась; встроенный сервер остался
`0.3.0` (`package.json` и `src/config.mjs` прежние, 78 Node-тестов не менялись).
Сборка `macos/build/BYOK Dock.app` (143 МБ) выполнена без установки в
`/Applications` и без запуска приложения. Полный отчёт:
[docs/v0.4.0.md](docs/v0.4.0.md).

### Добавлено

- `NativeTheme.swift`: токены нейтральной тёмной/светлой палитры из
  `public/ui.css`, пять акцентов (neutral/amber/blue/mint/violet), разбор
  CSS-цветов (`#rgb`, `#rrggbb`, `rgb()`, `rgba()`), проверка контраста,
  геометрия оболочки (`headerHeight = 54`, `trafficLightReserve = 84`) и
  спецификация JS-моста (`ThemeBridgeSpec`: `byokdock_theme`, `byokdock_accent`,
  `byokTheme`, список CSS-переменных, пользовательский скрипт).
- `ThemeSync.swift`: `ObservableObject` с текущей `NativeTheme`, синхронизация
  через `WKScriptMessageHandler`, сохранение последней темы/акцента в
  `UserDefaults`, системная тема до загрузки UI и реакция на
  `AppleInterfaceThemeChangedNotification`.
- `AppHeaderView.swift`: одна панель 54 pt вместо `ToolbarView` — резерв 84 pt
  под нативные `traffic lights`, логотип-ключ и «BYOK Dock / local key dock»,
  статус с точкой, LAN-бейдж «LAN · без шифрования», компактные кнопки
  «Запустить/Остановить/Перезапустить/В браузере/Журнал/Настройки»;
  адаптация под ширину < 1120 pt (скрывается подпись статуса и текст LAN-бейджа).
- `NativeControls.swift`: кнопки (`primary/secondary/ghost/danger/dangerGhost`),
  переключатель, поле ввода с акцентным фокусом, callout-предупреждения,
  карточки разделов и векторный логотип в стиле веб-UI; без системных серых
  кнопок и `roundedBorder`-полей.
- `WindowDragView` в `WindowAccessor.swift` — перетаскивание окна за свободную
  часть верхней панели; `window.isMovableByWindowBackground = true`.
- `macos/Tests/NativeThemeSelfTest.swift` и `scripts/test-macos-ui.sh`:
  129 Swift-проверок палитр/акцентов/контраста/геометрии/JS-моста и 57
  структурных проверок исходников плюс компиляция/запуск self-теста (всего 59
  проверок скрипта; приложение не запускается).
- `docs/v0.4.0.md` — отчёт о версии.

### Изменено

- `BYOKDockApp`/`AppState`: `styleMask.insert(.fullSizeContentView)`,
  `titleVisibility = .hidden`, `titlebarAppearsTransparent = true`,
  `titlebarSeparatorStyle = .none`, `toolbar = nil`; окно настроек получило тот
  же скрытый titlebar и полноразмерный контент; тема применяется к обоим окнам
  (`NSAppearance`, `backgroundColor`).
- `RootView.swift`: `AppHeaderView` + `WKWebView` под панелью; экран пароля,
  ошибок, остановки и запуска — карточки в стиле веб-UI с мягким акцентным
  свечением; журнал (`LogSheet`) переведён на токены темы.
- `WebView.swift`: `WKUserScript` на `.atDocumentEnd`, `ThemeMessageHandler`
  (`byokTheme`), повторный запрос темы в `didFinish`, фон `WKWebView` под цвет
  темы; ограничения навигации не менялись.
- `SettingsView.swift`: карточки, кастомный переключатель, поля и кнопки в стиле
  веб-UI; тексты и логика порта/LAN/Keychain/«О приложении» сохранены.
- `View`/`RootView`/`SettingsView` используют общий `EnvironmentValues.nativeTheme`;
  `ToolbarView.swift` удалён.
- Версия macOS-приложения: `project.yml` (`0.4.0`, build `4`), `Info.plist`
  (`0.4.0`, build `4`), fallback версии в настройках, `scripts/build-macos.sh`
  (`VERSION=0.4.0`), `scripts/verify-macos-bundle.sh` (ожидает `0.4.0`).
- Документация: `README.md`, `macos/README.md`, `CHANGELOG.md`, новый
  `docs/v0.4.0.md`.

### Проверено

- `xcodebuild Release` — `** BUILD SUCCEEDED **`, предупреждений Swift нет.
- `scripts/verify-macos-bundle.sh` — 44/44 PASS для
  `macos/build/BYOK Dock.app` (`0.4.0`, ad-hoc подпись, ресурсы, ATS, встроенный
  Node, совпадение файлов с проектом).
- `npm test` — 78/78 PASS; `npm run check` — OK (сервер не менялся).
- `scripts/test-macos-ui.sh` — PASS (129 Swift-проверок + 59 проверок скрипта).

### Не выполнялось

- Установка в `/Applications`: собрано в `macos/build/BYOK Dock.app`; старая
  v0.3.0 в `/Applications` (PID 54528) не трогалась.
- Запуск приложения, GUI-проверка окна/панели/тем/настроек, Keychain и LAN —
  по отдельной команде пользователя.

---

## v0.3.0

**Этапы A–D плана v0.3.0: серверные флаги для GUI, нативное macOS-приложение,
упаковка и установка `.app`.** Сборка, ad-hoc подпись, 44 проверки бандла и
установка в `/Applications/BYOK Dock.app` выполнены. Приложение при этом **не
запускалось**, Keychain не использовался, реальные `~/.hermes/config.yaml` и
`~/.config/byokdock` не затрагивались; ручной GUI-этап E — по отдельной команде.
Полный отчёт: [docs/v0.3.0.md](docs/v0.3.0.md), сборка: [macos/README.md](macos/README.md).

### Добавлено

- `serve --password-stdin`: чтение одной строки пароля из stdin (без эха, логов
  и argv); в TTY без флага — прежний скрытый ввод.
- `serve --lan`: явный доступ в локальной сети (`0.0.0.0:<port>`, HTTP без
  шифрования, предупреждение в stderr, доступ по ключу хаба). По умолчанию —
  только `127.0.0.1`; `--host` не поддерживается.
- Строка готовности в stdout `BYOK Dock 0.3.0 слушает http://<host>:<port>`,
  корректная остановка по `SIGTERM`/`SIGINT`, понятная ошибка занятого порта.
- `hermes-sync --port N` и использование фактического порта сервера в
  `/api/hermes/sync`; без `--port` — 8787, как раньше.
- **macOS-приложение** (`macos/`): SwiftUI-окно + `WKWebView` с веб-UI v0.2 +
  встроенный Node-сервер (не Electron).
  - автозапуск сервера при открытии приложения, статус и кнопки
    «Запустить / Остановить / Перезапустить», «В браузере», «Журнал»;
  - `KeychainStore`: пароль хранилища в Keychain macOS
    (`ru.byokdock.app` / `vault-password`), сохранение после успешного запуска,
    авто-разблокировка, повторный запрос при ошибке, «Забыть пароль»;
  - `MenuBarController`: постоянная иконка в строке меню, меню «Открыть BYOK
    Dock», статус, старт/стоп/перезапуск, «Настройки…», «Выйти полностью»;
  - жизненный цикл: закрытие окна и ⌘Q скрывают окно, сервер и иконка остаются;
    полный выход — только «Выйти полностью» (остановка сервера → `NSApp.terminate`);
  - single instance (`LSMultipleInstancesProhibited` + проверка в AppDelegate),
    повторный запуск показывает окно;
  - настройки: порт (8787 по умолчанию, предупреждение о повторном Hermes-sync),
    LAN (выключен по умолчанию, большое предупреждение о нешифрованном трафике),
    Keychain, «О приложении»;
  - `WKWebView` только для `http://127.0.0.1:<port>/`, внешние ссылки и окна
    заблокированы; ATS — только `NSAllowsLocalNetworking` и исключения
    `localhost`/`127.0.0.1`, без `NSAllowsArbitraryLoads`;
  - бандл: `Contents/Resources/node` (официальный Node v26.13.0 arm64),
    `app/bin`, `app/src`, `app/public`, `app/package.json` (без `node_modules`),
    `AppIcon.icns`, лицензия Node; `BYOKDock.entitlements` — без App Sandbox;
  - ad-hoc подпись (`Signature=adhoc`), вложенный Node сохраняет официальную
    подпись Node.js Foundation; Info.plist: bundle id `ru.byokdock.app`,
    display name `BYOK Dock`, версия `0.3.0`.
- Иконка приложения (`Resources/AppIcon.icns`) и генератор
  `scripts/make-macos-icon.swift`.
- Скрипты: `scripts/stage-runtime.sh` (официальный Node tar с проверкой SHA-256
  и `otool -L`, копирование файлов сервера), `scripts/build-macos.sh`
  (staging → xcodegen → xcodebuild Release → ad-hoc codesign → проверки →
  `/Applications/BYOK Dock.app` с бэкапом старой копии),
  `scripts/verify-macos-bundle.sh` (44 проверки бандла без запуска).
- Тесты `test/serve.test.mjs` (`--password-stdin`, `--port`/`--lan`, SIGTERM,
  занятый порт, `hermes-sync --port`); всего 78 тестов.
- Документация: `macos/README.md`, `docs/v0.3.0.md`, раздел о v0.3.0 в
  `docs/security.md`, обновлены `README.md` и `.gitignore`.

### Изменено

- `package.json`, `src/config.mjs` (`VERSION`), `Info.plist` — `0.3.0`.
- `byokdock serve` печатает фактический порт после `listen` (для диагностики и
  GUI); обработчики `SIGTERM`/`SIGINT` ставятся до строки готовности.

### Проверено

- `npm test` — 78/78 PASS; `npm run check` — OK.
- `xcodebuild Release` — `** BUILD SUCCEEDED **`, 0 предупреждений Swift.
- `verify-macos-bundle.sh` — 44/44 PASS для `macos/build/BYOK Dock.app` и
  `/Applications/BYOK Dock.app` (`plutil`, `codesign --verify --deep --strict`,
  ad-hoc, `otool -L` только системные dylib, ATS, ресурсы, отсутствие
  `node_modules`, совпадение файлов с проектом, запуск встроенного Node в
  `env -i`, `node --check`).
- 27 самотестов `ServerConfig` и 16 smoke-проверок встроенного Node/файлов
  бандла на временном `BYOKDOCK_HOME` и эфемерном порту — PASS (пароль не в
  argv/выводе, `/health`, веб-UI, SIGTERM, ошибки пароля/порта/хранилища).
- **Не проверено (этап E):** запуск GUI, окно/WKWebView, Keychain, меню-бар,
  ⌘Q/закрытие/полный выход, LAN на реальном интерфейсе.

## v0.2.0

Этапы A–D плана v0.2.0: runtime/CRUD провайдеров, режимы моделей, `/p/<alias>`,
`/api/*`, Hermes-sync и локальный веб-интерфейс. Релизные артефакты (этап E) —
отдельно.

### Добавлено

- `src/runtime.mjs`: горячее добавление/удаление провайдеров без перезапуска
  `serve`; атомарная запись `vault.enc` + `config.json` с откатом файлов и
  памяти при ошибке; список провайдеров только с маской ключа; подхват
  изменений от CLI при запущенном `serve`.
- `src/models.mjs`: каталог моделей, `modelDisplayMode` `plain`/`prefix`
  (`[alias] Название`), человеческие названия из `name` ответа `/models` или
  из ID, различитель ` (2)` для дубликатов.
- `/v1/chat/completions` принимает `alias/model` и `[alias] Название` в обоих
  режимах; `alias/model` работает всегда.
- Маршруты `/p/<alias>/v1/models` и `/p/<alias>/v1/chat/completions`: чистые
  upstream-ID, force-alias, та же авторизация ключом хаба.
- HTTP API `/api/*` (Bearer ключ хаба): `summary`, `providers` GET/POST,
  `providers/:alias` DELETE, `models`, `settings` GET/POST, `hermes/preview`,
  `hermes/sync`. Полные ключи в ответы не попадают.
- `src/hermes-sync.mjs` и `byokdock hermes-sync [--prune]`: провайдеры
  `byok-dock-<alias>` с `name: BYOK Dock — <alias>`, `base_url`
  `http://127.0.0.1:8787/p/<alias>/v1`, `key_env: BYOKDOCK_HUB_KEY`; ключ
  хаба в `$HERMES_HOME/.env`; бэкап `config.yaml.bak-YYYYMMDD-HHMMSS`;
  сохранение чужих провайдеров и старого `byok-dock`; идемпотентность;
  `--prune`; при отсутствии/нестандартном Hermes — ошибка с готовым фрагментом
  и без изменения файлов.
- **Веб-интерфейс v0.2.0** (`public/index.html`, `public/ui.css`,
  `public/ui.js`): статика `/`, `/ui.css`, `/ui.js` без авторизации и только
  по белому списку файлов (CSP, `nosniff`, `Referrer-Policy`); вход по ключу
  хаба с проверкой через `/api/summary`, хранение только в `sessionStorage`,
  выход; разделы «Обзор», «Провайдеры» (drawer добавления, удаление с
  подтверждением), «Модели» (переключатель `plain`/`prefix`, поиск),
  «Hermes» (статус, предпросмотр, синхронизация с подтверждением, ключ хаба
  маской/копированием), «Настройки»; темы светлая/тёмная/системная, пять
  акцентов, выбор в `localStorage`; карточка первого запуска; без CDN и
  внешних запросов.
- Тесты: `test/runtime.test.mjs`, `test/models.test.mjs`,
  `test/provider-routes.test.mjs`, `test/hermes-sync.test.mjs`,
  `test/ui.test.mjs` — всего 69 тестов (39 прежних + 25 backend + 5 UI).
- `docs/v0.2.0.md`: состав backend и UI, API, безопасность и ограничения.

### Изменено

- Версия `0.2.0` (`package.json`, `src/config.mjs`); в новый `config.json`
  пишется `modelDisplayMode: "plain"`.
- `provider add/remove` из CLI используют общий runtime (та же атомарная
  запись с откатом).
- `docs/security.md`: разделы про `/api/*`, маски ключей, hermes-sync и UI
  (`sessionStorage`, CSP, статика без секретов).

## Unreleased

- `live-check.mjs` — одна команда для живой проверки BYOK Dock на реальном
  провайдере: сама поднимает шлюз на localhost, проверяет `/health`, `/v1/models`,
  обычный ответ и SSE, затем останавливает шлюз. Секреты вводятся скрыто.
  Лимит ответа увеличен до 512 токенов; если `content` пустой, проверка
  принимает `reasoning_content` (reasoning-модели вроде DeepSeek V4.1 Flash).
- `README.md`: раздел «Быстрая живая проверка».

## v0.1.0 — первый локальный шлюз

23.12.2026

Первый рабочий прототип BYOK Dock: CLI + локальный OpenAI-совместимый
HTTP-шлюз + шифрованное хранилище ключей.

### Добавлено

- CLI `byokdock` (ESM, Node.js 22+, без runtime-зависимостей):
  - `init` — каталог `0700`, `config.json`/`vault.enc` `0600`, скрытый ввод
    парольной фразы дважды, показ ключа хаба `byokdock_...` один раз;
  - `provider add <alias> --base-url <url> [--models m1,m2]` — скрытый ввод
    ключа провайдера, шифрование в vault;
  - `provider list` — alias, baseUrl, маска ключа, модели;
  - `provider remove <alias>` — удаление записи и ключа;
  - `key reset` — новый ключ хаба (старый перестаёт работать);
  - `serve [--port 8787]` — сервер только на `127.0.0.1`.
- Vault: scrypt (salt 16 байт, параметры в файле) + AES-256-GCM (nonce 12 байт,
  tag 16 байт, AAD с версией/назначением). Ошибка расшифровки/подмена не
  перезаписывает файл.
- Ключ хаба: CSPRNG 32 байта с префиксом `byokdock_`; в `config.json` только
  хеш + соль; проверка через `timingSafeEqual`.
- HTTP API: `GET /health`, `GET /v1/models`, `POST /v1/chat/completions`
  (обычный JSON и SSE-стрим), Bearer-авторизация для `/v1/*`.
- Маршрут `alias/model` с несколькими alias; модель передаётся upstream как
  остаток после первого `/`.
- Ошибки `400/401/404/405/413/502/504`, лимит тела 2 МБ, таймаут upstream 120 с,
  таймаут `/models` 5 с, отмена upstream при обрыве клиента.
- Безопасные логи: метод, путь, статус, время, alias, модель; без заголовков,
  тел, промптов и ключей.
- Тесты `node:test` на мок-провайдере и временном `BYOKDOCK_HOME`: vault, auth,
  proxy (включая SSE, таймауты, отмену и проверку логов), e2e (init → add →
  serve → перезапуск → reset → remove).
- Документация: `README.md`, `docs/v0.1.0.md`, `docs/security.md`, `LICENSE` (MIT).

### Известные ограничения

- Нет UI, нативных адаптеров Anthropic/Gemini, эмбеддингов, изображений/аудио,
  Responses API, Docker/сервисов, аккаунтов, синхронизации, хостинга и npm.
- Нет fallback/ротации/лимитов/статистики расходов.
- OpenCode Go не поддерживается: требуется отдельная поддержка его заголовков.
- `provider add`/`provider remove` применяются после перезапуска `serve`;
  `key reset` действует сразу.
- Автотесты не ходят в реальные API; живой провайдер проверяется вручную.
