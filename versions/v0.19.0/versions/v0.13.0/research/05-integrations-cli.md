# Интеграции BYOK Dock: CLI и агентные сервисы

**Дата проверки:** 25.12.2026  
**Статус:** исследование для будущей вкладки «Интеграции»; код, конфиги и навыки проекта не менялись.  
**Объект:** BYOK Dock v0.6.0 — локальный OpenAI-совместимый шлюз: `GET /v1/models`, `POST /v1/chat/completions`, отдельные провайдеры `/p/<alias>/v1/*`, ключ `byokdock_...`. **Anthropic Messages (`/v1/messages`) и OpenAI Responses API (`/v1/responses`) в v0.6.0 отсутствуют.**  
**Методика:** официальные страницы документации загружены 25.12.2026; версии — npm registry / PyPI / GitHub API на ту же дату. Где официальная страница была недоступна или деталь не подтверждена, это указано в тексте.

## 0. Краткий итог

Проверено 10 CLI/агентных сервисов. Шесть из них можно настроить автоматически: у них есть штатный OpenAI Chat Completions endpoint и обычный файл конфигурации. Два самых известных (Claude Code, Codex CLI) напрямую не подключаются: первый говорит только на Anthropic Messages, второй в 2026 году — только на OpenAI Responses.

| Сервис | Версия (25.12.2026) | Нужный API | Где настраивается | Тип |
|---|---|---|---|---|
| **Claude Code** | 2.1.358 | Anthropic Messages (`/v1/messages`) | `~/.claude/settings.json` → `env` | **adapter** |
| **OpenAI Codex CLI** | 0.180.0 (проверен 0.153.4) | OpenAI Responses (`/v1/responses`) | `~/.codex/config.toml` | **adapter** |
| **OpenCode** | 2.6.7 | OpenAI Chat Completions | `~/.config/opencode/opencode.json(c)` | **auto** |
| **Aider** | 0.86.2 | OpenAI Chat Completions | `~/.aider.conf.yml` | **auto** |
| **Goose (AAIF)** | 1.64.0 | OpenAI Chat Completions | `~/.config/goose/config.yaml` + `custom_providers/*.json` | **auto** (ключ — env/keyring) |
| **Crush (Charm)** | 1.2.0 | OpenAI Chat Completions | `~/.config/crush/crushrc` | **auto** |
| **Qwen Code** | 0.31.1 | OpenAI Chat Completions | `~/.qwen/settings.json` | **auto** |
| **OpenHands** | Agent Canvas / CLI 1.16.0 | OpenAI Chat Completions (через LiteLLM) | GUI `Settings > LLM`; legacy CLI — `~/.openhands/agent_settings.json` | **copy** (legacy CLI — auto) |
| **Continue CLI (`cn`)** | 1.5.47 | OpenAI Chat Completions | `~/.continue/config.yaml` | **auto** |
| **Amp (Sourcegraph)** | 0.0.1798185640 | OpenAI Chat Completions (Custom URL) | Model Routing в облаке / `amp config model-providers` | **no** (локальный шлюз недостижим) |

**Что значит тип:**

- **auto** — BYOK Dock может сам дописать конфиг (с бэкапом) и дать пользователю одну команду/переменную окружения; штатный протокол клиента совпадает с `/v1/chat/completions`.
- **adapter** — нужен переводчик протокола (или новый route в BYOK Dock); без него быстрый мастер подключения работать не будет.
- **copy** — клиент не имеет документированного файла настроек или пишет только через GUI; пользователь переносит значения вручную.
- **no** — локальный BYOK Dock с этим клиентом в принципе несовместим (запросы идут не с машины пользователя).

---

## 1. Claude Code — `adapter`

**Проверено:** 25.12.2026 · Claude Code 2.1.358.

**Поддержка кастомного endpoint.** Есть, но только в форматах **Anthropic Messages**, Amazon Bedrock или Google Agent Platform (ex-Vertex). OpenAI-совместимого формата у Claude Code нет. При `ANTHROPIC_BASE_URL` клиент шлёт запросы на `<base>/v1/messages` (и опционально `/v1/messages/count_tokens`), с `anthropic-version`, `anthropic-beta` и полным набором полей Claude-моделей.

