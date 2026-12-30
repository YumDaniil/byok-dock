# Рабочая веб-версия BYOK Dock

Статический SPA-каркас для `work.byokdock.ru`. Фронтенд раздаётся с GitHub Pages по адресу `https://work.byokdock.ru`, а облачный API живёт на отдельном origin — `https://api.byokdock.ru/work-api`. Без сборщика, без внешних шрифтов, скриптов и CDN.

## Файлы

- `index.html` - разметка экранов загрузки, входа/регистрации и кабинета; подключает `./style.css` и `./app.js`.
- `style.css` - тёмная тема Quiet Dock с лаймовым акцентом `#d7ff73`, адаптивная вёрстка для desktop и mobile.
- `app.js` - проверка сессии по Bearer-токену, вход и регистрация, hash-маршрутизация разделов, команды, командные BYOK-ключи (список, создание, показ/копирование, отзыв).
- `favicon.svg` - иконка вкладки.
- `start.sh`, `start.command`, `start.bat` - файлы прежнего локального веб-режима; новая облачная сборка их не использует.

## Адреса и раздача

- Фронтенд: GitHub Pages на домене `work.byokdock.ru` (публикуется статика из папки `web/`). Файлы подключаются относительными путями: `./style.css`, `./app.js`, `./favicon.svg`.
- API: `https://api.byokdock.ru/work-api/*` (TLS на стороне API, отдельный origin).
- В `app.js` базовый адрес API выбирается по `location.hostname`:
  - на `work.byokdock.ru` (и любом поддомене `*.byokdock.ru`) — `https://api.byokdock.ru/work-api`;
  - на `localhost`, `127.0.0.1` и при открытии через `file:` — относительный `/work-api` (для локальных тестов и мока).
- Так как фронтенд и API находятся на разных origin, все запросы к `https://api.byokdock.ru/work-api` идут кросс-доменно. Бэкенд должен отвечать CORS-заголовками для origin `https://work.byokdock.ru`: `Access-Control-Allow-Origin: https://work.byokdock.ru`, `Access-Control-Allow-Headers: Authorization, Content-Type, Accept`, `Access-Control-Allow-Methods: GET, POST, OPTIONS` и обрабатывать preflight `OPTIONS` без cookie. Запросы отправляются с `credentials: 'omit'`, cookie не используются.
- Навигация в кабинете использует hash (`#/overview`, `#/teams` и другие), поэтому GitHub Pages не нужен fallback на `index.html` для клиентских маршрутов.
- Внешних шрифтов, скриптов и CDN нет; страница рассчитана на строгий CSP (`default-src 'self'`, при необходимости `connect-src 'self' https://api.byokdock.ru`).

## Что работает

- **Проверка сессии при старте:** токен читается из `sessionStorage` (ключ `byok_web_token`); если он есть, выполняется `GET /me` с `Authorization: Bearer <token>`. При 401 токен очищается и открывается экран входа; без токена сразу показывается вход; при сетевой ошибке - экран с кнопкой «Повторить».
- **Вход и регистрация:** вкладки «Вход» / «Регистрация», ник, пароль и подтверждение пароля; ошибки API показываются текстом. Сервер в ответе на login/register возвращает `token`; клиент сохраняет его в `sessionStorage` и состоянии, после чего вызывает `GET /me` и открывает кабинет.
- **Выход:** `POST /auth/logout` с `Authorization: Bearer <token>`, затем токен удаляется из состояния и `sessionStorage`, приложение возвращается на экран входа.
- **Кабинет:** шапка с ником аккаунта и кнопкой «Выйти»; меню из разделов «Обзор», «Команды», «API-ключи», «Аналитика», «Облачный шлюз», «Настройки». На узких экранах меню становится горизонтальной полосой.
- **Обзор:** приветствие, список команд и подсказка, что веб-версия управляет командными BYOK-ключами, а запросы выполняет онлайн-устройство команды.
- **Команды:**
  - список команд;
  - создание команды (`POST /teams`);
  - приглашение с показом кода и срока действия (`POST /teams/invite`), кнопка копирования;
  - вступление по коду (`POST /teams/join`);
  - выход из команды с подтверждением (`POST /teams/leave`);
  - обновление списка через `GET /teams` после действий и по кнопке «Обновить».
