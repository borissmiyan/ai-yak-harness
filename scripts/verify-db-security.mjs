#!/usr/bin/env node
import path from 'path';
import { fileURLToPath } from 'url';
import {
    checkRatchetHealth,
    computeStaleBaseline,
    dedupeSorted,
    isBaselineMatch,
    loadRepoProfile,
    parseCliFlag,
} from './harness/profile-loader.mjs';
import { buildCumulativeSqlState, loadProjectMigrations } from './harness/sql-parser.mjs';

/**
 * Cumulative Database Security Gate (AI Yak Harness v2).
 *
 * Replays ALL migrations in `supabase/migrations/` (no legacy date cutoff)
 * and validates the final cumulative security posture against `.harness/repo-profile.json`:
 * 1. DB_SEARCH_PATH_MISSING       — SECURITY DEFINER function missing SET search_path
 * 2. DB_PUBLIC_EXEC_NOT_REVOKED   — SECURITY DEFINER RPC missing REVOKE FROM PUBLIC
 * 3. DB_LOST_SECURITY_DEFINER     — Function downgraded from SECURITY DEFINER to INVOKER
 * 4. DB_IDOR_MISSING_AUTH_UID     — authenticated SECURITY DEFINER RPC with p_user_id lacks auth.uid()
 * 5. DB_PII_OPEN_RLS              — USING (true) on SELECT/UPDATE/ALL policy for PII tables
 * 6. DB_SERVER_COLUMN_UNPROTECTED — serverOwnedColumns missing BEFORE UPDATE guard trigger coverage
 */

/**
 * Pure audit function for unit tests and CLI.
 */