**Настройка.** Файл `~/.claude/settings.json` (на Windows `%USERPROFILE%\.claude\settings.json`), блок `env`; либо переменные окружения в shell. В `ANTHROPIC_BASE_URL` **не** добавлять `/v1` — Claude Code сам дописывает `/v1/messages`.

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:<adapter_port>",
    "ANTHROPIC_AUTH_TOKEN": "byokdock_..."
  }
}
```

- `ANTHROPIC_AUTH_TOKEN` передаётся в заголовке `Authorization` с префиксом `Bearer`; `ANTHROPIC_API_KEY` — в заголовке `X-Api-Key`.
- Модель: `ANTHROPIC_MODEL`, либо маппинг алиасов `ANTHROPIC_DEFAULT_OPUS_MODEL` / `ANTHROPIC_DEFAULT_SONNET_MODEL` / `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_DEFAULT_MODEL`.
- Корпоративно можно запретить другие провайдеры через `allowedProviders: ["customEndpoint"]` в managed settings.
- Необязательное обнаружение моделей шлюза: `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` (читает `/v1/models`).

**Что нужно от BYOK Dock.** Сейчас — ничего из этого нет: `/v1/messages` не реализован, `/v1/models` отдаёт OpenAI-список. Для Claude Code нужен один из вариантов:

1. route `/v1/messages` в BYOK Dock с переводом Anthropic Messages → OpenAI `/v1/chat/completions` (включая SSE-события Anthropic и tool calls);
2. отдельный адаптер (Claude Code Router, LiteLLM и аналоги; их актуальную поддержку в 2026 году в этом исследовании не проверяли);
3. честно показывать в UI «Claude Code — требуется адаптер», не обещая прямое подключение.

**Риски и ограничения.**

- Claude Code отправляет Anthropic-специфичные поля: `thinking`/adaptive reasoning, `effort`, `output_config`, управление контекстом, свои типы инструментов. Документация прямо предупреждает: шлюз должен пробрасывать `anthropic-*` заголовки и поля без изменений или отключать их; иначе — `400`.
- Для не-Claude ID (алиас шлюза) в формате Anthropic Messages Claude Code шлёт полный набор возможностей текущих Claude-моделей; адаптер должен уметь их игнорировать/деградировать. Контекст по умолчанию с v2.1.323 считается равным 1M токенов; реальное окно и возможности для алиаса задаются настройкой `modelOverrides` / `ANTHROPIC_DEFAULT_*_MODEL_SUPPORTED_CAPABILITIES`.
- `Remote Control` отключается, когда `ANTHROPIC_BASE_URL` указывает не на `api.anthropic.com`; проверка `/fast` ходит напрямую в `api.anthropic.com` и может не работать; `/feedback` сохраняется локально.
- При заданных `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` запросы идут с этим ключом, а не по подписке claude.ai; Remote Control и голосовая диктовка при этом недоступны.

**Автоматизация.** Записать `~/.claude/settings.json` с бэкапом BYOK Dock может уже сейчас, но без адаптера это бесполезно. Тип — `adapter`.

**Источники (25.12.2026):**

- https://code.claude.com/docs/en/llm-gateway-connect — подключение к шлюзу, `settings.json`, `ANTHROPIC_AUTH_TOKEN`.
- https://code.claude.com/docs/en/llm-gateway-protocol — форматы API: только Anthropic Messages / Bedrock / Agent Platform.
- https://code.claude.com/docs/en/env-vars — `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_*`.
- https://code.claude.com/docs/en/settings — `env` в settings, области действия.

---

## 2. OpenAI Codex CLI — `adapter`

**Проверено:** 25.12.2026 · npm 0.180.0; локально `codex-cli 0.153.4`.

**Поддержка кастомного endpoint.** Кастомный OpenAI-совместимый провайдер поддерживается, но в 2026 году **только через OpenAI Responses API**. В официальной справке `model_providers.<id>.wire_api` имеет единственное значение `responses`; значение `chat` из старых инструкций — ошибка конфигурации. Это подтверждено рантаймом установленного `codex-cli 0.153.4`: с `wire_api = "responses"` конфиг загружается, с `wire_api = "chat"` — `config could not be loaded`.

**Настройка.** `~/.codex/config.toml` (пользовательский уровень; в проектном `.codex/config.toml` ключи `model_provider` и `model_providers` игнорируются). Переопределение на лету: `codex -c key=value`.

```toml
model = "commandcode/deepseek/deepseek-v4.1-flash"
model_provider = "byokdock"

