#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    checkRatchetHealth,
    compileSafeRegex,
    computeStaleBaseline,
    dedupeSorted,
    hasIgnoreDirective,
    isBaselineMatch,
    loadLearnedRules,
    loadRepoProfile,
    MAX_REGEX_INPUT_BYTES,
    parseCliFlag,
    walkFiles,
} from './harness/profile-loader.mjs';

/**
 * Domain Invariants & Learned Immune Memory Gate (AI Yak Harness v2).
 *
 * Evaluates two declarative sources without any hardcoded project logic:
 * 1. `overrides.privacyGuards` in `.harness/repo-profile.json`:
 *    Ensures multi-tenant/group contexts (e.g. family_group_id, organization_id)
 *    enforce required fail-closed loading & visibility guards.
 * 2. `.harness/learned-rules.json`:
 *    Self-learned regex rules (with anti-ReDoS protection & size cap) captured
 *    from past audits and bugfixes.
 */

function matchesScopePrefix(relPath, prefixes) {
    if (!Array.isArray(prefixes) || prefixes.length === 0) return true;
    const norm = relPath.replace(/\\/g, '/');
    return prefixes.some(p => norm.startsWith(p.replace(/\\/g, '/')));
}

/**
 * Evaluates a single learned rule against a file's content.
 */
export function evaluateLearnedRuleOnContent(rule, content, relPath) {
    if (!content || content.length > MAX_REGEX_INPUT_BYTES) return null;
    if (hasIgnoreDirective(content, rule.id)) return null;

    const { regex, error } = compileSafeRegex(rule.pattern, rule.flags || 'g');
    if (error || !regex) {
        return { rule: rule.id, key: `${rule.id}:${relPath}`, file: relPath, message: error };
    }

    if (!regex.test(content)) return null;

    // Optional negative condition: rule passes if `requireAlso` is present in the same file
    if (rule.requireAlso) {
        const reqCompiled = compileSafeRegex(rule.requireAlso, 'i');
        if (reqCompiled.regex && reqCompiled.regex.test(content)) {
            return null;
        }
    }

    return {
        rule: rule.id,
        key: `${rule.id}:${relPath}`,
        file: relPath,
        message: rule.message || `Triggered learned rule '${rule.id}'`,
    };
}

