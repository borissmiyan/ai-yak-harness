// e2e/fixtures/errorBacklogLogger.ts

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export type ErrorCategory =
    | 'pageerror'
    | 'console'
    | 'http'
    | 'requestfailed'
    | 'dialog'
    | 'toast'
    | 'error-boundary'
    | 'blank-screen'
    | 'test-failure';

export interface CapturedRuntimeError {
    timestamp: string;
    project: string;
    testFile: string;
    testTitle: string;
    route: string;
    category: ErrorCategory;
    message: string;
    details?: string;
    screenshotPath?: string;
}

interface BacklogFilePayload {
    generatedAt: string;
    totalErrors: number;
    entries: CapturedRuntimeError[];
}

export interface BacklogPaths {
    resultsDir: string;
    jsonPath: string;
    mdPath: string;
}

export function resolveBacklogPaths(baseDir: string = process.cwd()): BacklogPaths {
    const resultsDir = path.resolve(baseDir, 'test-results');
    return {
        resultsDir,
        jsonPath: path.join(resultsDir, 'e2e-error-backlog.json'),
        mdPath: path.join(resultsDir, 'E2E_ERROR_BACKLOG.md'),
    };
}

function ensureResultsDir(resultsDir: string): void {
    if (!fs.existsSync(resultsDir)) {
        fs.mkdirSync(resultsDir, { recursive: true });
    }
}

export function resetErrorBacklog(baseDir: string = process.cwd()): BacklogPaths {
    const paths = resolveBacklogPaths(baseDir);
    ensureResultsDir(paths.resultsDir);
    const initial: BacklogFilePayload = {
        generatedAt: new Date().toISOString(),
        totalErrors: 0,
        entries: [],
    };
    fs.writeFileSync(paths.jsonPath, JSON.stringify(initial, null, 2) + '\n', 'utf-8');
    fs.writeFileSync(
        paths.mdPath,
        `# E2E Error Backlog\n\n> Generated at: ${initial.generatedAt}\n\nNo errors captured in this run.\n`,
        'utf-8'
    );
    return paths;
}

function renderMarkdownBacklog(payload: BacklogFilePayload): string {
    const lines: string[] = [
        '# E2E Error Backlog (For Developer / AI Fix)',
        '',
        `> **Generated:** ${payload.generatedAt}  `,
        `> **Total Captured Errors:** ${payload.totalErrors}`,
        '',
    ];

    if (payload.entries.length === 0) {
        lines.push('All E2E tests ran cleanly with zero runtime, console, network, or UI errors.');
        return lines.join('\n') + '\n';
    }

    const grouped = new Map<string, CapturedRuntimeError[]>();
    for (const entry of payload.entries) {
        const key = `[${entry.project}] ${entry.testFile} > ${entry.testTitle}`;
        const list = grouped.get(key) || [];
        list.push(entry);
        grouped.set(key, list);
    }

    for (const [groupKey, groupEntries] of grouped.entries()) {
        lines.push(`## ${groupKey}`);
        lines.push('');
        for (const item of groupEntries) {
            lines.push(`- **[${item.category.toUpperCase()}]** (${item.timestamp}) at \`${item.route}\``);
            lines.push(`  - Message: \`${item.message.replace(/`/g, "'")}\``);
            if (item.details) {
                lines.push(`  - Details: ${item.details.split('\n')[0]}`);
            }
            if (item.screenshotPath) {
                lines.push(`  - Screenshot: \`${item.screenshotPath}\``);
            }
        }
        lines.push('');
    }

    return lines.join('\n') + '\n';
}

export function appendErrorsToBacklog(
    newEntries: CapturedRuntimeError[],
    baseDir: string = process.cwd()
): BacklogPaths | null {
    if (newEntries.length === 0) return null;
    const paths = resolveBacklogPaths(baseDir);
    ensureResultsDir(paths.resultsDir);

    let existingEntries: CapturedRuntimeError[] = [];
    if (fs.existsSync(paths.jsonPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(paths.jsonPath, 'utf-8')) as Partial<BacklogFilePayload>;
            if (Array.isArray(parsed.entries)) {
                existingEntries = parsed.entries;
            }
        } catch {
            existingEntries = [];
        }
    }

    const merged = [...existingEntries, ...newEntries];
    const payload: BacklogFilePayload = {
        generatedAt: new Date().toISOString(),
        totalErrors: merged.length,
        entries: merged,
    };

    fs.writeFileSync(paths.jsonPath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
    fs.writeFileSync(paths.mdPath, renderMarkdownBacklog(payload), 'utf-8');
    return paths;
}
