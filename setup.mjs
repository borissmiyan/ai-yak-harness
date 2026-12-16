#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import {
    inspectTargetRepo,
    printDiagnosticReport,
    resolveInstallOptions,
    tryInstallMissingDeps,
} from './scripts/harness/installer-doctor.mjs';

/**
 * 🚀 AI Yak Harness Universal Installer & Project Synchronizer (v10)
 *
 * Поддерживает установку с нуля (свежая репа / огромная кодовая база) и безопасное
 * обновление без поломки существующего кода или зависимостей.
 *
 * Использование:
 *   node setup.mjs                     - интерактивный выбор проекта
 *   node setup.mjs <путь_к_проекту>    - установка/обновление указанного проекта
 *   node setup.mjs --all [--yes]       - обновление всех соседних проектов
 *   node setup.mjs <путь> --doctor     - диагностика совместимости без изменений
 *   node setup.mjs <путь> --update     - режим бережного обновления
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function copyDirectoryOverwrite(srcDir, destDir) {
    if (!fs.existsSync(srcDir)) return 0;
    fs.mkdirSync(destDir, { recursive: true });
    let count = 0;

    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
        const srcPath = path.join(srcDir, entry.name);
        const destPath = path.join(destDir, entry.name);

        if (entry.isDirectory()) {
            count += copyDirectoryOverwrite(srcPath, destPath);
        } else {
            fs.copyFileSync(srcPath, destPath);
            try {
                fs.chmodSync(destPath, 0o755);
            } catch {}
            count++;
        }
    }
    return count;
}

export function hasHarnessInstalled(targetDir) {
    return fs.existsSync(path.join(targetDir, 'scripts', 'verify-diff-budget.mjs')) ||
           fs.existsSync(path.join(targetDir, '.husky', 'pre-commit')) ||
           fs.existsSync(path.join(targetDir, 'configs', 'harness-limits.json')) ||
           fs.existsSync(path.join(targetDir, 'AGENTS.md'));
}

export function discoverSiblingProjects() {
    const parentDir = path.resolve(__dirname, '..');
    const currentRepoName = path.basename(__dirname);
    const projects = [];

    try {
        const entries = fs.readdirSync(parentDir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === currentRepoName || entry.name === 'node_modules') {
                continue;
            }
            const candidatePath = path.join(parentDir, entry.name);
            if (fs.existsSync(path.join(candidatePath, 'package.json'))) {
                projects.push({
                    name: entry.name,
                    path: candidatePath,
                    hasHarness: hasHarnessInstalled(candidatePath),
                });
            }
        }
    } catch {
        // Доступ к родительской папке ограничен
    }

    return projects;
}

function buildSafePreCommitHook() {
    return `#!/usr/bin/env sh
set -e

node scripts/verify-no-test-tampering.mjs
node scripts/verify-diff-budget.mjs
node scripts/verify-no-secrets.mjs
node scripts/verify-no-debug-leftovers.mjs
if [ -f .harness/repo-profile.json ]; then
  node scripts/harness-profile.mjs --check
fi
if [ -f .harness/learned-rules.json ]; then
  node scripts/harness-learn.mjs --verify-fixtures
fi
node scripts/harness-run.mjs --changed
node scripts/verify-component-budget.mjs --staged
node scripts/verify-design-system.mjs --staged
if [ -f node_modules/.bin/lint-staged ]; then
  npx lint-staged
fi
`;
}

function updatePackageJsonSafely(resolvedTarget, pkgPath, report) {
    const pkgRaw = fs.readFileSync(pkgPath, 'utf-8');
    const pkg = JSON.parse(pkgRaw);
    pkg.scripts = pkg.scripts || {};

    const hasTypescript = Boolean(report.allDeps.typescript);
    const hasEslint = Boolean(report.allDeps.eslint);
    const hasVitest = Boolean(report.allDeps.vitest);
    const hasHusky = Boolean(report.allDeps.husky);

    const harnessScripts = {
        'check:types': 'tsc -b || tsc --noEmit',
        'check:circular': 'node scripts/verify-no-circular.mjs',
        'check:hygiene': 'node scripts/verify-resource-hygiene.mjs',
        'check:esm': 'node scripts/verify-esm-and-path-hygiene.mjs',
        'check:smoke': 'node scripts/verify-electron-smoke.mjs',
        'check:memo': 'node scripts/verify-memoization.mjs',
        'check:design': 'node scripts/verify-design-system.mjs',
        'check:security:antipatterns': 'node scripts/verify-security-antipatterns.mjs',
        'check:dead-code': 'node scripts/verify-dead-code.mjs',
        'check:schema-drift': 'node scripts/verify-schema-drift.mjs',
        'check:supabase-compliance': 'node scripts/verify-supabase-compliance.mjs',
        'db:pull-schema': 'node scripts/sync-schema-snapshot.mjs',
        'check:debug-leftovers': 'node scripts/verify-no-debug-leftovers.mjs',
        'check:large-files': 'node scripts/verify-no-large-files.mjs',
        'check:component-budget': 'node scripts/verify-component-budget.mjs',
        'check:test-quality': 'node scripts/verify-test-quality.mjs',
        'check:harness': 'node scripts/harness-run.mjs',
        'harness:profile': 'node scripts/harness-profile.mjs --write',
        'harness:probe': 'node scripts/harness-probe.mjs',
        'harness:learn': 'node scripts/harness-learn.mjs',
        'harness:run': 'node scripts/harness-run.mjs',
        'test:flaky': 'node scripts/test-flaky.mjs',
        'test:mutate': 'stryker run',
        'check:security:snyk': 'snyk test',
        'verify:remote': 'node scripts/verify-remote-ci.mjs',
        'push:verify': 'node scripts/verify-remote-ci.mjs --push',
        ...(hasHusky ? { 'prepare': 'husky' } : {}),
    };

    let scriptsAdded = 0;
    for (const [key, value] of Object.entries(harnessScripts)) {
        if (!pkg.scripts[key] || (key === 'check:dead-code' && pkg.scripts[key] === 'knip')) {
            pkg.scripts[key] = value;
            scriptsAdded++;
            console.log(`  ➕ Добавлен/обновлён npm script: "${key}": "${value}"`);
        }
    }

    if (!pkg.scripts.check) {
        const checkParts = [];
        if (hasTypescript) checkParts.push('tsc --noEmit');
        if (hasEslint) checkParts.push('eslint src');
        if (hasVitest) checkParts.push('vitest run');
        pkg.scripts.check = checkParts.length > 0 ? checkParts.join(' && ') : 'node scripts/harness-run.mjs';
        scriptsAdded++;
        console.log(`  ➕ Сформирован базовый unified check: "check": "${pkg.scripts.check}"`);
    }

    const lintStagedCmds = [];
    if (hasEslint) lintStagedCmds.push('eslint --fix');
    if (hasVitest) lintStagedCmds.push('vitest related --run');
    if (!pkg['lint-staged'] && lintStagedCmds.length > 0) {
        pkg['lint-staged'] = { '*.{ts,tsx}': lintStagedCmds };
        scriptsAdded++;
        console.log(`  ➕ Добавлена секция "lint-staged": [${lintStagedCmds.join(', ')}]`);
    }

    if (scriptsAdded > 0) {
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf-8');
        console.log(`  📝 Обновлен package.json (+${scriptsAdded} параметров).`);
    }
    return scriptsAdded;
}

export async function installOrUpdateProject(targetDir, cliOptions = {}) {
    const resolvedTarget = path.resolve(targetDir);
    const isUpdate = Boolean(cliOptions.updateOnly || hasHarnessInstalled(resolvedTarget));
    const actionLabel = isUpdate ? 'Обновление' : 'Первичная установка';
    const actionIcon = isUpdate ? '🔄' : '🚀';

    console.log('\n' + '='.repeat(70));
    console.log(`${actionIcon} [AI Yak Harness] ${actionLabel}: ${path.basename(resolvedTarget)}`);
    console.log(`📁 Директория: ${resolvedTarget}`);
    console.log('='.repeat(70));

    const pkgPath = path.join(resolvedTarget, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        console.error(`❌ Ошибка: В директории ${resolvedTarget} не найден package.json!`);
        return false;
    }

    const report = inspectTargetRepo(resolvedTarget);
    printDiagnosticReport(report, isUpdate);

    if (cliOptions.doctorOnly) {
        console.log('\n🩺 Режим --doctor: изменения на диск не вносились.');
        return true;
    }

    const options = await resolveInstallOptions(report, {
        yes: Boolean(cliOptions.yes),
        updateOnly: isUpdate,
    });

    if (options.installDeps.length > 0) {
        tryInstallMissingDeps(resolvedTarget, options.installDeps);
    }

    let modifiedElements = 0;

    // 1. Директории
    const dirsToCreate = [
        path.join(resolvedTarget, 'scripts'),
        path.join(resolvedTarget, '.husky'),
        path.join(resolvedTarget, '.github', 'workflows'),
        path.join(resolvedTarget, '.planning', 'decisions'),
        path.join(resolvedTarget, '.agents', 'skills'),
        path.join(resolvedTarget, '.agents', 'rules'),
        path.join(resolvedTarget, '.agents', 'rules', 'folder-scoped'),
        path.join(resolvedTarget, 'src', 'test'),
        path.join(resolvedTarget, 'src', 'utils'),
        path.join(resolvedTarget, 'configs'),
        path.join(resolvedTarget, 'docs'),
        ...(options.installE2e ? [path.join(resolvedTarget, 'e2e')] : []),
    ];
    for (const dir of dirsToCreate) {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    }

    // 2. Изоляция секретов в .gitignore
    const gitignorePath = path.join(resolvedTarget, '.gitignore');
    const requiredIgnores = ['.env', '.env.local', '.env.*.local', '.dev.vars', '.ci-verified.json', '*.pem', '*.key'];
    if (fs.existsSync(gitignorePath)) {
        let giContent = fs.readFileSync(gitignorePath, 'utf-8');
        let added = 0;
        for (const item of requiredIgnores) {
            if (!giContent.includes(item)) {
                giContent += `\n${item}`;
                added++;
            }
        }
        if (added > 0) {
            fs.writeFileSync(gitignorePath, giContent + '\n', 'utf-8');
            modifiedElements += added;
        }
    }

    // 3. Ядро харнесса (scripts, skills, configs)
    if (options.installCore) {
        const scriptsCount = copyDirectoryOverwrite(path.join(__dirname, 'scripts'), path.join(resolvedTarget, 'scripts'));
        modifiedElements += scriptsCount;
        console.log(`  📜 ${isUpdate ? 'Обновлены' : 'Установлены'} скрипты: scripts/ (${scriptsCount} файлов)`);

        const skillsCount = copyDirectoryOverwrite(path.join(__dirname, 'skills'), path.join(resolvedTarget, '.agents', 'skills'));
        modifiedElements += skillsCount;
        console.log(`  🧠 ${isUpdate ? 'Обновлены' : 'Установлены'} скиллы: .agents/skills/ (${skillsCount} файлов)`);

        const alwaysUpdateConfigs = [
            { src: path.join(__dirname, 'configs', 'harness-limits.json'), dest: path.join(resolvedTarget, 'configs', 'harness-limits.json') },
            { src: path.join(__dirname, 'configs', 'eslint.config.harness.js'), dest: path.join(resolvedTarget, 'configs', 'eslint.config.harness.js') },
            { src: path.join(__dirname, 'configs', 'playwright.config.snippet.ts'), dest: path.join(resolvedTarget, 'configs', 'playwright.config.snippet.ts') },
            { src: path.join(__dirname, 'configs', 'stryker.config.mjs'), dest: path.join(resolvedTarget, 'stryker.config.mjs') },
            { src: path.join(__dirname, 'configs', '.auditrc.json'), dest: path.join(resolvedTarget, '.auditrc.json') },
        ];
        for (const cfg of alwaysUpdateConfigs) {
            if (fs.existsSync(cfg.src)) {
                fs.mkdirSync(path.dirname(cfg.dest), { recursive: true });
                fs.copyFileSync(cfg.src, cfg.dest);
                modifiedElements++;
            }
        }
    }

    // 4. Git-хуки (.husky/)
    if (options.installHooks) {
        const hooksDest = path.join(resolvedTarget, '.husky');
        const count = copyDirectoryOverwrite(path.join(__dirname, 'hooks'), hooksDest);
        if (options.hookMode === 'safe') {
            fs.writeFileSync(path.join(hooksDest, 'pre-commit'), buildSafePreCommitHook(), { mode: 0o755 });
            console.log(`  🪝 Установлен мягкий pre-commit (режим --changed для крупной кодовой базы)`);
        } else {
            console.log(`  🪝 ${isUpdate ? 'Обновлены' : 'Установлены'} Git-хуки: .husky/ (${count} файлов)`);
        }
        modifiedElements += count;
    }

    // 5. GitHub Actions Workflow (сохраняем custom deploy)
    if (options.installCi) {
        const ciSrc = path.join(__dirname, 'ci', 'ci-quality-gate.yml');
        const ciDest = path.join(resolvedTarget, '.github', 'workflows', 'ci-quality-gate.yml');
        if (fs.existsSync(ciSrc)) {
            fs.mkdirSync(path.dirname(ciDest), { recursive: true });
            let ciContent = fs.readFileSync(ciSrc, 'utf-8');
            if (fs.existsSync(ciDest)) {
                const existingCi = fs.readFileSync(ciDest, 'utf-8');
                const deployMatch = existingCi.match(/\n  deploy:[\s\S]*$/);
                if (deployMatch && !ciContent.includes('deploy:')) {
                    ciContent = ciContent.trimEnd() + '\n' + deployMatch[0];
                }
            }
            fs.writeFileSync(ciDest, ciContent, 'utf-8');
            modifiedElements++;
        }
    }

    // 6. Опциональные E2E фикстуры Playwright
    if (options.installE2e) {
        const e2eFixturesCount = copyDirectoryOverwrite(path.join(__dirname, 'e2e', 'fixtures'), path.join(resolvedTarget, 'e2e', 'fixtures'));
        const e2eGlobalSrc = path.join(__dirname, 'e2e', 'global-setup.ts');
        if (fs.existsSync(e2eGlobalSrc)) {
            fs.copyFileSync(e2eGlobalSrc, path.join(resolvedTarget, 'e2e', 'global-setup.ts'));
        }
        modifiedElements += e2eFixturesCount + 1;
        console.log(`  🧪 Установлены E2E-фикстуры: e2e/ (${e2eFixturesCount + 1} файлов)`);
    }

    // 7. Конфиги и шаблоны, которые НИКОГДА не перезаписываются при наличии у проекта
    const preserveExistingConfigs = [
        { src: path.join(__dirname, 'configs', 'budget-exceptions.json'), dest: path.join(resolvedTarget, 'configs', 'budget-exceptions.json') },
        { src: path.join(__dirname, 'configs', 'knip.json'), dest: path.join(resolvedTarget, 'knip.json') },
        { src: path.join(__dirname, 'configs', 'tsconfig.test.json'), dest: path.join(resolvedTarget, 'tsconfig.test.json') },
        { src: path.join(__dirname, 'test', 'setup.ts'), dest: path.join(resolvedTarget, 'src', 'test', 'setup.ts') },
        { src: path.join(__dirname, 'utils', 'security.ts'), dest: path.join(resolvedTarget, 'src', 'utils', 'security.ts') },
        { src: path.join(__dirname, 'templates', 'planning', 'CONTEXT.md'), dest: path.join(resolvedTarget, '.planning', 'CONTEXT.md') },
        { src: path.join(__dirname, 'templates', 'planning', 'decisions', 'TEMPLATE.md'), dest: path.join(resolvedTarget, '.planning', 'decisions', 'TEMPLATE.md') },
        { src: path.join(__dirname, 'templates', 'USER_PROFILE.TEMPLATE.md'), dest: path.join(resolvedTarget, '.agents', 'USER_PROFILE.md') },
        { src: path.join(__dirname, 'templates', 'rules', 'project-rules.TEMPLATE.md'), dest: path.join(resolvedTarget, '.agents', 'rules', 'project-rules.md') },
        { src: path.join(__dirname, 'templates', 'docs', 'PURPOSE.md'), dest: path.join(resolvedTarget, 'PURPOSE.md') },
        { src: path.join(__dirname, 'templates', 'docs', 'DESIGN-AI.md'), dest: path.join(resolvedTarget, 'DESIGN-AI.md') },
        { src: path.join(__dirname, 'templates', 'docs', 'COMPONENTS.md'), dest: path.join(resolvedTarget, 'COMPONENTS.md') },
        { src: path.join(__dirname, 'templates', 'docs', 'ANTIPATTERNS.md'), dest: path.join(resolvedTarget, 'ANTIPATTERNS.md') },
        { src: path.join(__dirname, 'rules', 'AGENTS_HARNESS_SNIPPET.md'), dest: path.join(resolvedTarget, 'AGENTS.md') },
    ];
    for (const cfg of preserveExistingConfigs) {
        if (fs.existsSync(cfg.src) && !fs.existsSync(cfg.dest)) {
            fs.mkdirSync(path.dirname(cfg.dest), { recursive: true });
            fs.copyFileSync(cfg.src, cfg.dest);
            modifiedElements++;
        }
    }

    // 8. Безопасное обновление package.json и справочника
    const guideSrc = path.join(__dirname, 'docs', 'AI_HARNESS_GUIDE.md');
    if (fs.existsSync(guideSrc)) {
        fs.copyFileSync(guideSrc, path.join(resolvedTarget, 'docs', 'AI_HARNESS_GUIDE.md'));
        modifiedElements++;
    }
    const scopedRulesSrc = path.join(__dirname, 'templates', 'rules', 'scoped');
    if (fs.existsSync(scopedRulesSrc)) {
        modifiedElements += copyDirectoryOverwrite(scopedRulesSrc, path.join(resolvedTarget, '.agents', 'rules', 'folder-scoped'));
    }

    modifiedElements += updatePackageJsonSafely(resolvedTarget, pkgPath, report);

    // 9. Автогенерация/обновление .harness/repo-profile.json (не затирает overrides/baseline)
    if (options.initProfile) {
        const profilerPath = path.join(resolvedTarget, 'scripts', 'harness-profile.mjs');
        if (fs.existsSync(profilerPath)) {
            try {
                execFileSync(process.execPath, [profilerPath, '--write', '--root', resolvedTarget], { stdio: 'inherit' });
            } catch (err) {
                console.warn(`  ⚠️ Не удалось обновить .harness/repo-profile.json: ${err.message}`);
            }
        }
    }

    console.log('\n' + '='.repeat(70));
    console.log(`✅ Проект "${path.basename(resolvedTarget)}" успешно ${isUpdate ? 'обновлён' : 'инициализирован'}! (Изменений: ${modifiedElements})`);
    console.log('='.repeat(70));
    return true;
}

async function runInteractiveMenu(projects, cliOptions) {
    console.log('\n' + '='.repeat(70));
    console.log('🚀 [AI Yak Harness Universal Manager]');
    console.log(`📁 Найдено проектов: ${projects.length}`);
    console.log('='.repeat(70));
    projects.forEach((p, idx) => {
        const status = p.hasHarness ? '🛡️  Harness подключён -> Обновить' : '✨ Новый проект -> Установить';
        console.log(`  [${idx + 1}] ${p.name.padEnd(25)} (${status})`);
    });
    console.log('  [A] Обработать ВСЕ проекты   [Q] Выход');
    console.log('='.repeat(70));

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((resolve) => {
        rl.question('👉 Введите номер(а), [A] или [Q]: ', (ans) => {
            rl.close();
            resolve(ans.trim());
        });
    });

    if (!answer || answer.toUpperCase() === 'Q') return;

    const targets = answer.toUpperCase() === 'A'
        ? projects
        : answer.split(/[\s,]+/).map((t) => projects[parseInt(t, 10) - 1]).filter(Boolean);

    for (const proj of targets) {
        await installOrUpdateProject(proj.path, cliOptions);
    }
}

export async function main(defaultOpts = {}) {
    const args = process.argv.slice(2);
    const cliOptions = {
        yes: args.includes('--yes') || args.includes('-y') || Boolean(defaultOpts.yes),
        updateOnly: args.includes('--update') || Boolean(defaultOpts.updateOnly),
        doctorOnly: args.includes('--doctor') || args.includes('--check-deps'),
    };
    const positional = args.filter((a) => !a.startsWith('-'));

    if (args.includes('--all')) {
        const projects = discoverSiblingProjects();
        for (const p of projects) {
            await installOrUpdateProject(p.path, { ...cliOptions, yes: true });
        }
        process.exit(0);
    }

    if (positional.length > 0) {
        const ok = await installOrUpdateProject(path.resolve(positional[0]), cliOptions);
        process.exit(ok ? 0 : 1);
    }

    const isInsideHarnessRoot = path.resolve(process.cwd()) === __dirname;
    const projects = discoverSiblingProjects();
    if (isInsideHarnessRoot && projects.length > 0) {
        await runInteractiveMenu(projects, cliOptions);
        process.exit(0);
    }

    const ok = await installOrUpdateProject(process.cwd(), cliOptions);
    process.exit(ok ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main();
}
