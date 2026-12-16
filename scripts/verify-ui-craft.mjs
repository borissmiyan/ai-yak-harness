#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    checkRatchetHealth,
    compileSafeRegex,
    computeStaleBaseline,
    dedupeSorted,
    hasIgnoreDirective,
    isBaselineMatch,
    loadRepoProfile,
    parseCliFlag,
    walkFiles,
} from './harness/profile-loader.mjs';
import {
    auditUiCraftLayout,
    hasNonResponsiveFixedVh,
    stripCommentsStringAware,
} from './harness/ui-craft-layout.mjs';

/**
 * UI Craft & Silent-Failure Gate (AI Yak Harness v6).
 *
 * 1. UI_RAW_EMOJI_IN_JSX: blocks raw Unicode pictographic emoji in `.tsx`
 *    JSX markup under `src/` (enforcing vector icons instead of raw emoji).
 * 2. UI_HARDCODED_CYRILLIC_JSX: blocks new hardcoded Cyrillic text nodes or user-facing
 *    props (`title`, `placeholder`, `aria-label`) inside JSX outside `t(...)`.
 * 3. SILENT_CATCH_CORE: blocks new empty `catch {}` / `catch (e) {}` blocks (without
 *    explanatory comment) inside `src/core/` and `src/services/`.
 *
 * Zero project-specific hardcoding — supports `--strict-ratchet` via `profile.baseline.uiCraft`.
 */

const RAW_EMOJI_RE = /\p{Extended_Pictographic}/u;
const JSX_TEXT_CYRILLIC_RE = />\s*([^<>{}]*[А-Яа-яЁё][^<>{}]*)\s*</g;
const JSX_PROP_CYRILLIC_RE = /\b(?:title|placeholder|aria-label)\s*=\s*(['"])([^'"]*[А-Яа-яЁё][^'"]*)\1/g;
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;

function stripJsComments(code) {
    return stripCommentsStringAware(code);
}

/**
 * Brace-balanced scanner for icon-only `<button>` elements missing `aria-label`/`title`.
 * Handles arrow functions `onClick={() => ...}` inside opening tag attributes without false splits.
 */
