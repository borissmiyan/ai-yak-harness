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
import { auditAllTCalls, findUnusedLocaleKeys } from './harness/i18n-audit.mjs';
import { stripCommentsStringAware } from './harness/ui-craft-layout.mjs';

/**
 * UI & i18n Hygiene Gate (AI Yak Harness v4).
 *
 * 1. I18N_MISSING_ERROR_KEY: ensures every error key passed to configured
 *    `errorHelperNames` (e.g. `handleApiError(err, 'error_...')`) exists in
 *    every locale under `localesDir` (supporting namespaces & i18next plurals).
 * 2. MODAL_LOW_ZINDEX: inside configured `modalPaths`, if a file renders
 *    `sheetComponent` (e.g. `SpringSheet`) alongside a nested modal with
 *    `zIndex={N}` where `N < sheetMinZIndex`, blocks the commit.
 *
 * Zero project-specific hardcoding — all symbols/paths come from `.harness/repo-profile.json`.
 */

const PLURAL_SUFFIXES = ['_one', '_few', '_many', '_other', '_zero', '_two'];

function flattenKeys(obj, prefix = '', out = new Set()) {
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
        const full = prefix ? `${prefix}.${k}` : k;
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
            flattenKeys(v, full, out);
        } else {
            out.add(full);
            for (const suf of PLURAL_SUFFIXES) {
                if (full.endsWith(suf)) {
                    out.add(full.slice(0, -suf.length));
                }
            }
        }
    }
    return out;
}

export function loadLocaleKeyMap(rootDir, localesDir = 'public/locales') {
    const base = path.join(rootDir, localesDir);
    const byLang = new Map();
    if (!fs.existsSync(base)) return byLang;

    for (const lang of fs.readdirSync(base)) {
        const langDir = path.join(base, lang);
        if (!fs.statSync(langDir).isDirectory()) continue;
        const nsMap = new Map();
        for (const file of fs.readdirSync(langDir)) {
            if (!file.endsWith('.json')) continue;
            const ns = file.slice(0, -5);
            try {
                const json = JSON.parse(fs.readFileSync(path.join(langDir, file), 'utf8'));
                nsMap.set(ns, flattenKeys(json));
            } catch {
                nsMap.set(ns, new Set());
            }
        }
        if (nsMap.size > 0) byLang.set(lang, nsMap);
    }
    return byLang;
}

function localeHasKey(nsMap, rawKey) {
    if (rawKey.includes(':')) {
        const [ns, ...rest] = rawKey.split(':');
        const k = rest.join(':');
        return Boolean(nsMap.get(ns)?.has(k));
    }
    for (const keySet of nsMap.values()) {
        if (keySet.has(rawKey)) return true;
    }
    return false;
}

/**
 * Pure audit function over `{ relPath, content }[]`.
 */
