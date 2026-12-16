import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { execSync } from 'child_process';

/**
 * 🩺 AI Yak Harness Installer Doctor & Compatibility Analyzer
 *
 * Inspects a target repository (greenfield or large brownfield codebase)
 * before installing or updating AI Yak Harness, detects missing optional
 * dependencies and potential breakage risks, and provides safe defaults.
 */

const OPTIONAL_TOOLS = [
    {
        pkg: 'husky',
        purpose: 'автозапуск Git-хуков (.husky/pre-commit)',
        impact: 'без husky хуки не будут срабатывать автоматически на git commit',
    },
    {
        pkg: 'lint-staged',
        purpose: 'быстрая проверка только staged-файлов на pre-commit',
        impact: 'без lint-staged шаг автолинта staged-файлов будет пропущен',
    },
    {
        pkg: 'dpdm',
        purpose: 'проверка циклических зависимостей (check:circular)',
        impact: 'без dpdm команда npm run check:circular потребует загрузки из сети или упадёт в офлайне',
    },
    {
        pkg: 'knip',
        purpose: 'поиск мёртвого кода и неиспользуемых экспортов (check:dead-code)',
        impact: 'без knip гейт verify-dead-code не сможет проанализировать проект',
    },
    {
        pkg: '@playwright/test',
        purpose: 'строгие E2E-тесты (e2e/fixtures/)',
        impact: 'без @playwright/test папка e2e/fixtures/ не нужна и может давать лишние TS-ошибки',
    },
];

/**
 * Counts source files in src/ (up to a cap) to distinguish greenfield vs brownfield repos.
 */
function countSourceFiles(dir, cap = 500) {
    if (!fs.existsSync(dir)) return 0;
    let count = 0;
    const stack = [dir];

    while (stack.length > 0 && count < cap) {
        const current = stack.pop();
        let entries = [];
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') {
                continue;
            }
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(full);
            } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
                count++;
                if (count >= cap) break;
            }
        }
    }
    return count;
}

/**
 * Inspects target repository dependencies, scale, and potential compatibility risks.
 */
export function inspectTargetRepo(targetDir) {
    const resolved = path.resolve(targetDir);
    const pkgPath = path.join(resolved, 'package.json');
    let pkg = {};
    if (fs.existsSync(pkgPath)) {
        try {
            pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        } catch {
            pkg = {};
        }
    }

    const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const srcDir = path.join(resolved, 'src');
    const sourceCount = countSourceFiles(srcDir);
    const isBrownfield = sourceCount >= 20;
    const hasProfile = fs.existsSync(path.join(resolved, '.harness', 'repo-profile.json'));
    const hasPlaywright = Boolean(allDeps['@playwright/test'] || allDeps.playwright);
    const isEsm = pkg.type === 'module';

    const missingOptional = OPTIONAL_TOOLS.filter((tool) => !allDeps[tool.pkg]);
    const warnings = [];

    if (isBrownfield && !hasProfile) {
        warnings.push(
            `Обнаружена крупная кодовая база (${sourceCount}+ файлов в src/) без .harness/repo-profile.json: ` +
            `рекомендуется сразу сгенерировать профиль и использовать мягкий pre-commit (только --changed), чтобы не заблокировать коммиты старым техдолгом.`
        );
    }

    if (!isEsm && allDeps.eslint) {
        warnings.push(
            'В package.json не указано "type": "module": flat-конфиг configs/eslint.config.harness.js при подключении может требовать ESM или переименования в .mjs.'
        );
    }

    if (!allDeps.eslint) {
        warnings.push('ESLint не найден в зависимостях: из lint-staged и check будет исключён шаг eslint.');
    }

    if (!allDeps.vitest) {
        warnings.push('Vitest не найден в зависимостях: из lint-staged и check будет исключён шаг vitest.');
    }

    if (!allDeps.husky) {
        warnings.push('Husky не найден в зависимостях: скрипт "prepare": "husky" не будет добавлен, чтобы не сломать npm install.');
    }

    return {
        resolved,
        pkg,
        allDeps,
        sourceCount,
        isBrownfield,
        hasProfile,
        hasPlaywright,
        isEsm,
        missingOptional,
        warnings,
    };
}

/**
 * Prints a human-friendly diagnostic summary before install/update.
 */