[model_providers.byokdock]
name = "BYOK Dock"
base_url = "http://127.0.0.1:8787/v1"
env_key = "BYOKDOCK_API_KEY"
wire_api = "responses"
requires_openai_auth = false
```

- `base_url` — корень API; Codex дописывает `/responses`.
- `env_key` — **имя** переменной окружения с ключом (не сам ключ).
- `requires_openai_auth = false`; иначе Codex будет ждать OpenAI-авторизацию.
- `OPENAI_BASE_URL` сам по себе для кастомного провайдера не используется; для встроенного `openai` есть `openai_base_url`, но это не тот путь.

**Что нужно от BYOK Dock.** Эндпоинт `/v1/responses` (OpenAI Responses API): создание ответа, стриминг событий Responses, tool calls, reasoning-элементы. Это заметно сложнее, чем `/chat/completions`; простой редирект не подойдёт. Альтернатива — адаптер Responses → Chat Completions. Пока этого нет — тип `adapter`.

**Риски и ограничения.**

- `wire_api = "chat"` больше не работает; все старые гайды с `chat` недействительны.
- Codex требует поддержки инструментов и стриминга в формате Responses; не все OpenAI-совместимые шлюзы её дают.
- `model_provider`/`model_providers` действуют только в пользовательском `~/.codex/config.toml`.
- Локально установленная версия может отставать от документации (0.153.4 против 0.180.0); при интеграции проверять `codex --version`.

**Автоматизация.** Запись `~/.codex/config.toml` с бэкапом возможна, но только после появления `/v1/responses` у BYOK Dock. Тип — `adapter`.

**Источники (25.12.2026):**

- https://learn.chatgpt.com/docs/config-file/config-reference — `wire_api`: только `responses`; `env_key`, `requires_openai_auth`.
- https://learn.chatgpt.com/docs/config-file/config-advanced — примеры `model_providers`, запрет переопределять встроенные ID.
- https://developers.openai.com/codex/config-reference/ — тот же справочник (страница отдаёт 403 для curl; текст сверен по поисковой выдаче и рантайму `codex 0.153.4`).

---

## 3. OpenCode — `auto`

**Проверено:** 25.12.2026 · OpenCode 2.6.7 (`@opencode/cli`).

**Поддержка кастомного endpoint.** Да, штатно: кастомный провайдер с пакетом `@opencode/ai/providers/openai-compatible`, `settings.baseURL` и списком моделей. Есть автоматическое обнаружение моделей шлюза (`discovery.format: "openai"` → читает `/v1/models`). Формат V2 использует `providers` (множественное число); **V1-формат с `provider` + `npm` + `options.baseURL` по-прежнему поддерживается** (официальная страница миграции: «V1 config format remains supported»).

**Настройка V2.** Глобальный конфиг `~/.config/opencode/opencode.json(c)`; проектный — `<project>/opencode.json(c)` или `<project>/.opencode/opencode.json(c)`; системный — `/etc/opencode/opencode.json(c)`; на macOS есть managed plist. Приоритет: system/managed выше global, global выше project.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "byokdock/commandcode/deepseek/deepseek-v4.1-flash",
  "providers": {
    "byokdock": {
      "name": "BYOK Dock",
      "env": ["BYOKDOCK_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8787/v1"
      },
      "discovery": {
        "format": "openai"
      },
      "models": {
        "commandcode/deepseek/deepseek-v4.1-flash": {
          "name": "DeepSeek V4.1 Flash"
        }
      }
    }
  }
}
```

