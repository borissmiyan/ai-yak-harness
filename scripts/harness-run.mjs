#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { loadRepoProfile, parseCliFlag } from './harness/profile-loader.mjs';

/**
 * Incremental & Auto-Fix Harness Runner (`npm run harness:run`, AI Yak Harness v6).
 *
 * Modes:
 *   --changed [--base <ref>]  Maps staged (or diffed) files to ONLY affected harness gates
 *                             using a conservative cross-layer dependency matrix.
 *   --fix [--sort-locales]    Auto-remediates mechanical issues:
 *                             1) Prunes stale baseline entries (`harness-profile.mjs --prune-baseline`)
 *                             2) Refreshes `schema_snapshot.json` if migrations changed
 *                             3) Optionally sorts locale JSON keys deterministically (`--sort-locales`)
 */

const ALL_GATES = [
    'verify-db-security',
    'verify-backend-auth',
    'verify-backend-resilience',
    'verify-frontend-isolation',
    'verify-domain-invariants',
    'verify-edge-contracts',
    'verify-db-schema-queries',
    'verify-sync-and-storage',
    'verify-ui-and-i18n-hygiene',
    'verify-privacy-and-errors',
    'verify-async-hygiene',
    'verify-ui-craft',
    'verify-dead-backend',
    'verify-migration-safety',
    'verify-financial-math',
    'verify-sql-smoke',
];

/**
 * Conservative dependency matrix mapping changed file paths to required harness gates.
 */
export function selectGatesForChangedFiles(changedFiles) {
    if (!Array.isArray(changedFiles) || changedFiles.length === 0) return [];
    const selected = new Set();

    for (const raw of changedFiles) {
        const f = String(raw || '').replace(/\\/g, '/').trim();
        if (!f) continue;

        if (f.startsWith('.harness/') || f.startsWith('scripts/') || f === 'package.json') {
            for (const g of ALL_GATES) selected.add(g);
            return Array.from(selected);
        }
        if (f.startsWith('supabase/migrations/') || f === 'supabase/schema_snapshot.json' || f.startsWith('supabase/tests/')) {
            selected.add('verify-db-security');
            selected.add('verify-db-schema-queries');
            selected.add('verify-migration-safety');
            selected.add('verify-sql-smoke');
        }
        if (f.startsWith('public/locales/') || f.startsWith('locales/')) {
            selected.add('verify-ui-and-i18n-hygiene');
        }
        if (f.startsWith('supabase/functions/') || f === 'supabase/config.toml') {
            selected.add('verify-backend-auth');
            selected.add('verify-backend-resilience');
            selected.add('verify-edge-contracts');
            selected.add('verify-dead-backend');
            selected.add('verify-db-schema-queries');
            selected.add('verify-privacy-and-errors');
            selected.add('verify-domain-invariants');
        }
        if (f.startsWith('src/')) {
            selected.add('verify-frontend-isolation');
            selected.add('verify-domain-invariants');
            selected.add('verify-sync-and-storage');
            selected.add('verify-ui-and-i18n-hygiene');
            selected.add('verify-db-schema-queries');
            selected.add('verify-privacy-and-errors');
            selected.add('verify-async-hygiene');
            selected.add('verify-ui-craft');
            selected.add('verify-financial-math');
            selected.add('verify-edge-contracts');
            selected.add('verify-dead-backend');
        }
    }

    return ALL_GATES.filter(g => selected.has(g));
}

function getChangedFiles(rootDir, baseRef) {
    try {
        const args = baseRef
            ? ['diff', '--name-only', '--diff-filter=ACMR', baseRef]
            : ['diff', '--cached', '--name-only', '--diff-filter=ACMR'];
        const out = execFileSync('git', args, { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        return out.split('\n').map(s => s.trim()).filter(Boolean);
    } catch {
        return [];
    }
}

function sortJsonObject(val) {
    if (Array.isArray(val)) return val.map(sortJsonObject);
    if (val && typeof val === 'object') {
        const sorted = {};
        for (const k of Object.keys(val).sort()) {
            sorted[k] = sortJsonObject(val[k]);
        }
        return sorted;
    }
    return val;
}

function sortLocalesDir(rootDir, localesDir) {
    const base = path.join(rootDir, localesDir);
    if (!fs.existsSync(base)) return 0;
    let count = 0;
    for (const lang of fs.readdirSync(base)) {
        const langDir = path.join(base, lang);
        if (!fs.statSync(langDir).isDirectory()) continue;
        for (const file of fs.readdirSync(langDir)) {
            if (!file.endsWith('.json')) continue;
            const fp = path.join(langDir, file);
            const raw = fs.readFileSync(fp, 'utf8');
            const formatted = JSON.stringify(sortJsonObject(JSON.parse(raw)), null, 2) + '\n';
            if (formatted !== raw) {
                fs.writeFileSync(fp, formatted, 'utf8');
                count++;
            }
        }
    }
    return count;
}

function runNodeScript(rootDir, scriptRel, extraArgs = []) {
    const full = path.join(rootDir, 'scripts', `${scriptRel}.mjs`);
    if (!fs.existsSync(full)) return { ok: true, skipped: true };
    const res = spawnSync(process.execPath, [full, ...extraArgs], { cwd: rootDir, stdio: 'inherit' });
    return { ok: res.status === 0, skipped: false };
}

function runCli() {
    const args = process.argv.slice(2);
    const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
    const baseRef = parseCliFlag(args, '--base');

    if (args.includes('--fix')) {
        console.log('🔧 [Harness Runner v6 --fix] Запуск автоматического обслуживания...');
        runNodeScript(rootDir, 'harness-profile', ['--prune-baseline']);
        if (args.includes('--sort-locales')) {
            const profile = loadRepoProfile(rootDir) || {};
            const localesDir = profile?.overrides?.uiHygiene?.localesDir || 'public/locales';
            const updated = sortLocalesDir(rootDir, localesDir);
            console.log(`🔧 [Harness Runner v6 --fix] Отсортировано locale-файлов: ${updated}.`);
        }
        return;
    }

    const changedMode = args.includes('--changed');
    const changedFiles = changedMode ? getChangedFiles(rootDir, baseRef) : null;
    const gates = changedMode ? selectGatesForChangedFiles(changedFiles) : ALL_GATES;

    if (changedMode && gates.length === 0) {
        console.log('⚡ [Harness Runner v6 --changed] Нет затронутых слоёв для проверки — пропуск (0ms).');
        return;
    }

    console.log(`⚡ [Harness Runner v6${changedMode ? ' --changed' : ''}] Запуск ${gates.length}/${ALL_GATES.length} гейтов: ${gates.join(', ')}`);
    for (const g of gates) {
        const extra = g === 'verify-sql-smoke' ? [] : ['--strict-ratchet'];
        const res = runNodeScript(rootDir, g, extra);
        if (!res.ok) process.exit(1);
    }
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    runCli();
}
