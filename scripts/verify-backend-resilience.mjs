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
import { queryLiveSupabaseJson } from './harness/live-db-client.mjs';
import { auditCostApiRateLimits, auditEnvContracts } from './harness/env-contract.mjs';

/**
 * Universal Backend Resilience Gate (AI Yak Harness v5).
 *
 * Scans serverless/Edge Function directories (`supabase/functions/` or configured
 * `overrides.resilience.serverDirs`) for:
 * 1. EDGE_FETCH_NO_TIMEOUT: raw `fetch(...)` calls without timeout protection
 *    (`fetchWithTimeout`, `AbortSignal.timeout`, `AbortController`, or `signal:`).
 * 2. EDGE_UNCHECKED_DB_WRITE: standalone `await <client>.from(...).(insert|update|delete|upsert)(...)`
 *    statements whose returned `{ error }` is completely discarded.
 * 3. (--live) LIVE_CRON_UNHEALTHY: verifies `pg_cron` jobs (if installed) are active
 *    and their latest run in `cron.job_run_details` did not fail.
 *
 * Zero project-specific hardcoding.
 */

const LIVE_CRON_SQL = `
SELECT
  to_regclass('cron.job') IS NOT NULL AS has_cron,
  COALESCE(
    (
      SELECT json_agg(row_to_json(t))
      FROM (
        SELECT
          j.jobid,
          j.jobname,
          j.active,
          (
            SELECT d.status
            FROM cron.job_run_details d
            WHERE d.jobid = j.jobid
            ORDER BY d.start_time DESC
            LIMIT 1
          ) AS last_status,
          (
            SELECT d.return_message
            FROM cron.job_run_details d
            WHERE d.jobid = j.jobid
            ORDER BY d.start_time DESC
            LIMIT 1
          ) AS last_msg
        FROM cron.job j
      ) t
    ),
    '[]'::json
  ) AS jobs;
`;

/**
 * Pure audit function over `{ relPath, content }[]`.
 */