export function auditCumulativeSqlSecurity(state, profile = {}, auditOptions = {}) {
    const overrides = profile?.overrides || {};
    const baseline = profile?.baseline?.dbSecurity || [];
    const piiTables = new Set((overrides.piiTables || []).map(t => t.toLowerCase()));
    const serverOwnedColumns = overrides.serverOwnedColumns || {};
    const anonAllowedRpcs = new Set((overrides.anonAllowedRpcs || []).map(f => f.toLowerCase()));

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

    // 1–4. Audit every cumulative function
    for (const fn of state.functions.values()) {
        if (fn.lostSecurityDefiner) {
            record(
                'DB_LOST_SECURITY_DEFINER',
                fn.signature,
                fn.sourceFile,
                `Функция '${fn.signature}' ранее была SECURITY DEFINER, но потеряла атрибут при переопределении.`
            );
        }

        if (!fn.isSecurityDefiner) continue;

        if (!fn.hasSearchPath) {
            record(
                'DB_SEARCH_PATH_MISSING',
                fn.signature,
                fn.sourceFile,
                `SECURITY DEFINER функция '${fn.signature}' не фиксирует 'SET search_path = public, pg_temp'.`
            );
        }

        // Non-trigger RPCs inherit EXECUTE for PUBLIC (including anon) in PostgreSQL unless revoked
        if (!fn.returnsTrigger && !anonAllowedRpcs.has(fn.name)) {
            if (!fn.revokedFromPublic) {
                record(
                    'DB_PUBLIC_EXEC_NOT_REVOKED',
                    fn.signature,
                    fn.sourceFile,
                    `SECURITY DEFINER RPC '${fn.signature}' не отзывает EXECUTE у PUBLIC (по умолчанию доступна anon). Добавьте REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon;`
                );
            }

            if (fn.grantedToAuthenticated && fn.acceptsUserIdParam && !fn.hasAuthUidCheck) {
                record(
                    'DB_IDOR_MISSING_AUTH_UID',
                    fn.signature,
                    fn.sourceFile,
                    `SECURITY DEFINER RPC '${fn.signature}' доступна authenticated и принимает user_id, но не сверяет его с auth.uid() (риск IDOR).`
                );
            }
        }
    }

    // 5. Audit RLS policies on PII tables
    for (const pol of state.policies.values()) {
        if (!piiTables.has(pol.table)) continue;
        if (!['SELECT', 'UPDATE', 'ALL'].includes(pol.command)) continue;
        const roles = Array.isArray(pol.roles) ? pol.roles : ['public'];
        // Explicitly allow policies strictly scoped ONLY to service_role
        if (roles.length === 1 && roles[0] === 'service_role') continue;
        const normalizedUsing = pol.usingExpr.replace(/\s+/g, ' ').trim().toLowerCase();
        if (normalizedUsing === 'true') {
            record(
                'DB_PII_OPEN_RLS',
                `${pol.table}::${pol.name}`,
                pol.sourceFile,
                `Политика '${pol.name}' (${pol.command}, roles: ${roles.join(', ')}) на PII-таблице '${pol.table}' использует открытый USING (true).`
            );
        }
    }

    // 6. Audit server-owned columns guard triggers
    for (const [rawTable, cols] of Object.entries(serverOwnedColumns)) {
        const table = rawTable.toLowerCase();
        if (!Array.isArray(cols) || cols.length === 0) continue;

        const matchingTriggers = [];
        for (const trg of state.triggers.values()) {
            if (trg.table === table && trg.timing === 'BEFORE' && trg.events.includes('UPDATE')) {
                matchingTriggers.push(trg);
            }
        }

        if (matchingTriggers.length === 0) {
            record(
                'DB_SERVER_COLUMN_UNPROTECTED',
                `${table}::__missing_trigger__`,
                'supabase/migrations/',
                `Таблица '${table}' содержит защищаемые серверные колонки (${cols.join(', ')}), но не имеет BEFORE UPDATE триггера.`
            );
            continue;
        }

        // Collect bodies of all BEFORE UPDATE trigger functions on this table
        const combinedBody = matchingTriggers
            .map(trg => {
                for (const fn of state.functions.values()) {
                    if (fn.name === trg.functionName) return fn.body;
                }
                return '';
            })
            .join('\n')
            .toLowerCase();

        for (const col of cols) {
            const colLower = col.toLowerCase();
            const colRegex = new RegExp(`\\b${colLower}\\b`, 'i');
            if (!colRegex.test(combinedBody)) {
                record(
                    'DB_SERVER_COLUMN_UNPROTECTED',
                    `${table}.${colLower}`,
                    matchingTriggers[0].sourceFile,
                    `Серверная колонка '${table}.${colLower}' не упомянута в BEFORE UPDATE guard-триггере.`
                );
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys, {
        ignorePrefixes: auditOptions.ignoreStalePrefixes || [],
    });

    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyDbSecurity(options = {}) {
    if (process.env.ALLOW_SCHEMA_MUTATION === 'true') {
        console.log('🛡️ [DB Security Gate v2] Пропущено флагом ALLOW_SCHEMA_MUTATION=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [DB Security Gate v2] Отсутствует .harness/repo-profile.json. Запустите: npm run harness:profile -- --write');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing .harness/repo-profile.json' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const migrations = loadProjectMigrations(rootDir);
    if (migrations.length === 0) {
        console.log('✅ [DB Security Gate v2] SQL-миграции отсутствуют, проверка пропущена.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const state = buildCumulativeSqlState(migrations);
    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditCumulativeSqlSecurity(state, profile);

    if (options.printBaseline) {
        const keys = dedupeSorted([...baselined, ...violations].map(v => v.key));
        console.log(JSON.stringify(keys, null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [DB SECURITY GATE v2] ОБНАРУЖЕНЫ УЯЗВИМОСТИ В КУМУЛЯТИВНОЙ СХЕМЕ БД:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     Файл: ${v.file}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('DB Security Gate v2', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [DB Security Gate v2] Проверено ${migrations.length} миграций (${state.functions.size} функций, ${state.policies.size} RLS-политик): 0 новых нарушений (baseline: ${baselined.length}).`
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
    const isLive = args.includes('--live');
    const isLiveIfAvailable = args.includes('--live-if-available');

    if (isLive || isLiveIfAvailable) {
        // Defer dynamic import out of top-level module evaluation to avoid ESM circular TLA deadlock
        void (async () => {
            const { runLiveDbSecurityAudit } = await import('./harness/live-db-audit.mjs');
            const liveRes = await runLiveDbSecurityAudit({
                rootDir,
                profilePath,
                strictRatchet,
                allowMissingCreds: isLiveIfAvailable,
            });
            if (!liveRes.ok) process.exit(1);
        })().catch(err => {
            console.error(`🛑 [Live DB Security Audit v3] ${err?.message || err}`);
            process.exit(1);
        });
    } else {
        const res = verifyDbSecurity({ rootDir, profilePath, printBaseline, strictRatchet });
        if (!res.ok) process.exit(1);
    }
}
