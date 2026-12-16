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
import { auditDateAndCurrencyExt } from './harness/financial-math-ext.mjs';

/**
 * Financial Math NaN & Division-by-Zero Guard (AI Yak Harness v6.5).
 *
 * Scans financial / currency / balance / budget / debt modules to block:
 * 1. FIN_UNGUARDED_DIV_BY_RATE: division by `rate`, `exchangeRate`, `fromRate`, `toRate`,
 *    `totalAmount`, `total`, or `divisor` without a zero/falsy guard within the preceding 10 lines.
 * 2. FIN_PARSEFLOAT_NO_FALLBACK: `parseFloat(...)` used in assignments/returns/math without
 *    `|| 0`, `?? 0`, `isNaN`, or `isFinite` (excluding `parseFloat(x.toFixed(...))` and boolean checks).
 *
 * Zero project-specific hardcoding — supports `--strict-ratchet` via `profile.baseline.financialMath`.
 */

const FINANCIAL_FILE_RE = /(?:currency|converter|balance|budget|debt|amount|money|price|payment|rate|split|stats|snapshot)/i;
const CHART_FILE_RE = /(?:chart|renderer|graph|progress)/i;
const CHART_DIV_RE = /(?:[A-Za-z0-9_)\]])\s*\/\s*(maxVal|maxValue|totalAmount|total|count|max|divisor)\b/;

/**
 * Checks whether a `Math.max(...)` call contains a strictly positive numeric literal floor
 * (handles nested parens like `Math.max(a, ...arr.map(x => x.v), 100)`).
 */
