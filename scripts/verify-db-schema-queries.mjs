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
import { buildCumulativeSqlState } from './harness/sql-parser.mjs';
import {
    extractRpcCalls,
    extractWritePayloadKeysFromCall,
    loadSqlFunctionsFromMigrations,
    parseSqlParamNames,
} from './harness/query-parser.mjs';
import { queryLiveSupabaseJson } from './harness/live-db-client.mjs';
import { auditPlpgsqlBodies, extractActiveSqlFunctions } from './harness/plpgsql-body-audit.mjs';

/**
 * Full-Codebase DB Schema, Write Payload & RPC Contract Gate (AI Yak Harness v5).
 *
 * Scans ALL client (`src/`) and backend (`supabase/functions/`) TypeScript files to verify:
 * 1. SCHEMA_QUERY_UNKNOWN_COLUMN: `.from('table').select('...')` top-level columns.
 * 2. DB_SCHEMA_WRITE_COLUMN_MISSING: `.from('table').insert/update/upsert({ ... })` top-level keys.
 * 3. DB_SCHEMA_FILTER_COLUMN_MISSING: `.from('table').eq/neq/gt/gte/lt/lte/in/is/order/ilike/like('col')`.
 * 4. DB_RPC_MISSING & DB_RPC_PARAM_MISSING: `.rpc('fn', { param })` against SQL migrations or `--live` `pg_proc`.
 *
 * Zero project-specific hardcoding.
 */

export function loadSchemaColumnMap(rootDir) {
    const tableCols = new Map();
    const snapshotPath = path.join(rootDir, 'supabase', 'schema_snapshot.json');
    if (fs.existsSync(snapshotPath)) {
        try {
            const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
            for (const [tName, tData] of Object.entries(snap?.tables || {})) {
                const cols = new Set((tData?.columns || []).map(c => String(c).toLowerCase()));
                tableCols.set(tName.toLowerCase(), cols);
            }
        } catch {
            // Fall through to SQL migrations
        }
    }

    const migrationsDir = path.join(rootDir, 'supabase', 'migrations');
    if (fs.existsSync(migrationsDir)) {
        const sqlFiles = fs.readdirSync(migrationsDir)
            .filter(f => f.endsWith('.sql'))
            .sort()
            .map(file => ({ file, sql: fs.readFileSync(path.join(migrationsDir, file), 'utf8') }));
        const sqlState = buildCumulativeSqlState(sqlFiles);
        for (const [tName, tInfo] of sqlState.tables.entries()) {
            const key = tName.toLowerCase();
            if (!tableCols.has(key)) {
                tableCols.set(key, new Set(Array.from(tInfo.columns || []).map(c => c.toLowerCase())));
            } else {
                const existing = tableCols.get(key);
                for (const c of tInfo.columns || []) existing.add(c.toLowerCase());
            }
        }
        const alterAddColRegex = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?\s+ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?/gi;
        for (const { sql } of sqlFiles) {
            let am;
            while ((am = alterAddColRegex.exec(sql)) !== null) {
                const tbl = am[1].toLowerCase();
                const col = am[2].toLowerCase();
                if (!tableCols.has(tbl)) tableCols.set(tbl, new Set());
                tableCols.get(tbl).add(col);
            }
        }
    }
    return tableCols;
}