export function auditBackendResilience(files, options = {}) {
    const profile = options.profile || {};
    const cfg = profile?.overrides?.resilience || {};
    const baseline = profile?.baseline?.backendResilience || [];

    const helperNames = new Set(['fetchWithTimeout', ...(cfg.timeoutFetchHelpers || [])]);
    const ignoreFetchFiles = new Set([
        'supabase/functions/_shared/fetch.ts',
        ...(cfg.ignoreFetchFiles || []),
    ]);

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

    const standaloneWriteRegex = /^\s*await\s+[a-zA-Z0-9_]+\.from\s*\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)\s*\.(insert|update|delete|upsert)\s*\(/;

    for (const { relPath, content } of files) {
        const lines = content.split('\n');

        // 1. EDGE_FETCH_NO_TIMEOUT
        if (!ignoreFetchFiles.has(relPath) && !hasIgnoreDirective(content, 'fetch-timeout')) {
            const rawFetchRegex = /\bfetch\s*\(/g;
            let fm;
            while ((fm = rawFetchRegex.exec(content)) !== null) {
                // Skip if preceded by identifier char (e.g. `myfetch(`) or dot (`obj.fetch(`)
                const prevChar = fm.index > 0 ? content[fm.index - 1] : '';
                if (/[a-zA-Z0-9_.$]/.test(prevChar)) continue;

                // Skip line comments
                const lineStart = content.lastIndexOf('\n', fm.index) + 1;
                const prefix = content.slice(lineStart, fm.index);
                if (prefix.trimStart().startsWith('//') || prefix.trimStart().startsWith('*')) continue;

                const windowBefore = content.slice(Math.max(0, fm.index - 450), fm.index);
                const windowAfter = content.slice(fm.index, Math.min(content.length, fm.index + 450));
                const combined = windowBefore + windowAfter;

                const hasTimeoutGuard =
                    /AbortController|AbortSignal\.timeout|\bsignal\s*:/.test(combined) ||
                    Array.from(helperNames).some(h => prefix.includes(h));

                if (!hasTimeoutGuard) {
                    const lineNum = content.slice(0, fm.index).split('\n').length;
                    record(
                        'EDGE_FETCH_NO_TIMEOUT',
                        `${relPath}:${lineNum}`,
                        relPath,
                        `Внешний вызов fetch() в '${relPath}:${lineNum}' не защищён таймаутом (используйте fetchWithTimeout / AbortController / AbortSignal.timeout).`
                    );
                }
            }
        }

        // 2. EDGE_UNCHECKED_DB_WRITE
        if (!hasIgnoreDirective(content, 'unchecked-db-write')) {
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                const wm = line.match(standaloneWriteRegex);
                if (!wm) continue;
                const prevLine = i > 0 ? lines[i - 1].trim() : '';
                // Skip if part of a multiline assignment / return / Promise.all array
                if (/[=,(\[]$/.test(prevLine) || /\breturn\s*$/.test(prevLine)) continue;
                const table = wm[1];
                const op = wm[2];
                record(
                    'EDGE_UNCHECKED_DB_WRITE',
                    `${relPath}:${i + 1}:${table}.${op}`,
                    relPath,
                    `Запись .from('${table}').${op}() в '${relPath}:${i + 1}' выполняется без проверки возвращаемой ошибки ({ error }).`
                );
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    for (const v of auditEnvContracts(files, { rootDir: options.rootDir, profile, frontendFiles: options.frontendFiles || [] })) {
        record(v.rule, v.key.slice(v.rule.length + 1), v.file, v.message);
    }
    for (const v of auditCostApiRateLimits(files, { profile })) {
        record(v.rule, v.key.slice(v.rule.length + 1), v.file, v.message);
    }
    const finalActiveKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, finalActiveKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export async function auditLiveCronHealth(rootDir) {
    const res = await queryLiveSupabaseJson(LIVE_CRON_SQL, { rootDir });
    if (!res.ok) return { ok: false, skipped: res.skipped, error: res.error, violations: [], jobCount: 0 };

    const row = res.rows[0];
    if (!row || !row.has_cron) {
        return { ok: true, skipped: true, violations: [], jobCount: 0, transport: res.transport };
    }

    const jobs = Array.isArray(row.jobs) ? row.jobs : [];
    const violations = [];
    for (const job of jobs) {
        const name = job.jobname || `job_${job.jobid}`;
        if (job.active === false) {
            violations.push({
                rule: 'LIVE_CRON_UNHEALTHY',
                key: `LIVE_CRON_UNHEALTHY:${name}:inactive`,
                file: 'cron.job',
                message: `Cron-задача '${name}' отключена (active = false).`,
            });
        } else if (job.last_status === 'failed') {
            violations.push({
                rule: 'LIVE_CRON_UNHEALTHY',
                key: `LIVE_CRON_UNHEALTHY:${name}:failed`,
                file: 'cron.job_run_details',
                message: `Последний запуск cron-задачи '${name}' завершился ошибкой: ${job.last_msg || 'failed'}.`,
            });
        }
    }
    return { ok: violations.length === 0, skipped: false, violations, jobCount: jobs.length, transport: res.transport };
}

export async function verifyBackendResilience(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Backend Resilience Gate v5] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Backend Resilience Gate v5] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const serverDirs = (profile?.overrides?.resilience?.serverDirs || ['supabase/functions'])
        .map(d => path.join(rootDir, d))
        .filter(d => fs.existsSync(d));

    const filePaths = serverDirs.flatMap(d => walkFiles(d, ['.ts', '.js', '.mjs'], { ignoreTests: true }));
    if (filePaths.length === 0 && !options.live) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const files = filePaths.map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const srcDir = path.join(rootDir, 'src');
    const frontendFiles = fs.existsSync(srcDir)
        ? walkFiles(srcDir, ['.ts', '.tsx'], { ignoreTests: true }).map(fp => ({
            relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
            content: fs.readFileSync(fp, 'utf8'),
        }))
        : [];

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditBackendResilience(files, {
        profile,
        rootDir,
        frontendFiles,
    });

    let cronInfo = '';
    if (options.live) {
        const cron = await auditLiveCronHealth(rootDir);
        if (!cron.ok && !cron.skipped) {
            for (const v of cron.violations) violations.push(v);
        } else if (!cron.skipped) {
            cronInfo = `, pg_cron: ${cron.jobCount} задач(и) здоровы (${cron.transport})`;
        }
    }

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [BACKEND RESILIENCE GATE v5] НАРУШЕНИЯ НАДЁЖНОСТИ СЕРВЕРНОГО КОДА:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Backend Resilience Gate v5', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Backend Resilience Gate v5] Проверено ${files.length} серверных файлов${cronInfo}: 0 новых нарушений (baseline: ${baselined.length}).`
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
        const res = await verifyBackendResilience({ rootDir, profilePath, printBaseline, strictRatchet, live });
        if (!res.ok) process.exit(1);
    })();
}
