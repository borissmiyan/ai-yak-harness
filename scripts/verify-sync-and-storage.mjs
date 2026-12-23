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
import { auditDexieSchema } from './harness/dexie-schema.mjs';

/**
 * Sync & Storage Hygiene Gate (AI Yak Harness v4).
 *
 * 1. STORAGE_KEY_NOT_CLEANED: collects all static `localStorage.setItem('key', ...)`
 *    writes across `src/` and verifies every key is either declared in
 *    `overrides.uiOnlyStorageKeys` or cleaned up in reset/logout/cache files
 *    (supporting both exact key match and `startsWith('prefix')` cleanup).
 * 2. PARTITION_ONCONFLICT_MISSING_KEY: detects partitioned tables from
 *    `PARTITION BY ... (col)` in SQL migrations (or `overrides.partitionedTables`)
 *    and verifies `.upsert(..., { onConflict: '...' })` calls include the partition key.
 *
 * Zero project-specific hardcoding.
 */

export function detectPartitionedTablesFromMigrations(rootDir) {
    const map = new Map();
    const migrationsDir = path.join(rootDir, 'supabase', 'migrations');
    if (!fs.existsSync(migrationsDir)) return map;

    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
    const partRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?[\s\S]*?PARTITION\s+BY\s+(?:RANGE|LIST|HASH)\s*\(\s*["']?([a-zA-Z0-9_]+)["']?\s*\)/gi;

    for (const file of files) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        let m;
        while ((m = partRegex.exec(sql)) !== null) {
            map.set(m[1].toLowerCase(), m[2].toLowerCase());
        }
    }
    return map;
}

function isKeyCleanedInText(key, cleanupText) {
    if (cleanupText.includes(`'${key}'`) || cleanupText.includes(`"${key}"`)) {
        return true;
    }
    // Check prefix-based cleanup like `k.startsWith('yak_voice_session:')`
    const prefixMatches = cleanupText.matchAll(/\.startsWith\s*\(\s*['"]([^'"]+)['"]\s*\)/g);
    for (const pm of prefixMatches) {
        if (key.startsWith(pm[1])) return true;
    }
    return false;
}

/**
 * Pure audit function for storage cleanup & partitioned upsert parity.
 */
export function auditSyncAndStorage(files, options = {}) {
    const profile = options.profile || {};
    const overrides = profile?.overrides || {};
    const baseline = profile?.baseline?.syncAndStorage || [];

    const uiOnlyKeys = new Set(overrides.uiOnlyStorageKeys || []);
    const uiOnlyPrefixes = overrides.uiOnlyStoragePrefixes || [];
    const uiOnlySessionKeys = new Set(overrides.uiOnlySessionStorageKeys || []);
    const cleanupPaths = new Set([
        ...(profile?.detected?.frontend?.resetLocations || []),
        ...(overrides.storageCleanupFiles || []),
    ]);

    const partitionedTables = new Map(options.partitionedTables || []);
    for (const [tbl, col] of Object.entries(overrides.partitionedTables || {})) {
        partitionedTables.set(tbl.toLowerCase(), String(col).toLowerCase());
    }

    const cleanupText = files
        .filter(f => cleanupPaths.has(f.relPath))
        .map(f => f.content)
        .join('\n');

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

    const setItemRegex = /localStorage\.setItem\s*\(\s*['"]([a-zA-Z0-9_.:-]+)['"]/g;
    const sessionSetRegex = /sessionStorage\.setItem\s*\(\s*['"]([a-zA-Z0-9_.:-]+)['"]/g;
    const dexieStoresRegex = /\.version\s*\(\s*\d+\s*\)\s*\.stores\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
    const upsertRegex = /\.from\s*\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)\s*\.upsert\s*\([\s\S]{0,400}?onConflict\s*:\s*['"]([^'"]+)['"]/g;

    // 3. PROFILE_SELECT_COLUMN_DRIFT: auto-detect canonical PROFILE_SELECT_COLUMNS and verify
    // every full-profile select (>= 10 columns) across src/ and supabase/functions/ includes all columns.
    const canonicalProfileCols = new Set();
    const canonicalConstRegex = /\bPROFILE_SELECT_COLUMNS\s*=\s*\n?\s*['"]([^'"]+)['"]/;
    for (const { relPath, content } of files) {
        if (!relPath.startsWith('src/')) continue;
        const cm = canonicalConstRegex.exec(content);
        if (cm) {
            for (const col of cm[1].split(',').map(s => s.trim()).filter(Boolean)) {
                canonicalProfileCols.add(col);
            }
            break;
        }
    }
    const profileSelectRegex = /\.from\s*\(\s*['"]profiles['"]\s*\)\s*\.select\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    const syncProfilesSelectRegex = /\bprofiles\s*:\s*['"]([^'"]+)['"]/g;
    const dexieProfilePutRegex = /db\.profiles\.put\s*\(\s*\{([\s\S]{0,900}?)\}\s*\)/g;

    const hasGlobalDexieClear =
        /\.tables\.(?:map|forEach)\s*\([^)]*\.clear\s*\(/.test(cleanupText) ||
        /\bdb\.delete\s*\(/.test(cleanupText) ||
        /indexedDB\.deleteDatabase\s*\(/.test(cleanupText);

    for (const { relPath, content } of files) {
        if (!hasIgnoreDirective(content, 'storage-cleanup')) {
            setItemRegex.lastIndex = 0;
            let m;
            while ((m = setItemRegex.exec(content)) !== null) {
                const key = m[1];
                if (uiOnlyKeys.has(key)) continue;
                if (uiOnlyPrefixes.some(p => key.startsWith(p))) continue;
                if (!isKeyCleanedInText(key, cleanupText)) {
                    record(
                        'STORAGE_KEY_NOT_CLEANED',
                        key,
                        relPath,
                        `Ключ localStorage '${key}' (записывается в '${relPath}') не очищается в reset/logout-файлах и не помечен в overrides.uiOnlyStorageKeys.`
                    );
                }
            }

            sessionSetRegex.lastIndex = 0;
            let sm;
            while ((sm = sessionSetRegex.exec(content)) !== null) {
                const key = sm[1];
                if (uiOnlySessionKeys.has(key)) continue;
                if (!isKeyCleanedInText(key, cleanupText) && !/sessionStorage\.clear\s*\(/.test(cleanupText)) {
                    record(
                        'SESSION_STORAGE_KEY_NOT_CLEANED',
                        key,
                        relPath,
                        `Ключ sessionStorage '${key}' (записывается в '${relPath}') не очищается в reset/logout-файлах и не помечен в overrides.uiOnlySessionStorageKeys.`
                    );
                }
            }

            if (!hasGlobalDexieClear) {
                dexieStoresRegex.lastIndex = 0;
                let dm;
                while ((dm = dexieStoresRegex.exec(content)) !== null) {
                    const body = dm[1];
                    for (const km of body.matchAll(/(?:^|,|\n)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g)) {
                        const tableName = km[1];
                        const tableClearRegex = new RegExp(`\\b${tableName}\\.clear\\s*\\(`);
                        if (!tableClearRegex.test(cleanupText)) {
                            record(
                                'DEXIE_TABLE_NOT_CLEANED',
                                tableName,
                                relPath,
                                `Таблица Dexie '${tableName}' (из '${relPath}') не очищается при logout/reset (нет db.tables.map(t => t.clear()), db.delete() или ${tableName}.clear()).`
                            );
                        }
                    }
                }
            }
        }

        if (!hasIgnoreDirective(content, 'partition-onconflict') && partitionedTables.size > 0) {
            let um;
            while ((um = upsertRegex.exec(content)) !== null) {
                const table = um[1].toLowerCase();
                const onConflictCols = um[2].split(',').map(s => s.trim().toLowerCase());
                const partCol = partitionedTables.get(table);
                if (partCol && !onConflictCols.includes(partCol)) {
                    record(
                        'PARTITION_ONCONFLICT_MISSING_KEY',
                        `${relPath}:${table}`,
                        relPath,
                        `Вызов upsert('${table}') в '${relPath}' использует onConflict '${um[2]}' без ключа партиционирования '${partCol}' (риск Postgres 42P10).`
                    );
                }
            }
        }

        if (canonicalProfileCols.size >= 10 && !hasIgnoreDirective(content, 'profile-column-parity')) {
            const checkSelectStr = (selectStr, sourceLabel) => {
                const cols = new Set(selectStr.split(',').map(s => s.trim()).filter(Boolean));
                if (cols.size < 10) return; // Narrow query (e.g. .select('id, telegram_id')), not full hydration
                const missing = [...canonicalProfileCols].filter(c => !cols.has(c));
                if (missing.length > 0) {
                    record(
                        'PROFILE_SELECT_COLUMN_DRIFT',
                        `${relPath}:${missing.join(',')}`,
                        relPath,
                        `Полная выборка profiles (${sourceLabel}) в '${relPath}' пропускает колонки из PROFILE_SELECT_COLUMNS: ${missing.join(', ')}. Это стирает поля профиля при перезагрузке.`
                    );
                }
            };

            profileSelectRegex.lastIndex = 0;
            let pm;
            while ((pm = profileSelectRegex.exec(content)) !== null) {
                checkSelectStr(pm[1], ".from('profiles').select(...)");
            }

            syncProfilesSelectRegex.lastIndex = 0;
            let spm;
            while ((spm = syncProfilesSelectRegex.exec(content)) !== null) {
                checkSelectStr(spm[1], 'SyncService profiles selection');
            }

            if (relPath.startsWith('supabase/functions/')) {
                const efConstMatch = canonicalConstRegex.exec(content);
                if (efConstMatch) {
                    checkSelectStr(efConstMatch[1], 'PROFILE_SELECT_COLUMNS');
                }
            }

            if (relPath.startsWith('src/') && canonicalProfileCols.has('accepted_legal_version')) {
                dexieProfilePutRegex.lastIndex = 0;
                let dpm;
                while ((dpm = dexieProfilePutRegex.exec(content)) !== null) {
                    const body = dpm[1];
                    if (body.includes('has_completed_onboarding') && !body.includes('accepted_legal_version')) {
                        record(
                            'DEXIE_PROFILE_PUT_MISSING_FIELD',
                            `${relPath}:accepted_legal_version`,
                            relPath,
                            `Вызов db.profiles.put({...}) в '${relPath}' перезаписывает профиль в Dexie без поля accepted_legal_version.`
                        );
                    }
                }
            }
        }

        // 4. MUTATION_PAYLOAD_SPREAD_LEAK: detect dangerous spread-and-blacklist pattern
        // (`const dbUpdates = { ...updates }; ... delete dbUpdates.camelKey; ... updateItem(..., dbUpdates)`)
        // that leaks un-blacklisted camelCase fields into mutation_queue -> PostgREST PGRST204 poison pill.
        if (
            relPath.startsWith('src/') &&
            !relPath.endsWith('/dbUtils.ts') &&
            !hasIgnoreDirective(content, 'mutation-payload-spread')
        ) {
            const spreadAssignRegex = /\b(?:const|let)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*(?::[^=]+)?=\s*\{\s*\.\.\.[a-zA-Z_$][a-zA-Z0-9_$]*\s*\}/g;
            let sp;
            while ((sp = spreadAssignRegex.exec(content)) !== null) {
                const varName = sp[1];
                const windowAfter = content.slice(sp.index, sp.index + 2000);
                const hasBlacklistDelete = new RegExp(`\\bdelete\\s+${varName}\\.[a-z]+[A-Z][a-zA-Z0-9]*\\b`).test(windowAfter);
                const passedToMutation = new RegExp(`\\b(?:updateItem|createItem|createItems)\\s*\\([^)]*\\b${varName}\\b`).test(windowAfter);
                if (hasBlacklistDelete && passedToMutation) {
                    record(
                        'MUTATION_PAYLOAD_SPREAD_LEAK',
                        `${relPath}:${varName}`,
                        relPath,
                        `В '${relPath}' объект '${varName}' собирается через spread + ручной delete camelCase-ключей и передаётся в updateItem/createItem. Используйте явный snake_case allowlist, иначе неучтённые camelCase-поля создадут PGRST204 poison pill в mutation_queue.`
                    );
                }
            }
        }

        // 5. SYNC_POISON_PILL_GUARD_MISSING: ensure isUnrecoverablePgError classifies
        // PostgREST unknown-column (PGRST204 / schema cache) and Postgres undefined-column (42703)
        // as unrecoverable so a single schema-drift entry cannot permanently block mutation_queue.
        if (
            relPath.startsWith('src/') &&
            /\bfunction\s+isUnrecoverablePgError\b/.test(content) &&
            !hasIgnoreDirective(content, 'sync-poison-pill')
        ) {
            const fnIdx = content.search(/\bfunction\s+isUnrecoverablePgError\b/);
            const fnBody = content.slice(fnIdx, fnIdx + 1600);
            const handlesPgrst204 = /PGRST204|schema cache/.test(fnBody);
            const handles42703 = /42703/.test(fnBody);
            if (!handlesPgrst204 || !handles42703) {
                record(
                    'SYNC_POISON_PILL_GUARD_MISSING',
                    `${relPath}:isUnrecoverablePgError`,
                    relPath,
                    `Функция isUnrecoverablePgError в '${relPath}' не обрабатывает ошибки неизвестной колонки (PGRST204 / schema cache и 42703). Одна такая запись в mutation_queue навсегда заблокирует синхронизацию всех последующих мутаций.`
                );
            }
        }
    }

    // 4. SYNC_CONTEXT_METADATA_WRITE_MISSING: tables that pull `metadata` in SyncService
    // must persist `metadata` when creating or updating rows in contexts.
    const syncServiceFile = files.find(f => f.relPath.endsWith('/SyncService.ts'));
    if (syncServiceFile) {
        const metadataTables = new Set();
        const colLineRe = /^\s*([a-z_]+)\s*:\s*['"]([^'"]*\bmetadata\b[^'"]*)['"]/gm;
        let cm;
        while ((cm = colLineRe.exec(syncServiceFile.content)) !== null) {
            metadataTables.add(cm[1]);
        }

        if (metadataTables.size > 0) {
            for (const { relPath, content } of files) {
                if (!relPath.startsWith('src/core/context/')) continue;
                if (hasIgnoreDirective(content, 'sync-metadata-symmetry')) continue;
                for (const tbl of metadataTables) {
                    const createCallRe = new RegExp(`createItem\\s*\\(\\s*['"]${tbl}['"]`);
                    const updateCallRe = new RegExp(`updateItem\\s*\\(\\s*['"]${tbl}['"]`);
                    if (createCallRe.test(content) && !/\bmetadata\s*:/.test(content)) {
                        record(
                            'SYNC_CONTEXT_METADATA_WRITE_MISSING',
                            `${relPath}:${tbl}:create`,
                            relPath,
                            `Контекст '${relPath}' вызывает createItem('${tbl}', ...), но не сохраняет поле 'metadata', хотя SyncService синхронизирует 'metadata' для таблицы '${tbl}'.`
                        );
                    }
                    const updateMatch = updateCallRe.exec(content);
                    if (updateMatch) {
                        const afterUpdate = content.slice(Math.max(0, updateMatch.index - 400), updateMatch.index + 900);
                        if (!/\bmetadata\b/.test(afterUpdate)) {
                            record(
                                'SYNC_CONTEXT_METADATA_WRITE_MISSING',
                                `${relPath}:${tbl}:update`,
                                relPath,
                                `Контекст '${relPath}' вызывает updateItem('${tbl}', ...), но не сохраняет поле 'metadata', хотя SyncService синхронизирует 'metadata' для таблицы '${tbl}'.`
                            );
                        }
                    }
                }
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifySyncAndStorage(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Sync & Storage Gate v4] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Sync & Storage Gate v4] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const srcDir = path.join(rootDir, 'src');
    if (!fs.existsSync(srcDir)) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const partitionedTables = options.partitionedTables || detectPartitionedTablesFromMigrations(rootDir);
    const filePaths = walkFiles(srcDir, ['.ts', '.tsx'], { ignoreTests: true });
    const efDir = path.join(rootDir, 'supabase', 'functions');
    if (fs.existsSync(efDir)) {
        filePaths.push(...walkFiles(efDir, ['.ts'], { ignoreTests: true }));
    }
    const files = filePaths.map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditSyncAndStorage(files, {
        profile,
        partitionedTables,
    });

    const dexieRes = auditDexieSchema(rootDir, {
        profile,
        updateSnapshot: Boolean(options.updateDexieSnapshot),
    });
    if (dexieRes.violations?.length) {
        violations.push(...dexieRes.violations);
    }

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [SYNC & STORAGE GATE v4] НАРУШЕНИЯ ОЧИСТКИ ХРАНИЛИЩ ИЛИ UPSERT:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Sync & Storage Gate v4', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Sync & Storage Gate v4] Проверено ${files.length} файлов (${partitionedTables.size} партиц. таблиц): 0 новых нарушений (baseline: ${baselined.length}).`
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
    const updateDexieSnapshot = args.includes('--update-dexie-snapshot');
    const res = verifySyncAndStorage({ rootDir, profilePath, printBaseline, strictRatchet, updateDexieSnapshot });
    if (!res.ok) process.exit(1);
}
