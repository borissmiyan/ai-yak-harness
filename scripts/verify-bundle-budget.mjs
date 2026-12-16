#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadRepoProfile, parseCliFlag } from './harness/profile-loader.mjs';

/**
 * Production Bundle Size Budget Gate (AI Yak Harness v6).
 *
 * Scans `dist/assets/*.js` and `dist/assets/*.css` against `overrides.bundleBudget`
 * (`maxChunkKb`, `maxTotalJsKb`, `maxCssKb`) so accidental heavy imports cannot silently
 * bloat cold-start time. Skips cleanly if `dist/` is absent unless `--require-dist` is set.
 */

const DEFAULT_BUDGET = {
    maxChunkKb: 1600,
    maxTotalJsKb: 5500,
    maxCssKb: 600,
};

/**
 * Pure evaluator over `{ name, bytes }[]` asset list and budget thresholds (in KB).
 */
export function auditBundleAssets(assets, budget = {}) {
    const limits = { ...DEFAULT_BUDGET, ...budget };
    const violations = [];

    let totalJsBytes = 0;
    let totalCssBytes = 0;
    let largestChunk = { name: '', kb: 0 };

    for (const a of assets) {
        const kb = Math.round((a.bytes / 1024) * 10) / 10;
        if (a.name.endsWith('.js')) {
            totalJsBytes += a.bytes;
            if (kb > largestChunk.kb) largestChunk = { name: a.name, kb };
            if (kb > limits.maxChunkKb) {
                violations.push({
                    rule: 'BUNDLE_CHUNK_TOO_LARGE',
                    key: `BUNDLE_CHUNK_TOO_LARGE:${a.name}`,
                    file: `dist/assets/${a.name}`,
                    message: `JS-чанк '${a.name}' (${kb} KB) превышает лимит maxChunkKb (${limits.maxChunkKb} KB).`,
                });
            }
        } else if (a.name.endsWith('.css')) {
            totalCssBytes += a.bytes;
        }
    }

    const totalJsKb = Math.round((totalJsBytes / 1024) * 10) / 10;
    const totalCssKb = Math.round((totalCssBytes / 1024) * 10) / 10;

    if (totalJsKb > limits.maxTotalJsKb) {
        violations.push({
            rule: 'BUNDLE_TOTAL_JS_EXCEEDED',
            key: 'BUNDLE_TOTAL_JS_EXCEEDED',
            file: 'dist/assets',
            message: `Суммарный размер JS-бандла (${totalJsKb} KB) превышает лимит maxTotalJsKb (${limits.maxTotalJsKb} KB).`,
        });
    }

    if (totalCssKb > limits.maxCssKb) {
        violations.push({
            rule: 'BUNDLE_TOTAL_CSS_EXCEEDED',
            key: 'BUNDLE_TOTAL_CSS_EXCEEDED',
            file: 'dist/assets',
            message: `Суммарный размер CSS (${totalCssKb} KB) превышает лимит maxCssKb (${limits.maxCssKb} KB).`,
        });
    }

    return { violations, stats: { totalJsKb, totalCssKb, largestChunk, limits } };
}

export function verifyBundleBudget(options = {}) {
    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath) || {};
    const assetsDir = path.join(rootDir, 'dist', 'assets');

    if (!fs.existsSync(assetsDir)) {
        if (options.requireDist) {
            console.error('🛑 [Bundle Budget Gate v6] Папка dist/assets не найдена (сначала выполните npm run build).');
            return { ok: false, skipped: false, violations: [{ rule: 'BUNDLE_DIST_MISSING', key: 'dist', file: 'dist/assets', message: 'dist/assets missing' }] };
        }
        console.log('🛡️ [Bundle Budget Gate v6] dist/assets не собрана — проверка пропущена.');
        return { ok: true, skipped: true, violations: [] };
    }

    const assets = fs.readdirSync(assetsDir)
        .filter(f => f.endsWith('.js') || f.endsWith('.css'))
        .map(name => ({ name, bytes: fs.statSync(path.join(assetsDir, name)).size }));

    const budget = profile?.overrides?.bundleBudget || {};
    const { violations, stats } = auditBundleAssets(assets, budget);

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [BUNDLE BUDGET GATE v6] ПРЕВЫШЕН БЮДЖЕТ РАЗМЕРА БАНДЛА:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.message}`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, stats };
    }

    console.log(
        `🛡️ [Bundle Budget Gate v6] JS: ${stats.totalJsKb}/${stats.limits.maxTotalJsKb} KB (max chunk: ${stats.largestChunk.kb}/${stats.limits.maxChunkKb} KB) | CSS: ${stats.totalCssKb}/${stats.limits.maxCssKb} KB — OK.`
    );
    return { ok: true, skipped: false, violations: [], stats };
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    const args = process.argv.slice(2);
    const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
    const profilePath = parseCliFlag(args, '--profile');
    const requireDist = args.includes('--require-dist');
    const res = verifyBundleBudget({ rootDir, profilePath, requireDist });
    if (!res.ok) process.exit(1);
}