export async function loadLiveSchemaAndRpcMaps(rootDir) {
    const colsRes = await queryLiveSupabaseJson(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'",
        { rootDir }
    );
    if (!colsRes.ok) return { ok: false, skipped: colsRes.skipped, error: colsRes.error };

    const procsRes = await queryLiveSupabaseJson(
        "SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.prosrc, l.lanname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang WHERE n.nspname = 'public'",
        { rootDir }
    );
    if (!procsRes.ok) return { ok: false, skipped: procsRes.skipped, error: procsRes.error };

    const tableCols = new Map();
    for (const row of colsRes.rows) {
        const tbl = String(row.table_name || '').toLowerCase();
        const col = String(row.column_name || '').toLowerCase();
        if (!tbl || !col) continue;
        if (!tableCols.has(tbl)) tableCols.set(tbl, new Set());
        tableCols.get(tbl).add(col);
    }

    const rpcMap = new Map();
    const sqlFunctions = [];
    for (const row of procsRes.rows) {
        const fn = String(row.proname || '').toLowerCase();
        if (!fn) continue;
        if (!rpcMap.has(fn)) rpcMap.set(fn, new Set());
        const existing = rpcMap.get(fn);
        for (const p of parseSqlParamNames(row.args || '')) existing.add(p);
        if (row.lanname === 'plpgsql' && row.prosrc) {
            sqlFunctions.push({ name: fn, file: `pg_proc:${fn}`, body: String(row.prosrc) });
        }
    }

    return { ok: true, transport: colsRes.transport, tableCols, rpcMap, sqlFunctions };
}