- `env` — упорядоченный список имён переменных, откуда брать ключ. Альтернатива: `settings.apiKey: "{env:BYOKDOCK_API_KEY}"` или `"{file:~/.secrets/byokdock-key}"`.
- `discovery: {"format": "openai"}` читает `<baseURL>/models`; `models` можно не перечислять, но явная запись даёт человекочитаемое имя.
- Точный синтаксис V1 (ещё принимается) по прежней документации; текущая официальная страница показывает только V2, а страница миграции подтверждает, что V1-формат остаётся поддерживаемым:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "byokdock": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "BYOK Dock",
      "options": {
        "baseURL": "http://127.0.0.1:8787/v1",
        "apiKey": "{env:BYOKDOCK_API_KEY}"
      },
      "models": {
        "commandcode/deepseek/deepseek-v4.1-flash": { "name": "DeepSeek V4.1 Flash" }
      }
    }
  }
}
```

**Автоматизация.** `auto`: дописать провайдера в глобальный `opencode.json(c)` (бэкап + маркер), ключ — через env или `{file:}`. `opencode auth login` для кастомного провайдера не обязателен; хранилище ключей: V1 — `~/.local/share/opencode/auth.json`, V2 — SQLite `~/.local/share/opencode/opencode.db` (документация прямо просит не редактировать БД вручную).

**Риски и ограничения.**

- JSONC: в файле могут быть комментарии — наивная перезапись их потеряет.
- Нельзя смешивать V1- и V2-поля внутри одного провайдера: документация допускает смешение форматов только на верхнем уровне, вложенные записи должны быть целиком в одном формате.
- Сохранённые OAuth-креды могут перекрыть явный конфиг (известная проблема); для кастомного провайдера лучше отдельный ID и ключ из env.
- `model` указывается как `provider-id/model-id`; ID моделей BYOK Dock содержат `/` — проверить на реальном списке.

**Источники (25.12.2026):**

- https://opencode.ai/docs/providers/ — раздел Custom, `providers`, `package`, `settings.baseURL`, `env`, `discovery`.
- https://opencode.ai/docs/config/ — глобальный/проектный конфиг, `{env:...}`, `{file:...}`.
- https://opencode.ai/docs/migrate-v1/ — V1-формат остаётся поддерживаемым, расположение файлов.
- https://opencode.ai/docs/cli/providers — `opencode auth login`, `auth.json`/SQLite.

---

## 4. Aider — `auto`

**Проверено:** 25.12.2026 · aider-chat 0.86.2 (PyPI, 12.02.2026).

**Поддержка кастомного endpoint.** Да, официально: «Aider can connect to any LLM which is accessible via an OpenAI compatible API endpoint». Используется LiteLLM, запросы идут в `/chat/completions`; модель указывается с префиксом `openai/`.

**Настройка.** Файл `.aider.conf.yml` — ищется в домашнем каталоге, корне git-репозитория и текущем каталоге (загружаются по порядку, последний побеждает):

```yaml
model: openai/commandcode/deepseek/deepseek-v4.1-flash
openai-api-base: http://127.0.0.1:8787/v1
# ключ лучше хранить в окружении (OPENAI_API_KEY или AIDER_OPENAI_API_KEY),
# а не в этом файле
```

- Переменные: `OPENAI_API_BASE`, `OPENAI_API_KEY` (официальный гайд OpenAI-compatible) или `AIDER_OPENAI_API_BASE`, `AIDER_OPENAI_API_KEY` (имена из справочника опций).
- Флаги: `--model openai/<alias>/<model>`, `--openai-api-base`, `--openai-api-key`.
- В `~/.aider.conf.yml` можно хранить `openai-api-key`, но документация предупреждает: в YAML допустимы ключи OpenAI/Anthropic; остальные — через `.env`.
- `base url` должен включать `/v1` — Aider сам добавляет `/chat/completions`.
- Aider также читает `.env` из дома, корня репозитория и текущего каталога; по сторонним руководствам, значения из `.env` могут перекрывать переменные shell — частая причина «401/не тот endpoint».

**Автоматизация.** `auto`: дописать/обновить `.aider.conf.yml` (YAML-мердж с бэкапом), ключ — через env или `.env`. Проверить, что установлен git-репозиторий (Aider работает в git-проекте).

**Риски и ограничения.**

- Проект **остановился в развитии**: последний релиз 0.86.2 (февраль 2026), последний коммит в main — 22.05.2026; репозиторий не архивирован. Это риск поддержки, а не совместимости.
- Незнакомые модели: Aider предупреждает и может не знать контекст/цену; для точности можно задать `.aider.model.metadata.json`.
- Приоритет `.env` над shell — частая причина «401/не тот endpoint».
- YAML-ключи с паролем в plaintext; лучше env.

**Источники (25.12.2026):**

- https://aider.chat/docs/llms/openai-compat.html — `OPENAI_API_BASE`, `OPENAI_API_KEY`, `--model openai/<model-name>`.
- https://aider.chat/docs/config/options.html — `--openai-api-base` / `AIDER_OPENAI_API_BASE`, `--openai-api-key`.
- https://aider.chat/docs/config/aider_conf.html — `.aider.conf.yml`, порядок поиска, `openai-api-base`.
- https://github.com/Aider-AI/aider — состояние репозитория (последний push 22.05.2026).

---

## 5. Goose (AAIF, ex-Block) — `auto`

**Проверено:** 25.12.2026 · goose 1.64.0 (17.12.2026). В апреле 2026 проект передан в Agentic AI Foundation (Linux Foundation): репозиторий `aaif-goose/goose`, документация `goose-docs.ai`; старые ссылки `block/goose` редиректят.

**Поддержка кастомного endpoint.** Да: встроенный провайдер `openai` поддерживает любые OpenAI-совместимые endpoint’ы; плюс можно объявить именованный custom provider. Документация подчёркивает: goose использует `OPENAI_HOST` + `OPENAI_BASE_PATH`, а не `OPENAI_BASE_URL` (последний в коде может приниматься как fallback, но в docs его нет).

**Настройка (built-in OpenAI, без правки конфига).**

```bash
export GOOSE_PROVIDER=openai
export GOOSE_MODEL=commandcode/deepseek/deepseek-v4.1-flash
export OPENAI_HOST=http://127.0.0.1:8787          # только схема+хост, без /v1
export OPENAI_BASE_PATH=v1/chat/completions       # значение по умолчанию
export OPENAI_API_KEY=byokdock_...
goose session start
```

`OPENAI_HOST` с `/v1` даёт двойной путь `/v1/v1/chat/completions` и 404. `OPENAI_BASE_PATH` по умолчанию — `v1/chat/completions`.

**Настройка (постоянный custom provider — рекомендуется для BYOK Dock).** JSON-файл в `~/.config/goose/custom_providers/` (macOS/Linux; Windows `%APPDATA%\Block\goose\config\custom_providers\`):

```json
{
  "name": "byokdock",
  "engine": "openai",
  "display_name": "BYOK Dock",
  "description": "Локальный шлюз BYOK Dock",
  "api_key_env": "BYOKDOCK_API_KEY",
  "base_url": "http://127.0.0.1:8787/v1/chat/completions",
  "models": [
    {
      "name": "commandcode/deepseek/deepseek-v4.1-flash",
      "context_limit": 131072
    }
  ],
  "supports_streaming": true,
  "requires_auth": true
}
```

Для custom provider `base_url` — **полный** URL `/v1/chat/completions`. Затем `~/.config/goose/config.yaml`:

```yaml
active_provider: byokdock
providers:
  byokdock:
    enabled: true
    model: commandcode/deepseek/deepseek-v4.1-flash
    configured: true
