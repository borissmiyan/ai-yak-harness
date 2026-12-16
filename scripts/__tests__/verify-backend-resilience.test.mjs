import { describe, it, expect } from 'vitest';
import { auditBackendResilience } from '../verify-backend-resilience.mjs';

describe('verify-backend-resilience v5', () => {
    it('flags raw fetch() without timeout protection', () => {
        const res = auditBackendResilience([
            {
                relPath: 'supabase/functions/demo/index.ts',
                content: `
                    export async function run() {
                        const r = await fetch('https://example.com/api');
                        return r.json();
                    }
                `,
            },
        ]);
        expect(res.violations).toHaveLength(1);
        expect(res.violations[0].rule).toBe('EDGE_FETCH_NO_TIMEOUT');
    });

    it('accepts fetchWithTimeout, AbortController, AbortSignal.timeout, and signal option', () => {
        const res = auditBackendResilience([
            {
                relPath: 'supabase/functions/safe/index.ts',
                content: `
                    const a = await fetchWithTimeout('https://a.test');
                    const b = await fetch('https://b.test', { signal: AbortSignal.timeout(5000) });
                    const c = new AbortController();
                    const d = await fetch('https://c.test', { signal: c.signal });
                `,
            },
        ]);
        expect(res.violations).toHaveLength(0);
    });

    it('flags standalone unchecked DB writes but allows assigned, returned, and Promise.all writes', () => {
        const res = auditBackendResilience([
            {
                relPath: 'supabase/functions/writes/index.ts',
                content: `
                    await supabaseAdmin.from('profiles').update({ full_name: 'Bad' }).eq('id', uid);
                    const { error } = await supabaseAdmin.from('profiles').update({ full_name: 'Good' }).eq('id', uid);
                    const results = await Promise.all([
                        await supabaseAdmin.from('logs').insert({ msg: 'ok' }),
                    ]);
                    return await supabaseAdmin.from('logs').delete().eq('id', id);
                `,
            },
        ]);
        expect(res.violations).toHaveLength(1);
        expect(res.violations[0].rule).toBe('EDGE_UNCHECKED_DB_WRITE');
        expect(res.violations[0].key).toContain('profiles.update');
    });
});
