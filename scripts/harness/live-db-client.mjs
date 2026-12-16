#!/usr/bin/env node
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * Pure Read-Only Live DB Client (AI Yak Harness v5 leaf module).
 *
 * Zero imports from `scripts/verify-*.mjs` (eliminates circular ESM deadlocks).
 * Transport priority:
 *   1. Direct `psql` via DATABASE_URL / SUPABASE_DB_URL with `default_transaction_read_only=on`
 *   2. Supabase Management API via SUPABASE_ACCESS_TOKEN + SUPABASE_PROJECT_REF
 *   3. Linked Supabase CLI (`npx --no-install supabase db query --linked -o json`)
 */

function extractBalancedJson(text, startIdx) {
    const open = text[startIdx];
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    for (let i = startIdx; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === open) depth++;
        else if (ch === close) {
            depth--;
            if (depth === 0) return text.slice(startIdx, i + 1);
        }
    }
    return text.slice(startIdx);
}

function parseJsonFromMixedOutput(stdout) {
    const trimmed = String(stdout || '').trim();
    if (!trimmed) return [];
    const firstBrace = trimmed.indexOf('{');
    const firstBracket = trimmed.indexOf('[');
    let start = -1;
    if (firstBrace !== -1 && firstBracket !== -1) {
        start = Math.min(firstBrace, firstBracket);
    } else {
        start = Math.max(firstBrace, firstBracket);
    }
    if (start === -1) return [];
    const parsed = JSON.parse(extractBalancedJson(trimmed, start));
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.rows)) return parsed.rows;
    return [];
}

/**
 * Resolves linked Supabase project ref from `supabase/.temp/project-ref` or env.
 */
export function resolveSupabaseProjectRef(rootDir = process.cwd()) {
    if (process.env.SUPABASE_PROJECT_REF) return process.env.SUPABASE_PROJECT_REF.trim();
    const refFile = path.join(rootDir, 'supabase', '.temp', 'project-ref');
    if (fs.existsSync(refFile)) {
        return fs.readFileSync(refFile, 'utf8').trim() || null;
    }
    return null;
}

/**
 * Executes a strictly read-only SQL query and returns parsed JSON rows.
 * Returns `{ ok: true, transport, rows }` or `{ ok: false, skipped, error, rows: [] }`.
 */
export async function queryLiveSupabaseJson(sql, options = {}) {
    const rootDir = options.rootDir || process.cwd();
    const dbUrl = options.dbUrl || process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;

    // 1. Direct psql with read-only transaction guard
    if (dbUrl) {
        const wrapped = `SELECT COALESCE(json_agg(t), '[]'::json) FROM (${sql.replace(/;\s*$/, '')}) t;`;
        const res = spawnSync('psql', [dbUrl, '-t', '-A', '-c', wrapped], {
            encoding: 'utf8',
            timeout: options.timeoutMs || 20_000,
            env: {
                ...process.env,
                PGOPTIONS: `${process.env.PGOPTIONS || ''} -c default_transaction_read_only=on`.trim(),
            },
        });
        if (res.status === 0 && !res.error) {
            try {
                const rows = parseJsonFromMixedOutput(res.stdout);
                return { ok: true, transport: 'psql', rows };
            } catch (e) {
                return { ok: false, skipped: false, error: `psql JSON parse failed: ${e.message}`, rows: [] };
            }
        }
    }

    // 2. Supabase Management API (if PAT + ref available)
    const token = process.env.SUPABASE_ACCESS_TOKEN;
    const projectRef = resolveSupabaseProjectRef(rootDir);
    if (token && projectRef) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), options.timeoutMs || 20_000);
        try {
            const resp = await fetch(`https://api.supabase.com/v1/projects/${projectRef}/database/query`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ query: `BEGIN READ ONLY; ${sql.replace(/;\s*$/, '')}; COMMIT;` }),
                signal: controller.signal,
            });
            if (resp.ok) {
                const data = await resp.json();
                const rows = Array.isArray(data) ? data : (Array.isArray(data?.rows) ? data.rows : []);
                return { ok: true, transport: 'management-api', rows };
            }
        } catch {
            // Fall through to CLI transport
        } finally {
            clearTimeout(timer);
        }
    }

    // 3. Linked Supabase CLI fallback
    const cliRes = spawnSync(
        'npx',
        ['--no-install', 'supabase', 'db', 'query', '--linked', '-o', 'json', sql],
        {
            cwd: rootDir,
            encoding: 'utf8',
            timeout: options.timeoutMs || 25_000,
        }
    );
    if (cliRes.status === 0 && !cliRes.error) {
        try {
            const rows = parseJsonFromMixedOutput(cliRes.stdout);
            return { ok: true, transport: 'supabase-cli', rows };
        } catch (e) {
            return { ok: false, skipped: false, error: `supabase CLI JSON parse failed: ${e.message}`, rows: [] };
        }
    }

    return {
        ok: false,
        skipped: true,
        error: cliRes.stderr?.trim() || 'No live DB transport available (set DATABASE_URL or link supabase CLI).',
        rows: [],
    };
}
