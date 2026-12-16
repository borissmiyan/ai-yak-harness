import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { auditCostApiRateLimits, auditEnvContracts } from '../harness/env-contract.mjs';
import { auditDexieSchema, parseDexieSchema } from '../harness/dexie-schema.mjs';
import { auditDeadCodeReport, parseKnipIssues } from '../verify-dead-code.mjs';

describe('AI Yak Harness v10 Gates', () => {
    it('auditEnvContracts detects undeclared Deno.env.get and frontend VITE_ secret leaks', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yak-env-'));
        fs.writeFileSync(path.join(tmp, '.env.example'), 'GEMINI_API_KEY=\nVITE_SUPABASE_URL=\n', 'utf8');

        const violations = auditEnvContracts(
            [
                {
                    relPath: 'supabase/functions/ai-helper/index.ts',
                    content: `
                        const s = Deno.env.get('SUPABASE_URL');
                        const g = Deno.env.get('GEMINI_API_KEY');
                        const x = Deno.env.get('UNDECLARED_STRIPE_KEY');
                    `,
                },
            ],
            {
                rootDir: tmp,
                frontendFiles: [
                    {
                        relPath: 'src/bad.ts',
                        content: `const k = import.meta.env.VITE_GEMINI_API_KEY;`,
                    },
                ],
            }
        );

        expect(violations.some(v => v.rule === 'ENV_SECRET_UNDECLARED' && v.key.includes('UNDECLARED_STRIPE_KEY'))).toBe(true);
        expect(violations.some(v => v.rule === 'ENV_SECRET_UNDECLARED' && v.key.includes('GEMINI_API_KEY'))).toBe(false);
        expect(violations.some(v => v.rule === 'ENV_FRONTEND_SECRET_LEAK' && v.key.includes('VITE_GEMINI_API_KEY'))).toBe(true);
    });

    it('auditCostApiRateLimits flags unprotected AI/email entrypoints while skipping _shared/', () => {
        const violations = auditCostApiRateLimits([
            {
                relPath: 'supabase/functions/_shared/resend.ts',
                content: `await fetch('https://api.resend.com/emails', {});`,
            },
            {
                relPath: 'supabase/functions/open-ai-leak/index.ts',
                content: `const res = await generateContentWithFallback(prompt);`,
            },
            {
                relPath: 'supabase/functions/protected-ai/index.ts',
                content: `
                    const userId = await resolveAuthenticatedUserId(req, url, anon);
                    await checkAndConsumeQuota(admin, userId, 'text');
                    const res = await generateContentWithFallback(prompt);
                `,
            },
        ]);

        expect(violations.map(v => v.key)).toEqual(['EDGE_COST_API_UNPROTECTED:open-ai-leak']);
    });

    it('parseDexieSchema & auditDexieSchema enforce version bump on store changes', () => {
        const srcV1 = `
            this.version(1).stores({
                // comment with } brace
                accounts: 'id, user_id',
                legacy: 'id',
            });
            this.version(2).stores({
                legacy: null,
                accounts: 'id, user_id, sort_order',
            });
        `;
        const parsed = parseDexieSchema(srcV1);
        expect(parsed.maxVersion).toBe(2);
        expect(parsed.tables).toEqual({ accounts: 'id, user_id, sort_order' });

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yak-dexie-'));
        fs.mkdirSync(path.join(tmp, 'src', 'db'), { recursive: true });
        fs.mkdirSync(path.join(tmp, '.harness'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src', 'db', 'db.ts'), srcV1, 'utf8');
        fs.writeFileSync(path.join(tmp, '.harness', 'dexie-schema.snapshot.json'), JSON.stringify(parsed), 'utf8');

        // Edit schema WITHOUT bumping version(2) -> must fail with DEXIE_SCHEMA_VERSION_MISMATCH
        const mutated = srcV1.replace('id, user_id, sort_order', 'id, user_id, sort_order, currency');
        fs.writeFileSync(path.join(tmp, 'src', 'db', 'db.ts'), mutated, 'utf8');
        const res = auditDexieSchema(tmp);
        expect(res.violations.some(v => v.rule === 'DEXIE_SCHEMA_VERSION_MISMATCH')).toBe(true);
    });

    it('parseKnipIssues & auditDeadCodeReport parse knip v6 JSON and enforce ratchet', () => {
        const raw = JSON.stringify({
            issues: [
                {
                    file: 'src/unused.ts',
                    files: [{ name: 'src/unused.ts' }],
                    exports: [{ name: 'deadHelper' }],
                },
            ],
        });
        const parsed = parseKnipIssues(raw);
        expect(parsed.ok).toBe(true);
        expect(parsed.files).toEqual(['src/unused.ts']);
        expect(parsed.exports).toEqual(['src/unused.ts#deadHelper']);

        const audit = auditDeadCodeReport(parsed, {
            profile: { baseline: { deadCode: ['DEAD_CLIENT_FILE:src/unused.ts'] } },
        });
        expect(audit.baselined).toHaveLength(1);
        expect(audit.violations.map(v => v.key)).toEqual(['DEAD_CLIENT_EXPORT:src/unused.ts#deadHelper']);
    });
});
