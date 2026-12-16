# ⚡ AI Engineering Harness Rules (Universal Standard)

> **Golden Reference:** [AI Yak Harness Golden Standard](https://github.com/borissmiyan/ai-yak-harness) (`borissmiyan/ai-yak-harness`).  
> **Philosophy:** *«Промпт — рекомендация, Харнесс — детерминированный Hard Gate»*.

---

## 🛑 HARD CONSTRAINTS FOR AI AGENTS (Targeted & Deterministic)

1. **MANDATORY VERIFICATION DISCIPLINE:**
   Перед тем как заявить о выполнении задачи или предоставить финальный ответ пользователю, агент ОБЯЗАН выполнить и подтвердить с 0 ошибок:
   - `npm run check` (Строгая проверка типов `tsc`, правил линтера `eslint` и 100% прохождение всех тестов `vitest`).
   - `npm run build` (Чистая компиляция production-бандла).
   - **REMOTE CI GATE:** После `git push` агент обязан запустить `npm run verify:remote` (или пушить через `npm run push:verify`) и подтвердить код выхода 0 (`success`) удаленного CI Quality Gate. Завершать задачу без успешного удаленного CI запрещено.

2. **ANTI-TEST TAMPERING & DEPENDENCY FREEZE GATE:**
   - **СТРОГО ЗАПРЕЩЕНО** изменять существующие тесты (`*.test.*`, `*.spec.*`), чтобы заставить сломанный код пройти проверки. Тесты — неизменяемая истина.
   - **DEPENDENCY FREEZE:** Агентам запрещено самовольно добавлять или менять зависимости в `"dependencies"` во избежание галлюцинаций пакетов (Package Hallucination) и Supply Chain атак.
   - Любая модификация тестов без флага `ALLOW_TEST_MUTATION=true` или зависимостей без `ALLOW_DEP_MUTATION=true` блокируется pre-commit хуком и CI.

3. **SCOPE LOCK & DIFF BUDGET:**
   - Изменяйте **только** файлы, прямо требуемые задачей. Никакого непрошенного рефакторинга соседнего кода.
   - Ограничение на один коммит: не более **450 строк кода** и не более **10 файлов** (контролируется `scripts/verify-diff-budget.mjs`). Обход только по явному флагу человека `ALLOW_LARGE_DIFF=true`.

4. **ARCHITECTURAL DECISIONS (ADRs) & PROJECT CONTEXT:**
   - Перед проектированием и архитектурным выбором агент ОБЯЗАН свериться с `.planning/CONTEXT.md` и существующими ADR в `.planning/decisions/`.
   - Любое новое ключевое архитектурное решение фиксируется в `.planning/decisions/D-XX-<slug>.md` по шаблону `TEMPLATE.md`.

5. **FOLDER-SCOPED RULES (LAZY LOADING):**
   - Соблюдайте локальные правила `AGENTS.md` в подпапках проекта (`src/services/AGENTS.md`, `src/shared/ui/AGENTS.md`, `src/features/AGENTS.md`, `src/types/AGENTS.md`, `src/db/AGENTS.md`, `src/utils/AGENTS.md`).
   - Агент обязан считывать их по требованию (on-demand) при переходе к работе над файлами в соответствующей директории.

6. **DESIGN SYSTEM COMPLIANCE & COMPONENT REGISTRY:**
   - Перед созданием любого нового UI-компонента агент ОБЯЗАН проверить `COMPONENTS.md`. Если компонент уже существует — переиспользовать его. Запрещено плодить дубликаты!
   - Строго следовать токенам `DESIGN-AI.md` и никогда не нарушать запреты из `ANTIPATTERNS.md`.
   - **Запрет сырых эмодзи в JSX:** Не использовать символы (⚡, 📝, 🟢, 🛡️, etc.) в UI разметке. Использовать только векторные SVG-иконки из `lucide-react`.

7. **RESOURCE HYGIENE & ZERO LEAKS:**
   - Все `URL.createObjectURL()` обязаны иметь парный `URL.revokeObjectURL()` в cleanup.
   - Все слушатели событий `addEventListener` в `useEffect` обязаны иметь cleanup `removeEventListener` или `AbortController`.
   - Все таймеры `setInterval` обязаны иметь `clearInterval`.
   - Проверяется гейтом `npm run check:hygiene` (`scripts/verify-resource-hygiene.mjs`).

8. **COMPONENT ARCHITECTURE, HOOK GUARD & .TSX SIZE DOCTRINE (ADR D-04):**
   - **Единый источник истины:** Все числовые лимиты зафиксированы в `configs/harness-limits.json`. Исключения регистрируются ТОЛЬКО в `configs/budget-exceptions.json` (любые inline-комментарии `// @component-budget-ignore` запрещены).
   - **Индустриальная градация размера `.tsx` (чистых строк кода):**
     * **50–150 строк (UI-Kit):** Presentational (глупые) компоненты — кнопки, инпуты, карточки, простые модалки. Читаются за 10 секунд без скролла.
     * **150–250 строк (Золотой стандарт):** Smart/Container компоненты, экраны, виджеты, формы. Связка данных и верстки.
     * **300 строк (Желтая зона / Tech Debt):** Предупреждение линтера (`max-lines: warn` на 300 строк, функция компонента до 200 строк). Автоматический сигнал к декомпозиции.
     * **500 строк (Красная зона / Hard Emergency Ceiling):** Жесткий потолок (блокировка пре-коммита и CI `scripts/verify-component-budget.mjs`, ESLint `error` на 500 строк).
   - **Hook Guard (`**/use*.ts`):**
     * Запрещено превращать хуки в «мусорную корзину» компонентов.
     * Лимиты чистых строк: **150 строк (предупреждение линтера)**, **250 строк (жесткий потолок / ошибка CI)**.
     * Если хук разрастается — колоцируйте локальный стейт или декомпозируйте на независимые субхуки (`useFeatureFilters`, `useFeaturePagination`).
   - **Внимание LLM (Attention Drift):** Раздувание `.tsx` свыше 300–400 строк размывает контекстное окно модели, приводит к потере контекста, незакрытым JSX-тегам, случайной поломке бизнес-логики при верстке и перерасходу токенов в 3–5 раз.
   - **3 обязательных правила декомпозиции:**
     1. *Вынос логики в кастомный хук (`use<ComponentName>.ts`):* если в компоненте > 3 `useState`, есть `useEffect` или 4–5 обработчиков — выносить логику в хук (-30..50% объема файла).
     2. *Выселение статики и чистых функций (`utils.ts`, `constants.ts`, `types.ts`):* всё, что не зависит от жизненного цикла React.
     3. *Изоляция тяжелых фрагментов JSX (Sub-components):* логические блоки верстки длиннее 40–50 строк выносить в `FeatureHeader.tsx`, `FeatureFilter.tsx` и др. Запрещено объявлять вложенные компоненты в теле функции (`react/no-unstable-nested-components`).
   - **Мемоизация списочных компонентов:** Все компоненты списков и карточек (`*Card.tsx`, `*Row.tsx`, `*Item.tsx`) обязаны быть обернуты в `React.memo` (контролируется `scripts/verify-memoization.mjs`).

9. **HERMETIC & DETERMINISTIC TESTING:**
   - Все тесты обязаны быть офлайн-герметичными (`process.env.TZ = 'UTC'`).
   - Любой незамоканный сетевой вызов (`fetch`) блокируется с исключением `[Hermetic Test Violation]`.
   - Для генерации моковых данных используйте детерминированные фабрики с фиксированным сидом (`createPrng` / Mulberry32).

10. **ОБЯЗАТЕЛЬНЫЙ 5-ЭТАПНЫЙ ЦИКЛ РАЗРАБОТКИ (ВСЕГДА И ДЛЯ ВСЕХ ЗАДАЧ):**
   1. **Этап 1: Research (Исследователь):** Анализ AST-графа, типов, моделей БД и инвариантов перед написанием плана.
   2. **Этап 2: Plan & Spec (Проектировщик):** Формирование плана с TDD-микрошагами (2–5 мин), границами скоупа (Non-Goals) и оценкой Diff Budget (< 450 строк).
   3. **Этап 3: Adversarial Critic Gate (Сомневающийся Агент):** Допрос плана независимым сомневающимся аудитором по 7 фильтрам (`skills/adversarial-critic/SKILL.md`). **Код СТРОГО ЗАБЛОКИРОВАН до вердикта `APPROVED`**.
   4. **Этап 4: TDD Execution (Разработчик):** Реализация циклами Red-Green-Refactor под контролем pre-commit хуков и лимита диффа.
   5. **Этап 5: Deterministic Verification (Приемка):** Обязательное подтверждение `npm run check` и `npm run build` с 0 ошибок, а после `git push` — `npm run verify:remote` (код выхода 0).

11. **STRYKER MUTATION & SNYK SECURITY ON-DEMAND POLICY:**
   - **СТРОГИЙ ЗАПРЕТ АВТОЗАПУСКА:** Инструменты мутационного тестирования Stryker CLI (`npm run test:mutate`) и сканер безопасности Snyk (`npm run check:security:snyk`) СТРОГО ЗАПРЕЩЕНО запускать автоматически в pre-commit, `npm run check`, `npm run build` или при общих фразах («давай», «делай», «погнали»).
   - **ПРАВИЛО НАПОМИНАНИЯ (ON-DEMAND REMINDER):** Агент обязан лишь ненавязчиво напоминать разработчику (Борису), что при необходимости глубокой проверки он может запустить Stryker CLI или Snyk.
   - **ЯВНАЯ КОМАНДА ДЛЯ ЗАПУСКА:** Агент запускает `npm run test:mutate` ТОЛЬКО по прямой явной команде: «запусти Stryker CLI» (или «запусти мутационные тесты»). Агент запускает `npm run check:security:snyk` ТОЛЬКО по прямой явной команде: «запусти Snyk» (или «запусти проверку Snyk»).

12. **TELEGRAM BOT & MINI APP (TMA) ENGINEERING & SECURITY DOCTRINE:**
   - **Secret Isolation:** `BOT_TOKEN`, webhook secrets и API ключи ботов хранятся СТРОГО в `.env`, `.dev.vars` (оба обязаны быть в `.gitignore`), либо в Secrets Store платформ (напр. `wrangler secret put BOT_TOKEN`). Категорически запрещено помещать секреты в `wrangler.toml [vars]`, клиентский бандл (`VITE_TELEGRAM_BOT_TOKEN`) или использовать их в качестве fallback в коде (`process.env.BOT_TOKEN || 'raw'`).
   - **TMA Cryptographic Trust Boundary:** Любой бэкенд TMA (Cloudflare Workers, Supabase Edge Functions, Node.js) ОБЯЗАН валидировать подпись `initData` по алгоритму HMAC-SHA256 с использованием `BOT_TOKEN` перед обработкой `user_id`. Принимать `user_id` или `initDataUnsafe` из фронтенда на веру строго запрещено.
   - **Bot Reply Keyboards Doctrine (D-03):** Постоянные пользовательские меню и действия в боте должны размещаться под полем ввода (`Keyboard`), а не спамить сообщениями в чат. Любые inline-кнопки обязаны немедленно вызывать `await ctx.answerCallbackQuery()`.
   - **TMA Lifecycle & Viewport Hygiene:** При монтировании инициализировать `WebApp.ready()` и `WebApp.expand()`. При размонтировании экранов — очищать `MainButton.hide()`, `BackButton.hide()` и слушатели событий.
   - **Timezone & Session Hygiene:** Все таймеры викторин, сессии и утренние напоминания обязаны учитывать локальные часовые пояса пользователей и иметь явную очистку по таймауту/выходу.

13. **ESM RUNTIME HYGIENE & ARTIFACT PRE-FLIGHT VERIFICATION:**
   - **ESM Naked Globals:** В проектах с `"type": "module"` строго запрещено прямое обращение к CJS-глобалам `__dirname` и `__filename`. Они обязаны вычисляться через `fileURLToPath(import.meta.url)` или `import.meta.dirname` (проверяется `npm run check:esm` / `scripts/verify-esm-and-path-hygiene.mjs`).
   - **Path Geometry & Bundle Depth:** Запрещены слепые относительные переходы `path.join(__dirname, '../../...')` в серверных/Electron-модулях без валидации `fs.existsSync` или использования `app.getAppPath()`, так как глубина директории после бандлинга (`dist/`, `dist-electron/`) смещается относительно исходников.
   - **Network Endpoint Fallback Hygiene:** Запрещено хардкодить `http://localhost:<port>` в UI-компонентах без строгой изоляции окружения (`isRemote`) во избежание `ERR_CONNECTION_REFUSED`.
   - **Artifact Pre-Flight & Smoke Gate:** В десктопных приложениях сборка обязана верифицироваться гейтом `npm run check:smoke` (`scripts/verify-electron-smoke.mjs`), подтверждающим синтаксическую валидность `preload.cjs`, главного процесса и целостность встроенных ассетов.

14. **BATCH PUSH PROTOCOL & FAST FEEDBACK DOCTRINE:**
   - **Защита от очередей CI:** Запрещено пушить каждый микро-коммит или промежуточный файл по отдельности. Это перегружает раннеры GitHub Actions и растягивает итерации на 20–30 минут.
   - **Локальные коммиты пакетом:** Все микро-шаги TDD выполняются и коммитятся локально (проверка pre-commit занимает 10–15 секунд).
   - **Единый пуш и верификация:** Команда отправки в удаленный репозиторий (`npm run push:verify` или `git push && npm run verify:remote`) выполняется **СТРОГО ОДИН РАЗ в самом финале всей задачи**, отправляя всю пачку коммитов за один прогон CI (~2–3 минуты).

15. **STARTING GUIDE & PROJECT BOOTSTRAP KICKOFF DOCTRINE:**
   - Любой новый проект в экосистеме AI Yak Harness обязан инициализироваться через интерактивный мастер `.agents/skills/starting-guide/SKILL.md`.
   - Проект обязан последовательно пройти 6 фаз Kickoff (Product DNA -> Git Repo & CI/CD -> Database & Backend -> Hosting & Storage -> Frontend & Design -> AI Harness Injection).
   - При необходимости ручных действий со стороны человека (создание аккаунтов, ввод биллинга, получение API-ключей в сторонних дашбордах) агент обязан следовать протоколу **Human Action Handoff** с предоставлением четкой инструкции и шаблона для вставки секретов.

16. **AAA REAL-USER TESTING & ZERO SILENT FAILURES DOCTRINE:**
   - **No Blind Playwright Imports:** Все E2E-тесты обязаны импортировать `{ test, expect }` строго из `./fixtures/strictTest` (прямой импорт `@playwright/test` запрещен и блокируется `scripts/verify-test-quality.mjs` / `npm run check:test-quality`).
   - **Total Error Interception & Automated Backlog:** Фикстура `strictTest` автоматически перехватывает `pageerror`, `console.error`, `requestfailed`, `HTTP >= 400`, неожиданные `dialog`, тосты ошибок (`[data-error-toast="true"]`, `[data-toast-type="error"]`, `[data-sonner-toast][data-type="error"]`), `ErrorBoundary` и белый экран (`blank-screen`), валя тест и записывая детальную запись + скриншот в `test-results/E2E_ERROR_BACKLOG.md` и `test-results/e2e-error-backlog.json`.
   - **Zero Silent Swallowing & Flake Hacks:** Запрещены `.catch(() => false)` на проверках UI, немотивированные `test.skip` (только `// @allow-conditional-skip` для аппаратных ограничений вроде `window.gc`) и `waitForTimeout()`.
   - **Desktop + Mobile Real-Human Parity:** Критические пользовательские потоки обязаны прогоняться через реальные клики и навигацию на Desktop и Mobile (`Pixel 7`) вьюпортах, включая негативные сценарии (валидация, offline, auth guard, 404).
