#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    checkRatchetHealth,
    computeStaleBaseline,
    dedupeSorted,
    hasIgnoreDirective,
    isBaselineMatch,
    loadRepoProfile,
    parseCliFlag,
    walkFiles,
} from './harness/profile-loader.mjs';

/**
 * React Async Race Conditions & Floating Promises Gate (AI Yak Harness v6).
 *
 * 1. EFFECT_ASYNC_UNSAFE_SETSTATE: detects `useEffect` with an `async` callback/IIFE
 *    that invokes React `set[A-Z]...(` without an `AbortController`, `signal.aborted`,
 *    or cancellation flag (`cancelled` / `isMounted` / `active` / `ignore`) + cleanup.
 * 2. FLOATING_PROMISE_UNCAUGHT: detects standalone statement-level `.then(` chains
 *    without `.catch(` inside `src/core/services/` and `src/core/store/`.
 *
 * Zero project-specific hardcoding — supports `--strict-ratchet` via `profile.baseline.asyncHygiene`.
 */

function extractBlockBody(content, openBraceIdx) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    let inLineComment = false;
    let inBlockComment = false;
    for (let i = openBraceIdx; i < content.length; i++) {
        const ch = content[i];
        const next = i + 1 < content.length ? content[i + 1] : '';
        const prev = i > 0 ? content[i - 1] : '';
        if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
        if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++; } continue; }
        if (inSingle) { if (ch === "'" && prev !== '\\') inSingle = false; continue; }
        if (inDouble) { if (ch === '"' && prev !== '\\') inDouble = false; continue; }
        if (inTemplate) { if (ch === '`' && prev !== '\\') inTemplate = false; continue; }
        if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
        if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
        if (ch === "'") { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === '`') { inTemplate = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return content.slice(openBraceIdx, i + 1);
        }
    }
    return null;
}

