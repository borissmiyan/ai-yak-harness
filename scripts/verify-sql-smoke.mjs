#!/usr/bin/env node
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    loadRepoProfile,
    parseCliFlag,
} from './harness/profile-loader.mjs';
import { splitSqlStatements } from './harness/sql-parser.mjs';

/**
 * Executable SQL Smoke Gate (AI Yak Harness v3).
 *
 * 1. Validates that every SQL smoke test file is strictly wrapped in a
 *    single rolled-back transaction (`BEGIN;` first, `ROLLBACK;` last,
 *    no top-level `COMMIT` or `END [WORK|TRANSACTION]`, no statements after `ROLLBACK`).
 * 2. When `DATABASE_URL` / `SUPABASE_DB_URL` is configured, executes each
 *    smoke file against real PostgreSQL with `psql -v ON_ERROR_STOP=1`.
 * 3. Supports `--file <path>` (e.g. CI self-test on ephemeral `postgres:17`)
 *    and `--require-db` (fail-closed when DB URL is absent).
 */

function sanitizeDbError(msg, secrets = []) {
    let out = String(msg || '');
    for (const s of secrets) {
        if (s && s.length > 4) out = out.split(s).join('[REDACTED]');
    }
    return out.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]');
}

/**
 * AST-aware transactional safety check using `splitSqlStatements()` so
 * dollar-quoted `DO $$ ... END $$;` blocks and comments never cause false positives.
 */
export function validateSmokeSqlSafety(sql, fileLabel = 'smoke.sql') {
    const errors = [];
    const statements = splitSqlStatements(sql || '');

    if (statements.length < 2) {
        errors.push(`${fileLabel}: SQL smoke-тест обязан содержать минимум BEGIN; ... ROLLBACK;.`);
        return { ok: false, errors, statementCount: statements.length };
    }

    const first = statements[0].trim();
    const last = statements[statements.length - 1].trim();

    if (!/^BEGIN\b/i.test(first)) {
        errors.push(`${fileLabel}: первый top-level оператор обязан быть BEGIN (сейчас: "${first.slice(0, 40)}").`);
    }
    if (!/^ROLLBACK\b/i.test(last)) {
        errors.push(`${fileLabel}: последний top-level оператор обязан быть ROLLBACK (сейчас: "${last.slice(0, 40)}").`);
    }

    for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i].trim();
        if (/^COMMIT\b/i.test(stmt) || /^END(?:\s+(?:WORK|TRANSACTION))?\s*$/i.test(stmt)) {
            errors.push(`${fileLabel}: запрещённый top-level COMMIT/END в smoke-тесте (оператор #${i + 1}).`);
        }
        if (i < statements.length - 1 && /^ROLLBACK\b/i.test(stmt)) {
            errors.push(`${fileLabel}: найдены операторы после ROLLBACK (оператор #${i + 1}).`);
        }
    }

    return { ok: errors.length === 0, errors, statementCount: statements.length };
}

function defaultExecPsql(dbUrl, filePath) {
    execFileSync(
        'psql',
        [dbUrl, '-v', 'ON_ERROR_STOP=1', '-f', filePath],
        {
            encoding: 'utf8',
            timeout: 30000,
            stdio: ['ignore', 'pipe', 'pipe'],
        }
    );
}

export function verifySqlSmoke(options = {}) {
    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    const configuredFiles = options.files
        || (options.file ? [options.file] : null)
        || profile?.overrides?.sqlSmokeFiles
        || ['supabase/tests/sql_invariants_smoke.sql'];

    const resolvedFiles = configuredFiles.map(f => path.isAbsolute(f) ? f : path.resolve(rootDir, f));
    const missing = resolvedFiles.filter(f => !fs.existsSync(f));

    if (missing.length > 0) {
        // If no explicit file was requested and default file does not exist in another repo, skip gracefully
        if (!options.file && !options.requireDb && !profile?.overrides?.sqlSmokeFiles) {
            console.log('✅ [SQL Smoke Gate v3] Файл supabase/tests/sql_invariants_smoke.sql не найден, проверка пропущена.');
            return { ok: true, skipped: true, executed: false, errors: [] };
        }
        const errs = missing.map(f => `Отсутствует SQL smoke-файл: ${path.relative(rootDir, f)}`);
        for (const e of errs) console.error(`🛑 [SQL Smoke Gate v3] ${e}`);
        return { ok: false, skipped: false, executed: false, errors: errs };
    }

    // 1. Validate transactional safety of every smoke SQL file
    const allErrors = [];
    for (const fp of resolvedFiles) {
        const sql = fs.readFileSync(fp, 'utf8');
        const safety = validateSmokeSqlSafety(sql, path.relative(rootDir, fp));
        if (!safety.ok) {
            allErrors.push(...safety.errors);
        }
    }

    if (allErrors.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [SQL SMOKE GATE v3] НАРУШЕНИЕ ТРАНЗАКЦИОННОЙ БЕЗОПАСНОСТИ SMOKE-ТЕСТА:');
        console.error('='.repeat(74));
        for (const e of allErrors) console.error(`  ❌ ${e}`);
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, executed: false, errors: allErrors };
    }

    // 2. Execute against PostgreSQL if DATABASE_URL / SUPABASE_DB_URL is set
    const dbUrl = options.dbUrl !== undefined
        ? options.dbUrl
        : (process.env.SUPABASE_DB_URL || process.env.DATABASE_URL || '');

    if (!dbUrl) {
        if (options.requireDb) {
            const err = 'Флаг --require-db активен, но DATABASE_URL / SUPABASE_DB_URL не задан.';
            console.error(`🛑 [SQL Smoke Gate v3] ${err}`);
            return { ok: false, skipped: true, executed: false, errors: [err] };
        }
        console.log(
            `🛡️ [SQL Smoke Gate v3] Транзакционная безопасность ${resolvedFiles.length} smoke-файлов подтверждена (BEGIN..ROLLBACK). Live-исполнение пропущено (DATABASE_URL не задан).`
        );
        return { ok: true, skipped: false, executed: false, errors: [] };
    }

    const execFn = options.execPsqlFn || defaultExecPsql;
    for (const fp of resolvedFiles) {
        try {
            execFn(dbUrl, fp);
        } catch (err) {
            const cleanErr = sanitizeDbError(err?.stderr || err?.message, [dbUrl]);
            console.error(`🛑 [SQL Smoke Gate v3] Ошибка исполнения ${path.relative(rootDir, fp)}:\n${cleanErr}`);
            return { ok: false, skipped: false, executed: true, errors: [cleanErr] };
        }
    }

    console.log(
        `🛡️ [SQL Smoke Gate v3] Успешно выполнено и откачено ${resolvedFiles.length} SQL smoke-файлов на живом PostgreSQL.`
    );
    return { ok: true, skipped: false, executed: true, errors: [] };
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    const args = process.argv.slice(2);
    const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
    const profilePath = parseCliFlag(args, '--profile');
    const file = parseCliFlag(args, '--file');
    const requireDb = args.includes('--require-db');
    const res = verifySqlSmoke({ rootDir, profilePath, file, requireDb });
    if (!res.ok) process.exit(1);
}
