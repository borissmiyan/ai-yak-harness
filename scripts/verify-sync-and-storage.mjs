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