- **API-ключи, вкладка «Командные»:**
  - выбор команды из списка аккаунта; если команда одна, она выбрана сразу; если команд нет, показывается подсказка создать команду и ссылка в раздел «Команды»;
  - список ключей выбранной команды (`GET /teams/:teamId/keys?includeRevoked=1`): название, дата создания, кто создал (если сервер вернул `createdBy`), статус «Активен» / «Отозван»;
  - кнопки «Показать» и «Скопировать» у активного ключа: `POST /teams/:teamId/keys/:keyId/reveal`, секрет открывается в модальном окне с предупреждением, что он виден всем участникам команды, и кнопкой копирования;
  - «Создать командный ключ» (только владелец): название, `POST /teams/:teamId/keys`, показ `secretKey` при создании с кнопкой копирования, затем обновление списка;
  - «Отозвать» (только владелец): подтверждение, `POST /teams/:teamId/keys/:keyId/revoke`, обновление списка;
  - для участника без роли владельца форма создания и кнопки отзыва скрыты, показ и копирование доступны;
  - Escape, кнопка «Закрыть», переход в другой раздел и выход из аккаунта закрывают окно секрета и очищают его содержимое.
- **Настройки:** ник аккаунта, выход из аккаунта и заметка о будущих настройках безопасности.

Вкладок «Личные» и «Личные в командах» в веб-версии нет: в разделе «API-ключи» доступна только вкладка «Командные».

## Что пока заглушки

Карточки «Раздел в разработке» без выдуманных данных:

- **Аналитика:** будущие запросы, расходы и лимиты команд.
- **Облачный шлюз:** будущие статус шлюза, подтверждение новых клиентов и журнал аудита. В карточке честно указано, что статус и подключённые устройства появятся после подключения облачного шлюза к командным ключам.
- В разделе **Настройки** заглушкой остаётся карточка «Безопасность и сессии» (смена пароля, двухфакторная защита, активные сессии).

## Безопасность

- Аутентификация — Bearer-токен: `Authorization: Bearer <token>` в заголовке каждого защищённого запроса. Cookie и CSRF на клиенте больше не используются: нет чтения `document.cookie`, нет заголовка `X-CSRF-Token`, нет `credentials: 'same-origin'` (используется `credentials: 'omit'`).
- Токен сессии хранится в `sessionStorage` под ключом `byok_web_token` — только на время жизни вкладки. Он не пишется в `localStorage`, удаляется при выходе из аккаунта, при ответе 401 и автоматически очищается браузером при закрытии вкладки.
- При ответе 401 на защищённый запрос токен очищается, а приложение переводит пользователя на экран входа с сообщением об истёкшей сессии.
- Пароль очищается из формы после успешного входа и не сохраняется в браузере.
- Секреты командных ключей не пишутся в `localStorage` и `sessionStorage`, не попадают в URL и не логируются. Секрет приходит только в ответе на создание или на `POST .../reveal`, хранится в памяти вкладки, пока открыто модальное окно, и стирается из состояния и DOM при закрытии окна, смене команды, переходе в другой раздел и выходе из аккаунта.
- В списке ключей хранятся только метаданные: `label`, `createdAt`, `createdBy`, `revokedAt`.
- Пользовательский текст выводится только через `textContent` и `createElement`; `innerHTML` не используется.
- Личных и лично-командных ключей, vault, локального сервера и bridge-вызовов в веб-версии нет. Секрет командного ключа показывается только по явному действию пользователя (создание, «Показать», «Скопировать»).
- В приложении нет внешних URL, шрифтов и скриптов, кроме адреса API `https://api.byokdock.ru`.

## Контракт API

Базовый адрес в продакшене: `https://api.byokdock.ru/work-api`. Пути ниже указаны относительно него.

| Метод | Путь | Назначение |
| --- | --- | --- |
| POST | `/auth/register` | Регистрация: `{nick, password, passwordConfirm}` → `{ok, token, ...}` |
| POST | `/auth/login` | Вход: `{nick, password}` → `{ok, token, ...}` |
| POST | `/auth/logout` | Выход (с `Authorization: Bearer <token>`) |
| GET | `/me` | Аккаунт и команды |
| GET | `/teams` | Список команд |
| POST | `/teams` | Создать команду: `{name}` |
| POST | `/teams/invite` | Код приглашения: `{teamId}` |
| POST | `/teams/join` | Вступить по коду: `{code}` |
| POST | `/teams/leave` | Выйти из команды: `{teamId}` |
| GET | `/teams/:teamId/keys?includeRevoked=1` | Ключи команды, включая отозванные: `{ok, keys:[{id,label,createdBy,createdAt,revokedAt}]}` |
| POST | `/teams/:teamId/keys` | Создать ключ (только владелец): `{label}` (1–60 символов) → `201 {ok, key, secretKey}` |
| POST | `/teams/:teamId/keys/:keyId/reveal` | Показать секрет (любой участник): `{ok, secretKey}` |
| POST | `/teams/:teamId/keys/:keyId/revoke` | Отозвать ключ (только владелец): `{ok, key}` |

Все запросы отправляются с `Accept: application/json`; при наличии тела — с `Content-Type: application/json`; при наличии токена — с `Authorization: Bearer <token>` и `credentials: 'omit'`. Ответы с ошибкой читаются как `{error: {message, code}}`.

