#!/usr/bin/env node
import path from 'path';
import { fileURLToPath } from 'url';
import { loadRepoProfile, parseCliFlag } from './harness/profile-loader.mjs';
import { scanRepositoryProfile } from './harness-profile.mjs';
import { verifyDbSecurity } from './verify-db-security.mjs';
import { verifyDbSchemaQueries } from './verify-db-schema-queries.mjs';
import { verifyBackendAuth } from './verify-backend-auth.mjs';
import { verifyBackendResilience } from './verify-backend-resilience.mjs';
import { verifyFrontendIsolation } from './verify-frontend-isolation.mjs';
import { verifyDomainInvariants } from './verify-domain-invariants.mjs';
import { verifyEdgeContracts } from './verify-edge-contracts.mjs';
import { verifySyncAndStorage } from './verify-sync-and-storage.mjs';
import { verifyUiAndI18n } from './verify-ui-and-i18n-hygiene.mjs';
import { verifyPrivacyAndErrors } from './verify-privacy-and-errors.mjs';
import { verifyAsyncHygiene } from './verify-async-hygiene.mjs';
import { verifyUiCraft } from './verify-ui-craft.mjs';
import { verifyBundleBudget } from './verify-bundle-budget.mjs';
import { verifyDeadBackend } from './verify-dead-backend.mjs';
import { verifyDeadCode } from './verify-dead-code.mjs';
import { verifyMigrationSafety } from './verify-migration-safety.mjs';
import { verifyFinancialMath } from './verify-financial-math.mjs';
import { verifySqlSmoke } from './verify-sql-smoke.mjs';

/**
 * Universal Deep Repo X-Ray Probe (`npm run harness:probe`, AI Yak Harness v5).
 *
 * Works in ANY repository with zero prior setup:
 * - Uses `.harness/repo-profile.json` if present, otherwise builds an in-memory
 *   profile via `scanRepositoryProfile(rootDir)` without modifying the workspace.
 * - Executes every applicable gate non-blockingly and computes a normalized
 *   Health Score (0-100) across ONLY applicable (non-skipped) gates.
 * - Outputs a layered Risk Map (`--json` or human-readable) highlighting top findings.
 */

export function computeHealthScore(results) {
    const applicable = results.filter(r => !r.skipped);
    if (applicable.length === 0) return 100;
    const passed = applicable.filter(r => r.ok && (r.violations?.length || 0) === 0).length;
    return Math.round((passed / applicable.length) * 100);
}

/**
 * Runs all universal Harness v5 gates against `rootDir` and returns a structured Risk Map.
 */
