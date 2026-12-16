#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/**
 * 🛡️ AAA Test Quality & Zero-Silent-Failure Gate (AI Harness Standard)
 *
 * Enforces deterministic test rigor across E2E (Playwright) and Unit/Integration (Vitest/Jest):
 * 1. E2E specs must import `test` from `strictTest` (fail-loud console/pageerror/HTTP/toast collector).
 * 2. E2E specs must never silently swallow UI checks via `.catch(() => false)` or `.catch(() => true)`.
 * 3. No `.only` or unannotated `.skip` in committed test files.
 * 4. Unit tests must contain real assertions (zero-assertion tests & tautologies like `expect(true).toBe(true)` blocked).
 * 5. No asserting on `*-mock` test IDs (`testing-anti-patterns.md` Anti-Pattern #1).
 */

function walkDir(dir, predicate, results = []) {
    if (!fs.existsSync(dir)) return results;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
            continue;
        }
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walkDir(fullPath, predicate, results);
        } else if (predicate(fullPath)) {
            results.push(fullPath);
        }
    }
    return results;
}

export function checkE2eSpecQuality(content, filePath) {
    const violations = [];
    const normalizedPath = filePath.replace(/\\/g, '/');

    if (/\.setup\.[jt]sx?$/.test(normalizedPath)) {
        return violations;
    }

    // 1. Require strictTest fixture instead of direct @playwright/test test runner
    const directPlaywrightImport = /import\s*\{[^}]*\btest\b[^}]*\}\s*from\s*['"]@playwright\/test['"]/;
    if (directPlaywrightImport.test(content) && !content.includes('strictTest')) {
        violations.push({
            file: normalizedPath,
            rule: 'STRICT_FIXTURE_REQUIRED',
            message:
                'E2E spec imports `test` directly from `@playwright/test` instead of `./fixtures/strictTest`. All E2E specs must use strictTest so runtime/console/HTTP/toast errors fail loudly.',
        });
    }

    // 2. Forbid silent `.catch(() => false)` / `.catch(() => true)` UI swallowing
    if (/\.catch\(\s*\(\s*\)\s*=>\s*(false|true|null|undefined)\s*\)/.test(content)) {
        violations.push({
            file: normalizedPath,
            rule: 'NO_SILENT_CATCH',
            message:
                'Silent `.catch(() => false/true)` hides broken UI and missing elements. Use strict `expect(...).toBeVisible()` or explicit assertions.',
        });
    }

    // 3. Forbid `.only` or unannotated `.skip`
    if (/\b(?:test|describe)\.only\s*\(/.test(content)) {
        violations.push({
            file: normalizedPath,
            rule: 'NO_ONLY_OR_SKIP',
            message: 'Focused `.only(...)` test detected. Remove `.only` before committing.',
        });
    }
    if (/\b(?:test|describe)\.skip\s*\(/.test(content) && !content.includes('@allow-conditional-skip')) {
        violations.push({
            file: normalizedPath,
            rule: 'NO_ONLY_OR_SKIP',
            message:
                'Unannotated `.skip(...)` detected. Fix the test or document `@allow-conditional-skip` for environment-gated checks (e.g. Chromium CDP).',
        });
    }

    return violations;
}

export function checkUnitTestQuality(content, filePath) {
    const violations = [];
    const normalizedPath = filePath.replace(/\\/g, '/');

    // 1. No `.only` or unannotated `.skip`
    if (/\b(?:it|test|describe)\.only\s*\(/.test(content)) {
        violations.push({
            file: normalizedPath,
            rule: 'NO_ONLY_OR_SKIP',
            message: 'Focused `.only(...)` test detected. Remove `.only` before committing.',
        });
    }
    if (/\b(?:it|test|describe)\.skip\s*\(/.test(content) && !content.includes('@allow-conditional-skip')) {
        violations.push({
            file: normalizedPath,
            rule: 'NO_ONLY_OR_SKIP',
            message: 'Skipped test `.skip(...)` detected. Fix or remove dead tests instead of skipping them.',
        });
    }

    // 2. Require at least one assertion in test files containing `it(` or `test(`
    const hasTestCases = /\b(?:it|test)\s*\(/.test(content);
    const hasAssertions = /\bexpect\s*\(|\bassert\b/.test(content);
    if (hasTestCases && !hasAssertions) {
        violations.push({
            file: normalizedPath,
            rule: 'ASSERTION_REQUIRED',
            message: 'Test file defines test cases without any `expect(...)` assertions.',
        });
    }

    // 3. Block trivial tautologies like `expect(true).toBe(true)` or `expect(1).toBe(1)`
    if (/\bexpect\(\s*(true|false|1|0|['"`][^'"`]*['"`])\s*\)\.toBe\(\s*\1\s*\)/.test(content)) {
        violations.push({
            file: normalizedPath,
            rule: 'NO_TAUTOLOGY_ASSERTION',
            message: 'Trivial tautology assertion (`expect(literal).toBe(literal)`) detected. Assert real behavior.',
        });
    }

    // 4. Block asserting on `*-mock` test IDs
    if (/getByTestId\(\s*['"`][^'"`]*-mock['"`]\s*\)/.test(content)) {
        violations.push({
            file: normalizedPath,
            rule: 'NO_MOCK_ASSERTION',
            message: 'Asserting on `*-mock` testId is forbidden (Testing Anti-Pattern #1). Test real component behavior.',
        });
    }

    return violations;
}

export function scanProjectTestQuality(rootDir = process.cwd()) {
    const violations = [];
    const e2eDir = path.join(rootDir, 'e2e');
    const srcDir = path.join(rootDir, 'src');
    const scriptsDir = path.join(rootDir, 'scripts');

    const e2eFiles = walkDir(e2eDir, (file) => /\.(spec|test)\.[jt]sx?$/.test(file));
    for (const file of e2eFiles) {
        const content = fs.readFileSync(file, 'utf-8');
        violations.push(...checkE2eSpecQuality(content, path.relative(rootDir, file)));
    }

    const unitFiles = [
        ...walkDir(srcDir, (file) => /\.(test|spec)\.[jt]sx?$/.test(file)),
        ...walkDir(scriptsDir, (file) => /\.(test|spec)\.(mjs|js|ts)$/.test(file)),
    ];
    for (const file of unitFiles) {
        const content = fs.readFileSync(file, 'utf-8');
        violations.push(...checkUnitTestQuality(content, path.relative(rootDir, file)));
    }

    return {
        violations,
        e2eCount: e2eFiles.length,
        unitCount: unitFiles.length,
    };
}

function main() {
    const { violations, e2eCount, unitCount } = scanProjectTestQuality(process.cwd());
    if (violations.length > 0) {
        console.error('\n' + '='.repeat(68));
        console.error('🛑 [TEST QUALITY GATE] VIOLATIONS DETECTED:');
        console.error('='.repeat(68));
        for (const v of violations) {
            console.error(`❌ [${v.rule}] ${v.file}: ${v.message}`);
        }
        console.error('='.repeat(68) + '\n');
        process.exit(1);
    }

    console.log(`✅ [Test Quality Gate] Checked ${e2eCount} E2E specs & ${unitCount} unit test suites: 0 violations.`);
}

const isCliEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
    main();
}
