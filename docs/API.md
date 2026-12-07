# Agent Studio v5 — контракт API

Единый контракт между сервером (`server/`), веб-клиентом (`public/`), Telegram Mini App (`public/tg/`) и общим модулем маскирования (`shared/mask.js`). Все тела — JSON, все даты — ISO 8601 UTC, деньги — числа в долларах США (`costUsd`).

## Общие правила

- Сессия — cookie `sid` (httpOnly, SameSite=Strict, Secure в production). Клиент её не читает.
- Любой не-GET запрос к `/api/**` от залогиненного пользователя несёт заголовок `X-CSRF-Token: <csrf>`. `csrf` приходит в ответах `GET /api/auth/state`, `POST /api/auth/login`, `.../verify`, `POST /api/setup`, `POST /api/invites/:token/accept`, `POST /api/tg/auth`.
- Ошибки: HTTP 4xx/5xx и тело `{ "error": { "code": "<код>", "message": "<текст по-русски для пользователя>" } }`. Коды: `unauthorized`, `forbidden`, `csrf`, `not_found`, `validation`, `rate_limited`, `locked`, `stepup_required`, `budget_exceeded`, `conflict`, `setup_done`, `internal`.
- Окно подтверждения: сразу после входа (пароль, passkey, первичная настройка, принятие приглашения) действия со step-up 5 минут проходят без повторного подтверждения; подтверждение паролем или passkey тоже открывает окно на 5 минут. Сессии Telegram такого окна не получают.
- `stepup_required` (HTTP 403) означает: нужно свежее подтверждение. В теле ошибки есть `error.method`: `"passkey"` — `POST /api/auth/stepup/options` → `navigator.credentials.get` → `POST /api/auth/stepup/verify`, затем повторить исходный запрос (подтверждение действует 5 минут); `"password"` — у пользователя нет ни одного passkey, нужно повторить исходный запрос с `"password": "<пароль>"` в теле. Неверный пароль даёт снова 403 `stepup_required` с `message: "Неверный пароль"`.
- Маскирование: клиент ОБЯЗАН прогнать через `shared/mask.js` до отправки любой свободный текст — задачу, `feedback` для replan, `note` для rerun (`mask(text, state)` → `{ text, state, found }`, где `found: [{ type, token, label }]`, а `summarize(found)` даёт строку вида «1 номер карты, 1 телефон»). `state` (`{ v: 1, map, rev, counters }`) хранится в `localStorage` под ключом `mask:<runId>` (до создания run — во временном ключе, затем переложить) и при показе/скачивании значения подставляются обратно (`unmask`). Сервер повторно маскирует всё, что уходит в Anthropic API (второй слой; новые находки получают токены вида `[ТИП-S1]`). Токены имеют вид `[КАРТА-1]`, `[ТЕЛЕФОН-2]` и т. п.

## Объекты

```text
User      { id, email, name, role: "admin"|"member"|"viewer", status: "active"|"disabled",
            monthlyBudgetUsd, spentThisMonthUsd, hasPasskey, telegramLinked, createdAt, lastLoginAt }
Agent     { id, name, short, role, color, skill, model, artifacts: [string] }
          id ∈ jarvis, ba, sa, arch, dev, ui, qa, cr, doc
Run       { id, title, task, mode: "auto"|"manual"|"single", depth: "quick"|"standard"|"full",
            agents: [agentId]|null, visibility: "private"|"team",
            status: "planning"|"awaiting_approval"|"running"|"done"|"failed"|"stopped"|"rejected",
            plan: Plan|null, estimate: {lowUsd, highUsd}|null, costUsd,
            owner: {id, name}, createdAt, updatedAt, approvedAt, approvedVia, finishedAt, error,
            legacy: boolean }   // legacy=true — прогон импортирован из архива v4 (только чтение)
Plan      { summary, excluded: [{agent, reason}], steps: [PlanStep] }
PlanStep  { id: "s1", agent, title, instructions, dependsOn: ["s0"], artifacts: [string], criteria: [string] }
Step      { id, runId, planId, idx, agent, title, status: "pending"|"running"|"review"|"rework"|"accepted"|"failed"|"skipped",
            round, model, dependsOn, criteria: [string], costUsd, tokensIn, tokensOut,
            review: {accepted, remarks:[string], summary}|null, startedAt, finishedAt }
          // planId — id шага в плане ("s1"); id — внутренний id шага прогона. dependsOn ссылается на planId.
Artifact  { id, runId, stepId, key, name, kind: "md"|"html"|"yaml"|"csv"|"txt", version, createdAt, content? }
Event     { id, runId, ts, type, data }   // см. «События»
Invite    { id, email, role, monthlyBudgetUsd|null, createdAt, expiresAt, usedAt|null, revokedAt|null, createdBy: "<имя>"|null }
```

