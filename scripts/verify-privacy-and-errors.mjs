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

/**
 * Privacy, Secrets & Raw Error Leakage Gate (AI Yak Harness v6).
 *
 * 1. LOG_SENSITIVE_PII: blocks `console.(log|info|debug|warn|error)` passing sensitive
 *    identifiers/properties (outside static string literals) in client or server code.
 * 2. EDGE_RAW_ERROR_RESPONSE: blocks returning raw `error.message` / `err.message` /
 *    `error.stack` inside `new Response(...)` in Edge Functions (leaks DB internals & breaks UX).
 *
 * Zero project-specific hardcoding — supports `--strict-ratchet` via `profile.baseline.privacyAndErrors`.
 */

const DEFAULT_SENSITIVE_IDENTIFIERS = [
    'password',
    'initData',
    'accessToken',
    'refreshToken',
    'serviceRoleKey',
    'privateKey',
    'jwtToken',
    'secretKey',
    'req.headers',
];

function stripStringLiterals(expr) {
    let out = '';
    let i = 0;
    const n = expr.length;
    while (i < n) {
        const ch = expr[i];
        if (ch === "'" || ch === '"') {
            const quote = ch;
            i++;
            while (i < n) {
                if (expr[i] === '\\') { i += 2; continue; }
                if (expr[i] === quote) { i++; break; }
                i++;
            }
            out += '""';
            continue;
        }
        if (ch === '`') {
            i++;
            while (i < n) {
                if (expr[i] === '\\') { i += 2; continue; }
                if (expr[i] === '$' && expr[i + 1] === '{') {
                    // Keep template interpolations visible!
                    out += ' ';
                    i += 2;
                    let depth = 1;
                    while (i < n && depth > 0) {
                        if (expr[i] === '{') depth++;
                        else if (expr[i] === '}') depth--;
                        if (depth > 0) out += expr[i];
                        i++;
                    }
                    out += ' ';
                    continue;
                }
                if (expr[i] === '`') { i++; break; }
                i++;
            }
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

function extractBalancedParen(content, openIdx) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    for (let i = openIdx; i < content.length; i++) {
        const ch = content[i];
        const prev = i > 0 ? content[i - 1] : '';
        if (inSingle) { if (ch === "'" && prev !== '\\') inSingle = false; continue; }
        if (inDouble) { if (ch === '"' && prev !== '\\') inDouble = false; continue; }
        if (inTemplate) { if (ch === '`' && prev !== '\\') inTemplate = false; continue; }
        if (ch === "'") { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === '`') { inTemplate = true; continue; }
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return content.slice(openIdx + 1, i);
        }
    }
    return null;
}

/**
 * Pure audit function over `{ relPath, content }[]`.
 */
export function auditPrivacyAndErrors(files, profile = {}) {
    const baseline = profile?.baseline?.privacyAndErrors || [];
    const customIds = profile?.overrides?.sensitiveLogIdentifiers;
    const sensitiveIds = Array.isArray(customIds) && customIds.length > 0
        ? customIds
        : DEFAULT_SENSITIVE_IDENTIFIERS;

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

    const consoleRe = /\bconsole\.(?:log|info|debug|warn|error)\s*\(/g;
    const responseRe = /\bnew\s+Response\s*\(/g;

    for (const { relPath, content } of files) {
        // 1. LOG_SENSITIVE_PII
        if (!hasIgnoreDirective(content, 'log-pii')) {
            consoleRe.lastIndex = 0;
            let cm;
            while ((cm = consoleRe.exec(content)) !== null) {
                const openIdx = cm.index + cm[0].length - 1;
                const argsRaw = extractBalancedParen(content, openIdx);
                if (!argsRaw) continue;
                const codeOnly = stripStringLiterals(argsRaw);
                for (const id of sensitiveIds) {
                    const escaped = id.replace(/\./g, '\\.');
                    const idRe = new RegExp(`(?:^|[^A-Za-z0-9_$])${escaped}(?:[^A-Za-z0-9_$]|$)`);
                    if (idRe.test(codeOnly)) {
                        // Allow explicit `.length` or `Boolean(...)` redaction checks
                        const safeRedactedRe = new RegExp(`(?:Boolean\\s*\\(\\s*${escaped}\\s*\\)|!!${escaped}|${escaped}\\??\\.length)`);
                        if (safeRedactedRe.test(codeOnly)) continue;
                        record(
                            'LOG_SENSITIVE_PII',
                            id,
                            relPath,
                            `Файл '${relPath}' логирует чувствительное поле '${id}' через console.* (риск утечки PII/секретов).`
                        );
                    }
                }
            }
        }

        // 2. EDGE_RAW_ERROR_RESPONSE
        const isEdgeHandler = relPath.startsWith('supabase/functions/') && !relPath.includes('/_shared/');
        if (isEdgeHandler && !hasIgnoreDirective(content, 'raw-error-response')) {
            responseRe.lastIndex = 0;
            let rm;
            while ((rm = responseRe.exec(content)) !== null) {
                const openIdx = rm.index + rm[0].length - 1;
                const argsRaw = extractBalancedParen(content, openIdx);
                if (!argsRaw) continue;
                if (/\b(?:err|error|e|dbError|pgError|supabaseError)\s*(?:\?\.|\.)\s*(?:message|stack|details|hint)\b/.test(argsRaw)) {
                    record(
                        'EDGE_RAW_ERROR_RESPONSE',
                        'raw_error_message',
                        relPath,
                        `Edge Function '${relPath}' возвращает клиенту сырое error.message/stack в new Response(...) — утечка деталей БД и нечеловеческие ошибки.`
                    );
                }
            }
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyPrivacyAndErrors(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Privacy & Error Hygiene Gate v6] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Privacy & Error Hygiene Gate v6] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing profile' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const scanDirs = [
        path.join(rootDir, 'src'),
        path.join(rootDir, 'supabase', 'functions'),
    ].filter(d => fs.existsSync(d));

    if (scanDirs.length === 0) {
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const files = scanDirs.flatMap(d => walkFiles(d, ['.ts', '.tsx'], { ignoreTests: true })).map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditPrivacyAndErrors(files, profile);

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error(`🛑 [PRIVACY & ERROR HYGIENE GATE v6] ОБНАРУЖЕНЫ УТЕЧКИ (${violations.length}):`);
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Privacy & Error Hygiene Gate v6', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Privacy & Error Hygiene Gate v6] Проверено ${files.length} файлов: 0 новых нарушений (baseline: ${baselined.length}).`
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
    const res = verifyPrivacyAndErrors({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
