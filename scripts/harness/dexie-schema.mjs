import fs from 'fs';
import path from 'path';

/**
 * Dexie Schema Version & Snapshot Gate (AI Yak Harness v10).
 *
 * Parses `this.version(N).stores({ ... })` blocks in Dexie DB files using
 * comment stripping and brace-balanced extraction, sorts versions numerically,
 * applies table additions/updates and `table: null` deletions, and compares
 * the merged effective schema against `.harness/dexie-schema.snapshot.json`.
 *
 * Fails with `DEXIE_SCHEMA_VERSION_MISMATCH` if table/index definitions change
 * without incrementing `maxVersion`.
 */

function stripCommentsPreserveStrings(source) {
    let out = '';
    let i = 0;
    let quote = null;
    while (i < source.length) {
        const ch = source[i];
        const next = source[i + 1];
        if (quote) {
            out += ch;
            if (ch === '\\' && i + 1 < source.length) {
                out += source[i + 1];
                i += 2;
                continue;
            }
            if (ch === quote) quote = null;
            i++;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch;
            out += ch;
            i++;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < source.length && source[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
            i += 2;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

function extractBalancedBraces(text, openBraceIdx) {
    let depth = 0;
    let quote = null;
    for (let i = openBraceIdx; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch;
            continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return text.slice(openBraceIdx + 1, i);
        }
    }
    return null;
}

function parseStoresObjectBody(body) {
    const tables = {};
    const entryRegex = /['"]?([a-zA-Z0-9_]+)['"]?\s*:\s*(null|'([^']*)'|"([^"]*)")/g;
    let m;
    while ((m = entryRegex.exec(body)) !== null) {
        const tableName = m[1];
        if (m[2] === 'null') {
            tables[tableName] = null;
        } else {
            tables[tableName] = (m[3] ?? m[4] ?? '').trim();
        }
    }
    return tables;
}

export function parseDexieSchema(source) {
    const cleaned = stripCommentsPreserveStrings(source || '');
    const versionRegex = /\.version\s*\(\s*(\d+)\s*\)\s*\.stores\s*\(\s*\{/g;
    const blocks = [];
    let m;
    while ((m = versionRegex.exec(cleaned)) !== null) {
        const version = Number(m[1]);
        const openBraceIdx = m.index + m[0].length - 1;
        const body = extractBalancedBraces(cleaned, openBraceIdx);
        if (body !== null) {
            blocks.push({ version, stores: parseStoresObjectBody(body) });
        }
    }

    blocks.sort((a, b) => a.version - b.version);

    const effectiveTables = {};
    let maxVersion = 0;
    for (const b of blocks) {
        if (b.version > maxVersion) maxVersion = b.version;
        for (const [tbl, def] of Object.entries(b.stores)) {
            if (def === null) {
                delete effectiveTables[tbl];
            } else {
                effectiveTables[tbl] = def;
            }
        }
    }

    const sortedTables = Object.fromEntries(
        Object.keys(effectiveTables).sort().map(k => [k, effectiveTables[k]])
    );

    return { maxVersion, versionCount: blocks.length, tables: sortedTables };
}

export function auditDexieSchema(rootDir, options = {}) {
    const profile = options.profile || {};
    const relDbPath = profile?.overrides?.dexieSchemaFile || 'src/db/db.ts';
    const absDbPath = path.join(rootDir, relDbPath);
    if (!fs.existsSync(absDbPath)) {
        return { skipped: true, violations: [] };
    }

    const source = fs.readFileSync(absDbPath, 'utf8');
    const parsed = parseDexieSchema(source);
    const snapshotPath = path.join(rootDir, '.harness', 'dexie-schema.snapshot.json');
    const violations = [];

    if (parsed.versionCount === 0) {
        return { skipped: true, violations: [] };
    }

    if (!fs.existsSync(snapshotPath)) {
        if (options.updateSnapshot) {
            fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
            fs.writeFileSync(snapshotPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
            return { skipped: false, updated: true, parsed, violations: [] };
        }
        violations.push({
            rule: 'DEXIE_SNAPSHOT_MISSING',
            key: `DEXIE_SNAPSHOT_MISSING:${relDbPath}`,
            file: relDbPath,
            message: `Отсутствует .harness/dexie-schema.snapshot.json. Запустите \`node scripts/verify-sync-and-storage.mjs --update-dexie-snapshot\`.`,
        });
        return { skipped: false, parsed, violations };
    }

    if (options.updateSnapshot) {
        fs.writeFileSync(snapshotPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
        return { skipped: false, updated: true, parsed, violations: [] };
    }

    const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    const currentTablesJson = JSON.stringify(parsed.tables);
    const snapTablesJson = JSON.stringify(snap.tables || {});

    if (currentTablesJson !== snapTablesJson && parsed.maxVersion <= (snap.maxVersion || 0)) {
        violations.push({
            rule: 'DEXIE_SCHEMA_VERSION_MISMATCH',
            key: `DEXIE_SCHEMA_VERSION_MISMATCH:${relDbPath}:v${parsed.maxVersion}`,
            file: relDbPath,
            message: `Схема Dexie в '${relDbPath}' изменена без увеличения номера версии (maxVersion=${parsed.maxVersion}, snapshot=v${snap.maxVersion}). Добавьте this.version(${parsed.maxVersion + 1}).stores({...}) и обновите snapshot.`,
        });
    } else if (currentTablesJson !== snapTablesJson && parsed.maxVersion > (snap.maxVersion || 0)) {
        violations.push({
            rule: 'DEXIE_SNAPSHOT_STALE',
            key: `DEXIE_SNAPSHOT_STALE:${relDbPath}:v${parsed.maxVersion}`,
            file: '.harness/dexie-schema.snapshot.json',
            message: `Версия Dexie обновлена до v${parsed.maxVersion}, но .harness/dexie-schema.snapshot.json устарел. Запустите \`node scripts/verify-sync-and-storage.mjs --update-dexie-snapshot\`.`,
        });
    }

    return { skipped: false, parsed, violations };
}
