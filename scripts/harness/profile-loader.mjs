#!/usr/bin/env node
import fs from 'fs';
import path from 'path';

/**
 * Shared profile, learned-rules loader, safe regex compiler (anti-ReDoS),
 * and filesystem utilities for AI Yak Harness v2.
 *
 * Zero project-specific hardcoding: all repo knowledge comes from
 * `.harness/repo-profile.json` and `.harness/learned-rules.json`.
 */

export const DEFAULT_EXCLUDED_DIRS = new Set([
    'node_modules',
    'dist',
    'build',
    '.git',
    '.next',
    '.vite',
    '.stryker-tmp',
    'coverage',
    'graphify-out',
    'promo-video',
    'migrations_backup',
    'migrations_temp',
    'scratch',
]);

export const MAX_REGEX_INPUT_BYTES = 512 * 1024; // 512 KB cap per file for custom learned regexes

/**
 * Static ReDoS guard: rejects patterns with nested quantifiers or catastrophic
 * overlapping alternations before compiling RegExp.
 */
export function isSafeRegexPattern(pattern) {
    if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 500) {
        return false;
    }
    // Reject nested quantifiers like (a+)+, (.*)+, ([a-z]+)*, (a{1,5})+
    const nestedQuantifier = /\([^)]*(?:[+*]|\{\d+,\d*\})[^)]*\)\s*(?:[+*]|\{\d+,)/;
    if (nestedQuantifier.test(pattern)) {
        return false;
    }
    // Reject repeated wildcard groups like ([\s\S]*)+ or (.+)*
    const wildcardRepeat = /\((?:\.|\\s|\\S|\[\\s\\S\])[+*?]*\)\s*[+*]/;
    if (wildcardRepeat.test(pattern)) {
        return false;
    }
    // Reject backreferences combined with quantifiers
    const backRefQuant = /\\[1-9]\s*[+*]/;
    if (backRefQuant.test(pattern)) {
        return false;
    }
    return true;
}

/**
 * Compiles a RegExp safely with static ReDoS check and SyntaxError protection.
 */
export function compileSafeRegex(pattern, flags = 'g') {
    if (!isSafeRegexPattern(pattern)) {
        return { regex: null, error: `Unsafe or overly complex regex pattern rejected (anti-ReDoS): ${pattern}` };
    }
    try {
        return { regex: new RegExp(pattern, flags), error: null };
    } catch (err) {
        return { regex: null, error: `Invalid regex syntax: ${err instanceof Error ? err.message : String(err)}` };
    }
}

export function getProfilePath(rootDir = process.cwd(), customPath = null) {
    if (customPath) return path.resolve(rootDir, customPath);
    return path.join(rootDir, '.harness', 'repo-profile.json');
}

export function getLearnedRulesPath(rootDir = process.cwd(), customPath = null) {
    if (customPath) return path.resolve(rootDir, customPath);
    return path.join(rootDir, '.harness', 'learned-rules.json');
}

export function loadRepoProfile(rootDir = process.cwd(), customPath = null) {
    const filePath = getProfilePath(rootDir, customPath);
    if (!fs.existsSync(filePath)) {
        return null;
    }
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
        throw new Error(`Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

export function loadLearnedRules(rootDir = process.cwd(), customPath = null) {
    const filePath = getLearnedRulesPath(rootDir, customPath);
    if (!fs.existsSync(filePath)) {
        return { version: '2.0', rules: [] };
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return {
            version: parsed.version || '2.0',
            rules: Array.isArray(parsed.rules) ? parsed.rules : [],
        };
    } catch (err) {
        throw new Error(`Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

export function walkFiles(dir, extensions, options = {}) {
    const { excludedDirs = DEFAULT_EXCLUDED_DIRS, ignoreTests = false } = options;
    const results = [];
    if (!fs.existsSync(dir)) return results;

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (!excludedDirs.has(entry.name)) {
                results.push(...walkFiles(fullPath, extensions, options));
            }
        } else if (extensions.some(ext => entry.name.endsWith(ext))) {
            if (ignoreTests && isTestFile(fullPath)) continue;
            results.push(fullPath);
        }
    }
    return results;
}

