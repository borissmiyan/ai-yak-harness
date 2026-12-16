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
    walkFiles,
} from './harness/profile-loader.mjs';

/**
 * Orphaned / Dead Backend Endpoints Gate (AI Yak Harness v6.5).
 *
 * Detects deployed Edge Functions (`supabase/functions/<name>/index.{ts,js}`) that are
 * never referenced in `src/`, other `supabase/functions/` folders, `supabase/migrations/`,
 * `.github/`, or `workers/`, and are not declared as legitimate external entrypoints
 * in `profile.overrides.externalEntrypointFunctions` (e.g. webhooks / cron jobs).
 *
 * Zero project-specific hardcoding — supports `--strict-ratchet` via `profile.baseline.deadBackend`.
 */

export function discoverFunctionDirs(rootDir) {
    const fnRoot = path.join(rootDir, 'supabase', 'functions');
    if (!fs.existsSync(fnRoot)) return [];
    return fs.readdirSync(fnRoot, { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.'))
        .filter(d =>
            fs.existsSync(path.join(fnRoot, d.name, 'index.ts')) ||
            fs.existsSync(path.join(fnRoot, d.name, 'index.js'))
        )
        .map(d => d.name)
        .sort();
}

/**
 * Pure audit function over `functionNames: string[]` and `referenceFiles: { relPath, content }[]`.
 */
export function auditDeadBackend(functionNames, referenceFiles, profile = {}) {
    const baseline = profile?.baseline?.deadBackend || [];
    const externalEntrypoints = new Set(profile?.overrides?.externalEntrypointFunctions || []);
    const violations = [];
    const baselined = [];

    for (const fnName of functionNames) {
        if (externalEntrypoints.has(fnName)) continue;

        const ownPrefix = `supabase/functions/${fnName}/`;
        let referenced = false;
        for (const { relPath, content } of referenceFiles) {
            if (relPath.startsWith(ownPrefix)) continue;
            if (content.includes(fnName)) {
                referenced = true;
                break;
            }
        }

        if (!referenced) {
            const key = `DEAD_EDGE_FUNCTION:${fnName}`;
            const item = {
                rule: 'DEAD_EDGE_FUNCTION',
                key,
                file: `supabase/functions/${fnName}/index.ts`,
                message: `Edge Function '${fnName}' нигде не вызывается (нет ссылок в src/, functions/, migrations/, workers/, .github/) и не указана в overrides.externalEntrypointFunctions.`,
            };
            if (isBaselineMatch(baseline, key)) {
                baselined.push(item);
            } else {
                violations.push(item);
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyDeadBackend(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Dead Backend Gate v6.5] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Dead Backend Gate v6.5] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const functionNames = discoverFunctionDirs(rootDir);
    if (functionNames.length === 0) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const searchRoots = [
        { dir: path.join(rootDir, 'src'), exts: ['.ts', '.tsx', '.js', '.jsx'] },
        { dir: path.join(rootDir, 'supabase', 'functions'), exts: ['.ts', '.js'] },
        { dir: path.join(rootDir, 'supabase', 'migrations'), exts: ['.sql'] },
        { dir: path.join(rootDir, '.github'), exts: ['.yml', '.yaml'] },
        { dir: path.join(rootDir, 'workers'), exts: ['.ts', '.js'] },
    ];

    const referenceFiles = [];
    for (const { dir, exts } of searchRoots) {
        if (!fs.existsSync(dir)) continue;
        for (const fp of walkFiles(dir, exts, { ignoreTests: true })) {
            referenceFiles.push({
                relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
                content: fs.readFileSync(fp, 'utf8'),
            });
        }
    }

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditDeadBackend(
        functionNames,
        referenceFiles,
        profile
    );

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error(`🛑 [DEAD BACKEND GATE v6.5] ОСИРОТЕВШИЕ EDGE FUNCTIONS (${violations.length}):`);
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Dead Backend Gate v6.5', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Dead Backend Gate v6.5] Проверено ${functionNames.length} Edge Functions: 0 осиротевших (baseline: ${baselined.length}).`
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
    const res = verifyDeadBackend({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
