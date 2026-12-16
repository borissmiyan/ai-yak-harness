/**
 * PL/pgSQL Function Body Column Auditor (AI Yak Harness v6).
 *
 * Leaf module (zero imports from verify-* gates).
 * Resolves cumulative active function bodies across sorted SQL migrations
 * (or live `pg_proc.prosrc`) and audits unambiguous write column targets:
 *   - `INSERT INTO [public.]table (col1, col2, ...)`
 *   - `UPDATE [public.]table [AS] [alias] SET col1 = ..., col2 = ...`
 *
 * Ignores non-public schemas, temp tables, CTEs, dynamic `EXECUTE` SQL,
 * `ON CONFLICT ... DO UPDATE SET`, comments, and string literals.
 */

const NON_PUBLIC_SCHEMAS = new Set([
    'auth', 'storage', 'cron', 'extensions', 'realtime', 'vault', 'net', 'pg_catalog', 'information_schema',
]);

/**
 * Strips SQL line comments, block comments, and single-quoted string literals
 * (preserving whitespace/newlines so token boundaries stay intact).
 */
export function stripSqlNoise(sql) {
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
                if (sql[i] === "'" && sql[i + 1] === "'") {
                    i += 2;
                    continue;
                }
                if (sql[i] === "'") {
                    i++;
                    break;
                }
                i++;
            }
            out += "''";
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

/**
 * Extracts cumulative final active function bodies from sorted `{ file, sql }[]`.
 * Returns `Map<signatureKey, { name, file, body }>`.
 */
export function extractActiveSqlFunctions(sqlFiles) {
    const active = new Map();
    const createRe = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?)\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*\(([^)]*)\)[\s\S]*?\bAS\s+(\$[a-zA-Z0-9_]*\$)([\s\S]*?)\4/gi;
    const dropRe = /DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?(?:(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?)\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*(?:\(([^)]*)\))?/gi;

    for (const { file, sql } of sqlFiles) {
        if (/--\s*harness-ignore:\s*plpgsql-body/i.test(sql)) continue;

        let dm;
        dropRe.lastIndex = 0;
        while ((dm = dropRe.exec(sql)) !== null) {
            const schema = (dm[1] || 'public').toLowerCase();
            if (schema !== 'public') continue;
            const fnName = dm[2].toLowerCase();
            for (const key of Array.from(active.keys())) {
                if (key === fnName || key.startsWith(`${fnName}(`)) {
                    active.delete(key);
                }
            }
        }

        let cm;
        createRe.lastIndex = 0;
        while ((cm = createRe.exec(sql)) !== null) {
            const schema = (cm[1] || 'public').toLowerCase();
            if (schema !== 'public') continue;
            const fnName = cm[2].toLowerCase();
            active.set(fnName, { name: fnName, file, body: cm[5] || '' });
        }
    }
    return active;
}

function collectLocalExclusions(cleanBody) {
    const excluded = new Set();
    const tempRe = /CREATE\s+(?:TEMP|TEMPORARY)\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;
    let m;
    while ((m = tempRe.exec(cleanBody)) !== null) excluded.add(m[1].toLowerCase());

    const cteRe = /\bWITH\s+(?:RECURSIVE\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s*\(/gi;
    while ((m = cteRe.exec(cleanBody)) !== null) excluded.add(m[1].toLowerCase());
    return excluded;
}

function parseSetColumns(setClause) {
    const cols = [];
    let depth = 0;
    let current = '';
    for (let i = 0; i < setClause.length; i++) {
        const ch = setClause[i];
        if (ch === '(') depth++;
        else if (ch === ')' && depth > 0) depth--;
        if (ch === ',' && depth === 0) {
            cols.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) cols.push(current.trim());

    const result = [];
    for (const part of cols) {
        // Ignore multi-column tuple `(a, b) = (...)` for simplicity or extract individual cols
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const lhs = part.slice(0, eqIdx).trim();
        if (lhs.startsWith('(') && lhs.endsWith(')')) continue;
        const cleanCol = lhs.replace(/^"|"$/g, '').trim();
        if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cleanCol)) {
            result.push(cleanCol.toLowerCase());
        }
    }
    return result;
}

/**
 * Audits active PL/pgSQL function bodies (`{ name, file, body }[]`) against `tableCols`.
 */
export function auditPlpgsqlBodies(functions, tableCols) {
    const findings = [];
    if (!tableCols || tableCols.size === 0) return findings;

    const insertRe = /\bINSERT\s+INTO\s+(?:(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?)\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*\(([^)]+)\)/gi;
    const updateRe = /\bUPDATE\s+(?:ONLY\s+)?(?:(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?)\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?(?:\s+(?:AS\s+)?[a-zA-Z_][a-zA-Z0-9_]*)?\s+SET\s+([\s\S]*?)(?=\bWHERE\b|\bFROM\b|\bRETURNING\b|;|$)/gi;

    for (const { name, file, body } of functions) {
        if (!body || /--\s*harness-ignore:\s*plpgsql-body/i.test(body)) continue;
        const clean = stripSqlNoise(body)
            .replace(/\bON\s+CONFLICT[\s\S]*?\bDO\s+UPDATE\s+SET\b/gi, ' __ON_CONFLICT_SKIP__ ');
        const localExcluded = collectLocalExclusions(clean);

        let im;
        insertRe.lastIndex = 0;
        while ((im = insertRe.exec(clean)) !== null) {
            const schema = (im[1] || 'public').toLowerCase();
            if (NON_PUBLIC_SCHEMAS.has(schema) || schema !== 'public') continue;
            const table = im[2].toLowerCase();
            if (localExcluded.has(table)) continue;
            const knownCols = tableCols.get(table);
            if (!knownCols || knownCols.size === 0) continue;

            const rawCols = im[3].split(',').map(c => c.trim().replace(/^"|"$/g, '').toLowerCase());
            for (const col of rawCols) {
                if (!col || !/^[a-z_][a-z0-9_]*$/.test(col)) continue;
                if (!knownCols.has(col)) {
                    findings.push({
                        rule: 'PLPGSQL_INSERT_COLUMN_MISSING',
                        target: `${name}:${table}.${col}`,
                        file,
                        message: `Функция '${name}' (${file}) делает INSERT в '${table}' с несуществующей колонкой '${col}'.`,
                    });
                }
            }
        }

        let um;
        updateRe.lastIndex = 0;
        while ((um = updateRe.exec(clean)) !== null) {
            // Skip if preceded by `DO ` (already replaced above, double-check)
            const before = clean.slice(Math.max(0, um.index - 20), um.index);
            if (/\bDO\s*$/i.test(before)) continue;

            const schema = (um[1] || 'public').toLowerCase();
            if (NON_PUBLIC_SCHEMAS.has(schema) || schema !== 'public') continue;
            const table = um[2].toLowerCase();
            if (localExcluded.has(table)) continue;
            const knownCols = tableCols.get(table);
            if (!knownCols || knownCols.size === 0) continue;

            const setCols = parseSetColumns(um[3]);
            for (const col of setCols) {
                if (!knownCols.has(col)) {
                    findings.push({
                        rule: 'PLPGSQL_UPDATE_COLUMN_MISSING',
                        target: `${name}:${table}.${col}`,
                        file,
                        message: `Функция '${name}' (${file}) делает UPDATE '${table}' с несуществующей колонкой '${col}'.`,
                    });
                }
            }
        }
    }

    return findings;
}