```

- Официальная структура настроек провайдера — `active_provider` + `providers.<id>` (`enabled`, `model`, `configured`).
- Старые плоские ключи `GOOSE_PROVIDER`, `GOOSE_MODEL`, `OPENAI_HOST`, `OPENAI_BASE_PATH` всё ещё читаются и мигрируются; в сообществе их до сих пор пишут в `config.yaml`.
- **Ключ в `config.yaml` игнорируется.** Нужен env (`BYOKDOCK_API_KEY` / `OPENAI_API_KEY`), keyring (через `goose configure`) или `secrets.yaml` при файловом хранилище секретов.
- Запуск: `goose session start --provider byokdock` или `goose run --provider byokdock -t "..."`.

**Автоматизация.** `auto`: записать `custom_providers/byokdock.json` и смерджить `config.yaml` с бэкапом; ключ — в env (например, через общий файл окружения) или попросить пользователя ввести его в `goose configure`, чтобы он лёг в macOS Keychain. Без ключа в keyring автоматическая запись всё равно требует переменной окружения.

**Риски и ограничения.**

- Перепутанные `OPENAI_HOST` (нужен корень) и `base_url` custom provider (нужен полный путь) — главный источник 404.
- API-ключ в `config.yaml` молча игнорируется → «No api key passed in».
- Несколько OpenAI-совместимых шлюзов: лучше отдельный custom provider, иначе встроенный `openai` перестаёт ходить в настоящий OpenAI.
- Новая схема `active_provider`/`providers`; старые руководства с плоскими ключами могут ломаться после миграции goose.
- Модель должна поддерживать tool calling; для неизвестных моделей задавать `context_limit`.

**Источники (25.12.2026):**

- https://goose-docs.ai/docs/getting-started/providers/ — OpenAI-совместимый endpoint, `OPENAI_HOST`/`OPENAI_BASE_PATH`, custom providers JSON.
- https://goose-docs.ai/docs/guides/config-files/ — `config.yaml`, `active_provider`/`providers`, запрет ключей в config.yaml, `secrets.yaml`.
- https://goose-docs.ai/docs/guides/environment-variables/ — `GOOSE_PROVIDER`, `GOOSE_MODEL`, `GOOSE_PROVIDER__HOST`.
- https://github.com/aaif-goose/goose — переезд в AAIF, релиз 1.64.0.

---

## 6. Crush (Charmbracelet) — `auto`

**Проверено:** 25.12.2026 · Crush 1.2.0 (24.12.2026).

**Поддержка кастомного endpoint.** Да. В 2026 году конфиг переехал с JSON на **Bash-конфиг `crushrc`**; JSON ещё поддерживается, но помечен как deprecated. Для OpenAI-совместимого API не-OpenAI провайдера используется тип **`completions`** (не `openai` и не `responses`). Значения `openai`, `openai-compat`, `anthropic` автоматически мигрируются.

**Настройка.** Глобальный `~/.config/crush/crushrc` (учитывается `XDG_CONFIG_HOME`); проектные `.crushrc` / `crushrc` имеют приоритет. Legacy JSON: `~/.local/share/crush/crush.json` и проектные `.crush.json` / `crush.json`; при наличии обоих в одной папке они мержатся, `crushrc` перекрывает JSON. Переменные для смены путей: `CRUSH_GLOBAL_CONFIG`, `CRUSH_GLOBAL_DATA`, `CRUSH_DATA_DIR`.

```bash
# ~/.config/crush/crushrc
provider add byokdock \
  --type completions \
  --base-url "http://127.0.0.1:8787/v1" \
  --api-key "${BYOKDOCK_API_KEY:?set BYOKDOCK_API_KEY}" \
  --discover-models true

model add byokdock/commandcode/deepseek/deepseek-v4.1-flash \
  --name "DeepSeek V4.1 Flash"