Для отображения используются `account.nick`, `team.name` и идентификатор команды из `team.id` (поддерживается также `teamId`). Если сервер возвращает `team.role`, владелец видит метку «Владелец» и кнопку «Пригласить», участник видит кнопку «Покинуть»; без поля `role` показываются оба действия. В командных ключах `team.role === 'owner'` включает форму создания и кнопку «Отозвать»; участник видит список, «Показать» и «Скопировать». Для ключей поддерживаются `id`/`keyId`; если `revokedAt` не пустой, ключ считается отозванным. `teamId` и `keyId` в путях кодируются через `encodeURIComponent`.

## Проверка через https://work.byokdock.ru

1. Открыть `https://work.byokdock.ru` (GitHub Pages).
2. В DevTools -> Network:
   - на старте без токена запрос к API не уходит, сразу открывается экран входа;
   - `POST https://api.byokdock.ru/work-api/auth/login` уходит с `Content-Type: application/json`, без cookie, а в ответе приходит `token`; после входа токен лежит в `sessionStorage['byok_web_token']`;
   - `GET https://api.byokdock.ru/work-api/me` уходит с `Authorization: Bearer <token>` и возвращает 200, в шапке появляется ник;
   - в разделе «Команды» `GET .../work-api/teams` обновляет список; создание, приглашение, вступление и выход отправляют POST с Bearer-токеном;
   - в разделе «API-ключи» открыта вкладка «Командные»: при входе уходит `GET .../teams/:teamId/keys`; создание ключа отправляет `POST .../keys` с `{label}`, после ответа показывается окно с `secretKey` и кнопкой копирования, затем список обновляется;
   - «Показать» и «Скопировать» отправляют `POST .../keys/:keyId/reveal` и открывают окно секрета с предупреждением; Escape и «Закрыть» очищают окно (в DOM `#secret-value` пуст, в `localStorage`/`sessionStorage` секрета нет);
   - «Отозвать» показывает подтверждение и отправляет `POST .../keys/:keyId/revoke`; после обновления у ключа статус «Отозван» и нет кнопок действий;
   - участник команды не видит форму создания и кнопку «Отозвать»;
   - в запросах нет заголовка `X-CSRF-Token` и заголовка `Cookie`; preflight `OPTIONS` к `api.byokdock.ru` отвечает 204/200 с CORS-заголовками.
3. Проверка через curl. Задайте адрес API в переменной `BASE`:
   ```sh
   BASE="https://api.byokdock.ru/work-api"

   # Вход: сервер возвращает token в JSON.
   LOGIN=$(curl -sS -X POST "$BASE/auth/login" \
     -H 'Content-Type: application/json' \
     -H 'Accept: application/json' \
     -d '{"nick":"demo","password":"demo-password"}')
   echo "$LOGIN"

   TOKEN=$(printf '%s' "$LOGIN" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{process.stdout.write(String(JSON.parse(s).token||''))}catch(e){}})")

   curl -i "$BASE/me" -H "Authorization: Bearer $TOKEN"

   curl -i -X POST "$BASE/teams" \
     -H 'Content-Type: application/json' \
     -H "Authorization: Bearer $TOKEN" \
     -d '{"name":"Demo"}'

   # Командные ключи (TEAM_ID и KEY_ID подставьте из ответов выше).
   TEAM_ID="..."
   KEY_ID="..."

   curl -i "$BASE/teams/$TEAM_ID/keys" -H "Authorization: Bearer $TOKEN"

   curl -i -X POST "$BASE/teams/$TEAM_ID/keys" \
     -H 'Content-Type: application/json' \
     -H "Authorization: Bearer $TOKEN" \
     -d '{"label":"Основной ключ"}'

   curl -i -X POST "$BASE/teams/$TEAM_ID/keys/$KEY_ID/reveal" \
     -H 'Content-Type: application/json' \
     -H "Authorization: Bearer $TOKEN" \
     -d '{}'

   curl -i -X POST "$BASE/teams/$TEAM_ID/keys/$KEY_ID/revoke" \
     -H 'Content-Type: application/json' \
     -H "Authorization: Bearer $TOKEN" \
     -d '{}'
   ```
4. После ответа 401 на любой защищённый запрос токен удаляется из `sessionStorage`, а приложение без перезагрузки показывает экран входа; после `POST /auth/logout` приложение возвращается на вкладку «Вход», а `sessionStorage['byok_web_token']` пуст.
5. Локальная проверка: открыть `web/index.html` через локальный сервер на `localhost` (или `file:`) — клиент ходит на относительный `/work-api`; для GitHub Pages используется `https://api.byokdock.ru/work-api`.
