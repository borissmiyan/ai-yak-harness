import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    resetErrorBacklog,
    appendErrorsToBacklog,
    resolveBacklogPaths,
} from '../../e2e/fixtures/errorBacklogLogger.ts';

describe('E2E Error Backlog Logger (Fail-Loud Contract)', () => {
    it('resets backlog cleanly and writes structured JSON + Markdown entries for every runtime failure category', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-backlog-test-'));
        try {
            const paths = resetErrorBacklog(tmpDir);
            expect(paths).toEqual(resolveBacklogPaths(tmpDir));

            const initialJson = JSON.parse(fs.readFileSync(paths.jsonPath, 'utf-8'));
            expect(initialJson.totalErrors).toBe(0);
            expect(initialJson.entries).toEqual([]);

            appendErrorsToBacklog(
                [
                    {
                        timestamp: '2026-11-15T12:00:00.000Z',
                        project: 'chromium',
                        testFile: 'e2e/01-sample.spec.ts',
                        testTitle: 'creates entity via real click',
                        route: '/entities/new',
                        category: 'pageerror',
                        message: 'ReferenceError: something is not defined',
                        details: 'ReferenceError: something is not defined\n    at onClick',
                        screenshotPath: 'test-results/shot-1.png',
                    },
                    {
                        timestamp: '2026-11-15T12:00:01.000Z',
                        project: 'mobile-chromium',
                        testFile: 'e2e/01-sample.spec.ts',
                        testTitle: 'creates entity via real click',
                        route: '/entities/new',
                        category: 'http',
                        message: 'HTTP 500 POST /rest/v1/entities',
                    },
                ],
                tmpDir
            );

            // Second append merges cumulatively rather than overwriting prior failures
            appendErrorsToBacklog(
                [
                    {
                        timestamp: '2026-11-15T12:00:02.000Z',
                        project: 'chromium',
                        testFile: 'e2e/02-other.spec.ts',
                        testTitle: 'saves changes',
                        route: '/settings',
                        category: 'toast',
                        message: 'Failed to save configuration',
                    },
                ],
                tmpDir
            );

            const finalJson = JSON.parse(fs.readFileSync(paths.jsonPath, 'utf-8'));
            expect(finalJson.totalErrors).toBe(3);
            expect(finalJson.entries.map((e) => e.category)).toEqual(['pageerror', 'http', 'toast']);

            const md = fs.readFileSync(paths.mdPath, 'utf-8');
            expect(md).toContain('Total Captured Errors:** 3');
            expect(md).toContain('[PAGEERROR]');
            expect(md).toContain('[HTTP]');
            expect(md).toContain('[TOAST]');
            expect(md).toContain('HTTP 500 POST /rest/v1/entities');
            expect(md).toContain('Screenshot: `test-results/shot-1.png`');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
