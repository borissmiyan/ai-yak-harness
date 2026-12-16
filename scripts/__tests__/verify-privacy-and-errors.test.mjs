import { describe, expect, it } from 'vitest';
import { auditPrivacyAndErrors } from '../verify-privacy-and-errors.mjs';

describe('verify-privacy-and-errors (AI Yak Harness v6)', () => {
    it('flags sensitive identifier logged via console.* but ignores static prose strings', () => {
        const { violations } = auditPrivacyAndErrors([
            {
                relPath: 'src/auth/login.ts',
                content: `
                    console.error('Invalid password or accessToken header');
                    console.log('has token:', Boolean(accessToken), accessToken?.length);
                    console.log('raw:', accessToken);
                `,
            },
        ]);
        expect(violations).toHaveLength(1);
        expect(violations[0].rule).toBe('LOG_SENSITIVE_PII');
        expect(violations[0].key).toContain('accessToken');
    });

    it('flags raw error.message returned in Edge Function Response', () => {
        const { violations } = auditPrivacyAndErrors([
            {
                relPath: 'supabase/functions/demo/index.ts',
                content: `
                    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
                `,
            },
            {
                relPath: 'supabase/functions/safe/index.ts',
                content: `
                    return new Response(JSON.stringify({ error: 'internal_error' }), { status: 500 });
                `,
            },
        ]);
        expect(violations).toHaveLength(1);
        expect(violations[0].rule).toBe('EDGE_RAW_ERROR_RESPONSE');
    });
});
