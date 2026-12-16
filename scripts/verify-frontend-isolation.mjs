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
 * Frontend Isolation, MFA & Store Reset Gate (AI Yak Harness v2).
 *
 * Driven by `.harness/repo-profile.json`:
 * 1. FE_SETSESSION_UNCHECKED_ERROR — supabase.auth.setSession() without checking returned { error }
 * 2. FE_MUTATION_QUEUE_NO_OWNER    — db.mutation_queue.add() without owner_user_id
 * 3. FE_STORE_NOT_RESET            — user-scoped Zustand store not cleared in resetLocations (logout)
 * 4. FE_REALTIME_UNGUARDED         — supabase.channel() without repo MFA gate (mfaFlagName / mfaBlocked)
 */

/**
 * Pure audit function for frontend files.
 */
export function auditFrontendIsolation(files, profile = {}) {
    const detectedFe = profile?.detected?.frontend || {};
    const overrides = profile?.overrides || {};
    const storeScopes = overrides.storeScopes || {};
    const resetLocations = new Set(detectedFe.resetLocations || []);
    const mfaFlagName = detectedFe.mfaFlagName || null;
    const baseline = profile?.baseline?.frontendIsolation || [];

    const violations = [];
    const baselined = [];

    const record = (rule, key, file, message) => {
        const baselineKey = `${rule}:${key}`;
        const item = { rule, key: baselineKey, file, message };
        if (isBaselineMatch(baseline, baselineKey)) {
            baselined.push(item);
        } else {
            violations.push(item);
        }
    };

    const resetFilesContent = files
        .filter(f => resetLocations.has(f.relPath))
        .map(f => f.content)
        .join('\n');

    for (const { relPath, content } of files) {
        const lines = content.split('\n');

        // 1. supabase.auth.setSession() without checking returned { error }
        if (!hasIgnoreDirective(content, 'fe-setsession-error')) {
            lines.forEach((line, idx) => {
                if (!/\.auth\.setSession\s*\(/.test(line)) return;
                const context = lines.slice(Math.max(0, idx - 1), Math.min(lines.length, idx + 6)).join(' ');
                if (hasIgnoreDirective(context, 'fe-setsession-error')) return;
                const checksError =
                    /(?:const|let)\s*\{[^}]*\berror\b[^}]*\}\s*=\s*(?:await\s+)?[\w.]*\.auth\.setSession/.test(context) ||
                    /(?:const|let)\s+\w+\s*=\s*(?:await\s+)?[\w.]*\.auth\.setSession/.test(context) ||
                    /\.auth\.setSession\s*\([\s\S]*?\.then\s*\(\s*\(\s*(?:\{[^}]*\berror\b|\w+)/.test(context) ||
                    /return\s+(?:await\s+)?[\w.]*\.auth\.setSession/.test(context);
                if (!checksError) {
                    record(
                        'FE_SETSESSION_UNCHECKED_ERROR',
                        `${relPath}:${idx + 1}`,
                        relPath,
                        `Вызов supabase.auth.setSession() на строке ${idx + 1} не проверяет возвращаемый { error } (GoTrue SDK не бросает исключение при ошибке).`
                    );
                }
            });
        }

        // 2. db.mutation_queue.add() without owner_user_id
        if (!hasIgnoreDirective(content, 'fe-mutation-owner') && content.includes('mutation_queue.add(')) {
            const mutRegex = /mutation_queue\.add\s*\(\s*\{([\s\S]{0,600}?)\}\s*\)/g;
            let m;
            let callIdx = 0;
            while ((m = mutRegex.exec(content)) !== null) {
                callIdx++;
                if (!/\bowner_user_id\b/.test(m[1])) {
                    record(
                        'FE_MUTATION_QUEUE_NO_OWNER',
                        `${relPath}:call-${callIdx}`,
                        relPath,
                        `Запись в mutation_queue.add() в '${relPath}' не указывает owner_user_id (риск утечки офлайн-мутаций между пользователями).`
                    );
                }
            }
        }

        // 4. supabase.channel() without MFA challenge guard
        if (mfaFlagName && !hasIgnoreDirective(content, 'fe-realtime-mfa') && /\.channel\s*\(/.test(content)) {
            const hasMfaGuard = content.includes(mfaFlagName) || /\bmfaBlocked\b/.test(content);
            if (!hasMfaGuard) {
                record(
                    'FE_REALTIME_UNGUARDED',
                    relPath,
                    relPath,
                    `Файл '${relPath}' открывает Realtime-канал supabase.channel() без проверки MFA-гейта (${mfaFlagName} / mfaBlocked).`
                );
            }
        }

        // 5. useQuery() fetching user-scoped data without MFA challenge guard
        if (
            mfaFlagName &&
            !hasIgnoreDirective(content, 'fe-usequery-mfa') &&
            /\buseQuery\s*(?:<[^>]*>)?\s*\(\s*\{/.test(content) &&
            /\b(?:user\?\.id|user\.id|userId)\b/.test(content)
        ) {
            if (!content.includes(mfaFlagName)) {
                record(
                    'FE_USEQUERY_UNGUARDED_MFA',
                    relPath,
                    relPath,
                    `Файл '${relPath}' вызывает user-scoped useQuery() без проверки MFA-гейта (${mfaFlagName}).`
                );
            }
        }
    }

    // 3. Store Reset Registry: every user-scoped store must be referenced in resetLocations
    const detectedStores = detectedFe.stores || [];
    for (const store of detectedStores) {
        const scope = storeScopes[store.file];
        if (scope !== 'user-scoped') continue;
        if (resetLocations.has(store.file)) continue;
        if (!resetFilesContent.includes(store.name)) {
            record(
                'FE_STORE_NOT_RESET',
                `${store.file}:${store.name}`,
                store.file,
                `User-scoped стор '${store.name}' (${store.file}) не сбрасывается в точках выхода/смены пользователя (${Array.from(resetLocations).join(', ')}).`
            );
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyFrontendIsolation(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Frontend Isolation Gate v2] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Frontend Isolation Gate v2] Отсутствует .harness/repo-profile.json. Запустите: npm run harness:profile -- --write');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing .harness/repo-profile.json' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const srcDir = path.join(rootDir, 'src');
    if (!fs.existsSync(srcDir)) {
        console.log('✅ [Frontend Isolation Gate v2] Директория src/ отсутствует, проверка пропущена.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const filePaths = walkFiles(srcDir, ['.ts', '.tsx'], { ignoreTests: true });
    const files = filePaths.map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditFrontendIsolation(files, profile);

    if (options.printBaseline) {
        const keys = dedupeSorted([...baselined, ...violations].map(v => v.key));
        console.log(JSON.stringify(keys, null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [FRONTEND ISOLATION GATE v2] ОБНАРУЖЕНЫ НАРУШЕНИЯ ИЗОЛЯЦИИ ДАННЫХ:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Frontend Isolation Gate v2', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Frontend Isolation Gate v2] Проверено ${files.length} файлов src/: 0 новых нарушений (baseline: ${dedupeSorted(baselined.map(v => v.key)).length}).`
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
    const res = verifyFrontendIsolation({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
