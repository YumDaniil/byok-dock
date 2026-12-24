# 01. Конкуренты и цены: публичные AI API-шлюзы с BYOK

**Дата проверки:** 24.12.2026 (MSK).  
**Что охвачено:** зарубежные managed-шлюзы (OpenRouter, Portkey, Requesty, TheRouter, Cloudflare AI Gateway, Vercel AI Gateway), self-hosted OSS (LiteLLM, Bifrost, Portkey OSS), российские агрегаторы (AITUNNEL, ProxyAPI, Polza.ai, VseGPT и рынок в целом).  
**Оговорки по цифрам:** цены — с официальных страниц, если не указано иное; сторонние оценки наценок помечены как «оценка». Курс рубля и НДС не пересчитывались. Страницы OpenRouter и Portkey отдают 403 для запросов из РФ/с этого IP: цены OpenRouter сверены по архивной копии (Wayback, 22.12.2026), Portkey — по документации и независимым сверкам (22.09.2026 и 23.12.2026).

---

## TL;DR

- **Зарубежный BYOK-рынок плотный и дешёвый.** OpenRouter даёт $25 000/мес BYOK-оборота без комиссии, Vercel — 0% markup, TheRouter — $1 000/мес без комиссии; поэтому «продавать просто BYOK» за процент уже нельзя. Платят за governance (Portkey), за удобство/фактуру (TheRouter) или за EU-резидентность (Requesty).
- **Все managed-игроки по умолчанию хранят ключи у себя** — в зашифрованном виде, в vault, KMS или Secrets Store. Модель «ключи не покидают устройство» не реализована ни у кого из них (у Vercel есть лишь request-scoped BYOK — ключ на один запрос); это архитектурное отличие, которое трудно скопировать без смены продукта.
- **Российский рынок — это не BYOK, а перепродажа доступа.** Крупнейшие из 40+ агрегаторов продают свой ключ за рубли с наценкой ×1.4–×4; BYOK не заявлен ни у одного из проверенных (AITUNNEL, ProxyAPI, Polza.ai, VseGPT). Рынок конкурирует наценкой, а не функциями.
- **OpenRouter для РФ фактически закрыт:** платежи от аккаунтов, связанных с Россией, прекращены с 11.05.2026; по сообщениям, с 27.06.2026 ограничен и доступ к API; прямые запросы из РФ получают 403; ToS (31.08.2026, п. 5.7) запрещает обход региональных ограничений через VPN.
- **Незанятая ниша в РФ:** локальный «личный AI-шлюз» для пользователя с 2–4 ключами (российские агрегаторы + DeepSeek/GigaChat/Yandex AI Studio/локальные модели), с рублёвой оплатой за удобство и без хранения ключей на наших серверах. Ценовой ориентир — 199–399 ₽/мес (VseGPT) или $19–49/мес (TheRouter/Portkey); процент с токенов плохо ложится на локальную модель — оборот проходит мимо нас.

---

## 1. Зарубежные managed-шлюзы с BYOK