const LOADING_SETTER_TRUE_RE = /\b(setIs(?:Loading|Saving|Submitting|Processing|Deleting))\s*\(\s*true\s*\)/g;
const ASYNC_FN_OPEN_RE = /\basync\s*(?:function(?:\s+[A-Za-z0-9_]+)?\s*\([^)]*\)|\([^)]*\)\s*(?::\s*[^=>{]+)?=>|[A-Za-z0-9_]+\s*=>)\s*\{/g;

const CANCELLATION_GUARD_RE = /\b(?:AbortController|signal\.aborted|cancelled|canceled|isCancelled|isCanceled|isMounted|mounted|active|isActive|ignore|ignored|disposed|aborted)\b/;

/**
 * Pure audit function over `{ relPath, content }[]`.
 */
export function auditAsyncHygiene(files, profile = {}) {
    const baseline = profile?.baseline?.asyncHygiene || [];
    const violations = [];
    const baselined = [];
    const seen = new Set();

    const record = (rule, target, file, message) => {
        const key = `${rule}:${file}:${target}`;
        if (seen.has(key)) return;
        seen.add(key);
        const item = { rule, key, file, message };
        if (isBaselineMatch(baseline, key)) {
            baselined.push(item);
        } else {
            violations.push(item);
        }
    };

    const effectRe = /\buseEffect\s*\(\s*\(\s*\)\s*=>\s*\{/g;
    const corePromiseDirs = ['src/core/services/', 'src/core/store/'];
    const uiSilentCatchDirs = Array.isArray(profile?.overrides?.asyncHygiene?.uiDirs)
        ? profile.overrides.asyncHygiene.uiDirs
        : ['src/features/', 'src/shared/'];
    const submitCalls = Array.isArray(profile?.overrides?.asyncHygiene?.submitCalls)
        ? profile.overrides.asyncHygiene.submitCalls
        : ['onSave', 'onSubmit', 'performSave', 'handleSave'];
    const volatileDeps = new Set(
        Array.isArray(profile?.overrides?.asyncHygiene?.volatileFormDeps)
            ? profile.overrides.asyncHygiene.volatileFormDeps
            : ['categories', 'accounts', 'budgets', 'allBudgets', 'transactions', 'debts', 'groups', 'items']
    );
    const submitCallRe = new RegExp(`(?<!await\\s)\\b(${submitCalls.join('|')})\\s*\\(`);

    for (const { relPath, content } of files) {
        // 1. EFFECT_ASYNC_UNSAFE_SETSTATE
        if (relPath.endsWith('.tsx') || relPath.endsWith('.ts')) {
            if (!hasIgnoreDirective(content, 'async-effect') && content.includes('useEffect')) {
                effectRe.lastIndex = 0;
                let em;
                let idx = 0;
                while ((em = effectRe.exec(content)) !== null) {
                    idx++;
                    const openBrace = em.index + em[0].length - 1;
                    const body = extractBlockBody(content, openBrace);
                    if (!body) continue;
                    const hasAsync = /\basync\s*(?:\(|function\b|[A-Za-z0-9_]+\s*=>)/.test(body) && /\bawait\b/.test(body);
                    if (!hasAsync) continue;
                    const callsSetState = /\bset[A-Z][A-Za-z0-9_]*\s*\(/.test(body);
                    if (!callsSetState) continue;
                    const hasCleanup = /\breturn\s*\(\s*\)\s*=>|\breturn\s+function\b/.test(body);
                    const hasCancelGuard = CANCELLATION_GUARD_RE.test(body);
                    if (!hasCleanup || !hasCancelGuard) {
                        record(
                            'EFFECT_ASYNC_UNSAFE_SETSTATE',
                            `effect_${idx}`,
                            relPath,
                            `Асинхронный useEffect #${idx} в '${relPath}' вызывает setState без AbortController/флага отмены и cleanup (риск race condition).`
                        );
                    }
                }
            }
        }

        // 2. FLOATING_PROMISE_UNCAUGHT (statement-level `.then(` without `.catch(` in core services/stores)
        if (
            corePromiseDirs.some(d => relPath.startsWith(d)) &&
            !hasIgnoreDirective(content, 'floating-promise')
        ) {
            const lines = content.split('\n');
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (!/\.then\s*\(/.test(line)) continue;
                const trimmed = line.trim();
                if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
                // Skip if returned, awaited, or assigned
                if (/^(?:return\b|await\b|const\b|let\b|var\b|void\b)/.test(trimmed)) continue;
                if (/=\s*[^=]*\.then\s*\(/.test(trimmed)) continue;
                // Look ahead within the same statement (up to the next `;` or 10 lines)
                const rawWindow = lines.slice(i, Math.min(lines.length, i + 10)).join('\n');
                const thenPos = rawWindow.search(/\.then\s*\(/);
                const semiPos = rawWindow.indexOf(';', thenPos);
                const stmtWindow = semiPos === -1 ? rawWindow : rawWindow.slice(0, semiPos + 1);
                if (!/\.catch\s*\(/.test(stmtWindow)) {
                    record(
                        'FLOATING_PROMISE_UNCAUGHT',
                        `line_${i + 1}`,
                        relPath,
                        `В '${relPath}:${i + 1}' цепочка .then(...) в core-слое не имеет .catch(...) (риск необработанного rejection).`
                    );
                }
            }
        }

        // 3. LOADING_STATE_NO_FINALLY (async handler sets setIsLoading/Saving/Submitting/Processing(true) without finally reset)
        if ((relPath.endsWith('.tsx') || relPath.endsWith('.ts')) && !hasIgnoreDirective(content, 'loading-finally')) {
            ASYNC_FN_OPEN_RE.lastIndex = 0;
            let am;
            let fnIdx = 0;
            while ((am = ASYNC_FN_OPEN_RE.exec(content)) !== null) {
                fnIdx++;
                const openBrace = am.index + am[0].length - 1;
                const body = extractBlockBody(content, openBrace);
                if (!body) continue;
                const hasAwaitInBody = /\bawait\b/.test(body);

                // Strip nested async function bodies so each async fn is evaluated independently
                let ownBody = body;
                const innerRe = new RegExp(ASYNC_FN_OPEN_RE.source, 'g');
                let im;
                while ((im = innerRe.exec(ownBody.slice(1))) !== null) {
                    const innerOpen = im.index + 1 + im[0].length - 1;
                    const innerBody = extractBlockBody(ownBody, innerOpen);
                    if (innerBody) {
                        ownBody = ownBody.slice(0, innerOpen) + '{}' + ownBody.slice(innerOpen + innerBody.length);
                        innerRe.lastIndex = innerOpen + 2;
                    }
                }

                LOADING_SETTER_TRUE_RE.lastIndex = 0;
                let lm;
                const checkedSetters = new Set();
                while ((lm = LOADING_SETTER_TRUE_RE.exec(ownBody)) !== null) {
                    const setterName = lm[1];
                    if (checkedSetters.has(setterName)) continue;
                    checkedSetters.add(setterName);

                    const finallyRe = /\bfinally\s*\{/g;
                    let fm;
                    let hasResetInFinally = false;
                    const resetRe = new RegExp(`\\b${setterName}\\s*\\(\\s*false\\s*\\)`);
                    while ((fm = finallyRe.exec(ownBody)) !== null) {
                        const finBody = extractBlockBody(ownBody, fm.index + fm[0].length - 1);
                        if (finBody && resetRe.test(finBody)) {
                            hasResetInFinally = true;
                            break;
                        }
                    }

                    if (!hasResetInFinally && hasAwaitInBody) {
                        record(
                            'LOADING_STATE_NO_FINALLY',
                            `fn_${fnIdx}:${setterName}`,
                            relPath,
                            `В '${relPath}' асинхронная функция вызывает ${setterName}(true), но не сбрасывает ${setterName}(false) в блоке finally (риск вечного спиннера).`
                        );
                    } else if (hasResetInFinally && !hasIgnoreDirective(content, 'unawaited-submit')) {
                        const tryRe = /\btry\s*\{/g;
                        let tm;
                        while ((tm = tryRe.exec(ownBody)) !== null) {
                            const tryBody = extractBlockBody(ownBody, tm.index + tm[0].length - 1);
                            if (!tryBody) continue;
                            const cleanTry = tryBody.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
                            const sm = submitCallRe.exec(cleanTry);
                            if (sm && !new RegExp(`\\bawait\\s+${sm[1]}\\s*\\(`).test(cleanTry)) {
                                record(
                                    'ASYNC_UNAWAITED_CALL_IN_SUBMIT_FINALLY',
                                    `fn_${fnIdx}:${sm[1]}`,
                                    relPath,
                                    `В '${relPath}' вызов ${sm[1]}(...) внутри try/finally выполнен без await — ${setterName}(false) сработает до завершения сохранения.`
                                );
                            }
                        }
                    }
                }
            }
        }

        // 4. ASYNC_SILENT_CATCH_UI (catch with only console.* or alert in UI layers)
        if (
            uiSilentCatchDirs.some(d => relPath.startsWith(d)) &&
            (relPath.endsWith('.tsx') || relPath.endsWith('.ts')) &&
            !hasIgnoreDirective(content, 'silent-catch-ui')
        ) {
            const catchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
            let cm;
            let cIdx = 0;
            while ((cm = catchRe.exec(content)) !== null) {
                cIdx++;
                const cBody = extractBlockBody(content, cm.index + cm[0].length - 1);
                if (!cBody) continue;
                const inner = cBody.slice(1, -1).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').trim();
                if (!inner) continue;
                const hasConsoleOrAlert = /\b(?:console\.(?:error|warn|log)|alert)\s*\(/.test(inner);
                const hasProperHandling = /\b(?:throw|return|toast|handleApiError|reportError|showError|set[A-Z][A-Za-z0-9_]*Error)\b/.test(inner);
                if (hasConsoleOrAlert && !hasProperHandling) {
                    record(
                        'ASYNC_SILENT_CATCH_UI',
                        `catch_${cIdx}`,
                        relPath,
                        `В '${relPath}' блок catch содержит только console/alert без toast, error-state или rethrow — пользователь не узнает об ошибке.`
                    );
                }
            }
        }

        // 5. FORM_INIT_EFFECT_VOLATILE_DEPS
        if (
            /(?:Form\.tsx|use[A-Z][A-Za-z0-9]*Form\w*\.ts)$/.test(relPath) &&
            !hasIgnoreDirective(content, 'form-init-deps') &&
            content.includes('useEffect')
        ) {
            effectRe.lastIndex = 0;
            let fem;
            let fIdx = 0;
            while ((fem = effectRe.exec(content)) !== null) {
                fIdx++;
                const openBrace = fem.index + fem[0].length - 1;
                const body = extractBlockBody(content, openBrace);
                if (!body) continue;
                const setterMatches = body.match(/\bset[A-Z][A-Za-z0-9_]*\s*\(/g) || [];
                const uniqueSetters = new Set(setterMatches.map(s => s.replace(/\s*\($/, '')));
                if (uniqueSetters.size < 2) continue;
                const afterBody = content.slice(openBrace + body.length, openBrace + body.length + 220);
                const depsMatch = /^\s*,\s*\[([^\]]*)\]/.exec(afterBody);
                if (!depsMatch) continue;
                const depTokens = depsMatch[1].split(',').map(d => d.trim().split(/[.?[]/)[0]).filter(Boolean);
                const badDeps = depTokens.filter(d => volatileDeps.has(d));
                if (badDeps.length > 0) {
                    record(
                        'FORM_INIT_EFFECT_VOLATILE_DEPS',
                        `effect_${fIdx}:${badDeps.join(',')}`,
                        relPath,
                        `В '${relPath}' useEffect инициализации формы зависит от живых коллекций (${badDeps.join(', ')}) — фоновый синк сбросит ввод пользователя.`
                    );
                }
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyAsyncHygiene(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Async Hygiene Gate v6] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Async Hygiene Gate v6] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const scanDirs = [
        path.join(rootDir, 'src', 'core'),
        path.join(rootDir, 'src', 'features'),
    ].filter(d => fs.existsSync(d));

    if (scanDirs.length === 0) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const files = scanDirs.flatMap(d => walkFiles(d, ['.ts', '.tsx'], { ignoreTests: true })).map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditAsyncHygiene(files, profile);

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error(`🛑 [ASYNC HYGIENE GATE v6] ОБНАРУЖЕНЫ ГОНКИ ИЛИ ПЛАВАЮЩИЕ ПРОМИСЫ (${violations.length}):`);
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Async Hygiene Gate v6', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Async Hygiene Gate v6] Проверено ${files.length} файлов: 0 новых нарушений (baseline: ${baselined.length}).`
    );
    return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    const args = process.argv.slice(2);
    const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
    const profilePath = parseCliFlag(args, '--profile');
    const printBaseline = args.includes('--print-baseline');
    const strictRatchet = args.includes('--strict-ratchet');
    const res = verifyAsyncHygiene({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