## Первичная настройка и вход

| Метод | Путь | Тело → Ответ |
|---|---|---|
| GET | `/api/auth/state` | → `{ setupRequired, user: User\|null, csrf\|null, telegramBot: "<username>"\|null, rpId }` |
| POST | `/api/setup` | `{ token, email, name, password }` → `{ user, csrf }`. Только пока пользователей нет; `token` = переменная окружения `SETUP_TOKEN`. Иначе 409 `setup_done`. |
| POST | `/api/auth/login` | `{ email, password }` → `{ user, csrf }`. 401 при ошибке. 423 `locked`: 10 неудач с одного адреса за 15 минут для этой почты или 50 неудач со всех адресов за час — ответ одинаков для существующих и несуществующих адресов; вход по passkey блокировкой не затрагивается. 429 `rate_limited` — лимит частоты по адресу (10 в минуту). |
| POST | `/api/auth/logout` | → `{ ok: true }` |
| POST | `/api/auth/logout-all` | → `{ ok: true }` (закрывает все сессии пользователя) |
| POST | `/api/auth/passkey/register/options` | `{}` → `PublicKeyCredentialCreationOptionsJSON` (сессия + step-up: окно после входа, пароль или существующий passkey) |
| POST | `/api/auth/passkey/register/verify` | `{ response, name }` → `{ ok, passkey: {id, name, createdAt} }` (step-up) |
| POST | `/api/auth/passkey/login/options` | `{}` → `PublicKeyCredentialRequestOptionsJSON` (discoverable, без email) |
| POST | `/api/auth/passkey/login/verify` | `{ response }` → `{ user, csrf }` |
| POST | `/api/auth/stepup/options` | `{}` → `PublicKeyCredentialRequestOptionsJSON` (ключи текущего пользователя) |
| POST | `/api/auth/stepup/verify` | `{ response }` → `{ ok, validUntil }` |
| POST | `/api/invites/check` | `{ token }` → `{ email, role, valid, expiresAt }` |
| POST | `/api/invites/accept` | `{ token, name, password }` → `{ user, csrf }`. 410 — ссылка недействительна; 409 — уже использована (в том числе при одновременном принятии) |

Токен приглашения передаётся только в теле: пути запросов попадают в журналы прокси. Старые формы `GET /api/invites/:token` и `POST /api/invites/:token/accept` пока работают для совместимости.

Браузерная библиотека WebAuthn отдаётся сервером как `/vendor/simplewebauthn-browser.js` (UMD, глобал `SimpleWebAuthnBrowser`: `startRegistration({ optionsJSON })`, `startAuthentication({ optionsJSON })`).

Пароль: не короче 12 символов. Ответ на ошибку валидации — 400 `validation` с понятным текстом.

## Профиль

| Метод | Путь | Тело → Ответ |
|---|---|---|
| GET | `/api/me` | → `{ user, passkeys: [{id, name, createdAt, lastUsedAt}] }` |
| DELETE | `/api/me/passkeys/:id` | → `{ ok }` (step-up) |
| POST | `/api/me/password` | `{ current, next, revokeFactors? }` → `{ ok }`. Закрывает все прочие сессии; `revokeFactors: true` дополнительно удаляет все passkey и привязку Telegram («меня взломали»). |
| POST | `/api/me/telegram/link` | `{}` → `{ code, deepLink, expiresAt }` (step-up; deepLink = `https://t.me/<bot>?start=link_<code>`, 10 минут) |
| DELETE | `/api/me/telegram` | → `{ ok }` |

## Агенты и прогоны