| Сервис | BYOK | Где хранятся ключи пользователя | Цена (BYOK) | Аудитория | Главная слабость для РФ |
|---|---|---|---|---|---|
| **OpenRouter** | Да, на Standard/Business/Enterprise; на Free — нет | На стороне OpenRouter: «securely encrypted», workspace BYOK settings | Первые $25 000/мес list-price inference — 0%, далее 5% (списывается с кредитов). Покупка кредитов — 5.5% (Standard) / 8% (Business); Enterprise custom | Indie-разработчики, стартапы, AI-native приложения; 700+ моделей, 100+ провайдеров | Недоступен для РФ: платежи закрыты с 11.05.2026, доступ ограничен с 27.06.2026 (по сообщениям), 403 из РФ; ключи у OpenRouter |
| **Portkey** (с 29.05.2026 — Palo Alto Networks, Prisma AIRS AI Gateway) | Да, provider keys / virtual keys | Зашифрованы в vault Portkey; расшифровка только в изолированных воркерах в момент запроса. Enterprise: внешний vault (AWS/Azure/HashiCorp), BYOE | OSS — бесплатно (MIT). Dev — бесплатно, 10k запросов/мес. Pro — $49/мес, 100k запросов, далее $9/100k (до 3M). Enterprise — custom | Крупный enterprise: безопасность, аудит, governance; 3000+ LLM | Продукт ушёл в enterprise-безопасность Palo Alto; self-serve тарифы могут измениться; ключи у Portkey; РФ-оплаты нет |
| **Requesty** | Да, только на pay-as-you-go (на Free — нет) | В консоли Requesty (маскированный показ); для MCP-ключей заявлено AES-256 at rest | 5% поверх стоимости модели, **включая BYOK**, с первого доллара. Free: 200 запросов/день на бесплатных моделях. Enterprise custom | Dev-команды, EU data residency, 600+ моделей, 35+ провайдеров | 5% на BYOK при любом объёме — самый дорогой flat-тариф среди managed; ключи у Requesty; нет РФ-оплаты |
| **TheRouter** | Да | AWS KMS envelope encryption (AES-256-GCM), ключ привязан к интеграции провайдера | Free: $1 000/мес BYOK без комиссии, далее 3%; hosted API — прайс +15%. Pro — $19/мес (hosted по 1.00x, BYOK-лимит тот же $1k/3%). Team — $79/мес, $25 000/мес BYOK без комиссии | Solo-разработчики, небольшие команды, кодинг-агенты | Молодой игрок; 3% сверх $1k на Free/Pro; USD/Stripe; ключи у TheRouter; нет РФ-оплаты |
| **Cloudflare AI Gateway** | Да | Cloudflare Secrets Store (ключ создаётся/ротируется в аккаунте Cloudflare) | Core-функции бесплатны на всех планах; inference — по прайсу провайдера. 5% — только на кредиты, купленные через Unified Billing. Логи: Free — 100k всего, Paid — 10M на gateway | Разработчики, уже живущие в Cloudflare | Нужен аккаунт Cloudflare; ключи в Cloudflare; BYOK-ключи не бесплатны в смысле «без аккаунта»; РФ-оплаты нет |
| **Vercel AI Gateway** | Да, только на платном тарифе | В дашборде Vercel (на команду) или request-scoped BYOK — ключ передаётся на один запрос и не хранится | 0% markup и 0 platform fee на токены, в т.ч. BYOK. Free: $5 кредитов/мес, BYOK недоступен. Paid: BYOK доступен. «No Fallback to Vercel Keys» — $0.20 за 1 000 BYOK-запросов | Команды Vercel-приложений | Платный тариф и кредиты Vercel; по умолчанию ключи хранятся в Vercel; fallback на ключи Vercel тратит кредиты; РФ-оплаты нет |

### Детали

