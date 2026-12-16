import { describe, expect, it } from 'vitest';
import { auditDeadBackend } from '../verify-dead-backend.mjs';

describe('verify-dead-backend (AI Yak Harness v6.5)', () => {
    it('flags unreferenced Edge Function while allowing client-called and declared external entrypoints', () => {
        const { violations } = auditDeadBackend(
            ['used-fn', 'webhook-fn', 'orphan-fn'],
            [
                { relPath: 'src/api/client.ts', content: `supabase.functions.invoke('used-fn')` },
                { relPath: 'supabase/functions/orphan-fn/index.ts', content: `console.log('orphan-fn')` },
            ],
            { overrides: { externalEntrypointFunctions: ['webhook-fn'] } }
        );
        expect(violations).toHaveLength(1);
        expect(violations[0].rule).toBe('DEAD_EDGE_FUNCTION');
        expect(violations[0].key).toBe('DEAD_EDGE_FUNCTION:orphan-fn');
    });
});
