#!/usr/bin/env node
import fs from 'fs';
import path from 'path';

/**
 * Depth-Aware JS/TS Query & SQL RPC Signature Parser (AI Yak Harness v5 leaf module).
 *
 * Handles:
 * - String literals (`'...'`, `"..."`, `` `...` ``) with escape sequences
 * - Line (`//`) and block (`/* ... *\/`) comments
 * - Top-level object keys in `.insert({ ... })`, `.insert([{ ... }])`, `.update({ ... })`, `.upsert({ ... })`
 * - Shorthand properties (`{ user_id, amount }`) while skipping spread (`...x`) & computed (`[k]: v`)
 * - Filter/order columns (`.eq`, `.neq`, `.gt`, `.gte`, `.lt`, `.lte`, `.in`, `.is`, `.order`, `.ilike`, `.like`)
 * - `.rpc('fn_name', { param1, param2 })` calls & SQL `CREATE FUNCTION` parameter extraction
 */

/**
 * Finds the index of the matching closing bracket/brace/paren starting at `openIdx`,
 * accurately skipping strings, template literals, and JS comments.
 */
export function findMatchingDelimiter(src, openIdx, openChar, closeChar) {
    let depth = 0;
    let i = openIdx;
    const len = src.length;
    while (i < len) {
        const ch = src[i];
        const next = src[i + 1];
        if (ch === '/' && next === '/') {
            const nl = src.indexOf('\n', i + 2);
            i = nl === -1 ? len : nl + 1;
            continue;
        }
        if (ch === '/' && next === '*') {
            const end = src.indexOf('*/', i + 2);
            i = end === -1 ? len : end + 2;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            i++;
            while (i < len) {
                if (src[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (src[i] === quote) {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (ch === openChar) depth++;
        else if (ch === closeChar) {
            depth--;
            if (depth === 0) return i;
        }
        i++;
    }
    return -1;
}

/**
 * Extracts ONLY top-level (depth === 0) static property keys from an object literal body
 * (excluding braces `{}`). Skips nested objects, arrays, spreads (`...x`), and computed keys (`[k]: v`).
 */
export function extractTopLevelObjectKeys(objBody) {
    const keys = [];
    const len = objBody.length;
    let i = 0;
    let braceDepth = 0;
    let bracketDepth = 0;
    let parenDepth = 0;
    let expectKey = true;

    const skipWsAndComments = () => {
        while (i < len) {
            const ch = objBody[i];
            if (/\s/.test(ch)) {
                i++;
            } else if (ch === '/' && objBody[i + 1] === '/') {
                const nl = objBody.indexOf('\n', i + 2);
                i = nl === -1 ? len : nl + 1;
            } else if (ch === '/' && objBody[i + 1] === '*') {
                const end = objBody.indexOf('*/', i + 2);
                i = end === -1 ? len : end + 2;
            } else {
                break;
            }
        }
    };

    const skipString = (quote) => {
        i++;
        while (i < len) {
            if (objBody[i] === '\\') {
                i += 2;
                continue;
            }
            if (objBody[i] === quote) {
                i++;
                break;
            }
            i++;
        }
    };

    while (i < len) {
        skipWsAndComments();
        if (i >= len) break;

        if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && expectKey) {
            // Skip spread (`...rest` or `...(cond && { ... })`)
            if (objBody.startsWith('...', i)) {
                expectKey = false;
                i += 3;
                continue;
            }
            // Skip computed property (`[expr]: val`)
            if (objBody[i] === '[') {
                const close = findMatchingDelimiter(objBody, i, '[', ']');
                i = close === -1 ? len : close + 1;
                expectKey = false;
                continue;
            }
            // Quoted key `'col_name': val`
            if (objBody[i] === "'" || objBody[i] === '"') {
                const start = i + 1;
                skipString(objBody[i]);
                const rawKey = objBody.slice(start, i - 1);
                skipWsAndComments();
                if (objBody[i] === ':' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(rawKey)) {
                    keys.push(rawKey.toLowerCase());
                }
                expectKey = false;
                continue;
            }
            // Identifier key `col_name: val` or shorthand `col_name,` / `col_name`
            const idMatch = objBody.slice(i).match(/^([a-zA-Z_][a-zA-Z0-9_]*)/);
            if (idMatch) {
                const name = idMatch[1];
                i += name.length;
                skipWsAndComments();
                const nextCh = objBody[i];
                if (nextCh === ':' || nextCh === ',' || nextCh === undefined) {
                    keys.push(name.toLowerCase());
                }
                expectKey = false;
                if (nextCh === ',') {
                    i++;
                    expectKey = true;
                }
                continue;
            }
            expectKey = false;
        }

        const ch = objBody[i];
        if (ch === "'" || ch === '"' || ch === '`') {
            skipString(ch);
            continue;
        }
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
            expectKey = true;
        }
        i++;
    }

    return keys;
}

/**
 * Extracts top-level keys from `.insert({ ... })` / `.insert([{ ... }])` / `.update({ ... })` / `.upsert({ ... })`
 * arguments inside a query chain bound to a specific table.
 */
export function extractWritePayloadKeysFromCall(src, openParenIdx) {
    const closeParenIdx = findMatchingDelimiter(src, openParenIdx, '(', ')');
    if (closeParenIdx === -1) return [];
    const argsSrc = src.slice(openParenIdx + 1, closeParenIdx).trimStart();
    if (!argsSrc) return [];

    // Single object literal `{ ... }`
    if (argsSrc[0] === '{') {
        const endObj = findMatchingDelimiter(argsSrc, 0, '{', '}');
        if (endObj === -1) return [];
        return extractTopLevelObjectKeys(argsSrc.slice(1, endObj));
    }

    // Array of object literals `[{ ... }, { ... }]`
    if (argsSrc[0] === '[') {
        const endArr = findMatchingDelimiter(argsSrc, 0, '[', ']');
        if (endArr === -1) return [];
        const inner = argsSrc.slice(1, endArr);
        const allKeys = new Set();
        let pos = 0;
        while (pos < inner.length) {
            while (pos < inner.length && /[\s,]/.test(inner[pos])) pos++;
            if (inner[pos] === '{') {
                const objEnd = findMatchingDelimiter(inner, pos, '{', '}');
                if (objEnd === -1) break;
                for (const k of extractTopLevelObjectKeys(inner.slice(pos + 1, objEnd))) {
                    allKeys.add(k);
                }
                pos = objEnd + 1;
            } else {
                break;
            }
        }
        return Array.from(allKeys);
    }

    return [];
}

/**
 * Extracts all `.rpc('fn_name', { param1, param2 })` calls from JS/TS source code.
 */
export function extractRpcCalls(content) {
    const calls = [];
    const rpcRegex = /\.rpc\s*\(\s*['"]([a-zA-Z0-9_]+)['"]/g;
    let m;
    while ((m = rpcRegex.exec(content)) !== null) {
        const fnName = m[1].toLowerCase();
        const openParenIdx = content.indexOf('(', m.index);
        const closeParenIdx = findMatchingDelimiter(content, openParenIdx, '(', ')');
        if (closeParenIdx === -1) continue;
        const inner = content.slice(openParenIdx + 1, closeParenIdx);
        const commaIdx = inner.indexOf(',');
        let params = [];
        if (commaIdx !== -1) {
            const secondArg = inner.slice(commaIdx + 1).trimStart();
            if (secondArg.startsWith('{')) {
                const objEnd = findMatchingDelimiter(secondArg, 0, '{', '}');
                if (objEnd !== -1) {
                    params = extractTopLevelObjectKeys(secondArg.slice(1, objEnd));
                }
            }
        }
        calls.push({ fnName, params });
    }
    return calls;
}

/**
 * Parses parameter names from a PostgreSQL function argument list string,
 * e.g. `p_user_id uuid, IN p_mode text DEFAULT 'merge'` -> Set(['p_user_id', 'p_mode']).
 */
export function parseSqlParamNames(argListStr) {
    const names = new Set();
    const cleaned = String(argListStr || '').replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!cleaned) return names;

    // Split on top-level commas (outside parentheses like numeric(10,2))
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < cleaned.length; i++) {
        if (cleaned[i] === '(') depth++;
        else if (cleaned[i] === ')') depth = Math.max(0, depth - 1);
        else if (cleaned[i] === ',' && depth === 0) {
            parts.push(cleaned.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(cleaned.slice(start));

    for (const raw of parts) {
        const part = raw.trim().replace(/^(?:INOUT|OUT|IN|VARIADIC)\s+/i, '');
        if (!part) continue;
        // First token is parameter name if followed by a type token
        const tokens = part.split(/\s+/);
        if (tokens.length >= 2) {
            const candidate = tokens[0].replace(/^"|"$/g, '').toLowerCase();
            if (/^[a-z_][a-z0-9_]*$/.test(candidate)) {
                names.add(candidate);
            }
        }
    }
    return names;
}

/**
 * Extracts public SQL function names & their parameter sets from `supabase/migrations/*.sql`.
 * Returns `Map<string, Set<string>>` (fnName -> union of parameter names across overloads).
 */
export function loadSqlFunctionsFromMigrations(rootDir) {
    const fnMap = new Map();
    const migrationsDir = path.join(rootDir, 'supabase', 'migrations');
    if (!fs.existsSync(migrationsDir)) return fnMap;

    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
    const createFnRegex = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:(?:public|"public")\.)?["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?\s*\(/gi;

    for (const file of files) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        let m;
        while ((m = createFnRegex.exec(sql)) !== null) {
            const fnName = m[1].toLowerCase();
            const openIdx = sql.indexOf('(', m.index + m[0].length - 1);
            const closeIdx = findMatchingDelimiter(sql, openIdx, '(', ')');
            if (closeIdx === -1) continue;
            const argsStr = sql.slice(openIdx + 1, closeIdx);
            const paramNames = parseSqlParamNames(argsStr);
            if (!fnMap.has(fnName)) fnMap.set(fnName, new Set());
            const existing = fnMap.get(fnName);
            for (const p of paramNames) existing.add(p);
        }
    }
    return fnMap;
}