| Метод | Путь | Тело → Ответ |
|---|---|---|
| GET | `/api/agents` | → `{ agents: [Agent] }` |
| GET | `/api/runs?scope=mine\|team\|all` | → `{ runs: [Run без plan] }`, новые сверху, 100 шт. `all` — только админ. |
| POST | `/api/runs` | `{ task, mode, depth, agents?, agent?, visibility?, images? }` → `{ run }` (status `planning`). `images` — до 4 скриншотов `{ mediaType: "image/png"\|"image/jpeg", data: base64, redaction: { auto, manual, ocr: "ok"\|"unavailable"\|"failed", confirmed: true } }`, каждый до 1,5 МБ и до 2000 px по стороне, тело запроса до 9 МБ (сессия и роль проверяются до чтения тела: без входа — 401, наблюдателю — 403, без разбора 9 МБ). Персональные данные на скриншотах закрашиваются на устройстве (`public/js/shots.js`: распознавание текста в браузере + `Mask.spans` + ручная правка); без `confirmed: true` — 400. Политика администратора (`/api/admin/settings`): скриншоты выключены — 403; включено «только после автопоиска» (по умолчанию) — `ocr` не `"ok"` → 400. Сервер не может проверить саму закраску — она на устройстве. Сервер проверяет формат и контрольные суммы (PNG: CRC каждого блока, обязателен IDAT; JPEG: все маркеры, включая промежутки между сканами, до EOI) и вырезает метаданные: в PNG остаются только IHDR, PLTE, tRNS, gAMA, cHRM, sRGB, IDAT, IEND; длина служебных блоков проверяется; в JPEG остаются только SOFn, DHT, DAC, DQT, DRI, SOS и APP0 «JFIF» без миниатюры (APP-блоки, комментарии, зарезервированные маркеры вырезаются); всё после конца изображения отбрасывается; в журнал пишутся только счётчики закраски. Скриншоты получают JARVIS при планировании и агенты шагов, кроме ревьюера кода (если администратор выключил скриншоты — не уходят и у начатых прогонов); приёмка и итог — без них; оценка стоимости учитывает их токены (ширина × высота / 750). Для `mode:"single"` обязателен `agent`; план из одного шага утверждается сам (если не хватает бюджета — остаётся ждать утверждения). Для `manual` — `agents` (непустой список). `task` уже замаскирован клиентом; всё, что клиент пропустил, сервер маскирует до записи (токены `[ТИП-S1]`). 402 — нет бюджета даже на планирование; 429 — уже идёт максимум прогонов (по умолчанию 3 на пользователя, 12 на студию). |
| GET | `/api/runs/:id` | → `{ run, steps: [Step], artifacts: [Artifact без content] }`; `run.images` — `[{ idx, mediaType, width, height, bytes }]` |
| GET | `/api/screenshots/policy` | → `{ enabled, requireOcr, maxCount }` — политика скриншотов для интерфейса (скрыть скрепку, требовать автопоиск). Любой вошедший пользователь. |
| GET | `/api/runs/:id/images/:idx` | → закрашенный скриншот (`image/png` или `image/jpeg`, `Cache-Control: no-store`) — тем, кто может читать прогон; иначе 404 |
| GET | `/api/runs/:id/events` | SSE, см. ниже. Поддерживает `Last-Event-ID`. |
| POST | `/api/runs/:id/approve` | `{ removeSteps?: ["s3"], via: "web"\|"telegram", password?, initData? }`. Веб: step-up обязателен → `{ run }`. Telegram (только сессия Mini App + свежий `initData`): план сразу НЕ утверждается — ответ 202 `{ pending: "telegram_confirm", message, run }`, бот присылает в чат одноразовую кнопку «✅ Утвердить план» (10 минут), утверждение происходит по её нажатию владельцем. 402 `budget_exceeded`, если оценка больше остатка бюджета с учётом резерва идущих прогонов; 429 — лимит активных прогонов. |
| POST | `/api/runs/:id/replan` | `{ feedback }` → `{ run }` (снова `planning` → `awaiting_approval`); `feedback` маскируется клиентом и сервером; 402, если нет бюджета на планирование |
| POST | `/api/runs/:id/reject` | → `{ run }` |
| POST | `/api/runs/:id/stop` | → `{ run }` |
| POST | `/api/runs/:id/steps/:stepId/rerun` | `{ note? }` → `{ run }` (шаг и все зависимые снова `pending`); 402, если оценка повтора больше остатка бюджета |
| PATCH | `/api/runs/:id` | `{ visibility }` → `{ run }` (владелец) |
| DELETE | `/api/runs/:id` | → `{ ok }` (владелец или админ, step-up) |
| GET | `/api/artifacts/:id` | → `{ artifact }` (с `content`) |
| GET | `/api/runs/:id/bundle` | → `{ run, artifacts: [Artifact с content] }` — клиент сам собирает .md/.zip и снимает маски |

