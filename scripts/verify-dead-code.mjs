#!/usr/bin/env node
import { spawnSync } from 'child_process';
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
 * Dead Client Code Ratchet Gate (`knip` v6, AI Yak Harness v10).
 *
 * Runs `npx knip --reporter json` (handling `knip` exit code 1 when issues exist)
 * and parses `{ issues: [...] }` for unused `files` and `exports`.
 * Under `--strict-ratchet` + `.harness/repo-profile.json` `baseline.deadCode`,
 * guarantees ZERO new dead client files or unused exports can be introduced.
 */

export function parseKnipIssues(rawJson) {
    let parsed;
    try {
        parsed = JSON.parse(rawJson || '{}');
    } catch {
        return { ok: false, files: [], exports: [], error: 'Failed to parse knip JSON output' };
    }

    const files = new Set();
    const exportsSet = new Set();

    for (const issue of parsed.issues || []) {
        if (Array.isArray(issue.files)) {
            for (const f of issue.files) {
                const name = typeof f === 'string' ? f : f?.name;
                if (name) files.add(String(name));
            }
        }
        // knip@6 top-level issue has `file` + `exports: [{ name, ... }]`
        if (issue.file && Array.isArray(issue.exports) && issue.exports.length > 0) {
            for (const exp of issue.exports) {
                const name = typeof exp === 'string' ? exp : exp?.name;
                if (name) exportsSet.add(`${issue.file}#${name}`);
            }
        }
    }

    // Also support top-level `files` if older knip format is ever encountered
    if (Array.isArray(parsed.files)) {
        for (const f of parsed.files) files.add(String(f));
    }

    return {
        ok: true,
        files: [...files].sort(),
        exports: [...exportsSet].sort(),
    };
}

export function auditDeadCodeReport(knipResult, options = {}) {
    const baseline = options.profile?.baseline?.deadCode || [];
    const violations = [];
    const baselined = [];
    const seen = new Set();

    const record = (rule, target, file, message) => {
        const key = `${rule}:${target}`;
        if (seen.has(key)) return;
        seen.add(key);
        const item = { rule, key, file, message };
        if (isBaselineMatch(baseline, key)) {
            baselined.push(item);
        } else {
            violations.push(item);
        }
    };

    for (const f of knipResult.files || []) {
        record('DEAD_CLIENT_FILE', f, f, `Неиспользуемый файл '${f}' (knip). Удалите или подключите его.`);
    }
    for (const exp of knipResult.exports || []) {
        const file = exp.split('#')[0];
        record('DEAD_CLIENT_EXPORT', exp, file, `Неиспользуемый экспорт '${exp}' (knip).`);
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyDeadCode(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Dead Code Gate v10] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const pkgPath = path.join(rootDir, 'package.json');
    const hasKnipConfig = fs.existsSync(path.join(rootDir, 'knip.json')) || fs.existsSync(path.join(rootDir, 'knip.jsonc'));
    let hasKnipDep = false;
    if (!hasKnipConfig && fs.existsSync(pkgPath)) {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            hasKnipDep = Boolean(pkg.knip || pkg.devDependencies?.knip || pkg.dependencies?.knip);
        } catch {
            hasKnipDep = false;
        }
    }
    if (!hasKnipConfig && !hasKnipDep) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    let knipResult = options.knipResult;
    if (!knipResult) {
        const proc = spawnSync('npx', ['knip', '--reporter', 'json'], {
            cwd: rootDir,
            encoding: 'utf8',
            maxBuffer: 20 * 1024 * 1024,
        });
        // knip@6 exits with 0 (clean) or 1 (issues found); >1 indicates config/runtime crash
        if (proc.status !== 0 && proc.status !== 1) {
            console.error(`🛑 [Dead Code Gate v10] knip завершился с кодом ${proc.status}: ${proc.stderr || proc.stdout}`);
            return { ok: false, skipped: false, violations: [{ rule: 'KNIP_EXEC_FAILED', key: 'KNIP_EXEC_FAILED', file: 'knip.json', message: proc.stderr || 'knip error' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
        }
        knipResult = parseKnipIssues(proc.stdout);
        if (!knipResult.ok) {
            return { ok: false, skipped: false, violations: [{ rule: 'KNIP_PARSE_FAILED', key: 'KNIP_PARSE_FAILED', file: 'knip.json', message: knipResult.error }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
        }
    }

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditDeadCodeReport(knipResult, { profile });

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [DEAD CODE GATE v10] НАЙДЕН НОВЫЙ МЁРТВЫЙ КЛИЕНТСКИЙ КОД:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Dead Code Gate v10', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Dead Code Gate v10] Проверено через knip: 0 новых мёртвых файлов/экспортов (baseline: ${baselined.length}).`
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
    const res = verifyDeadCode({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
