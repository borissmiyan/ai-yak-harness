#!/usr/bin/env node
import fs from 'fs';
import path from 'path';

/**
 * Cumulative PostgreSQL / Supabase Migration Parser for AI Yak Harness v2.
 *
 * Handles:
 * - Arbitrary dollar-quoting tags ($$, $function$, $func$, $patch$, etc.)
 * - Single-quoted strings with escaped quotes ('') and SQL comments (--, /* *\/)
 * - Overloaded function signatures: public.fn_name(uuid, text)
 * - Cumulative state across sorted migrations:
 *   CREATE [OR REPLACE] FUNCTION, ALTER FUNCTION, DROP FUNCTION,
 *   GRANT/REVOKE EXECUTE ON FUNCTION, CREATE/DROP POLICY,
 *   CREATE/ALTER/DROP TABLE, CREATE [OR REPLACE] [MATERIALIZED] VIEW,
 *   CREATE/DROP TRIGGER.
 */

/**
 * Splits a SQL script into top-level statements while respecting dollar-quoting,
 * single-quoted strings, and SQL comments.
 */
export function splitSqlStatements(sql) {
    const statements = [];
    let current = '';
    let i = 0;
    const len = sql.length;
    let inSingleQuote = false;
    let dollarTag = null;

    while (i < len) {
        const ch = sql[i];
        const next = sql[i + 1];

        if (!inSingleQuote && !dollarTag) {
            if (ch === '-' && next === '-') {
                while (i < len && sql[i] !== '\n') i++;
                current += '\n';
                continue;
            }
            if (ch === '/' && next === '*') {
                i += 2;
                while (i < len - 1 && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
                i += 2;
                current += ' ';
                continue;
            }
            if (ch === "'") {
                inSingleQuote = true;
                current += ch;
                i++;
                continue;
            }
            if (ch === '$') {
                const tagMatch = sql.slice(i).match(/^\$([a-zA-Z_][a-zA-Z0-9_]*)?\$/);
                if (tagMatch) {
                    dollarTag = tagMatch[0];
                    current += dollarTag;
                    i += dollarTag.length;
                    continue;
                }
            }
            if (ch === ';') {
                const trimmed = current.trim();
                if (trimmed) statements.push(trimmed);
                current = '';
                i++;
                continue;
            }
            current += ch;
            i++;
        } else if (inSingleQuote) {
            current += ch;
            if (ch === "'" && next === "'") {
                current += next;
                i += 2;
                continue;
            }
            if (ch === "'") inSingleQuote = false;
            i++;
        } else if (dollarTag) {
            if (sql.startsWith(dollarTag, i)) {
                current += dollarTag;
                i += dollarTag.length;
                dollarTag = null;
            } else {
                current += ch;
                i++;
            }
        }
    }

    const tail = current.trim();
    if (tail) statements.push(tail);
    return statements;
}

/**
 * Normalizes a Postgres function argument list to canonical type names so
 * CREATE FUNCTION f(p_id UUID DEFAULT NULL) matches REVOKE ... ON FUNCTION f(uuid).
 */
export function normalizeArgTypes(rawArgs) {
    if (!rawArgs || !rawArgs.trim()) return '';
    const parts = [];
    let depth = 0;
    let cur = '';
    for (let i = 0; i < rawArgs.length; i++) {
        const c = rawArgs[i];
        if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        if (c === ',' && depth === 0) {
            parts.push(cur.trim());
            cur = '';
        } else {
            cur += c;
        }
    }
    if (cur.trim()) parts.push(cur.trim());

    const normalized = [];
    for (const part of parts) {
        if (!part) continue;
        // Drop OUT / TABLE params from identity signature
        if (/^OUT\b/i.test(part)) continue;
        // Strip DEFAULT / := ...
        let cleaned = part.replace(/\bDEFAULT\b[\s\S]*$/i, '').replace(/:=[\s\S]*$/, '').trim();
        // Strip IN / INOUT / VARIADIC mode keywords
        cleaned = cleaned.replace(/^(?:INOUT|IN|VARIADIC)\s+/i, '').trim();
        // Extract type: if two+ tokens and first isn't a multi-word type starter, drop param name
        const tokens = cleaned.split(/\s+/);
        const typeStarters = new Set([
            'character', 'double', 'timestamp', 'time', 'bit', 'interval',
            'bigint', 'int', 'int4', 'int8', 'integer', 'smallint', 'numeric',
            'decimal', 'real', 'text', 'varchar', 'uuid', 'boolean', 'bool',
            'json', 'jsonb', 'date', 'bytea', 'regclass', 'anyelement', 'void',
        ]);
        let typeExpr = cleaned;
        if (tokens.length >= 2 && !typeStarters.has(tokens[0].toLowerCase().replace(/\(.*$/, ''))) {
            typeExpr = tokens.slice(1).join(' ');
        }
        typeExpr = typeExpr
            .toLowerCase()
            .replace(/\s+/g, ' ')
            .replace(/\bcharacter varying\b/g, 'text')
            .replace(/\bvarchar(?:\(\d+\))?\b/g, 'text')
            .replace(/\bint4\b/g, 'integer')
            .replace(/\bint8\b/g, 'bigint')
            .replace(/\bbool\b/g, 'boolean')
            .replace(/\btimestamp with time zone\b/g, 'timestamptz')
            .replace(/\btimestamp without time zone\b/g, 'timestamp')
            .replace(/^public\./, '')
            .trim();
        normalized.push(typeExpr);
    }
    return normalized.join(',');
}

/**
 * Extracts function header, body, and trailing attributes from CREATE FUNCTION.
 */
function parseCreateFunction(stmt, sourceFile) {
    const headMatch = stmt.match(
        /^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?\s*\(/i
    );
    if (!headMatch) return null;

    const name = headMatch[1].toLowerCase();
    const argsStart = headMatch[0].length;
    let depth = 1;
    let idx = argsStart;
    while (idx < stmt.length && depth > 0) {
        if (stmt[idx] === '(') depth++;
        else if (stmt[idx] === ')') depth--;
        idx++;
    }
    if (depth !== 0) return null;

    const rawArgs = stmt.slice(argsStart, idx - 1);
    const rest = stmt.slice(idx);

    // Extract dollar-quoted or single-quoted body to separate header/footer attributes
    let body = '';
    let metaOutsideBody = rest;
    const dollarMatch = rest.match(/AS\s+(\$(?:[a-zA-Z_][a-zA-Z0-9_]*)?\$)([\s\S]*?)\1/i);
    if (dollarMatch) {
        body = dollarMatch[2];
        metaOutsideBody = rest.slice(0, dollarMatch.index) + ' ' + rest.slice(dollarMatch.index + dollarMatch[0].length);
    } else {
        const sqMatch = rest.match(/AS\s+'((?:''|[^'])*)'/i);
        if (sqMatch) {
            body = sqMatch[1].replace(/''/g, "'");
            metaOutsideBody = rest.slice(0, sqMatch.index) + ' ' + rest.slice(sqMatch.index + sqMatch[0].length);
        }
    }

    const argSig = normalizeArgTypes(rawArgs);
    const signature = `${name}(${argSig})`;
    const returnsTrigger = /\bRETURNS\s+TRIGGER\b/i.test(metaOutsideBody);
    const isSecurityDefiner = /\bSECURITY\s+DEFINER\b/i.test(metaOutsideBody);
    const searchPathMatch = metaOutsideBody.match(/\bSET\s+search_path\s*(?:=|TO)\s*([^;\n]+)/i);
    const acceptsUserIdParam = /\b(?:p_user_id|target_user_id|p_uid|claiming_user_id)\b/i.test(rawArgs);
    const hasAuthUidCheck = /\bauth\.uid\(\)/i.test(body) || /\bcurrent_setting\s*\(\s*'request\.jwt/i.test(body);

    return {
        name,
        signature,
        rawArgs,
        returnsTrigger,
        isSecurityDefiner,
        hasSearchPath: Boolean(searchPathMatch),
        searchPath: searchPathMatch ? searchPathMatch[1].trim() : null,
        acceptsUserIdParam,
        hasAuthUidCheck,
        body,
        sourceFile,
    };
}

function findMatchingFunctions(functionsMap, name, rawArgs) {
    const matches = [];
    if (rawArgs !== null) {
        const sig = `${name}(${normalizeArgTypes(rawArgs)})`;
        if (functionsMap.has(sig)) return [functionsMap.get(sig)];
    }
    for (const fn of functionsMap.values()) {
        if (fn.name === name) matches.push(fn);
    }
    return matches;
}

function parseCreateTableColumns(body) {
    const cols = new Set();
    let depth = 0;
    let cur = '';
    const items = [];
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        if (c === ',' && depth === 0) {
            items.push(cur.trim());
            cur = '';
        } else {
            cur += c;
        }
    }
    if (cur.trim()) items.push(cur.trim());

    const constraintStarters = /^(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE|LIKE)\b/i;
    for (const item of items) {
        if (!item || constraintStarters.test(item)) continue;
        const m = item.match(/^["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?\s+/);
        if (m) cols.add(m[1].toLowerCase());
    }
    return cols;
}

/**
 * Replays an array of `{ file, sql }` migrations in chronological order and
 * produces the cumulative database security & schema state.
 */
export function buildCumulativeSqlState(migrations) {
    const state = {
        functions: new Map(),
        policies: new Map(),
        tables: new Map(),
        triggers: new Map(),
    };

    const ensureTable = (tableName, isView = false) => {
        const key = tableName.toLowerCase();
        if (!state.tables.has(key)) {
            state.tables.set(key, { name: key, columns: new Set(), rlsEnabled: false, isView });
        }
        return state.tables.get(key);
    };

    for (const { file, sql } of migrations) {
        const statements = splitSqlStatements(sql);
        for (const stmt of statements) {
            // 1. CREATE [OR REPLACE] FUNCTION
            if (/^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\b/i.test(stmt)) {
                const parsed = parseCreateFunction(stmt, file);
                if (!parsed) continue;
                const prev = state.functions.get(parsed.signature);
                state.functions.set(parsed.signature, {
                    ...parsed,
                    hadSecurityDefiner: Boolean(prev?.isSecurityDefiner || prev?.hadSecurityDefiner),
                    lostSecurityDefiner: Boolean(prev?.isSecurityDefiner && !parsed.isSecurityDefiner),
                    revokedFromPublic: prev ? prev.revokedFromPublic : false,
                    revokedFromAnon: prev ? prev.revokedFromAnon : false,
                    grantedToAnon: prev ? prev.grantedToAnon : false,
                    grantedToAuthenticated: prev ? prev.grantedToAuthenticated : true,
                    grantedToServiceRole: prev ? prev.grantedToServiceRole : true,
                });
                continue;
            }

            // 2. ALTER FUNCTION
            const alterFn = stmt.match(
                /^ALTER\s+FUNCTION\s+(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?\s*(?:\(([^)]*)\))?([\s\S]*)$/i
            );
            if (alterFn) {
                const fnName = alterFn[1].toLowerCase();
                const fnArgs = alterFn[2] !== undefined ? alterFn[2] : null;
                const rest = alterFn[3];
                for (const fn of findMatchingFunctions(state.functions, fnName, fnArgs)) {
                    if (/\bSET\s+search_path\b/i.test(rest)) fn.hasSearchPath = true;
                    if (/\bSECURITY\s+DEFINER\b/i.test(rest)) {
                        fn.isSecurityDefiner = true;
                        fn.lostSecurityDefiner = false;
                    }
                    if (/\bSECURITY\s+INVOKER\b/i.test(rest)) {
                        if (fn.isSecurityDefiner) fn.lostSecurityDefiner = true;
                        fn.isSecurityDefiner = false;
                    }
                }
                continue;
            }

            // 3. DROP FUNCTION
            const dropFn = stmt.match(
                /^DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?\s*(?:\(([^)]*)\))?/i
            );
            if (dropFn) {
                const fnName = dropFn[1].toLowerCase();
                const fnArgs = dropFn[2] !== undefined ? dropFn[2] : null;
                for (const fn of findMatchingFunctions(state.functions, fnName, fnArgs)) {
                    state.functions.delete(fn.signature);
                }
                continue;
            }

            // 4. REVOKE / GRANT EXECUTE ON FUNCTION
            const revokeFn = stmt.match(
                /^REVOKE\s+(?:ALL(?:\s+PRIVILEGES)?|EXECUTE)\s+ON\s+FUNCTION\s+(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?\s*(?:\(([^)]*)\))?\s+FROM\s+([\s\S]+)$/i
            );
            if (revokeFn) {
                const fnName = revokeFn[1].toLowerCase();
                const fnArgs = revokeFn[2] !== undefined ? revokeFn[2] : null;
                const roles = revokeFn[3].toLowerCase();
                for (const fn of findMatchingFunctions(state.functions, fnName, fnArgs)) {
                    if (/\bpublic\b/.test(roles)) fn.revokedFromPublic = true;
                    if (/\banon\b/.test(roles)) {
                        fn.revokedFromAnon = true;
                        fn.grantedToAnon = false;
                    }
                    if (/\bauthenticated\b/.test(roles)) fn.grantedToAuthenticated = false;
                }
                continue;
            }

            const grantFn = stmt.match(
                /^GRANT\s+(?:ALL(?:\s+PRIVILEGES)?|EXECUTE)\s+ON\s+FUNCTION\s+(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?\s*(?:\(([^)]*)\))?\s+TO\s+([\s\S]+)$/i
            );
            if (grantFn) {
                const fnName = grantFn[1].toLowerCase();
                const fnArgs = grantFn[2] !== undefined ? grantFn[2] : null;
                const roles = grantFn[3].toLowerCase();
                for (const fn of findMatchingFunctions(state.functions, fnName, fnArgs)) {
                    if (/\bpublic\b/.test(roles)) fn.revokedFromPublic = false;
                    if (/\banon\b/.test(roles)) {
                        fn.grantedToAnon = true;
                        fn.revokedFromAnon = false;
                    }
                    if (/\bauthenticated\b/.test(roles)) fn.grantedToAuthenticated = true;
                    if (/\bservice_role\b/.test(roles)) fn.grantedToServiceRole = true;
                }
                continue;
            }

            // 5. CREATE / DROP POLICY
            const createPol = stmt.match(
                /^CREATE\s+POLICY\s+["']?([^"']+?)["']?\s+ON\s+(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?([\s\S]*)$/i
            );
            if (createPol) {
                const polName = createPol[1].trim();
                const table = createPol[2].toLowerCase();
                const rest = createPol[3];
                const cmdMatch = rest.match(/\bFOR\s+(SELECT|INSERT|UPDATE|DELETE|ALL)\b/i);
                const toMatch = rest.match(/\bTO\s+([\s\S]*?)(?=\bUSING\b|\bWITH\s+CHECK\b|$)/i);
                const roles = toMatch
                    ? toMatch[1]
                          .split(',')
                          .map(r => r.trim().replace(/^["']|["']$/g, '').toLowerCase())
                          .filter(Boolean)
                    : ['public'];
                const usingMatch = rest.match(/\bUSING\s*\(([\s\S]*?)\)(?:\s+WITH\s+CHECK|$)/i);
                const checkMatch = rest.match(/\bWITH\s+CHECK\s*\(([\s\S]*?)\)\s*$/i);
                state.policies.set(`${table}::${polName.toLowerCase()}`, {
                    table,
                    name: polName,
                    command: cmdMatch ? cmdMatch[1].toUpperCase() : 'ALL',
                    roles: roles.length > 0 ? roles : ['public'],
                    usingExpr: usingMatch ? usingMatch[1].trim() : '',
                    withCheckExpr: checkMatch ? checkMatch[1].trim() : '',
                    sourceFile: file,
                });
                continue;
            }

            const dropPol = stmt.match(
                /^DROP\s+POLICY\s+(?:IF\s+EXISTS\s+)?["']?([^"']+?)["']?\s+ON\s+(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?/i
            );
            if (dropPol) {
                state.policies.delete(`${dropPol[2].toLowerCase()}::${dropPol[1].trim().toLowerCase()}`);
                continue;
            }

            // 6. CREATE TABLE / ALTER TABLE / DROP TABLE / VIEWS
            const createTbl = stmt.match(
                /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?\s*\(([\s\S]*)\)/i
            );
            if (createTbl) {
                const tbl = ensureTable(createTbl[1], false);
                for (const col of parseCreateTableColumns(createTbl[2])) tbl.columns.add(col);
                continue;
            }

            const alterTbl = stmt.match(
                /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?\s+([\s\S]+)$/i
            );
            if (alterTbl) {
                const tbl = ensureTable(alterTbl[1], false);
                const ops = alterTbl[2];
                if (/\bENABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(ops)) tbl.rlsEnabled = true;
                for (const m of ops.matchAll(/\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?\s+(?!CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK)/gi)) {
                    tbl.columns.add(m[1].toLowerCase());
                }
                for (const m of ops.matchAll(/\bDROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?/gi)) {
                    tbl.columns.delete(m[1].toLowerCase());
                }
                const renameCol = ops.match(/\bRENAME\s+COLUMN\s+["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?\s+TO\s+["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?/i);
                if (renameCol) {
                    tbl.columns.delete(renameCol[1].toLowerCase());
                    tbl.columns.add(renameCol[2].toLowerCase());
                }
                continue;
            }

            const dropTbl = stmt.match(
                /^DROP\s+(?:MATERIALIZED\s+VIEW|VIEW|TABLE)\s+(?:IF\s+EXISTS\s+)?(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?/i
            );
            if (dropTbl) {
                state.tables.delete(dropTbl[1].toLowerCase());
                continue;
            }

            const createView = stmt.match(
                /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?/i
            );
            if (createView) {
                ensureTable(createView[1], true);
                continue;
            }

            // 7. CREATE / DROP TRIGGER
            const createTrg = stmt.match(
                /^CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+["']?([a-zA-Z0-9_]+)["']?\s+(BEFORE|AFTER|INSTEAD\s+OF)\s+([\s\S]+?)\s+ON\s+(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?[\s\S]*?EXECUTE\s+(?:FUNCTION|PROCEDURE)\s+(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?/i
            );
            if (createTrg) {
                const trgName = createTrg[1].toLowerCase();
                const table = createTrg[4].toLowerCase();
                state.triggers.set(`${table}::${trgName}`, {
                    name: trgName,
                    table,
                    timing: createTrg[2].toUpperCase(),
                    events: createTrg[3].toUpperCase(),
                    functionName: createTrg[5].toLowerCase(),
                    sourceFile: file,
                });
                continue;
            }

            const dropTrg = stmt.match(
                /^DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?["']?([a-zA-Z0-9_]+)["']?\s+ON\s+(?:(?:public|"public")\.)?["']?([a-zA-Z0-9_]+)["']?/i
            );
            if (dropTrg) {
                state.triggers.delete(`${dropTrg[2].toLowerCase()}::${dropTrg[1].toLowerCase()}`);
            }
        }
    }

    return state;
}

/**
 * Loads strictly `supabase/migrations/*.sql` (never migrations_backup/ or migrations_temp/).
 */
export function loadProjectMigrations(rootDir = process.cwd()) {
    const migDir = path.join(rootDir, 'supabase', 'migrations');
    if (!fs.existsSync(migDir)) return [];
    return fs
        .readdirSync(migDir)
        .filter(f => f.endsWith('.sql'))
        .sort((a, b) => a.localeCompare(b))
        .map(f => ({
            file: path.join('supabase', 'migrations', f),
            sql: fs.readFileSync(path.join(migDir, f), 'utf8'),
        }));
}