Права: владелец видит и меняет свои прогоны; `team`-прогоны видят все активные пользователи; `viewer` не создаёт прогоны; админ видит всё.

Бюджет: суммы в API — доллары США числом, на сервере хранятся и сравниваются в целых микродолларах (1 USD = 1 000 000, округление HALF_UP). Утверждённый прогон резервирует свою верхнюю оценку до завершения: остаток = лимит − израсходовано за месяц − резерв идущих прогонов. Расход учитывается и при остановке или ошибке (частичный ответ модели).

## События (SSE `GET /api/runs/:id/events`)

Формат: `id: <eventId>\nevent: <type>\ndata: <JSON>\n\n`. В каждом `data`-объекте есть `ts` (время события, ISO 8601). При подключении сервер повторяет события после `Last-Event-ID` (или все, если заголовка нет) — у повторённых событий `replay: true`; затем шлёт `event: sync` с `{ lastId, ts }` (дальше идут только живые события — клиент включает звуки и анимации после `sync`). Пинг `event: ping` каждые 20 с. При остановке сервера поток закрывается; клиент переподключается с `Last-Event-ID`.

| type | data |
|---|---|
| `run.status` | `{ status, error? }` |
| `plan.ready` | `{ plan, estimate, title }` — `title` — короткое название прогона от JARVIS |
| `step.status` | `{ stepId, status, round }`; при старте прогона для каждого шага ещё `planId, agent, title` |
| `step.delta` | `{ stepId, text }` — куски потокового ответа агента (НЕ сохраняются и не повторяются при переподключении) |
| `step.output` | `{ stepId, round, agent, text }` — полный ответ агента после завершения раунда (сохраняется; при переподключении/открытии из архива именно он восстанавливает чат) |
| `step.added` | `{ step: Step }` — JARVIS добавил шаг по ходу прогона (например, исправление кода после ревью) |
| `step.review` | `{ stepId, accepted, remarks, summary, round, forced }` — `forced: true`, если шаг принят принудительно после исчерпания раундов доработки |
| `artifact` | `{ artifact }` (без content) |
| `cost` | `{ runCostUsd, stepId, stepCostUsd }` |
| `log` | `{ text, level: "info"\|"warn"\|"error", agent? }` — журнал JARVIS |
| `run.done` | `{ summary, costUsd, status }` — `status`: `done` или `failed` |
| `sync` | `{ lastId, ts }` — конец повтора истории (не сохраняется) |
| `revoked` | `{ ts }` — доступ к прогону пропал (выход, отключение пользователя, отвязка Telegram, прогон стал приватным); сервер закрывает поток, переподключаться не нужно |

Права подписчика перепроверяются каждые 20 с и сразу при выходе, отключении пользователя, смене видимости. Не больше 8 потоков на пользователя (иначе 429).

## Кабинет администратора (роль admin; изменяющие запросы — step-up)

| Метод | Путь | Тело → Ответ |
|---|---|---|
| GET | `/api/admin/users` | → `{ users: [User] }` |
| PATCH | `/api/admin/users/:id` | `{ role?, status?, monthlyBudgetUsd?, name? }` → `{ user }` |
| GET | `/api/admin/invites` | → `{ invites: [Invite] }`, новые сверху, до 200 |
| POST | `/api/admin/invites` | `{ email, role, monthlyBudgetUsd? }` → `{ invite, link }` (ссылка показывается один раз, срок 72 ч) |
| DELETE | `/api/admin/invites/:id` | → `{ ok }` (отзыв: ставит `revokedAt`, ссылка перестаёт работать) |
| GET | `/api/admin/usage?month=YYYY-MM` | → `{ month, totalUsd, byUser: [{userId, name, costUsd, runs}], byModel: [{model, costUsd, tokensIn, tokensOut}] }` |
| GET | `/api/admin/audit?limit=100&before=<id>` | → `{ items: [{id, ts, user: {id, name, email}\|null, action, target, ip, details: object\|null}] }`, новые сверху |
| GET | `/api/admin/skills` | → `{ skills: [{agent, name, source: "db"\|"bundle"\|"builtin", version, bytes, updatedAt}] }` |
| GET | `/api/admin/skills/:agent` | → `{ agent, content, source, version }` |
| PUT | `/api/admin/skills/:agent` | `{ content }` → `{ ok, version }` |
| GET/PUT | `/api/admin/settings` | `{ globalMonthlyBudgetUsd, defaultUserBudgetUsd, screenshotsEnabled, screenshotsRequireOcr }`. `globalMonthlyBudgetUsd: null` — общего лимита нет. `screenshotsEnabled` — можно ли прикладывать скриншоты; `screenshotsRequireOcr` — только после автопоиска персональных данных на устройстве (по умолчанию оба `true`). Поля скриншотов в PUT необязательны (не переданы — не меняются), только `true`/`false`. PUT — с подтверждением паролем. |