export function printDiagnosticReport(report, isUpdate) {
    const scaleLabel = report.isBrownfield
        ? `Крупная кодовая база (${report.sourceCount}+ исходников)`
        : `Свежая / компактная репа (${report.sourceCount} исходников)`;

    console.log(`  🩺 Масштаб: ${scaleLabel}`);
    console.log(`  📦 Режим модуля: ${report.isEsm ? 'ESM ("type": "module")' : 'CommonJS / не указан'}`);

    if (report.warnings.length > 0) {
        console.log('\n  ⚠️  Предупреждения совместимости:');
        for (const w of report.warnings) {
            console.log(`     • ${w}`);
        }
    }

    if (report.missingOptional.length > 0) {
        console.log('\n  🧩 Отсутствуют опциональные инструменты (не критично, но ограничивает часть гейтов):');
        for (const tool of report.missingOptional) {
            console.log(`     • ${tool.pkg} — ${tool.purpose} (${tool.impact})`);
        }
        const installList = report.missingOptional.map((t) => t.pkg).join(' ');
        console.log(`     💡 При желании можно доустановить: npm i -D ${installList}`);
    }
}

/**
 * Asks interactive yes/no question with default fallback.
 */
function askYesNo(rl, question, defaultYes = true) {
    const hint = defaultYes ? '[Y/n]' : '[y/N]';
    return new Promise((resolve) => {
        rl.question(`  👉 ${question} ${hint}: `, (answer) => {
            const trimmed = answer.trim().toLowerCase();
            if (!trimmed) return resolve(defaultYes);
            if (trimmed === 'y' || trimmed === 'yes' || trimmed === 'д' || trimmed === 'да') return resolve(true);
            if (trimmed === 'n' || trimmed === 'no' || trimmed === 'н' || trimmed === 'нет') return resolve(false);
            return resolve(defaultYes);
        });
    });
}

/**
 * Resolves installation options interactively (if TTY and not --yes) or safely automatically.
 */
export async function resolveInstallOptions(report, flags = {}) {
    const { yes = false, updateOnly = false, installE2e = undefined } = flags;

    const defaults = {
        installCore: true,
        installHooks: true,
        hookMode: report.isBrownfield ? 'safe' : 'strict',
        installCi: true,
        installE2e: typeof installE2e === 'boolean' ? installE2e : report.hasPlaywright,
        initProfile: true,
        installDeps: [],
    };

    const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !yes);
    if (!isInteractive) {
        return defaults;
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        console.log('\n  🎛️  Настройка установки/обновления (Enter = значение по умолчанию):');
        const installCore = await askYesNo(
            rl,
            updateOnly
                ? 'Обновить скрипты, скиллы и конфиги харнесса (без перезаписи ваших правил)?'
                : 'Установить скрипты, скиллы и конфиги харнесса?',
            true
        );
        const installHooks = await askYesNo(rl, 'Обновить .husky/pre-commit?', true);
        let hookMode = defaults.hookMode;
        if (installHooks && report.isBrownfield) {
            const useSafeHook = await askYesNo(
                rl,
                'Использовать мягкий pre-commit (только --changed гейты, чтобы не блокировать legacy-код)?',
                true
            );
            hookMode = useSafeHook ? 'safe' : 'strict';
        }
        const installCi = await askYesNo(rl, 'Установить/обновить .github/workflows/ci-quality-gate.yml?', true);
        const wantsE2e = await askYesNo(
            rl,
            report.hasPlaywright
                ? 'Установить/обновить E2E-фикстуры Playwright (e2e/fixtures/)?'
                : 'Playwright не найден. Всё равно скопировать шаблоны e2e/fixtures/?',
            report.hasPlaywright
        );
        const initProfile = await askYesNo(
            rl,
            'Сгенерировать/актуализировать .harness/repo-profile.json (overrides и baseline сохраняются)?',
            true
        );

        const installDeps = [];
        const coreDevTools = report.missingOptional.filter((t) => ['husky', 'lint-staged', 'dpdm', 'knip'].includes(t.pkg));
        if (coreDevTools.length > 0) {
            const names = coreDevTools.map((t) => t.pkg).join(' ');
            const shouldInstallDeps = await askYesNo(
                rl,
                `Доустановить недостающие devDependencies (${names}) через npm i -D?`,
                false
            );
            if (shouldInstallDeps) {
                installDeps.push(...coreDevTools.map((t) => t.pkg));
            }
        }

        return {
            installCore,
            installHooks,
            hookMode,
            installCi,
            installE2e: wantsE2e,
            initProfile,
            installDeps,
        };
    } finally {
        rl.close();
    }
}

/**
 * Optionally installs selected devDependencies without crashing the whole setup on failure.
 */
export function tryInstallMissingDeps(targetDir, depsList) {
    if (!Array.isArray(depsList) || depsList.length === 0) return false;
    console.log(`\n  📦 Установка опциональных devDependencies: ${depsList.join(' ')}...`);
    try {
        execSync(`npm install -D ${depsList.join(' ')}`, { cwd: targetDir, stdio: 'inherit' });
        console.log('  ✅ Зависимости успешно установлены.');
        return true;
    } catch (err) {
        console.warn(`  ⚠️ Не удалось автоматически установить зависимости (${err.message}). Можно установить вручную позже.`);
        return false;
    }
}