export function auditUiAndI18n(files, options = {}) {
    const profile = options.profile || {};
    const cfg = profile?.overrides?.uiHygiene || {};
    const baseline = profile?.baseline?.uiAndI18n || [];
    const localeKeyMap = options.localeKeyMap || new Map();

    const errorHelperNames = cfg.errorHelperNames || [];
    const sheetComponent = cfg.sheetComponent || '';
    const sheetMinZIndex = Number(cfg.sheetMinZIndex || 10000);
    const modalPaths = cfg.modalPaths || [];
    const zLayers = cfg.zIndexLayers || null;
    const paywallMinZ = Number(zLayers?.paywall || 0);
    const overlayMinZ = Number(zLayers?.fullscreenOverlay || 0);
    const zExcludePaths = Array.isArray(zLayers?.excludePaths) ? zLayers.excludePaths : [];
    const paywallRegexes = (Array.isArray(zLayers?.paywallPatterns) ? zLayers.paywallPatterns : [])
        .map(p => compileSafeRegex(p, 'i').regex)
        .filter(Boolean);

    const extractZIndexValues = (snippet) => {
        const vals = [];
        const re = /\bz-\[(\d+)\]|\bz-(\d+)\b|\bzIndex\s*[:=]\s*\{?\s*(\d+)/g;
        let m;
        while ((m = re.exec(snippet)) !== null) {
            vals.push(Number(m[1] || m[2] || m[3]));
        }
        return vals;
    };

    const violations = [];
    const baselined = [];
    const seen = new Set();

    const record = (rule, key, file, message) => {
        const fullKey = `${rule}:${key}`;
        if (seen.has(fullKey)) return;
        seen.add(fullKey);
        const item = { rule, key: fullKey, file, message };
        if (isBaselineMatch(baseline, fullKey)) {
            baselined.push(item);
        } else {
            violations.push(item);
        }
    };

    const helperRegex = errorHelperNames.length > 0
        ? new RegExp(`\\b(?:${errorHelperNames.join('|')})\\s*\\([^,]+,\\s*['"]([a-zA-Z0-9_.:-]+)['"]`, 'g')
        : null;
    const zIndexRegex = /\bzIndex\s*=\s*\{\s*(\d+)\s*\}/g;

    for (const { relPath, content } of files) {
        if (helperRegex && localeKeyMap.size > 0 && !hasIgnoreDirective(content, 'i18n-error-key')) {
            helperRegex.lastIndex = 0;
            let m;
            while ((m = helperRegex.exec(content)) !== null) {
                const errKey = m[1];
                // Only validate snake_case / namespaced i18n keys (not human prose sentences)
                if (!/^[a-z0-9_]+(?::[a-z0-9_.-]+|\.[a-z0-9_.-]+|_[a-z0-9_]+)$/i.test(errKey)) continue;
                for (const [lang, nsMap] of localeKeyMap.entries()) {
                    if (!localeHasKey(nsMap, errKey)) {
                        record(
                            'I18N_MISSING_ERROR_KEY',
                            `${lang}:${errKey}`,
                            relPath,
                            `Ключ ошибки '${errKey}' (из '${relPath}') отсутствует в локали '${lang}' — пользователь увидит сырой технический ключ.`
                        );
                    }
                }
            }
        }

        if (
            sheetComponent &&
            modalPaths.length > 0 &&
            modalPaths.some(p => relPath.startsWith(p)) &&
            content.includes(`<${sheetComponent}`) &&
            !hasIgnoreDirective(content, 'modal-zindex')
        ) {
            zIndexRegex.lastIndex = 0;
            let zm;
            while ((zm = zIndexRegex.exec(content)) !== null) {
                const zVal = Number(zm[1]);
                if (zVal > 0 && zVal < sheetMinZIndex) {
                    // Ignore zIndex set directly on the <SpringSheet ...> element itself
                    const before = content.slice(Math.max(0, zm.index - 220), zm.index);
                    const lastOpenTag = before.lastIndexOf('<');
                    if (lastOpenTag !== -1 && before.slice(lastOpenTag).startsWith(`<${sheetComponent}`)) {
                        continue;
                    }
                    record(
                        'MODAL_LOW_ZINDEX',
                        `${relPath}:${zVal}`,
                        relPath,
                        `В '${relPath}' поверх <${sheetComponent}> используется zIndex={${zVal}} < ${sheetMinZIndex} — вложенная модалка окажется под шитом.`
                    );
                }
            }
        }

        // 2b. Z-Index Layer Contract (global fullscreen overlays & paywall layers)
        if (
            zLayers &&
            relPath.endsWith('.tsx') &&
            !zExcludePaths.some(p => relPath.startsWith(p)) &&
            !hasIgnoreDirective(content, 'zindex-layer')
        ) {
            const isPaywallFile = paywallRegexes.some(re => { re.lastIndex = 0; return re.test(relPath); });

            // Check `<SheetComponent ...>` inside paywall files (brace-balanced so `() => ...` props don't split the tag)
            if (isPaywallFile && paywallMinZ > 0 && sheetComponent) {
                const prefix = `<${sheetComponent}`;
                let pos = 0;
                while ((pos = content.indexOf(prefix, pos)) !== -1) {
                    const afterName = content[pos + prefix.length];
                    if (afterName && !/[\s/>]/.test(afterName)) {
                        pos += prefix.length;
                        continue;
                    }
                    let i = pos + prefix.length;
                    let braceDepth = 0;
                    let inS = false, inD = false, inT = false;
                    let openEnd = -1;
                    while (i < content.length) {
                        const ch = content[i];
                        const prev = content[i - 1];
                        if (inS) { if (ch === "'" && prev !== '\\') inS = false; i++; continue; }
                        if (inD) { if (ch === '"' && prev !== '\\') inD = false; i++; continue; }
                        if (inT) { if (ch === '`' && prev !== '\\') inT = false; i++; continue; }
                        if (ch === "'") { inS = true; i++; continue; }
                        if (ch === '"') { inD = true; i++; continue; }
                        if (ch === '`') { inT = true; i++; continue; }
                        if (ch === '{') braceDepth++;
                        else if (ch === '}' && braceDepth > 0) braceDepth--;
                        else if (ch === '>' && braceDepth === 0) { openEnd = i; break; }
                        i++;
                    }
                    if (openEnd === -1) break;
                    const attrs = content.slice(pos + prefix.length, openEnd);
                    pos = openEnd + 1;
                    const zVals = extractZIndexValues(attrs);
                    const effectiveZ = zVals.length > 0 ? Math.max(...zVals) : sheetMinZIndex;
                    if (effectiveZ < paywallMinZ) {
                        record(
                            'ZINDEX_PAYWALL_BELOW_SHEET',
                            `${relPath}:sheet:${effectiveZ}`,
                            relPath,
                            `Paywall '${relPath}' использует <${sheetComponent}> с zIndex=${effectiveZ} < ${paywallMinZ} — окажется позади открытой шторки.`
                        );
                    }
                }
            }

            // Check fullscreen `fixed ... inset-0` elements (supports Tailwind z-[N], z-N, style={{ zIndex: N }})
            const openTagRe = /<[a-zA-Z][a-zA-Z0-9._-]*\b[^>]*>/g;
            let tm;
            while ((tm = openTagRe.exec(content)) !== null) {
                const tag = tm[0];
                if (!/\bfixed\b/.test(tag) || !/\binset-0\b/.test(tag)) continue;
                const zVals = extractZIndexValues(tag);
                if (zVals.length === 0) continue;
                const maxZ = Math.max(...zVals);
                if (isPaywallFile && paywallMinZ > 0 && maxZ < paywallMinZ) {
                    record(
                        'ZINDEX_PAYWALL_BELOW_SHEET',
                        `${relPath}:${maxZ}`,
                        relPath,
                        `Paywall '${relPath}' использует fullscreen-оверлей с z-index=${maxZ} < ${paywallMinZ} — окажется позади SpringSheet (${sheetMinZIndex}).`
                    );
                } else if (!isPaywallFile && overlayMinZ > 0 && maxZ < overlayMinZ) {
                    record(
                        'ZINDEX_OVERLAY_BELOW_NAV',
                        `${relPath}:${maxZ}`,
                        relPath,
                        `Fullscreen-оверлей в '${relPath}' имеет z-index=${maxZ} < ${overlayMinZ} — может перекрываться навигацией (bottomNav=${zLayers.bottomNav || 9000}) или шторками.`
                    );
                }
            }
        }

        // 3. UI_UNSAFE_HTML (XSS guard)
        if (!hasIgnoreDirective(content, 'unsafe-html')) {
            if (/\bdangerouslySetInnerHTML\b|\.innerHTML\s*=/.test(content)) {
                record(
                    'UI_UNSAFE_HTML',
                    relPath,
                    relPath,
                    `Файл '${relPath}' использует dangerouslySetInnerHTML или .innerHTML = без директивы '// harness-ignore: unsafe-html'.`
                );
            }
        }

        // 3b. I18N_HARDCODED_LOCALE_FORMAT
        if (!hasIgnoreDirective(content, 'hardcoded-locale') && !/(?:^|\/)i18n\b/.test(relPath)) {
            const cleanCode = stripCommentsStringAware(content);
            const localeFmtRe = /(?:toLocale(?:Date|Time)?String\s*\(\s*['"](en-US|ru-RU|en-GB)['"]|new\s+Intl\.(?:DateTimeFormat|NumberFormat)\s*\(\s*['"](en-US|ru-RU|en-GB)['"])/g;
            let lm;
            while ((lm = localeFmtRe.exec(cleanCode)) !== null) {
                const loc = lm[1] || lm[2];
                record(
                    'I18N_HARDCODED_LOCALE_FORMAT',
                    `${relPath}:${loc}`,
                    relPath,
                    `Файл '${relPath}' хардкодит локаль '${loc}' в форматировании дат/чисел вместо текущего языка пользователя.`
                );
            }
        }

        // 3c. UI_NUMBER_INPUT_PARSEFLOAT_ONCHANGE
        if (relPath.endsWith('.tsx') && !hasIgnoreDirective(content, 'number-input-parse')) {
            const cleanCode = stripCommentsStringAware(content);
            const parseOnChangeRe = /\bonChange\s*=\s*\{\s*(?:\(\s*([A-Za-z0-9_]+)\s*\)|([A-Za-z0-9_]+))\s*=>[^}]*\bset[A-Z][A-Za-z0-9_]*\s*\(\s*(?:parseFloat|Number)\s*\(\s*(?:[A-Za-z0-9_]+\.target\.value|val|v)\b/;
            if (parseOnChangeRe.test(cleanCode)) {
                record(
                    'UI_NUMBER_INPUT_PARSEFLOAT_ONCHANGE',
                    relPath,
                    relPath,
                    `В '${relPath}' onChange сразу вызывает parseFloat/Number в numeric state — пользователь не сможет ввести десятичную точку ('10.05').`
                );
            }
        }
    }

    // 3d. UI_BANNED_COPY_PATTERN: optional profile-driven banned copy rules (`overrides.uiHygiene.bannedCopyPatterns`)
    const bannedCopyPatterns = Array.isArray(profile?.overrides?.uiHygiene?.bannedCopyPatterns)
        ? profile.overrides.uiHygiene.bannedCopyPatterns
        : [];
    if (bannedCopyPatterns.length > 0) {
        const localeRawFiles = Array.isArray(options.localeRawFiles) ? options.localeRawFiles : [];
        const compiled = bannedCopyPatterns
            .filter(p => p && p.pattern)
            .map(p => ({ ...p, re: new RegExp(p.pattern, p.flags || 'iu') }));

        for (const rule of compiled) {
            if (!rule.localesOnly) {
                for (const { relPath, content } of files) {
                    if (!relPath.endsWith('.tsx') && !relPath.endsWith('.ts')) continue;
                    if (hasIgnoreDirective(content, rule.id || 'banned-copy')) continue;
                    const cleanCode = stripCommentsStringAware(content);
                    if (rule.re.test(cleanCode)) {
                        record(
                            rule.id || 'UI_BANNED_COPY_PATTERN',
                            `${rule.id || 'UI_BANNED_COPY_PATTERN'}:${relPath}`,
                            relPath,
                            rule.message || `Файл '${relPath}' содержит запрещённый фрагмент текста (${rule.pattern}).`
                        );
                    }
                }
            }
            for (const { relPath, content } of localeRawFiles) {
                if (rule.re.test(content)) {
                    record(
                        rule.id || 'UI_BANNED_COPY_PATTERN',
                        `${rule.id || 'UI_BANNED_COPY_PATTERN'}:${relPath}`,
                        relPath,
                        rule.message || `Локаль '${relPath}' содержит запрещённый фрагмент текста (${rule.pattern}).`
                    );
                }
            }
        }
    }

    // 4. I18N_LOCALE_PARITY: normalized base keys (ignoring language-specific plural suffixes) must exist in all locales
    const langs = Array.from(localeKeyMap.keys()).sort();
    if (langs.length >= 2) {
        const stripPlural = (k) => {
            for (const suf of PLURAL_SUFFIXES) {
                if (k.endsWith(suf)) return k.slice(0, -suf.length);
            }
            return k;
        };
        const normalizedByLang = new Map();
        const unionKeys = new Set();
        for (const lang of langs) {
            const nsMap = localeKeyMap.get(lang);
            const baseSet = new Set();
            for (const [ns, keys] of nsMap.entries()) {
                for (const k of keys) {
                    const norm = `${ns}:${stripPlural(k)}`;
                    baseSet.add(norm);
                    unionKeys.add(norm);
                }
            }
            normalizedByLang.set(lang, baseSet);
        }
        for (const normKey of unionKeys) {
            for (const lang of langs) {
                if (!normalizedByLang.get(lang).has(normKey)) {
                    record(
                        'I18N_LOCALE_PARITY',
                        `${lang}:${normKey}`,
                        `locales/${lang}`,
                        `Ключ перевода '${normKey}' отсутствует в локали '${lang}' (нарушен паритет между языками).`
                    );
                }
            }
        }
    }

    // 5. I18N_MISSING_KEY: validate all static `t('...')` calls across src/
    let unusedLocaleKeys = [];
    if (localeKeyMap.size > 0) {
        const { findings, referencedKeys } = auditAllTCalls(files, localeKeyMap);
        for (const f of findings) {
            record(f.rule, f.target, f.file, f.message);
        }
        if (options.reportUnused) {
            unusedLocaleKeys = findUnusedLocaleKeys(localeKeyMap, referencedKeys);
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount, unusedLocaleKeys };
}

export function verifyUiAndI18n(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [UI & i18n Hygiene Gate v4] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [UI & i18n Hygiene Gate v4] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const srcDir = path.join(rootDir, 'src');
    if (!fs.existsSync(srcDir)) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const localesDir = profile?.overrides?.uiHygiene?.localesDir || 'public/locales';
    const localeKeyMap = options.localeKeyMap || loadLocaleKeyMap(rootDir, localesDir);
    const hasBannedCopy = Array.isArray(profile?.overrides?.uiHygiene?.bannedCopyPatterns) && profile.overrides.uiHygiene.bannedCopyPatterns.length > 0;
    const localesAbsDir = path.join(rootDir, localesDir);
    const localeRawFiles = hasBannedCopy && fs.existsSync(localesAbsDir)
        ? walkFiles(localesAbsDir, ['.json']).map(fp => ({
            relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
            content: fs.readFileSync(fp, 'utf8'),
        }))
        : [];
    const filePaths = walkFiles(srcDir, ['.ts', '.tsx'], { ignoreTests: true });
    const files = filePaths.map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const { violations, baselined, staleBaseline, duplicateBaselineCount, unusedLocaleKeys } = auditUiAndI18n(files, {
        profile,
        localeKeyMap,
        localeRawFiles,
        reportUnused: Boolean(options.reportUnused),
    });

    if (options.reportUnused) {
        console.log(`ℹ️ [UI & i18n Hygiene Gate v6] Неиспользуемых статически ключей локалей: ${unusedLocaleKeys.length}`);
        for (const k of unusedLocaleKeys.slice(0, 40)) console.log(`   • ${k}`);
        if (unusedLocaleKeys.length > 40) console.log(`   ... и ещё ${unusedLocaleKeys.length - 40}`);
    }

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [UI & i18n HYGIENE GATE v4] НАРУШЕНИЯ ЛОКАЛИЗАЦИИ ИЛИ СЛОЁВ МОДАЛОК:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('UI & i18n Hygiene Gate v4', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [UI & i18n Hygiene Gate v4] Проверено ${files.length} файлов (${localeKeyMap.size} локалей): 0 новых нарушений (baseline: ${baselined.length}).`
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
    const reportUnused = args.includes('--report-unused');
    const res = verifyUiAndI18n({ rootDir, profilePath, printBaseline, strictRatchet, reportUnused });
    if (!res.ok) process.exit(1);
}
