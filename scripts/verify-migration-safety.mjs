#!/usr/bin/env node
import fs from 'fs';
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

/**
 * Zero-Downtime SQL Migration Safety Gate (AI Yak Harness v6.5).
 *
 * Statement-aware SQL parser that blocks hazardous production migrations:
 * 1. MIGRATION_NOT_NULL_NO_DEFAULT: `ALTER TABLE ... ADD [COLUMN] ... NOT NULL`
 *    without a `DEFAULT` clause (breaks existing rows & running clients mid-deploy).
 * 2. MIGRATION_DESTRUCTIVE_DROP: `DROP TABLE` (excluding `ALTER PUBLICATION ... DROP TABLE`,
 *    `tmp_*`, and temp tables created in the same migration) or `ALTER TABLE ... DROP COLUMN`
 *    without explicit `-- harness-ignore: destructive-migration` acknowledgement.
 *
 * Strips comments, string literals, and dollar-quoted function bodies before analysis.
 * Supports `--strict-ratchet` via `profile.baseline.migrationSafety`.
 */

function sanitizeSqlForDdl(sql) {
    // Remove dollar-quoted blocks ($tag$...$tag$), block comments, line comments, and single-quoted strings
    let out = '';
    let i = 0;
    const n = sql.length;
    while (i < n) {
        const ch = sql[i];
        const next = i + 1 < n ? sql[i + 1] : '';
        if (ch === '-' && next === '-') {
            while (i < n && sql[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i + 1 < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
            i += 2;
            out += ' ';
            continue;
        }
        if (ch === "'") {
            i++;
            while (i < n) {
                if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
                if (sql[i] === "'") { i++; break; }
                i++;
            }
            out += "''";
            continue;
        }
        if (ch === '$') {
            const tagMatch = sql.slice(i).match(/^\$[a-zA-Z0-9_]*\$/);
            if (tagMatch) {
                const tag = tagMatch[0];
                const closeIdx = sql.indexOf(tag, i + tag.length);
                if (closeIdx !== -1) {
                    i = closeIdx + tag.length;
                    out += ' $$body$$ ';
                    continue;
                }
            }
        }
        out += ch;
        i++;
    }
    return out;
}

/**
 * Pure audit function over `{ file, sql }[]`.
 */
export function auditMigrationSafety(sqlFiles, profile = {}) {
    const baseline = profile?.baseline?.migrationSafety || [];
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

    for (const { file, sql } of sqlFiles) {
        const ignoreDestructive = /--\s*harness-ignore:\s*destructive-migration/i.test(sql);
        const ignoreNotNull = /--\s*harness-ignore:\s*not-null-no-default/i.test(sql);
        const clean = sanitizeSqlForDdl(sql);

        // Collect temp tables created in this migration
        const tempTables = new Set();
        const tempRe = /\bCREATE\s+(?:TEMP|TEMPORARY)\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;
        let tm;
        while ((tm = tempRe.exec(clean)) !== null) tempTables.add(tm[1].toLowerCase());

        const statements = clean.split(';').map(s => s.trim()).filter(Boolean);

        for (const stmt of statements) {
            // 1. ALTER TABLE statements
            const alterMatch = stmt.match(/^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:(?:public|"public")\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s+([\s\S]+)$/i);
            if (alterMatch) {
                const table = alterMatch[1].toLowerCase();
                if (tempTables.has(table) || table.startsWith('tmp_')) continue;
                const body = alterMatch[2];

                // 1a. ADD [COLUMN] ... NOT NULL without DEFAULT (supports multi-clause comma-separated ALTER TABLE)
                if (!ignoreNotNull) {
                    const addClauses = body.split(/,\s*(?=\bADD\b|\bDROP\b|\bALTER\b|\bRENAME\b)/i);
                    for (const clause of addClauses) {
                        const addColMatch = clause.match(/^\s*ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s+([\s\S]+)$/i);
                        if (!addColMatch) continue;
                        const colName = addColMatch[1].toLowerCase();
                        if (['constraint', 'primary', 'unique', 'foreign', 'check'].includes(colName)) continue;
                        const colDef = addColMatch[2];
                        if (/\bNOT\s+NULL\b/i.test(colDef) && !/\bDEFAULT\b/i.test(colDef) && !/\bGENERATED\b/i.test(colDef)) {
                            record(
                                'MIGRATION_NOT_NULL_NO_DEFAULT',
                                `${table}.${colName}`,
                                file,
                                `Миграция '${file}' добавляет NOT NULL колонку '${table}.${colName}' без DEFAULT — сломает существующие строки и активных клиентов.`
                            );
                        }
                    }
                }

                // 1b. DROP COLUMN
                if (!ignoreDestructive) {
                    const dropColRe = /\bDROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;
                    let dcm;
                    while ((dcm = dropColRe.exec(body)) !== null) {
                        const target = dcm[1].toLowerCase();
                        if (['constraint', 'default', 'not'].includes(target)) continue;
                        record(
                            'MIGRATION_DESTRUCTIVE_DROP',
                            `drop_col:${table}.${target}`,
                            file,
                            `Миграция '${file}' удаляет колонку '${table}.${target}' без '-- harness-ignore: destructive-migration'.`
                        );
                    }
                }
                continue;
            }

            // 2. Top-level DROP TABLE (never matches ALTER PUBLICATION ... DROP TABLE)
            if (!ignoreDestructive) {
                const dropTblMatch = stmt.match(/^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:(?:public|"public")\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/i);
                if (dropTblMatch) {
                    const table = dropTblMatch[1].toLowerCase();
                    if (!tempTables.has(table) && !table.startsWith('tmp_')) {
                        record(
                            'MIGRATION_DESTRUCTIVE_DROP',
                            `drop_table:${table}`,
                            file,
                            `Миграция '${file}' удаляет таблицу '${table}' без '-- harness-ignore: destructive-migration'.`
                        );
                    }
                }
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyMigrationSafety(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Migration Safety Gate v6.5] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Migration Safety Gate v6.5] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const migrationsDir = path.join(rootDir, 'supabase', 'migrations');
    if (!fs.existsSync(migrationsDir)) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const sqlFiles = fs.readdirSync(migrationsDir)
        .filter(f => f.endsWith('.sql'))
        .sort()
        .map(f => ({ file: f, sql: fs.readFileSync(path.join(migrationsDir, f), 'utf8') }));

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditMigrationSafety(sqlFiles, profile);

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error(`🛑 [MIGRATION SAFETY GATE v6.5] ОПАСНЫЕ DDL-МИГРАЦИИ (${violations.length}):`);
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Migration Safety Gate v6.5', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Migration Safety Gate v6.5] Проверено ${sqlFiles.length} миграций: 0 новых опасных DDL (baseline: ${baselined.length}).`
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
    const res = verifyMigrationSafety({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