```

- `--type completions` — OpenAI Chat Completions. `responses` — OpenAI Responses, `messages` — Anthropic Messages.
- `--discover-models true` читает `<base-url>/models` и мержит с явными моделями (явные выигрывают). Для кастомного провайдера с `base_url` и без моделей discovery запускается сам.
- `--api-key` может брать значение из env (как в примере) или быть литералом.
- Legacy JSON-эквивалент:

```json
{
  "providers": {
    "byokdock": {
      "type": "completions",
      "base_url": "http://127.0.0.1:8787/v1",
      "api_key": "$BYOKDOCK_API_KEY",
      "models": [
        {
          "id": "commandcode/deepseek/deepseek-v4.1-flash",
          "name": "DeepSeek V4.1 Flash"
        }
      ]
    }
  }
}
```

**Автоматизация.** `auto`: добавить помеченный блок в `~/.config/crush/crushrc` (бэкап обязателен) или, если у пользователя только legacy JSON, аккуратно смерджить `crush.json`. `crushrc` — исполняемый Bash, поэтому переписывать файл целиком нельзя; только append по маркеру. Ключ — через env.

**Риски и ограничения.**

- `crushrc` — доверенный исполняемый код; любая правка должна быть минимальной и предсказуемой. Ошибка в блоке ломает запуск Crush.
- JSON-конфиг deprecated; документация советует миграцию на `crushrc`.
- Тип `openai` больше не «родной» для сторонних OpenAI-совместимых API — использовать `completions`.
- Для моделей без метаданных контекста/лимитов Crush может работать хуже; `model add` позволяет задать `--context-window` и `--default-max-tokens`.
- Проект быстро меняется (v0.88 → v1.2 за несколько месяцев 2026 года); интеграции нужно проверять версию.

**Источники (25.12.2026):**

- https://crush.charm.land/providers/custom — OpenAI-compatible, `provider add`, `type: completions`, `--discover-models`, JSON-эквивалент.
- https://crush.charm.land/configuration — `crushrc`, расположение и приоритет, legacy JSON.
- https://crush.charm.land/providers/reference — синтаксис `provider add` / `model add`.
- https://github.com/charmbracelet/crush/releases/tag/v1.2.0 — релиз 1.2.0 от 24.12.2026.

---

## 7. Qwen Code — `auto`

**Проверено:** 25.12.2026 · `@qwen-code/qwen-code` 0.31.1.

**Поддержка кастомного endpoint.** Да, штатно: auth-тип `openai` поддерживает любой OpenAI-совместимый endpoint (OpenAI, Azure, OpenRouter, self-hosted). Формат задаётся `wireApi`: `chat-completions` (по умолчанию) или `responses`.

**Настройка.** `~/.qwen/settings.json`:

```json
{
  "modelProviders": {
    "openai": [
      {
        "id": "commandcode/deepseek/deepseek-v4.1-flash",
        "name": "DeepSeek V4.1 Flash (BYOK Dock)",
        "baseUrl": "http://127.0.0.1:8787/v1",
        "envKey": "BYOKDOCK_API_KEY",
        "wireApi": "chat-completions"
      }
    ]
  },
  "env": {
    "BYOKDOCK_API_KEY": "byokdock_..."
  },
  "security": {
    "auth": {
      "selectedType": "openai"
    }
  },
  "model": {
    "name": "commandcode/deepseek/deepseek-v4.1-flash"
  }
}
```

- `security.auth.selectedType: "openai"` нужен, чтобы не проходить интерактивный `/auth`.
- `envKey` — имя переменной, в которой лежит ключ; сама переменная может быть в `env`-блоке settings или во внешнем окружении.
- `baseUrl` — корень с `/v1`, **не** полный `/v1/chat/completions`; SDK сам добавляет путь.
- Вариант только через env: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` (алиас `QWEN_MODEL`); `OPENAI_WIRE_API=responses` при необходимости Responses API.

**Автоматизация.** `auto`: смерджить JSON настроек с бэкапом; ключ — либо в `env`-блоке (plaintext в settings.json), либо только имя `envKey`, а значение — в общем env-файле/профиле shell.

**Риски и ограничения.**

- Ключ в `env`-блоке `settings.json` хранится в открытом виде.
- `baseUrl` без `/v1` или с полным путём даёт 404.
- Явно выбранный провайдер перекрывает `OPENAI_BASE_URL`/CLI-флаги; источник правды — запись в `modelProviders`.
- Значение `wireApi` допустимо только `chat-completions` или `responses`; на Anthropic/Gemini-моделях `wireApi` — ошибка конфигурации.
- ID модели должен точно совпадать с `model.name` и с тем, что отдаёт `/v1/models`.

**Источники (25.12.2026):**

- https://qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/ — `modelProviders.openai`, `envKey`, `selectedType`, env-переменные.
- https://qwenlm.github.io/qwen-code-docs/en/users/configuration/model-providers/ — `wireApi`, `baseUrl`, локальные OpenAI-совместимые серверы.
- https://github.com/QwenLM/qwen-code — версия 0.31.1.

---

## 8. OpenHands — `copy` (legacy CLI — `auto`)

**Проверено:** 25.12.2026 · OpenHands (Agent Canvas) активен; OpenHands CLI 1.16.0 (08.05.2026) — по документации «no longer actively maintained».

**Поддержка кастомного endpoint.** Да, через LiteLLM: модель указывается как `openai/<model-id>`, задаются base URL и ключ. У OpenHands два интерфейса:

1. **Agent Canvas** — поддерживаемый локальный запуск (npm/npx/Docker/desktop), настройка LLM в GUI: `Settings > LLM > Advanced`, модель `openai/<served-model-id>` (например, `openai/commandcode/deepseek/deepseek-v4.1-flash`), base URL `http://127.0.0.1:8787/v1`, ключ. Если Agent Canvas запущен в Docker, `127.0.0.1` — это контейнер; нужен `http://host.docker.internal:8787/v1`.
2. **Legacy CLI `openhands`** — хранит настройки в `~/.openhands/agent_settings.json`:

```json
{
  "llm": {
    "model": "openai/commandcode/deepseek/deepseek-v4.1-flash",
    "api_key": "byokdock_...",
    "base_url": "http://127.0.0.1:8787/v1"
  }
}
```