## Telegram

| Метод | Путь | Тело → Ответ |
|---|---|---|
| POST | `/tg/webhook` | вебхук бота: секрет `TELEGRAM_WEBHOOK_SECRET` только в заголовке `X-Telegram-Bot-Api-Secret-Token` (старый адрес `/tg/webhook/:secret` принимается до перерегистрации). Обновления: `message` (привязка `/start link_<code>`), `callback_query` (кнопки «Утвердить план») |
| POST | `/api/tg/auth` | `{ initData }` → `{ user, csrf }` или 403 `forbidden` с `code: "not_linked"` в message, если аккаунт не привязан |
| GET | `/tg/` | Mini App (статические файлы `public/tg/`) |

`initData` проверяется по алгоритму Telegram: `secret_key = HMAC_SHA256(key="WebAppData", msg=bot_token)`, `hash = hex(HMAC_SHA256(key=secret_key, msg=data_check_string))`; `auth_date` не старше 1 часа (для approve — не старше 1 часа и сессия получена через Telegram).

## Переменные окружения

`MAX_ACTIVE_RUNS_PER_USER` (3), `MAX_ACTIVE_RUNS_TOTAL` (12), `TRUST_X_REAL_IP` (1 — брать адрес клиента из `X-Real-IP`; на Railway включено автоматически; `X-Forwarded-For` не используется), `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` (по умолчанию `https://api.anthropic.com`; в тестах — мок), `DATA_DIR` (по умолчанию `./data`; на Railway `/app/data`), `SETUP_TOKEN`, `SKILLS_KEY` (ключ расшифровки `skills/skills.enc`), `RP_ID`/`ORIGIN` (по умолчанию из `RAILWAY_PUBLIC_DOMAIN`), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (необязательно: если не задан, выводится из токена бота), `MODEL_OPUS`, `MODEL_SONNET`, `MODEL_HAIKU`, `LEGACY_SESSIONS_FILE` (импорт архива v4), `NODE_ENV`.

## Статика и безопасность страниц

- `GET /` → `public/index.html` (веб-студия). Всё из `public/` отдаётся как статика; `public/tg/` — Mini App по `/tg/`.
- `GET /shared/mask.js` → `shared/mask.js` (UMD, глобал `window.Mask`).
- `GET /vendor/simplewebauthn-browser.js` → UMD-сборка `@simplewebauthn/browser` (глобал `SimpleWebAuthnBrowser`).
- `GET /vendor/ocr/version.json` и `GET /vendor/ocr/<версия>/…` → tesseract.js (скрипт, воркер, ядро WebAssembly) и модели `rus` + `uzb` для распознавания текста на скриншотах в браузере; путь с версией, `Cache-Control: immutable` на год. Внешних CDN нет.
- `GET /js/shots.js` → редактор скриншотов (глобал `window.Shots`), общий для веб-студии и Mini App.
- `GET /proto/:artifactId` → HTML-прототип (артефакт `kind: "html"`) для показа в `<iframe src="/proto/<id>" sandbox="allow-scripts allow-forms">` или в новой вкладке. Ответ идёт с заголовком `Content-Security-Policy: sandbox allow-scripts allow-forms; …` — прототип исполняется в изолированном origin и не видит cookie и API студии. Данные в прототипе — в замаскированном виде.
- CSP основных страниц: `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; manifest-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`. `'wasm-unsafe-eval'` разрешает только компиляцию WebAssembly (распознавание текста), не `eval` JS. Значит: никаких inline `<script>` и атрибутов-обработчиков (`onclick=` и т. п.) — только внешние JS-файлы и `addEventListener`; `iframe srcdoc` с прототипом не сработает — используйте `/proto/:id`.