export function extractTopLevelSelectColumns(selectStr) {
    let stripped = '';
    let depth = 0;
    for (let i = 0; i < selectStr.length; i++) {
        const ch = selectStr[i];
        if (ch === '(') {
            depth++;
            continue;
        }
        if (ch === ')') {
            if (depth > 0) depth--;
            continue;
        }
        if (depth === 0) stripped += ch;
    }

    const cols = [];
    for (const rawPart of stripped.split(',')) {
        const part = rawPart.trim();
        if (!part || part === '*') continue;
        const rawIdx = selectStr.indexOf(part);
        if (rawIdx !== -1) {
            const after = selectStr.slice(rawIdx + part.length).trimStart();
            if (after.startsWith('(')) continue;
        }
        const colonIdx = part.lastIndexOf(':');
        let col = colonIdx !== -1 ? part.slice(colonIdx + 1).trim() : part;
        col = col.split(/->|::|!|\s/)[0].trim().replace(/^["']|["']$/g, '');
        if (!col || col === '*') continue;
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(col)) continue;
        if (['count', 'sum', 'avg', 'min', 'max'].includes(col.toLowerCase())) continue;
        cols.push(col.toLowerCase());
    }
    return cols;
}

/**
 * Pure audit function over `{ relPath, content }[]` against `tableCols` and optional `rpcMap`.
 */
export function auditSchemaQueries(files, tableCols, profile = {}, rpcMap = null, sqlFunctions = []) {
    const baseline = profile?.baseline?.dbSchemaQueries || [];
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

    const selectRegex = /\.from\s*\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)\s*\.select\s*\(\s*(['"`])([\s\S]*?)\2/g;
    const fromSegmentRegex = /\.from\s*\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)/g;
    const writeMethodRegex = /\.(?:insert|update|upsert)\s*\(/g;
    const filterMethodRegex = /\.(?:eq|neq|gt|gte|lt|lte|in|is|order|ilike|like)\s*\(\s*['"]([a-zA-Z0-9_]+)['"]/g;

    for (const { relPath, content } of files) {
        if (hasIgnoreDirective(content, 'db-schema-query')) continue;

        // 1. SELECT column parity
        let sm;
        selectRegex.lastIndex = 0;
        while ((sm = selectRegex.exec(content)) !== null) {
            const table = sm[1].toLowerCase();
            const selectExpr = sm[3];
            if (selectExpr.includes('${')) continue;
            const knownCols = tableCols.get(table);
            if (!knownCols || knownCols.size === 0) continue;
            for (const col of extractTopLevelSelectColumns(selectExpr)) {
                if (!knownCols.has(col)) {
                    record(
                        'SCHEMA_QUERY_UNKNOWN_COLUMN',
                        `${table}.${col}`,
                        relPath,
                        `Запрос .select() к таблице '${table}' в '${relPath}' обращается к колонке '${col}', отсутствующей в схеме БД.`
                    );
                }
            }
        }

        // 1b. Table-keyed SELECT dictionary parity (e.g. SyncService `const selections = { debts: '...' }`)
        if (/\.select\s*\(/.test(content)) {
            const dictDeclRegex = /\b(?:const|let)\s+(?:[a-zA-Z0-9_]*[Ss]elections|[a-zA-Z0-9_]*SelectColumns)\b[\s\S]{0,80}?=\s*\{([\s\S]*?)\};/g;
            let dm;
            while ((dm = dictDeclRegex.exec(content)) !== null) {
                const body = dm[1];
                const entryRegex = /['"]?([a-zA-Z_][a-zA-Z0-9_]*)['"]?\s*:\s*(['"`])([\s\S]*?)\2/g;
                let em;
                while ((em = entryRegex.exec(body)) !== null) {
                    const table = em[1].toLowerCase();
                    const selectExpr = em[3];
                    if (selectExpr.includes('${') || !selectExpr.includes(',')) continue;
                    const knownCols = tableCols.get(table);
                    if (!knownCols || knownCols.size === 0) continue;
                    for (const col of extractTopLevelSelectColumns(selectExpr)) {
                        if (!knownCols.has(col)) {
                            record(
                                'SCHEMA_QUERY_UNKNOWN_COLUMN',
                                `${table}.${col}`,
                                relPath,
                                `Словарь .select()-проекций для таблицы '${table}' в '${relPath}' обращается к колонке '${col}', отсутствующей в схеме БД.`
                            );
                        }
                    }
                }
            }
        }

        // 2. WRITE payload & FILTER/ORDER column parity per `.from('table')` statement
        const fromMatches = [...content.matchAll(fromSegmentRegex)];
        for (let idx = 0; idx < fromMatches.length; idx++) {
            const fm = fromMatches[idx];
            const table = fm[1].toLowerCase();
            const knownCols = tableCols.get(table);
            if (!knownCols || knownCols.size === 0) continue;

            const startIdx = fm.index + fm[0].length;
            const nextFromIdx = idx + 1 < fromMatches.length ? fromMatches[idx + 1].index : content.length;
            const semiIdx = content.indexOf(';', startIdx);
            const endIdx = Math.min(nextFromIdx, semiIdx === -1 ? content.length : semiIdx, startIdx + 1200);
            const chain = content.slice(startIdx, endIdx);

            // 2a. `.insert/.update/.upsert` top-level keys
            let wm;
            writeMethodRegex.lastIndex = 0;
            while ((wm = writeMethodRegex.exec(chain)) !== null) {
                const openParen = chain.indexOf('(', wm.index);
                const keys = extractWritePayloadKeysFromCall(chain, openParen);
                for (const col of keys) {
                    if (!knownCols.has(col)) {
                        record(
                            'DB_SCHEMA_WRITE_COLUMN_MISSING',
                            `${table}.${col}`,
                            relPath,
                            `Запись (.insert/.update/.upsert) в таблицу '${table}' в '${relPath}' использует несуществующую колонку '${col}'.`
                        );
                    }
                }
            }

            // 2b. `.eq/.order/...` filter columns
            let flm;
            filterMethodRegex.lastIndex = 0;
            while ((flm = filterMethodRegex.exec(chain)) !== null) {
                const col = flm[1].toLowerCase();
                if (!knownCols.has(col)) {
                    record(
                        'DB_SCHEMA_FILTER_COLUMN_MISSING',
                        `${table}.${col}`,
                        relPath,
                        `Фильтр/сортировка по таблице '${table}' в '${relPath}' использует несуществующую колонку '${col}'.`
                    );
                }
            }
        }

        // 3. RPC contract parity (function existence & parameter names)
        if (rpcMap && rpcMap.size > 0 && !hasIgnoreDirective(content, 'db-rpc-contract')) {
            for (const { fnName, params } of extractRpcCalls(content)) {
                if (!rpcMap.has(fnName)) {
                    record(
                        'DB_RPC_MISSING',
                        fnName,
                        relPath,
                        `Вызов .rpc('${fnName}') в '${relPath}' обращается к функции, отсутствующей в схеме БД.`
                    );
                    continue;
                }
                const allowedParams = rpcMap.get(fnName);
                for (const param of params) {
                    if (!allowedParams.has(param)) {
                        record(
                            'DB_RPC_PARAM_MISSING',
                            `${fnName}.${param}`,
                            relPath,
                            `Вызов .rpc('${fnName}') в '${relPath}' передаёт неизвестный параметр '${param}'.`
                        );
                    }
                }
            }
        }
    }

    // 4. PL/pgSQL function body write-column parity (INSERT / UPDATE targets)
    if (Array.isArray(sqlFunctions) && sqlFunctions.length > 0) {
        for (const f of auditPlpgsqlBodies(sqlFunctions, tableCols)) {
            record(f.rule, f.target, f.file, f.message);
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export async function verifyDbSchemaQueries(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [DB Schema Queries Gate v5] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [DB Schema Queries Gate v5] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    let tableCols = options.tableCols;
    let rpcMap = options.rpcMap;
    let sqlFunctions = options.sqlFunctions;
    let modeLabel = 'static';

    if (options.live) {
        const live = await loadLiveSchemaAndRpcMaps(rootDir);
        if (!live.ok) {
            if (live.skipped) {
                console.log(`🛡️ [DB Schema Queries Gate v5 --live] Пропущено: ${live.error}`);
                return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
            }
            console.error(`🛑 [DB Schema Queries Gate v5 --live] Ошибка чтения живой БД: ${live.error}`);
            return { ok: false, skipped: false, violations: [{ rule: 'LIVE_DB_ERROR', message: live.error }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
        }
        tableCols = live.tableCols;
        rpcMap = live.rpcMap;
        sqlFunctions = live.sqlFunctions;
        modeLabel = `live:${live.transport}`;
    } else {
        if (!tableCols) tableCols = loadSchemaColumnMap(rootDir);
        if (rpcMap === undefined) rpcMap = loadSqlFunctionsFromMigrations(rootDir);
        if (sqlFunctions === undefined) {
            const migrationsDir = path.join(rootDir, 'supabase', 'migrations');
            if (fs.existsSync(migrationsDir)) {
                const sqlFiles = fs.readdirSync(migrationsDir)
                    .filter(f => f.endsWith('.sql')).sort()
                    .map(file => ({ file: `supabase/migrations/${file}`, sql: fs.readFileSync(path.join(migrationsDir, file), 'utf8') }));
                sqlFunctions = Array.from(extractActiveSqlFunctions(sqlFiles).values());
            } else {
                sqlFunctions = [];
            }
        }
    }

    const scanDirs = [
        path.join(rootDir, 'src'),
        path.join(rootDir, 'supabase', 'functions'),
    ].filter(d => fs.existsSync(d));

    if (scanDirs.length === 0 || (tableCols.size === 0 && (!rpcMap || rpcMap.size === 0))) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const filePaths = scanDirs.flatMap(d => walkFiles(d, ['.ts', '.tsx'], { ignoreTests: true }));
    const files = filePaths.map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditSchemaQueries(
        files,
        tableCols,
        profile,
        rpcMap,
        sqlFunctions || []
    );

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error(`🛑 [DB SCHEMA QUERIES GATE v5 (${modeLabel})] НАРУШЕНИЯ КОНТРАКТА СХЕМЫ И RPC:`);
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('DB Schema Queries Gate v5', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [DB Schema Queries Gate v5 (${modeLabel})] Проверено ${files.length} файлов против ${tableCols.size} таблиц и ${rpcMap?.size || 0} RPC: 0 новых нарушений (baseline: ${baselined.length}).`
    );
    return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    void (async () => {
        const args = process.argv.slice(2);
        const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
        const profilePath = parseCliFlag(args, '--profile');
        const printBaseline = args.includes('--print-baseline');
        const strictRatchet = args.includes('--strict-ratchet');
        const live = args.includes('--live');
        const res = await verifyDbSchemaQueries({ rootDir, profilePath, printBaseline, strictRatchet, live });
        if (!res.ok) process.exit(1);
    })();
}