function hasPositiveMathMaxFloor(text) {
    let pos = 0;
    while (pos < text.length) {
        const idx = text.indexOf('Math.max(', pos);
        if (idx === -1) return false;
        let depth = 0;
        let end = -1;
        for (let i = idx + 8; i < text.length; i++) {
            if (text[i] === '(') depth++;
            else if (text[i] === ')') {
                depth--;
                if (depth === 0) { end = i; break; }
            }
        }
        if (end === -1) return false;
        const inner = text.slice(idx + 9, end);
        // Split top-level comma arguments (ignoring commas inside nested calls)
        const args = [];
        let cur = '';
        let argDepth = 0;
        for (let i = 0; i < inner.length; i++) {
            const c = inner[i];
            if (c === '(' || c === '[' || c === '{') argDepth++;
            else if (c === ')' || c === ']' || c === '}') argDepth--;
            if (c === ',' && argDepth === 0) { args.push(cur.trim()); cur = ''; }
            else cur += c;
        }
        if (cur.trim()) args.push(cur.trim());
        if (args.some(a => /^(?:[1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*)$/.test(a))) {
            return true;
        }
        pos = end + 1;
    }
    return false;
}

function hasChartDivisorGuard(lookback, varName) {
    if (hasPositiveMathMaxFloor(lookback)) return true;
    const v = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const varGuardRe = new RegExp(
        `(?:\\b${v}\\s*(?:>\\s*0|!==?\\s*0|===?\\s*0|\\|\\|\\s*[1-9]|\\?\\?\\s*[1-9])|!${v}\\b|Number\\.isFinite\\s*\\([^)]*\\b${v}\\b)`
    );
    return varGuardRe.test(lookback);
}

/**
 * Strips comments and string/template/regex literals while preserving newlines.
 */
function sanitizeCodePreservingLines(code) {
    let out = '';
    let i = 0;
    const n = code.length;
    while (i < n) {
        const ch = code[i];
        const next = i + 1 < n ? code[i + 1] : '';
        if (ch === '/' && next === '/') {
            while (i < n && code[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i + 1 < n && !(code[i] === '*' && code[i + 1] === '/')) {
                if (code[i] === '\n') out += '\n';
                i++;
            }
            i += 2;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            const q = ch;
            i++;
            out += '""';
            while (i < n) {
                if (code[i] === '\\') { i += 2; continue; }
                if (code[i] === '\n') out += '\n';
                if (code[i] === q) { i++; break; }
                i++;
            }
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

const DIV_BY_RATE_RE = /(?:[A-Za-z0-9_)\]])\s*\/\s*(rate|exchangeRate|fromRate|toRate|totalAmount|total|divisor)\b/;
const DIV_GUARD_RE = /(?:>\s*0|!==?\s*0|===?\s*0|\|\|\s*1|\?\?\s*1|Math\.max|Number\.isFinite|!rate\b|!exchangeRate\b|!fromRate\b|!toRate\b|!total\b|!totalAmount\b|!divisor\b)/;

/**
 * Pure audit function over `{ relPath, content }[]`.
 */
export function auditFinancialMath(files, profile = {}) {
    const baseline = profile?.baseline?.financialMath || [];
    const customPaths = profile?.overrides?.financialPaths || [];
    const customChartPaths = profile?.overrides?.chartPaths || [];
    const violations = [];
    const baselined = [];
    const seen = new Set();

    const record = (rule, target, file, message) => {
        const key = `${rule}:${file}:${target}`;
        if (seen.has(key)) return;
        seen.add(key);
        const item = { rule, key, file, message };
        if (isBaselineMatch(baseline, key)) {
            baselined.push(item);
        } else {
            violations.push(item);
        }
    };

    for (const { relPath, content } of files) {
        if (hasIgnoreDirective(content, 'financial-math')) continue;
        const isFinancial = customPaths.length > 0
            ? customPaths.some(p => relPath.startsWith(p))
            : FINANCIAL_FILE_RE.test(relPath);
        const isChart = customChartPaths.length > 0
            ? customChartPaths.some(p => relPath.startsWith(p))
            : CHART_FILE_RE.test(relPath);

        auditDateAndCurrencyExt({ relPath, content, isFinancial, profile, hasIgnoreDirective, record });

        if (!isFinancial && !isChart) continue;

        const clean = sanitizeCodePreservingLines(content);
        const lines = clean.split('\n');

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];

            // 1. FIN_UNGUARDED_DIV_BY_RATE
            if (isFinancial) {
                const dm = line.match(DIV_BY_RATE_RE);
                if (dm) {
                    const divIdx = line.indexOf(dm[0]);
                    const after = line.slice(divIdx + dm[0].length);
                    if (!after.startsWith('/')) {
                        const lookback = lines.slice(Math.max(0, i - 10), i + 1).join('\n');
                        if (!DIV_GUARD_RE.test(lookback)) {
                            record(
                                'FIN_UNGUARDED_DIV_BY_RATE',
                                `line_${i + 1}:${dm[1]}`,
                                relPath,
                                `В '${relPath}:${i + 1}' выполняется деление на '${dm[1]}' без проверки > 0 / !== 0 / || 1 в ближайших 10 строках (риск Infinity/NaN).`
                            );
                        }
                    }
                }
            }

            // 1b. CHART_UNGUARDED_DIV_BY_ZERO (strict divisor-bound guard & positive Math.max floor)
            if (isChart && !hasIgnoreDirective(content, 'chart-div-zero')) {
                const cm = line.match(CHART_DIV_RE);
                if (cm) {
                    const divIdx = line.indexOf(cm[0]);
                    const after = line.slice(divIdx + cm[0].length);
                    if (!after.startsWith('/')) {
                        const lookback = lines.slice(Math.max(0, i - 15), i + 1).join('\n');
                        if (!hasChartDivisorGuard(lookback, cm[1])) {
                            record(
                                'CHART_UNGUARDED_DIV_BY_ZERO',
                                `line_${i + 1}:${cm[1]}`,
                                relPath,
                                `В графике '${relPath}:${i + 1}' выполняется деление на '${cm[1]}' без положительного floor (Math.max(..., 1)) или проверки ${cm[1]} > 0 — риск 0/0 = NaN в SVG на пустом аккаунте.`
                            );
                        }
                    }
                }
            }

            // 2. FIN_PARSEFLOAT_NO_FALLBACK
            if (isFinancial && /\bparseFloat\s*\(/.test(line)) {
                // Skip safe `.toFixed(...)` rounding idiom and boolean comparisons
                if (/\bparseFloat\s*\([^)]*\.toFixed\s*\(/.test(line)) continue;
                if (/\bparseFloat\s*\([^)]*\)\s*(?:<=|>=|<|>|===|!==|==|!=)/.test(line)) continue;
                const windowText = lines.slice(i, Math.min(lines.length, i + 3)).join('\n');
                if (!/(?:\|\|\s*0|\?\?\s*0|\bisNaN\b|\bisFinite\b)/.test(windowText)) {
                    record(
                        'FIN_PARSEFLOAT_NO_FALLBACK',
                        `line_${i + 1}`,
                        relPath,
                        `В '${relPath}:${i + 1}' используется parseFloat(...) без fallback (|| 0 / ?? 0 / isNaN / isFinite) — риск NaN в финансах.`
                    );
                }
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyFinancialMath(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Financial Math Gate v6.5] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Financial Math Gate v6.5] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const srcDir = path.join(rootDir, 'src');
    if (!fs.existsSync(srcDir)) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const files = walkFiles(srcDir, ['.ts', '.tsx'], { ignoreTests: true }).map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditFinancialMath(files, profile);

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error(`🛑 [FINANCIAL MATH GATE v6.5] РИСКИ NaN / ДЕЛЕНИЯ НА НОЛЬ (${violations.length}):`);
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Financial Math Gate v6.5', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Financial Math Gate v6.5] Проверено ${files.length} файлов: 0 новых нарушений (baseline: ${baselined.length}).`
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
    const res = verifyFinancialMath({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