export function isTestFile(filePath) {
    const normalized = filePath.replace(/\\/g, '/');
    return (
        normalized.includes('/__tests__/') ||
        normalized.includes('.test.') ||
        normalized.includes('.spec.')
    );
}

/**
 * Checks if a file or line has a targeted or global harness ignore directive.
 * Example: // @harness-ignore: rule-id (reason)
 */
export function hasIgnoreDirective(text, ruleId = '') {
    if (!text) return false;
    if (/@(?:harness-ignore|security-gate-ignore)\s*:\s*all\b/i.test(text)) {
        return true;
    }
    if (ruleId) {
        const escaped = ruleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const specific = new RegExp(`@(?:harness-ignore|security-gate-ignore)\\s*:\\s*${escaped}\\b`, 'i');
        if (specific.test(text)) return true;
    }
    return /@security-gate-ignore\b/i.test(text);
}

/**
 * Checks whether a violation key is explicitly tracked in the ratchet baseline.
 */
export function isBaselineMatch(baselineEntries, key) {
    if (!Array.isArray(baselineEntries) || !key) return false;
    const normalized = key.replace(/\\/g, '/');
    return baselineEntries.some(entry => {
        if (typeof entry !== 'string') return false;
        const normEntry = entry.replace(/\\/g, '/');
        return normEntry === normalized;
    });
}

/**
 * Normalizes path separators, deduplicates, filters invalid items, and sorts keys.
 */
export function dedupeSorted(items) {
    if (!Array.isArray(items)) return [];
    const set = new Set();
    for (const item of items) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed) continue;
        set.add(trimmed.replace(/\\/g, '/'));
    }
    return Array.from(set).sort();
}

/**
 * Ratchet Auto-Shrink: identifies baseline entries that no longer match any active
 * violation (stale debt that has been fixed) as well as duplicate baseline entries.
 */
export function computeStaleBaseline(baselineEntries, activeKeys, options = {}) {
    const ignorePrefixes = Array.isArray(options.ignorePrefixes) ? options.ignorePrefixes : [];
    const validRaw = Array.isArray(baselineEntries)
        ? baselineEntries
            .filter(e => typeof e === 'string' && e.trim().length > 0)
            .map(e => e.trim().replace(/\\/g, '/'))
        : [];
    const uniqueBaseline = dedupeSorted(validRaw);
    const duplicateCount = Math.max(0, validRaw.length - uniqueBaseline.length);

    const activeSet = new Set(dedupeSorted(activeKeys));
    const staleEntries = uniqueBaseline.filter(entry => {
        if (ignorePrefixes.some(prefix => entry.startsWith(prefix))) return false;
        return !activeSet.has(entry);
    });

    return { staleEntries, duplicateCount, uniqueBaseline };
}

/**
 * Formats and enforces Ratchet Auto-Shrink warnings/errors consistently across gates.
 */
export function checkRatchetHealth(gateLabel, staleEntries, duplicateCount, strictRatchet = false) {
    if (staleEntries.length === 0 && duplicateCount === 0) {
        return { ok: true };
    }
    const header = strictRatchet
        ? `🛑 [${gateLabel}] RATCHET AUTO-SHRINK: найдено ${staleEntries.length} устаревших и ${duplicateCount} дублирующих записей в baseline!`
        : `⚠️ [${gateLabel}] RATCHET AUTO-SHRINK: найдено ${staleEntries.length} устаревших и ${duplicateCount} дублирующих записей в baseline.`;
    const logger = strictRatchet ? console.error : console.warn;
    logger(header);
    for (const s of staleEntries.slice(0, 10)) {
        logger(`   🧹 [STALE] ${s}`);
    }
    if (staleEntries.length > 10) {
        logger(`   ... и ещё ${staleEntries.length - 10}`);
    }
    logger('   👉 Запустите: npm run harness:profile -- --prune-baseline');
    return { ok: !strictRatchet };
}

export function parseCliFlag(argv, flagName) {
    const idx = argv.indexOf(flagName);
    if (idx !== -1 && idx + 1 < argv.length) {
        return argv[idx + 1];
    }
    const prefix = `${flagName}=`;
    const found = argv.find(a => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : null;
}
