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
 * Backend / Edge Functions Auth & IDOR Gate (AI Yak Harness v2).
 *
 * Reads repo-specific auth/MFA helpers, sensitive functions, and centralized
 * env vars from `.harness/repo-profile.json`:
 * 1. EF_RAW_GET_USER            — Using auth.getUser() when repo uses custom JWT auth helper
 * 2. EF_MISSING_VERIFY_JWT_FALSE— Custom-auth Edge Function missing verify_jwt = false in config.toml
 * 3. EF_MISSING_MFA_GUARD       — Sensitive function missing MFA AAL2 check
 * 4. EF_CENTRALIZED_ENV_BYPASS  — Direct Deno.env.get("<VAR>") for centralized env var
 * 5. EF_ADMIN_UNSCOPED_MUTATION — supabaseAdmin.from(userTable).update/delete without ownership filter
 */

function parseConfigTomlVerifyJwt(rootDir) {
    const configPath = path.join(rootDir, 'supabase', 'config.toml');
    const map = new Map();
    if (!fs.existsSync(configPath)) return map;
    const content = fs.readFileSync(configPath, 'utf8');
    const sectionRegex = /\[functions\.([a-zA-Z0-9_-]+)\]([\s\S]*?)(?=\n\[|$)/g;
    let m;
    while ((m = sectionRegex.exec(content)) !== null) {
        const fnName = m[1];
        const body = m[2];
        const verifyMatch = body.match(/verify_jwt\s*=\s*(true|false)/i);
        map.set(fnName, verifyMatch ? verifyMatch[1].toLowerCase() === 'true' : true);
    }
    return map;
}

/**
 * Pure audit function over Edge Function files.
 */
export function auditBackendFunctions(files, options = {}) {
    const {
        profile = {},
        configVerifyJwtMap = new Map(),
    } = options;

    const customAuthHelpers = profile?.detected?.backend?.customAuthHelpers || [];
    const mfaHelpers = profile?.detected?.backend?.mfaHelpers || [];
    const overrides = profile?.overrides || {};
    const sensitiveFunctions = new Set(overrides.sensitiveFunctions || []);
    const centralizedEnvVars = overrides.centralizedEnvVars || [];
    const preAuthKeyMap = new Map(
        (overrides.preAuthAdminMutations || []).map(entry => [
            String(entry.table || '').toLowerCase(),
            new Set((entry.allowedKeyColumns || []).map(c => String(c).toLowerCase())),
        ])
    );
    const userTables = new Set(
        (profile?.detected?.database?.tablesWithUserId || []).map(t => t.toLowerCase())
    );
    const baseline = profile?.baseline?.backendAuth || [];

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

    const primaryAuthHelper = customAuthHelpers[0] || null;
    const primaryMfaHelper = mfaHelpers[0] || null;

    // Group files by top-level Edge Function folder name
    const fnDirContents = new Map();
    for (const { relPath, content } of files) {
        const m = relPath.match(/^supabase\/functions\/([^/]+)\//);
        if (!m || m[1].startsWith('_')) continue;
        const fnName = m[1];
        if (!fnDirContents.has(fnName)) fnDirContents.set(fnName, []);
        fnDirContents.get(fnName).push({ relPath, content });
    }

    for (const { relPath, content } of files) {
        const isShared = relPath.includes('/_shared/');
        const fnMatch = relPath.match(/^supabase\/functions\/([^/]+)\//);
        const fnName = fnMatch ? fnMatch[1] : relPath;

        // 1. Raw auth.getUser() in Edge Functions when repo uses custom JWT auth helper
        if (!isShared && primaryAuthHelper && !hasIgnoreDirective(content, 'ef-raw-get-user')) {
            if (/\.auth\.getUser\s*\(/.test(content)) {
                record(
                    'EF_RAW_GET_USER',
                    relPath,
                    relPath,
                    `Прямой вызов auth.getUser() в '${relPath}' отвергает кастомные JWT. Используйте '${primaryAuthHelper}()'.`
                );
            }
        }

        // 4. Centralized env vars bypass (e.g. TELEGRAM_BOT_TOKEN)
        for (const rule of centralizedEnvVars) {
            const allowed = new Set((rule.allowedFiles || []).map(f => f.replace(/\\/g, '/')));
            if (allowed.has(relPath) || hasIgnoreDirective(content, 'ef-centralized-env')) continue;
            const envRegex = new RegExp(`Deno\\.env\\.get\\s*\\(\\s*['"]${rule.envVar}['"]\\s*\\)`, 'g');
            if (envRegex.test(content)) {
                record(
                    'EF_CENTRALIZED_ENV_BYPASS',
                    `${relPath}:${rule.envVar}`,
                    relPath,
                    `Прямое чтение Deno.env.get("${rule.envVar}") в '${relPath}'. Используйте централизованный хелпер '${rule.helper}()'.`
                );
            }
        }

        // 5. Unscoped supabaseAdmin update/delete on user-owned tables
        if (!isShared && !hasIgnoreDirective(content, 'ef-admin-idor')) {
            const adminMutRegex = /supabaseAdmin\s*\.from\s*\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)\s*\.(update|delete)\s*\([\s\S]{0,420}?;/g;
            let m;
            while ((m = adminMutRegex.exec(content)) !== null) {
                const table = m[1].toLowerCase();
                const op = m[2];
                const chain = m[0];
                if (!userTables.has(table)) continue;
                const hasOwnerScope =
                    /\.eq\s*\(\s*['"](?:user_id|owner_id|creator_id|recipient_id)['"]/.test(chain) ||
                    /\.match\s*\(\s*\{[^}]*user_id/.test(chain);
                const allowedPreAuthKeys = preAuthKeyMap.get(table);
                let hasPreAuthKeyScope = false;
                if (allowedPreAuthKeys && allowedPreAuthKeys.size > 0) {
                    const eqMatches = chain.matchAll(/\.eq\s*\(\s*['"]([a-zA-Z0-9_]+)['"]/g);
                    for (const em of eqMatches) {
                        if (allowedPreAuthKeys.has(em[1].toLowerCase())) {
                            hasPreAuthKeyScope = true;
                            break;
                        }
                    }
                }
                if (!hasOwnerScope && !hasPreAuthKeyScope) {
                    record(
                        'EF_ADMIN_UNSCOPED_MUTATION',
                        `${relPath}:${table}:${op}`,
                        relPath,
                        `supabaseAdmin.from('${table}').${op}() в '${relPath}' не содержит .eq('user_id', ...) в цепочке (риск IDOR).`
                    );
                }
            }
        }

        // 2. Check verify_jwt = false in config.toml for functions using customAuthHelper
        if (!isShared && relPath.endsWith('/index.ts') && primaryAuthHelper) {
            if (content.includes(primaryAuthHelper) && !hasIgnoreDirective(content, 'ef-verify-jwt')) {
                const verifyJwt = configVerifyJwtMap.get(fnName);
                if (verifyJwt !== false) {
                    record(
                        'EF_MISSING_VERIFY_JWT_FALSE',
                        fnName,
                        'supabase/config.toml',
                        `Функция '${fnName}' использует '${primaryAuthHelper}', но в supabase/config.toml не задано [functions.${fnName}] verify_jwt = false.`
                    );
                }
            }
        }
    }

    // 3. Sensitive functions must call repo MFA AAL2 helper
    if (primaryMfaHelper) {
        for (const fnName of sensitiveFunctions) {
            const fnFiles = fnDirContents.get(fnName);
            if (!fnFiles) continue;
            const combined = fnFiles.map(f => f.content).join('\n');
            if (hasIgnoreDirective(combined, 'ef-missing-mfa')) continue;
            if (!combined.includes(primaryMfaHelper)) {
                record(
                    'EF_MISSING_MFA_GUARD',
                    fnName,
                    `supabase/functions/${fnName}/index.ts`,
                    `Чувствительная функция '${fnName}' обязана вызывать '${primaryMfaHelper}()' для защиты от обхода 2FA (AAL1).`
                );
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyBackendAuth(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Backend Auth Gate v2] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Backend Auth Gate v2] Отсутствует .harness/repo-profile.json. Запустите: npm run harness:profile -- --write');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing .harness/repo-profile.json' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const functionsDir = path.join(rootDir, 'supabase', 'functions');
    if (!fs.existsSync(functionsDir)) {
        console.log('✅ [Backend Auth Gate v2] Директория supabase/functions отсутствует, проверка пропущена.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const filePaths = walkFiles(functionsDir, ['.ts'], { ignoreTests: true });
    const files = filePaths.map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const configVerifyJwtMap = parseConfigTomlVerifyJwt(rootDir);
    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditBackendFunctions(files, { profile, configVerifyJwtMap });

    if (options.printBaseline) {
        const keys = dedupeSorted([...baselined, ...violations].map(v => v.key));
        console.log(JSON.stringify(keys, null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [BACKEND AUTH GATE v2] ОБНАРУЖЕНЫ НАРУШЕНИЯ АВТОРИЗАЦИИ / IDOR:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Backend Auth Gate v2', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Backend Auth Gate v2] Проверено ${files.length} файлов Edge Functions: 0 новых нарушений (baseline: ${dedupeSorted(baselined.map(v => v.key)).length}).`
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
    const res = verifyBackendAuth({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