- Переменные `LLM_MODEL`, `LLM_API_KEY`, `LLM_BASE_URL` по умолчанию **игнорируются**; их применяет только флаг `--override-with-envs` (не сохраняется).
- У Agent Canvas не найдено документированного файла настроек LLM-профилей — настройка через GUI/бэкенд. Формулировка «не подтверждено» относится к попытке автоматически писать его JSON.

**Автоматизация.** Для поддерживаемого Agent Canvas — `copy` (пользователь вводит модель, URL и ключ в `Settings > LLM > Advanced`). Для legacy CLI технически возможен `auto` (JSON `~/.openhands/agent_settings.json`), но CLI снят с активной поддержки, поэтому делать на него ставку не стоит.

**Риски и ограничения.**

- Docker: localhost контейнера ≠ хост; иначе «connection refused».
- Legacy CLI не развивается; документация обещает удалить страницу.
- Ключ в `agent_settings.json` — plaintext.
- Агент требует модель с tool calling и достаточным контекстом; иначе задачи падают не с ошибкой авторизации, а по ходу выполнения.

**Источники (25.12.2026):**

- https://docs.openhands.dev/openhands/usage/agent-canvas/model-configuration — local OpenAI-compatible server, `openai/<id>`, Docker-предупреждение.
- https://docs.openhands.dev/openhands/usage/cli/command-reference — предупреждение о снятии с поддержки, `agent_settings.json`, `--override-with-envs`.
- https://github.com/OpenHands/OpenHands-CLI — README, `~/.openhands/*`.

---

## 9. Continue CLI (`cn`) — `auto`

**Проверено:** 25.12.2026 · `@continuedev/cli` 1.5.47; репозиторий активен (push 24.12.2026).

**Поддержка кастомного endpoint.** Да: в `config.yaml` провайдер `openai` с `apiBase` и `apiKey`. Официальная документация Continue: «If you are using an OpenAI API compatible providers, you can change the `apiBase`». CLI `cn` читает тот же `config.yaml`, что и IDE-расширения.

**Настройка.** `~/.continue/config.yaml` (или путь через `--config`):

```yaml
name: BYOK Dock
version: 1.0.0
schema: v1
models:
  - name: DeepSeek V4.1 Flash
    provider: openai
    model: commandcode/deepseek/deepseek-v4.1-flash
    apiBase: http://127.0.0.1:8787/v1
    apiKey: ${{ secrets.BYOKDOCK_API_KEY }}
    roles:
      - chat
      - edit
      - apply
```