const UNSAFE_ID_STRING_METHOD_RE =
    /\b[a-zA-Z0-9_]+\.[a-zA-Z0-9_]*_id\s*\??\.\s*(?:trim|startsWith|endsWith|toLowerCase|toUpperCase|split|replace)\s*\(/g;

function findUnsafeIdStringMethods(content, relPath) {
    if (!relPath.endsWith('.ts') && !relPath.endsWith('.tsx')) return [];
    if (!content || content.length > MAX_REGEX_INPUT_BYTES) return [];
    if (hasIgnoreDirective(content, 'UNSAFE_STRING_METHOD_ON_RUNTIME_ID')) return [];

    const hits = [];
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
        if (/typeof\s+[^&|]+===\s*['"]string['"]/.test(line)) continue;
        UNSAFE_ID_STRING_METHOD_RE.lastIndex = 0;
        let match;
        while ((match = UNSAFE_ID_STRING_METHOD_RE.exec(line)) !== null) {
            const snippet = match[0].replace(/\($/, '');
            hits.push({
                rule: 'UNSAFE_STRING_METHOD_ON_RUNTIME_ID',
                key: `UNSAFE_STRING_METHOD_ON_RUNTIME_ID:${relPath}:${snippet}`,
                file: relPath,
                line: i + 1,
                message: `Строка ${i + 1}: прямой вызов строкового метода '${snippet}()' на *_id поле. В Postgres/IndexedDB ID может прийти числом (BIGINT) и вызвать TypeError в рантайме. Используйте String(val ?? '').trim() или typeof val === 'string'.`,
            });
        }
    }
    return hits;
}

/**
 * Pure audit function for privacy guards + learned rules + universal runtime ID invariants.
 */
export function auditDomainInvariants(files, profile = {}, learned = { rules: [] }) {
    const privacyGuards = profile?.overrides?.privacyGuards || [];
    const baseline = profile?.baseline?.domainInvariants || [];
    const rules = learned?.rules || [];

    const violations = [];
    const baselined = [];

    const record = (item) => {
        if (isBaselineMatch(baseline, item.key)) {
            baselined.push(item);
        } else {
            violations.push(item);
        }
    };

    for (const { relPath, content } of files) {
        // 1. Multi-tenant / Group privacy guards from repo-profile
        for (const guard of privacyGuards) {
            if (!matchesScopePrefix(relPath, guard.paths)) continue;
            if (Array.isArray(guard.excludePaths) && guard.excludePaths.some(ex => relPath.includes(ex))) {
                continue;
            }
            if (!content.includes(guard.axis)) continue;
            if (hasIgnoreDirective(content, guard.id || 'privacy-guard')) continue;

            for (const requiredToken of guard.requiredTokens || []) {
                if (!content.includes(requiredToken)) {
                    record({
                        rule: guard.id || 'PRIVACY_GUARD_MISSING',
                        key: `${guard.id || 'PRIVACY_GUARD_MISSING'}:${relPath}:${requiredToken}`,
                        file: relPath,
                        message: `Файл '${relPath}' работает с осью приватности '${guard.axis}', но не использует обязательный гард '${requiredToken}'.`,
                    });
                }
            }
        }

        // 2. Learned immune memory rules
        for (const rule of rules) {
            if (rule.enabled === false) continue;
            if (!matchesScopePrefix(relPath, rule.paths)) continue;
            if (Array.isArray(rule.excludePaths) && rule.excludePaths.some(ex => relPath.includes(ex))) {
                continue;
            }
            const hit = evaluateLearnedRuleOnContent(rule, content, relPath);
            if (hit) record(hit);
        }

        // 3. Universal invariant: no raw string methods on *_id properties (BIGINT runtime crash guard)
        for (const hit of findUnsafeIdStringMethods(content, relPath)) {
            record(hit);
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyDomainInvariants(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Domain Invariants Gate v2] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    const learned = options.learned || loadLearnedRules(rootDir, options.rulesPath);

    if (!profile) {
        console.error('🛑 [Domain Invariants Gate v2] Отсутствует .harness/repo-profile.json. Запустите: npm run harness:profile -- --write');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing .harness/repo-profile.json' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const scanRoots = ['src', 'supabase/functions'];
    const files = [];
    for (const dir of scanRoots) {
        const fullDir = path.join(rootDir, dir);
        for (const fp of walkFiles(fullDir, ['.ts', '.tsx', '.json'], { ignoreTests: true })) {
            files.push({
                relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
                content: fs.readFileSync(fp, 'utf8'),
            });
        }
    }

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditDomainInvariants(files, profile, learned);

    if (options.printBaseline) {
        const keys = dedupeSorted([...baselined, ...violations].map(v => v.key));
        console.log(JSON.stringify(keys, null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [DOMAIN INVARIANTS & LEARNED RULES GATE v2] ОБНАРУЖЕНЫ НАРУШЕНИЯ:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Domain Invariants Gate v2', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Domain Invariants Gate v2] Проверено ${files.length} файлов (${(learned.rules || []).length} выученных правил): 0 новых нарушений (baseline: ${dedupeSorted(baselined.map(v => v.key)).length}).`
    );
    return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    const args = process.argv.slice(2);
    const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
    const profilePath = parseCliFlag(args, '--profile');
    const rulesPath = parseCliFlag(args, '--rules');
    const printBaseline = args.includes('--print-baseline');
    const strictRatchet = args.includes('--strict-ratchet');
    const res = verifyDomainInvariants({ rootDir, profilePath, rulesPath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