function hasInaccessibleIconButton(code) {
    let pos = 0;
    while (pos < code.length) {
        const start = code.indexOf('<button', pos);
        if (start === -1) break;
        const afterTag = code[start + 7];
        if (afterTag && /[A-Za-z0-9_-]/.test(afterTag)) {
            pos = start + 7;
            continue;
        }
        // Scan balanced opening tag until unquoted/unbraced `>`
        let i = start + 7;
        let braceDepth = 0;
        let inSingle = false;
        let inDouble = false;
        let inTemplate = false;
        let openEnd = -1;
        while (i < code.length) {
            const ch = code[i];
            const prev = code[i - 1];
            if (inSingle) { if (ch === "'" && prev !== '\\') inSingle = false; i++; continue; }
            if (inDouble) { if (ch === '"' && prev !== '\\') inDouble = false; i++; continue; }
            if (inTemplate) { if (ch === '`' && prev !== '\\') inTemplate = false; i++; continue; }
            if (ch === "'") { inSingle = true; i++; continue; }
            if (ch === '"') { inDouble = true; i++; continue; }
            if (ch === '`') { inTemplate = true; i++; continue; }
            if (ch === '{') braceDepth++;
            else if (ch === '}' && braceDepth > 0) braceDepth--;
            else if (ch === '>' && braceDepth === 0) {
                openEnd = i;
                break;
            }
            i++;
        }
        if (openEnd === -1) break;
        const openAttrs = code.slice(start + 7, openEnd);
        if (openAttrs.trim().endsWith('/')) {
            pos = openEnd + 1;
            continue;
        }
        const closeStart = code.indexOf('</button>', openEnd + 1);
        if (closeStart === -1) break;
        pos = closeStart + 9;

        // Skip if accessible label or spread props are present
        if (/\b(?:aria-label|aria-labelledby|title)\s*=|\{\s*\.\.\./.test(openAttrs)) continue;

        const inner = code.slice(openEnd + 1, closeStart).trim();
        // Flag ONLY when inner body is strictly a single self-closing icon component `<Icon ... />`
        if (/^<[A-Z][A-Za-z0-9]*\b[^<>]*\/>$/.test(inner)) {
            return true;
        }
    }
    return false;
}

/**
 * Pure audit function over `{ relPath, content }[]`.
 */
export function auditUiCraft(files, profile = {}) {
    const baseline = profile?.baseline?.uiCraft || [];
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

    const tmaGuard = profile?.overrides?.tmaEnvGuard || null;
    const tmaAllowed = new Set(Array.isArray(tmaGuard?.allowedFiles) ? tmaGuard.allowedFiles : []);
    const tmaRegexes = (Array.isArray(tmaGuard?.patterns) ? tmaGuard.patterns : [])
        .map(p => compileSafeRegex(p, 'g').regex)
        .filter(Boolean);

    const forbiddenRules = (Array.isArray(profile?.overrides?.forbiddenPatterns) ? profile.overrides.forbiddenPatterns : [])
        .map(r => {
            const { regex } = compileSafeRegex(r.pattern, r.flags || 'g');
            const allowRe = r.allowIfMatches ? compileSafeRegex(r.allowIfMatches, 'i').regex : null;
            return regex ? { ...r, regex, allowRe } : null;
        })
        .filter(Boolean);

    const mobilePaths = Array.isArray(profile?.overrides?.uiCraft?.mobilePaths)
        ? profile.overrides.uiCraft.mobilePaths
        : ['src/features/', 'src/shared/ui/'];

    for (const { relPath, content } of files) {
        const isTsx = relPath.endsWith('.tsx');
        const isCodeFile = relPath.endsWith('.ts') || isTsx;
        const isCoreOrServices = relPath.startsWith('src/core/') || relPath.startsWith('src/services/');

        if (isTsx) {
            const noComments = stripJsComments(content);

            if (!hasIgnoreDirective(content, 'raw-emoji')) {
                const jsxTextRe = />\s*([^<>{}]+)\s*</g;
                let jm;
                while ((jm = jsxTextRe.exec(noComments)) !== null) {
                    if (RAW_EMOJI_RE.test(jm[1])) {
                        record(
                            'UI_RAW_EMOJI_IN_JSX',
                            'jsx_emoji',
                            relPath,
                            `Файл '${relPath}' содержит сырой эмодзи в JSX-разметке — используйте векторные SVG-иконки вместо эмодзи.`
                        );
                        break;
                    }
                }
            }

            if (!hasIgnoreDirective(content, 'hardcoded-cyrillic')) {
                JSX_TEXT_CYRILLIC_RE.lastIndex = 0;
                JSX_PROP_CYRILLIC_RE.lastIndex = 0;
                if (JSX_TEXT_CYRILLIC_RE.test(noComments) || JSX_PROP_CYRILLIC_RE.test(noComments)) {
                    record(
                        'UI_HARDCODED_CYRILLIC_JSX',
                        'cyrillic_in_jsx',
                        relPath,
                        `Файл '${relPath}' содержит захардкоженный русскоязычный текст в JSX мимо t(...) — вынесите строку в словарь локализации.`
                    );
                }
            }

            if (!hasIgnoreDirective(content, 'icon-button-a11y') && hasInaccessibleIconButton(noComments)) {
                record(
                    'UI_ICON_BUTTON_NO_ARIA',
                    'icon_button_a11y',
                    relPath,
                    `Файл '${relPath}' содержит иконочную <button> без aria-label/title (нарушение доступности a11y).`
                );
            }
            if (mobilePaths.some(p => relPath.startsWith(p)) && !/desktop/i.test(relPath) && !hasIgnoreDirective(content, 'mobile-vh')) {
                if (hasNonResponsiveFixedVh(noComments)) {
                    record(
                        'UI_MOBILE_FIXED_VH',
                        'fixed_100vh',
                        relPath,
                        `Файл '${relPath}' использует h-screen/[Nvh] в мобильном UI вместо dvh (ломается при клавиатуре iOS/TMA).`
                    );
                }
            }

            auditUiCraftLayout({ relPath, content, noComments, hasIgnoreDirective, record });
        }

        if (isCoreOrServices && !hasIgnoreDirective(content, 'silent-catch')) {
            EMPTY_CATCH_RE.lastIndex = 0;
            if (EMPTY_CATCH_RE.test(content)) {
                record(
                    'SILENT_CATCH_CORE',
                    'empty_catch',
                    relPath,
                    `Файл '${relPath}' содержит пустой блок catch {} без обработки или комментария-обоснования.`
                );
            }
        }

        // 4. TMA_DIRECT_WEBAPP_CHECK (block direct Telegram.WebApp env probes outside centralized helper)
        if (isCodeFile && tmaRegexes.length > 0 && !tmaAllowed.has(relPath) && !/@harness-ignore\s*:\s*(?:tma-env|all)\b/i.test(content)) {
            const noComments = stripJsComments(content);
            for (const re of tmaRegexes) {
                re.lastIndex = 0;
                if (re.test(noComments)) {
                    record(
                        'TMA_DIRECT_WEBAPP_CHECK',
                        'direct_webapp_probe',
                        relPath,
                        `Файл '${relPath}' проверяет window.Telegram.WebApp напрямую в обход централизованного хелпера (${Array.from(tmaAllowed).join(', ')}) — риск поломки Web/PWA.`
                    );
                    break;
                }
            }
        }

        // 5. FORBIDDEN_PATTERN (legacy brands, bot handles, broken links across configured dirs)
        if (forbiddenRules.length > 0 && !hasIgnoreDirective(content, 'forbidden-pattern')) {
            for (const rule of forbiddenRules) {
                const pathsOk = !Array.isArray(rule.paths) || rule.paths.length === 0 || rule.paths.some(p => relPath.startsWith(p));
                const extOk = !Array.isArray(rule.extensions) || rule.extensions.length === 0 || rule.extensions.some(e => relPath.endsWith(e));
                const excluded = Array.isArray(rule.excludeFiles) && rule.excludeFiles.includes(relPath);
                if (!pathsOk || !extOk || excluded) continue;

                const lines = content.split('\n');
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    rule.regex.lastIndex = 0;
                    if (!rule.regex.test(line)) continue;
                    if (rule.allowRe) {
                        rule.allowRe.lastIndex = 0;
                        if (rule.allowRe.test(line)) continue;
                    }
                    record(
                        'FORBIDDEN_PATTERN',
                        `${rule.id}:line_${i + 1}`,
                        relPath,
                        rule.message || `Файл '${relPath}:${i + 1}' содержит запрещённый паттерн '${rule.id}'.`
                    );
                }
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyUiCraft(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [UI Craft & Silent-Catch Gate v6] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [UI Craft & Silent-Catch Gate v6] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const srcDir = path.join(rootDir, 'src');
    if (!fs.existsSync(srcDir)) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const seenPaths = new Set();
    const files = [];
    const addFile = (fp) => {
        const relPath = path.relative(rootDir, fp).replace(/\\/g, '/');
        if (seenPaths.has(relPath)) return;
        seenPaths.add(relPath);
        files.push({ relPath, content: fs.readFileSync(fp, 'utf8') });
    };

    for (const fp of walkFiles(srcDir, ['.ts', '.tsx'], { ignoreTests: true })) {
        addFile(fp);
    }

    // Also scan extra paths/extensions declared in `overrides.forbiddenPatterns` (e.g. locales, supabase/functions)
    for (const rule of (profile?.overrides?.forbiddenPatterns || [])) {
        const exts = Array.isArray(rule.extensions) && rule.extensions.length > 0 ? rule.extensions : ['.ts', '.tsx', '.json'];
        for (const relDir of (rule.paths || [])) {
            const absDir = path.join(rootDir, relDir);
            if (!fs.existsSync(absDir)) continue;
            for (const fp of walkFiles(absDir, exts, { ignoreTests: true })) {
                addFile(fp);
            }
        }
    }

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditUiCraft(files, profile);

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error(`🛑 [UI CRAFT & SILENT-CATCH GATE v6] ОБНАРУЖЕНЫ НАРУШЕНИЯ (${violations.length}):`);
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('UI Craft & Silent-Catch Gate v6', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [UI Craft & Silent-Catch Gate v6] Проверено ${files.length} файлов: 0 новых нарушений (baseline: ${baselined.length}).`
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
    const res = verifyUiCraft({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