**OpenRouter** — главный ориентир по цене BYOK. На Standard и Business первые $25 000/мес inference по list price идут без комиссии; выше — 5% от list price, сумма списывается с баланса кредитов. Покупка самих кредитов стоит 5.5% (Standard) или 8% (Business), поэтому эффективная комиссия на BYOK сверх лимита чуть выше 5%. По документации: «provider keys are securely encrypted and used for all requests», управление — в workspace BYOK settings. На Free BYOK нет, 50 запросов/день.  
Источники: [pricing](https://openrouter.ai/pricing), [BYOK docs](https://openrouter.ai/docs/guides/overview/auth/byok).

**Portkey** — после закрытия сделки Palo Alto Networks (29.05.2026) и GA Prisma AIRS AI Gateway (июль 2026) это уже enterprise-платформа безопасности, а не массовый шлюз. OSS-шлюз остаётся бесплатным (MIT). Ключи шифруются в vault Portkey; в Enterprise можно подключить внешний секрет-менеджер (Secret References) или свой KMS для шифрования данных.  
Источники: [Feature Comparison](https://portkey.ai/docs/product/product-feature-comparison), [Virtual Keys](https://docs.portkey.ai/docs/virtual_key_old/product/ai-gateway/virtual-keys), [Secret References](https://portkey.ai/docs/product/enterprise-offering/secret-references), [пресс-релиз Palo Alto](https://www.paloaltonetworks.com/company/press/2026/palo-alto-networks-completes-acquisition-of-portkey-to-secure-ai-agents).

**Requesty** — 600+ моделей, 35+ провайдеров, EU-резидентность. 5% берутся и с собственных ключей: «Requesty adds a 5% markup on top of the model provider's per-token pricing, including when you bring your own provider keys». BYOK включается только на платном тарифе; на Free — 200 запросов/день и только бесплатные модели. Ключи добавляются в консоли Requesty и показываются маскированно.  
Источники: [pricing.md](https://requesty.ai/pricing.md), [BYOK docs](https://docs.requesty.ai/features/bring-your-own-keys), [MCP user keys](https://docs.requesty.ai/features/mcp-user-keys).

**TheRouter** — самый «BYOK-friendly» из managed: $1 000/мес без комиссии на Free и Pro, $25 000/мес на Team, сверх — 3%. Ключи хранятся у TheRouter под AWS KMS envelope encryption (AES-256-GCM). Хостинговые модели на Free идут с наценкой 15%, на Pro/Team — по 1.00x.  
Источники: [pricing](https://therouter.ai/pricing), [BYOK docs](https://therouter.ai/docs/guides/overview/auth/byok).

**Cloudflare AI Gateway** — бесплатное ядро (аналитика, кэш, rate limiting), BYOK хранится в Cloudflare Secrets Store. Платится только Unified Billing (5% на покупку кредитов) и лимиты логов; у BYOK-запросов отдельной комиссии не заявлено.  
Источники: [pricing](https://developers.cloudflare.com/ai-gateway/reference/pricing/), [BYOK](https://developers.cloudflare.com/ai-gateway/configuration/bring-your-own-keys/).

**Vercel AI Gateway** — нулевой markup на токены, включая BYOK, но BYOK только на платном тарифе. Ключи по умолчанию лежат в Vercel (на команду); при желании можно передавать ключ на один запрос (request-scoped BYOK). Если не отключить fallback на ключи Vercel, неудачные запросы уходят на них и тратят кредиты; отключение стоит $0.20 за 1 000 запросов.  
Источники: [pricing](https://vercel.com/docs/ai-gateway/pricing), [BYOK](https://vercel.com/docs/ai-gateway/authentication-and-byok/byok).

---

## 2. Self-hosted OSS (ключи остаются у пользователя)

| Сервис | Лицензия/цена | Где ключи | Особенность | Слабость |
|---|---|---|---|---|
| **LiteLLM** | OSS — $0, self-hosted; Enterprise — индивидуальный annual-контракт «по ёмкости запросов», не per token | В инфраструктуре пользователя: env/секрет-менеджеры; «your data and your keys never leave your own infrastructure» | 100+ провайдеров, один OpenAI API, virtual keys, бюджеты, логи, fallback; Enterprise — SSO/SCIM, аудит, secret managers | Нужен сервер, БД, мониторинг; это инструмент для инженеров, не потребительский продукт |
| **Bifrost** (Maxim AI) | OSS — бесплатно навсегда; Enterprise — custom | В config DB / env (`env.OPENAI_API_KEY`), Enterprise — внешний secret manager (AWS Secrets Manager и др.) | Self-host Docker/K8s/Go binary; 10 000+ моделей; MCP/agent gateway; Enterprise — VPC/on-prem/air-gapped, SSO, audit, SLA | Инфраструктура и сопровождение; фокус на enterprise и высокую нагрузку |
| **Portkey OSS** | Бесплатно, MIT; без лимита запросов | В инфраструктуре пользователя (self-hosted gateway) | Универсальный API, роутинг, retries/fallbacks, базовый дашборд | То же: нужен DevOps; платные функции и поддержка — в платформе Portkey/Palo Alto |

**Вывод по сегменту:** self-hosted OSS — бесплатный «потолок» для технического пользователя. Любой платный локальный шлюз должен выигрывать не функциями, а установкой в один клик, отсутствием сервера/Docker и понятным интерфейсом.

---

## 3. Российские агрегаторы (не BYOK, а перепродажа доступа)

Общая картина: по оценкам обзоров, на рынке **больше 40** сервисов-посредников; почти все продают доступ к моделям OpenAI/Anthropic/Google/DeepSeek через собственный рублёвый ключ и собственный апстрим. У проверенных сервисов пользователь не приносит свой ключ — он покупает ключ агрегатора. Конкурируют наценкой к курсу ЦБ и удобством оплаты (карта РФ, СБП, счёт/УПД), а не функциями шлюза.

| Сервис | Каталог | Оплата | Цена | BYOK | Слабое место |
|---|---|---|---|---|---|
| **AITUNNEL** | 420+ моделей, 50+ провайдеров | Карта/СБП от 500 ₽; счёт для юрлиц от 10 000 ₽; крипта | Pay-as-you-go, 0 ₽/мес; цены в ₽ за 1M токенов | Нет (только ключ `sk-aitunnel-...`) | Оценка наценки в обзорах — ×2.4–2.5; закрытые ключи апстрима; нет контроля над провайдером |
| **ProxyAPI** | 600+ моделей (OpenAI, Anthropic, Google, DeepSeek, Qwen, Grok) | Карта РФ, СБП, счёт/УПД для ООО/ИП | Pay-as-you-go; цены в ₽ с НДС | Нет | Оценка наценки в обзорах — ×2.5–4 (зависит от модели); премиум-сегмент |
| **Polza.ai** | ~400 моделей, 160 провайдеров (378 в каталоге на 24.12.2026) | Карта, СБП, счёт | Pay-as-you-go; пополнение от 100 ₽ | Нет | Оценка наценки — ×1.44; низкая маржа → вопрос устойчивости; данные у части моделей не в РФ (по обзорам) |
| **VseGPT** | 120+ моделей | Карта РФ, СБП | Подписка: 199 ₽/30 дн. Basic; 399 ₽/30 дн. или 99 ₽/3 дн. Pro + оплата генераций по прайсу; лимит 1 запрос/сек | Нет | Подписка не включает генерации; 1 запрос/сек; ориентирован на физлиц |
| **Другие** (BotHub, GPTunneL, RouterAI, TeamoRouter, provod.ai и ещё десятки) | Разные, обычно 200–600 моделей | Карта РФ, СБП, счёт | В основном pay-as-you-go; наценка по обзорам от ~×1.0 до ×4 | Нет | Тот же реселл-модель; цена и качество апстримов непрозрачны |

Источники: [AITUNNEL](https://aitunnel.ru/), [AITUNNEL оплата](https://aitunnel.ru/docs/payments), [ProxyAPI](https://proxyapi.ru/), [Polza.ai цены](https://polza.ai/pricing), [Polza.ai старт](https://polza.ai/docs/gaidy/getting-started), [VseGPT тарифы](https://vsegpt.ru/Docs/Tariffs), [обзор 43 агрегаторов](https://vc.ru/reviews/3180374-agregatory-neirosetey-v-rossii-polnyy-razbor-i-aktualnye-modeli), [обзор наценок](https://aipolezno.ru/posts/agregatory-neirosetey), [Habr: пересчёт четырёх агрегаторов](https://habr.com/ru/articles/1113016).

**Важно:** российские агрегаторы — не конкуренты BYOK Dock в прямом смысле. Они продают токены со своей наценкой; BYOK Dock не продаёт токены, а работает с ключами, которые пользователь уже купил (в том числе у AITUNNEL/ProxyAPI/Polza) или получил напрямую (DeepSeek, GigaChat, Yandex AI Studio, локальные модели).

---

## 4. Что получается по деньгам

Гипотетический сценарий: пользователь тратит **$5 000/мес** на токены у провайдеров и приводит свои ключи (не тариф, а иллюстрация).

| Вариант | Платёж за шлюз, $/мес | Комментарий |
|---|---|---|
| OpenRouter Standard | **$0** | В пределах $25 000/мес list-price allowance; комиссия 5% начинается выше |
| Requesty | **$250** | 5% от $5 000, включая BYOK |
| TheRouter Free | **$120** | 3% с суммы сверх $1 000 |
| TheRouter Team | **$79** | Подписка, $25 000/мес BYOK без комиссии |
| Portkey Pro | **$49** | Если укладываетесь в 100k запросов/мес; далее $9/100k |
| Vercel AI Gateway | **$0** | При включённом fallback на ключи Vercel; при «No Fallback» — $0.20/1 000 запросов |
| Cloudflare AI Gateway | **$0** | BYOK-запросы без комиссии; 5% только на покупку кредитов Unified Billing |
| LiteLLM / Bifrost / Portkey OSS | **$0 лицензия** | Плюс сервер, БД и время инженера |
| Российский агрегатор | Не сопоставимо | Наценка на токены ×1.4–×4: при $5 000 официального прайса пользователь заплатит примерно $7 000–$20 000 (грубая оценка по обзорам) |

**Ценовые ориентиры для BYOK Dock:**
- потребительский сегмент РФ: **199–399 ₽/мес** (столько стоит подписка VseGPT; пользователь к такой цене привык);
- просьюмер/команда: **$19/мес** (TheRouter Pro) — **$49/мес** (Portkey Pro);
- брать процент с токенов локальный шлюз не может: трафик идёт мимо нас, провайдер выставляет счёт пользователю напрямую. Остаётся подписка/разовая оплата за приложение и сервис.

---

## 5. Незанятая ниша в РФ

**Формулировка:** локальный «личный AI-шлюз» для российского пользователя, у которого 2–4 ключа к разным провайдерам, с хранением ключей только на его устройстве и оплатой в рублях за удобство, а не за токены.

Почему она пустая:

1. **Западные managed-BYOK** (OpenRouter, Portkey, Requesty, TheRouter, Cloudflare, Vercel) — по умолчанию хранят ключи на своей стороне (у Vercel есть request-scoped BYOK) и требуют зарубежной оплаты; OpenRouter для РФ ещё и закрыт по доступу/платежам.
2. **Российские агрегаторы** — реселлеры: дают свой ключ с наценкой ×1.4–×4, пользовательские ключи не принимают; конкуренция идёт по цене токенов, а не по удобству/приватности.
3. **Self-hosted OSS** (LiteLLM, Bifrost, Portkey OSS) — бесплатно, но это Docker/сервер/конфиг для инженера; обычный пользователь macOS-приложения с Hermes/Claude Code/Cursor туда не пойдёт.
4. **«Ничего не делать»** — главный конкурент: встроить один ключ агрегатора в Hermes/Claude Code/Cursor. BYOK Dock выигрывает только если установка и переключение занимают минуты и не требуют терминала.

**Кто целевой пользователь ниши:**
- freelance-разработчики и небольшие студии в РФ, которые уже платят 2–3 агрегаторам или используют DeepSeek/GigaChat/Yandex AI Studio + локальные модели;
- пользователи Hermes/Claude Code/Cursor, которым нужен один `base_url` и один ключ, но не хочется отдавать исходные ключи третьему сервису;
- малые команды, которым важно, чтобы ключи не лежали на сервере посредника (compliance/безопасность).

**Что можно продавать (без доступа к ключам и токенам):**
- macOS-приложение и обновления (в v0.3.0 выбран формат «обычное окно + иконка в строке меню», без Electron);
- шифрованный бэкап конфигурации в облаке пользователя (Яндекс/Google Диск) — как способ синхронизации без нашего сервера;
- опционально — агент/туннель на VPS пользователя по SSH (если нужен доступ с нескольких устройств);
- поддержку и готовые шаблоны подключения (Hermes, Claude Code, Cursor, Open WebUI).

**Риски ниши:**
- узкий спрос: большинству российских пользователей достаточно одного ключа агрегатора;
- агрегаторы могут ограничивать использование своих ключей в сторонних шлюзах — проверять их ToS перед продвижением сценария «ключ AITUNNEL внутри BYOK Dock»;
- бесплатный self-host и «просто вставить base_url» давят на цену;
- macOS-only на старте сужает аудиторию (нужен Windows/Linux в перспективе).

---

## 6. Выводы (5)

1. **BYOK на Западе уже почти бесплатный.** OpenRouter — $25k/мес без комиссии, Vercel — 0%, TheRouter — $1k/мес; платные ниши остались только в enterprise (Portkey) и EU-резидентности (Requesty). Продавать «просто BYOK» за процент — тупик.
2. **У managed-игроков ключи по умолчанию лежат у них.** OpenRouter (encrypted), Portkey (vault), Requesty (консоль), TheRouter (KMS), Cloudflare (Secrets Store), Vercel (dashboard; плюс request-scoped BYOK). «Ключи не покидают устройство» — единственное архитектурное отличие, которое BYOK Dock может положить в основу позиционирования.
3. **РФ-рынок — реселл, а не BYOK.** 40+ агрегаторов, наценки ×1.4–×4, оплата рублями и договоры — но пользователь получает чужой ключ. Ниша «шлюз поверх собственных ключей пользователя, включая ключи российских агрегаторов» свободна.
4. **OpenRouter в РФ не работает как канал.** Платежи закрыты с 11.05.2026, доступ ограничен с 27.06.2026 (по сообщениям), 403 из РФ, п. 5.7 ToS против VPN. Копировать его модель в РФ бессмысленно; локальный/независимый слой — единственный реалистичный вариант.
5. **Монетизация — подписка за удобство, не процент с токенов.** Ориентиры: 199–399 ₽/мес (VseGPT) для потребителя, $19–49/мес (TheRouter/Portkey) для просьюмера/команды. Процент с токенов плохо сочетается с локальной моделью: трафик идёт мимо нас, а провайдер выставляет счёт пользователю напрямую.

---

## Источники

**OpenRouter**
- Pricing (архив 22.12.2026): https://web.archive.org/web/20261222094833/https://openrouter.ai/pricing
- BYOK docs (архив 22.12.2026): https://web.archive.org/web/20261222160535/https://openrouter.ai/docs/guides/overview/auth/byok
- Habr, 12.05.2026 — письмо об отключении платежей для аккаунтов из РФ: https://habr.com/ru/articles/1034012
- vc.ru — оплата OpenRouter из России, статус на октябрь 2026: https://vc.ru/services/3299309-kak-popolnit-openrouter-iz-rossii
- Habr, конец 2026 — сводка по доступу из РФ: https://habr.com/ru/articles/1111496

**Portkey / Palo Alto**
- Feature Comparison (тарифы): https://portkey.ai/docs/product/product-feature-comparison
- Virtual Keys (хранение ключей): https://docs.portkey.ai/docs/virtual_key_old/product/ai-gateway/virtual-keys
- Secret References: https://portkey.ai/docs/product/enterprise-offering/secret-references
- Palo Alto Networks closes acquisition of Portkey, 29.05.2026: https://www.paloaltonetworks.com/company/press/2026/palo-alto-networks-completes-acquisition-of-portkey-to-secure-ai-agents
- GA Prisma AIRS AI Gateway, июль 2026: https://paloaltonetworks.com/blog/2026/07/announcing-general-availability-of-prisma-airs-ai-gateway

**Requesty**
- Pricing: https://requesty.ai/pricing.md
- BYOK: https://docs.requesty.ai/features/bring-your-own-keys
- MCP user keys / AES-256: https://docs.requesty.ai/features/mcp-user-keys

**TheRouter**
- Pricing: https://therouter.ai/pricing
- BYOK: https://therouter.ai/docs/guides/overview/auth/byok

**Cloudflare**
- AI Gateway pricing (обновлено 11.12.2026): https://developers.cloudflare.com/ai-gateway/reference/pricing/
- BYOK / Secrets Store (обновлено 04.11.2026): https://developers.cloudflare.com/ai-gateway/configuration/bring-your-own-keys/

**Vercel**
- AI Gateway pricing: https://vercel.com/docs/ai-gateway/pricing
- BYOK: https://vercel.com/docs/ai-gateway/authentication-and-byok/byok

**LiteLLM / Bifrost**
- LiteLLM pricing: https://www.litellm.ai/pricing
- Bifrost pricing: https://www.getmaxim.ai/pricing
- Bifrost providers / env-ключи: https://docs.getbifrost.ai/deployment-guides/config-json/providers
- Bifrost secret management: https://docs.getbifrost.ai/enterprise/secret-management

**Российские агрегаторы**
- AITUNNEL: https://aitunnel.ru/ ; оплата: https://aitunnel.ru/docs/payments
- ProxyAPI: https://proxyapi.ru/
- Polza.ai: https://polza.ai/pricing ; старт: https://polza.ai/docs/gaidy/getting-started
- VseGPT: https://vsegpt.ru/Docs/Tariffs
- Обзор 43 агрегаторов: https://vc.ru/reviews/3180374-agregatory-neirosetey-v-rossii-polnyy-razbor-i-aktualnye-modeli
- Оценки наценок: https://aipolezno.ru/posts/agregatory-neirosetey ; https://habr.com/ru/articles/1113016