- `apiBase` включает `/v1`; Continue добавляет `/chat/completions`.
- Секреты: `apiKey: ${{ secrets.BYOKDOCK_API_KEY }}` — значение берётся из переменной окружения (документация CLI: Secrets).
- `roles` перечисляет, для каких задач использовать модель; это важно, чтобы не отдать чат-модель автодополнению.
- Если `~/.continue/config.yaml` существует, `cn` считает пользователя настроенным и пропускает онбординг (документация 2026 года). В старых версиях встречалась ошибка с навязчивым логином даже при готовом `config.yaml` (issue #12258).
- Флаги: `cn --config <path>`, `cn -p "..."` (headless), `--model <slug>`.

**Автоматизация.** `auto`: смерджить YAML с бэкапом; ключ — через env/`secrets`. Пользователь может переключить модель через `/model`.

**Риски и ограничения.**

- YAML-мердж: у пользователя могут быть свои модели и роли; нельзя затирать весь файл.
- Нужно явно задать `roles`; иначе возможны попытки использовать модель для autocomplete.
- Модель без поддержки tool calling не подойдёт для агентного режима.
- `apiKey` можно записать и литералом, но это plaintext; предпочтительнее `secrets`.
- CLI и IDE делят один конфиг: изменение затронет оба.

**Источники (25.12.2026):**

- https://docs.continue.dev/cli/quickstart — `cn`, установка, онбординг и `config.yaml`.
- https://docs.continue.dev/cli/configuration — `~/.continue/config.yaml`, `--config`, `${{ secrets.* }}`.
- https://docs.continue.dev/customize/model-providers/top-level/openai — `provider: openai`, `apiBase`, `apiKey`.

---

## 10. Amp (Sourcegraph) — `no`

**Проверено:** 25.12.2026 · Amp CLI (npm `@sourcegraph/amp`).

**Поддержка кастомного endpoint.** Формально да: в Model Routing есть **Custom URL**-подключение, которое говорит на одном из четырёх форматов — `chat-completions` (по умолчанию), `responses`, `anthropic-messages`, `google-genai`. Управление: веб-настройки Model Routing или CLI `amp config model-providers` (документированы `list`, `test`, `check-access`, `set-priority`). Ключ отправляется как `Authorization: Bearer <key>` для OpenAI/Anthropic-форматов.

**Почему `no` для BYOK Dock.** Документация Amp прямо говорит: **«Amp sends model requests from its own servers»**. То есть запросы идут из облака Sourcegraph, а не с машины пользователя; локальный `http://127.0.0.1:8787` из облака недоступен. Для работы понадобился бы публичный HTTPS-адрес BYOK Dock (туннель или будущий relay) и, возможно, allowlist IP-адресов Amp. Для локального шлюза это не «быстрое подключение».

**Если когда-нибудь появится публичный endpoint.** Тогда это `copy` (создать Custom URL connection в Model Routing: база URL, ключ, формат `chat-completions`, маппинг моделей), а не автоматическая запись локального конфига: настройки Model Routing хранятся в аккаунте Amp.

**Риски и ограничения.**

- Локальный шлюз недостижим; трафик и промпты идут через серверы Amp.
- Ключ хранится и шифруется Amp; это уже не «ключи только у пользователя».
- В Enterprise-тарифах возможна комиссия Amp за токены, обслуженные API-ключом/шлюзом.
- Точная команда `amp config model-providers add ...` для Custom URL в документации не приведена (перечислены только общие операции) — **не подтверждено**; пользовательские инструкции отправляют в Model Routing GUI.
- Нужна учётная запись Amp и кредиты/план.

**Источники (25.12.2026):**

- https://ampcode.com/docs/customize/model-routing — Custom URL, форматы, «Amp sends model requests from its own servers», CLI `amp config model-providers`.
- https://ampcode.com/news/no-more-byok — история: Isolated Mode удалён, затем добавлены customer-managed connections.

---

## 11. За рамками таблицы: ещё два кандидата

Коротко проверены по официальным страницам, но в основной список 8–10 не включены.

- **Factory Droid CLI** — `~/.factory/settings.json`, массив `customModels[]`: `model`, `displayName`, `baseUrl`, `apiKey: "${PROVIDER_API_KEY}"`, `provider: "generic-chat-completion-api"` (OpenAI Chat Completions), `maxOutputTokens`. Legacy `~/.factory/config.json` копируется при старте. Очень хороший кандидат на `auto`. Источник: https://docs.factory.com/model-independence/byok (25.12.2026).
- **Cline CLI** — `cline auth -p openai-compatible -b http://127.0.0.1:8787/v1 -k <key> -m <model>`; ключ сохраняется в `~/.cline/data/settings/providers.json`. Кандидат на `auto` через вызов CLI. Источник: https://docs.cline.bot/provider-config/openai-compatible (25.12.2026).

---

## 12. Выводы для вкладки «Интеграции»

1. **Сегодня без адаптеров работают 6 из 10: OpenCode, Aider, Goose, Crush, Qwen Code, Continue CLI.** Все они говорят на OpenAI Chat Completions и принимают `base_url = http://127.0.0.1:<port>/v1` + ключ. Для них нужен один общий сценарий: выбрать модель из `/v1/models` → записать помеченный блок в конфиг с бэкапом → проверить одним коротким запросом → показать, как выставлена переменная окружения с ключом.

2. **Claude Code и Codex CLI без нового API не подключатся.** Claude Code требует Anthropic Messages (`/v1/messages`), Codex — OpenAI Responses (`/v1/responses`); у BYOK Dock v0.6.0 нет ни того, ни другого. Это два самых желанных клиента, поэтому решение о `/v1/messages` (с переводом в `/v1/chat/completions`) стоит принять до дизайна вкладки. До тех пор их место — в разделе «Требуется адаптер», с честным описанием, а не с кнопкой «Подключить».

3. **Amp и подобные облачные агенты — не цель локального шлюза.** Запросы идут с серверов вендора, `127.0.0.1` недоступен. Для них нужен публичный HTTPS-endpoint (relay/туннель), а это отдельный продукт и отдельные риски приватности. В локальной вкладке им место — «Не поддерживается локально».

4. **Конфиги быстро меняются, интеграциям нужна проверка версии и «управляемый блок».** В 2026 году: Crush перешёл с JSON на исполняемый Bash `crushrc`; OpenCode выпустил V2 (`providers` + `package`), сохранив V1; Goose переехал в AAIF и перешёл на `active_provider`/`providers`; OpenHands CLI снят с поддержки в пользу Agent Canvas; Aider остановился в развитии. Автозапись должна быть идемпотентной (маркер в файле), с бэкапом, без перезаписи чужих настроек и с проверкой `--version`/схемы перед записью.

5. **Секреты и модели — главные источник ошибок.** Ключ в `config.yaml` Goose игнорируется; Crush ждёт `completions`, а не `openai`; Goose — `OPENAI_HOST` без `/v1`, а custom provider — полный `/v1/chat/completions`; Qwen — `baseUrl` с `/v1`; Claude Code — `ANTHROPIC_BASE_URL` без `/v1`. Практично держать один файл окружения BYOK Dock (права 0600) и ссылаться на него из shell-профиля для CLI-клиентов, а в конфиги писать только имена переменных (`env`, `envKey`, `api_key_env`, `${{ secrets.* }}`), где клиент это поддерживает. Для моделей — всегда заполнять ID из `/v1/models` и, где нужно, контекст/роли (Goose `context_limit`, Continue `roles`, Crush `context_window`).
