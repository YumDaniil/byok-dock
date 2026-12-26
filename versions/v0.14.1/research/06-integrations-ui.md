# 06 — Интеграции: IDE-расширения, чат-клиенты и GUI

**Дата проверки:** 25.12.2026  
**Статус:** только исследование; код, конфиги и сам BYOK Dock не менялись.  
**Объект:** BYOK Dock v0.6.0 — локальный OpenAI-совместимый шлюз.  
**Базовые значения:** основной endpoint `http://127.0.0.1:8787/v1`; отдельный провайдер — `http://127.0.0.1:8787/p/<alias>/v1`; ключ хаба — `byokdock_...`; имя модели — `alias/model`.

**Типы интеграции:**
- **auto** — приложение читает обычный файл настроек; можно записать endpoint, ключ и модель с бэкапом существующего файла.
- **copy** — кастомный endpoint поддерживается, но настройка только через UI, БД или закрытое хранилище; пользователь копирует поля вручную.
- **adapter** — нужен промежуточный прокси или публичный URL.
- **no** — локальный OpenAI-совместимый endpoint не поддерживается.

**Метод:** официальная документация и исходники на 25.12.2026; GUI-приложения не запускались. Поэтому «auto» ниже — техническая возможность, а не проверенная реализация. Где схема файла не описана официально, это помечено.

## Итог

| Сервис | Custom OpenAI-compatible URL | Тип | Куда смотреть / что заполнять |
|---|---|---|---|
| Cline | да | **auto** | `~/.cline/data/settings/providers.json` |
| Roo Code | да | **auto** | `roo-code-settings.json` + `roo-cline.autoImportSettingsPath` |
| Kilo Code | да | **auto** | `~/.config/kilo/kilo.jsonc` |
| Continue | да | **auto** | `~/.continue/config.yaml` |
| Open WebUI | да | **copy** | Admin → Settings → Connections; env `OPENAI_API_BASE_URL` |
| LibreChat | да | **auto** | `librechat.yaml` + `.env` |
| LobeChat | да | **copy** | UI OpenAI provider; env `OPENAI_PROXY_URL` |
| Msty | да | **copy** | Settings → Model Providers → OpenAI-compatible |
| Jan | да | **copy** | Settings → Model Providers → Add Provider |
| Chatbox / Cherry Studio | да | **copy** | Settings → Model Provider → Add Provider / Add Custom Provider |

**Быстрый вывод:** для вкладки «Интеграции» в первую очередь годятся 5 сервисов с реальным файловым autoconfig: **Cline, Roo Code, Kilo Code, Continue, LibreChat**. Остальные — карточки «copy» с готовыми полями. Cursor (с 30.11.2026 — Grok Build) для локального шлюза не подходит: его BYOK-запросы идут через backend Grok Build и не могут достучаться до `127.0.0.1` (кратко — в конце).

---

## 1. Cline — `auto`

- **Custom URL:** да, провайдер **OpenAI Compatible**.
- **Поля:** API Provider → `OpenAI Compatible`; Base URL; API Key; Model ID; дополнительно Model Configuration (max output, context window, image support, computer use, цены).
- **Файл:** `~/.cline/data/settings/providers.json` — общий для VS Code-расширения, CLI и SDK. Каталог меняется через `CLINE_DIR` / `CLINE_DATA_DIR`.
- **Схема (не официальная документация, а issue/код Cline):**

```json
{
  "version": 1,
  "lastUsedProvider": "openai-compatible",
  "modes": {},
  "providers": {
    "openai-compatible": {
      "settings": {
        "provider": "openai-compatible",
        "apiKey": "byokdock_...",
        "model": "alias/model",
        "baseUrl": "http://127.0.0.1:8787/v1"
      },
      "updatedAt": "2026-12-25T00:00:00.000Z",
      "tokenSource": "manual"
    }
  }
}
```