export async function probeRepository(options = {}) {
    const rootDir = path.resolve(options.rootDir || process.cwd());
    const existingProfile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    const profileSource = existingProfile ? 'file' : 'in-memory';
    const profile = existingProfile || {
        version: '2.0',
        detected: scanRepositoryProfile(rootDir),
        overrides: {},
        baseline: {},
    };

    const gateSpecs = [
        { id: 'dbSecurity', layer: 'Database Security', fn: () => verifyDbSecurity({ rootDir, profile }) },
        { id: 'dbSchemaQueries', layer: 'Schema & RPC Contracts', fn: () => verifyDbSchemaQueries({ rootDir, profile, live: Boolean(options.live) }) },
        { id: 'backendAuth', layer: 'Backend Auth & IDOR', fn: () => verifyBackendAuth({ rootDir, profile }) },
        { id: 'backendResilience', layer: 'Backend Resilience & Cron', fn: () => verifyBackendResilience({ rootDir, profile, live: Boolean(options.live) }) },
        { id: 'frontendIsolation', layer: 'Frontend Isolation & MFA', fn: () => verifyFrontendIsolation({ rootDir, profile }) },
        { id: 'syncAndStorage', layer: 'Sync & Storage Cleanup', fn: () => verifySyncAndStorage({ rootDir, profile }) },
        { id: 'uiAndI18n', layer: 'UI Layers, XSS & i18n', fn: () => verifyUiAndI18n({ rootDir, profile }) },
        { id: 'privacyAndErrors', layer: 'Privacy & Error Hygiene', fn: () => verifyPrivacyAndErrors({ rootDir, profile }) },
        { id: 'asyncHygiene', layer: 'React Async Hygiene', fn: () => verifyAsyncHygiene({ rootDir, profile }) },
        { id: 'uiCraft', layer: 'UI Craft & Silent Catch', fn: () => verifyUiCraft({ rootDir, profile }) },
        { id: 'bundleBudget', layer: 'Bundle Size Budget', fn: () => verifyBundleBudget({ rootDir, profile }) },
        { id: 'deadBackend', layer: 'Dead Backend Endpoints', fn: () => verifyDeadBackend({ rootDir, profile }) },
        { id: 'deadCode', layer: 'Dead Client Code (knip)', fn: () => verifyDeadCode({ rootDir, profile }) },
        { id: 'migrationSafety', layer: 'Migration Lock Safety', fn: () => verifyMigrationSafety({ rootDir, profile }) },
        { id: 'financialMath', layer: 'Financial Math Safety', fn: () => verifyFinancialMath({ rootDir, profile }) },
        { id: 'domainInvariants', layer: 'Domain Invariants', fn: () => verifyDomainInvariants({ rootDir, profile }) },
        { id: 'edgeContracts', layer: 'Edge Contracts', fn: () => verifyEdgeContracts({ rootDir, profile }) },
        { id: 'sqlSmoke', layer: 'Transactional SQL Smoke', fn: () => verifySqlSmoke({ rootDir }) },
    ];

    const origLog = console.log;
    const origErr = console.error;
    if (options.silent !== false) {
        console.log = () => {};
        console.error = () => {};
    }

    const gates = [];
    try {
        for (const spec of gateSpecs) {
            try {
                const res = await spec.fn();
                gates.push({
                    id: spec.id,
                    layer: spec.layer,
                    ok: Boolean(res?.ok),
                    skipped: Boolean(res?.skipped),
                    violations: Array.isArray(res?.violations) ? res.violations : [],
                    baselinedCount: Array.isArray(res?.baselined) ? res.baselined.length : 0,
                });
            } catch (err) {
                gates.push({
                    id: spec.id,
                    layer: spec.layer,
                    ok: false,
                    skipped: false,
                    violations: [{ rule: 'GATE_CRASH', key: spec.id, file: spec.id, message: err?.message || String(err) }],
                    baselinedCount: 0,
                });
            }
        }
    } finally {
        console.log = origLog;
        console.error = origErr;
    }

    const applicableCount = gates.filter(g => !g.skipped).length;
    const totalViolations = gates.reduce((sum, g) => sum + (g.skipped ? 0 : g.violations.length), 0);
    const totalBaselined = gates.reduce((sum, g) => sum + g.baselinedCount, 0);
    const healthScore = computeHealthScore(gates);

    return {
        rootDir,
        profileSource,
        stack: profile.detected?.stack || {},
        healthScore,
        applicableCount,
        totalGates: gates.length,
        totalViolations,
        totalBaselined,
        gates,
    };
}

function printHumanReport(report) {
    const activeStack = Object.entries(report.stack)
        .filter(([, v]) => Boolean(v))
        .map(([k]) => k)
        .join(', ') || 'generic';

    console.log('\n' + '='.repeat(74));
    console.log(`🔬 AI YAK HARNESS v5 — DEEP REPO PROBE (Health Score: ${report.healthScore}/100)`);
    console.log('='.repeat(74));
    console.log(`📁 Repo:    ${report.rootDir}`);
    console.log(`🧩 Stack:   ${activeStack} (profile: ${report.profileSource})`);
    console.log(`📊 Gates:   ${report.applicableCount}/${report.totalGates} applicable | Violations: ${report.totalViolations} | Baseline: ${report.totalBaselined}`);
    console.log('-'.repeat(74));

    for (const g of report.gates) {
        const icon = g.skipped ? '⏭️ ' : (g.ok && g.violations.length === 0 ? '✅' : '❌');
        const status = g.skipped
            ? 'SKIPPED'
            : (g.violations.length === 0 ? `PASS (baseline: ${g.baselinedCount})` : `FAIL (${g.violations.length} violations)`);
        console.log(`  ${icon} ${g.layer.padEnd(28)} ${status}`);
        for (const v of g.violations.slice(0, 5)) {
            console.log(`       • [${v.rule}] ${v.key || v.file}: ${v.message}`);
        }
        if (g.violations.length > 5) {
            console.log(`       ... и ещё ${g.violations.length - 5} нарушений`);
        }
    }
    console.log('='.repeat(74) + '\n');
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    void (async () => {
        const args = process.argv.slice(2);
        const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
        const profilePath = parseCliFlag(args, '--profile');
        const json = args.includes('--json');
        const live = args.includes('--live');
        const failOnViolations = args.includes('--strict');

        const report = await probeRepository({ rootDir, profilePath, live });
        if (json) {
            console.log(JSON.stringify(report, null, 2));
        } else {
            printHumanReport(report);
        }
        if (failOnViolations && report.totalViolations > 0) {
            process.exit(1);
        }
    })();
}