- **Auto:** да — аккуратно слить запись `providers["openai-compatible"]` и `lastUsedProvider`, сделав бэкап `providers.json`, при закрытом Cline; затем перезапуск. Поля `settings` и `tokenSource/updatedAt` подтверждены issue и SDK-типами, но не пошаговой официальной инструкцией; перед внедрением сверить с установленной версией. В issue #15327 описан баг UI, из-за которого ручная правка файла была рекомендуемым обходом.
- **Ограничения:** Cline — агент, поэтому модель должна поддерживать tool calling; ключ лежит в `providers.json` открытым текстом. Не перезаписывать другие provider-записи и не менять `version`.

Источники (25.12.2026): [OpenAI Compatible](https://docs.cline.bot/provider-config/openai-compatible), [Config / где лежит providers.json](https://docs.cline.bot/getting-started/config), [issue #15327](https://github.com/cline/cline/issues/15327), [issue #15284](https://github.com/cline/cline/issues/15284).

## 2. Roo Code — `auto`

- **Custom URL:** да, API Provider → **OpenAI Compatible**.
- **Поля:** API Provider `OpenAI Compatible`; Base URL; API Key; Model ID; Model Configuration (max output tokens, context window, image support, computer use, input/output price).
- **Внутренние ключи:** в профиле Roo это `apiProvider: "openai"`, `openAiBaseUrl`, `openAiApiKey`, `openAiModelId`, `openAiCustomModelInfo`.
- **Штатный autoconfig:** Import/Export настроек (`roo-code-settings.json`) и автоматический импорт при старте VS Code через настройку `roo-cline.autoImportSettingsPath` (абсолютный путь, `~/...` или путь относительно home). Импорт **сливает** профили: добавляет новые и обновляет существующие, не удаляя отсутствующие в файле. API-ключи в экспорте — открытым текстом.
- **Минимальная форма файла (собрана по исходникам Roo-Code):**

```json
{
  "providerProfiles": {
    "currentApiConfigName": "BYOK Dock",
    "apiConfigs": {
      "BYOK Dock": {
        "id": "byok-dock",
        "apiProvider": "openai",
        "openAiBaseUrl": "http://127.0.0.1:8787/v1",
        "openAiApiKey": "byokdock_...",
        "openAiModelId": "alias/model",
        "openAiCustomModelInfo": {
          "contextWindow": 128000,
          "maxTokens": 8192,
          "supportsImages": false,
          "supportsComputerUse": false
        }
      }
    },
    "modeApiConfigs": { "code": "BYOK Dock" }
  }
}
```

- **Auto:** да — записать JSON в постоянное место, сделать бэкап `settings.json` VS Code и файла, добавить `"roo-cline.autoImportSettingsPath": "~/.../byokdock-roo.json"`; перезапустить VS Code. Альтернатива без правки settings — кнопка Import в настройках Roo. Автоимпорт выполняется на каждом старте и не блокирует запуск при ошибке файла.
- **Ограничения:** **нативный tool calling — единственный поддерживаемый протокол**; модель обязана поддерживать OpenAI-совместимый function calling. Схема `providerProfiles` в официальном руководстве не расписана построчно — она взята из `ProviderSettingsManager.ts` / `provider-settings.ts`; `id` в схеме необязателен, но экспорт его включает.

Источники (25.12.2026): [OpenAI Compatible](https://docs.roocode.com/providers/openai-compatible), [Import/Export/autoImportSettingsPath](https://docs.roocode.com/features/settings-management), [API Configuration Profiles](https://roocodeinc.github.io/Roo-Code/features/api-configuration-profiles).

## 3. Kilo Code — `auto`

- **Custom URL:** да, через **Custom provider** → Provider API **OpenAI Compatible**.
- **Поля:** Provider ID, Display name, Provider API (`OpenAI Compatible`), Base URL, API key (необязателен, если авторизация через headers), Models (можно получить автоматически из `/v1/models`), Headers.
- **Файл:** глобальный `~/.config/kilo/kilo.jsonc`; проектный `kilo.jsonc` или `.kilo/kilo.jsonc`. JSONC читают CLI, VS Code и JetBrains. Экспорт/импорт из UI — `kilo-settings.json` (импорт попадает в draft, применяется только после Save; ручной сценарий).
- **Схема (официальная):**

```jsonc
{
  "model": "openai-compatible/alias-model",
  "provider": {
    "openai-compatible": {
      "options": {
        "apiKey": "byokdock_...",
        "baseURL": "http://127.0.0.1:8787/v1"
      },
      "models": {
        "alias-model": {
          "name": "BYOK Dock model",
          "limit": { "context": 128000, "output": 8192 }
        }
      }
    }
  }
}
```

- **Auto:** да — аккуратно слить провайдера и `model` в глобальный `kilo.jsonc`, сохранив JSONC-комментарии, с бэкапом; перезапуск/перезагрузка расширения. Это тот же файл, который Kilo сама редактирует через Settings UI и агента.
- **Ограничения:** Base URL указывать только до `/v1`; Kilo сама добавляет `/chat/completions`. Полный URL endpoint не поддерживается. Провайдер рассчитан на модели с tool calling. Не использовать для Azure GPT-5 (нужен native `azure`).

Источники (25.12.2026): [OpenAI-Compatible Providers](https://kilo.ai/docs/ai-providers/openai-compatible), [Settings / kilo.jsonc](https://kilo.ai/docs/getting-started/settings), [Custom Models](https://kilo.ai/docs/code-with-ai/agents/custom-models).

## 4. Continue — `auto`

- **Custom URL:** да, через `provider: openai` + `apiBase`.
- **Файл:** `~/.continue/config.yaml` (macOS/Linux); можно `--config`; дополнительные профили — `~/.continue/configs/*.yaml`, проектные — `.continue/configs/*.yaml`.
- **Поля модели:** `name`, `provider: openai`, `model`, `apiBase`, `apiKey`, `roles` (`chat`, `edit`, `apply`), при необходимости `capabilities: [tool_use]`.
- **Пример:**

```yaml
name: BYOK Dock
version: 1.0.0
schema: v1
models:
  - name: BYOK Dock (alias/model)
    provider: openai
    model: alias/model
    apiBase: http://127.0.0.1:8787/v1
    apiKey: byokdock_...
    roles: [chat, edit, apply]
    capabilities: [tool_use]
```

- **Auto:** да — добавить запись в массив `models` в `config.yaml` с бэкапом или положить отдельный профиль в `~/.continue/configs/` (тогда пользователь переключает его в UI). После записи проверить, что модель появилась в Continue; при необходимости перезапустить IDE.
- **Ограничения:** для имён вида `gpt-5`/o-series Continue по умолчанию может использовать `/responses`; BYOK Dock поддерживает `/chat/completions`, поэтому для таких моделей нужен `useResponsesApi: false`. Для агентных режимов нужна tool-capable модель. `apiKey` в YAML — открытым текстом, если не использовать секреты Continue/переменные.

Источники (25.12.2026): [OpenAI provider / API compatible](https://docs.continue.dev/customize/model-providers/top-level/openai), [Configuration / config.yaml](https://docs.continue.dev/customize/deep-dives/configuration), [config.yaml reference](https://docs.continue.dev/reference).

## 5. Open WebUI — `copy`

- **Custom URL:** да, **OpenAI-Compatible (Chat Completions)** connection.
- **Поля UI:** Admin → Settings → Connections → `+` → OpenAI-Compatible (Chat Completions): URL (`http://127.0.0.1:8787/v1`), API Key (`byokdock_...`), Model IDs allowlist (если автодетект `GET /models` не сработал).
- **Env:** `OPENAI_API_BASE_URL`, `OPENAI_API_KEY`; для нескольких подключений — `OPENAI_API_BASE_URLS` и `OPENAI_API_KEYS` (списки через `;`, сопоставляются по позиции). Это `ConfigVar`: на первом старте значение сохраняется в БД (`webui.db`, таблица `config`, ключи вида `openai.api_base_urls`), после чего сохранённое значение важнее env. Поздние правки env без `ENABLE_PERSISTENT_CONFIG=False` (или `RESET_CONFIG_ON_START=True`) не действуют.
- **Auto:** только частично и только для нового инстанса — заранее выставить env до первого запуска. Существующую установку безопаснее настраивать через UI или (не рекомендуется) SQL-правкой `webui.db`. Тип — **copy**.
- **Ограничения:** Open WebUI в Docker не видит `127.0.0.1` хоста — нужен `host.docker.internal:8787` и LAN-режим BYOK Dock. Кнопка Verify может ругаться на `/models`, но чат всё равно работать; модель должна поддерживать tools для function calling. Для имён, похожих на `gpt-5`/`o1`, Open WebUI меняет параметры запроса — учитывать при именовании alias.

Источники (25.12.2026): [OpenAI-Compatible guide](https://docs.openwebui.com/getting-started/quick-start/connect-a-provider/starting-with-openai-compatible/), [OpenAI Connections](https://docs.openwebui.com/features/openai), [Environment Variable Configuration](https://docs.openwebui.com/reference/env-configuration/).

## 6. LibreChat — `auto`

- **Custom URL:** да, custom endpoint в `librechat.yaml`.
- **Поля записи `endpoints.custom`:** `name`, `apiKey`, `baseURL`, `models.default`, `models.fetch: true`, `titleConvo`, `titleModel`, опционально `dropParams`, `modelDisplayLabel`, `headers`. Ключ можно хранить как `${BYOKDOCK_KEY}` в `.env` или literal.
- **Пример:**

```yaml
version: 1.3.19
endpoints:
  custom:
    - name: "BYOK Dock"
      apiKey: "${BYOKDOCK_KEY}"
      baseURL: "http://127.0.0.1:8787/v1"
      models:
        default: ["alias/model"]
        fetch: true
      titleConvo: true
      titleModel: "current_model"
      modelDisplayLabel: "BYOK Dock"
```

```dotenv
BYOKDOCK_KEY=byokdock_...
```

- **Auto:** да — аккуратно добавить endpoint в `librechat.yaml` и переменную в `.env`, сделав бэкапы; перезапустить LibreChat. Docker-установке нужен mount `librechat.yaml` в контейнер. Изменения YAML не применяются без рестарта.
- **Ограничения:** LibreChat сам дописывает `/chat/completions` к `baseURL` — давать URL до `/v1`. Незаполненная `${VAR}` не ломает отображение endpoint, но ошибка всплывёт при первом сообщении. В Docker `127.0.0.1` — это контейнер; нужен `host.docker.internal` и LAN-режим BYOK Dock. `titleModel` должен быть доступен через тот же endpoint.

Источники (25.12.2026): [Custom Endpoints](https://www.librechat.ai/docs/quick_start/custom_endpoints), [Custom Endpoint Object Structure](https://www.librechat.ai/docs/configuration/librechat_yaml/object_structure/custom_endpoint).

## 7. LobeChat (LobeHub) — `copy`

- **Custom URL:** да. В self-hosted задаётся `OPENAI_PROXY_URL`; в UI — Settings → AI Service Provider → OpenAI → API Key / Proxy URL.
- **Env:** `OPENAI_API_KEY`, `OPENAI_PROXY_URL` (default `https://api.openai.com/v1`), `OPENAI_MODEL_LIST` (управляет видимым списком моделей; `+model`, `-model`, `-all,+model`, `model=display`).
- **Auto:** для self-hosted web — да, через `.env`/окружение контейнера и рестарт; для desktop-клиента обычный файл настроек не документирован, настройка через UI → тип **copy** (для десктопа auto не подтверждён). В Docker `127.0.0.1` указывает на контейнер — нужен `host.docker.internal` и LAN-режим шлюза.
- **Ограничения:** список моделей не обязан автоопределяться — его контролирует `OPENAI_MODEL_LIST`; с `/v1` в proxy URL бывают разночтения (документация прямо предупреждает проверять суффикс). Это LobeChat/LobeHub; хранилище настроек desktop в docs не описано.

Источники (25.12.2026): [Model Providers env](https://lobehub.com/docs/self-hosting/environment-variables/model-provider).

## 8. Msty (Msty Studio 3.x) — `copy`

- **Custom URL:** да, тип провайдера **OpenAI-compatible**.
- **Поля:** Settings → Model Providers → Add Provider → выбрать OpenAI-compatible → inference endpoint (обычно заканчивается на `/v1`), API key; затем Fetch Models или Add Custom Model (ID модели), имя соединения, Save. Провайдеры привязаны к workspace; соединение можно копировать/синхронизировать в другие workspace.
- **Auto:** нет подтверждённого файла настроек или CLI. Данные workspace локальные, есть экспорт/бэкап, но схема для провайдеров в docs не описана — **copy**.
- **Ограничения:** часть типов провайдеров и опций требует платного **Aurum**; официальная страница говорит «some provider types and options require Aurum», но не перечисляет, относится ли это к OpenAI-compatible. Считать ограничение **неподтверждённым** до проверки в приложении. Модель должна поддерживать tools, если использовать агентные функции Msty.

Источники (25.12.2026): [Online Providers — Msty Studio 3.x](https://docs.msty.ai/studio/v3/managing-models/online-providers).

## 9. Jan — `copy`

- **Custom URL:** да, **OpenAI-compatible** custom provider.
- **Поля:** Settings → Model Providers → Add Provider → API format `OpenAI-compatible`; Provider name; Base URL (обязательно с `/v1`); API key (для локального сервера можно placeholder); Create. Jan сам запрашивает `{base_url}/models`; если не вышло — модели добавляются вручную. Capabilities (tools, vision, audio) у custom provider не определяются автоматически — включать вручную.
- **Auto:** для Desktop — нет подтверждённого файла провайдеров. Данные лежат в `~/Library/Application Support/Jan/data` (`store.json`, `settings.json`), но схема provider-записей не документирована; править её вслепую не стоит. Для **Jan Agent CLI** есть официальный autoconfig: `jan config set --provider ... --base-url ... --api-key ... --model ... --api-type openai` → `~/.jan/config.toml`. Desktop-провайдеры наследуются агентом, но обратной записи из CLI в Desktop нет, поэтому GUI-интеграция — **copy**.
- **Ограничения:** Base URL без `/v1` даёт 404; ключ обязателен даже для локального сервера (placeholder); capabilities вручную. `http://` разрешён только для localhost (BYOK Dock подходит).

Источники (25.12.2026): [Custom Endpoints](https://docs.jan.ai/desktop/remote-models/custom-endpoint), [Jan Data Folder](https://docs.jan.ai/desktop/data-folder), [Jan Agent Providers](https://docs.jan.ai/agent/providers).

## 10. Chatbox и Cherry Studio — `copy`

Оба desktop-клиента поддерживают произвольный OpenAI-совместимый endpoint, но настройка только через UI; файловый autoconfig в документации не описан.

### Chatbox
- **Поля:** Settings → Model Provider → Add → Add Custom Provider → API mode **OpenAI API Compatible**; API Key; API Host (`http://127.0.0.1:8787/v1`); API Path (`/chat/completions`); затем Models → New: Model ID, Display Name, Context Window.
- **Хранилище:** `~/Library/Application Support/chatbox/` (macOS). Схема настроек провайдеров не документирована → auto нет.
- **Ограничения:** модель и context window задаются вручную; Chatbox не обязан сам подтягивать список моделей; для агентных/инструментальных сценариев нужна tool-capable модель.

Источники (25.12.2026): [Custom provider на примере Kimi](https://chatboxai.app/en/guide/byok/kimi-for-coding), [Data Storage](https://chatboxai.app/en/guide/faq/data-storage).

### Cherry Studio
- **Поля:** Settings → Model Provider → `+ Add Provider` → Provider Name, API Key, endpoint settings → OpenAI; после добавления — API Host и Model Management → Sync models / `+` вручную.
- **Важно с URL:** Cherry Studio сама дописывает `/v1/chat/completions`, поэтому в API Host нужно указывать **корень**: `http://127.0.0.1:8787` (для alias-маршрута — `http://127.0.0.1:8787/p/<alias>`). Не вставлять `/v1` — иначе возможен `/v1/v1/chat/completions`.
- **Хранилище:** `~/Library/Application Support/CherryStudio` (macOS); есть штатные бэкапы (локально/WebDAV/S3), но не узкий autoconfig провайдера → auto нет.
- **Ограничения:** Provider type `OpenAI` подходит для чата; Cherry Agent требует Anthropic-compatible тип (это отдельный сценарий, не BYOK Dock). Model Check может не пройти при нестандартном `/models`, чат при этом работать.

Источники (25.12.2026): [Custom AI Service Provider](https://cherryai.com/docs/en/pre-basic/providers/zi-ding-yi-fu-wu-shang/), [Model Service Configuration](https://cherryai.com/docs/en/pre-basic/providers/), [Change Storage Location](https://cherryai.com/docs/en/pre-basic/personalization-settings/storage).

---

## Что это значит для вкладки «Интеграции»

1. **Готовые auto-кандидаты (5):** Cline, Roo Code, Kilo Code, Continue, LibreChat. Для первых четырёх сначала писать во временный файл, валидировать JSON/JSONC/YAML, делать `*.bak-YYYYMMDD-HHmmss`, и только потом заменять; Cline/Roo/Kilo перезапускаются. LibreChat требует рестарта процесса.
2. **Карточки copy (6 продуктов):** Open WebUI, LobeChat, Msty, Jan, Chatbox, Cherry Studio. Для них вкладка может показывать готовые поля и точный URL (с учётом того, кто дописывает `/v1`), а не пытаться править закрытые хранилища.
3. **Общие подсказки в карточках:**
   - для Cline/Roo/Kilo/Continue/Zed и большинства API — URL заканчивается на `/v1`; для Cherry Studio и случаев, где приложение само добавляет `/v1` — корень;
   - если приложение в Docker (Open WebUI, LibreChat, LobeChat), `127.0.0.1` — это контейнер: нужен `host.docker.internal:8787` и включённый LAN-режим BYOK Dock (с предупреждением о незашифрованном HTTP);
   - модель указывать как `alias/model` из `/v1/models`; для агентных IDE желательно tool-capable;
   - ключ `byokdock_...` в Cline/Roo/Kilo/Continue/LibreChat/YAML хранится открытым текстом — в карточке писать предупреждение и не показывать его в логах;
   - не менять чужие provider-записи и не перезаписывать файл целиком, если он уже есть; для Cline/Roo — учитывать, что ключи могут лежать в plaintext-файле и в VS Code secret storage одновременно.
4. **Что не обещать:** autoconfig для GUI-приложений с БД/шифрованным хранилищем (Msty, Jan Desktop, LobeChat Desktop, Cherry, Chatbox, Open WebUI с существующей `webui.db`) — только через UI.

## За рамками 10 (кратко)

- **Zed** — custom URL есть (`language_models.openai_compatible`, `~/.config/zed/settings.json`), но ключ нельзя писать в `settings.json` (только Keychain или env `<ID>_API_KEY`), поэтому без отдельного шага это **copy**, а не полный auto.
- **Void** — OpenAI-Compatible provider есть; настройки провайдеров шифруются в хранилище VS Code, файлового autoconfig нет → **copy**.
- **Cursor → Grok Build** — с 30.11.2026 Cursor переименован в Grok Build. Официальная страница BYOK описывает ключи OpenAI/Anthropic/Google/Azure/Bedrock; base URL override в ней не расписан, в других разделах docs и сторонних гайдах упоминается как способ подключения custom model, но ключ всё равно отправляется на backend Grok Build с каждым запросом. Для локального `127.0.0.1:8787` это **no**; обсуждать только adapter через публичный relay. Терминальный `grok` (`~/.grok/config.toml`, `[model.<id>] base_url`) умеет custom endpoint, но это не GUI.

Источники (25.12.2026): [Zed Use API Access](https://zed.dev/docs/ai/use-api-access), [Zed settings location](https://github.com/zed-industries/zed/blob/main/docs/src/configuring-zed.md), [Void source: provider settings](https://github.com/voideditor/void/blob/main/src/vs/workbench/contrib/void/common/voidSettingsTypes.ts), [Cursor is now Grok Build](https://grok.com/news/cursor-is-now-grok-build), [Grok Build BYOK](https://docs.grok.com/build/agents-window/help/models-and-usage/api-keys), [Grok Build settings reference](https://docs.grok.com/build/settings/reference).
